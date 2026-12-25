import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { NavigateFunction } from "react-router";

import { useAirgap } from "@/features/airgap/airgap-context";
import {
  externalAppsQueryOptions,
  tenantExternalConnectionsQueryOptions,
} from "@/features/apps/connected-apps-queries";
import {
  readRoomComposerDraft,
  type RoomDraftScope,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalAppList,
  TeamHubExternalConnectionList,
  TeamHubActorRef,
} from "@/features/teamhub/teamhub-types";
import type { TeamHubMessageSkillReference } from "@/features/teamhub/teamhub-message-content";
import type {
  RoomComposerDocumentContext,
  RoomComposerDocumentReference,
} from "@/features/rooms/room-drafts";
import { useT } from "@/i18n/use-translation";

import {
  connectExternalAppPath,
  filterUnconnectedApps,
  matchesKnownAppKeyword,
  matchUnconnectedApps,
  summaryMessageForApp,
  type UnconnectedAppDiscoveryItem,
} from "./match-unconnected-apps";

const FALLBACK_QUERY_CLIENT = new QueryClient();

const EMPTY_EXTERNAL_APP_LIST: TeamHubExternalAppList = {
  apps: [],
  provider_configured: false,
  provider_key: { can_save: false, source: "none" },
};

const EMPTY_EXTERNAL_CONNECTION_LIST: TeamHubExternalConnectionList = {
  connections: [],
};

const EMPTY_UNCONNECTED_APPS: readonly UnconnectedAppDiscoveryItem[] = [];

function subscribeBrowserOnline(onStoreChange: () => void) {
  if (typeof window === "undefined") {
    return () => {};
  }
  window.addEventListener("online", onStoreChange);
  window.addEventListener("offline", onStoreChange);
  return () => {
    window.removeEventListener("online", onStoreChange);
    window.removeEventListener("offline", onStoreChange);
  };
}

