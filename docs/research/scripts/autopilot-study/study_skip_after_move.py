"""Test C (the owner, 3 Dec 2026: "test all three"): after a very large day, skip the evening strangle or sell it
further away.

The evening strangle of study_exits.py (imported; run without -I from this folder, on a daily cache), each side a
percentage of the spot away, a stop on each sold option at a multiple of its sale price, held to settlement. The
size of the day is the spot's change over the 24 hours before the entry bar, either way, known at the entry (a day
without that history trades as usual).
  skip    no trade that evening when the change is beyond the threshold (the day counts as zero).
  widen   that evening each side is sold twice as far away, on the listed strikes; if there is no price, no trade.
Fee as study_exits.py. With "slip" every market fill is worse than the mark by the share measured on real fills
(study_stack.py); a leg left to settlement pays its fee and no fill cost.

Columns: mean per day over ALL days, share of days positive, total, worst day, worst three, worst seven days in a
row, largest drawdown; then the evenings beyond the threshold: how many, what the usual trade made on them (sum and
mean), and what the rule made on them (sum).

Usage: python study_skip_after_move.py <daily cache> <lot> 5 20 <percent away> "" "" <label> [slip]"""
import os, sys, datetime as dt
import study_exits as X

LABEL = sys.argv[8]
SLIP = len(sys.argv) > 9 and sys.argv[9] == "slip"
Q = X.Q
spot_all = {}
for e in sorted(os.listdir(X.CACHE)):
    if os.path.isdir(os.path.join(X.CACHE, e)):
        spot_all.update(X.load(e)[0])


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def run(tr, mult):
    sp0 = tr.spot[tr.t0]
    live = list(range(len(tr.legs)))
    realised = -tr.fee_in - sum(slip(e, sp0) for e in tr.entry)
    t = tr.t0 + X.BAR
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        for i in list(live):
            m = tr.series[i].get(t)
            if m is not None and m >= mult * tr.entry[i]:
                realised += -(m - tr.entry[i]) * Q - X.fee(sp, m) - slip(m, sp)
                live.remove(i)
        t += X.BAR
    return realised + sum(tr.settle_leg(i) for i in live)


trades = sorted(X.trades, key=lambda x: x[0])
n = len(trades)
move = []
for e, tr in trades:
    past = spot_all.get(tr.t0 - dt.timedelta(hours=24))
    move.append(None if past is None else abs(100 * (tr.spot[tr.t0] / past - 1)))
wide = {}
base_pct = X.PCT
X.PCT = 2 * base_pct
for e, tr in trades:
    spot, opts = X.load(e)
    pk, ck = X.pick(opts, tr.t0, spot[tr.t0], "P"), X.pick(opts, tr.t0, spot[tr.t0], "C")
    if pk is not None and ck is not None:
        w = X.Trade(spot, opts, tr.t0, tr.settle, [("P", pk), ("C", ck)])
        if w.credit > 0:
            wide[e] = w
X.PCT = base_pct
count = 0


def line(label, v, hit=None, base=None):
    global count
    count += 1
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    tail = ""
    if hit is not None:
        k = sum(hit)
        b = sum(x for x, h in zip(base, hit) if h)
        tail = f" | {k:3d} {b:+7.0f} {b / k if k else 0:+7.1f} {sum(x for x, h in zip(v, hit) if h):+7.0f}"
    print(f"   {label:34s} {sum(v) / n:+7.2f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {sum(v):+7.0f} {min(v):+7.1f} {sum(sorted(v)[:3]):+8.1f} {min(sum(v[i:i + 7]) for i in range(n - 6)):+8.1f} {-dd:+8.1f}{tail}")


known = [m for m in move if m is not None]
print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: {n} days ({trades[0][0]} .. {trades[-1][0]}), each side {base_pct * 100:g} % away (widened: {2 * base_pct * 100:g} %), entered {X.ENTRY:g} h before settlement; 24 h change before the entry: median {sorted(known)[len(known) // 2]:.2f} %, largest {max(known):.2f} %; {n - len(known)} days without the history")
print(f"   {'':34s} {'mean':>7s} {'win':>4s} {'total':>7s} {'worst':>7s} {'worst 3':>8s} {'worst 7d':>8s} {'drawdown':>8s} | evenings beyond: n, usual sum, usual mean, rule sum")
for mult in (2, 3):
    base = [run(tr, mult) for _, tr in trades]
    print(f"   -- stop {mult}x")
    line("every evening (as built)", base)
    for th in (1.5, 2, 3, 4, 5):
        hit = [m is not None and m > th for m in move]
        line(f"skip after a move beyond {th:g} %", [0.0 if h else b for b, h in zip(base, hit)], hit, base)
        line(f"widen after a move beyond {th:g} %", [(run(wide[e], mult) if e in wide else 0.0) if h else b for (e, _), b, h in zip(trades, base, hit)], hit, base)
print(f"   rows: {count}\n")
