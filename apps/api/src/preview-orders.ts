/**
 * Single orders on a preview exchange (ADR-181; HC-TR-366, HC-TR-367, HC-TR-368): the rules that stand between a
 * request and an exchange's order port. Nothing here sends anything: it decides who may reach a port, whether one
 * order may be sent, and what a read of the exchange says about an order.
 *
 * The rules the shapes hold:
 *  - a port is reached only on a venue that has one (`capabilities.previewOrders`), by an admin, on a server whose
 *    PREVIEW_ORDER_VENUES names the venue; everywhere else the answer is `null` and no order can be built;
 *  - an order carries no size of the caller's: it is the exchange's smallest order, read from its list;
 *  - an order's state is what the exchange was READ to say. A placement's answer books nothing but "not confirmed",
 *    and a read that finds nothing changes no state by itself.
 */
import { PREVIEW_ORDER_MAX_SENDS, PREVIEW_ORDER_OPEN_STATES, type PreviewOrder, type PreviewOrderState, type PreviewOrderTicket, type Venue, compareDecimal, isPositiveDecimal } from "@hapiecoin/schema";
import { type AccountOrder, type FindOrderAnswer, type Instrument, type Quote, VENUE_REGISTRY, type VenueOrderPort, canonDecimal, getVenueCore, listVenueCores } from "@hapiecoin/venues";
import type { venueOrders } from "./db/schema.js";
import type { AppDeps } from "./routes/shared.js";
import type { SessionUser } from "./security/context.js";

export type VenueOrderRow = typeof venueOrders.$inferSelect;

/** True for a venue that has an order port in HapieCoin at all. A venue the registry does not know has none. */
export function hasOrderPort(venue: string): boolean {
  return Object.hasOwn(VENUE_REGISTRY, venue) && getVenueCore(venue).capabilities.previewOrders === true;
}

/**
 * The order port `user` may use on `venue`; null when the venue has none, the user is not an admin, or this server's
 * PREVIEW_ORDER_VENUES does not name the venue. Decided on the server on every request, never by what a screen shows.
 */
export function orderPortOfUser(deps: Pick<AppDeps, "orderPortFor">, user: Pick<SessionUser, "role">, venue: string): VenueOrderPort | null {
  if (!hasOrderPort(venue)) return null;
  if (user.role !== "admin") return null;
  return deps.orderPortFor(venue);
}

/** The venues on which `user` could place single orders on this server, in registry order (ADR-182); empty where none. */
export function orderableVenues(deps: Pick<AppDeps, "orderPortFor">, user: Pick<SessionUser, "role">): Venue[] {
  return listVenueCores()
    .map((v) => v.id)
    .filter((id) => orderPortOfUser(deps, user, id) !== null);
}

/**
 * How long a row may say "sent" before its request is taken to have ended without a word (the server stopped). A
 * request is on its way for a few seconds at most; while a row is that fresh no other request is begun for the order.
 */
export const IN_FLIGHT_MS = 30_000;

/** True while the request of a row that says "sent" may still be on its way. */
export function inFlight(row: Pick<VenueOrderRow, "state" | "sentAt">, now: number): boolean {
  return row.state === "sent" && now - row.sentAt.getTime() < IN_FLIGHT_MS;
}

/** How many times one order may be sent under its id. */
export const MAX_ORDER_ATTEMPTS = PREVIEW_ORDER_MAX_SENDS;

/** The waits before each read of an order just sent: about eight seconds in all, then its owner asks again. */
export const READ_BACK_WAITS_MS: readonly number[] = [500, 1000, 2000, 4000];
/** No further read of an order just sent is begun once this long has passed: the exchange is slow, and the request must end. */
export const READ_BACK_BUDGET_MS = 20_000;
/** The waits before each read after a cancel was sent. */
export const CANCEL_READ_BACK_WAITS_MS: readonly number[] = [500, 1000, 2000];

export function isOpenState(state: PreviewOrderState): boolean {
  return PREVIEW_ORDER_OPEN_STATES.includes(state);
}

const places = (v: string): number => (v.split(".")[1] ?? "").length;

/** A decimal text that is zero or more, as a whole number of 10^-scale (no floating point). */
function units(value: string, scale: number): bigint {
  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(scale, "0"));
}

