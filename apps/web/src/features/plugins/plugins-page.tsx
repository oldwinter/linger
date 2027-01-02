import {
  Add01Icon,
  ArrowRight01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import {
  SettingsCard,
  SettingsPage,
  SettingsPageHeader,
  SettingsPageBody,
  SettingRow,
} from "@/features/settings/settings-ui";
import { Icon } from "@/components/ui/icon";
import { configureLocalComputerPlugin } from "@/features/local-computer/local-plugin-api";
import { Hint } from "@/features/local-computer/computer-hint";
import {
  normalizeLocalPlugin,
  normalizeLocalPlugins,
  resolvePluginCapabilities,
  runtimeBlockedByPolicy,
} from "@/features/local-computer/local-plugin";
import { ComputerPluginSetupDialog } from "@/features/local-computer/local-plugin-setup-dialog";
import { computersMessages } from "@/features/local-computer/computers.messages";
import {
  desktopComputerApi,
  useDesktopComputer,
} from "@/features/local-computer/desktop-computer";
import {
  applyPluginConfigureView,
  localComputersQueryKey,
  localComputersQueryOptions,
} from "@/features/local-computer/local-computer-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPlugin,
  TeamHubPluginCapability,
  TeamHubPluginConfigureRequest,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  availablePlugins,
  updateAction,
  MarketActions,
  MarketDialog,
  MarketplaceRows,
  CatalogRows,
  useMarketplace,
  type MarketApi,
} from "./marketplace";
import { PluginDetails, PluginRow } from "./installed-plugin";
import { connectorState } from "./plugin-status";
import { pluginsMessages } from "./plugins.messages";

interface DesktopPluginImportResult {
  readonly ok: boolean;
  readonly canceled?: boolean;
  readonly pluginId?: string;
  readonly name?: string;
  readonly message?: string;
}

interface DesktopPluginsApi {
  marketplace?: MarketApi;
  importZip(computerId: string): Promise<DesktopPluginImportResult>;
}

function desktopPluginsApi(): DesktopPluginsApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { lingerDesktop?: { plugins?: DesktopPluginsApi } })
    .lingerDesktop?.plugins;
}

const LOCAL_POLICY_PLUGIN_ID = "local-policy";

class LocalizedPluginActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalizedPluginActionError";
  }
}

function pluginConfigureErrorText(error: unknown, t: Translate): string {
  if (error instanceof LocalizedPluginActionError) return error.message;
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "LOCAL_PLUGIN_FORBIDDEN":
        return t(computersMessages.acpErrorForbidden);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(computersMessages.acpErrorOffline);
      case "LOCAL_PLUGIN_AUTH_FAILED":
        return t(computersMessages.acpErrorAuthFailed);
      case "LOCAL_PLUGIN_INVALID_CONFIG":
        return t(computersMessages.acpErrorInvalidConfig);
      case "LOCAL_PLUGIN_PROBE_FAILED":
        return t(computersMessages.acpErrorProbeFailed);
      case "LOCAL_PLUGIN_UNAVAILABLE":
        return t(computersMessages.acpErrorUnavailable);
      case "LOCAL_PLUGIN_UNCONFIRMED":
        return t(computersMessages.acpErrorTimeout);
    }
  }
  return t(computersMessages.acpErrorGeneric);
}

function pluginImportErrorText(error: unknown, t: Translate): string {
  if (error instanceof LocalizedPluginActionError) return error.message;
  if (error instanceof TeamHubError) {
    if (error.code === "LOCAL_COMPUTER_OFFLINE") {
      return t(computersMessages.acpErrorOffline);
    }
    if (error.code === "LOCAL_PLUGIN_FORBIDDEN") {
      return t(computersMessages.acpErrorForbidden);
    }
  }
  return t(pluginsMessages.importFailedFallback);
}

const filters = ["all", "runtime", "connector", "skill", "channel"] as const;
type PluginFilter = "all" | "markets" | TeamHubPluginCapability;

