/**
 * A scripted CoinSwitch for the wire recording (ADR-181, HC-TR-365): an in-process stand-in for the exchange's
 * order API, in the form of the Bybit v5 book CoinSwitch's pages point to. It keeps every request it was sent, so a
 * test can drive the REAL order client (`CoinswitchOrderClient`) and the real account reader through the routes and
 * compare what went out with a saved recording. No network, no real key: the transport is a function.
 *
 * WHAT IT ANSWERS IS TAKEN FROM BYBIT'S PAGES, NOT FROM CoinSwitch: no write has ever been sent to CoinSwitch
 * (GAPS #215). The recording therefore pins what HapieCoin SENDS; it proves nothing of what CoinSwitch answers.
 *
 * What a recorded request holds: the method, the whole URL (so the address in use is pinned too), every header but
 * the signature and its time (they change every millisecond), the JSON body, and whether the call was signed as
 * CoinSwitch's sample signs it: Ed25519 over the method, the path, the query of a GET as it is, and the time; the
 * body of a POST is not part of it.
 */
import { createPrivateKey, createPublicKey, verify } from "node:crypto";

export interface RecordedCoinswitchRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signature: "valid" | "invalid";
}

export type ScriptedCoinswitchTransport = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

interface WireOrder {
  orderId: string;
  orderLinkId: string;
  symbol: string;
  side: string;
  orderType: string;
  price: string;
  qty: string;
  orderStatus: "New" | "Filled" | "Cancelled";
  cumExecQty: string;
  avgPrice: string;
  cumExecFee: string;
  reduceOnly: boolean;
  cancelType: string;
  rejectReason: string;
  createdTime: string;
  updatedTime: string;
}

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
/** The moment every scripted order carries, so that a recording does not change with the day it was made. */
const FIXED_TIME = String(Date.UTC(2027, 0, 4, 9, 30));

export class ScriptedCoinswitch {
  readonly requests: RecordedCoinswitchRequest[] = [];
  private readonly secrets = new Map<string, string>();
  private readonly asks = new Map<string, number>();
  private readonly positions = new Map<string, string>();
  private readonly orders: WireOrder[] = [];
  private lose = 0;
  private drop = 0;

  /** A key the script knows, with its secret (64 hexadecimal characters). */
  key(apiKey: string, secret: string): this {
    this.secrets.set(apiKey, secret);
    return this;
  }

  /** The best ask of a symbol: a buy at or above it fills at once, at the ask; any other order rests. */
  ask(symbol: string, price: number): this {
    this.asks.set(symbol, price);
    return this;
  }

  /** The answer to the next `n` order requests is lost on its way back: the request is carried out and the transport fails. */
  loseNextAnswers(n = 1): this {
    this.lose = n;
    return this;
  }

  /** The next `n` order requests never arrive: the transport fails and nothing is carried out. */
  dropNextRequests(n = 1): this {
    this.drop = n;
    return this;
  }

  /** The orders as the script holds them, for a test's own look. */
  get book(): readonly WireOrder[] {
    return this.orders;
  }

