/**
 * Autopilot (ADR-108; HC-TR-216..218): after every market snapshot the API asks each playbook whether its plan enters
 * on the marks of that snapshot (the recorded history with the snapshot as "today", through the same `entryFor` the
 * backtest and the proposals use), and for every trader who switched the playbook on opens a PAPER strategy at those
 * marks with its exits armed. Paper only: this module writes strategy rows and never reaches a venue's order surface,
 * and Go live refuses a row it opened (routes/live.ts).
 *
 * A trader, playbook, venue and asset (the key) holds one trade at a time (AUTOPILOT_MAX_OPEN, ADR-112). The ladder of
 * ADR-110 (another trade when the entry moves to other strikes or another expiry) is still built behind `maxOpen`: the
 * same strikes and expiry are never held twice, which a partial unique index holds against two passes. Between two
 * entries of a key, and after one of its trades ends, the key waits the cool-down. While a trade is open, its own
 * structure pricing clearly better than its entry is written down as a note. Every reason a switched-on playbook did
 * not enter is logged once per change of reason, so the log reads as a history of decisions and not as a heartbeat.
 *
 * ADR-112: one trade per key at a time again (`AUTOPILOT_MAX_OPEN`; the ladder of ADR-110 lost in the backtest), and
 * playbooks entered by the clock: once in their window (every evening on the nearest expiry, ADR-112; one evening a
 * week on the Friday expiry, ADR-115; or once per month-end expiry while it is a set number of days out, ADR-117),
 * with their own exits and nothing of Autopilot's profit exit.
 *
 * Runs on the leader only (ADR-062), inside the first snapshotter's after-hook. A failure for one trader, playbook or
 * underlying is logged and the pass goes on.
 */
import { type MarginInputsSource, entryMargin } from "./margin.js";
import { AUTOPILOT_PLAYBOOKS, type EodDay, type EodRow, type Playbook, type PlaybookAsset, type PlaybookClock, type PlaybookProposal, type ProposalResult, type ProposalSkip, calendarFor, daysToExpiryOf, fillFee, proposalFor } from "@hapiecoin/pricing";
import {
  AUTOPILOT_BETTER_ENTRY_PCT,
  AUTOPILOT_COOLDOWN_MINUTES,
  AUTOPILOT_DTE_BANDS,
  AUTOPILOT_MAX_OPEN,
  AUTOPILOT_RUNS_RETENTION_DAYS,
  AUTOPILOT_SAVED_LOTS_MESSAGE,
  AUTOPILOT_TARGET_PCT,
  AUTOPILOT_TRAIL_GIVE_PCT,
  type AutopilotClosedTrade,
  type AutopilotDteBand,
  type AutopilotExitStyle,
  type AutopilotResults,
  type AutopilotRun,
  type AutopilotRunDetail,
  type AutopilotSettings,
  type AutopilotView,
  DEFAULT_AUTOPILOT_SETTINGS,
  MAX_STRATEGY_NAME,
  autopilotDteBand,
  type Underlying,
  type Venue,
  toDecimal,
} from "@hapiecoin/schema";
import { DEFAULT_VENUE, defaultLotSizes, getVenue } from "@hapiecoin/venues";
import { and, asc, desc, eq, gte, inArray, like, lt, lte, max, ne, sql } from "drizzle-orm";
import { writeAudit } from "./audit.js";
import { liveOpenIds } from "./autopilot-mandate.js";
import { SAVED_WITHDRAWN, type SavedCatalogue, isSavedId, savedCardsFor, savedCatalogue, savedStillApproved, savedStillOnPaper, usableSavedIds } from "./autopilot-saved.js";
import { dayOf, eodDaysCached } from "./chain-eod.js";
import type { Db } from "./db/client.js";
import { autopilotRuns, autopilotSettings, brokers, instrumentMarks, ivSnapshots, strategies, strategyLegs, strategyRules, userSettings, users } from "./db/schema.js";
import { AUTOPILOT_NOT_IN_PLAN, AUTOPILOT_UNRESTRICTED, type AutopilotScope, activeSubscription, autopilotPlanRefusal, autopilotScope, freePlan } from "./entitlements.js";
import { PLAYBOOK_ASSETS } from "./playbooks.js";
import { newId } from "./routes/shared.js";
import { establishedVenues } from "./venues.js";

export interface AutopilotDeps {
  db: Db;
  logger: { info(o: object, msg: string): void; warn(o: object, msg: string): void };
  now?: (() => number) | undefined;
  /** How old the newest snapshot may be before nothing is entered on it. */
  maxMarkAgeMs?: number | undefined;
  /** The most trades a key holds at a time; AUTOPILOT_MAX_OPEN unless a test of the ladder says otherwise. */
  maxOpen?: number | undefined;
  /** HC-TR-257: the venue's public margin parameters; absent, a trade is entered without a margin figure. */
  marginInputs?: MarginInputsSource | undefined;
  /**
   * ADR-148 (HC-TR-299): the live entry, handed in only when the server switch allows it. Absent (the default, and
   * every test of the paper engine), no line below it runs and every entry is the paper entry it always was.
   */
  live?: LiveHook | undefined;
}

/** What the engine hands the live entry for one trader, strategy and coin whose paper entry would be taken now. */
export interface LiveEntryContext {
  trader: { userId: string; role: "user" | "admin" };
  key: { userId: string; playbookId: string; venue: Venue; asset: Underlying };
  playbook: Playbook;
  at: Date;
  /** The trader's units of the coin per lot, as the engine valued the trade. */
  lotSize: string;
  /** The structure and its plan priced again with other lots per trade (the mandate's). */
  priceWith(lots: number): { result: ProposalResult; plan: AutopilotPlan | null };
  /** The margin estimate of a priced structure at the snapshot's spot, or null. */
  marginOf(proposal: PlaybookProposal): Promise<string | null>;
  /** The venue symbol of each leg, in the proposal's order. */
  symbolsOf(proposal: PlaybookProposal): string[];
  /**
   * Open the trade as LIVE: the strategy row, its legs and the log line in one transaction, under the same
   * one-at-a-time index as a paper trade, and only while the strategy is still published and approved. No exit is
   * written: `armExits` writes them once every leg has filled.
   */
  open(proposal: PlaybookProposal, plan: AutopilotPlan, live: { brokerId: string; accountId: string; mandateId: string }, marginEstimate: string | null): Promise<{ id: string; armExits(): Promise<void> }>;
  /** Write a skip line for this key (once per change of reason). */
  skip(reason: string, detail?: AutopilotRunDetail): Promise<void>;
  detailOf(proposal: PlaybookProposal, plan: AutopilotPlan | null): AutopilotRunDetail;
}
/** "paper": this trader holds no mandate that applies, enter on paper as always. "handled": entered live or skipped; no paper entry on this pass. */
export type LiveHook = (ctx: LiveEntryContext) => Promise<"paper" | "handled">;
/** What the log says of an entry taken on its conditions, and (ADR-150) of one sold again after a take. */
export const ENTERED_REASON = "Its entry conditions were met on the latest prices";
export const SOLD_AGAIN_REASON = "Sold again on the same expiry after its take";
/** A saved strategy that lost its approval between the gate and the write (ADR-148). */
export const SAVED_NOT_APPROVED = "saved strategy no longer approved for live at its entry";

/** A snapshot older than this is not a price to enter at (two missed five-minute passes). */
export const AUTOPILOT_MAX_MARK_AGE_MS = 12 * 60_000;
const COOLDOWN_MS = AUTOPILOT_COOLDOWN_MINUTES * 60_000;
const DAY_MS = 86_400_000;
/** What a strategy Autopilot opens is named after: its playbook, then this. */
export const AUTOPILOT_NAME_SUFFIX = " · Autopilot";
/** A playbook entered by the clock enters once per window: not again within this long of its last entry. */
export const CLOCK_ONCE_MS = 6 * 3_600_000;
/** Inside the playbook's entry window: from its first hour, before its second (UTC), on its day of the week when it has one. */
export const inWindow = (c: PlaybookClock, nowMs: number): boolean => {
  const d = new Date(nowMs);
  const h = d.getUTCHours();
  return h >= c.fromHourUtc && h < c.toHourUtc && (c.weekdayUtc === undefined || d.getUTCDay() === c.weekdayUtc);
};
/** The first instant after `fromMs` at which the UTC clock reads `hour`:00. */
export const nextHourUtc = (fromMs: number, hour: number): number => {
  const d = new Date(fromMs);
  const sameDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour);
  return sameDay > fromMs ? sameDay : sameDay + 86_400_000;
};
/** The index that holds "one open trade per key and structure"; a write it refuses means another pass got there first. */
const OPEN_UQ = "strategies_autopilot_open_uq";

