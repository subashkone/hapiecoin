/**
 * Drizzle schema. Property names on the Better Auth tables (users, sessions, accounts, verifications,
 * passkeys) must equal Better Auth's field names (camelCase) because the Drizzle adapter looks columns up
 * by property; the physical column names are snake_case.
 *
 * Money-shaped values (fee percentages, conversion rate, lot sizes) are stored as decimal strings in
 * text/jsonb columns, never as floats (brief: decimal strings cross package boundaries).
 */
import { type PreviewOrderState, type AutopilotRunDetail, type AutopilotStrategy, DEFAULT_MINDFUL, type SavedApproval, type SavedBacktest, type SavedBacktestResolution, type SavedBacktestRun, type SavedDefinition, type MindfulSettings, type PlanIntervals, type PlaybookRecord, type ProposalLeg, VENUES } from "@hapiecoin/schema";
import { sql } from "drizzle-orm";
import { bigint, bigserial, boolean, customType, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
};

// ---------------------------------------------------------------------------------------------
// Better Auth managed tables + our profile columns
// ---------------------------------------------------------------------------------------------

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    ...timestamps,
    // HapieCoin profile (HC-SH-027..030)
    mobile: text("mobile"),
    role: text("role", { enum: ["user", "admin"] })
      .notNull()
      .default("user"),
    avatar: text("avatar", { enum: ["rocket", "diamond", "lightning"] })
      .notNull()
      .default("rocket"),
    referralCode: text("referral_code").notNull(),
    /** Referral code of the inviter, captured from `ref` at sign-up. */
    referredBy: text("referred_by"),
    /** Per-account kill switch (ADR-025): true refuses every live placement for this user. */
    /** Two-factor sign-in with an authenticator app (ADR-078); the two_factors row holds the secret. */
    twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false),
    tradingDisabled: boolean("trading_disabled").notNull().default(false),
    /** ADR-145 (HC-TR-293): may approve a saved Autopilot strategy for live, and withdraw it. Off for everyone until it is given by name; being an admin is not enough. */
    canApproveLive: boolean("can_approve_live").notNull().default(false),
    /** Admin account toggle (HC-AD-047): false refuses trading and plan activation. */
    active: boolean("active").notNull().default(true),
    /** Telegram alert delivery (ADR-057): the linked chat, the pending /start code, and when the link was made. */
    telegramChatId: text("telegram_chat_id"),
    telegramLinkCode: text("telegram_link_code"),
    telegramLinkedAt: timestamp("telegram_linked_at", { withTimezone: true }),
    /** Per-user feature limit overrides (HC-AD-048), same keys as plan limits; > 0 replaces the plan number. */
    limitOverrides: jsonb("limit_overrides").$type<Record<string, number>>().notNull().default(sql`'{}'::jsonb`),
    /** Referral commission percentage (HC-AD-046), decimal string. */
    commissionPct: text("commission_pct").notNull().default("0"),
  },
  (t) => [
    uniqueIndex("users_email_uq").on(t.email),
    uniqueIndex("users_referral_code_uq").on(t.referralCode),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    token: text("token").notNull(),
    ...timestamps,
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [uniqueIndex("sessions_token_uq").on(t.token), index("sessions_user_id_idx").on(t.userId)],
);

export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true, mode: "date" }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true, mode: "date" }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps,
  },
  (t) => [index("accounts_user_id_idx").on(t.userId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    ...timestamps,
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

export const passkeys = pgTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow(),
    aaguid: text("aaguid"),
  },
  (t) => [index("passkeys_user_id_idx").on(t.userId), index("passkeys_credential_id_idx").on(t.credentialID)],
);

// ---------------------------------------------------------------------------------------------
// HapieCoin tables
// ---------------------------------------------------------------------------------------------

/** Better Auth two-factor plugin (ADR-078; HC-PB-068, HC-SH-129): the encrypted TOTP secret and backup codes per user. */
export const twoFactors = pgTable(
  "two_factors",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    verified: boolean("verified").notNull().default(true),
    failedVerificationCount: integer("failed_verification_count").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true, mode: "date" }),
  },
  (t) => [index("two_factors_user_id_idx").on(t.userId), index("two_factors_secret_idx").on(t.secret)],
);

/** Per-user preferences (HC-SH-038..044). One row per user; absent row = defaults. */
export const userSettings = pgTable("user_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  currency: text("currency", { enum: ["USD", "INR"] })
    .notNull()
    .default("USD"),
  /** Decimal string, USD → INR. */
  conversionRate: text("conversion_rate").notNull().default("83.5"),
  pnlBasis: text("pnl_basis", { enum: ["mark", "bid_ask"] })
    .notNull()
    .default("mark"),
  /** { BTC: "0.001", ETH: "0.01", XAUT: "0.001" } as decimal strings. */
  lotSizes: jsonb("lot_sizes").$type<Record<string, string>>().notNull(),
  theme: text("theme", { enum: ["dark", "light"] })
    .notNull()
    .default("dark"),
  density: text("density", { enum: ["comfortable", "compact"] })
    .notNull()
    .default("comfortable"),
  /** Mindful Trading pause (ADR-074): { enabled, thresholdUsd, pauseSeconds }. */
  mindful: jsonb("mindful").$type<MindfulSettings>().notNull().default(DEFAULT_MINDFUL),
  /** ADR-102: a Telegram message for each new playbook proposal whose record passes; needs the linked chat. */
  proposalsTelegram: boolean("proposals_telegram").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/** Exchange fee profiles (HC-SH-032, HC-SH-045..049). GLOBAL rows are admin-managed; USER rows belong to `ownerId`. */
export const brokers = pgTable(
  "brokers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    feePct: text("fee_pct").notNull(),
    gstPct: text("gst_pct").notNull(),
    feeCapPct: text("fee_cap_pct").notNull(),
    scope: text("scope", { enum: ["GLOBAL", "USER"] }).notNull(),
    ownerId: text("owner_id").references(() => users.id, { onDelete: "cascade" }),
    /** ADR-065: the venue this row belongs to; every row so far is Delta India. */
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
    ...timestamps,
  },
  (t) => [index("brokers_owner_id_idx").on(t.ownerId)],
);

