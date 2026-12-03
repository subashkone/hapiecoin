"""The days behind the worst day and the largest drawdown of the BTC daily "wings-3" with a stop on each sold option,
the wing kept (the owner, 3 Dec 2026: "largest drawdown and worst day what happened can you explain?"). Imports
study_wings_stop.py (its table is swallowed); same arguments, then the stop multiple.

Prints the days of the largest drawdown (from the day after the peak to the trough) and the five worst days, each
with: the result, the spot at the entry, its high and low before the settlement and the settlement, the four legs
with their sale or purchase price, the bar (UTC) and mark of each stop, and what each leg paid at the settlement.

Usage: python study_wings_stop_days.py <cache_dir> <lot_size> 5 20 1 "" "" <label> <last expiry or ""> [slip or ""] <stop multiple>"""
import io, sys, contextlib

MULT = float(sys.argv[11])
with contextlib.redirect_stdout(io.StringIO()):
    import study_wings_stop as W
X, Q = W.X, W.Q


def detail(tr, legs0):
    legs = [dict(l) for l in legs0]
    sp0 = tr.spot[tr.t0]
    notes, t = [], tr.t0 + X.BAR
    while t <= tr.last_b and any(l["open"] and l["sign"] < 0 for l in legs):
        for l in legs:
            m = l["series"].get(t)
            if l["open"] and l["sign"] < 0 and m is not None and m >= MULT * l["entry"]:
                l["open"] = False
                notes.append(f"stop {l['kind']}{l['k']} at {m:.1f} ({t:%d %H:%M})")
        t += X.BAR
    path = [v for k, v in tr.spot.items() if tr.t0 <= k <= tr.last_b]
    out = []
    for l in legs0:
        v = X.intrinsic(l["kind"], l["k"], tr.settle_spot)
        out.append(f"{'sold' if l['sign'] < 0 else 'bought'} {l['kind']}{l['k']} {l['entry']:.1f} (settles {v:.1f})")
    return f"spot {sp0:.0f}, high {max(path):.0f}, low {min(path):.0f}, settled {tr.settle_spot:.0f} ({100 * (tr.settle_spot / sp0 - 1):+.1f} %) | " + "; ".join(out) + " | " + ("; ".join(notes) or "no stop")


rows = [(e, tr, W.built[True][e]) for e, tr in W.trades if not isinstance(W.built[True][e], str)]
res = [(e, tr, legs, W.run(tr, legs, mult=MULT)[0], W.run(tr, W.built[False][e], mult=MULT)[0]) for e, tr, legs in rows]
cum = peak = dd = 0.0
pk_i = lo = hi = -1
for i, r in enumerate(res):
    cum += r[3]
    if cum > peak:
        peak, pk_i = cum, i
    if peak - cum > dd:
        dd, lo, hi = peak - cum, pk_i + 1, i
print(f"## {W.LABEL}{' WITH SLIPPAGE' if W.SLIP else ''}, stop {MULT:g}x, wing kept: {len(res)} days; total {sum(r[3] for r in res):+.0f}")
print(f"-- the largest drawdown {-dd:+.1f}: {res[lo][0]} .. {res[hi][0]} ({hi - lo + 1} traded days; the same days without wings {sum(r[4] for r in res[lo:hi + 1]):+.1f})")
for e, tr, legs, v, nk in res[lo:hi + 1]:
    print(f"   {e} {v:+7.1f} (without wings {nk:+7.1f})  {detail(tr, legs)}")
print("-- the five worst days")
for e, tr, legs, v, nk in sorted(res, key=lambda r: r[3])[:5]:
    print(f"   {e} {v:+7.1f} (without wings {nk:+7.1f})  {detail(tr, legs)}")
print("-- the five best days")
for e, tr, legs, v, nk in sorted(res, key=lambda r: -r[3])[:5]:
    print(f"   {e} {v:+7.1f} (without wings {nk:+7.1f})  {detail(tr, legs)}")
