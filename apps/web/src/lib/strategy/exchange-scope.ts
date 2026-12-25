// HC-TR-346 (ADR-173): which exchange a trade list shows. The lists follow the exchange in the header; "All" and the
// other exchanges stay one chip away, each with its count. With every row on the header's exchange there is no scope
// at all: nothing is offered and nothing is narrowed, so a one-exchange account sees what it saw before.
import { type VenueId, getVenueCore, listVenueCores, shortLabelOf } from "@hapiecoin/venues/core";

/** What the trader picked for the lists: every exchange, or one of them. */
export type ScopeChoice = "all" | VenueId;
/** A pick, with the exchange the header showed when it was made: the pick holds only while the header still shows that exchange. */
export interface ListScope {
  choice: ScopeChoice;
  at: VenueId;
}
interface OnVenue {
  venue: VenueId;
}

/** The exchanges a list has to tell apart: every exchange that holds a row, and the header's, in the registry's order. */
export function venuesInPlay(rows: readonly OnVenue[], workspace: VenueId): VenueId[] {
  const held = new Set<string>([workspace, ...rows.map((r) => r.venue)]);
  return listVenueCores().map((c) => c.id).filter((id) => held.has(id));
}

/**
 * The exchange a list is narrowed to, or null for every exchange. Null whenever there is one exchange in play; the
 * header's exchange unless the trader picked otherwise while the header showed it; a pick of an exchange that holds
 * nothing here falls back to the header's.
 */
export function scopeFor(venues: readonly VenueId[], workspace: VenueId, picked: ListScope | null): VenueId | null {
  if (venues.length < 2) return null;
  const choice = picked !== null && picked.at === workspace ? picked.choice : workspace;
  if (choice === "all") return null;
  return venues.includes(choice) ? choice : workspace;
}

/** The rows of the scope: the same array when nothing is narrowed, so memoised readers do not recompute. */
export function inScope<T extends OnVenue>(rows: readonly T[], on: VenueId | null): readonly T[] {
  return on === null ? rows : rows.filter((r) => r.venue === on);
}

/** The short name of an exchange, as its chip and its card tag say it. */
export function exchangeLabel(venue: string): string {
  return shortLabelOf(getVenueCore(venue));
}

/** Where the rows a scope leaves out are, in words: "12 on Delta India · 2 on Deribit"; "" when it leaves none out. */
export function elsewhere(rows: readonly OnVenue[], on: VenueId | null): string {
  if (on === null) return "";
  return venuesInPlay(rows, on)
    .filter((v) => v !== on)
    .map((v) => ({ v, n: rows.filter((r) => r.venue === v).length }))
    .filter((x) => x.n > 0)
    .map((x) => `${x.n} on ${exchangeLabel(x.v)}`)
    .join(" · ");
}
