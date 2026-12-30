import {
  Alert02Icon,
  KeyboardIcon,
  MouseLeftClick01Icon,
  PauseIcon,
  PlayIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type {
  CuaHumanTakeoverHintCapsule,
  CuaHumanTakeoverState,
} from "@/features/open-kitchen/open-kitchen-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cuaHumanTakeoverMessages as m } from "./cua-human-takeover.messages";
import {
  computeCountdownPercent,
  computeDisplayRemainingMs,
  formatRemainingSeconds,
  type ResolvedRoomHumanTakeoverView,
  resolveEffectiveDelaySeconds,
  resolveRoomHumanTakeoverView,
} from "./cua-human-takeover-model";
import {
  keepCuaHumanControl,
  resumeCuaHumanTakeoverNow,
  stopCuaHumanControl,
  useCuaHumanTakeoverState,
} from "./cua-human-takeover-store";
import { CuaTakeoverHintCapsuleStrip } from "./cua-takeover-hint-capsule-strip";

export interface CuaHumanTakeoverBannerProps {
  readonly className?: string;
  readonly roomId?: string;
  readonly sessionId?: string;
  /** Optional explicit state override for unit tests or isolated previews. */
  readonly stateOverride?: CuaHumanTakeoverState | null;
  readonly onResumeNow?: () => Promise<{ readonly ok: boolean }> | void;
  readonly onKeepControl?: () => Promise<{ readonly ok: boolean }> | void;
  readonly onStopControl?: () => Promise<{ readonly ok: boolean }> | void;
  readonly onRememberCapsule?: (
    capsule: CuaHumanTakeoverHintCapsule,
  ) => Promise<{ readonly ok: boolean }> | void;
  readonly onDismissCapsule?: (
    capsule: CuaHumanTakeoverHintCapsule,
  ) => Promise<{ readonly ok: boolean }> | void;
}

function CuaHumanTakeoverBannerActions({
  controlsAvailable,
  isCountdown,
  isRunningListenerFault,
  onKeep,
  onResume,
  onStop,
  pendingAction,
}: {
  readonly controlsAvailable: boolean;
  readonly isCountdown: boolean;
  readonly isRunningListenerFault: boolean;
  readonly onKeep: () => void;
  readonly onResume: () => void;
  readonly onStop: () => void;
  readonly pendingAction: "resume" | "keep" | "stop" | null;
}) {
  const t = useT();
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-9 sm:pl-0">
      {!isRunningListenerFault ? (
        <Button
          data-testid="cua-human-takeover-resume-btn"
          data-voice-risk="never"
          disabled={!controlsAvailable || pendingAction !== null}
          loading={pendingAction === "resume"}
          onClick={onResume}
          size="compact"
          tone="primary"
        >
          <Icon icon={PlayIcon} size={12} />
          <span>{t(m.bannerResumeNowAction)}</span>
        </Button>
      ) : null}

      {isCountdown ? (
        <Button
          data-testid="cua-human-takeover-keep-btn"
          data-voice-risk="never"
          disabled={!controlsAvailable || pendingAction !== null}
          loading={pendingAction === "keep"}
          onClick={onKeep}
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
          disabled={!controlsAvailable || pendingAction !== null}
          loading={pendingAction === "stop"}
          onClick={onStop}
          size="compact"
          tone="danger"
        >
          <Icon icon={StopIcon} size={12} />
          <span>{t(m.bannerStopControlAction)}</span>
        </Button>
      )}
    </div>
  );
}

/**
 * Calm, Raycast-styled runtime pause strip shown only while real human
 * mouse/keyboard input has paused local computer control for this room.
 * Zero visual noise when unpaused.
 */
export function CuaHumanTakeoverBanner(props: CuaHumanTakeoverBannerProps) {
  const live = useCuaHumanTakeoverState();
  const { roomId, stateOverride } = props;
  const state = stateOverride !== undefined ? stateOverride : live.state;
  if (!state) return null;
  const view = resolveRoomHumanTakeoverView(state, roomId);
  if (!view.isVisible && !view.pendingCapsule) return null;

  return (
    <TakeoverContent
      {...props}
      controlsAvailable={stateOverride !== undefined || live.connectedToDaemon}
      key={JSON.stringify([roomId, view.pauseId])}
      state={state}
      view={view}
    />
  );
}

