// ADR-181: the shapes of a single order on a preview exchange. They are strict on purpose: an order for real money is
// never read loosely, and a request can carry neither a size nor an order type.
import { describe, expect, it } from "vitest";
import { OrderConsent, PREVIEW_ORDER_OPEN_STATES, PREVIEW_ORDER_STATES, PreviewOrder, PreviewOrderConfirm, PreviewOrderList, PreviewOrderPlace, PreviewOrderTicket, PreviewOrderTicketQuery, orderConsentWords } from "./preview-orders.js";

const ORDER = {
  id: "hc_AbCdEf012345",
  accountId: "crd_1",
  venue: "coinswitch",
  symbol: "BTC-24SEP27-46000-C-USDT",
  side: "buy",
  qty: "0.01",
  limitPrice: "255",
  reduceOnly: false,
  state: "resting",
  venueOrderId: "cs-1",
  venueStatus: "New",
  filledQty: "0",
  avgFillPrice: null,
  fee: null,
  note: null,
  attempts: 1,
  realMoney: true,
  createdAt: "2027-01-04T09:30:00.000Z",
  updatedAt: "2027-01-04T09:30:01.000Z",
  sentAt: "2027-01-04T09:30:00.000Z",
  checkedAt: null,
};

describe("HC-TR-366 an order on a preview exchange, as the API answers it (ADR-181)", () => {
  it("HC-TR-366 an order always says it is real money, and carries nothing the schema does not name", () => {
    expect(PreviewOrder.parse(ORDER)).toEqual(ORDER);
    expect(PreviewOrder.safeParse({ ...ORDER, realMoney: false }).success).toBe(false);
    const unmarked: Record<string, unknown> = { ...ORDER };
    delete unmarked["realMoney"];
    expect(PreviewOrder.safeParse(unmarked).success).toBe(false);
    expect(PreviewOrder.safeParse({ ...ORDER, leverage: "x" }).success).toBe(false);
    expect(PreviewOrder.safeParse({ ...ORDER, state: "failed" }).success).toBe(false); // there is no such state: an order is never failed by a guess
    expect(PreviewOrder.safeParse({ ...ORDER, attempts: 0 }).success).toBe(false);
    expect(PreviewOrder.parse({ ...ORDER, accountId: null }).accountId).toBeNull(); // the key was removed; the order is kept
  });

  it("HC-TR-366 the states, and which of them may still be at the exchange", () => {
    expect(PREVIEW_ORDER_STATES).toEqual(["sent", "unconfirmed", "resting", "filled", "part_cancelled", "cancelled", "refused", "not_placed", "unlisted"]);
    expect(PREVIEW_ORDER_OPEN_STATES).toEqual(["sent", "unconfirmed", "resting"]);
    for (const state of PREVIEW_ORDER_STATES) expect(PreviewOrder.parse({ ...ORDER, state }).state).toBe(state);
  });

  it("HC-TR-366 the list says it too, with the limits on an order", () => {
    const list = { items: [ORDER], realMoney: true, limits: { maxPremium: "10", maxPerDay: 10, usedToday: 1, waitMs: 60000, inFlightMs: 30000 } };
    expect(PreviewOrderList.parse(list)).toEqual(list);
    expect(PreviewOrderList.safeParse({ ...list, realMoney: false }).success).toBe(false);
    // the waits are the server's, and an order says when it was last sent: a screen counts down from nothing of its own (ADR-182)
    expect(PreviewOrderList.safeParse({ ...list, limits: { maxPremium: "10", maxPerDay: 10, usedToday: 1 } }).success).toBe(false);
    expect(PreviewOrderList.safeParse({ ...list, limits: { ...list.limits, waitMs: -1 } }).success).toBe(false);
    const unsent: Record<string, unknown> = { ...ORDER };
    delete unsent["sentAt"];
    expect(PreviewOrder.safeParse(unsent).success).toBe(false);
  });
});

