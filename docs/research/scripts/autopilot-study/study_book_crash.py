"""Test A (the owner, 3 Dec 2026: "test all three"): the core BTC daily with a stop, and the "wings and a stop at
triple" daily, run side by side as one book. Does the pair draw down less than either alone, and at what split?

Both from study_wings_stop.py (imported, its table swallowed; same arguments): at the evening entry a put and a call
sold 600 from the spot rounded to 200.
  core    the two sold options with a stop at double or at triple, no wings; every day.
  crash   the same two sold options with wings 1,600 from the centre and a stop at triple, the wing kept; only on the
          days all four have a price (on the others the book holds the core alone).
A book is 100 lots of the core and k x 100 lots of the crash trade, k = 0, 0.25, 0.5, 1, 2; then the crash trade
alone. Fees and fill costs as there.

Columns: mean per day, share of days positive, total, worst day, worst three, worst seven days in a row, largest
drawdown, total over drawdown, the totals by month. Each block is printed twice: on every day, and with the single
best day of the crash trade left out (how much rests on one day).

Usage: python study_book_crash.py <cache_dir> <lot_size> 5 20 1 "" "" <label> <last expiry or ""> [slip]"""
import io, sys, contextlib

with contextlib.redirect_stdout(io.StringIO()):
    import study_wings_stop as W

days = [e for e, _ in W.trades]
core = {m: [W.run(tr, W.built[False][e], mult=m)[0] if not isinstance(W.built[False][e], str) else 0.0 for e, tr in W.trades] for m in (2, 3)}
crash = [W.run(tr, W.built[True][e], mult=3)[0] if not isinstance(W.built[True][e], str) else 0.0 for e, tr in W.trades]
winged = sum(1 for e in days if not isinstance(W.built[True][e], str))
MONTHS = sorted({e[:7] for e in days})
count = 0


def line(label, v, dd_days):
    global count
    count += 1
    n = len(v)
    cum = peak = dd = 0.0
    for x in v:
        cum += x
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    months = " ".join(f"{sum(x for e, x in zip(dd_days, v) if e[:7] == m):+6.0f}" for m in MONTHS)
    print(f"   {label:44s} {sum(v) / n:+7.2f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {sum(v):+7.0f} {min(v):+7.1f} {sum(sorted(v)[:3]):+8.1f} {min(sum(v[i:i + 7]) for i in range(n - 6)):+8.1f} {-dd:+8.1f} {sum(v) / dd if dd else 0:6.1f}  {months}")


best = max(range(len(days)), key=lambda i: crash[i])
print(f"## {W.LABEL}{' WITH SLIPPAGE' if W.SLIP else ''}: {len(days)} days ({days[0]} .. {days[-1]}); the crash trade traded on {winged}; its best day {days[best]} ({crash[best]:+.1f})")
for title, keep in (("every day", list(range(len(days)))), (f"without {days[best]}", [i for i in range(len(days)) if i != best])):
    d = [days[i] for i in keep]
    print(f"   -- {title}")
    print(f"   {'':44s} {'mean':>7s} {'win':>4s} {'total':>7s} {'worst':>7s} {'worst 3':>8s} {'worst 7d':>8s} {'drawdown':>8s} {'tot/dd':>6s}  " + " ".join(f"{m[2:]:>6s}" for m in MONTHS))
    for m in (2, 3):
        for k in (0, 0.25, 0.5, 1, 2):
            line(f"core stop {m}x" + (f" + {k:g} x crash" if k else " alone"), [core[m][i] + k * crash[i] for i in keep], d)
    line("crash alone (wings, stop 3x, wing kept)", [crash[i] for i in keep], d)
print(f"   rows: {count}\n")