/** The exact product of two decimal texts that are zero or more. */
export function mulDecimal(a: string, b: string): string {
  const scale = places(a) + places(b);
  const digits = (units(a, places(a)) * units(b, places(b))).toString().padStart(scale + 1, "0");
  return canonDecimal(scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`);
}

/** True when `price` is a whole number of `tick`s. */
export function onTick(price: string, tick: string): boolean {
  const scale = Math.max(places(price), places(tick));
  const step = units(tick, scale);
  return step > 0n && units(price, scale) % step === 0n;
}

/**
 * The price step that holds at `price`: the step of the band the price is in where the exchange lists bands (a band
 * runs from its `min` up to, not including, its `max`), the instrument's one step otherwise. Null when it cannot be
 * told: the price is in no listed band, or the step is not a positive number.
 */
export function tickOf(instrument: Pick<Instrument, "tickSize" | "tickSteps">, price: string): string | null {
  const steps = instrument.tickSteps;
  const tick = steps === undefined ? instrument.tickSize : steps.find((s) => compareDecimal(price, s.min) >= 0 && (s.max === null || compareDecimal(price, s.max) < 0))?.tickSize;
  return tick !== undefined && isPositiveDecimal(tick) ? tick : null;
}

/**
 * The option an order is for and the size it has: the list's entry when it is an option that trades, and the list's
 * smallest order. No order is sent for anything else, nor when the list gives no size (locks 7 and 8 of ADR-181).
 */
export function listedOption(o: Pick<OrderCheck, "label" | "symbol" | "instrument">): { ok: true; instrument: Instrument; qty: string } | { ok: false; message: string } {
  const i = o.instrument;
  if (i === undefined || (i.kind !== "call" && i.kind !== "put") || i.state !== "live") return { ok: false, message: `${o.symbol} is not an option ${o.label} lists for trading right now` };
  const qty = i.minOrderQty;
  if (qty === undefined || !isPositiveDecimal(qty)) return { ok: false, message: `${o.label}'s list gives no smallest order size for ${o.symbol}, so no order is sent` };
  return { ok: true, instrument: i, qty };
}

/**
 * The market price an order's price is held against: for a buy the best ask, for a sell the best bid, and the mark
 * where the book shows none on that side. Null when the exchange shows neither.
 */
export function marketPriceFor(side: "buy" | "sell", quote: Quote | undefined): { what: "best ask" | "best bid" | "mark"; price: string } | null {
  const near = side === "buy" ? quote?.ask : quote?.bid;
  const mark = quote?.mark;
  if (near !== undefined && near !== null && isPositiveDecimal(near)) return { what: side === "buy" ? "best ask" : "best bid", price: near };
  return mark !== undefined && isPositiveDecimal(mark) ? { what: "mark", price: mark } : null;
}

export interface OrderCheck {
  label: string;
  symbol: string;
  side: "buy" | "sell";
  /** A positive decimal text. */
  price: string;
  /** The exchange's current list entry for the symbol and its current quote; undefined when it lists none. */
  instrument: Instrument | undefined;
  quote: Quote | undefined;
  limits: { maxPremium: number; bandPct: number };
}

/**
 * Whether one order may be sent, from the exchange's own list and prices (locks 7 to 11 of ADR-181); the size it
 * would have when it may. Each refusal is a sentence for the person placing the order.
 *  - the option is on the list and trading;
 *  - the size is the list's smallest order, and no order is sent when the list gives none;
 *  - the price sits on the step of its band, and no order is sent when the step cannot be told;
 *  - a buy is not above the best ask plus the band (the mark plus the band when there is no ask), and is not sent
 *    when neither is there; a buy costs at most the limit;
 *  - a sell is not below the best bid less the band (the mark less the band when there is no bid), and is not sent
 *    when neither is there: a sell typed far under the market would give the position away. A sell only closes (the
 *    caller checks the position), so its price has no limit from above and the cost limit does not bind it: a cap
 *    there would keep a position that gained from being closed.
 */
export function checkOrder(o: OrderCheck): { ok: true; qty: string } | { ok: false; message: string } {
  const no = (message: string): { ok: false; message: string } => ({ ok: false, message });
  const listed = listedOption(o);
  if (!listed.ok) return listed;
  const { instrument: i, qty } = listed;
  const tick = tickOf(i, o.price);
  if (tick === null) return no(`The price step of ${o.symbol} at ${o.price} cannot be told from ${o.label}'s list, so no order is sent`);
  if (!onTick(o.price, tick)) return no(`${o.price} is not on the price step of ${o.symbol} (${tick})`);
  if (o.side === "buy") {
    const ref = marketPriceFor("buy", o.quote);
    if (ref === null) return no(`${o.label} shows no price for ${o.symbol} right now, so a buy cannot be checked and is not sent`);
    // price <= ref x (100 + band) / 100, in whole numbers
    if (compareDecimal(mulDecimal(o.price, "100"), mulDecimal(ref.price, String(100 + o.limits.bandPct))) > 0) return no(`${o.price} is more than ${o.limits.bandPct} % above the ${ref.what} (${ref.price}) · a buy is not sent that far above the market`);
    const premium = mulDecimal(o.price, qty);
    const max = String(o.limits.maxPremium);
    if (!isPositiveDecimal(max) || compareDecimal(premium, max) > 0) return no(`This order would cost ${premium} ${i.quoteAsset}, above the limit of ${max} ${i.quoteAsset} for one order`);
  } else {
    const ref = marketPriceFor("sell", o.quote);
    if (ref === null) return no(`${o.label} shows no price for ${o.symbol} right now, so a sell cannot be checked and is not sent`);
    // price >= ref x (100 - band) / 100, in whole numbers
    if (compareDecimal(mulDecimal(o.price, "100"), mulDecimal(ref.price, String(100 - o.limits.bandPct))) < 0) return no(`${o.price} is more than ${o.limits.bandPct} % below the ${ref.what} (${ref.price}) · a sell is not sent that far below the market`);
  }
  return { ok: true, qty };
}

/**
 * What a ticket shows of one order before it is sent (ADR-182, HC-TR-369): the size, the step, how far from the
 * market the price may be, the cost, and the refusal. The refusal is `checkOrder`'s own answer for the same list and
 * prices, so a ticket never says yes to what a placement would refuse; with no price typed yet, only the option and
 * its size are checked.
 */
export function ticketTerms(o: Omit<OrderCheck, "price"> & { price: string | null }): Pick<PreviewOrderTicket, "qty" | "tick" | "bound" | "cost" | "refusal"> {
  const listed = listedOption(o);
  const qty = listed.ok ? listed.qty : null;
  const ref = marketPriceFor(o.side, o.quote);
  // ref x (100 +/- band) / 100, in whole numbers
  const bound = ref === null ? null : { price: mulDecimal(mulDecimal(ref.price, String(o.side === "buy" ? 100 + o.limits.bandPct : 100 - o.limits.bandPct)), "0.01"), from: ref.what };
  const at = o.price ?? ref?.price ?? null;
  const tick = listed.ok && at !== null ? tickOf(listed.instrument, at) : null;
  const cost = o.price !== null && qty !== null ? mulDecimal(o.price, qty) : null;
  const verdict = o.price === null ? listed : checkOrder({ ...o, price: o.price });
  return { qty, tick, bound, cost, refusal: verdict.ok ? null : verdict.message };
}

/**
 * What HapieCoin calls the state the exchange reports; null for a word it has no name for (a state of a conditional
 * order, or one not met yet), which is shown as it came and changes nothing.
 */
export function stateFromVenue(order: Pick<AccountOrder, "status" | "filledQty">): PreviewOrderState | null {
  const filled = order.filledQty !== null && isPositiveDecimal(order.filledQty);
  switch (order.status) {
    case "New":
    case "PartiallyFilled":
      return "resting";
    case "Filled":
      return "filled";
    case "Cancelled":
    case "PartiallyFilledCanceled":
      return filled ? "part_cancelled" : "cancelled";
    case "Rejected":
      return filled ? "part_cancelled" : "refused";
    default:
      return null;
  }
}

export type OrderPatch = Partial<Pick<VenueOrderRow, "state" | "venueOrderId" | "venueStatus" | "filledQty" | "avgFillPrice" | "fee" | "note" | "lastRow" | "checkedAt" | "attempts" | "sentAt">>;

/**
 * True when a row the exchange lists under an order's id may be the REPEAT of that order and not the order: a
 * rejected row, under an id that was sent more than once or with a reason that names a repeated id. Sending an
 * order again under its id is what makes such a row, and it says nothing of the first request.
 */
export function mayBeRepeat(row: Pick<VenueOrderRow, "attempts">, order: Pick<AccountOrder, "status" | "rejectReason">): boolean {
  return order.status === "Rejected" && (row.attempts > 1 || /duplicat/i.test(order.rejectReason ?? ""));
}

/**
 * True when a row the exchange lists is not believed YET: it would close, as cancelled with nothing filled, an order
 * that was never read as listed and was sent AGAIN less than `graceMs` ago. That row may be the first request's,
 * listed late, while the request just sent is not listed yet. It never holds back an order already read as listed
 * (a cancel of a resting order is believed at once), a fill, or anything once the wait has passed.
 */
export function heldBack(row: Pick<VenueOrderRow, "state" | "attempts" | "sentAt">, order: Pick<AccountOrder, "status" | "filledQty">, graceMs: number, now: number): boolean {
  return row.attempts > 1 && (row.state === "sent" || row.state === "unconfirmed") && stateFromVenue(order) === "cancelled" && secondsUntilBelievable(row, graceMs, now) > 0;
}

/** True when a row was read from the exchange by a read that began after `began`: what a read that began earlier learnt is older, and is not written over it. */
export function readSince(row: Pick<VenueOrderRow, "checkedAt">, began: Date): boolean {
  return row.checkedAt !== null && row.checkedAt.getTime() > began.getTime();
}

/**
 * What a row becomes when the exchange was read to hold the order. The exchange's row is the truth whatever the row
 * said before, with four exceptions that change no state: a row under this id that is another order (its symbol or
 * side differs); a rejected row that may be the repeat of an order sent again (`mayBeRepeat`); a state HapieCoin
 * has no name for; and a row that is held back (`heldBack`).
 */
export function foundPatch(row: Pick<VenueOrderRow, "state" | "symbol" | "side" | "attempts" | "sentAt">, found: Extract<FindOrderAnswer, { status: "found" }>, label: string, now: Date, graceMs: number): OrderPatch {
  const o = found.order;
  if (o.symbol !== row.symbol || o.side !== row.side) return { note: `${label} lists an order under this id that is not this order (${o.side} ${o.symbol}) · nothing is changed`, checkedAt: now };
  if (mayBeRepeat(row, o)) return { note: `${label} lists only a rejected order under this id${o.rejectReason === null ? "" : ` (${o.rejectReason})`} · it may be the repeat of an order sent again, not the order itself, so nothing is changed`, checkedAt: now };
  const known = stateFromVenue(o);
  if (heldBack(row, o, graceMs, now.getTime())) {
    return { note: `${label} lists this order as ${o.status}, but it was sent again a moment ago and that request may not be listed yet · check again in ${secondsUntilBelievable(row, graceMs, now.getTime())} s`, venueStatus: o.status, checkedAt: now };
  }
  // a word with no name here leaves a state read earlier as it is; an order not read before is now known to exist, and no more
  const state = known ?? (row.state === "sent" ? "unconfirmed" : row.state);
  const why = [o.rejectReason, o.cancelType].filter((w): w is string => w !== null && w !== "UNKNOWN" && w !== "EC_NoError");
  const note = known === null ? `${label} reports this order as "${o.status}", a state HapieCoin has no name for` : why.length > 0 && !isOpenState(state) ? `${label}: ${why.join(" · ")}` : null;
  return { state, venueOrderId: o.orderId, venueStatus: o.status, filledQty: o.filledQty, avgFillPrice: o.avgFillPrice, fee: o.fee, note, lastRow: found.raw, checkedAt: now };
}

/**
 * Asks about an order after each wait until `done` says the answer will do, and gives the last answer. A read that
 * finds nothing, or cannot be made, is tried again after the next wait: an order just taken is not listed at once.
 */
export async function readBack(find: () => Promise<FindOrderAnswer>, sleep: (ms: number) => Promise<void>, waits: readonly number[], done: (answer: FindOrderAnswer) => boolean, clock: () => number = Date.now, budgetMs: number = READ_BACK_BUDGET_MS): Promise<FindOrderAnswer> {
  let last: FindOrderAnswer = { status: "unreadable", reason: "it was not asked" };
  const began = clock();
  for (const [n, wait] of waits.entries()) {
    // the first read is always made; a later one is not begun once the exchange has taken the budget
    if (n > 0 && clock() - began >= budgetMs) break;
    await sleep(wait);
    last = await find();
    if (done(last)) break;
  }
  return last;
}

/**
 * How many whole seconds are left before an order that is not listed may be believed missing: `graceMs` after it was
 * last sent. Zero when that time has passed. An order just taken is not listed at once, and a history can lag, so
 * "not listed" a few seconds after a send is no ground for sending again or for settling.
 */
export function secondsUntilBelievable(row: Pick<VenueOrderRow, "sentAt">, graceMs: number, now: number): number {
  return Math.max(0, Math.ceil((row.sentAt.getTime() + graceMs - now) / 1000));
}

export function toPreviewOrder(r: VenueOrderRow): PreviewOrder {
  return {
    id: r.id,
    accountId: r.accountId,
    venue: r.venue,
    symbol: r.symbol,
    side: r.side,
    qty: r.qty,
    limitPrice: r.limitPrice,
    reduceOnly: r.reduceOnly,
    state: r.state,
    venueOrderId: r.venueOrderId,
    venueStatus: r.venueStatus,
    filledQty: r.filledQty,
    avgFillPrice: r.avgFillPrice,
    fee: r.fee,
    note: r.note,
    attempts: r.attempts,
    realMoney: true,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    sentAt: r.sentAt.toISOString(),
    checkedAt: r.checkedAt === null ? null : r.checkedAt.toISOString(),
  };
}
