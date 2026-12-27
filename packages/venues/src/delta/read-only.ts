/**
 * A transport that can only READ from Delta Exchange India's TESTNET (ADR-177, HC-TR-355). Development tooling that
 * signs a request with a real testnet key goes through it, so that a mistake in such a tool can neither place, change
 * or cancel an order nor reach the production exchange: every method but GET and every host but the testnet's is
 * refused before anything is sent. The host is fixed here on purpose; it is not a parameter.
 *
 * The guard sees the address a request is SENT to. What carries the request must not then follow a redirect to
 * another host, or the signed headers would go with it: `networkWithoutRedirects` is the network for use under the
 * guard, and it treats a redirect as an error.
 */
import type { TradingFetch } from "./trading.js";

/** The REST host of Delta Exchange India's testnet (docs.delta.exchange, read 26 Dec 2026). */
export const DELTA_INDIA_TESTNET_REST = "https://cdn-ind.testnet.deltaex.org";

/** The network, for use under the guard: a redirect is an error and is never followed. */
export const networkWithoutRedirects: TradingFetch = (url, init) => globalThis.fetch(url, { ...init, redirect: "error" });

export function readOnlyTestnetFetch(inner: TradingFetch): TradingFetch {
  const allowed = new URL(DELTA_INDIA_TESTNET_REST).origin;
  return (url, init) => {
    if (init.method !== "GET") return Promise.reject(new Error(`read-only: ${init.method} is refused, only GET is sent`));
    if (init.body !== undefined) return Promise.reject(new Error("read-only: a request with a body is refused"));
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return Promise.reject(new Error("read-only: the address is not a URL"));
    }
    if (origin !== allowed) return Promise.reject(new Error(`read-only: ${origin} is refused, only ${allowed} is called`));
    return inner(url, init);
  };
}
