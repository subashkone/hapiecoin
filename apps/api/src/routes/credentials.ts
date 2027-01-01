/**
 * Exchange API credentials (HC-SH-031..037, HC-SH-123). The secret is validated once against Delta with a
 * read-only call, sealed with the vault and never serialised again; clients only ever see the
 * masked key (`BrokerCredentialPublic` is a strict schema, so a stray field fails validation).
 * Several keys per exchange, told apart by a label, are the "accounts" of ADR-068 (Delta sub-accounts): a
 * strategy names the key it trades through, and a key a live strategy still names cannot be removed.
 */
import { requireSecondFactor } from "../security/second-factor.js";
import { AccountLabel, BrokerCredentialPublic, Id, MAX_ACCOUNTS_PER_BROKER, PREVIEW_ORDER_OPEN_STATES, TradingEnv } from "@hapiecoin/schema";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { AccountVerifyResult } from "@hapiecoin/venues";
import { accountReaderOfUser, isReadOnlyVenue } from "../account-read.js";
import { auditFrom } from "../audit.js";
import { endMandatesOfAccount } from "../autopilot-mandate.js";
import { brokerCredentials, brokers, strategies, venueOrders } from "../db/schema.js";
import { dataOnlyReason } from "./live-exec.js";
import type { DeltaCredentialErrorCode } from "../delta/private-client.js";
import { type AppEnv, currentUser } from "../security/context.js";
import { HttpError, errors } from "../security/errors.js";
import { requireUser } from "../security/guards.js";
import { maskKey } from "../vault.js";
import { type AppDeps, cookieAuth, errorResponses, jsonContent, newId } from "./shared.js";

export const CredentialCreate = z
  .object({
    brokerId: Id,
    label: AccountLabel.default("Main"),
    apiKey: z.string().trim().min(1, "API key is required").max(128),
    apiSecret: z.string().trim().min(1, "API secret is required").max(128),
  })
  .strict();
export type CredentialCreate = z.infer<typeof CredentialCreate>;

const CredentialList = z.object({ items: z.array(BrokerCredentialPublic), trading: TradingEnv });
const WhitelistIp = z.object({ ip: z.ipv4() });
const IdParam = z.object({ id: Id });

type Row = typeof brokerCredentials.$inferSelect;

export function toPublic(row: Row): BrokerCredentialPublic {
  return {
    id: row.id,
    brokerId: row.brokerId,
    label: row.label,
    apiKeyMasked: row.apiKeyMasked,
    connectedAt: row.connectedAt.toISOString(),
    whitelistedIp: row.whitelistedIp,
  };
}

/** Delta's snake_case code → our SCREAMING_SNAKE envelope code; the original is kept in `details.deltaCode`. */
export function deltaFailure(code: DeltaCredentialErrorCode, message: string): HttpError {
  if (code === "delta_unavailable")
    return new HttpError(502, "DELTA_UNAVAILABLE", message, { deltaCode: code });
  return new HttpError(400, code.toUpperCase(), message, { deltaCode: code });
}

/** ADR-179: a read-only key the venue's reader did not accept. Malformed and refused are the trader's to mend (400); a venue that could not be asked is 502, as it is for Delta. */
export function accountKeyFailure(check: Extract<AccountVerifyResult, { ok: false }>): HttpError {
  if (check.code === "unavailable") return new HttpError(502, "EXCHANGE_UNAVAILABLE", check.message);
  return new HttpError(400, check.code === "malformed" ? "KEY_MALFORMED" : "KEY_REFUSED", check.message);
}

