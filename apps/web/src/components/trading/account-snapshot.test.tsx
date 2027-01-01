// HC-TR-362 (ADR-179): the read-only account card on the Live tab of an exchange HapieCoin places no orders on
// (CoinSwitch). It shows what the exchange reported, with the time it was read, and it can send no order: no Exit,
// no tick box, no row to click. A read that failed shows the server's sentence, never an empty table, and is not
// asked again by itself. On Delta Exchange India and on Deribit the Live tab is what it was.
import type { AccountActivity, AccountSnapshot, ReadOnlyAccount, Strategy, StrategyLeg } from "@hapiecoin/schema";
import { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket, installMockFetch, renderWithProviders, type MockFetch } from "../../../test/helpers";
import { searchParamsMock } from "../../../test/next-mocks";
import { ApiSettingsDialog } from "@/components/dialogs/ApiSettingsDialog";
import { makeQueryClient as appQueryClient } from "@/components/shell/Providers";
import { Workspace } from "@/components/workspace/Workspace";
import { queryKeys, useAccountSnapshot, useReadOnlyAccounts } from "@/lib/api/queries";
import { useUiStore } from "@/lib/store";
import { AccountSnapshotCard, asReported, positionLabel, readAtLabel } from "./AccountSnapshotCard";

const FLAG = "NEXT_PUBLIC_PREVIEW_VENUES";
const EMAIL = "owner@example.com";
const KEY: ReadOnlyAccount = { id: "crd_cs", brokerId: "brk_cs", venue: "coinswitch", label: "Main", apiKeyMasked: "****abcd", connectedAt: "2026-12-30T10:00:00.000Z", whitelistedIp: "172.236.179.136" };
const HELD: Pick<AccountSnapshot, "balances" | "positions"> = {
  balances: { equityUsd: "1250.5", availableUsd: null, coins: [{ coin: "USDT", walletBalance: "1200", equity: "1250.5", usdValue: null }, { coin: "BTC", walletBalance: "0.0042", equity: null, usdValue: null }] },
  positions: [
    { symbol: "BTC-25SEP26-80000-C-USDT", side: "sell", size: "0.01", entryPrice: "1500.55", mark: "1620", unrealizedPnl: "-1.195" },
    { symbol: "ETH-25SEP26-2000-P-USDT", side: "buy", size: "1.5", entryPrice: null, mark: null, unrealizedPnl: "3.2" },
    { symbol: "SOL-25SEP26-150-C-USDT", side: "buy", size: "2", entryPrice: "0.004", mark: "4.5", unrealizedPnl: null },
    { symbol: "XAUT-25SEP26-4000-P-USDT", side: "sell", size: "1250", entryPrice: "12", mark: "12", unrealizedPnl: "0.000" },
  ],
};
let mock: MockFetch;
const account = () => mock.state.accounts.get(EMAIL)!;

/** An admin on a server that reads CoinSwitch accounts, with `keys` connected. */
function owner(keys: ReadOnlyAccount[] = [KEY], held = HELD): void {
  mock.loginAs(EMAIL, { role: "admin" });
  mock.state.accountReadVenues = ["coinswitch"];
  account().readOnlyKeys = keys;
  account().accountSnapshot = held;
}

