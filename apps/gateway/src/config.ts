/**
 * Gateway environment, validated with Zod at boot (rule: validate every boundary, env included).
 * Empty strings are treated as unset so an `.env` line such as `REDIS_URL=` means "no Redis".
 * The Delta endpoints are public market data and default to Delta Exchange India; nothing here is a secret.
 */
import { MAX_TOPICS_PER_MESSAGE, VENUES, Venue } from "@hapiecoin/schema";
import { z } from "zod";

export const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const GatewayEnv = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /** TCP port for HTTP (`/healthz`, `/metrics`) and the WebSocket upgrade; 0 picks a free port (tests). */
  GATEWAY_PORT: z.coerce.number().int().min(0).max(65535).default(3002),
  GATEWAY_HOST: z.string().min(1).default("0.0.0.0"),
  DELTA_REST_URL: z.url({ protocol: /^https?$/ }).default("https://api.india.delta.exchange"),
  DELTA_WS_URL: z.url({ protocol: /^wss?$/ }).default("wss://socket.india.delta.exchange"),
  /** "v2/ticker" (verbose, what the original site uses) or "ticker" (compact public endpoint). */
  DELTA_WS_CHANNEL: z.enum(["v2/ticker", "ticker"]).default("v2/ticker"),
  /** ADR-067: Deribit public endpoints (data-only, no key). */
  DERIBIT_REST_URL: z.url({ protocol: /^https?$/ }).default("https://www.deribit.com/api/v2"),
  DERIBIT_WS_URL: z.url({ protocol: /^wss?$/ }).default("wss://www.deribit.com/ws/api/v2"),
  /** Ticker aggregation on the Deribit socket: every 100 ms or every 2 s. */
  DERIBIT_WS_INTERVAL: z.enum(["100ms", "agg2"]).default("100ms"),
  /**
   * ADR-170: Bybit's PUBLIC endpoints (no key), the market data of the CoinSwitch preview venue. Read only when
   * GATEWAY_VENUES lists coinswitch. The option stream carries the chain, the linear stream the perpetual's index.
   */
  BYBIT_REST_URL: z.url({ protocol: /^https?$/ }).default("https://api.bybit.com"),
  BYBIT_WS_URL: z.url({ protocol: /^wss?$/ }).default("wss://stream.bybit.com/v5/public/option"),
  BYBIT_LINEAR_WS_URL: z.url({ protocol: /^wss?$/ }).default("wss://stream.bybit.com/v5/public/linear"),
  /** Venues this gateway opens a feed for, comma-separated schema ids; the default venue is always included. */
  GATEWAY_VENUES: z
    .string()
    .default("delta_india")
    .transform((raw, ctx) => {
      const ids = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
      const out: Venue[] = [];
      for (const id of ids) {
        const parsed = Venue.safeParse(id);
        if (!parsed.success) {
          ctx.addIssue({ code: "custom", message: `unknown venue ${id}` });
          continue;
        }
        if (!out.includes(parsed.data)) out.push(parsed.data);
      }
      if (!out.includes(VENUES[0])) out.unshift(VENUES[0]);
      return out;
    }),
  /** When set, frames fan out through Redis pub/sub so several gateway processes share one feed. */
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).optional(),
  /** Browser origin allowed to open sockets (plus localhost outside production). */
  WEB_URL: z.url({ protocol: /^https?$/ }).default("http://localhost:3000"),
  /** Delta ticks are batched per topic and flushed at this interval. */
  COALESCE_MS: z.coerce.number().int().min(10).max(5_000).default(250),
  MAX_TOPICS_PER_CONN: z.coerce.number().int().min(1).max(MAX_TOPICS_PER_MESSAGE).default(50),
  /** Upstream Delta subscriptions for a topic are kept this long after its last client leaves. */
  UNSUBSCRIBE_GRACE_MS: z.coerce.number().int().min(0).default(30_000),
  /** Instrument list refresh interval (new expiries appear daily); 0 disables. */
  INSTRUMENT_REFRESH_MS: z.coerce.number().int().min(0).default(300_000),
  /** Per-connection send buffer above which coalesced frames are dropped until it drains. */
  MAX_BUFFERED_BYTES: z.coerce.number().int().min(1_024).default(1_048_576),
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  /** ADR-062: auto = take the feed lease when it is free; follower = never run the upstream feed (fan-out only). */
  GATEWAY_ROLE: z.enum(["auto", "follower"]).default("auto"),
  /** Feed lease length; a dead leader is replaced within this time. */
  LEADER_TTL_MS: z.coerce.number().int().min(3_000).default(15_000),
  /** How often the leader re-reads the topics other gateways hold, and followers re-lease theirs. */
  HOLD_SYNC_MS: z.coerce.number().int().min(250).default(2_000),
  /** Label for this replica in logs and the registry; a host:pid:random suffix is always appended, so replicas never collide. */
  GATEWAY_INSTANCE_ID: z.string().min(1).optional(),
  /** When set, GET /metrics requires `Authorization: Bearer <token>` (GAPS #30). */
  METRICS_TOKEN: z.string().min(8).optional(),
  /** ADR-081: the error tracker's DSN (Sentry envelope protocol); unset = no error tracking. */
  ERROR_SINK_DSN: z.url().optional(),
  /** ADR-081: the deployed version stamped on every error event. */
  RELEASE: z.string().min(1).max(64).optional(),
  /** Open WebSocket connections allowed per client address; extra ones are closed with 1013 (GAPS #30). */
  MAX_CONNECTIONS_PER_IP: z.coerce.number().int().min(1).default(20),
}).refine((c) => c.HOLD_SYNC_MS * 3 <= c.LEADER_TTL_MS, { message: "HOLD_SYNC_MS must be at most a third of LEADER_TTL_MS, or follower holds lapse between heartbeats", path: ["HOLD_SYNC_MS"] });
export type GatewayConfig = z.infer<typeof GatewayEnv>;

export class ConfigError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`Invalid gateway environment:\n  ${issues.join("\n  ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** Parse `env` (default `process.env`) into a GatewayConfig; throws ConfigError listing every problem. */
export function loadConfig(env: Record<string, string | undefined> = process.env): GatewayConfig {
  const input: Record<string, string> = {};
  for (const key of Object.keys(GatewayEnv.shape)) {
    const value = env[key];
    if (value !== undefined && value !== "") input[key] = value;
  }
  const parsed = GatewayEnv.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`),
    );
  }
  return parsed.data;
}
