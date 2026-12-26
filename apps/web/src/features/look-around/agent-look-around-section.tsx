import {
  Cancel01Icon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";

import {
  AGENT_INFO_CARD_SURFACE_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
} from "@/features/rooms/task-sidebar/right-sidebar-layout";

import { agentLookAroundMessages as m } from "./agent-look-around.messages";
import {
  CATEGORY_LABELS,
  DISMISS_UNDO_SECONDS,
  draftFromConfig,
  FOCUS_PROMPT_MAX_LENGTH,
  formatShortTimestamp,
  isRecord,
  isSafeExternalUrl,
  LAST_STATUS_LABELS,
  parseStrictIntegerInRange,
  PRIORITY_LABELS,
  resolveEnumLabel,
  splitCommaList,
  STATUS_FILTERS,
  SUGGESTION_STATUS_LABELS,
  type ConfigDraft,
  type ConfigFieldErrors,
  type LookAroundCadencePreset,
  type LookAroundLastStatus,
  type LookAroundSuggestion,
  type LookAroundSuggestionPriority,
  type SuggestionStatusFilter,
} from "./agent-look-around-utils";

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

export function AgentLookAroundSection({
  tenantId,
  agentId,
  canEdit = true,
}: {
  tenantId: string;
  agentId: string;
  canEdit?: boolean;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { language, t } = useTranslation();
  const timestampLocale = formatLocale(language);
  const inRouter = useInRouterContext();
  const formId = useId();
  const [statusFilter, setStatusFilter] =
    useState<SuggestionStatusFilter>("open");
  const [draftOverride, setDraftOverride] = useState<ConfigDraft | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ConfigFieldErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDismiss, setPendingDismiss] = useState<{
    item: LookAroundSuggestion;
    secondsLeft: number;
  } | null>(null);
  const [promotedNumbers, setPromotedNumbers] = useState<
    Record<string, number>
  >({});
  const updateConfigLockRef = useRef(false);
  const triggerRunLockRef = useRef(false);
  const inFlightSuggestionIdsRef = useRef<Set<string>>(new Set());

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
      setFieldErrors({});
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
    onSettled: () => {
      updateConfigLockRef.current = false;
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
      const status = receipt.status ?? receipt.config?.last_status;
      if (status === "failed" || status === "auto_disabled") {
        setNotice(null);
        const detail = receipt.config?.last_error?.trim();
        setActionError(detail || t(m.runFailed));
      } else if (status === "skipped_unchanged") {
        setActionError(null);
        setNotice(t(m.statusSkippedUnchanged));
      } else if (status === "skipped_asleep") {
        setActionError(null);
        setNotice(t(m.statusSkippedAsleep));
      } else {
        setActionError(null);
        setNotice(t(m.runDispatched));
      }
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
    onSettled: () => {
      triggerRunLockRef.current = false;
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
    onSettled: (_data, _error, suggestionId) => {
      inFlightSuggestionIdsRef.current.delete(suggestionId);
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
    onSettled: (_data, _error, suggestionId) => {
      inFlightSuggestionIdsRef.current.delete(suggestionId);
    },
  });

  const mountedRef = useRef(true);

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
      if (mountedRef.current) setActionError(null);
      await invalidateAll();
    },
    onError: (err) => {
      if (!mountedRef.current) return;
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t(m.actionFailed),
      );
    },
    onSettled: (_data, _error, suggestionId) => {
      inFlightSuggestionIdsRef.current.delete(suggestionId);
    },
  });

  const dismissMutate = dismissMutation.mutate;
  const commitDismissRef = useRef<(suggestionId: string) => void>(() => {});
  const commitDismiss = (suggestionId: string) => {
    if (inFlightSuggestionIdsRef.current.has(suggestionId)) return;
    inFlightSuggestionIdsRef.current.add(suggestionId);
    dismissMutate(suggestionId);
  };
  const pendingDismissRef = useRef(pendingDismiss);

  useEffect(() => {
    pendingDismissRef.current = pendingDismiss;
    commitDismissRef.current = commitDismiss;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pending = pendingDismissRef.current;
      if (pending) {
        pendingDismissRef.current = null;
        commitDismissRef.current(pending.item.id);
      }
    };
  }, []);

  useEffect(() => {
    if (!pendingDismiss) return;
    const timer = window.setTimeout(() => {
      if (pendingDismiss.secondsLeft > 1) {
        setPendingDismiss((current) =>
          current && current.item.id === pendingDismiss.item.id
            ? { ...current, secondsLeft: current.secondsLeft - 1 }
            : current,
        );
        return;
      }
      const targetId = pendingDismiss.item.id;
      pendingDismissRef.current = null;
      setPendingDismiss(null);
      commitDismissRef.current(targetId);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [pendingDismiss]);

  function queueDismiss(item: LookAroundSuggestion) {
    if (!canEdit || inFlightSuggestionIdsRef.current.has(item.id)) return;
    setActionError(null);
    if (pendingDismiss && pendingDismiss.item.id !== item.id) {
      commitDismiss(pendingDismiss.item.id);
    }
    const nextPending = { item, secondsLeft: DISMISS_UNDO_SECONDS };
    pendingDismissRef.current = nextPending;
    setPendingDismiss(nextPending);
  }

  function handleTriggerRun() {
    if (
      !canEdit ||
      triggerRunLockRef.current ||
      triggerRunMutation.isPending ||
      configQuery.isLoading ||
      config?.last_status === "running"
    ) {
      return;
    }
    triggerRunLockRef.current = true;
    triggerRunMutation.mutate();
  }

  function handlePromoteSuggestion(suggestionId: string) {
    if (!canEdit || inFlightSuggestionIdsRef.current.has(suggestionId)) return;
    inFlightSuggestionIdsRef.current.add(suggestionId);
    promoteMutation.mutate(suggestionId);
  }

  function handleSnoozeSuggestion(suggestionId: string) {
    if (!canEdit || inFlightSuggestionIdsRef.current.has(suggestionId)) return;
    inFlightSuggestionIdsRef.current.add(suggestionId);
    snoozeMutation.mutate(suggestionId);
  }

  function handleFilterChange(nextFilter: SuggestionStatusFilter) {
    if (pendingDismiss && nextFilter !== statusFilter) {
      const targetId = pendingDismiss.item.id;
      pendingDismissRef.current = null;
      setPendingDismiss(null);
      commitDismiss(targetId);
    }
    setStatusFilter(nextFilter);
  }

  const config = configQuery.data;
  const draft: ConfigDraft | null = config
    ? (draftOverride ?? draftFromConfig(config))
    : null;

  function patchDraft(patch: Partial<ConfigDraft>) {
    if (!draft) return;
    setDraftOverride({ ...draft, ...patch });
    setFieldErrors((current) => {
      if (Object.keys(current).length === 0) return current;
      const next = { ...current };
      if ("intervalHours" in patch || "cadencePreset" in patch) {
        delete next.intervalHours;
      }
      if ("maxDurationSec" in patch) delete next.maxDurationSec;
      if ("activeHoursStart" in patch) delete next.activeHoursStart;
      if ("activeHoursEnd" in patch) delete next.activeHoursEnd;
      if ("focusPrompt" in patch) delete next.focusPrompt;
      return next;
    });
    setNotice(null);
    setActionError(null);
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !draft ||
      !canEdit ||
      updateConfigLockRef.current ||
      updateConfigMutation.isPending
    ) {
      return;
    }
    const nextErrors: ConfigFieldErrors = {};
    const requiresInterval = draft.cadencePreset === "custom_hours";
    const intervalHours = requiresInterval
      ? parseStrictIntegerInRange(draft.intervalHours, 1, 168)
      : null;
    if (requiresInterval && intervalHours === null) {
      nextErrors.intervalHours = t(m.intervalHoursRangeError);
    }
    const maxDurationSec = parseStrictIntegerInRange(
      draft.maxDurationSec,
      60,
      1800,
    );
    if (maxDurationSec === null) {
      nextErrors.maxDurationSec = t(m.maxDurationRangeError);
    }
    const activeHoursStart = parseStrictIntegerInRange(
      draft.activeHoursStart,
      0,
      23,
    );
    if (activeHoursStart === null) {
      nextErrors.activeHoursStart = t(m.windowStartRangeError);
    }
    const activeHoursEnd = parseStrictIntegerInRange(
      draft.activeHoursEnd,
      1,
      24,
    );
    if (activeHoursEnd === null) {
      nextErrors.activeHoursEnd = t(m.windowEndRangeError);
    }
    const trimmedFocus = draft.focusPrompt.trim();
    if ([...trimmedFocus].length > FOCUS_PROMPT_MAX_LENGTH) {
      nextErrors.focusPrompt = t(m.focusPromptTooLongError);
    }

    if (
      Object.keys(nextErrors).length > 0 ||
      maxDurationSec === null ||
      activeHoursStart === null ||
      activeHoursEnd === null
    ) {
      setFieldErrors(nextErrors);
      setNotice(null);
      setActionError(null);
      return;
    }

    if (activeHoursStart >= activeHoursEnd) {
      setFieldErrors({});
      setNotice(null);
      setActionError(t(m.windowRangeError));
      return;
    }

    setFieldErrors({});
    const weekdaysOnly =
      draft.cadencePreset === "weekdays_4h" ? true : draft.weekdaysOnly;
    const prevFocus = (config?.focus_prompt ?? "").trim();
    const focusPatch = trimmedFocus
      ? { focus_prompt: trimmedFocus }
      : prevFocus
        ? { clear_focus_prompt: true }
        : {};
    updateConfigLockRef.current = true;
    updateConfigMutation.mutate({
      cadence_preset: draft.cadencePreset,
      ...(requiresInterval && intervalHours !== null
        ? { interval_hours: intervalHours }
        : {}),
      weekdays_only: weekdaysOnly,
      active_hours_start: activeHoursStart,
      active_hours_end: activeHoursEnd,
      timezone: draft.timezone.trim() || "UTC",
      max_duration_sec: maxDurationSec,
      scope_repos: splitCommaList(draft.scopeReposText),
      scope_channels: splitCommaList(draft.scopeChannelsText),
      ...focusPatch,
    });
  }

  const suggestionList = suggestionsQuery.data;
  const rawItems = Array.isArray(suggestionList?.items)
    ? suggestionList.items.filter((entry): entry is LookAroundSuggestion =>
        isRecord(entry),
      )
    : [];
  const items = pendingDismiss
    ? rawItems.filter((entry) => entry.id !== pendingDismiss.item.id)
    : rawItems;
  const rawActiveCount =
    typeof suggestionList?.active_count === "number" &&
    Number.isFinite(suggestionList.active_count)
      ? suggestionList.active_count
      : 0;
  const activeCount = Math.max(
    0,
    rawActiveCount - (pendingDismiss?.item.status === "open" ? 1 : 0),
  );
  const maxActiveSuggestions =
    typeof suggestionList?.max_active_suggestions === "number" &&
    Number.isFinite(suggestionList.max_active_suggestions)
      ? suggestionList.max_active_suggestions
      : 0;
  const featuredLimit =
    typeof suggestionList?.featured_suggestions_limit === "number" &&
    Number.isFinite(suggestionList.featured_suggestions_limit)
      ? suggestionList.featured_suggestions_limit
      : typeof config?.featured_suggestions_limit === "number" &&
          Number.isFinite(config.featured_suggestions_limit)
        ? config.featured_suggestions_limit
        : 3;

  let openOrdinal = 0;
  const formDisabled = !canEdit || updateConfigMutation.isPending;

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="flex min-w-0 flex-col gap-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5 px-3">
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
          data-voice-risk="never"
          disabled={
            !canEdit ||
            triggerRunMutation.isPending ||
            configQuery.isLoading ||
            config?.last_status === "running"
          }
          onClick={handleTriggerRun}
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

      {!canEdit ? (
        <div className={AGENT_INFO_SECTION_INSET_CLASS}>
          <p
            className="rounded-xl border border-border/70 bg-sidebar-muted/60 px-3.5 py-2.5 text-xs text-muted-foreground"
            role="status"
          >
            {t(m.ownerOnlyHint)}
          </p>
        </div>
      ) : null}

      {configQuery.isLoading ? (
        <p className="px-3 py-3 text-xs text-muted-foreground" role="status">
          {t(m.loading)}
        </p>
      ) : configQuery.isError || !config || !draft ? (
        <div className={AGENT_INFO_SECTION_INSET_CLASS}>
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-app-danger/30 bg-app-danger/8 px-3.5 py-2.5 text-xs text-app-danger"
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
        </div>
      ) : (
        <>
          {config.last_status === "auto_disabled" ||
          config.auto_disabled_reason ? (
            <div className={AGENT_INFO_SECTION_INSET_CLASS}>
              <div
                className="rounded-xl border border-app-danger/30 bg-app-danger/10 px-3.5 py-2.5 text-xs text-app-danger"
                role="alert"
              >
                <p className="font-medium">{t(m.autoDisabledBanner)}</p>
                {config.auto_disabled_reason ? (
                  <p className="mt-0.5 opacity-90 [overflow-wrap:anywhere]">
                    {config.auto_disabled_reason}
                  </p>
                ) : null}
              </div>
            </div>
          ) : (config.consecutive_failures ?? 0) > 0 ? (
            <div className={AGENT_INFO_SECTION_INSET_CLASS}>
              <div
                className="rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-2.5 text-xs text-[var(--app-status-warning-text)]"
                role="status"
              >
                {t(m.consecutiveFailuresWarning, {
                  count: config.consecutive_failures,
                })}
              </div>
            </div>
          ) : null}

          <SettingsGroup>
            <SettingsRow>
              <SettingsRowText
                description={t(m.enabledHint)}
                title={t(m.enabledLabel)}
              />
              <button
                aria-checked={Boolean(config.enabled)}
                aria-label={t(m.toggleLabel)}
                className="group relative -my-2 -mr-1.5 inline-flex h-10 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 md:h-9 md:min-w-11"
                data-voice-risk="never"
                disabled={formDisabled}
                onClick={() => {
                  if (
                    !canEdit ||
                    updateConfigLockRef.current ||
                    updateConfigMutation.isPending
                  ) {
                    return;
                  }
                  updateConfigLockRef.current = true;
                  updateConfigMutation.mutate({ enabled: !config.enabled });
                }}
                role="switch"
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={`relative inline-flex h-5 w-9 items-center rounded-full border transition-colors duration-150 group-focus-visible:ring-2 group-focus-visible:ring-ring group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-card motion-reduce:transition-none ${
                    config.enabled
                      ? "border-primary bg-primary"
                      : "border-app-border-interactive bg-muted group-hover:border-foreground/25"
                  }`}
                >
                  <span
                    className={`inline-block size-3.5 transform rounded-full shadow-xs transition-transform duration-150 motion-reduce:transition-none ${
                      config.enabled
                        ? "translate-x-4 bg-primary-foreground"
                        : "translate-x-0.5 bg-foreground/75"
                    }`}
                  />
                </span>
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
                    {resolveEnumLabel(
                      LAST_STATUS_LABELS,
                      config.last_status,
                      t,
                      m.statusIdle,
                    )}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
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
                {config.last_status === "failed" && config.last_error ? (
                  <p
                    className="w-full text-xs text-app-danger [overflow-wrap:anywhere]"
                    role="alert"
                  >
                    {config.last_error}
                  </p>
                ) : null}
              </div>
            </SettingsRow>
          </SettingsGroup>

          <div className={AGENT_INFO_SECTION_INSET_CLASS}>
            <form
              className={`@container/lookaround flex min-w-0 flex-col gap-3 p-3.5 ${AGENT_INFO_CARD_SURFACE_CLASS}`}
              noValidate
              onSubmit={handleSave}
            >
              <div className="grid grid-cols-1 gap-3 @min-[340px]/lookaround:grid-cols-2">
                <div className="flex flex-col gap-1 text-xs">
                  <label
                    className="font-medium text-foreground"
                    htmlFor={`${formId}-preset`}
                  >
                    {t(m.cadenceLabel)}
                  </label>
                  <Select
                    aria-label={t(m.cadenceLabel)}
                    className="min-h-0 h-8 w-full rounded-md border border-border bg-background px-2 py-0 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent"
                    disabled={formDisabled}
                    id={`${formId}-preset`}
                    onValueChange={(value) => {
                      const nextPreset = value as LookAroundCadencePreset;
                      patchDraft({
                        cadencePreset: nextPreset,
                        weekdaysOnly: nextPreset === "weekdays_4h",
                      });
                    }}
                    value={draft.cadencePreset}
                    variant="field"
                  >
                    <SelectItem value="weekdays_4h">
                      {t(m.presetWeekdays4h)}
                    </SelectItem>
                    <SelectItem value="daily">{t(m.presetDaily)}</SelectItem>
                    <SelectItem value="custom_hours">
                      {t(m.presetCustomHours)}
                    </SelectItem>
                  </Select>
                </div>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t(m.timezoneLabel)}
                  </span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={formDisabled}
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
                      aria-describedby={
                        fieldErrors.intervalHours
                          ? `${formId}-interval-error`
                          : undefined
                      }
                      aria-invalid={
                        fieldErrors.intervalHours ? true : undefined
                      }
                      className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                        fieldErrors.intervalHours
                          ? "border-app-danger"
                          : "border-border"
                      }`}
                      disabled={formDisabled}
                      max={168}
                      min={1}
                      onChange={(event) =>
                        patchDraft({ intervalHours: event.target.value })
                      }
                      required
                      type="number"
                      value={draft.intervalHours}
                    />
                    {fieldErrors.intervalHours ? (
                      <span
                        className="text-[11px] text-app-danger"
                        id={`${formId}-interval-error`}
                        role="alert"
                      >
                        {fieldErrors.intervalHours}
                      </span>
                    ) : null}
                  </label>
                ) : null}

                {draft.cadencePreset !== "weekdays_4h" ? (
                  <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-foreground has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 @min-[340px]/lookaround:col-span-2 md:min-h-8">
                    <input
                      checked={draft.weekdaysOnly}
                      className="size-4 rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed"
                      disabled={formDisabled}
                      id={`${formId}-weekdays-only`}
                      onChange={(event) =>
                        patchDraft({ weekdaysOnly: event.target.checked })
                      }
                      type="checkbox"
                    />
                    <span className="font-medium">
                      {t(m.weekdaysOnlyLabel)}
                    </span>
                  </label>
                ) : null}

                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t(m.windowStartLabel)}
                  </span>
                  <input
                    aria-describedby={
                      fieldErrors.activeHoursStart
                        ? `${formId}-window-start-error`
                        : undefined
                    }
                    aria-invalid={
                      fieldErrors.activeHoursStart ? true : undefined
                    }
                    className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                      fieldErrors.activeHoursStart
                        ? "border-app-danger"
                        : "border-border"
                    }`}
                    disabled={formDisabled}
                    max={23}
                    min={0}
                    onChange={(event) =>
                      patchDraft({ activeHoursStart: event.target.value })
                    }
                    required
                    type="number"
                    value={draft.activeHoursStart}
                  />
                  {fieldErrors.activeHoursStart ? (
                    <span
                      className="text-[11px] text-app-danger"
                      id={`${formId}-window-start-error`}
                      role="alert"
                    >
                      {fieldErrors.activeHoursStart}
                    </span>
                  ) : null}
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t(m.windowEndLabel)}
                  </span>
                  <input
                    aria-describedby={
                      fieldErrors.activeHoursEnd
                        ? `${formId}-window-end-error`
                        : undefined
                    }
                    aria-invalid={fieldErrors.activeHoursEnd ? true : undefined}
                    className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                      fieldErrors.activeHoursEnd
                        ? "border-app-danger"
                        : "border-border"
                    }`}
                    disabled={formDisabled}
                    max={24}
                    min={1}
                    onChange={(event) =>
                      patchDraft({ activeHoursEnd: event.target.value })
                    }
                    required
                    type="number"
                    value={draft.activeHoursEnd}
                  />
                  {fieldErrors.activeHoursEnd ? (
                    <span
                      className="text-[11px] text-app-danger"
                      id={`${formId}-window-end-error`}
                      role="alert"
                    >
                      {fieldErrors.activeHoursEnd}
                    </span>
                  ) : null}
                </label>

                <label
                  className={`flex flex-col gap-1 text-xs ${draft.cadencePreset === "custom_hours" ? "" : "@min-[340px]/lookaround:col-span-2"}`}
                >
                  <span className="font-medium text-foreground">
                    {t(m.maxDurationLabel)}
                  </span>
                  <input
                    aria-describedby={
                      fieldErrors.maxDurationSec
                        ? `${formId}-max-duration-error`
                        : undefined
                    }
                    aria-invalid={fieldErrors.maxDurationSec ? true : undefined}
                    className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                      fieldErrors.maxDurationSec
                        ? "border-app-danger"
                        : "border-border"
                    }`}
                    disabled={formDisabled}
                    max={1800}
                    min={60}
                    onChange={(event) =>
                      patchDraft({ maxDurationSec: event.target.value })
                    }
                    required
                    type="number"
                    value={draft.maxDurationSec}
                  />
                  {fieldErrors.maxDurationSec ? (
                    <span
                      className="text-[11px] text-app-danger"
                      id={`${formId}-max-duration-error`}
                      role="alert"
                    >
                      {fieldErrors.maxDurationSec}
                    </span>
                  ) : null}
                </label>
              </div>

              <div className="grid grid-cols-1 gap-3 @min-[340px]/lookaround:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t(m.scopeReposLabel)}
                  </span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={formDisabled}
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
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                    disabled={formDisabled}
                    onChange={(event) =>
                      patchDraft({ scopeChannelsText: event.target.value })
                    }
                    placeholder={t(m.scopeChannelsPlaceholder)}
                    type="text"
                    value={draft.scopeChannelsText}
                  />
                </label>
              </div>

              <div className="flex flex-col gap-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <label
                    className="font-medium text-foreground"
                    htmlFor={`${formId}-focus-prompt`}
                  >
                    {t(m.focusPromptLabel)}
                  </label>
                  <div className="flex items-center gap-2">
                    {draft.focusPrompt && canEdit ? (
                      <button
                        className="text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        disabled={formDisabled}
                        onClick={() => patchDraft({ focusPrompt: "" })}
                        type="button"
                      >
                        {t(m.clearFocusPrompt)}
                      </button>
                    ) : null}
                    <span
                      className={`tabular-nums text-[11px] ${
                        [...draft.focusPrompt.trim()].length >
                        FOCUS_PROMPT_MAX_LENGTH
                          ? "font-medium text-app-danger"
                          : "text-muted-foreground"
                      }`}
                      data-testid="look-around-focus-counter"
                    >
                      {[...draft.focusPrompt].length} /{" "}
                      {FOCUS_PROMPT_MAX_LENGTH}
                    </span>
                  </div>
                </div>
                <textarea
                  aria-describedby={
                    fieldErrors.focusPrompt
                      ? `${formId}-focus-error`
                      : `${formId}-focus-hint`
                  }
                  aria-invalid={fieldErrors.focusPrompt ? true : undefined}
                  className={`min-h-20 w-full rounded-md border bg-background px-2.5 py-2 text-xs leading-relaxed text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                    fieldErrors.focusPrompt
                      ? "border-app-danger"
                      : "border-border"
                  }`}
                  data-testid="look-around-focus-input"
                  disabled={formDisabled}
                  id={`${formId}-focus-prompt`}
                  onChange={(event) =>
                    patchDraft({ focusPrompt: event.target.value })
                  }
                  placeholder={t(m.focusPromptPlaceholder)}
                  value={draft.focusPrompt}
                />
                {fieldErrors.focusPrompt ? (
                  <span
                    className="text-[11px] text-app-danger"
                    id={`${formId}-focus-error`}
                    role="alert"
                  >
                    {fieldErrors.focusPrompt}
                  </span>
                ) : (
                  <span
                    className="text-[11px] text-muted-foreground"
                    id={`${formId}-focus-hint`}
                  >
                    {t(m.focusPromptHint)}
                  </span>
                )}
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
                  data-voice-risk="never"
                  disabled={formDisabled}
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
          </div>
        </>
      )}

      <div
        className={`flex min-w-0 flex-col gap-2.5 ${AGENT_INFO_SECTION_INSET_CLASS}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-1.5">
          <div className="flex items-center gap-1.5">
            <h4 className="text-xs font-medium text-app-muted">
              {t(m.suggestionsTitle)}
            </h4>
            {suggestionList ? (
              <span className="rounded-full bg-sidebar-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                {t(m.suggestionsCapacity, {
                  active: activeCount,
                  max: maxActiveSuggestions,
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
                className={`min-h-9 rounded-full px-3 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8 md:px-2.5 md:py-1 [@media(pointer:coarse)]:min-h-10 ${
                  statusFilter === key
                    ? "bg-foreground text-background"
                    : "bg-sidebar-muted/70 text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => handleFilterChange(key)}
                type="button"
              >
                {t(label)}
              </button>
            ))}
          </div>
        </div>

        {pendingDismiss ? (
          <div
            className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-border bg-popover px-3 py-2 text-xs text-foreground shadow-sm"
            role="status"
          >
            <span className="min-w-0 flex-1 truncate">
              {t(m.dismissedNotice, { title: pendingDismiss.item.title })}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
              {t(m.undoDismissSeconds, { seconds: pendingDismiss.secondsLeft })}
            </span>
            <Button
              onClick={() => {
                pendingDismissRef.current = null;
                setPendingDismiss(null);
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.undoDismiss)}
            </Button>
          </div>
        ) : null}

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
          <ul className="flex min-w-0 flex-col gap-2">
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
                  className={`flex min-w-0 flex-col gap-2 overflow-hidden p-3.5 ${AGENT_INFO_CARD_SURFACE_CLASS}`}
                >
                  <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold ${priorityToneClass(item.priority)}`}
                        >
                          {resolveEnumLabel(
                            PRIORITY_LABELS,
                            item.priority,
                            t,
                            m.priorityMedium,
                          )}
                        </span>
                        <span className="rounded-full bg-sidebar-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                          {resolveEnumLabel(
                            CATEGORY_LABELS,
                            item.category,
                            t,
                            m.categoryGeneral,
                          )}
                        </span>
                        {isFeatured ? (
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                            {t(m.featuredBadge)}
                          </span>
                        ) : null}
                        {item.status !== "open" ? (
                          <span className="rounded-full bg-sidebar-muted px-2 py-0.5 text-xs text-muted-foreground">
                            {resolveEnumLabel(
                              SUGGESTION_STATUS_LABELS,
                              item.status,
                              t,
                              m.suggestionStatusOpen,
                            )}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1.5 min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                        {item.title}
                      </p>
                      <p className="mt-0.5 min-w-0 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                        {item.summary}
                      </p>
                      {item.rationale ? (
                        <p className="mt-1 min-w-0 text-[11px] leading-relaxed text-muted-foreground/90 [overflow-wrap:anywhere]">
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
                        inRouter ? (
                          <Link
                            className="rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 font-medium text-[var(--app-status-success-text)] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            to={`/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(item.promoted_work_item_id)}`}
                          >
                            {workItemNumber
                              ? t(m.promotedLink, { number: workItemNumber })
                              : t(m.promotedIdBadge)}
                          </Link>
                        ) : (
                          <a
                            className="rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 font-medium text-[var(--app-status-success-text)] underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            href={`/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(item.promoted_work_item_id)}`}
                          >
                            {workItemNumber
                              ? t(m.promotedLink, { number: workItemNumber })
                              : t(m.promotedIdBadge)}
                          </a>
                        )
                      ) : null}
                    </div>

                    {canEdit &&
                    (item.status === "open" || item.status === "snoozed") ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          aria-label={t(a11y.promoteSuggestionTarget, {
                            title: item.title,
                          })}
                          data-voice-risk="never"
                          disabled={busy}
                          onClick={() => handlePromoteSuggestion(item.id)}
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
                          aria-label={t(a11y.snoozeSuggestionTarget, {
                            title: item.title,
                          })}
                          data-voice-risk="never"
                          disabled={busy}
                          onClick={() => handleSnoozeSuggestion(item.id)}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          {t(m.snoozeButton)}
                        </Button>
                        <Button
                          aria-label={t(a11y.dismissSuggestionTarget, {
                            title: item.title,
                          })}
                          data-voice-risk="never"
                          disabled={busy}
                          onClick={() => queueDismiss(item)}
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
