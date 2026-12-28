import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DeltaTradingClientImpl, FakeDeltaTradingClient, ORDER_HISTORY_PAGE_CAP, contractsFor, describeOrderError, futuresMarginUsd, marginThresholdMissing, roundToTick, shortOptionMarginUsd, signDeltaRequest, type TradingFetch } from "./trading.js";

const BASE = "https://cdn-ind.testnet.example";
const CREDS = { apiKey: "key-1", apiSecret: "secret-1" };

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
  throwError?: Error;
  hang?: boolean;
}
function fakeFetch(handler: (url: URL, init: { method: string; headers: Record<string, string>; body?: string }, call: number) => Reply) {
  const calls: { url: URL; init: { method: string; headers: Record<string, string>; body?: string } }[] = [];
  const impl: TradingFetch = (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    const reply = handler(url, init, calls.length);
    if (reply.throwError) return Promise.reject(reply.throwError);
    if (reply.hang) {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    }
    const text = reply.text ?? JSON.stringify(reply.body ?? { success: true, result: [] });
    return Promise.resolve({ status: reply.status ?? 200, text: () => Promise.resolve(text) });
  };
  return { impl, calls };
}
const ORDER = { id: 501, client_order_id: "hc-leg1-1", product_id: 27, side: "buy", size: 10, unfilled_size: 0, state: "closed", average_fill_price: "1201.5" };

