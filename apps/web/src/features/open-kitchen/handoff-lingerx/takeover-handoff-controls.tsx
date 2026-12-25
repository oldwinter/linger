import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { openKitchenMessages as om } from "../open-kitchen.messages";
import { resumeOpenKitchenTakeover } from "../open-kitchen-store";
import type { OpenKitchenSessionState } from "../open-kitchen-types";
import { openKitchenHandoffMessages as hm } from "./open-kitchen-handoff.messages";
import {
  computeElapsedSeconds,
  formatCompactElapsed,
  resolveWaitingAnchorIso,
  sanitizeOpenKitchenErrorMessage,
} from "./takeover-elapsed";
import type { OpenKitchenSessionView } from "../open-kitchen-types";

/**
 * Anchors the takeover elapsed timestamp to when `user_taking_over` started
 * for the current `sessionId`, preventing per-frame `updatedAt` ticks from
 * resetting the elapsed timer back to `0s`.
 */
export function useStableWaitingAnchorIso(
  session: Pick<
    OpenKitchenSessionView,
    "blocker" | "sessionId" | "state" | "updatedAt"
  >,
  inheritedTakeoverAnchorIso?: string,
): string | undefined {
  const [takeoverAnchor, setTakeoverAnchor] = useState<{
    readonly iso: string;
    readonly sessionId: string;
  } | null>(() => {
    if (session.state !== "user_taking_over") return null;
    const initialIso =
      resolveWaitingAnchorIso(session, inheritedTakeoverAnchorIso) ??
      new Date().toISOString();
    return { iso: initialIso, sessionId: session.sessionId };
  });

  if (session.state === "user_taking_over") {
    if (!takeoverAnchor || takeoverAnchor.sessionId !== session.sessionId) {
      const nextIso =
        resolveWaitingAnchorIso(session, inheritedTakeoverAnchorIso) ??
        new Date().toISOString();
      setTakeoverAnchor({ iso: nextIso, sessionId: session.sessionId });
      return nextIso;
    }
    return resolveWaitingAnchorIso(
      session,
      inheritedTakeoverAnchorIso ?? takeoverAnchor.iso,
    );
  }

  if (takeoverAnchor !== null) {
    setTakeoverAnchor(null);
  }
  return resolveWaitingAnchorIso(session);
}

const MAX_HANDOFF_NOTE_LENGTH = 240;

function resolveShortcutLabel(): string {
  if (typeof navigator === "undefined") return "⌘↵";
  const platform = navigator.platform || navigator.userAgent || "";
  return /Mac|iPhone|iPad|iPod/iu.test(platform) ? "⌘↵" : "Ctrl+↵";
}

export interface TakeoverElapsedPillProps {
  readonly anchorIso?: string;
  readonly className?: string;
  readonly mode: "waiting" | "taking_over";
}

/**
 * Calm tabular-nums elapsed pill that ticks once per second only while mounted
 * in `needs_takeover` or `user_taking_over`. Screen readers are not spammed
 * because `aria-live` is explicitly `"off"`.
 */
export function TakeoverElapsedPill({
  anchorIso,
  className,
  mode,
}: TakeoverElapsedPillProps) {
  const t = useT();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [anchorIso, mode]);

  const elapsed = formatCompactElapsed(computeElapsedSeconds(anchorIso, nowMs));

  return (
    <span
      aria-live="off"
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] leading-4 tabular-nums transition-colors motion-reduce:transition-none",
        mode === "waiting"
          ? "border-(--app-status-warning-border)/50 bg-card/80 text-(--app-status-warning-text)"
          : "border-(--app-status-success-border)/50 bg-card/80 text-app-status-success-text",
        className,
      )}
      data-testid="open-kitchen-elapsed-pill"
    >
      <Icon className="shrink-0" icon={Clock01Icon} size={11} />
      <span>
        {t(mode === "waiting" ? hm.waitingElapsed : hm.takingOverElapsed, {
          elapsed,
        })}
      </span>
    </span>
  );
}

export interface TakeoverHandoffBarProps {
  readonly extraAction?: ReactNode;
  readonly layout?: "dock" | "modal";
  readonly onHandedBack?: () => void;
  readonly onSendHandoffNote?: (note: string) => Promise<void> | void;
  readonly primaryButtonTestId?: string;
  readonly sessionId: string;
  readonly sessionState: OpenKitchenSessionState;
  readonly simple?: boolean;
}

/**
 * Atomic handoff controls for `user_taking_over`: lets the user hand browser
 * control back immediately or attach an optional 1-line note steered into the
 * active agent run (`⌘↵` / `Ctrl+↵`).
 */
