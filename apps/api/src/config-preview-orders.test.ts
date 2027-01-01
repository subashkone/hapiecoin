// HC-TR-368 (ADR-181, which amends ADR-175): PREVIEW_ORDER_VENUES from the environment to the Config, against the
// real registry, in which CoinSwitch is the one venue with an order port beside Delta's trading client. Off unless
// named; a name that cannot be honoured stops the server with the reason. It is a second list beside
// LIVE_TRADING_VENUES on purpose, and a venue is never in both.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, previewOrderVenuesOf } from "./config.js";

const BASE = { NODE_ENV: "test", BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef", CREDENTIALS_ENC_KEY: Buffer.alloc(32, 1).toString("base64") };
const PROD = { ...BASE, NODE_ENV: "production", DATABASE_URL: "postgres://u:p@db:5432/hapiecoin", RESEND_API_KEY: "re_live", REDIS_URL: "redis://cache:6379" };
const quiet = { warn: () => undefined };
const READ = { ...BASE, API_VENUES: "delta_india,deribit,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" };

describe("HC-TR-368 the order switch per preview venue, from the environment to the config (ADR-181)", () => {
  it("HC-TR-368 no venue gets an order port unless PREVIEW_ORDER_VENUES names it, with the variable absent or empty too", () => {
    expect(loadConfig(BASE, quiet).previewOrderVenues).toEqual([]);
    expect(loadConfig(READ, quiet).previewOrderVenues).toEqual([]); // read, not named: no order
    expect(loadConfig({ ...READ, PREVIEW_ORDER_VENUES: "" }, quiet).previewOrderVenues).toEqual([]);
    const on = loadConfig({ ...READ, PREVIEW_ORDER_VENUES: " coinswitch , coinswitch," }, quiet);
    expect(on.previewOrderVenues).toEqual(["coinswitch"]);
    // it is not live trading: the other list stays as it was, and neither implies the other
    expect(on.liveTradingVenues).toEqual([]);
    expect(loadConfig({ ...READ, LIVE_TRADING_VENUES: "" }, quiet).previewOrderVenues).toEqual([]);
  });

  it("HC-TR-368 PREVIEW_ORDER_VENUES: each name that cannot be honoured stops the server", () => {
    const named = (value: string, more: Record<string, string> = {}) => () => loadConfig({ ...READ, PREVIEW_ORDER_VENUES: value, ...more }, quiet);
    expect(named("okx")).toThrow(ConfigError);
    expect(named("okx")).toThrow('PREVIEW_ORDER_VENUES names an unknown venue "okx" (known: delta_india, deribit, coinswitch)');
    // a venue that trades live sends its orders that way, and a data-only one has no order port
    expect(named("delta_india")).toThrow("PREVIEW_ORDER_VENUES names delta_india: Delta Exchange India trades live in HapieCoin, and its orders go that way");
    expect(named("deribit")).toThrow("PREVIEW_ORDER_VENUES names deribit: Deribit has no order port in HapieCoin to switch on");
    expect(named("coinswitch,deribit")).toThrow(/names deribit/);
    // its prices are needed to check an order, and its account to read one back and to check a sell
    expect(named("coinswitch", { API_VENUES: "delta_india" , ACCOUNT_READ_VENUES: "" })).toThrow("PREVIEW_ORDER_VENUES names coinswitch, which API_VENUES does not: an order there could not be checked against a price");
    expect(named("coinswitch", { ACCOUNT_READ_VENUES: "" })).toThrow("PREVIEW_ORDER_VENUES names coinswitch, which ACCOUNT_READ_VENUES does not: an order there could not be read back, nor a sell checked against the position");
    // LIVE_TRADING_VENUES still refuses the venue (ADR-175): the two lists are not two spellings of one switch
    expect(() => loadConfig({ ...READ, LIVE_TRADING_VENUES: "coinswitch" }, quiet)).toThrow(ConfigError);
  });

  it("HC-TR-368 the list is read against what a venue says of itself, so a registry with no such venue honours no name", () => {
    const cores = [{ id: "delta_india", label: "Delta Exchange India", capabilities: { options: true, perpetuals: true, liveTrading: true, greeksFromVenue: true, oiInCompactTicker: false, spotFallback: null } }] as const;
    expect(previewOrderVenuesOf("", ["delta_india"], [], cores)).toEqual([]);
    expect(() => previewOrderVenuesOf("coinswitch", ["delta_india", "coinswitch"], ["coinswitch"], cores)).toThrow(/unknown venue "coinswitch"/);
    expect(() => previewOrderVenuesOf("delta_india", ["delta_india"], [], cores)).toThrow(/trades live/);
    expect(previewOrderVenuesOf("coinswitch", ["coinswitch"], ["coinswitch"])).toEqual(["coinswitch"]);
  });

  it("HC-TR-368 the limits on one order have small defaults and bounds of their own", () => {
    expect(loadConfig(BASE, quiet).previewOrders).toEqual({ maxPremium: 10, maxPerDay: 10, bandPct: 5, graceMs: 60_000 });
    expect(loadConfig({ ...BASE, PREVIEW_ORDER_MAX_PREMIUM: "2.5", PREVIEW_ORDER_MAX_PER_DAY: "3", PREVIEW_ORDER_GRACE_MS: "90000" }, quiet).previewOrders).toEqual({ maxPremium: 2.5, maxPerDay: 3, bandPct: 5, graceMs: 90_000 });
    // the wait is this path's own: Delta's setting does not move it
    expect(loadConfig({ ...BASE, TRADING_LOST_ANSWER_GRACE_MS: "0" }, quiet).previewOrders.graceMs).toBe(60_000);
    for (const bad of ["-1", "1.5", "3600001"]) expect(() => loadConfig({ ...BASE, PREVIEW_ORDER_GRACE_MS: bad }, quiet), bad).toThrow(/PREVIEW_ORDER_GRACE_MS/);
    for (const bad of ["0", "-1", "0.001", "1001", "lots"]) expect(() => loadConfig({ ...BASE, PREVIEW_ORDER_MAX_PREMIUM: bad }, quiet), bad).toThrow(/PREVIEW_ORDER_MAX_PREMIUM/);
    for (const bad of ["0", "1.5", "101"]) expect(() => loadConfig({ ...BASE, PREVIEW_ORDER_MAX_PER_DAY: bad }, quiet), bad).toThrow(/PREVIEW_ORDER_MAX_PER_DAY/);
  });

  it("HC-TR-368 nothing in the repository names the setting for a deployment: the production compose file and the sample environment do not carry it", () => {
    for (const file of ["../../../deploy/compose.prod.yml", "../../../deploy/env.example"]) {
      expect(readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8"), file).not.toMatch(/PREVIEW_ORDER/);
    }
  });

  it("HC-TR-368 in production an order never travels over plain http: it goes to the address the account is read from, which must be https", () => {
    const on = { ...PROD, API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch", PREVIEW_ORDER_VENUES: "coinswitch" };
    expect(loadConfig(on, quiet).previewOrderVenues).toEqual(["coinswitch"]);
    expect(() => loadConfig({ ...on, COINSWITCH_ACCOUNT_URL: "http://dma.coinswitch.co" }, quiet)).toThrow("the account address of coinswitch must be https in production");
    // nor is "not listed" believed at once there: the wait cannot be set under half a minute where orders are switched on
    expect(() => loadConfig({ ...on, PREVIEW_ORDER_GRACE_MS: "0" }, quiet)).toThrow("PREVIEW_ORDER_GRACE_MS must be at least 30000 where orders are switched on: an order just sent may not be listed yet");
    // an order is real money on the owner's own machine too: the floor holds everywhere but under test
    expect(() => loadConfig({ ...READ, NODE_ENV: "development", PREVIEW_ORDER_VENUES: "coinswitch", PREVIEW_ORDER_GRACE_MS: "1000" }, quiet)).toThrow(/at least 30000/);
    expect(loadConfig({ ...READ, NODE_ENV: "development", PREVIEW_ORDER_VENUES: "coinswitch" }, quiet).previewOrders.graceMs).toBe(60_000);
    expect(loadConfig({ ...READ, PREVIEW_ORDER_VENUES: "coinswitch", PREVIEW_ORDER_GRACE_MS: "0" }, quiet).previewOrders.graceMs).toBe(0); // under test only
    expect(() => loadConfig({ ...on, PREVIEW_ORDER_GRACE_MS: "29999" }, quiet)).toThrow(/at least 30000/);
    expect(loadConfig({ ...on, PREVIEW_ORDER_GRACE_MS: "30000" }, quiet).previewOrders.graceMs).toBe(30_000);
    expect(loadConfig({ ...PROD, PREVIEW_ORDER_GRACE_MS: "0" }, quiet).previewOrderVenues).toEqual([]); // no venue named: nothing to wait for
  });
});

describe("HC-TR-368 the order port is reached from one place (ADR-181)", () => {
  const SRC = fileURLToPath(new URL(".", import.meta.url));
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
  const naming = (word: RegExp): string[] => files(SRC).filter((f) => word.test(readFileSync(f, "utf8"))).map((f) => f.slice(SRC.length).replace(/\\/g, "/")).sort();

  it("HC-TR-368 only the order routes ask for an order port: no strategy, Autopilot, settlement or background job can", () => {
    expect(naming(/orderPortFor|orderPortOfUser|orderPortOf\b/)).toEqual(["main.ts", "preview-orders.ts", "routes/preview-orders.ts", "routes/shared.ts", "test-support/harness.ts", "venues.ts"]);
    // one more name reaches a port without handing it on: which venues a user could order on, for the key list. It answers venue ids, never a port
    expect(naming(/orderableVenues/)).toEqual(["preview-orders.ts", "routes/account-read.ts"]);
    // and of those, one file calls it to place or cancel
    expect(naming(/port\.(place|cancel)\(/)).toEqual(["routes/preview-orders.ts"]);
    // nothing builds the order client or its signature by another road: the package hands out neither, and no app names them
    expect(naming(/CoinswitchOrderClient|signCoinswitchPost|\.orders\??\.?\(|order-sign/)).toEqual(["test-support/scripted-coinswitch.ts"]); // a comment there, and no import
    expect(readFileSync(join(SRC, "test-support/scripted-coinswitch.ts"), "utf8")).not.toMatch(/import[^;]*(CoinswitchOrderClient|signCoinswitchPost)/);
    const root = readFileSync(join(SRC, "../../../packages/venues/src/index.ts"), "utf8");
    expect(root).not.toMatch(/CoinswitchOrderClient|signCoinswitchPost/);
    for (const app of ["gateway", "ingest", "web"]) {
      const named = files(join(SRC, `../../${app}/src`)).filter((f) => /orderPortFor|orderPortOf\b|CoinswitchOrderClient|signCoinswitchPost|FakeOrderPort|\/v5\/order\/(create|cancel)/.test(readFileSync(f, "utf8")));
      expect(named, app).toEqual([]);
    }
  });

  it("HC-TR-368 the order tables are written by the order routes and read by the key routes, and by nothing else", () => {
    expect(naming(/\bvenueOrders\b/)).toEqual(["db/schema.ts", "preview-orders.ts", "routes/credentials.ts", "routes/preview-orders.ts"]);
    expect(naming(/\bvenueOrderConsents\b/)).toEqual(["db/schema.ts", "routes/preview-orders.ts"]);
    // Delta's order path does not know the port, the tables or the setting
    for (const file of ["routes/live-exec.ts", "routes/live.ts", "routes/strategies.ts", "autopilot-live.ts"]) {
      expect(readFileSync(join(SRC, file), "utf8"), file).not.toMatch(/previewOrder|venueOrders|orderPortFor|PREVIEW_ORDER/);
    }
  });
});
