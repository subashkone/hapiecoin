/**
 * Single orders on a preview exchange (ADR-181): an admin's own smallest orders on an exchange HapieCoin does not
 * trade strategies on (CoinSwitch). They are REAL orders for real money: there is no test environment behind them,
 * and every shape here says so (`realMoney`). An order's state is what the exchange was READ to say, never what a
 * placement's answer implied.
 */
import { z } from "zod";
import { Id } from "./accounts.js";
import { DecimalString, IsoDateTime, Venue, isPositiveDecimal } from "./primitives.js";

/**
 * Where an order stands, as HapieCoin knows it:
 *  - `sent`: the row was written and the request is going out (or the server stopped before the answer came);
 *  - `unconfirmed`: the exchange took the request, or its answer was lost, and the order has not been read back yet;
 *  - `resting`: read back as open, with whatever has filled so far;
 *  - `filled`, `part_cancelled` (a part filled, the rest cancelled), `cancelled`, `refused`: read back as closed, or
 *    refused outright by the exchange when it was sent;
 *  - `not_placed`: its owner settled an order that the exchange never listed;
 *  - `unlisted`: its owner settled an order that was read as open once and that the exchange lists no more (it keeps
 *    cancelled orders for a limited time). How it closed is not known here.
 */
export const PREVIEW_ORDER_STATES = ["sent", "unconfirmed", "resting", "filled", "part_cancelled", "cancelled", "refused", "not_placed", "unlisted"] as const;
export const PreviewOrderState = z.enum(PREVIEW_ORDER_STATES);
export type PreviewOrderState = z.infer<typeof PreviewOrderState>;

/** The states in which an order may still be at the exchange, or may still come to be. */
export const PREVIEW_ORDER_OPEN_STATES: readonly PreviewOrderState[] = ["sent", "unconfirmed", "resting"];

export const PreviewOrder = z.strictObject({
  id: Id,
  /** The key the order went through; null once that key was removed. */
  accountId: Id.nullable(),
  venue: Venue,
  symbol: z.string().min(1),
  side: z.enum(["buy", "sell"]),
  /** In the exchange's own unit; always the exchange's smallest order. */
  qty: DecimalString,
  limitPrice: DecimalString,
  reduceOnly: z.boolean(),
  state: PreviewOrderState,
  venueOrderId: z.string().nullable(),
  /** The exchange's own word for the order's state at the last read; null before any read found it. */
  venueStatus: z.string().nullable(),
  filledQty: DecimalString.nullable(),
  avgFillPrice: DecimalString.nullable(),
  fee: DecimalString.nullable(),
  /** Why the order stands where it does, when that needs saying: a refusal's reason, or why it is not confirmed. */
  note: z.string().nullable(),
  /** How many times the order was sent; every send used the same id. */
  attempts: z.number().int().min(1),
  realMoney: z.literal(true),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** When the exchange was last asked about the order; null when it never was. */
  checkedAt: IsoDateTime.nullable(),
});
export type PreviewOrder = z.infer<typeof PreviewOrder>;

export const PreviewOrderList = z.strictObject({
  items: z.array(PreviewOrder),
  realMoney: z.literal(true),
  limits: z.strictObject({
    /** The most one order may cost: price times size, in the exchange's quote currency. */
    maxPremium: DecimalString,
    maxPerDay: z.number().int(),
    usedToday: z.number().int(),
  }),
});
export type PreviewOrderList = z.infer<typeof PreviewOrderList>;

/**
 * One order to place. It carries no size (the server uses the exchange's smallest order) and no order type (a limit
 * order only). A buy opens; a sell only closes what the account holds.
 */
export const PreviewOrderPlace = z.strictObject({
  accountId: Id,
  symbol: z.string().trim().min(1).max(60),
  side: z.enum(["buy", "sell"]),
  price: DecimalString.refine(isPositiveDecimal, { message: "must be greater than zero" }),
  /**
   * The request's own name, made once by whoever asks: the same name sent again (a double press, a request repeated
   * after a timeout) answers the order that was made the first time and sends nothing.
   */
  idempotencyKey: z.string().min(8).max(80),
  /** The typed word (ADR-078). */
  confirm: z.string().optional(),
});
export type PreviewOrderPlace = z.infer<typeof PreviewOrderPlace>;

export const PreviewOrderConfirm = z.strictObject({ confirm: z.string().optional() });
export type PreviewOrderConfirm = z.infer<typeof PreviewOrderConfirm>;

/** The sentence a key's owner agrees to before that key is used for an order (ADR-181). */
export function orderConsentWords(label: string): string {
  return `I agree that HapieCoin uses this ${label} key to place and cancel orders on ${label}, with real money, when I ask it to. Until now this key only read the account.`;
}

/**
 * Whether a key may be used for orders (ADR-181). A key connected to read an account is used for an order only after
 * its owner agreed to that for that key; replacing the key ends the agreement.
 */
export const OrderConsent = z.strictObject({
  accountId: Id,
  venue: Venue,
  /** Whether orders can be sent through this key at all by this user on this server; false means agreeing would change nothing. */
  possible: z.boolean(),
  agreedAt: IsoDateTime.nullable(),
  /** The sentence agreed to, or to be agreed to. */
  words: z.string(),
});
export type OrderConsent = z.infer<typeof OrderConsent>;
