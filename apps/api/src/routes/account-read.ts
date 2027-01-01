/**
 * Read-only accounts (ADR-179; HC-SH-155, HC-TR-360): the keys a trader connected to READ an account on a venue
 * HapieCoin places no order on, and what such an account holds. Nothing here can place, change or cancel an order:
 * the reader behind `deps.accountReaderFor` has no such call, and the order routes keep refusing the venue
 * (`dataOnlyReason` in live-exec.ts is untouched). A read that fails is an error (409 or 503), never an empty account.
 */
import { AccountActivity, AccountExport, AccountSnapshot, ApiError, Id, type ReadOnlyAccount, ReadOnlyAccountList } from "@hapiecoin/schema";
import { AccountReadError, type VenueAccountReader, getVenueCore } from "@hapiecoin/venues";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { accountReaderOfUser, exportNote, isReadOnlyVenue, linkableVenues, maskIds } from "../account-read.js";
import { orderableVenues } from "../preview-orders.js";
import { brokerCredentials, brokers } from "../db/schema.js";
import { type AppEnv, type SessionUser, currentUser } from "../security/context.js";
import { errors } from "../security/errors.js";
import { requireUser } from "../security/guards.js";
import { unsealKey } from "./live-exec.js";
import { type AppDeps, cookieAuth, errorResponses, jsonContent } from "./shared.js";

const IdParam = z.object({ id: Id });
type KeyRow = typeof brokerCredentials.$inferSelect;

/**
 * An account is asked at most this often per key: the exchange's limits for this API are not known (GAPS #212), and
 * every read reaches a real account. The answer carries the time it was read, so a served-again answer says its age.
 */
export const ACCOUNT_SNAPSHOT_TTL_MS = 10_000;

/**
 * The reads of the last `ttlMs`, one per key: what keeps an account from being asked more often than that. It holds
 * the READ, not its answer, so requests that arrive while a read runs share it however long it takes, and a read that
 * failed (a key the exchange refuses, say) is answered again with the same failure for the rest of the wait instead of
 * being sent to the exchange once more. One process's memory: two API processes each keep their own.
 */
export class RecentReads<T> {
  private readonly reads = new Map<string, { at: number; done: boolean; read: Promise<T> }>();
  constructor(private readonly ttlMs: number) {}

  /** A read still running is always the one to wait for; a finished one counts for `ttlMs` from when it began (a clock that stepped back makes it old, not young). */
  private held(entry: { at: number; done: boolean }, now: number): boolean {
    const age = now - entry.at;
    return !entry.done || (age >= 0 && age < this.ttlMs);
  }

  /** The read made for `key` within the wait, or the one `start` now begins. */
  get(key: string, now: number, start: () => Promise<T>): Promise<T> {
    const hit = this.reads.get(key);
    if (hit && this.held(hit, now)) return hit.read;
    for (const [k, entry] of this.reads) if (!this.held(entry, now)) this.reads.delete(k); // nothing older than the wait is kept
    const read = start();
    const entry = { at: now, done: false, read };
    const settle = (): void => {
      entry.done = true;
    };
    read.then(settle, settle); // a failure is answered to whoever awaits it; kept here, it must not count as unhandled
    this.reads.set(key, entry);
    return read;
  }

  get size(): number {
    return this.reads.size;
  }
}

export function toReadOnlyAccount(row: KeyRow, venue: ReadOnlyAccount["venue"]): ReadOnlyAccount {
  return { id: row.id, brokerId: row.brokerId, venue, label: row.label, apiKeyMasked: row.apiKeyMasked, connectedAt: row.connectedAt.toISOString(), whitelistedIp: row.whitelistedIp };
}

