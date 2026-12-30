// HC-TR-358 (ADR-179): how a read of a CoinSwitch account is signed. The key pair is test vector 1 of RFC 8032
// (a published pair, not anybody's key), so the signature is checked with the RFC's own public key and not with
// the code under test.
import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isCoinswitchKey, isCoinswitchSecret, signCoinswitchGet } from "./sign.js";

const SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const PUBLIC = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex")]), format: "der", type: "spki" });
const signedBy = (text: string, signatureHex: string): boolean => verify(null, Buffer.from(text, "utf8"), PUBLIC, Buffer.from(signatureHex, "hex"));
const BASE = { baseUrl: "https://dma.test/", apiKey: "key-abcd", apiSecret: SECRET, epochMs: 1_766_000_000_123 };

describe("HC-TR-358 a CoinSwitch read is signed as CoinSwitch's sample signs it (ADR-179)", () => {
  it("HC-TR-358 signs GET + path + query + epoch with the account's Ed25519 secret, the epoch in milliseconds", () => {
    const req = signCoinswitchGet({ ...BASE, path: "/v5/position/list", query: [["category", "option"], ["limit", "200"]] });
    expect(req.url).toBe("https://dma.test/v5/position/list?category=option&limit=200");
    expect(Object.keys(req.headers).sort()).toEqual(["Content-Type", "X-AUTH-APIKEY", "X-AUTH-EPOCH", "X-AUTH-SIGNATURE"]);
    expect(req.headers["X-AUTH-APIKEY"]).toBe("key-abcd");
    expect(req.headers["X-AUTH-EPOCH"]).toBe("1766000000123");
    expect(req.headers["X-AUTH-SIGNATURE"]).toMatch(/^[0-9a-f]{128}$/);
    expect(signedBy("GET/v5/position/list?category=option&limit=2001766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(true);
    // the same signature is not one for another path, another query or another instant
    expect(signedBy("GET/v5/position/list?category=linear&limit=2001766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(false);
    expect(signedBy("GET/v5/position/list?category=option&limit=2001766000000124", req.headers["X-AUTH-SIGNATURE"]!)).toBe(false);
    expect(signedBy("POST/v5/position/list?category=option&limit=2001766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(false);
  });

  it("HC-TR-358 a path with no query is signed without a question mark, and a fraction of a millisecond is dropped", () => {
    const req = signCoinswitchGet({ ...BASE, baseUrl: "https://dma.test", path: "/v5/account/wallet-balance", epochMs: 1_766_000_000_123.9 });
    expect(req.url).toBe("https://dma.test/v5/account/wallet-balance");
    expect(signedBy("GET/v5/account/wallet-balance1766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(true);
  });

  it("HC-TR-358 a value is percent-encoded in the address and signed as it is, as the sample does", () => {
    const req = signCoinswitchGet({ ...BASE, path: "/v5/position/list", query: [["category", "option"], ["cursor", "page_token%3D39380%26 a+b"]] });
    expect(req.url).toBe("https://dma.test/v5/position/list?category=option&cursor=page_token%253D39380%2526%20a%2Bb");
    expect(signedBy("GET/v5/position/list?category=option&cursor=page_token%3D39380%26 a+b1766000000123", req.headers["X-AUTH-SIGNATURE"]!)).toBe(true);
  });

  it("HC-TR-358 a secret is 64 hexadecimal characters and a key is visible text with no space; anything else is never signed with", () => {
    expect(isCoinswitchSecret(SECRET)).toBe(true);
    expect(isCoinswitchSecret(SECRET.toUpperCase())).toBe(true);
    for (const bad of ["", SECRET.slice(1), `${SECRET}00`, `${SECRET.slice(2)}zz`, ` ${SECRET.slice(1)}`]) expect(isCoinswitchSecret(bad)).toBe(false);
    expect(isCoinswitchKey("abcDEF123-_=")).toBe(true);
    for (const bad of ["", "has space", "line\nbreak", "tab\there", "k".repeat(129), "caf\u00e9"]) expect(isCoinswitchKey(bad)).toBe(false);
    expect(() => signCoinswitchGet({ ...BASE, path: "/v5/position/list", apiSecret: "not-hex" })).toThrow("the API secret is not 64 hexadecimal characters");
    expect(() => signCoinswitchGet({ ...BASE, path: "/v5/position/list", apiKey: "two words" })).toThrow("the API key is not in the form of a key");
  });

  it("HC-TR-358 a time that is not a whole positive number of milliseconds is never signed or sent", () => {
    for (const epochMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1e21]) expect(() => signCoinswitchGet({ ...BASE, path: "/v5/position/list", epochMs })).toThrow("not an instant in milliseconds");
  });

  it("HC-TR-358 a path or a parameter name of another form is refused: neither is ever built from what a user typed", () => {
    for (const path of ["v5/position/list", "/v5/position/list?x=1", "/v5/../order", "/v5/position/list#a", ""]) expect(() => signCoinswitchGet({ ...BASE, path })).toThrow("not a plain path");
    expect(() => signCoinswitchGet({ ...BASE, path: "/v5/position/list", query: [["a&b", "1"]] })).toThrow("not a plain parameter name");
    expect(() => signCoinswitchGet({ ...BASE, path: "/v5/position/list", query: [["", "1"]] })).toThrow("not a plain parameter name");
  });
});
