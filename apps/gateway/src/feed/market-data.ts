/**
 * The slice of a venue session the feed depends on, as an interface so tests inject a fake (ADR-067: every venue's
 * session implements it; `createMarketData` asks the port for the real one of a venue).
 */
import type { Venue as VenueId } from "@hapiecoin/schema";
import type {
  ChainSnapshot as VenueChainSnapshot,
  DeltaMarketDataEvents,
  Expiry,
  Instrument as VenueInstrument,
  Listener,
  MarketDataStatus,
  Quote as VenueQuote,
  VenueMarketDataOptions,
} from "@hapiecoin/venues";
import { DEFAULT_VENUE, UnknownVenueError, getVenue } from "@hapiecoin/venues";

export interface MarketDataLike {
  /** Load the instrument list and seed quotes over REST; safe to call again to refresh. */
  load(): Promise<{ instruments: number; quotes: number }>;
  start(): void;
  stop(): void;
  /** Subscribe every option of one underlying/expiry ("YYYY-MM-DD" accepted). */
  watch(underlying: string, expiry: string): string[];
  unwatch(underlying: string, expiry: string): string[];
  /** Raw venue symbols outside the option list (perpetuals for spot). */
  subscribeSymbols(symbols: readonly string[]): void;
  unsubscribeSymbols(symbols: readonly string[]): void;
  chain(underlying: string, expiry: string): VenueChainSnapshot;
  expiries(underlying: string): Expiry[];
  instrument(symbol: string): VenueInstrument | undefined;
  quote(symbol: string): VenueQuote | undefined;
  status(): MarketDataStatus;
  on<K extends keyof DeltaMarketDataEvents>(
    event: K,
    listener: Listener<DeltaMarketDataEvents[K]>,
  ): () => void;
}

export interface MarketDataConfig {
  DELTA_REST_URL: string;
  DELTA_WS_URL: string;
  DELTA_WS_CHANNEL: "v2/ticker" | "ticker";
  DERIBIT_REST_URL: string;
  DERIBIT_WS_URL: string;
  DERIBIT_WS_INTERVAL: "100ms" | "agg2";
  BYBIT_REST_URL: string;
  BYBIT_WS_URL: string;
  BYBIT_LINEAR_WS_URL: string;
}

export interface MarketDataEndpoints {
  restUrl: string;
  wsUrl: string;
  channel: string;
  /** A venue's second public stream, where it has one (ADR-170: Bybit's linear stream, the perpetual's index). */
  linearWsUrl?: string;
}

/**
 * One entry per venue (ADR-169, HC-SH-149). `Record<VenueId, ...>` stops compiling when the schema's venue list
 * grows, so a new venue gets its own endpoints here or the gateway does not build: it is never left to another's.
 */
const ENDPOINTS: Record<VenueId, (config: MarketDataConfig) => MarketDataEndpoints> = {
  delta_india: (config) => ({ restUrl: config.DELTA_REST_URL, wsUrl: config.DELTA_WS_URL, channel: config.DELTA_WS_CHANNEL }),
  deribit: (config) => ({ restUrl: config.DERIBIT_REST_URL, wsUrl: config.DERIBIT_WS_URL, channel: config.DERIBIT_WS_INTERVAL }),
  // ADR-170: CoinSwitch's option book is read from Bybit's public market data; the stream has no channel to choose
  coinswitch: (config) => ({ restUrl: config.BYBIT_REST_URL, wsUrl: config.BYBIT_WS_URL, channel: "", linearWsUrl: config.BYBIT_LINEAR_WS_URL }),
};

/** The endpoints a venue's session dials, from the gateway config; an id with no entry throws (it used to get Delta's). */
export function marketDataUrls(config: MarketDataConfig, venue: VenueId): MarketDataEndpoints {
  if (!Object.hasOwn(ENDPOINTS, venue)) throw new UnknownVenueError(venue);
  return ENDPOINTS[venue](config);
}

/** The real session of `venue`. `overrides` lets tests inject `fetch` and `WebSocket` fakes. */
export function createMarketData(
  config: MarketDataConfig,
  venue: VenueId = DEFAULT_VENUE,
  overrides: Pick<VenueMarketDataOptions, "fetch" | "WebSocket" | "now"> = {},
): MarketDataLike {
  return getVenue(venue).marketData({ ...marketDataUrls(config, venue), ...overrides });
}