const SKIP_TEXT: Record<ProposalSkip, string> = {
  control: "This playbook is the control and never trades",
  noDays: "No recorded history to judge the entry on",
  noSignal: "Its entry conditions are not met",
  noExpiry: "No listed expiry is far enough out for this playbook",
  noFit: "The structure does not fit the listed strikes, or a leg has no price",
  noMove: "No spot price from 24 hours ago to judge the move on",
  noWide: "After a large move over 24 hours it sells further out, and those strikes are not listed or have no price: no trade this evening",
};
export const skipText = (reason: ProposalSkip): string => SKIP_TEXT[reason];
const errorText = (e: unknown): string => (e instanceof Error ? `${e.message}${e.cause instanceof Error ? `: ${e.cause.message}` : ""}` : String(e));

/** ADR-122: a stored spot counts as "the spot then" within this long of the instant asked for. */
export const SPOT_NEAR_MS = 30 * 60_000;
/** The stored spot nearest an instant (ADR-122: the spot 24 hours before an entry); null when no snapshot is within `SPOT_NEAR_MS` of it. */
export async function spotNear(db: Db, venue: Venue, asset: Underlying, atMs: number): Promise<number | null> {
  const rows = await db.select({ ts: ivSnapshots.ts, spot: ivSnapshots.spot }).from(ivSnapshots).where(and(eq(ivSnapshots.venue, venue), eq(ivSnapshots.asset, asset), gte(ivSnapshots.ts, new Date(atMs - SPOT_NEAR_MS)), lte(ivSnapshots.ts, new Date(atMs + SPOT_NEAR_MS)))).orderBy(asc(ivSnapshots.ts), asc(ivSnapshots.id));
  let best: { gap: number; spot: number } | null = null;
  for (const r of rows) {
    const gap = Math.abs(r.ts.getTime() - atMs);
    if (Number(r.spot) > 0 && (!best || gap < best.gap)) best = { gap, spot: Number(r.spot) };
  }
  return best ? best.spot : null;
}

/**
 * The newest snapshot of a venue and underlying as a recorded "day": every option mark of that pass folded into
 * ladders per expiry, with the spot the same pass stored, dated by the pass. Null when there is no pass, no spot for
 * it, or it is older than `maxAgeMs`.
 */
export async function liveDay(db: Db, venue: Venue, asset: Underlying, nowMs: number, maxAgeMs: number): Promise<EodDay | null> {
  const [last] = await db.select({ ts: instrumentMarks.ts }).from(instrumentMarks).where(and(eq(instrumentMarks.venue, venue), eq(instrumentMarks.asset, asset))).orderBy(desc(instrumentMarks.ts)).limit(1);
  if (!last || nowMs - last.ts.getTime() > maxAgeMs) return null;
  const [snap] = await db.select({ spot: ivSnapshots.spot }).from(ivSnapshots).where(and(eq(ivSnapshots.venue, venue), eq(ivSnapshots.asset, asset), eq(ivSnapshots.ts, last.ts))).limit(1);
  if (!snap || !(Number(snap.spot) > 0)) return null;
  const marks = await db.select({ symbol: instrumentMarks.symbol, mark: instrumentMarks.mark, markIv: instrumentMarks.markIv }).from(instrumentMarks).where(and(eq(instrumentMarks.venue, venue), eq(instrumentMarks.asset, asset), eq(instrumentMarks.ts, last.ts)));
  const codec = getVenue(venue).symbols;
  const byExpiry = new Map<string, Map<number, EodRow>>();
  for (const m of marks) {
    if (!codec.isOption(m.symbol)) continue;
    const p = codec.parseOption(m.symbol);
    const strike = Number(p.strike);
    let ladder = byExpiry.get(p.expiryDate);
    if (!ladder) byExpiry.set(p.expiryDate, (ladder = new Map<number, EodRow>()));
    let row = ladder.get(strike);
    if (!row) ladder.set(strike, (row = { strike }));
    const q = { mark: Number(m.mark), iv: m.markIv === null ? undefined : Number(m.markIv) };
    if (p.kind === "call") row.call = q;
    else row.put = q;
  }
  if (byExpiry.size === 0) return null;
  const expiries = [...byExpiry.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([expiry, ladder]) => ({ expiry, rows: [...ladder.values()].sort((a, b) => a.strike - b.strike) }));
  return { day: dayOf(last.ts), ts: last.ts.getTime(), spot: Number(snap.spot), expiries, source: "snapshot" };
}

/** The figures an entry is decided and logged on, in USD for the trade's size. */
export interface AutopilotPlan {
  fees: number;
  /** The profit level: Autopilot's own, or a clock playbook's take of its premium (ADR-113); null when the trade has none. */
  targetUsd: number | null;
  stopUsd: number | null;
  timeStopDte: number | null;
  /** Every sold option is closed on its own at this multiple of its entry price; null when there is no such stop. */
  legStop: number | null;
  /** ADR-114: a stopped option starts a trail on the rest with this percentage give-back; null: the rest is kept. */
  trailRestPct: number | null;
  /** ADR-120: the levels of a profit ladder (an equal part of every leg closed at each, the last part held); null without one. */
  ladder: readonly number[] | null;
  /** ADR-121: a profit lock in USD (the profit that arms it, the floor it closes at); null without one. */
  lock: { atUsd: number; floorUsd: number } | null;
  /** ADR-121: the hour (UTC) the whole trade is closed at after the entry; null: no timed exit of its own. */
  exitHourUtc: number | null;
  /** ADR-123: every sold option is bought back alone once its mark has fallen to this price; null: held. */
  legBuyBackAt: number | null;
  /** ADR-124: the same, with the level a share of the price each option was sold at; null: none. */
  legBuyBackShare: number | null;
  /** ADR-121: the profit level starts a trail with this percentage give-back instead of closing; null: it closes (or follows the trader's exit style). */
  takeTrailPct: number | null;
}

type FeeRule = Parameters<typeof fillFee>[3] | null;
/** The entry fill and an exit fill of the same size under the venue's rule. */
function roundTripFees(proposal: PlaybookProposal, unitsPerLot: number, feeRule: FeeRule): number {
  const entryFee = feeRule ? proposal.legs.reduce((sum, l) => sum + fillFee(l.kind, proposal.spot * l.lots * unitsPerLot, Number(l.price) * l.lots * unitsPerLot, feeRule), 0) : 0;
  return entryFee * 2;
}

/**
 * The plan of a playbook entered by the clock (pure, ADR-112): no strategy stop and none of Autopilot's profit level,
 * only the stop on each sold option when the playbook has one, and its own profit take when it has one (a share of
 * the premium collected, ADR-113). Null when the premium collected does not exceed the fees: a sold structure that
 * cannot pay for its own fills is not entered.
 */
export function clockPlanFor(p: Playbook, proposal: PlaybookProposal, unitsPerLot: number, feeRule: FeeRule): AutopilotPlan | null {
  const fees = roundTripFees(proposal, unitsPerLot, feeRule);
  const credit = -proposal.entryCost;
  if (!(credit > fees)) return null;
  const take = p.clock?.takeProfitOfCredit;
  // a profit level that rounds to nothing would close the trade on the first tick (as planFor refuses for its own)
  if (take !== undefined && credit * take < 0.01) return null;
  const lock = p.clock?.lock;
  // a floor that rounds to nothing is no floor: the trade would close at once when armed
  if (lock !== undefined && credit * lock.floor < 0.01) return null;
  // ADR-150: a playbook may count its take after the fee of its entry (half of the round trip): the level is raised by it
  const afterFee = p.clock?.takeAfterEntryFee === true ? fees / 2 : 0;
  return { fees, targetUsd: take === undefined ? null : credit * take + afterFee, stopUsd: null, timeStopDte: null, legStop: p.clock?.legStop ?? null, trailRestPct: p.clock?.trailRestPct ?? null, ladder: p.clock?.ladder ?? null, lock: lock === undefined ? null : { atUsd: credit * lock.at, floorUsd: credit * lock.floor }, exitHourUtc: p.clock?.exitHourUtc ?? null, takeTrailPct: p.clock?.takeTrailPct ?? null, legBuyBackAt: p.clock?.legBuyBackAt ?? null, legBuyBackShare: p.clock?.legBuyBackShare ?? null };
}

/**
 * The exits of an entry (pure). Fees are the entry fill and an exit fill of the same size under the venue's rule. The
 * target is AUTOPILOT_TARGET_PCT of the most the structure can make, plus those fees, so reaching it is that profit
 * after both fees. Null when the structure has no defined maximum, when the target is not below the maximum (the fees
 * eat the trade: common close to expiry, where premiums are small), or when a level would round to nothing and fire
 * on the first tick.
 */
