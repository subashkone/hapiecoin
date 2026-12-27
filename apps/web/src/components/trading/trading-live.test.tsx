// Live trading flows (Phase 3 item 2, ADR-025) against the mock API's fake venue: Go live from a paper card
// (HC-TR-063), live from the Builder (HC-TR-055), refused orders and Retry (HC-TR-083), Trade All → Live
// (HC-TR-089), live adjustments through the workbench's confirm (HC-TR-088, ADR-044) and the Live tab (HC-TR-082, 084..087).
import type { Strategy, StrategyOrder } from "@hapiecoin/schema";
import { chainTopic } from "@hapiecoin/schema";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket, installMockFetch, makeQueryClient, renderWithProviders, type MockFetch , typeLiveIf } from "../../../test/helpers";
import { buildChain } from "../../../test/fixtures/chain";
import { useUiStore } from "@/lib/store";
import { Workspace } from "@/components/workspace/Workspace";
import { setMindfulTickMsForTests } from "./MindfulPause";
import { MARGIN_MODE_NOTE } from "@/lib/strategy/margin-words";

const EXPIRY = "2026-09-25";
const TOPIC = chainTopic("delta_india", "BTC", EXPIRY);
const rows = buildChain("BTC", EXPIRY);
const EMAIL = "live@example.com";
let mock: MockFetch;
const acc = () => mock.state.accounts.get(EMAIL)!;
const mine = () => acc().strategies;

const CALL = { id: "leg_a", kind: "call" as const, side: "buy" as const, strike: "80000", expiry: EXPIRY, symbol: "C-BTC-80000-250926", lots: 10, price: "1200", entryPrice: "1200", exitPrice: null, iv: 0.5, status: "open" as const, isAdjustment: false, position: 0, openedAt: "2026-09-08T10:00:00Z", closedAt: null, orderId: null };
function strat(i: number, over: Partial<Strategy> = {}): Strategy {
  const at = `2026-09-0${(i % 8) + 1}T10:00:00Z`;
  return { id: `strat_${i}`, name: `Paper ${i}`, asset: "BTC", venue: "delta_india", status: "paper", tradingMode: "paper", templateName: "Custom", brokerId: "brk_delta", legs: [{ ...CALL, id: `leg_${i}` }], realizedPnl: "0", pnlHistory: [], notes: "", tags: [], orderBatchId: null, orders: [], adjustments: [], startedAt: at, closedAt: null, createdAt: at, updatedAt: at, ...over };
}
function connect(subAccount = false) {
  acc().credentials = [{ id: "crd_main", label: "Main", brokerId: "brk_delta", apiKeyMasked: "****ab12", connectedAt: "2026-09-08T09:00:00Z", whitelistedIp: "203.0.113.10" }];
  // a second key: a Delta sub-account (ADR-068)
  if (subAccount) acc().credentials.push({ id: "crd_sub1", label: "Sub 1", brokerId: "brk_delta", apiKeyMasked: "****cd34", connectedAt: "2026-09-09T09:00:00Z", whitelistedIp: "203.0.113.10" });
}
function serveMarket() {
  const ws = FakeSocket.last();
  act(() => {
    ws.open();
    ws.receive({ t: "spot", s: "BTC", p: "79521", c24: 0.4 });
    ws.receive({ t: "snap", topic: TOPIC, seq: 0, rows });
  });
}
const panel = () => screen.getByTestId("live-panel");
/** Press and hold the live button for longer than HOLD_MS (real time, the button's interval drives it). */
async function hold(el: HTMLElement, ms = 1400) {
  fireEvent.pointerDown(el);
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
  fireEvent.pointerUp(el);
}

beforeEach(() => {
  FakeSocket.reset();
  mock = installMockFetch();
  mock.loginAs(EMAIL);
  HTMLCanvasElement.prototype.getContext = vi.fn(() => new Proxy({} as CanvasRenderingContext2D, { get: () => () => undefined, set: () => true })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  useUiStore.setState({
    asset: "BTC",
    expiry: { BTC: EXPIRY },
    legs: { BTC: [], ETH: [], XAUT: [] },
    strategy: { BTC: { name: "", basket: false, priceMode: "live", draftId: null }, ETH: { name: "", basket: false, priceMode: "live", draftId: null }, XAUT: { name: "", basket: false, priceMode: "live", draftId: null } },
    tradeFlow: null,
    protectPrompt: false, // the Protect step is covered by rules.test.tsx
    detailsId: null,
    workspaceTab: "paper",
    builderTab: "builder",
    targetPrice: null,
    targetDays: 0,
  });
});
afterEach(() => mock.restore());

describe("HC-TR-192 short-leg margin estimate on the live preview (ADR-091)", () => {
  const SOLD_PUT = { ...CALL, id: "leg_sp", kind: "put" as const, side: "sell" as const, strike: "78000", symbol: "P-BTC-78000-250926", price: "900", entryPrice: "900" };
  async function openPreview(u: ReturnType<typeof userEvent.setup>) {
    await waitFor(() => expect(screen.getByTestId("paper-card")).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId("card-golive").hasAttribute("disabled")).toBe(false));
    await u.click(screen.getByTestId("card-golive"));
    const mode = screen.getByTestId("trade-mode");
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    await u.click(within(mode).getByTestId("trade-continue"));
    const preview = await screen.findByTestId("trade-preview");
    const venue = await within(preview).findByTestId("venue-preview");
    return { preview, venue };
  }

  it("HC-TR-192 shows what the wallet must have free for a sold leg, labelled as an estimate, and no figure for an all-buy strategy", async () => {
    connect();
    mine().push(strat(1, { legs: [SOLD_PUT] }));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    const { preview, venue } = await openPreview(u);
    expect(venue.dataset["ok"]).toBe("true");
    // HC-SH-138: the preview names the testnet beside the exchange and in the red note
    expect(within(preview).getAllByTestId("trading-env").length).toBeGreaterThan(0);
    expect(within(preview).getByTestId("preview-note").textContent).toContain("TESTNET with play money");
    // 10 contracts x 0.001 x 1 % of 79,500 = 7.95 USD, nothing for the put's own mark (ADR-167, HC-TR-337); the sell receives premium, so nothing is added
    expect(within(venue).getByTestId("venue-margin-required").textContent).toBe("7.95 USD");
    expect(within(venue).getByTestId("venue-margin-required").className).not.toContain("text-loss");
  });

  it("HC-TR-337 the margin figure says which margin mode it is for: cross or isolated, and that portfolio margin asks less, in the Trade Preview and in Trade All", async () => {
    expect(MARGIN_MODE_NOTE).toBe("The figure is for an account in cross or isolated margin: in portfolio margin the exchange asks less (ADR-167)");
    connect();
    mine().push(strat(1, { legs: [SOLD_PUT] }), strat(2, { legs: [{ ...SOLD_PUT, id: "leg_sp2" }] }));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(2));
    await u.click(screen.getByTestId("trade-all-live"));
    const batch = await within(screen.getByTestId("batch-live")).findByTestId("batch-margin-required");
    // two sold puts of 10 lots: 7.95 each, with nothing for their marks
    expect(batch.textContent).toContain("15.9");
    expect(batch.closest("span[title]")!.getAttribute("title")).toContain(MARGIN_MODE_NOTE);
  });

  it("HC-TR-337 the Trade Preview's margin figure carries the same note", async () => {
    connect();
    mine().push(strat(1, { legs: [SOLD_PUT] }));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const { venue } = await openPreview(userEvent.setup());
    expect(within(venue).getByTestId("venue-margin-required").closest("span[title]")!.getAttribute("title")).toContain(MARGIN_MODE_NOTE);
  });

  it("HC-TR-192 a short whose estimate exceeds the wallet is refused as a whole before any order, the figure in red and the button off", async () => {
    connect();
    mine().push(strat(1, { legs: [{ ...SOLD_PUT, lots: 6000 }] })); // 6 000 x 0.795 = 4 770 against the 4 000 wallet
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    const { preview, venue } = await openPreview(u);
    expect(venue.dataset["ok"]).toBe("false");
    expect(within(venue).getByTestId("venue-margin-required").textContent).toBe("4770 USD");
    expect(within(venue).getByTestId("venue-margin-required").className).toContain("text-loss");
    expect(within(venue).getByTestId("venue-reasons").textContent).toMatch(/below the margin the exchange will hold for the short legs plus the premium paid [(]estimate 4770[)]; nothing was sent/);
    await typeLiveIf(u, preview);
    expect(within(preview).getByTestId("trade-now").hasAttribute("disabled")).toBe(true);
  });
});

