/**
 * The venue port (ADR-060 decision 2, ADR-063). Everything the apps need from a market comes through a
 * `VenueAdapter` found in the registry, not through Delta-specific imports: the contract specs, the symbol
 * codec, the settlement calendar, the fee defaults, the capability flags, the schema bridge and the client
 * factories. Step 1 wraps today's Delta India code without changing a single value; a second venue
 * (Deribit, data-only) implements the same port later. `VenueCore` is the browser-safe part (no client
 * factory, published as `@hapiecoin/venues/core`, ADR-064); `VenueAdapter` adds the server-side factories.
 */
import type {
  ChainRow as SchemaChainRow,
  ChainSnapshot as SchemaChainSnapshot,
  Instrument as SchemaInstrument,
  Quote as SchemaQuote,
  Underlying,
  Venue as VenueId,
} from "@hapiecoin/schema";
import { UNDERLYINGS } from "@hapiecoin/schema";
import type { ParsedOptionSymbol } from "../delta/normalize.js";
import type { DeltaTradingClient, DeltaTradingClientOptions } from "../delta/trading.js";
import type { FetchLike } from "../http.js";
import type { VenueMarketData, VenueMarketDataOptions } from "../market-data.js";
import type { AccountReaderOptions, VenueAccountReader } from "./account.js";
import type { OrderPortOptions, VenueOrderPort } from "./orders.js";
import type { CandleResolution } from "../delta/rest.js";
import type { Candle, ChainRow, ChainSnapshot, Instrument, Quote } from "../types.js";

export type { VenueId };

export type ExerciseStyle = "european" | "american";
export type OptionKind = "call" | "put";

/** How one underlying trades on a venue. Decimal strings, as everywhere in the schema. */
export interface MarketSpec {
  underlying: Underlying;
  /** Currency the contracts are quoted in ("USD"). */
  quoteCcy: string;
  /** Currency profits settle in ("USD"). */
  settleCcy: string;
  /** Underlying units per contract ("0.001" BTC). */
  multiplier: string;
  /** Default underlying units per lot before a user changes it in settings (one contract today). */
  lotSize: string;
  /** Minimum price increment ("0.1"). */
  tickSize: string;
  exerciseStyle: ExerciseStyle;
  /** Hour (UTC) options settle on their expiry date. */
  settlementHourUtc: number;
  /** Timezone the venue's expiry calendar is written in. */
  timezone: "UTC";
  /** True when the contract is denominated in the underlying (BTC-settled inverse contracts). */
  isInverse: boolean;
  /** Symbol of the perpetual future on the same underlying ("BTCUSD"). */
  perpetualSymbol: string;
}

export interface SymbolCodec {
  isOption: (symbol: string) => boolean;
  /** Throws `InvalidSymbolError` for anything that is not an option symbol of this venue. */
  parseOption: (symbol: string) => ParsedOptionSymbol;
  /** "call", "BTC", "79400", "2026-09-07" -> "C-BTC-79400-070926". */
  formatOption: (kind: OptionKind, underlying: string, strike: string, expiryDate: string) => string;
  /** "BTC" -> "BTCUSD". */
  perpetual: (underlying: string) => string;
  /** "BTCUSD" -> "BTC"; null for anything that is not a perpetual symbol. */
  parsePerpetual: (symbol: string) => string | null;
}

export interface VenueCalendar {
  /** Settlement hour (UTC) for an underlying; the venue default for an unknown one. */
  settlementHourUtc: (underlying: string) => number;
  /** Settlement instant for a venue expiry code: "250926", "BTC" -> "2026-09-25T12:00:00.000Z". */
  expirySettlementIso: (expiryCode: string, underlying: string) => string;
}

/** Percentages as decimal strings, the shape of the `brokers` table. */
export interface FeeDefaults {
  /** Fee per side as a percentage of the notional. */
  feePct: string;
  /** Tax on the fee, as a percentage of it. */
  gstPct: string;
  /** Option fees are capped at this percentage of the premium. */
  feeCapPct: string;
  /** What the fee percentage applies to. */
  basis: "spot-notional";
}

/**
 * The venue's published fee rule as fractions (ADR-099): what a fill and an in-the-money settlement cost. The single
 * source the backtest charges from; the broker profile (`FeeDefaults`) still drives the paper and live previews.
 */
export interface VenueFeeRule {
  /** Option fee per fill as a fraction of the spot notional. */
  optionPct: number;
  /** Cap on an option fill's fee as a fraction of the premium. */
  optionCapOfPremium: number;
  /** Futures and perpetual taker fee per fill as a fraction of the notional. */
  futurePct: number;
  /** Tax on every fee as a fraction of the fee. */
  gstPct: number;
  /** Whether an option that settles in the money pays the taker fee again at settlement. */
  settlementFee: boolean;
  /** The rate an in-the-money option pays at settlement when the venue's delivery fee is a rate of its own (HC-TR-342); absent, the option rate stands. */
  settlementPct?: number | undefined;
}

