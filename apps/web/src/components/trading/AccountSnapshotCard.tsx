"use client";
// HC-TR-362 (ADR-179): what an exchange account holds that HapieCoin READS, on the Live tab of an exchange it trades
// no strategies on (CoinSwitch). It stands where the net-positions table stands for an exchange that trades, and
// differs from it on purpose: no tick boxes, no Exit, no row to click. The account's own part of the card can send
// no order; the one thing that can is the ticket of ADR-182 under it, and only where the lines below say so. Every figure
// is the exchange's own, shown exactly as it was reported (grouped for reading, never rounded) with the time it was
// read; a figure the exchange left out is a dash, never a zero, and a read that failed shows the server's sentence,
// never an empty table and never the figures of an earlier read. The account is read
// when the card appears and on Refresh, not on a timer: every read reaches a real account.
// HC-TR-364 (ADR-180): under the positions, the account's recent orders and fills, read only and only when asked for
// (they cost seven to nine reads), with any part that could not be read named; and the exchange's own answers as a
// file, the fields named like an id replaced on the server, for the owner to look at before passing it on.
// HC-SH-158 (ADR-182): where the server says this user could place single orders here (`orderable`: an admin, on a
// server that names the exchange), the card also says whether THIS key may be used for them. Not agreed: "read only",
// one line and a button. Agreed: "read only" gives way to REAL MONEY, the sentence no longer says that no orders are
// placed, and the ticket stands under the account. While the agreement is being read, or could not be, the card
// claims neither: it does not say "read only" of a key that may place orders. The orders already sent from HapieCoin
// are listed wherever orders could be placed at all, whatever is known of this key's agreement: an open order is
// never hidden. Everywhere else nothing changes and nothing about orders is asked.
import type { AccountActivity, AccountSnapshot, ReadOnlyAccount } from "@hapiecoin/schema";
import { Button, cn, toast } from "@hapiecoin/ui";
import { type VenueId, getVenueCore } from "@hapiecoin/venues/core";
import { useState } from "react";
import { useOrderConsent, useWithdrawOrders } from "@/lib/api/preview-orders";
import { fetchAccountExport, useAccountActivity, useAccountSnapshot, useReadOnlyAccounts } from "@/lib/api/queries";
import { quoteCcyOf } from "@/lib/venue";
import { asReported, positionLabel, readAtLabel } from "./account-format";
import { OrderConsentDialog } from "./OrderConsentDialog";
import { PreviewOrdersCard } from "./PreviewOrdersCard";
import { QuoteCurrencyTag } from "./QuoteCurrencyTag";
import { RealMoneyTag } from "./RealMoneyTag";

type Position = AccountSnapshot["positions"][number];

export { asReported, positionLabel, readAtLabel };

/** A figure the exchange may have left out: as reported, or a dash; never a zero of our own. */
function figure(value: string | null): string {
  return value === null ? "—" : asReported(value);
}

