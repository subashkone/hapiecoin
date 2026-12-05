"""Winged monthly strangles: trailing the profit after a stop (the owner, 5 Dec 2026, on a winged BTC monthly whose
sold put was stopped and whose bought put then carried a large open profit: "test trailing the wing after a stop").

Entries, fee and fill cost of study_monthly_money_stop.py (imported with its table swallowed; run without -I from
this folder; the same arguments), wings only: each monthly expiry entered on every day 30 to 44 days before, a put
and a call sold a percentage of the spot away with wings half as far again, 100 lots a leg; hourly marks. Entries
on one expiry overlap, so the expiries, not the entries, are the independent sample.

Every rule keeps the stop at triple on each sold option. Nothing else happens until a sold option has been stopped.
From then on the profit of the trade (what was realised, entry costs included, plus the open legs at the mark, a
missing mark carried) is watched:
  hold                     the baseline: the wing and the other side are held to settlement.
  wing out at the stop     the wing of the stopped side is sold in the bar of the stop.
  trail A / G, wing        once the profit has reached A times the net premium, the wing of the stopped side is sold
                           when the profit is at or under (100 - G) % of its best since; the other side stays, with
                           its stop.
  trail A / G, all         the same, and everything is closed.
  take A, wing             the wing of the stopped side is sold once the profit has reached A times the net premium.

Columns: entries, mean per entry, share positive, worst entry, entries with a stop, entries on which the rule
fired; by expiry (the mean of its entries): expiries positive, the worst expiry and its mean; the mean over the
entries with a stop only.

Usage: python study_monthly_wing_trail.py <monthly cache_dir> <lot_size> <label> [slip]"""
import sys, io, contextlib
from collections import defaultdict

with contextlib.redirect_stdout(io.StringIO()):
    import study_monthly_money_stop as S
M, Q, H = S.M, S.Q, S.H
slip = S.slip


def run(en, at_stop=False, trail=None, take=None, everything=False):
    exp, spot, opts, t0, last_b, ss, legs, entry, credit = en
    s0 = spot[t0]
    real = -sum(M.fee(s0, e) + slip(e, s0) for e in entry)
    live, last, t = list(range(len(legs))), list(entry), t0 + H
    wings, armed, peak, stopped, fired = [], False, 0.0, 0, 0

    def close(i, sp):
        nonlocal real
        real += legs[i][2] * (last[i] - entry[i]) * Q - M.fee(sp, last[i]) - slip(last[i], sp)
        live.remove(i)

    while t <= last_b and live:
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
                stopped = 1
                w = [j for j in live if legs[j][2] > 0 and legs[j][0] == legs[i][0]]
                if at_stop:
                    for j in w:
                        close(j, sp)
                        fired = 1
                else:
                    wings += w
        wings = [j for j in wings if j in live]
        if stopped and wings:
            pnl = real + sum(legs[i][2] * (last[i] - entry[i]) * Q for i in live)
            out = take is not None and pnl >= take * credit
            if trail is not None:
                if not armed and pnl >= trail[0] * credit:
                    armed, peak = True, pnl
                elif armed:
                    peak = max(peak, pnl)
                    out = peak > 0 and pnl <= (1 - trail[1]) * peak
            if out:
                fired = 1
                for j in (list(live) if everything else wings):
                    close(j, sp)
                wings = []
                if everything:
                    return real, stopped, fired
        t += H
    for i in live:
        v = M.intrinsic(legs[i][0], legs[i][1], ss)
        real += legs[i][2] * (v - entry[i]) * Q - M.fee(ss, v)
    return real, stopped, fired


RULES = [("hold", {}), ("wing out at the stop", dict(at_stop=True))]
for a in (0, 1, 2, 4):
    for g in (25, 33, 50):
        RULES.append((f"trail {a} / {g}, wing", dict(trail=(a, g / 100))))
for a in (1, 2):
    for g in (33, 50):
        RULES.append((f"trail {a} / {g}, all", dict(trail=(a, g / 100), everything=True)))
RULES += [(f"take {a}, wing", dict(take=a)) for a in (1, 2, 4, 6)]
count = 0
print(f"## {S.LABEL}{' WITH SLIPPAGE' if S.SLIP else ''}: monthly expiries {M.exps[0]} .. {M.exps[-1]}, entered {S.LO} to {S.HI} days before, hourly marks, 100 lots a leg, with wings; every rule with the stop at triple")
for pct in (0.08, 0.12):
    es = S.entries(pct, True)
    if not es:
        continue
    print(f"   -- sold {pct * 100:g} % away, wings half as far again: {len(es)} entries on {len({e[0] for e in es})} expiries; mean net premium {sum(e[8] for e in es) / len(es):.1f}")
    print(f"   {'':24s} {'n':>4s} {'mean':>8s} {'win':>4s} {'worst':>8s} {'stops':>5s} {'fired':>5s} | {'exp +':>6s} {'worst expiry':>20s} | {'mean, stopped':>13s}")
    for name, kw in RULES:
        count += 1
        res = [(e[0], run(e, **kw)) for e in es]
        v = [r[0] for _, r in res]
        st = [r[0] for _, r in res if r[1]]
        by = defaultdict(list)
        for exp, r in res:
            by[exp].append(r[0])
        em = {exp: sum(x) / len(x) for exp, x in by.items()}
        w = min(em, key=em.get)
        print(f"   {name:24s} {len(v):4d} {sum(v) / len(v):+8.1f} {100 * sum(1 for x in v if x > 0) / len(v):3.0f}% {min(v):+8.1f} {len(st):5d} {sum(r[2] for _, r in res):5d} | {sum(1 for x in em.values() if x > 0):2d}/{len(em):2d}  {w} {em[w]:+8.1f} | {sum(st) / len(st) if st else 0:+13.1f}")
    stopped_by = defaultdict(int)
    for e in es:
        stopped_by[e[0]] += run(e)[1]
    print("   entries with a stop, by expiry: " + ", ".join(f"{k} {v}" for k, v in sorted(stopped_by.items()) if v))
print(f"   rows: {count}\n")
