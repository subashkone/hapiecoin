// HC-SH-150 (ADR-170): CoinSwitch options behind the port, a preview, data-only venue read from Bybit's public market data.
import { describe, expect, it } from "vitest";
import { BybitMarketData } from "../bybit/market-data.js";
import { RawOptionInstrument, RawOptionInstrumentsResponse } from "../bybit/raw.js";
import { toBybitInstrument } from "../bybit/normalize.js";
import type { FetchLike } from "../http.js";
import { SchemaAdapterError } from "../schema-adapter.js";
import { FakeWebSocket } from "../test-support/fake-ws.js";
import { type BybitCoin, loadBybitInstrumentsFixture, loadBybitLinearInstrumentsFixture, loadBybitLinearTickersFixture, loadBybitTickersFixture } from "../test-support/fixtures.js";
import { VenueCapabilityError, defaultLotSizes, isOffered, marketOf, offeredVenues, shortLabelOf, tradingClientOf } from "./adapter.js";
import { COINSWITCH, coinswitchRest } from "./coinswitch-clients.js";
import { COINSWITCH_CORE, COINSWITCH_MARKETS, coinswitchMarket } from "./coinswitch.js";
import { getVenueCore, listVenueCores } from "./core.js";
import { getVenue } from "./registry.js";

const NOW = 1_797_825_900_000;
/** The rows of a recorded instrument list, each read as the adapter reads it. */
const rowsOf = (coin: BybitCoin): RawOptionInstrument[] => RawOptionInstrumentsResponse.parse(loadBybitInstrumentsFixture(coin)).result.list.map((row) => RawOptionInstrument.parse(row));
const linearInstruments = loadBybitLinearInstrumentsFixture();
const linearTickers = loadBybitLinearTickersFixture();

function fetchFixtures() {
  const calls: URL[] = [];
  const impl: FetchLike = (input) => {
    const url = new URL(input);
    calls.push(url);
    const q = url.searchParams;
    const coin = (q.get("baseCoin") ?? "").toLowerCase() as BybitCoin;
    const linear = url.pathname === "/v5/market/instruments-info" ? linearInstruments : linearTickers;
    const body = q.get("category") === "option" ? (url.pathname === "/v5/market/instruments-info" ? loadBybitInstrumentsFixture(coin) : loadBybitTickersFixture(coin)) : linear[q.get("symbol") ?? ""];
    return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(body)) });
  };
  return { impl, calls };
}

