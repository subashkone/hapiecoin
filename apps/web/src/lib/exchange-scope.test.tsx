// HC-TR-346..350 (ADR-173): the trade lists (Paper, Live, Journal, My strategies) show the trades of the exchange in
// the header; the Exchange chips, each with its count, lead to another exchange's trades or to all of them; no trade
// on another exchange goes out of view without a count, a way back and the checks that keep it safe. Every case also
// pins the other side: with every trade on the header's exchange nothing is offered and nothing is narrowed.
import type { Strategy, StrategyLeg } from "@hapiecoin/schema";
import { chainTopic } from "@hapiecoin/schema";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket, installMockFetch, renderWithProviders, type MockFetch } from "../../test/helpers";
import { searchParamsMock } from "../../test/next-mocks";
import { buildChain } from "../../test/fixtures/chain";
import { JournalPanel } from "@/components/trading/JournalPanel";
import { Workspace } from "@/components/workspace/Workspace";
import { USD } from "./money";
import { UI_STORAGE_KEY, useUiStore } from "./store";
import { elsewhere, exchangeLabel, inScope, scopeFor, venuesInPlay } from "./strategy/exchange-scope";
import { journalCsv, closedTrades } from "./strategy/journal";
import type { PaperBook } from "./strategy/usePaper";

const FLAG = "NEXT_PUBLIC_PREVIEW_VENUES";
const EMAIL = "scope@example.com";
let mock: MockFetch;
const acc = () => mock.state.accounts.get(EMAIL)!;
const mine = () => acc().strategies;

const CALL: StrategyLeg = { id: "leg_a", kind: "call", side: "buy", strike: "80000", expiry: "2026-09-25", symbol: "C-BTC-80000-250926", lots: 10, price: "1200", entryPrice: "1200", exitPrice: null, iv: 0.5, status: "open", isAdjustment: false, position: 0, openedAt: "2026-09-08T10:00:00Z", closedAt: null, orderId: null };
const DERIBIT = { venue: "deribit" as const, brokerId: null, legs: [{ ...CALL, id: "leg_d", symbol: "BTC-25SEP26-80000-C" }] };
const COINSWITCH = { venue: "coinswitch" as const, brokerId: null, legs: [{ ...CALL, id: "leg_c", symbol: "BTC-25SEP26-80000-C-USDT" }] };
/** An open paper trade on Delta Exchange India whose realised P&L is its number: the tab's Total P&L adds those up. */
function strat(i: number, over: Partial<Strategy> = {}): Strategy {
  const at = `2026-09-0${(i % 8) + 1}T10:00:00Z`;
  return { id: `strat_${i}`, name: `Trade ${i}`, asset: "BTC", venue: "delta_india", status: "paper", tradingMode: "paper", templateName: "Custom", brokerId: "brk_delta", legs: [{ ...CALL, id: `leg_${i}` }], realizedPnl: String(i), pnlHistory: [], notes: "", tags: [], orderBatchId: null, orders: [], adjustments: [], startedAt: at, closedAt: null, createdAt: at, updatedAt: at, ...over };
}
const live = (i: number, over: Partial<Strategy> = {}) => strat(i, { status: "live", tradingMode: "live", ...over });
const done = (i: number, pnl: string, over: Partial<Strategy> = {}) => {
  const closedAt = `2026-09-1${i % 9}T12:00:00Z`;
  return strat(i, { status: "archived", closedAt, closeReason: "target", realizedPnl: pnl, legs: [{ ...CALL, id: `leg_${i}`, status: "squared_off", exitPrice: "1300", closedAt }], ...over });
};
function connect() {
  acc().credentials = [{ id: "crd_main", label: "Main", brokerId: "brk_delta", apiKeyMasked: "****ab12", connectedAt: "2026-09-08T09:00:00Z", whitelistedIp: "203.0.113.10" }];
}
const ids = (kind: "paper" | "live" = "paper") => screen.queryAllByTestId(`${kind}-card`).map((c) => c.dataset["id"]).sort();
const count = (id: string) => screen.getByTestId(id).dataset["count"];
const pressed = (id: string) => screen.getByTestId(id).getAttribute("aria-pressed");
function desk(tab: "paper" | "live" | "builder" = "paper") {
  useUiStore.setState({ workspaceTab: tab });
  renderWithProviders(<Workspace />);
  act(() => FakeSocket.last().open());
  return userEvent.setup();
}

