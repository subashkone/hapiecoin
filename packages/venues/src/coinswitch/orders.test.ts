// HC-TR-365, HC-TR-366, HC-TR-367 (ADR-181): CoinSwitch's order client. What it sends, what each answer means, and
// that placing and cancelling an order are the only two things it can write. No request here reaches CoinSwitch: the
// transport is a function, and the answers are built from Bybit's documented forms. None of these requests has ever
// been answered by CoinSwitch itself (GAPS #215).
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TradingFetch } from "../delta/trading.js";
import { COINSWITCH_ORDER_WRITE_PATHS } from "./order-sign.js";
import { COINSWITCH_ORDER_READ_PATHS, CoinswitchOrderClient } from "./orders.js";

// RFC 8032 test vector 1: a published key pair, not anybody's key
const CREDS = { apiKey: "key-abcd", apiSecret: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60" };
const SYMBOL = "BTC-26MAR27-90000-C-USDT";
const BUY = { symbol: SYMBOL, side: "buy" as const, qty: "0.01", price: "5", clientOrderId: "vo_abc-123", reduceOnly: false };
type Answer = { status: number; body: string };
const ok = (result: unknown): Answer => ({ status: 200, body: JSON.stringify({ retCode: 0, retMsg: "OK", result, retExtInfo: {}, time: 1_766_000_000_000 }) });
const refusal = (retCode: number, retMsg = "the exchange's own sentence"): Answer => ({ status: 200, body: JSON.stringify({ retCode, retMsg, result: {} }) });
const row = (more: Record<string, unknown> = {}) => ({ orderId: "ord-1", orderLinkId: BUY.clientOrderId, symbol: SYMBOL, side: "Buy", orderType: "Limit", price: "5", qty: "0.01", orderStatus: "New", avgPrice: "", cumExecQty: "0", cumExecFee: "0", reduceOnly: false, createdTime: "1766000000000", updatedTime: "1766000000000", ...more });
const list = (rows: unknown[]): Answer => ok({ category: "option", list: rows, nextPageCursor: "" });

interface Sent {
  method: string;
  url: string;
  body: unknown;
  keys: string[];
  headers: Record<string, string>;
}
/** A transport that serves the answers in order (the last one again) and records what it was sent. */
function transport(answers: (Answer | Error)[]): { fetch: TradingFetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: TradingFetch = (url, init) => {
    sent.push({ method: init.method, url, body: init.body === undefined ? undefined : JSON.parse(init.body), keys: Object.keys(init).sort(), headers: init.headers });
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve({ status: next.status, text: () => Promise.resolve(next.body) });
  };
  return { fetch, sent };
}
const client = (fetch: TradingFetch, more: Record<string, unknown> = {}): CoinswitchOrderClient => new CoinswitchOrderClient({ baseUrl: "https://dma.test", fetch, minIntervalMs: 0, now: () => 1_766_000_000_000, ...more });

describe("HC-TR-365 what CoinSwitch is sent for an order (ADR-181)", () => {
  it("HC-TR-365 a placement is one POST of a limit order by symbol, with the size and price as decimals, the caller's own id and good-till-cancelled", async () => {
    const t = transport([ok({ orderId: "1321003749386327552", orderLinkId: BUY.clientOrderId })]);
    expect(await client(t.fetch).place(CREDS, { ...BUY, qty: "0.010", price: "5.00" })).toEqual({ status: "accepted", venueOrderId: "1321003749386327552" });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ method: "POST", url: "https://dma.test/v5/order/create", keys: ["body", "headers", "method", "signal"] });
    expect(t.sent[0]!.body).toEqual({ category: "option", symbol: SYMBOL, side: "Buy", orderType: "Limit", qty: "0.01", price: "5", timeInForce: "GTC", orderLinkId: "vo_abc-123", reduceOnly: false });
    expect(t.sent[0]!.headers["X-AUTH-APIKEY"]).toBe("key-abcd");
    expect(t.sent[0]!.headers["X-AUTH-EPOCH"]).toBe("1766000000000");
    expect(JSON.stringify(t.sent[0])).not.toContain(CREDS.apiSecret);
    // a sell that may only make a position smaller
    const sell = transport([ok({})]);
    expect(await client(sell.fetch).place(CREDS, { ...BUY, side: "sell", reduceOnly: true })).toEqual({ status: "accepted", venueOrderId: null }); // taken, with no id given: still only "taken"
    expect(sell.sent[0]!.body).toMatchObject({ side: "Sell", reduceOnly: true });
    expect(await client(transport([ok(null)]).fetch).place(CREDS, BUY)).toEqual({ status: "accepted", venueOrderId: null });
  });

  it("HC-TR-365 a cancel is one POST that names the order by symbol and by the caller's own id", async () => {
    const t = transport([ok({ orderId: "ord-1", orderLinkId: BUY.clientOrderId })]);
    expect(await client(t.fetch).cancel(CREDS, BUY)).toEqual({ status: "accepted" });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ method: "POST", url: "https://dma.test/v5/order/cancel" });
    expect(t.sent[0]!.body).toEqual({ category: "option", symbol: SYMBOL, orderLinkId: "vo_abc-123" });
  });

  it("HC-TR-365 the order client can write to create and cancel only: its source names no other address and no other method, and the reader's files do not reach it", () => {
    expect(COINSWITCH_ORDER_WRITE_PATHS).toEqual(["/v5/order/create", "/v5/order/cancel"]);
    expect(COINSWITCH_ORDER_READ_PATHS).toEqual(["/v5/order/realtime", "/v5/order/history"]);
    const source = (file: string): string => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    // every address in the two order files, whole, whatever quotes it sits in
    expect(source("order-sign.ts").match(/\/v5\/[A-Za-z0-9/_-]+/g) ?? []).toEqual(["/v5/order/create", "/v5/order/cancel"]);
    expect(source("orders.ts").match(/\/v5\/[A-Za-z0-9/_-]+/g) ?? []).toEqual(["/v5/order/realtime", "/v5/order/history", "/v5/order/create", "/v5/order/cancel"]);
    for (const file of ["orders.ts", "order-sign.ts"]) {
      expect(source(file).match(/\b(PUT|DELETE|PATCH)\b/g) ?? [], file).toEqual([]);
      for (const never of ["/dma/", "funds/transfer", "amend", "cancel-all", "batch", "set-leverage", "switch-isolated", "switch-mode"]) expect(source(file), `${file} must not contain ${never}`).not.toContain(never);
    }
    // the reader stays a reader: it imports neither order file, and the shared row parser names no address at all
    for (const file of ["account.ts", "sign.ts", "rows.ts"]) {
      expect(source(file), file).not.toMatch(/order-sign|\.\/orders\.js/);
      expect(source(file).match(/\b(POST|PUT|DELETE|PATCH)\b/g) ?? [], file).toEqual([]);
    }
    expect(source("rows.ts").match(/\/v5\/[A-Za-z0-9/_-]+/g) ?? []).toEqual([]);
  });

  it("HC-TR-365 the order client refuses to exist under NODE_ENV=test without an injected transport", () => {
    expect(() => new CoinswitchOrderClient({ baseUrl: "https://dma.test", nodeEnv: "test" })).toThrow("trading safety: the CoinSwitch order client must not reach a real account when NODE_ENV=test");
    expect(() => new CoinswitchOrderClient({ baseUrl: "https://dma.test" })).toThrow("trading safety"); // vitest runs with NODE_ENV=test
    // said by either sign: an option that says "development" does not undo what the process says (vitest runs as test)
    expect(() => new CoinswitchOrderClient({ baseUrl: "https://dma.test", nodeEnv: "development" })).toThrow("trading safety");
    expect(() => new CoinswitchOrderClient({ baseUrl: "https://dma.coinswitch.co", nodeEnv: "production" })).toThrow("trading safety");
    // without a stand-in only this machine may be asked, which is what the redirect test below does
    expect(() => new CoinswitchOrderClient({ baseUrl: "http://127.0.0.1:3999" })).not.toThrow();
    expect(() => new CoinswitchOrderClient({ baseUrl: "http://localhost:3999/" })).not.toThrow();
    for (const not of ["https://127.0.0.1:3999", "http://127.0.0.1.dma.test", "http://127.0.0.1:3999/v5", "http://localhost@dma.test"]) expect(() => new CoinswitchOrderClient({ baseUrl: not }), not).toThrow("trading safety");
  });

  it("HC-TR-365 an order that is not a plain limit order of a plain size, or a key of the wrong form, is never sent", async () => {
    const t = transport([ok({ orderId: "x" })]);
    const c = client(t.fetch);
    const notSent = { status: "refused", code: "not_sent", repeat: false };
    for (const bad of [{ clientOrderId: "" }, { clientOrderId: "has space" }, { clientOrderId: "x".repeat(37) }, { symbol: "btc-lower" }, { symbol: "" }, { qty: "0" }, { qty: "-0.01" }, { qty: "some" }, { price: "0.00" }, { price: "" }, { price: "1e" }]) {
      expect(await c.place(CREDS, { ...BUY, ...bad }), JSON.stringify(bad)).toMatchObject(notSent);
    }
    expect(await c.place({ ...CREDS, apiSecret: "my-secret" }, BUY)).toMatchObject(notSent);
    expect(await c.place({ ...CREDS, apiKey: "two words" }, BUY)).toMatchObject(notSent);
    expect(await c.cancel(CREDS, { symbol: SYMBOL, clientOrderId: "has space" })).toMatchObject({ status: "refused", code: "not_sent" });
    expect(await c.cancel(CREDS, { symbol: "", clientOrderId: "vo_1" })).toMatchObject({ status: "refused", code: "not_sent" });
    expect(await c.find(CREDS, { symbol: SYMBOL, clientOrderId: "has space" })).toEqual({ status: "unreadable", reason: "the order is not in a form that can be looked up" });
    // a clock that gives no instant: nothing is signed and nothing leaves
    const broken = client(t.fetch, { now: () => Number.NaN });
    expect(await broken.place(CREDS, BUY)).toEqual({ status: "refused", code: "not_sent", message: "Nothing was sent to CoinSwitch: the request could not be made", repeat: false });
    expect(await broken.find(CREDS, BUY)).toEqual({ status: "unreadable", reason: "CoinSwitch could not be asked" });
    expect(t.sent).toEqual([]);
  });

  it("HC-TR-365 calls are spaced, a write like a read", async () => {
    const t = transport([ok({})]);
    const slept: number[] = [];
    const c = client(t.fetch, { minIntervalMs: 250, sleep: (ms: number) => (slept.push(ms), Promise.resolve()) });
    await c.place(CREDS, BUY);
    await c.cancel(CREDS, BUY);
    expect(slept).toEqual([250]);
    // the default wait serves a call as well (the clock stands still, so the second call always waits)
    const plain = new CoinswitchOrderClient({ baseUrl: "https://dma.test", fetch: t.fetch, minIntervalMs: 1, now: () => 1_766_000_000_000 });
    await Promise.all([plain.cancel(CREDS, BUY), plain.cancel(CREDS, BUY)]);
    // and the default clock is the real one
    const before = Date.now();
    await new CoinswitchOrderClient({ baseUrl: "https://dma.test", fetch: t.fetch, minIntervalMs: 0 }).cancel(CREDS, BUY);
    expect(Number(t.sent.at(-1)!.headers["X-AUTH-EPOCH"])).toBeGreaterThanOrEqual(before);
  });
});

