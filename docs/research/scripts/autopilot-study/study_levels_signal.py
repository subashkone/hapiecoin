"""Support and resistance as a signal of WHEN to trade (the owner, 4 Dec 2026), not as a way to choose strikes.

The built evening strangle of study_exits.py (imported; run without -I from this folder, on a daily cache): each
side nearest 1 % from the spot, a stop on each sold option at a multiple of its sale price, held to settlement.
The levels are those of study_levels.py (the same rule, the same code): the highs and lows of the N windows of 24
hours ending at the entry, a level where at least T windows touch within TOL; only bars that ended before the entry
bar began. Support is the nearest level below the spot, resistance the nearest above.

Rules, each against trading every evening (a day not traded counts as zero):
  A  shielded     trade only when a level lies between the spot and EACH sold strike (support above the put
                  strike, resistance below the call strike).
  B  not near     stand aside when the spot is within NEAR of its nearest level (it is sitting on a level).
  C  inside       stand aside when there is no level on one side (the spot is at the edge of its N-day range).
  D  shielded side  sell only the side or sides that have a level between the spot and the strike.

Columns: days traded; the mean of the usual trade on the days the rule trades and on the days it leaves out; then
the rule over ALL days: mean per day, share of days positive, worst day, largest drawdown, and the totals of the
first and second half of the period.

Usage: python study_levels_signal.py <daily cache> <lot> 5 20 1 "" "" <label> <weekly cache or ""> <tolerance %> <near %> <stop multiple> [slip]"""
import os, sys, json, datetime as dt
import study_exits as X

LABEL, WEEKLY, TOL, NEAR, MULT = sys.argv[8], sys.argv[9], float(sys.argv[10]) / 100, float(sys.argv[11]) / 100, float(sys.argv[12])
SLIP = len(sys.argv) > 13 and sys.argv[13] == "slip"
Q, U = X.Q, X.U
DAY = dt.timedelta(hours=24)
NS, TS = (5, 10, 20, 30), (1, 2, 3)


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def bars(cache, width):
    out = {}
    for e in sorted(os.listdir(cache)):
        d = os.path.join(cache, e)
        if not os.path.isdir(d):
            continue
        for f in os.listdir(d):
            if f.startswith("MARK_") and f.endswith("USD.json"):
                for r in json.load(open(os.path.join(d, f))):
                    t = dt.datetime.fromtimestamp(r["time"], U)
                    out[t] = (t + width, float(r["high"]), float(r["low"]))
    return out


fine = bars(X.CACHE, X.BAR)
first_fine = min(fine)
hist = sorted((t, v[0], v[1], v[2]) for t, v in fine.items())
if WEEKLY:
    coarse = bars(WEEKLY, dt.timedelta(hours=1))
    hist = sorted([(t, v[0], v[1], v[2]) for t, v in coarse.items() if v[0] <= first_fine] + hist)


def windows(t0, n):
    hi, lo = [None] * n, [None] * n
    start = t0 - n * DAY
    for t, end, h, l in hist:
        if t < start:
            continue
        if end > t0:
            break
        i = int((t0 - end) / DAY)
        if i >= n:
            continue
        hi[i] = h if hi[i] is None else max(hi[i], h)
        lo[i] = l if lo[i] is None else min(lo[i], l)
    if any(x is None for x in hi):
        return None
    return list(zip(hi, lo))


def levels(w, s0, touches):
    pts = [p for hl in w for p in hl]
    ok = [p for p in pts if sum(1 for h, l in w if abs(h - p) <= TOL * p or abs(l - p) <= TOL * p) >= touches]
    below, above = [p for p in ok if p < s0], [p for p in ok if p > s0]
    return (max(below) if below else None), (min(above) if above else None)


def run(tr):
    sp0 = tr.spot[tr.t0]
    live = list(range(len(tr.legs)))
    realised = -tr.fee_in - sum(slip(e, sp0) for e in tr.entry)
    t = tr.t0 + X.BAR
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        for i in list(live):
            m = tr.series[i].get(t)
            if m is not None and m >= MULT * tr.entry[i]:
                realised += -(m - tr.entry[i]) * Q - X.fee(sp, m) - slip(m, sp)
                live.remove(i)
        t += X.BAR
    return realised + sum(tr.settle_leg(i) for i in live)


trades = sorted(X.trades, key=lambda x: x[0])
n_all = len(trades)
base, put_only, call_only = [], [], []
for e, tr in trades:
    spot, opts = X.load(e)
    base.append(run(tr))
    put_only.append(run(X.Trade(spot, opts, tr.t0, tr.settle, [tr.legs[0]])))
    call_only.append(run(X.Trade(spot, opts, tr.t0, tr.settle, [tr.legs[1]])))
count = 0


def line(label, v, taken=None):
    global count
    count += 1
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    h = n_all // 2
    if taken is None:
        head = f"{n_all:4d} {'':>7s} {'':>7s}"
    else:
        k = sum(taken)
        on = sum(b for b, t in zip(base, taken) if t) / k if k else 0.0
        off = sum(b for b, t in zip(base, taken) if not t) / (n_all - k) if k < n_all else 0.0
        head = f"{k:4d} {on:+7.2f} {off:+7.2f}"
    print(f"   {label:34s} {head} | {sum(v) / n_all:+7.2f} {100 * sum(1 for x in v if x > 0) / n_all:3.0f}% {min(v):+7.1f} {-dd:+8.1f} {sum(v[:h]):+7.0f} {sum(v[h:]):+7.0f}")


print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: {n_all} days ({trades[0][0]} .. {trades[-1][0]}), each side {X.PCT * 100:g} % away, stop {MULT:g}x, entered {X.ENTRY:g} h before settlement; a level needs T of the N windows within {TOL * 100:g} %; near = within {NEAR * 100:g} % of the spot")
print(f"   {'':34s} {'days':>4s} {'on them':>7s} {'others':>7s} | {'mean':>7s} {'win':>4s} {'worst':>7s} {'drawdown':>8s} {'half 1':>7s} {'half 2':>7s}")
line("every evening (as built)", base)
line("only the put, every evening", put_only)
line("only the call, every evening", call_only)
for n in NS:
    for touches in TS:
        A, B, C, D, d_taken = [], [], [], [], []
        for (e, tr), b, p, c in zip(trades, base, put_only, call_only):
            s0 = tr.spot[tr.t0]
            w = windows(tr.t0, n)
            sup, res = (None, None) if w is None else levels(w, s0, touches)
            shield_p = sup is not None and sup > tr.legs[0][1]
            shield_c = res is not None and res < tr.legs[1][1]
            near = min([abs(x - s0) / s0 for x in (sup, res) if x is not None], default=None)
            A.append(shield_p and shield_c)
            B.append(near is None or near > NEAR)
            C.append(sup is not None and res is not None)
            D.append((p if shield_p else 0.0) + (c if shield_c else 0.0))
            d_taken.append(shield_p or shield_c)
        print(f"   -- last {n} days, touched by at least {touches}")
        line("  A trade only when shielded", [b if t else 0.0 for b, t in zip(base, A)], A)
        line("  B stand aside near a level", [b if t else 0.0 for b, t in zip(base, B)], B)
        line("  C stand aside at the range edge", [b if t else 0.0 for b, t in zip(base, C)], C)
        line("  D sell only the shielded side", D, d_taken)
print(f"   rows: {count}\n")
