// HC-TR-355 (ADR-177): the read-only check of the testnet's order history, run against a stand-in exchange with no
// network. What is held here is what the tool promises: GET requests to the testnet only, and no key, secret or
// signature in its report or on the terminal, also when the key is malformed or the network layer quotes it.
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../../scripts/delta-history-check.js";
import type * as ReadOnly from "./read-only.js";
import type { TradingFetch } from "./trading.js";

// the guard is the real one; each request that passes through it is counted, so a request that went round it shows
const guarded = vi.hoisted(() => ({ passed: 0 }));
vi.mock("./read-only.js", async (original) => {
  const real = await original<typeof ReadOnly>();
  return {
    ...real,
    readOnlyTestnetFetch: (inner: TradingFetch): TradingFetch => {
      const fetch = real.readOnlyTestnetFetch(inner);
      return (url, init) => {
        guarded.passed += 1;
        return fetch(url, init);
      };
    },
  };
});

const KEY = "testKey0123456789abcdef";
const SECRET = "testSecret0123456789abcdef";
const TESTNET = "https://cdn-ind.testnet.deltaex.org";

interface StubOrder {
  id: number;
  client_order_id: string | null;
  product_id: number;
  side: "buy" | "sell";
  size: number;
  unfilled_size: number;
  state: "closed" | "cancelled";
  average_fill_price: string | null;
  limit_price: string | null;
  order_type: string;
  created_at: string;
  updated_at: string;
  cancellation_reason: string | null;
}
const order = (id: number, clientOrderId: string | null, productId: number, createdAt: string, over: Partial<StubOrder> = {}): StubOrder => ({ id, client_order_id: clientOrderId, product_id: productId, side: "buy", size: 2, unfilled_size: 0, state: "closed", average_fill_price: "1201", limit_price: null, order_type: "market_order", created_at: createdAt, updated_at: createdAt, cancellation_reason: null, ...over });
/** An account HapieCoin has traded on: a hand-placed order, a limit that rested five seconds, a cancelled limit, and a market order (the newest). */
const TRADED: StubOrder[] = [
  order(11, null, 7, "2026-09-20T10:00:00.000000Z"),
  order(12, "hc-leg_AAAAAAAAAAAA-1", 9, "2026-09-21T10:00:00.000000Z", { order_type: "limit_order", limit_price: "1200", updated_at: "2026-09-21T10:00:05.000000Z" }),
  order(13, "hc-leg_CCCCCCCCCCCC-1", 9, "2026-09-22T10:00:00.000000Z", { state: "cancelled", unfilled_size: 2, average_fill_price: null, order_type: "limit_order", limit_price: "900", cancellation_reason: "cancelled_by_user" }),
  order(14, "hc-leg_BBBBBBBBBBBB-x2", 9, "2026-09-27T11:47:44.794993Z"),
];

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
}
/** A stand-in for the testnet: the routes the check reads, answered in Delta's envelope. `refuse` answers every call with that error. */
function stubExchange(orders: StubOrder[], refuse?: { status: number; code: string; context?: unknown }) {
  const sent: Sent[] = [];
  const inner: TradingFetch = (url, init) => {
    sent.push({ method: init.method, url, headers: init.headers });
    const reply = (status: number, body: unknown) => Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) });
    if (refuse) return reply(refuse.status, { success: false, error: { code: refuse.code, context: refuse.context } });
    const at = new URL(url);
    const path = at.pathname;
    if (path === "/v2/orders/history") {
      const products = at.searchParams.get("product_ids");
      const start = Number(at.searchParams.get("start_time") ?? "0");
      const size = Number(at.searchParams.get("page_size") ?? "50");
      const from = Number((at.searchParams.get("after") ?? "c0").slice(1));
      const all = orders.filter((o) => (products === null || products.split(",").map(Number).includes(o.product_id)) && Date.parse(o.created_at) * 1000 >= start).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      return reply(200, { success: true, result: all.slice(from, from + size), meta: { after: from + size < all.length ? `c${from + size}` : null, before: null, limit: size } });
    }
    if (path === "/v2/orders" || path === "/v2/fills" || path === "/v2/positions/margined") return reply(200, { success: true, result: [], meta: { after: null, before: null, limit: 100 } });
    if (path.startsWith("/v2/orders/client_order_id/")) return reply(400, { success: false, error: { code: "order_not_found" } });
    const one = orders.find((o) => String(o.id) === path.slice("/v2/orders/".length));
    return one ? reply(200, { success: true, result: one }) : reply(404, { success: false, error: { code: "order_not_found" } });
  };
  return { sent, inner };
}

const reports: string[] = [];
afterEach(() => {
  for (const file of reports.splice(0)) rmSync(file, { force: true });
  guarded.passed = 0;
});
async function run(inner: TradingFetch, key = KEY, secret = SECRET) {
  const report = join(tmpdir(), `hapiecoin-history-check-test-${process.pid}-${reports.length}-${Date.now()}.json`);
  reports.push(report);
  const lines: string[] = [];
  const code = await runCheck({ apiKey: key, apiSecret: secret, inner, report, pauseMs: 0, log: (line) => lines.push(line) });
  const text = readFileSync(report, "utf8");
  return { code, lines, text, verdicts: (JSON.parse(text) as { verdicts: Record<string, unknown> }).verdicts };
}
/** Nothing that could identify or reproduce the key: its value, the secret's, or a header's name. */
const holdsNoSecret = (text: string): boolean => !text.includes(KEY) && !text.includes(SECRET) && !/api-key|signature/i.test(text);

