/**
 * A read-only check of Delta Exchange India's TESTNET order history (ADR-177, GAPS #210 a): the questions asked and
 * the report written. The command that runs it is `check-delta-order-history.ts` beside this file.
 *
 * Why: the order sync looks an order whose answer was lost up in `GET /v2/orders/history` (ADR-176). That call was
 * built from Delta's page and had never been seen to answer. This script asks the testnet the questions the repair
 * rests on and writes what came back to a report file.
 *
 * What it sends: signed GET requests, to the testnet only (about fifteen when the account holds an order HapieCoin
 * placed, at most about thirty). It places, changes and cancels nothing: every request goes through
 * `readOnlyTestnetFetch`, which refuses any method but GET and any host but the testnet's.
 *
 * The key: the trader's own TESTNET key, allowed for this machine's IP, given by the caller. A key or secret that
 * holds a space, a line break or a control character is refused before anything is sent, and the text of an error
 * from the network layer is never passed on, because such a text can quote a header. Neither value is printed or
 * written to the report.
 *
 * The report: shapes, counts, states, cursors and a verdict per question. No key, no signature, no header. It does
 * name the testnet account's order ids and one order's size and fill price.
 */
import { writeFileSync } from "node:fs";
import { DELTA_INDIA_TESTNET_REST, readOnlyTestnetFetch } from "../src/delta/read-only.js";
import { DeltaTradingClientImpl, type TradingFetch, signDeltaRequest } from "../src/delta/trading.js";

const BASE = DELTA_INDIA_TESTNET_REST;
/** Between two requests, so the check stays far inside the exchange's rate limit. */
const PAUSE_MS = 350;
/** How far before an order's row the order sync starts its history read (LOST_ANSWER_LOOKBACK_MS in the API). */
const LOOKBACK_MS = 10 * 60_000;
/** How far back the wide reads go when the plain ones list nothing. */
const WIDE_MS = 180 * 24 * 3_600_000;
const H = "/v2/orders/history";

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** An instant in milliseconds as Delta's microseconds. */
const micros = (ms: number): string => String(Math.floor(ms) * 1000);

interface Answer {
  status: number | null;
  success: boolean;
  errorCode: string | null;
  errorContext: unknown;
  rows: Row[] | null;
  result: unknown;
  meta: Row | null;
  transport: string | null;
}

interface Probe {
  name: string;
  request: string;
  status: number | null;
  success: boolean;
  errorCode: string | null;
  transport: string | null;
  rows: number | null;
  /** How the page says whether more follows: the kind of `meta.after`. */
  cursor: string;
  metaKeys: string[];
  rowKeys: string[];
  states: Record<string, number>;
  withClientOrderId: number;
  /** Rows the client's order schema would not read (its fields and their types, checked here by hand). */
  unreadableRows: number;
  rowOrder: string;
}

/** An instant in milliseconds from ISO text that names its zone, or an epoch in seconds, milliseconds or microseconds. */
function instantMs(v: unknown): number | null {
  if (typeof v === "string") {
    // text with no zone would be read as this machine's local time
    if (!/(Z|[+-]\d\d:?\d\d)$/.test(v)) return null;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof v === "number") return v > 1e14 ? v / 1000 : v > 1e11 ? v : v * 1000;
  return null;
}
const createdMs = (row: Row): number | null => instantMs(row["created_at"]);

function cursorKind(meta: Row | null): string {
  if (meta === null) return "no meta block";
  if (!("after" in meta)) return "meta without after";
  const after = meta["after"];
  if (after === null) return "after: null";
  if (after === "") return "after: empty string";
  return typeof after === "string" ? `after: string of ${after.length} characters` : `after: ${typeof after}`;
}
const cursorOf = (a: Answer): string | null => {
  const after: unknown = a.meta?.["after"];
  return typeof after === "string" && after !== "" ? after : null;
};

