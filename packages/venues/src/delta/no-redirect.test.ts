// HC-TR-357 (ADR-178): no request of the Delta trading client follows a redirect. A request signed with a trader's key
// goes to the configured address and nowhere else; an order whose answer was a redirect counts as "answer lost".
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeltaTradingClientImpl, networkWithoutRedirects } from "./trading.js";

const CREDS = { apiKey: "key-1", apiSecret: "secret-1" };
const ORDER = { productId: 27, size: 1, side: "buy" as const, clientOrderId: "hc-leg1-1", orderType: "market" as const };
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe("HC-TR-357 the Delta trading client never follows a redirect (ADR-178)", () => {
  it("HC-TR-357 by default every request, signed or not, goes out with redirects refused and nothing else changed", async () => {
    const seen: { url: string; init: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", (url: string, init: Record<string, unknown>) => {
      seen.push({ url, init });
      return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify({ success: true, result: [] })) });
    });
    const c = new DeltaTradingClientImpl({ baseUrl: "https://delta.test", nodeEnv: "development", minIntervalMs: 0, now: () => 1_700_000_000 });
    await c.listOpenOrders(CREDS, [27]);
    await c.placeOrder(CREDS, ORDER);
    await c.getTicker("BTCUSD");
    expect(seen.map((x) => `${String(x.init["method"])} ${x.url} redirect=${String(x.init["redirect"])}`)).toEqual([
      "GET https://delta.test/v2/orders?product_ids=27&states=open,pending redirect=error",
      "POST https://delta.test/v2/orders redirect=error",
      "GET https://delta.test/v2/tickers/BTCUSD redirect=error",
    ]);
    expect(Object.keys(seen[1]!.init).sort()).toEqual(["body", "headers", "method", "redirect", "signal"]);
    expect((seen[1]!.init["headers"] as Record<string, string>)["api-key"]).toBe("key-1");
  });

  it("HC-TR-357 a refused redirect on an order is an answer that was lost, never a refusal: the order is looked up, not sent again", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })));
    const c = new DeltaTradingClientImpl({ baseUrl: "https://delta.test", nodeEnv: "development", minIntervalMs: 0 });
    expect(await c.placeOrder(CREDS, ORDER)).toEqual({ ok: false, code: "unknown", message: "Order may not have reached Delta (the exchange answered with a redirect, which is never followed); reconcile before retrying", retryable: false, unknown: true });
    expect(await c.findOrder(CREDS, { productId: 27, clientOrderId: "hc-leg1-1", since: 1_700_000_000_000 })).toEqual({ status: "unreadable", reason: "the exchange's open orders could not be read" });
    await expect(c.getProduct("BTCUSD")).rejects.toThrow("Delta product lookup failed for BTCUSD: the exchange answered with a redirect, which is never followed");
  });

  it("HC-TR-357 every other failure of the network is passed on as it came", async () => {
    const down = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    const bare = new TypeError("fetch failed");
    const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    const redirectWord = new Error("redirect loop in a proxy"); // not a TypeError with a cause: not Node's refused redirect
    for (const e of [down, bare, aborted, redirectWord]) {
      vi.stubGlobal("fetch", () => Promise.reject(e));
      await expect(networkWithoutRedirects("https://delta.test/v2/orders", { method: "GET", headers: {}, signal })).rejects.toBe(e);
    }
    vi.stubGlobal("fetch", () => Promise.reject(aborted));
    const c = new DeltaTradingClientImpl({ baseUrl: "https://delta.test", nodeEnv: "development", minIntervalMs: 0 });
    expect(await c.placeOrder(CREDS, ORDER)).toMatchObject({ code: "unknown", message: "Order may not have reached Delta (timed out); reconcile before retrying" });
  });
});

describe("HC-TR-357 against a server that answers with a redirect, nothing reaches the second address (ADR-178)", () => {
  let server: Server | null = null;
  afterEach(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    server = null;
  });

  it("HC-TR-357 a signed order answered with 307 is not sent again to the address the answer names, and neither is a read", async () => {
    const hits: string[] = [];
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url} key=${String(req.headers["api-key"] ?? "none")}`);
      if (req.url?.startsWith("/elsewhere")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, result: [] }));
        return;
      }
      res.writeHead(307, { Location: `/elsewhere${req.url}` });
      res.end();
    });
    await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", () => ready()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // the real network: no stand-in fetch is injected, so the client must say it is not under test
    const c = new DeltaTradingClientImpl({ baseUrl: base, nodeEnv: "development", minIntervalMs: 0 });
    expect(await c.placeOrder(CREDS, ORDER)).toEqual({ ok: false, code: "unknown", message: "Order may not have reached Delta (the exchange answered with a redirect, which is never followed); reconcile before retrying", retryable: false, unknown: true });
    expect(await c.listOpenOrders(CREDS, [27])).toEqual([]);
    expect(hits).toEqual(["POST /v2/orders key=key-1", "GET /v2/orders?product_ids=27&states=open,pending key=key-1"]);
    // the same server, redirects followed: this is what the rule prevents (the key travels, the order is sent twice)
    const followed = await globalThis.fetch(`${base}/v2/orders`, { method: "POST", headers: { "api-key": "key-1" }, body: "{}" });
    expect(followed.status).toBe(200);
    expect(hits.slice(2)).toEqual(["POST /v2/orders key=key-1", "POST /elsewhere/v2/orders key=key-1"]);
  });
});
