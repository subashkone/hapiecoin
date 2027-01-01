"use client";
// HC-SH-158 (ADR-181, ADR-182): the agreement that lets a key connected to READ an account be used for orders. The
// sentence is the server's own (`words`), shown whole; it is agreed to with the typed word and, where the
// authenticator is on, its code. It holds for this key only, and the server decides: the card under it turns to
// REAL MONEY only when the server answers that it is agreed.
import type { OrderConsent } from "@hapiecoin/schema";
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, toast } from "@hapiecoin/ui";
import { useState } from "react";
import { SECOND_FACTOR_MISSING_MESSAGE, SecondFactorField, secondFactorMissing } from "@/components/dialogs/SecondFactorField";
import { useAgreeOrders } from "@/lib/api/preview-orders";
import { useMe } from "@/lib/api/queries";
import { isSecondFactorError } from "@/lib/api/second-factor";
import { RealMoneyTag } from "./RealMoneyTag";
import { TypedConfirm, isLiveConfirm } from "./TypedConfirm";

export function OrderConsentDialog({ consent, label, keyLabel, onOpenChange }: { consent: OrderConsent; label: string; keyLabel: string; onOpenChange: (open: boolean) => void }) {
  const agree = useAgreeOrders();
  const me = useMe();
  const needsCode = me.data?.twoFactorEnabled === true;
  const [word, setWord] = useState("");
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const ready = isLiveConfirm(word);
  const send = (): void => {
    setRefusal(null);
    setCodeError(null);
    if (secondFactorMissing(needsCode, code)) return setCodeError(SECOND_FACTOR_MISSING_MESSAGE);
    agree.mutate(
      { keyId: consent.accountId, confirm: word, ...(needsCode ? { code } : {}) },
      {
        onSuccess: () => {
          toast.success(`Orders allowed with key ${keyLabel}`, { description: `Every order on ${label} is for real money` });
          onOpenChange(false);
        },
        onError: (e) => {
          if (isSecondFactorError(e)) setCodeError(e.message);
          else setRefusal(e.message);
          // refused for want of a code on an account whose authenticator was switched on elsewhere: the field appears
          if (isSecondFactorError(e) && !needsCode) void me.refetch();
        },
      },
    );
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!agree.isPending) onOpenChange(open); }}>
      <DialogContent className="sm:max-w-[520px]" data-testid="order-consent-dialog">
        <DialogHeader>
          <DialogTitle>
            Allow orders with key {keyLabel} <RealMoneyTag label={label} className="ml-1 align-middle" />
          </DialogTitle>
          <DialogDescription>
            Until now this key only read the {label} account. {label} has no test environment: an order placed with it is a real order.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3 text-xs">
          <p className="rounded border border-loss/60 bg-loss/5 p-2 text-sm" data-testid="order-consent-words">
            {consent.words}
          </p>
          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
            <li>One order at a time, of {label}&apos;s smallest size, and only when you place it.</li>
            <li>It holds for this key alone; a key connected again has no agreement.</li>
            <li>You can withdraw it on the card whenever no order sent through the key is open.</li>
          </ul>
          <TypedConfirm value={word} onChange={setWord} onSubmit={send} disabled={agree.isPending} focusKey verb="agree" />
          {needsCode ? <SecondFactorField value={code} onChange={(v) => { setCode(v); setCodeError(null); }} error={codeError} what="this agreement" name="order-consent-second-factor" /> : null}
          {!needsCode && codeError ? <p className="text-loss" role="alert" data-testid="order-consent-code-error">{codeError}</p> : null}
          {refusal ? <p className="rounded border border-border p-2 text-loss" role="alert" data-testid="order-consent-refusal">{refusal}</p> : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={agree.isPending} onClick={() => onOpenChange(false)} data-testid="order-consent-close">
            Not now
          </Button>
          <Button variant="destructive" loading={agree.isPending} disabled={!ready} onClick={send} data-testid="order-consent-agree">
            I agree
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