export function registerCredentialRoutes(app: OpenAPIHono<AppEnv>, deps: AppDeps): void {
  const guard = requireUser(deps.sessions);

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/credentials",
      tags: ["credentials"],
      summary: "Connected exchanges, masked (HC-SH-031)",
      security: cookieAuth,
      middleware: [guard],
      responses: { 200: jsonContent(CredentialList, "Credentials"), 401: errorResponses[401] },
    }),
    async (c) => {
      const me = currentUser(c);
      const rows = await deps.db
        .select({ key: brokerCredentials, venue: brokers.venue })
        .from(brokerCredentials)
        .innerJoin(brokers, eq(brokerCredentials.brokerId, brokers.id))
        .where(eq(brokerCredentials.userId, me.id))
        .orderBy(brokerCredentials.connectedAt);
      // ADR-179 (HC-SH-155): this list answers "is an exchange connected for trading"; a key that only reads an account is
      // never in it (it is listed by GET /v1/credentials/read-only), so no trading screen takes it for a trading key
      const items = rows.filter((r) => !isReadOnlyVenue(r.venue)).map((r) => toPublic(r.key));
      return c.json({ items, trading: { env: deps.config.deltaTradingEnv, host: deps.config.deltaTradingHost } }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/credentials/whitelist-ip",
      tags: ["credentials"],
      summary: "Egress IP to whitelist at the exchange (HC-SH-036)",
      security: cookieAuth,
      middleware: [guard],
      responses: { 200: jsonContent(WhitelistIp, "IP"), 401: errorResponses[401] },
    }),
    (c) => c.json({ ip: deps.config.egressIp }, 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/credentials",
      tags: ["credentials"],
      summary:
        "Connect & Save: verify with one read-only call to the exchange, then store encrypted; a new label adds an account, a known one replaces its key (HC-SH-033, HC-SH-034, HC-SH-123, HC-SH-154)",
      security: cookieAuth,
      middleware: [guard],
      request: { body: { content: { "application/json": { schema: CredentialCreate } }, required: true } },
      responses: {
        201: jsonContent(BrokerCredentialPublic, "Connected"),
        400: errorResponses[400],
        401: errorResponses[401],
        403: errorResponses[403],
        404: errorResponses[404],
        429: errorResponses[429],
        502: jsonContent(z.object({ code: z.string(), message: z.string() }), "Exchange unreachable"),
      },
    }),
    async (c) => {
      const me = currentUser(c);
      const body = c.req.valid("json");
      await requireSecondFactor(deps, c, me); // ADR-086: a key is secret material; an account with the authenticator on confirms with its code
      const [broker] = await deps.db
        .select({ id: brokers.id, venue: brokers.venue })
        .from(brokers)
        .where(
          and(eq(brokers.id, body.brokerId), or(eq(brokers.scope, "GLOBAL"), eq(brokers.ownerId, me.id))),
        )
        .limit(1);
      if (!broker) throw errors.notFound("Exchange");
      // ADR-179 (HC-SH-154): a venue whose account is read without trading checks the key with its own reader, where this
      // server names the venue and this user may use it; everywhere else the lines below are the ones that always ran
      const reader = accountReaderOfUser(deps, me, broker.venue);
      if (reader !== null) {
        const check = await reader.verify({ apiKey: body.apiKey, apiSecret: body.apiSecret });
        if (!check.ok) {
          // what there is to mend from: the reader's own sentence and, for an answer in an unknown form, the NAMES of its fields; never the key
          deps.logger.warn({ code: check.code, reason: check.message, fields: check.fields ?? [], userId: me.id, brokerId: broker.id, venue: broker.venue }, "read-only key not accepted");
          throw accountKeyFailure(check);
        }
      } else {
        const dataOnly = dataOnlyReason(broker.venue);
        if (dataOnly !== null) throw errors.conflict(dataOnly); // ADR-067: no keys for a data-only venue

        const check = await deps.delta.verifyCredentials({ apiKey: body.apiKey, apiSecret: body.apiSecret });
        if (!check.ok) throw deltaFailure(check.code, check.message);
      }

      const key = deps.vault.seal(body.apiKey);
      const secret = deps.vault.seal(body.apiSecret);
      const mine = await deps.db
        .select()
        .from(brokerCredentials)
        .where(and(eq(brokerCredentials.userId, me.id), eq(brokerCredentials.brokerId, body.brokerId)))
        .orderBy(brokerCredentials.connectedAt);
      const existing = mine.find((r) => r.label === body.label);
      // ADR-181: connecting a label again replaces its key under the same id. An order sent through the old key that
      // may still be open would then be read with the new one, which may belong to another account
      if (existing) {
        const open = await deps.db
          .select({ id: venueOrders.id })
          .from(venueOrders)
          .where(and(eq(venueOrders.accountId, existing.id), inArray(venueOrders.state, [...PREVIEW_ORDER_OPEN_STATES])));
        if (open.length) throw errors.conflict(`${open.length === 1 ? "An order" : `${open.length} orders`} sent through this key may still be open · check or cancel ${open.length === 1 ? "it" : "them"} before connecting the key again`);
      }
      if (!existing && mine.length >= MAX_ACCOUNTS_PER_BROKER) throw errors.badRequest(`At most ${MAX_ACCOUNTS_PER_BROKER} accounts per exchange`);
      // the second key for this exchange: the strategies placed through the first one stay bound to it, so no
      // running strategy is ever left to guess between keys (ADR-068)
      const first = mine[0];
      if (!existing && mine.length === 1 && first) {
        await deps.db
          .update(strategies)
          .set({ accountId: first.id })
          .where(and(eq(strategies.userId, me.id), eq(strategies.brokerId, body.brokerId), isNull(strategies.accountId), or(eq(strategies.status, "paper"), eq(strategies.status, "live"))));
      }
      const values = {
        id: existing?.id ?? newId("crd"),
        userId: me.id,
        brokerId: body.brokerId,
        label: body.label,
        apiKeyMasked: maskKey(body.apiKey),
        apiKeyCt: key.ct,
        apiKeyIv: key.iv,
        apiKeyTag: key.tag,
        apiSecretCt: secret.ct,
        apiSecretIv: secret.iv,
        apiSecretTag: secret.tag,
        connectedAt: new Date(),
        whitelistedIp: deps.config.egressIp,
        keyId: key.kid,
      };
      const [row] = await deps.db
        .insert(brokerCredentials)
        .values(values)
        .onConflictDoUpdate({
          target: [brokerCredentials.userId, brokerCredentials.brokerId, brokerCredentials.label],
          set: { ...values, id: values.id },
        })
        .returning();
      if (!row) throw new Error("upsert returned no row");
      const pub = toPublic(row);
      await auditFrom(
        c,
        deps.db,
      )({
        action: "credentials.connect",
        target: `credential:${row.id}`,
        before: existing ? toPublic(existing) : null,
        after: pub,
      });
      return c.json(pub, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/credentials/{id}",
      tags: ["credentials"],
      summary: "Disconnect one account by its id (or an exchange id when it has one key): the key is removed; refused while a live strategy still trades through it (HC-SH-037, HC-SH-123)",
      security: cookieAuth,
      middleware: [guard],
      request: { params: IdParam },
      responses: { 204: { description: "Disconnected" }, 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409], 429: errorResponses[429] },
    }),
    async (c) => {
      const me = currentUser(c);
      const { id } = c.req.valid("param");
      await requireSecondFactor(deps, c, me); // ADR-086
      // the key row by id; an exchange id still works while that exchange has a single key (older clients, HC-SH-037)
      let [row] = await deps.db
        .select()
        .from(brokerCredentials)
        .where(and(eq(brokerCredentials.userId, me.id), eq(brokerCredentials.id, id)))
        .limit(1);
      if (!row) {
        const ofBroker = await deps.db
          .select()
          .from(brokerCredentials)
          .where(and(eq(brokerCredentials.userId, me.id), eq(brokerCredentials.brokerId, id)))
          .limit(2);
        if (ofBroker.length > 1) throw errors.conflict("This exchange has several accounts connected · disconnect one by its id");
        row = ofBroker[0];
      }
      if (!row) throw errors.notFound("Connected exchange");
      // a live strategy that trades through this key (or, from before accounts, through this broker with no key
      // named) would be cut off from its exits: square it off or move it first
      const live = await deps.db
        .select({ id: strategies.id })
        .from(strategies)
        .where(and(eq(strategies.userId, me.id), eq(strategies.status, "live"), or(eq(strategies.accountId, row.id), and(eq(strategies.brokerId, row.brokerId), isNull(strategies.accountId)))));
      if (live.length) throw errors.conflict(`${live.length} live ${live.length === 1 ? "strategy trades" : "strategies trade"} through this key · square off or stop them first`);
      // ADR-181: an order sent through this key that may still be at the exchange could no longer be read or cancelled from here
      const open = await deps.db
        .select({ id: venueOrders.id })
        .from(venueOrders)
        .where(and(eq(venueOrders.accountId, row.id), inArray(venueOrders.state, [...PREVIEW_ORDER_OPEN_STATES])));
      if (open.length) throw errors.conflict(`${open.length === 1 ? "An order" : `${open.length} orders`} sent through this key may still be open · check or cancel ${open.length === 1 ? "it" : "them"} first`);
      // drafts, paper and closed strategies stop naming the key (the column is `restrict`, never a silent fallback)
      await deps.db.update(strategies).set({ accountId: null }).where(and(eq(strategies.userId, me.id), eq(strategies.accountId, row.id)));
      // HC-TR-298: a mandate for live Autopilot through this account ends with it, in the same transaction as the removal
      const ended = await deps.db.transaction(async (tx) => {
        const rows = await endMandatesOfAccount(tx, row.id, new Date());
        await tx.delete(brokerCredentials).where(eq(brokerCredentials.id, row.id));
        return rows;
      });
      for (const m of ended) await auditFrom(c, deps.db)({ action: "autopilot.mandate.end", target: `autopilot_mandate:${m.id}`, after: { state: m.state, reason: m.endReason } });
      await auditFrom(
        c,
        deps.db,
      )({
        action: "credentials.disconnect",
        target: `credential:${row.id}`,
        before: toPublic(row),
        after: null,
      });
      return c.body(null, 204);
    },
  );
}