export interface VenueCapabilities {
  options: boolean;
  perpetuals: boolean;
  /** The adapter has a `trading` factory and the venue accepts orders from us. */
  liveTrading: boolean;
  /** Tickers carry greeks and mark IV, so the client need not compute them. */
  greeksFromVenue: boolean;
  /** Open interest is present on the compact ticker channel (Delta omits it, GAPS #9). */
  oiInCompactTicker: boolean;
  /** Where spot comes from when the venue has no usable spot tick. */
  spotFallback: "binance" | null;
  /**
   * ADR-179 (HC-SH-154): a trader's key can be connected to READ the account (balance, positions) although no order
   * can be placed on the venue from HapieCoin. True only on a venue with an `account` factory and no `trading` one.
   * Absent on a venue that trades (its keys are trading keys) and on one that takes no key at all.
   */
  readOnlyAccount?: boolean;
  /**
   * ADR-181 (HC-TR-368): single orders of the smallest size can be sent to this venue through its order port, by an
   * admin, where the server's `PREVIEW_ORDER_VENUES` names it. It is NOT live trading: `liveTrading` stays false, no
   * strategy goes live here and every route of the live order path refuses the venue. True only on a venue that has
   * an `orders` factory; absent everywhere else.
   */
  previewOrders?: boolean;
}

/** Venue records -> `@hapiecoin/schema` records (throws `SchemaAdapterError` for what the schema cannot hold). */
export interface SchemaBridge {
  isSupported: (inst: Instrument) => boolean;
  instrumentId: (symbol: string) => string;
  instrument: (inst: Instrument) => SchemaInstrument;
  quote: (q: Quote, fallbackSpot?: string | null) => SchemaQuote;
  chainRows: (rows: readonly ChainRow[], fallbackSpot?: string | null) => SchemaChainRow[];
  chainSnapshot: (chain: ChainSnapshot, fallbackSpot?: string | null) => SchemaChainSnapshot;
}

/** What a venue is, without any client: safe to import in the browser. */
export interface VenueCore {
  readonly id: VenueId;
  readonly label: string;
  /** The name a chip or a one-line message uses ("Delta India"); the label when absent. */
  readonly shortLabel?: string;
  /**
   * True for a venue still being built (ADR-169, HC-SH-149): it is offered only where it is named (`isOffered`), and
   * hidden and refused everywhere else. Absent on a venue every user already has.
   */
  readonly preview?: boolean;
  /**
   * Where the venue's market data is read from when that is not the venue itself (ADR-170: CoinSwitch's option book
   * is read from "Bybit's public market data"). Shown wherever the venue is named, so no price is passed off as
   * coming from somewhere it does not. Absent when the venue is its own source.
   */
  readonly dataSource?: string;
  readonly underlyings: readonly Underlying[];
  readonly markets: Readonly<Partial<Record<Underlying, MarketSpec>>>;
  readonly symbols: SymbolCodec;
  readonly calendar: VenueCalendar;
  readonly fees: FeeDefaults;
  /** The published fee rule (ADR-099); null when the venue has not been read (Deribit, data-only). */
  readonly feeRule: VenueFeeRule | null;
  /**
   * What is not confirmed about the fee rule above, in one sentence (HC-TR-342). Present only on a venue whose rule is
   * provisional: the cards and the trade dialog of that venue show it, so an estimate built on unconfirmed terms is
   * not read there as the venue's own charge. Absent on a venue whose rule was read from its published schedule.
   */
  readonly feeNote?: string;
  readonly capabilities: VenueCapabilities;
  readonly schema: SchemaBridge;
}

/** Options of a venue's public REST client. */
export interface VenueRestOptions {
  baseUrl: string;
  fetch?: FetchLike | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  maxAttempts?: number | undefined;
  backoffBaseMs?: number | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
}

/** The public REST surface the API reads (ADR-067): live options and their quotes per underlying (the perpetual's too when asked and listed). */
export interface VenueRest {
  products: () => Promise<Instrument[]>;
  tickers: (underlying: string, opts?: { perpetuals?: boolean }) => Promise<Quote[]>;
  /**
   * The venue's own delivery (settlement) price of the options of `underlying` that expire on `expiryDate`
   * ("YYYY-MM-DD"), as a decimal string (HC-TR-343); null while the venue has not published it, or no longer lists it.
   * Absent on a venue that publishes none here: its paper legs settle at the index recorded nearest the expiry.
   */
  deliveryPrice?: (underlying: string, expiryDate: string) => Promise<string | null>;
  /** Public candle history by venue symbol (ADR-098: the chain history backfill); absent on a venue without one. Unix seconds. */
  candles?: (params: { symbol: string; resolution: CandleResolution; start: number; end: number }) => Promise<Candle[]>;
}

