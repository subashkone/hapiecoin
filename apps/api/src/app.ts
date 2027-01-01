/**
 * HTTP application factory. Pure with respect to its dependencies so tests can boot it on PGlite
 * with a fake Delta client and a capturing mailer.
 *
 * Middleware order: request id/log → secure headers → CORS → Origin check → global rate limit →
 * OTP rate limits → Better Auth at /v1/auth/* → typed /v1 routes → uniform error envelope.
 */
import { swaggerUI } from "@hono/swagger-ui";
import { timingSafeEqual } from "node:crypto";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { registerBrokerRoutes } from "./routes/brokers.js";
import { registerCredentialRoutes } from "./routes/credentials.js";
import { registerAccountReadRoutes } from "./routes/account-read.js";
import { registerPreviewOrderRoutes } from "./routes/preview-orders.js";
import { registerMeRoutes } from "./routes/me.js";
import { registerPlanRoutes } from "./routes/plan.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerLiveRoutes } from "./routes/live.js";
import { registerVerifiedRoutes } from "./routes/verified.js";
import { registerPublicPageRoutes } from "./routes/public-page.js";
import { registerBacktestRoutes } from "./routes/backtest.js";
import { registerReplayRoutes } from "./routes/replay.js";
import { registerAutopilotRoutes } from "./routes/autopilot.js";
import { registerAutopilotMandateRoutes } from "./routes/autopilot-mandate.js";
import { registerAutopilotSavedRoutes } from "./routes/autopilot-saved.js";
import { registerPlaybookRoutes } from "./routes/playbooks.js";
import { registerProposalRoutes } from "./routes/proposals.js";
import { registerBillingRoutes } from "./routes/billing.js";
import { registerReferralRoutes } from "./routes/referrals.js";
import { registerAdminUserRoutes } from "./routes/admin-users.js";
import { registerAlertRoutes } from "./routes/alerts.js";
import { registerMarketRoutes } from "./routes/market.js";
import { registerTelegramRoutes } from "./routes/telegram.js";
import { registerBannerRoutes } from "./routes/banners.js";
import { registerCheckoutRoutes } from "./routes/checkout.js";
import { registerCouponRoutes } from "./routes/coupons.js";
import { registerEmailRoutes } from "./routes/emails.js";
import { registerAnalyticsRoutes } from "./routes/analytics.js";
import { registerStrategyRoutes } from "./routes/strategies.js";
import { registerClientErrorRoutes } from "./routes/client-errors.js";
import { type AppDeps, jsonContent } from "./routes/shared.js";
import { type AppEnv, CLIENT_IP_HEADER } from "./security/context.js";
import { errors, notFound, onError, zodIssues } from "./security/errors.js";
import { DOCS_PATH, apiCors, apiSecureHeaders, originCheck } from "./security/headers.js";
import { jsonBodyLimit } from "./security/body-limit.js";
import { globalRateLimit, otpRateLimit } from "./security/rate-limit.js";
import { requestContext } from "./security/request.js";

export const API_VERSION = "0.1.0";

const Health = z.object({
  status: z.enum(["ok", "degraded"]),
  db: z.enum(["pglite", "postgres"]),
  dbOk: z.boolean(),
  uptimeSec: z.number().int().nonnegative(),
  version: z.string(),
  /** ADR-062: the background jobs role of this replica and whether they run here; null when not configured. */
  jobs: z.object({ role: z.enum(["leader", "always", "off"]), active: z.boolean() }).nullable(),
});

const AuthOptions = z.object({ emailOtp: z.literal(true), passkey: z.literal(true), google: z.boolean(), totp: z.literal(true) });

