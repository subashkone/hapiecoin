/**
 * An exit of a LIVE trade that did not finish (ADR-160, HC-TR-318..320; GAPS #193 a).
 *
 * A rule that fires on a live trade sends one order per leg. When an order is refused, fails, rests unfilled, or a
 * bought leg is held back because the sold leg it covers is still open (ADR-158), the rule ends as "partial" and legs
 * stay open with the rule spent. Before this module nothing followed that up: one alert, to the rule's own channels
 * (push and Telegram for Autopilot's rules, so nothing outside the app without Telegram), and the trade sat open.
 *
 * Here: a live trade is "unfinished" while a rule of it that fired left open what it was to close. That is a rule that
 * ended partial, or one that was claimed and never wrote how it ended (the server stopped mid-exit) and is older than
 * the grace; and, for a rule on one leg, that leg still open, for a rule on the whole trade, any leg still open. EVERY
 * fired rule is looked at, not the latest: a later clean exit of another leg does not hide an earlier one that failed.
 *
 * Past a short grace (the reconciler confirms an order that was merely still filling within seconds) the sweep marks
 * the trade, pauses the Autopilot mandates of its exchange account, and reminds the trader by email (and Telegram when
 * linked) until the trade is closed. The live entry and the resume of a mandate look at the same condition for the
 * mandate's exchange account, without the grace.
 *
 * NOTHING HERE SENDS AN ORDER. Closing what is left is the trader's own action (GAPS #193).
 */
import { MANDATE_EXIT_INCOMPLETE } from "@hapiecoin/schema";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { writeAudit } from "./audit.js";
import { type Db } from "./db/client.js";
import { autopilotMandates, autopilotRuns, strategies, strategyLegs, strategyRules, users } from "./db/schema.js";
import type { AppDeps } from "./routes/shared.js";

/** An exit younger than this is left alone: its orders may only be still filling. */
export const EXIT_GRACE_MS = 2 * 60_000;
/** The second reminder, counted from the first (which goes out when the trade is marked). */
export const EXIT_SECOND_REMINDER_MS = 13 * 60_000;
/** Every later reminder, counted from the one before. */
export const EXIT_REMINDER_EVERY_MS = 60 * 60_000;
/** What stands for the note of a rule that was claimed and never wrote how its exit ended. */
export const EXIT_NEVER_REPORTED = "A rule of this trade fired and its exit never reported how it ended: what reached the exchange is not known. Check what your exchange account holds for this trade before anything else, and use Reconcile on the trade if the two differ";

