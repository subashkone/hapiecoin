# Delta Exchange India: the order-history call, as the testnet answers it

**Checked 27 Dec 2026** on the testnet (`https://cdn-ind.testnet.deltaex.org`), read-only, with a read-only testnet key the owner made for the sub-account HapieCoin trades on. ADR-177; it settles most of GAPS #210 (a).

**Why.** The order sync looks an order whose answer was lost up in `GET /v2/orders/history` (ADR-176). That lookup was built from Delta's page and proven against a scripted exchange only. This sheet records what the testnet itself answers.

**How.** `pnpm --filter @hapiecoin/venues check:delta-history` (`packages/venues/scripts/check-delta-order-history.ts`). Fourteen signed GET requests in this run, through a transport that refuses any method but GET and any host but the testnet's. No order was placed, changed or cancelled. The key was typed at a prompt that does not echo; it is not in the report, the repository or any chat.

**Not the production exchange.** Everything below is the testnet. That production answers alike is assumed, not seen.

**One run, one account, one order.** The lookup was tried on a single order, three months old. The tool was tightened after the run (ADR-177, Review); where the run's report cannot support a statement, the sheet says so.

## What was asked, and what came back

| Question | Answer on the testnet |
|---|---|
| Is `GET /v2/orders/history` served? | Yes: HTTP 200, `success: true`. |
| Does it need a product filter? | No. Without `product_ids` it listed 30 closed orders, on one page with no cursor after it. |
| Does a filled order carry its client order id? | Yes. 17 of the 30 rows carried one, each of them given by HapieCoin (`hc-…`). The other 13 had none. HapieCoin gives every order one, so by inference those were not placed by it; a row that had lost its id would look the same. |
| Is a filled MARKET order listed? | Yes: a HapieCoin exit (`market_order`, 100 contracts, state `closed`, average fill price 0.5, created 27 Sep 2026). |
| Does the order sync's own request list it? (`product_ids=<id>&start_time=<10 minutes before the order, microseconds>&page_size=100`) | Yes: one row, that order. |
| What is `start_time`? | A lower bound, in microseconds. A start one second after the order's creation listed nothing. The order was a market order, created and filled within the same moment, so whether the start is held against the creation or the last update was not told apart. Either reading serves the lookup, which starts before the order was sent. |
| What does a start in milliseconds do? | It is not refused. It listed two rows, as many as the product's pages listed with no start at all: a wrong unit reads as a very early time. |
| In what order do rows come? | Newest first, by `created_at`. |
| What is the cursor? | `meta.after`, an opaque text (324 characters when more rows follow). The page it named held a different order. |
| How does the last page say it is the last? | `meta.after` is `null`. That was so also on a last page that came back as full as it was asked for (one row asked, one row came). An empty text was not seen. |
| What else is in `meta`? | `before` and `limit`. |
| Does the client's order schema read the rows? | The schema read the one row `findOrder` matched. For the other rows the tool checked by hand the five fields the schema requires (`id`, `product_id`, `side`, `size`, `state`): none failed. The types of the optional fields were not checked in this run. |
| Which states did rows carry? | `closed`, all 30. |
| `GET /v2/orders/{id}` for an order that has filled? | Answers it, state `closed`. |
| `GET /v2/orders/client_order_id/{id}` for that order? | HTTP 400 `order_not_found`. One observation, for an order three months old. ADR-176 had not built on this call because Delta's page does not say it returns a filled order. |
| The real client's `findOrder` for the known order? | `found`: the same order id, `closed`, average fill price 0.5. |
| The real client's `findOrder` for a made-up client order id? | `absent`. |

A history row carries, among others: `id`, `client_order_id`, `product_id`, `product_symbol`, `side`, `size`, `unfilled_size`, `state`, `average_fill_price`, `limit_price`, `order_type`, `reduce_only`, `time_in_force`, `created_at` (ISO text with microseconds and a `Z`), `updated_at`, `cancellation_reason`, `commission`, `paid_commission`, `margin_mode`, `user_id`.

## What follows for the client

- **Nothing in the order path was changed by this check.**
- **A full last page has no cursor.** The client calls a history page of a hundred rows with no cursor unreadable (`findOrder`, a rule added in the review of ADR-176 for the case that Delta drops the cursor while rows remain). The testnet gave a cursor whenever rows remained and none on a full last page. So that rule guards against something not seen, and it would hold a lost order pending on an account whose closed orders for the product, since the order, number an exact hundred. Answered by ADR-178 (27 Dec 2026): such a page is now read a second time at 99 rows a page, where exactly a hundred rows end on a short page; only a second read that still cannot tell is unreadable.

## What the check could not show

- **Whether the history is served only to a depth, and whether a page of 99 rows is honoured.** The account held thirty closed orders, and the pages asked for were of one row and of five. The second read of ADR-178 rests on both (GAPS #210 a).
- **How soon after a fill the history lists the order.** The order looked up was three months old. The one-minute wait of ADR-176 stands on judgement, not on a measurement.
- **Whether Delta refuses a second order under a client order id it has already filled.** That needs an order.
- **How a cancelled order is listed.** Every row read was `closed`. Whether one of them was a cancelled order listed as `closed` cannot be told from this run: its report did not record a row's `cancellation_reason` or a missing fill price. The tool now records both, and how many closed rows have an unfilled size. The rule "of two orders under one id, the one that is not cancelled counts" reads the state.
- **Creation or last update** as what `start_time` is held against (above). The tool now asks this of an order whose two instants lie two seconds or more apart, when the account has one.
- **The largest page.** No page of 100 or 200 was full: the account had 30 closed orders, the product two.
- **The fills call.** In the day's first run, with a key on the account's Main side, which has never traded, `GET /v2/fills` answered with no rows (that run's report was overwritten by the later one). A fill's shape is still unseen (GAPS #89).
- **Production.**

## Running it again

The command asks for the key and the secret; nothing typed is shown. Use the prompt, not the environment, so the values do not land in a shell's history. The key should be a read-only testnet key made for the account HapieCoin trades on, with this machine's IP on its list. The day's first two runs failed on those two points: a key on an account that has never traded lists nothing, and a key whose list lacks the machine's IP is refused with `ip_not_whitelisted_for_api_key`; the tool now says which. The report goes to the system's temp folder as `hapiecoin-delta-history-check.json`; it names testnet order ids and is not for the repository.
