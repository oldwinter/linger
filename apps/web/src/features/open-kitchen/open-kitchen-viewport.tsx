import {
  AirplaneModeIcon,
  ArrowExpand01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  Globe02Icon,
  StopIcon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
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
import {
  blockerDescription,
  blockerIcon,
  OpenKitchenCursorOverlay,
} from "./open-kitchen-shared";
import {
  dismissOpenKitchenError,
  refreshOpenKitchenSnapshot,
  sanitizeOpenKitchenFrameDataUrl,
  selectOpenKitchenSession,
  startOpenKitchenTakeover,
  stopOpenKitchenSession,
  useOpenKitchenSnapshot,
} from "./open-kitchen-store";
import type {
  OpenKitchenSessionView,
  OpenKitchenWindow,
} from "./open-kitchen-types";
import { WatchPipPopOutButton } from "./watch-pip-lingerx/watch-pip-controls";

const LazyOpenKitchenExpandedModal = lazy(() =>
  import("./open-kitchen-expanded-modal").then((mod) => ({
    default: mod.OpenKitchenExpandedModal,
  })),
);

function formatCompactSize(bytes: number): string {
  if (bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface OpenKitchenInlineViewportProps {
  readonly agentId?: string;
  readonly className?: string;
  readonly onEmergencyStop?: () => Promise<void> | void;
  readonly onSendHandoffNote?: (note: string) => Promise<void> | void;
  readonly roomId?: string;
  readonly runRef?: string;
  readonly variant: "dock" | "panel";
}

/**
 * Raycast-styled live browser PiP card embedded inside the conversation stream
 * execution dock and right-side activity panel. Always shows a prominent red
 * emergency Stop button, sanitized domain/title, live cursor highlight, plain
 * step copy, click-to-expand viewer, and one-click Take Over loop.
 */
export function OpenKitchenInlineViewport({
  agentId,
  className,
  onEmergencyStop,
  onSendHandoffNote,
  roomId,
  runRef,
  variant,
}: OpenKitchenInlineViewportProps) {
  const { supported, snapshot } = useOpenKitchenSnapshot();
  if (!supported || !snapshot) return null;

  const session = selectOpenKitchenSession(snapshot, {
    agentId,
    roomId,
    runRef,
  });
  if (!session) return null;

  return (
    <OpenKitchenViewportCard
      airgapEnabled={snapshot.airgapEnabled}
      className={className}
      onEmergencyStop={onEmergencyStop}
      onSendHandoffNote={onSendHandoffNote}
      session={session}
      variant={variant}
    />
  );
}

export function OpenKitchenViewportCard({
  airgapEnabled,
  className,
  onEmergencyStop,
  onSendHandoffNote,
  session,
  variant,
}: {
  readonly airgapEnabled: boolean;
  readonly className?: string;
  readonly onEmergencyStop?: () => Promise<void> | void;
  readonly onSendHandoffNote?: (note: string) => Promise<void> | void;
  readonly session: OpenKitchenSessionView;
  readonly variant: "dock" | "panel";
}) {
  const t = useT();
  const simple = Boolean(useInterfaceMode()?.simple);
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [takeoverPending, setTakeoverPending] = useState(false);
  const [installSize, setInstallSize] = useState<number | null>(null);
  const [installingPack, setInstallingPack] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [prevSessionId, setPrevSessionId] = useState(session.sessionId);
  const stoppingRef = useRef(false);
  const takeoverPendingRef = useRef(false);
  const installingPackRef = useRef(false);
  const activeSessionIdRef = useRef(session.sessionId);
  const mountedRef = useRef(true);
  const waitingAnchorIso = useStableWaitingAnchorIso(session);

  if (prevSessionId !== session.sessionId) {
    setPrevSessionId(session.sessionId);
    setStopping(false);
    setTakeoverPending(false);
    setInstallSize(null);
    setErrorText(null);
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
  }, [session.sessionId]);

  const isActive =
    session.state === "browsing" ||
    session.state === "needs_takeover" ||
    session.state === "user_taking_over" ||
    session.state === "resuming";
  const isNeedsTakeover = session.state === "needs_takeover";
  const isTakingOver = session.state === "user_taking_over";
  const isResuming = session.state === "resuming";
  const isPackRequired = session.state === "pack_required";
  const isAirgapBlocked = session.state === "airgap_blocked";
  const isError = session.state === "error";

  const optionalPacks =
    typeof window !== "undefined"
      ? (window as OpenKitchenWindow).lingerDesktop?.optionalPacks
      : undefined;

  async function handleStop() {
    if (stoppingRef.current || stopping) return;
    const requestSessionId = session.sessionId;
    stoppingRef.current = true;
    setStopping(true);
    setErrorText(null);
    try {
      const res = await stopOpenKitchenSession(requestSessionId);
      try {
        await onEmergencyStop?.();
      } catch {
        // Room cancellation is best-effort.
      }
      if (
        !res.ok &&
        mountedRef.current &&
        activeSessionIdRef.current === requestSessionId
      ) {
        setErrorText(t(m.actionErrorGeneric));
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
    setErrorText(null);
    try {
      const res = await startOpenKitchenTakeover(requestSessionId);
      if (
        !mountedRef.current ||
        activeSessionIdRef.current !== requestSessionId
      ) {
        return;
      }
      if (res.ok) {
        setExpanded(true);
      } else {
        setErrorText(t(m.actionErrorGeneric));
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

  async function handlePreviewPack() {
    if (!optionalPacks?.previewInstall) return;
    setErrorText(null);
    try {
      const plan = await optionalPacks.previewInstall("computer-use");
      setInstallSize(plan?.sizeBytes ?? 0);
    } catch {
      setErrorText(t(m.packInstallError));
    }
  }

  async function handleInstallPack() {
    if (
      !optionalPacks?.install ||
      installingPackRef.current ||
      installingPack
    ) {
      return;
    }
    installingPackRef.current = true;
    setInstallingPack(true);
    setErrorText(null);
    try {
      const res = await optionalPacks.install("computer-use", true);
      if (res.state === "error") {
        setErrorText(t(m.packInstallError));
      } else {
        setInstallSize(null);
        await refreshOpenKitchenSnapshot();
      }
    } catch {
      setErrorText(t(m.packInstallError));
    } finally {
      installingPackRef.current = false;
      setInstallingPack(false);
    }
  }

  if (isPackRequired) {
    return (
      <div
        className={cn(
          "rounded-xl border border-border bg-card p-3 shadow-xs",
          variant === "panel" ? "mx-4 my-2.5" : "mb-2",
          className,
        )}
        data-testid="open-kitchen-pack-required-card"
        role="status"
      >
        <div className="flex items-start gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-app-surface-soft text-app-ink">
            <Icon icon={Download01Icon} size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-foreground">
              {t(m.packRequiredTitle)}
            </p>
            <p className="mt-0.5 text-xs leading-5 text-app-muted">
              {t(m.packRequiredBody)}
            </p>
            {optionalPacks?.install ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {installSize === null ? (
                  <Button
                    disabled={installingPack}
                    onClick={() => void handlePreviewPack()}
                    size="compact"
                    tone="primary"
                  >
                    <Icon icon={Download01Icon} size={13} />
                    <span>{t(m.packInstallButton)}</span>
                  </Button>
                ) : (
                  <>
                    <Button
                      data-voice-risk="never"
                      disabled={installingPack}
                      onClick={() => void handleInstallPack()}
                      size="compact"
                      tone="primary"
                    >
                      <span>
                        {installingPack
                          ? t(m.packInstalling)
                          : t(m.packInstallConfirm, {
                              size: formatCompactSize(installSize),
                            })}
                      </span>
                    </Button>
                    <Button
                      data-voice-close=""
                      disabled={installingPack}
                      onClick={() => setInstallSize(null)}
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.packInstallCancel)}
                    </Button>
                  </>
                )}
              </div>
            ) : null}
            {errorText ? (
              <p className="mt-1.5 text-xs text-app-danger" role="alert">
                {errorText}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  if (isAirgapBlocked) {
    return (
      <div
        className={cn(
          "rounded-xl border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) p-3 shadow-xs",
          variant === "panel" ? "mx-4 my-2.5" : "mb-2",
          className,
        )}
        data-testid="open-kitchen-airgap-blocked-card"
        role="alert"
      >
        <div className="flex items-start gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-card/80 text-(--app-status-warning-text) ring-1 ring-(--app-status-warning-border)/50">
            <Icon icon={AirplaneModeIcon} size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-foreground">
              {t(m.flightModeBlockedTitle)}
            </p>
            <p className="mt-0.5 text-xs leading-5 text-app-muted">
              {t(m.flightModeBlockedBody)}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (isError) {
    return (
      <OpenKitchenErrorRecoveryCard
        className={className}
        errorMessage={session.errorMessage}
        onDismiss={() =>
          dismissOpenKitchenError(session.sessionId, session.updatedAt)
        }
        onRetry={async () => {
          await refreshOpenKitchenSnapshot();
        }}
        simple={simple}
        variant={variant}
      />
    );
  }

  const displayTitle = session.pageTitle || t(m.defaultPageTitle);
  const displayDomain = session.domain || session.displayUrl || "";
  const takeoverCount =
    !simple &&
    typeof session.takeoverCount === "number" &&
    session.takeoverCount > 0
      ? session.takeoverCount
      : null;

  return (
    <>
      <div
        className={cn(
          "overflow-hidden rounded-xl border bg-card shadow-xs transition-colors motion-reduce:transition-none",
          isNeedsTakeover
            ? "border-(--app-status-warning-border)/60"
            : "border-border",
          variant === "panel" ? "mx-4 my-2.5" : "mb-2",
          className,
        )}
        data-open-kitchen-variant={variant}
        data-session-state={session.state}
        data-testid="open-kitchen-viewport"
      >
        {/* Raycast-style top chrome with always-visible red Emergency Stop */}
        <div className="flex items-center justify-between gap-2 border-b border-border bg-app-surface-soft/50 px-2.5 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className={cn(
                "size-2 shrink-0 rounded-full transition-colors motion-reduce:transition-none",
                isTakingOver
                  ? "bg-app-success"
                  : isNeedsTakeover
                    ? "bg-app-warning"
                    : isResuming
                      ? "bg-app-muted"
                      : "bg-app-success",
              )}
            />
            <span className="inline-flex min-w-0 items-center gap-1 rounded-md bg-card px-1.5 py-0.5 text-2xs font-medium text-foreground ring-1 ring-border">
              <Icon
                className="shrink-0 text-app-muted"
                icon={Globe02Icon}
                size={11}
              />
              <span
                className="max-w-36 truncate"
                data-testid="open-kitchen-domain"
              >
                {displayDomain || t(m.liveViewTitle)}
              </span>
            </span>
            {session.browserEnvId || session.browserEnvName ? (
              <BrowserEnvBadge
                color={session.browserEnvColor}
                envId={session.browserEnvId}
                name={session.browserEnvName}
              />
            ) : null}
            {!simple ? (
              <span
                className="hidden min-w-0 truncate text-2xs text-app-muted sm:inline"
                data-testid="open-kitchen-title"
                title={displayTitle}
              >
                {displayTitle}
              </span>
            ) : null}
            {takeoverCount !== null ? (
              <span
                className="hidden shrink-0 rounded-md bg-card px-1.5 py-0.5 font-mono text-[10px] text-app-subtle tabular-nums ring-1 ring-border sm:inline"
                data-testid="open-kitchen-takeover-count"
              >
                {t(hm.takeoverCountBadge, { count: takeoverCount })}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isActive ? (
              <WatchPipPopOutButton
                mode="popout"
                sessionId={session.sessionId}
              />
            ) : null}
            {isActive ? (
              <button
                aria-label={t(m.emergencyStopAria)}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-destructive px-2 text-2xs font-semibold text-destructive-foreground shadow-xs transition-colors hover:bg-destructive/90 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60 motion-reduce:transition-none"
                data-testid="open-kitchen-emergency-stop"
                data-voice-risk="never"
                disabled={stopping}
                onClick={() => void handleStop()}
                type="button"
              >
                <Icon icon={StopIcon} size={11} />
                <span>
                  {stopping ? t(m.emergencyStopping) : t(m.emergencyStop)}
                </span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Body: compact split layout in dock, stacked full-width in right activity panel */}
        <div
          className={cn(
            variant === "dock"
              ? "flex flex-col gap-2.5 p-2.5 sm:flex-row sm:items-center"
              : "space-y-2.5 p-2.5",
          )}
        >
          {/* Clickable PiP thumbnail viewport */}
          <button
            aria-label={t(m.expandView)}
            className={cn(
              "group relative overflow-hidden rounded-lg border border-border bg-neutral-950 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
              variant === "dock"
                ? "aspect-video w-full shrink-0 sm:w-44"
                : "aspect-video w-full",
            )}
            data-testid="open-kitchen-pip-expand"
            onClick={() => setExpanded(true)}
            type="button"
          >
            {sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl) ? (
              <img
                alt={displayTitle}
                className="size-full object-cover"
                draggable={false}
                src={sanitizeOpenKitchenFrameDataUrl(session.frameDataUrl)}
              />
            ) : (
              <div className="flex size-full flex-col items-center justify-center gap-1 px-2 text-center text-2xs text-neutral-300">
                <Icon icon={ViewIcon} size={16} />
                <span className="truncate">{t(m.waitingForFirstFrame)}</span>
              </div>
            )}
            <OpenKitchenCursorOverlay compact cursor={session.cursor} />
            <span className="pointer-events-none absolute right-1.5 bottom-1.5 inline-flex items-center gap-1 rounded-md bg-card px-1.5 py-0.5 text-2xs font-medium text-foreground opacity-0 shadow-sm ring-1 ring-border transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none">
              <Icon icon={ArrowExpand01Icon} size={10} />
              <span>{t(m.expandViewHint)}</span>
            </span>
          </button>

          {/* Human-friendly step narrative & controls */}
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="min-w-0">
              <p
                className="line-clamp-2 text-xs font-medium leading-4 text-foreground"
                data-testid="open-kitchen-step-summary"
              >
                {session.stepSummary || t(m.defaultStepBrowsing)}
              </p>
              {!simple && session.displayUrl ? (
                <p
                  className="mt-0.5 truncate text-2xs text-app-muted"
                  data-testid="open-kitchen-sanitized-url"
                >
                  {session.displayUrl}
                </p>
              ) : null}
            </div>

            {isNeedsTakeover ? (
              <div
                className="rounded-lg border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) p-2.5"
                data-testid="open-kitchen-takeover-card"
                role="status"
              >
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-card/80 text-(--app-status-warning-text) ring-1 ring-(--app-status-warning-border)/50">
                    <Icon icon={blockerIcon(session.blocker)} size={12} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <p className="text-xs font-semibold text-foreground">
                        {t(m.takeoverCardTitle)}
                      </p>
                      <TakeoverElapsedPill
                        anchorIso={waitingAnchorIso}
                        mode="waiting"
                      />
                    </div>
                    <p className="mt-0.5 text-2xs leading-4 text-app-muted">
                      {blockerDescription(t, session.blocker)}
                    </p>
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <Button
                    data-testid="open-kitchen-takeover-start"
                    data-voice-risk="never"
                    disabled={takeoverPending}
                    onClick={() => void handleStartTakeover()}
                    size="compact"
                    tone="primary"
                  >
                    {takeoverPending
                      ? t(m.takeoverStarting)
                      : t(m.takeoverAction)}
                  </Button>
                  <Button
                    onClick={() => setExpanded(true)}
                    size="compact"
                    tone="ghost"
                  >
                    <Icon icon={ArrowExpand01Icon} size={12} />
                    <span>{t(m.expandView)}</span>
                  </Button>
                </div>
              </div>
            ) : isTakingOver ? (
              <div
                className="rounded-lg border border-(--app-status-success-border)/50 bg-app-status-success-surface p-2.5"
                data-testid="open-kitchen-taking-over-card"
                role="status"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Icon
                      className="text-app-status-success-text"
                      icon={CheckmarkCircle02Icon}
                      size={14}
                    />
                    <span>{t(m.takeoverActiveTitle)}</span>
                  </div>
                  <TakeoverElapsedPill
                    anchorIso={waitingAnchorIso}
                    mode="taking_over"
                  />
                </div>
                <TakeoverHandoffBar
                  extraAction={
                    <Button
                      onClick={() => setExpanded(true)}
                      size="compact"
                      tone="subtle"
                    >
                      {t(m.takeoverOpenInteractive)}
                    </Button>
                  }
                  layout="dock"
                  onSendHandoffNote={onSendHandoffNote}
                  primaryButtonTestId="open-kitchen-takeover-resume"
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
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  onClick={() => setExpanded(true)}
                  size="compact"
                  tone="subtle"
                >
                  <Icon icon={ArrowExpand01Icon} size={12} />
                  <span>{t(m.expandView)}</span>
                </Button>
                {session.canTakeOver ? (
                  <Button
                    data-testid="open-kitchen-voluntary-takeover"
                    data-voice-risk="never"
                    disabled={takeoverPending}
                    onClick={() => void handleStartTakeover()}
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.takeoverActionVoluntary)}
                  </Button>
                ) : null}
              </div>
            )}

            {errorText ? (
              <p className="text-2xs text-app-danger" role="alert">
                {errorText}
              </p>
            ) : null}
          </div>
        </div>
      </div>

      {expanded ? (
        <Suspense fallback={null}>
          <LazyOpenKitchenExpandedModal
            airgapEnabled={airgapEnabled}
            key={session.sessionId}
            onClose={() => setExpanded(false)}
            onEmergencyStop={onEmergencyStop}
            onSendHandoffNote={onSendHandoffNote}
            session={session}
            takeoverEnteredAtIso={isTakingOver ? waitingAnchorIso : undefined}
          />
        </Suspense>
      ) : null}
    </>
  );
}
