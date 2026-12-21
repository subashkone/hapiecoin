/**
 * Zod shapes of the Bybit V5 PUBLIC payloads the adapter consumes (bybit-exchange.github.io/docs/v5 and a live
 * capture on 21 Dec 2026: spec/fixtures/bybit-*.json). Only the fields we read are declared; unknown keys are
 * stripped. Prices, sizes, IVs and greeks are decimal strings; an IV is a fraction ("0.8113" = 81.13 %); "0" in a
 * bid, an ask or their IV means there is none; timestamps are epoch ms.
 */
import { z } from "zod";

/** Every REST reply: `retCode` 0 on success, anything else with `retMsg` saying why. */
export const RawEnvelope = z.object({ retCode: z.number(), retMsg: z.string().optional() });

export const RawTickStep = z.object({ min: z.string(), max: z.string(), tickSize: z.string() });

/** GET /v5/market/instruments-info?category=option */
export const RawOptionInstrument = z.object({
  symbolId: z.number().int(),
  /** "BTC-24SEP27-35000-P-USDT" */
  symbol: z.string(),
  /** "Trading", "PreLaunch", "Delivering", ... */
  status: z.string(),
  baseCoin: z.string(),
  quoteCoin: z.string(),
  settleCoin: z.string(),
  optionsType: z.enum(["Call", "Put"]),
  /** Settlement instant, epoch ms as a string (08:00 UTC). */
  deliveryTime: z.string().regex(/^\d+$/),
  priceFilter: z.object({
    /** The tick of the highest price band; `tickSizeStep` lists every band when the tick changes with the price. */
    tickSize: z.string(),
    tickSizeStep: z.array(RawTickStep).optional(),
  }),
  lotSizeFilter: z.object({ minOrderQty: z.string(), qtyStep: z.string() }),
});
export type RawOptionInstrument = z.infer<typeof RawOptionInstrument>;

/** The rows are read one by one (`RawOptionInstrument`), so one row of another shape cannot fail the whole list. */
export const RawOptionInstrumentsResponse = z.object({
  result: z.object({ list: z.array(z.unknown()), nextPageCursor: z.string().optional() }),
});

/** GET /v5/market/instruments-info?category=linear&symbol=BTCUSDT (the perpetual; it carries no numeric id). */
export const RawLinearInstrument = z.object({
  symbol: z.string(),
  contractType: z.string(),
  status: z.string(),
  baseCoin: z.string(),
  quoteCoin: z.string(),
  settleCoin: z.string(),
  priceFilter: z.object({ tickSize: z.string() }),
});
export type RawLinearInstrument = z.infer<typeof RawLinearInstrument>;

export const RawLinearInstrumentsResponse = z.object({ result: z.object({ list: z.array(RawLinearInstrument) }) });

const text = z.string().optional();

/** GET /v5/market/tickers?category=option (the best bid and ask are `bid1…` / `ask1…`, the mark IV is `markIv`). */
export const RawOptionTicker = z.object({
  symbol: z.string(),
  bid1Price: text,
  bid1Size: text,
  bid1Iv: text,
  ask1Price: text,
  ask1Size: text,
  ask1Iv: text,
  markPrice: z.string(),
  indexPrice: text,
  markIv: text,
  openInterest: text,
  volume24h: text,
  delta: text,
  gamma: text,
  vega: text,
  theta: text,
});
export type RawOptionTicker = z.infer<typeof RawOptionTicker>;

export const RawOptionTickersResponse = z.object({ result: z.object({ list: z.array(RawOptionTicker) }), time: z.number() });

/** The `tickers.<symbol>` push of the option stream: the same figures under other names (`bidPrice`, `markPriceIv`). */
export const RawWsOptionTicker = z.object({
  symbol: z.string(),
  bidPrice: text,
  bidSize: text,
  bidIv: text,
  askPrice: text,
  askSize: text,
  askIv: text,
  markPrice: z.string(),
  indexPrice: text,
  markPriceIv: text,
  openInterest: text,
  volume24h: text,
  delta: text,
  gamma: text,
  vega: text,
  theta: text,
});
export type RawWsOptionTicker = z.infer<typeof RawWsOptionTicker>;

/**
 * A linear ticker: the REST reply carries every field, a `snapshot` push too, and a `delta` push only the fields that
 * changed ("If a response param is not found in the message, then its value has not changed"), so all are optional.
 */
export const RawLinearTicker = z.object({
  symbol: z.string(),
  lastPrice: text,
  markPrice: text,
  indexPrice: text,
  bid1Price: text,
  bid1Size: text,
  ask1Price: text,
  ask1Size: text,
  openInterest: text,
  volume24h: text,
});
export type RawLinearTicker = z.infer<typeof RawLinearTicker>;

export const RawLinearTickersResponse = z.object({ result: z.object({ list: z.array(RawLinearTicker) }), time: z.number() });

/**
 * GET /v5/market/delivery-price?category=option&baseCoin=BTC: one row per option that is settling. The venue lists a
 * contract only while it is "Delivering", from 08:00 to 12:00 UTC on its expiry day. `deliveryPrice` is the settlement
 * price of the underlying, the same on every option of one expiry.
 */
export const RawDeliveryPrice = z.object({
  symbol: z.string(),
  deliveryPrice: z.string(),
});
export type RawDeliveryPrice = z.infer<typeof RawDeliveryPrice>;

/** The rows are read one by one, like the instrument list. */
export const RawDeliveryPricesResponse = z.object({
  result: z.object({ list: z.array(z.unknown()), nextPageCursor: z.string().optional() }),
});

/** A stream push: `{ topic: "tickers.<symbol>", type, ts, data }`. */
export const RawWsPush = z.object({
  topic: z.string(),
  type: z.enum(["snapshot", "delta"]),
  ts: z.number().optional(),
  data: z.unknown(),
});

/**
 * The answer to a subscribe / unsubscribe / ping. The option stream answers a subscription with
 * `{ success, type: "COMMAND_RESP", data: { successTopics, failTopics } }` and a ping with `{ op: "pong" }`; the linear
 * stream answers both with `{ success, ret_msg, op }` (`ret_msg: "pong"` for a ping).
 */
export const RawWsReply = z.object({
  success: z.boolean().optional(),
  ret_msg: z.string().optional(),
  op: z.string().optional(),
  type: z.string().optional(),
  data: z.object({ successTopics: z.array(z.string()).optional(), failTopics: z.array(z.string()).optional() }).optional(),
});
export type RawWsReply = z.infer<typeof RawWsReply>;

export function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`);
}
