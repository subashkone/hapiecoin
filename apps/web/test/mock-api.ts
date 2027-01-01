// In-memory stand-in for apps/api used by unit tests (via app.request) and Playwright (via @hono/node-server).
// Implements the Better Auth routes the web client calls and the /v1 contract from the brief. State is
// deliberately simple: one OTP (123456), sessions in a Map, settings/brokers/credentials per user.
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { AccountActivity, AccountSnapshot, ReadOnlyAccount, Venue, Underlying, PublicPageSettings, AdminCommissionRow, Alert, AvailableCoupon, Banner, BannerFrequency, BillingInterval, Campaign, CampaignRecipient, Coupon, CouponReason, EmailSegment, Payment, Broker, BrokerCredentialPublic, CommissionStatus, LimitKey, MenuItem, Plan, PlanLimits, ReferralRow, Strategy, StrategyLeg, StrategyLegInput, StrategyOrder, User, UserSettings } from "@hapiecoin/schema";
import { mockAnalyticsSnapshots } from "./mock-analytics";
import { AUTOPILOT_PLAYBOOKS, type SweepAxisSpec } from "@hapiecoin/pricing";
import { MANDATE_CONFIRM_MESSAGE, MANDATE_ENTRY_INCOMPLETE, MANDATE_EXIT_INCOMPLETE, MANDATE_REFUSALS, type Mandate, MandateSign } from "@hapiecoin/schema";
import { AUTOPILOT_KEEP_MESSAGE, AUTOPILOT_PAPER_ONLY_MESSAGE, type AutopilotResults, AutopilotSettings, type AutopilotView, ProposalMarkBody, parseSweepValues, SAVED_REFUSALS, type SavedApproval, type SavedApprovalView, SavedApprove, type SavedBacktestRun, SavedBacktestStart, type SavedBacktestTrade, type SavedStrategy, SavedStrategyCreate, SavedStrategyPatch, savedApprovalChecks, savedEntryText, savedLossLimit } from "@hapiecoin/schema";
import { type MockBacktestParams, mockBacktest, mockSweep } from "./mock-backtest";
import { mockReplayChain, mockReplayExpiries, mockReplaySteps } from "./mock-replay";
import { mockPlaybookRecords } from "./mock-playbooks";
import { type MockProposalMark, mockProposals } from "./mock-proposals";
import { expiriesOf } from "./fixtures/chain";
import { mockIvHistory, mockMarkHistory } from "./mock-market";
import { type MockOrderBook, newOrderBook, orderableFor, registerMockPreviewOrders } from "./mock-preview-orders";
import { DEFAULT_PUBLIC_PAGE, Handle, publicTraderFrom, AlertCreate, AlertPatch, AlertTrigger, INTERVAL_MONTHS, LIMIT_KEYS, LIMIT_LABELS, MAX_ALERTS, bannerSchedule, base64Bytes, breakdownFor, commissionFor, invoiceNumber, toPaise, maskApiKey, monthKey, renderTemplate, realizedPnl, toDecimal, type CloseReason, RulesBody, ruleLevel, nearestSettlement, settleInstantMs, MAX_ACCOUNTS_PER_BROKER, type FillLike, verifiedFromFills, sumSince, dayBack } from "@hapiecoin/schema";

export const SESSION_COOKIE = "better-auth.session_token";
export const TEST_OTP = "123456";
/** The authenticator code the mock accepts (ADR-078); the real plugin verifies a time-based one. */
export const TEST_TOTP = "654321";
const TWO_FACTOR_COOKIE = "better-auth.two_factor";
const TWO_FACTOR_REQUIRED = { code: "TWO_FACTOR_REQUIRED", message: "This account uses an authenticator app: sign in with your password and the code" };
const newBackupCodes = () => Array.from({ length: 10 }, (_, i) => `${(1000 + i * 7919).toString(36)}-${(90000 + i * 104729).toString(36)}`.toUpperCase());
/** The typed confirmation the routes require on a live entry (ADR-078). */
const isLiveWord = (w: string | undefined): boolean => (w ?? "").trim().toUpperCase() === "LIVE";
export const WHITELIST_IP = "172.236.179.136";
/**
 * When a seed that is meant to be live (the BASIC20 coupon, the Welcome Offer banner) ends: the last minute of next
 * year, by the clock. Written as 31 Dec 2026 both went out of date on 1 January 2027 and took two browser tests with them.
 */
const LIVE_UNTIL = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 11, 31, 23, 59)).toISOString();
/** ADR-179: the venues whose accounts are only read (the port's `readOnlyAccount`), all of them previews today. */
const READ_ONLY_VENUES: readonly Venue[] = ["coinswitch"];

interface Account {
  user: User;
  password: string;
  emailVerified: boolean;
  settings: UserSettings;
  /** ADR-102: this account's marks on today's playbook proposals, by proposal id. */
  proposalMarks: Map<string, MockProposalMark>;
  /** ADR-108: the account's Autopilot switch, playbooks and log. */
  autopilot: AutopilotView;
  /** ADR-111: what the mock answers for the results; a test sets it. */
  autopilotResults: AutopilotResults;
  brokers: Broker[];
  /** Connected keys (accounts, ADR-068): several per broker, told apart by their label. */
  credentials: BrokerCredentialPublic[];
  /** ADR-179: keys that only read an account (CoinSwitch); never among `credentials`. */
  readOnlyKeys: ReadOnlyAccount[];
  /** ADR-179: what the mock answers for a read-only key's account; a test sets it. */
  accountSnapshot: Pick<AccountSnapshot, "balances" | "positions">;
  /** ADR-179 test knob: the account read fails with this status and sentence (409 a refused key, 503 an exchange that did not answer). */
  accountReadFails?: { status: 409 | 503; message: string };
  /** ADR-179: how often each read-only key's account was asked for. */
  accountReads: number;
  /** ADR-180: what the mock answers for a read-only key's recent orders and fills; a test sets it. */
  accountActivity: Pick<AccountActivity, "orders" | "fills" | "gaps">;
  /** ADR-180: how often the orders and fills, and the export, were asked for. */
  activityReads: number;
  exportReads: number;
  /** ADR-181, ADR-182: this account's agreements, single orders and the stand-in exchange behind them; a test turns its knobs. */
  orderBook: MockOrderBook;
  /** Fills "read from the exchange" per key (ADR-073); every product is a 0.001 BTC contract here. */
  fills: (FillLike & { id: string; accountId: string })[];
  /** Refresh presses (tests assert the read happened). */
  verifiedReads: number;
  /** The public trader page (ADR-075): handle, on/off, what it shows. */
  publicPage: PublicPageSettings;
  /** Test knob: the exchange does not answer the fills read (the block shows the error, the toast names it). */
  verifiedDown?: boolean;
  /** Test knob (HC-TR-160): contracts the exchange no longer holds although live legs still track them. */
  venueGone?: Set<string>;
  /** Test knob (HC-TR-160): the exchange does not answer the positions read (503). */
  venueDown?: boolean;
  plan: PlanRecord;
  strategies: Strategy[];
  tradingDisabled: boolean;
  /** Two-factor sign-in (ADR-078): pending between enable and the first code; enabled after it. */
  twoFactor?: { enabled: boolean; pending: boolean; backupCodes: string[] };
  /** ADR-084 test knob: the server's live day P&L; undefined = no fresh mark (unknown), so the browser's fold decides. */
  dayPnlUsd?: number;
  /** Passkeys (ADR-089): the credential id the browser reported at registration is what a sign-in is matched on. */
  passkeys?: { id: string; name: string; credentialID: string; createdAt: string; deviceType: string; backedUp: boolean }[];
  /** Test knob (ADR-089): the session is older than the plugin's fresh age (a day), so adding a passkey is refused like the API does. */
  staleSession?: boolean;
  referredBy?: string;
  /** Billing (ADR-030): the catalogue subscription behind the banner, admin toggles and overrides. */
  subscription: MockSubscription | null;
  /** Set by /__test/seed when a banner state was given: the banner follows that seed, not the catalogue (visual tests). */
  seededBanner: boolean;
  active: boolean;
  limitOverrides: PlanLimits;
  commissionPct: string;
  /** Last session created (HC-AD-109); null for an invited user who never signed in. */
  lastLoginAt: string | null;
  /** Every subscription ever held, for the admin drawer's history (ADR-032). */
  pastSubscriptions: MockSubscription[];
  /** Audit lines targeting this user, newest first (drawer History tab). */
  history: { id: number; action: string; target: string; actorId: string | null; actorEmail: string | null; at: string; after: unknown }[];
  /** Alerts (ADR-052), newest first. */
  alerts: Alert[];
  /** Telegram link (ADR-057): the chat once /start was pressed, the pending code before. */
  telegram: { chatId: string | null; code: string | null; linkedAt: string | null; pendingReads: number };
}
interface MockSubscription {
  id: string;
  planId: string;
  interval: BillingInterval;
  startsAt: string;
  expiresAt: string | null;
  priceInr: string;
  paidInr: string;
}
/** Referral commission (ADR-031): one per referred subscription, settled by an admin. */
interface MockCommission {
  id: string;
  referrerId: string;
  referredUserId: string;
  subscriptionId: string;
  planName: string;
  interval: BillingInterval | null;
  amountInr: string;
  commissionInr: string;
  commissionPct: string;
  status: CommissionStatus;
  paidAt: string | null;
  note: string | null;
  proofUrl: string | null;
  createdAt: string;
  updatedAt: string;
}
interface MockBanner {
  id: string;
  title: string;
  description: string;
  linkUrl: string | null;
  frequency: BannerFrequency;
  startsAt: string | null;
  endsAt: string | null;
  active: boolean;
  image: string;
  imageType: string;
  imageBytes: number;
  createdAt: string;
  updatedAt: string;
}
interface PlanRecord {
  state: "free" | "active" | "expiring_soon" | "expired";
  planName?: string;
  expiresAt?: string;
  daysLeft?: number;
}

export interface MockState {
  /** ADR-081: browser error reports the page posted (the real API relays them to the tracker). */
  clientErrors: { message: string; name?: string; stack?: string; path?: string; kind?: string }[];
  /** ADR-077 test knob: recorded end-of-day days for the backtest; 0 answers 503 like the API before its first day. */
  backtestDays: number;
  /** ADR-079 test knob: recorded days for the replay; 0 answers 503 like the API before its first day. */
  replayDays: number;
  plans: Plan[];
  menuItems: MenuItem[];
  accounts: Map<string, Account>;
  commissions: MockCommission[];
  /** Banners (ADR-033) with the image kept as the data URL the admin uploaded. */
  banners: MockBanner[];
  /** Saved Autopilot strategies (ADR-142), as the admin routes answer them. */
  savedStrategies: SavedStrategy[];
  /** Runs of the backtest in the app (ADR-144), oldest first, each with the settings it tested. A running one is done after `savedBacktestReads` reads. */
  savedBacktests: { run: SavedBacktestRun; tested: string; reads: number; asked?: boolean }[];
  savedBacktestReads: number;
  /** Whether this server has the exchange's price history: without it a backtest cannot start (503). */
  savedBacktestSource: boolean;
  /** Approval for live (ADR-145): the paper record a test gives a strategy (an empty one otherwise), and the users who hold the approver permission. */
  savedPaper: Record<string, Pick<SavedApprovalView, "record" | "trades" | "skips">>;
  savedApprovers: string[];
  /** ADR-147: every trader's mandates for live Autopilot, each with its owner. */
  mandates: (Mandate & { userId: string })[];
  /** ADR-148: the server's switch for live Autopilot, as the view reports it. */
  autopilotLive: boolean;
  /** Test knob: the mandates read does not answer. */
  mandatesDown: boolean;
  /** Coupons and payments (ADR-034); checkout answers in "mock" mode, confirm accepts the signature "mock-sig". */
  coupons: Coupon[];
  payments: (Payment & { userId: string; couponId: string | null })[];
  /** Test switch: "razorpay" makes /v1/checkout answer like the real API so the checkout.js path can be exercised with a stubbed window.Razorpay. */
  checkoutMode: "mock" | "razorpay";
  /** Promotional email campaigns (ADR-035) with their delivery rows; every 7th recipient of a send "bounces". */
  campaigns: (Campaign & { rows: CampaignRecipient[] })[];
  /** Invitations "sent" by POST /v1/admin/users/invite (the API mails them). */
  invites: { email: string; name: string; invitedBy: string; link: string }[];
  /** Days of IV history the market routes serve (ADR-056); 0 answers 503 like an API that has not snapshotted yet. */
  ivHistoryDays: number;
  /** Telegram (ADR-057): whether the bot is "configured", and whether a pending code links itself on the next status read (as if Start was pressed). */
  telegramConfigured: boolean;
  telegramAutoLink: boolean;
  sessions: Map<string, string>; // token → email
  /** HC-SH-138: where the mock says live orders go; testnet by default, as the dev API is configured. */
  tradingEnv: "testnet" | "production";
  /** ADR-179 test knob: the venues this mock server reads accounts on (the API's ACCOUNT_READ_VENUES); none by default, as on every real server today. */
  accountReadVenues: Venue[];
  /** ADR-181 test knob: the venues this mock server sends single orders to (the API's PREVIEW_ORDER_VENUES); none by default, as on every real server today. */
  previewOrderVenues: Venue[];
  /** ADR-182 test knob: how long after an order was sent the mock refuses to send it again or to settle it (the API's PREVIEW_ORDER_GRACE_MS). */
  previewOrderWaitMs: number;
  /** OTPs issued: `${email}:${type}` → code (always TEST_OTP, but recorded for assertions). */
  otps: Map<string, string>;
}

const GLOBAL_BROKER: Broker = {
  id: "brk_delta",
  venue: "delta_india",
  name: "Delta Exchange India",
  feePct: "0.05",
  gstPct: "18",
  feeCapPct: "10",
  scope: "GLOBAL",
};

function defaultSettings(): UserSettings {
  return {
    currency: "USD",
    conversionRate: "83.5",
    pnlBasis: "mark",
    lotSizes: { BTC: "0.001", ETH: "0.01", XAUT: "0.001" },
    theme: "dark",
    density: "comfortable",
    mindful: { enabled: true, thresholdUsd: "0", pauseSeconds: 30 },
    proposalsTelegram: false,
  };
}

let counter = 0;
function id(prefix: string): string {
  counter += 1;
  return `${prefix}_${counter.toString(36)}${Date.now().toString(36)}`;
}


function seedMenuItems(): MenuItem[] {
  const at = "2026-09-01T00:00:00.000Z";
  return [
    { id: "mnu_market_analytics", displayName: "Market Analytics", category: "Analytics", priceInr: "299", active: true, linkedPlans: 0, createdAt: at, updatedAt: at },
    { id: "mnu_reports_export", displayName: "Reports Export", category: "Data", priceInr: "199", active: true, linkedPlans: 0, createdAt: at, updatedAt: at },
    { id: "mnu_alerts", displayName: "Price & P&L Alerts", category: "Trading", priceInr: "149", active: true, linkedPlans: 0, createdAt: at, updatedAt: at },
  ];
}
function seedPlans(): Plan[] {
  const at = "2026-09-01T00:00:00.000Z";
  const tier = (monthly: number, quarterly: number, yearly: number, discount: number, limits: PlanLimits): Plan["intervals"] => {
    const one = (price: number) => ({ priceInr: String(price), discountPriceInr: discount > 0 && price > 0 ? String(Math.round(price * (1 - discount / 100))) : null, limits });
    return { monthly: one(monthly), quarterly: one(quarterly), yearly: one(yearly) };
  };
  return [
    { id: "pln_free", name: "Free", description: "Explore the chain, build strategies and paper trade a little.", features: ["Live options chain", "Strategy builder and 28 templates", "3 paper trades a month"], intervals: tier(0, 0, 0, 0, { paper_trading: 3, templates: 5 }), menuItemIds: [], active: true, sortOrder: 0, createdAt: at, updatedAt: at },
    { id: "pln_basic", name: "Basic", description: "For traders who paper trade every day.", features: ["Everything in Free", "25 paper trades a month", "Unlimited saved strategies", "Price alerts"], intervals: tier(499, 1299, 4499, 10, { paper_trading: 25, templates: 0, alerts: 10 }), menuItemIds: ["mnu_alerts"], active: true, sortOrder: 10, createdAt: at, updatedAt: at },
    { id: "pln_pro", name: "Pro", description: "Live trading on Delta Exchange India with analytics.", features: ["Everything in Basic", "Unlimited paper trades", "50 live trades a month", "Market analytics"], intervals: tier(999, 2699, 8999, 15, { paper_trading: 0, live_trading: 50, templates: 0, alerts: 50 }), menuItemIds: ["mnu_alerts", "mnu_market_analytics"], active: true, sortOrder: 20, createdAt: at, updatedAt: at },
    { id: "pln_elite", name: "Elite", description: "No limits, every module, priority support.", features: ["Everything in Pro", "Unlimited live trades", "Reports export", "Priority support"], intervals: tier(1999, 5399, 17999, 20, { paper_trading: 0, live_trading: 0, templates: 0, alerts: 0 }), menuItemIds: ["mnu_alerts", "mnu_market_analytics", "mnu_reports_export"], active: true, sortOrder: 30, createdAt: at, updatedAt: at },
  ];
}

export function createAccount(
  state: MockState,
  input: { email: string; password?: string; name?: string; mobile?: string; role?: "user" | "admin"; verified?: boolean; createdAt?: string },
): Account {
  const email = input.email.toLowerCase();
  const user: User = {
    id: id("usr"),
    email,
    name: input.name ?? "Asha Trader",
    role: input.role ?? "user",
    avatar: "rocket",
    referralCode: state.accounts.size === 0 ? "ASHA2026" : `ASHA${(state.accounts.size + 2026).toString(36).toUpperCase()}`,
    createdAt: input.createdAt ?? new Date("2026-09-01T10:00:00Z").toISOString(),
    ...(input.mobile ? { mobile: input.mobile } : {}),
  };
  const acc: Account = {
    user,
    password: input.password ?? "Passw0rd!",
    emailVerified: input.verified ?? true,
    settings: defaultSettings(),
    proposalMarks: new Map(),
    autopilot: { settings: { enabled: false, strategies: [] }, runs: [] },
    autopilotResults: { since: null, total: { open: 0, closed: 0, wins: 0, grossUsd: "0.00", feesUsd: "0.00", netUsd: "0.00" }, rows: [], byDte: [], trades: [] },
    brokers: [GLOBAL_BROKER],
    credentials: [],
    readOnlyKeys: [],
    accountSnapshot: { balances: { equityUsd: null, availableUsd: null, coins: [] }, positions: [] },
    accountReads: 0,
    accountActivity: { orders: [], fills: [], gaps: [] },
    activityReads: 0,
    exportReads: 0,
    orderBook: newOrderBook(),
    fills: [],
    verifiedReads: 0,
    publicPage: { ...DEFAULT_PUBLIC_PAGE },
    plan: { state: "free" },
    strategies: [],
    tradingDisabled: false,
    // like the API test harness: accounts start on Elite (no limits) so trading tests stay about trading; billing tests clear it
    subscription: { id: id("sub"), planId: "pln_elite", interval: "yearly", startsAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(), priceInr: "17999", paidInr: "0" },
    seededBanner: false,
    active: true,
    limitOverrides: {},
    commissionPct: "0",
    lastLoginAt: null,
    pastSubscriptions: [],
    history: [],
    alerts: [],
    telegram: { chatId: null, code: null, linkedAt: null, pendingReads: 0 },
  };
  state.accounts.set(email, acc);
  return acc;
}

export function createSession(state: MockState, email: string): string {
  const token = id("ses");
  state.sessions.set(token, email.toLowerCase());
  const acc = state.accounts.get(email.toLowerCase());
  if (acc) acc.lastLoginAt = new Date().toISOString();
  return token;
}

