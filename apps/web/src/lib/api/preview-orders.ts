// The single orders of a preview exchange through TanStack Query (ADR-181, ADR-182; HC-TR-369, HC-TR-370, HC-SH-158):
// the agreement for a key, the ticket (one order as the server would check it), the placement, the list and the four
// things done to an order. EVERY ORDER HERE IS FOR REAL MONEY, so nothing is asked by itself: no timer, no retry, no
// read when the window is looked at again. A placement carries a name of its own (`idempotencyKey`) that the screen
// makes once for what was typed, so the same press sent twice, or again after a lost answer, is one order. The name is
// kept in the browser tab's own storage, not in a component: a reload, another tab of the workspace (Paper, Live), or
// another key picked and picked back must not give the same order a new name while its first request may have made an
// order. (Another browser tab or device has names of its own: ADR-182 (8).)
import { OrderConsent, PreviewOrder, PreviewOrderList, PreviewOrderTicket } from "@hapiecoin/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiClient } from "./client";
import { newIdempotencyKey } from "./live";
import { queryKeys } from "./queries";
import { secondFactorHeaders } from "./second-factor";

const BASE = "/v1/preview-orders";
const consentPath = (keyId: string): string => `/v1/credentials/${encodeURIComponent(keyId)}/order-consent`;

/** Which option a ticket asks about: a position to close by the exchange's own name, or an option picked from the chain by what it is. */
export type TicketOption = { symbol: string } | { asset: string; expiry: string; strike: string; kind: "call" | "put" };
export interface TicketQuery {
  accountId: string;
  side: "buy" | "sell";
  option: TicketOption;
  /** Left out while no price is typed. */
  price?: string | undefined;
}
export interface PlaceOrder {
  accountId: string;
  symbol: string;
  side: "buy" | "sell";
  price: string;
  idempotencyKey: string;
  confirm: string;
}
export type OrderStep = "check" | "cancel" | "settle" | "send-again";

export const previewOrderKeys = {
  all: queryKeys.previewOrders,
  list: [...queryKeys.previewOrders, "list"] as const,
  consent: (keyId: string) => [...queryKeys.previewOrders, "consent", keyId] as const,
  ticket: (q: TicketQuery) => [...queryKeys.previewOrders, "ticket", q.accountId, q.side, q.option, q.price ?? null] as const,
};

/** The ticket's question as the route reads it. */
export function ticketSearch(q: TicketQuery): string {
  const params = new URLSearchParams({ accountId: q.accountId, side: q.side, ...q.option });
  if (q.price !== undefined) params.set("price", q.price);
  return params.toString();
}

const NAME_KEY = "hapiecoin.preview-order.requests";
/**
 * How long the name made for an order is used again for the same order, counted from its last use: long enough to
 * follow up a lost answer (look at the list, press again), short enough that the same order wanted anew another time
 * is a new request.
 */
export const REQUEST_NAME_TTL_MS = 10 * 60_000;
/** The names of the requests whose orders are not answered yet, by what each order is. */
type RequestNames = Record<string, { name: string; at: number }>;
/**
 * What this page knows. It is read from the tab's storage once, when the page is new (that is what a reload is for),
 * and is the truth from then on: the storage is written as well as it can be, and a write it refuses loses nothing
 * while the page lives.
 */
let names: RequestNames | null = null;

function stored(): RequestNames {
  try {
    const held = JSON.parse(window.sessionStorage.getItem(NAME_KEY) ?? "{}") as unknown;
    if (typeof held !== "object" || held === null) return {};
    const kept: RequestNames = {};
    for (const [of, value] of Object.entries(held as Record<string, Partial<{ name: unknown; at: unknown }> | null>)) {
      if (value !== null && typeof value.name === "string" && typeof value.at === "number") kept[of] = { name: value.name, at: value.at };
    }
    return kept;
  } catch {
    return {};
  }
}
/**
 * The names still in use at `now`: those last used less than `REQUEST_NAME_TTL_MS` ago. A name stamped later than
 * `now` (the clock was set back) is KEPT: dropping it would rename an order whose request may have made one.
 */
