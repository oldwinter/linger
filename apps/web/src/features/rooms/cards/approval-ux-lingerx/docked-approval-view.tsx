import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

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
import type { DecisionMessageCard } from "../room-message-card-contract";
import { approvalUxMessages as m } from "./approval-ux.messages";
import {
  APPROVAL_COOLDOWN_MS,
  getRoomComposerApprovalState,
  setDockedApprovalDecision,
  triggerRoomApprovalCooldown,
  type RegisteredApprovalCard,
} from "./approval-ux-store";
import type { DockedApprovalAvailability } from "./approval-keyboard-host";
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

function prefersFinePointer(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return true;
  }
  return !window.matchMedia("(hover: none), (pointer: coarse)")?.matches;
}

const primaryButtonClass =
  "inline-flex h-8 cursor-pointer items-center justify-center rounded-lg bg-app-action px-3 text-xs font-medium text-app-action-foreground transition hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus disabled:cursor-not-allowed disabled:opacity-45";
const secondaryButtonClass =
  "inline-flex h-8 cursor-pointer items-center justify-center rounded-lg border border-app-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus disabled:cursor-not-allowed disabled:opacity-45";
const quietButtonClass =
  "inline-flex cursor-pointer items-center rounded-md text-xs text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus";
const kbdClass =
  "inline-flex h-4 min-w-4 items-center justify-center rounded border border-app-border bg-app-surface-soft px-1 font-mono text-[10px] leading-none font-medium text-app-ink";

export interface DockedApprovalCardProps {
  readonly card: DecisionMessageCard;
  readonly eaveControls?: ReactNode;
  readonly keyboardEligible?: boolean;
  readonly onDismiss: () => void;
  readonly onViewInThread?: () => void;
  readonly registeredCard: RegisteredApprovalCard | null;
  readonly requesterName?: string;
  readonly scopeKey: string;
}

/**
 * Porcelain approval card docked above the composer while the inline card is
 * scrolled out of view. Approve and Deny always delegate to the registered
 * inline card, so payload-digest locking, the 500ms anti-misclick cooldown,
 * expand-before-approve, and Tier C second-confirm can never be bypassed.
 */
