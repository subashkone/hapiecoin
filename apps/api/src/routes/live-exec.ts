/**
 * Live execution service (ADR-025): everything between a strategy and the venue executor. Plans contracts
 * per leg, runs the safeguards, places entry / exit / adjustment orders through the venue's executor
 * (`deps.tradingFor(venue)`, the only order path, trading-safety rule 1; ADR-070), records `strategy_orders`, and
 * reconciles pending orders.
 * Routes call these; nothing here is reachable without a signed-in user's own vault credential.
 */
import { type LivePreview, type LivePreviewLeg, type MindfulPreview, type StrategyOrder, toDecimal, isLiveConfirm } from "@hapiecoin/schema";
import { DEFAULT_VENUE, type DeltaCredentials, type DeltaTradingClient, type FindOrderResult, type PlaceOrderResult, VENUE_REGISTRY, contractsFor, defaultLotSizes, futuresMarginUsd, getVenue, getVenueCore, marginThresholdMissing, roundToTick, shortOptionMarginUsd, type VenueOrder } from "@hapiecoin/venues";
import type { Venue } from "@hapiecoin/schema";
import { and, eq, isNull } from "drizzle-orm";
import { brokerCredentials, brokers, type strategies, strategyLegs, strategyOrders, userSettings, users } from "../db/schema.js";
import type { SessionUser } from "../security/context.js";
import { resealRow } from "../credentials-reseal.js";
import { HttpError, errors } from "../security/errors.js";
import { type AppDeps, newId, errorMessage } from "./shared.js";

export type LegRow = typeof strategyLegs.$inferSelect;
export type OrderRow = typeof strategyOrders.$inferSelect;
export type StrategyRow = typeof strategies.$inferSelect;

const DEFAULT_LOTS: Record<string, string> = defaultLotSizes(getVenue(DEFAULT_VENUE)); // ADR-063
/** Settling assets whose available balance we compare with the worst-loss estimate, in preference order. */
const SETTLING_ASSETS = ["USD", "USDT", "USDC"];

export function exchangeError(message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(502, "EXCHANGE_ERROR", message, details);
}

/** Units per lot for `asset` on `venue` (ADR-070, the web's rule from ADR-069): the trader's Settings lot sizes on the default venue, the venue's listed lot elsewhere. */
export async function lotSizeFor(deps: AppDeps, user: SessionUser, asset: string, venue: string): Promise<string> {
  if (venue !== DEFAULT_VENUE) return (defaultLotSizes(getVenueCore(venue)) as Record<string, string>)[asset] ?? "1";
  const [s] = await deps.db.select({ lotSizes: userSettings.lotSizes }).from(userSettings).where(eq(userSettings.userId, user.id)).limit(1);
  return s?.lotSizes[asset] ?? DEFAULT_LOTS[asset] ?? "1";
}

/** The caller's own exchange credential for `brokerId`, unsealed for this call only. */
/** The venue a broker the user may use (global or their own) trades on; null when there is no such broker. */
export async function brokerVenueOf(deps: AppDeps, user: SessionUser, brokerId: string): Promise<Venue | null> {
  const [b] = await deps.db.select({ venue: brokers.venue }).from(brokers).where(and(eq(brokers.id, brokerId), eq(brokers.scope, "GLOBAL"))).limit(1);
  const [own] = b ? [b] : await deps.db.select({ venue: brokers.venue }).from(brokers).where(and(eq(brokers.id, brokerId), eq(brokers.ownerId, user.id))).limit(1);
  return own?.venue ?? null;
}

/** ADR-065: the refusal a broker of another venue earns for a strategy. */
export function venueMismatch(brokerVenue: Venue, strategyVenue: Venue): string {
  return `This exchange trades on ${brokerVenue}; the strategy is on ${strategyVenue}`;
}

/** ADR-067: the refusal a data-only venue earns for anything live; null when the venue trades. */
export function dataOnlyReason(venue: string): string | null {
  if (!Object.hasOwn(VENUE_REGISTRY, venue)) return null; // a venue the registry does not know is left to the venue-mismatch guard
  const adapter = getVenue(venue);
  return adapter.capabilities.liveTrading ? null : `${adapter.label} is data-only in HapieCoin: no API keys, no live orders (paper trading only)`;
}

/** ADR-065: a broker of another venue cannot place a strategy; `expectedVenue` is the strategy's venue when one is in hand. */
/**
 * The key to trade through (ADR-068): the named account, else the broker's only key. Several keys with none
 * named is a refusal, never a guess: an order or an exit through the wrong sub-account is worse than none.
 */
export async function openCredential(deps: AppDeps, user: SessionUser, brokerId: string, expectedVenue?: Venue, accountId: string | null = null): Promise<DeltaCredentials> {
  return (await resolveAccount(deps, user, brokerId, expectedVenue, accountId)).creds;
}
/** `openCredential` plus the id of the key row it opened, for the routes that record the account on the strategy. */
export async function resolveAccount(deps: AppDeps, user: SessionUser, brokerId: string, expectedVenue?: Venue, accountId: string | null = null): Promise<{ creds: DeltaCredentials; accountId: string; venue: Venue }> {
  const brokerVenue = await brokerVenueOf(deps, user, brokerId);
  if (brokerVenue === null) throw errors.badRequest("Select an exchange...");
  if (expectedVenue !== undefined && brokerVenue !== expectedVenue) throw errors.conflict(venueMismatch(brokerVenue, expectedVenue));
  const dataOnly = dataOnlyReason(brokerVenue);
  if (dataOnly !== null) throw errors.conflict(dataOnly);
  const rows = await deps.db.select().from(brokerCredentials).where(and(eq(brokerCredentials.userId, user.id), eq(brokerCredentials.brokerId, brokerId))).orderBy(brokerCredentials.connectedAt);
  if (rows.length === 0) throw errors.conflict("Connect your exchange in Settings → API Settings to enable live trading");
  let row: (typeof rows)[number] | undefined;
  if (accountId !== null) {
    row = rows.find((r) => r.id === accountId);
    if (!row) throw errors.conflict("The account this strategy traded through is no longer connected · reconnect it in Settings → API Settings");
  } else if (rows.length === 1 && rows[0]) row = rows[0];
  else throw errors.conflict(`This exchange has ${rows.length} accounts connected · pick one`);
  return { creds: await unsealKey(deps, user, brokerId, row), accountId: row.id, venue: brokerVenue };
}