describe("HC-SH-150 [VENUES] CoinSwitch is a preview, data-only venue with no trading client", () => {
  it("is registered as a preview: hidden from the offered venues until its id is named", () => {
    expect(getVenue("coinswitch")).toBe(COINSWITCH);
    expect(getVenueCore("coinswitch")).toBe(COINSWITCH_CORE);
    expect(COINSWITCH_CORE.preview).toBe(true);
    expect(isOffered(COINSWITCH_CORE, [])).toBe(false);
    expect(isOffered(COINSWITCH_CORE, ["coinswitch"])).toBe(true);
    expect(offeredVenues(listVenueCores(), []).map((v) => v.id)).toEqual(["delta_india", "deribit"]);
    expect(offeredVenues(listVenueCores(), ["coinswitch"]).map((v) => v.id)).toEqual(["delta_india", "deribit", "coinswitch"]);
  });

  it("says where its prices come from, and carries no trading client: no order can be built for it", () => {
    expect(COINSWITCH_CORE.label).toBe("CoinSwitch");
    expect(shortLabelOf(COINSWITCH_CORE)).toBe("CoinSwitch");
    expect(COINSWITCH_CORE.dataSource).toBe("Bybit's public market data");
    expect(COINSWITCH_CORE.capabilities).toEqual({ options: true, perpetuals: true, liveTrading: false, greeksFromVenue: true, oiInCompactTicker: true, spotFallback: null });
    expect(COINSWITCH.trading).toBeUndefined();
    expect("trading" in COINSWITCH).toBe(false);
    expect(() => tradingClientOf(COINSWITCH, { baseUrl: "https://api.bybit.example" })).toThrowError(VenueCapabilityError);
    for (const core of [getVenueCore("delta_india"), getVenueCore("deribit")]) expect(core.dataSource, core.id).toBeUndefined();
  });

  it("lists BTC, ETH and XAUT as linear USDT contracts of one coin, European, settling at 08:00 UTC, with the sizes of the venue's list", () => {
    expect(COINSWITCH_CORE.underlyings).toEqual(["BTC", "ETH", "XAUT"]);
    expect(marketOf(COINSWITCH, "BTC")).toEqual({ underlying: "BTC", quoteCcy: "USDT", settleCcy: "USDT", multiplier: "1", lotSize: "0.01", tickSize: "1", exerciseStyle: "european", settlementHourUtc: 8, timezone: "UTC", isInverse: false, perpetualSymbol: "BTCUSDT" });
    expect(coinswitchMarket("ETH")).toMatchObject({ lotSize: "0.1", tickSize: "0.01", perpetualSymbol: "ETHUSDT" });
    expect(COINSWITCH_MARKETS.XAUT).toMatchObject({ lotSize: "0.1", tickSize: "0.1" });
    expect(coinswitchMarket("SOL")).toBeUndefined();
    expect(() => marketOf(COINSWITCH, "SOL")).toThrowError(VenueCapabilityError);
    expect(defaultLotSizes(COINSWITCH_CORE)).toEqual({ BTC: "0.01", ETH: "0.1", XAUT: "0.1" });
    // the sizes are the venue's own, read from the recorded list
    for (const coin of ["btc", "eth", "xaut"] as const) {
      const rows = rowsOf(coin);
      const spec = coinswitchMarket(coin.toUpperCase());
      expect(new Set(rows.map((r) => r.lotSizeFilter.minOrderQty)), coin).toEqual(new Set([spec?.lotSize]));
      expect(new Set(rows.map((r) => toBybitInstrument(r).tickSize)), coin).toEqual(new Set([spec?.tickSize]));
    }
  });

  it("keeps the calendar at 08:00 UTC for every coin, and has zero fee defaults and no fee rule", () => {
    expect(COINSWITCH_CORE.calendar.settlementHourUtc("BTC")).toBe(8);
    expect(COINSWITCH_CORE.calendar.settlementHourUtc("anything")).toBe(8);
    expect(COINSWITCH_CORE.calendar.expirySettlementIso("080127", "XAUT")).toBe("2027-01-08T08:00:00.000Z");
    expect(COINSWITCH_CORE.fees).toEqual({ feePct: "0", gstPct: "0", feeCapPct: "0", basis: "spot-notional" });
    expect(COINSWITCH_CORE.feeRule).toBeNull();
  });

  it("crosses the schema bridge: the venue id on every record, a USDT quote carried as USD, no rho made up", () => {
    const raw = rowsOf("btc").find((r) => r.symbol === "BTC-8JAN27-46000-C-USDT");
    if (!raw) throw new Error("fixture row missing");
    const instrument = toBybitInstrument(raw);
    expect(COINSWITCH_CORE.schema.instrumentId("BTCUSDT")).toBe("coinswitch:BTCUSDT");
    expect(COINSWITCH_CORE.schema.isSupported(instrument)).toBe(true);
    expect(COINSWITCH_CORE.schema.instrument(instrument)).toEqual({
      id: "coinswitch:BTC-8JAN27-46000-C-USDT", venue: "coinswitch", symbol: "BTC-8JAN27-46000-C-USDT", underlying: "BTC", kind: "call", contractSize: "1", tickSize: "1",
      quoteCurrency: "USD", venueProductId: 477182, isActive: true, strike: "46000", expiry: "2027-01-08", settlementTime: "2027-01-08T08:00:00.000Z",
    });
    expect(() => COINSWITCH_CORE.schema.instrument({ ...instrument, quoteAsset: "EUR" })).toThrowError(SchemaAdapterError);
    expect(() => COINSWITCH_CORE.schema.instrument({ ...instrument, quoteAsset: "toString" })).toThrowError(SchemaAdapterError);
    const quote = COINSWITCH_CORE.schema.quote({
      venue: "coinswitch", symbol: instrument.symbol, instrumentId: instrument.id, mark: "2558.6557822", bid: "2545", ask: "2555", bidSize: "3.24", askSize: "1.4", markIv: 0.6719, bidIv: 0.6684, askIv: 0.6709,
      greeks: { delta: 0.5, gamma: 0.00005, theta: -75, vega: 40 }, oi: "11.09", oiContracts: "11.09", volume: "2.38", spot: "45560.3", venueTs: NOW, receivedAt: NOW,
    });
    expect(quote.instrumentId).toBe("coinswitch:BTC-8JAN27-46000-C-USDT");
    expect(quote.greeks).toEqual({ delta: 0.5, gamma: 0.00005, theta: -75, vega: 40 });
    expect("rho" in (quote.greeks ?? {})).toBe(false);
  });

  it("the REST surface the API reads: products of the three coins, tickers per coin, the perpetual's too when asked", async () => {
    const fetch = fetchFixtures();
    const rest = coinswitchRest({ baseUrl: "https://api.bybit.example", fetch: fetch.impl, now: () => NOW });
    const products = await rest.products();
    expect(products).toHaveLength(212);
    expect(new Set(products.map((p) => p.underlying))).toEqual(new Set(["BTC", "ETH", "XAUT"]));
    expect(fetch.calls.map((u) => u.searchParams.get("baseCoin"))).toEqual(["BTC", "ETH", "XAUT"]);

    const options = await rest.tickers("ETH");
    expect(options).toHaveLength(46);
    expect(options.every((q) => q.venue === "coinswitch" && q.spot !== null)).toBe(true);
    const withPerpetual = await rest.tickers("XAUT", { perpetuals: true });
    expect(withPerpetual).toHaveLength(53);
    expect(withPerpetual.at(-1)).toMatchObject({ symbol: "XAUTUSDT", spot: "3641.67" });

    const before = fetch.calls.length;
    expect(await rest.tickers("SOL", { perpetuals: true })).toEqual([]); // not one of the venue's markets here: no request
    expect(fetch.calls).toHaveLength(before);
    expect(rest.candles).toBeUndefined();
  });

  it("reads a coin's instrument list once a minute for its tickers, not on every read; a failed read is not kept", async () => {
    let clock = NOW;
    const fetch = fetchFixtures();
    const rest = coinswitchRest({ baseUrl: "https://api.bybit.example", fetch: fetch.impl, now: () => clock });
    const lists = () => fetch.calls.filter((u) => u.pathname === "/v5/market/instruments-info" && u.searchParams.get("category") === "option").length;
    await rest.tickers("BTC");
    await rest.tickers("BTC");
    await rest.tickers("BTC", { perpetuals: true });
    expect(lists()).toBe(1);
    await rest.tickers("ETH");
    expect(lists()).toBe(2); // each coin has its own
    clock += 59_999;
    await rest.tickers("BTC");
    expect(lists()).toBe(2);
    clock += 1;
    expect(await rest.tickers("BTC")).toHaveLength(114);
    expect(lists()).toBe(3); // a minute on, the list is read again (a new expiry has its ids)

    let down = true;
    const flaky: FetchLike = (input, init) => {
      const url = new URL(input);
      if (down && url.pathname === "/v5/market/instruments-info") return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({ retCode: 10016, retMsg: "service down" })) });
      return fetchFixtures().impl(input, init);
    };
    const retry = coinswitchRest({ baseUrl: "https://api.bybit.example", fetch: flaky, now: () => NOW });
    await expect(retry.tickers("BTC")).rejects.toThrow("10016");
    down = false;
    expect(await retry.tickers("BTC")).toHaveLength(114); // the failure was not kept for the minute
  });

  it("leaves the perpetual out when the venue lists none or its ticker says nothing", async () => {
    const noPerpetual: FetchLike = (input, init) => {
      const url = new URL(input);
      if (url.searchParams.get("category") === "linear") return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({ retCode: 0, result: { list: [] }, time: NOW })) });
      return fetchFixtures().impl(input, init);
    };
    expect(await coinswitchRest({ baseUrl: "https://api.bybit.example", fetch: noPerpetual }).tickers("BTC", { perpetuals: true })).toHaveLength(114);
    const silentTicker: FetchLike = (input, init) => {
      const url = new URL(input);
      if (url.searchParams.get("category") === "linear" && url.pathname === "/v5/market/tickers") return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({ retCode: 0, result: { list: [] }, time: NOW })) });
      return fetchFixtures().impl(input, init);
    };
    expect(await coinswitchRest({ baseUrl: "https://api.bybit.example", fetch: silentTicker }).tickers("BTC", { perpetuals: true })).toHaveLength(114);
  });

  it("builds a Bybit public session for its three coins", () => {
    FakeWebSocket.reset();
    const md = COINSWITCH.marketData({ restUrl: "https://api.bybit.example", wsUrl: "wss://stream.example.test/v5/public/option", WebSocket: FakeWebSocket, fetch: fetchFixtures().impl });
    expect(md).toBeInstanceOf(BybitMarketData);
    expect(md.status()).toEqual({ instruments: 0, quotes: 0, socket: "idle", subscribed: 0 });
  });
});
