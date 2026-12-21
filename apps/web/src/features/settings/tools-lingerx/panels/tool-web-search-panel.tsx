import "@/app/library-surface.css";
import { Tick02Icon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { WebSearchSection } from "@/features/apps/web-search-connectors";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  shownWebSearchBackends,
  webSearchBackendsQueryOptions,
  webSearchQueryKey,
} from "@/features/web-search/web-search-backends";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { settingsToolsMessages as tm } from "../settings-tools.messages";
import { ToolPanelShell } from "./tool-panel-shell";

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

const LIMIT_CHOICES = [5, 10, 15, 20] as const;

interface LocalSearchDraft {
  readonly enabled: boolean;
  readonly sources: readonly WebLocalSearchEngine[];
  readonly freeSources: readonly WebFreeSearchSource[];
  readonly limit: number;
}

function sameList<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]);
}

function normalizeLocalSearchDraft(
  config: WebLocalSearchConfig,
): LocalSearchDraft {
  return {
    enabled: Boolean(config.enabled),
    sources: Array.isArray(config.sources) ? config.sources : [],
    freeSources: Array.isArray(config.free_sources) ? config.free_sources : [],
    limit:
      typeof config.limit === "number" && Number.isFinite(config.limit)
        ? Math.min(20, Math.max(1, Math.round(config.limit)))
        : 10,
  };
}

