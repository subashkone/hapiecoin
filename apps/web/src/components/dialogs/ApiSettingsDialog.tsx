"use client";
// Delta Exchange API Settings (HC-SH-031..037, HC-SH-123): status block, the connected keys (one row per account,
// each with its label, masked key and Disconnect), exchange select with fee line, a label and the credentials for a
// new key, whitelist IP copy, Connect & Save → POST /v1/credentials, Disconnect → DELETE. The secret never echoes.
// Several keys per exchange are the accounts of ADR-068 (Delta sub-accounts): a strategy trades through one of them.
// HC-SH-156 (ADR-179): when the exchange picked is one whose account HapieCoin only READS (CoinSwitch), the dialog says
// so in that exchange's own words, lists that exchange's read-only keys, and connects through a mutation of its own,
// so the key never enters the trading keys. Whether this user may connect one there is the server's answer; where it
// is no, the form gives way to one sentence. With a Delta exchange picked nothing here differs from before.
import { MAX_ACCOUNTS_PER_BROKER } from "@hapiecoin/schema";
import {
  Button,
  Check,
  CircleAlert,
  Copy,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  Spinner,
  toast,
} from "@hapiecoin/ui";
import { useEffect, useRef, useState } from "react";
import {
  useBrokers,
  useConnectExchange,
  useConnectReadOnly,
  useCredential,
  disconnectId,
  queryKeys,
  useDisconnectExchange,
  useDisconnectReadOnly,
  useMe,
  useReadOnlyAccounts,
  useWhitelistIp,
} from "@/lib/api/queries";
import { useQueryClient } from "@tanstack/react-query";
import { isSecondFactorError } from "@/lib/api/second-factor";
import { SECOND_FACTOR_MISSING_MESSAGE, SecondFactorField, secondFactorMissing } from "./SecondFactorField";
import { useLivePositions } from "@/lib/api/live";
import { accountsOf, useCurrentAccount } from "@/lib/accounts";
import { fmtDate } from "@/lib/format";
import { useVenueId } from "@/lib/useVenue";
import { readOnlyAccount } from "@/lib/venue";
import { getVenueCore } from "@hapiecoin/venues/core";
import type { DialogProps } from "./SettingsDialogs";

/** The next free label for a broker: "Main" first, then "Sub 1", "Sub 2", … */
export function nextLabel(taken: readonly string[]): string {
  if (!taken.includes("Main")) return "Main";
  for (let i = 1; i < 100; i += 1) if (!taken.includes(`Sub ${i}`)) return `Sub ${i}`;
  return "Account";
}

