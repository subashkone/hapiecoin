"""Download Delta India 1-hour MARK candles of an underlying (BTCUSD, ETHUSD) over several years, for a study that
needs only the price. Public endpoint, read-only, throttled, in windows of 60 days, written as one file
<out_dir>/MARK_<ASSET>USD.json (a list of candles, oldest first). Empty windows are skipped, so the file starts
where the exchange's history starts.
Usage: python -I fetch_underlying.py <out_dir> <first day YYYY-MM-DD> <last day YYYY-MM-DD> <asset>"""
import json, os, sys, time, urllib.request, urllib.parse, datetime as dt

OUT, FIRST, LAST, ASSET = sys.argv[1], dt.date.fromisoformat(sys.argv[2]), dt.date.fromisoformat(sys.argv[3]), sys.argv[4]
B = "https://api.india.delta.exchange/v2/history/candles"
U = dt.timezone.utc
MIN_GAP = 0.3  # seconds between requests (under 4 a second)
last_call = [0.0]


def candles(sym, start, end):
    wait = MIN_GAP - (time.monotonic() - last_call[0])
    if wait > 0:
        time.sleep(wait)
    q = urllib.parse.urlencode({"symbol": sym, "resolution": "1h", "start": int(start.timestamp()), "end": int(end.timestamp())})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(B + "?" + q, headers={"User-Agent": "research-script"}), timeout=30) as r:
                last_call[0] = time.monotonic()
                return json.loads(r.read()).get("result") or []
        except Exception:  # noqa: BLE001
            last_call[0] = time.monotonic()
            if attempt == 3:
                raise
            time.sleep(2 * (attempt + 1))


rows = {}
t = dt.datetime(FIRST.year, FIRST.month, FIRST.day, tzinfo=U)
end = dt.datetime(LAST.year, LAST.month, LAST.day, 12, tzinfo=U)
while t < end:
    nxt = min(t + dt.timedelta(days=60), end)
    got = candles(f"MARK:{ASSET}USD", t, nxt)
    for c in got:
        rows[c["time"]] = c
    print(t.date(), nxt.date(), len(got), flush=True)
    t = nxt
os.makedirs(OUT, exist_ok=True)
json.dump([rows[k] for k in sorted(rows)], open(os.path.join(OUT, f"MARK_{ASSET}USD.json"), "w"))
ks = sorted(rows)
print("done", ASSET, len(ks), dt.datetime.fromtimestamp(ks[0], U) if ks else None, dt.datetime.fromtimestamp(ks[-1], U) if ks else None, "gaps", sum(1 for a, b in zip(ks, ks[1:]) if b - a != 3600))
