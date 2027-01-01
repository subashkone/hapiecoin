// Mock of the single-order routes of a preview exchange (ADR-181, ADR-182): the agreement for a key, the ticket, the
// placement, and Check / Cancel / Send again / Settle, with the API's own sentences. There is no exchange behind it:
// a small book says what "the exchange" would answer, and a test turns its knobs. The sums here are floating point
// on purpose small (this is a stand-in); the API reckons in whole numbers and is tested for it in apps/api.
import { type OrderConsent, PREVIEW_ORDER_MAX_SENDS, type PreviewOrder, type PreviewOrderList, type PreviewOrderTicket, type ReadOnlyAccount, type Venue, isLiveConfirm, orderConsentWords } from "@hapiecoin/schema";
import type { Context, Hono } from "hono";

const LABEL = "CoinSwitch";
/** The venues that have an order port at all. */
const ORDER_VENUES: readonly Venue[] = ["coinswitch"];
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const OPEN: readonly PreviewOrder["state"][] = ["sent", "unconfirmed", "resting"];
export const MOCK_ORDER_LIMITS = { maxPremium: "10", maxPerDay: 10, bandPct: 5 };
export const ORDERS_NOT_ON = `Orders on ${LABEL} are not switched on on this server`;
export const ORDERS_NOT_AGREED = `This key was connected to read the account · agree first that it may place orders on ${LABEL}`;

/** What one account's orders and "exchange" look like; a test sets the knobs. */
export interface MockOrderBook {
  /** Key id → when its owner agreed that it may place orders. */
  consents: Record<string, string>;
  orders: PreviewOrder[];
  /** The market the mock reads for every option; `listed: false` is an option the exchange does not list. */
  market: { listed: boolean; bid: string | null; ask: string | null; mark: string | null; qty: string | null; tick: string };
  /** What the exchange does with a placement: takes it, loses the answer, or refuses it. */
  placeAnswer: "taken" | "lost" | "refused";
  /** What a read of an order finds. */
  findAnswer: "listed" | "absent" | "unreadable";
  /** Whether a cancel closes the order. */
  cancelAnswer: "taken" | "ignored";
  /** Test knobs: a read that fails, and a switch that stops trading. */
  listFails?: { status: 503; message: string };
  ticketFails?: { status: 503; message: string };
  consentFails?: { status: 503; message: string };
  blocked?: string;
  /** How often the ticket was asked for. */
  ticketReads: number;
}

export function newOrderBook(): MockOrderBook {
  return { consents: {}, orders: [], market: { listed: true, bid: "240", ask: "260", mark: "250", qty: "0.01", tick: "5" }, placeAnswer: "taken", findAnswer: "listed", cancelAnswer: "taken", ticketReads: 0 };
}

interface OrderAccount {
  user: { id: string; role: "user" | "admin" };
  readOnlyKeys: ReadOnlyAccount[];
  accountSnapshot: { positions: { symbol: string; side: "buy" | "sell"; size: string }[] };
  orderBook: MockOrderBook;
}

export interface MockOrderDeps<A extends OrderAccount> {
  current: (c: Context) => A | undefined;
  err: (c: Context, status: 400 | 401 | 403 | 404 | 409 | 429 | 503, code: string, message: string) => Response;
  secondFactorRefusal: (c: Context) => Response | null;
  /** The venues this mock server sends single orders to (the API's PREVIEW_ORDER_VENUES), and its two waits. */
  settings: () => { venues: Venue[]; waitMs: number; inFlightMs: number };
}

/** The venues on which `acc` could place single orders: an admin, on a server that names the venue. */
export function orderableFor(acc: OrderAccount, venues: readonly Venue[]): Venue[] {
  return acc.user.role === "admin" ? ORDER_VENUES.filter((v) => venues.includes(v)) : [];
}

const num = (v: number): string => Number(v.toFixed(8)).toString();

