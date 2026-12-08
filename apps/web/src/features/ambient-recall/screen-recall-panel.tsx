import {
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  LockIcon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
  Search01Icon,
  SecurityCheckIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Language } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ambientRecallStrings as m } from "./ambient-recall.messages";
import { AmbientToggleSwitch } from "./ambient-toggle-switch";
import type { AmbientRecallApi } from "./api";
import {
  screenRecallSearchQueryOptions,
  useAddBlockedApp,
  useAddBlockedTitlePattern,
  useDeleteLastHour,
  useDeleteRecallRecord,
  usePauseScreenRecall,
  useRemoveBlockedApp,
  useRemoveBlockedTitlePattern,
  useResumeScreenRecall,
  useUpdateScreenRecallConfig,
} from "./queries";
import type {
  CaptureReason,
  DeleteLastHourResult,
  RecallRecord,
  RecallSearchQuery,
  ScreenRecallSnapshot,
} from "./types";

const THIRTY_MINUTES_MS = 30 * 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const PRESET_RETENTION_HOURS = new Set([0, 1, 6, 24, 72]);

function resolveRetentionHours(
  config: ScreenRecallSnapshot["config"] | undefined,
): number {
  const direct = config?.rawFrameRetentionHours;
  if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) {
    return direct;
  }
  const legacyTtlMs = (config as { rawFrameTtlMs?: unknown } | undefined)
    ?.rawFrameTtlMs;
  if (
    typeof legacyTtlMs === "number" &&
    Number.isFinite(legacyTtlMs) &&
    legacyTtlMs >= 0
  ) {
    const hours = legacyTtlMs / HOUR_MS;
    return Number.isInteger(hours) ? hours : Number(hours.toFixed(2));
  }
  return 24;
}

function formatCustomRetentionLabel(hours: number): string {
  if (hours > 0 && hours < 1) {
    return `${Math.max(1, Math.round(hours * 60))}m`;
  }
  const rounded = Number.isInteger(hours) ? hours : Number(hours.toFixed(1));
  return `${rounded}h`;
}

function safeExternalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

type DateRangePreset = "all" | "last_hour" | "today" | "last_7_days";

export interface ScreenRecallPanelProps {
  readonly api: AmbientRecallApi;
  readonly snapshot: ScreenRecallSnapshot;
}

function computeRangeFromIso(preset: DateRangePreset): string | undefined {
  const now = new Date();
  switch (preset) {
    case "all":
      return undefined;
    case "last_hour":
      return new Date(now.getTime() - HOUR_MS).toISOString();
    case "today": {
      const start = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        0,
        0,
        0,
        0,
      );
      return start.toISOString();
    }
    case "last_7_days":
      return new Date(now.getTime() - 7 * DAY_MS).toISOString();
  }
}

function safeArray<T>(value: readonly T[] | undefined | null): readonly T[] {
  return Array.isArray(value) ? value : [];
}