describe("[VENUES] Delta trading client (ADR-025)", () => {
  it("signs method + timestamp + path + query + body with HMAC-SHA256 hex", () => {
    const req = signDeltaRequest({ baseUrl: BASE + "/", method: "POST", path: "/v2/orders", body: '{"a":1}', apiKey: "k", apiSecret: "s", timestamp: 1_700_000_000 });
    expect(req.url).toBe(`${BASE}/v2/orders`);
    expect(req.headers["signature"]).toBe(createHmac("sha256", "s").update('POST1700000000/v2/orders{"a":1}').digest("hex"));
    expect(req.headers["api-key"]).toBe("k");
    const q = signDeltaRequest({ baseUrl: BASE, method: "GET", path: "/v2/orders", query: "states=open", apiKey: "k", apiSecret: "s", timestamp: 1 });
    expect(q.url).toBe(`${BASE}/v2/orders?states=open`);
  });

  it("contracts = lots × lot size ÷ contract value, whole numbers only", () => {
    expect(contractsFor(10, "0.001", "0.001")).toBe(10);
    expect(contractsFor(3, "0.01", "0.001")).toBe(30);
    expect(contractsFor(1, "0.0005", "0.001")).toBeNull();
    expect(contractsFor(0, "0.001", "0.001")).toBeNull();
    expect(contractsFor(1, "0.001", "0")).toBeNull();
  });

  it("HC-TR-192 HC-TR-295 short option margin = pct / 100 x spot x contract value per contract; the percent is flat up to the threshold and grows per USD above it", () => {
    const btc = { contractValue: "0.001", initialMarginPct: "0.5", initialMarginScalingFactor: "0.000002", maxLeverageNotional: "200000" };
    // the figures of docs/research/delta-margin-verification.md (production BTC option, spot 59,209.3, premium left out):
    // below the threshold (3,378 lots at that spot) the listed percent alone applies
    expect(shortOptionMarginUsd({ ...btc, contracts: 100, spot: "59209.3" })).toBe("29.6");
    expect(shortOptionMarginUsd({ ...btc, contracts: 1_000, spot: "59209.3" })).toBe("296.05");
    expect(shortOptionMarginUsd({ ...btc, contracts: 3_000, spot: "59209.3" })).toBe("888.14");
    // above it: 296,046.50 USD is 96,046.50 over, 0.5 + 0.000002 x 96,046.50 = 0.692093 %
    expect(shortOptionMarginUsd({ ...btc, contracts: 5_000, spot: "59209.3" })).toBe("2048.92");
    expect(shortOptionMarginUsd({ ...btc, contracts: 10_000, spot: "59209.3" })).toBe("7603.58");
    // the testnet's parameters (factor 0.00002, threshold 100,000): the owner's check at 2,000 lots, spot 59,209.7
    expect(shortOptionMarginUsd({ contracts: 2_000, contractValue: "0.001", spot: "59209.7", initialMarginPct: "0.5", initialMarginScalingFactor: "0.00002", maxLeverageNotional: "100000" })).toBe("1028.34");
    // 100 contracts at spot 77,000 and 1 %: 0.77 each, and nothing for the option's own premium (ADR-167, HC-TR-337)
    expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: "77000", initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional: "100000" })).toBe("77");
    // exactly at the threshold nothing is added
    expect(shortOptionMarginUsd({ contracts: 1_000, contractValue: "0.001", spot: "100000", initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional: "100000" })).toBe("1000");
    // a factor with no threshold cannot be worked out: null, never the old per-contract arithmetic; a factor of 0 needs none
    expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: "77000", initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional: undefined })).toBeNull();
    expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: "77000", initialMarginPct: "1", initialMarginScalingFactor: "0", maxLeverageNotional: undefined })).toBe("77");
    // without a scaling factor the percent alone applies
    expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: "77000", initialMarginPct: "1", initialMarginScalingFactor: undefined, maxLeverageNotional: undefined })).toBe("77");
    // any missing input answers null: the caller says "unknown", never a guess
    expect(shortOptionMarginUsd({ contracts: null, contractValue: "0.001", spot: "77000", initialMarginPct: "1", initialMarginScalingFactor: undefined, maxLeverageNotional: undefined })).toBeNull();
    expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: null, initialMarginPct: "1", initialMarginScalingFactor: undefined, maxLeverageNotional: undefined })).toBeNull();
    expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: "77000", initialMarginPct: undefined, initialMarginScalingFactor: undefined, maxLeverageNotional: undefined })).toBeNull();
    expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: "nope", initialMarginPct: "1", initialMarginScalingFactor: undefined, maxLeverageNotional: undefined })).toBeNull();
    // the fake carries the parameters and the spot the same way
    const fake = new FakeDeltaTradingClient().product("P-BTC-76400-150926", 9, "0.001", "live", "0.1", { pct: "1", factor: "0.000005", threshold: "100000" }).markAt("P-BTC-76400-150926", "450", "77000");
    fake.markAt("P-BTC-76400-150926", "460"); // a re-mark without a spot keeps the spot
    return Promise.all([fake.getProduct("P-BTC-76400-150926"), fake.getTicker("P-BTC-76400-150926")]).then(([p, t]) => {
      expect(p).toMatchObject({ initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional: "100000" });
      expect(t).toEqual({ mark: "460", spot: "77000" });
    });
  });

  it("refuses to run under NODE_ENV=test without an injected fetch (trading safety rule 2)", () => {
    expect(() => new DeltaTradingClientImpl({ baseUrl: BASE, nodeEnv: "test" })).toThrow(/trading safety/);
    expect(() => new DeltaTradingClientImpl({ baseUrl: BASE, nodeEnv: "test", fetch: fakeFetch(() => ({})).impl })).not.toThrow();
  });

  it("places a market order with the client order id, reads the fill, maps venue errors and never retries an order", async () => {
    const replies: Reply[] = [
      { body: { success: true, result: ORDER } },
      { status: 400, body: { success: false, error: { code: "insufficient_margin", context: { additional_margin_required: "12.5" } } } },
      { status: 429, body: { success: false, error: { code: "rate_limited" } } },
      { hang: true },
    ];
    const f = fakeFetch((_u, _i, call) => replies[call - 1] ?? {});
    const sleeps: number[] = [];
    const c = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: f.impl, nodeEnv: "test", now: () => 1_700_000_000, timeoutMs: 20, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
    const ok = await c.placeOrder(CREDS, { productId: 27, size: 10, side: "buy", clientOrderId: "hc-leg1-1" });
    expect(ok).toEqual({ ok: true, order: { id: 501, clientOrderId: "hc-leg1-1", productId: 27, side: "buy", size: 10, unfilledSize: 0, state: "closed", averageFillPrice: "1201.5", limitPrice: null } });
    expect(f.calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(f.calls[0]!.init.body!)).toEqual({ product_id: 27, size: 10, side: "buy", order_type: "market_order", client_order_id: "hc-leg1-1", reduce_only: false });
    expect(f.calls[0]!.init.headers["api-key"]).toBe("key-1");
    const margin = await c.placeOrder(CREDS, { productId: 27, size: 10, side: "buy", clientOrderId: "hc-leg1-2" });
    expect(margin).toMatchObject({ ok: false, code: "insufficient_margin", retryable: false });
    expect((margin as { message: string }).message).toContain("12.5");
    const limited = await c.placeOrder(CREDS, { productId: 27, size: 10, side: "buy", clientOrderId: "hc-leg1-3" });
    expect(limited).toMatchObject({ ok: false, code: "rate_limited", retryable: true });
    const unknown = await c.placeOrder(CREDS, { productId: 27, size: 10, side: "buy", clientOrderId: "hc-leg1-4" });
    expect(unknown).toMatchObject({ ok: false, code: "unknown", unknown: true });
    expect(f.calls).toHaveLength(4); // one HTTP call per placement, no silent retry
    expect(await c.placeOrder(CREDS, { productId: 27, size: 0.5, side: "buy", clientOrderId: "x" })).toMatchObject({ ok: false, code: "invalid_size" });
    // the token bucket spaced the four calls at 100 ms on the frozen clock
    expect(sleeps).toEqual([100, 200, 300]);
  });

  it("looks products up once (cached), lists open orders, cancels, and reads positions and balances", async () => {
    const f = fakeFetch((url) => {
      if (url.pathname === "/v2/products/BTCUSD") return { body: { success: true, result: { id: 27, symbol: "BTCUSD", contract_value: "0.001", contract_type: "perpetual_futures", state: "live" } } };
      if (url.pathname === "/v2/orders" ) return { body: { success: true, result: [ORDER, { ...ORDER, id: 502, state: "open", unfilled_size: 3, average_fill_price: null }] } };
      if (url.pathname === "/v2/orders/501") return { body: { success: true, result: ORDER } };
      if (url.pathname === "/v2/positions/margined") return { body: { success: true, result: [{ product_id: 27, product_symbol: "BTCUSD", size: 10, entry_price: "1201.5", realized_pnl: "0", margin: "12" }] } };
      if (url.pathname === "/v2/wallet/balances") return { body: { success: true, result: [{ asset_symbol: "USD", balance: "1000", available_balance: "900" }] } };
      return { status: 404, body: { success: false, error: { code: "not_found" } } };
    });
    const c = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: f.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await c.getProduct("BTCUSD")).toEqual({ id: 27, symbol: "BTCUSD", contractValue: "0.001", contractType: "perpetual_futures", state: "live" });
    await c.getProduct("BTCUSD");
    expect(f.calls.filter((x) => x.url.pathname.startsWith("/v2/products")).length).toBe(1);
    expect(f.calls[0]!.init.headers["api-key"]).toBeUndefined(); // public endpoint, unsigned
    await expect(c.getProduct("NOPE")).rejects.toThrow(/product lookup failed/);
    const open = await c.listOpenOrders(CREDS, [27, 28]);
    expect(open.map((o) => o.id)).toEqual([501, 502]);
    expect(f.calls.at(-1)!.url.search).toBe("?product_ids=27,28&states=open,pending");
    expect((await c.getOrder(CREDS, 501))?.averageFillPrice).toBe("1201.5");
    expect(await c.cancelOrder(CREDS, 501, 27)).toBe(true);
    expect(f.calls.at(-1)!.init.method).toBe("DELETE");
    expect(await c.getPositions(CREDS)).toEqual([{ productId: 27, symbol: "BTCUSD", size: 10, entryPrice: "1201.5", realizedPnl: "0", margin: "12" }]);
    expect(await c.getBalances(CREDS)).toEqual([{ asset: "USD", balance: "1000", availableBalance: "900" }]);
  });

  it("describes the documented order errors", () => {
    expect(describeOrderError("market_disrupted")).toContain("disrupted");
    expect(describeOrderError("something_else")).toContain("something_else");
  });

  it("the fake fills, fails once, partially fills and completes, and records calls", async () => {
    const fake = new FakeDeltaTradingClient().product("BTCUSD", 27).fillAt(27, "1200").failWith(28, "insufficient_margin", { once: true });
    expect((await fake.getProduct("BTCUSD")).id).toBe(27);
    const a = await fake.placeOrder(CREDS, { productId: 27, size: 1, side: "buy", clientOrderId: "a" });
    expect(a).toMatchObject({ ok: true, order: { averageFillPrice: "1200", state: "closed" } });
    expect(await fake.placeOrder(CREDS, { productId: 28, size: 1, side: "buy", clientOrderId: "b" })).toMatchObject({ ok: false, code: "insufficient_margin" });
    expect((await fake.placeOrder(CREDS, { productId: 28, size: 1, side: "buy", clientOrderId: "b" })).ok).toBe(true);
    fake.partialNextOrder();
    const p = await fake.placeOrder(CREDS, { productId: 27, size: 2, side: "sell", clientOrderId: "c" });
    expect(p).toMatchObject({ ok: true, order: { state: "open", unfilledSize: 1 } });
    if (p.ok) {
      expect((await fake.listOpenOrders(CREDS, [27])).map((o) => o.id)).toEqual([p.order.id]);
      fake.complete(p.order.id, "1250");
      expect((await fake.getOrder(CREDS, p.order.id))?.state).toBe("closed");
    }
    expect(fake.placed).toHaveLength(4);
  });

  it("ADR-044 limit prices snap to the product tick toward the passive side; a product without a tick leaves the price alone", () => {
    expect(roundToTick("700.1234", "0.1", "buy")).toBe("700.1");
    expect(roundToTick("700.1234", "0.1", "sell")).toBe("700.2");
    expect(roundToTick("700", "0.1", "sell")).toBe("700.0");
    expect(roundToTick("1200.5", "0.5", "buy")).toBe("1200.5");
    expect(roundToTick("1200.7", "0.5", "buy")).toBe("1200.5");
    expect(roundToTick("1200.7", "0.5", "sell")).toBe("1201.0");
    expect(roundToTick("79521.3", "1", "buy")).toBe("79521");
    expect(roundToTick("700.1234", undefined, "buy")).toBe("700.1234");
    expect(roundToTick("700.1234", "0", "buy")).toBe("700.1234");
    expect(roundToTick("abc", "0.1", "buy")).toBe("abc");
    expect(new FakeDeltaTradingClient().product("C-1", 1)).toBeTruthy();
  });

  it("ADR-044 limit orders: the real client sends limit_order with the price; the fake rests a limit that does not cross and fills one that does", async () => {
    const f = fakeFetch(() => ({ body: { success: true, result: ORDER } }));
    const c = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: f.impl, nodeEnv: "test", now: () => 1_700_000_000, timeoutMs: 20, sleep: () => Promise.resolve() });
    await c.placeOrder(CREDS, { productId: 27, size: 10, side: "buy", clientOrderId: "hc-leg1-9", orderType: "limit", limitPrice: "1200.5" });
    expect(JSON.parse(f.calls[0]!.init.body!)).toEqual({ product_id: 27, size: 10, side: "buy", order_type: "limit_order", limit_price: "1200.5", client_order_id: "hc-leg1-9", reduce_only: false });
    await c.placeOrder(CREDS, { productId: 27, size: 10, side: "buy", clientOrderId: "hc-leg1-10", orderType: "market" });
    expect((JSON.parse(f.calls[1]!.init.body!) as { order_type: string }).order_type).toBe("market_order");
    const fake = new FakeDeltaTradingClient().product("BTCUSD", 27).fillAt(27, "1200");
    const resting = await fake.placeOrder(CREDS, { productId: 27, size: 3, side: "buy", clientOrderId: "r", orderType: "limit", limitPrice: "1190" });
    expect(resting).toMatchObject({ ok: true, order: { state: "open", unfilledSize: 3, averageFillPrice: null } });
    const filled = await fake.placeOrder(CREDS, { productId: 27, size: 3, side: "buy", clientOrderId: "f", orderType: "limit", limitPrice: "1200" });
    expect(filled).toMatchObject({ ok: true, order: { state: "closed", averageFillPrice: "1200" } });
    const sold = await fake.placeOrder(CREDS, { productId: 27, size: 3, side: "sell", clientOrderId: "s", orderType: "limit", limitPrice: "1250" });
    expect(sold).toMatchObject({ ok: true, order: { state: "open" } });
    if (resting.ok) {
      expect((await fake.listOpenOrders(CREDS, [27])).map((o) => o.id)).toContain(resting.order.id);
      fake.complete(resting.order.id, "1190");
      expect((await fake.getOrder(CREDS, resting.order.id))?.averageFillPrice).toBe("1190");
    }
  });
});

