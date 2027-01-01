/**
 * The API's venue clients (ADR-070): a trading client for the default venue and for every other adapter that trades
 * and is named in LIVE_TRADING_VENUES (ADR-175; the broker's venue picks it), a read-only account reader for a venue
 * ACCOUNT_READ_VENUES names (ADR-179), a
 * public REST client, a snapshotter source, a live spot and a rules tick for every venue in API_VENUES. main.ts wires
 * them into `deps` and the background jobs; the test harness gives tests a fake per trading venue.
 */
import type { Underlying, Venue } from "@hapiecoin/schema";
import { DEFAULT_VENUE, type DeltaTradingClient, type FetchLike, type VenueAccountReader, VenueCapabilityError, type VenueAdapter, type VenueCore, type VenueOrderPort, type VenueRest, accountReaderOf, getVenue, isOffered, listVenues, orderPortOf, tradingClientOf } from "@hapiecoin/venues";
import type { Config } from "./config.js";
import type { MarketSource } from "./iv-snapshot.js";
import type { RulesTick } from "./rules-engine.js";
import { errors } from "./security/errors.js";

import type { MarginInputsSource, MarginParams } from "./margin.js";

export interface VenueClients {
  /** The venues whose public market data this API reads (API_VENUES). */
  venues: readonly Venue[];
  /** The trading client of a venue that trades; a data-only or unknown venue throws VenueCapabilityError (the routes refuse earlier with a 409), and so does a trading venue LIVE_TRADING_VENUES does not name (ADR-175; no route refuses that one first, GAPS #202 b). */
  tradingFor(venue: string): DeltaTradingClient;
  /** ADR-179: the read-only account reader of a venue ACCOUNT_READ_VENUES names; null for every other venue, so no key can be connected there and none is ever used. */
  accountReaderFor(venue: string): VenueAccountReader | null;
  /** ADR-181: the order port of a venue PREVIEW_ORDER_VENUES names; null for every other venue, so no order can be built for it. It is not a trading client: `tradingFor` still throws for such a venue. */
  orderPortFor(venue: string): VenueOrderPort | null;
  /** The public REST client of an enabled venue; null for a venue this API does not read. */
  restFor(venue: string): VenueRest | null;
  /** One snapshotter source per enabled venue, through that venue's schema bridge (venue-stamped rows, ADR-065). */
  sources: readonly MarketSource[];
  /** The spot of `asset` on `venue` from the public tickers; null without a source or a spot. */
  liveSpot(asset: Underlying, venue: string): Promise<number | null>;
  /** The rules tick for `asset` on `venue`: marks keyed by venue symbol plus the spot; null for a venue this API does not read. */
  tick(asset: Underlying, venue: string): Promise<RulesTick | null>;
  /** HC-TR-257: the margin parameters the venue lists for `asset`'s live contracts, with its spot; null for a venue this API does not read. */
  marginInputs: MarginInputsSource;
}

/**
 * ADR-169 (HC-SH-149): why a venue cannot be used on this API; null when it can. A venue every user has is never
 * refused here. A preview venue (one still being built) is served only when API_VENUES names it, because only then are
 * its settlement spot, rule ticks and IV history read: a strategy on it anywhere else could not be valued or settled.
 */
export function notOfferedReason(venue: Pick<VenueCore, "id" | "label" | "preview">, apiVenues: readonly string[]): string | null {
  return isOffered(venue, apiVenues) ? null : `${venue.label} is not available on HapieCoin yet`;
}

/**
 * ADR-170 (HC-SH-150): the venues the engines that act for a trader or speak to one run on, which is every venue of
 * API_VENUES that is not a preview. Autopilot never enters a trade on a venue still being built, and no playbook
 * record or proposal (a Telegram line to a trader) is made for one. The jobs that only read a venue's market data
 * (IV snapshots, settlement spot, rule ticks, chain history) keep the whole list.
 */
export function establishedVenues(apiVenues: readonly Venue[]): Venue[] {
  return apiVenues.filter((venue) => getVenue(venue).preview !== true);
}

/** Refuses (400) a strategy, an exchange or an alert on a venue this API does not offer. */
export function requireOffered(venue: Pick<VenueCore, "id" | "label" | "preview">, apiVenues: readonly string[]): void {
  const why = notOfferedReason(venue, apiVenues);
  if (why !== null) throw errors.badRequest(why);
}

/** The product list is read at most this often for margin parameters: an Autopilot pass enters dozens of trades at once. */
const MARGIN_PRODUCTS_TTL_MS = 60_000;

export interface VenueClientOptions {
  /** Injected transport for tests. */
  fetch?: FetchLike | undefined;
  /** The venue adapters to build from: the registry by default; a test passes a second trading venue, which the registry does not hold yet. */
  adapters?: readonly VenueAdapter[] | undefined;
}

