import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

const STORAGE_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.subsessionCompletionNotifications;
const PREFERENCE_CHANGED = "lingerx-subsession-notifications-changed";

export interface AccountNotificationPreferences {
  readonly subsession_completion_notifications: boolean;
}

export const DEFAULT_ACCOUNT_NOTIFICATION_PREFERENCES: AccountNotificationPreferences =
  {
    subsession_completion_notifications: false,
  };

const detachedQueryClient = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false } },
});

export function accountNotificationPreferencesQueryKey(accountId?: string) {
  return [
    "teamhub",
    "account",
    accountId ?? "anonymous",
    "notification-preferences",
  ] as const;
}

function storageKey(accountId?: string): string {
  return `${STORAGE_PREFIX}${accountId || "default"}`;
}

export function readCachedSubsessionCompletionNotifications(
  accountId?: string,
): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(storageKey(accountId));
    if (raw === null) return false;
    return raw === "true";
  } catch {
    return false;
  }
}

export function writeCachedSubsessionCompletionNotifications(
  accountId: string | undefined,
  enabled: boolean,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      storageKey(accountId),
      enabled ? "true" : "false",
    );
  } catch {
    // Blocked storage falls back to in-memory React Query / component state.
  }
  notifyPreferenceChange(PREFERENCE_CHANGED);
}

function subscribeNotificationPreference(listener: () => void): () => void {
  return subscribePreferenceChange(PREFERENCE_CHANGED, listener);
}

/**
 * Reads and updates the Account's sub-session completion notification setting,
 * persisted on TeamHub (`GET/PUT /v0/account/notification-preferences`) with a
 * local cross-tab mirror, sequence-guarded optimistic updates/rollback against
 * out-of-order responses, and safe 404 fallback for older TeamHub servers.
 */