/**
 * One stored key row opened for this call only, and re-sealed under the current vault key when it was still under a
 * previous one (ADR-054). The lines `resolveAccount` always ran, under a name of their own so the read-only account
 * route (ADR-179) opens a key the same way; which key may be opened, and for what, is decided by the caller.
 */
export async function unsealKey(deps: AppDeps, user: SessionUser, brokerId: string, row: typeof brokerCredentials.$inferSelect): Promise<DeltaCredentials> {
  let creds: DeltaCredentials;
  try {
    creds = {
      apiKey: deps.vault.open({ ct: row.apiKeyCt, iv: row.apiKeyIv, tag: row.apiKeyTag, kid: row.keyId }),
      apiSecret: deps.vault.open({ ct: row.apiSecretCt, iv: row.apiSecretIv, tag: row.apiSecretTag, kid: row.keyId }),
    };
  } catch (e) {
    // sealed under a key that is neither current nor in CREDENTIALS_ENC_KEYS_PREVIOUS (or tampered): reconnect (GAPS #42, ADR-054)
    deps.logger.warn({ err: errorMessage(e), userId: user.id, brokerId, kid: row.keyId }, "stored exchange credential cannot be opened");
    throw errors.conflict("Your saved exchange key cannot be decrypted because the server's encryption key changed. Reconnect it in Settings → API Settings.");
  }
  // rotation (ADR-054): a row still under a previous key is re-sealed under the current one on first use
  if (!deps.vault.isCurrent({ kid: row.keyId })) {
    try {
      await resealRow(deps.db, deps.vault, row, creds.apiKey, creds.apiSecret);
      deps.logger.info({ userId: user.id, brokerId, from: row.keyId ?? "legacy", to: deps.vault.kid }, "exchange credential re-sealed under the current key");
    } catch (e) {
      deps.logger.warn({ err: errorMessage(e), userId: user.id, brokerId }, "exchange credential re-seal failed; will retry on next use");
    }
  }
  return creds;
}

/** Kill switches (ADR-025): the operator's env flag and the account flag. */
/** The typed confirmation (ADR-078; HC-TR-186): every live entry names the word, or the route answers 400 with the sentence the dialog shows. */
export function requireLiveConfirm(word: string | undefined | null): void {
  if (!isLiveConfirm(word)) throw errors.badRequest("Type LIVE to confirm a real order");
}

export async function tradingBlockedReason(deps: AppDeps, user: SessionUser): Promise<string | null> {
  if (deps.config.trading.disabled) return "Live trading is paused by the operator";
  const [u] = await deps.db.select({ disabled: users.tradingDisabled }).from(users).where(eq(users.id, user.id)).limit(1);
  return u?.disabled ? "Live trading is disabled for this account" : null;
}

