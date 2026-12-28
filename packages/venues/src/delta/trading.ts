/**
 * Delta Exchange India *private* trading client: the live executor (trading-safety rule 1). This is the only
 * module that may call order endpoints. ADR-025.
 *
 * Endpoints (docs.delta.exchange, verified 08 Sep 2026):
 *   GET    /v2/products/{symbol}            product id, contract_value, state (public, cached)
 *   GET    /v2/tickers/{symbol}             mark_price (public) for the placement band
 *   POST   /v2/orders                       { product_id, size, side, order_type: "market_order" | "limit_order", limit_price?, client_order_id, reduce_only }
 *   GET    /v2/orders/{order_id}
 *   GET    /v2/orders?product_ids=&states=  open / pending orders
 *   GET    /v2/orders/history?product_ids=&start_time=&page_size=&after=   closed and cancelled orders, cursor-paged;
 *                                           start_time in microseconds (read 26 Dec 2026; the lost-answer lookup, ADR-176).
 *                                           Seen on the testnet 27 Dec 2026 (docs/research/delta-order-history-check.md): the
 *                                           start is a lower bound (a start after an order's creation hides it), rows come
 *                                           newest first, a filled order carries its client_order_id, the cursor is
 *                                           `meta.after` (null on the last page, a full one included)
 *   DELETE /v2/orders                       { id, product_id }
 *   PUT    /v2/orders                       { id, product_id, limit_price }  re-price a resting limit in place (GAPS #61, ADR-083)
 *   GET    /v2/positions/margined
 *   GET    /v2/wallet/balances
 *   GET    /v2/fills?page_size=&after=      the account's fills, newest first, cursor-paged (read-only; verified P&L, ADR-073)
 *
 * Signing (docs "Authentication"): signature = hex(HMAC_SHA256(secret, method + timestamp + path + query + body)),
 * headers api-key / timestamp / signature / User-Agent; Delta rejects timestamps older than 5 s.
 *
 * Safety: refuses to run under NODE_ENV=test without an injected fetch (rule 2); 5 s timeout, a token bucket
 * spacing calls, and every order carries the caller's client_order_id so it can be found again (rule 4). The id does
 * NOT by itself stop a second order: Delta's page asks for it to be unique among OPEN orders only, so a retry of an
 * order that already filled may be taken (ADR-176). The order sync looks an order with no exchange id up before it can
 * be called failed, and only a failed or cancelled order is sent again.
 * Order calls are never retried by this client: a timed-out placement is reported as `unknown` for the caller
 * to reconcile through `getOrder` / `findOrder`.
 */
import { toDecimal } from "@hapiecoin/schema";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { DeltaApiError } from "../errors.js";

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

/** Build the signed request for `method path?query` (exported so the scheme is unit-testable). */
export function signDeltaRequest(opts: {
  baseUrl: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: string;
  body?: string;
  apiKey: string;
  apiSecret: string;
  timestamp: number;
}): SignedRequest {
  const query = opts.query ? (opts.query.startsWith("?") ? opts.query : `?${opts.query}`) : "";
  const ts = String(opts.timestamp);
  const payload = `${opts.method}${ts}${opts.path}${query}${opts.body ?? ""}`;
  const signature = createHmac("sha256", opts.apiSecret).update(payload).digest("hex");
  return {
    url: `${opts.baseUrl.replace(/\/+$/, "")}${opts.path}${query}`,
    headers: {
      "api-key": opts.apiKey,
      timestamp: ts,
      signature,
      "User-Agent": "hapiecoin-api",
      "Content-Type": "application/json",
    },
  };
}

export type TradingFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

/** What Node's fetch throws for a redirect it was told not to follow: a TypeError whose cause names the redirect. */
function refusedRedirect(e: unknown): boolean {
  const cause = e instanceof TypeError ? (e as { cause?: unknown }).cause : null;
  return cause instanceof Error && /redirect/i.test(cause.message);
}

/**
 * The network of the two clients that sign with a trader's Delta key (ADR-178, HC-TR-357): a redirect is an error and is never followed. A request
 * signed with a trader's key goes to the configured address and nowhere else; followed, its key and signature headers
 * would go to the address the answer names, and a POST would be sent there again. The reads that carry no key (a
 * product, a ticker) are held to the same rule, because a product read sets the contract size and tick of an order.
 * A refused redirect is named in plain words; every other failure is passed on as it came.
 */
export const networkWithoutRedirects: TradingFetch = async (url, init) => {
  try {
    return await globalThis.fetch(url, { ...init, redirect: "error" });
  } catch (e) {
    if (refusedRedirect(e)) throw new Error("the exchange answered with a redirect, which is never followed", { cause: e });
    throw e;
  }
};

export interface DeltaCredentials {
  apiKey: string;
  apiSecret: string;
}

export interface DeltaTradingClientOptions {
  baseUrl: string;
  fetch?: TradingFetch;
  /** Unix seconds (default Date.now()/1000). */
  now?: () => number;
  timeoutMs?: number;
  nodeEnv?: string;
  /** Minimum spacing between private calls in ms (token bucket refill); default 100 ms ≈ 10 calls / s. */
  minIntervalMs?: number;
  /** Injectable sleep for the bucket (tests pass a recorder). */
  sleep?: (ms: number) => Promise<void>;
  /** Product cache lifetime (default 5 min). */
  productTtlMs?: number;
}

export type OrderSide = "buy" | "sell";
export type OrderState = "open" | "pending" | "closed" | "cancelled";

export type OrderType = "market" | "limit";

/** Re-price a resting limit in place (ADR-083): the venue keeps the order (and its client order id) and moves the price. */
export interface EditOrderInput {
  orderId: number;
  productId: number;
  limitPrice: string;
}

export interface PlaceOrderInput {
  productId: number;
  /** Number of contracts (whole number ≥ 1). */
  size: number;
  side: OrderSide;
  clientOrderId: string;
  reduceOnly?: boolean;
  /** Market (default) or a limit at `limitPrice` (ADR-044 adjustment entries); a limit that does not cross rests open. */
  orderType?: OrderType | undefined;
  limitPrice?: string | undefined;
}

export interface VenueOrder {
  id: number;
  clientOrderId: string | null;
  productId: number;
  side: OrderSide;
  size: number;
  unfilledSize: number;
  state: OrderState;
  /** Decimal string or null until something filled. */
  averageFillPrice: string | null;
  /** The resting price of a limit order as the venue holds it (ADR-083), null for a market order or when the venue sent none. */
  limitPrice: string | null;
}

