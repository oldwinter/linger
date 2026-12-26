import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import type { CuaHumanTakeoverHintCapsule } from "@/features/open-kitchen/open-kitchen-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cuaHumanTakeoverMessages as m } from "./cua-human-takeover.messages";
import {
  isTakeoverCapsuleExpired,
  sanitizeTakeoverCapsuleSummary,
} from "./cua-human-takeover-model";
import {
  dismissCuaTakeoverHint,
  rememberCuaTakeoverHint,
} from "./cua-human-takeover-store";

export interface CuaTakeoverHintCapsuleStripProps {
  readonly capsule: CuaHumanTakeoverHintCapsule;
  readonly className?: string;
  readonly controlsAvailable: boolean;
  readonly roomId?: string;
  readonly onRemember?: (
    capsule: CuaHumanTakeoverHintCapsule,
  ) => Promise<{ readonly ok: boolean }> | void;
  readonly onDismiss?: (
    capsule: CuaHumanTakeoverHintCapsule,
  ) => Promise<{ readonly ok: boolean }> | void;
}

/**
 * Calm one-line post-takeover workaround micro-card (#44).
 *
 * Strict privacy & zero-silent-write invariants:
 * - Renders 0 DOM nodes whenever `capsule.sensitiveSkipped` is true, expired, or empty.
 * - Never writes to `.linger-cua-hints.json` until the user explicitly clicks
 *   "Remember this workaround".
 */
export function CuaTakeoverHintCapsuleStrip({
  capsule,
  className,
  controlsAvailable,
  onDismiss,
  onRemember,
  roomId,
}: CuaTakeoverHintCapsuleStripProps) {
  const t = useT();
  const capsuleId = capsule.capsuleId?.trim() ?? "";
  const summary = sanitizeTakeoverCapsuleSummary(capsule.summary);
  const [settledId, setSettledId] = useState<string | null>(null);
  const [expiredId, setExpiredId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<
    "remember" | "dismiss" | null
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
    if (!capsuleId || !capsule.expiresAt) return;
    const expiresMs = Date.parse(capsule.expiresAt);
    if (!Number.isFinite(expiresMs)) return;
    const delayMs = expiresMs - Date.now();
    if (delayMs <= 0) return;
    const timer = window.setTimeout(
      () => {
        if (mountedRef.current) {
          setExpiredId(capsuleId);
        }
      },
      Math.min(delayMs + 50, 2_147_483_647),
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [capsule.expiresAt, capsuleId]);

  if (
    capsule.sensitiveSkipped ||
    !capsuleId ||
    !summary ||
    settledId === capsuleId ||
    expiredId === capsuleId ||
    isTakeoverCapsuleExpired(capsule)
  ) {
    return null;
  }

  const effectiveRoomId = roomId ?? capsule.roomId;

  async function runCapsuleAction(kind: "remember" | "dismiss") {
    if (busyRef.current || pendingAction !== null || !controlsAvailable) return;
    busyRef.current = true;
    setPendingAction(kind);
    setActionError(null);
    try {
      const res =
        kind === "remember"
          ? onRemember
            ? await onRemember(capsule)
            : await rememberCuaTakeoverHint({
                capsuleId,
                ...(effectiveRoomId ? { roomId: effectiveRoomId } : {}),
                ...(capsule.agentId ? { agentId: capsule.agentId } : {}),
              })
          : onDismiss
            ? await onDismiss(capsule)
            : await dismissCuaTakeoverHint({
                capsuleId,
                ...(effectiveRoomId ? { roomId: effectiveRoomId } : {}),
                ...(capsule.agentId ? { agentId: capsule.agentId } : {}),
              });
      if (!mountedRef.current) return;
      if (res && !res.ok) {
        setActionError(t(m.capsuleActionError));
        return;
      }
      setSettledId(capsuleId);
      if (kind === "remember") {
        showToast({
          message: t(m.capsuleRememberedToast),
          tone: "success",
        });
      }
    } catch {
      if (mountedRef.current) {
        setActionError(t(m.capsuleActionError));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setPendingAction(null);
      }
    }
  }

  return (
    <section
      aria-label={t(m.capsuleAriaLabel)}
      className={cn(
        "mb-2 overflow-hidden rounded-xl border border-border bg-card shadow-xs transition-colors duration-150 motion-reduce:transition-none",
        className,
      )}
      data-capsule-id={capsuleId}
      data-testid="cua-takeover-hint-capsule"
    >
      <div className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground/80 ring-1 ring-border sm:mt-0"
          >
            <Icon icon={SparklesIcon} size={14} />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {capsule.appName ? (
                <span
                  className="inline-flex shrink-0 items-center rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                  data-testid="cua-takeover-hint-app"
                >
                  {capsule.appName}
                </span>
              ) : null}
              <p
                className="min-w-0 text-xs font-medium leading-5 text-foreground"
                data-testid="cua-takeover-hint-summary"
              >
                {summary}
              </p>
            </div>
            <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
              {t(m.capsulePrivacyHint)}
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
            data-testid="cua-takeover-hint-remember"
            data-voice-risk="confirm"
            disabled={!controlsAvailable || pendingAction !== null}
            loading={pendingAction === "remember"}
            onClick={() => void runCapsuleAction("remember")}
            size="compact"
            tone="primary"
          >
            <Icon icon={CheckmarkCircle02Icon} size={12} />
            <span>{t(m.capsuleRememberAction)}</span>
          </Button>

          <Button
            data-testid="cua-takeover-hint-dismiss"
            data-voice-close=""
            disabled={!controlsAvailable || pendingAction !== null}
            loading={pendingAction === "dismiss"}
            onClick={() => void runCapsuleAction("dismiss")}
            size="compact"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={12} />
            <span>{t(m.capsuleDismissAction)}</span>
          </Button>
        </div>
      </div>
    </section>
  );
}