export function createMockApi(state: MockState = { plans: seedPlans(),
    menuItems: seedMenuItems(),
    accounts: new Map(), commissions: [], banners: [], savedStrategies: [], savedBacktests: [], savedBacktestReads: 1, savedBacktestSource: true, savedPaper: {}, savedApprovers: [], mandates: [], autopilotLive: false, mandatesDown: false, coupons: [], payments: [], checkoutMode: "mock", clientErrors: [], backtestDays: 12, replayDays: 12, tradingEnv: "testnet", accountReadVenues: [], previewOrderVenues: [], previewOrderWaitMs: 60_000, ivHistoryDays: 365, telegramConfigured: true, telegramAutoLink: true, campaigns: [], invites: [], sessions: new Map(), otps: new Map() }) {
  const app = new Hono();

  const err = (c: Context, status: 400 | 401 | 402 | 403 | 404 | 409 | 429 | 503, code: string, message: string, details?: Record<string, unknown>) =>
    c.json({ code, message, ...(details ? { details } : {}) }, status);

  const current = (c: Context): Account | null => {
    const token = getCookie(c, SESSION_COOKIE);
    if (!token) return null;
    const email = state.sessions.get(token);
    return email ? (state.accounts.get(email) ?? null) : null;
  };

  const setSession = (c: Context, email: string) => {
    const token = createSession(state, email);
    setCookie(c, SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "Lax" });
    return token;
  };

  const sessionBody = (acc: Account, token: string) => ({
    session: { id: token, userId: acc.user.id, token, expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString() },
    user: { id: acc.user.id, email: acc.user.email, name: acc.user.name, emailVerified: acc.emailVerified, image: null },
  });

  /* ---------------- Better Auth ---------------- */
  // apps/api mounts Better Auth at /v1/auth; the browser calls /api/auth on the web origin and Next rewrites it.
  // Serve both prefixes so unit tests (hitting this mock directly) and e2e (through the rewrite) agree.
  app.all("/v1/auth/*", (c) => {
    const url = new URL(c.req.url);
    url.pathname = url.pathname.replace(/^\/v1\/auth\//, "/api/auth/");
    return app.fetch(new Request(url, c.req.raw));
  });
  app.get("/api/auth/get-session", (c) => {
    const acc = current(c);
    if (!acc) return c.json(null);
    return c.json(sessionBody(acc, getCookie(c, SESSION_COOKIE) ?? ""));
  });

  app.post("/api/auth/sign-up/email", async (c) => {
    const body = await c.req.json<{ email?: string; password?: string; name?: string; mobile?: string; ref?: string }>();
    if (!body.email || !body.password || !body.name) return err(c, 400, "INVALID_BODY", "email, password and name are required");
    if (state.accounts.has(body.email.toLowerCase())) return err(c, 409, "USER_ALREADY_EXISTS", "User already exists");
    const acc = createAccount(state, { ...body, email: body.email, password: body.password, name: body.name, verified: false });
    if (body.ref) acc.referredBy = body.ref.toUpperCase();
    // apps/api: emailOTP({ sendVerificationOnSignUp: true }) — the OTP goes out with the sign-up itself.
    state.otps.set(`${acc.user.email}:email-verification`, TEST_OTP);
    return c.json({ token: null, user: sessionBody(acc, "").user });
  });

  app.post("/api/auth/sign-in/email", async (c) => {
    const body = await c.req.json<{ email?: string; password?: string }>();
    const acc = body.email ? state.accounts.get(body.email.toLowerCase()) : undefined;
    if (!acc || acc.password !== body.password) return err(c, 401, "INVALID_EMAIL_OR_PASSWORD", "Invalid email or password");
    if (!acc.emailVerified) return err(c, 403, "EMAIL_NOT_VERIFIED", "Email not verified");
    if (acc.twoFactor?.enabled) {
      // ADR-078: no session until the code; the pending sign-in lives in the two-factor cookie
      setCookie(c, TWO_FACTOR_COOKIE, acc.user.email, { path: "/", httpOnly: true, sameSite: "Lax" });
      return c.json({ twoFactorRedirect: true });
    }
    const token = setSession(c, acc.user.email);
    return c.json({ redirect: false, token, user: sessionBody(acc, token).user });
  });

  /* ---------------- two-factor (ADR-078) ---------------- */
  const totpUri = (email: string) => `otpauth://totp/HapieCoin:${encodeURIComponent(email)}?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=HapieCoin&digits=6&period=30`;
  app.post("/api/auth/two-factor/enable", async (c) => {
    const acc = current(c);
    if (!acc) return err(c, 401, "UNAUTHORIZED", "Sign in first");
    const body = await c.req.json<{ password?: string }>();
    if (body.password !== acc.password) return err(c, 400, "INVALID_PASSWORD", "Invalid password");
    if (acc.twoFactor?.enabled) return err(c, 400, "TOTP_ALREADY_ENABLED", "TOTP already enabled"); // the plugin refuses too
    acc.twoFactor = { enabled: false, pending: true, backupCodes: newBackupCodes() };
    return c.json({ method: "totp", totpURI: totpUri(acc.user.email), backupCodes: acc.twoFactor.backupCodes });
  });
  app.post("/api/auth/two-factor/verify-totp", async (c) => {
    const body = await c.req.json<{ code?: string; trustDevice?: boolean }>();
    if (body.trustDevice === true) return err(c, 400, "TRUST_DEVICE_REFUSED", "HapieCoin asks for the code on every sign-in"); // ADR-078
    const signedIn = current(c);
    if (signedIn) {
      if (!signedIn.twoFactor) return err(c, 400, "TOTP_NOT_ENABLED", "TOTP not enabled");
      if (body.code !== TEST_TOTP) return err(c, 401, "INVALID_CODE", "Invalid code");
      signedIn.twoFactor = { ...signedIn.twoFactor, enabled: true, pending: false };
      return c.json({ status: true });
    }
    const pendingEmail = getCookie(c, TWO_FACTOR_COOKIE);
    const acc = pendingEmail ? state.accounts.get(pendingEmail) : undefined;
    if (!acc?.twoFactor?.enabled) return err(c, 401, "INVALID_TWO_FACTOR_COOKIE", "Invalid two factor cookie");
    if (body.code !== TEST_TOTP) return err(c, 401, "INVALID_CODE", "Invalid code");
    deleteCookie(c, TWO_FACTOR_COOKIE, { path: "/" });
    const token = setSession(c, acc.user.email);
    return c.json({ token, user: sessionBody(acc, token).user });
  });
  app.post("/api/auth/two-factor/verify-backup-code", async (c) => {
    const body = await c.req.json<{ code?: string; trustDevice?: boolean }>();
    if (body.trustDevice === true) return err(c, 400, "TRUST_DEVICE_REFUSED", "HapieCoin asks for the code on every sign-in"); // ADR-078
    const pendingEmail = getCookie(c, TWO_FACTOR_COOKIE);
    const signedIn = current(c);
    const acc = pendingEmail ? state.accounts.get(pendingEmail) : signedIn;
    if (!acc?.twoFactor?.enabled) return err(c, 401, "INVALID_TWO_FACTOR_COOKIE", "Invalid two factor cookie");
    const i = acc.twoFactor.backupCodes.indexOf(body.code ?? "");
    if (i < 0) return err(c, 401, "INVALID_BACKUP_CODE", "Invalid backup code");
    acc.twoFactor.backupCodes.splice(i, 1); // each code works once
    if (!pendingEmail && signedIn) return c.json({ status: true }); // signed in already: the real endpoint keeps that session
    deleteCookie(c, TWO_FACTOR_COOKIE, { path: "/" });
    const token = setSession(c, acc.user.email);
    return c.json({ token, user: sessionBody(acc, token).user });
  });
  app.post("/api/auth/two-factor/disable", async (c) => {
    const acc = current(c);
    if (!acc) return err(c, 401, "UNAUTHORIZED", "Sign in first");
    const body = await c.req.json<{ password?: string }>();
    if (body.password !== acc.password) return err(c, 400, "INVALID_PASSWORD", "Invalid password");
    delete acc.twoFactor;
    return c.json({ status: true });
  });
  app.post("/api/auth/two-factor/generate-backup-codes", async (c) => {
    const acc = current(c);
    if (!acc?.twoFactor) return err(c, 400, "TWO_FACTOR_NOT_ENABLED", "Two factor isn't enabled");
    const body = await c.req.json<{ password?: string }>();
    if (body.password !== acc.password) return err(c, 400, "INVALID_PASSWORD", "Invalid password");
    acc.twoFactor.backupCodes = newBackupCodes();
    return c.json({ status: true, backupCodes: acc.twoFactor.backupCodes });
  });

  // Google sign-in the way production is wired (ADR-019): the client posts to sign-in/social and navigates
  // to `url`; the provider callback is served under /v1/auth on the web origin (Next rewrite), so the
  // session cookie is first-party. The "provider" here signs in a fixed Google account without leaving.
  /* ---- passkeys (ADR-089): the plugin's seven routes with its shapes; no attestation or signature is checked (the
     same fidelity as the fixed TOTP code): registration records the credential id the browser reported, a sign-in looks
     it up; a 2FA account is refused like the API's session hook does. rp.id is the e2e / jsdom host. */
  const PASSKEY_RP = { id: "localhost", name: "HapieCoin" };
  const challenge = () => Buffer.from(`${Date.now()}-${Math.random()}`).toString("base64url");
  app.get("/api/auth/passkey/generate-register-options", (c) => {
    const acc = current(c);
    if (!acc) return err(c, 401, "UNAUTHORIZED", "Sign in required");
    if (acc.staleSession) return err(c, 403, "SESSION_NOT_FRESH", "Session is not fresh"); // the plugin's freshSessionMiddleware (fresh age one day)
    const name = c.req.query("name");
    return c.json({
      challenge: challenge(),
      rp: PASSKEY_RP,
      user: { id: Buffer.from(acc.user.id).toString("base64url"), name: acc.user.email, displayName: name ?? acc.user.name },
      pubKeyCredParams: [{ alg: -7, type: "public-key" }, { alg: -257, type: "public-key" }],
      timeout: 60_000,
      attestation: "none",
      excludeCredentials: (acc.passkeys ?? []).map((p) => ({ id: p.credentialID, type: "public-key" })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });
  });
  app.post("/api/auth/passkey/verify-registration", async (c) => {
    const acc = current(c);
    if (!acc) return err(c, 401, "UNAUTHORIZED", "Sign in required");
    const body = await c.req.json<{ response?: { id?: string }; name?: string }>();
    if (!body.response?.id) return err(c, 400, "INVALID_BODY", "response is required");
    const row = { id: id("pk"), name: body.name?.trim() || "Passkey", credentialID: body.response.id, createdAt: nowIso(), deviceType: "singleDevice", backedUp: false };
    acc.passkeys = [...(acc.passkeys ?? []), row];
    return c.json({ ...row, userId: acc.user.id, transports: "internal", aaguid: "00000000-0000-0000-0000-000000000000" });
  });
  app.get("/api/auth/passkey/generate-authenticate-options", (c) => c.json({ challenge: challenge(), rpId: PASSKEY_RP.id, timeout: 60_000, userVerification: "preferred", allowCredentials: [] }));
  app.post("/api/auth/passkey/verify-authentication", async (c) => {
    const body = await c.req.json<{ response?: { id?: string } }>();
    const credentialID = body.response?.id;
    const acc = credentialID ? [...state.accounts.values()].find((a) => (a.passkeys ?? []).some((p) => p.credentialID === credentialID)) : undefined;
    if (!acc) return err(c, 401, "PASSKEY_NOT_FOUND", "Passkey not found");
    if (acc.twoFactor?.enabled) return err(c, 403, "TWO_FACTOR_REQUIRED", "This account uses an authenticator app: sign in with your password and the code"); // ADR-078
    const token = setSession(c, acc.user.email);
    return c.json(sessionBody(acc, token));
  });
  app.get("/api/auth/passkey/list-user-passkeys", (c) => {
    const acc = current(c);
    if (!acc) return err(c, 401, "UNAUTHORIZED", "Sign in required");
    return c.json((acc.passkeys ?? []).map((p) => ({ ...p, userId: acc.user.id })));
  });
  app.post("/api/auth/passkey/delete-passkey", async (c) => {
    const acc = current(c);
    if (!acc) return err(c, 401, "UNAUTHORIZED", "Sign in required");
    const body = await c.req.json<{ id?: string }>();
    if (!(acc.passkeys ?? []).some((p) => p.id === body.id)) return err(c, 404, "PASSKEY_NOT_FOUND", "Passkey not found");
    acc.passkeys = (acc.passkeys ?? []).filter((p) => p.id !== body.id);
    return c.json({ status: true });
  });
  app.post("/api/auth/passkey/update-passkey", async (c) => {
    const acc = current(c);
    if (!acc) return err(c, 401, "UNAUTHORIZED", "Sign in required");
    const body = await c.req.json<{ id?: string; name?: string }>();
    const row = (acc.passkeys ?? []).find((p) => p.id === body.id);
    if (!row) return err(c, 404, "PASSKEY_NOT_FOUND", "Passkey not found");
    if (!body.name?.trim()) return err(c, 400, "INVALID_BODY", "name is required");
    row.name = body.name.trim();
    return c.json({ passkey: { ...row, userId: acc.user.id } });
  });

  app.post("/api/auth/sign-in/social", async (c) => {
    const body = await c.req.json<{ provider?: string; callbackURL?: string }>();
    if (body.provider !== "google") return err(c, 400, "PROVIDER_NOT_FOUND", "Provider not found");
    const callbackURL = body.callbackURL && body.callbackURL.startsWith("/") ? body.callbackURL : "/desk";
    return c.json({ url: `/v1/auth/callback/google?state=e2e&callbackURL=${encodeURIComponent(callbackURL)}`, redirect: true });
  });
  app.get("/api/auth/callback/google", (c) => {
    const callbackURL = c.req.query("callbackURL") ?? "/desk";
    const email = "google.user@hapiecoin.test";
    if (!state.accounts.has(email)) createAccount(state, { email, name: "Google User", verified: true });
    setSession(c, email);
    return c.redirect(callbackURL.startsWith("/") ? callbackURL : "/desk", 302);
  });

  app.post("/api/auth/sign-out", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) state.sessions.delete(token);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ success: true });
  });

  app.post("/api/auth/email-otp/send-verification-otp", async (c) => {
    const body = await c.req.json<{ email?: string; type?: string }>();
    if (!body.email || !body.type) return err(c, 400, "INVALID_BODY", "email and type are required");
    if (body.type === "sign-in" && state.accounts.get(body.email.toLowerCase())?.twoFactor?.enabled) return err(c, 403, TWO_FACTOR_REQUIRED.code, TWO_FACTOR_REQUIRED.message); // ADR-078
    state.otps.set(`${body.email.toLowerCase()}:${body.type}`, TEST_OTP);
    return c.json({ success: true });
  });

  app.post("/api/auth/sign-in/email-otp", async (c) => {
    const body = await c.req.json<{ email?: string; otp?: string }>();
    const email = body.email?.toLowerCase() ?? "";
    if (state.accounts.get(email)?.twoFactor?.enabled) return err(c, 403, TWO_FACTOR_REQUIRED.code, TWO_FACTOR_REQUIRED.message); // ADR-078
    if (state.otps.get(`${email}:sign-in`) !== body.otp) return err(c, 400, "INVALID_OTP", "Invalid OTP");
    let acc = state.accounts.get(email);
    if (!acc) acc = createAccount(state, { email, name: email.split("@")[0] ?? "Trader" });
    acc.emailVerified = true;
    state.otps.delete(`${email}:sign-in`);
    const token = setSession(c, email);
    return c.json({ token, user: sessionBody(acc, token).user });
  });

  app.post("/api/auth/email-otp/verify-email", async (c) => {
    const body = await c.req.json<{ email?: string; otp?: string }>();
    const email = body.email?.toLowerCase() ?? "";
    const acc = state.accounts.get(email);
    if (!acc) return err(c, 404, "USER_NOT_FOUND", "User not found");
    if (state.otps.get(`${email}:email-verification`) !== body.otp) return err(c, 400, "INVALID_OTP", "Invalid OTP");
    acc.emailVerified = true;
    state.otps.delete(`${email}:email-verification`);
    // Mirrors emailOTP({ autoSignInAfterVerification: true }) expected of apps/api.
    const token = setSession(c, email);
    return c.json({ status: true, token, user: sessionBody(acc, token).user });
  });

  app.post("/api/auth/email-otp/reset-password", async (c) => {
    const body = await c.req.json<{ email?: string; otp?: string; password?: string }>();
    const email = body.email?.toLowerCase() ?? "";
    const acc = state.accounts.get(email);
    if (!acc) return err(c, 404, "USER_NOT_FOUND", "User not found");
    if (state.otps.get(`${email}:forget-password`) !== body.otp) return err(c, 400, "INVALID_OTP", "Invalid OTP");
    if (!body.password) return err(c, 400, "INVALID_BODY", "password is required");
    acc.password = body.password;
    state.otps.delete(`${email}:forget-password`);
    return c.json({ success: true });
  });

  /* ---------------- /v1 ---------------- */
  const v1 = new Hono();
  v1.use("*", async (c: Context, next) => {
    if (!current(c)) return err(c, 401, "UNAUTHORIZED", "Sign in required");
    await next();
  });
  v1.get("/me", (c) => {
    const acc = current(c)!;
    return c.json({ ...acc.user, twoFactorEnabled: acc.twoFactor?.enabled ?? false }); // ADR-078
  });
  // Telegram linking (ADR-057, mirrors apps/api/src/routes/telegram.ts); the auto-link stands in for the person pressing Start
  const telegramStatus = (acc: Account) => {
    const linked = acc.telegram.chatId !== null;
    return { configured: state.telegramConfigured, bot: state.telegramConfigured ? "HapieCoinMockBot" : null, linked, linkedAt: acc.telegram.linkedAt, pending: !linked && acc.telegram.code && state.telegramConfigured ? { code: acc.telegram.code, link: `https://t.me/HapieCoinMockBot?start=${acc.telegram.code}` } : null };
  };
  v1.get("/me/telegram", (c) => {
    const acc = current(c)!;
    // the first read after Connect still shows the pending link (the person has not pressed Start yet); the next one links
    if (acc.telegram.code && acc.telegram.chatId === null && state.telegramAutoLink) {
      if (acc.telegram.pendingReads >= 1) acc.telegram = { chatId: `chat_${acc.user.id}`, code: null, linkedAt: nowIso(), pendingReads: 0 };
      else acc.telegram.pendingReads += 1;
    }
    return c.json(telegramStatus(acc));
  });
  v1.post("/me/telegram/link", (c) => {
    const acc = current(c)!;
    if (!state.telegramConfigured) return err(c, 503, "UNAVAILABLE", "Telegram delivery is not configured on this server");
    acc.telegram = { chatId: null, code: `LINK${String(acc.user.id.length).padStart(4, "0")}`, linkedAt: null, pendingReads: 0 };
    return c.json(telegramStatus(acc));
  });
  v1.delete("/me/telegram", (c) => {
    const acc = current(c)!;
    acc.telegram = { chatId: null, code: null, linkedAt: null, pendingReads: 0 };
    return c.json(telegramStatus(acc));
  });
  v1.post("/me/telegram/test", (c) => {
    const acc = current(c)!;
    if (!state.telegramConfigured) return err(c, 503, "UNAVAILABLE", "Telegram delivery is not configured on this server");
    if (acc.telegram.chatId === null) return err(c, 409, "CONFLICT", "Connect Telegram first");
    return c.json({ ok: true });
  });
  v1.patch("/me", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ name?: string; mobile?: string; avatar?: User["avatar"] }>();
    if (body.name !== undefined) acc.user.name = body.name;
    if (body.mobile !== undefined) acc.user.mobile = body.mobile;
    if (body.avatar !== undefined) acc.user.avatar = body.avatar;
    return c.json(acc.user);
  });
  v1.get("/settings", (c) => c.json(current(c)!.settings));
  v1.put("/settings", async (c) => {
    const acc = current(c)!;
    const patch = await c.req.json<Partial<UserSettings>>();
    // ADR-086: the safety knobs ask for the authenticator code; the rest never does
    const knobs = (patch.mindful !== undefined && stableJson(patch.mindful) !== stableJson(acc.settings.mindful)) || (patch.lotSizes !== undefined && stableJson(patch.lotSizes) !== stableJson(acc.settings.lotSizes));
    if (knobs) {
      const refused = secondFactorRefusal(c);
      if (refused) return refused;
    }
    acc.settings = { ...acc.settings, ...patch };
    return c.json(acc.settings);
  });
  v1.get("/brokers", (c) => c.json({ items: current(c)!.brokers, nextCursor: null }));
  v1.post("/brokers", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<Omit<Broker, "id" | "scope">>();
    if (!body.name) return err(c, 400, "VALIDATION", "name is required");
    const broker: Broker = { id: id("brk"), scope: "USER", ...body };
    acc.brokers.push(broker);
    return c.json(broker, 201);
  });
  v1.patch("/brokers/:id", async (c) => {
    const acc = current(c)!;
    const b = acc.brokers.find((x) => x.id === c.req.param("id"));
    if (!b) return err(c, 404, "NOT_FOUND", "broker not found");
    Object.assign(b, await c.req.json<Partial<Broker>>());
    return c.json(b);
  });
  v1.delete("/brokers/:id", (c) => {
    const acc = current(c)!;
    const i = acc.brokers.findIndex((x) => x.id === c.req.param("id"));
    if (i < 0) return err(c, 404, "NOT_FOUND", "broker not found");
    if (acc.brokers[i]?.scope === "GLOBAL") return err(c, 403, "FORBIDDEN", "global brokers cannot be deleted");
    acc.brokers.splice(i, 1);
    return c.body(null, 204);
  });
  /** ADR-179, like the API: where this account may connect a read-only key: a venue this mock server reads, and an admin while it is a preview. */
  const linkableFor = (acc: Account): Venue[] => READ_ONLY_VENUES.filter((v) => state.accountReadVenues.includes(v) && acc.user.role === "admin");
  v1.get("/credentials", (c) => c.json({ items: current(c)!.credentials, trading: { env: state.tradingEnv, host: state.tradingEnv === "testnet" ? "cdn-ind.testnet.deltaex.org" : "api.india.delta.exchange" } }));
  // ADR-073: verified P&L from the fills held per key, the same arithmetic as the API
  const verifiedOf = (acc: Account) => {
    const nowMs = Date.now();
    const allDays = new Map<string, number>();
    let since: string | null = null;
    const accounts = acc.credentials.map((k) => {
      const mine = acc.fills.filter((f) => f.accountId === k.id);
      const t = verifiedFromFills(mine, () => "0.001");
      for (const d of t.byDay) allDays.set(d.day, (allDays.get(d.day) ?? 0) + Number(d.pnl));
      const oldest = mine.map((f) => f.filledAt).sort()[0] ?? null;
      if (oldest && (since === null || oldest < since)) since = oldest;
      return { accountId: k.id, label: k.label, fills: mine.length, lastReadAt: acc.verifiedReads ? nowIso() : null, lastFillAt: mine.map((f) => f.filledAt).sort().at(-1) ?? null, since: oldest, realizedUsd: toDecimal(t.realizedUsd, 2), commissionUsd: toDecimal(t.commissionUsd, 2), byDay: t.byDay, skipped: t.skipped, partialProducts: 0, backfilling: false, error: acc.verifiedDown ? "The exchange did not answer the fills read" : null };
    });
    const byDay = [...allDays.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, pnl]) => ({ day, pnl: toDecimal(pnl, 2) }));
    const all = accounts.reduce((sum, a) => sum + Number(a.realizedUsd), 0);
    const commission = accounts.reduce((sum, a) => sum + Number(a.commissionUsd), 0);
    const gross = all + commission;
    // like the API: gross to gross, over the live strategies closed since the oldest fill held
    const journal = acc.strategies.filter((s) => s.status === "archived" && s.tradingMode === "live" && (!since || (s.closedAt ?? "") >= since)).reduce((sum, s) => sum + Number(s.realizedPnl), 0);
    return { accounts, total: { all: toDecimal(all, 2), gross: toDecimal(gross, 2), d7: toDecimal(sumSince(byDay, dayBack(nowMs, 7)), 2), d30: toDecimal(sumSince(byDay, dayBack(nowMs, 30)), 2), commission: toDecimal(commission, 2) }, fills: acc.fills.length, lastReadAt: acc.verifiedReads ? nowIso() : null, since, journalRealizedUsd: toDecimal(journal, 2), difference: toDecimal(gross - journal, 2) };
  };
  v1.get("/verified/pnl", (c) => c.json(verifiedOf(current(c)!)));
  // ADR-075: the public page settings; a handle is unique across accounts, the page cannot be on without one
  // ADR-077: the backtest over synthetic end-of-day chains, the same engine as the API
  const backtestHandler = (c: Context) => {
    const q = c.req.query();
    const asset = q["asset"];
    if (asset !== "BTC" && asset !== "ETH" && asset !== "XAUT") return err(c, 400, "BAD_REQUEST", "asset must be BTC, ETH or XAUT");
    const lots = Number(q["lots"] ?? 10);
    const minDte = Number(q["minDte"] ?? 7);
    if (!Number.isInteger(lots) || lots < 1 || lots > 1000 || !Number.isInteger(minDte) || minDte < 1 || minDte > 365) return err(c, 400, "VALIDATION", "lots must be 1..1000 and minDte 1..365");
    if (q["from"] && q["to"] && q["from"] > q["to"]) return err(c, 400, "BAD_REQUEST", "from must not be after to");
    if (state.backtestDays === 0) return err(c, 503, "UNAVAILABLE", `no end-of-day chains recorded for ${asset} yet`);
    const venue = q["venue"] === "deribit" ? "deribit" : "delta_india";
    const fees = q["fees"] === "none" ? "none" : "venue";
    if (fees === "venue" && venue === "deribit") return err(c, 400, "BAD_REQUEST", "deribit publishes no fee rule here; run with fees=none");
    const num = (k: string) => (q[k] === undefined ? undefined : Number(q[k]));
    if ((q["smaDays"] === undefined) !== (q["smaSide"] === undefined)) return err(c, 400, "BAD_REQUEST", "smaDays and smaSide go together");
    if (num("ivRankMin") !== undefined && num("ivRankMax") !== undefined && num("ivRankMin")! > num("ivRankMax")!) return err(c, 400, "BAD_REQUEST", "ivRankMin must not exceed ivRankMax");
    const params: MockBacktestParams = {
      asset,
      template: q["template"] ?? "",
      lots,
      minDte,
      from: q["from"],
      to: q["to"],
      days: state.backtestDays,
      venue,
      fees,
      smaDays: num("smaDays"),
      smaSide: q["smaSide"] === "below" ? "below" : q["smaSide"] === "above" ? "above" : undefined,
      ivRankMin: num("ivRankMin"),
      ivRankMax: num("ivRankMax"),
      weekdays: q["weekdays"]?.split(",").map(Number),
      targetPct: num("targetPct"),
      stopPct: num("stopPct"),
      timeStopDte: num("timeStopDte"),
      folds: num("folds"),
    };
    if (params.folds !== undefined && (!Number.isInteger(params.folds) || params.folds < 2 || params.folds > 3)) return err(c, 400, "VALIDATION", "folds must be 2 or 3");
    // ADR-100: the sweep shares the query and adds the axes; the cap is the engine's
    if (c.req.path.endsWith("/sweep")) {
      const axisOf = (k: string): SweepAxisSpec["axis"] | undefined => {
        const v = q[k];
        return v === "smaDays" || v === "minDte" || v === "targetPct" || v === "stopPct" || v === "timeStopDte" ? v : undefined;
      };
      const axis1 = axisOf("axis1");
      if (!axis1 || !q["values1"]) return err(c, 400, "BAD_REQUEST", "axis1 and values1 are required");
      const values1 = parseSweepValues(axis1, q["values1"]);
      if (values1 === null) return err(c, 400, "BAD_REQUEST", `values1 must be increasing values ${axis1} accepts`);
      const axes: SweepAxisSpec[] = [{ axis: axis1, values: values1 }];
      const axis2 = axisOf("axis2");
      if ((axis2 === undefined) !== (q["values2"] === undefined)) return err(c, 400, "BAD_REQUEST", "axis2 and values2 go together");
      if (axis2 && q["values2"]) {
        const values2 = parseSweepValues(axis2, q["values2"]);
        if (values2 === null) return err(c, 400, "BAD_REQUEST", `values2 must be increasing values ${axis2} accepts`);
        axes.push({ axis: axis2, values: values2 });
      }
      try {
        const out = mockSweep({ ...params, axes });
        if (!out) return err(c, 400, "BAD_REQUEST", `Unknown template "${q["template"] ?? ""}"`);
        c.header("Cache-Control", "private, max-age=300");
        return c.json(out);
      } catch (e) {
        return err(c, 400, "BAD_REQUEST", e instanceof Error ? e.message : String(e));
      }
    }
    const out = mockBacktest(params);
    if (!out) return err(c, 400, "BAD_REQUEST", `Unknown template "${q["template"] ?? ""}"`);
    c.header("Cache-Control", "private, max-age=300");
    return c.json(out);
  };
  v1.get("/backtest", backtestHandler);
  v1.get("/backtest/sweep", backtestHandler);
  // ADR-101: every playbook's record over the synthetic chains through the real engine; 503 before any day is recorded
  v1.get("/playbooks", (c) => {
    if (state.backtestDays === 0) return err(c, 503, "UNAVAILABLE", "no playbook record exists for delta_india yet");
    const venue = c.req.query("venue") === "deribit" ? "deribit" : "delta_india";
    c.header("Cache-Control", "private, max-age=300");
    return c.json(mockPlaybookRecords(state.backtestDays, venue));
  });
  // ADR-102: today's proposals through the real detector over the synthetic chains, with this account's marks
  v1.get("/proposals", (c) => {
    const acc = current(c)!;
    const venue = c.req.query("venue") === "deribit" ? "deribit" : "delta_india";
    c.header("Cache-Control", "private, no-store");
    return c.json(state.backtestDays === 0 ? { venue, day: new Date().toISOString().slice(0, 10), items: [] } : mockProposals(state.backtestDays, venue, acc.proposalMarks));
  });
  // ADR-108: the trader's Autopilot settings and log; the mock keeps what is saved and never trades by itself
  // ADR-142 (HC-TR-279): the saved strategies a trader may use, and the ones they have traded
  const savedUsable = (acc: Account, x: SavedStrategy): boolean => x.stage === "paper" && (acc.user.role === "admin" || (x.audience === "users" ? x.userIds.includes(acc.user.id) : x.audience === "plans" && acc.subscription !== null && x.planIds.includes(acc.subscription.planId)));
  // ADR-147, ADR-149: what lets a strategy trade live at all, and so take a mandate
  const liveRefusal = (x: SavedStrategy | undefined): string | null => {
    if (!x || x.stage !== "paper" || x.approval === null) return MANDATE_REFUSALS.notApproved;
    const limit = savedLossLimit(x.definition);
    if (limit === "uncovered") return MANDATE_REFUSALS.notCapped;
    if (limit === "legStop") return MANDATE_REFUSALS.legStop;
    const e = x.definition.exits;
    if (e.ladder !== undefined || e.legBuyBackAt !== undefined || e.legBuyBackShare !== undefined) return MANDATE_REFUSALS.heldExit;
    return null;
  };
  const liveOpen = (acc: Account, x: SavedStrategy): boolean => savedUsable(acc, x) && liveRefusal(x) === null;
  const autopilotViewOf = (acc: Account): AutopilotView => {
    const traded = new Set(acc.strategies.map((x) => x.autopilotPlaybookId));
    const saved = state.savedStrategies.filter((x) => savedUsable(acc, x) || ((x.stage === "paper" || x.stage === "retired") && traded.has(x.id))).map((x) => ({ id: x.id, version: x.version, name: x.name, summary: x.summary, definition: x.definition, backtest: x.backtest, usable: savedUsable(acc, x) }));
    // ADR-149: a card says a mandate could be signed for it; the view says whether this server enters live trades (each only when true, as the server sends them)
    const cards = saved.map((card) => (liveOpen(acc, state.savedStrategies.find((x) => x.id === card.id)!) ? { ...card, liveOpen: true } : card));
    const plan = autopilotPlanOf(acc);
    return { ...acc.autopilot, ...(cards.length > 0 ? { saved: cards } : {}), ...(state.autopilotLive ? { liveAvailable: true } : {}), ...(plan.included ? {} : { included: false }), ...(plan.ids === null ? {} : { planPlaybookIds: plan.ids }) };
  };
  /** ADR-163: what the trader's plan says of Autopilot. An admin, and a trader with no plan at all, are not restricted. */
  const autopilotPlanOf = (acc: Account): { included: boolean; ids: string[] | null } => {
    const plan = acc.user.role === "admin" ? undefined : entitlementsOf(acc).plan;
    return { included: plan?.autopilotEnabled !== false, ids: plan?.autopilotPlaybookIds ?? null };
  };
  v1.get("/autopilot", (c) => c.json(autopilotViewOf(current(c)!)));
  v1.get("/autopilot/results", (c) => c.json(current(c)!.autopilotResults));
  // ---- the mandate for live Autopilot (ADR-147): a record; the mock places nothing either ----
  const mandateOut = (acc: Account, m: Mandate & { userId: string }): Mandate => {
    const rest: Partial<Mandate & { userId: string }> = { ...m };
    delete rest.userId; // the owner is the mock's own bookkeeping: the server sends none
    const x = state.savedStrategies.find((r) => r.id === m.strategyId);
    const over = m.state === "ended" || m.accountId === null;
    const why = over ? null : (liveRefusal(x) ?? (x !== undefined && savedUsable(acc, x) ? null : MANDATE_REFUSALS.notUsable));
    return { ...(rest as Mandate), standing: !over && why === null, standingReason: why };
  };
  const mineOf = (acc: Account) => state.mandates.filter((m) => m.userId === acc.user.id);
  v1.get("/autopilot/mandates", (c) => (state.mandatesDown ? err(c, 503, "UNAVAILABLE", "Try again in a moment") : c.json({ items: mineOf(current(c)!).map((m) => mandateOut(current(c)!, m)) })));
  v1.post("/autopilot/mandates", async (c) => {
    const acc = current(c)!;
    const parsed = MandateSign.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "VALIDATION_FAILED", parsed.error.issues[0]?.message ?? "Invalid mandate");
    const body = parsed.data;
    if (body.confirm.trim().toUpperCase() !== "LIVE") return err(c, 400, "VALIDATION_FAILED", MANDATE_CONFIRM_MESSAGE);
    if (!acc.twoFactor?.enabled) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.needsAuthenticator);
    const refused = secondFactorRefusal(c);
    if (refused) return refused;
    // (like the route: live trading must be part of the plan; the month's count is not read at signing)
    if (acc.subscription === null && acc.user.role !== "admin") return err(c, 403, "UPGRADE_REQUIRED", "Live trading is not included in your current plan. Upgrade to unlock it.");
    const x = state.savedStrategies.find((r) => r.id === body.strategyId);
    if (!x || x.stage === "draft" || x.stage === "backtested" || !savedUsable(acc, x)) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.notUsable);
    const why = liveRefusal(x);
    if (why) return err(c, 409, "CONFLICT", why);
    const account = acc.credentials.find((k) => k.id === body.accountId);
    if (!account) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.noAccount);
    if (!(x.definition.venues as readonly string[]).includes(acc.brokers.find((b) => b.id === account.brokerId)?.venue ?? "")) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.wrongVenue);
    if (body.lots > x.definition.lots) return err(c, 409, "CONFLICT", `${MANDATE_REFUSALS.tooManyLots} (${x.definition.lots})`);
    if (body.maxOpen > x.definition.assets.length) return err(c, 409, "CONFLICT", `${MANDATE_REFUSALS.tooManyOpen} (${x.definition.assets.length})`);
    if (mineOf(acc).some((m) => m.strategyId === x.id && m.state !== "ended")) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.signedAlready);
    const m: Mandate & { userId: string } = { id: `mnd_${state.mandates.length + 1}`, userId: acc.user.id, strategyId: x.id, strategyName: x.name, version: x.version, accountId: account.id, accountLabel: account.label, lots: body.lots, maxCapitalUsd: body.maxCapitalUsd, dayLossLimitUsd: body.dayLossLimitUsd, weekLossLimitUsd: body.weekLossLimitUsd, maxOpen: body.maxOpen, state: "active", standing: true, signedAt: nowIso(), pausedAt: null, pauseReason: null, endedAt: null, endReason: null };
    state.mandates.unshift(m);
    return c.json(mandateOut(acc, m), 201);
  });
  for (const step of ["pause", "resume", "end"] as const)
    v1.post(`/autopilot/mandates/:id/${step}`, (c) => {
      const acc = current(c)!;
      // like the route: resuming asks for the authenticator and its code before anything about the mandate is said
      if (step === "resume") {
        if (!acc.twoFactor?.enabled) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.needsAuthenticator);
        const refused = secondFactorRefusal(c);
        if (refused) return refused;
      }
      const m = mineOf(acc).find((r) => r.id === c.req.param("id"));
      if (!m) return err(c, 404, "NOT_FOUND", "Mandate not found");
      if (m.state === "ended") return err(c, 409, "CONFLICT", MANDATE_REFUSALS.ended);
      if (step === "end") Object.assign(m, { state: "ended", endedAt: nowIso(), endReason: "Ended by you" });
      else if (step === "pause") {
        if (m.state !== "active") return err(c, 409, "CONFLICT", MANDATE_REFUSALS.notActive);
        Object.assign(m, { state: "paused", pausedAt: nowIso(), pauseReason: "Paused by you" });
      } else {
        if (m.state !== "paused") return err(c, 409, "CONFLICT", MANDATE_REFUSALS.notPaused);
        const x = state.savedStrategies.find((r) => r.id === m.strategyId);
        const why = liveRefusal(x);
        if (why) return err(c, 409, "CONFLICT", why);
        // (a pause the server made for an entry that did not complete holds until that trade is squared off)
        if ((m.pauseReason ?? "").startsWith(MANDATE_ENTRY_INCOMPLETE)) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.incompleteEntry);
        // (nor one made for an exit that did not finish, ADR-160: until that trade is closed)
        if ((m.pauseReason ?? "").startsWith(MANDATE_EXIT_INCOMPLETE)) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.incompleteExit);
        if (!x || !savedUsable(acc, x)) return err(c, 409, "CONFLICT", MANDATE_REFUSALS.notUsable);
        Object.assign(m, { state: "active", pausedAt: null, pauseReason: null });
      }
      return c.json(mandateOut(acc, m));
    });
  v1.put("/autopilot", async (c) => {
    const acc = current(c)!;
    const parsed = AutopilotSettings.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "BAD_REQUEST", "Invalid Autopilot settings");
    const clock = (id: string) => AUTOPILOT_PLAYBOOKS.find((p) => p.id === id)?.clock;
    // a saved strategy counts while this trader may use it; one they may not is dropped, not refused (as the API does)
    const isSaved = (id: string) => id.startsWith("sv_");
    const usable = (id: string) => state.savedStrategies.some((x) => x.id === id && savedUsable(acc, x));
    // ADR-163: Autopilot is not switched on under a plan without it; a built-in strategy outside the plan is dropped
    const plan = autopilotPlanOf(acc);
    if (parsed.data.enabled && !plan.included && !acc.autopilot.settings.enabled) return err(c, 400, "BAD_REQUEST", "Autopilot is not part of your plan");
    const inPlan = (id: string) => plan.ids === null || plan.ids.includes(id);
    // (as the API: an unknown strategy or a wrong exit is refused whatever the plan says; then the plan drops its own)
    const bad = parsed.data.strategies.find((s) => !isSaved(s.playbookId) && (!AUTOPILOT_PLAYBOOKS.some((p) => p.id === s.playbookId) || (s.exit === "own" && !clock(s.playbookId))));
    if (bad) return err(c, 400, "BAD_REQUEST", `${bad.playbookId} is not a playbook Autopilot can trade`);
    const kept = parsed.data.strategies.filter((s) => (isSaved(s.playbookId) ? usable(s.playbookId) : inPlan(s.playbookId)));
    // ADR-112: a playbook entered by the clock runs on its own exits, whatever was sent; a saved one is always such
    acc.autopilot = { ...acc.autopilot, settings: { ...parsed.data, strategies: kept.map((s) => (isSaved(s.playbookId) || clock(s.playbookId) ? { ...s, exit: "own" as const } : s)) } };
    return c.json(autopilotViewOf(acc));
  });
  v1.post("/proposals/:id/mark", async (c) => {
    const acc = current(c)!;
    const id = c.req.param("id");
    const parsed = ProposalMarkBody.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "BAD_REQUEST", "status must be taken or dismissed");
    const body = parsed.data;
    const all = mockProposals(state.backtestDays, "delta_india", acc.proposalMarks).items.concat(mockProposals(state.backtestDays, "deribit", acc.proposalMarks).items);
    const found = all.find((p) => p.id === id);
    if (!found) return err(c, 404, "NOT_FOUND", "Proposal not found");
    acc.proposalMarks.set(id, { status: body.status, telegramSentAt: acc.proposalMarks.get(id)?.telegramSentAt ?? null });
    return c.json({ ...found, status: body.status });
  });
  // ADR-079: replay of an expiry's chain over synthetic recorded instants
  const assetOf = (c: Context): Underlying | null => {
    const a = c.req.query("asset");
    return a === "BTC" || a === "ETH" || a === "XAUT" ? a : null;
  };
  v1.get("/replay/expiries", (c) => {
    const asset = assetOf(c);
    if (!asset) return err(c, 400, "BAD_REQUEST", "asset must be BTC, ETH or XAUT");
    if (state.replayDays === 0) return err(c, 503, "UNAVAILABLE", `no recorded chain for ${asset} yet`);
    c.header("Cache-Control", "private, max-age=60");
    return c.json(mockReplayExpiries(asset, state.replayDays, c.req.query("venue")));
  });
  v1.get("/replay/steps", (c) => {
    const asset = assetOf(c);
    const expiry = c.req.query("expiry") ?? "";
    if (!asset || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return err(c, 400, "BAD_REQUEST", "asset and expiry are required");
    if (state.replayDays === 0 || !expiriesOf()[asset].includes(expiry)) return err(c, 503, "UNAVAILABLE", `no recorded chain for ${asset} ${expiry}`);
    c.header("Cache-Control", "private, max-age=60");
    return c.json(mockReplaySteps(asset, expiry, state.replayDays, Date.now(), c.req.query("venue")));
  });
  v1.get("/replay/chain", (c) => {
    const asset = assetOf(c);
    const expiry = c.req.query("expiry") ?? "";
    const at = c.req.query("at") ?? "";
    if (!asset || !expiry || !at) return err(c, 400, "BAD_REQUEST", "asset, expiry and at are required");
    const out = state.replayDays === 0 ? null : mockReplayChain(asset, expiry, at, state.replayDays, Date.now(), c.req.query("venue"));
    if (!out) return err(c, 404, "NOT_FOUND", "Recorded chain at that instant not found");
    c.header("Cache-Control", "private, max-age=300");
    return c.json(out);
  });
  v1.get("/public-page", (c) => c.json(current(c)!.publicPage));
  v1.put("/public-page", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<PublicPageSettings>();
    let handle: string | null = null;
    if (body.handle !== null) {
      const parsed = Handle.safeParse(body.handle);
      if (!parsed.success) return err(c, 400, "BAD_REQUEST", parsed.error.issues[0]?.message ?? "bad handle");
      handle = parsed.data;
      for (const other of state.accounts.values()) if (other !== acc && other.publicPage.handle === handle) return err(c, 409, "CONFLICT", "That handle is taken");
    }
    if (body.enabled && handle === null) return err(c, 400, "BAD_REQUEST", "Choose a handle before turning the page on");
    acc.publicPage = { handle, enabled: body.enabled, showDays: body.showDays, showAccounts: body.showAccounts, showMonths: body.showMonths };
    return c.json(acc.publicPage);
  });
  v1.post("/verified/refresh", (c) => {
    const acc = current(c)!;
    acc.verifiedReads += 1;
    if (acc.verifiedDown) return c.json({ accounts: acc.credentials.length, read: 0, added: 0, skipped: 0, errors: acc.credentials.map((k) => `${k.label}: The exchange did not answer the fills read`) });
    return c.json({ accounts: acc.credentials.length, read: acc.fills.length, added: 0, skipped: 0, errors: [] });
  });
  // ADR-086: an account with the authenticator on confirms a sensitive change with the current code in a header
  const secondFactorFails = new Map<string, number>();
  const secondFactorRefusal = (c: Context) => {
    const acc = current(c)!;
    if (!acc.twoFactor?.enabled) return null;
    const code = (c.req.header("x-second-factor") ?? "").trim();
    if (!code) return err(c, 403, "SECOND_FACTOR_REQUIRED", "Enter the code from your authenticator app to confirm this change");
    const fails = secondFactorFails.get(acc.user.id) ?? 0;
    if (fails >= 5) {
      c.header("Retry-After", "900");
      return err(c, 429, "SECOND_FACTOR_LOCKED", "Too many wrong codes. Try again in 15 min");
    }
    if (code !== TEST_TOTP) {
      secondFactorFails.set(acc.user.id, fails + 1);
      return err(c, 403, "SECOND_FACTOR_INVALID", "That code is not right. Codes change every 30 seconds; try the current one");
    }
    secondFactorFails.delete(acc.user.id);
    return null;
  };
  const stableJson = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
  v1.post("/credentials", async (c) => {
    const acc = current(c)!;
    const refused = secondFactorRefusal(c);
    if (refused) return refused;
    const body = await c.req.json<{ brokerId?: string; label?: string; apiKey?: string; apiSecret?: string }>();
    if (!body.brokerId || !body.apiKey || !body.apiSecret) return err(c, 400, "VALIDATION", "brokerId, apiKey and apiSecret are required");
    const label = (body.label ?? "Main").trim();
    if (!label || label.length > 32) return err(c, 400, "BAD_REQUEST", "Name the account");
    // ADR-179, like the route: a key for an exchange whose account is only read is taken where the server reads that
    // exchange and, while it is a preview, from an admin; it goes into the read-only keys and never among the trading ones;
    // for anyone else CoinSwitch is data-only, as the route says. (Unlike the route, this mock still takes a key for an
    // exchange that takes none, such as Deribit, as it did before; and it does not bind paper trades to a read-only key.)
    const venue = acc.brokers.find((b) => b.id === body.brokerId)?.venue;
    if (venue !== undefined && READ_ONLY_VENUES.includes(venue)) {
      if (!linkableFor(acc).includes(venue)) return err(c, 409, "CONFLICT", "CoinSwitch is data-only in HapieCoin: no API keys, no live orders (paper trading only)");
      if (!/^[0-9a-fA-F]{64}$/.test(body.apiSecret)) return err(c, 400, "KEY_MALFORMED", "A CoinSwitch API secret is 64 hexadecimal characters · copy it again from CoinSwitch");
      const held = acc.readOnlyKeys.filter((k) => k.brokerId === body.brokerId);
      const known = held.find((k) => k.label === label);
      if (!known && held.length >= MAX_ACCOUNTS_PER_BROKER) return err(c, 400, "BAD_REQUEST", `At most ${MAX_ACCOUNTS_PER_BROKER} accounts per exchange`);
      // ADR-181, like the API: a key with an order that may still be open is not connected again, since the order could then not be followed
      const openThrough = known ? acc.orderBook.orders.filter((o) => o.accountId === known.id && (o.state === "sent" || o.state === "unconfirmed" || o.state === "resting")).length : 0;
      if (openThrough > 0) return err(c, 409, "CONFLICT", `${openThrough === 1 ? "An order" : `${openThrough} orders`} sent through this key may still be open · check or cancel ${openThrough === 1 ? "it" : "them"} before connecting the key again`);
      const made: ReadOnlyAccount = { id: known?.id ?? id("crd"), brokerId: body.brokerId, venue, label, apiKeyMasked: maskApiKey(body.apiKey), connectedAt: new Date().toISOString(), whitelistedIp: WHITELIST_IP };
      acc.readOnlyKeys = known ? acc.readOnlyKeys.map((k) => (k.id === known.id ? made : k)) : [...acc.readOnlyKeys, made];
      if (known) delete acc.orderBook.consents[known.id]; // ADR-181, like the API: a key connected again is another key, with no agreement
      // the route answers the key in the trading keys' shape, which names no venue
      return c.json({ id: made.id, brokerId: made.brokerId, label: made.label, apiKeyMasked: made.apiKeyMasked, connectedAt: made.connectedAt, whitelistedIp: made.whitelistedIp }, 201);
    }
    const mine = acc.credentials.filter((k) => k.brokerId === body.brokerId);
    const existing = mine.find((k) => k.label === label);
    if (!existing && mine.length >= MAX_ACCOUNTS_PER_BROKER) return err(c, 400, "BAD_REQUEST", `At most ${MAX_ACCOUNTS_PER_BROKER} accounts per exchange`);
    // like the route: the strategies placed through the first key stay bound to it once a second one arrives
    const first = mine[0];
    if (!existing && mine.length === 1 && first) for (const s of acc.strategies) if (s.brokerId === body.brokerId && !s.accountId && (s.status === "paper" || s.status === "live")) s.accountId = first.id;
    const row: BrokerCredentialPublic = { id: existing?.id ?? id("crd"), brokerId: body.brokerId, label, apiKeyMasked: maskApiKey(body.apiKey), connectedAt: new Date().toISOString(), whitelistedIp: WHITELIST_IP };
    acc.credentials = existing ? acc.credentials.map((k) => (k.id === existing.id ? row : k)) : [...acc.credentials, row];
    return c.json(row, 201);
  });
  v1.delete("/credentials/:id", (c) => {
    const acc = current(c)!;
    const refused = secondFactorRefusal(c); // like the route: the code first, then the row
    if (refused) return refused;
    const readOnlyKey = acc.readOnlyKeys.find((k) => k.id === c.req.param("id"));
    if (readOnlyKey) {
      acc.readOnlyKeys = acc.readOnlyKeys.filter((k) => k.id !== readOnlyKey.id);
      for (const s of acc.strategies) if (s.accountId === readOnlyKey.id) s.accountId = null;
      return c.body(null, 204);
    }
    const row = acc.credentials.find((k) => k.id === c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Connected exchange not found");
    const live = acc.strategies.filter((s) => s.status === "live" && (s.accountId === row.id || (s.brokerId === row.brokerId && !s.accountId)));
    if (live.length) return err(c, 409, "CONFLICT", `${live.length} live ${live.length === 1 ? "strategy trades" : "strategies trade"} through this key · square off or stop them first`);
    acc.credentials = acc.credentials.filter((k) => k.id !== row.id);
    return c.body(null, 204);
  });
  v1.get("/credentials/whitelist-ip", (c) => c.json({ ip: WHITELIST_IP }));
  // ADR-179: the keys that only read an account, and what such an account holds
  v1.get("/credentials/read-only", (c) => c.json({ items: current(c)!.readOnlyKeys, linkable: linkableFor(current(c)!), orderable: orderableFor(current(c)!, state.previewOrderVenues.filter((v) => state.accountReadVenues.includes(v))) }));
  // ADR-181, ADR-182: the agreement for a key, the ticket and the single orders of a preview exchange
  registerMockPreviewOrders(v1, { current: (c) => current(c) ?? undefined, err, secondFactorRefusal, settings: () => ({ venues: state.previewOrderVenues.filter((v) => state.accountReadVenues.includes(v)), waitMs: state.previewOrderWaitMs, inFlightMs: 30_000 }) });
  v1.get("/credentials/:id/account", (c) => {
    const acc = current(c)!;
    const key = acc.readOnlyKeys.find((k) => k.id === c.req.param("id"));
    if (!key) return acc.credentials.some((k) => k.id === c.req.param("id")) ? err(c, 409, "CONFLICT", "This key trades · its balance and positions are on the Live tab") : err(c, 404, "NOT_FOUND", "Connected exchange not found");
    if (!linkableFor(acc).includes(key.venue)) return err(c, 409, "CONFLICT", "CoinSwitch accounts are not read on HapieCoin right now");
    acc.accountReads += 1;
    if (acc.accountReadFails) return err(c, acc.accountReadFails.status, acc.accountReadFails.status === 409 ? "CONFLICT" : "UNAVAILABLE", acc.accountReadFails.message);
    const snapshot: AccountSnapshot = { accountId: key.id, brokerId: key.brokerId, venue: key.venue, readAt: new Date().toISOString(), ...acc.accountSnapshot };
    return c.json(snapshot);
  });
  // ADR-180: the recent orders and fills of a read-only key's account, and the exchange's own answers with every id replaced
  const readOnlyKeyOf = (c: Context) => {
    const acc = current(c)!;
    const key = acc.readOnlyKeys.find((k) => k.id === c.req.param("id"));
    return key && linkableFor(acc).includes(key.venue) ? { acc, key } : null;
  };
  v1.get("/credentials/:id/account/activity", (c) => {
    const found = readOnlyKeyOf(c);
    if (!found) return err(c, 409, "CONFLICT", "CoinSwitch accounts are not read on HapieCoin right now");
    found.acc.activityReads += 1;
    if (found.acc.accountReadFails) return err(c, found.acc.accountReadFails.status, found.acc.accountReadFails.status === 409 ? "CONFLICT" : "UNAVAILABLE", found.acc.accountReadFails.message);
    const activity: AccountActivity = { accountId: found.key.id, brokerId: found.key.brokerId, venue: found.key.venue, readAt: new Date().toISOString(), ...found.acc.accountActivity };
    return c.json(activity);
  });
  v1.get("/credentials/:id/account/export", (c) => {
    const found = readOnlyKeyOf(c);
    if (!found) return err(c, 409, "CONFLICT", "CoinSwitch accounts are not read on HapieCoin right now");
    found.acc.exportReads += 1;
    if (found.acc.accountReadFails) return err(c, found.acc.accountReadFails.status, found.acc.accountReadFails.status === 409 ? "CONFLICT" : "UNAVAILABLE", found.acc.accountReadFails.message);
    return c.json({ exportedAt: new Date().toISOString(), venue: found.key.venue, note: "CoinSwitch's own answers (the result of each read, first page only). Replaced by placeholders: every field named like an id (ending in Id, Ids, Uid or _id, and id, uid, seq) and every page cursor; a number replaced this way is a text here. Everything else is as it came: balances, symbols, prices, sizes, times and states are real. Look at the file before passing it on.", answers: { openOrders: { list: [{ orderId: "<orderId-1>", orderStatus: "New" }] } } });
  });
  // ADR-107: the workspace needs a running subscription or a Free plan on offer; an admin always gets in
  const accessOf = (acc: Account) => acc.user.role === "admin" || activeSub(acc) !== null || acc.plan.state === "active" || acc.plan.state === "expiring_soon" || state.plans.some((p) => p.active && Number(p.intervals.monthly.priceInr) === 0);
  v1.get("/plan", (c) => c.json({ ...current(c)!.plan, access: accessOf(current(c)!) }));

  /* ---------------- alerts (Phase 5 item 2, mirrors apps/api/src/routes/alerts.ts) ---------------- */
  v1.get("/alerts", (c) => c.json({ items: [...current(c)!.alerts] }));
  v1.post("/alerts", async (c) => {
    const acc = current(c)!;
    const parsed = AlertCreate.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "VALIDATION", parsed.error.issues[0]?.message ?? "Invalid alert");
    const body = parsed.data;
    if (body.channels.includes("telegram") && acc.telegram.chatId === null) return err(c, 400, "BAD_REQUEST", "Connect Telegram first (Alerts → Connect Telegram), then pick the telegram channel");
    if (acc.alerts.length >= MAX_ALERTS) return err(c, 409, "CONFLICT", `You can keep up to ${MAX_ALERTS} alerts; delete one first`);
    let strategyName: string | null = null;
    let venue = body.venue;
    if (body.strategyId) {
      const s = acc.strategies.find((x) => x.id === body.strategyId);
      if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
      if (s.asset !== body.asset) return err(c, 400, "VALIDATION", "The alert's asset must match the strategy's asset");
      strategyName = s.name;
      venue = s.venue; // ADR-065: a P&L alert watches its strategy's venue
    }
    const at = new Date().toISOString();
    const a: Alert = { id: id("alr"), kind: body.kind, asset: body.asset, venue, strategyId: body.strategyId ?? null, strategyName, op: body.op, value: body.value, channels: body.channels, state: "armed", lastValue: null, triggeredAt: null, createdAt: at, updatedAt: at };
    acc.alerts.unshift(a);
    return c.json(a, 201);
  });
  v1.patch("/alerts/:id", async (c) => {
    const a = current(c)!.alerts.find((x) => x.id === c.req.param("id"));
    if (!a) return err(c, 404, "NOT_FOUND", "Alert not found");
    const parsed = AlertPatch.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "VALIDATION", parsed.error.issues[0]?.message ?? "Invalid patch");
    const body = parsed.data;
    if (body.op) a.op = body.op;
    if (body.value) a.value = body.value;
    if (body.channels) a.channels = body.channels;
    if (body.state === "armed" || (body.state === undefined && (body.op || body.value))) {
      a.state = "armed";
      a.triggeredAt = null;
    }
    if (body.state === "paused") a.state = "paused";
    a.updatedAt = new Date().toISOString();
    return c.json(a);
  });
  v1.delete("/alerts/:id", (c) => {
    const acc = current(c)!;
    const i = acc.alerts.findIndex((x) => x.id === c.req.param("id"));
    if (i < 0) return err(c, 404, "NOT_FOUND", "Alert not found");
    acc.alerts.splice(i, 1);
    return c.body(null, 204);
  });
  v1.post("/alerts/:id/trigger", async (c) => {
    const a = current(c)!.alerts.find((x) => x.id === c.req.param("id"));
    if (!a) return err(c, 404, "NOT_FOUND", "Alert not found");
    if (a.state !== "armed") return err(c, 409, "CONFLICT", "Only an armed alert can trigger");
    const parsed = AlertTrigger.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "VALIDATION", "Invalid value");
    const at = new Date().toISOString();
    a.state = "triggered";
    a.lastValue = parsed.data.value;
    a.triggeredAt = at;
    a.updatedAt = at;
    return c.json(a);
  });

  /* ---------------- strategies (Phase 3 item 1, mirrors apps/api/src/routes/strategies.ts) ---------------- */
  const nowIso = () => new Date().toISOString();
  const mkLeg = (input: StrategyLegInput, position: number, extra: Partial<StrategyLeg> = {}): StrategyLeg => ({
    id: id("leg"),
    kind: input.kind,
    side: input.side,
    strike: input.strike,
    expiry: input.expiry,
    symbol: input.symbol,
    lots: input.lots,
    price: input.price,
    entryPrice: null,
    exitPrice: null,
    iv: input.iv ?? null,
    status: "open",
    isAdjustment: false,
    position,
    openedAt: null,
    closedAt: null,
    orderId: null,
    ...extra,
  });
  const findStrategy = (c: Context): Strategy | undefined => current(c)!.strategies.find((s) => s.id === c.req.param("id"));
  const isActive = (s: Strategy) => s.status === "paper" || s.status === "live";
  const lotSizeOf = (c: Context, asset: string) => current(c)!.settings.lotSizes[asset as "BTC"] ?? "0.001";
  const touch = (s: Strategy) => {
    s.updatedAt = nowIso();
    return s;
  };
  const closeLeg = (s: Strategy, leg: StrategyLeg, exitPrice: string, lots: number | undefined, lotSize: string, reason: CloseReason = "squared_off") => {
    const qty = lots ?? leg.lots;
    const realized = realizedPnl({ side: leg.side, lots: qty, entryPrice: leg.entryPrice ?? leg.price, exitPrice }, lotSize);
    const at = nowIso();
    if (qty < leg.lots) {
      leg.lots -= qty;
      const idx = s.legs.indexOf(leg);
      s.legs.splice(idx + 1, 0, { ...leg, id: id("leg"), lots: qty, exitPrice, status: "squared_off", closedAt: at, closeReason: reason });
    } else {
      leg.exitPrice = exitPrice;
      leg.status = "squared_off";
      leg.closedAt = at;
      leg.closeReason = reason;
    }
    s.realizedPnl = toDecimal(Number(s.realizedPnl) + Number(realized));
  };
  v1.get("/strategies", (c) => {
    const status = c.req.query("status");
    const items = current(c)!.strategies.filter((s) => !status || s.status === status);
    return c.json({ items });
  });
  v1.post("/strategies", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ name: string; asset: Strategy["asset"]; templateName?: string; legs: StrategyLegInput[] }>();
    if (!body.name?.trim()) return err(c, 400, "VALIDATION", "Strategy name is required");
    if (!body.legs?.length || body.legs.length > 8) return err(c, 400, "VALIDATION", "1..8 legs");
    const at = nowIso();
    const s: Strategy = { id: id("strat"), name: body.name.trim(), asset: body.asset, venue: "delta_india", status: "draft", tradingMode: null, templateName: body.templateName ?? "Custom", brokerId: null, legs: body.legs.map((l, i) => mkLeg(l, i)), realizedPnl: "0", pnlHistory: [], notes: "", tags: [], orderBatchId: null, orders: [], adjustments: [], rules: [], startedAt: null, closedAt: null, createdAt: at, updatedAt: at };
    acc.strategies.unshift(s);
    return c.json(s, 201);
  });
  v1.get("/strategies/:id", (c) => {
    const s = findStrategy(c);
    return s ? c.json(s) : err(c, 404, "NOT_FOUND", "Strategy not found");
  });
  v1.patch("/strategies/:id", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const body = await c.req.json<{ name?: string; templateName?: string; legs?: StrategyLegInput[]; notes?: string; tags?: string[] }>();
    if (body.legs) {
      if (s.status !== "draft") return err(c, 409, "CONFLICT", "Legs can only be replaced on a draft");
      s.legs = body.legs.map((l, i) => mkLeg(l, i));
    }
    if (body.name !== undefined) s.name = body.name;
    if (body.templateName !== undefined) s.templateName = body.templateName;
    if (body.notes !== undefined) s.notes = body.notes;
    if (body.tags !== undefined) s.tags = body.tags;
    return c.json(touch(s));
  });
  v1.delete("/strategies/:id", (c) => {
    const acc = current(c)!;
    const i = acc.strategies.findIndex((s) => s.id === c.req.param("id"));
    if (i < 0) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (acc.strategies[i]!.autopilotPlaybookId) return err(c, 409, "CONFLICT", AUTOPILOT_KEEP_MESSAGE); // ADR-111: as the API refuses it
    acc.strategies.splice(i, 1);
    return c.body(null, 204);
  });
  v1.post("/strategies/:id/start", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const body = await c.req.json<{ mode: "paper" | "live"; brokerId: string; accountId?: string; entries: Record<string, string> }>();
    if (s.status !== "draft") return err(c, 409, "CONFLICT", `Only a draft can be started; this strategy is ${s.status}`);
    if (body.mode === "live") return err(c, 409, "CONFLICT", "Live placement goes through /live/preview and /live/place (ADR-025)");
    const blockedPaper = assertEntitled(c, current(c)!, "paper_trading");
    if (blockedPaper) return blockedPaper;
    if (!current(c)!.brokers.some((b) => b.id === body.brokerId)) return err(c, 400, "BAD_REQUEST", "Select an exchange...");
    if (body.accountId && !current(c)!.credentials.some((k) => k.id === body.accountId && k.brokerId === body.brokerId)) return err(c, 400, "BAD_REQUEST", "That account is not connected on this exchange");
    const at = nowIso();
    for (const l of s.legs) {
      const entry = body.entries[l.id] ?? l.price;
      Object.assign(l, { entryPrice: entry, price: entry, exitPrice: null, status: "open", openedAt: at, closedAt: null });
    }
    Object.assign(s, { status: "paper", tradingMode: "paper", brokerId: body.brokerId, accountId: accountFor(c, body.brokerId, body.accountId), startedAt: at, closedAt: null, realizedPnl: "0", pnlHistory: [] });
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/legs", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (!isActive(s)) return err(c, 409, "CONFLICT", "Adjustments apply to a paper or live strategy");
    const body = await c.req.json<{ legs: StrategyLegInput[] }>();
    const open = s.legs.filter((l) => l.status === "open").length;
    if (open + body.legs.length > 10) return err(c, 409, "CONFLICT", "Maximum 10 active legs allowed per strategy");
    const at = nowIso();
    const next = s.legs.reduce((m, l) => Math.max(m, l.position), -1) + 1;
    const added = body.legs.map((l, i) => mkLeg(l, next + i, { entryPrice: s.status === "live" ? null : l.price, isAdjustment: true, openedAt: s.status === "live" ? null : at }));
    s.legs.push(...added);
    if (s.status === "live") placeLive(c, s, `adj:${id("b")}`, "adjustment", added);
    return c.json(touch(s));
  });
  // adjustment workbench batch (ADR-044): trims / closes first, then adds; paper at the client marks, live through the fake venue
  v1.post("/strategies/:id/adjust", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (!isActive(s)) return err(c, 409, "CONFLICT", "Adjustments apply to a paper or live strategy");
    const body = await c.req.json<{ adds?: StrategyLegInput[]; changes?: { legId: string; lotsAfter: number; price: string }[]; expected?: Record<string, string>; orderType?: StrategyOrder["orderType"]; idempotencyKey?: string; reason?: string }>();
    const adds = body.adds ?? [];
    const changes = body.changes ?? [];
    if (body.idempotencyKey && s.adjustments.some((a) => a.batchId === body.idempotencyKey)) return c.json(s);
    if (s.status === "live" && adds.length) {
      const paused = mindfulRefusal(c, s.id); // ADR-084: a live add is a new bet
      if (paused) return paused;
    }
    const open = s.legs.filter((l) => l.status === "open");
    const planned: { leg: StrategyLeg; exitLots: number; price: string }[] = [];
    const seen = new Set<string>();
    for (const ch of changes) {
      const leg = open.find((l) => l.id === ch.legId);
      if (!leg) return err(c, 400, "BAD_REQUEST", `Leg ${ch.legId} is not an open leg of this strategy`);
      if (seen.has(leg.id)) return err(c, 400, "BAD_REQUEST", `${leg.symbol}: listed twice`);
      seen.add(leg.id);
      if (ch.lotsAfter > leg.lots) return err(c, 400, "BAD_REQUEST", `${leg.symbol}: lots after (${ch.lotsAfter}) exceed the open ${leg.lots}; add lots through "adds"`);
      if (ch.lotsAfter === leg.lots) continue;
      planned.push({ leg, exitLots: leg.lots - ch.lotsAfter, price: ch.price });
    }
    if (planned.length === 0 && adds.length === 0) return err(c, 400, "BAD_REQUEST", "Nothing to adjust");
    if (s.status === "live" && adds.length > 0 && !isLiveWord((body as { confirm?: string }).confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order"); // ADR-078
    const closes = planned.filter((p) => p.exitLots === p.leg.lots).length;
    if (open.length - closes + adds.length > 10) return err(c, 409, "CONFLICT", "Maximum 10 active legs allowed per strategy");
    const at = nowIso();
    const lotSize = lotSizeOf(c, s.asset);
    const wasRealized = Number(s.realizedPnl);
    for (const p of planned) closeLeg(s, p.leg, s.status === "live" ? exitLive(c, s, p.leg, p.exitLots) : p.price, p.exitLots < p.leg.lots ? p.exitLots : undefined, lotSize);
    const realized = Number(s.realizedPnl) - wasRealized;
    const next = s.legs.reduce((m, l) => Math.max(m, l.position), -1) + 1;
    const added = adds.map((l, i) => mkLeg(l, next + i, { entryPrice: s.status === "live" ? null : l.price, isAdjustment: true, openedAt: s.status === "live" ? null : at }));
    s.legs.push(...added);
    const batchId = body.idempotencyKey ?? `adj:${id("b")}`;
    if (s.status === "live" && added.length) placeLive(c, s, batchId, "adjustment", added, body.expected ?? {}, body.orderType ?? "market");
    s.adjustments.push({ id: id("adj"), at, reason: body.reason?.trim() ? body.reason.trim() : null, added: added.length, trimmed: planned.length - closes, closed: closes, realizedPnl: toDecimal(realized, 2), batchId });
    return c.json(touch(s));
  });
  v1.put("/strategies/:id/rules", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (!isActive(s)) return err(c, 409, "CONFLICT", "Rules arm on a paper or live strategy");
    const body = RulesBody.safeParse(await c.req.json());
    if (!body.success) return err(c, 400, "BAD_REQUEST", body.error.issues.map((i) => i.message).join(" · "));
    const at = nowIso();
    const rows = [];
    // the armed target before this save: a trailing one hands its best to the new row, as the route does (ADR-103)
    const was = (s.rules ?? []).find((r) => r.kind === "target" && r.state === "armed");
    // a settle rule's instant is fixed now from the nearest dated open leg, as the route does (ADR-097)
    const nearestMs = nearestSettlement(s.legs.filter((l) => l.status === "open" && l.entryPrice !== null), s.asset)?.ms ?? null;
    // the running trail on the rest: only the engine arms one; a save keeps its level (and its best while the give-back is unchanged) or leaves it out (ADR-104)
    const restTrail = (s.rules ?? []).find((r) => r.kind === "trail" && r.state === "armed");
    if (!restTrail && body.data.rules.some((r) => r.kind === "trail")) return err(c, 400, "BAD_REQUEST", "A trail on the rest starts when a leg stop set to trail the rest fires");
    // profit steps (ADR-120): paper only, and every open leg must be able to give up a lot at each step
    const stepCount = body.data.rules.filter((r) => r.kind === "step").length;
    if (stepCount > 0 && s.status !== "paper") return err(c, 409, "CONFLICT", "Profit steps are on paper trades only for now");
    const tooSmall = stepCount > 0 ? s.legs.find((l) => l.status === "open" && l.lots < stepCount + 1) : undefined;
    if (tooSmall) return err(c, 400, "BAD_REQUEST", `${tooSmall.symbol}: ${tooSmall.lots} lots cannot be closed in ${stepCount + 1} parts`);
    for (const r of body.data.rules) {
      // the same refusals as the route: the leg must be open, a multiple needs its entry, a passed instant is no exit
      if (r.kind === "time" && r.trigger === "at" && Date.parse(r.value) <= Date.now()) return err(c, 400, "BAD_REQUEST", "The exit time has already passed");
      let settleAt: number | null = null;
      if (r.kind === "time" && r.trigger === "settle") {
        settleAt = settleInstantMs(r.value, nearestMs);
        if (settleAt === null) return err(c, 400, "BAD_REQUEST", "No dated leg to count to");
        if (settleAt <= Date.now()) return err(c, 400, "BAD_REQUEST", "That moment has already passed");
      }
      const legRule = r.kind === "leg_stop" || r.kind === "leg_take";
      const leg = legRule ? s.legs.find((l) => l.id === r.legId && l.status === "open") : undefined;
      if (r.kind === "leg_take" && leg && (leg.side !== "sell" || leg.kind === "future")) return err(c, 400, "BAD_REQUEST", `${leg.symbol}: a buy-back is for a sold option`);
      if (r.kind === "leg_take" && leg && Number(ruleLevel(r, leg.entryPrice ?? leg.price)) >= Number(leg.entryPrice ?? leg.price)) return err(c, 400, "BAD_REQUEST", `${leg.symbol}: the buy-back level must be below the price it was sold at`);
      if (legRule && !leg) return err(c, 400, "BAD_REQUEST", `Leg ${r.legId ?? ""} is not an open leg of this strategy`);
      if (r.kind === "leg_take" && s.status !== "paper") return err(c, 409, "CONFLICT", "A buy-back of a cheap leg is on paper trades only for now");
      if (legRule && r.trigger === "multiple" && leg!.entryPrice === null) return err(c, 400, "BAD_REQUEST", `${leg!.symbol}: no entry price yet for a multiple`);
      const level = r.kind === "trail" ? restTrail!.thresholdUsd : settleAt !== null ? String(settleAt) : ruleLevel(r, leg?.entryPrice ?? leg?.price ?? null);
      if (legRule && Number(level) <= 0) return err(c, 400, "BAD_REQUEST", `${leg!.symbol}: the level rounds to nothing`);
      const stored = r.trigger === "settle" ? String(Number(r.value)) : r.kind === "trail" && r.trigger === "money" ? toDecimal(Number(r.value), 2) : r.value;
      rows.push({ id: id("rule"), kind: r.kind, closeShare: r.kind === "step" ? (r.closeShare ?? null) : null, trigger: r.trigger, value: stored, basis: r.trigger === "pct" && r.kind !== "trail" ? (r.basis ?? null) : null, basisUsd: r.trigger === "pct" && r.kind !== "trail" ? (r.basisUsd ?? null) : null, thresholdUsd: level, legId: legRule ? (r.legId ?? null) : null, scope: r.kind === "leg_take" ? ("leg" as const) : r.kind === "leg_stop" ? (r.scope ?? ("leg" as const)) : ("strategy" as const), trail: r.trail ? { trigger: r.trail.trigger, value: r.trail.trigger === "money" ? toDecimal(Number(r.trail.value), 2) : r.trail.value } : null, peakPnl: r.kind === "trail" ? (restTrail!.trigger === r.trigger && restTrail!.value === stored ? (restTrail!.peakPnl ?? null) : null) : r.kind === "target" && r.trail && was?.peakPnl && Number(was.peakPnl) >= Number(level) ? was.peakPnl : null, channels: r.channels, state: "armed" as const, firedAt: null, firedPnl: null, outcome: null, note: null, createdAt: at, updatedAt: at });
    }
    // fired rules stay as history, and Autopilot's profit lock is not the dialog's to replace (ADR-121)
    s.rules = [...(s.rules ?? []).filter((r) => r.state === "fired" || r.kind === "lock"), ...rows];
    return c.json(touch(s));
  });
  v1.delete("/strategies/:id/rules", (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    s.rules = (s.rules ?? []).filter((r) => r.state !== "armed");
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/reconcile", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (!isActive(s)) return err(c, 409, "CONFLICT", "Only a paper or live strategy can be reconciled");
    const body = await c.req.json<{ legs: { legId: string; lots?: number; price: string }[]; reason?: string }>();
    const open = s.legs.filter((l) => l.status === "open");
    const seen = new Set<string>();
    for (const x of body.legs) {
      const leg = open.find((l) => l.id === x.legId);
      if (!leg) return err(c, 400, "BAD_REQUEST", `Leg ${x.legId} is not an open leg of this strategy`);
      if (seen.has(leg.id)) return err(c, 400, "BAD_REQUEST", `${leg.symbol}: listed twice`);
      seen.add(leg.id);
      if (x.lots !== undefined && x.lots > leg.lots) return err(c, 400, "BAD_REQUEST", `${leg.symbol}: ${x.lots} lots exceed the open ${leg.lots}`);
    }
    const at = nowIso();
    const was = Number(s.realizedPnl);
    let trimmed = 0;
    let closed = 0;
    for (const x of body.legs) {
      const leg = open.find((l) => l.id === x.legId)!;
      const whole = x.lots === undefined || x.lots === leg.lots;
      closeLeg(s, leg, x.price, whole ? undefined : x.lots, lotSizeOf(c, s.asset));
      if (whole) closed += 1;
      else trimmed += 1;
    }
    s.adjustments.push({ id: id("adj"), at, reason: `closed outside the app${body.reason?.trim() ? `: ${body.reason.trim()}` : ""}`, added: 0, trimmed, closed, realizedPnl: toDecimal(Number(s.realizedPnl) - was, 2), batchId: `reconcile:${id("b")}` });
    for (const r of s.rules ?? []) if (r.state === "armed") Object.assign(r, { state: "disarmed", note: "disarmed: lots were closed outside the app; arm it again if the rest should still be protected", updatedAt: at });
    if (!s.legs.some((l) => l.status === "open")) Object.assign(s, { status: "archived", closedAt: at, closeReason: "outside_app" });
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/legs/:legId/close", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (!isActive(s)) return err(c, 409, "CONFLICT", "Only legs of a paper or live strategy can be squared off");
    const leg = s.legs.find((l) => l.id === c.req.param("legId"));
    if (!leg) return err(c, 404, "NOT_FOUND", "Leg not found");
    if (leg.status !== "open") return err(c, 409, "CONFLICT", "This leg is already squared off");
    const body = await c.req.json<{ exitPrice: string; lots?: number }>();
    if (body.lots !== undefined && body.lots > leg.lots) return err(c, 400, "BAD_REQUEST", `Exit quantity exceeds the leg's ${leg.lots} lots`);
    const exitPrice = s.status === "live" ? exitLive(c, s, leg, body.lots ?? leg.lots) : body.exitPrice;
    closeLeg(s, leg, exitPrice, body.lots, lotSizeOf(c, s.asset));
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/close", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (!isActive(s)) return err(c, 409, "CONFLICT", "Only a paper or live strategy can be squared off");
    const body = await c.req.json<{ exits: Record<string, string> }>();
    const open = s.legs.filter((l) => l.status === "open");
    if (!open.length) return err(c, 409, "CONFLICT", "Nothing to square off");
    if (s.status !== "live") for (const l of open) if (body.exits[l.id] === undefined) return err(c, 400, "BAD_REQUEST", `Missing exit price for leg ${l.id}`);
    for (const l of open) closeLeg(s, l, s.status === "live" ? exitLive(c, s, l, l.lots) : body.exits[l.id]!, undefined, lotSizeOf(c, s.asset));
    if (s.status === "live") Object.assign(s, { status: "archived", closedAt: nowIso(), closeReason: "squared_off" });
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/stop", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (s.status !== "paper") return err(c, 409, "CONFLICT", "Only a paper strategy can be stopped");
    const body = await c.req.json<{ archive: boolean; exits?: Record<string, string> }>();
    if (!body.archive && s.autopilotPlaybookId) return err(c, 409, "CONFLICT", "An Autopilot trade can only be closed, not kept as a draft");
    const open = s.legs.filter((l) => l.status === "open");
    if (body.archive) {
      for (const l of open) if (body.exits?.[l.id] === undefined) return err(c, 400, "BAD_REQUEST", `Missing exit price for leg ${l.id}`);
      for (const l of open) closeLeg(s, l, body.exits![l.id]!, undefined, lotSizeOf(c, s.asset));
      Object.assign(s, { status: "archived", closedAt: nowIso(), closeReason: "squared_off" });
    } else {
      for (const l of open) Object.assign(l, { price: l.entryPrice ?? l.price, entryPrice: null, openedAt: null });
      Object.assign(s, { status: "draft", tradingMode: null, startedAt: null, closedAt: null });
    }
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/archive", (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (s.status !== "draft") return err(c, 409, "CONFLICT", "Only a draft strategy can be archived");
    Object.assign(s, { status: "archived", closedAt: nowIso() });
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/restore", (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (s.status !== "archived") return err(c, 409, "CONFLICT", "Only an archived strategy can be restored");
    Object.assign(s, { status: "draft", tradingMode: null, closedAt: null });
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/pnl", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (!isActive(s)) return err(c, 409, "CONFLICT", "P&L history is recorded for paper and live strategies");
    const body = await c.req.json<{ day: string; pnl: string }>();
    const existing = s.pnlHistory.find((p) => p.day === body.day);
    if (existing) existing.pnl = body.pnl;
    else s.pnlHistory.push({ day: body.day, pnl: body.pnl });
    s.pnlHistory.sort((a, b) => (a.day < b.day ? -1 : 1));
    return c.json(touch(s));
  });

  /* ---------------- live trading (Phase 3 item 2, mirrors apps/api/src/routes/live.ts on a fake venue) ---------------- */
  const markOf = (l: StrategyLeg) => toDecimal(Number(l.price) * 1.001, 4);
  const contractsOf = (l: StrategyLeg, lotSize: string) => Math.round((l.lots * Number(lotSize)) / 0.001);
  /** The key row a call trades through (ADR-068): the named one, else the broker's only key, else null. */
  const accountFor = (c: Context, brokerId: string, accountId: string | null | undefined): string | null => {
    const mine = current(c)!.credentials.filter((k) => k.brokerId === brokerId);
    if (accountId) return mine.find((k) => k.id === accountId)?.id ?? null;
    return mine.length === 1 ? (mine[0]?.id ?? null) : null;
  };
  // ADR-084: the server's day figure and the pause it decides, from the account's Mindful settings and the test knob
  const mockMindful = (acc: Account) => {
    const m = acc.settings.mindful;
    const known = acc.dayPnlUsd !== undefined;
    const pnl = acc.dayPnlUsd ?? 0;
    const pause = m.enabled && known && pnl < -Number(m.thresholdUsd) ? { seconds: m.pauseSeconds, thresholdUsd: m.thresholdUsd, basis: "since 05:30 IST (00:00 UTC)" } : null;
    return { day: { pnlUsd: toDecimal(pnl, 2), count: known ? 1 : 0, closedCount: 0, known }, pause };
  };
  // ADR-084: the pause the trader saw, per strategy or "batch"; an entry with none shown within ten minutes is refused once
  // with the server's shape, and the refusal counts as shown (the browser's own countdown is trusted after that)
  const mindfulSeen = new Map<string, number>();
  const mindfulNote = (acc: Account, scope: string) => mindfulSeen.set(`${acc.user.id}:${scope}`, Date.now());
  const mindfulRefusal = (c: Context, scope: string) => {
    const acc = current(c)!;
    const m = mockMindful(acc);
    if (!m.pause) return null;
    const at = mindfulSeen.get(`${acc.user.id}:${scope}`);
    if (at !== undefined && Date.now() - at <= 600_000) {
      mindfulSeen.delete(`${acc.user.id}:${scope}`); // the entry goes through and consumes the stamp
      return null;
    }
    mindfulNote(acc, scope);
    return err(c, 409, "MINDFUL_PAUSE", `Mindful pause: ${m.pause.seconds} s to go before this order. You are down ${Math.abs(Number(m.day.pnlUsd)).toFixed(2)} USD today on live strategies; take the pause, then place.`, { waitS: m.pause.seconds, day: m.day, pause: m.pause });
  };
  const livePreview = (c: Context, s: Strategy, worstLoss: number | null) => {
    const acc = current(c)!;
    const reasons: string[] = [];
    if (acc.tradingDisabled) reasons.push("Live trading is disabled for this account");
    if (!acc.credentials.length) reasons.push("Connect your exchange in Settings → API Settings to enable live trading");
    const open = s.legs.filter((l) => l.status === "open");
    if (!open.length) reasons.push("Add at least one leg to trade");
    const lotSize = lotSizeOf(c, s.asset);
    // HC-TR-192: like the route, a sold option carries a margin estimate (1 % of a 79,500 spot per 0.001 contract; nothing for its own mark, ADR-167)
    // HC-TR-196: like the route, a future (long or short) is margined at 1 % of its notional and moves no premium
    const marginOf = (l: StrategyLeg) => (l.kind === "future" ? toDecimal(contractsOf(l, lotSize) * 0.001 * 0.01 * Number(markOf(l)), 2) : l.side === "sell" ? toDecimal(contractsOf(l, lotSize) * 0.001 * 0.01 * 79_500, 2) : null);
    const futureIds = new Set(open.filter((l) => l.kind === "future").map((l) => l.id));
    const legs = open.map((l) => ({ legId: l.id, symbol: l.symbol, side: l.side, lots: l.lots, contracts: contractsOf(l, lotSize), contractValue: "0.001", productState: "live", mark: markOf(l), notional: toDecimal(contractsOf(l, lotSize) * 0.001 * Number(markOf(l)), 2), marginEstimate: marginOf(l) }));
    const notional = legs.reduce((a, l) => a + Number(l.notional), 0);
    if (notional > 100_000) reasons.push(`Notional ${toDecimal(notional, 2)} USD exceeds the 100000 USD limit per placement`);
    if (worstLoss !== null && Math.abs(worstLoss) > 4000) reasons.push(`Available USD 4000 is below the worst-loss estimate ${toDecimal(Math.abs(worstLoss), 2)}`);
    // GAPS #81: a net debit larger than the wallet is refused without any worst-loss figure from the client
    const debit = legs.reduce((a, l) => (futureIds.has(l.legId) ? a : a + (l.side === "buy" ? 1 : -1) * Number(l.notional)), 0);
    if (acc.credentials.length > 0 && debit > 4000) reasons.push(`Available USD 4000 is below the premium this trade pays (${toDecimal(debit, 2)})`);
    // HC-TR-192 (ADR-091): the short legs' margin plus the premium paid must be free before the first order goes out
    const shortMargin = legs.reduce((a, l) => a + (l.marginEstimate === null ? 0 : Number(l.marginEstimate)), 0);
    const marginRequired = legs.some((l) => l.marginEstimate !== null) ? toDecimal(shortMargin + Math.max(debit, 0), 2) : null;
    if (acc.credentials.length > 0 && debit <= 4000 && marginRequired !== null && Number(marginRequired) > 4000) reasons.push(`Available USD 4000 is below the margin the exchange will hold for the short legs plus the premium paid (estimate ${marginRequired}); nothing was sent`);
    return { ok: reasons.length === 0, reasons, legs, notional: toDecimal(notional, 2), available: acc.credentials.length ? "4000" : null, availableAsset: acc.credentials.length ? "USD" : null, marginUsed: acc.credentials.length ? "12" : null, marginRequired, limits: { maxLegs: 10, maxNotionalUsd: 100_000, markBandPct: 5 }, mindful: mockMindful(acc) };
  };
  v1.get("/me/day-pnl", (c) => {
    const m = mockMindful(current(c)!);
    if (m.pause) mindfulNote(current(c)!, "batch");
    return c.json(m);
  });
  const placeLive = (c: Context, s: Strategy, batchId: string, purpose: StrategyOrder["purpose"], legs: StrategyLeg[], expected: Record<string, string> = {}, orderType: StrategyOrder["orderType"] = "market") => {
    const at = nowIso();
    const lotSize = lotSizeOf(c, s.asset);
    for (const l of legs) {
      const attempt = s.orders.filter((o) => o.legId === l.id && o.purpose !== "exit").length + 1;
      const fill = markOf(l);
      const shown = expected[l.symbol];
      // the mark band (5 %): a leg whose mark moved from what Review showed is refused, like the real executor
      const moved = shown !== undefined && Math.abs(Number(fill) - Number(shown)) / Number(shown) > 0.05;
      const fail = l.symbol.includes("FAIL") || moved;
      // a limit at the reviewed mark rests (pending) when the venue mark is past it: buys above, sells below
      const type: StrategyOrder["orderType"] = orderType === "limit" && shown !== undefined ? "limit" : "market";
      const rests = !fail && type === "limit" && (l.side === "buy" ? Number(fill) > Number(shown) : Number(fill) < Number(shown));
      s.orders.push({ id: id("ord"), legId: l.id, purpose, batchId, orderType: type, limitPrice: type === "limit" ? shown! : null, clientOrderId: `hc-${l.id}-${attempt}`, venueOrderId: fail ? null : String(700000 + s.orders.length), symbol: l.symbol, side: l.side, size: contractsOf(l, lotSize), state: fail ? "failed" : rests ? "pending" : "filled", fillPrice: fail || rests ? null : fill, error: fail ? (moved ? `${l.symbol}: mark moved from ${shown} to ${fill}, outside the band` : "Not enough margin on the exchange for this order") : null, attempts: attempt, createdAt: at, updatedAt: at });
      if (!fail && !rests) Object.assign(l, { entryPrice: fill, price: fill, status: "open", openedAt: at, orderId: String(700000 + s.orders.length - 1) });
      else if (rests) Object.assign(l, { openedAt: at, orderId: String(700000 + s.orders.length - 1) }); // like the executor: opened, not yet entered
    }
  };
  const exitLive = (c: Context, s: Strategy, leg: StrategyLeg, lots: number) => {
    const at = nowIso();
    const fill = markOf(leg);
    s.orders.push({ id: id("ord"), legId: leg.id, purpose: "exit", batchId: `exit:${leg.id}`, orderType: "market", limitPrice: null, clientOrderId: `hc-${leg.id}-x${s.orders.length + 1}`, venueOrderId: String(800000 + s.orders.length), symbol: leg.symbol, side: leg.side === "buy" ? "sell" : "buy", size: contractsOf({ ...leg, lots }, lotSizeOf(c, s.asset)), state: "closed", fillPrice: fill, error: null, attempts: 1, createdAt: at, updatedAt: at });
    return fill;
  };
  // ADR-087: the batch previewed as one: every paper strategy's own check, then the wallet against the premiums together
  const batchPreview = (c: Context, ids: string[]) => {
    const acc = current(c)!;
    const margins = new Map<string, { margin: number; estimated: boolean }>();
    const items = ids.map((sid) => {
      const s = acc.strategies.find((x) => x.id === sid);
      if (!s || s.status !== "paper") return { id: sid, name: s?.name ?? sid, paper: false, ok: false, reasons: [s ? `Already ${s.status}: skipped` : "Not one of your strategies: skipped"], legs: [], notional: "0.00", debit: "0.00" };
      const p = livePreview(c, s, null);
      const futures = new Set(s.legs.filter((l) => l.kind === "future").map((l) => l.id));
      const debit = p.legs.reduce((a, l) => (futures.has(l.legId) ? a : a + (l.side === "buy" ? 1 : -1) * Number(l.notional)), 0); // HC-TR-196: a future is no premium
      // the margin figures ride beside the item, never inside it: the item is a strict schema object on the client
      margins.set(sid, { margin: p.marginRequired === null ? Math.max(debit, 0) : Number(p.marginRequired), estimated: p.marginRequired !== null });
      return { id: sid, name: s.name, paper: true, ok: p.ok, reasons: p.reasons, legs: p.legs, notional: p.notional, debit: toDecimal(debit, 2) };
    });
    const paper = items.filter((i) => i.paper);
    const notional = paper.reduce((a, i) => a + Number(i.notional), 0);
    const debit = paper.reduce((a, i) => a + Number(i.debit), 0);
    const reasons: string[] = [];
    const paid = paper.reduce((a, i) => a + Math.max(Number(i.debit), 0), 0); // like the route: premiums received are not netted
    if (acc.credentials.length > 0 && paper.length > 1 && paid > 4000) reasons.push(`Available USD 4000 is below the premium these ${paper.length} trades pay together (${toDecimal(paid, 2)})`);
    // HC-TR-192: the shorts' margin of the batch plus the premiums paid, like the route
    const margin = paper.reduce((a, i) => a + (margins.get(i.id)?.margin ?? 0), 0);
    const estimated = paper.some((i) => margins.get(i.id)?.estimated === true);
    if (acc.credentials.length > 0 && paper.length > 1 && paid <= 4000 && estimated && margin > 4000) reasons.push(`Available USD 4000 is below the margin the exchange will hold for the short legs of these ${paper.length} trades plus the premiums paid (estimate ${toDecimal(margin, 2)}); nothing was sent`);
    const marginRequired = acc.credentials.length > 0 && estimated ? toDecimal(margin, 2) : null;
    return { items, ok: reasons.length === 0 && paper.every((i) => i.ok), reasons, notional: toDecimal(notional, 2), debit: toDecimal(debit, 2), available: acc.credentials.length ? "4000" : null, availableAsset: acc.credentials.length ? "USD" : null, marginUsed: acc.credentials.length ? "12" : null, marginRequired, limits: { maxLegs: 10, maxNotionalUsd: 100_000, markBandPct: 5 } };
  };
  v1.post("/strategies/live/batch/preview", async (c) => {
    const body = await c.req.json<{ ids: string[]; brokerId: string; accountId?: string }>();
    return c.json(batchPreview(c, body.ids));
  });
  v1.post("/strategies/live/batch", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ confirm?: string; ids: string[]; brokerId: string; accountId?: string; idempotencyKey: string }>();
    if (!isLiveWord(body.confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order"); // ADR-078
    if (acc.tradingDisabled) return err(c, 409, "CONFLICT", "Live trading is disabled for this account");
    if (!acc.credentials.length) return err(c, 409, "CONFLICT", "Connect your exchange in Settings → API Settings to enable live trading");
    const paused = mindfulRefusal(c, "batch");
    if (paused) return paused;
    const whole = batchPreview(c, body.ids);
    if (!whole.ok) return err(c, 409, "CONFLICT", [...whole.items.filter((i) => i.paper && !i.ok).map((i) => `${i.name}: ${i.reasons.join(" · ")}`), ...whole.reasons].join(" · "));
    const placed: string[] = [];
    const skipped: string[] = [];
    let failed: { id: string; error: string } | null = null;
    for (const sid of body.ids) {
      const s = acc.strategies.find((x) => x.id === sid);
      if (!s || s.status !== "paper") {
        skipped.push(sid);
        continue;
      }
      const key = `${body.idempotencyKey}:${sid}`;
      if (s.orders.some((o) => o.clientOrderId.startsWith("hc-") && s.orderBatchId === key)) {
        placed.push(sid);
        continue;
      }
      const p = livePreview(c, s, null);
      if (!p.ok) {
        failed = { id: sid, error: p.reasons.join(" · ") };
        break;
      }
      Object.assign(s, { status: "live", tradingMode: "live", brokerId: body.brokerId, accountId: accountFor(c, body.brokerId, body.accountId), orderBatchId: key });
      placeLive(c, s, key, "entry", s.legs.filter((l) => l.status === "open"));
      touch(s);
      placed.push(sid);
      if (s.orders.some((o) => o.state === "failed")) {
        failed = { id: sid, error: s.orders.filter((o) => o.state === "failed").map((o) => `${o.symbol}: ${o.error ?? "failed"}`).join(" · ") };
        break;
      }
    }
    return c.json({ placed, failed, skipped });
  });
  v1.get("/strategies/live/positions", (c) => {
    const acc = current(c)!;
    if (!acc.credentials.length) return err(c, 409, "CONFLICT", "Connect your exchange in Settings → API Settings to enable live trading");
    if (acc.venueDown) return err(c, 503, "UNAVAILABLE", "The exchange did not answer the positions read · try again in a moment");
    // per account (ADR-068): the named key, else the broker's only one; several keys with none named is a refusal
    const brokerId = c.req.query("brokerId") ?? "";
    const wanted = accountFor(c, brokerId, c.req.query("accountId"));
    if (wanted === null) return err(c, 409, "CONFLICT", `This exchange has ${acc.credentials.filter((k) => k.brokerId === brokerId).length} accounts connected · pick one`);
    const firstKey = acc.credentials.find((k) => k.brokerId === brokerId)?.id ?? null;
    const positions = acc.strategies.filter((s) => s.status === "live" && (s.accountId ?? firstKey) === wanted).flatMap((s) => s.legs.filter((l) => l.status === "open" && l.entryPrice && !acc.venueGone?.has(l.symbol)).map((l) => ({ productId: 100 + s.legs.indexOf(l), symbol: l.symbol, size: (l.side === "buy" ? 1 : -1) * contractsOf(l, lotSizeOf(c, s.asset)), entryPrice: l.entryPrice, realizedPnl: "0", margin: "12", contractValue: lotSizeOf(c, s.asset), mark: markOf(l) })));
    return c.json({ positions, balances: [{ asset: "USD", balance: "5000", availableBalance: "4000" }] });
  });
  v1.post("/strategies/live/positions/exit", async (c) => {
    const acc = current(c)!;
    if (!acc.credentials.length) return err(c, 409, "CONFLICT", "Connect your exchange in Settings → API Settings to enable live trading");
    const body = await c.req.json<{ brokerId: string; accountId?: string; productIds: number[]; idempotencyKey: string }>();
    if (accountFor(c, body.brokerId, body.accountId) === null) return err(c, 409, "CONFLICT", `This exchange has ${acc.credentials.filter((k) => k.brokerId === body.brokerId).length} accounts connected · pick one`);
    const closed: { productId: number; fillPrice: string | null; state: string }[] = [];
    const failed: { productId: number; error: string }[] = [];
    for (const productId of body.productIds) {
      let hit = false;
      for (const s of acc.strategies.filter((x) => x.status === "live")) {
        const leg = s.legs[productId - 100];
        if (!leg || leg.status !== "open" || !leg.entryPrice) continue;
        hit = true;
        if (leg.symbol.includes("FAIL")) {
          failed.push({ productId, error: "Not enough margin on the exchange for this order" });
          break;
        }
        const fill = exitLive(c, s, leg, leg.lots);
        closeLeg(s, leg, fill, undefined, lotSizeOf(c, s.asset));
        if (s.legs.every((l) => l.status !== "open")) Object.assign(s, { status: "archived", closedAt: nowIso() });
        touch(s);
        closed.push({ productId, fillPrice: fill, state: "closed" });
        break;
      }
      if (!hit) failed.push({ productId, error: "No open position for this product" });
    }
    return c.json({ closed, failed });
  });
  v1.post("/strategies/:id/live/preview", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const body = await c.req.json<{ brokerId: string; worstLoss?: number; adds?: StrategyLegInput[]; changes?: { legId: string; lotsAfter: number; price: string }[] }>();
    if (body.adds !== undefined || body.changes !== undefined) {
      const open = s.legs.filter((l) => l.status === "open");
      const rows: StrategyLeg[] = [];
      for (const ch of body.changes ?? []) {
        const leg = open.find((l) => l.id === ch.legId);
        if (!leg) return err(c, 400, "BAD_REQUEST", `Leg ${ch.legId} is not an open leg of this strategy`);
        if (ch.lotsAfter > leg.lots) return err(c, 400, "BAD_REQUEST", `${leg.symbol}: lots after (${ch.lotsAfter}) exceed the open ${leg.lots}`);
        if (ch.lotsAfter < leg.lots) rows.push({ ...leg, side: leg.side === "buy" ? "sell" : "buy", lots: leg.lots - ch.lotsAfter });
      }
      (body.adds ?? []).forEach((l, i) => rows.push({ ...mkLeg(l, 900 + i, { entryPrice: null, isAdjustment: true, openedAt: null }), id: `new-${i + 1}` }));
      const p = livePreview(c, { ...s, legs: rows }, body.worstLoss ?? null);
      const closes = (body.changes ?? []).filter((ch) => ch.lotsAfter === 0).length;
      if (open.length - closes + (body.adds ?? []).length > 10) p.reasons.push("Maximum 10 active legs allowed per strategy");
      if (p.mindful.pause) mindfulNote(current(c)!, s.id);
      return c.json({ ...p, ok: p.reasons.length === 0 });
    }
    const pv = livePreview(c, s, body.worstLoss ?? null);
    if (pv.mindful.pause) mindfulNote(current(c)!, s.id);
    return c.json(pv);
  });
  v1.post("/strategies/:id/live/place", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const body = await c.req.json<{ confirm?: string; brokerId: string; accountId?: string; idempotencyKey: string; expected?: Record<string, string> }>();
    if (s.orderBatchId === body.idempotencyKey) return c.json(s);
    if (!isLiveWord(body.confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order"); // ADR-078
    if (s.status !== "draft" && s.status !== "paper") return err(c, 409, "CONFLICT", `Only a draft or paper strategy can go live; this strategy is ${s.status}`);
    if (s.autopilotPlaybookId) return err(c, 409, "CONFLICT", AUTOPILOT_PAPER_ONLY_MESSAGE); // ADR-108: as the API refuses it
    const blockedLive = assertEntitled(c, current(c)!, "live_trading");
    if (blockedLive) return blockedLive;
    const p = livePreview(c, s, null);
    if (!p.ok) return err(c, 409, "CONFLICT", p.reasons.join(" · "));
    const paused = mindfulRefusal(c, s.id);
    if (paused) return paused;
    // like the route: the named key must be one of this exchange's; several keys with none named is a refusal
    const wantedKey = body.accountId ?? s.accountId ?? undefined;
    const placeAccount = accountFor(c, body.brokerId, wantedKey);
    if (placeAccount === null) return err(c, 409, "CONFLICT", wantedKey ? "The account this strategy traded through is no longer connected · reconnect it in Settings → API Settings" : `This exchange has ${current(c)!.credentials.filter((k) => k.brokerId === body.brokerId).length} accounts connected · pick one`);
    Object.assign(s, { status: "live", tradingMode: "live", brokerId: body.brokerId, accountId: placeAccount, orderBatchId: body.idempotencyKey, startedAt: s.startedAt ?? nowIso(), closedAt: null });
    placeLive(c, s, body.idempotencyKey, "entry", s.legs.filter((l) => l.status === "open"));
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/live/retry", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const body = await c.req.json<{ confirm?: string }>();
    if (!isLiveWord(body.confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order"); // ADR-078
    if (s.status !== "live") return err(c, 409, "CONFLICT", "Only a live strategy has orders to retry");
    for (const o of s.orders.filter((x) => (x.state === "failed" || x.state === "cancelled") && x.purpose !== "exit")) {
      const leg = s.legs.find((l) => l.id === o.legId);
      if (!leg) continue;
      leg.symbol = leg.symbol.replace("FAIL", "OK"); // the venue accepts on retry in the mock
      Object.assign(o, { state: "filled", venueOrderId: String(700000 + s.orders.length), fillPrice: markOf(leg), error: null, attempts: o.attempts + 1, updatedAt: nowIso() });
      Object.assign(leg, { entryPrice: markOf(leg), price: markOf(leg), openedAt: nowIso() });
    }
    return c.json(touch(s));
  });
  // GAPS #61 / ADR-083: a resting limit entry pulled or moved; the real API reads the exchange back, the mock decides from the mark
  const restingOf = (s: Strategy, orderId: string) => s.orders.find((o) => o.id === orderId && o.state === "pending" && o.orderType === "limit" && o.purpose !== "exit");
  v1.post("/strategies/:id/live/orders/:orderId/cancel", (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const o = restingOf(s, c.req.param("orderId"));
    if (!o) return err(c, 409, "CONFLICT", "Only a resting limit entry can be cancelled or re-priced; sync first if the order state looks stale");
    Object.assign(o, { state: "cancelled", error: "cancelled from HapieCoin", updatedAt: nowIso() });
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/live/orders/:orderId/reprice", async (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const body = await c.req.json<{ limitPrice?: string; confirm?: string }>();
    if (!isLiveWord(body.confirm)) return err(c, 400, "BAD_REQUEST", "Type LIVE to confirm a real order"); // ADR-078
    if (typeof body.limitPrice !== "string" || !(Number(body.limitPrice) > 0)) return err(c, 400, "VALIDATION", "limitPrice must be a positive decimal");
    const o = restingOf(s, c.req.param("orderId"));
    if (!o) return err(c, 409, "CONFLICT", "Only a resting limit entry can be cancelled or re-priced; sync first if the order state looks stale");
    const leg = s.legs.find((l) => l.id === o.legId)!;
    const mark = markOf(leg);
    // the exchange fills at once when the new limit crosses the market: a buy at or above the mark, a sell at or below it
    const crosses = o.side === "buy" ? Number(body.limitPrice) >= Number(mark) : Number(body.limitPrice) <= Number(mark);
    if (crosses) {
      Object.assign(o, { limitPrice: body.limitPrice, state: "filled", fillPrice: mark, error: null, updatedAt: nowIso() });
      Object.assign(leg, { entryPrice: mark, price: mark, openedAt: leg.openedAt ?? nowIso() });
    } else Object.assign(o, { limitPrice: body.limitPrice, updatedAt: nowIso() });
    return c.json(touch(s));
  });
  v1.post("/strategies/:id/live/sync", (c) => {
    const s = findStrategy(c);
    if (!s) return err(c, 404, "NOT_FOUND", "Strategy not found");
    return c.json(touch(s));
  });

  /* ---------------- billing (Phase 4 item 1, ADR-030; mirrors apps/api/src/routes/billing.ts) ---------------- */
  const planOf = (id: string) => state.plans.find((p) => p.id === id);
  const activeSub = (acc: Account) => {
    const s = acc.subscription;
    if (!s) return null;
    if (s.expiresAt && new Date(s.expiresAt).getTime() <= Date.now()) return null;
    return s;
  };
  const usageOf = (acc: Account) => {
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).getTime();
    const started = acc.strategies.filter((s) => s.startedAt && new Date(s.startedAt).getTime() >= since);
    return { paper_trading: started.filter((s) => s.tradingMode === "paper").length, live_trading: started.filter((s) => s.tradingMode === "live").length, alerts: 0, templates: acc.strategies.filter((s) => s.status === "draft").length };
  };
  const entitlementsOf = (acc: Account) => {
    const sub = activeSub(acc);
    const plan = (sub ? planOf(sub.planId) : undefined) ?? state.plans.find((p) => p.active && Number(p.intervals.monthly.priceInr) === 0);
    const limits = plan ? plan.intervals[sub?.interval ?? "monthly"].limits : {};
    const used = usageOf(acc);
    const entitlements = LIMIT_KEYS.map((key) => {
      const o = acc.limitOverrides[key];
      const l = limits[key];
      if (o !== undefined && o > 0) return { key, limit: o, included: true, used: used[key], overridden: true };
      if (l === undefined) return { key, limit: 0, included: false, used: used[key], overridden: false };
      return { key, limit: l === 0 ? null : l, included: true, used: used[key], overridden: false };
    });
    return { plan, sub, entitlements };
  };
  const planStateOf = (acc: Account): PlanRecord => {
    const sub = acc.subscription;
    if (acc.seededBanner) return acc.plan; // e2e seedUser fixed the banner text
    if (!sub) return { state: "free" };
    const plan = planOf(sub.planId);
    if (!sub.expiresAt) return { state: "active", planName: plan?.name ?? "Plan" };
    const daysLeft = Math.ceil((new Date(sub.expiresAt).getTime() - Date.now()) / 86_400_000);
    if (daysLeft <= 0) return { state: "expired", planName: plan?.name ?? "Plan", expiresAt: sub.expiresAt, daysLeft: 0 };
    return { state: daysLeft <= 7 ? "expiring_soon" : "active", planName: plan?.name ?? "Plan", expiresAt: sub.expiresAt, daysLeft };
  };
  const subscriptionView = (acc: Account) => {
    const { plan, sub, entitlements } = entitlementsOf(acc);
    return {
      plan: { ...planStateOf(acc), access: accessOf(acc) },
      current: sub ? { id: sub.id, planId: sub.planId, planName: planOf(sub.planId)?.name ?? "Plan", interval: sub.interval, status: "active", startsAt: sub.startsAt, expiresAt: sub.expiresAt, priceInr: sub.priceInr, paidInr: sub.paidInr, currency: "INR" } : null,
      effectivePlan: plan ?? null,
      entitlements,
      plans: state.plans.filter((p) => p.active).sort((a, b) => a.sortOrder - b.sortOrder),
      menuItems: plan ? state.menuItems.filter((m) => m.active && plan.menuItemIds.includes(m.id)).map((m) => m.displayName).sort() : [],
      accountActive: acc.active,
    };
  };
  /** 403 UPGRADE_REQUIRED like the API (HC-SH-054). */
  const assertEntitled = (c: Context, acc: Account, key: LimitKey): Response | null => {
    if (!acc.active) return err(c, 403, "ACCOUNT_DEACTIVATED", "Your account has been deactivated. Contact support.");
    const { plan, entitlements } = entitlementsOf(acc);
    const e = entitlements.find((x) => x.key === key)!;
    const name = plan?.name ?? "current";
    if (!e.included) return err(c, 403, "UPGRADE_REQUIRED", `${key === "live_trading" ? "Live trading" : key === "paper_trading" ? "Paper trading" : key} is not included in your ${name} plan. Upgrade to unlock it.`);
    if (e.limit !== null && e.used >= e.limit) return err(c, 403, "UPGRADE_REQUIRED", `Your ${name} plan allows ${e.limit} ${LIMIT_LABELS[key].toLowerCase()}; you have used ${e.used} this month. Upgrade for more.`);
    return null;
  };
  v1.get("/plans", (c) => c.json({ items: state.plans.filter((p) => p.active).sort((a, b) => a.sortOrder - b.sortOrder) }));
  v1.get("/subscription", (c) => c.json(subscriptionView(current(c)!)));
  /* ---------------- referrals and commissions (ADR-031) ---------------- */
  const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
  const accById = (uid: string) => [...state.accounts.values()].find((a) => a.user.id === uid);
  const referrerOf = (acc: Account) => (acc.referredBy ? [...state.accounts.values()].find((a) => a.user.referralCode === acc.referredBy) : undefined);
  const recordCommission = (acc: Account) => {
    const sub = acc.subscription;
    const referrer = referrerOf(acc);
    if (!sub || !referrer || referrer === acc) return;
    const at = nowIso();
    const commissionInr = commissionFor(sub.paidInr, referrer.commissionPct);
    const status: CommissionStatus = Number(commissionInr) > 0 ? "pending" : "not_paid";
    const planName = planOf(sub.planId)?.name ?? "";
    const existing = state.commissions.find((x) => x.subscriptionId === sub.id);
    if (existing) {
      if (existing.status !== "paid") Object.assign(existing, { amountInr: sub.paidInr, commissionInr, commissionPct: referrer.commissionPct, planName, interval: sub.interval, status, updatedAt: at });
      return;
    }
    state.commissions.push({ id: id("cms"), referrerId: referrer.user.id, referredUserId: acc.user.id, subscriptionId: sub.id, planName, interval: sub.interval, amountInr: sub.paidInr, commissionInr, commissionPct: referrer.commissionPct, status, paidAt: null, note: null, proofUrl: null, createdAt: at, updatedAt: at });
  };
  const latestByReferred = (referrerId: string) => {
    const m = new Map<string, MockCommission>();
    for (const x of [...state.commissions].filter((x) => x.referrerId === referrerId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))) if (!m.has(x.referredUserId)) m.set(x.referredUserId, x);
    return m;
  };
  const referralRow = (u: Account, x: MockCommission | undefined): ReferralRow => ({ userId: u.user.id, name: u.user.name, email: u.user.email, joinedAt: u.user.createdAt, planName: x?.planName ?? null, interval: x?.interval ?? null, amountInr: x?.amountInr ?? "0", commissionInr: x?.commissionInr ?? "0", status: x?.status ?? "not_paid", month: monthKey(x?.createdAt ?? u.user.createdAt) });
  const referredOf = (acc: Account) => [...state.accounts.values()].filter((a) => a.referredBy === acc.user.referralCode && a !== acc).sort((a, b) => b.user.createdAt.localeCompare(a.user.createdAt));
  const byMonth = (rows: MockCommission[]) => {
    const m = new Map<string, { paid: number; pending: number }>();
    for (const r of rows) {
      const k = monthKey(r.createdAt);
      const b = m.get(k) ?? { paid: 0, pending: 0 };
      if (r.status === "paid") b.paid += Number(r.commissionInr);
      if (r.status === "pending") b.pending += Number(r.commissionInr);
      m.set(k, b);
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-12).map(([month, b]) => ({ month, paidInr: money(b.paid), pendingInr: money(b.pending) }));
  };
  const sumOf = (rows: MockCommission[], s: CommissionStatus) => rows.filter((r) => r.status === s).reduce((t, r) => t + Number(r.commissionInr), 0);
  v1.get("/referrals", (c) => {
    const acc = current(c)!;
    const latest = latestByReferred(acc.user.id);
    const all = state.commissions.filter((x) => x.referrerId === acc.user.id);
    const paid = sumOf(all, "paid");
    const pending = sumOf(all, "pending");
    const referred = referredOf(acc);
    return c.json({ code: acc.user.referralCode, link: `http://localhost:3000/auth?tab=signup&ref=${acc.user.referralCode}`, commissionPct: acc.commissionPct, stats: { referrals: referred.length, earnedInr: money(paid + pending), paidInr: money(paid), pendingInr: money(pending) }, rows: referred.map((u) => referralRow(u, latest.get(u.user.id))), byMonth: byMonth(all) });
  });
  const adminGate = (c: Context): Response | null => (current(c)!.user.role === "admin" ? null : err(c, 403, "FORBIDDEN", "Admin only"));
  v1.get("/admin/commissions", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const q = (c.req.query("q") ?? "").toLowerCase();
    const month = c.req.query("month") ?? "";
    if (month && !/^\d{4}-\d{2}$/.test(month)) return err(c, 400, "INVALID_BODY", "month must be YYYY-MM");
    const all = state.commissions;
    const months = [...new Set(all.map((r) => monthKey(r.createdAt)))].sort().reverse();
    const inMonth = month ? all.filter((r) => monthKey(r.createdAt) === month) : all;
    const rows: AdminCommissionRow[] = [...new Set(inMonth.map((r) => r.referrerId))]
      .map((rid) => ({ acc: accById(rid)!, mine: inMonth.filter((r) => r.referrerId === rid) }))
      .filter(({ acc }) => acc && (!q || acc.user.name.toLowerCase().includes(q) || acc.user.email.toLowerCase().includes(q)))
      .map(({ acc, mine }): AdminCommissionRow => {
        const paid = sumOf(mine, "paid");
        const pending = sumOf(mine, "pending");
        const lastNote = mine.filter((r) => r.note).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.note ?? null;
        return { referrerId: acc.user.id, name: acc.user.name, email: acc.user.email, referrals: new Set(mine.map((r) => r.referredUserId)).size, commissionPct: acc.commissionPct, totalInr: money(paid + pending), paidInr: money(paid), pendingInr: money(pending), status: pending > 0 ? "pending" : paid > 0 ? "paid" : "not_paid", lastNote };
      })
      .sort((a, b) => Number(b.pendingInr) - Number(a.pendingInr) || a.name.localeCompare(b.name));
    const tiles = rows.reduce((t, r) => ({ total: t.total + Number(r.totalInr), paid: t.paid + Number(r.paidInr), pending: t.pending + Number(r.pendingInr) }), { total: 0, paid: 0, pending: 0 });
    return c.json({ tiles: { totalInr: money(tiles.total), paidInr: money(tiles.paid), pendingInr: money(tiles.pending) }, rows, byMonth: byMonth(inMonth), months });
  });
  v1.get("/admin/commissions/:id", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const acc = accById(c.req.param("id"));
    if (!acc) return err(c, 404, "NOT_FOUND", "Referrer not found");
    const latest = latestByReferred(acc.user.id);
    return c.json({ referrer: { id: acc.user.id, name: acc.user.name, email: acc.user.email, commissionPct: acc.commissionPct }, rows: referredOf(acc).map((u) => referralRow(u, latest.get(u.user.id))) });
  });
  v1.post("/admin/commissions/:id/mark", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const body = await c.req.json<{ status: "paid" | "not_paid"; note?: string; proofUrl?: string }>();
    if (body.status === "not_paid" && !body.note?.trim()) return err(c, 400, "INVALID_BODY", "A reason is required when marking Not Paid");
    const acc = accById(c.req.param("id"));
    if (!acc) return err(c, 404, "NOT_FOUND", "Referrer not found");
    const pending = state.commissions.filter((x) => x.referrerId === acc.user.id && x.status === "pending");
    if (pending.length === 0) return err(c, 409, "CONFLICT", "Nothing pending for this referrer");
    const at = nowIso();
    for (const x of pending) Object.assign(x, { status: body.status, paidAt: body.status === "paid" ? at : null, ...(body.note !== undefined ? { note: body.note } : {}), ...(body.proofUrl !== undefined ? { proofUrl: body.proofUrl } : {}), updatedAt: at });
    return c.json({ rows: pending.length, amountInr: money(pending.reduce((t, x) => t + Number(x.commissionInr), 0)) });
  });
  v1.post("/admin/commissions/bulk-pay", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const body = await c.req.json<{ referrerIds?: string[] }>();
    const pending = state.commissions.filter((x) => x.status === "pending" && (!body.referrerIds || body.referrerIds.includes(x.referrerId)));
    const at = nowIso();
    for (const x of pending) Object.assign(x, { status: "paid", paidAt: at, note: "bulk pay", updatedAt: at });
    return c.json({ settledRows: pending.length, referrers: new Set(pending.map((x) => x.referrerId)).size, amountInr: money(pending.reduce((t, x) => t + Number(x.commissionInr), 0)) });
  });

  /* ---------------- banners (ADR-033) ---------------- */
  const bannerView = (b: MockBanner): Banner => ({ id: b.id, title: b.title, description: b.description, linkUrl: b.linkUrl, type: "popup", frequency: b.frequency, startsAt: b.startsAt, endsAt: b.endsAt, active: b.active, imageUrl: `/v1/banners/${b.id}/image?v=${new Date(b.updatedAt).getTime()}`, imageType: b.imageType, imageBytes: b.imageBytes, schedule: bannerSchedule(b, new Date()), createdAt: b.createdAt, updatedAt: b.updatedAt });
  const decodeImage = (dataUrl: string): { type: string; bytes: number } | string => {
    const m = /^data:(image\/[a-z]+);base64,(.*)$/i.exec(dataUrl);
    if (!m || !m[1] || !m[2]) return "Only image files are allowed";
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(m[1].toLowerCase())) return "Only PNG, JPEG, WebP or GIF images are allowed";
    const bytes = base64Bytes(m[2]);
    if (bytes > 5 * 1024 * 1024) return "Image must be 5 MB or smaller";
    return { type: m[1].toLowerCase(), bytes };
  };
  v1.get("/banners", (c) => c.json({ items: state.banners.map(bannerView).filter((b) => b.schedule === "showing") }));
  v1.get("/banners/:id/image", (c) => {
    const b = state.banners.find((x) => x.id === c.req.param("id"));
    if (!b) return err(c, 404, "NOT_FOUND", "Banner not found");
    const bytes = Uint8Array.from(atob(b.image.split(",")[1] ?? ""), (ch) => ch.charCodeAt(0));
    return new Response(bytes, { headers: { "content-type": b.imageType, "cache-control": "private, max-age=86400, immutable" } });
  });
  v1.get("/admin/banners", (c) => adminGate(c) ?? c.json({ items: [...state.banners].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(bannerView) }));
  v1.post("/admin/banners", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const body = await c.req.json<{ title?: string; description?: string; linkUrl?: string | null; frequency?: BannerFrequency; startsAt?: string | null; endsAt?: string | null; active?: boolean; image?: string }>();
    if (!body.title?.trim()) return err(c, 400, "VALIDATION", "Title is required");
    if (!body.image) return err(c, 400, "VALIDATION", "Image is required");
    if (body.linkUrl && !/^https?:\/\//i.test(body.linkUrl)) return err(c, 400, "VALIDATION", "link must start with http:// or https://");
    if (body.startsAt && body.endsAt && new Date(body.endsAt).getTime() <= new Date(body.startsAt).getTime()) return err(c, 400, "VALIDATION", "end must be after start");
    const img = decodeImage(body.image);
    if (typeof img === "string") return err(c, 400, "VALIDATION", img);
    const at = nowIso();
    const b: MockBanner = { id: id("bnr"), title: body.title.trim(), description: body.description ?? "", linkUrl: body.linkUrl ?? null, frequency: body.frequency ?? "once_per_day", startsAt: body.startsAt ?? null, endsAt: body.endsAt ?? null, active: body.active ?? true, image: body.image, imageType: img.type, imageBytes: img.bytes, createdAt: at, updatedAt: at };
    state.banners.push(b);
    return c.json(bannerView(b), 201);
  });
  v1.patch("/admin/banners/:id", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const b = state.banners.find((x) => x.id === c.req.param("id"));
    if (!b) return err(c, 404, "NOT_FOUND", "Banner not found");
    const body = await c.req.json<Partial<Pick<MockBanner, "title" | "description" | "linkUrl" | "frequency" | "startsAt" | "endsAt" | "active" | "image">>>();
    if (Object.keys(body).length === 0) return err(c, 400, "VALIDATION", "nothing to update");
    const startsAt = body.startsAt === undefined ? b.startsAt : body.startsAt;
    const endsAt = body.endsAt === undefined ? b.endsAt : body.endsAt;
    if (startsAt && endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) return err(c, 400, "VALIDATION", "end must be after start");
    if (body.image) {
      const img = decodeImage(body.image);
      if (typeof img === "string") return err(c, 400, "VALIDATION", img);
      Object.assign(b, { image: body.image, imageType: img.type, imageBytes: img.bytes });
    }
    const rest: Partial<MockBanner> = { ...body };
    delete rest.image;
    Object.assign(b, rest, { startsAt, endsAt, updatedAt: new Date(Date.now() + 1).toISOString() });
    return c.json(bannerView(b));
  });
  v1.delete("/admin/banners/:id", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const i = state.banners.findIndex((x) => x.id === c.req.param("id"));
    if (i < 0) return err(c, 404, "NOT_FOUND", "Banner not found");
    state.banners.splice(i, 1);
    return c.json({ deleted: true });
  });

  // ---- saved Autopilot strategies (ADR-141, ADR-142): the admin routes, with the API's own refusals ---------------
  const savedOf = (sid: string) => state.savedStrategies.find((x) => x.id === sid);
  const savedAudienceOk = (x: Pick<SavedStrategy, "audience" | "userIds" | "planIds">) => x.audience === "admins" || (x.audience === "users" ? x.userIds.length > 0 : x.planIds.length > 0);

  const savedDraft = (name: string, summary: string, definition: SavedStrategy["definition"], by: string, family?: { familyId: string; version: number }): SavedStrategy => {
    const sid = id("sv");
    const at = nowIso();
    return { id: sid, familyId: family?.familyId ?? sid, version: family?.version ?? 1, name, summary, definition, stage: "draft", audience: "admins", userIds: [], planIds: [], backtest: null, backtestAt: null, approval: null, traded: false, lossCapped: savedLossLimit(definition) === "limited", entryText: savedEntryText(definition), createdBy: by, createdAt: at, updatedAt: at, publishedAt: null, retiredAt: null };
  };
  v1.get("/admin/autopilot-strategies", (c) => adminGate(c) ?? c.json({ items: [...state.savedStrategies].reverse().map((x) => (x.stage === "paper" && x.approval !== null ? { ...x, liveRefusal: liveRefusal(x) } : x)) }));
  v1.post("/admin/autopilot-strategies", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const parsed = SavedStrategyCreate.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "VALIDATION", parsed.error.issues[0]!.message);
    const made = savedDraft(parsed.data.name, parsed.data.summary, parsed.data.definition, current(c)!.user.id);
    state.savedStrategies.push(made);
    return c.json(made, 201);
  });
  v1.patch("/admin/autopilot-strategies/:id", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const parsed = SavedStrategyPatch.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "VALIDATION", parsed.error.issues[0]!.message);
    const body = parsed.data;
    if (row.stage === "retired") return err(c, 409, "CONFLICT", SAVED_REFUSALS.retired);
    const unknownUser = body.userIds?.find((u) => ![...state.accounts.values()].some((a) => a.user.id === u));
    if (unknownUser !== undefined) return err(c, 400, "BAD_REQUEST", `${SAVED_REFUSALS.unknownUser}: ${unknownUser}`);
    const unknownPlan = body.planIds?.find((x) => !state.plans.some((pl) => pl.id === x));
    if (unknownPlan !== undefined) return err(c, 400, "BAD_REQUEST", `${SAVED_REFUSALS.unknownPlan}: ${unknownPlan}`);
    const resettled = body.definition !== undefined && stableJson(body.definition) !== stableJson(row.definition);
    // (figures typed back unchanged keep the mark of the run they came from, as the server keeps it)
    const untouched = body.backtest && !resettled && row.backtest?.run && stableJson(body.backtest) === stableJson({ ...row.backtest, run: undefined });
    const backtest = untouched ? row.backtest : body.backtest !== undefined ? body.backtest : resettled ? null : row.backtest;
    const at = nowIso();
    const next = { name: body.name ?? row.name, summary: body.summary ?? row.summary, audience: body.audience ?? row.audience, userIds: body.userIds ?? row.userIds, planIds: body.planIds ?? row.planIds, backtest, backtestAt: untouched ? row.backtestAt : body.backtest ? at : backtest ? row.backtestAt : null };
    if (resettled && row.traded) {
      const version = Math.max(...state.savedStrategies.filter((x) => x.familyId === row.familyId).map((x) => x.version)) + 1;
      const made: SavedStrategy = { ...savedDraft(next.name, next.summary, body.definition!, current(c)!.user.id, { familyId: row.familyId, version }), ...next, stage: backtest ? "backtested" : "draft" };
      state.savedStrategies.push(made);
      return c.json(made);
    }
    if (resettled) {
      Object.assign(row, next, { definition: body.definition!, lossCapped: savedLossLimit(body.definition!) === "limited", entryText: savedEntryText(body.definition!), stage: backtest ? "backtested" : "draft", publishedAt: null, approval: null, updatedAt: at });
      return c.json(row);
    }
    if (row.stage === "paper" && !backtest) return err(c, 409, "CONFLICT", SAVED_REFUSALS.needsBacktest);
    if (row.stage === "paper" && !savedAudienceOk(next)) return err(c, 409, "CONFLICT", SAVED_REFUSALS.needsAudience);
    // (an approval was given on the figures it saw: other figures end it, as on the server)
    Object.assign(row, next, { approval: stableJson(backtest) === stableJson(row.backtest) ? row.approval : null, stage: row.stage === "paper" ? "paper" : backtest ? "backtested" : "draft", updatedAt: at });
    return c.json(row);
  });
  v1.post("/admin/autopilot-strategies/:id/duplicate", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const made = savedDraft(`${row.name.slice(0, 53)} (copy)`, row.summary, row.definition, current(c)!.user.id);
    state.savedStrategies.push(made);
    return c.json(made, 201);
  });
  v1.post("/admin/autopilot-strategies/:id/publish", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (row.stage === "paper" || row.stage === "retired") return err(c, 409, "CONFLICT", SAVED_REFUSALS.notDraft);
    if (!row.backtest) return err(c, 409, "CONFLICT", SAVED_REFUSALS.needsBacktest);
    if (!savedAudienceOk(row)) return err(c, 409, "CONFLICT", SAVED_REFUSALS.needsAudience);
    const at = nowIso();
    for (const other of state.savedStrategies) if (other.familyId === row.familyId && other.stage === "paper") Object.assign(other, { stage: "retired", retiredAt: at, approval: null, updatedAt: at });
    Object.assign(row, { stage: "paper", publishedAt: at, approval: null, updatedAt: at });
    return c.json(row);
  });
  v1.post("/admin/autopilot-strategies/:id/retire", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (row.stage !== "paper") return err(c, 409, "CONFLICT", SAVED_REFUSALS.notPaper);
    const at = nowIso();
    Object.assign(row, { stage: "retired", retiredAt: at, approval: null, updatedAt: at });
    return c.json(row);
  });
  v1.delete("/admin/autopilot-strategies/:id", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (row.stage === "paper") return err(c, 409, "CONFLICT", SAVED_REFUSALS.onPaper);
    if (row.traded) return err(c, 409, "CONFLICT", SAVED_REFUSALS.traded);
    state.savedStrategies.splice(state.savedStrategies.indexOf(row), 1);
    return c.json({ deleted: true });
  });

  // The backtest in the app (ADR-144; HC-TR-289, HC-TR-290): a run starts, is "running" for a read or two, then is done
  // with three made-up trades. The refusals are the API's own.
  const backtestResult = (row: SavedStrategy): Pick<SavedBacktestRun, "figures" | "noEntry" | "barsJudged" | "barsSkipped" | "notes" | "trades"> => {
    const asset = row.definition.assets[0]!;
    const trade = (day: number, net: number, reason: string, kind: string): SavedBacktestTrade => ({
      asset, entryAt: `2026-11-${day}T16:00:00.000Z`, closedAt: `2026-11-${day + 1}T12:00:00.000Z`, expiry: `2026-11-${day + 1}`, spot: 84_000,
      legs: [{ kind: "put", side: "sell", strike: 82_400, lots: row.definition.lots, price: 61.5 }, { kind: "call", side: "sell", strike: 85_600, lots: row.definition.lots, price: 58 }],
      gross: net + 2.75, fees: 2.75, net, reason, events: [{ at: `2026-11-${day + 1}T12:00:00.000Z`, kind, pnl: net + 2.75 }], barsSkipped: 0,
    });
    return {
      figures: { mean: 6.5, per: row.definition.cadence === "daily" ? "day" : "trade", positivePct: 66.7, worst: -40.25, samples: 3, basis: "Backtest in the app: 10 to 13 Nov 2026 on 5-minute prices, the exchange's real fees" },
      noEntry: { "No expiry in its range on that day": 1 },
      barsJudged: 720,
      barsSkipped: 0,
      notes: ["Fills are at the mark price of the bar: no spread is counted.", "The strikes on offer at an entry are the ones recorded at the last settlement before it, with the ones beyond its ends that the exchange was pricing at the entry."],
      trades: [trade(10, 30.5, "expired", "settled"), trade(11, -40.25, "stopped", "leg_stop"), trade(12, 29.25, "expired", "settled")],
    };
  };
  const runsFor = (row: SavedStrategy): SavedBacktestRun[] =>
    state.savedBacktests.filter((b) => b.run.strategyId === row.id).map((b) => ({ ...b.run, current: b.tested === JSON.stringify(row.definition) })).reverse();
  v1.get("/admin/autopilot-strategies/:id/backtests", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    for (const b of state.savedBacktests) {
      if (b.run.strategyId !== row.id || b.run.status !== "running") continue;
      b.reads += 1;
      b.run = b.reads > state.savedBacktestReads ? { ...b.run, ...backtestResult(row), ...(b.asked ? {} : { from: "2026-11-10", to: "2026-11-13" }), status: "done", progress: { done: 4, total: 4 }, finishedAt: nowIso() } : { ...b.run, progress: { done: Math.min(3, b.reads), total: 4 } };
    }
    return c.json({ items: runsFor(row) });
  });
  v1.post("/admin/autopilot-strategies/:id/backtests", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const parsed = SavedBacktestStart.safeParse(await c.req.json());
    if (!parsed.success) return err(c, 400, "VALIDATION", parsed.error.issues[0]!.message);
    if (!state.savedBacktestSource) return err(c, 503, "UNAVAILABLE", "The exchange's price history is not available on this server");
    if (row.definition.conditions?.ivRank) return err(c, 409, "CONFLICT", "It enters on a volatility rank, which the recorded history cannot judge far enough back. Enter its backtest figures by hand.");
    if (state.savedBacktests.some((b) => b.run.strategyId === row.id && b.run.status === "running")) return err(c, 409, "CONFLICT", SAVED_REFUSALS.backtestRunning);
    const run: SavedBacktestRun = { id: id("bt"), strategyId: row.id, status: "running", progress: { done: 0, total: 0 }, from: parsed.data.from ?? nowIso().slice(0, 10), to: parsed.data.to ?? nowIso().slice(0, 10), resolution: row.definition.cadence === "daily" && row.definition.maxDte <= 3 ? "5m" : "1h", figures: null, noEntry: {}, barsJudged: 0, barsSkipped: 0, notes: [], trades: [], error: null, current: true, createdAt: nowIso(), finishedAt: null };
    state.savedBacktests.push({ run, tested: JSON.stringify(row.definition), reads: 0, asked: parsed.data.from !== undefined || parsed.data.to !== undefined });
    return c.json(run, 202);
  });
  v1.post("/admin/autopilot-strategies/:id/backtests/:run/use", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const run = runsFor(row).find((r) => r.id === c.req.param("run") && r.status === "done");
    if (!run) return err(c, 404, "NOT_FOUND", "Finished backtest not found");
    if (!run.figures) return err(c, 409, "CONFLICT", SAVED_REFUSALS.backtestEmpty);
    if (row.stage === "retired") return err(c, 409, "CONFLICT", SAVED_REFUSALS.retired);
    if (!run.current) return err(c, 409, "CONFLICT", SAVED_REFUSALS.backtestStale);
    const at = nowIso();
    Object.assign(row, { backtest: { ...run.figures, run: { id: run.id, from: run.from, to: run.to, resolution: run.resolution, notes: run.notes } }, backtestAt: at, stage: row.stage === "paper" ? "paper" : "backtested", updatedAt: at });
    return c.json(row);
  });

  // Approval for live (ADR-145; HC-TR-294): the checks are the schema package's own, on the record a test gave the
  // strategy. The refusals and their order are the API's. Nothing here is live: the row stays on paper.
  const paperOf = (row: SavedStrategy): Pick<SavedApprovalView, "record" | "trades" | "skips"> =>
    state.savedPaper[row.id] ?? { record: { since: row.publishedAt, publishedDays: 0, firstEntryAt: null, lastEntryAt: null, days: 0, accounts: 0, open: 0, closed: 0, wins: 0, grossUsd: "0.00", feesUsd: "0.00", netUsd: "0.00", worstNetUsd: null, skipLines: 0, logDays: 90 }, trades: [], skips: {} };
  const approver = (c: Context): boolean => state.savedApprovers.includes(current(c)!.user.id);
  v1.get("/admin/autopilot-strategies/:id/approval", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    const paper = paperOf(row);
    const checks = savedApprovalChecks(row, paper.record);
    const view: SavedApprovalView = { strategyId: row.id, ...paper, checks, approvable: row.stage === "paper" && checks.every((k) => k.pass || !k.blocking), mayApprove: approver(c), approval: row.stage === "paper" ? row.approval : null };
    return c.json(view);
  });
  v1.post("/admin/autopilot-strategies/:id/approve", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    if (!SavedApprove.safeParse(await c.req.json().catch(() => null)).success) return err(c, 400, "VALIDATION", "Confirm that you have read its trades");
    const refused = secondFactorRefusal(c);
    if (refused) return refused;
    if (!approver(c)) return err(c, 403, "FORBIDDEN", SAVED_REFUSALS.notApprover);
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (row.stage !== "paper") return err(c, 409, "CONFLICT", SAVED_REFUSALS.approveNotPaper);
    if (row.approval) return err(c, 409, "CONFLICT", SAVED_REFUSALS.approveTwice);
    const { record } = paperOf(row);
    const failed = savedApprovalChecks(row, record).filter((k) => k.blocking && !k.pass);
    if (failed.length > 0 || !row.backtest) return err(c, 409, "CONFLICT", `${SAVED_REFUSALS.approveChecks}: ${failed.map((k) => k.label.toLowerCase()).join("; ")}`);
    const approval: SavedApproval = { by: current(c)!.user.id, byName: current(c)!.user.name, at: nowIso(), record, backtest: row.backtest };
    Object.assign(row, { approval, updatedAt: approval.at });
    return c.json(row);
  });
  v1.post("/admin/autopilot-strategies/:id/withdraw-approval", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const refused = secondFactorRefusal(c);
    if (refused) return refused;
    if (!approver(c)) return err(c, 403, "FORBIDDEN", SAVED_REFUSALS.notApprover);
    const row = savedOf(c.req.param("id"));
    if (!row) return err(c, 404, "NOT_FOUND", "Strategy not found");
    if (row.stage !== "paper" || !row.approval) return err(c, 409, "CONFLICT", SAVED_REFUSALS.notApproved);
    Object.assign(row, { approval: null, updatedAt: nowIso() });
    return c.json(row);
  });

  /* ---------------- coupons, checkout, payments (ADR-034) ---------------- */
  const nextInvoiceNo = () => invoiceNumber(new Date().getUTCFullYear(), state.payments.filter((p) => p.invoiceNo).length + 1);
  const userUses = (acc: Account, couponId: string) => state.payments.filter((p) => p.userId === acc.user.id && p.couponId === couponId && p.status === "paid").length;
  const couponReason = (acc: Account, cp: Coupon, plan: Plan, interval: BillingInterval): CouponReason | null => {
    const now = Date.now();
    const pr = plan.intervals[interval];
    const discounted = pr.discountPriceInr === null ? Number(pr.priceInr) : Number(pr.discountPriceInr);
    if (!cp.active) return "inactive";
    if (cp.startsAt && new Date(cp.startsAt).getTime() > now) return "not_started";
    if (cp.endsAt && new Date(cp.endsAt).getTime() < now) return "expired";
    if (cp.maxUses !== null && cp.usedCount >= cp.maxUses) return "exhausted";
    if (cp.scope === "community" && !cp.assignedUserIds.includes(acc.user.id)) return "not_assigned";
    if (!cp.planIds.includes(plan.id)) return "wrong_plan";
    if (!cp.intervals.includes(interval)) return "wrong_interval";
    if (discounted < Number(cp.minOrderInr)) return "below_minimum";
    if (userUses(acc, cp.id) >= cp.perUserLimit) return "per_user_limit";
    return null;
  };
  const toAvailable = (cp: Coupon, reason: CouponReason | null): AvailableCoupon => ({ code: cp.code, description: cp.description, discountType: cp.discountType, discountValue: cp.discountValue, minOrderInr: cp.minOrderInr, endsAt: cp.endsAt, scope: cp.scope, reason });
  const resolveCoupon = (acc: Account, code: string, plan: Plan, interval: BillingInterval): { coupon: Coupon | null; reason: CouponReason | null } => {
    const cp = state.coupons.find((x) => x.code === code.trim().toUpperCase());
    if (!cp) return { coupon: null, reason: "unknown" };
    return { coupon: cp, reason: couponReason(acc, cp, plan, interval) };
  };
  const stripPayment = (p: (typeof state.payments)[number]): Payment => ({ id: p.id, at: p.at, planId: p.planId, planName: p.planName, interval: p.interval, listInr: p.listInr, planDiscountInr: p.planDiscountInr, couponCode: p.couponCode, couponDiscountInr: p.couponDiscountInr, taxInr: p.taxInr, amountInr: p.amountInr, method: p.method, status: p.status, orderId: p.orderId, razorpayPaymentId: p.razorpayPaymentId, failureReason: p.failureReason, invoiceNo: p.invoiceNo });
  v1.get("/coupons", (c) => {
    const acc = current(c)!;
    const plan = planOf(c.req.query("planId") ?? "");
    const interval = (c.req.query("interval") ?? "monthly") as BillingInterval;
    if (!plan || !plan.active) return err(c, 404, "NOT_FOUND", "Plan not found");
    const items = state.coupons.filter((cp) => cp.active && (cp.scope === "public" || cp.assignedUserIds.includes(acc.user.id))).map((cp) => toAvailable(cp, couponReason(acc, cp, plan, interval)));
    return c.json({ items, breakdown: breakdownFor(plan.intervals[interval]) });
  });
  v1.post("/coupons/quote", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ code: string; planId: string; interval: BillingInterval }>();
    const plan = planOf(body.planId);
    if (!plan || !plan.active) return err(c, 404, "NOT_FOUND", "Plan not found");
    const r = resolveCoupon(acc, body.code, plan, body.interval);
    if (r.reason) return c.json({ coupon: r.coupon ? toAvailable(r.coupon, r.reason) : { code: body.code.toUpperCase(), description: "", discountType: "percent", discountValue: "0", minOrderInr: "0", endsAt: null, scope: "public", reason: r.reason }, breakdown: breakdownFor(plan.intervals[body.interval]) });
    return c.json({ coupon: toAvailable(r.coupon!, null), breakdown: breakdownFor(plan.intervals[body.interval], r.coupon) });
  });
  v1.post("/checkout", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ planId: string; interval: BillingInterval; couponCode?: string }>();
    if (!acc.active) return err(c, 403, "FORBIDDEN", "Your account has been deactivated. Contact support.");
    const plan = planOf(body.planId);
    if (!plan || !plan.active) return err(c, 404, "NOT_FOUND", "Plan not found");
    let coupon: Coupon | null = null;
    if (body.couponCode) {
      const r = resolveCoupon(acc, body.couponCode, plan, body.interval);
      if (r.reason) return err(c, 400, "VALIDATION", `Coupon ${body.couponCode.toUpperCase()}: ${r.reason.replace(/_/g, " ")}`);
      coupon = r.coupon;
    }
    const bd = breakdownFor(plan.intervals[body.interval], coupon);
    if (Number(bd.total) <= 0) return err(c, 400, "VALIDATION", "This order costs ₹0; use Activate");
    const cur = activeSub(acc);
    if (cur && cur.planId === plan.id && cur.interval === body.interval) return err(c, 409, "CONFLICT", `You are already on ${plan.name} · ${body.interval}`);
    const paymentId = id("pay");
    const orderId = id("order_mock");
    state.payments.unshift({ id: paymentId, userId: acc.user.id, couponId: coupon?.id ?? null, at: nowIso(), planId: plan.id, planName: plan.name, interval: body.interval, listInr: bd.list, planDiscountInr: bd.planDiscount, couponCode: coupon?.code ?? null, couponDiscountInr: bd.couponDiscount, taxInr: bd.tax, amountInr: bd.total, method: null, status: "pending", orderId, razorpayPaymentId: null, failureReason: null, invoiceNo: null });
    return c.json({ mode: state.checkoutMode, paymentId, orderId, keyId: "rzp_test_mock", amountPaise: toPaise(bd.total), currency: "INR", name: "HapieCoin", description: `Subscription · ${plan.name} · ${body.interval}`, prefill: { name: acc.user.name, email: acc.user.email, ...(acc.user.mobile ? { contact: acc.user.mobile } : {}) }, breakdown: bd }, 201);
  });
  v1.post("/checkout/confirm", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }>();
    const p = state.payments.find((x) => x.orderId === body.razorpay_order_id && x.userId === acc.user.id);
    if (!p) return err(c, 404, "NOT_FOUND", "Payment not found");
    if (body.razorpay_signature !== "mock-sig") return err(c, 400, "VALIDATION", "Payment signature does not match; contact support if you were charged");
    if (p.status === "paid") return c.json({ payment: stripPayment(p), activated: false });
    const plan = planOf(p.planId ?? "")!;
    if (acc.subscription) acc.pastSubscriptions.push({ ...acc.subscription });
    const at = nowIso();
    acc.subscription = { id: id("sub"), planId: plan.id, interval: p.interval, startsAt: at, expiresAt: new Date(Date.now() + INTERVAL_MONTHS[p.interval] * 30 * 86_400_000).toISOString(), priceInr: p.listInr, paidInr: p.amountInr };
    acc.seededBanner = false;
    acc.plan = planStateOf(acc);
    recordCommission(acc);
    const coupon = p.couponId ? state.coupons.find((x) => x.id === p.couponId) : undefined;
    if (coupon) coupon.usedCount += 1;
    Object.assign(p, { status: "paid", at, method: body.razorpay_payment_id.includes("card") ? "card" : "upi", razorpayPaymentId: body.razorpay_payment_id, invoiceNo: nextInvoiceNo(), failureReason: null });
    return c.json({ payment: stripPayment(p), activated: true });
  });
  v1.post("/checkout/cancel", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ orderId: string; reason?: string }>();
    const p = state.payments.find((x) => x.orderId === body.orderId && x.userId === acc.user.id);
    if (!p) return err(c, 404, "NOT_FOUND", "Payment not found");
    if (p.status === "pending") Object.assign(p, { status: "failed", failureReason: body.reason ?? "Cancelled by the user" });
    return c.json(stripPayment(p));
  });
  v1.get("/payments", (c) => {
    const acc = current(c)!;
    const status = c.req.query("status") ?? "all";
    const page = Number(c.req.query("page") ?? "1");
    const all = state.payments.filter((p) => p.userId === acc.user.id);
    const rows = status === "all" ? all : all.filter((p) => p.status === status);
    return c.json({ items: rows.slice((page - 1) * 5, page * 5).map(stripPayment), total: rows.length, page, pageSize: 5, counts: { all: all.length, paid: all.filter((p) => p.status === "paid").length, pending: all.filter((p) => p.status === "pending").length, failed: all.filter((p) => p.status === "failed").length } });
  });
  v1.get("/payments/:id/invoice", (c) => {
    const acc = current(c)!;
    const p = state.payments.find((x) => x.id === c.req.param("id") && x.userId === acc.user.id);
    if (!p || p.status !== "paid" || !p.invoiceNo) return err(c, 404, "NOT_FOUND", "Invoice not found");
    const taxable = (Math.round((Number(p.amountInr) - Number(p.taxInr)) * 100) / 100).toFixed(2);
    const half = (Math.round(Number(p.taxInr) * 100) / 2 / 100).toFixed(2);
    const sub = acc.subscription;
    return c.json({ no: p.invoiceNo, issuedAt: p.at, seller: { name: "HapieCoin", address: "Address on file · India", gstin: "GSTIN pending", email: "billing@hapiecoin.com" }, billedTo: { name: acc.user.name, email: acc.user.email, mobile: acc.user.mobile ?? null }, period: { from: sub?.startsAt ?? p.at, to: sub?.expiresAt ?? null }, lines: { description: `${p.planName} plan · ${p.interval}`, listInr: p.listInr, planDiscountInr: p.planDiscountInr, couponCode: p.couponCode, couponDiscountInr: p.couponDiscountInr, taxableInr: taxable, cgstInr: half, sgstInr: (Math.round((Number(p.taxInr) - Number(half)) * 100) / 100).toFixed(2), totalInr: p.amountInr }, payment: { method: p.method, razorpayPaymentId: p.razorpayPaymentId, paidAt: p.at } });
  });
  /* ---------------- promotional emails (ADR-035) ---------------- */
  const recipientStatus = (acc: Account): "active" | "free" | "expired" => {
    const r = adminRow(acc);
    if (r.planName === null) return "free";
    if (r.expiresAt !== null && new Date(r.expiresAt).getTime() <= Date.now()) return "expired";
    return "active";
  };
  const placeholderValues = (acc: Account) => {
    const r = adminRow(acc);
    return { name: acc.user.name, email: acc.user.email, plan: r.planName ?? "Free", expiry: r.expiresAt ? new Date(r.expiresAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "no end date" };
  };
  const campaignPub = (cp: (typeof state.campaigns)[number]): Campaign => ({ id: cp.id, subject: cp.subject, message: cp.message, segment: cp.segment, sentAt: cp.sentAt, sentBy: cp.sentBy, recipients: cp.recipients, delivered: cp.delivered, failed: cp.failed });
  v1.get("/admin/emails/recipients", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const q = (c.req.query("q") ?? "").toLowerCase();
    const segment = (c.req.query("segment") ?? "all") as EmailSegment;
    const items = [...state.accounts.values()]
      .filter((a) => a.active && (!q || a.user.name.toLowerCase().includes(q) || a.user.email.toLowerCase().includes(q)))
      .map((a) => ({ acc: a, status: recipientStatus(a), row: adminRow(a) }))
      .filter(({ status, row }) => segment === "all" || (segment === "expired" ? status === "expired" : segment === "free" ? status === "free" || (status === "active" && row.planName === "Free") : status === "active" && row.planName !== "Free"))
      .sort((a, b) => a.acc.user.name.localeCompare(b.acc.user.name))
      .map(({ acc, status, row }) => ({ id: acc.user.id, name: acc.user.name, email: acc.user.email, status, planName: row.planName, expiresAt: row.expiresAt }));
    return c.json({ items: items.slice(0, 200), total: items.length, capped: items.length > 200 });
  });
  v1.post("/admin/emails/send", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const me = current(c)!;
    const body = await c.req.json<{ userIds: string[]; subject: string; message: string; segment?: EmailSegment }>();
    if (!body.userIds?.length || !body.subject?.trim() || !body.message?.trim()) return err(c, 400, "VALIDATION", "recipients, subject and message are required");
    const targets = [...state.accounts.values()].filter((a) => a.active && body.userIds.includes(a.user.id));
    if (targets.length === 0) return err(c, 400, "VALIDATION", "None of the selected users can be emailed");
    const at = nowIso();
    const rows: CampaignRecipient[] = targets.map((a, i) => ({ userId: a.user.id, name: a.user.name, email: a.user.email, status: (i + 1) % 7 === 0 ? "failed" : "sent", sentAt: at, error: (i + 1) % 7 === 0 ? `550 mailbox unavailable: ${a.user.email}` : null }));
    for (const a of targets) void renderTemplate(body.message, placeholderValues(a)); // the API renders per recipient; the mock only proves the values exist
    const delivered = rows.filter((r) => r.status === "sent").length;
    const campaign: Campaign & { rows: CampaignRecipient[] } = { id: id("cmp"), subject: body.subject.trim(), message: body.message.trim(), segment: body.segment ?? "all", sentAt: at, sentBy: me.user.name, recipients: rows.length, delivered, failed: rows.length - delivered, rows };
    state.campaigns.unshift(campaign);
    return c.json({ campaign: campaignPub(campaign) }, 201);
  });
  v1.post("/admin/emails/test", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const me = current(c)!;
    const body = await c.req.json<{ subject: string; message: string }>();
    if (!body.subject?.trim() || !body.message?.trim()) return err(c, 400, "VALIDATION", "subject and message are required");
    return c.json({ email: me.user.email, subject: renderTemplate(body.subject, placeholderValues(me)) });
  });
  v1.get("/admin/emails/campaigns", (c) => adminGate(c) ?? c.json({ items: state.campaigns.map(campaignPub) }));
  v1.get("/admin/emails/campaigns/:id", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const cp = state.campaigns.find((x) => x.id === c.req.param("id"));
    if (!cp) return err(c, 404, "NOT_FOUND", "Campaign not found");
    return c.json({ campaign: campaignPub(cp), recipients: cp.rows });
  });
  v1.get("/admin/coupons", (c) => adminGate(c) ?? c.json({ items: [...state.coupons] }));
  const couponBody = (b: Partial<Coupon>): string | null => {
    if (!b.code || !/^[A-Z0-9_-]{3,24}$/.test(b.code.toUpperCase())) return "3–24 letters, digits, _ or -";
    if (!b.planIds || b.planIds.length === 0) return "pick at least one plan";
    if (b.discountType === "percent" && !(Number(b.discountValue) > 0 && Number(b.discountValue) <= 100)) return "percent must be 1–100";
    if (b.discountType === "fixed" && !(Number(b.discountValue) > 0)) return "fixed must be above 0";
    if (b.startsAt && b.endsAt && new Date(b.endsAt).getTime() <= new Date(b.startsAt).getTime()) return "end must be after start";
    return null;
  };
  v1.post("/admin/coupons", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const body = await c.req.json<Partial<Coupon>>();
    const bad = couponBody(body);
    if (bad) return err(c, 400, "VALIDATION", bad);
    const code = body.code!.trim().toUpperCase();
    if (state.coupons.some((x) => x.code === code)) return err(c, 409, "CONFLICT", `Coupon ${code} already exists`);
    const at = nowIso();
    const cp: Coupon = { id: id("cpn"), code, description: body.description ?? "", discountType: body.discountType ?? "percent", discountValue: body.discountValue ?? "0", minOrderInr: body.minOrderInr ?? "0", maxUses: body.maxUses ?? null, usedCount: 0, perUserLimit: body.perUserLimit ?? 1, startsAt: body.startsAt ?? null, endsAt: body.endsAt ?? null, scope: body.scope ?? "public", planIds: body.planIds ?? [], intervals: body.intervals ?? ["monthly", "quarterly", "yearly"], assignedUserIds: body.assignedUserIds ?? [], active: body.active ?? true, createdAt: at, updatedAt: at };
    state.coupons.unshift(cp);
    return c.json(cp, 201);
  });
  v1.put("/admin/coupons/:id", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const cp = state.coupons.find((x) => x.id === c.req.param("id"));
    if (!cp) return err(c, 404, "NOT_FOUND", "Coupon not found");
    const body = await c.req.json<Partial<Coupon>>();
    const bad = couponBody(body);
    if (bad) return err(c, 400, "VALIDATION", bad);
    const code = body.code!.trim().toUpperCase();
    if (state.coupons.some((x) => x.code === code && x.id !== cp.id)) return err(c, 409, "CONFLICT", `Coupon ${code} already exists`);
    Object.assign(cp, body, { code, updatedAt: nowIso() });
    return c.json(cp);
  });
  v1.patch("/admin/coupons/:id", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const cp = state.coupons.find((x) => x.id === c.req.param("id"));
    if (!cp) return err(c, 404, "NOT_FOUND", "Coupon not found");
    const body = await c.req.json<{ active: boolean }>();
    Object.assign(cp, { active: body.active, updatedAt: nowIso() });
    return c.json(cp);
  });
  v1.delete("/admin/coupons/:id", (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const i = state.coupons.findIndex((x) => x.id === c.req.param("id"));
    if (i < 0) return err(c, 404, "NOT_FOUND", "Coupon not found");
    state.coupons.splice(i, 1);
    return c.json({ deleted: true });
  });
  v1.post("/admin/coupons/bulk", async (c) => {
    const denied = adminGate(c);
    if (denied) return denied;
    const body = await c.req.json<{ ids: string[]; action: "activate" | "deactivate" | "delete" }>();
    let updated = 0;
    if (body.action === "delete") {
      const before = state.coupons.length;
      for (let i = state.coupons.length - 1; i >= 0; i -= 1) if (body.ids.includes(state.coupons[i]!.id)) state.coupons.splice(i, 1);
      updated = before - state.coupons.length;
    } else for (const cp of state.coupons) if (body.ids.includes(cp.id)) { cp.active = body.action === "activate"; updated += 1; }
    return c.json({ updated });
  });

  v1.post("/subscription/activate", async (c) => {
    const acc = current(c)!;
    const body = await c.req.json<{ planId: string; interval: BillingInterval; couponCode?: string }>();
    if (!acc.active) return err(c, 403, "FORBIDDEN", "Your account has been deactivated. Contact support.");
    const plan = planOf(body.planId);
    if (!plan || !plan.active) return err(c, 404, "NOT_FOUND", "Plan not found");
    const pricing = plan.intervals[body.interval];
    let coupon: Coupon | null = null;
    if (body.couponCode) {
      const r = resolveCoupon(acc, body.couponCode, plan, body.interval);
      if (r.reason) return err(c, 400, "VALIDATION", `Coupon ${body.couponCode.toUpperCase()}: ${r.reason.replace(/_/g, " ")}`);
      coupon = r.coupon;
    }
    const total = Number(breakdownFor(pricing, coupon).total);
    if (total > 0) return err(c, 402, "PAYMENT_REQUIRED", `${plan.name} · ${body.interval} costs ₹${total.toFixed(2)}; pay with Razorpay`);
    const cur = activeSub(acc);
    if (cur && cur.planId === plan.id && cur.interval === body.interval) return err(c, 409, "CONFLICT", `You are already on ${plan.name} · ${body.interval}`);
    const startsAt = nowIso();
    acc.subscription = { id: id("sub"), planId: plan.id, interval: body.interval, startsAt, expiresAt: Number(pricing.priceInr) === 0 ? null : new Date(Date.now() + INTERVAL_MONTHS[body.interval] * 30 * 86_400_000).toISOString(), priceInr: pricing.priceInr, paidInr: "0" };
    acc.seededBanner = false; // the catalogue subscription now drives the banner
    acc.plan = planStateOf(acc);
    recordCommission(acc);
    const bd = breakdownFor(pricing, coupon);
    state.payments.unshift({ id: id("pay"), userId: acc.user.id, couponId: coupon?.id ?? null, at: startsAt, planId: plan.id, planName: plan.name, interval: body.interval, listInr: bd.list, planDiscountInr: bd.planDiscount, couponCode: coupon?.code ?? null, couponDiscountInr: bd.couponDiscount, taxInr: bd.tax, amountInr: bd.total, method: coupon ? "coupon" : "free", status: "paid", orderId: null, razorpayPaymentId: null, failureReason: null, invoiceNo: Number(bd.list) > 0 ? nextInvoiceNo() : null });
    if (coupon) coupon.usedCount += 1;
    return c.json(subscriptionView(acc));
  });
  const adminOnly = (c: Context): Response | null => (current(c)!.user.role === "admin" ? null : err(c, 403, "FORBIDDEN", "Admin only"));
  /** ADR-163: a plan names built-in strategies only; an id it already holds may stay. */
  const notBuiltIn = (ids: readonly string[] | null | undefined, held: readonly string[] | null | undefined): string | undefined => ids?.find((x) => !AUTOPILOT_PLAYBOOKS.some((p) => p.id === x) && !(held ?? []).includes(x));
  v1.get("/admin/plans", (c) => adminOnly(c) ?? c.json({ items: [...state.plans].sort((a, b) => a.sortOrder - b.sortOrder) }));
  v1.post("/admin/plans", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const body = await c.req.json<Omit<Plan, "id" | "createdAt" | "updatedAt">>();
    if (!body.name) return err(c, 400, "VALIDATION", "Plan name is required");
    if (state.plans.some((p) => p.name.toLowerCase() === body.name.toLowerCase())) return err(c, 409, "CONFLICT", `A plan named ${body.name} already exists`);
    const at = nowIso();
    const stranger = notBuiltIn(body.autopilotPlaybookIds, null);
    if (stranger !== undefined) return err(c, 400, "BAD_REQUEST", `${stranger} is not a built-in Autopilot strategy`);
    const plan: Plan = { id: id("pln"), ...body, createdAt: at, updatedAt: at };
    state.plans.push(plan);
    return c.json(plan, 201);
  });
  v1.patch("/admin/plans/:id", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const plan = planOf(c.req.param("id"));
    if (!plan) return err(c, 404, "NOT_FOUND", "Plan not found");
    const body = await c.req.json<Partial<Plan>>();
    const stranger = notBuiltIn(body.autopilotPlaybookIds, plan.autopilotPlaybookIds);
    if (stranger !== undefined) return err(c, 400, "BAD_REQUEST", `${stranger} is not a built-in Autopilot strategy`);
    Object.assign(plan, body, { updatedAt: nowIso() });
    return c.json(plan);
  });
  v1.post("/admin/plans/bulk", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const body = await c.req.json<{ ids: string[]; active: boolean }>();
    const items = state.plans.filter((p) => body.ids.includes(p.id));
    for (const p of items) Object.assign(p, { active: body.active, updatedAt: nowIso() });
    return c.json({ items });
  });
  const linked = (mid: string) => state.plans.filter((p) => p.menuItemIds.includes(mid)).length;
  v1.get("/admin/menu-items", (c) => adminOnly(c) ?? c.json({ items: state.menuItems.map((m) => ({ ...m, linkedPlans: linked(m.id) })) }));
  v1.post("/admin/menu-items", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const body = await c.req.json<{ displayName: string; category: string; priceInr: string; active?: boolean }>();
    if (!body.displayName) return err(c, 400, "VALIDATION", "Display Name is required");
    const at = nowIso();
    const item: MenuItem = { id: id("mnu"), displayName: body.displayName, category: body.category, priceInr: body.priceInr, active: body.active ?? true, linkedPlans: 0, createdAt: at, updatedAt: at };
    state.menuItems.push(item);
    return c.json(item, 201);
  });
  v1.patch("/admin/menu-items/:id", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const item = state.menuItems.find((m) => m.id === c.req.param("id"));
    if (!item) return err(c, 404, "NOT_FOUND", "Menu item not found");
    Object.assign(item, await c.req.json<Partial<MenuItem>>(), { updatedAt: nowIso() });
    return c.json({ ...item, linkedPlans: linked(item.id) });
  });
  v1.post("/admin/menu-items/bulk", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const body = await c.req.json<{ ids: string[]; active: boolean }>();
    const items = state.menuItems.filter((m) => body.ids.includes(m.id));
    for (const m of items) Object.assign(m, { active: body.active, updatedAt: nowIso() });
    return c.json({ items: items.map((m) => ({ ...m, linkedPlans: linked(m.id) })) });
  });
  const adminRow = (acc: Account) => {
    const sub = activeSub(acc);
    const plan = sub ? planOf(sub.planId) : undefined;
    return {
      id: acc.user.id,
      email: acc.user.email,
      name: acc.user.name,
      role: acc.user.role,
      active: acc.active,
      planName: plan?.name ?? (acc.plan.planName ?? null),
      planId: sub?.planId ?? null,
      interval: sub?.interval ?? null,
      startsAt: sub?.startsAt ?? null,
      expiresAt: sub?.expiresAt ?? acc.plan.expiresAt ?? null,
      validityDays: sub && sub.expiresAt ? Math.max(1, Math.round((new Date(sub.expiresAt).getTime() - new Date(sub.startsAt).getTime()) / 86_400_000)) : null,
      referrals: [...state.accounts.values()].filter((a) => a.referredBy === acc.user.referralCode).length,
      commissionPct: acc.commissionPct,
      limitOverrides: acc.limitOverrides,
      lotSizes: acc.settings.lotSizes,
      createdAt: acc.user.createdAt,
      mobile: acc.user.mobile ?? null,
      referralCode: acc.user.referralCode,
      paidInr: money([...acc.pastSubscriptions, ...(acc.subscription ? [acc.subscription] : [])].reduce((t, s) => t + Number(s.paidInr), 0)),
      lastLoginAt: acc.lastLoginAt,
      twoFactorEnabled: acc.twoFactor?.enabled === true, // ADR-086
    };
  };
  const accByUserId = (uid: string) => [...state.accounts.values()].find((a) => a.user.id === uid);
  const rowStatus = (r: ReturnType<typeof adminRow>, status: string) => {
    if (status === "all") return true;
    if (status === "deactivated") return !r.active;
    if (status === "free") return r.planName === null;
    if (status === "active") return r.planName !== null && (r.expiresAt === null || new Date(r.expiresAt).getTime() > Date.now());
    return r.planName !== null && r.expiresAt !== null && new Date(r.expiresAt).getTime() <= Date.now();
  };
  /** Comped plan change (ADR-032): the current subscription moves to history, the new one starts now at ₹0. */
  const setPlanFor = (acc: Account, plan: Plan, interval: BillingInterval) => {
    if (acc.subscription) acc.pastSubscriptions.push({ ...acc.subscription });
    const pricing = plan.intervals[interval];
    acc.subscription = { id: id("sub"), planId: plan.id, interval, startsAt: nowIso(), expiresAt: Number(pricing.priceInr) === 0 ? null : new Date(Date.now() + INTERVAL_MONTHS[interval] * 30 * 86_400_000).toISOString(), priceInr: pricing.priceInr, paidInr: "0" };
    acc.seededBanner = false;
    acc.plan = planStateOf(acc);
    recordCommission(acc);
  };
  const subView = (s: MockSubscription, active: boolean) => ({
    id: s.id,
    planId: s.planId,
    planName: planOf(s.planId)?.name ?? "",
    interval: s.interval,
    status: active ? (s.expiresAt !== null && new Date(s.expiresAt).getTime() <= Date.now() ? "expired" : "active") : "cancelled",
    startsAt: s.startsAt,
    expiresAt: s.expiresAt,
    validityDays: s.expiresAt ? Math.max(1, Math.round((new Date(s.expiresAt).getTime() - new Date(s.startsAt).getTime()) / 86_400_000)) : null,
    daysLeft: active && s.expiresAt ? Math.max(0, Math.round((new Date(s.expiresAt).getTime() - Date.now()) / 86_400_000)) : null,
    priceInr: s.priceInr,
    paidInr: s.paidInr,
  });
  v1.get("/admin/users/:id", (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const acc = accByUserId(c.req.param("id"));
    if (!acc) return err(c, 404, "NOT_FOUND", "User not found");
    const sub = activeSub(acc);
    const plan = sub ? planOf(sub.planId) : state.plans.find((p) => Number(p.intervals.monthly.priceInr) === 0);
    const latest = latestByReferred(acc.user.id);
    const all = state.commissions.filter((x) => x.referrerId === acc.user.id);
    const referred = referredOf(acc);
    return c.json({
      user: adminRow(acc),
      subscription: sub ? subView(sub, true) : null,
      subscriptions: [...(acc.subscription ? [subView(acc.subscription, true)] : []), ...[...acc.pastSubscriptions].reverse().map((s) => subView(s, false))],
      planDefaults: { planName: plan?.name ?? "Free", limits: plan?.intervals[sub?.interval ?? "monthly"].limits ?? {} },
      referrals: { code: acc.user.referralCode, commissionPct: acc.commissionPct, count: referred.length, earnedInr: money(sumOf(all, "paid") + sumOf(all, "pending")), paidInr: money(sumOf(all, "paid")), pendingInr: money(sumOf(all, "pending")), rows: referred.map((u) => referralRow(u, latest.get(u.user.id))) },
      history: acc.history,
    });
  });
  v1.post("/admin/users/:id/plan", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const acc = accByUserId(c.req.param("id"));
    if (!acc) return err(c, 404, "NOT_FOUND", "User not found");
    const body = await c.req.json<{ planId: string; interval: BillingInterval; note?: string }>();
    const plan = planOf(body.planId);
    if (!plan || !plan.active) return err(c, 404, "NOT_FOUND", "Plan not found");
    setPlanFor(acc, plan, body.interval);
    acc.history.unshift({ id: acc.history.length + 1, action: "admin.user.set_plan", target: `user:${acc.user.id}`, actorId: current(c)!.user.id, actorEmail: current(c)!.user.email, at: nowIso(), after: { planName: plan.name, interval: body.interval, paidInr: "0", note: body.note ?? null } });
    return c.json(adminRow(acc));
  });
  v1.post("/admin/users/bulk-plan", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const body = await c.req.json<{ ids: string[]; planId: string; interval: BillingInterval }>();
    const plan = planOf(body.planId);
    if (!plan || !plan.active) return err(c, 404, "NOT_FOUND", "Plan not found");
    let updated = 0;
    for (const acc of state.accounts.values()) if (body.ids.includes(acc.user.id)) { setPlanFor(acc, plan, body.interval); updated += 1; }
    return c.json({ updated, planName: updated ? plan.name : "" });
  });
  v1.post("/admin/users/invite", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const body = await c.req.json<{ name: string; email: string; mobile?: string; planId?: string; interval?: BillingInterval }>();
    if (!body.name?.trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email ?? "")) return err(c, 400, "VALIDATION", "name and a valid email are required");
    if (state.accounts.has(body.email.toLowerCase())) return err(c, 409, "CONFLICT", `${body.email.toLowerCase()} already has an account`);
    const acc = createAccount(state, { email: body.email, name: body.name.trim(), ...(body.mobile ? { mobile: body.mobile } : {}), verified: false });
    acc.subscription = null; // invited users start without a plan unless one is comped below
    acc.plan = planStateOf(acc);
    if (body.planId && body.interval) {
      const plan = planOf(body.planId);
      if (!plan) return err(c, 404, "NOT_FOUND", "Plan not found");
      setPlanFor(acc, plan, body.interval);
    }
    state.invites.push({ email: acc.user.email, name: acc.user.name, invitedBy: current(c)!.user.name, link: `http://localhost:3000/auth?tab=login&email=${encodeURIComponent(acc.user.email)}` });
    acc.history.unshift({ id: 1, action: "admin.user.invite", target: `user:${acc.user.id}`, actorId: current(c)!.user.id, actorEmail: current(c)!.user.email, at: nowIso(), after: { email: acc.user.email } });
    return c.json(adminRow(acc), 201);
  });
  v1.get("/admin/users", (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const q = (c.req.query("q") ?? "").toLowerCase();
    const status = c.req.query("status") ?? "all";
    const planFilter = c.req.query("plan") ?? "all";
    const sort = (c.req.query("sort") ?? "createdAt") as keyof ReturnType<typeof adminRow>;
    const dir = c.req.query("dir") === "asc" ? 1 : -1;
    const page = Number(c.req.query("page") ?? "1");
    const rows = [...state.accounts.values()]
      .map(adminRow)
      .filter((r) => !q || r.email.toLowerCase().includes(q) || r.name.toLowerCase().includes(q))
      .filter((r) => rowStatus(r, status))
      .filter((r) => planFilter === "all" || (planFilter === "free" ? r.planId === null : r.planId === planFilter))
      .sort((a, b) => {
        const av = a[sort] as string | number | null;
        const bv = b[sort] as string | number | null;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        const cmp = sort === "paidInr" ? Number(av) - Number(bv) : String(av).localeCompare(String(bv));
        return cmp * dir || a.id.localeCompare(b.id);
      });
    return c.json({ items: rows.slice((page - 1) * 10, page * 10), total: rows.length, page, pageSize: 10 });
  });
  v1.patch("/admin/users/:id", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const acc = [...state.accounts.values()].find((a) => a.user.id === c.req.param("id"));
    if (!acc) return err(c, 404, "NOT_FOUND", "User not found");
    const body = await c.req.json<{ validityDays?: number; active?: boolean; commissionPct?: string; limitOverrides?: PlanLimits; lotSizes?: Record<string, string>; name?: string; mobile?: string | null; role?: "user" | "admin" }>();
    const me = current(c)!;
    if (body.active === false && acc === me) return err(c, 409, "CONFLICT", "You cannot deactivate your own account");
    if (body.role !== undefined) {
      if (acc === me) return err(c, 409, "CONFLICT", "You cannot change your own role");
      if (body.role === "admin" && !acc.active) return err(c, 409, "CONFLICT", "Activate the account before making it an admin");
      if (body.role === "user" && acc.user.role === "admin" && [...state.accounts.values()].filter((a) => a.user.role === "admin" && a.active).length <= 1) return err(c, 409, "CONFLICT", "HapieCoin needs at least one active admin");
      acc.user.role = body.role;
    }
    if (body.name !== undefined) acc.user.name = body.name;
    if (body.mobile !== undefined) {
      if (body.mobile === null) delete acc.user.mobile;
      else acc.user.mobile = body.mobile;
    }
    if (body.validityDays !== undefined) {
      const sub = activeSub(acc);
      if (!sub) return err(c, 409, "CONFLICT", "This user has no active subscription to extend");
      sub.expiresAt = new Date(new Date(sub.startsAt).getTime() + body.validityDays * 86_400_000).toISOString();
      acc.plan = planStateOf(acc);
    }
    if (body.active !== undefined) acc.active = body.active;
    if (body.commissionPct !== undefined) acc.commissionPct = body.commissionPct;
    if (body.limitOverrides !== undefined) acc.limitOverrides = body.limitOverrides;
    if (body.lotSizes !== undefined) acc.settings.lotSizes = { ...acc.settings.lotSizes, ...body.lotSizes };
    acc.history.unshift({ id: acc.history.length + 1, action: "admin.user.update", target: `user:${acc.user.id}`, actorId: me.user.id, actorEmail: me.user.email, at: nowIso(), after: { patch: body } });
    return c.json(adminRow(acc));
  });
  v1.post("/admin/users/bulk", async (c) => {
    const denied = adminOnly(c);
    if (denied) return denied;
    const me = current(c)!;
    const body = await c.req.json<{ ids: string[]; active: boolean }>();
    let updated = 0;
    for (const acc of state.accounts.values()) if (body.ids.includes(acc.user.id) && acc.user.id !== me.user.id) { acc.active = body.active; updated += 1; }
    return c.json({ updated });
  });

  // Market Analytics snapshots (ADR-038): public (registered on the app ahead of the session-guarded v1 router), deterministic fixtures; per-symbol datasets answer for BTC only.
  // Market history (ADR-056): public, deterministic; `?asset=` outside BTC / ETH / XAUT is 400 like the API
  app.get("/v1/market/iv", (c) => {
    const asset = (c.req.query("asset") ?? "").toUpperCase();
    if (asset !== "BTC" && asset !== "ETH" && asset !== "XAUT") return c.json({ code: "BAD_REQUEST", message: "asset must be BTC, ETH or XAUT" }, 400);
    if (state.ivHistoryDays === 0) return c.json({ code: "UNAVAILABLE", message: `no IV history for ${asset} yet` }, 503);
    return c.json(mockIvHistory(asset, state.ivHistoryDays));
  });
  app.get("/v1/market/marks/:symbol", (c) => c.json(mockMarkHistory(c.req.param("symbol"), Number(c.req.query("hours") ?? 24))));
  const analytics = mockAnalyticsSnapshots();
  app.get("/v1/analytics/:dataset", (c) => {
    const dataset = c.req.param("dataset");
    const symbol = (c.req.query("symbol") ?? "").toUpperCase();
    const key = `${dataset}:${["funding", "open-interest", "long-short", "taker-volume", "options"].includes(dataset) ? symbol : "-"}`;
    const snap = analytics.get(key);
    if (!snap) return c.json({ code: "UNAVAILABLE", message: `${dataset} is not available yet` }, 503);
    c.header("Cache-Control", "public, max-age=15");
    c.header("X-As-Of", new Date(snap.asOf).toISOString());
    return c.json(snap, 200);
  });

  // ADR-075: a trader's public page, 404 alike for an unknown handle and a page that is off
  app.get("/v1/public/traders/:handle", (c) => {
    const parsed = Handle.safeParse(c.req.param("handle"));
    const acc = parsed.success ? [...state.accounts.values()].find((a) => a.publicPage.enabled && a.publicPage.handle === parsed.data) : undefined;
    if (!acc) return err(c, 404, "NOT_FOUND", "Trader not found");
    c.header("Cache-Control", "public, max-age=60");
    return c.json(publicTraderFrom(verifiedOf(acc), acc.publicPage, acc.user.name));
  });

  // ADR-081: the browser's error reports; no session needed, the real API relays them to the tracker
  app.post("/v1/client-errors", async (c) => {
    const body = await c.req.json<{ message?: unknown; name?: string; stack?: string; path?: string; kind?: string }>();
    if (typeof body.message !== "string" || body.message.trim() === "") return err(c, 400, "VALIDATION", "message is required");
    state.clientErrors.push({ ...body, message: body.message });
    return c.json({ eventId: `mock-${state.clientErrors.length}` }, 202);
  });

  app.route("/v1", v1);

  /* ---------------- test hooks ---------------- */
  app.post("/__test/reset", (c) => {
    state.accounts.clear();
    state.clientErrors.length = 0;
    state.backtestDays = 12;
    state.replayDays = 12;
    state.commissions.length = 0;
    state.banners.length = 0;
    state.savedStrategies.length = 0;
    state.coupons.length = 0;
    state.payments.length = 0;
    state.campaigns.length = 0;
    state.invites.length = 0;
    state.sessions.clear();
    state.otps.clear();
    return c.json({ ok: true });
  });
  app.post("/__test/seed", async (c) => {
    const body = await c.req.json<{ email: string; password?: string; role?: "user" | "admin"; plan?: PlanRecord; connected?: boolean; subAccount?: boolean; fills?: boolean; publicHandle?: string; referrals?: number; banners?: number; coupons?: boolean; payments?: number; campaigns?: number; alerts?: boolean; telegram?: boolean; twoFactor?: boolean }>();
    const acc = createAccount(state, body);
    if (body.twoFactor) acc.twoFactor = { enabled: true, pending: false, backupCodes: newBackupCodes() }; // ADR-078
    if (body.telegram) acc.telegram = { chatId: `chat_${acc.user.id}`, code: null, linkedAt: nowIso(), pendingReads: 0 };
    if (body.alerts) {
      const at = new Date().toISOString();
      const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
      const strat = acc.strategies.find((s) => s.status === "paper" || s.status === "live");
      acc.alerts.push(
        { id: id("alr"), kind: "pnl", asset: "BTC", venue: "delta_india", strategyId: strat?.id ?? null, strategyName: strat?.name ?? "BTC Bull Call Spread · Sep", op: ">=", value: "20", channels: ["push", "email"], state: "armed", lastValue: null, triggeredAt: null, createdAt: at, updatedAt: at },
        { id: id("alr"), kind: "iv", asset: "BTC", venue: "delta_india", strategyId: null, strategyName: null, op: "<=", value: "30", channels: ["email"], state: "triggered", lastValue: "22", triggeredAt: hourAgo, createdAt: hourAgo, updatedAt: hourAgo },
        { id: id("alr"), kind: "price", asset: "BTC", venue: "delta_india", strategyId: null, strategyName: null, op: ">=", value: "82000", channels: ["push"], state: "armed", lastValue: null, triggeredAt: null, createdAt: hourAgo, updatedAt: hourAgo },
      );
    }
    if (body.coupons) {
      const at = nowIso();
      const mk = (x: Partial<Coupon> & Pick<Coupon, "code" | "discountType" | "discountValue" | "planIds">): Coupon => ({ id: id("cpn"), description: "", minOrderInr: "0", maxUses: null, usedCount: 0, perUserLimit: 1, startsAt: null, endsAt: null, scope: "public", intervals: ["monthly", "quarterly", "yearly"], assignedUserIds: [], active: true, createdAt: at, updatedAt: at, ...x });
      state.coupons.push(
        mk({ code: "BASIC20", description: "Get 20% off your first plan", discountType: "percent", discountValue: "20", planIds: ["pln_basic", "pln_pro"], maxUses: 100, usedCount: 37, endsAt: LIVE_UNTIL }),
        mk({ code: "PRO500", description: "₹500 off Pro yearly", discountType: "fixed", discountValue: "500", minOrderInr: "5000", planIds: ["pln_pro"], intervals: ["yearly"], maxUses: 200, usedCount: 58 }),
        mk({ code: "COMMUNITY25", description: "Community members & their referrals", discountType: "percent", discountValue: "25", planIds: ["pln_basic", "pln_pro", "pln_elite"], intervals: ["quarterly", "yearly"], scope: "community", assignedUserIds: [acc.user.id], perUserLimit: 2 }),
        mk({ code: "DIWALI30", description: "Festive offer (expired)", discountType: "percent", discountValue: "30", planIds: ["pln_basic", "pln_pro"], startsAt: "2025-10-15T00:00:00.000Z", endsAt: "2025-11-15T23:59:00.000Z", active: false }),
      );
    }
    if (body.campaigns) {
      const subjects = ["Your weekly options report is ready", "Live trading now available on Pro", "Diwali offer: 30% off yearly plans"];
      for (let i = 0; i < body.campaigns; i += 1) {
        const at = new Date(Date.UTC(2026, 8, 1 - i * 7, 9)).toISOString();
        const rows: CampaignRecipient[] = [
          { userId: acc.user.id, name: acc.user.name, email: acc.user.email, status: "sent", sentAt: at, error: null },
          { userId: null, name: "Priya Sharma", email: `priya${i}@example.com`, status: "sent", sentAt: at, error: null },
          { userId: null, name: "Rahul Verma", email: `rahul${i}@example.com`, status: i % 2 === 0 ? "failed" : "sent", sentAt: at, error: i % 2 === 0 ? "550 mailbox unavailable" : null },
        ];
        const delivered = rows.filter((r) => r.status === "sent").length;
        state.campaigns.push({ id: id("cmp"), subject: subjects[i % subjects.length]!, message: "Hi {{name}}, sign in to see what is new on your {{plan}} plan.", segment: (["all", "paid", "free"] as const)[i % 3]!, sentAt: at, sentBy: acc.user.name, recipients: rows.length, delivered, failed: rows.length - delivered, rows });
      }
    }
    if (body.payments) {
      const kinds: Array<[string, BillingInterval, Payment["status"], string | null, string | null]> = [["pln_pro", "yearly", "paid", "WELCOME10", "upi"], ["pln_basic", "quarterly", "paid", null, "card"], ["pln_basic", "quarterly", "failed", null, "netbanking"], ["pln_elite", "monthly", "pending", null, null]];
      for (let i = 0; i < body.payments; i += 1) {
        const [planId, interval, status, couponCode, method] = kinds[i % kinds.length]!;
        const plan = planOf(planId)!;
        const bd = breakdownFor(plan.intervals[interval], couponCode ? { discountType: "percent", discountValue: "10" } : null);
        const at = new Date(Date.UTC(2026, 8, 1 - i, 10, 12)).toISOString();
        state.payments.push({ id: id("pay"), userId: acc.user.id, couponId: null, at, planId, planName: plan.name, interval, listInr: bd.list, planDiscountInr: bd.planDiscount, couponCode, couponDiscountInr: bd.couponDiscount, taxInr: bd.tax, amountInr: bd.total, method, status, orderId: `order_seed${i}`, razorpayPaymentId: status === "paid" ? `pay_seed${i}` : null, failureReason: status === "failed" ? "Bank declined" : null, invoiceNo: status === "paid" ? invoiceNumber(2026, i + 1) : null });
      }
    }
    if (body.banners) {
      // n banners: live once-a-day, live once-per-session, scheduled, hidden … cycling
      const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
      const presets: Omit<MockBanner, "id" | "createdAt" | "updatedAt" | "image" | "imageType" | "imageBytes">[] = [
        { title: "Welcome Offer", description: "Get 20% off your first plan with code BASIC20", linkUrl: "https://hapiecoin.com/subscription", frequency: "once_per_day", startsAt: "2026-09-01T00:00:00.000Z", endsAt: LIVE_UNTIL, active: true },
        { title: "Live Trading is here", description: "Connect your Delta Exchange API key and trade real orders from the builder.", linkUrl: "https://www.deltaexchange.com/", frequency: "once_per_session", startsAt: null, endsAt: null, active: true },
        { title: "Festive Sale", description: "30% off yearly plans", linkUrl: null, frequency: "every_time", startsAt: "2099-10-15T00:00:00.000Z", endsAt: "2099-11-15T23:59:00.000Z", active: true },
        { title: "Old Promo", description: "ended", linkUrl: null, frequency: "every_time", startsAt: "2025-10-15T00:00:00.000Z", endsAt: "2025-11-15T23:59:00.000Z", active: false },
      ];
      for (let i = 0; i < body.banners; i += 1) {
        const at = new Date(Date.UTC(2026, 8, 1 + i)).toISOString();
        state.banners.push({ id: id("bnr"), ...presets[i % presets.length]!, image: png, imageType: "image/png", imageBytes: 70, createdAt: at, updatedAt: at });
      }
    }
    if (body.referrals) {
      // n referred traders on rotating plans, joined over the last months; every third commission already settled
      acc.commissionPct = "20";
      const names = ["Priya Sharma", "Rahul Verma", "Anita Desai", "Vikram Singh", "Neha Gupta", "Arjun Mehta", "Kavya Nair", "Rohan Iyer"];
      const plans = ["pln_pro", "pln_free", "pln_basic", "pln_elite"];
      for (let i = 0; i < body.referrals; i += 1) {
        const joined = new Date(Date.UTC(2026, 8 - (i % 4), 3 + i, 9)).toISOString();
        const ref = createAccount(state, { email: `${acc.user.email.split("@")[0]}.ref${i + 1}@example.com`, name: names[i % names.length]!, createdAt: joined });
        ref.referredBy = acc.user.referralCode;
        const plan = planOf(plans[i % plans.length]!)!;
        const paid = plan.intervals.monthly.priceInr;
        ref.subscription = { id: id("sub"), planId: plan.id, interval: "monthly", startsAt: joined, expiresAt: null, priceInr: paid, paidInr: paid };
        recordCommission(ref);
        const x = state.commissions.find((y) => y.referredUserId === ref.user.id);
        if (x) {
          x.createdAt = joined;
          x.updatedAt = joined;
          if (i % 3 === 2 && x.status === "pending") Object.assign(x, { status: "paid", paidAt: joined, note: "NEFT ref 4471" });
        }
      }
    }
    if (body.plan) {
      acc.plan = body.plan;
      acc.seededBanner = true;
      if (body.plan.state === "free") acc.subscription = null;
    }
    if (body.connected) {
      acc.credentials = [{ id: "crd_main", brokerId: "brk_delta", label: "Main", apiKeyMasked: "****ab12", connectedAt: new Date().toISOString(), whitelistedIp: WHITELIST_IP }];
      // a second key (a Delta sub-account) for the accounts flows (HC-TR-173..175)
      if (body.subAccount) acc.credentials.push({ id: "crd_sub1", brokerId: "brk_delta", label: "Sub 1", apiKeyMasked: "****cd34", connectedAt: new Date().toISOString(), whitelistedIp: WHITELIST_IP });
      // a closed long round trip on Main for the verified P&L block (HC-TR-180): 3.00 less 1.35 of commissions
      if (body.fills) {
        const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
        acc.fills = [
          { id: "f-1", accountId: "crd_main", productId: 101, symbol: "C-BTC-80000-250926", side: "buy", size: 10, price: "1200", commission: "0.6", filledAt: new Date(Date.now() - 2 * 86_400_000).toISOString() },
          { id: "f-2", accountId: "crd_main", productId: 101, symbol: "C-BTC-80000-250926", side: "sell", size: 10, price: "1500", commission: "0.75", filledAt: dayAgo },
        ];
        acc.verifiedReads = 1;
      }
    }
    // a public page on at the given handle with every section shown (ADR-075)
    if (body.publicHandle) acc.publicPage = { handle: body.publicHandle, enabled: true, showDays: true, showAccounts: true, showMonths: true };
    return c.json({ ok: true, user: acc.user });
  });
  app.post("/__test/login", async (c) => {
    const body = await c.req.json<{ email: string }>();
    if (!state.accounts.has(body.email.toLowerCase())) createAccount(state, { email: body.email });
    const token = setSession(c, body.email);
    return c.json({ ok: true, token });
  });
  app.get("/__test/otp", (c) => c.json({ otp: TEST_OTP, issued: [...state.otps.keys()] }));

  return { app, state };
}
