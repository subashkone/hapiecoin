"""Test B (the owner, 3 Dec 2026: "test all three"): a stop on the monthly strangle by the MONEY lost on the whole
trade, beside the built stop on each sold option at a multiple of its sale price.

The entries of study_monthly.py (imported with its printing silenced; run without -I from this folder): each monthly
expiry, entered on every day 30 to 44 days before at the bar closing 16:00 UTC, a put and a call sold a percentage of
the spot away on the listed strikes, 100 lots a leg; with wings, a put and a call bought half as far again. Hourly
marks. Entries on one expiry overlap, so the expiries, not the entries, are the independent sample.

Exits:
  held        every leg to settlement.
  stop Nx     a sold option is bought back at the first hourly mark at or above N times its sale price; everything
              else (its wing included) stays to settlement.
  money X     the whole trade is closed at the first hourly bar at which its loss (entry costs included, open legs at
              the mark, a missing mark carried) is at or beyond X times the net premium collected.
  stop 3x + money X   both.
Fee as study_monthly.py. With "slip" every market fill is worse than the mark by the share measured on real fills
(study_stack.py); a settlement pays its fee and no fill cost.

Columns: entries, mean per entry, share positive, worst entry, the exits fired; then by expiry (the mean of its
entries): expiries positive, the worst expiry and its mean, the mean of the expiry means.

Usage: python study_monthly_money_stop.py <monthly cache_dir> <lot_size> <label> [slip]"""
import sys, io, contextlib, datetime as dt
from collections import defaultdict

LABEL = sys.argv[3]
SLIP = len(sys.argv) > 4 and sys.argv[4] == "slip"
sys.argv = [sys.argv[0], sys.argv[1], sys.argv[2], "1000"]
with contextlib.redirect_stdout(io.StringIO()):
    import study_monthly as M

Q, H, LO, HI = M.Q, M.H, 30, 44


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def entries(pct, wings):
    out = []
    for exp in M.exps:
        spot, opts = M.load(exp)
        y, m, d = map(int, exp.split("-"))
        settle = dt.datetime(y, m, d, M.SETTLE_H, tzinfo=M.U)
        last_b = settle - H
        if last_b not in spot:
            continue
        for days in range(HI, LO - 1, -1):
            t0 = settle.replace(hour=15) - dt.timedelta(days=days)
            if t0 not in spot:
                continue
            s0 = spot[t0]
            pk, ck = M.pick(opts, t0, s0, "P", pct=pct), M.pick(opts, t0, s0, "C", pct=pct)
            if pk is None or ck is None:
                continue
            legs = [("P", pk, -1), ("C", ck, -1)]
            if wings:
                wp, wc = M.pick(opts, t0, s0, "P", pct=1.5 * (s0 - pk) / s0), M.pick(opts, t0, s0, "C", pct=1.5 * (ck - s0) / s0)
                if wp is None or wc is None or wp >= pk or wc <= ck:
                    continue
                legs += [("P", wp, 1), ("C", wc, 1)]
            entry = [opts[(k, s)][t0] for k, s, _ in legs]
            credit = sum(-sg * e * Q for (_, _, sg), e in zip(legs, entry))
            if credit <= 0:
                continue
            out.append((exp, spot, opts, t0, last_b, spot[last_b], legs, entry, credit))
    return out


def run(en, mult=None, money=None):
    """(result, fired 0/1)"""
    exp, spot, opts, t0, last_b, ss, legs, entry, credit = en
    s0 = spot[t0]
    real = -sum(M.fee(s0, e) + slip(e, s0) for e in entry)
    live, last, fired, t = list(range(len(legs))), list(entry), 0, t0 + H
    while t <= last_b and any(legs[i][2] < 0 for i in live):
        sp = spot.get(t, ss)
        for i in live:
            px = opts[legs[i][:2]].get(t)
            if px is not None:
                last[i] = px
        for i in list(live):
            if mult is not None and legs[i][2] < 0 and opts[legs[i][:2]].get(t) is not None and last[i] >= mult * entry[i]:
                real += -(last[i] - entry[i]) * Q - M.fee(sp, last[i]) - slip(last[i], sp)
                live.remove(i)
                fired = 1
        if money is not None and live:
            pnl = real + sum(legs[i][2] * (last[i] - entry[i]) * Q for i in live)
            if pnl <= -money * credit:
                real = pnl - sum(M.fee(sp, last[i]) + slip(last[i], sp) for i in live)
                return real, 1
        t += H
    for i in live:
        v = M.intrinsic(legs[i][0], legs[i][1], ss)
        real += legs[i][2] * (v - entry[i]) * Q - M.fee(ss, v)
    return real, fired


count = 0
RULES = [("held", {}), ("stop 2x", dict(mult=2)), ("stop 3x", dict(mult=3)), ("money 0.5", dict(money=0.5)), ("money 1", dict(money=1)),
         ("money 1.5", dict(money=1.5)), ("money 2", dict(money=2)), ("money 3", dict(money=3)), ("stop 3x + money 1", dict(mult=3, money=1)), ("stop 3x + money 2", dict(mult=3, money=2))]
print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: monthly expiries {M.exps[0]} .. {M.exps[-1]}, entered {LO} to {HI} days before, hourly marks, 100 lots a leg")
for pct in (0.08, 0.12):
    for wings in (False, True):
        es = entries(pct, wings)
        if not es:
            continue
        print(f"   -- sold {pct * 100:g} % away{', wings half as far again' if wings else ', no wings'}: {len(es)} entries on {len({e[0] for e in es})} expiries; mean net premium {sum(e[8] for e in es) / len(es):.1f}")
        print(f"   {'':22s} {'n':>4s} {'mean':>8s} {'win':>4s} {'worst':>8s} {'fired':>5s} | {'exp +':>6s} {'worst expiry':>20s} {'mean of exp':>11s}")
        for name, kw in RULES:
            count += 1
            res = [(e[0], run(e, **kw)) for e in es]
            v = [r[0] for _, r in res]
            by = defaultdict(list)
            for exp, r in res:
                by[exp].append(r[0])
            em = {exp: sum(x) / len(x) for exp, x in by.items()}
            w = min(em, key=em.get)
            print(f"   {name:22s} {len(v):4d} {sum(v) / len(v):+8.1f} {100 * sum(1 for x in v if x > 0) / len(v):3.0f}% {min(v):+8.1f} {sum(r[1] for _, r in res):5d} | {sum(1 for x in em.values() if x > 0):2d}/{len(em):2d}  {w} {em[w]:+8.1f} {sum(em.values()) / len(em):+11.1f}")
print(f"   rows: {count}\n")
