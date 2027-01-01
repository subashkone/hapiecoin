import { z } from "zod";
import {
  Currency,
  DecimalString,
  IsoDateTime,
  PnlBasis,
  Role,
  Underlying,
  Venue,
  isNonNegativeDecimal,
  isPositiveDecimal,
} from "./primitives.js";

const PositiveDecimal = DecimalString.refine(isPositiveDecimal, { message: "must be greater than zero" });
const NonNegativeDecimal = DecimalString.refine(isNonNegativeDecimal, { message: "must not be negative" });

export const MINDFUL_PAUSE_MIN_S = 10;
export const MINDFUL_PAUSE_MAX_S = 300;
/** Mindful Trading pause (ADR-074; HC-TR-182..183): a pause before a live order on a day the trader is already down. */
export const MindfulSettings = z.strictObject({
  enabled: z.boolean(),
  /** Today's live loss (USD) beyond which the pause starts; "0" = any loss. */
  thresholdUsd: NonNegativeDecimal,
  pauseSeconds: z.number().int().min(MINDFUL_PAUSE_MIN_S).max(MINDFUL_PAUSE_MAX_S),
});
export type MindfulSettings = z.infer<typeof MindfulSettings>;
export const DEFAULT_MINDFUL: MindfulSettings = { enabled: true, thresholdUsd: "0", pauseSeconds: 30 };

/** Opaque identifier issued by the auth layer / database. */
export const Id = z.string().min(1).max(128);
export type Id = z.infer<typeof Id>;

export const Avatar = z.enum(["rocket", "diamond", "lightning"]);
export type Avatar = z.infer<typeof Avatar>;

/** 10-digit mobile number as collected at sign-up (HC-PB-031). */
export const Mobile = z.string().regex(/^[0-9]{10}$/, "expected a 10-digit mobile number");
export type Mobile = z.infer<typeof Mobile>;

/** Referral codes are short, upper-case alphanumerics so they survive being typed from a screenshot. */
export const ReferralCode = z.string().regex(/^[A-Z0-9]{6,12}$/, "expected 6–12 upper-case letters or digits");
export type ReferralCode = z.infer<typeof ReferralCode>;

export const User = z.strictObject({
  id: Id,
  email: z.email(),
  name: z.string().trim().min(1).max(100),
  mobile: Mobile.optional(),
  role: Role,
  avatar: Avatar,
  referralCode: ReferralCode,
  createdAt: IsoDateTime,
  /** Two-factor sign-in with an authenticator app is on (ADR-078). */
  twoFactorEnabled: z.boolean().optional(),
});
export type User = z.infer<typeof User>;

export const Theme = z.enum(["dark", "light"]);
export type Theme = z.infer<typeof Theme>;

export const Density = z.enum(["comfortable", "compact"]);
export type Density = z.infer<typeof Density>;

/** Per-user display and calculation preferences (HC-SH-038..042, HC-SH-044). */
export const UserSettings = z.strictObject({
  currency: Currency,
  /** USD → INR rate applied to every displayed money figure when currency is INR. */
  conversionRate: PositiveDecimal,
  pnlBasis: PnlBasis,
  /** Contracts per lot for each underlying; every underlying must be present. */
  lotSizes: z.record(Underlying, PositiveDecimal),
  theme: Theme,
  density: Density,
  /** Absent from an older client's PUT: the default (on, any loss, 30 s). */
  mindful: MindfulSettings.default(() => ({ ...DEFAULT_MINDFUL })),
  /** ADR-102: a Telegram message for each new playbook proposal whose record passes (needs a linked chat; off by default; absent from an older client's PUT). */
  proposalsTelegram: z.boolean().default(false),
});
export type UserSettings = z.infer<typeof UserSettings>;

export const BrokerScope = z.enum(["GLOBAL", "USER"]);
export type BrokerScope = z.infer<typeof BrokerScope>;

