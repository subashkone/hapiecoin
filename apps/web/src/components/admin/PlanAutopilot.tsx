"use client";
// The Autopilot part of the plan dialog (ADR-164; HC-TR-328, HC-TR-329): whether the plan includes Autopilot, which
// built-in strategies it names, and which strategies the admin built are given to it. A built-in strategy has no edit
// screen of its own, so it is ticked here; a strategy the admin built keeps its plans on the strategy ("Who can use
// it"), and a tick here writes that same list.
import { AUTOPILOT_PLAYBOOKS, type PlaybookCadence, playbookCadence } from "@hapiecoin/pricing";
import type { SavedStrategy } from "@hapiecoin/schema";
import { Input, Switch, cn } from "@hapiecoin/ui";
import { useMemo, useState } from "react";

export const BUILT_IN_IDS: readonly string[] = AUTOPILOT_PLAYBOOKS.map((p) => p.id);
const CADENCES: readonly PlaybookCadence[] = ["daily", "weekly", "monthly", "trend"];
const CADENCE_LABEL: Record<PlaybookCadence, string> = { daily: "Daily", weekly: "Weekly", monthly: "Monthly", trend: "Trend" };
const COINS = ["BTC", "ETH", "XAUT"] as const;
type Kind = "built" | "own";
interface Row {
  id: string;
  name: string;
  cadence: PlaybookCadence;
  assets: readonly string[];
  on: boolean;
  /** Why the tick cannot change here; empty when it can. */
  lock: string;
}

export const OWN_LOCKS = {
  users: "Named users only. Change it on the strategy to give it to plans.",
  admins: "Admins only. Change it on the strategy to give it to plans.",
  last: "This is the only plan it is given to. Give it to another plan, or change who can use it on the strategy, before taking it away here.",
} as const;

/** Whether a strategy the admin built is given to this plan as stored (a new plan has none). */
export const givenTo = (s: Pick<SavedStrategy, "audience" | "planIds">, planId: string | null): boolean => s.audience === "plans" && planId !== null && s.planIds.includes(planId);

const BUILT: readonly Omit<Row, "on">[] = AUTOPILOT_PLAYBOOKS.map((p) => ({ id: p.id, name: p.name, cadence: playbookCadence(p), assets: p.assets, lock: "" }));

export interface PlanAutopilotProps {
  enabled: boolean;
  onEnabled: (on: boolean) => void;
  /** The built-in strategies ticked. An id that has left the built-in list stays in it untouched. */
  ids: readonly string[];
  onIds: (ids: string[]) => void;
  /** The plan has never had a selection: it includes every built-in strategy until this dialog is saved. */
  neverChosen: boolean;
  planId: string | null;
  /** The admin's strategies on paper; undefined while they are read, null when the read failed. */
  saved: readonly SavedStrategy[] | undefined | null;
  /** Ticks changed in this dialog, by strategy id; they are written when the plan is saved. */
  own: ReadonlyMap<string, boolean>;
  onOwn: (id: string, on: boolean) => void;
  /** The plan costs nothing: a strategy given to it reaches only a trader who holds it as a subscription (GAPS #197 j). */
  zeroPrice?: boolean;
}

