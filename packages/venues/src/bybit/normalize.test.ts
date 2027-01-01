import { describe, expect, it } from "vitest";
import { InvalidSymbolError } from "../errors.js";
import { loadBybitInstrumentsFixture, loadBybitLinearInstrumentsFixture, loadBybitLinearTickersFixture, loadBybitTickersFixture, loadBybitWsFrames } from "../test-support/fixtures.js";
import {
  bybitPerpetual,
  bybitPerpetualId,
  finestTick,
  tickSteps,
  formatBybitOption,
  isBybitOption,
  linearToQuote,
  parseBybitOption,
  parseBybitPerpetual,
  restOptionTick,
  toBybitInstrument,
  toBybitPerpetual,
  toBybitQuote,
  wsOptionTick,
} from "./normalize.js";
import { RawLinearInstrumentsResponse, type RawLinearTicker, RawLinearTickersResponse, RawOptionInstrument, RawOptionInstrumentsResponse, RawOptionTickersResponse, RawWsOptionTicker } from "./raw.js";

const NOW = 1_797_825_900_000;
/** The rows of a recorded instrument list, each read as the adapter reads it. */
const rowsOf = (fixture: unknown): RawOptionInstrument[] => RawOptionInstrumentsResponse.parse(fixture).result.list.map((row) => RawOptionInstrument.parse(row));
const btc = rowsOf(loadBybitInstrumentsFixture("btc"));
const btcTickers = RawOptionTickersResponse.parse(loadBybitTickersFixture("btc"));
const frames = loadBybitWsFrames();

describe("HC-SH-150 [VENUES] Bybit option symbols parse and format, single-digit days included", () => {
  it("reads BASE-DMMMYY-STRIKE-C|P-USDT into the parts the chain uses", () => {
    expect(parseBybitOption("BTC-8JAN27-46000-C-USDT")).toEqual({ kind: "call", underlying: "BTC", strike: "46000", expiryDate: "2027-01-08", expiryCode: "080127" });
    expect(parseBybitOption("ETH-24SEP27-1500-P-USDT")).toEqual({ kind: "put", underlying: "ETH", strike: "1500", expiryDate: "2027-09-24", expiryCode: "240927" });
    expect(parseBybitOption("SOL-29JAN27-142.50-C-USDT").strike).toBe("142.5");
  });

  it("writes the name back: no leading zero on the day, an integral strike without decimals, a bad date passed through", () => {
    expect(formatBybitOption("call", "BTC", "46000", "2027-01-08")).toBe("BTC-8JAN27-46000-C-USDT");
    expect(formatBybitOption("put", "XAUT", "3600.0", "2027-01-29")).toBe("XAUT-29JAN27-3600-P-USDT");
    expect(formatBybitOption("call", "SOL", "142.5", "2027-01-29")).toBe("SOL-29JAN27-142.5-C-USDT");
    expect(formatBybitOption("call", "BTC", "46000", "soon")).toBe("BTC-soon-46000-C-USDT");
    expect(formatBybitOption("call", "BTC", "46000", "2027-13-08")).toBe("BTC-2027-13-08-46000-C-USDT");
  });

  it("format after parse is the identity over every option of the three fixtures", () => {
    let seen = 0;
    for (const coin of ["btc", "eth", "xaut"] as const) {
      for (const raw of rowsOf(loadBybitInstrumentsFixture(coin))) {
        const p = parseBybitOption(raw.symbol);
        expect(formatBybitOption(p.kind, p.underlying, p.strike, p.expiryDate), raw.symbol).toBe(raw.symbol);
        expect(isBybitOption(raw.symbol), raw.symbol).toBe(true);
        seen += 1;
      }
    }
    expect(seen).toBe(218);
  });

  it("rejects anything that is not an option of this shape, an unknown month and an impossible date", () => {
    for (const bad of ["BTCUSDT", "BTC-8JAN27-46000-C", "C-BTC-46000-080127", "BTC-PERPETUAL", "BTC-8JAN27-46000-X-USDT", ""]) {
      expect(isBybitOption(bad), bad).toBe(false);
      expect(() => parseBybitOption(bad), bad).toThrowError(InvalidSymbolError);
    }
    expect(() => parseBybitOption("BTC-8FOO27-46000-C-USDT")).toThrow("unknown month FOO");
    expect(() => parseBybitOption("BTC-31FEB27-46000-C-USDT")).toThrow("not a calendar date");
  });

  it("names the USDT perpetual and reads it back; an option name is not one", () => {
    expect(bybitPerpetual("BTC")).toBe("BTCUSDT");
    expect(parseBybitPerpetual("XAUTUSDT")).toBe("XAUT");
    expect(parseBybitPerpetual("BTC-8JAN27-46000-C-USDT")).toBeNull();
    expect(parseBybitPerpetual("BTCUSD")).toBeNull();
    expect(bybitPerpetualId("BTCUSDT")).toBeLessThan(0);
    expect(new Set(["BTCUSDT", "ETHUSDT", "XAUTUSDT"].map(bybitPerpetualId)).size).toBe(3);
    expect(bybitPerpetualId("BTCUSDT")).toBe(bybitPerpetualId("BTCUSDT"));
  });
});

