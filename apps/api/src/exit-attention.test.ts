// An exit of a live trade that did not finish (ADR-160; HC-TR-318..320): the trade is marked after a grace, its mandate
// is paused and cannot be resumed or enter over it, and the trader is reminded until the trade is closed. Every order
// here goes to the FAKE venue, and the sweep itself sends none.
import { type Instrument, MANDATE_EXIT_INCOMPLETE, MANDATE_REFUSALS, type Quote, type SavedStrategy, type Strategy } from "@hapiecoin/schema";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AutopilotDeps, runAutopilot } from "./autopilot.js";
import { liveEntryHook } from "./autopilot-live.js";
import { stepMandate } from "./autopilot-mandate.js";
import { auditLog, autopilotMandates, autopilotRuns, autopilotSavedStrategies, brokerCredentials, strategies, strategyLegs, strategyRules, users } from "./db/schema.js";
import { SEED } from "./db/seed.js";
import { EXIT_GRACE_MS, EXIT_NEVER_REPORTED, EXIT_REMINDER_EVERY_MS, EXIT_SECOND_REMINDER_MS, hasUnfinishedExit, nextReminderAt, startExitAttention, sweepUnfinishedExits, unfinishedExits } from "./exit-attention.js";
import { type MarketSource, snapshotOnce } from "./iv-snapshot.js";
import type { MarginParams } from "./margin.js";
import { evaluateRules } from "./rules-engine.js";
import { paperRecordOf } from "./saved-approval.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";

let t: TestApp;
let admin: string;
const ADMIN = "/v1/admin/autopilot-strategies";
const MIN = 60_000;
const DAY = 86_400_000;
const SPOT = 83_200;
const EXPIRY = "2026-09-26";
const CODE = "260926";
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const idOf = async (cookie: string) => (await json<{ id: string }>(await t.request("/v1/me", { cookie }))).id;
/** 21:35 IST on 25 Sep 2026: inside the evening window. A Friday. */
const W = Date.UTC(2026, 8, 25, 16, 5, 0);

const strikes = Array.from({ length: 25 }, (_, i) => SPOT + (i - 12) * 200);
const markOf = (kind: "call" | "put", k: number) => ((kind === "call" ? Math.max(SPOT - k, 0) : Math.max(k - SPOT, 0)) + 400 * Math.exp(-Math.abs(k - SPOT) / 1500)).toFixed(1);
const symbolOf = (kind: "call" | "put", k: number) => `${kind === "call" ? "C" : "P"}-BTC-${k}-${CODE}`;
const productId = (kind: "call" | "put", k: number) => (kind === "call" ? 100_000 : 200_000) + k;
function inst(symbol: string, kind: "call" | "put", strike: number, expiry: string): Instrument {
  return { id: `delta_india:${symbol}`, venue: "delta_india", symbol, underlying: "BTC", kind, strike: String(strike), expiry, contractSize: "0.001", tickSize: "0.1", quoteCurrency: "USD", venueProductId: 1, isActive: true };
}
/** The snapshot the engine prices on: a chain around 83,200 whose time value falls away from the money. */
function curveAt(ts: number): MarketSource {
  const products: Instrument[] = [];
  const quotes: Quote[] = [];
  for (const k of strikes)
    for (const kind of ["call", "put"] as const) {
      const s = symbolOf(kind, k);
      products.push(inst(s, kind, k, EXPIRY));
      quotes.push({ instrumentId: `delta_india:${s}`, ts, mark: markOf(kind, k), oi: "1", spot: String(SPOT), markIv: 0.4 });
    }
  return { venue: "delta_india", products: () => Promise.resolve(products), tickers: (u) => Promise.resolve(u === "BTC" ? quotes : []) };
}
const PARAMS: MarginParams = { contractValue: "0.001", initialMarginPct: "0.5", initialMarginScalingFactor: "0.000002", maxLeverageNotional: "200000" };
const marginInputs = (_a: string, _v: string, spot?: number) => Promise.resolve({ spot: spot ?? SPOT, params: new Map(strikes.flatMap((k) => (["call", "put"] as const).map((kind) => [symbolOf(kind, k), PARAMS] as const))) });
/** The fake exchange quotes the same chain, with margin parameters, and fills at its mark. */
function resetVenue(): void {
  for (const k of strikes)
    for (const kind of ["call", "put"] as const) {
      const id = productId(kind, k);
      t.trading.product(symbolOf(kind, k), id, "0.001", "live", "0.1", { pct: "0.5", factor: "0.000002", threshold: "200000" }).markAt(symbolOf(kind, k), markOf(kind, k), String(SPOT)).fillAt(id, markOf(kind, k)).succeed(id);
    }
  t.trading.setBalances([{ asset: "USD", balance: "10000", availableBalance: "10000" }]);
}

const leg = (kind: "call" | "put", side: "buy" | "sell", value: number) => ({ kind, side, by: "pct" as const, value });
/** A strangle 1 % away with wings 3 % away: every sold option is covered. Stop a sold option at double, take half the premium. */
const WINGED = { assets: ["BTC"], venues: ["delta_india"], lots: 100, cadence: "daily", fromHourUtc: 16, toHourUtc: 17, oncePerExpiry: false, minDte: 0.5, maxDte: 1.5, legs: [leg("put", "buy", 3), leg("put", "sell", 1), leg("call", "sell", 1), leg("call", "buy", 3)], exits: { takeProfitOfCredit: 0.5 } };
const FIGURES = { mean: 4.2, per: "day", positivePct: 71, worst: -60, samples: 106, basis: "autopilot-study, real fees" };