export function TakeoverHandoffBar({
  extraAction,
  layout = "dock",
  onHandedBack,
  onSendHandoffNote,
  primaryButtonTestId = "open-kitchen-takeover-resume",
  sessionId,
  sessionState,
  simple = false,
}: TakeoverHandoffBarProps) {
  const t = useT();
  const [noteDraft, setNoteDraft] = useState("");
  const [noteExpanded, setNoteExpanded] = useState(false);
  const [resumePending, setResumePending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const isTakingOver = sessionState === "user_taking_over";
  const contextKey = `${sessionId}:${isTakingOver ? "taking_over" : "other"}`;
  const [prevContextKey, setPrevContextKey] = useState(contextKey);
  const resumePendingRef = useRef(false);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);

  if (prevContextKey !== contextKey) {
    setPrevContextKey(contextKey);
    setResumePending(false);
    setNoteDraft("");
    setNoteExpanded(false);
    setSubmitError(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset the re-entrancy ref whenever the active session changes or exits takeover.
  useEffect(() => {
    resumePendingRef.current = false;
  }, [contextKey]);

  const canSendNote = Boolean(onSendHandoffNote);
  const showNoteInput = canSendNote && (!simple || noteExpanded);
  const trimmedDraft = noteDraft.trim();
  const shortcutLabel = resolveShortcutLabel();

  async function handleSubmitHandoff() {
    if (resumePendingRef.current || resumePending) return;
    resumePendingRef.current = true;
    setResumePending(true);
    setSubmitError(null);
    const noteToSend = noteDraft.trim().slice(0, MAX_HANDOFF_NOTE_LENGTH);
    try {
      const res = await resumeOpenKitchenTakeover(sessionId);
      if (!res.ok) {
        if (mountedRef.current) {
          setSubmitError(t(om.actionErrorGeneric));
        }
        return;
      }

      inputRef.current?.blur();

      if (noteToSend.length > 0 && onSendHandoffNote) {
        try {
          await onSendHandoffNote(noteToSend);
          if (mountedRef.current) {
            setNoteDraft("");
            setNoteExpanded(false);
          }
          showToast({
            message: t(hm.handoffToastDoneWithNote),
            tone: "success",
            durationMs: 4000,
          });
        } catch {
          // Do not roll back the resumed browser session if note steering fails.
          showToast({
            message: t(hm.handoffToastNoteFailed),
            tone: "neutral",
            durationMs: 5000,
          });
        }
      } else {
        showToast({
          message: t(hm.handoffToastDone),
          tone: "success",
          durationMs: 3000,
        });
      }

      onHandedBack?.();
    } finally {
      resumePendingRef.current = false;
      if (mountedRef.current) {
        setResumePending(false);
      }
    }
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setNoteDraft("");
      if (simple) {
        setNoteExpanded(false);
      }
      event.currentTarget.blur();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleSubmitHandoff();
    }
  }

  function handleRevealNoteInput() {
    setNoteExpanded(true);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }

  const primaryLabel = resumePending
    ? t(om.takeoverResuming)
    : canSendNote && trimmedDraft.length > 0
      ? t(hm.handoffSubmitWithNote)
      : t(om.takeoverResumeAction);

  return (
    <div
      className={cn("mt-2 space-y-1.5", layout === "modal" && "w-full")}
      data-testid="open-kitchen-handoff-bar"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {showNoteInput ? (
          <div className="relative flex min-w-0 flex-1 basis-52 items-center">
            <input
              aria-label={t(hm.handoffNoteAria)}
              className="h-7 w-full min-w-0 rounded-md border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder transition-colors focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 motion-reduce:transition-none sm:pr-12"
              data-testid="open-kitchen-handoff-note-input"
              disabled={resumePending}
              maxLength={MAX_HANDOFF_NOTE_LENGTH}
              onChange={(event) => setNoteDraft(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={t(hm.handoffNotePlaceholder)}
              ref={inputRef}
              type="text"
              value={noteDraft}
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-2 hidden font-mono text-[10px] text-app-subtle sm:inline"
            >
              {shortcutLabel}
            </span>
          </div>
        ) : null}

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            data-testid={primaryButtonTestId}
            data-voice-risk="never"
            disabled={resumePending}
            onClick={() => void handleSubmitHandoff()}
            size="compact"
            tone="primary"
          >
            {primaryLabel}
          </Button>
          {canSendNote && simple && !noteExpanded ? (
            <Button
              data-testid="open-kitchen-handoff-note-toggle"
              disabled={resumePending}
              onClick={handleRevealNoteInput}
              size="compact"
              tone="ghost"
            >
              {t(hm.addNoteToggle)}
            </Button>
          ) : null}
          {extraAction}
        </div>
      </div>

      {showNoteInput && layout === "modal" ? (
        <p className="text-[11px] text-app-subtle">
          {t(hm.handoffShortcutHint, { shortcut: shortcutLabel })}
        </p>
      ) : null}

      {submitError ? (
        <p className="text-2xs text-app-danger" role="alert">
          {submitError}
        </p>
      ) : null}
    </div>
  );
}

export interface TakeoverResumingBannerProps {
  readonly domain?: string;
  readonly simple?: boolean;
}

/**
 * Calm transition banner rendered exclusively while `session.state === "resuming"`
 * so the UI never flashes the Take over button during handback.
 */
export function TakeoverResumingBanner({
  domain,
  simple = false,
}: TakeoverResumingBannerProps) {
  const t = useT();
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft/60 px-3 py-2 text-app-muted transition-colors motion-reduce:transition-none"
      data-testid="open-kitchen-resuming-banner"
      role="status"
    >
      <div className="flex min-w-0 items-start gap-2">
        <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-card text-app-status-success-text ring-1 ring-border">
          <Icon icon={CheckmarkCircle02Icon} size={12} />
        </span>
        <div className="min-w-0">
          <p className="text-xs font-semibold text-foreground">
            {t(hm.resumingTitle)}
          </p>
          <p className="mt-0.5 text-2xs leading-4 text-app-muted">
            {t(hm.resumingBody)}
          </p>
        </div>
      </div>
      {!simple && domain ? (
        <span className="max-w-44 truncate rounded-md bg-card px-1.5 py-0.5 font-mono text-[11px] text-app-subtle ring-1 ring-border">
          {domain}
        </span>
      ) : null}
    </div>
  );
}

export interface OpenKitchenErrorRecoveryCardProps {
  readonly className?: string;
  readonly errorMessage?: string;
  readonly onDismiss: () => void;
  readonly onRetry: () => Promise<void> | void;
  readonly simple?: boolean;
  readonly variant?: "dock" | "panel" | "modal";
}

/**
 * In-place recovery card rendered when `session.state === "error"`, replacing
 * the prior silent disappearance with plain status copy, Retry, and RAM Dismiss.
 */
export function OpenKitchenErrorRecoveryCard({
  className,
  errorMessage,
  onDismiss,
  onRetry,
  simple = false,
  variant = "dock",
}: OpenKitchenErrorRecoveryCardProps) {
  const t = useT();
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sanitizedDetail = simple
    ? null
    : sanitizeOpenKitchenErrorMessage(errorMessage);

  async function handleRetry() {
    if (checkingRef.current || checking) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      await onRetry();
    } finally {
      checkingRef.current = false;
      if (mountedRef.current) {
        setChecking(false);
      }
    }
  }

  return (
    <div
      className={cn(
        "rounded-xl border border-(--app-status-danger-border)/60 bg-(--app-status-danger-surface) p-3 shadow-xs transition-colors motion-reduce:transition-none",
        variant === "panel" ? "mx-4 my-2.5" : variant === "dock" ? "mb-2" : "",
        className,
      )}
      data-testid="open-kitchen-error-card"
      role="alert"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-card text-(--app-status-danger-text) ring-1 ring-(--app-status-danger-border)/40">
          <Icon icon={Alert02Icon} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-foreground">
            {t(hm.errorTitle)}
          </p>
          <p className="mt-0.5 text-xs leading-5 text-app-muted">
            {t(hm.errorDefaultBody)}
          </p>
          {sanitizedDetail ? (
            <p
              className="mt-1.5 truncate rounded-md border border-border bg-card/75 px-2 py-1 font-mono text-[11px] text-app-muted"
              data-testid="open-kitchen-error-detail"
              title={sanitizedDetail}
            >
              {sanitizedDetail}
            </p>
          ) : null}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <Button
              data-testid="open-kitchen-error-retry"
              disabled={checking}
              onClick={() => void handleRetry()}
              size="compact"
              tone="primary"
            >
              <Icon icon={RefreshIcon} size={12} />
              <span>{t(hm.errorRetryAction)}</span>
            </Button>
            <Button
              data-testid="open-kitchen-error-dismiss"
              data-voice-close=""
              disabled={checking}
              onClick={onDismiss}
              size="compact"
              tone="ghost"
            >
              {t(hm.errorDismissAction)}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
