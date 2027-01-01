// ADR-181: single orders on a preview exchange (CoinSwitch), through the routes, with a stand-in order port whose
// call list says what would have left the server. Every order here would be for real money, so the tests are mostly
// about what is NOT sent: each lock, removed one at a time, lets no request out (HC-TR-368); an order's state is only
// what the exchange was read to say (HC-TR-366); a lost answer is never a failure and never a second order
// (HC-TR-367); and a key is used for an order only after its owner agreed for that key (HC-SH-157).
import { OrderConsent, PreviewOrder, PreviewOrderList, orderConsentWords } from "@hapiecoin/schema";
import { AccountReadError, type AccountOrder, type FindOrderAnswer, type Instrument, type Quote } from "@hapiecoin/venues";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, brokerCredentials, users, venueOrderConsents, venueOrders } from "./db/schema.js";
import { CANCEL_READ_BACK_WAITS_MS, IN_FLIGHT_MS, MAX_ORDER_ATTEMPTS, READ_BACK_BUDGET_MS, READ_BACK_WAITS_MS, checkOrder, foundPatch, hasOrderPort, heldBack, inFlight, mayBeRepeat, mulDecimal, onTick, orderPortOfUser, readBack, readSince, secondsUntilBelievable, stateFromVenue, tickOf } from "./preview-orders.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";

