"use client";
// Select Trading Mode (HC-TR-050..055): Paper · Simulated or Live · Real money, exchange select with the fee
// summary, and the warnings. Live continues only when the exchange is connected; in Phase 3 item 1 the live
// path is disabled with a note (item 2 adds the venue calls).
import type { Broker, BrokerCredentialPublic, Underlying } from "@hapiecoin/schema";
import { TradingEnvTag } from "./TradingEnvTag";
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, cn } from "@hapiecoin/ui";
import { useEffect, useState } from "react";
import { fmtMoney, type MoneyFormat } from "@/lib/money";
import { accountsOf } from "@/lib/accounts";
import { useUiStore } from "@/lib/store";
import { emitTour } from "@/lib/tour";
import { getVenueCore } from "@hapiecoin/venues/core";
import { type FeeEstimate, type FeeProfile, feeFor } from "@/lib/strategy/paper";
import { feeNoteOf } from "@/lib/venue";
import { QuoteCurrencyTag } from "./QuoteCurrencyTag";

export interface TradeLegView {
  id: string;
  kind: "call" | "put" | "future";
  side: "buy" | "sell";
  strike: string;
  expiry: string;
  symbol: string;
  lots: number;
  /** Price used for the ticket (live mark or custom), decimal string. */
  price: string;
}

export interface TradeModeProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  asset: Underlying;
  legs: TradeLegView[];
  spot: number | null;
  lotSize: string;
  money: MoneyFormat;
  brokers: Broker[];
  /** The connected keys (ADR-068): a select appears when the chosen exchange has more than one. */
  accounts: BrokerCredentialPublic[];
  /** The account a strategy already trades through (Go live from paper): preselected. */
  initialAccountId?: string | null | undefined;
  connected: boolean;
  /** The plain sentence that blocks Live on a data-only venue (ADR-067 / ADR-069); null on a trading venue. */
  dataOnly?: string | null | undefined;
  /** The heading over that sentence, where "data-only" would not be true (an exchange this user could place single orders on, ADR-182). */
  dataOnlyTitle?: string | undefined;
  /** The venue the trade is on (HC-SH-152, HC-TR-342): names its currency when that is not US dollars, and says when its fee rule is not confirmed. */
  venue?: string | undefined;
  /**
   * Set when the trade's venue has no exchange profile at all (HC-TR-345, ADR-172): the dialog says so and offers a way
   * forward instead of an empty select. `offer` is the venue's own fee settings, added in one click; null on a venue
   * that carries none. `setup` is false when Exchange Setup would create on another venue than the trade's.
   */
  noProfile?: { offer: FeeProfile | null; busy: boolean; error: string | null; setup: boolean; onAdd: () => void } | null | undefined;
  priceModeLabel: string;
  /** Preselect Live and disable the Paper card (Go live from a paper strategy). */
  lockLive?: boolean | undefined;
  onContinue: (mode: "paper" | "live", brokerId: string, fees: FeeEstimate, accountId: string | null) => void;
}

/** Net premium in USD: credit positive, debit negative. */
export function netPremium(legs: readonly TradeLegView[], lotSize: string): number {
  return legs.reduce((sum, l) => sum + (l.side === "sell" ? 1 : -1) * Number(l.price) * l.lots * Number(lotSize), 0);
}

export function feeLine(b: Broker | undefined): string {
  if (!b) return "no exchange selected";
  return `${b.name.replace("Delta Exchange", "Delta")} · fee ${b.feePct}% of notional · cap ${b.feeCapPct}% of premium${Number(b.gstPct) ? ` · GST ${b.gstPct}%` : " · no GST"}`;
}

