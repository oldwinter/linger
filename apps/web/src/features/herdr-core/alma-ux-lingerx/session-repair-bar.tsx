import {
  Alert01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type {
  HerdrCoreLoginSession,
  HerdrCorePtyUsage,
  HerdrCoreSessionRepairResponse,
} from "../types";
import { useHerdrInterfaceMode } from "../use-herdr-interface-mode";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  getPtyRemainingSlots,
  isNonGuiSessionError,
  isPtyCapacityLow,
  isRepairCooldownError,
  needsLoginSessionRepair,
  resolveRepairCooldownSeconds,
} from "./session-health-helpers";

interface RepairFeedback {
  readonly tone: "success" | "warning" | "danger";
  readonly kind?: "cooldown" | "result" | "error";
  readonly text: string;
  readonly detail?: string;
}

export interface SessionRepairBarProps {
  readonly client: HerdrCoreClient;
  readonly loginSession: HerdrCoreLoginSession | null | undefined;
  readonly compact?: boolean;
  readonly className?: string;
  readonly onRepaired?: () => void;
}

function mapIncompleteRepairReason(
  result: HerdrCoreSessionRepairResponse,
  t: ReturnType<typeof useT>,
  simple: boolean,
): { readonly text: string; readonly detail?: string } {
  const rawMessage = result.message?.trim() || undefined;
  let localized: string | null = null;
  switch (result.reason) {
    case "unverified_holders_skipped":
      localized = t(ux.sessionRepairIncompleteUnverifiedHolders);
      break;
    case "unconfirmed_session":
      localized = t(ux.sessionRepairIncompleteUnconfirmed);
      break;
    case "verification_failed":
      localized = t(ux.sessionRepairIncompleteVerificationFailed);
      break;
    case "still_background":
      localized = t(ux.sessionRepairIncompleteStillBackground);
      break;
    case "holders_remaining":
      localized = t(ux.sessionRepairIncompleteHoldersRemaining);
      break;
    default:
      break;
  }

  if (localized) {
    return {
      text: localized,
      ...(!simple && rawMessage ? { detail: rawMessage } : {}),
    };
  }
  if (!simple && rawMessage) {
    return { text: rawMessage };
  }
  return { text: t(ux.sessionRepairIncompleteFallback) };
}

/**
 * Restrained Raycast × Orca session repair bar shown when macOS `herdr-core`
 * runs outside an Aqua GUI session or still holds retired SSH holders.
 * Never auto-invokes repair; uses a synchronous `useRef` guard to prevent
 * concurrent double-click submissions and cleans up cooldown timers on unmount.
 */
