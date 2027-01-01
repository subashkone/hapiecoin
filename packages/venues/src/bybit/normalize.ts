/**
 * Pure Bybit V5 -> venue-neutral shapes (ADR-170). The records are stamped "coinswitch": CoinSwitch's option book is
 * Bybit's (the same symbols, marks within 0.002 % on 20 Dec 2026), and HapieCoin reads it from Bybit's PUBLIC market
 * data, so no CoinSwitch key is used for a price. Options are linear contracts of one coin, quoted and settled in
 * USDT, European, settling at 08:00 UTC. Prices arrive per underlying unit and need no conversion. Greeks come
 * through as the venue sends them (delta, gamma, vega per vol point, theta per day); it sends no rho. Names are
 * BASE-DMMMYY-STRIKE-C|P-USDT with the day written without a leading zero ("BTC-8JAN27-44000-C-USDT"); the internal
 * expiry code stays DDMMYY so the chain helpers work for every venue.
 */
import { canonDecimal } from "../decimal.js";
import { InvalidSymbolError } from "../errors.js";
import type { Greeks, Instrument, Quote } from "../types.js";
import { dateToExpiryCode } from "../delta/normalize.js";
import type { RawLinearInstrument, RawLinearTicker, RawOptionInstrument, RawOptionTicker, RawWsOptionTicker } from "./raw.js";

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;
const OPTION_NAME = /^([A-Z0-9]+)-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])-USDT$/;
const PERPETUAL_NAME = /^([A-Z0-9]+)USDT$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;
const VENUE = "coinswitch";

/** Options settle at 08:00 UTC on the expiry date. */
export const BYBIT_SETTLEMENT_HOUR_UTC = 8;
/** The instrument status that is listed and trading; "PreLaunch" and "Delivering" are left out of the chain. */
export const BYBIT_TRADING = "Trading";

