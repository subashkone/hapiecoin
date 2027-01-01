/**
 * The read-only account port (ADR-179). A venue whose account HapieCoin can read without being able to trade on it
 * gives a `VenueAccountReader`: it checks a key with one signed read, and reads the account's balance and its open
 * positions. Nothing here places, changes or cancels an order, and no reader may: the port has no such call, so a
 * venue that has only a reader cannot be traded on. The trading port (`DeltaTradingClient`) is a different thing and is
 * not touched by this one.
 *
 * Shapes follow what a venue with text symbols and decimal sizes gives (GAPS #202 a): a position is a symbol, a side
 * and a positive size, never a numeric product id and a signed count of contracts.
 */
import type { TradingFetch } from "../delta/trading.js";

/** A key as the vault opens it. Used for one call and never kept. */
export interface AccountCredentials {
  apiKey: string;
  apiSecret: string;
}

/**
 * Why a key was not accepted: `malformed` is decided before any request is sent, `refused` is the venue's own answer,
 * `unavailable` means the venue could not be asked (so nothing is known about the key).
 */
export type AccountVerifyCode = "malformed" | "refused" | "unavailable";
/** `fields`: when the venue answered in a form HapieCoin does not know, the names of what it sent (names only), for the log. */
export type AccountVerifyResult = { ok: true } | { ok: false; code: AccountVerifyCode; message: string; fields?: readonly string[] };

export interface AccountCoinBalance {
  coin: string;
  walletBalance: string;
  /** The coin's equity as the venue works it out; null when the venue gave none. */
  equity: string | null;
  /** The coin's value in US dollars as the venue works it out; null when the venue gave none. */
  usdValue: string | null;
}

export interface AccountBalances {
  /** The whole account's equity in US dollars as the venue works it out; null when the venue gave none. */
  equityUsd: string | null;
  /** What the venue says is free for new positions, in US dollars; null when the venue gave none. */
  availableUsd: string | null;
  /** One row per coin the venue reported; empty when it reported none, which is not the same as a balance of zero. */
  coins: AccountCoinBalance[];
}

export interface AccountPosition {
  /** The venue's own symbol. */
  symbol: string;
  side: "buy" | "sell";
  /** Always positive, in the venue's own unit, as the venue gave it (on CoinSwitch taken to be the coin; Bybit's pages do not state the unit for options, GAPS #212 l). */
  size: string;
  entryPrice: string | null;
  mark: string | null;
  unrealizedPnl: string | null;
}

/**
 * An order as the venue lists it (ADR-180): open, or recently closed. Read only; HapieCoin did not necessarily place
 * it. Ids are the venue's own text. `status`, `type`, `cancelType` and `rejectReason` are the venue's own words, kept
 * as they came: a state HapieCoin has no name for is shown, never guessed at.
 */
export interface AccountOrder {
  orderId: string;
  /** The id the placer gave the order; null when the venue sent none. */
  clientOrderId: string | null;
  symbol: string;
  side: "buy" | "sell";
  type: string | null;
  price: string | null;
  qty: string;
  status: string;
  filledQty: string | null;
  avgFillPrice: string | null;
  /** The trading fee charged so far, as the venue reports it. */
  fee: string | null;
  /** A tax the venue recorded on the order beside its fee, when it reports one. */
  taxFee: string | null;
  reduceOnly: boolean | null;
  cancelType: string | null;
  rejectReason: string | null;
  /** ISO instants; null when the venue sent no usable time. */
  createdAt: string | null;
  updatedAt: string | null;
}

/** One fill as the venue reports it (ADR-180): the account's own trades, whoever placed the order. */
export interface AccountFill {
  fillId: string;
  orderId: string | null;
  clientOrderId: string | null;
  symbol: string;
  side: "buy" | "sell";
  price: string;
  qty: string;
  fee: string | null;
  feeCurrency: string | null;
  feeRate: string | null;
  maker: boolean | null;
  /** The venue's own word for the kind of fill (a trade, a delivery, ...). */
  type: string | null;
  /** Further charges (a tax, say) exactly as the venue sent them: their form was never seen, so they are not interpreted. */
  extraFees: string | null;
  at: string | null;
}

/** What a part of the activity could not be read, in words for the trader, and the field names of an unknown answer for the log. */
export interface AccountActivityGap {
  what: string;
  reason: string;
  fields: readonly string[];
}

/**
 * The account's recent orders and fills (ADR-180). `orders` is every open order and the latest closed ones the venue
 * lists; `fills` the latest fills. `gaps` names any part that could not be read (the fills of one coin, say): what is
 * listed is then not the whole, and the screen says so. A key the venue refuses is an error, not a gap.
 */
