// HC-SH-156 (ADR-179): API Settings for an exchange whose account HapieCoin only READS (CoinSwitch). The dialog speaks
// of that exchange and of reading, the key goes into the read-only keys and never among the trading keys, and where
// the server says this user may not connect one the form gives way to a sentence. With a Delta exchange picked, and
// for every user who has no CoinSwitch profile, the dialog is the one it was (dialogs.test.tsx, unedited, holds that).
import type { Broker } from "@hapiecoin/schema";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeSocket, installMockFetch, renderWithProviders, type MockFetch } from "../../../test/helpers";
import { useCredential } from "@/lib/api/queries";
import { useUiStore } from "@/lib/store";
import { dataOnlyNote, readOnlyAccount } from "@/lib/venue";
import { ApiSettingsDialog } from "./ApiSettingsDialog";

const EMAIL = "owner@example.com";
const CS: Broker = { id: "brk_cs", venue: "coinswitch", name: "CoinSwitch", feePct: "0.01", gstPct: "18", feeCapPct: "100", scope: "USER" };
// RFC 8032 test vector 1: a published key pair, not anybody's key
const SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const noop = () => undefined;
let mock: MockFetch;
const account = () => mock.state.accounts.get(EMAIL)!;
const posts = () => mock.calls.filter((c) => c.url.endsWith("/v1/credentials") && c.method === "POST");

/** What every trading screen reads to know whether an exchange is connected. */
function TradingKeys() {
  const { data } = useCredential();
  return <span data-testid="trading-keys">{data ? data.items.length : "…"}</span>;
}

function setup(opts: { role: "user" | "admin"; named: boolean; venue: "delta_india" | "coinswitch"; first?: boolean }) {
  mock.loginAs(EMAIL, { role: opts.role });
  account().brokers = opts.first ? [CS, ...account().brokers] : [...account().brokers, CS];
  mock.state.accountReadVenues = opts.named ? ["coinswitch"] : [];
  useUiStore.setState({ venue: opts.venue });
  return userEvent.setup();
}

beforeEach(() => {
  mock = installMockFetch();
  FakeSocket.reset();
  useUiStore.setState({ venue: "delta_india", dialog: null });
});
afterEach(() => {
  mock.restore();
  useUiStore.setState({ venue: "delta_india" });
});

