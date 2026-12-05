"""A futures trade on the break of a level (the owner, 5 Dec 2026: "test level breakout on futures").

The price is the hourly mark of the underlying kept with the weekly option caches (one continuous year), used as
the futures price: no basis, no funding. The levels are fixed by rule from the past only: the highest high and the
lowest low of the N days that end at the bar before the one judged.

  breakout   flat, and the hour closes above the N-day high: long; below the N-day low: short. Fill at that close.
  fade       the opposite side on the same signal (sell at resistance, buy at support).
Exits, judged on hourly closes and filled there (so a fast hour fills past its stop):
  trail S           closed once the close is S % worse than the best close since the entry.
  stop S, target T  closed once the close is S % against the entry or T % in favour.
  channel           closed once the close is beyond the opposite level of N / 2 days (breakout only).
One position at a time; after an exit the next signal may enter from the next bar. A position open at the end of
the history is closed at the last close.

Size: 100 lots (0.1 BTC, 1 ETH), as one leg of the option trades. Each fill pays 0.05 % of its notional plus 18 %
GST (the app's fee rule for Delta India) and, with "slip", 0.02 % of its notional (an assumption).

Columns: trades, mean per trade, share positive, worst trade, total, the two halves of the period by entry time,
the deepest fall from a peak of the running total, and the totals of the long and of the short trades.

A second table gives, for the 10- and 20-day breakouts, the total of each calendar year (by entry time) beside the
move of the underlying in that year and the result of a constant short of the same size.

Usage: python -I study_level_breakout_futures.py <weekly cache, or a folder holding MARK_<ASSET>USD.json> <lot> <label> [slip]"""
import json, os, sys

CACHE, LOT, LABEL = sys.argv[1], float(sys.argv[2]), sys.argv[3]
SLIP = len(sys.argv) > 4 and sys.argv[4] == "slip"
Q = 100 * LOT
COST = 0.0005 * 1.18 + (0.0002 if SLIP else 0.0)

bars = {}
for d in [CACHE] + [os.path.join(CACHE, e) for e in sorted(os.listdir(CACHE))]:  # one file (fetch_underlying.py) or a weekly cache
    if os.path.isdir(d):
        for f in os.listdir(d):
            if f.startswith("MARK_") and "-" not in f and f.endswith(".json"):
                for r in json.load(open(os.path.join(d, f))):
                    bars[r["time"]] = (float(r["high"]), float(r["low"]), float(r["close"]))
T = sorted(bars)
assert all(b - a == 3600 for a, b in zip(T, T[1:])), "the hourly history has a gap"
HI, LO, CL = [bars[t][0] for t in T], [bars[t][1] for t in T], [bars[t][2] for t in T]
START = 20 * 24  # every rule starts once the longest window is full, so the rows cover the same period


def levels(n):
    w = n * 24
    return [None if i < w else (max(HI[i - w:i]), min(LO[i - w:i])) for i in range(len(T))]


LEV = {n: levels(n) for n in (2, 5, 10, 20)}