beforeEach(() => {
  delete process.env[FLAG];
  FakeSocket.reset();
  mock = installMockFetch();
  mock.loginAs(EMAIL);
  searchParamsMock.value = new URLSearchParams();
  HTMLCanvasElement.prototype.getContext = vi.fn(() => new Proxy({} as CanvasRenderingContext2D, { get: () => () => undefined, set: () => true })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  useUiStore.setState({ venue: "delta_india", asset: "BTC", legs: { BTC: [], ETH: [], XAUT: [] }, tradeFlow: null, adjust: null, paneSource: null, dialog: null, detailsId: null, workspaceTab: "paper", builderTab: "builder", listScope: null, venueSwitch: null });
});
afterEach(() => {
  delete process.env[FLAG];
  searchParamsMock.value = new URLSearchParams();
  vi.useRealTimers();
  mock.restore();
});

describe("HC-TR-346 the rule: which exchange a list shows", () => {
  const D = { venue: "delta_india" as const };
  const R = { venue: "deribit" as const };
  const C = { venue: "coinswitch" as const };

  it("the exchanges in play are those that hold a row and the header's, in the registry's order", () => {
    expect(venuesInPlay([], "delta_india")).toEqual(["delta_india"]);
    expect(venuesInPlay([D, D], "delta_india")).toEqual(["delta_india"]);
    expect(venuesInPlay([C, R, D], "delta_india")).toEqual(["delta_india", "deribit", "coinswitch"]);
    expect(venuesInPlay([D], "coinswitch")).toEqual(["delta_india", "coinswitch"]); // the header's exchange counts with nothing on it
  });

  it("with one exchange in play there is no scope, whatever was picked", () => {
    expect(scopeFor(["delta_india"], "delta_india", null)).toBeNull();
    expect(scopeFor(["delta_india"], "delta_india", { choice: "deribit", at: "delta_india" })).toBeNull();
    expect(scopeFor(["delta_india"], "delta_india", { choice: "all", at: "delta_india" })).toBeNull();
  });

  it("with two it is the header's exchange, unless the trader picked otherwise while the header showed it", () => {
    const both = ["delta_india", "deribit"] as const;
    expect(scopeFor(both, "delta_india", null)).toBe("delta_india");
    expect(scopeFor(both, "deribit", null)).toBe("deribit");
    expect(scopeFor(both, "delta_india", { choice: "all", at: "delta_india" })).toBeNull();
    expect(scopeFor(both, "delta_india", { choice: "deribit", at: "delta_india" })).toBe("deribit");
    expect(scopeFor(both, "deribit", { choice: "all", at: "delta_india" })).toBe("deribit"); // picked under another header: not in force
    expect(scopeFor(both, "delta_india", { choice: "coinswitch", at: "delta_india" })).toBe("delta_india"); // nothing there on this list
  });

  it("the rows of a scope; without one, the very same array", () => {
    const rows = [D, R, D];
    expect(inScope(rows, null)).toBe(rows);
    expect(inScope(rows, "deribit")).toEqual([R]);
    expect(inScope(rows, "coinswitch")).toEqual([]);
  });

  it("says where the rows out of view are", () => {
    expect(elsewhere([D, D, R, C], "coinswitch")).toBe("2 on Delta India · 1 on Deribit");
    expect(elsewhere([D, D], "deribit")).toBe("2 on Delta India");
    expect(elsewhere([D, D], "delta_india")).toBe("");
    expect(elsewhere([D, R], null)).toBe("");
    expect(exchangeLabel("delta_india")).toBe("Delta India");
  });

  it("the pick is the header's to reset: a venue switch drops it, the header's own exchange is no pick, and it is never saved", () => {
    const st = () => useUiStore.getState();
    st().setListScope("all");
    expect(st().listScope).toEqual({ choice: "all", at: "delta_india" });
    st().setListScope("delta_india"); // the header's exchange: back to following the header
    expect(st().listScope).toBeNull();
    st().setListScope("deribit");
    expect(st().listScope).toEqual({ choice: "deribit", at: "delta_india" });
    const saved = JSON.parse(localStorage.getItem(UI_STORAGE_KEY) ?? "{}") as { state?: Record<string, unknown> };
    expect(saved.state).toBeDefined(); // the store does save: the pick is simply not among what it saves
    expect(saved.state).not.toHaveProperty("listScope");
    st().setVenue("deribit");
    expect(st().listScope).toBeNull();
    st().setListScope("all");
    st().setListScope(null);
    expect(st().listScope).toBeNull();
    st().setVenue("delta_india");
  });
});

describe("HC-TR-346 the Paper list follows the exchange in the header", () => {
  it("an account with every trade on Delta Exchange India sees no Exchange chips, every trade and the figures it saw", async () => {
    mine().push(strat(2), strat(4), done(6, "20"));
    desk();
    await waitFor(() => expect(screen.getByTestId("paper-panel").dataset["count"]).toBe("2"));
    expect(screen.queryByTestId("paper-exchanges")).toBeNull();
    expect(ids()).toEqual(["strat_2", "strat_4"]);
    expect(screen.queryByTestId("card-venue")).toBeNull();
    expect(screen.queryByTestId("paper-summary")).toBeNull();
    expect(screen.getByTestId("paper-total").textContent).toBe("+$6.00");
    expect(count("paper-life-closed")).toBe("1");
    expect(screen.getByTestId("paper-count").textContent).toBe("2");
  });

  it("with trades on two exchanges the list shows the header's, and the chips count each", async () => {
    mine().push(strat(2), strat(4), strat(6, DERIBIT), done(8, "20", DERIBIT));
    const u = desk();
    await waitFor(() => expect(screen.getByTestId("paper-panel").dataset["count"]).toBe("2"));
    expect(ids()).toEqual(["strat_2", "strat_4"]);
    expect([count("paper-exchange-all"), count("paper-exchange-delta_india"), count("paper-exchange-deribit")]).toEqual(["3", "2", "1"]);
    expect(screen.queryByTestId("paper-exchange-coinswitch")).toBeNull(); // nothing there: no chip
    expect([pressed("paper-exchange-all"), pressed("paper-exchange-delta_india"), pressed("paper-exchange-deribit")]).toEqual(["false", "true", "false"]);
    expect(screen.queryByTestId("card-venue")).toBeNull(); // one exchange on screen: the pressed chip names it
    expect(count("paper-life-closed")).toBe("0"); // the closed Deribit trade is the other exchange's
    // HC-TR-348: the tab's pill still counts every exchange
    expect(screen.getByTestId("paper-count").textContent).toBe("3");
    // the chips count under the status chip in force
    await u.click(screen.getByTestId("paper-life-closed"));
    expect([count("paper-exchange-all"), count("paper-exchange-delta_india"), count("paper-exchange-deribit")]).toEqual(["1", "0", "1"]);
  });

  it("\"All\" shows every trade and each card names its exchange; another exchange's chip shows that exchange alone", async () => {
    mine().push(strat(2), strat(4), strat(6, DERIBIT));
    const u = desk();
    await waitFor(() => expect(ids()).toEqual(["strat_2", "strat_4"]));
    await u.click(screen.getByTestId("paper-exchange-all"));
    expect(ids()).toEqual(["strat_2", "strat_4", "strat_6"]);
    expect(screen.getByTestId("paper-panel").dataset["count"]).toBe("3");
    const named = Object.fromEntries(screen.getAllByTestId("paper-card").map((c): [string, string | null] => [c.dataset["id"] ?? "", within(c).getByTestId("card-venue").textContent]));
    expect(named).toEqual({ strat_2: "Delta India", strat_4: "Delta India", strat_6: "Deribit" });
    await u.click(screen.getByTestId("paper-exchange-deribit"));
    expect(ids()).toEqual(["strat_6"]);
    expect(pressed("paper-exchange-deribit")).toBe("true");
    expect(screen.queryByTestId("card-venue")).toBeNull();
    expect(useUiStore.getState().venue).toBe("delta_india"); // a chip narrows the list; it never switches the exchange
    // the header's own chip goes back to following the header
    await u.click(screen.getByTestId("paper-exchange-delta_india"));
    expect(ids()).toEqual(["strat_2", "strat_4"]);
    expect(useUiStore.getState().listScope).toBeNull();
  });

  it("on CoinSwitch the list shows the CoinSwitch trade and not Delta's, which stay one chip away", async () => {
    process.env[FLAG] = "coinswitch";
    useUiStore.setState({ venue: "coinswitch" });
    mine().push(strat(2), strat(4), strat(6, COINSWITCH));
    const u = desk();
    await waitFor(() => expect(ids()).toEqual(["strat_6"]));
    expect(screen.getByTestId("paper-panel").dataset["count"]).toBe("1");
    expect([count("paper-exchange-all"), count("paper-exchange-delta_india"), count("paper-exchange-coinswitch")]).toEqual(["3", "2", "1"]);
    expect(pressed("paper-exchange-coinswitch")).toBe("true");
    expect(screen.getByTestId("paper-total").textContent).toBe("+$6.00"); // the CoinSwitch trade alone
    await u.click(screen.getByTestId("paper-exchange-delta_india"));
    expect(ids()).toEqual(["strat_2", "strat_4"]);
    expect(useUiStore.getState().venue).toBe("coinswitch");
  });

  it("the list goes with the header: after a switch it shows the new exchange's trades, and an earlier \"All\" is forgotten", async () => {
    mine().push(strat(2), strat(4), strat(6, DERIBIT));
    const u = desk();
    await waitFor(() => expect(ids()).toEqual(["strat_2", "strat_4"]));
    await u.click(screen.getByTestId("paper-exchange-all"));
    expect(ids()).toHaveLength(3);
    act(() => useUiStore.getState().requestVenue("deribit"));
    await waitFor(() => expect(ids()).toEqual(["strat_6"]));
    expect(pressed("paper-exchange-deribit")).toBe("true");
    // the pane follows a trade of the exchange on screen, not the first trade of the account
    await waitFor(() => expect(useUiStore.getState().paneSource).toEqual({ kind: "strategy", id: "strat_6" }));
    act(() => useUiStore.getState().requestVenue("delta_india"));
    await waitFor(() => expect(ids()).toEqual(["strat_2", "strat_4"]));
  });
});

describe("HC-TR-347 the figures of the tab are the shown exchange's", () => {
  it("Total P&L adds up the shown exchange's trades; under \"All\" it is the figure it was before", async () => {
    mine().push(strat(2), strat(4), strat(6, DERIBIT));
    const u = desk();
    await waitFor(() => expect(ids()).toEqual(["strat_2", "strat_4"]));
    expect(screen.getByTestId("paper-total").textContent).toBe("+$6.00");
    expect(screen.getByTestId("paper-strip").textContent).toContain("2 trades");
    await u.click(screen.getByTestId("paper-exchange-deribit"));
    expect(screen.getByTestId("paper-total").textContent).toBe("+$6.00"); // the one Deribit trade made 6 too
    expect(screen.getByTestId("paper-strip").textContent).toContain("1 trade ·");
    await u.click(screen.getByTestId("paper-exchange-all"));
    expect(screen.getByTestId("paper-total").textContent).toBe("+$12.00");
    expect(screen.getByTestId("paper-strip").textContent).toContain("3 trades");
  });

  it("Net Δ and Margin used price the shown exchange's trades only", async () => {
    // two Delta paper trades, seen from Deribit: nothing of Deribit's to price, and under "All" Delta's book is priced
    mine().push(strat(2), strat(4));
    useUiStore.setState({ venue: "deribit" });
    const u = desk();
    act(() => {
      FakeSocket.last().receive({ t: "spot", s: "BTC", p: "79521", c24: 0.4 });
      FakeSocket.last().receive({ t: "snap", topic: chainTopic("delta_india", "BTC", "2026-09-25"), seq: 0, rows: buildChain("BTC", "2026-09-25") });
    });
    await waitFor(() => expect(screen.getByTestId("paper-empty").textContent).toContain("No paper trades on Deribit yet"));
    expect(screen.getByTestId("paper-strip").dataset["portfolio"]).toBe("empty");
    expect(screen.getByTestId("paper-net-delta").textContent).toBe("—");
    await u.click(screen.getByTestId("paper-exchange-all"));
    await waitFor(() => expect(screen.getByTestId("paper-strip").dataset["portfolio"]).toBe("ready"), { timeout: 8000 });
    expect(screen.getByTestId("paper-net-delta").textContent).toMatch(/^[+-]\d\.\d{4}$/);
    await u.click(screen.getByTestId("paper-exchange-deribit"));
    await waitFor(() => expect(screen.getByTestId("paper-strip").dataset["portfolio"]).toBe("empty"), { timeout: 8000 });
    expect(screen.getByTestId("paper-net-delta").textContent).toBe("—");
    expect(screen.getByTestId("paper-margin-used").textContent).toBe("—");
  });

  it("the line that adds up the list names the exchange when there is a choice", async () => {
    mine().push(strat(2), strat(6, DERIBIT), done(4, "5"), done(8, "7", DERIBIT));
    const u = desk();
    await waitFor(() => expect(ids()).toEqual(["strat_2"]));
    await u.click(screen.getByTestId("paper-life-closed"));
    expect(screen.getByTestId("paper-summary-scope").textContent).toBe("Delta India · All coins");
    expect(screen.getByTestId("paper-summary").dataset["trades"]).toBe("1");
    await u.click(screen.getByTestId("paper-exchange-all"));
    expect(screen.getByTestId("paper-summary-scope").textContent).toBe("All exchanges · All coins");
    expect(screen.getByTestId("paper-summary").dataset["trades"]).toBe("2");
    expect(screen.getByTestId("paper-summary-total").textContent).toBe("+$12.00");
  });

  it("on an exchange with no live trading the Live tab does not borrow Delta's connection or its positions", async () => {
    mock.loginAs(EMAIL);
    connect();
    mine().push(live(2));
    useUiStore.setState({ venue: "deribit" });
    const u = desk("live");
    await waitFor(() => expect(screen.getByTestId("live-empty").textContent).toContain("No live trades on Deribit"));
    expect(screen.getByTestId("live-empty").textContent).toContain("Deribit is data-only on HapieCoin · 1 on Delta India");
    expect(screen.getByTestId("live-exchange-chip").textContent).toBe("no live trading on Deribit");
    expect(screen.getByTestId("live-exchange-chip").dataset["state"]).toBe("unavailable");
    expect(screen.queryByTestId("net-positions")).toBeNull();
    expect(screen.getByTestId("live-count").textContent).toContain("1"); // HC-TR-348: the red pill still says a live trade is running
    await u.click(screen.getByTestId("live-exchanges-show-all"));
    expect(ids("live")).toEqual(["strat_2"]);
    expect(screen.getByTestId("live-exchange-chip").textContent).toContain("exchange connected");
    expect(screen.getByTestId("net-positions")).toBeTruthy();
  });

  it("on Delta Exchange India the Live tab says what it said: connected, with the exchange's positions", async () => {
    connect();
    mine().push(live(2));
    desk("live");
    await waitFor(() => expect(ids("live")).toEqual(["strat_2"]));
    expect(screen.getByTestId("live-exchange-chip").textContent).toContain("exchange connected");
    expect(screen.getByTestId("live-exchange-chip").dataset["state"]).toBeUndefined();
    expect(screen.getByTestId("net-positions")).toBeTruthy();
    expect(screen.queryByTestId("live-exchanges")).toBeNull();
  });

  it("with no trade anywhere the Live tab of a data-only exchange still does not say \"exchange connected\"", async () => {
    connect();
    useUiStore.setState({ venue: "deribit" });
    desk("live");
    await waitFor(() => expect(screen.getByTestId("live-empty").textContent).toContain("No live trades")); // the list has loaded
    expect(screen.getByTestId("live-exchange-chip").textContent).toBe("no live trading on Deribit");
    expect(screen.queryByTestId("live-exchanges")).toBeNull();
    expect(screen.queryByTestId("live-exchanges-show-all")).toBeNull(); // nothing elsewhere to show
    expect(screen.queryByTestId("net-positions")).toBeNull();
  });
});

describe("HC-TR-348 nothing on another exchange goes out of view silently", () => {
  it("an empty list names where the other trades are, and \"Show all exchanges\" shows them", async () => {
    process.env[FLAG] = "coinswitch";
    useUiStore.setState({ venue: "coinswitch" });
    mine().push(strat(2), strat(4), strat(6, DERIBIT));
    const u = desk();
    await waitFor(() => expect(screen.getByTestId("paper-empty").textContent).toContain("No paper trades on CoinSwitch yet"));
    expect(screen.getByTestId("paper-empty").textContent).toContain("2 on Delta India · 1 on Deribit");
    expect([count("paper-exchange-all"), count("paper-exchange-delta_india"), count("paper-exchange-deribit"), count("paper-exchange-coinswitch")]).toEqual(["3", "2", "1", "0"]);
    expect(pressed("paper-exchange-coinswitch")).toBe("true");
    expect(screen.getByTestId("paper-count").textContent).toBe("3");
    await u.click(screen.getByTestId("paper-exchanges-show-all"));
    expect(ids()).toEqual(["strat_2", "strat_4", "strat_6"]);
    expect(pressed("paper-exchange-all")).toBe("true");
  });

  it("a status with nothing on the shown exchange says where that status has trades; one with nothing anywhere is not blamed on the exchange", async () => {
    mine().push(strat(2), done(8, "7", DERIBIT));
    const u = desk();
    await waitFor(() => expect(ids()).toEqual(["strat_2"]));
    await u.click(screen.getByTestId("paper-life-closed"));
    expect(screen.getByTestId("paper-empty").textContent).toContain("No closed paper trades on Delta India");
    expect(screen.getByTestId("paper-empty").textContent).toContain("1 on Deribit");
    await u.click(screen.getByTestId("paper-life-expiring"));
    expect(screen.getByTestId("paper-empty").textContent).toContain("Nothing expires within a day");
    expect(screen.queryByTestId("paper-exchanges-show-all")).toBeNull();
  });

  it("a trade out of view with an exit that did not finish turns its exchange's chip amber and says why", async () => {
    connect();
    mine().push(live(2, { exitIncompleteAt: "2026-09-09T10:00:00Z" }), live(4));
    useUiStore.setState({ venue: "deribit" });
    const u = desk("live");
    await waitFor(() => expect(screen.getByTestId("live-exchange-delta_india").dataset["attention"]).toBe("true"));
    expect(screen.getByTestId("live-exchange-delta_india").getAttribute("title")).toBe("Delta India: 1 with an exit incomplete");
    expect(screen.getByTestId("live-exchange-deribit").dataset["attention"]).toBeUndefined();
    // in view it is the card that says it, not the chip
    await u.click(screen.getByTestId("live-exchange-delta_india"));
    expect(screen.getByTestId("live-exchange-delta_india").dataset["attention"]).toBeUndefined();
    expect(screen.getByTestId("card-exit-incomplete")).toBeTruthy();
  });

  it("a quiet trade out of view marks nothing", async () => {
    connect();
    mine().push(live(2));
    useUiStore.setState({ venue: "deribit" });
    desk("live");
    await waitFor(() => expect(count("live-exchange-delta_india")).toBe("1"));
    // judged only once the exchange's positions were read and compared: before that nothing could be out of sync
    await waitFor(() => expect(mock.calls.some((c) => c.method === "GET" && c.url.includes("/positions"))).toBe(true), { timeout: 5000 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.getByTestId("live-exchange-delta_india").dataset["attention"]).toBeUndefined();
    expect(screen.getByTestId("live-exchange-delta_india").getAttribute("title")).toBe("Only trades on Delta India");
  });

  it("the out-of-sync check still reads the exchange for a live trade out of view, and its chip says so", async () => {
    connect();
    mine().push(live(2, { name: "Gone", legs: [{ ...CALL, id: "leg_gone", kind: "put", side: "sell", strike: "78000", symbol: "P-BTC-78000-250926", price: "900", entryPrice: "900" }] }));
    acc().venueGone = new Set(["P-BTC-78000-250926"]);
    useUiStore.setState({ venue: "deribit" });
    const u = desk("live");
    await waitFor(() => expect(screen.getByTestId("live-exchange-delta_india").dataset["attention"]).toBe("true"), { timeout: 5000 });
    expect(screen.getByTestId("live-exchange-delta_india").getAttribute("title")).toBe("Delta India: 1 out of sync with the exchange");
    expect(screen.queryByTestId("live-drift-banner")).toBeNull(); // the banner counts what the list shows
    await u.click(screen.getByTestId("live-exchange-delta_india"));
    await waitFor(() => expect(screen.getByTestId("live-drift-banner").dataset["count"]).toBe("1"));
  });

  it("a live order still pending on a trade out of view keeps the list polling", async () => {
    const at = "2026-09-08T10:00:00Z";
    connect();
    mine().push(live(2, { orderBatchId: "web-seed", legs: [{ ...CALL, id: "leg_2", entryPrice: null }], orders: [{ id: "ord_1", legId: "leg_2", purpose: "entry", batchId: "web-seed", orderType: "limit", limitPrice: "1150.0", clientOrderId: "hc-leg_2-1", venueOrderId: "700001", symbol: CALL.symbol, side: "buy", size: 10, state: "pending", fillPrice: null, error: null, attempts: 1, createdAt: at, updatedAt: at }] }));
    useUiStore.setState({ venue: "deribit" });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    desk("live");
    await waitFor(() => expect(count("live-exchange-delta_india")).toBe("1"));
    const reads = () => mock.calls.filter((c) => c.method === "GET" && /\/strategies(\?|$)/.test(c.url)).length;
    const before = reads();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });
    expect(reads() - before).toBeGreaterThanOrEqual(1);
  });

  it("and with nothing pending the list is not read again by the clock (the control for the test above)", async () => {
    connect();
    mine().push(live(2));
    useUiStore.setState({ venue: "deribit" });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    desk("live");
    await waitFor(() => expect(count("live-exchange-delta_india")).toBe("1"));
    const reads = () => mock.calls.filter((c) => c.method === "GET" && /\/strategies(\?|$)/.test(c.url)).length;
    const before = reads();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });
    expect(reads()).toBe(before);
  });

  it("a positions read that fails for a trade out of view says so on the chip", async () => {
    connect();
    mine().push(live(2));
    acc().venueDown = true;
    useUiStore.setState({ venue: "deribit" });
    desk("live");
    await waitFor(() => expect(screen.getByTestId("live-exchange-delta_india").dataset["attention"]).toBe("true"), { timeout: 8000 });
    expect(screen.getByTestId("live-exchange-delta_india").getAttribute("title")).toBe("Delta India: the exchange's positions could not be read, the out-of-sync check is paused");
  });

  it("a trade out of view that expires within a day marks its chip, and the Expiring list says where it is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-10T08:00:00Z")); // the leg below settles at 12:00 UTC today
    mine().push(strat(2, { legs: [{ ...CALL, id: "leg_2", expiry: "2026-09-10", symbol: "C-BTC-80000-100926" }] }), strat(4));
    useUiStore.setState({ venue: "deribit" });
    const u = desk();
    await waitFor(() => expect(screen.getByTestId("paper-exchange-delta_india").dataset["attention"]).toBe("true"));
    expect(screen.getByTestId("paper-exchange-delta_india").getAttribute("title")).toBe("Delta India: 1 expiring within a day");
    await u.click(screen.getByTestId("paper-life-expiring"));
    expect(screen.getByTestId("paper-empty").textContent).toContain("Nothing expires within a day on Deribit");
    expect(screen.getByTestId("paper-empty").textContent).toContain("1 on Delta India");
  });

  it("a tab whose only trades are another exchange's closed ones does not read as an empty account", async () => {
    mine().push(done(8, "7", DERIBIT), done(6, "3", DERIBIT));
    const u = desk();
    await waitFor(() => expect(screen.getByTestId("paper-empty").textContent).toContain("No paper trades on Delta India yet"));
    expect(screen.getByTestId("paper-empty").textContent).toContain("2 on Deribit, under another status");
    await u.click(screen.getByTestId("paper-exchanges-show-all"));
    expect(count("paper-life-closed")).toBe("2");
  });

  it("Trade All → Live offers the shown exchange's paper trades and no other's", async () => {
    connect();
    mine().push(strat(2), strat(4), strat(6, DERIBIT));
    useUiStore.setState({ venue: "deribit" });
    const u = desk();
    await waitFor(() => expect(ids()).toEqual(["strat_6"]));
    await u.click(screen.getByTestId("trade-all-live"));
    expect(within(screen.getByTestId("batch-live")).queryAllByTestId("batch-row")).toHaveLength(0); // Deribit has no live trading, and Delta's trades are not on screen
    await u.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("batch-live")).toBeNull());
    await u.click(screen.getByTestId("paper-exchange-delta_india"));
    expect(ids()).toEqual(["strat_2", "strat_4"]);
    await u.click(screen.getByTestId("trade-all-live"));
    expect(within(screen.getByTestId("batch-live")).getAllByTestId("batch-row")).toHaveLength(2);
  });

  it("a trade just placed is in the list it lands on: an earlier pick of another exchange gives way, \"All\" stays", async () => {
    const draft = (i: number) => strat(i, { status: "draft", tradingMode: null, startedAt: null, name: `Draft ${i}` });
    mine().push(strat(2), strat(6, DERIBIT), draft(1), draft(3));
    const u = desk();
    act(() => {
      FakeSocket.last().receive({ t: "spot", s: "BTC", p: "79521", c24: 0.4 });
      FakeSocket.last().receive({ t: "snap", topic: chainTopic("delta_india", "BTC", "2026-09-25"), seq: 0, rows: buildChain("BTC", "2026-09-25") });
    });
    await waitFor(() => expect(ids()).toEqual(["strat_2"]));
    const place = async (id: string) => {
      act(() => useUiStore.getState().openTrade({ strategyId: id, mode: "paper" }));
      await u.click(within(screen.getByTestId("trade-mode")).getByTestId("trade-continue"));
      await u.click(within(await screen.findByTestId("trade-preview")).getByTestId("trade-now"));
      await waitFor(() => expect(mine().find((s) => s.id === id)!.status).toBe("paper"));
    };
    await u.click(screen.getByTestId("paper-exchange-deribit"));
    expect(ids()).toEqual(["strat_6"]);
    await place("strat_1");
    await waitFor(() => expect(ids()).toEqual(["strat_1", "strat_2"])); // back on Delta Exchange India, with the new trade
    expect(useUiStore.getState().listScope).toBeNull();
    await u.click(screen.getByTestId("paper-exchange-all"));
    await place("strat_3");
    await waitFor(() => expect(ids()).toEqual(["strat_1", "strat_2", "strat_3", "strat_6"]));
    expect(useUiStore.getState().listScope).toEqual({ choice: "all", at: "delta_india" });
  });

  it("a link to a trade on another exchange turns the list to that exchange", async () => {
    mine().push(strat(2), strat(4), strat(6, DERIBIT));
    searchParamsMock.value = new URLSearchParams("tab=paper&strategy=strat_6");
    useUiStore.getState().followStrategy("strat_6", true); // as the Autopilot screen does before it links
    desk();
    const u = userEvent.setup();
    await waitFor(() => expect(ids()).toEqual(["strat_6"]));
    expect(pressed("paper-exchange-deribit")).toBe("true");
    expect(useUiStore.getState().venue).toBe("delta_india");
    // the list turned once: a chip pressed afterwards is not pulled back to the linked trade's exchange
    await u.click(screen.getByTestId("paper-exchange-delta_india"));
    expect(ids()).toEqual(["strat_2", "strat_4"]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(ids()).toEqual(["strat_2", "strat_4"]);
  });

  it("the same link after a reload, when the pane follows nothing yet, still turns the list to the trade's exchange", async () => {
    mine().push(strat(2), strat(4), strat(6, DERIBIT));
    searchParamsMock.value = new URLSearchParams("tab=paper&strategy=strat_6");
    desk();
    await waitFor(() => expect(ids()).toEqual(["strat_6"]));
    expect(pressed("paper-exchange-deribit")).toBe("true");
    // the link turns the list once: after the header is switched away and back, the list is the header's again
    act(() => useUiStore.getState().requestVenue("deribit"));
    await waitFor(() => expect(useUiStore.getState().venue).toBe("deribit"));
    act(() => useUiStore.getState().requestVenue("delta_india"));
    await waitFor(() => expect(ids()).toEqual(["strat_2", "strat_4"]));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(ids()).toEqual(["strat_2", "strat_4"]);
  });
});

