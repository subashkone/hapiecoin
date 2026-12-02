"use client";
// The three-coin price bar under the navigation of the Autopilot screen (HC-SH-146, ADR-159): the futures price and
// 24-hour change of every coin Autopilot trades, with the feed status. It reads the exchange Autopilot's strategies
// trade on (the default venue), never the Desk's venue switch, and greys its figures when the feed is not live (paused,
// connecting, offline). It does not look at a price's own age: a feed that stays open while its source stalls is not
// seen here (GAPS #195 d). Display only: nothing here reaches an order.
import { cn } from "@hapiecoin/ui";
import { UNDERLYINGS, type Underlying } from "@hapiecoin/schema";
import { DEFAULT_VENUE, getVenueCore } from "@hapiecoin/venues/core";
import { fmtPct, fmtPrice } from "@/lib/format";
import { useConnectionStatus, useFlash, useSpot } from "@/lib/gateway/hooks";
import { ASSET_META, useUiStore } from "@/lib/store";
import { FeedStatus } from "./widgets";

function Coin({ asset, live }: { asset: Underlying; live: boolean }) {
  const spot = useSpot(asset, DEFAULT_VENUE);
  const flash = useFlash(spot?.dir ?? null, spot?.updatedAt);
  const c = spot?.c24;
  return (
    <span className="flex items-baseline gap-1.5" data-testid={`strip-${asset}`} data-stale={!live} title={live ? `${ASSET_META[asset].name} futures` : `${ASSET_META[asset].name} futures · the feed is not live: this may be an old price`}>
      <span className="micro">{asset}</span>
      <span className={cn("num text-sm font-medium", live ? flash : "text-muted-foreground")} data-testid={`strip-price-${asset}`}>
        {spot ? fmtPrice(spot.price) : "—"}
      </span>
      <span className={cn("num hidden text-2xs sm:inline", !live || c === undefined ? "text-muted-foreground" : c >= 0 ? "text-profit" : "text-loss")} data-testid={`strip-change-${asset}`}>
        {fmtPct(c)}
      </span>
      {live ? null : <span className="sr-only">the feed is not live: this may be an old price</span>}
    </span>
  );
}

export function PriceStrip() {
  const status = useConnectionStatus();
  const paused = useUiStore((s) => s.feedPaused);
  const live = !paused && status === "open";
  const core = getVenueCore(DEFAULT_VENUE);
  return (
    <div role="region" aria-label="Futures prices" data-testid="price-strip" data-venue={DEFAULT_VENUE} className="flex h-9 items-center gap-2 border-b border-border bg-header-bg px-4 text-header-fg">
      {/* the prices scroll inside their own box on a narrow screen; the feed status stays in view beside them */}
      <div className="flex min-w-0 flex-1 items-center gap-4 overflow-x-auto whitespace-nowrap [scrollbar-width:none] md:gap-6">
        <span className="micro hidden md:inline">Futures · {core.label}</span>
        {UNDERLYINGS.filter((a) => (core.underlyings as readonly string[]).includes(a)).map((a) => (
          <Coin key={a} asset={a} live={live} />
        ))}
        <span className="hidden text-3xs text-muted-foreground md:inline">24h</span>
      </div>
      <FeedStatus />
    </div>
  );
}
