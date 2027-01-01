// HC-TR-358, HC-TR-359 (ADR-179): the CoinSwitch account reader. It can only read; a failed or unknown answer is an
// error and never an empty account. The answers below are built from Bybit's documented fields and from the empty
// lists CoinSwitch gave on 20 Dec 2026: no row of a real account was ever recorded (GAPS #212).
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TradingFetch } from "../delta/trading.js";
import { AccountReadError } from "../port/account.js";
import { COINSWITCH_ACCOUNT_PATHS, COINSWITCH_KEY_FORM, COINSWITCH_OPEN_ORDERS_PAGE_CAP, COINSWITCH_OPTION_COINS, COINSWITCH_POSITIONS_PAGE_CAP, COINSWITCH_REFUSED, COINSWITCH_SECRET_FORM, CoinswitchAccountReader, fieldNames } from "./account.js";

// RFC 8032 test vector 1: a published key pair, not anybody's key
const CREDS = { apiKey: "key-abcd", apiSecret: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60" };
const ok = (result: unknown): { status: number; body: string } => ({ status: 200, body: JSON.stringify({ retCode: 0, retMsg: "OK", result, retExtInfo: {}, time: 1_766_000_000_000 }) });
const WALLET = ok({ list: [{ accountType: "UNIFIED", totalEquity: "1250.50", totalAvailableBalance: "900.00", coin: [{ coin: "USDT", walletBalance: "1200.000", equity: "1250.5", usdValue: "1250.1" }] }] });
const NO_POSITIONS = ok({ category: "option", list: [], nextPageCursor: "" });

interface Sent {
  url: string;
  method: string;
  keys: string[];
  headers: Record<string, string>;
}
/** A transport that answers by path (a list is served one answer a call) and records what it was sent. */
function transport(answers: Record<string, { status: number; body: string } | { status: number; body: string }[]>): { fetch: TradingFetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: TradingFetch = (url, init) => {
    sent.push({ url, method: init.method, keys: Object.keys(init).sort(), headers: init.headers });
    const path = new URL(url).pathname;
    const answer = answers[path];
    const next = Array.isArray(answer) ? answer.shift() : answer;
    if (!next) return Promise.reject(new Error(`no answer scripted for ${path}`));
    return Promise.resolve({ status: next.status, text: () => Promise.resolve(next.body) });
  };
  return { fetch, sent };
}
const reader = (fetch: TradingFetch, more: Record<string, unknown> = {}): CoinswitchAccountReader => new CoinswitchAccountReader({ baseUrl: "https://dma.test", fetch, minIntervalMs: 0, now: () => 1_766_000_000_000, ...more });
const failure = async (p: Promise<unknown>): Promise<AccountReadError> => {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof AccountReadError)) throw new Error("expected an AccountReadError");
  return e;
};

