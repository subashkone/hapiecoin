/**
 * The CoinSwitch account reader (ADR-179, HC-TR-358, HC-TR-359): one key check, the balance and the open positions of
 * a trader's own CoinSwitch account, over `https://dma.coinswitch.co` (Bybit's v5 shapes behind CoinSwitch's own
 * signature; `docs/research/coinswitch-order-api.md`).
 *
 * READ ONLY BY CONSTRUCTION. There is no CoinSwitch test environment, so every request this class sends reaches a
 * real account. It can send a GET to the five addresses in `PATHS` and nothing else: the signer takes no method and no
 * body, the request helper takes its path from that list, and no address that places, changes or cancels an order,
 * sets leverage or moves funds appears in this file (a test reads the source to keep it so). It follows no redirect (ADR-178): the key and the
 * signature go to the configured address and nowhere else.
 *
 * What was never seen when this was written: a balance row and a position row of a real account (the owner's run of
 * 20 Dec 2026 answered both with empty lists), and what CoinSwitch answers for a key it refuses beyond the status.
 * So the shapes are Bybit's documented ones, read tolerantly for the figures and strictly for what a position IS
 * (symbol, side, size); an answer in another form is an error that names its fields, never a guess and never an
 * empty account.
 */
import { z } from "zod";
import { canonDecimal } from "../decimal.js";
import { networkWithoutRedirects, type TradingFetch } from "../delta/trading.js";
import { type AccountActivity, type AccountActivityGap, type AccountBalances, type AccountCoinBalance, type AccountCredentials, type AccountFill, type AccountOrder, type AccountPosition, AccountReadError, type AccountReaderOptions, type AccountVerifyResult, type VenueAccountReader } from "../port/account.js";
import { isCoinswitchKey, isCoinswitchSecret, signCoinswitchGet } from "./sign.js";

const LABEL = "CoinSwitch";

/** Every address this reader can ask. All five are reads: the balance, the positions, and (ADR-180) the orders, the order history and the fills. */
const PATHS = { balance: "/v5/account/wallet-balance", positions: "/v5/position/list", orders: "/v5/order/realtime", history: "/v5/order/history", fills: "/v5/execution/list" } as const;
type ReadPath = (typeof PATHS)[keyof typeof PATHS];
export const COINSWITCH_ACCOUNT_PATHS: readonly string[] = Object.values(PATHS);

/** Bybit's largest page of positions; one page holds every position of any ordinary account. */
export const COINSWITCH_POSITIONS_PAGE_SIZE = 200;
/**
 * A list that has not ended after this many pages is not read further and is an error (six hundred positions). Kept
 * small on purpose: one read of an account is the balance and up to this many pages, each with its own time limit,
 * and the trader waits for all of them.
 */
export const COINSWITCH_POSITIONS_PAGE_CAP = 3;

/** Bybit's largest page of orders. */
export const COINSWITCH_ORDERS_PAGE_SIZE = 50;
/** Open orders are read to their end; a list that has not ended after this many pages is an error (150 open orders; Bybit allows 50 a coin). */
export const COINSWITCH_OPEN_ORDERS_PAGE_CAP = 3;
/** Fills are asked for a coin at a time (asked for no coin, Bybit answers for BTC alone): the four coins CoinSwitch lists options on. */
export const COINSWITCH_OPTION_COINS: readonly string[] = ["BTC", "ETH", "SOL", "XAUT"];
/** The latest fills read for each coin. */
export const COINSWITCH_FILLS_PAGE_SIZE = 50;

export const COINSWITCH_KEY_FORM = "A CoinSwitch API key has no spaces or line breaks · copy it again from CoinSwitch";
export const COINSWITCH_SECRET_FORM = "A CoinSwitch API secret is 64 hexadecimal characters · copy it again from CoinSwitch";
export const COINSWITCH_REFUSED = "CoinSwitch refused the key. Check the key and the secret, that this server's address is on the key's IP list at CoinSwitch, and that the account is admitted to options.";