function formatCapturedTime(iso: string, language: Language): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(formatLocale(language), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ScreenRecallPanel({ api, snapshot }: ScreenRecallPanelProps) {
  const { language, t } = useTranslation();
  const updateConfig = useUpdateScreenRecallConfig(api);
  const pauseRecall = usePauseScreenRecall(api);
  const resumeRecall = useResumeScreenRecall(api);
  const deleteLastHour = useDeleteLastHour(api);
  const deleteRecord = useDeleteRecallRecord(api);
  const addBlockedApp = useAddBlockedApp(api);
  const removeBlockedApp = useRemoveBlockedApp(api);
  const addBlockedPattern = useAddBlockedTitlePattern(api);
  const removeBlockedPattern = useRemoveBlockedTitlePattern(api);

  const [queryText, setQueryText] = useState("");
  const [appFilter, setAppFilter] = useState("all");
  const [colorFilter, setColorFilter] = useState("all");
  const [tagFilter, setTagFilter] = useState("all");
  const [rangePreset, setRangePreset] = useState<DateRangePreset>("all");
  const [newAppName, setNewAppName] = useState("");
  const [newPattern, setNewPattern] = useState("");
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [confirmDeleteLastHour, setConfirmDeleteLastHour] = useState(false);
  const [pendingDeleteRecord, setPendingDeleteRecord] =
    useState<RecallRecord | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [deletedBanner, setDeletedBanner] =
    useState<DeleteLastHourResult | null>(null);

  function reportMutationError(error: unknown) {
    setMutationError(errorMessage(error) || t(m.actionFailed));
  }

  function builtinProtectionLabel(id: string, fallback: string): string {
    switch (id) {
      case "password_managers":
        return t(m.builtinPasswordManagers);
      case "private_browsing":
        return t(m.builtinPrivateBrowsing);
      case "banking_and_auth":
        return t(m.builtinBankingAndAuth);
      default:
        return fallback;
    }
  }

  const searchQuery = useMemo<RecallSearchQuery>(() => {
    const from = computeRangeFromIso(rangePreset);
    return {
      ...(queryText.trim() ? { query: queryText.trim() } : {}),
      ...(appFilter !== "all" ? { appName: appFilter } : {}),
      ...(colorFilter !== "all" ? { color: colorFilter } : {}),
      ...(tagFilter !== "all" ? { tag: tagFilter } : {}),
      ...(from ? { from } : {}),
      limit: 50,
    };
  }, [appFilter, colorFilter, queryText, rangePreset, tagFilter]);

  const searchResult = useQuery(
    screenRecallSearchQueryOptions(api, searchQuery),
  );

  const { config, paused, pausedUntil, running } = snapshot;
  const retentionHours = resolveRetentionHours(config);
  const retentionValue = String(retentionHours);
  const hasCustomRetention = !PRESET_RETENTION_HOURS.has(retentionHours);
  const indexingModeValue = config?.indexingMode ?? "native_ocr";
  const hasCustomIndexingMode =
    indexingModeValue !== "native_ocr" && indexingModeValue !== "local_vlm";
  const builtinProtections = safeArray(snapshot.builtinProtections);
  const blockedApps = safeArray(config?.exclusions?.blockedApps);
  const blockedTitlePatterns = safeArray(
    config?.exclusions?.blockedTitlePatterns,
  );
  const records = safeArray(searchResult.data?.items ?? snapshot.recentRecords);
  const totalMatches = searchResult.data?.total ?? records.length;
  const availableApps = safeArray(
    searchResult.data?.availableApps ?? snapshot.availableApps,
  );
  const availableColors = safeArray(
    searchResult.data?.availableColors ?? snapshot.availableColors,
  );
  const availableTags = safeArray(
    searchResult.data?.availableTags ?? snapshot.availableTags,
  );

  const hasFilters =
    queryText.trim().length > 0 ||
    appFilter !== "all" ||
    colorFilter !== "all" ||
    tagFilter !== "all" ||
    rangePreset !== "all";

  function reasonLabel(reason: CaptureReason): string {
    switch (reason) {
      case "window_switch":
        return t(m.recallReasonWindowSwitch);
      case "visual_delta":
        return t(m.recallReasonVisualDelta);
      case "manual":
        return t(m.recallReasonManual);
      default:
        return String(reason ?? "");
    }
  }

  function handleAddApp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = newAppName.trim();
    if (!value) return;
    setMutationError(null);
    addBlockedApp.mutate(value, {
      onError: reportMutationError,
      onSuccess: () => setNewAppName(""),
    });
  }

  function handleAddPattern(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = newPattern.trim();
    if (!value) return;
    setMutationError(null);
    addBlockedPattern.mutate(value, {
      onError: reportMutationError,
      onSuccess: () => setNewPattern(""),
    });
  }

  function handleConfirmDeleteLastHour() {
    setConfirmError(null);
    setMutationError(null);
    deleteLastHour.mutate(undefined, {
      onError: (error) => {
        setConfirmError(errorMessage(error) || t(m.actionFailed));
      },
      onSuccess: (result) => {
        setDeletedBanner(result);
        setConfirmDeleteLastHour(false);
      },
    });
  }

  function handleConfirmDeleteRecord() {
    if (!pendingDeleteRecord) return;
    const recordId = pendingDeleteRecord.id;
    setConfirmError(null);
    setMutationError(null);
    deleteRecord.mutate(recordId, {
      onError: (error) => {
        setConfirmError(errorMessage(error) || t(m.actionFailed));
      },
      onSuccess: () => {
        setPendingDeleteRecord((current) =>
          current?.id === recordId ? null : current,
        );
      },
    });
  }

  function clearFilters() {
    setQueryText("");
    setAppFilter("all");
    setColorFilter("all");
    setTagFilter("all");
    setRangePreset("all");
  }

  return (
    <div className="space-y-5" data-screen-recall-panel>
      {mutationError ? (
        <FormFeedback tone="danger">{mutationError}</FormFeedback>
      ) : null}

      {/* Header + 100% Local Guarantee + Panic Controls */}
      <section className="rounded-xl border border-border bg-card p-4 shadow-outline">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">
                {t(m.recallTitle)}
              </h2>
              <span
                className="inline-flex items-center gap-1.5 rounded-full bg-app-status-success-surface px-2.5 py-0.5 text-xs font-medium text-app-status-success-text"
                data-local-only-badge
              >
                <Icon icon={SecurityCheckIcon} size={13} />
                {t(m.badgeLocalOnly)}
              </span>
              <StatusPill
                tone={running ? "success" : paused ? "warning" : "neutral"}
              >
                {running
                  ? t(m.statusActive)
                  : paused
                    ? pausedUntil
                      ? t(m.statusPausedUntil, {
                          time: formatCapturedTime(pausedUntil, language),
                        })
                      : t(m.statusPaused)
                    : t(m.statusOff)}
              </StatusPill>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(m.recallSubtitle)}
            </p>
          </div>

          <AmbientToggleSwitch
            checked={config.enabled}
            disabled={updateConfig.isPending}
            label={t(m.recallMasterLabel)}
            onCheckedChange={(enabled) => {
              setMutationError(null);
              updateConfig.mutate(
                { enabled },
                { onError: reportMutationError },
              );
            }}
          />
        </div>

        <p className="mt-2 text-xs text-muted-foreground">
          {t(m.recallMasterDescription)}
        </p>

        {/* Panic Controls & Retention TTL Bar */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {config.enabled ? (
              <Button
                aria-pressed={paused}
                loading={pauseRecall.isPending || resumeRecall.isPending}
                onClick={() => {
                  setMutationError(null);
                  if (paused) {
                    resumeRecall.mutate(undefined, {
                      onError: reportMutationError,
                    });
                  } else {
                    pauseRecall.mutate(THIRTY_MINUTES_MS, {
                      onError: reportMutationError,
                    });
                  }
                }}
                size="compact"
                tone="secondary"
              >
                {pauseRecall.isPending || resumeRecall.isPending ? null : (
                  <Icon icon={paused ? PlayIcon : PauseIcon} size={13} />
                )}
                {paused ? t(m.recallResume) : t(m.recallPause30m)}
              </Button>
            ) : null}

            <Button
              data-voice-risk="never"
              loading={deleteLastHour.isPending}
              onClick={() => {
                setConfirmError(null);
                setConfirmDeleteLastHour(true);
              }}
              size="compact"
              tone="danger"
            >
              {deleteLastHour.isPending ? null : (
                <Icon icon={Delete02Icon} size={13} />
              )}
              {t(m.recallDeleteLastHour)}
            </Button>
          </div>

          <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto">
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                {t(m.recallIndexingModeLabel)}
              </span>
              <div className="w-full sm:w-64">
                <Select
                  aria-label={t(m.recallIndexingModeLabel)}
                  disabled={updateConfig.isPending}
                  onValueChange={(value) => {
                    if (value === "native_ocr" || value === "local_vlm") {
                      setMutationError(null);
                      updateConfig.mutate(
                        { indexingMode: value },
                        { onError: reportMutationError },
                      );
                    }
                  }}
                  value={indexingModeValue}
                  variant="pill"
                >
                  <SelectItem value="native_ocr">
                    {t(m.indexingModeNativeOcr)}
                  </SelectItem>
                  <SelectItem value="local_vlm">
                    {t(m.indexingModeLocalVlm)}
                  </SelectItem>
                  {hasCustomIndexingMode ? (
                    <SelectItem value={indexingModeValue}>
                      {indexingModeValue}
                    </SelectItem>
                  ) : null}
                </Select>
              </div>
            </div>

            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                <Icon icon={Clock01Icon} size={13} />
                {t(m.recallRetentionLabel)}
              </span>
              <div className="w-full sm:w-60">
                <Select
                  aria-label={t(m.recallRetentionLabel)}
                  disabled={updateConfig.isPending}
                  onValueChange={(value) => {
                    const hours = Number(value);
                    if (Number.isFinite(hours) && hours >= 0) {
                      setMutationError(null);
                      updateConfig.mutate(
                        { rawFrameRetentionHours: hours },
                        { onError: reportMutationError },
                      );
                    }
                  }}
                  value={retentionValue}
                  variant="pill"
                >
                  <SelectItem data-voice-risk="never" value="0">
                    {t(m.retention0h)}
                  </SelectItem>
                  <SelectItem value="1">{t(m.retention1h)}</SelectItem>
                  <SelectItem value="6">{t(m.retention6h)}</SelectItem>
                  <SelectItem value="24">{t(m.retention24h)}</SelectItem>
                  <SelectItem value="72">{t(m.retention72h)}</SelectItem>
                  {hasCustomRetention ? (
                    <SelectItem value={retentionValue}>
                      {formatCustomRetentionLabel(retentionHours)}
                    </SelectItem>
                  ) : null}
                </Select>
              </div>
            </div>
          </div>
        </div>

        {deletedBanner ? (
          <div className="mt-3">
            <FormFeedback tone="success">
              {t(m.recallDeletedFeedback, {
                records: String(deletedBanner.deletedRecords),
                files: String(deletedBanner.deletedFiles),
              })}
            </FormFeedback>
          </div>
        ) : null}
      </section>

      {/* Natural Query Search & Visual Memory Timeline */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-outline">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">
            {t(m.recallSearchHeading)}
          </h3>
          <span className="text-xs tabular-nums text-muted-foreground">
            {t(m.recallResultCount, { count: totalMatches })}
          </span>
        </div>

        <div className="ui-field-frame">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-muted-foreground"
          >
            <Icon icon={Search01Icon} size={14} />
          </span>
          <input
            aria-label={t(m.recallSearchLabel)}
            className={cn(fieldControlClassName, "pl-9")}
            onChange={(event) => setQueryText(event.target.value)}
            placeholder={t(m.recallSearchPlaceholder)}
            type="search"
            value={queryText}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label={t(m.recallFilterApp)}
            onValueChange={setAppFilter}
            value={appFilter}
            variant="pill"
          >
            <SelectItem value="all">{t(m.filterAllApps)}</SelectItem>
            {availableApps.map((appName) => (
              <SelectItem key={appName} value={appName}>
                {appName}
              </SelectItem>
            ))}
          </Select>

          <Select
            aria-label={t(m.recallFilterRange)}
            onValueChange={(value) => {
              if (
                value === "all" ||
                value === "last_hour" ||
                value === "today" ||
                value === "last_7_days"
              ) {
                setRangePreset(value);
              }
            }}
            value={rangePreset}
            variant="pill"
          >
            <SelectItem value="all">{t(m.rangeAll)}</SelectItem>
            <SelectItem value="last_hour">{t(m.rangeLastHour)}</SelectItem>
            <SelectItem value="today">{t(m.rangeToday)}</SelectItem>
            <SelectItem value="last_7_days">{t(m.rangeLast7Days)}</SelectItem>
          </Select>

          <Select
            aria-label={t(m.recallFilterColor)}
            onValueChange={setColorFilter}
            value={colorFilter}
            variant="pill"
          >
            <SelectItem value="all">{t(m.filterAllColors)}</SelectItem>
            {availableColors.map((color) => (
              <SelectItem key={color} value={color}>
                {color}
              </SelectItem>
            ))}
          </Select>

          <Select
            aria-label={t(m.recallFilterTag)}
            onValueChange={setTagFilter}
            value={tagFilter}
            variant="pill"
          >
            <SelectItem value="all">{t(m.filterAllTags)}</SelectItem>
            {availableTags.map((tag) => (
              <SelectItem key={tag} value={tag}>
                {tag}
              </SelectItem>
            ))}
          </Select>

          {hasFilters ? (
            <Button onClick={clearFilters} size="compact" tone="ghost">
              {t(m.recallClearFilters)}
            </Button>
          ) : null}
        </div>

        {records.length === 0 ? (
          <p className="rounded-lg bg-muted/50 px-3 py-6 text-center text-xs text-muted-foreground">
            {t(m.recallTimelineEmpty)}
          </p>
        ) : (
          <ul className="space-y-2.5" data-screen-recall-timeline>
            {records.map((record) => (
              <li
                className="rounded-lg border border-border/70 bg-app-surface p-3"
                key={record.id}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {record.app_name}
                      </span>
                      <StatusPill tone="neutral">
                        {reasonLabel(record.capture_reason)}
                      </StatusPill>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {formatCapturedTime(record.captured_at, language)}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs font-medium text-app-muted">
                      {record.window_title}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">
                      {record.raw_frame_path
                        ? t(m.recallRawRetained)
                        : t(m.recallRawPurged)}
                    </span>
                    <Button
                      aria-label={`${t(m.recallDeleteItem)} ${record.window_title}`}
                      data-voice-risk="never"
                      disabled={deleteRecord.isPending}
                      loading={
                        deleteRecord.isPending &&
                        pendingDeleteRecord?.id === record.id
                      }
                      onClick={() => {
                        setConfirmError(null);
                        setPendingDeleteRecord(record);
                      }}
                      size="compactIcon"
                      tone="ghost"
                    >
                      <Icon icon={Delete02Icon} size={14} />
                    </Button>
                  </div>
                </div>

                <p className="mt-2 break-words text-sm text-foreground">
                  {record.summary}
                </p>
                {record.extracted_text ? (
                  <p className="mt-1 line-clamp-2 break-words text-xs text-muted-foreground">
                    {record.extracted_text}
                  </p>
                ) : null}

                {safeArray(record.visual_tags).length > 0 ||
                safeArray(record.dominant_colors).length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {safeArray(record.visual_tags).map((tag) => (
                      <span
                        className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground"
                        key={`tag-${tag}`}
                      >
                        #{tag}
                      </span>
                    ))}
                    {safeArray(record.dominant_colors).map((color) => (
                      <span
                        className="rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground"
                        key={`color-${color}`}
                      >
                        {color}
                      </span>
                    ))}
                  </div>
                ) : null}

                {safeArray(record.urls).length > 0 ? (
                  <div className="mt-2 flex min-w-0 flex-wrap gap-2">
                    {safeArray(record.urls).map((url, index) => {
                      const safeHref = safeExternalHttpUrl(url);
                      const urlKey = `${String(index)}-${String(url)}`;
                      return safeHref ? (
                        <a
                          className="block max-w-full truncate text-xs text-app-link underline-offset-2 hover:underline"
                          href={safeHref}
                          key={urlKey}
                          rel="noopener noreferrer"
                          target="_blank"
                        >
                          {url}
                        </a>
                      ) : (
                        <span
                          className="block max-w-full truncate text-xs text-muted-foreground"
                          data-unsafe-url-text="true"
                          key={urlKey}
                        >
                          {String(url)}
                        </span>
                      );
                    })}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Privacy Exclusion Manager */}
      <section
        className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-outline"
        data-privacy-exclusions-section
      >
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Icon className="text-app-muted" icon={Shield01Icon} size={16} />
            <h3 className="text-sm font-medium text-foreground">
              {t(m.privacyHeading)}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(m.privacySubtitle)}
          </p>
        </div>

        {/* Built-in always-on guardrails */}
        <div className="space-y-2">
          <p className="text-xs font-medium text-app-muted">
            {t(m.privacyBuiltinLabel)}
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {builtinProtections.map((item) => (
              <div
                className="rounded-lg border border-border/60 bg-muted/40 p-2.5"
                key={item.id}
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Icon className="shrink-0" icon={LockIcon} size={13} />
                  <span>{builtinProtectionLabel(item.id, item.label)}</span>
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {safeArray(item.examples).join(", ")}
                </p>
              </div>
            ))}
          </div>
        </div>

        {/* Editable Blocked Apps */}
        <div className="space-y-2 border-t border-border/60 pt-3">
          <p className="text-xs font-medium text-app-muted">
            {t(m.privacyBlockedAppsLabel)}
          </p>
          <form className="flex items-center gap-2" onSubmit={handleAddApp}>
            <div className="ui-field-frame min-w-0 flex-1">
              <input
                aria-label={t(m.privacyBlockedAppsLabel)}
                className={fieldControlClassName}
                onChange={(event) => setNewAppName(event.target.value)}
                placeholder={t(m.privacyBlockedAppsPlaceholder)}
                value={newAppName}
              />
            </div>
            <Button
              disabled={!newAppName.trim() || addBlockedApp.isPending}
              loading={addBlockedApp.isPending}
              size="compact"
              tone="secondary"
              type="submit"
            >
              {addBlockedApp.isPending ? null : (
                <Icon icon={PlusSignIcon} size={13} />
              )}
              {t(m.privacyAdd)}
            </Button>
          </form>
          {blockedApps.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t(m.privacyNoBlockedApps)}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {blockedApps.map((appName) => (
                <span
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted/60 pl-3 pr-0.5 text-xs text-foreground"
                  key={appName}
                >
                  <span className="truncate">{appName}</span>
                  <button
                    aria-label={t(m.privacyRemove, { item: appName })}
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 sm:size-8"
                    data-voice-risk="never"
                    disabled={removeBlockedApp.isPending}
                    onClick={() => {
                      setMutationError(null);
                      removeBlockedApp.mutate(appName, {
                        onError: reportMutationError,
                      });
                    }}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={13} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Editable Blocked Window Title Patterns */}
        <div className="space-y-2 border-t border-border/60 pt-3">
          <p className="text-xs font-medium text-app-muted">
            {t(m.privacyBlockedPatternsLabel)}
          </p>
          <form className="flex items-center gap-2" onSubmit={handleAddPattern}>
            <div className="ui-field-frame min-w-0 flex-1">
              <input
                aria-label={t(m.privacyBlockedPatternsLabel)}
                className={fieldControlClassName}
                onChange={(event) => setNewPattern(event.target.value)}
                placeholder={t(m.privacyBlockedPatternsPlaceholder)}
                value={newPattern}
              />
            </div>
            <Button
              disabled={!newPattern.trim() || addBlockedPattern.isPending}
              loading={addBlockedPattern.isPending}
              size="compact"
              tone="secondary"
              type="submit"
            >
              {addBlockedPattern.isPending ? null : (
                <Icon icon={PlusSignIcon} size={13} />
              )}
              {t(m.privacyAdd)}
            </Button>
          </form>
          {blockedTitlePatterns.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t(m.privacyNoBlockedPatterns)}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {blockedTitlePatterns.map((pattern) => (
                <span
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted/60 pl-3 pr-0.5 font-mono text-xs text-foreground"
                  key={pattern}
                >
                  <span className="truncate">{pattern}</span>
                  <button
                    aria-label={t(m.privacyRemove, { item: pattern })}
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 sm:size-8"
                    data-voice-risk="never"
                    disabled={removeBlockedPattern.isPending}
                    onClick={() => {
                      setMutationError(null);
                      removeBlockedPattern.mutate(pattern, {
                        onError: reportMutationError,
                      });
                    }}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={13} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </section>

      {confirmDeleteLastHour ? (
        <ModalDialog
          closeOnBackdrop={!deleteLastHour.isPending}
          description={t(m.recallDeleteLastHourConfirmDescription)}
          footer={
            <>
              <Button
                disabled={deleteLastHour.isPending}
                onClick={() => {
                  setConfirmDeleteLastHour(false);
                  setConfirmError(null);
                }}
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={deleteLastHour.isPending}
                onClick={handleConfirmDeleteLastHour}
                tone="danger"
              >
                {t(m.recallDeleteLastHourConfirmAction)}
              </Button>
            </>
          }
          onClose={() => {
            if (!deleteLastHour.isPending) {
              setConfirmDeleteLastHour(false);
              setConfirmError(null);
            }
          }}
          size="sm"
          title={t(m.recallDeleteLastHourConfirmTitle)}
        >
          {confirmError ? (
            <div className="px-5 py-3">
              <FormFeedback tone="danger">{confirmError}</FormFeedback>
            </div>
          ) : null}
        </ModalDialog>
      ) : null}

      {pendingDeleteRecord ? (
        <ModalDialog
          closeOnBackdrop={!deleteRecord.isPending}
          description={t(m.recallDeleteItemConfirmDescription, {
            target: pendingDeleteRecord.window_title.trim()
              ? `${pendingDeleteRecord.app_name} — ${pendingDeleteRecord.window_title}`
              : pendingDeleteRecord.app_name,
          })}
          footer={
            <>
              <Button
                disabled={deleteRecord.isPending}
                onClick={() => {
                  setPendingDeleteRecord(null);
                  setConfirmError(null);
                }}
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={deleteRecord.isPending}
                onClick={handleConfirmDeleteRecord}
                tone="danger"
              >
                {t(m.recallDeleteItemConfirmAction)}
              </Button>
            </>
          }
          onClose={() => {
            if (!deleteRecord.isPending) {
              setPendingDeleteRecord(null);
              setConfirmError(null);
            }
          }}
          size="sm"
          title={t(m.recallDeleteItemConfirmTitle)}
        >
          {confirmError ? (
            <div className="px-5 py-3">
              <FormFeedback tone="danger">{confirmError}</FormFeedback>
            </div>
          ) : null}
        </ModalDialog>
      ) : null}
    </div>
  );
}
