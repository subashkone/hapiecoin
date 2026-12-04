// The Autopilot part of the plan dialog (ADR-164; HC-TR-328, HC-TR-329), the trader's Autopilot screen under a plan
// (HC-TR-330) against the in-memory mock API. Paper only: nothing here can place an order.
import { AUTOPILOT_PLAYBOOKS, playbookCadence } from "@hapiecoin/pricing";
import { SavedDefinition, type SavedStrategy, savedEntryText, savedLossCapped } from "@hapiecoin/schema";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installMockFetch, renderWithProviders, type MockFetch } from "../../../test/helpers";
import { AutopilotPage } from "../autopilot/AutopilotPage";
import { OWN_LOCKS } from "./PlanAutopilot";
import { PlansAdmin } from "./PlansAdmin";

const ADMIN = "admin@example.com";
const TRADER = "trader@example.com";
const ALL = AUTOPILOT_PLAYBOOKS.map((p) => p.id);
const MONTHLY_ETH = AUTOPILOT_PLAYBOOKS.filter((p) => playbookCadence(p) === "monthly" && (p.assets as readonly string[]).includes("ETH")).map((p) => p.id);
const DAILY = SavedDefinition.parse({ assets: ["BTC"], venues: ["delta_india"], lots: 100, cadence: "daily", fromHourUtc: 16, toHourUtc: 17, oncePerExpiry: false, minDte: 0.5, maxDte: 1.5, legs: [{ kind: "put", side: "sell", by: "pct", value: 2 }, { kind: "call", side: "sell", by: "pct", value: 2 }], exits: { legStop: 2 } });
const FIGURES = { mean: 12.4, per: "day" as const, positivePct: 71, worst: -180, samples: 106, basis: "autopilot-study, real fees" };

let mock: MockFetch;
let n = 0;
beforeEach(() => {
  mock = installMockFetch();
  n = 0;
});
afterEach(() => mock.restore());

function saved(name: string, over: Partial<SavedStrategy> = {}): SavedStrategy {
  n += 1;
  const at = new Date(Date.UTC(2026, 10, 25, 10, n)).toISOString();
  const row: SavedStrategy = { id: `sv_${n}`, familyId: `sv_${n}`, version: 1, name, summary: "Sell both sides each evening.", definition: DAILY, stage: "paper", audience: "plans", userIds: [], planIds: [], backtest: FIGURES, backtestAt: at, approval: null, traded: false, lossCapped: savedLossCapped(DAILY.legs), entryText: savedEntryText(DAILY), createdBy: null, createdAt: at, updatedAt: at, publishedAt: at, retiredAt: null, ...over };
  mock.state.savedStrategies.push(row);
  return row;
}
const planOf = (name: string) => mock.state.plans.find((p) => p.name === name)!;
const rowOf = (name: string) => screen.getAllByTestId("plan-row").find((r) => r.dataset["plan"] === name)!;
const item = (dlg: HTMLElement, id: string) => within(dlg).getAllByTestId("plan-autopilot-item").find((r) => r.dataset["id"] === id)!;
async function edit(u: ReturnType<typeof userEvent.setup>, name: string) {
  await u.click(within(rowOf(name)).getByTestId("plan-edit"));
  return screen.getByTestId("plan-dialog");
}
async function save(u: ReturnType<typeof userEvent.setup>, dlg: HTMLElement) {
  await u.click(within(dlg).getByTestId("plan-save"));
  await waitFor(() => expect(screen.queryByTestId("plan-dialog")).toBeNull());
}