describe("HC-TR-358 the CoinSwitch reader can only read (ADR-179)", () => {
  it("HC-TR-358 the CoinSwitch reader sends only GET, only to its own paths, with no body, whatever it is asked", async () => {
    const t = transport({
      "/v5/account/wallet-balance": WALLET,
      "/v5/position/list": [ok({ list: [{ symbol: "BTC-26MAR27-90000-C-USDT", side: "Buy", size: "0.01" }], nextPageCursor: "next-1" }), NO_POSITIONS],
    });
    const r = reader(t.fetch);
    expect(await r.verify(CREDS)).toEqual({ ok: true });
    await r.getBalances(CREDS);
    await r.getPositions(CREDS);
    expect(t.sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET https://dma.test/v5/account/wallet-balance?accountType=UNIFIED",
      "GET https://dma.test/v5/account/wallet-balance?accountType=UNIFIED",
      "GET https://dma.test/v5/position/list?category=option&limit=200",
      "GET https://dma.test/v5/position/list?category=option&limit=200&cursor=next-1",
    ]);
    expect(COINSWITCH_ACCOUNT_PATHS).toEqual(["/v5/account/wallet-balance", "/v5/position/list", "/v5/order/realtime", "/v5/order/history", "/v5/execution/list"]);
    for (const s of t.sent) {
      expect(s.keys).toEqual(["headers", "method", "signal"]); // no body is ever sent
      expect(COINSWITCH_ACCOUNT_PATHS).toContain(new URL(s.url).pathname);
      expect(s.headers["X-AUTH-APIKEY"]).toBe("key-abcd");
      expect(s.headers["X-AUTH-EPOCH"]).toBe("1766000000000");
      expect(JSON.stringify(s.headers)).not.toContain(CREDS.apiSecret); // the secret signs; it never travels
    }
  });

  it("HC-TR-358 the reader's source names five addresses, all of them reads, and no method but GET, however they are quoted", () => {
    for (const file of ["account.ts", "sign.ts"]) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      // any other method, as a word, in any quotes or none
      expect(source.match(/\b(POST|PUT|DELETE|PATCH)\b/g) ?? [], `${file} names a method that writes`).toEqual([]);
      for (const never of ["/dma/", "funds/transfer", "body:"]) expect(source, `${file} must not contain ${never}`).not.toContain(never);
      // every address in the source, whole, whatever quotes it sits in: five reads in the reader (ADR-180 added the
      // orders, the order history and the fills), none in the signer, and nothing that places, changes or cancels
      expect(source.match(/\/v5\/[A-Za-z0-9/_-]+/g) ?? []).toEqual(file === "account.ts" ? ["/v5/account/wallet-balance", "/v5/position/list", "/v5/order/realtime", "/v5/order/history", "/v5/execution/list"] : []);
    }
  });

  it("HC-TR-358 the reader refuses to exist under NODE_ENV=test without an injected transport", () => {
    expect(() => new CoinswitchAccountReader({ baseUrl: "https://dma.test", nodeEnv: "test" })).toThrow("trading safety: the CoinSwitch account reader must not reach a real account when NODE_ENV=test");
    expect(() => new CoinswitchAccountReader({ baseUrl: "https://dma.test" })).toThrow("trading safety"); // vitest runs with NODE_ENV=test
    expect(() => new CoinswitchAccountReader({ baseUrl: "https://dma.test", nodeEnv: "development" })).not.toThrow();
  });

  it("HC-TR-358 a key or a secret of the wrong form is never signed with: no request is sent", async () => {
    const t = transport({ "/v5/account/wallet-balance": WALLET, "/v5/position/list": NO_POSITIONS });
    const r = reader(t.fetch);
    expect(await r.verify({ ...CREDS, apiSecret: "my-secret" })).toEqual({ ok: false, code: "malformed", message: COINSWITCH_SECRET_FORM });
    expect(await r.verify({ ...CREDS, apiKey: "two words" })).toEqual({ ok: false, code: "malformed", message: COINSWITCH_KEY_FORM });
    expect(await failure(r.getBalances({ ...CREDS, apiSecret: "my-secret" }))).toMatchObject({ kind: "refused", message: COINSWITCH_SECRET_FORM });
    expect(await failure(r.getPositions({ ...CREDS, apiKey: "two words" }))).toMatchObject({ kind: "refused", message: COINSWITCH_KEY_FORM });
    expect(t.sent).toEqual([]);
  });

  it("HC-TR-358 calls are spaced: a second call waits for its slot", async () => {
    const t = transport({ "/v5/account/wallet-balance": WALLET });
    const slept: number[] = [];
    const r = reader(t.fetch, { minIntervalMs: 250, sleep: (ms: number) => (slept.push(ms), Promise.resolve()) });
    await r.getBalances(CREDS);
    await r.getBalances(CREDS);
    expect(slept).toEqual([250]);
    // the default wait (a real one, of a millisecond here) serves a call as well; the clock stands still, so the second call always waits
    const plain = new CoinswitchAccountReader({ baseUrl: "https://dma.test", fetch: t.fetch, minIntervalMs: 1, now: () => 1_766_000_000_000 });
    await Promise.all([plain.getBalances(CREDS), plain.getBalances(CREDS)]);
    expect(t.sent).toHaveLength(4);
    // and the default clock is the real one: the instant sent is now, in milliseconds
    const before = Date.now();
    await new CoinswitchAccountReader({ baseUrl: "https://dma.test", fetch: t.fetch, minIntervalMs: 0 }).getBalances(CREDS);
    const sentAt = Number(t.sent.at(-1)!.headers["X-AUTH-EPOCH"]);
    expect(sentAt).toBeGreaterThanOrEqual(before);
    expect(sentAt).toBeLessThanOrEqual(Date.now());
  });
});

describe("HC-SH-154 a key is checked with one signed read (ADR-179)", () => {
  it("HC-SH-154 a key CoinSwitch serves is accepted whatever the account holds, an empty account too", async () => {
    for (const result of [{ list: [] }, { list: [{ coin: [] }] }, { something: "else" }, null]) {
      const t = transport({ "/v5/account/wallet-balance": ok(result) });
      expect(await reader(t.fetch).verify(CREDS)).toEqual({ ok: true });
      expect(t.sent).toHaveLength(1);
    }
  });

  it("HC-SH-154 a key CoinSwitch refuses is refused in plain words; a venue that cannot be asked says nothing about the key", async () => {
    const verify = (answer: { status: number; body: string }) => reader(transport({ "/v5/account/wallet-balance": answer }).fetch).verify(CREDS);
    expect(await verify({ status: 401, body: '{"message":"Invalid Access"}' })).toEqual({ ok: false, code: "refused", message: COINSWITCH_REFUSED });
    expect(await verify({ status: 403, body: "" })).toEqual({ ok: false, code: "refused", message: COINSWITCH_REFUSED });
    expect(await verify({ status: 500, body: "boom" })).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch answered HTTP 500" });
    expect(await verify({ status: 302, body: "" })).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch answered HTTP 302" });
    // the venue's own error: its code is shown, its sentence is not
    expect(await verify({ status: 200, body: JSON.stringify({ retCode: 10003, retMsg: "API key is invalid. key-abcd" }) })).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch answered with its error code 10003" });
    expect(await verify({ status: 200, body: "<html>" })).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch answered with something that is not JSON" });
    // an envelope of another form: the key is not accepted, and the names of what was sent (never a value) go back for the log
    expect(await verify({ status: 200, body: JSON.stringify({ message: "key-abcd refused", data: {} }) })).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch answered the request in a form HapieCoin does not know yet", fields: ["data", "message"] });
  });

  it("HC-SH-154 the network's own words are never passed on: timed out, a refused redirect, or a network error", async () => {
    const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    const cases: [unknown, string][] = [
      [aborted, "CoinSwitch could not be reached (timed out)"],
      [new Error("the exchange answered with a redirect, which is never followed"), "CoinSwitch could not be reached (it answered with a redirect, which is never followed)"],
      [new TypeError("fetch failed: header X-AUTH-APIKEY key-abcd"), "CoinSwitch could not be reached (network error)"],
      ["a thrown string", "CoinSwitch could not be reached (network error)"],
    ];
    for (const [thrown, message] of cases) {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a transport may reject with anything
      expect(await reader(() => Promise.reject(thrown)).verify(CREDS)).toEqual({ ok: false, code: "unavailable", message });
    }
    // the reader's own time limit: the request is abandoned and reported as timed out
    const hung: TradingFetch = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(aborted)));
    expect(await reader(hung, { timeoutMs: 1 }).verify(CREDS)).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch could not be reached (timed out)" });
    // anything else that goes wrong before the request leaves is "could not be asked", never an accepted key
    const broken = reader(transport({}).fetch, {
      now: () => {
        throw new Error("no clock");
      },
    });
    expect(await broken.verify(CREDS)).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch could not be asked" });
    // for the log, the class of what went wrong and never its words (a thrown error's text is not ours to vouch for)
    expect(await failure(broken.getBalances(CREDS))).toMatchObject({ kind: "unavailable", message: "CoinSwitch could not be asked", detail: "Error" });
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- a clock may throw anything
    expect(await failure(reader(transport({}).fetch, { now: () => { throw "no clock"; } }).getBalances(CREDS))).toMatchObject({ detail: "not an error object" });
    // a clock that gives no instant is the same: nothing is signed with "NaN" and nothing is sent
    const t = transport({ "/v5/account/wallet-balance": WALLET });
    for (const instant of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 1e21]) expect(await reader(t.fetch, { now: () => instant }).verify(CREDS)).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch could not be asked" });
    // the signer's own fixed sentence is what the log gets for it
    expect(await failure(reader(t.fetch, { now: () => Number.NaN }).getBalances(CREDS))).toMatchObject({ detail: "CoinSwitch signing: not an instant in milliseconds" });
    expect(t.sent).toEqual([]);
    // a failure that is the exchange's own carries no such detail
    expect((await failure(reader(transport({ "/v5/account/wallet-balance": { status: 503, body: "" } }).fetch).getBalances(CREDS))).detail).toBeNull();
  });
});

