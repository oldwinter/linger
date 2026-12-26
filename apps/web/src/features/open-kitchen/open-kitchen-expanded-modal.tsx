import {
  AirplaneModeIcon,
  CheckmarkCircle02Icon,
  Globe02Icon,
  StopIcon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import {
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { BrowserEnvBadge } from "./browser-env-lingerx/browser-env-badge";
import { openKitchenHandoffMessages as hm } from "./handoff-lingerx/open-kitchen-handoff.messages";
import {
  OpenKitchenErrorRecoveryCard,
  TakeoverElapsedPill,
  TakeoverHandoffBar,
  TakeoverResumingBanner,
  useStableWaitingAnchorIso,
} from "./handoff-lingerx/takeover-handoff-controls";
import { openKitchenMessages as m } from "./open-kitchen.messages";
import { OpenKitchenSessionsSection } from "./open-kitchen-sessions-section";
import {
  blockerDescription,
  blockerIcon,
  mapClientPointToContainedViewport,
  OpenKitchenCursorOverlay,
  type OpenKitchenMediaLayout,
  resolveMediaIntrinsicSize,
} from "./open-kitchen-shared";
import {
  dismissOpenKitchenError,
  refreshOpenKitchenSnapshot,
  sanitizeOpenKitchenFrameDataUrl,
  sendOpenKitchenTakeoverInput,
  setOpenKitchenWatching,
  startOpenKitchenTakeover,
  stopOpenKitchenSession,
} from "./open-kitchen-store";
import type { OpenKitchenSessionView } from "./open-kitchen-types";
import {
  getWatchPipBridge,
  WatchPipPopOutButton,
} from "./watch-pip-lingerx/watch-pip-controls";

export interface OpenKitchenExpandedModalProps {
  readonly airgapEnabled: boolean;
  readonly onClose: () => void;
  readonly onEmergencyStop?: () => Promise<void> | void;
  readonly onSendHandoffNote?: (note: string) => Promise<void> | void;
  readonly session: OpenKitchenSessionView;
  readonly takeoverEnteredAtIso?: string;
}

export function OpenKitchenExpandedModal({
  airgapEnabled,
  onClose,
  onEmergencyStop,
  onSendHandoffNote,
  session,
  takeoverEnteredAtIso,
}: OpenKitchenExpandedModalProps) {
  const t = useT();
  const simple = Boolean(useInterfaceMode()?.simple);
  const stageRef = useRef<HTMLDivElement>(null);
  const mediaContainerRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLImageElement>(null);
  const [stopping, setStopping] = useState(false);
  const [takeoverPending, setTakeoverPending] = useState(false);
  const [typeDraft, setTypeDraft] = useState("");
  const [sendingInput, setSendingInput] = useState(false);
  const [showLogins, setShowLogins] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [containerSize, setContainerSize] = useState<{
    readonly height: number;
    readonly width: number;
  } | null>(null);
  const [mediaNaturalSize, setMediaNaturalSize] = useState<{
    readonly height: number;
    readonly width: number;
  } | null>(null);
  const [prevSessionId, setPrevSessionId] = useState(session.sessionId);
  const stoppingRef = useRef(false);
  const takeoverPendingRef = useRef(false);
  const sendingInputRef = useRef(false);
  const isComposingRef = useRef(false);
  const activeSessionIdRef = useRef(session.sessionId);
  const mountedRef = useRef(true);

  if (prevSessionId !== session.sessionId) {
    setPrevSessionId(session.sessionId);
    setStopping(false);
    setTakeoverPending(false);
    setTypeDraft("");
    setSendingInput(false);
    setShowLogins(false);
    setActionError(null);
    setMediaNaturalSize(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeSessionIdRef.current = session.sessionId;
    stoppingRef.current = false;
    takeoverPendingRef.current = false;
    sendingInputRef.current = false;
    isComposingRef.current = false;
  }, [session.sessionId]);

  const measureContainer = useCallback(() => {
    const el = mediaContainerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setContainerSize((prev) =>
        prev && prev.width === rect.width && prev.height === rect.height
          ? prev
          : { height: rect.height, width: rect.width },
      );
    }
  }, []);

  useEffect(() => {
    const el = mediaContainerRef.current;
    if (!el) return;
    measureContainer();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      measureContainer();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [measureContainer, session.sessionId]);

  const handleMediaLoad = useCallback(() => {
    measureContainer();
    const el = mediaRef.current;
    if (el && el.naturalWidth > 0 && el.naturalHeight > 0) {
      setMediaNaturalSize((prev) =>
        prev &&
        prev.width === el.naturalWidth &&
        prev.height === el.naturalHeight
          ? prev
          : { height: el.naturalHeight, width: el.naturalWidth },
      );
    }
  }, [measureContainer]);

  const isActive =
    session.state === "browsing" ||
    session.state === "needs_takeover" ||
    session.state === "user_taking_over" ||
    session.state === "resuming";
  const isTakingOver = session.state === "user_taking_over";
  const isNeedsTakeover = session.state === "needs_takeover";
  const isResuming = session.state === "resuming";
  const isError = session.state === "error";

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

  // Suppress automatic floating PiP for this session while the expanded modal
  // is open so the user does not see duplicate live mirrors.
  useEffect(() => {
    const watchPip = getWatchPipBridge();
    if (!watchPip?.setExpandedModalSession) return;
    void watchPip
      .setExpandedModalSession(session.sessionId)
      .catch(() => undefined);
    return () => {
      void watchPip.setExpandedModalSession(null).catch(() => undefined);
    };
  }, [session.sessionId]);

  async function handleStop() {
    if (stoppingRef.current || stopping) return;
    const requestSessionId = session.sessionId;
    stoppingRef.current = true;
    setStopping(true);
    setActionError(null);
    try {
      const res = await stopOpenKitchenSession(requestSessionId);
      try {
        await onEmergencyStop?.();
      } catch {
        // Room cancel is best-effort alongside direct browser stop.
      }
      if (
        !res.ok &&
        mountedRef.current &&
        activeSessionIdRef.current === requestSessionId
      ) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      if (activeSessionIdRef.current === requestSessionId) {
        stoppingRef.current = false;
        if (mountedRef.current) {
          setStopping(false);
        }
      }
    }
  }

  async function handleStartTakeover() {
    if (takeoverPendingRef.current || takeoverPending) return;
    const requestSessionId = session.sessionId;
    takeoverPendingRef.current = true;
    setTakeoverPending(true);
    setActionError(null);
    try {
      const res = await startOpenKitchenTakeover(requestSessionId);
      if (
        !res.ok &&
        mountedRef.current &&
        activeSessionIdRef.current === requestSessionId
      ) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      if (activeSessionIdRef.current === requestSessionId) {
        takeoverPendingRef.current = false;
        if (mountedRef.current) {
          setTakeoverPending(false);
        }
      }
    }
  }

  function computeViewportCoords(
    event: MouseEvent<HTMLElement> | WheelEvent<HTMLElement>,
  ): { x: number; y: number } | null {
    const targetRect = event.currentTarget.getBoundingClientRect();
    const containerRect =
      targetRect.width > 0 && targetRect.height > 0
        ? targetRect
        : mediaContainerRef.current?.getBoundingClientRect();
    if (
      !containerRect ||
      containerRect.width <= 0 ||
      containerRect.height <= 0
    ) {
      return null;
    }
    const intrinsic = resolveMediaIntrinsicSize(
      mediaRef.current,
      mediaNaturalSize?.width ?? session.frameWidth,
      mediaNaturalSize?.height ?? session.frameHeight,
    );
    const vw =
      session.frameWidth && session.frameWidth > 0
        ? session.frameWidth
        : intrinsic.width;
    const vh =
      session.frameHeight && session.frameHeight > 0
        ? session.frameHeight
        : intrinsic.height;
    return mapClientPointToContainedViewport({
      clientX: event.clientX,
      clientY: event.clientY,
      containerRect,
      mediaHeight: intrinsic.height,
      mediaWidth: intrinsic.width,
      viewportHeight: vh,
      viewportWidth: vw,
    });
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
    const requestSessionId = session.sessionId;
    sendingInputRef.current = true;
    setSendingInput(true);
    setActionError(null);
    try {
      const res = await sendOpenKitchenTakeoverInput(requestSessionId, {
        type: event.detail >= 2 ? "double_click" : "click",
        x: coords.x,
        y: coords.y,
        button: "left",
      });
      if (
        !res.ok &&
        mountedRef.current &&
        activeSessionIdRef.current === requestSessionId
      ) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      if (activeSessionIdRef.current === requestSessionId) {
        sendingInputRef.current = false;
        if (mountedRef.current) {
          setSendingInput(false);
        }
      }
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

  function handleQuickTypeKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      isComposingRef.current
    ) {
      if (event.key === "Enter") {
        event.preventDefault();
      }
      return;
    }
  }

  async function handleQuickTypeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isComposingRef.current) return;
    const text = typeDraft;
    if (!text || !isTakingOver || sendingInputRef.current || sendingInput) {
      return;
    }
    const requestSessionId = session.sessionId;
    sendingInputRef.current = true;
    setSendingInput(true);
    setActionError(null);
    try {
      const res = await sendOpenKitchenTakeoverInput(requestSessionId, {
        type: "type",
        text,
      });
      if (
        !mountedRef.current ||
        activeSessionIdRef.current !== requestSessionId
      ) {
        return;
      }
      if (res.ok) {
        setTypeDraft("");
      } else {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      if (activeSessionIdRef.current === requestSessionId) {
        sendingInputRef.current = false;
        if (mountedRef.current) {
          setSendingInput(false);
        }
      }
    }
  }

  async function handleQuickKey(key: "Enter" | "Tab" | "Backspace") {
    if (!isTakingOver || sendingInputRef.current || sendingInput) return;
    const requestSessionId = session.sessionId;
    sendingInputRef.current = true;
    setSendingInput(true);
    setActionError(null);
    try {
      const res = await sendOpenKitchenTakeoverInput(requestSessionId, {
        type: "key",
        key,
      });
      if (
        !res.ok &&
        mountedRef.current &&
        activeSessionIdRef.current === requestSessionId
      ) {
        setActionError(t(m.actionErrorGeneric));
      }
    } finally {
      if (activeSessionIdRef.current === requestSessionId) {
        sendingInputRef.current = false;
        if (mountedRef.current) {
          setSendingInput(false);
        }
      }
    }
  }

  const displayTitle = session.pageTitle || t(m.defaultPageTitle);
  const displayDomain = session.domain || session.displayUrl || "";
  const waitingAnchorIso = useStableWaitingAnchorIso(
    session,
    takeoverEnteredAtIso,
  );
  const mediaLayout: OpenKitchenMediaLayout | null = containerSize
    ? {
        containerHeight: containerSize.height,
        containerWidth: containerSize.width,
        mediaHeight: mediaNaturalSize?.height ?? session.frameHeight,
        mediaWidth: mediaNaturalSize?.width ?? session.frameWidth,
      }
    : null;
  const takeoverCount =
    !simple &&
    typeof session.takeoverCount === "number" &&
    session.takeoverCount > 0
      ? session.takeoverCount
      : null;

  return (
    <ModalDialog
      closeOnBackdrop
      headerActions={
        isActive ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <WatchPipPopOutButton
              mode="minimize"
              onAfterOpen={onClose}
              sessionId={session.sessionId}
            />
            <button
              aria-label={t(m.emergencyStopAria)}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-destructive px-3 text-xs font-semibold text-destructive-foreground shadow-xs transition-colors hover:bg-destructive/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus disabled:opacity-60 motion-reduce:transition-none"
              data-testid="open-kitchen-modal-emergency-stop"
              data-voice-risk="never"
              disabled={stopping}
              onClick={() => void handleStop()}
              type="button"
            >
              <Icon icon={StopIcon} size={13} />
              <span>
                {stopping ? t(m.emergencyStopping) : t(m.emergencyStop)}
              </span>
            </button>
          </div>
        ) : null
      }
      onClose={onClose}
      size="xl"
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={cn(
              "size-2 shrink-0 rounded-full transition-colors motion-reduce:transition-none",
              isTakingOver
                ? "bg-emerald-500"
                : isNeedsTakeover
                  ? "bg-amber-500"
                  : isResuming
                    ? "bg-app-muted"
                    : isError
                      ? "bg-destructive"
                      : isActive
                        ? "bg-emerald-500"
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
              {simple
                ? displayDomain || displayTitle
                : session.displayUrl || displayDomain || t(m.defaultPageTitle)}
            </span>
            {session.browserEnvId || session.browserEnvName ? (
              <BrowserEnvBadge
                color={session.browserEnvColor}
                envId={session.browserEnvId}
                name={session.browserEnvName}
              />
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {takeoverCount !== null ? (
              <span
                className="shrink-0 rounded-full bg-card px-2 py-0.5 font-mono text-[10px] font-medium text-app-subtle tabular-nums ring-1 ring-border"
                data-testid="open-kitchen-modal-takeover-count"
              >
                {t(hm.takeoverCountBadge, { count: takeoverCount })}
              </span>
            ) : null}
            <span className="shrink-0 rounded-full bg-card px-2 py-0.5 text-2xs font-medium text-app-muted shadow-xs ring-1 ring-border">
              {session.state === "airgap_blocked" || airgapEnabled
                ? t(m.flightModeBadge)
                : isError
                  ? t(hm.errorBadge)
                  : isTakingOver
                    ? t(m.takingOverBadge)
                    : isNeedsTakeover
                      ? t(m.pausedBadge)
                      : isResuming
                        ? t(m.resumingBadge)
                        : isActive
                          ? t(m.liveBadge)
                          : t(m.stoppedBadge)}
            </span>
          </div>
        </div>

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
        ) : isError ? (
          <OpenKitchenErrorRecoveryCard
            errorMessage={session.errorMessage}
            onDismiss={() => {
              dismissOpenKitchenError(session.sessionId, session.updatedAt);
              onClose();
            }}
            onRetry={async () => {
              await refreshOpenKitchenSnapshot();
            }}
            simple={simple}
            variant="modal"
          />
        ) : isNeedsTakeover ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-3.5 py-3"
            data-testid="open-kitchen-modal-takeover-prompt"
            role="status"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-(--app-status-warning-text)">
                <Icon icon={blockerIcon(session.blocker)} size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-semibold text-foreground">
                    {t(m.takeoverCardTitle)}
                  </p>
                  <TakeoverElapsedPill
                    anchorIso={waitingAnchorIso}
                    mode="waiting"
                  />
                </div>
                <p className="mt-0.5 text-xs leading-5 text-app-muted">
                  {blockerDescription(t, session.blocker)}
                </p>
              </div>
            </div>
            <Button
              data-voice-risk="never"
              disabled={takeoverPending}
              onClick={() => void handleStartTakeover()}
              size="compact"
              tone="primary"
            >
              {takeoverPending ? t(m.takeoverStarting) : t(m.takeoverAction)}
            </Button>
          </div>
        ) : isTakingOver ? (
          <div
            className="rounded-xl border border-(--app-status-success-border)/50 bg-app-status-success-surface px-3.5 py-3"
            data-testid="open-kitchen-modal-takeover-active"
            role="status"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-card text-app-status-success-text">
                  <Icon icon={CheckmarkCircle02Icon} size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs font-semibold text-foreground">
                      {t(m.takeoverActiveTitle)}
                    </p>
                    <TakeoverElapsedPill
                      anchorIso={waitingAnchorIso}
                      mode="taking_over"
                    />
                  </div>
                  <p className="mt-0.5 text-xs leading-5 text-app-muted">
                    {t(m.takeoverActiveBody)}
                  </p>
                </div>
              </div>
            </div>
            <TakeoverHandoffBar
              extraAction={
                <Button
                  data-voice-risk="never"
                  disabled={takeoverPending}
                  onClick={() => void handleStartTakeover()}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.takeoverFocusWindow)}
                </Button>
              }
              layout="modal"
              onSendHandoffNote={onSendHandoffNote}
              primaryButtonTestId="open-kitchen-modal-handback"
              sessionId={session.sessionId}
              sessionState={session.state}
              simple={simple}
            />
          </div>
        ) : isResuming ? (
          <TakeoverResumingBanner
            domain={displayDomain || undefined}
            simple={simple}
          />
        ) : null}

        {/* Crisp live viewport stage */}
        <div
          className="relative overflow-hidden rounded-xl border border-border bg-neutral-950 shadow-inner"
          data-testid="open-kitchen-modal-stage"
          onWheel={handleStageWheel}
          ref={stageRef}
        >
          <div
            className="relative aspect-video max-h-96 w-full"
            ref={mediaContainerRef}
          >
            {isTakingOver && session.interactive ? (
              <button
                aria-label={t(m.expandedInteractiveHint)}
                className="relative block size-full cursor-pointer bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus"
                data-testid="open-kitchen-interactive-stage"
                data-voice-risk="never"
                onClick={(event) => void handleStageClick(event)}
                type="button"
              >
                {sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl) ? (
                  <img
                    alt={displayTitle}
                    className="size-full object-contain select-none"
                    draggable={false}
                    onLoad={handleMediaLoad}
                    ref={mediaRef}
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
                onLoad={handleMediaLoad}
                ref={mediaRef}
                src={sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl)}
              />
            ) : (
              <div className="flex size-full flex-col items-center justify-center gap-2 text-xs text-neutral-300">
                <Icon icon={ViewIcon} size={20} />
                <span>{t(m.waitingForFirstFrame)}</span>
              </div>
            )}
            <OpenKitchenCursorOverlay
              cursor={session.cursor}
              mediaLayout={mediaLayout}
            />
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
              data-testid="open-kitchen-quick-type-input"
              disabled={sendingInput}
              onChange={(event) => setTypeDraft(event.target.value)}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onKeyDown={handleQuickTypeKeyDown}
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
              data-voice-risk="never"
              disabled={sendingInput}
              onClick={() => void handleQuickKey("Enter")}
              size="compact"
              tone="subtle"
              type="button"
            >
              {t(m.quickKeyEnter)}
            </Button>
            <Button
              data-voice-risk="never"
              disabled={sendingInput}
              onClick={() => void handleQuickKey("Tab")}
              size="compact"
              tone="subtle"
              type="button"
            >
              {t(m.quickKeyTab)}
            </Button>
            <Button
              data-voice-risk="never"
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
                data-voice-risk="never"
                disabled={takeoverPending}
                onClick={() => void handleStartTakeover()}
                size="compact"
                tone="subtle"
              >
                {t(m.takeoverActionVoluntary)}
              </Button>
            ) : null}
            <Button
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
