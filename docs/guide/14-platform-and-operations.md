# Platform and operations

Part of the [HapieCoin feature guide](README.md). 22 traced features on 14 screens; 22 built and tested, 0 still mock-only (listed in the backlog).

## What it does

Not screens but guarantees: request body limits and per-route rate limits on the order routes, one API replica running the background jobs and one gateway feeding, the venue port that lets a second exchange be added without touching the apps (Deribit is wired data-only), error tracking through a Sentry-protocol sink with browser errors relayed through the API, and Prometheus-style metrics on the API and the gateway behind a token.

## Try it

1. `GET /healthz` on the API and the gateway; `GET /metrics` with the bearer token; trigger a browser error (the error screen offers a report).
2. Switch venue in the header to Deribit (data-only) and back.

## Every feature, in detail

Each row is one traced feature from the build spec: the id, what it is, how it behaves (the acceptance rule the tests check), and how it is tested. Status "mock-only" means the screen exists but the data feed behind it is not connected yet.

### API · chain history · `/desk`

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-140 | End-of-day option chains reconstructed from the venue's public candle history for a year back, so the backtest reaches before the first recorded day | chain-eod-history.ts runs as a leader job (ADR-062) when CHAIN_HISTORY_DAYS is not 0 (default 365): for every expiry date from today plus 100 days back to the horizon it finds the strikes Delta listed by probing the calls nearest the money out to eight grid steps each side, then walking the strike grid (BTC 200, ETH 10) over the spot range of the expiry's life and outward until eight consecutive strikes have no candles (a strike whose call has none is unlisted, its put is not asked for), takes each option's mark at the settlement hour from the hourly MARK candles (the close of the bar ending at the hour, else the open of the bar starting at it, kept as the venue's decimal string), and writes chain_eod rows with source = candles and no mark IV, never on a day the snapshotter recorded, never on the expiry's own settlement day and never before the day's settlement bar has closed; the live recorder counts only recorded rows when deciding a day is done and replaces a reconstructed row with its own (the day reads as mixed); one row per expiry in chain_eod_backfill makes a restarted job resume, a scan on or after the expiry date stands for good, an open expiry is rescanned after a week, a past date without a strike or a symbol failing three attempts is retried next run and a failed run repeats after ten minutes; requests are spaced 270 ms apart; the Backtest coverage line says how many days are reconstructed; XAUT and Deribit are not reconstructed | built | unit (api + pricing + web) |

### API · hardening

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-114 | Every request body bounded | A 1 MB cap (env API_BODY_LIMIT_BYTES) on every request body, applied before the auth handler, the guards and the validators; over the cap the API answers 413 PAYLOAD_TOO_LARGE in the error envelope; the banner image upload keeps its own 5 MB limit | built | unit (api) |
| HC-SH-115 | Order-route budget per user | The live placement, retry, batch and positions-exit routes accept 20 requests per minute per signed-in user (env ORDER_RATE_MAX_PER_MIN) on top of the global 300 per minute per IP; the 21st answers 429 ORDER_RATE_LIMITED with Retry-After before the executor runs; X-Order-RateLimit-* headers carry the budget | built | unit (api) |

### API · replicas

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-116 | Background jobs run in one API replica | The reconciler, IV snapshotter (+ alerts) and Telegram linker start only in the replica holding the Redis lease hapiecoin:leader:api-jobs (API_JOBS_ROLE leader / always / off, LEADER_TTL_MS); a standby replica takes over within the lease; /healthz reports jobs { role, active } | built | unit (api) |

### Gateway · replicas

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-117 | One venue feed across several gateways | The gateway holding the feed lease runs the Delta socket and publishes; followers register their clients' topics in a Redis hash so the leader watches them, serve first snapshots from the store the leader writes and live frames from the fan-out; takeover within LEADER_TTL_MS; GATEWAY_ROLE auto / follower; /healthz role, /metrics hapiecoin_gateway_leader | built | unit (gateway) |

### Venues · port

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-118 | One venue port in front of Delta India | The API and the gateway take their REST, trading and market-data clients, the schema mapping, lot-size defaults, seed fees and the venue id from getVenue(DEFAULT_VENUE) in @hapiecoin/venues; DELTA_INDIA carries the contract specs (0.001 BTC / 0.01 ETH / 0.001 XAUT, ticks 0.1 / 0.01 / 0.01, settlement 12:00 UTC, XAUT 16:00, USD), the symbol codec, fee defaults 0.05 / 18 / 10 and capability flags; an unknown venue or a missing trading client is a typed error | built | unit (venues) |

### Venues · port (web)

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-119 | The web client asks the venue port, never Delta | @hapiecoin/venues/core is the browser-safe part of the port (no client factory, no node:crypto); the web client formats and parses symbols through the codec (venueSymbol, parseVenueSymbol), takes lot defaults from defaultLotSizes, the settlement hour from the venue calendar and the venue id from DEFAULT_VENUE; an impossible calendar date in an exchange position symbol is refused | built | unit (web) |

