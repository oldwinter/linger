import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Delete02Icon,
  PencilEdit01Icon,
  PinIcon,
  PlusSignIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import {
  desktopPinnedCards,
  MAX_DESKTOP_PINNED_CARD_OPACITY,
  MIN_DESKTOP_PINNED_CARD_OPACITY,
  type DesktopPinnedCardWindowView,
} from "@/app/desktop-shell";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { LibrarySubpageShell } from "@/features/library/library-subpage-shell";
import {
  appFontFaces,
  currentFragmentTheme,
  hostedFragmentDocument,
} from "@/features/rooms/chat/html-fragment-host";
import { HtmlFragmentFrame } from "@/features/rooms/chat/message-html-fragment";
import { messageLink } from "@/features/rooms/message-link";
import { tenantRoomsQueryOptions } from "@/features/rooms/bootstrap-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { skillManifestsQueryOptions } from "@/features/skills/skills-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import {
  DesktopReplacePicker,
  type ReplaceableFloatingWindow,
} from "./desktop-replace-picker";
import type { LivePanelSkillOption } from "./live-panel-blocks";
import { LivePanelCard, templateIconForKind } from "./live-panel-card";
import { LivePanelCreatorDialog } from "./live-panel-creator-dialog";
import {
  isLivePanel,
  livePanelRoutinesQueryOptions,
  type LivePanelTemplateKind,
} from "./live-panels-api";
import { livePanelsMessages as lm } from "./live-panels.messages";
import {
  isPlainRecord,
  normalizeSkillManifests,
  safeString,
} from "./pinned-widget-normalize";
import {
  deletePinnedWidget,
  describePinnedWidgetError,
  MAX_DESKTOP_PINNED_WIDGETS,
  MAX_PINNED_WIDGETS,
  MAX_PINNED_WIDGET_TITLE_CHARS,
  normalizePinnedWidgetTitle,
  pinnedWidgetsQueryOptions,
  removePinnedWidgetFromCache,
  updatePinnedWidget,
  upsertPinnedWidgetInCache,
  useDesktopPinnedCardsState,
  type PinnedWidget,
  type PinnedWidgetErrorKey,
  type PinnedWidgetSizePreset,
  type PinnedWidgetSummaryMetric,
} from "./pinned-widgets-api";
import { openTearOff } from "./tear-off";
import { formatBriefingDuration, tearOffMessages } from "./tear-off.messages";
import { pinnedWidgetsMessages as m } from "./pinned-widgets.messages";

const SIZE_PRESETS: readonly PinnedWidgetSizePreset[] = [
  "compact",
  "medium",
  "wide",
];

function sizePresetLabel(preset: PinnedWidgetSizePreset) {
  switch (preset) {
    case "compact":
      return m.sizeCompact;
    case "wide":
      return m.sizeWide;
    default:
      return m.sizeMedium;
  }
}

function sizePreviewMaxHeight(preset: PinnedWidgetSizePreset): number {
  switch (preset) {
    case "compact":
      return 240;
    case "wide":
      return 380;
    default:
      return 320;
  }
}

function metricToneClasses(tone: PinnedWidgetSummaryMetric["tone"]): string {
  switch (tone) {
    case "positive":
      return "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)";
    case "warning":
      return "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)";
    case "danger":
      return "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)";
    default:
      return "border-border bg-muted/40 text-foreground";
  }
}

function errorMessageForKey(key: PinnedWidgetErrorKey) {
  switch (key) {
    case "widgetLimit":
      return m.errorWidgetLimit;
    case "desktopLimit":
      return m.errorDesktopLimit;
    case "payloadTooLarge":
      return m.errorPayloadTooLarge;
    case "sensitiveSummary":
      return m.errorSensitiveSummary;
    case "sourceNotFound":
      return m.errorSourceNotFound;
    case "notFound":
      return m.errorNotFound;
    case "unavailable":
      return m.errorUnavailable;
    default:
      return m.errorGeneric;
  }
}

function formatUpdatedTimestamp(iso: string, locale: string): string {
  if (typeof iso !== "string") return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 16).replace("T", " ");
  }
}

