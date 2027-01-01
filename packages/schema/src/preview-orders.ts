/**
 * Single orders on a preview exchange (ADR-181): an admin's own smallest orders on an exchange HapieCoin does not
 * trade strategies on (CoinSwitch). They are REAL orders for real money: there is no test environment behind them,
 * and every shape here says so (`realMoney`). An order's state is what the exchange was READ to say, never what a
 * placement's answer implied.
 */
import { z } from "zod";
import { Id } from "./accounts.js";
import { DecimalString, IsoDate, IsoDateTime, Venue, isPositiveDecimal } from "./primitives.js";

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

/**
 * How many times one order may be sent under its id. The server refuses a further send; a screen that offers
 * "Send again" reads the same number, so that the two cannot drift apart (ADR-182).
 */
export const PREVIEW_ORDER_MAX_SENDS = 3;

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
  /** When the order was last sent to the exchange: the waits of `limits` run from here (ADR-182). */
  sentAt: IsoDateTime,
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
    /** How long after an order was sent the server refuses to send it again or to settle it: it may simply not be listed yet (ADR-182). */
    waitMs: z.number().int().min(0),
    /** How long an order that says "sent" is taken to have a request on its way, during which nothing else is done to it. */
    inFlightMs: z.number().int().min(0),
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

/**
 * Which order a ticket asks about (ADR-182), before anything is sent. The option is named either by the exchange's
 * own symbol (a position to close) or by what it is: coin, expiry, strike and kind, as picked from the chain. The
 * price is left out while none is typed yet.
 */
export const PreviewOrderTicketQuery = z.object({
  accountId: Id,
  side: z.enum(["buy", "sell"]),
  symbol: z.string().trim().min(1).max(60).optional(),
  asset: z.string().trim().min(1).max(12).optional(),
  expiry: IsoDate.optional(),
  strike: DecimalString.refine(isPositiveDecimal, { message: "must be greater than zero" }).optional(),
  kind: z.enum(["call", "put"]).optional(),
  price: DecimalString.refine(isPositiveDecimal, { message: "must be greater than zero" }).optional(),
});
export type PreviewOrderTicketQuery = z.infer<typeof PreviewOrderTicketQuery>;

/**
 * What the server says of one order BEFORE it is sent (ADR-182, HC-TR-369): the size it would have, the price step,
 * the market as the server read it, how far from the market the price may be, what it would cost, and the sentence a
 * placement would be refused with. Nothing is sent to the exchange's order addresses to make it, and no account is
 * read. Every figure is the server's own, so the ticket shows what the placement will be checked against.
 */
export const PreviewOrderTicket = z.strictObject({
  accountId: Id,
  venue: Venue,
  side: z.enum(["buy", "sell"]),
  /** The exchange's own name of the option; null when its list holds no such option. */
  symbol: z.string().nullable(),
  /** The size the order would have, the exchange's smallest; null when its list gives none. */
  qty: DecimalString.nullable(),
  /** The coin the size is counted in. */
  sizeAsset: z.string().nullable(),
  /** The currency of every price here. */
  quoteAsset: z.string().nullable(),
  bid: DecimalString.nullable(),
  ask: DecimalString.nullable(),
  mark: DecimalString.nullable(),
  /** The price asked about; null when none was. */
  price: DecimalString.nullable(),
  /** The price step at `price`, or at the market's price where none was asked about; null when it cannot be told. */
  tick: DecimalString.nullable(),
  /** The highest price of a buy, or the lowest of a sell, and the market price it was reckoned from; null where the exchange shows no price. */
  bound: z.strictObject({ price: DecimalString, from: z.enum(["best ask", "best bid", "mark"]) }).nullable(),
  /** `price` times `qty`, in the quote currency; null without both. */
  cost: DecimalString.nullable(),
  limits: z.strictObject({ maxPremium: DecimalString, maxPerDay: z.number().int(), usedToday: z.number().int(), bandPct: z.number() }),
  /** Whether the key's owner agreed that this key may place orders. */
  agreed: z.boolean(),
  /**
   * Why this order would not be sent right now, in the words a placement is refused with; null when it passes every
   * check made here. NOT checked here: the typed word, the order rate, and, for a sell, the position, which the
   * exchange is asked about when the order is sent.
   */
  refusal: z.string().nullable(),
  realMoney: z.literal(true),
  readAt: IsoDateTime,
});
export type PreviewOrderTicket = z.infer<typeof PreviewOrderTicket>;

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
