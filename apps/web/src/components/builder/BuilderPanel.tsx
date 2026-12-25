"use client";
// Strategy Builder (HC-TR-001..021, 024..026, 090): the asset's legs as an editable table, the net premium
// ticket, and the actions. Legs live in the UI store (ADR-022); prices follow the feed in live mode.
import { Button, EmptyState, Input, Switch, Tabs, TabsContent, TabsList, TabsTrigger, cn, toast, useDensity } from "@hapiecoin/ui";
import { black76Greeks, yearFraction } from "@hapiecoin/pricing";
import { useEffect, useMemo, useRef, useState } from "react";
import { fmtExpiry, fmtIv, fmtPrice, fmtStrike, daysToExpiry } from "@/lib/format";
import { fmtMoney } from "@/lib/money";
import { settlementHourUtc } from "@/lib/pricing/legs";
import { useUiStore } from "@/lib/store";
import { marginEstimate, premiumPerUnit, strategyWidth, ticketTotal } from "@/lib/strategy/analysis";
import { MAX_ACTIVE_LEGS, type StrategyLeg, setLegInstrument, setLegLots, setLegPrice, stepLots, toggleLegEnabled, toggleLegSide } from "@/lib/strategy/legs";
import { suggestStrategyName } from "@/lib/strategy/naming";
import { guessTemplateName, isTemplateName } from "@/lib/strategy/templates";
import { useBrokers } from "@/lib/api/queries";
import { useCreateStrategy, usePatchStrategy, useStrategies } from "@/lib/api/strategies";
import { localLegToInput, feeFor, feeProfileFor } from "@/lib/strategy/paper";
import { feeNoteOf } from "@/lib/venue";
import { useStrategyAnalysis } from "@/lib/strategy/useStrategyAnalysis";
import { useVenueId } from "@/lib/useVenue";
import { SaveDraftDialog } from "@/components/dialogs/SaveDraftDialog";
import { ChainPickerDialog } from "./ChainPickerDialog";
import { FutureDialog } from "./FutureDialog";
import { LegInstrument } from "./LegInstrument";
import { TemplatesPanel } from "./TemplatesPanel";
import { TemplatesStrip } from "./TemplatesStrip";
import { WizardPanel } from "./WizardPanel";

/** Price cell that flashes green / red for 800 ms when the value moves (HC-TR-012). */
export function PriceCell({ value, title }: { value: string; title: string }) {
  const prev = useRef<number | null>(null);
  const [cls, setCls] = useState("");
  const n = Number(value);
  useEffect(() => {
    const p = prev.current;
    prev.current = Number.isFinite(n) ? n : p;
    if (p === null || !Number.isFinite(n) || n === p) return;
    setCls(n > p ? "flash-up" : "flash-down");
    const id = setTimeout(() => setCls(""), 800);
    return () => clearTimeout(id);
  }, [n]);
  return (
    <span className={cn("inline-block rounded-[2px] px-0.5", cls)} title={title} data-testid="leg-price" data-flash={cls}>
      {fmtPrice(value, 1)}
    </span>
  );
}

/** New strategies stop at 8 legs; editing an active one allows 10 (HC-TR-017). Phase 2 has no active strategies yet. */
export const NEW_STRATEGY_LEGS = 8;

function moneyness(leg: StrategyLeg, spot: number | null): "ATM" | "ITM" | "OTM" | "" {
  if (leg.kind === "future" || spot === null) return "";
  const k = Number(leg.strike);
  if (Math.abs(k - spot) / spot < 0.0025) return "ATM";
  const itm = leg.kind === "call" ? k < spot : k > spot;
  return itm ? "ITM" : "OTM";
}