/** One fill as the venue reports it (ADR-073): the trader's own trades, whether or not HapieCoin placed the order. */
export interface VenueFill {
  /** The venue's fill id, unique per account. */
  id: string;
  orderId: string | null;
  productId: number;
  symbol: string | null;
  side: OrderSide;
  /** Contracts. */
  size: number;
  /** Decimal string, the venue's quote unit. */
  price: string;
  /** Decimal string in the settling asset; "0" when the venue reports none. */
  commission: string;
  role: string | null;
  /** ISO instant. */
  filledAt: string;
  /** The venue's row as received (every field, for the first real shape and later disputes). */
  raw: unknown;
}
export interface FillsPage {
  fills: VenueFill[];
  /** Cursor for the next (older) page; null on the last page. */
  after: string | null;
}
export interface ListFillsOptions {
  after?: string | null | undefined;
  /** 1..100 (the venue's page cap). */
  pageSize?: number | undefined;
}

export interface VenueProduct {
  id: number;
  symbol: string;
  contractValue: string;
  contractType: string;
  state: string;
  /** Price increment of the product when the venue lists one (limit prices must sit on it). */
  tickSize?: string | undefined;
  /** Initial margin percent of the underlying (Delta `initial_margin`, e.g. "1" = 1 %), when the venue lists it (HC-TR-192). */
  initialMarginPct?: string | undefined;
  /** Percent added per USD of position above `maxLeverageNotional` (Delta `initial_margin_scaling_factor`), when listed. */
  initialMarginScalingFactor?: string | undefined;
  /** The position size in USD up to which the margin percent stays at `initialMarginPct` (Delta `max_leverage_notional`), when listed (HC-TR-295). */
  maxLeverageNotional?: string | undefined;
}

/**
 * The initial margin percent of a position of `notionalUsd` (ADR-146, HC-TR-295): the product's listed percent up to
 * its threshold, then `factor` percent more for every USD above it (Delta's margin explainer: "Margin requirement
 * remains flat till a certain position size ... increases linearly with position size"; the unit and the quantity are
 * read from Delta's documents and its product list, docs/research/delta-margin-verification.md, and are NOT yet
 * checked against the margin of a real position, GAPS #109). Null when the product lists a factor and no threshold:
 * the term cannot be worked out, and the old per-contract arithmetic is not fallen back on.
 */
function marginPctOf(notionalUsd: number, initialMarginPct: string, factor: string | undefined, threshold: string | undefined): number | null {
  const base = Number(initialMarginPct);
  const f = factor === undefined ? 0 : Number(factor);
  if (f === 0) return base;
  // a factor that is not a number, or below zero (it would take the percent under the listed minimum), is no figure
  if (!(f > 0)) return null;
  const t = thresholdOf(threshold);
  if (t === null) return null;
  return base + f * Math.max(0, notionalUsd - t);
}

/** The threshold as a number, or null when it is absent, empty, not a number or below zero. */
function thresholdOf(threshold: string | undefined): number | null {
  if (threshold === undefined || threshold.trim() === "") return null;
  const t = Number(threshold);
  return Number.isFinite(t) && t >= 0 ? t : null;
}

/**
 * True when a product lists a margin percent and a scaling factor above zero but no usable threshold for it: the
 * estimate is null for that reason alone, and a caller that gates an order on the estimate must refuse and say so
 * (HC-TR-295), never read the null as "the venue has no margin data".
 */
export function marginThresholdMissing(p: { initialMarginPct?: string | undefined; initialMarginScalingFactor?: string | undefined; maxLeverageNotional?: string | undefined }): boolean {
  if (p.initialMarginPct === undefined || p.initialMarginScalingFactor === undefined) return false;
  return Number(p.initialMarginScalingFactor) > 0 && thresholdOf(p.maxLeverageNotional) === null;
}

/** A product's ticker: the mark and, for an option, the underlying spot the venue priced it against. */
export interface VenueTicker {
  mark: string | null;
  spot: string | null;
}

/**
 * Initial-margin estimate for a SHORT option, USD (ADR-091, HC-TR-192; the percent by ADR-146, HC-TR-295). Delta publishes no pre-trade margin
 * call; its contract specs give an initial margin percent of the underlying (`initial_margin`, e.g. "1") that stays flat up
 * to a position size in USD (`max_leverage_notional`) and then grows by a scaling factor in the same percent unit for
 * every USD above it (`initial_margin_scaling_factor`, e.g. "0.000002"; see `marginPctOf`, ADR-146). The position's
 * size is contracts × contractValue × spot. Per contract: pct / 100 × spot × contractValue. The option's own premium is
 * NOT part of it (ADR-167, HC-TR-337): the exchange's production order ticket of 6 Dec 2026, in cross margin, asked 4.41
 * USD for one lot each of a sold put and a sold call listed at 5 % with the spot at 44,082.7, which is the percent of the
 * two notionals (4.408) and nothing for the 2.19 USD of premium (ADR-091 had added the mark, after the documented
 * formula of MOVE contracts). No spread relief is assumed: the figure is for an account in cross or isolated margin, and
 * in portfolio margin the exchange asks less (0.83 USD for that same ticket), which is not modelled. It is the figure at
 * the product's HIGHEST leverage: an account trading at a lower one may be held to more, and the leverage setting is not
 * read (GAPS #109). Null when any input is missing (the caller says so rather than guessing).
 */
export function shortOptionMarginUsd(input: { contracts: number | null; contractValue: string; spot: string | null; initialMarginPct: string | undefined; initialMarginScalingFactor: string | undefined; maxLeverageNotional: string | undefined }): string | null {
  const { contracts, spot, initialMarginPct, initialMarginScalingFactor } = input;
  if (contracts === null || contracts < 1 || spot === null || initialMarginPct === undefined) return null;
  const cv = Number(input.contractValue);
  const listed = marginPctOf(contracts * cv * Number(spot), initialMarginPct, initialMarginScalingFactor, input.maxLeverageNotional);
  if (listed === null) return null;
  const pct = listed / 100;
  const perContract = pct * Number(spot) * cv;
  if (!Number.isFinite(perContract) || perContract < 0) return null;
  return toDecimal(perContract * contracts, 2);
}

