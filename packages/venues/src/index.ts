/**
 * @hapiecoin/venues - venue adapters for HapieCoin market data.
 *
 * Delta Exchange India: REST (products, tickers, candles), WebSocket tickers, chain builder.
 * Binance: spot miniTicker stream (BTC/ETH; XAUT falls back to Delta spot_price).
 */
export type {
  Venue,
  InstrumentKind,
  Instrument,
  Greeks,
  Quote,
  Expiry,
  ChainSide,
  ChainRow,
  ChainSnapshot,
  Candle,
  SpotTick,
} from "./types.js";

export { canonDecimal, numberToDecimal, decimalToNumber, compareDecimal, DecimalFormatError } from "./decimal.js";

export {
  DeltaHttpError,
  DeltaSchemaError,
  DeltaApiError,
  InvalidSymbolError,
  InvalidExpiryError,
  UnknownExpiryError,
  StaleConnectionError,
  VenueWsError,
} from "./errors.js";

export { Emitter } from "./emitter.js";
export type { Listener } from "./emitter.js";

export * as deltaRaw from "./delta/raw.js";
export type {
  RawProduct,
  RawProductsResponse,
  RawTicker,
  RawTickersResponse,
  RawTickerResponse,
  RawCandle,
  RawCandlesResponse,
  RawWsV2Ticker,
  RawWsCompactTicker,
  RawWsCompactTickerEntry,
  RawWsSubscriptions,
} from "./delta/raw.js";

export {
  DEFAULT_SETTLEMENT_HOUR_UTC,
  parseOptionSymbol,
  isOptionSymbol,
  expiryCodeToDate,
  dateToExpiryCode,
  expiryCodeToLabel,
  labelToExpiryCode,
  resolveExpiryCode,
  expirySettlementIso,
  contractTypeToKind,
  toInstrument,
  toGreeks,
  toQuote,
  compactToQuote,
} from "./delta/normalize.js";
export type { ParsedOptionSymbol } from "./delta/normalize.js";

export { buildChain, listExpiries, strikeStep } from "./delta/chain.js";
export type { BuildChainInput, StrikeStepReport } from "./delta/chain.js";

export { DeltaRestClient } from "./delta/rest.js";
export type {
  DeltaRestClientOptions,
  DeltaContractType,
  GetProductsParams,
  GetTickersParams,
  GetCandlesParams,
  CandleResolution,
  FetchLike,
} from "./delta/rest.js";

export { DeltaWsClient, DELTA_HEARTBEAT_TIMEOUT_MS } from "./delta/ws.js";
export type { DeltaWsClientOptions, DeltaWsEvents, DeltaTickerChannel, HeartbeatInfo } from "./delta/ws.js";

export { ReconnectingSocket, backoffDelay, DEFAULT_BACKOFF, WS_OPEN } from "./ws/reconnecting.js";
export type {
  WebSocketLike,
  WebSocketCtor,
  BackoffOptions,
  SocketState,
  CloseInfo,
  ReconnectInfo,
  BaseSocketEvents,
  ReconnectingSocketOptions,
} from "./ws/reconnecting.js";

export {
  BinanceSpotClient,
  BINANCE_STREAM_URL,
  BINANCE_STALE_MS,
  binanceStreamName,
  buildBinanceStreamUrl,
  parseMiniTicker,
  RawMiniTickerFrame,
} from "./binance/spot.js";
export type { BinanceSpotClientOptions, BinanceSpotEvents } from "./binance/spot.js";

export { DeltaMarketData, createDeltaMarketData } from "./delta/market-data.js";
export type { DeltaMarketDataOptions, DeltaMarketDataEvents, MarketDataStatus } from "./delta/market-data.js";
export type { MarketDataEvents, VenueMarketData, VenueMarketDataOptions } from "./market-data.js";
export { JsonHttp, snippet } from "./http.js";
export { VenueApiError, VenueHttpError, VenueSchemaError } from "./errors.js";

// ADR-067: Deribit, data-only
export * as deribitRaw from "./deribit/raw.js";
export { DERIBIT_SETTLEMENT_HOUR_UTC, bookSummaryToQuote, coinToUsd, formatDeribitOption, isDeribitOption, parseDeribitOption, parseDeribitPerpetual, toDeribitInstrument, toDeribitQuote } from "./deribit/normalize.js";
export type { ParsedDeribitOption } from "./deribit/normalize.js";
export { DeribitRestClient } from "./deribit/rest.js";
export type { DeribitRestClientOptions } from "./deribit/rest.js";
export { DERIBIT_HEARTBEAT_INTERVAL_S, DERIBIT_HEARTBEAT_TIMEOUT_MS, DeribitWsClient } from "./deribit/ws.js";
export type { DeribitTickerInterval, DeribitWsClientOptions, DeribitWsEvents } from "./deribit/ws.js";
export { DeribitMarketData, createDeribitMarketData } from "./deribit/market-data.js";
export type { DeribitMarketDataOptions } from "./deribit/market-data.js";

