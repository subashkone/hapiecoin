// HC-TR-351 (ADR-174): what Delta Exchange India is sent, in what order, and what is stored, in one scripted live run,
// held against a saved recording. The run goes through the live routes with the production wiring of main.ts
// (`createVenueClients`, the real `DeltaTradingClientImpl`, the real key check) over a scripted transport: no network,
// no real key, no real order. Later work on the order path must leave the two saved files as they are.
//
// To record again after a change that is MEANT to alter what Delta is sent or what is stored (it needs its own ADR):
//   GOLDEN_RECORD=1 pnpm exec vitest run src/delta-wire.golden.test.ts
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Strategy } from "@hapiecoin/schema";
import { DEFAULT_VENUE } from "@hapiecoin/venues";
import { eq, inArray } from "drizzle-orm";
import { fillWatermarks, strategies, strategyAdjustments, strategyLegs, strategyOrders, venueFills } from "./db/schema.js";
import { SEED } from "./db/seed.js";
import { DeltaPrivateClientImpl } from "./delta/private-client.js";
import { LOST_ANSWER_LOOKBACK_MS } from "./routes/live-exec.js";
import { settleExpired } from "./settlement.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";
import { ScriptedDelta } from "./test-support/scripted-delta.js";
import { createVenueClients } from "./venues.js";

const KEY = "golden-key";
const SECRET = "golden-secret";
const CALL = { kind: "call", side: "buy", strike: "80000", expiry: "2026-09-25", symbol: "C-BTC-80000-250926", lots: 10, price: "1200" };
const PUT = { kind: "put", side: "sell", strike: "78000", expiry: "2026-09-25", symbol: "P-BTC-78000-250926", lots: 10, price: "900" };
const SOLD_CALL = { ...CALL, strike: "82000", symbol: "C-BTC-82000-250926", side: "sell", lots: 5, price: "700" };
const FAR_PUT = { ...PUT, strike: "76000", symbol: "P-BTC-76000-250926", side: "buy", lots: 5, price: "500.3" };
const FAR_CALL = { ...CALL, strike: "84000", symbol: "C-BTC-84000-250926", lots: 2, price: "300" };
/** Past the settlement instant of the fixtures (25 Sep 2026 12:00 UTC) and its grace. */
const AFTER_SETTLEMENT = Date.UTC(2026, 8, 25, 12) + 5 * 60_000;

let t: TestApp;
let venue: ScriptedDelta;
let cookie: string;
let userId: string;

beforeAll(async () => {
  t = await createTestApp();
  venue = new ScriptedDelta().key(KEY, SECRET);
  // the wiring of main.ts, with the scripted transport in the place of the network
  const clients = createVenueClients(t.config, { fetch: venue.transport });
  t.deps.trading = clients.tradingFor(DEFAULT_VENUE);
  t.deps.tradingFor = (v) => clients.tradingFor(v);
  t.deps.delta = new DeltaPrivateClientImpl({ baseUrl: t.config.deltaTradingRestUrl, nodeEnv: t.config.nodeEnv, fetch: venue.transport });
  cookie = (await t.signUp("golden-wire@hapiecoin.test")).cookie;
  userId = ((await (await t.request("/v1/me", { cookie })).json()) as { id: string }).id;
  venue.product(CALL.symbol, 101).ticker(CALL.symbol, "1200").fillAt(101, "1201");
  venue.product(PUT.symbol, 102).ticker(PUT.symbol, "900").fillAt(102, "899");
  venue.product(SOLD_CALL.symbol, 103).ticker(SOLD_CALL.symbol, "700").fillAt(103, "705");
  venue.product(FAR_PUT.symbol, 105, { tickSize: "0.5" }).ticker(FAR_PUT.symbol, "500").fillAt(105, "520");
  venue.product(FAR_CALL.symbol, 106).ticker(FAR_CALL.symbol, "300").fillAt(106, "301");
});
afterAll(() => t.close());

