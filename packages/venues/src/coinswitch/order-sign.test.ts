// HC-TR-365 (ADR-181): how an order request to CoinSwitch is signed. The key pair is test vector 1 of RFC 8032 (a
// published pair, not anybody's key), so the signature is checked with the RFC's own public key.
import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { COINSWITCH_ORDER_WRITE_PATHS, signCoinswitchPost } from "./order-sign.js";

const SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const PUBLIC = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex")]), format: "der", type: "spki" });
const signedBy = (text: string, signatureHex: string): boolean => verify(null, Buffer.from(text, "utf8"), PUBLIC, Buffer.from(signatureHex, "hex"));
const BASE = { baseUrl: "https://dma.test/", apiKey: "key-abcd", apiSecret: SECRET, epochMs: 1_766_000_000_123 };
const ORDER = { category: "option", symbol: "BTC-26MAR27-90000-C-USDT", side: "Buy", orderType: "Limit", qty: "0.01", price: "5", timeInForce: "GTC", orderLinkId: "vo_1", reduceOnly: false };

describe("HC-TR-365 an order request is signed as CoinSwitch's sample signs a POST (ADR-181)", () => {
  it("HC-TR-365 the signature is over POST + path + epoch in milliseconds, and the body is not part of it", () => {
    const req = signCoinswitchPost({ ...BASE, path: "/v5/order/create", body: ORDER });
    expect(req.url).toBe("https://dma.test/v5/order/create");
    expect(Object.keys(req.headers).sort()).toEqual(["Content-Type", "X-AUTH-APIKEY", "X-AUTH-EPOCH", "X-AUTH-SIGNATURE"]);
    expect(req.headers["Content-Type"]).toBe("application/json");
    expect(req.headers["X-AUTH-APIKEY"]).toBe("key-abcd");
    expect(req.headers["X-AUTH-EPOCH"]).toBe("1766000000123");
    expect(signedBy("POST/v5/order/create1766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(true);
    // the body that is sent is the order, as JSON, and nothing of it is in the signature: another order under the same
    // address and instant carries the very same signature (which is what ADR-181 records as the risk of this scheme)
    expect(JSON.parse(req.body)).toEqual(ORDER);
    const other = signCoinswitchPost({ ...BASE, path: "/v5/order/create", body: { ...ORDER, qty: "500", price: "9999" } });
    expect(other.headers["X-AUTH-SIGNATURE"]).toBe(req.headers["X-AUTH-SIGNATURE"]);
    // it is a signature for that address and that instant only
    expect(signedBy("POST/v5/order/cancel1766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(false);
    expect(signedBy("POST/v5/order/create1766000000124", req.headers["X-AUTH-SIGNATURE"]!)).toBe(false);
    expect(signedBy("GET/v5/order/create1766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(false);
    const cancel = signCoinswitchPost({ ...BASE, baseUrl: "https://dma.test", path: "/v5/order/cancel", body: { category: "option", symbol: ORDER.symbol, orderLinkId: "vo_1" } });
    expect(cancel.url).toBe("https://dma.test/v5/order/cancel");
    expect(signedBy("POST/v5/order/cancel1766000000123", cancel.headers["X-AUTH-SIGNATURE"]!)).toBe(true);
  });

  it("HC-TR-365 an order request can be signed for two addresses, placing and cancelling, and for no other", () => {
    expect(COINSWITCH_ORDER_WRITE_PATHS).toEqual(["/v5/order/create", "/v5/order/cancel"]);
    for (const path of ["/v5/order/amend", "/v5/order/cancel-all", "/v5/order/create-batch", "/v5/position/set-leverage", "/dma/api/v1/funds/transfer", "/v5/order/create/", "/V5/ORDER/CREATE", ""]) {
      expect(() => signCoinswitchPost({ ...BASE, path: path as "/v5/order/create", body: ORDER }), path).toThrow("not an order address");
    }
  });

  it("HC-TR-365 a key or a secret of the wrong form, or a time that is not a positive instant, is never signed with", () => {
    expect(() => signCoinswitchPost({ ...BASE, path: "/v5/order/create", body: ORDER, apiSecret: "not-hex" })).toThrow("the API secret is not 64 hexadecimal characters");
    expect(() => signCoinswitchPost({ ...BASE, path: "/v5/order/create", body: ORDER, apiKey: "two words" })).toThrow("the API key is not in the form of a key");
    for (const epochMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1e21]) expect(() => signCoinswitchPost({ ...BASE, path: "/v5/order/create", body: ORDER, epochMs })).toThrow("not an instant in milliseconds");
    expect(signCoinswitchPost({ ...BASE, path: "/v5/order/create", body: ORDER, epochMs: 1_766_000_000_123.9 }).headers["X-AUTH-EPOCH"]).toBe("1766000000123");
  });
});
