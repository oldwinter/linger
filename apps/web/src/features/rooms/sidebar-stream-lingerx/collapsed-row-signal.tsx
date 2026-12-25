import { cn } from "@/lib/cn";

import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";

export type CollapsedRowSignalTone = "error" | "attention" | "running";

export interface CollapsedRowSignalInput {
  /** Number of failed runs / critical danger items (parent + collapsed children). */
  readonly failedCount?: number;
  readonly hasFailed?: boolean;
  /** Number of tasks waiting for approval (parent + collapsed children). */
  readonly waitingApprovalCount?: number;
  /** Number of warning-level channel/item alerts. */
  readonly warningCount?: number;
  /** Unread message/mention count (parent + collapsed children). */
  readonly unreadCount?: number;
  readonly hasAttention?: boolean;
  /** Number of running tasks / active child runs (parent + collapsed children). */
  readonly runningCount?: number;
  readonly hasRunning?: boolean;
}

export interface CollapsedRowSignal {
  readonly tone: CollapsedRowSignalTone;
  /** Compact count displayed beside the calm dot (null when single non-unread signal). */
  readonly count: number | null;
  /** Raw underlying count for accessibility/tooltips. */
  readonly rawCount: number;
}

/**
 * Resolves the SINGLE highest-priority status signal for a collapsed sidebar
 * row (parent row + collapsed children) so collapsed rows never stack double
 * spinners, double red dots, or competing status pills.
 *
 * Strict priority order:
 *   1. error (Failed / critical alert)
 *   2. attention (Needs attention / waiting approval / warning / unread)
 *   3. running (Active / running)
 *   4. null (Idle with no signal)
 */
export function resolveCollapsedRowSignal(
  input: CollapsedRowSignalInput,
): CollapsedRowSignal | null {
  const failedCount = Math.max(0, Math.floor(input.failedCount ?? 0));
  if (input.hasFailed || failedCount > 0) {
    const rawCount = Math.max(failedCount, 1);
    return {
      count: rawCount > 1 ? rawCount : null,
      rawCount,
      tone: "error",
    };
  }

  const waitingApprovalCount = Math.max(
    0,
    Math.floor(input.waitingApprovalCount ?? 0),
  );
  const warningCount = Math.max(0, Math.floor(input.warningCount ?? 0));
  const unreadCount = Math.max(0, Math.floor(input.unreadCount ?? 0));

  if (
    input.hasAttention ||
    waitingApprovalCount > 0 ||
    warningCount > 0 ||
    unreadCount > 0
  ) {
    if (unreadCount > 0) {
      return {
        count: unreadCount,
        rawCount: unreadCount,
        tone: "attention",
      };
    }
    const attentionTotal = Math.max(waitingApprovalCount + warningCount, 1);
    return {
      count: attentionTotal > 1 ? attentionTotal : null,
      rawCount: attentionTotal,
      tone: "attention",
    };
  }

  const runningCount = Math.max(0, Math.floor(input.runningCount ?? 0));
  if (input.hasRunning || runningCount > 0) {
    const rawCount = Math.max(runningCount, 1);
    return {
      count: rawCount > 1 ? rawCount : null,
      rawCount,
      tone: "running",
    };
  }

  return null;
}

export function formatCollapsedSignalCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

const SIGNAL_TEXT_CLASS: Readonly<Record<CollapsedRowSignalTone, string>> = {
  attention: "text-(--app-status-warning-text)",
  error: "text-app-danger",
  running: "text-(--app-status-success-text)",
};

export function CollapsedRowSignalIndicator({
  onSurfaceAccent = false,
  signal,
  testId = "collapsed-row-signal",
}: {
  readonly onSurfaceAccent?: boolean;
  readonly signal: CollapsedRowSignal | null;
  readonly testId?: string;
}) {
  if (!signal) return null;

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 leading-none",
        onSurfaceAccent ? "text-current" : SIGNAL_TEXT_CLASS[signal.tone],
      )}
      data-signal-tone={signal.tone}
      data-testid={testId}
    >
      <CalmStatusDot halo={false} size="xs" tone={signal.tone} />
      {signal.count !== null ? (
        <span
          className="text-[10px] leading-none font-semibold tabular-nums"
          data-testid={`${testId}-count`}
        >
          {formatCollapsedSignalCount(signal.count)}
        </span>
      ) : null}
    </span>
  );
}
