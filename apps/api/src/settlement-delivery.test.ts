// HC-TR-343 (ADR-171): a paper leg on a venue that publishes its own delivery price settles at that price, waits for
// it for a while before the recorded spot is taken, and says in its settlement note which of the two it was. A venue
// that publishes none (Delta Exchange India, Deribit) settles exactly as it always has.
import type { Strategy } from "@hapiecoin/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED } from "./db/seed.js";
import { DELIVERY_WAIT_MS, type DeliveryAnswer, type SettlementSource, settleExpired, withVenueDelivery } from "./settlement.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";
import { createVenueClients } from "./venues.js";

let t: TestApp;
let alice: string;
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const get = async (id: string) => json<Strategy>(await t.request(`/v1/strategies/${id}`, { cookie: alice }));

/** CoinSwitch settles at 08:00 UTC; Delta Exchange India's BTC options at 12:00 UTC. */
const CS_SETTLE = Date.UTC(2027, 0, 8, 8);
const DELTA_SETTLE = Date.UTC(2026, 8, 25, 12);
const MIN = 60_000;
const CS_CALL = { kind: "call", side: "buy", strike: "46000", expiry: "2027-01-08", symbol: "BTC-8JAN27-46000-C-USDT", lots: 10, price: "2550" };
const DELTA_CALL = { kind: "call", side: "buy", strike: "80000", expiry: "2026-09-25", symbol: "C-BTC-80000-250926", lots: 10, price: "1200" };

beforeAll(async () => {
  t = await createTestApp({ API_VENUES: "delta_india,coinswitch" }); // the preview venue is named, so a strategy can be made on it
  alice = (await t.signUp("delivery@hapiecoin.test")).cookie;
});
afterAll(() => t.close());

let n = 0;
async function coinswitchPaper(): Promise<Strategy> {
  n += 1;
  const broker = await json<{ id: string }>(await t.request("/v1/brokers", { cookie: alice, json: { name: `CoinSwitch paper ${n}`, feePct: "0.01", gstPct: "18", feeCapPct: "100", venue: "coinswitch" } }));
  const created = await json<Strategy>(await t.request("/v1/strategies", { cookie: alice, json: { name: `CoinSwitch settle ${n}`, asset: "BTC", venue: "coinswitch", legs: [CS_CALL] } }));
  const started = await json<Strategy>(await t.request(`/v1/strategies/${created.id}/start`, { cookie: alice, json: { mode: "paper", brokerId: broker.id, entries: { [created.legs[0]!.id]: "2550" } } }));
  expect(started.status).toBe("paper");
  expect(started.venue).toBe("coinswitch");
  return started;
}

/** A source whose answers are scripted, and which records what it was asked. */
function scripted(delivery: DeliveryAnswer | "throws", spot: number | null) {
  const asked: string[] = [];
  const source: SettlementSource = {
    spotAt: (asset, ms, venue) => {
      asked.push(`spot:${venue ?? "?"}:${asset}:${ms}`);
      return Promise.resolve(spot);
    },
    deliveryAt: (asset, ms, venue) => {
      asked.push(`delivery:${venue}:${asset}:${ms}`);
      return delivery === "throws" ? Promise.reject(new Error("unreachable")) : Promise.resolve(delivery);
    },
  };
  return { source, asked };
}

describe("HC-TR-343 a CoinSwitch paper leg settles at the exchange's delivery price, and the note names it", () => {
  it("books the leg at intrinsic value from the delivery price, with the venue's lot, and never asks for the recorded spot", async () => {
    const s = await coinswitchPaper();
    const { source, asked } = scripted({ price: 46_512.34 }, 99_999);
    const report = await settleExpired(t.deps, source, () => CS_SETTLE + 5 * MIN);
    expect(report).toMatchObject({ strategies: 1, settled: 1, archived: 1, skipped: 0 });
    expect(asked).toEqual([`delivery:coinswitch:BTC:${CS_SETTLE}`]);
    const done = await get(s.id);
    expect(done.status).toBe("archived");
    expect(done.closeReason).toBe("expired");
    expect(done.legs[0]).toMatchObject({ status: "squared_off", exitPrice: "512.34", closeReason: "expired" });
    // intrinsic 512.34 less the 2,550 paid, × 10 lots × 0.01 BTC a lot (Delta's 0.001 lot would book a tenth of it), kept to the cent
    expect(done.realizedPnl).toBe("-203.77");
    expect(done.adjustments.at(-1)?.reason).toBe("expired · settled BTC-8JAN27-46000-C-USDT at 512.34 (delivery price 46512.34)");
  });

  it("waits for the delivery price while it is pending, for twenty minutes past the instant", async () => {
    const s = await coinswitchPaper();
    const pending = scripted("pending", 46_400);
    expect(await settleExpired(t.deps, pending.source, () => CS_SETTLE + 5 * MIN)).toMatchObject({ strategies: 1, settled: 0, skipped: 1 });
    expect(await settleExpired(t.deps, pending.source, () => CS_SETTLE + DELIVERY_WAIT_MS - 1)).toMatchObject({ settled: 0, skipped: 1 });
    expect(pending.asked.filter((a) => a.startsWith("spot:"))).toEqual([]); // the recorded spot is not even read while the venue's own price may still come
    expect((await get(s.id)).status).toBe("paper");
    // the price arrives: the next pass settles at it
    const arrived = scripted({ price: 46_100 }, 46_400);
    expect(DELIVERY_WAIT_MS).toBe(20 * MIN); // shorter than the 30 minutes in which the recorded-spot source may still read the live spot
    expect(await settleExpired(t.deps, arrived.source, () => CS_SETTLE + 15 * MIN)).toMatchObject({ settled: 1, archived: 1 });
    expect((await get(s.id)).adjustments.at(-1)?.reason).toContain("at 100 (delivery price 46100)");
  });
});