function TakeoverContent({
  className,
  controlsAvailable,
  onDismissCapsule,
  onKeepControl,
  onRememberCapsule,
  onResumeNow,
  onStopControl,
  roomId,
  state,
  view,
}: CuaHumanTakeoverBannerProps & {
  controlsAvailable: boolean;
  state: CuaHumanTakeoverState;
  view: ResolvedRoomHumanTakeoverView;
}) {
  const t = useT();
  const { isCountdown, isRunningListenerFault, isVisible, pendingCapsule } =
    view;
  const anchorKey = `${state.stateSeq ?? 0}:${view.status}:${view.remainingMs}:${state.updatedAt}`;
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

  if (!isVisible && pendingCapsule) {
    return (
      <CuaTakeoverHintCapsuleStrip
        key={pendingCapsule.capsuleId}
        capsule={pendingCapsule}
        className={className}
        controlsAvailable={controlsAvailable}
        onDismiss={onDismissCapsule}
        onRemember={onRememberCapsule}
        roomId={roomId}
      />
    );
  }

  const remainingMs = isCountdown
    ? computeDisplayRemainingMs(
        view.remainingMs,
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
  const effectivePauseId = isRunningListenerFault ? undefined : view.pauseId;
  const controlOptions = {
    ...(effectivePauseId ? { pauseId: effectivePauseId } : {}),
    ...(isRunningListenerFault
      ? {
          reason: "listener_unavailable" as const,
          ...(view.faultStopToken
            ? { faultStopToken: view.faultStopToken }
            : {}),
          ...(view.monitorGeneration !== undefined
            ? { monitorGeneration: view.monitorGeneration }
            : {}),
        }
      : {}),
    ...(roomId ? { roomId } : {}),
    scope: roomId ? ("room" as const) : ("device" as const),
  };

  async function runAction(
    kind: "resume" | "keep" | "stop",
    fn: () => Promise<{ readonly ok: boolean } | void> | void,
  ) {
    if (busyRef.current || pendingAction !== null || !controlsAvailable) return;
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

  const inputIcon = isRunningListenerFault
    ? Alert02Icon
    : view.lastInputKind === "keyboard"
      ? KeyboardIcon
      : view.lastInputKind === "pointer" || view.lastInputKind === "scroll"
        ? MouseLeftClick01Icon
        : PauseIcon;

  const statusText = isRunningListenerFault
    ? state.listenerHealth === "unavailable"
      ? t(m.bannerListenerUnavailableCopy)
      : t(m.bannerListenerSlowRunningCopy)
    : pendingAction === "resume"
      ? t(m.bannerResumingCopy)
      : isCountdown
        ? t(m.bannerCountdownCopy, {
            delay: delaySeconds,
            remaining: remainingLabel,
          })
        : t(m.bannerManualCopy);

  const bannerDataState = isRunningListenerFault
    ? state.listenerHealth === "unavailable"
      ? "listener_unavailable"
      : "listener_degraded"
    : view.status;

  const bannerSection = (
    <section
      aria-label={t(m.bannerAriaLabel)}
      className={cn(
        "mb-2 overflow-hidden rounded-xl border bg-card shadow-xs transition-colors duration-150 motion-reduce:transition-none",
        isCountdown || isRunningListenerFault
          ? "border-(--app-status-warning-border)/60"
          : "border-border",
        className,
      )}
      data-pause-id={effectivePauseId ?? ""}
      data-state={bannerDataState}
      data-testid="cua-human-takeover-banner"
    >
      <div className="flex flex-col gap-2.5 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
          <span
            aria-hidden="true"
            className={cn(
              "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg ring-1 sm:mt-0",
              isCountdown || isRunningListenerFault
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
              data-testid={
                isRunningListenerFault
                  ? "cua-human-takeover-banner-degraded"
                  : "cua-human-takeover-status-text"
              }
              role="status"
            >
              {statusText}
            </p>
            {!isRunningListenerFault &&
            (state.listenerDegraded ||
              state.listenerHealth === "unavailable") ? (
              <p
                className="mt-0.5 text-[11px] leading-4 text-(--app-status-warning-text)"
                data-testid="cua-human-takeover-banner-degraded"
              >
                {state.listenerHealth === "unavailable"
                  ? t(m.bannerListenerUnavailableCopy)
                  : t(m.bannerListenerDegradedHint)}
              </p>
            ) : null}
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

        <CuaHumanTakeoverBannerActions
          controlsAvailable={controlsAvailable}
          isCountdown={isCountdown}
          isRunningListenerFault={isRunningListenerFault}
          onKeep={() =>
            void runAction(
              "keep",
              onKeepControl ?? (() => keepCuaHumanControl(controlOptions)),
            )
          }
          onResume={() =>
            void runAction(
              "resume",
              onResumeNow ?? (() => resumeCuaHumanTakeoverNow(controlOptions)),
            )
          }
          onStop={() =>
            void runAction(
              "stop",
              onStopControl ?? (() => stopCuaHumanControl(controlOptions)),
            )
          }
          pendingAction={pendingAction}
        />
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
            className="h-full w-full origin-left bg-app-warning transition-transform duration-100 ease-linear motion-reduce:transition-none"
            style={{ transform: `scaleX(${percent / 100})` }}
          />
        </div>
      ) : null}
    </section>
  );

  if (!pendingCapsule) {
    return bannerSection;
  }

  return (
    <>
      {bannerSection}
      <CuaTakeoverHintCapsuleStrip
        key={pendingCapsule.capsuleId}
        capsule={pendingCapsule}
        className={className}
        controlsAvailable={controlsAvailable}
        onDismiss={onDismissCapsule}
        onRemember={onRememberCapsule}
        roomId={roomId}
      />
    </>
  );
}
