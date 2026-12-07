import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  LayoutGridIcon,
  PinIcon,
  PinOffIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { desktopPinnedCards } from "@/app/desktop-shell";
import { Icon } from "@/components/ui/icon";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  DesktopReplacePicker,
  type ReplaceableFloatingWindow,
} from "./desktop-replace-picker";
import {
  createPinnedWidget,
  deletePinnedWidget,
  describePinnedWidgetError,
  findMatchingPinnedWidget,
  MAX_PINNED_WIDGET_HTML_BYTES,
  normalizePinnedWidgetTitle,
  pinnedWidgetsPath,
  pinnedWidgetsQueryOptions,
  removePinnedWidgetFromCache,
  updatePinnedWidget,
  upsertPinnedWidgetInCache,
  useDesktopPinnedCardsState,
  utf8ByteLength,
  type PinnedWidget,
  type PinnedWidgetErrorKey,
} from "./pinned-widgets-api";
import { pinnedWidgetsMessages as m } from "./pinned-widgets.messages";

export interface FragmentPinContext {
  readonly tenantId: string;
  readonly sourceRoomId: string;
  readonly sourceMessageId: string;
}

const statusFeedbackMs = 3600;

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

/**
 * Renders the permanent lightweight pin trigger and optional Desktop pop-out
 * control for an inline chat HTML card. Gracefully renders nothing outside a
 * TeamHub runtime (such as standalone fragment unit tests).
 */
