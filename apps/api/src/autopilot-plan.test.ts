// Autopilot per plan (ADR-163; HC-TR-325, HC-TR-326, HC-TR-327): a plan says whether it includes Autopilot and which
// built-in strategies. The engine enters nothing outside the plan, the settings save keeps nothing outside it, an admin
// is unrestricted, and a plan nobody has edited behaves exactly as before the setting existed. Paper only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AutopilotView, Instrument, Plan, Quote } from "@hapiecoin/schema";
import { and, desc, eq } from "drizzle-orm";
import { type AutopilotDeps, runAutopilot } from "./autopilot.js";
import { clearEodMemo } from "./chain-eod.js";
import { auditLog, autopilotRuns, autopilotSettings, plans, strategies, strategyRules, subscriptions } from "./db/schema.js";
import { SEED } from "./db/seed.js";
import { AUTOPILOT_NOT_IN_PLAN, AUTOPILOT_STRATEGY_NOT_IN_PLAN, AUTOPILOT_UNRESTRICTED, autopilotPlanRefusal, autopilotScope } from "./entitlements.js";
import { snapshotOnce, type MarketSource } from "./iv-snapshot.js";
import { createTestApp, type TestApp } from "./test-support/harness.js";

let t: TestApp;
let admin: string;
const who: Record<"elite" | "free" | "admin", { cookie: string; id: string }> = { elite: { cookie: "", id: "" }, free: { cookie: "", id: "" }, admin: { cookie: "", id: "" } };
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const idOf = async (cookie: string) => (await json<{ id: string }>(await t.request("/v1/me", { cookie }))).id;
beforeAll(async () => {
  t = await createTestApp();
  admin = await t.adminCookie();
  who.elite.cookie = (await t.signUp("plan-elite@hapiecoin.test")).cookie;
  who.free.cookie = (await t.signUp("plan-free@hapiecoin.test", { plan: "free" })).cookie;
  who.admin.cookie = admin;
  for (const k of ["elite", "free", "admin"] as const) who[k].id = await idOf(who[k].cookie);
});
afterAll(() => t.close());

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = Date.UTC(2026, 8, 1, 12, 0, 0);
const LIVE = T0 + 8 * DAY - 2 * HOUR;
const BUTTERFLY = "pin-butterfly"; // no entry condition: enters on any chain it fits
const OTHER = "trend-calls";
const STRIKES = [79_000, 80_000, 81_000, 82_000, 83_000, 84_000, 85_000, 86_000, 87_000, 88_000];
function sourceAt(ts: number, spot: number): MarketSource {
  const products: Instrument[] = [];
  const quotes: Quote[] = [];
  for (const e of ["2026-09-15", "2026-10-20"])
    for (const k of STRIKES) {
      const code = e.slice(8, 10) + e.slice(5, 7) + e.slice(2, 4);
      for (const [kind, letter, intrinsic] of [["call", "C", Math.max(spot - k, 0)], ["put", "P", Math.max(k - spot, 0)]] as const) {
        const symbol = `${letter}-BTC-${k}-${code}`;
        products.push({ id: `delta_india:${symbol}`, venue: "delta_india", symbol, underlying: "BTC", kind, strike: String(k), expiry: e, contractSize: "0.001", tickSize: "0.1", quoteCurrency: "USD", venueProductId: 1, isActive: true });
        quotes.push({ instrumentId: `delta_india:${symbol}`, ts, mark: String(intrinsic + 400), oi: "1", spot: String(spot), markIv: 0.4 });
      }
    }
  return { venue: "delta_india", products: () => Promise.resolve(products), tickers: (u) => Promise.resolve(u === "BTC" ? quotes : []) };
}
const deps = (nowMs: number): AutopilotDeps => ({ db: t.db, logger: t.deps.logger, now: () => nowMs });
const put = (body: unknown, cookie: string) => t.request("/v1/autopilot", { cookie, method: "PUT", json: body });
const view = async (cookie: string) => json<AutopilotView>(await t.request("/v1/autopilot", { cookie }));
const tradesOf = (userId: string) => t.db.select().from(strategies).where(eq(strategies.userId, userId));
const lastLine = async (userId: string) => (await t.db.select().from(autopilotRuns).where(eq(autopilotRuns.userId, userId)).orderBy(desc(autopilotRuns.at), desc(autopilotRuns.id))).find((r) => r.playbookId === BUTTERFLY && r.asset === "BTC");
const planOf = async (id: string) => (await json<{ items: Plan[] }>(await t.request("/v1/admin/plans", { cookie: admin }))).items.find((p) => p.id === id)!;
/** The admin's plan editor saves the whole plan: the fields it holds, with what the test changes. */
const savePlan = async (id: string, over: Partial<Pick<Plan, "autopilotEnabled" | "autopilotPlaybookIds" | "description">>) => {
  const p = await planOf(id);
  return t.request(`/v1/admin/plans/${id}`, { cookie: admin, method: "PATCH", json: { name: p.name, description: p.description, features: p.features, intervals: p.intervals, menuItemIds: p.menuItemIds, active: p.active, sortOrder: p.sortOrder, ...over } });
};
const BOTH = { enabled: true, strategies: [{ playbookId: BUTTERFLY, exit: "trail" }, { playbookId: OTHER, exit: "target" }] };