/**
 * Initial-margin estimate for a FUTURES leg, long or short, USD (ADR-095, HC-TR-196; the percent by ADR-146, HC-TR-295). A future pays no
 * premium but the exchange holds initial margin on its notional from the first contract: pct / 100 × price ×
 * contractValue × contracts, with the percent of `marginPctOf` on a position of contracts × contractValue × price, as
 * in `shortOptionMarginUsd` (equally unverified against a real position, GAPS #109) and no relief assumed for the
 * options it hedges. It is a FLOOR, not
 * a conservative figure: `initial_margin` is the product's minimum rate (its maximum leverage), and an account that
 * trades the product at a lower leverage is held to more; the leverage setting is not read (GAPS #120). `price` is the
 * future's mark, or the underlying spot when the ticker gave no mark. Null when any input is missing or the result is
 * not above zero (a linear leg is never free; the caller says so rather than guessing).
 */
export function futuresMarginUsd(input: { contracts: number | null; contractValue: string; price: string | null; initialMarginPct: string | undefined; initialMarginScalingFactor: string | undefined; maxLeverageNotional: string | undefined }): string | null {
  const { contracts, price, initialMarginPct, initialMarginScalingFactor } = input;
  if (contracts === null || contracts < 1 || price === null || initialMarginPct === undefined) return null;
  const notional = Number(price) * Number(input.contractValue) * contracts;
  const listed = marginPctOf(notional, initialMarginPct, initialMarginScalingFactor, input.maxLeverageNotional);
  if (listed === null) return null;
  const total = (listed / 100) * notional;
  if (!Number.isFinite(total) || total <= 0) return null;
  return toDecimal(total, 2);
}

/** Snap a limit price onto the product's tick toward the passive side: a buy rounds down, a sell rounds up. Without a tick the price is returned as given. */
export function roundToTick(price: string, tickSize: string | undefined, side: OrderSide): string {
  const tick = Number(tickSize);
  const p = Number(price);
  if (!Number.isFinite(tick) || tick <= 0 || !Number.isFinite(p)) return price;
  const decimals = tickSize && tickSize.includes(".") ? tickSize.split(".")[1]!.replace(/0+$/, "").length : 0;
  const n = Math.round((p / tick) * 1e6) / 1e6; // whole ticks, free of float noise
  const k = side === "buy" ? Math.floor(n + 1e-9) : Math.ceil(n - 1e-9);
  return (k * tick).toFixed(decimals);
}

export interface VenuePosition {
  productId: number;
  symbol: string | null;
  size: number;
  entryPrice: string | null;
  realizedPnl: string | null;
  margin: string | null;
}

export interface VenueBalance {
  asset: string;
  balance: string;
  availableBalance: string;
}

/** What to look for when an order's answer was lost (ADR-176): the order is known by its client order id only. */
export interface FindOrderInput {
  productId: number;
  clientOrderId: string;
  /** Epoch milliseconds: the closed orders are read from this instant on (the caller passes a time before the order was first sent). */
  since: number;
}

/**
 * Where an order whose answer was lost stands (ADR-176). `absent` is said only when the venue answered both reads, the
 * open orders and the closed ones, and neither lists the order; a read that failed, or a history too long to read to
 * its end, is `unreadable`, and the caller must not treat that as absent. `absent` is what the venue listed at that
 * moment: an order it is still working on, or one its history does not show yet, reads as absent too, so the caller
 * waits before it acts on it.
 */
export type FindOrderResult = { status: "found"; order: VenueOrder } | { status: "absent" } | { status: "unreadable"; reason: string };

/** Pages of closed orders the first read of the history asks for before it gives up (100 orders a page). */
export const ORDER_HISTORY_PAGE_CAP = 10;
const ORDER_HISTORY_PAGE_SIZE = 100;
/**
 * The second read (ADR-178): 99 rows a page. A history of exactly a hundred rows, or any multiple of a hundred up to
 * the thousand the first read reaches, ends on a full page at 100 a page and on a short one at 99 (the first count
 * that ends on a full page at both sizes is 9,900). Eleven pages, so that exactly a thousand rows end within it.
 */
const ORDER_HISTORY_CHECK_PAGE_SIZE = 99;
const ORDER_HISTORY_CHECK_PAGE_CAP = 11;

export type PlaceOrderResult =
  | { ok: true; order: VenueOrder }
  | { ok: false; code: string; message: string; retryable: boolean }
  /** The request may or may not have reached the venue (timeout / network): reconcile before retrying. */
  | { ok: false; code: "unknown"; message: string; retryable: false; unknown: true };

export interface DeltaTradingClient {
  getProduct(symbol: string): Promise<VenueProduct>;
  /** Current mark price (decimal string) or null when the venue has none. */
  getMark(symbol: string): Promise<string | null>;
  /** Mark and underlying spot from one ticker read; both null when the venue has none (HC-TR-192). */
  getTicker(symbol: string): Promise<VenueTicker>;
  placeOrder(creds: DeltaCredentials, input: PlaceOrderInput): Promise<PlaceOrderResult>;
  getOrder(creds: DeltaCredentials, orderId: number): Promise<VenueOrder | null>;
  listOpenOrders(creds: DeltaCredentials, productIds: readonly number[]): Promise<VenueOrder[]>;
  /** Look an order up by its client order id among the venue's open orders, then among its closed and cancelled ones (ADR-176). */
  findOrder(creds: DeltaCredentials, input: FindOrderInput): Promise<FindOrderResult>;
  cancelOrder(creds: DeltaCredentials, orderId: number, productId: number): Promise<boolean>;
  /** Move a resting limit's price (ADR-083); the venue's answer as for a placement (a fill that beat the edit comes back closed). */
  editOrder(creds: DeltaCredentials, input: EditOrderInput): Promise<PlaceOrderResult>;
  getPositions(creds: DeltaCredentials): Promise<VenuePosition[]>;
  getBalances(creds: DeltaCredentials): Promise<VenueBalance[]>;
  /** The account's fills, newest first, one page per call; throws DeltaApiError when the venue does not answer or answers badly. */
  listFills(creds: DeltaCredentials, opts?: ListFillsOptions): Promise<FillsPage>;
}

/** Contracts for `lots` of `lotSize` units when one contract is `contractValue` units; null unless a whole number ≥ 1. */
export function contractsFor(lots: number, lotSize: string, contractValue: string): number | null {
  const units = lots * Number(lotSize);
  const cv = Number(contractValue);
  if (!(units > 0) || !(cv > 0)) return null;
  const n = units / cv;
  const rounded = Math.round(n);
  if (rounded < 1 || Math.abs(n - rounded) > 1e-6) return null;
  return rounded;
}

