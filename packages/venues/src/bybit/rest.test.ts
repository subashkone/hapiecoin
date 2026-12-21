import { describe, expect, it } from "vitest";
import { VenueApiError, VenueHttpError, VenueSchemaError } from "../errors.js";
import type { FetchLike } from "../http.js";
import { loadBybitDeliveryPriceFixture, loadBybitInstrumentsFixture, loadBybitLinearInstrumentsFixture, loadBybitLinearTickersFixture, loadBybitTickersFixture } from "../test-support/fixtures.js";
import { bybitPerpetualId } from "./normalize.js";
import { BybitRestClient } from "./rest.js";

const NOW = 1_797_825_900_000;
const instruments = loadBybitInstrumentsFixture("btc") as { result: { list: { symbol: string; symbolId: number; status: string }[] } };
const linearInstruments = loadBybitLinearInstrumentsFixture();
const linearTickers = loadBybitLinearTickersFixture();

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
}

function fakeFetch(handler: (url: URL, call: number) => Reply) {
  const calls: URL[] = [];
  const impl: FetchLike = (input) => {
    const url = new URL(input);
    calls.push(url);
    const reply = handler(url, calls.length);
    return Promise.resolve({ status: reply.status ?? 200, headers: { get: () => null }, text: () => Promise.resolve(reply.text ?? JSON.stringify(reply.body)) });
  };
  return { impl, calls };
}

/** Bybit's public REST answered from the recordings; an unknown symbol or coin gets the venue's own error envelope. */
function fromFixtures(url: URL): Reply {
  const q = url.searchParams;
  const error = { retCode: 10001, retMsg: "params error: symbol invalid", result: { list: [] }, time: NOW };
  if (url.pathname === "/v5/market/instruments-info") {
    if (q.get("category") === "option") return { body: q.get("baseCoin") === "BTC" ? instruments : error };
    return { body: linearInstruments[q.get("symbol") ?? ""] ?? error };
  }
  if (url.pathname === "/v5/market/tickers") {
    if (q.get("category") === "option") return { body: q.get("baseCoin") === "BTC" ? loadBybitTickersFixture("btc") : error };
    return { body: linearTickers[q.get("symbol") ?? ""] ?? error };
  }
  return { status: 404, text: "not found" };
}

function client(handler: (url: URL, call: number) => Reply = fromFixtures) {
  const fetch = fakeFetch(handler);
  return { rest: new BybitRestClient({ baseUrl: "https://api.bybit.example/", fetch: fetch.impl, now: () => NOW, maxAttempts: 1 }), calls: fetch.calls };
}

