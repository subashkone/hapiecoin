"""Where every Autopilot paper strategy stands now: its closed trades since a first expiry, and its open trades at the
last 1-minute mark of fetch_paper.py, each trade counted ONCE (the export holds one copy per user; see
paper_by_expiry.py). Before fees. A leg's result is (exit or last mark - entry) x lots x lot size, negative for a
sold leg. A strategy a user saved is labelled "(a saved copy)".

Prints, by coin and strategy: the closed total and count for expiries from <first expiry> up to the day before
<today>, then for each expiry from <today> on: the result so far (closed legs + open legs at the mark), the premium
sold, and what happened (legs closed with their reason and hour IST, legs still open at mark / entry).

Usage: python -I paper_standing.py <export.json> <candles dir> <first expiry YYYY-MM-DD> <today YYYY-MM-DD>"""
import json, os, sys, collections, datetime as dt

doc = json.load(open(sys.argv[1], encoding="utf-8"))
CAND, FIRST, TODAY = sys.argv[2], sys.argv[3], sys.argv[4]
LOT = {"BTC": 0.001, "ETH": 0.01, "XAUT": 0.001}
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
_c = {}


def last_mark(sym):
    if sym not in _c:
        p = os.path.join(CAND, f"MARK_{sym}.json")
        rows = json.load(open(p)) if os.path.exists(p) else []
        _c[sym] = float(max(rows, key=lambda r: r["time"])["close"]) if rows else None
    return _c[sym]


def hhmm(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(IST).strftime("%d %H:%M")


seen = set()
skipped = 0  # expired before today but not archived, or with no realised figure
closed = collections.defaultdict(lambda: [0.0, 0])
now = collections.defaultdict(list)
for x in doc["trades"]:
    if not x["legs"]:
        continue
    key = (x["playbook"], x["started_at"][:13], tuple(sorted((l["symbol"], l["side"], str(l["lots"])) for l in x["legs"])))
    if key in seen:
        continue
    seen.add(key)
    e = max(l["expiry"] for l in x["legs"])[:10]
    name = x["name"].replace(" · Autopilot", "")
    if str(x["playbook"]).startswith("sv_"):
        name = name.split(" - ")[0].strip() + " (a saved copy)"
    k = (x["coin"], name)
    if e < TODAY:
        if x["status"] == "archived" and x["realized_pnl_usd"] is not None and e >= FIRST:
            closed[k][0] += float(x["realized_pnl_usd"])
            closed[k][1] += 1
        elif e >= FIRST:
            skipped += 1
        continue
    q, pnl, prem, notes, missing = LOT[x["coin"]], 0.0, 0.0, [], 0
    for l in x["legs"]:
        sign = -1 if l["side"] == "sell" else 1
        ent = float(l["entry_price"])
        n = float(l["lots"]) * q
        if l["side"] == "sell":
            prem += ent * n
        if l["exit_price"] is not None:
            px = float(l["exit_price"])
            notes.append(f"{l['side'][0]}{l['kind'][0].upper()}{l['strike']} {ent:.1f}>{px:.1f} {l['close_reason'] or 'closed'} {hhmm(l['closed_at'])}")
        else:
            px = last_mark(l["symbol"])
            if px is None:
                missing += 1
                px = ent
            notes.append(f"{l['side'][0]}{l['kind'][0].upper()}{l['strike']} {ent:.1f}>{px:.1f} open")
        pnl += sign * (px - ent) * n
    now[k].append((e, x["started_at"], pnl, prem, x["status"], "; ".join(notes), missing))

print(f"exported {doc['exported_at_utc']}; once per trade, before fees; closed = expiries {FIRST} to the day before {TODAY}; then every trade expiring {TODAY} or later, open legs at the last 1-minute mark")
tot_c = tot_n = 0.0
for k in sorted(set(closed) | set(now)):
    c = closed.get(k, [0.0, 0])
    t = sum(r[2] for r in now.get(k, []))
    tot_c += c[0]
    tot_n += t
    print(f"\n{k[0]} {k[1]}\n   closed before: {c[0]:+8.1f} on {c[1]} trades;  expiring {TODAY} or later: {t:+8.1f};  together {c[0] + t:+8.1f}")
    for e, st, pnl, prem, status, notes, missing in sorted(now.get(k, [])):
        print(f"   exp {e[5:]} entered {hhmm(st)} IST  {pnl:+8.1f} on premium {prem:7.1f}  [{'open' if status != 'archived' else 'closed'}]  {notes}{'  (NO MARK for ' + str(missing) + ' legs)' if missing else ''}")
print(f"\nexpired before {TODAY} and left out (not archived, or no realised figure): {skipped}")
print(f"\nall strategies: closed before {tot_c:+.1f}; expiring {TODAY} or later {tot_n:+.1f}; together {tot_c + tot_n:+.1f}")