export function toOrder(o: OrderRow): StrategyOrder {
  return {
    id: o.id,
    legId: o.legId,
    purpose: o.purpose,
    batchId: o.batchId,
    orderType: o.orderType,
    limitPrice: o.limitPrice,
    clientOrderId: o.clientOrderId,
    venueOrderId: o.venueOrderId,
    symbol: o.symbol,
    side: o.side,
    size: o.size,
    state: o.state,
    fillPrice: o.fillPrice,
    error: o.error,
    attempts: o.attempts,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

export async function ordersOf(deps: AppDeps, strategyId: string): Promise<OrderRow[]> {
  return deps.db.select().from(strategyOrders).where(eq(strategyOrders.strategyId, strategyId)).orderBy(strategyOrders.createdAt, strategyOrders.id);
}

/** The slice of a leg row the planner and the preview read; the adjustment preview passes synthetic rows for proposed legs. */
export type PlanLeg = Pick<LegRow, "id" | "symbol" | "side" | "lots">;
/** Legs listed without sizing: no venue was asked (a wrong or data-only venue, or a product lookup that failed). */
export function unsizedLegs(legs: readonly PlanLeg[]): LivePreviewLeg[] {
  return legs.map((l) => ({ legId: l.id, symbol: l.symbol, side: l.side, lots: l.lots, contracts: null, contractValue: "0", productState: "unknown", mark: null, notional: "0", marginEstimate: null }));
}

/** Contracts, product state and current mark for each leg through the executor of `venue` (ADR-070: the caller names the strategy venue, never a default); reasons collect what would block a placement. */
export async function planLegs(deps: AppDeps, legs: readonly PlanLeg[], lotSize: string, venue: string): Promise<{ legs: LivePreviewLeg[]; reasons: string[]; unestimatedShorts: string[]; unestimatedFutures: string[]; noThreshold: string[]; unpricedShorts: string[]; futures: number; premiumDebit: number }> {
  const reasons: string[] = [];
  const out: LivePreviewLeg[] = [];
  const unestimatedShorts: string[] = []; // sold options the venue gave no margin parameters or spot for (HC-TR-192)
  const unestimatedFutures: string[] = []; // futures the venue gave no margin parameters or price for (HC-TR-196)
  const unpricedShorts: string[] = []; // sold options the venue gave no mark for (HC-TR-337)
  const noThreshold: string[] = []; // margined legs whose product lists a scaling factor and no threshold for it (HC-TR-295)
  let futures = 0;
  let premiumDebit = 0; // premium the option legs pay (+) or receive (−), USD; a future moves none (HC-TR-196)
  const client = deps.tradingFor(venue); // ADR-070
  for (const l of legs) {
    let product;
    try {
      product = await client.getProduct(l.symbol);
    } catch (e) {
      reasons.push(`${l.symbol}: ${e instanceof Error ? e.message : "product lookup failed"}`);
      out.push(...unsizedLegs([l]));
      continue;
    }
    const contracts = contractsFor(l.lots, lotSize, product.contractValue);
    if (contracts === null) reasons.push(`${l.symbol}: ${l.lots} lots × ${lotSize} is not a whole number of ${product.contractValue}-unit contracts`);
    if (product.state !== "live") reasons.push(`${l.symbol}: product is ${product.state} on the exchange`);
    const { mark, spot } = await client.getTicker(l.symbol);
    const isFuture = product.contractType.endsWith("futures"); // "perpetual_futures", "futures"
    // a perpetual's ticker may carry the index and no mark: its notional (the per-placement cap) and its margin use the same price
    const price = isFuture ? (mark ?? spot) : mark;
    const notional = contracts !== null && price !== null ? toDecimal(contracts * Number(product.contractValue) * Number(price), 2) : "0";
    // HC-TR-192 (ADR-091): a sold option is margined by the exchange as a naked short at placement; estimate it here so the
    // wallet rule can refuse the whole batch before the first order. A bought option carries no estimate (premium only).
    // HC-TR-196 (ADR-095): a future, long or short, pays no premium but is margined on its notional, so it gets an
    // estimate too and its notional is never counted as premium (a hedge of 0.35 BTC used to read as a $28,000 debit).
    const isOption = product.contractType === "call_options" || product.contractType === "put_options";
    const marginEstimate = isFuture
      ? futuresMarginUsd({ contracts, contractValue: product.contractValue, price, initialMarginPct: product.initialMarginPct, initialMarginScalingFactor: product.initialMarginScalingFactor, maxLeverageNotional: product.maxLeverageNotional })
      : l.side === "sell" && isOption
        ? shortOptionMarginUsd({ contracts, contractValue: product.contractValue, spot, initialMarginPct: product.initialMarginPct, initialMarginScalingFactor: product.initialMarginScalingFactor, maxLeverageNotional: product.maxLeverageNotional })
        : null;
    // HC-TR-295: reported like the others, and `preview()` always refuses on it: the venue HAS margin data for this leg,
    // so its missing figure must never fall through to "the older wallet rules alone decide"
    if ((isFuture || (l.side === "sell" && isOption)) && marginEstimate === null && marginThresholdMissing(product)) noThreshold.push(l.symbol);
    if (l.side === "sell" && isOption && marginEstimate === null) unestimatedShorts.push(l.symbol);
    // HC-TR-337 (ADR-167): the margin of a sold option no longer needs its mark, which used to make a sold option without
    // one "unestimated". Without a mark it has no notional, no premium and no price band to be held to: it is named here
    // and `preview()` refuses the placement
    if (l.side === "sell" && isOption && mark === null) unpricedShorts.push(l.symbol);
    // reported, not refused here: `preview()` decides (as it does for the shorts), because an adjustment re-plans its adds
    // AFTER its exits have filled and a ticker blip there must not strand the position behind a refusal
    if (isFuture) futures += 1;
    if (isFuture && marginEstimate === null) unestimatedFutures.push(l.symbol);
    if (!isFuture) premiumDebit += (l.side === "buy" ? 1 : -1) * Number(notional);
    out.push({ legId: l.id, symbol: l.symbol, side: l.side, lots: l.lots, contracts, contractValue: product.contractValue, productState: product.state, mark, notional, marginEstimate });
  }
  return { legs: out, reasons, unestimatedShorts, unestimatedFutures, noThreshold, unpricedShorts, futures, premiumDebit };
}

/**
 * Every check a placement needs, as reasons. `legs` are entries (the per-placement leg and notional caps apply to them);
 * `exits` are reduce-only rows of an adjustment batch (ADR-044): planned for product state and sizing, listed first,
 * never counted against the entry caps because they reduce risk.
 */
/** What one exchange wallet read gave, shared across the strategies of a batch (ADR-087): the balances and the margin the exchange holds. */
export type WalletCache = Map<string, { balances: { asset: string; balance: string; availableBalance: string }[]; marginUsed: string | null }>;

export async function preview(deps: AppDeps, user: SessionUser, strategy: StrategyRow, legs: readonly PlanLeg[], brokerId: string, worstLoss: number | null, exits: readonly PlanLeg[] = [], accountId: string | null = null, mindful: MindfulPreview | null = null, wallets?: WalletCache): Promise<LivePreview> {
  const reasons: string[] = [];
  const blocked = await tradingBlockedReason(deps, user);
  if (blocked) reasons.push(blocked);
  // ADR-065: a broker of another venue is refused before any call reaches that venue
  const brokerVenue = await brokerVenueOf(deps, user, brokerId);
  const dataOnly = brokerVenue === null ? null : dataOnlyReason(brokerVenue);
  // ADR-070: a strategy on a data-only venue has no executor at all, whichever broker was named (or none)
  const strategyDataOnly = dataOnlyReason(strategy.venue);
  const wrongVenue = (brokerVenue !== null && brokerVenue !== strategy.venue) || dataOnly !== null || strategyDataOnly !== null;
  if (brokerVenue !== null && brokerVenue !== strategy.venue) reasons.push(venueMismatch(brokerVenue, strategy.venue));
  if (dataOnly !== null) reasons.push(dataOnly); // ADR-067
  else if (strategyDataOnly !== null) reasons.push(strategyDataOnly);
  const { trading } = deps.config;
  if (legs.length === 0 && exits.length === 0) reasons.push("Add at least one leg to trade");
  if (legs.length > trading.maxLegs) reasons.push(`At most ${trading.maxLegs} legs per live placement`);
  const lotSize = await lotSizeFor(deps, user, strategy.asset, strategy.venue);
  // a wrong or data-only venue asks nobody: the legs are listed unsized and the reasons above already say why
  const none = { reasons: [], unestimatedShorts: [], unestimatedFutures: [], noThreshold: [], unpricedShorts: [], futures: 0, premiumDebit: 0 };
  const exitPlan = wrongVenue ? { legs: unsizedLegs(exits), ...none } : await planLegs(deps, exits, lotSize, strategy.venue);
  const plan = wrongVenue ? { legs: unsizedLegs(legs), ...none } : await planLegs(deps, legs, lotSize, strategy.venue);
  reasons.push(...exitPlan.reasons, ...plan.reasons);
  const notional = plan.legs.reduce((s, l) => s + Number(l.notional), 0);
  if (notional > trading.maxNotionalUsd) reasons.push(`Notional ${toDecimal(notional, 2)} USD exceeds the ${trading.maxNotionalUsd} USD limit per placement`);
  // the premium a net debit pays leaves the wallet at placement whatever the worst loss is, and whether or not the
  // client could estimate one (a calendar's is unknown): the exchange refuses it for margin, so refuse it here (GAPS #81)
  const debit = plan.premiumDebit; // option premium only: a future moves none (HC-TR-196)
  // HC-TR-192 (ADR-091): what the exchange will hold for the short legs, plus the premium paid, must be free before the
  // first order goes out (GAPS #108: a condor whose shorts were refused one by one left a long-only position behind)
  const shortMargin = plan.legs.reduce((sum, l) => sum + (l.marginEstimate === null ? 0 : Number(l.marginEstimate)), 0);
  const marginRequired = plan.legs.some((l) => l.marginEstimate !== null) ? toDecimal(shortMargin + Math.max(debit, 0), 2) : null;
  // a figure that covers only some of the margined legs would read as the whole: when the venue priced one and not another, say so and refuse
  // HC-TR-196: a linear leg has no worst-loss figure to fall back on, so an ENTRY into a future the venue gave no margin
  // parameters or price for is refused outright, before anything is sent; an exit (reduce-only) is never refused for margin
  // HC-TR-295: a leg whose product lists a scaling factor and no threshold is refused whatever else is in the placement
  // (a sold option alone used to pass here with no margin check at all), and is named with its own cause
  const noThreshold = new Set(plan.noThreshold);
  if (noThreshold.size) reasons.push(`The margin for ${plan.noThreshold.join(", ")} could not be estimated (the exchange lists a margin scaling factor and no size threshold for it); nothing was sent`);
  const otherFutures = plan.unestimatedFutures.filter((s) => !noThreshold.has(s));
  const otherShorts = plan.unestimatedShorts.filter((s) => !noThreshold.has(s));
  if (otherFutures.length) reasons.push(`The margin for ${otherFutures.join(", ")} could not be estimated (no margin parameters or price from the exchange); nothing was sent`);
  // HC-TR-337: a sold option the exchange gives no price for is never sent, alone or beside other legs (an exit is not refused here)
  if (plan.unpricedShorts.length) reasons.push(`No price at the exchange for ${plan.unpricedShorts.join(", ")}; nothing was sent`);
  const marginedLegs = plan.futures > 0 ? "the short and futures legs" : "the short legs";
  if (marginRequired !== null && otherShorts.length) reasons.push(`Margin could not be estimated for ${otherShorts.join(", ")} (no margin parameters or spot from the exchange); nothing was sent`);
  let available: string | null = null;
  let availableAsset: string | null = null;
  let marginUsed: string | null = null;
  if (wrongVenue) {
    return { ok: false, reasons, legs: [...exitPlan.legs, ...plan.legs], notional: toDecimal(notional, 2), available, availableAsset, marginUsed, marginRequired: null, limits: { maxLegs: trading.maxLegs, maxNotionalUsd: trading.maxNotionalUsd, markBandPct: trading.markBandPct }, mindful };
  }
  try {
    const creds = await openCredential(deps, user, brokerId, strategy.venue, accountId);
    const client = deps.tradingFor(strategy.venue);
    // a batch previews many strategies against one wallet: the exchange is asked once per account (ADR-087)
    const walletKey = `${brokerId}:${accountId ?? ""}`;
    let wallet = wallets?.get(walletKey);
    if (!wallet) {
      const balances = await client.getBalances(creds);
      let held: string | null = null;
      // the venue has no pre-trade margin estimate; show what it holds right now so the trader sees the real headroom (ADR-029).
      // The figure is informational: when the positions read fails it stays null ("—"), it never blocks the preview
      try {
        const positions = await client.getPositions(creds);
        held = toDecimal(positions.reduce((s, p) => s + (p.margin ? Number(p.margin) : 0), 0), 2);
      } catch (e) {
        deps.logger.warn({ err: errorMessage(e), userId: user.id, brokerId }, "live preview: positions read failed; margin in use unknown");
      }
      wallet = { balances, marginUsed: held };
      wallets?.set(walletKey, wallet);
    }
    marginUsed = wallet.marginUsed;
    const row = SETTLING_ASSETS.map((a) => wallet.balances.find((b) => b.asset === a)).find((b) => b !== undefined);
    if (row) {
      available = row.availableBalance;
      availableAsset = row.asset;
      if (worstLoss !== null && Number.isFinite(worstLoss) && Math.abs(worstLoss) > Number(row.availableBalance)) reasons.push(`Available ${row.asset} ${row.availableBalance} is below the worst-loss estimate ${toDecimal(Math.abs(worstLoss), 2)}`);
      if (debit > Number(row.availableBalance)) reasons.push(`Available ${row.asset} ${row.availableBalance} is below the premium this trade pays (${toDecimal(debit, 2)})`);
      else if (marginRequired !== null && Number(marginRequired) > Number(row.availableBalance)) reasons.push(`Available ${row.asset} ${row.availableBalance} is below the margin the exchange will hold for ${marginedLegs} plus the premium paid (estimate ${marginRequired}); nothing was sent`);
    }
  } catch (e) {
    // the reason matters to the trader (vault, venue, network); log it and show it, never the key material
    deps.logger.warn({ err: errorMessage(e), userId: user.id, brokerId }, "live preview: wallet read failed");
    reasons.push(e instanceof HttpError ? e.message : `Could not read the exchange wallet (${e instanceof Error ? e.message : "unknown error"})`);
  }
  // ADR-084: the pause rides outside `reasons`, so `ok` keeps meaning "refuse" and the pause means "delay"
  return { ok: reasons.length === 0, reasons, legs: [...exitPlan.legs, ...plan.legs], notional: toDecimal(notional, 2), available, availableAsset, marginUsed, marginRequired, limits: { maxLegs: trading.maxLegs, maxNotionalUsd: trading.maxNotionalUsd, markBandPct: trading.markBandPct }, mindful };
}

export interface PlacementOutcome {
  filled: number;
  pending: number;
  failed: number;
  errors: string[];
}

function describeResult(r: PlaceOrderResult): string {
  return r.ok ? "" : r.message;
}

/**
 * Place an order per leg (entry or adjustment) and record it; fills set the leg's entry premium. Market by default;
 * with `orderType` "limit" a leg that has an `expected` mark is sent as a limit at that mark and may rest open
 * (pending) until sync reconciles it. Never throws for a venue refusal: failed legs stay open with a `failed`
 * order the user can retry.
 */
export async function placeEntries(deps: AppDeps, creds: DeltaCredentials, strategy: StrategyRow, legs: readonly LegRow[], plan: readonly LivePreviewLeg[], batchId: string, purpose: "entry" | "adjustment", expected: Record<string, string>, orderType: "market" | "limit" = "market"): Promise<PlacementOutcome> {
  const out: PlacementOutcome = { filled: 0, pending: 0, failed: 0, errors: [] };
  const band = deps.config.trading.markBandPct / 100;
  const client = deps.tradingFor(strategy.venue); // ADR-070
  // HC-TR-192 (ADR-091): buys go out before sells, in their own order, so a short is never the first order of a batch
  // with nothing on the exchange to offset it (GAPS #108); a stable sort keeps the leg order within each side
  const ordered = [...legs].sort((a, b) => (a.side === b.side ? 0 : a.side === "buy" ? -1 : 1));
  for (const l of ordered) {
    const p = plan.find((x) => x.legId === l.id);
    if (!p || p.contracts === null) {
      out.failed += 1;
      out.errors.push(`${l.symbol}: cannot size the order`);
      continue;
    }
    const exp = expected[l.id];
    if (exp !== undefined && p.mark !== null && Math.abs(Number(p.mark) - Number(exp)) / Number(exp) > band) {
      out.failed += 1;
      const msg = `${l.symbol}: mark moved from ${exp} to ${p.mark}, beyond the ${deps.config.trading.markBandPct} % band; preview again`;
      out.errors.push(msg);
      await recordOrder(deps, strategy, l, batchId, purpose, `hc-${l.id}-${await nextAttempt(deps, l.id)}`, p, null, "failed", msg);
      continue;
    }
    const attempt = await nextAttempt(deps, l.id);
    const clientOrderId = `hc-${l.id}-${attempt}`;
    const product = await client.getProduct(l.symbol);
    // a limit rests at the reviewed mark, snapped onto the product's tick toward the passive side
    const limit = orderType === "limit" && exp !== undefined ? roundToTick(exp, product.tickSize, l.side) : null;
    const result = await client.placeOrder(creds, { productId: product.id, size: p.contracts, side: l.side, clientOrderId, reduceOnly: false, ...(limit === null ? {} : { orderType: "limit", limitPrice: limit }) });
    await applyEntryResult(deps, strategy, l, batchId, purpose, clientOrderId, p, result, out, attempt, limit === null ? "market" : "limit", limit);
  }
  return out;
}

async function nextAttempt(deps: AppDeps, legId: string): Promise<number> {
  const rows = await deps.db.select({ attempts: strategyOrders.attempts }).from(strategyOrders).where(eq(strategyOrders.legId, legId));
  return rows.reduce((m, r) => Math.max(m, r.attempts), 0) + 1;
}

async function recordOrder(deps: AppDeps, strategy: StrategyRow, leg: LegRow, batchId: string, purpose: "entry" | "exit" | "adjustment", clientOrderId: string, plan: LivePreviewLeg, venue: { id: number; fill: string | null } | null, state: OrderRow["state"], error: string | null, attempts = 1, orderType: "market" | "limit" = "market", limitPrice: string | null = null): Promise<void> {
  const product = plan.contracts === null ? null : await Promise.resolve().then(() => deps.tradingFor(strategy.venue).getProduct(leg.symbol)).catch(() => null);
  // both instants are this host's clock, the one the wait of ADR-176 is measured on, not the database's
  const at = new Date();
  await deps.db
    .insert(strategyOrders)
    .values({ id: newId("ord"), strategyId: strategy.id, legId: leg.id, batchId, purpose, orderType, limitPrice, clientOrderId, venueOrderId: venue ? String(venue.id) : null, productId: product?.id ?? 0, symbol: leg.symbol, side: leg.side, size: plan.contracts ?? 0, state, fillPrice: venue?.fill ?? null, error, attempts, createdAt: at, updatedAt: at })
    .onConflictDoUpdate({ target: strategyOrders.clientOrderId, set: { venueOrderId: venue ? String(venue.id) : null, state, fillPrice: venue?.fill ?? null, error, attempts, orderType, limitPrice, updatedAt: at } });
}

async function applyEntryResult(deps: AppDeps, strategy: StrategyRow, leg: LegRow, batchId: string, purpose: "entry" | "adjustment", clientOrderId: string, plan: LivePreviewLeg, result: PlaceOrderResult, out: PlacementOutcome, attempts: number, orderType: "market" | "limit" = "market", limitPrice: string | null = null): Promise<void> {
  const now = new Date();
  if (result.ok && result.order.state === "closed" && result.order.averageFillPrice !== null) {
    await recordOrder(deps, strategy, leg, batchId, purpose, clientOrderId, plan, { id: result.order.id, fill: result.order.averageFillPrice }, "filled", null, attempts, orderType, limitPrice);
    await deps.db.update(strategyLegs).set({ entryPrice: result.order.averageFillPrice, price: result.order.averageFillPrice, status: "open", openedAt: now, closedAt: null, exitPrice: null, orderId: String(result.order.id), updatedAt: now }).where(eq(strategyLegs.id, leg.id));
    out.filled += 1;
    return;
  }
  if (result.ok) {
    await recordOrder(deps, strategy, leg, batchId, purpose, clientOrderId, plan, { id: result.order.id, fill: result.order.averageFillPrice }, "pending", null, attempts, orderType, limitPrice);
    await deps.db.update(strategyLegs).set({ orderId: String(result.order.id), openedAt: now, updatedAt: now }).where(eq(strategyLegs.id, leg.id));
    out.pending += 1;
    return;
  }
  if ("unknown" in result && result.unknown) {
    await recordOrder(deps, strategy, leg, batchId, purpose, clientOrderId, plan, null, "pending", result.message, attempts, orderType, limitPrice);
    out.pending += 1;
    out.errors.push(`${leg.symbol}: ${result.message}`);
    return;
  }
  await recordOrder(deps, strategy, leg, batchId, purpose, clientOrderId, plan, null, "failed", describeResult(result), attempts, orderType, limitPrice);
  out.failed += 1;
  out.errors.push(`${leg.symbol}: ${result.message}`);
}

/** Retry every failed entry / adjustment order of the strategy with the same client order id. */
export async function retryFailed(deps: AppDeps, creds: DeltaCredentials, user: SessionUser, strategy: StrategyRow): Promise<PlacementOutcome> {
  const out: PlacementOutcome = { filled: 0, pending: 0, failed: 0, errors: [] };
  // a limit the venue cancelled (sync marks it cancelled) is retried like a refusal, with its type and resting price
  // HC-TR-192: buys before sells here too, so a retried short never goes out ahead of a retried long
  const failed = (await ordersOf(deps, strategy.id)).filter((o) => (o.state === "failed" || o.state === "cancelled") && o.purpose !== "exit").sort((a, b) => (a.side === b.side ? 0 : a.side === "buy" ? -1 : 1));
  if (failed.length === 0) return out;
  const lotSize = await lotSizeFor(deps, user, strategy.asset, strategy.venue);
  const client = deps.tradingFor(strategy.venue); // ADR-070
  for (const o of failed) {
    const [leg] = await deps.db.select().from(strategyLegs).where(eq(strategyLegs.id, o.legId)).limit(1);
    if (!leg || leg.status !== "open") continue;
    const plan = await planLegs(deps, [leg], lotSize, strategy.venue);
    const p = plan.legs[0]!;
    if (p.contracts === null) {
      out.failed += 1;
      out.errors.push(plan.reasons.join("; "));
      continue;
    }
    const product = await client.getProduct(leg.symbol);
    const limit = o.orderType === "limit" && o.limitPrice !== null ? o.limitPrice : null;
    const result = await client.placeOrder(creds, { productId: product.id, size: p.contracts, side: leg.side, clientOrderId: o.clientOrderId, reduceOnly: false, ...(limit === null ? {} : { orderType: "limit", limitPrice: limit }) });
    await applyEntryResult(deps, strategy, leg, o.batchId, o.purpose === "exit" ? "entry" : o.purpose, o.clientOrderId, p, result, out, o.attempts + 1, limit === null ? "market" : "limit", limit);
  }
  return out;
}

/** Reduce-only market order that closes `lots` of a live leg; returns the fill price or throws 502. */
/** What one reduce-only exit did at the venue: the engine (ADR-059 §2.3) decides per outcome whether to retry. */
export type ExitOutcome =
  | { status: "filled"; fill: string }
  /** Accepted and still filling: the order exists, never re-send it; syncOrders books the fill. */
  | { status: "pending"; orderId: number }
  /** The request may or may not have reached the venue: never re-send it; reconcile first. */
  | { status: "unknown"; message: string }
  | { status: "refused"; message: string; retryable: boolean };

export async function tryExit(deps: AppDeps, creds: DeltaCredentials, user: SessionUser, strategy: StrategyRow, leg: LegRow, lots: number, batchId: string): Promise<ExitOutcome> {
  const lotSize = await lotSizeFor(deps, user, strategy.asset, strategy.venue);
  const client = deps.tradingFor(strategy.venue); // ADR-070
  const product = await client.getProduct(leg.symbol).catch((e: unknown) => {
    throw exchangeError(e instanceof Error ? e.message : "product lookup failed");
  });
  const contracts = contractsFor(lots, lotSize, product.contractValue);
  if (contracts === null) throw errors.badRequest(`${leg.symbol}: ${lots} lots is not a whole number of contracts`);
  const attempt = await nextAttempt(deps, leg.id);
  const clientOrderId = `hc-${leg.id}-x${attempt}`;
  const side = leg.side === "buy" ? "sell" : "buy";
  const plan: LivePreviewLeg = { legId: leg.id, symbol: leg.symbol, side, lots, contracts, contractValue: product.contractValue, productState: product.state, mark: null, notional: "0", marginEstimate: null };
  const result = await client.placeOrder(creds, { productId: product.id, size: contracts, side, clientOrderId, reduceOnly: true });
  // the order may exist at the venue from here on: a failure to record it is reported as unknown, never as refused
  const record = async (venue: { id: number; fill: string | null } | null, state: OrderRow["state"], error: string | null): Promise<string | null> => {
    try {
      await recordOrder(deps, strategy, { ...leg, side }, batchId, "exit", clientOrderId, plan, venue, state, error, attempt);
      return null;
    } catch (e) {
      return errorMessage(e);
    }
  };
  if (result.ok && result.order.state === "closed" && result.order.averageFillPrice !== null) {
    const lost = await record({ id: result.order.id, fill: result.order.averageFillPrice }, "closed", null);
    return lost === null ? { status: "filled", fill: result.order.averageFillPrice } : { status: "unknown", message: `filled at the exchange but not recorded (${lost}); sync` };
  }
  if (result.ok) {
    const lost = await record({ id: result.order.id, fill: result.order.averageFillPrice }, "pending", null);
    return lost === null ? { status: "pending", orderId: result.order.id } : { status: "unknown", message: `accepted at the exchange but not recorded (${lost}); sync` };
  }
  if ("unknown" in result && result.unknown) {
    // kept pending so the order sync can find it by client order id, or mark it failed when the venue never saw it
    await record(null, "pending", result.message);
    return { status: "unknown", message: result.message };
  }
  await record(null, "failed", result.message);
  return { status: "refused", message: result.message, retryable: result.retryable };
}

/** The click paths: a fill returns its price, anything else is an error for the trader to act on. */
export async function placeExit(deps: AppDeps, creds: DeltaCredentials, user: SessionUser, strategy: StrategyRow, leg: LegRow, lots: number, batchId: string): Promise<string> {
  const outcome = await tryExit(deps, creds, user, strategy, leg, lots, batchId);
  if (outcome.status === "filled") return outcome.fill;
  if (outcome.status === "pending") throw exchangeError(`${leg.symbol}: the exit order is still filling on the exchange; sync the strategy in a moment`, { orderId: outcome.orderId });
  throw exchangeError(`${leg.symbol}: ${outcome.message}`, outcome.status === "refused" ? { retryable: outcome.retryable } : { unknown: true });
}

/** A pending exit that filled since it was sent (a resting reduce-only order): the caller books the leg (bookExitFills). */
export interface SyncedExitFill {
  legId: string;
  batchId: string;
  symbol: string;
  /** Contracts the order carried. */
  size: number;
  fill: string;
}

/**
 * Reconcile pending orders with the venue: fills set entry premiums, cancellations mark the order failed. Exit fills
 * are returned for the caller to book, so the leg and the running total follow (ADR-059 §2.3).
 */
/** The trader's own reason on a cancelled row, distinct from the reconciler's "cancelled on the exchange". */
export const CANCELLED_FROM_APP = "cancelled from HapieCoin";

/** A resting limit entry the trader can act on (GAPS #61, ADR-083): pending, a limit, not an exit, known to the venue. */
async function restingOrder(deps: AppDeps, strategyId: string, orderId: string): Promise<OrderRow> {
  const [o] = await deps.db.select().from(strategyOrders).where(and(eq(strategyOrders.id, orderId), eq(strategyOrders.strategyId, strategyId))).limit(1);
  if (!o) throw errors.notFound("Order");
  if (o.state !== "pending" || o.orderType !== "limit" || o.purpose === "exit" || o.venueOrderId === null) throw errors.conflict("Only a resting limit entry can be cancelled or re-priced; sync first if the order state looks stale");
  return o;
}

/** The row as it was read: still pending and still that venue order, so a reconciler or a retry that moved it in between is never overwritten. */
function stillThatOrder(o: OrderRow) {
  return and(eq(strategyOrders.id, o.id), eq(strategyOrders.state, "pending"), eq(strategyOrders.venueOrderId, o.venueOrderId ?? ""));
}

/**
 * Book what the venue reports after a cancel or an edit: a fill that beat the click is a fill, a cancel is a cancel
 * with the given reason, an order still resting has the venue's price written back (an edit whose answer was lost).
 */
async function bookVenueAnswer(deps: AppDeps, o: OrderRow, venue: VenueOrder | null, cancelReason: string): Promise<"filled" | "cancelled" | "resting" | "unknown"> {
  const now = new Date();
  if (venue && venue.state === "closed" && venue.averageFillPrice !== null) {
    await deps.db.update(strategyOrders).set({ state: "filled", fillPrice: venue.averageFillPrice, error: null, updatedAt: now }).where(stillThatOrder(o));
    await deps.db.update(strategyLegs).set({ entryPrice: venue.averageFillPrice, price: venue.averageFillPrice, orderId: String(venue.id), updatedAt: now }).where(eq(strategyLegs.id, o.legId));
    return "filled";
  }
  if (venue && venue.state === "cancelled") {
    await deps.db.update(strategyOrders).set({ state: "cancelled", error: cancelReason, updatedAt: now }).where(stillThatOrder(o));
    return "cancelled";
  }
  if (venue) {
    if (venue.limitPrice !== null && venue.limitPrice !== o.limitPrice) await deps.db.update(strategyOrders).set({ limitPrice: venue.limitPrice, updatedAt: now }).where(stillThatOrder(o));
    return "resting";
  }
  return "unknown";
}

/**
 * Cancel a resting limit entry on the exchange (HC-TR-187). Risk-reducing, so no typed word; the venue is read back after
 * the cancel so a fill that beat the click is booked as a fill, never reported as a failed cancel. The leg stays open with
 * no entry price, as after an exchange-side cancel, so Retry keeps working.
 */
export async function cancelResting(deps: AppDeps, creds: DeltaCredentials, strategy: StrategyRow, orderId: string): Promise<"cancelled" | "filled"> {
  const o = await restingOrder(deps, strategy.id, orderId);
  const client = deps.tradingFor(strategy.venue); // ADR-070
  const productId = o.productId || (await client.getProduct(o.symbol)).id; // 0 when the product lookup failed at placement
  const venueId = Number(o.venueOrderId);
  const accepted = await client.cancelOrder(creds, venueId, productId);
  // a cancel the venue refused because it had already cancelled the order is the exchange's cancel, not the trader's
  const outcome = await bookVenueAnswer(deps, o, await client.getOrder(creds, venueId), accepted ? CANCELLED_FROM_APP : "cancelled on the exchange");
  if (outcome === "cancelled" || outcome === "filled") return outcome;
  if (accepted && outcome === "unknown") {
    // the venue took the cancel but the read-back failed: the cancel is the venue's last word
    await deps.db.update(strategyOrders).set({ state: "cancelled", error: CANCELLED_FROM_APP, updatedAt: new Date() }).where(stillThatOrder(o));
    return "cancelled";
  }
  throw errors.conflict(accepted ? "The exchange accepted the cancel but still reports the order open; sync again in a moment" : "The exchange did not cancel the order; sync and try again");
}

/**
 * Move a resting limit entry's price in place (HC-TR-188): the same venue order and client order id, the price snapped to
 * the product tick toward the passive side like a fresh limit. A fill on the new price comes back booked; a refusal is
 * re-read from the venue so a fill or a cancel that beat the edit is booked before the refusal is reported.
 */
export async function repriceResting(deps: AppDeps, creds: DeltaCredentials, strategy: StrategyRow, orderId: string, limitPrice: string): Promise<{ outcome: "filled" | "resting"; limitPrice: string }> {
  const o = await restingOrder(deps, strategy.id, orderId);
  const client = deps.tradingFor(strategy.venue); // ADR-070
  const product = await client.getProduct(o.symbol);
  const price = roundToTick(limitPrice, product.tickSize, o.side);
  const venueId = Number(o.venueOrderId);
  const result = await client.editOrder(creds, { orderId: venueId, productId: o.productId || product.id, limitPrice: price });
  const now = new Date();
  if (result.ok) {
    const held = result.order.limitPrice ?? price; // what the venue says it holds, else what it accepted
    if (result.order.state === "closed" && result.order.averageFillPrice !== null) {
      await deps.db.update(strategyOrders).set({ state: "filled", fillPrice: result.order.averageFillPrice, limitPrice: held, error: null, updatedAt: now }).where(stillThatOrder(o));
      await deps.db.update(strategyLegs).set({ entryPrice: result.order.averageFillPrice, price: result.order.averageFillPrice, orderId: String(result.order.id), updatedAt: now }).where(eq(strategyLegs.id, o.legId));
      return { outcome: "filled", limitPrice: held };
    }
    await deps.db.update(strategyOrders).set({ limitPrice: held, error: null, updatedAt: now }).where(stillThatOrder(o));
    return { outcome: "resting", limitPrice: held };
  }
  const outcome = await bookVenueAnswer(deps, o, await client.getOrder(creds, venueId), "cancelled on the exchange");
  if (outcome === "filled") throw errors.conflict("The order filled before the new price reached the exchange; it is booked at the fill");
  if (outcome === "cancelled") throw errors.conflict("The exchange had already cancelled the order; it is booked as cancelled, Retry sends it again");
  throw errors.conflict(result.message);
}

/** How far before an order was first sent the closed orders are read from, when its answer was lost (ADR-176): room for two clocks that disagree. */
export const LOST_ANSWER_LOOKBACK_MS = 10 * 60_000;

/**
 * An order stored with no exchange id (its answer was lost), looked up by its client order id among the exchange's
 * open orders and then its closed ones (ADR-176, GAPS #209). The closed orders are read from before the order's row
 * was first written, so every send under this client order id is covered, a Retry's included.
 */
async function findLostOrder(client: DeltaTradingClient, creds: DeltaCredentials, o: OrderRow): Promise<FindOrderResult> {
  let productId = o.productId;
  if (!productId) {
    // 0 when the product lookup failed as the row was written: without the product nothing can be said about the order
    const product = await client.getProduct(o.symbol).catch(() => null);
    if (!product) return { status: "unreadable", reason: `${o.symbol} could not be looked up on the exchange` };
    productId = product.id;
  }
  return client.findOrder(creds, { productId, clientOrderId: o.clientOrderId, since: o.createdAt.getTime() - LOST_ANSWER_LOOKBACK_MS });
}

/** The message of an order whose answer was lost, once the exchange has answered that it lists no such order (ADR-176). */
export const LOST_AND_ABSENT = "the answer was lost and the exchange lists no such order";

/**
 * Reconcile the strategy's pending orders with the venue. An order with no exchange id is called failed only when the
 * exchange answered, lists it neither open nor closed, and its last send is `lostAnswerGraceMs` old (ADR-176); when
 * the exchange cannot be read, or it is too early to believe "not listed", the row is left as it is, pending, so
 * nothing sends it again. A CANCELLED order found under its client order id is held to the same wait: it may be an
 * earlier order under that id (a limit that was cancelled and then sent again), with the one just sent not listed yet.
 */
export async function syncOrders(deps: AppDeps, creds: DeltaCredentials, strategy: StrategyRow): Promise<{ updated: number; exitFills: SyncedExitFill[] }> {
  const pending = (await ordersOf(deps, strategy.id)).filter((o) => o.state === "pending");
  let updated = 0;
  const exitFills: SyncedExitFill[] = [];
  const now = new Date();
  const client = deps.tradingFor(strategy.venue); // ADR-070
  for (const o of pending) {
    let venue: VenueOrder | null;
    if (o.venueOrderId) {
      venue = await client.getOrder(creds, Number(o.venueOrderId));
      if (!venue && o.productId) venue = (await client.listOpenOrders(creds, [o.productId])).find((v) => v.clientOrderId === o.clientOrderId) ?? null;
      if (!venue) continue;
    } else {
      const looked = await findLostOrder(client, creds, o);
      if (looked.status === "unreadable") {
        deps.logger.warn({ strategyId: strategy.id, orderId: o.id, symbol: o.symbol, reason: looked.reason }, "order sync: an order whose answer was lost could not be confirmed; left pending");
        continue;
      }
      if (looked.status === "absent" || looked.order.state === "cancelled") {
        // an order the exchange is still working on, or one its history does not show yet, is not listed either; and a
        // cancelled order under this id may be an earlier one. Neither is believed until the last send is old enough
        if (now.getTime() - o.updatedAt.getTime() < deps.config.trading.lostAnswerGraceMs) continue;
        // only the row as it was read: one a Retry has moved in between is not written over
        const verdict = looked.status === "absent" ? { state: "failed" as const, error: LOST_AND_ABSENT } : { state: "cancelled" as const, venueOrderId: String(looked.order.id), error: "cancelled on the exchange" };
        const claimed = await deps.db
          .update(strategyOrders)
          .set({ ...verdict, updatedAt: now })
          .where(and(eq(strategyOrders.id, o.id), eq(strategyOrders.state, "pending"), isNull(strategyOrders.venueOrderId), eq(strategyOrders.attempts, o.attempts)))
          .returning({ id: strategyOrders.id });
        updated += claimed.length;
        continue;
      }
      venue = looked.order;
    }
    if (venue.state === "closed" && venue.averageFillPrice !== null) {
      await deps.db.update(strategyOrders).set({ state: o.purpose === "exit" ? "closed" : "filled", venueOrderId: String(venue.id), fillPrice: venue.averageFillPrice, error: null, updatedAt: now }).where(eq(strategyOrders.id, o.id));
      if (o.purpose !== "exit") await deps.db.update(strategyLegs).set({ entryPrice: venue.averageFillPrice, price: venue.averageFillPrice, orderId: String(venue.id), updatedAt: now }).where(eq(strategyLegs.id, o.legId));
      else exitFills.push({ legId: o.legId, batchId: o.batchId, symbol: o.symbol, size: o.size, fill: venue.averageFillPrice });
      updated += 1;
    } else if (venue.state === "cancelled") {
      await deps.db.update(strategyOrders).set({ state: "cancelled", venueOrderId: String(venue.id), error: "cancelled on the exchange", updatedAt: now }).where(eq(strategyOrders.id, o.id));
      updated += 1;
    } else if (!o.venueOrderId) {
      await deps.db.update(strategyOrders).set({ venueOrderId: String(venue.id), updatedAt: now }).where(eq(strategyOrders.id, o.id));
      updated += 1;
    } else if (venue.limitPrice !== null && o.orderType === "limit" && venue.limitPrice !== o.limitPrice) {
      // ADR-083: the venue holds a price the app never learned (an edit whose answer was lost)
      await deps.db.update(strategyOrders).set({ limitPrice: venue.limitPrice, updatedAt: now }).where(eq(strategyOrders.id, o.id));
      updated += 1;
    }
  }
  return { updated, exitFills };
}
