// ADR-182 (HC-TR-369, HC-SH-158): what the order ticket is told before anything is sent. Two reads and nothing else:
// the venues on which this user could place single orders (`orderable`), and one order as it would be checked (the
// ticket). The ticket sends nothing to the order port and reads no account; and it never says yes to what a placement
// would refuse, because its verdict is the placement's own check.
import { PREVIEW_ORDER_MAX_SENDS, PreviewOrderList, PreviewOrderTicket, ReadOnlyAccountList } from "@hapiecoin/schema";
import type { Instrument, Quote } from "@hapiecoin/venues";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { users, venueOrders } from "./db/schema.js";
import { IN_FLIGHT_MS, MAX_ORDER_ATTEMPTS, orderableVenues, ticketTerms } from "./preview-orders.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";

// RFC 8032 test vector 1: a published key pair, not anybody's key
const CS_KEY = "cs-key-0000abcd";
const CS_SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const CS_BROKER = { name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", venue: "coinswitch" };
const SYMBOL = "BTC-24SEP27-46000-C-USDT";
const INSTRUMENT: Instrument = { venue: "coinswitch", id: 7001, symbol: SYMBOL, kind: "call", underlying: "BTC", quoteAsset: "USDT", settlingAsset: "USDT", strike: "46000", expiryCode: "240927", expiryDate: "2027-09-24", settlementTime: "2027-09-24T08:00:00.000Z", contractValue: "1", tickSize: "1", tickSteps: [{ min: "0", max: "100", tickSize: "1" }, { min: "100", max: null, tickSize: "5" }], minOrderQty: "0.01", state: "live", tradingStatus: "operational" };
const PUT: Instrument = { ...INSTRUMENT, id: 7002, symbol: "BTC-24SEP27-46000-P-USDT", kind: "put" };
const QUOTE: Quote = { venue: "coinswitch", symbol: SYMBOL, instrumentId: 7001, mark: "250", bid: "240", ask: "260", bidSize: "1", askSize: "1", markIv: 0.5, bidIv: null, askIv: null, greeks: null, oi: null, oiContracts: null, volume: null, spot: "45000", venueTs: 1, receivedAt: 1 };
const LIMITS = { maxPremium: "10", maxPerDay: 10, usedToday: 0, bandPct: 5 };
const NOT_AGREED = "This key was connected to read the account · agree first that it may place orders on CoinSwitch";

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const message = async (res: Response): Promise<string> => (await json<{ message: string }>(res)).message;

let on: TestApp;
let off: TestApp;
let admin: string;
let adminId: string;
let customer: string;
let accountId: string;
let named = 0;

const meOf = async (app: TestApp, cookie: string): Promise<string> => (await json<{ id: string }>(await app.request("/v1/me", { cookie }))).id;
const brokerOn = async (app: TestApp, cookie: string): Promise<string> => (await json<{ id: string }>(await app.request("/v1/brokers", { cookie, json: CS_BROKER }))).id;
const link = async (app: TestApp, cookie: string, broker: string): Promise<string> => (await json<{ id: string }>(await app.request("/v1/credentials", { cookie, json: { brokerId: broker, label: "Main", apiKey: CS_KEY, apiSecret: CS_SECRET } }))).id;
const agree = (id = accountId) => on.request(`/v1/credentials/${id}/order-consent`, { cookie: admin, json: { confirm: "LIVE" } });
const ask = (query: Record<string, string>, cookie = admin, app = on) => app.request(`/v1/preview-orders/ticket?${new URLSearchParams(query).toString()}`, { cookie });
/** The ticket for the option by its own name, a buy unless said otherwise. */
const ticket = async (more: Record<string, string> = {}): Promise<PreviewOrderTicket> => {
  const res = await ask({ accountId, symbol: SYMBOL, side: "buy", ...more });
  expect(res.status).toBe(200);
  return PreviewOrderTicket.parse(await res.json());
};
const place = (more: Record<string, unknown> = {}) => on.request("/v1/preview-orders", { cookie: admin, json: { accountId, symbol: SYMBOL, side: "buy", price: "255", confirm: "LIVE", idempotencyKey: `ticket-request-${(named += 1)}`, ...more } });
const readOnly = async (app: TestApp, cookie: string): Promise<ReadOnlyAccountList> => ReadOnlyAccountList.parse(await json(await app.request("/v1/credentials/read-only", { cookie })));

beforeAll(async () => {
  on = await createTestApp({ API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch", PREVIEW_ORDER_VENUES: "coinswitch" });
  off = await createTestApp({ API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" });
  admin = await on.adminCookie();
  adminId = await meOf(on, admin);
  customer = (await on.signUp("ticket-customer@hapiecoin.test")).cookie;
  accountId = await link(on, admin, await brokerOn(on, admin));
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
  on.orderPort.findAnswers = [{ status: "absent" }];
  on.market.instruments = [INSTRUMENT, PUT];
  on.market.quotes = [QUOTE];
  on.market.down = false;
  on.accountReader.positions = [];
  on.accountReader.failure = null;
  on.accountReader.calls.length = 0;
  on.deps.previewOrderSleep = () => Promise.resolve();
  expect((await agree()).status).toBe(200);
});

describe("HC-SH-158 the venues on which single orders could be placed (ADR-182)", () => {
  it("HC-SH-158 orderable names the exchange for an admin on a server that names it, and nobody and nowhere else", async () => {
    expect((await readOnly(on, admin)).orderable).toEqual(["coinswitch"]);
    expect((await readOnly(on, customer)).orderable).toEqual([]);
    const offAdmin = await off.adminCookie();
    expect(await readOnly(off, offAdmin)).toEqual({ items: [], linkable: ["coinswitch"], orderable: [] });
    expect(orderableVenues(on.deps, { role: "admin" })).toEqual(["coinswitch"]);
    expect(orderableVenues(on.deps, { role: "user" })).toEqual([]);
    expect(orderableVenues(off.deps, { role: "admin" })).toEqual([]);
    // a server from before the field sends none, and that reads as none
    expect(ReadOnlyAccountList.parse({ items: [], linkable: ["coinswitch"] }).orderable).toEqual([]);
  });
});

describe("HC-TR-370 what a screen counts down from is the server's (ADR-182)", () => {
  it("HC-TR-370 an order says when it was last sent, and the list carries the server's two waits and its limit on sends", async () => {
    const placed = new Date(Date.now() - 600_000);
    const sent = new Date(Date.now() - 20_000);
    await on.db.insert(venueOrders).values({ id: "hc_waits_1", userId: adminId, accountId, keyConnectedAt: new Date(0), idempotencyKey: "waits-1", venue: "coinswitch", symbol: SYMBOL, side: "buy", qty: "0.01", limitPrice: "255", reduceOnly: false, state: "unconfirmed", attempts: 2, createdAt: placed, sentAt: sent });
    const grace = on.config.previewOrders.graceMs;
    on.config.previewOrders.graceMs = 45_000;
    try {
      const list = PreviewOrderList.parse(await json(await on.request("/v1/preview-orders", { cookie: admin })));
      expect(list.limits).toEqual({ maxPremium: "10", maxPerDay: 10, usedToday: 1, waitMs: 45_000, inFlightMs: IN_FLIGHT_MS });
      // the time of the last send, not the time the order was made: an order sent again waits from its last send
      expect(list.items.map((o) => [o.sentAt, o.createdAt])).toEqual([[sent.toISOString(), placed.toISOString()]]);
    } finally {
      on.config.previewOrders.graceMs = grace;
    }
    expect(MAX_ORDER_ATTEMPTS).toBe(PREVIEW_ORDER_MAX_SENDS);
    expect(PREVIEW_ORDER_MAX_SENDS).toBe(3);
  });
});

describe("HC-TR-369 one order as it would be checked, before anything is sent (ADR-182)", () => {
  it("HC-TR-369 the ticket gives the size, the step, the market, the bound and the cost; it sends nothing and reads no account", async () => {
    const t = await ticket({ price: "255" });
    expect(t).toEqual({ accountId, venue: "coinswitch", side: "buy", symbol: SYMBOL, qty: "0.01", sizeAsset: "BTC", quoteAsset: "USDT", bid: "240", ask: "260", mark: "250", price: "255", tick: "5", bound: { price: "273", from: "best ask" }, cost: "2.55", limits: LIMITS, agreed: true, refusal: null, realMoney: true, readAt: t.readAt });
    // a sell: held against the best bid, and the position is NOT asked about here
    on.accountReader.positions = [];
    const s = await ticket({ side: "sell", price: "240" });
    expect([s.bound, s.cost, s.refusal]).toEqual([{ price: "228", from: "best bid" }, "2.4", null]);
    on.market.quotes = [{ ...QUOTE, bid: null, ask: null }];
    expect((await ticket({ side: "sell", price: "240" })).bound).toEqual({ price: "237.5", from: "mark" });
    expect((await ticket({ price: "255" })).bound).toEqual({ price: "262.5", from: "mark" });
    expect([(await ticket()).bid, (await ticket()).ask]).toEqual([null, null]);
    expect(on.orderPort.calls).toEqual([]);
    expect(on.accountReader.calls).toEqual([]);
    expect(await on.db.select().from(venueOrders)).toEqual([]);
  });

  it("HC-TR-369 with no price typed yet only the option and its size are checked, and the step is the market's", async () => {
    const t = await ticket();
    expect([t.price, t.cost, t.tick, t.refusal, t.qty]).toEqual([null, null, "5", null, "0.01"]);
    on.market.quotes = [{ ...QUOTE, ask: "95" }];
    expect((await ticket()).tick).toBe("1"); // the band the ask is in
    on.market.quotes = [];
    const blind = await ticket();
    expect([blind.mark, blind.bound, blind.tick, blind.refusal]).toEqual([null, null, null, null]); // no price to check yet, so nothing to refuse
    expect((await ticket({ price: "255" })).refusal).toBe(`CoinSwitch shows no price for ${SYMBOL} right now, so a buy cannot be checked and is not sent`);
    on.market.instruments = [{ ...INSTRUMENT, minOrderQty: undefined }];
    const sizeless = await ticket();
    expect([sizeless.qty, sizeless.refusal]).toEqual([null, `CoinSwitch's list gives no smallest order size for ${SYMBOL}, so no order is sent`]);
  });

  it("HC-TR-369 an option picked from the chain is found by coin, expiry, strike and kind on the exchange's own list, and only there", async () => {
    const parts = { accountId, side: "buy", asset: "BTC", expiry: "2027-09-24", strike: "46000.0", kind: "call" };
    const found = PreviewOrderTicket.parse(await json(await ask(parts)));
    expect([found.symbol, found.qty, found.ask]).toEqual([SYMBOL, "0.01", "260"]);
    expect(PreviewOrderTicket.parse(await json(await ask({ ...parts, kind: "put" }))).symbol).toBe(PUT.symbol);
    // a strike the exchange does not list for that expiry is no option: nothing is made up (ADR-006)
    for (const other of [{ strike: "46500" }, { expiry: "2027-09-25" }, { asset: "ETH" }]) {
      const none = PreviewOrderTicket.parse(await json(await ask({ ...parts, ...other, price: "255" })));
      const name = `${other.asset ?? "BTC"} ${other.expiry ?? "2027-09-24"} ${other.strike ?? "46000.0"} call`;
      expect([none.symbol, none.qty, none.sizeAsset, none.quoteAsset, none.mark, none.refusal]).toEqual([null, null, null, null, null, `${name} is not an option CoinSwitch lists for trading right now`]);
    }
    // an entry with no strike (a future) is never matched by one
    on.market.instruments = [{ ...INSTRUMENT, strike: null }];
    expect(PreviewOrderTicket.parse(await json(await ask(parts))).symbol).toBeNull();
    // and the option must be named one way or the other
    const unnamed = await ask({ accountId, side: "buy", asset: "BTC", expiry: "2027-09-24", strike: "46000" });
    expect(unnamed.status).toBe(400);
    expect(await message(unnamed)).toBe("Name the option: its symbol, or its coin, expiry, strike and kind");
    expect((await ask({ accountId, side: "buy", symbol: SYMBOL, price: "0" })).status).toBe(400);
    expect((await ask({ accountId, side: "hold", symbol: SYMBOL })).status).toBe(400);
  });

  it("HC-TR-369 the ticket's verdict is the placement's own: what it refuses is refused with the same words, and what it passes is sent", async () => {
    const cases: { set?: () => void; order: Record<string, string>; refused: boolean }[] = [
      { order: { price: "257" }, refused: true },
      { order: { price: "99.5" }, refused: true },
      { order: { price: "275" }, refused: true },
      { order: { price: "270" }, refused: false },
      { order: { price: "99" }, refused: false },
      { order: { symbol: "BTC-24SEP27-99000-C-USDT", price: "255" }, refused: true },
      { set: () => (on.market.quotes = [{ ...QUOTE, ask: "1005" }]), order: { price: "1005" }, refused: true },
      { set: () => (on.market.quotes = [{ ...QUOTE, ask: "1005" }]), order: { price: "1000" }, refused: false },
      { set: () => (on.market.quotes = [{ ...QUOTE, ask: null }]), order: { price: "265" }, refused: true },
      { set: () => (on.market.quotes = []), order: { price: "255" }, refused: true },
      { set: () => (on.market.instruments = [{ ...INSTRUMENT, state: "upcoming" }]), order: { price: "255" }, refused: true },
      { set: () => (on.market.instruments = [{ ...INSTRUMENT, tickSteps: [{ min: "0", max: "100", tickSize: "1" }] }]), order: { price: "255" }, refused: true },
    ];
    for (const one of cases) {
      on.market.instruments = [INSTRUMENT];
      on.market.quotes = [QUOTE];
      one.set?.();
      const said = (await ticket(one.order)).refusal;
      const res = await place(one.order);
      expect(said === null, JSON.stringify(one.order)).toBe(!one.refused);
      expect(res.status, JSON.stringify(one.order)).toBe(one.refused ? 400 : 201);
      if (one.refused) expect(await message(res)).toBe(said);
    }
  });

  it("HC-TR-369 the first lock that would stop a placement is the one the ticket names: the agreement, the switches, the day's count, then the order itself", async () => {
    const off257 = `257 is not on the price step of ${SYMBOL} (5)`;
    expect((await ticket({ price: "257" })).refusal).toBe(off257);
    // the day's count, before the order's own faults
    for (let n = 0; n < 10; n += 1) await on.db.insert(venueOrders).values({ id: `hc_day_${n}`, userId: adminId, accountId, keyConnectedAt: new Date(0), idempotencyKey: `day-${n}`, venue: "coinswitch", symbol: SYMBOL, side: "buy", qty: "0.01", limitPrice: "255", reduceOnly: false, state: "cancelled", sentAt: new Date() });
    const full = await ticket({ price: "257" });
    expect([full.refusal, full.limits.usedToday]).toEqual(["10 orders were sent today, the most for one day · the count starts again at 00:00 UTC", 10]);
    // the switches, before the count
    on.config.trading.disabled = true;
    try {
      expect((await ticket({ price: "257" })).refusal).toBe("Live trading is paused by the operator");
    } finally {
      on.config.trading.disabled = false;
    }
    await on.db.update(users).set({ tradingDisabled: true }).where(eq(users.id, adminId));
    try {
      expect((await ticket({ price: "257" })).refusal).toBe("Live trading is disabled for this account");
      // the agreement, before the switches
      await on.db.delete(venueOrders);
      expect((await on.request(`/v1/credentials/${accountId}/order-consent`, { cookie: admin, method: "DELETE" })).status).toBe(200);
      const t = await ticket({ price: "257" });
      expect([t.agreed, t.refusal]).toEqual([false, NOT_AGREED]);
    } finally {
      await on.db.update(users).set({ tradingDisabled: false }).where(eq(users.id, adminId));
    }
    // still the figures of the order, whatever stops it
    expect((await ticket({ price: "255" })).cost).toBe("2.55");
  });

  it("HC-TR-369 the ticket is behind the first two locks and one's own key; a market that cannot be read is an error, never a ticket", async () => {
    const query = { accountId, symbol: SYMBOL, side: "buy" };
    expect((await ask(query, customer)).status).toBe(403);
    expect((await on.request(`/v1/preview-orders/ticket?${new URLSearchParams(query).toString()}`)).status).toBe(401);
    const other = (await on.signUp("ticket-second-admin@hapiecoin.test")).cookie;
    await on.db.update(users).set({ role: "admin" }).where(eq(users.id, await meOf(on, other)));
    expect((await ask(query, other)).status).toBe(404);
    // a server that does not name the exchange says nothing of an order
    const offAdmin = await off.adminCookie();
    const offKey = await link(off, offAdmin, await brokerOn(off, offAdmin));
    const notOn = await ask({ ...query, accountId: offKey }, offAdmin, off);
    expect(notOn.status).toBe(409);
    expect(await message(notOn)).toBe("Orders on CoinSwitch are not switched on on this server");
    on.market.down = true;
    const down = await ask(query);
    expect(down.status).toBe(503);
    expect(await message(down)).toBe("CoinSwitch's list and prices could not be read, so an order cannot be checked · try again in a moment");
    on.market.down = false;
    const market = on.deps.venueRestFor;
    on.deps.venueRestFor = undefined;
    try {
      const none = await ask(query);
      expect(none.status).toBe(503);
      expect(await message(none)).toBe("CoinSwitch's prices are not read on this server, so an order cannot be checked");
    } finally {
      on.deps.venueRestFor = market;
    }
    expect(on.orderPort.calls).toEqual([]);
    expect(on.accountReader.calls).toEqual([]);
  });

  it("HC-TR-369 the terms by themselves: the bound is reckoned in whole numbers from the side's own market price", () => {
    const limits = { maxPremium: 10, bandPct: 5 };
    const base = { label: "CoinSwitch", symbol: SYMBOL, instrument: INSTRUMENT, limits };
    expect(ticketTerms({ ...base, side: "buy", price: "255", quote: { ...QUOTE, ask: "0.3" } }).bound).toEqual({ price: "0.315", from: "best ask" });
    expect(ticketTerms({ ...base, side: "sell", price: null, quote: { ...QUOTE, bid: "0.3" } })).toEqual({ qty: "0.01", tick: "1", bound: { price: "0.285", from: "best bid" }, cost: null, refusal: null });
    expect(ticketTerms({ ...base, side: "sell", price: null, quote: { ...QUOTE, bid: "0", mark: "0" } }).bound).toBeNull();
    expect(ticketTerms({ ...base, side: "buy", price: "255", quote: undefined, instrument: undefined })).toEqual({ qty: null, tick: null, bound: null, cost: null, refusal: `${SYMBOL} is not an option CoinSwitch lists for trading right now` });
  });
});