/** Exchange fee profile used for paper-trading cost estimates (HC-SH-032, HC-SH-045..048). Percentages are "0.05" = 0.05 %. */
export const Broker = z.strictObject({
  id: Id,
  name: z.string().trim().min(1).max(80),
  feePct: NonNegativeDecimal,
  gstPct: NonNegativeDecimal,
  feeCapPct: NonNegativeDecimal,
  scope: BrokerScope,
  /** The venue the broker's credentials trade on (ADR-065). */
  venue: Venue,
});
export type Broker = z.infer<typeof Broker>;

/** Masked key: four asterisks followed by the last four characters of the real key. */
export const API_KEY_MASKED_RE = /^\*{4}[A-Za-z0-9]{4}$/;
export const ApiKeyMasked = z.string().regex(API_KEY_MASKED_RE, "expected a masked key such as ****ab12");
export type ApiKeyMasked = z.infer<typeof ApiKeyMasked>;

/** Produce the public form of an API key. Keys shorter than four characters are fully masked. */
export function maskApiKey(apiKey: string): ApiKeyMasked {
  const tail = apiKey.slice(-4).replace(/[^A-Za-z0-9]/g, "x");
  return `****${tail.padStart(4, "x")}`;
}

/**
 * What a client may ever learn about stored exchange credentials (HC-SH-031, HC-SH-036).
 * Strict: any extra field, and in particular a secret, fails validation.
 */
/** A trader's name for one exchange key: "Main", "Sub 1", "Hedge book" (HC-SH-123; ADR-068). */
export const AccountLabel = z.string().trim().min(1, "Name the account").max(32);
export type AccountLabel = z.infer<typeof AccountLabel>;
/** Keys per exchange per trader: Delta sub-accounts are few, and every key is one more secret to keep. */
export const MAX_ACCOUNTS_PER_BROKER = 5;

/** One connected key (an "account"): several may exist per exchange, told apart by their label. */
export const BrokerCredentialPublic = z.strictObject({
  id: Id,
  brokerId: Id,
  label: AccountLabel,
  apiKeyMasked: ApiKeyMasked,
  connectedAt: IsoDateTime,
  /** Egress IP the user must whitelist at the exchange. */
  whitelistedIp: z.ipv4(),
});
export type BrokerCredentialPublic = z.infer<typeof BrokerCredentialPublic>;

/**
 * ADR-179 (HC-SH-155): a key connected to READ an account on a venue HapieCoin places no order on. Listed apart from
 * `BrokerCredentialPublic`: every screen that asks "is an exchange connected for trading" reads that list, and a
 * read-only key must never answer it. Strict, as that one is: a secret fails validation.
 */
export const ReadOnlyAccount = z.strictObject({
  id: Id,
  brokerId: Id,
  venue: Venue,
  label: AccountLabel,
  apiKeyMasked: ApiKeyMasked,
  connectedAt: IsoDateTime,
  /** Egress IP the user must put on the key's list at the exchange. */
  whitelistedIp: z.ipv4(),
});
export type ReadOnlyAccount = z.infer<typeof ReadOnlyAccount>;

/**
 * The trader's read-only keys, and the venues on which this trader may connect one here (empty where none may).
 * `orderable` (ADR-182) names the venues on which this trader could place single orders through such a key on this
 * server: none for anyone but an admin, and none where the server's setting names no venue. A server from before it
 * sends none, which reads as none.
 */
export const ReadOnlyAccountList = z.strictObject({ items: z.array(ReadOnlyAccount), linkable: z.array(Venue), orderable: z.array(Venue).default([]) });
export type ReadOnlyAccountList = z.infer<typeof ReadOnlyAccountList>;

/**
 * ADR-179 (HC-TR-360): what a read-only key's account held when it was read. A position is the venue's own symbol, a
 * side and a positive size in the venue's unit, as the venue gave it (on CoinSwitch taken to be the coin, GAPS #212 l);
 * `null` is a figure the venue did not give, never a zero. `coins` empty
 * means the venue reported no balance, which is not a balance of zero.
 */
