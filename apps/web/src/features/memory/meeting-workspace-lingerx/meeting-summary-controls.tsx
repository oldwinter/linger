import {
  ArrowDown01Icon,
  RefreshIcon,
  Settings01Icon,
  SparklesIcon,
  StarIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import { formatMeetingWorkspaceError } from "./meeting-workspace-api";
import {
  buildTemplateMap,
  filterWorkspaceObjects,
  resolveLocalizedWorkspaceText,
  type MeetingSummaryLengthMode,
  type MeetingSummaryTemplate,
} from "./meeting-workspace-contract";
import {
  useMeetingPreferencesQuery,
  useMeetingTemplatesQuery,
  useRegenerateMeetingSummaryWithOptions,
  useToggleMeetingTemplateFavorite,
  useUpdateMeetingPreferences,
} from "./meeting-workspace-queries";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

const LazyTemplateManagerDialog = lazy(async () => {
  const { MeetingTemplateManagerDialog } =
    await import("./meeting-template-manager-dialog");
  return { default: MeetingTemplateManagerDialog };
});

const LENGTH_MODES: readonly MeetingSummaryLengthMode[] = [
  "concise",
  "standard",
  "detailed",
];

export interface MeetingSummaryControlsProps {
  captureId: string;
  entryId: string;
  summaryReady: boolean;
  tenantId: string;
}

function localizedTemplateName(
  template: MeetingSummaryTemplate,
  language: string,
): string {
  return resolveLocalizedWorkspaceText(
    template?.name,
    language,
    typeof template?.id === "string" ? template.id : "",
  );
}

/**
 * Restrained single-row summary control bar (template picker, length mode
 * radiogroup, regenerate CTA, and auto-summarize-off calm empty state).
 * Strictly avoids button text matching `/Edit|Rename|Move|Upload/` to preserve
 * existing Summary-tab read-only expectations.
 */
export function MeetingSummaryControls({
  captureId,
  entryId,
  summaryReady,
  tenantId,
}: MeetingSummaryControlsProps) {
  const { language, t } = useTranslation();
  const templatesQuery = useMeetingTemplatesQuery(tenantId);
  const preferencesQuery = useMeetingPreferencesQuery(tenantId);
  const favoriteMutation = useToggleMeetingTemplateFavorite(tenantId);
  const updatePreferencesMutation = useUpdateMeetingPreferences(tenantId);
  const regenerateMutation = useRegenerateMeetingSummaryWithOptions();

  const scopeKey = `${tenantId}:${captureId}`;
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(
    null,
  );
  const [selectedLength, setSelectedLength] =
    useState<MeetingSummaryLengthMode | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [memoFusedNotice, setMemoFusedNotice] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setSelectedTemplateId(null);
    setSelectedLength(null);
    setMenuOpen(false);
    setManagerOpen(false);
    setMemoFusedNotice(false);
    setErrorMessage(null);
  }

  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lengthRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(scopeKey);
  const regenerateInFlightTokenRef = useRef<number | null>(null);
  const regenerateLockSeqRef = useRef(0);
  const autoSummarizeInFlightRef = useRef(false);
  const favoriteInFlightRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const favoriteLocks = favoriteInFlightRef.current;
    mountedRef.current = true;
    scopeKeyRef.current = scopeKey;
    regenerateInFlightTokenRef.current = null;
    autoSummarizeInFlightRef.current = false;
    favoriteLocks.clear();
    return () => {
      mountedRef.current = false;
      regenerateInFlightTokenRef.current = null;
      autoSummarizeInFlightRef.current = false;
      favoriteLocks.clear();
    };
  }, [scopeKey]);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        !menuRef.current.contains(event.target)
      ) {
        setMenuOpen(false);
      }
    };
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleEscape, true);
    };
  }, [menuOpen]);

  const templates = useMemo(
    () =>
      filterWorkspaceObjects<MeetingSummaryTemplate>(
        templatesQuery.data?.items,
      ),
    [templatesQuery.data?.items],
  );
  const templateMap = useMemo(() => buildTemplateMap(templates), [templates]);

  const fallbackTemplateId =
    (preferencesQuery.data?.default_template_id &&
    templateMap.has(preferencesQuery.data.default_template_id)
      ? preferencesQuery.data.default_template_id
      : undefined) ??
    templates[0]?.id ??
    "auto";

  const activeTemplateId =
    selectedTemplateId && templateMap.has(selectedTemplateId)
      ? selectedTemplateId
      : fallbackTemplateId;
  const activeLength: MeetingSummaryLengthMode =
    selectedLength ?? preferencesQuery.data?.default_length_mode ?? "standard";

  const activeTemplate = templateMap.get(activeTemplateId);
  const activeTemplateLabel = activeTemplate
    ? localizedTemplateName(activeTemplate, language)
    : activeTemplateId;

  const pinnedTemplates = useMemo(
    () => templates.filter((item) => item.is_favorite),
    [templates],
  );
  const builtinTemplates = useMemo(
    () => templates.filter((item) => item.is_builtin && !item.is_favorite),
    [templates],
  );
  const customTemplates = useMemo(
    () => templates.filter((item) => !item.is_builtin && !item.is_favorite),
    [templates],
  );

  // Degrade calmly on older backends with zero red errors or extra chrome.
  if (
    templatesQuery.workspaceUnsupported ||
    preferencesQuery.workspaceUnsupported
  ) {
    return null;
  }

  if (templatesQuery.isPending && preferencesQuery.isPending) {
    return null;
  }

  if (templates.length === 0 && !preferencesQuery.data) {
    return null;
  }

  const autoSummarizeOff =
    preferencesQuery.data?.auto_summarize_meetings === false && !summaryReady;

  function lengthLabel(mode: MeetingSummaryLengthMode): string {
    if (mode === "concise") return t(m.summaryLengthConcise);
    if (mode === "detailed") return t(m.summaryLengthDetailed);
    return t(m.summaryLengthStandard);
  }

  function handleLengthKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % LENGTH_MODES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + LENGTH_MODES.length) % LENGTH_MODES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = LENGTH_MODES.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextMode = LENGTH_MODES[nextIndex];
    if (!nextMode) return;
    setSelectedLength(nextMode);
    lengthRefs.current[nextIndex]?.focus();
  }

  async function triggerRegenerate() {
    if (regenerateInFlightTokenRef.current !== null) return;
    const token = ++regenerateLockSeqRef.current;
    regenerateInFlightTokenRef.current = token;
    const boundScope = scopeKey;
    const boundTenantId = tenantId;
    const boundCaptureId = captureId;
    const boundEntryId = entryId;
    setErrorMessage(null);
    setMemoFusedNotice(false);
    try {
      const result = await regenerateMutation.mutateAsync({
        tenantId: boundTenantId,
        captureId: boundCaptureId,
        entryId: boundEntryId,
        body: {
          template_id: activeTemplateId,
          length_mode: activeLength,
          force: true,
        },
      });
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      if (result.memo_fused) {
        setMemoFusedNotice(true);
      }
    } catch (error) {
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      setErrorMessage(formatMeetingWorkspaceError(error, t));
    } finally {
      if (regenerateInFlightTokenRef.current === token) {
        regenerateInFlightTokenRef.current = null;
      }
    }
  }

  async function handleTurnOnAutoSummarize() {
    if (autoSummarizeInFlightRef.current) return;
    autoSummarizeInFlightRef.current = true;
    const boundScope = scopeKey;
    setErrorMessage(null);
    try {
      await updatePreferencesMutation.mutateAsync({
        auto_summarize_meetings: true,
      });
    } catch (error) {
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      setErrorMessage(formatMeetingWorkspaceError(error, t));
    } finally {
      autoSummarizeInFlightRef.current = false;
    }
  }

  async function handleToggleFavorite(item: MeetingSummaryTemplate) {
    if (favoriteInFlightRef.current.has(item.id)) return;
    favoriteInFlightRef.current.add(item.id);
    const boundScope = scopeKey;
    setErrorMessage(null);
    try {
      await favoriteMutation.mutateAsync({
        templateId: item.id,
        body: { is_favorite: !item.is_favorite },
      });
    } catch (error) {
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      setErrorMessage(formatMeetingWorkspaceError(error, t));
    } finally {
      favoriteInFlightRef.current.delete(item.id);
    }
  }

  function renderTemplateGroup(
    heading: string,
    items: readonly MeetingSummaryTemplate[],
  ) {
    if (items.length === 0) return null;
    return (
      <div className="py-1">
        <p className="px-2.5 py-1 text-[11px] font-medium text-app-muted">
          {heading}
        </p>
        {items.map((item) => {
          const isSelected = item.id === activeTemplateId;
          return (
            <div
              className="flex items-center gap-1 rounded-lg px-1 py-0.5 hover:bg-app-surface-soft"
              key={item.id}
            >
              <button
                aria-checked={isSelected}
                className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-left text-xs text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                onClick={() => {
                  setSelectedTemplateId(item.id);
                  if (selectedLength === null) {
                    setSelectedLength(item.default_length_mode);
                  }
                  setMenuOpen(false);
                }}
                role="menuitemradio"
                type="button"
              >
                <span className="truncate font-medium">
                  {localizedTemplateName(item, language)}
                </span>
                {isSelected ? (
                  <Icon
                    className="shrink-0 text-app-ink"
                    icon={Tick02Icon}
                    size={13}
                  />
                ) : null}
              </button>
              <button
                aria-label={t(
                  item.is_favorite
                    ? m.templateUnpinFavorite
                    : m.templatePinFavorite,
                )}
                aria-pressed={item.is_favorite}
                className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
                  item.is_favorite ? "text-app-warning" : "text-app-muted"
                }`}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleToggleFavorite(item);
                }}
                type="button"
              >
                <Icon icon={StarIcon} size={13} />
              </button>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="mb-4 space-y-2.5">
      <div
        aria-label={t(m.summaryControlsLabel)}
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-app-border bg-app-surface px-3 py-2"
        role="region"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative" ref={menuRef}>
            <button
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-app-border bg-app-canvas px-2.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => setMenuOpen((current) => !current)}
              ref={triggerRef}
              type="button"
            >
              <span className="text-app-muted">
                {t(m.summaryTemplateLabel)}:
              </span>
              <span className="max-w-44 truncate">{activeTemplateLabel}</span>
              <Icon
                className="shrink-0 text-app-muted"
                icon={ArrowDown01Icon}
                size={12}
              />
            </button>

            {menuOpen ? (
              <div
                className="app-popover-card absolute left-0 top-full z-40 mt-1.5 w-72 max-w-[calc(100vw-2rem)] divide-y divide-app-border p-1.5"
                role="menu"
              >
                <div className="max-h-72 overflow-y-auto">
                  {renderTemplateGroup(
                    t(m.summaryTemplatePinnedGroup),
                    pinnedTemplates,
                  )}
                  {renderTemplateGroup(
                    t(m.summaryTemplateBuiltinGroup),
                    builtinTemplates,
                  )}
                  {renderTemplateGroup(
                    t(m.summaryTemplateCustomGroup),
                    customTemplates,
                  )}
                </div>
                <div className="pt-1">
                  <button
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-app-ink hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                    onClick={() => {
                      setMenuOpen(false);
                      setManagerOpen(true);
                    }}
                    role="menuitem"
                    type="button"
                  >
                    <Icon icon={Settings01Icon} size={13} />
                    <span>{t(m.summaryTemplateManageAction)}</span>
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div
            aria-label={t(m.summaryLengthLabel)}
            className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-[3px]"
            role="radiogroup"
          >
            {LENGTH_MODES.map((mode, index) => {
              const checked = activeLength === mode;
              return (
                <button
                  aria-checked={checked}
                  className={`inline-flex h-6 items-center rounded-md px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    checked
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  key={mode}
                  onClick={() => setSelectedLength(mode)}
                  onKeyDown={(event) => handleLengthKeyDown(event, index)}
                  ref={(node) => {
                    lengthRefs.current[index] = node;
                  }}
                  role="radio"
                  tabIndex={checked ? 0 : -1}
                  type="button"
                >
                  {lengthLabel(mode)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {memoFusedNotice ? (
            <span
              className="inline-flex items-center gap-1 text-xs text-app-muted"
              role="status"
            >
              <Icon className="text-app-ink" icon={SparklesIcon} size={12} />
              {t(m.summaryMemoFusedBadge)}
            </span>
          ) : null}
          <Button
            data-voice-risk="confirm"
            disabled={regenerateMutation.isPending}
            loading={regenerateMutation.isPending}
            onClick={() => void triggerRegenerate()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            {t(
              regenerateMutation.isPending
                ? m.summaryRegeneratingAction
                : m.summaryRegenerateAction,
            )}
          </Button>
        </div>
      </div>

      {autoSummarizeOff ? (
        <div className="flex flex-col gap-3 rounded-xl border border-app-border bg-app-surface px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-medium text-app-ink">
              {t(m.summaryAutoOffTitle)}
            </p>
            <p className="text-xs leading-5 text-app-muted">
              {t(m.summaryAutoOffDescription)}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              data-voice-risk="confirm"
              disabled={regenerateMutation.isPending}
              loading={regenerateMutation.isPending}
              onClick={() => void triggerRegenerate()}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.summaryGenerateNowAction)}
            </Button>
            <Button
              data-voice-risk="confirm"
              disabled={updatePreferencesMutation.isPending}
              onClick={() => void handleTurnOnAutoSummarize()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.summaryTurnOnAutoAction)}
            </Button>
          </div>
        </div>
      ) : null}

      {errorMessage ? (
        <p className="text-xs text-app-danger" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {managerOpen ? (
        <Suspense fallback={null}>
          <LazyTemplateManagerDialog
            onClose={() => setManagerOpen(false)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