const RawOrder = z.object({
  id: z.number(),
  client_order_id: z.string().nullable().optional(),
  product_id: z.number(),
  side: z.enum(["buy", "sell"]),
  size: z.number(),
  unfilled_size: z.number().optional(),
  state: z.enum(["open", "pending", "closed", "cancelled"]),
  average_fill_price: z.union([z.string(), z.number()]).nullable().optional(),
  limit_price: z.union([z.string(), z.number()]).nullable().optional(),
});
const RawProduct = z.object({
  id: z.number(),
  symbol: z.string(),
  contract_value: z.union([z.string(), z.number()]),
  contract_type: z.string(),
  state: z.string(),
  tick_size: z.union([z.string(), z.number()]).nullable().optional(),
  initial_margin: z.union([z.string(), z.number()]).nullable().optional(),
  initial_margin_scaling_factor: z.union([z.string(), z.number()]).nullable().optional(),
  max_leverage_notional: z.union([z.string(), z.number()]).nullable().optional(),
});
const RawPosition = z.object({
  product_id: z.number(),
  product_symbol: z.string().nullable().optional(),
  product: z.object({ symbol: z.string() }).nullable().optional(),
  size: z.number(),
  entry_price: z.union([z.string(), z.number()]).nullable().optional(),
  realized_pnl: z.union([z.string(), z.number()]).nullable().optional(),
  margin: z.union([z.string(), z.number()]).nullable().optional(),
});
const RawBalance = z.object({
  asset_symbol: z.string(),
  balance: z.union([z.string(), z.number()]),
  available_balance: z.union([z.string(), z.number()]).optional(),
});
/** A row of the order history, read only as far as its client order id: a row of another order that this client cannot read must not hide the one looked for. */
const HistoryRow = z.object({ client_order_id: z.string().nullable().optional() }).passthrough();
const Envelope = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string().optional(), context: z.unknown().optional() }).optional(),
  /** Cursor paging (fills): `after` names the next page. */
  meta: z.object({ after: z.string().nullable().optional(), before: z.string().nullable().optional() }).passthrough().optional(),
});
// a fill as documented; tolerant of extra fields and of numbers arriving as strings (the first live read settles the exact shape, GAPS #89)
const RawFill = z
  .object({
    id: z.union([z.number(), z.string()]),
    size: z.union([z.number(), z.string()]),
    price: z.union([z.string(), z.number()]),
    side: z.enum(["buy", "sell"]),
    product_id: z.number(),
    product_symbol: z.string().nullable().optional(),
    order_id: z.union([z.number(), z.string()]).nullable().optional(),
    role: z.string().nullable().optional(),
    commission: z.union([z.string(), z.number()]).nullable().optional(),
    /** ISO text, or an epoch in seconds, milliseconds or microseconds. */
    created_at: z.union([z.string(), z.number()]),
  })
  .passthrough();
/** An epoch of any of the usual units to an ISO instant; ISO text passes through. */
export function fillInstant(v: string | number): string {
  if (typeof v === "string") return v;
  const ms = v > 1e14 ? v / 1000 : v > 1e11 ? v : v * 1000;
  return new Date(ms).toISOString();
}
function toFill(r: z.infer<typeof RawFill>): VenueFill {
  return { id: String(r.id), orderId: r.order_id === null || r.order_id === undefined ? null : String(r.order_id), productId: r.product_id, symbol: r.product_symbol ?? null, side: r.side, size: Number(r.size), price: String(r.price), commission: dec(r.commission) ?? "0", role: r.role ?? null, filledAt: fillInstant(r.created_at), raw: r };
}

function dec(v: string | number | null | undefined): string | null {
  return v === null || v === undefined ? null : String(v);
}
function toOrder(r: z.infer<typeof RawOrder>): VenueOrder {
  return { id: r.id, clientOrderId: r.client_order_id ?? null, productId: r.product_id, side: r.side, size: r.size, unfilledSize: r.unfilled_size ?? 0, state: r.state, averageFillPrice: dec(r.average_fill_price), limitPrice: dec(r.limit_price) };
}

/** Error codes the venue documents for order placement that do not improve on retry. */
const FINAL_ORDER_ERRORS = new Set(["insufficient_margin", "order_size_exceed_available", "immediate_liquidation", "invalid_product_id", "open_order_limit_exceeded", "invalid_api_key", "unauthorized", "ip_not_whitelisted_for_api_key"]);

