// HC-TR-353 (ADR-176, GAPS #209): an order whose answer was lost is looked up among the exchange's open orders and then
// its closed ones before it is called failed. Found is booked; absent is failed, once the send is old enough for "not
// listed" to be believed; an exchange that cannot be read leaves the order pending, so Retry sends nothing.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Strategy } from "@hapiecoin/schema";
import { eq } from "drizzle-orm";
import { strategyOrders } from "../db/schema.js";
import { SEED } from "../db/seed.js";
import { reconcilePending } from "../live-reconcile.js";
import { createTestApp, type TestApp } from "../test-support/harness.js";
import { LOST_AND_ABSENT, LOST_ANSWER_LOOKBACK_MS } from "./live-exec.js";

const CREDS = { apiKey: "lost-key", apiSecret: "lost-secret" };
const CALL = { kind: "call", side: "buy", strike: "80000", expiry: "2026-09-25", symbol: "C-BTC-80000-250926", lots: 10, price: "1200" };

let t: TestApp;
let alice: string;
beforeAll(async () => {
  t = await createTestApp();
  alice = (await t.signUp("alice-lost@hapiecoin.test")).cookie;
  t.delta.accept(CREDS.apiKey);
  await t.request("/v1/credentials", { cookie: alice, json: { brokerId: SEED.brokerId, ...CREDS } });
});
afterAll(() => t.close());
beforeEach(() => {
  t.trading.product(CALL.symbol, 101, "0.001").markAt(CALL.symbol, "1200").fillAt(101, "1201").succeed(101);
  t.trading.ordersDown = false;
  t.config.trading.lostAnswerGraceMs = 0;
  vi.restoreAllMocks();
  t.trading.setBalances([{ asset: "USD", balance: "5000", availableBalance: "4000" }]);
});

/** The order routes share a per-minute budget, so each call starts a fresh window. */
async function call(path: string, opts: { json?: unknown; method?: string } = {}): Promise<Response> {
  t.now.value += 61_000;
  return t.request(path, { cookie: alice, ...opts });
}
const strategy = async (res: Response): Promise<Strategy> => {
  expect(res.status).toBe(200);
  return (await res.json()) as Strategy;
};
const draft = async () => (await (await call("/v1/strategies", { json: { name: "Lost", asset: "BTC", legs: [CALL] } })).json()) as Strategy;
const place = (id: string, key: string) => call(`/v1/strategies/${id}/live/place`, { json: { confirm: "LIVE", brokerId: SEED.brokerId, idempotencyKey: key } });
const sync = (id: string) => call(`/v1/strategies/${id}/live/sync`, { method: "POST" });
const retry = (id: string) => call(`/v1/strategies/${id}/live/retry`, { json: { confirm: "LIVE" } });

/** A live strategy whose one entry order was sent and never answered. */
async function lostEntry(key: string): Promise<{ id: string; clientOrderId: string }> {
  const s = await draft();
  t.trading.failWith(101, "unknown", { once: true });
  const live = await strategy(await place(s.id, key));
  expect(live.orders).toHaveLength(1);
  expect(live.orders[0]).toMatchObject({ state: "pending", venueOrderId: null, error: "timed out" });
  return { id: s.id, clientOrderId: live.orders[0]!.clientOrderId };
}
/** Move the order's last send (and its first) back in time, as if it had been sent `ms` ago. */
async function sentAgo(clientOrderId: string, ms: number): Promise<void> {
  const at = new Date(Date.now() - ms);
  await t.db.update(strategyOrders).set({ createdAt: at, updatedAt: at }).where(eq(strategyOrders.clientOrderId, clientOrderId));
}
/** The exchange had taken the order after all: it holds it, filled, under the same client order id. */
async function exchangeHolds(clientOrderId: string, side: "buy" | "sell" = "buy", size = 10): Promise<number> {
  const held = await t.trading.placeOrder(CREDS, { productId: 101, size, side, clientOrderId });
  if (!held.ok || held.order.state !== "closed") throw new Error("the fake did not fill the order");
  return held.order.id;
}

