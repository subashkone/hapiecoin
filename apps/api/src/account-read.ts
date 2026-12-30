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
