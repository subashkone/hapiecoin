"""Kept wings on the Friday WEEKLY strangle, on the full year of weekly expiries (the owner, 3 Dec 2026: "test kept
wings on the weeklies"; the daily test, study_kept_wings.py, had one autumn of 105 days).

The weekly strangle is the one of study_exits.py (imported; run without -I from this folder, on a weekly cache with
hourly bars: each side a percentage of the spot away, entered 164 h before the Friday 12:00 UTC settlement, which is
the Friday before at 16:00 UTC, 100 lots a leg), held, or with a stop on each sold option at two or three times its
sale price.

The wings are a put and a call, 100 lots each, on the listed strike with a mark nearest a percentage of the spot
away at the purchase, bought at the hour the strangle is sold (the close of the hourly bar starting 15:00 UTC):
  week, this expiry    the strangle's own expiry, bought with it and left to settle (the plain winged weekly).
  week, next expiry    the Friday a week after the strangle's, bought with it and sold the next Friday at 16:00 UTC.
  month, this expiry   bought on a month-end expiry day for the next month-end and left to settle; a fresh weekly
                       strangle is sold inside it every Friday.
  month, next expiry   bought on a month-end expiry day for the month-end after next and sold on the next one.
A wing is never moved during its cycle, whatever the spot does.

The result of a week is the strangle of that Friday plus what the two wings made between 16:00 UTC the Friday before
and 16:00 UTC that Friday at the hourly mark (a missing mark is the last one, counted in "carried"), or to their
settlement. The purchase with its costs falls in the first week of a cycle, the settlement or the sale in its last.

Fee as study_exits.py. With "slip" every market fill (the strangle's entry and stops, a wing's purchase and sale) is
worse than the mark by the share measured on real fills (study_stack.py); a settlement pays its fee and no fill cost.

A row is on the weeks its wings cover (the monthly cache starts later than the weekly one). Columns: weeks, mean per
week, share of weeks positive, total, worst week, worst three, largest drawdown, the two halves; then the strangle
alone on the same weeks (mean, worst week), the wings alone per week, the share of weeks the wings were positive, the
sum of their three best weeks, what they made on the five worst weeks of the strangle alone (and that sum), carried.

Usage: python study_kept_wings_weekly.py <weekly cache> <lot> 60 164 <percent away> "" "" <label> <monthly cache> [slip]"""
import json, os, sys, datetime as dt
from collections import defaultdict
import study_exits as X

LABEL, WEEKLY, MONTHLY = sys.argv[8], sys.argv[1], sys.argv[9]
SLIP = len(sys.argv) > 10 and sys.argv[10] == "slip"
Q, U, W = X.Q, dt.timezone.utc, dt.timedelta(days=7)
_cache = {}


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def load(exp, monthly_first):
    """(spot, opts) of an expiry, hourly, keyed by the bar's start. A month-end expiry is in both caches; the monthly
    one reaches further back."""
    key = (exp, monthly_first)
    if key not in _cache:
        order = (MONTHLY, WEEKLY) if monthly_first else (WEEKLY, MONTHLY)
        d = next((os.path.join(c, exp) for c in order if os.path.isdir(os.path.join(c, exp))), None)
        if d is None:
            _cache[key] = None
        else:
            spot, opts = {}, {}
            for f in os.listdir(d):
                rows = json.load(open(os.path.join(d, f)))
                if not rows:
                    continue
                sym = f[:-5].replace("_", ":")
                series = {dt.datetime.fromtimestamp(r["time"], U): float(r["close"]) for r in rows}
                if sym.endswith("USD"):
                    spot = series
                else:
                    body = sym.split(":")[1].split("-")
                    opts[(body[0], int(body[2]))] = series
            _cache[key] = (spot, opts)
    return _cache[key]


def at16(day):
    return dt.datetime(day.year, day.month, day.day, 15, tzinfo=U)  # the bar closing 16:00 UTC


def strangle(tr, mult):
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


trades = sorted(X.trades, key=lambda x: x[0])
fridays = [dt.date.fromisoformat(e) for e, _ in trades]
monthlies = sorted(dt.date.fromisoformat(e) for e in os.listdir(MONTHLY) if os.path.isdir(os.path.join(MONTHLY, e)))


def cycles(kind):
    """[(buy day, last day, wing expiry, settles)]"""
    out = []
    if kind.startswith("week"):
        for f in fridays:
            out.append((f - W, f, f if kind == "week" else f + W, kind == "week"))
    else:
        for i in range(len(monthlies) - 1):
            a, b = monthlies[i], monthlies[i + 1]
            if kind == "month":
                out.append((a, b, b, True))
            elif i + 2 < len(monthlies):
                out.append((a, b, monthlies[i + 2], False))
    return out