export function planFor(p: Playbook, proposal: PlaybookProposal, unitsPerLot: number, feeRule: FeeRule): AutopilotPlan | null {
  const { maxProfit } = proposal;
  const maxLoss = Math.abs(proposal.maxLoss); // the expiry extremes give the loss as a negative P&L
  if (!Number.isFinite(maxProfit) || !Number.isFinite(maxLoss) || maxProfit <= 0 || maxLoss <= 0) return null;
  const fees = roundTripFees(proposal, unitsPerLot, feeRule);
  const targetUsd = (maxProfit * AUTOPILOT_TARGET_PCT) / 100 + fees;
  if (targetUsd >= maxProfit || targetUsd < 0.01) return null;
  const stopPct = p.exits?.stopPct;
  const stopUsd = stopPct === undefined ? null : maxLoss * stopPct;
  if (stopUsd !== null && stopUsd < 0.01) return null;
  return { fees, targetUsd, stopUsd, timeStopDte: p.exits?.timeStopDte ?? null, legStop: null, trailRestPct: null, ladder: null, lock: null, exitHourUtc: null, takeTrailPct: null, legBuyBackAt: null, legBuyBackShare: null };
}

/**
 * The plan of a saved strategy, or why it has none (pure; ADR-142, ADR-143). Without whole-trade exits it is the plan
 * of a playbook entered by the clock, unchanged. With them (`p.exits`: a target on the most the trade can make, a stop
 * on the most it can lose, an exit so many days before expiry) the strategy may pay premium:
 * - with a target on the most it can make, the level is that share plus the fees of both fills, so that reaching it is
 *   that profit after fees (as `planFor` has it); a level not below the most the trade can make is no trade;
 * - without one, the structure has to collect more premium than the fees, as a clock playbook does;
 * - the profit levels on the premium collected (a take, a lock, steps) need a premium collected above the fees;
 * - a level on the most it can make or lose needs that most to be a number, and a level that rounds to nothing would
 *   fire on the first tick.
 * The exits on a sold option (stop, buy-back, trail of the rest) come from the clock as before.
 */
function savedPlan(p: Playbook, proposal: PlaybookProposal, unitsPerLot: number, feeRule: FeeRule): AutopilotPlan | string {
  const x = p.exits;
  if (!x) return clockPlanFor(p, proposal, unitsPerLot, feeRule) ?? "The premium collected is smaller than the fees";
  const c = p.clock;
  const fees = roundTripFees(proposal, unitsPerLot, feeRule);
  const credit = -proposal.entryCost;
  const maxProfit = proposal.maxProfit;
  const maxLoss = Math.abs(proposal.maxLoss); // the expiry extremes give the loss as a negative P&L
  const take = c?.takeProfitOfCredit;
  const lock = c?.lock;
  if (x.targetPct === undefined && !(credit > 0)) return "It pays premium and has no target on the most it can make";
  if ((x.targetPct === undefined || take !== undefined || lock !== undefined || c?.ladder !== undefined) && !(credit > fees)) return "The premium collected is smaller than the fees";
  if (x.targetPct !== undefined && !(Number.isFinite(maxProfit) && maxProfit > 0)) return "The most it can make is not a number above zero";
  if (x.stopPct !== undefined && !(Number.isFinite(maxLoss) && maxLoss > 0)) return "The most it can lose is not a number above zero";
  const targetUsd = x.targetPct !== undefined ? maxProfit * x.targetPct + fees : take !== undefined ? credit * take : null;
  if (x.targetPct !== undefined && targetUsd! >= maxProfit) return "The fees are larger than what is left of the trade above its target";
  if (targetUsd !== null && targetUsd < 0.01) return "Its profit level rounds to nothing";
  const stopUsd = x.stopPct === undefined ? null : maxLoss * x.stopPct;
  if (stopUsd !== null && stopUsd < 0.01) return "Its stop rounds to nothing";
  if (lock !== undefined && credit * lock.floor < 0.01) return "Its floor rounds to nothing";
  return { fees, targetUsd, stopUsd, timeStopDte: x.timeStopDte ?? null, legStop: c?.legStop ?? null, trailRestPct: c?.trailRestPct ?? null, ladder: c?.ladder ?? null, lock: lock === undefined ? null : { atUsd: credit * lock.at, floorUsd: credit * lock.floor }, exitHourUtc: c?.exitHourUtc ?? null, takeTrailPct: c?.takeTrailPct ?? null, legBuyBackAt: c?.legBuyBackAt ?? null, legBuyBackShare: c?.legBuyBackShare ?? null };
}
export function savedPlanFor(p: Playbook, proposal: PlaybookProposal, unitsPerLot: number, feeRule: FeeRule): AutopilotPlan | null {
  const plan = savedPlan(p, proposal, unitsPerLot, feeRule);
  return typeof plan === "string" ? null : plan;
}
/** Why a saved strategy has no plan on these prices, in words for the log; null when it has one. */
export function savedPlanRefusal(p: Playbook, proposal: PlaybookProposal, unitsPerLot: number, feeRule: FeeRule): string | null {
  const plan = savedPlan(p, proposal, unitsPerLot, feeRule);
  return typeof plan === "string" ? plan : null;
}

/** Whether `fresh` (a net premium: paid positive, received negative) is better than `open` by the noted margin; judged in cents. */
export function betterEntry(fresh: number, open: number): boolean {
  const openCents = Math.round(open * 100);
  if (openCents === 0) return false;
  // lower is better on both sides: less paid for a debit, more received for a credit
  return Math.round(fresh * 100) <= openCents - Math.max(1, Math.round((Math.abs(openCents) * AUTOPILOT_BETTER_ENTRY_PCT) / 100));
}

/**
 * What a trade holds, as one string: every leg's side, kind, strike and expiry, in order. Two trades with the same
 * one are the same position; a strike reads the same whether it comes from a proposal or from the legs table.
 */
export const structureKey = (legs: readonly { side: string; kind: string; strike: string; expiry: string }[]): string => legs.map((l) => `${l.side}:${l.kind}:${Number(l.strike)}:${l.expiry}`).join(",");

function detailOf(proposal: PlaybookProposal, plan: AutopilotPlan | null, nowMs: number, exit?: AutopilotExitStyle): AutopilotRunDetail {
  const dte = Math.round((Date.parse(`${proposal.expiry}T00:00:00Z`) - Date.parse(`${dayOf(new Date(nowMs))}T00:00:00Z`)) / DAY_MS);
  const money = (n: number) => (Number.isFinite(n) ? toDecimal(n, 2) : null);
  return {
    spot: toDecimal(proposal.spot, 2),
    expiry: proposal.expiry,
    dte,
    entryCost: toDecimal(proposal.entryCost, 2),
    maxProfit: money(proposal.maxProfit),
    maxLoss: money(proposal.maxLoss),
    capital: money(Math.abs(proposal.maxLoss)),
    legs: proposal.legs.map((l) => ({ side: l.side, kind: l.kind, strike: l.strike, price: l.price })),
    ...(proposal.move ? { move: { pct: toDecimal(proposal.move.movePct, 2), side: proposal.move.side, ...(proposal.move.widenedTo === undefined ? {} : { widenedTo: proposal.move.widenedTo }) } } : {}),
    ...(plan ? { fees: toDecimal(plan.fees, 2), ...(plan.targetUsd === null ? {} : { targetUsd: toDecimal(plan.targetUsd, 2) }), stopUsd: plan.stopUsd === null ? null : toDecimal(plan.stopUsd, 2), ...(plan.legStop === null ? {} : { legStop: plan.legStop }), ...(plan.trailRestPct === null ? {} : { trailRestPct: plan.trailRestPct }), ...(plan.ladder === null ? {} : { ladder: [...plan.ladder] }), ...(plan.lock === null ? {} : { lock: { at: toDecimal(plan.lock.atUsd, 2), floor: toDecimal(plan.lock.floorUsd, 2) } }), ...(plan.takeTrailPct === null ? {} : { takeTrailPct: plan.takeTrailPct }), ...(plan.legBuyBackAt === null ? {} : { legBuyBackAt: toDecimal(plan.legBuyBackAt, 2) }), ...(plan.legBuyBackShare === null ? {} : { legBuyBackShare: plan.legBuyBackShare }), ...(plan.exitHourUtc === null ? {} : { exitAt: new Date(nextHourUtc(nowMs, plan.exitHourUtc)).toISOString() }) } : {}),
    ...(exit ? { exit } : {}),
  };
}

type Key = { userId: string; playbookId: string; venue: Venue; asset: Underlying };
const runKey = (k: Key) => and(eq(autopilotRuns.userId, k.userId), eq(autopilotRuns.playbookId, k.playbookId), eq(autopilotRuns.venue, k.venue), eq(autopilotRuns.asset, k.asset));
const tradeKey = (k: Key) => and(eq(strategies.userId, k.userId), eq(strategies.autopilotPlaybookId, k.playbookId), eq(strategies.venue, k.venue), eq(strategies.asset, k.asset));

