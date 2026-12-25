// HC-TR-344 / HC-TR-345 / HC-SH-153 (ADR-172): a trade's fee comes from a profile of its own exchange, or from that
// exchange's own fee settings, and never from another exchange's profile; a trade on an exchange with no profile is
// told so and given a way forward; the Live card does not borrow another exchange's connection; the currency tag
// reads sensibly beside rupees. Every case also pins the other side: Delta Exchange India shows what it showed.
import type { Broker, Strategy, StrategyLeg } from "@hapiecoin/schema";
import { chainTopic } from "@hapiecoin/schema";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket, installMockFetch, makeQueryClient, renderWithProviders, type MockFetch } from "../../test/helpers";
import { buildChain } from "../../test/fixtures/chain";
import { BuilderPanel } from "@/components/builder/BuilderPanel";
import { CardFigures } from "@/components/trading/CardFigures";
import { QuoteCurrencyTag } from "@/components/trading/QuoteCurrencyTag";
import { TradeModeDialog } from "@/components/trading/TradeModeDialog";
import { Workspace } from "@/components/workspace/Workspace";
import { queryKeys } from "./api/queries";
import { type MoneyFormat, USD, fmtMoney } from "./money";
import { useUiStore } from "./store";
import { feeFor, feeProfileFor } from "./strategy/paper";
import type { PaperBook } from "./strategy/usePaper";

const FLAG = "NEXT_PUBLIC_PREVIEW_VENUES";
const EMAIL = "fees@example.com";
const EXPIRY = "2026-09-25";
const NOTE = "Not confirmed by CoinSwitch: the rate is the one an account reported; the premium cap, GST and settlement fee are assumptions, and any charge CoinSwitch adds is not included";
const INR: MoneyFormat = { currency: "INR", rate: "83.5" };

const DELTA: Broker = { id: "brk_delta", name: "Delta Exchange India", feePct: "0.05", gstPct: "18", feeCapPct: "10", scope: "GLOBAL", venue: "delta_india" };
const DELTA_2: Broker = { id: "brk_delta_2", name: "Delta low fee", feePct: "0.03", gstPct: "18", feeCapPct: "10", scope: "USER", venue: "delta_india" };
const COINSWITCH: Broker = { id: "brk_cs", name: "My CoinSwitch", feePct: "0.02", gstPct: "18", feeCapPct: "100", scope: "USER", venue: "coinswitch" };
const DERIBIT: Broker = { id: "brk_db", name: "Deribit paper", feePct: "0.03", gstPct: "0", feeCapPct: "12.5", scope: "USER", venue: "deribit" };