beforeEach(() => {
  delete process.env[FLAG];
  FakeSocket.reset();
  mock = installMockFetch();
  searchParamsMock.value = new URLSearchParams();
  HTMLCanvasElement.prototype.getContext = vi.fn(() => new Proxy({} as CanvasRenderingContext2D, { get: () => () => undefined, set: () => true })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  useUiStore.setState({ venue: "delta_india", asset: "BTC", legs: { BTC: [], ETH: [], XAUT: [] }, tradeFlow: null, adjust: null, paneSource: null, dialog: null, detailsId: null, workspaceTab: "paper", builderTab: "builder", listScope: null });
});
afterEach(() => {
  delete process.env[FLAG];
  searchParamsMock.value = new URLSearchParams();
  mock.restore();
  useUiStore.setState({ venue: "delta_india" });
});

describe("HC-TR-362 the read-only account card (ADR-179)", () => {
  it("HC-TR-362 shows the balance and the positions as the exchange reported them, a dash for a figure it left out, and the time it was read", async () => {
    owner();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    const card = within(screen.getByTestId("account-snapshot"));
    expect(card.getByText("CoinSwitch account")).toBeTruthy();
    expect(card.getByTestId("account-read-only").textContent).toBe("read only");
    expect(card.getByTestId("quote-ccy").textContent).toBe("USDT");
    expect(card.getByTestId("account-no-orders").textContent).toBe("HapieCoin places no orders on CoinSwitch. These figures are CoinSwitch's own, exactly as it reported them; trades in HapieCoin are not part of this account.");
    expect(card.getByTestId("account-read-at").textContent).toMatch(/^read at (\d{2} \w{3} \d{4}, )?\d{2}:\d{2}:\d{2} /);
    // the balance: a figure given, a figure left out, a coin a row; a small balance keeps every digit
    expect(card.getByTestId("account-equity").textContent).toBe("$1,250.5");
    expect(card.getByTestId("account-free").textContent).toBe("—");
    expect(card.getAllByTestId("account-coin").map((c) => c.textContent)).toEqual(["USDT wallet1,200", "BTC wallet0.0042"]);
    // the positions: the option in words, bought or sold, and every figure exactly as it was reported: grouped, never rounded
    const rows = card.getAllByTestId("account-position").map((r) => [...r.querySelectorAll("td")].map((td) => td.textContent));
    expect(rows).toEqual([
      ["BTC 25 Sep 2026 80,000 Call", "Sold", "0.01", "1,500.55", "1,620", "-1.195"],
      ["ETH 25 Sep 2026 2,000 Put", "Bought", "1.5", "—", "—", "+3.2"],
      ["SOL-25SEP26-150-C-USDT", "Bought", "2", "0.004", "4.5", "—"], // a coin the app does not list: the symbol as it was sent
      ["XAUT 25 Sep 2026 4,000 Put", "Sold", "1,250", "12", "12", "0.000"],
    ]);
    expect(card.getByTestId("account-positions").dataset["count"]).toBe("4");
    const [sold, bought, unknown, flat] = card.getAllByTestId("account-position");
    expect(sold!.querySelectorAll("td")[1]!.className).toContain("text-loss");
    expect(bought!.querySelectorAll("td")[1]!.className).toContain("text-profit");
    expect(sold!.querySelectorAll("td")[5]!.className).toContain("text-loss");
    expect(bought!.querySelectorAll("td")[5]!.className).toContain("text-profit");
    // no figure, and a figure of exactly zero, are neither a profit nor a loss: no colour and no sign
    expect(unknown!.querySelectorAll("td")[5]!.className).not.toMatch(/text-(profit|loss)/);
    expect(flat!.querySelectorAll("td")[5]!.className).not.toMatch(/text-(profit|loss)/);
    expect([...card.getAllByRole("columnheader")].map((h) => h.textContent)).toEqual(["Option", "Side", "Size · as reported", "Entry · USDT", "Mark · USDT", "Unrealised P&L · USDT"]);
  });

  it("HC-TR-362 nothing on the card can send an order: its buttons read, show or save, and there is no Exit, tick box or link", async () => {
    owner();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    const card = within(screen.getByTestId("account-snapshot"));
    expect(card.getAllByRole("button").map((b) => b.textContent)).toEqual(["Refresh", "Show", "Save CoinSwitch's answers"]);
    expect(card.queryAllByRole("checkbox")).toEqual([]);
    expect(card.queryAllByRole("link")).toEqual([]);
    expect(card.queryByText(/exit|square off|close/i)).toBeNull();
    expect(screen.queryByTestId("net-positions")).toBeNull();
    // every request the card made is a read
    expect(mock.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(mock.calls.some((c) => c.url.includes("/strategies/live/positions"))).toBe(false);
  });

  it("HC-TR-362 Refresh reads the account again; the card does not read on a timer", async () => {
    owner();
    const u = userEvent.setup();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(account().accountReads).toBe(1);
    account().accountSnapshot = { ...HELD, positions: [] };
    await u.click(screen.getByTestId("account-refresh"));
    await waitFor(() => expect(screen.getByTestId("account-positions-empty").textContent).toBe("No open option positions on the exchange."));
    expect(account().accountReads).toBe(2);
    await new Promise((r) => setTimeout(r, 300));
    expect(account().accountReads).toBe(2);
  });

  it("HC-TR-362 an account with no balance reported and no positions says so in words, and is not shown as zero", async () => {
    owner([KEY], { balances: { equityUsd: null, availableUsd: null, coins: [] }, positions: [] });
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(screen.getByTestId("account-balance").dataset["state"]).toBe("none");
    expect(screen.getByTestId("account-balance").textContent).toBe("The exchange reported no balance for this account.");
    expect(screen.getByTestId("account-positions-empty")).toBeTruthy();
    expect(screen.queryByTestId("account-equity")).toBeNull();
    expect(screen.getByTestId("account-snapshot").textContent).not.toContain("$0");
  });

  it("HC-TR-362 a read that failed shows the server's sentence and no table, and is asked again only by Refresh", async () => {
    owner();
    account().accountReadFails = { status: 503, message: "CoinSwitch answered HTTP 503 · try again in a moment" };
    const u = userEvent.setup();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("error"));
    expect(screen.getByTestId("account-error").textContent).toBe("CoinSwitch answered HTTP 503 · try again in a moment");
    expect(screen.queryByTestId("account-positions")).toBeNull();
    expect(screen.queryByTestId("account-positions-empty")).toBeNull(); // never "no positions" for an account that could not be read
    expect(screen.queryByTestId("account-balance")).toBeNull();
    expect(screen.getByTestId("account-read-at").textContent).toBe("");
    await new Promise((r) => setTimeout(r, 300));
    expect(account().accountReads).toBe(1); // not asked again by itself
    // a key the exchange refuses reads the same way, with its own sentence
    account().accountReadFails = { status: 409, message: "CoinSwitch refused the key · if the key itself changed, connect it again in API Settings" };
    await u.click(screen.getByTestId("account-refresh"));
    await waitFor(() => expect(screen.getByTestId("account-error").textContent).toContain("CoinSwitch refused the key"));
    expect(account().accountReads).toBe(2);
    delete account().accountReadFails;
    await u.click(screen.getByTestId("account-refresh"));
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(screen.queryByTestId("account-error")).toBeNull();
  });

  it("HC-TR-362 a Refresh that fails after a good read shows the error alone: not the earlier figures, and not their time", async () => {
    owner();
    const u = userEvent.setup();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(screen.getAllByTestId("account-position")).toHaveLength(4);
    account().accountReadFails = { status: 503, message: "CoinSwitch answered HTTP 503 · try again in a moment" };
    await u.click(screen.getByTestId("account-refresh"));
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("error"));
    expect(screen.getByTestId("account-error").textContent).toBe("CoinSwitch answered HTTP 503 · try again in a moment");
    expect(screen.queryByTestId("account-positions")).toBeNull();
    expect(screen.queryByTestId("account-balance")).toBeNull();
    expect(screen.getByTestId("account-read-at").textContent).toBe("");
  });

  it("HC-TR-362 with the app's own settings a failed read is not tried again by itself, and the account is read neither on a timer nor when the window is looked at again", async () => {
    owner();
    account().accountReadFails = { status: 503, message: "CoinSwitch answered HTTP 503 · try again in a moment" };
    // the query client the app really runs with: it tries a failed read again unless the read says otherwise
    const client = appQueryClient();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />, { queryClient: client });
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("error"));
    await new Promise((r) => setTimeout(r, 1400)); // past the app's first retry delay of a second
    expect(account().accountReads).toBe(1);
    // and what the read itself asks for, so that it cannot be dropped unseen
    const options = client.getQueryCache().find({ queryKey: queryKeys.accountSnapshot("crd_cs") })?.observers[0]?.options;
    expect(options).toMatchObject({ retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, staleTime: 10_000 });
    expect(options?.refetchInterval).toBeUndefined();
    expect(client.getQueryCache().find({ queryKey: queryKeys.readOnlyAccounts })?.observers[0]?.options).toMatchObject({ retry: false });
    client.clear();
  });

  it("HC-TR-362 a list of keys that could not be read is said to be that, with a way to try again; it is never shown as no key", async () => {
    owner();
    const original = globalThis.fetch;
    let down = true;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (down && url.endsWith("/v1/credentials/read-only")) return Promise.resolve(new Response(JSON.stringify({ code: "INTERNAL", message: "Something went wrong on our side" }), { status: 500, headers: { "content-type": "application/json" } }));
      return original(input, init);
    };
    try {
      const u = userEvent.setup();
      renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
      await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("keys-error"));
      expect(screen.getByTestId("account-keys-error").textContent).toBe("Could not check for a connected CoinSwitch account: Something went wrong on our side");
      expect(account().accountReads).toBe(0);
      down = false;
      await u.click(screen.getByTestId("account-keys-retry"));
      await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    } finally {
      globalThis.fetch = original;
    }
  });

  it("HC-TR-362 a key replaced in API Settings while the card is on screen: the card reads the account again and never shows what the old key read", async () => {
    owner();
    useUiStore.setState({ venue: "coinswitch" });
    account().brokers = [...account().brokers, { id: "brk_cs", venue: "coinswitch", name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", scope: "USER" }];
    const u = userEvent.setup();
    renderWithProviders(
      <>
        <AccountSnapshotCard venue="coinswitch" />
        <ApiSettingsDialog open onOpenChange={() => undefined} />
      </>,
    );
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(account().accountReads).toBe(1);
    account().accountSnapshot = { balances: { equityUsd: "7", availableUsd: "7", coins: [] }, positions: [] }; // what the new key's account holds
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("api-label").value).toBe("Sub 1"));
    await u.clear(screen.getByTestId("api-label"));
    await u.type(screen.getByTestId("api-label"), "Main");
    await u.type(screen.getByTestId("api-key"), "cs-key-0000ef01");
    await u.type(screen.getByTestId("api-secret"), "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
    await u.click(screen.getByTestId("connect-save"));
    await waitFor(() => expect(account().accountReads).toBe(2));
    await waitFor(() => expect(screen.getByTestId("account-equity").textContent).toBe("$7"));
    expect(screen.queryByTestId("account-position")).toBeNull();
    // and removed: the card has no key left to read with
    await u.click(screen.getByTestId("disconnect-readonly"));
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("no-key"));
    expect(account().accountReads).toBe(2);
  });

  it("HC-TR-362 with several keys the account read is the one picked, and only that one", async () => {
    owner([KEY, { ...KEY, id: "crd_cs2", label: "Sub 1" }]);
    const u = userEvent.setup();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(screen.getByTestId("account-snapshot").dataset["accountId"]).toBe("crd_cs");
    expect([...screen.getByTestId<HTMLSelectElement>("account-pick").options].map((o) => o.textContent)).toEqual(["Main", "Sub 1"]);
    await u.selectOptions(screen.getByTestId("account-pick"), "crd_cs2");
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["accountId"]).toBe("crd_cs2"));
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    const asked = mock.calls.filter((c) => c.url.endsWith("/account")).map((c) => c.url.split("/").at(-2));
    expect(asked).toEqual(["crd_cs", "crd_cs2"]);
  });

  it("HC-TR-362 with no key: one sentence that points to API Settings for a user who may connect one, and nothing at all for one who may not", async () => {
    owner([]);
    const first = renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("no-key"));
    expect(screen.getByTestId("account-snapshot").textContent).toBe("Connect a CoinSwitch key in Settings → API Settings to see that account's balance and positions here. HapieCoin places no orders on CoinSwitch.");
    expect(account().accountReads).toBe(0);
    first.unmount();
    // a customer, and an admin on a server that reads no CoinSwitch account: the card is not there
    mock.state.accountReadVenues = [];
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(mock.calls.filter((c) => c.url.endsWith("/v1/credentials/read-only")).length).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("account-snapshot")).toBeNull();
  });

  it("HC-TR-362 an option is named in words where the app can read its symbol; anything else is shown as the exchange sent it", () => {
    expect(positionLabel("BTC-25SEP26-80000-C-USDT", "coinswitch")).toBe("BTC 25 Sep 2026 80,000 Call");
    expect(positionLabel("XAUT-25SEP26-4000-P-USDT", "coinswitch")).toBe("XAUT 25 Sep 2026 4,000 Put");
    expect(positionLabel("BTCUSDT", "coinswitch")).toBe("BTCUSDT"); // a perpetual is no option: as sent
    expect(positionLabel("SOL-25SEP26-150-C-USDT", "coinswitch")).toBe("SOL-25SEP26-150-C-USDT");
    expect(positionLabel("something else", "coinswitch")).toBe("something else");
  });

  it("HC-TR-362 a figure is shown exactly as it was reported: grouped for reading, never rounded, and as it came when it is no plain decimal", () => {
    expect(asReported("1620")).toBe("1,620");
    expect(asReported("1500.55")).toBe("1,500.55");
    expect(asReported("0.0042")).toBe("0.0042");
    expect(asReported("-1234567.000100")).toBe("-1,234,567.000100");
    expect(asReported("999")).toBe("999");
    expect(asReported("0")).toBe("0");
    expect(asReported("1e-7")).toBe("1e-7");
    expect(asReported("")).toBe("");
  });

  it("HC-TR-362 the time of a read is given with its day when that day is not today: the card may have been left open", () => {
    const sameDay = new Date("2026-12-30T18:00:00Z");
    expect(readAtLabel("2026-12-30T10:05:09Z", "UTC", sameDay)).toBe("10:05:09 UTC");
    expect(readAtLabel("2026-12-30T10:05:09Z", "Asia/Kolkata", sameDay)).toMatch(/^15:35:09 /);
    expect(readAtLabel("2026-12-30T10:05:09Z", "UTC", new Date("2026-12-31T00:00:01Z"))).toBe("30 Dec 2026, 10:05:09 UTC");
    // the day is the viewer's own: 20:00 UTC on the 30th is already the 31st in India
    expect(readAtLabel("2026-12-30T20:00:00Z", "Asia/Kolkata", new Date("2026-12-30T23:00:00Z"))).toMatch(/^01:30:00 /);
    expect(readAtLabel("2026-12-30T10:00:00Z", "Asia/Kolkata", new Date("2026-12-30T20:00:00Z"))).toMatch(/^30 Dec 2026, 15:30:00 /);
    // with nothing passed it is the viewer's zone and today: a read made now is a time alone
    expect(readAtLabel(new Date().toISOString())).toMatch(/^\d{2}:\d{2}:\d{2} /);
  });

  it("HC-SH-155 the key list of a server from before the route is read as none; any other failure stays an error", async () => {
    mock.loginAs(EMAIL, { role: "admin" });
    const seen: { data: unknown; error: boolean }[] = [];
    function Probe() {
      const q = useReadOnlyAccounts();
      seen.push({ data: q.data, error: q.isError });
      const snap = useAccountSnapshot(null);
      return <span data-testid="probe">{q.isError ? "error" : q.data ? `${q.data.items.length}/${q.data.linkable.length}` : "…"}{snap.fetchStatus}</span>;
    }
    const original = globalThis.fetch;
    let status = 404;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/credentials/read-only")) return Promise.resolve(new Response(JSON.stringify({ code: "X", message: "no" }), { status, headers: { "content-type": "application/json" } }));
      return original(input, init);
    };
    try {
      const first = renderWithProviders(<Probe />);
      await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("0/0idle")); // 404: none, none may be connected; no account is asked for without a key
      first.unmount();
      status = 502;
      renderWithProviders(<Probe />, { queryClient: new QueryClient() });
      await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("erroridle"));
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("HC-TR-364 the account's recent orders and fills on the card (ADR-180)", () => {
  const ACTIVITY: Pick<AccountActivity, "orders" | "fills" | "gaps"> = {
    orders: [
      { orderId: "ord-2", clientOrderId: null, symbol: "ETH-25SEP26-2000-P-USDT", side: "sell", type: "Limit", price: "88.1", qty: "1.5", status: "New", filledQty: "0", avgFillPrice: null, fee: null, taxFee: null, reduceOnly: true, cancelType: null, rejectReason: "EC_NoError", createdAt: "2026-12-30T10:05:00.000Z", updatedAt: null },
      { orderId: "ord-1", clientOrderId: "hc-leg1-1", symbol: "BTC-25SEP26-80000-C-USDT", side: "buy", type: "Limit", price: "1500.55", qty: "0.01", status: "SomethingNew", filledQty: "0.01", avgFillPrice: "1499.9", fee: "0.0145", taxFee: "0.0026", reduceOnly: false, cancelType: null, rejectReason: "EC_PostOnlyWillTakeLiquidity", createdAt: null, updatedAt: null },
    ],
    fills: [
      { fillId: "exec-1", orderId: "ord-1", clientOrderId: "hc-leg1-1", symbol: "BTC-25SEP26-80000-C-USDT", side: "buy", price: "1499.9", qty: "0.01", fee: "0.0145", feeCurrency: "USDT", feeRate: "0.0003", maker: false, type: "Trade", extraFees: '[{"feeType":"GST","feeAmount":"0.0026"}]', at: "2026-12-30T10:05:01.000Z" },
      { fillId: "exec-0", orderId: null, clientOrderId: null, symbol: "SOL-25SEP26-150-C-USDT", side: "sell", price: "4", qty: "2", fee: null, feeCurrency: null, feeRate: null, maker: null, type: null, extraFees: null, at: null },
    ],
    gaps: [{ what: "the XAUT fills", reason: "CoinSwitch answered with its error code 10001" }],
  };
  const shown = async () => {
    owner();
    account().accountActivity = ACTIVITY;
    const u = userEvent.setup();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    return u;
  };
  const cells = (testId: string) => screen.getAllByTestId(testId).map((r) => [...r.querySelectorAll("td")].map((td) => td.textContent));

  it("HC-TR-364 the orders and fills are not asked for until the trader asks: the card alone reads the account and nothing more", async () => {
    await shown();
    expect(screen.getByTestId("account-activity").dataset["state"]).toBe("closed");
    await new Promise((r) => setTimeout(r, 200));
    expect(account().activityReads).toBe(0);
    expect(account().exportReads).toBe(0);
    expect(screen.queryByTestId("account-orders")).toBeNull();
  });

  it("HC-TR-364 shown, they are what the exchange reported: its own word for an order's state, every figure as sent, a dash for one it left out, and any part that could not be read named", async () => {
    const u = await shown();
    await u.click(screen.getByTestId("account-activity-show"));
    await waitFor(() => expect(screen.getByTestId("account-activity").dataset["state"]).toBe("ready"));
    expect(account().activityReads).toBe(1);
    expect(screen.getByTestId("account-activity-read-at").textContent).toMatch(/^read at /);
    expect(screen.getByTestId("account-activity-gaps").textContent).toBe("Not everything could be read, so these lists are not the whole: the XAUT fills (CoinSwitch answered with its error code 10001)");
    const orders = cells("account-order");
    expect(orders.map((r) => r.slice(0, 9))).toEqual([
      ["ETH 25 Sep 2026 2,000 Put", "Sell", "New", "1.5", "88.1", "0", "—", "—", "—"],
      ["BTC 25 Sep 2026 80,000 Call", "Buy", "SomethingNew", "0.01", "1,500.55", "0.01", "1,499.9", "0.0145", "0.0026"], // a state HapieCoin has no name for, as it came
    ]);
    expect(orders[1]![9]).toBe("—"); // no time given
    expect(orders[0]![9]).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(screen.getAllByTestId("account-order").map((r) => r.dataset["status"])).toEqual(["New", "SomethingNew"]);
    // what the list is, and is not: a cancelled order may already be gone from it
    expect(screen.getByTestId("account-orders-caption").textContent).toBe("Orders · every open one and the latest closed · a cancelled or rejected order may no longer be listed");
    expect(screen.getByTestId("account-orders-caption").getAttribute("title")).toContain("its history goes back seven days");
    // the exchange's word for "not rejected" is not shown as a reason; a real reason is
    const titles = screen.getAllByTestId("account-order").map((r) => r.querySelector("td")!.getAttribute("title"));
    expect(titles).toEqual(["ETH-25SEP26-2000-P-USDT · Limit · reduce only", "BTC-25SEP26-80000-C-USDT · Limit · EC_PostOnlyWillTakeLiquidity"]);
    const fills = cells("account-fill");
    expect(fills.map((r) => r.slice(0, 7))).toEqual([
      ["BTC 25 Sep 2026 80,000 Call", "Bought", "0.01", "1,499.9", "0.0145 USDT", "0.0003", '[{"feeType":"GST","feeAmount":"0.0026"}]'], // a further charge exactly as sent, not interpreted
      ["SOL-25SEP26-150-C-USDT", "Sold", "2", "4", "—", "—", "—"],
    ]);
    // read again on the button, never by itself
    await u.click(screen.getByTestId("account-activity-refresh"));
    await waitFor(() => expect(account().activityReads).toBe(2));
    await new Promise((r) => setTimeout(r, 300));
    expect(account().activityReads).toBe(2);
    // every request the card made, with the lists open, is a read
    expect(mock.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(within(screen.getByTestId("account-snapshot")).queryByText(/^(exit|cancel|square off)/i)).toBeNull();
  });

  it("HC-TR-364 an account with no orders and no fills listed says so; a read that failed shows its reason and no lists", async () => {
    const u = await shown();
    account().accountActivity = { orders: [], fills: [], gaps: [] };
    await u.click(screen.getByTestId("account-activity-show"));
    await waitFor(() => expect(screen.getByTestId("account-activity").dataset["state"]).toBe("ready"));
    expect(screen.getByTestId("account-orders-empty").textContent).toBe("No open or recent orders listed by the exchange.");
    expect(screen.getByTestId("account-fills-empty").textContent).toBe("No recent fills listed by the exchange.");
    expect(screen.queryByTestId("account-activity-gaps")).toBeNull();
    account().accountReadFails = { status: 503, message: "CoinSwitch answered HTTP 503 · try again in a moment" };
    await u.click(screen.getByTestId("account-activity-refresh"));
    await waitFor(() => expect(screen.getByTestId("account-activity").dataset["state"]).toBe("error"));
    expect(screen.getByTestId("account-activity-error").textContent).toBe("CoinSwitch answered HTTP 503 · try again in a moment");
    expect(screen.queryByTestId("account-orders-empty")).toBeNull(); // never "no orders" for a list that could not be read
    expect(screen.queryByTestId("account-fills-empty")).toBeNull();
    expect(screen.getByTestId("account-activity-read-at").textContent).toBe("");
  });

  it("HC-TR-364 the exchange's own answers are saved as a file when asked for, with every id already replaced; a failure says so and saves nothing", async () => {
    const u = await shown();
    const saved: { name: string; text: string }[] = [];
    const made = vi.fn((blob: Blob) => {
      void blob.text().then((text) => saved.push({ name: "pending", text }));
      return "blob:answers";
    });
    const urls = URL as unknown as { createObjectURL: unknown; revokeObjectURL: unknown };
    const before = { create: urls.createObjectURL, revoke: urls.revokeObjectURL };
    urls.createObjectURL = made;
    urls.revokeObjectURL = vi.fn();
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, text: "" });
    });
    try {
      await u.click(screen.getByTestId("account-export"));
      expect(await screen.findByText("File saved")).toBeTruthy();
      expect(account().exportReads).toBe(1);
      expect(clicked).toHaveBeenCalledTimes(1);
      expect(saved.find((s) => s.name !== "pending")?.name).toMatch(/^coinswitch-account-\d{4}-\d{2}-\d{2}\.json$/);
      await waitFor(() => expect(saved.some((s) => s.text.includes("<orderId-1>"))).toBe(true));
      expect(saved.find((s) => s.text !== "")?.text).toContain("Look at the file before passing it on.");
      expect(account().activityReads).toBe(0); // saving the file does not open the lists
      // a file that could not be made
      account().accountReadFails = { status: 503, message: "CoinSwitch answered HTTP 503 · try again in a moment" };
      await u.click(screen.getByTestId("account-export"));
      expect(await screen.findByText("Could not make the file")).toBeTruthy();
      expect(clicked).toHaveBeenCalledTimes(1);
    } finally {
      urls.createObjectURL = before.create;
      urls.revokeObjectURL = before.revoke;
      clicked.mockRestore();
    }
  });

  it("HC-TR-364 a key replaced in API Settings with the lists open: the orders and fills are read again for the new key, never left showing the old key's", async () => {
    owner();
    account().accountActivity = ACTIVITY;
    useUiStore.setState({ venue: "coinswitch" });
    account().brokers = [...account().brokers, { id: "brk_cs", venue: "coinswitch", name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", scope: "USER" }];
    const u = userEvent.setup();
    const page = (dialog: boolean) => (
      <>
        <AccountSnapshotCard venue="coinswitch" />
        <ApiSettingsDialog open={dialog} onOpenChange={() => undefined} />
      </>
    );
    // the lists are opened first (an open dialog takes the clicks of the page behind it), then API Settings
    const shown = renderWithProviders(page(false));
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    await u.click(screen.getByTestId("account-activity-show"));
    await waitFor(() => expect(screen.getAllByTestId("account-order")).toHaveLength(2));
    expect(account().activityReads).toBe(1);
    shown.rerender(page(true));
    account().accountActivity = { orders: [], fills: [], gaps: [] }; // the new key's account has none
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("api-label").value).toBe("Sub 1"));
    await u.clear(screen.getByTestId("api-label"));
    await u.type(screen.getByTestId("api-label"), "Main");
    await u.type(screen.getByTestId("api-key"), "cs-key-0000ef01");
    await u.type(screen.getByTestId("api-secret"), "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
    await u.click(screen.getByTestId("connect-save"));
    await waitFor(() => expect(account().activityReads).toBe(2));
    await waitFor(() => expect(screen.getByTestId("account-orders-empty")).toBeTruthy());
    expect(screen.queryByTestId("account-order")).toBeNull();
  });

  it("HC-TR-364 the lists belong to the key picked: picking another closes them, and they are asked for again only when shown", async () => {
    owner([KEY, { ...KEY, id: "crd_cs2", label: "Sub 1" }]);
    account().accountActivity = ACTIVITY;
    const u = userEvent.setup();
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    await u.click(screen.getByTestId("account-activity-show"));
    await waitFor(() => expect(screen.getByTestId("account-activity").dataset["state"]).toBe("ready"));
    await u.selectOptions(screen.getByTestId("account-pick"), "crd_cs2");
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["accountId"]).toBe("crd_cs2"));
    expect(screen.getByTestId("account-activity").dataset["state"]).toBe("closed");
    expect(screen.queryByTestId("account-orders")).toBeNull();
    expect(mock.calls.filter((c) => c.url.endsWith("/account/activity")).map((c) => c.url.split("/").at(-3))).toEqual(["crd_cs"]);
  });
});

