"""Strikes by support and resistance (the owner's idea, 4 Dec 2026): sell the strangle's strikes just beyond the
nearest price level on each side, against strikes chosen by premium or by a fixed distance on the same days.

The evening strangle of study_exits.py (imported; run without -I from this folder, on a daily cache): one entry per
expiry at the usual hour, 100 lots a leg, fees as there.

Levels, by a fixed rule that sees only bars that ENDED before the entry bar began:
  the underlying's history is cut into N windows of 24 hours ending at the entry time; each window gives its high
  and its low (candle highs and lows of the MARK price: 5-minute bars from the daily cache, hourly bars from the
  weekly cache for the time before the daily cache starts). A window's high or low is a level if the highs and lows
  of at least T of the N windows (itself included) lie within TOL of it. Resistance is the nearest level above the
  spot at the entry, support the nearest below.
  strikes: the call is the lowest listed call above the resistance with a price at the entry, the put the highest
  listed put below the support. No level on a side, or no priced strike beyond it: no trade that day.

Compared on the same days, same entry bar, same exits:
  by premium   on each side the strike whose mark is nearest half of what the level strangle collected (the same
               premium, split equally between the sides).
  1 % away     the built evening strangle (each side nearest 1 % from the spot).

Exits: held to settlement; a stop on each sold option at double or at triple its sale price (bar closes). With
"slip" every market fill is worse than the mark by the share measured on real fills (study_stack.py).

Columns: days traded; mean distance of the sold strikes from the spot; mean premium; "touched" = share of trades in
which the spot closed a 5-minute bar beyond a sold strike before settlement; "settled" = share that settled beyond
one; then per exit the mean per trade, share positive, worst trade and the means of the first and second half of
the traded days.

Usage: python study_levels.py <daily cache> <lot> 5 20 1 "" "" <label> <weekly cache or ""> <tolerance %> [slip]"""
import os, sys, json, datetime as dt
import study_exits as X

LABEL, WEEKLY, TOL = sys.argv[8], sys.argv[9], float(sys.argv[10]) / 100
SLIP = len(sys.argv) > 11 and sys.argv[11] == "slip"
Q, U = X.Q, X.U
DAY = dt.timedelta(hours=24)
NS, TS = (5, 10, 20, 30), (1, 2, 3)


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def bars(cache, width, prefer):
    """{bar start: (end, high, low)} of the underlying in a cache."""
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


fine = bars(X.CACHE, X.BAR, True)
first_fine = min(fine)
hist = sorted((t, v[0], v[1], v[2]) for t, v in fine.items())
if WEEKLY:
    coarse = bars(WEEKLY, dt.timedelta(hours=1), False)
    hist = sorted([(t, v[0], v[1], v[2]) for t, v in coarse.items() if v[0] <= first_fine] + hist)


def windows(t0, n):
    """[(high, low)] of the n 24-hour windows ending at t0, from bars that ended at or before t0; None if a window is empty."""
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
    """(support, resistance): the nearest window high or low on each side of s0 that at least `touches` windows touch."""
    pts = [p for hl in w for p in hl]
    ok = [p for p in pts if sum(1 for h, l in w if abs(h - p) <= TOL * p or abs(l - p) <= TOL * p) >= touches]
    below, above = [p for p in ok if p < s0], [p for p in ok if p > s0]
    return (max(below) if below else None), (min(above) if above else None)


def beyond(opts, t0, kind, level):
    ks = [k for (kd, k), s in opts.items() if kd == kind and t0 in s and (k > level if kind == "C" else k < level)]
    return None if not ks else (min(ks) if kind == "C" else max(ks))


def by_premium(opts, t0, s0, kind, premium):
    best = None
    for (kd, k), s in opts.items():
        if kd != kind or t0 not in s or (k <= s0 if kind == "C" else k >= s0):
            continue
        score = abs(s[t0] - premium)
        if best is None or score < best[0]:
            best = (score, k)
    return None if best is None else best[1]