export function createVenueClients(config: Pick<Config, "apiVenues" | "venueRestUrls" | "deltaTradingRestUrl" | "nodeEnv" | "liveTradingVenues" | "accountReadVenues" | "accountReadUrls" | "previewOrderVenues">, opts: VenueClientOptions = {}): VenueClients {
  const trading = new Map<string, DeltaTradingClient>();
  for (const adapter of opts.adapters ?? listVenues()) {
    if (adapter.trading === undefined) continue; // data-only (ADR-067): no client, so no order can ever be built for it
    // ADR-175 (HC-TR-352): a trading venue other than the default is live only when LIVE_TRADING_VENUES names it; not
    // named, it gets no client either. The default venue is not governed by the list
    if (adapter.id !== DEFAULT_VENUE && !config.liveTradingVenues.includes(adapter.id)) continue;
    // the default venue keeps its private (testnet-capable) base URL; another trading venue signs against its REST base
    const baseUrl = adapter.id === DEFAULT_VENUE ? config.deltaTradingRestUrl : config.venueRestUrls[adapter.id];
    trading.set(adapter.id, tradingClientOf(adapter, { baseUrl, nodeEnv: config.nodeEnv, ...(opts.fetch ? { fetch: opts.fetch } : {}) }));
  }
  // the list is checked against what a venue says it can do, this loop against its factory: a venue that was named and
  // got no client stops the server here and is never left looking switched on
  for (const id of config.liveTradingVenues) if (!trading.has(id)) throw new VenueCapabilityError(id, "trading client");
  // ADR-179 (HC-TR-361): a read-only account reader only for a venue ACCOUNT_READ_VENUES names. The list is checked
  // against what a venue says it can do (config.ts); here a venue that was named and has no reader, or no address to
  // ask, stops the server and is never left looking switched on
  const readers = new Map<string, VenueAccountReader>();
  for (const id of config.accountReadVenues) {
    const adapter = (opts.adapters ?? listVenues()).find((a) => a.id === id);
    const baseUrl = config.accountReadUrls[id];
    if (adapter === undefined || baseUrl === undefined) throw new VenueCapabilityError(id, "account reader");
    readers.set(id, accountReaderOf(adapter, { baseUrl, nodeEnv: config.nodeEnv, ...(opts.fetch ? { fetch: opts.fetch } : {}) }));
  }
  // ADR-181 (HC-TR-368): an order port only for a venue PREVIEW_ORDER_VENUES names, sending to the address its account
  // is read from. As above, a venue that was named and has no port, or no address, stops the server
  const orderPorts = new Map<string, VenueOrderPort>();
  for (const id of config.previewOrderVenues) {
    const adapter = (opts.adapters ?? listVenues()).find((a) => a.id === id);
    const baseUrl = config.accountReadUrls[id];
    if (adapter === undefined || baseUrl === undefined) throw new VenueCapabilityError(id, "order port");
    orderPorts.set(id, orderPortOf(adapter, { baseUrl, nodeEnv: config.nodeEnv, ...(opts.fetch ? { fetch: opts.fetch } : {}) }));
  }
  const rest = new Map<string, { adapter: VenueAdapter; rest: VenueRest }>();
  for (const id of config.apiVenues) {
    const adapter = getVenue(id);
    rest.set(id, { adapter, rest: adapter.rest({ baseUrl: config.venueRestUrls[id], ...(opts.fetch ? { fetch: opts.fetch } : {}) }) });
  }
  const productsAt = new Map<string, { at: number; list: ReturnType<VenueRest["products"]> }>();
  const liveSpot = async (asset: Underlying, venue: string): Promise<number | null> => {
    const e = rest.get(venue);
    if (!e) return null;
    const q = (await e.rest.tickers(asset)).map((x) => e.adapter.schema.quote(x, "0")).find((x) => Number(x.spot) > 0);
    return q ? Number(q.spot) : null;
  };
  const sources: MarketSource[] = [...rest.entries()].map(([id, e]) => ({
    venue: id as Venue,
    // the venue shapes cross the schema adapter (GAPS #8); a ticker without a spot carries "0" and is skipped as a spot source
    products: async () => (await e.rest.products()).filter(e.adapter.schema.isSupported).map(e.adapter.schema.instrument),
    tickers: async (u) => (await e.rest.tickers(u)).map((q) => e.adapter.schema.quote(q, "0")),
  }));
  return {
    venues: config.apiVenues,
    tradingFor: (venue) => {
      const client = trading.get(venue);
      if (!client) throw new VenueCapabilityError(venue, "trading client");
      return client;
    },
    accountReaderFor: (venue) => readers.get(venue) ?? null,
    orderPortFor: (venue) => orderPorts.get(venue) ?? null,
    restFor: (venue) => rest.get(venue)?.rest ?? null,
    sources,
    liveSpot,
    marginInputs: async (asset, venue, spot) => {
      const e = rest.get(venue);
      // a data-only venue (ADR-067) is never traded here and its list carries no margin percent: nothing is requested
      if (!e || e.adapter.trading === undefined) return null;
      let hit = productsAt.get(venue);
      if (!hit || Date.now() - hit.at > MARGIN_PRODUCTS_TTL_MS) {
        hit = { at: Date.now(), list: e.rest.products() };
        productsAt.set(venue, hit);
        hit.list.catch(() => productsAt.delete(venue)); // a failed read is not kept for the minute
      }
      const params = new Map<string, MarginParams>();
      for (const i of await hit.list) if (i.underlying === asset && i.initialMarginPct !== undefined) params.set(i.symbol, { contractValue: i.contractValue, initialMarginPct: i.initialMarginPct, initialMarginScalingFactor: i.initialMarginScalingFactor, maxLeverageNotional: i.maxLeverageNotional });
      // a caller that holds the spot (Autopilot's snapshot) costs no ticker read
      return { spot: spot ?? (await liveSpot(asset, venue)), params };
    },
    tick: async (asset, venue) => {
      const e = rest.get(venue);
      if (!e) return null;
      // one request per underlying per tick, options and the perpetual together, keyed by venue symbol; spot from the first ticker that carries one
      const quotes = (await e.rest.tickers(asset, { perpetuals: true })).map((q) => e.adapter.schema.quote(q, "0"));
      const spot = quotes.map((q) => Number(q.spot)).find((x) => x > 0) ?? null;
      return { marks: new Map(quotes.map((sq) => [sq.instrumentId.slice(sq.instrumentId.indexOf(":") + 1), Number(sq.mark)])), spot };
    },
  };
}