/** Write a skip unless the key's newest line already says the same; a note in between is not a change of reason. */
async function skip(db: Db, k: Key, reason: string, detail: AutopilotRunDetail, at: Date): Promise<boolean> {
  const [last] = await db.select({ kind: autopilotRuns.kind, reason: autopilotRuns.reason }).from(autopilotRuns).where(and(runKey(k), ne(autopilotRuns.kind, "noted"))).orderBy(desc(autopilotRuns.at), desc(autopilotRuns.id)).limit(1);
  if (last?.kind === "skipped" && last.reason === reason) return false;
  await db.insert(autopilotRuns).values({ ...k, kind: "skipped", reason, detail, at });
  return true;
}

/**
 * The key's trades that still hold a position, oldest first, each with the structure it was entered on. A paper row
 * whose legs were all closed by hand stays `paper` in the strategies table (only a rule or the settler archives it);
 * Autopilot closes such a row out here, dated by its last leg, so it neither counts as held nor skips the cool-down.
 */
async function openTrades(db: Db, k: Key, at: Date): Promise<{ id: string; structure: string }[]> {
  const rows = await db.select({ id: strategies.id, structure: strategies.autopilotStructure }).from(strategies).where(and(tradeKey(k), inArray(strategies.status, ["paper", "live"]))).orderBy(asc(strategies.createdAt), asc(strategies.id)); // ADR-148: a live trade holds the key like a paper one
  const held: { id: string; structure: string }[] = [];
  for (const row of rows) {
    const legs = await db.select({ side: strategyLegs.side, kind: strategyLegs.kind, strike: strategyLegs.strike, expiry: strategyLegs.expiry, status: strategyLegs.status }).from(strategyLegs).where(eq(strategyLegs.strategyId, row.id)).orderBy(asc(strategyLegs.position));
    if (legs.some((l) => l.status === "open")) {
      // the structure it was ENTERED on, which is what the index holds: a leg the trader rolled or added since does
      // not make it another trade. A row from before the column gets it from its legs once, and keeps it.
      let structure = row.structure;
      if (structure === null) {
        structure = structureKey(legs);
        await db.update(strategies).set({ autopilotStructure: structure }).where(eq(strategies.id, row.id));
      }
      held.push({ id: row.id, structure });
      continue;
    }
    const [last] = await db.select({ at: max(strategyLegs.closedAt) }).from(strategyLegs).where(eq(strategyLegs.strategyId, row.id));
    await db.update(strategies).set({ status: "archived", closedAt: last?.at ?? at, closeReason: "squared_off", updatedAt: at }).where(and(eq(strategies.id, row.id), eq(strategies.status, "paper")));
    await db.update(strategyRules).set({ state: "disarmed", updatedAt: at }).where(and(eq(strategyRules.strategyId, row.id), eq(strategyRules.state, "armed")));
  }
  return held;
}

export interface AutopilotReport {
  entered: number;
  skipped: number;
  noted: number;
  failed: number;
}

interface Trader {
  userId: string;
  role: "user" | "admin";
  strategies: AutopilotSettings["strategies"];
}

/** ADR-119: the coins Autopilot looks at: the recorded playbooks' and XAUT, which only clock playbooks trade. */
export const AUTOPILOT_ASSETS: readonly PlaybookAsset[] = [...PLAYBOOK_ASSETS, "XAUT"];

