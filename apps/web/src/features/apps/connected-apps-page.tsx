import "@/app/library-surface.css";
import {
  Cancel01Icon,
  LayoutTwoColumnIcon,
  Search01Icon,
  WebhookIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { DesktopBarTitle } from "@/app/desktop-frame";
import {
  lazy,
  type MouseEvent,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";
import { ApiKeysSettings } from "@/features/settings/api-keys-settings";
import { useWorkspaceMode } from "@/features/onboarding-lx/context";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalAppKey,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import {
  connectedWebSearchBackends,
  shownWebSearchBackends,
  webSearchBackendsQueryOptions,
} from "@/features/web-search/web-search-backends";
import { webSearchBackendDescription } from "@/features/web-search/web-search-backend-text";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";

import { AppLogo } from "./app-logo";
import {
  ANOTHER_ME_ONLY_APPS,
  appDescription,
  appSummary,
  groupCatalogApps,
  WEB_SEARCH_FILTER,
  WEBHOOKS_FILTER,
} from "./app-groups";
import {
  AppManageDialog,
  DisconnectConnectionDialog,
} from "./app-manage-dialog";
import {
  activeExternalConnections,
  externalConnectionNeedsAttention,
  openPendingExternalConnection,
  externalConnectionUnconfirmed,
} from "./connection-state";
import {
  externalAppsQueryOptions,
  externalConnectionsQueryOptions,
} from "./connected-apps-queries";
import { ConnectAppStatus, useConnectAppFlow } from "./connect-app-flow";
import {
  pluginConnectorRows,
  type PluginConnectorRow,
} from "./plugin-connectors";
import { connectorMessages as m } from "./connectors.messages";
import {
  googleDirectOAuthQueryOptions,
  GoogleDirectOAuthSection,
  isDirectGoogleOAuthConnected,
  matchesGoogleDirectQuery,
} from "./google-direct-oauth-section";
import { WebSearchSection } from "./web-search-connectors";

const APP_GRID_CLASS = "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3";

// Lazy-loaded so opening Connected Apps does not pull the webhooks management
// chunk into the initial bundle until the user opens the Webhooks tab.
const LazyWebhooksManagementSection = lazy(() =>
  import("@/features/webhooks/webhooks-management-section").then((module) => ({
    default: module.WebhooksManagementSection,
  })),
);

// Lazy-loaded so Local Search and deployment-wide Public Webpage Reading
// settings mount only when the Web search tab is active.
const LazyWebSearchPreferencesSections = lazy(() =>
  import("@/features/web-search/web-search-preferences-sections").then(
    (module) => ({ default: module.WebSearchPreferencesSections }),
  ),
);

function matchesWebhooksShortcutQuery(
  normalizedQuery: string,
  t: Translate,
): boolean {
  if (!normalizedQuery) return false;
  return (
    "webhooks".includes(normalizedQuery) ||
    "inbound webhook".includes(normalizedQuery) ||
    normalizedQuery.includes("webhook") ||
    t(m.webhooksShortcutTitle).toLowerCase().includes(normalizedQuery) ||
    t(m.webhooksShortcutSummary).toLowerCase().includes(normalizedQuery) ||
    t(m.filterWebhooks).toLowerCase().includes(normalizedQuery)
  );
}

function matchesConnectorProviderQuery(
  normalizedQuery: string,
  t: Translate,
): boolean {
  if (!normalizedQuery) return true;
  const haystacks = [
    "composio",
    "api key",
    "api keys",
    "provider",
    t(m.connectorProviderHeading),
  ];
  return haystacks.some(
    (text) =>
      text.toLowerCase().includes(normalizedQuery) ||
      normalizedQuery.includes(text.toLowerCase()),
  );
}

function stopCardClick(event: MouseEvent) {
  event.stopPropagation();
}

function matchesConnectorQuery(
  app: TeamHubExternalApp,
  normalizedQuery: string,
  t: Translate,
): boolean {
  if (!normalizedQuery) return true;
  return (
    (app.display_name ?? "").toLowerCase().includes(normalizedQuery) ||
    (appSummary(app, t) ?? "").toLowerCase().includes(normalizedQuery) ||
    (appDescription(app, t) ?? "").toLowerCase().includes(normalizedQuery) ||
    (app.description ?? "").toLowerCase().includes(normalizedQuery)
  );
}

export function ConnectedAppsPage({
  embedded = false,
}: { embedded?: boolean } = {}) {
  const { client } = useTeamHubRuntime();
  const { tenantId } = useParams();
  const t = useT();
  const mode = useWorkspaceMode();
  const isEverydayMode =
    resolveLayoutPolicyFromContext(mode).layoutKind === "everyday";
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedApp = searchParams.get("app");
  const pendingAppOpenRef = useRef<TeamHubExternalAppKey | null>(null);
  const [appDialogReady, setAppDialogReady] = useState(false);
  const requestedTab = searchParams.get("tab") ?? searchParams.get("category");
  const connectedParam = searchParams.get("connected");
  const connectedOnly = connectedParam === "1" || connectedParam === "true";
  const [searchQuery, setSearchQuery] = useState("");
  const apps = useQuery(externalAppsQueryOptions(client));
  const connections = useQuery(externalConnectionsQueryOptions(client));
  const webSearch = useQuery(webSearchBackendsQueryOptions(client, tenantId));
  const tenantsQuery = useQuery({
    enabled: !tenantId,
    queryFn: () => teamHubData(client.api.GET("/v0/tenants")),
    queryKey: ["teamhub", "tenants", "direct-google-fallback"],
    retry: false,
    staleTime: 60_000,
  });
  const identity = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: !tenantId,
  });
  const tenantItems = Array.isArray(tenantsQuery.data?.items)
    ? tenantsQuery.data.items
    : [];
  const directGoogleTenantId = tenantId ?? tenantItems[0]?.id ?? "";
  const activeTenantId =
    tenantId ??
    identity.data?.actors[0]?.tenant_id ??
    (directGoogleTenantId || undefined);
  const localComputers = useQuery({
    ...localComputersQueryOptions(client, activeTenantId ?? ""),
    enabled: Boolean(activeTenantId),
  });
  const directGoogleQuery = useQuery(
    googleDirectOAuthQueryOptions(client, directGoogleTenantId),
  );
  // TeamHub lists only Connections that are not revoked.
  const visibleConnections = Array.isArray(connections.data?.connections)
    ? connections.data.connections.filter(Boolean)
    : [];
  const allApps = Array.isArray(apps.data?.apps)
    ? apps.data.apps.filter(Boolean)
    : [];
  const groups = groupCatalogApps(allApps);
  const catalogApps = groups.flatMap((entry) => entry.apps);
  // Apps outside the groups are not offered, but an account already connected
  // or needing reconnection stays reachable here so it can be repaired or
  // disconnected, unless it is shared only with AnotherMe.
  const connectedApps = [
    ...catalogApps,
    ...allApps.filter((app) => !catalogApps.includes(app)),
  ].filter((app) => {
    if (ANOTHER_ME_ONLY_APPS.has(app.key)) return false;
    const appConnections = visibleConnections.filter(
      (connection) => connection.provider === app.key,
    );
    return (
      activeExternalConnections(appConnections).length > 0 ||
      appConnections.some(externalConnectionNeedsAttention)
    );
  });
  // One filter row: "all" shows every section, a group id shows that group's
  // apps, Web search shows the search backends, and Webhooks opens inbound
  // webhooks (Engineering Mode only).
  const filters = [
    { id: "all", label: t(m.filterAll) },
    ...groups.map(({ group }) => ({ id: group.id, label: t(group.title) })),
    { id: WEB_SEARCH_FILTER.id, label: t(WEB_SEARCH_FILTER.label) },
    ...(!isEverydayMode
      ? [{ id: WEBHOOKS_FILTER.id, label: t(WEBHOOKS_FILTER.label) }]
      : []),
  ];
  const activeGroupEntry = requestedTab
    ? groups.find((entry) => entry.group.id === requestedTab)
    : undefined;
  const effectiveFilter =
    requestedTab === WEB_SEARCH_FILTER.id
      ? WEB_SEARCH_FILTER.id
      : !isEverydayMode && requestedTab === WEBHOOKS_FILTER.id
        ? WEBHOOKS_FILTER.id
        : activeGroupEntry
          ? activeGroupEntry.group.id
          : "all";
  const searchFilter = effectiveFilter === WEB_SEARCH_FILTER.id;
  const webhooksFilter = effectiveFilter === WEBHOOKS_FILTER.id;
  const trimmedQuery = searchQuery.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const hasSearch = normalizedQuery.length > 0;
  const hasAnyFilter = hasSearch || connectedOnly || effectiveFilter !== "all";
  const selectedGroupApps = activeGroupEntry?.apps;
  // Connected only and search narrow whichever view is open; with All and no search,
  // sections keep their category headings.
  const connectedAppSet = new Set(connectedApps);
  const baseFlatApps = connectedOnly
    ? (selectedGroupApps ?? connectedApps).filter((app) =>
        connectedAppSet.has(app),
      )
    : hasSearch
      ? (selectedGroupApps ?? catalogApps)
      : selectedGroupApps;
  const filteredApps = baseFlatApps
    ? baseFlatApps.filter((app) =>
        matchesConnectorQuery(app, normalizedQuery, t),
      )
    : undefined;
  const allSearchBackends = Array.isArray(webSearch.data?.backends)
    ? webSearch.data.backends.filter(Boolean)
    : [];
  const baseSearchBackends = connectedOnly
    ? connectedWebSearchBackends(allSearchBackends)
    : shownWebSearchBackends(allSearchBackends);
  const searchBackends = hasSearch
    ? baseSearchBackends.filter(
        (backend) =>
          (backend.name ?? "").toLowerCase().includes(normalizedQuery) ||
          (webSearchBackendDescription(backend, t) ?? "")
            .toLowerCase()
            .includes(normalizedQuery) ||
          (backend.description ?? "").toLowerCase().includes(normalizedQuery),
      )
    : baseSearchBackends;
  const showSearch =
    !webhooksFilter &&
    (searchFilter ||
      (effectiveFilter === "all" &&
        (!hasSearch || searchBackends.length > 0) &&
        (!connectedOnly ||
          searchBackends.length > 0 ||
          webSearch.isPending ||
          Boolean(webSearch.error))));
  const visiblePluginConnectors = (localComputers.data?.items ?? [])
    .flatMap((computer) => pluginConnectorRows(computer, t))
    .filter((row) => !connectedOnly || row.connected)
    .filter(
      (row) =>
        !hasSearch ||
        row.name.toLowerCase().includes(normalizedQuery) ||
        row.plugin.name.toLowerCase().includes(normalizedQuery) ||
        row.computer.display_name.toLowerCase().includes(normalizedQuery),
    );
  const showPluginConnectors =
    !webhooksFilter &&
    !searchFilter &&
    effectiveFilter === "all" &&
    Boolean(activeTenantId) &&
    visiblePluginConnectors.length > 0;
  const directGoogleConnected = isDirectGoogleOAuthConnected(
    directGoogleQuery.data,
  );
  const directGoogleMatchesTab =
    effectiveFilter === "all" ||
    effectiveFilter === "mail-calendar" ||
    effectiveFilter === "productivity";
  const showDirectGoogle =
    !webhooksFilter &&
    !searchFilter &&
    (!connectedOnly || directGoogleConnected) &&
    directGoogleMatchesTab &&
    (!hasSearch || matchesGoogleDirectQuery(normalizedQuery, t));
  const showWebhooksShortcut =
    !isEverydayMode &&
    !webhooksFilter &&
    effectiveFilter === "all" &&
    hasSearch &&
    matchesWebhooksShortcutQuery(normalizedQuery, t);
  const composioKeySource = apps.data?.provider_key?.source;
  const composioConfigured =
    apps.data?.provider_configured === true ||
    (composioKeySource !== undefined && composioKeySource !== "none");
  const canSaveComposioKey = apps.data?.provider_key?.can_save === true;
  const showEverydayUnconfiguredNotice =
    isEverydayMode &&
    !webhooksFilter &&
    !searchFilter &&
    !connectedOnly &&
    Boolean(apps.data) &&
    !composioConfigured;
  const showConnectorProvider =
    !isEverydayMode &&
    effectiveFilter === "all" &&
    (!connectedOnly || composioConfigured) &&
    (!hasSearch || matchesConnectorProviderQuery(normalizedQuery, t));
  const emptySearchTab =
    searchFilter &&
    hasSearch &&
    !webSearch.isPending &&
    !webSearch.error &&
    searchBackends.length === 0;
  const showApps =
    !webhooksFilter &&
    !searchFilter &&
    (!filteredApps ||
      filteredApps.length > 0 ||
      (!showSearch &&
        !showPluginConnectors &&
        !showWebhooksShortcut &&
        !showDirectGoogle &&
        !showConnectorProvider));
  const emptyMessage = hasSearch
    ? effectiveFilter !== "all" || connectedOnly
      ? t(m.noConnectorsMatchInView, { query: trimmedQuery })
      : t(m.noConnectorsMatch, { query: trimmedQuery })
    : connectedOnly
      ? activeGroupEntry
        ? t(m.noConnectedAppsInGroup, {
            group: t(activeGroupEntry.group.title),
          })
        : t(m.noConnectedApps)
      : activeGroupEntry
        ? t(m.noConnectorsInGroup, { group: t(activeGroupEntry.group.title) })
        : t(m.noConnectorsAvailable);

  function setFilter(nextTab: string) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("category");
        if (nextTab === "all") next.delete("tab");
        else next.set("tab", nextTab);
        return next;
      },
      { replace: true },
    );
  }

  function setConnectedOnly(nextConnectedOnly: boolean) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextConnectedOnly) next.set("connected", "1");
        else next.delete("connected");
        return next;
      },
      { replace: true },
    );
  }

  function resetFilters() {
    setSearchQuery("");
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("tab");
        next.delete("category");
        next.delete("connected");
        return next;
      },
      { replace: true },
    );
  }

  function renderApp(app: TeamHubExternalApp) {
    return (
      <CatalogAppCard
        app={app}
        connections={visibleConnections.filter(
          (connection) => connection.provider === app.key,
        )}
        key={app.key}
        selected={requestedApp === app.key}
        onOpen={() => openApp(app.key)}
      />
    );
  }

  // Groups decide only what the grid offers; the dialog opens for any app
  // TeamHub lists, so links like Agent Info's `?app=googledrive` still work.
  const selectedApp = allApps.find((app) => app.key === requestedApp);
  const markAppDialogReady = useCallback(() => {
    pendingAppOpenRef.current = null;
    setAppDialogReady(true);
  }, []);

  const closeApp = useCallback(() => {
    pendingAppOpenRef.current = null;
    setAppDialogReady(false);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("app");
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  // The route update can be deferred while the page is busy. Keep Escape
  // cancellable during that gap so a click cannot open a dialog after the
  // Human has already backed out of it.
  useEffect(() => {
    const cancelPendingAppOpen = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (
        pendingAppOpenRef.current === null &&
        (!selectedApp || appDialogReady)
      ) {
        return;
      }
      event.preventDefault();
      closeApp();
    };
    document.addEventListener("keydown", cancelPendingAppOpen);
    return () => document.removeEventListener("keydown", cancelPendingAppOpen);
  }, [appDialogReady, closeApp, selectedApp]);

  function openApp(appKey: TeamHubExternalAppKey) {
    pendingAppOpenRef.current = appKey;
    setAppDialogReady(false);
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("app", appKey);
        return next;
      },
      { replace: true },
    );
  }

  const ContainerTag = embedded ? "div" : "main";
  return (
    <ContainerTag
      className={cn(
        embedded
          ? "min-w-0 flex-1"
          : "workspace-scrollbar min-h-0 flex-1 overflow-y-auto bg-background [scrollbar-gutter:stable]",
      )}
      data-apps-mode={isEverydayMode ? "everyday" : "engineering"}
    >
      <div className={embedded ? "min-w-0" : "workspace-file-browser"}>
        {embedded ? null : (
          <DesktopBarTitle>
            <h1 className="mb-5 text-2xl font-medium tracking-tight text-foreground">
              {t(m.title)}
            </h1>
          </DesktopBarTitle>
        )}
        {!searchFilter && (apps.isPending || connections.isPending) ? (
          <PageMessage busy>{t(m.loadingConnectors)}</PageMessage>
        ) : !searchFilter && (apps.error || connections.error) ? (
          <div className="py-10 text-center" role="alert">
            <p className="text-sm text-app-danger">
              {formatSafeUiError(
                apps.error ?? connections.error,
                t(m.connectorsUnavailable),
              )}
            </p>
            <Button
              className="mt-3"
              onClick={() =>
                void Promise.all([apps.refetch(), connections.refetch()])
              }
              size="compact"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <label className="flex h-9 min-w-0 flex-1 cursor-text items-center gap-2 rounded-lg border border-border bg-card px-3 text-muted-foreground transition-colors hover:border-border-hover focus-within:border-foreground focus-within:ring-2 focus-within:ring-ring/40 sm:max-w-sm">
                <Icon icon={Search01Icon} size={14} />
                <input
                  aria-label={t(m.searchConnectors)}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.nativeEvent.isComposing ||
                      event.keyCode === 229
                    ) {
                      return;
                    }
                    if (event.key === "Escape" && searchQuery) {
                      event.preventDefault();
                      setSearchQuery("");
                    }
                  }}
                  placeholder={t(m.searchConnectorsPlaceholder)}
                  role="searchbox"
                  type="text"
                  value={searchQuery}
                />
                {searchQuery ? (
                  <button
                    aria-label={t(m.clearSearch)}
                    className="flex size-7 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                    onClick={() => setSearchQuery("")}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={12} />
                  </button>
                ) : null}
              </label>
              <label
                className={cn(
                  "inline-flex min-h-10 shrink-0 cursor-pointer select-none items-center gap-2 text-xs font-medium transition-colors duration-150 motion-reduce:transition-none md:min-h-9",
                  connectedOnly
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{t(m.connectedOnly)}</span>
                <input
                  checked={connectedOnly}
                  className="agent-connector-switch"
                  onChange={(event) => setConnectedOnly(event.target.checked)}
                  role="switch"
                  type="checkbox"
                />
              </label>
            </div>
            <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
              <div
                aria-label={t(m.connectorCategories)}
                className="flex min-w-0 flex-wrap items-center gap-1.5"
                role="group"
              >
                {filters.map((item) => {
                  const active = item.id === effectiveFilter;
                  return (
                    <button
                      aria-pressed={active}
                      className={cn(
                        "inline-flex h-8 shrink-0 items-center rounded-md border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        active
                          ? "border-foreground bg-foreground text-background"
                          : "border-transparent bg-muted/55 text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                      key={item.id}
                      onClick={() => setFilter(item.id)}
                      type="button"
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {showEverydayUnconfiguredNotice ? (
              <div
                className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-app-surface-soft px-4 py-3 text-xs text-foreground"
                data-testid="everyday-apps-setup-banner"
                role="status"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5 text-app-muted">
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={LayoutTwoColumnIcon}
                    size={14}
                  />
                  <div className="min-w-0">
                    <p className="font-medium text-foreground">
                      {t(dm.everydayConnectorsSetupTitle)}
                    </p>
                    <p className="mt-0.5 text-muted-foreground">
                      {t(
                        canSaveComposioKey
                          ? dm.everydayConnectorsSetupDescriptionAdmin
                          : dm.everydayConnectorsSetupDescriptionReadOnly,
                      )}
                    </p>
                  </div>
                </div>
                {canSaveComposioKey && mode ? (
                  <Button
                    data-testid="everyday-apps-setup-switch-engineering"
                    onClick={() => mode.choose("expert")}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {t(lm.engineeringRouteCta)}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {!showApps ? null : filteredApps ? (
              filteredApps.length ? (
                <section
                  aria-label={t(m.applicationConnections)}
                  className={APP_GRID_CLASS}
                >
                  {filteredApps.map(renderApp)}
                </section>
              ) : !showPluginConnectors ? (
                <div className="flex flex-col items-center py-12 text-center">
                  <p className="text-sm text-muted-foreground" role="status">
                    {emptyMessage}
                  </p>
                  {hasAnyFilter ? (
                    <Button
                      className="mt-4"
                      onClick={resetFilters}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.showAllConnectors)}
                    </Button>
                  ) : null}
                </div>
              ) : null
            ) : groups.length ? (
              <div aria-label={t(m.applicationConnections)} role="region">
                {groups.map(({ group, apps: groupApps }) => (
                  <section
                    aria-labelledby={`connector-group-${group.id}`}
                    className="mb-7 last:mb-0"
                    key={group.id}
                  >
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <h2
                        className="text-xs font-medium text-muted-foreground"
                        id={`connector-group-${group.id}`}
                      >
                        {t(group.title)}
                      </h2>
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {groupApps.length}
                      </span>
                    </div>
                    <div className={APP_GRID_CLASS}>
                      {groupApps.map(renderApp)}
                    </div>
                  </section>
                ))}
              </div>
            ) : (
              <PageMessage>{emptyMessage}</PageMessage>
            )}
            {showPluginConnectors && activeTenantId ? (
              <section
                aria-labelledby="connector-group-plugin-connectors"
                className={showApps ? "mt-7" : undefined}
              >
                <h2
                  className="mb-2.5 text-sm font-medium text-muted-foreground"
                  id="connector-group-plugin-connectors"
                >
                  {t(m.pluginConnectorsSection)}
                </h2>
                <div className={APP_GRID_CLASS}>
                  {visiblePluginConnectors.map((row) => (
                    <PluginConnectorCard
                      row={row}
                      key={`${row.computer.computer_id}:${row.plugin.id}:${row.id}`}
                      tenantId={activeTenantId}
                    />
                  ))}
                </div>
              </section>
            ) : null}
            {emptySearchTab ? (
              <div className="flex flex-col items-center py-12 text-center">
                <p className="text-sm text-muted-foreground" role="status">
                  {emptyMessage}
                </p>
                {hasAnyFilter ? (
                  <Button
                    className="mt-4"
                    onClick={resetFilters}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.showAllConnectors)}
                  </Button>
                ) : null}
              </div>
            ) : showSearch ? (
              <WebSearchSection
                backends={searchBackends}
                className={
                  showApps || showPluginConnectors ? "mt-7" : undefined
                }
                heading={!searchFilter}
                list={webSearch}
              />
            ) : null}
            {searchFilter ? (
              <Suspense fallback={null}>
                <LazyWebSearchPreferencesSections
                  className="mt-7"
                  tenantId={tenantId}
                  webSearch={webSearch}
                />
              </Suspense>
            ) : null}
            {showDirectGoogle ? (
              <GoogleDirectOAuthSection
                className={
                  showApps || showPluginConnectors || showSearch
                    ? "mt-7"
                    : undefined
                }
                tenantId={directGoogleTenantId || undefined}
              />
            ) : null}
            {showWebhooksShortcut ? (
              <section
                aria-label={t(m.webhooksShortcutTitle)}
                className={cn(
                  "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3",
                  showApps ||
                    showPluginConnectors ||
                    showSearch ||
                    showDirectGoogle
                    ? "mt-7"
                    : undefined,
                )}
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
                    <Icon icon={WebhookIcon} size={18} />
                  </span>
                  <div className="min-w-0">
                    <h2 className="text-sm font-medium text-foreground">
                      {t(m.webhooksShortcutTitle)}
                    </h2>
                    <p className="line-clamp-2 text-xs text-muted-foreground">
                      {t(m.webhooksShortcutSummary)}
                    </p>
                  </div>
                </div>
                <Button
                  onClick={() => setFilter(WEBHOOKS_FILTER.id)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.openWebhooks)}
                </Button>
              </section>
            ) : null}
            {showConnectorProvider ? (
              <section
                aria-labelledby="connector-provider-heading"
                className={
                  showApps ||
                  showPluginConnectors ||
                  showSearch ||
                  showDirectGoogle ||
                  showWebhooksShortcut
                    ? "mt-7"
                    : undefined
                }
              >
                <h2
                  className="mb-2.5 text-sm font-medium text-muted-foreground"
                  id="connector-provider-heading"
                >
                  {t(m.connectorProviderHeading)}
                </h2>
                <ApiKeysSettings embedded />
              </section>
            ) : null}
            {webhooksFilter ? (
              <Suspense
                fallback={
                  <PageMessage busy>{t(m.loadingWebhooks)}</PageMessage>
                }
              >
                <LazyWebhooksManagementSection
                  enabledOnly={connectedOnly}
                  searchQuery={trimmedQuery}
                />
              </Suspense>
            ) : null}
          </>
        )}
      </div>

      {selectedApp ? (
        <AppManageDialog
          app={selectedApp}
          connections={visibleConnections.filter(
            (connection) => connection.provider === selectedApp.key,
          )}
          onClose={closeApp}
          onReady={markAppDialogReady}
        />
      ) : null}
    </ContainerTag>
  );
}

function CatalogAppCard({
  app,
  connections,
  selected,
  onOpen,
}: {
  app: TeamHubExternalApp;
  connections: TeamHubExternalConnection[];
  selected: boolean;
  onOpen: () => void;
}) {
  const t = useT();
  const [disconnecting, setDisconnecting] =
    useState<TeamHubExternalConnection | null>(null);
  const connectFlow = useConnectAppFlow();
  const createConnection = connectFlow.connection;
  const safeConnections = Array.isArray(connections)
    ? connections.filter(Boolean)
    : [];
  const appKey = typeof app.key === "string" ? app.key : undefined;
  const displayName =
    typeof app.display_name === "string" && app.display_name.trim()
      ? app.display_name
      : (appKey ?? "");
  const logoUrl = typeof app.logo_url === "string" ? app.logo_url : undefined;
  const active = activeExternalConnections(safeConnections);
  const pending = openPendingExternalConnection(safeConnections, app.key);
  const canConnect = app.availability === "available";
  const canStart = connectFlow.canStart(app);
  const attention = safeConnections.filter(externalConnectionNeedsAttention);
  const needsReconnecting = attention.length;
  const connectedLabel = active.length
    ? active.length === 1
      ? needsReconnecting
        ? t(m.connectedNeedsReconnecting, { count: needsReconnecting })
        : t(m.connected)
      : needsReconnecting
        ? t(m.accountsNeedReconnecting, {
            accounts: active.length,
            count: needsReconnecting,
          })
        : t(m.accountCount, { count: active.length })
    : null;
  const authorizing =
    createConnection.isPending || Boolean(createConnection.blockedConnectUrl);
  const unconfirmed = safeConnections.some(externalConnectionUnconfirmed);
  const unavailable =
    connectFlow.configured && app.availability === "unavailable";
  const showNeedsReconnecting =
    !connectedLabel && !unavailable && !authorizing && needsReconnecting > 0;
  const summary = unavailable
    ? t(m.unavailable)
    : authorizing
      ? t(m.authorizing)
      : needsReconnecting > 0
        ? needsReconnecting === 1
          ? t(m.needsReconnecting)
          : t(m.needReconnectingCount, { count: needsReconnecting })
        : unconfirmed
          ? t(m.couldNotConfirm)
          : (appSummary(app, t) ?? "");

  return (
    <article
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-3.5 py-3 transition-colors duration-150 motion-reduce:transition-none",
        selected
          ? "border-border-hover bg-muted"
          : "border-border bg-card hover:border-border-hover hover:bg-muted/35",
      )}
    >
      <button
        aria-label={displayName}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onOpen}
        type="button"
      >
        <span className="flex size-10 shrink-0 items-center justify-center text-foreground">
          <AppLogo appKey={appKey} name={displayName} url={logoUrl} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">
            {displayName}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {connectedLabel ? (
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  needsReconnecting > 0
                    ? "bg-app-warning"
                    : "bg-[var(--app-status-success-text)]",
                )}
              />
            ) : showNeedsReconnecting ? (
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-[var(--app-status-warning-text)]"
              />
            ) : null}
            <span
              className={cn(
                "truncate",
                !connectedLabel &&
                  !unavailable &&
                  authorizing &&
                  "town-shimmer-text",
              )}
              title={connectedLabel ?? summary}
            >
              {connectedLabel ?? summary}
            </span>
          </span>
        </span>
      </button>
      {active.length === 0 && needsReconnecting > 0 ? (
        <Button
          aria-label={t(m.manageApp, { app: displayName })}
          className="px-2.5"
          onClick={(event) => {
            stopCardClick(event);
            onOpen();
          }}
          size="compact"
          tone="secondary"
        >
          {t(m.manage)}
        </Button>
      ) : canStart && active.length === 0 ? (
        <Button
          aria-label={t(m.connectApp, { app: displayName })}
          className="px-2.5"
          disabled={createConnection.isPending}
          onClick={(event) => {
            stopCardClick(event);
            connectFlow.start(app, pending);
          }}
          size="compact"
          tone="secondary"
        >
          {t(m.connect)}
        </Button>
      ) : null}
      {canConnect && active.length >= 1 ? (
        // Disconnecting is destructive, so it sits in a menu, not beside Connect.
        <ActionMenu
          items={
            active.length === 1
              ? [
                  { label: t(m.manage), onSelect: onOpen },
                  {
                    danger: true,
                    label: t(m.disconnect),
                    onSelect: () => setDisconnecting(active[0] ?? null),
                    voiceRisk: "never" as const,
                  },
                ]
              : [{ label: t(m.manage), onSelect: onOpen }]
          }
          label={t(m.actionsFor, { app: displayName })}
        />
      ) : null}
      <ConnectAppStatus className="basis-full" flow={connectFlow} />
      {disconnecting ? (
        <DisconnectConnectionDialog
          connection={disconnecting}
          onClose={() => setDisconnecting(null)}
        />
      ) : null}
    </article>
  );
}