describe("HC-TR-362 the Live tab: the card on CoinSwitch only (ADR-179)", () => {
  function desk(tab: "live" | "paper" = "live") {
    useUiStore.setState({ workspaceTab: tab });
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
  }

  it("HC-TR-362 on CoinSwitch the Live tab shows the read-only account where an exchange that trades shows its positions, and still says there is no live trading", async () => {
    process.env[FLAG] = "coinswitch";
    owner();
    useUiStore.setState({ venue: "coinswitch" });
    desk();
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(screen.getByTestId("live-exchange-chip").textContent).toBe("no live trading on CoinSwitch");
    expect(screen.queryByTestId("net-positions")).toBeNull();
    expect(screen.queryByTestId("positions-exit-all")).toBeNull();
    expect(within(screen.getByTestId("account-snapshot")).getAllByTestId("account-position")).toHaveLength(4);
    expect(mock.calls.some((c) => c.url.includes("/strategies/live/positions"))).toBe(false); // Delta's positions read is not made for CoinSwitch
  });

  it("HC-TR-362 the card belongs to the Live tab: the Paper tab on CoinSwitch does not show it and does not read the account", async () => {
    process.env[FLAG] = "coinswitch";
    owner();
    useUiStore.setState({ venue: "coinswitch" });
    desk("paper");
    await waitFor(() => expect(screen.getByTestId("paper-refresh")).toBeTruthy());
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByTestId("account-snapshot")).toBeNull();
    expect(account().accountReads).toBe(0);
  });

  it("HC-SH-156 the trade dialog's reason for no live orders on CoinSwitch speaks of a key only to a user who may connect one", async () => {
    const leg: StrategyLeg = { id: "leg_cs", kind: "call", side: "buy", strike: "45000", expiry: "2026-09-25", symbol: "BTC-25SEP26-45000-C-USDT", lots: 100, price: "590.3", entryPrice: null, exitPrice: null, iv: 0.6, status: "open", isAdjustment: false, position: 0, openedAt: null, closedAt: null, closeReason: null, orderId: null };
    const at = "2026-09-08T10:00:00Z";
    const draft: Strategy = { id: "strat_cs", name: "Buy Call", asset: "BTC", venue: "coinswitch", status: "draft", tradingMode: null, templateName: "Custom", brokerId: null, legs: [leg], realizedPnl: "0", pnlHistory: [], notes: "", tags: [], orders: [], adjustments: [], orderBatchId: null, startedAt: null, closedAt: null, createdAt: at, updatedAt: at };
    /** Opens the trade dialog on the draft, picks Live and waits for the reason shown to be `expected` (the server's answer on keys may arrive after the dialog). */
    const reason = async (expected: string): Promise<void> => {
      const shown = renderWithProviders(<Workspace />);
      act(() => FakeSocket.last().open());
      await waitFor(() => {
        act(() => useUiStore.getState().openTrade({ strategyId: "strat_cs", mode: "paper" }));
        expect(screen.getByTestId("trade-mode")).toBeTruthy();
      });
      await userEvent.setup().click(screen.getByTestId("mode-live"));
      await waitFor(() => expect(screen.getByTestId("trade-data-only").textContent).toContain(expected));
      act(() => useUiStore.getState().closeTrade());
      shown.unmount();
    };
    process.env[FLAG] = "coinswitch";
    useUiStore.setState({ venue: "coinswitch", workspaceTab: "paper" });
    // an admin on a server that reads CoinSwitch accounts: a key exists for them, and it only reads
    owner([]);
    account().strategies.push(draft);
    await reason("CoinSwitch on HapieCoin is for chains, analysis and paper trading. Live orders are not available; a connected key only reads the account.");
    // the same admin where the server reads no CoinSwitch account, which is every server today: the sentence it always was
    mock.state.accountReadVenues = [];
    await reason("CoinSwitch is data-only on HapieCoin: chains, analysis and paper trading. API keys and live orders are not available.");
    expect(screen.queryByText(/a connected key only reads the account/)).toBeNull();
  });

  it("HC-TR-362 on Delta Exchange India the Live tab is what it was: the exchange's positions, and no read-only card although a CoinSwitch key is connected", async () => {
    owner();
    account().credentials = [{ id: "crd_main", label: "Main", brokerId: "brk_delta", apiKeyMasked: "****ab12", connectedAt: "2026-09-08T09:00:00Z", whitelistedIp: "203.0.113.10" }];
    desk();
    await waitFor(() => expect(screen.getByTestId("live-exchange-chip").textContent).toContain("exchange connected"));
    await waitFor(() => expect(screen.getByTestId("net-positions").dataset["state"]).toBe("ready"));
    expect(screen.queryByTestId("account-snapshot")).toBeNull();
    expect(account().accountReads).toBe(0); // the CoinSwitch account is not read from Delta's tab
  });

  it("HC-TR-362 on an exchange that takes no key (Deribit) there is neither", async () => {
    owner();
    useUiStore.setState({ venue: "deribit" });
    desk();
    await waitFor(() => expect(screen.getByTestId("live-exchange-chip").textContent).toBe("no live trading on Deribit"));
    expect(screen.queryByTestId("account-snapshot")).toBeNull();
    expect(screen.queryByTestId("net-positions")).toBeNull();
    expect(account().accountReads).toBe(0);
  });
});
