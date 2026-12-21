/**
 * The Bybit public session (ADR-170): the options of each coin over REST (one call per coin for the list, one for
 * every ticker), quotes kept fresh from `tickers.<symbol>` on the option stream, chains on demand. The perpetual of
 * a coin lives on the linear stream, a second connection that is opened only while a perpetual is subscribed: the
 * gateway asks for it when a client wants the venue's spot with no chain open (ADR-071), and its ticker carries the
 * index. Every option quote carries the index too, so an open chain needs no perpetual.
 */
import { Emitter } from "../emitter.js";
import type { MarketDataEvents, MarketDataStatus, VenueMarketData, VenueMarketDataOptions } from "../market-data.js";
import type { ChainSnapshot, Expiry, Instrument, Quote } from "../types.js";
import { buildChain, listExpiries } from "../delta/chain.js";
import { resolveExpiryCode } from "../delta/normalize.js";
import { linearToQuote, parseBybitPerpetual, toBybitQuote, wsOptionTick } from "./normalize.js";
import { RawLinearTicker, RawWsOptionTicker } from "./raw.js";
import { BybitRestClient } from "./rest.js";
import { BybitWsClient } from "./ws.js";

export interface BybitMarketDataOptions extends VenueMarketDataOptions {
  /** Coins whose options are loaded (default BTC, ETH and XAUT). */
  underlyings?: readonly string[] | undefined;
}

const DEFAULT_UNDERLYINGS: readonly string[] = ["BTC", "ETH", "XAUT"];

/** "wss://stream.bybit.com/v5/public/option" -> "…/public/linear", for a caller that names the option stream only. */
export function linearStreamOf(optionWsUrl: string): string {
  return optionWsUrl.replace(/\/option\/?$/, "/linear");
}

export class BybitMarketData extends Emitter<MarketDataEvents> implements VenueMarketData {
  readonly rest: BybitRestClient;
  /** The option stream. */
  readonly ws: BybitWsClient;
  /** The linear stream: the perpetuals. Connected only while one is subscribed. */
  readonly linear: BybitWsClient;
  private readonly now: () => number;
  private readonly underlyings: readonly string[];
  private instrumentList: Instrument[] = [];
  private readonly bySymbol = new Map<string, Instrument>();
  private readonly quotes = new Map<number, Quote>();
  /** The last known fields of each perpetual's ticker: a `delta` push carries only what changed. */
  private readonly linearState = new Map<string, RawLinearTicker>();
  private started = false;

  constructor(options: BybitMarketDataOptions) {
    super();
    this.now = options.now ?? Date.now;
    this.underlyings = options.underlyings ?? DEFAULT_UNDERLYINGS;
    this.rest = new BybitRestClient({ baseUrl: options.restUrl, fetch: options.fetch, sleep: options.sleep, now: this.now });
    const socket = {
      ...(options.WebSocket ? { WebSocket: options.WebSocket } : {}),
      ...(options.backoff ? { backoff: options.backoff } : {}),
      ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
    };
    this.ws = new BybitWsClient({ url: options.wsUrl, ...socket });
    this.linear = new BybitWsClient({ url: options.linearWsUrl ?? linearStreamOf(options.wsUrl), ...socket });
    this.ws.on("ticker", (frame) => this.onOptionTicker(frame.data, frame.ts));
    this.linear.on("ticker", (frame) => this.onLinearTicker(frame.symbol, frame.type, frame.data, frame.ts));
    for (const stream of [this.ws, this.linear]) {
      stream.on("error", (error) => this.emit("error", error));
      for (const event of ["open", "close", "reconnect"] as const) stream.on(event, () => this.emit("status", this.status()));
    }
  }

  async load(): Promise<{ instruments: number; quotes: number }> {
    const instruments: Instrument[] = [];
    for (const coin of this.underlyings) instruments.push(...(await this.rest.getInstruments(coin)));
    this.instrumentList = instruments;
    const knownPerpetuals = [...this.bySymbol.values()].filter((i) => i.kind === "perpetual");
    this.bySymbol.clear();
    const ids = new Map<string, number>();
    for (const instrument of instruments) {
      this.bySymbol.set(instrument.symbol, instrument);
      ids.set(instrument.symbol, instrument.id);
    }
    // the perpetuals of the previous load stay known while they are read again, so a subscribed one keeps ticking
    // through the refresh, and through a failed one
    for (const perpetual of knownPerpetuals) this.bySymbol.set(perpetual.symbol, perpetual);
    // the perpetual is known by symbol only (not part of a chain). Optional: a failed listing keeps the option chain
    // and the spot the option quotes carry; the error is reported, not thrown
    for (const coin of this.underlyings) {
      try {
        const perpetual = await this.rest.getPerpetual(coin);
        for (const known of knownPerpetuals) if (known.underlying === coin) this.bySymbol.delete(known.symbol); // the venue's answer replaces what was known
        if (perpetual) this.bySymbol.set(perpetual.symbol, perpetual);
      } catch (error) {
        this.emit("error", error instanceof Error ? error : new Error(String(error)));
      }
    }
    // an option that has left the list (it expired, or stopped trading) leaves the stream too: the connection holds at
    // most 2,000 topics, and a chain still watched at its expiry would otherwise keep its topics for good
    this.ws.unsubscribe(this.ws.symbols.filter((symbol) => !this.bySymbol.has(symbol)));
    let seeded = 0;
    for (const coin of this.underlyings) {
      const quotes = await this.rest.getTickers(coin, ids);
      for (const quote of quotes) this.accept(quote);
      seeded += quotes.length;
    }
    return { instruments: instruments.length, quotes: seeded };
  }

