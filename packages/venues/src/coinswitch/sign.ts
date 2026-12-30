/**
 * How a read of a CoinSwitch account is signed (ADR-179, HC-TR-358). From CoinSwitch's own sample (the "dma wrapper"
 * its API support sent, read and never run; `docs/research/coinswitch-order-api.md`):
 *   text      = "GET" + path + "?" + the query with its values as they are (not percent-encoded) + epoch
 *   signature = hex(Ed25519(secret, text)), the secret being 32 bytes given as 64 hexadecimal characters
 *   headers   = X-AUTH-SIGNATURE, X-AUTH-APIKEY, X-AUTH-EPOCH
 * The epoch is sent in milliseconds: the sample sends whole seconds, and the owner's read-only run of 20 Dec 2026 was
 * answered with milliseconds, which is the form kept here.
 *
 * Only a GET can be signed by this module: there is no method to pass and no body. That is the first of the two
 * things that keep HapieCoin from sending CoinSwitch anything but a read (the second is the reader's own list of paths).
 */
import { createPrivateKey, sign } from "node:crypto";

/** The fixed start of a PKCS#8 Ed25519 private key; the 32-byte secret follows it (RFC 8410). */
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SECRET = /^[0-9a-fA-F]{64}$/;
/** Visible ASCII only: a key with a space or a line break would not make a header. */
const KEY = /^[\x21-\x7e]{1,128}$/;
const NAME = /^[A-Za-z]+$/;

/** A CoinSwitch API secret is an Ed25519 seed: 32 bytes as 64 hexadecimal characters. */
export function isCoinswitchSecret(secret: string): boolean {
  return SECRET.test(secret);
}

/** A CoinSwitch API key travels in a header, so it is visible ASCII with no space. */
export function isCoinswitchKey(key: string): boolean {
  return KEY.test(key);
}

export interface SignedGet {
  url: string;
  headers: Record<string, string>;
}

/**
 * The address and headers of one signed GET. `query` is in the order it is sent; a value is percent-encoded in the
 * address and signed as it is, as the sample does. Throws for a key or a secret of the wrong form, a path that is not
 * a plain path, a parameter name that is not letters and a time that is not a positive instant in milliseconds (a
 * fraction of a millisecond is dropped): none of them is ever built from what a user typed.
 */
export function signCoinswitchGet(opts: { baseUrl: string; path: string; query?: readonly (readonly [string, string])[]; apiKey: string; apiSecret: string; epochMs: number }): SignedGet {
  if (!isCoinswitchKey(opts.apiKey)) throw new Error("CoinSwitch signing: the API key is not in the form of a key");
  if (!isCoinswitchSecret(opts.apiSecret)) throw new Error("CoinSwitch signing: the API secret is not 64 hexadecimal characters");
  if (!/^\/[A-Za-z0-9/-]+$/.test(opts.path)) throw new Error("CoinSwitch signing: not a plain path");
  const query = opts.query ?? [];
  for (const [name] of query) if (!NAME.test(name)) throw new Error("CoinSwitch signing: not a plain parameter name");
  const signedQuery = query.length ? `?${query.map(([k, v]) => `${k}=${v}`).join("&")}` : "";
  const sentQuery = query.length ? `?${query.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}` : "";
  const instant = Math.trunc(opts.epochMs);
  if (!Number.isSafeInteger(instant) || instant <= 0) throw new Error("CoinSwitch signing: not an instant in milliseconds");
  const epoch = String(instant);
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(opts.apiSecret, "hex")]), format: "der", type: "pkcs8" });
  const signature = sign(null, Buffer.from(`GET${opts.path}${signedQuery}${epoch}`, "utf8"), key).toString("hex");
  return {
    url: `${opts.baseUrl.replace(/\/+$/, "")}${opts.path}${sentQuery}`,
    headers: { "Content-Type": "application/json", "X-AUTH-SIGNATURE": signature, "X-AUTH-APIKEY": opts.apiKey, "X-AUTH-EPOCH": epoch },
  };
}
