/**
 * How an order request to CoinSwitch is signed (ADR-181, HC-TR-365). From CoinSwitch's own sample (read, never run;
 * `docs/research/coinswitch-order-api.md`): the signature of a POST is Ed25519 over
 *   "POST" + path + epoch
 * and the BODY IS NOT PART OF IT. So the signature says who sends to which address and when, and says nothing of
 * what the order is: the order's own words are protected by the encrypted connection alone. What HapieCoin does
 * about that is outside this file (https only in production, no redirect followed, one fixed address); it cannot be
 * mended here, because a signature over the body would be one CoinSwitch does not check.
 *
 * This file can sign a POST to two addresses, placing and cancelling an order, and to no other: the list is a type
 * and is checked again when a request is built. The reader's signer (`sign.ts`) is a different file on purpose and
 * stays able to sign a GET only.
 */
import { createPrivateKey, sign } from "node:crypto";
import { isCoinswitchKey, isCoinswitchSecret } from "./sign.js";

/** Every address an order request can go to. */
export const COINSWITCH_ORDER_WRITE_PATHS = ["/v5/order/create", "/v5/order/cancel"] as const;
export type CoinswitchOrderWritePath = (typeof COINSWITCH_ORDER_WRITE_PATHS)[number];

/** The fixed start of a PKCS#8 Ed25519 private key; the 32-byte secret follows it (RFC 8410). */
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

export interface SignedPost {
  url: string;
  headers: Record<string, string>;
  /** The JSON text that is sent, exactly. */
  body: string;
}

/**
 * The address, headers and body of one signed order request. Throws for a key or a secret of the wrong form, an
 * address that is not one of the two, and a time that is not a positive instant in milliseconds.
 */
export function signCoinswitchPost(opts: { baseUrl: string; path: CoinswitchOrderWritePath; body: Record<string, string | boolean>; apiKey: string; apiSecret: string; epochMs: number }): SignedPost {
  if (!isCoinswitchKey(opts.apiKey)) throw new Error("CoinSwitch signing: the API key is not in the form of a key");
  if (!isCoinswitchSecret(opts.apiSecret)) throw new Error("CoinSwitch signing: the API secret is not 64 hexadecimal characters");
  if (!(COINSWITCH_ORDER_WRITE_PATHS as readonly string[]).includes(opts.path)) throw new Error("CoinSwitch signing: not an order address");
  const instant = Math.trunc(opts.epochMs);
  if (!Number.isSafeInteger(instant) || instant <= 0) throw new Error("CoinSwitch signing: not an instant in milliseconds");
  const epoch = String(instant);
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(opts.apiSecret, "hex")]), format: "der", type: "pkcs8" });
  const signature = sign(null, Buffer.from(`POST${opts.path}${epoch}`, "utf8"), key).toString("hex");
  return {
    url: `${opts.baseUrl.replace(/\/+$/, "")}${opts.path}`,
    headers: { "Content-Type": "application/json", "X-AUTH-SIGNATURE": signature, "X-AUTH-APIKEY": opts.apiKey, "X-AUTH-EPOCH": epoch },
    body: JSON.stringify(opts.body),
  };
}
