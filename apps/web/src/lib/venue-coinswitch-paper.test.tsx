// HC-SH-152 / HC-TR-342 (ADR-171): paper trading on the CoinSwitch preview venue says what currency its figures are
// in and that its fee rule is not confirmed. Every case also pins the other side: an exchange quoted in US dollars
// with a published fee rule (Delta Exchange India) and one without a rule (Deribit) show exactly what they showed.
import type { Broker, Strategy, StrategyLeg } from "@hapiecoin/schema";
import { getVenueCore } from "@hapiecoin/venues/core";
import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderWithProviders } from "../../test/helpers";
import { brokerFormDefaults } from "@/components/dialogs/ExchangeManagementDialog";
import { FuturesPrice } from "@/components/header/widgets";
import { CardFigures } from "@/components/trading/CardFigures";
import { QuoteCurrencyTag } from "@/components/trading/QuoteCurrencyTag";
import { TradeModeDialog } from "@/components/trading/TradeModeDialog";
import { USD } from "./money";
import { useUiStore } from "./store";
import { feesOf } from "./strategy/paper";
import type { PaperBook } from "./strategy/usePaper";
import { feeNoteOf, quoteCcyOf } from "./venue";

const FLAG = "NEXT_PUBLIC_PREVIEW_VENUES";
const AT = "2027-01-02T10:00:00.000Z";
const NOTE = "Not confirmed by CoinSwitch: the rate is the one an account reported; the premium cap, GST and settlement fee are assumptions, and any charge CoinSwitch adds is not included";

/** A closed trade of one sold call, bought back: the card shows its money line only (no pricing worker is asked). */
function closedTrade(venue: Strategy["venue"], symbol: string, strike: string): Strategy {
  const leg: StrategyLeg = { id: "leg_1", kind: "call", side: "sell", strike, expiry: "2027-01-08", symbol, lots: 10, price: "2550", entryPrice: "2550", exitPrice: "1000", iv: null, status: "squared_off", isAdjustment: false, position: 0, openedAt: AT, closedAt: AT, closeReason: "squared_off", orderId: null };
  return { id: `strat_${venue}`, name: "Sold call", asset: "BTC", venue, status: "archived", tradingMode: "paper", templateName: "Custom", brokerId: "brk_1", legs: [leg], realizedPnl: "155", pnlHistory: [], notes: "", tags: [], orders: [], adjustments: [], orderBatchId: null, startedAt: AT, closedAt: AT, createdAt: AT, updatedAt: AT };
}

const book = (lot: string): PaperBook => ({ priceOf: () => null, pnlOf: () => ({ unrealized: 0, realized: 0, total: 0, openLegs: 0, byLeg: new Map() }), spotOf: () => 46_000, lotSizeOf: () => lot, money: USD, brokerName: () => "", accountLabel: () => null, version: 0 });

beforeEach(() => {
  delete process.env[FLAG];
  useUiStore.setState({ venue: "delta_india", asset: "BTC" });
});
afterEach(() => {
  delete process.env[FLAG];
});

describe("HC-SH-152 a USDT exchange shows the tag in the header, on its paper cards and in the paper confirm; a USD exchange shows none", () => {
  it("names the currency of a venue only when it is not US dollars", () => {
    expect(quoteCcyOf("coinswitch")).toBe("USDT");
    expect(quoteCcyOf("delta_india")).toBeNull();
    expect(quoteCcyOf("deribit")).toBeNull(); // its prices reach the app in US dollars
  });

  it("the tag says what the figures are in and how they are shown; nothing renders for a dollar venue or for no venue", () => {
    const shown = renderWithProviders(<QuoteCurrencyTag venue="coinswitch" className="ml-1" />);
    const tag = screen.getByTestId("quote-ccy");
    expect(tag.textContent).toBe("USDT");
    expect(tag.dataset["ccy"]).toBe("USDT");
    expect(tag.getAttribute("title")).toBe("Prices and P&L on CoinSwitch are in USDT. They are shown here at 1 USDT = 1 USD, and in rupees at the dollar rate.");
    expect(tag.className).toContain("ml-1");
    shown.unmount();
    for (const venue of ["delta_india", "deribit", null, undefined]) {
      const none = renderWithProviders(<QuoteCurrencyTag venue={venue} />);
      expect(screen.queryByTestId("quote-ccy"), String(venue)).toBeNull();
      none.unmount();
    }
  });

  it("the header price carries the tag on CoinSwitch and nothing on Delta Exchange India or Deribit", () => {
    for (const venue of ["delta_india", "deribit"] as const) {
      useUiStore.setState({ venue });
      const header = renderWithProviders(<FuturesPrice />);
      expect(screen.queryByTestId("quote-ccy"), venue).toBeNull();
      header.unmount();
    }
    process.env[FLAG] = "coinswitch";
    useUiStore.setState({ venue: "coinswitch" });
    renderWithProviders(<FuturesPrice />);
    expect(screen.getByTestId("quote-ccy").textContent).toBe("USDT");
    expect(screen.getByTestId("futures-price").textContent).toContain("BTCUSDT");
  });
});

