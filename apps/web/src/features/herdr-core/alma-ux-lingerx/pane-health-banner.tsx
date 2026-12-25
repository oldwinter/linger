import {
  Alert01Icon,
  ClipboardCopyIcon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { herdrCoreMessages as m } from "../herdr-core.messages";
import type {
  HerdrCoreTerminalHealth,
  HerdrCoreTerminalHealthWindowKind,
} from "../types";
import { useHerdrClipboard } from "../use-herdr-clipboard";
import { useHerdrInterfaceMode } from "../use-herdr-interface-mode";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  computeRemainingSecondsFromIso,
  formatCountdownDuration,
} from "./session-health-helpers";

function resolveWindowKindLabel(
  windowKind: HerdrCoreTerminalHealthWindowKind | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (windowKind) {
    case "session":
      return t(ux.paneHealthWindowSession);
    case "5h":
      return t(ux.paneHealthWindow5h);
    case "daily":
      return t(ux.paneHealthWindowDaily);
    case "weekly":
      return t(ux.paneHealthWindowWeekly);
    case "monthly":
      return t(ux.paneHealthWindowMonthly);
    default:
      return t(ux.paneHealthWindowDefault);
  }
}

export interface PaneHealthBannerProps {
  readonly health: HerdrCoreTerminalHealth | null | undefined;
  readonly onReconnect?: () => void;
  readonly reconnecting?: boolean;
  readonly className?: string;
}

/**
 * Actionable banner mounted at the top of `TerminalLightView` and observer /
 * live `LazyXtermView` surfaces when `terminal.health` reports `disconnected`
 * or `usage_limit`. Cleans up countdown timers on unmount and obeys the
 * Everyday / Engineering mode split.
 */
export function PaneHealthBanner({
  health,
  onReconnect,
  reconnecting = false,
  className,
}: PaneHealthBannerProps) {
  const t = useT();
  const simple = Boolean(useHerdrInterfaceMode()?.simple);
  const resumeCopy = useHerdrClipboard();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isUsageLimit = health?.kind === "usage_limit";
  const resetAt = isUsageLimit ? health?.reset_at : undefined;
  const remainingSeconds = isUsageLimit
    ? computeRemainingSecondsFromIso(resetAt, nowMs)
    : null;

  useEffect(() => {
    if (!isUsageLimit || !resetAt) return;
    setNowMs(Date.now());
    const initial = computeRemainingSecondsFromIso(resetAt, Date.now());
    if (initial === null || initial <= 0) return;
    const timer = window.setInterval(() => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      const next = computeRemainingSecondsFromIso(resetAt, currentNow);
      if (next === null || next <= 0) {
        window.clearInterval(timer);
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [isUsageLimit, resetAt]);

  if (!health || health.kind === "ok") {
    return null;
  }

  if (health.kind === "disconnected") {
    const resumeCmd = health.resume_cmd?.trim() || "";
    const copiedResume = Boolean(
      resumeCmd &&
      resumeCopy.state.status === "copied" &&
      resumeCopy.state.target === resumeCmd,
    );

    return (
      <div
        className={cn(
          "flex shrink-0 flex-col gap-1.5 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs",
          className,
        )}
        data-health-kind="disconnected"
        data-testid="herdr-pane-health-banner"
        role="alert"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-1.5">
            <Icon
              className="mt-0.5 shrink-0 text-[var(--app-status-danger-text)]"
              icon={Alert01Icon}
              size={14}
            />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-[var(--app-status-danger-text)]">
                {t(ux.paneHealthDisconnectedTitle)}
              </p>
              <p className="mt-0.5 leading-snug text-foreground/90 [overflow-wrap:anywhere]">
                {simple
                  ? t(ux.paneHealthDisconnectedBodySimple)
                  : health.message?.trim() ||
                    t(ux.paneHealthDisconnectedBodyExpert)}
              </p>
            </div>
          </div>

          {onReconnect ? (
            <Button
              className="shrink-0"
              data-testid="herdr-pane-health-reconnect"
              data-voice-risk="never"
              disabled={reconnecting}
              loading={reconnecting}
              onClick={onReconnect}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={12} />
              <span>{t(ux.paneHealthReconnectAction)}</span>
            </Button>
          ) : null}
        </div>

        {!simple && resumeCmd ? (
          <details
            className="min-w-0"
            data-testid="herdr-pane-health-resume-details"
          >
            <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
              {t(ux.paneHealthResumeCommandLabel)}
            </summary>
            <div className="mt-1 flex items-center justify-between gap-1.5 rounded-md border border-border bg-card px-2 py-1">
              <code
                className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground"
                title={resumeCmd}
              >
                {resumeCmd}
              </code>
              <Button
                aria-label={t(m.copyCommand)}
                data-testid="herdr-pane-health-copy-resume"
                onClick={() => resumeCopy.copy(resumeCmd)}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon
                  icon={copiedResume ? Tick02Icon : ClipboardCopyIcon}
                  size={11}
                />
                <span>
                  {copiedResume ? t(ux.turnCopied) : t(m.copyCommand)}
                </span>
              </Button>
            </div>
          </details>
        ) : null}
      </div>
    );
  }

  // health.kind === "usage_limit"
  const windowLabel = resolveWindowKindLabel(health.window_kind, t);
  const summaryLine =
    remainingSeconds !== null && remainingSeconds > 0
      ? t(ux.paneHealthUsageLimitWindowReset, {
          window: windowLabel,
          countdown: formatCountdownDuration(remainingSeconds),
        })
      : remainingSeconds === 0
        ? t(ux.paneHealthUsageLimitResetReady, { window: windowLabel })
        : windowLabel;

  return (
    <div
      className={cn(
        "flex shrink-0 flex-col gap-1 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs tabular-nums",
        className,
      )}
      data-health-kind="usage_limit"
      data-testid="herdr-pane-health-banner"
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--app-status-warning-text)]">
          <Icon icon={Alert01Icon} size={13} />
          <span>{t(ux.paneHealthUsageLimitTitle)}</span>
        </span>
        <span
          className="rounded-full border border-[var(--app-status-warning-border)] bg-card/85 px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-warning-text)] tabular-nums"
          data-testid="herdr-pane-health-countdown"
        >
          {summaryLine}
        </span>
      </div>
      <p className="leading-snug text-foreground/90 [overflow-wrap:anywhere]">
        {simple
          ? t(ux.paneHealthUsageLimitFallbackBody)
          : health.message?.trim() || t(ux.paneHealthUsageLimitFallbackBody)}
      </p>
    </div>
  );
}

/**
 * Crisp static attention badge for sidebar rows when `terminal.health.kind` is
 * `disconnected` or `usage_limit`. Uses zero pulsing or breathing animations.
 */
export function SidebarHealthBadge({
  health,
}: {
  readonly health: HerdrCoreTerminalHealth | null | undefined;
}) {
  const t = useT();
  const simple = Boolean(useHerdrInterfaceMode()?.simple);
  if (!health || health.kind === "ok") return null;

  const isDisconnected = health.kind === "disconnected";
  const label = t(
    isDisconnected ? ux.sidebarHealthDisconnected : ux.sidebarHealthUsageLimit,
  );
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none",
        isDisconnected
          ? "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]"
          : "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]",
      )}
      data-health-kind={health.kind}
      data-testid={`herdr-sidebar-health-${health.kind}`}
      title={simple ? label : health.message?.trim() || label}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          isDisconnected
            ? "bg-[var(--app-status-danger-text)]"
            : "bg-[var(--app-status-warning-text)]",
        )}
      />
      <span>{label}</span>
    </span>
  );
}