describe("HC-SH-156 API Settings for an exchange whose account is only read (ADR-179)", () => {
  it("HC-SH-156 the venue helper: only CoinSwitch is read without trading, and its refusal sentence no longer says keys are unavailable", () => {
    expect(readOnlyAccount("coinswitch")).toBe(true);
    expect(readOnlyAccount("delta_india")).toBe(false);
    expect(readOnlyAccount("deribit")).toBe(false);
    // nobody is told about a key they cannot connect: the sentence speaks of one only where the server says this user may
    expect(dataOnlyNote("coinswitch", true)).toBe("CoinSwitch on HapieCoin is for chains, analysis and paper trading. Live orders are not available; a connected key only reads the account.");
    expect(dataOnlyNote("coinswitch")).toBe("CoinSwitch is data-only on HapieCoin: chains, analysis and paper trading. API keys and live orders are not available.");
    expect(dataOnlyNote("coinswitch", false)).toBe(dataOnlyNote("coinswitch"));
    // an exchange that takes no key at all says what it said, whatever is passed
    expect(dataOnlyNote("deribit")).toBe("Deribit is data-only on HapieCoin: chains, analysis and paper trading. API keys and live orders are not available.");
    expect(dataOnlyNote("deribit", true)).toBe(dataOnlyNote("deribit"));
  });

  it("HC-SH-156 an admin on CoinSwitch connects a key to read the account: CoinSwitch wording, one read-only key, and no trading key anywhere", async () => {
    const u = setup({ role: "admin", named: true, venue: "coinswitch" });
    renderWithProviders(
      <>
        <ApiSettingsDialog open onOpenChange={noop} />
        <TradingKeys />
      </>,
    );
    // opened from CoinSwitch, the dialog is about CoinSwitch
    await waitFor(() => expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("read-only"));
    expect(screen.getByRole("heading", { name: "CoinSwitch API Settings" })).toBeTruthy();
    expect(screen.getByText("Connect a CoinSwitch key so HapieCoin can read that account's balance and open positions. HapieCoin places no orders on CoinSwitch.")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("disconnected"));
    expect(screen.getByText("No CoinSwitch key connected")).toBeTruthy();
    expect(screen.queryByTestId("api-status")).toBeNull(); // Delta's status block is not shown for CoinSwitch
    expect(within(screen.getByTestId("api-dialog")).queryByText(/Delta Exchange/)).toBeNull(); // nothing here speaks of Delta
    expect(screen.getByTestId("api-readonly-note").textContent).toContain("to read the balance and the open positions, and for nothing else");
    expect(screen.getByTestId("api-readonly-note").textContent).toContain("The key itself can trade at CoinSwitch");
    expect(screen.getByTestId<HTMLInputElement>("api-secret").placeholder).toBe("Enter your CoinSwitch API secret (64 characters, 0-9 and a-f)");
    await waitFor(() => expect(screen.getByTestId("whitelist-ip").textContent).toBe("172.236.179.136"));
    expect(screen.getByText("Add this IP to the key's IP list at CoinSwitch: CoinSwitch may refuse a key used from another address.")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("api-label").value).toBe("Main"));

    // a secret of the wrong form: the server's own sentence, and nothing is connected
    await u.type(screen.getByTestId("api-key"), "cs-key-0000abcd");
    await u.type(screen.getByTestId("api-secret"), "not-a-secret");
    await u.click(screen.getByTestId("connect-save"));
    expect(await screen.findByText("A CoinSwitch API secret is 64 hexadecimal characters · copy it again from CoinSwitch")).toBeTruthy();
    expect(account().readOnlyKeys).toEqual([]);

    await u.clear(screen.getByTestId("api-secret"));
    await u.type(screen.getByTestId("api-secret"), SECRET);
    await u.click(screen.getByTestId("connect-save"));
    await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("connected"));
    expect(await screen.findByText("CoinSwitch key connected")).toBeTruthy();
    expect(screen.getByText("Connected · read only")).toBeTruthy();
    expect(screen.getByTestId("api-readonly-what").textContent).toBe("Balance and positions are read. No order can be placed on CoinSwitch from HapieCoin.");
    expect(screen.getAllByTestId("api-readonly-account").map((r) => r.dataset["label"])).toEqual(["Main"]);
    expect(screen.getByText("API Key: ****abcd")).toBeTruthy();
    expect(screen.getByTestId<HTMLInputElement>("api-secret").value).toBe(""); // the secret does not stay on screen
    // where it went: the read-only keys, with its exchange; the trading keys hold nothing, on the server and in the browser's own copy
    expect(account().readOnlyKeys.map((k) => [k.label, k.venue, k.apiKeyMasked])).toEqual([["Main", "coinswitch", "****abcd"]]);
    expect(account().credentials).toEqual([]);
    expect(screen.getByTestId("trading-keys").textContent).toBe("0");
    expect(posts().at(-1)?.body).toContain('"brokerId":"brk_cs"');
    expect(posts().at(-1)?.body).not.toContain("venue"); // the venue is the profile's; the request names none

    // the same name again replaces that key, and says so first
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>("api-label").value).toBe("Sub 1"));
    await u.clear(screen.getByTestId("api-label"));
    await u.type(screen.getByTestId("api-label"), "Main");
    expect(screen.getByTestId("api-replacing").textContent).toContain("replaces the key stored for Main");
    await u.type(screen.getByTestId("api-key"), "cs-key-0000ef01");
    await u.type(screen.getByTestId("api-secret"), SECRET);
    await u.click(screen.getByTestId("connect-save"));
    await waitFor(() => expect(account().readOnlyKeys.map((k) => k.apiKeyMasked)).toEqual(["****ef01"]));
    expect(screen.getAllByTestId("api-readonly-account")).toHaveLength(1);

    // removed again: HapieCoin stops reading the account
    await u.click(screen.getByTestId("disconnect-readonly"));
    await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("disconnected"));
    expect(await screen.findByText("CoinSwitch key removed")).toBeTruthy();
    expect(account().readOnlyKeys).toEqual([]);
    expect(screen.getByTestId("trading-keys").textContent).toBe("0");
  });

  it("HC-SH-156 a CoinSwitch key is no Delta connection: with one connected, the Delta dialog still says Not Connected", async () => {
    setup({ role: "admin", named: true, venue: "delta_india" });
    account().readOnlyKeys = [{ id: "crd_cs", brokerId: "brk_cs", venue: "coinswitch", label: "Main", apiKeyMasked: "****abcd", connectedAt: "2026-12-30T10:00:00.000Z", whitelistedIp: "172.236.179.136" }];
    renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
    // opened from Delta Exchange India the dialog is Delta's, as it always was, although this user may connect a CoinSwitch key
    await waitFor(() => expect(screen.getByTestId("api-status").dataset["state"]).toBe("disconnected"));
    expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("trading");
    expect(screen.getByRole("heading", { name: "Delta Exchange API Settings" })).toBeTruthy();
    expect(screen.getByText("Enter your Delta Exchange API credentials to enable live trading.")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("fee-line").textContent).toBe("Fee: 0.05% · GST: 18% · Cap: 10%"));
    expect(screen.queryByTestId("api-readonly-status")).toBeNull();
    expect(screen.queryByTestId("api-readonly-account")).toBeNull();
    expect(within(screen.getByTestId("api-dialog")).queryByText(/CoinSwitch key|read only/i)).toBeNull(); // (within the dialog: a toast of an earlier test may still be on the page)
  });

  it("HC-SH-156 opened from CoinSwitch the dialog is CoinSwitch's, also when it was already open on Delta's profile before; and what was typed for one exchange is not left for the other", async () => {
    // the settings dialogs stay mounted between openings: this one was last used on Delta Exchange India
    const u = setup({ role: "admin", named: true, venue: "delta_india" });
    const shown = renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-status").dataset["state"]).toBe("disconnected"));
    expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("trading");
    await u.type(screen.getByTestId("api-key"), "delta-key-typed");
    await u.type(screen.getByTestId("api-secret"), "delta-secret-typed");
    shown.rerender(<ApiSettingsDialog open={false} onOpenChange={noop} />);
    // the header is switched to CoinSwitch and API Settings is opened again
    act(() => {
      useUiStore.setState({ venue: "coinswitch" });
    });
    shown.rerender(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("read-only"));
    expect(screen.getByRole("heading", { name: "CoinSwitch API Settings" })).toBeTruthy();
    // the Delta key and secret typed earlier are gone: nothing typed for Delta can be sent to CoinSwitch
    expect(screen.getByTestId<HTMLInputElement>("api-key").value).toBe("");
    expect(screen.getByTestId<HTMLInputElement>("api-secret").value).toBe("");
    expect(posts()).toEqual([]);
  });

  it("HC-SH-156 opened from Delta Exchange India by a user who may connect a CoinSwitch key, the dialog stays Delta's on every opening", async () => {
    setup({ role: "admin", named: true, venue: "delta_india" });
    const shown = renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-status").dataset["state"]).toBe("disconnected"));
    shown.rerender(<ApiSettingsDialog open={false} onOpenChange={noop} />);
    shown.rerender(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-status").dataset["state"]).toBe("disconnected"));
    expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("trading");
    expect(screen.queryByTestId("api-readonly-status")).toBeNull();
  });

  it("HC-SH-156 a list of keys that could not be read is said to be that, with a way to try again: never no key, and no form to connect one meanwhile", async () => {
    const u = setup({ role: "admin", named: true, venue: "coinswitch", first: true });
    account().readOnlyKeys = [{ id: "crd_cs", brokerId: "brk_cs", venue: "coinswitch", label: "Main", apiKeyMasked: "****abcd", connectedAt: "2026-12-30T10:00:00.000Z", whitelistedIp: "172.236.179.136" }];
    const original = globalThis.fetch;
    let down = true;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (down && url.endsWith("/v1/credentials/read-only")) return Promise.resolve(new Response(JSON.stringify({ code: "INTERNAL", message: "Something went wrong on our side" }), { status: 500, headers: { "content-type": "application/json" } }));
      return original(input, init);
    };
    try {
      renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
      await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("error"));
      expect(screen.getByText("Could not read your CoinSwitch keys")).toBeTruthy();
      expect(screen.getByTestId("api-readonly-error").textContent).toBe("Something went wrong on our side");
      expect(screen.queryByText("No CoinSwitch key connected")).toBeNull();
      expect(screen.queryByTestId("api-readonly-closed")).toBeNull();
      expect(screen.queryByTestId("api-key")).toBeNull();
      expect(screen.getByTestId<HTMLButtonElement>("connect-save").disabled).toBe(true);
      down = false;
      await u.click(screen.getByTestId("api-readonly-retry"));
      await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("connected"));
      expect(screen.getAllByTestId("api-readonly-account")).toHaveLength(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("HC-SH-156 a key that is stored where the account is no longer read says so, and can still be removed", async () => {
    // an admin's key from when the server read CoinSwitch accounts; the server no longer names the venue
    const u = setup({ role: "admin", named: false, venue: "coinswitch", first: true });
    account().readOnlyKeys = [{ id: "crd_cs", brokerId: "brk_cs", venue: "coinswitch", label: "Main", apiKeyMasked: "****abcd", connectedAt: "2026-12-30T10:00:00.000Z", whitelistedIp: "172.236.179.136" }];
    renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("connected"));
    expect(screen.getByTestId("api-readonly-what").textContent).toBe("This account is not being read right now. No order can be placed on CoinSwitch from HapieCoin.");
    expect(screen.getByTestId("api-readonly-closed")).toBeTruthy();
    await u.click(screen.getByTestId("disconnect-readonly"));
    await waitFor(() => expect(account().readOnlyKeys).toEqual([]));
  });

  it("HC-SH-156 an account with the authenticator on confirms a read-only key with its code, to connect it and to remove it (ADR-086)", async () => {
    const u = setup({ role: "admin", named: true, venue: "coinswitch" });
    account().twoFactor = { enabled: true, pending: false, backupCodes: [] };
    renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("read-only"));
    const field = await screen.findByTestId("second-factor");
    const boxes = () => within(field).getAllByRole("textbox");
    await u.type(screen.getByTestId("api-key"), "cs-key-0000abcd");
    await u.type(screen.getByTestId("api-secret"), SECRET);
    await u.click(screen.getByTestId("connect-save"));
    expect(screen.getByTestId("second-factor-error").textContent).toContain("6-digit code");
    expect(posts()).toEqual([]);
    await u.type(boxes()[0]!, "654321");
    await u.click(screen.getByTestId("connect-save"));
    await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("connected"));
    expect(posts().at(-1)?.headers["x-second-factor"]).toBe("654321");
    // removing it asks for the code as well
    await u.click(screen.getByTestId("disconnect-readonly"));
    expect(screen.getByTestId("second-factor-error").textContent).toContain("6-digit code");
    expect(account().readOnlyKeys).toHaveLength(1);
    await u.type(boxes()[0]!, "654321");
    await u.click(screen.getByTestId("disconnect-readonly"));
    await waitFor(() => expect(account().readOnlyKeys).toEqual([]));
  });

  it("HC-SH-156 where this user may not connect a CoinSwitch key the form gives way to one sentence and nothing can be sent", async () => {
    // a customer whose first exchange profile is CoinSwitch's, on a server that reads CoinSwitch accounts for admins
    const u = setup({ role: "user", named: true, venue: "coinswitch", first: true });
    renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-dialog").dataset["mode"]).toBe("read-only"));
    await waitFor(() => expect(screen.getByTestId("api-readonly-status").dataset["state"]).toBe("disconnected"));
    expect(screen.getByText("Paper trading on CoinSwitch needs no key.")).toBeTruthy();
    expect(screen.getByTestId("api-readonly-closed").textContent).toBe("CoinSwitch keys cannot be connected on HapieCoin yet. Chains, analysis and paper trading on CoinSwitch work without one.");
    expect(screen.queryByTestId("api-key")).toBeNull();
    expect(screen.queryByTestId("api-secret")).toBeNull();
    expect(screen.queryByTestId("whitelist-ip")).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>("connect-save").disabled).toBe(true);
    await u.click(screen.getByTestId("connect-save"));
    expect(posts()).toEqual([]);
  });

  it("HC-SH-156 the same for an admin on a server that reads no CoinSwitch account, and for a server too old to know the route", async () => {
    setup({ role: "admin", named: false, venue: "coinswitch", first: true });
    const first = renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
    await waitFor(() => expect(screen.getByTestId("api-readonly-closed")).toBeTruthy());
    expect(screen.getByTestId<HTMLButtonElement>("connect-save").disabled).toBe(true);
    first.unmount();
    // an API from before ADR-179 answers 404 for the read-only list: read as "none, and none may be connected"
    mock.state.accountReadVenues = ["coinswitch"];
    const original = globalThis.fetch;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/credentials/read-only")) return Promise.resolve(new Response(JSON.stringify({ code: "NOT_FOUND", message: "Route not found" }), { status: 404, headers: { "content-type": "application/json" } }));
      return original(input, init);
    };
    try {
      renderWithProviders(<ApiSettingsDialog open onOpenChange={noop} />);
      await waitFor(() => expect(screen.getByTestId("api-readonly-closed")).toBeTruthy());
      expect(screen.queryByTestId("api-key")).toBeNull();
    } finally {
      globalThis.fetch = original;
    }
  });
});