/** One pass over every venue, underlying, playbook and trader with Autopilot on. */
export async function runAutopilot(deps: AutopilotDeps, venues: readonly Venue[]): Promise<AutopilotReport> {
  const report: AutopilotReport = { entered: 0, skipped: 0, noted: 0, failed: 0 };
  // ADR-170: Autopilot never enters a trade on a venue still being built, whatever list it is handed
  const open = establishedVenues(venues);
  if (open.length === 0) return report;
  const nowMs = (deps.now ?? Date.now)();
  const at = new Date(nowMs);
  const maxOpen = deps.maxOpen ?? AUTOPILOT_MAX_OPEN;
  const traders: Trader[] = await deps.db
    .select({ userId: autopilotSettings.userId, role: users.role, strategies: autopilotSettings.strategies })
    .from(autopilotSettings)
    .innerJoin(users, eq(users.id, autopilotSettings.userId))
    .where(and(eq(autopilotSettings.enabled, true), eq(users.active, true)));
  if (traders.length === 0) return report;
  await deps.db.delete(autopilotRuns).where(lt(autopilotRuns.at, new Date(nowMs - AUTOPILOT_RUNS_RETENTION_DAYS * DAY_MS)));

  // ADR-107: the product needs a plan; a trader without one gets no trades until they have it again
  const freeOnOffer = (await freePlan(deps)) !== undefined;
  const planned = new Map<string, boolean>();
  // ADR-141: the strategies an admin saved and published, beside the built-in list; read once a pass, when the first
  // underlying is reached. A failure to read them leaves the built-in playbooks trading as they always have.
  let savedRead: Promise<SavedCatalogue> | undefined;
  const savedOf = (): Promise<SavedCatalogue> =>
    (savedRead ??= savedCatalogue(deps.db, at).catch((e: unknown) => {
      report.failed += 1;
      deps.logger.warn({ reason: errorText(e) }, "autopilot could not read the saved strategies");
      return { playbooks: [], unreadable: [], mayUse: () => Promise.resolve(true) };
    }));
  const hasPlan = async (t: Trader): Promise<boolean> => {
    let ok = planned.get(t.userId);
    if (ok === undefined) planned.set(t.userId, (ok = t.role === "admin" || freeOnOffer || (await activeSubscription(deps, t.userId, at)) !== undefined));
    return ok;
  };
  // ADR-163 (HC-TR-325): what of Autopilot the trader's plan includes, read once a pass
  const scopes = new Map<string, AutopilotScope>();
  // (only an answer is kept: a read that failed is asked again on the next key, as the plan check above is)
  const scopeOf = async (t: Trader): Promise<AutopilotScope> => {
    let hit = scopes.get(t.userId);
    if (!hit) scopes.set(t.userId, (hit = await autopilotScope(deps, { id: t.userId, role: t.role }, at)));
    return hit;
  };
  /** Null when the plan lets this trader enter this strategy, else the reason for the log. */
  const outsidePlan = async (t: Trader, playbookId: string): Promise<string | null> => autopilotPlanRefusal(await scopeOf(t), playbookId, isSavedId(playbookId));

  for (const venue of open) {
    const adapter = getVenue(venue);
    const venueLots = defaultLotSizes(adapter) as Record<string, string>;
    for (const asset of AUTOPILOT_ASSETS) {
      try {
        // paper needs no key, but a strategy names the exchange it would trade on (ADR-065)
        const [broker] = await deps.db.select({ id: brokers.id }).from(brokers).where(and(eq(brokers.scope, "GLOBAL"), eq(brokers.venue, venue))).orderBy(asc(brokers.id)).limit(1);
        const live = broker ? await liveDay(deps.db, venue, asset, nowMs, deps.maxMarkAgeMs ?? AUTOPILOT_MAX_MARK_AGE_MS) : null;
        const days = live ? [...(await eodDaysCached(deps.db, venue, asset)).filter((d) => d.day < live.day), live] : [];
        const calendar = calendarFor(adapter.calendar.settlementHourUtc(asset));
        const saved = await savedOf();
        if (saved.unreadable.length > 0 && asset === AUTOPILOT_ASSETS[0] && venue === open[0]) deps.logger.warn({ ids: saved.unreadable }, "autopilot left out saved strategies whose settings cannot be read");
        const playbooks: readonly Playbook[] = saved.playbooks.length === 0 ? AUTOPILOT_PLAYBOOKS : [...AUTOPILOT_PLAYBOOKS, ...saved.playbooks];
        for (const p of playbooks) {
          if (!p.assets.includes(asset) || (p.clock && !p.clock.venues.includes(venue))) continue;
          // ADR-122: the spot of the look-back before this snapshot, read only while the entry window is open
          // ADR-165: the same read for a playbook that sells further out after a big day
          const lookBack = p.clock?.moveSide ?? p.clock?.moveWiden;
          const spotBefore = live && p.clock && lookBack && inWindow(p.clock, nowMs) ? await spotNear(deps.db, venue, asset, live.ts - lookBack.hours * 3_600_000) : null;
          // the structure for one lot size is the same for every trader on it
          // (ADR-166: and for one size, the lots a trader set for it)
          const priced = new Map<string, { result: ProposalResult; plan: AutopilotPlan | null }>();
          const pricedFor = (q: Playbook, unitsPerLot: number) => {
            const key = `${unitsPerLot}:${q.lots}`;
            let hit = priced.get(key);
            if (!hit) {
              const result = proposalFor(q, days, { unitsPerLot, calendar, spotBefore });
              priced.set(key, (hit = { result, plan: result.ok ? (isSavedId(q.id) ? savedPlanFor : q.clock ? clockPlanFor : planFor)(q, result.proposal, unitsPerLot, adapter.feeRule) : null }));
            }
            return hit;
          };
          for (const t of traders) {
            const wanted = t.strategies.find((x) => x.playbookId === p.id);
            if (!wanted) continue;
            const k: Key = { userId: t.userId, playbookId: p.id, venue, asset };
            // ADR-166 (HC-TR-335): a built-in strategy is priced at the lots this trader set for it, on paper. A saved
            // strategy keeps the lots saved in it (the live hook and its mandate size it), whatever the row holds
            const sized: Playbook = wanted.lots !== undefined && !isSavedId(p.id) ? { ...p, lots: wanted.lots } : p;
            try {
              // the engine values a trade with the trader's own lot size on the default venue (ADR-070): so do the levels
              const [own] = venue === DEFAULT_VENUE ? await deps.db.select({ lotSizes: userSettings.lotSizes }).from(userSettings).where(eq(userSettings.userId, t.userId)).limit(1) : [];
              const unitsPerLot = Number(own?.lotSizes[asset] ?? venueLots[asset]);
              const { result, plan } = live ? pricedFor(sized, unitsPerLot) : { result: null, plan: null };
              const open = await openTrades(deps.db, k, at);
              // ADR-150 (HC-TR-312): a playbook that sells again. When the newest trade of this trader, playbook, coin
              // and EXPIRY closed by its profit take within the last `withinHours`, and that expiry is still far
              // enough away, a new structure is sold on that same expiry at this snapshot's spot, on this pass and at
              // any hour. Only a take does it: a trade that ended by its stops, by hand or at settlement leads to
              // nothing here. An expiry is sold at most `maxPerExpiry` times. Built-in playbooks only: a saved
              // strategy has its own checks (its audience, the live hook) which this path does not make.
              // (ADR-163: a strategy the plan no longer includes is not sold again; the checks below say why)
              if (p.clock?.sellAgain && !isSavedId(p.id) && live && broker && (await hasPlan(t)) && (await outsidePlan(t, p.id)) === null) {
                const { minDte, withinHours, maxPerExpiry } = p.clock.sellAgain;
                const recent = await deps.db.select({ id: strategies.id, status: strategies.status, closeReason: strategies.closeReason, closedAt: strategies.closedAt, structure: strategies.autopilotStructure }).from(strategies).where(tradeKey(k)).orderBy(desc(strategies.startedAt), desc(strategies.createdAt), desc(strategies.id)).limit(60);
                // (a structure names the expiry of each of its legs: a strangle has one)
                const expiryOf = (structure: string | null): string | null => /:(\d{4}-\d{2}-\d{2})/.exec(structure ?? "")?.[1] ?? null;
                const seen = new Set<string>();
                let handled = false;
                for (const row of recent) {
                  const expiry = expiryOf(row.structure);
                  if (expiry === null || seen.has(expiry)) continue;
                  seen.add(expiry); // `row` is the newest trade of this expiry
                  const sinceMs = row.closedAt === null ? -1 : nowMs - row.closedAt.getTime();
                  if (row.status !== "archived" || row.closeReason !== "target" || sinceMs < 0 || sinceMs > withinHours * 3_600_000) continue;
                  if (daysToExpiryOf(calendar, nowMs, expiry) < minDte || open.some((o) => expiryOf(o.structure) === expiry)) continue;
                  const said = async (why: string, detail: AutopilotRunDetail = {}) => {
                    if (await skip(deps.db, k, `Not sold again after its take: ${why}`, detail, at)) report.skipped += 1;
                  };
                  handled = true;
                  const sales = recent.filter((x) => expiryOf(x.structure) === expiry).length;
                  const r = proposalFor(sized, days, { unitsPerLot, calendar, spotBefore: null, only: { expiry, minDte } });
                  if (sales >= maxPerExpiry) await said(`this expiry has been sold ${sales} times, the most for one expiry`);
                  else if (!r.ok) await said(r.reason === "noExpiry" ? "the newest snapshot has no prices for that expiry" : `${skipText(r.reason).charAt(0).toLowerCase()}${skipText(r.reason).slice(1)}`);
                  else if (r.proposal.legs.some((l) => !(Number(l.price) > 0))) await said("a leg of the structure has no price", detailOf(r.proposal, null, nowMs));
                  else {
                    const again = clockPlanFor(sized, r.proposal, unitsPerLot, adapter.feeRule);
                    if (!again) await said("the premium collected is smaller than the fees", detailOf(r.proposal, null, nowMs));
                    else {
                      const lotSize = String(own?.lotSizes[asset] ?? venueLots[asset]);
                      const margin = await entryMargin(deps.marginInputs, asset, venue, r.proposal.legs.map((l) => ({ kind: l.kind, side: l.side, symbol: adapter.symbols.formatOption(l.kind as "call" | "put", asset, l.strike, l.expiry), lots: l.lots, price: l.price })), lotSize, r.proposal.spot);
                      const { id } = await enter(deps.db, k, p, r.proposal, again, "own", broker.id, at, margin, undefined, SOLD_AGAIN_REASON);
                      deps.logger.info({ userId: t.userId, playbookId: p.id, venue, asset, strategyId: id, after: row.id }, "autopilot sold again after a take");
                      report.entered += 1;
                    }
                  }
                  break;
                }
                if (handled) continue;
              }
              if (open.length > 0) {
                if (!result?.ok) continue; // holding, and the playbook has no entry to weigh on this pass
                // the very structure a trade holds is never entered twice: a clearly better price for it is written down
                const fresh = structureKey(result.proposal.legs);
                const same = open.find((o) => o.structure === fresh);
                if (same) {
                  // (a playbook entered by the clock takes the evening's price as it is: nothing to note)
                  if (!p.clock && (await noteBetterEntry(deps.db, k, same.id, result.proposal, plan, nowMs))) report.noted += 1;
                  continue;
                }
                // other strikes or another expiry: through the same checks, which hold it to `maxOpen` (ADR-110, ADR-112)
              }
              const no = async (reason: string, detail: AutopilotRunDetail = {}) => {
                if (await skip(deps.db, k, reason, detail, at)) report.skipped += 1;
              };
              // ADR-168: a saved strategy entered once per expiry may hold a trade on several expiries, one each (the
              // trade of an expiry it has had is refused below as "Already traded this expiry"); every other one: `maxOpen`
              const held = (isSavedId(p.id) && p.clock?.oncePerExpiry && p.clock.maxOpenExpiries) || maxOpen;
              const planSays = (await hasPlan(t)) ? await outsidePlan(t, p.id) : null;
              if (!(await hasPlan(t))) await no("No active plan: choose a plan to let Autopilot trade");
              else if (planSays !== null) await no(planSays);
              else if (!(await saved.mayUse(p.id, t))) await no("This strategy is not available to you");
              else if (!broker) await no("No paper exchange is set up for this venue");
              else if (p.clock && !inWindow(p.clock, nowMs)) await no(`Outside its entry hours (${p.clock.window})`);
              else if (!live || !result) await no("No fresh prices: the newest market snapshot is missing or too old");
              else if (!result.ok) await no(skipText(result.reason));
              // by the clock: the next settlement or nothing; a later expiry is another trade than the one the card describes
              else if (p.clock && daysToExpiryOf(calendar, nowMs, result.proposal.expiry) > p.clock.maxDte) await no(p.clock.cadence === "monthly" ? "No month-end expiry in its range yet" : p.clock.weekdayUtc === undefined ? "The next expiry has no prices yet" : "Its Friday expiry has no prices yet", detailOf(result.proposal, null, nowMs));
              else if (result.proposal.legs.some((l) => l.kind === "future")) await no("A futures leg needs a margin figure Autopilot does not have yet", detailOf(result.proposal, null, nowMs));
              else if (result.proposal.legs.some((l) => !(Number(l.price) > 0))) await no("A leg of the structure has no price", detailOf(result.proposal, null, nowMs));
              else if (!plan) await no(isSavedId(p.id) && p.exits ? (savedPlanRefusal(p, result.proposal, unitsPerLot, adapter.feeRule) ?? "No plan on these prices") : p.clock ? "The premium collected is smaller than the fees" : "The fees are larger than the profit target, or the structure has no defined maximum", detailOf(result.proposal, null, nowMs));
              else if ((p.clock?.sellAgain ? open.filter((o) => o.structure.includes(`:${result.proposal.expiry}`)) : open).length >= held) await no(held === 1 ? "Holds a trade already: one at a time for a strategy and coin" : `Holds ${held} trades already, the most for one strategy and coin`, detailOf(result.proposal, plan, nowMs));
              else {
                // the newest entry or close of the key, whichever trade it was: one entry per cool-down, and none right after a close.
                // By the clock: once per window, counted from the last entry (yesterday's trade settled only hours ago).
                const [prev] = await deps.db.select({ startedAt: max(strategies.startedAt), closedAt: max(strategies.closedAt) }).from(strategies).where(tradeKey(k));
                const lastMs = p.clock ? (prev?.startedAt?.getTime() ?? 0) : Math.max(prev?.startedAt?.getTime() ?? 0, prev?.closedAt?.getTime() ?? 0);
                // ADR-117: a monthly window is open on many evenings; a trade of this expiry that has ended is not taken again
                const [had] = p.clock?.oncePerExpiry ? await deps.db.select({ id: strategies.id }).from(strategies).where(and(tradeKey(k), like(strategies.autopilotStructure, `%:${result.proposal.expiry}%`))).limit(1) : [];
                if (had) await no("Already traded this expiry");
                else if (lastMs > 0 && nowMs - lastMs < (p.clock ? CLOCK_ONCE_MS : COOLDOWN_MS)) await no(p.clock ? "Already entered in this window" : `Waiting ${AUTOPILOT_COOLDOWN_MINUTES} minutes after its last trade`);
                else {
                  // a playbook entered by the clock runs on its own exits whatever the card says (ADR-112)
                  const style: AutopilotExitStyle = p.clock ? "own" : wanted.exit === "own" ? "trail" : wanted.exit;
                  const lotSize = String(own?.lotSizes[asset] ?? venueLots[asset]);
                  const marginOf = (proposal: PlaybookProposal) =>
                    entryMargin(deps.marginInputs, asset, venue, proposal.legs.map((l) => ({ kind: l.kind, side: l.side, symbol: adapter.symbols.formatOption(l.kind as "call" | "put", asset, l.strike, l.expiry), lots: l.lots, price: l.price })), lotSize, proposal.spot);
                  // ADR-148 (HC-TR-299): with the server switch on, a saved strategy this trader signed a mandate for is
                  // entered live instead, or not at all on this pass; without the hook nothing here runs
                  if (deps.live && isSavedId(p.id)) {
                    const handled = await deps.live({
                      trader: t,
                      key: k,
                      playbook: p,
                      at,
                      lotSize,
                      priceWith: (lots) => {
                        const q: Playbook = { ...p, lots };
                        const r = proposalFor(q, days, { unitsPerLot, calendar, spotBefore });
                        return { result: r, plan: r.ok ? savedPlanFor(q, r.proposal, unitsPerLot, adapter.feeRule) : null };
                      },
                      marginOf,
                      symbolsOf: (proposal) => proposal.legs.map((l) => adapter.symbols.formatOption(l.kind as "call" | "put", asset, l.strike, l.expiry)),
                      open: async (proposal, livePlan, liveOn, margin) => {
                        const opened = await enter(deps.db, k, p, proposal, livePlan, style, liveOn.brokerId, at, margin, liveOn);
                        return { id: opened.id, armExits: () => opened.armExits() };
                      },
                      skip: async (reason, detail = {}) => {
                        if (await skip(deps.db, k, reason, detail, at)) report.skipped += 1;
                      },
                      detailOf: (proposal, livePlan) => detailOf(proposal, livePlan, nowMs, style),
                    });
                    if (handled === "handled") continue;
                  }
                  // HC-TR-257: the margin of the sold options at the snapshot's spot and marks, under today's percent of each contract
                  const marginEstimate = await entryMargin(
                    deps.marginInputs,
                    asset,
                    venue,
                    result.proposal.legs.map((l) => ({ kind: l.kind, side: l.side, symbol: adapter.symbols.formatOption(l.kind as "call" | "put", asset, l.strike, l.expiry), lots: l.lots, price: l.price })), // a futures leg never reaches here, as in enter()
                    String(own?.lotSizes[asset] ?? venueLots[asset]),
                    result.proposal.spot,
                  );
                  const { id } = await enter(deps.db, k, p, result.proposal, plan, style, broker.id, at, marginEstimate);
                  deps.logger.info({ userId: t.userId, playbookId: p.id, venue, asset, strategyId: id }, "autopilot entered a paper trade");
                  report.entered += 1;
                }
              }
            } catch (e) {
              const reason = errorText(e);
              if (reason.includes(OPEN_UQ) || reason.includes(SAVED_WITHDRAWN) || reason.includes(SAVED_NOT_APPROVED)) continue; // another pass opened this key's trade a moment ago, or the saved strategy was withdrawn (or, for a live entry, lost its approval)
              report.failed += 1;
              deps.logger.warn({ userId: t.userId, playbookId: p.id, venue, asset, reason }, "autopilot pass failed for a trader");
            }
          }
        }
      } catch (e) {
        report.failed += 1;
        deps.logger.warn({ venue, asset, reason: errorText(e) }, "autopilot pass failed for an underlying");
      }
    }
  }
  return report;
}