export class DeltaTradingClientImpl implements DeltaTradingClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: TradingFetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly minIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly productTtlMs: number;
  private readonly products = new Map<string, { product: VenueProduct; at: number }>();
  private nextSlotMs = 0;

  constructor(opts: DeltaTradingClientOptions) {
    if ((opts.nodeEnv ?? process.env["NODE_ENV"]) === "test" && !opts.fetch) {
      throw new Error("trading safety: the live Delta trading client must not be used when NODE_ENV=test");
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? networkWithoutRedirects;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.minIntervalMs = opts.minIntervalMs ?? 100;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.productTtlMs = opts.productTtlMs ?? 300_000;
  }

  /** Token bucket: one call per `minIntervalMs`, measured on the injectable clock. */
  private async throttle(): Promise<void> {
    const nowMs = this.now() * 1000;
    const wait = this.nextSlotMs - nowMs;
    this.nextSlotMs = Math.max(nowMs, this.nextSlotMs) + this.minIntervalMs;
    if (wait > 0) await this.sleep(wait);
  }

  private async call(creds: DeltaCredentials | null, method: "GET" | "POST" | "PUT" | "DELETE", path: string, query?: string, body?: unknown): Promise<{ status: number; json: z.infer<typeof Envelope> | null; text: string } | { transport: string }> {
    await this.throttle();
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const req = creds
      ? signDeltaRequest({ baseUrl: this.baseUrl, method, path, ...(query ? { query } : {}), ...(raw !== undefined ? { body: raw } : {}), apiKey: creds.apiKey, apiSecret: creds.apiSecret, timestamp: this.now() })
      : { url: `${this.baseUrl}${path}${query ? `?${query}` : ""}`, headers: { Accept: "application/json", "User-Agent": "hapiecoin-api" } };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(req.url, { method, headers: req.headers, ...(raw !== undefined ? { body: raw } : {}), signal: controller.signal });
      const text = await res.text();
      let json: z.infer<typeof Envelope> | null = null;
      try {
        const parsed = Envelope.safeParse(JSON.parse(text));
        json = parsed.success ? parsed.data : null;
      } catch {
        json = null;
      }
      return { status: res.status, json, text };
    } catch (e) {
      return { transport: e instanceof Error && e.name === "AbortError" ? "timed out" : e instanceof Error ? e.message : String(e) };
    } finally {
      clearTimeout(timer);
    }
  }

  async getProduct(symbol: string): Promise<VenueProduct> {
    const cached = this.products.get(symbol);
    if (cached && this.now() * 1000 - cached.at < this.productTtlMs) return cached.product;
    const res = await this.call(null, "GET", `/v2/products/${encodeURIComponent(symbol)}`);
    if ("transport" in res) throw new Error(`Delta product lookup failed for ${symbol}: ${res.transport}`);
    const parsed = res.json?.success ? RawProduct.safeParse(res.json.result) : null;
    if (!parsed?.success) throw new Error(`Delta product lookup failed for ${symbol}: HTTP ${res.status} ${res.json?.error?.code ?? ""}`.trim());
    const im = dec(parsed.data.initial_margin);
    const imf = dec(parsed.data.initial_margin_scaling_factor);
    const mln = dec(parsed.data.max_leverage_notional);
    const product: VenueProduct = { id: parsed.data.id, symbol: parsed.data.symbol, contractValue: String(parsed.data.contract_value), contractType: parsed.data.contract_type, state: parsed.data.state, ...(parsed.data.tick_size === null || parsed.data.tick_size === undefined ? {} : { tickSize: String(parsed.data.tick_size) }), ...(im === null ? {} : { initialMarginPct: im }), ...(imf === null ? {} : { initialMarginScalingFactor: imf }), ...(mln === null ? {} : { maxLeverageNotional: mln }) };
    this.products.set(symbol, { product, at: this.now() * 1000 });
    return product;
  }

  async getMark(symbol: string): Promise<string | null> {
    return (await this.getTicker(symbol)).mark;
  }

  async getTicker(symbol: string): Promise<VenueTicker> {
    const res = await this.call(null, "GET", `/v2/tickers/${encodeURIComponent(symbol)}`);
    if ("transport" in res || !res.json?.success) return { mark: null, spot: null };
    const parsed = z.object({ mark_price: z.union([z.string(), z.number()]).nullable().optional(), spot_price: z.union([z.string(), z.number()]).nullable().optional() }).safeParse(res.json.result);
    return parsed.success ? { mark: dec(parsed.data.mark_price), spot: dec(parsed.data.spot_price) } : { mark: null, spot: null };
  }

  async placeOrder(creds: DeltaCredentials, input: PlaceOrderInput): Promise<PlaceOrderResult> {
    if (!Number.isInteger(input.size) || input.size < 1) return { ok: false, code: "invalid_size", message: "Order size must be a whole number of contracts", retryable: false };
    const limit = input.orderType === "limit" && input.limitPrice !== undefined;
    const body = { product_id: input.productId, size: input.size, side: input.side, order_type: limit ? "limit_order" : "market_order", ...(limit ? { limit_price: input.limitPrice } : {}), client_order_id: input.clientOrderId, reduce_only: input.reduceOnly === true };
    const res = await this.call(creds, "POST", "/v2/orders", undefined, body);
    if ("transport" in res) return { ok: false, code: "unknown", message: `Order may not have reached Delta (${res.transport}); reconcile before retrying`, retryable: false, unknown: true };
    if (res.json?.success) {
      const parsed = RawOrder.safeParse(res.json.result);
      if (parsed.success) return { ok: true, order: toOrder(parsed.data) };
      return { ok: false, code: "unknown", message: "Delta accepted the order but the response could not be read; reconcile before retrying", retryable: false, unknown: true };
    }
    const code = res.json?.error?.code ?? (res.status === 429 ? "rate_limited" : `http_${res.status}`);
    return { ok: false, code, message: describeOrderError(code, res.json?.error?.context), retryable: !FINAL_ORDER_ERRORS.has(code) };
  }

  async getOrder(creds: DeltaCredentials, orderId: number): Promise<VenueOrder | null> {
    const res = await this.call(creds, "GET", `/v2/orders/${orderId}`);
    if ("transport" in res || !res.json?.success) return null;
    const parsed = RawOrder.safeParse(res.json.result);
    return parsed.success ? toOrder(parsed.data) : null;
  }

  /** The open and pending orders, or null when the venue did not answer or answered badly. */
  private async openOrders(creds: DeltaCredentials, productIds: readonly number[]): Promise<VenueOrder[] | null> {
    const query = `product_ids=${productIds.slice(0, 10).join(",")}&states=open,pending`;
    const res = await this.call(creds, "GET", "/v2/orders", query);
    if ("transport" in res || !res.json?.success) return null;
    const parsed = z.array(RawOrder).safeParse(res.json.result);
    return parsed.success ? parsed.data.map(toOrder) : null;
  }

  async listOpenOrders(creds: DeltaCredentials, productIds: readonly number[]): Promise<VenueOrder[]> {
    return (await this.openOrders(creds, productIds)) ?? [];
  }

  /**
   * ADR-176 (GAPS #209). The open orders are read with the request `listOpenOrders` sends; when they do not hold the
   * order, the closed and cancelled ones are read from `since` on, page by page to the end. A market order fills at
   * once and is never among the open ones, so only this second read can find it. Delta's page gives `start_time` in
   * microseconds; whether it filters on the order's creation is not stated there (on the testnet a start after an order's creation
   * hid it, 27 Dec 2026, docs/research/delta-order-history-check.md; creation and last update were not told apart),
   * and nothing here depends on it beyond `since` lying before the order was sent.
   *
   * One client order id can name two orders: a limit that was cancelled and the same order sent again by Retry. So a
   * cancelled match does not end the read; an order that is not cancelled, on any page, wins over it.
   *
   * ADR-178 (GAPS #210 b): a history whose last page is full and has no cursor is read a second time at another page
   * size before it is called ended; if that read cannot tell either, the answer is unreadable, never absent.
   */
  async findOrder(creds: DeltaCredentials, input: FindOrderInput): Promise<FindOrderResult> {
    const open = await this.openOrders(creds, [input.productId]);
    if (open === null) return { status: "unreadable", reason: "the exchange's open orders could not be read" };
    const resting = open.find((o) => o.clientOrderId === input.clientOrderId);
    if (resting) return { status: "found", order: resting };
    const first = await this.readHistory(creds, input, ORDER_HISTORY_PAGE_SIZE, ORDER_HISTORY_PAGE_CAP);
    if (first !== "unsure") return first;
    const second = await this.readHistory(creds, input, ORDER_HISTORY_CHECK_PAGE_SIZE, ORDER_HISTORY_CHECK_PAGE_CAP);
    return second === "unsure" ? { status: "unreadable", reason: "the exchange's closed orders could not be read to their end" } : second;
  }

  /**
   * One read of the closed orders from `since` on, `pageSize` rows a page, to the end. The end is certain on a page
   * that is not full and carries no cursor. A FULL page with no cursor is `unsure` (ADR-178): on the testnet a full
   * last page had no cursor (27 Dec 2026, ADR-177), so it is most likely the end, but an exchange that dropped its
   * cursor while rows remain would look the same, and taking that for the end would call a filled order absent. The
   * caller reads again at a page size on which the same history ends on a short page.
   *
   * What two reads do not tell apart from a true end: an exchange that serves only the newest N orders of a query, N
   * a multiple of a hundred. Then an order older than those N reads as absent. Whether Delta's history has such a
   * depth was not seen (GAPS #210 a); the lookup starts ten minutes before the order, so it would take more than N
   * closed orders on one product in that time.
   */
  private async readHistory(creds: DeltaCredentials, input: FindOrderInput, pageSize: number, pageCap: number): Promise<FindOrderResult | "unsure"> {
    const unreadable: FindOrderResult = { status: "unreadable", reason: "the exchange's closed orders could not be read" };
    let cancelled: VenueOrder | null = null;
    let after: string | null = null;
    for (let page = 0; page < pageCap; page += 1) {
      const query = `product_ids=${input.productId}&start_time=${Math.floor(input.since) * 1000}&page_size=${pageSize}${after === null ? "" : `&after=${encodeURIComponent(after)}`}`;
      const res = await this.call(creds, "GET", "/v2/orders/history", query);
      if ("transport" in res || !res.json?.success) return unreadable;
      const rows = z.array(HistoryRow).safeParse(res.json.result);
      if (!rows.success) return unreadable;
      for (const row of rows.data) {
        if (row.client_order_id !== input.clientOrderId) continue;
        // the venue lists an order under this id: one that cannot be read is never taken for "no order"
        const hit = RawOrder.safeParse(row);
        if (!hit.success) return unreadable;
        const order = toOrder(hit.data);
        if (order.state !== "cancelled") return { status: "found", order };
        cancelled ??= order;
      }
      // an empty cursor ends the read like a missing one
      after = res.json.meta?.after || null;
      if (after === null && rows.data.length >= pageSize) return "unsure";
      if (after === null) return cancelled === null ? { status: "absent" } : { status: "found", order: cancelled };
    }
    // said as what was done, not as a count of orders: a cursor that never ends reaches the cap on few rows too
    return { status: "unreadable", reason: `the exchange's closed orders for this product did not end within ${pageCap} pages of ${pageSize}` };
  }

  async cancelOrder(creds: DeltaCredentials, orderId: number, productId: number): Promise<boolean> {
    const res = await this.call(creds, "DELETE", "/v2/orders", undefined, { id: orderId, product_id: productId });
    return !("transport" in res) && res.json?.success === true;
  }

  async editOrder(creds: DeltaCredentials, input: EditOrderInput): Promise<PlaceOrderResult> {
    const res = await this.call(creds, "PUT", "/v2/orders", undefined, { id: input.orderId, product_id: input.productId, limit_price: input.limitPrice });
    if ("transport" in res) return { ok: false, code: "unknown", message: `The new price may not have reached Delta (${res.transport}); sync before trying again`, retryable: false, unknown: true };
    if (res.json?.success) {
      const parsed = RawOrder.safeParse(res.json.result);
      if (parsed.success) return { ok: true, order: toOrder(parsed.data) };
      return { ok: false, code: "unknown", message: "Delta accepted the new price but the response could not be read; sync before trying again", retryable: false, unknown: true };
    }
    const code = res.json?.error?.code ?? (res.status === 429 ? "rate_limited" : `http_${res.status}`);
    return { ok: false, code, message: describeOrderError(code, res.json?.error?.context), retryable: !FINAL_ORDER_ERRORS.has(code) };
  }

  /** Throws when the venue does not answer or answers badly: "no positions" and "could not read positions" must never look alike (ADR-059 §2.2 drift). */
  async getPositions(creds: DeltaCredentials): Promise<VenuePosition[]> {
    const res = await this.call(creds, "GET", "/v2/positions/margined");
    if ("transport" in res) throw new DeltaApiError("/v2/positions/margined", "positions_unavailable", { transport: true });
    if (!res.json?.success) throw new DeltaApiError("/v2/positions/margined", "positions_unavailable", { status: res.status });
    const parsed = z.array(RawPosition).safeParse(res.json.result);
    if (!parsed.success) throw new DeltaApiError("/v2/positions/margined", "positions_unavailable", { parse: true });
    return parsed.data.map((p) => ({ productId: p.product_id, symbol: p.product_symbol ?? p.product?.symbol ?? null, size: p.size, entryPrice: dec(p.entry_price), realizedPnl: dec(p.realized_pnl), margin: dec(p.margin) }));
  }

  async getBalances(creds: DeltaCredentials): Promise<VenueBalance[]> {
    const res = await this.call(creds, "GET", "/v2/wallet/balances");
    if ("transport" in res || !res.json?.success) return [];
    const parsed = z.array(RawBalance).safeParse(res.json.result);
    if (!parsed.success) return [];
    return parsed.data.map((b) => ({ asset: b.asset_symbol, balance: String(b.balance), availableBalance: String(b.available_balance ?? b.balance) }));
  }

  /** Read-only. Like positions, an unreadable page throws: "no fills" and "could not read fills" must never look alike. */
  async listFills(creds: DeltaCredentials, opts: ListFillsOptions = {}): Promise<FillsPage> {
    const size = Math.min(100, Math.max(1, opts.pageSize ?? 100));
    const query = `page_size=${size}${opts.after ? `&after=${encodeURIComponent(opts.after)}` : ""}`;
    const res = await this.call(creds, "GET", "/v2/fills", query);
    if ("transport" in res) throw new DeltaApiError("/v2/fills", "fills_unavailable", { transport: true });
    if (!res.json?.success) throw new DeltaApiError("/v2/fills", "fills_unavailable", { status: res.status, code: res.json?.error?.code });
    const parsed = z.array(RawFill).safeParse(res.json.result);
    if (!parsed.success) throw new DeltaApiError("/v2/fills", "fills_unavailable", { parse: true, keys: Array.isArray(res.json.result) && res.json.result[0] && typeof res.json.result[0] === "object" ? Object.keys(res.json.result[0] as object) : [] });
    return { fills: parsed.data.map(toFill), after: res.json.meta?.after ?? null };
  }
}