function live(now: number): RequestNames {
  names ??= stored();
  return Object.fromEntries(Object.entries(names).filter(([, held]) => now - held.at < REQUEST_NAME_TTL_MS));
}
function keep(next: RequestNames): void {
  names = next;
  try {
    if (Object.keys(next).length === 0) window.sessionStorage.removeItem(NAME_KEY);
    else window.sessionStorage.setItem(NAME_KEY, JSON.stringify(next));
  } catch {
    /* no storage, or a full one: the names are kept for as long as this page lives */
  }
}

/**
 * The name of the request for the order `of` describes (the key, the option, the side, the price): the one already
 * made for that same order and used within `REQUEST_NAME_TTL_MS`, or a new one. Each order has its own, so sending
 * another order in between does not rename this one; and it survives a reload of the page.
 */
export function requestNameFor(of: string, now: number = Date.now()): string {
  const held = live(now);
  const known = held[of];
  const name = known?.name ?? newIdempotencyKey();
  // stamped at every use: the wait runs from the last press, not the first. Never stamped earlier than it was (a clock set back)
  keep({ ...held, [of]: { name, at: Math.max(now, known?.at ?? now) } });
  return name;
}

/** What names an order's request: the key, the option, the side and the price, as the server compares them. */
export function orderRequestOf(order: Pick<PlaceOrder, "accountId" | "symbol" | "side" | "price">): string {
  return [order.accountId, order.symbol, order.side, order.price].join("|");
}

/** The order `of` describes is settled one way or the other: the next one, even the same again, is a request of its own. With no order named, every name is dropped. */
export function forgetRequestName(of?: string, now: number = Date.now()): void {
  keep(of === undefined ? {} : Object.fromEntries(Object.entries(live(now)).filter(([held]) => held !== of)));
}

/** What a page load does: what this page held in memory is gone, and the names are read from the tab's storage again. */
export function requestNamesAfterReload(): void {
  names = null;
}

export function previewOrderFetchers(client: ApiClient = api) {
  const coded = (code: string | undefined) => {
    const headers = secondFactorHeaders(code);
    return headers ? { headers } : {};
  };
  return {
    consent: (keyId: string) => client.get(consentPath(keyId), OrderConsent),
    agree: (keyId: string, confirm: string, code: string | undefined) => client.request(consentPath(keyId), { method: "POST", body: { confirm }, schema: OrderConsent, ...coded(code) }),
    withdraw: (keyId: string) => client.request(consentPath(keyId), { method: "DELETE", schema: OrderConsent }),
    list: () => client.get(BASE, PreviewOrderList),
    ticket: (q: TicketQuery) => client.get(`${BASE}/ticket?${ticketSearch(q)}`, PreviewOrderTicket),
    /** `repeated`: the server answered 200, the order an earlier request with this name already made; nothing was sent again. */
    place: async (order: PlaceOrder): Promise<{ order: PreviewOrder; repeated: boolean }> => {
      let status = 0;
      const made = await client.request(BASE, {
        method: "POST",
        body: order,
        schema: PreviewOrder,
        onStatus: (answered) => {
          status = answered;
        },
      });
      return { order: made, repeated: status === 200 };
    },
    step: (id: string, step: OrderStep, confirm?: string) => client.post(`${BASE}/${encodeURIComponent(id)}/${step}`, step === "send-again" ? { confirm } : undefined, PreviewOrder),
  };
}
const f = previewOrderFetchers();

/** What a real-money read never does by itself. */
const ONCE = { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

/** Whether `keyId` may be used for orders, and the sentence its owner agrees to. Asked only where orders are possible for this user. */
export function useOrderConsent(keyId: string | null, enabled: boolean) {
  return useQuery({ queryKey: previewOrderKeys.consent(keyId ?? ""), queryFn: () => f.consent(keyId ?? ""), enabled: enabled && keyId !== null, staleTime: 30_000, ...ONCE });
}

/** Agree that a key may place orders (the typed word and, where it is on, the authenticator code). */
export function useAgreeOrders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ keyId, confirm, code }: { keyId: string; confirm: string; code?: string | undefined }) => f.agree(keyId, confirm, code),
    onSuccess: (consent) => {
      qc.setQueryData(previewOrderKeys.consent(consent.accountId), consent);
    },
  });
}