  private signed(method: string, url: URL, headers: Record<string, string>): "valid" | "invalid" {
    const secret = this.secrets.get(headers["X-AUTH-APIKEY"] ?? "");
    const epoch = headers["X-AUTH-EPOCH"] ?? "";
    if (secret === undefined || !/^\d{13}$/.test(epoch)) return "invalid";
    // a GET is signed with its query as it is (not percent-encoded); a POST without its body
    const query = method === "GET" && url.search !== "" ? `?${[...url.searchParams].map(([k, v]) => `${k}=${v}`).join("&")}` : "";
    const key = createPublicKey(createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(secret, "hex")]), format: "der", type: "pkcs8" }));
    return verify(null, Buffer.from(`${method}${url.pathname}${query}${epoch}`, "utf8"), key, Buffer.from(headers["X-AUTH-SIGNATURE"] ?? "", "hex")) ? "valid" : "invalid";
  }

  private create(body: Record<string, unknown>): { retCode: number; retMsg: string; result: unknown } {
    const link = String(body["orderLinkId"]);
    // Bybit's page: a client order id that was used before is refused with 110072
    if (this.orders.some((o) => o.orderLinkId === link)) return { retCode: 110072, retMsg: "OrderLinkedID is duplicate", result: {} };
    const symbol = String(body["symbol"]);
    const qty = String(body["qty"]);
    const price = String(body["price"]);
    const ask = this.asks.get(symbol);
    const buy = body["side"] === "Buy";
    const held = Number(this.positions.get(symbol) ?? "0");
    const fills = buy ? ask !== undefined && Number(price) >= ask : false;
    const order: WireOrder = {
      orderId: `cs-order-${this.orders.length + 1}`,
      orderLinkId: link,
      symbol,
      side: String(body["side"]),
      orderType: String(body["orderType"]),
      price,
      qty,
      orderStatus: fills ? "Filled" : "New",
      cumExecQty: fills ? qty : "0",
      avgPrice: fills ? String(ask) : "0",
      cumExecFee: fills ? "0.0003" : "0",
      reduceOnly: body["reduceOnly"] === true,
      cancelType: "UNKNOWN",
      rejectReason: "EC_NoError",
      createdTime: FIXED_TIME,
      updatedTime: FIXED_TIME,
    };
    this.orders.push(order);
    if (fills) this.positions.set(symbol, String(held + Number(qty)));
    return { retCode: 0, retMsg: "OK", result: { orderId: order.orderId, orderLinkId: link } };
  }

  private cancel(body: Record<string, unknown>): { retCode: number; retMsg: string; result: unknown } {
    const order = this.orders.find((o) => o.orderLinkId === String(body["orderLinkId"]) && o.orderStatus === "New");
    // Bybit's page: an order that does not exist, or is closed, is refused with 110001
    if (!order) return { retCode: 110001, retMsg: "Order does not exist", result: {} };
    order.orderStatus = "Cancelled";
    order.cancelType = "CancelByUser";
    return { retCode: 0, retMsg: "OK", result: { orderId: order.orderId, orderLinkId: order.orderLinkId } };
  }

  private read(url: URL): { retCode: number; retMsg: string; result: unknown } {
    const q = url.searchParams;
    const link = q.get("orderLinkId");
    if (url.pathname === "/v5/position/list") {
      const list = [...this.positions].map(([symbol, size]) => ({ symbol, side: "Buy", size, avgPrice: "255", markPrice: "250", unrealisedPnl: "-0.05" }));
      return { retCode: 0, retMsg: "OK", result: { category: "option", list, nextPageCursor: "" } };
    }
    // the quick list holds what is open, or with `openOnly=1` what closed lately; the history holds what filled, and what was cancelled only when asked for it
    const wanted = (q.get("orderStatus") ?? "").split(",");
    const list = this.orders.filter((o) => {
      if (url.pathname === "/v5/order/realtime") return o.orderLinkId === link && (q.get("openOnly") === "1" ? o.orderStatus !== "New" : o.orderStatus === "New");
      if (link !== null) return o.orderStatus === "Filled" && o.orderLinkId === link;
      return wanted.includes(o.orderStatus) && o.symbol === q.get("symbol");
    });
    return { retCode: 0, retMsg: "OK", result: { category: "option", list, nextPageCursor: "" } };
  }

  readonly transport: ScriptedCoinswitchTransport = (address, init) => {
    const url = new URL(address);
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(Object.entries(init.headers).filter(([name]) => name !== "X-AUTH-SIGNATURE" && name !== "X-AUTH-EPOCH"));
    const body = init.body === undefined ? null : (JSON.parse(init.body) as Record<string, unknown>);
    const signature = this.signed(method, url, init.headers);
    this.requests.push({ method, url: address, headers, body, signature });
    const reply = (status: number, json: unknown) => Promise.resolve({ status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(json)) });
    if (signature === "invalid") return reply(401, { retCode: 10004, retMsg: "error sign" });
    if (method === "GET") return reply(200, this.read(url));
    if (this.drop > 0) {
      this.drop -= 1;
      return Promise.reject(new Error("the request never arrived"));
    }
    const answer = url.pathname === "/v5/order/create" ? this.create(body ?? {}) : url.pathname === "/v5/order/cancel" ? this.cancel(body ?? {}) : { retCode: 10001, retMsg: "not an address of this script", result: {} };
    if (this.lose > 0) {
      this.lose -= 1;
      return Promise.reject(new Error("the answer was lost"));
    }
    return reply(200, answer);
  };
}
