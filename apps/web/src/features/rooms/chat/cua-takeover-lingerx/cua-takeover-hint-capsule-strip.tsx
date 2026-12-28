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
  const safeCapsule = capsule && typeof capsule === "object" ? capsule : null;
  const capsuleId =
    typeof safeCapsule?.capsuleId === "string"
      ? safeCapsule.capsuleId.trim()
      : "";
  const summary = sanitizeTakeoverCapsuleSummary(safeCapsule?.summary);
  const appName =
    typeof safeCapsule?.appName === "string" ? safeCapsule.appName.trim() : "";
  const expiresAt =
    typeof safeCapsule?.expiresAt === "string"
      ? safeCapsule.expiresAt
      : undefined;
  const capsuleRoomId =
    typeof safeCapsule?.roomId === "string" && safeCapsule.roomId.trim()
      ? safeCapsule.roomId.trim()
      : undefined;
  const agentId =
    typeof safeCapsule?.agentId === "string" && safeCapsule.agentId.trim()
      ? safeCapsule.agentId.trim()
      : undefined;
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
    if (!capsuleId || !expiresAt) return;
    const expiresMs = Date.parse(expiresAt);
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
  }, [expiresAt, capsuleId]);

  if (
    !safeCapsule ||
    safeCapsule.sensitiveSkipped ||
    !capsuleId ||
    !summary ||
    settledId === capsuleId ||
    expiredId === capsuleId ||
    isTakeoverCapsuleExpired(safeCapsule)
  ) {
    return null;
  }

  const effectiveRoomId = roomId ?? capsuleRoomId;

  async function runCapsuleAction(kind: "remember" | "dismiss") {
    if (
      !safeCapsule ||
      busyRef.current ||
      pendingAction !== null ||
      !controlsAvailable
    ) {
      return;
    }
    busyRef.current = true;
    setPendingAction(kind);
    setActionError(null);
    try {
      const res =
        kind === "remember"
          ? onRemember
            ? await onRemember(safeCapsule)
            : await rememberCuaTakeoverHint({
                capsuleId,
                ...(effectiveRoomId ? { roomId: effectiveRoomId } : {}),
                ...(agentId ? { agentId } : {}),
              })
          : onDismiss
            ? await onDismiss(safeCapsule)
            : await dismissCuaTakeoverHint({
                capsuleId,
                ...(effectiveRoomId ? { roomId: effectiveRoomId } : {}),
                ...(agentId ? { agentId } : {}),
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
        "mb-2 min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-card shadow-xs transition-colors duration-150 motion-reduce:transition-none",
        className,
      )}
      data-capsule-id={capsuleId}
      data-testid="cua-takeover-hint-capsule"
    >
      <div className="flex min-w-0 max-w-full flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="flex min-w-0 max-w-full flex-1 items-start gap-2.5 sm:items-center">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground/80 ring-1 ring-border sm:mt-0"
          >
            <Icon icon={SparklesIcon} size={14} />
          </span>

          <div className="min-w-0 max-w-full flex-1">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              {appName ? (
                <span
                  className="inline-block min-w-0 max-w-full truncate rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-4 text-muted-foreground"
                  data-testid="cua-takeover-hint-app"
                  title={appName}
                >
                  {appName}
                </span>
              ) : null}
              <p
                className="min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-xs font-medium leading-5 text-foreground"
                data-testid="cua-takeover-hint-summary"
              >
                {summary}
              </p>
            </div>
            <p className="mt-0.5 min-w-0 max-w-full break-words text-[11px] leading-4 text-muted-foreground">
              {t(m.capsulePrivacyHint)}
            </p>
            {actionError ? (
              <p
                className="mt-1 min-w-0 max-w-full break-words text-[11px] leading-4 text-app-danger"
                role="alert"
              >
                {actionError}
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-1.5 pl-9 sm:pl-0">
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
