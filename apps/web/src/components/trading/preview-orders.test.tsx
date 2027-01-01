// HC-SH-158, HC-TR-369, HC-TR-370 (ADR-182): the agreement for a key, the order ticket and the order list on the
// read-only account card of a preview exchange (CoinSwitch). Every order behind these screens would be for REAL money,
// so the tests are mostly about what the screen does NOT do: it asks nothing about orders where none can be sent; it
// shows a size and never takes one; it opens the last look only when the server says the order on screen would pass;
// it sends the same request, never a second order, after a lost answer; and it shows the server's own words.
import type { AccountSnapshot, Broker, PreviewOrder, ReadOnlyAccount } from "@hapiecoin/schema";
import { chainTopic } from "@hapiecoin/schema";
import { QueryClient, onlineManager } from "@tanstack/react-query";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildChain } from "../../../test/fixtures/chain";
import { FakeSocket, installMockFetch, makeQueryClient, renderWithProviders, type MockFetch } from "../../../test/helpers";
import { TEST_TOTP } from "../../../test/mock-api";
import { ORDERS_NOT_AGREED, mockSymbol } from "../../../test/mock-preview-orders";
import { searchParamsMock } from "../../../test/next-mocks";
import { ApiSettingsDialog } from "@/components/dialogs/ApiSettingsDialog";
import { Workspace } from "@/components/workspace/Workspace";
import { ApiError } from "@/lib/api/client";
import { REQUEST_NAME_TTL_MS, forgetRequestName, previewOrderFetchers, requestNameFor, requestNamesAfterReload, ticketSearch } from "@/lib/api/preview-orders";
import { queryKeys, useConnectReadOnly } from "@/lib/api/queries";
import { dataOnlyNote } from "@/lib/venue";
import { expiriesQueryKey } from "@/lib/chain/useExpiries";
import { useUiStore } from "@/lib/store";
import { AccountSnapshotCard } from "./AccountSnapshotCard";
import { sendFailure } from "./OrderConfirmDialog";
import { stateWords, waitsOf } from "./PreviewOrdersCard";

const EMAIL = "owner@example.com";
const EXPIRY = "2026-09-25";
const LATER = "2026-10-30";
const TOPIC = chainTopic("coinswitch", "BTC", EXPIRY);
const ROWS = buildChain("BTC", EXPIRY);
const STRIKE = ROWS[5]!.strike;
const SYMBOL = mockSymbol("BTC", EXPIRY, STRIKE, "call");
const HELD_SYMBOL = "BTC-25SEP26-80000-C-USDT";
const KEY: ReadOnlyAccount = { id: "crd_cs", brokerId: "brk_cs", venue: "coinswitch", label: "Main", apiKeyMasked: "****abcd", connectedAt: "2026-08-30T10:00:00.000Z", whitelistedIp: "172.236.179.136" };
const HELD: Pick<AccountSnapshot, "balances" | "positions"> = {
  balances: { equityUsd: "1250.5", availableUsd: null, coins: [] },
  positions: [
    { symbol: HELD_SYMBOL, side: "buy", size: "0.02", entryPrice: "200", mark: "250", unrealizedPnl: "1" },
    { symbol: "ETH-25SEP26-2000-P-USDT", side: "sell", size: "1.5", entryPrice: null, mark: null, unrealizedPnl: null },
  ],
};
const CS: Broker = { id: "brk_cs", venue: "coinswitch", name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", scope: "USER" };
let mock: MockFetch;
const account = () => mock.state.accounts.get(EMAIL)!;
const book = () => account().orderBook;
const orderCalls = () => mock.calls.filter((c) => c.url.includes("preview-orders") || c.url.includes("order-consent"));
const posts = (path: string) => mock.calls.filter((c) => c.method === "POST" && c.url.endsWith(path)).map((c) => JSON.parse(c.body ?? "{}") as Record<string, unknown>);

/** An admin with a CoinSwitch key on a server that reads CoinSwitch accounts and, unless said otherwise, sends it orders. */
function owner(opts: { orders?: boolean; agreed?: boolean } = {}): void {
  mock.loginAs(EMAIL, { role: "admin" });
  mock.state.accountReadVenues = ["coinswitch"];
  mock.state.previewOrderVenues = opts.orders === false ? [] : ["coinswitch"];
  mock.state.previewOrderWaitMs = 0;
  account().readOnlyKeys = [KEY];
  account().accountSnapshot = HELD;
  if (opts.agreed !== false) book().consents[KEY.id] = "2026-09-07T09:00:00.000Z";
}

let shown: QueryClient;
/** The card, with the exchange's expiries known; the chain arrives with `serveChain`. */
async function show(): Promise<ReturnType<typeof userEvent.setup>> {
  // kept for the whole test: the shared test client drops what nothing on screen reads yet, and the ticket mounts late
  const queryClient = (shown = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } }));
  queryClient.setQueryData(expiriesQueryKey("coinswitch", "BTC"), { expiries: [EXPIRY, LATER], source: "gateway" });
  renderWithProviders(<AccountSnapshotCard venue="coinswitch" />, { queryClient });
  await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
  return userEvent.setup();
}
/** The chain of the one expiry, served once the ticket has asked for it. */
async function serveChain(): Promise<void> {
  const ws = FakeSocket.last();
  act(() => ws.open());
  await waitFor(() => expect(ws.sent.some((frame) => frame.includes(TOPIC))).toBe(true));
  act(() => ws.receive({ t: "snap", topic: TOPIC, seq: 0, rows: ROWS }));
}
/** The buy ticket with the option picked and, when given, a price typed and checked by the server. */
async function ticketFor(u: ReturnType<typeof userEvent.setup>, price?: string): Promise<void> {
  await screen.findByTestId("order-ticket");
  await serveChain();
  await waitFor(() => expect(within(screen.getByTestId("order-strike")).getAllByRole("option").length).toBeGreaterThan(1));
  await u.selectOptions(screen.getByTestId("order-strike"), STRIKE);
  await waitFor(() => expect(screen.getByTestId("order-ticket").dataset["state"]).toBe("unpriced"));
  if (price !== undefined) await typePrice(u, price);
}
async function typePrice(u: ReturnType<typeof userEvent.setup>, price: string): Promise<void> {
  await u.clear(screen.getByTestId("order-price"));
  await u.type(screen.getByTestId("order-price"), price);
  await waitFor(() => expect(["ready", "refused"]).toContain(screen.getByTestId("order-ticket").dataset["state"]), { timeout: 3000 });
}
async function confirmWith(u: ReturnType<typeof userEvent.setup>, word = "LIVE"): Promise<HTMLElement> {
  const dialog = await screen.findByTestId("order-confirm-dialog");
  await u.type(within(dialog).getByTestId("live-confirm"), word);
  return dialog;
}
let made = 0;
/** An order written past the screens, in the state a test needs. */
function seed(more: Partial<PreviewOrder> = {}): PreviewOrder {
  const at = new Date(Date.now() - 300_000 + (made += 1) * 1000).toISOString();
  const order: PreviewOrder = { id: `hc_seed_${made}`, accountId: KEY.id, venue: "coinswitch", symbol: SYMBOL, side: "buy", qty: "0.01", limitPrice: "120", reduceOnly: false, state: "unconfirmed", venueOrderId: null, venueStatus: null, filledQty: null, avgFillPrice: null, fee: null, note: null, attempts: 1, realMoney: true, createdAt: at, updatedAt: at, sentAt: at, checkedAt: null, ...more };
  book().orders.push(order);
  return order;
}
/** For one test: every answer passes through `after`, which may hold it back, replace it or let it through. */
function intercept(after: (url: string, init: RequestInit | undefined, res: Response) => Promise<Response> | Response): void {
  const real = globalThis.fetch;
  const wrapped: typeof fetch = async (input, init) => {
    const res = await real(input, init);
    return typeof input === "string" ? after(input, init, res) : res;
  };
  globalThis.fetch = wrapped;
}
const rowOf = (id: string): HTMLElement => screen.getAllByTestId("preview-order").find((r) => r.dataset["orderId"] === id)!;

beforeEach(() => {
  FakeSocket.reset();
  window.sessionStorage.clear();
  forgetRequestName();
  mock = installMockFetch();
  made = 0;
  useUiStore.setState({ venue: "delta_india", asset: "BTC", dialog: null });
});
afterEach(() => {
  delete process.env["NEXT_PUBLIC_PREVIEW_VENUES"];
  mock.restore();
});

