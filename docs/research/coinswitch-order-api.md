# CoinSwitch options: what is known about its order API

Written 28 Dec 2026, before any order code exists for CoinSwitch. It gathers what an order path for this exchange has to be designed against, and marks every fact with where it comes from. Nothing here was tried by placing, changing or cancelling an order.

## Sources, and how far each can be trusted

| Mark | Source | What it is |
|---|---|---|
| **[PDF]** | "DMA Endpoints", sent by CoinSwitch API support on 16 Dec 2026 | A table: each CoinSwitch path under `https://dma.coinswitch.co` beside the Bybit v5 documentation page that describes it |
| **[wrapper]** | "dma wrapper", a Python sample sent with it | How a request is signed, and nine order and position calls, a funds transfer and a socket signature. Read only: its `main()` sets leverage to 100, transfers funds and buys at market, so it is never run |
| **[Bybit]** | Bybit's v5 documentation, 22 pages fetched 27 Dec 2026 | What each call takes and answers, by Bybit's own account. CoinSwitch stands between HapieCoin and Bybit, so each statement is what to expect, not what CoinSwitch was seen to do |
| **[run]** | The owner's read-only run of 20 Dec 2026 (19 GET requests, the owner's key, never seen by the build thread) | What CoinSwitch answered that day. The run's output is not in the repository; these lines are as they were noted then |
| **[terms]** | `https://api-trading.coinswitch.co/resources/terms`, last updated 7 May 2026, fetched 27 Dec 2026 | CoinSwitch PRO API Trading terms |

## How a request is signed [wrapper]

- **Signature:** Ed25519, with the API secret as a hex key. The signed text is the method, then the path, then the time: `METHOD + path + epoch`. For a GET with parameters the path carries its query string, decoded.
- **A POST body is not part of the signed text** in the sample. Whether CoinSwitch checks the body some other way is not known.
- **Headers:** `X-AUTH-SIGNATURE`, `X-AUTH-APIKEY`, `X-AUTH-EPOCH`.
- **Time:** the sample sends whole seconds. The run of 20 Dec was answered with milliseconds **[run]**. Which CoinSwitch requires, and how old a request may be, is not known.
- **The market calls need a signature too.** The PDF calls them public; unsigned, they answered 401 **[run]**.

## The calls [PDF]

All under `https://dma.coinswitch.co`. Options use `category=option` **[run]**. The PDF names a method for the funds transfer only; the others below are from Bybit's pages.

