"use client";
// HC-TR-369, HC-TR-370 (ADR-181, ADR-182): an admin's single orders on an exchange HapieCoin does not trade strategies
// on (CoinSwitch), under that account's card on the Live tab. EVERY ORDER HERE IS FOR REAL MONEY and says so.
//  - The ticket: one limit order of the exchange's smallest size, a buy that opens or a sell that only closes. The
//    size is shown, never typed. Every figure (size, price step, bid / mark / ask, how far from the market the price
//    may be, the cost) is the SERVER's, read for this ticket; nothing is reckoned here, and the button that opens the
//    last look is off until the server says the order on screen would pass its checks. The strike is one the
//    exchange lists for that expiry (ADR-006): the server finds the option on the exchange's own list, or there is none.
//  - The list: each order with the state the exchange was READ to say, in plain words, and only the buttons that
//    state allows. The waits are the server's (`limits`), counted down here so nobody presses into a refusal; what
//    the server answers to a press is shown in its own words under the order.
// Nothing is asked of the API, and so nothing of the exchange account, on a timer: every such read and every press is
// the trader's. (The strikes come from the desk's own live chain, which the gateway streams as it does for the desk.)
import { type AccountSnapshot, PREVIEW_ORDER_MAX_SENDS, type PreviewOrder, type PreviewOrderList, type PreviewOrderTicket, type Underlying } from "@hapiecoin/schema";
import { Button, Input, cn, toast } from "@hapiecoin/ui";
import { type VenueId, getVenueCore } from "@hapiecoin/venues/core";
import { useEffect, useState } from "react";
import { type OrderStep, type TicketOption, type TicketQuery, orderRequestOf, requestNameFor, useOrderStep, useOrderTicket, usePlaceOrder, usePreviewOrders } from "@/lib/api/preview-orders";
import { useExpiriesQuery } from "@/lib/chain/useExpiries";
import { fmtExpiry, fmtStrike } from "@/lib/format";
import { useChain } from "@/lib/gateway/hooks";
import { useUiStore } from "@/lib/store";
import { parseVenueSymbol } from "@/lib/strategy/positions";
import { quoteCcyOf } from "@/lib/venue";
import { asReported, positionLabel, readAtLabel } from "./account-format";
import { OrderConfirmDialog, type SentFor, sendFailure } from "./OrderConfirmDialog";
import { RealMoneyTag } from "./RealMoneyTag";

type Position = AccountSnapshot["positions"][number];
type Side = "buy" | "sell";
interface KeyName {
  id: string;
  label: string;
}

/** The nine states in the words a trader reads (ADR-181's table). */
export function stateWords(state: PreviewOrder["state"], label: string): string {
  switch (state) {
    case "sent":
      return "Sending";
    case "unconfirmed":
      return "Not confirmed";
    case "resting":
      return `Resting at ${label}`;
    case "filled":
      return "Filled";
    case "part_cancelled":
      return "Part filled, then cancelled";
    case "cancelled":
      return "Cancelled";
    case "refused":
      return "Refused";
    case "not_placed":
      return "Not placed";
    case "unlisted":
      return "No longer listed";
  }
}

const OPEN: readonly PreviewOrder["state"][] = ["sent", "unconfirmed", "resting"];
/** How many times one order may be sent under its id: the server's own number, which refuses a further send. */
const MAX_SENDS = PREVIEW_ORDER_MAX_SENDS;
/** A price as it may be typed: a plain decimal above zero. */
const PRICE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const isPrice = (v: string): boolean => PRICE.test(v) && Number(v) > 0;
const SELECT = "h-7 rounded border border-input bg-background px-1 text-xs";

/** `value` once it has stood still for `ms`: the server is asked about a price when the typing stops, not on every key. */
function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** What is left of the two waits of an order, in whole seconds, at `now`. */
export function waitsOf(order: Pick<PreviewOrder, "state" | "sentAt">, limits: Pick<PreviewOrderList["limits"], "waitMs" | "inFlightMs">, now: number): { onItsWay: number; beforeBelieved: number } {
  const sent = Date.parse(order.sentAt);
  const left = (ms: number): number => Math.max(0, Math.ceil((sent + ms - now) / 1000));
  return { onItsWay: order.state === "sent" ? left(limits.inFlightMs) : 0, beforeBelieved: left(limits.waitMs) };
}