describe("HC-TR-359 the balance is what CoinSwitch reported, or an error (ADR-179)", () => {
  const balances = (result: unknown) => reader(transport({ "/v5/account/wallet-balance": ok(result) }).fetch).getBalances(CREDS);

  it("HC-TR-359 the account's equity, what is free, and one row a coin, as canonical decimals", async () => {
    expect(await reader(transport({ "/v5/account/wallet-balance": WALLET }).fetch).getBalances(CREDS)).toEqual({
      equityUsd: "1250.5",
      availableUsd: "900",
      coins: [{ coin: "USDT", walletBalance: "1200", equity: "1250.5", usdValue: "1250.1" }],
    });
  });

  it("HC-TR-359 a balance with no coins reads as no balance reported, not zero", async () => {
    expect(await balances({ list: [] })).toEqual({ equityUsd: null, availableUsd: null, coins: [] });
    expect(await balances({ list: [{ accountType: "UNIFIED", coin: [] }] })).toEqual({ equityUsd: null, availableUsd: null, coins: [] });
    expect(await balances({ list: [{ accountType: "UNIFIED" }] })).toEqual({ equityUsd: null, availableUsd: null, coins: [] });
  });

  it("HC-TR-359 a figure the venue left empty, or gave in another form, is shown as absent and never as a number", async () => {
    expect(await balances({ list: [{ totalEquity: "", totalAvailableBalance: 12, coin: [{ coin: "BTC", walletBalance: "0.0100", equity: "n/a", usdValue: "" }] }] })).toEqual({
      equityUsd: null,
      availableUsd: null,
      coins: [{ coin: "BTC", walletBalance: "0.01", equity: null, usdValue: null }],
    });
  });

  it("HC-TR-359 an answer in a form HapieCoin does not know is an error that names its fields and no value", async () => {
    expect(await failure(balances({ accounts: [] }))).toMatchObject({ kind: "unexpected", message: "CoinSwitch answered the balance in a form HapieCoin does not know yet", fields: ["accounts"] });
    expect(await failure(balances(null))).toMatchObject({ kind: "unexpected", fields: [] });
    expect(await failure(balances({ list: [{ coin: [] }, { coin: [] }] }))).toMatchObject({ kind: "unexpected", message: "CoinSwitch answered the balance (several accounts where one was asked for) in a form HapieCoin does not know yet" });
    const noBalance = await failure(balances({ list: [{ coin: [{ coin: "USDT", walletBalance: "", secret_note: "1234.5" }] }] }));
    expect(noBalance).toMatchObject({ kind: "unexpected", message: "CoinSwitch answered a coin's balance in a form HapieCoin does not know yet", fields: ["coin", "secret_note", "walletBalance"] });
    expect(JSON.stringify([noBalance.message, noBalance.fields])).not.toContain("1234.5");
    expect(await failure(balances({ list: [{ coin: [{ walletBalance: "1" }] }] }))).toMatchObject({ kind: "unexpected", fields: ["walletBalance"] });
  });

  it("HC-TR-359 a venue that does not answer the balance read is an error, never an empty balance", async () => {
    const down = reader(transport({ "/v5/account/wallet-balance": { status: 503, body: "" } }).fetch);
    expect(await failure(down.getBalances(CREDS))).toMatchObject({ kind: "unavailable", message: "CoinSwitch answered HTTP 503" });
    const refused = reader(transport({ "/v5/account/wallet-balance": { status: 401, body: "" } }).fetch);
    expect(await failure(refused.getBalances(CREDS))).toMatchObject({ kind: "refused", message: COINSWITCH_REFUSED });
  });

  it("HC-TR-359 only field names of an ordinary form are ever named, sorted, and nothing of a list or a bare value", () => {
    expect(fieldNames({ b: 1, a: 2, "odd name": 3, ["x".repeat(41)]: 4 })).toEqual(["a", "b"]);
    expect(fieldNames([{ a: 1 }])).toEqual([]);
    expect(fieldNames("text")).toEqual([]);
    expect(fieldNames(null)).toEqual([]);
  });
});

