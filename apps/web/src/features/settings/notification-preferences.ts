import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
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
 * local cross-tab mirror and safe 404 fallback for older TeamHub servers.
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
          return {
            subsession_completion_notifications: Boolean(
              data?.subsession_completion_notifications,
            ),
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
    if (serverValue === undefined) return;
    if (
      readCachedSubsessionCompletionNotifications(accountId) !== serverValue
    ) {
      writeCachedSubsessionCompletionNotifications(accountId, serverValue);
    }
  }, [accountId, serverValue]);

  const subsessionCompletionNotifications = serverValue ?? cachedValue;

  const setSubsessionCompletionNotifications = useCallback(
    async (next: boolean) => {
      const previous =
        serverValue ?? readCachedSubsessionCompletionNotifications(accountId);
      setSaveError(false);
      setSaving(true);
      writeCachedSubsessionCompletionNotifications(accountId, next);
      if (canQuery && queryClient) {
        queryClient.setQueryData<AccountNotificationPreferences>(
          accountNotificationPreferencesQueryKey(accountId),
          { subsession_completion_notifications: next },
        );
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
            writeCachedSubsessionCompletionNotifications(accountId, effective);
            queryClient?.setQueryData<AccountNotificationPreferences>(
              accountNotificationPreferencesQueryKey(accountId),
              { subsession_completion_notifications: effective },
            );
          } catch (error) {
            if (!(error instanceof TeamHubError && error.status === 404)) {
              throw error;
            }
          }
        }
      } catch {
        writeCachedSubsessionCompletionNotifications(accountId, previous);
        if (canQuery && queryClient) {
          queryClient.setQueryData<AccountNotificationPreferences>(
            accountNotificationPreferencesQueryKey(accountId),
            { subsession_completion_notifications: previous },
          );
        }
        setSaveError(true);
      } finally {
        setSaving(false);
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
