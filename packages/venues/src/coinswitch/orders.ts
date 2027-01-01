/**
 * CoinSwitch's order client (ADR-181; HC-TR-365, HC-TR-366, HC-TR-367): the one module that may send CoinSwitch an
 * order (trading-safety rule 1: one order module per exchange). It places one limit order, looks an order up by the
 * caller's own id, and asks for a cancel. Nothing else: it cannot change an order, cancel several, set leverage or a
 * margin mode, or move funds, and none of those addresses is in this file (a test reads the source to keep it so).
 *
 * THERE IS NO TEST ENVIRONMENT. Every request this class sends reaches a real account, and an order it places is an
 * order for real money. So: it refuses to exist under NODE_ENV=test without a stand-in transport; it follows no
 * redirect (ADR-178), so an order is never sent on to another address; and nothing in HapieCoin builds one unless the
 * server's setting names the exchange (`PREVIEW_ORDER_VENUES`), behind every lock of `apps/api/src/preview-orders.ts`.
 *
 * What an answer means, which is the whole point of the port (`../port/orders.ts`):
 *  - a placement CoinSwitch takes is `accepted`. That is "the request was taken" and nothing more (Bybit: "This
 *    request is asynchronous"). What became of the order is learnt by `find`;
 *  - a placement is `refused` only when the answer is KNOWN to mean "not carried out": nothing left this process, the
 *    key was refused (401, 403), or the error code is one documented as a refusal of that request;
 *  - everything else is `unknown`, the order may exist: an answer that never came or could not be read, any other
 *    status, and every error code that is not known as a refusal of that request.
 *
 * Never seen when this was written: any of these requests answered by CoinSwitch. The forms are Bybit's documented
 * ones and the signing is CoinSwitch's sample's (GAPS #215).
 */
import { z } from "zod";
import { canonDecimal } from "../decimal.js";
import { networkWithoutRedirects, type TradingFetch } from "../delta/trading.js";
import type { AccountCredentials } from "../port/account.js";
import type { CancelOrderAnswer, FindOrderAnswer, OrderPortOptions, PlaceOrderAnswer, PlaceOrderRequest, VenueOrderPort } from "../port/orders.js";
import { type CoinswitchOrderWritePath, signCoinswitchPost } from "./order-sign.js";
import { text, toOrder } from "./rows.js";
import { isCoinswitchKey, isCoinswitchSecret, signCoinswitchGet } from "./sign.js";

const LABEL = "CoinSwitch";

/** The two lists an order is looked up in. Both are reads. */
const READ = { orders: "/v5/order/realtime", history: "/v5/order/history" } as const;
type ReadPath = (typeof READ)[keyof typeof READ];
export const COINSWITCH_ORDER_READ_PATHS: readonly string[] = Object.values(READ);

/** The caller's own id for an order, as Bybit allows it: letters, digits, dashes and underscores, at most 36. */
const CLIENT_ORDER_ID = /^[A-Za-z0-9_-]{1,36}$/;
const SYMBOL = /^[A-Z0-9-]{3,40}$/;
/** Closed orders the history leaves out unless they are asked for by name (Bybit, from 3 Dec 2026). */
const HIDDEN_STATES = "Cancelled,Rejected,Deactivated";
const REJECTED = "Rejected";
/** Bybit's "OrderLinkedID is duplicate": an order under this id already exists. */
const REPEATED_ID = 110072;
/** Bybit's "Server error": it says nothing about whether the request was carried out. */
const SERVER_ERROR = 10016;

/**
 * What Bybit's error page says each code means, in HapieCoin's words. These are the codes known to mean "this request
 * was not carried out", and ONLY a code that is here is read as a refusal: any other code says nothing HapieCoin can
 * rely on about whether an order was made, and is read as "may have been carried out" (ADR-181). Nobody has seen
 * CoinSwitch answer a write, so the unknown is never resolved towards "no order exists".
 */
