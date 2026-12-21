"use client";
// "Switch venue?" (ADR-069): the store parks a venue switch in `venueSwitch` whenever Builder legs exist (the header
// chip, Adjust on another venue's card, Load in Builder, a share link); this dialog asks and runs the parked action.
// Mounted with the Workspace overlays, like the workbench discard question. It also says so when a screen asked for a
// venue that is not offered here (HC-SH-151), since it is mounted wherever a venue can be asked for.
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, toast } from "@hapiecoin/ui";
import { getVenueCore } from "@hapiecoin/venues/core";
import { useEffect } from "react";
import { useUiStore } from "@/lib/store";
import { notOfferedNote } from "@/lib/venue";

export function VenueSwitchDialog() {
  const pending = useUiStore((s) => s.venueSwitch);
  const venue = useUiStore((s) => s.venue);
  const confirm = useUiStore((s) => s.confirmVenueSwitch);
  const cancel = useUiStore((s) => s.cancelVenueSwitch);
  const refused = useUiStore((s) => s.venueRefused);
  const clearRefused = useUiStore((s) => s.clearVenueRefused);
  // HC-SH-151: a screen asked for a venue that is not offered here (a preview venue this build does not name); say so once
  useEffect(() => {
    if (refused === null) return;
    toast(notOfferedNote(refused), { description: "This exchange is still being built and is switched off here." });
    clearRefused();
  }, [refused, clearRefused]);
  if (!pending) return null;
  const from = getVenueCore(venue).label;
  const to = getVenueCore(pending.venue).label;
  return (
    <Dialog open onOpenChange={(o) => !o && cancel()}>
      <DialogContent className="sm:max-w-[420px]" data-testid="venue-switch-confirm">
        <DialogHeader>
          <DialogTitle>Switch to {to}?</DialogTitle>
          <DialogDescription>The Builder legs on {from} will be cleared. Saved strategies, paper and live positions are not affected.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={cancel} data-testid="venue-switch-keep">Keep {from}</Button>
          <Button variant="destructive" onClick={confirm} data-testid="venue-switch-go">Switch and clear</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