describe("HC-TR-325 Autopilot per plan (ADR-163)", () => {
  it("HC-TR-325 the rule itself: a plan without Autopilot refuses every strategy; a plan's list holds built-in strategies only, so a saved one needs just the switch; an admin and a plan never edited are unrestricted", async () => {
    const listed = { included: true, ids: new Set([OTHER]) };
    expect(autopilotPlanRefusal(AUTOPILOT_UNRESTRICTED, BUTTERFLY, false)).toBeNull();
    expect(autopilotPlanRefusal(listed, OTHER, false)).toBeNull();
    expect(autopilotPlanRefusal(listed, BUTTERFLY, false)).toBe(AUTOPILOT_STRATEGY_NOT_IN_PLAN);
    expect(autopilotPlanRefusal(listed, "sv_anything", true)).toBeNull();
    expect(autopilotPlanRefusal({ included: false, ids: null }, BUTTERFLY, false)).toBe(AUTOPILOT_NOT_IN_PLAN);
    expect(autopilotPlanRefusal({ included: false, ids: null }, "sv_anything", true)).toBe(AUTOPILOT_NOT_IN_PLAN);
    const at = new Date(LIVE);
    expect(await autopilotScope(t.deps, { id: who.admin.id, role: "admin" }, at)).toBe(AUTOPILOT_UNRESTRICTED);
    expect(await autopilotScope(t.deps, { id: who.elite.id, role: "user" }, at)).toEqual({ included: true, ids: null });
    // no subscription: the Free plan speaks; with no plan at all this rule says nothing (the engine says "No active plan")
    expect(await autopilotScope(t.deps, { id: "usr_nobody", role: "user" }, at)).toEqual({ included: true, ids: null });
    await t.db.update(plans).set({ active: false }).where(eq(plans.id, SEED.plans.free));
    try {
      expect(await autopilotScope(t.deps, { id: "usr_nobody", role: "user" }, at)).toBe(AUTOPILOT_UNRESTRICTED);
    } finally {
      await t.db.update(plans).set({ active: true }).where(eq(plans.id, SEED.plans.free));
    }
  });

  it("HC-TR-327 a plan nobody edited answers and saves exactly as before; the plan editor's save keeps the two fields when it leaves them out, and refuses an id that is not a built-in strategy", async () => {
    for (const k of ["elite", "free", "admin"] as const) {
      const saved = await json<AutopilotView>(await put(BOTH, who[k].cookie));
      expect(saved).toEqual({ settings: BOTH, runs: [] }); // no `included`, no `planPlaybookIds`
    }
    // a plan nobody edited answers without the two fields, as before the setting existed
    expect(await planOf(SEED.plans.elite)).not.toHaveProperty("autopilotEnabled");
    expect(await planOf(SEED.plans.elite)).not.toHaveProperty("autopilotPlaybookIds");
    // a save from a screen that does not know the fields changes neither
    await t.db.update(plans).set({ autopilotEnabled: false, autopilotPlaybookIds: [OTHER] }).where(eq(plans.id, SEED.plans.basic));
    expect((await savePlan(SEED.plans.basic, { description: "edited" })).status).toBe(200);
    expect(await planOf(SEED.plans.basic)).toMatchObject({ description: "edited", autopilotEnabled: false, autopilotPlaybookIds: [OTHER] });
    for (const bad of [["nope"], ["sv_saved_one"], [OTHER, OTHER]]) expect((await savePlan(SEED.plans.basic, { autopilotPlaybookIds: bad })).status).toBe(400);
    const wrong = await savePlan(SEED.plans.basic, { autopilotPlaybookIds: ["nope"] });
    expect(JSON.stringify(await wrong.json())).toContain("nope is not a built-in Autopilot strategy");
    expect(await planOf(SEED.plans.basic)).toMatchObject({ autopilotPlaybookIds: [OTHER] });
    // an id the plan already holds passes, so a strategy that left the built-in list does not block the plan's next save
    await t.db.update(plans).set({ autopilotPlaybookIds: ["gone-strategy", OTHER] }).where(eq(plans.id, SEED.plans.basic));
    expect((await savePlan(SEED.plans.basic, { autopilotPlaybookIds: ["gone-strategy", OTHER] })).status).toBe(200);
    expect((await savePlan(SEED.plans.basic, { autopilotPlaybookIds: ["gone-strategy", "another-gone"] })).status).toBe(400);
    // null through the route is "never chosen" again; the switch back on leaves the answer as it was before
    expect((await savePlan(SEED.plans.basic, { autopilotEnabled: true, autopilotPlaybookIds: null })).status).toBe(200);
    expect(await planOf(SEED.plans.basic)).not.toHaveProperty("autopilotPlaybookIds");
    expect(await planOf(SEED.plans.basic)).not.toHaveProperty("autopilotEnabled");
    // a new plan may name its strategies from the start; an unknown one is refused there too
    const p = await planOf(SEED.plans.basic);
    const fresh = { name: "Starter", intervals: p.intervals };
    expect((await t.request("/v1/admin/plans", { cookie: admin, json: { ...fresh, autopilotPlaybookIds: ["nope"] } })).status).toBe(400);
    const made = await json<Plan>(await t.request("/v1/admin/plans", { cookie: admin, json: { ...fresh, autopilotEnabled: false, autopilotPlaybookIds: [] } }));
    expect(made).toMatchObject({ autopilotEnabled: false, autopilotPlaybookIds: [] });
    // a new plan from a screen that does not know the fields: Autopilot on, every strategy
    const plain = await json<Plan>(await t.request("/v1/admin/plans", { cookie: admin, json: { name: "Plain", intervals: p.intervals } }));
    expect(plain).not.toHaveProperty("autopilotEnabled");
    expect((await t.db.select().from(plans).where(eq(plans.id, plain.id)))[0]).toMatchObject({ autopilotEnabled: true, autopilotPlaybookIds: null });
  });

  it("HC-TR-325 HC-TR-326 the engine enters only what the plan includes and says why not; an admin is unrestricted; back in the plan, the trade is entered; a trade held when the plan drops Autopilot keeps its exits", async () => {
    clearEodMemo();
    for (let d = 0; d <= 7; d++) await snapshotOnce(t.deps, sourceAt(T0 + d * DAY + HOUR, 80_000 + d * 400), () => T0 + d * DAY + HOUR);
    await snapshotOnce(t.deps, sourceAt(LIVE, 83_200), () => LIVE);
    // Elite names one strategy, and not the butterfly; Free has no Autopilot
    expect((await savePlan(SEED.plans.elite, { autopilotPlaybookIds: [OTHER] })).status).toBe(200);
    expect((await savePlan(SEED.plans.free, { autopilotEnabled: false })).status).toBe(200);
    expect((await runAutopilot(deps(LIVE + MIN), ["delta_india"])).failed).toBe(0);
    expect(await tradesOf(who.elite.id)).toHaveLength(0);
    expect(await tradesOf(who.free.id)).toHaveLength(0);
    expect(await lastLine(who.elite.id)).toMatchObject({ kind: "skipped", reason: "This strategy is not in your plan" });
    expect(await lastLine(who.free.id)).toMatchObject({ kind: "skipped", reason: "Autopilot is not part of your plan" });
    const mine = await tradesOf(who.admin.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ autopilotPlaybookId: BUTTERFLY, status: "paper", tradingMode: "paper" });

    // the views say what the plan leaves out, and only then
    expect(await view(who.admin.cookie)).not.toHaveProperty("included");
    expect(await view(who.admin.cookie)).not.toHaveProperty("planPlaybookIds");
    expect(await view(who.elite.cookie)).toMatchObject({ planPlaybookIds: [OTHER] });
    expect(await view(who.elite.cookie)).not.toHaveProperty("included");
    expect(await view(who.free.cookie)).toMatchObject({ included: false });

    // back in the plan: entered on the next pass
    expect((await savePlan(SEED.plans.elite, { autopilotPlaybookIds: [OTHER, BUTTERFLY] })).status).toBe(200);
    expect((await savePlan(SEED.plans.free, { autopilotEnabled: true })).status).toBe(200);
    await runAutopilot(deps(LIVE + 2 * MIN), ["delta_india"]);
    expect(await tradesOf(who.elite.id)).toHaveLength(1);
    expect(await tradesOf(who.free.id)).toHaveLength(1);

    // HC-TR-326: the plan drops Autopilot while a trade is held: the trade and its armed exits stay as they are
    const [held] = await tradesOf(who.free.id);
    const rulesBefore = await t.db.select().from(strategyRules).where(eq(strategyRules.strategyId, held!.id));
    expect(rulesBefore.length).toBeGreaterThan(0);
    expect((await savePlan(SEED.plans.free, { autopilotEnabled: false })).status).toBe(200);
    expect((await runAutopilot(deps(LIVE + 3 * MIN), ["delta_india"])).failed).toBe(0);
    expect((await tradesOf(who.free.id)).map((x) => x.status)).toEqual(["paper"]);
    expect(await t.db.select().from(strategyRules).where(eq(strategyRules.strategyId, held!.id))).toEqual(rulesBefore);
    expect(rulesBefore.every((r) => r.state === "armed")).toBe(true);
  });

  it("HC-TR-327 the settings save: Autopilot cannot be switched on under a plan without it, and can always be switched off; a trader who had it on can still save; a strategy outside the plan is dropped, not refused; an unknown one is still refused; an admin keeps everything; with no plan at all the save answers as before", async () => {
    // (Free has no Autopilot from the test before; Elite names both.) The trader had Autopilot on when the plan lost it: an edit still saves
    const edited = await json<AutopilotView>(await put({ enabled: true, strategies: [BOTH.strategies[0]] }, who.free.cookie));
    expect(edited).toMatchObject({ settings: { enabled: true, strategies: [BOTH.strategies[0]] }, included: false });
    const off = await json<AutopilotView>(await put({ ...BOTH, enabled: false }, who.free.cookie));
    expect(off.settings).toEqual({ ...BOTH, enabled: false });
    expect(off.included).toBe(false);
    // once off, it cannot be switched on again, and nothing is written
    const refused = await put(BOTH, who.free.cookie);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain("Autopilot is not part of your plan");
    expect((await t.db.select().from(autopilotSettings).where(eq(autopilotSettings.userId, who.free.id)))[0]!.enabled).toBe(false);

    expect((await savePlan(SEED.plans.elite, { autopilotPlaybookIds: [OTHER] })).status).toBe(200);
    const kept = await json<AutopilotView>(await put(BOTH, who.elite.cookie));
    expect(kept.settings.strategies).toEqual([{ playbookId: OTHER, exit: "target" }]);
    expect(kept.planPlaybookIds).toEqual([OTHER]);
    expect((await put({ enabled: true, strategies: [{ playbookId: "nope", exit: "trail" }] }, who.elite.cookie)).status).toBe(400);
    // a plan with Autopilot and nothing ticked: nothing can be switched on
    expect((await savePlan(SEED.plans.elite, { autopilotPlaybookIds: [] })).status).toBe(200);
    expect((await json<AutopilotView>(await put(BOTH, who.elite.cookie))).settings.strategies).toEqual([]);
    expect((await json<AutopilotView>(await put(BOTH, who.admin.cookie))).settings).toEqual(BOTH);
    // the audit holds what was kept, not what was sent
    const [logged] = await t.db.select().from(auditLog).where(and(eq(auditLog.action, "autopilot.settings"), eq(auditLog.target, `user:${who.elite.id}`))).orderBy(desc(auditLog.id)).limit(1);
    expect(logged!.after).toEqual({ enabled: true, strategies: [] });
    // without a subscription the Free plan decides (the trader switches off first, so this is a switching on)
    await put({ ...BOTH, enabled: false }, who.elite.cookie);
    await t.db.update(subscriptions).set({ status: "cancelled" }).where(eq(subscriptions.userId, who.elite.id));
    expect((await put(BOTH, who.elite.cookie)).status).toBe(400);
    // and with no plan at all (no subscription, no Free plan on offer) the answer and the save are as before the setting existed
    await t.db.update(plans).set({ active: false }).where(eq(plans.id, SEED.plans.free));
    try {
      const asBefore = await json<AutopilotView>(await put(BOTH, who.elite.cookie));
      expect(asBefore.settings).toEqual(BOTH);
      expect(asBefore).not.toHaveProperty("included");
      expect(asBefore).not.toHaveProperty("planPlaybookIds");
    } finally {
      await t.db.update(plans).set({ active: true }).where(eq(plans.id, SEED.plans.free));
    }
  });
});