/** Lazy-loaded personal Pinned Live Cards wall under Library (#06-A). */
export function PinnedWidgetsPage() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const desktopState = useDesktopPinnedCardsState();
  const wallQuery = useQuery({
    ...pinnedWidgetsQueryOptions(client, tenantId),
    refetchInterval: 5000,
  });
  const routinesQuery = useQuery({
    ...livePanelRoutinesQueryOptions(client, tenantId),
    retry: false,
  });
  const roomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId),
    retry: false,
  });
  const skillsQuery = useQuery({
    ...skillManifestsQueryOptions(client, tenantId),
    retry: false,
  });

  const verifiedSkills = useMemo<LivePanelSkillOption[]>(
    () =>
      normalizeSkillManifests(skillsQuery.data).map((item) => ({
        skillId: item.skill_id,
        title: item.name || item.skill_id,
        version: item.manifest_version,
      })),
    [skillsQuery.data],
  );

  const [prevTenantId, setPrevTenantId] = useState(tenantId);
  const [closingAll, setClosingAll] = useState(false);
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [creatorTemplate, setCreatorTemplate] =
    useState<LivePanelTemplateKind>("daily_todo");
  const [banner, setBanner] = useState<{
    kind: "status" | "error";
    text: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const bannerTimerRef = useRef<number | undefined>(undefined);

  if (prevTenantId !== tenantId) {
    setPrevTenantId(tenantId);
    setCreatorOpen(false);
    setCreatorTemplate("daily_todo");
    setBanner(null);
  }

  useEffect(() => {
    window.clearTimeout(bannerTimerRef.current);
    bannerTimerRef.current = undefined;
  }, [tenantId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = undefined;
    };
  }, []);

  function notify(kind: "status" | "error", text: string) {
    if (!mountedRef.current) return;
    window.clearTimeout(bannerTimerRef.current);
    setBanner({ kind, text });
    if (kind === "status") {
      bannerTimerRef.current = window.setTimeout(() => {
        bannerTimerRef.current = undefined;
        if (mountedRef.current) setBanner(null);
      }, 3200);
    }
  }

  const items = Array.isArray(wallQuery.data?.items)
    ? wallQuery.data.items
    : [];
  const closingAllRef = useRef(false);
  const maxWidgets = wallQuery.data?.max_widgets ?? MAX_PINNED_WIDGETS;
  const maxDesktop =
    wallQuery.data?.max_desktop_pinned ??
    desktopState.maxWindows ??
    MAX_DESKTOP_PINNED_WIDGETS;
  const activeFloatingCount = desktopState.available
    ? desktopState.items.length
    : (wallQuery.data?.desktop_pinned_count ?? 0);

  async function handleCloseAllFloating() {
    const api = desktopPinnedCards();
    if (!api || closingAllRef.current || closingAll) return;
    closingAllRef.current = true;
    setClosingAll(true);
    try {
      await api.closeAll();
      const cloudFloating = items.filter((item) => item.desktop_pinned);
      await Promise.all(
        cloudFloating.map(async (item) => {
          const updated = await updatePinnedWidget(client, tenantId, item.id, {
            desktop_pinned: false,
          }).catch(() => null);
          if (updated) {
            upsertPinnedWidgetInCache(queryClient, tenantId, updated);
          }
        }),
      );
      notify("status", t(m.floatingClosedStatus));
    } catch {
      notify("error", t(m.errorDesktopFailed));
    } finally {
      closingAllRef.current = false;
      if (mountedRef.current) setClosingAll(false);
    }
  }

  const headerActions = (
    <div className="flex flex-wrap items-center gap-2">
      <span
        className="inline-flex min-h-7 items-center rounded-md border border-border bg-muted/40 px-2.5 py-0.5 text-xs font-medium tabular-nums text-foreground"
        data-testid="pinned-widgets-cloud-quota"
      >
        {t(m.cloudQuota, { count: items.length, max: maxWidgets })}
      </span>
      {desktopState.available ? (
        <span
          className="inline-flex min-h-7 items-center rounded-md border border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)] px-2.5 py-0.5 text-xs font-medium tabular-nums text-[var(--app-card-info-text)]"
          data-testid="pinned-widgets-desktop-quota"
        >
          {t(m.desktopQuota, { count: activeFloatingCount, max: maxDesktop })}
        </span>
      ) : null}
      {desktopState.available && desktopState.items.length > 0 ? (
        <Button
          data-voice-close
          data-voice-risk="never"
          disabled={closingAll}
          onClick={() => void handleCloseAllFloating()}
          size="compact"
          tone="ghost"
          type="button"
        >
          {t(m.closeAllFloating)}
        </Button>
      ) : null}
      <Button
        data-testid="pinned-widgets-new-live-panel"
        onClick={() => {
          setCreatorTemplate("daily_todo");
          setCreatorOpen(true);
        }}
        size="compact"
        tone="primary"
        type="button"
      >
        <Icon icon={PlusSignIcon} size={13} />
        {t(lm.newPanelAction)}
      </Button>
      <Button
        disabled={wallQuery.isFetching}
        onClick={() => void wallQuery.refetch()}
        size="compact"
        tone="secondary"
        type="button"
      >
        {t(m.refreshAction)}
      </Button>
    </div>
  );

  return (
    <LibrarySubpageShell
      backLabel={t(m.backToLibrary)}
      backTo={`/t/${encodeURIComponent(tenantId)}/library`}
      canvasClassName="bg-app-canvas"
      headerActions={headerActions}
      maxWidthClassName="max-w-5xl"
      subtitle={t(m.pageSubtitle)}
      title={t(m.pageTitle)}
    >
      {banner ? (
        <div
          className={cn(
            "flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
            banner.kind === "status"
              ? "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)"
              : "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
          )}
          role={banner.kind === "error" ? "alert" : "status"}
        >
          <span className="[overflow-wrap:anywhere]">{banner.text}</span>
          <button
            aria-label={t(commonMessages.close)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md opacity-75 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-9"
            data-voice-close
            onClick={() => setBanner(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={13} />
          </button>
        </div>
      ) : null}

      {wallQuery.isPending ? (
        <div
          className="rounded-2xl border border-border bg-card/50 p-10 text-center text-sm text-muted-foreground"
          role="status"
        >
          {t(m.loadingWall)}
        </div>
      ) : wallQuery.isError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-4 text-sm text-(--app-status-danger-text)"
          role="alert"
        >
          <span>{t(m.loadError)}</span>
          <Button
            onClick={() => void wallQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <section
          className="flex flex-col items-center justify-center rounded-2xl border border-border bg-card px-6 py-14 text-center"
          data-testid="pinned-widgets-empty"
        >
          <div className="mb-3 flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <Icon icon={PinIcon} size={18} />
          </div>
          <h2 className="text-base font-semibold text-foreground">
            {t(m.emptyTitle)}
          </h2>
          <p className="mt-1.5 max-w-md text-sm leading-6 text-muted-foreground">
            {t(m.emptyDescription)}
          </p>
          <p className="mt-2 max-w-md text-xs leading-5 text-muted-foreground">
            {t(desktopState.available ? m.emptyHintDesktop : m.emptyHintWeb)}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Button
              onClick={() => {
                setCreatorTemplate("daily_todo");
                setCreatorOpen(true);
              }}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={PlusSignIcon} size={13} />
              {t(lm.createFirstPanel)}
            </Button>
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
              to={`/t/${encodeURIComponent(tenantId)}/rooms`}
            >
              {t(m.emptyCtaGoToChat)}
            </Link>
          </div>
          <div className="mt-5 grid w-full max-w-lg grid-cols-1 gap-2 text-left sm:grid-cols-2">
            {(
              [
                { kind: "daily_todo", label: lm.templateDailyTodo },
                { kind: "habit_tracker", label: lm.templateHabitTracker },
                {
                  kind: "briefing_dashboard",
                  label: lm.templateBriefingDashboard,
                },
                { kind: "quick_actions", label: lm.templateQuickActions },
              ] as const
            ).map((tpl) => (
              <button
                className="flex items-center gap-2 rounded-xl border border-border bg-app-surface px-3 py-2 text-xs font-medium text-foreground transition-colors hover:border-app-border-interactive hover:bg-app-hover"
                key={tpl.kind}
                onClick={() => {
                  setCreatorTemplate(tpl.kind);
                  setCreatorOpen(true);
                }}
                type="button"
              >
                <Icon
                  className="shrink-0 text-primary"
                  icon={templateIconForKind(tpl.kind)}
                  size={14}
                />
                <span className="truncate">{t(tpl.label)}</span>
              </button>
            ))}
          </div>
        </section>
      ) : (
        <div
          className="grid grid-cols-1 gap-4 lg:grid-cols-2"
          data-testid="pinned-widgets-grid"
        >
          {items.map((widget) =>
            isLivePanel(widget) ? (
              <LivePanelCard
                desktopAvailable={desktopState.available}
                desktopFloating={desktopState.byWidgetId.has(widget.id)}
                key={widget.id}
                onNotify={notify}
                rooms={roomsQuery.data?.items ?? []}
                routines={routinesQuery.data?.items ?? []}
                skills={verifiedSkills}
                tenantId={tenantId}
                variant="full"
                widget={widget}
              />
            ) : widget.summary_json?.briefing ? (
              <article
                key={widget.id}
                className="flex flex-col items-start gap-3 rounded-2xl border border-border bg-card p-5"
              >
                <h2 className="max-w-full font-semibold wrap-anywhere">
                  {widget.title}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t(tearOffMessages.days, {
                    days: widget.summary_json.briefing.days,
                  })}{" "}
                  ·{" "}
                  {formatBriefingDuration(
                    widget.summary_json.briefing.seconds,
                    t,
                  )}
                </p>
                <Button
                  aria-label={
                    compactAriaTarget(widget.title)
                      ? t(uxa.openPinnedBriefingTarget, {
                          title: compactAriaTarget(widget.title),
                        })
                      : undefined
                  }
                  onClick={() => openTearOff({ tenantId, widgetId: widget.id })}
                >
                  {t(tearOffMessages.open)}
                </Button>
              </article>
            ) : (
              <PinnedWidgetCardTile
                allDesktopWindows={desktopState.items}
                allWidgets={items}
                desktopAvailable={desktopState.available}
                desktopWindow={desktopState.byWidgetId.get(widget.id)}
                key={widget.id}
                locale={locale}
                onNotify={notify}
                tenantId={tenantId}
                widget={widget}
              />
            ),
          )}
        </div>
      )}

      {creatorOpen ? (
        <LivePanelCreatorDialog
          defaultDockHome
          defaultDockSidebar
          defaultTemplate={creatorTemplate}
          key={creatorTemplate}
          onClose={() => setCreatorOpen(false)}
          open={creatorOpen}
          tenantId={tenantId}
        />
      ) : null}
    </LibrarySubpageShell>
  );
}

function PinnedWidgetCardTile({
  allDesktopWindows,
  allWidgets,
  desktopAvailable,
  desktopWindow,
  locale,
  onNotify,
  tenantId,
  widget,
}: {
  allDesktopWindows: readonly DesktopPinnedCardWindowView[];
  allWidgets: readonly PinnedWidget[];
  desktopAvailable: boolean;
  desktopWindow: DesktopPinnedCardWindowView | undefined;
  locale: string;
  onNotify: (kind: "status" | "error", text: string) => void;
  tenantId: string;
  widget: PinnedWidget;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(widget.title);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [cardError, setCardError] = useState<string | null>(null);
  const [needsCloudSyncRetry, setNeedsCloudSyncRetry] = useState(false);
  const [replaceCandidates, setReplaceCandidates] = useState<
    readonly ReplaceableFloatingWindow[] | null
  >(null);
  const [localOpacityPercent, setLocalOpacityPercent] = useState<number | null>(
    null,
  );
  const [themeKey, setThemeKey] = useState(() =>
    typeof document !== "undefined"
      ? (document.documentElement.getAttribute("data-theme") ?? "light")
      : "light",
  );
  const mountedRef = useRef(true);
  const busyRef = useRef<string | null>(null);
  const alwaysOnTopPendingRef = useRef(false);
  const opacityRafRef = useRef<number | null>(null);
  const pendingOpacityRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingOpacityRef.current = null;
      if (opacityRafRef.current !== null) {
        window.cancelAnimationFrame(opacityRafRef.current);
        opacityRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (
      typeof document === "undefined" ||
      typeof MutationObserver === "undefined"
    ) {
      return;
    }
    const target = document.documentElement;
    const observer = new MutationObserver(() => {
      setThemeKey(target.getAttribute("data-theme") ?? "light");
    });
    observer.observe(target, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  const isFloating = Boolean(desktopWindow);
  const syncedOpacityPercent = Math.round((desktopWindow?.opacity ?? 1) * 100);
  const opacityPercent = localOpacityPercent ?? syncedOpacityPercent;
  const alwaysOnTop = desktopWindow?.alwaysOnTop ?? true;

  const source = useMemo(() => {
    void themeKey;
    return hostedFragmentDocument(
      safeString(widget.html_fragment),
      currentFragmentTheme(),
      appFontFaces(),
    );
  }, [widget.html_fragment, themeKey]);

  const sourceChatHref = messageLink(
    `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(widget.source_room_id)}/chat`,
    widget.source_message_id,
  );

  const metrics = Array.isArray(widget.summary_json?.metrics)
    ? widget.summary_json.metrics.filter(isPlainRecord)
    : [];
  const headline =
    typeof widget.summary_json?.headline === "string"
      ? widget.summary_json.headline.trim()
      : "";

  function collectReplaceCandidates(): ReplaceableFloatingWindow[] {
    const out: ReplaceableFloatingWindow[] = [];
    const seen = new Set<string>();
    for (const win of allDesktopWindows) {
      if (win.widgetId === widget.id || seen.has(win.widgetId)) continue;
      seen.add(win.widgetId);
      out.push({ widgetId: win.widgetId, title: win.title });
    }
    for (const item of allWidgets) {
      if (!item.desktop_pinned || item.id === widget.id || seen.has(item.id)) {
        continue;
      }
      seen.add(item.id);
      out.push({ widgetId: item.id, title: item.title });
    }
    return out;
  }

  async function handleSaveTitle() {
    if (busyRef.current || busy) return;
    const nextTitle = normalizePinnedWidgetTitle(titleDraft, "");
    if (!nextTitle) {
      setCardError(t(m.errorTitleRequired));
      return;
    }
    if (nextTitle === widget.title) {
      setEditingTitle(false);
      setCardError(null);
      return;
    }
    busyRef.current = "rename";
    setBusy("rename");
    setCardError(null);
    try {
      const updated = await updatePinnedWidget(client, tenantId, widget.id, {
        title: nextTitle,
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, updated);
      const api = desktopPinnedCards();
      if (api && isFloating) {
        await api.update(widget.id, { title: updated.title }).catch(() => null);
      }
      if (mountedRef.current) setEditingTitle(false);
    } catch (error) {
      if (mountedRef.current) {
        setCardError(t(errorMessageForKey(describePinnedWidgetError(error))));
      }
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleChangeSize(preset: PinnedWidgetSizePreset) {
    if (preset === widget.size_preset || busyRef.current || busy) return;
    busyRef.current = "size";
    setBusy("size");
    setCardError(null);
    try {
      const updated = await updatePinnedWidget(client, tenantId, widget.id, {
        size_preset: preset,
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, updated);
      const api = desktopPinnedCards();
      if (api && isFloating) {
        await api.update(widget.id, { sizePreset: preset }).catch(() => null);
      }
    } catch (error) {
      if (mountedRef.current) {
        setCardError(t(errorMessageForKey(describePinnedWidgetError(error))));
      }
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleToggleFloat(replaceWidgetId?: string) {
    const api = desktopPinnedCards();
    if (!api || busyRef.current || busy) return;
    busyRef.current = "float";
    setBusy("float");
    setCardError(null);
    setNeedsCloudSyncRetry(false);
    try {
      if (isFloating && !replaceWidgetId) {
        await api.close(widget.id);
        const updated = await updatePinnedWidget(client, tenantId, widget.id, {
          desktop_pinned: false,
        }).catch(() => null);
        if (updated) upsertPinnedWidgetInCache(queryClient, tenantId, updated);
        setReplaceCandidates(null);
        onNotify("status", t(m.floatingClosedStatus));
        return;
      }

      const openResult = await api.open({
        widgetId: widget.id,
        sourceRoomId: widget.source_room_id,
        sourceMessageId: widget.source_message_id,
        title: widget.title,
        htmlFragment: widget.html_fragment,
        sizePreset: widget.size_preset,
        alwaysOnTop: true,
        replaceWidgetId,
      });
      if (!openResult.ok) {
        if (openResult.code === "PINNED_CARD_LIMIT_REACHED") {
          setReplaceCandidates(collectReplaceCandidates());
          setCardError(t(m.errorDesktopLimit));
          return;
        }
        if (openResult.code === "PAYLOAD_TOO_LARGE") {
          setCardError(t(m.errorPayloadTooLarge));
          return;
        }
        setCardError(t(m.errorDesktopFailed));
        return;
      }

      if (replaceWidgetId) {
        const released = await updatePinnedWidget(
          client,
          tenantId,
          replaceWidgetId,
          { desktop_pinned: false },
        ).catch(() => null);
        if (released) {
          upsertPinnedWidgetInCache(queryClient, tenantId, released);
        }
      }

      try {
        const updated = await updatePinnedWidget(client, tenantId, widget.id, {
          desktop_pinned: true,
        });
        upsertPinnedWidgetInCache(queryClient, tenantId, updated);
      } catch (error) {
        if (describePinnedWidgetError(error) === "desktopLimit") {
          await api.close(widget.id).catch(() => false);
          if (mountedRef.current) {
            setReplaceCandidates(collectReplaceCandidates());
            setCardError(t(m.errorDesktopLimit));
          }
          return;
        }
        if (mountedRef.current) {
          setReplaceCandidates(null);
          setNeedsCloudSyncRetry(true);
          setCardError(t(m.errorDesktopCloudSyncFailed));
        }
        return;
      }

      if (mountedRef.current) setReplaceCandidates(null);
      onNotify("status", t(m.floatingOpenedStatus));
    } catch (error) {
      if (mountedRef.current) {
        setCardError(t(errorMessageForKey(describePinnedWidgetError(error))));
      }
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleRetryCloudSync() {
    if (busyRef.current || busy) return;
    busyRef.current = "sync";
    setBusy("sync");
    setCardError(null);
    try {
      const updated = await updatePinnedWidget(client, tenantId, widget.id, {
        desktop_pinned: true,
      });
      upsertPinnedWidgetInCache(queryClient, tenantId, updated);
      if (mountedRef.current) {
        setNeedsCloudSyncRetry(false);
      }
      onNotify("status", t(m.desktopSyncSaved));
    } catch (error) {
      if (describePinnedWidgetError(error) === "desktopLimit") {
        const api = desktopPinnedCards();
        await api?.close(widget.id).catch(() => false);
        if (mountedRef.current) {
          setNeedsCloudSyncRetry(false);
          setReplaceCandidates(collectReplaceCandidates());
          setCardError(t(m.errorDesktopLimit));
        }
        return;
      }
      if (mountedRef.current) {
        setNeedsCloudSyncRetry(true);
        setCardError(t(m.errorDesktopCloudSyncFailed));
      }
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  }

  function dispatchOpacityUpdate(
    api: NonNullable<ReturnType<typeof desktopPinnedCards>>,
    nextValue: number,
  ) {
    void api
      .update(widget.id, { opacity: nextValue })
      .then(() => {
        if (mountedRef.current && pendingOpacityRef.current === null) {
          setLocalOpacityPercent(null);
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          setLocalOpacityPercent(null);
          setCardError(t(m.errorDesktopFailed));
        }
      });
  }

  function scheduleOpacityCooldown(
    api: NonNullable<ReturnType<typeof desktopPinnedCards>>,
  ) {
    if (typeof window.requestAnimationFrame !== "function") return;
    opacityRafRef.current = window.requestAnimationFrame(() => {
      opacityRafRef.current = null;
      const queued = pendingOpacityRef.current;
      pendingOpacityRef.current = null;
      if (queued !== null) {
        dispatchOpacityUpdate(api, queued);
        scheduleOpacityCooldown(api);
      }
    });
  }

  function handleOpacityChange(percent: number) {
    const api = desktopPinnedCards();
    if (!api || !isFloating) return;
    const clamped = Math.min(
      MAX_DESKTOP_PINNED_CARD_OPACITY,
      Math.max(MIN_DESKTOP_PINNED_CARD_OPACITY, percent / 100),
    );
    setLocalOpacityPercent(Math.round(clamped * 100));
    if (opacityRafRef.current !== null) {
      pendingOpacityRef.current = clamped;
      return;
    }
    dispatchOpacityUpdate(api, clamped);
    scheduleOpacityCooldown(api);
  }

  async function handleToggleAlwaysOnTop() {
    const api = desktopPinnedCards();
    if (!api || !isFloating || alwaysOnTopPendingRef.current) return;
    alwaysOnTopPendingRef.current = true;
    try {
      await api.update(widget.id, { alwaysOnTop: !alwaysOnTop });
    } catch {
      if (mountedRef.current) setCardError(t(m.errorDesktopFailed));
    } finally {
      alwaysOnTopPendingRef.current = false;
    }
  }

  async function handleRemove() {
    if (busyRef.current || busy) return;
    busyRef.current = "remove";
    setBusy("remove");
    setCardError(null);
    setNeedsCloudSyncRetry(false);
    try {
      const api = desktopPinnedCards();
      if (api && isFloating) {
        await api.close(widget.id).catch(() => false);
      }
      await deletePinnedWidget(client, tenantId, widget.id);
      removePinnedWidgetFromCache(queryClient, tenantId, widget.id);
      onNotify("status", t(m.unpinnedStatus));
    } catch (error) {
      const key = describePinnedWidgetError(error);
      if (key === "notFound") {
        removePinnedWidgetFromCache(queryClient, tenantId, widget.id);
        return;
      }
      if (mountedRef.current) {
        setCardError(t(errorMessageForKey(key)));
      }
    } finally {
      busyRef.current = null;
      if (mountedRef.current) {
        setBusy(null);
        setConfirmingRemove(false);
      }
    }
  }

  return (
    <article
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-4 transition-colors",
        widget.size_preset === "wide" && "lg:col-span-2",
      )}
      data-size-preset={widget.size_preset}
      data-testid={`pinned-widget-card-${widget.id}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {editingTitle ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                aria-label={t(m.renameInputLabel)}
                className="h-8 min-w-0 basis-full flex-1 rounded-lg border border-border bg-background px-2.5 text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:basis-auto"
                maxLength={MAX_PINNED_WIDGET_TITLE_CHARS}
                onChange={(event) => setTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleSaveTitle();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setTitleDraft(widget.title);
                    setEditingTitle(false);
                    setCardError(null);
                  }
                }}
                type="text"
                value={titleDraft}
              />
              <Button
                data-voice-risk="never"
                disabled={busy !== null}
                onClick={() => void handleSaveTitle()}
                size="compact"
                tone="primary"
                type="button"
              >
                <Icon icon={Tick02Icon} size={13} />
                {t(m.saveRename)}
              </Button>
              <Button
                disabled={busy !== null}
                onClick={() => {
                  setTitleDraft(widget.title);
                  setEditingTitle(false);
                  setCardError(null);
                }}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(m.cancelAction)}
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {widget.title}
              </h2>
              <button
                aria-label={
                  compactAriaTarget(widget.title)
                    ? t(uxa.renamePinnedCardTarget, {
                        title: compactAriaTarget(widget.title),
                      })
                    : t(m.renameCard)
                }
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-9"
                onClick={() => {
                  setTitleDraft(widget.title);
                  setEditingTitle(true);
                  setCardError(null);
                }}
                title={t(m.renameCard)}
                type="button"
              >
                <Icon icon={PencilEdit01Icon} size={13} />
              </button>
              {isFloating || widget.desktop_pinned ? (
                <span className="inline-flex shrink-0 items-center rounded-full border border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-card-info-text)]">
                  {t(m.floatingBadge)}
                </span>
              ) : null}
            </div>
          )}
          <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
            {t(m.updatedAt, {
              time: formatUpdatedTimestamp(widget.updated_at, locale),
            })}
          </p>
        </div>

        <Link
          aria-label={
            compactAriaTarget(widget.title)
              ? t(uxa.openCardSourceChatTarget, {
                  title: compactAriaTarget(widget.title),
                })
              : undefined
          }
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={sourceChatHref}
        >
          {t(m.backToChat)}
          <Icon icon={ArrowUpRight01Icon} size={12} />
        </Link>
      </header>

      {headline || metrics.length > 0 ? (
        <div
          aria-label={t(m.summaryHeading)}
          className="flex flex-wrap items-center gap-1.5 text-xs"
        >
          {headline ? (
            <span className="min-w-0 truncate text-muted-foreground">
              {headline}
            </span>
          ) : null}
          {metrics.map((metric, idx) => (
            <span
              className={cn(
                "inline-flex items-baseline gap-1 rounded-md border px-2 py-0.5 text-[11px] tabular-nums",
                metricToneClasses(metric.tone),
              )}
              key={`${safeString(metric.label)}-${idx}`}
            >
              <span className="opacity-80">{safeString(metric.label)}</span>
              <span className="font-semibold">{safeString(metric.value)}</span>
            </span>
          ))}
        </div>
      ) : null}

      <div
        className="workspace-scrollbar overflow-y-auto rounded-xl bg-app-surface-soft/45"
        style={{ maxHeight: sizePreviewMaxHeight(widget.size_preset) }}
      >
        <HtmlFragmentFrame
          className="my-0"
          fullWidth
          source={source}
          title={safeString(widget.title)}
          widgetHtml={safeString(widget.html_fragment)}
        />
      </div>

      {replaceCandidates ? (
        <DesktopReplacePicker
          busy={busy !== null}
          candidates={replaceCandidates}
          onCancel={() => setReplaceCandidates(null)}
          onReplace={(replaceId) => void handleToggleFloat(replaceId)}
          targetTitle={widget.title}
        />
      ) : null}

      {cardError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          <span className="min-w-0 flex-1">{cardError}</span>
          {needsCloudSyncRetry ? (
            <Button
              disabled={busy !== null}
              onClick={() => void handleRetryCloudSync()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          ) : null}
        </div>
      ) : null}

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
        <div
          aria-label={t(m.sizeGroupLabel)}
          className="inline-flex items-center rounded-lg border border-border bg-muted/35 p-0.5"
          role="group"
        >
          {SIZE_PRESETS.map((preset) => {
            const active = widget.size_preset === preset;
            const sizeLabel = t(sizePresetLabel(preset));
            return (
              <button
                aria-label={
                  compactAriaTarget(widget.title)
                    ? t(uxa.resizePinnedCardTarget, {
                        size: sizeLabel,
                        title: compactAriaTarget(widget.title),
                      })
                    : undefined
                }
                aria-pressed={active}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  active
                    ? "bg-app-surface text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-voice-risk="never"
                disabled={busy !== null}
                key={preset}
                onClick={() => void handleChangeSize(preset)}
                type="button"
              >
                {sizeLabel}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {desktopAvailable ? (
            <Button
              aria-label={
                compactAriaTarget(widget.title)
                  ? t(
                      isFloating
                        ? uxa.closeFloatingCardTarget
                        : uxa.floatCardOnDesktopTarget,
                      { title: compactAriaTarget(widget.title) },
                    )
                  : undefined
              }
              data-voice-close={isFloating ? "" : undefined}
              data-voice-risk="never"
              disabled={busy !== null}
              onClick={() => void handleToggleFloat()}
              size="compact"
              tone={isFloating ? "primary" : "secondary"}
              type="button"
            >
              <Icon icon={ArrowUpRight01Icon} size={13} />
              {t(isFloating ? m.closeFloatingWindow : m.floatOnDesktop)}
            </Button>
          ) : null}

          {confirmingRemove ? (
            <div className="flex items-center gap-1">
              <Button
                aria-label={
                  compactAriaTarget(widget.title)
                    ? t(uxa.confirmRemovePinnedCardTarget, {
                        title: compactAriaTarget(widget.title),
                      })
                    : undefined
                }
                data-voice-risk="never"
                disabled={busy !== null}
                onClick={() => void handleRemove()}
                size="compact"
                tone="danger"
                type="button"
              >
                {t(busy === "remove" ? m.removingCard : m.confirmRemove)}
              </Button>
              <Button
                disabled={busy !== null}
                onClick={() => setConfirmingRemove(false)}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(m.cancelAction)}
              </Button>
            </div>
          ) : (
            <Button
              aria-label={
                compactAriaTarget(widget.title)
                  ? t(uxa.removePinnedCardTarget, {
                      title: compactAriaTarget(widget.title),
                    })
                  : undefined
              }
              data-voice-risk="never"
              disabled={busy !== null}
              onClick={() => setConfirmingRemove(true)}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={Delete02Icon} size={13} />
              {t(m.removeCard)}
            </Button>
          )}
        </div>
      </footer>

      {desktopAvailable && isFloating ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/25 px-3 py-2 text-[11px] text-muted-foreground">
          <label className="flex min-w-40 flex-1 items-center gap-2">
            <span className="shrink-0 font-medium tabular-nums text-foreground">
              {t(m.opacityLabel, { percent: opacityPercent })}
            </span>
            <input
              aria-label={t(m.opacityAriaLabel)}
              className="h-1.5 w-full cursor-pointer accent-primary"
              max={Math.round(MAX_DESKTOP_PINNED_CARD_OPACITY * 100)}
              min={Math.round(MIN_DESKTOP_PINNED_CARD_OPACITY * 100)}
              onChange={(event) =>
                handleOpacityChange(Number(event.target.value))
              }
              step={5}
              type="range"
              value={opacityPercent}
            />
          </label>
          <label className="flex cursor-pointer items-center gap-1.5 font-medium text-foreground">
            <input
              checked={alwaysOnTop}
              className="size-3.5 cursor-pointer rounded border-border accent-primary"
              onChange={() => void handleToggleAlwaysOnTop()}
              type="checkbox"
            />
            <span>{t(m.alwaysOnTop)}</span>
          </label>
        </div>
      ) : null}
    </article>
  );
}
