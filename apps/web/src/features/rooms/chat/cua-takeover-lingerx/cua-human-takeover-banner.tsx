import {
  KeyboardIcon,
  MouseLeftClick01Icon,
  PauseIcon,
  PlayIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { CuaHumanTakeoverState } from "@/features/open-kitchen/open-kitchen-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cuaHumanTakeoverMessages as m } from "./cua-human-takeover.messages";
import {
  computeCountdownPercent,
  computeDisplayRemainingMs,
  formatRemainingSeconds,
  resolveEffectiveDelaySeconds,
} from "./cua-human-takeover-model";
import {
  keepCuaHumanControl,
  resumeCuaHumanTakeoverNow,
  stopCuaHumanControl,
  useCuaHumanTakeoverState,
} from "./cua-human-takeover-store";

export interface CuaHumanTakeoverBannerProps {
  readonly className?: string;
  /** Optional explicit state override for unit tests or isolated previews. */
  readonly stateOverride?: CuaHumanTakeoverState | null;
  readonly onResumeNow?: () => Promise<{ readonly ok: boolean }> | void;
  readonly onKeepControl?: () => Promise<{ readonly ok: boolean }> | void;
  readonly onStopControl?: () => Promise<{ readonly ok: boolean }> | void;
}

/**
 * Calm, Raycast-styled runtime pause strip shown only while real human
 * mouse/keyboard input has paused local computer control. Zero visual noise
 * when unpaused.
 */
export function CuaHumanTakeoverBanner({
  className,
  onKeepControl,
  onResumeNow,
  onStopControl,
  stateOverride,
}: CuaHumanTakeoverBannerProps) {
  const t = useT();
  const liveState = useCuaHumanTakeoverState();
  const state = stateOverride !== undefined ? stateOverride : liveState;

  const isCountdown = state?.status === "paused_countdown";
  const isManual = state?.status === "paused_manual";
  const isVisible = Boolean(state && state.paused && (isCountdown || isManual));

  const anchorKey = state
    ? `${state.status}:${state.remainingMs}:${state.updatedAt}`
    : "idle";
  const [anchor, setAnchor] = useState(() => ({
    key: anchorKey,
    monoMs: performance.now(),
  }));
  if (anchor.key !== anchorKey) {
    setAnchor({ key: anchorKey, monoMs: performance.now() });
  }

  const [tickNow, setTickNow] = useState(() => performance.now());
  const [pendingAction, setPendingAction] = useState<
    "resume" | "keep" | "stop" | null
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isCountdown) return;
    const timer = window.setInterval(() => {
      setTickNow(performance.now());
    }, 100);
    return () => {
      window.clearInterval(timer);
    };
  }, [isCountdown, anchorKey]);

  if (!isVisible || !state) {
    return null;
  }

  const remainingMs = isCountdown
    ? computeDisplayRemainingMs(
        state.remainingMs,
        anchor.monoMs,
        Math.max(tickNow, anchor.monoMs),
      )
    : 0;
  const delaySeconds = resolveEffectiveDelaySeconds(state);
  const totalDelayMs =
    state.resumeDelayMs > 0 ? state.resumeDelayMs : delaySeconds * 1000;
  const percent = isCountdown
    ? computeCountdownPercent(remainingMs, totalDelayMs)
    : 0;
  const remainingLabel = formatRemainingSeconds(remainingMs);

  async function runAction(
    kind: "resume" | "keep" | "stop",
    fn: () => Promise<{ readonly ok: boolean } | void> | void,
  ) {
    if (busyRef.current || pendingAction !== null) return;
    busyRef.current = true;
    setPendingAction(kind);
    setActionError(null);
    try {
      const res = await fn();
      if (res && !res.ok && mountedRef.current) {
        setActionError(t(m.controlError));
      }
    } catch {
      if (mountedRef.current) {
        setActionError(t(m.controlError));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setPendingAction(null);
      }
    }
  }

  const inputIcon =
    state.lastInputKind === "keyboard"
      ? KeyboardIcon
      : state.lastInputKind === "pointer" || state.lastInputKind === "scroll"
        ? MouseLeftClick01Icon
        : PauseIcon;

  const statusText =
    pendingAction === "resume"
      ? t(m.bannerResumingCopy)
      : isCountdown
        ? t(m.bannerCountdownCopy, {
            delay: delaySeconds,
            remaining: remainingLabel,
          })
        : t(m.bannerManualCopy);

  return (
    <section
      aria-label={t(m.bannerAriaLabel)}
      className={cn(
        "mb-2 overflow-hidden rounded-xl border bg-card shadow-xs transition-colors duration-150 motion-reduce:transition-none",
        isCountdown
          ? "border-(--app-status-warning-border)/60"
          : "border-border",
        className,
      )}
      data-state={state.status}
      data-testid="cua-human-takeover-banner"
    >
      <div className="flex flex-col gap-2.5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
          <span
            aria-hidden="true"
            className={cn(
              "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg ring-1 sm:mt-0",
              isCountdown
                ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text) ring-(--app-status-warning-border)/45"
                : "bg-muted/70 text-foreground/80 ring-border",
            )}
          >
            <Icon icon={inputIcon} size={14} />
          </span>

          <div className="min-w-0 flex-1">
            <p
              aria-live={isCountdown ? "off" : "polite"}
              className="text-xs font-medium leading-5 text-foreground tabular-nums"
              data-testid="cua-human-takeover-status-text"
              role="status"
            >
              {statusText}
            </p>
            {actionError ? (
              <p
                className="mt-1 text-[11px] leading-4 text-app-danger"
                role="alert"
              >
                {actionError}
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-9 sm:pl-0">
          <Button
            data-testid="cua-human-takeover-resume-btn"
            data-voice-risk="never"
            disabled={pendingAction !== null}
            loading={pendingAction === "resume"}
            onClick={() =>
              void runAction("resume", onResumeNow ?? resumeCuaHumanTakeoverNow)
            }
            size="compact"
            tone="primary"
          >
            <Icon icon={PlayIcon} size={12} />
            <span>{t(m.bannerResumeNowAction)}</span>
          </Button>

          {isCountdown ? (
            <Button
              data-testid="cua-human-takeover-keep-btn"
              data-voice-risk="never"
              disabled={pendingAction !== null}
              loading={pendingAction === "keep"}
              onClick={() =>
                void runAction("keep", onKeepControl ?? keepCuaHumanControl)
              }
              size="compact"
              tone="secondary"
            >
              <Icon icon={PauseIcon} size={12} />
              <span>{t(m.bannerKeepControlAction)}</span>
            </Button>
          ) : (
            <Button
              data-testid="cua-human-takeover-stop-btn"
              data-voice-risk="never"
              disabled={pendingAction !== null}
              loading={pendingAction === "stop"}
              onClick={() =>
                void runAction("stop", onStopControl ?? stopCuaHumanControl)
              }
              size="compact"
              tone="danger"
            >
              <Icon icon={StopIcon} size={12} />
              <span>{t(m.bannerStopControlAction)}</span>
            </Button>
          )}
        </div>
      </div>

      {isCountdown ? (
        <div
          aria-label={t(m.bannerProgressAria)}
          aria-valuemax={totalDelayMs}
          aria-valuemin={0}
          aria-valuenow={remainingMs}
          className="h-[2px] w-full bg-(--app-progress-track)"
          data-testid="cua-human-takeover-progress"
          role="progressbar"
        >
          <div
            className="h-full bg-app-warning transition-[width] duration-100 ease-linear motion-reduce:transition-none"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
    </section>
  );
}
