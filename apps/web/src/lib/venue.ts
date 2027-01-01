/**
 * The venue the client works against (ADR-064, ADR-069). The workspace store owns the choice (`UiState.venue`) and
 * binds it here at load, so the symbol codec, the settlement hour, the calendar and every create body follow the
 * header's venue chip. The store depends on this module (through the legs helpers), never the reverse.
 */
import { type TradingCalendar, calendarFor } from "@hapiecoin/pricing";
import { type Underlying, VENUES } from "@hapiecoin/schema";
import { DEFAULT_VENUE, type ExerciseStyle, type VenueCore, type VenueId, defaultLotSizes, getVenueCore, isOffered, listVenueCores, offeredVenues, ownMarket, parseVenueList } from "@hapiecoin/venues/core";
import { publicEnv } from "./env";

let readVenue: () => VenueId = () => DEFAULT_VENUE;

/** The store registers its `venue` reader once at load; tests may bind their own. */
export function bindVenueSource(read: () => VenueId): void {
  readVenue = read;
}

/** The selected venue id (the default until the store binds). */
export function currentVenueId(): VenueId {
  return readVenue();
}

export function currentVenue(): VenueCore {
  return getVenueCore(readVenue());
}

/** The pricing calendar of an underlying on `venue` (ADR-066): act/365 at the venue's settlement hour. */
export function venueCalendar(asset: string, venue: string = readVenue()): TradingCalendar {
  return calendarFor(getVenueCore(venue).calendar.settlementHourUtc(asset));
}

/** How the venue's options on `asset` exercise; European when the venue does not list the market. */
export function exerciseStyleOf(asset: string, venue: string = readVenue()): ExerciseStyle {
  return ownMarket(getVenueCore(venue).markets, asset)?.exerciseStyle ?? "european";
}

/** The model caption for an exercise style: the engine prices European options, so American is flagged as an estimate. */
export function exerciseLabel(style: ExerciseStyle): string {
  return style === "american" ? "American exercise (European-model estimate)" : "European exercise";
}

/**
 * Units per lot for `asset` on `venue`: the trader's own lot sizes (Settings, kept per asset for the default venue)
 * on the default venue, the venue's listed lot size elsewhere (ADR-069; 4c moves the setting itself per venue).
 * Undefined only while the settings of the default venue are still loading, as before.
 */
export function lotSizeFor(venue: string, asset: Underlying, settings: { lotSizes: Record<Underlying, string> } | undefined): string | undefined {
  return venue === DEFAULT_VENUE ? settings?.lotSizes[asset] : defaultLotSizes(getVenueCore(venue))[asset];
}

/** The venue's perpetual for `asset` ("BTCUSD" on Delta India, "BTC-PERPETUAL" on Deribit); null when the venue lists no such market (ADR-071). */
export function perpetualSymbolOf(asset: string, venue: string = readVenue()): string | null {
  return ownMarket(getVenueCore(venue).markets, asset)?.perpetualSymbol ?? null;
}

/**
 * `venue` when it lists `asset` and is offered here, else null: the spot subscription of a pair the venue does not trade
 * is skipped (Deribit has no XAUT), and so is every subscription of a preview venue this build does not name (ADR-170).
 */
export function listedVenue(venue: VenueId, asset: string): VenueId | null {
  return ownMarket(getVenueCore(venue).markets, asset) === undefined || !venueOffered(venue) ? null : venue;
}

/**
 * The venues the static per-venue hook tables enumerate (`usePaperBook`, `AlertEngine`: one `useSpot` / `useLegQuotes` per venue and
 * asset, hook counts must be static). `satisfies` pins the tuple: when `VENUES` grows this line stops compiling and those tables get their row.
 */
export const HOOK_VENUES = VENUES satisfies readonly ["delta_india", "deribit", "coinswitch"];

/** ADR-169 (HC-SH-149): the preview venues this build names (`NEXT_PUBLIC_PREVIEW_VENUES`); none unless it says so. */
export function previewVenuesEnabled(): string[] {
  return parseVenueList(publicEnv().NEXT_PUBLIC_PREVIEW_VENUES);
}

/** The venues the client offers, in registry order: every venue a user already has, a preview venue only when this build names it. */
export function offeredVenueCores(enabled: readonly string[] = previewVenuesEnabled(), cores: readonly VenueCore[] = listVenueCores()): VenueCore[] {
  return offeredVenues(cores, enabled);
}

