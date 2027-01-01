/**
 * CoinSwitch, the full adapter: the core plus the public REST and market-data factories, both of which read Bybit's
 * public endpoints (ADR-170), and the read-only account reader, which asks CoinSwitch itself with the trader's own key
 * (ADR-179), and the order port for single smallest orders (ADR-181). No trading factory: no strategy can go live on it.
 */
import { BybitMarketData } from "../bybit/market-data.js";
import { BybitRestClient } from "../bybit/rest.js";
import { CoinswitchAccountReader } from "../coinswitch/account.js";
import { CoinswitchOrderClient } from "../coinswitch/orders.js";
import type { Instrument, Quote } from "../types.js";
import type { VenueAdapter, VenueRest, VenueRestOptions } from "./adapter.js";
import { COINSWITCH_CORE } from "./coinswitch.js";

const UNDERLYINGS: readonly string[] = COINSWITCH_CORE.underlyings;
/** The symbol -> id map of a coin is read at most this often: a ticker read needs it only to key its quotes, and the rules tick asks every few seconds. */
const IDS_TTL_MS = 60_000;

/** The public REST surface the API's jobs read: trading options and their tickers per coin, the perpetual's too when asked. */
export function coinswitchRest(options: VenueRestOptions): VenueRest {
  const client = new BybitRestClient(options);
  const now = options.now ?? Date.now;
  const ids = new Map<string, { at: number; map: Promise<Map<string, number>> }>();
  const idsOf = (coin: string): Promise<Map<string, number>> => {
    let hit = ids.get(coin);
    if (!hit || now() - hit.at >= IDS_TTL_MS) {
      hit = { at: now(), map: client.getInstruments(coin).then((list) => new Map(list.map((i) => [i.symbol, i.id]))) };
      ids.set(coin, hit);
      hit.map.catch(() => ids.delete(coin)); // a failed read is not kept for the minute
    }
    return hit.map;
  };
  return {
    products: async () => {
      const out: Instrument[] = [];
      for (const coin of UNDERLYINGS) out.push(...(await client.getInstruments(coin)));
      return out;
    },
    tickers: async (underlying: string, opts?: { perpetuals?: boolean | undefined }): Promise<Quote[]> => {
      if (!UNDERLYINGS.includes(underlying)) return []; // not one of the venue's markets here: no request
      const quotes = await client.getTickers(underlying, await idsOf(underlying));
      if (opts?.perpetuals) {
        const perpetual = await client.getPerpetual(underlying);
        const quote = perpetual ? await client.getPerpetualTicker(perpetual) : null;
        if (quote) quotes.push(quote);
      }
      return quotes;
    },
    // HC-TR-343: the price the venue settles an expiry at, while it publishes it (08:00 to 12:00 UTC on the expiry day)
    deliveryPrice: (underlying: string, expiryDate: string): Promise<string | null> => (UNDERLYINGS.includes(underlying) ? client.getDeliveryPrice(underlying, expiryDate) : Promise.resolve(null)),
  };
}

export const COINSWITCH: VenueAdapter = {
  ...COINSWITCH_CORE,
  rest: coinswitchRest,
  marketData: (options) => new BybitMarketData({ ...options, underlyings: UNDERLYINGS }),
  account: (options) => new CoinswitchAccountReader(options),
  // ADR-181: the one module that may send CoinSwitch an order; built only where the server's setting names the venue
  orders: (options) => new CoinswitchOrderClient(options),
};
