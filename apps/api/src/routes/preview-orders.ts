/**
 * Single orders on a preview exchange (ADR-181; HC-TR-365 to HC-TR-368, HC-SH-157): an admin's own orders of the
 * smallest size on an exchange HapieCoin does not trade strategies on (CoinSwitch), and the agreement that lets a
 * key connected to READ an account be used for them.
 *
 * EVERY ORDER HERE IS FOR REAL MONEY: the exchange has no test environment. That is why nothing is sent unless every
 * lock holds, each refusing before the next is looked at:
 *   1. PREVIEW_ORDER_VENUES names the exchange on this server (no order port exists otherwise);
 *   2. the user is an admin;
 *   3. the key's owner agreed that THIS key may place orders, and it is still that key;
 *   4. neither the operator's switch (TRADING_DISABLED) nor the account's own is on;
 *   5. the typed word;
 *   6. the order rate limit, and the number of orders a day;
 *   7 to 11. the exchange's own list and prices allow it (`checkOrder`): the option is listed, the size is the
 *      smallest order, the price is on its step, a buy is not above the market and costs at most the limit;
 *   12. a sell only closes: the account, read in the same request, holds at least that much bought. A read that
 *       fails refuses.
 * A row is written before a request goes out, under the id the exchange will know the order by. What became of the
 * order is only ever what the exchange was read to say; an order it does not list is settled by its owner, never by
 * the server, and not before a while has passed since it was sent (`PREVIEW_ORDER_GRACE_MS`).
 * Three more things keep a row true to its order:
 *  - a row is changed only over the version it was read at. A request that has not sent anything yet and finds the
 *    order changed is refused (409): it decided on what is no longer true, and cannot send a second time. A request
 *    that HAS sent something is never refused that way: what it learnt is written over the row as it now stands, and
 *    it answers that row. What a read learnt is never written over what a read that began later learnt. And no
 *    request is begun for an order while another one's is on its way: looked at when a check, a settling or a send
 *    again begins, and just before a cancel leaves. It is a look, not a lock;
 *  - an order is followed only with the key it was sent through: a key connected again under the same name is
 *    another key (perhaps of another account), and is neither accepted while an order is open nor used for one;
 *  - a placement names itself (`idempotencyKey`): the same request sent twice answers the first order.
 * Nothing here touches Delta Exchange India's order path, `strategy_orders`, or `dataOnlyReason`.
 */
import { ApiError, Id, OrderConsent, PREVIEW_ORDER_OPEN_STATES, PreviewOrder, PreviewOrderConfirm, PreviewOrderList, PreviewOrderPlace, PreviewOrderTicket, PreviewOrderTicketQuery, type Venue, compareDecimal, isPositiveDecimal, orderConsentWords } from "@hapiecoin/schema";
import { AccountReadError, type AccountCredentials, type FindOrderAnswer, type Instrument, type PlaceOrderAnswer, type Quote, type VenueOrderPort, canonDecimal, getVenueCore } from "@hapiecoin/venues";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Context } from "hono";
import { accountReaderOfUser } from "../account-read.js";
import { auditFrom } from "../audit.js";
import { brokerCredentials, brokers, venueOrderConsents, venueOrders } from "../db/schema.js";
import { CANCEL_READ_BACK_WAITS_MS, IN_FLIGHT_MS, MAX_ORDER_ATTEMPTS, type OrderPatch, READ_BACK_WAITS_MS, type VenueOrderRow, checkOrder, foundPatch, heldBack, inFlight, isOpenState, mayBeRepeat, orderPortOfUser, readBack, readSince, secondsUntilBelievable, stateFromVenue, ticketTerms, toPreviewOrder } from "../preview-orders.js";
import { type AppEnv, type SessionUser, currentUser } from "../security/context.js";
import { errors } from "../security/errors.js";
import { requireAdmin } from "../security/guards.js";
import { orderRateLimit } from "../security/rate-limit.js";
import { requireSecondFactor } from "../security/second-factor.js";
import { requireLiveConfirm, tradingBlockedReason, unsealKey } from "./live-exec.js";
import { type AppDeps, cookieAuth, errorResponses, errorMessage, jsonContent, newId } from "./shared.js";

const IdParam = z.object({ id: Id });
type KeyRow = typeof brokerCredentials.$inferSelect;
type Ctx = Context<AppEnv, string>;

const found = (a: FindOrderAnswer): a is Extract<FindOrderAnswer, { status: "found" }> => a.status === "found";