/**
 * Encrypted exchange credentials (HC-SH-031..037). Key and secret are sealed separately, each with
 * its own IV and auth tag (AES-256-GCM must never reuse an IV under one key). Only `apiKeyMasked`
 * is ever serialised to a client.
 */
export const brokerCredentials = pgTable(
  "broker_credentials",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    brokerId: text("broker_id")
      .notNull()
      .references(() => brokers.id, { onDelete: "restrict" }),
    /** The trader's name for this key; several keys per broker are told apart by it (ADR-068). */
    label: text("label").notNull().default("Main"),
    apiKeyMasked: text("api_key_masked").notNull(),
    apiKeyCt: text("api_key_ct").notNull(),
    apiKeyIv: text("api_key_iv").notNull(),
    apiKeyTag: text("api_key_tag").notNull(),
    apiSecretCt: text("api_secret_ct").notNull(),
    apiSecretIv: text("api_secret_iv").notNull(),
    apiSecretTag: text("api_secret_tag").notNull(),
    connectedAt: timestamp("connected_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    whitelistedIp: text("whitelisted_ip").notNull(),
    /** Id of the vault key that sealed this row (ADR-054); null for rows written before key rotation existed. */
    keyId: text("key_id"),
  },
  (t) => [
    uniqueIndex("broker_credentials_user_broker_label_uq").on(t.userId, t.brokerId, t.label),
    index("broker_credentials_broker_id_idx").on(t.brokerId),
  ],
);

/** Minimal subscription record for the plan banner (HC-SH-014). Payments (phase 4) will extend it. */
/** Plan catalogue (Phase 4 item 1, ADR-030): prices and per-interval limits live in one JSON column per plan. */
export const plans = pgTable(
  "plans",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    features: jsonb("features").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    intervals: jsonb("intervals").$type<PlanIntervals>().notNull(),
    menuItemIds: jsonb("menu_item_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    active: boolean("active").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(100),
    /** ADR-163 (HC-TR-325): whether the plan includes Autopilot at all. On for every plan that existed before the setting. */
    autopilotEnabled: boolean("autopilot_enabled").notNull().default(true),
    /** ADR-163: the built-in Autopilot strategies of the plan, by id. Null = never chosen: every built-in strategy, as before the setting existed. */
    autopilotPlaybookIds: jsonb("autopilot_playbook_ids").$type<string[]>(),
    ...timestamps,
  },
  (t) => [uniqueIndex("plans_name_uq").on(t.name)],
);

/** Menu pricing master (HC-AD-020..028): priced items a plan can link. */
export const menuItems = pgTable("menu_items", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  category: text("category").notNull(),
  priceInr: text("price_inr").notNull().default("0"),
  active: boolean("active").notNull().default(true),
  ...timestamps,
});

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    planName: text("plan_name").notNull(),
    /** The catalogue plan (ADR-030); null for rows created before the catalogue existed. */
    planId: text("plan_id").references(() => plans.id, { onDelete: "set null" }),
    interval: text("interval", { enum: ["monthly", "quarterly", "yearly"] }),
    /** INR decimal strings: list price at the interval and what was actually paid (₹0 for a free activation). */
    priceInr: text("price_inr"),
    paidInr: text("paid_inr"),
    currency: text("currency").notNull().default("INR"),
    status: text("status", { enum: ["active", "expired", "cancelled"] }).notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    /** Null = never expires. */
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    featureLimits: jsonb("feature_limits")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    ...timestamps,
  },
  (t) => [index("subscriptions_user_id_idx").on(t.userId)],
);