export function PluginsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const [browsing, setBrowsing] = useState(false);
  const [filter, setFilter] = useState<PluginFilter>("all");
  const [search, setSearch] = useState("");
  const desktopComputer = useDesktopComputer();
  const thisComputerId = desktopComputer?.status?.computerId;

  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const computers = Array.isArray(inventory?.items)
    ? inventory.items.filter(
        (computer): computer is NonNullable<typeof computer> =>
          Boolean(computer) && typeof computer === "object",
      )
    : [];
  const requestedComputerId = searchParams.get("computer");
  const selectedComputer =
    (requestedComputerId
      ? computers.find((c) => c.computer_id === requestedComputerId)
      : undefined) ??
    (thisComputerId
      ? computers.find((c) => c.computer_id === thisComputerId)
      : undefined) ??
    computers.find((c) => c.status === "online") ??
    computers[0];

  const [configurePluginId, setConfigurePluginId] = useState<string | null>(
    null,
  );
  const [bannerError, setBannerError] = useState<string | null>(null);
  const inFlightMutationTokensRef = useRef(new Set<symbol>());

  const invalidateInventory = async () => {
    await queryClient.invalidateQueries({
      queryKey: localComputersQueryKey(tenantId),
    });
  };

  const mutationOptions = {
    onMutate: () => setBannerError(null),
    onError: (error: unknown) =>
      setBannerError(pluginConfigureErrorText(error, t)),
  };

  const api = desktopPluginsApi();
  const local = Boolean(
    api && thisComputerId && selectedComputer?.computer_id === thisComputerId,
  );
  const hasMarket = local && !!api?.marketplace;
  const installed = async (pluginId: string) => {
    if (!selectedComputer) return;
    const current = await desktopComputerApi()
      ?.getStatus()
      .catch(() => undefined);
    if (current?.computerId !== selectedComputer.computer_id) {
      setBannerError(t(pluginsMessages.refreshAfterInstall));
      return;
    }
    // Only expedite discovery. A failed inventory refresh cannot undo publication.
    await configureLocalComputerPlugin(
      client,
      tenantId,
      selectedComputer.computer_id,
      pluginId,
      {},
    ).catch(() => undefined);
    setBrowsing(false);
    setSearch("");
    setFilter("all");
  };
  const market = useMarketplace(
    local ? thisComputerId : undefined,
    api?.marketplace,
    async (id) => {
      await installed(id);
      await invalidateInventory();
    },
  );
  const catalog = hasMarket && browsing;
  const markets = hasMarket && filter === "markets";
  const browse = (repo: string) => {
    market.setSource(repo);
    setBrowsing(true);
    setFilter("all");
    setSearch("");
    market.open();
  };
  const importMutation = useMutation({
    ...mutationOptions,
    onError: (error: unknown) =>
      setBannerError(pluginImportErrorText(error, t)),
    onSettled: invalidateInventory,
    mutationFn: async () => {
      if (!selectedComputer) {
        throw new LocalizedPluginActionError(
          t(pluginsMessages.noComputersDescription),
        );
      }
      if (!api || !local) {
        throw new LocalizedPluginActionError(
          t(pluginsMessages.desktopOnlyHint, {
            computer: selectedComputer.display_name,
          }),
        );
      }
      const imported = await api.importZip(selectedComputer.computer_id);
      if (!imported.ok) {
        if (imported.canceled) return null;
        throw new LocalizedPluginActionError(
          t(pluginsMessages.importFailedFallback),
        );
      }
      if (imported.pluginId) await installed(imported.pluginId);
      return imported;
    },
  });

  const configureMutation = useMutation({
    ...mutationOptions,
    onError: (error: unknown) =>
      setBannerError(pluginConfigureErrorText(error, t)),
    onSettled: async (result, _error, variables) => {
      if (
        typeof variables.action === "object" &&
        "uninstall" in variables.action &&
        hasMarket
      )
        await queryClient.invalidateQueries({
          queryKey: ["plugin-marketplaces", thisComputerId],
        });
      if (
        !result ||
        typeof result !== "object" ||
        typeof result.computer_id !== "string" ||
        !result.plugin ||
        typeof result.plugin !== "object"
      ) {
        await invalidateInventory();
        return;
      }
      await applyPluginConfigureView(queryClient, client, tenantId, result);
    },
    mutationFn: async ({
      plugin,
      action,
    }: {
      plugin: Pick<TeamHubLocalComputerPlugin, "id" | "fingerprint">;
      action:
        | "retryCredentials"
        | { enabled: boolean }
        | { uninstall: true }
        | { allow_unverified: boolean }
        | { authorize_connector: string }
        | { disconnect_connector: string };
    }) => {
      if (!selectedComputer) return;
      const configure = (update: TeamHubPluginConfigureRequest) =>
        configureLocalComputerPlugin(
          client,
          tenantId,
          selectedComputer.computer_id,
          plugin.id,
          { ...update, fingerprint: plugin.fingerprint },
        );
      if (action === "retryCredentials") {
        // A fingerprint-only refresh cannot enable a plugin or start sign-in.
        const result = await configure({});
        const refreshed =
          result && typeof result === "object"
            ? normalizeLocalPlugin(result.plugin)
            : null;
        if (refreshed?.error_code === "PLUGIN_CREDENTIALS_LOCKED")
          throw new LocalizedPluginActionError(t(pluginsMessages.unlockHint));
        // The same key protects other plugins. Refresh the Computer, even if this switch did not change.
        return;
      }
      const result = await configure(action);
      // Only a local stdio connector can continue from enable into sign-in.
      if (
        "enabled" in action &&
        action.enabled &&
        result?.plugin?.enabled === true &&
        plugin.fingerprint &&
        result.plugin.fingerprint === plugin.fingerprint
      ) {
        const resultPlugin = normalizeLocalPlugin(result.plugin);
        const needed = resultPlugin?.connectors?.filter(
          (c) =>
            c.transport === "stdio" &&
            connectorState(Boolean(result.online), resultPlugin, c) ===
              "required",
        );
        if (needed?.length === 1) {
          await configure({ authorize_connector: needed[0]!.id });
          return;
        }
      }
      return "enabled" in action || "allow_unverified" in action
        ? result
        : undefined;
    },
  });

  function acquireMutationToken(): symbol | undefined {
    if (
      inFlightMutationTokensRef.current.size > 0 ||
      configureMutation.isPending ||
      importMutation.isPending
    ) {
      return undefined;
    }
    const token = Symbol();
    inFlightMutationTokensRef.current.add(token);
    return token;
  }

  function runConfigure(
    variables: Parameters<typeof configureMutation.mutate>[0],
    options?: Parameters<typeof configureMutation.mutate>[1],
  ) {
    const token = acquireMutationToken();
    if (!token) return;
    void (async () => {
      try {
        await configureMutation.mutateAsync(variables, options);
      } catch {
        // The mutation callback presents the failure to the owner.
      } finally {
        inFlightMutationTokensRef.current.delete(token);
      }
    })();
  }

  function runImport() {
    const token = acquireMutationToken();
    if (!token) return;
    void (async () => {
      try {
        await importMutation.mutateAsync();
      } catch {
        // The mutation callback presents the failure to the owner.
      } finally {
        inFlightMutationTokensRef.current.delete(token);
      }
    })();
  }

  if (!selectedComputer) {
    return (
      <SettingsPage
        embedded={embedded}
        title={t(pluginsMessages.title)}
        width="wide"
      >
        <SettingsCard className="p-5 space-y-3">
          <div className="text-sm font-medium text-foreground">
            {t(pluginsMessages.noComputersTitle)}
          </div>
          <p className="text-xs text-muted-foreground">
            {t(pluginsMessages.noComputersDescription)}
          </p>
          <div>
            <Link
              className="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs font-medium text-foreground hover:bg-accent"
              to={`/t/${tenantId}/settings/computers`}
            >
              {t(pluginsMessages.openComputers)}
            </Link>
          </div>
        </SettingsCard>
      </SettingsPage>
    );
  }

  const online =
    selectedComputer.status === "online" && !selectedComputer.upgrade_required;
  const plugins = normalizeLocalPlugins(selectedComputer.local_plugins);
  const configureTarget: TeamHubLocalComputerPlugin | null = configurePluginId
    ? (plugins?.find((item) => item.id === configurePluginId) ?? null)
    : null;

  const selectedId = searchParams.get("plugin");
  const detail =
    requestedComputerId === selectedComputer.computer_id
      ? plugins?.find((item) => item.id === selectedId)
      : undefined;
  const retryCredentials = (plugin: TeamHubLocalComputerPlugin) =>
    runConfigure({ plugin, action: "retryCredentials" });
  const busy =
    configureMutation.isPending ||
    importMutation.isPending ||
    (market.mutation.isPending &&
      market.mutation.variables?.action === "install");
  const listParams = new URLSearchParams(searchParams);
  listParams.delete("plugin");
  const notices = (
    <>
      {selectedComputer.upgrade_required ? (
        <p role="status">{t(pluginsMessages.upgrade)}</p>
      ) : !online ? (
        <div
          className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground"
          role="status"
        >
          {t(pluginsMessages.offlineHint, {
            computer: selectedComputer.display_name,
          })}
        </div>
      ) : null}

      {bannerError ? (
        <div
          className="rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-app-danger"
          role="alert"
        >
          {bannerError}
        </div>
      ) : null}
    </>
  );
  const setupDialog = configureTarget ? (
    <ComputerPluginSetupDialog
      tenantId={tenantId}
      computer={selectedComputer}
      plugin={configureTarget}
      onClose={() => setConfigurePluginId(null)}
    />
  ) : null;

  if (detail) {
    return (
      <SettingsPage embedded={embedded} width="wide">
        <nav className="flex items-center gap-3 text-sm">
          <Link
            className="shrink-0 text-muted-foreground hover:text-foreground"
            replace
            to={{ search: listParams.toString() }}
          >
            {t(pluginsMessages.title)}
          </Link>
          <Icon
            icon={ArrowRight01Icon}
            size={14}
            className="shrink-0 text-muted-foreground"
          />
          <span aria-current="page" className="truncate">
            {detail.name}
          </span>
        </nav>
        <SettingsPageBody>
          {notices}
          <PluginDetails
            online={online}
            key={[
              selectedComputer.computer_id,
              detail.id,
              detail.fingerprint,
            ].join(":")}
            plugin={detail}
            repository={
              hasMarket
                ? market.state.installed.find((p) => p.id === detail.id)?.repo
                : undefined
            }
            disabled={!online || busy}
            onAuthorize={(id) =>
              runConfigure({
                plugin: detail,
                action: { authorize_connector: id },
              })
            }
            onDisconnect={(id) =>
              runConfigure({
                plugin: detail,
                action: { disconnect_connector: id },
              })
            }
            onRetryCredentials={retryCredentials}
            onConfigure={() => setConfigurePluginId(detail.id)}
            onUninstall={() =>
              runConfigure(
                { plugin: detail, action: { uninstall: true } },
                {
                  onSuccess: () =>
                    setSearchParams(listParams, { replace: true }),
                },
              )
            }
          />
        </SettingsPageBody>
        {setupDialog}
      </SettingsPage>
    );
  }

  const query = search.trim().toLowerCase();
  const entries = hasMarket
    ? availablePlugins(market, catalog ? market.source : "")
    : [];
  const listings = entries.filter(
    ({ plugin, repo }) =>
      (filter === "all" ||
        (filter !== "markets" && plugin.capabilities.includes(filter))) &&
      [plugin.name, plugin.id, plugin.description, repo].some((s) =>
        s.toLowerCase().includes(query),
      ),
  );
  const tabs: PluginFilter[] =
    hasMarket && !catalog ? [...filters, "markets"] : [...filters];
  const matches = plugins?.filter(
    (plugin) =>
      (filter === "all" ||
        (filter !== "markets" &&
          resolvePluginCapabilities(plugin).includes(filter))) &&
      (!query ||
        [
          plugin.name,
          plugin.id,
          plugin.description,
          ...(plugin.channels?.map((c) => c.name) ?? []),
          ...(plugin.connectors?.map((c) => c.name) ?? []),
          ...(plugin.skills?.map((skill) => skill.name) ?? []),
        ].some(
          (text) =>
            typeof text === "string" && text.toLowerCase().includes(query),
        )),
  );

  const headerActions = (
    <>
      {computers.length > 1 ? (
        <Select
          aria-label={t(pluginsMessages.computerLabel)}
          className="h-7 text-xs"
          onValueChange={(nextId) => {
            setConfigurePluginId(null);
            setBrowsing(false);
            setFilter("all");
            setSearch("");
            market.show();
            setSearchParams(
              (prev) => {
                const next = new URLSearchParams(prev);
                next.set("computer", nextId);
                next.delete("plugin");
                return next;
              },
              { replace: true },
            );
          }}
          value={selectedComputer.computer_id}
          variant="pill"
        >
          {computers.map((computer) => (
            <SelectItem key={computer.computer_id} value={computer.computer_id}>
              {computer.display_name}
            </SelectItem>
          ))}
        </Select>
      ) : null}
      {hasMarket ? (
        <MarketActions
          market={market}
          browsing={catalog}
          toggle={() => {
            if (!catalog) browse("");
            else {
              setBrowsing(false);
              setFilter("all");
              setSearch("");
            }
          }}
          disabled={!online || !plugins || busy}
          onImport={runImport}
        />
      ) : (
        <Hint
          align="end"
          placement="bottom"
          focusable
          text={
            online && !local
              ? t(pluginsMessages.desktopOnlyHint, {
                  computer: selectedComputer.display_name,
                })
              : undefined
          }
        >
          <Button
            disabled={!online || !local || !plugins || busy}
            loading={importMutation.isPending}
            onClick={runImport}
            size="compact"
            tone="primary"
          >
            <Icon icon={Add01Icon} size={14} />
            {t(
              importMutation.isPending
                ? pluginsMessages.importingPlugin
                : pluginsMessages.importPlugin,
            )}
          </Button>
        </Hint>
      )}
    </>
  );

  return (
    <SettingsPage embedded={embedded} width="wide">
      {embedded ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3"
          data-testid="plugins-embedded-header"
        >
          <p className="min-w-0 flex-1 text-sm text-muted-foreground">
            {t(pluginsMessages.subtitle)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {headerActions}
          </div>
        </div>
      ) : (
        <>
          <SettingsPageHeader
            title={t(catalog ? pluginsMessages.catalog : pluginsMessages.title)}
            actions={headerActions}
          />
          <p className="mt-1 text-sm text-muted-foreground">
            {t(pluginsMessages.subtitle)}
          </p>
        </>
      )}
      <SettingsPageBody
        tabs={
          plugins?.length || hasMarket ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SegmentedTabs<PluginFilter>
                className="flex-wrap"
                items={tabs.map((id) => ({
                  id,
                  label: (
                    <>
                      {t(pluginsMessages[id])}
                      <span className="text-muted-foreground tabular-nums">
                        {id === "markets"
                          ? market.state.sources.length
                          : catalog
                            ? entries.filter(
                                (e) =>
                                  id === "all" ||
                                  e.plugin.capabilities.includes(id),
                              ).length
                            : (plugins?.filter(
                                (p) =>
                                  id === "all" ||
                                  resolvePluginCapabilities(p).includes(id),
                              ).length ?? 0)}
                      </span>
                    </>
                  ),
                }))}
                label={t(pluginsMessages.category)}
                onChange={(id) => {
                  if (id === "markets") market.open();
                  if (id === "markets" || markets) setSearch("");
                  setFilter(id);
                }}
                value={filter}
              />
              <div className="flex flex-wrap items-center gap-2">
                {catalog ? (
                  <Select
                    aria-label={t(pluginsMessages.source)}
                    className="max-w-56!"
                    onValueChange={market.setSource}
                    value={market.source}
                    variant="pill"
                  >
                    <SelectItem value="">
                      {t(pluginsMessages.allSources)}
                    </SelectItem>
                    {market.state.sources.map((s) => (
                      <SelectItem key={s.repo} value={s.repo}>
                        {s.repo}
                      </SelectItem>
                    ))}
                  </Select>
                ) : null}
                <label className="relative w-full sm:w-48">
                  <Icon
                    icon={Search01Icon}
                    className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                    size={14}
                  />
                  <input
                    className="h-8 w-full rounded-lg border border-border bg-background pr-3 pl-9 text-sm placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    type="search"
                    aria-label={t(
                      markets
                        ? pluginsMessages.searchMarket
                        : pluginsMessages.search,
                    )}
                    placeholder={t(
                      markets
                        ? pluginsMessages.searchMarket
                        : pluginsMessages.search,
                    )}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </label>
              </div>
            </div>
          ) : null
        }
      >
        {notices}
        {hasMarket && !market.dialog && market.error ? (
          <p role="alert" className="text-xs text-app-danger">
            {market.error}
          </p>
        ) : null}
        {hasMarket
          ? market.state.installed.map((p) => {
              const withdrawn = market.state.sources
                .find((s) => s.repo === p.repo)
                ?.catalog?.withdrawn.find(
                  (w) => w.id === p.id && w.versions.includes(p.version),
                );
              return withdrawn ? (
                <p role="alert" className="text-xs text-app-danger" key={p.id}>
                  {p.id} {p.version} · {t(pluginsMessages.withdrawn)} ·{" "}
                  {withdrawn.reason}
                </p>
              ) : null;
            })
          : null}
        {markets ? (
          <MarketplaceRows market={market} query={query} onBrowse={browse} />
        ) : catalog ? (
          <CatalogRows
            market={market}
            items={listings}
            plugins={plugins ?? []}
            filtered={!!query || filter !== "all"}
            disabled={!online || !plugins || busy || market.mutation.isPending}
          />
        ) : !plugins ? (
          online ? (
            <SettingRow label={t(pluginsMessages.inventoryUnavailable)}>
              <Button size="compact" onClick={() => void invalidateInventory()}>
                {t(commonMessages.retry)}
              </Button>
            </SettingRow>
          ) : null
        ) : plugins.length === 0 ? (
          <SettingsCard className="space-y-1 px-4 py-5">
            <div className="text-sm font-medium text-foreground">
              {t(pluginsMessages.emptyTitle)}
            </div>
            <p className="text-xs text-muted-foreground">
              {t(
                hasMarket
                  ? pluginsMessages.marketEmptyDescription
                  : pluginsMessages.emptyDescription,
              )}
            </p>
          </SettingsCard>
        ) : !matches?.length ? (
          <p
            role="status"
            className="py-8 text-center text-sm text-muted-foreground"
          >
            {t(pluginsMessages.noResults)}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {matches.map((plugin) => {
              const params = new URLSearchParams(listParams);
              params.set("computer", selectedComputer.computer_id);
              params.set("plugin", plugin.id);
              return (
                <PluginRow
                  online={online}
                  key={plugin.id}
                  onUpdate={
                    market.mutation.isPending
                      ? undefined
                      : updateAction(market, entries, plugin.id)
                  }
                  plugin={plugin}
                  search={params.toString()}
                  disabled={!online || busy}
                  onRetryCredentials={retryCredentials}
                  onConfigure={() => setConfigurePluginId(plugin.id)}
                  onAuthorize={(id) =>
                    runConfigure({
                      plugin,
                      action: { authorize_connector: id },
                    })
                  }
                  onToggle={(enabled) => {
                    if (
                      enabled &&
                      runtimeBlockedByPolicy(selectedComputer, plugin)
                    ) {
                      setBannerError(t(computersMessages.acpExecutionBlocked));
                      return;
                    }
                    runConfigure({ plugin, action: { enabled } });
                  }}
                />
              );
            })}
          </ul>
        )}
        {!catalog &&
        !markets &&
        plugins &&
        selectedComputer.allow_unverified_plugins !== undefined ? (
          <SettingsCard>
            <SettingRow
              // Lines this switch up with the plugin rows, which end in a chevron.
              className="pr-6.5"
              label={t(pluginsMessages.allowUnverifiedTitle)}
              description={t(pluginsMessages.allowUnverifiedDescription)}
            >
              <input
                aria-label={t(pluginsMessages.allowUnverifiedTitle)}
                checked={selectedComputer.allow_unverified_plugins}
                className="agent-connector-switch mt-0.5 shrink-0"
                disabled={!online || busy}
                onChange={(event) =>
                  runConfigure({
                    plugin: { id: LOCAL_POLICY_PLUGIN_ID },
                    action: { allow_unverified: event.target.checked },
                  })
                }
                role="switch"
                type="checkbox"
              />
            </SettingRow>
          </SettingsCard>
        ) : null}
      </SettingsPageBody>
      {hasMarket && market.dialog ? (
        <MarketDialog
          market={market}
          disabled={!online || !plugins || busy}
          onAdded={() => {
            setBrowsing(false);
            setFilter("markets");
            setSearch("");
          }}
        />
      ) : null}
      {setupDialog}
    </SettingsPage>
  );
}