async function noteBetterEntry(db: Db, k: Key, openId: string, fresh: PlaybookProposal, plan: AutopilotPlan | null, nowMs: number): Promise<boolean> {
  const [entry] = await db.select({ detail: autopilotRuns.detail }).from(autopilotRuns).where(and(runKey(k), eq(autopilotRuns.kind, "entered"), eq(autopilotRuns.strategyId, openId))).limit(1);
  const openCost = Number(entry?.detail.entryCost);
  const now = detailOf(fresh, plan, nowMs);
  // the caller found `openId` holding the very structure of `fresh`: only that can be "a better entry" for it
  if (!entry || !Number.isFinite(openCost) || !betterEntry(fresh.entryCost, openCost)) return false;
  // ADR-166: a price is compared between trades of one size. After the trader changed the size, the same strikes cost
  // more or less in all without being a better or a worse price: nothing is noted for the trade still open
  const [held] = await db.select({ lots: strategyLegs.lots }).from(strategyLegs).where(eq(strategyLegs.strategyId, openId)).orderBy(asc(strategyLegs.position)).limit(1);
  if (held?.lots !== fresh.legs[0]?.lots) return false;
  const [lastNote] = await db.select({ at: autopilotRuns.at }).from(autopilotRuns).where(and(runKey(k), eq(autopilotRuns.kind, "noted"), eq(autopilotRuns.strategyId, openId))).orderBy(desc(autopilotRuns.at)).limit(1);
  if (lastNote && nowMs - lastNote.at.getTime() < COOLDOWN_MS) return false;
  await db.insert(autopilotRuns).values({ ...k, kind: "noted", reason: "A better entry than the open trade's: not taken, these strikes are held already", strategyId: openId, detail: { ...now, openEntryCost: toDecimal(openCost, 2) }, at: new Date(nowMs) });
  return true;
}

/**
 * Open the paper strategy, its legs at the snapshot's marks, its exits, and the log line: all or nothing.
 *
 * With `live` (ADR-148, only ever passed by the live entry): the row is opened as LIVE under the mandate's account, the
 * approval is checked again with the write, and NO exit is written; the caller arms them with `armExits` once every
 * leg has filled at the exchange. Without it, this is the paper entry it always was.
 */
