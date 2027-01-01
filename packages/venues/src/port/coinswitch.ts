/**
 * CoinSwitch options behind the venue port, the browser-safe core (ADR-170). A PREVIEW venue (ADR-169): hidden and
 * refused unless it is named. No trading factory, so `tradingClientOf` refuses it and no order can be
 * built for it; a trader's key can be connected to read the account only (ADR-179). Its option book is Bybit's, and HapieCoin reads it from Bybit's public market data (`dataSource`),
 * so no CoinSwitch key is used for a price. Linear contracts of one coin, quoted and settled in USDT, European,
 * settling at 08:00 UTC. The index arrives on every ticker, so there is no spot fallback.
 */
import type { Underlying } from "@hapiecoin/schema";
import { BYBIT_SETTLEMENT_HOUR_UTC, bybitPerpetual, formatBybitOption, isBybitOption, parseBybitOption, parseBybitPerpetual } from "../bybit/normalize.js";
import { expiryCodeToDate } from "../delta/normalize.js";
import { isSchemaInstrument, schemaInstrumentId, toSchemaChainRows, toSchemaChainSnapshot, toSchemaInstrument, toSchemaQuote } from "../schema-adapter.js";
import { type MarketSpec, type VenueCore, ownMarket } from "./adapter.js";

function market(underlying: Underlying, lotSize: string, tickSize: string): MarketSpec {
  return {
    underlying,
    quoteCcy: "USDT",
    settleCcy: "USDT",
    /** One coin per contract; the size of an order is entered in the coin. */
    multiplier: "1",
    /** The venue's smallest order (`minOrderQty`), so a lot defaults to that. */
    lotSize,
    /** The finest price step; BTC and ETH step up to a coarser one above a price (GAPS #202 f). */
    tickSize,
    exerciseStyle: "european",
    settlementHourUtc: BYBIT_SETTLEMENT_HOUR_UTC,
    timezone: "UTC",
    isInverse: false,
    perpetualSymbol: bybitPerpetual(underlying),
  };
}

/**
 * From spec/fixtures/bybit-instruments-*.json (21 Dec 2026): BTC orders from 0.01 in steps of 0.01, tick 1 under a
 * price of 100 and 5 above; ETH from 0.1, tick 0.01 under 5 and 0.1 above; XAUT from 0.1, tick 0.1. The venue also
 * lists SOL, which is not one of the app's underlyings.
 */
export const COINSWITCH_MARKETS: Readonly<Partial<Record<Underlying, MarketSpec>>> = {
  BTC: market("BTC", "0.01", "1"),
  ETH: market("ETH", "0.1", "0.01"),
  XAUT: market("XAUT", "0.1", "0.1"),
};

function settlementHour(): number {
  return BYBIT_SETTLEMENT_HOUR_UTC;
}

export const COINSWITCH_CORE: VenueCore = {
  id: "coinswitch",
  label: "CoinSwitch",
  preview: true,
  dataSource: "Bybit's public market data",
  underlyings: ["BTC", "ETH", "XAUT"],
  markets: COINSWITCH_MARKETS,
  symbols: {
    isOption: isBybitOption,
    parseOption: parseBybitOption,
    formatOption: formatBybitOption,
    perpetual: bybitPerpetual,
    parsePerpetual: parseBybitPerpetual,
  },
  calendar: {
    settlementHourUtc: settlementHour,
    expirySettlementIso: (code) => new Date(`${expiryCodeToDate(code)}T08:00:00.000Z`).toISOString(),
  },
  // The fee, PROVISIONAL (ADR-171, HC-TR-342). What is known: the owner's CoinSwitch account reported a taker rate of
  // 0.01 % for BTC options on 20 Dec 2026 (its fee-rate endpoint, read-only), and the venue's options list a
  // delivery fee rate of 0.015 % (BTC, ETH) or 0.02 % (XAUT); the rule is one per venue, so it takes the higher. What is NOT known, and so is set to the side that does not understate it: the cap
  // on a fee as a share of the premium (none assumed: a fee stops only at the premium itself), whether GST is added
  // (18 % assumed, as on Delta Exchange India), the perpetual's rate (Bybit's published base taker rate, 0.055 %),
  // and whether CoinSwitch adds a charge of its own or withholds TDS (neither is modelled). `feeNote` says so on screen.
  fees: { feePct: "0.01", gstPct: "18", feeCapPct: "100", basis: "spot-notional" },
  feeRule: { optionPct: 0.0001, optionCapOfPremium: 1, futurePct: 0.00055, gstPct: 0.18, settlementFee: true, settlementPct: 0.0002 },
  feeNote: "Not confirmed by CoinSwitch: the rate is the one an account reported; the premium cap, GST and settlement fee are assumptions, and any charge CoinSwitch adds is not included",
  capabilities: {
    options: true,
    perpetuals: true,
    liveTrading: false,
    greeksFromVenue: true,
    oiInCompactTicker: true,
    spotFallback: null,
    // ADR-179: a trader's own key can be connected to read the account; no order can be placed (`liveTrading` stays false)
    readOnlyAccount: true,
    // ADR-181: single smallest orders by an admin where the server names the venue; still not live trading
    previewOrders: true,
  },
  schema: {
    isSupported: isSchemaInstrument,
    instrumentId: (symbol) => schemaInstrumentId(symbol, "coinswitch"),
    instrument: toSchemaInstrument,
    quote: toSchemaQuote,
    chainRows: toSchemaChainRows,
    chainSnapshot: toSchemaChainSnapshot,
  },
};

/** Spec lookup for the port helpers (own keys only). */
export function coinswitchMarket(underlying: string): MarketSpec | undefined {
  return ownMarket(COINSWITCH_MARKETS, underlying);
}
