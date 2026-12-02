"""The realised result of every closed Autopilot paper trade by strategy and by the day of its last expiry, each trade
counted ONCE (the export holds one copy per user; copies are told by the same playbook, the same starting hour and the
same legs and lots; the first copy met is the one counted, and copies have differed by at most 0.13). Before fees, as the app records it. Open trades are left out.

Usage: python -I paper_by_expiry.py <export.json of export_paper.mjs> <first expiry YYYY-MM-DD> <last expiry YYYY-MM-DD>"""
import json, sys, collections

doc = json.load(open(sys.argv[1], encoding="utf-8"))
FIRST, LAST = sys.argv[2], sys.argv[3]
seen, by, cnt = set(), collections.defaultdict(lambda: collections.defaultdict(float)), collections.Counter()
for x in doc["trades"]:
    if x["status"] != "archived" or x["realized_pnl_usd"] is None or not x["legs"]:
        continue
    key = (x["playbook"], x["started_at"][:13], tuple(sorted((l["symbol"], l["side"], str(l["lots"])) for l in x["legs"])))
    if key in seen:
        continue
    seen.add(key)
    e = max(l["expiry"] for l in x["legs"])[:10]
    name = x["name"]
    if str(x["playbook"]).startswith("sv_"):  # a strategy a user saved: its name is the user's text, so only its stem is kept
        name = name.split(" - ")[0].strip() + " (a saved copy)"
    if FIRST <= e <= LAST:
        by[(x["coin"], name)][e] += float(x["realized_pnl_usd"])
        cnt[(x["coin"], name)] += 1
days = sorted({e for v in by.values() for e in v})
print(f"exported {doc['exported_at_utc']}; closed paper trades, once per trade, before fees; expiries {FIRST} .. {LAST}")
print("strategy".ljust(64), " ".join(e[5:] for e in days), "   total   n")
for k in sorted(by):
    v = by[k]
    print((k[0] + " " + k[1].replace(" · Autopilot", ""))[:62].ljust(64), " ".join(f"{v[e]:+5.0f}" if e in v else "    ." for e in days), f" {sum(v.values()):+7.1f} {cnt[k]:3d}")
