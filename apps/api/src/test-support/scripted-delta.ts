/**
 * A scripted Delta Exchange India for the wire recording (ADR-174, HC-TR-351): an in-process stand-in for the
 * exchange's REST API. It answers in Delta's own envelope and keeps every request it was sent, so a test can drive the
 * REAL trading client (`DeltaTradingClientImpl`) and the real key check through the live routes and compare what went
 * out with a saved recording. No network, no real key: the transport is a function.
 *
 * What a recorded request holds: the method, the whole URL (so the base URL in use is pinned too), every header but
 * `timestamp` and `signature` (they change every second), the JSON body, and whether the call was signed as Delta
 * wants it: a timestamp in unix seconds no more than 5 s old, and the signature of that timestamp, the path, the query
 * and the body under the key's secret.
 */
import { createHmac } from "node:crypto";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  /** "valid": a fresh timestamp in seconds, signed correctly for a key the script knows; "invalid": anything else that carries a key; "none": a public call. */
  signature: "valid" | "invalid" | "none";
}

export type ScriptedTransport = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

/** An order as Delta spells it. */
interface WireOrder {
  id: number;
  client_order_id: string;
  product_id: number;
  side: "buy" | "sell";
  size: number;
  unfilled_size: number;
  state: "open" | "pending" | "closed" | "cancelled";
  average_fill_price: string | null;
  limit_price: string | null;
}

interface WireProduct {
  id: number;
  symbol: string;
  contract_value: string;
  contract_type: string;
  state: string;
  tick_size: string;
  initial_margin?: string;
  initial_margin_scaling_factor?: string;
  max_leverage_notional?: string;
}

function bodyOf(raw: string | undefined): Record<string, unknown> {
  return raw === undefined ? {} : (JSON.parse(raw) as Record<string, unknown>);
}

export class ScriptedDelta {
  readonly requests: RecordedRequest[] = [];
  private readonly secrets = new Map<string, string>();
  private readonly products = new Map<string, WireProduct>();
  private readonly tickers = new Map<string, { mark_price: string; spot_price: string }>();
  private readonly fillPrices = new Map<number, string>();
  private readonly refusals = new Map<number, string>();
  private readonly dropped = new Set<number>();
  private readonly orders = new Map<number, WireOrder>();
  /** When the exchange created each order, in microseconds (the unit of the order history's `start_time`). */
  private readonly createdAt = new Map<number, number>();
  private readonly fillPages = new Map<string, { result: unknown[]; after: string | null }>();
  private nextOrderId = 5001;
  /** The positions and balances the exchange reports, as Delta spells them. */
  positions: unknown[] = [];
  balances: unknown[] = [{ asset_symbol: "USD", balance: "5000", available_balance: "4000" }];

  /** A key the exchange knows. */
  key(apiKey: string, apiSecret: string): this {
    this.secrets.set(apiKey, apiSecret);
    return this;
  }
  product(symbol: string, id: number, opts: { tickSize?: string; margin?: boolean } = {}): this {
    this.products.set(symbol, {
      id,
      symbol,
      contract_value: "0.001",
      contract_type: symbol.startsWith("C-") ? "call_options" : "put_options",
      state: "live",
      tick_size: opts.tickSize ?? "0.1",
      ...(opts.margin === false ? {} : { initial_margin: "1", initial_margin_scaling_factor: "0.000005", max_leverage_notional: "100000" }),
    });
    return this;
  }
  ticker(symbol: string, mark: string, spot = "79500"): this {
    this.tickers.set(symbol, { mark_price: mark, spot_price: spot });
    return this;
  }
  /** The price the exchange fills `productId` at: a market order takes it, a limit fills only when it crosses it. */
  fillAt(productId: number, price: string): this {
    this.fillPrices.set(productId, price);
    return this;
  }
  /** The next order for `productId` is refused with `code`. */
  refuseNext(productId: number, code: string): this {
    this.refusals.set(productId, code);
    return this;
  }
  /** The next order for `productId` reaches the exchange, which treats it as any other (a market order fills, a limit that does not cross rests), and its answer is lost on the way back. */
  dropNextAnswer(productId: number): this {
    this.dropped.add(productId);
    return this;
  }
  /** The exchange fills an order that was resting. */
  complete(orderId: number, price: string): this {
    const o = this.orders.get(orderId);
    if (o) this.orders.set(orderId, { ...o, state: "closed", unfilled_size: 0, average_fill_price: price });
    return this;
  }
  /** The open order with this client order id, as the exchange holds it. */
  byClientId(clientOrderId: string): WireOrder | undefined {
    return [...this.orders.values()].find((o) => o.client_order_id === clientOrderId);
  }
  /** One page of the fills history: `cursor` is "" for the newest page, else the `after` the page before it gave. */
  fills(cursor: string, result: unknown[], after: string | null): this {
    this.fillPages.set(cursor, { result, after });
    return this;
  }