export interface ParsedBybitOption {
  kind: "call" | "put";
  underlying: string;
  /** Canonical decimal string ("80000", "0.5"). */
  strike: string;
  /** "YYYY-MM-DD". */
  expiryDate: string;
  /** Internal "DDMMYY" code, shared with the chain helpers. */
  expiryCode: string;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** "BTC-8JAN27-44000-C-USDT" -> parts; throws InvalidSymbolError for anything else (including an impossible date). */
export function parseBybitOption(symbol: string): ParsedBybitOption {
  const m = OPTION_NAME.exec(symbol);
  if (!m) throw new InvalidSymbolError(symbol, "expected BASE-DMMMYY-STRIKE-C|P-USDT");
  const month = MONTHS.indexOf(m[3] as (typeof MONTHS)[number]);
  if (month < 0) throw new InvalidSymbolError(symbol, `unknown month ${m[3]}`);
  const day = Number(m[2]);
  const year = 2000 + Number(m[4]);
  const d = new Date(Date.UTC(year, month, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month || d.getUTCDate() !== day) throw new InvalidSymbolError(symbol, "not a calendar date");
  const expiryDate = `${year}-${pad2(month + 1)}-${pad2(day)}`;
  return {
    kind: m[6] === "C" ? "call" : "put",
    underlying: m[1] ?? "",
    strike: canonDecimal(m[5] ?? "0"),
    expiryDate,
    expiryCode: dateToExpiryCode(expiryDate),
  };
}

export function isBybitOption(symbol: string): boolean {
  return OPTION_NAME.test(symbol);
}

/** "BTC" -> "BTCUSDT", the USDT perpetual whose ticker carries the index. */
export function bybitPerpetual(underlying: string): string {
  return `${underlying}USDT`;
}

/** "BTCUSDT" -> "BTC"; null for anything that is not a USDT perpetual's name (an option name has dashes). */
export function parseBybitPerpetual(symbol: string): string | null {
  return PERPETUAL_NAME.exec(symbol)?.[1] ?? null;
}

/** "call", "BTC", "44000", "2027-01-08" -> "BTC-8JAN27-44000-C-USDT" (an integral strike prints without decimals; a bad date passes through). */
export function formatBybitOption(kind: "call" | "put", underlying: string, strike: string, expiryDate: string): string {
  const [y, mo, d] = expiryDate.split("-");
  const month = MONTHS[Number(mo) - 1];
  const label = d && month && y ? `${Number(d)}${month}${y.slice(2)}` : expiryDate;
  const k = Number(strike);
  const s = Number.isFinite(k) && Number.isInteger(k) ? String(k) : strike;
  return `${underlying}-${label}-${s}-${kind === "call" ? "C" : "P"}-USDT`;
}

/**
 * The finest price step of an instrument: the smallest band of `tickSizeStep` when the tick changes with the price
 * (BTC: 1 under 100, 5 above), else the listed tick. A price on a coarser band is still a multiple of this one.
 */
export function finestTick(filter: RawOptionInstrument["priceFilter"]): string {
  let best = filter.tickSize;
  for (const step of filter.tickSizeStep ?? []) if (Number(step.tickSize) > 0 && Number(step.tickSize) < Number(best)) best = step.tickSize;
  return canonDecimal(best);
}

/** A decimal in its canonical form; undefined for anything that is not one (an empty text, a word). */
function decimalOrNone(v: string): string | undefined {
  try {
    return canonDecimal(v);
  } catch {
    return undefined;
  }
}

/**
 * The price bands of an instrument as the venue lists them (ADR-181): each with its own tick, from `min` up to `max`.
 * A band whose tick is not a positive number, or whose ends are not decimals, is left out: a price in it then has no
 * step, and an order at that price is not sent. It never fails the instrument, which the chain is built from. A
 * venue that lists no band gives none (`undefined`), and the instrument's one tick stands; bands that were listed and
 * of which none can be read give an empty list, in which no price has a step.
 */
export function tickSteps(filter: RawOptionInstrument["priceFilter"]): { min: string; max: string | null; tickSize: string }[] | undefined {
  const steps: { min: string; max: string | null; tickSize: string }[] = [];
  for (const s of filter.tickSizeStep ?? []) {
    const min = decimalOrNone(s.min === "" ? "0" : s.min);
    const max = s.max === "" ? null : decimalOrNone(s.max);
    const tickSize = Number(s.tickSize) > 0 ? decimalOrNone(s.tickSize) : undefined;
    if (min !== undefined && max !== undefined && tickSize !== undefined) steps.push({ min, max, tickSize });
  }
  return (filter.tickSizeStep ?? []).length > 0 ? steps : undefined;
}

/** Raw option instrument -> Instrument. The strike and the expiry come from the venue record (ADR-006). */
export function toBybitInstrument(raw: RawOptionInstrument): Instrument {
  const parsed = parseBybitOption(raw.symbol);
  const settlementTime = new Date(Number(raw.deliveryTime)).toISOString();
  const trading = raw.status === BYBIT_TRADING;
  return {
    venue: VENUE,
    id: raw.symbolId,
    symbol: raw.symbol,
    kind: raw.optionsType === "Call" ? "call" : "put",
    underlying: raw.baseCoin,
    quoteAsset: raw.quoteCoin,
    settlingAsset: raw.settleCoin,
    strike: parsed.strike,
    expiryCode: parsed.expiryCode,
    expiryDate: parsed.expiryDate,
    settlementTime,
    /** One coin per contract; sizes are entered in the coin (the smallest order is the venue's `minOrderQty`). */
    contractValue: "1",
    tickSize: finestTick(raw.priceFilter),
    tickSteps: tickSteps(raw.priceFilter),
    minOrderQty: decimalOrNone(raw.lotSizeFilter.minOrderQty),
    // the shared vocabulary of the schema bridge (`isActive` is `state === "live"`), not the venue's own words
    state: trading ? "live" : "upcoming",
    tradingStatus: trading ? "operational" : raw.status.toLowerCase(),
  };
}

/**
 * A stable id for a perpetual: the linear instrument list carries no numeric id, and the session keys its quotes by
 * one. Negative, so it can never meet an option's `symbolId`.
 */
export function bybitPerpetualId(symbol: string): number {
  let hash = 7;
  for (const ch of symbol) hash = (hash * 31 + ch.charCodeAt(0)) % 1_000_000_007;
  return -(hash + 1);
}

/** Raw linear instrument -> the perpetual's Instrument; null for anything that is not a trading USDT perpetual. */
export function toBybitPerpetual(raw: RawLinearInstrument): Instrument | null {
  if (raw.contractType !== "LinearPerpetual" || raw.status !== BYBIT_TRADING || parseBybitPerpetual(raw.symbol) !== raw.baseCoin) return null;
  return {
    venue: VENUE,
    id: bybitPerpetualId(raw.symbol),
    symbol: raw.symbol,
    kind: "perpetual",
    underlying: raw.baseCoin,
    quoteAsset: raw.quoteCoin,
    settlingAsset: raw.settleCoin,
    strike: null,
    expiryCode: null,
    expiryDate: null,
    settlementTime: null,
    contractValue: "1",
    tickSize: canonDecimal(raw.priceFilter.tickSize),
    state: "live",
    tradingStatus: "operational",
  };
}

/** One option tick under one set of names, whichever of the two wire shapes it came in. */
export interface BybitOptionTick {
  symbol: string;
  bid?: string | undefined;
  bidSize?: string | undefined;
  bidIv?: string | undefined;
  ask?: string | undefined;
  askSize?: string | undefined;
  askIv?: string | undefined;
  mark: string;
  index?: string | undefined;
  markIv?: string | undefined;
  openInterest?: string | undefined;
  volume?: string | undefined;
  delta?: string | undefined;
  gamma?: string | undefined;
  vega?: string | undefined;
  theta?: string | undefined;
}

/** The REST ticker row under the shared names. */
export function restOptionTick(raw: RawOptionTicker): BybitOptionTick {
  return {
    symbol: raw.symbol, bid: raw.bid1Price, bidSize: raw.bid1Size, bidIv: raw.bid1Iv, ask: raw.ask1Price, askSize: raw.ask1Size, askIv: raw.ask1Iv,
    mark: raw.markPrice, index: raw.indexPrice, markIv: raw.markIv, openInterest: raw.openInterest, volume: raw.volume24h,
    delta: raw.delta, gamma: raw.gamma, vega: raw.vega, theta: raw.theta,
  };
}

/** The stream's ticker push under the shared names. */
export function wsOptionTick(raw: RawWsOptionTicker): BybitOptionTick {
  return {
    symbol: raw.symbol, bid: raw.bidPrice, bidSize: raw.bidSize, bidIv: raw.bidIv, ask: raw.askPrice, askSize: raw.askSize, askIv: raw.askIv,
    mark: raw.markPrice, index: raw.indexPrice, markIv: raw.markPriceIv, openInterest: raw.openInterest, volume: raw.volume24h,
    delta: raw.delta, gamma: raw.gamma, vega: raw.vega, theta: raw.theta,
  };
}

function finite(value: string | undefined): number | null {
  // the venue writes plain decimals; anything else (empty, text, an exponent) is no figure
  return value !== undefined && DECIMAL.test(value) ? Number(value) : null;
}

/** A decimal string for a figure above zero; null for none sent, text that is no number, or "0" (the venue's "none"). */
function positive(value: string | undefined): string | null {
  const n = finite(value);
  return n !== null && n > 0 ? canonDecimal(value as string) : null;
}

/** A decimal string for a figure at or above zero (open interest and volume: a real zero is a figure); null for none sent. */
function amount(value: string | undefined): string | null {
  const n = finite(value);
  return n !== null && n >= 0 ? canonDecimal(value as string) : null;
}

/** An IV as the fraction the venue sends ("0.8113"); null for none sent or "0". */
function iv(value: string | undefined): number | null {
  const n = finite(value);
  return n !== null && n > 0 ? n : null;
}

function greeksOf(tick: BybitOptionTick): Greeks | null {
  const delta = finite(tick.delta);
  const gamma = finite(tick.gamma);
  const theta = finite(tick.theta);
  const vega = finite(tick.vega);
  // the venue sends no rho: the four it sends are kept, and none is made up
  return delta === null || gamma === null || theta === null || vega === null ? null : { delta, gamma, theta, vega };
}

/**
 * An option tick -> Quote in USDT per underlying unit; `instrumentId` from the instrument list, `venueTs` from the reply
 * or the push. Null when the mark is no figure: a made-up "0" would read as a worthless option to every rule that
 * watches it. A real mark of zero is a figure and is kept.
 */
export function toBybitQuote(tick: BybitOptionTick, instrumentId: number, venueTs: number, nowMs: number = Date.now()): Quote | null {
  const mark = amount(tick.mark);
  if (mark === null) return null;
  const oi = amount(tick.openInterest);
  return {
    venue: VENUE,
    symbol: tick.symbol,
    instrumentId,
    mark,
    bid: positive(tick.bid),
    ask: positive(tick.ask),
    bidSize: positive(tick.bidSize),
    askSize: positive(tick.askSize),
    markIv: iv(tick.markIv),
    bidIv: iv(tick.bidIv),
    askIv: iv(tick.askIv),
    greeks: greeksOf(tick),
    oi,
    // one contract is one coin, so contracts and coin units coincide
    oiContracts: oi,
    volume: amount(tick.volume),
    spot: positive(tick.index),
    venueTs,
    receivedAt: nowMs,
  };
}

/**
 * The perpetual's ticker -> Quote: its mark, its book and the index the gateway serves as the venue's spot (ADR-071).
 * Null until an index or a mark is known (a `delta` push before the first snapshot).
 */
export function linearToQuote(ticker: RawLinearTicker, instrumentId: number, venueTs: number, nowMs: number = Date.now()): Quote | null {
  const spot = positive(ticker.indexPrice);
  const mark = positive(ticker.markPrice) ?? positive(ticker.lastPrice);
  if (spot === null && mark === null) return null;
  return {
    venue: VENUE,
    symbol: ticker.symbol,
    instrumentId,
    mark: mark ?? (spot as string),
    bid: positive(ticker.bid1Price),
    ask: positive(ticker.ask1Price),
    bidSize: positive(ticker.bid1Size),
    askSize: positive(ticker.ask1Size),
    markIv: null,
    bidIv: null,
    askIv: null,
    greeks: null,
    oi: amount(ticker.openInterest),
    oiContracts: amount(ticker.openInterest),
    volume: amount(ticker.volume24h),
    spot,
    venueTs,
    receivedAt: nowMs,
  };
}
