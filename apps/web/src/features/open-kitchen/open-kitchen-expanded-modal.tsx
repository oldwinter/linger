import {
  AirplaneModeIcon,
  CheckmarkCircle02Icon,
  Globe02Icon,
  StopIcon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import {
  type FormEvent,
  type MouseEvent,
  type WheelEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { openKitchenMessages as m } from "./open-kitchen.messages";
import { OpenKitchenSessionsSection } from "./open-kitchen-sessions-section";
import {
  blockerDescription,
  blockerIcon,
  OpenKitchenCursorOverlay,
} from "./open-kitchen-shared";
import {
  resumeOpenKitchenTakeover,
  sanitizeOpenKitchenFrameDataUrl,
  sendOpenKitchenTakeoverInput,
  setOpenKitchenWatching,
  startOpenKitchenTakeover,
  stopOpenKitchenSession,
} from "./open-kitchen-store";
import type { OpenKitchenSessionView } from "./open-kitchen-types";

export interface OpenKitchenExpandedModalProps {
  readonly airgapEnabled: boolean;
  readonly onClose: () => void;
  readonly onEmergencyStop?: () => Promise<void> | void;
  readonly session: OpenKitchenSessionView;
}

export function OpenKitchenExpandedModal({
  airgapEnabled,
  onClose,
  onEmergencyStop,
  session,
}: OpenKitchenExpandedModalProps) {
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const [stopping, setStopping] = useState(false);
  const [takeoverPending, setTakeoverPending] = useState(false);
  const [resumePending, setResumePending] = useState(false);
  const [typeDraft, setTypeDraft] = useState("");
  const [sendingInput, setSendingInput] = useState(false);
  const [showLogins, setShowLogins] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const stoppingRef = useRef(false);
  const takeoverPendingRef = useRef(false);
  const resumePendingRef = useRef(false);
  const sendingInputRef = useRef(false);

  const isActive =
    session.state === "browsing" ||
    session.state === "needs_takeover" ||
    session.state === "user_taking_over" ||
    session.state === "resuming";
  const isTakingOver = session.state === "user_taking_over";
  const isNeedsTakeover = session.state === "needs_takeover";

  // Keep throttled frame refreshes active only while this expanded modal is open.
  useEffect(() => {
    if (!isActive) return;
    void setOpenKitchenWatching(session.sessionId, true);
    const keepalive = window.setInterval(() => {
      void setOpenKitchenWatching(session.sessionId, true);
    }, 30_000);
    return () => {
      window.clearInterval(keepalive);
      void setOpenKitchenWatching(session.sessionId, false);
    };
  }, [isActive, session.sessionId]);

  async function handleStop() {
    if (stoppingRef.current || stopping) return;
    stoppingRef.current = true;
    setStopping(true);
    setActionError(null);
    try {
      const res = await stopOpenKitchenSession(session.sessionId);
      try {
        await onEmergencyStop?.();
      } catch {
        // Room cancel is best-effort alongside direct browser stop.
      }
      if (!res.ok) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  }

  async function handleStartTakeover() {
    if (takeoverPendingRef.current || takeoverPending) return;
    takeoverPendingRef.current = true;
    setTakeoverPending(true);
    setActionError(null);
    try {
      const res = await startOpenKitchenTakeover(session.sessionId);
      if (!res.ok) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      takeoverPendingRef.current = false;
      setTakeoverPending(false);
    }
  }

  async function handleResumeTakeover() {
    if (resumePendingRef.current || resumePending) return;
    resumePendingRef.current = true;
    setResumePending(true);
    setActionError(null);
    try {
      const res = await resumeOpenKitchenTakeover(session.sessionId);
      if (!res.ok) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      resumePendingRef.current = false;
      setResumePending(false);
    }
  }

  function computeViewportCoords(
    event: MouseEvent<HTMLElement> | WheelEvent<HTMLElement>,
  ): { x: number; y: number } | null {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const vw =
      session.frameWidth && session.frameWidth > 0 ? session.frameWidth : 1280;
    const vh =
      session.frameHeight && session.frameHeight > 0
        ? session.frameHeight
        : 800;
    const normX = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    );
    const normY = Math.min(
      1,
      Math.max(0, (event.clientY - rect.top) / rect.height),
    );
    return {
      x: Math.round(normX * vw),
      y: Math.round(normY * vh),
    };
  }

  async function handleStageClick(event: MouseEvent<HTMLButtonElement>) {
    if (
      !isTakingOver ||
      !session.interactive ||
      sendingInputRef.current ||
      sendingInput
    ) {
      return;
    }
    const coords = computeViewportCoords(event);
    if (!coords) return;
    sendingInputRef.current = true;
    setSendingInput(true);
    setActionError(null);
    try {
      const res = await sendOpenKitchenTakeoverInput(session.sessionId, {
        type: event.detail >= 2 ? "double_click" : "click",
        x: coords.x,
        y: coords.y,
        button: "left",
      });
      if (!res.ok) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      sendingInputRef.current = false;
      setSendingInput(false);
    }
  }

  function handleStageWheel(event: WheelEvent<HTMLDivElement>) {
    if (!isTakingOver || !session.interactive) return;
    const coords = computeViewportCoords(event);
    if (!coords) return;
    void sendOpenKitchenTakeoverInput(session.sessionId, {
      type: "scroll",
      x: coords.x,
      y: coords.y,
      deltaX: Math.max(-600, Math.min(600, Math.round(event.deltaX))),
      deltaY: Math.max(-600, Math.min(600, Math.round(event.deltaY))),
    });
  }

  async function handleQuickTypeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = typeDraft;
    if (!text || !isTakingOver || sendingInputRef.current || sendingInput) {
      return;
    }
    sendingInputRef.current = true;
    setSendingInput(true);
    setActionError(null);
    try {
      const res = await sendOpenKitchenTakeoverInput(session.sessionId, {
        type: "type",
        text,
      });
      if (res.ok) {
        setTypeDraft("");
      } else {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      sendingInputRef.current = false;
      setSendingInput(false);
    }
  }

  async function handleQuickKey(key: "Enter" | "Tab" | "Backspace") {
    if (!isTakingOver || sendingInputRef.current || sendingInput) return;
    sendingInputRef.current = true;
    setSendingInput(true);
    setActionError(null);
    try {
      const res = await sendOpenKitchenTakeoverInput(session.sessionId, {
        type: "key",
        key,
      });
      if (!res.ok) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      sendingInputRef.current = false;
      setSendingInput(false);
    }
  }

  const displayTitle = session.pageTitle || t(m.defaultPageTitle);
  const displayDomain = session.domain || session.displayUrl || "";

  return (
    <ModalDialog
      closeOnBackdrop
      headerActions={
        isActive ? (
          <button
            aria-label={t(m.emergencyStopAria)}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-destructive px-3 text-xs font-semibold text-destructive-foreground shadow-xs transition-colors hover:bg-destructive/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus disabled:opacity-60"
            data-testid="open-kitchen-modal-emergency-stop"
            disabled={stopping}
            onClick={() => void handleStop()}
            type="button"
          >
            <Icon icon={StopIcon} size={13} />
            <span>
              {stopping ? t(m.emergencyStopping) : t(m.emergencyStop)}
            </span>
          </button>
        ) : null
      }
      onClose={onClose}
      size="xl"
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={cn(
              "size-2 shrink-0 rounded-full",
              isTakingOver
                ? "bg-emerald-500"
                : isNeedsTakeover
                  ? "bg-amber-500 motion-safe:animate-pulse"
                  : isActive
                    ? "bg-emerald-500 motion-safe:animate-pulse"
                    : "bg-app-muted",
            )}
          />
          <span className="truncate">{displayTitle}</span>
        </span>
      }
    >
      <div
        className="space-y-3 px-5 pb-5"
        data-testid="open-kitchen-expanded-modal"
      >
        {/* Raycast-style address & status bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft/50 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-app-muted"
              icon={Globe02Icon}
              size={14}
            />
            <span
              className="truncate text-xs font-medium text-foreground"
              data-testid="open-kitchen-modal-url"
            >
              {session.displayUrl || displayDomain || t(m.defaultPageTitle)}
            </span>
          </div>
          <span className="shrink-0 rounded-full bg-card px-2 py-0.5 text-2xs font-medium text-app-muted shadow-xs ring-1 ring-border">
            {isTakingOver
              ? t(m.takingOverBadge)
              : isNeedsTakeover
                ? t(m.pausedBadge)
                : session.state === "resuming"
                  ? t(m.resumingBadge)
                  : session.state === "airgap_blocked" || airgapEnabled
                    ? t(m.flightModeBadge)
                    : isActive
                      ? t(m.liveBadge)
                      : t(m.stoppedBadge)}
          </span>
        </div>

        {/* Take Over prompt or active control banner */}
        {isNeedsTakeover ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-3.5 py-3"
            data-testid="open-kitchen-modal-takeover-prompt"
            role="status"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-(--app-status-warning-text)">
                <Icon icon={blockerIcon(session.blocker)} size={15} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-foreground">
                  {t(m.takeoverCardTitle)}
                </p>
                <p className="mt-0.5 text-xs leading-5 text-app-muted">
                  {blockerDescription(t, session.blocker)}
                </p>
              </div>
            </div>
            <Button
              disabled={takeoverPending}
              onClick={() => void handleStartTakeover()}
              size="compact"
              tone="primary"
            >
              {takeoverPending ? t(m.takeoverStarting) : t(m.takeoverAction)}
            </Button>
          </div>
        ) : null}

        {isTakingOver ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-app-status-success-surface px-3.5 py-3"
            data-testid="open-kitchen-modal-takeover-active"
            role="status"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-card text-app-status-success-text">
                <Icon icon={CheckmarkCircle02Icon} size={15} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-foreground">
                  {t(m.takeoverActiveTitle)}
                </p>
                <p className="mt-0.5 text-xs leading-5 text-app-muted">
                  {t(m.takeoverActiveBody)}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button
                disabled={takeoverPending}
                onClick={() => void handleStartTakeover()}
                size="compact"
                tone="subtle"
              >
                {t(m.takeoverFocusWindow)}
              </Button>
              <Button
                data-testid="open-kitchen-modal-handback"
                disabled={resumePending}
                onClick={() => void handleResumeTakeover()}
                size="compact"
                tone="primary"
              >
                {resumePending
                  ? t(m.takeoverResuming)
                  : t(m.takeoverResumeAction)}
              </Button>
            </div>
          </div>
        ) : null}

        {session.state === "airgap_blocked" ? (
          <div
            className="flex items-start gap-2.5 rounded-xl border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-3.5 py-3"
            role="alert"
          >
            <Icon
              className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
              icon={AirplaneModeIcon}
              size={16}
            />
            <div>
              <p className="text-xs font-semibold text-foreground">
                {t(m.flightModeBlockedTitle)}
              </p>
              <p className="mt-0.5 text-xs leading-5 text-app-muted">
                {t(m.flightModeBlockedBody)}
              </p>
            </div>
          </div>
        ) : null}

        {/* Crisp live viewport stage */}
        <div
          className="relative overflow-hidden rounded-xl border border-border bg-neutral-950 shadow-inner"
          data-testid="open-kitchen-modal-stage"
          onWheel={handleStageWheel}
          ref={stageRef}
        >
          <div className="relative aspect-video max-h-96 w-full">
            {isTakingOver && session.interactive ? (
              <button
                aria-label={t(m.expandedInteractiveHint)}
                className="relative block size-full cursor-pointer bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus"
                data-testid="open-kitchen-interactive-stage"
                onClick={(event) => void handleStageClick(event)}
                type="button"
              >
                {sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl) ? (
                  <img
                    alt={displayTitle}
                    className="size-full object-contain select-none"
                    draggable={false}
                    src={sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl)}
                  />
                ) : (
                  <div className="flex size-full flex-col items-center justify-center gap-2 text-xs text-neutral-300">
                    <Icon icon={ViewIcon} size={20} />
                    <span>{t(m.waitingForFirstFrame)}</span>
                  </div>
                )}
              </button>
            ) : sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl) ? (
              <img
                alt={displayTitle}
                className="size-full object-contain select-none"
                draggable={false}
                src={sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl)}
              />
            ) : (
              <div className="flex size-full flex-col items-center justify-center gap-2 text-xs text-neutral-300">
                <Icon icon={ViewIcon} size={20} />
                <span>{t(m.waitingForFirstFrame)}</span>
              </div>
            )}
            <OpenKitchenCursorOverlay cursor={session.cursor} />
          </div>
        </div>

        {/* Interactive typing bar while user is taking over */}
        {isTakingOver && session.interactive ? (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => void handleQuickTypeSubmit(event)}
          >
            <input
              aria-label={t(m.quickTypePlaceholder)}
              className="h-8 min-w-48 flex-1 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              disabled={sendingInput}
              onChange={(event) => setTypeDraft(event.target.value)}
              placeholder={t(m.quickTypePlaceholder)}
              type="text"
              value={typeDraft}
            />
            <Button
              data-voice-risk="never"
              disabled={sendingInput || !typeDraft}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(m.quickTypeSend)}
            </Button>
            <Button
              disabled={sendingInput}
              onClick={() => void handleQuickKey("Enter")}
              size="compact"
              tone="subtle"
              type="button"
            >
              {t(m.quickKeyEnter)}
            </Button>
            <Button
              disabled={sendingInput}
              onClick={() => void handleQuickKey("Tab")}
              size="compact"
              tone="subtle"
              type="button"
            >
              {t(m.quickKeyTab)}
            </Button>
            <Button
              disabled={sendingInput}
              onClick={() => void handleQuickKey("Backspace")}
              size="compact"
              tone="subtle"
              type="button"
            >
              {t(m.quickKeyBackspace)}
            </Button>
          </form>
        ) : null}

        {/* Step summary + footer actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-app-muted">
          <p className="min-w-0 flex-1 truncate">
            {isTakingOver
              ? t(m.expandedInteractiveHint)
              : session.stepSummary || t(m.expandedWatchHint)}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {session.state === "browsing" && session.canTakeOver ? (
              <Button
                disabled={takeoverPending}
                onClick={() => void handleStartTakeover()}
                size="compact"
                tone="subtle"
              >
                {t(m.takeoverActionVoluntary)}
              </Button>
            ) : null}
            <Button
              data-voice-close=""
              onClick={() => setShowLogins((open) => !open)}
              size="compact"
              tone="ghost"
            >
              {showLogins ? t(m.hideLoginsToggle) : t(m.manageLoginsToggle)}
            </Button>
          </div>
        </div>

        {actionError ? (
          <p className="text-xs text-app-danger" role="alert">
            {actionError}
          </p>
        ) : null}

        {showLogins ? <OpenKitchenSessionsSection compact /> : null}
      </div>
    </ModalDialog>
  );
}
