/**
 * The order port (ADR-181): what HapieCoin needs of an exchange to place one order and know what became of it, in
 * the terms of an exchange that takes orders by symbol, names them by text ids, sizes them in decimals and answers a
 * placement with nothing but "taken". It stands BESIDE Delta Exchange India's trading client (`DeltaTradingClient`),
 * which is not built on it and is not changed by it.
 *
 * Three rules are in the shapes themselves:
 *  - a placement's answer is `accepted`, `refused` or `unknown`, never an order: what became of the order is learnt
 *    only by `find`;
 *  - `find` answers `absent` only when every list it looked in answered and none held the order; a list that could
 *    not be read is `unreadable`, and a caller must not treat that as absent;
 *  - every order carries the caller's own id (`clientOrderId`), and the same id is used when an order is sent again,
 *    so that an order the exchange already holds is refused as a repeat and never doubled.
 */
import type { AccountCredentials, AccountOrder, AccountReaderOptions } from "./account.js";

/** One limit order. The size and the price are decimal texts in the exchange's own units. */
export interface PlaceOrderRequest {
  symbol: string;
  side: "buy" | "sell";
  qty: string;
  price: string;
  /** The caller's own id for the order, unique for ever: letters, digits, dashes and underscores, at most 36. */
  clientOrderId: string;
  /** True for an order that may only make a position smaller. */
  reduceOnly: boolean;
}

export type PlaceOrderAnswer =
  /** The exchange took the request. It says nothing of what became of the order. */
  | { status: "accepted"; venueOrderId: string | null }
  /** The exchange did not take the request. `repeat` is true when it refused because it already holds an order under this id. */
  | { status: "refused"; code: string; message: string; repeat: boolean }
  /** The request may or may not have reached the exchange (a timeout, a broken connection, an answer that could not be read). */
  | { status: "unknown"; reason: string };

export type FindOrderAnswer =
  /** `raw` is the row exactly as the exchange sent it, kept beside the order for later questions. */
  | { status: "found"; order: AccountOrder; raw: unknown }
  | { status: "absent" }
  | { status: "unreadable"; reason: string };

export type CancelOrderAnswer = { status: "accepted" } | { status: "refused"; code: string; message: string } | { status: "unknown"; reason: string };

export interface VenueOrderPort {
  /** Sends one limit order. Never throws: a problem is `refused` or `unknown`. */
  place(creds: AccountCredentials, order: PlaceOrderRequest): Promise<PlaceOrderAnswer>;
  /** Looks an order up by the caller's own id. Never throws. */
  find(creds: AccountCredentials, order: { symbol: string; clientOrderId: string }): Promise<FindOrderAnswer>;
  /** Asks the exchange to cancel an order. Never throws; an accepted cancel is not yet a cancelled order. */
  cancel(creds: AccountCredentials, order: { symbol: string; clientOrderId: string }): Promise<CancelOrderAnswer>;
}

export type OrderPortOptions = AccountReaderOptions;

/** Test double: answers what the test set, in order, and records every call by name, by the end of its key and by what was asked. */
export class FakeOrderPort implements VenueOrderPort {
  readonly calls: string[] = [];
  readonly placed: PlaceOrderRequest[] = [];
  /** Answers served one a call, the last one repeated; a test pushes what it needs. */
  placeAnswers: PlaceOrderAnswer[] = [{ status: "accepted", venueOrderId: "venue-order-1" }];
  findAnswers: FindOrderAnswer[] = [{ status: "absent" }];
  cancelAnswers: CancelOrderAnswer[] = [{ status: "accepted" }];

  private next<T>(answers: T[]): T {
    return (answers.length > 1 ? answers.shift() : answers[0]) as T;
  }

  place(creds: AccountCredentials, order: PlaceOrderRequest): Promise<PlaceOrderAnswer> {
    this.calls.push(`place ${creds.apiKey.slice(-4)} ${order.clientOrderId}`);
    this.placed.push(order);
    return Promise.resolve(this.next(this.placeAnswers));
  }

  find(creds: AccountCredentials, order: { symbol: string; clientOrderId: string }): Promise<FindOrderAnswer> {
    this.calls.push(`find ${creds.apiKey.slice(-4)} ${order.clientOrderId}`);
    return Promise.resolve(this.next(this.findAnswers));
  }

  cancel(creds: AccountCredentials, order: { symbol: string; clientOrderId: string }): Promise<CancelOrderAnswer> {
    this.calls.push(`cancel ${creds.apiKey.slice(-4)} ${order.clientOrderId}`);
    return Promise.resolve(this.next(this.cancelAnswers));
  }
}
