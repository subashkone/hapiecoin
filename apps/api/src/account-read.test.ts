// ADR-179: a key connected to READ a CoinSwitch account (HC-SH-154, HC-SH-155), what that account holds (HC-TR-360),
// and the three things that must all hold before either happens. The order path is not opened by any of it: every
// route that sends an order still refuses the venue, and the stand-in trading client is never asked to place one.
import { AccountSnapshot, BrokerCredentialPublic, ReadOnlyAccountList, type Strategy } from "@hapiecoin/schema";
import { AccountReadError, COINSWITCH_REFUSED } from "@hapiecoin/venues";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountReaderOfUser, isReadOnlyVenue, linkableVenues } from "./account-read.js";
import { brokerCredentials, fillWatermarks, strategies, users } from "./db/schema.js";
import { SEED } from "./db/seed.js";
import { ACCOUNT_SNAPSHOT_TTL_MS, RecentReads } from "./routes/account-read.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";
import { computeVerified, ingestFills } from "./verified.js";

// RFC 8032 test vector 1: a published key pair, not anybody's key
const CS_KEY = "cs-key-0000abcd";
const CS_SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const DATA_ONLY = "CoinSwitch is data-only in HapieCoin: no API keys, no live orders (paper trading only)";
const NOT_READ = "CoinSwitch accounts are not read on HapieCoin right now";
const CS_BROKER = { name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", venue: "coinswitch" };
const CS_CALL = { kind: "call", side: "buy", strike: "46000", expiry: "2027-09-24", symbol: "BTC-24SEP27-46000-C-USDT", lots: 10, price: "2550" };
const BALANCES = { equityUsd: "1250.5", availableUsd: "900", coins: [{ coin: "USDT", walletBalance: "1200", equity: "1250.5", usdValue: null }] };
const POSITIONS = [{ symbol: "BTC-24SEP27-46000-C-USDT", side: "sell" as const, size: "0.01", entryPrice: "2550", mark: "2600.5", unrealizedPnl: "-0.505" }];

/** The real clock, kept before any test replaces `Date.now`. */
const trueNow = Date.now.bind(Date);
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const message = async (res: Response): Promise<string> => (await json<{ message: string }>(res)).message;

/** `off` serves CoinSwitch (API_VENUES) and names no account venue; `on` names it as well. */
let off: TestApp;
let on: TestApp;
let offAdmin: string;
let admin: string;
let customer: string;
let customerId: string;
let adminBroker: string;
let rows = 0;

/** A CoinSwitch key row written past the routes: what a customer could never make, made here to show it opens nothing. */
async function storeKey(app: TestApp, userId: string, brokerId: string): Promise<string> {
  const key = app.vault.seal(CS_KEY);
  const secret = app.vault.seal(CS_SECRET);
  const id = `crd_direct_${(rows += 1)}`;
  await app.db.insert(brokerCredentials).values({ id, userId, brokerId, label: "Main", apiKeyMasked: "****abcd", apiKeyCt: key.ct, apiKeyIv: key.iv, apiKeyTag: key.tag, apiSecretCt: secret.ct, apiSecretIv: secret.iv, apiSecretTag: secret.tag, connectedAt: new Date(), whitelistedIp: "172.236.179.136", keyId: key.kid });
  return id;
}
const brokerOn = async (app: TestApp, cookie: string): Promise<string> => (await json<{ id: string }>(await app.request("/v1/brokers", { cookie, json: CS_BROKER }))).id;
const meOf = async (app: TestApp, cookie: string): Promise<string> => (await json<{ id: string }>(await app.request("/v1/me", { cookie }))).id;
const link = (app: TestApp, cookie: string, brokerId: string, more: Record<string, unknown> = {}) => app.request("/v1/credentials", { cookie, json: { brokerId, apiKey: CS_KEY, apiSecret: CS_SECRET, ...more } });
/** The list every trading screen reads. */
const tradingKeys = async (app: TestApp, cookie: string): Promise<unknown[]> => (await json<{ items: unknown[] }>(await app.request("/v1/credentials", { cookie }))).items;
const readOnly = async (app: TestApp, cookie: string): Promise<ReadOnlyAccountList> => ReadOnlyAccountList.parse(await json(await app.request("/v1/credentials/read-only", { cookie })));

beforeAll(async () => {
  off = await createTestApp({ API_VENUES: "delta_india,coinswitch" });
  on = await createTestApp({ API_VENUES: "delta_india,coinswitch", ACCOUNT_READ_VENUES: "coinswitch" });
  offAdmin = await off.adminCookie();
  admin = await on.adminCookie();
  customer = (await on.signUp("cs-customer@hapiecoin.test")).cookie;
  customerId = await meOf(on, customer);
  adminBroker = await brokerOn(on, admin);
});
afterAll(async () => {
  await off.close();
  await on.close();
});
afterEach(() => {
  vi.restoreAllMocks();
  on.accountReader.verifyResult = { ok: true };
  on.accountReader.failure = null;
});

describe("HC-SH-154 a CoinSwitch key is accepted only where the server names the venue and, while it is a preview, only from an admin (ADR-179)", () => {
  it("HC-TR-361 on a server that does not name the venue nothing changed: the key is refused as before, an admin's too, and no request is sent", async () => {
    const broker = await brokerOn(off, offAdmin);
    const res = await link(off, offAdmin, broker);
    expect(res.status).toBe(409);
    expect(await message(res)).toBe(DATA_ONLY);
    expect(await readOnly(off, offAdmin)).toEqual({ items: [], linkable: [] });
    // even a key row that exists is not read there
    const id = await storeKey(off, SEED.adminId, broker);
    const account = await off.request(`/v1/credentials/${id}/account`, { cookie: offAdmin });
    expect(account.status).toBe(409);
    expect(await message(account)).toBe(NOT_READ);
    // the row is listed for what it is, and is no trading key although nobody can read it here: the trading list goes by the venue, not by who may read
    expect((await readOnly(off, offAdmin)).items.map((k) => [k.id, k.venue])).toEqual([[id, "coinswitch"]]);
    expect(await tradingKeys(off, offAdmin)).toEqual([]);
    expect(off.delta.calls).toEqual([]);
    expect(off.deps.accountReaderFor("coinswitch")).toBeNull(); // no reader exists on this server, so nothing could have been asked
    expect(off.config.accountReadVenues).toEqual([]);
  });

  it("HC-SH-154 a customer's key is refused although the server names the venue: no request is sent and nothing is stored", async () => {
    const broker = await brokerOn(on, customer);
    const res = await link(on, customer, broker);
    expect(res.status).toBe(409);
    expect(await message(res)).toBe(DATA_ONLY);
    expect(await readOnly(on, customer)).toEqual({ items: [], linkable: [] });
    expect(await on.db.select().from(brokerCredentials).where(eq(brokerCredentials.userId, customerId))).toEqual([]);
    // and a row made past the route is listed for what it is, but its account is not read for a customer
    const id = await storeKey(on, customerId, broker);
    expect((await readOnly(on, customer)).items.map((k) => [k.id, k.venue])).toEqual([[id, "coinswitch"]]);
    expect(await tradingKeys(on, customer)).toEqual([]); // and never a trading key, for a customer either
    const account = await on.request(`/v1/credentials/${id}/account`, { cookie: customer });
    expect(account.status).toBe(409);
    expect(await message(account)).toBe(NOT_READ);
    expect(on.accountReader.calls).toEqual([]);
    await on.db.delete(brokerCredentials).where(eq(brokerCredentials.id, id));
  });

  it("HC-SH-154 an admin's key links after one signed read and is sealed; HC-SH-155 it is listed apart and never among the trading keys", async () => {
    expect((await readOnly(on, admin)).linkable).toEqual(["coinswitch"]);
    const res = await link(on, admin, adminBroker);
    expect(res.status).toBe(201);
    const made = BrokerCredentialPublic.parse(await json(res));
    expect(made).toMatchObject({ brokerId: adminBroker, label: "Main", apiKeyMasked: "****abcd", whitelistedIp: "172.236.179.136" });
    expect(on.accountReader.calls).toEqual(["verify abcd"]); // one read, and it was CoinSwitch's reader that was asked
    expect(on.delta.calls).toEqual([]); // Delta's check never sees a CoinSwitch key
    const [row] = await on.db.select().from(brokerCredentials).where(eq(brokerCredentials.id, made.id));
    expect(JSON.stringify(row)).not.toContain(CS_SECRET);
    expect(JSON.stringify(row)).not.toContain(CS_KEY);
    expect(on.vault.open({ iv: row!.apiSecretIv, tag: row!.apiSecretTag, ct: row!.apiSecretCt, kid: row!.keyId })).toBe(CS_SECRET);
    // the list every trading screen reads stays empty; the read-only list holds the key with its venue
    expect(await json(await on.request("/v1/credentials", { cookie: admin }))).toEqual({ items: [], trading: { env: "testnet", host: "127.0.0.1:3101" } });
    const list = await readOnly(on, admin);
    expect(list.items).toEqual([{ ...made, venue: "coinswitch" }]);
    expect(JSON.stringify(list)).not.toContain(CS_SECRET);
  });

  it("HC-SH-154 a key the reader does not accept is not stored: malformed and refused are the trader's to mend, an exchange that could not be asked is 502", async () => {
    const before = await on.db.select().from(brokerCredentials);
    const warned = vi.spyOn(on.deps.logger, "warn");
    const cases = [
      { code: "malformed", status: 400, error: "KEY_MALFORMED" },
      { code: "refused", status: 400, error: "KEY_REFUSED" },
      { code: "unavailable", status: 502, error: "EXCHANGE_UNAVAILABLE" },
    ] as const;
    for (const c of cases) {
      on.accountReader.verifyResult = { ok: false, code: c.code, message: `the reader said ${c.code}`, fields: ["data", "message"] };
      const res = await link(on, admin, adminBroker, { label: "Second" });
      expect(res.status).toBe(c.status);
      const body = await json<Record<string, unknown>>(res);
      expect(body).toMatchObject({ code: c.error, message: `the reader said ${c.code}` });
      expect(JSON.stringify(body)).not.toContain("data"); // the field names are for the log, not for the answer
      // the log line: the code, the reader's sentence, the NAMES of what the exchange sent, who and where; nothing else, so no key
      expect(warned).toHaveBeenLastCalledWith({ code: c.code, reason: `the reader said ${c.code}`, fields: ["data", "message"], userId: SEED.adminId, brokerId: adminBroker, venue: "coinswitch" }, "read-only key not accepted");
    }
    expect(JSON.stringify(warned.mock.calls)).not.toContain(CS_KEY);
    expect(JSON.stringify(warned.mock.calls)).not.toContain(CS_SECRET);
    expect(await on.db.select().from(brokerCredentials)).toEqual(before);
  });

  it("HC-SH-155 a Delta key on the same server goes through Delta's own check as it always did, and is no read-only key", async () => {
    const asked = on.accountReader.calls.length;
    on.delta.accept("delta-key-0000wxyz");
    const res = await on.request("/v1/credentials", { cookie: customer, json: { brokerId: SEED.brokerId, apiKey: "delta-key-0000wxyz", apiSecret: "delta-secret" } });
    expect(res.status).toBe(201);
    const made = BrokerCredentialPublic.parse(await json(res));
    expect(on.delta.calls).toEqual([{ apiKey: "delta-key-0000wxyz" }]);
    expect(on.accountReader.calls).toHaveLength(asked);
    expect((await json<{ items: BrokerCredentialPublic[] }>(await on.request("/v1/credentials", { cookie: customer }))).items).toEqual([made]);
    expect((await readOnly(on, customer)).items).toEqual([]);
    const account = await on.request(`/v1/credentials/${made.id}/account`, { cookie: customer });
    expect(account.status).toBe(409);
    expect(await message(account)).toBe("This key trades · its balance and positions are on the Live tab");
    expect(on.accountReader.calls).toHaveLength(asked);
  });

  it("HC-SH-154 the three conditions, one by one", () => {
    const reader = on.accountReader;
    const named = { accountReaderFor: (venue: string) => (venue === "coinswitch" ? reader : null) };
    const unnamed = { accountReaderFor: () => null };
    expect(isReadOnlyVenue("coinswitch")).toBe(true);
    expect(isReadOnlyVenue("delta_india")).toBe(false);
    expect(isReadOnlyVenue("deribit")).toBe(false);
    expect(isReadOnlyVenue("toString")).toBe(false); // not a venue: a prototype name is no venue either
    expect(accountReaderOfUser(named, { role: "admin" }, "coinswitch")).toBe(reader);
    expect(accountReaderOfUser(named, { role: "user" }, "coinswitch")).toBeNull();
    expect(accountReaderOfUser(unnamed, { role: "admin" }, "coinswitch")).toBeNull();
    // a venue that trades or takes no key has no read-only reader, whatever a deps bag would hand out for it
    const careless = { accountReaderFor: () => reader };
    expect(accountReaderOfUser(careless, { role: "admin" }, "delta_india")).toBeNull();
    expect(accountReaderOfUser(careless, { role: "admin" }, "deribit")).toBeNull();
    expect(linkableVenues(named, { role: "admin" })).toEqual(["coinswitch"]);
    expect(linkableVenues(named, { role: "user" })).toEqual([]);
    expect(linkableVenues(unnamed, { role: "admin" })).toEqual([]);
  });
});

describe("HC-TR-360 what a read-only key's account holds (ADR-179)", () => {
  let keyId: string;
  const account = () => on.request(`/v1/credentials/${keyId}/account`, { cookie: admin });
  /**
   * Sets the clock one more wait ahead of the real one, so the next read of the account is past the wait since the last.
   * The step is counted here and only grows: the tests of this file share one app, and a test can never land inside
   * the wait an earlier one left behind by reusing a number.
   */
  let waits = 0;
  const later = (): void => {
    waits += 1;
    const ahead = waits * (ACCOUNT_SNAPSHOT_TTL_MS + 1);
    const real = trueNow();
    vi.spyOn(Date, "now").mockImplementation(() => real + ahead);
  };
  beforeAll(async () => {
    keyId = (await readOnly(on, admin)).items[0]!.id;
  });

  it("HC-TR-360 the balance and the open positions as the exchange reported them, asked once and served again for ten seconds", async () => {
    on.accountReader.balances = BALANCES;
    on.accountReader.positions = POSITIONS;
    const asked = on.accountReader.calls.length;
    const first = AccountSnapshot.parse(await json(await account()));
    expect(first).toMatchObject({ accountId: keyId, brokerId: adminBroker, venue: "coinswitch", balances: BALANCES, positions: POSITIONS });
    expect(on.accountReader.calls.slice(asked)).toEqual(["balances abcd", "positions abcd"]);
    expect(await json(await account())).toEqual(first); // the same answer, with the time it was read
    expect(on.accountReader.calls).toHaveLength(asked + 2);
    later();
    const again = AccountSnapshot.parse(await json(await account()));
    expect(again.readAt).not.toBe(first.readAt);
    expect(on.accountReader.calls).toHaveLength(asked + 4);
  });

  it("HC-TR-360 an account with no balance reported and no positions is served as that, not as an error", async () => {
    on.accountReader.balances = { equityUsd: null, availableUsd: null, coins: [] };
    on.accountReader.positions = [];
    later();
    const res = await account();
    expect(res.status).toBe(200);
    expect(AccountSnapshot.parse(await json(res))).toMatchObject({ balances: { equityUsd: null, availableUsd: null, coins: [] }, positions: [] });
  });

  it("HC-TR-360 the account route answers 409 for a key the exchange refuses and 503 when it does not answer or answers in an unknown form, never an empty account", async () => {
    const cases = [
      // the sentence the reader really gives for a refused key, and what the route adds to it
      { failure: new AccountReadError("refused", COINSWITCH_REFUSED), status: 409, text: "CoinSwitch refused the key. Check the key and the secret, that this server's address is on the key's IP list at CoinSwitch, and that the account is admitted to options · if the key itself changed, connect it again in API Settings" },
      { failure: new AccountReadError("refused", "A CoinSwitch API secret is 64 hexadecimal characters · copy it again from CoinSwitch"), status: 409, text: "A CoinSwitch API secret is 64 hexadecimal characters · copy it again from CoinSwitch · if the key itself changed, connect it again in API Settings" },
      { failure: new AccountReadError("unavailable", "CoinSwitch answered HTTP 503"), status: 503, text: "CoinSwitch answered HTTP 503 · try again in a moment" },
      { failure: new AccountReadError("unexpected", "CoinSwitch answered a position in a form HapieCoin does not know yet", ["side", "size"]), status: 503, text: "CoinSwitch answered a position in a form HapieCoin does not know yet · nothing is shown rather than a guess" },
    ];
    const warned = vi.spyOn(on.deps.logger, "warn");
    for (const c of cases) {
      on.accountReader.failure = c.failure;
      later();
      const res = await account();
      expect(res.status).toBe(c.status);
      expect(await message(res)).toBe(c.text);
      // the log line, whole: the kind, the reader's sentence, the NAMES of an unknown answer's fields, who and which key row; nothing else, so no key
      expect(warned).toHaveBeenLastCalledWith({ kind: c.failure.kind, reason: c.failure.message, fields: c.failure.fields, detail: null, userId: SEED.adminId, accountId: keyId, venue: "coinswitch" }, "account read failed");
    }
    expect(warned).toHaveBeenCalledTimes(cases.length);
    expect(JSON.stringify(warned.mock.calls)).not.toContain(CS_KEY);
    expect(JSON.stringify(warned.mock.calls)).not.toContain(CS_SECRET);
    // anything else that breaks is the server's own fault and is not dressed as the exchange's
    on.accountReader.failure = new Error("a bug") as AccountReadError;
    later();
    expect((await account()).status).toBe(500);
    // once the wait is over the exchange is asked again and the account is served
    on.accountReader.failure = null;
    later();
    const asked = on.accountReader.calls.length;
    expect((await account()).status).toBe(200);
    expect(on.accountReader.calls).toHaveLength(asked + 2);
  });

  it("HC-TR-360 a read that failed is not sent to the exchange again within the wait: a refused key is asked once, however often the screen asks", async () => {
    on.accountReader.failure = new AccountReadError("refused", COINSWITCH_REFUSED);
    later();
    const asked = on.accountReader.calls.length;
    for (let i = 0; i < 4; i += 1) {
      const res = await account();
      expect(res.status).toBe(409);
      expect(await message(res)).toContain("CoinSwitch refused the key. Check the key and the secret");
    }
    expect(on.accountReader.calls.slice(asked)).toEqual(["balances abcd"]); // one request reached the exchange, not four
    // the same for an exchange that did not answer, and the reader being well again changes nothing until the wait is over
    on.accountReader.failure = new AccountReadError("unavailable", "CoinSwitch answered HTTP 503");
    later();
    expect((await account()).status).toBe(503);
    on.accountReader.failure = null;
    expect((await account()).status).toBe(503);
    expect(on.accountReader.calls.slice(asked)).toEqual(["balances abcd", "balances abcd"]);
    later();
    expect((await account()).status).toBe(200);
  });

  it("HC-TR-360 requests that arrive while the account is being read share that one read, however long it takes", async () => {
    later();
    const asked = on.accountReader.calls.length;
    // the exchange is slow: the balance read stays open until the test lets it go
    let release: () => void = () => undefined;
    const open = new Promise<void>((resolve) => (release = resolve));
    const real = on.accountReader.getBalances.bind(on.accountReader);
    const slow = vi.spyOn(on.accountReader, "getBalances").mockImplementation(async (creds) => {
      const balances = await real(creds);
      await open;
      return balances;
    });
    const first = account();
    await vi.waitFor(() => expect(on.accountReader.calls.slice(asked)).toEqual(["balances abcd"]));
    const second = account();
    const third = account();
    // long past the wait, the read still running: a request then joins it, and does not start a second one beside it
    later();
    const late = account();
    await new Promise((r) => setTimeout(r, 50)); // every request has reached the route by now
    expect(on.accountReader.calls.slice(asked)).toEqual(["balances abcd"]);
    release();
    const answers = await Promise.all([first, second, third, late]);
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const bodies = await Promise.all(answers.map((r) => json(r)));
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(on.accountReader.calls.slice(asked)).toEqual(["balances abcd", "positions abcd"]); // one read of the account for the four of them
    slow.mockRestore();
  });

  it("HC-TR-360 who may read is decided on every request, before a recent read is looked for: an admin who loses the role is served nothing, not the last answer", async () => {
    later();
    expect((await account()).status).toBe(200); // a read is now held for ten seconds
    const asked = on.accountReader.calls.length;
    await on.db.update(users).set({ role: "user" }).where(eq(users.id, SEED.adminId));
    try {
      const res = await account();
      expect(res.status).toBe(409);
      expect(await message(res)).toBe(NOT_READ);
      expect((await readOnly(on, admin)).linkable).toEqual([]);
    } finally {
      await on.db.update(users).set({ role: "admin" }).where(eq(users.id, SEED.adminId));
    }
    expect((await account()).status).toBe(200); // the role back, the held read is served
    expect(on.accountReader.calls).toHaveLength(asked);
  });

  it("HC-TR-360 the held reads: one a key for the length of the wait, shared while it runs, and nothing older is kept", async () => {
    const reads = new RecentReads<string>(10);
    let started = 0;
    const start = (answer: string) => () => ((started += 1), Promise.resolve(answer));
    expect(await reads.get("a", 0, start("first"))).toBe("first");
    expect(await reads.get("a", 9, start("second"))).toBe("first"); // within the wait: the read that was made
    expect(await reads.get("b", 9, start("other key"))).toBe("other key");
    expect(started).toBe(2);
    expect(reads.size).toBe(2);
    expect(await reads.get("a", 10, start("third"))).toBe("third"); // the wait is over: asked again
    expect(reads.size).toBe(2);
    expect(await reads.get("c", 25, start("later"))).toBe("later"); // everything older than the wait is dropped
    expect(reads.size).toBe(1);
    // a failed read is held like any other, for the same wait, and does not surface as an unhandled rejection
    const failing = () => ((started += 1), Promise.reject(new Error("refused")));
    await expect(reads.get("d", 30, failing)).rejects.toThrow("refused");
    await expect(reads.get("d", 35, start("not asked"))).rejects.toThrow("refused");
    expect(await reads.get("d", 40, start("asked again"))).toBe("asked again");
  });

  it("HC-TR-360 a read still running is the one every later request waits for, past the wait too; a clock that steps back makes a held read old, not young", async () => {
    const reads = new RecentReads<string>(10);
    let started = 0;
    let finish: (answer: string) => void = () => undefined;
    const running = () => ((started += 1), new Promise<string>((resolve) => (finish = resolve)));
    const never = () => ((started += 1), Promise.resolve("a second read"));
    const first = reads.get("k", 0, running);
    expect(reads.get("k", 1, never)).toBe(first); // the same read, not one like it
    expect(reads.get("k", 500, never)).toBe(first); // far past the wait and still running: joined, not doubled
    void reads.get("other", 500, () => Promise.resolve("x")); // a miss elsewhere purges what is old, and leaves a running read alone
    expect(reads.get("k", 501, never)).toBe(first);
    expect(started).toBe(1);
    finish("done");
    expect(await first).toBe("done");
    await Promise.resolve(); // the read is marked finished one turn after it answers
    // finished at last: it began at 0, so by 501 its wait is long over and the exchange is asked again
    expect(await reads.get("k", 501, never)).toBe("a second read");
    expect(started).toBe(2);
    // the clock stepped back to before that read began: it is not served as if it were fresh for as long as the step was
    expect(await reads.get("k", 100, () => ((started += 1), Promise.resolve("after the step back")))).toBe("after the step back");
    expect(started).toBe(3);
  });

  it("HC-TR-360 a key replaced under the same name never serves the account read with the old key", async () => {
    later();
    expect((await account()).status).toBe(200);
    const asked = on.accountReader.calls.length;
    expect((await link(on, admin, adminBroker)).status).toBe(201); // the same label: the row is replaced
    expect((await account()).status).toBe(200);
    expect(on.accountReader.calls.slice(asked)).toEqual(["verify abcd", "balances abcd", "positions abcd"]);
  });

  it("HC-TR-360 nobody reads a key that is not theirs, and an id that is no key is not found", async () => {
    expect((await on.request(`/v1/credentials/${keyId}/account`, { cookie: customer })).status).toBe(404);
    expect((await on.request("/v1/credentials/crd_nothing/account", { cookie: admin })).status).toBe(404);
    expect((await on.request(`/v1/credentials/${keyId}/account`)).status).toBe(401);
    expect((await on.request("/v1/credentials/read-only")).status).toBe(401);
  });
});

describe("HC-TR-360 a CoinSwitch key opens no order path (ADR-179)", () => {
  it("HC-TR-360 with a key stored, live preview, live place, the positions list and its exits all refuse the venue, and no order is asked of any client", async () => {
    const broker = await brokerOn(on, customer);
    const key = await storeKey(on, customerId, broker);
    const created = await json<Strategy>(await on.request("/v1/strategies", { cookie: customer, json: { name: "CoinSwitch paper", asset: "BTC", venue: "coinswitch", legs: [CS_CALL] } }));
    // paper still works, and the key the exchange has is recorded on the trade as for any exchange (ADR-068)
    expect((await on.request(`/v1/strategies/${created.id}/start`, { cookie: customer, json: { mode: "paper", brokerId: broker, entries: {} } })).status).toBe(200);
    const preview = await json<{ ok: boolean; reasons: string[] }>(await on.request(`/v1/strategies/${created.id}/live/preview`, { cookie: customer, json: { brokerId: broker } }));
    expect(preview.ok).toBe(false);
    expect(preview.reasons).toContain(DATA_ONLY);
    const place = await on.request(`/v1/strategies/${created.id}/live/place`, { cookie: customer, json: { confirm: "LIVE", brokerId: broker, idempotencyKey: "key-coinswitch-0001", expected: {} } });
    expect(place.status).toBe(409);
    expect(await message(place)).toContain(DATA_ONLY);
    const positions = await on.request(`/v1/strategies/live/positions?brokerId=${broker}&accountId=${key}`, { cookie: customer });
    expect(positions.status).toBe(409);
    expect(await message(positions)).toBe(DATA_ONLY);
    const exit = await on.request("/v1/strategies/live/positions/exit", { cookie: customer, json: { brokerId: broker, accountId: key, productIds: [1], idempotencyKey: "key-coinswitch-0002" } });
    expect(exit.status).toBe(409);
    expect(await message(exit)).toBe(DATA_ONLY);
    // an admin, who may read the account, is refused on the order path the same way
    const adminPositions = await on.request(`/v1/strategies/live/positions?brokerId=${adminBroker}`, { cookie: admin });
    expect(adminPositions.status).toBe(409);
    expect(await message(adminPositions)).toBe(DATA_ONLY);
    expect(on.trading.placed).toEqual([]);
    expect(() => on.deps.tradingFor("coinswitch")).toThrow("Venue coinswitch has no trading client");
    // the key can still be removed, and the paper trade stops naming it
    expect((await on.request(`/v1/credentials/${key}`, { cookie: customer, method: "DELETE" })).status).toBe(204);
    const [after] = await on.db.select({ accountId: strategies.accountId, status: strategies.status }).from(strategies).where(eq(strategies.id, created.id));
    expect(after).toEqual({ accountId: null, status: "paper" });
  });

  it("HC-TR-360 the fills job reads the keys that trade and leaves a read-only key alone: not asked, and not shown as an account whose read failed", async () => {
    const broker = await brokerOn(on, customer);
    const key = await storeKey(on, customerId, broker);
    const out = await ingestFills(on.deps, { userId: customerId });
    expect(out.accounts).toBe(1); // the customer's Delta key from the test above
    expect(out.errors).toEqual([]);
    expect(await on.db.select().from(fillWatermarks).where(eq(fillWatermarks.accountId, key))).toEqual([]);
    const verified = await computeVerified(on.deps, customerId);
    expect(verified.accounts).toHaveLength(1);
    expect(verified.accounts.map((a) => a.accountId)).not.toContain(key);
    await on.db.delete(brokerCredentials).where(and(eq(brokerCredentials.id, key), eq(brokerCredentials.userId, customerId)));
  });
});