  readonly transport: ScriptedTransport = (url, init) => {
    const method = init.method ?? "GET";
    const at = new URL(url);
    const headers: Record<string, string> = {};
    for (const name of Object.keys(init.headers).sort()) if (name !== "timestamp" && name !== "signature") headers[name] = init.headers[name] ?? "";
    const apiKey = init.headers["api-key"];
    const secret = apiKey === undefined ? undefined : this.secrets.get(apiKey);
    // Delta reads the timestamp as unix seconds and refuses a signature older than 5 s
    const stamp = init.headers["timestamp"] ?? "";
    const fresh = /^\d{10}$/.test(stamp) && Math.abs(Date.now() / 1000 - Number(stamp)) <= 5;
    const signed = apiKey === undefined ? "none" : secret !== undefined && fresh && init.headers["signature"] === createHmac("sha256", secret).update(`${method}${init.headers["timestamp"] ?? ""}${at.pathname}${at.search}${init.body ?? ""}`).digest("hex") ? "valid" : "invalid";
    // the body is kept as the JSON it is when the text sent is exactly its compact form, else as the text itself: any byte that differs shows
    const parsed = init.body === undefined ? null : (JSON.parse(init.body) as unknown);
    this.requests.push({ method, url, headers, body: init.body === undefined || JSON.stringify(parsed) === init.body ? parsed : init.body, signature: signed });
    const reply = (status: number, payload: unknown) => Promise.resolve({ status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(payload)) });
    const ok = (result: unknown, meta?: unknown) => reply(200, { success: true, result, ...(meta === undefined ? {} : { meta }) });
    const refuse = (status: number, code: string) => reply(status, { success: false, error: { code } });
    const path = at.pathname;