describe("HC-SH-150 [VENUES] Bybit public REST", () => {
  it("lists the trading options of a coin with one request and leaves the PreLaunch rows out", async () => {
    const { rest, calls } = client();
    const list = await rest.getInstruments("btc");
    expect(list).toHaveLength(114);
    expect(instruments.result.list).toHaveLength(116);
    expect(list.every((i) => i.state === "live" && i.venue === "coinswitch")).toBe(true);
    expect(list.find((i) => i.symbol === "BTC-8JAN27-46000-C-USDT")?.id).toBe(477182);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.pathname).toBe("/v5/market/instruments-info");
    expect(Object.fromEntries(calls[0]?.searchParams ?? [])).toEqual({ category: "option", baseCoin: "BTC", limit: "1000" });
  });

  it("follows the cursor while the venue returns one, and stops after ten pages", async () => {
    const rows = instruments.result.list;
    const paged = client((url) => {
      const cursor = url.searchParams.get("cursor");
      return { body: { retCode: 0, result: { list: cursor === null ? rows.slice(0, 60) : rows.slice(60), nextPageCursor: cursor === null ? "page-2" : "" } } };
    });
    expect(await paged.rest.getInstruments("BTC")).toHaveLength(114);
    expect(paged.calls.map((u) => u.searchParams.get("cursor"))).toEqual([null, "page-2"]);

    const endless = client(() => ({ body: { retCode: 0, result: { list: rows.slice(0, 1), nextPageCursor: "again" } } }));
    expect(await endless.rest.getInstruments("BTC")).toHaveLength(10);
    expect(endless.calls).toHaveLength(10);

    const bare = client(() => ({ body: { retCode: 0, result: { list: rows.slice(0, 2) } } })); // no cursor field at all
    expect(await bare.rest.getInstruments("BTC")).toHaveLength(2);
  });

  it("skips a row it cannot read and a name that is no option of this form; a list where no row can be read is an error", async () => {
    const rows = instruments.result.list;
    const good = rows.filter((r) => r.status === "Trading").slice(0, 3);
    const mixed = client(() => ({ body: { retCode: 0, result: { list: [good[0], { symbol: "BTC-8JAN27-46000-C-USDT" }, { ...good[1], symbol: "BTC-8JAN27-46000-C" }, good[2], "noise"] } } }));
    expect((await mixed.rest.getInstruments("BTC")).map((i) => i.symbol)).toEqual([good[0]?.symbol, good[2]?.symbol]);

    const noneReadable = client(() => ({ body: { retCode: 0, result: { list: [{ symbol: "BTC-8JAN27-46000-C-USDT" }, {}] } } }));
    const shape = await noneReadable.rest.getInstruments("btc").catch((e: unknown) => e);
    expect(shape).toBeInstanceOf(VenueSchemaError);
    expect((shape as VenueSchemaError).message).toContain("symbolId");
    const otherNames = client(() => ({ body: { retCode: 0, result: { list: [{ ...good[0], symbol: "BTC-8JAN27-46000-C" }] } } }));
    const names = await otherNames.rest.getInstruments("BTC").catch((e: unknown) => e);
    expect(names).toBeInstanceOf(VenueSchemaError);
    expect((names as VenueSchemaError).message).toContain("BASE-DMMMYY-STRIKE-C|P-USDT");
    const empty = client(() => ({ body: { retCode: 0, result: { list: [] } } }));
    expect(await empty.rest.getInstruments("BTC")).toEqual([]); // a coin with nothing listed is not an error
  });

  it("turns every ticker of a known instrument into a quote stamped with the reply's time, and skips the rest", async () => {
    const { rest } = client();
    const ids = new Map((await rest.getInstruments("BTC")).map((i) => [i.symbol, i.id]));
    const quotes = await rest.getTickers("btc", ids);
    expect(quotes).toHaveLength(114); // the two PreLaunch tickers have no instrument
    const q = quotes.find((x) => x.symbol === "BTC-8JAN27-46000-C-USDT");
    expect(q).toMatchObject({ instrumentId: 477182, mark: "2558.6557822", spot: "45560.30971288", venueTs: 1797825877243, receivedAt: NOW });
    expect(await rest.getTickers("BTC", new Map())).toEqual([]);
    const noMark = client(() => ({ body: { retCode: 0, result: { list: [{ symbol: "BTC-8JAN27-46000-C-USDT", markPrice: "" }] }, time: NOW } }));
    expect(await noMark.rest.getTickers("BTC", ids)).toEqual([]); // a mark that is no figure is no quote
  });

  it("finds the perpetual of a coin and reads its ticker; a coin without one gives null", async () => {
    const { rest, calls } = client();
    const perpetual = await rest.getPerpetual("xaut");
    expect(perpetual).toMatchObject({ symbol: "XAUTUSDT", kind: "perpetual", underlying: "XAUT", id: bybitPerpetualId("XAUTUSDT") });
    expect(calls.at(-1)?.searchParams.get("symbol")).toBe("XAUTUSDT");
    if (!perpetual) throw new Error("no perpetual");
    expect(await rest.getPerpetualTicker(perpetual)).toMatchObject({ symbol: "XAUTUSDT", instrumentId: perpetual.id, spot: "3641.67", venueTs: 1797825879903 });

    const none = client((url) => (url.pathname.endsWith("instruments-info") ? { body: { retCode: 0, result: { list: [] } } } : { body: { retCode: 0, result: { list: [] }, time: NOW } }));
    expect(await none.rest.getPerpetual("BTC")).toBeNull();
    expect(await none.rest.getPerpetualTicker(perpetual)).toBeNull();
    const closed = client(() => ({ body: { retCode: 0, result: { list: [{ symbol: "BTCUSDT", contractType: "LinearPerpetual", status: "Closed", baseCoin: "BTC", quoteCoin: "USDT", settleCoin: "USDT", priceFilter: { tickSize: "0.1" } }] } } }));
    expect(await closed.rest.getPerpetual("BTC")).toBeNull();
  });

  it("reports the venue's refusal, a reply of another shape and a failed request as errors that name the source", async () => {
    const { rest } = client();
    const refusal = await rest.getInstruments("NOPE").catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(VenueApiError);
    expect((refusal as VenueApiError).message).toContain("10001");
    expect((refusal as VenueApiError).message).toContain("bybit");

    const silent = client(() => ({ body: { retCode: 10016 } })); // a refusal without a reason
    await expect(silent.rest.getTickers("BTC", new Map())).rejects.toBeInstanceOf(VenueApiError);
    const noCode = client(() => ({ body: { result: { list: [] } } }));
    await expect(noCode.rest.getInstruments("BTC")).rejects.toBeInstanceOf(VenueSchemaError);
    const wrongShape = client(() => ({ body: { retCode: 0, result: { list: [{ symbol: "BTC-8JAN27-46000-C-USDT" }] } } }));
    await expect(wrongShape.rest.getInstruments("BTC")).rejects.toBeInstanceOf(VenueSchemaError);
    const noTime = client(() => ({ body: { retCode: 0, result: { list: [] } } })); // a ticker reply without its time is not the shape we read
    await expect(noTime.rest.getTickers("BTC", new Map())).rejects.toBeInstanceOf(VenueSchemaError);
    const notJson = client(() => ({ text: "<html>gateway</html>" }));
    await expect(notJson.rest.getInstruments("BTC")).rejects.toBeInstanceOf(VenueSchemaError);
    const down = client(() => ({ status: 503, text: "unavailable" }));
    await expect(down.rest.getInstruments("BTC")).rejects.toBeInstanceOf(VenueHttpError);
  });

  it("HC-TR-343 [VENUES] the recorded reply of 21 Dec 2026: one delivery price per coin for the expiry of the day, every row of it the same", async () => {
    const recorded = loadBybitDeliveryPriceFixture();
    const served = client((url) => ({ body: recorded[(url.searchParams.get("baseCoin") ?? "") as "BTC" | "ETH" | "XAUT"] }));
    expect(await served.rest.getDeliveryPrice("BTC", "2026-12-21")).toBe("46006.18354271");
    expect(await served.rest.getDeliveryPrice("eth", "2026-12-21")).toBe("1522.59780978");
    expect(await served.rest.getDeliveryPrice("XAUT", "2026-12-21")).toBe("3637.07274028");
    expect(await served.rest.getDeliveryPrice("BTC", "2026-12-22")).toBeNull(); // only the expiry that is settling is listed
    expect(served.calls.every((u) => u.searchParams.get("settleCoin") === "USDT")).toBe(true);
    // what the read relies on, held by the recording: every row is an option of this form, of the asked coin, settling
    // at 08:00 UTC that day, and all rows of one expiry carry one price
    for (const coin of ["BTC", "ETH", "XAUT"] as const) {
      const rows = recorded[coin].result.list;
      expect(rows.length, coin).toBeGreaterThan(50);
      expect(new Set(rows.map((r) => r.deliveryPrice)).size, coin).toBe(1);
      expect(new Set(rows.map((r) => r.deliveryTime)), coin).toEqual(new Set([String(Date.UTC(2026, 11, 21, 8))]));
      expect(rows.every((r) => r.symbol.startsWith(`${coin}-21DEC26-`) && r.symbol.endsWith("-USDT")), coin).toBe(true);
    }
    // the request without the settle coin listed the same rows that day; the read names it all the same
    expect(recorded.BTC_without_settleCoin.result.list).toEqual(recorded.BTC.result.list);
  });

  it("HC-TR-343 [VENUES] the delivery price of an expiry is read from the public endpoint; none listed gives null", async () => {
    const row = (symbol: string, deliveryPrice: string) => ({ symbol, deliveryPrice, deliveryTime: "1797840000000" });
    const listed = client(() => ({ body: { retCode: 0, result: { category: "option", list: [row("BTC-21DEC26-44000-P-USDT", "45512.34000000"), row("BTC-21DEC26-45000-C-USDT", "45512.34000000")], nextPageCursor: "" } } }));
    expect(await listed.rest.getDeliveryPrice("btc", "2026-12-21")).toBe("45512.34");
    expect(listed.calls[0]?.pathname).toBe("/v5/market/delivery-price");
    expect(Object.fromEntries(listed.calls[0]?.searchParams ?? [])).toEqual({ category: "option", baseCoin: "BTC", settleCoin: "USDT", limit: "200" }); // the endpoint lists USDC options unless told otherwise
    expect(await listed.rest.getDeliveryPrice("BTC", "2026-12-22")).toBeNull(); // another day: nothing of it is listed

    const none = client(() => ({ body: { retCode: 0, result: { category: "option", list: [], nextPageCursor: "" } } })); // outside 08:00 to 12:00 UTC
    expect(await none.rest.getDeliveryPrice("BTC", "2026-12-21")).toBeNull();

    // rows that cannot be read, a name of another form, and a price that is no figure or not above zero are passed over
    const noisy = client(() => ({ body: { retCode: 0, result: { list: ["noise", { symbol: "BTC-21DEC26-44000-P-USDT" }, row("BTC-21DEC26-44000-P", "45000"), row("BTC-21DEC26-44000-P-USDT", "0"), row("BTC-21DEC26-44000-P-USDT", "n/a"), row("BTC-21DEC26-46000-C-USDT", "45512.5")] } } }));
    expect(await noisy.rest.getDeliveryPrice("BTC", "2026-12-21")).toBe("45512.5");
    const unusable = client(() => ({ body: { retCode: 0, result: { list: [row("BTC-21DEC26-44000-P-USDT", "0")] } } }));
    expect(await unusable.rest.getDeliveryPrice("BTC", "2026-12-21")).toBeNull();
    // a row of another coin never answers for this one, whatever the endpoint lists
    const otherCoin = client(() => ({ body: { retCode: 0, result: { list: [row("ETH-21DEC26-1500-C-USDT", "1502.5"), row("BTC-21DEC26-45000-C-USDT", "45512.34")] } } }));
    expect(await otherCoin.rest.getDeliveryPrice("ETH", "2026-12-21")).toBe("1502.5");
    expect(await otherCoin.rest.getDeliveryPrice("BTC", "2026-12-21")).toBe("45512.34");
    expect(await otherCoin.rest.getDeliveryPrice("XAUT", "2026-12-21")).toBeNull();
    // the time of a row is not read, so its type cannot fail the read
    const numericTime = client(() => ({ body: { retCode: 0, result: { list: [{ symbol: "BTC-21DEC26-45000-C-USDT", deliveryPrice: "45512.34", deliveryTime: 1797840000000 }] } } }));
    expect(await numericTime.rest.getDeliveryPrice("BTC", "2026-12-21")).toBe("45512.34");
    // a list in which no row can be read is a changed API: an error, never "not published yet"
    const changed = client(() => ({ body: { retCode: 0, result: { list: [{ symbol: "BTC-21DEC26-45000-C-USDT", price: "45512.34" }, {}] } } }));
    const shape = await changed.rest.getDeliveryPrice("btc", "2026-12-21").catch((e: unknown) => e);
    expect(shape).toBeInstanceOf(VenueSchemaError);
    expect((shape as VenueSchemaError).message).toContain("deliveryPrice");
    const otherNames = client(() => ({ body: { retCode: 0, result: { list: [row("BTC-21DEC26-45000-C", "45512.34")] } } })); // USDC-settled names: not this venue's options
    const names = await otherNames.rest.getDeliveryPrice("BTC", "2026-12-21").catch((e: unknown) => e);
    expect(names).toBeInstanceOf(VenueSchemaError);
    expect((names as VenueSchemaError).message).toContain("BASE-DMMMYY-STRIKE-C|P-USDT");

    // the expiry may sit on a later page; the cursor is followed, and at most ten pages are read
    const paged = client((url) => {
      const cursor = url.searchParams.get("cursor");
      return { body: { retCode: 0, result: { list: cursor === null ? [row("BTC-22DEC26-44000-P-USDT", "45000")] : [row("BTC-21DEC26-44000-P-USDT", "45512.34")], nextPageCursor: cursor === null ? "next" : "" } } };
    });
    expect(await paged.rest.getDeliveryPrice("BTC", "2026-12-21")).toBe("45512.34");
    expect(paged.calls.map((u) => u.searchParams.get("cursor"))).toEqual([null, "next"]);
    const endless = client(() => ({ body: { retCode: 0, result: { list: [], nextPageCursor: "again" } } }));
    expect(await endless.rest.getDeliveryPrice("BTC", "2026-12-21")).toBeNull();
    expect(endless.calls).toHaveLength(10);

    const refused = client(() => ({ body: { retCode: 10001, retMsg: "params error" } }));
    await expect(refused.rest.getDeliveryPrice("BTC", "2026-12-21")).rejects.toBeInstanceOf(VenueApiError);
  });

  it("stamps a quote with the real clock when none is injected", async () => {
    const fetch = fakeFetch(fromFixtures);
    const rest = new BybitRestClient({ baseUrl: "https://api.bybit.example", fetch: fetch.impl });
    const before = Date.now();
    const [quote] = await rest.getTickers("BTC", new Map([["BTC-8JAN27-46000-C-USDT", 477182]]));
    expect(quote?.receivedAt).toBeGreaterThanOrEqual(before);
  });
});
