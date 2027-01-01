/** Shared route plumbing: dependency bag, OpenAPI response helpers, id generation. */
import type { MarginInputsSource } from "../margin.js";
import type { MarkSource } from "../mark-candles.js";
import type { Auth } from "../auth.js";
import type { DeltaTradingClient, VenueAccountReader, VenueOrderPort, VenueRest } from "@hapiecoin/venues";
import { randomBytes } from "node:crypto";
import { ApiError } from "@hapiecoin/schema";
import type { z } from "@hono/zod-openapi";
import type { Config } from "../config.js";
import type { Db, DbKind } from "../db/client.js";
import type { DeltaPrivateClient } from "../delta/private-client.js";
import type { ErrorSink } from "../error-sink.js";
import type { MindfulGate } from "../day-pnl.js";
import type { Logger } from "../logger.js";
import type { ApiMetrics } from "../metrics.js";
import type { Mailer } from "../mailer.js";
import type { RazorpayClient } from "../razorpay.js";
import type { SessionResolver } from "../security/guards.js";
import type { RateStore } from "../security/rate-store.js";
import type { Vault } from "../vault.js";
import type { AnalyticsReader } from "../analytics.js";
import type { TelegramClient } from "../telegram.js";

export interface AppDeps {
  config: Config;
  db: Db;
  dbKind: DbKind;
  ping: () => Promise<boolean>;
  /** Better Auth: the handler behind the auth wildcard and the server API (the second-factor re-check, ADR-086). */
  auth: Pick<Auth, "handler" | "api">;
  authBasePath: string;
  sessions: SessionResolver;
  /** Transactional mail (OTP through Better Auth, admin invitations through routes). */
  mailer: Mailer;
  /** Razorpay (ADR-034); null when keys are absent → checkout answers 503. */
  razorpay: RazorpayClient | null;
  rateStore: RateStore;
  logger: Logger;
  vault: Vault;
  delta: DeltaPrivateClient;
  /** @deprecated ADR-070: the default venue's executor, kept for the test harness; production code takes `tradingFor(venue)`. */
  trading: DeltaTradingClient;
  /** ADR-070: the executor of a broker's or strategy's venue; a data-only venue throws VenueCapabilityError (the routes refuse with a 409 first), and so does a trading venue that LIVE_TRADING_VENUES does not name (ADR-175). */
  tradingFor: (venue: string) => DeltaTradingClient;
  /** ADR-179: the read-only account reader of a venue ACCOUNT_READ_VENUES names; null for every other venue. It can place no order. */
  accountReaderFor: (venue: string) => VenueAccountReader | null;
  /** ADR-181: the order port of a venue PREVIEW_ORDER_VENUES names; null for every other venue. The only way an order reaches such a venue. */
  orderPortFor: (venue: string) => VenueOrderPort | null;
  /** ADR-181: the public market data of a venue this API serves (its instruments and their prices), against which an order is checked; null for a venue it does not serve. Absent in tests that place no such order. */
  venueRestFor?: ((venue: string) => VenueRest | null) | undefined;
  /** ADR-181: the wait between two reads of an order just sent; the real clock when absent (tests pass one that does not wait). */
  previewOrderSleep?: ((ms: number) => Promise<void>) | undefined;
  /** HC-TR-257: the venue's public margin parameters and spot, read when a paper trade is entered; absent in tests that do not name one (the trade is then entered without a margin figure). */
  marginInputs?: MarginInputsSource | undefined;
  /** ADR-144: the default venue's public mark candles, for the backtest in the app; absent where the venue offers none (the route then answers 503). */
  markSource?: MarkSource | undefined;
  /** Market Analytics snapshots written by the ingest service (ADR-038). */
  analytics: AnalyticsReader;
  /** Telegram bot for alert delivery and chat linking (ADR-057); null without TELEGRAM_BOT_TOKEN. */
  telegram: TelegramClient | null;
  /** ADR-062: whether this replica runs the background jobs (set by main.ts; absent in tests). */
  jobsStatus?: () => { role: "leader" | "always" | "off"; active: boolean };
  /** Public auth capabilities (Google hidden when unconfigured). */
  authOptions: { emailOtp: true; passkey: true; google: boolean; totp: true };
  /** ADR-081: the error tracker; off without ERROR_SINK_DSN. Error-level logs reach it through the logger hook. */
  errors: ErrorSink;
  /** ADR-081: request counters and latency for GET /metrics. */
  metrics: ApiMetrics;
  /** ADR-084: when each trader last saw the Mindful pause, so a live entry can wait for it. */
  mindful: MindfulGate;
}

export function jsonContent<T extends z.ZodType>(schema: T, description: string) {
  return { description, content: { "application/json": { schema } } };
}

export const errorResponses = {
  400: jsonContent(ApiError, "Validation failed"),
  401: jsonContent(ApiError, "Not signed in"),
  402: jsonContent(ApiError, "Payment required"),
  503: jsonContent(ApiError, "Not configured on this server"),
  403: jsonContent(ApiError, "Not allowed"),
  404: jsonContent(ApiError, "Not found"),
  409: jsonContent(ApiError, "Wrong state for this action"),
  502: jsonContent(ApiError, "Exchange refused or unreachable"),
  429: jsonContent(ApiError, "Rate limited"),
} as const;

export const cookieAuth = [{ cookieAuth: [] }];

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}

/** The message of anything thrown, for logs and notes. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
