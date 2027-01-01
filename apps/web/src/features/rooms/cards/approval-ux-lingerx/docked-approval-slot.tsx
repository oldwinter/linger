import "../../chat/reading-flow-lingerx/reading-flow-lingerx.css";
import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useId, useMemo, useState } from "react";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { findTimelineMessageElement } from "../../chat/use-room-timeline-scroll";
import type { RoomChatConversationState } from "../../chat/use-room-chat-conversation-state";
import type { RoomChatData } from "../../chat/use-room-chat-data";
import type { RoomChatTimelineActions } from "../../chat/use-room-chat-timeline-actions";
import { DiffLinesBody } from "../../runtime-status/runtime-activity-entries";
import type {
  DecisionMessageCard,
  RoomCardDecision,
} from "../room-message-card-contract";
import { approvalUxMessages as m } from "./approval-ux.messages";
import {
  getRoomComposerApprovalState,
  type RegisteredApprovalCard,
} from "./approval-ux-store";
import {
  extractDockedApprovalSummary,
  useDockedApprovalCard,
} from "./use-docked-approval-card";

const BLOCKING_OVERLAY_SELECTOR = [
  "dialog[open]:not([hidden])",
  '[aria-modal="true"]:not([hidden])',
  '[role="dialog"]:not([hidden])',
  '[role="alertdialog"]:not([hidden])',
  '[role="menu"]:not([hidden])',
  '[role="listbox"]:not([hidden])',
  '[role="combobox"][aria-expanded="true"]',
].join(", ");

function hasVisibleBlockingOverlay(): boolean {
  if (typeof document === "undefined") return false;
  const nodes = document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR);
  for (const node of nodes) {
    if (!node.closest('[hidden], [inert], [aria-hidden="true"]')) {
      return true;
    }
  }
  return false;
}

function isEditableTarget(element: Element | null): boolean {
  if (!element) return false;
  const tag = element.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (
    element instanceof HTMLElement &&
    (element.isContentEditable ||
      element.getAttribute("contenteditable") === "true" ||
      element.getAttribute("contenteditable") === "")
  ) {
    return true;
  }
  return element.getAttribute("role") === "textbox";
}

function isInteractiveControl(element: Element | null): boolean {
  if (!element) return false;
  return (
    element.closest(
      'button, a[href], summary, [role="button"], [role="link"], input, select, textarea',
    ) !== null
  );
}

export interface DockedApprovalCardProps {
  readonly card: DecisionMessageCard;
  readonly messageId: string;
  readonly onDecision: (decision: RoomCardDecision) => Promise<void> | void;
  readonly onDismiss: () => void;
  readonly onViewInThread?: () => void;
  readonly registeredCard: RegisteredApprovalCard | null;
  readonly requesterName?: string;
  readonly scopeKey: string;
}

/**
 * Refined porcelain approval decision card docked above the composer slot.
 * Reuses existing registered approval actions and `ApprovalKeyboardHost`
 * shortcuts (`Enter` Approve), adding `Esc` Skip and `Space` Details handling
 * alongside a quiet 11px muted shortcut footer.
 */