describe("HC-TR-349 the Journal follows the exchange in the header", () => {
  const book: PaperBook = { priceOf: () => null, pnlOf: () => ({ unrealized: 0, realized: 0, total: 0, openLegs: 0, byLeg: new Map() }), spotOf: () => null, lotSizeOf: () => "0.001", money: USD, accountLabel: () => null, brokerName: () => "Delta India", version: 0 };
  const half = (i: number, over: Partial<Strategy> = {}) => strat(i, { legs: [{ ...CALL, id: `open_${i}` }, { ...CALL, id: `shut_${i}`, side: "sell", status: "squared_off", exitPrice: "980", closedAt: "2026-09-09T10:00:00Z" }], ...over });
  const rows = () => screen.queryAllByTestId("journal-trade").map((r) => r.dataset["id"]).sort();

  it("a one-exchange journal has no chips and the export it always had", async () => {
    mine().push(done(2, "1.44"), done(4, "-1.32"), half(6));
    renderWithProviders(<JournalPanel book={book} />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("journal-panel").dataset["count"]).toBe("2"));
    expect(screen.queryByTestId("journal-exchanges")).toBeNull();
    expect(screen.queryByTestId("trade-venue")).toBeNull();
    expect(screen.queryByTestId("closed-leg-venue")).toBeNull();
    await u.click(screen.getByTestId("journal-csv"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toContain("id,name,mode"));
    expect((await navigator.clipboard.readText()).split("\n")[0]).toBe("id,name,mode,asset,template,legs,opened,closed,days,realized_pnl,close_reason,tags,notes,account");
  });

  it("the trades, the statistics, the curve and the closed legs are the shown exchange's; \"All\" names each trade's exchange", async () => {
    mine().push(done(2, "1.44"), done(4, "-1.32", DERIBIT), half(6), half(8, { ...DERIBIT, legs: [{ ...DERIBIT.legs[0]!, id: "open_8" }, { ...DERIBIT.legs[0]!, id: "shut_8", side: "sell", status: "squared_off", exitPrice: "980", closedAt: "2026-09-09T11:00:00Z" }] }));
    renderWithProviders(<JournalPanel book={book} />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("journal-panel").dataset["count"]).toBe("1"));
    expect(rows()).toEqual(["strat_2"]);
    expect([count("journal-exchange-all"), count("journal-exchange-delta_india"), count("journal-exchange-deribit")]).toEqual(["2", "1", "1"]);
    expect(screen.getByTestId("stat-trades").textContent).toBe("1");
    expect(screen.getByTestId("stat-winrate").textContent).toBe("100%");
    expect(screen.getByTestId("journal-net").textContent).toContain("+$1.44");
    expect(screen.getByTestId("journal-closed-legs").dataset["count"]).toBe("1");
    expect(screen.getByTestId("closed-leg").dataset["id"]).toBe("strat_6");
    // the other exchange alone
    await u.click(screen.getByTestId("journal-exchange-deribit"));
    expect(rows()).toEqual(["strat_4"]);
    expect(screen.getByTestId("journal-net").textContent).toContain("−$1.32");
    expect(screen.getByTestId("closed-leg").dataset["id"]).toBe("strat_8");
    // every exchange: the figures the journal showed before, and each row names its exchange
    await u.click(screen.getByTestId("journal-exchange-all"));
    expect(rows()).toEqual(["strat_2", "strat_4"]);
    expect(screen.getByTestId("stat-trades").textContent).toBe("2");
    expect(screen.getByTestId("stat-winrate").textContent).toBe("50%");
    expect(screen.getByTestId("journal-net").textContent).toContain("+$0.12");
    expect(screen.getByTestId("journal-closed-legs").dataset["count"]).toBe("2");
    expect(screen.getAllByTestId("trade-venue").map((e) => e.textContent).sort()).toEqual(["Delta India", "Deribit"]);
    expect(screen.getAllByTestId("closed-leg-venue").map((e) => e.textContent).sort()).toEqual([" · Delta India", " · Deribit"]);
    // the chips count under the journal's own chip
    await u.click(within(screen.getByTestId("journal-filter")).getByText("Wins"));
    expect([count("journal-exchange-all"), count("journal-exchange-delta_india"), count("journal-exchange-deribit")]).toEqual(["1", "1", "0"]);
  });

  it("the export gains an exchange column once the closed trades sit on two exchanges, and exports what is shown", async () => {
    mine().push(done(2, "1.44"), done(4, "-1.32", DERIBIT));
    renderWithProviders(<JournalPanel book={book} />);
    const u = userEvent.setup();
    await waitFor(() => expect(rows()).toEqual(["strat_2"]));
    await u.click(screen.getByTestId("journal-csv"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toContain(",account,exchange"));
    let lines = (await navigator.clipboard.readText()).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]!.startsWith("strat_2,")).toBe(true);
    expect(lines[1]!.endsWith(",Delta India")).toBe(true);
    await u.click(screen.getByTestId("journal-exchange-all"));
    await u.click(screen.getByTestId("journal-csv"));
    await waitFor(async () => expect((await navigator.clipboard.readText()).split("\n")).toHaveLength(3));
    lines = (await navigator.clipboard.readText()).split("\n");
    expect(lines.slice(1).map((l) => l.split(",").at(-1)).sort()).toEqual(["Delta India", "Deribit"]);
    // the function itself: no column unless asked
    const trades = closedTrades(mine());
    expect(journalCsv(trades).split("\n")[0]!.endsWith(",account")).toBe(true);
    expect(journalCsv(trades, () => "", exchangeLabel).split("\n")[0]!.endsWith(",account,exchange")).toBe(true);
  });

  it("a journal with nothing on the shown exchange says where the closed trades are; the verified block stays with its own exchange", async () => {
    connect();
    process.env[FLAG] = "coinswitch";
    useUiStore.setState({ venue: "coinswitch" });
    mine().push(done(2, "1.44"), done(4, "-1.32"), half(6));
    renderWithProviders(<JournalPanel book={book} />);
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("journal-empty-exchange").textContent).toContain("No closed trades on CoinSwitch yet"));
    expect(screen.getByTestId("journal-empty-exchange").textContent).toContain("2 on Delta India · closed legs: 1 on Delta India"); // trades and legs are not added together
    expect(screen.queryByTestId("verified-block")).toBeNull(); // Delta's fills are not CoinSwitch's
    await u.click(screen.getByTestId("journal-exchanges-show-all"));
    expect(rows()).toEqual(["strat_2", "strat_4"]);
    await waitFor(() => expect(screen.getByTestId("verified-block")).toBeTruthy());
  });

  it("on Delta Exchange India the verified block is where it was", async () => {
    connect();
    mine().push(done(2, "1.44"));
    renderWithProviders(<JournalPanel book={book} />);
    await waitFor(() => expect(screen.getByTestId("verified-block")).toBeTruthy());
  });
});

