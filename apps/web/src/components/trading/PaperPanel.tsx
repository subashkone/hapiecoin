"use client";
// Paper Trades tab (HC-TR-058..067; HC-TR-156, 157 lifecycle): search, sort (incl. expiry), lifecycle chips Open ·
// Expiring ≤ 1d · Closed, refresh, the P&L strip, strategy cards with start / expiry, live P&L and a sparkline,
// Details / Go live / Stop / Delete, pagination and the empty state.
// HC-TR-250..252: the list read by coin and by who opened the trade (Autopilot or the trader), every chip with its
// count; the time a trade was held on its card; one line that adds up the trades on screen.
import { AUTOPILOT_PAPER_ONLY_MESSAGE, type Strategy, type Underlying, UNDERLYINGS, type StrategyLeg, type StrategyOrder, CLOSE_REASON_LABELS, MAX_STRATEGY_NAME, nearestSettlement, settlementMsOf, toDecimal } from "@hapiecoin/schema";
import { Button, EmptyState, cn, toast } from "@hapiecoin/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useCallback, useMemo, useRef, useState, useEffect } from "react";
import { strategyKeys, useCreateStrategy, useDeleteStrategy, useStrategies } from "@/lib/api/strategies";
import { useAccountPositions, useLiveCancelOrder, useLiveRepriceOrder, useLiveRetry, useLiveSync } from "@/lib/api/live";
import { type AccountRef, accountKey, accountLabel, accountRefOf } from "@/lib/accounts";
import { useBrokers, useCredential, useReadOnlyAccounts, useSettings } from "@/lib/api/queries";
import { type MindfulPauseInfo, mindfulFor } from "@/lib/strategy/mindful";
import { BatchLiveDialog } from "./BatchLiveDialog";
import { RetryDialog } from "./RetryDialog";
import { RestingOrderDialog, type RestingMode } from "./RestingOrderDialog";
import { NetPositionsPanel } from "./NetPositionsPanel";
import { AccountSnapshotCard } from "./AccountSnapshotCard";
import { ReconcileDialog, driftTitle } from "./ReconcileDialog";
import { type DriftRow, driftFor, isSettling } from "@/lib/strategy/drift";
import { syncMessage } from "@/lib/strategy/unconfirmed";
import { fmtMoney } from "@/lib/money";
import { useUiStore } from "@/lib/store";
import { dataOnly, readOnlyAccount } from "@/lib/venue";
import { fmtDateTime, fmtExpiry } from "@/lib/format";
import { settlementHourUtc } from "@/lib/pricing/legs";
import { type Lifecycle, type TradeSource, dayPnl, daysLeft, expiryOf, fmtLeg, feesOf, heldOf, lifecycleOf, openLegs, pnlSeries, sourceOf, summaryOf } from "@/lib/strategy/paper";
import { getVenueCore } from "@hapiecoin/venues/core";
import type { PaperBook } from "@/lib/strategy/usePaper";
import { usePortfolio } from "@/lib/strategy/usePortfolio";
import { AdjustedBadge, ModePill } from "./StrategyDetailsDialog";
import { TradingEnvTag } from "./TradingEnvTag";
import { firedLabel, firedRule, rulesLine } from "./RuleDialog";
import { CardFigures } from "./CardFigures";
import { StopPaperDialog } from "./StopPaperDialog";
import { ExchangeChips, useExchangeScope } from "./ExchangeChips";
import { elsewhere, exchangeLabel, inScope } from "@/lib/strategy/exchange-scope";

export const PAGE = 10;
type SortKey = "pnl" | "date" | "name" | "expiry";
const LIFE: readonly { key: Lifecycle; label: string }[] = [
  { key: "open", label: "Open" },
  { key: "expiring", label: "Expiring ≤ 1d" },
  { key: "closed", label: "Closed" },
];
/** HC-TR-250: who opened the trade. Paper only: an Autopilot trade never goes live (ADR-108). */
const SOURCES: readonly { key: TradeSource | null; label: string; title: string }[] = [
  { key: null, label: "All", title: "Trades opened by Autopilot and by you" },
  { key: "autopilot", label: "Autopilot", title: "Paper trades Autopilot opened from a strategy" },
  { key: "manual", label: "By me", title: "Paper trades you placed yourself" },
];
const CHIP = "rounded-full border px-2.5 py-0.5 text-xs";
const chipCls = (on: boolean) => cn(CHIP, on ? "border-foreground text-foreground" : "border-border text-muted-foreground hover:text-foreground");

/** A resting limit entry (ADR-083): pending, a limit, not an exit; it can be cancelled or re-priced from the card. */
function isResting(o: StrategyOrder): boolean {
  return o.state === "pending" && o.orderType === "limit" && o.limitPrice !== null && o.purpose !== "exit";
}
/** Entries the trader can retry: refused by the venue, or cancelled (by the exchange or from the card), on a leg still open (the executor retries those only). */
function unplaced(s: Strategy): StrategyOrder[] {
  const openLegs = new Set(s.legs.filter((l) => l.status === "open").map((l) => l.id));
  return s.orders.filter((o) => (o.state === "failed" || o.state === "cancelled") && o.purpose !== "exit" && openLegs.has(o.legId));
}

export function Sparkline({ series, className }: { series: number[]; className?: string }) {
  const W = 150;
  const H = 28;
  const pad = 2;
  const min = Math.min(0, ...series);
  const max = Math.max(0, ...series);
  const rng = max - min || 1;
  const x = (i: number) => (pad + ((W - 2 * pad) * i) / Math.max(1, series.length - 1)).toFixed(1);
  const y = (v: number) => (pad + (H - 2 * pad) * (1 - (v - min) / rng)).toFixed(1);
  const last = series.at(-1) ?? 0;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={cn("h-7 w-[150px]", className)} aria-label="P&L sparkline" role="img" data-testid="sparkline">
      <polyline points={series.map((v, i) => `${x(i)},${y(v)}`).join(" ")} fill="none" stroke={last >= 0 ? "hsl(var(--profit))" : "hsl(var(--loss))"} strokeWidth="1.5" />
    </svg>
  );
}

/** `byClose`: the date sort reads the exit time (closed trades, newest exit first; HC-TR-252). */
export function sortStrategies(rows: Strategy[], key: SortKey, totalOf: (s: Strategy) => number, byClose = false): Strategy[] {
  const r = rows.slice();
  const at = (s: Strategy) => new Date((byClose ? s.closedAt : null) ?? s.startedAt ?? s.createdAt).getTime();
  if (key === "date") r.sort((a, b) => at(b) - at(a));
  else if (key === "name") r.sort((a, b) => a.name.localeCompare(b.name));
  else if (key === "expiry") r.sort((a, b) => (expiryOf(a)?.nearest ?? "9999").localeCompare(expiryOf(b)?.nearest ?? "9999") || a.name.localeCompare(b.name));
  else r.sort((a, b) => totalOf(b) - totalOf(a));
  return r;
}

/**
 * The position a closed strategy held at the moment it closed (HC-TR-172): the legs booked in that closing batch (a
 * partial exit or a rolled-out leg closed earlier and is not part of it), same-symbol rows merged.
 */
export function heldAtClose(s: Strategy): { kind: StrategyLeg["kind"]; side: StrategyLeg["side"]; strike: string; expiry: string; symbol: string; lots: number; price: string; iv: number | null }[] {
  const out: ReturnType<typeof heldAtClose> = [];
  for (const l of s.legs) {
    if (l.entryPrice === null || l.closedAt === null || l.closedAt !== s.closedAt) continue;
    const same = out.find((o) => o.symbol === l.symbol && o.side === l.side);
    if (same) same.lots += l.lots;
    else out.push({ kind: l.kind, side: l.side, strike: l.strike, expiry: l.expiry, symbol: l.symbol, lots: l.lots, price: l.exitPrice ?? l.price, iv: l.iv });
  }
  return out;
}
/** True when a dated leg of the closed position has already settled: the same contracts cannot be traded again. */
export function reenterExpired(s: Strategy, now = Date.now()): boolean {
  const n = nearestSettlement(heldAtClose(s), s.asset);
  return n !== null && n.ms <= now;
}