/** True when `venue` is a venue the client knows and offers; an unknown id is not offered. */
export function venueOffered(venue: string, enabled: readonly string[] = previewVenuesEnabled(), cores: readonly VenueCore[] = listVenueCores()): boolean {
  return cores.some((c) => c.id === venue && isOffered(c, enabled));
}

/** True when the venue serves data only: chains, analysis and paper trading, no API keys, no live orders (ADR-067). */
export function dataOnly(venue: string): boolean {
  return !getVenueCore(venue).capabilities.liveTrading;
}

/**
 * ADR-179 (HC-SH-156): true when a trader's key can be connected to READ the account on this venue although no order
 * is placed there from HapieCoin. Whether THIS user may connect one here is the server's answer (`linkable`), never this.
 */
export function readOnlyAccount(venue: string): boolean {
  return getVenueCore(venue).capabilities.readOnlyAccount === true;
}

/**
 * What a venue is, in one line, for its chip's tooltip (ADR-170): its name, what it cannot do, and where its prices
 * come from and in what currency when that is not the venue itself and not USD. "Delta Exchange India",
 * "Deribit (data-only)", "CoinSwitch (preview, data-only) · prices from Bybit's public market data, in USDT".
 */
export function venueTitle(venue: string): string {
  const core = getVenueCore(venue);
  const tags = [...(core.preview === true ? ["preview"] : []), ...(dataOnly(venue) ? ["data-only"] : [])];
  const quoted = [...new Set(Object.values(core.markets).map((m) => m.quoteCcy))].filter((c) => c !== "USD");
  const source = [...(core.dataSource === undefined ? [] : [`prices from ${core.dataSource}`]), ...(quoted.length > 0 ? [`in ${quoted.join(" and ")}`] : [])];
  return `${core.label}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}${source.length > 0 ? ` · ${source.join(", ")}` : ""}`;
}

/**
 * The currency a venue's prices and P&L are in when that is not US dollars (HC-SH-152): "USDT" on a venue that quotes
 * and settles in the stablecoin, null on a venue quoted in US dollars (nothing needs saying there).
 */
export function quoteCcyOf(venue: string): string | null {
  const quoted = [...new Set(Object.values(getVenueCore(venue).markets).map((m) => m.quoteCcy))].filter((c) => c !== "USD");
  return quoted.length > 0 ? quoted.join(" / ") : null;
}

/** What is not confirmed about a venue's fee rule (HC-TR-342); null on a venue whose rule was read from its published schedule, or that has none. */
export function feeNoteOf(venue: string): string | null {
  return getVenueCore(venue).feeNote ?? null;
}

/** The sentence shown when a venue was switched to: what it is for, and where its prices come from when that is not the venue. */
export function venueSwitchedNote(venue: string): string {
  const core = getVenueCore(venue);
  return `Venue switched.${dataOnly(venue) ? " Data-only: chains, analysis and paper trading." : ""}${core.dataSource === undefined ? "" : ` Prices from ${core.dataSource}.`}`;
}

/** The sentence shown when a screen asks for a venue that is not offered here (HC-SH-151): the API says the same at create. */
export function notOfferedNote(venue: string): string {
  return `${getVenueCore(venue).label} is not available on HapieCoin yet`;
}

/**
 * The plain sentence the UI shows wherever a live path is refused on a venue with no live trading (mirrors the API's
 * 409). `mayLink` is the server's answer that THIS user may connect a key that reads the account there (ADR-179):
 * only then does the sentence speak of a key, because nobody is told about a key they cannot connect. Without it the
 * sentence is the one it always was, for every venue. `mayOrder` is the server's answer that this user could place
 * single orders through such a key (ADR-182).
 */
export function dataOnlyNote(venue: string, mayLink = false, mayOrder = false): string {
  const label = getVenueCore(venue).label;
  // ADR-182: where this user could place single orders through such a key, the sentence does not say a key only reads
  if (mayLink && mayOrder && readOnlyAccount(venue)) return `${label} on HapieCoin is for chains, analysis and paper trading. Strategies are not traded live there; a connected key reads the account, and places single orders only where you agreed to that on the Live tab.`;
  if (mayLink && readOnlyAccount(venue)) return `${label} on HapieCoin is for chains, analysis and paper trading. Live orders are not available; a connected key only reads the account.`;
  return `${label} is data-only on HapieCoin: chains, analysis and paper trading. API keys and live orders are not available.`;
}