describe("HC-TR-188 editOrder re-prices a resting limit in place (ADR-083)", () => {
  it("sends PUT /v2/orders with the id, product and price, and reads the venue's order back", async () => {
    const f = fakeFetch(() => ({ body: { success: true, result: { id: 501, client_order_id: "hc-leg-1", product_id: 27, side: "buy", size: 2, unfilled_size: 2, state: "open" } } }));
    const c = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: f.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    const res = await c.editOrder(CREDS, { orderId: 501, productId: 27, limitPrice: "500.0" });
    expect(res).toEqual({ ok: true, order: { id: 501, clientOrderId: "hc-leg-1", productId: 27, side: "buy", size: 2, unfilledSize: 2, state: "open", averageFillPrice: null, limitPrice: null } });
    const call = f.calls.at(-1)!;
    expect(call.init.method).toBe("PUT");
    expect(call.url.pathname).toBe("/v2/orders");
    expect(JSON.parse(call.init.body!)).toEqual({ id: 501, product_id: 27, limit_price: "500.0" });
    expect(call.init.headers["api-key"]).toBe("key-1"); // signed like every private call
  });
  it("a refusal carries the venue's code; a transport failure is an unknown outcome", async () => {
    const refused = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: fakeFetch(() => ({ status: 400, body: { success: false, error: { code: "order_not_found" } } })).impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await refused.editOrder(CREDS, { orderId: 1, productId: 27, limitPrice: "1" })).toMatchObject({ ok: false, code: "order_not_found" });
    const down = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: fakeFetch(() => ({ throwError: new Error("ECONNRESET") })).impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await down.editOrder(CREDS, { orderId: 1, productId: 27, limitPrice: "1" })).toMatchObject({ ok: false, code: "unknown", unknown: true });
    const unreadable = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: fakeFetch(() => ({ body: { success: true, result: { nope: 1 } } })).impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await unreadable.editOrder(CREDS, { orderId: 1, productId: 27, limitPrice: "1" })).toMatchObject({ ok: false, code: "unknown", unknown: true, message: expect.stringContaining("could not be read") as string });
  });
  it("the fake moves a resting order's price: it fills when the new limit crosses the fill price, else keeps resting; a filled order cannot be edited or cancelled", async () => {
    const fake = new FakeDeltaTradingClient().product("C-BTC-80000-250926", 27).fillAt(27, "520");
    const placed = await fake.placeOrder(CREDS, { productId: 27, size: 1, side: "buy", clientOrderId: "hc-1-1", orderType: "limit", limitPrice: "500" });
    expect(placed).toMatchObject({ ok: true, order: { state: "open" } });
    const id = placed.ok ? placed.order.id : -1;
    expect(await fake.editOrder(CREDS, { orderId: id, productId: 27, limitPrice: "510" })).toMatchObject({ ok: true, order: { state: "open", unfilledSize: 1, limitPrice: "510" } });
    expect((await fake.getOrder(CREDS, id))?.limitPrice).toBe("510"); // the venue holds the new price
    fake.ordersDown = true;
    expect(await fake.getOrder(CREDS, id)).toBeNull();
    fake.ordersDown = false;
    expect(await fake.editOrder(CREDS, { orderId: id, productId: 27, limitPrice: "525" })).toMatchObject({ ok: true, order: { state: "closed", averageFillPrice: "520" } });
    expect(fake.edited.map((e) => e.limitPrice)).toEqual(["510", "525"]);
    expect(await fake.editOrder(CREDS, { orderId: id, productId: 27, limitPrice: "530" })).toMatchObject({ ok: false, code: "order_not_open" });
    expect(await fake.cancelOrder(CREDS, id, 27)).toBe(false);
    expect(await fake.editOrder(CREDS, { orderId: 999, productId: 27, limitPrice: "1" })).toMatchObject({ ok: false, code: "order_not_found" });
  });
});

