// HC-SH-149 (ADR-169): a venue still being built is offered only where this build names it. No venue is a preview
// today, so Deribit stands in for one here: the registry's list is replaced by one that marks it, and every path a
// user reaches a venue by (the header chip, a remembered workspace, a shared link, a request from another screen) is
// walked with the build's list empty and then naming it.
import type * as VenuesCore from "@hapiecoin/venues/core";
import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/helpers";
import { VenueSwitch } from "@/components/header/widgets";
import { useUiStore } from "./store";
import { decodeShare, encodeShare } from "./strategy/share";
import { offeredVenueCores, previewVenuesEnabled, venueOffered } from "./venue";

vi.mock("@hapiecoin/venues/core", async (original) => {
  const core = await original<typeof VenuesCore>();
  return { ...core, listVenueCores: () => [core.DELTA_INDIA_CORE, { ...core.DERIBIT_CORE, preview: true }] };
});

const FLAG = "NEXT_PUBLIC_PREVIEW_VENUES";
const leg = { asset: "BTC" as const, kind: "call" as const, side: "buy" as const, strike: "79400", expiry: "2026-09-25", lots: 1, price: "1200" };
const shared = [{ kind: "call" as const, side: "buy" as const, strike: "79500", expiry: "2026-09-25", lots: 10, price: "3060.6", iv: undefined }];

function merged(persisted: unknown) {
  const merge = useUiStore.persist.getOptions().merge;
  if (!merge) throw new Error("persist merge missing");
  return merge(persisted, useUiStore.getState());
}

beforeEach(() => {
  delete process.env[FLAG];
  useUiStore.setState({ venue: "delta_india", asset: "BTC", legs: { BTC: [], ETH: [], XAUT: [] }, venueSwitch: null });
});
afterEach(() => {
  delete process.env[FLAG];
});

describe("HC-SH-149 a preview venue is offered only where the build names it (ADR-169)", () => {
  it("reads the build's list: nothing by default, the ids it names otherwise", () => {
    expect(previewVenuesEnabled()).toEqual([]);
    expect(offeredVenueCores().map((c) => c.id)).toEqual(["delta_india"]);
    expect(venueOffered("delta_india")).toBe(true);
    expect(venueOffered("deribit")).toBe(false);
    expect(venueOffered("nowhere")).toBe(false);
    process.env[FLAG] = " deribit ,";
    expect(previewVenuesEnabled()).toEqual(["deribit"]);
    expect(offeredVenueCores().map((c) => c.id)).toEqual(["delta_india", "deribit"]);
    expect(venueOffered("deribit")).toBe(true);
    expect(venueOffered("nowhere")).toBe(false);
  });

  it("the header chip lists only offered venues", () => {
    const hidden = renderWithProviders(<VenueSwitch />);
    expect(screen.getByTestId("venue-delta_india").textContent).toBe("Delta India");
    expect(screen.queryByTestId("venue-deribit")).toBeNull();
    hidden.unmount();
    process.env[FLAG] = "deribit";
    renderWithProviders(<VenueSwitch />);
    expect(screen.getByTestId("venue-delta_india")).toBeTruthy();
    expect(screen.getByTestId("venue-deribit").textContent).toBe("Deribit");
  });

  it("a remembered venue that is no longer offered falls back to the default with an empty Builder", () => {
    useUiStore.getState().addLeg(leg);
    const legs = useUiStore.getState().legs;
    expect(legs.BTC).toHaveLength(1);
    useUiStore.setState({ legs: { BTC: [], ETH: [], XAUT: [] } });
    const strategy = { ...useUiStore.getState().strategy, BTC: { ...useUiStore.getState().strategy.BTC, name: "On the other venue" } };

    const back = merged({ venue: "deribit", asset: "ETH", legs, strategy });
    expect(back.venue).toBe("delta_india");
    expect(back.asset).toBe("ETH");
    expect(back.legs.BTC).toEqual([]);
    expect(back.strategy.BTC.name).toBe("");

    // a workspace saved before the venue was stored is the default venue's own and keeps its legs
    const old = merged({ legs, strategy });
    expect(old.venue).toBe("delta_india");
    expect(old.legs.BTC).toHaveLength(1);
    expect(old.strategy.BTC.name).toBe("On the other venue");
    // so does an id the app has never known: it was read as the default venue before this switch, legs and all
    const unknown = merged({ venue: "okx", legs, strategy });
    expect(unknown.venue).toBe("delta_india");
    expect(unknown.legs.BTC).toHaveLength(1);
    expect(unknown.strategy.BTC.name).toBe("On the other venue");

    process.env[FLAG] = "deribit";
    const kept = merged({ venue: "deribit", asset: "ETH", legs, strategy });
    expect(kept.venue).toBe("deribit");
    expect(kept.legs.BTC).toHaveLength(1);
    expect(kept.strategy.BTC.name).toBe("On the other venue");
  });

  it("no screen can open a venue that is not offered", () => {
    const then = vi.fn();
    useUiStore.getState().requestVenue("deribit", then);
    expect(useUiStore.getState().venue).toBe("delta_india");
    expect(useUiStore.getState().venueSwitch).toBeNull();
    expect(then).not.toHaveBeenCalled();
    process.env[FLAG] = "deribit";
    useUiStore.getState().requestVenue("deribit", then);
    expect(useUiStore.getState().venue).toBe("deribit");
    expect(then).toHaveBeenCalledTimes(1);
  });

  it("a shared link to a venue that is not offered is refused", () => {
    const code = encodeShare({ asset: "BTC", venue: "deribit", legs: shared });
    expect(decodeShare(code)).toBeNull();
    expect(decodeShare(encodeShare({ asset: "BTC", legs: shared }))?.venue).toBe("delta_india");
    process.env[FLAG] = "deribit";
    expect(decodeShare(code)?.venue).toBe("deribit");
  });
});