type Trader = { cookie: string; id: string; accountId: string };
let n = 0;
/** A trader with Autopilot on and one exchange account of their own. */
async function trader(): Promise<Trader> {
  n += 1;
  const { cookie } = await t.signUp(`live-${n}@hapiecoin.test`);
  const id = await idOf(cookie);
  t.delta.accept(`live-key-${n}`);
  expect((await t.request("/v1/credentials", { cookie, json: { brokerId: SEED.brokerId, apiKey: `live-key-${n}`, apiSecret: "s3cret" } })).status).toBe(201);
  const [account] = await t.db.select({ id: brokerCredentials.id }).from(brokerCredentials).where(eq(brokerCredentials.userId, id));
  return { cookie, id, accountId: account!.id };
}
/** A strategy on paper for `who`, approved for live (the approval written straight onto the row: earning one is HC-TR-292's subject), and switched on by them. */
async function strategy(who: Trader, name: string): Promise<SavedStrategy> {
  const made = await json<SavedStrategy>(await t.request(ADMIN, { cookie: admin, method: "POST", json: { name, summary: "Sell both sides each evening, with wings.", definition: WINGED } }));
  expect((await t.request(`${ADMIN}/${made.id}`, { cookie: admin, method: "PATCH", json: { backtest: FIGURES, audience: "users", userIds: [who.id] } })).status).toBe(200);
  expect((await t.request(`${ADMIN}/${made.id}/publish`, { cookie: admin, method: "POST" })).status).toBe(200);
  await approve(made.id);
  expect((await t.request("/v1/autopilot", { cookie: who.cookie, method: "PUT", json: { enabled: true, strategies: [{ playbookId: made.id, exit: "own" }] } })).status).toBe(200);
  return made;
}
async function approve(id: string): Promise<void> {
  const [row] = await t.db.select().from(autopilotSavedStrategies).where(eq(autopilotSavedStrategies.id, id));
  const { record } = await paperRecordOf(t.db, { id, publishedAt: row!.publishedAt!.toISOString() }, new Date());
  await t.db.update(autopilotSavedStrategies).set({ approval: { by: null, byName: "The Owner", at: new Date().toISOString(), record, backtest: row!.backtest! } }).where(eq(autopilotSavedStrategies.id, id));
}
/** The mandate as a signing would store it (signing is HC-TR-296's subject): 10 lots a trade, 500 USD, 50 a day, 150 a week, one trade open. */
async function mandate(who: Trader, s: SavedStrategy, over: Partial<typeof autopilotMandates.$inferInsert> = {}): Promise<string> {
  const id = `mnd_live_${++n}`;
  await t.db.insert(autopilotMandates).values({ id, userId: who.id, strategyId: s.id, accountId: who.accountId, lots: 10, maxCapitalUsd: 500, dayLossLimitUsd: 50, weekLossLimitUsd: 150, maxOpen: 1, statements: {}, state: "active", signedAt: new Date(W - DAY), ...over });
  return id;
}
const deps = (nowMs: number, live: boolean): AutopilotDeps => ({ db: t.db, logger: t.deps.logger, now: () => nowMs, marginInputs, ...(live ? { live: liveEntryHook(t.deps) } : {}) });
const pass = async (live: boolean, at = W) => {
  await snapshotOnce(t.deps, curveAt(at - MIN), () => at - MIN);
  return runAutopilot(deps(at, live), ["delta_india"]);
};
const tradesOf = (who: Trader, s: SavedStrategy) => t.db.select().from(strategies).where(and(eq(strategies.userId, who.id), eq(strategies.autopilotPlaybookId, s.id))).orderBy(asc(strategies.createdAt));
const linesOf = (who: Trader, s: SavedStrategy) => t.db.select().from(autopilotRuns).where(and(eq(autopilotRuns.userId, who.id), eq(autopilotRuns.playbookId, s.id))).orderBy(asc(autopilotRuns.id));
const mandateOf = async (id: string) => (await t.db.select().from(autopilotMandates).where(eq(autopilotMandates.id, id)))[0]!;
/** A trader, an approved strategy switched on, and an active mandate for it. */
async function ready(name: string, over: Partial<typeof autopilotMandates.$inferInsert> = {}) {
  const who = await trader();
  const s = await strategy(who, name);
  const mandateId = await mandate(who, s, over);
  return { who, s, mandateId };
}

beforeAll(async () => {
  t = await createTestApp();
  admin = await t.adminCookie();
});
afterAll(() => t.close());
beforeEach(async () => {
  resetVenue();
  // each test starts with Autopilot off for everyone but its own trader: no other test's strategy is entered in its pass
  await t.db.update(autopilotMandates).set({ state: "ended" });
  const { autopilotSettings } = await import("./db/schema.js");
  await t.db.update(autopilotSettings).set({ enabled: false });
  // and with no live trade of an earlier test: the sweep looks at every live trade
  await t.db.update(strategies).set({ status: "archived" }).where(eq(strategies.status, "live"));
  t.mail.alerts.length = 0;
  t.telegram.sent.length = 0;
});