export function ToolWebSearchPanel() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = useParams().tenantId;

  const webSearch = useQuery(webSearchBackendsQueryOptions(client));
  const rawBackends = webSearch.data?.backends;
  const shownBackends = useMemo(() => {
    const allBackends = Array.isArray(rawBackends)
      ? rawBackends.filter(Boolean)
      : [];
    return shownWebSearchBackends(allBackends);
  }, [rawBackends]);

  const serverLocalSearch = webSearch.data?.local_search;
  const serverDraft = useMemo(
    () =>
      serverLocalSearch ? normalizeLocalSearchDraft(serverLocalSearch) : null,
    [serverLocalSearch],
  );

  const [draft, setDraft] = useState<LocalSearchDraft | null>(null);
  const [localSaved, setLocalSaved] = useState(false);
  const localSaveInFlightRef = useRef(false);
  const readingSaveInFlightRef = useRef(false);

  useEffect(() => {
    if (serverDraft && !draft) {
      setDraft(serverDraft);
    }
  }, [draft, serverDraft]);

  const activeDraft = draft ?? serverDraft;
  const isDirty = Boolean(
    activeDraft &&
    serverDraft &&
    (activeDraft.enabled !== serverDraft.enabled ||
      activeDraft.limit !== serverDraft.limit ||
      !sameList(activeDraft.sources, serverDraft.sources) ||
      !sameList(activeDraft.freeSources, serverDraft.freeSources)),
  );

  const saveLocalSearch = useMutation({
    mutationFn: (next: LocalSearchDraft) =>
      teamHubData(
        client.api.PUT("/v0/web-search/local-search", {
          params: tenantId ? { query: { tenant_id: tenantId } } : undefined,
          body: {
            enabled: next.enabled,
            sources: [...next.sources],
            free_sources: [...next.freeSources],
            limit: next.limit,
          },
        }),
      ),
    onSuccess: async (updated) => {
      setDraft(normalizeLocalSearchDraft(updated));
      setLocalSaved(true);
      await queryClient.invalidateQueries({ queryKey: webSearchQueryKey });
    },
    onSettled: () => {
      localSaveInFlightRef.current = false;
    },
  });

  const updateReadingSettings = useMutation({
    mutationFn: (allowProviderOpen: boolean) =>
      teamHubData(
        client.api.PUT("/v0/web-search/settings", {
          body: { allow_provider_open: allowProviderOpen },
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: webSearchQueryKey });
    },
    onSettled: () => {
      readingSaveInFlightRef.current = false;
    },
  });

  function toggleEngine(engine: WebLocalSearchEngine) {
    if (!activeDraft || !serverLocalSearch) return;
    setLocalSaved(false);
    const exists = activeDraft.sources.includes(engine);
    if (exists) {
      // Backend enforces minItems: 1 for local browser engines.
      if (activeDraft.sources.length <= 1) return;
      setDraft({
        ...activeDraft,
        sources: activeDraft.sources.filter((item) => item !== engine),
      });
      return;
    }
    if (activeDraft.sources.length >= serverLocalSearch.max_engines) return;
    setDraft({
      ...activeDraft,
      sources: [...activeDraft.sources, engine],
    });
  }

  function toggleFreeSource(source: WebFreeSearchSource) {
    if (!activeDraft) return;
    setLocalSaved(false);
    const exists = activeDraft.freeSources.includes(source);
    setDraft({
      ...activeDraft,
      freeSources: exists
        ? activeDraft.freeSources.filter((item) => item !== source)
        : [...activeDraft.freeSources, source],
    });
  }

  const limitOptions = useMemo(() => {
    const set = new Set<number>(LIMIT_CHOICES);
    if (activeDraft) set.add(activeDraft.limit);
    return [...set].sort((a, b) => a - b);
  }, [activeDraft]);

  return (
    <ToolPanelShell
      description={t(tm.toolWebSearchDescription)}
      testId="tool-panel-web-search"
      title={t(tm.toolWebSearch)}
    >
      <SettingsSection
        description={t(tm.webSearchProvidersDescription)}
        title={t(tm.webSearchProvidersTitle)}
      >
        <SettingsCard className="p-2" divided={false}>
          <WebSearchSection
            backends={shownBackends}
            heading={false}
            list={webSearch}
          />
        </SettingsCard>
      </SettingsSection>

      {serverLocalSearch && activeDraft ? (
        <SettingsSection
          actions={
            <Button
              data-testid="web-search-local-save-btn"
              disabled={
                !isDirty ||
                activeDraft.sources.length === 0 ||
                saveLocalSearch.isPending
              }
              loading={saveLocalSearch.isPending}
              onClick={() => {
                if (localSaveInFlightRef.current || saveLocalSearch.isPending) {
                  return;
                }
                localSaveInFlightRef.current = true;
                setLocalSaved(false);
                saveLocalSearch.mutate(activeDraft);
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
                onChange={(event) => {
                  setLocalSaved(false);
                  setDraft({ ...activeDraft, enabled: event.target.checked });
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
                    max: serverLocalSearch.max_engines,
                  })}
                </p>
              </div>
              <div
                aria-label={t(tm.webSearchLocalEnginesLabel)}
                className="flex flex-wrap gap-1.5"
                role="group"
              >
                {serverLocalSearch.available_engines.map((engine) => {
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
                        lastSelected && "cursor-not-allowed opacity-85",
                      )}
                      data-testid={`web-search-engine-${engine}`}
                      disabled={!activeDraft.enabled}
                      key={engine}
                      onClick={() => toggleEngine(engine)}
                      type="button"
                    >
                      {selected ? <Icon icon={Tick02Icon} size={12} /> : null}
                      <span>{t(ENGINE_LABELS[engine])}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {serverLocalSearch.available_free_sources.length > 0 ? (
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
                  {serverLocalSearch.available_free_sources.map((source) => {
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
                        disabled={!activeDraft.enabled}
                        key={source}
                        onClick={() => toggleFreeSource(source)}
                        type="button"
                      >
                        {selected ? <Icon icon={Tick02Icon} size={12} /> : null}
                        <span>{t(FREE_SOURCE_LABELS[source])}</span>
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
                disabled={!activeDraft.enabled}
                onValueChange={(raw) => {
                  const parsed = Number.parseInt(raw, 10);
                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 20) {
                    setLocalSaved(false);
                    setDraft({ ...activeDraft, limit: parsed });
                  }
                }}
                value={String(activeDraft.limit)}
                variant="pill"
              >
                {limitOptions.map((limit) => (
                  <SelectItem key={limit} value={String(limit)}>
                    {String(limit)}
                  </SelectItem>
                ))}
              </Select>
            </SettingRow>
          </SettingsCard>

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
                updateReadingSettings.isError ? (
                  <p className="mt-2 text-xs text-app-danger" role="alert">
                    {t(tm.webSearchReadingSaveFailed)}
                  </p>
                ) : null
              }
              label={t(tm.webSearchAllowProviderOpenLabel)}
            >
              <input
                aria-label={t(tm.webSearchAllowProviderOpenLabel)}
                checked={Boolean(webSearch.data.allow_provider_open)}
                className="agent-connector-switch"
                data-testid="web-search-allow-provider-open-toggle"
                disabled={updateReadingSettings.isPending}
                onChange={(event) => {
                  if (
                    readingSaveInFlightRef.current ||
                    updateReadingSettings.isPending
                  ) {
                    return;
                  }
                  readingSaveInFlightRef.current = true;
                  updateReadingSettings.mutate(event.target.checked);
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </ToolPanelShell>
  );
}