/** A request that must answer 200; the order routes share a 20 / min budget, so each call starts a fresh window. */
async function ok<T>(path: string, opts: { json?: unknown; method?: string } = {}): Promise<T> {
  t.now.value += 61_000;
  const res = await t.request(path, { cookie, ...opts });
  if (res.status !== 200 && res.status !== 201) throw new Error(`${opts.method ?? (opts.json === undefined ? "GET" : "POST")} ${path} answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}
const draft = (name: string, legs: unknown[]) => ok<Strategy>("/v1/strategies", { json: { name, asset: "BTC", legs } });
const place = (s: Strategy, key: string, expected: Record<string, string> = {}) => ok<Strategy>(`/v1/strategies/${s.id}/live/place`, { json: { confirm: "LIVE", brokerId: SEED.brokerId, idempotencyKey: key, expected } });
const sync = (s: Strategy) => ok<Strategy>(`/v1/strategies/${s.id}/live/sync`, { method: "POST" });
const orderOf = (s: Strategy, batch: string, symbol: string) => s.orders.find((o) => o.batchId === batch && o.symbol === symbol)!;

/**
 * The scripted run: the ways a trader's own live trade talks to the exchange that ADR-174 lists (what is left out is
 * GAPS #208). The exchange's price moves between an entry and its exit, so every close books a figure that is not zero.
 */
async function run(): Promise<{ lostMarketOrder: string }> {
  // 1. the key check when the exchange is connected
  await ok("/v1/credentials", { json: { brokerId: SEED.brokerId, apiKey: KEY, apiSecret: SECRET } });

  // 2. strategy A: preview, then an entry where the exchange refuses the sold put once
  const a = await draft("A", [CALL, PUT]);
  await ok(`/v1/strategies/${a.id}/live/preview`, { json: { brokerId: SEED.brokerId } });
  venue.refuseNext(102, "insufficient_margin");
  const entered = await place(a, "key-golden-entry-a", { [a.legs[0]!.id]: "1200", [a.legs[1]!.id]: "900" });
  expect(entered.orders.map((o) => o.state).sort()).toEqual(["failed", "filled"]);
  // 3. Retry sends the refused leg again under the same client order id
  const retried = await ok<Strategy>(`/v1/strategies/${a.id}/live/retry`, { json: { confirm: "LIVE" } });
  expect(retried.orders.map((o) => o.state)).toEqual(["filled", "filled"]);

  // 4. an adjustment: trim the call (a reduce-only exit), add a limit that rests and a limit that crosses
  const call = retried.legs.find((l) => l.symbol === CALL.symbol)!;
  venue.fillAt(101, "1215");
  const adjusted = await ok<Strategy>(`/v1/strategies/${a.id}/adjust`, { json: { confirm: "LIVE", adds: [SOLD_CALL, FAR_PUT], changes: [{ legId: call.id, lotsAfter: 6, price: "0" }], expected: { [SOLD_CALL.symbol]: "700", [FAR_PUT.symbol]: "500.3" }, orderType: "limit", idempotencyKey: "key-golden-adjust-a" } });
  const resting = orderOf(adjusted, "key-golden-adjust-a", FAR_PUT.symbol);
  expect(resting).toMatchObject({ state: "pending", orderType: "limit", limitPrice: "500.0" });
  // 5. sync reads the resting order; 6. re-price moves it in place; 7. cancel pulls it; 8. Retry sends the same limit again and it fills
  await sync(a);
  const repriced = await ok<Strategy>(`/v1/strategies/${a.id}/live/orders/${resting.id}/reprice`, { json: { limitPrice: "505.2", confirm: "LIVE" } });
  expect(repriced.orders.find((o) => o.id === resting.id)).toMatchObject({ state: "pending", limitPrice: "505.0" });
  const cancelled = await ok<Strategy>(`/v1/strategies/${a.id}/live/orders/${resting.id}/cancel`, { method: "POST" });
  expect(cancelled.orders.find((o) => o.id === resting.id)!.state).toBe("cancelled");
  venue.fillAt(105, "499");
  const resent = await ok<Strategy>(`/v1/strategies/${a.id}/live/retry`, { json: { confirm: "LIVE" } });
  expect(resent.orders.find((o) => o.id === resting.id)).toMatchObject({ state: "filled", fillPrice: "499", attempts: 2 });

  // 9. a limit whose answer is lost: it rests on the exchange, is found there by its client order id, then read by its id once it fills
  venue.dropNextAnswer(106);
  const lost = await ok<Strategy>(`/v1/strategies/${a.id}/adjust`, { json: { confirm: "LIVE", adds: [FAR_CALL], expected: { [FAR_CALL.symbol]: "300" }, orderType: "limit", idempotencyKey: "key-golden-lost-a" } });
  const unknown = orderOf(lost, "key-golden-lost-a", FAR_CALL.symbol);
  expect(unknown).toMatchObject({ state: "pending", orderType: "limit", venueOrderId: null });
  const found = await sync(a);
  const atVenue = venue.byClientId(unknown.clientOrderId)!;
  expect(found.orders.find((o) => o.id === unknown.id)).toMatchObject({ state: "pending", venueOrderId: String(atVenue.id) });
  venue.complete(atVenue.id, "300");
  expect((await sync(a)).orders.find((o) => o.id === unknown.id)).toMatchObject({ state: "filled", fillPrice: "300" });

  // 10. part of a leg is squared off; 11. then the whole strategy
  const put = resent.legs.find((l) => l.symbol === PUT.symbol)!;
  venue.fillAt(102, "880");
  await ok(`/v1/strategies/${a.id}/legs/${put.id}/close`, { json: { exitPrice: "1", lots: 4 } });
  venue.fillAt(102, "870").fillAt(103, "690").fillAt(101, "1230").fillAt(105, "512").fillAt(106, "311");
  expect((await ok<Strategy>(`/v1/strategies/${a.id}/close`, { json: { exits: {} } })).status).toBe("archived");

  // 12. strategy B: the exchange's positions are read, then one is squared off from the positions list
  venue.fillAt(101, "1201");
  const b = await draft("B", [{ ...CALL, lots: 3 }]);
  await place(b, "key-golden-entry-b");
  venue.positions = [{ product_id: 101, product_symbol: CALL.symbol, size: 3, entry_price: "1201", realized_pnl: "0", margin: "12.5" }];
  await ok(`/v1/strategies/live/positions?brokerId=${SEED.brokerId}`);
  venue.fillAt(101, "1222");
  await ok("/v1/strategies/live/positions/exit", { json: { brokerId: SEED.brokerId, productIds: [101], idempotencyKey: "key-golden-posexit-b" } });
  venue.positions = [];

  // 13. strategy C: its put is past expiry and the exchange no longer holds it, so the settler books it (a read, no order)
  venue.fillAt(102, "899");
  const c = await draft("C", [{ ...PUT, lots: 2 }]);
  await place(c, "key-golden-entry-c");
  expect(await settleExpired(t.deps, { spotAt: () => Promise.resolve(77000) }, () => AFTER_SETTLEMENT)).toMatchObject({ strategies: 1, settled: 1 });

  // 14. strategy D: a market order the exchange filled while its answer was lost. It is not among the open orders, so
  //     sync reads the closed ones from before the order was sent, finds it by its client order id and books the fill
  //     (ADR-176, GAPS #209; before that repair the recording held this order as failed)
  const d = await draft("D", [{ ...FAR_CALL, lots: 1 }]);
  venue.dropNextAnswer(106);
  expect((await place(d, "key-golden-entry-d")).orders[0]).toMatchObject({ state: "pending", venueOrderId: null });
  const lostMarketOrder = `hc-${d.legs[0]!.id}-1`;
  const atExchange = venue.byClientId(lostMarketOrder)!;
  expect(atExchange).toMatchObject({ state: "closed", average_fill_price: "311" });
  const booked = await sync(d);
  expect(booked.orders[0]).toMatchObject({ state: "filled", fillPrice: "311", venueOrderId: String(atExchange.id), error: null });
  expect(booked.legs[0]).toMatchObject({ status: "open", entryPrice: "311" });

  // 15. the fills read (verified P&L): two pages, then the positions the fills are held against
  venue.fills("", [
    { id: 9003, size: 2, price: "899", side: "sell", product_id: 102, product_symbol: PUT.symbol, order_id: 5010, role: "taker", commission: "0.02", created_at: "2026-09-12T09:02:00Z" },
    { id: "9002", size: "3", price: 1201, side: "buy", product_id: 101, product_symbol: CALL.symbol, order_id: "5009", role: "maker", commission: 0.03, created_at: 1789203660000000 },
  ], "cursor-2");
  venue.fills("cursor-2", [{ id: 9001, size: 10, price: "1201", side: "buy", product_id: 101, product_symbol: CALL.symbol, created_at: "2026-09-12T09:00:00Z" }], null);
  expect(await ok("/v1/verified/refresh", { method: "POST" })).toMatchObject({ accounts: 1, read: 3, added: 3, errors: [] });
  return { lostMarketOrder };
}

type Row = Record<string, unknown>;
/** Instants the scripted exchange gave, and the one the settler was handed, stay; every other instant is the clock of the run and is only marked as set. */
const VENUE_INSTANTS = new Set(["filledAt", "lastFillAt"]);
const plain = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? (VENUE_INSTANTS.has(k) || v.getTime() === AFTER_SETTLEMENT ? v.toISOString() : "<set>") : v]));
const without = (row: Row, ...keys: string[]): Row => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));
const byText = (a: Row, b: Row): number => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

/**
 * The run's requests and rows in a form two runs give alike. The requests keep their order and every field; an id the
 * run minted at random is replaced by a name that says what it is. The rows are put in a fixed order, a row's own id
 * is left out where no other row refers to it, an instant of the run's clock is marked as set, and a set stored as a
 * list (the products a fills read could not verify) is sorted.
 */
async function recording(): Promise<{ wire: unknown; rows: unknown }> {
  const names = new Map<string, string>([[userId, "<user>"]]);
  const strategyRows = await t.db.select().from(strategies).where(eq(strategies.userId, userId));
  const ids = strategyRows.map((s) => s.id);
  const strategyName = new Map(strategyRows.map((s) => [s.id, s.name]));
  for (const s of strategyRows) {
    names.set(s.id, `<strategy ${s.name}>`);
    if (s.accountId !== null) names.set(s.accountId, "<account>");
  }
  // a leg is named by its strategy, contract and side; two of those (a leg and the part split off it) are told apart by their content
  const legRows = await t.db.select().from(strategyLegs).where(inArray(strategyLegs.strategyId, ids));
  const groups = new Map<string, typeof legRows>();
  for (const l of legRows) {
    const group = `${strategyName.get(l.strategyId) ?? ""} ${l.symbol} ${l.side}`;
    groups.set(group, [...(groups.get(group) ?? []), l]);
  }
  for (const [group, legs] of groups) {
    const keyed = legs.map((l) => ({ id: l.id, key: JSON.stringify(without(plain(l), "id", "strategyId")) })).sort((x, y) => (x.key < y.key ? -1 : 1));
    if (new Set(keyed.map((k) => k.key)).size !== keyed.length) throw new Error(`two legs of ${group} cannot be told apart: change the run so they differ`);
    keyed.forEach((k, i) => names.set(k.id, `<leg ${group} #${i + 1}>`));
  }
  const named = <T>(value: T): T => {
    let text = JSON.stringify(value);
    for (const [id, name] of names) text = text.replaceAll(id, name);
    return JSON.parse(text) as T;
  };
  // an order is named by its client order id (unique, and built from the leg's name); a batch id minted at random by the order of the orders
  const orderRows = named((await t.db.select().from(strategyOrders).where(inArray(strategyOrders.strategyId, ids))).map(plain)).sort((x, y) => (String(x["clientOrderId"]) < String(y["clientOrderId"]) ? -1 : 1));
  const batches = new Map<string, string>();
  for (const o of orderRows) {
    const minted = /b_[A-Za-z0-9_-]{12}$/.exec(String(o["batchId"]));
    if (minted && !batches.has(minted[0])) batches.set(minted[0], `<batch ${batches.size + 1}>`);
  }
  const batched = <T>(value: T): T => {
    let text = JSON.stringify(value);
    for (const [id, name] of batches) text = text.replaceAll(id, name);
    return JSON.parse(text) as T;
  };
  // a batch id minted at random that no order carries (the settler's) is only marked as minted
  const unbatched = (r: Row): Row => (typeof r["batchId"] === "string" ? { ...r, batchId: r["batchId"].replace(/b_[A-Za-z0-9_-]{12}$/, "<batch>") } : r);
  const own = (rows: Row[]): Row[] => batched(named(rows.map(plain))).map((r) => unbatched(without(r, "id"))).sort(byText);
  // the start of an order-history read is the run's clock (held in the test below), so it is only marked as set
  const wire = venue.requests.map((r) => ({ ...r, url: r.url.replace(/([?&]start_time=)\d+/, "$1<set>") }));
  return {
    wire: named(wire),
    rows: {
      strategies: named(strategyRows.map(plain)).sort((x, y) => (String(x["name"]) < String(y["name"]) ? -1 : 1)),
      legs: named(legRows.map(plain)).sort((x, y) => (String(x["id"]) < String(y["id"]) ? -1 : 1)),
      orders: batched(orderRows).map((o) => without(o, "id")),
      adjustments: own(await t.db.select().from(strategyAdjustments).where(inArray(strategyAdjustments.strategyId, ids))),
      fills: own(await t.db.select().from(venueFills).where(eq(venueFills.userId, userId))),
      fillWatermarks: own((await t.db.select().from(fillWatermarks).where(eq(fillWatermarks.userId, userId))).map((w) => ({ ...w, partialProducts: [...w.partialProducts].sort((x, y) => x - y) }))),
    },
  };
}