function rowOrderOf(rows: Row[]): string {
  const at = rows.map(createdMs);
  if (rows.length < 2) return "fewer than two rows";
  if (at.some((x) => x === null)) return "a row has no readable created_at";
  const times = at as number[];
  const down = times.every((x, i) => i === 0 || x <= times[i - 1]!);
  const up = times.every((x, i) => i === 0 || x >= times[i - 1]!);
  return down && up ? "all at one instant" : down ? "newest first" : up ? "oldest first" : "mixed";
}

/**
 * Whether the client's strict order schema (`RawOrder` in `../src/delta/trading.ts`, not exported) would read the row:
 * the same fields and types, written out by hand. The schema itself is exercised by `findOrder`, on the row it matches.
 */
function readable(row: Row): boolean {
  const state = row["state"];
  const side = row["side"];
  const absent = (v: unknown) => v === null || v === undefined;
  const price = (v: unknown) => absent(v) || typeof v === "string" || typeof v === "number";
  return (
    typeof row["id"] === "number" &&
    typeof row["product_id"] === "number" &&
    typeof row["size"] === "number" &&
    (side === "buy" || side === "sell") &&
    (state === "open" || state === "pending" || state === "closed" || state === "cancelled") &&
    (absent(row["client_order_id"]) || typeof row["client_order_id"] === "string") &&
    (row["unfilled_size"] === undefined || typeof row["unfilled_size"] === "number") &&
    price(row["average_fill_price"]) &&
    price(row["limit_price"])
  );
}

function probe(name: string, request: string, a: Answer): Probe {
  const rows = a.rows ?? [];
  const states: Record<string, number> = {};
  for (const r of rows) {
    const s = typeof r["state"] === "string" ? r["state"] : "(none)";
    states[s] = (states[s] ?? 0) + 1;
  }
  return {
    name,
    request,
    status: a.status,
    success: a.success,
    errorCode: a.errorCode,
    transport: a.transport,
    rows: a.rows === null ? null : rows.length,
    cursor: cursorKind(a.meta),
    metaKeys: a.meta === null ? [] : Object.keys(a.meta).sort(),
    rowKeys: [...new Set(rows.flatMap((r) => Object.keys(r)))].sort(),
    states,
    withClientOrderId: rows.filter((r) => typeof r["client_order_id"] === "string" && r["client_order_id"] !== "").length,
    unreadableRows: request.includes("/v2/orders") ? rows.filter((r) => !readable(r)).length : 0,
    rowOrder: rowOrderOf(rows),
  };
}

const filled = (r: Row): boolean => r["state"] === "closed" && r["average_fill_price"] !== null && r["average_fill_price"] !== undefined;
const clientIdOf = (r: Row): string => (typeof r["client_order_id"] === "string" ? r["client_order_id"] : "");
const refusal = (a: Answer): string => `refused: ${a.transport ?? a.errorCode ?? `HTTP ${a.status}`}`;

export interface CheckOptions {
  apiKey: string;
  apiSecret: string;
  /** What carries a request once the read-only guard has let it through (the network, in the real run). */
  inner: TradingFetch;
  /** Where the report is written. */
  report: string;
  /** Between two requests (350 ms unless a test says otherwise). */
  pauseMs?: number;
  /** Where the lines for the terminal go (the console unless a test says otherwise). */
  log?: (line: string) => void;
}

/** A key or a secret is printable text with no space in it; anything else is refused without being shown. */
const CREDENTIAL = /^[\x21-\x7e]+$/;