/** The order in one sentence, for the last look. */
function sentenceOf(side: Side, qty: string, sizeAsset: string | null, symbol: string, venue: string, price: string, quote: string): string {
  return `${side === "buy" ? "Buy" : "Sell to close"} ${asReported(qty)} ${sizeAsset ?? ""} of ${positionLabel(symbol, venue)} at a limit of ${asReported(price)} ${quote}`.replace(/\s+/g, " ").trim();
}

function Ticket({ venue, label, accountId, keyLabel, positions }: { venue: VenueId; label: string; accountId: string; keyLabel: string; positions: readonly Position[] | null }) {
  const coins = getVenueCore(venue).underlyings;
  const deskAsset = useUiStore((s) => s.asset);
  const [side, setSide] = useState<Side>("buy");
  const [asset, setAsset] = useState<Underlying>(coins.includes(deskAsset) ? deskAsset : (coins[0] ?? deskAsset));
  const [pickedExpiry, setPickedExpiry] = useState<string | null>(null);
  const [strike, setStrike] = useState("");
  const [kind, setKind] = useState<"call" | "put">("call");
  const [closing, setClosing] = useState("");
  const [price, setPrice] = useState("");
  const [confirming, setConfirming] = useState<PreviewOrderTicket | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const expiries = useExpiriesQuery(asset, { venue }).data?.expiries ?? [];
  const expiry = pickedExpiry !== null && expiries.includes(pickedExpiry) ? pickedExpiry : (expiries[0] ?? null);
  const chain = useChain(asset, side === "buy" ? expiry : null, venue);
  const strikes = (chain?.rows ?? []).map((r) => r.strike);
  const held = (positions ?? []).filter((p) => p.side === "buy");

  const typed = price.trim();
  const settled = useSettled(typed, 400);
  const option: TicketOption | null = side === "sell" ? (held.some((p) => p.symbol === closing) ? { symbol: closing } : null) : expiry !== null && strikes.includes(strike) ? { asset, expiry, strike, kind } : null;
  const query: TicketQuery | null = option === null ? null : { accountId, side, option, ...(isPrice(settled) ? { price: settled } : {}) };
  const ticket = useOrderTicket(query);
  const place = usePlaceOrder();
  const t = ticket.data;
  // the answer on screen is the server's answer for what is typed now, and not one still on its way
  const current = t !== undefined && settled === typed && !ticket.isFetching;
  const ready = current && isPrice(typed) && t.price !== null && t.symbol !== null && t.qty !== null && t.refusal === null;
  const quote = t?.quoteAsset ?? quoteCcyOf(venue) ?? "";

  /** Opens the last look for the order on screen; what the last one said is not carried into it. */
  const review = (order: PreviewOrderTicket): void => {
    setFailure(null);
    setConfirming(order);
  };
  const send = (word: string): void => {
    const order = confirming;
    if (order === null || order.symbol === null || order.price === null) return;
    setFailure(null);
    // the request's own name: the one already made for this same order (this key, option, side and price) while that
    // order is in doubt, a new one otherwise. It is kept outside this component, so a reload does not rename the order
    const sent = { accountId, symbol: order.symbol, side: order.side, price: order.price };
    place.mutate(
      { ...sent, idempotencyKey: requestNameFor(orderRequestOf(sent)), confirm: word },
      {
        onSuccess: ({ order: o, repeated }) => {
          const what = `${positionLabel(o.symbol, venue)} · ${stateWords(o.state, label)}`;
          if (repeated) {
            // the order an earlier press already made, answered again. Nothing was sent, and that is not a success to
            // close on: it is said in the dialog, which stays open, with what can be done next
            const open = o.state === "sent" || o.state === "unconfirmed" || o.state === "resting";
            setFailure(`This is the order your earlier request made (${stateWords(o.state, label).toLowerCase()}) · nothing was sent again. ${open ? "Close this and use its buttons in the list below." : "It is closed: to place the same order anew, press the button again."}`);
            return;
          }
          if (o.state === "refused") toast.error(`${label} refused the order`, { description: o.note ?? what });
          else if (o.state === "filled" || o.state === "resting") toast.success(o.state === "filled" ? "Order filled" : `Order resting at ${label}`, { description: what });
          else toast(`Order sent · ${stateWords(o.state, label).toLowerCase()}`, { description: o.note ?? "Look at it in the list below" });
          setConfirming(null);
          setPrice("");
        },
        onError: (e) => setFailure(sendFailure(e, label, "place")),
      },
    );
  };

  const pick = (s: Side): void => {
    setSide(s);
    setPrice("");
  };
  const state = option === null ? "empty" : ticket.isError ? "error" : t === undefined ? "loading" : !current ? "checking" : t.refusal !== null ? "refused" : isPrice(typed) ? "ready" : "unpriced";
  return (
    <div className="border-t border-border px-3 py-2" data-testid="order-ticket" data-state={state}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="micro">One smallest order</span>
        <RealMoneyTag label={label} />
        <span className="ml-auto text-2xs text-muted-foreground" data-testid="order-ticket-count">{t ? `${t.limits.usedToday} of ${t.limits.maxPerDay} sent today` : ""}</span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        <div className="flex items-center gap-1" role="group" aria-label="Side">
          <Button size="sm" variant={side === "buy" ? "buy" : "outline"} aria-pressed={side === "buy"} onClick={() => pick("buy")} data-testid="order-side-buy">
            Buy to open
          </Button>
          <Button size="sm" variant={side === "sell" ? "sell" : "outline"} aria-pressed={side === "sell"} onClick={() => pick("sell")} data-testid="order-side-sell">
            Sell to close
          </Button>
        </div>
        {side === "buy" ? (
          <>
            <select className={SELECT} aria-label="Coin" value={asset} onChange={(e) => { setAsset(e.target.value as Underlying); setStrike(""); }} data-testid="order-asset">
              {coins.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <select className={SELECT} aria-label="Expiry" value={expiry ?? ""} onChange={(e) => { setPickedExpiry(e.target.value); setStrike(""); }} data-testid="order-expiry">
              {expiries.length === 0 ? <option value="">no expiry listed</option> : null}
              {expiries.map((x) => (
                <option key={x} value={x}>{fmtExpiry(x, true)}</option>
              ))}
            </select>
            <select className={SELECT} aria-label="Strike" value={strikes.includes(strike) ? strike : ""} onChange={(e) => setStrike(e.target.value)} data-testid="order-strike">
              <option value="">{strikes.length === 0 ? "no strike listed yet" : "strike"}</option>
              {strikes.map((k) => (
                <option key={k} value={k}>{fmtStrike(k)}</option>
              ))}
            </select>
            <select className={SELECT} aria-label="Call or put" value={kind} onChange={(e) => setKind(e.target.value === "put" ? "put" : "call")} data-testid="order-kind">
              <option value="call">Call</option>
              <option value="put">Put</option>
            </select>
          </>
        ) : held.length === 0 ? (
          <span className="text-2xs text-muted-foreground" data-testid="order-nothing-held">{positions === null ? "The account has not been read, so there is nothing to close yet." : "The account holds no bought option to close."}</span>
        ) : (
          <select className={SELECT} aria-label="Position to close" value={held.some((p) => p.symbol === closing) ? closing : ""} onChange={(e) => setClosing(e.target.value)} data-testid="order-closing">
            <option value="">position to close</option>
            {held.map((p) => (
              <option key={p.symbol} value={p.symbol}>{`${positionLabel(p.symbol, venue)} · holds ${asReported(p.size)}`}</option>
            ))}
          </select>
        )}
      </div>
      {option === null ? (
        <p className="mt-2 text-2xs text-muted-foreground" data-testid="order-ticket-empty">{side === "buy" ? "Pick an option: coin, expiry, strike, and call or put." : "Pick the position to close."}</p>
      ) : ticket.isError ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-2xs text-loss" role="alert" data-testid="order-ticket-error">
          <span>{ticket.error.message}</span>
          <Button size="sm" variant="outline" loading={ticket.isFetching} onClick={() => void ticket.refetch()} data-testid="order-ticket-retry">
            Try again
          </Button>
        </div>
      ) : t === undefined ? (
        <p className="mt-2 text-2xs text-muted-foreground" data-testid="order-ticket-loading">Checking with {label}&apos;s list…</p>
      ) : (
        <div className="mt-2 space-y-1.5 text-xs">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span title={`The size is ${label}'s smallest order for this option. It cannot be changed here.`}>
              <span className="micro mr-1">Size</span>
              <b className="num" data-testid="order-size">{t.qty === null ? "—" : `${asReported(t.qty)} ${t.sizeAsset ?? ""}`}</b>
              <span className="ml-1 text-2xs text-muted-foreground">{label}&apos;s smallest order</span>
            </span>
            <label className="flex items-center gap-1">
              <span className="micro">Limit price · {quote}</span>
              <Input value={price} onChange={(e) => setPrice(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && ready) review(t); }} inputMode="decimal" autoComplete="off" spellCheck={false} placeholder="price" aria-label={`Limit price in ${quote}`} className="num h-7 w-24 text-right text-xs" data-testid="order-price" />
            </label>
            <span className="text-2xs text-muted-foreground" data-testid="order-step">{t.tick === null ? "" : `step ${asReported(t.tick)}`}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground" data-testid="order-market">
            {([["bid", t.bid], ["mark", t.mark], ["ask", t.ask]] as const).map(([name, value]) =>
              value === null ? (
                <span key={name}>{name} —</span>
              ) : (
                <button key={name} type="button" className="num rounded border border-border px-1.5 py-0.5 text-foreground hover:bg-muted" title={`Put ${label}'s ${name} in the price field`} onClick={() => setPrice(value)} data-testid={`order-use-${name}`}>
                  {name} {asReported(value)}
                </button>
              ),
            )}
            <span data-testid="order-bound">{t.bound === null ? "" : side === "buy" ? `a buy may be at most ${asReported(t.bound.price)} · ${t.limits.bandPct} % above the ${t.bound.from}` : `a sell may be at least ${asReported(t.bound.price)} · ${t.limits.bandPct} % below the ${t.bound.from}`}</span>
            <span data-testid="order-cost">{t.cost === null ? "" : side === "buy" ? `cost ${asReported(t.cost)} of ${asReported(t.limits.maxPremium)} ${quote} for one order` : `would bring ${asReported(t.cost)} ${quote}`}</span>
            <span className="ml-auto" data-testid="order-ticket-read-at">read at {readAtLabel(t.readAt)}</span>
          </div>
          {side === "sell" ? <p className="text-2xs text-muted-foreground">A sell only closes: {label} is asked about the position when the order is sent.</p> : null}
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn("text-2xs", current && t.refusal !== null ? "text-loss" : "text-muted-foreground")} role="status" data-testid="order-verdict">
              {!current ? `Checking with ${label}'s list…` : t.refusal !== null ? t.refusal : typed === "" ? "Type a limit price." : !isPrice(typed) ? "Type a price above zero, such as 120 or 0.5." : side === "sell" ? "This order passes the checks made here. The position is checked when it is sent." : "This order passes the checks made here."}
            </span>
            <Button size="sm" className="ml-auto" disabled={!ready} onClick={() => review(t)} data-testid="order-review">
              Review order…
            </Button>
          </div>
        </div>
      )}
      {confirming !== null && confirming.symbol !== null && confirming.price !== null && confirming.qty !== null ? (
        <OrderConfirmDialog
          label={label}
          title="Place this order"
          sentence={sentenceOf(confirming.side, confirming.qty, confirming.sizeAsset, confirming.symbol, venue, confirming.price, confirming.quoteAsset ?? quoteCcyOf(venue) ?? "")}
          details={[
            confirming.cost === null ? "" : confirming.side === "buy" ? `Cost ${asReported(confirming.cost)} ${confirming.quoteAsset ?? quoteCcyOf(venue) ?? ""} · at most ${asReported(confirming.limits.maxPremium)} ${confirming.quoteAsset ?? quoteCcyOf(venue) ?? ""} for one order` : `Would bring ${asReported(confirming.cost)} ${confirming.quoteAsset ?? quoteCcyOf(venue) ?? ""}`,
            `On ${label}, through key ${keyLabel}`,
            `The size is ${label}'s smallest order at the moment it is sent`,
            confirming.side === "sell" ? `A sell only closes: ${label} is asked about the position first` : "",
          ].filter((line) => line !== "")}
          verb="place"
          action="Place order for real money"
          pending={place.isPending}
          failure={failure}
          onConfirm={send}
          onOpenChange={(open) => {
            if (!open) {
              setConfirming(null);
              setFailure(null);
            }
          }}
        />
      ) : null}
    </div>
  );
}