describe("HC-TR-342 the fee on a CoinSwitch card reads as an estimate that is not confirmed", () => {
  it("says what is not confirmed for CoinSwitch, and nothing for a venue whose rule was published or that has none", () => {
    expect(feeNoteOf("coinswitch")).toBe(NOTE);
    expect(feeNoteOf("delta_india")).toBeNull();
    expect(feeNoteOf("deribit")).toBeNull();
  });

  it("a CoinSwitch card: fees under the provisional rule, marked not confirmed, with the USDT tag", () => {
    const s = closedTrade("coinswitch", "BTC-8JAN27-46000-C-USDT", "46000");
    const fees = feesOf(s, "0.01", getVenueCore("coinswitch").feeRule);
    // 10 lots × 0.01 BTC = 0.1 BTC on the 46,000 strike: 0.46 a fill at 0.01 %, 18 % GST on top, entry and exit
    expect(fees?.total).toBeCloseTo(2 * 46_000 * 0.1 * 0.0001 * 1.18, 10);
    renderWithProviders(<CardFigures s={s} book={book("0.01")} pnl={155} fees={fees?.total ?? null} />);
    const line = screen.getByTestId("card-fees");
    expect(line.textContent).toBe("fees $1.09 est., not confirmed");
    expect(line.dataset["confirmed"]).toBe("false");
    expect(line.getAttribute("title")).toBe(NOTE);
    expect(screen.getByTestId("card-net").textContent).toBe("after fees +$153.91");
    expect(screen.getByTestId("quote-ccy").textContent).toBe("USDT");
  });

  it("a Delta Exchange India card reads exactly as before: its own rule, \"est.\", no tag", () => {
    const s = closedTrade("delta_india", "C-BTC-46000-080127", "46000");
    const fees = feesOf(s, "0.001", getVenueCore("delta_india").feeRule);
    renderWithProviders(<CardFigures s={s} book={book("0.001")} pnl={15.5} fees={fees?.total ?? null} />);
    const line = screen.getByTestId("card-fees");
    expect(line.textContent).toBe("fees $0.11 est.");
    expect(line.dataset["confirmed"]).toBeUndefined(); // the mark is only ever put on a venue whose rule is not confirmed
    expect(line.getAttributeNames().sort()).toEqual(["data-testid", "title"]); // the span carries what it carried before, nothing more
    expect(line.getAttribute("title")).toBe("Estimated exchange fees and GST on every entry and exit of this trade; an option that expired worthless paid no exit fee");
    expect(screen.queryByTestId("quote-ccy")).toBeNull();
  });

  it("a Deribit card still says it has no fee schedule", () => {
    const s = closedTrade("deribit", "BTC-8JAN27-46000-C", "46000");
    expect(feesOf(s, "0.1", getVenueCore("deribit").feeRule)).toBeNull();
    renderWithProviders(<CardFigures s={s} book={book("0.1")} pnl={1550} fees={null} />);
    const line = screen.getByTestId("card-fees");
    expect(line.textContent).toBe("fees — no fee schedule");
    expect(line.dataset["confirmed"]).toBeUndefined();
    expect(line.getAttributeNames().sort()).toEqual(["data-testid", "title"]);
    expect(line.getAttribute("title")).toBe("This exchange's fee schedule is not in HapieCoin, so no fee is taken off");
    expect(screen.queryByTestId("card-net")).toBeNull();
    expect(screen.queryByTestId("quote-ccy")).toBeNull();
  });

  it("the trade dialog says the estimate is not confirmed and names USDT on CoinSwitch; on another venue, or with none named, it adds nothing", () => {
    const broker: Broker = { id: "brk_cs", name: "My CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", scope: "USER", venue: "coinswitch" };
    const legs = [{ id: "l1", kind: "call" as const, side: "sell" as const, strike: "46000", expiry: "2027-01-08", symbol: "BTC-8JAN27-46000-C-USDT", lots: 10, price: "2550" }];
    const common = { open: true, onOpenChange: () => undefined, title: "Sold call", asset: "BTC" as const, legs, spot: 46_000, money: USD, accounts: [], connected: false, priceModeLabel: "Live", onContinue: () => undefined };
    const on = renderWithProviders(<TradeModeDialog {...common} lotSize="0.01" brokers={[broker]} venue="coinswitch" />);
    expect(screen.getByTestId("fee-note").textContent).toBe(NOTE);
    expect(screen.getByTestId("quote-ccy").textContent).toBe("USDT");
    on.unmount();
    for (const venue of ["delta_india", "deribit", undefined]) {
      const other = renderWithProviders(<TradeModeDialog {...common} lotSize="0.001" brokers={[{ ...broker, venue: "delta_india" }]} {...(venue ? { venue } : {})} />);
      expect(screen.queryByTestId("fee-note"), String(venue)).toBeNull();
      expect(screen.queryByTestId("quote-ccy"), String(venue)).toBeNull();
      other.unmount();
    }
  });
});

describe("HC-TR-342 Add exchange pre-fills the selected exchange's fee defaults", () => {
  it("CoinSwitch starts from its own figures; Delta Exchange India and Deribit start from the figures they always had", () => {
    expect(brokerFormDefaults("coinswitch")).toEqual({ name: "", feePct: "0.01", gstPct: "18", feeCapPct: "100" });
    expect(brokerFormDefaults("delta_india")).toEqual({ name: "", feePct: "0.05", gstPct: "18", feeCapPct: "10" });
    expect(brokerFormDefaults("deribit")).toEqual({ name: "", feePct: "0.05", gstPct: "18", feeCapPct: "10" });
  });
});