describe("the Autopilot part of a plan", () => {
  it("HC-TR-328 a plan never chosen says so; the filter, tick all and clear all work on what is shown; the save stores the switch and exactly what is ticked", async () => {
    mock.loginAs(ADMIN, { role: "admin" });
    renderWithProviders(<PlansAdmin />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("plan-row")).toHaveLength(4));
    expect(screen.getAllByTestId("plan-autopilot-cell").map((c) => c.textContent)).toEqual(Array(4).fill("Every strategy · not chosen yet"));

    // the row's status switch on a plan never chosen leaves it never chosen
    await u.click(within(rowOf("Pro")).getByTestId("plan-toggle"));
    await waitFor(() => expect(planOf("Pro").active).toBe(false));
    expect(planOf("Pro").autopilotPlaybookIds ?? null).toBeNull();
    expect(planOf("Pro").autopilotEnabled).toBeUndefined();

    let dlg = await edit(u, "Basic");
    expect(within(dlg).getByTestId("plan-autopilot").dataset["enabled"]).toBe("true");
    expect(within(dlg).queryByTestId("plan-autopilot-kept")).toBeNull();
    expect(within(dlg).getByTestId("plan-autopilot-never").textContent).toContain("includes every built-in strategy");
    expect(within(dlg).getByTestId("plan-autopilot-count").textContent).toBe(`${ALL.length} of ${ALL.length} ticked`);
    expect(within(dlg).getByTestId("plan-autopilot-tab-built").textContent).toBe(`Built-in strategies · ${ALL.length} of ${ALL.length}`);
    expect(within(dlg).getAllByTestId("plan-autopilot-item")).toHaveLength(ALL.length);
    // narrowed to the monthly ETH ones: clear them, and only them
    await u.click(within(dlg).getByTestId("plan-autopilot-cadence-monthly"));
    await u.click(within(dlg).getByTestId("plan-autopilot-coin-ETH"));
    expect(within(dlg).getAllByTestId("plan-autopilot-item").map((r) => r.dataset["id"])).toEqual(MONTHLY_ETH);
    await u.click(within(dlg).getByTestId("plan-autopilot-none"));
    expect(within(dlg).queryByTestId("plan-autopilot-never")).toBeNull(); // the selection is now the admin's own
    expect(within(dlg).getByTestId("plan-autopilot-count").textContent).toBe(`${ALL.length - MONTHLY_ETH.length} of ${ALL.length} ticked · ${MONTHLY_ETH.length} shown`);
    // one of them back by its own box, then all of them back and one away
    await u.click(within(item(dlg, MONTHLY_ETH[0]!)).getByRole("checkbox"));
    expect(item(dlg, MONTHLY_ETH[0]!).dataset["on"]).toBe("true");
    await u.click(within(dlg).getByTestId("plan-autopilot-all"));
    await u.click(within(item(dlg, MONTHLY_ETH[0]!)).getByRole("checkbox"));
    // a search that finds nothing says so
    await u.click(within(dlg).getByTestId("plan-autopilot-cadence-all"));
    await u.click(within(dlg).getByTestId("plan-autopilot-coin-all"));
    fireEvent.change(within(dlg).getByTestId("plan-autopilot-search"), { target: { value: "no such strategy" } });
    expect(within(dlg).getByTestId("plan-autopilot-list").textContent).toContain("No strategy in this selection.");
    fireEvent.change(within(dlg).getByTestId("plan-autopilot-search"), { target: { value: "" } });
    await save(u, dlg);
    expect(planOf("Basic").autopilotEnabled).toBe(true);
    expect([...planOf("Basic").autopilotPlaybookIds!].sort()).toEqual(ALL.filter((x) => x !== MONTHLY_ETH[0]).sort());
    await waitFor(() => expect(within(rowOf("Basic")).getByTestId("plan-autopilot-cell").textContent).toBe(`${ALL.length - 1} built-in`));

    // the row's status switch leaves the Autopilot fields as they are
    await u.click(within(rowOf("Basic")).getByTestId("plan-toggle"));
    await waitFor(() => expect(planOf("Basic").active).toBe(false));
    expect(planOf("Basic").autopilotPlaybookIds).toHaveLength(ALL.length - 1);

    // switched off for the plan: the list is kept, the table says it
    dlg = await edit(u, "Basic");
    expect(within(dlg).queryByTestId("plan-autopilot-never")).toBeNull();
    expect(item(dlg, MONTHLY_ETH[0]!).dataset["on"]).toBe("false");
    await u.click(within(dlg).getByTestId("plan-autopilot-enabled"));
    expect(within(dlg).getByTestId("plan-autopilot").textContent).toContain("Autopilot not included");
    expect(within(dlg).getByTestId("plan-autopilot-kept").textContent).toContain("kept but not in force");
    await save(u, dlg);
    expect(planOf("Basic").autopilotEnabled).toBe(false);
    expect(planOf("Basic").autopilotPlaybookIds).toHaveLength(ALL.length - 1);
    await waitFor(() => expect(within(rowOf("Basic")).getByTestId("plan-autopilot-cell").textContent).toBe("Not included"));
    // an id that has left the built-in list is kept by the plan and not counted as a strategy
    Object.assign(planOf("Elite"), { autopilotPlaybookIds: [ALL[0]!, "gone-strategy"] });
    await u.click(within(rowOf("Elite")).getByTestId("plan-toggle"));
    await waitFor(() => expect(within(rowOf("Elite")).getByTestId("plan-autopilot-cell").textContent).toBe("1 built-in"));

    // a new plan starts with Autopilot and every built-in strategy, as a list of its own
    await u.click(screen.getByTestId("plan-new"));
    dlg = screen.getByTestId("plan-dialog");
    expect(within(dlg).queryByTestId("plan-autopilot-never")).toBeNull();
    await u.type(within(dlg).getByTestId("plan-name"), "Starter");
    await save(u, dlg);
    expect(planOf("Starter").autopilotEnabled).toBe(true);
    expect(planOf("Starter").autopilotPlaybookIds).toEqual(ALL);
  });

  it("HC-TR-329 a tick on Your strategies writes the strategy's own plans; a strategy for named users or admins, or with this as its only plan, cannot be changed here; a strategy that could not be written is named", async () => {
    mock.loginAs(ADMIN, { role: "admin" });
    const both = saved("Given to two plans", { planIds: ["pln_basic", "pln_pro"] });
    const pro = saved("Given to Pro", { planIds: ["pln_pro"] });
    const elite = saved("Given to Elite", { planIds: ["pln_elite"] });
    const users = saved("For two traders", { audience: "users", userIds: ["usr_1"] });
    const admins = saved("In testing", { audience: "admins" });
    const only = saved("Only on Basic", { planIds: ["pln_basic"] });
    // a later version of the first one, not published yet, with its own copy of the plans; and one of the second
    const bothNext = saved("Given to two plans", { familyId: both.familyId, version: 2, stage: "backtested", planIds: ["pln_basic", "pln_pro"] });
    const proNext = saved("Given to Pro", { familyId: pro.familyId, version: 2, stage: "draft", backtest: null, planIds: ["pln_pro"] });
    saved("A draft", { stage: "draft", planIds: ["pln_basic"], backtest: null }); // not published: not listed
    renderWithProviders(<PlansAdmin />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("plan-row")).toHaveLength(4));
    const dlg = await edit(u, "Basic");
    await u.click(within(dlg).getByTestId("plan-autopilot-tab-own"));
    await waitFor(() => expect(within(dlg).getByTestId("plan-autopilot-tab-own").textContent).toBe("Your strategies · 2 of 6"));
    expect(within(dlg).getByTestId("plan-autopilot-hint").textContent).toContain("Who can use it");
    expect(within(dlg).queryByTestId("plan-autopilot-never")).toBeNull();
    expect(within(dlg).queryByTestId("plan-autopilot-zero")).toBeNull(); // Basic has a price
    expect(within(dlg).getAllByTestId("plan-autopilot-item").map((r) => r.dataset["id"]).sort()).toEqual([both, pro, elite, users, admins, only].map((s) => s.id).sort());
    const lockOf = (s: SavedStrategy) => within(item(dlg, s.id)).queryByTestId("plan-autopilot-lock")?.textContent ?? null;
    expect([both, pro, users, admins, only].map(lockOf)).toEqual([null, null, OWN_LOCKS.users, OWN_LOCKS.admins, OWN_LOCKS.last]);
    expect(within(item(dlg, only.id)).getByRole("checkbox")).toHaveProperty("disabled", true);
    expect(within(item(dlg, only.id)).getByRole("checkbox")).toHaveProperty("checked", true);
    // "Tick all shown" leaves the ones that cannot change here; "Clear all shown" too
    await u.click(within(dlg).getByTestId("plan-autopilot-all"));
    expect(within(dlg).getByTestId("plan-autopilot-count").textContent).toBe("4 of 6 ticked");
    expect(item(dlg, users.id).dataset["on"]).toBe("false");
    await u.click(within(dlg).getByTestId("plan-autopilot-none"));
    expect(within(dlg).getByTestId("plan-autopilot-count").textContent).toBe("1 of 6 ticked"); // the one that is only on this plan
    await u.click(within(item(dlg, pro.id)).getByRole("checkbox"));
    await u.click(within(item(dlg, elite.id)).getByRole("checkbox"));
    // retired by somebody else since the list was read: its change is refused, and the trader is told which
    mock.state.savedStrategies.find((x) => x.id === elite.id)!.stage = "retired";
    await save(u, dlg);
    const now = (s: SavedStrategy) => mock.state.savedStrategies.find((x) => x.id === s.id)!;
    expect(now(both).planIds).toEqual(["pln_pro"]);
    expect(now(pro).planIds).toEqual(["pln_pro", "pln_basic"]);
    expect(now(elite).planIds).toEqual(["pln_elite"]);
    // the versions waiting to be published follow, so publishing one does not undo what was ticked here
    expect(now(bothNext).planIds).toEqual(["pln_pro"]);
    expect(now(proNext).planIds).toEqual(["pln_pro", "pln_basic"]);
    expect(now(only).planIds).toEqual(["pln_basic"]);
    expect([now(users).audience, now(admins).audience]).toEqual(["users", "admins"]);
    expect(mock.calls.filter((c) => c.method === "PATCH" && c.url.includes("/v1/admin/autopilot-strategies/")).map((c) => c.url.split("/").pop()).sort()).toEqual([both.id, pro.id, elite.id, bothNext.id, proNext.id].sort());
    expect(await screen.findByText("The plan was saved, but not every strategy")).toBeTruthy();
    expect(screen.getByText(/Given to Elite: /)).toBeTruthy();
  });

  it("HC-TR-329 a new plan gives its ticked strategies once it exists; with none published the tab says so", async () => {
    mock.loginAs(ADMIN, { role: "admin" });
    renderWithProviders(<PlansAdmin />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("plan-row")).toHaveLength(4));
    await u.click(screen.getByTestId("plan-new"));
    let dlg = screen.getByTestId("plan-dialog");
    await u.click(within(dlg).getByTestId("plan-autopilot-tab-own"));
    expect(await within(dlg).findByText("No strategy of yours is published yet.")).toBeTruthy();
    expect(within(dlg).getByTestId("plan-autopilot-zero").textContent).toContain("costs nothing"); // a new plan starts at no price
    // a plan the server refuses stays open, and no strategy is touched
    await u.type(within(dlg).getByTestId("plan-name"), "Basic");
    await u.click(within(dlg).getByTestId("plan-save"));
    expect((await screen.findAllByText("Failed to save")).length).toBeGreaterThan(0);
    expect(screen.getByTestId("plan-dialog")).toBeTruthy();
    await u.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("plan-dialog")).toBeNull());
    const pro = saved("Given to Pro", { planIds: ["pln_pro"] });
    await u.click(screen.getByTestId("plan-new"));
    dlg = screen.getByTestId("plan-dialog");
    await u.type(within(dlg).getByTestId("plan-name"), "Starter");
    await u.click(within(dlg).getByTestId("plan-autopilot-tab-own"));
    await waitFor(() => expect(within(dlg).getAllByTestId("plan-autopilot-item")).toHaveLength(1), { timeout: 15_000 });
    await u.click(within(item(dlg, pro.id)).getByRole("checkbox"));
    await u.click(within(dlg).getByTestId("plan-autopilot-tab-built"));
    await save(u, dlg);
    expect(mock.state.savedStrategies.find((x) => x.id === pro.id)!.planIds).toEqual(["pln_pro", planOf("Starter").id]);
    expect((await screen.findAllByText("Created")).length).toBeGreaterThan(0);
  });
});

