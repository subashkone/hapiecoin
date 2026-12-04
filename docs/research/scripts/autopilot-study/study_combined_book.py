"""The combined book, step 1 (the owner, 4 Dec 2026: "test the combined book"): the per-day or per-week results of
each strategy of the book, written to a JSON file for book_combined.py.

Everything from study_exits.py and study_wings_stop.py (imported; run without -I from this folder; the same
arguments as study_wings_stop.py). Fees as there; with "slip" every market fill is worse than the mark by the share
measured on real fills (study_stack.py); a leg left to settlement pays its fee and no fill cost.

Mode "daily" (a daily cache), one result per expiry:
  stop2, stop3   the evening strangle, each side <percent> away, a stop on each sold option at double / triple.
  widen3         the same with the stop at triple, each side sold twice as far on an evening after the spot moved
                 more than 3 % in the 24 hours before the entry (study_skip_after_move.py).
  switch         one trade, <percent> away: the stop at double on an evening after such a move, at triple otherwise.
  widen2         twice as far and the stop at double after such a move; otherwise <percent> away, stop at triple.
  crash          BTC only: sold 600 from the centre, wings 1,600 from it, stop at triple, the wing kept
                 (study_wings_stop.py); zero on a day it cannot be built.
  big            1 on an evening after a move beyond 3 %.
  stop3_bbN, widen3_bbN, crash_bbN   the same with a buy-back: a sold option is bought back alone, at the mark with
                 its fee and fill cost, once its mark is at or under N % of its own sale price (N = 10, 20).
Mode "weekly" (a weekly cache, hourly bars), one result per expiry:
  stop3          each side <percent> away, the stop at triple.
  take_half      the same, and the whole trade closed once it is ahead by half the premium.

Usage: python study_combined_book.py <cache> <lot> <bar minutes> <entry hours before> <percent away> "" "" <label> "" slip daily|weekly <out.json>"""
import io, os, sys, json, contextlib, datetime as dt

MODE, OUT = sys.argv[11], sys.argv[12]
first = sorted(d for d in os.listdir(sys.argv[1]) if os.path.isdir(os.path.join(sys.argv[1], d)))[0]
CRASH = MODE == "daily" and any(f.startswith("MARK_BTCUSD") for f in os.listdir(os.path.join(sys.argv[1], first)))
if CRASH:  # the winged structure is in BTC strike steps: study_wings_stop.py is imported for BTC daily only
    with contextlib.redirect_stdout(io.StringIO()):
        import study_wings_stop as W
    X = W.X
else:
    import study_exits as X
Q = X.Q
LABEL = sys.argv[8]
SLIP = len(sys.argv) > 10 and sys.argv[10] == "slip"


def slip(p, sp):
    if not SLIP:
        return 0.0
    r = p / sp
    return p * Q * (0.01 if r >= 0.004 else 0.025 if r >= 0.0007 else 0.065)


def run(tr, mult, take=None, bb=None):
    sp0 = tr.spot[tr.t0]
    costs = tr.fee_in + sum(slip(e, sp0) for e in tr.entry)
    live, realised, t = list(range(len(tr.legs))), -costs, tr.t0 + X.BAR
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        px = {i: tr.series[i].get(t) for i in live}
        for i in list(live):
            if px[i] is not None and (px[i] >= mult * tr.entry[i] or (bb is not None and px[i] <= bb * tr.entry[i])):
                realised += -(px[i] - tr.entry[i]) * Q - X.fee(sp, px[i]) - slip(px[i], sp)
                live.remove(i)
        if take is not None and live and all(px[i] is not None for i in live):
            rest = sum(-(px[i] - tr.entry[i]) * Q for i in live)
            if (realised + costs + rest) / tr.credit >= take:
                return realised + rest - sum(X.fee(sp, px[i]) + slip(px[i], sp) for i in live)
        t += X.BAR
    return realised + sum(tr.settle_leg(i) for i in live)