/** Append-only audit trail (spec "Trading safeguards"). UPDATE/DELETE are blocked by rules in the migration. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    target: text("target").notNull(),
    before: jsonb("before").$type<unknown>(),
    after: jsonb("after").$type<unknown>(),
    ip: text("ip"),
    ua: text("ua"),
    at: timestamp("at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [index("audit_log_actor_id_idx").on(t.actorId), index("audit_log_target_idx").on(t.target)],
);


// ---------------------------------------------------------------------------------------------
// Strategies (Phase 3, ADR-024): drafts, paper trades, live trades and archived strategies
// ---------------------------------------------------------------------------------------------

export const strategies = pgTable(
  "strategies",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    status: text("status", { enum: ["draft", "paper", "live", "archived"] }).notNull(),
    tradingMode: text("trading_mode", { enum: ["paper", "live"] }),
    templateName: text("template_name").notNull().default("Custom"),
    brokerId: text("broker_id").references(() => brokers.id, { onDelete: "set null" }),
    /**
     * The key (account) the strategy trades through (ADR-068). `restrict`: a key row cannot vanish underneath a
     * strategy and leave it to fall back to another sub-account; the route refuses the delete for live strategies
     * and clears the reference on the others first.
     */
    accountId: text("account_id").references(() => brokerCredentials.id, { onDelete: "restrict" }),
    /** Sum of realised leg P&L in USD, decimal string. */
    realizedPnl: text("realized_pnl").notNull().default("0"),
    notes: text("notes").notNull().default(""),
    tags: jsonb("tags").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    orderBatchId: text("order_batch_id"),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
    /** Why it closed (ADR-059 §2.4); null while active or for an archived draft. */
    closeReason: text("close_reason", { enum: ["expired", "squared_off", "stopped", "target", "outside_app"] }),
    /** ADR-065: the venue this row belongs to; every row so far is Delta India. */
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
    /** ADR-108: the playbook whose entry Autopilot took to open this paper trade; null for a trade the trader opened. */
    autopilotPlaybookId: text("autopilot_playbook_id"),
    /** ADR-110: the structure Autopilot entered (every leg's side, kind, strike and expiry); null on a trader's own trade and on rows from before it. */
    autopilotStructure: text("autopilot_structure"),
    /** HC-TR-257 (ADR-128): the margin estimated at entry, USD decimal; null when nothing was sold, when the venue gave no parameters, and on rows from before it. */
    marginEstimate: text("margin_estimate"),
    /** ADR-148 (HC-TR-301): the mandate a LIVE Autopilot trade was entered under, so its limits can be counted; null on every paper trade and on a trader's own. A plain id: the mandate table is declared further down and a mandate is never deleted. */
    autopilotMandateId: text("autopilot_mandate_id"),
    /** ADR-148 (HC-TR-303): when every leg of a LIVE Autopilot entry had filled and its exits were armed; null until then, and a live entry that stays null is incomplete. Null on every other row. */
    autopilotEntryCompleteAt: timestamp("autopilot_entry_complete_at", { withTimezone: true, mode: "date" }),
    /** ADR-160 (HC-TR-318): when a LIVE trade was marked because an exit of it did not finish (a rule ended partial and legs stay open); cleared when the trade is no longer unfinished while live, kept on a trade that closed. Null on every other row. */
    exitIncompleteAt: timestamp("exit_incomplete_at", { withTimezone: true, mode: "date" }),
    /** ADR-160 (HC-TR-320): when the trader was last reminded of that unfinished exit. */
    exitRemindedAt: timestamp("exit_reminded_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (t) => [index("strategies_user_id_idx").on(t.userId), index("strategies_user_status_idx").on(t.userId, t.status), index("strategies_autopilot_idx").on(t.userId, t.autopilotPlaybookId, t.venue, t.asset),
    // ADR-110: one open Autopilot trade per trader, playbook, venue, asset and structure, whatever two passes or two leaders do
    uniqueIndex("strategies_autopilot_open_uq").on(t.userId, t.autopilotPlaybookId, t.venue, t.asset, t.autopilotStructure).where(sql`${t.status} in ('paper', 'live') and ${t.autopilotPlaybookId} is not null`), // ADR-148: a live entry is held to the same one-at-a-time rule
    index("strategies_autopilot_mandate_idx").on(t.autopilotMandateId),
  ],
);

export const strategyLegs = pgTable(
  "strategy_legs",
  {
    id: text("id").primaryKey(),
    strategyId: text("strategy_id")
      .notNull()
      .references(() => strategies.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["call", "put", "future"] }).notNull(),
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    /** Venue-listed strike as a decimal string; empty for futures. */
    strike: text("strike").notNull().default(""),
    expiry: text("expiry").notNull(),
    symbol: text("symbol").notNull(),
    lots: integer("lots").notNull(),
    price: text("price").notNull(),
    entryPrice: text("entry_price"),
    exitPrice: text("exit_price"),
    iv: text("iv"),
    status: text("status", { enum: ["open", "squared_off"] }).notNull().default("open"),
    isAdjustment: boolean("is_adjustment").notNull().default(false),
    position: integer("position").notNull().default(0),
    openedAt: timestamp("opened_at", { withTimezone: true, mode: "date" }),
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
    closeReason: text("close_reason", { enum: ["expired", "squared_off", "stopped", "target", "outside_app"] }),
    orderId: text("order_id"),
    ...timestamps,
  },
  (t) => [index("strategy_legs_strategy_id_idx").on(t.strategyId)],
);

