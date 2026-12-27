// HC-TR-354 (ADR-176): the message after a sync says when an order is still not confirmed by the exchange.
import type { StrategyOrder } from "@hapiecoin/schema";
import { describe, expect, it } from "vitest";
import { syncMessage, unconfirmedOrders } from "./unconfirmed";

const AT = "2026-09-08T10:00:00Z";
const order = (id: string, over: Partial<StrategyOrder>): StrategyOrder => ({ id, legId: `leg_${id}`, purpose: "entry", batchId: "key-1", orderType: "market", limitPrice: null, clientOrderId: `hc-leg_${id}-1`, venueOrderId: null, symbol: "C-BTC-80000-250926", side: "buy", size: 10, state: "pending", fillPrice: null, error: null, attempts: 1, createdAt: AT, updatedAt: AT, ...over });

describe("HC-TR-354 the Sync message says when an order is not confirmed (ADR-176)", () => {
  it("HC-TR-354 an order is unconfirmed while it is pending with no exchange order id; a resting order the exchange knows is not", () => {
    const lost = order("a", { error: "Order may not have reached Delta (timed out); reconcile before retrying" });
    const resting = order("b", { venueOrderId: "700001", orderType: "limit", limitPrice: "500" });
    const filled = order("c", { state: "filled", venueOrderId: "700002", fillPrice: "1201" });
    const failed = order("d", { state: "failed", error: "the answer was lost and the exchange lists no such order" });
    expect(unconfirmedOrders({ orders: [lost, resting, filled, failed] }).map((o) => o.id)).toEqual(["a"]);
  });

  it("HC-TR-354 the message is Synced only when no order is left unconfirmed", () => {
    expect(syncMessage({ orders: [order("b", { venueOrderId: "700001" })] })).toEqual({ title: "Synced", description: "Order states refreshed from the exchange" });
    expect(syncMessage({ orders: [] }).title).toBe("Synced");
    expect(syncMessage({ orders: [order("a", {})] })).toEqual({ title: "Not confirmed yet", description: "The exchange has not confirmed 1 order. HapieCoin sends nothing again by itself; sync again in a minute" });
    expect(syncMessage({ orders: [order("a", {}), order("e", {})] }).description).toBe("The exchange has not confirmed 2 orders. HapieCoin sends nothing again by itself; sync again in a minute");
  });
});
