// HC-TR-354 (ADR-176): what the Live tab says after a sync. An order whose answer from the exchange was lost stays
// pending with no exchange order id until a sync can say where it stands; while one is left, "Synced" would be untrue.
import type { Strategy, StrategyOrder } from "@hapiecoin/schema";

/** Orders sent whose answer was lost and that the exchange has not confirmed yet: pending, with no exchange order id. */
export function unconfirmedOrders(s: Pick<Strategy, "orders">): StrategyOrder[] {
  return s.orders.filter((o) => o.state === "pending" && o.venueOrderId === null);
}

/** The message shown after a sync answered with `s`. */
export function syncMessage(s: Pick<Strategy, "orders">): { title: string; description: string } {
  const waiting = unconfirmedOrders(s).length;
  if (waiting === 0) return { title: "Synced", description: "Order states refreshed from the exchange" };
  return { title: "Not confirmed yet", description: `The exchange has not confirmed ${waiting} ${waiting === 1 ? "order" : "orders"}. HapieCoin sends nothing again by itself; sync again in a minute` };
}