describe("HC-TR-295 the margin percent grows per USD above the venue's threshold (ADR-146)", () => {
  const fut = { contracts: 350, contractValue: "0.001", price: "80000", initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional: "100000" as string | undefined };
  it("HC-TR-295 a futures leg: nothing is added under the threshold, the factor counts every USD above it", () => {
    // 28,000 USD is under 100,000
    expect(futuresMarginUsd(fut)).toBe("280");
    // 3,500 contracts are 280,000 USD, 180,000 over: (1 + 0.000005 x 180,000) % = 1.9 % of 280,000
    expect(futuresMarginUsd({ ...fut, contracts: 3_500 })).toBe("5320");
  });

  it("HC-TR-337 a sold option's margin is the listed percent of its notional and nothing for its premium: one lot each of a put and a call listed at 5 % with the spot at 44,082.7 is 2.2 each, within a cent of the 4.41 of the exchange's own order ticket of 6 Dec 2026 in cross margin", () => {
    // the owner's ticket on the production exchange: P-BTC-29000-290127 and C-BTC-58000-290127, 1 lot each, 20x, "Order Margin $4.41";
    // the two premiums were 2.19 USD together and are not in it. The product record listed initial_margin 5 for both.
    const jan = { contractValue: "0.001", initialMarginPct: "5", initialMarginScalingFactor: "0.000002", maxLeverageNotional: "200000" };
    // each leg is rounded to the cent on its own (2.204135 -> 2.2), so the pair reads 4.40 here against the ticket's 4.41
    expect(shortOptionMarginUsd({ ...jan, contracts: 1, spot: "44082.7" })).toBe("2.2");
    expect(shortOptionMarginUsd({ ...jan, contracts: 100, spot: "44082.7" })).toBe("220.41"); // 100 lots a leg: 440.82 the pair
  });

  it("HC-TR-295 a threshold that is absent, empty, not a number or below zero gives no figure, and so does a factor below zero or not a number; marginThresholdMissing names the first case", () => {
    for (const maxLeverageNotional of [undefined, "", "  ", "N/A", "-1"]) {
      expect(futuresMarginUsd({ ...fut, maxLeverageNotional })).toBeNull();
      expect(shortOptionMarginUsd({ contracts: 100, contractValue: "0.001", spot: "77000", initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional })).toBeNull();
      expect(marginThresholdMissing({ initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional })).toBe(true);
    }
    expect(futuresMarginUsd({ ...fut, initialMarginScalingFactor: "-0.000005" })).toBeNull();
    expect(futuresMarginUsd({ ...fut, initialMarginScalingFactor: "abc" })).toBeNull();
    // a threshold of 0 is a threshold: the factor counts from the first USD
    expect(futuresMarginUsd({ ...fut, maxLeverageNotional: "0" })).toBe("319.2"); // (1 + 0.000005 x 28,000) % of 28,000
    expect(marginThresholdMissing({ initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional: "0" })).toBe(false);
    // nothing is missing when there is no factor, a factor of 0, or no margin percent at all (a venue with no margin data)
    expect(marginThresholdMissing({ initialMarginPct: "1" })).toBe(false);
    expect(marginThresholdMissing({ initialMarginPct: "1", initialMarginScalingFactor: "0" })).toBe(false);
    expect(marginThresholdMissing({ initialMarginScalingFactor: "0.000005" })).toBe(false);
    expect(marginThresholdMissing({ initialMarginPct: "1", initialMarginScalingFactor: "0.000005", maxLeverageNotional: "200000" })).toBe(false);
  });
});