/** Ask the questions and write the report; the exit code: 0 all asked, 1 the call did not answer, 2 no known order to try the lookup on. */
export async function runCheck(opts: CheckOptions): Promise<number> {
  const { apiKey, apiSecret, report } = opts;
  if (!CREDENTIAL.test(apiKey) || !CREDENTIAL.test(apiSecret)) throw new Error("the key or the secret is empty or holds a space, a line break or a control character: nothing was sent");
  const pauseMs = opts.pauseMs ?? PAUSE_MS;
  const log = opts.log ?? ((line: string) => console.log(line));
  const creds = { apiKey, apiSecret };
  const transport = readOnlyTestnetFetch(opts.inner);

  const get = async (path: string, query = ""): Promise<Answer> => {
    await sleep(pauseMs);
    const req = signDeltaRequest({ baseUrl: BASE, method: "GET", path, ...(query === "" ? {} : { query }), apiKey, apiSecret, timestamp: Math.floor(Date.now() / 1000) });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const none: Answer = { status: null, success: false, errorCode: null, errorContext: null, rows: null, result: null, meta: null, transport: null };
    try {
      const res = await transport(req.url, { method: "GET", headers: req.headers, signal: controller.signal });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        return { ...none, status: res.status, transport: "the answer is not JSON" };
      }
      const body = isRow(json) ? json : {};
      const error = isRow(body["error"]) ? body["error"] : null;
      const result = body["result"];
      return { status: res.status, success: body["success"] === true, errorCode: error !== null && typeof error["code"] === "string" ? error["code"] : null, errorContext: error === null ? null : (error["context"] ?? null), rows: Array.isArray(result) ? result.filter(isRow) : null, result, meta: isRow(body["meta"]) ? body["meta"] : null, transport: null };
    } catch (e) {
      // never the error's own text: the network layer can quote a header in it
      const message = e instanceof Error ? e.message : "";
      return { ...none, transport: e instanceof Error && e.name === "AbortError" ? "timed out" : message.startsWith("read-only: ") ? message : "the request could not be sent" };
    } finally {
      clearTimeout(timer);
    }
  };

  const probes: Probe[] = [];
  const verdicts: Record<string, unknown> = {};
  const finish = (code: number): number => {
    writeFileSync(report, `${JSON.stringify({ checkedAt: new Date().toISOString(), host: BASE, verdicts, probes }, null, 2)}\n`);
    log(`\nReport written to ${report}`);
    return code;
  };

  // 1. is the call served at all, and what does a row look like
  const first = await get(H, "page_size=5");
  probes.push(probe("history, five rows, no product filter", `GET ${H}?page_size=5`, first));
  verdicts["served"] = first.success;
  if (!first.success) {
    log(`The order-history call did not answer: ${first.transport ?? `HTTP ${first.status} ${first.errorCode ?? ""}`}`);
    if (first.errorCode === "ip_not_whitelisted_for_api_key") {
      const ip: unknown = isRow(first.errorContext) ? first.errorContext["client_ip"] : null;
      log(`  The key is not allowed for this machine's IP. Add the IP on the testnet's API key page${typeof ip === "string" ? `: ${ip} (shown here only, it is not in the report)` : "."}`);
    }
    if (first.errorCode === "invalid_api_key" || first.errorCode === "unauthorized") log("  The testnet does not know this key or its secret. A production key does not work on the testnet.");
    return finish(1);
  }
  if (first.rows !== null && first.rows[0]) verdicts["rowShape"] = Object.fromEntries(Object.entries(first.rows[0]).map(([k, v]) => [k, v === null ? "null" : typeof v]));

  // 2. find a filled order HapieCoin placed (client order id `hc-...`), newest pages first, three pages at most
  const seen = new Map<unknown, Row>();
  const keep = (a: Answer): void => {
    if (a.success && a.rows !== null) for (const r of a.rows) if (!seen.has(r["id"])) seen.set(r["id"], r);
  };
  let after: string | null = null;
  for (let page = 1; page <= 3; page += 1) {
    const query: string = `page_size=100${after === null ? "" : `&after=${encodeURIComponent(after)}`}`;
    const a = await get(H, query);
    probes.push(probe(`history, page ${page} of at most 3, no product filter`, `GET ${H}?${after === null ? "page_size=100" : "page_size=100&after=<cursor>"}`, a));
    if (!a.success || a.rows === null) break;
    keep(a);
    after = cursorOf(a);
    if (after === null) break;
  }
  verdicts["rowsWithoutAProductFilter"] = seen.size;
  const pick = (): Row | undefined => {
    const rows = [...seen.values()];
    return rows.find((r) => filled(r) && clientIdOf(r).startsWith("hc-")) ?? rows.find((r) => filled(r) && clientIdOf(r) !== "");
  };
  let known = pick();
  if (!known) {
    // the plain read listed no such order. It may want a time range: ask for the last 180 days outright
    const wide = await get(H, `start_time=${micros(Date.now() - WIDE_MS)}&end_time=${micros(Date.now())}&page_size=100`);
    probes.push(probe("history, the last 180 days named outright", `GET ${H}?start_time=<180 days ago, microseconds>&end_time=<now, microseconds>&page_size=100`, wide));
    keep(wide);
    verdicts["rowsWithATimeRange"] = wide.rows?.length ?? null;
    known = pick();
  }
  if (!known) {
    // or it may want a product: ask by product, the products taken from the account's own newest fills
    let fills = await get("/v2/fills", "page_size=100");
    probes.push(probe("the account's newest fills, for their product ids", "GET /v2/fills?page_size=100", fills));
    if (fills.success && (fills.rows ?? []).length === 0) {
      fills = await get("/v2/fills", `start_time=${micros(Date.now() - WIDE_MS)}&end_time=${micros(Date.now())}&page_size=100`);
      probes.push(probe("fills, the last 180 days named outright", "GET /v2/fills?start_time=<180 days ago, microseconds>&end_time=<now, microseconds>&page_size=100", fills));
    }
    verdicts["fillsRead"] = fills.rows?.length ?? null;
    // whether the account holds anything at all: a position open now means it has traded
    const positions = await get("/v2/positions/margined");
    probes.push(probe("open positions", "GET /v2/positions/margined", positions));
    verdicts["openPositions"] = positions.success ? (positions.rows?.length ?? null) : refusal(positions);
    const ids = [...new Set([...(fills.rows ?? []), ...(positions.rows ?? [])].map((r) => r["product_id"]).filter((x): x is number => typeof x === "number"))].slice(0, 20);
    verdicts["productsFromFillsAndPositions"] = ids.length;
    for (let i = 0; i < ids.length && !known; i += 10) {
      const batch = ids.slice(i, i + 10);
      const a = await get(H, `product_ids=${batch.join(",")}&page_size=100`);
      probes.push(probe(`history for ${batch.length} products of the fills and positions`, `GET ${H}?product_ids=<${batch.length} product ids>&page_size=100`, a));
      keep(a);
      known = pick();
    }
  }
  const rows = [...seen.values()];
  verdicts["rowsRead"] = rows.length;
  verdicts["rowsWithClientOrderId"] = rows.filter((r) => clientIdOf(r) !== "").length;
  verdicts["hapiecoinOrders"] = rows.filter((r) => clientIdOf(r).startsWith("hc-")).length;
  // how an order that did not fill whole is listed, over every closed order read
  verdicts["statesSeen"] = rows.reduce<Record<string, number>>((n, r) => ({ ...n, [String(r["state"])]: (n[String(r["state"])] ?? 0) + 1 }), {});
  verdicts["cancellationReasons"] = rows.reduce<Record<string, number>>((n, r) => (typeof r["cancellation_reason"] === "string" ? { ...n, [r["cancellation_reason"]]: (n[r["cancellation_reason"]] ?? 0) + 1 } : n), {});
  verdicts["closedWithUnfilledSize"] = rows.filter((r) => r["state"] === "closed" && typeof r["unfilled_size"] === "number" && r["unfilled_size"] > 0).length;
  verdicts["closedWithoutFillPrice"] = rows.filter((r) => r["state"] === "closed" && !filled(r)).length;
  if (!known || typeof known["product_id"] !== "number") {
    verdicts["knownOrder"] = null;
    log("No filled order with a client order id was found among the closed orders read: the shape questions are answered, the lookup itself could not be tried.");
    log(rows.length === 0 ? "  The account behind this key shows no closed order at all. If HapieCoin trades on another account (a sub-account), make the key there." : "  The closed orders read carry no client order id that HapieCoin gave.");
    log("  Or place one live trade of the smallest size on the testnet from HapieCoin on this account, then run this again.");
    return finish(2);
  }
  const productId = known["product_id"];
  const clientOrderId = clientIdOf(known);
  const at = createdMs(known);
  verdicts["knownOrder"] = { id: known["id"], clientOrderId, placedByHapieCoin: clientOrderId.startsWith("hc-"), productId, state: known["state"], size: known["size"], unfilledSize: known["unfilled_size"] ?? null, averageFillPrice: known["average_fill_price"], orderType: known["order_type"] ?? null, createdAt: known["created_at"] ?? null, updatedAt: known["updated_at"] ?? null };
  /** Whether the page lists the order; null when the read failed, or when more pages follow and it is not on this one. */
  const lists = (a: Answer, order: Row): boolean | null => {
    if (!a.success || a.rows === null) return null;
    if (a.rows.some((r) => r["id"] === order["id"])) return true;
    return cursorOf(a) === null ? false : null;
  };

  if (at === null) {
    verdicts["startTime"] = "the order has no created_at that names its zone, so the start-time questions were not asked";
  } else {
    // 3. the request the order sync sends: by product, from ten minutes before the order, in microseconds
    const exact = await get(H, `product_ids=${productId}&start_time=${micros(at - LOOKBACK_MS)}&page_size=100`);
    probes.push(probe("the order sync's own request", `GET ${H}?product_ids=${productId}&start_time=<10 min before the order, microseconds>&page_size=100`, exact));
    verdicts["syncRequestListsTheOrder"] = lists(exact, known);
    // 4. a start one second after the order was created: is it still listed
    const later = await get(H, `product_ids=${productId}&start_time=${micros(at + 1000)}&page_size=100`);
    probes.push(probe("start one second after the order", `GET ${H}?product_ids=${productId}&start_time=<1 s after the order, microseconds>&page_size=100`, later));
    const still = lists(later, known);
    verdicts["startAfterTheOrderHidesIt"] = still === null ? null : !still;
    // 5. the same start in milliseconds: how a wrong unit is read
    const millis = await get(H, `product_ids=${productId}&start_time=${Math.floor(at - LOOKBACK_MS)}&page_size=100`);
    probes.push(probe("start in milliseconds (the wrong unit)", `GET ${H}?product_ids=${productId}&start_time=<10 min before the order, milliseconds>&page_size=100`, millis));
    verdicts["millisecondStart"] = !millis.success ? refusal(millis) : lists(millis, known) ? `lists the order (${millis.rows?.length ?? 0} rows)` : "does not list the order";
  }
  // 5b. creation or last update: an order whose two instants lie two seconds or more apart, asked for from between them
  const slow = rows.find((r) => {
    const c = createdMs(r);
    const u = instantMs(r["updated_at"]);
    return typeof r["product_id"] === "number" && c !== null && u !== null && u - c >= 2000;
  });
  if (!slow) {
    verdicts["startBetweenCreationAndLastUpdate"] = "no closed order read was last updated two seconds or more after it was created";
  } else {
    const between = Math.floor((createdMs(slow)! + instantMs(slow["updated_at"])!) / 2);
    const mid = await get(H, `product_ids=${String(slow["product_id"])}&start_time=${micros(between)}&page_size=100`);
    probes.push(probe("start between an order's creation and its last update", `GET ${H}?product_ids=<product of that order>&start_time=<between the two instants, microseconds>&page_size=100`, mid));
    const listed = lists(mid, slow);
    verdicts["startBetweenCreationAndLastUpdate"] = listed === null ? null : listed ? "lists the order: the start is held against the last update" : "hides the order: the start is held against the creation";
  }

  // 6. one row a page, then the page its cursor names: the cursor's form, and that it moves on
  const one = await get(H, `product_ids=${productId}&page_size=1`);
  probes.push(probe("one row a page", `GET ${H}?product_ids=${productId}&page_size=1`, one));
  const cursor = cursorOf(one);
  if (cursor !== null) {
    const two = await get(H, `product_ids=${productId}&page_size=1&after=${encodeURIComponent(cursor)}`);
    probes.push(probe("the page the cursor names", `GET ${H}?product_ids=${productId}&page_size=1&after=<cursor>`, two));
    verdicts["cursorMovesOn"] = two.success && two.rows !== null && two.rows.length === 1 && one.rows !== null && one.rows.length === 1 ? two.rows[0]!["id"] !== one.rows[0]!["id"] : null;
  } else {
    verdicts["cursorMovesOn"] = "the one-row page carried no cursor";
  }
  // 7. a page of 200: the largest page
  const big = await get(H, `product_ids=${productId}&page_size=200`);
  probes.push(probe("a page of 200", `GET ${H}?product_ids=${productId}&page_size=200`, big));
  verdicts["pageOf200"] = big.success ? `${big.rows?.length ?? 0} rows, ${cursorKind(big.meta)}` : refusal(big);

  // 8. the two single-order reads, for an order that has filled
  const byId = await get(`/v2/orders/${String(known["id"])}`);
  probes.push(probe("read by order id", "GET /v2/orders/<id of the known order>", byId));
  verdicts["readByOrderId"] = byId.success && isRow(byId.result) ? `state ${String(byId.result["state"])}` : refusal(byId);
  const byClientId = await get(`/v2/orders/client_order_id/${encodeURIComponent(clientOrderId)}`);
  probes.push(probe("read by client order id", "GET /v2/orders/client_order_id/<client order id of the known order>", byClientId));
  verdicts["readByClientOrderId"] = byClientId.success && isRow(byClientId.result) ? `state ${String(byClientId.result["state"])}` : refusal(byClientId);

  // 9. the real client, end to end: the known order is found, a made-up one is absent
  const client = new DeltaTradingClientImpl({ baseUrl: BASE, fetch: transport, timeoutMs: 15_000, minIntervalMs: pauseMs });
  const since = (at ?? Date.now() - 30 * 24 * 3_600_000) - LOOKBACK_MS;
  const found = await client.findOrder(creds, { productId, clientOrderId, since });
  verdicts["findOrderForTheKnownOrder"] = found.status === "found" ? { status: "found", sameOrder: found.order.id === known["id"], state: found.order.state, averageFillPrice: found.order.averageFillPrice } : found;
  const madeUp = await client.findOrder(creds, { productId, clientOrderId: `hc-check-${Date.now()}`, since: Date.now() - LOOKBACK_MS });
  verdicts["findOrderForAMadeUpId"] = madeUp;

  // what the pages said about themselves: a page that came back as full as it was asked for, with and without a cursor
  const history = probes.filter((p) => p.success && p.rows !== null && p.request.includes(H));
  const asked = (p: Probe): number | null => {
    const m = /page_size=(\d+)/.exec(p.request);
    return m ? Number(m[1]) : null;
  };
  verdicts["fullPagesWithACursor"] = history.filter((p) => p.rows === asked(p) && p.cursor.startsWith("after: string")).map((p) => `${p.name}: ${p.rows} rows`);
  verdicts["fullPagesWithoutACursor"] = history.filter((p) => p.rows === asked(p) && !p.cursor.startsWith("after: string")).map((p) => `${p.name}: ${p.rows} rows, ${p.cursor}`);
  verdicts["cursorOnALastPage"] = [...new Set(history.filter((p) => !p.cursor.startsWith("after: string")).map((p) => p.cursor))];
  verdicts["rowOrder"] = [...new Set(history.filter((p) => (p.rows ?? 0) >= 2).map((p) => p.rowOrder))];
  verdicts["unreadableRows"] = history.reduce((n, p) => n + p.unreadableRows, 0);

  log("\nWhat the testnet showed:");
  for (const [k, v] of Object.entries(verdicts)) if (k !== "rowShape") log(`  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return finish(0);
}