/** When the rule of these tests fires. */
const FIRED = W + MIN;
const at = (afterFireMs: number) => new Date(FIRED + afterFireMs);
const tradeOf = async (id: string) => (await t.db.select().from(strategies).where(eq(strategies.id, id)))[0]!;
const viewOf = async (who: Trader, id: string) => json<Strategy>(await t.request(`/v1/strategies/${id}`, { cookie: who.cookie }));
const audit = () => Promise.resolve();

/** A live winged trade whose profit take fired and could not buy the sold call back: the sold call and the bought call behind it stay open. */
async function broken(name: string) {
  resetVenue(); // a refusal set by an earlier call must not meet this entry
  const made = await ready(name);
  await pass(true);
  const trade = (await tradesOf(made.who, made.s))[0]!;
  const legs = await t.db.select().from(strategyLegs).where(eq(strategyLegs.strategyId, trade.id)).orderBy(asc(strategyLegs.position));
  const of = (side: string, kind: string) => legs.find((l) => l.side === side && l.kind === kind)!;
  const marksNow = Object.fromEntries(legs.map((l) => [l.symbol, Number(l.entryPrice) * (l.side === "sell" ? 0.1 : 1)]));
  for (const l of legs) t.trading.fillAt(productId(l.kind as "call" | "put", Number(l.strike)), String(marksNow[l.symbol]));
  t.trading.failWith(productId("call", Number(of("sell", "call").strike)), "insufficient_margin", { retryable: false });
  await evaluateRules(t.deps, { tick: () => Promise.resolve({ marks: new Map(Object.entries(marksNow)), spot: SPOT }) }, () => FIRED, { attempts: 3, backoffMs: 0 });
  const [rule] = await t.db.select().from(strategyRules).where(eq(strategyRules.strategyId, trade.id));
  expect(rule).toMatchObject({ state: "fired", outcome: "partial" });
  return { ...made, trade, rule: rule!, open: [of("sell", "call").symbol, of("buy", "call").symbol] };
}

