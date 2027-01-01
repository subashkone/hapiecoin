// Process entrypoint: `pnpm dev` (tsx watch) and `pnpm start` (node dist/main.js).
import { serve } from "@hono/node-server";
import { startReconciler } from "./live-reconcile.js";
import { type JobStarter, startJobs } from "./jobs.js";
import { historyTargets, startEodHistoryBackfill } from "./chain-eod-history.js";
import { spacedSource } from "./mark-candles.js";
import { startPlaybookRecords } from "./playbooks.js";
import { runAutopilot } from "./autopilot.js";
import { liveEntryHook, sweepIncompleteLive } from "./autopilot-live.js";
import { runProposals } from "./proposals.js";
import { MemoryLeaderLock, RedisLeaderLock } from "./leader.js";
import type { AppDeps } from "./routes/shared.js";
import { Redis } from "ioredis";
import { createApp } from "./app.js";
import { AUTH_BASE_PATH, authOptionsPublic, createAuth, sessionResolver } from "./auth.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { seed } from "./db/seed.js";
import { DeltaPrivateClientImpl } from "./delta/private-client.js";
import { loadRepoEnv } from "./env-file.js";
import { createLogger } from "./logger.js";
import { captureFromLog, createErrorSink } from "./error-sink.js";
import { createApiMetrics } from "./metrics.js";
import { MindfulGate, startDayPnlWriter } from "./day-pnl.js";
import { createMailer } from "./mailer.js";
import { RazorpayHttpClient } from "./razorpay.js";
import { MemoryRateStore, type RateStore, RedisRateStore } from "./security/rate-store.js";
import { createKeyring } from "./vault.js";
import { startIvSnapshotter } from "./iv-snapshot.js";
import { snapshotSpotSource, startSettler, withVenueDelivery } from "./settlement.js";
import { startExitAttention } from "./exit-attention.js";
import { startRulesEngine } from "./rules-engine.js";
import { startFillsIngest } from "./verified.js";
import { evaluateAlerts } from "./alerts-evaluate.js";
import { TelegramBotClient } from "./telegram.js";
import { startTelegramLinker } from "./routes/telegram.js";
import { DEFAULT_VENUE } from "@hapiecoin/venues";
import { createVenueClients } from "./venues.js";
import { MemoryAnalyticsReader, RedisAnalyticsReader } from "./analytics.js";

loadRepoEnv(import.meta.url);
const config = loadConfig();
// ADR-063 / ADR-070: every venue-specific client comes from the port; one trading client per venue that trades, one public
// REST client, snapshotter source, settlement spot and rules tick per venue in API_VENUES
const clients = createVenueClients(config);
// ADR-081: one error tracker for the whole process; error-level logs, 500s, job failures and process-level faults all
// reach it through the logger hook, so nothing is captured twice and nothing is missed
const errorSink = createErrorSink({
  dsn: config.errorSinkDsn,
  environment: config.nodeEnv,
  release: config.release,
  client: "hapiecoin-api",
  onFailure: (message) => logger.warn({ sink: message }, "error sink"),
});
const logger = createLogger({ level: config.logLevel, base: { env: config.nodeEnv }, onError: (record) => captureFromLog(errorSink, record) });
// both keep Node's semantics: the event is flushed, then the process ends (a half-done tick must not run on)
process.on("unhandledRejection", (reason) => {
  logger.fatal({ err: reason instanceof Error ? reason : new Error(String(reason)), kind: "unhandledRejection" }, "unhandled rejection");
  void errorSink.flush().finally(() => process.exit(1));
});
process.on("uncaughtException", (err) => {
  logger.fatal({ err, kind: "uncaughtException" }, "uncaught exception");
  void errorSink.flush().finally(() => process.exit(1));
});

const handle = await createDb({ databaseUrl: config.databaseUrl, pgliteDataDir: config.pgliteDataDir });
await handle.migrate();
if (config.isDev) {
  const result = await seed(handle.db);
  logger.info({ result }, "development seed applied");
}

let rateStore: RateStore = new MemoryRateStore();
let redis: Redis | undefined;
if (config.redisUrl !== undefined) {
  redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
  await redis.connect();
  rateStore = new RedisRateStore(redis);
}

const mailer = createMailer({
  resendApiKey: config.resendApiKey,
  from: config.emailFrom,
  logger,
  nodeEnv: config.nodeEnv,
});
const auth = createAuth({ config, db: handle.db, mailer, rateStore, logger });