/** One P&L point per strategy per calendar day, upserted by the client's tick (HC-TR-076). */
export const strategyPnl = pgTable(
  "strategy_pnl",
  {
    strategyId: text("strategy_id")
      .notNull()
      .references(() => strategies.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    pnl: text("pnl").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("strategy_pnl_strategy_day_uq").on(t.strategyId, t.day)],
);

/** Venue orders behind live legs (ADR-025): one row per placement attempt outcome, keyed by the client order id. */
export const strategyOrders = pgTable(
  "strategy_orders",
  {
    id: text("id").primaryKey(),
    strategyId: text("strategy_id")
      .notNull()
      .references(() => strategies.id, { onDelete: "cascade" }),
    legId: text("leg_id")
      .notNull()
      .references(() => strategyLegs.id, { onDelete: "cascade" }),
    /** Batch this order was placed in (idempotency key of the placement). */
    batchId: text("batch_id").notNull(),
    purpose: text("purpose", { enum: ["entry", "exit", "adjustment"] }).notNull(),
    /** Market, or a limit at the reviewed mark (ADR-044 adjustment entries). */
    orderType: text("order_type", { enum: ["market", "limit"] }).notNull().default("market"),
    limitPrice: text("limit_price"),
    clientOrderId: text("client_order_id").notNull(),
    venueOrderId: text("venue_order_id"),
    productId: integer("product_id").notNull(),
    symbol: text("symbol").notNull(),
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    size: integer("size").notNull(),
    state: text("state", { enum: ["pending", "filled", "failed", "cancelled", "closed"] }).notNull(),
    fillPrice: text("fill_price"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(1),
    ...timestamps,
  },
  (t) => [index("strategy_orders_strategy_id_idx").on(t.strategyId), uniqueIndex("strategy_orders_client_uq").on(t.clientOrderId)],
);

/** Adjustment batches on an active strategy (ADR-044): what changed, why, and the realised P&L of the closed lots. */
/** Stop and target rules on a strategy (ADR-059 §2.3): the engine fires them from the venue's marks. */
export const strategyRules = pgTable(
  "strategy_rules",
  {
    id: text("id").primaryKey(),
    strategyId: text("strategy_id")
      .notNull()
      .references(() => strategies.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["stop", "target", "leg_stop", "spot", "time", "trail", "step", "lock", "leg_take"] }).notNull(),
    trigger: text("trigger", { enum: ["money", "pct", "multiple", "price", "above", "below", "at", "dte", "settle"] }).notNull(),
    value: text("value").notNull(),
    basis: text("basis", { enum: ["credit", "debit", "max_loss"] }),
    basisUsd: text("basis_usd"),
    /** The level in the kind's own unit (see StrategyRule.thresholdUsd). */
    thresholdUsd: text("threshold_usd").notNull(),
    /** The watched leg (leg_stop and leg_take only). */
    legId: text("leg_id").references(() => strategyLegs.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: ["strategy", "leg"] }).notNull().default("strategy"),
    /**
     * A trailing target (ADR-103): the give-back's unit and value, and the best P&L seen since the target was reached.
     * On a leg stop the two give-back columns say "then trail the rest" (ADR-104); the trail rule the engine arms keeps
     * its own give-back in trigger / value and its best gain in peak_pnl.
     */
    trailTrigger: text("trail_trigger", { enum: ["money", "pct"] }),
    trailValue: text("trail_value"),
    peakPnl: text("peak_pnl"),
    /** A profit step (ADR-120): the share of every open leg's lots it closes. */
    closeShare: text("close_share"),
    channels: jsonb("channels").$type<string[]>().notNull().default(sql`'["push"]'::jsonb`),
    state: text("state", { enum: ["armed", "fired", "disarmed"] }).notNull().default("armed"),
    firedAt: timestamp("fired_at", { withTimezone: true }),
    firedPnl: text("fired_pnl"),
    outcome: text("outcome", { enum: ["closed", "partial"] }),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("strategy_rules_strategy_id_idx").on(t.strategyId), index("strategy_rules_state_idx").on(t.state)],
);

export const strategyAdjustments = pgTable(
  "strategy_adjustments",
  {
    id: text("id").primaryKey(),
    strategyId: text("strategy_id")
      .notNull()
      .references(() => strategies.id, { onDelete: "cascade" }),
    /** The caller's idempotency key, or `adj:<id>` when none was given; also the order batch id for live. Unique per strategy. */
    batchId: text("batch_id").notNull(),
    reason: text("reason"),
    added: integer("added").notNull().default(0),
    trimmed: integer("trimmed").notNull().default(0),
    closed: integer("closed").notNull().default(0),
    realizedPnl: text("realized_pnl").notNull().default("0"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("strategy_adjustments_strategy_id_idx").on(t.strategyId), uniqueIndex("strategy_adjustments_batch_uq").on(t.strategyId, t.batchId)],
);

/** Referral commissions (Phase 4 item 3, ADR-031): one row per referred subscription, settled by an admin. */
export const referralCommissions = pgTable(
  "referral_commissions",
  {
    id: text("id").primaryKey(),
    referrerId: text("referrer_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    referredUserId: text("referred_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
    planName: text("plan_name").notNull(),
    interval: text("interval", { enum: ["monthly", "quarterly", "yearly"] }),
    /** What the referred user paid (INR) and the commission on it at the referrer's percentage at that time. */
    amountInr: text("amount_inr").notNull().default("0"),
    commissionInr: text("commission_inr").notNull().default("0"),
    commissionPct: text("commission_pct").notNull().default("0"),
    status: text("status", { enum: ["paid", "pending", "not_paid"] }).notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true, mode: "date" }),
    note: text("note"),
    proofUrl: text("proof_url"),
    ...timestamps,
  },
  (t) => [index("referral_commissions_referrer_idx").on(t.referrerId), uniqueIndex("referral_commissions_subscription_uq").on(t.subscriptionId)],
);

/** Raw bytes (banner images, ADR-033). drizzle has no bytea column, so a custom type maps Buffer <-> bytea. */
const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => "bytea",
  toDriver: (value) => value,
  fromDriver: (value) => Buffer.from(value),
});

/** Promotional banners (Phase 4 item 4b, ADR-033): scheduled popups with the image stored inline (≤ 5 MB). */
export const banners = pgTable("banners", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  linkUrl: text("link_url"),
  frequency: text("frequency", { enum: ["every_time", "once_per_session", "once_per_day"] }).notNull().default("once_per_day"),
  startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }),
  endsAt: timestamp("ends_at", { withTimezone: true, mode: "date" }),
  active: boolean("active").notNull().default(true),
  image: bytea("image").notNull(),
  imageType: text("image_type").notNull(),
  imageBytes: integer("image_bytes").notNull(),
  ...timestamps,
});

/** Discount coupons (Phase 4 item 2, ADR-034). Values are decimal strings; plan / interval scope as arrays. */
export const coupons = pgTable(
  "coupons",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull(),
    description: text("description").notNull().default(""),
    discountType: text("discount_type", { enum: ["percent", "fixed"] }).notNull(),
    discountValue: text("discount_value").notNull(),
    minOrderInr: text("min_order_inr").notNull().default("0"),
    maxUses: integer("max_uses"),
    usedCount: integer("used_count").notNull().default(0),
    perUserLimit: integer("per_user_limit").notNull().default(1),
    startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }),
    endsAt: timestamp("ends_at", { withTimezone: true, mode: "date" }),
    scope: text("scope", { enum: ["public", "community"] }).notNull().default("public"),
    planIds: jsonb("plan_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    intervals: jsonb("intervals").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    assignedUserIds: jsonb("assigned_user_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    active: boolean("active").notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex("coupons_code_uq").on(t.code)],
);

