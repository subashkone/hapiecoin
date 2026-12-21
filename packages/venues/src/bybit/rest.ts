/**
 * Bybit V5 PUBLIC REST (base https://api.bybit.com, verified 21 Dec 2026 against the live API and
 * bybit-exchange.github.io/docs/v5):
 *   GET /v5/market/instruments-info?category=option&baseCoin=BTC&limit=1000   (paged by `nextPageCursor`)
 *   GET /v5/market/tickers?category=option&baseCoin=BTC                       (every option of the coin, with greeks)
 *   GET /v5/market/instruments-info?category=linear&symbol=BTCUSDT            (the perpetual)
 *   GET /v5/market/tickers?category=linear&symbol=BTCUSDT                     (its mark and the index)
 * Every reply is `{ retCode, retMsg, result, time }`; `retCode` 0 is success. 600 requests per 5 s per IP.
 * No key, no account, no orders: these endpoints are market data only.
 */
import type { z } from "zod";
import { VenueApiError, VenueHttpError, VenueSchemaError } from "../errors.js";
import { type FetchLike, JsonHttp } from "../http.js";
import type { Instrument, Quote } from "../types.js";
import { BYBIT_TRADING, bybitPerpetual, isBybitOption, linearToQuote, restOptionTick, toBybitInstrument, toBybitPerpetual, toBybitQuote } from "./normalize.js";
import { RawEnvelope, RawLinearInstrumentsResponse, RawLinearTickersResponse, RawOptionInstrument, RawOptionInstrumentsResponse, RawOptionTickersResponse, formatIssues } from "./raw.js";

export interface BybitRestClientOptions {
  /** e.g. "https://api.bybit.com" (no trailing slash needed). */
  baseUrl: string;
  fetch?: FetchLike | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  maxAttempts?: number | undefined;
  backoffBaseMs?: number | undefined;
  timeoutMs?: number | undefined;
  /** Clock used for `Quote.receivedAt` (default Date.now). */
  now?: (() => number) | undefined;
}

/** The host the request went to: errors name the data source, not the venue it stands in for. */
const SOURCE = "bybit";
/** The most pages of one instrument list that are followed (1,000 rows each; BTC lists about 800 options). */
const MAX_PAGES = 10;

export class BybitRestClient {
  private readonly http: JsonHttp;
  private readonly now: () => number;

  constructor(options: BybitRestClientOptions) {
    this.http = new JsonHttp({
      baseUrl: options.baseUrl,
      fetch: options.fetch,
      sleep: options.sleep,
      maxAttempts: options.maxAttempts,
      backoffBaseMs: options.backoffBaseMs,
      timeoutMs: options.timeoutMs,
      errors: {
        http: (opts) => new VenueHttpError(SOURCE, opts),
        schema: (source, issues) => new VenueSchemaError(SOURCE, source, issues),
      },
    });
    this.now = options.now ?? Date.now;
  }

  /**
   * The trading options of one coin, normalised; "PreLaunch" and "Delivering" ones are dropped. A row of another
   * shape, or one whose name is not an option of this venue's form, is skipped so that it cannot take the whole coin's
   * chain down; a list in which NO row can be read is a changed API, and that is an error.
   */
  async getInstruments(baseCoin: string): Promise<Instrument[]> {
    const out: Instrument[] = [];
    let cursor = "";
    let rows = 0;
    let readable = 0;
    let firstIssue: string[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query: Record<string, string> = { category: "option", baseCoin: baseCoin.toUpperCase(), limit: "1000" };
      if (cursor !== "") query["cursor"] = cursor;
      const body = await this.request("/v5/market/instruments-info", query, RawOptionInstrumentsResponse);
      for (const row of body.result.list) {
        rows += 1;
        const raw = RawOptionInstrument.safeParse(row);
        if (!raw.success) {
          if (firstIssue.length === 0) firstIssue = formatIssues(raw.error);
          continue;
        }
        if (!isBybitOption(raw.data.symbol)) continue;
        readable += 1;
        if (raw.data.status === BYBIT_TRADING) out.push(toBybitInstrument(raw.data));
      }
      cursor = body.result.nextPageCursor ?? "";
      if (cursor === "") break;
    }
    if (rows > 0 && readable === 0) throw new VenueSchemaError(SOURCE, `/v5/market/instruments-info ${baseCoin.toUpperCase()}`, firstIssue.length > 0 ? firstIssue : ["no row is an option of the form BASE-DMMMYY-STRIKE-C|P-USDT"]);
    return out;
  }

  /** Every option ticker of one coin as quotes; rows whose instrument is unknown (not trading, or listed since) are skipped. */
  async getTickers(baseCoin: string, instrumentIds: ReadonlyMap<string, number>): Promise<Quote[]> {
    const body = await this.request("/v5/market/tickers", { category: "option", baseCoin: baseCoin.toUpperCase() }, RawOptionTickersResponse);
    const now = this.now();
    const out: Quote[] = [];
    for (const row of body.result.list) {
      const id = instrumentIds.get(row.symbol);
      const quote = id === undefined ? null : toBybitQuote(restOptionTick(row), id, body.time, now);
      if (quote) out.push(quote);
    }
    return out;
  }

  /** The USDT perpetual of one coin; null when the venue lists none that trades. */
  async getPerpetual(underlying: string): Promise<Instrument | null> {
    const body = await this.request("/v5/market/instruments-info", { category: "linear", symbol: bybitPerpetual(underlying.toUpperCase()) }, RawLinearInstrumentsResponse);
    for (const raw of body.result.list) {
      const perpetual = toBybitPerpetual(raw);
      if (perpetual) return perpetual;
    }
    return null;
  }

  /** The perpetual's ticker as a quote (its mark and the index); null when the venue sends neither. */
  async getPerpetualTicker(perpetual: Instrument): Promise<Quote | null> {
    const body = await this.request("/v5/market/tickers", { category: "linear", symbol: perpetual.symbol }, RawLinearTickersResponse);
    const row = body.result.list.find((r) => r.symbol === perpetual.symbol);
    return row ? linearToQuote(row, perpetual.id, body.time, this.now()) : null;
  }

  private async request<S extends z.ZodType>(path: string, query: Record<string, string>, schema: S): Promise<z.infer<S>> {
    const { url, json } = await this.http.getJson(path, query);
    const envelope = RawEnvelope.safeParse(json);
    if (!envelope.success) throw new VenueSchemaError(SOURCE, url, formatIssues(envelope.error));
    if (envelope.data.retCode !== 0) throw new VenueApiError(SOURCE, url, String(envelope.data.retCode), envelope.data.retMsg ?? "");
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new VenueSchemaError(SOURCE, url, formatIssues(parsed.error));
    return parsed.data;
  }
}