function PluginConnectorCard({
  row,
  tenantId,
}: {
  row: PluginConnectorRow;
  tenantId: string;
}) {
  const t = useT();
  const { computer, name, plugin, connected, statusText } = row;
  const manageUrl = `/t/${tenantId}/settings/plugins?computer=${encodeURIComponent(
    computer.computer_id,
  )}`;

  return (
    <article className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 transition-colors duration-150 hover:bg-accent motion-reduce:transition-none">
      <Link
        aria-label={name}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        to={manageUrl}
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/30 text-foreground">
          <PluginLogo
            active={connected !== false}
            iconSvg={plugin.icon_svg}
            size={22}
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">
            {name}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {connected === undefined ? null : (
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  connected
                    ? "bg-[var(--app-status-success-text)]"
                    : "bg-[var(--app-status-warning-text)]",
                )}
              />
            )}
            <span className="truncate" title={statusText}>
              {statusText}
            </span>
          </span>
        </span>
      </Link>
      <Link
        aria-label={t(m.manageApp, { app: name })}
        className="inline-flex h-7 items-center rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        to={manageUrl}
      >
        {t(m.manage)}
      </Link>
    </article>
  );
}

function PageMessage({
  busy,
  children,
}: {
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <p
      aria-busy={busy}
      className="flex items-center justify-center gap-2 py-12 text-center text-sm text-muted-foreground"
      role="status"
    >
      {busy ? <Spinner size={16} /> : null}
      {children}
    </p>
  );
}