const Envelope = z.object({ retCode: z.number(), result: z.unknown().optional() });
const RawWallet = z.object({
  list: z.array(z.object({ totalEquity: z.unknown().optional(), totalAvailableBalance: z.unknown().optional(), coin: z.array(z.unknown()).optional() })),
});
const RawCoin = z.object({ coin: z.string().min(1), walletBalance: z.string(), equity: z.unknown().optional(), usdValue: z.unknown().optional() });
const RawList = z.object({ list: z.array(z.unknown()), nextPageCursor: z.string().optional() });
const RawOrder = z.object({
  orderId: z.string().min(1),
  symbol: z.string().min(1),
  side: z.string(),
  qty: z.string(),
  orderStatus: z.string().min(1),
  orderLinkId: z.unknown().optional(),
  orderType: z.unknown().optional(),
  price: z.unknown().optional(),
  avgPrice: z.unknown().optional(),
  cumExecQty: z.unknown().optional(),
  cumExecFee: z.unknown().optional(),
  optionTaxMarkupFee: z.unknown().optional(),
  reduceOnly: z.unknown().optional(),
  cancelType: z.unknown().optional(),
  rejectReason: z.unknown().optional(),
  createdTime: z.unknown().optional(),
  updatedTime: z.unknown().optional(),
});
const RawFill = z.object({
  execId: z.string().min(1),
  symbol: z.string().min(1),
  side: z.string(),
  execPrice: z.string(),
  execQty: z.string(),
  orderId: z.unknown().optional(),
  orderLinkId: z.unknown().optional(),
  execFee: z.unknown().optional(),
  feeCurrency: z.unknown().optional(),
  feeRate: z.unknown().optional(),
  isMaker: z.unknown().optional(),
  execType: z.unknown().optional(),
  extraFees: z.unknown().optional(),
  execTime: z.unknown().optional(),
});
const RawPosition = z.object({ symbol: z.string().min(1), side: z.string(), size: z.string(), avgPrice: z.unknown().optional(), markPrice: z.unknown().optional(), unrealisedPnl: z.unknown().optional() });

/** A plain decimal in its canonical form; null for anything else (an empty text, a word, a number). */
function decimal(v: unknown): string | null {
  if (typeof v !== "string" || v.trim() === "") return null;
  try {
    return canonDecimal(v);
  } catch {
    return null;
  }
}

/** The names of the fields of what the venue sent, for the log: names only, never a value, and only names of an ordinary form. */
export function fieldNames(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return Object.keys(value).filter((k) => /^[A-Za-z0-9_]{1,40}$/.test(k)).sort().slice(0, 60);
}

function unexpected(what: string, sent: unknown): AccountReadError {
  return new AccountReadError("unexpected", `${LABEL} answered ${what} in a form HapieCoin does not know yet`, fieldNames(sent));
}

/** A text the venue sent, kept as it came; null for none (absent, empty, or not a text). */
function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** The years a time of an order or a fill can sensibly fall in, as epoch milliseconds. */
const EARLIEST_MS = Date.UTC(2015, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);

/**
 * Epoch milliseconds, as a text of digits or a number, to an ISO instant. Anything that does not fall between 2015
 * and 2100 as milliseconds is no time: a count of seconds or of microseconds is not shown as a date in 1970 or in the
 * year 57968, which would be a guess at its unit passed off as a fact.
 */
function instant(v: unknown): string | null {
  const ms = typeof v === "number" ? v : typeof v === "string" && /^\d{1,17}$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < EARLIEST_MS || ms >= LATEST_MS) return null;
  return new Date(ms).toISOString();
}

/**
 * A fill's further charges, whatever their form: a text as it came, anything else (a list, an object, a number) as
 * its JSON text, so that a charge is never dropped for arriving in a form nobody has seen yet. Nothing sent, an empty
 * text and an empty list are no charges.
 */
function asSent(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v.trim() === "" ? null : v;
  if (Array.isArray(v) && v.length === 0) return null;
  return JSON.stringify(v);
}

/**
 * Which of two copies of one order is the fresher. The later `updatedAt` wins; when the times do not say, a copy from
 * a later read of the quick lists wins (an order does not go back from closed to open), and a copy from the history
 * does not, because the history "may delay".
 */
