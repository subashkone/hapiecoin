"""Monthly strangles: trail or take the profit, and what to do with the other sold option after a stop (the owner,
4 Dec 2026: the monthlies were in profit, turned negative and were stopped; the other legs are still open).

The entries, fee and fill cost of study_monthly_money_stop.py (imported with its table swallowed; run without -I
from this folder; the same arguments): each monthly expiry entered on every day 30 to 44 days before, a put and a
call sold a percentage of the spot away, 100 lots a leg, with or without wings half as far again; hourly marks.
Entries on one expiry overlap, so the expiries, not the entries, are the independent sample.

Every rule keeps the stop at triple on each sold option (its wing stays). On top of it:
  take X          the whole trade is closed at the first bar its profit is at or above X % of the net premium.
  trail A / G     once the profit has reached A % of the net premium, the whole trade is closed when the profit is at
                  or under (100 - G) % of its best since.
  after a stop:   close all        everything is closed at the bar of the first stop.
                  buy back at N    the other sold option is bought back once its mark is at or under N % of its own
                                   sale price (its wing stays).
                  trail the other  the other sold option is bought back once its own profit has given back half of
                                   its best since the stop.
The profit is what was realised (entry costs included) plus the open legs at the mark (a missing mark carried).

Columns as study_monthly_money_stop.py: entries, mean per entry, share positive, worst entry, how many entries the
rule closed; by expiry (the mean of its entries): expiries positive, the worst expiry and its mean, the mean of the
expiry means.

Usage: python study_monthly_trail.py <monthly cache_dir> <lot_size> <label> [slip]"""
import sys, io, contextlib
from collections import defaultdict

with contextlib.redirect_stdout(io.StringIO()):
    import study_monthly_money_stop as S
M, Q, H = S.M, S.Q, S.H
slip = S.slip


def run(en, take=None, trail=None, close_all=False, bb=None, rest=None):
    exp, spot, opts, t0, last_b, ss, legs, entry, credit = en
    s0 = spot[t0]
    real = -sum(M.fee(s0, e) + slip(e, s0) for e in entry)
    live, last, t = list(range(len(legs))), list(entry), t0 + H
    stopped, armed, peak, fired = False, False, 0.0, 0
    rest_peak = {}

    def close(i, sp):
        nonlocal real
        real += legs[i][2] * (last[i] - entry[i]) * Q - M.fee(sp, last[i]) - slip(last[i], sp)
        live.remove(i)

    while t <= last_b and any(legs[i][2] < 0 for i in live):
        sp = spot.get(t, ss)
        fresh = set()
        for i in live:
            px = opts[legs[i][:2]].get(t)
            if px is not None:
                last[i] = px
                fresh.add(i)
        for i in [i for i in live if legs[i][2] < 0 and i in fresh]:
            if last[i] >= 3 * entry[i]:
                close(i, sp)
                stopped = True
                for o in live:
                    if legs[o][2] < 0:
                        rest_peak[o] = 0.0
            elif stopped and bb is not None and last[i] <= bb * entry[i]:
                close(i, sp)
                fired = 1
            elif stopped and rest is not None and i in rest_peak:
                p = (entry[i] - last[i]) * Q
                rest_peak[i] = max(rest_peak[i], p)
                if rest_peak[i] > 0 and p <= (1 - rest) * rest_peak[i]:
                    close(i, sp)
                    fired = 1
        if live and any(legs[i][2] < 0 for i in live):
            pnl = real + sum(legs[i][2] * (last[i] - entry[i]) * Q for i in live)
            out = (close_all and stopped) or (take is not None and pnl >= take * credit)
            if trail is not None:
                if not armed and pnl >= trail[0] * credit:
                    armed, peak = True, pnl
                elif armed:
                    peak = max(peak, pnl)
                    out = out or pnl <= (1 - trail[1]) * peak
            if out:
                for i in list(live):
                    close(i, sp)
                return real, 1
        t += H
    for i in live:
        v = M.intrinsic(legs[i][0], legs[i][1], ss)
        real += legs[i][2] * (v - entry[i]) * Q - M.fee(ss, v)
    return real, fired


RULES = [("stop 3x only", {}), ("take 35", dict(take=0.35)), ("take 50", dict(take=0.5)), ("take 75", dict(take=0.75)),
         ("trail 25 / give 50", dict(trail=(0.25, 0.5))), ("trail 30 / give 30", dict(trail=(0.3, 0.3))), ("trail 50 / give 20", dict(trail=(0.5, 0.2))),
         ("trail 50 / give 30", dict(trail=(0.5, 0.3))), ("trail 50 / give 50", dict(trail=(0.5, 0.5))), ("trail 70 / give 20", dict(trail=(0.7, 0.2))),
         ("after a stop: close all", dict(close_all=True)), ("after a stop: buy back at 20", dict(bb=0.2)), ("after a stop: buy back at 50", dict(bb=0.5)),
         ("after a stop: trail the other", dict(rest=0.5)), ("take 50 + after a stop: close all", dict(take=0.5, close_all=True))]
count = 0
print(f"## {S.LABEL}{' WITH SLIPPAGE' if S.SLIP else ''}: monthly expiries {M.exps[0]} .. {M.exps[-1]}, entered {S.LO} to {S.HI} days before, hourly marks, 100 lots a leg; every rule with the stop at triple")
for pct in (0.08, 0.12):
    for wings in (False, True):
        es = S.entries(pct, wings)
        if not es:
            continue
        print(f"   -- sold {pct * 100:g} % away{', wings half as far again' if wings else ', no wings'}: {len(es)} entries on {len({e[0] for e in es})} expiries; mean net premium {sum(e[8] for e in es) / len(es):.1f}")
        print(f"   {'':36s} {'n':>4s} {'mean':>8s} {'win':>4s} {'worst':>8s} {'fired':>5s} | {'exp +':>6s} {'worst expiry':>20s} {'mean of exp':>11s}")
        for name, kw in RULES:
            count += 1
            res = [(e[0], run(e, **kw)) for e in es]
            v = [r[0] for _, r in res]
            by = defaultdict(list)
            for exp, r in res:
                by[exp].append(r[0])
            em = {exp: sum(x) / len(x) for exp, x in by.items()}
            w = min(em, key=em.get)
            print(f"   {name:36s} {len(v):4d} {sum(v) / len(v):+8.1f} {100 * sum(1 for x in v if x > 0) / len(v):3.0f}% {min(v):+8.1f} {sum(r[1] for _, r in res):5d} | {sum(1 for x in em.values() if x > 0):2d}/{len(em):2d}  {w} {em[w]:+8.1f} {sum(em.values()) / len(em):+11.1f}")
print(f"   rows: {count}\n")