/** The exchange's name for an option given by what it is: "BTC-24SEP27-46000-C-USDT". */
export function mockSymbol(asset: string, expiry: string, strike: string, kind: string): string {
  const [y = "", m = "", d = ""] = expiry.split("-");
  return `${asset}-${d}${MONTHS[Number(m) - 1] ?? m}${y.slice(2)}-${Number(strike)}-${kind === "call" ? "C" : "P"}-USDT`;
}

export function registerMockPreviewOrders<A extends OrderAccount>(v1: Hono, deps: MockOrderDeps<A>): void {
  const { err } = deps;
  let made = 0;
  const nowIso = (): string => new Date().toISOString();

  /** The caller when an admin, with the key the request names; or the refusal. */
  const adminOf = (c: Context): A | Response => {
    const acc = deps.current(c);
    if (!acc) return err(c, 401, "UNAUTHENTICATED", "Sign in first");
    return acc.user.role === "admin" ? acc : err(c, 403, "FORBIDDEN", "Admin only");
  };
  const isOn = (): boolean => deps.settings().venues.includes("coinswitch");
  const usedToday = (acc: A): number => {
    const day = nowIso().slice(0, 10);
    return acc.orderBook.orders.filter((o) => o.createdAt.slice(0, 10) === day).length;
  };
  const dayFull = `${MOCK_ORDER_LIMITS.maxPerDay} orders were sent today, the most for one day · the count starts again at 00:00 UTC`;

  /** What the order would be, and why it would not be sent (the order of the API's locks). */
  function terms(acc: A, keyId: string, side: "buy" | "sell", symbol: string | null, name: string, price: string | null): Omit<PreviewOrderTicket, "accountId" | "venue" | "side" | "readAt" | "realMoney"> {
    const m = acc.orderBook.market;
    const listed = m.listed && symbol !== null;
    const qty = listed ? m.qty : null;
    const near = side === "buy" ? m.ask : m.bid;
    const ref = !listed ? null : near !== null ? { price: near, from: side === "buy" ? ("best ask" as const) : ("best bid" as const) } : m.mark !== null ? { price: m.mark, from: "mark" as const } : null;
    const bound = ref === null ? null : { price: num(Number(ref.price) * (side === "buy" ? 1.05 : 0.95)), from: ref.from };
    const cost = price !== null && qty !== null ? num(Number(price) * Number(qty)) : null;
    const agreed = acc.orderBook.consents[keyId] !== undefined;
    let refusal: string | null = null;
    if (!agreed) refusal = ORDERS_NOT_AGREED;
    else if (acc.orderBook.blocked) refusal = acc.orderBook.blocked;
    else if (usedToday(acc) >= MOCK_ORDER_LIMITS.maxPerDay) refusal = dayFull;
    else if (!listed) refusal = `${name} is not an option ${LABEL} lists for trading right now`;
    else if (qty === null) refusal = `${LABEL}'s list gives no smallest order size for ${name}, so no order is sent`;
    else if (price !== null) {
      if (Math.abs(Number(price) / Number(m.tick) - Math.round(Number(price) / Number(m.tick))) > 1e-9) refusal = `${price} is not on the price step of ${name} (${m.tick})`;
      else if (ref === null || bound === null) refusal = `${LABEL} shows no price for ${name} right now, so a ${side} cannot be checked and is not sent`;
      else if (side === "buy" && Number(price) > Number(bound.price)) refusal = `${price} is more than 5 % above the ${ref.from} (${ref.price}) · a buy is not sent that far above the market`;
      else if (side === "sell" && Number(price) < Number(bound.price)) refusal = `${price} is more than 5 % below the ${ref.from} (${ref.price}) · a sell is not sent that far below the market`;
      else if (side === "buy" && cost !== null && Number(cost) > Number(MOCK_ORDER_LIMITS.maxPremium)) refusal = `This order would cost ${cost} USDT, above the limit of ${MOCK_ORDER_LIMITS.maxPremium} USDT for one order`;
    }
    return {
      symbol: listed ? symbol : null,
      qty,
      sizeAsset: listed && symbol !== null ? (symbol.split("-")[0] ?? null) : null,
      quoteAsset: listed ? "USDT" : null,
      bid: listed ? m.bid : null,
      ask: listed ? m.ask : null,
      mark: listed ? m.mark : null,
      price,
      tick: listed && (price !== null || ref !== null) ? m.tick : null,
      bound,
      cost,
      limits: { ...MOCK_ORDER_LIMITS, usedToday: usedToday(acc) },
      agreed,
      refusal,
    };
  }

  const waitLeft = (o: PreviewOrder): number => Math.max(0, Math.ceil((Date.parse(o.sentAt) + deps.settings().waitMs - Date.now()) / 1000));
  const inFlight = (o: PreviewOrder): boolean => o.state === "sent" && Date.now() - Date.parse(o.sentAt) < deps.settings().inFlightMs;
  const touch = (o: PreviewOrder, patch: Partial<PreviewOrder>): PreviewOrder => Object.assign(o, patch, { updatedAt: nowIso() });

  // ---- the agreement for a key (HC-SH-157, HC-SH-158) -------------------------------------------------------------
  const consentOf = (acc: A, key: ReadOnlyAccount): OrderConsent => ({ accountId: key.id, venue: key.venue, possible: isOn(), agreedAt: acc.orderBook.consents[key.id] ?? null, words: orderConsentWords(LABEL) });
  const keyOf = (c: Context, acc: A, id: string | undefined): ReadOnlyAccount | Response => acc.readOnlyKeys.find((k) => k.id === id) ?? err(c, 404, "NOT_FOUND", "Connected exchange not found");

  v1.get("/credentials/:id/order-consent", (c) => {
    const acc = adminOf(c);
    if (acc instanceof Response) return acc;
    const key = keyOf(c, acc, c.req.param("id"));
    if (key instanceof Response) return key;
    if (acc.orderBook.consentFails) return err(c, acc.orderBook.consentFails.status, "UNAVAILABLE", acc.orderBook.consentFails.message);
    return c.json(consentOf(acc, key));
  });
  v1.post("/credentials/:id/order-consent", async (c) => {
    const acc = adminOf(c);
    if (acc instanceof Response) return acc;
    const key = keyOf(c, acc, c.req.param("id"));
    if (key instanceof Response) return key;
    if (!isOn()) return err(c, 409, "CONFLICT", ORDERS_NOT_ON);
    const body = await c.req.json<{ confirm?: string }>();
    if (!isLiveConfirm(body.confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order");
    const refused = deps.secondFactorRefusal(c);
    if (refused) return refused;
    acc.orderBook.consents[key.id] = nowIso();
    return c.json(consentOf(acc, key));
  });
  v1.delete("/credentials/:id/order-consent", (c) => {
    const acc = adminOf(c);
    if (acc instanceof Response) return acc;
    const key = keyOf(c, acc, c.req.param("id"));
    if (key instanceof Response) return key;
    const open = acc.orderBook.orders.filter((o) => o.accountId === key.id && OPEN.includes(o.state)).length;
    if (open > 0) return err(c, 409, "CONFLICT", `${open === 1 ? "An order" : `${open} orders`} sent through this key may still be open · check or cancel ${open === 1 ? "it" : "them"} first`);
    delete acc.orderBook.consents[key.id];
    return c.json(consentOf(acc, key));
  });

  // ---- the list and the ticket (HC-TR-366, HC-TR-369) -------------------------------------------------------------
  v1.get("/preview-orders", (c) => {
    const acc = adminOf(c);
    if (acc instanceof Response) return acc;
    if (acc.orderBook.listFails) return err(c, acc.orderBook.listFails.status, "UNAVAILABLE", acc.orderBook.listFails.message);
    const { waitMs, inFlightMs } = deps.settings();
    const list: PreviewOrderList = { items: [...acc.orderBook.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), realMoney: true, limits: { maxPremium: MOCK_ORDER_LIMITS.maxPremium, maxPerDay: MOCK_ORDER_LIMITS.maxPerDay, usedToday: usedToday(acc), waitMs, inFlightMs } };
    return c.json(list);
  });
  v1.get("/preview-orders/ticket", (c) => {
    const acc = adminOf(c);
    if (acc instanceof Response) return acc;
    const q = c.req.query();
    const key = keyOf(c, acc, q["accountId"]);
    if (key instanceof Response) return key;
    if (!isOn()) return err(c, 409, "CONFLICT", ORDERS_NOT_ON);
    const side = q["side"] === "sell" ? "sell" : "buy";
    const parts = q["asset"] && q["expiry"] && q["strike"] && q["kind"] ? mockSymbol(q["asset"], q["expiry"], q["strike"], q["kind"]) : null;
    const symbol = q["symbol"] ?? parts;
    if (symbol === null) return err(c, 400, "BAD_REQUEST", "Name the option: its symbol, or its coin, expiry, strike and kind");
    acc.orderBook.ticketReads += 1;
    if (acc.orderBook.ticketFails) return err(c, acc.orderBook.ticketFails.status, "UNAVAILABLE", acc.orderBook.ticketFails.message);
    const name = acc.orderBook.market.listed ? symbol : (q["symbol"] ?? `${q["asset"]} ${q["expiry"]} ${q["strike"]} ${q["kind"]}`);
    const ticket: PreviewOrderTicket = { accountId: key.id, venue: key.venue, side, ...terms(acc, key.id, side, symbol, name, q["price"] ?? null), realMoney: true, readAt: nowIso() };
    return c.json(ticket);
  });

  // ---- one order (HC-TR-365 to HC-TR-368) -------------------------------------------------------------------------
  const requests = new Map<string, string>(); // user:name -> order id
  v1.post("/preview-orders", async (c) => {
    const acc = adminOf(c);
    if (acc instanceof Response) return acc;
    const body = await c.req.json<{ accountId?: string; symbol?: string; side?: "buy" | "sell"; price?: string; idempotencyKey?: string; confirm?: string }>();
    const key = keyOf(c, acc, body.accountId);
    if (key instanceof Response) return key;
    if (!isOn()) return err(c, 409, "CONFLICT", ORDERS_NOT_ON);
    if (!body.symbol || !body.price || !body.idempotencyKey || (body.side !== "buy" && body.side !== "sell")) return err(c, 400, "VALIDATION", "symbol, side, price and idempotencyKey are required");
    const same = acc.orderBook.orders.find((o) => o.id === requests.get(`${acc.user.id}:${body.idempotencyKey}`));
    if (same) {
      const sameOrder = same.accountId === key.id && same.symbol === body.symbol && same.side === body.side && Number(same.limitPrice) === Number(body.price);
      return sameOrder ? c.json(same, 200) : err(c, 409, "CONFLICT", "This request's name was already used for another order · a new order needs a name of its own");
    }
    const t = terms(acc, key.id, body.side, body.symbol, body.symbol, body.price);
    if (!t.agreed) return err(c, 409, "CONFLICT", ORDERS_NOT_AGREED);
    if (acc.orderBook.blocked) return err(c, 409, "CONFLICT", acc.orderBook.blocked);
    if (!isLiveConfirm(body.confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order");
    if (t.refusal !== null) return err(c, t.refusal === dayFull ? 409 : 400, t.refusal === dayFull ? "CONFLICT" : "BAD_REQUEST", t.refusal);
    const qty = t.qty ?? "0";
    if (body.side === "sell") {
      const held = acc.accountSnapshot.positions.find((p) => p.symbol === body.symbol && p.side === "buy")?.size;
      if (held === undefined || Number(held) < Number(qty)) return err(c, 409, "CONFLICT", `The account holds no bought ${body.symbol} of that size · a sell here only closes what the account holds`);
    }
    const at = nowIso();
    const m = acc.orderBook.market;
    const order: PreviewOrder = { id: `hc_mock_${(made += 1)}`, accountId: key.id, venue: key.venue, symbol: body.symbol, side: body.side, qty, limitPrice: num(Number(body.price)), reduceOnly: body.side === "sell", state: "unconfirmed", venueOrderId: null, venueStatus: null, filledQty: null, avgFillPrice: null, fee: null, note: null, attempts: 1, realMoney: true, createdAt: at, updatedAt: at, sentAt: at, checkedAt: null };
    const answer = acc.orderBook.placeAnswer;
    if (answer === "refused") Object.assign(order, { state: "refused", note: "Insufficient available balance" });
    else if (answer === "lost") order.note = `${LABEL} did not answer in time · it is not listed yet · check again in a moment`;
    else {
      const crosses = body.side === "buy" ? m.ask !== null && Number(body.price) >= Number(m.ask) : m.bid !== null && Number(body.price) <= Number(m.bid);
      Object.assign(order, crosses ? { state: "filled", venueStatus: "Filled", filledQty: qty, avgFillPrice: body.side === "buy" ? m.ask : m.bid, fee: "0.0001" } : { state: "resting", venueStatus: "New", filledQty: "0" }, { venueOrderId: `cs-mock-${made}`, checkedAt: at });
    }
    acc.orderBook.orders.push(order);
    requests.set(`${acc.user.id}:${body.idempotencyKey}`, order.id);
    return c.json(order, 201);
  });

  /** The caller's own order on a server that sends orders; or the refusal. */
  const orderOf = (c: Context): { acc: A; order: PreviewOrder } | Response => {
    const acc = adminOf(c);
    if (acc instanceof Response) return acc;
    const order = acc.orderBook.orders.find((o) => o.id === c.req.param("id"));
    if (!order) return err(c, 404, "NOT_FOUND", "Order not found");
    return isOn() ? { acc, order } : err(c, 409, "CONFLICT", ORDERS_NOT_ON);
  };
  const ON_ITS_WAY = `A request for this order is on its way to ${LABEL} · look again in a moment`;
  const listedNow = (o: PreviewOrder): Partial<PreviewOrder> => (o.state === "sent" || o.state === "unconfirmed" ? { state: "resting", venueStatus: "New", filledQty: "0", venueOrderId: o.venueOrderId ?? `cs-${o.id}`, note: null, checkedAt: nowIso() } : { checkedAt: nowIso() });

  v1.post("/preview-orders/:id/check", (c) => {
    const found = orderOf(c);
    if (found instanceof Response) return found;
    const { acc, order } = found;
    if (inFlight(order)) return err(c, 409, "CONFLICT", ON_ITS_WAY);
    const read = acc.orderBook.findAnswer;
    if (read === "unreadable") return err(c, 503, "UNAVAILABLE", `${LABEL} could not be asked about this order: it did not answer · nothing is changed`);
    if (read === "listed") return c.json(touch(order, listedNow(order)));
    const note = order.state === "resting" ? `${LABEL} lists this order no more · look in ${LABEL}'s own app; if it is closed there, settle it here` : `${LABEL} does not list this order · if ${LABEL}'s own app does not show it either, mark it as not placed, or send it again`;
    return c.json(touch(order, OPEN.includes(order.state) ? { note, checkedAt: nowIso() } : { checkedAt: nowIso() }));
  });
  v1.post("/preview-orders/:id/cancel", (c) => {
    const found = orderOf(c);
    if (found instanceof Response) return found;
    const { acc, order } = found;
    if (!OPEN.includes(order.state)) return err(c, 409, "CONFLICT", "This order is closed · there is nothing to cancel");
    if (order.accountId === null || acc.orderBook.consents[order.accountId] === undefined) return err(c, 409, "CONFLICT", ORDERS_NOT_AGREED);
    if (inFlight(order)) return err(c, 409, "CONFLICT", ON_ITS_WAY);
    if (acc.orderBook.cancelAnswer === "ignored") return c.json(touch(order, { note: `A cancel was sent and ${LABEL} took it · ${LABEL} still lists the order as open · check again in a moment`, checkedAt: nowIso() }));
    return c.json(touch(order, { state: "cancelled", venueStatus: "Cancelled", note: null, checkedAt: nowIso() }));
  });
  v1.post("/preview-orders/:id/send-again", async (c) => {
    const found = orderOf(c);
    if (found instanceof Response) return found;
    const { acc, order } = found;
    const body = await c.req.json<{ confirm?: string }>();
    if (order.state !== "sent" && order.state !== "unconfirmed") return err(c, 409, "CONFLICT", "Only an order that is not confirmed can be sent again");
    if (inFlight(order)) return err(c, 409, "CONFLICT", ON_ITS_WAY);
    if (acc.orderBook.blocked) return err(c, 409, "CONFLICT", acc.orderBook.blocked);
    if (!isLiveConfirm(body.confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order");
    if (order.attempts >= PREVIEW_ORDER_MAX_SENDS) return err(c, 409, "CONFLICT", `This order was sent ${order.attempts} times, the most for one order · look in ${LABEL}'s own app, then mark it as not placed`);
    const wait = Math.ceil(deps.settings().waitMs / 1000);
    if (waitLeft(order) > 0) return err(c, 409, "CONFLICT", `This order was sent less than ${wait} seconds ago, and an order just sent may not be listed yet · it can be sent again in ${waitLeft(order)} s`);
    const read = acc.orderBook.findAnswer;
    if (read === "unreadable") return err(c, 503, "UNAVAILABLE", `${LABEL} could not be asked whether it holds this order: it did not answer · it is not sent again`);
    if (read === "listed") return c.json(touch(order, { ...listedNow(order), note: `Not sent again: ${LABEL} lists this order` }));
    const sent = nowIso();
    // sent again under the same id: the exchange takes it unless a test says its answer is lost once more
    return c.json(touch(order, acc.orderBook.placeAnswer === "taken" ? { state: "resting", venueStatus: "New", filledQty: "0", venueOrderId: `cs-${order.id}`, note: null, attempts: order.attempts + 1, sentAt: sent, checkedAt: sent } : { state: "unconfirmed", attempts: order.attempts + 1, sentAt: sent, note: `${LABEL} did not answer in time · it is not listed yet · check again in a moment` }));
  });
  v1.post("/preview-orders/:id/settle", (c) => {
    const found = orderOf(c);
    if (found instanceof Response) return found;
    const { acc, order } = found;
    if (!OPEN.includes(order.state)) return err(c, 409, "CONFLICT", "This order is closed · there is nothing to settle");
    if (inFlight(order)) return err(c, 409, "CONFLICT", ON_ITS_WAY);
    const wait = Math.ceil(deps.settings().waitMs / 1000);
    if (waitLeft(order) > 0) return err(c, 409, "CONFLICT", `This order was sent less than ${wait} seconds ago, and an order just sent may not be listed yet · it can be settled in ${waitLeft(order)} s`);
    const read = acc.orderBook.findAnswer;
    if (read === "unreadable") return err(c, 503, "UNAVAILABLE", `${LABEL} could not be asked about this order: it did not answer · it is not settled on a guess`);
    if (read === "listed") {
      touch(order, listedNow(order));
      return err(c, 409, "CONFLICT", `${LABEL} lists this order (${order.venueStatus ?? "New"}) · it is shown as it stands, not settled`);
    }
    const state = order.state === "resting" ? ("unlisted" as const) : ("not_placed" as const);
    return c.json(touch(order, { state, note: state === "unlisted" ? `Settled by its owner: ${LABEL} listed it as open before and lists it no more. How it closed is not known here` : `Settled by its owner: ${LABEL} listed no such order when asked`, checkedAt: nowIso() }));
  });
}
