// HC-TR-354 (ADR-176): the Retry dialog says what is true of the orders it sends again.
import type { Strategy, StrategyOrder } from "@hapiecoin/schema";
import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../../test/helpers";
import { RetryDialog } from "./RetryDialog";

const AT = "2026-09-08T10:00:00Z";
const leg = (id: string, strike: string): Strategy["legs"][number] => ({ id, kind: "call", side: "buy", strike, expiry: "2026-09-25", symbol: `C-BTC-${strike}-250926`, lots: 10, price: "1200", entryPrice: null, exitPrice: null, iv: 0.5, status: "open", isAdjustment: false, position: 0, openedAt: AT, closedAt: null, orderId: null });
const order = (legId: string, over: Partial<StrategyOrder> = {}): StrategyOrder => ({ id: `ord_${legId}`, legId, purpose: "entry", batchId: "key-1", orderType: "market", limitPrice: null, clientOrderId: `hc-${legId}-1`, venueOrderId: null, symbol: "C-BTC-80000-250926", side: "buy", size: 10, state: "failed", fillPrice: null, error: "Not enough margin on the exchange for this order", attempts: 1, createdAt: AT, updatedAt: AT, ...over });
const live = (orders: StrategyOrder[]): Strategy => ({ id: "strat_1", name: "Live 1", asset: "BTC", venue: "delta_india", status: "live", tradingMode: "live", templateName: "Custom", brokerId: "brk_delta", legs: [leg("leg_a", "80000"), leg("leg_b", "82000"), leg("leg_c", "84000")], realizedPnl: "0", pnlHistory: [], notes: "", tags: [], orderBatchId: null, orders, adjustments: [], startedAt: AT, closedAt: null, createdAt: AT, updatedAt: AT });
const show = (orders: StrategyOrder[]) => renderWithProviders(<RetryDialog strategy={live(orders)} open onOpenChange={vi.fn()} busy={false} brokerName="Delta Exchange India" onRetry={vi.fn()} />);

describe("HC-TR-354 the Retry dialog says what a retry sends (ADR-176)", () => {
  it("HC-TR-354 the Retry dialog says an order is sent again only when the exchange does not hold it, and no longer that nothing is placed twice", () => {
    show([order("leg_a")]);
    const dialog = screen.getByTestId("retry-dialog");
    expect(within(dialog).getByTestId("retry-what").textContent).toBe("Send 1 entry order again on Delta Exchange India. It was refused or cancelled, or a sync did not find it on the exchange. An order still waiting for the exchange's answer is not sent again.");
    expect(dialog.textContent).not.toContain("placed twice");
  });

  it("HC-TR-354 the sentence holds for an order cancelled from the card and for one whose answer was lost and that a sync did not find", () => {
    show([order("leg_a", { state: "cancelled", error: "cancelled from HapieCoin" }), order("leg_b", { error: "the answer was lost and the exchange lists no such order" })]);
    const dialog = screen.getByTestId("retry-dialog");
    const said = within(dialog).getByTestId("retry-what").textContent;
    expect(said).toContain("Each was refused or cancelled, or a sync did not find it on the exchange.");
    expect(said).not.toContain("by the exchange");
    expect(within(dialog).getAllByTestId("retry-leg").map((l) => l.textContent)).toEqual(["BUY CALL 80,000 × 10cancelled from HapieCoin", "BUY CALL 82,000 × 10the answer was lost and the exchange lists no such order"]);
  });

  it("HC-TR-354 an order still waiting for the exchange's answer is not among the orders the dialog sends again", () => {
    show([order("leg_a"), order("leg_b", { state: "cancelled", error: "cancelled on the exchange" }), order("leg_c", { state: "pending", error: "Order may not have reached Delta (timed out); reconcile before retrying" })]);
    const dialog = screen.getByTestId("retry-dialog");
    expect(within(dialog).getByTestId("retry-what").textContent).toContain("Send 2 entry orders again on Delta Exchange India. Each was refused or cancelled");
    expect(within(dialog).getAllByTestId("retry-leg").map((l) => l.textContent)).toEqual(["BUY CALL 80,000 × 10Not enough margin on the exchange for this order", "BUY CALL 82,000 × 10cancelled on the exchange"]);
    expect(within(dialog).getByTestId("retry-confirm").textContent).toContain("Retry 2 orders");
  });
});
