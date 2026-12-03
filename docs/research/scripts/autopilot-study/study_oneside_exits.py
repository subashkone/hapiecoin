"""Profit exits on "one side after a move" (the owner, 3 Dec 2026: "Why don't we book or trial this strategy around
50% profit and also buy back at 5 and create a new strategy?").

The built strategy: the evening strangle of study_exits.py (imported; run without -I from this folder, on a daily
cache), but after a rise of more than 1 % in the 24 hours before the entry only the put is sold, after a fall of more
than 1 % only the call, otherwise both; a stop on each sold option at a multiple of its sale price; held to
settlement. A day with no spot history 24 hours before the entry sells both sides (as study_combo.py).

The exits tried on top, alone and together:
  take X       everything is closed the first time the trade is ahead by X of the premium sold.
  trail X, g   from a profit of X of the premium, everything is closed when the profit gives back g of its best.
  lock X > Y   once the profit has reached X, everything is closed when it falls back to Y.
  buy back     a sold option is bought back when its mark is at or under a fixed price (BTC 5, ETH 0.25).
Profit shares are of the premium sold that day, before the entry costs. Fills at the mark of the 5-minute bar. Fee as
study_exits.py. With "slip" every market fill is worse than the mark by the share measured on real fills
(study_stack.py); a leg left to settlement pays its fee and no fill cost.

Columns: mean per day, share of days positive, total, worst day, worst three, worst seven days in a row, largest
drawdown, the two halves; then the same strategy on the one-side days alone (days, mean, share positive, worst) and
on the days both sides were sold (days, mean).

Usage: python study_oneside_exits.py <daily cache> <lot> 5 20 <percent away> "" "" <label> <stop multiple> <buy-back mark> [slip]"""
import os, sys, datetime as dt
import study_exits as X

LABEL, MULT, MARK = sys.argv[8], float(sys.argv[9]), float(sys.argv[10])
SLIP = len(sys.argv) > 11 and sys.argv[11] == "slip"
Q, MOVE_H, MOVE_PCT = X.Q, 24, 1.0

spot_all = {}
for e in sorted(os.listdir(X.CACHE)):
    if os.path.isdir(os.path.join(X.CACHE, e)):
        spot_all.update(X.load(e)[0])


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def sides(tr):
    past = spot_all.get(tr.t0 - dt.timedelta(hours=MOVE_H))
    if past is None:
        return list(range(len(tr.legs)))
    r = 100 * (spot_all[tr.t0] / past - 1)
    want = "P" if r > MOVE_PCT else "C" if r < -MOVE_PCT else None
    return [i for i, (kind, _) in enumerate(tr.legs) if want is None or kind == want]


def run(tr, one_side=True, take=None, trail=None, lock=None, mark=None):
    live = sides(tr) if one_side else list(range(len(tr.legs)))
    sp0 = tr.spot[tr.t0]
    costs_in = sum(X.fee(sp0, tr.entry[i]) + slip(tr.entry[i], sp0) for i in live)
    credit = sum(tr.entry[i] * Q for i in live)
    realised, t, best, floor = -costs_in, tr.t0 + X.BAR, None, None
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        px = {i: tr.series[i].get(t) for i in live}
        for i in list(live):
            if px[i] is None:
                continue
            if px[i] >= MULT * tr.entry[i] or (mark is not None and px[i] <= mark):
                realised += -(px[i] - tr.entry[i]) * Q - X.fee(sp, px[i]) - slip(px[i], sp)
                live.remove(i)
        if live and all(px[i] is not None for i in live):
            rest = sum(-(px[i] - tr.entry[i]) * Q for i in live)
            total = (realised + costs_in + rest) / credit
            close = take is not None and total >= take
            if trail is not None and (best is not None or total >= trail[0]):
                best = total if best is None else max(best, total)
                if total <= best * (1 - trail[1]):
                    close = True
            if lock is not None and total >= lock[0]:
                floor = lock[1]
            if floor is not None and total <= floor:
                close = True
            if close:
                return realised + rest - sum(X.fee(sp, px[i]) + slip(px[i], sp) for i in live)
        t += X.BAR
    return realised + sum(tr.settle_leg(i) for i in live)


trades = sorted(X.trades, key=lambda x: x[0])
n = len(trades)
single = [len(sides(tr)) == 1 for _, tr in trades]
count = 0


def line(label, **kw):
    global count
    count += 1
    v = [run(tr, **kw) for _, tr in trades]
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    one = [x for x, s in zip(v, single) if s]
    two = [x for x, s in zip(v, single) if not s]
    tail = ""
    if kw.get("one_side", True):
        tail = f" | {len(one):3d} {sum(one) / len(one):+7.2f} {100 * sum(1 for x in one if x > 0) / len(one):3.0f}% {min(one):+7.1f} | {len(two):3d} {sum(two) / len(two):+7.2f}"
    print(f"   {label:44s} {sum(v) / n:+7.2f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {sum(v):+7.0f} {min(v):+7.1f} {sum(sorted(v)[:3]):+8.1f} {min(sum(v[i:i + 7]) for i in range(n - 6)):+8.1f} {-dd:+8.1f} {f'{sum(v[:n // 2]):+.0f}/{sum(v[n // 2:]):+.0f}':>11s}{tail}")


none = sum(1 for _, tr in trades if spot_all.get(tr.t0 - dt.timedelta(hours=MOVE_H)) is None)
print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: {n} days ({trades[0][0]} .. {trades[-1][0]}), each side {X.PCT * 100:g} % away, entered {X.ENTRY:g} h before settlement; stop {MULT:g}x on every sold option in every row; one side sold on {sum(single)} days; {none} days without the 24 h history sell both")
print(f"   {'':44s} {'mean':>7s} {'win':>4s} {'total':>7s} {'worst':>7s} {'worst 3':>8s} {'worst 7d':>8s} {'drawdown':>8s} {'halves':>11s} | one-side days: n, mean, win, worst | both: n, mean")
line("both sides every day (the plain strangle)", one_side=False)
line("one side after a move (as built)")
bb = f"buy back at {MARK:g}"
for label, kw in ((bb, {}), ("take 30 %", dict(take=0.3)), ("take 50 %", dict(take=0.5)), ("take 70 %", dict(take=0.7)),
                  ("trail from 50 %, give back 20 %", dict(trail=(0.5, 0.2))), ("trail from 50 %, give back 30 %", dict(trail=(0.5, 0.3))),
                  ("trail from 30 %, give back 20 %", dict(trail=(0.3, 0.2))), ("trail from 70 %, give back 20 %", dict(trail=(0.7, 0.2))),
                  ("lock 50 > 25", dict(lock=(0.5, 0.25)))):
    if kw:
        line("one side + " + label, **kw)
    line("one side + " + (label + " + " + bb if kw else bb), mark=MARK, **kw)
print(f"   rows: {count}\n")
