/**
 * Strategies and their legs (Phase 3, ADR-024): the contract between apps/api and apps/web for drafts,
 * paper trades and, later, live trades. Money and premiums are decimal strings; quantities are integer lots.
 */
import { z } from "zod";
import { Id } from "./accounts.js";
import { DecimalString, IsoDateTime, Underlying, VENUES, Venue, isNonNegativeDecimal, isPositiveDecimal } from "./primitives.js";

const NonNegativeDecimal = DecimalString.refine(isNonNegativeDecimal, { message: "must not be negative" });
const PositiveDecimal = DecimalString.refine(isPositiveDecimal, { message: "must be greater than zero" });

export const STRATEGY_STATUSES = ["draft", "paper", "live", "archived"] as const;
export const StrategyStatus = z.enum(STRATEGY_STATUSES);
export type StrategyStatus = z.infer<typeof StrategyStatus>;

export const TradingMode = z.enum(["paper", "live"]);
export type TradingMode = z.infer<typeof TradingMode>;

export const StrategyLegKind = z.enum(["call", "put", "future"]);
export type StrategyLegKind = z.infer<typeof StrategyLegKind>;
export const StrategyLegSide = z.enum(["buy", "sell"]);
export type StrategyLegSide = z.infer<typeof StrategyLegSide>;
export const StrategyLegStatus = z.enum(["open", "squared_off"]);
export type StrategyLegStatus = z.infer<typeof StrategyLegStatus>;

/** Why a leg or a strategy closed (ADR-059 §2.4): shown on the Closed chip and in the Journal. */
export const CLOSE_REASONS = ["expired", "squared_off", "stopped", "target", "outside_app"] as const;
export const CloseReason = z.enum(CLOSE_REASONS);
export type CloseReason = z.infer<typeof CloseReason>;
export const CLOSE_REASON_LABELS: Record<CloseReason, string> = { expired: "expired", squared_off: "squared off", stopped: "stopped", target: "target hit", outside_app: "closed outside the app" };

/** Delta settles BTC / ETH options at 12:00 UTC and XAUT at 16:00 UTC (ADR-012). */
export function settlementHourUtc(asset: Underlying): number {
  return asset === "XAUT" ? 16 : 12;
}

/** Epoch milliseconds of the settlement instant of a dated expiry; null for the perpetual or an impossible date. */
export function settlementMsOf(expiry: string, asset: Underlying): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(year, month - 1, day, settlementHourUtc(asset));
  const d = new Date(ms);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? ms : null;
}

/** "YYYY-MM-DD" for options and dated futures, "PERP" for the perpetual. */
export const LegExpiry = z.string().regex(/^(\d{4}-\d{2}-\d{2}|PERP)$/, "expected YYYY-MM-DD or PERP");
export type LegExpiry = z.infer<typeof LegExpiry>;

/** Limits (HC-TR-017): 8 legs on a new strategy, 10 open legs on an active one. */
export const MAX_NEW_LEGS = 8;
export const MAX_OPEN_LEGS = 10;
export const MAX_STRATEGY_NAME = 80;

/** A leg as the client submits it (draft legs and adjustments). Strikes are venue-listed values (ADR-006). */
export const StrategyLegInput = z
  .strictObject({
    kind: StrategyLegKind,
    side: StrategyLegSide,
    /** Empty string for futures. */
    strike: z.union([NonNegativeDecimal, z.literal("")]),
    expiry: LegExpiry,
    symbol: z.string().min(1).max(64),
    lots: z.number().int().min(1).max(100_000),
    /** Price per underlying unit at the time of adding (mark or custom). */
    price: NonNegativeDecimal,
    iv: z.number().min(0).max(10).optional(),
  })
  .superRefine((leg, ctx) => {
    if (leg.kind === "future") {
      if (leg.strike !== "") ctx.addIssue({ code: "custom", path: ["strike"], message: "futures have no strike" });
    } else {
      if (leg.strike === "") ctx.addIssue({ code: "custom", path: ["strike"], message: "options need a strike" });
      if (leg.expiry === "PERP") ctx.addIssue({ code: "custom", path: ["expiry"], message: "options need a dated expiry" });
    }
  });
export type StrategyLegInput = z.infer<typeof StrategyLegInput>;

export const StrategyLeg = z.strictObject({
  id: Id,
  kind: StrategyLegKind,
  side: StrategyLegSide,
  strike: z.string(),
  expiry: LegExpiry,
  symbol: z.string(),
  lots: z.number().int().min(1),
  /** Price stored when the leg was added (draft) and the entry premium once the strategy started. */
  price: NonNegativeDecimal,
  entryPrice: NonNegativeDecimal.nullable(),
  exitPrice: NonNegativeDecimal.nullable(),
  iv: z.number().nullable(),
  status: StrategyLegStatus,
  isAdjustment: z.boolean(),
  position: z.number().int().nonnegative(),
  openedAt: IsoDateTime.nullable(),
  closedAt: IsoDateTime.nullable(),
  /** Why the leg closed; null while open (ADR-059 §2.4). */
  closeReason: CloseReason.nullable().optional(),
  /** Venue order id (live only, Phase 3 item 2). */
  orderId: z.string().nullable(),
});
export type StrategyLeg = z.infer<typeof StrategyLeg>;

export const OrderState = z.enum(["pending", "filled", "failed", "cancelled", "closed"]);
/** How an entry is sent to the venue: at market, or as a limit at the reviewed mark (ADR-044). Exits are always market, reduce-only. */
export const OrderType = z.enum(["market", "limit"]);
export type OrderType = z.infer<typeof OrderType>;
export type OrderState = z.infer<typeof OrderState>;