describe("HC-TR-318 a live trade whose exit did not finish is marked", () => {
  it("HC-TR-318 not inside the grace; after it the trade is marked once, audited and shown on the trade; closing the trade ends it", async () => {
    const { who, trade, open } = await broken("Marked");
    expect((await unfinishedExits(t.db, at(0))).map((f) => [f.strategy.id, [...f.open].sort()])).toEqual([[trade.id, [...open].sort()]]);
    const placed = t.trading.placed.length;
    // just inside the grace: the orders may only be still filling
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS - 1))).toEqual({ marked: 0, paused: 0, reminded: 0, cleared: 0, failed: 0 });
    expect((await tradeOf(trade.id)).exitIncompleteAt).toBeNull();
    expect((await viewOf(who, trade.id)).exitIncompleteAt).toBeNull();
    // at the grace: marked
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS))).toMatchObject({ marked: 1, failed: 0 });
    expect((await tradeOf(trade.id)).exitIncompleteAt).toEqual(at(EXIT_GRACE_MS));
    expect((await viewOf(who, trade.id)).exitIncompleteAt).toBe(at(EXIT_GRACE_MS).toISOString());
    const [audited] = await t.db.select({ after: auditLog.after }).from(auditLog).where(and(eq(auditLog.target, `strategy:${trade.id}`), eq(auditLog.action, "strategy.exit_incomplete")));
    expect([...(audited!.after as { open: string[] }).open].sort()).toEqual([...open].sort());
    // a later pass does not mark it again
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + MIN))).toMatchObject({ marked: 0 });
    expect((await tradeOf(trade.id)).exitIncompleteAt).toEqual(at(EXIT_GRACE_MS));
    // the sweep sent no order at any point
    expect(t.trading.placed).toHaveLength(placed);
    // the trader squares the trade off: it is closed, and no longer shown as unfinished
    resetVenue();
    expect((await t.request(`/v1/strategies/${trade.id}/close`, { cookie: who.cookie, method: "POST", json: { exits: {} } })).status).toBe(200);
    expect(await tradeOf(trade.id)).toMatchObject({ status: "archived" });
    expect((await viewOf(who, trade.id)).exitIncompleteAt).toBeNull();
    expect(await unfinishedExits(t.db, at(0))).toEqual([]);
    const mails = t.mail.alerts.length;
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + 3 * 60 * MIN))).toEqual({ marked: 0, paused: 0, reminded: 0, cleared: 0, failed: 0 });
    expect(t.mail.alerts).toHaveLength(mails);
  });

  it("HC-TR-318 every fired rule is looked at: an exit still running is not unfinished, one that never reported is after the grace, a later clean exit hides nothing, a rule on one leg counts while that leg is open", async () => {
    const { who, trade, rule } = await broken("Which rules count");
    const account = { userId: who.id, accountId: who.accountId };
    const legs = await t.db.select().from(strategyLegs).where(and(eq(strategyLegs.strategyId, trade.id), eq(strategyLegs.status, "open")));
    const fired = (id: string, when: number, over: Partial<typeof strategyRules.$inferInsert>) =>
      t.db.insert(strategyRules).values({ id: `${id}_${trade.id}`, strategyId: trade.id, kind: "stop", trigger: "money", value: "25", thresholdUsd: "1", scope: "strategy", channels: ["push"], state: "fired", firedAt: new Date(when), outcome: "closed", createdAt: new Date(W), updatedAt: new Date(W), ...over });
    // a later rule of the trade that closed cleanly hides nothing: the partial one still left legs open
    await fired("later_clean", FIRED + MIN, {});
    expect((await unfinishedExits(t.db, at(0))).map((f) => [f.strategy.id, f.firedAt, f.note])).toEqual([[trade.id, new Date(FIRED), rule.note]]);
    expect(await hasUnfinishedExit(t.db, at(0), account)).toBe(true);
    expect(await hasUnfinishedExit(t.db, at(0), { userId: who.id, accountId: "another-account" })).toBe(false);
    // the rule is claimed and its exit has not written how it ended: still running inside the grace, unfinished after it
    await t.db.update(strategyRules).set({ outcome: null }).where(eq(strategyRules.id, rule.id));
    expect(await unfinishedExits(t.db, at(EXIT_GRACE_MS - 1))).toEqual([]);
    expect((await unfinishedExits(t.db, at(EXIT_GRACE_MS))).map((f) => [f.strategy.id, f.note, f.whole])).toEqual([[trade.id, EXIT_NEVER_REPORTED, true]]);
    // the entry and the resume do not wait for the grace: nothing goes on top of an exit that has not said how it ended
    expect(await hasUnfinishedExit(t.db, at(0), account)).toBe(true);
    // a rule on one leg that ended partial counts while that leg is open, and no longer once it is closed
    await t.db.update(strategyRules).set({ outcome: "closed" }).where(eq(strategyRules.id, rule.id));
    expect(await unfinishedExits(t.db, at(EXIT_GRACE_MS))).toEqual([]);
    await fired("leg_partial", FIRED - MIN, { kind: "leg_stop", trigger: "multiple", scope: "leg", legId: legs[0]!.id, outcome: "partial", note: "the leg stop did not fill" });
    // (only that leg is what the exit left: the other open leg is held on purpose)
    expect((await unfinishedExits(t.db, at(0))).map((f) => [f.firedAt, f.note, f.open, f.whole])).toEqual([[new Date(FIRED - MIN), "the leg stop did not fill", [legs[0]!.symbol], false]]);
    // two unfinished rules of one trade: the earliest fire counts for the grace, and both notes are told
    await t.db.update(strategyRules).set({ outcome: "partial" }).where(eq(strategyRules.id, rule.id));
    await fired("no_note", FIRED - 2 * MIN, { outcome: "partial", note: null });
    const [both] = await unfinishedExits(t.db, at(0));
    expect([both!.firedAt, both!.note.split("\n").sort(), [...both!.open].sort(), both!.whole]).toEqual([new Date(FIRED - 2 * MIN), [rule.note!, "the leg stop did not fill"].sort(), legs.map((l) => l.symbol).sort(), true]);
    await t.db.update(strategyRules).set({ outcome: "closed" }).where(and(eq(strategyRules.strategyId, trade.id), eq(strategyRules.scope, "strategy")));
    await t.db.update(strategyLegs).set({ status: "squared_off" }).where(eq(strategyLegs.id, legs[0]!.id));
    expect(await unfinishedExits(t.db, at(0))).toEqual([]);
    // a partial rule on the whole trade with nothing left open is not unfinished either
    await t.db.update(strategyRules).set({ outcome: "partial" }).where(eq(strategyRules.id, rule.id));
    expect((await unfinishedExits(t.db, at(0))).length).toBe(1);
    await t.db.update(strategyLegs).set({ status: "squared_off" }).where(eq(strategyLegs.strategyId, trade.id));
    expect(await unfinishedExits(t.db, at(0))).toEqual([]);
  });

  it("HC-TR-318 an exit the server never finished is marked after the grace; a mark on a trade no longer unfinished is taken off while it is live", async () => {
    const { trade, rule } = await broken("Never reported");
    await t.db.update(strategyRules).set({ outcome: null, note: null }).where(eq(strategyRules.id, rule.id));
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS))).toMatchObject({ marked: 1, reminded: 1 });
    expect(t.mail.alerts[0]!.text).toContain(EXIT_NEVER_REPORTED);
    // a sync closed what the exit had sent after all: the rule reads closed, and the mark goes
    await t.db.update(strategyRules).set({ outcome: "closed" }).where(eq(strategyRules.id, rule.id));
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + MIN))).toMatchObject({ cleared: 1, marked: 0, reminded: 0 });
    expect(await tradeOf(trade.id)).toMatchObject({ status: "live", exitIncompleteAt: null, exitRemindedAt: null });
  });

  it("HC-TR-318 a live exit that closes every option raises nothing", async () => {
    const { who, s } = await ready("Clean exit");
    await pass(true);
    const trade = (await tradesOf(who, s))[0]!;
    const legs = await t.db.select().from(strategyLegs).where(eq(strategyLegs.strategyId, trade.id));
    const marksNow = Object.fromEntries(legs.map((l) => [l.symbol, Number(l.entryPrice) * (l.side === "sell" ? 0.1 : 1)]));
    for (const l of legs) t.trading.fillAt(productId(l.kind as "call" | "put", Number(l.strike)), String(marksNow[l.symbol]));
    await evaluateRules(t.deps, { tick: () => Promise.resolve({ marks: new Map(Object.entries(marksNow)), spot: SPOT }) }, () => FIRED, { attempts: 3, backoffMs: 0 });
    expect(await tradeOf(trade.id)).toMatchObject({ status: "archived" });
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS))).toEqual({ marked: 0, paused: 0, reminded: 0, cleared: 0, failed: 0 });
    expect(t.mail.alerts).toEqual([]);
  });
});