export function registerAccountReadRoutes(app: OpenAPIHono<AppEnv>, deps: AppDeps): void {
  const guard = requireUser(deps.sessions);
  /** By key row, and by when that row was last connected: a key replaced under the same label never serves the old key's account. */
  const recent = new RecentReads<AccountSnapshot>(ACCOUNT_SNAPSHOT_TTL_MS);

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/credentials/read-only",
      tags: ["credentials"],
      summary: "The keys connected to read an account on a venue with no orders, masked, and the venues where you may connect one (HC-SH-155)",
      security: cookieAuth,
      middleware: [guard],
      responses: { 200: jsonContent(ReadOnlyAccountList, "Read-only keys"), 401: errorResponses[401] },
    }),
    async (c) => {
      const me = currentUser(c);
      const rows = await deps.db
        .select({ key: brokerCredentials, venue: brokers.venue })
        .from(brokerCredentials)
        .innerJoin(brokers, eq(brokerCredentials.brokerId, brokers.id))
        .where(eq(brokerCredentials.userId, me.id))
        .orderBy(brokerCredentials.connectedAt);
      const items = rows.filter((r) => isReadOnlyVenue(r.venue)).map((r) => toReadOnlyAccount(r.key, r.venue));
      return c.json({ items, linkable: linkableVenues(deps, me), orderable: orderableVenues(deps, me) }, 200);
    },
  );

  /** The caller's own read-only key and the reader this caller may use for it; refused in the routes' own words otherwise. Decided on every request, before any held read is looked for. */
  async function readable(me: SessionUser, id: string): Promise<{ key: KeyRow; venue: ReadOnlyAccount["venue"]; reader: VenueAccountReader }> {
    const [row] = await deps.db
      .select({ key: brokerCredentials, venue: brokers.venue })
      .from(brokerCredentials)
      .innerJoin(brokers, eq(brokerCredentials.brokerId, brokers.id))
      .where(and(eq(brokerCredentials.userId, me.id), eq(brokerCredentials.id, id)))
      .limit(1);
    if (!row) throw errors.notFound("Connected exchange");
    // a key that trades is read through the trading client on the Live tab; this route never opens one
    if (!isReadOnlyVenue(row.venue)) throw errors.conflict("This key trades · its balance and positions are on the Live tab");
    const reader = accountReaderOfUser(deps, me, row.venue);
    if (reader === null) throw errors.conflict(`${getVenueCore(row.venue).label} accounts are not read on HapieCoin right now`);
    return { key: row.key, venue: row.venue, reader };
  }

  /** A read that failed, as the route answers it: logged once with the reader's own sentence and the NAMES of an unknown answer's fields (never a value, never a key). */
  function failed(e: unknown, me: SessionUser, key: KeyRow, venue: string, what: string): never {
    if (!(e instanceof AccountReadError)) throw e;
    deps.logger.warn({ kind: e.kind, reason: e.message, fields: e.fields, detail: e.detail, userId: me.id, accountId: key.id, venue }, what);
    if (e.kind === "refused") throw errors.conflict(`${e.message.replace(/\.$/, "")} · if the key itself changed, connect it again in API Settings`);
    // an unreadable account is 503, never "holds nothing"
    throw errors.unavailable(e.kind === "unexpected" ? `${e.message} · nothing is shown rather than a guess` : `${e.message} · try again in a moment`);
  }

  const held = (key: KeyRow): string => `${key.id}:${key.connectedAt.getTime()}`;

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/credentials/{id}/account",
      tags: ["credentials"],
      summary: "What a read-only key's account holds: balance and open positions, as the exchange reports them (HC-TR-360)",
      security: cookieAuth,
      middleware: [guard],
      request: { params: IdParam },
      responses: { 200: jsonContent(AccountSnapshot, "The account"), 401: errorResponses[401], 404: errorResponses[404], 409: errorResponses[409], 503: jsonContent(ApiError, "Exchange unavailable") },
    }),
    async (c) => {
      const me = currentUser(c);
      const { key, venue, reader } = await readable(me, c.req.valid("param").id);
      const now = Date.now();
      const snapshot = await recent.get(held(key), now, async () => {
        const creds = await unsealKey(deps, me, key.brokerId, key);
        try {
          // one after the other: two reads of one account are not sent at the same moment
          const balances = await reader.getBalances(creds);
          const positions = await reader.getPositions(creds);
          return { accountId: key.id, brokerId: key.brokerId, venue, readAt: new Date(now).toISOString(), balances, positions };
        } catch (e) {
          return failed(e, me, key, venue, "account read failed");
        }
      });
      return c.json(snapshot, 200);
    },
  );

  // ADR-180 (HC-TR-363): the account's recent orders and fills. Read only, like everything here; asked for apart from
  // the account itself because it is seven to nine reads (the open orders can run to three pages), and held for the same wait
  const recentActivity = new RecentReads<AccountActivity>(ACCOUNT_SNAPSHOT_TTL_MS);
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/credentials/{id}/account/activity",
      tags: ["credentials"],
      summary: "The recent orders and fills of a read-only key's account, as the exchange reports them; a part that could not be read is named (HC-TR-363)",
      security: cookieAuth,
      middleware: [guard],
      request: { params: IdParam },
      responses: { 200: jsonContent(AccountActivity, "Orders and fills"), 401: errorResponses[401], 404: errorResponses[404], 409: errorResponses[409], 503: jsonContent(ApiError, "Exchange unavailable") },
    }),
    async (c) => {
      const me = currentUser(c);
      const { key, venue, reader } = await readable(me, c.req.valid("param").id);
      const now = Date.now();
      const activity = await recentActivity.get(held(key), now, async () => {
        const creds = await unsealKey(deps, me, key.brokerId, key);
        try {
          const read = await reader.getActivity(creds);
          // a part that could not be read: its words go to the trader, the names of an unknown answer's fields to the log
          for (const gap of read.gaps) deps.logger.warn({ what: gap.what, reason: gap.reason, fields: gap.fields, userId: me.id, accountId: key.id, venue }, "account activity read in part");
          return { accountId: key.id, brokerId: key.brokerId, venue, readAt: new Date(now).toISOString(), orders: read.orders, fills: read.fills, gaps: read.gaps.map((g) => ({ what: g.what, reason: g.reason })) };
        } catch (e) {
          return failed(e, me, key, venue, "account activity read failed");
        }
      });
      return c.json(activity, 200);
    },
  );

  // ADR-180: the exchange's own answers, for the owner to look at and to build fixtures from. Fields named like an id
  // and page cursors are replaced before it leaves the server (`maskIds`; its note says what is not); the key, its
  // secret and the signature are never part of an answer
  const recentExports = new RecentReads<AccountExport>(ACCOUNT_SNAPSHOT_TTL_MS);
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/credentials/{id}/account/export",
      tags: ["credentials"],
      summary: "The exchange's own answers to every read of a read-only key's account, first page each, with fields named like an id and page cursors replaced (ADR-180)",
      security: cookieAuth,
      middleware: [guard],
      request: { params: IdParam },
      responses: { 200: jsonContent(AccountExport, "The answers"), 401: errorResponses[401], 404: errorResponses[404], 409: errorResponses[409], 503: jsonContent(ApiError, "Exchange unavailable") },
    }),
    async (c) => {
      const me = currentUser(c);
      const { key, venue, reader } = await readable(me, c.req.valid("param").id);
      const now = Date.now();
      const out = await recentExports.get(held(key), now, async () => {
        const creds = await unsealKey(deps, me, key.brokerId, key);
        try {
          const answers = maskIds(await reader.exportRaw(creds)) as Record<string, unknown>;
          return { exportedAt: new Date(now).toISOString(), venue, note: exportNote(getVenueCore(venue).label), answers };
        } catch (e) {
          return failed(e, me, key, venue, "account export failed");
        }
      });
      return c.json(out, 200);
    },
  );
}