def run(tr, mult):
    sp0 = tr.spot[tr.t0]
    live = list(range(len(tr.legs)))
    realised = -tr.fee_in - sum(slip(e, sp0) for e in tr.entry)
    t = tr.t0 + X.BAR
    while mult is not None and t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        for i in list(live):
            m = tr.series[i].get(t)
            if m is not None and m >= mult * tr.entry[i]:
                realised += -(m - tr.entry[i]) * Q - X.fee(sp, m) - slip(m, sp)
                live.remove(i)
        t += X.BAR
    return realised + sum(tr.settle_leg(i) for i in live)


def breached(tr):
    lo, hi = tr.legs[0][1], tr.legs[1][1]
    t, touched = tr.t0 + X.BAR, False
    while t <= tr.last_b and not touched:
        sp = tr.spot.get(t)
        touched = sp is not None and (sp < lo or sp > hi)
        t += X.BAR
    return touched, tr.settle_spot < lo or tr.settle_spot > hi


days = {}
for e, base in sorted(X.trades, key=lambda x: x[0]):
    spot, opts = X.load(e)
    days[e] = (spot, opts, base)
count = 0


def line(label, rows):
    """rows: [(expiry, Trade)]"""
    global count
    count += 1
    n = len(rows)
    if n < 8:
        print(f"   {label:30s} {n:3d}  too few days")
        return
    dist = sum((tr.legs[1][1] - tr.legs[0][1]) / 2 / tr.spot[tr.t0] for _, tr in rows) / n
    br = [breached(tr) for _, tr in rows]
    out = f"   {label:30s} {n:3d} {100 * dist:5.2f} {sum(tr.credit for _, tr in rows) / n:6.1f} {100 * sum(b[0] for b in br) / n:4.0f}% {100 * sum(b[1] for b in br) / n:4.0f}%"
    for mult in (3, 2, None):
        v = [run(tr, mult) for _, tr in rows]
        h = n // 2
        out += f" | {sum(v) / n:+7.2f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {min(v):+7.1f} {sum(v[:h]) / h:+7.2f} {sum(v[h:]) / (n - h):+7.2f}"
    print(out)


print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: {len(days)} days ({min(days)} .. {max(days)}), entered {X.ENTRY:g} h before settlement; a level needs T of the N windows within {TOL * 100:g} %; history from {hist[0][0]:%Y-%m-%d}")
head = f"{'mean':>7s} {'win':>4s} {'worst':>7s} {'half 1':>7s} {'half 2':>7s}"
print(f"   {'':30s} {'':3s} {'':5s} {'':6s} {'':5s} {'':5s} | {'stop at triple':36s} | {'stop at double':36s} | held to settlement")
print(f"   {'':30s} {'n':>3s} {'dist%':>5s} {'prem':>6s} {'touch':>5s} {'settl':>5s} | {head} | {head} | {head}")
line(f"{X.PCT * 100:g} % away, every day", [(e, d[2]) for e, d in days.items()])
for n in NS:
    for touches in TS:
        lev, prem, one = [], [], []
        nolevel = nostrike = 0
        for e, (spot, opts, base) in days.items():
            t0, s0 = base.t0, spot[base.t0]
            w = windows(t0, n)
            if w is None:
                nolevel += 1
                continue
            sup, res = levels(w, s0, touches)
            if sup is None or res is None:
                nolevel += 1
                continue
            pk, ck = beyond(opts, t0, "P", sup), beyond(opts, t0, "C", res)
            if pk is None or ck is None:
                nostrike += 1
                continue
            tr = X.Trade(spot, opts, t0, base.settle, [("P", pk), ("C", ck)])
            if tr.credit <= 0:
                nostrike += 1
                continue
            half = sum(tr.entry) / 2
            pp, pc = by_premium(opts, t0, s0, "P", half), by_premium(opts, t0, s0, "C", half)
            lev.append((e, tr))
            prem.append((e, X.Trade(spot, opts, t0, base.settle, [("P", pp), ("C", pc)])))
            one.append((e, base))
        print(f"   -- last {n} days, touched by at least {touches}: traded {len(lev)}, no level on a side {nolevel}, no priced strike beyond {nostrike}")
        line("  by the levels", lev)
        line("  by premium, same days", prem)
        line(f"  {X.PCT * 100:g} % away, same days", one)
print(f"   rows: {count}\n")
