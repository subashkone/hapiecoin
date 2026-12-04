"""Sizing table (the owner, 4 Dec 2026: "prepare the sizing table"): for the daily strangles, what 100 lots a leg
lost at its worst, so that the number of lots can be set from the loss the owner accepts.

The evening strangle of study_exits.py (imported; run without -I from this folder, on a daily cache), a stop on each
sold option at a multiple of its sale price, held to settlement; fees as there; with "slip" every market fill is
worse than the mark by the share measured on real fills (study_stack.py).

Rows: each side <percent away> with the stop at double and at triple; half that distance with the stop at triple;
and the stop at triple with each side sold twice as far on the evenings after the spot moved more than 3 % in the
24 hours before the entry (study_skip_after_move.py).

Columns, per 100 lots a leg: mean per day, share of days positive, worst day, worst three days in a row, worst
seven days in a row, largest drawdown. With "csv" as the last argument: one comma-separated line per row
(label, row, days, the six figures, and the per-day results) for the book table.

Usage: python study_sizing.py <daily cache> <lot> 5 <entry hours before> <percent away> "" "" <label> [slip] [csv]"""
import sys, datetime as dt
import study_exits as X

LABEL = sys.argv[8]
SLIP = "slip" in sys.argv[9:]
CSV = "csv" in sys.argv[9:]
Q = X.Q
spot_all = {}
import os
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


def build(pct):
    """{expiry: Trade} with each side pct away, on the entry bar of the base trades."""
    out, keep = {}, X.PCT
    X.PCT = pct
    for e, tr in trades:
        spot, opts = X.load(e)
        pk, ck = X.pick(opts, tr.t0, spot[tr.t0], "P"), X.pick(opts, tr.t0, spot[tr.t0], "C")
        if pk is not None and ck is not None:
            w = X.Trade(spot, opts, tr.t0, tr.settle, [("P", pk), ("C", ck)])
            if w.credit > 0:
                out[e] = w
    X.PCT = keep
    return out


trades = sorted(X.trades, key=lambda x: x[0])
n = len(trades)
days = [e for e, _ in trades]
P = X.PCT
near, wide = build(P / 2), build(2 * P)
move = []
for e, tr in trades:
    past = spot_all.get(tr.t0 - dt.timedelta(hours=24))
    move.append(past is not None and abs(100 * (tr.spot[tr.t0] / past - 1)) > 3)
rows = [
    (f"{P * 100:g} % away, stop at double", [run(tr, 2) for _, tr in trades]),
    (f"{P * 100:g} % away, stop at triple", [run(tr, 3) for _, tr in trades]),
    (f"{P * 50:g} % away, stop at triple", [run(near[e], 3) if e in near else 0.0 for e in days]),
    (f"{P * 100:g} % away, {P * 200:g} % after a 3 % day, stop at triple", [(run(wide[e], 3) if e in wide else 0.0) if h else run(tr, 3) for (e, tr), h in zip(trades, move)]),
]


def figures(v):
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    run_of = lambda k: min(sum(v[i:i + k]) for i in range(len(v) - k + 1))
    return sum(v) / len(v), 100 * sum(1 for x in v if x > 0) / len(v), min(v), run_of(3), run_of(7), -dd


if CSV:
    for name, v in rows:
        print(",".join([LABEL, name, str(n)] + [f"{x:.2f}" for x in figures(v)] + [f"{e}={x:.2f}" for e, x in zip(days, v)]))
else:
    print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: {n} days ({days[0]} .. {days[-1]}), entered {X.ENTRY:g} h before settlement, 100 lots x {X.LOT:g} a leg; evenings after a 3 % day: {sum(move)}")
    print(f"   {'':52s} {'mean':>7s} {'win':>4s} {'worst':>7s} {'worst 3d':>8s} {'worst 7d':>8s} {'drawdown':>8s}")
    for name, v in rows:
        m, w, lo, w3, w7, dd = figures(v)
        print(f"   {name:52s} {m:+7.2f} {w:3.0f}% {lo:+7.1f} {w3:+8.1f} {w7:+8.1f} {dd:+8.1f}")
    print()