/** One row per checkout attempt (ADR-034): pending on order creation, paid after a verified confirmation or webhook. */
export const payments = pgTable(
  "payments",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    planId: text("plan_id").references(() => plans.id, { onDelete: "set null" }),
    planName: text("plan_name").notNull(),
    interval: text("interval", { enum: ["monthly", "quarterly", "yearly"] }).notNull(),
    listInr: text("list_inr").notNull(),
    planDiscountInr: text("plan_discount_inr").notNull().default("0.00"),
    couponId: text("coupon_id").references(() => coupons.id, { onDelete: "set null" }),
    couponCode: text("coupon_code"),
    couponDiscountInr: text("coupon_discount_inr").notNull().default("0.00"),
    taxInr: text("tax_inr").notNull().default("0.00"),
    amountInr: text("amount_inr").notNull(),
    status: text("status", { enum: ["paid", "pending", "failed"] }).notNull(),
    method: text("method"),
    orderId: text("order_id"),
    razorpayPaymentId: text("razorpay_payment_id"),
    failureReason: text("failure_reason"),
    invoiceNo: text("invoice_no"),
    subscriptionId: text("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
    paidAt: timestamp("paid_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (t) => [index("payments_user_id_idx").on(t.userId), uniqueIndex("payments_order_id_uq").on(t.orderId), uniqueIndex("payments_rzp_payment_uq").on(t.razorpayPaymentId), uniqueIndex("payments_invoice_no_uq").on(t.invoiceNo)],
);

/** Promotional email campaigns (Phase 4 item 4c, ADR-035) and one delivery row per recipient. */
export const campaigns = pgTable("campaigns", {
  id: text("id").primaryKey(),
  subject: text("subject").notNull(),
  message: text("message").notNull(),
  segment: text("segment", { enum: ["all", "paid", "free", "expired"] }).notNull().default("all"),
  sentById: text("sent_by_id").references(() => users.id, { onDelete: "set null" }),
  sentBy: text("sent_by").notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }).notNull(),
  recipients: integer("recipients").notNull().default(0),
  delivered: integer("delivered").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  ...timestamps,
});

export const campaignRecipients = pgTable(
  "campaign_recipients",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    status: text("status", { enum: ["sent", "failed"] }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }).notNull(),
    error: text("error"),
  },
  (t) => [index("campaign_recipients_campaign_idx").on(t.campaignId)],
);

/** Every table, for `drizzle(client, { schema })`; declared last so each table exists before it is referenced. */
/** Alerts (Phase 5 item 2, ADR-052): a trader's price / ATM IV / strategy P&L rules; the client evaluates, the server records and delivers. */
export const alerts = pgTable(
  "alerts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["price", "iv", "pnl"] }).notNull(),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    strategyId: text("strategy_id").references(() => strategies.id, { onDelete: "cascade" }),
    strategyName: text("strategy_name"),
    op: text("op", { enum: [">=", "<="] }).notNull(),
    value: text("value").notNull(),
    channels: jsonb("channels").$type<string[]>().notNull().default(sql`'["push"]'::jsonb`),
    state: text("state", { enum: ["armed", "triggered", "paused"] }).notNull().default("armed"),
    lastValue: text("last_value"),
    triggeredAt: timestamp("triggered_at", { withTimezone: true }),
    /** ADR-065: the venue this row belongs to; every row so far is Delta India. */
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("alerts_user_id_idx").on(t.userId)],
);

/** IV history (ADR-056, GAPS #62): ATM IV per listed expiry with the spot, every snapshot; `front` marks the expiry the daily series follows. */
export const ivSnapshots = pgTable(
  "iv_snapshots",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    expiry: text("expiry").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull(),
    /** ATM implied volatility as a decimal fraction string ("0.42445"). */
    atmIv: text("atm_iv").notNull(),
    spot: text("spot").notNull(),
    atmStrike: text("atm_strike").notNull(),
    front: boolean("front").notNull().default(false),
    /** ADR-065: the venue this row belongs to; every row so far is Delta India. */
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
  },
  (t) => [index("iv_snapshots_asset_ts_idx").on(t.venue, t.asset, t.ts), index("iv_snapshots_front_idx").on(t.venue, t.asset, t.front, t.ts)],
);

/** Per-option mark and mark IV every snapshot, 7 days (ADR-056, GAPS #32: the details sparkline). */
export const instrumentMarks = pgTable(
  "instrument_marks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    symbol: text("symbol").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull(),
    mark: text("mark").notNull(),
    markIv: text("mark_iv"),
    /** ADR-065: the venue this row belongs to; every row so far is Delta India. */
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
  },
  (t) => [index("instrument_marks_symbol_ts_idx").on(t.venue, t.symbol, t.ts), index("instrument_marks_ts_idx").on(t.ts)],
);

export const schema = {
  users,
  sessions,
  accounts,
  verifications,
  passkeys,
  userSettings,
  brokers,
  brokerCredentials,
  subscriptions,
  auditLog,
  strategies,
  strategyLegs,
  strategyPnl,
  strategyOrders,
  plans,
  menuItems,
  referralCommissions,
  banners,
  coupons,
  payments,
  campaigns,
  campaignRecipients,
  alerts,
  ivSnapshots,
  instrumentMarks,
};
export type Schema = typeof schema;

/**
 * Fills read from the venue per account (ADR-073): the trader's own trades, whether or not HapieCoin placed them;
 * verified P&L is computed from these alone. Disconnecting a key drops its fills (cascade); reconnecting re-reads
 * what the venue still offers.
 */