export function describeOrderError(code: string, context?: unknown): string {
  const extra = typeof context === "object" && context !== null && "additional_margin_required" in context ? ` (additional margin required: ${String((context as Record<string, unknown>)["additional_margin_required"])})` : "";
  switch (code) {
    case "insufficient_margin":
      return `Not enough margin on the exchange for this order${extra}`;
    case "order_size_exceed_available":
      return "Order size exceeds what the exchange allows for this product";
    case "immediate_liquidation":
      return "The exchange refused the order because it would liquidate the position immediately";
    case "invalid_product_id":
      return "The exchange does not know this product";
    case "market_disrupted":
      return "The market for this product is disrupted; try again shortly";
    case "open_order_limit_exceeded":
      return "Too many open orders on the exchange for this product";
    case "rate_limited":
      return "The exchange rate limit was hit; try again shortly";
    default:
      return `Delta Exchange rejected the order (${code})`;
  }
}

/** Test double (trading-safety rule 2): fills or fails by product / client order id and records every call. */
export class FakeDeltaTradingClient implements DeltaTradingClient {
  readonly placed: { creds: DeltaCredentials; input: PlaceOrderInput }[] = [];
  readonly cancelled: number[] = [];
  /** Every re-price the executor asked for (ADR-083). */
  readonly edited: EditOrderInput[] = [];
  private readonly productsBySymbol = new Map<string, VenueProduct>();
  private readonly marks = new Map<string, string>();
  private readonly spots = new Map<string, string>();
  private readonly fillPrices = new Map<number, string>();
  private readonly failures = new Map<number, { code: string; retryable?: boolean; once?: boolean }>();
  private readonly orders = new Map<number, VenueOrder>();
  private positions: VenuePosition[] = [];
  private balances: VenueBalance[] = [{ asset: "USD", balance: "10000", availableBalance: "10000" }];
  private nextId = 1000;
  private partialNext = false;

