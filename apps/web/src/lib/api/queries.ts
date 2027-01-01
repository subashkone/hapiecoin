// Server data through TanStack Query (typescript rule 5). Keys are typed factories; mutations are
// optimistic and roll back on error. Components never call fetch directly.
import { secondFactorHeaders } from "./second-factor";
import type { TradingEnv } from "@hapiecoin/schema";
import { AccountActivity, AccountExport, AccountSnapshot, Broker, BrokerCredentialPublic, type ReadOnlyAccount, ReadOnlyAccountList, User, UserSettings, type Venue, paginated } from "@hapiecoin/schema";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiError, api, type ApiClient } from "./client";
import {
  ConnectCredentialBody,
  CredentialResponse,
  PlanState,
  ProfileUpdate,
  WhitelistIp,
  type ConnectCredentialBody as ConnectBody,
  type ProfileUpdate as ProfileUpdateT,
} from "./schemas";

export const queryKeys = {
  me: ["me"] as const,
  settings: ["settings"] as const,
  brokers: ["brokers"] as const,
  credential: ["credential"] as const,
  whitelistIp: ["credential", "whitelist-ip"] as const,
  /** ADR-179: the keys that only read an account. A key of their own, apart from `credential`, which is the trading keys. */
  readOnlyAccounts: ["read-only-accounts"] as const,
  accountSnapshot: (id: string) => ["read-only-accounts", "snapshot", id] as const,
  accountActivity: (id: string) => ["read-only-accounts", "activity", id] as const,
  /** ADR-182: everything read for the single orders of a preview exchange (the agreement, the ticket, the list) sits under this. */
  previewOrders: ["preview-orders"] as const,
  plan: ["plan"] as const,
};

const BrokerPage = paginated(Broker);
const BrokerOrList = z.union([BrokerPage, z.array(Broker)]);

/** Accepts either a paginated envelope or a bare array (the API contract allows either for small lists). */
export function toBrokerArray(v: z.infer<typeof BrokerOrList>): Broker[] {
  return Array.isArray(v) ? v : v.items;
}

export function fetchers(client: ApiClient = api) {
  return {
    me: () => client.get("/v1/me", User),
    settings: () => client.get("/v1/settings", UserSettings),
    brokers: async () => toBrokerArray(await client.get("/v1/brokers", BrokerOrList)),
    credential: () => client.get("/v1/credentials", CredentialResponse),
    whitelistIp: () => client.get("/v1/credentials/whitelist-ip", WhitelistIp),
    // ADR-179: read-only keys and what their accounts hold
    readOnlyAccounts: () => client.get("/v1/credentials/read-only", ReadOnlyAccountList),
    accountSnapshot: (id: string) => client.get(`/v1/credentials/${encodeURIComponent(id)}/account`, AccountSnapshot),
    // ADR-180: the account's recent orders and fills, and the exchange's own answers with every id replaced
    accountActivity: (id: string) => client.get(`/v1/credentials/${encodeURIComponent(id)}/account/activity`, AccountActivity),
    accountExport: (id: string) => client.get(`/v1/credentials/${encodeURIComponent(id)}/account/export`, AccountExport),
    plan: () => client.get("/v1/plan", PlanState),
    updateSettings: (patch: Partial<UserSettings>, secondFactor?: string) =>
      client.request("/v1/settings", { method: "PUT", body: patch, schema: UserSettings, ...optionalHeaders(secondFactor) }),
    updateProfile: (patch: ProfileUpdateT) => client.patch("/v1/me", ProfileUpdate.parse(patch), User),
    createBroker: (body: Omit<Broker, "id" | "scope">) => client.post("/v1/brokers", body, Broker),
    updateBroker: (id: string, body: Partial<Omit<Broker, "id" | "scope">>) =>
      client.patch(`/v1/brokers/${encodeURIComponent(id)}`, body, Broker),
    deleteBroker: (id: string) => client.delete(`/v1/brokers/${encodeURIComponent(id)}`),
    connect: (body: ConnectBody, secondFactor?: string) =>
      client.request("/v1/credentials", { method: "POST", body: ConnectCredentialBody.parse(body), schema: BrokerCredentialPublic, ...optionalHeaders(secondFactor) }),
    disconnect: (id: string, secondFactor?: string) => client.request<void>(`/v1/credentials/${encodeURIComponent(id)}`, { method: "DELETE", ...optionalHeaders(secondFactor) }), // the key row (account), ADR-068
  };
}

const f = fetchers();

export function useMe() {
  return useQuery({ queryKey: queryKeys.me, queryFn: f.me, staleTime: 60_000 });
}
export function useSettings() {
  return useQuery({ queryKey: queryKeys.settings, queryFn: f.settings, staleTime: 60_000 });
}
export function useBrokers() {
  return useQuery({ queryKey: queryKeys.brokers, queryFn: f.brokers, staleTime: 60_000 });
}
export function useCredential() {
  return useQuery({ queryKey: queryKeys.credential, queryFn: f.credential, staleTime: 30_000 });
}
/** HC-SH-138 (ADR-092): where live orders go; null until the credentials query answers. */
export function useTradingEnv(): TradingEnv | null {
  const { data } = useCredential();
  return data?.trading ?? null;
}
export function useWhitelistIp() {
  return useQuery({ queryKey: queryKeys.whitelistIp, queryFn: f.whitelistIp, staleTime: Infinity });
}
export function usePlan() {
  return useQuery({ queryKey: queryKeys.plan, queryFn: f.plan, staleTime: 60_000 });
}

