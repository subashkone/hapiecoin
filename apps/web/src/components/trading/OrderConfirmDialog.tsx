"use client";
// HC-TR-369, HC-TR-370 (ADR-182): the last look before a request for a REAL order leaves: one sentence saying what is
// sent, the REAL MONEY mark, and the typed word. Used for a new order and for an order sent again. What the server
// refuses before sending is shown in its own words; an answer that never arrived, or one that could not be used, is
// said to be just that, because the order may exist all the same. The dialog stays open while its request is on its
// way, so the answer cannot land unseen.
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@hapiecoin/ui";
import { useState } from "react";
import { ApiError } from "@/lib/api/client";
import { RealMoneyTag } from "./RealMoneyTag";
import { TypedConfirm, isLiveConfirm } from "./TypedConfirm";

/** What a request was for: a new order, an order sent again, a cancel, or a read (a check, a settling). */
export type SentFor = "place" | "again" | "cancel" | "read";
/**
 * The statuses the API answers with BEFORE anything has left for the exchange: a refusal of one of these is the
 * whole story, in the server's own sentence. Every other answer (a server error, a proxy's timeout) may have come
 * after the request left.
 */
const BEFORE_SENDING = new Set([400, 401, 403, 404, 409, 429, 503]);
/** Codes this app gives an answer it could not read: not the server's word on anything. */
const NOT_AN_ANSWER = new Set(["HTTP_ERROR", "INVALID_RESPONSE", "EMPTY_RESPONSE", "UNAUTHORIZED"]); // (the API's own 401 says UNAUTHENTICATED; UNAUTHORIZED is what this app calls a 401 it could not read)

/**
 * What to say of a request that failed. Only a refusal the server gave before sending anything is shown as a
 * refusal. No answer at all, an answer that could not be read, a server error or a proxy's timeout each leave it
 * NOT KNOWN whether the exchange has the order, and that is what is said.
 */
export function sendFailure(e: unknown, label: string, sentFor: SentFor = "place"): string {
  if (e instanceof ApiError && BEFORE_SENDING.has(e.status) && !NOT_AN_ANSWER.has(e.code)) return e.message;
  const came = e instanceof ApiError ? `The answer that came back could not be used (${e.status}: ${e.message})` : "No answer came back";
  if (sentFor === "place") return `${came}, so it is not known whether ${label} has the order. Close this and look at the list below before anything else. Placing the same order again within ten minutes repeats the same request, which cannot make a second order.`;
  if (sentFor === "again") return `${came}, so it is not known whether ${label} has the order. Close this and check the order in the list before anything else.`;
  if (sentFor === "cancel") return `${came}, so it is not known whether the cancel reached ${label}. Check the order before anything else.`;
  return `${came}. Nothing is known to have changed · try again.`;
}

export interface OrderConfirmDialogProps {
  label: string;
  title: string;
  /** The order in one sentence. */
  sentence: string;
  /** Lines under it: the cost, the key. */
  details: string[];
  /** The verb of the typed-word line and the button: "place", "send again". */
  verb: string;
  action: string;
  pending: boolean;
  /** The server's refusal of the last press, or that no answer came. */
  failure: string | null;
  onConfirm: (word: string) => void;
  onOpenChange: (open: boolean) => void;
}

export function OrderConfirmDialog({ label, title, sentence, details, verb, action, pending, failure, onConfirm, onOpenChange }: OrderConfirmDialogProps) {
  const [word, setWord] = useState("");
  const ready = isLiveConfirm(word);
  const send = (): void => {
    if (ready && !pending) onConfirm(word);
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!pending) onOpenChange(open); }}>
      <DialogContent className="sm:max-w-[520px]" data-testid="order-confirm-dialog">
        <DialogHeader>
          <DialogTitle>
            {title} <RealMoneyTag label={label} className="ml-1 align-middle" />
          </DialogTitle>
          <DialogDescription>
            This sends a real order to {label}. {label} has no test environment.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-2 text-xs">
          <p className="rounded border border-loss/60 bg-loss/5 p-2 text-sm" data-testid="order-confirm-sentence">
            {sentence}
          </p>
          <ul className="space-y-0.5 text-muted-foreground" data-testid="order-confirm-details">
            {details.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
          <TypedConfirm value={word} onChange={setWord} onSubmit={send} disabled={pending} focusKey verb={verb} />
          {failure ? <p className="rounded border border-border p-2 text-loss" role="alert" data-testid="order-confirm-failure">{failure}</p> : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)} data-testid="order-confirm-close">
            Close
          </Button>
          <Button variant="destructive" loading={pending} disabled={!ready} onClick={send} data-testid="order-confirm-send">
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
