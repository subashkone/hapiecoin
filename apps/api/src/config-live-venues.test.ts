// HC-TR-352 (ADR-175): LIVE_TRADING_VENUES from the environment to the Config, with a registry in which a second
// venue can trade. The real registry holds none, so there `loadConfig` can only answer an empty list or stop; here
// Deribit is given live orders for the length of this file, and for nothing else.
import { describe, expect, it, vi } from "vitest";
import type * as Core from "@hapiecoin/venues/core";
import { ConfigError, loadConfig } from "./config.js";

vi.mock("@hapiecoin/venues/core", async (original) => {
  const real = await original<typeof Core>();
  return { ...real, listVenueCores: () => real.listVenueCores().map((v) => (v.id === "deribit" ? { ...v, capabilities: { ...v.capabilities, liveTrading: true } } : v)) };
});

const BASE = { NODE_ENV: "test", BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef", CREDENTIALS_ENC_KEY: Buffer.alloc(32, 1).toString("base64") };
const quiet = { warn: () => undefined };

describe("HC-TR-352 the live switch per venue, from the environment to the config (ADR-175)", () => {
  it("a venue that can trade is in the config only when LIVE_TRADING_VENUES names it and API_VENUES reads it", () => {
    expect(loadConfig({ ...BASE, API_VENUES: "delta_india,deribit" }, quiet).liveTradingVenues).toEqual([]); // able to trade, not named: off
    expect(loadConfig({ ...BASE, LIVE_TRADING_VENUES: "deribit", API_VENUES: "delta_india,deribit" }, quiet).liveTradingVenues).toEqual(["deribit"]);
    // the check is against the venues this API reads, not against every venue there is
    expect(() => loadConfig({ ...BASE, LIVE_TRADING_VENUES: "deribit" }, quiet)).toThrow(ConfigError);
    expect(() => loadConfig({ ...BASE, LIVE_TRADING_VENUES: "deribit", API_VENUES: "delta_india,coinswitch" }, quiet)).toThrow(/which API_VENUES does not/);
  });
});