describe("HC-TR-359 the positions are every open position, or an error (ADR-179)", () => {
  const row = (more: Record<string, unknown>) => ({ symbol: "BTC-26MAR27-90000-C-USDT", side: "Buy", size: "0.01", avgPrice: "1500.50", markPrice: "1620", unrealisedPnl: "1.195", ...more });
  const positions = (...pages: unknown[]) => reader(transport({ "/v5/position/list": pages.map((p) => ok(p)) }).fetch).getPositions(CREDS);

  it("HC-TR-359 a sold option is side sell with a positive size; a bought one is side buy", async () => {
    expect(await positions({ list: [row({}), row({ symbol: "ETH-26MAR27-2000-P-USDT", side: "Sell", size: "1.50", avgPrice: "", markPrice: "88.1", unrealisedPnl: "-3.2" })], nextPageCursor: "" })).toEqual([
      { symbol: "BTC-26MAR27-90000-C-USDT", side: "buy", size: "0.01", entryPrice: "1500.5", mark: "1620", unrealizedPnl: "1.195" },
      { symbol: "ETH-26MAR27-2000-P-USDT", side: "sell", size: "1.5", entryPrice: null, mark: "88.1", unrealizedPnl: "-3.2" },
    ]);
  });

  it("HC-TR-359 a row that holds nothing (an empty side, or a size of zero) is not a position", async () => {
    expect(await positions({ list: [row({ side: "", size: "" }), row({ side: "", size: "0" }), row({ side: "Buy", size: "0.00" }), row({ side: "Sell", size: "0.1" })] })).toEqual([
      { symbol: "BTC-26MAR27-90000-C-USDT", side: "sell", size: "0.1", entryPrice: "1500.5", mark: "1620", unrealizedPnl: "1.195" },
    ]);
    expect(await positions({ list: [] })).toEqual([]);
  });

  it("HC-TR-359 positions are read to the last page; the cursor is sent as it was given", async () => {
    const t = transport({ "/v5/position/list": [ok({ list: [row({})], nextPageCursor: "page_token%3D2%26" }), ok({ list: [row({ side: "Sell" })], nextPageCursor: "" })] });
    const got = await reader(t.fetch).getPositions(CREDS);
    expect(got.map((p) => p.side)).toEqual(["buy", "sell"]);
    expect(t.sent.map((s) => s.url)).toEqual(["https://dma.test/v5/position/list?category=option&limit=200", "https://dma.test/v5/position/list?category=option&limit=200&cursor=page_token%253D2%2526"]);
  });

  it("HC-TR-359 a list that does not end, or repeats itself, is an error and never a shorter list", async () => {
    const endless = Array.from({ length: COINSWITCH_POSITIONS_PAGE_CAP + 1 }, (_, i) => ({ list: [row({})], nextPageCursor: `c${i}` }));
    const t = transport({ "/v5/position/list": endless.map((p) => ok(p)) });
    expect(await failure(reader(t.fetch).getPositions(CREDS))).toMatchObject({ kind: "unexpected", message: "CoinSwitch's positions did not end within 3 pages of 200" });
    expect(t.sent).toHaveLength(COINSWITCH_POSITIONS_PAGE_CAP);
    expect(await failure(positions({ list: [row({})], nextPageCursor: "same" }, { list: [row({})], nextPageCursor: "same" }))).toMatchObject({ kind: "unexpected", message: "CoinSwitch's positions could not be read to their end (the list repeats itself)" });
  });

  it("HC-TR-359 a page with no rows is the end even when it names a further page, so an exchange that always names one is read in two requests", async () => {
    const t = transport({ "/v5/position/list": [ok({ list: [row({})], nextPageCursor: "more" }), ok({ list: [], nextPageCursor: "more" }), ok({ list: [row({ side: "Sell" })], nextPageCursor: "" })] });
    expect((await reader(t.fetch).getPositions(CREDS)).map((p) => p.side)).toEqual(["buy"]);
    expect(t.sent).toHaveLength(2); // the third answer is never asked for
    // an empty first page that names a further page is an account with no positions
    const empty = transport({ "/v5/position/list": [ok({ list: [], nextPageCursor: "more" })] });
    expect(await reader(empty.fetch).getPositions(CREDS)).toEqual([]);
    expect(empty.sent).toHaveLength(1);
  });

  it("HC-TR-359 a row that cannot be read fails the whole read and names its fields: it is never left out", async () => {
    for (const bad of [row({ side: "Long" }), row({ side: "", size: "0.3" }), row({ size: "-0.01" }), row({ size: "lots" }), { symbol: "BTC-26MAR27-90000-C-USDT", side: "Buy" }, row({ symbol: "" }), "text"]) {
      const e = await failure(positions({ list: [row({}), bad] }));
      expect(e).toMatchObject({ kind: "unexpected", message: "CoinSwitch answered a position in a form HapieCoin does not know yet" });
      expect(e.fields.join(",")).not.toMatch(/0\.3|lots|Long/);
    }
    expect(await failure(positions({ rows: [] }))).toMatchObject({ kind: "unexpected", message: "CoinSwitch answered the positions in a form HapieCoin does not know yet", fields: ["rows"] });
    // a failure on a later page fails the read as well: the first page is not returned alone
    const t = transport({ "/v5/position/list": [ok({ list: [row({})], nextPageCursor: "c1" }), { status: 500, body: "" }] });
    expect(await failure(reader(t.fetch).getPositions(CREDS))).toMatchObject({ kind: "unavailable", message: "CoinSwitch answered HTTP 500" });
  });
});