describe("HC-TR-063 Go live from a paper card", () => {
  it("locks the mode to Live, shows the exchange preview, places the orders and lands on the Live tab", async () => {
    connect();
    mine().push(strat(1));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("paper-card")).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId("card-golive").hasAttribute("disabled")).toBe(false));
    await u.click(screen.getByTestId("card-golive"));
    expect(useUiStore.getState().tradeFlow).toEqual({ strategyId: "strat_1", mode: "live" });
    const mode = screen.getByTestId("trade-mode");
    expect(within(mode).getByTestId("mode-live").getAttribute("aria-pressed")).toBe("true");
    expect(within(mode).getByTestId("mode-paper").hasAttribute("disabled")).toBe(true);
    expect(within(mode).getByTestId("trade-real-money")).toBeTruthy();
    expect(within(mode).queryByTestId("trade-not-connected")).toBeNull();
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    await u.click(within(mode).getByTestId("trade-continue"));
    const preview = await screen.findByTestId("trade-preview");
    const venue = await within(preview).findByTestId("venue-preview");
    expect(venue.dataset["ok"]).toBe("true");
    expect(within(venue).getAllByTestId("venue-leg")).toHaveLength(1);
    expect(within(venue).getAllByTestId("venue-leg")[0]!.textContent).toContain("C-BTC-80000-250926");
    expect(within(preview).getByTestId("trade-now").textContent).toContain("Place live orders");
    expect(within(venue).getByTestId("venue-margin-used").textContent).toContain("12 USD"); // exchange margin in use (ADR-029)
    expect(within(venue).queryByTestId("venue-margin-required")).toBeNull(); // HC-TR-192: a bought call carries no margin estimate
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine()[0]!.status).toBe("live"));
    expect(mine()[0]!.orderBatchId).toMatch(/^web-/);
    expect(mine()[0]!.orders).toHaveLength(1);
    expect(mine()[0]!.orders[0]).toMatchObject({ state: "filled", purpose: "entry" });
    expect(useUiStore.getState().workspaceTab).toBe("live");
    await waitFor(() => expect(screen.getByTestId("live-count").textContent).toContain("1"));
    expect(screen.queryByTestId("paper-count")).toBeNull();
    // the Live tab: exchange chip, order chip per leg, Square off all instead of Stop
    await waitFor(() => expect(within(panel()).getByTestId("live-card")).toBeTruthy());
    expect(within(panel()).getByTestId("live-exchange-chip").textContent).toContain("exchange connected");
    expect(within(panel()).getByTestId("card-batch").textContent).toMatch(/^batch \w{6}$/); // HC-TR-115
    expect(within(panel()).getByTestId("order-chip").dataset["state"]).toBe("filled");
    expect(within(panel()).getByTestId("card-sqall")).toBeTruthy();
    expect(within(panel()).queryByTestId("card-stop")).toBeNull();
    expect(within(panel()).queryByTestId("failed-banner")).toBeNull();
  });

  it("stays disabled without a connected exchange and the mode dialog explains it", async () => {
    mine().push(strat(1));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    await waitFor(() => expect(screen.getByTestId("paper-card")).toBeTruthy());
    expect(screen.getByTestId("card-golive").hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("card-golive").getAttribute("title")).toContain("Connect your exchange");
  });
});

describe("HC-TR-083 refused orders and Retry", () => {
  it("a refused leg shows the failed banner with the venue reason; Retry fills it", async () => {
    connect();
    mine().push(strat(1, { legs: [{ ...CALL, id: "leg_1", symbol: "C-BTC-FAIL-250926" }] }));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("card-golive").hasAttribute("disabled")).toBe(false));
    await u.click(screen.getByTestId("card-golive"));
    const mode = screen.getByTestId("trade-mode");
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    await u.click(within(mode).getByTestId("trade-continue"));
    const preview = await screen.findByTestId("trade-preview");
    await within(preview).findByTestId("venue-preview");
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine()[0]!.status).toBe("live"));
    expect(mine()[0]!.orders[0]).toMatchObject({ state: "failed", attempts: 1 });
    const banner = await within(panel()).findByTestId("failed-banner");
    expect(banner.textContent).toContain("Order placement failed");
    expect(within(panel()).getByTestId("order-chip").dataset["state"]).toBe("failed");
    expect(within(panel()).getByTestId("order-chip").getAttribute("title")).toContain("Not enough margin");
    await u.click(within(banner).getByTestId("card-retry"));
    // HC-TR-186: a retry sends real orders again, so it asks for the word
    const retryDlg = await screen.findByTestId("retry-dialog");
    expect(within(retryDlg).getAllByTestId("retry-leg")).toHaveLength(1);
    expect(within(retryDlg).getByTestId<HTMLButtonElement>("retry-confirm").disabled).toBe(true);
    await typeLiveIf(u, retryDlg);
    await u.click(within(retryDlg).getByTestId("retry-confirm"));
    await waitFor(() => expect(mine()[0]!.orders[0]).toMatchObject({ state: "filled", attempts: 2 }));
    await waitFor(() => expect(within(panel()).queryByTestId("failed-banner")).toBeNull());
    expect(within(panel()).getByTestId("order-chip").dataset["state"]).toBe("filled");
  });
});

