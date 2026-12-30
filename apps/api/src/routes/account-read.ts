/**
 * Read-only accounts (ADR-179; HC-SH-155, HC-TR-360): the keys a trader connected to READ an account on a venue
 * HapieCoin places no order on, and what such an account holds. Nothing here can place, change or cancel an order:
 * the reader behind `deps.accountReaderFor` has no such call, and the order routes keep refusing the venue
 * (`dataOnlyReason` in live-exec.ts is untouched). A read that fails is an error (409 or 503), never an empty account.
 */
import { AccountSnapshot, ApiError, Id, type ReadOnlyAccount, ReadOnlyAccountList } from "@hapiecoin/schema";
import { AccountReadError, getVenueCore } from "@hapiecoin/venues";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { accountReaderOfUser, isReadOnlyVenue, linkableVenues } from "../account-read.js";
import { brokerCredentials, brokers } from "../db/schema.js";
import { type AppEnv, currentUser } from "../security/context.js";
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
      return c.json({ items, linkable: linkableVenues(deps, me) }, 200);
    },
  );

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
      const { id } = c.req.valid("param");
      const [row] = await deps.db
        .select({ key: brokerCredentials, venue: brokers.venue })
        .from(brokerCredentials)
        .innerJoin(brokers, eq(brokerCredentials.brokerId, brokers.id))
        .where(and(eq(brokerCredentials.userId, me.id), eq(brokerCredentials.id, id)))
        .limit(1);
      if (!row) throw errors.notFound("Connected exchange");
      // a key that trades is read through the trading client on the Live tab; this route never opens one
      if (!isReadOnlyVenue(row.venue)) throw errors.conflict("This key trades · its balance and positions are on the Live tab");
      const label = getVenueCore(row.venue).label;
      const reader = accountReaderOfUser(deps, me, row.venue);
      if (reader === null) throw errors.conflict(`${label} accounts are not read on HapieCoin right now`);
      // who may read is decided above on every request; only then is a recent read looked for
      const now = Date.now();
      const snapshot = await recent.get(`${row.key.id}:${row.key.connectedAt.getTime()}`, now, async () => {
        const creds = await unsealKey(deps, me, row.key.brokerId, row.key);
        try {
          // one after the other: two reads of one account are not sent at the same moment
          const balances = await reader.getBalances(creds);
          const positions = await reader.getPositions(creds);
          return { accountId: row.key.id, brokerId: row.key.brokerId, venue: row.venue, readAt: new Date(now).toISOString(), balances, positions };
        } catch (e) {
          if (!(e instanceof AccountReadError)) throw e;
          // the reader's own sentence and the NAMES of the fields of an answer it did not know: never a value, never a key
          deps.logger.warn({ kind: e.kind, reason: e.message, fields: e.fields, detail: e.detail, userId: me.id, accountId: row.key.id, venue: row.venue }, "account read failed");
          if (e.kind === "refused") throw errors.conflict(`${e.message.replace(/\.$/, "")} · if the key itself changed, connect it again in API Settings`);
          // an unreadable account is 503, never "holds nothing"
          throw errors.unavailable(e.kind === "unexpected" ? `${e.message} · nothing is shown rather than a guess` : `${e.message} · try again in a moment`);
        }
      });
      return c.json(snapshot, 200);
    },
  );
}
