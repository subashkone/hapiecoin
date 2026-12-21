import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../http.js";
import { FakeWebSocket } from "../test-support/fake-ws.js";
import { type BybitCoin, loadBybitInstrumentsFixture, loadBybitLinearInstrumentsFixture, loadBybitTickersFixture, loadBybitWsFrames } from "../test-support/fixtures.js";
import type { Quote } from "../types.js";
import { BybitMarketData, createBybitMarketData, linearStreamOf } from "./market-data.js";
import { bybitPerpetualId } from "./normalize.js";

const NOW = 1_797_825_900_000;
const OPTION_URL = "wss://stream.example.test/v5/public/option";
const frames = loadBybitWsFrames();
const linearInstruments = loadBybitLinearInstrumentsFixture();
const NONE = { retCode: 0, result: { list: [] }, time: NOW };

/** Bybit's public REST answered from the recordings. */
const fetchFixtures: FetchLike = (input) => {
  const url = new URL(input);
  const q = url.searchParams;
  const coin = (q.get("baseCoin") ?? "").toLowerCase() as BybitCoin;
  const body =
    url.pathname === "/v5/market/instruments-info"
      ? q.get("category") === "option"
        ? loadBybitInstrumentsFixture(coin)
        : (linearInstruments[q.get("symbol") ?? ""] ?? NONE)
      : q.get("category") === "option"
        ? loadBybitTickersFixture(coin)
        : NONE;
  return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(body)) });
};

function make(extra: { fetch?: FetchLike; underlyings?: readonly string[]; linearWsUrl?: string } = {}) {
  const md = createBybitMarketData({ restUrl: "https://api.bybit.example", wsUrl: OPTION_URL, fetch: fetchFixtures, WebSocket: FakeWebSocket, now: () => NOW, ...extra });
  const tickers: Quote[] = [];
  const statuses: unknown[] = [];
  const errors: unknown[] = [];
  md.on("ticker", (q) => tickers.push(q));
  md.on("status", (s) => statuses.push(s));
  md.on("error", (e) => errors.push(e));
  return { md, tickers, statuses, errors };
}