async function enter(db: Db, k: Key, p: Playbook, proposal: PlaybookProposal, plan: AutopilotPlan, exit: AutopilotExitStyle, brokerId: string, at: Date, marginEstimate: string | null = null, live?: { accountId: string; mandateId: string }, reason: string = ENTERED_REASON): Promise<{ id: string; armExits(): Promise<void> }> {
  const codec = getVenue(k.venue).symbols;
  const id = newId("strat");
  const detail: AutopilotRunDetail = live ? { ...detailOf(proposal, plan, at.getTime(), exit), mode: "live", mandateId: live.mandateId } : detailOf(proposal, plan, at.getTime(), exit);
  let exits: (typeof strategyRules.$inferInsert)[] = [];
  await db.transaction(async (tx) => {
    // ADR-142: a saved strategy is entered only while it is still published, checked with the trade's own write
    if (isSavedId(p.id) && !(await savedStillOnPaper(tx, p.id))) throw new Error(SAVED_WITHDRAWN);
    // ADR-148: a live entry also needs the approval to stand at the moment of the write
    if (live && !(await savedStillApproved(tx, p.id))) throw new Error(SAVED_NOT_APPROVED);
    await tx.insert(strategies).values({
      id,
      userId: k.userId,
      // never longer than a strategy name may be: a longer one is refused by the schema every screen reads the list with (GAPS #153)
      name: `${p.name.slice(0, MAX_STRATEGY_NAME - AUTOPILOT_NAME_SUFFIX.length)}${AUTOPILOT_NAME_SUFFIX}`,
      asset: k.asset,
      venue: k.venue,
      status: live ? "live" : "paper",
      tradingMode: live ? "live" : "paper",
      templateName: typeof p.template === "string" ? p.template : p.name,
      brokerId,
      ...(live ? { accountId: live.accountId, autopilotMandateId: live.mandateId, realizedPnl: "0" } : {}),
      tags: ["autopilot"],
      startedAt: at,
      autopilotPlaybookId: p.id,
      autopilotStructure: structureKey(proposal.legs),
      marginEstimate,
    });
    const legIds = proposal.legs.map(() => newId("leg"));
    await tx.insert(strategyLegs).values(
      proposal.legs.map((l, position) => ({
        id: legIds[position]!,
        strategyId: id,
        kind: l.kind,
        side: l.side,
        strike: l.strike,
        expiry: l.expiry,
        symbol: codec.formatOption(l.kind as "call" | "put", k.asset, l.strike, l.expiry), // a futures leg never reaches here
        lots: l.lots,
        price: l.price,
        // a live leg is not held until the exchange fills it: no entry price and no opening time until then, which is
        // what the rules engine, the settler and the books read as "never filled" (the fill writes both)
        entryPrice: live ? null : l.price,
        iv: l.iv === undefined ? null : String(l.iv),
        status: "open" as const,
        position,
        openedAt: live ? null : at,
      })),
    );
    const rule = (values: Pick<typeof strategyRules.$inferInsert, "kind" | "trigger" | "value" | "thresholdUsd"> & Partial<typeof strategyRules.$inferInsert>) => ({ id: newId("rule"), strategyId: id, scope: "strategy" as const, channels: ["push", "telegram"], state: "armed" as const, createdAt: at, updatedAt: at, ...values });
    const rules: ReturnType<typeof rule>[] = [];
    if (plan.targetUsd !== null) {
      const target = toDecimal(plan.targetUsd, 2);
      rules.push(rule({ kind: "target", trigger: "money", value: target, thresholdUsd: target, ...(plan.takeTrailPct !== null ? { trailTrigger: "pct" as const, trailValue: String(plan.takeTrailPct) } : exit === "trail" ? { trailTrigger: "pct" as const, trailValue: AUTOPILOT_TRAIL_GIVE_PCT } : {}) }));
    }
    // ADR-112: each sold option has its own stop at a multiple of the price it was sold at; the other legs stay
    if (plan.legStop !== null)
      proposal.legs.forEach((l, i) => {
        if (l.side === "sell" && l.kind !== "future") rules.push(rule({ kind: "leg_stop", trigger: "multiple", value: String(plan.legStop), thresholdUsd: toDecimal(plan.legStop! * Number(l.price), 2), legId: legIds[i]!, scope: "leg" as const, ...(plan.trailRestPct === null ? {} : { trailTrigger: "pct" as const, trailValue: String(plan.trailRestPct) }) }));
      });
    // ADR-123: each sold option is bought back alone once it is nearly worthless; one sold at or under the level
    // already has no such rule (it would fire at once)
    if (plan.legBuyBackAt !== null) {
      const at = plan.legBuyBackAt;
      proposal.legs.forEach((l, i) => {
        if (l.side === "sell" && l.kind !== "future" && Number(l.price) > at) rules.push(rule({ kind: "leg_take", trigger: "price", value: String(at), thresholdUsd: toDecimal(at, 2), legId: legIds[i]!, scope: "leg" as const }));
      });
    }
    // ADR-124: the same buy-back at a share of the price each option was sold at; a level that rounds to nothing is no
    // level. One buy-back a leg: a plan with a price has it at the price
    else if (plan.legBuyBackShare !== null) {
      const share = plan.legBuyBackShare;
      proposal.legs.forEach((l, i) => {
        const level = toDecimal(share * Number(l.price), 2);
        if (l.side === "sell" && l.kind !== "future" && Number(level) > 0) rules.push(rule({ kind: "leg_take", trigger: "multiple", value: String(share), thresholdUsd: level, legId: legIds[i]!, scope: "leg" as const }));
      });
    }
    // ADR-120: one step a level; each closes an equal part of what the legs hold when it fires (a quarter, then a
    // third of the rest, then half), and the last part has no rule
    if (plan.ladder !== null) {
      const levels = plan.ladder;
      levels.forEach((pct, i) => rules.push(rule({ kind: "step", trigger: "pct", value: String(pct), thresholdUsd: String(pct), closeShare: toDecimal(1 / (levels.length + 1 - i), 6) })));
    }
    // ADR-121: a profit lock waits for its level, then holds a fixed floor; a timed exit closes everything at its hour
    if (plan.lock !== null) rules.push(rule({ kind: "lock", trigger: "money", value: toDecimal(plan.lock.atUsd, 2), thresholdUsd: toDecimal(plan.lock.floorUsd, 2) }));
    if (plan.exitHourUtc !== null) {
      const exitMs = nextHourUtc(at.getTime(), plan.exitHourUtc);
      rules.push(rule({ kind: "time", trigger: "at", value: new Date(exitMs).toISOString(), thresholdUsd: String(exitMs) }));
    }
    if (plan.stopUsd !== null) rules.push(rule({ kind: "stop", trigger: "money", value: toDecimal(plan.stopUsd, 2), thresholdUsd: toDecimal(-plan.stopUsd, 2) }));
    if (plan.timeStopDte !== null) rules.push(rule({ kind: "time", trigger: "dte", value: String(plan.timeStopDte), thresholdUsd: String(plan.timeStopDte) }));
    // (a live entry's exits wait until its legs have filled: an exit on a leg the exchange never opened must not fire)
    if (live) exits = rules;
    else if (rules.length) await tx.insert(strategyRules).values(rules); // a winged strangle is held to settlement: no rule at all
    await tx.insert(autopilotRuns).values({ ...k, kind: "entered", reason, strategyId: id, detail, at });
  });
  await writeAudit(db, { actorId: null, action: live ? "autopilot.enter_live" : "autopilot.enter", target: `strategy:${id}`, before: null, after: { userId: k.userId, playbookId: p.id, venue: k.venue, asset: k.asset, exit, ...detail } });
  return {
    id,
    armExits: async () => {
      if (exits.length) await db.insert(strategyRules).values(exits);
    },
  };
}

// ---- the trader's side: settings and the log ----------------------------------------------------------------------

export async function autopilotSettingsOf(db: Db, userId: string): Promise<AutopilotSettings> {
  const [row] = await db.select().from(autopilotSettings).where(eq(autopilotSettings.userId, userId)).limit(1);
  return row ? { enabled: row.enabled, strategies: row.strategies } : DEFAULT_AUTOPILOT_SETTINGS;
}

/**
 * Save the settings; a playbook that does not exist or is the control is refused by name. A saved strategy (ADR-141)
 * counts while it is published and this trader may use it; one that has been retired or withdrawn since is dropped,
 * not refused, so the settings a trader already holds can still be saved.
 */
export async function saveAutopilotSettings(db: Db, userId: string, next: AutopilotSettings, at: Date, scope: AutopilotScope = AUTOPILOT_UNRESTRICTED): Promise<{ ok: true } | { ok: false; why: string }> {
  // ADR-163 (HC-TR-327): Autopilot cannot be switched ON under a plan without it. A trader who had it on when the plan
  // lost it can still save (the engine enters nothing for them), and switching off always saves
  if (next.enabled && !scope.included && !(await autopilotSettingsOf(db, userId)).enabled) return { ok: false, why: AUTOPILOT_NOT_IN_PLAN };
  const usable = next.strategies.some((s) => isSavedId(s.playbookId)) ? await usableSavedIds(db, userId, at) : new Set<string>();
  const chosen: AutopilotSettings["strategies"] = [];
  for (const s of next.strategies) {
    if (isSavedId(s.playbookId)) {
      // ADR-166: the lots of a saved strategy are part of it as saved, tested and approved: never set from the row
      if (s.lots !== undefined) return { ok: false, why: AUTOPILOT_SAVED_LOTS_MESSAGE };
      // a saved strategy is entered by the clock: its own exits
      if (usable.has(s.playbookId)) chosen.push({ ...s, exit: "own" });
      continue;
    }
    const p = AUTOPILOT_PLAYBOOKS.find((x) => x.id === s.playbookId);
    if (!p) return { ok: false, why: `${s.playbookId} is not a playbook Autopilot can trade` };
    if (s.exit === "own" && !p.clock) return { ok: false, why: `${p.name} takes Autopilot's profit exit: choose trail or target` };
    // ADR-163: a strategy the plan does not include is dropped, not refused, so settings held from before still save
    if (scope.ids !== null && !scope.ids.has(p.id)) continue;
    // ADR-166: a profit ladder closes an equal part at each level and holds the last: it needs a lot for each part
    const parts = (p.clock?.ladder?.length ?? 0) + 1;
    if (s.lots !== undefined && s.lots < parts) return { ok: false, why: `${p.name} closes in ${parts} parts: it needs at least ${parts} lots` };
    chosen.push(p.clock ? { ...s, exit: "own" } : s);
  }
  await db.insert(autopilotSettings).values({ userId, enabled: next.enabled, strategies: chosen, updatedAt: at }).onConflictDoUpdate({ target: autopilotSettings.userId, set: { enabled: next.enabled, strategies: chosen, updatedAt: at } });
  return { ok: true };
}

