// HC-TR-355 (ADR-177): tooling that signs with a real testnet key can only read, and only from the testnet.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DELTA_INDIA_TESTNET_REST, networkWithoutRedirects, readOnlyTestnetFetch } from "./read-only.js";
import type { TradingFetch } from "./trading.js";

function recorder() {
  const sent: { url: string; method: string; headers?: Record<string, string>; signal?: AbortSignal }[] = [];
  const inner: TradingFetch = (url, init) => {
    sent.push({ url, method: init.method, headers: init.headers, signal: init.signal });
    return Promise.resolve({ status: 200, text: () => Promise.resolve("{}") });
  };
  return { sent, fetch: readOnlyTestnetFetch(inner) };
}
const signal = new AbortController().signal;
const headers = { "api-key": "k" };

describe("HC-TR-355 the read-only transport for Delta Exchange India's testnet (ADR-177)", () => {
  it("HC-TR-355 the read-only transport passes a GET to the testnet host unchanged", async () => {
    const r = recorder();
    const url = `${DELTA_INDIA_TESTNET_REST}/v2/orders/history?product_ids=27&page_size=5`;
    const res = await r.fetch(url, { method: "GET", headers, signal });
    expect(res.status).toBe(200);
    expect(r.sent).toEqual([{ url, method: "GET", headers, signal }]);
    expect(DELTA_INDIA_TESTNET_REST).toBe("https://cdn-ind.testnet.deltaex.org");
    // the same host written another way is the same host
    for (const same of ["https://CDN-IND.testnet.deltaex.org/v2/orders/history", "https://cdn-ind.testnet.deltaex.org:443/v2/orders/history"]) await r.fetch(same, { method: "GET", headers, signal });
    expect(r.sent).toHaveLength(3);
  });

  it("HC-TR-355 it refuses POST, PUT and DELETE, and a GET that carries a body, before anything is sent", async () => {
    const r = recorder();
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "get"]) {
      await expect(r.fetch(`${DELTA_INDIA_TESTNET_REST}/v2/orders`, { method, headers, signal })).rejects.toThrow(`read-only: ${method} is refused, only GET is sent`);
    }
    await expect(r.fetch(`${DELTA_INDIA_TESTNET_REST}/v2/orders`, { method: "GET", headers, body: "{}", signal })).rejects.toThrow("read-only: a request with a body is refused");
    expect(r.sent).toEqual([]);
  });

  it("HC-TR-355 it refuses the production host and any other host, also one that only starts with the testnet's name", async () => {
    const r = recorder();
    const others = [
      "https://api.india.delta.exchange/v2/orders/history",
      "https://api.delta.exchange/v2/orders/history",
      "https://cdn-ind.testnet.deltaex.org.example.com/v2/orders/history",
      "https://xcdn-ind.testnet.deltaex.org/v2/orders/history",
      "https://api.cdn-ind.testnet.deltaex.org/v2/orders/history",
      "https://cdn-ind.testnet.deltaex.org./v2/orders/history",
      "https://deltaex.org/v2/orders/history",
      "https://cdn-ind.testnet.deltaex.org@api.india.delta.exchange/v2/orders/history",
      "http://cdn-ind.testnet.deltaex.org/v2/orders/history",
      "https://cdn-ind.testnet.deltaex.org:8443/v2/orders/history",
    ];
    for (const url of others) await expect(r.fetch(url, { method: "GET", headers, signal })).rejects.toThrow(/^read-only: .* is refused, only https:\/\/cdn-ind\.testnet\.deltaex\.org is called$/);
    await expect(r.fetch("/v2/orders/history", { method: "GET", headers, signal })).rejects.toThrow("read-only: the address is not a URL");
    expect(r.sent).toEqual([]);
  });
});

describe("HC-TR-355 the network under the guard does not follow a redirect (ADR-177)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("HC-TR-355 a redirect is an error, never followed: the request goes out with redirect set to error and nothing else changed", async () => {
    const calls: { url: unknown; init: unknown }[] = [];
    vi.stubGlobal("fetch", (url: unknown, init: unknown) => {
      calls.push({ url, init });
      return Promise.resolve({ status: 200, text: () => Promise.resolve("{}") });
    });
    const url = `${DELTA_INDIA_TESTNET_REST}/v2/orders/history`;
    const res = await networkWithoutRedirects(url, { method: "GET", headers, signal });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ url, init: { method: "GET", headers, signal, redirect: "error" } }]);
  });
});
