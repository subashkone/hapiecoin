"use client";
// HC-SH-152 (ADR-171): the currency a venue's prices and P&L are in, named on screen whenever it is not US dollars.
// The app shows every figure with "$" (or converted to rupees); on a venue that quotes and settles in USDT those
// figures are USDT, shown at 1 USDT = 1 USD. Rendered beside the header price, on the paper and live cards and in the
// trade dialog; nothing renders on a venue quoted in US dollars, so the tag is information, never decoration.
// HC-SH-153 (ADR-172): beside a figure shown in rupees the tag reads "from USDT", because "₹ … USDT" reads as two
// currencies for one amount; beside a dollar figure, and beside the header price (never converted), it stays "USDT".
import { cn } from "@hapiecoin/ui";
import { getVenueCore } from "@hapiecoin/venues/core";
import type { Currency } from "@/lib/money";
import { quoteCcyOf } from "@/lib/venue";

export function QuoteCurrencyTag({ venue, shown, className }: { venue: string | null | undefined; /** The currency the figure beside the tag is displayed in; leave out beside a raw venue price. */ shown?: Currency | undefined; className?: string | undefined }) {
  const ccy = venue ? quoteCcyOf(venue) : null;
  if (!venue || ccy === null) return null;
  const converted = shown === "INR";
  return (
    <span
      className={cn("micro inline-flex items-center rounded border border-border bg-muted px-1 font-bold text-muted-foreground", className)}
      title={converted ? `This amount is in rupees, converted from ${ccy}: prices and P&L on ${getVenueCore(venue).label} are in ${ccy}, taken as 1 ${ccy} = 1 USD and then at the dollar rate.` : `Prices and P&L on ${getVenueCore(venue).label} are in ${ccy}. They are shown here at 1 ${ccy} = 1 USD, and in rupees at the dollar rate.`}
      data-testid="quote-ccy"
      data-ccy={ccy}
    >
      {converted ? `from ${ccy}` : ccy}
    </span>
  );
}