const MEANING: Readonly<Record<number, string>> = {
  10001: "a part of the request was not accepted",
  10002: "the request's time was outside the exchange's window",
  10004: "the signature was not accepted",
  10006: "too many requests",
  30035: "too soon to cancel; try again in a moment",
  110001: "the order does not exist",
  110003: "the price is outside the range the exchange allows",
  110004: "the wallet balance is not enough",
  110007: "the available balance is not enough",
  110012: "the available balance is not enough",
  110017: "the size rounds down to zero, or the order would not reduce a position",
  110044: "the available margin is not enough",
  110063: "settlement is in progress for this option",
  [REPEATED_ID]: "an order under this id already exists",
  110094: "the order's value is below the exchange's lower limit",
};

/** An address on this machine: what a test may ask without a stand-in for the network. */
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/;

/** The codes of `MEANING` that answer a CANCEL, and say nothing reliable of a placement. */
const CANCEL_ONLY: readonly number[] = [30035, 110001];
/** The codes that mean "not carried out" for each of the two requests: a code is a refusal only for the request it is documented for. */
const PLACING_REFUSALS: ReadonlySet<number> = new Set(Object.keys(MEANING).map(Number).filter((code) => !CANCEL_ONLY.includes(code)));
const CANCELLING_REFUSALS: ReadonlySet<number> = new Set([10001, 10002, 10004, 10006, ...CANCEL_ONLY]);
/** By what the address says it does, not by its place in a list: the two sets can never be swapped by an edit elsewhere. */
const refusalsOf = (path: CoinswitchOrderWritePath): ReadonlySet<number> => (path.endsWith("/cancel") ? CANCELLING_REFUSALS : PLACING_REFUSALS);

const Envelope = z.object({ retCode: z.number(), result: z.unknown().optional() });
const RawList = z.object({ list: z.array(z.unknown()) });
const RawAck = z.object({ orderId: z.unknown().optional() });

type WriteAnswer = { kind: "taken"; result: unknown } | { kind: "refused"; code: string; message: string; repeat: boolean } | { kind: "unknown"; reason: string };

/** A positive decimal in its canonical form; null for anything else. */
function positive(v: string): string | null {
  try {
    const d = canonDecimal(v);
    return d === "0" || d.startsWith("-") ? null : d;
  } catch {
    return null;
  }
}

export class CoinswitchOrderClient implements VenueOrderPort {
  private readonly baseUrl: string;
  private readonly fetchImpl: TradingFetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly minIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private nextSlotMs = 0;