function getBrowserOfflineSnapshot(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export interface AtAppDiscoveryMenuState {
  readonly activeIndex: number;
  readonly hasContent: boolean;
  readonly isError: boolean;
  readonly isLoading: boolean;
  readonly isOffline: boolean;
  readonly listId: string;
  readonly offset: number;
  readonly onSelectionChange: (index: number) => void;
  readonly query: string;
  readonly registerNavigate: (navigate: NavigateFunction | null) => void;
  readonly selectApp: (app: UnconnectedAppDiscoveryItem) => void;
  readonly showOfflineNoticeInAll: boolean;
  readonly tab: "all" | "people" | "docs" | "apps";
  readonly visibleApps: readonly UnconnectedAppDiscoveryItem[];
}

export interface AtAppDiscoveryDraft {
  readonly bodyRef: { readonly current: string };
  readonly documentContexts: RoomComposerDocumentContext[];
  readonly resolveReferences: (nextBody: string) => {
    readonly documentReferences: RoomComposerDocumentReference[];
    readonly selectedMentions: TeamHubActorRef[];
    readonly selectedMentionTokens: Record<string, string>;
    readonly skillReferences: TeamHubMessageSkillReference[];
  };
  readonly updateBody: (nextBody: string) => void;
}

export interface UseAtAppDiscoveryInput {
  readonly closePicker: () => void;
  readonly draft: AtAppDiscoveryDraft;
  readonly historyScope?: RoomDraftScope;
  readonly open: boolean;
  readonly query: string;
  readonly tab: "all" | "people" | "docs" | "apps";
}

export function useAtAppDiscovery({
  closePicker,
  draft,
  historyScope,
  open,
  query,
  tab,
}: UseAtAppDiscoveryInput) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const contextQueryClient = useContext(QueryClientContext);
  const airgap = useAirgap();
  const browserOffline = useSyncExternalStore(
    subscribeBrowserOnline,
    getBrowserOfflineSnapshot,
    () => false,
  );
  const navigateRef = useRef<NavigateFunction | null>(null);

  const client = runtime?.client;
  const tenantId = historyScope?.tenantId;
  const enabled = Boolean(client && contextQueryClient && tenantId);
  const isOffline = browserOffline || airgap.enabled;
  const shouldFetch = Boolean(open && enabled && !isOffline);

  const externalAppsOptions = useMemo(
    () => (client ? externalAppsQueryOptions(client) : null),
    [client],
  );
  const connectionsOptions = useMemo(
    () =>
      client && tenantId
        ? tenantExternalConnectionsQueryOptions(client, tenantId)
        : null,
    [client, tenantId],
  );

  const effectiveQueryClient = contextQueryClient ?? FALLBACK_QUERY_CLIENT;

  const appsQuery = useQuery(
    {
      enabled: shouldFetch,
      queryFn: async (): Promise<TeamHubExternalAppList> => {
        if (!client) return EMPTY_EXTERNAL_APP_LIST;
        const result = await client.listExternalApps();
        return result ?? EMPTY_EXTERNAL_APP_LIST;
      },
      queryKey: externalAppsOptions?.queryKey ?? ["teamhub", "external-apps"],
      retry: false,
      staleTime: externalAppsOptions?.staleTime ?? 5 * 60_000,
    },
    effectiveQueryClient,
  );

  const connectionsQuery = useQuery(
    {
      enabled: shouldFetch,
      queryFn: async ({ signal }): Promise<TeamHubExternalConnectionList> => {
        if (!client) return EMPTY_EXTERNAL_CONNECTION_LIST;
        const result = await client.listExternalConnections({ signal });
        return result ?? EMPTY_EXTERNAL_CONNECTION_LIST;
      },
      queryKey: connectionsOptions?.queryKey ?? [
        "teamhub",
        tenantId ?? "",
        "external-connections",
      ],
      retry: false,
      staleTime: connectionsOptions?.staleTime ?? 2_000,
    },
    effectiveQueryClient,
  );

  const unconnectedApps = useMemo<
    readonly UnconnectedAppDiscoveryItem[]
  >(() => {
    if (!shouldFetch) return EMPTY_UNCONNECTED_APPS;
    // Wait until this tenant's connection list has resolved so switching
    // tenants never flashes already-connected apps as unconnected.
    if (!appsQuery.data || !connectionsQuery.data) {
      return EMPTY_UNCONNECTED_APPS;
    }
    const rawApps = Array.isArray(appsQuery.data.apps)
      ? appsQuery.data.apps
      : [];
    const rawConnections = Array.isArray(connectionsQuery.data.connections)
      ? connectionsQuery.data.connections
      : [];
    return filterUnconnectedApps(rawApps, rawConnections, {
      providerConfigured: appsQuery.data.provider_configured === true,
    });
  }, [appsQuery.data, connectionsQuery.data, shouldFetch]);

  const getLocalizedSummary = useCallback(
    (app: UnconnectedAppDiscoveryItem) => {
      const msg = summaryMessageForApp(app.key);
      return msg ? t(msg) : app.description;
    },
    [t],
  );

  const visibleApps = useMemo<readonly UnconnectedAppDiscoveryItem[]>(() => {
    if (!open || !enabled || isOffline) return EMPTY_UNCONNECTED_APPS;
    if (tab !== "all" && tab !== "apps") return EMPTY_UNCONNECTED_APPS;
    if (unconnectedApps.length === 0) return EMPTY_UNCONNECTED_APPS;
    return matchUnconnectedApps(unconnectedApps, query, getLocalizedSummary);
  }, [
    enabled,
    getLocalizedSummary,
    isOffline,
    open,
    query,
    tab,
    unconnectedApps,
  ]);

  const isLoading = Boolean(
    shouldFetch && (appsQuery.isPending || connectionsQuery.isPending),
  );
  const isError = Boolean(
    shouldFetch && (appsQuery.isError || connectionsQuery.isError),
  );
  const showOfflineNoticeInAll = Boolean(
    enabled && isOffline && tab === "all" && matchesKnownAppKeyword(query),
  );

  const hasContent =
    enabled &&
    (tab === "apps" ||
      (tab === "all" && (visibleApps.length > 0 || showOfflineNoticeInAll)));

  const selectableCount = isOffline ? 0 : visibleApps.length;

  const registerNavigate = useCallback((navigate: NavigateFunction | null) => {
    navigateRef.current = navigate;
  }, []);

  const selectApp = useCallback(
    (app: UnconnectedAppDiscoveryItem) => {
      if (!enabled || isOffline || !tenantId) return;

      // Losslessly preserve the current unsent draft (including half-typed text
      // and structured references) before navigating to Connectors.
      const currentBody = draft.bodyRef.current;
      draft.updateBody(currentBody);
      if (historyScope) {
        const stored = readRoomComposerDraft(historyScope);
        if (stored.body !== currentBody) {
          const resolved = draft.resolveReferences(currentBody);
          writeRoomComposerDraft(historyScope, {
            ...stored,
            body: currentBody,
            documentContexts: draft.documentContexts,
            documentReferences: resolved.documentReferences,
            mentions: resolved.selectedMentions,
            ...(Object.keys(resolved.selectedMentionTokens).length > 0
              ? { mentionTokens: resolved.selectedMentionTokens }
              : { mentionTokens: undefined }),
            skillReferences: resolved.skillReferences,
          });
        }
      }

      closePicker();
      const targetPath = connectExternalAppPath(tenantId, app.key);
      if (navigateRef.current) {
        void navigateRef.current(targetPath);
      }
    },
    [closePicker, draft, enabled, historyScope, isOffline, tenantId],
  );

  return {
    enabled,
    hasContent,
    isError,
    isLoading,
    isOffline,
    registerNavigate,
    selectApp,
    selectableCount,
    showOfflineNoticeInAll,
    visibleApps,
  };
}