describe("HC-TR-196 a futures leg carries an initial-margin estimate (ADR-095)", () => {
  it("HC-TR-196 margin is the percent of the notional, growing with size by the scaling factor (the side is no input: a long and a short are held alike)", () => {
    // 350 contracts x 0.001 BTC at 80,000 = 28,000 USD notional; 1 % of it is 280
    expect(futuresMarginUsd({ contracts: 350, contractValue: "0.001", price: "80000", initialMarginPct: "1", initialMarginScalingFactor: undefined, maxLeverageNotional: undefined })).toBe("280");
    // no premium term: unlike a sold option, nothing is added for the future's own price
    expect(futuresMarginUsd({ contracts: 1, contractValue: "0.001", price: "80000", initialMarginPct: "0.5", initialMarginScalingFactor: undefined, maxLeverageNotional: undefined })).toBe("0.4");
  });

  it("HC-TR-196 a missing input gives no figure, never a guess", () => {
    const ok = { contracts: 10, contractValue: "0.001", price: "80000", initialMarginPct: "1", initialMarginScalingFactor: undefined, maxLeverageNotional: undefined };
    expect(futuresMarginUsd({ ...ok, contracts: null })).toBeNull();
    expect(futuresMarginUsd({ ...ok, contracts: 0 })).toBeNull();
    expect(futuresMarginUsd({ ...ok, price: null })).toBeNull();
    expect(futuresMarginUsd({ ...ok, initialMarginPct: undefined })).toBeNull();
    expect(futuresMarginUsd({ ...ok, price: "not a number" })).toBeNull();
    // zero is not an estimate: a linear leg is never free, so a zero rate, price or contract value reads as "unknown"
    expect(futuresMarginUsd({ ...ok, initialMarginPct: "0" })).toBeNull();
    expect(futuresMarginUsd({ ...ok, price: "0" })).toBeNull();
  });
});