/** Compare with the saved file, to the byte; GOLDEN_RECORD=1 writes it instead (never in CI). */
function held(name: string, actual: unknown): void {
  const file = fileURLToPath(new URL(`./test-support/golden/${name}`, import.meta.url));
  const text = `${JSON.stringify(actual, null, 2)}\n`;
  if (process.env["GOLDEN_RECORD"] === "1") {
    if (process.env["CI"]) throw new Error("the recording is never rewritten in CI");
    writeFileSync(file, text);
    return;
  }
  const saved = readFileSync(file, "utf8");
  expect(actual).toEqual(JSON.parse(saved)); // the readable difference first
  expect(text).toBe(saved);
}

describe("HC-TR-351 Delta Exchange India's wire is pinned by a saved recording (ADR-174)", () => {
  it("Delta Exchange India receives the same requests in the same order, and the same rows are stored, as recorded", async () => {
    const { lostMarketOrder } = await run();
    const { wire, rows } = await recording();
    // ADR-176: the closed orders are read once in the run, for the market order whose answer was lost, from 10 minutes
    // before its row was written, in microseconds as Delta's page gives `start_time`; the saved file holds it as <set>
    const history = venue.requests.filter((r) => new URL(r.url).pathname === "/v2/orders/history");
    expect(history).toHaveLength(1);
    const [lostRow] = await t.db.select().from(strategyOrders).where(eq(strategyOrders.clientOrderId, lostMarketOrder));
    const start = new URL(history[0]!.url).searchParams.get("start_time");
    expect(start).toMatch(/^\d{16}$/);
    expect(start).toBe(String((lostRow!.createdAt.getTime() - LOST_ANSWER_LOOKBACK_MS) * 1000));
    // every private call carried a fresh timestamp in unix seconds and the signature the exchange expects for it
    expect(venue.requests.filter((r) => r.signature === "invalid")).toEqual([]);
    // the names that stand for random ids below hide a client order id's own shape, so it is held here: `hc-`, the leg's
    // id as the app mints it, then the attempt (`x` marks an exit); a position exit carries the product and the key's tail
    for (const r of venue.requests.filter((x) => x.method === "POST")) expect(String((r.body as Row)["client_order_id"])).toMatch(/^hc-(leg_[A-Za-z0-9_-]{12}-x?\d+|pos-\d+-[A-Za-z0-9]{1,10})$/);
    held("delta-wire.json", wire);
    held("delta-rows.json", rows);
  }, 120_000);
});