// ADR-170: CoinSwitch options, data-only, read from Bybit's public market data
export * as bybitRaw from "./bybit/raw.js";
export { BYBIT_SETTLEMENT_HOUR_UTC, BYBIT_TRADING, bybitPerpetual, bybitPerpetualId, finestTick, formatBybitOption, isBybitOption, linearToQuote, parseBybitOption, parseBybitPerpetual, restOptionTick, toBybitInstrument, toBybitPerpetual, toBybitQuote, wsOptionTick } from "./bybit/normalize.js";
export type { BybitOptionTick, ParsedBybitOption } from "./bybit/normalize.js";
export { BybitRestClient } from "./bybit/rest.js";
export type { BybitRestClientOptions } from "./bybit/rest.js";
export { BYBIT_HEARTBEAT_TIMEOUT_MS, BYBIT_MAX_TOPICS, BYBIT_PING_MS, BYBIT_TOPICS_PER_REQUEST, BybitWsClient } from "./bybit/ws.js";
export type { BybitWsClientOptions, BybitWsEvents } from "./bybit/ws.js";
export { BybitMarketData, createBybitMarketData, linearStreamOf } from "./bybit/market-data.js";
export type { BybitMarketDataOptions } from "./bybit/market-data.js";

export {
  SCHEMA_VENUE,
  schemaVenueOf,
  SchemaAdapterError,
  isSchemaInstrument,
  latestSpot,
  schemaInstrumentId,
  toSchemaChainRows,
  toSchemaChainSnapshot,
  toSchemaInstrument,
  toSchemaQuote,
} from "./schema-adapter.js";

export { DeltaTradingClientImpl, FakeDeltaTradingClient, ORDER_HISTORY_PAGE_CAP, contractsFor, describeOrderError, fillInstant, futuresMarginUsd, marginThresholdMissing, networkWithoutRedirects, roundToTick, shortOptionMarginUsd, signDeltaRequest } from "./delta/trading.js";
export type {
  DeltaCredentials,
  DeltaTradingClient,
  DeltaTradingClientOptions,
  FindOrderInput,
  FindOrderResult,
  OrderSide,
  OrderState,
  PlaceOrderInput,
  PlaceOrderResult,
  TradingFetch,
  VenueBalance,
  VenueFill,
  FillsPage,
  ListFillsOptions,
  VenueOrder,
  VenuePosition,
  VenueProduct,
  VenueTicker,
} from "./delta/trading.js";


// ADR-063: the venue port; apps look venues up here instead of importing Delta clients directly
export { DEFAULT_VENUE, VENUE_REGISTRY, getVenue, listVenues } from "./port/registry.js";
export { DELTA_INDIA, deltaIndiaRest } from "./port/delta-india-clients.js";
export { DERIBIT, deribitRest } from "./port/deribit-clients.js";
export { COINSWITCH, coinswitchRest } from "./port/coinswitch-clients.js";
export { COINSWITCH_CORE, COINSWITCH_MARKETS, coinswitchMarket } from "./port/coinswitch.js";
export { DERIBIT_CORE, DERIBIT_MARKETS, deribitLabelToExpiryCode, deribitMarket } from "./port/deribit.js";
export { DELTA_INDIA_CORE, DELTA_INDIA_MARKETS, formatDeltaOption, parseDeltaPerpetual } from "./port/delta-india.js";
export { VENUE_CORES, getVenueCore, listVenueCores } from "./port/core.js";
export { UnknownVenueError, VenueCapabilityError, accountReaderOf, orderPortOf, defaultLotSizes, isOffered, marketOf, offeredVenues, ownMarket, parseVenueList, shortLabelOf, tradingClientOf } from "./port/adapter.js";
// ADR-179: the read-only account port and CoinSwitch's reader behind it
export { AccountReadError, FakeAccountReader } from "./port/account.js";
export type { AccountActivity, AccountActivityGap, AccountFill, AccountOrder, AccountBalances, AccountCoinBalance, AccountCredentials, AccountPosition, AccountReadFailure, AccountReaderOptions, AccountVerifyCode, AccountVerifyResult, VenueAccountReader } from "./port/account.js";
export { COINSWITCH_ACCOUNT_PATHS, COINSWITCH_POSITIONS_PAGE_CAP, COINSWITCH_POSITIONS_PAGE_SIZE, COINSWITCH_REFUSED, CoinswitchAccountReader } from "./coinswitch/account.js";
export { isCoinswitchKey, isCoinswitchSecret, signCoinswitchGet } from "./coinswitch/sign.js";
// ADR-181: the order port and CoinSwitch's order client behind it
export { FakeOrderPort } from "./port/orders.js";
export type { CancelOrderAnswer, FindOrderAnswer, OrderPortOptions, PlaceOrderAnswer, PlaceOrderRequest, VenueOrderPort } from "./port/orders.js";
export { COINSWITCH_ORDER_READ_PATHS } from "./coinswitch/orders.js";
export { COINSWITCH_ORDER_WRITE_PATHS } from "./coinswitch/order-sign.js";
export type {
  ExerciseStyle,
  FeeDefaults,
  MarketSpec,
  OptionKind,
  SchemaBridge,
  SymbolCodec,
  VenueAdapter,
  VenueCalendar,
  VenueCapabilities,
  VenueCore,
  VenueId,
  VenueRest,
  VenueRestOptions,
} from "./port/adapter.js";