describe("HC-TR-353 an order whose answer was lost is looked up among the open orders, then the closed ones (ADR-176)", () => {
  const LOST = "hc-leg9-1";
  /** 14 Nov 2023 22:13:20 UTC in milliseconds; Delta's `start_time` is the same instant in microseconds. */
  const SINCE = 1_700_000_000_000;
  const HISTORY = "?product_ids=27&start_time=1700000000000000&page_size=100";
  const closed = (id: number, clientOrderId: string) => ({ ...ORDER, id, client_order_id: clientOrderId });
  const client = (handler: Parameters<typeof fakeFetch>[0]) => {
    const f = fakeFetch(handler);
    return { f, c: new DeltaTradingClientImpl({ baseUrl: BASE, fetch: f.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 }) };
  };
  const find = (c: DeltaTradingClientImpl) => c.findOrder(CREDS, { productId: 27, clientOrderId: LOST, since: SINCE });

  it("HC-TR-353 a limit that rests is found by the same open-orders request as before, and the closed orders are not read", async () => {
    const { f, c } = client(() => ({ body: { success: true, result: [{ ...ORDER, id: 601, client_order_id: "hc-other-1", state: "open" }, { ...ORDER, id: 602, client_order_id: LOST, state: "open", unfilled_size: 10, average_fill_price: null, limit_price: "300" }] } }));
    expect(await find(c)).toEqual({ status: "found", order: { id: 602, clientOrderId: LOST, productId: 27, side: "buy", size: 10, unfilledSize: 10, state: "open", averageFillPrice: null, limitPrice: "300" } });
    expect(f.calls.map((x) => `${x.init.method} ${x.url.pathname}${x.url.search}`)).toEqual(["GET /v2/orders?product_ids=27&states=open,pending"]);
  });

  it("HC-TR-353 a market order that filled is found among the closed orders: they are read from the given instant in microseconds, a page at a time, signed", async () => {
    const { f, c } = client((url) => {
      if (url.pathname === "/v2/orders") return { body: { success: true, result: [] } };
      if (url.searchParams.get("after") === null) return { body: { success: true, result: [closed(701, "hc-other-1"), closed(702, "hc-other-2")], meta: { after: "page 2" } } };
      return { body: { success: true, result: [closed(703, LOST)], meta: { after: "page 3" } } };
    });
    expect(await find(c)).toMatchObject({ status: "found", order: { id: 703, clientOrderId: LOST, state: "closed", averageFillPrice: "1201.5" } });
    expect(f.calls.map((x) => `${x.init.method} ${x.url.pathname}${x.url.search}`)).toEqual(["GET /v2/orders?product_ids=27&states=open,pending", `GET /v2/orders/history${HISTORY}`, `GET /v2/orders/history${HISTORY}&after=page%202`]);
    const signed = f.calls[1]!.init.headers;
    expect(signed["api-key"]).toBe("key-1");
    expect(signed["signature"]).toBe(createHmac("sha256", "secret-1").update(`GET1700000000/v2/orders/history${HISTORY}`).digest("hex"));
  });

  it("HC-TR-353 the order is absent only when both reads answered to the end and neither holds it", async () => {
    const pages = client((url) => {
      if (url.pathname === "/v2/orders") return { body: { success: true, result: [{ ...ORDER, id: 601, client_order_id: "hc-other-1", state: "open" }] } };
      if (url.searchParams.get("after") === null) return { body: { success: true, result: [closed(701, "hc-other-1")], meta: { after: "p2" } } };
      return { body: { success: true, result: [closed(702, null as unknown as string)], meta: { after: null } } };
    });
    expect(await find(pages.c)).toEqual({ status: "absent" });
    expect(pages.f.calls).toHaveLength(3);
    // a last page that carries no paging block at all ends the read too
    const bare = client(() => ({ body: { success: true, result: [] } }));
    expect(await find(bare.c)).toEqual({ status: "absent" });
    expect(bare.f.calls).toHaveLength(2);
    // an instant with a fraction of a millisecond still gives whole microseconds
    expect(await bare.c.findOrder(CREDS, { productId: 27, clientOrderId: LOST, since: SINCE + 0.7 })).toEqual({ status: "absent" });
    expect(bare.f.calls.at(-1)!.url.search).toBe(HISTORY);
  });

  it("HC-TR-353 a read that fails is unreadable, never absent: the open orders, the closed orders, or a later page of them", async () => {
    const openDown: Reply[] = [{ throwError: new Error("socket hang up") }, { status: 500, body: { success: false, error: { code: "internal" } } }, { body: { success: true, result: "not a list" } }, { text: "<html>" }];
    for (const reply of openDown) {
      const { f, c } = client(() => reply);
      expect(await find(c)).toEqual({ status: "unreadable", reason: "the exchange's open orders could not be read" });
      expect(f.calls).toHaveLength(1); // the closed orders are not read when the open ones could not be
    }
    const historyDown: Reply[] = [{ throwError: new Error("socket hang up") }, { status: 404, body: { success: false, error: { code: "not_found" } } }, { body: { success: true, result: "not a list" } }, { body: { success: true, result: [{ client_order_id: 7 }] } }];
    for (const reply of historyDown) {
      const { c } = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : reply));
      expect(await find(c)).toEqual({ status: "unreadable", reason: "the exchange's closed orders could not be read" });
    }
    const second = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : url.searchParams.get("after") === null ? { body: { success: true, result: [], meta: { after: "p2" } } } : { status: 503, text: "" }));
    expect(await find(second.c)).toEqual({ status: "unreadable", reason: "the exchange's closed orders could not be read" });
    expect(second.f.calls).toHaveLength(3);
  });

  it("HC-TR-353 a row of another order that cannot be read does not hide the lost one; a row under the lost order's own id that cannot be read is unreadable, never absent", async () => {
    const odd = { id: "x-1", client_order_id: "hc-other-9", state: "rejected" };
    const beside = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [odd, { id: 9 }, closed(704, LOST)] } }));
    expect(await find(beside.c)).toMatchObject({ status: "found", order: { id: 704, state: "closed" } });
    const alone = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [odd, { id: 9 }] } }));
    expect(await find(alone.c)).toEqual({ status: "absent" });
    const own = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [{ ...closed(705, LOST), state: "rejected" }] } }));
    expect(await find(own.c)).toEqual({ status: "unreadable", reason: "the exchange's closed orders could not be read" });
  });

  it("HC-TR-353 of two orders under one client order id (a cancelled limit and the same order sent again) the one that is not cancelled wins, on whatever page it lies", async () => {
    const cancelledOne = { ...closed(711, LOST), state: "cancelled", unfilled_size: 10, average_fill_price: null };
    // the cancelled one first, the filled one a page later: the read does not stop at the first match
    const later = client((url) => {
      if (url.pathname === "/v2/orders") return { body: { success: true, result: [] } };
      if (url.searchParams.get("after") === null) return { body: { success: true, result: [cancelledOne, closed(712, "hc-other-1")], meta: { after: "p2" } } };
      return { body: { success: true, result: [closed(713, LOST)] } };
    });
    expect(await find(later.c)).toMatchObject({ status: "found", order: { id: 713, state: "closed", averageFillPrice: "1201.5" } });
    expect(later.f.calls).toHaveLength(3);
    // the filled one first: found at once, no further page is asked for
    const first = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [closed(713, LOST), cancelledOne], meta: { after: "p2" } } }));
    expect(await find(first.c)).toMatchObject({ status: "found", order: { id: 713 } });
    expect(first.f.calls).toHaveLength(2);
    // only cancelled ones: the first seen is the answer, once the history is read to its end
    const only = client((url) => {
      if (url.pathname === "/v2/orders") return { body: { success: true, result: [] } };
      if (url.searchParams.get("after") === null) return { body: { success: true, result: [cancelledOne], meta: { after: "p2" } } };
      return { body: { success: true, result: [{ ...cancelledOne, id: 710 }], meta: { after: "" } } };
    });
    expect(await find(only.c)).toMatchObject({ status: "found", order: { id: 711, state: "cancelled" } });
    expect(only.f.calls).toHaveLength(3);
  });

  it("HC-TR-353 a page one row short of full, with no cursor, is the end; the order itself on a full page is found all the same", async () => {
    const full = Array.from({ length: 100 }, (_, i) => closed(1000 + i, `hc-other-${i}`));
    const short = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: full.slice(1) } }));
    expect(await find(short.c)).toEqual({ status: "absent" });
    expect(short.f.calls).toHaveLength(2); // a short page asks for no second read
    const there = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [...full.slice(1), closed(1100, LOST)] } }));
    expect(await find(there.c)).toMatchObject({ status: "found", order: { id: 1100 } });
    expect(there.f.calls).toHaveLength(2);
  });

  it("HC-TR-353 an empty cursor ends the read like a missing one", async () => {
    const { f, c } = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [closed(701, "hc-other-1")], meta: { after: "" } } }));
    expect(await find(c)).toEqual({ status: "absent" });
    expect(f.calls).toHaveLength(2);
  });

  it("HC-TR-353 a history that does not end within the page cap is unreadable, the reason says how far it was read, and no page past the cap is asked for", async () => {
    let page = 0;
    const { f, c } = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [closed(800 + page, "hc-other-1")], meta: { after: `p${(page += 1)}` } } }));
    expect(await find(c)).toEqual({ status: "unreadable", reason: "the exchange's closed orders for this product did not end within 10 pages of 100" });
    expect(ORDER_HISTORY_PAGE_CAP).toBe(10);
    expect(f.calls.filter((x) => x.url.pathname === "/v2/orders/history")).toHaveLength(10);
    expect(f.calls.at(-1)!.url.searchParams.get("after")).toBe("p9");
    // a cancelled match seen on the way does not turn a history that was not read to its end into an answer
    let n = 0;
    const withCancelled = client((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [{ ...closed(900 + n, LOST), state: "cancelled" }], meta: { after: `p${(n += 1)}` } } }));
    expect(await find(withCancelled.c)).toMatchObject({ status: "unreadable" });
  });

  it("HC-TR-353 the fake finds an order it holds, open or closed, by product and client order id; ordersDown makes it unreadable", async () => {
    const fake = new FakeDeltaTradingClient().product("C-BTC-80000-250926", 27).fillAt(27, "520");
    const lookup = { productId: 27, clientOrderId: LOST, since: SINCE };
    expect(await fake.findOrder(CREDS, lookup)).toEqual({ status: "absent" });
    const resting = await fake.placeOrder(CREDS, { productId: 27, size: 1, side: "buy", clientOrderId: LOST, orderType: "limit", limitPrice: "500" });
    expect(await fake.findOrder(CREDS, lookup)).toMatchObject({ status: "found", order: { state: "open", clientOrderId: LOST } });
    fake.complete(resting.ok ? resting.order.id : -1, "519");
    expect(await fake.findOrder(CREDS, lookup)).toMatchObject({ status: "found", order: { state: "closed", averageFillPrice: "519" } });
    expect(await fake.findOrder(CREDS, { ...lookup, productId: 28 })).toEqual({ status: "absent" });
    expect(await fake.findOrder(CREDS, { ...lookup, clientOrderId: "hc-other-1" })).toEqual({ status: "absent" });
    fake.ordersDown = true;
    expect(await fake.findOrder(CREDS, lookup)).toEqual({ status: "unreadable", reason: "the exchange's open orders could not be read" });
    fake.ordersDown = false;
    // two orders under one client order id: a limit that was cancelled, then the same order sent again and filled
    const again = { productId: 27, clientOrderId: "hc-leg9-2", since: SINCE };
    const first = await fake.placeOrder(CREDS, { productId: 27, size: 1, side: "buy", clientOrderId: again.clientOrderId, orderType: "limit", limitPrice: "500" });
    await fake.cancelOrder(CREDS, first.ok ? first.order.id : -1, 27);
    expect(await fake.findOrder(CREDS, again)).toMatchObject({ status: "found", order: { state: "cancelled" } });
    await fake.placeOrder(CREDS, { productId: 27, size: 1, side: "buy", clientOrderId: again.clientOrderId });
    expect(await fake.findOrder(CREDS, again)).toMatchObject({ status: "found", order: { state: "closed", averageFillPrice: "520" } });
  });
});