| For | Path | Bybit page |
|---|---|---|
| Place an order | `POST /v5/order/create` | order/create-order |
| Change an order | `POST /v5/order/amend` | order/amend-order |
| Cancel an order | `POST /v5/order/cancel` | order/cancel-order |
| Cancel all | `POST /v5/order/cancel-all` | order/cancel-all |
| Open orders, and recent closed ones | `GET /v5/order/realtime` | order/open-order |
| Order history | `GET /v5/order/history` | order/order-list |
| Fills | `GET /v5/execution/list` | order/execution |
| Positions | `GET /v5/position/list` | position |
| Balance | `GET /v5/account/wallet-balance` | account/wallet-balance |
| Fee rate | `GET /v5/account/fee-rate` | account/fee-rate |
| Settled options | `GET /v5/asset/delivery-record` | asset/delivery |
| Settlement price | `GET /v5/market/delivery-price` | market/delivery-price |
| Instruments, tickers, order book | `GET /v5/market/…` | market/* |
| A signature for Bybit's socket | `GET /dma/api/v1/socket/signature` | ws/connect |
| Move funds | `POST /dma/api/v1/funds/transfer` | CoinSwitch's own |

Batch place, amend and cancel, leverage, margin mode, position mode and market-maker protection are in the PDF too. HapieCoin has no use for them in a first order path.

**`funds/transfer` moves real money** and, by CoinSwitch's email, an account's first call to it is what admits the account to options. HapieCoin does not call it (decided with the six-step plan). How a customer's account is admitted without it is not known.

## What Bybit's pages say about an options order [Bybit]

### Placing
- **A client order id is required for options**, and unique: "Options orderLinkId rules: required param". It is at most 36 characters of letters, digits, dashes and underscores. For how long it must stay unique is not stated.
- **HapieCoin's own ids fit.** An entry is `hc-<leg id>-<attempt>`, an exit `hc-<leg id>-x<attempt>`, about 22 characters of the allowed kind (`apps/api/src/routes/live-exec.ts`, `newId` in `apps/api/src/routes/shared.ts`); a close from the positions list is `hc-pos-<product id>-<10 characters>` (`apps/api/src/routes/live.ts`). All are within 36.
- **The answer to a placement is an acknowledgement, not the order.** It carries the order id and the client order id only: "This request is asynchronous so please use the websocket to confirm the order status."
- **A market order becomes an immediate-or-cancel limit:** "Bybit trading engine will convert the market order into an IOC limit order for matching", and "If there are no orderbook entries within price slippage limit, the order will not be executed."
- **Time in force:** "Market order will always use IOC"; "If not passed, GTC is used by default".
- **Size** is given as `qty`. Whether that is contracts or coin is not stated for options; the instruments seen on 20 Dec have lot steps of 0.01 BTC, 0.1 ETH and 0.1 XAUT **[run]**.
- **Reduce-only** is "Valid for linear, inverse & option". What happens to a reduce-only order that would add to a position is not stated; the only trace is a cancel reason, `CancelByReduceOnly`.
- **Open orders:** "Option: a maximum of 50 open orders in the coin dimension by default."
- **A price by volatility:** an option order may carry `orderIv`, which outranks `price`.

### A second order under the same client order id
- Error 110072, "OrderLinkedID is duplicate". A reject reason `EC_DuplicatedClOrdID` exists as well.
- Whether the refusal comes at once or as a later rejected order is not stated.

### Finding an order
- **By id or client order id:** `GET /v5/order/realtime`. For options only `category` is required. It holds open orders and "recent 500 closed status (Cancelled, Filled) orders".
- **That list is not durable:** "If the Bybit service is restarted due to an update, this part of the data will be cleared and accumulated again".
- **The history** (`/v5/order/history`) covers two years; beyond seven days it "supports querying orders which have fills only". A query spans seven days at most. A page holds 1 to 50 rows, default 20, with a cursor.
- **The history can lag:** "the data returned from this endpoint may delay."
- **Cancelled and rejected orders are hidden by default and short-lived:** "Starting December 3, 2026, omitting orderStatus excludes Cancelled, Rejected, and Deactivated orders from the results", and such orders "are available only for the past 24 hours".
- **Asking for cancelled ones hides part fills:** "Including Cancelled in orderStatus excludes partially filled orders." The page goes on: "To retrieve partially filled orders, omit orderStatus or query by orderId or orderLinkId." Whether a query by client order id alone still returns an order that was cancelled with nothing filled is not stated.

### Order states
- `New`, `PartiallyFilled`, `Filled`, `Cancelled`, `Rejected`; `Untriggered`, `Triggered` and `Deactivated` belong to conditional orders.
- **A cancelled order can have filled in part:** for derivatives "orders with this status may have an executed qty". `PartiallyFilledCanceled` is "Only spot".
- Filled size is `cumExecQty`, the average price `avgPrice` (empty when there is none), the fee `cumExecFee`. Their units for options are not stated.

### Cancel and change
- Cancel needs `category`, `symbol` and the order id or the client order id. It is an acknowledgement too.
- A change can set `qty`, `price` or `orderIv`, on an order that is unfilled or filled in part.
- Error 30035: "Option: Too fast to cancel, Try it later".

### Fills, positions, settlement
- **Fills** (`/v5/execution/list`): price, size, fee, fee rate, maker or taker, time, and for options the volatility and the underlying price. A query that names neither an order nor a symbol answers for BTC only: "For type option, default value is BTC".
- **Indian tax on a fill:** an `extraFees` field is "returned only for kyc=Indian user", with a `GST` kind.
- **Positions:** a side and a size, "Position size, always positive". A short option is `Sell` with a positive size. With no `baseCoin` every option position is returned, a page at a time (20 by default).
- **Settlement:** the delivery record carries the delivery price, the strike, the fee and the realised result. The delivery-price call, without a symbol, lists only options "which are DELIVERING (UTC 8 - UTC 12)", and its `settleCoin` defaults to USDC and its `baseCoin` to BTC, so USDT and the coin must be named.

### Socket
- The private socket is authenticated after connecting, with a signature over `GET/realtime` and an expiry. CoinSwitch issues that signature from its own call, and its PDF points to Bybit's connect page, which gives `wss://stream.bybit.com/v5/private` **[PDF]**. CoinSwitch states no address of its own, and whether Bybit's takes CoinSwitch's signature was not tried.
- Topics exist per kind (`order.option`, `execution.option`, `position.option`). A ping is recommended every 20 seconds.

### Limits and errors
- **Rate:** create, change and cancel between 10 and 20 a second each (the page's table gives both figures across its product columns), the order, fill, position and balance reads 50 a second, the fee rate 5, "per second per UID". Whether a CoinSwitch customer has a UID of their own at Bybit is not known.
- **Clock:** a request's time must satisfy "server_time - recv_window <= timestamp < server_time + 1000", five seconds by default. That is Bybit's rule; CoinSwitch signs differently (above).
- **Errors to expect:** 110004, 110007, 110012, 110044 (not enough balance or margin); 110072 (repeated client order id); 110001 (no such order); 110003 (price out of range); 110017 (size rounds to zero); 110063 (settlement in progress); 10006 (too many requests).

## What CoinSwitch itself answered on 20 Dec 2026 [run]

- Instruments and tickers for `category=option` matched Bybit's public list symbol for symbol: BTC, ETH, SOL and XAUT, all quoted and settled in USDT, expiring at 08:00 UTC. **Bybit's option pages name BTC, ETH and SOL only; XAUT is listed but nowhere documented.**
- Tick size on BTC and ETH is stepped by price.
- The account is `UNIFIED` with `REGULAR_MARGIN`.
- The fee-rate call gave taker 0.0001 and maker 0.000075 for BTC options. What CoinSwitch charges on top is not known.
- Positions, open orders, order history, fills and the delivery record each answered with an empty list. **So the shape of a real row was never seen.**
- The wallet's coin list was empty.

## What is not known

- **Anything about a write.** No order was placed, changed or cancelled through CoinSwitch.
- **Whether CoinSwitch behaves as Bybit's pages say** for the calls it passes on: the refusal of a repeated client order id, the hidden cancelled orders, the 500-order list.
- **What a customer needs before an order is taken:** admission to options, an IP on the key's list, a funded options wallet.
- **Fees in full:** CoinSwitch's own charge, any cap, GST.
- **Margin for a sold option**, and what the balance call shows once the wallet is funded.
- **A test environment.** None is documented, so a first order can only be a real one at the smallest size.
- **Whether Bybit's socket address takes CoinSwitch's signature**, and whether one signature serves a long connection.
- **Rate limits** as CoinSwitch applies them.

## What an order path has to carry that Delta's does not

These follow from the facts above. They are what a design must answer, not decisions.

| On Delta today | On CoinSwitch |
|---|---|
| A numeric order id, a numeric product id | A text order id; orders are placed by symbol |
| A whole number of contracts | A decimal size in steps of the lot (0.01 BTC seen **[run]**; the unit of `qty` is not stated) |
| The answer to a placement is the order, with its state and fill | The answer says only that the request was taken; every order is unconfirmed until it is read back |
| A client order id is optional at the exchange | Required, at most 36 characters; HapieCoin's fit |
| A lost order is looked up in open orders, then in a history that listed a filled order three months old (ADR-177) | The quick list holds 500 closed orders and can be wiped; the history hides cancelled and rejected orders unless asked, keeps them 24 hours, and may lag. "Not listed" is weaker evidence |
| A market order is booked from the answer to its placement | A market order is an immediate-or-cancel limit: it can end `Cancelled` with a part filled, and is known only when read back |
| A short position has a negative size (`apps/api/src/routes/live.ts` reads the sign) | A side and a positive size |
| A testnet | None documented |
| Signing: HMAC over method, time, path, query and body | Ed25519 over method, path and time; the body is not signed in the sample |

Two things may work in HapieCoin's favour, each with a condition that is not settled. A repeated client order id is refused, which would keep a Retry under the same id from doubling an order: but for how long an id stays taken, and whether the refusal comes at once, is not stated. And one call finds an order by its client order id: but the quick list it reads can be wiped, after which a closed order is found only in the history. Both also depend on CoinSwitch passing Bybit's behaviour on unchanged.

## What the terms say [terms]

- **4.1:** the API is given "on a limited, personal, non-exclusive, non-transferable and non-sublicensable basis".
- **4.3:** "You shall never share or disclose the Key to any other person or party"; the key "may be immediately revoked or terminated by the Company".
- **4.4 (4):** "not modify, adapt, incorporate into or with other platforms, websites, or create a derivative work of any part of the API".
- **6.1, 6.2:** a "Creator" programme is the one stated exception for sharing a key; interest is registered "in writing on api@coinswitch.co".
- No clause names a platform to which each customer connects a key of their own. Read against 4.3, a customer who gives HapieCoin a key shares it with another party. That reading is the build thread's, not a lawyer's.
- **The owner's own key on the owner's own account is within "personal".** Linking it, reading its balance and positions, and placing the smallest order with it do not wait for CoinSwitch's answer; customers do.

## What HapieCoin sends CoinSwitch (added 30 Dec 2026, ADR-179)

- **Two reads, with a trader's own key, and nothing else:** `GET /v5/account/wallet-balance?accountType=UNIFIED` and `GET /v5/position/list?category=option&limit=200`. The reader (`packages/venues/src/coinswitch/account.ts`) has no way to send another method or another address.
- **Signed as above, with the time in milliseconds.** A value is percent-encoded in the address and signed as it is, which is what the sample's `urlencode` and `unquote_plus` come to.
- **Only where a server names CoinSwitch in `ACCOUNT_READ_VENUES`,** and, while CoinSwitch is a preview, only for an admin. Prices still come from Bybit's public feed with no key.
- **Still not seen:** a balance row or a position row of a real account, CoinSwitch's answer to a refused key beyond its status, its rate limits (GAPS #212).

## What HapieCoin reads of orders and fills (added 31 Dec 2026, ADR-180)

- **Three more reads, still nothing else:** `GET /v5/order/realtime?category=option&limit=50` (open orders, read to their end), the same with `openOnly=1` (the latest closed orders of the quick list), `GET /v5/order/history?category=option&limit=50`, and `GET /v5/execution/list?category=option&baseCoin=<coin>&limit=50` for BTC, ETH, SOL and XAUT.
- **From Bybit's pages, re-read 31 Dec 2026:** `openOnly=0` lists open orders, `openOnly=1` the recent closed ones, at most 500, emptied when Bybit restarts; an option order's fee is `cumExecFee`; the history adds `optionTaxMarkupFee`, "returned when a tax markup fee is recorded"; a fill's `extraFees` is "returned only for kyc=Indian user" or some spot orders, with no form given; fills asked for no coin answer for BTC; the order lists page at 50, the fills at 100.
- **Still not seen:** any of these rows from a real account.

## What HapieCoin would send for an order (added 1 Jan 2027, ADR-181)

Built and switched off: nothing below has been sent to CoinSwitch.

- **Two writes and no other:** `POST /v5/order/create` and `POST /v5/order/cancel`, from one module (`packages/venues/src/coinswitch/orders.ts`) that is apart from the reader.
- **A placement's body:** `category: "option"`, `symbol`, `side` (`Buy` or `Sell`), `orderType: "Limit"`, `qty` and `price` as decimal texts, `timeInForce: "GTC"`, `orderLinkId` (HapieCoin's own id, `hc_` and twelve characters), `reduceOnly`. **A cancel's body:** `category`, `symbol`, `orderLinkId`.
- **Signed as the sample signs a POST:** Ed25519 over `POST` + the path + the time in milliseconds. The body is not part of the signature (GAPS #215 b).
- **Read back by the id, in four reads:** the open orders by `symbol` and `orderLinkId`; the recent closed ones, the same with `openOnly=1` (an order that fills at once is never among the open ones); the history by `symbol` and `orderLinkId`; the history of the symbol asked for `orderStatus=Cancelled,Rejected,Deactivated` (which the history leaves out by default). The order is the first row under the id that is not a rejected one; a rejected row is believed only when all four answered, because a repeat of an order can be listed as a rejected order beside it; it is absent only when all four answered and none held it. A row that names no id, in a list asked by the id, is taken as possibly the order ("could not be read"), never as another order.
- **How an answer is read:** only what is known to be a refusal of that request is one: 401, 403, and the codes Bybit documents as a refusal. For a placement: 10001, 10002, 10004, 10006, 110003, 110004, 110007, 110012, 110017, 110044, 110063, 110072, 110094 (110072 says the id is already held). For a cancel: 10001, 10002, 10004, 10006, 30035, 110001. Everything else is "may have been carried out": no answer, any other status, something that is not JSON, an unknown form, Bybit's server-error code 10016 and every code not in that list.
- **The saved recording** (`apps/api/src/test-support/golden/coinswitch-orders.json`) holds every request of one scripted run. The script answers as Bybit's pages say.
- **Still not seen:** CoinSwitch's answer to any write.