/** A settings patch, with the authenticator code when the account has 2FA on and the patch touches a safety knob (ADR-086). */
export type SettingsUpdate = Partial<UserSettings> & { secondFactor?: string | undefined };

/** Optimistic settings update: the UI shows the new value at once and rolls back on failure. */
export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    // PUT /v1/settings replaces the whole strict object (GAPS #45): a partial patch is completed from the cache
    mutationFn: (input: SettingsUpdate) => f.updateSettings({ ...(qc.getQueryData<UserSettings>(queryKeys.settings) ?? {}), ...settingsPatchOf(input) }, input.secondFactor),
    onMutate: async (input) => {
      const patch = settingsPatchOf(input);
      await qc.cancelQueries({ queryKey: queryKeys.settings });
      const previous = qc.getQueryData<UserSettings>(queryKeys.settings);
      if (previous) qc.setQueryData<UserSettings>(queryKeys.settings, { ...previous, ...patch });
      return { previous };
    },
    onError: (_err, _patch, ctx) => {
      if (ctx?.previous) qc.setQueryData(queryKeys.settings, ctx.previous);
    },
    onSuccess: (data) => qc.setQueryData(queryKeys.settings, data),
  });
}

export function useUpdateProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: f.updateProfile,
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: queryKeys.me });
      const previous = qc.getQueryData<User>(queryKeys.me);
      if (previous) {
        const next: User = { ...previous, name: patch.name };
        if (patch.mobile !== undefined) next.mobile = patch.mobile;
        if (patch.avatar !== undefined) next.avatar = patch.avatar;
        qc.setQueryData<User>(queryKeys.me, next);
      }
      return { previous };
    },
    onError: (_e, _p, ctx) => {
      if (ctx?.previous) qc.setQueryData(queryKeys.me, ctx.previous);
    },
    onSuccess: (data) => qc.setQueryData(queryKeys.me, data),
  });
}

export function useCreateBroker() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: f.createBroker,
    onSuccess: (created) =>
      qc.setQueryData<Broker[]>(queryKeys.brokers, (list) => [...(list ?? []), created]),
  });
}

export function useUpdateBroker() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: Partial<Omit<Broker, "id" | "scope">> }) =>
      f.updateBroker(id, body),
    onMutate: async ({ id, body }) => {
      await qc.cancelQueries({ queryKey: queryKeys.brokers });
      const previous = qc.getQueryData<Broker[]>(queryKeys.brokers);
      qc.setQueryData<Broker[]>(queryKeys.brokers, (list) =>
        (list ?? []).map((b) => (b.id === id ? { ...b, ...body } : b)),
      );
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(queryKeys.brokers, ctx.previous);
    },
    onSuccess: (updated) =>
      qc.setQueryData<Broker[]>(queryKeys.brokers, (list) =>
        (list ?? []).map((b) => (b.id === updated.id ? updated : b)),
      ),
  });
}

export function useDeleteBroker() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: f.deleteBroker,
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: queryKeys.brokers });
      const previous = qc.getQueryData<Broker[]>(queryKeys.brokers);
      qc.setQueryData<Broker[]>(queryKeys.brokers, (list) => (list ?? []).filter((b) => b.id !== id));
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(queryKeys.brokers, ctx.previous);
    },
  });
}

export function useConnectExchange() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ secondFactor, ...body }: ConnectBody & { secondFactor?: string | undefined }) => f.connect(body, secondFactor),
    onSuccess: (created) =>
      qc.setQueryData<CredentialResponse>(queryKeys.credential, (prev) => ({
        ...prev, // HC-SH-138: the trading environment rides along, so the TESTNET tag shows the moment the key connects
        items: [...(prev?.items ?? []).filter((c) => c.id !== created.id), created], // a replaced key keeps its id; a new label is one more account (ADR-068)
      })),
  });
}

/** What a server answers that has no read-only keys to speak of: none connected, and none may be. */
const NO_READ_ONLY: ReadOnlyAccountList = { items: [], linkable: [], orderable: [] };

/**
 * ADR-179 (HC-SH-155): the keys connected to read an account, and the venues on which this user may connect one.
 * A server from before the route (404) is read as "none, and none may be connected". Any other failure is an error
 * and stays one: a list that could not be read is never shown as "no key connected".
 */