export function TradeModeDialog(p: TradeModeProps) {
  useEffect(() => {
    if (p.open) emitTour("trade-mode-open"); // the tour's "start a paper trade" step advances (HC-SH-071)
  }, [p.open]);
  const [mode, setMode] = useState<"paper" | "live">(p.lockLive ? "live" : "paper");
  const [brokerId, setBrokerId] = useState("");
  const [accountId, setAccountId] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  const [noAccount, setNoAccount] = useState(false);
  const openSettings = useUiStore((s) => s.openDialog);
  const storedBroker = useUiStore((s) => s.brokerId);
  const setBroker = useUiStore((s) => s.setBroker);
  const storedAccount = useUiStore((s) => s.accountId);
  const setAccount = useUiStore((s) => s.setAccount);
  const mine = accountsOf(p.accounts, brokerId);
  useEffect(() => {
    // the account the strategy already names, else the one chosen last, else the exchange's first key
    if (!p.open || !brokerId) return;
    const pick = [p.initialAccountId, storedAccount].find((id) => id && mine.some((m) => m.id === id)) ?? mine[0]?.id ?? null;
    setAccountId(pick);
    // per open and per exchange chosen, on purpose (a later poll must not move the select under the trader)
  }, [p.open, brokerId, p.accounts.length]);
  useEffect(() => {
    // HC-TR-142: the exchange chosen last time (shared with the Builder ticket) comes back first
    if (p.open && !brokerId && p.brokers[0]) setBrokerId(storedBroker && p.brokers.some((b) => b.id === storedBroker) ? storedBroker : p.brokers[0].id);
  }, [p.open, p.brokers, brokerId, storedBroker]);
  useEffect(() => {
    if (p.open && p.lockLive) setMode("live");
  }, [p.open, p.lockLive]);
  const broker = p.brokers.find((b) => b.id === brokerId);
  const fees = feeFor(p.legs, p.spot ?? 0, p.lotSize, broker);
  // HC-TR-342: a venue whose fee rule is provisional says so under the estimate
  const feeNote = p.venue === undefined ? null : feeNoteOf(p.venue);
  const np = netPremium(p.legs, p.lotSize);
  const live = mode === "live";
  const liveBlocked = live && (!p.connected || Boolean(p.dataOnly));
  const venueLabel = p.venue === undefined ? "this exchange" : getVenueCore(p.venue).label;
  return (
    <Dialog open={p.open} onOpenChange={p.onOpenChange}>
      <DialogContent className="sm:max-w-[560px]" data-testid="trade-mode">
        <DialogHeader>
          <DialogTitle>Select Trading Mode</DialogTitle>
          <DialogDescription>Choose how you want to trade {p.title}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="grid grid-cols-2 gap-2" data-tour="trade-modal">
            {(["paper", "live"] as const).map((m) => (
              <button key={m} type="button" aria-pressed={mode === m} disabled={m === "paper" && p.lockLive === true} onClick={() => setMode(m)} className={cn("rounded border p-3 text-left", mode === m ? "border-foreground/50 bg-muted/40" : "border-border hover:border-foreground/30")} data-testid={`mode-${m}`}>
                <b className="flex items-center gap-2 text-[13px]">
                  <span className={cn("micro rounded border px-1", m === "live" ? "border-loss bg-loss text-white" : "border-border")}>{m === "live" ? "Live" : "Paper"}</span>
                  {m === "live" ? "Live · Real money" : "Paper · Simulated"}
                  {mode === m ? <span className="ml-auto text-profit" aria-hidden data-testid="mode-check">✓</span> : null}
                </b>
                <span className="mt-1 block text-2xs text-muted-foreground">{m === "live" ? "Real money. Orders are placed on the exchange at market with real funds." : "Simulated positions tracked at live market prices. No real orders are placed."}</span>
                {m === "live" && p.dataOnly ? (
                  // HC-TR-345: the connection is another venue's; here Live does not exist, so the card says that and nothing else
                  <span className="micro mt-1 block" data-testid="mode-live-unavailable">not available on {venueLabel}</span>
                ) : (
                  <span className="micro mt-1 block">{m === "live" ? (p.connected ? <>exchange connected <TradingEnvTag /></> : "exchange not connected") : "fees simulated"} · {fmtMoney(fees.total, p.money)} est.</span>
                )}
              </button>
            ))}
          </div>
          <div className="mt-3">
            <div className="micro mb-1">Exchange</div>
            <select className="h-8 w-full rounded border border-input bg-background px-2 text-xs" value={brokerId} onChange={(e) => { setBrokerId(e.target.value); setBroker(e.target.value || null); setErr(false); }} aria-label="Exchange" data-testid="trade-broker">
              <option value="">Select exchange...</option>
              {p.brokers.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} · Fee {b.feePct}% · GST {b.gstPct}% · Cap {b.feeCapPct}%
                </option>
              ))}
            </select>
            {err && !brokerId ? <div className="mt-1 text-2xs text-loss">Please select an exchange</div> : null}
            {p.noProfile ? (
              <div className="mt-2 rounded border border-warning/40 bg-warning-bg p-2 text-2xs" data-testid="trade-no-exchange">
                <b>No exchange is set up for {venueLabel} yet</b>
                <div>A trade needs one: it holds the fee settings its fees are worked out from.</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {p.noProfile.offer ? (
                    <Button size="sm" loading={p.noProfile.busy} onClick={p.noProfile.onAdd} data-testid="trade-add-exchange">
                      Add {p.noProfile.offer.name} · fee {p.noProfile.offer.feePct}% · GST {p.noProfile.offer.gstPct}% · cap {p.noProfile.offer.feeCapPct}%
                    </Button>
                  ) : null}
                  {p.noProfile.setup ? (
                    <Button size="sm" variant="outline" onClick={() => { p.onOpenChange(false); openSettings("exchanges"); }} data-testid="trade-open-exchanges">
                      {p.noProfile.offer ? "Set your own fees" : "Open Exchange Setup"}
                    </Button>
                  ) : null}
                </div>
                {!p.noProfile.offer && !p.noProfile.setup ? (
                  // neither button applies: say where the form is, so the block is never a dead end
                  <div className="mt-1" data-testid="trade-no-exchange-hint">
                    Switch the exchange in the header to {venueLabel}, then add one in Exchange Setup.
                  </div>
                ) : null}
                {p.noProfile.error !== null ? <div className="mt-1 text-loss" data-testid="trade-add-exchange-error">{p.noProfile.error}</div> : null}
              </div>
            ) : null}
            {mine.length > 1 ? (
              <div className="mt-2">
                <div className="micro mb-1">Account</div>
                <select className="h-8 w-full rounded border border-input bg-background px-2 text-xs" value={accountId ?? ""} onChange={(e) => { setAccountId(e.target.value || null); setAccount(e.target.value || null); }} aria-label="Account" data-testid="trade-account">
                  {mine.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} · {m.apiKeyMasked}
                    </option>
                  ))}
                </select>
                <div className="mt-1 text-2xs text-muted-foreground">The key this strategy trades through; its exits and the out-of-sync check use the same one.</div>
                {noAccount && !accountId ? <div className="mt-1 text-2xs text-loss">Please pick an account</div> : null}
              </div>
            ) : null}
          </div>
          <div className="mt-3 rounded border border-border p-2 text-2xs" data-testid="fee-summary">
            <div className="micro">Fee summary</div>
            <div>{feeLine(broker)}</div>
            <div>
              → est. <b>{fmtMoney(fees.total, p.money)}</b> for {p.legs.length} {p.legs.length === 1 ? "leg" : "legs"} ({fmtMoney(fees.fee, p.money)} fee{fees.gst ? ` + ${fmtMoney(fees.gst, p.money)} GST` : ""})
              <QuoteCurrencyTag venue={p.venue} shown={p.money.currency} className="ml-1" />
            </div>
            {feeNote !== null ? (
              <div className="text-muted-foreground" data-testid="fee-note">
                {feeNote}
              </div>
            ) : null}
          </div>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-2xs">
            <dt className="text-muted-foreground">Legs</dt>
            <dd className="num">{p.legs.length}</dd>
            <dt className="text-muted-foreground">Asset</dt>
            <dd className="num">{p.asset}</dd>
            <dt className="text-muted-foreground">Net premium</dt>
            <dd className={cn("num", np >= 0 && "text-profit")} data-testid="trade-net">{np >= 0 ? "Credit " : "Debit "}{fmtMoney(Math.abs(np), p.money)}</dd>
            <dt className="text-muted-foreground">Price mode</dt>
            <dd>{p.priceModeLabel}</dd>
          </dl>
          {live && p.dataOnly ? (
            <div className="mt-3 rounded border border-warning/40 bg-warning-bg p-2 text-2xs" data-testid="trade-data-only">
              <b>{p.dataOnlyTitle ?? "Data-only venue"}</b>
              <div>{p.dataOnly}</div>
            </div>
          ) : live && !p.connected ? (
            <div className="mt-3 rounded border border-warning/40 bg-warning-bg p-2 text-2xs" data-testid="trade-not-connected">
              <b>Not Connected</b>
              <div>Connect your exchange in Settings → API Settings to enable live trading</div>
              <Button size="sm" variant="outline" className="mt-2" onClick={() => { p.onOpenChange(false); openSettings("api"); }}>
                Open API Settings
              </Button>
            </div>
          ) : null}
          {live && p.dataOnly ? null : live ? (
            <div className="mt-3 rounded border border-loss/40 p-2 text-2xs" data-testid="trade-real-money">
              <b className="text-loss">Real Money Trading</b>
              <div>Orders will be placed on Delta Exchange with real funds. Prices may differ from estimates. You may lose money.</div>
              <div className="micro mt-1">Every order is checked by the server first: exchange connected, contracts sized, mark within {"5 %"} of the preview, wallet and limits.</div>
            </div>
          ) : (
            <div className="mt-3 rounded border border-info/30 bg-info-bg p-2 text-2xs text-info" data-testid="trade-paper-note">
              <b>Paper Trading</b>
              <div>Simulated positions tracked with live market prices. No real orders are placed.</div>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => p.onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={liveBlocked}
            title={liveBlocked ? (p.dataOnly ?? "Connect your exchange first") : undefined}
            onClick={() => {
              if (!brokerId) {
                setErr(true);
                return;
              }
              if (mine.length > 1 && !accountId) {
                setNoAccount(true);
                return;
              }
              p.onContinue(mode, brokerId, fees, mine.length ? accountId : null);
            }}
            data-testid="trade-continue"
            data-tour="trade-confirm-button"
          >
            {live ? "Continue · Live" : "Continue · Paper"} →
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