    if (method === "GET" && path.startsWith("/v2/products/")) {
      const p = this.products.get(decodeURIComponent(path.slice("/v2/products/".length)));
      return p ? ok(p) : refuse(404, "not_found");
    }
    if (method === "GET" && path.startsWith("/v2/tickers/")) {
      const t = this.tickers.get(decodeURIComponent(path.slice("/v2/tickers/".length)));
      return t ? ok(t) : refuse(404, "not_found");
    }
    // everything below is private: a key the exchange does not know, or a wrong signature, is refused as Delta refuses it
    if (signed !== "valid") return refuse(401, secret === undefined ? "invalid_api_key" : fresh ? "unauthorized" : "signature_expired");
    if (method === "GET" && path === "/v2/wallet/balances") return ok(this.balances);
    if (method === "GET" && path === "/v2/positions/margined") return ok(this.positions);
    if (method === "GET" && path === "/v2/fills") {
      const page = this.fillPages.get(at.searchParams.get("after") ?? "");
      return page ? ok(page.result, { after: page.after }) : ok([], { after: null });
    }
    if (method === "GET" && path === "/v2/orders") {
      const ids = (at.searchParams.get("product_ids") ?? "").split(",").map(Number);
      const states = (at.searchParams.get("states") ?? "").split(",");
      return ok([...this.orders.values()].filter((o) => ids.includes(o.product_id) && states.includes(o.state)));
    }
    if (method === "GET" && path === "/v2/orders/history") {
      // Delta's "closed and cancelled orders" (ADR-176): by product, from `start_time` (microseconds) on, a page at a time.
      // Delta's page names the call and these parameters. Seen on the testnet (27 Dec 2026, ADR-177,
      // docs/research/delta-order-history-check.md): a `start_time` after an order's creation hides it, rows come newest
      // first, a row has the fields of an order, client order id included, and the last page has `meta.after` null.
      // Where this script still differs or guesses: Delta's cursor is an opaque text, here it is a row number (the
      // client passes it back as it got it); the page size when none is asked for is a guess; and how Delta lists a
      // cancelled order was not seen (GAPS #210 a)
      const ids = (at.searchParams.get("product_ids") ?? "").split(",").map(Number);
      const start = Number(at.searchParams.get("start_time") ?? "0");
      const size = Number(at.searchParams.get("page_size") ?? "50");
      const from = Number(at.searchParams.get("after") ?? "0");
      const all = [...this.orders.values()].filter((o) => ids.includes(o.product_id) && (o.state === "closed" || o.state === "cancelled") && (this.createdAt.get(o.id) ?? 0) >= start).reverse();
      return ok(all.slice(from, from + size), { after: from + size < all.length ? String(from + size) : null });
    }
    if (method === "GET" && path.startsWith("/v2/orders/")) {
      const o = this.orders.get(Number(path.slice("/v2/orders/".length)));
      return o ? ok(o) : refuse(404, "open_order_not_found");
    }
    if (method === "POST" && path === "/v2/orders") {
      const b = bodyOf(init.body);
      const productId = Number(b["product_id"]);
      const refusal = this.refusals.get(productId);
      if (refusal !== undefined) {
        this.refusals.delete(productId);
        return refuse(400, refusal);
      }
      const side = b["side"] === "sell" ? "sell" : "buy";
      const size = Number(b["size"]);
      const price = this.fillPrices.get(productId) ?? "100";
      const limit = b["order_type"] === "limit_order" ? String(b["limit_price"]) : null;
      const crosses = limit === null || (side === "buy" ? Number(limit) >= Number(price) : Number(limit) <= Number(price));
      const lost = this.dropped.delete(productId);
      const filled = crosses;
      const order: WireOrder = { id: this.nextOrderId++, client_order_id: String(b["client_order_id"]), product_id: productId, side, size, unfilled_size: filled ? 0 : size, state: filled ? "closed" : "open", average_fill_price: filled ? price : null, limit_price: limit };
      this.orders.set(order.id, order);
      this.createdAt.set(order.id, Date.now() * 1000);
      return lost ? Promise.reject(new Error("socket hang up")) : ok(order);
    }
    if (method === "DELETE" && path === "/v2/orders") {
      const b = bodyOf(init.body);
      const o = this.orders.get(Number(b["id"]));
      if (!o || o.product_id !== Number(b["product_id"]) || (o.state !== "open" && o.state !== "pending")) return refuse(400, "open_order_not_found");
      const cancelled: WireOrder = { ...o, state: "cancelled" };
      this.orders.set(o.id, cancelled);
      return ok(cancelled);
    }
    if (method === "PUT" && path === "/v2/orders") {
      const b = bodyOf(init.body);
      const o = this.orders.get(Number(b["id"]));
      if (!o || o.product_id !== Number(b["product_id"]) || o.state !== "open") return refuse(400, "open_order_not_found");
      const limit = String(b["limit_price"]);
      const price = this.fillPrices.get(o.product_id) ?? "100";
      const crosses = o.side === "buy" ? Number(limit) >= Number(price) : Number(limit) <= Number(price);
      const next: WireOrder = crosses ? { ...o, limit_price: limit, state: "closed", unfilled_size: 0, average_fill_price: price } : { ...o, limit_price: limit };
      this.orders.set(o.id, next);
      return ok(next);
    }
    return refuse(404, "not_found");
  };
}
