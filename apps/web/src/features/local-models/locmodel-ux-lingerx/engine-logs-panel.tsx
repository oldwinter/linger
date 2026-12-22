import {
  ArrowDown02Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsUxMessages as ux } from "./local-models-ux.messages";
import {
  getDesktopLocalModelsUxBridge,
  ResetDefaultsActionButton,
} from "./reset-defaults-action";

export type EngineLogSourceId =
  | "omlx"
  | "llama-server"
  | "polystrata"
  | "local-daemon";

// Tighten bottom-pin thresholds so scrolling up even one line immediately
// freezes the reader's scroll position instead of snapping back on the next poll.
const AUTO_SCROLL_UNLOCK_THRESHOLD_PX = 4;
const AUTO_SCROLL_RELOCK_THRESHOLD_PX = 2;
const POLL_INTERVAL_MS = 3_000;

async function copyTextWithFallback(
  text: string,
  isStale: () => boolean,
): Promise<boolean> {
  if (isStale()) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return !isStale();
    } catch {
      if (isStale()) return false;
      // Fall through to legacy textarea copy only when this source copy is still active.
    }
  }
  if (isStale() || typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function EngineLogsPanel({
  client,
  computerId,
  failedModelId,
  isLocalDesktop = false,
  offline = false,
  onClose,
  onResetComplete,
  open,
  readOnly = false,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly failedModelId?: string;
  readonly isLocalDesktop?: boolean;
  readonly offline?: boolean;
  readonly onClose: () => void;
  readonly onResetComplete?: () => void;
  readonly open: boolean;
  readonly readOnly?: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const bridge = getDesktopLocalModelsUxBridge();
  const hasDesktopLogs = Boolean(isLocalDesktop && bridge?.getEngineLogs);

  const [selectedSource, setSelectedSource] = useState<
    EngineLogSourceId | undefined
  >(undefined);
  const [pollingPaused, setPollingPaused] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const copyRequestSeqRef = useRef(0);

  const logsQuery = useQuery({
    enabled: open && hasDesktopLogs,
    queryFn: async () => {
      if (!bridge?.getEngineLogs) {
        return null;
      }
      return bridge.getEngineLogs({
        lines: 300,
        ...(selectedSource ? { source: selectedSource } : {}),
      });
    },
    queryKey: [
      "local-models-ux",
      "engine-logs",
      computerId,
      selectedSource ?? "auto",
    ],
    refetchInterval:
      open && hasDesktopLogs && !pollingPaused ? POLL_INTERVAL_MS : false,
    retry: false,
  });

  const data = logsQuery.data;
  const activeSource: EngineLogSourceId =
    selectedSource ?? data?.source ?? "omlx";
  const activeSourceRef = useRef<EngineLogSourceId>(activeSource);
  const sources = data?.sources ?? [
    { available: false, id: "omlx" as const, label: "oMLX" },
    { available: false, id: "llama-server" as const, label: "llama-server" },
    { available: false, id: "polystrata" as const, label: "PolyStrata" },
    { available: false, id: "local-daemon" as const, label: "Local Daemon" },
  ];
  const sourceMatches =
    !selectedSource || !data || data.source === selectedSource;
  const lines = sourceMatches ? (data?.lines ?? []) : [];
  const lineCount = lines.length;
  const latestLineKey =
    lineCount > 0 ? `${activeSource}:${lineCount}:${lines[lineCount - 1]}` : "";

  // Auto-pin to bottom whenever new lines arrive AND user has not scrolled up.
  useEffect(() => {
    if (!open || !autoFollow) return;
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [autoFollow, latestLineKey, open]);

  // Whenever the effective active log source changes (either via manual tab
  // click or automatic fallback when data.source shifts), immediately bump the
  // copy generation token and clear stale timers so an in-flight copy from the
  // previous source can never fall back to execCommand or show a stale toast.
  useEffect(() => {
    if (activeSourceRef.current !== activeSource) {
      activeSourceRef.current = activeSource;
      copyRequestSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopied(false);
    }
  }, [activeSource]);

  useEffect(() => {
    return () => {
      copyRequestSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  if (!open) return null;

  function resetCopyFeedback() {
    copyRequestSeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
  }

  function handleScroll() {
    const el = scrollerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > AUTO_SCROLL_UNLOCK_THRESHOLD_PX) {
      if (autoFollow) setAutoFollow(false);
    } else if (distanceFromBottom <= AUTO_SCROLL_RELOCK_THRESHOLD_PX) {
      if (!autoFollow) setAutoFollow(true);
    }
  }

  function jumpToBottom() {
    const el = scrollerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    setAutoFollow(true);
  }

  async function handleCopyLogs() {
    if (lines.length === 0) return;
    const seq = ++copyRequestSeqRef.current;
    const sourceAtStart = activeSource;
    const isStale = () =>
      seq !== copyRequestSeqRef.current ||
      activeSourceRef.current !== sourceAtStart;
    const ok = await copyTextWithFallback(lines.join("\n"), isStale);
    if (isStale()) return;
    if (ok) {
      setCopied(true);
      showToast({ message: t(ux.logsCopySuccessToast), tone: "success" });
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (seq !== copyRequestSeqRef.current) return;
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } else {
      showToast({ message: t(ux.logsCopyFailedToast), tone: "danger" });
    }
  }

  const activeSourceLabel =
    sources.find((item) => item.id === activeSource)?.label ?? activeSource;

  return (
    <section
      aria-label={t(ux.logsTitle)}
      className="mt-4 overflow-hidden rounded-2xl border border-border bg-card shadow-outline"
      data-engine-logs-panel=""
    >
      {/* Header Bar */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={ComputerTerminal01Icon}
              size={15}
            />
            <h2 className="text-sm font-medium text-foreground">
              {t(ux.logsTitle)}
            </h2>
            <span className="town-badge town-badge-neutral">
              {t(ux.logsOfflineRedactedBadge)}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(ux.logsSubtitle)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {!readOnly ? (
            <ResetDefaultsActionButton
              client={client}
              computerId={computerId}
              disabled={offline}
              isLocalDesktop={isLocalDesktop}
              modelId={failedModelId}
              onResetComplete={onResetComplete}
              tenantId={tenantId}
              tone="subtle"
            />
          ) : null}
          <Button
            aria-label={t(ux.logsCloseButton)}
            data-engine-logs-close=""
            data-voice-close=""
            onClick={onClose}
            size="compactIcon"
            title={t(ux.logsCloseButton)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      </div>

      {!hasDesktopLogs ? (
        <div className="px-4 py-6 text-center">
          <p className="text-sm font-medium text-foreground">
            {t(ux.logsDesktopOnlyTitle)}
          </p>
          <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
            {t(ux.logsDesktopOnlyBody)}
          </p>
        </div>
      ) : (
        <div className="space-y-3 p-4">
          {/* Source Selector + Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              className="flex flex-wrap items-center gap-1.5"
              data-engine-logs-sources=""
              role="tablist"
            >
              {sources.map((src) => {
                const selected = src.id === activeSource;
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                      selected
                        ? "border-border bg-muted text-foreground shadow-xs"
                        : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                    data-engine-log-source={src.id}
                    key={src.id}
                    onClick={() => {
                      resetCopyFeedback();
                      setSelectedSource(src.id);
                      setAutoFollow(true);
                    }}
                    role="tab"
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 rounded-full",
                        src.available
                          ? "bg-telemetry-ok"
                          : "bg-muted-foreground/35",
                      )}
                    />
                    <span>{src.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                data-engine-logs-copy=""
                disabled={lines.length === 0}
                onClick={() => void handleCopyLogs()}
                size="compact"
                tone="subtle"
              >
                <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
                <span>
                  {copied ? t(ux.logsCopiedButton) : t(ux.logsCopyButton)}
                </span>
              </Button>
              <Button
                aria-pressed={pollingPaused}
                data-engine-logs-poll-toggle=""
                onClick={() => setPollingPaused((prev) => !prev)}
                size="compact"
                tone="ghost"
              >
                <Icon icon={pollingPaused ? PlayIcon : PauseIcon} size={13} />
                <span>
                  {pollingPaused
                    ? t(ux.logsResumePolling)
                    : t(ux.logsPausePolling)}
                </span>
              </Button>
              <Button
                data-engine-logs-refresh=""
                loading={logsQuery.isFetching}
                onClick={() => void logsQuery.refetch()}
                size="compact"
                tone="ghost"
              >
                {logsQuery.isFetching ? null : (
                  <Icon icon={RefreshIcon} size={13} />
                )}
                <span>{t(ux.logsRefreshButton)}</span>
              </Button>
            </div>
          </div>

          {/* Scrollable Log Viewport with Smart Auto-Scroll Lock */}
          <div className="relative overflow-hidden rounded-xl border border-border/80 bg-muted/35 dark:bg-black/40">
            <div
              className="h-72 overflow-y-auto overflow-x-auto px-3 py-2.5 font-mono text-[11.5px] leading-5 tabular-nums text-foreground/90 sm:h-80"
              data-auto-follow={autoFollow ? "true" : "false"}
              data-engine-logs-scroller=""
              onScroll={handleScroll}
              ref={scrollerRef}
              role="log"
            >
              {lines.length === 0 ? (
                <p className="py-10 text-center font-sans text-xs text-muted-foreground">
                  {t(ux.logsEmptyBody, { source: activeSourceLabel })}
                </p>
              ) : (
                <pre className="m-0 whitespace-pre">{lines.join("\n")}</pre>
              )}
            </div>

            {!autoFollow && lines.length > 0 ? (
              <button
                className="absolute right-3 bottom-3 inline-flex items-center gap-1.5 rounded-full border border-border bg-card/95 px-3 py-1.5 text-xs font-medium text-foreground shadow-md backdrop-blur-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-engine-logs-scroll-bottom=""
                onClick={jumpToBottom}
                type="button"
              >
                <Icon icon={ArrowDown02Icon} size={13} />
                <span>{t(ux.logsJumpToBottom)}</span>
              </button>
            ) : null}
          </div>

          {/* Compact Footer Metadata */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-muted-foreground">
            <div className="flex flex-wrap items-center gap-2">
              <span>{t(ux.logsLineCount, { count: lineCount })}</span>
              {sourceMatches && data?.truncated ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t(ux.logsTruncatedNotice)}</span>
                </>
              ) : null}
            </div>
            <span>
              {autoFollow
                ? t(ux.logsAutoFollowActive)
                : t(ux.logsAutoFollowPaused)}
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