### Venues · column

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-120 | Every strategy, exchange, alert and history row names its venue | Migration 0016 adds venue (default delta_india) to strategies, brokers, alerts, iv_snapshots and instrument_marks; Strategy / Alert / Broker / IvHistory / MarkHistory carry venue; a P&L alert takes its strategy's venue; history reads and the market routes are scoped to a venue (?venue=, unknown is 400); paper start and live placement refuse an exchange of another venue with a 409; the web client sends its venue on create and the workbench sizes lots by the strategy's venue | built | unit (api) |

### Venues · Deribit (data-only)

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-122 | Deribit BTC and ETH option chains behind the venue port, data-only | packages/venues gains a Deribit adapter (public REST and JSON-RPC socket, no key): inverse coin contracts are converted to USD per underlying unit with the index at the adapter, greeks pass through, names round-trip, settlement 08:00 UTC; VENUES lists deribit; the gateway opens one session per venue in GATEWAY_VENUES and routes chain:deribit:* topics to it (healthz feed.venues); the API accepts Deribit exchanges and paper strategies but refuses API keys and live orders for a data-only venue with a 409 | built | unit (venues) |

### Venues · preview switch

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-149 | A venue still being built is hidden and refused unless it is named; no venue is left to another venue's settings | A venue marked preview in the port is offered only where it is named: the header chip lists it only when the build names it (NEXT_PUBLIC_PREVIEW_VENUES), a remembered workspace or a shared link on it opens the default venue or is refused, and the API refuses a new strategy, exchange or alert on it unless API_VENUES lists it. The gateway has one set of endpoints per venue and throws for a venue it has none for. No venue is a preview today, so nothing changes for a user | built | unit (Vitest) |

### Venues · CoinSwitch (preview)

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-150 | CoinSwitch BTC, ETH and XAUT option chains behind the venue port, a preview, data-only venue read from Bybit's public market data | Hidden unless the gateway, the API and the web build name it. Named, the header has a CoinSwitch button whose tooltip says it is a preview, data-only, and that its prices come from Bybit's public market data, in USDT. Chains, expiries, strikes, marks, IV and the venue's greeks come from Bybit's public REST and its option stream; the spot from the index on every ticker, or the perpetual's on a second stream when no chain is open. No key is used, no order can be built for it, and Autopilot, proposals and playbook records leave it out | built | unit (Vitest) |
| HC-SH-152 | A venue whose figures are not in US dollars names its currency: a USDT tag beside the header price, on its cards and in the trade dialog | The app shows every figure with "$" or in rupees. On a venue that quotes and settles in USDT a small USDT tag sits beside the header price, on each paper and live card and under the trade dialog's fee estimate; its tooltip says the figures are in USDT, shown at 1 USDT = 1 USD and in rupees at the dollar rate. A venue quoted in US dollars shows no tag | built | unit (Vitest) |
| HC-SH-153 | The currency tag beside a rupee amount reads "from USDT" | With rupees as the display currency a figure of a USDT exchange is shown in rupees, so the tag beside it on a card and in the trade dialog reads "from USDT" and its tooltip says the amount was converted (1 USDT = 1 USD, then the dollar rate). Beside a dollar figure, and beside the header price, which is never converted, it stays "USDT". An exchange quoted in US dollars shows no tag in either currency | built | unit (Vitest) |
| HC-SH-154 | A CoinSwitch key can be connected to read the account, by an admin only while CoinSwitch is a preview | Where the server names CoinSwitch for account reads, an admin can connect a CoinSwitch API key. The key is checked with one signed read of the balance before it is saved, and is stored encrypted like any exchange key; a key or secret of the wrong form is refused before anything is sent. For everyone else, and on a server that does not name CoinSwitch, connecting a key is refused exactly as before: CoinSwitch is data-only. No customer's key is accepted until CoinSwitch is opened to customers, which is the owner's decision | built | unit (api, venues) |
| HC-SH-155 | A key that only reads an account is listed apart from the keys that trade | The list every trading screen reads to know whether an exchange is connected holds only keys that can trade. A key connected to read a CoinSwitch account is in a list of its own, with its exchange named, so no screen that reads the server's list takes it for a connected Delta account. The dialog that connects such a key (HC-SH-156) keeps it out of the browser's own copy of that list as well. A Delta key is listed and checked as it always was | built | unit (api, schema) |
| HC-SH-156 | API Settings speaks of CoinSwitch and of reading when a CoinSwitch exchange is picked | Opened from CoinSwitch by a user who may connect a key there, API Settings is about CoinSwitch: the key is for reading the balance and the open positions and HapieCoin places no orders on CoinSwitch, the secret is 64 characters, the IP address goes on the key's list at CoinSwitch. A connected key is listed as read only, with Disconnect. Such a key never counts as a connected trading exchange anywhere in the workspace. A user who may not connect one sees one sentence in place of the form, and the trade dialog's reason for no live orders speaks of a key only to a user who may connect one. With a Delta exchange picked the dialog is the one it was | built | unit (Vitest) |
| HC-SH-157 | A key connected to read a CoinSwitch account is used for an order only after its owner agrees for that key | A CoinSwitch key was connected under words that say it only reads the account. Before it is used to place or cancel an order its owner agrees to exactly that, for that one key, with the typed word and, where it is on, the authenticator code; the sentence agreed to is recorded. The agreement belongs to the key as it was connected: the same label connected again is a new key with no agreement. It can be withdrawn, but not while an order sent through the key may still be open, and such a key can be neither removed nor connected again, since the order could then not be read or cancelled from HapieCoin, or would be read with a key of another account. Checking an order needs no agreement; cancelling one does | built | unit (api, schema) |
| HC-SH-158 | The CoinSwitch account card says whether a key may place orders, and everything that can send one carries a REAL MONEY mark | Where the server says this user could place single orders on CoinSwitch (an admin, on a server whose setting names the exchange), the account card says whether the picked key may be used for them. Not agreed: 'read only', the sentence 'HapieCoin places no orders on CoinSwitch with this key', one line and a button that opens the agreement: the server's sentence shown whole, the typed word LIVE and, where it is on, the authenticator code. Agreed: 'read only' gives way to a red REAL MONEY mark, the card says an order is sent only when one is placed and that CoinSwitch has no test environment, and Withdraw stands beside it. While the agreement is being read, or could not be, the card claims neither and offers no ticket. The mark is on the card, the ticket, the list and both dialogs; and there the words beside them follow: API Settings calls the key 'reads the account' and says orders are placed only with a key agreed to on the Live tab, and the Live tab says 'no strategy trading on CoinSwitch'. A key list that cannot be read again leaves the card as it was, with the error above it. Everywhere else (Delta, Deribit, anyone but an admin, a server that names no exchange) the card, the Live tab and API Settings say what they said and nothing about orders is asked. | built | unit (api, web) |