def wings(kind, pct):
    """{friday: wing result of the week ending that Friday} for the weeks covered, carried marks, cycles not priced."""
    pnl, carried, missed = {}, 0, []
    for buy, last, exp, settles in cycles(kind):
        got = load(exp.isoformat(), kind.startswith("month"))
        tb = at16(buy)
        if got is None or tb not in got[0]:
            missed.append(f"{buy}>{exp}")
            continue
        spot, opts = got
        s0 = spot[tb]
        legs = []
        for kd in ("P", "C"):
            ks = [k for (c, k), s in opts.items() if c == kd and tb in s and (k < s0 if kd == "P" else k > s0)]
            if ks:
                legs.append((kd, min(ks, key=lambda x: abs(x - s0 * (1 - pct if kd == "P" else 1 + pct)))))
        if len(legs) < 2:
            missed.append(f"{buy}>{exp}")
            continue
        week = defaultdict(float)
        for kd, k in legs:
            series = opts[(kd, k)]
            mark = series[tb]
            prev = mark + (X.fee(s0, mark) + slip(mark, s0)) / Q  # what a unit cost, all in
            day = buy + W
            while day <= last:
                if day == last and settles:
                    sp = spot[dt.datetime(exp.year, exp.month, exp.day, 11, tzinfo=U)]
                    v = X.intrinsic(kd, k, sp)
                    val = v - X.fee(sp, v) / Q
                else:
                    t = at16(day)
                    if t in series:
                        mark = series[t]
                    else:
                        carried += 1
                    val = mark
                    if day == last:
                        sp = spot.get(t, s0)
                        val = mark - (X.fee(sp, mark) + slip(mark, sp)) / Q
                week[day] += (val - prev) * Q
                prev = val
                day += W
        pnl.update(week)
    return pnl, carried, missed


print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: {len(fridays)} weekly expiries ({fridays[0]} .. {fridays[-1]}), each side {X.PCT * 100:g} % away, entered {X.ENTRY:g} h before settlement; mean premium {sum(tr.credit for _, tr in trades) / len(trades):.1f}; wings 100 lots, kept for their cycle; monthly expiries {monthlies[0]} .. {monthlies[-1]}")
print(f"   {'':40s} {'wks':>3s} {'mean':>7s} {'win':>4s} {'total':>7s} {'worst':>7s} {'worst 3':>8s} {'drawdown':>8s} {'halves':>13s} | {'alone':>7s} {'worst':>7s} | {'wings/w':>7s} {'win':>4s} {'best 3':>7s} {'on 5 worst':>15s} {'car':>3s}")
ROWS = 0
NOTES = []
for name, mult in (("held", None), ("stop 2x", 2), ("stop 3x", 3)):
    base = {f: strangle(tr, mult) for f, (_, tr) in zip(fridays, trades)}

    def line(label, w=None, carried=0):
        global ROWS
        ROWS += 1
        wk = [f for f in fridays if w is None or f in w]
        v = [base[f] + (w[f] if w else 0.0) for f in wk]
        n = len(v)
        cum = peak = dd = 0.0
        for x in v:
            cum += x
            peak = max(peak, cum)
            dd = max(dd, peak - cum)
        b = [base[f] for f in wk]
        tail = ""
        if w:
            ww = [w[f] for f in wk]
            worst5 = sorted(wk, key=lambda f: base[f])[:5]
            tail = f" | {sum(b) / n:+7.2f} {min(b):+7.1f} | {sum(ww) / n:+7.2f} {100 * sum(1 for x in ww if x > 0) / n:3.0f}% {sum(sorted(ww)[-3:]):+7.0f} {sum(w[f] for f in worst5):+7.0f}/{sum(base[f] for f in worst5):+7.0f} {carried:3d}"
        h = f"{sum(v[:n // 2]):+.0f}/{sum(v[n // 2:]):+.0f}"
        print(f"   {label:40s} {n:3d} {sum(v) / n:+7.2f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {sum(v):+7.0f} {min(v):+7.1f} {sum(sorted(v)[:3]):+8.1f} {-dd:+8.1f} {h:>13s}{tail}")

    print(f"   -- weekly strangle {name}")
    line("no wings")
    for kind, what, pcts in (("week", "week, this expiry", (0.05, 0.07, 0.10)), ("week+", "week, next expiry", (0.07, 0.10)),
                             ("month", "month, this expiry", (0.10, 0.15)), ("month+", "month, next expiry", (0.15, 0.20))):
        for pct in pcts:
            w, c, missed = wings(kind, pct)
            label = f"{what}, wings {pct * 100:g} % away"
            if missed and name == "held":
                NOTES.append(f"{label}: {len(missed)} cycles not priced ({', '.join(missed[:6])}{' ...' if len(missed) > 6 else ''})")
            if not any(f in w for f in fridays):
                print(f"   {label:40s} not priced")
                continue
            line(label, w, c)
print(f"   rows: {ROWS}")
for x in NOTES:
    print("   note: " + x)
print()