def run_crash(tr, legs, bb=None):
    """The winged trade of study_wings_stop.py with the stop at triple and the wing kept, written out here so that a
    buy-back can be a share of each sold option's own sale price (there it is one price). Without a buy-back it must
    equal W.run(tr, legs, mult=3): asserted below."""
    sp0 = tr.spot[tr.t0]
    real = -sum(X.fee(sp0, l["entry"]) + slip(l["entry"], sp0) for l in legs)
    live = [l for l in legs if l["sign"] < 0]
    t = tr.t0 + X.BAR
    while t <= tr.last_b and live:
        sp = tr.spot.get(t, tr.settle_spot)
        for l in list(live):
            m = l["series"].get(t)
            if m is not None and (m >= 3 * l["entry"] or (bb is not None and m <= bb * l["entry"])):
                real += -(m - l["entry"]) * Q - X.fee(sp, m) - slip(m, sp)
                live.remove(l)
        t += X.BAR
    for l in live + [l for l in legs if l["sign"] > 0]:
        v = X.intrinsic(l["kind"], l["k"], tr.settle_spot)
        real += l["sign"] * (v - l["entry"]) * Q - X.fee(tr.settle_spot, v)
    return real


BB = (0.1, 0.2)
trades = sorted(X.trades, key=lambda x: x[0])
out = {"label": LABEL, "days": [e for e, _ in trades]}
if MODE == "weekly":
    out["stop3"] = [run(tr, 3) for _, tr in trades]
    out["take_half"] = [run(tr, 3, take=0.5) for _, tr in trades]
else:
    spot_all = {}
    for e in sorted(os.listdir(X.CACHE)):
        if os.path.isdir(os.path.join(X.CACHE, e)):
            spot_all.update(X.load(e)[0])
    big, wide = [], {}
    keep = X.PCT
    X.PCT = 2 * keep
    for e, tr in trades:
        past = spot_all.get(tr.t0 - dt.timedelta(hours=24))
        big.append(past is not None and abs(100 * (tr.spot[tr.t0] / past - 1)) > 3)
        spot, opts = X.load(e)
        pk, ck = X.pick(opts, tr.t0, spot[tr.t0], "P"), X.pick(opts, tr.t0, spot[tr.t0], "C")
        if pk is not None and ck is not None:
            w = X.Trade(spot, opts, tr.t0, tr.settle, [("P", pk), ("C", ck)])
            if w.credit > 0:
                wide[e] = w
    X.PCT = keep
    s2, s3 = [run(tr, 2) for _, tr in trades], [run(tr, 3) for _, tr in trades]
    out.update(stop2=s2, stop3=s3, big=[int(b) for b in big],
               widen3=[(run(wide[e], 3) if e in wide else 0.0) if b else x for (e, _), b, x in zip(trades, big, s3)],
               switch=[a if b else x for a, x, b in zip(s2, s3, big)],
               widen2=[(run(wide[e], 2) if e in wide else 0.0) if b else x for (e, _), b, x in zip(trades, big, s3)])
    for share in BB:
        out[f"stop3_bb{int(share * 100)}"] = [run(tr, 3, bb=share) for _, tr in trades]
        out[f"widen3_bb{int(share * 100)}"] = [(run(wide[e], 3, bb=share) if e in wide else 0.0) if b else run(tr, 3, bb=share) for (e, tr), b in zip(trades, big)]
    if CRASH:
        built = {e: W.build(e, tr, True) for e, tr in trades}
        out["crash"] = [W.run(tr, built[e], mult=3)[0] if not isinstance(built[e], str) else 0.0 for e, tr in trades]
        mine = [run_crash(tr, built[e]) if not isinstance(built[e], str) else 0.0 for e, tr in trades]
        assert max(abs(a - b) for a, b in zip(mine, out["crash"])) < 1e-6, "run_crash differs from study_wings_stop.run"
        for share in BB:
            out[f"crash_bb{int(share * 100)}"] = [run_crash(tr, built[e], bb=share) if not isinstance(built[e], str) else 0.0 for e, tr in trades]
        out["crash_days"] = sum(1 for e in built if not isinstance(built[e], str))
json.dump(out, open(OUT, "w"))
print(LABEL, MODE, len(trades), trades[0][0], trades[-1][0], {k: round(sum(v), 1) for k, v in out.items() if isinstance(v, list) and k != "days"})