describe("HC-TR-355 the read-only check of the testnet's order history (ADR-177)", () => {
  it("HC-TR-355 the check sends only GET requests to the testnet, finds the order HapieCoin placed, and its report and terminal lines hold no key, secret or signature", async () => {
    const venue = stubExchange(TRADED);
    const r = await run(venue.inner);
    expect(r.code).toBe(0);
    expect(venue.sent.length).toBeGreaterThan(10);
    expect([...new Set(venue.sent.map((s) => s.method))]).toEqual(["GET"]);
    expect([...new Set(venue.sent.map((s) => new URL(s.url).origin))]).toEqual([TESTNET]);
    // none went round the guard: the script's own reads and the real client's alike
    expect(guarded.passed).toBe(venue.sent.length);
    // every request was signed with the key given, and only the request carries it
    expect(venue.sent.every((s) => s.headers["api-key"] === KEY && /^[0-9a-f]{64}$/.test(s.headers["signature"] ?? ""))).toBe(true);
    expect(holdsNoSecret(r.text)).toBe(true);
    expect(holdsNoSecret(r.lines.join("\n"))).toBe(true);
    expect(r.verdicts).toMatchObject({
      served: true,
      rowsRead: 4,
      rowsWithClientOrderId: 3,
      hapiecoinOrders: 3,
      knownOrder: { id: 14, clientOrderId: "hc-leg_BBBBBBBBBBBB-x2", placedByHapieCoin: true, productId: 9, state: "closed" },
      syncRequestListsTheOrder: true,
      startAfterTheOrderHidesIt: true,
      startBetweenCreationAndLastUpdate: "hides the order: the start is held against the creation",
      cursorMovesOn: true,
      readByOrderId: "state closed",
      readByClientOrderId: "refused: order_not_found",
      findOrderForTheKnownOrder: { status: "found", sameOrder: true, state: "closed", averageFillPrice: "1201" },
      findOrderForAMadeUpId: { status: "absent" },
      statesSeen: { closed: 3, cancelled: 1 },
      cancellationReasons: { cancelled_by_user: 1 },
      closedWithUnfilledSize: 0,
      closedWithoutFillPrice: 0,
      rowOrder: ["newest first"],
      unreadableRows: 0,
    });
    expect(r.verdicts["fullPagesWithACursor"]).toEqual(["one row a page: 1 rows", "the page the cursor names: 1 rows"]);
    expect(r.lines.at(-1)).toMatch(/^\nReport written to /);
  });

  it("HC-TR-355 a key or a secret with a line break, a space or a control character is refused before anything is sent, and is not shown", async () => {
    const venue = stubExchange(TRADED);
    for (const [key, secret] of [[`${KEY}\n${SECRET}`, SECRET], [KEY, `${SECRET} `], [`${KEY}\u0000`, SECRET], ["", SECRET], [KEY, ""]] as const) {
      const failure = await runCheck({ apiKey: key, apiSecret: secret, inner: venue.inner, report: join(tmpdir(), "hapiecoin-history-check-never-written.json"), pauseMs: 0, log: () => undefined }).then(
        () => null,
        (e: unknown) => (e as Error).message,
      );
      expect(failure).toBe("the key or the secret is empty or holds a space, a line break or a control character: nothing was sent");
    }
    expect(venue.sent).toEqual([]);
  });

  it("HC-TR-355 an error of the network layer that quotes a header is not passed on: the report and the terminal say only that the request could not be sent", async () => {
    const quoting: TradingFetch = () => Promise.reject(new TypeError(`Headers.append: "${KEY}" is an invalid header value.`));
    const r = await run(quoting);
    expect(r.code).toBe(1);
    expect(r.verdicts).toEqual({ served: false });
    expect(holdsNoSecret(r.text)).toBe(true);
    expect(holdsNoSecret(r.lines.join("\n"))).toBe(true);
    expect(r.lines[0]).toBe("The order-history call did not answer: the request could not be sent");
    // a request that never ends is reported as timed out, and one the guard refuses keeps the guard's own words
    const aborted: TradingFetch = () => Promise.reject(Object.assign(new Error(`aborted with ${SECRET}`), { name: "AbortError" }));
    expect((await run(aborted)).lines[0]).toBe("The order-history call did not answer: timed out");
  });

  it("HC-TR-355 a key the exchange refuses for the machine's IP: the IP is named on the terminal and is not in the report", async () => {
    const venue = stubExchange(TRADED, { status: 401, code: "ip_not_whitelisted_for_api_key", context: { client_ip: "203.0.113.9", other: "kept out" } });
    const r = await run(venue.inner);
    expect(r.code).toBe(1);
    expect(venue.sent).toHaveLength(1);
    expect(r.lines.join("\n")).toContain("Add the IP on the testnet's API key page: 203.0.113.9 (shown here only, it is not in the report)");
    expect(r.lines.join("\n")).not.toContain("kept out");
    expect(r.text).not.toContain("203.0.113.9");
    const unknown = await run(stubExchange(TRADED, { status: 401, code: "invalid_api_key" }).inner);
    expect(unknown.lines.join("\n")).toContain("A production key does not work on the testnet.");
  });

  it("HC-TR-355 an account that has never traded: every read is tried, still GET only, and the tool says the key is on the wrong account", async () => {
    const venue = stubExchange([]);
    const r = await run(venue.inner);
    expect(r.code).toBe(2);
    expect(venue.sent.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual(["GET /v2/orders/history", "GET /v2/orders/history", "GET /v2/orders/history", "GET /v2/fills", "GET /v2/fills", "GET /v2/positions/margined"]);
    expect(guarded.passed).toBe(venue.sent.length);
    expect(r.verdicts).toMatchObject({ served: true, rowsRead: 0, knownOrder: null, fillsRead: 0, openPositions: 0 });
    expect(r.lines.join("\n")).toContain("The account behind this key shows no closed order at all.");
    expect(holdsNoSecret(r.text)).toBe(true);
  });
});