describe("HC-TR-319 the mandate of a trade whose exit did not finish", () => {
  it("HC-TR-319 is paused once with the reason and a line in the log, cannot be resumed while the trade is open, and can once it is closed", async () => {
    const { who, s, mandateId, trade, open } = await broken("Paused mandate");
    expect(await mandateOf(mandateId)).toMatchObject({ state: "active" });
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS))).toMatchObject({ marked: 1, paused: 1 });
    const m = await mandateOf(mandateId);
    expect(m).toMatchObject({ state: "paused", pausedAt: at(EXIT_GRACE_MS) });
    expect(m.pauseReason!.startsWith(`${MANDATE_EXIT_INCOMPLETE}: an exit of "${trade.name}" did not finish and 2 options it was to close are still open (`)).toBe(true);
    for (const sym of open) expect(m.pauseReason).toContain(sym);
    expect(m.pauseReason).toContain("No order was sent to close them. Close them on the Desk, then resume this mandate here: it does not resume by itself");
    const line = (await linesOf(who, s)).at(-1)!;
    expect([line.kind, line.reason.startsWith(`Live: ${MANDATE_EXIT_INCOMPLETE}`), line.strategyId, line.detail]).toEqual(["noted", true, trade.id, { mode: "live", mandateId }]);
    const audited = await t.db.select({ after: auditLog.after }).from(auditLog).where(and(eq(auditLog.target, `strategy:${trade.id}`), eq(auditLog.action, "autopilot.live_exit_incomplete")));
    expect(audited.map((a) => a.after)).toEqual([expect.objectContaining({ mandateIds: [mandateId], mandatePaused: true })]);
    // paused once: later passes write no second line
    const lines = (await linesOf(who, s)).length;
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + MIN))).toMatchObject({ paused: 0 });
    expect(await linesOf(who, s)).toHaveLength(lines);
    // it cannot be resumed over the open trade
    expect(await stepMandate(t.db, who.id, mandateId, "resume", at(EXIT_GRACE_MS + 2 * MIN), audit)).toEqual({ ok: false, why: MANDATE_REFUSALS.incompleteExit });
    // closed by hand: the way is free
    resetVenue();
    expect((await t.request(`/v1/strategies/${trade.id}/close`, { cookie: who.cookie, method: "POST", json: { exits: {} } })).status).toBe(200);
    expect(await stepMandate(t.db, who.id, mandateId, "resume", at(EXIT_GRACE_MS + 3 * MIN), audit)).toMatchObject({ ok: true, mandate: { state: "active" } });
  });

  it("HC-TR-319 an active mandate enters nothing live on top of such a trade, also inside the grace, and says why", async () => {
    const { who, mandateId } = await broken("Gate");
    const placed = t.trading.placed.length;
    resetVenue();
    // (switching a second strategy on drops the first from the trader's list; the mandate is pointed at it, as a signing would not allow)
    const other = await strategy(who, "Gate second");
    await t.db.update(autopilotMandates).set({ strategyId: other.id }).where(eq(autopilotMandates.id, mandateId));
    await pass(true, W + 12 * MIN);
    expect(await tradesOf(who, other)).toEqual([]);
    expect((await linesOf(who, other)).at(-1)!.reason).toBe("Live: an exit of a live trade on this exchange account did not finish: close that trade first");
    expect(t.trading.placed).toHaveLength(placed);
  });

  it("HC-TR-319 a mandate ended and signed again does not get around it: every active mandate of the trader on that exchange account is paused, and one made active again is paused on the next pass", async () => {
    const { who, mandateId, trade } = await broken("Signed again");
    // the trader ends the mandate and holds a new one for another strategy on the same account
    await t.db.update(autopilotMandates).set({ state: "ended" }).where(eq(autopilotMandates.id, mandateId));
    const other = await strategy(who, "Signed again second");
    const second = await mandate(who, other);
    const elsewhere = await ready("Somebody else");
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS))).toMatchObject({ marked: 1, paused: 1 });
    expect(await mandateOf(mandateId)).toMatchObject({ state: "ended" });
    expect(await mandateOf(second)).toMatchObject({ state: "paused" });
    expect((await mandateOf(second)).pauseReason).toContain(`an exit of "${trade.name}" did not finish`);
    expect(await mandateOf(elsewhere.mandateId)).toMatchObject({ state: "active" }); // another trader, another account
    expect(await stepMandate(t.db, who.id, second, "resume", at(EXIT_GRACE_MS + MIN), audit)).toEqual({ ok: false, why: MANDATE_REFUSALS.incompleteExit });
    // made active past the refusal (as no route allows): the next pass pauses it again
    await t.db.update(autopilotMandates).set({ state: "active" }).where(eq(autopilotMandates.id, second));
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + 2 * MIN))).toMatchObject({ marked: 0, paused: 1 });
    expect(await mandateOf(second)).toMatchObject({ state: "paused" });
  });

  it("HC-TR-319 HC-TR-320 a database that refuses a write fails that step alone: nothing is lost, and the next pass does it; a trade made by hand has no mandate to pause", async () => {
    const { mandateId, trade, rule } = await broken("Writes refused");
    const without = (method: "insert" | "update") =>
      new Proxy(t.db, {
        get: (o, k) => {
          if (k === method)
            return () => {
              throw new Error("database down");
            };
          const v: unknown = Reflect.get(o, k);
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(o) : v;
        },
      });
    // no update: the trade is not marked, and is on the next pass
    expect(await sweepUnfinishedExits({ ...t.deps, db: without("update") }, at(EXIT_GRACE_MS))).toEqual({ marked: 0, paused: 0, reminded: 0, cleared: 0, failed: 1 });
    expect((await tradeOf(trade.id)).exitIncompleteAt).toBeNull();
    // no insert: the audit line and the log line are lost, the mark, the pause and the reminder are not
    expect(await sweepUnfinishedExits({ ...t.deps, db: without("insert") }, at(EXIT_GRACE_MS))).toEqual({ marked: 1, paused: 1, reminded: 1, cleared: 0, failed: 2 });
    expect((await tradeOf(trade.id)).exitIncompleteAt).toEqual(at(EXIT_GRACE_MS));
    expect(await mandateOf(mandateId)).toMatchObject({ state: "paused" });
    expect(t.mail.alerts).toHaveLength(1);
    // no update when the second reminder is due: it is not sent, and is on the next pass
    await t.db.update(autopilotMandates).set({ state: "active" }).where(eq(autopilotMandates.id, mandateId));
    expect(await sweepUnfinishedExits({ ...t.deps, db: without("update") }, at(EXIT_GRACE_MS + EXIT_SECOND_REMINDER_MS))).toEqual({ marked: 0, paused: 0, reminded: 0, cleared: 0, failed: 2 });
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + EXIT_SECOND_REMINDER_MS))).toEqual({ marked: 0, paused: 1, reminded: 1, cleared: 0, failed: 0 });
    expect(t.mail.alerts).toHaveLength(2);
    // no update when the mark is to be taken off: it stays, and goes on the next pass
    await t.db.update(strategyRules).set({ outcome: "closed" }).where(eq(strategyRules.id, rule.id));
    expect(await sweepUnfinishedExits({ ...t.deps, db: without("update") }, at(EXIT_GRACE_MS + EXIT_SECOND_REMINDER_MS + MIN))).toEqual({ marked: 0, paused: 0, reminded: 0, cleared: 0, failed: 1 });
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + EXIT_SECOND_REMINDER_MS + MIN))).toMatchObject({ cleared: 1, failed: 0 });

    const hand = await broken("By hand");
    await t.db.update(strategies).set({ autopilotMandateId: null, autopilotPlaybookId: null }).where(eq(strategies.id, hand.trade.id));
    const mails = t.mail.alerts.length;
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + 2 * MIN))).toMatchObject({ marked: 1, paused: 0, reminded: 1 });
    expect(await mandateOf(hand.mandateId)).toMatchObject({ state: "active" });
    expect(t.mail.alerts).toHaveLength(mails + 1);
    expect(t.mail.alerts.at(-1)!.text).not.toContain("mandate");
  });

  it("HC-TR-319 a mandate is paused for a trade that carries no strategy id of Autopilot, without a line in the log", async () => {
    const { who, s, mandateId, trade } = await broken("No playbook id");
    await t.db.update(strategies).set({ autopilotPlaybookId: null }).where(eq(strategies.id, trade.id));
    const lines = (await linesOf(who, s)).length;
    // (the account is told from the trade; a second mandate of the trader there is paused with it)
    const second = await mandate(who, await strategy(who, "No playbook id second"));
    expect(await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS))).toMatchObject({ paused: 2 });
    expect([(await mandateOf(mandateId)).state, (await mandateOf(second)).state]).toEqual(["paused", "paused"]);
    expect(await linesOf(who, s)).toHaveLength(lines);
  });
});

