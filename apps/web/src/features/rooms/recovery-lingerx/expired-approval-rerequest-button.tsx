import {
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Copy01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  createElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import type { Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import type { DecisionMessageCard } from "../cards/room-message-card-contract";
import { useInterfaceMode } from "../interface-mode/workspace-context";

import {
  buildExpiredApprovalDraft,
  resolveExpiredApprovalTitle,
} from "./expired-approval-draft";
import {
  formatWithdrawnPreview,
  normalizeWithdrawnMessageDraft,
  type QueuedMessageCancelOutcome,
  shouldRestoreWithdrawnDraft,
} from "./queued-withdraw-recovery";
import { recoveryLingerxMessages as rm } from "./recovery-lingerx.messages";

export { rm as recoveryLingerxMessages };

const PLACED_FEEDBACK_MS = 2_000;

export interface ExpiredApprovalRerequestButtonProps {
  readonly card: DecisionMessageCard;
  readonly insertComposerDraft: (text: string) => boolean;
  readonly isCliAction?: boolean;
  readonly summaryTitle?: string;
}

/**
 * Calm secondary action rendered beside the expired receipt on an approval
 * card. Clicking populates a sanitized follow-up draft in the local composer
 * without ever calling `onDecision`, sending a message, or reusing an expired
 * payload digest.
 */
export function ExpiredApprovalRerequestButton({
  card,
  insertComposerDraft,
  isCliAction,
  summaryTitle,
}: ExpiredApprovalRerequestButtonProps) {
  const { t } = useTranslation();
  const interfaceMode = useInterfaceMode();
  const expertMode = interfaceMode?.simple === false;
  const resetKey = `${card.decision_id}:${card.version}`;
  const [placedKey, setPlacedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const placed = placedKey === resetKey;

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const safeTitle = resolveExpiredApprovalTitle({
    card,
    isCliAction,
    summaryTitle,
    t,
  });

  function handleClick() {
    if (placed) return;
    const draft = buildExpiredApprovalDraft({
      card,
      isCliAction,
      summaryTitle,
      t,
    });
    const inserted = insertComposerDraft(draft);
    if (!inserted) {
      showToast({
        message: t(rm.rerequestToastUnavailable),
        tone: "danger",
      });
      return;
    }
    setPlacedKey(resetKey);
    showToast({
      message: t(rm.rerequestToastPlaced),
      tone: "neutral",
    });
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setPlacedKey(null);
    }, PLACED_FEEDBACK_MS);
  }

  return (
    <Button
      aria-label={t(rm.rerequestActionAria, { title: safeTitle })}
      className="min-h-7 gap-1 text-[11px] motion-reduce:transition-none sm:min-h-[26px]"
      data-testid={`expired-approval-rerequest-${card.decision_id}`}
      onClick={handleClick}
      size="compact"
      title={t(expertMode ? rm.rerequestHintExpert : rm.rerequestHint)}
      tone="secondary"
      type="button"
    >
      <Icon icon={placed ? Tick02Icon : ArrowTurnBackwardIcon} size={12} />
      <span aria-live="polite">
        {placed ? t(rm.rerequestPlacedAction) : t(rm.rerequestAction)}
      </span>
    </Button>
  );
}

export interface QueuedWithdrawFallbackEntry {
  readonly node: ReactNode;
  readonly roomId?: string;
}

/**
 * Applies post-cancel draft recovery for a queued message. Returns:
 * - `undefined`: no recovery needed (not canceled, empty, duplicate, or unwired)
 * - `null`: restored directly into the composer (clear any fallback bar)
 * - `QueuedWithdrawFallbackEntry`: composer unavailable, show 1-line copy fallback
 */
export function applyWithdrawnDraftRecovery({
  itemId,
  onDismiss,
  outcome,
  rawText,
  restoreDraft,
  restoredIds,
  roomId,
  t,
}: {
  readonly itemId: string;
  readonly onDismiss: () => void;
  readonly outcome: void | QueuedMessageCancelOutcome;
  readonly rawText: string;
  readonly restoreDraft?: (text: string) => boolean;
  readonly restoredIds: Set<string>;
  readonly roomId?: string;
  readonly t: Translate;
}): QueuedWithdrawFallbackEntry | null | undefined {
  if (!shouldRestoreWithdrawnDraft(outcome, rawText) || !restoreDraft) {
    return undefined;
  }
  const draft = normalizeWithdrawnMessageDraft(rawText);
  if (!draft || restoredIds.has(itemId)) {
    return undefined;
  }
  if (restoredIds.size >= 64) {
    const oldest = restoredIds.values().next().value;
    if (oldest !== undefined) restoredIds.delete(oldest);
  }
  restoredIds.add(itemId);
  if (restoreDraft(draft)) {
    showToast({
      message: t(rm.queuedRestoredToDraftToast),
      tone: "neutral",
    });
    return null;
  }
  return {
    node: createElement(QueuedWithdrawFallbackBar, {
      onDismiss,
      preview: formatWithdrawnPreview(draft, 56),
      text: draft,
    }),
    roomId,
  };
}

/**
 * Calm one-line fallback recovery strip rendered inside `QueuedMessagesBar`
 * only when a withdrawn message cannot be written back into the composer.
 */
export function QueuedWithdrawFallbackBar({
  onDismiss,
  preview,
  text,
}: {
  readonly onDismiss: () => void;
  readonly preview: string;
  readonly text: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      const { writeClipboardText } = await import("@/lib/clipboard");
      await writeClipboardText(text);
      setCopied(true);
      showToast({
        message: t(rm.queuedFallbackCopiedToast),
        tone: "neutral",
      });
    } catch {
      showToast({
        message: t(rm.queuedFallbackCopyFailedToast),
        tone: "danger",
      });
    }
  }

  return (
    <div
      className="mt-1 flex min-w-0 items-center justify-between gap-2 rounded-lg border border-app-border/80 bg-app-surface px-2 py-1 text-[11px] text-app-body"
      data-testid="queued-withdraw-fallback-bar"
      role="status"
    >
      <span className="min-w-0 flex-1 truncate">
        {t(rm.queuedFallbackNotice, { preview })}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          className="h-6 px-1.5 text-[11px] motion-reduce:transition-none"
          data-testid="queued-withdraw-fallback-copy"
          onClick={() => void handleCopy()}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={copied ? Tick02Icon : Copy01Icon} size={11} />
          <span aria-live="polite">{t(rm.queuedFallbackCopyAction)}</span>
        </Button>
        <button
          aria-label={t(rm.queuedFallbackDismissAria)}
          className="shrink-0 rounded p-0.5 text-app-muted hover:text-foreground motion-reduce:transition-none"
          data-testid="queued-withdraw-fallback-dismiss"
          data-voice-close=""
          onClick={onDismiss}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={11} />
        </button>
      </div>
    </div>
  );
}
