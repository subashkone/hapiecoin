"use client";
// HC-TR-362 (ADR-179): what a READ-ONLY exchange account holds, on the Live tab of an exchange HapieCoin places no
// orders on (CoinSwitch). It stands where the net-positions table stands for an exchange that trades, and differs
// from it on purpose: no tick boxes, no Exit, no row to click, because nothing here can send an order. Every figure
// is the exchange's own, shown exactly as it was reported (grouped for reading, never rounded) with the time it was
// read; a figure the exchange left out is a dash, never a zero, and a read that failed shows the server's sentence,
// never an empty table and never the figures of an earlier read. The account is read
// when the card appears and on Refresh, not on a timer: every read reaches a real account.
// HC-TR-364 (ADR-180): under the positions, the account's recent orders and fills, read only and only when asked for
// (they cost seven to nine reads), with any part that could not be read named; and the exchange's own answers as a
// file, the fields named like an id replaced on the server, for the owner to look at before passing it on.
import type { AccountActivity, AccountSnapshot, ReadOnlyAccount } from "@hapiecoin/schema";
import { Button, cn, toast } from "@hapiecoin/ui";
import { type VenueId, getVenueCore } from "@hapiecoin/venues/core";
import { useState } from "react";
import { fetchAccountExport, useAccountActivity, useAccountSnapshot, useReadOnlyAccounts } from "@/lib/api/queries";
import { fmtExpiry, fmtStrike } from "@/lib/format";
import { parseVenueSymbol } from "@/lib/strategy/positions";
import { quoteCcyOf } from "@/lib/venue";
import { QuoteCurrencyTag } from "./QuoteCurrencyTag";

type Position = AccountSnapshot["positions"][number];

/** "BTC 24 Sep 2027 46,000 Call" when the exchange's symbol is one this app can read; the symbol as it was sent otherwise. */
export function positionLabel(symbol: string, venue: string): string {
  const parsed = parseVenueSymbol(symbol, venue);
  if (parsed === null || parsed.kind === "future") return symbol;
  return `${parsed.asset} ${fmtExpiry(parsed.expiry, true)} ${fmtStrike(parsed.strike)} ${parsed.kind === "call" ? "Call" : "Put"}`;
}

/**
 * A decimal exactly as the exchange reported it: the whole part grouped in thousands for reading, every digit after
 * the point kept, nothing rounded. Anything that is not a plain decimal is shown as it came.
 */
export function asReported(value: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(value);
  if (!m) return value;
  return `${m[1] ?? ""}${(m[2] ?? "").replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${m[3] ?? ""}`;
}

/** A figure the exchange may have left out: as reported, or a dash; never a zero of our own. */
function figure(value: string | null): string {
  return value === null ? "—" : asReported(value);
}

/** -1 a loss, 1 a profit, 0 neither (zero, or no figure): the colour and the "+" follow the figure as reported. */
function signOf(value: string | null): -1 | 0 | 1 {
  if (value === null || !/[1-9]/.test(value)) return 0;
  return value.startsWith("-") ? -1 : 1;
}

/**
 * When a read was made, in the viewer's own zone, to the second; with its day in front when that day is not today,
 * because the card is not read again by itself and may have been left open.
 */
export function readAtLabel(iso: string, timeZone?: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const zone = timeZone ? { timeZone } : {};
  const day = (d: Date) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", ...zone }).format(d);
  const time = new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short", ...zone }).format(at);
  return day(at) === day(now) ? time : `${day(at)}, ${time}`;
}