describe("HC-TR-182 Mindful pause before a live order when down on the day (ADR-074)", () => {
  // the schema's shortest pause is 10 s; a test second is 100 ms
  beforeEach(() => setMindfulTickMsForTests(100));
  afterEach(() => setMindfulTickMsForTests(null));
  /** A live strategy that stood at 5,000 by an earlier point and holds far less now: down on the day whatever the mark. */
  const downToday = () => strat(9, { name: "Down today", status: "live", tradingMode: "live", pnlHistory: [{ day: "2026-09-01", pnl: "5000" }] });
  /** The Builder's live path up to the exchange preview (the HC-TR-055 dance). */
  async function toLivePreview(u: ReturnType<typeof userEvent.setup>) {
    await u.click(screen.getByTestId("builder-paper-trade"));
    const mode = screen.getByTestId("trade-mode");
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    await waitFor(() => expect(within(mode).getByTestId("mode-live").hasAttribute("disabled")).toBe(false));
    await u.click(within(mode).getByTestId("mode-live"));
    await u.click(within(mode).getByTestId("trade-continue"));
    const name = screen.getByTestId("save-draft-dialog");
    await u.clear(within(name).getByTestId("save-draft-name"));
    await u.type(within(name).getByTestId("save-draft-name"), "After the pause");
    await u.click(within(name).getByTestId("save-draft-confirm"));
    return screen.findByTestId("trade-preview");
  }
  function addBuilderLeg() {
    const atm = rows.findIndex((r) => Number(r.strike) >= 79521);
    const call = rows[atm]!;
    useUiStore.getState().addLeg({ asset: "BTC", kind: "call", side: "buy", strike: call.strike, expiry: EXPIRY, lots: 10, price: call.call!.mark, iv: call.call!.markIv });
    useUiStore.setState({ workspaceTab: "builder" });
  }

  it("shows today's live loss, this order's worst case and a countdown in place of the Place button; the button returns when the pause ends", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    mine().push(downToday());
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    const preview = await toLivePreview(u);
    const pause = await within(preview).findByTestId("mindful-pause");
    expect(within(pause).getByTestId("mindful-day-pnl").textContent).toMatch(/^−\$[\d,]+\.\d\d$/);
    expect(within(pause).getByTestId("mindful-at-risk").textContent).toMatch(/^−\$[\d,]+\.\d\d$/); // a bought call: the premium
    expect(within(pause).getByTestId("mindful-basis").textContent).toBe("1 live strategy · since 05:30 IST (00:00 UTC)");
    expect(within(pause).getByTestId("mindful-copy").textContent).toContain("Take 10 seconds. Nothing is blocked");
    expect(within(preview).queryByTestId("trade-now")).toBeNull();
    const countdown = within(preview).getByTestId("mindful-countdown");
    expect(countdown.hasAttribute("disabled")).toBe(true);
    // a test second is 100 ms, so a tick may already have passed under load: the count is between 1 and 10
    expect(Number(countdown.dataset["left"])).toBeGreaterThan(0);
    expect(Number(countdown.dataset["left"])).toBeLessThanOrEqual(10);
    expect(countdown.textContent).toMatch(/Pause · \d+ s/);
    await waitFor(() => expect(within(preview).queryByTestId("trade-now")).not.toBeNull(), { timeout: 5000 });
    expect(within(preview).queryByTestId("mindful-countdown")).toBeNull();
    expect(within(pause).getByTestId("mindful-copy").textContent).toContain("The pause has ended");
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine().some((x) => x.name === "After the pause" && x.status === "live")).toBe(true));
  });

  it("never pauses when the pause is off (a wider threshold is the same rule, unit-tested)", async () => {
    connect();
    acc().settings.mindful = { enabled: false, thresholdUsd: "0", pauseSeconds: 10 };
    mine().push(downToday());
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    const preview = await toLivePreview(u);
    expect(within(preview).queryByTestId("mindful-pause")).toBeNull();
    expect(within(preview).getByTestId("trade-now").textContent).toContain("Place live orders");
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine().some((x) => x.name === "After the pause" && x.status === "live")).toBe(true));
  });

  it("never pauses on a guess: a live leg the chain has not priced leaves the day unknown and the preview unpaused", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    mine().push(strat(9, { name: "Unpriced", status: "live", tradingMode: "live", legs: [{ ...CALL, id: "leg_9", strike: "123456", symbol: "C-BTC-123456-250926" }], pnlHistory: [{ day: "2026-09-01", pnl: "5000" }] }));
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    const preview = await toLivePreview(u);
    expect(within(preview).queryByTestId("mindful-pause")).toBeNull();
    expect(within(preview).getByTestId("trade-now").textContent).toContain("Place live orders");
  });

  it("HC-TR-186 the typed word gates the live preview and the batch; a paper preview has no field", async () => {
    connect();
    acc().settings.mindful = { enabled: false, thresholdUsd: "0", pauseSeconds: 10 };
    mine().push(strat(1));
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    const preview = await toLivePreview(u);
    const field = within(preview).getByTestId<HTMLInputElement>("live-confirm");
    expect(within(preview).getByTestId<HTMLButtonElement>("trade-now").disabled).toBe(true);
    await u.type(field, "liv");
    expect(within(preview).getByTestId<HTMLButtonElement>("trade-now").disabled).toBe(true);
    await u.type(field, "e"); // the field uppercases: "live" reads LIVE
    expect(field.value).toBe("LIVE");
    expect(within(preview).getByTestId<HTMLButtonElement>("trade-now").disabled).toBe(false);
    // the word travels to the API as typed: the mock refuses anything else, so the placement landing proves it
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine().some((x) => x.name === "After the pause" && x.status === "live")).toBe(true));
    await waitFor(() => expect(useUiStore.getState().workspaceTab).toBe("live"));
    // the batch: the same rule
    useUiStore.setState({ workspaceTab: "paper" });
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(1));
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    await waitFor(() => expect(within(dlg).getByTestId<HTMLSelectElement>("batch-broker").value).toBe("brk_delta"));
    expect(within(dlg).getByTestId<HTMLButtonElement>("batch-go").disabled).toBe(true);
    await u.type(within(dlg).getByTestId("live-confirm"), "LIVE");
    expect(within(dlg).getByTestId<HTMLButtonElement>("batch-go").disabled).toBe(false);
  });

  it("never pauses a paper trade, however the day went", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    mine().push(downToday());
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    await u.click(screen.getByTestId("builder-paper-trade"));
    const mode = screen.getByTestId("trade-mode");
    await waitFor(() => expect(within(mode).getByTestId("mode-live").hasAttribute("disabled")).toBe(false));
    await u.click(within(mode).getByTestId("trade-continue")); // paper
    const paper = await screen.findByTestId("trade-preview");
    expect(within(paper).queryByTestId("mindful-pause")).toBeNull();
    expect(within(paper).getByTestId("trade-now").textContent).toContain("Trade now");
  });

  it("pauses Trade All → Live the same way, with the batch button returning after the countdown", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    mine().push(strat(1), downToday());
    renderWithProviders(<Workspace />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(1));
    serveMarket(); // after the cards: the book's leg quotes are subscribed by then, so the live leg is priced and the day is known
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    const pause = await within(dlg).findByTestId("mindful-pause");
    expect(within(pause).getByTestId("mindful-at-risk").textContent).toContain("each strategy's own worst case");
    expect(within(dlg).queryByTestId("batch-go")).toBeNull();
    expect(within(dlg).getByTestId("mindful-countdown").hasAttribute("disabled")).toBe(true);
    // a tick that lifts the day above zero mid-pause does not cut the pause short: the decision was made when the dialog opened
    const lifted = rows.map((r) => (r.strike === "80000" && r.call ? { ...r, call: { ...r.call, mark: "600000" } } : r));
    act(() => FakeSocket.last().receive({ t: "snap", topic: TOPIC, seq: 1, rows: lifted }));
    expect(within(dlg).getByTestId("mindful-countdown")).toBeTruthy();
    expect(within(dlg).queryByTestId("batch-go")).toBeNull();
    await waitFor(() => expect(within(dlg).queryByTestId("batch-go")).not.toBeNull(), { timeout: 5000 });
    expect(within(dlg).getByTestId("batch-go").textContent).toContain("Trade 1 strategy live");
  });
});

describe("HC-TR-089 Trade All → Live", () => {
  it("ticks every open paper strategy, places them in order and moves to the Live tab", async () => {
    connect();
    mine().push(strat(1), strat(2), strat(3, { legs: [{ ...CALL, id: "leg_3", status: "squared_off", exitPrice: "1000", closedAt: "2026-09-08T11:00:00Z" }] }));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(3));
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    expect(within(dlg).getAllByTestId("batch-row")).toHaveLength(3);
    const checks = within(dlg).getAllByTestId<HTMLInputElement>("batch-check");
    expect(checks.map((c) => c.checked)).toEqual([true, true, false]);
    expect(checks[2]!.disabled).toBe(true);
    expect(within(dlg).getByTestId("batch-warning").textContent).toContain("Real Money Trading");
    await waitFor(() => expect(within(dlg).getByTestId<HTMLSelectElement>("batch-broker").value).toBe("brk_delta"));
    expect(within(dlg).getByTestId("batch-go").textContent).toContain("Trade 2 strategies live");
    await u.click(checks[1]!);
    expect(within(dlg).getByTestId("batch-go").textContent).toContain("Trade 1 strategy live");
    await u.click(checks[1]!);
    await u.selectOptions(within(dlg).getByTestId("batch-broker"), "brk_delta");
    await typeLiveIf(u, dlg);
    await u.click(within(dlg).getByTestId("batch-go"));
    await waitFor(() => expect(mine().filter((s) => s.status === "live")).toHaveLength(2));
    expect(mine()[0]!.orderBatchId).toMatch(/^web-.*:strat_1$/);
    expect(useUiStore.getState().workspaceTab).toBe("live");
    await waitFor(() => expect(screen.getByTestId("live-count").textContent).toContain("2"));
  });

  it("HC-TR-192 the batch shows the short legs' margin estimate together and refuses when the wallet cannot cover it", async () => {
    connect();
    // 3 000 sold puts each: 3 000 x 0.001 x 795 = 2 385 USD margin, fine alone, 4 770 together against the 4 000 wallet
    const SOLD = { ...CALL, kind: "put" as const, side: "sell" as const, strike: "78000", symbol: "P-BTC-78000-250926", price: "900", entryPrice: "900", lots: 3000 };
    mine().push(strat(1, { legs: [{ ...SOLD, id: "leg_1" }] }), strat(2, { legs: [{ ...SOLD, id: "leg_2" }] }));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(2));
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    await waitFor(() => expect(within(dlg).getByTestId("batch-preview-reason").textContent).toContain("short legs of these 2 trades plus the premiums paid (estimate 4770)"));
    expect(within(dlg).getByTestId("batch-margin-required").textContent).toContain("4,770"); // the dialog formats money
    expect(within(dlg).getByTestId("batch-margin-required").className).toContain("text-loss");
  });

  it("HC-TR-191 previews the batch as one: a refused strategy shows its reason and holds the button, the wallet is checked against the premiums together, unticking clears it", async () => {
    connect();
    // 2 000 lots × 0.001 × 1201.2 = 2 402 USD each: fine alone, 4 805 together against the 4 000 wallet; 90 000 lots is over the cap
    mine().push(strat(1, { legs: [{ ...CALL, id: "leg_1", lots: 2000 }] }), strat(2, { legs: [{ ...CALL, id: "leg_2", lots: 2000 }] }), strat(3, { name: "Too big", legs: [{ ...CALL, id: "leg_3", lots: 90_000 }] }));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(3));
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    await waitFor(() => expect(within(dlg).getByTestId<HTMLSelectElement>("batch-broker").value).toBe("brk_delta"));
    const checks = () => within(dlg).getAllByTestId<HTMLInputElement>("batch-check");
    const rowChecks = () => within(dlg).getAllByTestId("batch-row-check");
    await waitFor(() => expect(within(dlg).getByTestId("batch-preview").dataset["ok"]).toBe("false"));
    expect(rowChecks().map((r) => r.dataset["ok"])).toEqual(["true", "true", "false"]);
    expect(rowChecks()[2]!.textContent).toMatch(/exceeds the 100000 USD limit/);
    expect(rowChecks()[0]!.textContent).toContain("Exchange check passed");
    expect(within(dlg).getByTestId("batch-preview-reason").textContent).toContain("pay together");
    await typeLiveIf(u, dlg);
    expect(within(dlg).getByTestId<HTMLButtonElement>("batch-go").disabled).toBe(true);
    // untick the one over the cap: its own check clears, the wallet rule still holds for the two left
    await u.click(checks()[2]!);
    await waitFor(() => expect(within(dlg).getAllByTestId("batch-row-check")).toHaveLength(2));
    await waitFor(() => expect(within(dlg).getByTestId("batch-preview-reason").textContent).toContain("these 2 trades pay together"));
    expect(within(dlg).getByTestId<HTMLButtonElement>("batch-go").disabled).toBe(true);
    // untick one more: the batch is one strategy, well inside the wallet
    await u.click(checks()[1]!);
    await waitFor(() => expect(within(dlg).getByTestId("batch-preview").dataset["ok"]).toBe("true"));
    expect(within(dlg).queryByTestId("batch-preview-reason")).toBeNull();
    expect(within(dlg).getByTestId("batch-preview").textContent).toContain("Available: $4,000.00");
    await waitFor(() => expect(within(dlg).getByTestId("batch-preview").dataset["fetching"]).toBe("false"));
    await waitFor(() => expect(within(dlg).getByTestId<HTMLButtonElement>("batch-go").disabled).toBe(false));
    await u.click(within(dlg).getByTestId("batch-go"));
    await waitFor(() => expect(mine().filter((s) => s.status === "live").map((s) => s.id)).toEqual(["strat_1"]));
  });

  it("reports the strategy at which the batch stopped", async () => {
    connect();
    mine().push(strat(1, { legs: [{ ...CALL, id: "leg_1", symbol: "C-BTC-FAIL-250926" }] }), strat(2));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(2));
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    await waitFor(() => expect(within(dlg).getByTestId<HTMLSelectElement>("batch-broker").value).toBe("brk_delta"));
    await typeLiveIf(u, dlg);
    await u.click(within(dlg).getByTestId("batch-go"));
    await waitFor(() => expect(mine()[0]!.status).toBe("live"));
    expect(mine()[1]!.status).toBe("paper"); // stopped at the first refusal
    await waitFor(() => expect(screen.queryByTestId("batch-live")).toBeNull());
    // back on the Paper tab, reopen and cancel: nothing else is placed
    act(() => useUiStore.getState().setWorkspaceTab("paper"));
    await u.click(screen.getByTestId("trade-all-live"));
    await u.click(within(screen.getByTestId("batch-live")).getByText("Cancel"));
    await waitFor(() => expect(screen.queryByTestId("batch-live")).toBeNull());
    expect(mine()[1]!.status).toBe("paper");
  });
});