describe("HC-TR-366 what an answer to a placement means (ADR-181)", () => {
  const place = (answer: Answer | Error) => client(transport([answer]).fetch).place(CREDS, BUY);

  it("HC-TR-366 an error the exchange documents as a refusal is one: no order was made; its code is shown with HapieCoin's own words, never its sentence", async () => {
    expect(await place(refusal(110007, "ab not enough for key-abcd"))).toEqual({ status: "refused", code: "110007", message: "CoinSwitch refused the request: the available balance is not enough (code 110007)", repeat: false });
    expect(await place(refusal(110003))).toMatchObject({ status: "refused", code: "110003", message: "CoinSwitch refused the request: the price is outside the range the exchange allows (code 110003)" });
    for (const known of [10001, 10002, 10004, 10006, 110004, 110012, 110017, 110044, 110063, 110094]) expect(await place(refusal(known)), String(known)).toMatchObject({ status: "refused", code: String(known), repeat: false });
    // the exchange already holds an order under this id
    expect(await place(refusal(110072))).toEqual({ status: "refused", code: "110072", message: "CoinSwitch refused the request: an order under this id already exists (code 110072)", repeat: true });
    // a key it refuses, and an answer that says the request was not taken at all
    expect(await place({ status: 401, body: "" })).toEqual({ status: "refused", code: "http_401", message: "CoinSwitch refused the key", repeat: false });
    expect(await place({ status: 403, body: "" })).toMatchObject({ status: "refused", code: "http_403" });
  });

  it("HC-TR-367 only what is known to be a refusal is read as one: a code or a status HapieCoin does not know may mean the order was made", async () => {
    // nobody has seen CoinSwitch answer a write: an unknown answer is never resolved towards "no order exists"
    expect(await place(refusal(999999, "anything"))).toEqual({ status: "unknown", reason: "CoinSwitch answered with its error code 999999, which HapieCoin does not know as a refusal of this request; the request may have been carried out" });
    // a code documented for a cancel says nothing reliable of a placement, and the other way round
    expect(await place(refusal(110001))).toMatchObject({ status: "unknown" });
    expect(await place(refusal(30035))).toMatchObject({ status: "unknown" });
    expect(await place(refusal(10000, "Server Timeout"))).toMatchObject({ status: "unknown" });
    expect(await place(refusal(-1))).toMatchObject({ status: "unknown" });
    expect(await place({ status: 400, body: "bad" })).toEqual({ status: "unknown", reason: "CoinSwitch answered HTTP 400; the request may have been carried out" });
    for (const status of [404, 408, 409, 429, 302, 307, 199]) expect(await place({ status, body: "" }), String(status)).toMatchObject({ status: "unknown" });
    const cancel = (answer: Answer | Error) => client(transport([answer]).fetch).cancel(CREDS, BUY);
    expect(await cancel(refusal(999999))).toMatchObject({ status: "unknown" });
    for (const placing of [110003, 110007, 110017, 110072, 110094]) expect(await cancel(refusal(placing)), String(placing)).toMatchObject({ status: "unknown" });
    for (const common of [10001, 10002, 10004, 10006]) expect(await cancel(refusal(common)), String(common)).toMatchObject({ status: "refused", code: String(common) });
    expect(await cancel({ status: 429, body: "" })).toMatchObject({ status: "unknown" });
  });

  it("HC-TR-367 an answer that never came, or cannot be read, is not a refusal: the order may exist", async () => {
    const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    for (const lost of [aborted, new TypeError("fetch failed: header X-AUTH-APIKEY key-abcd"), new Error("the exchange answered with a redirect, which is never followed")]) {
      expect(await place(lost)).toEqual({ status: "unknown", reason: "CoinSwitch did not answer; the request may have reached it" });
    }
    expect(await place({ status: 500, body: "" })).toEqual({ status: "unknown", reason: "CoinSwitch answered HTTP 500; the request may have been carried out" });
    expect(await place({ status: 503, body: "" })).toMatchObject({ status: "unknown" });
    expect(await place({ status: 200, body: "<html>" })).toEqual({ status: "unknown", reason: "CoinSwitch answered with something that is not JSON; the request may have been carried out" });
    expect(await place({ status: 200, body: JSON.stringify({ message: "ok" }) })).toEqual({ status: "unknown", reason: "CoinSwitch answered in a form HapieCoin does not know; the request may have been carried out" });
    // the exchange's "server error" says nothing either way
    expect(await place(refusal(10016))).toEqual({ status: "unknown", reason: "CoinSwitch answered with a server error (code 10016); the request may have been carried out" });
    // the client's own time limit
    const hung: TradingFetch = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(aborted)));
    expect(await client(hung, { timeoutMs: 1 }).place(CREDS, BUY)).toMatchObject({ status: "unknown" });
  });

  it("HC-TR-366 a cancel is answered the same way: taken, refused with the reason, or not known", async () => {
    const cancel = (answer: Answer | Error) => client(transport([answer]).fetch).cancel(CREDS, BUY);
    expect(await cancel(refusal(110001))).toEqual({ status: "refused", code: "110001", message: "CoinSwitch refused the request: the order does not exist (code 110001)" });
    expect(await cancel(refusal(30035))).toEqual({ status: "refused", code: "30035", message: "CoinSwitch refused the request: too soon to cancel; try again in a moment (code 30035)" });
    expect(await cancel({ status: 500, body: "" })).toMatchObject({ status: "unknown" });
    expect(await cancel(new Error("down"))).toEqual({ status: "unknown", reason: "CoinSwitch did not answer; the request may have reached it" });
  });
});