export function FragmentPinControl({
  html,
  pinContext,
  title,
}: {
  html: string;
  pinContext: FragmentPinContext;
  title: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  if (!runtime) return null;
  return (
    <ConnectedFragmentPinControl
      client={runtime.client}
      html={html}
      pinContext={pinContext}
      title={title}
    />
  );
}

function ConnectedFragmentPinControl({
  client,
  html,
  pinContext,
  title,
}: {
  client: NonNullable<ReturnType<typeof useOptionalTeamHubRuntime>>["client"];
  html: string;
  pinContext: FragmentPinContext;
  title: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const inRouter = useInRouterContext();
  const desktopState = useDesktopPinnedCardsState();
  const [busyAction, setBusyAction] = useState<"pin" | "float" | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: "status" | "error";
    text: string;
    showWallLink?: boolean;
  } | null>(null);
  const [replaceCandidates, setReplaceCandidates] = useState<
    readonly ReplaceableFloatingWindow[] | null
  >(null);
  const mountedRef = useRef(true);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    };
  }, []);

  const listQuery = useQuery(
    pinnedWidgetsQueryOptions(client, pinContext.tenantId),
  );
  const items = listQuery.data?.items ?? [];
  const pinnedWidget = findMatchingPinnedWidget(
    items,
    pinContext.sourceRoomId,
    pinContext.sourceMessageId,
    title,
    html,
  );
  const isPinned = Boolean(pinnedWidget);
  const isFloating = Boolean(
    pinnedWidget && desktopState.byWidgetId.has(pinnedWidget.id),
  );
  const safeTitle = normalizePinnedWidgetTitle(title, t(m.untitledCard));
  const wallHref = pinnedWidgetsPath(pinContext.tenantId);

  function scheduleStatusClear() {
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      if (mountedRef.current) setFeedback(null);
    }, statusFeedbackMs);
  }

  function pauseStatusClear() {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
  }

  function showStatus(text: string, showWallLink = false) {
    if (!mountedRef.current) return;
    setFeedback({ kind: "status", text, showWallLink });
    scheduleStatusClear();
  }

  function showError(text: string) {
    if (!mountedRef.current) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setFeedback({ kind: "error", text });
  }

  function collectReplaceCandidates(
    excludeId?: string,
  ): ReplaceableFloatingWindow[] {
    const out: ReplaceableFloatingWindow[] = [];
    const seen = new Set<string>();
    for (const win of desktopState.items) {
      if (win.widgetId === excludeId || seen.has(win.widgetId)) continue;
      seen.add(win.widgetId);
      out.push({ widgetId: win.widgetId, title: win.title });
    }
    for (const item of items) {
      if (!item.desktop_pinned || item.id === excludeId || seen.has(item.id)) {
        continue;
      }
      seen.add(item.id);
      out.push({ widgetId: item.id, title: item.title });
    }
    return out;
  }

  async function ensureCloudPinned(): Promise<PinnedWidget | null> {
    if (pinnedWidget) return pinnedWidget;
    if (utf8ByteLength(html) > MAX_PINNED_WIDGET_HTML_BYTES) {
      showError(t(m.errorPayloadTooLarge));
      return null;
    }
    const created = await createPinnedWidget(client, pinContext.tenantId, {
      source_room_id: pinContext.sourceRoomId,
      source_message_id: pinContext.sourceMessageId,
      title: safeTitle,
      html_fragment: html,
      size_preset: "medium",
      desktop_pinned: false,
    });
    upsertPinnedWidgetInCache(queryClient, pinContext.tenantId, created);
    return created;
  }

  async function handleTogglePin() {
    if (busyAction) return;
    setBusyAction("pin");
    setReplaceCandidates(null);
    try {
      if (pinnedWidget) {
        const api = desktopPinnedCards();
        if (api && desktopState.byWidgetId.has(pinnedWidget.id)) {
          await api.close(pinnedWidget.id).catch(() => false);
        }
        await deletePinnedWidget(client, pinContext.tenantId, pinnedWidget.id);
        removePinnedWidgetFromCache(
          queryClient,
          pinContext.tenantId,
          pinnedWidget.id,
        );
        showStatus(t(m.unpinnedStatus));
      } else {
        const created = await ensureCloudPinned();
        if (created) {
          showStatus(t(m.pinnedStatus), true);
        }
      }
    } catch (error) {
      const key = describePinnedWidgetError(error);
      if (key === "notFound" && pinnedWidget) {
        removePinnedWidgetFromCache(
          queryClient,
          pinContext.tenantId,
          pinnedWidget.id,
        );
      }
      showError(t(errorMessageForKey(key)));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleDesktopFloat(replaceWidgetId?: string) {
    const api = desktopPinnedCards();
    if (!api || busyAction) return;
    setBusyAction("float");
    try {
      if (pinnedWidget && isFloating && !replaceWidgetId) {
        await api.close(pinnedWidget.id);
        const updated = await updatePinnedWidget(
          client,
          pinContext.tenantId,
          pinnedWidget.id,
          { desktop_pinned: false },
        ).catch(() => null);
        if (updated) {
          upsertPinnedWidgetInCache(queryClient, pinContext.tenantId, updated);
        }
        setReplaceCandidates(null);
        showStatus(t(m.floatingClosedStatus));
        return;
      }

      const widget = await ensureCloudPinned();
      if (!widget) return;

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
          const candidates = collectReplaceCandidates(widget.id);
          if (mountedRef.current) setReplaceCandidates(candidates);
          showError(t(m.errorDesktopLimit));
          return;
        }
        if (openResult.code === "PAYLOAD_TOO_LARGE") {
          showError(t(m.errorPayloadTooLarge));
          return;
        }
        showError(t(m.errorDesktopFailed));
        return;
      }

      if (replaceWidgetId) {
        const released = await updatePinnedWidget(
          client,
          pinContext.tenantId,
          replaceWidgetId,
          { desktop_pinned: false },
        ).catch(() => null);
        if (released) {
          upsertPinnedWidgetInCache(queryClient, pinContext.tenantId, released);
        }
      }

      try {
        const updated = await updatePinnedWidget(
          client,
          pinContext.tenantId,
          widget.id,
          { desktop_pinned: true },
        );
        upsertPinnedWidgetInCache(queryClient, pinContext.tenantId, updated);
      } catch (error) {
        const key = describePinnedWidgetError(error);
        if (key === "desktopLimit") {
          await api.close(widget.id).catch(() => false);
          if (mountedRef.current) {
            setReplaceCandidates(collectReplaceCandidates(widget.id));
          }
          showError(t(m.errorDesktopLimit));
          return;
        }
        // Floating window is open locally even if optional cloud flag sync failed.
      }

      if (mountedRef.current) setReplaceCandidates(null);
      showStatus(t(m.floatingOpenedStatus), true);
    } catch (error) {
      showError(t(errorMessageForKey(describePinnedWidgetError(error))));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1">
        {feedback ? (
          <div
            className={cn(
              "inline-flex max-w-72 items-start gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium shadow-sm",
              feedback.kind === "status"
                ? "border-app-border bg-app-surface text-app-ink"
                : "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
            )}
            onBlur={() => {
              if (feedback.kind === "status") scheduleStatusClear();
            }}
            onFocus={pauseStatusClear}
            onMouseEnter={pauseStatusClear}
            onMouseLeave={() => {
              if (feedback.kind === "status") scheduleStatusClear();
            }}
            role={feedback.kind === "error" ? "alert" : "status"}
          >
            <span className="[overflow-wrap:anywhere]">{feedback.text}</span>
            {feedback.showWallLink && inRouter ? (
              <Link
                className="inline-flex shrink-0 items-center gap-0.5 underline underline-offset-2 hover:opacity-80"
                to={wallHref}
              >
                <Icon icon={LayoutGridIcon} size={11} />
                {t(m.openWallLink)}
              </Link>
            ) : null}
            {feedback.kind === "error" ? (
              <button
                aria-label={t(commonMessages.close)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded opacity-75 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                data-voice-close
                onClick={() => setFeedback(null)}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            ) : null}
          </div>
        ) : null}

        {desktopState.available ? (
          <button
            aria-label={t(
              isFloating ? m.closeFloatingWindow : m.floatOnDesktop,
            )}
            aria-pressed={isFloating}
            className={cn(
              "flex size-8 items-center justify-center rounded-md border shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:pointer-events-none disabled:opacity-50",
              isFloating
                ? "border-primary bg-primary text-primary-foreground hover:opacity-90"
                : "border-app-border bg-app-surface text-app-muted hover:bg-app-hover hover:text-app-ink",
            )}
            data-testid="fragment-desktop-float-button"
            data-voice-close={isFloating ? "" : undefined}
            disabled={busyAction !== null}
            onClick={() => void handleDesktopFloat()}
            title={t(isFloating ? m.closeFloatingWindow : m.floatOnDesktop)}
            type="button"
          >
            <Icon icon={ArrowUpRight01Icon} size={14} />
          </button>
        ) : null}

        <button
          aria-label={t(isPinned ? m.unpinCard : m.pinCard)}
          aria-pressed={isPinned}
          className={cn(
            "flex size-8 items-center justify-center rounded-md border shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:pointer-events-none disabled:opacity-50",
            isPinned
              ? "border-primary bg-primary text-primary-foreground hover:opacity-90"
              : "border-app-border bg-app-surface text-app-muted hover:bg-app-hover hover:text-app-ink",
          )}
          data-pinned={isPinned ? "true" : "false"}
          data-testid="fragment-pin-button"
          disabled={busyAction !== null}
          onClick={() => void handleTogglePin()}
          title={t(
            busyAction === "pin"
              ? isPinned
                ? m.unpinningCard
                : m.pinningCard
              : isPinned
                ? m.unpinCard
                : m.pinCard,
          )}
          type="button"
        >
          <Icon icon={isPinned ? PinOffIcon : PinIcon} size={14} />
        </button>
      </div>

      {replaceCandidates ? (
        <div className="w-68 max-w-[85vw]">
          <DesktopReplacePicker
            busy={busyAction !== null}
            candidates={replaceCandidates}
            onCancel={() => setReplaceCandidates(null)}
            onReplace={(replaceId) => void handleDesktopFloat(replaceId)}
            targetTitle={safeTitle}
          />
        </div>
      ) : null}
    </div>
  );
}