/** Prometheus text exposition, as the gateway serves it. */
export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** `Authorization: Bearer <token>` compared in constant time. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export function createApp(deps: AppDeps): OpenAPIHono<AppEnv> {
  const { config } = deps;
  const startedAt = Date.now();
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) return c.json(errors.validation(zodIssues(result.error)).toBody(), 400);
      return undefined;
    },
  });
  const headerOpts = { isProd: config.isProd, webUrl: config.webUrl, selfUrl: config.betterAuthUrl };

  app.use("*", requestContext(deps.logger, config.trustedProxyIps, deps.metrics));
  app.use("*", jsonBodyLimit(config.bodyLimitBytes)); // GAPS #70: every body bounded before anything reads it
  app.use("*", apiSecureHeaders(headerOpts));
  app.use("*", apiCors(headerOpts));
  app.use("*", originCheck(headerOpts));
  app.use("*", globalRateLimit(deps.rateStore));
  app.use("*", otpRateLimit(deps.rateStore, deps.authBasePath));

  // Better Auth's limiter reads the client IP from CLIENT_IP_HEADER only, which is set here from the
  // proxy-aware resolution above (never from the caller: an incoming copy is dropped).
  app.on(["GET", "POST"], `${deps.authBasePath}/*`, (c) => {
    const headers = new Headers(c.req.raw.headers);
    headers.delete(CLIENT_IP_HEADER);
    const ip = c.get("clientIp");
    if (ip !== "unknown") headers.set(CLIENT_IP_HEADER, ip);
    return deps.auth.handler(new Request(c.req.raw, { headers }));
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/healthz",
      tags: ["ops"],
      summary: "Liveness and database check",
      responses: { 200: jsonContent(Health, "Healthy"), 503: jsonContent(Health, "Database unreachable") },
    }),
    async (c) => {
      const dbOk = await deps.ping();
      const body = {
        status: dbOk ? ("ok" as const) : ("degraded" as const),
        db: deps.dbKind,
        dbOk,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        version: API_VERSION,
        jobs: deps.jobsStatus?.() ?? null,
      };
      return dbOk ? c.json(body, 200) : c.json(body, 503);
    },
  );

  // ADR-081: request counters and latency by route pattern; bearer-guarded when METRICS_TOKEN is set (the gateway's rule)
  app.get("/metrics", (c) => {
    const token = config.metricsToken;
    if (token !== undefined && !bearerMatches(c.req.header("authorization"), token)) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json(errors.unauthenticated().toBody(), 401);
    }
    return c.text(deps.metrics.render({ jobsActive: deps.jobsStatus?.().active, sink: deps.errors.stats() }), 200, { "Content-Type": METRICS_CONTENT_TYPE });
  });
  registerClientErrorRoutes(app, deps);

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/auth-options",
      tags: ["auth"],
      summary: "Sign-in methods available; the web app hides the Google button when false",
      responses: { 200: jsonContent(AuthOptions, "Options") },
    }),
    (c) => c.json(deps.authOptions, 200),
  );

  registerMeRoutes(app, deps);
  registerSettingsRoutes(app, deps);
  registerBrokerRoutes(app, deps);
  registerCredentialRoutes(app, deps);
  registerAccountReadRoutes(app, deps); // ADR-179: read-only keys and their accounts; no order route
  registerPreviewOrderRoutes(app, deps); // ADR-181: an admin's single orders on a venue PREVIEW_ORDER_VENUES names; every route refuses elsewhere
  registerPlanRoutes(app, deps);
  registerStrategyRoutes(app, deps);
  registerLiveRoutes(app, deps);
  registerBillingRoutes(app, deps);
  registerReferralRoutes(app, deps);
  registerAdminUserRoutes(app, deps);
  registerBannerRoutes(app, deps);
  registerCheckoutRoutes(app, deps);
  registerCouponRoutes(app, deps);
  registerEmailRoutes(app, deps);
  registerAnalyticsRoutes(app, deps);
  registerAlertRoutes(app, deps);
  registerVerifiedRoutes(app, deps);
  registerPublicPageRoutes(app, deps);
  registerBacktestRoutes(app, deps);
  registerReplayRoutes(app, deps);
  registerPlaybookRoutes(app, deps);
  registerProposalRoutes(app, deps);
  registerAutopilotRoutes(app, deps);
  registerAutopilotSavedRoutes(app, deps);
  registerAutopilotMandateRoutes(app, deps);
  registerMarketRoutes(app, deps);
  registerTelegramRoutes(app, deps);

  app.openAPIRegistry.registerComponent("securitySchemes", "cookieAuth", {
    type: "apiKey",
    in: "cookie",
    name: config.isProd ? "__Secure-better-auth.session_token" : "better-auth.session_token",
  });
  app.doc("/v1/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "HapieCoin API",
      version: API_VERSION,
      description:
        "Auth, profile, settings, exchanges, encrypted exchange credentials and plan state. Auth endpoints live under /v1/auth (Better Auth).",
    },
    servers: [{ url: config.betterAuthUrl }],
  });
  if (!config.isProd) {
    app.get(DOCS_PATH, swaggerUI({ url: "/v1/openapi.json" }));
  }

  app.onError((err, c) => onError(err, c, deps.metrics));
  app.notFound(notFound);
  return app;
}