export const venueFills = pgTable(
  "venue_fills",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => brokerCredentials.id, { onDelete: "cascade" }),
    /** The venue's own fill id; unique per account. */
    venueFillId: text("venue_fill_id").notNull(),
    orderId: text("order_id"),
    productId: integer("product_id").notNull(),
    symbol: text("symbol"),
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    /** Contracts. */
    size: integer("size").notNull(),
    price: text("price").notNull(),
    commission: text("commission").notNull().default("0"),
    role: text("role"),
    /** The product's contract value looked up at ingest, while the product is still served; null when it was not. */
    contractValue: text("contract_value"),
    filledAt: timestamp("filled_at", { withTimezone: true, mode: "date" }).notNull(),
    /** The venue's row as received (the first live read settles the exact shape; disputes read it). */
    raw: jsonb("raw"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("venue_fills_account_fill_uq").on(t.accountId, t.venueFillId), index("venue_fills_user_filled_idx").on(t.userId, t.filledAt)],
);

/** Where the fills read of each account stands: when it last ran, the newest fill held, what went wrong. */
export const fillWatermarks = pgTable("fill_watermarks", {
  accountId: text("account_id")
    .primaryKey()
    .references(() => brokerCredentials.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  lastReadAt: timestamp("last_read_at", { withTimezone: true, mode: "date" }).notNull(),
  lastFillAt: timestamp("last_fill_at", { withTimezone: true, mode: "date" }),
  fills: integer("fills").notNull().default(0),
  /** Where an earlier walk stopped on its page cap; the next pass carries on from here (older pages). */
  resumeAfter: text("resume_after"),
  /** Products whose venue position is not what the held fills add up to (opened before the read, or beyond the venue's history). */
  partialProducts: jsonb("partial_products").$type<number[]>().notNull().default(sql`'[]'::jsonb`),
  error: text("error"),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/** The public trader page (ADR-075): a handle and what the page discloses; off until the trader turns it on. */
export const traderPages = pgTable(
  "trader_pages",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Lower-case, unique across users; null until chosen. */
    handle: text("handle"),
    enabled: boolean("enabled").notNull().default(false),
    showDays: boolean("show_days").notNull().default(false),
    showAccounts: boolean("show_accounts").notNull().default(false),
    showMonths: boolean("show_months").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("trader_pages_handle_uq").on(t.handle)],
);

/**
 * End-of-day option chains (ADR-077): every listed option's mark and mark IV with the spot, once a day per venue and
 * underlying at the asset's settlement hour, kept 400 days. The backtest's ground truth: a template is placed on
 * these ladders and settled on these spots.
 */
export const chainEod = pgTable(
  "chain_eod",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    /** UTC calendar day, YYYY-MM-DD. */
    day: text("day").notNull(),
    expiry: text("expiry").notNull(),
    strike: text("strike").notNull(),
    kind: text("kind", { enum: ["call", "put"] }).notNull(),
    mark: text("mark").notNull(),
    markIv: text("mark_iv"),
    spot: text("spot").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull(),
    /** ADR-098: "snapshot" = recorded live by the snapshotter at the settlement hour; "candles" = reconstructed from the venue's public candle history (no mark IV). */
    source: text("source", { enum: ["snapshot", "candles"] }).notNull().default("snapshot"),
  },
  (t) => [uniqueIndex("chain_eod_row_uq").on(t.venue, t.asset, t.day, t.expiry, t.strike, t.kind), index("chain_eod_asset_day_idx").on(t.venue, t.asset, t.day), index("chain_eod_ts_idx").on(t.ts)],
);

/** ADR-098: one row per expiry the candle backfill has scanned for a venue and underlying, so a restarted job resumes where it stopped and an unexpired expiry is rescanned after a week. */
export const chainEodBackfill = pgTable(
  "chain_eod_backfill",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    /** The expiry date scanned, YYYY-MM-DD. */
    expiry: text("expiry").notNull(),
    /** Strikes found with candles. */
    strikes: integer("strikes").notNull(),
    /** Rows written to chain_eod by that scan. */
    rows: integer("rows").notNull(),
    /** Candle requests the scan cost. */
    requests: integer("requests").notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("chain_eod_backfill_uq").on(t.venue, t.asset, t.expiry)],
);

/** ADR-101: one stored record per playbook, venue and asset, the engine's result over the recorded chain history, recomputed when a newer day lands. */
export const playbookRecords = pgTable(
  "playbook_records",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    playbookId: text("playbook_id").notNull(),
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
    /** The recorded range the record covers (YYYY-MM-DD); null when nothing was recorded. */
    firstDay: text("first_day"),
    lastDay: text("last_day"),
    /** Recorded days the record was computed over: with lastDay, the stamp that decides whether a recompute is due. */
    days: integer("days").notNull().default(0),
    status: text("status", { enum: ["pass", "fail", "insufficient", "control-ok", "control-alarm"] }).notNull(),
    record: jsonb("record").$type<PlaybookRecord>().notNull(),
  },
  (t) => [uniqueIndex("playbook_records_uq").on(t.playbookId, t.venue, t.asset)],
);

/**
 * ADR-102 (HC-TR-207): what a playbook would place on the latest recorded day, one row per playbook, venue, asset and
 * day, detected after the end-of-day write. Global rows; the per-user mark lives in `playbook_proposal_marks`.
 */
