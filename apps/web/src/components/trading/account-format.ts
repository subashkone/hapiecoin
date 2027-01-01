// How figures and times of an exchange account are written on the read-only card (HC-TR-362) and on the order ticket
// and list under it (HC-TR-369, HC-TR-370): as the exchange reported them, grouped for reading and never rounded.
import { fmtExpiry, fmtStrike } from "@/lib/format";
import { parseVenueSymbol } from "@/lib/strategy/positions";

/** "BTC 24 Sep 2027 46,000 Call" when the exchange's symbol is one this app can read; the symbol as it was sent otherwise. */
export function positionLabel(symbol: string, venue: string): string {
  const parsed = parseVenueSymbol(symbol, venue);
  if (parsed === null || parsed.kind === "future") return symbol;
  return `${parsed.asset} ${fmtExpiry(parsed.expiry, true)} ${fmtStrike(parsed.strike)} ${parsed.kind === "call" ? "Call" : "Put"}`;
}

/**
 * A decimal exactly as the exchange reported it: the whole part grouped in thousands for reading, every digit after
 * the point kept, nothing rounded. Anything that is not a plain decimal is shown as it came.
 */
export function asReported(value: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(value);
  if (!m) return value;
  return `${m[1] ?? ""}${(m[2] ?? "").replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${m[3] ?? ""}`;
}

/**
 * When a read was made, in the viewer's own zone, to the second; with its day in front when that day is not today,
 * because the card is not read again by itself and may have been left open.
 */
export function readAtLabel(iso: string, timeZone?: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const zone = timeZone ? { timeZone } : {};
  const day = (d: Date) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", ...zone }).format(d);
  const time = new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short", ...zone }).format(at);
  return day(at) === day(now) ? time : `${day(at)}, ${time}`;
}
