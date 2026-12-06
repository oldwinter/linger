import {
  Cancel01Icon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";

import { agentLookAroundMessages as m } from "./agent-look-around.messages";

type LookAroundConfig = components["schemas"]["AgentLookAroundConfig"];
type LookAroundCadencePreset = components["schemas"]["LookAroundCadencePreset"];
type LookAroundLastStatus = components["schemas"]["LookAroundLastStatus"];
type LookAroundSuggestion = components["schemas"]["AgentLookAroundSuggestion"];
type LookAroundSuggestionCategory =
  components["schemas"]["LookAroundSuggestionCategory"];
type LookAroundSuggestionPriority =
  components["schemas"]["LookAroundSuggestionPriority"];
type LookAroundSuggestionStatus =
  components["schemas"]["LookAroundSuggestionStatus"];
type SuggestionStatusFilter =
  | "open"
  | "snoozed"
  | "promoted"
  | "dismissed"
  | "all";

interface ConfigDraft {
  cadencePreset: LookAroundCadencePreset;
  intervalHours: string;
  activeHoursStart: string;
  activeHoursEnd: string;
  timezone: string;
  maxDurationSec: string;
  scopeReposText: string;
  scopeChannelsText: string;
}

const STATUS_FILTERS: readonly (readonly [
  SuggestionStatusFilter,
  Message<string>,
])[] = [
  ["open", m.filterOpen],
  ["snoozed", m.filterSnoozed],
  ["promoted", m.filterPromoted],
  ["dismissed", m.filterDismissed],
  ["all", m.filterAll],
];

const LAST_STATUS_LABELS: Record<LookAroundLastStatus, Message<string>> = {
  idle: m.statusIdle,
  queued: m.statusQueued,
  running: m.statusRunning,
  succeeded: m.statusSucceeded,
  failed: m.statusFailed,
  auto_disabled: m.statusAutoDisabled,
};

const PRIORITY_LABELS: Record<LookAroundSuggestionPriority, Message<string>> = {
  low: m.priorityLow,
  medium: m.priorityMedium,
  high: m.priorityHigh,
  urgent: m.priorityUrgent,
};

const CATEGORY_LABELS: Record<LookAroundSuggestionCategory, Message<string>> = {
  pr_review: m.categoryPrReview,
  ci_failure: m.categoryCiFailure,
  issue_triage: m.categoryIssueTriage,
  stale_branch: m.categoryStaleBranch,
  code_health: m.categoryCodeHealth,
  channel_followup: m.categoryChannelFollowup,
  general: m.categoryGeneral,
};

const SUGGESTION_STATUS_LABELS: Record<
  LookAroundSuggestionStatus,
  Message<string>
> = {
  open: m.suggestionStatusOpen,
  snoozed: m.suggestionStatusSnoozed,
  promoted: m.suggestionStatusPromoted,
  dismissed: m.suggestionStatusDismissed,
};

export function agentLookAroundConfigQueryKey(
  tenantId: string,
  agentId: string,
) {
  return ["agent-look-around-config", tenantId, agentId] as const;
}

export function agentLookAroundSuggestionsQueryKey(
  tenantId: string,
  agentId: string,
  status: SuggestionStatusFilter,
) {
  return ["agent-look-around-suggestions", tenantId, agentId, status] as const;
}

function draftFromConfig(config: LookAroundConfig): ConfigDraft {
  return {
    cadencePreset: config.cadence_preset,
    intervalHours: String(config.interval_hours),
    activeHoursStart: String(config.active_hours_start),
    activeHoursEnd: String(config.active_hours_end),
    timezone: config.timezone,
    maxDurationSec: String(config.max_duration_sec),
    scopeReposText: config.scope_repos.join(", "),
    scopeChannelsText: config.scope_channels.join(", "),
  };
}

function splitCommaList(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isSafeExternalUrl(raw?: string): raw is string {
  if (!raw) return false;
  return raw.startsWith("https://") || raw.startsWith("http://");
}

function formatShortTimestamp(iso?: string, locale?: string): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function lastStatusToneClass(status: LookAroundLastStatus): string {
  switch (status) {
    case "succeeded":
      return "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]";
    case "failed":
    case "auto_disabled":
      return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
    case "running":
    case "queued":
      return "bg-primary/10 text-primary";
    default:
      return "bg-sidebar-muted text-muted-foreground";
  }
}

function priorityToneClass(priority: LookAroundSuggestionPriority): string {
  switch (priority) {
    case "urgent":
      return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
    case "high":
      return "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]";
    case "medium":
      return "bg-primary/10 text-primary";
    default:
      return "bg-sidebar-muted text-muted-foreground";
  }
}

export function AgentLookAroundSection({
  tenantId,
  agentId,
}: {
  tenantId: string;
  agentId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { language, t } = useTranslation();
  const timestampLocale = formatLocale(language);
  const formId = useId();
  const [statusFilter, setStatusFilter] =
    useState<SuggestionStatusFilter>("open");
  const [draftOverride, setDraftOverride] = useState<ConfigDraft | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [promotedNumbers, setPromotedNumbers] = useState<
    Record<string, number>
  >({});

  const configKey = agentLookAroundConfigQueryKey(tenantId, agentId);
  const suggestionsKey = agentLookAroundSuggestionsQueryKey(
    tenantId,
    agentId,
    statusFilter,
  );

  const configQuery = useQuery({
    queryKey: configKey,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/look-around", {
          params: { path: { tenantId, agentId } },
        }),
      ),
  });

  const suggestionsQuery = useQuery({
    queryKey: suggestionsKey,
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
          {
            params: {
              path: { tenantId, agentId },
              query: { status: statusFilter },
            },
          },
        ),
      ),
  });

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: configKey }),
      queryClient.invalidateQueries({
        queryKey: ["agent-look-around-suggestions", tenantId, agentId],
      }),
    ]);
  };

  const updateConfigMutation = useMutation({
    mutationFn: (
      body: components["schemas"]["AgentLookAroundConfigUpdateRequest"],
    ) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
          {
            params: { path: { tenantId, agentId } },
            body,
          },
        ),
      ),
    onSuccess: async (updated) => {
      queryClient.setQueryData(configKey, updated);
      setDraftOverride(null);
      setActionError(null);
      setNotice(t(m.savedNotice));
      await queryClient.invalidateQueries({ queryKey: configKey });
    },
    onError: (err) => {
      setNotice(null);
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t(m.saveError),
      );
    },
  });

  const triggerRunMutation = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
          {
            params: { path: { tenantId, agentId } },
          },
        ),
      ),
    onSuccess: async (receipt) => {
      queryClient.setQueryData(configKey, receipt.config);
      setActionError(null);
      setNotice(t(m.runDispatched));
      await invalidateAll();
    },
    onError: (err) => {
      setNotice(null);
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t(m.runFailed),
      );
    },
  });

  const promoteMutation = useMutation({
    mutationFn: (suggestionId: string) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
          {
            params: { path: { tenantId, agentId, suggestionId } },
          },
        ),
      ),
    onSuccess: async (result) => {
      setPromotedNumbers((prev) => ({
        ...prev,
        [result.suggestion.id]: result.work_item_number,
      }));
      setActionError(null);
      await invalidateAll();
    },
    onError: (err) => {
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t(m.actionFailed),
      );
    },
  });

  const snoozeMutation = useMutation({
    mutationFn: (suggestionId: string) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/snooze",
          {
            params: { path: { tenantId, agentId, suggestionId } },
            body: { duration_hours: 24 },
          },
        ),
      ),
    onSuccess: async () => {
      setActionError(null);
      await invalidateAll();
    },
    onError: (err) => {
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t(m.actionFailed),
      );
    },
  });

  const dismissMutation = useMutation({
    mutationFn: (suggestionId: string) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
          {
            params: { path: { tenantId, agentId, suggestionId } },
          },
        ),
      ),
    onSuccess: async () => {
      setActionError(null);
      await invalidateAll();
    },
    onError: (err) => {
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t(m.actionFailed),
      );
    },
  });

  const config = configQuery.data;
  const draft: ConfigDraft | null = config
    ? (draftOverride ?? draftFromConfig(config))
    : null;

  function patchDraft(patch: Partial<ConfigDraft>) {
    if (!draft) return;
    setDraftOverride({ ...draft, ...patch });
    setNotice(null);
    setActionError(null);
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const intervalHours = Number.parseInt(draft.intervalHours, 10);
    const activeHoursStart = Number.parseInt(draft.activeHoursStart, 10);
    const activeHoursEnd = Number.parseInt(draft.activeHoursEnd, 10);
    const maxDurationSec = Number.parseInt(draft.maxDurationSec, 10);

    if (
      Number.isFinite(activeHoursStart) &&
      Number.isFinite(activeHoursEnd) &&
      activeHoursStart >= activeHoursEnd
    ) {
      setNotice(null);
      setActionError(t(m.windowRangeError));
      return;
    }

    updateConfigMutation.mutate({
      cadence_preset: draft.cadencePreset,
      ...(Number.isFinite(intervalHours)
        ? { interval_hours: intervalHours }
        : {}),
      ...(Number.isFinite(activeHoursStart)
        ? { active_hours_start: activeHoursStart }
        : {}),
      ...(Number.isFinite(activeHoursEnd)
        ? { active_hours_end: activeHoursEnd }
        : {}),
      timezone: draft.timezone.trim() || "UTC",
      ...(Number.isFinite(maxDurationSec)
        ? { max_duration_sec: maxDurationSec }
        : {}),
      scope_repos: splitCommaList(draft.scopeReposText),
      scope_channels: splitCommaList(draft.scopeChannelsText),
    });
  }

  const suggestionList = suggestionsQuery.data;
  const items = suggestionList?.items ?? [];
  const featuredLimit =
    suggestionList?.featured_suggestions_limit ??
    config?.featured_suggestions_limit ??
    3;

  let openOrdinal = 0;

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="flex flex-col gap-4 px-1.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 px-1.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <Icon icon={Search01Icon} size={15} />
              <span>{t(m.sectionTitle)}</span>
            </h3>
            <span className="rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-success-text)]">
              {t(m.readOnlyBadge)}
            </span>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t(m.sectionDescription)}
          </p>
        </div>
        <Button
          disabled={
            triggerRunMutation.isPending ||
            configQuery.isLoading ||
            config?.last_status === "running"
          }
          onClick={() => triggerRunMutation.mutate()}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={RefreshIcon} size={14} />
          <span>
            {triggerRunMutation.isPending ? t(m.runningNow) : t(m.runNow)}
          </span>
        </Button>
      </div>

      {configQuery.isLoading ? (
        <p className="px-2 py-3 text-xs text-muted-foreground" role="status">
          {t(m.loading)}
        </p>
      ) : configQuery.isError || !config || !draft ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-danger/30 bg-app-danger/8 px-3 py-2 text-xs text-app-danger"
          role="alert"
        >
          <span>{t(m.loadError)}</span>
          <Button
            onClick={() => void configQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <>
          {config.last_status === "auto_disabled" ||
          config.auto_disabled_reason ? (
            <div
              className="rounded-lg border border-app-danger/30 bg-app-danger/10 px-3 py-2.5 text-xs text-app-danger"
              role="alert"
            >
              <p className="font-medium">{t(m.autoDisabledBanner)}</p>
              {config.auto_disabled_reason ? (
                <p className="mt-0.5 opacity-90">
                  {config.auto_disabled_reason}
                </p>
              ) : null}
            </div>
          ) : config.consecutive_failures > 0 ? (
            <div
              className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-[var(--app-status-warning-text)]"
              role="status"
            >
              {t(m.consecutiveFailuresWarning, {
                count: config.consecutive_failures,
              })}
            </div>
          ) : null}

          <SettingsGroup>
            <SettingsRow>
              <SettingsRowText
                description={t(m.enabledHint)}
                title={t(m.enabledLabel)}
              />
              <button
                aria-checked={config.enabled}
                aria-label={t(m.toggleLabel)}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  config.enabled
                    ? "border-primary bg-primary"
                    : "border-app-border-interactive bg-muted"
                }`}
                disabled={updateConfigMutation.isPending}
                onClick={() =>
                  updateConfigMutation.mutate({ enabled: !config.enabled })
                }
                role="switch"
                type="button"
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full shadow-xs transition-transform ${
                    config.enabled
                      ? "translate-x-4 bg-primary-foreground"
                      : "translate-x-0.5 bg-foreground/75"
                  }`}
                />
              </button>
            </SettingsRow>
            <SettingsRow>
              <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium text-foreground">
                    {t(m.statusLabel)}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${lastStatusToneClass(config.last_status)}`}
                  >
                    {t(LAST_STATUS_LABELS[config.last_status])}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                  {config.last_run_at ? (
                    <span>
                      {t(m.lastRunAt, {
                        time: formatShortTimestamp(
                          config.last_run_at,
                          timestampLocale,
                        ),
                      })}
                    </span>
                  ) : null}
                  {config.next_run_at ? (
                    <span>
                      {t(m.nextRunAt, {
                        time: formatShortTimestamp(
                          config.next_run_at,
                          timestampLocale,
                        ),
                      })}
                    </span>
                  ) : null}
                </div>
              </div>
            </SettingsRow>
          </SettingsGroup>

          <form
            className="flex flex-col gap-3 rounded-xl border border-border/70 bg-background/60 p-3"
            onSubmit={handleSave}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.cadenceLabel)}
                </span>
                <select
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-preset`}
                  onChange={(event) =>
                    patchDraft({
                      cadencePreset: event.target
                        .value as LookAroundCadencePreset,
                    })
                  }
                  value={draft.cadencePreset}
                >
                  <option value="weekdays_4h">{t(m.presetWeekdays4h)}</option>
                  <option value="daily">{t(m.presetDaily)}</option>
                  <option value="custom_hours">{t(m.presetCustomHours)}</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.timezoneLabel)}
                </span>
                <input
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-timezone`}
                  onChange={(event) =>
                    patchDraft({ timezone: event.target.value })
                  }
                  type="text"
                  value={draft.timezone}
                />
              </label>

              {draft.cadencePreset === "custom_hours" ? (
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t(m.intervalHoursLabel)}
                  </span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    max={168}
                    min={1}
                    onChange={(event) =>
                      patchDraft({ intervalHours: event.target.value })
                    }
                    type="number"
                    value={draft.intervalHours}
                  />
                </label>
              ) : null}

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.maxDurationLabel)}
                </span>
                <input
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  max={1800}
                  min={60}
                  onChange={(event) =>
                    patchDraft({ maxDurationSec: event.target.value })
                  }
                  type="number"
                  value={draft.maxDurationSec}
                />
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.windowStartLabel)}
                </span>
                <input
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  max={23}
                  min={0}
                  onChange={(event) =>
                    patchDraft({ activeHoursStart: event.target.value })
                  }
                  type="number"
                  value={draft.activeHoursStart}
                />
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.windowEndLabel)}
                </span>
                <input
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  max={24}
                  min={1}
                  onChange={(event) =>
                    patchDraft({ activeHoursEnd: event.target.value })
                  }
                  type="number"
                  value={draft.activeHoursEnd}
                />
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.scopeReposLabel)}
                </span>
                <input
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onChange={(event) =>
                    patchDraft({ scopeReposText: event.target.value })
                  }
                  placeholder={t(m.scopeReposPlaceholder)}
                  type="text"
                  value={draft.scopeReposText}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.scopeChannelsLabel)}
                </span>
                <input
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onChange={(event) =>
                    patchDraft({ scopeChannelsText: event.target.value })
                  }
                  placeholder={t(m.scopeChannelsPlaceholder)}
                  type="text"
                  value={draft.scopeChannelsText}
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="min-h-4 text-xs">
                {notice ? (
                  <span
                    className="text-[var(--app-status-success-text)]"
                    role="status"
                  >
                    {notice}
                  </span>
                ) : actionError ? (
                  <span className="text-app-danger" role="alert">
                    {actionError}
                  </span>
                ) : null}
              </div>
              <Button
                disabled={updateConfigMutation.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {updateConfigMutation.isPending
                  ? t(m.savingSettings)
                  : t(m.saveSettings)}
              </Button>
            </div>
          </form>
        </>
      )}

      <div className="flex flex-col gap-2.5 pt-1">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1.5">
          <div className="flex items-center gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t(m.suggestionsTitle)}
            </h4>
            {suggestionList ? (
              <span className="rounded-full bg-sidebar-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                {t(m.suggestionsCapacity, {
                  active: suggestionList.active_count,
                  max: suggestionList.max_active_suggestions,
                })}
              </span>
            ) : null}
          </div>
          <div
            aria-label={t(m.filterGroupLabel)}
            className="flex flex-wrap gap-1"
            role="group"
          >
            {STATUS_FILTERS.map(([key, label]) => (
              <button
                aria-pressed={statusFilter === key}
                key={key}
                className={`min-h-7 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  statusFilter === key
                    ? "bg-foreground text-background"
                    : "bg-sidebar-muted/70 text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setStatusFilter(key)}
                type="button"
              >
                {t(label)}
              </button>
            ))}
          </div>
        </div>

        {suggestionsQuery.isLoading ? (
          <p className="px-2 py-3 text-xs text-muted-foreground" role="status">
            {t(m.suggestionsLoading)}
          </p>
        ) : suggestionsQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-danger/30 bg-app-danger/8 px-3 py-2 text-xs text-app-danger"
            role="alert"
          >
            <span>{t(m.suggestionsLoadError)}</span>
            <Button
              onClick={() => void suggestionsQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p
            className="rounded-xl border border-dashed border-border/80 px-4 py-6 text-center text-xs text-muted-foreground"
            role="status"
          >
            {t(m.suggestionsEmpty)}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {items.map((item: LookAroundSuggestion) => {
              const isFeatured =
                item.status === "open" && openOrdinal < featuredLimit;
              if (item.status === "open") {
                openOrdinal += 1;
              }
              const busy =
                (promoteMutation.isPending &&
                  promoteMutation.variables === item.id) ||
                (snoozeMutation.isPending &&
                  snoozeMutation.variables === item.id) ||
                (dismissMutation.isPending &&
                  dismissMutation.variables === item.id);
              const workItemNumber = promotedNumbers[item.id];
              return (
                <li
                  key={item.id}
                  className="flex flex-col gap-2 rounded-xl border border-border/70 bg-background/70 p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${priorityToneClass(item.priority)}`}
                        >
                          {t(PRIORITY_LABELS[item.priority])}
                        </span>
                        <span className="rounded-full bg-sidebar-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {t(CATEGORY_LABELS[item.category])}
                        </span>
                        {isFeatured ? (
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                            {t(m.featuredBadge)}
                          </span>
                        ) : null}
                        {item.status !== "open" ? (
                          <span className="rounded-full bg-sidebar-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                            {t(SUGGESTION_STATUS_LABELS[item.status])}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1.5 text-sm font-medium text-foreground">
                        {item.title}
                      </p>
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                        {item.summary}
                      </p>
                      {item.rationale ? (
                        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground/90">
                          {item.rationale}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {isSafeExternalUrl(item.source_url) ? (
                        <a
                          className="font-medium text-primary underline-offset-2 hover:underline"
                          href={item.source_url}
                          rel="noopener noreferrer"
                          target="_blank"
                        >
                          {t(m.openSource)}
                        </a>
                      ) : null}
                      {item.status === "snoozed" && item.snoozed_until ? (
                        <span>
                          {t(m.snoozedUntil, {
                            time: formatShortTimestamp(
                              item.snoozed_until,
                              timestampLocale,
                            ),
                          })}
                        </span>
                      ) : null}
                      {item.status === "promoted" &&
                      item.promoted_work_item_id ? (
                        <span className="rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 font-medium text-[var(--app-status-success-text)]">
                          {workItemNumber
                            ? t(m.promotedLink, { number: workItemNumber })
                            : t(m.promotedIdBadge, {
                                id: item.promoted_work_item_id,
                              })}
                        </span>
                      ) : null}
                    </div>

                    {item.status === "open" || item.status === "snoozed" ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          disabled={busy}
                          onClick={() => promoteMutation.mutate(item.id)}
                          size="compact"
                          tone="primary"
                          type="button"
                        >
                          <Icon icon={PlusSignIcon} size={13} />
                          <span>
                            {promoteMutation.isPending &&
                            promoteMutation.variables === item.id
                              ? t(m.promotingButton)
                              : t(m.promoteButton)}
                          </span>
                        </Button>
                        <Button
                          disabled={busy}
                          onClick={() => snoozeMutation.mutate(item.id)}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          {t(m.snoozeButton)}
                        </Button>
                        <Button
                          data-voice-close=""
                          disabled={busy}
                          onClick={() => dismissMutation.mutate(item.id)}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          <Icon icon={Cancel01Icon} size={13} />
                          <span>{t(m.dismissButton)}</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