const figures = (b: Broker) => ({ name: b.name, feePct: b.feePct, gstPct: b.gstPct, feeCapPct: b.feeCapPct, source: "profile" });
const OWN = { name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", source: "venue" };

let mock: MockFetch;
const acc = () => mock.state.accounts.get(EMAIL)!;

beforeEach(() => {
  delete process.env[FLAG];
  FakeSocket.reset();
  mock = installMockFetch();
  mock.loginAs(EMAIL);
  HTMLCanvasElement.prototype.getContext = vi.fn(() => new Proxy({} as CanvasRenderingContext2D, { get: () => () => undefined, set: () => true })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  useUiStore.setState({
    venue: "delta_india",
    asset: "BTC",
    expiry: { BTC: EXPIRY },
    legs: { BTC: [], ETH: [], XAUT: [] },
    strategy: { BTC: { name: "", basket: false, priceMode: "live", draftId: null }, ETH: { name: "", basket: false, priceMode: "live", draftId: null }, XAUT: { name: "", basket: false, priceMode: "live", draftId: null } },
    tradeFlow: null,
    adjust: null,
    paneSource: null,
    dialog: null,
    brokerId: null,
    protectPrompt: false,
    detailsId: null,
    workspaceTab: "paper",
    builderTab: "builder",
    targetPrice: null,
    targetDays: 0,
  });
});
afterEach(() => {
  delete process.env[FLAG];
  mock.restore();
});

describe("HC-TR-344 the fee figures of a trade come from its own exchange (ADR-172)", () => {
  it("uses the exchange's own fee settings when only another exchange's profile exists", () => {
    expect(feeProfileFor("coinswitch", [DELTA], null)).toEqual(OWN);
    expect(feeProfileFor("coinswitch", [DELTA], "brk_delta")).toEqual(OWN); // the profile chosen last is Delta's: not used here
    // one sold call, 100 lots of 0.01 BTC at spot 45,220: 0.01 % of the notional and 18 % GST on it; Delta's 0.05 % is five times that
    const legs = [{ id: "l1", kind: "call", lots: 100, price: "590.3" }];
    const own = feeFor(legs, 45_220, "0.01", feeProfileFor("coinswitch", [DELTA], "brk_delta"));
    expect(own.fee).toBeCloseTo(4.522, 10);
    expect(own.total).toBeCloseTo(4.522 * 1.18, 10);
    expect(feeFor(legs, 45_220, "0.01", DELTA).fee).toBeCloseTo(22.61, 10);
  });

  it("a profile chosen on one exchange is never used on another", () => {
    const all = [DELTA, COINSWITCH, DERIBIT, DELTA_2];
    expect(feeProfileFor("coinswitch", all, "brk_delta_2")).toEqual(figures(COINSWITCH));
    expect(feeProfileFor("delta_india", all, "brk_cs")).toEqual(figures(DELTA));
    expect(feeProfileFor("deribit", all, "brk_cs")).toEqual(figures(DERIBIT));
    expect(feeProfileFor("delta_india", [COINSWITCH, DELTA], null)).toEqual(figures(DELTA)); // not the first profile in the list: the first of this exchange
    expect(feeProfileFor("delta_india", all, "brk_delta_2")).toEqual(figures(DELTA_2)); // its own choice is kept
  });

  it("with only Delta Exchange India profiles the profile picked is the one picked before, for every stored choice", () => {
    for (const list of [[DELTA], [DELTA, DELTA_2], [DELTA_2, DELTA]]) {
      for (const stored of [null, undefined, "brk_delta", "brk_delta_2", "brk_gone"]) {
        const before = list.find((b) => b.id === stored) ?? list[0]!; // the expression the Builder and the workbench used
        expect(feeProfileFor("delta_india", list, stored), `${list.map((b) => b.id).join()} / ${String(stored)}`).toEqual(figures(before));
      }
    }
  });

  it("an exchange with no fee settings of its own and no profile gives nothing; while the profiles load nothing is said either", () => {
    expect(feeProfileFor("deribit", [DELTA], "brk_delta")).toBeNull();
    expect(feeProfileFor("deribit", [], null)).toBeNull();
    expect(feeFor([{ id: "l1", kind: "call", lots: 10, price: "1200" }], 80_000, "0.1", feeProfileFor("deribit", [DELTA], null)).total).toBe(0);
    for (const venue of ["delta_india", "deribit", "coinswitch"]) expect(feeProfileFor(venue, undefined, "brk_delta"), venue).toBeNull();
    // Delta Exchange India carries its own settings too: they answer only if every profile, the global one included, is gone
    expect(feeProfileFor("delta_india", [], null)).toEqual({ name: "Delta India", feePct: "0.05", gstPct: "18", feeCapPct: "10", source: "venue" });
  });

  it("the Builder's fee box on CoinSwitch names CoinSwitch's fee and says it is not confirmed, with only a Delta profile in the account", async () => {
    process.env[FLAG] = "coinswitch";
    useUiStore.setState({ venue: "coinswitch" });
    useUiStore.getState().addLeg({ asset: "BTC", kind: "call", side: "buy", strike: "45000", expiry: EXPIRY, lots: 100, price: "590.3", iv: 0.6 });
    renderWithProviders(<BuilderPanel />);
    const ticket = () => screen.getByTestId("builder-ticket");
    await waitFor(() => expect(ticket().textContent).toContain("CoinSwitch 0.01% + GST · not confirmed"));
    expect(ticket().textContent).not.toContain("Delta");
    expect(within(ticket()).getByText(/taker · 1 leg · CoinSwitch/).getAttribute("title")).toBe(NOTE);
  });

  it("the mark stays when the figures sit in a CoinSwitch profile: it is the exchange's rule that is not confirmed, not where the figures are kept", async () => {
    process.env[FLAG] = "coinswitch";
    acc().brokers.push(COINSWITCH);
    useUiStore.setState({ venue: "coinswitch" });
    useUiStore.getState().addLeg({ asset: "BTC", kind: "call", side: "buy", strike: "45000", expiry: EXPIRY, lots: 100, price: "590.3", iv: 0.6 });
    renderWithProviders(<BuilderPanel />);
    await waitFor(() => expect(screen.getByTestId("builder-ticket").textContent).toContain("taker · 1 leg · My CoinSwitch 0.02% + GST · not confirmed"));
  });

  it("the Builder's fee box on Delta Exchange India reads as it did", async () => {
    useUiStore.getState().addLeg({ asset: "BTC", kind: "call", side: "buy", strike: "80000", expiry: EXPIRY, lots: 10, price: "1200", iv: 0.5 });
    renderWithProviders(<BuilderPanel />);
    const line = () => within(screen.getByTestId("builder-ticket")).getByText(/taker · 1 leg|no exchange configured/);
    await waitFor(() => expect(line().textContent).toBe("taker · 1 leg · Delta India 0.05% + GST"));
    expect(line().getAttributeNames()).toEqual(["class"]); // the line carries what it carried before, nothing more
  });

  it("the Builder's fee box on Deribit shows its own profile's fee, and with none shows no fee and says the total is the premium only: never Delta's", async () => {
    const serveSpot = () =>
      act(() => {
        FakeSocket.last().open();
        FakeSocket.last().receive({ t: "spot", s: "BTC", v: "deribit", p: "80000" });
      });
    const ticket = () => screen.getByTestId("builder-ticket");
    useUiStore.setState({ venue: "deribit" });
    useUiStore.getState().addLeg({ asset: "BTC", kind: "call", side: "buy", strike: "80000", expiry: EXPIRY, lots: 10, price: "1200", iv: 0.5 });
    // with a Deribit profile beside Delta's: the spot arrives and the fee is the Deribit profile's (10 lots of 0.1 BTC at 80,000, 0.03 %, no GST = $24)
    acc().brokers.push(DERIBIT);
    const own = renderWithProviders(<BuilderPanel />);
    serveSpot();
    await waitFor(() => expect(screen.getByTestId("ticket-fees").textContent).toBe("$24.00"));
    expect(ticket().textContent).toContain("taker · 1 leg · Deribit paper 0.03%");
    own.unmount();
    // with only Delta's profile in the account: the list has loaded, the spot is known, and nothing of Delta's is shown
    acc().brokers.pop();
    FakeSocket.reset();
    const queryClient = makeQueryClient();
    renderWithProviders(<BuilderPanel />, { queryClient });
    serveSpot();
    await waitFor(() => expect(queryClient.getQueryData<Broker[]>(queryKeys.brokers)).toEqual([DELTA]));
    await waitFor(() => expect(screen.getByTestId("ticket-total").textContent).not.toBe("—")); // the fee sum exists (the spot is known): it is zero, and is not shown as a fee
    expect(screen.getByTestId("ticket-fees").textContent).toBe("—");
    expect(ticket().textContent).toContain("no exchange configured");
    expect(ticket().textContent).toContain("premium only · no fee figures");
    expect(ticket().textContent).not.toContain("Delta");
    expect(ticket().textContent).not.toContain("0.05%");
  });

  it("the workbench's fee on a Delta Exchange India trade whose profile is gone comes from a Delta profile, not from the first profile in the list", async () => {
    const rows = buildChain("BTC", EXPIRY);
    const row = rows[rows.findIndex((r) => Number(r.strike) >= 79521)]!;
    const at = "2026-09-08T10:00:00Z";
    const held: StrategyLeg = { id: "leg_wb", kind: "call", side: "buy", strike: row.strike, expiry: EXPIRY, symbol: `C-BTC-${row.strike}-250926`, lots: 10, price: row.call!.mark, entryPrice: row.call!.mark, exitPrice: null, iv: 0.5, status: "open", isAdjustment: false, position: 0, openedAt: at, closedAt: null, closeReason: null, orderId: null };
    acc().strategies.push({ id: "strat_wb", name: "Long call", asset: "BTC", venue: "delta_india", status: "paper", tradingMode: "paper", templateName: "Custom", brokerId: "brk_gone", legs: [held], realizedPnl: "0", pnlHistory: [], notes: "", tags: [], orders: [], adjustments: [], orderBatchId: null, startedAt: at, closedAt: null, createdAt: at, updatedAt: at });
    // another exchange's profile sits FIRST in the list, with a fee ten times Delta's
    const dear: Broker = { ...COINSWITCH, id: "brk_dear", name: "Dear", feePct: "0.5" };
    acc().brokers.unshift(dear);
    const serve = () =>
      act(() => {
        const ws = FakeSocket.last();
        ws.open();
        ws.receive({ t: "spot", s: "BTC", p: "79521", c24: 0.4 });
        ws.receive({ t: "snap", topic: chainTopic("delta_india", "BTC", EXPIRY), seq: 0, rows });
      });
    renderWithProviders(<Workspace />);
    serve();
    const u = userEvent.setup();
    await u.click(within(await screen.findByTestId("paper-card")).getByTestId("card-adjust"));
    const wb = await screen.findByTestId("adjust-workbench");
    serve();
    await waitFor(() => expect(within(wb).getAllByTestId("wb-chain-row").length).toBeGreaterThan(0), { timeout: 5000 });
    await u.click(within(within(wb).getAllByTestId("wb-leg")[0]!).getByTestId("lots-after-down"));
    // one lot (0.001 BTC) sold at the mark: Delta's 0.05 % of the notional plus GST, not the first profile's 0.5 %
    const traded = [{ id: "leg_wb", kind: "call", lots: 1, price: row.call!.mark }];
    const delta = fmtMoney(feeFor(traded, 79521, "0.001", DELTA).total);
    const other = fmtMoney(feeFor(traded, 79521, "0.001", dear).total);
    expect(delta).not.toBe(other);
    await waitFor(() => expect(within(wb).getByTestId("adjust-tile-cash").textContent).toContain(`fees est. ${delta}`));
  });
});

describe("HC-TR-345 a trade on an exchange with no profile is told so and given a way forward (ADR-172)", () => {
  const legs = [{ id: "l1", kind: "call" as const, side: "buy" as const, strike: "45000", expiry: EXPIRY, symbol: "BTC-25SEP26-45000-C-USDT", lots: 100, price: "590.3" }];
  const common = { open: true, title: "Buy Call", asset: "BTC" as const, legs, spot: 45_220, lotSize: "0.01", money: USD, accounts: [], connected: true, priceModeLabel: "Live (CoinSwitch)", onContinue: () => undefined };
  const offer = { name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", source: "venue" as const };

  it("names the exchange, offers its own fee settings in one click and a way to set other figures", async () => {
    const onAdd = vi.fn();
    const onOpenChange = vi.fn();
    renderWithProviders(<TradeModeDialog {...common} onOpenChange={onOpenChange} brokers={[]} venue="coinswitch" noProfile={{ offer, busy: false, error: null, setup: true, onAdd }} />);
    const block = screen.getByTestId("trade-no-exchange");
    expect(block.textContent).toContain("No exchange is set up for CoinSwitch yet");
    expect(screen.getByTestId("trade-add-exchange").textContent).toBe("Add CoinSwitch · fee 0.01% · GST 18% · cap 100%");
    expect(screen.getByTestId("trade-open-exchanges").textContent).toBe("Set your own fees");
    expect(screen.queryByTestId("trade-add-exchange-error")).toBeNull();
    const u = userEvent.setup();
    await u.click(screen.getByTestId("trade-add-exchange"));
    expect(onAdd).toHaveBeenCalledTimes(1);
    await u.click(screen.getByTestId("trade-open-exchanges"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(useUiStore.getState().dialog).toBe("exchanges");
  });

  it("an exchange with no fee settings of its own gets Exchange Setup only; a refusal is shown; the setup link goes when it would create elsewhere", () => {
    const first = renderWithProviders(<TradeModeDialog {...common} onOpenChange={() => undefined} brokers={[]} venue="deribit" noProfile={{ offer: null, busy: false, error: null, setup: true, onAdd: () => undefined }} />);
    expect(screen.getByTestId("trade-no-exchange").textContent).toContain("No exchange is set up for Deribit yet");
    expect(screen.queryByTestId("trade-add-exchange")).toBeNull();
    expect(screen.getByTestId("trade-open-exchanges").textContent).toBe("Open Exchange Setup");
    expect(screen.queryByTestId("trade-no-exchange-hint")).toBeNull();
    first.unmount();
    renderWithProviders(<TradeModeDialog {...common} onOpenChange={() => undefined} brokers={[]} venue="coinswitch" noProfile={{ offer, busy: false, error: "CoinSwitch is not available on HapieCoin yet", setup: false, onAdd: () => undefined }} />);
    expect(screen.getByTestId("trade-add-exchange-error").textContent).toBe("CoinSwitch is not available on HapieCoin yet");
    expect(screen.queryByTestId("trade-open-exchanges")).toBeNull();
    expect(screen.queryByTestId("trade-no-exchange-hint")).toBeNull(); // the one click is there, so nothing more needs saying
  });

  it("with neither button to offer the block says where the form is, so it is never a dead end", () => {
    // a Deribit trade (no fee settings of its own) opened while the workspace is on another exchange (Exchange Setup would create there)
    renderWithProviders(<TradeModeDialog {...common} onOpenChange={() => undefined} brokers={[]} venue="deribit" noProfile={{ offer: null, busy: false, error: null, setup: false, onAdd: () => undefined }} />);
    expect(screen.queryByTestId("trade-add-exchange")).toBeNull();
    expect(screen.queryByTestId("trade-open-exchanges")).toBeNull();
    expect(screen.getByTestId("trade-no-exchange-hint").textContent).toBe("Switch the exchange in the header to Deribit, then add one in Exchange Setup.");
  });

  it("nothing of it shows when the exchange has a profile, or when the caller says nothing", () => {
    for (const noProfile of [null, undefined]) {
      const shown = renderWithProviders(<TradeModeDialog {...common} onOpenChange={() => undefined} brokers={[DELTA]} venue="delta_india" {...(noProfile === null ? { noProfile } : {})} />);
      expect(screen.queryByTestId("trade-no-exchange")).toBeNull();
      shown.unmount();
    }
  });

  it("the Live card on a data-only exchange says Live is not available there, and shows neither a connection nor the Delta warning", async () => {
    const note = "CoinSwitch is data-only on HapieCoin: chains, analysis and paper trading. API keys and live orders are not available.";
    const first = renderWithProviders(<TradeModeDialog {...common} onOpenChange={() => undefined} brokers={[COINSWITCH]} venue="coinswitch" dataOnly={note} />);
    expect(screen.getByTestId("mode-live-unavailable").textContent).toBe("not available on CoinSwitch");
    expect(screen.getByTestId("mode-live").textContent).not.toContain("exchange connected");
    expect(screen.getByTestId("mode-live").textContent).not.toContain("est.");
    expect(screen.getByTestId("mode-paper").textContent).toContain("fees simulated · $");
    const u = userEvent.setup();
    await u.click(screen.getByTestId("mode-live"));
    expect(screen.getByTestId("trade-data-only").textContent).toContain(note);
    expect(screen.queryByTestId("trade-real-money")).toBeNull(); // "Orders will be placed on Delta Exchange" has no place here
    expect(screen.queryByTestId("trade-paper-note")).toBeNull();
    expect(screen.getByTestId("trade-continue").hasAttribute("disabled")).toBe(true);
    first.unmount();
    // a caller that names no venue still gets a plain sentence
    renderWithProviders(<TradeModeDialog {...common} onOpenChange={() => undefined} brokers={[DERIBIT]} dataOnly="Deribit is data-only" />);
    expect(screen.getByTestId("mode-live-unavailable").textContent).toBe("not available on this exchange");
  });

  it("the Live card on Delta Exchange India reads as it did, connected or not", async () => {
    const on = renderWithProviders(<TradeModeDialog {...common} onOpenChange={() => undefined} brokers={[DELTA]} venue="delta_india" />);
    expect(screen.queryByTestId("mode-live-unavailable")).toBeNull();
    expect(screen.getByTestId("mode-live").textContent).toMatch(/exchange connected .* · \$\d+\.\d\d est\.$/);
    await userEvent.setup().click(screen.getByTestId("mode-live"));
    expect(screen.getByTestId("trade-real-money").textContent).toContain("Orders will be placed on Delta Exchange with real funds");
    on.unmount();
    renderWithProviders(<TradeModeDialog {...common} connected={false} onOpenChange={() => undefined} brokers={[DELTA]} venue="delta_india" />);
    expect(screen.getByTestId("mode-live").textContent).toMatch(/exchange not connected · \$\d+\.\d\d est\.$/);
  });
});

describe("HC-TR-345 one click sets the exchange up from the trade dialog and the trade goes on to its preview", () => {
  const leg: StrategyLeg = { id: "leg_cs", kind: "call", side: "buy", strike: "45000", expiry: EXPIRY, symbol: "BTC-25SEP26-45000-C-USDT", lots: 100, price: "590.3", entryPrice: null, exitPrice: null, iv: 0.6, status: "open", isAdjustment: false, position: 0, openedAt: null, closedAt: null, closeReason: null, orderId: null };
  const at = "2026-09-08T10:00:00Z";
  const draft = (venue: Strategy["venue"]): Strategy => ({ id: `strat_${venue}`, name: "Buy Call", asset: "BTC", venue, status: "draft", tradingMode: null, templateName: "Custom", brokerId: null, legs: [leg], realizedPnl: "0", pnlHistory: [], notes: "", tags: [], orders: [], adjustments: [], orderBatchId: null, startedAt: null, closedAt: null, createdAt: at, updatedAt: at });
  /** Render the desk and open the trade dialog on a saved draft, once the strategy list has arrived (before that the flow has no legs and closes itself). */
  async function openTradeOn(id: string): Promise<HTMLElement> {
    renderWithProviders(<Workspace />);
    act(() => FakeSocket.last().open());
    await waitFor(() => {
      act(() => useUiStore.getState().openTrade({ strategyId: id, mode: "paper" }));
      expect(screen.getByTestId("trade-mode")).toBeTruthy();
    });
    return screen.getByTestId("trade-mode");
  }

  it("a CoinSwitch trade with only a Delta profile: the dialog offers CoinSwitch's own figures, creates the profile on CoinSwitch and selects it", async () => {
    process.env[FLAG] = "coinswitch";
    useUiStore.setState({ venue: "coinswitch" });
    acc().strategies.push(draft("coinswitch"));
    const mode = await openTradeOn("strat_coinswitch");
    const block = await within(mode).findByTestId("trade-no-exchange");
    expect(block.textContent).toContain("No exchange is set up for CoinSwitch yet");
    expect(within(mode).getByTestId("trade-open-exchanges")).toBeTruthy(); // the workspace is on CoinSwitch too: Exchange Setup would create there
    expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe(""); // Delta's profile is not offered for a CoinSwitch trade
    const u = userEvent.setup();
    // the owner's path on 21 Dec: Continue first, which asks for an exchange
    await u.click(within(mode).getByTestId("trade-continue"));
    expect(mode.textContent).toContain("Please select an exchange");
    await u.click(within(mode).getByTestId("trade-add-exchange"));
    await waitFor(() => expect(acc().brokers).toHaveLength(2));
    // the body is exactly what the API's strict create schema takes: these five fields and no other
    const sent = mock.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/brokers"));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.body!)).toEqual({ name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", venue: "coinswitch" });
    const made = acc().brokers[1]!;
    expect(made).toMatchObject({ name: "CoinSwitch", venue: "coinswitch", scope: "USER" });
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe(made.id));
    expect(within(mode).queryByTestId("trade-no-exchange")).toBeNull();
    expect(mode.textContent).not.toContain("Please select an exchange"); // the warning goes with the empty select
    expect(within(mode).getByTestId("fee-summary").textContent).toContain("CoinSwitch · fee 0.01% of notional · cap 100% of premium · GST 18%");
    await u.click(within(mode).getByTestId("trade-continue"));
    expect(await screen.findByTestId("trade-preview")).toBeTruthy();
  });

  it("a refused create is shown in the block, makes no profile, and does not follow into the next trade", async () => {
    process.env[FLAG] = "coinswitch";
    acc().strategies.push(draft("coinswitch"));
    const mode = await openTradeOn("strat_coinswitch");
    // the API's answer where its own list of venues does not name CoinSwitch (the mock API has no such list)
    const served = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method === "POST" && url.endsWith("/v1/brokers")) return new Response(JSON.stringify({ code: "BAD_REQUEST", message: "CoinSwitch is not available on HapieCoin yet" }), { status: 400, headers: { "content-type": "application/json" } });
      return served(input, init);
    });
    const u = userEvent.setup();
    await u.click(await within(mode).findByTestId("trade-add-exchange"));
    expect((await within(mode).findByTestId("trade-add-exchange-error")).textContent).toBe("CoinSwitch is not available on HapieCoin yet");
    expect(acc().brokers).toHaveLength(1);
    expect(within(mode).getByTestId("trade-add-exchange")).toBeTruthy(); // still there to try again
    globalThis.fetch = served;
    // close the flow and open it again: the block is back without the old refusal
    act(() => useUiStore.getState().closeTrade());
    act(() => useUiStore.getState().openTrade({ strategyId: "strat_coinswitch", mode: "paper" }));
    const again = await screen.findByTestId("trade-mode");
    await within(again).findByTestId("trade-add-exchange");
    expect(within(again).queryByTestId("trade-add-exchange-error")).toBeNull();
  });

  it("the same trade opened while the workspace is on another exchange offers the one click but not Exchange Setup, which would create on the workspace's exchange", async () => {
    process.env[FLAG] = "coinswitch";
    acc().strategies.push(draft("coinswitch"));
    const mode = await openTradeOn("strat_coinswitch");
    await within(mode).findByTestId("trade-add-exchange");
    expect(within(mode).queryByTestId("trade-open-exchanges")).toBeNull();
  });

  it("a Delta Exchange India trade never sees the block: its profile is there and is selected as before", async () => {
    acc().strategies.push(draft("delta_india"));
    const mode = await openTradeOn("strat_delta_india");
    await waitFor(() => expect(within(mode).getByTestId<HTMLSelectElement>("trade-broker").value).toBe("brk_delta"));
    expect(within(mode).queryByTestId("trade-no-exchange")).toBeNull();
    expect(acc().brokers).toHaveLength(1);
  });
});

