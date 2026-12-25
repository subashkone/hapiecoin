"use client";
// HC-TR-346 (ADR-173): the Exchange chips of a trade list and the scope behind them. A list shows the trades of the
// exchange in the header; the chips, each with the count it would show, lead to another exchange's trades or to all of
// them. Offered only when a row sits on an exchange other than the header's: otherwise the list is whole and unchanged.
import { cn } from "@hapiecoin/ui";
import type { VenueId } from "@hapiecoin/venues/core";
import { useCallback, useMemo } from "react";
import { useUiStore } from "@/lib/store";
import { type ScopeChoice, exchangeLabel, scopeFor, venuesInPlay } from "@/lib/strategy/exchange-scope";
import { dataOnly } from "@/lib/venue";

export interface ExchangeScope {
  /** The exchanges in play, in the registry's order; one entry when nothing is offered. */
  venues: VenueId[];
  /** True when the chips are shown: a row sits on an exchange other than the header's. */
  offered: boolean;
  /** The exchange the list is narrowed to; null under "All" and when nothing is offered. */
  on: VenueId | null;
  /** The one exchange the list is about: `on`, or the header's when nothing is offered; null under "All". */
  about: VenueId | null;
  /** True when the list is about an exchange with no live trading: nothing of another exchange's account belongs beside it. */
  dataOnly: boolean;
  pick: (choice: ScopeChoice | null) => void;
}

/** The scope of a list over `rows` (every row the list could show, whatever its exchange). */
export function useExchangeScope(rows: readonly { venue: VenueId }[]): ExchangeScope {
  const workspace = useUiStore((s) => s.venue);
  const picked = useUiStore((s) => s.listScope);
  const setListScope = useUiStore((s) => s.setListScope);
  const venues = useMemo(() => venuesInPlay(rows, workspace), [rows, workspace]);
  const pick = useCallback((choice: ScopeChoice | null) => setListScope(choice), [setListScope]);
  return useMemo(() => {
    const offered = venues.length > 1;
    const on = scopeFor(venues, workspace, picked);
    const about = offered ? on : workspace;
    return { venues, offered, on, about, dataOnly: about !== null && dataOnly(about), pick };
  }, [venues, workspace, picked, pick]);
}

const CHIP = "rounded-full border px-2.5 py-0.5 text-xs";

/**
 * "Exchange · All n · Delta India n · CoinSwitch n". `countOf` is what a chip would show under the list's other
 * filters; `attention` marks an exchange whose trades are out of view and need the trader (HC-TR-348).
 */
export function ExchangeChips({ scope, testId, countOf, attention, onPick }: { scope: ExchangeScope; testId: string; countOf: (venue: VenueId | null) => number; attention?: (venue: VenueId) => string | null; onPick?: () => void }) {
  if (!scope.offered) return null;
  return (
    <div className="flex items-center gap-1" role="group" aria-label="Exchange" data-testid={`${testId}-exchanges`}>
      <span className="micro">Exchange</span>
      {[null, ...scope.venues].map((v) => {
        const n = countOf(v);
        const pressed = scope.on === v;
        const why = v !== null && !pressed && scope.on !== null ? (attention?.(v) ?? null) : null;
        return (
          <button
            key={v ?? "all"}
            type="button"
            aria-pressed={pressed}
            onClick={() => {
              scope.pick(v ?? "all");
              onPick?.();
            }}
            className={cn(CHIP, pressed ? "border-foreground text-foreground" : why !== null ? "border-warning text-warning" : "border-border text-muted-foreground hover:text-foreground")}
            title={why ?? (v === null ? "Every exchange" : `Only trades on ${exchangeLabel(v)}`)}
            data-testid={`${testId}-exchange-${v ?? "all"}`}
            data-count={n}
            data-attention={why !== null ? "true" : undefined}
          >
            {v === null ? "All" : exchangeLabel(v)} <span className={why !== null ? undefined : "text-muted-foreground"}>{n}</span>
          </button>
        );
      })}
    </div>
  );
}
