/**
 * Who may read an account with a read-only key, and on which venue (ADR-179, HC-SH-154). Three things must all hold,
 * and each is decided on the server, never by what the browser shows:
 *   1. the venue's account is one HapieCoin reads without trading on it (`capabilities.readOnlyAccount`);
 *   2. this server names the venue in ACCOUNT_READ_VENUES, so a reader exists for it (config.ts refuses a name that
 *      API_VENUES does not serve, so a venue with a reader is always an offered one);
 *   3. while the venue is a preview (still being built), the user is an admin: no customer's key is accepted and no
 *      customer's account is read until the venue is opened to them, which is a decision of the owner's.
 * Where any of them fails the answer is `null`, and the routes then behave exactly as they did before the reader
 * existed: the venue is data-only and takes no key.
 */
import type { Venue } from "@hapiecoin/schema";
import { VENUE_REGISTRY, type VenueAccountReader, getVenueCore, listVenueCores } from "@hapiecoin/venues";
import type { SessionUser } from "./security/context.js";
import type { AppDeps } from "./routes/shared.js";

/** True for a venue whose keys read the account and place no order. A venue the registry does not know is not one. */
export function isReadOnlyVenue(venue: string): boolean {
  return Object.hasOwn(VENUE_REGISTRY, venue) && getVenueCore(venue).capabilities.readOnlyAccount === true;
}

/** The reader `user` may use on `venue`; null when the venue has none here or the user may not use it. */
export function accountReaderOfUser(deps: Pick<AppDeps, "accountReaderFor">, user: Pick<SessionUser, "role">, venue: string): VenueAccountReader | null {
  if (!isReadOnlyVenue(venue)) return null;
  if (getVenueCore(venue).preview === true && user.role !== "admin") return null;
  return deps.accountReaderFor(venue);
}

/** The venues on which `user` may connect a read-only key on this server, in registry order; empty where none. */
export function linkableVenues(deps: Pick<AppDeps, "accountReaderFor">, user: Pick<SessionUser, "role">): Venue[] {
  return listVenueCores()
    .map((v) => v.id)
    .filter((id) => accountReaderOfUser(deps, user, id) !== null);
}

/**
 * A field that names something by an id (`orderId`, `execId`, `orderLinkID`, `parentUid`, `order_id`, `orderIds`,
 * `uid`, `seq`), or a page cursor, which an exchange may build from the ids of the rows it follows.
 */
const ID_KEY = /(Id|ID|Ids|IDs|Uid|UID|_id|_ids)$|^(id|ids|uid|seq)$|[cC]ursor$/;

/** What the export says of itself: what was replaced, what was not, and that it is the first page of each read. */
export function exportNote(label: string): string {
  return `${label}'s own answers (the result of each read, first page only). Replaced by placeholders: every field named like an id (ending in Id, Ids, Uid or _id, and id, uid, seq) and every page cursor; a number replaced this way is a text here. Everything else is as it came: balances, symbols, prices, sizes, times and states are real. Look at the file before passing it on.`;
}

/**
 * ADR-180: an exchange's answer with the ids in it replaced by placeholders, so that it can leave the server and be
 * passed on. Ids are known by the NAME of their field (`ID_KEY`): a text or a number under such a name is replaced,
 * and so is each text or number of a list under it. The same id under the same field name gets the same placeholder
 * throughout, so an order and its fills still belong together. Prices, sizes, times and states are kept: they are
 * what the answer is looked at for. An empty id stays empty. An id carried under a name that does not look like one
 * is NOT replaced, which the note of the export says. A new answer is built; what was passed in is not changed.
 */
export function maskIds(value: unknown, seen: Map<string, string> = new Map()): unknown {
  if (Array.isArray(value)) return value.map((v) => maskIds(v, seen));
  if (typeof value !== "object" || value === null) return value;
  const placeholder = (key: string, v: string | number): string => {
    const known = `${key}:${String(v)}`;
    let made = seen.get(known);
    if (made === undefined) {
      made = `<${key}-${[...seen.keys()].filter((k) => k.startsWith(`${key}:`)).length + 1}>`;
      seen.set(known, made);
    }
    return made;
  };
  const isId = (v: unknown): v is string | number => (typeof v === "string" && v !== "") || typeof v === "number";
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (!ID_KEY.test(key)) out[key] = maskIds(v, seen);
    else if (isId(v)) out[key] = placeholder(key, v);
    else if (Array.isArray(v)) out[key] = v.map((item) => (isId(item) ? placeholder(key, item) : maskIds(item, seen)));
    else out[key] = maskIds(v, seen);
  }
  return out;
}