export function PlanAutopilot({ enabled, onEnabled, ids, onIds, neverChosen, planId, saved, own, onOwn, zeroPrice = false }: PlanAutopilotProps) {
  const [kind, setKind] = useState<Kind>("built");
  const [cadence, setCadence] = useState<PlaybookCadence | "all">("all");
  const [coin, setCoin] = useState<(typeof COINS)[number] | "all">("all");
  const [search, setSearch] = useState("");
  const [touched, setTouched] = useState(false);
  const ticked = useMemo(() => new Set(ids), [ids]);
  const builtRows = useMemo((): Row[] => BUILT.map((r) => ({ ...r, on: ticked.has(r.id) })), [ticked]);
  const ownRows = useMemo(
    (): Row[] =>
      (saved ?? [])
        .filter((s) => s.stage === "paper")
        .map((s) => {
          const stored = givenTo(s, planId);
          const on = s.audience === "plans" ? (own.get(s.id) ?? stored) : false;
          const lock = s.audience === "users" ? OWN_LOCKS.users : s.audience === "admins" ? OWN_LOCKS.admins : stored && on && s.planIds.length === 1 ? OWN_LOCKS.last : "";
          return { id: s.id, name: s.name, cadence: s.definition.cadence, assets: s.definition.assets, on, lock };
        }),
    [saved, own, planId],
  );
  const all = kind === "built" ? builtRows : ownRows;
  const q = search.trim().toLowerCase();
  const shown = all.filter((r) => (cadence === "all" || r.cadence === cadence) && (coin === "all" || r.assets.includes(coin)) && (q === "" || r.name.toLowerCase().includes(q)));
  const count = (rows: readonly Row[]) => rows.filter((r) => r.on).length;
  const tick = (r: Row, on: boolean) => {
    if (kind === "own") return onOwn(r.id, on);
    setTouched(true);
    onIds(on ? [...ids, r.id] : ids.filter((x) => x !== r.id));
  };
  const tickShown = (on: boolean) => {
    const free = shown.filter((r) => !r.lock);
    if (kind === "own") return free.forEach((r) => onOwn(r.id, on));
    setTouched(true);
    const these = new Set(free.map((r) => r.id));
    onIds(on ? [...ids, ...free.filter((r) => !ticked.has(r.id)).map((r) => r.id)] : ids.filter((x) => !these.has(x)));
  };
  const chip = (on: boolean) => cn("h-6 rounded border border-border px-2 text-xs", on ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground");
  const tab = (k: Kind, label: string, rows: readonly Row[]) => (
    <button type="button" aria-pressed={kind === k} className={cn("-mb-px border-b-2 px-2 py-1.5 text-xs font-medium", kind === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")} onClick={() => setKind(k)} data-testid={`plan-autopilot-tab-${k}`}>
      {label} · {count(rows)} of {rows.length}
    </button>
  );
  return (
    <div className="rounded border border-border p-2 text-xs" data-testid="plan-autopilot" data-enabled={enabled}>
      <div className="micro">Autopilot</div>
      <label className="mt-1 flex items-center gap-2">
        <Switch checked={enabled} onCheckedChange={onEnabled} aria-label="Autopilot included" data-testid="plan-autopilot-enabled" />
        {enabled ? "Autopilot included" : "Autopilot not included"}
      </label>
      <p className="mt-1 text-muted-foreground">Off: traders on this plan do not get Autopilot at all, built-in strategies or yours. Trades already open keep their exits.</p>
      <div className="mt-2" data-testid="plan-autopilot-picker">
        {enabled ? null : <p className="mb-2 rounded border border-border px-2 py-1" data-testid="plan-autopilot-kept">Autopilot is not included, so the selection below is kept but not in force.</p>}
        <div className="flex gap-1 border-b border-border" role="group" aria-label="Kind of strategy">
          {tab("built", "Built-in strategies", builtRows)}
          {tab("own", "Your strategies", ownRows)}
        </div>
        <p className="mt-2 text-muted-foreground" data-testid="plan-autopilot-hint">
          {kind === "built"
            ? "Traders on this plan see and can switch on only the ones ticked. A strategy can be ticked on several plans. Admins always get all of them."
            : "Tick to give a published strategy to this plan, untick to take it away. It is the same setting as \"Who can use it\" on the strategy. Admins can always use a published strategy."}
        </p>
        {kind === "own" && zeroPrice ? <p className="mt-2 rounded border border-border px-2 py-1" data-testid="plan-autopilot-zero">On a plan that costs nothing, a strategy of yours reaches only a trader who holds this plan as a subscription, not one who is on it because they have no subscription.</p> : null}
        {kind === "built" && neverChosen && !touched ? (
          <p className="mt-2 rounded border border-border border-l-2 border-l-warning px-2 py-1" data-testid="plan-autopilot-never">This plan has never had a selection: it includes every built-in strategy, new ones too. Saving this plan stores exactly what is ticked below, and from then on a new strategy is included only when you tick it.</p>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center gap-1" role="group" aria-label="Narrow the list">
          {(["all", ...CADENCES] as const).map((c) => (
            <button key={c} type="button" aria-pressed={cadence === c} className={chip(cadence === c)} onClick={() => setCadence(c)} data-testid={`plan-autopilot-cadence-${c}`}>{c === "all" ? "All" : CADENCE_LABEL[c]}</button>
          ))}
          <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
          {(["all", ...COINS] as const).map((c) => (
            <button key={c} type="button" aria-pressed={coin === c} className={chip(coin === c)} onClick={() => setCoin(c)} data-testid={`plan-autopilot-coin-${c}`}>{c === "all" ? "All coins" : c}</button>
          ))}
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search a strategy by name" aria-label="Search a strategy by name" className="h-6 min-w-0 flex-1 basis-[160px]" data-testid="plan-autopilot-search" />
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="num font-medium" data-testid="plan-autopilot-count">{count(all)} of {all.length} ticked{shown.length !== all.length ? ` · ${shown.length} shown` : ""}</span>
          <span className="flex gap-3">
            <button type="button" className="underline" onClick={() => tickShown(true)} data-testid="plan-autopilot-all">Tick all shown</button>
            <button type="button" className="underline" onClick={() => tickShown(false)} data-testid="plan-autopilot-none">Clear all shown</button>
          </span>
        </div>
        <div className="mt-1 max-h-[260px] overflow-y-auto rounded border border-border" data-testid="plan-autopilot-list">
          {kind === "own" && saved === undefined ? <p className="p-2 text-muted-foreground">Loading your strategies…</p> : null}
          {kind === "own" && saved === null ? <p className="p-2 text-muted-foreground" data-testid="plan-autopilot-own-error">Your strategies could not be read. Nothing on this tab will be changed.</p> : null}
          {kind === "own" && saved && all.length === 0 ? <p className="p-2 text-muted-foreground">No strategy of yours is published yet.</p> : null}
          {all.length > 0 && shown.length === 0 ? <p className="p-2 text-muted-foreground">No strategy in this selection.</p> : null}
          {CADENCES.map((c) => {
            const group = shown.filter((r) => r.cadence === c);
            if (group.length === 0) return null;
            return (
              <div key={c}>
                <div className="micro sticky top-0 flex justify-between border-b border-border bg-muted px-2 py-1">
                  <span>{CADENCE_LABEL[c]}</span>
                  <span>{count(group)} of {group.length} ticked</span>
                </div>
                {group.map((r) => (
                  <label key={r.id} className={cn("flex items-center gap-2 border-b border-border px-2 py-1 last:border-b-0", r.lock ? "text-muted-foreground" : "cursor-pointer")} data-testid="plan-autopilot-item" data-id={r.id} data-on={r.on}>
                    <input type="checkbox" checked={r.on} disabled={r.lock !== ""} onChange={(e) => tick(r, e.target.checked)} />
                    <span className="min-w-0 flex-1">
                      {r.name}
                      {r.lock ? <span className="block text-muted-foreground" data-testid="plan-autopilot-lock">{r.lock}</span> : null}
                    </span>
                    <span className="micro rounded border border-border px-1">{r.assets.join(" / ")}</span>
                  </label>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