  constructor(opts: OrderPortOptions) {
    // under test by either sign (the option, or the process), and with no stand-in: only this machine may be asked
    const underTest = opts.nodeEnv === "test" || process.env["NODE_ENV"] === "test";
    if (underTest && !opts.fetch && !LOOPBACK.test(opts.baseUrl)) {
      throw new Error("trading safety: the CoinSwitch order client must not reach a real account when NODE_ENV=test");
    }
    this.baseUrl = opts.baseUrl;
    this.fetchImpl = opts.fetch ?? networkWithoutRedirects;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.minIntervalMs = opts.minIntervalMs ?? 250;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** One call per `minIntervalMs` (trading-safety rule 4); CoinSwitch's own limits are not known. */
  private async throttle(): Promise<void> {
    const nowMs = this.now();
    const wait = this.nextSlotMs - nowMs;
    this.nextSlotMs = Math.max(nowMs, this.nextSlotMs) + this.minIntervalMs;
    if (wait > 0) await this.sleep(wait);
  }

  /** One request, and its status and text; `null` when no answer came (a timeout, a broken connection, a refused redirect). */
  private async send(url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }): Promise<{ status: number; text: string } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, { ...init, signal: controller.signal });
      return { status: res.status, text: await res.text() };
    } catch {
      return null; // the network's own words are not kept: they can quote a header (GAPS #211)
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One order request. Before anything is sent, a key or a secret of the wrong form, or a clock that gives no
   * instant, is `refused` with the code "not_sent": nothing left the process, so no order can exist.
   */
  private async write(creds: AccountCredentials, path: CoinswitchOrderWritePath, body: Record<string, string | boolean>): Promise<WriteAnswer> {
    let req: { url: string; headers: Record<string, string>; body: string };
    try {
      if (!isCoinswitchKey(creds.apiKey) || !isCoinswitchSecret(creds.apiSecret)) throw new Error("the key is not in the form of a key");
      await this.throttle();
      req = signCoinswitchPost({ baseUrl: this.baseUrl, path, body, apiKey: creds.apiKey, apiSecret: creds.apiSecret, epochMs: this.now() });
    } catch {
      return { kind: "refused", code: "not_sent", message: `Nothing was sent to ${LABEL}: the request could not be made`, repeat: false };
    }
    const answer = await this.send(req.url, { method: "POST", headers: req.headers, body: req.body });
    if (answer === null) return { kind: "unknown", reason: `${LABEL} did not answer; the request may have reached it` };
    const { status } = answer;
    if (status === 401 || status === 403) return { kind: "refused", code: `http_${status}`, message: `${LABEL} refused the key`, repeat: false };
    // any other status that is not a success (a 5xx, another 4xx, a redirect handed back): not known to be a refusal
    if (status < 200 || status >= 300) return { kind: "unknown", reason: `${LABEL} answered HTTP ${status}; the request may have been carried out` };
    let json: unknown;
    try {
      json = JSON.parse(answer.text);
    } catch {
      return { kind: "unknown", reason: `${LABEL} answered with something that is not JSON; the request may have been carried out` };
    }
    const envelope = Envelope.safeParse(json);
    if (!envelope.success) return { kind: "unknown", reason: `${LABEL} answered in a form HapieCoin does not know; the request may have been carried out` };
    const code = envelope.data.retCode;
    if (code === 0) return { kind: "taken", result: envelope.data.result };
    if (code === SERVER_ERROR) return { kind: "unknown", reason: `${LABEL} answered with a server error (code ${code}); the request may have been carried out` };
    // the code and HapieCoin's own words for it: the exchange's sentence is not shown or stored
    const meaning = MEANING[code];
    if (meaning === undefined || !refusalsOf(path).has(code)) return { kind: "unknown", reason: `${LABEL} answered with its error code ${code}, which HapieCoin does not know as a refusal of this request; the request may have been carried out` };
    return { kind: "refused", code: String(code), message: `${LABEL} refused the request: ${meaning} (code ${code})`, repeat: code === REPEATED_ID };
  }

  async place(creds: AccountCredentials, order: PlaceOrderRequest): Promise<PlaceOrderAnswer> {
    const qty = positive(order.qty);
    const price = positive(order.price);
    // held here as well as by every caller: a request that is not a plain limit order of a plain size is never built
    if (!CLIENT_ORDER_ID.test(order.clientOrderId) || !SYMBOL.test(order.symbol) || qty === null || price === null) {
      return { status: "refused", code: "not_sent", message: `Nothing was sent to ${LABEL}: the order is not in a form that can be sent`, repeat: false };
    }
    const answer = await this.write(creds, "/v5/order/create", {
      category: "option",
      symbol: order.symbol,
      side: order.side === "buy" ? "Buy" : "Sell",
      orderType: "Limit",
      qty,
      price,
      timeInForce: "GTC",
      orderLinkId: order.clientOrderId,
      reduceOnly: order.reduceOnly,
    });
    if (answer.kind === "unknown") return { status: "unknown", reason: answer.reason };
    if (answer.kind === "refused") return { status: "refused", code: answer.code, message: answer.message, repeat: answer.repeat };
    const ack = RawAck.safeParse(answer.result);
    return { status: "accepted", venueOrderId: ack.success ? text(ack.data.orderId) : null };
  }

  async cancel(creds: AccountCredentials, order: { symbol: string; clientOrderId: string }): Promise<CancelOrderAnswer> {
    if (!CLIENT_ORDER_ID.test(order.clientOrderId) || !SYMBOL.test(order.symbol)) return { status: "refused", code: "not_sent", message: `Nothing was sent to ${LABEL}: the order is not in a form that can be named` };
    const answer = await this.write(creds, "/v5/order/cancel", { category: "option", symbol: order.symbol, orderLinkId: order.clientOrderId });
    if (answer.kind === "unknown") return { status: "unknown", reason: answer.reason };
    if (answer.kind === "refused") return { status: "refused", code: answer.code, message: answer.message };
    return { status: "accepted" };
  }

  /** One page of a list of orders, or why it could not be read. */
  private async list(creds: AccountCredentials, path: ReadPath, query: readonly (readonly [string, string])[]): Promise<{ rows: unknown[] } | { unread: string }> {
    let req: { url: string; headers: Record<string, string> };
    try {
      await this.throttle();
      req = signCoinswitchGet({ baseUrl: this.baseUrl, path, query, apiKey: creds.apiKey, apiSecret: creds.apiSecret, epochMs: this.now() });
    } catch {
      return { unread: `${LABEL} could not be asked` };
    }
    const answer = await this.send(req.url, { method: "GET", headers: req.headers });
    if (answer === null) return { unread: `${LABEL} did not answer` };
    if (answer.status === 401 || answer.status === 403) return { unread: `${LABEL} refused the key` };
    if (answer.status < 200 || answer.status >= 300) return { unread: `${LABEL} answered HTTP ${answer.status}` };
    let json: unknown;
    try {
      json = JSON.parse(answer.text);
    } catch {
      return { unread: `${LABEL} answered with something that is not JSON` };
    }
    const envelope = Envelope.safeParse(json);
    if (!envelope.success) return { unread: `${LABEL} answered in a form HapieCoin does not know` };
    if (envelope.data.retCode !== 0) return { unread: `${LABEL} answered with its error code ${envelope.data.retCode}` };
    const list = RawList.safeParse(envelope.data.result);
    return list.success ? { rows: list.data.list } : { unread: `${LABEL} answered the orders in a form HapieCoin does not know` };
  }

  /**
   * Where an order stands, by the caller's own id. Four lists are asked, in this order: the open orders; the recent
   * closed ones (`openOnly=1`: an order that filled at once is never in the first); the history; and the history
   * asked for the cancelled and rejected orders it leaves out by default.
   *  - The order is `found` in the first list that holds a row under the id that is not a rejected one.
   *  - A REJECTED row under the id is not taken at once: sending an order again under its id can leave a rejected
   *    repeat beside the order itself, and the repeat must never be read as the order. It is the answer only when
   *    every list answered and none held another row under the id.
   *  - It is `absent` only when all four answered and none held it; when any of them could not be read, or held a row
   *    that cannot be read (or, in a list asked by the id, a row that names no id), and no row that is not rejected
   *    was found, the answer is `unreadable`.
   */
  async find(creds: AccountCredentials, order: { symbol: string; clientOrderId: string }): Promise<FindOrderAnswer> {
    if (!CLIENT_ORDER_ID.test(order.clientOrderId) || !SYMBOL.test(order.symbol)) return { status: "unreadable", reason: "the order is not in a form that can be looked up" };
    const reads: [ReadPath, (readonly [string, string])[]][] = [
      [READ.orders, [["category", "option"], ["symbol", order.symbol], ["orderLinkId", order.clientOrderId]]],
      [READ.orders, [["category", "option"], ["symbol", order.symbol], ["orderLinkId", order.clientOrderId], ["openOnly", "1"]]],
      [READ.history, [["category", "option"], ["symbol", order.symbol], ["orderLinkId", order.clientOrderId]]],
      [READ.history, [["category", "option"], ["symbol", order.symbol], ["orderStatus", HIDDEN_STATES], ["limit", "50"]]],
    ];
    let unread: string | null = null;
    let rejected: Extract<FindOrderAnswer, { status: "found" }> | null = null;
    for (const [n, [path, query]] of reads.entries()) {
      const page = await this.list(creds, path, query);
      if ("unread" in page) {
        unread ??= page.unread;
        continue;
      }
      // the first three lists were asked for this id alone: a row in them that names no id might be the order
      const askedById = n < 3;
      for (const row of page.rows) {
        const parsed = toOrder(row);
        // a row that cannot be read might be the order: the list is not taken as "does not hold it"
        if (parsed === "unknown") unread ??= `${LABEL} listed an order in a form HapieCoin does not know`;
        else if (parsed.clientOrderId === null && askedById) unread ??= `${LABEL} listed an order without the id it was asked by`;
        else if (parsed.clientOrderId !== order.clientOrderId) continue;
        else if (parsed.status !== REJECTED) return { status: "found", order: parsed, raw: row };
        else rejected ??= { status: "found", order: parsed, raw: row };
      }
    }
    if (unread !== null) return { status: "unreadable", reason: unread };
    return rejected ?? { status: "absent" };
  }
}
