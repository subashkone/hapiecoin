"""The combined book, step 2: the strategies of study_combined_book.py added together by day and by week.

All figures in USD for 100 lots a leg unless a share is named ("0.25 x crash" is 25 lots a leg), after fees and fill
costs. A book is the plain sum of its strategies' results on the same expiry day.

By day (the daily strategies only): mean per day, share of days positive, worst day, worst three and seven days in a
row, largest drawdown, total, total over drawdown, mean over the worst day (as a positive ratio), the totals of the
first and second half.
By week (weeks ending on a Friday expiry, where the weekly cache has that Friday): the daily strategies of the seven
expiries up to that Friday, alone and with the Friday weekly strangles added.

Usage: python -I book_combined.py <BTC daily.json> <ETH daily.json> <BTC weekly.json> <ETH weekly.json>"""
import sys, json, datetime as dt

B, E, BW, EW = (json.load(open(p)) for p in sys.argv[1:5])
days = [d for d in B["days"] if d in set(E["days"])]
ib, ie = {d: i for i, d in enumerate(B["days"])}, {d: i for i, d in enumerate(E["days"])}
b = lambda k: [B[k][ib[d]] for d in days]
e = lambda k: [E[k][ie[d]] for d in days]
add = lambda *vs: [sum(x) for x in zip(*vs)]
mul = lambda f, v: [f * x for x in v]
count = 0


def figures(v):
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    run_of = lambda k: min(sum(v[i:i + k]) for i in range(len(v) - k + 1))
    return sum(v) / len(v), 100 * sum(1 for x in v if x > 0) / len(v), min(v), run_of(3), run_of(7), dd


def line(label, v):
    global count
    count += 1
    m, w, lo, w3, w7, dd = figures(v)
    h = len(v) // 2
    print(f"   {label:62s} {m:+7.2f} {w:3.0f}% {lo:+7.1f} {w3:+8.1f} {w7:+8.1f} {-dd:+8.1f} {sum(v):+7.0f} {sum(v) / dd if dd else 0:6.1f} {m / -lo if lo < 0 else 0:6.3f} {sum(v[:h]):+7.0f} {sum(v[h:]):+7.0f}")


head = f"   {'':62s} {'mean':>7s} {'win':>4s} {'worst':>7s} {'worst 3d':>8s} {'worst 7d':>8s} {'drawdown':>8s} {'total':>7s} {'tot/dd':>6s} {'m/wrst':>6s} {'half 1':>7s} {'half 2':>7s}"
BOOKS = [
    ("the book as proposed: BTC stop 2x + BTC widen + 0.25 crash + ETH widen + ETH stop 2x", add(b("stop2"), b("widen3"), mul(0.25, b("crash")), e("widen3"), e("stop2"))),
    ("lean: BTC widen + 0.25 crash + ETH widen", add(b("widen3"), mul(0.25, b("crash")), e("widen3"))),
    ("lean without the crash trade: BTC widen + ETH widen", add(b("widen3"), e("widen3"))),
    ("defensive: BTC stop 2x + 0.25 crash + ETH stop 2x", add(b("stop2"), mul(0.25, b("crash")), e("stop2"))),
    ("switch: BTC switch + 0.25 crash + ETH switch", add(b("switch"), mul(0.25, b("crash")), e("switch"))),
    ("widen with the stop at double after a move: BTC + 0.25 crash + ETH", add(b("widen2"), mul(0.25, b("crash")), e("widen2"))),
    ("yardstick: BTC stop 3x + ETH stop 3x", add(b("stop3"), e("stop3"))),
]
print(f"## The combined book WITH SLIPPAGE: {len(days)} days ({days[0]} .. {days[-1]}); evenings after a 3 % day: BTC {sum(b('big'))}, ETH {sum(e('big'))}; the crash trade traded on {B['crash_days']} days")
print("   -- single strategies, 100 lots a leg")
print(head)
for name, v in (("BTC stop at double", b("stop2")), ("BTC stop at triple (the plain strangle)", b("stop3")), ("BTC 2 % after a 3 % day, stop at triple (widen)", b("widen3")),
                ("BTC stop at double after a 3 % day, else triple (switch)", b("switch")), ("BTC 2 % and stop at double after a 3 % day, else 1 % triple", b("widen2")),
                ("BTC crash trade (wings, stop at triple), 100 lots", b("crash")), ("ETH stop at double", e("stop2")), ("ETH stop at triple", e("stop3")),
                ("ETH widen", e("widen3")), ("ETH switch", e("switch")), ("ETH 2 % and stop at double after a 3 % day, else 1 % triple", e("widen2"))):
    line(name, v)