describe("HC-TR-055 live from the Builder", () => {
  it("Live in the mode dialog → name → exchange preview → orders placed and the Builder cleared", async () => {
    connect();
    const s = useUiStore.getState();
    const atm = rows.findIndex((r) => Number(r.strike) >= 79521);
    const call = rows[atm]!;
    s.addLeg({ asset: "BTC", kind: "call", side: "buy", strike: call.strike, expiry: EXPIRY, lots: 10, price: call.call!.mark, iv: call.call!.markIv });
    useUiStore.setState({ workspaceTab: "builder" });
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    await u.click(screen.getByTestId("builder-paper-trade"));
    const mode = screen.getByTestId("trade-mode");
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    await waitFor(() => expect(within(mode).getByTestId("mode-live").hasAttribute("disabled")).toBe(false));
    await u.click(within(mode).getByTestId("mode-live"));
    await waitFor(() => expect(within(mode).queryByTestId("trade-not-connected")).toBeNull());
    await u.click(within(mode).getByTestId("trade-continue"));
    // unnamed: name first, then the server draft is previewed against the venue
    const name = screen.getByTestId("save-draft-dialog");
    await u.clear(within(name).getByTestId("save-draft-name")); // the box arrives pre-filled (HC-TR-155)
    await u.type(within(name).getByTestId("save-draft-name"), "Long call live");
    await u.click(within(name).getByTestId("save-draft-confirm"));
    const preview = await screen.findByTestId("trade-preview");
    const venue = await within(preview).findByTestId("venue-preview");
    expect(venue.dataset["ok"]).toBe("true");
    expect(within(preview).getByTestId("preview-note").textContent).not.toContain("Paper trade");
    await waitFor(() => expect(mine()).toHaveLength(1));
    expect(mine()[0]!.status).toBe("draft");
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine()[0]!.status).toBe("live"));
    expect(mine()[0]!.name).toBe("Long call live");
    expect(mine()[0]!.orders.map((o: StrategyOrder) => o.state)).toEqual(["filled"]);
    expect(useUiStore.getState().legs.BTC).toHaveLength(0);
    expect(useUiStore.getState().workspaceTab).toBe("live");
  });
});