  product(symbol: string, id: number, contractValue = "0.001", state = "live", tickSize = "0.1", margin?: { pct: string; factor?: string; threshold?: string }): this {
    this.productsBySymbol.set(symbol, { id, symbol, contractValue, contractType: symbol.endsWith("USD") ? "perpetual_futures" : symbol.startsWith("C-") ? "call_options" : "put_options", state, tickSize, ...(margin ? { initialMarginPct: margin.pct, ...(margin.factor === undefined ? {} : { initialMarginScalingFactor: margin.factor }), ...(margin.threshold === undefined ? {} : { maxLeverageNotional: margin.threshold }) } : {}) });
    return this;
  }
  /** The mark the fake quotes for `symbol`, and the underlying spot its ticker reports; a re-mark without a spot keeps the spot it had. */
  markAt(symbol: string, price: string, spot?: string): this {
    this.marks.set(symbol, price);
    if (spot !== undefined) this.spots.set(symbol, spot);
    return this;
  }
  getMark(symbol: string): Promise<string | null> {
    return Promise.resolve(this.marks.get(symbol) ?? null);
  }
  getTicker(symbol: string): Promise<VenueTicker> {
    return Promise.resolve({ mark: this.marks.get(symbol) ?? null, spot: this.spots.get(symbol) ?? null });
  }
  fillAt(productId: number, price: string): this {
    this.fillPrices.set(productId, price);
    return this;
  }
  failWith(productId: number, code: string, opts: { retryable?: boolean; once?: boolean } = {}): this {
    this.failures.set(productId, { code, ...opts });
    return this;
  }
  /** Forget a scripted failure (tests reset between cases). */
  succeed(productId: number): this {
    this.failures.delete(productId);
    return this;
  }
  /** The next placement fills only partially (state open, unfilled 1). */
  partialNextOrder(): this {
    this.partialNext = true;
    return this;
  }
  setBalances(balances: VenueBalance[]): this {
    this.balances = balances;
    return this;
  }
  setPositions(positions: VenuePosition[]): this {
    this.positions = positions;
    return this;
  }
  /** Delist a product so lookups fail (tests drive the exchange-error path on exits). */
  forget(symbol: string): this {
    this.productsBySymbol.delete(symbol);
    return this;
  }
  /** Complete a previously partial order (tests drive the sync path). */
  complete(orderId: number, price: string): void {
    const o = this.orders.get(orderId);
    if (o) this.orders.set(orderId, { ...o, state: "closed", unfilledSize: 0, averageFillPrice: price });
  }