export function PaperPanel({ book, feedLive, kind = "paper" }: { book: PaperBook; feedLive: boolean; kind?: "paper" | "live" }) {
  const { data, isLoading, isError, refetch } = useStrategies();
  const qc = useQueryClient();
  const openDetails = useUiStore((s) => s.openDetails);
  const del = useDeleteStrategy();
  const create = useCreateStrategy();
  const retry = useLiveRetry();
  const sync = useLiveSync();
  const cancelOrder = useLiveCancelOrder();
  const repriceOrder = useLiveRepriceOrder();
  // GAPS #61 / ADR-083: the resting limit entry a dialog is open for
  const [resting, setResting] = useState<{ strategyId: string; orderId: string; mode: RestingMode } | null>(null);
  const { data: brokers } = useBrokers();
  const { data: credential } = useCredential();
  const { data: settings } = useSettings();
  // HC-TR-182: the Mindful pause for Trade All → Live is decided when the dialog opens and holds while it is open
  const [batchMindful, setBatchMindful] = useState<MindfulPauseInfo | null>(null);
  // HC-TR-186: a retry sends real orders again, so it asks for the word in its own dialog
  const [retryForId, setRetryForId] = useState<string | null>(null);
  const retryFor = retryForId ? (data ?? []).find((x) => x.id === retryForId) ?? null : null; // the live row, not a snapshot
  const restingStrategy = resting ? (data ?? []).find((x) => x.id === resting.strategyId) ?? null : null;
  const restingOrder = resting && restingStrategy ? restingStrategy.orders.find((o) => o.id === resting.orderId) ?? null : null;
  useEffect(() => {
    // the list polls: once nothing is failed any more (a retry landed, or the reconciler filled it) the dialog has nothing to send
    if (retryForId && retryFor && !unplaced(retryFor).length) setRetryForId(null);
  }, [retryForId, retryFor]);
  const connected = (credential?.items.length ?? 0) > 0;
  const openTrade = useUiStore((s) => s.openTrade);
  const paneSource = useUiStore((s) => s.paneSource);
  const followStrategy = useUiStore((s) => s.followStrategy);
  const openAdjust = useUiStore((s) => s.openAdjust);
  const openAlerts = useUiStore((s) => s.openAlerts);
  const openRules = useUiStore((s) => s.openRules);
  const workspaceTab = useUiStore((s) => s.workspaceTab);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const [batch, setBatch] = useState(false);
  // the Reconcile click re-reads the exchange first; only that click shows a spinner, never the background poll
  const [reconcilePending, setReconcilePending] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [openSort, setOpenSort] = useState<SortKey>("pnl");
  // HC-TR-252: the closed list has a sort of its own, the exit time first; the open lists keep the trader's
  const [closedSort, setClosedSort] = useState<SortKey>("date");
  const [page, setPage] = useState(1);
  const [stopId, setStopId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [reenterId, setReenterId] = useState<string | null>(null);
  // Re-enter (HC-TR-172): the legs this strategy held, as a fresh draft at today's marks, handed to the trade dialog
  // of this tab; the entry prices and the capital check happen there, nothing is placed here
  const reenter = (s: Strategy) => {
    const legs = heldAtClose(s).map((l) => {
      const mark = book.priceOf(s, { ...l, id: "", entryPrice: null, exitPrice: null, status: "open", isAdjustment: false, position: 0, openedAt: null, closedAt: null, orderId: null });
      return { kind: l.kind, side: l.side, strike: l.strike, expiry: l.expiry, symbol: l.symbol, lots: l.lots, price: mark !== null ? toDecimal(mark, 2) : l.price, ...(l.iv !== null ? { iv: l.iv } : {}) };
    });
    setReenterId(s.id);
    create.mutate(
      { name: `${s.name} re-entry`.slice(0, MAX_STRATEGY_NAME), asset: s.asset, venue: s.venue, templateName: s.templateName, legs },
      {
        onSuccess: (d) => {
          setReenterId(null);
          // the trade dialog reads the draft from the list: it goes into the cache now, before the refetch lands
          qc.setQueryData<Strategy[]>(strategyKeys.list(), (old) => (old && !old.some((x) => x.id === d.id) ? [d, ...old] : old));
          openTrade({ strategyId: d.id, mode: kind });
        },
        onError: (e) => {
          setReenterId(null);
          toast.error("Could not re-enter", { description: e.message });
        },
      },
    );
  };
  const q = search.trim().toLowerCase();
  const [life, setLife] = useState<Lifecycle>("open");
  const sort = life === "closed" ? closedSort : openSort;
  const setSort = life === "closed" ? setClosedSort : setOpenSort;
  // HC-TR-346 (ADR-173): `every` and `everyClosed` are the tab's trades on every exchange; `all` and `closed` are the
  // ones of the exchange the list shows (the header's, unless the trader picked another chip). With one exchange in
  // play they are the same arrays. The list, its chips and its figures read the scoped pair; the checks that must not
  // stop for a trade out of view (order polling, the out-of-sync read, a link to a trade) read every exchange.
  const every = useMemo(() => (data ?? []).filter((s) => s.status === kind), [data, kind]);
  // closed = archived strategies that were traded in this mode; they stay on this tab under the Closed chip (ADR-059)
  const everyClosed = useMemo(() => (data ?? []).filter((s) => s.status === "archived" && s.tradingMode === kind), [data, kind]);
  const scope = useExchangeScope(useMemo(() => [...every, ...everyClosed], [every, everyClosed]));
  // ADR-182: where this user could place single orders on the exchange in view, the chip does not say "no live trading"
  // over a ticket for real orders. The key list is the one the account card reads (one request between them), and is
  // asked for only on an exchange whose account is read: on Delta and on Deribit nothing is asked
  const readOnlyKeys = useReadOnlyAccounts(kind === "live" && scope.about !== null && scope.dataOnly && readOnlyAccount(scope.about));
  const ordersHere = scope.about !== null && (readOnlyKeys.data?.orderable ?? []).includes(scope.about);
  const all = useMemo(() => inScope(every, scope.on), [every, scope.on]);
  const closed = useMemo(() => inScope(everyClosed, scope.on), [everyClosed, scope.on]);
  const scopedData = useMemo(() => (scope.on === null || data === undefined ? data : inScope(data, scope.on)), [data, scope.on]);
  // ADR-068: with several keys on an exchange the tab can be read per account (every strategy stays tagged with its key)
  const accounts = useMemo(() => credential?.items ?? [], [credential]);
  const [accountFilter, setAccountFilter] = useState<string | null>(null);
  const accountOf = useCallback((s: Strategy) => accountRefOf(s, accounts)?.accountId ?? null, [accounts]);
  const expiring = all.filter((s) => lifecycleOf(s) === "expiring"); // per render: the clock moves, the list does not
  const lifeRows = life === "closed" ? closed : life === "expiring" ? expiring : all;
  const everyLifeRows = life === "closed" ? everyClosed : life === "expiring" ? every.filter((s) => lifecycleOf(s) === "expiring") : every;
  // HC-TR-250, HC-TR-251: the coin and who opened the trade. A group is offered only when it would split the tab
  // (two coins traded, at least one Autopilot trade), and each chip counts what it would show under the other filters.
  const [coin, setCoin] = useState<Underlying | null>(null);
  const [source, setSource] = useState<TradeSource | null>(null);
  const coins = useMemo(() => UNDERLYINGS.filter((a) => all.some((s) => s.asset === a) || closed.some((s) => s.asset === a)), [all, closed]);
  const hasAuto = useMemo(() => kind === "paper" && (all.some((s) => s.autopilotPlaybookId) || closed.some((s) => s.autopilotPlaybookId)), [all, closed, kind]);
  const coinOn = coin !== null && coins.length > 1 && coins.includes(coin) ? coin : null;
  const accountOn = accountFilter !== null && accounts.some((a) => a.id === accountFilter) ? accountFilter : null;
  const sourceOn = hasAuto ? source : null;
  const passes = useCallback(
    (s: Strategy, skip?: "coin" | "source" | "account") =>
      (skip === "coin" || coinOn === null || s.asset === coinOn) && (skip === "source" || sourceOn === null || sourceOf(s) === sourceOn) && (skip === "account" || accountOn === null || accountOf(s) === accountOn),
    [coinOn, sourceOn, accountOn, accountOf],
  );
  const filtered = coinOn !== null || sourceOn !== null || accountOn !== null;
  // what the list is narrowed to, in words: the summary line and the empty state both say it
  const sourceLabel = sourceOn === "autopilot" ? "Autopilot" : sourceOn === "manual" ? "By me" : null;
  const accountOnLabel = accountOn !== null ? accountLabel(accounts, accountOn) : null;
  const clearFilters = () => { setCoin(null); setSource(null); setAccountFilter(null); setPage(1); };
  const accountRows = useMemo(() => lifeRows.filter((s) => passes(s)), [lifeRows, passes]);
  // ADR-029: the API reconciles pending orders in the background; while any are pending, poll the list so chips update
  const anyPending = kind === "live" && every.some((s) => s.orders.some((o) => o.state === "pending"));
  useEffect(() => {
    if (!anyPending) return;
    const id = setInterval(() => void refetch(), 10_000);
    return () => clearInterval(id);
  }, [anyPending, refetch]);
  // nothing followed yet on this tab: the pane follows the first card (HC-TR-143)
  useEffect(() => {
    if (workspaceTab !== kind || paneSource !== null) return;
    const first = all[0];
    if (first) followStrategy(first.id);
  }, [workspaceTab, kind, paneSource, all, followStrategy]);
  const rows = useMemo(() => sortStrategies(accountRows.filter((s) => !q || `${s.name} ${s.asset} ${s.templateName}`.toLowerCase().includes(q)), sort, (s) => book.pnlOf(s).total, life === "closed"), [accountRows, q, sort, book, life]);
  // HC-TR-253: the estimated exchange fees of a trade so far, under its venue's published rule
  const feeOf = useCallback((s: Strategy) => feesOf(s, book.lotSizeOf(s.asset, s.venue), getVenueCore(s.venue).feeRule)?.total ?? null, [book]);
  const showSummary = life === "closed" || filtered || q !== "";
  const summary = useMemo(() => (showSummary ? summaryOf(rows, (s) => book.pnlOf(s).total, feeOf) : null), [showSummary, rows, book, feeOf]);
  // HC-TR-256: one figure for the tab, open and closed together, after fees, under the coin / opener / account chips
  const overall = useMemo(() => {
    const totalOf = (s: Strategy) => book.pnlOf(s).total;
    const o = summaryOf(all.filter((s) => passes(s)), totalOf, feeOf);
    const c = summaryOf(closed.filter((s) => passes(s)), totalOf, feeOf);
    return { open: o.trades, closed: c.trades, net: o.net + c.net, fees: o.fees + c.fees };
  }, [all, closed, passes, book, feeOf]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const current = Math.min(page, pages);
  const slice = rows.slice((current - 1) * PAGE, current * PAGE);
  // HC-TR-268: a link that names a trade (/desk?tab=paper&strategy=id, from the Autopilot screen) turns the list to
  // its card: the chips and the search that would hide it are cleared, the page that holds it is shown and the card is
  // scrolled into view. The list is sorted by live P&L, and on arrival the prices are not in yet: the trade moves to
  // another page a moment later. So the list stays ON the trade (pinned) for as long as it is the one the pane follows,
  // until the trader turns the page, sorts, searches or picks a chip; and it keeps the card in view until the first
  // press, wheel or key in the list.
  const linked = useSearchParams().get("strategy");
  const [pin, setPin] = useState<string | null>(null);
  const [keepInView, setKeepInView] = useState(false);
  const [pinnedFor, setPinnedFor] = useState<string | null>(null);
  if (linked && linked !== pinnedFor && workspaceTab === kind && (every.some((s) => s.id === linked) || everyClosed.some((s) => s.id === linked))) {
    // (state set while rendering, as React asks for state derived from a prop or a read: no effect, no extra paint)
    setPinnedFor(linked);
    setLife(every.some((s) => s.id === linked) ? "open" : "closed");
    setSearch("");
    clearFilters();
    setPin(linked);
    setKeepInView(true);
  }
  // the pin holds only while the pane still follows that trade: a press on another card lets go of it
  const pinOn = pin !== null && paneSource?.kind === "strategy" && paneSource.id === pin ? pin : null;
  // HC-TR-348: the trade a link names may sit on another exchange than the list shows: the list turns to that exchange,
  // once per link (the choice lives in the store, so it is set after the paint, not during it; after that the chips
  // and the header are the trader's again)
  const pinVenue = pin !== null ? ((every.find((s) => s.id === pin) ?? everyClosed.find((s) => s.id === pin))?.venue ?? null) : null;
  const scopeOn = scope.on;
  const pickScope = scope.pick;
  const turnedFor = useRef<string | null>(null);
  useEffect(() => {
    if (pin === null || pinVenue === null || turnedFor.current === pin) return;
    turnedFor.current = pin;
    if (scopeOn !== null && scopeOn !== pinVenue) pickScope(pinVenue);
  }, [pin, pinVenue, scopeOn, pickScope]);
  const pinAt = pinOn ? rows.findIndex((s) => s.id === pinOn) : -1;
  if (pinAt >= 0 && Math.floor(pinAt / PAGE) + 1 !== current) setPage(Math.floor(pinAt / PAGE) + 1);
  const pinShown = pinOn !== null && slice.some((s) => s.id === pinOn);
  useEffect(() => {
    if (!pinOn || !pinShown || !keepInView) return;
    const card = document.querySelector<HTMLElement>(`[data-testid="${kind}-card"][data-id="${CSS.escape(pinOn)}"]`);
    // (jsdom has no scrollIntoView)
    card?.scrollIntoView?.({ block: "center" });
    card?.focus({ preventScroll: true });
    // again whenever its place in the list changes (pinAt), until the trader touches the list
  }, [pinOn, pinShown, pinAt, keepInView, kind]);
  /** The trader turns the page, sorts, searches or picks a chip: the list is theirs again. */
  const turn = (n: number) => {
    setPin(null);
    setPage(n);
  };
  const money = book.money;
  const totals = all.reduce(
    (acc, s) => {
      const p = book.pnlOf(s);
      acc.total += p.total;
      acc.day += dayPnl(s, p.total);
      acc.open += p.openLegs;
      return acc;
    },
    { total: 0, day: 0, open: 0 },
  );
  const stopping = stopId ? every.find((s) => s.id === stopId) ?? null : null; // (by id over every exchange: a chip pressed meanwhile must not lose the dialog's trade)
  // HC-TR-113 / 116 / 138: net greeks and the margin estimate across this tab's strategies, priced in the worker
  const portfolio = usePortfolio(scopedData, book, kind);
  // HC-TR-175 (ADR-068): every live strategy is compared with the positions of the account it trades through, one
  // read per distinct account; a strategy from before accounts on an exchange with several keys names none and is
  // left out of the check (its card says so)
  // stable inputs for the batch dialog: its selection effect keys on these arrays, so a fresh filter per render would reset what the trader unticked (ADR-069 fix)
  const batchStrategies = useMemo(() => all.filter((s) => !dataOnly(s.venue)), [all]);
  const batchBrokers = useMemo(() => (brokers ?? []).filter((b) => !dataOnly(b.venue)), [brokers]);
  const refs = useMemo(() => {
    const m = new Map<string, AccountRef>();
    if (kind === "live") for (const s of every) {
      const ref = accountRefOf(s, accounts);
      if (ref && ref.accountId !== null) m.set(accountKey(ref.brokerId, ref.accountId), ref);
    }
    return [...m.values()];
  }, [every, accounts, kind]);
  const wallet = useAccountPositions(refs, kind === "live" && connected);
  // the wallet behind the tab: the settling-asset balance of every account the tab's strategies trade through (ADR-068)
  // (under a scope, only the accounts the shown trades go through: the margin tile is about them)
  const shownKeys = scope.on === null ? null : new Set(all.map((s) => accountRefOf(s, accounts)).filter((r): r is AccountRef => r !== null && r.accountId !== null).map((r) => accountKey(r.brokerId, r.accountId)));
  const walletReads = shownKeys === null ? [...wallet.byKey.values()] : [...wallet.byKey.entries()].filter(([k]) => shownKeys.has(k)).map(([, d]) => d);
  const walletRows = walletReads.map((d) => ["USD", "USDT", "INR"].map((a) => d.balances.find((b) => b.asset === a)).find((b) => b !== undefined) ?? d.balances[0]).filter((r) => r !== undefined);
  const walletAccounts = walletReads.length;
  // HC-TR-160: the exchange's net position per contract against the open live legs; a stop, a manual close or a
  // liquidation on the exchange leaves a strategy out of sync until it is reconciled (HC-TR-161)
  // only a fresh, successful read counts: a venue that did not answer is 503 (never an empty list), and a stale
  // snapshot kept after an error must not be compared with fresh legs
  const driftReady = kind === "live" && refs.length > 0 && wallet.ready && wallet.error === null;
  const drift = useMemo(() => {
    const out = new Map<string, DriftRow[]>();
    if (!driftReady) return out;
    for (const ref of refs) {
      const read = wallet.byKey.get(accountKey(ref.brokerId, ref.accountId));
      if (!read) continue;
      const mine = every.filter((s) => { const r = accountRefOf(s, accounts); return r !== null && r.accountId === ref.accountId && r.brokerId === ref.brokerId; });
      for (const [id, rows] of driftFor(read.positions, mine, (a) => book.lotSizeOf(a), Date.now())) out.set(id, rows);
    }
    return out;
  }, [driftReady, refs, wallet.byKey, wallet.updatedAt, every, accounts, book]); // updatedAt: an unchanged read still moves the clock past the settling window
  // the banner counts what the list shows; a trade out of view that needs the trader marks its exchange's chip (HC-TR-348)
  const driftShown = scope.on === null ? drift.size : all.filter((s) => drift.has(s.id)).length;
  const attention = (v: string): string | null => {
    const mine = every.filter((s) => s.venue === v);
    const n = { exit: mine.filter((s) => s.exitIncompleteAt).length, sync: mine.filter((s) => drift.has(s.id)).length, soon: mine.filter((s) => lifecycleOf(s) === "expiring").length };
    const unread = kind === "live" && connected && wallet.error !== null && mine.length > 0; // the banner that says so sits in the list, which is out of view
    const said = [...(n.exit ? [`${n.exit} with an exit incomplete`] : []), ...(n.sync ? [`${n.sync} out of sync with the exchange`] : []), ...(unread ? ["the exchange's positions could not be read, the out-of-sync check is paused"] : []), ...(n.soon ? [`${n.soon} expiring within a day`] : [])];
    return said.length ? `${exchangeLabel(v)}: ${said.join(" · ")}` : null;
  };
  const scopeLabel = scope.on !== null ? exchangeLabel(scope.on) : null;
  // what the scope leaves out, in words: under this status and the chips in force. And when the shown exchange holds
  // no trade at all on this tab, under any status: a tab whose only trades are another exchange's closed ones must not
  // read as an empty account (a status that is empty on every exchange is not the exchange's doing and says so itself)
  const bare = life === "open" && all.length === 0 && closed.length === 0;
  const outOfView = scope.on === null ? "" : elsewhere(everyLifeRows.filter((s) => passes(s)), scope.on) || (bare ? [elsewhere(everyClosed, scope.on)].filter(Boolean).map((t) => `${t}, under another status`).join("") : "");
  const [reconcileId, setReconcileId] = useState<string | null>(null);
  const reconciling = reconcileId ? (every.find((s) => s.id === reconcileId) ?? null) : null;
  // the price a gone leg is booked at: the exchange's mark while it still quotes the contract, else the pane's mark
  // (the position is usually gone, so the venue has none), else the dialog falls back to the entry
  const markFor = (st: Strategy, o: StrategyOrder): string | null => {
    const leg = st.legs.find((l) => l.id === o.legId);
    const p = leg ? book.priceOf(st, leg) : null;
    return p === null || p === undefined || !Number.isFinite(p) ? null : toDecimal(p, 4);
  };
  const venueMarkOf = useCallback((l: StrategyLeg) => wallet.positions.find((p) => p.symbol === l.symbol)?.mark ?? (reconciling ? (book.priceOf(reconciling, l)?.toString() ?? null) : null), [wallet.positions, reconciling, book]);
  const marginTotal = walletRows.length ? walletRows.reduce((sum, r) => sum + Number(r.balance), 0) : null;
  return (
    <section className="flex h-full min-h-0 flex-col" onPointerDownCapture={() => setKeepInView(false)} onWheelCapture={() => setKeepInView(false)} onKeyDownCapture={() => setKeepInView(false)} data-testid={`${kind}-panel`} data-count={all.length}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <input value={search} onChange={(e) => { setSearch(e.target.value); turn(1); }} placeholder={`Search ${kind} trades...`} className="h-7 w-full rounded sm:w-[200px] border border-input bg-background px-2 text-xs" aria-label={`Search ${kind} trades`} data-testid={`${kind}-search`} />
        <select value={sort} onChange={(e) => { setSort(e.target.value as SortKey); turn(1); }} className="h-7 rounded border border-input bg-background px-2 text-xs" aria-label="Sort" data-testid={`${kind}-sort`}>
          <option value="pnl">Sort · P&L</option>
          <option value="date">Sort · Date</option>
          <option value="name">Sort · Name</option>
          <option value="expiry">Sort · Expiry</option>
        </select>
        <div className="flex items-center gap-1" role="group" aria-label="Lifecycle" data-testid={`${kind}-life`}>
          {LIFE.map((l) => {
            const n = (l.key === "closed" ? closed : l.key === "expiring" ? expiring : all).filter((s) => passes(s)).length;
            return (
              <button key={l.key} type="button" aria-pressed={life === l.key} onClick={() => { setLife(l.key); turn(1); }} className={cn("rounded-full border px-2.5 py-0.5 text-xs", life === l.key ? "border-foreground text-foreground" : "border-border text-muted-foreground hover:text-foreground", l.key === "expiring" && n > 0 && life !== l.key && "text-warning")} data-testid={`${kind}-life-${l.key}`} data-count={n}>
                {l.label} <span className="text-muted-foreground">{n}</span>
              </button>
            );
          })}
        </div>
        <ExchangeChips scope={scope} testId={kind} countOf={(v) => everyLifeRows.filter((s) => passes(s) && (v === null || s.venue === v)).length} attention={attention} onPick={() => turn(1)} />
        {coins.length > 1 ? (
          <div className="flex items-center gap-1" role="group" aria-label="Coin" data-testid={`${kind}-coins`}>
            <span className="micro">Coin</span>
            {[null, ...coins].map((a) => {
              const n = lifeRows.filter((s) => passes(s, "coin") && (a === null || s.asset === a)).length;
              return (
                <button key={a ?? "all"} type="button" aria-pressed={coinOn === a} onClick={() => { setCoin(a); turn(1); }} className={chipCls(coinOn === a)} title={a === null ? "Every coin" : `Only ${a} trades`} data-testid={`${kind}-coin-${a ?? "all"}`} data-count={n}>
                  {a ?? "All"} <span className="text-muted-foreground">{n}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        {hasAuto ? (
          <div className="flex items-center gap-1" role="group" aria-label="Opened by" data-testid={`${kind}-sources`}>
            <span className="micro">Opened by</span>
            {SOURCES.map((o) => {
              const n = lifeRows.filter((s) => passes(s, "source") && (o.key === null || sourceOf(s) === o.key)).length;
              return (
                <button key={o.key ?? "all"} type="button" aria-pressed={sourceOn === o.key} onClick={() => { setSource(o.key); turn(1); }} className={chipCls(sourceOn === o.key)} title={o.title} data-testid={`${kind}-source-${o.key ?? "all"}`} data-count={n}>
                  {o.label} <span className="text-muted-foreground">{n}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        {accounts.length > 1 ? (
          <div className="flex items-center gap-1" role="group" aria-label="Account" data-testid={`${kind}-accounts`}>
            {[null, ...accounts.map((a) => a.id)].map((id) => {
              const n = lifeRows.filter((s) => passes(s, "account") && (id === null || accountOf(s) === id)).length;
              return (
                <button key={id ?? "all"} type="button" aria-pressed={accountOn === id} onClick={() => { setAccountFilter(id); turn(1); }} className={cn("rounded-full border px-2.5 py-0.5 text-xs", accountOn === id ? "border-foreground text-foreground" : "border-border text-muted-foreground hover:text-foreground")} title={id === null ? "Every account" : "Strategies trading through this key (ADR-068)"} data-testid={`${kind}-account-${id ?? "all"}`} data-count={n}>
                  {id === null ? "All accounts" : accountLabel(accounts, id)} <span className="text-muted-foreground">{n}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => void refetch().then(() => toast("Refreshed", { description: "Strategy data has been updated" }))} data-testid={`${kind}-refresh`}>
          Refresh
        </Button>
        {kind === "paper" ? (
          <Button size="sm" variant="outline" className="ml-auto" disabled={all.length === 0} title={all.length ? "Place every open paper strategy as live orders (batch selector)" : "No paper strategies"} onClick={() => { setBatchMindful(mindfulFor(settings?.mindful, data, book)); setBatch(true); }} data-testid="trade-all-live">
            Trade All → Live
          </Button>
        ) : (
          <span className={cn("micro ml-auto rounded border px-1.5 py-0.5", connected && !scope.dataOnly ? "border-profit text-profit" : "border-border text-muted-foreground")} data-testid="live-exchange-chip" data-state={scope.dataOnly ? "unavailable" : undefined}>
            {scope.dataOnly ? `${ordersHere ? "no strategy trading" : "no live trading"} on ${exchangeLabel(scope.about!)}` : connected ? <>exchange connected <TradingEnvTag /></> : "exchange not connected"}
          </span>
        )}
      </div>
      {kind === "live" && !scope.dataOnly ? <NetPositionsPanel money={money} /> : null}
      {/* HC-TR-362 (ADR-179): on an exchange that trades no strategies whose account can be read, what that account holds; the order ticket of ADR-182 stands under it where the server allows one */}
      {kind === "live" && scope.about !== null && scope.dataOnly && readOnlyAccount(scope.about) ? <AccountSnapshotCard venue={scope.about} /> : null}
      <div className="grid grid-cols-2 gap-2 px-3 py-2 sm:grid-cols-3 2xl:grid-cols-6" data-testid={`${kind}-strip`} data-portfolio={portfolio.pending ? "pending" : portfolio.open ? "ready" : "empty"}>
        <div className="rounded border border-border px-2 py-1.5"><div className="micro">Total P&amp;L</div><div className={cn("num text-[15px] font-medium", totals.total >= 0 ? "text-profit" : "text-loss")} data-testid={`${kind}-total`}>{fmtMoney(totals.total, money, { signed: true })}</div><div className="micro">{all.length} {all.length === 1 ? "trade" : "trades"} · {totals.open} open {totals.open === 1 ? "leg" : "legs"}</div></div>
        <div className="rounded border border-border px-2 py-1.5"><div className="micro">Day P&amp;L</div><div className={cn("num text-[15px] font-medium", totals.day >= 0 ? "text-profit" : "text-loss")}>{fmtMoney(totals.day, money, { signed: true })}</div><div className="micro">vs previous close</div></div>
        <div className="rounded border border-border px-2 py-1.5" title={`Closed trades and the running profit of open ones, less estimated exchange fees of ${fmtMoney(overall.fees, money)}${filtered ? "; follows the coin, opener and account chips" : ""}`} data-testid={`${kind}-overall-tile`}><div className="micro">Overall result</div><div className={cn("num text-[15px] font-medium", overall.net >= 0 ? "text-profit" : "text-loss")} data-testid={`${kind}-overall`}>{fmtMoney(overall.net, money, { signed: true })}</div><div className="micro">{overall.closed} closed + {overall.open} open · after est. fees{filtered ? " · filtered" : ""}{!feedLive && overall.open > 0 ? " · open trades waiting for prices" : ""}</div></div>
        <div className="rounded border border-border px-2 py-1.5" title="Net position delta across the open strategies, in units of the underlying (Black-76 at the live marks)"><div className="micro">Net Δ</div><div className={cn("num text-[15px] font-medium", portfolio.open ? (portfolio.netDelta >= 0 ? "text-profit" : "text-loss") : "text-muted-foreground")} data-testid={`${kind}-net-delta`}>{portfolio.open ? `${portfolio.netDelta >= 0 ? "+" : ""}${portfolio.netDelta.toFixed(4)}` : "—"}</div><div className="micro">{portfolio.open ? `Θ/day ${fmtMoney(portfolio.netTheta, money, { signed: true })} · ν ${fmtMoney(portfolio.netVega, money, { signed: true })}` : portfolio.pending ? "pricing the book…" : "no open strategy"}</div></div>
        <div className="rounded border border-border px-2 py-1.5" title="Σ worst expiry loss of the defined-risk strategies (the exchange margin replaces it for live positions)"><div className="micro">Margin used</div><div className="num text-[15px] font-medium" data-testid={`${kind}-margin-used`}>{portfolio.open ? fmtMoney(portfolio.marginUsed, money) : "—"}</div>{marginTotal !== null && marginTotal > 0 ? <div className="micro"><span className="mr-1">of {fmtMoney(marginTotal, money)}{walletAccounts > 1 ? ` · ${walletAccounts} accounts` : ""} · {Math.min(999, (portfolio.marginUsed / marginTotal) * 100).toFixed(0)}%</span><span className="inline-block h-1 w-12 overflow-hidden rounded bg-muted align-middle"><i className="block h-full bg-[hsl(var(--curve))]" style={{ width: `${Math.min(100, (portfolio.marginUsed / marginTotal) * 100).toFixed(0)}%` }} /></span></div> : <div className="micro">{portfolio.undefinedRisk ? `${portfolio.undefinedRisk} undefined-risk ${portfolio.undefinedRisk === 1 ? "strategy" : "strategies"} excluded` : portfolio.pending && !portfolio.open ? "pricing the book…" : kind === "live" ? "wallet balance once connected" : "worst expiry loss · defined risk"}</div>}</div>
        <div className="rounded border border-border px-2 py-1.5"><div className="micro">Prices</div><div className="num text-[15px] font-medium">{feedLive ? "Live" : "Waiting"}</div><div className="micro">{feedLive ? "mark basis · gateway" : "connecting to the feed"}</div></div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
        {isLoading ? (
          <p className="py-6 text-center text-xs text-muted-foreground">Loading strategies…</p>
        ) : isError ? (
          <EmptyState title="Could not load strategies" description="Check your connection and try again." action={<Button size="sm" variant="outline" onClick={() => void refetch()}>Retry</Button>} />
        ) : rows.length === 0 && filtered && !q && lifeRows.length > 0 ? (
          <EmptyState title="No trades match these filters" description={`${[coinOn, sourceLabel, accountOnLabel].filter(Boolean).join(" · ")}: nothing under ${LIFE.find((l) => l.key === life)!.label}`} action={<Button size="sm" variant="outline" onClick={clearFilters} data-testid={`${kind}-filters-clear`}>Clear filters</Button>} className="py-12" data-testid={`${kind}-empty`} />
        ) : scopeLabel !== null && !q && lifeRows.length === 0 && outOfView !== "" ? (
          <EmptyState title={life === "closed" ? `No closed ${kind} trades on ${scopeLabel}` : life === "expiring" ? `Nothing expires within a day on ${scopeLabel}` : kind === "live" && scope.dataOnly ? `No live trades on ${scopeLabel}` : `No ${kind} trades on ${scopeLabel} yet`} description={`${kind === "live" && scope.dataOnly ? `${scopeLabel} ${ordersHere ? "trades no strategies" : "is data-only"} on HapieCoin · ` : ""}${outOfView}`} action={<Button size="sm" variant="outline" onClick={() => { scope.pick("all"); turn(1); }} data-testid={`${kind}-exchanges-show-all`}>Show all exchanges</Button>} className="py-12" data-testid={`${kind}-empty`} />
        ) : rows.length === 0 ? (
          <EmptyState title={q ? `No matching ${kind} trades` : life === "closed" ? `No closed ${kind} trades yet` : life === "expiring" ? "Nothing expires within a day" : kind === "paper" ? "No paper trades yet" : "No live trades"} description={q ? "Try a different search" : life !== "open" ? "The Open chip shows what is running" : kind === "paper" ? "Click Paper trade in the Builder to begin" : "Go live from a paper card, or pick Live in the Builder's trade dialog."} className="py-12" data-testid={`${kind}-empty`} />
        ) : (
          <div className="flex flex-col gap-2">
            {summary !== null ? (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded border border-border px-2 py-1.5 text-2xs" title={life === "closed" ? "The closed trades listed below, added up at their closing prices; fees are estimated under the exchange's published rule" : feedLive ? "The trades listed below, added up at the live marks; fees are the estimated ones paid so far" : "The trades listed below, added up at the last prices seen; waiting for live prices"} data-testid={`${kind}-summary`} data-trades={summary.trades} data-won={life === "closed" ? summary.won : undefined}>
                <span className="micro">Showing</span>
                <b data-testid={`${kind}-summary-scope`}>{[...(scope.offered ? [scopeLabel ?? "All exchanges"] : []), coinOn ?? "All coins", ...(hasAuto ? [sourceLabel ?? "Autopilot and by me"] : []), ...(accountOnLabel ? [accountOnLabel] : []), ...(q ? [`matching "${search.trim()}"`] : [])].join(" · ")}</b>
                <span className="text-muted-foreground"><b className="num text-foreground">{summary.trades}</b> {life} {summary.trades === 1 ? "trade" : "trades"}{life === "closed" ? <> · <b className="num text-foreground">{summary.won}</b> won</> : null}</span>
                <span className="ml-auto text-muted-foreground">before fees <b className="num text-foreground" data-testid={`${kind}-summary-total`}>{fmtMoney(summary.total, money, { signed: true })}</b> · fees est. <b className="num text-foreground" data-testid={`${kind}-summary-fees`}>{fmtMoney(summary.fees, money)}</b> · after fees <b className={cn("num", summary.net >= 0 ? "text-profit" : "text-loss")} data-testid={`${kind}-summary-net`}>{fmtMoney(summary.net, money, { signed: true })}</b></span>
              </div>
            ) : null}
            {kind === "live" && connected && wallet.error !== null ? (
              <div className="flex flex-wrap items-center gap-2 rounded border border-warning/50 bg-warning/5 px-2 py-1.5 text-2xs" data-testid="live-drift-paused">
                <b className="text-warning">Exchange positions could not be read</b>
                <span className="text-muted-foreground">the out-of-sync check is paused until the next successful read · {wallet.error.message}</span>
              </div>
            ) : null}
            {driftShown > 0 ? (
              <div className="flex flex-wrap items-center gap-2 rounded border border-loss/50 bg-loss/5 px-2 py-1.5 text-2xs" data-testid="live-drift-banner" data-count={driftShown}>
                <b className="text-loss">{driftShown} {driftShown === 1 ? "strategy is" : "strategies are"} out of sync with the exchange</b>
                <span className="text-muted-foreground">a stop, a manual close or a liquidation changed a position outside HapieCoin · open the card and Reconcile</span>
              </div>
            ) : null}
            {slice.map((s) => {
              const p = book.pnlOf(s);
              const open = openLegs(s);
              const lc = lifecycleOf(s);
              const ex = expiryOf(s);
              const left = ex ? daysLeft(ex.nearest, Date.now(), settlementHourUtc(s.asset, s.venue)) : null;
              const settleMs = ex ? settlementMsOf(ex.nearest, s.asset) : null;
              const expired = lc !== "closed" && settleMs !== null && settleMs <= Date.now();
              const settling = expired && isSettling(ex!.nearest, s.asset, Date.now());
              return (
                <div
                  key={s.id}
                  role="button"
                  tabIndex={0}
                  className={cn("rounded border p-2 outline-none focus-visible:ring-1 focus-visible:ring-ring", paneSource?.kind === "strategy" && paneSource.id === s.id ? "border-accent" : "border-border hover:border-foreground/30")}
                  title={lc === "closed" ? "Click to see this closed trade in the pane" : "Click to see this strategy in the pane"}
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("button, a, input, select")) return;
                    followStrategy(s.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      followStrategy(s.id);
                    } else if ((e.key === "a" || e.key === "A") && open.length > 0 && lc !== "closed") {
                      e.preventDefault();
                      openAdjust(s.id, false, s.venue); // HC-TR-152: A opens the workbench on the focused card
                    }
                  }}
                  data-testid={`${kind}-card`}
                  data-id={s.id}
                  data-life={lc}
                  data-followed={paneSource?.kind === "strategy" && paneSource.id === s.id ? "true" : undefined}
                >
                  <div className="flex flex-wrap items-start gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium"><span className="truncate">{s.name}</span><ModePill status={s.status} />{s.autopilotPlaybookId ? <span className="rounded bg-info-bg px-1.5 py-0.5 text-2xs font-normal text-info" title="Autopilot opened this paper trade (it stays on paper)" data-testid="card-autopilot">Autopilot</span> : null}{kind === "live" ? <TradingEnvTag /> : null}{kind === "live" && accounts.length > 1 ? <span className={cn("micro rounded border px-1", accountRefOf(s, accounts)?.accountId ? "border-border" : "border-warning text-warning")} title={accountRefOf(s, accounts)?.accountId ? "The exchange key this strategy trades through (ADR-068)" : "Placed before accounts: name it by going live again, or its exits and the out-of-sync check cannot find its key"} data-testid="card-account" data-account-id={accountRefOf(s, accounts)?.accountId ?? ""}>{accountLabel(accounts, accountRefOf(s, accounts)?.accountId) ?? "no account named"}</span> : null}<AdjustedBadge s={s} />{drift.get(s.id) ? <span className="micro rounded border border-loss bg-loss/10 px-1 text-loss" title={driftTitle(drift.get(s.id)!)} data-testid="card-drift" data-state="out-of-sync">out of sync</span> : null}{kind === "live" && s.orderBatchId ? <span className="micro rounded border border-border px-1 font-mono" title={`Order batch ${s.orderBatchId}`} data-testid="card-batch">batch {s.orderBatchId.slice(-6)}</span> : null}</div>
                      <div className="micro flex flex-wrap gap-2"><span className="rounded border border-border px-1">{s.asset}</span>{scope.offered && scope.on === null ? <span className="rounded border border-border px-1" title="The exchange this trade is on" data-testid="card-venue" data-venue={s.venue}>{exchangeLabel(s.venue)}</span> : null}<span><b>{open.length}</b>/{s.legs.length} legs</span>{s.templateName ? <span>{s.templateName}</span> : null}</div>
                      <div className="micro mt-0.5 flex flex-wrap gap-x-2 normal-case tracking-normal" data-testid="card-expiry" data-days={left ?? undefined}>
                        <span data-testid="card-started">started <b className="num">{fmtDateTime(s.startedAt)}</b></span>
                        {lc === "closed" ? (
                          <span data-testid="card-closed">closed <b className="num">{fmtDateTime(s.closedAt)}</b>{s.closeReason ? <span className="ml-1 rounded border border-border px-1" title="Why it closed (ADR-059)" data-testid="card-close-reason" data-reason={s.closeReason}>{CLOSE_REASON_LABELS[s.closeReason]}</span> : null}</span>
                        ) : null}
                        {heldOf(s) !== null ? <span title={lc === "closed" ? "From the start shown here to the close" : "Since the start shown here (a paper trade that went live keeps its paper start)"} data-testid="card-held">{lc === "closed" ? "held" : "open for"} <b className="num">{heldOf(s)}</b></span> : null}
                        {lc === "closed" ? null : ex ? (
                          <span>expires <b className={cn("num", left !== null && left <= 1 && "text-warning")}>{ex.nearest === ex.latest ? fmtExpiry(ex.nearest) : `${fmtExpiry(ex.nearest)} → ${fmtExpiry(ex.latest)}`}</b>{expired ? <span className="text-warning" data-testid="card-settling" data-state={settling ? "settling" : "unsettled"}> · {settling ? "expired, settling" : "expired, not settled yet"}</span> : left !== null ? <span className={cn(left <= 1 && "text-warning")}> ({left}d)</span> : null}</span>
                        ) : (
                          <span>no open option legs</span>
                        )}
                        {lc !== "closed" && rulesLine(s.rules, money, s.legs) ? <span className="text-accent" title="Exit rules run by the server (ADR-059 §2.3)" data-testid="card-rules">{rulesLine(s.rules, money, s.legs)}</span> : lc !== "closed" && open.length ? <span className="text-muted-foreground" data-testid="card-rules" data-state="none">no stop</span> : null}
                        {firedRule(s.rules) ? <span className={cn("rounded border px-1", firedRule(s.rules)!.outcome === "partial" ? "border-loss text-loss" : "border-border text-muted-foreground")} title={firedRule(s.rules)!.note ?? undefined} data-testid="card-rule-fired" data-kind={firedRule(s.rules)!.kind} data-outcome={firedRule(s.rules)!.outcome ?? undefined}>{firedLabel(firedRule(s.rules)!, money)}{firedRule(s.rules)!.outcome === "partial" ? " · a leg still open" : ""}{firedRule(s.rules)!.firedAt ? <span className="num normal-case tracking-normal" data-testid="card-rule-fired-at"> · {fmtDateTime(firedRule(s.rules)!.firedAt)}</span> : null}</span> : null}
                      </div>
                    </div>
                    <div className="ml-auto text-right">
                      <div className={cn("num text-[15px] font-medium", p.total >= 0 ? "text-profit" : "text-loss")} data-testid="card-pnl" data-tour="paper-pnl">{fmtMoney(p.total, money, { signed: true })}</div>
                      <div className="micro">before fees · unreal {fmtMoney(p.unrealized, money, { signed: true })} · real {fmtMoney(p.realized, money, { signed: true })}</div>
                    </div>
                  </div>
                  {/* HC-TR-318 (ADR-160): an exit of this live trade did not finish and nothing closes what is left but the trader */}
                  {s.exitIncompleteAt && lc !== "closed" ? (
                    <div role="alert" className="mt-1.5 rounded border border-loss bg-loss/5 px-2 py-1.5 text-xs" data-testid="card-exit-incomplete">
                      <b className="text-loss">Exit incomplete</b> since <span className="num">{fmtDateTime(s.exitIncompleteAt)}</span>: an exit of this trade fired and left open what it was to close. It will not try again, and HapieCoin sends no order to close it by itself.
                      {(s.rules ?? []).filter((r) => r.state === "fired" && r.outcome === "partial" && r.note).map((r) => <span key={r.id} className="mt-0.5 block text-muted-foreground" data-testid="card-exit-note">{r.note}</span>)}
                      <span className="mt-0.5 block" data-testid="card-exit-todo">What to do: if the trade shows an order still with the exchange, press Sync first. To close the whole trade press Square off all: the sold options are bought back first, then the bought ones are sold. To close one option only, use Details. If Autopilot entered this trade live, its mandate does not resume by itself: resume it on the Autopilot screen afterwards. You are reminded by email until this is done.</span>
                    </div>
                  ) : null}
                  <CardFigures s={s} book={book} pnl={p.total} fees={feeOf(s)} />
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <Sparkline series={pnlSeries(s, p.total)} />
                    <div className="flex flex-wrap gap-1">
                      {s.legs.map((l) => {
                        const order = kind === "live" ? s.orders.filter((o) => o.legId === l.id && o.purpose !== "exit").at(-1) : undefined;
                        const state = l.status === "squared_off" ? "closed" : order?.state ?? (kind === "live" ? "pending" : "open");
                        const restingAt = order && isResting(order) ? order.limitPrice : null; // ADR-083: a resting limit names its price
                        return (
                          <span key={l.id} className={cn("micro rounded border px-1", state === "closed" ? "border-border/50 text-muted-foreground line-through" : state === "failed" ? "border-loss text-loss" : state === "pending" ? "border-warning text-warning" : state === "cancelled" ? "border-border/50 text-muted-foreground" : "border-border")} title={restingAt !== null ? `Resting on the exchange at ${restingAt} · not filled yet` : (order?.error ?? (order?.venueOrderId ? `Order ${order.venueOrderId}` : fmtLeg(l)))} data-testid="order-chip" data-state={state} data-resting={restingAt !== null ? "true" : undefined}>
                            {l.side[0]!.toUpperCase()} {l.kind === "future" ? "FUT" : `${l.kind[0]!.toUpperCase()} ${Number(l.strike).toLocaleString("en-US")}`} · {kind === "live" ? (restingAt !== null ? `resting @ ${restingAt}` : state) : l.lots}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                  {kind === "live" && s.orders.some(isResting) ? (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-2xs" data-testid="resting-row">
                      {s.orders.filter(isResting).map((o) => {
                        const leg = s.legs.find((l) => l.id === o.legId);
                        return (
                          <span key={o.id} className="flex flex-wrap items-center gap-1">
                            <span className="micro">{leg ? fmtLeg(leg) : o.symbol} · resting @ {o.limitPrice}</span>
                            <Button size="sm" variant="outline" title="Move the order's price on the exchange (the order stays live)" onClick={() => setResting({ strategyId: s.id, orderId: o.id, mode: "reprice" })} data-testid="order-reprice">Re-price</Button>
                            <Button size="sm" variant="outline" className="text-loss" title="Pull the order from the exchange; nothing is placed" onClick={() => setResting({ strategyId: s.id, orderId: o.id, mode: "cancel" })} data-testid="order-cancel-order">Cancel order</Button>
                          </span>
                        );
                      })}
                    </div>
                  ) : null}
                  {kind === "live" && unplaced(s).length ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2 rounded border border-loss/40 p-2 text-2xs" data-testid="failed-banner" data-kind={unplaced(s).some((o) => o.state === "failed") ? "failed" : "cancelled"}>
                      <b className="text-loss">{unplaced(s).some((o) => o.state === "failed") ? "Order placement failed" : "Order cancelled"}</b>
                      <span className="text-muted-foreground">{unplaced(s).length} {unplaced(s).length === 1 ? "leg" : "legs"} · retried {Math.max(...unplaced(s).map((o) => o.attempts)) - 1} {Math.max(...unplaced(s).map((o) => o.attempts)) - 1 === 1 ? "time" : "times"}</span>
                      <Button size="sm" variant="destructive" className="ml-auto" loading={retry.isPending} onClick={() => setRetryForId(s.id)} data-testid="card-retry">{unplaced(s).some((o) => o.state === "failed") ? "Retry Failed Orders" : "Retry Cancelled Orders"}</Button>
                    </div>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-1">
                    <Button size="sm" variant="outline" onClick={() => openDetails(s.id)} data-testid="card-details">Details</Button>
                    {lc === "closed" ? <Button size="sm" variant="outline" onClick={() => setWorkspaceTab("journal")} title="This trade in the Journal" data-testid="card-journal">Journal</Button> : null}
                    {lc === "closed" && heldAtClose(s).length ? (
                      <Button size="sm" variant="outline" disabled={reenterExpired(s) || (create.isPending && reenterId !== s.id)} loading={reenterId === s.id} title={reenterExpired(s) ? "Its expiry has passed · build it afresh in the Builder" : `Re-enter: the legs it held when it closed, as a new draft at today's marks, then the ${kind} trade dialog · nothing is placed until you confirm`} onClick={() => reenter(s)} data-testid="card-reenter" data-expired={reenterExpired(s)}>
                        Re-enter
                      </Button>
                    ) : null}
                    {lc !== "closed" ? <Button size="sm" variant="outline" disabled={open.length === 0} title={open.length ? "Adjust: trim, close or add legs with the combined payoff (A)" : "No open legs"} onClick={() => openAdjust(s.id, false, s.venue)} data-testid="card-adjust">Adjust</Button> : null}
                    {lc !== "closed" && open.length ? <Button size="sm" variant="outline" title="Exit rules run by the server: stop / target, leg stop, spot level, time exit (ADR-059 §2.3)" onClick={() => openRules(s.id)} data-testid="card-protect">{rulesLine(s.rules, money, s.legs) ? "Protect…" : "Protect"}</Button> : null}
                    {lc !== "closed" ? <Button size="sm" variant="outline" title="Alert me when this strategy's P&L crosses a level" onClick={() => openAlerts({ kind: "pnl", strategyId: s.id, asset: s.asset })} data-testid="card-alert">Set alert</Button> : null}
                    {lc === "closed" ? null : kind === "paper" ? (
                      <>
                        <Button size="sm" variant="outline" disabled={!connected || open.length === 0 || Boolean(s.autopilotPlaybookId)} title={s.autopilotPlaybookId ? AUTOPILOT_PAPER_ONLY_MESSAGE : connected ? "Place these legs as live orders" : "Connect your exchange first"} onClick={() => openTrade({ strategyId: s.id, mode: "live" })} data-testid="card-golive">Go live</Button>
                        <Button size="sm" variant="outline" className="text-warning" onClick={() => setStopId(s.id)} data-testid="card-stop" data-tour="paper-stop">Stop</Button>
                      </>
                    ) : (
                      <>
                        {s.orders.some((o) => o.state === "pending") ? <Button size="sm" variant="outline" loading={sync.isPending} onClick={() => sync.mutate(s.id, { onSuccess: (after) => { const said = syncMessage(after); toast(said.title, { description: said.description }); } })} data-testid="card-sync">Sync</Button> : null}
                        {drift.get(s.id) ? <Button size="sm" variant="destructive" loading={reconcilePending === s.id} onClick={() => { setReconcilePending(s.id); void wallet.refetch().then((ok) => { setReconcilePending(null); if (ok) setReconcileId(s.id); }); }} title="Re-reads the exchange first, then books the lots it no longer holds as closed · no orders are sent" data-testid="card-reconcile">Reconcile</Button> : null}
                        <Button size="sm" variant="outline" className="text-loss" disabled={open.length === 0} onClick={() => openDetails(s.id)} title="Square off from Details" data-testid="card-sqall">Square off all</Button>
                      </>
                    )}
                    <span className="ml-auto flex gap-1">
                      {lc === "closed" ? null : deleteId === s.id ? (
                        <>
                          <Button size="sm" variant="destructive" loading={del.isPending} onClick={() => del.mutate(s.id, { onSuccess: () => { setDeleteId(null); toast("Deleted", { description: s.name }); }, onError: (e) => toast.error("Could not delete", { description: e.message }) })} data-testid="card-delete-confirm">Confirm delete</Button>
                          <Button size="sm" variant="ghost" onClick={() => setDeleteId(null)}>Cancel</Button>
                        </>
                      ) : (
                        <Button size="sm" variant="ghost" className="text-loss" onClick={() => setDeleteId(s.id)} title={`Delete ${s.name}? This action cannot be undone.`} data-testid="card-delete">Delete</Button>
                      )}
                    </span>
                  </div>
                </div>
              );
            })}
            {pages > 1 ? (
              <div className="flex items-center justify-center gap-3 py-2 text-xs" data-testid={`${kind}-pager`}>
                <Button size="sm" variant="outline" disabled={current <= 1} onClick={() => turn(current - 1)}>‹ Previous</Button>
                <span className="micro">Page {current} of {pages}</span>
                <Button size="sm" variant="outline" disabled={current >= pages} onClick={() => turn(current + 1)}>Next ›</Button>
              </div>
            ) : null}
          </div>
        )}
      </div>
      <RetryDialog strategy={retryFor} open={retryFor !== null} onOpenChange={(o) => !o && setRetryForId(null)} busy={retry.isPending} brokerName={book.brokerName(retryFor?.brokerId ?? null)} onRetry={(id, confirm) => retry.mutate({ id, confirm }, { onSuccess: (r) => { const left = r ? r.orders.filter((o) => o.state === "failed").length : 0; const restingNow = r ? r.orders.filter(isResting).length : 0; if (left) toast.error("Still failing", { description: `${left} ${left === 1 ? "order" : "orders"} refused again` }); else if (restingNow) toast("Orders sent", { description: `${restingNow} resting on the exchange at the stored price` }); else toast.success("Orders placed", { description: "All legs are filled" }); }, onError: (e) => toast.error("Retry refused", { description: e.message }), onSettled: () => setRetryForId(null) })} />
      <RestingOrderDialog
        strategy={restingStrategy}
        order={restingOrder}
        mode={resting?.mode ?? "cancel"}
        open={resting !== null && restingOrder !== null && isResting(restingOrder)}
        onOpenChange={(o) => !o && setResting(null)}
        busy={cancelOrder.isPending || repriceOrder.isPending}
        brokerName={book.brokerName(restingStrategy?.brokerId ?? null)}
        mark={restingStrategy && restingOrder ? markFor(restingStrategy, restingOrder) : null}
        onCancel={(id, orderId) =>
          cancelOrder.mutate(
            { id, orderId },
            {
              onSuccess: (r) => {
                const o = r?.orders.find((x) => x.id === orderId);
                if (o?.state === "filled") toast("Filled before the cancel", { description: `The exchange filled it at ${o.fillPrice ?? "the market"} a moment earlier` });
                else toast("Order cancelled", { description: "Pulled from the exchange; the leg stays on the card" });
              },
              onError: (e) => toast.error("Could not cancel", { description: e.message }),
              onSettled: () => setResting(null),
            },
          )
        }
        onReprice={(id, orderId, limitPrice, confirm) =>
          repriceOrder.mutate(
            { id, orderId, limitPrice, confirm },
            {
              onSuccess: (r) => {
                const o = r?.orders.find((x) => x.id === orderId);
                if (o?.state === "filled") toast.success("Filled at the new price", { description: `Entry ${o.fillPrice ?? ""}` });
                else toast("Price moved", { description: `Resting at ${o?.limitPrice ?? limitPrice}` });
              },
              onError: (e) => toast.error("Could not re-price", { description: e.message }),
              onSettled: () => setResting(null),
            },
          )
        }
      />
      {kind === "paper" ? <BatchLiveDialog open={batch} onOpenChange={(o) => { setBatch(o); if (!o) setBatchMindful(null); }} strategies={batchStrategies} brokers={batchBrokers} accounts={accounts} connected={connected} money={money} totalOf={(s) => book.pnlOf(s).total} mindful={batchMindful} /> : null}
      <ReconcileDialog strategy={reconciling} rows={reconciling ? (drift.get(reconciling.id) ?? []) : []} markOf={venueMarkOf} onOpenChange={(o) => { if (!o) { setReconcileId(null); void refetch(); void wallet.refetch(); } }} />
      {stopping ? <StopPaperDialog open={true} onOpenChange={(o) => !o && setStopId(null)} strategy={stopping} priceOf={(l) => book.priceOf(stopping, l)} total={book.pnlOf(stopping).total} money={money} live={feedLive} onDone={() => void qc.invalidateQueries({ queryKey: strategyKeys.all })} /> : null}
    </section>
  );
}