### Venues · API per venue

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-125 | The API trades, values and settles each strategy on its own venue: trading client per broker venue, lot defaults per strategy venue, market-data jobs per venue | apps/api/src/venues.ts builds the venue clients from the port: a trading client for every venue that trades (deps.tradingFor; a data-only venue has none) and, for every venue in API_VENUES (default delta_india; DERIBIT_REST_URL), a public REST client, an IV snapshotter source, a settlement spot and a rules tick; lotSizeFor takes the strategy's venue (Settings lots on Delta India, the venue's listed lot elsewhere); the rules tick is read once per venue and asset and a venue the API does not read leaves its rules waiting; the positions payload names the account's venue | built | unit (api) |

### Shared chrome · Error screen · browser error report

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-132 | A page error is reported and the trader sees a reference, Try again and Reload; uncaught browser errors are reported once a minute per message | app/error.tsx (and global-error.tsx for the root layout): 'Something broke on our side. It has been reported.', a reference (the tracker's event id, else Next's digest), Try again (the boundary reset) and Reload, and the plain sentence that a page error cannot change strategies or orders on the exchange. The shell mounts window error + unhandledrejection listeners once; reports go to POST /v1/client-errors (message, name, stack ≤ 4000, path, kind), one per message per minute; a failed report is swallowed | built | unit (api + web) |

### Ops · API /metrics and the error sink

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-133 | Error tracking for the API and the gateway through one DSN, and Prometheus request metrics on the API | ERROR_SINK_DSN (Sentry envelope protocol; no SDK) turns on an in-process sink that posts scrubbed events (tags, extra, path query redacted; no body, cookie or authorization; user id only) with a 3 s timeout and a 60-a-minute cap; every error-level log line is the capture seam (pino hook in the API, the gateway logger's error level), so 500s, job failures, feed faults and process-level faults reach the tracker once. GET /metrics on the API: requests by method, route pattern and status, a latency histogram per route, errors by kind, sink counts, jobs active, uptime, process memory; METRICS_TOKEN guards it with a bearer like the gateway | built | unit (api + gateway) |

### Ops · Visual regression gate · `/desk`

| ID | Feature | How it behaves | Status | Tested by |
|---|---|---|---|---|
| HC-SH-139 | Every picture of the visual suite (both themes) and of the guide captures is compared against a committed Linux baseline within a tolerance, so a layout break fails CI | apps/web/playwright.visual.config.ts runs visual.spec.ts and guide.spec.ts on their own mock stack pinned to VISUAL_NOW (2026-09-08T10:00:00Z: the mock API's clock starts there, the fake gateway serves the recording as recorded and never ticks) and every page's clock is pinned to the same instant with the Next dev overlay hidden (e2e/shot.ts preparePage); shot() saves the capture under e2e/__screenshots__ as before and, with E2E_PIXELS=1, asserts toHaveScreenshot against e2e/__baselines__/<name>-chromium-linux.png (at most 150 pixels, animations disabled, caret hidden, no retries, the network and the toasts waited out, two minute stamps masked, the Next dev overlay hidden, the page taken from its left edge); the visual web server has its own build folder (NEXT_DIST_DIR=.next-visual), so it runs beside a developer's `pnpm dev`; the baselines come from the 'baseline' job in .github/workflows/ci.yml (by hand or on a baseline/ branch: write, then compare a second run, upload); the PR job compares every picture against them and are reviewed in the PR that commits them; a laptop run compares against its own gitignored win32 pictures | built | e2e (visual) |

