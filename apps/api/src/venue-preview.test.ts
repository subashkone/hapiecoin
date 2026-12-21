// HC-SH-149 (ADR-169): the three routes that store a caller's venue refuse a preview venue this API does not serve.
// No venue is a preview today, so Deribit stands in for one: the core those routes read is marked, and the same
// requests are sent to an API that leaves it out of API_VENUES and to one that names it.
import type { Alert, Broker, Strategy } from "@hapiecoin/schema";
import type * as Venues from "@hapiecoin/venues";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { strategies } from "./db/schema.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";

vi.mock("@hapiecoin/venues", async (original) => {
  const venues = await original<typeof Venues>();
  return { ...venues, getVenueCore: (id: string) => (id === "deribit" ? { ...venues.getVenueCore(id), preview: true } : venues.getVenueCore(id)) };
});

const REFUSAL = "Deribit is not available on HapieCoin yet";
const CALL = { kind: "call", side: "buy", strike: "80000", expiry: "2026-09-25", symbol: "C-BTC-80000-250926", lots: 10, price: "1200" };
const ON_PREVIEW = { ...CALL, symbol: "BTC-25SEP26-80000-C" };
const BROKER = { name: "Preview exchange", feePct: "0", gstPct: "0", feeCapPct: "0", venue: "deribit" };
const PRICE_ALERT = { kind: "price", asset: "BTC", op: ">=", value: "82000", channels: ["push"] };

let closed: TestApp;
let open: TestApp;
let alice: string;
let bob: string;
beforeAll(async () => {
  closed = await createTestApp(); // API_VENUES is delta_india
  open = await createTestApp({ API_VENUES: "delta_india,deribit" });
  alice = (await closed.signUp("alice-preview@hapiecoin.test")).cookie;
  bob = (await open.signUp("bob-preview@hapiecoin.test")).cookie;
});
afterAll(async () => {
  await closed.close();
  await open.close();
});

async function refused(res: Response): Promise<void> {
  expect(res.status).toBe(400);
  expect(((await res.json()) as { message: string }).message).toBe(REFUSAL);
}

describe("HC-SH-149 [API] a preview venue this API does not serve is refused at create (ADR-169)", () => {
  it("refuses an exchange, a strategy and an alert on it with a 400 that names the venue", async () => {
    await refused(await closed.request("/v1/brokers", { cookie: alice, json: BROKER }));
    await refused(await closed.request("/v1/strategies", { cookie: alice, json: { name: "On the preview venue", asset: "BTC", venue: "deribit", legs: [ON_PREVIEW] } }));
    await refused(await closed.request("/v1/alerts", { cookie: alice, json: { ...PRICE_ALERT, venue: "deribit" } }));
  });

  it("refuses a P&L alert whose strategy sits on it, although the request names no venue", async () => {
    const made = await closed.request("/v1/strategies", { cookie: alice, json: { name: "Moved to the preview venue", asset: "BTC", legs: [CALL] } });
    expect(made.status).toBe(201);
    const s = (await made.json()) as Strategy;
    await closed.deps.db.update(strategies).set({ venue: "deribit" }).where(eq(strategies.id, s.id));
    await refused(await closed.request("/v1/alerts", { cookie: alice, json: { kind: "pnl", asset: "BTC", strategyId: s.id, op: ">=", value: "20", channels: ["push"] } }));
  });

  it("still takes all three on a venue every user has", async () => {
    expect((await closed.request("/v1/brokers", { cookie: alice, json: { ...BROKER, name: "Own Delta", venue: "delta_india" } })).status).toBe(201);
    expect((await closed.request("/v1/strategies", { cookie: alice, json: { name: "On Delta", asset: "BTC", venue: "delta_india", legs: [CALL] } })).status).toBe(201);
    expect((await closed.request("/v1/alerts", { cookie: alice, json: { ...PRICE_ALERT, venue: "delta_india" } })).status).toBe(201);
  });

  it("takes all three on the preview venue once API_VENUES names it", async () => {
    const b = await open.request("/v1/brokers", { cookie: bob, json: BROKER });
    expect(b.status).toBe(201);
    expect(((await b.json()) as Broker).venue).toBe("deribit");
    const made = await open.request("/v1/strategies", { cookie: bob, json: { name: "On the preview venue", asset: "BTC", venue: "deribit", legs: [ON_PREVIEW] } });
    expect(made.status).toBe(201);
    const s = (await made.json()) as Strategy;
    expect(s.venue).toBe("deribit");
    const price = await open.request("/v1/alerts", { cookie: bob, json: { ...PRICE_ALERT, venue: "deribit" } });
    expect(price.status).toBe(201);
    const pnl = await open.request("/v1/alerts", { cookie: bob, json: { kind: "pnl", asset: "BTC", strategyId: s.id, op: ">=", value: "20", channels: ["push"] } });
    expect(pnl.status).toBe(201);
    expect(((await pnl.json()) as Alert).venue).toBe("deribit");
  });
});
