import { RefreshIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  canMutateEnterpriseConsole,
  enterpriseSecurityPolicyQueryOptions,
  enterpriseStatusQueryOptions,
} from "@/features/enterprise/enterprise-discovery";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import { settingsToolsMessages as tm } from "@/features/settings/tools-lingerx/settings-tools.messages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWebSearchBackendList } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  normalizeWebSearchTenantKey,
  tenantKeyFromWebSearchBackendsQueryKey,
  webSearchBackendsQueryKey,
  webSearchBackendsQueryKeyPrefix,
} from "./web-search-backends";

type WebLocalSearchEngine = components["schemas"]["WebLocalSearchEngine"];
type WebFreeSearchSource = components["schemas"]["WebFreeSearchSource"];
type WebLocalSearchConfig = components["schemas"]["WebLocalSearchConfig"];

const ENGINE_LABELS: Readonly<Record<WebLocalSearchEngine, Message<string>>> = {
  google: tm.webSearchEngineGoogle,
  bing: tm.webSearchEngineBing,
  baidu: tm.webSearchEngineBaidu,
  brave_web: tm.webSearchEngineBraveWeb,
  sogou: tm.webSearchEngineSogou,
  yahoo: tm.webSearchEngineYahoo,
  yandex: tm.webSearchEngineYandex,
};

const FREE_SOURCE_LABELS: Readonly<
  Record<WebFreeSearchSource, Message<string>>
> = {
  duckduckgo: tm.webSearchFreeDuckDuckGo,
  you: tm.webSearchFreeYou,
};

const LIMIT_CHOICES: readonly number[] = Array.from(
  { length: 20 },
  (_, index) => index + 1,
);

interface LocalSearchDraft {
  readonly enabled: boolean;
  readonly sources: readonly WebLocalSearchEngine[];
  readonly freeSources: readonly WebFreeSearchSource[];
  readonly limit: number;
}

interface LocalSearchOverrides {
  readonly enabled?: boolean;
  readonly sources?: readonly WebLocalSearchEngine[];
  readonly freeSources?: readonly WebFreeSearchSource[];
  readonly limit?: number;
}

function sameMembers<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((item) => rightSet.has(item));
}

function normalizeStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function formatEngineLabel(engine: string, t: ReturnType<typeof useT>): string {
  if (Object.hasOwn(ENGINE_LABELS, engine)) {
    return t(ENGINE_LABELS[engine as WebLocalSearchEngine]);
  }
  return engine;
}

function formatFreeSourceLabel(
  source: string,
  t: ReturnType<typeof useT>,
): string {
  if (Object.hasOwn(FREE_SOURCE_LABELS, source)) {
    return t(FREE_SOURCE_LABELS[source as WebFreeSearchSource]);
  }
  return source;
}

function normalizeLocalSearchDraft(
  config: WebLocalSearchConfig,
): LocalSearchDraft {
  return {
    enabled: Boolean(config.enabled),
    sources: normalizeStringList(
      config.sources,
    ) as readonly WebLocalSearchEngine[],
    freeSources: normalizeStringList(
      config.free_sources,
    ) as readonly WebFreeSearchSource[],
    limit:
      typeof config.limit === "number" && Number.isFinite(config.limit)
        ? Math.min(20, Math.max(1, Math.round(config.limit)))
        : 10,
  };
}

/**
 * Shared Local Search (`PUT /v0/web-search/local-search`) and deployment-wide
 * Public Webpage Reading (`PUT /v0/web-search/settings`) settings sections.
 * Mounted by both `/t/:tenantId/apps?tab=web-search` and the fallback
 * `/settings/tools/web-search` panel when `external-connectors` is disabled.
 */