describe("HC-TR-088 live adjustments and square off from Details", () => {
  it("an adjustment goes through the workbench's live confirm with the venue check and lands as a filled order; Square off all archives with exit orders", async () => {
    connect();
    const at = "2026-09-08T10:00:00Z";
    mine().push(strat(1, { status: "live", tradingMode: "live", orderBatchId: "web-seed", orders: [{ id: "ord_1", legId: "leg_1", purpose: "entry", batchId: "web-seed", orderType: "market", limitPrice: null, clientOrderId: "hc-leg_1-1", venueOrderId: "700001", symbol: CALL.symbol, side: "buy", size: 10, state: "pending", fillPrice: null, error: null, attempts: 1, createdAt: at, updatedAt: at }] }));
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByTestId("live-card")).toBeTruthy());
    // a pending order shows a Sync button; the mock answers the strategy as is
    expect(within(panel()).getByTestId("order-chip").dataset["state"]).toBe("pending");
    await u.click(within(panel()).getByTestId("card-sync"));
    await waitFor(() => expect(screen.getByText("Synced")).toBeTruthy());
    mine()[0]!.orders[0]!.state = "filled";
    await u.click(within(panel()).getByTestId("card-details"));
    const details = screen.getByTestId("strategy-details");
    expect(details.dataset["status"]).toBe("live");
    expect(within(details).getByTestId("details-mode-note").textContent).toContain("Live trading");
    await u.click(within(details).getByTestId("details-adjust"));
    const wb = await screen.findByTestId("adjust-workbench");
    serveMarket();
    await waitFor(() => expect(within(wb).getAllByTestId("wb-chain-row").length).toBeGreaterThan(0), { timeout: 5000 });
    await u.click(within(within(wb).getAllByTestId("wb-chain-row")[3]!).getByTestId("wb-chain-sell-call"));
    await u.click(within(wb).getByTestId("adjust-review"));
    let confirm = await screen.findByTestId("adjust-confirm");
    expect(confirm.dataset["mode"]).toBe("live");
    expect(within(confirm).getAllByTestId("adjust-confirm-row")).toHaveLength(1);
    // the venue prices the proposed batch before anything is placed
    await waitFor(() => expect(within(confirm).getByTestId("adjust-venue").dataset["ok"]).toBe("true"));
    expect(within(confirm).getByTestId("adjust-venue").textContent).toContain("band");
    expect(mine()[0]!.legs).toHaveLength(1); // nothing sent before confirm
    await u.click(within(confirm).getByTestId("adjust-cancel"));
    await waitFor(() => expect(screen.queryByTestId("adjust-confirm")).toBeNull());
    expect(mine()[0]!.legs).toHaveLength(1);
    await u.click(within(wb).getByTestId("adjust-review"));
    confirm = await screen.findByTestId("adjust-confirm");
    await waitFor(() => expect(within(confirm).getByTestId("adjust-venue").dataset["ok"]).toBe("true"));
    await u.type(within(confirm).getByTestId("adjust-reason"), "hedge the upside");
    // HC-TR-152: the band column, the order type, and hold-to-place: a short press cancels, a held press places
    expect(within(confirm).getByTestId("adjust-band").textContent).toContain("±5%");
    expect(within(confirm).getByTestId("adjust-type").textContent).toBe("market");
    const apply = within(confirm).getByTestId("adjust-apply");
    expect(apply.textContent).toContain("Hold to place 1 order");
    await typeLiveIf(u, confirm); // HC-TR-186: the word first, so the short press below exercises the early release, not a disabled button
    await hold(apply, 300);
    expect(mine()[0]!.legs).toHaveLength(1); // let go early: nothing sent
    expect(apply.dataset["progress"]).toBe("0.00");
    await hold(apply);
    await waitFor(() => expect(mine()[0]!.legs).toHaveLength(2));
    expect(mine()[0]!.orders.at(-1)).toMatchObject({ purpose: "adjustment", state: "filled", orderType: "market" });
    expect(mine()[0]!.adjustments.at(-1)).toMatchObject({ added: 1, reason: "hedge the upside" });
    // the fill states stay on screen until Done
    await waitFor(() => expect(confirm.dataset["stage"]).toBe("placed"));
    expect(within(confirm).getAllByTestId("adjust-result").map((r) => r.dataset["state"])).toEqual(["filled"]);
    await u.click(within(confirm).getByTestId("adjust-done"));
    await waitFor(() => expect(screen.queryByTestId("adjust-confirm")).toBeNull());
    // a second batch: the venue refuses (account blocked) → Place stays disabled with the reason; unblocked, it goes with a fresh key
    await waitFor(() => expect(screen.queryByTestId("adjust-workbench")).toBeNull());
    const firstKey = mine()[0]!.adjustments.at(-1)!.batchId;
    await u.keyboard("{Escape}");
    await u.click(within(panel()).getByTestId("card-adjust"));
    const wb2 = await screen.findByTestId("adjust-workbench");
    serveMarket();
    await waitFor(() => expect(within(wb2).getAllByTestId("wb-chain-row").length).toBeGreaterThan(0), { timeout: 5000 });
    await u.click(within(within(wb2).getAllByTestId("wb-chain-row")[4]!).getByTestId("wb-chain-buy-put"));
    acc().tradingDisabled = true;
    await u.click(within(wb2).getByTestId("adjust-review"));
    const refused = await screen.findByTestId("adjust-confirm");
    await waitFor(() => expect(within(refused).getByTestId("adjust-venue").dataset["ok"]).toBe("false"));
    expect(within(refused).getByTestId("adjust-venue-verdict").textContent).toContain("disabled");
    expect(within(refused).getByTestId<HTMLButtonElement>("adjust-apply").disabled).toBe(true);
    await u.click(within(refused).getByTestId("adjust-cancel"));
    acc().tradingDisabled = false;
    await u.click(within(wb2).getByTestId("adjust-review"));
    const second = await screen.findByTestId("adjust-confirm");
    await waitFor(() => expect(within(second).getByTestId("adjust-venue").dataset["ok"]).toBe("true"));
    // a limit at the reviewed mark: the bought put rests on the venue (the mock's mark sits above the reviewed one), so it comes back pending
    await u.click(within(second).getByTestId("order-type-limit"));
    expect(within(second).getByTestId("adjust-type").textContent).toBe("limit");
    await typeLiveIf(u, second);
    await hold(within(second).getByTestId("adjust-apply"));
    await waitFor(() => expect(mine()[0]!.adjustments).toHaveLength(2));
    expect(mine()[0]!.adjustments.at(-1)!.batchId).not.toBe(firstKey);
    expect(mine()[0]!.orders.at(-1)).toMatchObject({ purpose: "adjustment", orderType: "limit", state: "pending", batchId: mine()[0]!.adjustments.at(-1)!.batchId });
    expect(mine()[0]!.legs.at(-1)!.entryPrice).toBeNull();
    await waitFor(() => expect(second.dataset["stage"]).toBe("placed"));
    expect(within(second).getAllByTestId("adjust-result").map((r) => r.dataset["state"])).toEqual(["pending"]);
    expect(within(second).getByTestId("adjust-result").textContent).toContain("resting");
    await u.click(within(second).getByTestId("adjust-done"));
    await waitFor(() => expect(screen.queryByTestId("adjust-confirm")).toBeNull());
    // the workbench closes and Details reopens with the history; square off all: live exits at the venue, strategy archived
    await waitFor(() => expect(screen.queryByTestId("adjust-workbench")).toBeNull());
    const reopened = await screen.findByTestId("strategy-details");
    await waitFor(() => expect(within(reopened).getAllByTestId("details-adjustment")).toHaveLength(2));
    expect(within(reopened).getByTestId("adjusted-badge").dataset["count"]).toBe("2");
    await u.click(within(reopened).getByTestId("details-sqall"));
    await u.click(within(reopened).getByTestId("details-sqall-confirm"));
    await waitFor(() => expect(mine()[0]!.status).toBe("archived"));
    expect(mine()[0]!.orders.filter((o) => o.purpose === "exit")).toHaveLength(3); // the original leg and both adjustment legs
    expect(mine()[0]!.legs.every((l) => l.status === "squared_off")).toBe(true);
  });
});