export function registerPreviewOrderRoutes(app: OpenAPIHono<AppEnv>, deps: AppDeps): void {
  const admin = requireAdmin(deps.sessions); // lock 2, before anything is read
  const limiter = orderRateLimit(deps.rateStore, { windowMs: 60_000, max: deps.config.orderRateMaxPerMin });
  /** The order rate limit, taken inside the handler so that it is the sixth lock and not the first. */
  const rateLimit = (c: Ctx): Promise<void> => Promise.resolve(limiter(c, () => Promise.resolve())).then(() => undefined);
  /** The wait between two reads of an order, looked up on each call so that a test can pass its own. */
  const sleep = (ms: number): Promise<void> => (deps.previewOrderSleep ?? ((wait: number) => new Promise<void>((r) => setTimeout(r, wait))))(ms);
  const labelOf = (venue: string): string => getVenueCore(venue).label;

  /** The caller's own key and the venue of its exchange. */
  async function keyOf(me: SessionUser, id: string): Promise<{ key: KeyRow; venue: Venue }> {
    const [row] = await deps.db
      .select({ key: brokerCredentials, venue: brokers.venue })
      .from(brokerCredentials)
      .innerJoin(brokers, eq(brokerCredentials.brokerId, brokers.id))
      .where(and(eq(brokerCredentials.userId, me.id), eq(brokerCredentials.id, id)))
      .limit(1);
    if (!row) throw errors.notFound("Connected exchange");
    return row;
  }

  /** Locks 1 and 2: the order port this caller may use on the venue, or the refusal. */
  function portOf(me: SessionUser, venue: string): VenueOrderPort {
    const port = orderPortOfUser(deps, me, venue);
    if (port === null) throw errors.conflict(`Orders on ${labelOf(venue)} are not switched on on this server`);
    return port;
  }

  /** When the key's owner agreed that this key may place orders; null when they did not, or agreed for a key since replaced. */
  async function agreedAt(key: KeyRow): Promise<Date | null> {
    const [row] = await deps.db.select().from(venueOrderConsents).where(eq(venueOrderConsents.credentialId, key.id)).limit(1);
    return row !== undefined && row.userId === key.userId && row.keyConnectedAt.getTime() === key.connectedAt.getTime() ? row.agreedAt : null;
  }

  const notAgreed = (venue: string): string => `This key was connected to read the account · agree first that it may place orders on ${labelOf(venue)}`;
  const dayFull = (max: number): string => `${max} orders were sent today, the most for one day · the count starts again at 00:00 UTC`;

  /** Lock 3. */
  async function requireAgreed(key: KeyRow, venue: string): Promise<void> {
    if ((await agreedAt(key)) === null) throw errors.conflict(notAgreed(venue));
  }

  /** The caller's own order. */
  async function orderOf(me: SessionUser, id: string): Promise<VenueOrderRow> {
    const [row] = await deps.db.select().from(venueOrders).where(and(eq(venueOrders.userId, me.id), eq(venueOrders.id, id))).limit(1);
    if (!row) throw errors.notFound("Order");
    return row;
  }

  /**
   * The key an order went through, opened for this call; refused when the key is gone, or is no longer THAT key: a
   * key connected again under the same name may belong to another account, where the order does not exist, and a
   * read there would say "not listed" of an order that rests.
   */
  async function keyOfOrder(me: SessionUser, row: VenueOrderRow): Promise<{ key: KeyRow; creds: AccountCredentials }> {
    if (row.accountId === null) throw errors.conflict("The key this order went through is no longer connected · look at the order in the exchange's own app");
    const { key } = await keyOf(me, row.accountId);
    if (key.connectedAt.getTime() !== row.keyConnectedAt.getTime()) throw errors.conflict("The key this order went through was connected again since · the order can no longer be followed from HapieCoin · look at it in the exchange's own app");
    return { key, creds: await unsealKey(deps, me, key.brokerId, key) };
  }

  /** One write over the version a row was read at; undefined when another request changed the row meanwhile. */
  async function writeOver(row: VenueOrderRow, patch: OrderPatch): Promise<VenueOrderRow | undefined> {
    const [next] = await deps.db
      .update(venueOrders)
      .set({ ...patch, version: row.version + 1, updatedAt: new Date() })
      .where(and(eq(venueOrders.id, row.id), eq(venueOrders.version, row.version)))
      .returning();
    return next;
  }

  /**
   * A change DECIDED before anything was sent (a claim to send again, a settling): written over the version it was
   * decided on, and no other. When another request changed the order meanwhile nothing is written and this one is
   * refused: it decided on what is no longer true.
   */
  async function save(row: VenueOrderRow, patch: OrderPatch): Promise<VenueOrderRow> {
    const next = await writeOver(row, patch);
    if (!next) throw errors.conflict("This order was changed by another request while this one was at work · look at it again");
    return next;
  }

  /**
   * What was LEARNT of an order (an answer to a request that left, a read of the exchange): never answered with a
   * refusal. `learn` says what the row becomes given the row as it now stands, or null to leave it; when another
   * request changed the row meanwhile it is asked again about the fresh row. The row as it stands is given back
   * either way. Were the row changed five times over while this was tried, it gives up with an error in the log: the
   * row then holds what those other requests read, which is no older.
   */
  async function book(row: VenueOrderRow, learn: (fresh: VenueOrderRow) => OrderPatch | null): Promise<VenueOrderRow> {
    let current = row;
    for (let tries = 0; tries < 5; tries += 1) {
      const patch = learn(current);
      if (patch === null) return current;
      const next = await writeOver(current, patch);
      if (next) return next;
      const [fresh] = await deps.db.select().from(venueOrders).where(eq(venueOrders.id, row.id)).limit(1);
      if (!fresh) throw new Error("order row vanished");
      current = fresh;
    }
    deps.logger.error({ orderId: row.id }, "preview order: what was learnt could not be written over five changes of the row");
    return current;
  }

  const graceMs = (): number => deps.config.previewOrders.graceMs;
  /**
   * What a row becomes when the exchange lists the order, given the row as it now stands; nothing when the row was
   * read since by a read that began after this one (`began`): an older reading is never written over a newer one.
   */
  const listedAs = (read: Extract<FindOrderAnswer, { status: "found" }>, label: string, began: Date) => (fresh: VenueOrderRow): OrderPatch | null => (readSince(fresh, began) ? null : foundPatch(fresh, read, label, began, graceMs()));

  /** Refuses while an order that is not listed may simply not be listed YET: `PREVIEW_ORDER_GRACE_MS` after it was last sent. */
  function requireBelievable(row: VenueOrderRow, what: string): void {
    const left = secondsUntilBelievable(row, graceMs(), Date.now());
    if (left > 0) throw errors.conflict(`This order was sent less than ${Math.ceil(graceMs() / 1000)} seconds ago, and an order just sent may not be listed yet · ${what} in ${left} s`);
  }

  /** Refuses while a request for the order is on its way: what it will say is not known yet, and nothing is done over its head. */
  function requireLanded(row: VenueOrderRow): void {
    if (inFlight(row, Date.now())) throw errors.conflict(`A request for this order is on its way to ${labelOf(row.venue)} · look again in a moment`);
  }

  const startOfUtcDay = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  async function usedToday(userId: string, now: Date): Promise<number> {
    const [row] = await deps.db
      .select({ n: sql<number>`count(*)::int` })
      .from(venueOrders)
      .where(and(eq(venueOrders.userId, userId), gte(venueOrders.createdAt, startOfUtcDay(now))));
    return row?.n ?? 0;
  }

  /**
   * Locks 7 to 12 for one order, from the exchange's list and prices read now and, for a sell, the account read now.
   * Gives the size the order has. Nothing is sent to the order port here.
   */
  async function vet(me: SessionUser, venue: Venue, creds: AccountCredentials, order: { symbol: string; side: "buy" | "sell"; price: string }): Promise<string> {
    const label = labelOf(venue);
    const market = deps.venueRestFor?.(venue) ?? null;
    if (market === null) throw errors.unavailable(`${label}'s prices are not read on this server, so the order cannot be checked and is not sent`);
    let instrument: Instrument | undefined;
    let quote: Quote | undefined;
    try {
      instrument = (await market.products()).find((i) => i.symbol === order.symbol);
      if (instrument !== undefined) quote = (await market.tickers(instrument.underlying)).find((q) => q.symbol === order.symbol);
    } catch (e) {
      deps.logger.warn({ err: errorMessage(e), userId: me.id, venue, symbol: order.symbol }, "order not sent: the market could not be read");
      throw errors.unavailable(`${label}'s list and prices could not be read, so the order cannot be checked and is not sent · try again in a moment`);
    }
    const check = checkOrder({ label, symbol: order.symbol, side: order.side, price: order.price, instrument, quote, limits: deps.config.previewOrders });
    if (!check.ok) throw errors.badRequest(check.message);
    if (order.side === "sell") {
      // lock 12: a sell only closes what the account holds, as the exchange says in this same request
      const reader = accountReaderOfUser(deps, me, venue);
      if (reader === null) throw errors.conflict(`${label} accounts are not read on HapieCoin right now, so a sell cannot be checked and is not sent`);
      let held: string | undefined;
      try {
        held = (await reader.getPositions(creds)).find((p) => p.symbol === order.symbol && p.side === "buy")?.size;
      } catch (e) {
        if (!(e instanceof AccountReadError)) throw e;
        deps.logger.warn({ kind: e.kind, reason: e.message, fields: e.fields, userId: me.id, venue }, "order not sent: the positions could not be read");
        throw errors.unavailable(`${e.message} · the position could not be read, so a sell is not sent`);
      }
      if (held === undefined || !isPositiveDecimal(held) || compareDecimal(held, check.qty) < 0) throw errors.conflict(`The account holds no bought ${order.symbol} of that size · a sell here only closes what the account holds`);
    }
    return check.qty;
  }

  /**
   * What a row becomes after its request went out, and after the reads that follow. Only an outright refusal of the
   * FIRST request closes the row without a read: nothing was taken, so no order can exist. Every other answer books
   * "not confirmed" and the order is read back; what is not found stays not confirmed.
   */
  async function afterPlacement(row: VenueOrderRow, answer: PlaceOrderAnswer, port: VenueOrderPort, creds: AccountCredentials): Promise<VenueOrderRow> {
    const label = labelOf(row.venue);
    // the answer is booked only over a row that still says "sent": were it changed meanwhile, that was a read of the exchange, and stands
    const stillSent = (patch: OrderPatch) => (fresh: VenueOrderRow): OrderPatch | null => (fresh.state === "sent" ? patch : null);
    if (answer.status === "refused" && !answer.repeat) {
      // a refusal of an order sent AGAIN says nothing of the first request, which stays not confirmed until its owner settles it
      if (row.attempts > 1) return book(row, stillSent({ state: "unconfirmed", note: `Sent again and refused: ${answer.message} · the first request is still not confirmed` }));
      return book(row, stillSent({ state: "refused", note: answer.message }));
    }
    const heard = answer.status === "accepted" ? `${label} took the order` : answer.status === "refused" ? `${label} says it already holds an order under this id` : answer.reason;
    let next = await book(row, stillSent({ state: "unconfirmed", note: heard, ...(answer.status === "accepted" && answer.venueOrderId !== null ? { venueOrderId: answer.venueOrderId } : {}) }));
    // the moment the last read began: what it learnt is as old as that
    let began = new Date();
    const ask = (): Promise<FindOrderAnswer> => {
      began = new Date();
      return port.find(creds, { symbol: row.symbol, clientOrderId: row.id });
    };
    // no answer yet: a rejected row that may be the repeat of an order sent again, and a row that is held back. The order itself may still come to be listed
    const read = await readBack(ask, sleep, READ_BACK_WAITS_MS, (a) => found(a) && !mayBeRepeat(next, a.order) && !heldBack(next, a.order, graceMs(), Date.now()));
    const unconfirmed = (patch: OrderPatch) => (fresh: VenueOrderRow): OrderPatch | null => (fresh.state === "unconfirmed" && !readSince(fresh, began) ? patch : null);
    if (found(read)) next = await book(next, listedAs(read, label, began));
    else if (read.status === "absent") next = await book(next, unconfirmed({ note: `${heard} · it is not listed yet · check again in a moment`, checkedAt: began }));
    else next = await book(next, unconfirmed({ note: `${heard} · it could not be read back: ${read.reason} · check again in a moment` }));
    return next;
  }

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/preview-orders",
      tags: ["preview-orders"],
      summary: "Your single orders on a preview exchange, newest first, and the limits on them; every one is for real money (HC-TR-366)",
      security: cookieAuth,
      middleware: admin,
      responses: { 200: jsonContent(PreviewOrderList, "Orders"), 401: errorResponses[401], 403: errorResponses[403] },
    }),
    async (c) => {
      const me = currentUser(c);
      // every order that may still be at the exchange, however old, and the newest of the rest
      const open = await deps.db.select().from(venueOrders).where(and(eq(venueOrders.userId, me.id), inArray(venueOrders.state, [...PREVIEW_ORDER_OPEN_STATES]))).orderBy(desc(venueOrders.createdAt));
      const newest = await deps.db.select().from(venueOrders).where(eq(venueOrders.userId, me.id)).orderBy(desc(venueOrders.createdAt)).limit(50);
      const rows = [...open, ...newest.filter((r) => !open.some((o) => o.id === r.id))].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      const limits = { maxPremium: String(deps.config.previewOrders.maxPremium), maxPerDay: deps.config.previewOrders.maxPerDay, usedToday: await usedToday(me.id, new Date()), waitMs: graceMs(), inFlightMs: IN_FLIGHT_MS };
      return c.json({ items: rows.map(toPreviewOrder), realMoney: true as const, limits }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/preview-orders/ticket",
      tags: ["preview-orders"],
      summary: "What one order would be before it is sent: its size, price step, the market as the server reads it, how far from it the price may be, the cost, and the refusal a placement would get. Sends nothing and reads no account (HC-TR-369)",
      security: cookieAuth,
      middleware: admin,
      request: { query: PreviewOrderTicketQuery },
      responses: { 200: jsonContent(PreviewOrderTicket, "The order as it would be checked"), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 503: jsonContent(ApiError, "The exchange's list and prices could not be read") },
    }),
    async (c) => {
      const me = currentUser(c);
      const q = c.req.valid("query");
      const { key, venue } = await keyOf(me, q.accountId);
      portOf(me, venue); // locks 1 and 2: nothing is said of an order where none can be sent
      const label = labelOf(venue);
      const { symbol, asset, expiry, strike, kind } = q;
      const parts = asset !== undefined && expiry !== undefined && strike !== undefined && kind !== undefined ? { asset, expiry, strike, kind } : null;
      if (symbol === undefined && parts === null) throw errors.badRequest("Name the option: its symbol, or its coin, expiry, strike and kind");
      const market = deps.venueRestFor?.(venue) ?? null;
      if (market === null) throw errors.unavailable(`${label}'s prices are not read on this server, so an order cannot be checked`);
      let instrument: Instrument | undefined;
      let quote: Quote | undefined;
      try {
        const list = await market.products();
        // by the exchange's own name, or by what the option is: the strike is one the exchange lists for that expiry, or there is no option (ADR-006)
        instrument = symbol !== undefined ? list.find((i) => i.symbol === symbol) : list.find((i) => parts !== null && i.underlying === parts.asset && i.expiryDate === parts.expiry && i.kind === parts.kind && i.strike !== null && compareDecimal(i.strike, parts.strike) === 0);
        const found = instrument;
        if (found !== undefined) quote = (await market.tickers(found.underlying)).find((x) => x.symbol === found.symbol);
      } catch (e) {
        deps.logger.warn({ err: errorMessage(e), userId: me.id, venue }, "order ticket: the market could not be read");
        throw errors.unavailable(`${label}'s list and prices could not be read, so an order cannot be checked · try again in a moment`);
      }
      const now = new Date();
      const limits = deps.config.previewOrders;
      const named = instrument?.symbol ?? symbol ?? (parts === null ? "" : `${parts.asset} ${parts.expiry} ${parts.strike} ${parts.kind}`);
      const terms = ticketTerms({ label, symbol: named, side: q.side, price: q.price === undefined ? null : canonDecimal(q.price), instrument, quote, limits });
      const agreed = (await agreedAt(key)) !== null;
      const used = await usedToday(me.id, now);
      // the locks in the order a placement meets them (3, 4, 6, then 7 to 11); the first that would stop it is the one named
      const refusal = !agreed ? notAgreed(venue) : ((await tradingBlockedReason(deps, me)) ?? (used >= limits.maxPerDay ? dayFull(limits.maxPerDay) : terms.refusal));
      const text = (v: string | null | undefined): string | null => (v !== undefined && v !== null && isPositiveDecimal(v) ? v : null);
      return c.json(
        {
          accountId: key.id,
          venue,
          side: q.side,
          symbol: instrument?.symbol ?? null,
          sizeAsset: instrument?.underlying ?? null,
          quoteAsset: instrument?.quoteAsset ?? null,
          bid: text(quote?.bid),
          ask: text(quote?.ask),
          mark: text(quote?.mark),
          price: q.price === undefined ? null : canonDecimal(q.price),
          ...terms,
          refusal,
          limits: { maxPremium: String(limits.maxPremium), maxPerDay: limits.maxPerDay, usedToday: used, bandPct: limits.bandPct },
          agreed,
          realMoney: true as const,
          readAt: now.toISOString(),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/preview-orders",
      tags: ["preview-orders"],
      summary: "Send one limit order of the exchange's smallest size, for REAL money: a buy, or a sell that only closes. Answers what the exchange was read to say of it (HC-TR-365, HC-TR-366, HC-TR-368)",
      security: cookieAuth,
      middleware: admin,
      request: { body: { content: { "application/json": { schema: PreviewOrderPlace } }, required: true } },
      responses: { 200: jsonContent(PreviewOrder, "The order this request already made; nothing was sent again"), 201: jsonContent(PreviewOrder, "The order as it stands"), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 429: errorResponses[429], 503: jsonContent(ApiError, "The exchange could not be read") },
    }),
    async (c) => {
      const me = currentUser(c);
      const body = c.req.valid("json");
      const { key, venue } = await keyOf(me, body.accountId);
      const port = portOf(me, venue); // locks 1 and 2
      // the same request again (a double press, a repeat after a timeout) is the order already made: nothing is sent
      const same = and(eq(venueOrders.userId, me.id), eq(venueOrders.idempotencyKey, body.idempotencyKey));
      const sameOrder = (r: VenueOrderRow): boolean => r.accountId === key.id && r.symbol === body.symbol && r.side === body.side && compareDecimal(r.limitPrice, canonDecimal(body.price)) === 0;
      const DIFFERENT = "This request's name was already used for another order · a new order needs a name of its own";
      const [made] = await deps.db.select().from(venueOrders).where(same).limit(1);
      if (made && !sameOrder(made)) throw errors.conflict(DIFFERENT);
      if (made) return c.json(toPreviewOrder(made), 200);
      await requireAgreed(key, venue); // lock 3
      const blocked = await tradingBlockedReason(deps, me); // lock 4
      if (blocked !== null) throw errors.conflict(blocked);
      requireLiveConfirm(body.confirm); // lock 5
      await rateLimit(c); // lock 6
      const now = new Date();
      const max = deps.config.previewOrders.maxPerDay;
      if ((await usedToday(me.id, now)) >= max) throw errors.conflict(dayFull(max));
      const price = canonDecimal(body.price);
      const creds = await unsealKey(deps, me, key.brokerId, key);
      const qty = await vet(me, venue, creds, { symbol: body.symbol, side: body.side, price }); // locks 7 to 12

      // the row before the request: no order can exist at the exchange without one, and its id is the id the exchange gets
      const id = newId("hc");
      const reduceOnly = body.side === "sell";
      /** True while the key is there and is still the key this request read. */
      const keyUnchanged = async (): Promise<boolean> => {
        const [still] = await deps.db.select({ connectedAt: brokerCredentials.connectedAt }).from(brokerCredentials).where(and(eq(brokerCredentials.userId, me.id), eq(brokerCredentials.id, key.id))).limit(1);
        return still !== undefined && still.connectedAt.getTime() === key.connectedAt.getTime();
      };
      const KEY_CHANGED = "The key was removed or connected again while this order was being checked · nothing was sent";
      let row: VenueOrderRow | undefined;
      try {
        [row] = await deps.db
          .insert(venueOrders)
          // sent "now", not when the checks began: the wait before "not listed" is believed runs from here
          .values({ id, userId: me.id, accountId: key.id, keyConnectedAt: key.connectedAt, idempotencyKey: body.idempotencyKey, venue, symbol: body.symbol, side: body.side, qty, limitPrice: price, reduceOnly, state: "sent", sentAt: new Date() })
          .onConflictDoNothing({ target: [venueOrders.userId, venueOrders.idempotencyKey] })
          .returning();
      } catch (e) {
        // a row cannot name a key that was removed while the order was being checked
        if (!(await keyUnchanged())) throw errors.conflict(KEY_CHANGED);
        throw e;
      }
      if (!row) {
        // the same request arrived twice at once and the other one wrote the row: it sends, this one answers its order
        const [other] = await deps.db.select().from(venueOrders).where(same).limit(1);
        if (!other) throw errors.conflict("The same request was being made by another call, which took it back · nothing was sent · send it again");
        if (!sameOrder(other)) throw errors.conflict(DIFFERENT);
        return c.json(toPreviewOrder(other), 200);
      }
      try {
        // counted again with the row in it: requests that arrived together cannot each pass the count made before them
        if ((await usedToday(me.id, now)) > max) throw errors.conflict(dayFull(max));
        // the key once more, now that the row stands between it and being removed or connected again: were it changed
        // while this request was being checked, the order would go out through a key it could never be followed with
        if (!(await keyUnchanged())) throw errors.conflict(KEY_CHANGED);
        await auditFrom(c, deps.db)({ action: "preview_order.place", target: `venue_order:${id}`, after: { venue, accountId: key.id, symbol: body.symbol, side: body.side, qty, limitPrice: price, reduceOnly, realMoney: true } });
      } catch (e) {
        // nothing has been sent: whatever stopped the request, its row is taken back and says nothing of an order
        await deps.db
          .delete(venueOrders)
          .where(eq(venueOrders.id, id))
          .catch((again: unknown) => deps.logger.error({ orderId: id, err: errorMessage(again), cause: errorMessage(e) }, "preview order: a row with nothing sent could not be taken back"));
        throw e;
      }
      const answer = await port.place(creds, { symbol: body.symbol, side: body.side, qty, price, clientOrderId: id, reduceOnly });
      deps.logger.info({ orderId: id, userId: me.id, venue, symbol: body.symbol, side: body.side, answer: answer.status, ...(answer.status === "refused" ? { code: answer.code } : {}) }, "preview order sent (real money)");
      return c.json(toPreviewOrder(await afterPlacement(row, answer, port, creds)), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/preview-orders/{id}/check",
      tags: ["preview-orders"],
      summary: "Ask the exchange about one order again. What it lists is booked; an order it does not list keeps its state (HC-TR-366)",
      security: cookieAuth,
      middleware: admin,
      request: { params: IdParam },
      responses: { 200: jsonContent(PreviewOrder, "The order as it stands"), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 503: jsonContent(ApiError, "The exchange could not be read") },
    }),
    async (c) => {
      const me = currentUser(c);
      const row = await orderOf(me, c.req.valid("param").id);
      const port = portOf(me, row.venue);
      const label = labelOf(row.venue);
      requireLanded(row);
      const { creds } = await keyOfOrder(me, row);
      const began = new Date();
      const read = await port.find(creds, { symbol: row.symbol, clientOrderId: row.id });
      // a failed read is an error, and changes nothing
      if (read.status === "unreadable") throw errors.unavailable(`${label} could not be asked about this order: ${read.reason} · nothing is changed`);
      if (found(read)) return c.json(toPreviewOrder(await book(row, listedAs(read, label, began))), 200);
      // not listed: never a failure by itself. An open order says so; a closed one keeps what was read of it; and a row read since by a later read keeps that
      const unlisted = (fresh: VenueOrderRow): OrderPatch | null => {
        if (readSince(fresh, began)) return null;
        const note = fresh.state === "resting" ? `${label} lists this order no more · look in ${label}'s own app; if it is closed there, settle it here` : `${label} does not list this order · if ${label}'s own app does not show it either, mark it as not placed, or send it again`;
        return isOpenState(fresh.state) ? { note, checkedAt: began } : { checkedAt: began };
      };
      return c.json(toPreviewOrder(await book(row, unlisted)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/preview-orders/{id}/cancel",
      tags: ["preview-orders"],
      summary: "Ask the exchange to cancel one order, then read it back: a cancel that was taken is not yet a cancelled order (HC-TR-366)",
      security: cookieAuth,
      middleware: admin,
      request: { params: IdParam },
      responses: { 200: jsonContent(PreviewOrder, "The order as it stands"), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 429: errorResponses[429] },
    }),
    async (c) => {
      const me = currentUser(c);
      const first = await orderOf(me, c.req.valid("param").id);
      const port = portOf(me, first.venue);
      const label = labelOf(first.venue);
      if (!isOpenState(first.state)) throw errors.conflict("This order is closed · there is nothing to cancel");
      const { key, creds } = await keyOfOrder(me, first);
      await requireAgreed(key, first.venue); // a cancel is a write with the key
      await rateLimit(c);
      // the order once more, just before the cancel leaves: another request may have closed it, or be sending it again
      const row = await orderOf(me, first.id);
      if (!isOpenState(row.state)) throw errors.conflict("This order is closed · there is nothing to cancel");
      requireLanded(row);
      await auditFrom(c, deps.db)({ action: "preview_order.cancel", target: `venue_order:${row.id}`, before: { state: row.state } });
      const answer = await port.cancel(creds, { symbol: row.symbol, clientOrderId: row.id });
      deps.logger.info({ orderId: row.id, userId: me.id, venue: row.venue, answer: answer.status, ...(answer.status === "refused" ? { code: answer.code } : {}) }, "preview order cancel sent");
      const heard = answer.status === "accepted" ? `A cancel was sent and ${label} took it` : answer.status === "refused" ? `The cancel was refused: ${answer.message}` : `A cancel was sent: ${answer.reason}`;
      // read until the exchange shows the order closed; a cancel that was not taken is read once, to show where the order stands
      const closed = (a: FindOrderAnswer): boolean => found(a) && !isOpenState(stateFromVenue(a.order) ?? "resting");
      let began = new Date();
      const ask = (): Promise<FindOrderAnswer> => {
        began = new Date();
        return port.find(creds, { symbol: row.symbol, clientOrderId: row.id });
      };
      const read = await readBack(ask, sleep, answer.status === "accepted" ? CANCEL_READ_BACK_WAITS_MS : [0], closed);
      // the cancel has left: what is learnt from here on is booked over the row as it stands, never refused
      let next = row;
      if (found(read)) next = await book(next, listedAs(read, label, began));
      // what the cancel came to is said of an order that is still open. "Still lists it as open" only where the read
      // showed THIS order open; where the read was not believed or was of another order, the reason booked for that
      // stands, after what the cancel itself came to
      const readOpen = found(read) && read.order.symbol === row.symbol && read.order.side === row.side && stateFromVenue(read.order) === "resting";
      next = await book(next, (fresh) => {
        if (!isOpenState(fresh.state) || readSince(fresh, began)) return null;
        if (!found(read)) return { note: `${heard} · the order could not be read back · check again in a moment` };
        if (readOpen) return { note: `${heard} · ${label} still lists the order as open · check again in a moment` };
        return fresh.note === null || fresh.note.startsWith(heard) ? null : { note: `${heard} · ${fresh.note}` };
      });
      return c.json(toPreviewOrder(next), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/preview-orders/{id}/send-again",
      tags: ["preview-orders"],
      summary: "Send an order that is not confirmed again, under the SAME id, for REAL money: only after a read that found it nowhere. An order the exchange already holds under the id is read back, never doubled (HC-TR-367)",
      security: cookieAuth,
      middleware: admin,
      request: { params: IdParam, body: { content: { "application/json": { schema: PreviewOrderConfirm } }, required: true } },
      responses: { 200: jsonContent(PreviewOrder, "The order as it stands"), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 429: errorResponses[429], 503: jsonContent(ApiError, "The exchange could not be read") },
    }),
    async (c) => {
      const me = currentUser(c);
      const row = await orderOf(me, c.req.valid("param").id);
      const port = portOf(me, row.venue); // locks 1 and 2
      const label = labelOf(row.venue);
      if (row.state !== "sent" && row.state !== "unconfirmed") throw errors.conflict("Only an order that is not confirmed can be sent again");
      requireLanded(row);
      const { key, creds } = await keyOfOrder(me, row);
      await requireAgreed(key, row.venue); // lock 3
      const blocked = await tradingBlockedReason(deps, me); // lock 4
      if (blocked !== null) throw errors.conflict(blocked);
      requireLiveConfirm(c.req.valid("json").confirm); // lock 5
      await rateLimit(c); // lock 6
      if (row.attempts >= MAX_ORDER_ATTEMPTS) throw errors.conflict(`This order was sent ${row.attempts} times, the most for one order · look in ${label}'s own app, then mark it as not placed`);
      requireBelievable(row, "it can be sent again");
      // first a read: an order the exchange lists is not sent again, and one that cannot be looked for is not either
      const began = new Date();
      const read = await port.find(creds, { symbol: row.symbol, clientOrderId: row.id });
      if (read.status === "unreadable") throw errors.unavailable(`${label} could not be asked whether it holds this order: ${read.reason} · it is not sent again`);
      if (found(read)) {
        const kept = (fresh: VenueOrderRow): OrderPatch | null => {
          const patch = listedAs(read, label, began)(fresh);
          return patch === null ? null : { ...patch, note: `Not sent again: ${label} lists this order${patch.note ? ` · ${patch.note}` : ""}` };
        };
        return c.json(toPreviewOrder(await book(row, kept)), 200);
      }
      // the market moved since: the same checks as for a new order, at the order's own price
      const qty = await vet(me, row.venue, creds, { symbol: row.symbol, side: row.side, price: row.limitPrice }); // locks 7 to 12
      if (compareDecimal(qty, row.qty) !== 0) throw errors.conflict(`${label}'s smallest order for ${row.symbol} is now ${qty}, not ${row.qty} · this order is not sent again`);
      // the claim: written over the version read at the start, so of two requests to send again one is refused here, before anything is sent
      const sentAt = new Date();
      const next = await save(row, { state: "sent", attempts: row.attempts + 1, sentAt, checkedAt: sentAt });
      try {
        await auditFrom(c, deps.db)({ action: "preview_order.send_again", target: `venue_order:${row.id}`, after: { attempts: next.attempts, realMoney: true } });
      } catch (e) {
        // nothing has been sent: the claim is given back, so the row does not say a request is on its way and a send is not used up
        await book(next, (fresh) => (fresh.version === next.version ? { state: row.state, attempts: row.attempts, sentAt: row.sentAt } : null)).catch((again: unknown) =>
          deps.logger.error({ orderId: row.id, err: errorMessage(again), cause: errorMessage(e) }, "preview order: a claim to send again could not be given back"),
        );
        throw e;
      }
      const answer = await port.place(creds, { symbol: row.symbol, side: row.side, qty: row.qty, price: row.limitPrice, clientOrderId: row.id, reduceOnly: row.reduceOnly });
      deps.logger.info({ orderId: row.id, userId: me.id, venue: row.venue, attempts: next.attempts, answer: answer.status, ...(answer.status === "refused" ? { code: answer.code } : {}) }, "preview order sent again (real money)");
      return c.json(toPreviewOrder(await afterPlacement(next, answer, port, creds)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/preview-orders/{id}/settle",
      tags: ["preview-orders"],
      summary: "Its owner settles an order the exchange does not list: as not placed (never listed), or as no longer listed (read as open before). Refused unless a read made now finds nothing (HC-TR-367)",
      security: cookieAuth,
      middleware: admin,
      request: { params: IdParam },
      responses: { 200: jsonContent(PreviewOrder, "Settled"), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 503: jsonContent(ApiError, "The exchange could not be read") },
    }),
    async (c) => {
      const me = currentUser(c);
      const row = await orderOf(me, c.req.valid("param").id);
      const port = portOf(me, row.venue);
      const label = labelOf(row.venue);
      if (!isOpenState(row.state)) throw errors.conflict("This order is closed · there is nothing to settle");
      requireLanded(row);
      requireBelievable(row, "it can be settled");
      const { creds } = await keyOfOrder(me, row);
      const now = new Date();
      const read = await port.find(creds, { symbol: row.symbol, clientOrderId: row.id });
      if (read.status === "unreadable") throw errors.unavailable(`${label} could not be asked about this order: ${read.reason} · it is not settled on a guess`);
      // a rejected repeat of an order sent again is all that is listed: every list answered and none holds the order itself
      const onlyRepeat = found(read) && mayBeRepeat(row, read.order);
      if (found(read) && !onlyRepeat) {
        await book(row, listedAs(read, label, now));
        throw errors.conflict(`${label} lists this order (${read.order.status}) · it is shown as it stands, not settled`);
      }
      const state = row.state === "resting" ? ("unlisted" as const) : ("not_placed" as const);
      const note = state === "unlisted" ? `Settled by its owner: ${label} listed it as open before and lists it no more. How it closed is not known here` : onlyRepeat ? `Settled by its owner: ${label} listed only a rejected repeat under this id when asked` : `Settled by its owner: ${label} listed no such order when asked`;
      const next = await save(row, { state, note, checkedAt: now });
      await auditFrom(c, deps.db)({ action: "preview_order.settle", target: `venue_order:${row.id}`, before: { state: row.state }, after: { state } });
      return c.json(toPreviewOrder(next), 200);
    },
  );

  // HC-SH-157: the agreement that lets a key connected to read an account be used for orders

  const consentOf = async (me: SessionUser, key: KeyRow, venue: Venue): Promise<OrderConsent> => ({
    accountId: key.id,
    venue,
    possible: orderPortOfUser(deps, me, venue) !== null,
    agreedAt: (await agreedAt(key))?.toISOString() ?? null,
    words: orderConsentWords(labelOf(venue)),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/credentials/{id}/order-consent",
      tags: ["preview-orders"],
      summary: "Whether a key may be used for orders: the sentence to agree to, when it was agreed, and whether orders are possible here at all (HC-SH-157)",
      security: cookieAuth,
      middleware: admin,
      request: { params: IdParam },
      responses: { 200: jsonContent(OrderConsent, "The agreement"), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
    }),
    async (c) => {
      const me = currentUser(c);
      const { key, venue } = await keyOf(me, c.req.valid("param").id);
      return c.json(await consentOf(me, key, venue), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/credentials/{id}/order-consent",
      tags: ["preview-orders"],
      summary: "Agree that this key may place and cancel orders, with the typed word and, where it is on, the authenticator code. It holds for this key only: a key connected again has no agreement (HC-SH-157)",
      security: cookieAuth,
      middleware: admin,
      request: { params: IdParam, body: { content: { "application/json": { schema: PreviewOrderConfirm } }, required: true } },
      responses: { 200: jsonContent(OrderConsent, "Agreed"), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 429: errorResponses[429] },
    }),
    async (c) => {
      const me = currentUser(c);
      const { key, venue } = await keyOf(me, c.req.valid("param").id);
      portOf(me, venue); // an agreement is taken only where an order could follow from it
      requireLiveConfirm(c.req.valid("json").confirm);
      await requireSecondFactor(deps, c, me);
      const now = new Date();
      const values = { credentialId: key.id, userId: me.id, keyConnectedAt: key.connectedAt, agreedAt: now };
      await deps.db.insert(venueOrderConsents).values(values).onConflictDoUpdate({ target: venueOrderConsents.credentialId, set: values });
      await auditFrom(c, deps.db)({ action: "preview_order.consent.agree", target: `credential:${key.id}`, after: { venue, words: orderConsentWords(labelOf(venue)), keyConnectedAt: key.connectedAt.toISOString() } });
      return c.json(await consentOf(me, key, venue), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/credentials/{id}/order-consent",
      tags: ["preview-orders"],
      summary: "Withdraw the agreement: the key reads the account again and nothing else. Refused while an order sent through it may still be open, since it could then not be cancelled from here (HC-SH-157)",
      security: cookieAuth,
      middleware: admin,
      request: { params: IdParam },
      responses: { 200: jsonContent(OrderConsent, "Withdrawn"), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409] },
    }),
    async (c) => {
      const me = currentUser(c);
      const { key, venue } = await keyOf(me, c.req.valid("param").id);
      const open = await deps.db
        .select({ id: venueOrders.id })
        .from(venueOrders)
        .where(and(eq(venueOrders.accountId, key.id), inArray(venueOrders.state, [...PREVIEW_ORDER_OPEN_STATES])));
      if (open.length > 0) throw errors.conflict(`${open.length === 1 ? "An order" : `${open.length} orders`} sent through this key may still be open · check or cancel ${open.length === 1 ? "it" : "them"} first`);
      const gone = await deps.db.delete(venueOrderConsents).where(eq(venueOrderConsents.credentialId, key.id)).returning();
      if (gone.length > 0) await auditFrom(c, deps.db)({ action: "preview_order.consent.withdraw", target: `credential:${key.id}`, before: { agreedAt: gone[0]?.agreedAt.toISOString() } });
      return c.json(await consentOf(me, key, venue), 200);
    },
  );
}
