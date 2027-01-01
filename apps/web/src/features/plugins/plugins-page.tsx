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
type PluginFilter = "all" | TeamHubPluginCapability;

export function PluginsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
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

  const importMutation = useMutation({
    onMutate: () => setBannerError(null),
    onError: (error: unknown) =>
      setBannerError(pluginImportErrorText(error, t)),
    onSettled: async () => {
      await invalidateInventory();
    },
    mutationFn: async () => {
      if (!selectedComputer) {
        throw new LocalizedPluginActionError(
          t(pluginsMessages.noComputersDescription),
        );
      }
      const api = desktopPluginsApi();
      const canImportLocally =
        Boolean(api) &&
        !!thisComputerId &&
        selectedComputer.computer_id === thisComputerId;
      if (!api || !canImportLocally) {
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
      const current = await desktopComputerApi()?.getStatus();
      if (current?.computerId !== selectedComputer.computer_id)
        throw new LocalizedPluginActionError(
          t(pluginsMessages.desktopOnlyHint, {
            computer: selectedComputer.display_name,
          }),
        );
      if (imported.pluginId) {
        // The package is installed. This only shows it sooner than the
        // Computer's next scan, so a failure here is not a failed import.
        await configureLocalComputerPlugin(
          client,
          tenantId,
          selectedComputer.computer_id,
          imported.pluginId,
          {},
        ).catch(() => undefined);
      }
      setSearch("");
      setFilter("all");
      return imported;
    },
  });

  const configureMutation = useMutation({
    onMutate: () => setBannerError(null),
    onError: (error: unknown) =>
      setBannerError(pluginConfigureErrorText(error, t)),
    onSettled: async (result) => {
      if (!result || typeof result !== "object") {
        await invalidateInventory();
        return;
      }
      const normalizedPlugin = normalizeLocalPlugin(result.plugin);
      if (!normalizedPlugin && result.allow_unverified === undefined) {
        await invalidateInventory();
        return;
      }
      // The Computer answers before its inventory event. An immediate GET
      // can undo the confirmed switch until the event arrives.
      const { queryKey } = localComputersQueryOptions(client, tenantId);
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, (page) => {
        if (!page || !Array.isArray(page.items)) return page;
        const { allow_unverified } = result;
        const items = page.items.map((item) => {
          if (!item || typeof item !== "object") return item;
          if (item.computer_id !== result.computer_id) return item;
          const computer =
            allow_unverified === undefined
              ? item
              : { ...item, allow_unverified_plugins: allow_unverified };
          const plugins = normalizeLocalPlugins(computer.local_plugins);
          if (!plugins || !normalizedPlugin) return computer;
          const changed = plugins.find(
            (entry) =>
              entry.id === normalizedPlugin.id &&
              entry.fingerprint === normalizedPlugin.fingerprint,
          );
          if (!changed || changed.enabled === normalizedPlugin.enabled)
            return computer;
          return {
            ...computer,
            local_plugins: plugins.map((entry) =>
              entry === changed ? normalizedPlugin : entry,
            ),
          };
        });
        return { ...page, items };
      });
      await queryClient.invalidateQueries({ queryKey, refetchType: "none" });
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
        const resultPlugin =
          result && typeof result === "object"
            ? normalizeLocalPlugin(result.plugin)
            : null;
        if (resultPlugin?.error_code === "PLUGIN_CREDENTIALS_LOCKED")
          throw new LocalizedPluginActionError(t(pluginsMessages.unlockHint));
        // The same key protects other plugins. Refresh the Computer, even if this switch did not change.
        return;
      }
      const result = await configure(action);
      const resultPlugin =
        result && typeof result === "object"
          ? normalizeLocalPlugin(result.plugin)
          : null;
      // Only a local stdio connector can continue from enable into sign-in.
      if (
        "enabled" in action &&
        action.enabled &&
        resultPlugin?.enabled &&
        plugin.fingerprint &&
        resultPlugin.fingerprint === plugin.fingerprint
      ) {
        const needed = resultPlugin.connectors?.filter(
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
      if (!result || typeof result !== "object") return undefined;
      if ("enabled" in action) {
        return resultPlugin ? { ...result, plugin: resultPlugin } : undefined;
      }
      if ("allow_unverified" in action) {
        return result.allow_unverified !== undefined || resultPlugin
          ? {
              ...result,
              ...(resultPlugin ? { plugin: resultPlugin } : {}),
            }
          : undefined;
      }
      return undefined;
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
        // The mutation's onError callback presents the failure to the owner.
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
        // The mutation's onError callback presents the failure to the owner.
      } finally {
        inFlightMutationTokensRef.current.delete(token);
      }
    })();
  }

  if (!selectedComputer) {
    return (
      <SettingsPage title={t(pluginsMessages.title)}>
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
  const local =
    !!desktopPluginsApi() &&
    !!thisComputerId &&
    selectedComputer.computer_id === thisComputerId;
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
  const busy = configureMutation.isPending || importMutation.isPending;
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
      <SettingsPage>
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
  const matches = plugins?.filter(
    (plugin) =>
      (filter === "all" ||
        resolvePluginCapabilities(plugin).includes(filter)) &&
      (!query ||
        [
          plugin.name,
          plugin.id,
          plugin.description,
          ...(plugin.channels?.map((c) => c.name) ?? []),
          ...(plugin.connectors?.map((c) => c.name) ?? []),
          ...(plugin.skills?.map((skill) => skill.name) ?? []),
        ].some((text) => text?.toLowerCase().includes(query))),
  );

  return (
    <SettingsPage>
      <SettingsPageHeader
        title={t(pluginsMessages.title)}
        actions={
          <>
            {computers.length > 1 ? (
              <Select
                aria-label={t(pluginsMessages.computerLabel)}
                className="h-8 text-xs"
                onValueChange={(nextId) => {
                  setConfigurePluginId(null);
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
                  <SelectItem
                    key={computer.computer_id}
                    value={computer.computer_id}
                  >
                    {computer.display_name}
                  </SelectItem>
                ))}
              </Select>
            ) : null}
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
                onClick={() => runImport()}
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
          </>
        }
      />
      <p className="mt-1 text-sm text-muted-foreground">
        {t(pluginsMessages.subtitle)}
      </p>
      <SettingsPageBody
        tabs={
          plugins?.length ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SegmentedTabs<PluginFilter>
                className="flex-wrap"
                items={filters.map((id) => ({
                  id,
                  label: (
                    <>
                      {t(pluginsMessages[id])}
                      <span className="text-muted-foreground tabular-nums">
                        {id === "all"
                          ? plugins.length
                          : plugins.filter((item) =>
                              resolvePluginCapabilities(item).includes(id),
                            ).length}
                      </span>
                    </>
                  ),
                }))}
                label={t(pluginsMessages.category)}
                onChange={setFilter}
                value={filter}
              />
              <label className="relative w-full sm:w-52">
                <Icon
                  icon={Search01Icon}
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                  size={14}
                />
                <input
                  className="h-8 w-full rounded-lg border border-border bg-background pr-3 pl-9 text-sm placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  type="search"
                  aria-label={t(pluginsMessages.search)}
                  placeholder={t(pluginsMessages.search)}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
            </div>
          ) : null
        }
      >
        {notices}
        {!plugins ? (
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
              {t(pluginsMessages.emptyDescription)}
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
        {plugins && selectedComputer.allow_unverified_plugins !== undefined ? (
          <SettingsCard>
            <SettingRow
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
      {setupDialog}
    </SettingsPage>
  );
}