describe("HC-TR-160 / HC-TR-161 out of sync with the exchange", () => {
  it("flags the live strategy whose contract the exchange no longer holds; Reconcile books it closed without an order", async () => {
    connect();
    mine().push(strat(1, { status: "live", tradingMode: "live", name: "Live A", legs: [{ ...CALL, id: "leg_ok" }] }));
    // a filled sold put the exchange no longer holds (a stop closed it): the mock's venueGone knob drops it from the positions
    mine().push(strat(2, { status: "live", tradingMode: "live", name: "Live B", legs: [{ ...CALL, id: "leg_gone", kind: "put", side: "sell", strike: "78000", symbol: "P-BTC-78000-250926", price: "900", entryPrice: "900" }] }));
    acc().venueGone = new Set(["P-BTC-78000-250926"]);
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    await waitFor(() => expect(panel().dataset["count"]).toBe("2"));
    await waitFor(() => expect(screen.getByTestId("live-drift-banner").dataset["count"]).toBe("1"), { timeout: 5000 });
    const cards = screen.getAllByTestId("live-card");
    const bad = cards.find((c) => c.dataset["id"] === "strat_2")!;
    expect(within(bad).getByTestId("card-drift").title).toContain("exchange holds flat · 10 sold expected");
    expect(within(cards.find((c) => c.dataset["id"] === "strat_1")!).queryByTestId("card-drift")).toBeNull();
    await u.click(within(bad).getByTestId("card-reconcile"));
    const dlg = await screen.findByTestId("reconcile-dialog");
    const rows = within(dlg).getAllByTestId("reconcile-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dataset["lots"]).toBe("10");
    await u.clear(within(dlg).getByTestId("reconcile-price"));
    await u.type(within(dlg).getByTestId("reconcile-price"), "1100");
    await u.type(within(dlg).getByTestId("reconcile-reason"), "stop hit");
    await u.click(within(dlg).getByTestId("reconcile-confirm"));
    await waitFor(() => expect(mine().find((s) => s.id === "strat_2")?.status).toBe("archived"));
    const done = mine().find((s) => s.id === "strat_2")!;
    expect(done.adjustments[0]).toMatchObject({ reason: "closed outside the app: stop hit", closed: 1, trimmed: 0 });
    expect(done.legs[0]).toMatchObject({ status: "squared_off", exitPrice: "1100" });
    expect(done.orders).toEqual([]); // nothing was sent to the exchange
    await waitFor(() => expect(screen.queryByTestId("live-drift-banner")).toBeNull());
    await waitFor(() => expect(screen.queryByTestId("reconcile-dialog")).toBeNull());
  });

  it("a leg just past its expiry is settling, not out of sync; still open after the window it is out of sync again (HC-TR-163)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.UTC(2026, 8, 25, 12, 5)); // five minutes after the 25 Sep BTC settlement
      connect();
      mine().push(strat(1, { status: "live", tradingMode: "live", name: "Live A", legs: [{ ...CALL, id: "leg_x", expiry: "2026-09-25", symbol: "C-BTC-80000-250925" }] }));
      acc().venueGone = new Set(["C-BTC-80000-250925"]); // the exchange settled it
      useUiStore.setState({ workspaceTab: "live" });
      const queryClient = makeQueryClient();
      renderWithProviders(<Workspace />, { queryClient });
      serveMarket();
      await waitFor(() => expect(panel().dataset["count"]).toBe("1"));
      await waitFor(() => expect(screen.getByTestId("card-settling").dataset["state"]).toBe("settling"));
      expect(screen.getByTestId("card-settling").textContent).toContain("expired, settling");
      expect(screen.queryByTestId("card-drift")).toBeNull();
      expect(screen.queryByTestId("live-drift-banner")).toBeNull();
      vi.setSystemTime(Date.UTC(2026, 8, 25, 12, 30)); // the settler never booked it
      await queryClient.invalidateQueries({ queryKey: ["live", "positions"] });
      await waitFor(() => expect(screen.getByTestId("card-drift")).toBeTruthy(), { timeout: 5000 });
      expect(screen.getByTestId("card-settling").dataset["state"]).toBe("unsettled");
      expect(screen.getByTestId("card-reconcile")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a venue that does not answer pauses the check: no banner, no badge, a paused note", async () => {
    connect();
    mine().push(strat(1, { status: "live", tradingMode: "live", name: "Live A", legs: [{ ...CALL, id: "leg_ok" }] }));
    acc().venueGone = new Set(["C-BTC-80000-250926"]);
    acc().venueDown = true;
    useUiStore.setState({ workspaceTab: "live" });
    const queryClient = makeQueryClient();
    renderWithProviders(<Workspace />, { queryClient });
    serveMarket();
    await waitFor(() => expect(panel().dataset["count"]).toBe("1"));
    await waitFor(() => expect(screen.getByTestId("live-drift-paused")).toBeTruthy(), { timeout: 5000 });
    expect(screen.queryByTestId("live-drift-banner")).toBeNull();
    expect(screen.queryByTestId("card-drift")).toBeNull();
    expect(screen.queryByTestId("card-reconcile")).toBeNull();
    // the next successful read resumes the check: the paused note goes, the banner and the card badge come back
    acc().venueDown = false;
    await queryClient.invalidateQueries({ queryKey: ["live", "positions"] });
    await waitFor(() => expect(screen.getByTestId("live-drift-banner").dataset["count"]).toBe("1"), { timeout: 5000 });
    expect(screen.queryByTestId("live-drift-paused")).toBeNull();
    expect(screen.getByTestId("card-drift")).toBeTruthy();
    expect(screen.getByTestId("card-reconcile")).toBeTruthy();
  });
});

describe("HC-TR-173..175 accounts: several keys per exchange (ADR-068)", () => {
  it("with two keys the mode dialog asks for the account; Go live records it and the card names it", async () => {
    connect(true);
    mine().push(strat(1));
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("card-golive").hasAttribute("disabled")).toBe(false));
    await u.click(screen.getByTestId("card-golive"));
    const mode = screen.getByTestId("trade-mode");
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    const pick = within(mode).getByTestId<HTMLSelectElement>("trade-account");
    expect([...pick.options].map((o) => o.textContent)).toEqual(["Main · ****ab12", "Sub 1 · ****cd34"]);
    expect(pick.value).toBe("crd_main"); // the first key until one is chosen
    await u.selectOptions(pick, "crd_sub1");
    expect(useUiStore.getState().accountId).toBe("crd_sub1"); // the chrome follows the choice
    await u.click(within(mode).getByTestId("trade-continue"));
    const preview = await screen.findByTestId("trade-preview");
    await within(preview).findByTestId("venue-preview");
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine()[0]!.status).toBe("live"));
    expect(mine()[0]!.accountId).toBe("crd_sub1");
    await waitFor(() => expect(within(panel()).getByTestId("live-card")).toBeTruthy());
    const chip = within(panel()).getByTestId("card-account");
    expect(chip.textContent).toBe("Sub 1");
    expect(chip.dataset["accountId"]).toBe("crd_sub1");
    // the net-positions panel (and the header's wallet chip, outside this render) read the chosen account
    expect(screen.getByTestId<HTMLSelectElement>("net-account").value).toBe("crd_sub1");
  });

  it("HC-TR-251 the Live tab has the coin chips and no Opened by; coin, account and status chips count under one another", async () => {
    connect(true);
    mine().push(strat(1, { status: "live", tradingMode: "live", asset: "BTC", accountId: "crd_main" }));
    mine().push(strat(2, { status: "live", tradingMode: "live", asset: "ETH", accountId: "crd_main" }));
    mine().push(strat(3, { status: "live", tradingMode: "live", asset: "ETH", accountId: "crd_sub1" }));
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    serveMarket();
    await waitFor(() => expect(panel().dataset["count"]).toBe("3"));
    const u = userEvent.setup();
    const count = (id: string) => screen.getByTestId(id).dataset["count"];
    expect(screen.queryByTestId("live-sources")).toBeNull(); // Autopilot never trades live
    expect([count("live-coin-all"), count("live-coin-BTC"), count("live-coin-ETH")]).toEqual(["3", "1", "2"]);
    await u.click(screen.getByTestId("live-account-crd_sub1"));
    expect([count("live-coin-all"), count("live-coin-BTC"), count("live-coin-ETH")]).toEqual(["1", "0", "1"]);
    expect(count("live-life-open")).toBe("1");
    await u.click(screen.getByTestId("live-coin-ETH"));
    expect([count("live-account-all"), count("live-account-crd_main"), count("live-account-crd_sub1")]).toEqual(["2", "1", "1"]);
    expect(screen.getAllByTestId("live-card").map((c) => c.dataset["id"])).toEqual(["strat_3"]);
    const sum = screen.getByTestId("live-summary");
    expect(screen.getByTestId("live-summary-scope").textContent).toBe("ETH · Sub 1"); // the account is named: the sum is that key's alone
    expect(sum.dataset["trades"]).toBe("1");
    expect(sum.dataset["won"]).toBeUndefined(); // open trades have not won or lost yet
    expect(sum.textContent).toContain("before fees"); // realised P&L is price difference only, on live as on paper
    // HC-TR-253, HC-TR-256: the money line and the one figure are on the Live tab too, as estimates
    const card = screen.getByTestId("live-card");
    expect(within(card).getByTestId("card-fees").textContent).toMatch(/^fees \$\d+\.\d\d est\.$/);
    expect(within(card).getByTestId("card-net").textContent).toMatch(/^after fees [+−]\$\d+\.\d\d$/);
    expect(within(card).getByTestId("card-capital").textContent).toMatch(/^capital /);
    expect(screen.getByTestId("live-overall").textContent).toMatch(/^[+−]\$\d/);
    expect(screen.getByTestId("live-overall-tile").textContent).toContain("0 closed + 1 open · after est. fees · filtered");
  });

  it("the out-of-sync check reads each strategy's own account: a contract gone from one sub-account flags only that strategy", async () => {
    connect(true);
    mine().push(strat(1, { status: "live", tradingMode: "live", name: "Main book", accountId: "crd_main", legs: [{ ...CALL, id: "leg_main" }] }));
    mine().push(strat(2, { status: "live", tradingMode: "live", name: "Sub book", accountId: "crd_sub1", legs: [{ ...CALL, id: "leg_sub", kind: "put", side: "sell", strike: "78000", symbol: "P-BTC-78000-250926", price: "900", entryPrice: "900" }] }));
    acc().venueGone = new Set(["P-BTC-78000-250926"]); // the sub-account's stop closed it on the exchange
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    serveMarket();
    await waitFor(() => expect(panel().dataset["count"]).toBe("2"));
    await waitFor(() => expect(screen.getByTestId("live-drift-banner").dataset["count"]).toBe("1"), { timeout: 5000 });
    const u = userEvent.setup();
    const cards = screen.getAllByTestId("live-card");
    const main = cards.find((c) => c.dataset["id"] === "strat_1")!;
    const sub1 = cards.find((c) => c.dataset["id"] === "strat_2")!;
    expect(within(main).getByTestId("card-account").textContent).toBe("Main");
    expect(within(sub1).getByTestId("card-account").textContent).toBe("Sub 1");
    expect(within(main).queryByTestId("card-drift")).toBeNull();
    expect(within(sub1).getByTestId("card-drift").title).toContain("exchange holds flat · 10 sold expected");
    // the account chips keep one key's strategies on the tab; the search and lifecycle chips still apply on top
    const chips = screen.getByTestId("live-accounts");
    expect(within(chips).getByTestId("live-account-all").dataset["count"]).toBe("2");
    expect(within(chips).getByTestId("live-account-crd_sub1").textContent).toContain("Sub 1");
    await u.click(within(chips).getByTestId("live-account-crd_sub1"));
    await waitFor(() => expect(screen.getAllByTestId("live-card").map((c) => c.dataset["id"])).toEqual(["strat_2"]));
    await u.click(within(chips).getByTestId("live-account-all"));
    await waitFor(() => expect(screen.getAllByTestId("live-card")).toHaveLength(2));
    // the margin tile's wallet is both accounts' (the mock answers 5,000 USD per account), and says so
    expect(screen.getByTestId("live-margin-used").parentElement?.textContent).toMatch(/of \$10,000(\.00)? · 2 accounts/);
    // one positions read per account
    const reads = mock.calls.filter((c) => c.url.includes("/v1/strategies/live/positions?"));
    expect(reads.some((c) => c.url.includes("accountId=crd_main"))).toBe(true);
    expect(reads.some((c) => c.url.includes("accountId=crd_sub1"))).toBe(true);
  });

  it("a live strategy from before accounts on an exchange with two keys says it names none and is left out of the check", async () => {
    connect(true);
    mine().push(strat(1, { status: "live", tradingMode: "live", name: "Old book", legs: [{ ...CALL, id: "leg_old" }] })); // accountId undefined
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    serveMarket();
    await waitFor(() => expect(panel().dataset["count"]).toBe("1"));
    const chip = within(screen.getByTestId("live-card")).getByTestId("card-account");
    expect(chip.textContent).toBe("no account named");
    expect(chip.dataset["accountId"]).toBe("");
    expect(screen.queryByTestId("live-drift-banner")).toBeNull();
  });
});

