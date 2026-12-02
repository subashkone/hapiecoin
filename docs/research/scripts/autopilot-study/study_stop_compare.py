"""Two stop multiples of the evening strangle side by side, day by day (the owner, 30 Nov 2026: "show me the full BTC
comparison of double against triple"). The trades, fees and marks of study_exits.py (imported; run without -I from
this folder): each sold option is bought back at the mark of the first bar at or above the multiple of its sale
price; the other is left to settlement. With "slip" every market fill is worse than the mark by the share measured
on real fills (study_stack.py); a settlement pays its fee and no fill cost.

Prints, for each multiple: mean per day, share of days positive, total, worst day, worst three, worst seven days in
a row, largest drawdown, the totals by month and by half, the days with no stop / one stop / both stops and their
sums; then the two head to head: the days each was ahead and by how much, and the ten days with the largest gap.

Usage: python study_stop_compare.py <cache> <lot> <bar minutes> <entry hours before> <percent away> "" "" <label> <multiple a> <multiple b> [slip]"""
import sys
import study_exits as X

LABEL, A, B = sys.argv[8], float(sys.argv[9]), float(sys.argv[10])
SLIP = len(sys.argv) > 11 and sys.argv[11] == "slip"
Q = X.Q


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def run(tr, mult):
    sp0 = tr.spot[tr.t0]
    live = list(range(len(tr.legs)))
    realised = -tr.fee_in - sum(slip(e, sp0) for e in tr.entry)
    t, stops = tr.t0 + X.BAR, 0
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        for i in list(live):
            m = tr.series[i].get(t)
            if m is not None and m >= mult * tr.entry[i]:
                realised += -(m - tr.entry[i]) * Q - X.fee(sp, m) - slip(m, sp)
                live.remove(i)
                stops += 1
        t += X.BAR
    return realised + sum(tr.settle_leg(i) for i in live), stops


trades = sorted(X.trades, key=lambda x: x[0])
n = len(trades)
res = {m: [run(tr, m) for _, tr in trades] for m in (A, B)}
days = [e for e, _ in trades]
months = sorted({e[:7] for e in days})
print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: {n} days ({days[0]} .. {days[-1]}), each side {X.PCT * 100:g} % away, entered {X.ENTRY:g} h before settlement; mean premium {sum(tr.credit for _, tr in trades) / n:.1f}")
print(f"   {'':12s} {'mean':>7s} {'win':>4s} {'total':>7s} {'worst':>7s} {'worst 3':>8s} {'worst 7d':>8s} {'drawdown':>8s} {'halves':>13s}  " + " ".join(f"{m[2:]:>6s}" for m in months))
for m in (A, B):
    v = [r[0] for r in res[m]]
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    h = f"{sum(v[:n // 2]):+.0f}/{sum(v[n // 2:]):+.0f}"
    print(f"   stop {m:g}x{'':5s} {sum(v) / n:+7.2f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {sum(v):+7.0f} {min(v):+7.1f} {sum(sorted(v)[:3]):+8.1f} {min(sum(v[i:i + 7]) for i in range(n - 6)):+8.1f} {-dd:+8.1f} {h:>13s}  "
          + " ".join(f"{sum(x for e, x in zip(days, v) if e[:7] == mo):+6.0f}" for mo in months))
print("   -- by the stops that fired: days, sum, mean")
for m in (A, B):
    parts = []
    for k, name in ((0, "no stop"), (1, "one stop"), (2, "both stops")):
        v = [r[0] for r in res[m] if r[1] == k]
        parts.append(f"{name} {len(v):3d} days {sum(v):+7.0f} ({sum(v) / len(v):+6.1f})" if v else f"{name}   0 days")
    print(f"   stop {m:g}x   " + "; ".join(parts))
diff = [(e, a[0], b[0], a[1], b[1]) for e, a, b in zip(days, res[A], res[B])]
ahead_a = [d for d in diff if d[1] > d[2] + 1e-9]
ahead_b = [d for d in diff if d[2] > d[1] + 1e-9]
print(f"   -- head to head: the same result on {n - len(ahead_a) - len(ahead_b)} days; stop {A:g}x ahead on {len(ahead_a)} days by {sum(d[1] - d[2] for d in ahead_a):+.0f} in all; stop {B:g}x ahead on {len(ahead_b)} days by {sum(d[2] - d[1] for d in ahead_b):+.0f} in all")
only_a = [d for d in diff if d[3] and not d[4]]
print(f"   days on which the {A:g}x stop fired and the {B:g}x never did: {len(only_a)}; on those, stop {A:g}x {sum(d[1] for d in only_a):+.0f}, stop {B:g}x {sum(d[2] for d in only_a):+.0f}")
both = [d for d in diff if d[4]]
print(f"   days on which the {B:g}x stop fired (so the {A:g}x had fired first): {len(both)}; on those, stop {A:g}x {sum(d[1] for d in both):+.0f}, stop {B:g}x {sum(d[2] for d in both):+.0f}")
print(f"   -- the ten days with the largest gap ({A:g}x, {B:g}x, stops fired)")
for e, a, b, sa, sb in sorted(diff, key=lambda d: -abs(d[1] - d[2]))[:10]:
    print(f"   {e}  {a:+7.1f} {b:+7.1f}   {sa} / {sb}")
print()