  getProduct(symbol: string): Promise<VenueProduct> {
    const p = this.productsBySymbol.get(symbol);
    return p ? Promise.resolve(p) : Promise.reject(new Error(`Delta product lookup failed for ${symbol}: not listed`));
  }
  placeOrder(creds: DeltaCredentials, input: PlaceOrderInput): Promise<PlaceOrderResult> {
    this.placed.push({ creds, input });
    const failure = this.failures.get(input.productId);
    if (failure) {
      if (failure.once) this.failures.delete(input.productId);
      if (failure.code === "unknown") return Promise.resolve({ ok: false, code: "unknown", message: "timed out", retryable: false, unknown: true });
      return Promise.resolve({ ok: false, code: failure.code, message: describeOrderError(failure.code), retryable: failure.retryable ?? false });
    }
    const id = this.nextId++;
    const price = this.fillPrices.get(input.productId) ?? "100";
    // a limit fills only when it crosses the fake's fill price (buy at or above it, sell at or below it); otherwise it rests open
    const limit = input.orderType === "limit" && input.limitPrice !== undefined ? Number(input.limitPrice) : null;
    const crosses = limit === null || (input.side === "buy" ? limit >= Number(price) : limit <= Number(price));
    if (!crosses) {
      const resting: VenueOrder = { id, clientOrderId: input.clientOrderId, productId: input.productId, side: input.side, size: input.size, unfilledSize: input.size, state: "open", averageFillPrice: null, limitPrice: input.limitPrice ?? null };
      this.orders.set(id, resting);
      return Promise.resolve({ ok: true, order: resting });
    }
    const partial = this.partialNext;
    this.partialNext = false;
    const order: VenueOrder = { id, clientOrderId: input.clientOrderId, productId: input.productId, side: input.side, size: input.size, unfilledSize: partial ? 1 : 0, state: partial ? "open" : "closed", averageFillPrice: partial ? null : price, limitPrice: limit === null ? null : input.limitPrice ?? null };
    this.orders.set(id, order);
    return Promise.resolve({ ok: true, order });
  }
  getOrder(_creds: DeltaCredentials, orderId: number): Promise<VenueOrder | null> {
    return Promise.resolve(this.ordersDown ? null : (this.orders.get(orderId) ?? null));
  }
  listOpenOrders(_creds: DeltaCredentials, productIds: readonly number[]): Promise<VenueOrder[]> {
    return Promise.resolve([...this.orders.values()].filter((o) => productIds.includes(o.productId) && (o.state === "open" || o.state === "pending")));
  }
  /**
   * Every order the fake holds for the product, open or closed (it keeps no clock, so `since` is not applied). Of two
   * under one client order id, the one that is not cancelled wins, as in the real client. `ordersDown` makes it unreadable.
   */
  findOrder(_creds: DeltaCredentials, input: FindOrderInput): Promise<FindOrderResult> {
    if (this.ordersDown) return Promise.resolve({ status: "unreadable", reason: "the exchange's open orders could not be read" });
    const held = [...this.orders.values()].filter((o) => o.productId === input.productId && o.clientOrderId === input.clientOrderId);
    const order = held.find((o) => o.state !== "cancelled") ?? held[0];
    return Promise.resolve(order ? { status: "found", order } : { status: "absent" });
  }
  cancelOrder(_creds: DeltaCredentials, orderId: number, productId?: number): Promise<boolean> {
    const o = this.orders.get(orderId);
    if (!o || (productId !== undefined && o.productId !== productId)) return Promise.resolve(false); // the venue keys cancels by product
    if (o.state !== "open" && o.state !== "pending") return Promise.resolve(false); // a filled or cancelled order cannot be cancelled again
    this.orders.set(orderId, { ...o, state: "cancelled" });
    this.cancelled.push(orderId);
    return Promise.resolve(true);
  }
  /** A resting order takes the new price; it fills at the fake's fill price when the new limit crosses it, else keeps resting. */
  editOrder(_creds: DeltaCredentials, input: EditOrderInput): Promise<PlaceOrderResult> {
    this.edited.push(input);
    const o = this.orders.get(input.orderId);
    if (!o || o.productId !== input.productId) return Promise.resolve({ ok: false, code: "order_not_found", message: describeOrderError("order_not_found"), retryable: false });
    if (o.state !== "open") return Promise.resolve({ ok: false, code: "order_not_open", message: "The order is no longer open on the exchange", retryable: false });
    const price = this.fillPrices.get(o.productId) ?? "100";
    const crosses = o.side === "buy" ? Number(input.limitPrice) >= Number(price) : Number(input.limitPrice) <= Number(price);
    const next: VenueOrder = crosses ? { ...o, unfilledSize: 0, state: "closed", averageFillPrice: price, limitPrice: input.limitPrice } : { ...o, limitPrice: input.limitPrice };
    this.orders.set(input.orderId, next);
    return Promise.resolve({ ok: true, order: next });
  }
  /** Test knob: the venue does not answer the positions read. */
  positionsDown = false;
  /** Test knob: the venue does not answer an order read (getOrder answers null, findOrder answers unreadable). */
  ordersDown = false;
  getPositions(): Promise<VenuePosition[]> {
    return this.positionsDown ? Promise.reject(new DeltaApiError("/v2/positions/margined", "positions_unavailable", { fake: true })) : Promise.resolve(this.positions);
  }
  getBalances(): Promise<VenueBalance[]> {
    return Promise.resolve(this.balances);
  }
  /** Fills the fake venue reports, newest first, keyed by the key that reads them (a sub-account sees only its own). */
  private readonly fillsByKey = new Map<string, VenueFill[]>();
  /** Test knob: the venue does not answer the fills read. */
  fillsDown = false;
  /** Record a fill for the account behind `apiKey`; defaults make a filled BTC option trade. */
  addFill(apiKey: string, fill: Partial<VenueFill> & { productId: number; side: OrderSide; size: number; price: string }): VenueFill {
    const list = this.fillsByKey.get(apiKey) ?? [];
    const id = fill.id ?? `fill_${apiKey}_${list.length + 1}`;
    const filledAt = fill.filledAt ?? new Date(Date.UTC(2026, 8, 12, 9, list.length)).toISOString();
    const symbol = fill.symbol ?? [...this.productsBySymbol.values()].find((p) => p.id === fill.productId)?.symbol ?? null;
    // the fake's "venue row" is spelt like the documented one, so the stored raw rows look like a real read
    const raw = fill.raw ?? { id, size: fill.size, price: fill.price, side: fill.side, product_id: fill.productId, product_symbol: symbol, commission: fill.commission ?? "0", role: fill.role ?? "taker", created_at: filledAt };
    const full: VenueFill = { id, orderId: fill.orderId ?? null, symbol, commission: fill.commission ?? "0", role: fill.role ?? "taker", filledAt, productId: fill.productId, side: fill.side, size: fill.size, price: fill.price, raw };
    list.push(full);
    this.fillsByKey.set(apiKey, list);
    return full;
  }
  listFills(creds: DeltaCredentials, opts: ListFillsOptions = {}): Promise<FillsPage> {
    if (this.fillsDown) return Promise.reject(new DeltaApiError("/v2/fills", "fills_unavailable", { transport: true, fake: true }));
    const all = [...(this.fillsByKey.get(creds.apiKey) ?? [])].sort((a, b) => b.filledAt.localeCompare(a.filledAt));
    const size = Math.min(100, Math.max(1, opts.pageSize ?? 100));
    const start = opts.after ? Number(opts.after) : 0;
    const page = all.slice(start, start + size);
    return Promise.resolve({ fills: page, after: start + size < all.length ? String(start + size) : null });
  }
}
