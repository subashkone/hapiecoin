// HC-TR-365 (ADR-181): what CoinSwitch WOULD BE sent, in what order, in one scripted run of single orders, held
// against a saved recording. The run goes through the order routes with the production wiring of main.ts
// (`createVenueClients`, the real `CoinswitchOrderClient`, the real account reader) over a scripted transport: no
// network, no real key, no real order. The script answers as Bybit's pages say; nothing of it was ever seen from
// CoinSwitch (GAPS #215), so the recording pins what HapieCoin sends and proves nothing of what CoinSwitch answers.
//
// To record again after a change that is MEANT to alter what CoinSwitch is sent (it needs its own ADR):
//   GOLDEN_RECORD=1 pnpm exec vitest run src/coinswitch-wire.golden.test.ts
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { COINSWITCH_ORDER_WRITE_PATHS, type Instrument, type Quote } from "@hapiecoin/venues";
import { PreviewOrder } from "@hapiecoin/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { brokerCredentials } from "./db/schema.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";
import { ScriptedCoinswitch } from "./test-support/scripted-coinswitch.js";
import { createVenueClients } from "./venues.js";

// RFC 8032 test vector 1: a published key pair, not anybody's key
const KEY = "cs-golden-key-0001";
const SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const SYMBOL = "BTC-24SEP27-46000-C-USDT";
const INSTRUMENT: Instrument = { venue: "coinswitch", id: 7001, symbol: SYMBOL, kind: "call", underlying: "BTC", quoteAsset: "USDT", settlingAsset: "USDT", strike: "46000", expiryCode: "240927", expiryDate: "2027-09-24", settlementTime: "2027-09-24T08:00:00.000Z", contractValue: "1", tickSize: "1", tickSteps: [{ min: "0", max: "100", tickSize: "1" }, { min: "100", max: null, tickSize: "5" }], minOrderQty: "0.01", state: "live", tradingStatus: "operational" };
const QUOTE: Quote = { venue: "coinswitch", symbol: SYMBOL, instrumentId: 7001, mark: "250", bid: "240", ask: "260", bidSize: "1", askSize: "1", markIv: 0.5, bidIv: null, askIv: null, greeks: null, oi: null, oiContracts: null, volume: null, spot: "45000", venueTs: 1, receivedAt: 1 };

let t: TestApp;
let venue: ScriptedCoinswitch;
let cookie: string;
let accountId: string;

