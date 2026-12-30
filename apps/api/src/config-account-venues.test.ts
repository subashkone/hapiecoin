// HC-TR-361 (ADR-179): ACCOUNT_READ_VENUES from the environment to the Config, against the real registry, in which
// CoinSwitch is the one venue whose account is read without trading. Off unless named; a name that cannot be honoured
// stops the server with the reason.
import { describe, expect, it } from "vitest";
import { ConfigError, accountReadVenuesOf, loadConfig } from "./config.js";

const BASE = { NODE_ENV: "test", BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef", CREDENTIALS_ENC_KEY: Buffer.alloc(32, 1).toString("base64") };
const PROD = { ...BASE, NODE_ENV: "production", DATABASE_URL: "postgres://u:p@db:5432/hapiecoin", RESEND_API_KEY: "re_live", REDIS_URL: "redis://cache:6379" };
const quiet = { warn: () => undefined };

describe("HC-TR-361 the account-read switch per venue, from the environment to the config (ADR-179)", () => {
  it("HC-TR-361 no venue's account is read unless ACCOUNT_READ_VENUES names it, with the variable absent or empty too", () => {
    expect(loadConfig(BASE, quiet).accountReadVenues).toEqual([]);
    expect(loadConfig({ ...BASE, API_VENUES: "delta_india,coinswitch" }, quiet).accountReadVenues).toEqual([]); // served, not named: off
    expect(loadConfig({ ...BASE, API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "" }, quiet).accountReadVenues).toEqual([]);
    expect(loadConfig({ ...BASE, API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: " coinswitch , coinswitch," }, quiet).accountReadVenues).toEqual(["coinswitch"]);
    // the address the reader asks is CoinSwitch's own, and it is a setting of its own: not the public market-data address
    const config = loadConfig({ ...BASE, API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" }, quiet);
    expect(config.accountReadUrls).toEqual({ coinswitch: "https://dma.coinswitch.co" });
    expect(config.venueRestUrls.coinswitch).toBe("https://api.bybit.com");
    expect(loadConfig({ ...BASE, COINSWITCH_ACCOUNT_URL: "http://127.0.0.1:3999" }, quiet).accountReadUrls).toEqual({ coinswitch: "http://127.0.0.1:3999" });
    // it switches no order on
    expect(config.liveTradingVenues).toEqual([]);
  });

  it("HC-TR-361 ACCOUNT_READ_VENUES: an unknown venue, one without a reader, or one API_VENUES omits stops the server", () => {
    const named = (value: string, apiVenues = "delta_india,deribit,coinswitch") => () => loadConfig({ ...BASE, API_VENUES: apiVenues, ACCOUNT_READ_VENUES: value }, quiet);
    expect(named("okx")).toThrow(ConfigError);
    expect(named("okx")).toThrow('ACCOUNT_READ_VENUES names an unknown venue "okx" (known: delta_india, deribit, coinswitch)');
    // a venue that trades takes trading keys, and a data-only one takes none: neither has an account read this way
    expect(named("delta_india")).toThrow("ACCOUNT_READ_VENUES names delta_india: Delta Exchange India has no read-only account in HapieCoin to switch on");
    expect(named("deribit")).toThrow("ACCOUNT_READ_VENUES names deribit: Deribit has no read-only account in HapieCoin to switch on");
    expect(named("coinswitch,deribit")).toThrow(/names deribit/);
    expect(named("coinswitch", "delta_india")).toThrow("ACCOUNT_READ_VENUES names coinswitch, which API_VENUES does not: no exchange could be added there for a key to belong to");
    expect(() => loadConfig({ ...BASE, ACCOUNT_READ_VENUES: "coinswitch" }, quiet)).toThrow(/which API_VENUES does not/); // API_VENUES is delta_india by default
  });

  it("HC-TR-361 the list is read against what a venue says of itself, so a registry with no such venue honours no name", () => {
    const cores = [{ id: "delta_india", label: "Delta Exchange India", capabilities: { options: true, perpetuals: true, liveTrading: true, greeksFromVenue: true, oiInCompactTicker: false, spotFallback: null } }] as const;
    expect(accountReadVenuesOf("", ["delta_india"], cores)).toEqual([]);
    expect(() => accountReadVenuesOf("delta_india", ["delta_india"], cores)).toThrow(/has no read-only account/);
    expect(() => accountReadVenuesOf("coinswitch", ["delta_india", "coinswitch"], cores)).toThrow(/unknown venue "coinswitch"/);
  });

  it("HC-TR-361 the account address is a scheme and a host and nothing more: the reader signs the path it appends", () => {
    for (const bad of ["https://dma.coinswitch.co/v5", "https://dma.coinswitch.co/?x=1", "https://dma.coinswitch.co/#a", "https://user:pw@dma.coinswitch.co", "https://user@dma.coinswitch.co", "https://dma.coinswitch.co/?", "https://dma.coinswitch.co?", "https://dma.coinswitch.co/#", "https://dma.coinswitch.co\\", "https://dma.coinswitch.co//"]) {
      expect(() => loadConfig({ ...BASE, COINSWITCH_ACCOUNT_URL: bad }, quiet), bad).toThrow(/COINSWITCH_ACCOUNT_URL: must be an address with no path, query, fragment or sign-in part/);
    }
    // what is kept is the origin itself: no closing slash, the scheme and host in lower case, a port as given
    expect(loadConfig({ ...BASE, COINSWITCH_ACCOUNT_URL: "https://dma.coinswitch.co/" }, quiet).accountReadUrls.coinswitch).toBe("https://dma.coinswitch.co");
    expect(loadConfig({ ...BASE, COINSWITCH_ACCOUNT_URL: "HTTPS://DMA.CoinSwitch.co" }, quiet).accountReadUrls.coinswitch).toBe("https://dma.coinswitch.co");
    expect(loadConfig({ ...BASE, COINSWITCH_ACCOUNT_URL: "http://127.0.0.1:3999/" }, quiet).accountReadUrls.coinswitch).toBe("http://127.0.0.1:3999");
    expect(() => loadConfig({ ...BASE, COINSWITCH_ACCOUNT_URL: "not an address" }, quiet)).toThrow(/COINSWITCH_ACCOUNT_URL/);
  });

  it("HC-TR-361 in production a key never travels over plain http: the address of a named venue must be https", () => {
    const on = { ...PROD, API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" };
    expect(loadConfig(on, quiet).accountReadVenues).toEqual(["coinswitch"]);
    expect(() => loadConfig({ ...on, COINSWITCH_ACCOUNT_URL: "http://dma.coinswitch.co" }, quiet)).toThrow("the account address of coinswitch must be https in production");
    expect(loadConfig({ ...on, COINSWITCH_ACCOUNT_URL: "HTTPS://dma.coinswitch.co" }, quiet).accountReadVenues).toEqual(["coinswitch"]); // the scheme is judged, not its spelling
    // not named: the address is never asked, so it is not judged
    expect(loadConfig({ ...PROD, API_VENUES: "delta_india,coinswitch", COINSWITCH_ACCOUNT_URL: "http://dma.coinswitch.co" }, quiet).accountReadVenues).toEqual([]);
  });
});