describe("HC-TR-369 one order as the server would check it, before it is sent (ADR-182)", () => {
  const ASK = { accountId: "crd_1", side: "buy" };
  const TICKET = { accountId: "crd_1", venue: "coinswitch", side: "buy", symbol: "BTC-24SEP27-46000-C-USDT", qty: "0.01", sizeAsset: "BTC", quoteAsset: "USDT", bid: "240", ask: "260", mark: "250", price: "255", tick: "5", bound: { price: "273", from: "best ask" }, cost: "2.55", limits: { maxPremium: "10", maxPerDay: 10, usedToday: 0, bandPct: 5 }, agreed: true, refusal: null, realMoney: true, readAt: "2027-01-04T09:30:00.000Z" };

  it("HC-TR-369 the question names the option by its symbol or by what it is, and carries no size", () => {
    expect(PreviewOrderTicketQuery.parse({ ...ASK, symbol: " BTC-24SEP27-46000-C-USDT " }).symbol).toBe("BTC-24SEP27-46000-C-USDT");
    const parts = { ...ASK, asset: "BTC", expiry: "2027-09-24", strike: "46000", kind: "call", price: "255" };
    expect(PreviewOrderTicketQuery.parse(parts)).toEqual(parts);
    expect(PreviewOrderTicketQuery.parse(ASK)).toEqual(ASK); // the route says which of the two is missing
    for (const bad of [{ side: "hold" }, { price: "0" }, { price: "-5" }, { strike: "0" }, { expiry: "24 Sep 2027" }, { kind: "future" }, { symbol: " " }]) expect(PreviewOrderTicketQuery.safeParse({ ...parts, ...bad }).success, JSON.stringify(bad)).toBe(false);
    const unkeyed: Record<string, unknown> = { ...parts };
    delete unkeyed["accountId"];
    expect(PreviewOrderTicketQuery.safeParse(unkeyed).success).toBe(false);
  });

  it("HC-TR-369 the answer always says real money, and a figure the server could not give is null, never a zero", () => {
    expect(PreviewOrderTicket.parse(TICKET)).toEqual(TICKET);
    const blind = { ...TICKET, symbol: null, qty: null, sizeAsset: null, quoteAsset: null, bid: null, ask: null, mark: null, price: null, tick: null, bound: null, cost: null, agreed: false, refusal: "BTC 2027-09-24 46500 call is not an option CoinSwitch lists for trading right now" };
    expect(PreviewOrderTicket.parse(blind)).toEqual(blind);
    expect(PreviewOrderTicket.safeParse({ ...TICKET, realMoney: false }).success).toBe(false);
    expect(PreviewOrderTicket.safeParse({ ...TICKET, bound: { price: "273", from: "last trade" } }).success).toBe(false);
    expect(PreviewOrderTicket.safeParse({ ...TICKET, size: "1" }).success).toBe(false);
  });
});

describe("HC-TR-368 a request for one order carries no size and no order type (ADR-181)", () => {
  const REQUEST = { accountId: "crd_1", symbol: "BTC-24SEP27-46000-C-USDT", side: "buy", price: "255", idempotencyKey: "request-0001", confirm: "LIVE" };

  it("HC-TR-368 the account, the option, the side, a price above zero and the typed word; nothing else", () => {
    expect(PreviewOrderPlace.parse(REQUEST)).toEqual(REQUEST);
    expect(PreviewOrderPlace.parse({ ...REQUEST, symbol: "  BTC-24SEP27-46000-C-USDT " }).symbol).toBe("BTC-24SEP27-46000-C-USDT");
    const unconfirmed: Record<string, unknown> = { ...REQUEST };
    delete unconfirmed["confirm"];
    expect(PreviewOrderPlace.parse(unconfirmed)).toEqual(unconfirmed); // the route refuses it, in the words the dialog shows
    for (const extra of [{ qty: "1" }, { size: 1 }, { orderType: "Market" }, { reduceOnly: false }, { timeInForce: "IOC" }]) expect(PreviewOrderPlace.safeParse({ ...REQUEST, ...extra }).success).toBe(false);
    for (const price of ["0", "-1", "0.0", "1e3", "", "5,5"]) expect(PreviewOrderPlace.safeParse({ ...REQUEST, price }).success, price).toBe(false);
    expect(PreviewOrderPlace.safeParse({ ...REQUEST, side: "short" }).success).toBe(false);
    // it names itself, so that the same request sent twice is one order
    const unnamed: Record<string, unknown> = { ...REQUEST };
    delete unnamed["idempotencyKey"];
    expect(PreviewOrderPlace.safeParse(unnamed).success).toBe(false);
    expect(PreviewOrderPlace.safeParse({ ...REQUEST, idempotencyKey: "short" }).success).toBe(false);
    expect(PreviewOrderPlace.safeParse({ ...REQUEST, idempotencyKey: "x".repeat(81) }).success).toBe(false);
    expect(PreviewOrderPlace.safeParse({ ...REQUEST, symbol: " " }).success).toBe(false);
    expect(PreviewOrderConfirm.parse({ confirm: "LIVE" })).toEqual({ confirm: "LIVE" });
    expect(PreviewOrderConfirm.parse({})).toEqual({});
    expect(PreviewOrderConfirm.safeParse({ confirm: "LIVE", price: "1" }).success).toBe(false);
  });
});

describe("HC-SH-157 what a key's owner agrees to before the key is used for an order (ADR-181)", () => {
  it("HC-SH-157 the sentence names the exchange, real money, and that the key only read until now", () => {
    const words = orderConsentWords("CoinSwitch");
    expect(words).toBe("I agree that HapieCoin uses this CoinSwitch key to place and cancel orders on CoinSwitch, with real money, when I ask it to. Until now this key only read the account.");
    const consent = { accountId: "crd_1", venue: "coinswitch", possible: true, agreedAt: null, words };
    expect(OrderConsent.parse(consent)).toEqual(consent);
    expect(OrderConsent.parse({ ...consent, agreedAt: "2027-01-04T09:30:00.000Z" }).agreedAt).toBe("2027-01-04T09:30:00.000Z");
    expect(OrderConsent.safeParse({ ...consent, secret: "x" }).success).toBe(false);
  });
});