export function useReadOnlyAccounts(enabled = true) {
  return useQuery({
    queryKey: queryKeys.readOnlyAccounts,
    queryFn: () =>
      f.readOnlyAccounts().catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return NO_READ_ONLY;
        throw e;
      }),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

/**
 * ADR-179 (HC-TR-362): what a read-only key's account holds. Read when asked for and on Refresh, never on a timer,
 * never when the window is looked at again and never again by itself after a failure: every read reaches a real
 * account, and the server asks the exchange at most once in ten seconds a key whatever the screen does.
 */
export function useAccountSnapshot(id: string | null) {
  return useQuery({ queryKey: queryKeys.accountSnapshot(id ?? ""), queryFn: () => f.accountSnapshot(id ?? ""), enabled: id !== null, staleTime: 10_000, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
}

/**
 * ADR-180 (HC-TR-364): the recent orders and fills of a read-only key's account. Asked for only when the trader asks
 * to see them (`enabled`), and then held to the same rules as the account itself: no timer, no retry by itself.
 */
export function useAccountActivity(id: string | null, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.accountActivity(id ?? ""), queryFn: () => f.accountActivity(id ?? ""), enabled: enabled && id !== null, staleTime: 10_000, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
}

/** ADR-180: the exchange's own answers for one key, every id replaced on the server. Fetched when the trader asks for the file, and kept nowhere. */
export function fetchAccountExport(id: string): Promise<AccountExport> {
  return f.accountExport(id);
}

/**
 * Connect a key that only reads an account (ADR-179). A mutation of its own and not `useConnectExchange`: that one puts
 * the new key into the trading keys the whole workspace reads as "an exchange is connected", which this key must
 * never be. The venue is the exchange profile's; the server decides whether the key is accepted.
 */
export function useConnectReadOnly() {
  const qc = useQueryClient();
  return useMutation({
    // the request names no venue: the exchange profile's is the server's to read
    mutationFn: (v: ConnectBody & { venue: Venue; secondFactor?: string | undefined }) => f.connect({ brokerId: v.brokerId, label: v.label, apiKey: v.apiKey, apiSecret: v.apiSecret }, v.secondFactor),
    onSuccess: (created, { venue }) => {
      const row: ReadOnlyAccount = { ...created, venue };
      qc.setQueryData<ReadOnlyAccountList>(queryKeys.readOnlyAccounts, (prev) => ({ linkable: prev?.linkable ?? [], orderable: prev?.orderable ?? [], items: [...(prev?.items ?? []).filter((k) => k.id !== row.id), row] }));
      qc.removeQueries({ queryKey: queryKeys.previewOrders }); // ADR-182: a key connected again has no agreement, and what was read for the old one is not shown for it
      qc.removeQueries({ queryKey: queryKeys.accountSnapshot(row.id) }); // a replaced key keeps its id: what the old key read is not shown for the new one
      qc.removeQueries({ queryKey: queryKeys.accountActivity(row.id) });
    },
  });
}

export function useDisconnectReadOnly() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: DisconnectInput) => f.disconnect(disconnectId(v), typeof v === "string" ? undefined : v.secondFactor),
    onSuccess: (_void, v) => {
      const id = disconnectId(v);
      qc.setQueryData<ReadOnlyAccountList>(queryKeys.readOnlyAccounts, (prev) => ({ linkable: prev?.linkable ?? [], orderable: prev?.orderable ?? [], items: (prev?.items ?? []).filter((k) => k.id !== id) }));
      qc.removeQueries({ queryKey: queryKeys.previewOrders });
      qc.removeQueries({ queryKey: queryKeys.accountSnapshot(id) });
      qc.removeQueries({ queryKey: queryKeys.accountActivity(id) });
      void qc.invalidateQueries({ queryKey: ["strategies"] }); // a paper trade that named the key comes back without it
    },
  });
}

/** The key row to remove, plainly by id or with the authenticator code (ADR-086). */
export type DisconnectInput = string | { id: string; secondFactor?: string | undefined };
export const disconnectId = (v: DisconnectInput): string => (typeof v === "string" ? v : v.id);

export function useDisconnectExchange() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: DisconnectInput) => f.disconnect(disconnectId(v), typeof v === "string" ? undefined : v.secondFactor),
    onSuccess: (_void, v) => {
      const id = disconnectId(v);
      qc.setQueryData<CredentialResponse>(queryKeys.credential, (prev) => ({
        ...prev,
        items: (prev?.items ?? []).filter((c) => c.id !== id), // one key row (account) goes, the broker's others stay (ADR-068)
      }));
      void qc.invalidateQueries({ queryKey: ["strategies"] }); // the strategies that named the key come back without it
    },
  });
}

/** Drop every cached server value (logout). */
export function clearServerCache(qc: QueryClient) {
  qc.clear();
}

/** The settings fields of an update, without the code that rides beside them. */
function settingsPatchOf(input: SettingsUpdate): Partial<UserSettings> {
  const copy: SettingsUpdate = { ...input };
  delete copy.secondFactor;
  return copy;
}

/** Per-call headers for the second-factor code (none when absent). */
function optionalHeaders(secondFactor: string | undefined): { headers?: Record<string, string> } {
  const headers = secondFactorHeaders(secondFactor);
  return headers ? { headers } : {};
}