def run(n, fade=False, trail=None, stop=None, target=None, channel=False):
    lev, out_lev = LEV[n], LEV[max(2, n // 2)] if channel else None
    trades, pos = [], None  # pos = [side, entry price, best close, entry index]
    for i in range(START, len(T)):
        c = CL[i]
        if pos is not None:
            side, e0, best, i0 = pos
            best = max(best, c) if side > 0 else min(best, c)
            pos[2] = best
            move = side * (c / e0 - 1)
            out = (trail is not None and side * (c / best - 1) <= -trail) or (stop is not None and move <= -stop) or (target is not None and move >= target)
            if channel:
                h, l = out_lev[i]
                out = out or (c < l if side > 0 else c > h)
            if out or i == len(T) - 1:
                trades.append((i0, side, side * (c - e0) * Q - (e0 + c) * Q * COST))
                pos = None
            continue
        h, l = lev[i]
        sig = 1 if c > h else -1 if c < l else 0
        if sig and i < len(T) - 1:
            pos = [-sig if fade else sig, c, c, i]
    return trades


def row(name, tr):
    v = [x[2] for x in tr]
    if not v:
        print(f"   {name:34s}   0")
        return
    mid = (START + len(T)) // 2
    run_, peak, dd = 0.0, 0.0, 0.0
    for x in v:
        run_ += x
        peak = max(peak, run_)
        dd = min(dd, run_ - peak)
    print(f"   {name:34s} {len(v):4d} {sum(v) / len(v):+7.1f} {100 * sum(1 for x in v if x > 0) / len(v):3.0f}% {min(v):+8.1f} {sum(v):+8.1f} {sum(x[2] for x in tr if x[0] < mid):+9.1f} {sum(x[2] for x in tr if x[0] >= mid):+9.1f} {dd:+8.1f} {sum(x[2] for x in tr if x[1] > 0):+8.1f} {sum(x[2] for x in tr if x[1] < 0):+8.1f}")


import datetime as dt
d0, d1 = (dt.datetime.fromtimestamp(T[i], dt.timezone.utc).date() for i in (START, -1))
print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: hourly marks {d0} .. {d1} ({(len(T) - START) / 24 / 7:.0f} weeks), 100 lots; the underlying {CL[START]:.0f} -> {CL[-1]:.0f}")
print(f"   {'':34s} {'n':>4s} {'mean':>7s} {'win':>4s} {'worst':>8s} {'total':>8s} {'1st half':>9s} {'2nd half':>9s} {'drawdown':>8s} {'longs':>8s} {'shorts':>8s}")
count = 0
for n in (5, 10, 20):
    for name, kw in [("trail 2 %", dict(trail=0.02)), ("trail 3 %", dict(trail=0.03)), ("trail 5 %", dict(trail=0.05)),
                     ("stop 1 %, target 2 %", dict(stop=0.01, target=0.02)), ("stop 2 %, target 4 %", dict(stop=0.02, target=0.04)),
                     ("stop 3 %, target 6 %", dict(stop=0.03, target=0.06)), ("channel", dict(channel=True))]:
        count += 1
        row(f"breakout {n:2d} days, {name}", run(n, **kw))
    for name, kw in [("stop 1 %, target 1 %", dict(stop=0.01, target=0.01)), ("stop 2 %, target 2 %", dict(stop=0.02, target=0.02)),
                     ("stop 3 %, target 1.5 %", dict(stop=0.03, target=0.015))]:
        count += 1
        row(f"fade {n:2d} days, {name}", run(n, fade=True, **kw))
print(f"   rows: {count}")
years = sorted({dt.datetime.fromtimestamp(T[i], dt.timezone.utc).year for i in range(START, len(T))})
idx = {y: [i for i in range(START, len(T)) if dt.datetime.fromtimestamp(T[i], dt.timezone.utc).year == y] for y in years}
print(f"   -- by calendar year of the entry: total (trades)")
print(f"   {'':34s} " + " ".join(f"{y:>14d}" for y in years))
print(f"   {'the underlying, per cent':34s} " + " ".join(f"{100 * (CL[idx[y][-1]] / CL[idx[y][0]] - 1):+14.1f}" for y in years))
print(f"   {'a constant short':34s} " + " ".join(f"{-(CL[idx[y][-1]] - CL[idx[y][0]]) * Q:+14.1f}" for y in years))
print(f"   {'a constant long':34s} " + " ".join(f"{(CL[idx[y][-1]] - CL[idx[y][0]]) * Q:+14.1f}" for y in years))
for n in (10, 20):
    for name, kw in [("trail 5 %", dict(trail=0.05)), ("stop 3 %, target 6 %", dict(stop=0.03, target=0.06)), ("channel", dict(channel=True))]:
        tr = run(n, **kw)
        cells = []
        for y in years:
            v = [x[2] for x in tr if T[x[0]] >= T[idx[y][0]] and T[x[0]] <= T[idx[y][-1]]]
            cells.append(f"{sum(v):+9.1f} ({len(v):2d})")
        print(f"   {f'breakout {n:2d} days, {name}':34s} " + " ".join(f"{c:>14s}" for c in cells))
        for side, word in ((1, "longs"), (-1, "shorts")):
            print(f"   {'      ' + word:34s} " + " ".join(f"{sum(x[2] for x in tr if x[1] == side and T[idx[y][0]] <= T[x[0]] <= T[idx[y][-1]]):+14.1f}" for y in years))
print()
