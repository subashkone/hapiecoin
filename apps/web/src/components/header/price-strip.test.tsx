import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeSocket, installMockFetch, makeGateway, renderWithProviders, type MockFetch } from "../../../test/helpers";
import { useUiStore } from "@/lib/store";
import { PriceStrip } from "./PriceStrip";

let mock: MockFetch;
beforeEach(() => {
  mock = installMockFetch();
  FakeSocket.reset();
  useUiStore.setState({ venue: "delta_india", asset: "BTC", feedPaused: false });
});
afterEach(() => mock.restore());

const price = (a: string) => screen.getByTestId(`strip-price-${a}`);
const change = (a: string) => screen.getByTestId(`strip-change-${a}`);

describe("HC-SH-146 the three-coin price bar", () => {
  it("HC-SH-146 shows a dash before the first price, then each coin's futures price and signed 24h change", async () => {
    renderWithProviders(<PriceStrip />);
    expect(screen.getByText("Futures · Delta Exchange India")).toBeTruthy();
    for (const a of ["BTC", "ETH", "XAUT"]) expect(price(a).textContent).toBe("—");
    const ws = FakeSocket.last();
    act(() => {
      ws.open();
    });
    const subscribed = ws.sentFrames().flatMap((f) => ((f as { op?: string; topics?: string[] }).op === "sub" ? (f as { topics: string[] }).topics : []));
    for (const a of ["BTC", "ETH", "XAUT"]) expect(subscribed).toContain(`spot:delta_india:${a}`);
    act(() => {
      ws.receive({ t: "spot", s: "BTC", p: "59742.7", c24: -1.2 });
      ws.receive({ t: "spot", s: "ETH", p: "1694.2", c24: 0.4 });
      ws.receive({ t: "spot", s: "XAUT", p: "4012.5" });
    });
    await waitFor(() => expect(price("BTC").textContent).toBe("59,742.7"));
    expect(change("BTC").textContent).toBe("-1.20%");
    expect(change("BTC").className).toContain("text-loss");
    await waitFor(() => expect(change("ETH").className).toContain("text-profit"));
    await waitFor(() => expect(price("XAUT").textContent).toBe("4,012.5"));
    expect(change("XAUT").className).toContain("text-muted-foreground"); // no 24h figure yet: never a colour
    expect(screen.getByTestId("strip-BTC").dataset["stale"]).toBe("false");
    // a tick flashes, as on the Desk
    act(() => {
      ws.receive({ t: "spot", s: "BTC", p: "59800", c24: -1.1 });
    });
    await waitFor(() => expect(price("BTC").className).toContain("flash-up"));
  });

  it("HC-SH-146 greys the figures when the feed is paused, and says the price may be old", async () => {
    renderWithProviders(<PriceStrip />);
    const ws = FakeSocket.last();
    act(() => {
      ws.open();
      ws.receive({ t: "spot", s: "ETH", p: "1694.2", c24: 0.4 });
    });
    await waitFor(() => expect(change("ETH").className).toContain("text-profit"));
    await userEvent.setup().click(screen.getByTestId("feed-status"));
    await waitFor(() => expect(screen.getByTestId("strip-ETH").dataset["stale"]).toBe("true"));
    expect(price("ETH").textContent).toBe("1,694.2"); // the last price stays, greyed
    expect(price("ETH").className).toContain("text-muted-foreground");
    expect(change("ETH").className).toContain("text-muted-foreground");
    expect(screen.getByTestId("strip-ETH").getAttribute("title")).toContain("may be an old price");
    expect(screen.getByTestId("strip-ETH").textContent).toContain("the feed is not live"); // also said in words, for a screen reader
  });

  it("HC-SH-146 is grey while the feed connects and when it is offline, and not grey once it is live", async () => {
    const gateway = makeGateway();
    renderWithProviders(<PriceStrip />, { gateway });
    expect(screen.getByTestId("strip-BTC").dataset["stale"]).toBe("true"); // connecting
    const ws = FakeSocket.last();
    act(() => {
      ws.open();
    });
    await waitFor(() => expect(screen.getByTestId("strip-BTC").dataset["stale"]).toBe("false"));
    expect(screen.getByTestId("strip-BTC").textContent).not.toContain("the feed is not live");
    act(() => {
      gateway.close();
    });
    await waitFor(() => expect(screen.getByTestId("strip-BTC").dataset["stale"]).toBe("true")); // offline
  });

  it("HC-SH-146 reads the exchange Autopilot trades on, not the Desk's venue switch", async () => {
    useUiStore.setState({ venue: "deribit" });
    renderWithProviders(<PriceStrip />);
    const ws = FakeSocket.last();
    act(() => {
      ws.open();
    });
    const subscribed = ws.sentFrames().flatMap((f) => ((f as { op?: string; topics?: string[] }).op === "sub" ? (f as { topics: string[] }).topics : []));
    expect(subscribed).toContain("spot:delta_india:BTC");
    expect(subscribed.some((t) => t.includes("deribit"))).toBe(false);
    act(() => {
      ws.receive({ t: "spot", s: "BTC", p: "59742.7" });
    });
    await waitFor(() => expect(price("BTC").textContent).toBe("59,742.7"));
    // another venue's frame, sent last: it must not replace this bar's price
    await act(async () => {
      ws.receive({ t: "spot", s: "BTC", v: "deribit", p: "77000" });
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(price("BTC").textContent).toBe("59,742.7");
    expect(screen.getByTestId("price-strip").dataset["venue"]).toBe("delta_india");
  });
});