describe("HC-TR-187 / HC-TR-188 resting limit orders on the Live card (ADR-083)", () => {
  const seedResting = () => {
    connect();
    const at = "2026-09-08T10:00:00Z";
    mine().push(strat(1, { status: "live", tradingMode: "live", orderBatchId: "web-seed", legs: [{ ...CALL, id: "leg_1", entryPrice: null }], orders: [{ id: "ord_1", legId: "leg_1", purpose: "entry", batchId: "web-seed", orderType: "limit", limitPrice: "1150.0", clientOrderId: "hc-leg_1-1", venueOrderId: "700001", symbol: CALL.symbol, side: "buy", size: 10, state: "pending", fillPrice: null, error: null, attempts: 1, createdAt: at, updatedAt: at }] }));
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
  };

  it("the chip names the resting price; Re-price asks for a new price and the word and moves it; a price across the mark fills", async () => {
    seedResting();
    const u = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByTestId("live-card")).toBeTruthy());
    const chip = within(panel()).getByTestId("order-chip");
    expect(chip.dataset["state"]).toBe("pending");
    expect(chip.dataset["resting"]).toBe("true");
    expect(chip.textContent).toContain("resting @ 1150.0");
    await u.click(within(panel()).getByTestId("order-reprice"));
    const dlg = await screen.findByTestId("resting-dialog");
    expect(dlg.dataset["mode"]).toBe("reprice");
    expect(within(dlg).getByTestId("resting-leg").textContent).toContain("resting @ 1150.0");
    const confirm = within(dlg).getByTestId<HTMLButtonElement>("resting-confirm");
    expect(confirm.disabled).toBe(true); // the same price and no word
    await u.clear(within(dlg).getByTestId("resting-price"));
    await u.type(within(dlg).getByTestId("resting-price"), "1150");
    await typeLiveIf(u, dlg);
    expect(confirm.disabled).toBe(true); // "1150" is the price it already rests at
    await u.clear(within(dlg).getByTestId("resting-price"));
    await u.type(within(dlg).getByTestId("resting-price"), "1160");
    await u.clear(within(dlg).getByTestId("live-confirm"));
    expect(confirm.disabled).toBe(true); // no word yet
    await typeLiveIf(u, dlg);
    expect(confirm.disabled).toBe(false);
    await u.click(confirm);
    await waitFor(() => expect(screen.queryByTestId("resting-dialog")).toBeNull());
    expect(mine()[0]!.orders[0]).toMatchObject({ state: "pending", limitPrice: "1160" });
    await waitFor(() => expect(within(panel()).getByTestId("order-chip").textContent).toContain("resting @ 1160"));
    expect(screen.getByText("Price moved")).toBeTruthy();
    // across the mark: filled at the mark, the leg has its entry, the actions go
    await u.click(within(panel()).getByTestId("order-reprice"));
    const dlg2 = await screen.findByTestId("resting-dialog");
    await u.clear(within(dlg2).getByTestId("resting-price"));
    await u.type(within(dlg2).getByTestId("resting-price"), "1250");
    await typeLiveIf(u, dlg2);
    await u.click(within(dlg2).getByTestId("resting-confirm"));
    await waitFor(() => expect(mine()[0]!.orders[0]!.state).toBe("filled"));
    expect(mine()[0]!.legs[0]!.entryPrice).toBe(mine()[0]!.orders[0]!.fillPrice);
    await waitFor(() => expect(within(panel()).getByTestId("order-chip").dataset["state"]).toBe("filled"));
    expect(within(panel()).queryByTestId("resting-row")).toBeNull();
    expect(screen.getByText("Filled at the new price")).toBeTruthy();
  });

  it("Cancel order pulls the order with one click and no word; the chip reads cancelled and the banner offers a retry of the cancelled entry", async () => {
    seedResting();
    const u = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByTestId("live-card")).toBeTruthy());
    await u.click(within(panel()).getByTestId("order-cancel-order"));
    const dlg = await screen.findByTestId("resting-dialog");
    expect(dlg.dataset["mode"]).toBe("cancel");
    expect(within(dlg).queryByTestId("live-confirm")).toBeNull(); // no word: it reduces exposure
    await u.click(within(dlg).getByTestId("resting-dismiss"));
    await waitFor(() => expect(screen.queryByTestId("resting-dialog")).toBeNull());
    expect(mine()[0]!.orders[0]!.state).toBe("pending");
    await u.click(within(panel()).getByTestId("order-cancel-order"));
    await u.click(within(await screen.findByTestId("resting-dialog")).getByTestId("resting-confirm"));
    await waitFor(() => expect(mine()[0]!.orders[0]).toMatchObject({ state: "cancelled", error: "cancelled from HapieCoin" }));
    await waitFor(() => expect(within(panel()).getByTestId("order-chip").dataset["state"]).toBe("cancelled"));
    expect(within(panel()).getByTestId("order-chip").className).toContain("text-muted-foreground"); // muted, not red: nothing failed
    expect(within(panel()).queryByTestId("resting-row")).toBeNull();
    const banner = within(panel()).getByTestId("failed-banner");
    expect(banner.dataset["kind"]).toBe("cancelled");
    expect(within(banner).getByTestId("card-retry").textContent).toContain("Retry Cancelled Orders");
    await u.click(within(banner).getByTestId("card-retry"));
    const retry = await screen.findByTestId("retry-dialog");
    expect(within(retry).getAllByTestId("retry-leg")).toHaveLength(1);
    await typeLiveIf(u, retry);
    await u.click(within(retry).getByTestId("retry-confirm"));
    await waitFor(() => expect(mine()[0]!.orders[0]!.state).toBe("filled")); // the mock's venue accepts the retry
  });
});