function fresher(held: AccountOrder, next: AccountOrder, nextFromHistory: boolean): AccountOrder {
  if (held.updatedAt !== null && next.updatedAt !== null && held.updatedAt !== next.updatedAt) return next.updatedAt > held.updatedAt ? next : held;
  return nextFromHistory ? held : next;
}

function flag(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

/** One order row; "unknown" for a row that cannot be read. What an order IS (its id, symbol, side, size, state) is held strictly; every other figure may be absent. */
function toOrder(row: unknown): AccountOrder | "unknown" {
  const raw = RawOrder.safeParse(row);
  if (!raw.success) return "unknown";
  const r = raw.data;
  const qty = decimal(r.qty);
  if (qty === null || qty.startsWith("-")) return "unknown";
  if (r.side !== "Buy" && r.side !== "Sell") return "unknown";
  return {
    orderId: r.orderId,
    clientOrderId: text(r.orderLinkId),
    symbol: r.symbol,
    side: r.side === "Buy" ? "buy" : "sell",
    type: text(r.orderType),
    price: decimal(r.price),
    qty,
    status: r.orderStatus,
    filledQty: decimal(r.cumExecQty),
    avgFillPrice: decimal(r.avgPrice),
    fee: decimal(r.cumExecFee),
    taxFee: decimal(r.optionTaxMarkupFee),
    reduceOnly: flag(r.reduceOnly),
    cancelType: text(r.cancelType),
    rejectReason: text(r.rejectReason),
    createdAt: instant(r.createdTime),
    updatedAt: instant(r.updatedTime),
  };
}

/** One fill row; "unknown" for a row that cannot be read. */
function toFill(row: unknown): AccountFill | "unknown" {
  const raw = RawFill.safeParse(row);
  if (!raw.success) return "unknown";
  const r = raw.data;
  const price = decimal(r.execPrice);
  const qty = decimal(r.execQty);
  if (price === null || qty === null || qty.startsWith("-")) return "unknown";
  if (r.side !== "Buy" && r.side !== "Sell") return "unknown";
  return {
    fillId: r.execId,
    orderId: text(r.orderId),
    clientOrderId: text(r.orderLinkId),
    symbol: r.symbol,
    side: r.side === "Buy" ? "buy" : "sell",
    price,
    qty,
    fee: decimal(r.execFee),
    feeCurrency: text(r.feeCurrency),
    feeRate: decimal(r.feeRate),
    maker: flag(r.isMaker),
    type: text(r.execType),
    extraFees: asSent(r.extraFees),
    at: instant(r.execTime),
  };
}

/** Newest first; a row with no time goes last. */
function newestFirst<T>(rows: T[], at: (row: T) => string | null): T[] {
  return [...rows].sort((a, b) => (at(b) ?? "").localeCompare(at(a) ?? ""));
}

/** One row of the venue's list: a position, `null` for a row that holds none, or "unknown" for a row that cannot be read. */
function toPosition(row: unknown): AccountPosition | null | "unknown" {
  const raw = RawPosition.safeParse(row);
  if (!raw.success) return "unknown";
  const { side } = raw.data;
  const sizeText = raw.data.size.trim();
  // Bybit's form of "nothing held on this symbol": an empty side, with no size or a size of zero
  if (side === "" && sizeText === "") return null;
  const size = decimal(sizeText);
  if (size === null || size.startsWith("-")) return "unknown"; // the size is "always positive"
  if (size === "0") return null;
  if (side !== "Buy" && side !== "Sell") return "unknown"; // a size with no side, or a side HapieCoin does not know
  return { symbol: raw.data.symbol, side: side === "Buy" ? "buy" : "sell", size, entryPrice: decimal(raw.data.avgPrice), mark: decimal(raw.data.markPrice), unrealizedPnl: decimal(raw.data.unrealisedPnl) };
}

export class CoinswitchAccountReader implements VenueAccountReader {
  private readonly baseUrl: string;
  private readonly fetchImpl: TradingFetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly minIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private nextSlotMs = 0;

  constructor(opts: AccountReaderOptions) {
    if ((opts.nodeEnv ?? process.env["NODE_ENV"]) === "test" && !opts.fetch) {
      throw new Error("trading safety: the CoinSwitch account reader must not reach a real account when NODE_ENV=test");
    }
    this.baseUrl = opts.baseUrl;
    this.fetchImpl = opts.fetch ?? networkWithoutRedirects;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.minIntervalMs = opts.minIntervalMs ?? 250;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** One call per `minIntervalMs`: CoinSwitch's own limits are not known, so the reader keeps well under Bybit's. */
  private async throttle(): Promise<void> {
    const nowMs = this.now();
    const wait = this.nextSlotMs - nowMs;
    this.nextSlotMs = Math.max(nowMs, this.nextSlotMs) + this.minIntervalMs;
    if (wait > 0) await this.sleep(wait);
  }

  /** One signed GET; the `result` of the venue's envelope, or an `AccountReadError`. The method is not a parameter. */
  private async read(creds: AccountCredentials, path: ReadPath, query: readonly (readonly [string, string])[]): Promise<unknown> {
    // held here as well as in `verify`: no request is ever signed with a key or a secret of the wrong form
    if (!isCoinswitchKey(creds.apiKey)) throw new AccountReadError("refused", COINSWITCH_KEY_FORM);
    if (!isCoinswitchSecret(creds.apiSecret)) throw new AccountReadError("refused", COINSWITCH_SECRET_FORM);
    let req: { url: string; headers: Record<string, string> };
    try {
      await this.throttle();
      req = signCoinswitchGet({ baseUrl: this.baseUrl, path, query, apiKey: creds.apiKey, apiSecret: creds.apiSecret, epochMs: this.now() });
    } catch (e) {
      // nothing left the process (a clock that gave no instant, for one): the venue was not asked, so nothing is known.
      // The cause goes to the log as the signer's own fixed sentence, else as the error's class name: never its words
      const detail = e instanceof Error && e.message.startsWith("CoinSwitch signing: ") ? e.message : e instanceof Error ? e.name : "not an error object";
      throw new AccountReadError("unavailable", `${LABEL} could not be asked`, [], detail);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let status: number;
    let text: string;
    try {
      const res = await this.fetchImpl(req.url, { method: "GET", headers: req.headers, signal: controller.signal });
      status = res.status;
      text = await res.text();
    } catch (e) {
      // the network's own words are not passed on (they can quote a header, GAPS #211): three plain reasons only
      const why = e instanceof Error && e.name === "AbortError" ? "timed out" : e instanceof Error && /never followed/.test(e.message) ? "it answered with a redirect, which is never followed" : "network error";
      throw new AccountReadError("unavailable", `${LABEL} could not be reached (${why})`);
    } finally {
      clearTimeout(timer);
    }
    if (status === 401 || status === 403) throw new AccountReadError("refused", COINSWITCH_REFUSED);
    if (status < 200 || status >= 300) throw new AccountReadError("unavailable", `${LABEL} answered HTTP ${status}`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new AccountReadError("unexpected", `${LABEL} answered with something that is not JSON`);
    }
    const envelope = Envelope.safeParse(json);
    if (!envelope.success) throw unexpected("the request", json);
    // the code alone: the venue's own sentence is not shown or stored
    if (envelope.data.retCode !== 0) throw new AccountReadError("unavailable", `${LABEL} answered with its error code ${envelope.data.retCode}`);
    return envelope.data.result;
  }

  async verify(creds: AccountCredentials): Promise<AccountVerifyResult> {
    if (!isCoinswitchKey(creds.apiKey)) return { ok: false, code: "malformed", message: COINSWITCH_KEY_FORM };
    if (!isCoinswitchSecret(creds.apiSecret)) return { ok: false, code: "malformed", message: COINSWITCH_SECRET_FORM };
    try {
      // The balance read: served to a key CoinSwitch accepts. Only the envelope is judged here (a 2xx status and its
      // code 0): what the account holds, and in what form, is the balance read's own matter, so a key is accepted
      // although a later read of its account may still fail on a form HapieCoin does not know (GAPS #212 b).
      await this.read(creds, PATHS.balance, [["accountType", "UNIFIED"]]);
      return { ok: true };
    } catch (e) {
      // `read` turns every failure into an AccountReadError; the other arm is there so that `verify` never throws whatever a later edit does
      const failure = e instanceof AccountReadError ? e : new AccountReadError("unavailable", `${LABEL} could not be asked`);
      // an envelope in an unknown form says nothing about the key either way: the key is not accepted on it, and the
      // names of what was sent go back for the log
      return { ok: false, code: failure.kind === "refused" ? "refused" : "unavailable", message: failure.message, ...(failure.fields.length > 0 ? { fields: failure.fields } : {}) };
    }
  }

  async getBalances(creds: AccountCredentials): Promise<AccountBalances> {
    const result = await this.read(creds, PATHS.balance, [["accountType", "UNIFIED"]]);
    const wallet = RawWallet.safeParse(result);
    if (!wallet.success) throw unexpected("the balance", result);
    const [account, ...others] = wallet.data.list;
    if (others.length > 0) throw unexpected("the balance (several accounts where one was asked for)", result);
    // no account row at all: the venue reported nothing, which is shown as "no balance reported", not as zero
    if (account === undefined) return { equityUsd: null, availableUsd: null, coins: [] };
    const coins: AccountCoinBalance[] = [];
    for (const row of account.coin ?? []) {
      const coin = RawCoin.safeParse(row);
      const walletBalance = coin.success ? decimal(coin.data.walletBalance) : null;
      if (!coin.success || walletBalance === null) throw unexpected("a coin's balance", row);
      coins.push({ coin: coin.data.coin, walletBalance, equity: decimal(coin.data.equity), usdValue: decimal(coin.data.usdValue) });
    }
    return { equityUsd: decimal(account.totalEquity), availableUsd: decimal(account.totalAvailableBalance), coins };
  }

  async getPositions(creds: AccountCredentials): Promise<AccountPosition[]> {
    const rows = await this.readAll(creds, PATHS.positions, COINSWITCH_POSITIONS_PAGE_SIZE, COINSWITCH_POSITIONS_PAGE_CAP, "positions");
    const out: AccountPosition[] = [];
    for (const row of rows) {
      const position = toPosition(row);
      if (position === "unknown") throw unexpected("a position", row);
      if (position !== null) out.push(position);
    }
    return out;
  }

  /** One page of a list, as the venue sent it. */
  private async page(creds: AccountCredentials, path: ReadPath, query: readonly (readonly [string, string])[], what: string): Promise<{ rows: unknown[]; next: string }> {
    const result = await this.read(creds, path, query);
    const list = RawList.safeParse(result);
    if (!list.success) throw unexpected(what, result);
    return { rows: list.data.list, next: list.data.nextPageCursor ?? "" };
  }

  /**
   * A list read to its end, a page at a time: every row of every page, or an error; never a shorter list. The end is
   * no place to go on from, or a page with no rows at all (an exchange may hand out a place to go on from on its last
   * page too; the page after it is then empty). A list that hands back a place it already gave would be read for
   * ever, and one that does not end within the cap is not read further: both are the form of the answer, and asking
   * again would not change it.
   */
  private async readAll(creds: AccountCredentials, path: ReadPath, pageSize: number, pageCap: number, noun: string): Promise<unknown[]> {
    const out: unknown[] = [];
    const cursors = new Set<string>();
    let cursor = "";
    for (let n = 0; n < pageCap; n += 1) {
      const query: (readonly [string, string])[] = [["category", "option"], ["limit", String(pageSize)]];
      if (cursor !== "") query.push(["cursor", cursor]);
      const { rows, next } = await this.page(creds, path, query, `the ${noun}`);
      out.push(...rows);
      if (next === "" || rows.length === 0) return out;
      if (cursors.has(next)) throw new AccountReadError("unexpected", `${LABEL}'s ${noun} could not be read to their end (the list repeats itself)`);
      cursors.add(next);
      cursor = next;
    }
    throw new AccountReadError("unexpected", `${LABEL}'s ${noun} did not end within ${pageCap} pages of ${pageSize}`);
  }

  async getActivity(creds: AccountCredentials): Promise<AccountActivity> {
    const gaps: AccountActivityGap[] = [];
    const orders = new Map<string, AccountOrder>();
    // a list is taken whole or not at all: a row that cannot be read fails its list before any of its rows is kept
    const take = (rows: readonly unknown[], fromHistory: boolean): void => {
      const read = rows.map((row) => {
        const order = toOrder(row);
        if (order === "unknown") throw unexpected("an order", row);
        return order;
      });
      for (const order of read) {
        const held = orders.get(order.orderId);
        // The same order in several lists (an order open at the first read can be filled by the second): the fresher
        // copy is the order, and the tax that the history row alone carries is kept whichever copy that is
        if (held === undefined) orders.set(order.orderId, order);
        else orders.set(order.orderId, { ...fresher(held, order, fromHistory), taxFee: held.taxFee ?? order.taxFee });
      }
    };
    // the open orders are the part that must be whole: a failure there fails the read
    take(await this.readAll(creds, PATHS.orders, COINSWITCH_ORDERS_PAGE_SIZE, COINSWITCH_OPEN_ORDERS_PAGE_CAP, "open orders"), false);
    // the latest closed orders, from the venue's quick list and from its history: each a page, each of which may be missing
    const closed: [string, ReadPath, (readonly [string, string])[]][] = [
      ["the recent closed orders", PATHS.orders, [["category", "option"], ["openOnly", "1"], ["limit", String(COINSWITCH_ORDERS_PAGE_SIZE)]]],
      ["the order history", PATHS.history, [["category", "option"], ["limit", String(COINSWITCH_ORDERS_PAGE_SIZE)]]],
    ];
    for (const [what, path, query] of closed) {
      try {
        take((await this.page(creds, path, query, what)).rows, path === PATHS.history);
      } catch (e) {
        gaps.push(this.gap(what, e));
      }
    }
    const fills = new Map<string, AccountFill>();
    for (const coin of COINSWITCH_OPTION_COINS) {
      const what = `the ${coin} fills`;
      try {
        const { rows } = await this.page(creds, PATHS.fills, [["category", "option"], ["baseCoin", coin], ["limit", String(COINSWITCH_FILLS_PAGE_SIZE)]], what);
        const read: AccountFill[] = [];
        for (const row of rows) {
          const fill = toFill(row);
          if (fill === "unknown") throw unexpected("a fill", row);
          read.push(fill);
        }
        for (const fill of read) fills.set(fill.fillId, fill); // a coin's fills are taken whole or not at all
      } catch (e) {
        gaps.push(this.gap(what, e));
      }
    }
    return { orders: newestFirst([...orders.values()], (o) => o.createdAt), fills: newestFirst([...fills.values()], (f) => f.at), gaps };
  }

  /** A part that could not be read, as a gap; a refused key is no gap and fails the whole read. */
  private gap(what: string, e: unknown): AccountActivityGap {
    if (e instanceof AccountReadError && e.kind !== "refused") return { what, reason: e.message, fields: e.fields };
    throw e;
  }

  async exportRaw(creds: AccountCredentials): Promise<Record<string, unknown>> {
    const reads: [string, ReadPath, (readonly [string, string])[]][] = [
      ["balance", PATHS.balance, [["accountType", "UNIFIED"]]],
      ["positions", PATHS.positions, [["category", "option"], ["limit", String(COINSWITCH_POSITIONS_PAGE_SIZE)]]],
      ["openOrders", PATHS.orders, [["category", "option"], ["limit", String(COINSWITCH_ORDERS_PAGE_SIZE)]]],
      ["closedOrders", PATHS.orders, [["category", "option"], ["openOnly", "1"], ["limit", String(COINSWITCH_ORDERS_PAGE_SIZE)]]],
      ["orderHistory", PATHS.history, [["category", "option"], ["limit", String(COINSWITCH_ORDERS_PAGE_SIZE)]]],
      ...COINSWITCH_OPTION_COINS.map((coin): [string, ReadPath, (readonly [string, string])[]] => [`fills${coin}`, PATHS.fills, [["category", "option"], ["baseCoin", coin], ["limit", String(COINSWITCH_FILLS_PAGE_SIZE)]]]),
    ];
    const out: Record<string, unknown> = {};
    for (const [name, path, query] of reads) {
      try {
        out[name] = await this.read(creds, path, query);
      } catch (e) {
        if (e instanceof AccountReadError && e.kind !== "refused") out[name] = { error: e.message };
        else throw e;
      }
    }
    return out;
  }
}