describe("HC-SH-150 [VENUES] instruments and tickers normalise to USDT quotes with the venue's greeks", () => {
  it("an option instrument carries the venue's id, strike, expiry and settlement at 08:00 UTC", () => {
    const raw = btc.find((r) => r.symbol === "BTC-8JAN27-46000-C-USDT");
    if (!raw) throw new Error("fixture row missing");
    expect(toBybitInstrument(raw)).toEqual({
      venue: "coinswitch",
      id: 477182,
      symbol: "BTC-8JAN27-46000-C-USDT",
      kind: "call",
      underlying: "BTC",
      quoteAsset: "USDT",
      settlingAsset: "USDT",
      strike: "46000",
      expiryCode: "080127",
      expiryDate: "2027-01-08",
      settlementTime: "2027-01-08T08:00:00.000Z",
      contractValue: "1",
      tickSize: "1",
      // ADR-181: the price bands and the smallest order, as the venue lists them, for an order's price and size
      tickSteps: [
        { min: "0", max: "100", tickSize: "1" },
        { min: "100", max: null, tickSize: "5" },
      ],
      minOrderQty: "0.01",
      state: "live",
      tradingStatus: "operational",
    });
    const put = btc.find((r) => r.optionsType === "Put" && r.status === "Trading");
    expect(put ? toBybitInstrument(put).kind : null).toBe("put");
  });

  it("an instrument that is not trading is not live, and says what it is", () => {
    const pre = btc.find((r) => r.status === "PreLaunch");
    if (!pre) throw new Error("fixture row missing");
    expect(toBybitInstrument(pre)).toMatchObject({ state: "upcoming", tradingStatus: "prelaunch" });
  });

  it("HC-TR-368 the price bands are the venue's own, each with its tick; a band without a tick is left out, and a venue that lists none gives none (ADR-181)", () => {
    expect(tickSteps({ tickSize: "5", tickSizeStep: [{ min: "0", max: "100", tickSize: "1" }, { min: "100", max: "", tickSize: "5.0" }] })).toEqual([
      { min: "0", max: "100", tickSize: "1" },
      { min: "100", max: null, tickSize: "5" },
    ]);
    expect(tickSteps({ tickSize: "0.10", tickSizeStep: [{ min: "", max: "", tickSize: "0.10" }] })).toEqual([{ min: "0", max: null, tickSize: "0.1" }]);
    expect(tickSteps({ tickSize: "0.01" })).toBeUndefined();
    expect(tickSteps({ tickSize: "5", tickSizeStep: [] })).toBeUndefined();
    // bands that were listed and of which none can be read are not "no bands": no price has a step, so no order is sent
    expect(tickSteps({ tickSize: "5", tickSizeStep: [{ min: "0", max: "1", tickSize: "0" }] })).toEqual([]);
    // a band whose ends are not numbers is left out by itself: a price in it then has no step, and the others stand
    expect(tickSteps({ tickSize: "5", tickSizeStep: [{ min: "0", max: "n/a", tickSize: "1" }, { min: "soon", max: "200", tickSize: "1" }, { min: "200", max: "", tickSize: "5" }] })).toEqual([{ min: "200", max: null, tickSize: "5" }]);
  });

  it("HC-TR-368 a smallest order or a band that is not a number never fails the instrument: the chain is built from it (ADR-181)", () => {
    const row = btc.find((r) => r.status === "Trading");
    if (!row) throw new Error("fixture row missing");
    const odd = toBybitInstrument({ ...row, lotSizeFilter: { ...row.lotSizeFilter, minOrderQty: "" }, priceFilter: { ...row.priceFilter, tickSizeStep: [{ min: "0", max: "oops", tickSize: "1" }] } });
    expect(odd.symbol).toBe(row.symbol);
    expect(odd.minOrderQty).toBeUndefined(); // no order is sent for it (the order check refuses without a smallest size)
    expect(odd.tickSteps).toEqual([]); // listed, and unreadable: no price has a step
    expect(toBybitInstrument({ ...row, lotSizeFilter: { ...row.lotSizeFilter, minOrderQty: "0.010" } }).minOrderQty).toBe("0.01");
  });

  it("the finest tick is the smallest band where the tick changes with the price, else the listed one", () => {
    expect(finestTick({ tickSize: "5", tickSizeStep: [{ min: "0", max: "100", tickSize: "1" }, { min: "100", max: "", tickSize: "5" }] })).toBe("1");
    expect(finestTick({ tickSize: "0.10", tickSizeStep: [{ min: "0", max: "", tickSize: "0.1" }] })).toBe("0.1");
    expect(finestTick({ tickSize: "0.01" })).toBe("0.01");
    expect(finestTick({ tickSize: "5", tickSizeStep: [{ min: "0", max: "1", tickSize: "0" }] })).toBe("5"); // a band without a tick is no step
  });

  it("a REST ticker row becomes a quote: prices as sent, IV as a fraction, the four greeks, the index as spot", () => {
    const row = btcTickers.result.list.find((r) => r.symbol === "BTC-8JAN27-46000-C-USDT");
    if (!row) throw new Error("fixture row missing");
    expect(toBybitQuote(restOptionTick(row), 477182, btcTickers.time, NOW)).toEqual({
      venue: "coinswitch",
      symbol: "BTC-8JAN27-46000-C-USDT",
      instrumentId: 477182,
      mark: "2558.6557822",
      bid: "2545",
      ask: "2555",
      bidSize: "3.24",
      askSize: "1.4",
      markIv: 0.6719,
      bidIv: 0.6684,
      askIv: 0.6709,
      greeks: { delta: 0.50872582, gamma: 0.00005832, theta: -75.09647322, vega: 40.60344992 },
      oi: "11.09",
      oiContracts: "11.09",
      volume: "2.38",
      spot: "45560.30971288",
      venueTs: 1797825877243,
      receivedAt: NOW,
    });
  });

  it("a stream push carries the same figures under its own names", () => {
    const data = RawWsOptionTicker.parse((frames.option[0] as { data: unknown }).data);
    const quote = toBybitQuote(wsOptionTick(data), 1, 1797825880183, NOW);
    expect(quote).toMatchObject({ symbol: "BTC-24SEP27-135000-C-USDT", mark: "254.56888255", bid: "340", ask: "370", bidSize: "0.62", askSize: "2.83", markIv: 0.5774, bidIv: 0.6034, askIv: 0.6116, oi: "4", volume: "0", spot: "45561.38952128", venueTs: 1797825880183 });
    expect(quote?.greeks).toEqual({ delta: 0.03245555, gamma: 0.00000308, theta: -3.09735637, vega: 29.74019139 });
  });

  it("\"0\" in a bid, an ask or their IV is none; a real zero of open interest or of the mark is a figure; text is no figure", () => {
    const empty = btcTickers.result.list.find((r) => r.bid1Price === "0" && r.ask1Price === "0");
    if (!empty) throw new Error("fixture row missing");
    const quote = toBybitQuote(restOptionTick(empty), 2, btcTickers.time, NOW);
    expect(quote).toMatchObject({ bid: null, ask: null, bidSize: null, askSize: null, bidIv: null, askIv: null, oi: "0", oiContracts: "0", volume: "0" });
    expect(Number(quote?.mark)).toBeGreaterThan(0);
    expect(quote?.greeks).not.toBeNull();
    const bare = toBybitQuote({ symbol: "X", mark: "0", index: "", openInterest: "1e3", delta: "0.5", gamma: "0.1", vega: "1" }, 3, 5);
    expect(bare).toMatchObject({ mark: "0", spot: null, oi: null, volume: null, markIv: null, greeks: null, venueTs: 5 }); // a real mark of zero is a figure
    expect(bare?.receivedAt).toBeGreaterThan(0);
  });

  it("a mark that is no figure gives no quote, never a made-up zero", () => {
    for (const mark of ["n/a", "", "1e3", "+5", "-"]) expect(toBybitQuote({ symbol: "X", mark, index: "45000" }, 3, 5), mark).toBeNull();
  });

  it("the perpetual's instrument and ticker: its mark, its book and the index as spot", () => {
    const listed = RawLinearInstrumentsResponse.parse(loadBybitLinearInstrumentsFixture()["BTCUSDT"]).result.list[0];
    if (!listed) throw new Error("fixture row missing");
    const perpetual = toBybitPerpetual(listed);
    expect(perpetual).toMatchObject({ venue: "coinswitch", symbol: "BTCUSDT", kind: "perpetual", underlying: "BTC", quoteAsset: "USDT", settlingAsset: "USDT", strike: null, expiryCode: null, expiryDate: null, settlementTime: null, contractValue: "1", tickSize: "0.1", state: "live" });
    expect(perpetual?.id).toBe(bybitPerpetualId("BTCUSDT"));
    expect(toBybitPerpetual({ ...listed, status: "Closed" })).toBeNull();
    expect(toBybitPerpetual({ ...listed, contractType: "LinearFutures" })).toBeNull();
    expect(toBybitPerpetual({ ...listed, baseCoin: "ETH" })).toBeNull();

    const reply = RawLinearTickersResponse.parse(loadBybitLinearTickersFixture()["BTCUSDT"]);
    const row = reply.result.list[0];
    if (!row) throw new Error("fixture row missing");
    expect(linearToQuote(row, -1, reply.time, NOW)).toEqual({
      venue: "coinswitch", symbol: "BTCUSDT", instrumentId: -1, mark: "45541.4", bid: "45541.8", ask: "45541.9", bidSize: "7.83", askSize: "0.826",
      markIv: null, bidIv: null, askIv: null, greeks: null, oi: "65186.416", oiContracts: "65186.416", volume: "77568.114", spot: "45561.17", venueTs: 1797825879432, receivedAt: NOW,
    });
  });

  it("a perpetual ticker without a mark falls back to the last price, then to the index; with neither there is no quote", () => {
    const only = (fields: Partial<RawLinearTicker>): RawLinearTicker => ({ symbol: "BTCUSDT", ...fields });
    expect(linearToQuote(only({ lastPrice: "45000", indexPrice: "45010" }), -1, 1)?.mark).toBe("45000");
    expect(linearToQuote(only({ indexPrice: "45010" }), -1, 1)).toMatchObject({ mark: "45010", spot: "45010", bid: null, oi: null });
    expect(linearToQuote(only({ markPrice: "45005" }), -1, 1)).toMatchObject({ mark: "45005", spot: null });
    expect(linearToQuote(only({ bid1Price: "45000" }), -1, 1)).toBeNull();
  });
});