describe("HC-TR-189 / HC-TR-190 the server's figure decides the Mindful pause (ADR-084)", () => {
  beforeEach(() => setMindfulTickMsForTests(100));
  afterEach(() => setMindfulTickMsForTests(null));
  async function toLivePreview(u: ReturnType<typeof userEvent.setup>) {
    await u.click(screen.getByTestId("builder-paper-trade"));
    const mode = screen.getByTestId("trade-mode");
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    await waitFor(() => expect(within(mode).getByTestId("mode-live").hasAttribute("disabled")).toBe(false));
    await u.click(within(mode).getByTestId("mode-live"));
    await u.click(within(mode).getByTestId("trade-continue"));
    const name = screen.getByTestId("save-draft-dialog");
    await u.clear(within(name).getByTestId("save-draft-name"));
    await u.type(within(name).getByTestId("save-draft-name"), "Server pause");
    await u.click(within(name).getByTestId("save-draft-confirm"));
    return screen.findByTestId("trade-preview");
  }
  function addBuilderLeg() {
    const atm = rows.findIndex((r) => Number(r.strike) >= 79521);
    const call = rows[atm]!;
    useUiStore.getState().addLeg({ asset: "BTC", kind: "call", side: "buy", strike: call.strike, expiry: EXPIRY, lots: 10, price: call.call!.mark, iv: call.call!.markIv });
    useUiStore.setState({ workspaceTab: "builder" });
  }

  it("the trade preview shows the server's day figure and countdown when the server knows the trader is down, even with no live strategy in this tab", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    acc().dayPnlUsd = -500;
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    const preview = await toLivePreview(u);
    const pause = await within(preview).findByTestId("mindful-pause");
    expect(pause.dataset["source"]).toBe("server");
    expect(within(pause).getByTestId("mindful-day-pnl").textContent).toBe("−$500.00");
    expect(within(pause).getByTestId("mindful-basis").textContent).toContain("the server's figure");
    expect(within(preview).queryByTestId("trade-now")).toBeNull();
    expect(Number(within(preview).getByTestId("mindful-countdown").dataset["left"])).toBeGreaterThan(0);
    await waitFor(() => expect(within(preview).queryByTestId("trade-now")).toBeTruthy(), { timeout: 5000 });
  });

  it("a place the server refuses with its pause after a preview that showed none: the block and the countdown appear, the button returns, the order goes through", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    const preview = await toLivePreview(u);
    await waitFor(() => expect(within(preview).getByTestId("venue-preview").dataset["ok"]).toBe("true"));
    expect(within(preview).queryByTestId("mindful-pause")).toBeNull();
    acc().dayPnlUsd = -500; // the day moved after the preview: the server decides at place time
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    const pause = await within(preview).findByTestId("mindful-pause");
    expect(pause.dataset["source"]).toBe("server");
    expect(within(pause).getByTestId("mindful-day-pnl").textContent).toBe("−$500.00");
    expect(within(preview).queryByTestId("trade-now")).toBeNull();
    expect(mine().some((x) => x.name === "Server pause" && x.status === "live")).toBe(false);
    await waitFor(() => expect(within(preview).queryByTestId("trade-now")).not.toBeNull(), { timeout: 5000 });
    await typeLiveIf(u, preview);
    await u.click(within(preview).getByTestId("trade-now"));
    await waitFor(() => expect(mine().some((x) => x.name === "Server pause" && x.status === "live")).toBe(true));
  });

  it("Trade All → Live shows the server's figure and its countdown with no live strategy in this tab", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    acc().dayPnlUsd = -250;
    mine().push(strat(1));
    renderWithProviders(<Workspace />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(1));
    serveMarket();
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    const pause = await within(dlg).findByTestId("mindful-pause");
    expect(pause.dataset["source"]).toBe("server");
    expect(within(pause).getByTestId("mindful-day-pnl").textContent).toBe("−$250.00");
    expect(within(pause).getByTestId("mindful-basis").textContent).toContain("the server's figure");
    expect(within(dlg).queryByTestId("batch-go")).toBeNull();
    await waitFor(() => expect(within(dlg).queryByTestId("batch-go")).not.toBeNull(), { timeout: 5000 });
  });

  it("Trade All → Live refused by the server after its figure moved shows the block and the countdown, then goes through", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    mine().push(strat(1));
    renderWithProviders(<Workspace />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getAllByTestId("paper-card")).toHaveLength(1));
    serveMarket();
    await u.click(screen.getByTestId("trade-all-live"));
    const dlg = screen.getByTestId("batch-live");
    await u.selectOptions(within(dlg).getByTestId("batch-broker"), "brk_delta");
    await typeLiveIf(u, dlg);
    await waitFor(() => expect(within(dlg).getByTestId<HTMLButtonElement>("batch-go").disabled).toBe(false)); // the server's figure was asked for
    expect(within(dlg).queryByTestId("mindful-pause")).toBeNull();
    acc().dayPnlUsd = -250; // the day moved after the dialog read it
    await u.click(within(dlg).getByTestId("batch-go"));
    const pause = await within(dlg).findByTestId("mindful-pause");
    expect(pause.dataset["source"]).toBe("server");
    expect(within(pause).getByTestId("mindful-day-pnl").textContent).toBe("−$250.00");
    expect(within(dlg).queryByTestId("batch-go")).toBeNull();
    expect(mine().filter((x) => x.status === "live")).toHaveLength(0);
    await waitFor(() => expect(within(dlg).queryByTestId("batch-go")).not.toBeNull(), { timeout: 5000 });
    await typeLiveIf(u, dlg);
    await u.click(within(dlg).getByTestId("batch-go"));
    await waitFor(() => expect(mine().filter((x) => x.status === "live")).toHaveLength(1));
  });

  it("when the server's figure is known and not down, no pause applies even though this tab's book would have paused", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    acc().dayPnlUsd = 12;
    mine().push(strat(9, { name: "Down in this tab", status: "live", tradingMode: "live", pnlHistory: [{ day: "2026-09-01", pnl: "5000" }] }));
    addBuilderLeg();
    renderWithProviders(<Workspace />);
    serveMarket();
    const u = userEvent.setup();
    const preview = await toLivePreview(u);
    await waitFor(() => expect(within(preview).getByTestId("venue-preview").dataset["ok"]).toBe("true"));
    expect(within(preview).queryByTestId("mindful-pause")).toBeNull();
    expect(within(preview).getByTestId("trade-now")).toBeTruthy();
  });

  it("a live add in the workbench waits for the server's pause: the block and the countdown replace the hold button until it ends", async () => {
    connect();
    acc().settings.mindful = { enabled: true, thresholdUsd: "0", pauseSeconds: 10 };
    acc().dayPnlUsd = -250;
    const at = "2026-09-08T10:00:00Z";
    mine().push(strat(1, { status: "live", tradingMode: "live", orderBatchId: "web-seed", orders: [{ id: "ord_1", legId: "leg_1", purpose: "entry", batchId: "web-seed", orderType: "market", limitPrice: null, clientOrderId: "hc-leg_1-1", venueOrderId: "700001", symbol: CALL.symbol, side: "buy", size: 10, state: "filled", fillPrice: "1200", error: null, attempts: 1, createdAt: at, updatedAt: at }] }));
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByTestId("live-card")).toBeTruthy());
    await u.click(within(panel()).getByTestId("card-adjust"));
    const wb = await screen.findByTestId("adjust-workbench");
    serveMarket();
    await waitFor(() => expect(within(wb).getAllByTestId("wb-chain-row").length).toBeGreaterThan(0), { timeout: 5000 });
    await u.click(within(within(wb).getAllByTestId("wb-chain-row")[4]!).getByTestId("wb-chain-buy-put"));
    await u.click(within(wb).getByTestId("adjust-review"));
    const confirm = await screen.findByTestId("adjust-confirm");
    await waitFor(() => expect(within(confirm).getByTestId("adjust-venue").dataset["ok"]).toBe("true"));
    const pause = within(confirm).getByTestId("mindful-pause");
    expect(pause.dataset["source"]).toBe("server");
    expect(within(pause).getByTestId("mindful-day-pnl").textContent).toBe("−$250.00");
    expect(within(confirm).queryByTestId("adjust-apply")).toBeNull();
    expect(within(confirm).getByTestId("mindful-countdown")).toBeTruthy();
    const apply = await within(confirm).findByTestId("adjust-apply", {}, { timeout: 5000 });
    await typeLiveIf(u, confirm);
    await hold(apply);
    await waitFor(() => expect(mine()[0]!.legs).toHaveLength(2));
    await u.click(within(confirm).getByTestId("adjust-done"));
    await waitFor(() => expect(screen.queryByTestId("adjust-confirm")).toBeNull());
  });
});

describe("HC-TR-354 the Sync message on the Live tab (ADR-176)", () => {
  it("HC-TR-354 a sync that leaves an order unconfirmed says so, and does not say Synced", async () => {
    connect();
    const at = "2026-09-08T10:00:00Z";
    mine().push(strat(1, { status: "live", tradingMode: "live", orderBatchId: "web-seed", orders: [{ id: "ord_1", legId: "leg_1", purpose: "entry", batchId: "web-seed", orderType: "market", limitPrice: null, clientOrderId: "hc-leg_1-1", venueOrderId: null, symbol: CALL.symbol, side: "buy", size: 10, state: "pending", fillPrice: null, error: "Order may not have reached Delta (timed out); reconcile before retrying", attempts: 1, createdAt: at, updatedAt: at }] }));
    useUiStore.setState({ workspaceTab: "live" });
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    const u = userEvent.setup();
    await waitFor(() => expect(within(panel()).getByTestId("live-card")).toBeTruthy());
    // the mock answers the strategy as it is: the order is still pending with no exchange order id
    await u.click(within(panel()).getByTestId("card-sync"));
    await waitFor(() => expect(screen.getByText("Not confirmed yet")).toBeTruthy());
    expect(screen.getByText("The exchange has not confirmed 1 order. HapieCoin sends nothing again by itself; sync again in a minute")).toBeTruthy();
    expect(screen.queryByText("Synced")).toBeNull();
  });
});
