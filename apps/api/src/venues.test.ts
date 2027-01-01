// HC-SH-125 (ADR-070): the API's venue clients, served from the recorded venue fixtures through an injected fetch.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Venue } from "@hapiecoin/schema";
import { FakeDeltaTradingClient, type FetchLike, type VenueAdapter, VenueCapabilityError, getVenue, getVenueCore, listVenues } from "@hapiecoin/venues";
import { runAutopilot } from "./autopilot.js";
import { loadConfig } from "./config.js";
import type { Db } from "./db/client.js";
import { refreshPlaybookRecords } from "./playbooks.js";
import { detectProposals } from "./proposals.js";
import { HttpError } from "./security/errors.js";
import { createVenueClients, establishedVenues, notOfferedReason, requireOffered } from "./venues.js";

const BASE = { NODE_ENV: "test", BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef", CREDENTIALS_ENC_KEY: Buffer.alloc(32, 1).toString("base64") };
const fixture = (name: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../spec/fixtures/${name}`, import.meta.url)), "utf-8"));
const none = { jsonrpc: "2.0", result: [] };
const requested: string[] = [];

/** Delta India and Deribit public REST, answered from the fixtures; anything else is a 404. */
const fetchFixtures: FetchLike = (input) => {
  const url = new URL(input);
  requested.push(url.origin + url.pathname);
  const btc = (url.searchParams.get("currency") ?? url.searchParams.get("underlying_asset_symbols") ?? "BTC").toUpperCase() === "BTC";
  let body: unknown;
  let status = 200;
  if (url.pathname.endsWith("/v2/products")) body = fixture("delta-products.json");
  else if (url.pathname.endsWith("/v2/tickers")) body = btc ? fixture("delta-tickers.json") : { success: true, result: [] };
  else if (url.pathname.endsWith("get_instruments")) body = btc && url.searchParams.get("kind") !== "future" ? fixture("deribit-instruments-btc.json") : none;
  else if (url.pathname.endsWith("get_book_summary_by_currency")) body = btc ? fixture("deribit-book-summary-btc.json") : none;
  else {
    status = 404;
    body = { error: "not here" };
  }
  return Promise.resolve({ status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(body)) });
};

describe("HC-SH-125 [API] venue clients (ADR-070)", () => {
  it("builds a trading client per trading venue, a public REST client per API_VENUES entry, and refuses the rest", () => {
    const config = loadConfig({ ...BASE, API_VENUES: "delta_india,deribit" }, { warn: () => undefined });
    const clients = createVenueClients(config, { fetch: fetchFixtures });
    expect(clients.venues).toEqual(["delta_india", "deribit"]);
    expect(clients.tradingFor("delta_india")).toBeDefined();
    expect(() => clients.tradingFor("deribit")).toThrowError(VenueCapabilityError); // data-only: no client exists, so no order can be built
    expect(() => clients.tradingFor("okx")).toThrowError(VenueCapabilityError);
    expect(clients.restFor("delta_india")).not.toBeNull();
    expect(clients.restFor("deribit")).not.toBeNull();
    expect(clients.restFor("okx")).toBeNull();
    expect(clients.sources.map((s) => s.venue)).toEqual(["delta_india", "deribit"]);
  });

  it("HC-TR-352 a second trading venue gets no client unless LIVE_TRADING_VENUES names it; Delta Exchange India gets its client with the variable absent, as before (ADR-175)", () => {
    // the registry holds no second trading venue yet: one is handed in beside the real adapters
    const built: string[] = [];
    const second = { ...getVenue("deribit"), id: "stubex", trading: (o: { baseUrl: string }) => (built.push(String(o.baseUrl)), new FakeDeltaTradingClient()) } as unknown as VenueAdapter;
    const adapters = [...listVenues(), second];
    const config = loadConfig({ ...BASE, API_VENUES: "delta_india,deribit" }, { warn: () => undefined });
    expect(config.liveTradingVenues).toEqual([]);
    const off = createVenueClients(config, { fetch: fetchFixtures, adapters });
    expect(off.tradingFor("delta_india")).toBeDefined(); // not governed by the list
    expect(() => off.tradingFor("stubex")).toThrowError(VenueCapabilityError); // it has a factory and is not named: no client, so no order
    expect(built).toEqual([]); // the factory was never called
    expect(() => off.tradingFor("deribit")).toThrowError(VenueCapabilityError); // data-only, as before
    // named: the config is put together by hand, because the stub is in no registry for LIVE_TRADING_VENUES to be read against
    const named = { ...config, liveTradingVenues: ["stubex" as Venue], venueRestUrls: { ...config.venueRestUrls, stubex: "https://rest.stubex.test" } };
    const on = createVenueClients(named, { fetch: fetchFixtures, adapters });
    expect(on.tradingFor("stubex")).toBeInstanceOf(FakeDeltaTradingClient);
    // one client, built against the venue's public REST base: a second venue has no trading base of its own yet (GAPS #202 b)
    expect(built).toEqual(["https://rest.stubex.test"]);
    expect(on.tradingFor("delta_india")).toBeDefined();
    // a venue that is named and has no factory stops the server: it is never left looking switched on
    expect(() => createVenueClients({ ...config, liveTradingVenues: ["deribit"] }, { fetch: fetchFixtures })).toThrowError(VenueCapabilityError);
  });

  it("HC-TR-361 an account reader exists only for a venue ACCOUNT_READ_VENUES names, asks that venue's own account address, and gives the venue no trading client (ADR-179)", async () => {
    const off = createVenueClients(loadConfig({ ...BASE, API_VENUES: "delta_india,coinswitch" }, { warn: () => undefined }), { fetch: fetchFixtures });
    expect(off.accountReaderFor("coinswitch")).toBeNull(); // served, not named: no reader, so no key is ever used
    expect(off.accountReaderFor("delta_india")).toBeNull();
    const config = loadConfig({ ...BASE, API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" }, { warn: () => undefined });
    const on = createVenueClients(config, { fetch: fetchFixtures });
    const reader = on.accountReaderFor("coinswitch");
    expect(reader).not.toBeNull();
    expect(on.accountReaderFor("delta_india")).toBeNull();
    expect(on.accountReaderFor("deribit")).toBeNull();
    expect(on.accountReaderFor("okx")).toBeNull();
    expect(() => on.tradingFor("coinswitch")).toThrowError(VenueCapabilityError); // reading an account switches no order on
    expect(on.tradingFor("delta_india")).toBeDefined();
    // the reader asks CoinSwitch's own address, never the public market-data one (which is Bybit's for this venue)
    requested.length = 0;
    await reader!.verify({ apiKey: "key-abcd", apiSecret: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60" });
    expect(requested).toEqual(["https://dma.coinswitch.co/v5/account/wallet-balance"]);
    // a venue that is named and has no reader, or no address to ask, stops the server: it is never left looking switched on
    expect(() => createVenueClients({ ...config, accountReadVenues: ["deribit"] }, { fetch: fetchFixtures })).toThrowError("Venue deribit has no account reader");
    expect(() => createVenueClients({ ...config, accountReadUrls: {} }, { fetch: fetchFixtures })).toThrowError("Venue coinswitch has no account reader");
    expect(() => createVenueClients({ ...config, accountReadVenues: ["okx" as Venue] }, { fetch: fetchFixtures })).toThrowError("Venue okx has no account reader");
  });

  it("HC-TR-368 an order port exists only for a venue PREVIEW_ORDER_VENUES names, sends to that venue's own account address, and gives the venue no trading client (ADR-181)", async () => {
    const read = { ...BASE, API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" };
    const off = createVenueClients(loadConfig(read, { warn: () => undefined }), { fetch: fetchFixtures });
    expect(off.orderPortFor("coinswitch")).toBeNull(); // read, not named: no port, so no order can be built
    expect(off.orderPortFor("delta_india")).toBeNull();
    const config = loadConfig({ ...read, PREVIEW_ORDER_VENUES: "coinswitch" }, { warn: () => undefined });
    const on = createVenueClients(config, { fetch: fetchFixtures });
    const port = on.orderPortFor("coinswitch");
    expect(port).not.toBeNull();
    expect(on.orderPortFor("delta_india")).toBeNull();
    expect(on.orderPortFor("deribit")).toBeNull();
    expect(on.orderPortFor("okx")).toBeNull();
    // an order port is not a trading client: every Delta-shaped route still has nothing to trade CoinSwitch with
    expect(() => on.tradingFor("coinswitch")).toThrowError(VenueCapabilityError);
    expect(on.tradingFor("delta_india")).toBeDefined();
    // it asks CoinSwitch's own address, never the public market-data one
    requested.length = 0;
    await port!.find({ apiKey: "key-abcd", apiSecret: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60" }, { symbol: "BTC-24SEP27-46000-C-USDT", clientOrderId: "hc_AbCdEf012345" });
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((url) => url.startsWith("https://dma.coinswitch.co/v5/order/"))).toBe(true);
    // a venue that is named and has no port, or no address to send to, stops the server: it is never left looking switched on
    expect(() => createVenueClients({ ...config, previewOrderVenues: ["deribit"] }, { fetch: fetchFixtures })).toThrowError("Venue deribit has no order port");
    expect(() => createVenueClients({ ...config, accountReadVenues: [], accountReadUrls: {} }, { fetch: fetchFixtures })).toThrowError("Venue coinswitch has no order port");
    expect(() => createVenueClients({ ...config, previewOrderVenues: ["okx" as Venue] }, { fetch: fetchFixtures })).toThrowError("Venue okx has no order port");
  });

  it("the default venue's trading client signs against DELTA_TRADING_REST_URL, not the public base", async () => {
    const config = loadConfig({ ...BASE, DELTA_TRADING_REST_URL: "https://testnet.example.test" }, { warn: () => undefined });
    const clients = createVenueClients(config, { fetch: fetchFixtures });
    requested.length = 0;
    await clients.tradingFor("delta_india").getProduct("C-BTC-80000-250926").catch(() => null); // the fixture fetch answers 404: the host is what matters
    expect(requested.some((u) => u.startsWith("https://testnet.example.test/"))).toBe(true);
    expect(requested.some((u) => u.startsWith("https://api.india.delta.exchange/"))).toBe(false);
  });

  it("HC-TR-295 the margin inputs of a trading venue carry each contract's percent, scaling factor and threshold from its product list; a data-only venue gives none", async () => {
    const config = loadConfig({ ...BASE, API_VENUES: "delta_india,deribit" }, { warn: () => undefined });
    const clients = createVenueClients(config, { fetch: fetchFixtures });
    const inputs = await clients.marginInputs("BTC", "delta_india", 80_000);
    expect(inputs?.spot).toBe(80_000); // the caller's spot: no ticker is read for it
    expect(inputs!.params.size).toBeGreaterThan(0);
    // the recorded list carries all three on every contract: one dropped on the way would leave every trade without a figure
    for (const v of inputs!.params.values()) {
      expect(v.initialMarginPct).toBeDefined();
      expect(v.initialMarginScalingFactor).toBeDefined();
      expect(Number(v.maxLeverageNotional)).toBeGreaterThan(0);
    }
    expect(await clients.marginInputs("BTC", "deribit", 80_000)).toBeNull();
  });

  it("the snapshotter sources, the live spot and the rules tick speak each venue's dialect and stamp its id", async () => {
    const config = loadConfig({ ...BASE, API_VENUES: "delta_india,deribit" }, { warn: () => undefined });
    const clients = createVenueClients(config, { fetch: fetchFixtures });
    const [delta, deribit] = clients.sources;
    const deltaProducts = await delta!.products();
    expect(deltaProducts.length).toBeGreaterThan(0);
    expect(deltaProducts.every((p) => p.venue === "delta_india" && p.id.startsWith("delta_india:"))).toBe(true);
    const deribitProducts = await deribit!.products();
    expect(deribitProducts.length).toBe(950);
    expect(deribitProducts.every((p) => p.venue === "deribit" && p.id.startsWith("deribit:"))).toBe(true);
    expect((await deribit!.tickers("BTC")).every((q) => q.instrumentId.startsWith("deribit:"))).toBe(true);
    // the rules tick: marks keyed by the bare venue symbol, the spot from the first ticker that carries one
    const tickDelta = await clients.tick("BTC", "delta_india");
    expect(tickDelta?.spot).toBeGreaterThan(0);
    expect(tickDelta!.marks.size).toBeGreaterThan(0);
    expect([...tickDelta!.marks.keys()].every((k) => !k.includes(":"))).toBe(true);
    const tickDeribit = await clients.tick("BTC", "deribit");
    expect(tickDeribit?.spot).toBeGreaterThan(0);
    expect([...tickDeribit!.marks.keys()].some((k) => k === "BTC-12SEP26-69000-C")).toBe(true);
    expect(await clients.tick("BTC", "okx")).toBeNull();
    expect(await clients.liveSpot("BTC", "delta_india")).toBeGreaterThan(0);
    expect(await clients.liveSpot("BTC", "deribit")).toBeGreaterThan(0);
    expect(await clients.liveSpot("ETH", "deribit")).toBeNull(); // the fixture lists BTC only: no spot
    expect(await clients.liveSpot("BTC", "okx")).toBeNull();
  });

  it("the default configuration reads Delta India only", async () => {
    const clients = createVenueClients(loadConfig(BASE, { warn: () => undefined }), { fetch: fetchFixtures });
    expect(clients.venues).toEqual(["delta_india"]);
    expect(clients.restFor("deribit")).toBeNull();
    expect(await clients.tick("BTC", "deribit")).toBeNull();
    expect(clients.sources).toHaveLength(1);
  });
});

describe("HC-SH-149 a preview venue is used only where this API serves it (ADR-169)", () => {
  const preview = { ...getVenueCore("deribit"), label: "Somewhere", preview: true };

  it("never refuses Delta India or Deribit, the venues every user has, whatever API_VENUES names", () => {
    for (const id of ["delta_india", "deribit"]) {
      const core = getVenueCore(id);
      expect(notOfferedReason(core, []), id).toBeNull();
      expect(() => requireOffered(core, ["delta_india"]), id).not.toThrow();
    }
  });

  it("refuses a preview venue with a 400 that names it, until API_VENUES lists its id", () => {
    expect(notOfferedReason(preview, ["delta_india"])).toBe("Somewhere is not available on HapieCoin yet");
    let thrown: unknown;
    try {
      requireOffered(preview, ["delta_india"]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).status).toBe(400);
    expect((thrown as HttpError).message).toBe("Somewhere is not available on HapieCoin yet");
    expect(notOfferedReason(preview, ["delta_india", "deribit"])).toBeNull();
    expect(() => requireOffered(preview, ["deribit"])).not.toThrow();
  });
});

describe("HC-SH-150 Autopilot, proposals and playbook records leave a preview venue out (ADR-170)", () => {
  it("keeps every venue a user has, in the order given, and drops CoinSwitch while it is a preview", () => {
    expect(establishedVenues(["delta_india"])).toEqual(["delta_india"]);
    expect(establishedVenues(["deribit", "delta_india"])).toEqual(["deribit", "delta_india"]);
    expect(establishedVenues(["delta_india", "coinswitch", "deribit"])).toEqual(["delta_india", "deribit"]);
    expect(establishedVenues(["coinswitch"])).toEqual([]);
  });

  it("the three engines leave a preview venue out themselves: handed only CoinSwitch, none of them reads anything", async () => {
    // a database that fails on any use: an engine that looked at the venue would have to read its chain or its traders
    const untouched = new Proxy({}, { get: (_target, key) => { throw new Error(`database read: ${String(key)}`); } }) as unknown as Db;
    const logger = { info: () => undefined, warn: () => undefined };
    expect(await runAutopilot({ db: untouched, logger }, ["coinswitch"])).toEqual({ entered: 0, skipped: 0, noted: 0, failed: 0 });
    expect(await detectProposals({ db: untouched, logger, telegram: null, webUrl: "https://x.example", telegramCap: 3 }, ["coinswitch"])).toEqual({ created: 0, skipped: 0, noRecord: 0, noData: 0 });
    expect(await refreshPlaybookRecords({ db: untouched, logger }, ["coinswitch"])).toEqual({ computed: 0, skipped: 0, noData: 0, failed: 0 });
    // the same database does fail an engine that is handed a venue every user has, so the three checks above can fail
    await expect(runAutopilot({ db: untouched, logger }, ["delta_india", "coinswitch"])).rejects.toThrow("database read");
    await expect(detectProposals({ db: untouched, logger, telegram: null, webUrl: "https://x.example", telegramCap: 3 }, ["coinswitch", "delta_india"])).rejects.toThrow("database read");
  });

  it("CoinSwitch is refused at create until API_VENUES names it, and is read from Bybit's public REST when it does", async () => {
    const core = getVenueCore("coinswitch");
    expect(notOfferedReason(core, ["delta_india"])).toBe("CoinSwitch is not available on HapieCoin yet");
    expect(notOfferedReason(core, ["delta_india", "coinswitch"])).toBeNull();
    const config = loadConfig({ ...BASE, API_VENUES: "delta_india,coinswitch" }, { warn: () => undefined });
    expect(config.venueRestUrls.coinswitch).toBe("https://api.bybit.com");
    expect(loadConfig({ ...BASE, BYBIT_REST_URL: "https://api.bybit.example" }, { warn: () => undefined }).venueRestUrls.coinswitch).toBe("https://api.bybit.example");
    const asked: string[] = [];
    const clients = createVenueClients(config, { fetch: (input) => {
      asked.push(new URL(input).host);
      return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({ retCode: 0, result: { list: [] }, time: 1 })) });
    } });
    expect(clients.venues).toEqual(["delta_india", "coinswitch"]);
    expect(clients.restFor("coinswitch")).not.toBeNull();
    expect(() => clients.tradingFor("coinswitch")).toThrowError(VenueCapabilityError); // data-only: no trading client was built
    expect(await clients.liveSpot("BTC", "coinswitch")).toBeNull(); // an empty list has no spot
    expect(asked).toContain("api.bybit.com");
    expect(await clients.marginInputs("BTC", "coinswitch")).toBeNull(); // nothing is traded here, so no margin is asked for
  });
});
