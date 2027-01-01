// HC-SH-154 (ADR-179): the read-only account port. Only CoinSwitch has a reader; the two venues every user already
// has are as they were: Delta Exchange India trades with trading keys, Deribit takes no key.
import { describe, expect, it } from "vitest";
import { AccountReadError, FakeAccountReader } from "./account.js";
import { VenueCapabilityError, accountReaderOf, orderPortOf } from "./adapter.js";
import { FakeOrderPort } from "./orders.js";
import { COINSWITCH } from "./coinswitch-clients.js";
import { DELTA_INDIA } from "./delta-india-clients.js";
import { DERIBIT } from "./deribit-clients.js";

const CREDS = { apiKey: "key-abcd", apiSecret: "s".repeat(64) };

describe("HC-SH-154 only a venue with an account reader can have its account read (ADR-179)", () => {
  it("HC-SH-154 CoinSwitch gives a reader and still no trading client; Delta Exchange India and Deribit give none", async () => {
    const reader = accountReaderOf(COINSWITCH, { baseUrl: "https://dma.test", fetch: () => Promise.resolve({ status: 401, text: () => Promise.resolve("") }) });
    expect(await reader.verify({ apiKey: "key-abcd", apiSecret: "0".repeat(64) })).toMatchObject({ ok: false, code: "refused" });
    expect(COINSWITCH.trading).toBeUndefined();
    expect(COINSWITCH.capabilities).toMatchObject({ liveTrading: false, readOnlyAccount: true });
    for (const venue of [DELTA_INDIA, DERIBIT]) {
      expect(venue.account).toBeUndefined();
      expect("readOnlyAccount" in venue.capabilities).toBe(false);
      expect(() => accountReaderOf(venue, { baseUrl: "https://dma.test" })).toThrow(VenueCapabilityError);
      expect(() => accountReaderOf(venue, { baseUrl: "https://dma.test" })).toThrow(`Venue ${venue.id} has no account reader`);
    }
  });

  it("HC-SH-154 the stand-in reader answers what the test set and records each call by name and the end of its key", async () => {
    const fake = new FakeAccountReader();
    expect(await fake.verify(CREDS)).toEqual({ ok: true });
    expect(await fake.getBalances(CREDS)).toEqual({ equityUsd: null, availableUsd: null, coins: [] });
    expect(await fake.getPositions(CREDS)).toEqual([]);
    expect(await fake.getActivity(CREDS)).toEqual({ orders: [], fills: [], gaps: [] });
    expect(await fake.exportRaw(CREDS)).toEqual({});
    fake.verifyResult = { ok: false, code: "refused", message: "no" };
    fake.failure = new AccountReadError("unexpected", "an unknown form", ["a", "b"]);
    expect(await fake.verify(CREDS)).toEqual({ ok: false, code: "refused", message: "no" });
    await expect(fake.getBalances(CREDS)).rejects.toMatchObject({ name: "AccountReadError", kind: "unexpected", fields: ["a", "b"] });
    await expect(fake.getPositions(CREDS)).rejects.toBe(fake.failure);
    await expect(fake.getActivity(CREDS)).rejects.toBe(fake.failure);
    await expect(fake.exportRaw(CREDS)).rejects.toBe(fake.failure);
    expect(new AccountReadError("unavailable", "down").fields).toEqual([]);
    expect(fake.calls).toEqual(["verify abcd", "balances abcd", "positions abcd", "activity abcd", "export abcd", "verify abcd", "balances abcd", "positions abcd", "activity abcd", "export abcd"]);
    expect(JSON.stringify(fake.calls)).not.toContain(CREDS.apiSecret);
  });

  it("HC-TR-368 only CoinSwitch has an order port, and it is still no trading client; Delta Exchange India and Deribit have none (ADR-181)", async () => {
    const port = orderPortOf(COINSWITCH, { baseUrl: "https://dma.test", fetch: () => Promise.resolve({ status: 401, text: () => Promise.resolve("") }) });
    expect(await port.place({ apiKey: "key-abcd", apiSecret: "0".repeat(64) }, { symbol: "BTC-26MAR27-90000-C-USDT", side: "buy", qty: "0.01", price: "5", clientOrderId: "vo_1", reduceOnly: false })).toMatchObject({ status: "refused", code: "http_401" });
    expect(COINSWITCH.trading).toBeUndefined();
    expect(COINSWITCH.capabilities).toMatchObject({ liveTrading: false, previewOrders: true });
    for (const venue of [DELTA_INDIA, DERIBIT]) {
      expect(venue.orders).toBeUndefined();
      expect("previewOrders" in venue.capabilities).toBe(false);
      expect(() => orderPortOf(venue, { baseUrl: "https://dma.test" })).toThrow(`Venue ${venue.id} has no order port`);
    }
  });

  it("HC-TR-368 the stand-in order port answers what the test set, one answer a call and the last one again, and records each call without the secret", async () => {
    const fake = new FakeOrderPort();
    const order = { symbol: "BTC-26MAR27-90000-C-USDT", side: "buy" as const, qty: "0.01", price: "5", clientOrderId: "vo_1", reduceOnly: false };
    expect(await fake.place(CREDS, order)).toEqual({ status: "accepted", venueOrderId: "venue-order-1" });
    expect(await fake.find(CREDS, order)).toEqual({ status: "absent" });
    expect(await fake.cancel(CREDS, order)).toEqual({ status: "accepted" });
    fake.placeAnswers = [{ status: "unknown", reason: "no answer" }, { status: "refused", code: "110072", message: "a repeat", repeat: true }];
    expect(await fake.place(CREDS, order)).toEqual({ status: "unknown", reason: "no answer" });
    expect(await fake.place(CREDS, order)).toMatchObject({ status: "refused", repeat: true });
    expect(await fake.place(CREDS, order)).toMatchObject({ status: "refused", repeat: true }); // the last answer again
    expect(fake.placed).toEqual([order, order, order, order]);
    expect(fake.calls).toEqual(["place abcd vo_1", "find abcd vo_1", "cancel abcd vo_1", "place abcd vo_1", "place abcd vo_1", "place abcd vo_1"]);
    expect(JSON.stringify(fake.calls)).not.toContain(CREDS.apiSecret);
  });
});