print("   -- books (sums by day)")
print(head)
for name, v in BOOKS:
    line(name, v)

if "widen3_bb10" in B:
    print("   -- the buy-back: a sold option bought back alone at 10 or 20 % of its own sale price")
    print(head)
    for n in (10, 20):
        k = f"_bb{n}"
        for name, base, v in (("BTC stop at triple", b("stop3"), b("stop3" + k)), ("BTC widen", b("widen3"), b("widen3" + k)), ("BTC crash trade, 100 lots", b("crash"), b("crash" + k)),
                              ("ETH stop at triple", e("stop3"), e("stop3" + k)), ("ETH widen", e("widen3"), e("widen3" + k))):
            line(f"{name}, buy back at {n} %  (changed on {sum(1 for x, y in zip(base, v) if abs(x - y) > 1e-9)} days, better on {sum(1 for x, y in zip(base, v) if y > x + 1e-9)})", v)
        lean = add(b("widen3" + k), mul(0.25, b("crash" + k)), e("widen3" + k))
        line(f"LEAN BOOK with the buy-back at {n} %", lean)
        BOOKS.append((f"lean with the buy-back at {n} %", lean))
        line(f"lean, buy-back at {n} % on the strangles only (not the crash trade)", add(b("widen3" + k), mul(0.25, b("crash")), e("widen3" + k)))
    line("LEAN BOOK without a buy-back (as above)", add(b("widen3"), mul(0.25, b("crash")), e("widen3")))

fr = [d for d in BW["days"] if d in set(EW["days"]) and days[0] <= d <= days[-1]]
wk = lambda v, f: sum(x for d, x in zip(days, v) if (dt.date.fromisoformat(f) - dt.timedelta(days=6)).isoformat() <= d <= f)
full = [f for f in fr if (dt.date.fromisoformat(f) - dt.timedelta(days=6)).isoformat() >= days[0]]
wb, we = {d: i for i, d in enumerate(BW["days"])}, {d: i for i, d in enumerate(EW["days"])}
print(f"\n   -- by week: {len(full)} weeks ending on a Friday expiry ({full[0]} .. {full[-1]})")
print(f"   {'':62s} {'mean':>8s} {'win':>4s} {'worst':>8s} {'drawdown':>8s} {'total':>7s}")


def wline(label, v):
    global count
    count += 1
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    print(f"   {label:62s} {sum(v) / len(v):+8.1f} {100 * sum(1 for x in v if x > 0) / len(v):3.0f}% {min(v):+8.1f} {-dd:+8.1f} {sum(v):+7.0f}")


th = [BW["take_half"][wb[f]] + EW["take_half"][we[f]] for f in full]
s3 = [BW["stop3"][wb[f]] + EW["stop3"][we[f]] for f in full]
wline("Friday weeklies alone, take half (BTC + ETH)", th)
wline("Friday weeklies alone, stop at triple (BTC + ETH)", s3)
for name, v in BOOKS:
    d = [wk(v, f) for f in full]
    wline(name[:62], d)
    wline("   + the Friday weeklies, take half", add(d, th))
print(f"   rows: {count}\n")