function OrderRow({ order, venue, label, through, limits, now, busy, locked, said, onStep, onSendAgain }: { order: PreviewOrder; venue: VenueId; label: string; /** The key the order went through, in words. */ through: string; limits: PreviewOrderList["limits"]; now: number; busy: OrderStep | null; /** A request for some order is out: nothing else is pressed until it is answered. */ locked: boolean; said: string | null; onStep: (step: OrderStep) => void; onSendAgain: () => void }) {
  const open = OPEN.includes(order.state);
  // the buttons of every order read alike, so each names its order to a reader that cannot see the row
  const named = `${positionLabel(order.symbol, venue)}, ${order.side === "buy" ? "buy" : "sell to close"} at ${asReported(order.limitPrice)}`;
  const { onItsWay, beforeBelieved } = waitsOf(order, limits, now);
  const unconfirmed = order.state === "sent" || order.state === "unconfirmed";
  const held = onItsWay > 0;
  const soon = (text: string): string => (beforeBelieved > 0 ? `${text} in ${beforeBelieved} s` : text);
  return (
    <li className="border-t border-border px-3 py-2 text-xs" data-testid="preview-order" data-state={order.state} data-order-id={order.id}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="font-medium" title={order.symbol}>{positionLabel(order.symbol, venue)}</span>
        <span className={order.side === "buy" ? "text-profit" : "text-loss"}>{order.side === "buy" ? "Buy" : "Sell to close"}</span>
        <span className="num">
          {asReported(order.qty)} @ {asReported(order.limitPrice)}
        </span>
        <b data-testid="preview-order-state">{stateWords(order.state, label)}</b>
        {order.venueStatus !== null ? <span className="text-2xs text-muted-foreground" title={`${label}'s own word for the order at the last read`}>{label}: {order.venueStatus}</span> : null}
        <span className="text-2xs text-muted-foreground" title="Check, Cancel and Send again act through the key the order was sent with, whichever key the card above shows" data-testid="preview-order-key">{through}</span>
      </div>
      {order.note !== null ? <p className="mt-0.5 text-2xs text-muted-foreground" data-testid="preview-order-note">{order.note}</p> : null}
      <div className="num mt-0.5 flex flex-wrap gap-x-3 text-2xs text-muted-foreground" data-testid="preview-order-figures">
        <span>filled {order.filledQty === null ? "—" : asReported(order.filledQty)}</span>
        <span>avg price {order.avgFillPrice === null ? "—" : asReported(order.avgFillPrice)}</span>
        <span>fee {order.fee === null ? "—" : asReported(order.fee)}</span>
        {order.attempts > 1 ? <span>sent {order.attempts} times, under one id</span> : null}
        <span>{order.checkedAt === null ? `not read back from ${label} yet` : `checked ${readAtLabel(order.checkedAt)}`}</span>
        <span>placed {readAtLabel(order.createdAt)}</span>
      </div>
      {open ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-2" data-testid="preview-order-actions">
          <Button size="sm" variant="outline" disabled={held || locked} loading={busy === "check"} onClick={() => onStep("check")} title={`Ask ${label} about this order again`} aria-label={`Check ${named}`} data-testid="preview-order-check">
            Check
          </Button>
          <Button size="sm" variant="outline" disabled={held || locked} loading={busy === "cancel"} onClick={() => onStep("cancel")} title={`Ask ${label} to cancel this order, then read it back`} aria-label={`Cancel ${named}`} data-testid="preview-order-cancel">
            Cancel
          </Button>
          {unconfirmed && order.attempts < MAX_SENDS ? (
            <Button size="sm" variant="outline" disabled={held || beforeBelieved > 0 || locked} loading={busy === "send-again"} onClick={onSendAgain} title={`Send it again under the same id, after ${label} was asked and did not list it`} aria-label={`${soon("Send again")}: ${named}`} data-testid="preview-order-send-again">
              {soon("Send again")}
            </Button>
          ) : null}
          <Button size="sm" variant="outline" disabled={held || beforeBelieved > 0 || locked} loading={busy === "settle"} onClick={() => onStep("settle")} title={`Only when ${label}, asked now, does not list the order`} aria-label={`${soon(order.state === "resting" ? "Mark as no longer listed" : "Mark as not placed")}: ${named}`} data-testid="preview-order-settle">
            {soon(order.state === "resting" ? "Mark as no longer listed" : "Mark as not placed")}
          </Button>
          {held ? <span className="text-2xs text-muted-foreground" data-testid="preview-order-on-its-way">a request is on its way to {label} · {onItsWay} s</span> : null}
          {unconfirmed && order.attempts >= MAX_SENDS ? <span className="text-2xs text-muted-foreground" data-testid="preview-order-sends-used">sent {order.attempts} times, the most for one order</span> : null}
        </div>
      ) : null}
      {said !== null ? <p className="mt-1 text-2xs text-loss" role="alert" data-testid="preview-order-said">{said}</p> : null}
    </li>
  );
}