const defaultCandles = clients.restFor(DEFAULT_VENUE)?.candles;
const deps: AppDeps = {
  config,
  db: handle.db,
  dbKind: handle.kind,
  ping: () => handle.ping(),
  auth,
  authBasePath: AUTH_BASE_PATH,
  sessions: sessionResolver(auth),
  mailer,
  razorpay: config.razorpay ? new RazorpayHttpClient({ ...config.razorpay, nodeEnv: config.nodeEnv }) : null,
  rateStore,
  logger,
  vault: createKeyring(config.credentialsEncKey, config.credentialsPrevKeys),
  delta: new DeltaPrivateClientImpl({ baseUrl: config.deltaTradingRestUrl, nodeEnv: config.nodeEnv }),
  trading: clients.tradingFor(DEFAULT_VENUE),
  tradingFor: (venue) => clients.tradingFor(venue),
  accountReaderFor: (venue) => clients.accountReaderFor(venue), // ADR-179: null unless ACCOUNT_READ_VENUES names the venue
  orderPortFor: (venue) => clients.orderPortFor(venue), // ADR-181: null unless PREVIEW_ORDER_VENUES names the venue
  venueRestFor: (venue) => clients.restFor(venue),
  marginInputs: (asset, venue, spot) => clients.marginInputs(asset, venue, spot),
  // ADR-144: the default venue's public candles for the backtest in the app, spaced as the nightly chain history spaces its own
  markSource: defaultCandles ? spacedSource({ candles: (p) => defaultCandles(p) }) : undefined,
  authOptions: authOptionsPublic(config),
  errors: errorSink,
  metrics: createApiMetrics(),
  mindful: new MindfulGate(),
  analytics: redis ? new RedisAnalyticsReader(redis) : new MemoryAnalyticsReader(),
  // ADR-057: the bot token never leaves the client; without it the telegram channel is not offered
  telegram: config.telegramBotToken ? new TelegramBotClient(config.telegramBotToken, { nodeEnv: config.nodeEnv, logger }) : null,
};
const app = createApp(deps);

// ADR-062: the background jobs run in exactly one API replica (Redis leader lease; the memory lock without Redis);
// tests drive reconcilePending, the snapshotter and the linker directly, so none start under test
const starters: JobStarter[] = [];
// ADR-029: pending venue orders are reconciled in the background
starters.push({ name: "reconciler", start: () => startReconciler(deps, config.trading.reconcileMs) });
// ADR-056: the IV history snapshotter reads public option tickers (no key) every IV_SNAPSHOT_MS; 0 turns it off.
// ADR-070: one snapshotter per venue in API_VENUES; the first venue's snapshotter evaluates the armed alerts once per interval
if (config.ivSnapshotMs !== 0)
  clients.sources.forEach((source, i) =>
    starters.push({
      name: `iv-snapshotter:${source.venue ?? DEFAULT_VENUE}`,
      start: () =>
        startIvSnapshotter(
          deps,
          source, // ADR-065: every snapshot row names the venue it came from
          config.ivSnapshotMs,
          // ADR-057: every snapshot evaluates the armed alerts server-side, so they fire with the app closed; the
          // alerts are venue-scoped and read the tables, so one evaluation per interval (after the first venue) is enough
          i === 0
            ? async () => {
                const report = await evaluateAlerts(deps);
                if (report.fired.length) logger.info({ fired: report.fired, checked: report.checked }, "alerts fired server-side");
                // ADR-102: once the end-of-day chain is written, every playbook says whether it would enter today;
                // idempotent per day, so this cadence only decides how soon after the write a proposal appears
                await runProposals({ db: deps.db, logger, telegram: deps.telegram, webUrl: config.webUrl, telegramCap: config.proposalsTelegramCap }, config.apiVenues);
                // ADR-108: the same snapshot decides the paper entries of the traders who switched Autopilot on; a
                // failure here must not take the snapshotter's hook (the alerts and proposals above) down with it
                try {
                  // ADR-148: the live entry exists for the engine only while the server switch allows it (off by default;
                  // "testnet" and a trading host that is not a real exchange). Off, the engine is handed nothing and
                  // every entry is on paper. On, an entry a pass did not finish is found first and pauses its mandate.
                  // A sweep that cannot run takes the live entry out of this pass (paper goes on) and says so.
                  let liveNow = config.autopilotLive;
                  if (liveNow) {
                    try {
                      await sweepIncompleteLive(deps, new Date());
                    } catch (e) {
                      liveNow = false;
                      logger.warn({ reason: e instanceof Error ? e.message : String(e) }, "autopilot: the sweep for unfinished live entries failed; no live entry on this pass");
                    }
                  }
                  const pass = await runAutopilot({ db: deps.db, logger, marginInputs: deps.marginInputs, ...(liveNow ? { live: liveEntryHook(deps) } : {}) }, config.apiVenues);
                  if (pass.entered || pass.noted || pass.failed) logger.info(pass, "autopilot pass");
                } catch (e) {
                  logger.warn({ reason: e instanceof Error ? e.message : String(e) }, "autopilot pass failed");
                }
              }
            : undefined,
        ),
    }),
  );
