"""Buying instead of selling (the owner, 5 Dec 2026: "why don't we have buying strategies in these volatile markets?"):
the evening strangle bought, the mirror of the sold one. First look, not a full study.

Entries, fee and fill cost as study_combined_book.py (study_exits.py imported; run without -I from this folder):
one entry per daily expiry, a put and a call BOUGHT <percent> of the spot away, 100 lots a leg; every market fill
worse than the mark by the measured share with "slip"; an option left to settlement pays its fee and no fill cost.

  hold             both held to settlement.
  leg at Nx        a bought option is sold alone once its mark is at or over N times what was paid; the other held.
  whole +N %       both sold once the pair is worth (1 + N / 100) times what was paid.
  cut at half      both sold once the pair is worth half of what was paid.
Each rule on every day, and only on evenings after the spot moved more than 3 % in the 24 hours before the entry.

Columns: days, mean per day, share of days positive, worst day, best day, total, the two halves.

Usage: python study_buy_strangle.py <daily cache> <lot> 5 <entry hours before> <percent away> "" "" <label> [slip]"""
import os, sys, datetime as dt
import study_exits as X

Q = X.Q
LABEL = sys.argv[8]
SLIP = len(sys.argv) > 9 and sys.argv[9] == "slip"


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def run(tr, leg=None, whole=None, cut=None):
    sp0 = tr.spot[tr.t0]
    real = -tr.fee_in - sum(slip(e, sp0) for e in tr.entry)
    live, t = list(range(len(tr.legs))), tr.t0 + X.BAR
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        px = {i: tr.series[i].get(t) for i in live}
        for i in list(live):
            if leg is not None and px[i] is not None and px[i] >= leg * tr.entry[i]:
                real += (px[i] - tr.entry[i]) * Q - X.fee(sp, px[i]) - slip(px[i], sp)
                live.remove(i)
        if len(live) == len(tr.legs) and all(px[i] is not None for i in live):
            worth = sum(px[i] for i in live) / sum(tr.entry)
            if (whole is not None and worth >= 1 + whole) or (cut is not None and worth <= cut):
                return real + sum((px[i] - tr.entry[i]) * Q - X.fee(sp, px[i]) - slip(px[i], sp) for i in live)
        t += X.BAR
    for i in live:
        v = X.intrinsic(tr.legs[i][0], tr.legs[i][1], tr.settle_spot)
        real += (v - tr.entry[i]) * Q - X.fee(tr.settle_spot, v)
    return real


trades = sorted(X.trades, key=lambda x: x[0])
spot_all = {}
for e in sorted(os.listdir(X.CACHE)):
    if os.path.isdir(os.path.join(X.CACHE, e)):
        spot_all.update(X.load(e)[0])
big = []
for e, tr in trades:
    past = spot_all.get(tr.t0 - dt.timedelta(hours=24))
    big.append(past is not None and abs(100 * (tr.spot[tr.t0] / past - 1)) > 3)
RULES = [("hold", {}), ("leg at 2x", dict(leg=2)), ("leg at 3x", dict(leg=3)), ("leg at 5x", dict(leg=5)),
         ("whole +50 %", dict(whole=0.5)), ("whole +100 %", dict(whole=1.0)), ("cut at half", dict(cut=0.5)),
         ("cut at half, leg at 3x", dict(cut=0.5, leg=3))]
print(f"## {LABEL} BOUGHT{' WITH SLIPPAGE' if SLIP else ''}: {trades[0][0]} .. {trades[-1][0]}, each side {X.PCT * 100:g} % away, 100 lots a leg; mean paid {sum(tr.credit for _, tr in trades) / len(trades):.1f}")
for label, sel in (("every day", [True] * len(trades)), ("only after a move beyond 3 %", big)):
    ts = [tr for (_, tr), s in zip(trades, sel) if s]
    n, h = len(ts), len(ts) // 2
    print(f"   -- {label}: {n} days")
    print(f"   {'':24s} {'n':>3s} {'mean':>7s} {'win':>4s} {'worst':>8s} {'best':>8s} {'total':>8s} {'1st half':>9s} {'2nd half':>9s}")
    for name, kw in RULES:
        v = [run(tr, **kw) for tr in ts]
        print(f"   {name:24s} {n:3d} {sum(v) / n:+7.1f} {100 * sum(1 for x in v if x > 0) / n:3.0f}% {min(v):+8.1f} {max(v):+8.1f} {sum(v):+8.1f} {sum(v[:h]):+9.1f} {sum(v[h:]):+9.1f}")
print()