describe("HC-SH-158 whether a key may place orders, on the account card (ADR-182)", () => {
  it("HC-SH-158 where no order can be sent the card is what it was, and nothing about orders is asked: a server that names no exchange, and anyone but an admin", async () => {
    owner({ orders: false });
    await show();
    expect(screen.getByTestId("account-read-only").textContent).toBe("read only");
    expect(screen.getByTestId("account-no-orders").textContent).toContain("HapieCoin places no orders on CoinSwitch.");
    for (const id of ["real-money", "account-orders-offer", "account-orders-allowed", "preview-orders-card", "account-orders-unknown"]) expect(screen.queryByTestId(id)).toBeNull();
    expect(within(screen.getByTestId("account-snapshot")).getAllByRole("button").map((b) => b.textContent)).toEqual(["Refresh", "Show", "Save CoinSwitch's answers"]);
    expect(orderCalls()).toEqual([]);
    // and on a server that does name the exchange, a user who is not an admin: the same card, and still nothing asked
    cleanup();
    mock.calls.length = 0;
    owner();
    account().user.role = "user";
    renderWithProviders(<AccountSnapshotCard venue="coinswitch" />);
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("error")); // the mock reads no account for anyone but an admin
    expect(screen.getByTestId("account-read-only").textContent).toBe("read only");
    expect(screen.getByTestId("account-no-orders").textContent).toContain("HapieCoin places no orders on CoinSwitch.");
    for (const id of ["real-money", "account-orders-offer", "preview-orders-card", "account-orders-unknown-tag"]) expect(screen.queryByTestId(id)).toBeNull();
    expect(orderCalls()).toEqual([]);
  });

  it("HC-SH-158 a key whose owner has not agreed still only reads: one line and a button, and the agreement is the server's sentence, the typed word and the code", async () => {
    owner({ agreed: false });
    account().twoFactor = { enabled: true, pending: false, backupCodes: [] };
    const u = await show();
    const offer = await screen.findByTestId("account-orders-offer");
    expect(offer.textContent).toContain("This key only reads the account.");
    expect(screen.getByTestId("account-read-only")).toBeTruthy();
    expect(screen.getByTestId("account-no-orders").textContent).toMatch(/^HapieCoin places no orders on CoinSwitch with this key\. /);
    // no ticket; and with no order ever sent, no list either
    expect(screen.queryByTestId("order-ticket")).toBeNull();
    expect(screen.queryByTestId("preview-orders")).toBeNull();
    expect(screen.queryByTestId("real-money")).toBeNull();
    await u.click(screen.getByTestId("account-orders-allow"));
    const dialog = await screen.findByTestId("order-consent-dialog");
    expect(within(dialog).getByTestId("order-consent-words").textContent).toBe("I agree that HapieCoin uses this CoinSwitch key to place and cancel orders on CoinSwitch, with real money, when I ask it to. Until now this key only read the account.");
    expect(within(dialog).getByTestId("real-money").textContent).toBe("REAL MONEY");
    const agree = within(dialog).getByTestId<HTMLButtonElement>("order-consent-agree");
    expect(agree.disabled).toBe(true);
    await u.type(within(dialog).getByTestId("live-confirm"), "LIV");
    expect(agree.disabled).toBe(true);
    await u.type(within(dialog).getByTestId("live-confirm"), "E");
    expect(agree.disabled).toBe(false);
    // the authenticator is on: without its code nothing is sent and nothing agreed
    await u.click(agree);
    expect(within(dialog).getByTestId("second-factor-error").textContent).toBe("Enter the 6-digit code from your authenticator app first");
    expect(posts("/order-consent")).toEqual([]);
    expect(book().consents).toEqual({});
    expect(screen.getByTestId("account-read-only")).toBeTruthy();
    await u.type(within(within(dialog).getByTestId("second-factor")).getAllByRole("textbox")[0]!, TEST_TOTP);
    await u.click(agree);
    // only the server's answer turns the card: REAL MONEY, and the sentence no longer says that no orders are placed
    await waitFor(() => expect(screen.queryByTestId("order-consent-dialog")).toBeNull());
    expect(book().consents[KEY.id]).toBeTruthy();
    const card = within(screen.getByTestId("account-snapshot"));
    expect(card.queryByTestId("account-read-only")).toBeNull();
    expect(card.queryByTestId("account-no-orders")).toBeNull();
    expect(card.getByTestId("account-real-orders").textContent).toBe("HapieCoin sends an order to CoinSwitch only when you place one below. CoinSwitch has no test environment: every order is for real money. These figures are CoinSwitch's own, exactly as it reported them; trades in HapieCoin are not part of this account.");
    expect(card.getByTestId("account-orders-allowed").textContent).toMatch(/^Orders are allowed with this key since /);
    // the mark is on the card, the ticket and the list
    expect(card.getAllByTestId("real-money")).toHaveLength(3);
    expect(posts("/order-consent")).toEqual([{ confirm: "LIVE" }]);
    expect(mock.calls.find((c) => c.method === "POST" && c.url.endsWith("/order-consent"))?.headers["x-second-factor"]).toBe(TEST_TOTP);
  });

  it("HC-SH-158 a refusal of the agreement is shown in the server's words; a code asked for unexpectedly brings the field; Not now agrees to nothing", async () => {
    owner({ agreed: false });
    const u = await show();
    await u.click(await screen.findByTestId("account-orders-allow"));
    let dialog = await screen.findByTestId("order-consent-dialog");
    await u.click(within(dialog).getByTestId("order-consent-close"));
    expect(screen.queryByTestId("order-consent-dialog")).toBeNull();
    expect(posts("/order-consent")).toEqual([]);
    // the server stops sending orders while the dialog is open: its sentence, and nothing agreed
    await u.click(screen.getByTestId("account-orders-allow"));
    dialog = await screen.findByTestId("order-consent-dialog");
    mock.state.previewOrderVenues = [];
    await u.type(within(dialog).getByTestId("live-confirm"), "LIVE{Enter}");
    await waitFor(() => expect(within(dialog).getByTestId("order-consent-refusal").textContent).toBe("Orders on CoinSwitch are not switched on on this server"));
    mock.state.previewOrderVenues = ["coinswitch"];
    // the authenticator was switched on elsewhere since this screen read the account: the refusal is said, and the field appears
    account().twoFactor = { enabled: true, pending: false, backupCodes: [] };
    await u.click(within(dialog).getByTestId("order-consent-agree"));
    await waitFor(() => expect(within(dialog).getByTestId("second-factor")).toBeTruthy());
    expect(within(dialog).getByTestId("second-factor-error").textContent).toBe("Enter the code from your authenticator app to confirm this change");
    // a wrong code is refused in the server's words, under the field
    await u.type(within(within(dialog).getByTestId("second-factor")).getAllByRole("textbox")[0]!, "111111");
    await u.click(within(dialog).getByTestId("order-consent-agree"));
    await waitFor(() => expect(within(dialog).getByTestId("second-factor-error").textContent).toBe("That code is not right. Codes change every 30 seconds; try the current one"));
    expect(book().consents).toEqual({});
  });

  it("HC-SH-158 the agreement is withdrawn on the card, but not while an order sent through the key may be open; a check that failed is said, never read as 'not agreed'", async () => {
    owner();
    const open = seed({ state: "resting", venueStatus: "New" });
    const u = await show();
    await u.click(await screen.findByTestId("account-orders-withdraw"));
    await waitFor(() => expect(screen.getByTestId("account-orders-withdraw-refusal").textContent).toBe("An order sent through this key may still be open · check or cancel it first"));
    expect(screen.getByTestId("preview-orders-card")).toBeTruthy();
    open.state = "cancelled";
    await u.click(screen.getByTestId("account-orders-withdraw"));
    await waitFor(() => expect(screen.getByTestId("account-read-only")).toBeTruthy());
    expect(book().consents).toEqual({});
    // the ticket goes with the agreement; the order that was sent stays listed
    expect(screen.queryByTestId("order-ticket")).toBeNull();
    expect(screen.getAllByTestId("preview-order")).toHaveLength(1);
    expect(screen.getByTestId("account-orders-offer")).toBeTruthy();
  });

  it("HC-SH-158 an agreement that could not be read is an error with its sentence: the card claims neither 'read only' nor that no orders are placed, offers no ticket, and still lists an open order", async () => {
    owner();
    const open = seed({ state: "resting", venueStatus: "New" });
    book().consentFails = { status: 503, message: "The agreement could not be read · try again in a moment" };
    const u = await show();
    await waitFor(() => expect(screen.getByTestId("account-orders-unknown").textContent).toContain("Could not check whether orders are allowed with this key: The agreement could not be read · try again in a moment"));
    expect(screen.getByTestId("account-orders-unknown-tag").textContent).toBe("orders: not known");
    expect(screen.queryByTestId("account-read-only")).toBeNull();
    expect(screen.queryByTestId("account-no-orders")).toBeNull();
    expect(screen.getByTestId("account-figures-note").textContent).toBe("These figures are CoinSwitch's own, exactly as it reported them; trades in HapieCoin are not part of this account.");
    expect(screen.getByTestId("account-snapshot").textContent).not.toContain("places no orders");
    expect(screen.queryByTestId("order-ticket")).toBeNull();
    expect(screen.queryByTestId("account-orders-offer")).toBeNull();
    // the order that may be open is there, with the mark, whatever is known of the agreement
    await waitFor(() => expect(rowOf(open.id).dataset["state"]).toBe("resting"));
    expect(within(screen.getByTestId("preview-orders")).getByTestId("real-money")).toBeTruthy();
    delete book().consentFails;
    await u.click(screen.getByTestId("account-orders-recheck"));
    await waitFor(() => expect(screen.getByTestId("order-ticket")).toBeTruthy());
    expect(screen.queryByTestId("account-orders-unknown-tag")).toBeNull();
  });

  it("HC-SH-158 a server that stopped sending orders since the key list was read: the agreement's own answer decides, and the card only reads", async () => {
    owner();
    intercept(async (url, init, res) => {
      if ((init?.method ?? "GET") === "GET" && url.endsWith("/order-consent")) return new Response(JSON.stringify({ ...((await res.json()) as Record<string, unknown>), possible: false }), { status: 200, headers: { "content-type": "application/json" } });
      return res;
    });
    await show();
    await waitFor(() => expect(screen.getByTestId("account-read-only")).toBeTruthy());
    expect(screen.getByTestId("account-no-orders")).toBeTruthy();
    for (const id of ["real-money", "order-ticket", "account-orders-offer", "account-orders-allowed"]) expect(screen.queryByTestId(id)).toBeNull();
  });

  it("HC-SH-158 a key whose owner has not agreed still shows an order that may be open, sent through another key, and the server's word on pressing it", async () => {
    owner({ agreed: false });
    const other = seed({ state: "resting", venueStatus: "New", accountId: "crd_other" });
    const u = await show();
    await waitFor(() => expect(rowOf(other.id).dataset["state"]).toBe("resting"));
    expect(within(rowOf(other.id)).getByTestId("preview-order-key").textContent).toBe("through a key that is no longer connected");
    expect(screen.getByTestId("preview-orders-card").dataset["agreed"]).toBe("false");
    expect(screen.queryByTestId("order-ticket")).toBeNull();
    expect(screen.getByTestId("account-read-only")).toBeTruthy();
    await u.click(within(rowOf(other.id)).getByTestId("preview-order-cancel"));
    await waitFor(() => expect(within(rowOf(other.id)).getByTestId("preview-order-said").textContent).toBe(ORDERS_NOT_AGREED));
    expect(rowOf(other.id).dataset["state"]).toBe("resting");
  });

  it("HC-SH-158 a key list that could not be read AGAIN does not take the card away: the ticket and the orders stay, with the error above them", async () => {
    owner();
    const open = seed({ state: "resting", venueStatus: "New" });
    const u = await show();
    await ticketFor(u, "120");
    await u.click(screen.getByTestId("order-review"));
    const dialog = await screen.findByTestId("order-confirm-dialog");
    let down = true;
    intercept((url, init, res) => (down && (init?.method ?? "GET") === "GET" && url.endsWith("/v1/credentials/read-only") ? new Response(JSON.stringify({ code: "UNAVAILABLE", message: "The keys could not be read · try again in a moment" }), { status: 503, headers: { "content-type": "application/json" } }) : res));
    await act(async () => {
      await shown.refetchQueries({ queryKey: queryKeys.readOnlyAccounts });
    });
    await waitFor(() => expect(screen.getByTestId("account-keys-stale").textContent).toContain("The list of connected keys could not be read again: The keys could not be read · try again in a moment · what is shown is from the last read"));
    // nothing was taken off the screen: the last look is still open, and the order that may be open is still listed
    expect(dialog.isConnected).toBe(true);
    expect(rowOf(open.id).dataset["state"]).toBe("resting");
    expect(screen.getByTestId("order-ticket")).toBeTruthy();
    expect(screen.queryByTestId("account-keys-error")).toBeNull();
    down = false;
    await u.click(within(dialog).getByTestId("order-confirm-close"));
    await u.click(screen.getByTestId("account-keys-reread"));
    await waitFor(() => expect(screen.queryByTestId("account-keys-stale")).toBeNull());
    expect(screen.getByTestId("order-ticket")).toBeTruthy();
  });

  it("HC-SH-158 a key connected again has no agreement: the card says so at once, without being read again by hand", async () => {
    owner();
    account().brokers = [...account().brokers, CS];
    function Reconnect() {
      const connect = useConnectReadOnly();
      return <button data-testid="reconnect" onClick={() => connect.mutate({ brokerId: CS.id, venue: "coinswitch", label: KEY.label, apiKey: "cs-key-0000abcd", apiSecret: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60" })}>again</button>;
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
    renderWithProviders(
      <>
        <AccountSnapshotCard venue="coinswitch" />
        <Reconnect />
      </>,
      { queryClient },
    );
    const u = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId("order-ticket")).toBeTruthy());
    await u.click(screen.getByTestId("reconnect"));
    // the agreement read for the old key is dropped with it: the new key is asked about, and only reads
    await waitFor(() => expect(screen.getByTestId("account-orders-offer")).toBeTruthy());
    expect(screen.queryByTestId("order-ticket")).toBeNull();
    expect(screen.getByTestId("account-read-only")).toBeTruthy();
  });

  it("HC-SH-158 on the desk, the Live tab of an exchange where orders could be placed no longer says 'no live trading' over the ticket: strategies are what it does not trade", async () => {
    process.env["NEXT_PUBLIC_PREVIEW_VENUES"] = "coinswitch";
    searchParamsMock.value = new URLSearchParams();
    HTMLCanvasElement.prototype.getContext = vi.fn(() => new Proxy({} as CanvasRenderingContext2D, { get: () => () => undefined, set: () => true })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    owner();
    useUiStore.setState({ venue: "coinswitch", asset: "BTC", legs: { BTC: [], ETH: [], XAUT: [] }, tradeFlow: null, adjust: null, paneSource: null, dialog: null, detailsId: null, workspaceTab: "live", builderTab: "builder", listScope: null });
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    await waitFor(() => expect(screen.getByTestId("live-exchange-chip").textContent).toBe("no strategy trading on CoinSwitch"));
    expect(screen.getByTestId("live-exchange-chip").dataset["state"]).toBe("unavailable");
    expect(await screen.findByTestId("order-ticket")).toBeTruthy();
    expect(screen.queryByTestId("net-positions")).toBeNull();
    // and where the server names no exchange for orders, the chip is what it was
    cleanup();
    mock.state.previewOrderVenues = [];
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("ready"));
    expect(screen.getByTestId("live-exchange-chip").textContent).toBe("no live trading on CoinSwitch");
    expect(screen.queryByTestId("order-ticket")).toBeNull();
    useUiStore.setState({ venue: "delta_india", workspaceTab: "paper" });
  });

  it("HC-SH-158 with no key yet, and in API Settings, the words follow whether orders could be placed here", async () => {
    owner({ agreed: false });
    account().readOnlyKeys = [];
    account().brokers = [...account().brokers, CS];
    useUiStore.setState({ venue: "coinswitch" });
    const queryClient = makeQueryClient();
    renderWithProviders(
      <>
        <AccountSnapshotCard venue="coinswitch" />
        <ApiSettingsDialog open onOpenChange={() => undefined} />
      </>,
      { queryClient },
    );
    await waitFor(() => expect(screen.getByTestId("account-snapshot").textContent).toBe("Connect a CoinSwitch key in Settings → API Settings to see that account's balance and positions here. A key only reads the account until you agree here that it may place orders on CoinSwitch."));
    await waitFor(() => expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("read-only"));
    const said = "A key only reads the account until you agree, on the Live tab, that it may place orders on CoinSwitch.";
    expect(screen.getByText(`Connect a CoinSwitch key so HapieCoin can read that account's balance and open positions. ${said}`)).toBeTruthy();
    expect(screen.getByText(`A key lets HapieCoin read the account's balance and positions. ${said}`)).toBeTruthy();
    expect(screen.queryByText(/places no orders on CoinSwitch/)).toBeNull();
    expect(screen.getByText("CoinSwitch API key · reads the account")).toBeTruthy();
    expect(orderCalls()).toEqual([]); // no key, so nothing to ask about
    // with a key connected, nothing there calls it "read only" either: it may place orders once agreed
    cleanup();
    account().readOnlyKeys = [KEY];
    renderWithProviders(<ApiSettingsDialog open onOpenChange={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("connected"));
    expect(screen.getByText("Connected · reads the account")).toBeTruthy();
    expect(screen.getByTestId("api-readonly-pill").textContent).toBe("reads · orders only if agreed");
    expect(screen.getByText("Add a CoinSwitch key or replace one · reads the account")).toBeTruthy();
    expect(screen.getByTestId("api-readonly-what").textContent).toBe("Balance and positions are read. Orders are placed on CoinSwitch only with a key you agreed to on the Live tab.");
    expect(screen.getByTestId("api-dialog").textContent).not.toMatch(/read only|No order can be placed|places no orders/);
    // the sentence of the trade flow, for a user who could order here
    expect(dataOnlyNote("coinswitch", true, true)).toBe("CoinSwitch on HapieCoin is for chains, analysis and paper trading. Strategies are not traded live there; a connected key reads the account, and places single orders only where you agreed to that on the Live tab.");
    expect(dataOnlyNote("coinswitch", false, true)).toBe(dataOnlyNote("coinswitch"));
    expect(dataOnlyNote("deribit", true, true)).toBe(dataOnlyNote("deribit"));
  });
});

describe("HC-TR-369 the order ticket (ADR-182)", () => {
  it("HC-TR-369 the size is shown and never typed; every figure is the server's for the option picked from the exchange's own strikes", async () => {
    owner();
    const u = await show();
    const ticket = await screen.findByTestId("order-ticket");
    expect(ticket.dataset["state"]).toBe("empty");
    expect(within(ticket).getByTestId("order-ticket-empty").textContent).toBe("Pick an option: coin, expiry, strike, and call or put.");
    expect(within(ticket).queryByTestId("order-review")).toBeNull();
    expect(within(screen.getByTestId("order-strike")).getAllByRole("option").map((o) => o.textContent)).toEqual(["no strike listed yet"]);
    await serveChain();
    // the strikes are the chain's rows for that expiry, and nothing else
    await waitFor(() => expect(within(screen.getByTestId("order-strike")).getAllByRole("option")).toHaveLength(ROWS.length + 1));
    expect(within(screen.getByTestId("order-expiry")).getAllByRole("option").map((o) => o.textContent)).toEqual(["25 Sep 2026", "30 Oct 2026"]);
    await u.selectOptions(screen.getByTestId("order-strike"), STRIKE);
    await waitFor(() => expect(ticket.dataset["state"]).toBe("unpriced"));
    expect(mock.calls.at(-1)!.url).toContain(`/v1/preview-orders/ticket?${ticketSearch({ accountId: KEY.id, side: "buy", option: { asset: "BTC", expiry: EXPIRY, strike: STRIKE, kind: "call" } })}`);
    expect(within(ticket).getByTestId("order-size").textContent).toBe("0.01 BTC");
    expect(within(ticket).getByTestId("order-step").textContent).toBe("step 5");
    expect(within(ticket).getByTestId("order-market").textContent).toMatch(/^bid 240mark 250ask 260a buy may be at most 273 · 5 % above the best askread at /);
    expect(within(ticket).getByTestId("order-ticket-count").textContent).toBe("0 of 10 sent today");
    expect(within(ticket).getByTestId("order-verdict").textContent).toBe("Type a limit price.");
    expect(within(ticket).getByTestId<HTMLButtonElement>("order-review").disabled).toBe(true);
    // one field takes typing, and it is the price: there is no size to type
    expect(within(ticket).getAllByRole("textbox").map((i) => i.getAttribute("aria-label"))).toEqual(["Limit price in USDT"]);
    expect(within(ticket).queryByRole("spinbutton")).toBeNull();
    // a put, another coin: the option is asked about again, by what it is
    await u.selectOptions(screen.getByTestId("order-kind"), "put");
    await waitFor(() => expect(mock.calls.at(-1)!.url).toContain("kind=put"));
    // another expiry has strikes of its own: the one picked is dropped, and that expiry's chain is asked for
    await u.selectOptions(screen.getByTestId("order-expiry"), LATER);
    await waitFor(() => expect(ticket.dataset["state"]).toBe("empty"));
    expect(screen.getByTestId<HTMLSelectElement>("order-strike").value).toBe("");
    await waitFor(() => expect(FakeSocket.last().sent.some((frame) => frame.includes(chainTopic("coinswitch", "BTC", LATER)))).toBe(true));
    await u.selectOptions(screen.getByTestId("order-asset"), "ETH");
    await waitFor(() => expect(ticket.dataset["state"]).toBe("empty")); // no strike of that coin is picked yet
    expect(within(screen.getByTestId("order-expiry")).getAllByRole("option").map((o) => o.textContent)).toEqual(["no expiry listed"]);
  });

  it("HC-TR-369 the last look opens only for an order the server says would pass: a price off its step, beyond the band or over the limit shows the server's sentence", async () => {
    owner();
    const u = await show();
    await ticketFor(u);
    const ticket = screen.getByTestId("order-ticket");
    // looked up each time: the button is drawn anew whenever the ticket is asked for again
    const review = () => within(ticket).getByTestId<HTMLButtonElement>("order-review");
    const verdict = () => within(ticket).getByTestId("order-verdict").textContent;
    for (const [price, said] of [
      ["257", `257 is not on the price step of ${SYMBOL} (5)`],
      ["275", "275 is more than 5 % above the best ask (260) · a buy is not sent that far above the market"],
    ] as const) {
      await typePrice(u, price);
      expect(verdict()).toBe(said);
      expect(ticket.dataset["state"]).toBe("refused");
      expect(review().disabled).toBe(true);
    }
    // something that is no price is not sent to the server at all
    const asked = book().ticketReads;
    await u.clear(screen.getByTestId("order-price"));
    await u.type(screen.getByTestId("order-price"), "abc");
    await waitFor(() => expect(verdict()).toBe("Type a price above zero, such as 120 or 0.5."), { timeout: 3000 });
    expect(review().disabled).toBe(true);
    await u.clear(screen.getByTestId("order-price"));
    await u.type(screen.getByTestId("order-price"), "0");
    await waitFor(() => expect(verdict()).toBe("Type a price above zero, such as 120 or 0.5."), { timeout: 3000 });
    expect(mock.calls.filter((c) => c.url.includes("price=abc") || c.url.includes("price=0&") || c.url.endsWith("price=0"))).toEqual([]);
    expect(book().ticketReads).toBeLessThanOrEqual(asked + 1);
    // the market's own figures fill the field when pressed
    await u.click(within(ticket).getByTestId("order-use-ask"));
    await waitFor(() => expect(ticket.dataset["state"]).toBe("ready"), { timeout: 3000 });
    expect(screen.getByTestId<HTMLInputElement>("order-price").value).toBe("260");
    expect(within(ticket).getByTestId("order-cost").textContent).toBe("cost 2.6 of 10 USDT for one order");
    expect(verdict()).toBe("This order passes the checks made here.");
    expect(review().disabled).toBe(false);
    // while a new price is being checked the button is off again: the answer on screen is for another price
    await u.type(screen.getByTestId("order-price"), "5");
    expect(review().disabled).toBe(true);
    expect(verdict()).toBe("Checking with CoinSwitch's list…");
    // over the limit for one order
    book().market = { ...book().market, ask: "1005", bid: "990", mark: "1000" };
    await typePrice(u, "1005");
    expect(verdict()).toBe("This order would cost 10.05 USDT, above the limit of 10 USDT for one order");
    // a figure the exchange does not show is a dash, never a button
    book().market = { ...book().market, bid: null, ask: null };
    await typePrice(u, "1000");
    expect(within(ticket).getByTestId("order-market").textContent).toMatch(/^bid —mark 1,000ask —a buy may be at most 1,050 · 5 % above the mark/);
    expect(within(ticket).queryByTestId("order-use-bid")).toBeNull();
  });

  it("HC-TR-369 a placed order goes out once, with no size, under a name of its own, after the typed word; it then stands in the list as the exchange was read to say", async () => {
    owner();
    const u = await show();
    await ticketFor(u, "120");
    await u.click(screen.getByTestId("order-review"));
    const dialog = await screen.findByTestId("order-confirm-dialog");
    expect(within(dialog).getByTestId("order-confirm-sentence").textContent).toBe(`Buy 0.01 BTC of BTC 25 Sep 2026 ${Number(STRIKE).toLocaleString("en-US")} Call at a limit of 120 USDT`);
    expect(within(within(dialog).getByTestId("order-confirm-details")).getAllByRole("listitem").map((l) => l.textContent)).toEqual(["Cost 1.2 USDT · at most 10 USDT for one order", "On CoinSwitch, through key Main", "The size is CoinSwitch's smallest order at the moment it is sent"]);
    expect(within(dialog).getByTestId("real-money")).toBeTruthy();
    const sendButton = within(dialog).getByTestId<HTMLButtonElement>("order-confirm-send");
    expect(sendButton.textContent).toBe("Place order for real money");
    expect(sendButton.disabled).toBe(true);
    expect(posts("/v1/preview-orders")).toEqual([]);
    await u.type(within(dialog).getByTestId("live-confirm"), "LIVE");
    await u.click(sendButton);
    await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    const [sent] = posts("/v1/preview-orders");
    expect(Object.keys(sent!).sort()).toEqual(["accountId", "confirm", "idempotencyKey", "price", "side", "symbol"]);
    expect(sent).toMatchObject({ accountId: KEY.id, symbol: SYMBOL, side: "buy", price: "120", confirm: "LIVE" });
    expect(String(sent!["idempotencyKey"]).length).toBeGreaterThanOrEqual(8);
    expect(book().orders).toHaveLength(1);
    // the list: what the exchange was read to say, with its own word beside it
    const row = await screen.findByTestId("preview-order");
    expect(row.dataset["state"]).toBe("resting");
    expect(within(row).getByTestId("preview-order-state").textContent).toBe("Resting at CoinSwitch");
    expect(row.textContent).toContain("CoinSwitch: New");
    // the ticket is ready for another order: no price left in it, and the day's count moved
    expect(screen.getByTestId<HTMLInputElement>("order-price").value).toBe("");
    await waitFor(() => expect(screen.getByTestId("order-ticket-count").textContent).toBe("1 of 10 sent today"));
    // the next order, the same as the last, is a request of its own
    await typePrice(u, "120");
    await u.click(screen.getByTestId("order-review"));
    await u.click(within(await confirmWith(u)).getByTestId("order-confirm-send"));
    await waitFor(() => expect(book().orders).toHaveLength(2));
    const names = posts("/v1/preview-orders").map((p) => p["idempotencyKey"]);
    expect(new Set(names).size).toBe(2);
  });

  it("HC-TR-369 an answer that never arrives is said to be just that; pressing again sends the same request and makes no second order", async () => {
    owner();
    const u = await show();
    await ticketFor(u, "120");
    // the server takes the order, and its answer is lost on the way back
    const real = globalThis.fetch;
    let lose = true;
    const lossy: typeof fetch = async (input, init) => {
      const res = await real(input, init);
      if (lose && init?.method === "POST" && typeof input === "string" && input.endsWith("/v1/preview-orders")) {
        lose = false;
        throw new TypeError("Failed to fetch");
      }
      return res;
    };
    globalThis.fetch = lossy;
    await u.click(screen.getByTestId("order-review"));
    const dialog = await confirmWith(u);
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(dialog).getByTestId("order-confirm-failure").textContent).toBe("No answer came back, so it is not known whether CoinSwitch has the order. Close this and look at the list below before anything else. Placing the same order again within ten minutes repeats the same request, which cannot make a second order."));
    expect(book().orders).toHaveLength(1);
    // the list was read again, and shows the order that exists
    await waitFor(() => expect(screen.getAllByTestId("preview-order")).toHaveLength(1));
    // the same press again: the same name, answered with the first order. That is said, and the dialog does not close as if an order had just been sent
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(dialog).getByTestId("order-confirm-failure").textContent).toBe("This is the order your earlier request made (resting at coinswitch) · nothing was sent again. Close this and use its buttons in the list below."));
    expect(screen.getByTestId<HTMLInputElement>("order-price").value).toBe("120");
    await u.click(within(dialog).getByTestId("order-confirm-close"));
    const names = posts("/v1/preview-orders").map((p) => p["idempotencyKey"]);
    expect(names).toHaveLength(2);
    expect(names[0]).toBe(names[1]);
    expect(book().orders).toHaveLength(1);
    // closing the dialog and opening it again for the same order keeps the name too
    book().placeAnswer = "lost";
    lose = true;
    await typePrice(u, "125");
    await u.click(screen.getByTestId("order-review"));
    let again = await confirmWith(u);
    await u.click(within(again).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(again).getByTestId("order-confirm-failure")).toBeTruthy());
    await u.click(within(again).getByTestId("order-confirm-close"));
    await u.click(screen.getByTestId("order-review"));
    again = await confirmWith(u);
    expect(within(again).queryByTestId("order-confirm-failure")).toBeNull(); // a new look starts clean
    await u.click(within(again).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(again).getByTestId("order-confirm-failure").textContent).toBe("This is the order your earlier request made (not confirmed) · nothing was sent again. Close this and use its buttons in the list below."));
    await u.click(within(again).getByTestId("order-confirm-close"));
    const later = posts("/v1/preview-orders").map((p) => p["idempotencyKey"]);
    expect(later[2]).toBe(later[3]);
    expect(later[2]).not.toBe(later[0]);
    expect(book().orders).toHaveLength(2);
    // that one was taken with its answer lost at the exchange: not confirmed, which is not a failure
    expect(rowOf(book().orders[1]!.id).dataset["state"]).toBe("unconfirmed");
  });

  it("HC-TR-369 what the server refuses at the last moment is shown in its words and nothing is placed; an order the exchange refuses is said so", async () => {
    owner();
    const u = await show();
    await ticketFor(u, "120");
    await u.click(screen.getByTestId("order-review"));
    const dialog = await confirmWith(u);
    book().blocked = "Live trading is paused by the operator";
    await u.type(within(dialog).getByTestId("live-confirm"), "{Enter}"); // Enter sends once the word is in
    await waitFor(() => expect(within(dialog).getByTestId("order-confirm-failure").textContent).toBe("Live trading is paused by the operator"));
    expect(book().orders).toEqual([]);
    delete book().blocked;
    book().placeAnswer = "refused";
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    const row = await screen.findByTestId("preview-order");
    expect(within(row).getByTestId("preview-order-state").textContent).toBe("Refused");
    expect(within(row).getByTestId("preview-order-note").textContent).toBe("Insufficient available balance");
    expect(within(row).queryByTestId("preview-order-actions")).toBeNull();
    // and a buy at the ask fills
    book().placeAnswer = "taken";
    await typePrice(u, "260");
    await u.type(screen.getByTestId("order-price"), "{Enter}"); // Enter in the price field opens the last look
    await u.click(within(await confirmWith(u)).getByTestId("order-confirm-send"));
    await waitFor(() => expect(book().orders).toHaveLength(2));
    await waitFor(() => expect(rowOf(book().orders[1]!.id).dataset["state"]).toBe("filled"));
    expect(within(rowOf(book().orders[1]!.id)).getByTestId("preview-order-figures").textContent).toContain("filled 0.01avg price 260fee 0.0001");
  });

  it("HC-TR-369 a sell only closes: it starts from a bought position the card read, by the exchange's own name, and says the position is asked about when it is sent", async () => {
    owner();
    const u = await show();
    await u.click(await screen.findByTestId("order-side-sell"));
    const ticket = screen.getByTestId("order-ticket");
    expect(within(ticket).getByTestId("order-ticket-empty").textContent).toBe("Pick the position to close.");
    // only what the account holds bought; the sold position is not there, and there is no chain to pick from
    expect(within(screen.getByTestId("order-closing")).getAllByRole("option").map((o) => o.textContent)).toEqual(["position to close", "BTC 25 Sep 2026 80,000 Call · holds 0.02"]);
    expect(within(ticket).queryByTestId("order-strike")).toBeNull();
    await u.selectOptions(screen.getByTestId("order-closing"), HELD_SYMBOL);
    await waitFor(() => expect(ticket.dataset["state"]).toBe("unpriced"));
    expect(mock.calls.at(-1)!.url).toContain(`side=sell&symbol=${HELD_SYMBOL}`);
    expect(ticket.textContent).toContain("A sell only closes: CoinSwitch is asked about the position when the order is sent.");
    expect(within(ticket).getByTestId("order-market").textContent).toContain("a sell may be at least 228 · 5 % below the best bid");
    await typePrice(u, "225");
    expect(within(ticket).getByTestId("order-verdict").textContent).toBe("225 is more than 5 % below the best bid (240) · a sell is not sent that far below the market");
    await typePrice(u, "400");
    expect(within(ticket).getByTestId("order-cost").textContent).toBe("would bring 4 USDT");
    expect(within(ticket).getByTestId("order-verdict").textContent).toBe("This order passes the checks made here. The position is checked when it is sent.");
    await u.click(screen.getByTestId("order-review"));
    const dialog = await confirmWith(u);
    expect(within(dialog).getByTestId("order-confirm-sentence").textContent).toBe("Sell to close 0.01 BTC of BTC 25 Sep 2026 80,000 Call at a limit of 400 USDT");
    expect(within(dialog).getByTestId("order-confirm-details").textContent).toBe("Would bring 4 USDTOn CoinSwitch, through key MainThe size is CoinSwitch's smallest order at the moment it is sentA sell only closes: CoinSwitch is asked about the position first");
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(book().orders).toHaveLength(1));
    expect(book().orders[0]).toMatchObject({ side: "sell", reduceOnly: true, state: "resting" });
    expect(within(await screen.findByTestId("preview-order")).getByText("Sell to close").className).toContain("text-loss");
    // back to a buy: the price typed for the sell is not carried over
    await u.click(screen.getByTestId("order-side-buy"));
    expect(screen.queryByTestId("order-price")).toBeNull();
  });

  it("HC-TR-369 with nothing bought there is nothing to close, and an account that could not be read offers nothing either", async () => {
    owner();
    account().accountSnapshot = { ...HELD, positions: HELD.positions.filter((p) => p.side === "sell") };
    const u = await show();
    await u.click(await screen.findByTestId("order-side-sell"));
    expect(screen.getByTestId("order-nothing-held").textContent).toBe("The account holds no bought option to close.");
    expect(screen.queryByTestId("order-closing")).toBeNull();
    account().accountReadFails = { status: 503, message: "CoinSwitch answered HTTP 503 · try again in a moment" };
    await u.click(screen.getByTestId("account-refresh"));
    await waitFor(() => expect(screen.getByTestId("account-snapshot").dataset["state"]).toBe("error"));
    expect(screen.getByTestId("order-nothing-held").textContent).toBe("The account has not been read, so there is nothing to close yet.");
  });

  it("HC-TR-369 a ticket the server could not make is an error with its sentence, never a ticket; an option the exchange does not list is said so", async () => {
    owner();
    book().ticketFails = { status: 503, message: "CoinSwitch's list and prices could not be read, so an order cannot be checked · try again in a moment" };
    const u = await show();
    await screen.findByTestId("order-ticket");
    await serveChain();
    await waitFor(() => expect(within(screen.getByTestId("order-strike")).getAllByRole("option").length).toBeGreaterThan(1));
    await u.selectOptions(screen.getByTestId("order-strike"), STRIKE);
    const ticket = screen.getByTestId("order-ticket");
    await waitFor(() => expect(ticket.dataset["state"]).toBe("error"));
    expect(within(ticket).getByTestId("order-ticket-error").textContent).toContain("CoinSwitch's list and prices could not be read, so an order cannot be checked · try again in a moment");
    expect(within(ticket).queryByTestId("order-review")).toBeNull();
    delete book().ticketFails;
    book().market = { ...book().market, listed: false };
    await u.click(within(ticket).getByTestId("order-ticket-retry"));
    await waitFor(() => expect(ticket.dataset["state"]).toBe("refused"));
    expect(within(ticket).getByTestId("order-verdict").textContent).toBe(`BTC ${EXPIRY} ${STRIKE} call is not an option CoinSwitch lists for trading right now`);
    expect(within(ticket).getByTestId("order-size").textContent).toBe("—");
    expect(within(ticket).getByTestId("order-market").textContent).toMatch(/^bid —mark —ask —read at /);
    expect(within(ticket).getByTestId("order-step").textContent).toBe("");
  });
  it("HC-TR-369 a proxy's timeout is not shown as a refusal, and a reload of the page between two presses does not rename the order: still one order", async () => {
    owner();
    let u = await show();
    await ticketFor(u, "120");
    // the server takes the order; what comes back is a proxy's page, not the server's answer
    let fail = true;
    intercept((url, init, res) => {
      if (fail && init?.method === "POST" && url.endsWith("/v1/preview-orders")) {
        fail = false;
        return new Response("<html>504 Gateway Timeout</html>", { status: 504, statusText: "Gateway Timeout" });
      }
      return res;
    });
    await u.click(screen.getByTestId("order-review"));
    const dialog = await confirmWith(u);
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(dialog).getByTestId("order-confirm-failure").textContent).toBe("The answer that came back could not be used (504: Gateway Timeout), so it is not known whether CoinSwitch has the order. Close this and look at the list below before anything else. Placing the same order again within ten minutes repeats the same request, which cannot make a second order."));
    expect(book().orders).toHaveLength(1);
    // another order is placed and answered in between: it has a name of its own and does not take the first one's
    await u.click(within(dialog).getByTestId("order-confirm-close"));
    await typePrice(u, "125");
    await u.click(screen.getByTestId("order-review"));
    await u.click(within(await confirmWith(u)).getByTestId("order-confirm-send"));
    await waitFor(() => expect(book().orders).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    // the page is loaded anew (what it held in memory is gone), and the first order is typed again
    cleanup();
    requestNamesAfterReload();
    u = await show();
    await waitFor(() => expect(screen.getAllByTestId("preview-order")).toHaveLength(2)); // the list shows the orders that exist
    await ticketFor(u, "120");
    await u.click(screen.getByTestId("order-review"));
    const third = await confirmWith(u);
    await u.click(within(third).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(third).getByTestId("order-confirm-failure").textContent).toMatch(/^This is the order your earlier request made \(resting at coinswitch\) · nothing was sent again\./));
    const names = posts("/v1/preview-orders").map((p) => [p["price"], p["idempotencyKey"]]);
    expect(names.map(([price]) => price)).toEqual(["120", "125", "120"]);
    expect(names[2]![1]).toBe(names[0]![1]);
    expect(names[1]![1]).not.toBe(names[0]![1]);
    expect(book().orders).toHaveLength(2);
  });

  it("HC-TR-369 an order answered as not confirmed is still in doubt: the same order typed again is the same request, not a second order; a closed one can be placed anew", async () => {
    owner();
    const u = await show();
    await ticketFor(u, "120");
    // the server answers, and what it answers is an order that may or may not exist at the exchange
    book().placeAnswer = "lost";
    await u.click(screen.getByTestId("order-review"));
    await u.click(within(await confirmWith(u)).getByTestId("order-confirm-send"));
    await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    expect(await screen.findByText("Order sent · not confirmed")).toBeTruthy();
    expect(book().orders.map((o) => o.state)).toEqual(["unconfirmed"]);
    // typed again: the same request, answered with that order, and nothing sent
    await typePrice(u, "120");
    await u.click(screen.getByTestId("order-review"));
    let dialog = await confirmWith(u);
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(dialog).getByTestId("order-confirm-failure").textContent).toBe("This is the order your earlier request made (not confirmed) · nothing was sent again. Close this and use its buttons in the list below."));
    expect(book().orders).toHaveLength(1);
    let names = posts("/v1/preview-orders").map((p) => p["idempotencyKey"]);
    expect(names).toHaveLength(2);
    expect(names[1]).toBe(names[0]);
    await u.click(within(dialog).getByTestId("order-confirm-close"));
    // the order is closed (its owner cancelled it): the same press says so once, and the next press is a new order
    book().orders[0]!.state = "cancelled";
    book().placeAnswer = "taken";
    await u.click(screen.getByTestId("order-review"));
    dialog = await confirmWith(u);
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(dialog).getByTestId("order-confirm-failure").textContent).toBe("This is the order your earlier request made (cancelled) · nothing was sent again. It is closed: to place the same order anew, press the button again."));
    expect(book().orders).toHaveLength(1);
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    expect(book().orders).toHaveLength(2);
    names = posts("/v1/preview-orders").map((p) => p["idempotencyKey"]);
    expect([names[2] === names[0], names[3] === names[0]]).toEqual([true, false]);
  });

  it("HC-TR-369 an order is sent when it is placed or not at all: it is never held back for a network that is away and sent when it returns", async () => {
    owner();
    const u = await show();
    await ticketFor(u, "120");
    onlineManager.setOnline(false);
    try {
      await u.click(screen.getByTestId("order-review"));
      await u.click(within(await confirmWith(u)).getByTestId("order-confirm-send"));
      // the request left at once (the mock answers it); it did not wait for the network to be called back
      await waitFor(() => expect(posts("/v1/preview-orders")).toHaveLength(1));
      await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    } finally {
      onlineManager.setOnline(true);
    }
    expect(book().orders).toHaveLength(1);
  });

  it("HC-TR-369 the last look cannot be closed while its request is on its way, so its answer never lands unseen", async () => {
    owner();
    const u = await show();
    await ticketFor(u, "120");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    intercept(async (url, init, res) => {
      if (init?.method === "POST" && url.endsWith("/v1/preview-orders")) await held;
      return res;
    });
    await u.click(screen.getByTestId("order-review"));
    const dialog = await confirmWith(u);
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(dialog).getByTestId<HTMLButtonElement>("order-confirm-close").disabled).toBe(true));
    await u.keyboard("{Escape}");
    expect(screen.getByTestId("order-confirm-dialog")).toBeTruthy();
    release();
    await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    expect(book().orders).toHaveLength(1);
  });
});