// ADR-059 §2.4: legs past their expiry settle at intrinsic value from the spot at the settlement instant; 0 turns it
// off. Registered like the snapshotter so only the leader replica books settlements (ADR-062).
if (config.settlementMs !== 0)
  starters.push({
    name: "settler",
    start: () =>
      startSettler(
        deps,
        // ADR-070: the strategy's venue names the spot; HC-TR-343: a venue that publishes a delivery price settles at it
        withVenueDelivery(snapshotSpotSource(deps, (u, v) => clients.liveSpot(u, v)), (venue) => clients.restFor(venue)),
        config.settlementMs,
      ),
  });
// ADR-059 §2.3: exit rules judged from the venue's public marks and spot every RULES_TICK_MS (0 turns it off); one
// request per underlying per venue per tick (ADR-070), options and the perpetual together, keyed by venue symbol
if (config.rulesTickMs !== 0)
  starters.push({
    name: "rules",
    start: () => startRulesEngine(deps, { tick: (u, v) => clients.tick(u, v) }, config.rulesTickMs),
  });
// ADR-160: a live exit that did not finish is marked, pauses its mandate and is reminded of until the trade is closed;
// it reads the database only and sends no order, so it runs whatever the trading switches say
starters.push({ name: "exit-attention", start: () => startExitAttention(deps) });
// ADR-057: link Telegram chats through the bot's /start messages (long-polled; no public URL needed)
// ADR-073: every account's fills re-read for the verified P&L (read-only against the venue); 0 turns it off
if (config.fillsIngestMs !== 0) starters.push({ name: "fills-ingest", start: () => startFillsIngest(deps, config.fillsIngestMs) });
if (deps.telegram !== null) starters.push({ name: "telegram-linker", start: () => startTelegramLinker(deps) });
// ADR-084: today's P&L point for every live strategy from the recorded marks, so the Mindful pause has its baseline without a browser
if (config.dayPnlMs !== 0) starters.push({ name: "day-pnl", start: () => startDayPnlWriter(deps, config.dayPnlMs) });
// ADR-098: end-of-day chains reconstructed from the venue's public candle history for CHAIN_HISTORY_DAYS back, so the
// backtest reaches before the first recorded day; resumable, throttled, public data only, 0 turns it off
if (config.chainHistoryDays !== 0) {
  const targets = historyTargets(config.apiVenues, (venue) => clients.restFor(venue), config.chainHistoryDays);
  if (targets.length > 0) starters.push({ name: "chain-history", start: () => startEodHistoryBackfill({ db: deps.db, logger }, targets) });
}
// ADR-101: every playbook's record over the recorded chain history, brought up to the latest recorded day; 0 turns it off
if (config.playbookRecordsMs !== 0) starters.push({ name: "playbook-records", start: () => startPlaybookRecords({ db: deps.db, logger }, config.apiVenues, config.playbookRecordsMs) });
const jobs = startJobs({
  role: config.nodeEnv === "test" ? "off" : config.jobsRole,
  lock: redis ? new RedisLeaderLock(redis) : new MemoryLeaderLock(),
  ttlMs: config.leaderTtlMs,
  starters,
  log: logger,
});
deps.jobsStatus = () => jobs.status();

const server = serve({ fetch: app.fetch, port: config.apiPort }, (info) => {
  logger.info(
    {
      port: info.port,
      db: handle.kind,
      redis: redis !== undefined,
      tradingHost: config.deltaTradingHost,
      tradingEnv: config.deltaTradingEnv,
      liveTradingVenues: config.liveTradingVenues, // ADR-175: the venues beside the default that may place live orders; empty unless named
      accountReadVenues: config.accountReadVenues, // ADR-179: the venues whose accounts are read with a trader's own key; empty unless named
      previewOrderVenues: config.previewOrderVenues, // ADR-181: the venues an admin may send single smallest orders to, for REAL money; empty unless named
      docs: config.isProd ? null : `${config.betterAuthUrl}/v1/docs`,
    },
    "HapieCoin API listening",
  );
});

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, "shutting down");
  await jobs.stop();
  server.close();
  await redis?.quit();
  await handle.close();
  await errorSink.flush();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