describe("HC-TR-356 a full page with no cursor is read again at another page size before the history is called ended (ADR-178)", () => {
  const LOST = "hc-leg9-1";
  const SINCE = 1_700_000_000_000;
  const closed = (id: number, clientOrderId: string) => ({ ...ORDER, id, client_order_id: clientOrderId });
  const others = (n: number) => Array.from({ length: n }, (_, i) => closed(1000 + i, `hc-other-${i}`));
  /**
   * A stand-in that pages the way the testnet did (27 Dec 2026): `page_size` rows a page, a cursor while rows remain,
   * none on the last page, a full one included. `rows` may depend on the page size asked for, to stand for a history
   * that changed between two reads.
   */
  const paging = (rows: (size: number) => unknown[]) => {
    const f = fakeFetch((url) => {
      if (url.pathname === "/v2/orders") return { body: { success: true, result: [] } };
      const size = Number(url.searchParams.get("page_size"));
      const from = Number(url.searchParams.get("after") ?? "0");
      const all = rows(size);
      return { body: { success: true, result: all.slice(from, from + size), meta: { after: from + size < all.length ? String(from + size) : null } } };
    });
    return { f, c: new DeltaTradingClientImpl({ baseUrl: BASE, fetch: f.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 }) };
  };
  const find = (c: DeltaTradingClientImpl) => c.findOrder(CREDS, { productId: 27, clientOrderId: LOST, since: SINCE });
  const asked = (f: ReturnType<typeof fakeFetch>) => f.calls.filter((x) => x.url.pathname === "/v2/orders/history").map((x) => `${x.url.searchParams.get("page_size")}@${x.url.searchParams.get("after") ?? "start"}`);

  it("HC-TR-356 exactly a hundred closed orders and no cursor: the history is read again at 99 a page, ends on a short page, and the order is absent", async () => {
    const { f, c } = paging(() => others(100));
    expect(await find(c)).toEqual({ status: "absent" });
    expect(asked(f)).toEqual(["100@start", "99@start", "99@99"]);
    // the second read is the same request but for its page size, signed like the first
    const second = f.calls[2]!;
    expect(`${second.url.pathname}${second.url.search}`).toBe("/v2/orders/history?product_ids=27&start_time=1700000000000000&page_size=99");
    expect(second.init.headers["signature"]).toBe(createHmac("sha256", "secret-1").update("GET1700000000/v2/orders/history?product_ids=27&start_time=1700000000000000&page_size=99").digest("hex"));
  });

  it("HC-TR-356 exactly two hundred: the first read follows its cursor to a full last page, and only then is the history read again", async () => {
    const { f, c } = paging(() => others(200));
    expect(await find(c)).toEqual({ status: "absent" });
    expect(asked(f)).toEqual(["100@start", "100@100", "99@start", "99@99", "99@198"]);
  });

  it("HC-TR-356 exactly a thousand, the most the first read reaches: the second read has the eleven pages it takes to end", async () => {
    const { f, c } = paging(() => others(1000));
    expect(await find(c)).toEqual({ status: "absent" });
    expect(asked(f).filter((x) => x.startsWith("100@"))).toHaveLength(10);
    expect(asked(f).filter((x) => x.startsWith("99@"))).toHaveLength(11);
    expect(asked(f).at(-1)).toBe("99@990");
    // one more row than that and the first read does not reach an end at all: unreadable, as before, with no second read
    const more = paging(() => others(1001));
    expect(await find(more.c)).toEqual({ status: "unreadable", reason: "the exchange's closed orders for this product did not end within 10 pages of 100" });
    expect(asked(more.f)).toHaveLength(10);
  });

  it("HC-TR-356 a cancelled order among exactly a hundred is the answer once the second read reached the end; one that is not cancelled, listed by then, wins over it", async () => {
    const cancelledOne = { ...closed(711, LOST), state: "cancelled", unfilled_size: 10, average_fill_price: null };
    const only = paging(() => [...others(99), cancelledOne]);
    expect(await find(only.c)).toMatchObject({ status: "found", order: { id: 711, state: "cancelled" } });
    expect(asked(only.f)).toEqual(["100@start", "99@start", "99@99"]);
    // the history gained the filled order between the two reads: the second read is believed, and it is found
    const grown = paging((size) => (size === 100 ? [...others(99), cancelledOne] : [closed(713, LOST), ...others(99), cancelledOne]));
    expect(await find(grown.c)).toMatchObject({ status: "found", order: { id: 713, state: "closed" } });
    expect(asked(grown.f)).toEqual(["100@start", "99@start"]);
  });

  it("HC-TR-356 a second read that is full with no cursor too is unreadable, never absent, and no third read is made", async () => {
    // an exchange that drops its cursor while rows remain: whatever is asked for comes back full, with no cursor
    const f = fakeFetch((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: others(Number(url.searchParams.get("page_size"))) } }));
    const c = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: f.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await find(c)).toEqual({ status: "unreadable", reason: "the exchange's closed orders could not be read to their end" });
    expect(asked(f)).toEqual(["100@start", "99@start"]);
    // so too when a cancelled match was seen on the way: it is not an answer while the end is not certain
    const cancelledOne = { ...closed(711, LOST), state: "cancelled", unfilled_size: 10, average_fill_price: null };
    const g = fakeFetch((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: [cancelledOne, ...others(Number(url.searchParams.get("page_size")) - 1)] } }));
    const d = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: g.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await find(d)).toMatchObject({ status: "unreadable" });
    // an exchange that does not honour the page size asked for: a hundred rows for a page of 99, with no cursor, is
    // more than a full page and not an end either
    const h = fakeFetch((url) => (url.pathname === "/v2/orders" ? { body: { success: true, result: [] } } : { body: { success: true, result: others(100) } }));
    const e = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: h.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await find(e)).toEqual({ status: "unreadable", reason: "the exchange's closed orders could not be read to their end" });
    expect(asked(h)).toEqual(["100@start", "99@start"]);
  });

  it("HC-TR-356 a second read that fails is unreadable, and one that does not end within its eleven pages says how far it was read", async () => {
    const failing = fakeFetch((url) => {
      if (url.pathname === "/v2/orders") return { body: { success: true, result: [] } };
      return url.searchParams.get("page_size") === "100" ? { body: { success: true, result: others(100) } } : { status: 503, text: "" };
    });
    const c = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: failing.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await find(c)).toEqual({ status: "unreadable", reason: "the exchange's closed orders could not be read" });
    expect(asked(failing)).toEqual(["100@start", "99@start"]); // it is the second read that failed
    let page = 0;
    const endless = fakeFetch((url) => {
      if (url.pathname === "/v2/orders") return { body: { success: true, result: [] } };
      return url.searchParams.get("page_size") === "100" ? { body: { success: true, result: others(100) } } : { body: { success: true, result: [closed(800, "hc-other-1")], meta: { after: `p${(page += 1)}` } } };
    });
    const d = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: endless.impl, nodeEnv: "test", now: () => 1_700_000_000, minIntervalMs: 0 });
    expect(await find(d)).toEqual({ status: "unreadable", reason: "the exchange's closed orders for this product did not end within 11 pages of 99" });
    expect(asked(endless).filter((x) => x.startsWith("99@"))).toHaveLength(11);
  });
});