/** -1 a loss, 1 a profit, 0 neither (zero, or no figure): the colour and the "+" follow the figure as reported. */
function signOf(value: string | null): -1 | 0 | 1 {
  if (value === null || !/[1-9]/.test(value)) return 0;
  return value.startsWith("-") ? -1 : 1;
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
  // HC-SH-158: asked only where the server says this user could place orders on this exchange at all
  const mayOrder = (keys.data?.orderable ?? []).includes(venue);
  const consent = useOrderConsent(key?.id ?? null, mayOrder);
  const withdraw = useWithdrawOrders();
  const [agreeing, setAgreeing] = useState(false);
  const [withdrawRefusal, setWithdrawRefusal] = useState<string | null>(null);
  // what is known of orders with this key: none can be placed here by this user; not known (being read, or the read
  // failed: an answer kept from before is not believed over a failure); or the server's answer
  const known = mayOrder && !consent.isError && consent.data !== undefined ? consent.data : null;
  const ordering: "none" | "unknown" | "not-agreed" | "agreed" = !mayOrder ? "none" : known === null ? "unknown" : known.possible && known.agreedAt !== null ? "agreed" : "not-agreed";
  const orders = known !== null && known.possible ? known : null;
  const agreedAt = ordering === "agreed" ? (orders?.agreedAt ?? null) : null;

  // (a list read before that cannot be read again keeps the card of the key it named; where it named none for this
  // exchange there is no card to keep, and the error is what is shown)
  if (keys.isError && (keys.data === undefined || key === null)) {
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
        Connect a {label} key in Settings → API Settings to see that account&apos;s balance and positions here. {mayOrder ? `A key only reads the account until you agree here that it may place orders on ${label}.` : `HapieCoin places no orders on ${label}.`}
      </div>
    );
  }
  // a read that failed is the state, whatever an earlier read left behind: old figures are never shown under an error, nor their time beside it
  const state = account.isError ? "error" : account.data ? "ready" : "loading";
  return (
    <div className="border-b border-border" data-testid="account-snapshot" data-state={state} data-account-id={key.id}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span className="micro">{label} account</span>
        {ordering === "agreed" ? (
          <RealMoneyTag label={label} />
        ) : ordering === "unknown" ? (
          <span className="micro rounded border border-border px-1.5 py-0.5 text-muted-foreground" title="Whether this key may place orders is being read, or could not be read" data-testid="account-orders-unknown-tag">{consent.isError ? "orders: not known" : "orders: checking…"}</span>
        ) : (
          <span className="micro rounded border border-border px-1.5 py-0.5 text-muted-foreground" data-testid="account-read-only">read only</span>
        )}
        <QuoteCurrencyTag venue={venue} />
        {mine.length > 1 ? (
          <select value={key.id} onChange={(e) => { setPicked(e.target.value); setWithdrawRefusal(null); }} className="h-6 rounded border border-input bg-background px-1 text-2xs" aria-label="Account" title="Which connected key to read" data-testid="account-pick">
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
      {agreedAt !== null && orders !== null ? (
        <>
          <div className="flex flex-wrap items-center gap-2 px-3 pb-1 text-2xs" data-testid="account-orders-allowed">
            <span>Orders are allowed with this key since {readAtLabel(agreedAt)}.</span>
            <Button
              size="sm"
              variant="outline"
              loading={withdraw.isPending}
              onClick={() => {
                setWithdrawRefusal(null);
                withdraw.mutate(orders.accountId, { onSuccess: () => toast.success("Agreement withdrawn", { description: `Key ${key.label} reads the ${label} account again and nothing else` }), onError: (e) => setWithdrawRefusal(e.message) });
              }}
              title="The key reads the account again and nothing else · refused while an order sent through it may still be open"
              data-testid="account-orders-withdraw"
            >
              Withdraw
            </Button>
            {withdrawRefusal !== null ? <span className="text-loss" role="alert" data-testid="account-orders-withdraw-refusal">{withdrawRefusal}</span> : null}
          </div>
          <p className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-real-orders">
            HapieCoin sends an order to {label} only when you place one below. {label} has no test environment: every order is for real money. These figures are {label}&apos;s own, exactly as it reported them; trades in HapieCoin are not part of this account.
          </p>
        </>
      ) : ordering === "unknown" ? (
        <p className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-figures-note">
          These figures are {label}&apos;s own, exactly as it reported them; trades in HapieCoin are not part of this account.
        </p>
      ) : (
        <p className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="account-no-orders">
          {ordering === "not-agreed" ? `HapieCoin places no orders on ${label} with this key.` : `HapieCoin places no orders on ${label}.`} These figures are {label}&apos;s own, exactly as it reported them; trades in HapieCoin are not part of this account.
        </p>
      )}
      {keys.isError ? (
        // read before and not now: the card stays, with what it last knew. A ticket with a request on its way, and the
        // orders that may be open, are not taken off the screen by a list that failed to refresh
        <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-2xs text-loss" role="alert" data-testid="account-keys-stale">
          <span>The list of connected keys could not be read again: {keys.error.message} · what is shown is from the last read</span>
          <Button size="sm" variant="outline" loading={keys.isFetching} onClick={() => void keys.refetch()} data-testid="account-keys-reread">
            Try again
          </Button>
        </div>
      ) : null}
      {mayOrder && consent.isError ? (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-2xs text-loss" role="alert" data-testid="account-orders-unknown">
          <span>Could not check whether orders are allowed with this key: {consent.error.message}</span>
          <Button size="sm" variant="outline" loading={consent.isFetching} onClick={() => void consent.refetch()} data-testid="account-orders-recheck">
            Try again
          </Button>
        </div>
      ) : null}
      {orders !== null && agreedAt === null ? (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-2xs" data-testid="account-orders-offer">
          <span className="text-muted-foreground">This key only reads the account. To place single orders of {label}&apos;s smallest size with it, for real money, agree to that first.</span>
          <Button size="sm" variant="outline" onClick={() => setAgreeing(true)} data-testid="account-orders-allow">
            Allow orders with this key…
          </Button>
        </div>
      ) : null}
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
      {ordering !== "none" ? <PreviewOrdersCard venue={venue} accountId={key.id} keyLabel={key.label} positions={state === "ready" && account.data ? account.data.positions : null} agreed={ordering === "agreed"} keys={mine} /> : null}
      {agreeing && orders !== null && agreedAt === null ? <OrderConsentDialog consent={orders} label={label} keyLabel={key.label} onOpenChange={setAgreeing} /> : null}
    </div>
  );
}