describe("HC-TR-343 without a delivery price the leg settles at the index snapshot, as before, and the note says so", () => {
  it("takes the recorded spot once the wait is over, and says spot", async () => {
    const s = await coinswitchPaper();
    const { source, asked } = scripted("pending", 46_400);
    expect(await settleExpired(t.deps, source, () => CS_SETTLE + DELIVERY_WAIT_MS)).toMatchObject({ strategies: 1, settled: 1, archived: 1, skipped: 0 });
    expect(asked).toEqual([`delivery:coinswitch:BTC:${CS_SETTLE}`, `spot:coinswitch:BTC:${CS_SETTLE}`]);
    const done = await get(s.id);
    expect(done.legs[0]?.exitPrice).toBe("400");
    expect(done.adjustments.at(-1)?.reason).toBe("expired · settled BTC-8JAN27-46000-C-USDT at 400 (spot 46400)");
  });

  it("stays open when neither the delivery price nor a recorded spot is known", async () => {
    const s = await coinswitchPaper();
    const { source } = scripted("pending", null);
    expect(await settleExpired(t.deps, source, () => CS_SETTLE + DELIVERY_WAIT_MS + MIN)).toMatchObject({ settled: 0, skipped: 1 });
    expect((await get(s.id)).status).toBe("paper");
    // closed by hand so that it does not carry into the cases below
    expect(await settleExpired(t.deps, scripted({ price: 46_000 }, null).source, () => CS_SETTLE + 2 * DELIVERY_WAIT_MS)).toMatchObject({ settled: 1 });
  });
});