describe("HC-TR-350 My strategies follows the exchange in the header", () => {
  const draft = (i: number, over: Partial<Strategy> = {}) => strat(i, { status: "draft", tradingMode: null, startedAt: null, name: `Draft ${i}`, ...over });
  const cards = () => screen.queryAllByTestId("mine-card").map((c) => c.dataset["id"]).sort();

  it("drafts of the header's exchange are listed; the chips lead to the others; one exchange shows no chips", async () => {
    mine().push(draft(2), draft(4, DERIBIT));
    useUiStore.setState({ builderTab: "templates" });
    const u = desk("builder");
    await waitFor(() => expect(cards()).toEqual(["strat_2"]));
    expect([count("mine-exchange-all"), count("mine-exchange-delta_india"), count("mine-exchange-deribit")]).toEqual(["2", "1", "1"]);
    await u.click(screen.getByTestId("mine-exchange-all"));
    expect(cards()).toEqual(["strat_2", "strat_4"]);
    expect(screen.getAllByTestId("mine-venue").map((e) => e.textContent).sort()).toEqual(["Delta India", "Deribit"]);
    // a search is applied first: a match on another exchange is said to be there, no match at all is the plain line
    await u.click(screen.getByTestId("mine-exchange-delta_india"));
    await u.type(screen.getByTestId("mine-search"), "Draft 4");
    expect(screen.getByTestId("mine-empty-exchange").textContent).toContain("No draft strategies on Delta India · 1 on Deribit");
    await u.clear(screen.getByTestId("mine-search"));
    await u.type(screen.getByTestId("mine-search"), "zzz");
    expect(screen.getByTestId("mine-empty").textContent).toContain("No draft strategies");
    await u.clear(screen.getByTestId("mine-search"));
    // the archive holds nothing on any exchange: no chips there, and the plain empty line
    await u.click(screen.getByTestId("mine-archived"));
    expect(screen.queryByTestId("mine-exchanges")).toBeNull();
    expect(screen.getByTestId("mine-empty").textContent).toContain("No archived strategies");
  });

  it("an exchange with no draft says where the drafts are", async () => {
    mine().push(draft(2), draft(4));
    useUiStore.setState({ builderTab: "templates", venue: "deribit" });
    const u = desk("builder");
    await waitFor(() => expect(screen.getByTestId("mine-empty-exchange").textContent).toContain("No draft strategies on Deribit · 2 on Delta India"));
    await u.click(screen.getByTestId("mine-exchanges-show-all"));
    expect(cards()).toEqual(["strat_2", "strat_4"]);
  });

  it("with every draft on the header's exchange nothing is offered", async () => {
    mine().push(draft(2), draft(4));
    useUiStore.setState({ builderTab: "templates" });
    desk("builder");
    await waitFor(() => expect(cards()).toEqual(["strat_2", "strat_4"]));
    expect(screen.queryByTestId("mine-exchanges")).toBeNull();
    expect(screen.queryByTestId("mine-venue")).toBeNull();
  });
});