export function ApiSettingsDialog({ open, onOpenChange }: DialogProps) {
  const credential = useCredential();
  const brokers = useBrokers();
  const ip = useWhitelistIp();
  const connect = useConnectExchange();
  const disconnect = useDisconnectExchange();
  // ADR-179: the keys that only read an account, and where this user may connect one (the server's answer)
  const readOnly = useReadOnlyAccounts(open); // asked when the dialog is opened, not while it waits unseen
  const connectReadOnly = useConnectReadOnly();
  const disconnectReadOnly = useDisconnectReadOnly();
  const workspaceVenue = useVenueId();
  const { account } = useCurrentAccount();
  // ADR-086: an account with the authenticator on confirms a key change with its current code
  const { data: me } = useMe();
  const qc = useQueryClient();
  const needsCode = me?.twoFactorEnabled === true;
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setCode("");
      setCodeError(null);
    }
  }, [open]);
  /** A refusal for want of a code: under the field when it is shown, else a toast and a fresh /v1/me so the field appears (2FA turned on elsewhere). */
  const refused = (e: Error, title: string): boolean => {
    if (!isSecondFactorError(e)) return false;
    if (needsCode) setCodeError(e.message);
    else {
      toast.error(title, { description: e.message });
      void qc.invalidateQueries({ queryKey: queryKeys.me });
    }
    return true;
  };
  const [brokerId, setBrokerId] = useState("");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");

  const list = brokers.data ?? [];
  const items = credential.data?.items ?? [];
  const readOnlyItems = readOnly.data?.items ?? [];
  const linkable = readOnly.data?.linkable ?? [];
  // opened from an exchange whose key this user may connect: that exchange's profile is the one shown; anywhere else, as before
  const here = linkable.includes(workspaceVenue) ? list.find((b) => b.venue === workspaceVenue)?.id : undefined;
  useEffect(() => {
    if (!brokerId) {
      const first = items[0]?.brokerId ?? list[0]?.id;
      if (first) setBrokerId(first);
    }
  }, [brokerId, items, list]);
  // On every opening, and when the server's answer arrives after it: the dialog stays mounted between openings and
  // remembers the last profile, so without this it would open on Delta's from CoinSwitch. `here` is undefined for
  // everyone who may connect no such key, so for them nothing is ever set here. A profile picked by hand afterwards stays.
  useEffect(() => {
    if (open && here) setBrokerId(here);
  }, [open, here]);
  const broker = list.find((b) => b.id === brokerId);
  /** The picked exchange's account is only read (no orders): the dialog then speaks of that exchange, not of Delta. */
  const reads = broker !== undefined && readOnlyAccount(broker.venue);
  const readsLabel = reads ? getVenueCore(broker.venue).label : "";
  const mayLink = reads && linkable.includes(broker.venue);
  // HC-SH-158 (ADR-182): where the server says this user could place single orders through such a key, the dialog no
  // longer says that none are ever placed: a key still only reads until its owner agrees to more, on the Live tab
  const mayOrder = reads && (readOnly.data?.orderable ?? []).includes(broker.venue);
  /** What such a key is for, in two words: it only reads, unless this user could agree to more. */
  const readsAs = mayOrder ? "reads the account" : "read only";
  const noOrders = reads ? (mayOrder ? `A key only reads the account until you agree, on the Live tab, that it may place orders on ${readsLabel}.` : `HapieCoin places no orders on ${readsLabel}.`) : "";
  const mine = reads ? readOnlyItems.filter((k) => k.brokerId === brokerId) : accountsOf(items, brokerId);
  // a key or a secret typed for one kind of exchange is never left in the boxes for the other
  const wasReading = useRef(reads);
  useEffect(() => {
    if (wasReading.current !== reads) {
      wasReading.current = reads;
      setApiKey("");
      setApiSecret("");
    }
  }, [reads]);
  // the label box proposes the next free name; a name already connected replaces that key
  useEffect(() => {
    if (open && brokerId) setLabel(nextLabel(mine.map((m) => m.label)));
    // once per open and per broker chosen, on purpose: the trader's typing must stay
  }, [open, brokerId, reads ? readOnlyItems.length : credential.data?.items.length]);
  const connected = items.length > 0;
  // GAPS #42: a stored key sealed under another server key answers 409 on every private call; say so here, where the fix is
  const wallet = useLivePositions(account?.brokerId ?? null, account !== null, account?.id ?? null);
  const staleKey = wallet.isError && /decrypt|reconnect/i.test(wallet.error.message);
  const replacing = mine.find((m) => m.label === label.trim());

  const copyIp = async () => {
    if (!ip.data) return;
    try {
      await navigator.clipboard.writeText(ip.data.ip);
    } catch {
      /* clipboard unavailable */
    }
    toast("Copied", { description: "IP address copied to clipboard" });
  };

  const save = () => {
    if (!apiKey.trim() || !apiSecret.trim()) {
      toast.error("Save Failed", { description: "Failed to save credentials · API key and API secret are required" });
      return;
    }
    if (!brokerId) {
      toast.error("Save Failed", { description: "Select an exchange..." });
      return;
    }
    if (!label.trim()) {
      toast.error("Save Failed", { description: "Name the account (Main, Sub 1, …)" });
      return;
    }
    if (!replacing && mine.length >= MAX_ACCOUNTS_PER_BROKER) {
      toast.error("Save Failed", { description: `At most ${MAX_ACCOUNTS_PER_BROKER} accounts per exchange` });
      return;
    }
    if (secondFactorMissing(needsCode, code)) {
      setCodeError(SECOND_FACTOR_MISSING_MESSAGE);
      return;
    }
    if (reads) {
      if (!mayLink || broker === undefined) return; // the form is not shown then; nothing is sent
      connectReadOnly.mutate(
        { brokerId, venue: broker.venue, label: label.trim(), apiKey: apiKey.trim(), apiSecret: apiSecret.trim(), ...(needsCode ? { secondFactor: code } : {}) },
        {
          onSuccess: () => {
            setApiSecret("");
            setApiKey("");
            setCode("");
            setCodeError(null);
            toast.success(`${readsLabel} key connected`, { description: mayOrder ? `It reads balance and positions · it places orders only once you agree to that on the Live tab` : replacing ? `Key for ${label.trim()} replaced · read only` : "Read only: balance and positions. No orders are placed" });
          },
          onError: (e) => {
            if (!refused(e, "Save Failed")) toast.error("Save Failed", { description: e.message });
          },
        },
      );
      return;
    }
    connect.mutate(
      { brokerId, label: label.trim(), apiKey: apiKey.trim(), apiSecret: apiSecret.trim(), ...(needsCode ? { secondFactor: code } : {}) },
      {
        onSuccess: () => {
          setApiSecret("");
          setApiKey("");
          setCode("");
          setCodeError(null);
          toast.success("Exchange Connected", { description: replacing ? `Key for ${label.trim()} replaced` : "API credentials saved to server" });
        },
        onError: (e) => {
          if (!refused(e, "Save Failed")) toast.error("Save Failed", { description: e.message });
        },
      },
    );
  };

  const remove = (id: string, name: string) => {
    if (secondFactorMissing(needsCode, code)) {
      setCodeError(SECOND_FACTOR_MISSING_MESSAGE);
      return;
    }
    disconnect.mutate(needsCode ? { id, secondFactor: code } : id, {
      onSuccess: () => {
        setCode("");
        setCodeError(null);
        toast("Exchange Disconnected", { description: `${name} · Delta Exchange credentials removed` });
      },
      onError: (e) => {
        if (!refused(e, "Could not disconnect")) toast.error("Could not disconnect", { description: e.message });
      },
    });
  };

  const removeReadOnly = (id: string, name: string) => {
    if (secondFactorMissing(needsCode, code)) {
      setCodeError(SECOND_FACTOR_MISSING_MESSAGE);
      return;
    }
    disconnectReadOnly.mutate(needsCode ? { id, secondFactor: code } : id, {
      onSuccess: () => {
        setCode("");
        setCodeError(null);
        toast(`${readsLabel} key removed`, { description: `${name} · HapieCoin no longer reads this account` });
      },
      onError: (e) => {
        if (!refused(e, "Could not disconnect")) toast.error("Could not disconnect", { description: e.message });
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" data-testid="api-dialog" data-mode={reads ? "read-only" : "trading"}>
        <DialogHeader>
          <DialogTitle>{reads ? `${readsLabel} API Settings` : "Delta Exchange API Settings"}</DialogTitle>
          <DialogDescription>
            {reads
              ? `Connect a ${readsLabel} key so HapieCoin can read that account's balance and open positions. ${noOrders}`
              : "Connect your exchange account for live trading and wallet balance. A sub-account is one more key with its own name."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {reads ? (
            <div data-testid="api-readonly-status" data-state={readOnly.isError ? "error" : readOnly.isLoading ? "checking" : mine.length > 0 ? "connected" : "disconnected"} data-count={mine.length} className="flex items-start gap-3 rounded-md border border-border bg-surface-1 p-3 text-[12.5px]">
              {readOnly.isError ? (
                <>
                  <CircleAlert className="size-4 text-warning" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <b>Could not read your {readsLabel} keys</b>
                    <div className="text-muted-foreground" data-testid="api-readonly-error">{readOnly.error.message}</div>
                    <Button variant="outline" size="sm" className="mt-1" loading={readOnly.isFetching} onClick={() => void readOnly.refetch()} data-testid="api-readonly-retry">
                      Try again
                    </Button>
                  </div>
                </>
              ) : readOnly.isLoading ? (
                <>
                  <Spinner size="sm" />
                  <b>Checking connection...</b>
                </>
              ) : mine.length > 0 ? (
                <>
                  <Check className="size-4 text-muted-foreground" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <b>{mine.length === 1 ? `Connected · ${readsAs}` : `Connected · ${readsAs} · ${mine.length} keys`}</b>
                    <div className="text-muted-foreground" data-testid="api-readonly-what">
                      {mayOrder ? `Balance and positions are read. Orders are placed on ${readsLabel} only with a key you agreed to on the Live tab.` : mayLink ? `Balance and positions are read. No order can be placed on ${readsLabel} from HapieCoin.` : `This account is not being read right now. No order can be placed on ${readsLabel} from HapieCoin.`}
                    </div>
                    <div className="mt-1 flex flex-col gap-1" data-testid="api-readonly-accounts">
                      {mine.map((it) => (
                        <div key={it.id} className="flex flex-wrap items-center gap-2 rounded border border-border px-2 py-1 font-mono text-2xs" data-testid="api-readonly-account" data-label={it.label}>
                          <b className="font-sans">{it.label}</b>
                          <span className="micro rounded border border-border px-1 font-sans" data-testid="api-readonly-pill">{mayOrder ? "reads · orders only if agreed" : "read only"}</span>
                          <span className="text-muted-foreground">API Key: {it.apiKeyMasked}</span>
                          <span className="text-muted-foreground">Connected: {fmtDate(it.connectedAt)}</span>
                          <Button variant="ghost" size="sm" className="ml-auto text-destructive" loading={disconnectReadOnly.isPending && disconnectReadOnly.variables !== undefined && disconnectId(disconnectReadOnly.variables) === it.id} onClick={() => removeReadOnly(it.id, it.label)} title="Remove this key · HapieCoin stops reading the account" data-testid="disconnect-readonly" data-account-id={it.id}>
                            Disconnect
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <CircleAlert className="size-4 text-muted-foreground" aria-hidden="true" />
                  <div>
                    <b>No {readsLabel} key connected</b>
                    <div className="text-muted-foreground">{mayLink ? `A key lets HapieCoin read the account's balance and positions. ${mayOrder ? noOrders : `It places no orders on ${readsLabel}.`}` : `Paper trading on ${readsLabel} needs no key.`}</div>
                  </div>
                </>
              )}
            </div>
          ) : (
          <div
            data-testid="api-status"
            data-state={credential.isLoading ? "checking" : connected ? "connected" : "disconnected"}
            data-count={items.length}
            className="flex items-start gap-3 rounded-md border border-border bg-surface-1 p-3 text-[12.5px]"
          >
            {credential.isLoading ? (
              <>
                <Spinner size="sm" />
                <b>Checking connection...</b>
              </>
            ) : connected ? (
              <>
                <Check className="size-4 text-profit" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <b>{staleKey ? "Connected · key needs re-entering" : items.length === 1 ? "Connected" : `Connected · ${items.length} accounts`}</b>
                  {staleKey ? (
                    <div className="mt-1 rounded border border-warning/60 p-2 text-2xs text-warning" data-testid="api-stale-key">
                      {wallet.error.message} Paste the key and secret again below and press Connect &amp; Save.
                    </div>
                  ) : null}
                  <div className="mt-1 flex flex-col gap-1" data-testid="api-accounts">
                    {items.map((it) => (
                      <div key={it.id} className="flex flex-wrap items-center gap-2 rounded border border-border px-2 py-1 font-mono text-2xs" data-testid="api-account" data-label={it.label}>
                        <b className="font-sans">{it.label}</b>
                        <span className="text-muted-foreground">API Key: {it.apiKeyMasked}</span>
                        <span className="text-muted-foreground">Connected: {fmtDate(it.connectedAt)}</span>
                        <Button variant="ghost" size="sm" className="ml-auto text-destructive" loading={disconnect.isPending && disconnect.variables !== undefined && disconnectId(disconnect.variables) === it.id} onClick={() => remove(it.id, it.label)} title="Remove this key · refused while a live strategy still trades through it" data-testid="disconnect-exchange" data-account-id={it.id}>
                          Disconnect
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <>
                <CircleAlert className="size-4 text-warning" aria-hidden="true" />
                <div>
                  <b>Not Connected</b>
                  <div className="text-muted-foreground">Enter your Delta Exchange API credentials to enable live trading.</div>
                </div>
              </>
            )}
          </div>
          )}

          <div className="micro mt-4 mb-1.5">Select Exchange</div>
          <Select
            aria-label="Select Exchange"
            value={brokerId}
            onValueChange={setBrokerId}
            placeholder={list.length ? "Select an exchange" : "No exchanges configured"}
            options={list.map((b) => ({ value: b.id, label: `${b.name} (${b.feePct}% fee)` }))}
          />
          <div className="mt-1 text-2xs text-muted-foreground" data-testid="fee-line">
            {broker ? `Fee: ${broker.feePct}% · GST: ${broker.gstPct}% · Cap: ${broker.feeCapPct}%` : ""}
          </div>

          {reads && readOnly.isError ? null : reads && !mayLink ? (
            <p className="mt-4 rounded-md border border-border bg-surface-1 p-3 text-[12.5px] text-muted-foreground" data-testid="api-readonly-closed">
              {readsLabel} keys cannot be connected on HapieCoin yet. Chains, analysis and paper trading on {readsLabel} work without one.
            </p>
          ) : (
            <>
              <div className="micro mt-4 mb-1.5">{reads ? (mine.length ? `Add a ${readsLabel} key or replace one · ${readsAs}` : `${readsLabel} API key · ${readsAs}`) : mine.length ? "Add a key (a sub-account) or replace one" : "API Credentials"}</div>
              <Field label="Account name">
                <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Main, Sub 1, Hedge book…" maxLength={32} data-testid="api-label" />
              </Field>
              {replacing ? <p className="mb-1 text-2xs text-warning" data-testid="api-replacing">Saving replaces the key stored for {replacing.label}.</p> : null}
              <Field label="API Key">
                <Input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={reads ? `Enter your ${readsLabel} API key` : "Enter your Delta Exchange API key"} autoComplete="off" className="font-mono" data-testid="api-key" />
              </Field>
              <Field label="API Secret">
                <Input type="password" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} placeholder={reads ? `Enter your ${readsLabel} API secret (64 characters, 0-9 and a-f)` : "Enter your Delta Exchange API secret"} autoComplete="new-password" className="font-mono" data-testid="api-secret" />
              </Field>
              {reads ? (
                <p className="text-2xs text-muted-foreground" data-testid="api-readonly-note">
                  HapieCoin uses this key to read the balance and the open positions, and for nothing else. The key itself can trade at {readsLabel}, so it is stored encrypted like any exchange key. It is checked with one read of the balance when you save.
                </p>
              ) : (
                <p className="text-2xs text-muted-foreground">
                  Get your API key from{" "}
                  <a href="https://www.delta.exchange/app/account/manageapikeys" target="_blank" rel="noopener noreferrer" className="underline">
                    Delta Exchange → Account → API Keys
                  </a>
                  . For a sub-account, switch to it on Delta before creating the key; its margin and positions stay apart from the main account's.
                </p>
              )}

              <div className="micro mt-4 mb-1.5">Whitelisted IP Address</div>
              <div className="flex items-center gap-2">
                <code className="rounded border border-border bg-surface-1 px-2 py-1 font-mono text-xs" data-testid="whitelist-ip">
                  {ip.data?.ip ?? (ip.isLoading ? "…" : "unavailable")}
                </code>
                <Button variant="outline" size="sm" onClick={() => void copyIp()} disabled={!ip.data} data-testid="copy-ip">
                  <Copy className="size-3.5" aria-hidden="true" /> Copy
                </Button>
              </div>
              <p className="mt-1 text-2xs text-muted-foreground">{reads ? `Add this IP to the key's IP list at ${readsLabel}: ${readsLabel} may refuse a key used from another address.` : "Add this IP to your Delta Exchange API key whitelist for secure access."}</p>
            </>
          )}
          {needsCode ? <SecondFactorField value={code} onChange={(v) => { setCode(v); setCodeError(null); }} error={codeError} what="a key change" /> : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button loading={connect.isPending || connectReadOnly.isPending} disabled={reads && (!mayLink || readOnly.isError)} onClick={save} data-testid="connect-save">
            {connect.isPending || connectReadOnly.isPending ? "Connecting..." : "Connect & Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
