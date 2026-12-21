// HC-SH-150 / HC-SH-151 (ADR-170): CoinSwitch in the client. It is a preview venue, so by default nothing of it is
// shown or subscribed; where the build names it, it has a chip that says what it is and where its prices come from.
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderWithProviders } from "../../test/helpers";
import { VenueSwitchDialog } from "@/components/header/VenueSwitchDialog";
import { VenueSwitch } from "@/components/header/widgets";
import { useUiStore } from "./store";
import { decodeShare, encodeShare } from "./strategy/share";
import { exerciseStyleOf, listedVenue, lotSizeFor, notOfferedNote, offeredVenueCores, perpetualSymbolOf, venueCalendar, venueOffered, venueSwitchedNote, venueTitle } from "./venue";

const FLAG = "NEXT_PUBLIC_PREVIEW_VENUES";
const leg = { asset: "BTC" as const, kind: "call" as const, side: "buy" as const, strike: "46000", expiry: "2027-01-08", lots: 1, price: "2550" };

beforeEach(() => {
  delete process.env[FLAG];
  useUiStore.setState({ venue: "delta_india", asset: "BTC", legs: { BTC: [], ETH: [], XAUT: [] }, venueSwitch: null, venueRefused: null, adjust: null, adjustDiscard: null });
});
afterEach(() => {
  delete process.env[FLAG];
});

describe("HC-SH-150 CoinSwitch is hidden until the build names it (ADR-170)", () => {
  it("by default it is not offered, has no chip, and a link to it is refused", () => {
    expect(venueOffered("coinswitch")).toBe(false);
    expect(offeredVenueCores().map((c) => c.id)).toEqual(["delta_india", "deribit"]);
    renderWithProviders(<VenueSwitch />);
    expect(screen.queryByTestId("venue-coinswitch")).toBeNull();
    expect(screen.getByTestId("venue-delta_india").getAttribute("title")).toBe("Delta Exchange India");
    expect(screen.getByTestId("venue-deribit").getAttribute("title")).toBe("Deribit (data-only)");
    expect(decodeShare(encodeShare({ asset: "BTC", venue: "coinswitch", legs: [{ kind: "call", side: "buy", strike: "46000", expiry: "2027-01-08", lots: 1, price: "2550", iv: undefined }] }))).toBeNull();
  });

  it("a venue that is not offered opens no subscription; one that is, and lists the coin, does", () => {
    expect(listedVenue("coinswitch", "BTC")).toBeNull();
    expect(listedVenue("delta_india", "BTC")).toBe("delta_india");
    expect(listedVenue("deribit", "XAUT")).toBeNull(); // offered, but Deribit has no XAUT
    process.env[FLAG] = "coinswitch";
    expect(listedVenue("coinswitch", "BTC")).toBe("coinswitch");
    expect(listedVenue("coinswitch", "XAUT")).toBe("coinswitch");
  });

  it("named by the build, it has a chip whose tooltip says it is a preview, data-only, and where its prices come from", async () => {
    process.env[FLAG] = "coinswitch";
    renderWithProviders(<VenueSwitch />);
    const chip = screen.getByTestId("venue-coinswitch");
    expect(chip.textContent).toBe("CoinSwitch");
    expect(chip.getAttribute("title")).toBe("CoinSwitch (preview, data-only) · prices from Bybit's public market data, in USDT");
    await userEvent.setup().click(chip);
    expect(useUiStore.getState().venue).toBe("coinswitch");
    expect(await screen.findByText("Venue switched. Data-only: chains, analysis and paper trading. Prices from Bybit's public market data.")).toBeTruthy();
  });

  it("says each venue in one line, and what a switch to it means", () => {
    expect(venueTitle("delta_india")).toBe("Delta Exchange India");
    expect(venueTitle("deribit")).toBe("Deribit (data-only)");
    expect(venueTitle("coinswitch")).toBe("CoinSwitch (preview, data-only) · prices from Bybit's public market data, in USDT");
    expect(venueSwitchedNote("delta_india")).toBe("Venue switched.");
    expect(venueSwitchedNote("deribit")).toBe("Venue switched. Data-only: chains, analysis and paper trading.");
    expect(venueSwitchedNote("coinswitch")).toBe("Venue switched. Data-only: chains, analysis and paper trading. Prices from Bybit's public market data.");
  });

  it("the workspace reads the venue's own contract terms: lot sizes, the perpetual, 08:00 UTC, European", () => {
    const settings = { lotSizes: { BTC: "0.001", ETH: "0.01", XAUT: "0.001" } };
    expect(lotSizeFor("coinswitch", "BTC", settings)).toBe("0.01"); // the venue's own smallest order, not the trader's Delta lot
    expect(lotSizeFor("coinswitch", "ETH", undefined)).toBe("0.1");
    expect(perpetualSymbolOf("XAUT", "coinswitch")).toBe("XAUTUSDT");
    expect(exerciseStyleOf("BTC", "coinswitch")).toBe("european");
    expect(venueCalendar("BTC", "coinswitch")).toEqual(venueCalendar("BTC", "deribit")); // both settle at 08:00 UTC
  });
});