describe("HC-SH-153 the currency tag beside a rupee amount says the amount comes from USDT", () => {
  const AT = "2027-01-02T10:00:00.000Z";
  const closed = (venue: Strategy["venue"], symbol: string): Strategy => {
    const l: StrategyLeg = { id: "leg_1", kind: "call", side: "sell", strike: "46000", expiry: "2027-01-08", symbol, lots: 10, price: "2550", entryPrice: "2550", exitPrice: "1000", iv: null, status: "squared_off", isAdjustment: false, position: 0, openedAt: AT, closedAt: AT, closeReason: "squared_off", orderId: null };
    return { id: `strat_${venue}`, name: "Sold call", asset: "BTC", venue, status: "archived", tradingMode: "paper", templateName: "Custom", brokerId: "brk_1", legs: [l], realizedPnl: "155", pnlHistory: [], notes: "", tags: [], orders: [], adjustments: [], orderBatchId: null, startedAt: AT, closedAt: AT, createdAt: AT, updatedAt: AT };
  };
  const book = (money: MoneyFormat): PaperBook => ({ priceOf: () => null, pnlOf: () => ({ unrealized: 0, realized: 0, total: 0, openLegs: 0, byLeg: new Map() }), spotOf: () => 46_000, lotSizeOf: () => "0.01", money, brokerName: () => "", accountLabel: () => null, version: 0 });

  it("reads \"from USDT\" beside rupees and \"USDT\" beside dollars or a raw price; a dollar exchange has no tag in either", () => {
    const rupees = renderWithProviders(<QuoteCurrencyTag venue="coinswitch" shown="INR" />);
    expect(screen.getByTestId("quote-ccy").textContent).toBe("from USDT");
    expect(screen.getByTestId("quote-ccy").dataset["ccy"]).toBe("USDT");
    expect(screen.getByTestId("quote-ccy").getAttribute("title")).toBe("This amount is in rupees, converted from USDT: prices and P&L on CoinSwitch are in USDT, taken as 1 USDT = 1 USD and then at the dollar rate.");
    rupees.unmount();
    for (const shown of ["USD", undefined] as const) {
      const dollars = renderWithProviders(<QuoteCurrencyTag venue="coinswitch" {...(shown ? { shown } : {})} />);
      expect(screen.getByTestId("quote-ccy").textContent, String(shown)).toBe("USDT");
      expect(screen.getByTestId("quote-ccy").getAttribute("title")).toBe("Prices and P&L on CoinSwitch are in USDT. They are shown here at 1 USDT = 1 USD, and in rupees at the dollar rate.");
      dollars.unmount();
    }
    for (const venue of ["delta_india", "deribit"]) {
      const none = renderWithProviders(<QuoteCurrencyTag venue={venue} shown="INR" />);
      expect(screen.queryByTestId("quote-ccy"), venue).toBeNull();
      none.unmount();
    }
  });

  it("a CoinSwitch card and the trade dialog follow the display currency; a Delta Exchange India card in rupees has no tag", () => {
    const card = renderWithProviders(<CardFigures s={closed("coinswitch", "BTC-8JAN27-46000-C-USDT")} book={book(INR)} pnl={155} fees={1.09} />);
    expect(screen.getByTestId("quote-ccy").textContent).toBe("from USDT");
    card.unmount();
    const dollars = renderWithProviders(<CardFigures s={closed("coinswitch", "BTC-8JAN27-46000-C-USDT")} book={book(USD)} pnl={155} fees={1.09} />);
    expect(screen.getByTestId("quote-ccy").textContent).toBe("USDT");
    dollars.unmount();
    const delta = renderWithProviders(<CardFigures s={closed("delta_india", "C-BTC-46000-080127")} book={book(INR)} pnl={15.5} fees={0.11} />);
    expect(screen.queryByTestId("quote-ccy")).toBeNull();
    delta.unmount();
    const legs = [{ id: "l1", kind: "call" as const, side: "buy" as const, strike: "45000", expiry: EXPIRY, symbol: "BTC-25SEP26-45000-C-USDT", lots: 100, price: "590.3" }];
    renderWithProviders(<TradeModeDialog open onOpenChange={() => undefined} title="Buy Call" asset="BTC" legs={legs} spot={45_220} lotSize="0.01" money={INR} brokers={[COINSWITCH]} accounts={[]} connected={false} venue="coinswitch" priceModeLabel="Live (CoinSwitch)" onContinue={() => undefined} />);
    expect(within(screen.getByTestId("fee-summary")).getByTestId("quote-ccy").textContent).toBe("from USDT");
  });
});