export function DockedApprovalCard({
  card,
  eaveControls,
  keyboardEligible = false,
  onDismiss,
  onViewInThread,
  registeredCard,
  requesterName,
  scopeKey,
}: DockedApprovalCardProps) {
  const t = useT();
  const detailsId = useId();
  const dockRef = useRef<HTMLDivElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [dockCooldownActive, setDockCooldownActive] = useState(true);
  const [finePointer] = useState(prefersFinePointer);

  const summary = useMemo(
    () => extractDockedApprovalSummary(card, t),
    [card, t],
  );
  const hasPayloadDetails = Boolean(
    summary.rationale || summary.detailText || summary.diffText,
  );

  // Sync active docked state so the inline card avoids duplicate <kbd> badges.
  useEffect(() => {
    setDockedApprovalDecision(scopeKey, card.decision_id);
    return () => {
      setDockedApprovalDecision(scopeKey, null);
    };
  }, [card.decision_id, scopeKey]);

  // Every mount (first appearance, reappearing after scrolling away, or a new
  // card version) starts a fresh 500ms window for the dock buttons and for
  // room keyboard shortcuts.
  useEffect(() => {
    triggerRoomApprovalCooldown(scopeKey);
    const timer = window.setTimeout(
      () => setDockCooldownActive(false),
      APPROVAL_COOLDOWN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [scopeKey]);

  const matchedRegistered =
    registeredCard &&
    registeredCard.decisionId === card.decision_id &&
    registeredCard.version === card.version
      ? registeredCard
      : null;
  const registeredApprove = matchedRegistered?.actions.find(
    (action) => action.kind === "approve",
  );
  const registeredDeny = matchedRegistered?.actions.find(
    (action) => action.kind === "deny",
  );

  const awaitingInlineRegistration = matchedRegistered === null;
  const cooldownActive =
    dockCooldownActive || Boolean(matchedRegistered?.cooldownActive);
  // The dock summary is not the full payload, so review happens inline.
  const reviewInThread = Boolean(
    matchedRegistered?.requiresExpandBeforeApprove && onViewInThread,
  );
  const inlineBusyInFlow = Boolean(
    matchedRegistered &&
    (matchedRegistered.secondConfirmOpen ||
      matchedRegistered.denyReasonComposing ||
      matchedRegistered.draftEditing),
  );
  const requiresSecondConfirm = Boolean(registeredApprove?.opensSecondConfirm);

  const approveDisabled = reviewInThread
    ? false
    : awaitingInlineRegistration ||
      !registeredApprove ||
      registeredApprove.disabled ||
      cooldownActive ||
      Boolean(matchedRegistered?.requiresExpandBeforeApprove) ||
      inlineBusyInFlow;
  const denyDisabled =
    awaitingInlineRegistration ||
    !registeredDeny ||
    registeredDeny.disabled ||
    inlineBusyInFlow;

  const showShortcuts = keyboardEligible && finePointer;
  const enterShortcutReady =
    showShortcuts &&
    !reviewInThread &&
    !approveDisabled &&
    !requiresSecondConfirm;

  const toggleDetails = useCallback(() => {
    setDetailsOpen((open) => !open);
  }, []);

  const handleApprove = useCallback(() => {
    if (reviewInThread) {
      onViewInThread?.();
      return;
    }
    if (approveDisabled || !registeredApprove) return;
    registeredApprove.invoke();
    // Tier C CLI confirmations arm an inline SecondConfirmBox with safe Cancel
    // focus rather than immediately submitting; bring the inline card into view.
    if (requiresSecondConfirm) {
      onViewInThread?.();
    }
  }, [
    approveDisabled,
    onViewInThread,
    registeredApprove,
    requiresSecondConfirm,
    reviewInThread,
  ]);

  const handleDeny = useCallback(() => {
    if (denyDisabled || !registeredDeny) return;
    registeredDeny.invoke();
  }, [denyDisabled, registeredDeny]);

  // Scope Esc (Skip/dismiss dock) strictly to focus inside the dock OR this
  // room's clean empty composer; scope Space (toggle Details) strictly to focus
  // inside the dock so page scrolling and sibling panes/inputs are never hijacked.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposition(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (hasVisibleBlockingOverlay()) return;

      const activeEl = document.activeElement;
      const focusInDock = Boolean(
        dockRef.current && activeEl && dockRef.current.contains(activeEl),
      );
      const composer = getRoomComposerApprovalState(scopeKey);
      const focusInCleanComposer = Boolean(
        composer.textareaElement &&
        activeEl === composer.textareaElement &&
        composer.isEmpty &&
        !composer.pickerOpen &&
        !composer.voiceModeActive &&
        !composer.hasAttachments &&
        !composer.hasQuoteOrReference,
      );

      if (event.key === "Escape") {
        if (!focusInDock && !focusInCleanComposer) return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
        return;
      }

      if (event.key === " " || event.code === "Space") {
        if (!focusInDock) return;
        if (isEditableTarget(activeEl) || isInteractiveControl(activeEl)) {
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
      className="room-readable mb-2"
      data-docked-approval-slot="true"
      ref={dockRef}
    >
      <section
        aria-label={t(m.dockedApprovalLabel)}
        className="rounded-xl border border-app-border bg-app-surface px-3.5 py-3 shadow-md focus:outline-none"
        data-approval-scope-key={scopeKey}
        data-decision-id={card.decision_id}
        data-docked-approval-card="true"
        data-docked-registered={matchedRegistered ? "true" : "false"}
        tabIndex={-1}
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
                {eaveControls}
                {onViewInThread ? (
                  <button
                    className={cn(quietButtonClass, "h-6 gap-1 px-1.5")}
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
                  className={cn(quietButtonClass, "size-6 justify-center")}
                  data-docked-approval-dismiss="true"
                  data-voice-close=""
                  onClick={onDismiss}
                  title={t(m.dockedSkipAction)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={13} />
                </button>
              </div>
            </div>

            {!detailsOpen && summary.commandPreview ? (
              <p className="mt-1.5 truncate rounded-lg bg-app-surface-soft px-2.5 py-1 font-mono text-xs leading-5 text-app-ink">
                {summary.commandPreview}
              </p>
            ) : null}
          </div>
        </div>

        {detailsOpen ? (
          <div
            className="mt-2.5 space-y-2.5 rounded-[10px] border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs leading-5"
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
                <pre className="workspace-scrollbar mt-1 max-h-36 overflow-auto rounded-lg bg-app-surface p-2 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-app-ink select-text">
                  <code>{summary.detailText}</code>
                </pre>
              </div>
            ) : null}
            {summary.diffText ? (
              <div>
                <p className="text-[11px] font-medium text-app-muted">
                  {t(m.dockedChangesLabel)}
                </p>
                <div className="workspace-scrollbar mt-1 max-h-48 overflow-auto rounded-lg bg-app-surface">
                  <DiffLinesBody diff={summary.diffText} />
                </div>
              </div>
            ) : null}
            {!hasPayloadDetails ? (
              <p className="text-app-muted">{t(m.dockedDetailsEmpty)}</p>
            ) : null}
          </div>
        ) : null}

        {awaitingInlineRegistration ? (
          <p
            className="mt-2 text-xs text-app-muted"
            data-docked-approval-syncing="true"
            role="status"
          >
            {t(m.dockedSyncingHint)}
          </p>
        ) : reviewInThread ? (
          <p
            className="mt-2 text-xs text-app-muted"
            data-docked-approval-expand-hint="true"
            role="status"
          >
            {t(m.expandToReviewHint)}
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <button
            aria-controls={detailsOpen ? detailsId : undefined}
            aria-expanded={detailsOpen}
            className={cn(quietButtonClass, "h-8 gap-1 px-2 font-medium")}
            data-docked-approval-details-toggle="true"
            data-voice-close=""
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
              className={secondaryButtonClass}
              data-docked-approval-deny="true"
              data-voice-risk="confirm"
              disabled={denyDisabled}
              onClick={handleDeny}
              type="button"
            >
              {registeredDeny?.caption ?? t(m.dockedDenyAction)}
            </button>
            <button
              className={primaryButtonClass}
              data-docked-approval-approve="true"
              data-voice-risk={
                reviewInThread || requiresSecondConfirm ? "never" : "confirm"
              }
              disabled={approveDisabled}
              onClick={handleApprove}
              title={
                awaitingInlineRegistration
                  ? t(m.dockedSyncingHint)
                  : cooldownActive && !reviewInThread
                    ? t(m.cooldownGuardedHint)
                    : undefined
              }
              type="button"
            >
              {reviewInThread || requiresSecondConfirm
                ? t(m.dockedReviewInThreadAction)
                : (registeredApprove?.caption ?? t(m.dockedApproveAction))}
            </button>
          </div>
        </div>
      </section>

      {showShortcuts ? (
        <div
          aria-hidden="true"
          className="mt-1.5 flex flex-wrap items-center justify-center gap-2 text-[11px] leading-4 text-app-muted"
          data-docked-approval-shortcuts="true"
        >
          {enterShortcutReady ? (
            <>
              <span
                className="inline-flex items-center gap-1"
                data-docked-shortcut-enter="true"
              >
                <kbd className={kbdClass}>{t(m.dockedShortcutKeyEnter)}</kbd>
                <span>{t(m.dockedShortcutApprove)}</span>
              </span>
              <span>·</span>
            </>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <kbd className={kbdClass}>{t(m.dockedShortcutKeyEsc)}</kbd>
            <span>{t(m.dockedShortcutSkip)}</span>
          </span>
          <span>·</span>
          <span className="inline-flex items-center gap-1">
            <kbd className={kbdClass}>{t(m.dockedShortcutKeySpace)}</kbd>
            <span>{t(m.dockedShortcutDetails)}</span>
          </span>
        </div>
      ) : null}
    </div>
  );
}

export interface DockedApprovalSlotProps {
  readonly actions: RoomChatTimelineActions;
  readonly data: RoomChatData;
  readonly eaveControls?: ReactNode;
  readonly onAvailabilityChange?: (next: DockedApprovalAvailability) => void;
  readonly state: RoomChatConversationState;
  readonly visible?: boolean;
}

export function DockedApprovalSlotView({
  actions,
  data,
  eaveControls,
  onAvailabilityChange,
  state,
  visible = true,
}: DockedApprovalSlotProps) {
  const atBottom = Boolean(state.timeline && !state.timeline.awayFromLatest);
  const {
    active,
    candidate,
    dismiss,
    keyboardEligible,
    registeredCard,
    scopeKey,
  } = useDockedApprovalCard({
    atBottom,
    currentActorId: state.currentActorId,
    messages: state.orderedMessages,
    roomId: data.roomId,
    tenantId: data.tenantId,
    workspaceAgentIds: actions.workspaceAgentIds,
  });

  const decisionKey = active && candidate ? candidate.decisionKey : null;

  useLayoutEffect(() => {
    onAvailabilityChange?.({ active: Boolean(decisionKey), decisionKey });
  }, [decisionKey, onAvailabilityChange]);

  useLayoutEffect(
    () => () => {
      onAvailabilityChange?.({ active: false, decisionKey: null });
    },
    [onAvailabilityChange],
  );

  const handleViewInThread = useCallback(() => {
    if (!candidate) return;
    dismiss();
    const viewport = state.timeline?.timelineElement;
    if (!viewport) return;
    const row = findTimelineMessageElement(viewport, candidate.message.id);
    row?.scrollIntoView({
      behavior: navigationScrollBehavior(),
      block: "center",
    });
  }, [candidate, dismiss, state.timeline]);

  if (!visible || !active || !candidate) return null;

  const requester = candidate.card.requester ?? candidate.message.author;
  const requesterName =
    actions.actorDisplayNames[requester.id] ?? requester.display_name;

  return (
    <DockedApprovalCard
      card={candidate.card}
      eaveControls={eaveControls}
      key={`${scopeKey}:${candidate.decisionKey}`}
      keyboardEligible={keyboardEligible}
      onDismiss={dismiss}
      onViewInThread={handleViewInThread}
      registeredCard={registeredCard}
      requesterName={requesterName}
      scopeKey={scopeKey}
    />
  );
}

export default DockedApprovalSlotView;