export function useAccountNotificationPreferences(accountId?: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const canQuery = Boolean(
    runtime &&
    queryClient &&
    typeof runtime.client.api?.GET === "function" &&
    typeof runtime.client.api?.PUT === "function",
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);

  const mountedRef = useRef(true);
  const activeAccountRef = useRef(accountId);
  activeAccountRef.current = accountId;
  const requestSeqRef = useRef(0);
  const inFlightCountRef = useRef(0);
  const confirmedByAccountRef = useRef<
    Map<string, { readonly seq: number; readonly value: boolean }>
  >(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSaveError(false);
    setSaving(false);
  }, [accountId]);

  const cachedValue = useSyncExternalStore(
    subscribeNotificationPreference,
    () => readCachedSubsessionCompletionNotifications(accountId),
    () => false,
  );

  const query = useQuery<AccountNotificationPreferences>(
    {
      enabled: canQuery,
      queryFn: async ({ signal }) => {
        if (!runtime) return DEFAULT_ACCOUNT_NOTIFICATION_PREFERENCES;
        try {
          const data = await teamHubData(
            runtime.client.api.GET("/v0/account/notification-preferences", {
              signal,
            }),
          );
          const value = Boolean(data?.subsession_completion_notifications);
          const accountBucket = accountId ?? "default";
          const currentConfirmed =
            confirmedByAccountRef.current.get(accountBucket);
          if (
            !currentConfirmed ||
            (inFlightCountRef.current === 0 &&
              currentConfirmed.seq <= requestSeqRef.current)
          ) {
            confirmedByAccountRef.current.set(accountBucket, {
              seq: requestSeqRef.current,
              value,
            });
          }
          return {
            subsession_completion_notifications: value,
          };
        } catch (error) {
          if (error instanceof TeamHubError && error.status === 404) {
            return {
              subsession_completion_notifications:
                readCachedSubsessionCompletionNotifications(accountId),
            };
          }
          throw error;
        }
      },
      queryKey: accountNotificationPreferencesQueryKey(accountId),
      retry: false,
      staleTime: 30_000,
    },
    queryClient ?? detachedQueryClient,
  );

  const serverValue = query.data?.subsession_completion_notifications;

  useEffect(() => {
    if (serverValue === undefined || inFlightCountRef.current > 0) return;
    confirmedByAccountRef.current.set(accountId ?? "default", {
      seq: requestSeqRef.current,
      value: serverValue,
    });
    if (
      readCachedSubsessionCompletionNotifications(accountId) !== serverValue
    ) {
      writeCachedSubsessionCompletionNotifications(accountId, serverValue);
    }
  }, [accountId, serverValue]);

  const subsessionCompletionNotifications = serverValue ?? cachedValue;

  const setSubsessionCompletionNotifications = useCallback(
    async (next: boolean) => {
      const targetAccountId = accountId;
      const accountBucket = targetAccountId ?? "default";
      const queryKey = accountNotificationPreferencesQueryKey(targetAccountId);
      const existingConfirmed =
        confirmedByAccountRef.current.get(accountBucket);
      const baseline =
        existingConfirmed?.value ??
        serverValue ??
        readCachedSubsessionCompletionNotifications(targetAccountId);
      if (!existingConfirmed) {
        confirmedByAccountRef.current.set(accountBucket, {
          seq: requestSeqRef.current,
          value: baseline,
        });
      }

      const seq = ++requestSeqRef.current;
      inFlightCountRef.current += 1;
      setSaveError(false);
      setSaving(true);

      // Apply optimistic flip immediately so UI responds on the same frame.
      writeCachedSubsessionCompletionNotifications(targetAccountId, next);
      if (canQuery && queryClient) {
        queryClient.setQueryData<AccountNotificationPreferences>(queryKey, {
          subsession_completion_notifications: next,
        });
        await queryClient.cancelQueries({ queryKey });
      }
      if (seq !== requestSeqRef.current) {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
        if (
          mountedRef.current &&
          activeAccountRef.current === targetAccountId
        ) {
          setSaving(inFlightCountRef.current > 0);
        }
        return;
      }

      try {
        if (canQuery && runtime) {
          try {
            const saved = await teamHubData(
              runtime.client.api.PUT("/v0/account/notification-preferences", {
                body: { subsession_completion_notifications: next },
              }),
            );
            const effective = Boolean(
              saved?.subsession_completion_notifications,
            );
            const latestConfirmed =
              confirmedByAccountRef.current.get(accountBucket);
            if (!latestConfirmed || seq >= latestConfirmed.seq) {
              confirmedByAccountRef.current.set(accountBucket, {
                seq,
                value: effective,
              });
            }
            if (seq === requestSeqRef.current) {
              writeCachedSubsessionCompletionNotifications(
                targetAccountId,
                effective,
              );
              queryClient?.setQueryData<AccountNotificationPreferences>(
                queryKey,
                { subsession_completion_notifications: effective },
              );
            }
          } catch (error) {
            if (!(error instanceof TeamHubError && error.status === 404)) {
              throw error;
            }
            const latestConfirmed =
              confirmedByAccountRef.current.get(accountBucket);
            if (!latestConfirmed || seq >= latestConfirmed.seq) {
              confirmedByAccountRef.current.set(accountBucket, {
                seq,
                value: next,
              });
            }
          }
        } else {
          confirmedByAccountRef.current.set(accountBucket, {
            seq,
            value: next,
          });
        }
      } catch {
        if (seq === requestSeqRef.current) {
          const rollback =
            confirmedByAccountRef.current.get(accountBucket)?.value ?? baseline;
          writeCachedSubsessionCompletionNotifications(
            targetAccountId,
            rollback,
          );
          if (canQuery && queryClient) {
            queryClient.setQueryData<AccountNotificationPreferences>(queryKey, {
              subsession_completion_notifications: rollback,
            });
          }
          if (
            mountedRef.current &&
            activeAccountRef.current === targetAccountId
          ) {
            setSaveError(true);
          }
        }
      } finally {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
        if (
          mountedRef.current &&
          activeAccountRef.current === targetAccountId
        ) {
          setSaving(inFlightCountRef.current > 0);
        }
      }
    },
    [accountId, canQuery, queryClient, runtime, serverValue],
  );

  return {
    isLoading: canQuery && query.isPending,
    saveError,
    saving,
    setSubsessionCompletionNotifications,
    subsessionCompletionNotifications,
  };
}
