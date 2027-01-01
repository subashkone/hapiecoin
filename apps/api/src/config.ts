/**
 * Environment configuration (Zod-validated, ADR-004 "validate every external boundary").
 *
 * - Secrets that are missing in development/test are generated per process with a warning so the
 *   API boots without a .env (the repo-root .env is loaded by src/env-file.ts when present); in production they are required.
 * - Trading safety rule 2: live Delta keys must be absent when NODE_ENV=test. Boot throws otherwise.
 */
import { createHash, randomBytes } from "node:crypto";
import { VENUES, type Venue } from "@hapiecoin/schema";
import { DEFAULT_VENUE, type VenueCore, listVenueCores, parseVenueList } from "@hapiecoin/venues/core";
import { z } from "zod";

const NodeEnv = z.enum(["development", "test", "production"]);
export type NodeEnv = z.infer<typeof NodeEnv>;

/** Base64 string that decodes to exactly 32 bytes (AES-256 key). */
const Base64Key32 = z
  .string()
  .refine((v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 32, {
    message: "expected a base64 string that decodes to 32 bytes",
  });

/**
 * An address that is a scheme and a host and nothing more (ADR-179). The account reader signs the path it asks and
 * appends it to this address: a path, a query or a sign-in part here would make an address that is not the one signed.
 */
function isBareOrigin(value: string): boolean {
  if (!URL.canParse(value)) return true; // not an address at all: z.url() says so, in its own words
  // what was typed, less one closing slash and in lower case, must BE the origin: a bare "?" or "#" and a backslash parse to an empty part and are caught here
  return value.replace(/\/$/, "").toLowerCase() === new URL(value).origin;
}

const RawEnv = z.object({
  NODE_ENV: NodeEnv.default("development"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.url().optional(),
  REDIS_URL: z.url().optional(),
  BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters").optional(),
  /**
   * Public origin auth URLs are built from (OAuth callbacks, docs link). Defaults to WEB_URL because the
   * browser reaches the API through the web origin's `/v1/*` rewrite (ADR-018/019): a callback on the API
   * origin would set the session cookie where the web app never reads it.
   */
  BETTER_AUTH_URL: z.url().optional(),
  WEB_URL: z.url().default("http://localhost:3000"),
  /**
   * Peers whose `cf-connecting-ip` / `x-forwarded-for` / `x-real-ip` headers are believed (comma separated
   * socket addresses, or `*` to trust every peer, for local development behind the Next.js proxy only).
   * Unset: the socket address is the client IP and forwarded headers are ignored (ADR-019).
   */
  TRUSTED_PROXY_IPS: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  RESEND_API_KEY: z.string().min(1).optional(),
  /** Telegram bot token for alert delivery (ADR-057); absent = the channel is not offered. */
  TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  RAZORPAY_KEY_ID: z.string().min(1).optional(),
  RAZORPAY_KEY_SECRET: z.string().min(1).optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().min(1).optional(),
  INVOICE_SELLER_NAME: z.string().min(1).default("HapieCoin"),
  INVOICE_SELLER_ADDRESS: z.string().min(1).default("Address on file · India"),
  INVOICE_SELLER_GSTIN: z.string().min(1).default("GSTIN pending"),
  INVOICE_SELLER_EMAIL: z.string().min(3).default("billing@hapiecoin.com"),
  EMAIL_FROM: z.string().min(3).default("HapieCoin <no-reply@hapiecoin.com>"),
  CREDENTIALS_ENC_KEY: Base64Key32.optional(),
  /** Comma-separated previous keys still allowed to open old records after a rotation (ADR-054); each base64, 32 bytes. */
  CREDENTIALS_ENC_KEYS_PREVIOUS: z.string().optional(),
  DELTA_REST_URL: z.url().default("https://api.india.delta.exchange"),
  /** Deribit public REST (ADR-067, data-only); read only when API_VENUES lists deribit. */
  DERIBIT_REST_URL: z.url().default("https://www.deribit.com/api/v2"),
  /** ADR-170: Bybit's public REST (no key), the market data of the CoinSwitch preview venue; read only when API_VENUES lists coinswitch. */
  BYBIT_REST_URL: z.url().default("https://api.bybit.com"),
  /** Venues whose public market data this API reads (IV snapshots, settlement spot, rule ticks), comma-separated (ADR-070). */
  API_VENUES: z.string().default("delta_india"),
  /**
   * ADR-175 (HC-TR-352): the trading venues other than Delta Exchange India that may place live orders, comma-separated.
   * Empty by default: a venue that is not named gets no trading client, so no order can be built for it. Never set it
   * without the owner's word.
   */
  LIVE_TRADING_VENUES: z.string().default(""),
  /**
   * ADR-179 (HC-TR-361): the venues whose accounts may be READ with a trader's own key (balance and positions; no order
   * is possible on them), comma-separated. Empty by default: a venue that is not named gets no account reader, so no
   * key can be connected for it and no request ever reaches its account API. Never set it without the owner's word.
   */
  ACCOUNT_READ_VENUES: z.string().default(""),
  /**
   * ADR-181 (HC-TR-368): the venues to which an admin may send single orders of the smallest size through the
   * venue's order port, comma-separated. Empty by default: a venue that is not named gets no order port, so no order
   * can be built for it. It is NOT live trading (see LIVE_TRADING_VENUES): no strategy goes live on such a venue.
   * THERE IS NO TEST ENVIRONMENT BEHIND IT: an order sent this way is an order for real money. Never set it without
   * the owner's word.
   */
  PREVIEW_ORDER_VENUES: z.string().default(""),
  /** ADR-181: the most one such order may cost (price times size, in the venue's quote currency). */
  PREVIEW_ORDER_MAX_PREMIUM: z.coerce.number().min(0.01).max(1000).default(10),
  /**
   * ADR-181: how long after an order was last sent "not listed" is not believed, so that it is neither sent again
   * nor settled. A setting of this path's own, apart from TRADING_LOST_ANSWER_GRACE_MS (ADR-176): that one is
   * Delta's to tune, and this exchange has no test environment. At least half a minute wherever orders are switched on, a server under test apart.
   */
  PREVIEW_ORDER_GRACE_MS: z.coerce.number().int().min(0).max(3_600_000).default(60_000),
  /** ADR-181: how many such orders one user may send in a day (UTC). */
  PREVIEW_ORDER_MAX_PER_DAY: z.coerce.number().int().min(1).max(100).default(10),
  /** ADR-179: CoinSwitch's own API, asked only by the account reader and only when ACCOUNT_READ_VENUES names coinswitch. There is no test environment: this address serves real accounts. */
  COINSWITCH_ACCOUNT_URL: z.url().refine(isBareOrigin, "must be an address with no path, query, fragment or sign-in part").default("https://dma.coinswitch.co"),
  /** Egress IP users must whitelist at the exchange (HC-SH-036). Placeholder until the production egress is fixed. */
  EGRESS_IP: z.ipv4().default("172.236.179.136"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).optional(),
  /** ADR-081: the error tracker's DSN (Sentry envelope protocol: Sentry, GlitchTip, Bugsink); unset = no error tracking. */
  ERROR_SINK_DSN: z.url().optional(),
  /** ADR-081: when set, GET /metrics requires `Authorization: Bearer <token>` (the gateway's rule, GAPS #30). */
  METRICS_TOKEN: z.string().min(8).optional(),
  /** ADR-081: the deployed version (git SHA or tag) stamped on every error event. */
  RELEASE: z.string().min(1).max(64).optional(),
  /** Persistent PGlite directory for development (in-memory when unset). */
  PGLITE_DATA_DIR: z.string().min(1).optional(),
  // Read only for the trading-safety guard; the API never uses live keys itself.
  /** Base URL for every private (signed) call: credential checks and orders. Testnet for Phase 3 (ADR-025). */
  DELTA_TRADING_REST_URL: z.url().optional(),
  /** Global kill switch: "1" / "true" refuses every live placement (ADR-025). */
  TRADING_DISABLED: z.string().optional(),
  /**
   * ADR-148 (HC-TR-299): whether Autopilot may enter a trade with real orders for a trader who signed a mandate.
   * "off" (the default) keeps it on paper for everyone. "testnet" allows it only while the trading host is one of the
   * exchange's NAMED testnet hosts: the config refuses to load with "testnet" against any other host (the real exchange,
   * a proxy, an IP). There is no value that allows production.
   */
  AUTOPILOT_LIVE: z.enum(["off", "testnet"]).default("off"),
  TRADING_MAX_NOTIONAL_USD: z.coerce.number().positive().default(100_000),
  TRADING_MAX_LEGS: z.coerce.number().int().min(1).max(10).default(10),
  TRADING_MARK_BAND_PCT: z.coerce.number().min(0).max(50).default(5),
  /** Background reconciliation of pending venue orders, ms (ADR-029). */
  TRADING_RECONCILE_MS: z.coerce.number().int().min(1000).default(15_000),
  /** How old the last send of an order whose answer was lost must be before "the exchange lists no such order" is believed (ADR-176). */
  TRADING_LOST_ANSWER_GRACE_MS: z.coerce.number().int().min(0).default(60_000),
  /** IV history snapshot interval (ADR-056); 0 disables the snapshotter (tests, a second API replica). */
  IV_SNAPSHOT_MS: z.coerce.number().int().min(0).default(300_000),
  /** ADR-084: milliseconds between the day P&L writer's passes (today's point for every live strategy); 0 = off. */
  DAY_PNL_MS: z.coerce.number().int().min(0).default(300_000),
  /** Expiry settlement pass interval (ADR-059 §2.4); 0 disables the settler. */
  SETTLEMENT_MS: z.coerce.number().int().min(0).default(60_000),
  /** Stop / target rules tick (ADR-059 §2.3): the public marks are read this often; 0 disables the engine. */
  RULES_TICK_MS: z.coerce.number().int().min(0).default(2_000),
  /** Fills re-read per account for the verified P&L (ADR-073); 0 turns the job off (the Refresh button still reads). */
  FILLS_INGEST_MS: z.coerce.number().int().min(0).default(300_000),
  /** ADR-098: how far back the chain history backfill reconstructs end-of-day chains from the venue's candles; 0 turns the job off. */
  CHAIN_HISTORY_DAYS: z.coerce.number().int().min(0).max(400).default(365),
  /** ADR-101: how often the playbook records are brought up to the latest recorded day (ms); 0 turns the job off. */
  PLAYBOOK_RECORDS_MS: z.coerce.number().int().min(0).default(6 * 3_600_000),
  /** ADR-102: Telegram messages per user per UTC day for new playbook proposals; 0 turns delivery off (detection still runs). */
  PROPOSALS_TELEGRAM_CAP: z.coerce.number().int().min(0).default(3),
  /** Cap on any request body, bytes (GAPS #70, ADR-061); the banner image upload keeps its own 5 MB. */
  API_BODY_LIMIT_BYTES: z.coerce.number().int().min(1024).default(1_048_576),
  /** Order-route budget per signed-in user per minute: live place, retry, batch, positions exit (GAPS #70). */
  ORDER_RATE_MAX_PER_MIN: z.coerce.number().int().min(1).max(1000).default(20),
  /** ADR-062: leader = run the background jobs while holding the Redis lease; always = run unconditionally; off = HTTP only. */
  API_JOBS_ROLE: z.enum(["leader", "always", "off"]).default("leader"),
  /** Jobs lease length; a dead leader is replaced within this time. */
  LEADER_TTL_MS: z.coerce.number().int().min(3_000).default(15_000),
  DELTA_API_KEY: z.string().optional(),
  DELTA_API_SECRET: z.string().optional(),
});

export interface Config {
  nodeEnv: NodeEnv;
  isProd: boolean;
  isDev: boolean;
  isTest: boolean;
  apiPort: number;
  databaseUrl: string | undefined;
  redisUrl: string | undefined;
  betterAuthSecret: string;
  betterAuthUrl: string;
  webUrl: string;
  /** Socket addresses allowed to set the client-IP headers; `["*"]` trusts every peer. */
  trustedProxyIps: string[];
  google: { clientId: string; clientSecret: string } | undefined;
  resendApiKey: string | undefined;
  telegramBotToken: string | undefined;
  emailFrom: string;
  /** Razorpay test or live keys (ADR-034); undefined = checkout answers 503. Values never leave the process. */
  razorpay: { keyId: string; keySecret: string; webhookSecret: string | undefined } | undefined;
  invoiceSeller: { name: string; address: string; gstin: string; email: string };
  /** 32-byte AES-256-GCM key for exchange credentials at rest. */
  credentialsEncKey: Buffer;
  /** Previous keys (newest first) the vault may still open records with; empty when never rotated (ADR-054). */
  credentialsPrevKeys: Buffer[];
  deltaRestUrl: string;
  deltaTradingRestUrl: string;
  /** HC-SH-138 (ADR-092): "production" only when private calls go to a real exchange host; a testnet, a local mock or a proxy reads "testnet"; shown in the UI. */
  deltaTradingEnv: "testnet" | "production";
  /** The trading host, for the label and the startup log; never a key. */
  deltaTradingHost: string;
  /** Public REST base per venue (ADR-070). */
  venueRestUrls: Record<Venue, string>;
  /** Venues whose public market data the jobs read, in the order given (ADR-070). */
  apiVenues: Venue[];
  /** ADR-175 (HC-TR-352): the trading venues other than the default that get a trading client; empty unless LIVE_TRADING_VENUES names one. */
  liveTradingVenues: Venue[];
  /** ADR-179 (HC-TR-361): the venues that get a read-only account reader; empty unless ACCOUNT_READ_VENUES names one. */
  accountReadVenues: Venue[];
  /** ADR-179: the address a venue's account reader asks; only a venue with a reader has one. */
  accountReadUrls: Partial<Record<Venue, string>>;
  /** ADR-181 (HC-TR-368): the venues that get an order port; empty unless PREVIEW_ORDER_VENUES names one. */
  previewOrderVenues: Venue[];
  /** ADR-181: the limits on a single order sent through an order port. `bandPct`: how far above the best ask a buy may be priced, in percent. */
  previewOrders: { maxPremium: number; maxPerDay: number; bandPct: number; graceMs: number };
  trading: { disabled: boolean; maxNotionalUsd: number; maxLegs: number; markBandPct: number; reconcileMs: number; lostAnswerGraceMs: number };
  /** ADR-148: true only when AUTOPILOT_LIVE is "testnet" and the trading host is a named testnet host. */
  autopilotLive: boolean;
  egressIp: string;
  /** Milliseconds between IV history snapshots; 0 = off (ADR-056). */
  ivSnapshotMs: number;
  /** ADR-084: day P&L writer interval; 0 = off. */
  dayPnlMs: number;
  /** Milliseconds between expiry settlement passes; 0 = off (ADR-059). */
  settlementMs: number;
  /** Milliseconds between stop / target rule ticks; 0 = off (ADR-059 §2.3). */
  rulesTickMs: number;
  fillsIngestMs: number;
  /** ADR-098: days of chain history reconstructed from candles; 0 = job off. */
  chainHistoryDays: number;
  /** ADR-101: playbook records refresh interval, ms; 0 = job off. */
  playbookRecordsMs: number;
  proposalsTelegramCap: number;
  /** Cap on any request body, bytes (GAPS #70). */
  bodyLimitBytes: number;
  /** Order-route budget per user per minute (GAPS #70). */
  orderRateMaxPerMin: number;
  /** ADR-062 background jobs role. */
  jobsRole: "leader" | "always" | "off";
  leaderTtlMs: number;
  logLevel: string;
  pgliteDataDir: string | undefined;
  /** ADR-081: error tracker DSN; undefined = the sink is off. Never logged. */
  errorSinkDsn: string | undefined;
  /** ADR-081: bearer token for GET /metrics; undefined = open (a private network is assumed). */
  metricsToken: string | undefined;
  /** ADR-081: release stamped on error events. */
  release: string | undefined;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Drop empty strings so `GOOGLE_CLIENT_ID=` in .env behaves like "unset". */
function stripEmpty(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string" && v.trim() !== "") out[k] = v;
  }
  return out;
}

export interface LoadConfigOptions {
  /** Receives one line per generated ephemeral secret (default: console.warn). */
  warn?: (message: string) => void;
}

/** The hosts that are the real exchange (ADR-092). Everything else, including a proxy or a local mock, is treated as a testnet. */
const REAL_TRADING_HOSTS = new Set(["api.india.delta.exchange", "api.delta.exchange"]);

/** The exchange's testnet hosts live Autopilot may trade on (Delta Exchange India's "Demo Account" API). */
export const AUTOPILOT_TESTNET_HOSTS: ReadonlySet<string> = new Set(["cdn-ind.testnet.deltaex.org"]);

/**
 * ADR-148 (HC-TR-299): the switch read against the trading host. The label of ADR-092 calls every host that is not a
 * known real one "testnet", which is right for a warning label and wrong for a permission: a proxy in front of the real
 * exchange would pass. So this is an ALLOW-list of exact host names, over https; anything else with "testnet" set is a
 * configuration error said at startup, never a silent "off" and never an order. `allowLoopback` is the test harness's
 * local mock host and is true under NODE_ENV=test only.
 */
export function autopilotLiveOf(value: "off" | "testnet", tradingUrl: string, allowLoopback = false): boolean {
  if (value === "off") return false;
  const parsed = (): URL | null => {
    try {
      return new URL(tradingUrl);
    } catch {
      return null;
    }
  };
  const url = parsed();
  const named = url !== null && url.protocol === "https:" && AUTOPILOT_TESTNET_HOSTS.has(url.host);
  const loopback = allowLoopback && url !== null && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (!named && !loopback) throw new Error(`AUTOPILOT_LIVE=testnet is refused: the trading host is not one of the named testnet hosts (${[...AUTOPILOT_TESTNET_HOSTS].join(", ")}). Live Autopilot is built for the testnet only`);
  return true;
}

/** HC-SH-138 (ADR-092): name the venue private calls go to. Production only when the trading host is a real exchange host and does not say testnet or demo; anything else (the Delta testnets, a local mock, a proxy) is the testnet, so the label errs toward warning. */
export function tradingEnvOf(tradingUrl: string): { deltaTradingEnv: "testnet" | "production"; deltaTradingHost: string } {
  const hostOf = (u: string): string => {
    try {
      return new URL(u).host;
    } catch {
      return u;
    }
  };
  const trading = hostOf(tradingUrl);
  const env = REAL_TRADING_HOSTS.has(trading) && !/testnet|demo/i.test(trading) ? "production" : "testnet";
  return { deltaTradingEnv: env, deltaTradingHost: trading };
}

/**
 * ADR-175 (HC-TR-352, trading-safety rule 5): the venues LIVE_TRADING_VENUES switches on for live orders. Live trading
 * on a venue other than the default is off unless that venue is named, and a name that cannot be honoured stops the
 * server at startup with the reason, never a silent "off": an unknown venue, a venue with no live orders in HapieCoin
 * (data-only), or one this API does not read (API_VENUES), whose rule ticks and settlement price would be missing for
 * a live trade. The default venue is not governed by the list: naming it changes nothing, leaving it out switches
 * nothing off. `venues` is the registry; a test passes its own.
 */
export function liveTradingVenuesOf(raw: string, apiVenues: readonly string[], venues: readonly Pick<VenueCore, "id" | "label" | "capabilities">[] = listVenueCores()): string[] {
  const out: string[] = [];
  for (const id of parseVenueList(raw)) {
    const venue = venues.find((v) => v.id === id);
    if (venue === undefined) throw new ConfigError(`LIVE_TRADING_VENUES names an unknown venue "${id}" (known: ${venues.map((v) => v.id).join(", ")})`);
    if (id === DEFAULT_VENUE) continue; // the default venue trades with or without its name here
    if (!venue.capabilities.liveTrading) throw new ConfigError(`LIVE_TRADING_VENUES names ${id}: ${venue.label} is data-only in HapieCoin and has no live orders to switch on`);
    if (!apiVenues.includes(id)) throw new ConfigError(`LIVE_TRADING_VENUES names ${id}, which API_VENUES does not: a live trade there would have no rule ticks and no settlement price`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * ADR-179 (HC-TR-361): the venues ACCOUNT_READ_VENUES switches on for reading a trader's account with the trader's own
 * key. Off unless a venue is named, and a name that cannot be honoured stops the server at startup with the reason,
 * never a silent "off": an unknown venue, a venue whose account HapieCoin does not read this way (one that trades
 * takes trading keys; a data-only one takes none), or one this API does not serve (API_VENUES), on which no exchange
 * profile can be made for the key to belong to. It switches no order on: such a venue has no trading client at all.
 */
export function accountReadVenuesOf(raw: string, apiVenues: readonly string[], venues: readonly Pick<VenueCore, "id" | "label" | "capabilities">[] = listVenueCores()): string[] {
  const out: string[] = [];
  for (const id of parseVenueList(raw)) {
    const venue = venues.find((v) => v.id === id);
    if (venue === undefined) throw new ConfigError(`ACCOUNT_READ_VENUES names an unknown venue "${id}" (known: ${venues.map((v) => v.id).join(", ")})`);
    if (venue.capabilities.readOnlyAccount !== true) throw new ConfigError(`ACCOUNT_READ_VENUES names ${id}: ${venue.label} has no read-only account in HapieCoin to switch on`);
    if (!apiVenues.includes(id)) throw new ConfigError(`ACCOUNT_READ_VENUES names ${id}, which API_VENUES does not: no exchange could be added there for a key to belong to`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * ADR-181 (HC-TR-368), which amends ADR-175: the venues PREVIEW_ORDER_VENUES switches on for single orders through a
 * venue's order port. ADR-175 made `LIVE_TRADING_VENUES` the one list of venues that place live orders, and refuses a
 * venue that is data-only there. This is a second list on purpose: naming CoinSwitch in the first would declare it a
 * live-trading venue and open every Delta-shaped route to it, while what is wanted is one kind of order from one
 * screen. The two lists mean different things and a venue is never in both (one that trades live needs no preview).
 * Off unless named, and a name that cannot be honoured stops the server at startup with the reason: an unknown
 * venue; a venue with no order port; one that trades live (its orders go the live way); one `API_VENUES` does not
 * serve, whose prices the order checks need; one `ACCOUNT_READ_VENUES` does not name, whose positions a sell is
 * checked against and whose orders are read back with the same key.
 */
export function previewOrderVenuesOf(raw: string, apiVenues: readonly string[], accountReadVenues: readonly string[], venues: readonly Pick<VenueCore, "id" | "label" | "capabilities">[] = listVenueCores()): string[] {
  const out: string[] = [];
  for (const id of parseVenueList(raw)) {
    const venue = venues.find((v) => v.id === id);
    if (venue === undefined) throw new ConfigError(`PREVIEW_ORDER_VENUES names an unknown venue "${id}" (known: ${venues.map((v) => v.id).join(", ")})`);
    if (venue.capabilities.liveTrading) throw new ConfigError(`PREVIEW_ORDER_VENUES names ${id}: ${venue.label} trades live in HapieCoin, and its orders go that way`);
    if (venue.capabilities.previewOrders !== true) throw new ConfigError(`PREVIEW_ORDER_VENUES names ${id}: ${venue.label} has no order port in HapieCoin to switch on`);
    if (!apiVenues.includes(id)) throw new ConfigError(`PREVIEW_ORDER_VENUES names ${id}, which API_VENUES does not: an order there could not be checked against a price`);
    if (!accountReadVenues.includes(id)) throw new ConfigError(`PREVIEW_ORDER_VENUES names ${id}, which ACCOUNT_READ_VENUES does not: an order there could not be read back, nor a sell checked against the position`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Parse and validate the environment. Throws `ConfigError` with every issue listed when invalid.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  opts: LoadConfigOptions = {},
): Config {
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  const parsed = RawEnv.safeParse(stripEmpty(env));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`invalid environment: ${issues.join("; ")}`);
  }
  const e = parsed.data;
  const isProd = e.NODE_ENV === "production";
  const isTest = e.NODE_ENV === "test";

  if (isTest && (e.DELTA_API_KEY !== undefined || e.DELTA_API_SECRET !== undefined)) {
    throw new ConfigError(
      "trading safety: DELTA_API_KEY / DELTA_API_SECRET must be absent when NODE_ENV=test (tests never touch live endpoints)",
    );
  }

  const trustedProxyIps = (e.TRUSTED_PROXY_IPS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const apiVenues: Venue[] = [];
  for (const raw of e.API_VENUES.split(",").map((s) => s.trim()).filter((s) => s.length > 0)) {
    if (!(VENUES as readonly string[]).includes(raw)) throw new ConfigError(`API_VENUES names an unknown venue "${raw}" (known: ${VENUES.join(", ")})`);
    if (!apiVenues.includes(raw as Venue)) apiVenues.push(raw as Venue);
  }
  if (apiVenues.length === 0) throw new ConfigError("API_VENUES must name at least one venue");
  const liveTradingVenues = liveTradingVenuesOf(e.LIVE_TRADING_VENUES, apiVenues) as Venue[];
  const accountReadVenues = accountReadVenuesOf(e.ACCOUNT_READ_VENUES, apiVenues) as Venue[];
  // kept as the origin itself (scheme in lower case, no closing slash): the reader appends the path it signs
  const accountReadUrls: Partial<Record<Venue, string>> = { coinswitch: new URL(e.COINSWITCH_ACCOUNT_URL).origin };
  // a trader's key and its signature travel to this address: in production it is never plain http
  for (const id of accountReadVenues) if (isProd && !accountReadUrls[id]?.startsWith("https://")) throw new ConfigError(`the account address of ${id} must be https in production`);
  // an order is sent to the same address its account is read from, so the https rule above covers it (ADR-181: the order's body is not signed)
  const previewOrderVenues = previewOrderVenuesOf(e.PREVIEW_ORDER_VENUES, apiVenues, accountReadVenues) as Venue[];
  // wherever an order can really be sent, which is every server but one under test: the owner's own machine too
  if (e.NODE_ENV !== "test" && previewOrderVenues.length > 0 && e.PREVIEW_ORDER_GRACE_MS < 30_000) throw new ConfigError("PREVIEW_ORDER_GRACE_MS must be at least 30000 where orders are switched on: an order just sent may not be listed yet");
  if (!apiVenues.includes(VENUES[0])) warn(`API_VENUES omits ${VENUES[0]}: its rule ticks, settlement spot and IV history are off while its exchange still trades`);

  let betterAuthSecret = e.BETTER_AUTH_SECRET;
  if (betterAuthSecret === undefined) {
    if (isProd) throw new ConfigError("BETTER_AUTH_SECRET is required in production (32+ random characters)");
    betterAuthSecret = randomBytes(32).toString("base64url");
    warn(
      "[config] BETTER_AUTH_SECRET not set: using an ephemeral secret; sessions will not survive a restart",
    );
  }

  let credentialsEncKey: Buffer;
  if (e.CREDENTIALS_ENC_KEY === undefined || e.CREDENTIALS_ENC_KEY.trim() === "") {
    if (isProd) throw new ConfigError("CREDENTIALS_ENC_KEY is required in production (32 bytes, base64)");
    // Development: derive a stable key from the auth secret so saved exchange keys survive restarts (GAPS #42).
    // With an ephemeral auth secret the derived key is ephemeral too, like the sessions.
    credentialsEncKey = createHash("sha256").update(`hapiecoin-credentials:${betterAuthSecret}`).digest();
    warn(
      e.BETTER_AUTH_SECRET === undefined
        ? "[config] CREDENTIALS_ENC_KEY not set: using an ephemeral key; stored exchange credentials will not decrypt after a restart"
        : "[config] CREDENTIALS_ENC_KEY not set: derived from BETTER_AUTH_SECRET for development; set it explicitly before production",
    );
  } else {
    credentialsEncKey = Buffer.from(e.CREDENTIALS_ENC_KEY, "base64");
  }
  const credentialsPrevKeys: Buffer[] = [];
  for (const [i, part] of (e.CREDENTIALS_ENC_KEYS_PREVIOUS ?? "").split(",").map((s) => s.trim()).filter(Boolean).entries()) {
    if (!Base64Key32.safeParse(part).success) throw new ConfigError(`CREDENTIALS_ENC_KEYS_PREVIOUS entry #${i + 1} must be a base64 string that decodes to 32 bytes`);
    const key = Buffer.from(part, "base64");
    if (!key.equals(credentialsEncKey)) credentialsPrevKeys.push(key);
  }

  // Production must never fall back to the embedded database or the OTP-logging mailer (GAPS #23, #25).
  if (isProd && e.DATABASE_URL === undefined) {
    throw new ConfigError("DATABASE_URL is required in production (PGlite is for development and tests only)");
  }
  if (isProd && e.RESEND_API_KEY === undefined) {
    throw new ConfigError("RESEND_API_KEY is required in production (without it sign-in codes would be logged)");
  }
  if (isProd && e.REDIS_URL === undefined) {
    warn("[config] REDIS_URL not set: rate limits are per process and reset on restart");
  }

  const google =
    e.GOOGLE_CLIENT_ID !== undefined && e.GOOGLE_CLIENT_SECRET !== undefined
      ? { clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET }
      : undefined;

  return {
    nodeEnv: e.NODE_ENV,
    isProd,
    isDev: e.NODE_ENV === "development",
    isTest,
    apiPort: e.API_PORT,
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    betterAuthSecret,
    betterAuthUrl: e.BETTER_AUTH_URL ?? e.WEB_URL,
    webUrl: e.WEB_URL,
    trustedProxyIps,
    google,
    resendApiKey: e.RESEND_API_KEY,
    telegramBotToken: e.TELEGRAM_BOT_TOKEN,
    emailFrom: e.EMAIL_FROM,
    razorpay: e.RAZORPAY_KEY_ID && e.RAZORPAY_KEY_SECRET ? { keyId: e.RAZORPAY_KEY_ID, keySecret: e.RAZORPAY_KEY_SECRET, webhookSecret: e.RAZORPAY_WEBHOOK_SECRET } : undefined,
    invoiceSeller: { name: e.INVOICE_SELLER_NAME, address: e.INVOICE_SELLER_ADDRESS, gstin: e.INVOICE_SELLER_GSTIN, email: e.INVOICE_SELLER_EMAIL },
    credentialsEncKey,
    credentialsPrevKeys,
    deltaRestUrl: e.DELTA_REST_URL,
    deltaTradingRestUrl: e.DELTA_TRADING_REST_URL ?? e.DELTA_REST_URL,
    ...tradingEnvOf(e.DELTA_TRADING_REST_URL ?? e.DELTA_REST_URL),
    venueRestUrls: { delta_india: e.DELTA_REST_URL, deribit: e.DERIBIT_REST_URL, coinswitch: e.BYBIT_REST_URL },
    apiVenues,
    liveTradingVenues,
    accountReadVenues,
    accountReadUrls,
    previewOrderVenues,
    previewOrders: { maxPremium: e.PREVIEW_ORDER_MAX_PREMIUM, maxPerDay: e.PREVIEW_ORDER_MAX_PER_DAY, bandPct: 5, graceMs: e.PREVIEW_ORDER_GRACE_MS },
    trading: { disabled: e.TRADING_DISABLED === "1" || e.TRADING_DISABLED === "true", maxNotionalUsd: e.TRADING_MAX_NOTIONAL_USD, maxLegs: e.TRADING_MAX_LEGS, markBandPct: e.TRADING_MARK_BAND_PCT, reconcileMs: e.TRADING_RECONCILE_MS, lostAnswerGraceMs: e.TRADING_LOST_ANSWER_GRACE_MS },
    autopilotLive: autopilotLiveOf(e.AUTOPILOT_LIVE, e.DELTA_TRADING_REST_URL ?? e.DELTA_REST_URL, e.NODE_ENV === "test"),
    egressIp: e.EGRESS_IP,
    ivSnapshotMs: e.IV_SNAPSHOT_MS,
    dayPnlMs: e.DAY_PNL_MS,
    settlementMs: e.SETTLEMENT_MS,
    rulesTickMs: e.RULES_TICK_MS,
    fillsIngestMs: e.FILLS_INGEST_MS,
    chainHistoryDays: e.CHAIN_HISTORY_DAYS,
    playbookRecordsMs: e.PLAYBOOK_RECORDS_MS,
    proposalsTelegramCap: e.PROPOSALS_TELEGRAM_CAP,
    bodyLimitBytes: e.API_BODY_LIMIT_BYTES,
    orderRateMaxPerMin: e.ORDER_RATE_MAX_PER_MIN,
    jobsRole: e.API_JOBS_ROLE,
    leaderTtlMs: e.LEADER_TTL_MS,
    logLevel: e.LOG_LEVEL ?? (isTest ? "silent" : "info"),
    pgliteDataDir: e.PGLITE_DATA_DIR,
    errorSinkDsn: e.ERROR_SINK_DSN,
    metricsToken: e.METRICS_TOKEN,
    release: e.RELEASE,
  };
}