// RFC 8032 test vector 1: a published key pair, not anybody's key
const CS_KEY = "cs-key-0000abcd";
const CS_SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const CS_BROKER = { name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", venue: "coinswitch" };
const SYMBOL = "BTC-24SEP27-46000-C-USDT";
const INSTRUMENT: Instrument = { venue: "coinswitch", id: 7001, symbol: SYMBOL, kind: "call", underlying: "BTC", quoteAsset: "USDT", settlingAsset: "USDT", strike: "46000", expiryCode: "240927", expiryDate: "2027-09-24", settlementTime: "2027-09-24T08:00:00.000Z", contractValue: "1", tickSize: "1", tickSteps: [{ min: "0", max: "100", tickSize: "1" }, { min: "100", max: null, tickSize: "5" }], minOrderQty: "0.01", state: "live", tradingStatus: "operational" };
const QUOTE: Quote = { venue: "coinswitch", symbol: SYMBOL, instrumentId: 7001, mark: "250", bid: "240", ask: "260", bidSize: "1", askSize: "1", markIv: 0.5, bidIv: null, askIv: null, greeks: null, oi: null, oiContracts: null, volume: null, spot: "45000", venueTs: 1, receivedAt: 1 };
const NOT_ON = "Orders on CoinSwitch are not switched on on this server";
const NOT_AGREED = "This key was connected to read the account · agree first that it may place orders on CoinSwitch";

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const message = async (res: Response): Promise<string> => (await json<{ message: string }>(res)).message;
const order = async (res: Response): Promise<PreviewOrder> => PreviewOrder.parse(await res.json());

/** The exchange's row for an order, as the order port hands it on. */
function listed(status: string, more: Partial<AccountOrder> = {}): Extract<FindOrderAnswer, { status: "found" }> {
  const o: AccountOrder = { orderId: "cs-1", clientOrderId: "as-sent", symbol: SYMBOL, side: "buy", type: "Limit", price: "255", qty: "0.01", status, filledQty: "0", avgFillPrice: null, fee: null, taxFee: null, reduceOnly: false, cancelType: null, rejectReason: null, createdAt: null, updatedAt: null, ...more };
  return { status: "found", order: o, raw: { orderStatus: status, as: "it came" } };
}
const ABSENT: FindOrderAnswer = { status: "absent" };
const UNREADABLE: FindOrderAnswer = { status: "unreadable", reason: "CoinSwitch did not answer" };

/** `on` names CoinSwitch in PREVIEW_ORDER_VENUES; `off` reads its accounts and sends it no order. */
let on: TestApp;
let off: TestApp;
let admin: string;
let adminId: string;
let customer: string;
let customerId: string;
let brokerId: string;
let accountId: string;
let waits: number[];
let seeded = 0;

const meOf = async (app: TestApp, cookie: string): Promise<string> => (await json<{ id: string }>(await app.request("/v1/me", { cookie }))).id;
const brokerOn = async (app: TestApp, cookie: string): Promise<string> => (await json<{ id: string }>(await app.request("/v1/brokers", { cookie, json: CS_BROKER }))).id;
const link = async (app: TestApp, cookie: string, broker: string, label = "Main"): Promise<string> => (await json<{ id: string }>(await app.request("/v1/credentials", { cookie, json: { brokerId: broker, label, apiKey: CS_KEY, apiSecret: CS_SECRET } }))).id;
const agree = (id = accountId, cookie = admin, body: unknown = { confirm: "LIVE" }, headers: Record<string, string> = {}) => on.request(`/v1/credentials/${id}/order-consent`, { cookie, json: body, headers });
const consent = async (id = accountId, app = on, cookie = admin): Promise<OrderConsent> => OrderConsent.parse(await json(await app.request(`/v1/credentials/${id}/order-consent`, { cookie })));
let named = 0;
/** One placement; each call is a request of its own unless the test names it. */
const place = (more: Record<string, unknown> = {}, cookie = admin, app = on) => app.request("/v1/preview-orders", { cookie, json: { accountId, symbol: SYMBOL, side: "buy", price: "255", confirm: "LIVE", idempotencyKey: `request-${(named += 1)}`, ...more } });
const act = (id: string, what: "check" | "cancel" | "settle", cookie = admin, app = on) => app.request(`/v1/preview-orders/${id}/${what}`, { cookie, method: "POST" });
const sendAgain = (id: string, body: unknown = { confirm: "LIVE" }) => on.request(`/v1/preview-orders/${id}/send-again`, { cookie: admin, json: body });
const rowsOf = (app = on) => app.db.select().from(venueOrders);
const rowOf = async (id: string) => (await on.db.select().from(venueOrders).where(eq(venueOrders.id, id)))[0]!;
/** A row written past the routes, in the state a test needs. */
async function seed(more: Partial<typeof venueOrders.$inferInsert> = {}, app = on): Promise<string> {
  const id = `hc_seed_${(seeded += 1)}`;
  const key = (await app.db.select().from(brokerCredentials).where(eq(brokerCredentials.id, more.accountId ?? accountId)))[0];
  await app.db.insert(venueOrders).values({ id, userId: adminId, accountId, keyConnectedAt: key?.connectedAt ?? new Date(0), idempotencyKey: `seed-request-${seeded}`, venue: "coinswitch", symbol: SYMBOL, side: "buy", qty: "0.01", limitPrice: "255", reduceOnly: false, state: "unconfirmed", sentAt: new Date(Date.now() - 120_000), ...more });
  return id;
}
/** Nothing left the server, and nothing was written that says an order might exist. */
async function nothingSent(rows = 0): Promise<void> {
  expect(on.orderPort.calls).toEqual([]);
  expect(await rowsOf()).toHaveLength(rows);
}

beforeAll(async () => {
  on = await createTestApp({ API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch", PREVIEW_ORDER_VENUES: "coinswitch" });
  off = await createTestApp({ API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" });
  admin = await on.adminCookie();
  adminId = await meOf(on, admin);
  customer = (await on.signUp("order-customer@hapiecoin.test")).cookie;
  customerId = await meOf(on, customer);
  brokerId = await brokerOn(on, admin);
  accountId = await link(on, admin, brokerId);
});
afterAll(async () => {
  await on.close();
  await off.close();
});
beforeEach(async () => {
  on.now.value += 61_000; // a fresh minute of the order budget
  await on.db.delete(venueOrders);
  on.orderPort.calls.length = 0;
  on.orderPort.placed.length = 0;
  on.orderPort.placeAnswers = [{ status: "accepted", venueOrderId: "cs-1" }];
  on.orderPort.findAnswers = [listed("New")];
  on.orderPort.cancelAnswers = [{ status: "accepted" }];
  on.market.instruments = [INSTRUMENT];
  on.market.quotes = [QUOTE];
  on.market.down = false;
  on.accountReader.positions = [];
  on.accountReader.failure = null;
  on.accountReader.calls.length = 0;
  waits = [];
  on.deps.previewOrderSleep = (ms) => {
    waits.push(ms);
    return Promise.resolve();
  };
  expect((await agree()).status).toBe(200);
});

describe("HC-TR-368 each lock, removed one at a time, lets no request out (ADR-181)", () => {
  it("HC-TR-368 lock 1: on a server whose PREVIEW_ORDER_VENUES does not name the exchange no order is sent, checked, cancelled or agreed to, an admin's included", async () => {
    const offAdmin = await off.adminCookie();
    const offAdminId = await meOf(off, offAdmin);
    const key = await link(off, offAdmin, await brokerOn(off, offAdmin));
    expect(off.deps.orderPortFor("coinswitch")).toBeNull();
    const placed = await off.request("/v1/preview-orders", { cookie: offAdmin, json: { accountId: key, symbol: SYMBOL, side: "buy", price: "255", confirm: "LIVE", idempotencyKey: "off-request-1" } });
    expect(placed.status).toBe(409);
    expect(await message(placed)).toBe(NOT_ON);
    const agreed = await off.request(`/v1/credentials/${key}/order-consent`, { cookie: offAdmin, json: { confirm: "LIVE" } });
    expect(agreed.status).toBe(409);
    expect(await message(agreed)).toBe(NOT_ON);
    expect(await consent(key, off, offAdmin)).toEqual({ accountId: key, venue: "coinswitch", possible: false, agreedAt: null, words: orderConsentWords("CoinSwitch") });
    // a row from a time the switch was on can be listed, and nothing else
    await off.db.insert(venueOrders).values({ id: "hc_off_1", userId: offAdminId, accountId: key, keyConnectedAt: new Date(), idempotencyKey: "off-seed-1", venue: "coinswitch", symbol: SYMBOL, side: "buy", qty: "0.01", limitPrice: "255", reduceOnly: false, state: "resting" });
    for (const what of ["check", "cancel", "settle"] as const) {
      const res = await act("hc_off_1", what, offAdmin, off);
      expect(res.status).toBe(409);
      expect(await message(res)).toBe(NOT_ON);
    }
    const again = await off.request("/v1/preview-orders/hc_off_1/send-again", { cookie: offAdmin, json: { confirm: "LIVE" } });
    expect(await message(again)).toBe(NOT_ON);
    const list = PreviewOrderList.parse(await json(await off.request("/v1/preview-orders", { cookie: offAdmin })));
    expect(list.items.map((o) => [o.id, o.state, o.realMoney])).toEqual([["hc_off_1", "resting", true]]);
    expect(off.orderPort.calls).toEqual([]);
    expect(await off.db.select().from(venueOrderConsents)).toEqual([]);
  });

  it("HC-TR-368 lock 2: nobody but an admin reaches any of the routes, with or without a key", async () => {
    const id = await seed();
    const tries: [string, { method?: string; json?: unknown }][] = [
      ["/v1/preview-orders", {}],
      ["/v1/preview-orders", { json: { accountId, symbol: SYMBOL, side: "buy", price: "255", confirm: "LIVE", idempotencyKey: "a-customer-asks" } }],
      [`/v1/preview-orders/${id}/check`, { method: "POST" }],
      [`/v1/preview-orders/${id}/cancel`, { method: "POST" }],
      [`/v1/preview-orders/${id}/settle`, { method: "POST" }],
      [`/v1/preview-orders/${id}/send-again`, { json: { confirm: "LIVE" } }],
      [`/v1/credentials/${accountId}/order-consent`, {}],
      [`/v1/credentials/${accountId}/order-consent`, { json: { confirm: "LIVE" } }],
      [`/v1/credentials/${accountId}/order-consent`, { method: "DELETE" }],
    ];
    for (const [path, opts] of tries) {
      expect((await on.request(path, { cookie: customer, ...opts })).status, path).toBe(403);
      expect((await on.request(path, opts)).status, path).toBe(401);
    }
    await nothingSent(1);
    // the role is asked again where the port is handed out, whatever let the request in
    expect(orderPortOfUser(on.deps, { role: "user" }, "coinswitch")).toBeNull();
    expect(orderPortOfUser(on.deps, { role: "admin" }, "coinswitch")).toBe(on.orderPort);
    // a venue without an order port has none for anybody, and so has a venue nobody knows
    // even were a port handed out for it by mistake
    const any = { orderPortFor: () => on.orderPort };
    expect(orderPortOfUser(any, { role: "admin" }, "coinswitch")).toBe(on.orderPort);
    expect(orderPortOfUser(any, { role: "user" }, "coinswitch")).toBeNull();
    expect(orderPortOfUser(any, { role: "admin" }, "delta_india")).toBeNull();
    expect(orderPortOfUser(any, { role: "admin" }, "deribit")).toBeNull();
    expect(orderPortOfUser(any, { role: "admin" }, "okx")).toBeNull();
    expect(hasOrderPort("okx")).toBe(false);
    expect(hasOrderPort("coinswitch")).toBe(true);
  });

  it("HC-TR-368 an order is placed through one's own key only: another admin's key and order are not found", async () => {
    const other = (await on.signUp("second-admin@hapiecoin.test")).cookie;
    await on.db.update(users).set({ role: "admin" }).where(eq(users.id, await meOf(on, other)));
    const id = await seed({ state: "resting" });
    expect((await place({}, other)).status).toBe(404);
    for (const what of ["check", "cancel", "settle"] as const) {
      const res = await act(id, what, other);
      expect(res.status).toBe(404);
      expect(await message(res)).toBe("Order not found"); // the order itself is not theirs to see, whatever key it went through
    }
    expect(await message(await on.request(`/v1/preview-orders/${id}/send-again`, { cookie: other, json: { confirm: "LIVE" } }))).toBe("Order not found");
    expect((await on.request(`/v1/credentials/${accountId}/order-consent`, { cookie: other })).status).toBe(404);
    expect(PreviewOrderList.parse(await json(await on.request("/v1/preview-orders", { cookie: other }))).items).toEqual([]);
    await nothingSent(1);
  });

  it("HC-SH-157 lock 3: a key is used for an order only after its owner agreed for it; replacing the key ends the agreement", async () => {
    expect((await on.request(`/v1/credentials/${accountId}/order-consent`, { cookie: admin, method: "DELETE" })).status).toBe(200);
    const refused = await place();
    expect(refused.status).toBe(409);
    expect(await message(refused)).toBe(NOT_AGREED);
    await nothingSent();

    expect((await agree()).status).toBe(200);
    expect((await consent()).agreedAt).not.toBeNull();
    // the same label connected again is another key: what was agreed for the old one does not pass to it
    expect(await link(on, admin, brokerId)).toBe(accountId);
    expect((await consent()).agreedAt).toBeNull();
    const after = await place();
    expect(after.status).toBe(409);
    expect(await message(after)).toBe(NOT_AGREED);
    // nor is an agreement that somebody else holds for the row the owner's
    expect((await agree()).status).toBe(200);
    await on.db.update(venueOrderConsents).set({ userId: customerId });
    expect(await message(await place())).toBe(NOT_AGREED);
    expect((await consent()).agreedAt).toBeNull();
    await nothingSent();

    expect((await agree()).status).toBe(200);
    expect((await place()).status).toBe(201);
  });

  it("HC-TR-368 lock 4: the operator's switch and the account's own each stop an order and an order sent again", async () => {
    const id = await seed();
    on.orderPort.findAnswers = [ABSENT];
    on.config.trading.disabled = true;
    try {
      const res = await place();
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("Live trading is paused by the operator");
      expect(await message(await sendAgain(id))).toBe("Live trading is paused by the operator");
    } finally {
      on.config.trading.disabled = false;
    }
    await on.db.update(users).set({ tradingDisabled: true }).where(eq(users.id, adminId));
    try {
      const res = await place();
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("Live trading is disabled for this account");
      expect(await message(await sendAgain(id))).toBe("Live trading is disabled for this account");
    } finally {
      await on.db.update(users).set({ tradingDisabled: false }).where(eq(users.id, adminId));
    }
    await nothingSent(1);
  });

  it("HC-TR-368 lock 5: without the typed word nothing is sent, a wrong word included", async () => {
    for (const confirm of [undefined, "", "live please", "YES"]) {
      const res = await place({ confirm });
      expect(res.status).toBe(400);
      expect(await message(res)).toBe("Type LIVE to confirm a real order");
    }
    const id = await seed();
    expect((await sendAgain(id, {})).status).toBe(400);
    await nothingSent(1);
  });

  it("HC-TR-368 lock 6: the order rate limit holds here too, and a refused request reaches nothing", async () => {
    on.orderPort.placeAnswers = [{ status: "refused", code: "110007", message: "CoinSwitch refused the request: the available balance is not enough (code 110007)", repeat: false }];
    const max = on.config.orderRateMaxPerMin;
    for (let n = 0; n < max; n += 1) {
      if (n % 5 === 0) await on.db.delete(venueOrders); // the day's count is another lock
      expect((await place()).status).toBe(201);
    }
    const sent = on.orderPort.calls.length;
    const res = await place();
    expect(res.status).toBe(429);
    expect((await json<{ code: string }>(res)).code).toBe("ORDER_RATE_LIMITED");
    const id = await seed({ state: "resting" });
    expect((await act(id, "cancel")).status).toBe(429);
    expect((await sendAgain(await seed())).status).toBe(429);
    expect(on.orderPort.calls).toHaveLength(sent);
  });

  it("HC-TR-368 lock 6: at most PREVIEW_ORDER_MAX_PER_DAY orders a day (UTC), whatever became of them", async () => {
    const max = on.config.previewOrders.maxPerDay;
    expect(max).toBe(10);
    const yesterday = new Date(Date.now() - 24 * 3_600_000);
    for (let n = 0; n < max - 1; n += 1) await seed({ state: n % 2 ? "refused" : "cancelled" });
    await seed({ state: "filled", createdAt: yesterday }); // yesterday's order is not today's
    expect((await place()).status).toBe(201);
    on.orderPort.calls.length = 0;
    const res = await place();
    expect(res.status).toBe(409);
    expect(await message(res)).toBe("10 orders were sent today, the most for one day · the count starts again at 00:00 UTC");
    expect(on.orderPort.calls).toEqual([]);
    // it refuses before the market is looked at: the sixth lock stands before the seventh
    on.market.down = true;
    expect((await place()).status).toBe(409);
    on.market.down = false;
    const list = PreviewOrderList.parse(await json(await on.request("/v1/preview-orders", { cookie: admin })));
    expect(list.limits).toEqual({ maxPremium: "10", maxPerDay: 10, usedToday: 10, waitMs: 0, inFlightMs: IN_FLIGHT_MS });
    expect(list.realMoney).toBe(true);
    expect(list.items).toHaveLength(11);
  });

  it("HC-TR-368 lock 6: the day's count is taken again with the row written, so requests that arrive together cannot each pass it", async () => {
    for (let n = 0; n < 9; n += 1) await seed({ state: "cancelled" });
    // another order is written while this one is being checked against the market: the count made before it no longer holds
    const market = on.deps.venueRestFor;
    on.deps.venueRestFor = (venue) => {
      const rest = market!(venue)!;
      return { ...rest, products: async () => (await seed({ state: "cancelled" }), rest.products()) };
    };
    try {
      const res = await place();
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("10 orders were sent today, the most for one day · the count starts again at 00:00 UTC");
    } finally {
      on.deps.venueRestFor = market;
    }
    await nothingSent(10); // its own row is gone again, and nothing left the server
  });

  it("HC-TR-368 locks 7 to 11: the exchange's own list and prices decide, and each refusal sends nothing", async () => {
    const refusal = async (more: Record<string, unknown>, status: number, text: string): Promise<void> => {
      const res = await place(more);
      expect(await message(res), text).toBe(text);
      expect(res.status).toBe(status);
    };
    // 7: the option is on the list, and trading
    await refusal({ symbol: "BTC-24SEP27-99000-C-USDT" }, 400, "BTC-24SEP27-99000-C-USDT is not an option CoinSwitch lists for trading right now");
    on.market.instruments = [{ ...INSTRUMENT, state: "upcoming" }];
    await refusal({}, 400, `${SYMBOL} is not an option CoinSwitch lists for trading right now`);
    on.market.instruments = [{ ...INSTRUMENT, kind: "perpetual" }];
    await refusal({}, 400, `${SYMBOL} is not an option CoinSwitch lists for trading right now`);
    // 8: the size is the list's smallest order, or there is no order
    on.market.instruments = [{ ...INSTRUMENT, minOrderQty: undefined }];
    await refusal({}, 400, `CoinSwitch's list gives no smallest order size for ${SYMBOL}, so no order is sent`);
    on.market.instruments = [{ ...INSTRUMENT, minOrderQty: "0" }];
    await refusal({}, 400, `CoinSwitch's list gives no smallest order size for ${SYMBOL}, so no order is sent`);
    // 9: the price sits on the step of its band
    on.market.instruments = [INSTRUMENT];
    await refusal({ price: "257" }, 400, `257 is not on the price step of ${SYMBOL} (5)`);
    await refusal({ price: "99.5" }, 400, `99.5 is not on the price step of ${SYMBOL} (1)`);
    on.market.instruments = [{ ...INSTRUMENT, tickSteps: [{ min: "0", max: "100", tickSize: "1" }] }];
    await refusal({}, 400, `The price step of ${SYMBOL} at 255 cannot be told from CoinSwitch's list, so no order is sent`);
    // 10: a buy is never above the best ask plus 5 %, or the mark plus 5 % where there is no ask
    on.market.instruments = [INSTRUMENT];
    await refusal({ price: "275" }, 400, "275 is more than 5 % above the best ask (260) · a buy is not sent that far above the market");
    on.market.quotes = [{ ...QUOTE, ask: null }];
    await refusal({ price: "265" }, 400, "265 is more than 5 % above the mark (250) · a buy is not sent that far above the market");
    on.market.quotes = [{ ...QUOTE, ask: "0", mark: "0" }];
    await refusal({}, 400, `CoinSwitch shows no price for ${SYMBOL} right now, so a buy cannot be checked and is not sent`);
    on.market.quotes = [];
    await refusal({}, 400, `CoinSwitch shows no price for ${SYMBOL} right now, so a buy cannot be checked and is not sent`);
    // 11: a buy costs at most the limit
    on.market.quotes = [{ ...QUOTE, ask: "1005" }];
    await refusal({ price: "1005" }, 400, "This order would cost 10.05 USDT, above the limit of 10 USDT for one order");
    // a market that cannot be read refuses; it is never read as "no limit"
    on.market.down = true;
    await refusal({}, 503, "CoinSwitch's list and prices could not be read, so the order cannot be checked and is not sent · try again in a moment");
    on.market.down = false;
    const market = on.deps.venueRestFor;
    on.deps.venueRestFor = undefined;
    try {
      await refusal({}, 503, "CoinSwitch's prices are not read on this server, so the order cannot be checked and is not sent");
    } finally {
      on.deps.venueRestFor = market;
    }
    await nothingSent();

    // and at each limit itself the order goes: the step of the band, the ask plus 5 % (273, so 270), the mark plus 5 % (262.5, so 260), 10 USDT
    on.market.quotes = [QUOTE];
    expect((await place({ price: "270" })).status).toBe(201);
    expect((await place({ price: "99" })).status).toBe(201);
    on.market.quotes = [{ ...QUOTE, ask: null }];
    expect((await place({ price: "260" })).status).toBe(201);
    on.market.quotes = [{ ...QUOTE, ask: "1005" }];
    expect((await place({ price: "1000.0" })).status).toBe(201);
    expect(on.orderPort.placed.map((p) => [p.price, p.qty])).toEqual([["270", "0.01"], ["99", "0.01"], ["260", "0.01"], ["1000", "0.01"]]);
  });

  it("HC-TR-368 lock 8: the request carries no size and no order type; one it is sent with is refused whole", async () => {
    for (const extra of [{ qty: "5" }, { size: 5 }, { orderType: "Market" }, { reduceOnly: false }]) expect((await place(extra)).status).toBe(400);
    // nor is one taken that does not name itself: a repeat of it could not be told from a second order
    expect((await place({ idempotencyKey: undefined })).status).toBe(400);
    expect((await place({ idempotencyKey: "short" })).status).toBe(400);
    expect((await place({ price: "0" })).status).toBe(400);
    expect((await place({ price: "-5" })).status).toBe(400);
    expect((await place({ side: "short" })).status).toBe(400);
    await nothingSent();
  });

  it("HC-TR-368 lock 12: a sell only closes what the account holds, as read in the same request; a failed read refuses", async () => {
    const NONE = `The account holds no bought ${SYMBOL} of that size · a sell here only closes what the account holds`;
    const held = (size: string, side: "buy" | "sell" = "buy", symbol = SYMBOL) => [{ symbol, side, size, entryPrice: "255", mark: "250", unrealizedPnl: "-0.05" }];
    const sell = (price = "240") => place({ side: "sell", price });
    // a sell typed far under the market would give the position away: not below the best bid less 5 % (228), or the mark less 5 % (237.5)
    on.accountReader.positions = held("0.01");
    const low = await sell("225");
    expect(low.status).toBe(400);
    expect(await message(low)).toBe("225 is more than 5 % below the best bid (240) · a sell is not sent that far below the market");
    on.market.quotes = [{ ...QUOTE, bid: null }];
    expect(await message(await sell("235"))).toBe("235 is more than 5 % below the mark (250) · a sell is not sent that far below the market");
    on.market.quotes = [{ ...QUOTE, bid: "0", mark: "0" }];
    expect(await message(await sell())).toBe(`CoinSwitch shows no price for ${SYMBOL} right now, so a sell cannot be checked and is not sent`);
    on.market.quotes = [QUOTE];
    expect(on.accountReader.calls).toEqual([]); // refused before the account was asked
    for (const positions of [[], held("0.005"), held("0.01", "sell"), held("1", "buy", "BTC-24SEP27-47000-C-USDT"), held("")]) {
      on.accountReader.positions = positions;
      const res = await sell();
      expect(res.status).toBe(409);
      expect(await message(res)).toBe(NONE);
    }
    on.accountReader.failure = new AccountReadError("unavailable", "CoinSwitch did not answer");
    const unread = await sell();
    expect(unread.status).toBe(503);
    expect(await message(unread)).toBe("CoinSwitch did not answer · the position could not be read, so a sell is not sent");
    on.accountReader.failure = null;
    const readers = on.deps.accountReaderFor;
    on.deps.accountReaderFor = () => null;
    try {
      expect(await message(await sell())).toBe("CoinSwitch accounts are not read on HapieCoin right now, so a sell cannot be checked and is not sent");
    } finally {
      on.deps.accountReaderFor = readers;
    }
    await nothingSent();

    // with the position there, the sell goes out as an order that can only reduce it; its price is not bounded from above
    on.accountReader.positions = held("0.01");
    on.accountReader.calls.length = 0;
    on.orderPort.findAnswers = [listed("New", { side: "sell" })];
    const sent = await order(await sell("2000"));
    expect(sent).toMatchObject({ side: "sell", reduceOnly: true, qty: "0.01", limitPrice: "2000", state: "resting" });
    expect(on.accountReader.calls).toEqual(["positions abcd"]);
    expect(on.orderPort.placed).toEqual([{ symbol: SYMBOL, side: "sell", qty: "0.01", price: "2000", clientOrderId: sent.id, reduceOnly: true }]);
    // and at the floor itself it goes: 230 against a best bid of 240, 240 against a mark of 250
    expect((await sell("230")).status).toBe(201);
    on.market.quotes = [{ ...QUOTE, bid: null }];
    expect((await sell("240")).status).toBe(201);
    on.market.quotes = [QUOTE];
    // a position read that fails for a reason of its own is not swallowed
    on.accountReader.getPositions = () => Promise.reject(new Error("a fault of our own"));
    try {
      expect((await sell()).status).toBe(500);
    } finally {
      delete (on.accountReader as { getPositions?: unknown }).getPositions;
    }
  });
});

describe("HC-TR-366 an order's state is what the exchange was read to say (ADR-181)", () => {
  it("HC-TR-366 a row is written before the request, under the id the exchange gets; an accepted placement books nothing until it is read back", async () => {
    let seenBeforeSending: string | undefined;
    const real = on.orderPort.place.bind(on.orderPort);
    on.orderPort.place = async (creds, o) => {
      seenBeforeSending = (await rowsOf())[0]?.state;
      return real(creds, o);
    };
    let res: Response;
    try {
      res = await place();
    } finally {
      delete (on.orderPort as { place?: unknown }).place;
    }
    expect(seenBeforeSending).toBe("sent");
    expect(res.status).toBe(201);
    const o = await order(res);
    expect(o.id).toMatch(/^hc_[A-Za-z0-9_-]{12}$/);
    expect(on.orderPort.placed).toEqual([{ symbol: SYMBOL, side: "buy", qty: "0.01", price: "255", clientOrderId: o.id, reduceOnly: false }]);
    expect(on.orderPort.calls).toEqual([`place abcd ${o.id}`, `find abcd ${o.id}`]);
    expect(waits).toEqual([READ_BACK_WAITS_MS[0]]);
    expect(o).toMatchObject({ accountId, venue: "coinswitch", symbol: SYMBOL, side: "buy", qty: "0.01", limitPrice: "255", reduceOnly: false, state: "resting", venueOrderId: "cs-1", venueStatus: "New", filledQty: "0", note: null, attempts: 1, realMoney: true });
    expect(o.checkedAt).not.toBeNull();
    expect((await rowOf(o.id)).lastRow).toEqual({ orderStatus: "New", as: "it came" });
    const audit = (await on.db.select().from(auditLog).where(eq(auditLog.target, `venue_order:${o.id}`)))[0]!;
    expect(audit).toMatchObject({ action: "preview_order.place", actorId: adminId, after: { venue: "coinswitch", accountId, symbol: SYMBOL, side: "buy", qty: "0.01", limitPrice: "255", reduceOnly: false, realMoney: true } });
  });

  it("HC-TR-367 the same request sent twice is one order: the second answers the first and sends nothing, at once or after", async () => {
    const first = await place({ idempotencyKey: "double-press-1" });
    expect(first.status).toBe(201);
    const made = await order(first);
    on.orderPort.calls.length = 0;
    // after: a repeat once the first answered (a timeout on the way back, a second press)
    const again = await place({ idempotencyKey: "double-press-1", price: "255.0" });
    expect(again.status).toBe(200);
    expect(await order(again)).toMatchObject({ id: made.id, limitPrice: "255", state: "resting" });
    // the same name for ANOTHER order is not answered with the first: a ticket that kept the name after the price was changed would show "placed" for an order that is not the one on screen
    const DIFFERENT = "This request's name was already used for another order · a new order needs a name of its own";
    for (const other of [{ price: "250" }, { side: "sell" }, { symbol: "BTC-24SEP27-47000-C-USDT" }]) {
      const res = await place({ idempotencyKey: "double-press-1", ...other });
      expect(res.status).toBe(409);
      expect(await message(res)).toBe(DIFFERENT);
    }
    // it is answered even where a new order would be refused: it asks for nothing new
    await on.db.delete(venueOrderConsents);
    expect((await place({ idempotencyKey: "double-press-1" })).status).toBe(200);
    expect((await agree()).status).toBe(200);
    await nothingSent(1);
    // at once: both arrive before either wrote its row; one sends, the other answers that one's order
    on.orderPort.placed.length = 0;
    const both = await Promise.all([place({ idempotencyKey: "double-press-2" }), place({ idempotencyKey: "double-press-2" })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    const answered = await Promise.all(both.map(order));
    expect(answered[0]!.id).toBe(answered[1]!.id);
    expect(on.orderPort.placed).toHaveLength(1);
    expect(await rowsOf()).toHaveLength(2);
    // and the very moment between: the other request writes its row while this one is still being checked against the market
    const market = on.deps.venueRestFor;
    on.deps.venueRestFor = (venue) => {
      const rest = market!(venue)!;
      return { ...rest, products: async () => (await seed({ idempotencyKey: "double-press-3", state: "sent" }), rest.products()) };
    };
    on.orderPort.placed.length = 0;
    try {
      const late = await place({ idempotencyKey: "double-press-3" });
      expect(late.status).toBe(200);
      expect(await order(late)).toMatchObject({ state: "sent" }); // the other request's order, as it stands
    } finally {
      on.deps.venueRestFor = market;
    }
    expect(on.orderPort.placed).toEqual([]);
    await on.db.delete(venueOrders).where(eq(venueOrders.idempotencyKey, "double-press-3"));
    // and were the row the other request wrote another order, this one is refused, not answered with it
    on.deps.venueRestFor = (venue) => {
      const rest = market!(venue)!;
      return { ...rest, products: async () => (await seed({ idempotencyKey: "double-press-4", limitPrice: "250", state: "sent" }), rest.products()) };
    };
    try {
      const clash = await place({ idempotencyKey: "double-press-4" });
      expect(clash.status).toBe(409);
      expect(await message(clash)).toBe(DIFFERENT);
    } finally {
      on.deps.venueRestFor = market;
    }
    expect(on.orderPort.placed).toEqual([]);
    await on.db.delete(venueOrders).where(eq(venueOrders.idempotencyKey, "double-press-4"));
    expect((await rowsOf()).map((r) => r.idempotencyKey).sort()).toEqual(["double-press-1", "double-press-2"]);
    // another user's request of the same name is another request, and makes an order of its own
    const other = (await on.signUp("third-admin@hapiecoin.test")).cookie;
    const otherId = await meOf(on, other);
    await on.db.update(users).set({ role: "admin" }).where(eq(users.id, otherId));
    const theirKey = await link(on, other, await brokerOn(on, other));
    expect((await agree(theirKey, other)).status).toBe(200);
    const theirs = await place({ idempotencyKey: "double-press-1", accountId: theirKey }, other);
    expect(theirs.status).toBe(201);
    expect((await order(theirs)).id).not.toBe(made.id);
    await on.db.delete(venueOrders).where(eq(venueOrders.userId, otherId));
  });

  it("HC-TR-366 each read-back state books what the table says", async () => {
    const table: [Partial<AccountOrder> & { status: string }, string, string | null][] = [
      [{ status: "New" }, "resting", null],
      [{ status: "PartiallyFilled", filledQty: "0.005" }, "resting", null],
      [{ status: "Filled", filledQty: "0.01", avgFillPrice: "254", fee: "0.0003" }, "filled", null],
      [{ status: "Cancelled", cancelType: "CancelByUser" }, "cancelled", "CoinSwitch: CancelByUser"],
      [{ status: "Cancelled", filledQty: null, cancelType: "UNKNOWN", rejectReason: "EC_NoError" }, "cancelled", null],
      [{ status: "Cancelled", filledQty: "0.005", cancelType: "CancelByUser" }, "part_cancelled", "CoinSwitch: CancelByUser"],
      [{ status: "PartiallyFilledCanceled", filledQty: "0.005" }, "part_cancelled", null],
      [{ status: "Rejected", rejectReason: "EC_PerCancelRequest", cancelType: "CancelByAdmin" }, "refused", "CoinSwitch: EC_PerCancelRequest · CancelByAdmin"],
      [{ status: "Rejected", filledQty: "0.005" }, "part_cancelled", null],
      // a word HapieCoin has no name for is shown as it came, and the order is known to exist and no more
      [{ status: "Untriggered" }, "unconfirmed", 'CoinSwitch reports this order as "Untriggered", a state HapieCoin has no name for'],
    ];
    for (const [row, state, note] of table) {
      on.now.value += 61_000;
      on.orderPort.findAnswers = [listed(row.status, row)];
      const o = await order(await place());
      expect([row.status, o.state, o.note]).toEqual([row.status, state, note]);
      expect(o.venueStatus).toBe(row.status);
      expect(o.filledQty).toBe(row.filledQty === undefined ? "0" : row.filledQty);
    }
    expect(stateFromVenue({ status: "Deactivated", filledQty: null })).toBeNull();
    expect(stateFromVenue({ status: "", filledQty: "1" })).toBeNull();
  });

  it("HC-TR-366 an order taken and not listed yet is read again after each wait, and stays not confirmed when it never shows", async () => {
    on.orderPort.findAnswers = [ABSENT, UNREADABLE, listed("New")];
    const shown = await order(await place());
    expect(shown.state).toBe("resting");
    expect(waits).toEqual(READ_BACK_WAITS_MS.slice(0, 3));

    waits.length = 0;
    on.orderPort.calls.length = 0;
    on.orderPort.findAnswers = [ABSENT];
    const never = await order(await place());
    expect(never).toMatchObject({ state: "unconfirmed", venueOrderId: "cs-1", venueStatus: null, note: "CoinSwitch took the order · it is not listed yet · check again in a moment" });
    expect(never.checkedAt).not.toBeNull();
    expect(waits).toEqual(READ_BACK_WAITS_MS);
    expect(on.orderPort.calls.filter((c) => c.startsWith("find"))).toHaveLength(READ_BACK_WAITS_MS.length);
    expect(READ_BACK_WAITS_MS.reduce((a, b) => a + b, 0)).toBe(7500);

    on.orderPort.findAnswers = [UNREADABLE];
    on.orderPort.placeAnswers = [{ status: "accepted", venueOrderId: null }];
    const unread = await order(await place());
    expect(unread).toMatchObject({ state: "unconfirmed", venueOrderId: null, checkedAt: null, note: "CoinSwitch took the order · it could not be read back: CoinSwitch did not answer · check again in a moment" });
  });

  it("HC-TR-366 the list always holds every order that may still be at the exchange, however many newer ones there are", async () => {
    const old = new Date(Date.now() - 3 * 24 * 3_600_000);
    const resting = await seed({ state: "resting", createdAt: old });
    const forgotten = await seed({ state: "cancelled", createdAt: old });
    for (let n = 0; n < 50; n += 1) await seed({ state: "cancelled" });
    const list = PreviewOrderList.parse(await json(await on.request("/v1/preview-orders", { cookie: admin })));
    expect(list.items).toHaveLength(51);
    expect(list.items.at(-1)).toMatchObject({ id: resting, state: "resting" }); // newest first, the old open one last
    expect(list.items.some((o) => o.id === forgotten)).toBe(false);
  });

  it("HC-TR-366 the exchange's outright refusal closes the row without a read: nothing was taken, so no order can exist", async () => {
    on.orderPort.placeAnswers = [{ status: "refused", code: "110007", message: "CoinSwitch refused the request: the available balance is not enough (code 110007)", repeat: false }];
    const o = await order(await place());
    expect(o).toMatchObject({ state: "refused", note: "CoinSwitch refused the request: the available balance is not enough (code 110007)", venueOrderId: null, checkedAt: null });
    expect(on.orderPort.calls).toEqual([`place abcd ${o.id}`]);
  });

  it("HC-TR-366 a row under the id that is another order changes nothing", async () => {
    on.orderPort.findAnswers = [listed("Filled", { symbol: "ETH-24SEP27-3000-P-USDT", side: "sell", filledQty: "1" })];
    const o = await order(await place());
    expect(o).toMatchObject({ state: "unconfirmed", venueStatus: null, filledQty: null, note: "CoinSwitch lists an order under this id that is not this order (sell ETH-24SEP27-3000-P-USDT) · nothing is changed" });
    on.orderPort.findAnswers = [listed("Filled", { side: "sell" })];
    expect((await order(await act(o.id, "check"))).state).toBe("unconfirmed");
  });

  it("HC-TR-366 without a wait of the test's own the real clock waits between the reads", async () => {
    on.deps.previewOrderSleep = undefined;
    const began = Date.now();
    expect((await order(await place())).state).toBe("resting");
    expect(Date.now() - began).toBeGreaterThanOrEqual(READ_BACK_WAITS_MS[0]! - 50);
  });

  it("HC-TR-366 Check again books what the exchange lists, whatever the row said; an order it does not list keeps its state", async () => {
    // found: the exchange's row is the truth, for a closed row and a settled one too
    const id = await seed({ state: "not_placed", note: "Settled by its owner" });
    on.orderPort.findAnswers = [listed("Filled", { filledQty: "0.01", avgFillPrice: "254.5", fee: "0.0003" })];
    const filled = await order(await act(id, "check"));
    expect(filled).toMatchObject({ state: "filled", venueStatus: "Filled", filledQty: "0.01", avgFillPrice: "254.5", fee: "0.0003", note: null });
    expect(on.orderPort.calls).toEqual([`find abcd ${id}`]);
    // a row left at "sent" by a server that stopped: a state with no name makes it known to exist, and no more
    const stopped = await seed({ state: "sent" });
    on.orderPort.findAnswers = [listed("Triggered")];
    expect(await order(await act(stopped, "check"))).toMatchObject({ state: "unconfirmed", venueStatus: "Triggered" });
    on.orderPort.findAnswers = [listed("Triggered")];
    const resting = await seed({ state: "resting" });
    expect((await order(await act(resting, "check"))).state).toBe("resting");

    // not listed: the state stays, and the note says what its owner can do
    on.orderPort.findAnswers = [ABSENT];
    expect(await order(await act(stopped, "check"))).toMatchObject({ state: "unconfirmed", note: "CoinSwitch does not list this order · if CoinSwitch's own app does not show it either, mark it as not placed, or send it again" });
    expect(await order(await act(resting, "check"))).toMatchObject({ state: "resting", note: "CoinSwitch lists this order no more · look in CoinSwitch's own app; if it is closed there, settle it here" });
    const before = await rowOf(id);
    const still = await order(await act(id, "check"));
    expect(still).toMatchObject({ state: "filled", filledQty: "0.01", note: null });
    expect(new Date(still.checkedAt!).getTime()).toBeGreaterThanOrEqual(before.checkedAt!.getTime());

    // a read that fails is an error, and changes nothing
    on.orderPort.findAnswers = [UNREADABLE];
    const failed = await act(resting, "check");
    expect(failed.status).toBe(503);
    expect(await message(failed)).toBe("CoinSwitch could not be asked about this order: CoinSwitch did not answer · nothing is changed");
    expect((await rowOf(resting)).note).toBe("CoinSwitch lists this order no more · look in CoinSwitch's own app; if it is closed there, settle it here");

    expect((await act("hc_nobody", "check")).status).toBe(404);
    // an order whose key is gone cannot be followed from here, and says so
    await on.db.update(venueOrders).set({ accountId: null }).where(eq(venueOrders.id, resting));
    const orphan = await act(resting, "check");
    expect(orphan.status).toBe(409);
    expect(await message(orphan)).toBe("The key this order went through is no longer connected · look at the order in the exchange's own app");
  });

  it("HC-TR-366 a cancel that was taken is not yet a cancelled order: it is read back until the exchange shows it closed", async () => {
    const id = await seed({ state: "resting" });
    on.orderPort.findAnswers = [listed("New"), listed("Cancelled", { cancelType: "CancelByUser" })];
    const o = await order(await act(id, "cancel"));
    expect(o).toMatchObject({ state: "cancelled", venueStatus: "Cancelled", note: "CoinSwitch: CancelByUser" });
    expect(on.orderPort.calls).toEqual([`cancel abcd ${id}`, `find abcd ${id}`, `find abcd ${id}`]);
    expect(waits).toEqual(CANCEL_READ_BACK_WAITS_MS.slice(0, 2));
    expect((await on.db.select().from(auditLog).where(eq(auditLog.target, `venue_order:${id}`)))[0]).toMatchObject({ action: "preview_order.cancel", before: { state: "resting" } });

    // still listed as open after every read: it stays open, and says a cancel was sent
    const slow = await seed({ state: "resting" });
    waits.length = 0;
    on.orderPort.findAnswers = [listed("New")];
    expect(await order(await act(slow, "cancel"))).toMatchObject({ state: "resting", note: "A cancel was sent and CoinSwitch took it · CoinSwitch still lists the order as open · check again in a moment" });
    expect(waits).toEqual(CANCEL_READ_BACK_WAITS_MS);

    // a part filled before the cancel arrived
    const part = await seed({ state: "resting" });
    on.orderPort.findAnswers = [listed("Cancelled", { filledQty: "0.004", avgFillPrice: "255" })];
    expect(await order(await act(part, "cancel"))).toMatchObject({ state: "part_cancelled", filledQty: "0.004" });

    // an order not confirmed can be cancelled too: the exchange is asked by the id it would know it by
    const unconfirmed = await seed();
    on.orderPort.findAnswers = [ABSENT];
    expect(await order(await act(unconfirmed, "cancel"))).toMatchObject({ state: "unconfirmed", note: "A cancel was sent and CoinSwitch took it · the order could not be read back · check again in a moment" });
  });

  it("HC-TR-366 a cancel the exchange refuses, or whose answer is lost, is read once to show where the order stands", async () => {
    const gone = await seed({ state: "resting" });
    on.orderPort.cancelAnswers = [{ status: "refused", code: "110001", message: "CoinSwitch refused the request: no such order, or it is already closed (code 110001)" }];
    on.orderPort.findAnswers = [listed("Filled", { filledQty: "0.01", avgFillPrice: "255" })];
    expect(await order(await act(gone, "cancel"))).toMatchObject({ state: "filled", note: null });
    expect(waits).toEqual([0]);

    const early = await seed({ state: "resting" });
    on.orderPort.cancelAnswers = [{ status: "refused", code: "30035", message: "CoinSwitch refused the request (code 30035)" }];
    on.orderPort.findAnswers = [listed("New")];
    expect(await order(await act(early, "cancel"))).toMatchObject({ state: "resting", note: "The cancel was refused: CoinSwitch refused the request (code 30035) · CoinSwitch still lists the order as open · check again in a moment" });

    const lost = await seed({ state: "resting" });
    on.orderPort.cancelAnswers = [{ status: "unknown", reason: "CoinSwitch did not answer; the request may have reached it" }];
    on.orderPort.findAnswers = [UNREADABLE];
    expect(await order(await act(lost, "cancel"))).toMatchObject({ state: "resting", note: "A cancel was sent: CoinSwitch did not answer; the request may have reached it · the order could not be read back · check again in a moment" });
  });

  it("HC-TR-366 nothing is cancelled that is closed, and no cancel is sent through a key its owner has not agreed for", async () => {
    for (const state of ["filled", "cancelled", "part_cancelled", "refused", "not_placed", "unlisted"] as const) {
      const res = await act(await seed({ state }), "cancel");
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("This order is closed · there is nothing to cancel");
    }
    const open = await seed({ state: "resting" });
    const done = await seed({ state: "filled" });
    await on.db.delete(venueOrderConsents);
    expect(await message(await act(done, "cancel"))).toBe("This order is closed · there is nothing to cancel"); // said before anything else is asked
    const res = await act(open, "cancel");
    expect(res.status).toBe(409);
    expect(await message(res)).toBe(NOT_AGREED);
    expect(on.orderPort.calls).toEqual([]);
  });
});

describe("HC-TR-367 a lost answer is never a failure and never a second order (ADR-181)", () => {
  it("HC-TR-367 a lost answer stays not confirmed; Send again reuses the id and a refused repeat is read back, never a second order", async () => {
    on.orderPort.placeAnswers = [{ status: "unknown", reason: "CoinSwitch did not answer; the request may have reached it" }];
    on.orderPort.findAnswers = [ABSENT];
    const lost = await order(await place());
    expect(lost).toMatchObject({ state: "unconfirmed", attempts: 1, note: "CoinSwitch did not answer; the request may have reached it · it is not listed yet · check again in a moment" });

    // sent again: the same order, word for word, under the same id; the exchange says it already holds it, and it is read back
    on.orderPort.calls.length = 0;
    on.orderPort.placeAnswers = [{ status: "refused", code: "110072", message: "CoinSwitch refused the request: an order under this id already exists (code 110072)", repeat: true }];
    on.orderPort.findAnswers = [ABSENT, listed("New")];
    const again = await order(await sendAgain(lost.id));
    expect(again).toMatchObject({ id: lost.id, state: "resting", attempts: 2, note: null });
    expect(on.orderPort.placed).toHaveLength(2);
    expect(on.orderPort.placed[1]).toEqual(on.orderPort.placed[0]);
    expect(on.orderPort.calls).toEqual([`find abcd ${lost.id}`, `place abcd ${lost.id}`, `find abcd ${lost.id}`]);
    expect(await rowsOf()).toHaveLength(1);
    expect((await on.db.select().from(auditLog).where(eq(auditLog.target, `venue_order:${lost.id}`))).map((a) => a.action)).toEqual(["preview_order.place", "preview_order.send_again"]);

    // a repeat the exchange reports and then does not list stays not confirmed, with its word
    on.now.value += 61_000;
    const held = await seed();
    on.orderPort.findAnswers = [ABSENT];
    expect(await order(await sendAgain(held))).toMatchObject({ state: "unconfirmed", attempts: 2, note: "CoinSwitch says it already holds an order under this id · it is not listed yet · check again in a moment" });
  });

  it("HC-TR-367 a rejected repeat of an order sent again is never taken for the order: it closes nothing, and the order itself is still looked for", async () => {
    const REPEAT = listed("Rejected", { orderId: "cs-2", rejectReason: "EC_DuplicatedClOrdID" });
    // sent again, taken, and the exchange lists the rejected repeat first and the order itself a read later
    const id = await seed();
    on.orderPort.findAnswers = [ABSENT, REPEAT, REPEAT, listed("New")];
    expect(await order(await sendAgain(id))).toMatchObject({ state: "resting", venueOrderId: "cs-1", attempts: 2, note: null });
    expect(waits).toEqual(READ_BACK_WAITS_MS.slice(0, 3)); // the repeat did not end the reads

    // only the repeat is ever listed: the order stays not confirmed, and says why
    on.now.value += 61_000;
    const only = await seed();
    on.orderPort.findAnswers = [ABSENT, REPEAT];
    const after = await order(await sendAgain(only));
    expect(after).toMatchObject({ state: "unconfirmed", venueStatus: null, attempts: 2, note: "CoinSwitch lists only a rejected order under this id (EC_DuplicatedClOrdID) · it may be the repeat of an order sent again, not the order itself, so nothing is changed" });
    expect((await order(await act(only, "check"))).state).toBe("unconfirmed");
    // its owner can settle it: every list answered and none holds the order itself
    expect(await order(await act(only, "settle"))).toMatchObject({ state: "not_placed", note: "Settled by its owner: CoinSwitch listed only a rejected repeat under this id when asked" });

    // a reason that names a repeated id says so even of an order sent once; any other rejection of an order sent once is the order
    const once = await seed();
    expect((await order(await act(once, "check"))).state).toBe("unconfirmed");
    on.orderPort.findAnswers = [listed("Rejected", { rejectReason: "EC_PostOnlyWillTakeLiquidity" })];
    expect(await order(await act(once, "check"))).toMatchObject({ state: "refused", note: "CoinSwitch: EC_PostOnlyWillTakeLiquidity" });
    expect(mayBeRepeat({ attempts: 1 }, { status: "Rejected", rejectReason: null })).toBe(false);
    expect(mayBeRepeat({ attempts: 2 }, { status: "Rejected", rejectReason: null })).toBe(true);
    expect(mayBeRepeat({ attempts: 2 }, { status: "New", rejectReason: "EC_DuplicatedClOrdID" })).toBe(false);
  });

  it("HC-TR-367 'not listed' is not believed until a while after the order was sent: neither sent again nor settled before", async () => {
    const grace = on.config.previewOrders.graceMs;
    on.config.previewOrders.graceMs = 60_000;
    try {
      on.orderPort.findAnswers = [ABSENT];
      const fresh = await seed({ sentAt: new Date(Date.now() - 10_000) });
      const early = await sendAgain(fresh);
      expect(early.status).toBe(409);
      expect(await message(early)).toMatch(/^This order was sent less than 60 seconds ago, and an order just sent may not be listed yet · it can be sent again in (49|50) s$/);
      const settled = await act(fresh, "settle");
      expect(settled.status).toBe(409);
      expect(await message(settled)).toMatch(/· it can be settled in (49|50) s$/);
      expect(on.orderPort.calls).toEqual([]); // the exchange was not even asked
      expect((await rowOf(fresh)).state).toBe("unconfirmed");
      // checking is always possible, and changes no state on "not listed"
      expect((await order(await act(fresh, "check"))).state).toBe("unconfirmed");
      // a minute on, both are possible
      const aged = await seed({ sentAt: new Date(Date.now() - 61_000) });
      expect((await sendAgain(aged)).status).toBe(200);
      const other = await seed({ sentAt: new Date(Date.now() - 61_000) });
      expect((await order(await act(other, "settle"))).state).toBe("not_placed");
      // and sending again starts the wait anew
      const resent = await sendAgain(aged);
      expect(resent.status).toBe(409);
      expect(await message(resent)).toMatch(/it can be sent again in (59|60) s$/);
    } finally {
      on.config.previewOrders.graceMs = grace;
    }
    const sent = new Date(1_000_000);
    const CANCELLED = { status: "Cancelled", filledQty: "0" };
    expect(heldBack({ state: "unconfirmed", attempts: 2, sentAt: sent }, CANCELLED, 60_000, 1_010_000)).toBe(true);
    expect(heldBack({ state: "sent", attempts: 2, sentAt: sent }, CANCELLED, 60_000, 1_010_000)).toBe(true);
    expect(heldBack({ state: "resting", attempts: 2, sentAt: sent }, CANCELLED, 60_000, 1_010_000)).toBe(false); // read as listed before
    expect(heldBack({ state: "unconfirmed", attempts: 1, sentAt: sent }, CANCELLED, 60_000, 1_010_000)).toBe(false); // sent once
    expect(heldBack({ state: "unconfirmed", attempts: 2, sentAt: sent }, CANCELLED, 60_000, 1_060_000)).toBe(false); // the wait has passed
    expect(heldBack({ state: "unconfirmed", attempts: 2, sentAt: sent }, { status: "Cancelled", filledQty: "0.005" }, 60_000, 1_010_000)).toBe(false); // a fill is never held back
    expect(heldBack({ state: "unconfirmed", attempts: 2, sentAt: sent }, { status: "Filled", filledQty: "0.01" }, 60_000, 1_010_000)).toBe(false);
    expect(secondsUntilBelievable({ sentAt: new Date(1_000_000) }, 60_000, 1_000_000)).toBe(60);
    expect(secondsUntilBelievable({ sentAt: new Date(1_000_000) }, 60_000, 1_059_001)).toBe(1);
    expect(secondsUntilBelievable({ sentAt: new Date(1_000_000) }, 60_000, 1_060_000)).toBe(0);
    expect(secondsUntilBelievable({ sentAt: new Date(1_000_000) }, 0, 1_000_000)).toBe(0);
  });

  it("HC-TR-367 of two requests at work on one order the later one is refused: it cannot overwrite what the first booked, nor send a second time", async () => {
    const CHANGED = "This order was changed by another request while this one was at work · look at it again";
    // two Send agains at once: one sends, the other is refused (by the claim, or by the state the first one booked)
    const id = await seed();
    on.orderPort.findAnswers = [ABSENT, ABSENT, listed("New")];
    const both = await Promise.all([sendAgain(id), sendAgain(id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(on.orderPort.placed).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ attempts: 2, state: "resting" });
    // the claim itself: another request sent the order again between this one's read and its own send
    const claimed = await seed();
    const find = on.orderPort.find.bind(on.orderPort);
    on.orderPort.find = async (creds, o) => {
      await on.db.update(venueOrders).set({ attempts: 2, version: 1 }).where(eq(venueOrders.id, claimed));
      return find(creds, o);
    };
    on.orderPort.findAnswers = [ABSENT];
    try {
      const late = await sendAgain(claimed);
      expect(late.status).toBe(409);
      expect(await message(late)).toBe(CHANGED);
    } finally {
      delete (on.orderPort as { find?: unknown }).find;
    }
    expect(on.orderPort.placed).toHaveLength(1); // nothing more was sent
    expect(await rowOf(claimed)).toMatchObject({ attempts: 2, version: 1, state: "unconfirmed" });

    // a settle whose read found nothing, while another request books the order as resting: the settle is refused and the order stays open
    const racing = await seed();
    const real = on.orderPort.find.bind(on.orderPort);
    on.orderPort.find = async (creds, o) => {
      await on.db.update(venueOrders).set({ state: "resting", version: 7 }).where(eq(venueOrders.id, racing));
      return real(creds, o);
    };
    on.orderPort.findAnswers = [ABSENT];
    try {
      const res = await act(racing, "settle");
      expect(res.status).toBe(409);
      expect(await message(res)).toBe(CHANGED);
    } finally {
      delete (on.orderPort as { find?: unknown }).find;
    }
    expect(await rowOf(racing)).toMatchObject({ state: "resting", version: 7 });
    // every change of a row moves its version on
    const counted = await seed();
    on.orderPort.findAnswers = [listed("New")];
    await act(counted, "check");
    await act(counted, "check");
    expect((await rowOf(counted)).version).toBe(2);
  });

  it("HC-TR-367 an order is followed only with the key it was sent through: a key connected again is not accepted while an order is open, and is not used for one", async () => {
    const spare = await link(on, admin, brokerId, "Follow");
    expect((await agree(spare)).status).toBe(200);
    const open = await order(await place({ accountId: spare }));
    expect(open.state).toBe("resting");
    // the same label connected again would put another key under the order: refused while the order may be open
    const again = await on.request("/v1/credentials", { cookie: admin, json: { brokerId, label: "Follow", apiKey: CS_KEY, apiSecret: CS_SECRET } });
    expect(again.status).toBe(409);
    expect(await message(again)).toBe("An order sent through this key may still be open · check or cancel it before connecting the key again");
    await seed({ accountId: spare, state: "sent" });
    expect(await message(await on.request("/v1/credentials", { cookie: admin, json: { brokerId, label: "Follow", apiKey: CS_KEY, apiSecret: CS_SECRET } }))).toBe("2 orders sent through this key may still be open · check or cancel them before connecting the key again");
    // and were the key replaced all the same (a row changed past the routes), the order is not read, cancelled, sent again or settled with it
    await on.db.update(brokerCredentials).set({ connectedAt: new Date(Date.now() + 1000) }).where(eq(brokerCredentials.id, spare));
    on.orderPort.calls.length = 0;
    const REPLACED = "The key this order went through was connected again since · the order can no longer be followed from HapieCoin · look at it in the exchange's own app";
    for (const what of ["check", "cancel", "settle"] as const) {
      const res = await act(open.id, what);
      expect(res.status).toBe(409);
      expect(await message(res)).toBe(REPLACED);
    }
    const unconfirmed = await seed({ accountId: spare, keyConnectedAt: new Date(0) });
    expect(await message(await sendAgain(unconfirmed))).toBe(REPLACED);
    expect(on.orderPort.calls).toEqual([]);
    expect((await rowOf(open.id)).state).toBe("resting");
    // with nothing open the label can be connected again, as before
    await on.db.update(venueOrders).set({ state: "cancelled" }).where(eq(venueOrders.accountId, spare));
    expect((await on.request("/v1/credentials", { cookie: admin, json: { brokerId, label: "Follow", apiKey: CS_KEY, apiSecret: CS_SECRET } })).status).toBe(201);
  });

  it("HC-TR-367 while a request for an order is on its way nothing else is done to the order; a row left at 'sent' by a server that stopped is free again after half a minute", async () => {
    const flying = await seed({ state: "sent", sentAt: new Date() });
    const BUSY = "A request for this order is on its way to CoinSwitch · look again in a moment";
    for (const what of ["check", "cancel", "settle"] as const) {
      const res = await act(flying, what);
      expect(res.status).toBe(409);
      expect(await message(res)).toBe(BUSY);
    }
    expect(await message(await sendAgain(flying))).toBe(BUSY);
    expect(on.orderPort.calls).toEqual([]);
    expect(await rowOf(flying)).toMatchObject({ state: "sent", version: 0 });
    // half a minute on, the request has ended one way or another: the order can be asked about
    const stopped = await seed({ state: "sent", sentAt: new Date(Date.now() - IN_FLIGHT_MS - 1000) });
    expect((await order(await act(stopped, "check"))).state).toBe("resting");
    expect(inFlight({ state: "sent", sentAt: new Date(1_000_000) }, 1_000_000 + IN_FLIGHT_MS - 1)).toBe(true);
    expect(inFlight({ state: "sent", sentAt: new Date(1_000_000) }, 1_000_000 + IN_FLIGHT_MS)).toBe(false);
    expect(inFlight({ state: "unconfirmed", sentAt: new Date(1_000_000) }, 1_000_000)).toBe(false);
    // and a placement's own row says "sent" from the moment it is sent, not from when its checks began
    let checked = 0;
    const market = on.deps.venueRestFor;
    on.deps.venueRestFor = (venue) => {
      const rest = market!(venue)!;
      return { ...rest, products: async () => (await new Promise((r) => setTimeout(r, 60)), (checked = Date.now()), rest.products()) };
    };
    try {
      const placed = await order(await place());
      expect((await rowOf(placed.id)).sentAt.getTime()).toBeGreaterThanOrEqual(checked);
    } finally {
      on.deps.venueRestFor = market;
    }
  });

  it("HC-TR-367 a request that has left is never answered 'changed by another request': what it learnt is booked over the row as it stands", async () => {
    // a placement is reading its order back when another request (a Check) books the order: the placement books its own read over that, and answers it
    let bumps = 0;
    const find = on.orderPort.find.bind(on.orderPort);
    on.orderPort.find = async (creds, o) => {
      if ((bumps += 1) === 1) await on.db.update(venueOrders).set({ state: "resting", venueStatus: "New", version: 9 }).where(eq(venueOrders.id, o.clientOrderId));
      return find(creds, o);
    };
    on.orderPort.findAnswers = [listed("Filled", { filledQty: "0.01", avgFillPrice: "255" })];
    try {
      const res = await place();
      expect(res.status).toBe(201);
      const o = await order(res);
      expect(o).toMatchObject({ state: "filled", filledQty: "0.01" });
      expect((await rowOf(o.id)).version).toBe(10);
    } finally {
      delete (on.orderPort as { find?: unknown }).find;
    }
    // the answer to the placement itself arrives over a row a read already moved on: the read stands, and nothing is refused
    const place0 = on.orderPort.place.bind(on.orderPort);
    on.orderPort.place = async (creds, o) => {
      await on.db.update(venueOrders).set({ state: "resting", venueStatus: "New", note: "read by another request", version: 4 }).where(eq(venueOrders.id, o.clientOrderId));
      return place0(creds, o);
    };
    on.orderPort.findAnswers = [ABSENT];
    try {
      const res = await place();
      expect(res.status).toBe(201);
      expect(await order(res)).toMatchObject({ state: "resting", note: "read by another request" }); // not put back to "not confirmed"
    } finally {
      delete (on.orderPort as { place?: unknown }).place;
    }
    // a cancel that has left: the row changed under it, and it still books what it reads and answers 200
    const open = await seed({ state: "resting" });
    const cancel0 = on.orderPort.cancel.bind(on.orderPort);
    on.orderPort.cancel = async (creds, o) => {
      await on.db.update(venueOrders).set({ note: "touched", version: 3 }).where(eq(venueOrders.id, open));
      return cancel0(creds, o);
    };
    on.orderPort.findAnswers = [listed("Cancelled", { cancelType: "CancelByUser" })];
    try {
      const res = await act(open, "cancel");
      expect(res.status).toBe(200);
      expect(await order(res)).toMatchObject({ state: "cancelled", note: "CoinSwitch: CancelByUser" });
    } finally {
      delete (on.orderPort as { cancel?: unknown }).cancel;
    }
    // a Check whose read arrives over a changed row books it too
    const checked = await seed({ state: "resting" });
    on.orderPort.find = async (creds, o) => {
      await on.db.update(venueOrders).set({ version: 2 }).where(eq(venueOrders.id, checked));
      return find(creds, o);
    };
    on.orderPort.findAnswers = [listed("Filled", { filledQty: "0.01" })];
    try {
      expect(await order(await act(checked, "check"))).toMatchObject({ state: "filled" });
    } finally {
      delete (on.orderPort as { find?: unknown }).find;
    }
  });

  it("HC-TR-367 what a read learnt is never written over what a read that began later learnt", async () => {
    const later = (): Date => new Date(Date.now() + 5000);
    const find = on.orderPort.find.bind(on.orderPort);
    /** While this request's read is under way, another request's LATER read books `seen`. */
    const overtakenBy = (id: string, seen: Partial<typeof venueOrders.$inferInsert>) => {
      on.orderPort.find = async (creds, o) => {
        await on.db.update(venueOrders).set({ ...seen, checkedAt: later(), version: 6 }).where(eq(venueOrders.id, id));
        return find(creds, o);
      };
    };
    try {
      // a Check read "New"; a later read already booked "Filled": the order is not put back to resting
      const a = await seed({ state: "resting" });
      overtakenBy(a, { state: "filled", venueStatus: "Filled", filledQty: "0.01" });
      on.orderPort.findAnswers = [listed("New")];
      expect(await order(await act(a, "check"))).toMatchObject({ state: "filled", venueStatus: "Filled", filledQty: "0.01" });
      expect((await rowOf(a)).version).toBe(6); // nothing was written
      // a Check found nothing; a later read already found the order: "does not list this order" is not written over it
      const b = await seed();
      overtakenBy(b, { state: "resting", venueStatus: "New", note: null });
      on.orderPort.findAnswers = [ABSENT];
      expect(await order(await act(b, "check"))).toMatchObject({ state: "resting", note: null });
      // a cancel's read-back found the order still open; a later read already booked it cancelled
      const c = await seed({ state: "resting" });
      overtakenBy(c, { state: "cancelled", venueStatus: "Cancelled", note: "read later" });
      on.orderPort.findAnswers = [listed("New")];
      expect(await order(await act(c, "cancel"))).toMatchObject({ state: "cancelled", note: "read later" });
      // the same, where the later read left the order open and said something of its own: the cancel's sentence is not written over it
      const c2 = await seed({ state: "resting" });
      overtakenBy(c2, { state: "resting", venueStatus: "PartiallyFilled", note: "read later" });
      on.orderPort.findAnswers = [listed("New")];
      expect(await order(await act(c2, "cancel"))).toMatchObject({ state: "resting", venueStatus: "PartiallyFilled", note: "read later" });
      // Send again's own read found the order; a later read already booked more
      const d = await seed();
      overtakenBy(d, { state: "filled", venueStatus: "Filled", note: "read later" });
      on.orderPort.findAnswers = [listed("New")];
      expect(await order(await sendAgain(d))).toMatchObject({ state: "filled", note: "read later", attempts: 1 });
      // a placement's read-back found nothing; a later read already found the order
      on.orderPort.find = async (creds, o) => {
        await on.db.update(venueOrders).set({ state: "resting", venueStatus: "New", note: null, checkedAt: later(), version: 6 }).where(eq(venueOrders.id, o.clientOrderId));
        return find(creds, o);
      };
      on.orderPort.findAnswers = [ABSENT];
      expect(await order(await place())).toMatchObject({ state: "resting", note: null });
      // and where the later read left it not confirmed with a word of its own, "not listed yet" is not written over that
      on.orderPort.find = async (creds, o) => {
        await on.db.update(venueOrders).set({ note: "read later", checkedAt: later(), version: 6 }).where(eq(venueOrders.id, o.clientOrderId));
        return find(creds, o);
      };
      on.now.value += 61_000;
      expect(await order(await place())).toMatchObject({ state: "unconfirmed", note: "read later" });
      on.orderPort.findAnswers = [UNREADABLE];
      expect(await order(await place())).toMatchObject({ state: "unconfirmed", note: "read later" });
    } finally {
      delete (on.orderPort as { find?: unknown }).find;
    }
    expect(readSince({ checkedAt: null }, new Date(5))).toBe(false);
    expect(readSince({ checkedAt: new Date(5) }, new Date(5))).toBe(false);
    expect(readSince({ checkedAt: new Date(6) }, new Date(5))).toBe(true);
    // and a read is stamped with the moment it began, not the moment it was written
    const e = await seed({ state: "resting" });
    let entered = 0;
    on.orderPort.find = async (creds, o) => ((entered = Date.now()), await new Promise((r) => setTimeout(r, 40)), find(creds, o));
    on.orderPort.findAnswers = [listed("New")];
    try {
      const checked = await order(await act(e, "check"));
      expect(new Date(checked.checkedAt!).getTime()).toBeLessThanOrEqual(entered); // 40 ms before it was written
    } finally {
      delete (on.orderPort as { find?: unknown }).find;
    }
  });

  it("HC-TR-366 a cancel says 'still open' only of an order its read did not show closed; and it looks at the order once more before it leaves", async () => {
    // the read shows a closed row that is not this order: the row stays open for THAT reason, which is what it says
    const other = await seed({ state: "resting" });
    on.orderPort.findAnswers = [listed("Cancelled", { side: "sell" })];
    const kept = await order(await act(other, "cancel"));
    expect(kept).toMatchObject({ state: "resting", note: `A cancel was sent and CoinSwitch took it · CoinSwitch lists an order under this id that is not this order (sell ${SYMBOL}) · nothing is changed` });
    // the same of an OPEN row that is not this order, and of a state with no name here: "still lists the order as open" is said only of this order read as open
    const open = await seed({ state: "resting" });
    on.orderPort.findAnswers = [listed("New", { side: "sell" })];
    expect((await order(await act(open, "cancel"))).note).toBe(`A cancel was sent and CoinSwitch took it · CoinSwitch lists an order under this id that is not this order (sell ${SYMBOL}) · nothing is changed`);
    const odd = await seed({ state: "resting" });
    on.orderPort.findAnswers = [listed("Untriggered")];
    expect((await order(await act(odd, "cancel"))).note).toBe('A cancel was sent and CoinSwitch took it · CoinSwitch reports this order as "Untriggered", a state HapieCoin has no name for');
    // between the first look and the send another request closed the order, or began to send it again: no cancel leaves
    const closed = await seed({ state: "resting" });
    let looks = 0;
    const limiter = on.rateStore.consume.bind(on.rateStore);
    on.rateStore.consume = async (...args: Parameters<typeof limiter>) => {
      // the order budget is taken after the first look at the order and before the second
      if (String(args[0]).startsWith("order:") && (looks += 1) === 1) await on.db.update(venueOrders).set({ state: "filled", version: 2 }).where(eq(venueOrders.id, closed));
      return limiter(...args);
    };
    try {
      on.orderPort.calls.length = 0;
      const res = await act(closed, "cancel");
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("This order is closed · there is nothing to cancel");
      expect(looks).toBe(1); // it was the second look that refused
      const flying = await seed({ state: "unconfirmed" });
      looks = 0;
      on.rateStore.consume = async (...args: Parameters<typeof limiter>) => {
        if (String(args[0]).startsWith("order:") && (looks += 1) === 1) await on.db.update(venueOrders).set({ state: "sent", sentAt: new Date(), version: 2 }).where(eq(venueOrders.id, flying));
        return limiter(...args);
      };
      const busy = await act(flying, "cancel");
      expect(busy.status).toBe(409);
      expect(await message(busy)).toBe("A request for this order is on its way to CoinSwitch · look again in a moment");
      expect(on.orderPort.calls).toEqual([]);
    } finally {
      delete (on.rateStore as { consume?: unknown }).consume;
    }
  });

  it("HC-TR-367 an order placed through the route is held to the wait like any other: not settled and not sent again while it may simply not be listed yet", async () => {
    const grace = on.config.previewOrders.graceMs;
    on.config.previewOrders.graceMs = 60_000;
    try {
      on.orderPort.placeAnswers = [{ status: "unknown", reason: "CoinSwitch did not answer; the request may have reached it" }];
      on.orderPort.findAnswers = [ABSENT];
      const lost = await order(await place());
      expect(lost.state).toBe("unconfirmed");
      on.orderPort.calls.length = 0;
      const settle = await act(lost.id, "settle");
      expect(settle.status).toBe(409);
      expect(await message(settle)).toMatch(/· it can be settled in (5[5-9]|60) s$/);
      const again = await sendAgain(lost.id);
      expect(again.status).toBe(409);
      expect(await message(again)).toMatch(/· it can be sent again in (5[5-9]|60) s$/);
      expect(on.orderPort.calls).toEqual([]);

      // an order sent AGAIN a moment ago: a row that would close it with nothing filled may be the first request's, listed late
      const resent = await seed({ attempts: 2, sentAt: new Date(Date.now() - 10_000) });
      on.orderPort.findAnswers = [listed("Cancelled", { cancelType: "CancelByUser" })];
      const held = await order(await act(resent, "check"));
      expect(held).toMatchObject({ state: "unconfirmed", venueStatus: "Cancelled" });
      expect(held.note).toMatch(/^CoinSwitch lists this order as Cancelled, but it was sent again a moment ago and that request may not be listed yet · check again in (49|50) s$/);
      // an open or a filled row is believed at once: it is an order that exists
      on.orderPort.findAnswers = [listed("New")];
      expect((await order(await act(resent, "check"))).state).toBe("resting");
      // an order sent once is closed by such a row at once, and one sent again is after the wait
      const once = await seed({ attempts: 1, sentAt: new Date(Date.now() - 10_000) });
      on.orderPort.findAnswers = [listed("Cancelled", { cancelType: "CancelByUser" })];
      expect((await order(await act(once, "check"))).state).toBe("cancelled");
      const later = await seed({ attempts: 2, sentAt: new Date(Date.now() - 61_000) });
      expect((await order(await act(later, "check"))).state).toBe("cancelled");
      // and an order already read as resting is never held back: its owner cancels it within the wait, and the cancel is believed at once
      on.now.value += 61_000;
      const resting = await seed({ state: "resting", attempts: 2, sentAt: new Date(Date.now() - 10_000) });
      on.orderPort.findAnswers = [listed("Cancelled", { cancelType: "CancelByUser" })];
      expect(await order(await act(resting, "cancel"))).toMatchObject({ state: "cancelled", venueStatus: "Cancelled", note: "CoinSwitch: CancelByUser" });
      // a cancel of an order that is held back (sent again, never read as listed): the answer says the cancel was taken, and why the order is not closed yet
      on.now.value += 61_000;
      const unread = await seed({ attempts: 2, sentAt: new Date(Date.now() - 10_000) });
      on.orderPort.findAnswers = [listed("Cancelled", { cancelType: "CancelByUser" })];
      const heldOrder = await order(await act(unread, "cancel"));
      expect(heldOrder.state).toBe("unconfirmed");
      expect(heldOrder.note).toMatch(/^A cancel was sent and CoinSwitch took it · CoinSwitch lists this order as Cancelled, but it was sent again a moment ago and that request may not be listed yet · check again in (49|50) s$/);
      // a placement's own reads go on past a row that is held back: the request just sent may still come to be listed
      const onward = await seed({ attempts: 1, sentAt: new Date(Date.now() - 61_000) });
      waits.length = 0;
      on.orderPort.findAnswers = [ABSENT, listed("Cancelled"), listed("Cancelled"), listed("New")];
      expect(await order(await sendAgain(onward))).toMatchObject({ state: "resting", attempts: 2 });
      expect(waits).toEqual(READ_BACK_WAITS_MS.slice(0, 3));
    } finally {
      on.config.previewOrders.graceMs = grace;
    }
  });

  it("HC-TR-367 a key removed or connected again while a placement was being checked: the row is taken back and nothing is sent", async () => {
    const before = (await on.db.select().from(brokerCredentials).where(eq(brokerCredentials.id, accountId)))[0]!.connectedAt;
    const market = on.deps.venueRestFor;
    on.deps.venueRestFor = (venue) => {
      const rest = market!(venue)!;
      return { ...rest, products: async () => (await on.db.update(brokerCredentials).set({ connectedAt: new Date(before.getTime() + 5000) }).where(eq(brokerCredentials.id, accountId)), rest.products()) };
    };
    try {
      const res = await place();
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("The key was removed or connected again while this order was being checked · nothing was sent");
    } finally {
      on.deps.venueRestFor = market;
      await on.db.update(brokerCredentials).set({ connectedAt: before }).where(eq(brokerCredentials.id, accountId));
    }
    await nothingSent();
    // removed outright: the row cannot even be written, and the answer is the same sentence, not a fault
    const gone = await link(on, admin, brokerId, "Gone");
    expect((await agree(gone)).status).toBe(200);
    on.deps.venueRestFor = (venue) => {
      const rest = market!(venue)!;
      return { ...rest, products: async () => (await on.db.delete(brokerCredentials).where(eq(brokerCredentials.id, gone)), rest.products()) };
    };
    try {
      const res = await place({ accountId: gone });
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("The key was removed or connected again while this order was being checked · nothing was sent");
    } finally {
      on.deps.venueRestFor = market;
    }
    await nothingSent();
  });

  it("HC-TR-367 whatever stops a request between its row and its sending takes the row back, and gives a claim to send again back", async () => {
    const fail = new Error("the audit log is not there");
    const insert = on.db.insert.bind(on.db);
    const failingAudit = () => {
      (on.db as { insert: unknown }).insert = (table: Parameters<typeof insert>[0]) => {
        if (table === auditLog) throw fail;
        return insert(table);
      };
    };
    failingAudit();
    try {
      expect((await place()).status).toBe(500);
      await nothingSent(); // no row says an order might exist
      const firstSent = new Date(Date.now() - 300_000);
      const id = await seed({ sentAt: firstSent });
      on.orderPort.findAnswers = [ABSENT];
      expect((await sendAgain(id)).status).toBe(500);
      expect(on.orderPort.placed).toEqual([]);
      // the claim was given back: not "sent", the send not used up, and the wait still counted from the send that did happen
      expect(await rowOf(id)).toMatchObject({ state: "unconfirmed", attempts: 1, sentAt: firstSent });
    } finally {
      delete (on.db as { insert?: unknown }).insert;
    }
  });

  it("HC-TR-367 an order the exchange lists is not sent again, and one it cannot be asked about is not either", async () => {
    const id = await seed();
    on.orderPort.findAnswers = [listed("New")];
    expect(await order(await sendAgain(id))).toMatchObject({ state: "resting", attempts: 1, note: "Not sent again: CoinSwitch lists this order" });
    const closed = await seed();
    on.orderPort.findAnswers = [listed("Cancelled", { cancelType: "CancelByUser" })];
    expect(await order(await sendAgain(closed))).toMatchObject({ state: "cancelled", note: "Not sent again: CoinSwitch lists this order · CoinSwitch: CancelByUser" });

    const blind = await seed();
    on.orderPort.findAnswers = [UNREADABLE];
    const res = await sendAgain(blind);
    expect(res.status).toBe(503);
    expect(await message(res)).toBe("CoinSwitch could not be asked whether it holds this order: CoinSwitch did not answer · it is not sent again");
    expect(on.orderPort.placed).toEqual([]);
    expect((await rowOf(blind)).attempts).toBe(1);
  });

  it("HC-TR-367 an order sent again and refused stays not confirmed: the refusal says nothing of the first request", async () => {
    const id = await seed();
    on.orderPort.findAnswers = [ABSENT];
    on.orderPort.placeAnswers = [{ status: "refused", code: "110007", message: "CoinSwitch refused the request: the available balance is not enough (code 110007)", repeat: false }];
    expect(await order(await sendAgain(id))).toMatchObject({ state: "unconfirmed", attempts: 2, note: "Sent again and refused: CoinSwitch refused the request: the available balance is not enough (code 110007) · the first request is still not confirmed" });
    // the claim marks the row as read at the moment of the send, so that a read begun before it is not written over it
    const claimed = await rowOf(id);
    expect(claimed.checkedAt?.getTime()).toBe(claimed.sentAt.getTime());
    expect(Date.now() - claimed.sentAt.getTime()).toBeLessThan(10_000);
  });

  it("HC-TR-367 Send again is for an order that is not confirmed only, at most three sends in all, and under the checks of a new order", async () => {
    on.orderPort.findAnswers = [ABSENT];
    for (const state of ["resting", "filled", "cancelled", "refused", "not_placed", "unlisted"] as const) {
      const res = await sendAgain(await seed({ state }));
      expect(res.status).toBe(409);
      expect(await message(res)).toBe("Only an order that is not confirmed can be sent again");
    }
    const worn = await sendAgain(await seed({ attempts: MAX_ORDER_ATTEMPTS }));
    expect(worn.status).toBe(409);
    expect(await message(worn)).toBe("This order was sent 3 times, the most for one order · look in CoinSwitch's own app, then mark it as not placed");
    expect((await sendAgain(await seed({ state: "sent", attempts: MAX_ORDER_ATTEMPTS - 1 }))).status).toBe(200);
    expect(on.orderPort.placed).toHaveLength(1);
    on.orderPort.placed.length = 0;

    // the market moved above the order's price band, or the exchange's smallest order changed: it is not sent again
    on.market.quotes = [{ ...QUOTE, ask: "200" }];
    const moved = await sendAgain(await seed());
    expect(moved.status).toBe(400);
    expect(await message(moved)).toBe("255 is more than 5 % above the best ask (200) · a buy is not sent that far above the market");
    on.market.quotes = [QUOTE];
    on.market.instruments = [{ ...INSTRUMENT, minOrderQty: "0.02" }];
    const resized = await sendAgain(await seed());
    expect(resized.status).toBe(409);
    expect(await message(resized)).toBe(`CoinSwitch's smallest order for ${SYMBOL} is now 0.02, not 0.01 · this order is not sent again`);
    // nor through a key its owner has not agreed for
    on.market.instruments = [INSTRUMENT];
    await on.db.delete(venueOrderConsents);
    expect(await message(await sendAgain(await seed()))).toBe(NOT_AGREED);
    expect(on.orderPort.placed).toEqual([]);
    expect((await sendAgain("hc_nobody")).status).toBe(404);
  });

  it("HC-TR-367 Mark as not placed is refused unless a read just found nothing", async () => {
    // the exchange lists it: it is shown as it stands, and not settled
    const exists = await seed();
    on.orderPort.findAnswers = [listed("New")];
    const res = await act(exists, "settle");
    expect(res.status).toBe(409);
    expect(await message(res)).toBe("CoinSwitch lists this order (New) · it is shown as it stands, not settled");
    expect(await rowOf(exists)).toMatchObject({ state: "resting", venueStatus: "New" });
    // the exchange could not be asked: nothing is settled on a guess
    const blind = await seed();
    on.orderPort.findAnswers = [UNREADABLE];
    const unread = await act(blind, "settle");
    expect(unread.status).toBe(503);
    expect(await message(unread)).toBe("CoinSwitch could not be asked about this order: CoinSwitch did not answer · it is not settled on a guess");
    expect((await rowOf(blind)).state).toBe("unconfirmed");

    // a read that found nothing: its owner settles it, and the row says who did and on what
    on.orderPort.findAnswers = [ABSENT];
    expect(await order(await act(blind, "settle"))).toMatchObject({ state: "not_placed", note: "Settled by its owner: CoinSwitch listed no such order when asked" });
    const sentOnly = await seed({ state: "sent" });
    expect((await order(await act(sentOnly, "settle"))).state).toBe("not_placed");
    // an order read as open once and listed no more is not called "not placed": how it closed is not known here
    const vanished = await seed({ state: "resting" });
    expect(await order(await act(vanished, "settle"))).toMatchObject({ state: "unlisted", note: "Settled by its owner: CoinSwitch listed it as open before and lists it no more. How it closed is not known here" });
    expect((await on.db.select().from(auditLog).where(eq(auditLog.target, `venue_order:${vanished}`)))[0]).toMatchObject({ action: "preview_order.settle", before: { state: "resting" }, after: { state: "unlisted" } });
    // and only an open order is settled
    const closed = await act(vanished, "settle");
    expect(closed.status).toBe(409);
    expect(await message(closed)).toBe("This order is closed · there is nothing to settle");
  });
});

describe("HC-SH-157 the agreement that lets a key connected to read an account be used for orders (ADR-181)", () => {
  it("HC-SH-157 the agreement is given with the typed word for one key, says what is agreed to, and is recorded", async () => {
    await on.db.delete(venueOrderConsents);
    const before = await consent();
    expect(before).toEqual({ accountId, venue: "coinswitch", possible: true, agreedAt: null, words: "I agree that HapieCoin uses this CoinSwitch key to place and cancel orders on CoinSwitch, with real money, when I ask it to. Until now this key only read the account." });
    for (const body of [{}, { confirm: "yes" }]) {
      const res = await agree(accountId, admin, body);
      expect(res.status).toBe(400);
      expect(await message(res)).toBe("Type LIVE to confirm a real order");
    }
    expect((await consent()).agreedAt).toBeNull();
    const res = await agree();
    expect(res.status).toBe(200);
    const after = OrderConsent.parse(await json(res));
    expect(after.agreedAt).not.toBeNull();
    const audit = (await on.db.select().from(auditLog).where(eq(auditLog.target, `credential:${accountId}`))).filter((a) => a.action === "preview_order.consent.agree").at(-1)!;
    expect(audit).toMatchObject({ actorId: adminId, after: { venue: "coinswitch", words: before.words } });
    expect((await on.request("/v1/credentials/crd_nobody/order-consent", { cookie: admin, json: { confirm: "LIVE" } })).status).toBe(404);
  });

  it("HC-SH-157 with the authenticator on, agreeing needs its code", async () => {
    await on.db.delete(venueOrderConsents);
    await on.db.update(users).set({ twoFactorEnabled: true }).where(eq(users.id, adminId));
    try {
      const res = await agree();
      expect(res.status).toBe(403);
      expect((await json<{ code: string }>(res)).code).toBe("SECOND_FACTOR_REQUIRED");
      expect(await on.db.select().from(venueOrderConsents)).toEqual([]);
    } finally {
      await on.db.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, adminId));
    }
  });

  it("HC-SH-157 the agreement is withdrawn at will, but not while an order sent through the key may still be open; nor is such a key removed", async () => {
    const spare = await link(on, admin, brokerId, "Spare");
    expect((await agree(spare)).status).toBe(200);
    const first = await order(await place({ accountId: spare }));
    const withdraw = () => on.request(`/v1/credentials/${spare}/order-consent`, { cookie: admin, method: "DELETE" });
    const remove = () => on.request(`/v1/credentials/${spare}`, { cookie: admin, method: "DELETE" });
    const ONE = "An order sent through this key may still be open · check or cancel it first";
    expect(await message(await withdraw())).toBe(ONE);
    expect(await message(await remove())).toBe(ONE);
    await seed({ accountId: spare, state: "sent" });
    const TWO = "2 orders sent through this key may still be open · check or cancel them first";
    const refused = await withdraw();
    expect(refused.status).toBe(409);
    expect(await message(refused)).toBe(TWO);
    const kept = await remove();
    expect(kept.status).toBe(409);
    expect(await message(kept)).toBe(TWO);
    expect((await consent(spare)).agreedAt).not.toBeNull();

    // once nothing is open: withdrawn, and the key reads the account again and nothing else
    await on.db.update(venueOrders).set({ state: "cancelled" }).where(eq(venueOrders.accountId, spare));
    const gone = await withdraw();
    expect(gone.status).toBe(200);
    expect(OrderConsent.parse(await json(gone)).agreedAt).toBeNull();
    expect((await on.db.select().from(auditLog).where(eq(auditLog.target, `credential:${spare}`))).map((a) => a.action)).toContain("preview_order.consent.withdraw");
    expect((await withdraw()).status).toBe(200); // withdrawn already: nothing to do, and no second record
    expect((await on.db.select().from(auditLog).where(eq(auditLog.target, `credential:${spare}`))).filter((a) => a.action === "preview_order.consent.withdraw")).toHaveLength(1);
    expect((await place({ accountId: spare })).status).toBe(409);

    // the key removed: its agreement goes with it, and its orders are kept without it
    expect((await agree(spare)).status).toBe(200);
    expect((await remove()).status).toBe(204);
    expect(await on.db.select().from(venueOrderConsents).where(eq(venueOrderConsents.credentialId, spare))).toEqual([]);
    expect(await rowOf(first.id)).toMatchObject({ accountId: null, state: "cancelled" });
  });
});

describe("HC-TR-368 the checks of one order, by themselves (ADR-181)", () => {
  it("HC-TR-368 money and steps are reckoned in whole numbers, never in floating point", () => {
    expect(mulDecimal("0.1", "0.2")).toBe("0.02");
    expect(mulDecimal("1005", "0.01")).toBe("10.05");
    expect(mulDecimal("255", "100")).toBe("25500");
    expect(mulDecimal("0", "12.5")).toBe("0");
    expect(mulDecimal("0.001", "0.001")).toBe("0.000001");
    expect(onTick("0.3", "0.1")).toBe(true);
    expect(onTick("255", "5")).toBe(true);
    expect(onTick("255.5", "5")).toBe(false);
    expect(onTick("0.15", "0.1")).toBe(false);
    expect(onTick("7", "0")).toBe(false);
    // the band of a price runs from its lowest price up to, not including, its highest
    expect(tickOf(INSTRUMENT, "99.9")).toBe("1");
    expect(tickOf(INSTRUMENT, "100")).toBe("5");
    expect(tickOf({ tickSize: "0.5" }, "12")).toBe("0.5");
    expect(tickOf({ tickSize: "0" }, "12")).toBeNull();
    expect(tickOf({ tickSize: "1", tickSteps: [{ min: "10", max: "20", tickSize: "1" }] }, "5")).toBeNull();
    expect(tickOf({ tickSize: "1", tickSteps: [{ min: "10", max: "20", tickSize: "1" }] }, "20")).toBeNull();
    expect(tickOf({ tickSize: "1", tickSteps: [{ min: "0", max: null, tickSize: "-1" }] }, "5")).toBeNull();
  });

  it("HC-TR-368 a sell is checked for its option, size and step, and not for the market or the limit; a limit that is no number refuses a buy", () => {
    const base = { label: "CoinSwitch", symbol: SYMBOL, price: "5000", instrument: INSTRUMENT, quote: QUOTE, limits: { maxPremium: 10, bandPct: 5 } };
    // far above the market and far above the cost limit: a sell only closes, and is bounded from below alone
    expect(checkOrder({ ...base, side: "sell" })).toEqual({ ok: true, qty: "0.01" });
    expect(checkOrder({ ...base, side: "sell", price: "5001" })).toEqual({ ok: false, message: `5001 is not on the price step of ${SYMBOL} (5)` });
    expect(checkOrder({ ...base, side: "sell", quote: undefined })).toEqual({ ok: false, message: `CoinSwitch shows no price for ${SYMBOL} right now, so a sell cannot be checked and is not sent` });
    expect(checkOrder({ ...base, side: "sell", price: "228" })).toEqual({ ok: false, message: `228 is not on the price step of ${SYMBOL} (5)` });
    expect(checkOrder({ ...base, side: "sell", price: "225" }).ok).toBe(false);
    expect(checkOrder({ ...base, side: "sell", price: "230" }).ok).toBe(true);
    expect(checkOrder({ ...base, side: "buy", price: "255", quote: QUOTE, limits: { maxPremium: Number.NaN, bandPct: 5 } })).toEqual({ ok: false, message: "This order would cost 2.55 USDT, above the limit of NaN USDT for one order" });
    expect(checkOrder({ ...base, side: "buy", price: "255", quote: QUOTE })).toEqual({ ok: true, qty: "0.01" });
  });

  it("HC-TR-366 the reads after a request stop at the first answer that will do, and give the last one otherwise", async () => {
    const answers: FindOrderAnswer[] = [ABSENT, UNREADABLE, listed("New"), listed("Filled")];
    const slept: number[] = [];
    const sleep = (ms: number) => {
      slept.push(ms);
      return Promise.resolve();
    };
    const read = await readBack(() => Promise.resolve(answers.shift()!), sleep, [1, 2, 3, 4], (a) => a.status === "found");
    expect(read).toMatchObject({ status: "found", order: { status: "New" } });
    expect(slept).toEqual([1, 2, 3]);
    expect(await readBack(() => Promise.resolve(ABSENT), sleep, [], () => true)).toEqual({ status: "unreadable", reason: "it was not asked" });
    // what a found row becomes does not depend on the clock of the caller
    const at = new Date("2027-01-04T09:30:00.000Z");
    // a slow exchange: the first read is always made, and no further one is begun once the budget is spent
    let clock = 0;
    const slow: FindOrderAnswer[] = [ABSENT, ABSENT, ABSENT, ABSENT];
    let asked = 0;
    const slowFind = () => {
      asked += 1;
      clock += 12_000;
      return Promise.resolve(slow.shift()!);
    };
    expect(await readBack(slowFind, () => Promise.resolve(), READ_BACK_WAITS_MS, () => false, () => clock)).toEqual(ABSENT);
    expect(asked).toBe(2); // 12 s, 24 s: past the budget of 20 s before a third
    expect(READ_BACK_BUDGET_MS).toBe(20_000);
    expect(foundPatch({ state: "unconfirmed", symbol: SYMBOL, side: "buy", attempts: 1, sentAt: at }, listed("Filled", { filledQty: "0.01", avgFillPrice: "254", fee: "0.0003" }), "CoinSwitch", at, 60_000)).toEqual({ state: "filled", venueOrderId: "cs-1", venueStatus: "Filled", filledQty: "0.01", avgFillPrice: "254", fee: "0.0003", note: null, lastRow: { orderStatus: "Filled", as: "it came" }, checkedAt: at });
  });
});