describe("HC-TR-353 an order whose answer was lost is looked up before it is called failed (ADR-176)", () => {
  it("HC-TR-353 a market order filled while its answer was lost is found among the closed orders and booked at its fill; Retry then sends nothing", async () => {
    const lost = await lostEntry("key-lost-found-01");
    const venueId = await exchangeHolds(lost.clientOrderId);
    const find = vi.spyOn(t.trading, "findOrder");
    const synced = await strategy(await sync(lost.id));
    expect(synced.orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", venueOrderId: String(venueId), error: null });
    expect(synced.legs[0]).toMatchObject({ status: "open", entryPrice: "1201" });
    // the closed orders are read from 10 minutes before the row was first written
    const [row] = await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
    expect(find.mock.calls.map((c) => c[1])).toEqual([{ productId: 101, clientOrderId: lost.clientOrderId, since: row!.createdAt.getTime() - LOST_ANSWER_LOOKBACK_MS }]);
    expect(LOST_ANSWER_LOOKBACK_MS).toBe(600_000);
    const sent = t.trading.placed.length;
    const retried = await strategy(await retry(lost.id));
    expect(t.trading.placed).toHaveLength(sent);
    expect(retried.orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", attempts: 1 });
  });

  it("HC-TR-353 an exit whose answer was lost is found closed and its leg is booked", async () => {
    const s = await draft();
    const live = await strategy(await place(s.id, "key-lost-exit-001"));
    expect(live.legs[0]).toMatchObject({ status: "open", entryPrice: "1201" });
    t.trading.failWith(101, "unknown", { once: true });
    expect((await call(`/v1/strategies/${s.id}/legs/${live.legs[0]!.id}/close`, { json: { exitPrice: "1" } })).status).toBe(502);
    const waiting = await strategy(await call(`/v1/strategies/${s.id}`));
    const exit = waiting.orders.find((o) => o.purpose === "exit")!;
    expect(exit).toMatchObject({ state: "pending", venueOrderId: null, side: "sell" });
    expect(waiting.legs[0]!.status).toBe("open");
    t.trading.fillAt(101, "1250");
    const venueId = await exchangeHolds(exit.clientOrderId, "sell", exit.size);
    const synced = await strategy(await sync(s.id));
    expect(synced.orders.find((o) => o.id === exit.id)).toMatchObject({ state: "closed", fillPrice: "1250", venueOrderId: String(venueId), error: null });
    expect(synced.legs[0]).toMatchObject({ status: "squared_off", exitPrice: "1250" });
  });

  it("HC-TR-353 an order the exchange does not hold, in open orders or in history, is marked failed with a message that says so, and Retry sends it again under the same client order id", async () => {
    const lost = await lostEntry("key-lost-absent-1");
    const synced = await strategy(await sync(lost.id));
    expect(synced.orders[0]).toMatchObject({ state: "failed", venueOrderId: null, error: "the answer was lost and the exchange lists no such order" });
    expect(LOST_AND_ABSENT).toBe("the answer was lost and the exchange lists no such order");
    expect(synced.legs[0]!.entryPrice).toBeNull();
    const retried = await strategy(await retry(lost.id));
    expect(t.trading.placed.at(-1)!.input.clientOrderId).toBe(lost.clientOrderId);
    expect(retried.orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", attempts: 2 });
  });

  it("HC-TR-353 the closed orders are read from before the first send, so a Retry whose answer was lost too is covered", async () => {
    const lost = await lostEntry("key-lost-twice-01");
    expect((await strategy(await sync(lost.id))).orders[0]!.state).toBe("failed");
    await new Promise((r) => setTimeout(r, 20)); // the retry is written at a later instant than the first send
    t.trading.failWith(101, "unknown", { once: true });
    expect((await strategy(await retry(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null, attempts: 2 });
    const [row] = await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
    expect(row!.updatedAt.getTime()).toBeGreaterThan(row!.createdAt.getTime());
    const find = vi.spyOn(t.trading, "findOrder");
    expect((await strategy(await sync(lost.id))).orders[0]!.state).toBe("failed");
    expect(find.mock.calls.map((c) => c[1].since)).toEqual([row!.createdAt.getTime() - LOST_ANSWER_LOOKBACK_MS]);
  });

  it("HC-TR-353 when the exchange cannot be read the order stays pending, and Retry sends nothing; the next sync that can read it books the fill", async () => {
    const lost = await lostEntry("key-lost-down-001");
    const venueId = await exchangeHolds(lost.clientOrderId);
    t.trading.ordersDown = true;
    const before = await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
    const blind = await strategy(await sync(lost.id));
    expect(blind.orders[0]).toMatchObject({ state: "pending", venueOrderId: null, error: "timed out" });
    // the row is left exactly as it was
    expect(await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId))).toEqual(before);
    const sent = t.trading.placed.length;
    const retried = await strategy(await retry(lost.id));
    expect(t.trading.placed).toHaveLength(sent);
    expect(retried.orders[0]).toMatchObject({ state: "pending", attempts: 1 });
    t.trading.ordersDown = false;
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", venueOrderId: String(venueId) });
  });

  it("HC-TR-353 'not listed' is not believed at once: until the last send is old enough the order stays pending, then it is failed", async () => {
    t.config.trading.lostAnswerGraceMs = 600_000;
    const lost = await lostEntry("key-lost-grace-01");
    const before = await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
    // the exchange answers and lists nothing, but the order was sent a moment ago: it may still be on its way there
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null, error: "timed out" });
    expect(await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId))).toEqual(before);
    const sent = t.trading.placed.length;
    await strategy(await retry(lost.id));
    expect(t.trading.placed).toHaveLength(sent);
    // ten minutes and a second after the send, "not listed" is believed
    await sentAgo(lost.clientOrderId, 601_000);
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "failed", error: LOST_AND_ABSENT });
    // the wait runs from the LAST send: a Retry whose answer is lost too starts it again, however old the row is
    t.trading.failWith(101, "unknown", { once: true });
    expect((await strategy(await retry(lost.id))).orders[0]).toMatchObject({ state: "pending", attempts: 2 });
    const [row] = await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
    expect(Date.now() - row!.createdAt.getTime()).toBeGreaterThan(600_000);
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "pending", attempts: 2, error: "timed out" });
    // an order found is booked without any wait
    const held = await lostEntry("key-lost-grace-02");
    await exchangeHolds(held.clientOrderId);
    expect((await strategy(await sync(held.id))).orders[0]).toMatchObject({ state: "filled", fillPrice: "1201" });
    // with no wait the retried order is settled too, so nothing is left pending for the tests after this one
    t.config.trading.lostAnswerGraceMs = 0;
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "failed", attempts: 2 });
  });

  it("HC-TR-353 a cancelled limit sent again whose answer is lost: the old cancelled order under the same id is not believed at once, so Retry cannot send a third", async () => {
    // a limit rested and was cancelled on the exchange: the row is cancelled, with that order's id
    const lost = await lostEntry("key-lost-third-01");
    const first = await t.trading.placeOrder(CREDS, { productId: 101, size: 10, side: "buy", clientOrderId: lost.clientOrderId, orderType: "limit", limitPrice: "1000" });
    if (!first.ok) throw new Error("the fake refused");
    await t.trading.cancelOrder(CREDS, first.order.id, 101);
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "cancelled", venueOrderId: String(first.order.id) });
    // Retry sends it again and the answer is lost; the exchange's lists show only the old cancelled order so far
    t.config.trading.lostAnswerGraceMs = 600_000;
    t.trading.failWith(101, "unknown", { once: true });
    expect((await strategy(await retry(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null, attempts: 2 });
    const before = await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null, attempts: 2 });
    expect(await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lost.clientOrderId))).toEqual(before);
    const sent = t.trading.placed.length;
    await strategy(await retry(lost.id));
    expect(t.trading.placed).toHaveLength(sent);
    // the second order shows up filled: it is booked, whatever the wait
    const venueId = await exchangeHolds(lost.clientOrderId);
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", venueOrderId: String(venueId) });
  });

  it("HC-TR-353 an order found cancelled is booked as cancelled once the wait is over, by a write that leaves a row a Retry moved alone", async () => {
    t.config.trading.lostAnswerGraceMs = 600_000;
    const lost = await lostEntry("key-lost-cwait-01");
    const only = await t.trading.placeOrder(CREDS, { productId: 101, size: 10, side: "buy", clientOrderId: lost.clientOrderId, orderType: "limit", limitPrice: "1000" });
    if (!only.ok) throw new Error("the fake refused");
    await t.trading.cancelOrder(CREDS, only.order.id, 101);
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null });
    await sentAgo(lost.clientOrderId, 601_000);
    // a Retry moved the row while the exchange was being read: the cancel is not written over it
    const real = t.trading.findOrder.bind(t.trading);
    vi.spyOn(t.trading, "findOrder").mockImplementationOnce(async (creds, input) => {
      const answer = await real(creds, input);
      await t.db.update(strategyOrders).set({ attempts: 2 }).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
      return answer;
    });
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null, attempts: 2 });
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "cancelled", venueOrderId: String(only.order.id), error: "cancelled on the exchange", attempts: 2 });
  });

  it("HC-TR-353 the server's own wait is a minute unless it is set otherwise", async () => {
    const plain = await createTestApp({ TRADING_LOST_ANSWER_GRACE_MS: undefined as unknown as string });
    try {
      expect(plain.config.trading.lostAnswerGraceMs).toBe(60_000);
    } finally {
      await plain.close();
    }
    expect(t.config.trading.lostAnswerGraceMs).toBe(0); // the tests' own setting (the harness)
  });

  it("HC-TR-353 an order found cancelled is booked as cancelled; of two under one client order id, a cancelled limit and the same order sent again, the one that filled is booked", async () => {
    const lost = await lostEntry("key-lost-cancel-1");
    const resting = await t.trading.placeOrder(CREDS, { productId: 101, size: 10, side: "buy", clientOrderId: lost.clientOrderId, orderType: "limit", limitPrice: "1000" });
    if (!resting.ok || resting.order.state !== "open") throw new Error("the fake did not rest the limit");
    await t.trading.cancelOrder(CREDS, resting.order.id, 101);
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "cancelled", venueOrderId: String(resting.order.id), error: "cancelled on the exchange" });
    // Retry sends it again under the same client order id, and that answer is lost too: the exchange now holds two
    t.trading.failWith(101, "unknown", { once: true });
    expect((await strategy(await retry(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null, attempts: 2 });
    const venueId = await exchangeHolds(lost.clientOrderId);
    const synced = await strategy(await sync(lost.id));
    expect(synced.orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", venueOrderId: String(venueId) });
    expect(synced.legs[0]!.entryPrice).toBe("1201");
  });

  it("HC-TR-353 the background sync books a lost order the same way", async () => {
    const lost = await lostEntry("key-lost-recon-01");
    const venueId = await exchangeHolds(lost.clientOrderId);
    expect(await reconcilePending(t.deps)).toMatchObject({ strategies: 1, updated: 1, failed: 0 });
    const after = await strategy(await call(`/v1/strategies/${lost.id}`));
    expect(after.orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", venueOrderId: String(venueId) });
  });

  it("HC-TR-353 a row a Retry moved while the exchange was being read is not written over", async () => {
    const lost = await lostEntry("key-lost-stale-01");
    const real = t.trading.findOrder.bind(t.trading);
    vi.spyOn(t.trading, "findOrder").mockImplementationOnce(async (creds, input) => {
      const answer = await real(creds, input); // absent, as read
      // meanwhile a Retry sent the order again: the row is at its second attempt
      await t.db.update(strategyOrders).set({ attempts: 2 }).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
      return answer;
    });
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "pending", attempts: 2, error: "timed out" });
    // read again as it now is, the row is failed
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "failed", attempts: 2 });
  });

  it("HC-TR-353 a row stored without its product is looked up by symbol first: a product that cannot be read leaves the order pending, one that can lets it be found", async () => {
    const lost = await lostEntry("key-lost-noprod-1");
    const venueId = await exchangeHolds(lost.clientOrderId);
    await t.db.update(strategyOrders).set({ productId: 0 }).where(eq(strategyOrders.clientOrderId, lost.clientOrderId));
    t.trading.forget(CALL.symbol);
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "pending", venueOrderId: null });
    t.trading.product(CALL.symbol, 101, "0.001");
    expect((await strategy(await sync(lost.id))).orders[0]).toMatchObject({ state: "filled", fillPrice: "1201", venueOrderId: String(venueId) });
  });
});