/** A venue order behind a live leg (ADR-025). */
export const StrategyOrder = z.strictObject({
  id: Id,
  legId: Id,
  purpose: z.enum(["entry", "exit", "adjustment"]),
  /** Placement batch (the idempotency key of the placement or adjustment) so history can show each batch's fills. */
  batchId: z.string(),
  orderType: OrderType,
  /** The resting price of a limit order (on the product's tick), null for market orders. */
  limitPrice: DecimalString.nullable(),
  clientOrderId: z.string(),
  venueOrderId: z.string().nullable(),
  symbol: z.string(),
  side: StrategyLegSide,
  size: z.number().int().nonnegative(),
  state: OrderState,
  fillPrice: DecimalString.nullable(),
  error: z.string().nullable(),
  attempts: z.number().int().min(1),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StrategyOrder = z.infer<typeof StrategyOrder>;

export const PnlPoint = z.strictObject({ day: z.iso.date(), pnl: DecimalString });
export type PnlPoint = z.infer<typeof PnlPoint>;

/** What one adjustment batch did, kept with the strategy (Details → Adjustment history, the journal hook). */
export const StrategyAdjustment = z.strictObject({
  id: Id,
  at: IsoDateTime,
  reason: z.string().nullable(),
  added: z.number().int().nonnegative(),
  trimmed: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  /** Realised P&L of the closed lots in this batch, USD. */
  realizedPnl: DecimalString,
  batchId: z.string().nullable(),
});
export type StrategyAdjustment = z.infer<typeof StrategyAdjustment>;

/**
 * Stop and target rules on a whole strategy (ADR-059 §2.3; roadmap A4). A rule watches the strategy's P&L and, when
 * the level is crossed, HapieCoin exits every open leg of that strategy: short legs first, market at the mark of that
 * tick, through the same exit path a click uses. Paper strategies fire too (no orders). A fired rule never re-arms.
 */
/**
 * stop / target watch the strategy P&L; leg_stop watches one leg's mark (a short leg tested to N × its entry, or a
 * price); spot watches the underlying; time fires at an instant, when the nearest expiry is d days away, or n minutes
 * before the nearest expiry settles (ADR-097: a calendar closes whole instead of the settler leaving the far leg open).
 * trail is never armed by hand: the engine arms it when a leg stop set to trail the rest fires (ADR-104), and it
 * watches what the legs still open have gained since that moment. leg_take (ADR-123) watches one sold option's mark
 * and buys that option back alone once it has fallen to a price: almost nothing is left to earn on it and it can
 * still come back.
 */
export const RULE_KINDS = ["stop", "target", "leg_stop", "spot", "time", "trail", "step", "lock", "leg_take"] as const;
export const RuleKind = z.enum(RULE_KINDS);
export type RuleKind = z.infer<typeof RuleKind>;
/**
 * How the trader typed the level. stop / target: money (USD internally, shown in the trader's currency) or pct of a
 * basis. leg_stop: multiple (× the leg's entry) or price. spot: above / below a price. time: at (an ISO instant),
 * dte (days to the nearest expiry, inclusive) or settle (whole minutes before the nearest expiry settles; the instant
 * is fixed when the rule is armed, so a fire missed while the server was down happens on its first tick back).
 */
export const RULE_TRIGGERS = ["money", "pct", "multiple", "price", "above", "below", "at", "dte", "settle"] as const;
export const RuleTrigger = z.enum(RULE_TRIGGERS);
export type RuleTrigger = z.infer<typeof RuleTrigger>;
export const RULE_TRIGGERS_OF: Record<RuleKind, readonly RuleTrigger[]> = { stop: ["money", "pct"], target: ["money", "pct"], leg_stop: ["multiple", "price"], spot: ["above", "below"], time: ["at", "dte", "settle"], trail: ["money", "pct"], step: ["pct"], lock: ["money"], leg_take: ["price", "multiple"] };
/** A settle rule's lead: at least a minute, at most twelve hours before the settlement instant. */
export const SETTLE_LEAD_MINUTES = { min: 1, max: 720, default: 15 } as const;
/** What a fire exits: the whole strategy, or (leg_stop by choice, leg_take always) the watched leg alone. */
export const RuleScope = z.enum(["strategy", "leg"]);
export type RuleScope = z.infer<typeof RuleScope>;
/** The percentage basis: the credit received, the debit paid, or the max loss (defined risk). */
export const RULE_BASES = ["credit", "debit", "max_loss"] as const;
export const RuleBasis = z.enum(RULE_BASES);
export type RuleBasis = z.infer<typeof RuleBasis>;
export const RULE_BASIS_LABELS: Record<RuleBasis, string> = { credit: "of the credit received", debit: "of the debit paid", max_loss: "of the max loss" };
export const RULE_STATES = ["armed", "fired", "disarmed"] as const;
export const RuleState = z.enum(RULE_STATES);
export type RuleState = z.infer<typeof RuleState>;
export const RULE_CHANNELS = ["push", "email", "telegram"] as const;
export const RuleChannel = z.enum(RULE_CHANNELS);
export type RuleChannel = z.infer<typeof RuleChannel>;
export const RULE_KIND_LABELS: Record<RuleKind, string> = { stop: "Stop loss", target: "Target", leg_stop: "Leg stop", spot: "Spot level", time: "Time exit", trail: "Trail on the rest", step: "Profit step", lock: "Profit lock", leg_take: "Leg buy-back" };
/** Judging and display order: the protective kinds first, the target last (were two crossed at once, the protective one wins). */
export const RULE_KIND_ORDER: Record<RuleKind, number> = { stop: 0, leg_stop: 1, spot: 2, time: 3, trail: 4, lock: 5, leg_take: 6, step: 7, target: 8 };
/** The close reason a fire books on the legs and the strategy. */
export const CLOSE_REASON_OF_KIND: Record<RuleKind, CloseReason> = { stop: "stopped", target: "target", leg_stop: "stopped", spot: "stopped", time: "squared_off", trail: "stopped", step: "target", lock: "target", leg_take: "target" };

/**
 * Take profit in steps (ADR-120; HC-TR-236). A step is one rule: when the lots still open are up by `value` per cent
 * of the premium they were opened for, `closeShare` of every open leg's lots is closed (whole lots, at least one, and
 * at least one left) and the rest stays. Lots already closed do not count toward a later step. Two to five steps make
 * a ladder; the last part has no rule and is held to a stop or to settlement.
 */
export const LADDER_STEPS = { min: 1, max: 4 } as const;
/**
 * A profit lock (ADR-121; HC-TR-240): nothing happens until the strategy's profit (realised plus open) reaches
 * `value` USD; from then on the whole strategy is closed if the profit falls back to `thresholdUsd`, a fixed floor
 * (it does not rise with the profit: that is a trailing target). `peakPnl` is null until the level is reached and
 * then holds the profit seen at that tick. Armed by Autopilot only.
 */
export const isLockArmed = (r: { kind: string; peakPnl?: string | null | undefined }): boolean => r.kind === "lock" && typeof r.peakPnl === "string";
/** The lots a step closes on a leg holding `lots`: its share in whole lots, never none and never all. Zero when the leg cannot be split. */
export function stepLots(lots: number, closeShare: string | number): number {
  if (lots < 2) return 0;
  return Math.min(lots - 1, Math.max(1, Math.round(lots * Number(closeShare))));
}
/**
 * A step needs a premium worth taking a share of: the net of the open legs must be at least this share of what they
 * cost in all. A risk reversal sold at 500 and bought at 498 nets two against 998: a one-dollar move would read as
 * half the "premium" and fire a whole ladder on noise.
 */
export const STEP_MIN_NET_SHARE = 0.05;
/** The net premium of the open legs in USD (positive: received) and the sum of what each leg cost, whichever side. */
export function openPremium(legs: readonly { side: "buy" | "sell"; lots: number; entry: number }[], lotSize: number): { net: number; gross: number } {
  let net = 0;
  let gross = 0;
  for (const l of legs) {
    const v = l.entry * l.lots * lotSize;
    net += l.side === "sell" ? v : -v;
    gross += v;
  }
  return { net, gross };
}
/** Whether the open legs have a premium a step can be a share of: at least a cent, and not legs that nearly cancel out. */
export function stepPremiumOk(legs: readonly { side: "buy" | "sell"; lots: number; entry: number }[], lotSize: number): boolean {
  const { net, gross } = openPremium(legs, lotSize);
  return Math.abs(net) >= 0.01 && Math.abs(net) >= STEP_MIN_NET_SHARE * gross;
}
/** How far the open part of a position is up, in per cent of the premium it was opened for; null when there is no such premium to speak of (stepPremiumOk). */
export function openProfitPct(legs: readonly { side: "buy" | "sell"; lots: number; entry: number; mark: number }[], lotSize: number): number | null {
  if (!stepPremiumOk(legs, lotSize)) return null;
  let gain = 0;
  for (const l of legs) gain += (l.mark - l.entry) * l.lots * lotSize * (l.side === "buy" ? 1 : -1);
  return (gain / Math.abs(openPremium(legs, lotSize).net)) * 100;
}

/**
 * A target that trails instead of closing (ADR-103; HC-TR-210). Once the strategy P&L reaches the target the rule
 * stays armed and remembers the best P&L seen; it exits when the P&L falls back to that best less the give-back:
 * `money` a USD amount, `pct` a percentage of the best. The exit level only rises, because the best only rises.
 */
export const TRAIL_TRIGGERS = ["money", "pct"] as const;
export const RuleTrail = z.strictObject({ trigger: z.enum(TRAIL_TRIGGERS), value: z.string().trim().min(1).max(40) });
export type RuleTrail = z.infer<typeof RuleTrail>;
/**
 * A leg stop that exits its own leg can hand the legs still open to a trail (ADR-104; HC-TR-212): `trail` on the leg
 * stop is the give-back. When the stop fires the engine arms one rule of kind `trail` whose level (`thresholdUsd`) is
 * the strategy's realised total at that moment; where the rest stands is the P&L less that level (the open legs' own
 * profit since their entries, plus anything they realise later), the rule keeps the best standing and exits every
 * open leg when it falls back to the best less the give-back. A percentage give-back waits until the rest is in
 * profit; money starts at once. The default the dialog offers:
 */
export const LEG_TRAIL_DEFAULT_PCT = "10";
/**
 * The least a percentage give-back of a trail on the rest amounts to, in USD: 15 % of a best of a few cents would be
 * a fraction of a cent, which the next flicker crosses. Money give-backs are what the trader typed.
 */
export const REST_TRAIL_MIN_GIVE_USD = 0.1;
/** The standing of the rest (USD) a trail on the rest exits at: its best less the give-back (ADR-104). Unrounded, like `trailFloorUsd`. */
export function restTrailFloorUsd(peakUsd: number, give: RuleTrail): number {
  const v = Number(give.value);
  return give.trigger === "money" ? peakUsd - v : peakUsd - Math.max((peakUsd * v) / 100, REST_TRAIL_MIN_GIVE_USD);
}

export const StrategyRule = z.strictObject({
  id: Id,
  kind: RuleKind,
  trigger: RuleTrigger,
  /** What was typed: USD for money, a percentage for pct, a multiple, a price, a spot level, an ISO instant for at, days for dte, minutes for settle. */
  value: z.string(),
  basis: RuleBasis.nullable(),
  /** The basis amount in USD the percentage was applied to (null unless pct). */
  basisUsd: DecimalString.nullable(),
  /**
   * The level the engine compares with, in the kind's own unit: stop / target the strategy P&L in USD (negative for a
   * stop); leg_stop the leg's mark; spot the underlying; time the epoch milliseconds (at and settle) or the days (dte);
   * trail the strategy's realised total in USD when its leg stop fired (the rest is valued from there).
   */
  thresholdUsd: DecimalString,
  /** The watched leg (leg_stop and leg_take only). */
  legId: Id.nullable(),
  scope: RuleScope,
  /** Target: trail instead of closing at the level (ADR-103). Leg stop that exits its leg: then trail the rest by this give-back (ADR-104). Null or absent otherwise. */
  trail: RuleTrail.nullable().optional(),
  /** The best strategy P&L in USD seen since a trailing target was reached, or (kind trail) the best standing of the rest; null until then. Kept after the fire. */
  peakPnl: DecimalString.nullable().optional(),
  /** A profit step (ADR-120): the share of every open leg's lots it closes, above 0 and below 1. Null or absent otherwise. */
  closeShare: DecimalString.nullable().optional(),
  channels: z.array(RuleChannel),
  state: RuleState,
  firedAt: IsoDateTime.nullable(),
  /** The strategy P&L in USD at the tick that fired. */
  firedPnl: DecimalString.nullable(),
  /** After a fire: every leg exited, or a leg still open (its own note says which). */
  outcome: z.enum(["closed", "partial"]).nullable(),
  note: z.string().nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StrategyRule = z.infer<typeof StrategyRule>;

/** Arm or edit one rule. `basisUsd` is required for a percentage: the client sends the figure it showed. */
export const RuleBody = z
  .strictObject({
    kind: RuleKind,
    trigger: RuleTrigger,
    /** A positive decimal, except an ISO instant for `at`, a whole number of days (0 allowed) for `dte` and whole minutes (1 to 720) for `settle`. */
    value: z.string().trim().min(1).max(40),
    basis: RuleBasis.optional(),
    basisUsd: PositiveDecimal.optional(),
    legId: Id.optional(),
    scope: RuleScope.optional(),
    /** Target: keep going past the level and exit on a fall of this much from the best P&L (ADR-103). Leg stop with scope leg: after the fire, trail the rest by this give-back (ADR-104). */
    trail: RuleTrail.optional(),
    /** A profit step (ADR-120): the share of every open leg's lots to close, above 0 and below 1. */
    closeShare: PositiveDecimal.optional(),
    channels: z.array(RuleChannel).min(1).default(["push"]),
  })
  .superRefine((r, ctx) => {
    if (!RULE_TRIGGERS_OF[r.kind].includes(r.trigger)) ctx.addIssue({ code: "custom", message: `${r.kind} takes ${RULE_TRIGGERS_OF[r.kind].join(" or ")}`, path: ["trigger"] });
    if (r.trigger === "at") {
      // the zone must be written: a bare local time would mean the server's clock, not the trader's
      if (Number.isNaN(Date.parse(r.value)) || !/(Z|[+-]\d{2}:\d{2})$/.test(r.value)) ctx.addIssue({ code: "custom", message: "expected an ISO date-time with its zone", path: ["value"] });
    } else if (r.trigger === "dte") {
      if (!/^\d{1,3}$/.test(r.value)) ctx.addIssue({ code: "custom", message: "expected whole days", path: ["value"] });
    } else if (r.trigger === "settle") {
      if (!/^\d{1,3}$/.test(r.value) || Number(r.value) < SETTLE_LEAD_MINUTES.min || Number(r.value) > SETTLE_LEAD_MINUTES.max) ctx.addIssue({ code: "custom", message: `expected whole minutes, ${SETTLE_LEAD_MINUTES.min} to ${SETTLE_LEAD_MINUTES.max}`, path: ["value"] });
    } else if (!isPositiveDecimal(r.value)) ctx.addIssue({ code: "custom", message: "must be greater than zero", path: ["value"] });
    // a profit lock (ADR-121) is armed by Autopilot at entry, like a trail on the rest it is never typed
    if (r.kind === "lock") ctx.addIssue({ code: "custom", message: "a profit lock is armed by Autopilot", path: ["kind"] });
    // a profit step is a share of the open part's own premium, which the engine reads each tick: no basis is sent
    if (r.kind === "step") {
      if (r.closeShare === undefined || !(Number(r.closeShare) > 0 && Number(r.closeShare) < 1)) ctx.addIssue({ code: "custom", message: "a profit step closes a share of the lots, above 0 and below 1", path: ["closeShare"] });
      if (isPositiveDecimal(r.value) && Number(r.value) < 1) ctx.addIssue({ code: "custom", message: "at least 1 %", path: ["value"] });
    } else if (r.closeShare !== undefined) ctx.addIssue({ code: "custom", message: "only a profit step closes a share of the lots", path: ["closeShare"] });
    if (r.kind !== "trail" && r.kind !== "step" && r.trigger === "pct" && (r.basis === undefined || r.basisUsd === undefined)) ctx.addIssue({ code: "custom", message: "a percentage rule needs its basis and the basis amount", path: ["basis"] });
    if (r.trigger === "pct" && Number(r.value) > 1000) ctx.addIssue({ code: "custom", message: "at most 1000 %", path: ["value"] });
    if (r.kind === "leg_stop" && r.legId === undefined) ctx.addIssue({ code: "custom", message: "a leg stop names its leg", path: ["legId"] });
    // a buy-back of a cheap leg (ADR-123) names its leg and exits that leg alone
    if (r.kind === "leg_take" && r.legId === undefined) ctx.addIssue({ code: "custom", message: "a leg buy-back names its leg", path: ["legId"] });
    // ADR-124: as a share of the price the option was sold at (a multiple below 1: 0.2 is 20 %)
    if (r.kind === "leg_take" && r.trigger === "multiple" && isPositiveDecimal(r.value) && Number(r.value) >= 1) ctx.addIssue({ code: "custom", message: "a buy-back share is below the whole price", path: ["value"] });
    if (r.kind === "leg_take" && r.scope === "strategy") ctx.addIssue({ code: "custom", message: "a leg buy-back exits its own leg alone", path: ["scope"] });
    if (r.kind !== "leg_stop" && r.kind !== "leg_take" && r.scope === "leg") ctx.addIssue({ code: "custom", message: "only a leg stop or a leg buy-back can exit one leg", path: ["scope"] });
    if ((r.kind === "stop" || r.kind === "target") && ruleThresholdUsd(r) === "0") ctx.addIssue({ code: "custom", message: "the level rounds to nothing", path: ["value"] });
    // a running trail's own give-back (the rule itself is armed by the engine; the route refuses one that is not running)
    if (r.kind === "trail" && isPositiveDecimal(r.value)) {
      if (r.trigger === "money" && toDecimal(Number(r.value), 2) === "0") ctx.addIssue({ code: "custom", message: "the give-back rounds to nothing", path: ["value"] });
      else if (r.trigger === "pct" && Number(r.value) >= 100) ctx.addIssue({ code: "custom", message: "the give-back must be below 100 %", path: ["value"] });
    }
    if (r.trail !== undefined) {
      if (r.kind !== "target" && r.kind !== "leg_stop") ctx.addIssue({ code: "custom", message: "only a target or a leg stop can trail", path: ["trail"] });
      else if (r.kind === "leg_stop" && r.scope === "strategy") ctx.addIssue({ code: "custom", message: "a leg stop that exits everything leaves nothing to trail", path: ["trail"] });
      else if (!isPositiveDecimal(r.trail.value)) ctx.addIssue({ code: "custom", message: "the give-back must be greater than zero", path: ["trail", "value"] });
      else if (r.trail.trigger === "money" && toDecimal(Number(r.trail.value), 2) === "0") ctx.addIssue({ code: "custom", message: "the give-back rounds to nothing", path: ["trail", "value"] });
      else if (r.trail.trigger === "pct" && Number(r.trail.value) >= 100) ctx.addIssue({ code: "custom", message: "the give-back must be below 100 %", path: ["trail", "value"] });
      // a money give-back below the target: the exit level is a profit from the moment the trail starts
      else if (r.kind === "target" && r.trail.trigger === "money" && Number(r.trail.value) >= Number(ruleThresholdUsd(r))) ctx.addIssue({ code: "custom", message: "the give-back must be below the target", path: ["trail", "value"] });
    }
  });
export type RuleBody = z.infer<typeof RuleBody>;
/** The full set for a strategy: one rule per kind (leg stops and leg buy-backs one per leg); rules not listed are removed (fired ones stay as history). */
export const RulesBody = z
  .strictObject({ rules: z.array(RuleBody).max(5 + LADDER_STEPS.max + 2 * MAX_OPEN_LEGS) })
  .superRefine((b, ctx) => {
    const keys = b.rules.filter((r) => r.kind !== "step").map((r) => `${r.kind}:${r.kind === "leg_stop" || r.kind === "leg_take" ? (r.legId ?? "") : ""}`);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "one rule per kind (one leg stop and one leg buy-back per leg)", path: ["rules"] });
    // the steps of a ladder (ADR-120): at most four before the part that is held, each at its own level, and never beside a target
    const steps = b.rules.filter((r) => r.kind === "step");
    if (steps.length > LADDER_STEPS.max) ctx.addIssue({ code: "custom", message: `at most ${LADDER_STEPS.max} profit steps`, path: ["rules"] });
    if (new Set(steps.map((r) => Number(r.value))).size !== steps.length) ctx.addIssue({ code: "custom", message: "each profit step needs its own level", path: ["rules"] });
    if (steps.length > 0 && b.rules.some((r) => r.kind === "target")) ctx.addIssue({ code: "custom", message: "profit steps or a target, not both", path: ["rules"] });
  });
export type RulesBody = z.infer<typeof RulesBody>;

/** The USD P&L level a stop or target fires at: stops are negative, targets positive. */
export function ruleThresholdUsd(r: Pick<RuleBody, "kind" | "trigger" | "value" | "basisUsd">): string {
  const amount = r.trigger === "money" ? Number(r.value) : (Number(r.value) / 100) * Number(r.basisUsd ?? "0");
  return toDecimal(r.kind === "stop" ? -amount : amount, 2);
}

/**
 * The P&L in USD a trailing target exits at (ADR-103): the best seen less the give-back. Unrounded, so the tick that
 * sets a new best can never sit at or under its own exit level; format it at the edge.
 */
export function trailFloorUsd(peakUsd: number, trail: RuleTrail): number {
  const giveBack = Number(trail.value);
  return trail.trigger === "money" ? peakUsd - giveBack : peakUsd * (1 - giveBack / 100);
}

/**
 * The level stored for any rule kind (the `thresholdUsd` column): stop / target the USD P&L; leg_stop the leg's mark
 * (a multiple needs the leg's entry price); spot the underlying; time the epoch ms (at) or the days (dte).
 */
/**
 * The nearest settlement of the dated legs (options and dated futures, never the perpetual), as the engine and the
 * dialog count a `dte` rule: epoch ms and the expiry it belongs to, or null with nothing dated.
 */
export function nearestSettlement(legs: readonly Pick<StrategyLeg, "expiry">[], asset: Underlying): { ms: number; expiry: string } | null {
  let best: { ms: number; expiry: string } | null = null;
  for (const l of legs) {
    if (l.expiry === "PERP") continue;
    const ms = settlementMsOf(l.expiry, asset);
    if (ms !== null && (best === null || ms < best.ms)) best = { ms, expiry: l.expiry };
  }
  return best;
}

export function ruleLevel(r: Pick<RuleBody, "kind" | "trigger" | "value" | "basisUsd">, entryPrice?: string | null): string {
  if (r.kind === "stop" || r.kind === "target") return ruleThresholdUsd(r);
  // a leg stop and a leg buy-back: the mark of the leg, typed as a price or as a multiple of its entry price
  if (r.kind === "leg_stop" || r.kind === "leg_take") return r.trigger === "multiple" ? toDecimal(Number(r.value) * Number(entryPrice ?? "0"), 2) : r.value;
  if (r.kind === "spot") return r.value;
  if (r.kind === "trail") return "0"; // the route keeps the running trail's own level; nothing typed sets it
  if (r.kind === "step" || r.kind === "lock") return r.value; // a step: per cent of the open part's premium; a lock is never armed through a body
  return r.trigger === "at" ? String(Date.parse(r.value)) : r.value;
}

/** The instant a settle rule fires: the nearest settlement less the minutes typed; null with nothing dated to count to. */
export function settleInstantMs(minutes: string, nearestMs: number | null): number | null {
  return nearestMs === null ? null : nearestMs - Number(minutes) * 60_000;
}

export const Strategy = z.strictObject({
  id: Id,
  name: z.string().min(1).max(MAX_STRATEGY_NAME),
  asset: Underlying,
  /** The venue the legs trade on (ADR-065); a broker of another venue cannot start or place it. */
  venue: Venue,
  status: StrategyStatus,
  tradingMode: TradingMode.nullable(),
  templateName: z.string().max(80),
  brokerId: Id.nullable(),
  /** The exchange key (account) this strategy trades through (ADR-068); null until it is started, or for rows older than accounts. */
  accountId: Id.nullable().optional(),
  legs: z.array(StrategyLeg),
  /** Sum of (exit − entry) × lots × lot size × side over squared-off legs, in USD. */
  realizedPnl: DecimalString,
  pnlHistory: z.array(PnlPoint),
  notes: z.string().max(2_000),
  tags: z.array(z.string().min(1).max(32)).max(20),
  orderBatchId: z.string().nullable(),
  /** Venue orders (live strategies); empty for drafts and paper. */
  orders: z.array(StrategyOrder).default([]),
  /** Adjustment batches, oldest first (ADR-044). */
  adjustments: z.array(StrategyAdjustment).default([]),
  /** Stop and target rules (ADR-059 §2.3); fired ones stay as history. Absent on fixtures written before rules. */
  rules: z.array(StrategyRule).optional(),
  startedAt: IsoDateTime.nullable(),
  closedAt: IsoDateTime.nullable(),
  /** Why the strategy closed: the reason of the action that archived it; null while active or for an archived draft. */
  closeReason: CloseReason.nullable().optional(),
  /** ADR-108: the playbook whose entry Autopilot took to open this paper trade; null or absent for a trade the trader opened. */
  autopilotPlaybookId: z.string().nullable().optional(),
  /**
   * HC-TR-257 (ADR-128): the margin the exchange was estimated to block for this trade when it was entered, USD: every
   * sold option and every futures leg under the contract's margin percent of that day, plus the net premium paid. An
   * estimate, never compared with the exchange's own figure (GAPS #109). Null or absent for a trade with nothing sold
   * and no future, for one whose contracts carried no margin parameters, and for every trade entered before it.
   */
  marginEstimate: DecimalString.nullable().optional(),
  /**
   * HC-TR-318 (ADR-160): since when this LIVE trade is marked because an exit of it did not finish: a rule fired, an
   * order was refused, failed, rests unfilled or a bought leg was held back, and legs are still open with the rule
   * spent. Null or absent on a paper trade, on a live trade whose exits finished, and on a trade that has closed.
   */
  exitIncompleteAt: IsoDateTime.nullable().optional(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Strategy = z.infer<typeof Strategy>;

export const StrategyList = z.object({ items: z.array(Strategy) });
export type StrategyList = z.infer<typeof StrategyList>;

export const StrategyCreate = z.strictObject({
  name: z.string().trim().min(1, "Strategy name is required").max(MAX_STRATEGY_NAME),
  asset: Underlying,
  /** Defaults to the only venue until the client offers a choice (ADR-065). */
  venue: Venue.default(VENUES[0]),
  templateName: z.string().trim().max(80).default("Custom"),
  legs: z.array(StrategyLegInput).min(1, "Add at least one leg").max(MAX_NEW_LEGS, `Maximum ${MAX_NEW_LEGS} legs allowed for a new strategy`),
});
export type StrategyCreate = z.infer<typeof StrategyCreate>;

/** Draft edits: rename, replace legs (draft only), notes and tags. */
export const StrategyPatch = z.strictObject({
  name: z.string().trim().min(1).max(MAX_STRATEGY_NAME).optional(),
  templateName: z.string().trim().max(80).optional(),
  legs: z.array(StrategyLegInput).min(1).max(MAX_NEW_LEGS).optional(),
  notes: z.string().max(2_000).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
});
export type StrategyPatch = z.infer<typeof StrategyPatch>;

/** Entry premiums per leg id (paper: the client's live mark or custom price). */
export const PriceMap = z.record(Id, NonNegativeDecimal);
export type PriceMap = z.infer<typeof PriceMap>;

export const StrategyStart = z.strictObject({
  mode: TradingMode,
  brokerId: Id,
  /** Which of the broker's keys; required once the broker has more than one (ADR-068). */
  accountId: Id.optional(),
  entries: PriceMap,
});
export type StrategyStart = z.infer<typeof StrategyStart>;

/** The word a trader types before a real order (ADR-078; HC-TR-186); the API refuses a live entry without it. */
export const LIVE_CONFIRM_WORD = "LIVE";
/** Sent as typed; the routes compare case-insensitively and answer 400 "Type LIVE to confirm a real order" otherwise. */
export const LiveConfirm = z.string().trim().max(16);
/** True when the typed word is the confirmation word (case-insensitive, surrounding spaces ignored). */
export function isLiveConfirm(word: string | undefined | null): boolean {
  return (word ?? "").trim().toUpperCase() === LIVE_CONFIRM_WORD;
}

export const AddLegsBody = z.strictObject({
  legs: z.array(StrategyLegInput).min(1).max(MAX_OPEN_LEGS),
  /** The typed confirmation (ADR-078): required by the route on a live strategy. */
  confirm: LiveConfirm.optional(),
});
export type AddLegsBody = z.infer<typeof AddLegsBody>;

/** One open leg's lots after the adjustment: fewer trims, 0 closes; `price` is the paper exit (client mark), ignored live. */
export const AdjustChange = z.strictObject({
  legId: Id,
  lotsAfter: z.number().int().min(0).max(100_000),
  price: NonNegativeDecimal,
});
export type AdjustChange = z.infer<typeof AdjustChange>;
export const MAX_ADJUST_REASON = 280;
/**
 * One atomic adjustment batch (ADR-044): new legs (or more lots on a contract already held), trims / closes of open
 * legs, the marks shown at Review (per symbol, live band), an idempotency key and the trader's reason (journal).
 */
export const AdjustBody = z
  .strictObject({
    adds: z.array(StrategyLegInput).max(MAX_OPEN_LEGS).default([]),
    changes: z.array(AdjustChange).max(MAX_OPEN_LEGS).default([]),
    expected: z.record(z.string(), PositiveDecimal).default({}),
    /** Entries at market, or as limits at the `expected` mark of their symbol (a leg without one goes at market). */
    orderType: OrderType.default("market"),
    idempotencyKey: z.string().min(8).max(80).optional(),
    reason: z.string().trim().max(MAX_ADJUST_REASON).optional(),
    /** The typed confirmation (ADR-078): required by the route when a live adjustment adds exposure. */
    confirm: LiveConfirm.optional(),
  })
  .refine((b) => b.adds.length + b.changes.length > 0, { message: "Nothing to adjust", path: ["adds"] });
export type AdjustBody = z.infer<typeof AdjustBody>;


/** Close a leg fully (lots omitted) or partially (lots < the leg's lots); the closed part becomes its own leg row. */
export const CloseLegBody = z.strictObject({
  exitPrice: NonNegativeDecimal,
  lots: z.number().int().min(1).optional(),
});
export type CloseLegBody = z.infer<typeof CloseLegBody>;

export const CloseAllBody = z.strictObject({ exits: PriceMap });
export type CloseAllBody = z.infer<typeof CloseAllBody>;

/** Book lots closed outside the app (an exchange stop, a manual close, a liquidation) at the given prices; no order is sent (ADR-059, HC-TR-161). */
export const ReconcileBody = z.strictObject({
  legs: z.array(z.strictObject({ legId: Id, lots: z.number().int().min(1).optional(), price: NonNegativeDecimal })).min(1).max(MAX_OPEN_LEGS),
  reason: z.string().trim().max(MAX_ADJUST_REASON).optional(),
});
export type ReconcileBody = z.infer<typeof ReconcileBody>;

/** Stop paper trading (HC-TR-081): archive (legs closed at `exits`) or back to draft (legs kept). */
export const StopBody = z.strictObject({
  archive: z.boolean(),
  exits: PriceMap.default({}),
});
export type StopBody = z.infer<typeof StopBody>;

export const PnlUpsert = PnlPoint;

/** Realised P&L of one closed leg in USD: (exit − entry) × lots × lot size × (+1 buy / −1 sell), 2 dp. */
export function realizedPnl(leg: { side: StrategyLegSide; lots: number; entryPrice: string | null; exitPrice: string | null }, lotSize: string): string {
  if (leg.entryPrice === null || leg.exitPrice === null) return "0";
  const sign = leg.side === "buy" ? 1 : -1;
  const pnl = (Number(leg.exitPrice) - Number(leg.entryPrice)) * leg.lots * Number(lotSize) * sign;
  return toDecimal(pnl);
}

/** Format a computed number as a decimal string with 2 decimals, "-0.00" normalised to "0". */
export function toDecimal(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return "0";
  const s = n.toFixed(digits);
  const trimmed = s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
  return trimmed === "-0" || trimmed === "" ? "0" : trimmed;
}

export { PositiveDecimal as PositiveDecimalString };

/** Live placement preview (ADR-025): what the executor would send and every safeguard verdict. */
export const LivePreviewLeg = z.strictObject({
  legId: Id,
  symbol: z.string(),
  side: StrategyLegSide,
  lots: z.number().int().min(1),
  contracts: z.number().int().min(1).nullable(),
  contractValue: DecimalString,
  productState: z.string(),
  mark: DecimalString.nullable(),
  /** contracts × contract value × mark, USD. */
  notional: DecimalString,
  /** HC-TR-192 / HC-TR-196: the initial-margin estimate, USD, for a SHORT option leg (ADR-091; the listed percent of its notional, nothing for its premium since ADR-167) or a futures leg, long or short (ADR-095); null for a bought option, or when the venue gave no margin parameters or price. */
  marginEstimate: DecimalString.nullable(),
});
export type LivePreviewLeg = z.infer<typeof LivePreviewLeg>;

/** Today's live P&L as the server knows it (ADR-084): open live strategies at the latest recorded marks against the day's baseline, live trades closed today at their realised figure. */
export const LiveDayFigure = z.strictObject({
  pnlUsd: DecimalString,
  /** Live strategies counted (active plus closed today). */
  count: z.number().int().nonnegative(),
  closedCount: z.number().int().nonnegative(),
  /** False while an open live leg has no fresh mark on the server: no pause is decided on it. */
  known: z.boolean(),
});
export type LiveDayFigure = z.infer<typeof LiveDayFigure>;

/** What a live preview says about the Mindful pause (ADR-084): the server's day figure and the pause this entry waits, or null when none applies. */
export const MindfulPreview = z.strictObject({
  day: LiveDayFigure,
  pause: z.strictObject({ seconds: z.number().int().positive(), thresholdUsd: DecimalString, basis: z.string() }).nullable(),
});
export type MindfulPreview = z.infer<typeof MindfulPreview>;

export const LivePreview = z.strictObject({
  ok: z.boolean(),
  reasons: z.array(z.string()),
  legs: z.array(LivePreviewLeg),
  notional: DecimalString,
  available: DecimalString.nullable(),
  availableAsset: z.string().nullable(),
  /** Margin the exchange currently holds against open positions (sum of position margins); null when unknown. Delta has no pre-trade margin estimate endpoint (ADR-029). */
  marginUsed: DecimalString.nullable(),
  /** HC-TR-192 (ADR-091): Σ short-leg margin estimates + the net premium paid, USD: what the wallet must have free before the first order goes out; null when no short leg could be estimated. */
  marginRequired: DecimalString.nullable(),
  limits: z.strictObject({ maxLegs: z.number().int(), maxNotionalUsd: z.number(), markBandPct: z.number() }),
  /** ADR-084: the server's Mindful figure for this trader; null on paths that do not compute it. */
  mindful: MindfulPreview.nullable(),
});
export type LivePreview = z.infer<typeof LivePreview>;

export const LivePlaceBody = z.strictObject({
  brokerId: Id,
  accountId: Id.optional(),
  /** Idempotency key chosen by the client; a repeat returns the stored outcome. */
  idempotencyKey: z.string().min(8).max(80),
  /** Marks shown in the preview, per leg id; the placement is refused when the venue mark moved past the band. */
  expected: z.record(Id, DecimalString).default({}),
  /** The typed confirmation (ADR-078): must read LIVE. */
  confirm: LiveConfirm.optional(),
});
export type LivePlaceBody = z.infer<typeof LivePlaceBody>;

/** Retry refused entry orders: a real order again, so the word is typed again (HC-TR-186). */
export const LiveRetryBody = z.strictObject({ confirm: LiveConfirm.optional() });
export type LiveRetryBody = z.infer<typeof LiveRetryBody>;

/** Re-price a resting limit entry in place (ADR-083): it stays an entry that can fill, so the typed word applies; the API snaps the price to the product tick. */
export const LiveRepriceBody = z.strictObject({ limitPrice: PositiveDecimal, confirm: LiveConfirm.optional() });
export type LiveRepriceBody = z.infer<typeof LiveRepriceBody>;

/** Preview the open legs, or (adjustment workbench) the proposed batch: `adds` as entries and `changes` as exits. */
export const LivePreviewBody = z.strictObject({
  brokerId: Id,
  accountId: Id.optional(),
  adds: z.array(StrategyLegInput).max(MAX_OPEN_LEGS).optional(),
  changes: z.array(AdjustChange).max(MAX_OPEN_LEGS).optional(),
});
export type LivePreviewBody = z.infer<typeof LivePreviewBody>;

/** Each strategy once: a repeated id would count twice in the batch's wallet rule (ADR-087). */
const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;

export const LiveBatchBody = z.strictObject({
  ids: z.array(Id).min(1).max(20).refine(uniqueIds, { message: "Each strategy once" }),
  brokerId: Id,
  accountId: Id.optional(),
  idempotencyKey: z.string().min(8).max(80),
  /** The typed confirmation (ADR-078): must read LIVE. */
  confirm: LiveConfirm.optional(),
});
export type LiveBatchBody = z.infer<typeof LiveBatchBody>;

export const LiveBatchResult = z.strictObject({
  placed: z.array(Id),
  failed: z.strictObject({ id: Id, error: z.string() }).nullable(),
  skipped: z.array(Id),
});
export type LiveBatchResult = z.infer<typeof LiveBatchResult>;

/** Trade All → Live previewed as one batch (GAPS #4, ADR-087): every strategy's own check, then the wallet against the batch as a whole. */
export const LiveBatchPreviewBody = z.strictObject({
  ids: z.array(Id).min(1).max(20).refine(uniqueIds, { message: "Each strategy once" }),
  brokerId: Id,
  accountId: Id.optional(),
});
export type LiveBatchPreviewBody = z.infer<typeof LiveBatchPreviewBody>;

export const LiveBatchPreviewItem = z.strictObject({
  id: Id,
  name: z.string(),
  /** False when the id is not one of the trader's paper strategies: the batch skips it, it takes no part in the totals. */
  paper: z.boolean(),
  ok: z.boolean(),
  reasons: z.array(z.string()),
  legs: z.array(LivePreviewLeg),
  notional: DecimalString,
  /** The net premium this strategy pays (positive) or receives (negative) at the marks shown. */
  debit: DecimalString,
});
export type LiveBatchPreviewItem = z.infer<typeof LiveBatchPreviewItem>;

export const LiveBatchPreview = z.strictObject({
  items: z.array(LiveBatchPreviewItem),
  /** Every paper strategy passes its own check and the batch passes the wallet rule. */
  ok: z.boolean(),
  /** Reasons that belong to the batch as a whole (the wallet against the premiums together), not to one strategy. */
  reasons: z.array(z.string()),
  notional: DecimalString,
  debit: DecimalString,
  available: DecimalString.nullable(),
  availableAsset: z.string().nullable(),
  marginUsed: DecimalString.nullable(),
  /** HC-TR-192: Σ over the batch of each strategy's short-leg margin estimate + premium paid against the one wallet; null with several wallets or when nothing was estimated. */
  marginRequired: DecimalString.nullable(),
  limits: z.strictObject({ maxLegs: z.number().int(), maxNotionalUsd: z.number(), markBandPct: z.number() }),
});
export type LiveBatchPreview = z.infer<typeof LiveBatchPreview>;

export const LivePosition = z.strictObject({
  productId: z.number().int(),
  symbol: z.string().nullable(),
  size: z.number(),
  entryPrice: DecimalString.nullable(),
  realizedPnl: DecimalString.nullable(),
  margin: DecimalString.nullable(),
  /** Units of underlying per contract (from the product) so the client can size lots and P&L; null when the product is unknown. */
  contractValue: DecimalString.nullable(),
  /** Current venue mark, null when the venue has none. */
  mark: DecimalString.nullable(),
});
export type LivePosition = z.infer<typeof LivePosition>;
export const LivePositions = z.strictObject({
  positions: z.array(LivePosition),
  /** The venue the account trades on (ADR-070): the symbol codec the client parses these positions with. Absent from older payloads. */
  venue: Venue.optional(),
  balances: z.array(z.strictObject({ asset: z.string(), balance: DecimalString, availableBalance: DecimalString })),
});
export type LivePositions = z.infer<typeof LivePositions>;

/** Square off exchange positions from the Live tab's net-positions table (HC-TR-145): reduce-only market orders. */
export const LivePositionsExitBody = z.strictObject({
  brokerId: Id,
  accountId: Id.optional(),
  productIds: z.array(z.number().int()).min(1).max(20),
  idempotencyKey: z.string().min(8).max(80),
});
export type LivePositionsExitBody = z.infer<typeof LivePositionsExitBody>;
export const LivePositionsExitResult = z.strictObject({
  closed: z.array(z.strictObject({ productId: z.number().int(), fillPrice: DecimalString.nullable(), state: OrderState })),
  failed: z.array(z.strictObject({ productId: z.number().int(), error: z.string() })),
});
export type LivePositionsExitResult = z.infer<typeof LivePositionsExitResult>;