describe("HC-TR-370 the order list and what can be done to an order (ADR-182)", () => {
  it("HC-TR-370 each of the nine states has its words, and only an order that may still be at the exchange has buttons", async () => {
    owner();
    const states: PreviewOrder["state"][] = ["sent", "unconfirmed", "resting", "filled", "part_cancelled", "cancelled", "refused", "not_placed", "unlisted"];
    for (const state of states) seed({ state });
    seed({ state: "unconfirmed", attempts: 3, note: "CoinSwitch did not answer in time", side: "sell", filledQty: "0", checkedAt: new Date().toISOString() });
    await show();
    await waitFor(() => expect(screen.getByTestId("preview-orders").dataset["state"]).toBe("ready"));
    const rows = screen.getAllByTestId("preview-order");
    const shown: Record<string, string | null> = Object.fromEntries(rows.map((r) => [r.dataset["state"] ?? "", within(r).getByTestId("preview-order-state").textContent]));
    expect(shown).toEqual({ sent: "Sending", unconfirmed: "Not confirmed", resting: "Resting at CoinSwitch", filled: "Filled", part_cancelled: "Part filled, then cancelled", cancelled: "Cancelled", refused: "Refused", not_placed: "Not placed", unlisted: "No longer listed" });
    const buttons = (state: string, n = 0) => within(rows.filter((r) => r.dataset["state"] === state)[n]!).queryAllByRole("button").map((b) => b.textContent);
    expect(buttons("resting")).toEqual(["Check", "Cancel", "Mark as no longer listed"]);
    expect(buttons("sent")).toEqual(["Check", "Cancel", "Send again", "Mark as not placed"]);
    for (const closed of ["filled", "part_cancelled", "cancelled", "refused", "not_placed", "unlisted"]) expect(buttons(closed)).toEqual([]);
    // newest first: the order sent three times is on top, and is not offered a fourth send
    expect(buttons("unconfirmed", 0)).toEqual(["Check", "Cancel", "Mark as not placed"]);
    expect(within(rows[0]!).getByTestId("preview-order-sends-used").textContent).toBe("sent 3 times, the most for one order");
    expect(within(rows[0]!).getByTestId("preview-order-note").textContent).toBe("CoinSwitch did not answer in time");
    expect(within(rows[0]!).getByTestId("preview-order-figures").textContent).toMatch(/^filled 0avg price —fee —sent 3 times, under one idchecked .+placed /);
    expect(within(rows[1]!).getByTestId("preview-order-figures").textContent).toContain("not read back from CoinSwitch yet");
    expect(stateWords("resting", "Somewhere")).toBe("Resting at Somewhere");
    // each order names the key it went through: its buttons act through that key, whichever the card shows
    expect(new Set(rows.map((r) => within(r).getByTestId("preview-order-key").textContent))).toEqual(new Set(["through key Main"]));
  });

  it("HC-TR-370 Check, Cancel and settling book what the exchange was read to say; a refusal is shown under its order in the server's words", async () => {
    owner();
    const one = seed();
    const u = await show();
    await waitFor(() => expect(screen.getByTestId("preview-orders").dataset["state"]).toBe("ready"));
    // the exchange cannot be asked: the sentence, and the order as it was
    book().findAnswer = "unreadable";
    await u.click(within(rowOf(one.id)).getByTestId("preview-order-check"));
    await waitFor(() => expect(within(rowOf(one.id)).getByTestId("preview-order-said").textContent).toBe("CoinSwitch could not be asked about this order: it did not answer · nothing is changed"));
    expect(rowOf(one.id).dataset["state"]).toBe("unconfirmed");
    // it lists the order: settling is refused, and the order is shown as it stands
    book().findAnswer = "listed";
    await u.click(within(rowOf(one.id)).getByTestId("preview-order-settle"));
    await waitFor(() => expect(within(rowOf(one.id)).getByTestId("preview-order-said").textContent).toBe("CoinSwitch lists this order (New) · it is shown as it stands, not settled"));
    await waitFor(() => expect(rowOf(one.id).dataset["state"]).toBe("resting"));
    // a cancel the exchange has not acted on yet leaves it open, with the server's note; the next press clears what was said before
    book().cancelAnswer = "ignored";
    await u.click(within(rowOf(one.id)).getByTestId("preview-order-cancel"));
    await waitFor(() => expect(within(rowOf(one.id)).getByTestId("preview-order-note").textContent).toBe("A cancel was sent and CoinSwitch took it · CoinSwitch still lists the order as open · check again in a moment"));
    expect(within(rowOf(one.id)).queryByTestId("preview-order-said")).toBeNull();
    book().cancelAnswer = "taken";
    await u.click(within(rowOf(one.id)).getByTestId("preview-order-cancel"));
    await waitFor(() => expect(rowOf(one.id).dataset["state"]).toBe("cancelled"));
    expect(within(rowOf(one.id)).queryByTestId("preview-order-actions")).toBeNull();
    // an order the exchange never listed is settled by its owner, and one it lists no more likewise
    const two = seed();
    const three = seed({ state: "resting", venueStatus: "New" });
    await u.click(screen.getByTestId("preview-orders-refresh"));
    await waitFor(() => expect(screen.getAllByTestId("preview-order")).toHaveLength(3));
    book().findAnswer = "absent";
    await u.click(within(rowOf(two.id)).getByTestId("preview-order-check"));
    await waitFor(() => expect(within(rowOf(two.id)).getByTestId("preview-order-note").textContent).toBe("CoinSwitch does not list this order · if CoinSwitch's own app does not show it either, mark it as not placed, or send it again"));
    await u.click(within(rowOf(two.id)).getByTestId("preview-order-settle"));
    await waitFor(() => expect(rowOf(two.id).dataset["state"]).toBe("not_placed"));
    await u.click(within(rowOf(three.id)).getByTestId("preview-order-settle"));
    await waitFor(() => expect(rowOf(three.id).dataset["state"]).toBe("unlisted"));
    expect(mock.calls.filter((c) => c.method === "POST" && /preview-orders\/.+\/(check|cancel|settle)$/.test(c.url)).every((c) => c.body === undefined)).toBe(true);
  });

  it("HC-TR-370 Send again asks for the typed word, keeps the id, and shows a refusal in the dialog; an order the exchange lists is not sent again", async () => {
    owner();
    const one = seed();
    const u = await show();
    await waitFor(() => expect(screen.getByTestId("preview-orders").dataset["state"]).toBe("ready"));
    book().findAnswer = "unreadable";
    await u.click(within(rowOf(one.id)).getByTestId("preview-order-send-again"));
    let dialog = await screen.findByTestId("order-confirm-dialog");
    expect(within(dialog).getByTestId("order-confirm-sentence").textContent).toBe(`Buy 0.01 BTC of BTC 25 Sep 2026 ${Number(STRIKE).toLocaleString("en-US")} Call at a limit of 120 USDT`);
    expect(within(dialog).getByTestId("order-confirm-details").textContent).toBe("Under the same id as before: CoinSwitch is asked first, and an order it already lists is not sent againSent 1 time so far · at most 3On CoinSwitch, through key Main");
    expect(within(dialog).getByTestId<HTMLButtonElement>("order-confirm-send").disabled).toBe(true);
    await u.type(within(dialog).getByTestId("live-confirm"), "LIVE");
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(dialog).getByTestId("order-confirm-failure").textContent).toBe("CoinSwitch could not be asked whether it holds this order: it did not answer · it is not sent again"));
    expect(book().orders[0]!.attempts).toBe(1);
    // closed and opened again, the refusal is gone; the exchange does not list it, so it goes out again under its id
    await u.click(within(dialog).getByTestId("order-confirm-close"));
    book().findAnswer = "absent";
    await u.click(within(rowOf(one.id)).getByTestId("preview-order-send-again"));
    dialog = await confirmWith(u);
    expect(within(dialog).queryByTestId("order-confirm-failure")).toBeNull();
    await u.click(within(dialog).getByTestId("order-confirm-send"));
    await waitFor(() => expect(screen.queryByTestId("order-confirm-dialog")).toBeNull());
    expect(posts(`/v1/preview-orders/${one.id}/send-again`).at(-1)).toEqual({ confirm: "LIVE" });
    expect(book().orders).toHaveLength(1);
    expect(book().orders[0]).toMatchObject({ id: one.id, attempts: 2, state: "resting" });
    await waitFor(() => expect(within(rowOf(one.id)).getByTestId("preview-order-figures").textContent).toContain("sent 2 times, under one id"));
    // an order the exchange lists is answered as it stands, not sent again
    const two = seed();
    book().findAnswer = "listed";
    await u.click(screen.getByTestId("preview-orders-refresh"));
    await waitFor(() => expect(screen.getAllByTestId("preview-order")).toHaveLength(2));
    await u.click(within(rowOf(two.id)).getByTestId("preview-order-send-again"));
    await u.click(within(await confirmWith(u)).getByTestId("order-confirm-send"));
    await waitFor(() => expect(within(rowOf(two.id)).getByTestId("preview-order-note").textContent).toBe("Not sent again: CoinSwitch lists this order"));
    expect(book().orders[1]!.attempts).toBe(1);
  });

  it("HC-TR-370 the server's waits are counted down: nothing is pressed while a request is on its way, and an order just sent is neither sent again nor settled yet", async () => {
    owner();
    mock.state.previewOrderWaitMs = 5000;
    const u = await show();
    await waitFor(() => expect(screen.getByTestId("preview-orders").dataset["state"]).toBe("empty"));
    // stamped now, with the page already drawn, so that a slow machine still sees the wait
    const fresh = new Date().toISOString();
    const flying = seed({ state: "sent", createdAt: fresh, sentAt: fresh });
    const late = seed({ state: "unconfirmed", createdAt: fresh, sentAt: fresh });
    await u.click(screen.getByTestId("preview-orders-refresh"));
    await waitFor(() => expect(screen.getByTestId("preview-orders").dataset["state"]).toBe("ready"));
    const button = (id: string, what: string) => within(rowOf(id)).getByTestId<HTMLButtonElement>(`preview-order-${what}`);
    // on its way: every button is off, and the row says why
    expect(within(rowOf(flying.id)).getByTestId("preview-order-on-its-way").textContent).toMatch(/^a request is on its way to CoinSwitch · \d+ s$/);
    for (const what of ["check", "cancel", "send-again", "settle"]) expect(button(flying.id, what).disabled).toBe(true);
    // just sent: it may simply not be listed yet, so it is read and cancelled but not sent again or settled
    expect(button(late.id, "check").disabled).toBe(false);
    expect(button(late.id, "cancel").disabled).toBe(false);
    expect(button(late.id, "send-again").textContent).toMatch(/^Send again in [1-5] s$/);
    expect(button(late.id, "send-again").disabled).toBe(true);
    expect(button(late.id, "settle").textContent).toMatch(/^Mark as not placed in [1-5] s$/);
    expect(button(late.id, "settle").disabled).toBe(true);
    // the wait passes by the clock, with no press and no read
    const reads = mock.calls.length;
    await waitFor(() => expect(button(late.id, "send-again").textContent).toBe("Send again"), { timeout: 9000, interval: 200 });
    expect(button(late.id, "send-again").disabled).toBe(false);
    expect(button(late.id, "settle").disabled).toBe(false);
    expect(mock.calls.length).toBe(reads);
    // the figures by themselves
    const limits = { waitMs: 60_000, inFlightMs: 30_000 };
    const at = Date.parse("2026-09-07T10:00:00.000Z");
    expect(waitsOf({ state: "sent", sentAt: "2026-09-07T10:00:00.000Z" }, limits, at + 1)).toEqual({ onItsWay: 30, beforeBelieved: 60 });
    expect(waitsOf({ state: "unconfirmed", sentAt: "2026-09-07T10:00:00.000Z" }, limits, at + 29_001)).toEqual({ onItsWay: 0, beforeBelieved: 31 });
    expect(waitsOf({ state: "sent", sentAt: "2026-09-07T10:00:00.000Z" }, limits, at + 60_000)).toEqual({ onItsWay: 0, beforeBelieved: 0 });
  });

  it("HC-TR-370 a list that could not be read is an error with its sentence, never 'no orders'; read again, it shows what is there", async () => {
    owner();
    book().listFails = { status: 503, message: "The orders could not be read · try again in a moment" };
    const u = await show();
    const list = await screen.findByTestId("preview-orders");
    await waitFor(() => expect(list.dataset["state"]).toBe("error"));
    expect(within(list).getByTestId("preview-orders-error").textContent).toBe("Your orders could not be read: The orders could not be read · try again in a moment · an order may be open all the same; look in CoinSwitch's own app");
    expect(within(list).queryByTestId("preview-orders-empty")).toBeNull();
    expect(within(list).getByTestId("preview-orders-read-at").textContent).toBe("");
    delete book().listFails;
    await u.click(within(list).getByTestId("preview-orders-refresh"));
    await waitFor(() => expect(list.dataset["state"]).toBe("empty"));
    expect(within(list).getByTestId("preview-orders-empty").textContent).toBe("No order was sent from HapieCoin yet. Orders placed in CoinSwitch's own app are under Recent orders and fills above.");
    expect(within(list).getByTestId("preview-orders-read-at").textContent).toMatch(/^read at /);
    expect(within(list).getByTestId("real-money")).toBeTruthy();
  });
  it("HC-TR-370 while a request for one order is out, no button of any order is pressed: each answer is shown under its own order", async () => {
    owner();
    const one = seed();
    const two = seed({ state: "resting", venueStatus: "New" });
    const u = await show();
    await waitFor(() => expect(screen.getByTestId("preview-orders").dataset["state"]).toBe("ready"));
    const buttons = (id: string) => within(rowOf(id)).getAllByRole<HTMLButtonElement>("button");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    intercept(async (url, init, res) => {
      if (init?.method === "POST" && url.endsWith(`/${two.id}/check`)) await held;
      return res;
    });
    await u.click(within(rowOf(two.id)).getByTestId("preview-order-check"));
    await waitFor(() => expect(buttons(one.id).every((b) => b.disabled)).toBe(true));
    expect(buttons(two.id).every((b) => b.disabled)).toBe(true);
    release();
    await waitFor(() => expect(buttons(one.id).some((b) => !b.disabled)).toBe(true));
    // each button names its order to a reader that cannot see the row
    expect(within(rowOf(one.id)).getByTestId("preview-order-check").getAttribute("aria-label")).toBe(`Check BTC 25 Sep 2026 ${Number(STRIKE).toLocaleString("en-US")} Call, buy at 120`);
    expect(within(rowOf(two.id)).getByTestId("preview-order-settle").getAttribute("aria-label")).toBe(`Mark as no longer listed: BTC 25 Sep 2026 ${Number(STRIKE).toLocaleString("en-US")} Call, buy at 120`);
    // a cancel whose answer never comes says what is not known, under its order
    intercept((url, init, res) => {
      if (init?.method === "POST" && url.endsWith(`/${two.id}/cancel`)) throw new TypeError("Failed to fetch");
      return res;
    });
    await u.click(within(rowOf(two.id)).getByTestId("preview-order-cancel"));
    await waitFor(() => expect(within(rowOf(two.id)).getByTestId("preview-order-said").textContent).toBe("No answer came back, so it is not known whether the cancel reached CoinSwitch. Check the order before anything else."));
  });
});

