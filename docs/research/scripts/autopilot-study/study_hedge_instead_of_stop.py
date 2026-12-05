"""A futures hedge in place of the stop on a sold strangle (the owner, 5 Dec 2026: "test hedge instead of stop").

Entries, option fee and option fill cost as study_combined_book.py (study_exits.py imported; run without -I from
this folder): one entry per expiry, a put and a call sold <percent> of the spot away, 100 lots a leg. A sold option
that is hedged is never bought back: it is held to settlement, and a futures position against it (long for the
call, short for the put) is opened and closed by rule.

The future is priced at the spot candle of the cache (no basis, no funding). Each futures fill pays 0.05 % of its
notional plus 18 % GST (the app's fee rule for Delta India) and, with "slip", 0.02 % of its notional as fill cost
(an assumption, not measured). Fills are at the close of the bar in which the rule is met, so a jump within a bar
is filled at where the bar ends. A future still open at settlement is closed at the settlement spot with its fee.

  stop 2x / 3x                 the baseline: the option bought back at double / triple, no future.
  at the strike, band B        the future is on while the spot is beyond the sold strike; off again once the spot
                               is back inside the strike by B % of the strike.
  at the stop Mx, held         at the first bar the option's mark is at M times its sale price the future is put
                               on (in place of the buy-back) and held to settlement.
  at the stop Mx, band B       the same, and the future is taken off once the spot is back inside the price at
                               which it was first put on by B %, and put on again each time the spot is beyond it.
Size: the future covers the whole leg (1.0) or half of it (0.5).

Columns: entries, mean, share positive, worst, total, the two halves, the futures fills in all, the entries on
which a future was used, and the largest number of futures fills on one entry.

Usage: python study_hedge_instead_of_stop.py <cache> <lot> <bar minutes> <entry hours before> <percent away> "" "" <label> [slip]"""
import sys
import study_exits as X

Q = X.Q
LABEL = sys.argv[8]
SLIP = len(sys.argv) > 9 and sys.argv[9] == "slip"
FUT_FEE, FUT_SLIP = 0.0005 * 1.18, 0.0002


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def fut_cost(sp, size):
    return sp * Q * size * (FUT_FEE + (FUT_SLIP if SLIP else 0.0))


def run(tr, mode, mult=3, size=1.0, band=None):
    sp0 = tr.spot[tr.t0]
    real = -tr.fee_in - sum(slip(e, sp0) for e in tr.entry)
    n = len(tr.legs)
    live = list(range(n))
    level = {i: tr.legs[i][1] for i in range(n)} if mode == "strike" else {}
    pos, fills = {}, 0  # pos[i] = the price the future against leg i was opened at

    def sign(i):
        return 1 if tr.legs[i][0] == "C" else -1

    t = tr.t0 + X.BAR
    while t <= tr.last_b and (live if mode == "stop" else True):
        sp = tr.spot.get(t)
        if mode == "stop":
            spx = sp if sp is not None else tr.settle_spot
            for i in list(live):
                px = tr.series[i].get(t)
                if px is not None and px >= mult * tr.entry[i]:
                    real += -(px - tr.entry[i]) * Q - X.fee(spx, px) - slip(px, spx)
                    live.remove(i)
        elif sp is not None:
            for i in range(n):
                if mode == "trigger" and i not in level:
                    px = tr.series[i].get(t)
                    if px is not None and px >= mult * tr.entry[i]:
                        level[i] = sp
                    else:
                        continue
                beyond = sign(i) * (sp - level[i]) >= 0
                if i not in pos and beyond:
                    pos[i] = sp
                    real -= fut_cost(sp, size)
                    fills += 1
                elif i in pos and band is not None and sign(i) * (sp - level[i] * (1 - sign(i) * band)) <= 0:
                    real += sign(i) * (sp - pos.pop(i)) * Q * size - fut_cost(sp, size)
                    fills += 1
        t += X.BAR
    ss = tr.settle_spot
    for i in list(pos):
        real += sign(i) * (ss - pos.pop(i)) * Q * size - fut_cost(ss, size)
        fills += 1
    return real + sum(tr.settle_leg(i) for i in live), fills


RULES = [("stop 2x", dict(mode="stop", mult=2)), ("stop 3x", dict(mode="stop", mult=3))]
for size in (1.0, 0.5):
    s = f", size {size:g}"
    RULES += [(f"at the strike, band {b:g} %{s}", dict(mode="strike", size=size, band=b / 100)) for b in (0.1, 0.25, 0.5, 1.0)]
    for m in (2, 3):
        RULES += [(f"at the stop {m}x, held{s}", dict(mode="trigger", mult=m, size=size))]
        RULES += [(f"at the stop {m}x, band {b:g} %{s}", dict(mode="trigger", mult=m, size=size, band=b / 100)) for b in (0.25, 0.5, 1.0)]
trades = sorted(X.trades, key=lambda x: x[0])
n, h = len(trades), len(trades) // 2
print(f"## {LABEL}{' WITH SLIPPAGE' if SLIP else ''}: expiries {trades[0][0]} .. {trades[-1][0]}, {n} entries, each side {X.PCT * 100:g} % away, 100 lots a leg")
print(f"   {'':38s} {'n':>3s} {'mean':>7s} {'win':>4s} {'worst':>8s} {'total':>8s} {'1st half':>9s} {'2nd half':>9s} {'fills':>5s} {'used':>4s} {'most':>4s}")
for name, kw in RULES:
    res = [run(tr, **kw) for _, tr in trades]
    v = [r[0] for r in res]
    print(f"   {name:38s} {n:3d} {sum(v) / n:+7.1f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {min(v):+8.1f} {sum(v):+8.1f} {sum(v[:h]):+9.1f} {sum(v[h:]):+9.1f} {sum(r[1] for r in res):5d} {sum(1 for r in res if r[1]):4d} {max(r[1] for r in res):4d}")
print(f"   rows: {len(RULES)}\n")
