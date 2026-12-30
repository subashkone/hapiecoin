/**
 * The CoinSwitch account reader (ADR-179, HC-TR-358, HC-TR-359): one key check, the balance and the open positions of
 * a trader's own CoinSwitch account, over `https://dma.coinswitch.co` (Bybit's v5 shapes behind CoinSwitch's own
 * signature; `docs/research/coinswitch-order-api.md`).
 *
 * READ ONLY BY CONSTRUCTION. There is no CoinSwitch test environment, so every request this class sends reaches a
 * real account. It can send a GET to the two addresses in `PATHS` and nothing else: the signer takes no method and no
 * body, the request helper takes its path from that list, and no order, cancel, leverage or funds-transfer address
 * appears in this file (a test reads the source to keep it so). It follows no redirect (ADR-178): the key and the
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
import { type AccountBalances, type AccountCoinBalance, type AccountCredentials, type AccountPosition, AccountReadError, type AccountReaderOptions, type AccountVerifyResult, type VenueAccountReader } from "../port/account.js";
import { isCoinswitchKey, isCoinswitchSecret, signCoinswitchGet } from "./sign.js";

const LABEL = "CoinSwitch";

/** Every address this reader can ask. Both are reads. */
const PATHS = { balance: "/v5/account/wallet-balance", positions: "/v5/position/list" } as const;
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

export const COINSWITCH_KEY_FORM = "A CoinSwitch API key has no spaces or line breaks · copy it again from CoinSwitch";
export const COINSWITCH_SECRET_FORM = "A CoinSwitch API secret is 64 hexadecimal characters · copy it again from CoinSwitch";
export const COINSWITCH_REFUSED = "CoinSwitch refused the key. Check the key and the secret, that this server's address is on the key's IP list at CoinSwitch, and that the account is admitted to options.";

const Envelope = z.object({ retCode: z.number(), result: z.unknown().optional() });
const RawWallet = z.object({
  list: z.array(z.object({ totalEquity: z.unknown().optional(), totalAvailableBalance: z.unknown().optional(), coin: z.array(z.unknown()).optional() })),
});
const RawCoin = z.object({ coin: z.string().min(1), walletBalance: z.string(), equity: z.unknown().optional(), usdValue: z.unknown().optional() });
const RawPositions = z.object({ list: z.array(z.unknown()), nextPageCursor: z.string().optional() });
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
    const out: AccountPosition[] = [];
    const cursors = new Set<string>();
    let cursor = "";
    for (let page = 0; page < COINSWITCH_POSITIONS_PAGE_CAP; page += 1) {
      const query: (readonly [string, string])[] = [["category", "option"], ["limit", String(COINSWITCH_POSITIONS_PAGE_SIZE)]];
      if (cursor !== "") query.push(["cursor", cursor]);
      const result = await this.read(creds, PATHS.positions, query);
      const list = RawPositions.safeParse(result);
      if (!list.success) throw unexpected("the positions", result);
      for (const row of list.data.list) {
        const position = toPosition(row);
        if (position === "unknown") throw unexpected("a position", row);
        if (position !== null) out.push(position);
      }
      const next = list.data.nextPageCursor ?? "";
      // The end: no place to go on from, or a page with no rows at all (an exchange may hand out a place to go on from
      // on its last page too; the page after it is then empty). A page with rows and a place to go on from is read on.
      if (next === "" || list.data.list.length === 0) return out;
      // a list that hands back a place it already gave would be read for ever: it has no end to read to. Like a list
      // that does not end within the cap, this is the form of the answer and asking again would not change it
      if (cursors.has(next)) throw new AccountReadError("unexpected", `${LABEL}'s positions could not be read to their end (the list repeats itself)`);
      cursors.add(next);
      cursor = next;
    }
    throw new AccountReadError("unexpected", `${LABEL}'s positions did not end within ${COINSWITCH_POSITIONS_PAGE_CAP} pages of ${COINSWITCH_POSITIONS_PAGE_SIZE}`);
  }
}