export const AccountSnapshot = z.strictObject({
  accountId: Id,
  brokerId: Id,
  venue: Venue,
  /** When the exchange was asked; an answer may be up to a few seconds old when it is served again. */
  readAt: IsoDateTime,
  balances: z.strictObject({
    equityUsd: DecimalString.nullable(),
    availableUsd: DecimalString.nullable(),
    coins: z.array(z.strictObject({ coin: z.string().min(1), walletBalance: DecimalString, equity: DecimalString.nullable(), usdValue: DecimalString.nullable() })),
  }),
  positions: z.array(
    z.strictObject({
      symbol: z.string().min(1),
      side: z.enum(["buy", "sell"]),
      size: PositiveDecimal,
      entryPrice: DecimalString.nullable(),
      mark: DecimalString.nullable(),
      unrealizedPnl: DecimalString.nullable(),
    }),
  ),
});
export type AccountSnapshot = z.infer<typeof AccountSnapshot>;

/**
 * ADR-180 (HC-TR-363): the recent orders and fills of a read-only key's account, as the exchange reports them. An
 * order's `status`, `type`, `cancelType` and `rejectReason` are the exchange's own words, kept as they came.
 * `gaps` names every part that could not be read: what is listed is then not the whole, and the screen says so.
 */
export const AccountActivity = z.strictObject({
  accountId: Id,
  brokerId: Id,
  venue: Venue,
  readAt: IsoDateTime,
  orders: z.array(
    z.strictObject({
      orderId: z.string().min(1),
      clientOrderId: z.string().nullable(),
      symbol: z.string().min(1),
      side: z.enum(["buy", "sell"]),
      type: z.string().nullable(),
      price: DecimalString.nullable(),
      qty: DecimalString,
      status: z.string().min(1),
      filledQty: DecimalString.nullable(),
      avgFillPrice: DecimalString.nullable(),
      fee: DecimalString.nullable(),
      taxFee: DecimalString.nullable(),
      reduceOnly: z.boolean().nullable(),
      cancelType: z.string().nullable(),
      rejectReason: z.string().nullable(),
      createdAt: IsoDateTime.nullable(),
      updatedAt: IsoDateTime.nullable(),
    }),
  ),
  fills: z.array(
    z.strictObject({
      fillId: z.string().min(1),
      orderId: z.string().nullable(),
      clientOrderId: z.string().nullable(),
      symbol: z.string().min(1),
      side: z.enum(["buy", "sell"]),
      price: DecimalString,
      qty: DecimalString,
      fee: DecimalString.nullable(),
      feeCurrency: z.string().nullable(),
      feeRate: DecimalString.nullable(),
      maker: z.boolean().nullable(),
      type: z.string().nullable(),
      /** Further charges exactly as the exchange sent them; their form was never seen, so they are not interpreted. */
      extraFees: z.string().nullable(),
      at: IsoDateTime.nullable(),
    }),
  ),
  gaps: z.array(z.strictObject({ what: z.string().min(1), reason: z.string().min(1) })),
});
export type AccountActivity = z.infer<typeof AccountActivity>;

/**
 * ADR-180: the exchange's own answers to every read of a read-only key's account, by name, with the fields named like
 * an id and the page cursors replaced by placeholders; `note` says what was replaced and what was not. For the
 * account's owner to look at, and to pass on if the owner chooses.
 */
export const AccountExport = z.strictObject({ exportedAt: IsoDateTime, venue: Venue, note: z.string(), answers: z.record(z.string(), z.unknown()) });
export type AccountExport = z.infer<typeof AccountExport>;

/** HC-SH-138 (ADR-092): where live orders go. "production" only when the trading host is a real exchange host; a testnet, a local mock or a proxy is "testnet". The host is shown, never a key. */
export const TradingEnv = z.strictObject({
  env: z.enum(["testnet", "production"]),
  host: z.string().min(1),
});
export type TradingEnv = z.infer<typeof TradingEnv>;