/**
 * The orders sent from HapieCoin on this exchange, through whichever key. `quiet` is for a key whose owner has not
 * agreed (or whose agreement is not known): the list then shows only when there is something to show or an error
 * to say, because an order sent through another key may be open all the same.
 */
function Orders({ venue, label, quiet, keys }: { venue: VenueId; label: string; quiet: boolean; keys: readonly KeyName[] }) {
  /** Which key an order went through, by its name; an order is followed with that key and no other. */
  const through = (order: PreviewOrder): string => {
    const key = keys.find((k) => k.id === order.accountId);
    return key ? `through key ${key.label}` : "through a key that is no longer connected";
  };
  const list = usePreviewOrders(true);
  const step = useOrderStep();
  const [now, setNow] = useState(() => Date.now());
  const [said, setSaid] = useState<Record<string, string>>({});
  const [again, setAgain] = useState<PreviewOrder | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const items = (list.data?.items ?? []).filter((o) => o.venue === venue);
  const limits = list.data?.limits;
  // the clock runs only while an order waits on it
  const waiting = limits !== undefined && items.some((o) => OPEN.includes(o.state) && (waitsOf(o, limits, now).onItsWay > 0 || waitsOf(o, limits, now).beforeBelieved > 0));
  useEffect(() => {
    if (!waiting) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [waiting]);

  const busyId = step.isPending ? step.variables.id : null;
  const run = (order: PreviewOrder, what: OrderStep, confirm?: string): void => {
    setSaid((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => id !== order.id)));
    setFailure(null);
    step.mutate(
      { id: order.id, step: what, ...(confirm === undefined ? {} : { confirm }) },
      {
        onSuccess: () => {
          setNow(Date.now());
          setAgain(null);
        },
        onError: (e) => {
          setNow(Date.now());
          const sentFor: SentFor = what === "send-again" ? "again" : what === "cancel" ? "cancel" : "read";
          const message = sendFailure(e, label, sentFor);
          if (what === "send-again") setFailure(message);
          else setSaid((prev) => ({ ...prev, [order.id]: message }));
        },
      },
    );
  };
  const state = list.isError ? "error" : list.data === undefined ? "loading" : items.length === 0 ? "empty" : "ready";
  if (quiet && (state === "loading" || state === "empty")) return null;
  return (
    <div className="border-t border-border" data-testid="preview-orders" data-state={state}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span className="micro">Your orders on {label}</span>
        <RealMoneyTag label={label} />
        <span className="ml-auto text-2xs text-muted-foreground" data-testid="preview-orders-read-at">{state === "ready" || state === "empty" ? `read at ${readAtLabel(new Date(list.dataUpdatedAt).toISOString())}` : ""}</span>
        <Button size="sm" variant="outline" loading={list.isFetching} onClick={() => { setNow(Date.now()); void list.refetch(); }} title="Read the list again · this asks HapieCoin, not the exchange; Check asks the exchange about one order" data-testid="preview-orders-refresh">
          Read again
        </Button>
      </div>
      {state === "error" ? (
        <div className="px-3 pb-2 text-2xs text-loss" role="alert" data-testid="preview-orders-error">Your orders could not be read: {list.error?.message} · an order may be open all the same; look in {label}&apos;s own app</div>
      ) : state === "loading" ? (
        <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="preview-orders-loading">Reading your orders…</div>
      ) : state === "empty" ? (
        <div className="px-3 pb-2 text-2xs text-muted-foreground" data-testid="preview-orders-empty">No order was sent from HapieCoin yet. Orders placed in {label}&apos;s own app are under Recent orders and fills above.</div>
      ) : limits !== undefined ? (
        <ul className="max-h-72 overflow-auto" data-count={items.length}>
          {items.map((o) => (
            <OrderRow key={o.id} order={o} venue={venue} label={label} through={through(o)} limits={limits} now={now} busy={busyId === o.id ? step.variables?.step ?? null : null} locked={step.isPending} said={said[o.id] ?? null} onStep={(what) => run(o, what)} onSendAgain={() => { setFailure(null); setAgain(o); }} />
          ))}
        </ul>
      ) : null}
      {again !== null ? (
        <OrderConfirmDialog
          label={label}
          title="Send this order again"
          sentence={sentenceOf(again.side, again.qty, parseVenueSymbol(again.symbol, venue)?.asset ?? null, again.symbol, venue, again.limitPrice, quoteCcyOf(venue) ?? "")}
          details={[`Under the same id as before: ${label} is asked first, and an order it already lists is not sent again`, `Sent ${again.attempts} ${again.attempts === 1 ? "time" : "times"} so far · at most ${MAX_SENDS}`, `On ${label}, ${through(again)}`]}
          verb="send again"
          action="Send again for real money"
          pending={step.isPending}
          failure={failure}
          onConfirm={(word) => run(again, "send-again", word)}
          onOpenChange={(open) => {
            if (!open) {
              setAgain(null);
              setFailure(null);
            }
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * The ticket, for a key whose owner agreed that it may place orders (`agreed`), and the list of orders, wherever
 * orders could be placed at all: an order sent through another key, or before an agreement was withdrawn or could
 * be read, is still an order that may be open, and is never hidden for want of an agreement.
 */
export function PreviewOrdersCard({ venue, accountId, keyLabel, positions, agreed, keys }: { venue: VenueId; accountId: string; keyLabel: string; positions: readonly Position[] | null; agreed: boolean; /** The connected keys of this exchange, to name the one each order went through. */ keys: readonly KeyName[] }) {
  const label = getVenueCore(venue).label;
  return (
    <div data-testid="preview-orders-card" data-agreed={agreed}>
      {agreed ? <Ticket key={accountId} venue={venue} label={label} accountId={accountId} keyLabel={keyLabel} positions={positions} /> : null}
      <Orders venue={venue} label={label} quiet={!agreed} keys={keys} />
    </div>
  );
}
