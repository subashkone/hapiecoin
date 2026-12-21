"use client";
// Live P&L for every strategy of the user (HC-TR-059, 061, 073): one quote subscription per asset, prices
// from the same gateway state the chain uses, lot sizes from settings, money format from settings.
import type { Strategy, StrategyLeg as ServerLeg, Underlying } from "@hapiecoin/schema";
import { UNDERLYINGS } from "@hapiecoin/schema";
import { useMemo } from "react";
import { useBrokers, useCredential, useSettings } from "@/lib/api/queries";
import { useSpot } from "@/lib/gateway/hooks";
import { DEFAULT_VENUE, type VenueId } from "@hapiecoin/venues/core";
import { listedVenue, lotSizeFor } from "@/lib/venue";
import { useLegQuotes } from "@/lib/gateway/useLegQuotes";
import { type MoneyFormat, USD } from "@/lib/money";
import { type StrategyPnl, serverLegToLocal, strategyPnl } from "./paper";

const DEFAULT_LOTS: Record<Underlying, string> = { BTC: "0.001", ETH: "0.01", XAUT: "0.001" };

export interface PaperBook {
  /** Current price of a leg (live mark, spot for futures) or null when no quote yet. */
  priceOf: (s: Strategy, leg: ServerLeg) => number | null;
  pnlOf: (s: Strategy) => StrategyPnl;
  /** The venue's index for `asset` (ADR-071); every caller names the strategy's venue. */
  spotOf: (asset: Underlying, venue: string) => number | null;
  /** Units per lot on `venue` (the strategy's; the default venue when omitted). */
  lotSizeOf: (asset: Underlying, venue?: string) => string;
  money: MoneyFormat;
  brokerName: (id: string | null) => string;
  /** The label of the key a strategy trades through (ADR-068), or null when unknown. */
  accountLabel: (id: string | null | undefined) => string | null;
  /** Bumps when any subscribed quote changes, so memoised rows recompute. */
  version: number;
}

export function usePaperBook(strategies: readonly Strategy[]): PaperBook {
  const { data: settings } = useSettings();
  const { data: brokers } = useBrokers();
  const { data: credential } = useCredential();
  // one subscription set per venue and asset (ADR-069): a strategy's quotes come from its own venue's chain
  const legsBy = useMemo(() => {
    const empty = (): Record<Underlying, ReturnType<typeof serverLegToLocal>[]> => ({ BTC: [], ETH: [], XAUT: [] });
    const out: Record<VenueId, Record<Underlying, ReturnType<typeof serverLegToLocal>[]>> = { delta_india: empty(), deribit: empty(), coinswitch: empty() };
    for (const s of strategies) for (const l of s.legs) if (l.status === "open" && (s.status === "paper" || s.status === "live")) out[s.venue][s.asset].push(serverLegToLocal(l, s.asset));
    return out;
  }, [strategies]);
  // the hook count is static: one call per venue and asset (the `Record<VenueId, ...>` above fails to compile when VENUES grows)
  const dBtc = useLegQuotes("BTC", legsBy.delta_india.BTC, "delta_india");
  const dEth = useLegQuotes("ETH", legsBy.delta_india.ETH, "delta_india");
  const dXaut = useLegQuotes("XAUT", legsBy.delta_india.XAUT, "delta_india");
  const rBtc = useLegQuotes("BTC", legsBy.deribit.BTC, "deribit");
  const rEth = useLegQuotes("ETH", legsBy.deribit.ETH, "deribit");
  const rXaut = useLegQuotes("XAUT", legsBy.deribit.XAUT, "deribit");
  const cBtc = useLegQuotes("BTC", legsBy.coinswitch.BTC, "coinswitch");
  const cEth = useLegQuotes("ETH", legsBy.coinswitch.ETH, "coinswitch");
  const cXaut = useLegQuotes("XAUT", legsBy.coinswitch.XAUT, "coinswitch");
  // one spot per venue and asset (ADR-071): a strategy's future legs and its expected-move figures read its own venue's index
  // (HOOK_VENUES in lib/venue.ts pins the venues these static tables enumerate; a preview venue that is not offered subscribes nothing)
  const sBtc = useSpot("BTC", listedVenue("delta_india", "BTC"));
  const sEth = useSpot("ETH", listedVenue("delta_india", "ETH"));
  const sXaut = useSpot("XAUT", listedVenue("delta_india", "XAUT"));
  const rSBtc = useSpot("BTC", listedVenue("deribit", "BTC"));
  const rSEth = useSpot("ETH", listedVenue("deribit", "ETH"));
  const rSXaut = useSpot("XAUT", listedVenue("deribit", "XAUT"));
  const cSBtc = useSpot("BTC", listedVenue("coinswitch", "BTC"));
  const cSEth = useSpot("ETH", listedVenue("coinswitch", "ETH"));
  const cSXaut = useSpot("XAUT", listedVenue("coinswitch", "XAUT"));
  const quotes: Record<VenueId, Record<Underlying, ReturnType<typeof useLegQuotes>>> = { delta_india: { BTC: dBtc, ETH: dEth, XAUT: dXaut }, deribit: { BTC: rBtc, ETH: rEth, XAUT: rXaut }, coinswitch: { BTC: cBtc, ETH: cEth, XAUT: cXaut } };
  const spots: Record<VenueId, Record<Underlying, ReturnType<typeof useSpot>>> = { delta_india: { BTC: sBtc, ETH: sEth, XAUT: sXaut }, deribit: { BTC: rSBtc, ETH: rSEth, XAUT: rSXaut }, coinswitch: { BTC: cSBtc, ETH: cSEth, XAUT: cSXaut } };
  const version = dBtc.version + dEth.version + dXaut.version + rBtc.version + rEth.version + rXaut.version + cBtc.version + cEth.version + cXaut.version;
  const money: MoneyFormat = settings ? { currency: settings.currency === "INR" ? "INR" : "USD", rate: settings.conversionRate } : USD;

  return useMemo(() => {
    void version; // quote change counter: the gateway state behind quoteFor is read on demand
    const spotOf = (asset: Underlying, venue: string) => {
      const p = (spots as Record<string, Record<Underlying, ReturnType<typeof useSpot>>>)[venue]?.[asset]?.price;
      return p !== undefined && Number.isFinite(Number(p)) ? Number(p) : null;
    };
    const lotSizeOf = (asset: Underlying, venue: string = DEFAULT_VENUE) => lotSizeFor(venue, asset, settings) ?? DEFAULT_LOTS[asset];
    const priceOf = (s: Strategy, leg: ServerLeg) => {
      if (leg.kind === "future") return spotOf(s.asset, s.venue);
      const q = quotes[s.venue][s.asset].quoteFor(serverLegToLocal(leg, s.asset));
      return q?.mark !== undefined && Number.isFinite(Number(q.mark)) ? Number(q.mark) : null;
    };
    return {
      priceOf,
      pnlOf: (s: Strategy) => strategyPnl(s, (l) => priceOf(s, l), lotSizeOf(s.asset, s.venue)),
      spotOf,
      lotSizeOf,
      money,
      brokerName: (id: string | null) => brokers?.find((b) => b.id === id)?.name ?? "Delta Exchange",
      accountLabel: (id: string | null | undefined) => (id ? (credential?.items.find((i) => i.id === id)?.label ?? null) : null),
      version,
    };
  }, [version, quotes, spots, settings, brokers, credential, money]);
}

export const ASSETS = UNDERLYINGS;