/** Withdraw the agreement; the server refuses while an order sent through the key may still be open. */
export function useWithdrawOrders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (keyId: string) => f.withdraw(keyId),
    onSuccess: (consent) => {
      qc.setQueryData(previewOrderKeys.consent(consent.accountId), consent);
    },
  });
}

/** The caller's single orders, newest first, with the limits and the waits; read when shown and when asked, never on a timer. */
export function usePreviewOrders(enabled: boolean) {
  return useQuery({ queryKey: previewOrderKeys.list, queryFn: f.list, enabled, staleTime: 5_000, ...ONCE });
}

/**
 * One order as the server would check it. Asked again only when what is asked about changes; an answer for another
 * price is never shown in its place (no placeholder), because the refusal it carries is for that price alone.
 */
export function useOrderTicket(query: TicketQuery | null) {
  return useQuery({ queryKey: query === null ? [...previewOrderKeys.all, "ticket", "none"] : previewOrderKeys.ticket(query), queryFn: () => f.ticket(query as TicketQuery), enabled: query !== null, staleTime: 5_000, gcTime: 30_000, ...ONCE });
}

/** Puts `order` where it belongs in a list already read; the list is read again right after, and this only spares a blank moment. */
function withOrder(list: PreviewOrderList | undefined, order: PreviewOrder): PreviewOrderList | undefined {
  if (list === undefined) return undefined;
  return { ...list, items: list.items.some((o) => o.id === order.id) ? list.items.map((o) => (o.id === order.id ? order : o)) : [order, ...list.items] };
}

/**
 * A request that is sent when it is made, or fails: never held back for a network that is away and sent when it
 * returns, which for an order could be minutes later at a price that is no longer the market's.
 */
const NOW_OR_NEVER = { networkMode: "always" } as const;

/**
 * Send one order, for real money. Whatever comes back, the list and the account are read again: a refusal may still
 * have left a row. The request's name is given up only once the order is answered AND no longer in doubt: an order
 * the server answers as sent or not confirmed may still come to exist, so the same order typed again is still the
 * same request (answered with that order), not a second one. It is given up here and not in the screen's own
 * callback, which does not run when the screen has gone by the time the answer comes.
 */
export function usePlaceOrder() {
  const qc = useQueryClient();
  return useMutation({
    ...NOW_OR_NEVER,
    mutationFn: (order: PlaceOrder) => f.place(order),
    onSuccess: ({ order }, sent) => {
      if (order.state !== "sent" && order.state !== "unconfirmed") forgetRequestName(orderRequestOf(sent));
      qc.setQueryData<PreviewOrderList>(previewOrderKeys.list, (prev) => withOrder(prev, order));
    },
    onSettled: (_order, _error, sent) => {
      void qc.invalidateQueries({ queryKey: previewOrderKeys.list });
      void qc.invalidateQueries({ queryKey: [...previewOrderKeys.all, "ticket"] }); // the day's count moved
      void qc.invalidateQueries({ queryKey: queryKeys.accountSnapshot(sent.accountId) });
    },
  });
}

/** Check, cancel, settle or send again one order. A refusal often means the order is not what this screen last read, so the list is read again either way. */
export function useOrderStep() {
  const qc = useQueryClient();
  return useMutation({
    ...NOW_OR_NEVER,
    mutationFn: ({ id, step, confirm }: { id: string; step: OrderStep; confirm?: string | undefined }) => f.step(id, step, confirm),
    onSuccess: (order) => {
      qc.setQueryData<PreviewOrderList>(previewOrderKeys.list, (prev) => withOrder(prev, order));
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: previewOrderKeys.list });
    },
  });
}