describe("HC-TR-369 the requests behind the ticket (ADR-182)", () => {
  it("HC-TR-369 what failed to send is said in the server's words when it answered, and as 'no answer' when it did not", () => {
    expect(sendFailure(new ApiError(409, "CONFLICT", ORDERS_NOT_AGREED), "CoinSwitch")).toBe(ORDERS_NOT_AGREED);
    expect(sendFailure(new TypeError("Failed to fetch"), "CoinSwitch")).toMatch(/^No answer came back, so it is not known whether CoinSwitch has the order\./);
    // an answer that may have come AFTER the order left is never shown as a refusal: a proxy's timeout, a server error, a 503 that is not the API's own, an answer that could not be read
    for (const e of [new ApiError(504, "HTTP_ERROR", "Gateway Timeout"), new ApiError(500, "INTERNAL", "Something went wrong"), new ApiError(503, "HTTP_ERROR", "Service Unavailable"), new ApiError(201, "INVALID_RESPONSE", "Response from /v1/preview-orders did not match the schema"), new ApiError(502, "HTTP_ERROR", "Bad Gateway"), new ApiError(401, "UNAUTHORIZED", "Unauthorized")]) {
      const said = sendFailure(e, "CoinSwitch");
      expect(said, e.message).toMatch(new RegExp(`^The answer that came back could not be used \\(${e.status}: `));
      expect(said).toContain("it is not known whether CoinSwitch has the order");
    }
    // a refusal the API gives before anything is sent is its own sentence, whatever it was for
    for (const status of [400, 401, 403, 404, 409, 429, 503]) expect(sendFailure(new ApiError(status, "SOME_CODE", "the server's own words"), "CoinSwitch", "cancel")).toBe("the server's own words");
    // and what is not known is said of the thing that was asked for
    const lost = new TypeError("Failed to fetch");
    expect(sendFailure(lost, "CoinSwitch", "again")).toBe("No answer came back, so it is not known whether CoinSwitch has the order. Close this and check the order in the list before anything else.");
    expect(sendFailure(lost, "CoinSwitch", "cancel")).toBe("No answer came back, so it is not known whether the cancel reached CoinSwitch. Check the order before anything else.");
    expect(sendFailure(lost, "CoinSwitch", "read")).toBe("No answer came back. Nothing is known to have changed · try again.");
  });

  it("HC-TR-369 each order's request has a name of its own, kept outside the screen until that order is answered or ten minutes after its last use", () => {
    const KEY_OF_NAMES = "hapiecoin.preview-order.requests";
    const at = 1_800_000_000_000;
    const a = requestNameFor("crd|SYM|buy|120", at);
    expect(a.length).toBeGreaterThanOrEqual(8);
    // another order in between has its own name, and does not take the first one's
    const b = requestNameFor("crd|SYM|buy|125", at + 1000);
    expect(b).not.toBe(a);
    expect(requestNameFor("crd|SYM|buy|120", at + 2000)).toBe(a);
    // both are in the tab's storage, so a reload of the page finds them
    expect(JSON.parse(window.sessionStorage.getItem(KEY_OF_NAMES) ?? "{}")).toEqual({ "crd|SYM|buy|120": { name: a, at: at + 2000 }, "crd|SYM|buy|125": { name: b, at: at + 1000 } });
    requestNamesAfterReload();
    expect(requestNameFor("crd|SYM|buy|120", at + 3000)).toBe(a);
    // the ten minutes run from the last use, not the first: used at nine minutes, it still holds at eighteen
    expect(requestNameFor("crd|SYM|buy|120", at + 9 * 60_000)).toBe(a);
    expect(requestNameFor("crd|SYM|buy|120", at + 18 * 60_000)).toBe(a);
    // a clock that steps back, a little or a lot, never renames an order: a name from "later" is kept
    expect(requestNameFor("crd|SYM|buy|120", at + 18 * 60_000 - 5)).toBe(a);
    expect(requestNameFor("crd|SYM|buy|120", at - 30 * 60_000)).toBe(a);
    expect(requestNameFor("crd|SYM|buy|120", at + 18 * 60_000 - 5)).toBe(a);
    // ten minutes after its last use it is a new request, and the other order's name, unused that long, is gone too
    const later = at + 18 * 60_000 + REQUEST_NAME_TTL_MS; // (the stamp was never moved back by the clock that went back)
    expect(requestNameFor("crd|SYM|buy|120", later)).not.toBe(a);
    expect(Object.keys(JSON.parse(window.sessionStorage.getItem(KEY_OF_NAMES) ?? "{}") as object)).toEqual(["crd|SYM|buy|120"]);
    // an answered order is forgotten, and only that one
    const c = requestNameFor("crd|SYM|sell|400", later);
    const d = requestNameFor("crd|SYM|buy|125", later);
    forgetRequestName("crd|SYM|sell|400", later);
    expect(requestNameFor("crd|SYM|sell|400", later)).not.toBe(c);
    expect(requestNameFor("crd|SYM|buy|125", later)).toBe(d);
    forgetRequestName();
    expect(window.sessionStorage.getItem(KEY_OF_NAMES)).toBeNull();
    expect(requestNameFor("crd|SYM|buy|125", later)).not.toBe(d);
    // what is in the storage but is no list of names is not taken for one
    for (const junk of ["7", "null", "not json", JSON.stringify({ "crd|SYM|buy|130": { name: 7, at: later }, "crd|SYM|buy|135": null, "crd|SYM|buy|140": { name: "kept-name-0001", at: later } })]) {
      window.sessionStorage.setItem(KEY_OF_NAMES, junk);
      requestNamesAfterReload();
      const made = requestNameFor("crd|SYM|buy|130", later) as unknown;
      expect(typeof made === "string" && made.length >= 8, junk).toBe(true);
    }
    expect(requestNameFor("crd|SYM|buy|140", later)).toBe("kept-name-0001");
    // a storage that takes no writes (full, or switched off) loses nothing while the page lives, even where it can still be read
    forgetRequestName();
    const refuse = (): never => {
      throw new Error("storage is off");
    };
    const full = [vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse), vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refuse)];
    try {
      const kept = requestNameFor("crd|SYM|buy|120", later);
      expect(requestNameFor("crd|SYM|buy|125", later + 1)).not.toBe(kept);
      expect(requestNameFor("crd|SYM|buy|120", later + 2)).toBe(kept);
      forgetRequestName("crd|SYM|buy|120", later + 3);
      expect(requestNameFor("crd|SYM|buy|120", later + 4)).not.toBe(kept);
      // and with no storage at all, a page that is new starts with no names and keeps its own
      const off = vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
      requestNamesAfterReload();
      const alone = requestNameFor("crd|SYM|buy|150", later);
      expect(requestNameFor("crd|SYM|buy|150", later + 1)).toBe(alone);
      off.mockRestore();
    } finally {
      for (const spy of full) spy.mockRestore();
      forgetRequestName();
    }
  });

  it("HC-TR-369 the ticket is asked for by the option's own name or by what it is, with a price only when one is typed", async () => {
    expect(ticketSearch({ accountId: "crd_1", side: "sell", option: { symbol: "BTC-25SEP26-80000-C-USDT" }, price: "400" })).toBe("accountId=crd_1&side=sell&symbol=BTC-25SEP26-80000-C-USDT&price=400");
    expect(ticketSearch({ accountId: "crd_1", side: "buy", option: { asset: "BTC", expiry: "2026-09-25", strike: "80000", kind: "put" } })).toBe("accountId=crd_1&side=buy&asset=BTC&expiry=2026-09-25&strike=80000&kind=put");
    // a placement says whether its answer is an order just made (201) or the one an earlier request with its name made (200)
    owner();
    const placing = { accountId: KEY.id, symbol: SYMBOL, side: "buy" as const, price: "120", idempotencyKey: "request-name-0001", confirm: "LIVE" };
    expect((await previewOrderFetchers().place(placing)).repeated).toBe(false);
    const repeat = await previewOrderFetchers().place(placing);
    expect([repeat.repeated, repeat.order.id, book().orders.length]).toEqual([true, book().orders[0]!.id, 1]);
    // a code is sent in its header only when there is one
    delete book().consents[KEY.id];
    const f = previewOrderFetchers();
    await f.agree(KEY.id, "LIVE", undefined);
    expect(mock.calls.at(-1)!.headers["x-second-factor"]).toBeUndefined();
    account().twoFactor = { enabled: true, pending: false, backupCodes: [] };
    await f.agree(KEY.id, "LIVE", TEST_TOTP);
    expect(mock.calls.at(-1)!.headers["x-second-factor"]).toBe(TEST_TOTP);
  });
});
