/**
 * Bybit V5 PUBLIC WebSocket (verified live on 21 Dec 2026 and against bybit-exchange.github.io/docs/v5/ws/connect):
 * - one stream per category: wss://stream.bybit.com/v5/public/option and …/public/linear;
 * - `{ op: "subscribe", args: ["tickers.<symbol>", ...] }`; pushes are `{ topic, type, ts, data }`. An option ticker is
 *   always a full `snapshot` (every 300 ms); a linear ticker is a `snapshot` followed by `delta` pushes that carry
 *   only the fields that changed;
 * - the client sends `{ op: "ping" }` every 20 s and the server answers with a pong;
 * - one connection takes at most 2,000 option topics, and the `args` of one request at most 21,000 characters.
 * No key is sent: these streams are market data only. The liveness watchdog of ReconnectingSocket covers a silent server.
 */
import { VenueSchemaError, VenueWsError } from "../errors.js";
import type { BaseSocketEvents, ReconnectingSocketOptions } from "../ws/reconnecting.js";
import { ReconnectingSocket } from "../ws/reconnecting.js";
import { RawWsPush, RawWsReply } from "./raw.js";

/** The docs' recommended ping interval. */
export const BYBIT_PING_MS = 20_000;
/** Pongs arrive every 20 s even with nothing subscribed; silence for this long means the connection is dead. */
export const BYBIT_HEARTBEAT_TIMEOUT_MS = 45_000;
/** "Options can input up to 2000 args for a single connection". */
export const BYBIT_MAX_TOPICS = 2_000;
/** Topics per request: 200 × about 40 characters stays far under the 21,000 characters one `args` array may hold. */
export const BYBIT_TOPICS_PER_REQUEST = 200;

const SOURCE = "bybit";
const TOPIC = "tickers.";

export interface BybitWsClientOptions extends ReconnectingSocketOptions {
  /** The most symbols this connection subscribes (default 2,000, the option stream's limit). */
  maxTopics?: number | undefined;
  /** Ping interval in ms (default 20 s); 0 sends none. */
  pingMs?: number | undefined;
}

export interface BybitWsEvents extends BaseSocketEvents {
  /** A ticker push: the symbol, whether it is whole or partial, the venue's time, and the payload as received. */
  ticker: { symbol: string; type: "snapshot" | "delta"; ts: number | null; data: unknown };
  /** The topics the server accepted and refused for a subscription (the option stream names them). */
  subscriptions: { accepted: string[]; refused: string[] };
  /** The server answered a ping. */
  pong: undefined;
}

export class BybitWsClient extends ReconnectingSocket<BybitWsEvents> {
  readonly maxTopics: number;
  private readonly pingMs: number;
  private readonly wanted = new Set<string>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: BybitWsClientOptions) {
    super({ ...options, heartbeatMs: options.heartbeatMs ?? BYBIT_HEARTBEAT_TIMEOUT_MS });
    this.maxTopics = options.maxTopics ?? BYBIT_MAX_TOPICS;
    this.pingMs = options.pingMs ?? BYBIT_PING_MS;
    // every close (a drop, a stale socket, the client's own) stops the ping; the next open starts it again
    this.on("close", () => this.stopPing());
  }

  /** Current symbol set (sorted copy). */
  get symbols(): string[] {
    return [...this.wanted].sort();
  }

  /**
   * Add symbols; only new ones are sent, in requests of 200. Returns the ones added. Symbols beyond the connection's
   * limit are left out and reported as one error, never sent: the venue would refuse them and may drop the connection.
   */
  subscribe(symbols: readonly string[]): string[] {
    const added: string[] = [];
    let refused = 0;
    for (const symbol of symbols) {
      if (this.wanted.has(symbol)) continue;
      if (this.wanted.size >= this.maxTopics) {
        refused += 1;
        continue;
      }
      this.wanted.add(symbol);
      added.push(symbol);
    }
    if (refused > 0) this.emit("error", new VenueWsError(`Bybit stream ${this.url} is at its limit of ${this.maxTopics} topics: ${refused} left unsubscribed`, { refused }));
    this.request("subscribe", added);
    return added;
  }

  /** Remove symbols; returns the ones that were subscribed. */
  unsubscribe(symbols: readonly string[]): string[] {
    const removed: string[] = [];
    for (const symbol of symbols) if (this.wanted.delete(symbol)) removed.push(symbol);
    this.request("unsubscribe", removed);
    return removed;
  }

  override close(): void {
    this.stopPing();
    super.close();
  }

  /** Sends only on an open socket; what was asked while closed is replayed by onSocketOpen. */
  private request(op: "subscribe" | "unsubscribe", symbols: readonly string[]): void {
    if (!this.isOpen) return;
    for (let i = 0; i < symbols.length; i += BYBIT_TOPICS_PER_REQUEST) {
      this.send({ op, args: symbols.slice(i, i + BYBIT_TOPICS_PER_REQUEST).map((s) => `${TOPIC}${s}`) });
    }
  }

  private stopPing(): void {
    if (this.pingTimer === null) return;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  protected onSocketOpen(): void {
    this.stopPing();
    if (this.pingMs > 0) this.pingTimer = setInterval(() => this.send({ op: "ping" }), this.pingMs);
    this.request("subscribe", [...this.wanted]);
  }

  protected onSocketMessage(data: string): void {
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      this.emit("error", new VenueSchemaError(SOURCE, "ws frame", [`frame is not JSON: ${data.slice(0, 120)}`]));
      return;
    }
    const push = RawWsPush.safeParse(json);
    if (push.success) {
      if (push.data.topic.startsWith(TOPIC)) this.emit("ticker", { symbol: push.data.topic.slice(TOPIC.length), type: push.data.type, ts: push.data.ts ?? null, data: push.data.data });
      return;
    }
    const reply = RawWsReply.safeParse(json);
    if (!reply.success) return; // not a frame we consume
    this.handleReply(reply.data);
  }

  private handleReply(reply: RawWsReply): void {
    if (reply.op === "pong" || reply.ret_msg === "pong") {
      this.emit("pong", undefined);
      return;
    }
    const refused = reply.data?.failTopics ?? [];
    if (reply.success === false || refused.length > 0) {
      this.emit("error", new VenueWsError(`Bybit refused a ${reply.op ?? "request"}: ${reply.ret_msg ?? (refused.join(", ") || "no reason given")}`, reply));
    }
    if (reply.data) this.emit("subscriptions", { accepted: reply.data.successTopics ?? [], refused });
  }
}