describe("the trader's Autopilot screen under a plan", () => {
  it("HC-TR-330 lists only the built-in strategies the plan names; under a plan without Autopilot it says so, offers nothing and cannot be switched on", async () => {
    mock.loginAs(TRADER);
    const two = ALL.slice(0, 2);
    Object.assign(planOf("Elite"), { autopilotPlaybookIds: two });
    const first = renderWithProviders(<AutopilotPage />);
    await waitFor(() => expect(screen.getByTestId("autopilot-page").dataset["state"]).toBe("ready"));
    expect(screen.getAllByTestId("autopilot-card").map((c) => c.dataset["playbook"])).toEqual(two);
    expect(screen.getByTestId("autopilot-on-count").textContent).toBe("0 of 2");
    expect(screen.queryByTestId("autopilot-not-in-plan")).toBeNull();
    expect(screen.getByTestId("autopilot-enabled")).toHaveProperty("disabled", false);
    expect(screen.queryByTestId("autopilot-no-strategy")).toBeNull();
    first.unmount();

    // a plan saved with nothing ticked says so instead of showing an empty list
    Object.assign(planOf("Elite"), { autopilotPlaybookIds: [] });
    const none = renderWithProviders(<AutopilotPage />);
    await waitFor(() => expect(screen.getByTestId("autopilot-page").dataset["state"]).toBe("ready"));
    expect(screen.getByTestId("autopilot-no-strategy").textContent).toContain("names no Autopilot strategy");
    expect(screen.queryByTestId("autopilot-not-in-plan")).toBeNull();
    none.unmount();

    Object.assign(planOf("Elite"), { autopilotEnabled: false });
    const second = renderWithProviders(<AutopilotPage />);
    await waitFor(() => expect(screen.getByTestId("autopilot-page").dataset["state"]).toBe("ready"));
    expect(screen.getByTestId("autopilot-not-in-plan").textContent).toContain("Autopilot is not part of your plan");
    expect(screen.queryAllByTestId("autopilot-card")).toHaveLength(0);
    expect(screen.getByTestId("autopilot-enabled")).toHaveProperty("disabled", true);
    expect(within(screen.getByTestId("autopilot-running")).getByText("Autopilot is not part of your plan.")).toBeTruthy();
    second.unmount();

    // a trader who had it on when the plan dropped it can still switch it off
    const acc = mock.state.accounts.get(TRADER)!;
    acc.autopilot = { ...acc.autopilot, settings: { ...acc.autopilot.settings, enabled: true } };
    renderWithProviders(<AutopilotPage />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("autopilot-page").dataset["enabled"]).toBe("true"));
    expect(screen.getByTestId("autopilot-enabled")).toHaveProperty("disabled", false);
    await u.click(screen.getByTestId("autopilot-enabled"));
    await waitFor(() => expect(mock.state.accounts.get(TRADER)!.autopilot.settings.enabled).toBe(false));
    await waitFor(() => expect(screen.getByTestId("autopilot-enabled")).toHaveProperty("disabled", true));
  });
});