function Balance({ balances }: { balances: AccountSnapshot["balances"] }) {
  const nothing = balances.equityUsd === null && balances.availableUsd === null && balances.coins.length === 0;
  if (nothing) {
    return (
      <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-balance" data-state="none">
        The exchange reported no balance for this account.
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 px-3 pb-2 text-xs" data-testid="account-balance" data-state="reported">
      <span title="The whole account's equity in US dollars, as the exchange values it">
        <span className="micro mr-1">Equity · USD value</span>
        <b className="num" data-testid="account-equity">{balances.equityUsd === null ? "—" : `$${asReported(balances.equityUsd)}`}</b>
      </span>
      <span title="What the exchange says is free for new positions, in US dollars">
        <span className="micro mr-1">Free · USD value</span>
        <b className="num" data-testid="account-free">{balances.availableUsd === null ? "—" : `$${asReported(balances.availableUsd)}`}</b>
      </span>
      {balances.coins.map((c) => (
        <span key={c.coin} title={`Wallet balance in ${c.coin}, as the exchange reports it`} data-testid="account-coin" data-coin={c.coin}>
          <span className="micro mr-1">{c.coin} wallet</span>
          <b className="num">{asReported(c.walletBalance)}</b>
        </span>
      ))}
    </div>
  );
}

function Positions({ positions, venue }: { positions: readonly Position[]; venue: VenueId }) {
  const ccy = quoteCcyOf(venue) ?? "USD";
  if (positions.length === 0) {
    return (
      <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-positions-empty">
        No open option positions on the exchange.
      </div>
    );
  }
  return (
    <div className="max-h-64 overflow-auto">
      <table className="w-full min-w-[560px] text-xs" data-testid="account-positions" data-count={positions.length}>
        <thead>
          <tr className="micro text-left">
            <th className="px-3 py-1">Option</th>
            <th className="py-1 pr-2">Side</th>
            <th className="py-1 pr-2 text-right" title="The size as the exchange reports it; taken to be in the coin">Size · as reported</th>
            <th className="py-1 pr-2 text-right">Entry · {ccy}</th>
            <th className="py-1 pr-2 text-right" title="The exchange's own mark for this position">Mark · {ccy}</th>
            <th className="py-1 pr-3 text-right" title="Unrealised P&L as the exchange reports it; not HapieCoin's figure">Unrealised P&amp;L · {ccy}</th>
          </tr>
        </thead>
        <tbody>
          {positions.map((p) => {
            const sign = signOf(p.unrealizedPnl);
            return (
              <tr key={`${p.symbol}:${p.side}`} className="border-t border-border" data-testid="account-position" data-symbol={p.symbol}>
                <td className="px-3 py-1" title={p.symbol}>{positionLabel(p.symbol, venue)}</td>
                <td className={cn("py-1 pr-2", p.side === "buy" ? "text-profit" : "text-loss")}>{p.side === "buy" ? "Bought" : "Sold"}</td>
                <td className="num py-1 pr-2 text-right">{asReported(p.size)}</td>
                <td className="num py-1 pr-2 text-right">{figure(p.entryPrice)}</td>
                <td className="num py-1 pr-2 text-right">{figure(p.mark)}</td>
                <td className={cn("num py-1 pr-3 text-right", sign > 0 ? "text-profit" : sign < 0 ? "text-loss" : "")}>{`${sign > 0 ? "+" : ""}${figure(p.unrealizedPnl)}`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A time the exchange gave, in the viewer's own zone; a dash for none. */
function when(iso: string | null): string {
  return iso === null ? "—" : readAtLabel(iso);
}

/** Bybit's word, on every order, for "not rejected": not shown as if it were a reason. */
const NO_REJECTION = "EC_NoError";

const TH = "py-1 pr-2 text-right";
const TD = "num py-1 pr-2 text-right";

function Orders({ orders, venue }: { orders: AccountActivity["orders"]; venue: VenueId }) {
  if (orders.length === 0) return <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-orders-empty">No open or recent orders listed by the exchange.</div>;
  return (
    <div className="max-h-64 overflow-auto">
      <table className="w-full min-w-[760px] text-xs" data-testid="account-orders" data-count={orders.length}>
        <thead>
          <tr className="micro text-left">
            <th className="px-3 py-1">Order</th>
            <th className="py-1 pr-2">Side</th>
            <th className="py-1 pr-2" title="The exchange's own word for where the order stands">Status</th>
            <th className={TH}>Size</th>
            <th className={TH}>Price</th>
            <th className={TH}>Filled</th>
            <th className={TH}>Avg price</th>
            <th className={TH} title="The trading fee the exchange has charged on this order so far">Fee</th>
            <th className={TH} title="A tax the exchange recorded on the order beside its fee, when it reports one">Tax</th>
            <th className="py-1 pr-3 text-right">Placed</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.orderId} className="border-t border-border" data-testid="account-order" data-status={o.status}>
              <td className="px-3 py-1" title={`${o.symbol}${o.type ? ` · ${o.type}` : ""}${o.reduceOnly ? " · reduce only" : ""}${o.rejectReason && o.rejectReason !== NO_REJECTION ? ` · ${o.rejectReason}` : ""}`}>{positionLabel(o.symbol, venue)}</td>
              <td className={cn("py-1 pr-2", o.side === "buy" ? "text-profit" : "text-loss")}>{o.side === "buy" ? "Buy" : "Sell"}</td>
              <td className="py-1 pr-2">{o.status}</td>
              <td className={TD}>{asReported(o.qty)}</td>
              <td className={TD}>{figure(o.price)}</td>
              <td className={TD}>{figure(o.filledQty)}</td>
              <td className={TD}>{figure(o.avgFillPrice)}</td>
              <td className={TD}>{figure(o.fee)}</td>
              <td className={TD}>{figure(o.taxFee)}</td>
              <td className="num py-1 pr-3 text-right">{when(o.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Fills({ fills, venue }: { fills: AccountActivity["fills"]; venue: VenueId }) {
  if (fills.length === 0) return <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-fills-empty">No recent fills listed by the exchange.</div>;
  return (
    <div className="max-h-64 overflow-auto">
      <table className="w-full min-w-[760px] text-xs" data-testid="account-fills" data-count={fills.length}>
        <thead>
          <tr className="micro text-left">
            <th className="px-3 py-1">Fill</th>
            <th className="py-1 pr-2">Side</th>
            <th className={TH}>Size</th>
            <th className={TH}>Price</th>
            <th className={TH} title="The trading fee of this fill, in the currency the exchange names">Fee</th>
            <th className={TH} title="The fee as a share of the fill, as the exchange reports it">Fee rate</th>
            <th className="py-1 pr-2" title="Further charges on this fill exactly as the exchange sent them (a tax, say); not interpreted">Further charges</th>
            <th className="py-1 pr-3 text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {fills.map((x) => (
            <tr key={x.fillId} className="border-t border-border" data-testid="account-fill">
              <td className="px-3 py-1" title={`${x.symbol}${x.type ? ` · ${x.type}` : ""}${x.maker === null ? "" : x.maker ? " · maker" : " · taker"}`}>{positionLabel(x.symbol, venue)}</td>
              <td className={cn("py-1 pr-2", x.side === "buy" ? "text-profit" : "text-loss")}>{x.side === "buy" ? "Bought" : "Sold"}</td>
              <td className={TD}>{asReported(x.qty)}</td>
              <td className={TD}>{asReported(x.price)}</td>
              <td className={TD}>{x.fee === null ? "—" : `${asReported(x.fee)}${x.feeCurrency ? ` ${x.feeCurrency}` : ""}`}</td>
              <td className={TD}>{figure(x.feeRate)}</td>
              <td className="max-w-[260px] truncate py-1 pr-2 font-mono text-2xs" title={x.extraFees ?? ""}>{x.extraFees ?? "—"}</td>
              <td className="num py-1 pr-3 text-right">{when(x.at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Hands the browser a file to save. The address is given up a little later: a browser may still be reading it right after the click. */
function saveJson(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** HC-TR-364: the account's recent orders and fills, asked for only when the trader presses the button. */
function Activity({ accountId, venue, label }: { accountId: string; venue: VenueId; label: string }) {
  const [shown, setShown] = useState(false);
  const [saving, setSaving] = useState(false);
  const activity = useAccountActivity(accountId, shown);
  const save = (): void => {
    setSaving(true);
    fetchAccountExport(accountId)
      .then((file) => {
        saveJson(`${venue}-account-${file.exportedAt.slice(0, 10)}.json`, file);
        toast.success("File saved", { description: `${label}'s own answers, with the fields named like an id replaced · look at it before passing it on` });
      })
      .catch((e: unknown) => toast.error("Could not make the file", { description: e instanceof Error ? e.message : "The file could not be made" }))
      .finally(() => setSaving(false));
  };
  const state = !shown ? "closed" : activity.isError ? "error" : activity.data ? "ready" : "loading";
  return (
    <div className="border-t border-border" data-testid="account-activity" data-state={state}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span className="micro">Recent orders and fills</span>
        {state === "closed" ? (
          <Button size="sm" variant="outline" onClick={() => setShown(true)} data-testid="account-activity-show">
            Show
          </Button>
        ) : (
          <>
            <span className="ml-auto text-2xs text-muted-foreground" data-testid="account-activity-read-at">{state === "ready" && activity.data ? `read at ${readAtLabel(activity.data.readAt)}` : ""}</span>
            <Button size="sm" variant="outline" loading={activity.isFetching} onClick={() => void activity.refetch()} data-testid="account-activity-refresh">
              Read again
            </Button>
          </>
        )}
        <Button size="sm" variant="outline" className={state === "closed" ? "ml-auto" : ""} loading={saving} onClick={save} title={`Save ${label}'s own answers as a file · fields named like an id and page cursors are replaced on the server first; balances, prices, sizes, times and states are real, so look at the file before passing it on`} data-testid="account-export">
          Save {label}&apos;s answers
        </Button>
      </div>
      {state === "error" ? (
        <div className="px-3 pb-2 text-2xs text-loss" data-testid="account-activity-error">{activity.error?.message}</div>
      ) : state === "ready" && activity.data ? (
        <>
          {activity.data.gaps.length > 0 ? (
            <div className="px-3 pb-2 text-2xs text-warning" data-testid="account-activity-gaps">
              Not everything could be read, so these lists are not the whole: {activity.data.gaps.map((g) => `${g.what} (${g.reason})`).join(" · ")}
            </div>
          ) : null}
          <div className="micro px-3 pb-1" title="Every open order, and the latest closed ones the exchange still lists: it keeps cancelled and rejected orders for a short while only, and its history goes back seven days" data-testid="account-orders-caption">
            Orders · every open one and the latest closed · a cancelled or rejected order may no longer be listed
          </div>
          <Orders orders={activity.data.orders} venue={venue} />
          <div className="micro px-3 pt-2 pb-1">Fills · the latest of each coin</div>
          <Fills fills={activity.data.fills} venue={venue} />
        </>
      ) : state === "loading" ? (
        <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-activity-loading">Reading orders and fills…</div>
      ) : null}
    </div>
  );
}

export function AccountSnapshotCard({ venue }: { venue: VenueId }) {
  const label = getVenueCore(venue).label;
  const keys = useReadOnlyAccounts();
  const mine: ReadOnlyAccount[] = (keys.data?.items ?? []).filter((k) => k.venue === venue);
  const mayLink = (keys.data?.linkable ?? []).includes(venue);
  const [picked, setPicked] = useState<string | null>(null);
  const key = mine.find((k) => k.id === picked) ?? mine[0] ?? null;
  const account = useAccountSnapshot(key?.id ?? null);

  if (keys.isError) {
    // the list of keys could not be read: that is said, and is never shown as "no key connected"
    return (
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-2xs text-loss" data-testid="account-snapshot" data-state="keys-error">
        <span data-testid="account-keys-error">
          Could not check for a connected {label} account: {keys.error.message}
        </span>
        <Button size="sm" variant="outline" className="ml-auto" loading={keys.isFetching} onClick={() => void keys.refetch()} data-testid="account-keys-retry">
          Try again
        </Button>
      </div>
    );
  }
  if (key === null) {
    // nobody is told about keys who cannot connect one here: the chip beside the tab already says there is no live trading
    if (!mayLink) return null;
    return (
      <div className="border-b border-border px-3 py-2 text-2xs text-muted-foreground" data-testid="account-snapshot" data-state="no-key">
        Connect a {label} key in Settings → API Settings to see that account&apos;s balance and positions here. HapieCoin places no orders on {label}.
      </div>
    );
  }
  // a read that failed is the state, whatever an earlier read left behind: old figures are never shown under an error, nor their time beside it
  const state = account.isError ? "error" : account.data ? "ready" : "loading";
  return (
    <div className="border-b border-border" data-testid="account-snapshot" data-state={state} data-account-id={key.id}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span className="micro">{label} account</span>
        <span className="micro rounded border border-border px-1.5 py-0.5 text-muted-foreground" data-testid="account-read-only">read only</span>
        <QuoteCurrencyTag venue={venue} />
        {mine.length > 1 ? (
          <select value={key.id} onChange={(e) => setPicked(e.target.value)} className="h-6 rounded border border-input bg-background px-1 text-2xs" aria-label="Account" title="Which connected key to read" data-testid="account-pick">
            {mine.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-2xs text-muted-foreground">{key.label}</span>
        )}
        <span className="ml-auto text-2xs text-muted-foreground" data-testid="account-read-at">{state === "ready" && account.data ? `read at ${readAtLabel(account.data.readAt)}` : ""}</span>
        <Button size="sm" variant="outline" loading={account.isFetching} onClick={() => void account.refetch()} title="Read the account again · the exchange is asked at most once in ten seconds" data-testid="account-refresh">
          Refresh
        </Button>
      </div>
      <p className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-no-orders">
        HapieCoin places no orders on {label}. These figures are {label}&apos;s own, exactly as it reported them; trades in HapieCoin are not part of this account.
      </p>
      {state === "error" ? (
        <div className="px-3 pb-2 text-2xs text-loss" data-testid="account-error">{account.error?.message}</div>
      ) : state === "ready" && account.data ? (
        <>
          <Balance balances={account.data.balances} />
          <Positions positions={account.data.positions} venue={venue} />
        </>
      ) : (
        <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-loading">Reading the account…</div>
      )}
      <Activity key={key.id} accountId={key.id} venue={venue} label={label} />
    </div>
  );
}