export function BuilderPanel() {
  const a = useStrategyAnalysis("builder");
  const meta = useUiStore((s) => s.strategy[s.asset]);
  const venue = useVenueId();
  const setMeta = useUiStore((s) => s.setStrategyMeta);
  const updateLegs = useUiStore((s) => s.updateLegs);
  const setLegs = useUiStore((s) => s.setLegs);
  const removeLeg = useUiStore((s) => s.removeLeg);
  const openTrade = useUiStore((s) => s.openTrade);
  const createStrategy = useCreateStrategy();
  const patchStrategy = usePatchStrategy();
  const builderTab = useUiStore((s) => s.builderTab);
  const setBuilderTab = useUiStore((s) => s.setBuilderTab);
  const [saveIntent, setSaveIntent] = useState<"draft" | "trade" | null>(null);
  const [picker, setPicker] = useState(false);
  const [future, setFuture] = useState(false);
  const { asset, legs, result, spot, lotSize, money } = a; // legs = the enabled ones the analysis uses
  const allLegs = useUiStore((s) => s.legs[s.asset]); // the table shows switched-off legs too (HC-TR-146)
  const compact = useDensity().density === "compact"; // HC-TR-094: 28 px rows, sub-lines hidden
  // HC-TR-096 / HC-TR-142: the ticket's fee estimate follows the exchange chosen in the trade dialogs
  const { data: brokers } = useBrokers();
  const brokerId = useUiStore((s) => s.brokerId);
  // ADR-172 (HC-TR-344): a profile of the workspace venue, else the venue's own fee settings; never another venue's profile
  const broker = useMemo(() => feeProfileFor(venue, brokers, brokerId), [venue, brokers, brokerId]);
  // the venue's rule is what is not confirmed, so the mark stays when the same figures sit in a profile (null on Delta Exchange India)
  const feeUnconfirmed = broker !== null ? feeNoteOf(venue) : null;
  // loaded, and neither a profile nor fee settings for this venue: there is no fee to show, which is not a fee of zero
  const noFeeFigures = brokers !== undefined && broker === null;
  const fees = useMemo(() => (spot !== null && lotSize ? feeFor(legs, spot, lotSize, broker) : null), [legs, spot, lotSize, broker]);
  const structure = legs.length ? guessTemplateName(legs) : "";
  const { data: allStrategies } = useStrategies();
  const suggest = () => (legs.length ? suggestStrategyName({ asset: a.asset, templateName: guessTemplateName(legs), legs, taken: (allStrategies ?? []).map((x) => x.name) }) : "");
  const nearest = useMemo(() => legs.filter((l) => l.kind !== "future").map((l) => l.expiry).sort()[0] ?? null, [legs]);
  const dte = nearest ? daysToExpiry(nearest) : null;
  const width = useMemo(() => strategyWidth(legs, spot), [legs, spot]);
  const saveRequest = useUiStore((s) => s.saveDraftRequest);
  const requestSaveDraft = useUiStore((s) => s.requestSaveDraft);
  const remaining = Math.max(0, NEW_STRATEGY_LEGS - allLegs.length);
  const limitTitle = `Maximum ${NEW_STRATEGY_LEGS} legs for a new strategy`;

  const perLeg = useMemo(() => {
    const out = new Map<string, { delta: number; theta: number } | null>();
    for (const l of legs) {
      if (l.kind === "future") {
        out.set(l.id, { delta: (l.side === "buy" ? 1 : -1) * l.lots * Number(lotSize ?? 0), theta: 0 });
        continue;
      }
      const q = a.quoteFor(l);
      const iv = q?.markIv ?? l.iv;
      if (spot === null || iv === undefined || !lotSize) {
        out.set(l.id, null);
        continue;
      }
      const T = Math.max(0, yearFraction(a.nowMs, l.expiry, settlementHourUtc(asset)));
      const g = black76Greeks(spot, Number(l.strike), T, iv, l.kind === "call");
      const sign = (l.side === "buy" ? 1 : -1) * l.lots * Number(lotSize);
      out.set(l.id, Number.isFinite(g.delta) ? { delta: g.delta * sign, theta: g.theta * sign } : null);
    }
    return out;
  }, [legs, a, spot, lotSize, asset]);

  const clear = () => {
    if (legs.length === 0) {
      toast("No legs", { description: "Nothing to clear" });
      return;
    }
    setLegs(asset, []);
    toast("Cleared", { description: "All legs removed" });
  };
  const fresh = () => {
    setLegs(asset, []);
    setMeta(asset, { name: "", draftId: null, priceMode: "live" });
    toast("New strategy", { description: "Builder reset · add legs from the chain or a template" });
  };
  const onSave = (name: string, intent: "draft" | "trade") => {
    const body = { name, templateName: guessTemplateName(legs), legs: legs.map(localLegToInput) };
    const done = (s: { id: string; name: string }) => {
      setMeta(asset, { name: s.name, draftId: s.id });
      toast(meta.draftId ? "Updated" : "Saved", { description: `${s.name} saved as draft` });
      if (intent === "trade") openTrade({ strategyId: null });
    };
    const fail = (e: Error) => toast.error("Could not save", { description: e.message });
    if (meta.draftId) patchStrategy.mutate({ id: meta.draftId, body }, { onSuccess: done, onError: fail });
    else createStrategy.mutate({ asset, venue, ...body }, { onSuccess: done, onError: fail });
  };

  const net = result?.netPremium ?? null;
  const perUnit = net === null ? null : premiumPerUnit(net, legs.map((l) => l.lots), lotSize);
  const margin = result ? marginEstimate(result) : null;
  const total = net === null || fees === null ? null : ticketTotal(net, fees.total);
  const totalIsMaxLoss = total !== null && total.kind === "debit" && result !== null && Number.isFinite(result.maxLoss) && Math.abs(-result.maxLoss - (-net!)) < 0.005;
  const g = result?.greeks;
  // HC-TR-104: P starts a paper trade while the Builder is visible and no dialog is open
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "p" && e.key !== "P") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      const st = useUiStore.getState();
      if (st.dialog !== null || st.tradeFlow !== null || st.paletteOpen || st.workspaceTab !== "builder" || st.builderTab !== "builder") return;
      if (st.legs[st.asset].filter((l) => l.status === "open" && l.enabled !== false).length === 0) return;
      e.preventDefault();
      st.openTrade({ strategyId: null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // HC-TR-140: the palette's "Builder: save draft"
  useEffect(() => {
    if (!saveRequest) return;
    requestSaveDraft(false);
    if (legs.length === 0) {
      toast("No legs", { description: "Add legs before saving a draft" });
      return;
    }
    if (meta.name.trim() && meta.draftId) onSave(meta.name.trim(), "draft");
    else setSaveIntent("draft");
    // onSave is recreated every render; the request flag is the only trigger
  }, [saveRequest]);

  return (
    <section className="flex h-full min-h-0 flex-col" data-testid="builder-panel" data-legs={allLegs.length} data-active-legs={legs.length}>
      <Tabs value={builderTab} onValueChange={(v) => setBuilderTab(v === "templates" || v === "wizard" ? v : "builder")} className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList className="px-2">
          <TabsTrigger value="builder" data-testid="builder-tab-builder">
            Builder
          </TabsTrigger>
          <TabsTrigger value="templates" data-testid="builder-tab-templates" data-tour="templates-tab">
            Templates
          </TabsTrigger>
          <TabsTrigger value="wizard" data-testid="builder-tab-wizard" title="View, move and date → the defined-risk strategies that fit (W)">
            Wizard
          </TabsTrigger>
          <span className="ml-auto self-center pr-2 font-mono text-3xs uppercase tracking-[0.1em] text-muted-foreground" data-testid="builder-subinfo">
            {allLegs.length} {allLegs.length === 1 ? "leg" : "legs"}
            {legs.length !== allLegs.length ? ` (${legs.length} on)` : ""}
            {allLegs.length ? ` · ${[...new Set(allLegs.filter((l) => l.kind !== "future").map((l) => fmtExpiry(l.expiry)))].join(" · ")}` : ""}
            {dte !== null ? ` · ${dte}d` : ""}
            {allLegs.length ? ` · ${meta.draftId ? "draft" : "unsaved"}` : ""}
          </span>
        </TabsList>
        <TabsContent value="builder" className="min-h-0 flex-1 overflow-auto p-3" data-tour="strategy-legs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="micro">Builder</span>
            <Input
              value={meta.name}
              onChange={(e) => setMeta(asset, { name: e.target.value.slice(0, 80) })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && allLegs.length) {
                  e.preventDefault();
                  if (meta.name.trim()) onSave(meta.name.trim(), "draft");
                  else setSaveIntent("draft");
                }
              }}
              placeholder="Untitled strategy"
              aria-label="Strategy name"
              className="h-8 w-[220px]"
              data-testid="strategy-name"
            />
            <span className="micro rounded border border-border px-1.5 py-0.5" data-testid="strategy-asset">
              {asset}
            </span>
            {meta.draftId ? <span className="micro rounded border border-border px-1.5 py-0.5">draft</span> : null}
            {structure && structure !== "Custom" && structure !== "Empty" ? <span className="micro rounded border border-border px-1.5 py-0.5 text-muted-foreground" title="Detected structure" data-testid="strategy-structure">{structure}</span> : null}
            <span className="flex-1" />
            {nearest ? <span className="micro hidden font-mono 2xl:inline" data-testid="strategy-expiry-line">{asset} · {fmtExpiry(nearest)} · {dte}d</span> : null}
            <button
              type="button"
              className={cn("micro rounded border px-1.5 py-0.5", meta.priceMode === "live" ? "border-profit text-profit" : "border-input")}
              onClick={() => setMeta(asset, { priceMode: meta.priceMode === "live" ? "custom" : "live" })}
              title={meta.priceMode === "live" ? "Live prices from Delta Exchange (click for custom prices)" : "Custom prices (click to follow the feed again)"}
              data-testid="price-mode"
            >
              {meta.priceMode === "live" ? "● Live prices" : "Custom prices"}
            </button>
            <label className="flex items-center gap-1.5 text-xs" title={meta.basket ? "Basket on: quantity and custom-price changes apply to every leg" : "Basket off: each leg keeps its own quantity and price"}>
              <Switch checked={meta.basket} onCheckedChange={(on) => setMeta(asset, { basket: on })} aria-label="Basket" data-testid="basket-switch" />
              Basket
            </label>
            <Button size="sm" variant="ghost" onClick={fresh} data-testid="builder-new">
              New
            </Button>
            <Button size="sm" variant="ghost" onClick={clear} data-testid="builder-clear">
              Clear
            </Button>
          </div>

          {allLegs.length === 0 ? (
            <EmptyState
              title="No legs added"
              description="Start building your strategy by adding option or futures legs"
              className="py-10"
              action={
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => setPicker(true)} data-testid="builder-select-chain" data-tour="add-leg-button">
                    Select from chain
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setBuilderTab("templates")} data-testid="builder-goto-templates">
                    Browse templates
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setBuilderTab("wizard")} title="Tell the wizard your view, move and date" data-testid="builder-goto-wizard">
                    Ask the wizard
                  </Button>
                </div>
              }
            />
          ) : (
            <>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-xs" data-testid="legs-table">
                  <thead>
                    <tr className="micro text-left">
                      <th className="w-6 py-1 pr-1">
                        <input
                          type="checkbox"
                          aria-label="Include every leg"
                          checked={allLegs.length > 0 && allLegs.every((l) => l.enabled !== false)}
                          onChange={(e) => updateLegs(asset, (ls) => ls.map((l) => ({ ...l, enabled: e.target.checked ? true : false })))}
                          data-testid="legs-enable-all"
                        />
                      </th>
                      <th className="py-1 pr-2">Side</th>
                      <th className="py-1 pr-2">Instrument</th>
                      <th className="py-1 pr-2 text-right">Lots</th>
                      <th className="py-1 pr-2 text-right">IV</th>
                      <th className="py-1 pr-2 text-right" title={`USD per ${asset} · ${meta.priceMode === "live" ? "live mark" : "custom"}`}>
                        Price
                      </th>
                      <th className="py-1 pr-2 text-right" title="Position delta (lots × lot size)">
                        Δ
                      </th>
                      <th className="py-1 pr-2 text-right" title="Position theta per day">
                        Θ/d
                      </th>
                      <th className="py-1" />
                    </tr>
                  </thead>
                  <tbody>
                    {allLegs.map((l) => {
                      const on = l.enabled !== false;
                      const g = on ? (perLeg.get(l.id) ?? null) : null;
                      const q = a.quoteFor(l);
                      const mny = moneyness(l, spot);
                      return (
                        <tr key={l.id} className={cn("border-t border-border", !on && "opacity-50", compact && "[&>td]:py-0.5 [&_.micro]:hidden")} data-testid="leg-row" data-leg-id={l.id} data-side={l.side} data-enabled={on} data-density={compact ? "compact" : "comfortable"}>
                          <td className="py-1.5 pr-1">
                            <input type="checkbox" checked={on} onChange={() => updateLegs(asset, (ls) => toggleLegEnabled(ls, l.id))} aria-label={on ? "Exclude this leg from the analysis" : "Include this leg in the analysis"} title={on ? "Untick to see the payoff without this leg" : "Tick to include this leg again"} data-testid="leg-enabled" />
                          </td>
                          <td className="py-1.5 pr-2">
                            <button
                              type="button"
                              onClick={() => updateLegs(asset, (legs) => toggleLegSide(legs, l.id))}
                              className={cn("rounded-[2px] border px-1.5 py-0.5 font-mono text-3xs font-bold uppercase", l.side === "buy" ? "border-buy text-buy" : "border-sell text-sell")}
                              title="Click to toggle Buy / Sell"
                              data-testid="leg-side"
                            >
                              {l.side}
                            </button>
                          </td>
                          <td className="py-1.5 pr-2">
                            <LegInstrument leg={l} moneyness={mny} hasQuote={l.kind === "future" || !!q} onChange={(patch, quote) => updateLegs(asset, (ls) => setLegInstrument(ls, l.id, patch, quote))} />
                          </td>
                          <td className="py-1.5 pr-2 text-right">
                            <span className="inline-flex h-6 items-center rounded-[2px] border border-input font-mono text-xs">
                              <button type="button" className="px-1.5 text-muted-foreground hover:text-foreground" aria-label="Fewer lots" onClick={() => updateLegs(asset, (legs) => setLegLots(legs, l.id, stepLots(l.lots, -1), meta.basket))} data-testid="leg-lots-down">
                                −
                              </button>
                              <input
                                type="number"
                                min={1}
                                step={1}
                                value={l.lots}
                                onChange={(e) => updateLegs(asset, (legs) => setLegLots(legs, l.id, Number(e.target.value), meta.basket))}
                                className="w-12 bg-transparent text-center outline-none"
                                aria-label="Lots"
                                data-testid="leg-lots"
                              />
                              <button type="button" className="px-1.5 text-muted-foreground hover:text-foreground" aria-label="More lots" onClick={() => updateLegs(asset, (legs) => setLegLots(legs, l.id, stepLots(l.lots, 1), meta.basket))} data-testid="leg-lots-up">
                                +
                              </button>
                            </span>
                          </td>
                          <td className="num py-1.5 pr-2 text-right">{l.kind === "future" ? "—" : fmtIv(q?.markIv ?? l.iv)}</td>
                          <td className="num py-1.5 pr-2 text-right">
                            {meta.priceMode === "custom" && l.kind !== "future" ? (
                              <input
                                type="number"
                                step="0.1"
                                min={0}
                                value={l.price}
                                onChange={(e) => updateLegs(asset, (legs) => setLegPrice(legs, l.id, e.target.value, meta.basket))}
                                className="w-20 rounded border border-input bg-transparent px-1 text-right outline-none"
                                aria-label="Custom price"
                                data-testid="leg-price-input"
                              />
                            ) : (
                              <PriceCell value={a.priceFor(l)} title={meta.priceMode === "live" ? "Live price from Delta Exchange" : "Stored price"} />
                            )}
                          </td>
                          <td className={cn("num py-1.5 pr-2 text-right", g ? (g.delta >= 0 ? "text-profit" : "text-loss") : "text-muted-foreground")}>{g ? g.delta.toFixed(4) : "—"}</td>
                          <td className={cn("num py-1.5 pr-2 text-right", g ? (g.theta >= 0 ? "text-profit" : "text-loss") : "text-muted-foreground")}>{g ? fmtMoney(g.theta, money, { signed: true }) : "—"}</td>
                          <td className="py-1.5 text-right">
                            <button type="button" className="text-muted-foreground hover:text-loss" title="Delete this leg" aria-label="Delete this leg" onClick={() => removeLeg(asset, l.id)} data-testid="leg-delete">
                              ✕
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs text-muted-foreground" data-testid="builder-netline">
                <span>Lot = {lotSize ?? "…"} {asset}</span>
                <span>
                  Net {net !== null && net >= 0 ? "credit" : "debit"} <b className="text-foreground">{perUnit === null ? "—" : Math.abs(perUnit).toFixed(1)}</b> / {asset} → <b className={cn(net !== null && net >= 0 ? "text-profit" : "text-foreground")}>{net === null ? "—" : fmtMoney(Math.abs(net), money)}</b>
                </span>
                <span>Net Δ <b className={cn(g && g.delta < 0 ? "text-loss" : "text-foreground")}>{g ? `${g.delta >= 0 ? "+" : ""}${g.delta.toFixed(4)}` : "—"}</b></span>
                <span>Net Θ/day <b className={cn(g && g.theta < 0 ? "text-loss" : "text-profit")}>{g ? fmtMoney(g.theta, money, { signed: true }) : "—"}</b></span>
                <span>Net ν/1% <b className={cn(g && g.vega < 0 ? "text-loss" : "text-profit")}>{g ? fmtMoney(g.vega, money, { signed: true }) : "—"}</b></span>
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setPicker(true)} disabled={remaining === 0} title={remaining ? "Select option from live options chain" : limitTitle} data-testid="builder-select-chain" data-tour="add-leg-button">
                  Select from chain
                </Button>
                <Button size="sm" variant="outline" onClick={() => setFuture(true)} disabled={remaining === 0} title={remaining ? "Add a perpetual futures contract" : limitTitle} data-testid="builder-add-future">
                  + Future
                </Button>
                <span className="ml-auto self-center font-mono text-3xs text-muted-foreground" data-testid="builder-remaining">
                  {remaining} of {NEW_STRATEGY_LEGS} slots left · max {MAX_ACTIVE_LEGS} active
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3 rounded border border-border p-3 sm:grid-cols-3" data-testid="builder-ticket">
                <div>
                  <div className="micro">Premium at mark</div>
                  <div className={cn("num text-[15px] font-medium", net !== null && net >= 0 ? "text-profit" : "")} data-testid="ticket-net">
                    {net === null ? "—" : fmtMoney(net, money, { signed: true })}
                  </div>
                  <div className="micro">{perUnit === null ? "" : `${Math.abs(perUnit).toFixed(1)} / ${asset} × ${lotSize ?? "…"} ${asset} · ${net !== null && net >= 0 ? "credit" : "debit"}`}</div>
                </div>
                <div title="Per leg: notional × exchange fee %, capped at a share of the premium for options, plus GST">
                  <div className="micro">Fees · est.</div>
                  <div className="num text-[15px] font-medium" data-testid="ticket-fees">{fees === null || noFeeFigures ? "—" : fmtMoney(fees.total, money)}</div>
                  <div className="micro truncate" {...(feeUnconfirmed !== null ? { title: feeUnconfirmed } : {})}>{broker ? `taker · ${legs.length} ${legs.length === 1 ? "leg" : "legs"} · ${broker.name.replace("Delta Exchange", "Delta")} ${broker.feePct}%${Number(broker.gstPct) ? " + GST" : ""}${feeUnconfirmed !== null ? " · not confirmed" : ""}` : "no exchange configured"}</div>
                </div>
                <div>
                  <div className="micro">{total === null ? "Total" : total.kind === "debit" ? "Total debit" : "Total credit"}</div>
                  <div className={cn("num text-[15px] font-medium", total?.kind === "credit" ? "text-profit" : "")} data-testid="ticket-total" data-kind={total?.kind}>
                    {total === null ? "—" : fmtMoney(total.amount, money)}
                  </div>
                  <div className="micro">{total === null ? "" : noFeeFigures ? "premium only · no fee figures" : totalIsMaxLoss ? "= max loss · fees incl." : total.kind === "debit" ? "premium + fees" : "premium − fees"}</div>
                </div>
                <div>
                  <div className="micro">P&amp;L at target</div>
                  <div className={cn("num text-[15px] font-medium", result ? (result.target.pnlTarget >= 0 ? "text-profit" : "text-loss") : "")} data-testid="ticket-target">
                    {result ? fmtMoney(result.target.pnlTarget, money, { signed: true }) : "—"}
                  </div>
                  <div className="micro">{result ? `${fmtStrike(String(a.targetPrice))} · ${a.targetDays === 0 ? "today" : `+${a.targetDays}d`}` : ""}</div>
                </div>
                <div>
                  <div className="micro">Margin est.</div>
                  <div className="num text-[15px] font-medium" data-testid="ticket-margin">
                    {margin === null ? "—" : fmtMoney(margin, money)}
                  </div>
                  <div className="micro" data-testid="ticket-pop">
                    {result ? `POP ${Number.isFinite(result.pop) ? `${(result.pop * 100).toFixed(0)}%` : "—"} · R:R ${Number.isFinite(result.rewardRisk) ? `1 : ${result.rewardRisk.toFixed(2)}` : "∞"}` : margin === null ? "" : "worst expiry loss"}
                  </div>
                </div>
                <div>
                  <div className="micro">Width</div>
                  <div className="num text-[15px] font-medium" data-testid="ticket-width">{width ? fmtStrike(String(Math.round(width.width))) : "—"}</div>
                  <div className="micro">{width ? `${width.strikes} strikes${width.pct !== null ? ` · ${width.pct.toFixed(1)}% of spot` : ""}` : legs.length ? "single strike" : ""}</div>
                </div>
              </div>
            </>
          )}
          <div className="mt-3 flex gap-2">
            <Button size="sm" variant="outline" disabled={legs.length === 0} onClick={() => (meta.name.trim() && meta.draftId ? onSave(meta.name.trim(), "draft") : setSaveIntent("draft"))} data-testid="builder-save">
              {meta.draftId ? "Update" : "Save draft"}
            </Button>
            <span className="flex-1" />
            <Button size="sm" disabled={legs.length === 0} onClick={() => openTrade({ strategyId: null })} title="Simulated positions at live prices · no real orders" data-testid="builder-paper-trade" data-tour="paper-trade-button">
              Paper trade
            </Button>
            <Button size="sm" variant="outline" disabled={legs.length === 0} onClick={() => openTrade({ strategyId: null })} title="Real orders on the exchange (arrives with the next release)" data-testid="builder-live-trade">
              Live trade
            </Button>
          </div>
          <TemplatesStrip />
        </TabsContent>
        <TabsContent value="templates" className="min-h-0 flex-1 overflow-auto">
          <TemplatesPanel />
        </TabsContent>
        <TabsContent value="wizard" className="min-h-0 flex-1 overflow-hidden">
          <WizardPanel />
        </TabsContent>
      </Tabs>
      <SaveDraftDialog open={saveIntent !== null} onOpenChange={(o) => !o && setSaveIntent(null)} initialName={isTemplateName(meta.name) ? "" : meta.name} suggest={suggest} intent={saveIntent ?? "draft"} onSave={(n) => onSave(n, saveIntent ?? "draft")} />
      <ChainPickerDialog open={picker} onOpenChange={setPicker} remaining={remaining} />
      <FutureDialog open={future} onOpenChange={setFuture} />
    </section>
  );
}