export const AUTOPILOT_RUNS_SHOWN = 200;
export async function autopilotView(db: Db, userId: string, at: Date = new Date(), liveAvailable = false, scope: AutopilotScope = AUTOPILOT_UNRESTRICTED): Promise<AutopilotView> {
  const rows = await db.select().from(autopilotRuns).where(eq(autopilotRuns.userId, userId)).orderBy(desc(autopilotRuns.at), desc(autopilotRuns.id)).limit(AUTOPILOT_RUNS_SHOWN);
  const runs: AutopilotRun[] = rows.map((r) => ({ id: String(r.id), at: r.at.toISOString(), playbookId: r.playbookId, venue: r.venue, asset: r.asset, kind: r.kind, reason: r.reason, strategyId: r.strategyId, detail: r.detail }));
  const settings = await autopilotSettingsOf(db, userId);
  // ADR-142: the saved strategies this trader may use, and the ones they have traded
  const cards = await savedCardsFor(db, userId, at);
  // ADR-149: a card says whether a mandate could be signed for it (usable by this trader, and allowed to trade live)
  const open = await liveOpenIds(db, cards.filter((c) => c.usable).map((c) => c.id));
  // (each field is sent only when true, so a view without live reads exactly as it did before)
  const saved = cards.map((c) => (open.has(c.id) ? { ...c, liveOpen: true } : c));
  // ADR-163: what the plan leaves out is said only when it leaves something out
  return { settings, runs, ...(saved.length > 0 ? { saved } : {}), ...(liveAvailable ? { liveAvailable: true } : {}), ...(scope.included ? {} : { included: false }), ...(scope.ids === null ? {} : { planPlaybookIds: [...scope.ids] }) };
}

// ---- results (ADR-111; HC-TR-223): what the trades Autopilot opened came to -----------------------------------------

// ADR-139: the screen lists the closed trades by day (it was 100). The oldest day sent may still be a part of that day; the screen says so.
export const AUTOPILOT_TRADES_SHOWN = 500;
const cents = (v: string | null | undefined): number => Math.round(Number(v ?? 0) * 100) || 0;
/** Whole cents as dollars with both decimals kept ("0.00", "-2.40"): a column of results reads better aligned. */
const usd = (c: number): string => (c / 100).toFixed(2);

interface Tally {
  open: number;
  closed: number;
  wins: number;
  gross: number;
  fees: number;
  net: number;
}
const emptyTally = (): Tally => ({ open: 0, closed: 0, wins: 0, gross: 0, fees: 0, net: 0 });
const tallyOut = (t: Tally) => ({ open: t.open, closed: t.closed, wins: t.wins, grossUsd: usd(t.gross), feesUsd: usd(t.fees), netUsd: usd(t.net) });

/**
 * Every entry the log still holds, joined to its strategy: an open trade is counted, a closed one adds its P&L at the
 * closing marks, less the fees estimated at entry (the paper book charges none, so the net is what a venue would have
 * left). Grouped by playbook, asset and exit style, and by the days to expiry at entry. Money is summed in cents.
 */
export async function autopilotResults(db: Db, userId: string): Promise<AutopilotResults> {
  const entries = await db
    .select({
      at: autopilotRuns.at,
      playbookId: autopilotRuns.playbookId,
      asset: autopilotRuns.asset,
      detail: autopilotRuns.detail,
      strategyId: strategies.id,
      status: strategies.status,
      realizedPnl: strategies.realizedPnl,
      startedAt: strategies.startedAt,
      closedAt: strategies.closedAt,
      closeReason: strategies.closeReason,
      marginEstimate: strategies.marginEstimate,
      // HC-TR-314: no legs, a future, or more sold than bought of calls or of puts (a lone sold put included: its loss to a price of zero is not what it ties up)
      uncovered: sql<boolean>`(select count(*) = 0 or bool_or(k.fut or k.n < 0) from (select ${strategyLegs.kind} = 'future' as fut, sum(case when ${strategyLegs.side} = 'buy' then ${strategyLegs.lots} else -${strategyLegs.lots} end) as n from ${strategyLegs} where ${strategyLegs.strategyId} = ${strategies.id} group by ${strategyLegs.kind}) k)`,
      openLegs: sql<number>`(select count(*)::int from ${strategyLegs} where ${strategyLegs.strategyId} = ${strategies.id} and ${strategyLegs.status} = 'open')`,
      lastLegClose: sql<string | null>`(select max(${strategyLegs.closedAt}) from ${strategyLegs} where ${strategyLegs.strategyId} = ${strategies.id})`,
    })
    .from(autopilotRuns)
    .innerJoin(strategies, and(eq(strategies.id, autopilotRuns.strategyId), eq(strategies.userId, userId)))
    .where(and(eq(autopilotRuns.userId, userId), eq(autopilotRuns.kind, "entered")))
    .orderBy(asc(autopilotRuns.at), asc(autopilotRuns.id));
  const total = emptyTally();
  const rows = new Map<string, { playbookId: string; asset: Underlying; exit: AutopilotExitStyle; t: Tally; best: number | null; worst: number | null; heldMs: number; reasons: Record<string, number> }>();
  const bands = new Map<AutopilotDteBand, Tally>(AUTOPILOT_DTE_BANDS.map((b) => [b, emptyTally()]));
  const trades: AutopilotClosedTrade[] = [];
  for (const e of entries) {
    if (e.detail.mode === "live") continue; // ADR-148: these are the PAPER results; a live trade is read on the Live tab
    const exit = e.detail.exit ?? "trail";
    const key = `${e.playbookId}|${e.asset}|${exit}`;
    let row = rows.get(key);
    if (!row) rows.set(key, (row = { playbookId: e.playbookId, asset: e.asset, exit, t: emptyTally(), best: null, worst: null, heldMs: 0, reasons: {} }));
    const band = e.detail.dte === undefined ? null : bands.get(autopilotDteBand(e.detail.dte))!;
    const into = [total, row.t, ...(band ? [band] : [])];
    // closed: archived, or every leg squared off by hand while the row still says paper (only a rule, the settler or
    // the engine's next pass archives it, and that pass may never come once the playbook is switched off)
    const closedAt = e.status === "archived" ? e.closedAt : e.status === "paper" && e.openLegs === 0 && e.lastLegClose ? new Date(e.lastLegClose) : null;
    if (!closedAt) {
      // still held (or parked by hand before ADR-109 refused it): counted, no money yet
      for (const t of into) t.open += 1;
      continue;
    }
    const gross = cents(e.realizedPnl);
    const fees = cents(e.detail.fees);
    const net = gross - fees;
    for (const t of into) {
      t.closed += 1;
      t.wins += net > 0 ? 1 : 0;
      t.gross += gross;
      t.fees += fees;
      t.net += net;
    }
    row.best = row.best === null ? net : Math.max(row.best, net);
    row.worst = row.worst === null ? net : Math.min(row.worst, net);
    const openedAt = e.startedAt ?? e.at;
    row.heldMs += Math.max(0, closedAt.getTime() - openedAt.getTime());
    const reason = e.closeReason ?? (e.status === "paper" ? "squared_off" : "unknown");
    row.reasons[reason] = (row.reasons[reason] ?? 0) + 1;
    trades.push({ strategyId: e.strategyId, playbookId: e.playbookId, asset: e.asset, exit, strikes: (e.detail.legs ?? []).map((l) => l.strike), expiry: e.detail.expiry ?? null, dte: e.detail.dte ?? null, openedAt: openedAt.toISOString(), closedAt: closedAt.toISOString(), closeReason: reason === "unknown" ? null : reason, grossUsd: usd(gross), feesUsd: usd(fees), netUsd: usd(net), maxLossUsd: e.uncovered ? null : (e.detail.capital ?? null), marginUsd: e.marginEstimate ?? null });
  }
  return {
    since: entries[0]?.at.toISOString() ?? null,
    total: tallyOut(total),
    rows: [...rows.values()].map((r) => ({ playbookId: r.playbookId, asset: r.asset, exit: r.exit, ...tallyOut(r.t), bestNetUsd: r.best === null ? null : usd(r.best), worstNetUsd: r.worst === null ? null : usd(r.worst), avgHoldMinutes: r.t.closed ? Math.round(r.heldMs / r.t.closed / 60_000) : null, reasons: r.reasons })),
    byDte: AUTOPILOT_DTE_BANDS.map((band) => ({ band, ...tallyOut(bands.get(band)!) })),
    trades: trades.sort((a, b) => b.closedAt.localeCompare(a.closedAt)).slice(0, AUTOPILOT_TRADES_SHOWN),
  };
}