describe("HC-SH-151 a refused venue says it is not available (ADR-170)", () => {
  it("a screen that asks for a venue not offered here gets a notice, once, and the workspace stays where it was", async () => {
    renderWithProviders(<VenueSwitchDialog />);
    expect(notOfferedNote("coinswitch")).toBe("CoinSwitch is not available on HapieCoin yet");
    let ran = false;
    useUiStore.getState().requestVenue("coinswitch", () => {
      ran = true;
    });
    expect(await screen.findByText("CoinSwitch is not available on HapieCoin yet")).toBeTruthy();
    expect(screen.getByText("This exchange is still being built and is switched off here.")).toBeTruthy();
    expect(ran).toBe(false);
    expect(useUiStore.getState().venue).toBe("delta_india");
    expect(useUiStore.getState().venueRefused).toBeNull(); // shown and cleared
    expect(useUiStore.getState().venueSwitch).toBeNull();
  });

  it("Adjust on a strategy of such a venue leaves the workbench and an open discard question as they are", () => {
    const st = useUiStore.getState();
    st.openAdjust("strat_1");
    useUiStore.setState((s) => ({ adjust: s.adjust ? { ...s.adjust, lotsAfter: { leg_1: 0 } } : null })); // work a trader would lose
    // the card's own call: no force. The refusal comes first, so no "Leave the workbench?" is asked for a move that cannot happen
    useUiStore.getState().openAdjust("strat_2", false, "coinswitch");
    const after = useUiStore.getState();
    expect(after.venueRefused).toBe("coinswitch");
    expect(after.adjust?.strategyId).toBe("strat_1");
    expect(after.adjust?.lotsAfter).toEqual({ leg_1: 0 });
    expect(after.adjustDiscard).toBeNull();
    expect(after.venue).toBe("delta_india");
    after.clearVenueRefused();
    expect(useUiStore.getState().venueRefused).toBeNull();
    // a question that was already open for something else is left open, and forcing changes nothing
    const keep = () => undefined;
    useUiStore.setState({ adjustDiscard: keep });
    useUiStore.getState().openAdjust("strat_2", true, "coinswitch");
    expect(useUiStore.getState().adjustDiscard).toBe(keep);
    expect(useUiStore.getState().adjust?.strategyId).toBe("strat_1");
    expect(useUiStore.getState().venueRefused).toBe("coinswitch");
  });

  it("where the build names the venue, Adjust and a switch with legs go through the usual question", () => {
    process.env[FLAG] = "coinswitch";
    useUiStore.getState().addLeg(leg);
    useUiStore.getState().openAdjust("strat_2", false, "coinswitch");
    const s = useUiStore.getState();
    expect(s.venueRefused).toBeNull();
    expect(s.venueSwitch?.venue).toBe("coinswitch"); // Builder legs exist: the venue question is asked
    s.confirmVenueSwitch();
    expect(useUiStore.getState().venue).toBe("coinswitch");
    expect(useUiStore.getState().adjust?.strategyId).toBe("strat_2");
  });
});
