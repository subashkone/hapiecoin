import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VenueSchemaError, VenueWsError } from "../errors.js";
import { FakeWebSocket } from "../test-support/fake-ws.js";
import { loadBybitWsFrames } from "../test-support/fixtures.js";
import { BYBIT_HEARTBEAT_TIMEOUT_MS, BYBIT_MAX_TOPICS, BYBIT_PING_MS, BYBIT_TOPICS_PER_REQUEST, BybitWsClient, type BybitWsClientOptions } from "./ws.js";

const URL = "wss://stream.example.test/v5/public/option";
const NAMES = ["BTC-8JAN27-46000-C-USDT", "BTC-8JAN27-46000-P-USDT"];
const frames = loadBybitWsFrames();

interface Recorded {
  open: unknown[];
  close: unknown[];
  error: unknown[];
  reconnect: unknown[];
  ticker: unknown[];
  subscriptions: unknown[];
  pong: unknown[];
}

function make(options: Partial<BybitWsClientOptions> = {}) {
  const client = new BybitWsClient({ url: URL, WebSocket: FakeWebSocket, ...options });
  const events: Recorded = { open: [], close: [], error: [], reconnect: [], ticker: [], subscriptions: [], pong: [] };
  for (const name of Object.keys(events) as (keyof Recorded)[]) client.on(name as "open", (payload) => events[name].push(payload));
  return { client, events };
}