export function SessionRepairBar({
  client,
  loginSession,
  compact = false,
  className,
  onRepaired,
}: SessionRepairBarProps) {
  const t = useT();
  const simple = Boolean(useHerdrInterfaceMode()?.simple);
  const [repairing, setRepairing] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [feedback, setFeedback] = useState<RepairFeedback | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);
  const targetKeyRef = useRef(`${client.transportMode}:${client.computerId}`);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Isolate repair state, cooldown timers, and in-flight responses strictly per
  // (computerId, transportMode) so switching computers never leaks state.
  useEffect(() => {
    const nextKey = `${client.transportMode}:${client.computerId}`;
    if (targetKeyRef.current === nextKey) return;
    targetKeyRef.current = nextKey;
    requestEpochRef.current += 1;
    inFlightRef.current = false;
    setRepairing(false);
    setCooldownSeconds(0);
    setFeedback(null);
  }, [client.computerId, client.transportMode]);

  const isCoolingDown = cooldownSeconds > 0;
  useEffect(() => {
    if (!isCoolingDown) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [isCoolingDown]);

  // Clear cooldown banner cleanly once the countdown reaches 0.
  useEffect(() => {
    if (cooldownSeconds === 0) {
      setFeedback((curr) => (curr?.kind === "cooldown" ? null : curr));
    }
  }, [cooldownSeconds]);

  const needsRepair = needsLoginSessionRepair(loginSession);
  if (!needsRepair && !feedback) {
    return null;
  }

  async function handleRepair() {
    if (
      inFlightRef.current ||
      repairing ||
      cooldownSeconds > 0 ||
      typeof client.repairSession !== "function"
    ) {
      return;
    }
    const epoch = requestEpochRef.current;
    inFlightRef.current = true;
    setRepairing(true);
    setFeedback(null);
    try {
      const result = await client.repairSession();
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;

      if (result.repaired) {
        const handedOff =
          typeof result.handed_off_holders === "number" &&
          result.handed_off_holders > 0
            ? result.handed_off_holders
            : 0;
        setFeedback({
          tone: "success",
          kind: "result",
          text:
            handedOff > 0
              ? t(ux.sessionRepairSuccessWithHolders, { count: handedOff })
              : t(ux.sessionRepairSuccess),
        });
        onRepaired?.();
      } else if (result.already_healthy) {
        setFeedback({
          tone: "success",
          kind: "result",
          text: t(ux.sessionRepairAlreadyHealthy),
        });
        onRepaired?.();
      } else {
        const mapped = mapIncompleteRepairReason(result, t, simple);
        setFeedback({
          tone: "warning",
          kind: "result",
          text: mapped.text,
          ...(mapped.detail ? { detail: mapped.detail } : {}),
        });
      }
    } catch (error) {
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;
      if (isNonGuiSessionError(error)) {
        setFeedback({
          tone: "danger",
          kind: "error",
          text: t(ux.sessionRepairNonGuiError),
        });
      } else if (isRepairCooldownError(error)) {
        const seconds = resolveRepairCooldownSeconds(error);
        setCooldownSeconds(seconds);
        setFeedback({
          tone: "warning",
          kind: "cooldown",
          text: t(ux.sessionRepairCooldownNotice, { seconds }),
        });
      } else {
        const rawError =
          error instanceof Error ? error.message.trim() : String(error).trim();
        setFeedback({
          tone: "danger",
          kind: "error",
          text: simple
            ? t(ux.sessionRepairFailedSimple)
            : rawError || t(ux.sessionRepairFailedSimple),
        });
      }
    } finally {
      if (requestEpochRef.current === epoch) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setRepairing(false);
        }
      }
    }
  }

  const canRepair = typeof client.repairSession === "function";

  return (
    <div
      className={cn(
        "flex shrink-0 flex-col gap-1.5 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/80 px-3 py-2 text-xs",
        compact && "rounded-lg border px-2.5 py-2",
        !needsRepair &&
          feedback?.tone === "success" &&
          "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)]",
        className,
      )}
      data-testid="herdr-session-repair-bar"
      role={feedback?.tone === "danger" ? "alert" : "status"}
    >
      {needsRepair && loginSession ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Icon
              className="mt-0.5 shrink-0 text-[var(--app-status-warning-text)]"
              icon={Alert01Icon}
              size={14}
            />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-foreground">
                {t(ux.sessionRepairTitleSimple)}
              </p>
              <p className="mt-0.5 leading-snug text-muted-foreground">
                {loginSession.gui === false
                  ? t(ux.sessionRepairBodySimple)
                  : t(ux.sessionRepairHoldersBodySimple)}
              </p>
              {!simple ? (
                <p
                  className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums"
                  data-testid="herdr-session-repair-expert-meta"
                >
                  {t(ux.sessionRepairExpertMeta, {
                    manager: loginSession.manager_name || "unknown",
                    holders: loginSession.retired_ssh_holders,
                  })}
                </p>
              ) : null}
            </div>
          </div>

          {canRepair ? (
            <Button
              className="shrink-0 self-start tabular-nums sm:self-auto"
              data-testid="herdr-session-repair-btn"
              data-voice-risk="never"
              disabled={repairing || cooldownSeconds > 0}
              loading={repairing}
              onClick={() => void handleRepair()}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={12} />
              <span>
                {repairing
                  ? t(ux.sessionRepairing)
                  : cooldownSeconds > 0
                    ? t(ux.sessionRepairCooldown, { seconds: cooldownSeconds })
                    : t(ux.sessionRepairAction)}
              </span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {feedback ? (
        <div
          className={cn(
            "flex items-start justify-between gap-2 rounded-md border px-2 py-1 text-[11px] tabular-nums",
            feedback.tone === "success"
              ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
              : feedback.tone === "warning"
                ? "border-[var(--app-status-warning-border)] bg-card/85 text-[var(--app-status-warning-text)]"
                : "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]",
          )}
          data-testid="herdr-session-repair-feedback"
        >
          <span className="flex min-w-0 flex-1 items-start gap-1.5">
            <Icon
              className="mt-0.5 shrink-0"
              icon={
                feedback.tone === "success"
                  ? CheckmarkCircle02Icon
                  : Alert01Icon
              }
              size={12}
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
              <span>
                {feedback.kind === "cooldown" && cooldownSeconds > 0
                  ? t(ux.sessionRepairCooldownNotice, {
                      seconds: cooldownSeconds,
                    })
                  : feedback.text}
              </span>
              {!simple && feedback.detail ? (
                <span
                  className="font-mono text-[10px] opacity-80"
                  data-testid="herdr-session-repair-feedback-detail"
                >
                  {feedback.detail}
                </span>
              ) : null}
            </span>
          </span>
          <button
            aria-label={t(ux.sessionRepairDismiss)}
            className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
            data-voice-close=""
            onClick={() => setFeedback(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={11} />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export interface PtyCapacityAlertProps {
  readonly ptyUsage: HerdrCorePtyUsage | null | undefined;
  readonly variant?: "pill" | "banner";
  readonly className?: string;
  readonly onViewTerminals?: () => void;
}

/**
 * Restrained amber capacity pill or banner shown when host PTY usage reaches
 * or approaches its reserve margin. Guides the user to close unused terminals
 * manually — never auto-closes or sleeps any terminal.
 */
export function PtyCapacityAlert({
  ptyUsage,
  variant = "banner",
  className,
  onViewTerminals,
}: PtyCapacityAlertProps) {
  const t = useT();
  const simple = Boolean(useHerdrInterfaceMode()?.simple);

  if (!isPtyCapacityLow(ptyUsage) || !ptyUsage) {
    return null;
  }

  const remaining = getPtyRemainingSlots(ptyUsage);

  if (variant === "pill") {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-warning-text)] tabular-nums",
          className,
        )}
        data-testid="herdr-pty-capacity-pill"
        title={
          simple
            ? t(ux.ptyCapacityWarningBodySimple, {
                remaining,
                used: ptyUsage.used,
                max: ptyUsage.max,
              })
            : t(ux.ptyCapacityWarningBodyExpert, {
                remaining,
                reserve: ptyUsage.reserve,
                used: ptyUsage.used,
                max: ptyUsage.max,
              })
        }
      >
        <Icon icon={Alert01Icon} size={11} />
        <span>
          {t(simple ? ux.ptyCapacityBadgeSimple : ux.ptyCapacityBadgeExpert, {
            used: ptyUsage.used,
            max: ptyUsage.max,
          })}
        </span>
      </span>
    );
  }

  return (
    <div
      className={cn(
        "flex shrink-0 flex-col gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/75 px-3 py-1.5 text-xs text-[var(--app-status-warning-text)] tabular-nums sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
      data-testid="herdr-pty-capacity-banner"
      role="status"
    >
      <div className="flex min-w-0 flex-1 items-start gap-1.5">
        <Icon className="mt-0.5 shrink-0" icon={Alert01Icon} size={13} />
        <div className="min-w-0 flex-1">
          <span className="font-semibold">
            {t(ux.ptyCapacityWarningTitleSimple)}
          </span>
          <span className="ml-1.5 text-foreground/90">
            {simple
              ? t(ux.ptyCapacityWarningBodySimple, {
                  remaining,
                  used: ptyUsage.used,
                  max: ptyUsage.max,
                })
              : t(ux.ptyCapacityWarningBodyExpert, {
                  remaining,
                  reserve: ptyUsage.reserve,
                  used: ptyUsage.used,
                  max: ptyUsage.max,
                })}
          </span>
        </div>
      </div>

      {onViewTerminals ? (
        <Button
          className="shrink-0 self-start sm:self-auto"
          data-testid="herdr-pty-view-terminals-btn"
          onClick={onViewTerminals}
          size="compact"
          tone="secondary"
          type="button"
        >
          <span>{t(ux.ptyJumpToTerminals)}</span>
        </Button>
      ) : null}
    </div>
  );
}