/** A venue with its client factories (server-side: the trading client signs with node:crypto). */
export interface VenueAdapter extends VenueCore {
  /** Public REST: live option instruments and quotes. */
  readonly rest: (options: VenueRestOptions) => VenueRest;
  /** Instruments over REST, quotes over the socket, chains on demand (one session per venue in the gateway). */
  readonly marketData: (options: VenueMarketDataOptions) => VenueMarketData;
  /** Signed private client; absent on a data-only venue. */
  readonly trading?: (options: DeltaTradingClientOptions) => DeltaTradingClient;
  /** ADR-179: the read-only account reader (a key check, balance, positions); absent on a venue whose account is not read this way. It can place no order. */
  readonly account?: (options: AccountReaderOptions) => VenueAccountReader;
  /** ADR-181: the venue's order port (place, find, cancel), the one module that may send the venue an order; absent on a venue HapieCoin sends none to this way. */
  readonly orders?: (options: OrderPortOptions) => VenueOrderPort;
}

export class UnknownVenueError extends Error {
  readonly venue: string;
  constructor(venue: string) {
    super(`Unknown venue ${JSON.stringify(venue)}`);
    this.name = "UnknownVenueError";
    this.venue = venue;
  }
}

export class VenueCapabilityError extends Error {
  readonly venue: string;
  readonly capability: string;
  constructor(venue: string, capability: string) {
    super(`Venue ${venue} has no ${capability}`);
    this.name = "VenueCapabilityError";
    this.venue = venue;
    this.capability = capability;
  }
}

/** The spec of one underlying on a venue; throws when the venue does not list it. */
export function marketOf(adapter: VenueCore, underlying: string): MarketSpec {
  const spec = ownMarket(adapter.markets, underlying);
  if (spec === undefined) throw new VenueCapabilityError(adapter.id, `market ${underlying}`);
  return spec;
}

/** The venue's spec for `underlying` when it lists one (own keys only, so "constructor" is not a market). */
export function ownMarket(markets: VenueCore["markets"], underlying: string): MarketSpec | undefined {
  return Object.hasOwn(markets, underlying) ? (markets as Readonly<Record<string, MarketSpec>>)[underlying] : undefined;
}

/** The venue's trading client; throws on a data-only venue. */
export function tradingClientOf(adapter: VenueAdapter, options: DeltaTradingClientOptions): DeltaTradingClient {
  if (adapter.trading === undefined) throw new VenueCapabilityError(adapter.id, "trading client");
  return adapter.trading(options);
}

/** The venue's read-only account reader (ADR-179); throws on a venue that has none. */
export function accountReaderOf(adapter: VenueAdapter, options: AccountReaderOptions): VenueAccountReader {
  if (adapter.account === undefined) throw new VenueCapabilityError(adapter.id, "account reader");
  return adapter.account(options);
}

/** The venue's order port (ADR-181); throws on a venue that has none. */
export function orderPortOf(adapter: VenueAdapter, options: OrderPortOptions): VenueOrderPort {
  if (adapter.orders === undefined) throw new VenueCapabilityError(adapter.id, "order port");
  return adapter.orders(options);
}

/** The name a chip or a one-line message uses for a venue: its short label, else its label. */
export function shortLabelOf(venue: Pick<VenueCore, "label" | "shortLabel">): string {
  return venue.shortLabel ?? venue.label;
}

/** A comma-separated list of venue ids from an environment value: trimmed, empties dropped, absent means none. */
export function parseVenueList(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * ADR-169 (HC-SH-149): a venue every user has is always offered; a preview venue only where `enabled` names it. The
 * caller says what "named" means for it: the API passes API_VENUES, the web client its own public list.
 */
export function isOffered(venue: Pick<VenueCore, "id" | "preview">, enabled: readonly string[]): boolean {
  return venue.preview !== true || enabled.includes(venue.id);
}

/** The venues of `venues` that are offered under `enabled`, in their order. */
export function offeredVenues<T extends Pick<VenueCore, "id" | "preview">>(venues: readonly T[], enabled: readonly string[]): T[] {
  return venues.filter((v) => isOffered(v, enabled));
}

/** Default lot size per schema underlying: the venue's lot where it lists the market, "1" elsewhere (the value the routes fell back to before the port). */
export function defaultLotSizes(adapter: VenueCore): Record<Underlying, string> {
  const out = {} as Record<Underlying, string>;
  for (const u of UNDERLYINGS) out[u] = adapter.markets[u]?.lotSize ?? "1";
  return out;
}