export interface AccountActivity {
  orders: AccountOrder[];
  fills: AccountFill[];
  gaps: AccountActivityGap[];
}

/**
 * A read that did not give an account. `refused`: the venue would not serve this key. `unavailable`: it did not
 * answer, or answered with an error of its own. `unexpected`: it answered in a form HapieCoin does not know, and
 * `fields` then names the fields of what it sent (names only, never a value). A caller never turns any of the three
 * into an empty account.
 */
export type AccountReadFailure = "refused" | "unavailable" | "unexpected";
export class AccountReadError extends Error {
  readonly kind: AccountReadFailure;
  readonly fields: readonly string[];
  /** For the log only, never for the trader: what went wrong inside HapieCoin before anything was sent. A fixed sentence or an error's class name; never text that could quote a key. */
  readonly detail: string | null;
  constructor(kind: AccountReadFailure, message: string, fields: readonly string[] = [], detail: string | null = null) {
    super(message);
    this.name = "AccountReadError";
    this.kind = kind;
    this.fields = fields;
    this.detail = detail;
  }
}

export interface VenueAccountReader {
  /** One signed read with the given key. Never throws: a problem is `{ ok: false }`. */
  verify(creds: AccountCredentials): Promise<AccountVerifyResult>;
  /** Throws `AccountReadError`; never answers a made-up balance. */
  getBalances(creds: AccountCredentials): Promise<AccountBalances>;
  /** Every open position, read to its end. Throws `AccountReadError`; never answers a shorter list. */
  getPositions(creds: AccountCredentials): Promise<AccountPosition[]>;
  /** Recent orders and fills (ADR-180). Throws `AccountReadError` for a refused key or when the orders cannot be read; a part that could not be read beside them is a gap. */
  getActivity(creds: AccountCredentials): Promise<AccountActivity>;
  /**
   * The venue's own answer to each kind of read above, by name (ADR-180): the result of the venue's reply as it came,
   * the first page only of a list that has more. For the owner to look at and to build fixtures from. A part that could
   * not be read is `{ error: reason }`. The caller replaces ids before it leaves the server.
   */
  exportRaw(creds: AccountCredentials): Promise<Record<string, unknown>>;
}

export interface AccountReaderOptions {
  baseUrl: string;
  fetch?: TradingFetch | undefined;
  /** Milliseconds since the epoch (default Date.now). */
  now?: (() => number) | undefined;
  /** Per-call timeout (trading-safety rule 4: default 5 s). */
  timeoutMs?: number | undefined;
  nodeEnv?: string | undefined;
  /** Minimum spacing between calls in ms (default 250). */
  minIntervalMs?: number | undefined;
  /** Injectable sleep for the spacing (tests pass a recorder). */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** Test double: what it answers is set by the test; every call is recorded by name and by the masked end of its key. */
export class FakeAccountReader implements VenueAccountReader {
  readonly calls: string[] = [];
  verifyResult: AccountVerifyResult = { ok: true };
  balances: AccountBalances = { equityUsd: null, availableUsd: null, coins: [] };
  positions: AccountPosition[] = [];
  activity: AccountActivity = { orders: [], fills: [], gaps: [] };
  raw: Record<string, unknown> = {};
  /** When set, every read throws it. */
  failure: AccountReadError | null = null;

  private note(call: string, creds: AccountCredentials): void {
    this.calls.push(`${call} ${creds.apiKey.slice(-4)}`);
  }

  verify(creds: AccountCredentials): Promise<AccountVerifyResult> {
    this.note("verify", creds);
    return Promise.resolve(this.verifyResult);
  }

  getBalances(creds: AccountCredentials): Promise<AccountBalances> {
    this.note("balances", creds);
    return this.failure ? Promise.reject(this.failure) : Promise.resolve(this.balances);
  }

  getPositions(creds: AccountCredentials): Promise<AccountPosition[]> {
    this.note("positions", creds);
    return this.failure ? Promise.reject(this.failure) : Promise.resolve(this.positions);
  }

  getActivity(creds: AccountCredentials): Promise<AccountActivity> {
    this.note("activity", creds);
    return this.failure ? Promise.reject(this.failure) : Promise.resolve(this.activity);
  }

  exportRaw(creds: AccountCredentials): Promise<Record<string, unknown>> {
    this.note("export", creds);
    return this.failure ? Promise.reject(this.failure) : Promise.resolve(this.raw);
  }
}