describe("HC-TR-343 Delta and Deribit legs settle exactly as before", () => {
  it("a venue that answers \"none\" settles at the recorded spot at once, with the note it always had", async () => {
    const created = await json<Strategy>(await t.request("/v1/strategies", { cookie: alice, json: { name: "Delta settle", asset: "BTC", legs: [DELTA_CALL] } }));
    const s = await json<Strategy>(await t.request(`/v1/strategies/${created.id}/start`, { cookie: alice, json: { mode: "paper", brokerId: SEED.brokerId, entries: { [created.legs[0]!.id]: "1200" } } }));
    expect(s.venue).toBe("delta_india");
    const { source, asked } = scripted("none", 81_000);
    // five minutes past the instant: no waiting for a venue that publishes no delivery price
    const report = await settleExpired(t.deps, source, () => DELTA_SETTLE + 5 * MIN);
    expect(report).toMatchObject({ strategies: 1, settled: 1, archived: 1, skipped: 0 });
    expect(asked).toEqual([`delivery:delta_india:BTC:${DELTA_SETTLE}`, `spot:delta_india:BTC:${DELTA_SETTLE}`]);
    const done = await get(s.id);
    expect(done.legs[0]?.exitPrice).toBe("1000");
    expect(done.realizedPnl).toBe("-2"); // (1,000 − 1,200) × 10 lots × 0.001 BTC, the figure the settlement tests have always pinned
    expect(done.adjustments.at(-1)?.reason).toBe("expired · settled C-BTC-80000-250926 at 1000 (spot 81000)");
  });

  it("the real wiring answers \"none\" for Delta Exchange India and Deribit, and reads a delivery price only where the venue's REST has one", async () => {
    const base: SettlementSource = { spotAt: () => Promise.resolve(81_000) };
    const reads: string[] = [];
    const wired = withVenueDelivery(base, (venue) => {
      reads.push(venue);
      return t.deps.config.apiVenues.includes(venue as "delta_india") ? (venue === "coinswitch" ? { deliveryPrice: (asset, date) => Promise.resolve(asset === "BTC" && date === "2027-01-08" ? "46512.34" : null) } : {}) : null;
    });
    expect(await wired.deliveryAt?.("BTC", DELTA_SETTLE, "delta_india")).toBe("none"); // its REST has no delivery price
    expect(await wired.deliveryAt?.("BTC", DELTA_SETTLE, "deribit")).toBe("none"); // not read by this API at all
    expect(await wired.deliveryAt?.("BTC", CS_SETTLE, "coinswitch")).toEqual({ price: 46_512.34 });
    expect(await wired.deliveryAt?.("ETH", CS_SETTLE, "coinswitch")).toBe("pending"); // not listed yet
    expect(reads).toEqual(["delta_india", "deribit", "coinswitch", "coinswitch"]);
    expect(await wired.spotAt("BTC", DELTA_SETTLE, "delta_india")).toBe(81_000); // the spot source is passed through untouched
    // a price that is no figure, or not above zero, and a read that fails, are all "pending": the settler waits, then falls back
    for (const answer of ["0", "n/a", "", "Infinity", "-5"]) expect(await withVenueDelivery(base, () => ({ deliveryPrice: () => Promise.resolve(answer) })).deliveryAt?.("BTC", CS_SETTLE, "coinswitch"), answer).toBe("pending");
    expect(await withVenueDelivery(base, () => ({ deliveryPrice: () => Promise.reject(new Error("timeout")) })).deliveryAt?.("BTC", CS_SETTLE, "coinswitch")).toBe("pending");
    // the date asked for is the UTC day of the settlement instant
    const dates: string[] = [];
    await withVenueDelivery(base, () => ({ deliveryPrice: (_asset, date) => (dates.push(date), Promise.resolve(null)) })).deliveryAt?.("BTC", CS_SETTLE, "coinswitch");
    expect(dates).toEqual(["2027-01-08"]);
  });

  it("a Deribit leg settles at the recorded spot at once, with the note it always had", async () => {
    // Deribit is a venue every user has, so a strategy can be made on it whatever API_VENUES names; it settles at 08:00 UTC
    const DERIBIT_SETTLE = Date.UTC(2026, 8, 25, 8);
    const broker = await json<{ id: string }>(await t.request("/v1/brokers", { cookie: alice, json: { name: "Deribit paper", feePct: "0", gstPct: "0", feeCapPct: "0", venue: "deribit" } }));
    const created = await json<Strategy>(await t.request("/v1/strategies", { cookie: alice, json: { name: "Deribit settle", asset: "BTC", venue: "deribit", legs: [{ ...DELTA_CALL, symbol: "BTC-25SEP26-80000-C" }] } }));
    const s = await json<Strategy>(await t.request(`/v1/strategies/${created.id}/start`, { cookie: alice, json: { mode: "paper", brokerId: broker.id, entries: { [created.legs[0]!.id]: "1200" } } }));
    expect(s.venue).toBe("deribit");
    const { source, asked } = scripted("none", 81_000);
    expect(await settleExpired(t.deps, source, () => DERIBIT_SETTLE + 5 * MIN)).toMatchObject({ strategies: 1, settled: 1, archived: 1, skipped: 0 });
    expect(asked).toEqual([`delivery:deribit:BTC:${DERIBIT_SETTLE}`, `spot:deribit:BTC:${DERIBIT_SETTLE}`]);
    const done = await get(s.id);
    expect(done.legs[0]?.exitPrice).toBe("1000");
    expect(Number(done.realizedPnl)).toBeCloseTo(-200, 6); // (1,000 − 1,200) × 10 lots × 0.1 BTC, the figure the per-venue settlement test has always pinned
    expect(done.adjustments.at(-1)?.reason).toBe("expired · settled BTC-25SEP26-80000-C at 1000 (spot 81000)");
  });

  it("the API's own venue clients: only CoinSwitch's REST has a delivery price, so the settler's wiring answers \"none\" for the others", async () => {
    expect(t.deps.config.apiVenues).toEqual(["delta_india", "coinswitch"]);
    // the clients main.ts builds, with a transport that answers every delivery-price read with one settling BTC option
    const asked: string[] = [];
    const clients = createVenueClients({ ...t.deps.config, apiVenues: ["delta_india", "deribit", "coinswitch"] }, {
      fetch: (input) => {
        const url = new URL(input);
        asked.push(`${url.host}${url.pathname}`);
        return Promise.resolve({ status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({ retCode: 0, result: { list: [{ symbol: "BTC-8JAN27-46000-C-USDT", deliveryPrice: "46512.34" }] }, time: 1 })) });
      },
    });
    const wired = withVenueDelivery({ spotAt: () => Promise.resolve(81_000) }, (venue) => clients.restFor(venue));
    expect(await wired.deliveryAt?.("BTC", DELTA_SETTLE, "delta_india")).toBe("none");
    expect(await wired.deliveryAt?.("BTC", DELTA_SETTLE, "deribit")).toBe("none");
    expect(asked).toEqual([]); // nothing was even asked of Delta Exchange India or Deribit
    expect(await wired.deliveryAt?.("BTC", CS_SETTLE, "coinswitch")).toEqual({ price: 46_512.34 });
    expect(asked).toEqual(["api.bybit.com/v5/market/delivery-price"]);
  });
});