const socket = (url: string) => {
  const found = FakeWebSocket.instances.filter((s) => s.url === url).at(-1);
  if (!found) throw new Error(`no socket for ${url}`);
  return found;
};

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.reset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("HC-SH-150 [VENUES] the Bybit public session behind CoinSwitch", () => {
  it("loads the trading options of BTC, ETH and XAUT and seeds every quote; chains and expiries come from the list", async () => {
    const { md, tickers, errors } = make();
    expect(md).toBeInstanceOf(BybitMarketData);
    expect(await md.load()).toEqual({ instruments: 212, quotes: 212 }); // 114 + 46 + 52: the PreLaunch rows are left out
    expect(errors).toEqual([]);
    expect(tickers).toHaveLength(212);
    expect(md.instruments()).toHaveLength(212);
    expect(md.instrument("BTC-8JAN27-46000-C-USDT")?.id).toBe(477182);
    expect(md.instrument("BTC-24DEC26-53000-P-USDT")).toBeUndefined(); // PreLaunch
    expect(md.instrument("BTCUSDT")).toMatchObject({ kind: "perpetual", id: bybitPerpetualId("BTCUSDT") }); // known by symbol for the spot, not part of a chain
    expect(md.quote("BTC-8JAN27-46000-C-USDT")?.greeks).toEqual({ delta: 0.50872582, gamma: 0.00005832, theta: -75.09647322, vega: 40.60344992 });
    expect(md.quote("BTCUSDT")).toBeUndefined(); // no perpetual quote until it is subscribed
    expect(md.quote("nope")).toBeUndefined();
    expect(md.expiries("BTC").map((e) => e.label)).toEqual(["08JAN27", "24SEP27"]);
    expect(md.expiries("BTC")[0]).toMatchObject({ code: "080127", date: "2027-01-08", settlementTime: "2027-01-08T08:00:00.000Z" });
    expect(md.expiries("XAUT").map((e) => e.date)).toEqual(["2027-01-29"]);
    expect(md.expiries("SOL")).toEqual([]);
    const chain = md.chain("BTC", "2027-01-08");
    expect(chain.venue).toBe("coinswitch");
    expect(chain.rows).toHaveLength(24);
    expect(chain.strikes.slice(0, 2)).toEqual(["30000", "32000"]);
    expect(chain.total).toBe(48);
    expect(chain.quoted).toBe(48);
    expect(chain.spot).toBe("45560.30971288");
    expect(md.status()).toEqual({ instruments: 212, quotes: 212, socket: "idle", subscribed: 0 });
  });

  it("watches one expiry on the option stream and turns a push into a newer quote with the venue's time", async () => {
    const { md, tickers } = make({ underlyings: ["BTC"] });
    await md.load();
    md.start();
    expect(FakeWebSocket.instances.map((s) => s.url)).toEqual([OPTION_URL]); // the linear stream is not opened for nothing
    socket(OPTION_URL).simulateOpen();
    const symbols = md.watch("BTC", "2027-09-24");
    expect(symbols).toHaveLength(66);
    expect((socket(OPTION_URL).sentJson().at(-1) as { op: string; args: string[] }).args).toHaveLength(66);
    expect(md.status()).toMatchObject({ socket: "open", subscribed: 66 });
    const before = tickers.length;
    socket(OPTION_URL).simulateMessage(frames.option[0]);
    expect(tickers).toHaveLength(before + 1);
    expect(md.quote("BTC-24SEP27-135000-C-USDT")).toMatchObject({ mark: "254.56888255", spot: "45561.38952128", venueTs: 1797825880183, receivedAt: NOW });
    // an older push, a push of an unknown symbol and a push without a mark change nothing
    socket(OPTION_URL).simulateMessage({ topic: "tickers.BTC-24SEP27-135000-C-USDT", type: "snapshot", ts: 5, data: { symbol: "BTC-24SEP27-135000-C-USDT", markPrice: "1" } });
    socket(OPTION_URL).simulateMessage({ topic: "tickers.BTC-24SEP27-1-C-USDT", type: "snapshot", ts: NOW, data: { symbol: "BTC-24SEP27-1-C-USDT", markPrice: "1" } });
    socket(OPTION_URL).simulateMessage({ topic: "tickers.BTC-24SEP27-135000-C-USDT", type: "snapshot", ts: NOW, data: { symbol: "BTC-24SEP27-135000-C-USDT" } });
    socket(OPTION_URL).simulateMessage({ topic: "tickers.BTC-24SEP27-135000-C-USDT", type: "snapshot", ts: NOW, data: { symbol: "BTC-24SEP27-135000-C-USDT", markPrice: "n/a" } }); // a mark that is no figure is no quote
    expect(tickers).toHaveLength(before + 1);
    expect(md.quote("BTC-24SEP27-135000-C-USDT")?.mark).toBe("254.56888255");
    // a push that carries no time is stamped with the clock
    socket(OPTION_URL).simulateMessage({ topic: "tickers.BTC-24SEP27-135000-C-USDT", type: "snapshot", data: { symbol: "BTC-24SEP27-135000-C-USDT", markPrice: "260" } });
    expect(md.quote("BTC-24SEP27-135000-C-USDT")).toMatchObject({ mark: "260", venueTs: NOW });
    expect(md.unwatch("BTC", "2027-09-24")).toHaveLength(66);
    expect(md.status().subscribed).toBe(0);
  });

  it("opens the linear stream only while a perpetual is subscribed, and merges its partial updates", async () => {
    const { md, tickers } = make({ underlyings: ["BTC"] });
    const LINEAR = linearStreamOf(OPTION_URL);
    expect(LINEAR).toBe("wss://stream.example.test/v5/public/linear");
    await md.load();
    md.subscribeSymbols(["BTCUSDT"]); // asked before start: held, sent when the session starts
    expect(FakeWebSocket.instances).toHaveLength(0);
    md.start();
    expect(FakeWebSocket.instances.map((s) => s.url)).toEqual([OPTION_URL, LINEAR]);
    socket(OPTION_URL).simulateOpen();
    socket(LINEAR).simulateOpen();
    expect(socket(LINEAR).sentJson()).toEqual([{ op: "subscribe", args: ["tickers.BTCUSDT"] }]);
    expect(socket(OPTION_URL).sentJson()).toEqual([]);
    expect(md.status().subscribed).toBe(1);

    const before = tickers.length;
    socket(LINEAR).simulateMessage(frames.linear[0]); // snapshot: mark 45561.00, index 45580.21
    expect(md.quote("BTCUSDT")).toMatchObject({ instrumentId: bybitPerpetualId("BTCUSDT"), mark: "45561", spot: "45580.21", venueTs: 1797825881144 });
    socket(LINEAR).simulateMessage(frames.linear[1]); // delta: the book only
    expect(md.quote("BTCUSDT")).toMatchObject({ mark: "45561", spot: "45580.21", bid: "45565.8", ask: "45565.9", venueTs: 1797825881244 });
    socket(LINEAR).simulateMessage(frames.linear[2]); // delta: a new index, the mark unchanged
    expect(md.quote("BTCUSDT")).toMatchObject({ mark: "45561", spot: "45584.81", bid: "45573.6" });
    expect(tickers).toHaveLength(before + 3);
    // a push for a symbol the session does not hold, a mismatched payload and a malformed one are ignored
    socket(LINEAR).simulateMessage({ topic: "tickers.DOGEUSDT", type: "snapshot", ts: NOW, data: { symbol: "DOGEUSDT", markPrice: "1", indexPrice: "1" } });
    socket(LINEAR).simulateMessage({ topic: "tickers.BTCUSDT", type: "delta", ts: NOW, data: { symbol: "ETHUSDT", indexPrice: "1" } });
    socket(LINEAR).simulateMessage({ topic: "tickers.BTCUSDT", type: "delta", ts: NOW, data: { markPrice: "1" } });
    expect(tickers).toHaveLength(before + 3);

    // an option symbol given by name goes to the option stream
    md.subscribeSymbols(["BTC-8JAN27-46000-C-USDT"]);
    expect(socket(OPTION_URL).sentJson()).toEqual([{ op: "subscribe", args: ["tickers.BTC-8JAN27-46000-C-USDT"] }]);
    md.unsubscribeSymbols(["BTC-8JAN27-46000-C-USDT"]);
    expect(socket(LINEAR).readyState).toBe(1); // a perpetual is still held

    md.unsubscribeSymbols(["BTCUSDT"]);
    expect(socket(LINEAR).sentJson().at(-1)).toEqual({ op: "unsubscribe", args: ["tickers.BTCUSDT"] });
    expect(socket(LINEAR).closeCalls).toHaveLength(1); // no perpetual left: the second connection is closed
    expect(md.status().subscribed).toBe(0);

    // subscribed again after the session started: the stream is opened again, and the old partial state is gone
    md.subscribeSymbols(["BTCUSDT"]);
    expect(FakeWebSocket.instances).toHaveLength(3);
    socket(LINEAR).simulateOpen();
    socket(LINEAR).simulateMessage({ topic: "tickers.BTCUSDT", type: "delta", data: { symbol: "BTCUSDT", bid1Price: "45000" } }); // a delta before any snapshot: no mark, no index, no quote
    expect(tickers).toHaveLength(before + 3);
    socket(LINEAR).simulateMessage({ topic: "tickers.BTCUSDT", type: "delta", ts: NOW + 1, data: { symbol: "BTCUSDT", indexPrice: "45600" } });
    expect(md.quote("BTCUSDT")).toMatchObject({ mark: "45600", spot: "45600", bid: "45000" });
  });

  it("names the linear stream itself when the caller gives one, and closes both streams on stop", async () => {
    const { md, statuses } = make({ underlyings: ["BTC"], linearWsUrl: "wss://linear.example.test" });
    await md.load();
    md.start();
    md.subscribeSymbols(["BTCUSDT"]);
    expect(FakeWebSocket.instances.map((s) => s.url)).toEqual([OPTION_URL, "wss://linear.example.test"]);
    socket(OPTION_URL).simulateOpen();
    const before = statuses.length;
    md.stop();
    expect(statuses.length).toBeGreaterThan(before);
    expect(md.status().socket).toBe("closed");
    md.subscribeSymbols(["ETHUSDT"]); // stopped: held, nothing is opened
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("a failed perpetual listing is reported and the option chain still loads; the one known from before is kept", async () => {
    let failLinear = false;
    const flaky: FetchLike = (input, init) => {
      const url = new URL(input);
      if (failLinear && url.searchParams.get("category") === "linear") return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({ retCode: 10001, retMsg: "params error" })) });
      return fetchFixtures(input, init);
    };
    const { md, errors } = make({ fetch: flaky, underlyings: ["BTC", "ETH"] });
    await md.load();
    expect(md.instrument("BTCUSDT")?.kind).toBe("perpetual");
    failLinear = true;
    expect(await md.load()).toEqual({ instruments: 160, quotes: 160 });
    expect(errors).toHaveLength(2); // one per coin, reported, not thrown
    expect(md.instrument("BTCUSDT")?.kind).toBe("perpetual"); // kept from the load before
    expect(md.instrument("ETHUSDT")?.kind).toBe("perpetual");
    expect(md.chain("ETH", "2027-01-08").total).toBe(46);
  });

  it("an option that has left the list leaves the stream too, so an expired chain does not hold its topics for good", async () => {
    let expired = false;
    const rolling: FetchLike = async (input, init) => {
      const reply = await fetchFixtures(input, init);
      const url = new URL(input);
      if (!expired || url.pathname !== "/v5/market/instruments-info" || url.searchParams.get("category") !== "option") return reply;
      const body = JSON.parse(await reply.text()) as { result: { list: { symbol: string }[] } };
      body.result.list = body.result.list.filter((row) => !row.symbol.includes("-8JAN27-")); // the 8 Jan chain has settled
      return { ...reply, text: () => Promise.resolve(JSON.stringify(body)) };
    };
    const { md } = make({ fetch: rolling, underlyings: ["BTC"] });
    await md.load();
    md.start();
    socket(OPTION_URL).simulateOpen();
    expect(md.watch("BTC", "2027-01-08")).toHaveLength(48);
    expect(md.watch("BTC", "2027-09-24")).toHaveLength(66);
    expect(md.ws.symbols).toHaveLength(114);
    expired = true;
    expect(await md.load()).toEqual({ instruments: 66, quotes: 66 });
    expect(md.ws.symbols).toHaveLength(66); // the 48 topics of the settled chain are gone
    expect(md.ws.symbols.every((s) => s.includes("-24SEP27-"))).toBe(true);
    const last = socket(OPTION_URL).sentJson().at(-1) as { op: string; args: string[] };
    expect(last.op).toBe("unsubscribe");
    expect(last.args).toHaveLength(48);
    expect(md.unwatch("BTC", "2027-01-08")).toEqual([]); // the gateway's later unwatch finds nothing left to drop
    const sent = socket(OPTION_URL).sentJson().length;
    await md.load(); // nothing has left the list since: nothing is sent
    expect(socket(OPTION_URL).sentJson()).toHaveLength(sent);
  });

  it("a subscribed perpetual keeps ticking while the list is read again, and its state survives a push that came before it was listed", async () => {
    const { md } = make({ underlyings: ["BTC"] });
    const LINEAR = linearStreamOf(OPTION_URL);
    md.start();
    md.subscribeSymbols(["BTCUSDT"]); // asked before the first load: the perpetual is not known yet
    socket(LINEAR).simulateOpen();
    socket(LINEAR).simulateMessage(frames.linear[0]); // the snapshot arrives first
    expect(md.quote("BTCUSDT")).toBeUndefined();
    await md.load();
    socket(LINEAR).simulateMessage(frames.linear[1]); // a delta with the book only: the snapshot's mark and index were kept
    expect(md.quote("BTCUSDT")).toMatchObject({ mark: "45561", spot: "45580.21", bid: "45565.8" });

    // during a refresh the perpetual stays known until the venue has answered for it
    let release: (() => void) | undefined;
    const original = md.rest.getPerpetual.bind(md.rest);
    vi.spyOn(md.rest, "getPerpetual").mockImplementationOnce(async (coin) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return original(coin);
    });
    const loading = md.load();
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(md.instrument("BTCUSDT")?.kind).toBe("perpetual");
    socket(LINEAR).simulateMessage(frames.linear[2]); // a new index, mid-refresh
    expect(md.quote("BTCUSDT")?.spot).toBe("45584.81");
    release?.();
    await loading;
    expect(md.instrument("BTCUSDT")?.kind).toBe("perpetual");
  });

  it("a coin without a perpetual has none, and a failure that is no Error is still reported as one", async () => {
    const none: FetchLike = (input, init) => {
      const url = new URL(input);
      if (url.searchParams.get("category") === "linear") return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(NONE)) });
      return fetchFixtures(input, init);
    };
    const { md, errors } = make({ fetch: none, underlyings: ["BTC", "ETH"] });
    vi.spyOn(md.rest, "getPerpetual").mockRejectedValueOnce("socket hang up"); // BTC: the transport may reject with anything
    await md.load();
    expect(md.instrument("BTCUSDT")).toBeUndefined();
    expect(md.instrument("ETHUSDT")).toBeUndefined(); // listed nothing: no perpetual, no error
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect((errors[0] as Error).message).toBe("socket hang up");
  });

  it("passes socket errors and lifecycle changes on, and uses the real clock when none is injected", async () => {
    const md = new BybitMarketData({ restUrl: "https://api.bybit.example", wsUrl: OPTION_URL, fetch: fetchFixtures, WebSocket: FakeWebSocket, underlyings: ["XAUT"], heartbeatMs: 0, backoff: { initialMs: 10 } });
    const errors: unknown[] = [];
    const statuses: unknown[] = [];
    md.on("error", (e) => errors.push(e));
    md.on("status", (s) => statuses.push(s));
    const before = Date.now();
    await md.load();
    expect(md.quote("XAUT-29JAN27-3600-C-USDT")?.receivedAt).toBeGreaterThanOrEqual(before);
    md.start();
    socket(OPTION_URL).simulateOpen();
    expect(statuses).toHaveLength(1);
    socket(OPTION_URL).simulateMessage("not json");
    expect(errors).toHaveLength(1);
    socket(OPTION_URL).simulateClose(1006, "dropped");
    expect(statuses.length).toBeGreaterThanOrEqual(3); // close and reconnect
    vi.advanceTimersByTime(10);
    expect(FakeWebSocket.instances).toHaveLength(2); // the injected backoff was used
    md.stop();
  });
});
