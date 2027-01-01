/**
 * The port's contract, checked for every registered venue (ADR-169). A venue added to the registry is held to these
 * rules by being registered: nothing here names a venue, so a third one cannot pass by being left out.
 */
import { VENUES } from "@hapiecoin/schema";
import { describe, expect, it } from "vitest";
import { isOffered, offeredVenues, ownMarket, parseVenueList, shortLabelOf } from "./adapter.js";
import { VENUE_CORES, listVenueCores } from "./core.js";
import { DELTA_INDIA_CORE } from "./delta-india.js";
import { DERIBIT_CORE } from "./deribit.js";
import { VENUE_REGISTRY, listVenues } from "./registry.js";

const DECIMAL = /^\d+(\.\d+)?$/;
const EXPIRY = "2027-03-26";

describe.each(listVenues().map((v) => [v.id, v] as const))("HC-SH-118 [VENUES] %s keeps the port's contract", (_id, venue) => {
  it("is registered under its own schema id, in the registry and in the browser-safe table", () => {
    expect(VENUES as readonly string[]).toContain(venue.id);
    expect(VENUE_REGISTRY[venue.id]).toBe(venue);
    // the API's switch reads the browser-safe core and the proposal's label reads the adapter: they must say the same
    const core = VENUE_CORES[venue.id];
    expect({ id: core.id, label: core.label, shortLabel: core.shortLabel, preview: core.preview }).toEqual({ id: venue.id, label: venue.label, shortLabel: venue.shortLabel, preview: venue.preview });
    expect(venue.label.length).toBeGreaterThan(0);
    expect(shortLabelOf(venue).length).toBeGreaterThan(0);
  });

  it("lists a market for every underlying it names and for no other", () => {
    expect(venue.underlyings.length).toBeGreaterThan(0);
    expect(Object.keys(venue.markets).sort()).toEqual([...venue.underlyings].sort());
    for (const u of venue.underlyings) {
      const m = ownMarket(venue.markets, u);
      expect(m?.underlying, u).toBe(u);
      for (const size of [m?.multiplier, m?.lotSize, m?.tickSize]) {
        expect(size, u).toMatch(DECIMAL);
        expect(Number(size), u).toBeGreaterThan(0);
      }
      expect(m?.quoteCcy.length, u).toBeGreaterThan(0);
      expect(m?.settleCcy.length, u).toBeGreaterThan(0);
    }
  });

  it("settles every market at the hour its calendar gives", () => {
    for (const u of venue.underlyings) {
      const hour = venue.calendar.settlementHourUtc(u);
      expect(Number.isInteger(hour) && hour >= 0 && hour <= 23, u).toBe(true);
      expect(ownMarket(venue.markets, u)?.settlementHourUtc, u).toBe(hour);
    }
  });

  it("reads back the option symbol it writes, and settles it on its expiry date at the market's hour", () => {
    for (const u of venue.underlyings) {
      for (const kind of ["call", "put"] as const) {
        const symbol = venue.symbols.formatOption(kind, u, "80000", EXPIRY);
        expect(venue.symbols.isOption(symbol), symbol).toBe(true);
        const parsed = venue.symbols.parseOption(symbol);
        expect({ kind: parsed.kind, underlying: parsed.underlying, strike: Number(parsed.strike), expiryDate: parsed.expiryDate }, symbol).toEqual({ kind, underlying: u, strike: 80000, expiryDate: EXPIRY });
        const settles = new Date(venue.calendar.expirySettlementIso(parsed.expiryCode, u));
        expect(settles.toISOString().slice(0, 10), symbol).toBe(EXPIRY);
        expect(settles.getUTCHours(), symbol).toBe(venue.calendar.settlementHourUtc(u));
      }
    }
  });

  it("reads back the perpetual it names, and does not take it for an option", () => {
    for (const u of venue.underlyings) {
      const perpetual = venue.symbols.perpetual(u);
      expect(ownMarket(venue.markets, u)?.perpetualSymbol, u).toBe(perpetual);
      expect(venue.symbols.parsePerpetual(perpetual), perpetual).toBe(u);
      expect(venue.symbols.isOption(perpetual), perpetual).toBe(false);
    }
  });

  it("says it trades live exactly when it carries a trading client, and has fee defaults as decimals", () => {
    expect(venue.capabilities.liveTrading).toBe(venue.trading !== undefined);
    for (const pct of [venue.fees.feePct, venue.fees.gstPct, venue.fees.feeCapPct]) expect(pct).toMatch(DECIMAL);
  });

  it("HC-SH-154 says its account is read without trading exactly when it carries an account reader, and such a venue has no trading client (ADR-179)", () => {
    expect(venue.capabilities.readOnlyAccount === true).toBe(venue.account !== undefined);
    if (venue.account !== undefined) expect(venue.trading).toBeUndefined();
    // the browser reads the core and the API the adapter: they must say the same
    expect(VENUE_CORES[venue.id].capabilities.readOnlyAccount).toBe(venue.capabilities.readOnlyAccount);
  });

  it("HC-TR-368 says single orders can be sent exactly when it carries an order port; such a venue reads its account too and is still not live trading unless it says so itself (ADR-181)", () => {
    expect(venue.capabilities.previewOrders === true).toBe(venue.orders !== undefined);
    // an order is only ever believed when it has been read back, and a sell needs the position read: no order port without an account reader
    if (venue.orders !== undefined) expect(venue.account).toBeDefined();
    expect(VENUE_CORES[venue.id].capabilities.previewOrders).toBe(venue.capabilities.previewOrders);
  });
});

describe("HC-SH-149 [VENUES] a preview venue is offered only where it is named (ADR-169)", () => {
  const preview = { ...DERIBIT_CORE, preview: true };

  it("Delta India and Deribit, the venues every user has, are not previews: both are offered with nothing named", () => {
    for (const core of [DELTA_INDIA_CORE, DERIBIT_CORE]) expect(core.preview, core.id).toBeUndefined();
    expect(offeredVenues([DELTA_INDIA_CORE, DERIBIT_CORE], [])).toEqual([DELTA_INDIA_CORE, DERIBIT_CORE]);
    expect(listVenueCores().slice(0, 2)).toEqual([DELTA_INDIA_CORE, DERIBIT_CORE]);
  });

  it("a preview venue is left out until its id is named, and keeps its place in the order", () => {
    expect(isOffered(preview, [])).toBe(false);
    expect(isOffered(preview, ["delta_india"])).toBe(false);
    expect(isOffered(preview, ["delta_india", "deribit"])).toBe(true);
    expect(isOffered({ ...DERIBIT_CORE, preview: false }, [])).toBe(true);
    expect(offeredVenues([DELTA_INDIA_CORE, preview], []).map((v) => v.id)).toEqual(["delta_india"]);
    expect(offeredVenues([DELTA_INDIA_CORE, preview], ["deribit"]).map((v) => v.id)).toEqual(["delta_india", "deribit"]);
  });

  it("reads a comma-separated list of ids: trimmed, empties dropped, nothing for an unset value", () => {
    expect(parseVenueList(undefined)).toEqual([]);
    expect(parseVenueList("")).toEqual([]);
    expect(parseVenueList(" deribit , ,delta_india,")).toEqual(["deribit", "delta_india"]);
  });

  it("names a venue by its short label where it has one, by its label where it has none", () => {
    expect(shortLabelOf(DELTA_INDIA_CORE)).toBe("Delta India");
    expect(shortLabelOf(DERIBIT_CORE)).toBe("Deribit");
    expect(shortLabelOf({ label: "Somewhere" })).toBe("Somewhere");
  });
});