describe("HC-TR-367 where an order stands, by the caller's own id (ADR-181)", () => {
  const path = (s: Sent) => s.url.replace("https://dma.test", "");

  it("HC-TR-367 four lists are asked, each a read: the open orders, the recent closed ones, the history, and the history asked for the cancelled and rejected orders it leaves out", async () => {
    const t = transport([list([]), list([]), list([]), list([])]);
    expect(await client(t.fetch).find(CREDS, BUY)).toEqual({ status: "absent" });
    expect(t.sent.map((s) => `${s.method} ${path(s)}`)).toEqual([
      "GET /v5/order/realtime?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderLinkId=vo_abc-123",
      "GET /v5/order/realtime?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderLinkId=vo_abc-123&openOnly=1",
      "GET /v5/order/history?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderLinkId=vo_abc-123",
      "GET /v5/order/history?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderStatus=Cancelled%2CRejected%2CDeactivated&limit=50",
    ]);
    for (const s of t.sent) expect(s.keys).toEqual(["headers", "method", "signal"]); // no body on a read
  });

  it("HC-TR-367 the order is the first row under the id that is not a rejected one, with the exchange's own row kept beside it; a row under another id is not it", async () => {
    const found = transport([list([row({ orderLinkId: "vo_other" }), row({ orderStatus: "Filled", avgPrice: "4.9", cumExecQty: "0.01", cumExecFee: "0.001" })])]);
    const answer = await client(found.fetch).find(CREDS, BUY);
    expect(answer).toMatchObject({ status: "found", order: { orderId: "ord-1", clientOrderId: "vo_abc-123", status: "Filled", filledQty: "0.01", avgFillPrice: "4.9", fee: "0.001", side: "buy", qty: "0.01", price: "5" } });
    expect(answer.status === "found" ? answer.raw : null).toEqual(row({ orderStatus: "Filled", avgPrice: "4.9", cumExecQty: "0.01", cumExecFee: "0.001" }));
    expect(found.sent).toHaveLength(1); // found at once: the other lists are not asked
    // an order that filled at once is not open: it is in the recent closed ones
    const atOnce = transport([list([]), list([row({ orderStatus: "Filled" })])]);
    expect(await client(atOnce.fetch).find(CREDS, BUY)).toMatchObject({ status: "found", order: { status: "Filled" } });
    expect(atOnce.sent).toHaveLength(2);
    // not in the quick lists (they can be emptied), found in the history
    const later = transport([list([]), list([]), list([row({ orderStatus: "Filled" })])]);
    expect(await client(later.fetch).find(CREDS, BUY)).toMatchObject({ status: "found", order: { status: "Filled" } });
    expect(later.sent).toHaveLength(3);
    // a cancelled order, which the history shows only when asked for by name
    const hidden = transport([list([]), list([]), list([]), list([row({ orderLinkId: "vo_x" }), row({ orderStatus: "Cancelled", cancelType: "CancelByUser" })])]);
    expect(await client(hidden.fetch).find(CREDS, BUY)).toMatchObject({ status: "found", order: { status: "Cancelled", cancelType: "CancelByUser" } });
  });

  it("HC-TR-367 a row that names no id, in a list that was asked for this id alone, might be the order: the list is not taken as not holding it", async () => {
    const f = (answers: (Answer | Error)[]) => client(transport(answers).fetch).find(CREDS, BUY);
    const NAMELESS = row({ orderLinkId: "" });
    for (const n of [0, 1, 2]) {
      const answers: Answer[] = [list([]), list([]), list([]), list([])];
      answers[n] = list([NAMELESS]);
      expect(await f(answers), `list ${n + 1}`).toEqual({ status: "unreadable", reason: "CoinSwitch listed an order without the id it was asked by" });
    }
    // the fourth list is asked by the symbol: the other orders of the symbol are in it, with or without an id
    expect(await f([list([]), list([]), list([]), list([NAMELESS, row({ orderLinkId: "vo_other" })])])).toEqual({ status: "absent" });
    // and the order itself, found in a later list, is still the answer
    expect(await f([list([NAMELESS]), list([row({ orderStatus: "Filled" })])])).toMatchObject({ status: "found", order: { status: "Filled" } });
  });

  it("HC-TR-367 a rejected row under the id is never taken for the order while another row under it could exist: a rejected repeat is not the order", async () => {
    const REPEAT = row({ orderId: "ord-2", orderStatus: "Rejected", rejectReason: "EC_DuplicatedClOrdID" });
    const f = (answers: (Answer | Error)[]) => client(transport(answers).fetch).find(CREDS, BUY);
    // the repeat is listed ahead of the order it repeats, in the same list or an earlier one: the order is the answer
    expect(await f([list([REPEAT, row({ orderStatus: "New" })])])).toMatchObject({ status: "found", order: { orderId: "ord-1", status: "New" } });
    expect(await f([list([]), list([REPEAT]), list([row({ orderStatus: "Filled" })])])).toMatchObject({ status: "found", order: { orderId: "ord-1", status: "Filled" } });
    // only a rejected row, and every list answered: that is what the exchange holds under the id
    const alone = transport([list([]), list([REPEAT]), list([]), list([REPEAT])]);
    expect(await client(alone.fetch).find(CREDS, BUY)).toMatchObject({ status: "found", order: { orderId: "ord-2", status: "Rejected", rejectReason: "EC_DuplicatedClOrdID" } });
    expect(alone.sent).toHaveLength(4); // every list was asked before a rejected row was believed
    // a list that could not be read might hold the order itself: a rejected row is then no answer
    expect(await f([list([REPEAT]), list([]), { status: 500, body: "" }, list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch answered HTTP 500" });
  });

  it("HC-TR-367 'absent' is said only when every list answered and none held the order: a list that could not be read makes it unreadable, with the first reason", async () => {
    const f = (answers: (Answer | Error)[]) => client(transport(answers).fetch).find(CREDS, BUY);
    expect(await f([{ status: 500, body: "" }, list([]), list([]), list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch answered HTTP 500" });
    expect(await f([list([]), new Error("down"), list([]), list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch did not answer" });
    expect(await f([list([]), list([]), list([]), refusal(10006)])).toEqual({ status: "unreadable", reason: "CoinSwitch answered with its error code 10006" });
    expect(await f([list([]), list([]), { status: 503, body: "" }, list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch answered HTTP 503" });
    expect(await f([{ status: 401, body: "" }, { status: 403, body: "" }, list([]), list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch refused the key" });
    expect(await f([{ status: 200, body: "<html>" }, list([]), list([]), list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch answered with something that is not JSON" });
    expect(await f([{ status: 200, body: "{}" }, list([]), list([]), list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch answered in a form HapieCoin does not know" });
    expect(await f([ok({ rows: [] }), list([]), list([]), list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch answered the orders in a form HapieCoin does not know" });
    // a row that cannot be read might be the order: its list is not taken as "does not hold it"
    expect(await f([list([{ orderId: "ord-9", orderLinkId: BUY.clientOrderId }]), list([]), list([]), list([])])).toEqual({ status: "unreadable", reason: "CoinSwitch listed an order in a form HapieCoin does not know" });
    // and a list that failed does not hide an order a later list holds
    expect(await f([{ status: 500, body: "" }, list([row({ orderStatus: "Filled" })])])).toMatchObject({ status: "found", order: { status: "Filled" } });
  });
});

describe("HC-TR-365 against a server that answers with a redirect, an order is not sent on (ADR-178, ADR-181)", () => {
  let server: Server | null = null;
  afterEach(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    server = null;
  });

  it("HC-TR-365 an order answered with 307 is not sent to the address the answer names, and is not known to have failed", async () => {
    const hits: string[] = [];
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url} key=${String(req.headers["x-auth-apikey"] ?? "none")}`);
      if (req.url?.startsWith("/elsewhere")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ retCode: 0, result: { orderId: "made-elsewhere" } }));
        return;
      }
      res.writeHead(307, { Location: `/elsewhere${req.url}` });
      res.end();
    });
    await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", () => ready()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // the real network, with no stand-in transport: allowed under test because the address is this machine
    const c = new CoinswitchOrderClient({ baseUrl: base, minIntervalMs: 0 });
    expect(await c.place(CREDS, BUY)).toEqual({ status: "unknown", reason: "CoinSwitch did not answer; the request may have reached it" });
    expect(await c.cancel(CREDS, BUY)).toMatchObject({ status: "unknown" });
    expect(await c.find(CREDS, BUY)).toEqual({ status: "unreadable", reason: "CoinSwitch did not answer" });
    expect(hits).toEqual([
      "POST /v5/order/create key=key-abcd",
      "POST /v5/order/cancel key=key-abcd",
      "GET /v5/order/realtime?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderLinkId=vo_abc-123 key=key-abcd",
      "GET /v5/order/realtime?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderLinkId=vo_abc-123&openOnly=1 key=key-abcd",
      "GET /v5/order/history?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderLinkId=vo_abc-123 key=key-abcd",
      "GET /v5/order/history?category=option&symbol=BTC-26MAR27-90000-C-USDT&orderStatus=Cancelled%2CRejected%2CDeactivated&limit=50 key=key-abcd",
    ]);
    expect(hits.some((h) => h.includes("/elsewhere"))).toBe(false);
  });
});
