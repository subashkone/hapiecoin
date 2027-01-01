/**
 * How a row of CoinSwitch's order lists is read (ADR-180, ADR-181). One parser, used by the account reader (which
 * lists orders) and by the order client (which reads an order back after placing it), so that both read a row the
 * same way and a correction made from a real row is made once. Pure: no request is made here, and no address is named.
 */
import { z } from "zod";
import { canonDecimal } from "../decimal.js";
import type { AccountOrder } from "../port/account.js";

export const RawOrder = z.object({
  orderId: z.string().min(1),
  symbol: z.string().min(1),
  side: z.string(),
  qty: z.string(),
  orderStatus: z.string().min(1),
  orderLinkId: z.unknown().optional(),
  orderType: z.unknown().optional(),
  price: z.unknown().optional(),
  avgPrice: z.unknown().optional(),
  cumExecQty: z.unknown().optional(),
  cumExecFee: z.unknown().optional(),
  optionTaxMarkupFee: z.unknown().optional(),
  reduceOnly: z.unknown().optional(),
  cancelType: z.unknown().optional(),
  rejectReason: z.unknown().optional(),
  createdTime: z.unknown().optional(),
  updatedTime: z.unknown().optional(),
});

/** A plain decimal in its canonical form; null for anything else (an empty text, a word, a number). */
export function decimal(v: unknown): string | null {
  if (typeof v !== "string" || v.trim() === "") return null;
  try {
    return canonDecimal(v);
  } catch {
    return null;
  }
}

/** A text the venue sent, kept as it came; null for none (absent, empty, or not a text). */
export function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** The years a time of an order or a fill can sensibly fall in, as epoch milliseconds. */
const EARLIEST_MS = Date.UTC(2015, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);

/**
 * Epoch milliseconds, as a text of digits or a number, to an ISO instant. Anything that does not fall between 2015
 * and 2100 as milliseconds is no time: a count of seconds or of microseconds is not shown as a date in 1970 or in the
 * year 57968, which would be a guess at its unit passed off as a fact.
 */
export function instant(v: unknown): string | null {
  const ms = typeof v === "number" ? v : typeof v === "string" && /^\d{1,17}$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < EARLIEST_MS || ms >= LATEST_MS) return null;
  return new Date(ms).toISOString();
}

export function flag(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

/** One order row; "unknown" for a row that cannot be read. What an order IS (its id, symbol, side, size, state) is held strictly; every other figure may be absent. */
export function toOrder(row: unknown): AccountOrder | "unknown" {
  const raw = RawOrder.safeParse(row);
  if (!raw.success) return "unknown";
  const r = raw.data;
  const qty = decimal(r.qty);
  if (qty === null || qty.startsWith("-")) return "unknown";
  if (r.side !== "Buy" && r.side !== "Sell") return "unknown";
  return {
    orderId: r.orderId,
    clientOrderId: text(r.orderLinkId),
    symbol: r.symbol,
    side: r.side === "Buy" ? "buy" : "sell",
    type: text(r.orderType),
    price: decimal(r.price),
    qty,
    status: r.orderStatus,
    filledQty: decimal(r.cumExecQty),
    avgFillPrice: decimal(r.avgPrice),
    fee: decimal(r.cumExecFee),
    taxFee: decimal(r.optionTaxMarkupFee),
    reduceOnly: flag(r.reduceOnly),
    cancelType: text(r.cancelType),
    rejectReason: text(r.rejectReason),
    createdAt: instant(r.createdTime),
    updatedAt: instant(r.updatedTime),
  };
}