  start(): void {
    this.started = true;
    this.ws.connect();
    if (this.linear.symbols.length > 0) this.linear.connect();
  }

  stop(): void {
    this.started = false;
    this.ws.close();
    this.linear.close();
    this.emit("status", this.status());
  }

  watch(underlying: string, expiry: string): string[] {
    const symbols = this.symbolsFor(underlying, expiry);
    this.ws.subscribe(symbols);
    return symbols;
  }

  unwatch(underlying: string, expiry: string): string[] {
    const symbols = this.symbolsFor(underlying, expiry);
    this.ws.unsubscribe(symbols);
    return symbols;
  }

  subscribeSymbols(symbols: readonly string[]): void {
    const perpetuals = symbols.filter(isPerpetual);
    this.ws.subscribe(symbols.filter((s) => !isPerpetual(s)));
    if (perpetuals.length === 0) return;
    this.linear.subscribe(perpetuals);
    if (this.started) this.linear.connect(); // a no-op while it is connecting or open
  }

  unsubscribeSymbols(symbols: readonly string[]): void {
    this.ws.unsubscribe(symbols.filter((s) => !isPerpetual(s)));
    for (const symbol of this.linear.unsubscribe(symbols.filter(isPerpetual))) this.linearState.delete(symbol);
    // no perpetual left: the second connection is not held open for nothing
    if (this.linear.symbols.length === 0) this.linear.close();
  }

  chain(underlying: string, expiry: string): ChainSnapshot {
    return buildChain({ instruments: this.instrumentList, quotes: this.quotes, underlying, expiry, nowMs: this.now() });
  }

  expiries(underlying: string): Expiry[] {
    return listExpiries(this.instrumentList, underlying, this.now());
  }

  instruments(): readonly Instrument[] {
    return this.instrumentList;
  }

  instrument(symbol: string): Instrument | undefined {
    return this.bySymbol.get(symbol);
  }

  quote(symbol: string): Quote | undefined {
    const instrument = this.bySymbol.get(symbol);
    return instrument ? this.quotes.get(instrument.id) : undefined;
  }

  status(): MarketDataStatus {
    return { instruments: this.instrumentList.length, quotes: this.quotes.size, socket: this.ws.state, subscribed: this.ws.symbols.length + this.linear.symbols.length };
  }

  private symbolsFor(underlying: string, expiry: string): string[] {
    const code = resolveExpiryCode(expiry);
    return this.instrumentList.filter((i) => i.underlying === underlying && i.expiryCode === code && (i.kind === "call" || i.kind === "put")).map((i) => i.symbol);
  }

  private onOptionTicker(data: unknown, ts: number | null): void {
    const raw = RawWsOptionTicker.safeParse(data);
    if (!raw.success) return; // a push without a symbol or a mark is not a quote
    const instrument = this.bySymbol.get(raw.data.symbol);
    const quote = instrument ? toBybitQuote(wsOptionTick(raw.data), instrument.id, ts ?? this.now(), this.now()) : null;
    if (quote) this.accept(quote);
  }

  private onLinearTicker(symbol: string, type: "snapshot" | "delta", data: unknown, ts: number | null): void {
    const raw = RawLinearTicker.safeParse(data);
    if (!raw.success || raw.data.symbol !== symbol || !this.linear.symbols.includes(symbol)) return;
    // a snapshot replaces what is known; a delta changes the fields it carries and leaves the rest. The state is kept
    // even while the instrument is not known yet, or later deltas would build on a ticker without its snapshot
    const merged: RawLinearTicker = type === "snapshot" ? raw.data : { ...this.linearState.get(symbol), ...defined(raw.data) };
    this.linearState.set(symbol, merged);
    const instrument = this.bySymbol.get(symbol);
    const quote = instrument ? linearToQuote(merged, instrument.id, ts ?? this.now(), this.now()) : null;
    if (quote) this.accept(quote);
  }

  private accept(quote: Quote): void {
    const current = this.quotes.get(quote.instrumentId);
    if (current && current.venueTs > quote.venueTs) return;
    this.quotes.set(quote.instrumentId, quote);
    this.emit("ticker", quote);
  }
}

function isPerpetual(symbol: string): boolean {
  return parseBybitPerpetual(symbol) !== null;
}

/** The fields a push actually carries: Zod leaves an absent optional field out, and a merge must not write `undefined` over a known value. */
function defined(ticker: RawLinearTicker): RawLinearTicker {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(ticker)) if (value !== undefined) out[key] = value;
  return out as RawLinearTicker;
}

export function createBybitMarketData(options: BybitMarketDataOptions): BybitMarketData {
  return new BybitMarketData(options);
}