type StrategyRow = typeof strategies.$inferSelect;
export interface UnfinishedExit {
  strategy: StrategyRow;
  /** When the earliest of its unfinished rules fired. */
  firedAt: Date;
  /** What the engine wrote on those rules: which legs went, which did not, and what to do. */
  note: string;
  /** The symbols those rules were to close and left open: every open leg for a rule on the whole trade, its own leg for a rule on one leg. */
  open: string[];
  /** Whether one of those rules was on the whole trade; false when each was on one leg, and the other legs are held on purpose. */
  whole: boolean;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The live trades with a fired rule that left open what it was to close; of one trader's exchange account when given.
 * A rule that has no outcome yet and is younger than `graceMs` is still running and is not counted.
 */
export async function unfinishedExits(db: Pick<Db, "select">, now: Date, of?: { userId: string; accountId: string }, graceMs = EXIT_GRACE_MS): Promise<UnfinishedExit[]> {
  const rows = await db
    .select({ strategy: strategies, scope: strategyRules.scope, legId: strategyRules.legId, firedAt: strategyRules.firedAt, outcome: strategyRules.outcome, note: strategyRules.note })
    .from(strategyRules)
    .innerJoin(strategies, eq(strategyRules.strategyId, strategies.id))
    .where(and(eq(strategies.status, "live"), eq(strategyRules.state, "fired"), isNotNull(strategyRules.firedAt), ...(of ? [eq(strategies.userId, of.userId), eq(strategies.accountId, of.accountId)] : [])));
  const suspect = rows.filter((r) => r.outcome === "partial" || (r.outcome === null && now.getTime() - r.firedAt!.getTime() >= graceMs));
  if (suspect.length === 0) return [];
  const legs = await db
    .select({ id: strategyLegs.id, strategyId: strategyLegs.strategyId, symbol: strategyLegs.symbol })
    .from(strategyLegs)
    .where(and(inArray(strategyLegs.strategyId, [...new Set(suspect.map((r) => r.strategy.id))]), eq(strategyLegs.status, "open")));
  const out = new Map<string, UnfinishedExit>();
  for (const r of suspect) {
    const open = legs.filter((l) => l.strategyId === r.strategy.id);
    // a rule on one leg left that leg open; a rule on the whole trade left every leg that is still open
    const whole = !(r.scope === "leg" && r.legId !== null);
    const left = (whole ? open : open.filter((l) => l.id === r.legId)).map((l) => l.symbol);
    if (left.length === 0) continue;
    const note = r.outcome === null ? EXIT_NEVER_REPORTED : (r.note ?? "");
    const seen = out.get(r.strategy.id);
    if (!seen) out.set(r.strategy.id, { strategy: r.strategy, firedAt: r.firedAt!, note, open: left, whole });
    else {
      if (r.firedAt!.getTime() < seen.firedAt.getTime()) seen.firedAt = r.firedAt!;
      seen.note = [seen.note, note].filter((n) => n !== "").join("\n");
      seen.open = [...new Set([...seen.open, ...left])];
      seen.whole = seen.whole || whole;
    }
  }
  return [...out.values()];
}

/**
 * Whether a trader's exchange account holds a live trade whose exit did not finish: nothing new is entered live on that
 * account, and no mandate on it is resumed, until that trade is closed. By the account, not the mandate: a mandate
 * ended and signed again is a new mandate on the same account. Without the grace: an exit that has not written how it
 * ended counts at once here, whether it is still running or the server stopped in the middle of it.
 */
export async function hasUnfinishedExit(db: Pick<Db, "select">, now: Date, of: { userId: string; accountId: string }): Promise<boolean> {
  return (await unfinishedExits(db, now, of, 0)).length > 0;
}

/** When the next reminder of a marked trade is due. */
export function nextReminderAt(markedAt: Date, remindedAt: Date | null): Date {
  if (remindedAt === null) return markedAt;
  const second = markedAt.getTime() + EXIT_SECOND_REMINDER_MS;
  return new Date(remindedAt.getTime() < second ? second : remindedAt.getTime() + EXIT_REMINDER_EVERY_MS);
}

export interface ExitAttentionReport {
  marked: number;
  paused: number;
  reminded: number;
  cleared: number;
  failed: number;
}

type SweepDeps = Pick<AppDeps, "db" | "logger" | "mailer" | "telegram" | "config">;

/**
 * One pass. Marks, pauses, reminds and clears; sends no order. Every step is claimed by a conditional update, so two
 * passes (or two servers) do each once. The steps of a trade fail apart: a pause that cannot be written does not hold
 * the reminder back, and a failure on one trade does not stop the pass.
 */
export async function sweepUnfinishedExits(deps: SweepDeps, now: Date): Promise<ExitAttentionReport> {
  const report: ExitAttentionReport = { marked: 0, paused: 0, reminded: 0, cleared: 0, failed: 0 };
  const failed = (s: Pick<StrategyRow, "id">, step: string, e: unknown): void => {
    report.failed += 1;
    deps.logger.warn({ strategyId: s.id, step, reason: errorText(e) }, "exit attention: a step failed on this pass");
  };
  const found = await unfinishedExits(deps.db, now);
  const still = new Set(found.map((f) => f.strategy.id));

  // a marked trade that is still live but no longer unfinished (a sync closed what was left) loses its mark; a trade
  // that closed keeps it as the record of what happened
  const markedLive = await deps.db.select({ id: strategies.id }).from(strategies).where(and(eq(strategies.status, "live"), isNotNull(strategies.exitIncompleteAt)));
  for (const m of markedLive) {
    if (still.has(m.id)) continue;
    try {
      await deps.db.update(strategies).set({ exitIncompleteAt: null, exitRemindedAt: null, updatedAt: now }).where(and(eq(strategies.id, m.id), eq(strategies.status, "live")));
      report.cleared += 1;
    } catch (e) {
      failed(m, "clear", e);
    }
  }

  for (const f of found) {
    if (now.getTime() - f.firedAt.getTime() < EXIT_GRACE_MS) continue;
    const s = f.strategy;
    let markedAt = s.exitIncompleteAt;
    if (markedAt === null) {
      try {
        const claimed = await deps.db.update(strategies).set({ exitIncompleteAt: now, updatedAt: now }).where(and(eq(strategies.id, s.id), eq(strategies.status, "live"), isNull(strategies.exitIncompleteAt))).returning({ id: strategies.id });
        if (claimed.length === 0) continue; // another pass took it, and goes on with it
        markedAt = now;
        report.marked += 1;
        deps.logger.warn({ strategyId: s.id, open: f.open, mandateId: s.autopilotMandateId }, "a live exit did not finish; the trade is marked");
      } catch (e) {
        failed(s, "mark", e);
        continue;
      }
      try {
        await writeAudit(deps.db, { actorId: null, action: "strategy.exit_incomplete", target: `strategy:${s.id}`, before: null, after: { firedAt: f.firedAt.toISOString(), open: f.open, mandateId: s.autopilotMandateId } });
      } catch (e) {
        failed(s, "audit", e);
      }
    }
    // The mandates are paused on every pass while one is still active: a server that stopped between the mark and the
    // pause must not leave one entering. For an Autopilot trade: its own mandate and every active mandate of the trader
    // on the same exchange account (one ended and signed again is a new mandate there).
    if (s.autopilotMandateId !== null) {
      try {
        const reason = `${MANDATE_EXIT_INCOMPLETE}: an exit of "${s.name}" did not finish and ${leftWords(f)} (${f.open.join(", ")}). No order was sent to close ${f.open.length === 1 ? "it" : "them"}. Close ${f.open.length === 1 ? "it" : "them"} on the Desk, then resume this mandate here: it does not resume by itself`;
        const paused = await deps.db
          .update(autopilotMandates)
          .set({ state: "paused", pausedAt: now, pauseReason: reason.slice(0, 500), updatedAt: now })
          .where(and(eq(autopilotMandates.state, "active"), s.accountId === null ? eq(autopilotMandates.id, s.autopilotMandateId) : or(eq(autopilotMandates.id, s.autopilotMandateId), and(eq(autopilotMandates.userId, s.userId), eq(autopilotMandates.accountId, s.accountId)))))
          .returning({ id: autopilotMandates.id });
        if (paused.length > 0) {
          report.paused += paused.length;
          deps.logger.warn({ strategyId: s.id, mandateIds: paused.map((p) => p.id) }, "a live exit did not finish; mandate paused");
          if (s.autopilotPlaybookId !== null) await deps.db.insert(autopilotRuns).values({ userId: s.userId, playbookId: s.autopilotPlaybookId, venue: s.venue, asset: s.asset, kind: "noted", reason: `Live: ${reason}`.slice(0, 500), strategyId: s.id, detail: { mode: "live", mandateId: s.autopilotMandateId }, at: now });
          await writeAudit(deps.db, { actorId: null, action: "autopilot.live_exit_incomplete", target: `strategy:${s.id}`, before: null, after: { mandateIds: paused.map((p) => p.id), open: f.open, mandatePaused: true } });
        }
      } catch (e) {
        failed(s, "pause", e);
      }
    }
    if (now.getTime() < nextReminderAt(markedAt, s.exitRemindedAt).getTime()) continue;
    try {
      // claimed against the value read, so a second pass at the same moment sends nothing
      const claim = await deps.db
        .update(strategies)
        .set({ exitRemindedAt: now })
        .where(and(eq(strategies.id, s.id), eq(strategies.status, "live"), s.exitRemindedAt === null ? isNull(strategies.exitRemindedAt) : eq(strategies.exitRemindedAt, s.exitRemindedAt)))
        .returning({ id: strategies.id });
      if (claim.length === 0) continue;
      await remind(deps, s, f);
      report.reminded += 1;
    } catch (e) {
      failed(s, "remind", e);
    }
  }
  return report;
}

/** "2 options it was to close are still open". */
const leftWords = (f: Pick<UnfinishedExit, "open">): string => `${f.open.length} ${f.open.length === 1 ? "option it was to close is" : "options it was to close are"} still open`;

/** Email always, Telegram when the trader linked it: whatever channels the rule had (ADR-160). A failed send is logged, never thrown. */
async function remind(deps: SweepDeps, s: StrategyRow, f: UnfinishedExit): Promise<void> {
  // the trade's row exists, so its owner does: a deleted user takes their trades with them
  const [owner] = await deps.db.select({ email: users.email, telegramChatId: users.telegramChatId }).from(users).where(eq(users.id, s.userId)).limit(1);
  const user = owner!;
  const subject = `Exit incomplete · ${s.name}`;
  const text = [
    `An exit of your live trade "${s.name}" did not finish. ${leftWords(f)[0]!.toUpperCase()}${leftWords(f).slice(1)}: ${f.open.join(", ")}.`,
    f.note,
    `HapieCoin has sent no order to close what is left and will not. On the Live tab of the Desk, open the trade: if it shows an order still with the exchange, press Sync first. ${f.whole ? "Then press Square off all, which buys the sold options back first and then sells the bought ones." : `Then close ${f.open.length === 1 ? "that option" : "those options"} from the trade's Details. The exit was on ${f.open.length === 1 ? "that option" : "those options"} alone: the other options of the trade are not part of it.`}`,
    ...(s.autopilotMandateId === null ? [] : ["Autopilot enters nothing live on this exchange account while this is open. A mandate paused for it does not resume by itself: resume it on the Autopilot screen afterwards."]),
    `You will be reminded until ${f.whole ? "the trade is closed" : f.open.length === 1 ? "that option is closed" : "those options are closed"}.`,
    `${deps.config.webUrl}/desk`,
  ]
    .filter((l) => l !== "")
    .join("\n\n");
  try {
    await deps.mailer.sendAlert({ email: user.email, subject: `HapieCoin · ${subject}`, text });
  } catch (e) {
    deps.logger.warn({ userId: s.userId, reason: errorText(e) }, "exit reminder mail failed");
  }
  if (user.telegramChatId && deps.telegram) {
    try {
      await deps.telegram.sendMessage(user.telegramChatId, `HapieCoin · ${subject}\n${text}`);
    } catch (e) {
      deps.logger.warn({ userId: s.userId, reason: errorText(e) }, "exit reminder telegram failed");
    }
  }
}

/** Start the periodic pass; returns the stop function. Overlapping passes are skipped; a pass that fails is logged. */
export function startExitAttention(deps: SweepDeps, intervalMs = 30_000): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await sweepUnfinishedExits(deps, new Date());
      if (r.marked || r.paused || r.reminded || r.cleared || r.failed) deps.logger.info(r, "exit attention pass");
    } catch (e) {
      deps.logger.warn({ reason: errorText(e) }, "exit attention pass failed");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
