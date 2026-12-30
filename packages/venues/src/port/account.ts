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
  /** When set, both reads throw it. */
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
}