export function DockedApprovalCard({
  card,
  messageId,
  onDecision,
  onDismiss,
  onViewInThread,
  registeredCard,
  requesterName,
  scopeKey,
}: DockedApprovalCardProps) {
  const t = useT();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const summary = useMemo(() => extractDockedApprovalSummary(card), [card]);
  const hasPayloadDetails = Boolean(
    summary.rationale || summary.detailText || summary.diffText,
  );

  const matchedRegistered =
    registeredCard && registeredCard.decisionId === card.decision_id
      ? registeredCard
      : null;
  const registeredApprove = matchedRegistered?.actions.find(
    (action) => action.kind === "approve",
  );
  const registeredDeny = matchedRegistered?.actions.find(
    (action) => action.kind === "deny",
  );

  const cooldownActive = Boolean(matchedRegistered?.cooldownActive);
  const requiresExpandBeforeApprove = Boolean(
    matchedRegistered?.requiresExpandBeforeApprove && !detailsOpen,
  );
  const approveDisabled =
    submitting ||
    cooldownActive ||
    requiresExpandBeforeApprove ||
    Boolean(registeredApprove?.disabled);
  const denyDisabled = submitting || Boolean(registeredDeny?.disabled);

  const toggleDetails = useCallback(() => {
    setDetailsOpen((prev) => {
      const next = !prev;
      if (next) {
        matchedRegistered?.triggerExpand?.();
      }
      return next;
    });
  }, [matchedRegistered]);

  const submitFallbackDecision = useCallback(
    async (decision: "approve" | "deny") => {
      if (submitting) return;
      setSubmitting(true);
      setErrorMessage(null);
      try {
        await onDecision({
          decision,
          expectedVersion: card.version,
          messageId,
          requestId: card.decision_id,
        });
      } catch {
        setErrorMessage(t(m.dockedDecisionFailed));
      } finally {
        setSubmitting(false);
      }
    },
    [card.decision_id, card.version, messageId, onDecision, submitting, t],
  );

  const handleApprove = useCallback(() => {
    if (approveDisabled) return;
    setErrorMessage(null);
    if (registeredApprove) {
      registeredApprove.invoke();
      return;
    }
    void submitFallbackDecision("approve");
  }, [approveDisabled, registeredApprove, submitFallbackDecision]);

  const handleDeny = useCallback(() => {
    if (denyDisabled) return;
    setErrorMessage(null);
    if (registeredDeny) {
      registeredDeny.invoke();
      return;
    }
    void submitFallbackDecision("deny");
  }, [denyDisabled, registeredDeny, submitFallbackDecision]);

  // Coordinate Esc (Skip/dismiss dock) and Space (toggle Details) while
  // letting ApprovalKeyboardHost own Enter / 1-4 without double-firing.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposition(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (hasVisibleBlockingOverlay()) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
        return;
      }

      if (event.key === " " || event.code === "Space") {
        const activeEl = document.activeElement;
        if (isEditableTarget(activeEl) || isInteractiveControl(activeEl)) {
          return;
        }
        const composer = getRoomComposerApprovalState(scopeKey);
        if (
          !composer.isEmpty ||
          composer.pickerOpen ||
          composer.voiceModeActive
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        toggleDetails();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onDismiss, scopeKey, toggleDetails]);

  return (
    <div
      className="room-readable docked-approval-slot"
      data-docked-approval-slot="true"
    >
      <section
        aria-label={t(m.dockedApprovalLabel)}
        className="docked-approval-card px-3.5 py-3"
        data-decision-id={card.decision_id}
        data-docked-approval-card="true"
      >
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-app-border bg-app-surface-soft text-app-ink"
          >
            <Icon icon={SquareLock02Icon} size={14} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <h3 className="truncate text-[13.5px] leading-5 font-medium text-app-ink">
                  {summary.title}
                </h3>
                <p className="mt-0.5 truncate text-xs leading-4 text-app-muted">
                  {requesterName
                    ? t(m.dockedRequesterLabel, { name: requesterName })
                    : t(m.dockedApprovalLabel)}
                  {summary.toolName ? ` · ${summary.toolName}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {onViewInThread ? (
                  <button
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                    data-docked-approval-view-thread="true"
                    onClick={onViewInThread}
                    type="button"
                  >
                    <span>{t(m.dockedViewInThreadAction)}</span>
                    <Icon icon={ArrowUpRight01Icon} size={12} />
                  </button>
                ) : null}
                <button
                  aria-label={t(m.dockedSkipAction)}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                  data-docked-approval-dismiss="true"
                  onClick={onDismiss}
                  title={t(m.dockedSkipAction)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={13} />
                </button>
              </div>
            </div>

            {!detailsOpen && summary.commandPreview ? (
              <p className="mt-1.5 truncate rounded-lg border border-app-border bg-app-surface-soft px-2.5 py-1 font-mono text-xs leading-5 text-app-ink">
                {summary.commandPreview}
              </p>
            ) : null}
          </div>
        </div>

        {detailsOpen ? (
          <div
            className="mt-2.5 space-y-2 rounded-[10px] border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs leading-5"
            data-docked-approval-details="true"
            id={detailsId}
          >
            {summary.rationale ? (
              <div>
                <p className="text-[11px] font-medium text-app-muted">
                  {t(m.dockedRationaleLabel)}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-app-ink">
                  {summary.rationale}
                </p>
              </div>
            ) : null}
            {summary.detailText ? (
              <div>
                <p className="text-[11px] font-medium text-app-muted">
                  {t(m.dockedCommandLabel)}
                </p>
                <pre className="workspace-scrollbar mt-1 max-h-36 overflow-auto rounded-lg border border-app-border bg-app-surface p-2 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-app-ink select-text">
                  <code>{summary.detailText}</code>
                </pre>
              </div>
            ) : null}
            {summary.diffText ? (
              <div>
                <p className="text-[11px] font-medium text-app-muted">
                  {t(m.dockedChangesLabel)}
                </p>
                <div className="mt-1 overflow-hidden rounded-lg border border-app-border bg-app-surface">
                  <DiffLinesBody diff={summary.diffText} />
                </div>
              </div>
            ) : null}
            {!hasPayloadDetails ? (
              <p className="text-app-muted">{t(m.dockedDetailsEmpty)}</p>
            ) : null}
          </div>
        ) : null}

        {requiresExpandBeforeApprove ? (
          <p
            className="mt-2 text-xs text-app-muted"
            data-docked-approval-expand-hint="true"
            role="status"
          >
            {t(m.expandToReviewHint)}
          </p>
        ) : null}

        {errorMessage ? (
          <p className="mt-2 text-xs text-app-danger" role="alert">
            {errorMessage}
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <button
            aria-controls={detailsId}
            aria-expanded={detailsOpen}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            data-docked-approval-details-toggle="true"
            onClick={toggleDetails}
            type="button"
          >
            <span>
              {detailsOpen
                ? t(m.dockedHideDetailsAction)
                : t(m.dockedDetailsAction)}
            </span>
            <Icon
              className={cn(
                "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                detailsOpen && "rotate-180",
              )}
              icon={ArrowDown01Icon}
              size={13}
            />
          </button>

          <div className="flex items-center gap-1.5">
            <button
              className="inline-flex h-8 cursor-pointer items-center rounded-lg px-2.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
              data-docked-approval-skip="true"
              onClick={onDismiss}
              type="button"
            >
              {t(m.dockedSkipAction)}
            </button>
            <button
              className="docked-approval-btn-secondary"
              data-docked-approval-deny="true"
              disabled={denyDisabled}
              onClick={handleDeny}
              type="button"
            >
              {t(m.dockedDenyAction)}
            </button>
            <button
              className="docked-approval-btn-primary"
              data-docked-approval-approve="true"
              disabled={approveDisabled}
              onClick={handleApprove}
              title={
                cooldownActive
                  ? t(m.cooldownGuardedHint)
                  : requiresExpandBeforeApprove
                    ? t(m.expandToReviewHint)
                    : undefined
              }
              type="button"
            >
              {submitting ? t(m.dockedSubmitting) : t(m.dockedApproveAction)}
            </button>
          </div>
        </div>
      </section>

      <div
        aria-hidden="true"
        className="docked-approval-shortcut-bar"
        data-docked-approval-shortcuts="true"
      >
        <span className="inline-flex items-center gap-1">
          <kbd className="docked-approval-kbd">
            {t(m.dockedShortcutKeyEnter)}
          </kbd>
          <span>{t(m.dockedShortcutApprove)}</span>
        </span>
        <span aria-hidden="true">·</span>
        <span className="inline-flex items-center gap-1">
          <kbd className="docked-approval-kbd">{t(m.dockedShortcutKeyEsc)}</kbd>
          <span>{t(m.dockedShortcutSkip)}</span>
        </span>
        <span aria-hidden="true">·</span>
        <span className="inline-flex items-center gap-1">
          <kbd className="docked-approval-kbd">
            {t(m.dockedShortcutKeySpace)}
          </kbd>
          <span>{t(m.dockedShortcutDetails)}</span>
        </span>
      </div>
    </div>
  );
}

/**
 * Self-contained single-line composer-slot mount for Package C's docked
 * keyboard-first approval card. Keeps seam isolation clean inside
 * `room-chat-composer-section.tsx`.
 */
export function DockedApprovalSlot({
  actions,
  data,
  state,
}: {
  readonly actions: RoomChatTimelineActions;
  readonly data: RoomChatData;
  readonly state: RoomChatConversationState;
}) {
  const { active, candidate, dismiss, registeredCard, scopeKey } =
    useDockedApprovalCard({
      atBottom: !state.timeline.awayFromLatest,
      currentActorId: state.currentActorId,
      messages: state.orderedMessages,
      roomId: data.roomId,
      tenantId: data.tenantId,
      workspaceAgentIds: actions.workspaceAgentIds,
    });

  const handleViewInThread = useCallback(() => {
    if (!candidate) return;
    dismiss();
    const viewport = state.timeline.timelineElement;
    if (!viewport) return;
    const row = findTimelineMessageElement(viewport, candidate.message.id);
    row?.scrollIntoView({
      behavior: navigationScrollBehavior(),
      block: "center",
    });
  }, [candidate, dismiss, state.timeline.timelineElement]);

  if (!active || !candidate) return null;

  const requester = candidate.card.requester ?? candidate.message.author;
  const requesterName =
    actions.actorDisplayNames[requester.id] ?? requester.display_name;

  return (
    <DockedApprovalCard
      card={candidate.card}
      messageId={candidate.message.id}
      onDecision={actions.timelineActions.onCardDecision}
      onDismiss={dismiss}
      onViewInThread={handleViewInThread}
      registeredCard={registeredCard}
      requesterName={requesterName}
      scopeKey={scopeKey}
    />
  );
}
