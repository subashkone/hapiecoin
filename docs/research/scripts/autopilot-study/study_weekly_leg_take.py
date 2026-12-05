"""Friday weekly strangles: a take on each sold option by itself (the owner, 5 Dec 2026: "test per-leg take on the
weeklies"), against a take on the whole trade and against no take.

Entries, fee and fill cost as study_combined_book.py in its weekly mode (study_exits.py imported; run without -I
from this folder): one entry per weekly expiry, a put and a call sold <percent> of the spot away, 100 lots a leg,
hourly marks. With "slip" every market fill is worse than the mark by the share measured on real fills; a leg left
to settlement pays its fee and no fill cost. Every rule keeps a stop on each sold option, at double or at triple.

  no take              the stop only.
  whole N              the whole trade closed at the first bar it is ahead by N % of the premium collected
                       (before the entry costs, as the built "take half").
  leg N                a sold option is bought back alone once its mark is at or under (100 - N) % of its own sale
                       price, that is once it has earned N % of its own premium; the other stays with its stop.
  leg N after a stop   the same, but only after the other sold option has been stopped (what the profit steps did
                       to the call on 5 Dec 2026).
  leg N + whole 50     both: whichever comes first.

Columns: weeks, mean per week, share of weeks positive, worst week, total, the two halves of the period, how many
sold options the per-leg take closed, how many weeks the whole-trade take closed.

Usage: python study_weekly_leg_take.py <weekly cache> <lot> 60 <entry hours before> <percent away> "" "" <label> [slip]"""
import sys
import study_exits as X

Q = X.Q
LABEL = sys.argv[8]
SLIP = len(sys.argv) > 9 and sys.argv[9] == "slip"


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def run(tr, mult, whole=None, leg=None, after_stop=False):
    sp0 = tr.spot[tr.t0]
    costs = tr.fee_in + sum(slip(e, sp0) for e in tr.entry)
    live, realised, t = list(range(len(tr.legs))), -costs, tr.t0 + X.BAR
    stopped, legs_taken = False, 0
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        px = {i: tr.series[i].get(t) for i in live}
        for i in list(live):
            if px[i] is not None and px[i] >= mult * tr.entry[i]:
                realised += -(px[i] - tr.entry[i]) * Q - X.fee(sp, px[i]) - slip(px[i], sp)
                live.remove(i)
                stopped = True
        for i in list(live):
            if leg is not None and px[i] is not None and px[i] <= (1 - leg) * tr.entry[i] and (stopped or not after_stop):
                realised += -(px[i] - tr.entry[i]) * Q - X.fee(sp, px[i]) - slip(px[i], sp)
                live.remove(i)
                legs_taken += 1
        if whole is not None and live and all(px[i] is not None for i in live):
            rest = sum(-(px[i] - tr.entry[i]) * Q for i in live)
            if (realised + costs + rest) / tr.credit >= whole:
                return realised + rest - sum(X.fee(sp, px[i]) + slip(px[i], sp) for i in live), legs_taken, 1
        t += X.BAR
    return realised + sum(tr.settle_leg(i) for i in live), legs_taken, 0


RULES = [("no take", {}), ("whole 50", dict(whole=0.5)), ("whole 75", dict(whole=0.75))]
RULES += [(f"leg {n}", dict(leg=n / 100)) for n in (50, 60, 75, 80, 90)]
RULES += [(f"leg {n} after a stop", dict(leg=n / 100, after_stop=True)) for n in (50, 75, 90)]
RULES += [(f"leg {n} + whole 50", dict(leg=n / 100, whole=0.5)) for n in (50, 75, 90)]
trades = sorted(X.trades, key=lambda x: x[0])
n, h = len(trades), len(trades) // 2
print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: weekly expiries {trades[0][0]} .. {trades[-1][0]}, {n} weeks, each side {X.PCT * 100:g} % away, hourly marks, 100 lots a leg")
count = 0
for mult in (2, 3):
    print(f"   -- stop at {'double' if mult == 2 else 'triple'} on each sold option")
    print(f"   {'':24s} {'n':>3s} {'mean':>7s} {'win':>4s} {'worst':>8s} {'total':>8s} {'1st half':>9s} {'2nd half':>9s} {'legs':>5s} {'whole':>5s}")
    for name, kw in RULES:
        count += 1
        res = [run(tr, mult, **kw) for _, tr in trades]
        v = [r[0] for r in res]
        print(f"   {name:24s} {n:3d} {sum(v) / n:+7.1f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {min(v):+8.1f} {sum(v):+8.1f} {sum(v[:h]):+9.1f} {sum(v[h:]):+9.1f} {sum(r[1] for r in res):5d} {sum(r[2] for r in res):5d}")
print(f"   rows: {count}\n")