describe("HC-TR-358 against a server that answers with a redirect, the key goes nowhere else (ADR-178, ADR-179)", () => {
  let server: Server | null = null;
  afterEach(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    server = null;
  });

  it("HC-TR-358 a signed read answered with 307 is not sent to the address the answer names", async () => {
    const hits: string[] = [];
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url} key=${String(req.headers["x-auth-apikey"] ?? "none")}`);
      if (req.url?.startsWith("/elsewhere")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ retCode: 0, result: { list: [] } }));
        return;
      }
      res.writeHead(307, { Location: `/elsewhere${req.url}` });
      res.end();
    });
    await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", () => ready()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // the real network: no stand-in transport, so the reader must be told it is not under test
    const r = new CoinswitchAccountReader({ baseUrl: base, nodeEnv: "development", minIntervalMs: 0 });
    expect(await r.verify(CREDS)).toEqual({ ok: false, code: "unavailable", message: "CoinSwitch could not be reached (it answered with a redirect, which is never followed)" });
    expect(await failure(r.getPositions(CREDS))).toMatchObject({ kind: "unavailable" });
    expect(hits).toEqual(["GET /v5/account/wallet-balance?accountType=UNIFIED key=key-abcd", "GET /v5/position/list?category=option&limit=200 key=key-abcd"]);
  });
});

describe("HC-TR-363 the account's recent orders and fills are what CoinSwitch reported, or an error (ADR-180)", () => {
  const T0 = 1_766_000_000_000;
  const order = (more: Record<string, unknown>) => ({ orderId: "ord-1", orderLinkId: "hc-leg1-1", symbol: "BTC-26MAR27-90000-C-USDT", side: "Buy", orderType: "Limit", price: "1500.50", qty: "0.01", orderStatus: "Filled", avgPrice: "1499.9", cumExecQty: "0.01", cumExecFee: "0.0145", reduceOnly: false, cancelType: "UNKNOWN", rejectReason: "EC_NoError", createdTime: String(T0), updatedTime: String(T0 + 500), ...more });
  const fill = (more: Record<string, unknown>) => ({ execId: "exec-1", orderId: "ord-1", orderLinkId: "hc-leg1-1", symbol: "BTC-26MAR27-90000-C-USDT", side: "Buy", execPrice: "1499.9", execQty: "0.01", execFee: "0.0145", feeCurrency: "USDT", feeRate: "0.0003", isMaker: false, execType: "Trade", extraFees: "", execTime: String(T0 + 400), ...more });
  const list = (rows: unknown[], next = "") => ok({ category: "option", list: rows, nextPageCursor: next });
  const NONE = list([]);
  /** Open orders, recent closed orders, the history, then a page of fills a coin. */
  const account = (parts: { open?: unknown[]; closed?: unknown; history?: unknown; fills?: unknown[] } = {}) =>
    transport({
      "/v5/order/realtime": [list(parts.open ?? []), (parts.closed as { status: number; body: string } | undefined) ?? NONE],
      "/v5/order/history": [(parts.history as { status: number; body: string } | undefined) ?? NONE],
      "/v5/execution/list": (parts.fills as { status: number; body: string }[] | undefined) ?? COINSWITCH_OPTION_COINS.map(() => NONE),
    });

  it("HC-TR-363 the orders and fills are asked for with seven reads: the open orders, the recent closed ones, the history, and the fills of each coin", async () => {
    const t = account();
    expect(await reader(t.fetch).getActivity(CREDS)).toEqual({ orders: [], fills: [], gaps: [] });
    expect(t.sent.map((x) => `${x.method} ${x.url.replace("https://dma.test", "")}`)).toEqual([
      "GET /v5/order/realtime?category=option&limit=50",
      "GET /v5/order/realtime?category=option&openOnly=1&limit=50",
      "GET /v5/order/history?category=option&limit=50",
      "GET /v5/execution/list?category=option&baseCoin=BTC&limit=50",
      "GET /v5/execution/list?category=option&baseCoin=ETH&limit=50",
      "GET /v5/execution/list?category=option&baseCoin=SOL&limit=50",
      "GET /v5/execution/list?category=option&baseCoin=XAUT&limit=50",
    ]);
    for (const x of t.sent) expect(x.keys).toEqual(["headers", "method", "signal"]); // reads, with no body
  });

  it("HC-TR-363 an order is its id, symbol, side, size and state as CoinSwitch gave them; an order listed twice is one order, and gains the tax its history row alone carries", async () => {
    const resting = order({ orderId: "ord-2", orderLinkId: "", orderStatus: "New", avgPrice: "", cumExecQty: "0", cumExecFee: "0", side: "Sell", reduceOnly: true, createdTime: String(T0 + 60_000), updatedTime: "soon" });
    const t = account({ open: [resting], closed: list([order({})]), history: list([order({ optionTaxMarkupFee: "0.0026" }), order({ orderId: "ord-0", orderStatus: "SomethingNew", createdTime: T0 - 60_000, orderType: 7, reduceOnly: "no" })]) });
    const { orders, gaps } = await reader(t.fetch).getActivity(CREDS);
    expect(gaps).toEqual([]);
    expect(orders).toEqual([
      { orderId: "ord-2", clientOrderId: null, symbol: "BTC-26MAR27-90000-C-USDT", side: "sell", type: "Limit", price: "1500.5", qty: "0.01", status: "New", filledQty: "0", avgFillPrice: null, fee: "0", taxFee: null, reduceOnly: true, cancelType: "UNKNOWN", rejectReason: "EC_NoError", createdAt: new Date(T0 + 60_000).toISOString(), updatedAt: null },
      { orderId: "ord-1", clientOrderId: "hc-leg1-1", symbol: "BTC-26MAR27-90000-C-USDT", side: "buy", type: "Limit", price: "1500.5", qty: "0.01", status: "Filled", filledQty: "0.01", avgFillPrice: "1499.9", fee: "0.0145", taxFee: "0.0026", reduceOnly: false, cancelType: "UNKNOWN", rejectReason: "EC_NoError", createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 500).toISOString() },
      // a state HapieCoin has no name for is kept as it came; a figure in another form is absent, never guessed
      { orderId: "ord-0", clientOrderId: "hc-leg1-1", symbol: "BTC-26MAR27-90000-C-USDT", side: "buy", type: null, price: "1500.5", qty: "0.01", status: "SomethingNew", filledQty: "0.01", avgFillPrice: "1499.9", fee: "0.0145", taxFee: null, reduceOnly: null, cancelType: "UNKNOWN", rejectReason: "EC_NoError", createdAt: new Date(T0 - 60_000).toISOString(), updatedAt: new Date(T0 + 500).toISOString() },
    ]);
  });

  it("HC-TR-363 an order open at one read and filled by the next is shown filled: of two copies of one order the fresher is kept", async () => {
    const resting = order({ orderStatus: "New", avgPrice: "", cumExecQty: "0", cumExecFee: "0", updatedTime: String(T0) });
    const filled = order({ updatedTime: String(T0 + 100) });
    // the open orders read first, the closed ones a moment later
    const moved = await reader(account({ open: [resting], closed: list([filled]) }).fetch).getActivity(CREDS);
    expect(moved.orders.map((o) => [o.orderId, o.status, o.filledQty, o.fee])).toEqual([["ord-1", "Filled", "0.01", "0.0145"]]);
    // with no time to go by, the copy of the later read of the quick lists is the order: an order does not go back from closed to open
    const untimed = await reader(account({ open: [order({ orderStatus: "New", updatedTime: "" })], closed: list([order({ updatedTime: "" })]) }).fetch).getActivity(CREDS);
    expect(untimed.orders.map((o) => o.status)).toEqual(["Filled"]);
    // the history may lag: its copy wins only when its time is later, and it still gives its tax when it loses
    const lagging = await reader(account({ closed: list([filled]), history: list([order({ orderStatus: "New", updatedTime: String(T0), optionTaxMarkupFee: "0.0026" })]) }).fetch).getActivity(CREDS);
    expect(lagging.orders.map((o) => [o.status, o.taxFee])).toEqual([["Filled", "0.0026"]]);
    const untimedHistory = await reader(account({ closed: list([order({ updatedTime: "" })]), history: list([order({ orderStatus: "New", updatedTime: "" })]) }).fetch).getActivity(CREDS);
    expect(untimedHistory.orders.map((o) => o.status)).toEqual(["Filled"]);
    const ahead = await reader(account({ open: [resting], history: list([order({ orderStatus: "Cancelled", updatedTime: String(T0 + 900) })]) }).fetch).getActivity(CREDS);
    expect(ahead.orders.map((o) => o.status)).toEqual(["Cancelled"]);
    // a tax the fresher copy carries itself is kept too
    const taxed = await reader(account({ open: [resting], closed: list([order({ updatedTime: String(T0 + 100), optionTaxMarkupFee: "0.003" })]) }).fetch).getActivity(CREDS);
    expect(taxed.orders.map((o) => o.taxFee)).toEqual(["0.003"]);
  });

  it("HC-TR-363 a fill is its id, symbol, side, price and size, with the fee and any further charge exactly as sent; fills of every coin come newest first", async () => {
    const eth = fill({ execId: "exec-2", symbol: "ETH-26MAR27-2000-P-USDT", side: "Sell", execPrice: "88.10", execQty: "1.5", isMaker: true, extraFees: '[{"feeType":"GST","feeAmount":"0.002"}]', execTime: String(T0 + 900), orderLinkId: "" });
    // the form of further charges was never seen: sent as a list, an object or a number they are kept as their JSON text, never dropped
    const asList = fill({ execId: "exec-3", extraFees: [{ feeType: "GST", feeAmount: "0.002" }], execTime: String(T0 + 300) });
    const asObject = fill({ execId: "exec-4", extraFees: { GST: "0.002" }, execTime: String(T0 + 200) });
    const asNumber = fill({ execId: "exec-5", extraFees: 0.002, execTime: String(T0 + 100) });
    const none = [fill({ execId: "exec-6", extraFees: [], execTime: String(T0 + 50) }), fill({ execId: "exec-7", extraFees: null, execTime: String(T0 + 40) }), fill({ execId: "exec-8", extraFees: "  ", execTime: String(T0 + 30) })];
    const charged = await reader(account({ fills: [list([asList, asObject, asNumber, ...none]), NONE, NONE, NONE] }).fetch).getActivity(CREDS);
    expect(charged.fills.map((f) => [f.fillId, f.extraFees])).toEqual([["exec-3", '[{"feeType":"GST","feeAmount":"0.002"}]'], ["exec-4", '{"GST":"0.002"}'], ["exec-5", "0.002"], ["exec-6", null], ["exec-7", null], ["exec-8", null]]);
    const old = fill({ execId: "exec-0", execTime: "never", execFee: "", feeRate: "n/a", isMaker: "false", execType: 3 });
    const t = account({ fills: [list([fill({}), old]), list([eth]), NONE, NONE] });
    const { fills, gaps } = await reader(t.fetch).getActivity(CREDS);
    expect(gaps).toEqual([]);
    expect(fills).toEqual([
      { fillId: "exec-2", orderId: "ord-1", clientOrderId: null, symbol: "ETH-26MAR27-2000-P-USDT", side: "sell", price: "88.1", qty: "1.5", fee: "0.0145", feeCurrency: "USDT", feeRate: "0.0003", maker: true, type: "Trade", extraFees: '[{"feeType":"GST","feeAmount":"0.002"}]', at: new Date(T0 + 900).toISOString() },
      { fillId: "exec-1", orderId: "ord-1", clientOrderId: "hc-leg1-1", symbol: "BTC-26MAR27-90000-C-USDT", side: "buy", price: "1499.9", qty: "0.01", fee: "0.0145", feeCurrency: "USDT", feeRate: "0.0003", maker: false, type: "Trade", extraFees: null, at: new Date(T0 + 400).toISOString() },
      { fillId: "exec-0", orderId: "ord-1", clientOrderId: "hc-leg1-1", symbol: "BTC-26MAR27-90000-C-USDT", side: "buy", price: "1499.9", qty: "0.01", fee: null, feeCurrency: "USDT", feeRate: null, maker: null, type: null, extraFees: null, at: null },
    ]);
  });

  it("HC-TR-363 a part that could not be read beside the open orders is named as a gap, and what was read is still given: never passed off as the whole", async () => {
    const t = account({
      open: [order({ orderId: "ord-9", orderStatus: "New" })],
      closed: { status: 500, body: "" },
      history: list([order({}), { orderId: "ord-x", secret_note: "1234.5" }]),
      fills: [list([fill({})]), ok({ rows: [] }), { status: 200, body: JSON.stringify({ retCode: 10001, retMsg: "baseCoin invalid" }) }, list([fill({ execId: "exec-7" }), { execId: "exec-8", symbol: "XAUT-1", side: "Buy", execPrice: "1", execQty: "-1" }])],
    });
    const got = await reader(t.fetch).getActivity(CREDS);
    expect(got.orders.map((o) => o.orderId)).toEqual(["ord-9"]); // the history page with a row that cannot be read gives none of its rows
    expect(got.fills.map((f) => f.fillId)).toEqual(["exec-1"]); // and so the XAUT page: its good row is not kept beside a bad one
    expect(got.gaps).toEqual([
      { what: "the recent closed orders", reason: "CoinSwitch answered HTTP 500", fields: [] },
      { what: "the order history", reason: "CoinSwitch answered an order in a form HapieCoin does not know yet", fields: ["orderId", "secret_note"] },
      { what: "the ETH fills", reason: "CoinSwitch answered the ETH fills in a form HapieCoin does not know yet", fields: ["rows"] },
      { what: "the SOL fills", reason: "CoinSwitch answered with its error code 10001", fields: [] },
      { what: "the XAUT fills", reason: "CoinSwitch answered a fill in a form HapieCoin does not know yet", fields: ["execId", "execPrice", "execQty", "side", "symbol"] },
    ]);
    expect(JSON.stringify(got.gaps)).not.toContain("1234.5");
  });

  it("HC-TR-363 a fill that cannot be read (no id, no price, a side HapieCoin does not know, a negative size) makes its coin a gap; it is never left out of a list that looks whole", async () => {
    for (const bad of [{ execId: "exec-9" }, fill({ execId: "" }), fill({ side: "Long" }), fill({ execPrice: "n/a" }), fill({ execQty: "" }), fill({ execQty: "-0.01" }), "text"]) {
      const got = await reader(account({ fills: [list([fill({}), bad]), NONE, NONE, NONE] }).fetch).getActivity(CREDS);
      expect(got.fills).toEqual([]);
      expect(got.gaps.map((g) => [g.what, g.reason])).toEqual([["the BTC fills", "CoinSwitch answered a fill in a form HapieCoin does not know yet"]]);
    }
  });

  it("HC-TR-363 the open orders must be whole: a failure there, or a key CoinSwitch refuses anywhere, fails the read", async () => {
    const down = transport({ "/v5/order/realtime": [{ status: 503, body: "" }] });
    expect(await failure(reader(down.fetch).getActivity(CREDS))).toMatchObject({ kind: "unavailable", message: "CoinSwitch answered HTTP 503" });
    for (const bad of [order({ side: "Long" }), order({ qty: "-1" }), order({ qty: "some" }), order({ orderId: "" }), order({ orderStatus: "" }), { orderId: "o", symbol: "s" }, "text"]) {
      expect(await failure(reader(account({ open: [order({}), bad] }).fetch).getActivity(CREDS))).toMatchObject({ kind: "unexpected", message: "CoinSwitch answered an order in a form HapieCoin does not know yet" });
    }
    expect(await failure(reader(transport({ "/v5/order/realtime": [ok({ orders: [] })] }).fetch).getActivity(CREDS))).toMatchObject({ kind: "unexpected", message: "CoinSwitch answered the open orders in a form HapieCoin does not know yet", fields: ["orders"] });
    // a refused key is no gap: nothing of the account is shown for it
    const refusedLater = account({ closed: { status: 401, body: "" } });
    expect(await failure(reader(refusedLater.fetch).getActivity(CREDS))).toMatchObject({ kind: "refused", message: COINSWITCH_REFUSED });
    const refusedFills = account({ fills: [NONE, { status: 403, body: "" }, NONE, NONE] });
    expect(await failure(reader(refusedFills.fetch).getActivity(CREDS))).toMatchObject({ kind: "refused" });
    // a read that never left the server (here: the wait between two calls broke) is a gap like any other failure after the open orders, with its own words
    const broken = await reader(account().fetch, { sleep: () => Promise.reject(new Error("no timer")), minIntervalMs: 5 }).getActivity(CREDS);
    expect(broken.gaps.map((g) => g.reason)).toEqual(Array.from({ length: 6 }, () => "CoinSwitch could not be asked"));
    expect(broken.gaps.map((g) => g.what)).toEqual(["the recent closed orders", "the order history", "the BTC fills", "the ETH fills", "the SOL fills", "the XAUT fills"]);
  });

  it("HC-TR-363 the open orders are read to their last page; a list that does not end, or repeats itself, is an error", async () => {
    const paged = transport({ "/v5/order/realtime": [list([order({ orderId: "a" })], "c1"), list([order({ orderId: "b" })], "c2"), list([], "c3"), NONE], "/v5/order/history": [NONE], "/v5/execution/list": COINSWITCH_OPTION_COINS.map(() => NONE) });
    expect((await reader(paged.fetch).getActivity(CREDS)).orders.map((o) => o.orderId).sort()).toEqual(["a", "b"]);
    expect(paged.sent.slice(0, 3).map((x) => x.url.replace("https://dma.test", ""))).toEqual(["/v5/order/realtime?category=option&limit=50", "/v5/order/realtime?category=option&limit=50&cursor=c1", "/v5/order/realtime?category=option&limit=50&cursor=c2"]);
    const endless = transport({ "/v5/order/realtime": Array.from({ length: COINSWITCH_OPEN_ORDERS_PAGE_CAP + 1 }, (_, i) => list([order({ orderId: `o${i}` })], `c${i}`)) });
    expect(await failure(reader(endless.fetch).getActivity(CREDS))).toMatchObject({ kind: "unexpected", message: "CoinSwitch's open orders did not end within 3 pages of 50" });
    expect(endless.sent).toHaveLength(COINSWITCH_OPEN_ORDERS_PAGE_CAP);
    const looping = transport({ "/v5/order/realtime": [list([order({})], "same"), list([order({ orderId: "ord-3" })], "same")] });
    expect(await failure(reader(looping.fetch).getActivity(CREDS))).toMatchObject({ kind: "unexpected", message: "CoinSwitch's open orders could not be read to their end (the list repeats itself)" });
  });

  it("HC-TR-363 a time is shown only when it is plainly one in milliseconds: a count of seconds or of microseconds is no time, not a date in 1970 or the year 57968", async () => {
    const times = [String(T0), T0, "1766000000", "1767139200000000", "17660000000000000000", "0", -5, "2026-12-30", null, 9e15, String(Date.UTC(2015, 0, 1)), String(Date.UTC(2014, 11, 31)), String(Date.UTC(2100, 0, 1))];
    const t = account({ open: times.map((createdTime, i) => order({ orderId: `t${i}`, createdTime, orderStatus: "New" })) });
    const got = await reader(t.fetch).getActivity(CREDS);
    const at = (id: string) => got.orders.find((o) => o.orderId === id)!.createdAt;
    expect([at("t0"), at("t1")]).toEqual([new Date(T0).toISOString(), new Date(T0).toISOString()]);
    expect(at("t10")).toBe("2015-01-01T00:00:00.000Z");
    // seconds, microseconds, twenty digits, zero, a negative, a date in words, nothing, a number past 2100, and the day before 2015
    for (const id of ["t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t11", "t12"]) expect(at(id), id).toBeNull();
    // every time that is given is one the schema of the answer takes (four-digit years)
    for (const o of got.orders) if (o.createdAt !== null) expect(o.createdAt).toMatch(/^20\d{2}-/);
  });

  it("HC-TR-363 the export gives CoinSwitch's own answer to every read by name, untouched; a part that failed says why, and a refused key gives nothing", async () => {
    const wallet = { list: [{ accountType: "UNIFIED", totalEquity: "5", coin: [] }] };
    const t = transport({
      "/v5/account/wallet-balance": ok(wallet),
      "/v5/position/list": { status: 500, body: "" },
      "/v5/order/realtime": [list([order({})]), NONE],
      "/v5/order/history": [NONE],
      "/v5/execution/list": [list([fill({})]), NONE, { status: 200, body: JSON.stringify({ retCode: 10001 }) }, NONE],
    });
    const raw = await reader(t.fetch).exportRaw(CREDS);
    expect(Object.keys(raw)).toEqual(["balance", "positions", "openOrders", "closedOrders", "orderHistory", "fillsBTC", "fillsETH", "fillsSOL", "fillsXAUT"]);
    expect(raw["balance"]).toEqual(wallet);
    expect(raw["positions"]).toEqual({ error: "CoinSwitch answered HTTP 500" });
    expect(raw["openOrders"]).toEqual({ category: "option", list: [order({})], nextPageCursor: "" });
    expect(raw["fillsBTC"]).toEqual({ category: "option", list: [fill({})], nextPageCursor: "" });
    expect(raw["fillsSOL"]).toEqual({ error: "CoinSwitch answered with its error code 10001" });
    expect(t.sent.every((x) => x.method === "GET")).toBe(true);
    for (const x of t.sent) expect(x.keys).toEqual(["headers", "method", "signal"]); // reads, with no body
    expect(t.sent).toHaveLength(9);
    const refused = transport({ "/v5/account/wallet-balance": ok(wallet), "/v5/position/list": { status: 401, body: "" } });
    expect(await failure(reader(refused.fetch).exportRaw(CREDS))).toMatchObject({ kind: "refused" });
  });
});