describe("HC-TR-320 the trader is reminded until the trade is closed", () => {
  it("HC-TR-320 when the next reminder is due: at the mark, 13 minutes after it, then every hour", () => {
    const marked = new Date(FIRED + EXIT_GRACE_MS);
    expect(nextReminderAt(marked, null)).toEqual(marked);
    expect(nextReminderAt(marked, marked)).toEqual(new Date(marked.getTime() + EXIT_SECOND_REMINDER_MS));
    const second = new Date(marked.getTime() + EXIT_SECOND_REMINDER_MS + 20_000);
    expect(nextReminderAt(marked, second)).toEqual(new Date(second.getTime() + EXIT_REMINDER_EVERY_MS));
  });

  it("HC-TR-320 by email whatever channels the rule had, by Telegram too when linked: at the mark, about 15 minutes after the fire, then hourly, and not after the trade closes", async () => {
    const { who, trade, rule, open } = await broken("Reminded");
    expect(rule.channels).toEqual(["push", "telegram"]); // the rules Autopilot arms name no email
    const [u] = await t.db.select({ email: users.email }).from(users).where(eq(users.id, who.id));
    const sweep = (afterMarkMs: number) => sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + afterMarkMs));
    expect(await sweep(0)).toMatchObject({ marked: 1, reminded: 1 });
    expect(t.mail.alerts).toHaveLength(1);
    const first = t.mail.alerts[0]!;
    expect([first.email, first.subject]).toEqual([u!.email, `HapieCoin · Exit incomplete · ${trade.name}`]);
    for (const sym of open) expect(first.text).toContain(sym);
    expect(first.text).toContain("2 options it was to close are still open: ");
    expect(first.text).toContain(rule.note!);
    expect(first.text).toContain("HapieCoin has sent no order to close what is left and will not. On the Live tab of the Desk, open the trade: if it shows an order still with the exchange, press Sync first. Then press Square off all, which buys the sold options back first and then sells the bought ones.");
    expect(first.text).toContain("Autopilot enters nothing live on this exchange account while this is open. A mandate paused for it does not resume by itself: resume it on the Autopilot screen afterwards.");
    expect(first.text).toContain("You will be reminded until the trade is closed.");
    expect(first.text.endsWith(`${t.deps.config.webUrl}/desk`)).toBe(true);
    expect(t.telegram.sent).toEqual([]); // not linked
    // nothing between the reminders
    expect(await sweep(5 * MIN)).toMatchObject({ reminded: 0 });
    expect(await sweep(EXIT_SECOND_REMINDER_MS - 1)).toMatchObject({ reminded: 0 });
    // Telegram linked meanwhile: the second reminder goes there too
    await t.db.update(users).set({ telegramChatId: "chat-reminded" }).where(eq(users.id, who.id));
    expect(await sweep(EXIT_SECOND_REMINDER_MS)).toMatchObject({ reminded: 1 });
    expect(t.mail.alerts).toHaveLength(2);
    expect(t.telegram.sent.map((m) => [m.chatId, m.text.startsWith(`HapieCoin · Exit incomplete · ${trade.name}\n`)])).toEqual([["chat-reminded", true]]);
    // then hourly, counted from the reminder before
    expect(await sweep(EXIT_SECOND_REMINDER_MS + EXIT_REMINDER_EVERY_MS - 1)).toMatchObject({ reminded: 0 });
    expect(await sweep(EXIT_SECOND_REMINDER_MS + EXIT_REMINDER_EVERY_MS)).toMatchObject({ reminded: 1 });
    expect(await sweep(EXIT_SECOND_REMINDER_MS + 2 * EXIT_REMINDER_EVERY_MS)).toMatchObject({ reminded: 1 });
    expect(t.mail.alerts).toHaveLength(4);
    // a mail service that is down and a chat that blocked the bot stop nothing: the reminder counts as sent and the next one comes
    t.telegram.blocked.add("chat-reminded");
    const noMail = { ...t.deps, mailer: { sendAlert: () => Promise.reject(new Error("mail service down")) } as unknown as typeof t.deps.mailer };
    expect(await sweepUnfinishedExits(noMail, at(EXIT_GRACE_MS + EXIT_SECOND_REMINDER_MS + 3 * EXIT_REMINDER_EVERY_MS))).toMatchObject({ reminded: 1, failed: 0 });
    expect(t.mail.alerts).toHaveLength(4);
    t.telegram.blocked.clear();
    expect(await sweep(EXIT_SECOND_REMINDER_MS + 4 * EXIT_REMINDER_EVERY_MS)).toMatchObject({ reminded: 1 });
    expect(t.mail.alerts).toHaveLength(5);
    // two passes at the same moment send one reminder: the second finds the time already taken
    const before = await tradeOf(trade.id);
    const both = await Promise.all([sweep(EXIT_SECOND_REMINDER_MS + 5 * EXIT_REMINDER_EVERY_MS), sweep(EXIT_SECOND_REMINDER_MS + 5 * EXIT_REMINDER_EVERY_MS)]);
    expect(both.reduce((sum, r) => sum + r.reminded, 0)).toBe(1);
    expect((await tradeOf(trade.id)).exitRemindedAt!.getTime()).toBeGreaterThan(before.exitRemindedAt!.getTime());
    // closed: no more
    resetVenue();
    expect((await t.request(`/v1/strategies/${trade.id}/close`, { cookie: who.cookie, method: "POST", json: { exits: {} } })).status).toBe(200);
    const mails = t.mail.alerts.length;
    expect(await sweep(EXIT_SECOND_REMINDER_MS + 9 * EXIT_REMINDER_EVERY_MS)).toMatchObject({ reminded: 0 });
    expect(t.mail.alerts).toHaveLength(mails);
  });

  it("HC-TR-318 HC-TR-320 two passes at the same moment mark the trade once and remind once", async () => {
    const { trade } = await broken("Twice at once");
    const both = await Promise.all([sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS)), sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS))]);
    expect([both[0].marked + both[1].marked, both[0].reminded + both[1].reminded, both[0].failed + both[1].failed]).toEqual([1, 1, 0]);
    expect(t.mail.alerts).toHaveLength(1);
    expect((await t.db.select().from(auditLog).where(and(eq(auditLog.target, `strategy:${trade.id}`), eq(auditLog.action, "strategy.exit_incomplete")))).length).toBe(1);
  });

  it("HC-TR-320 an exit on one option alone names that option only, and does not tell the trader to close the rest", async () => {
    const { trade, rule, open } = await broken("One leg rule");
    const [soldCall] = await t.db.select().from(strategyLegs).where(and(eq(strategyLegs.strategyId, trade.id), eq(strategyLegs.symbol, open[0]!)));
    await t.db.update(strategyRules).set({ outcome: "closed" }).where(eq(strategyRules.id, rule.id));
    await t.db.insert(strategyRules).values({ id: `leg_rule_${trade.id}`, strategyId: trade.id, kind: "leg_stop", trigger: "multiple", value: "2", thresholdUsd: "1", scope: "leg", legId: soldCall!.id, channels: ["push"], state: "fired", firedAt: new Date(FIRED), outcome: "partial", note: "Leg stop fired: 0 legs exited, 1 still open", createdAt: new Date(W), updatedAt: new Date(W) });
    await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS));
    const text = t.mail.alerts[0]!.text;
    expect(text).toContain(`1 option it was to close is still open: ${open[0]}.`);
    expect(text).not.toContain(open[1]);
    expect(text).toContain("Then close that option from the trade's Details. The exit was on that option alone: the other options of the trade are not part of it.");
    expect(text).not.toContain("Square off all");
    expect(text).toContain("You will be reminded until that option is closed.");
    // two such rules: said in the plural
    const [boughtCall] = await t.db.select().from(strategyLegs).where(and(eq(strategyLegs.strategyId, trade.id), eq(strategyLegs.symbol, open[1]!)));
    await t.db.insert(strategyRules).values({ id: `leg_rule_2_${trade.id}`, strategyId: trade.id, kind: "leg_stop", trigger: "multiple", value: "2", thresholdUsd: "1", scope: "leg", legId: boughtCall!.id, channels: ["push"], state: "fired", firedAt: new Date(FIRED), outcome: "partial", note: null, createdAt: new Date(W), updatedAt: new Date(W) });
    await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS + EXIT_SECOND_REMINDER_MS));
    expect(t.mail.alerts[1]!.text).toContain("Then close those options from the trade's Details. The exit was on those options alone");
    expect(t.mail.alerts[1]!.text).toContain("You will be reminded until those options are closed.");
  });

  it("HC-TR-320 one option left open is said in the singular", async () => {
    const { trade, open } = await broken("One left");
    await t.db.update(strategyLegs).set({ status: "squared_off" }).where(and(eq(strategyLegs.strategyId, trade.id), eq(strategyLegs.symbol, open[1]!)));
    await sweepUnfinishedExits(t.deps, at(EXIT_GRACE_MS));
    expect(t.mail.alerts[0]!.text).toContain(`1 option it was to close is still open: ${open[0]}.`);
    expect((await mandateOf(trade.autopilotMandateId!)).pauseReason).toContain(`1 option it was to close is still open (${open[0]}). No order was sent to close it. Close it on the Desk, then resume`);
  });

  it("HC-TR-320 the periodic pass runs on its interval, skips a tick while one is running, survives a pass that fails, and stops", async () => {
    const { trade } = await broken("Periodic");
    await t.db.update(strategyRules).set({ firedAt: new Date(Date.now() - EXIT_GRACE_MS - MIN) }).where(eq(strategyRules.strategyId, trade.id));
    // a slow mail service keeps the first pass running while the timer ticks on: those ticks are skipped
    const slow = {
      sendAlert: async (mail: (typeof t.mail.alerts)[number]) => {
        await new Promise((r) => setTimeout(r, 150));
        t.mail.alerts.push(mail);
      },
    } as unknown as typeof t.deps.mailer;
    const stop = startExitAttention({ ...t.deps, mailer: slow }, 1);
    for (let i = 0; i < 100 && t.mail.alerts.length === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 100)); // more ticks, each a pass of its own now that none is running
    stop();
    await new Promise((r) => setTimeout(r, 300)); // a pass that was running when the timer stopped
    expect((await tradeOf(trade.id)).exitIncompleteAt).not.toBeNull();
    expect(t.mail.alerts).toHaveLength(1); // many ticks, one reminder
    // a database that cannot be read: the pass fails, is logged, and the timer goes on
    let reads = 0;
    const down = new Proxy(t.db, {
      get: (o, k) => {
        if (k === "select")
          return () => {
            reads += 1;
            throw new Error("database down");
          };
        return Reflect.get(o, k) as unknown;
      },
    });
    const stopDown = startExitAttention({ ...t.deps, db: down }, 5);
    await new Promise((r) => setTimeout(r, 80));
    stopDown();
    expect(reads).toBeGreaterThan(1);
    const after = reads;
    await new Promise((r) => setTimeout(r, 40));
    expect(reads).toBe(after);
  });
});