export const playbookProposals = pgTable(
  "playbook_proposals",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    playbookId: text("playbook_id").notNull(),
    venue: text("venue", { enum: VENUES }).notNull().default("delta_india"),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    /** The recorded day the plan enters on (YYYY-MM-DD). */
    day: text("day").notNull(),
    expiry: text("expiry").notNull(),
    spot: text("spot").notNull(),
    legs: jsonb("legs").$type<ProposalLeg[]>().notNull(),
    /** Decimal strings in cents; the extremes are null when unbounded. */
    entryCost: text("entry_cost").notNull(),
    maxProfit: text("max_profit"),
    maxLoss: text("max_loss"),
    recordStatus: text("record_status", { enum: ["pass", "fail", "insufficient", "control-ok", "control-alarm"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("playbook_proposals_uq").on(t.playbookId, t.venue, t.asset, t.day), index("playbook_proposals_day_idx").on(t.venue, t.day)],
);

/** ADR-102 (HC-TR-208, HC-TR-209): a user's mark on a proposal (taken in the Builder, dismissed) and when their Telegram message for it went out. */
export const playbookProposalMarks = pgTable(
  "playbook_proposal_marks",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    proposalId: bigserial("proposal_id", { mode: "number" })
      .notNull()
      .references(() => playbookProposals.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["new", "taken", "dismissed"] }).notNull().default("new"),
    telegramSentAt: timestamp("telegram_sent_at", { withTimezone: true, mode: "date" }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("playbook_proposal_marks_uq").on(t.userId, t.proposalId), index("playbook_proposal_marks_sent_idx").on(t.userId, t.telegramSentAt)],
);

/** ADR-108 (HC-TR-216): a trader's Autopilot switch and the playbooks switched on, each with how its winners are taken off. Paper only. */
export const autopilotSettings = pgTable("autopilot_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  strategies: jsonb("strategies").$type<AutopilotStrategy[]>().notNull().default(sql`'[]'::jsonb`),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/** ADR-108 (HC-TR-218): Autopilot's log per trader: every paper entry, every reason a switched-on playbook did not enter (written once per change of reason), and every better entry noted while a trade was open. */
export const autopilotRuns = pgTable(
  "autopilot_runs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    playbookId: text("playbook_id").notNull(),
    venue: text("venue", { enum: VENUES }).notNull(),
    asset: text("asset", { enum: ["BTC", "ETH", "XAUT"] }).notNull(),
    kind: text("kind", { enum: ["entered", "skipped", "noted"] }).notNull(),
    reason: text("reason").notNull(),
    strategyId: text("strategy_id").references(() => strategies.id, { onDelete: "set null" }),
    detail: jsonb("detail").$type<AutopilotRunDetail>().notNull().default(sql`'{}'::jsonb`),
    at: timestamp("at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [index("autopilot_runs_user_at_idx").on(t.userId, t.at), index("autopilot_runs_key_idx").on(t.userId, t.playbookId, t.venue, t.asset, t.at)],
);

/**
 * ADR-141 / ADR-142 (HC-TR-269..276): a strategy an admin saved for Autopilot, beside the built-in list. One row is one
 * version: its id is what Autopilot trades it under, so a version's trades and log lines are its own. Only a row at
 * stage `paper` is traded. Paper only.
 */
export const autopilotSavedStrategies = pgTable(
  "autopilot_saved_strategies",
  {
    id: text("id").primaryKey(),
    familyId: text("family_id").notNull(),
    version: integer("version").notNull().default(1),
    name: text("name").notNull(),
    summary: text("summary").notNull(),
    definition: jsonb("definition").$type<SavedDefinition>().notNull(),
    stage: text("stage", { enum: ["draft", "backtested", "paper", "retired"] }).notNull().default("draft"),
    audience: text("audience", { enum: ["admins", "users", "plans"] }).notNull().default("admins"),
    userIds: jsonb("user_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    planIds: jsonb("plan_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    backtest: jsonb("backtest").$type<SavedBacktest>(),
    backtestAt: timestamp("backtest_at", { withTimezone: true, mode: "date" }),
    /** ADR-145 (HC-TR-292): who approved this version for live, when, and on which paper record; null while it is not approved. The row still trades on paper only. */
    approval: jsonb("approval").$type<SavedApproval>(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("autopilot_saved_strategies_family_version_uq").on(t.familyId, t.version),
    index("autopilot_saved_strategies_stage_idx").on(t.stage),
    // one version of a family is on paper at a time: two publishes at once cannot both win
    uniqueIndex("autopilot_saved_strategies_family_paper_uq").on(t.familyId).where(sql`${t.stage} = 'paper'`),
  ],
);

/**
 * ADR-147 (HC-TR-296): the mandate a trader signs before Autopilot may trade a saved strategy live for them: per
 * trader, per version of a strategy (a new version is a new row there, so it needs a new mandate) and per exchange
 * account, with the limits and the statements in the words signed. A RECORD ONLY until the engine's live entry is
 * built: nothing reads it, and Autopilot trades on paper only. Amounts are whole US dollars the trader typed.
 */
export const autopilotMandates = pgTable(
  "autopilot_mandates",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    strategyId: text("strategy_id")
      .notNull()
      .references(() => autopilotSavedStrategies.id, { onDelete: "restrict" }),
    /** The exchange account it may trade through; null once that account was removed, which ends the mandate. */
    accountId: text("account_id").references(() => brokerCredentials.id, { onDelete: "set null" }),
    lots: integer("lots").notNull(),
    maxCapitalUsd: integer("max_capital_usd").notNull(),
    dayLossLimitUsd: integer("day_loss_limit_usd").notNull(),
    weekLossLimitUsd: integer("week_loss_limit_usd").notNull(),
    maxOpen: integer("max_open").notNull(),
    statements: jsonb("statements").$type<Record<string, string>>().notNull(),
    state: text("state", { enum: ["active", "paused", "ended"] }).notNull().default("active"),
    signedAt: timestamp("signed_at", { withTimezone: true, mode: "date" }).notNull(),
    pausedAt: timestamp("paused_at", { withTimezone: true, mode: "date" }),
    pauseReason: text("pause_reason"),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    endReason: text("end_reason"),
    ...timestamps,
  },
  (t) => [
    // one mandate that has not ended per trader and strategy: two signings at once cannot both win
    uniqueIndex("autopilot_mandates_user_strategy_live_uq").on(t.userId, t.strategyId).where(sql`${t.state} <> 'ended'`),
    index("autopilot_mandates_strategy_idx").on(t.strategyId),
  ],
);

/**
 * The exchange's public mark candles as a backtest downloaded them (ADR-144; HC-TR-287): one row per series (an
 * option's `MARK:` symbol, or the perpetual's for the spot) and resolution. `bars` holds the closes, oldest first, as
 * [bar start in seconds, close]; a bar missing inside [fromMs, toMs] does not exist at the venue. Nothing past the
 * moment of the download is kept (a series asked for beyond "now" comes back padded with its last price, GAPS #179).
 * Public data, no account behind it.
 */
export const markCandles = pgTable(
  "mark_candles",
  {
    venue: text("venue").notNull(),
    symbol: text("symbol").notNull(),
    resolution: text("resolution").$type<SavedBacktestResolution>().notNull(),
    fromMs: bigint("from_ms", { mode: "number" }).notNull(),
    toMs: bigint("to_ms", { mode: "number" }).notNull(),
    bars: jsonb("bars").$type<[number, number][]>().notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "mark_candles_pk", columns: [t.venue, t.symbol, t.resolution] })],
);

/**
 * A run of the backtest in the app on a saved strategy (ADR-144; HC-TR-288). `definition` is the settings it tested:
 * its figures can be put on the strategy only while the strategy still has them. `result` is everything but the
 * identity and the state: the period, the figures, the trades and what the run could not do. Paper arithmetic only.
 */
export const autopilotSavedBacktests = pgTable(
  "autopilot_saved_backtests",
  {
    id: text("id").primaryKey(),
    strategyId: text("strategy_id")
      .notNull()
      .references(() => autopilotSavedStrategies.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["running", "done", "failed"] }).notNull().default("running"),
    definition: jsonb("definition").$type<SavedDefinition>().notNull(),
    progress: jsonb("progress").$type<{ done: number; total: number }>().notNull(),
    result: jsonb("result").$type<Pick<SavedBacktestRun, "from" | "to" | "resolution" | "figures" | "noEntry" | "barsJudged" | "barsSkipped" | "notes" | "trades">>().notNull(),
    error: text("error"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (t) => [index("autopilot_saved_backtests_strategy_id_idx").on(t.strategyId, t.createdAt)],
);

/**
 * Single orders sent to a preview exchange through its order port (ADR-181; HC-TR-366..368). A table of its own, apart
 * from `strategy_orders`: an order here belongs to no strategy, is known by text ids and a decimal size, and its state
 * is what the exchange was READ to say. The row is written before the request is sent, so no order can exist at the
 * exchange without one, and its id is the id the exchange knows the order by (the client order id): sending an order
 * again sends the same id. Every row is an order for real money: there is no test environment behind this table.
 */
export const venueOrders = pgTable(
  "venue_orders",
  {
    /** Also the client order id sent to the exchange: letters, digits, dashes and underscores, at most 36. */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The key the order went through; null once that key was removed (the row is kept). */
    accountId: text("account_id").references(() => brokerCredentials.id, { onDelete: "set null" }),
    /** The moment that key was connected when the order was sent: a key connected again under the same name is another key, and the order is not followed with it. */
    keyConnectedAt: timestamp("key_connected_at", { withTimezone: true, mode: "date" }).notNull(),
    /** The name the request gave itself: the same request sent twice is one order. */
    idempotencyKey: text("idempotency_key").notNull(),
    venue: text("venue", { enum: VENUES }).notNull(),
    symbol: text("symbol").notNull(),
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    /** Decimal text, in the exchange's own unit. */
    qty: text("qty").notNull(),
    limitPrice: text("limit_price").notNull(),
    reduceOnly: boolean("reduce_only").notNull(),
    state: text("state").$type<PreviewOrderState>().notNull(),
    venueOrderId: text("venue_order_id"),
    /** The exchange's own word for the order's state at the last read. */
    venueStatus: text("venue_status"),
    filledQty: text("filled_qty"),
    avgFillPrice: text("avg_fill_price"),
    fee: text("fee"),
    note: text("note"),
    attempts: integer("attempts").notNull().default(1),
    /** When the order was last sent: an order is not believed missing until a while after. */
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    /** Counts the changes of the row: a change is written only over the version it was decided on, so two requests at work on one order never overwrite each other. */
    version: integer("version").notNull().default(0),
    /** The exchange's row for this order exactly as it was last read, for later questions. */
    lastRow: jsonb("last_row").$type<unknown>(),
    checkedAt: timestamp("checked_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (t) => [index("venue_orders_user_created_idx").on(t.userId, t.createdAt), index("venue_orders_account_idx").on(t.accountId), uniqueIndex("venue_orders_user_request_uq").on(t.userId, t.idempotencyKey)],
);

/**
 * A key's owner agreed that the key may be used for orders (ADR-181; HC-SH-157). A key connected to READ an account
 * (ADR-179) is used for an order only while a row here names it and still matches it: `keyConnectedAt` is the moment
 * the key was connected when its owner agreed, so a key replaced under the same name has no agreement. Removing the
 * key removes the row.
 */
export const venueOrderConsents = pgTable("venue_order_consents", {
  credentialId: text("credential_id")
    .primaryKey()
    .references(() => brokerCredentials.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  keyConnectedAt: timestamp("key_connected_at", { withTimezone: true, mode: "date" }).notNull(),
  agreedAt: timestamp("agreed_at", { withTimezone: true, mode: "date" }).notNull(),
});