export function WebSearchPreferencesSections({
  className,
  tenantId,
  webSearch,
}: {
  readonly className?: string;
  readonly tenantId: string | undefined;
  readonly webSearch: UseQueryResult<TeamHubWebSearchBackendList>;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const tenantBackendsKey = useMemo(
    () => webSearchBackendsQueryKey(tenantId),
    [tenantId],
  );

  const enterpriseStatusQuery = useQuery({
    ...enterpriseStatusQueryOptions(client, tenantId ?? ""),
    enabled: Boolean(tenantId),
    retry: false,
  });
  const enterprisePolicyQuery = useQuery({
    ...enterpriseSecurityPolicyQueryOptions(client, tenantId ?? ""),
    enabled: Boolean(tenantId),
    retry: false,
  });

  const permissionsSettled =
    Boolean(tenantId) &&
    enterpriseStatusQuery.isSuccess &&
    enterprisePolicyQuery.isSuccess;
  const permissionsError =
    Boolean(tenantId) &&
    (enterpriseStatusQuery.isError || enterprisePolicyQuery.isError);
  const enterpriseModeActive = Boolean(
    enterpriseStatusQuery.data?.enterprise_mode,
  );
  const enterprisePolicy = enterprisePolicyQuery.data ?? null;
  const enterpriseWebSearchBlocked = Boolean(
    enterprisePolicy &&
    (enterprisePolicy.airgap_zero_egress ||
      (enterprisePolicy as { readonly allow_web_search?: boolean })
        .allow_web_search === false),
  );
  // Fail-closed: keep mutations disabled until Enterprise status and policy
  // settle cleanly. In Enterprise mode, non-admin members/auditors cannot
  // mutate any /v0/web-search/* endpoint (feature_enterprise.go).
  const canEditLocalSearch =
    permissionsSettled &&
    (!enterpriseModeActive ||
      canMutateEnterpriseConsole(enterpriseStatusQuery.data));
  const canEditDeploymentReadingSetting =
    canEditLocalSearch &&
    (!enterpriseModeActive || !enterpriseWebSearchBlocked);

  const serverLocalSearch = webSearch.data?.local_search;
  const availableEngines = useMemo(
    () =>
      normalizeStringList(
        serverLocalSearch?.available_engines,
      ) as readonly WebLocalSearchEngine[],
    [serverLocalSearch?.available_engines],
  );
  const availableFreeSources = useMemo(
    () =>
      normalizeStringList(
        serverLocalSearch?.available_free_sources,
      ) as readonly WebFreeSearchSource[],
    [serverLocalSearch?.available_free_sources],
  );
  const maxEngines =
    typeof serverLocalSearch?.max_engines === "number" &&
    Number.isFinite(serverLocalSearch.max_engines) &&
    serverLocalSearch.max_engines >= 1
      ? Math.floor(serverLocalSearch.max_engines)
      : Math.max(1, availableEngines.length);
  const serverDraft = useMemo(
    () =>
      serverLocalSearch ? normalizeLocalSearchDraft(serverLocalSearch) : null,
    [serverLocalSearch],
  );

  // Store only explicit user dirty overrides so clean server refreshes always
  // propagate live and switching tenants never leaks stale drafts.
  const [overrides, setOverrides] = useState<LocalSearchOverrides>({});
  const [localSaved, setLocalSaved] = useState(false);
  const [pendingConfirmProviderOpen, setPendingConfirmProviderOpen] =
    useState(false);
  const [readingRefreshFailed, setReadingRefreshFailed] = useState(false);
  const localSaveInFlightRef = useRef(false);
  const readingSaveInFlightRef = useRef(false);
  const tenantIdRef = useRef(tenantId);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const saveLocalSearch = useMutation({
    mutationFn: ({
      patch,
      targetTenantId,
    }: {
      readonly patch: components["schemas"]["UpdateWebLocalSearchConfigRequest"];
      readonly targetTenantId: string | undefined;
    }) =>
      teamHubData(
        client.api.PUT("/v0/web-search/local-search", {
          params: targetTenantId
            ? { query: { tenant_id: targetTenantId } }
            : undefined,
          body: patch,
        }),
      ),
    onSuccess: async (updated, variables) => {
      const targetKey = webSearchBackendsQueryKey(variables.targetTenantId);
      queryClient.setQueryData<TeamHubWebSearchBackendList>(
        targetKey,
        (prev) => (prev ? { ...prev, local_search: updated } : prev),
      );
      if (variables.targetTenantId === tenantIdRef.current) {
        setOverrides({});
        setLocalSaved(true);
      }
      await queryClient.invalidateQueries({ queryKey: targetKey });
    },
    onSettled: () => {
      localSaveInFlightRef.current = false;
    },
  });

  const updateReadingSettings = useMutation({
    mutationFn: ({
      allowProviderOpen,
    }: {
      readonly allowProviderOpen: boolean;
      readonly targetTenantId: string | undefined;
    }) =>
      teamHubData(
        client.api.PUT("/v0/web-search/settings", {
          body: { allow_provider_open: allowProviderOpen },
        }),
      ),
    onMutate: async () => {
      // Cancel any in-flight stale GETs across all tenants immediately so an
      // earlier response cannot race in and overwrite the deployment-wide toggle.
      await queryClient.cancelQueries({
        queryKey: webSearchBackendsQueryKeyPrefix,
      });
    },
    onSuccess: async (updated, variables) => {
      const nextAllow = Boolean(updated.allow_provider_open);
      // Cancel any GET started while PUT was in flight before syncing cache.
      await queryClient.cancelQueries({
        queryKey: webSearchBackendsQueryKeyPrefix,
      });
      // allow_provider_open is deployment-wide: sync every cached tenant entry
      // immediately so switching workspaces within staleTime never displays stale state.
      queryClient.setQueriesData<TeamHubWebSearchBackendList>(
        { queryKey: webSearchBackendsQueryKeyPrefix },
        (prev) => (prev ? { ...prev, allow_provider_open: nextAllow } : prev),
      );
      const stillOnOriginTenant =
        mountedRef.current && variables.targetTenantId === tenantIdRef.current;
      if (stillOnOriginTenant) {
        setPendingConfirmProviderOpen(false);
        setReadingRefreshFailed(false);
        const activeTenantKey = normalizeWebSearchTenantKey(
          variables.targetTenantId,
        );
        // Mark other cached tenants stale and immediately refetch any other
        // active tenant query (e.g. an uncached tenant whose initial GET was
        // cancelled above).
        await queryClient.invalidateQueries({
          queryKey: webSearchBackendsQueryKeyPrefix,
          predicate: (query) => {
            const tenantKey = tenantKeyFromWebSearchBackendsQueryKey(
              query.queryKey,
            );
            return tenantKey !== undefined && tenantKey !== activeTenantKey;
          },
          refetchType: "active",
        });
        const refreshed = await webSearch.refetch();
        if (
          refreshed.isError &&
          mountedRef.current &&
          variables.targetTenantId === tenantIdRef.current
        ) {
          setReadingRefreshFailed(true);
        }
      } else {
        await queryClient.invalidateQueries({
          queryKey: webSearchBackendsQueryKeyPrefix,
          refetchType: "active",
        });
      }
    },
    onSettled: () => {
      readingSaveInFlightRef.current = false;
    },
  });

  // Reset tenant-scoped draft state whenever the active workspace changes.
  useEffect(() => {
    tenantIdRef.current = tenantId;
    setOverrides({});
    setLocalSaved(false);
    setPendingConfirmProviderOpen(false);
    setReadingRefreshFailed(false);
    saveLocalSearch.reset();
    updateReadingSettings.reset();
    // Mutation reset handles are stable per hook instance; reset strictly on tenant switches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  const activeDraft: LocalSearchDraft | null = useMemo(() => {
    if (!serverDraft) return null;
    return {
      enabled: overrides.enabled ?? serverDraft.enabled,
      sources: overrides.sources ?? serverDraft.sources,
      freeSources: overrides.freeSources ?? serverDraft.freeSources,
      limit: overrides.limit ?? serverDraft.limit,
    };
  }, [overrides, serverDraft]);

  const localSearchPatch = useMemo<
    components["schemas"]["UpdateWebLocalSearchConfigRequest"]
  >(() => {
    if (!serverDraft) return {};
    const patch: components["schemas"]["UpdateWebLocalSearchConfigRequest"] =
      {};
    if (
      overrides.enabled !== undefined &&
      overrides.enabled !== serverDraft.enabled
    ) {
      patch.enabled = overrides.enabled;
    }
    if (
      overrides.sources !== undefined &&
      !sameMembers(overrides.sources, serverDraft.sources)
    ) {
      patch.sources = [...overrides.sources];
    }
    if (
      overrides.freeSources !== undefined &&
      !sameMembers(overrides.freeSources, serverDraft.freeSources)
    ) {
      patch.free_sources = [...overrides.freeSources];
    }
    if (
      overrides.limit !== undefined &&
      overrides.limit !== serverDraft.limit
    ) {
      patch.limit = overrides.limit;
    }
    return patch;
  }, [overrides, serverDraft]);

  const isDirty = Object.keys(localSearchPatch).length > 0;
  const localControlsDisabled =
    !canEditLocalSearch || saveLocalSearch.isPending;

  function updateSourcesOverride(nextSources: readonly WebLocalSearchEngine[]) {
    setOverrides((prev) => {
      if (serverDraft && sameMembers(nextSources, serverDraft.sources)) {
        const { sources: _cleared, ...rest } = prev;
        void _cleared;
        return rest;
      }
      return { ...prev, sources: nextSources };
    });
  }

  function updateFreeSourcesOverride(
    nextFreeSources: readonly WebFreeSearchSource[],
  ) {
    setOverrides((prev) => {
      if (
        serverDraft &&
        sameMembers(nextFreeSources, serverDraft.freeSources)
      ) {
        const { freeSources: _cleared, ...rest } = prev;
        void _cleared;
        return rest;
      }
      return { ...prev, freeSources: nextFreeSources };
    });
  }

  function toggleEngine(engine: WebLocalSearchEngine) {
    if (!activeDraft || !serverLocalSearch || localControlsDisabled) return;
    setLocalSaved(false);
    const exists = activeDraft.sources.includes(engine);
    if (exists) {
      // Backend enforces minItems: 1 for local browser engines.
      if (activeDraft.sources.length <= 1) return;
      updateSourcesOverride(
        activeDraft.sources.filter((item) => item !== engine),
      );
      return;
    }
    if (activeDraft.sources.length >= maxEngines) return;
    updateSourcesOverride([...activeDraft.sources, engine]);
  }

  function toggleFreeSource(source: WebFreeSearchSource) {
    if (!activeDraft || localControlsDisabled) return;
    setLocalSaved(false);
    const exists = activeDraft.freeSources.includes(source);
    updateFreeSourcesOverride(
      exists
        ? activeDraft.freeSources.filter((item) => item !== source)
        : [...activeDraft.freeSources, source],
    );
  }

  function submitAllowProviderOpen(nextAllow: boolean) {
    if (
      !canEditDeploymentReadingSetting ||
      readingSaveInFlightRef.current ||
      updateReadingSettings.isPending
    ) {
      return;
    }
    readingSaveInFlightRef.current = true;
    setReadingRefreshFailed(false);
    updateReadingSettings.mutate({
      allowProviderOpen: nextAllow,
      targetTenantId: tenantId,
    });
  }

  if (!permissionsError && !serverLocalSearch && !webSearch.data) {
    return null;
  }

  return (
    <div
      className={cn("flex flex-col gap-8", className)}
      data-testid="web-search-preferences-sections"
    >
      {permissionsError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs leading-5 text-(--app-status-warning-text)"
          data-testid="web-search-permissions-error-notice"
          role="alert"
        >
          <span>{t(tm.webSearchPermissionsErrorNotice)}</span>
          <Button
            onClick={() => {
              void enterpriseStatusQuery.refetch();
              void enterprisePolicyQuery.refetch();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : null}

      {serverLocalSearch && activeDraft ? (
        <SettingsSection
          actions={
            <Button
              data-testid="web-search-local-save-btn"
              disabled={
                !isDirty ||
                activeDraft.sources.length === 0 ||
                localControlsDisabled
              }
              loading={saveLocalSearch.isPending}
              onClick={() => {
                if (
                  !canEditLocalSearch ||
                  !isDirty ||
                  localSaveInFlightRef.current ||
                  saveLocalSearch.isPending
                ) {
                  return;
                }
                localSaveInFlightRef.current = true;
                setLocalSaved(false);
                saveLocalSearch.mutate({
                  patch: localSearchPatch,
                  targetTenantId: tenantId,
                });
              }}
              size="compact"
              tone="primary"
              type="button"
            >
              {saveLocalSearch.isPending
                ? t(tm.webSearchLocalSaving)
                : t(tm.webSearchLocalSave)}
            </Button>
          }
          description={t(tm.webSearchLocalDescription)}
          title={t(tm.webSearchLocalTitle)}
        >
          <SettingsCard>
            <SettingRow
              description={t(tm.webSearchLocalEnableDescription)}
              label={t(tm.webSearchLocalEnableLabel)}
            >
              <input
                aria-label={t(tm.webSearchLocalEnableLabel)}
                checked={activeDraft.enabled}
                className="agent-connector-switch"
                data-testid="web-search-local-enabled-toggle"
                disabled={localControlsDisabled}
                onChange={(event) => {
                  const nextEnabled = event.target.checked;
                  setLocalSaved(false);
                  setOverrides((prev) => {
                    if (serverDraft && nextEnabled === serverDraft.enabled) {
                      const { enabled: _cleared, ...rest } = prev;
                      void _cleared;
                      return rest;
                    }
                    return { ...prev, enabled: nextEnabled };
                  });
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>

            <div className="space-y-2.5 px-4 py-3.5">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t(tm.webSearchLocalEnginesLabel)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(tm.webSearchLocalEnginesHint, {
                    max: maxEngines,
                  })}
                </p>
              </div>
              <div
                aria-label={t(tm.webSearchLocalEnginesLabel)}
                className="flex flex-wrap gap-1.5"
                role="group"
              >
                {availableEngines.map((engine) => {
                  const selected = activeDraft.sources.includes(engine);
                  const lastSelected =
                    selected && activeDraft.sources.length <= 1;
                  return (
                    <button
                      aria-pressed={selected}
                      className={cn(
                        "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        selected
                          ? "border-foreground/85 bg-foreground text-background"
                          : "border-border bg-card text-muted-foreground hover:border-border-hover hover:bg-muted hover:text-foreground",
                        (lastSelected || localControlsDisabled) &&
                          "cursor-not-allowed opacity-85",
                      )}
                      data-testid={`web-search-engine-${engine}`}
                      disabled={!activeDraft.enabled || localControlsDisabled}
                      key={engine}
                      onClick={() => toggleEngine(engine)}
                      type="button"
                    >
                      {selected ? <Icon icon={Tick02Icon} size={12} /> : null}
                      <span>{formatEngineLabel(engine, t)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {availableFreeSources.length > 0 ? (
              <div className="space-y-2.5 px-4 py-3.5">
                <div>
                  <p className="text-sm font-medium text-foreground">
                    {t(tm.webSearchLocalFreeSourcesLabel)}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(tm.webSearchLocalFreeSourcesHint)}
                  </p>
                </div>
                <div
                  aria-label={t(tm.webSearchLocalFreeSourcesLabel)}
                  className="flex flex-wrap gap-1.5"
                  role="group"
                >
                  {availableFreeSources.map((source) => {
                    const selected = activeDraft.freeSources.includes(source);
                    return (
                      <button
                        aria-pressed={selected}
                        className={cn(
                          "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                          selected
                            ? "border-foreground/85 bg-foreground text-background"
                            : "border-border bg-card text-muted-foreground hover:border-border-hover hover:bg-muted hover:text-foreground",
                        )}
                        data-testid={`web-search-free-${source}`}
                        disabled={!activeDraft.enabled || localControlsDisabled}
                        key={source}
                        onClick={() => toggleFreeSource(source)}
                        type="button"
                      >
                        {selected ? <Icon icon={Tick02Icon} size={12} /> : null}
                        <span>{formatFreeSourceLabel(source, t)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <SettingRow
              description={t(tm.webSearchLocalLimitDescription)}
              label={t(tm.webSearchLocalLimitLabel)}
            >
              <Select
                align="right"
                aria-label={t(tm.webSearchLocalLimitLabel)}
                disabled={!activeDraft.enabled || localControlsDisabled}
                onValueChange={(raw) => {
                  const parsed = Number.parseInt(raw, 10);
                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 20) {
                    setLocalSaved(false);
                    setOverrides((prev) => {
                      if (serverDraft && parsed === serverDraft.limit) {
                        const { limit: _cleared, ...rest } = prev;
                        void _cleared;
                        return rest;
                      }
                      return { ...prev, limit: parsed };
                    });
                  }
                }}
                value={String(activeDraft.limit)}
                variant="pill"
              >
                {LIMIT_CHOICES.map((limit) => (
                  <SelectItem key={limit} value={String(limit)}>
                    {String(limit)}
                  </SelectItem>
                ))}
              </Select>
            </SettingRow>
          </SettingsCard>

          {permissionsSettled && !canEditLocalSearch ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="web-search-local-readonly-hint"
              role="status"
            >
              {t(tm.webSearchLocalReadOnlyHint)}
            </p>
          ) : null}
          {localSaved ? (
            <p
              className="flex items-center gap-1.5 text-xs text-app-success"
              role="status"
            >
              <Icon icon={Tick02Icon} size={14} />
              <span>{t(tm.webSearchLocalSaved)}</span>
            </p>
          ) : null}
          {saveLocalSearch.isError ? (
            <p className="text-xs text-app-danger" role="alert">
              {t(tm.webSearchLocalSaveFailed)}
            </p>
          ) : null}
        </SettingsSection>
      ) : null}

      {webSearch.data ? (
        <SettingsSection
          description={t(tm.webSearchReadingDescription)}
          title={t(tm.webSearchReadingTitle)}
        >
          <SettingsCard>
            <SettingRow
              description={t(tm.webSearchAllowProviderOpenDescription)}
              footer={
                <>
                  {permissionsSettled && !canEditDeploymentReadingSetting ? (
                    <p
                      className="mt-2 text-xs text-muted-foreground"
                      data-testid="web-search-reading-readonly-hint"
                      role="status"
                    >
                      {t(tm.webSearchAllowProviderOpenReadOnlyHint)}
                    </p>
                  ) : null}
                  {updateReadingSettings.isError ? (
                    <p className="mt-2 text-xs text-app-danger" role="alert">
                      {updateReadingSettings.error instanceof Error
                        ? updateReadingSettings.error.message
                        : t(tm.webSearchReadingSaveFailed)}
                    </p>
                  ) : null}
                  {readingRefreshFailed ? (
                    <div
                      className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-(--app-status-warning-text)"
                      data-testid="web-search-reading-refresh-error"
                      role="status"
                    >
                      <span>{t(tm.webSearchReadingRefreshFailed)}</span>
                      <Button
                        onClick={() => {
                          setReadingRefreshFailed(false);
                          void queryClient.refetchQueries({
                            queryKey: tenantBackendsKey,
                          });
                        }}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={RefreshIcon} size={13} />
                        {t(commonMessages.retry)}
                      </Button>
                    </div>
                  ) : null}
                </>
              }
              label={t(tm.webSearchAllowProviderOpenLabel)}
            >
              <input
                aria-label={t(tm.webSearchAllowProviderOpenLabel)}
                checked={Boolean(webSearch.data.allow_provider_open)}
                className="agent-connector-switch"
                data-testid="web-search-allow-provider-open-toggle"
                data-voice-risk="confirm"
                disabled={
                  !canEditDeploymentReadingSetting ||
                  updateReadingSettings.isPending
                }
                onChange={(event) => {
                  if (!canEditDeploymentReadingSetting) return;
                  const wantEnable = event.target.checked;
                  if (wantEnable) {
                    updateReadingSettings.reset();
                    setPendingConfirmProviderOpen(true);
                    return;
                  }
                  submitAllowProviderOpen(false);
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {pendingConfirmProviderOpen ? (
        <ConfirmDialog
          confirmDisabled={!canEditDeploymentReadingSetting}
          confirmLabel={t(tm.webSearchAllowProviderOpenConfirmAction)}
          confirmTone="primary"
          description={t(tm.webSearchAllowProviderOpenConfirmDescription)}
          error={
            !canEditDeploymentReadingSetting
              ? permissionsError
                ? t(tm.webSearchPermissionsErrorNotice)
                : t(tm.webSearchAllowProviderOpenReadOnlyHint)
              : updateReadingSettings.isError
                ? updateReadingSettings.error instanceof Error
                  ? updateReadingSettings.error.message
                  : t(tm.webSearchReadingSaveFailed)
                : null
          }
          onCancel={() => {
            if (!updateReadingSettings.isPending) {
              updateReadingSettings.reset();
              setPendingConfirmProviderOpen(false);
            }
          }}
          onConfirm={() => submitAllowProviderOpen(true)}
          pending={updateReadingSettings.isPending}
          title={t(tm.webSearchAllowProviderOpenConfirmTitle)}
        />
      ) : null}
    </div>
  );
}