beforeAll(async () => {
  t = await createTestApp({ API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch", PREVIEW_ORDER_VENUES: "coinswitch" });
  venue = new ScriptedCoinswitch().key(KEY, SECRET).ask(SYMBOL, 260);
  // the wiring of main.ts, with the scripted transport in the place of the network
  const clients = createVenueClients(t.config, { fetch: venue.transport });
  t.deps.orderPortFor = (v) => clients.orderPortFor(v);
  t.deps.accountReaderFor = (v) => clients.accountReaderFor(v);
  t.market.instruments = [INSTRUMENT];
  t.market.quotes = [QUOTE];
  cookie = await t.adminCookie();
  const userId = ((await (await t.request("/v1/me", { cookie })).json()) as { id: string }).id;
  const brokerId = ((await (await t.request("/v1/brokers", { cookie, json: { name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", venue: "coinswitch" } })).json()) as { id: string }).id;
  // the key row written past the routes: connecting one would ask the exchange, which is not what this run records
  const key = t.vault.seal(KEY);
  const secret = t.vault.seal(SECRET);
  accountId = "crd_golden_cs";
  await t.db.insert(brokerCredentials).values({ id: accountId, userId, brokerId, label: "Main", apiKeyMasked: "****0001", apiKeyCt: key.ct, apiKeyIv: key.iv, apiKeyTag: key.tag, apiSecretCt: secret.ct, apiSecretIv: secret.iv, apiSecretTag: secret.tag, connectedAt: new Date(), whitelistedIp: "172.236.179.136", keyId: key.kid });
});
afterAll(() => t.close());

/** A request that must answer 200 or 201; the order routes share a budget a minute, so each call starts a fresh window. */
async function ok(path: string, opts: { json?: unknown; method?: string } = {}): Promise<PreviewOrder> {
  t.now.value += 61_000;
  const res = await t.request(path, { cookie, ...opts });
  if (res.status !== 200 && res.status !== 201) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
  return PreviewOrder.parse(await res.json());
}
let requests = 0;
const place = (side: "buy" | "sell", price: string) => ok("/v1/preview-orders", { json: { accountId, symbol: SYMBOL, side, price, confirm: "LIVE", idempotencyKey: `golden-request-${(requests += 1)}` } });
const cancel = (o: PreviewOrder) => ok(`/v1/preview-orders/${o.id}/cancel`, { method: "POST" });

/** The moments of a row, which differ on every run. */
const TIMES = ["createdAt", "updatedAt", "sentAt", "checkedAt"];
// a sell is checked against the best bid too: 400 is above it

/** Compare with the saved file, to the byte; GOLDEN_RECORD=1 writes it instead (never in CI). */
function held(name: string, actual: unknown): void {
  const file = fileURLToPath(new URL(`./test-support/golden/${name}`, import.meta.url));
  const text = `${JSON.stringify(actual, null, 2)}\n`;
  if (process.env["GOLDEN_RECORD"] === "1") {
    if (process.env["CI"]) throw new Error("the recording is never rewritten in CI");
    writeFileSync(file, text);
    return;
  }
  const saved = readFileSync(file, "utf8");
  expect(actual).toEqual(JSON.parse(saved)); // the readable difference first
  expect(text).toBe(saved);
}

describe("HC-TR-365 what CoinSwitch would be sent is pinned by a saved recording (ADR-181)", () => {
  it("HC-TR-365 a placement and a cancel are sent as the saved recording says, signed as CoinSwitch's sample signs a POST", { timeout: 120_000 }, async () => {
    const steps: { step: string; order: PreviewOrder }[] = [];
    const note = (step: string, order: PreviewOrder): PreviewOrder => {
      steps.push({ step, order });
      return order;
    };
    // the key's owner agrees that it may place orders: nothing is sent to the exchange for that
    const agreed = await t.request(`/v1/credentials/${accountId}/order-consent`, { cookie, json: { confirm: "LIVE" } });
    expect(agreed.status).toBe(200);
    expect(venue.requests).toEqual([]);

    // 1. a buy far below the market rests, and is cancelled
    const resting = note("a buy far below the market rests", await place("buy", "5"));
    expect(resting.state).toBe("resting");
    expect(note("it is cancelled", await cancel(resting)).state).toBe("cancelled");

    // 2. a request that never arrives: not confirmed after every read, then sent again under the same id
    venue.dropNextRequests(1);
    const lost = note("a request that never arrives stays not confirmed", await place("buy", "6"));
    expect(lost.state).toBe("unconfirmed");
    const again = note("sent again under the same id, it rests", await ok(`/v1/preview-orders/${lost.id}/send-again`, { json: { confirm: "LIVE" } }));
    expect(again).toMatchObject({ id: lost.id, state: "resting", attempts: 2 });
    expect(note("and is cancelled", await cancel(again)).state).toBe("cancelled");

    // 3. an order whose ANSWER is lost exists all the same: it is read back, and nothing is sent twice
    venue.loseNextAnswers(1);
    const unheard = note("an order whose answer was lost is read back as resting", await place("buy", "7"));
    expect(unheard.state).toBe("resting");
    expect(note("and is cancelled too", await cancel(unheard)).state).toBe("cancelled");

    // 4. a buy at the ask fills; 5. a sell that only closes what was bought, checked against the account read just before
    const bought = note("a buy at the ask fills", await place("buy", "260"));
    expect(bought).toMatchObject({ state: "filled", filledQty: "0.01", avgFillPrice: "260" });
    const closing = note("a sell that only closes rests", await place("sell", "400"));
    expect(closing).toMatchObject({ state: "resting", reduceOnly: true });
    expect(note("and is cancelled as well", await cancel(closing)).state).toBe("cancelled");

    // every request was signed as the sample signs it, and went to CoinSwitch's own address
    expect(venue.requests.every((r) => r.signature === "valid")).toBe(true);
    expect(venue.requests.every((r) => r.url.startsWith("https://dma.coinswitch.co/v5/"))).toBe(true);
    // the only addresses written to are the two of the order client
    const written = [...new Set(venue.requests.filter((r) => r.method !== "GET").map((r) => new URL(r.url).pathname))].sort();
    expect(written).toEqual([...COINSWITCH_ORDER_WRITE_PATHS].sort());
    // five orders exist at the exchange, one for each row: none was doubled
    expect(venue.book.map((o) => o.orderLinkId)).toEqual([resting.id, lost.id, unheard.id, bought.id, closing.id]);

    // the ids are made anew on every run: each is named by the order it was made in
    const ids = [resting.id, lost.id, unheard.id, bought.id, closing.id];
    const named = (value: unknown): unknown => JSON.parse(ids.reduce((text, id, n) => text.split(id).join(`<order-${n + 1}>`), JSON.stringify(value)));
    held("coinswitch-orders.json", {
      requests: named(venue.requests),
      orders: named(steps.map(({ step, order }) => ({ step, ...Object.fromEntries(Object.entries(order).filter(([field]) => !TIMES.includes(field))) }))),
    });
  });
});