const sent = () => FakeWebSocket.last.sentJson() as { op: string; args?: string[] }[];

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.reset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("HC-SH-150 [VENUES] the option socket subscribes, pings, resubscribes after a reconnect and stops at 2,000 topics", () => {
  it("queues subscriptions until open, then sends one subscribe with the ticker topics; only new symbols go out later", () => {
    const { client } = make();
    expect(client.subscribe(NAMES)).toEqual(NAMES);
    expect(client.subscribe(NAMES)).toEqual([]);
    client.connect();
    expect(FakeWebSocket.last.url).toBe(URL);
    FakeWebSocket.last.simulateOpen();
    expect(sent()).toEqual([{ op: "subscribe", args: ["tickers.BTC-8JAN27-46000-C-USDT", "tickers.BTC-8JAN27-46000-P-USDT"] }]);
    expect(client.symbols).toEqual(NAMES);
    expect(client.subscribe([...NAMES, "ETH-8JAN27-1500-C-USDT"])).toEqual(["ETH-8JAN27-1500-C-USDT"]);
    expect(sent().at(-1)).toEqual({ op: "subscribe", args: ["tickers.ETH-8JAN27-1500-C-USDT"] });
    expect(client.unsubscribe(["BTC-8JAN27-46000-C-USDT", "never-subscribed"])).toEqual(["BTC-8JAN27-46000-C-USDT"]);
    expect(sent().at(-1)).toEqual({ op: "unsubscribe", args: ["tickers.BTC-8JAN27-46000-C-USDT"] });
    const before = sent().length;
    expect(client.unsubscribe(["never-subscribed"])).toEqual([]);
    expect(sent()).toHaveLength(before); // nothing to say, nothing sent
  });

  it("opens with nothing to subscribe and sends no subscribe at all", () => {
    const { client } = make();
    client.connect();
    FakeWebSocket.last.simulateOpen();
    expect(sent()).toEqual([]);
  });

  it("splits a large subscription into requests of 200 topics", () => {
    const { client } = make();
    client.connect();
    FakeWebSocket.last.simulateOpen();
    const many = Array.from({ length: 450 }, (_, i) => `BTC-8JAN27-${i}-C-USDT`);
    client.subscribe(many);
    const requests = sent();
    expect(requests.map((r) => r.args?.length)).toEqual([BYBIT_TOPICS_PER_REQUEST, BYBIT_TOPICS_PER_REQUEST, 50]);
    expect(requests.every((r) => JSON.stringify(r.args).length < 21_000)).toBe(true);
  });

  it("stops at the connection's limit: what is over it is left out and reported once, never sent", () => {
    const { client, events } = make({ maxTopics: 3 });
    client.connect();
    FakeWebSocket.last.simulateOpen();
    expect(client.subscribe(["a", "b", "c", "d", "e"])).toEqual(["a", "b", "c"]);
    expect(client.symbols).toEqual(["a", "b", "c"]);
    expect(sent()).toEqual([{ op: "subscribe", args: ["tickers.a", "tickers.b", "tickers.c"] }]);
    expect(events.error).toHaveLength(1);
    expect(events.error[0]).toBeInstanceOf(VenueWsError);
    expect((events.error[0] as Error).message).toContain("limit of 3 topics: 2 left unsubscribed");
    client.unsubscribe(["a"]);
    expect(client.subscribe(["d"])).toEqual(["d"]); // room again
    expect(make().client.maxTopics).toBe(BYBIT_MAX_TOPICS);
  });

  it("pings every 20 seconds while open, and stops when the socket closes for any reason", () => {
    const { client, events } = make();
    client.connect();
    FakeWebSocket.last.simulateOpen();
    vi.advanceTimersByTime(BYBIT_PING_MS * 2);
    expect(sent()).toEqual([{ op: "ping" }, { op: "ping" }]);
    FakeWebSocket.last.simulateMessage(frames.option[2]); // { op: "pong" } on the option stream
    FakeWebSocket.last.simulateMessage({ success: true, ret_msg: "pong", conn_id: "x", op: "ping" }); // the linear stream's pong
    expect(events.pong).toHaveLength(2);
    const first = FakeWebSocket.last;
    first.simulateClose(1006, "dropped");
    expect(vi.getTimerCount()).toBe(1); // only the reconnect is armed: the ping timer went with the socket
    vi.advanceTimersByTime(900);
    expect(first.sent).toHaveLength(2); // no ping into a dead socket
    client.close();
    expect(vi.getTimerCount()).toBe(0); // closed for good: no reconnect, no ping, no watchdog left behind
    vi.advanceTimersByTime(BYBIT_PING_MS * 3);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // the client's own close of an open socket stops the ping as well
    const again = make();
    again.client.connect();
    FakeWebSocket.last.simulateOpen();
    expect(vi.getTimerCount()).toBe(2); // the ping and the liveness watchdog
    again.client.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends no ping when the interval is 0, and closing before any open is harmless", () => {
    const { client } = make({ pingMs: 0 });
    client.close();
    client.connect();
    FakeWebSocket.last.simulateOpen();
    vi.advanceTimersByTime(BYBIT_PING_MS * 3);
    expect(sent()).toEqual([]);
  });

  it("resubscribes everything it holds after a reconnect, and starts the ping again", () => {
    const { client, events } = make();
    client.subscribe(NAMES);
    client.connect();
    FakeWebSocket.last.simulateOpen();
    FakeWebSocket.last.simulateClose(1006, "dropped");
    expect(events.reconnect).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last.simulateOpen();
    expect(sent()).toEqual([{ op: "subscribe", args: NAMES.map((n) => `tickers.${n}`) }]);
    vi.advanceTimersByTime(BYBIT_PING_MS);
    expect(sent().at(-1)).toEqual({ op: "ping" });
  });

  it("drops a connection that has gone silent for 45 seconds and reconnects", () => {
    const { client, events } = make({ pingMs: 0 });
    client.connect();
    FakeWebSocket.last.simulateOpen();
    vi.advanceTimersByTime(BYBIT_HEARTBEAT_TIMEOUT_MS);
    expect(events.error).toHaveLength(1);
    expect(events.reconnect).toHaveLength(1);
  });

  it("emits a ticker push with its symbol, kind and time; the payload is passed on as received", () => {
    const { client, events } = make();
    client.connect();
    FakeWebSocket.last.simulateOpen();
    FakeWebSocket.last.simulateMessage(frames.option[0]);
    FakeWebSocket.last.simulateMessage(frames.linear[1]);
    FakeWebSocket.last.simulateMessage({ topic: "tickers.BTCUSDT", type: "delta", data: { symbol: "BTCUSDT" } }); // no time on the push
    FakeWebSocket.last.simulateMessage({ topic: "orderbook.25.BTCUSDT", type: "snapshot", ts: 1, data: {} }); // another topic: not ours
    expect(events.ticker).toHaveLength(3);
    expect(events.ticker[0]).toMatchObject({ symbol: "BTC-24SEP27-135000-C-USDT", type: "snapshot", ts: 1797825880183 });
    expect((events.ticker[0] as { data: { markPrice: string } }).data.markPrice).toBe("254.56888255");
    expect(events.ticker[1]).toMatchObject({ symbol: "BTCUSDT", type: "delta", ts: 1797825881244 });
    expect(events.ticker[2]).toMatchObject({ symbol: "BTCUSDT", type: "delta", ts: null });
  });

  it("reports the topics the server took and refused, a refused request, and a frame that is not JSON", () => {
    const { client, events } = make();
    client.connect();
    FakeWebSocket.last.simulateOpen();
    FakeWebSocket.last.simulateMessage(frames.option[1]); // COMMAND_RESP with one accepted topic
    expect(events.subscriptions).toEqual([{ accepted: ["tickers.BTC-24SEP27-135000-C-USDT"], refused: [] }]);
    expect(events.error).toHaveLength(0);
    FakeWebSocket.last.simulateMessage({ success: true, type: "COMMAND_RESP", data: { failTopics: ["tickers.NOPE"] } });
    expect(events.subscriptions.at(-1)).toEqual({ accepted: [], refused: ["tickers.NOPE"] });
    expect((events.error[0] as Error).message).toBe("Bybit refused a request: tickers.NOPE");
    FakeWebSocket.last.simulateMessage({ success: false, ret_msg: "error:handler not found", op: "subscribe" });
    expect(events.error[1]).toBeInstanceOf(VenueWsError);
    expect((events.error[1] as Error).message).toBe("Bybit refused a subscribe: error:handler not found");
    FakeWebSocket.last.simulateMessage({ success: false });
    expect((events.error[2] as Error).message).toBe("Bybit refused a request: no reason given");
    FakeWebSocket.last.simulateMessage({ success: true, ret_msg: "", op: "subscribe" }); // the linear stream's plain acknowledgement
    FakeWebSocket.last.simulateMessage([1, 2, 3]); // not a frame we consume
    expect(events.error).toHaveLength(3);
    expect(events.subscriptions).toHaveLength(2);
    FakeWebSocket.last.simulateMessage("not json");
    expect(events.error[3]).toBeInstanceOf(VenueSchemaError);
  });
});
