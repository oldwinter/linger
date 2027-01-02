import {
  Clock01Icon,
  PencilEdit01Icon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  type EditRecoveryScopeInput,
  getActiveEditComposerContext,
  getEditRecoveryEpoch,
  recordRecoveredEditDraft,
  subscribeActiveEditComposerContext,
} from "../chat/edit-recovery-lingerx/edit-target-recovery-store";
import { useEditTargetLossGuard } from "../chat/edit-recovery-lingerx/use-edit-target-loss-guard";
import type { VoiceRisk } from "../chat/voice-mode/voice-ui-bridge";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  ApprovalExpandGuardBar,
  ApprovalShortcutKbd,
  useOptionalApprovalUxCard,
} from "./approval-ux-lingerx/approval-ux-card-context";
import { approvalUxMessages } from "./approval-ux-lingerx/approval-ux.messages";
import type { ApprovalShortcutAction } from "./approval-ux-lingerx/approval-ux-store";
import { cardsMessages } from "./cards.messages";
import { draftOutboundMessages } from "./draft-outbound-card.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";

interface OutboundCardLink {
  decisionId: string;
  originalBody: string;
  originalSubject: string;
  lastEditedBody: string;
  lastEditedSubject: string;
  supportsSubject: boolean;
  hasUnsavedEdits: boolean;
  intentionalAction: "toggle_edit" | "send" | "discard" | null;
  exitEdit?: () => void;
  markEditorIntentionalExit?: () => void;
  clearEditorIntentionalExit?: () => void;
  scope: EditRecoveryScopeInput | null;
  epoch: number;
}

const outboundCardLinks = new WeakMap<Element, OutboundCardLink>();

function getOrCreateOutboundCardLink(
  element: Element | null,
): OutboundCardLink | null {
  const cardEl = element?.closest(".card-box") ?? null;
  if (!cardEl) return null;
  let link = outboundCardLinks.get(cardEl);
  if (!link) {
    link = {
      decisionId: "",
      epoch: getEditRecoveryEpoch(),
      hasUnsavedEdits: false,
      intentionalAction: null,
      lastEditedBody: "",
      lastEditedSubject: "",
      originalBody: "",
      originalSubject: "",
      scope: null,
      supportsSubject: false,
    };
    outboundCardLinks.set(cardEl, link);
  }
  return link;
}

function formatOutboundDraftText(
  subject: string,
  body: string,
  supportsSubject: boolean,
  originalSubject: string,
): string {
  const subjectChanged =
    supportsSubject && subject.trim() !== originalSubject.trim();
  if (subjectChanged && subject.trim().length > 0) {
    return `${subject.trim()}\n\n${body}`;
  }
  return body;
}

export const MAX_DRAFT_BODY_CHARS = 20_000;
export const MAX_DRAFT_SUBJECT_CHARS = 500;

const EDITABLE_SUBJECT_TOOLS = new Set([
  "GMAIL_SEND_EMAIL",
  "GMAIL_REPLY_TO_THREAD",
  "OUTLOOK_SEND_EMAIL",
  "GITHUB_CREATE_AN_ISSUE",
]);

/** Whether the outbound connector tool supports editing its subject/title in place. */
export function supportsEditableDraftSubject(
  toolSlug: string | undefined,
): boolean {
  if (!toolSlug) return false;
  return EDITABLE_SUBJECT_TOOLS.has(toolSlug.trim().toUpperCase());
}

/** Strips the `sha256:` prefix and returns the first 8 hex characters. */
export function formatShortPayloadDigest(digest: string): string {
  const cleaned = digest.trim().replace(/^sha256:/i, "");
  return cleaned.slice(0, 8);
}

/**
 * Remaining whole minutes for a pending background-triggered approval card,
 * returning `0` when under one minute remains and `undefined` when not active.
 */
export function computeBackgroundRemainingMinutes(
  card: DecisionMessageCard,
  now: number,
): number | undefined {
  if (
    card.trigger_source !== "background" ||
    card.status !== "pending" ||
    !card.expires_at
  ) {
    return undefined;
  }
  const expiresAtMs = Date.parse(card.expires_at);
  if (!Number.isFinite(expiresAtMs)) return undefined;
  const remaining = expiresAtMs - now;
  if (remaining <= 0) return undefined;
  return remaining <= 60_000 ? 0 : Math.ceil(remaining / 60_000);
}

/**
 * Compact Raycast-style trust metadata strip showing the SHA-256 payload lock,
 * background auto-expiry countdown, and post-edit confirmation badge.
 */
export function ApprovalPayloadTrustMeta({
  backgroundRemainingMinutes,
  card,
}: {
  backgroundRemainingMinutes: number | undefined;
  card: DecisionMessageCard;
}) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const digest = card.payload_digest?.trim() || undefined;
  const editedApplied = Boolean(card.answer?.edited_body_applied);
  const showExpiry = backgroundRemainingMinutes !== undefined;

  useLayoutEffect(() => {
    const link = getOrCreateOutboundCardLink(rootRef.current);
    if (!link) return;
    link.decisionId = card.decision_id;
    if (typeof card.connector_write?.message?.body === "string") {
      link.originalBody = card.connector_write.message.body;
    }
    if (typeof card.connector_write?.message?.subject === "string") {
      link.originalSubject = card.connector_write.message.subject;
    }
  }, [
    card.connector_write?.message?.body,
    card.connector_write?.message?.subject,
    card.decision_id,
  ]);

  if (!digest && !showExpiry && !editedApplied) return null;

  const urgentExpiry = showExpiry && backgroundRemainingMinutes <= 2;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 pt-1 pb-1.5"
      data-testid="approval-payload-trust-meta"
      ref={rootRef}
    >
      {digest ? (
        <span
          className="inline-flex max-w-full items-center gap-1 rounded-md border border-app-border/80 bg-app-surface-soft px-1.5 py-0.5 text-[11px] tabular-nums text-app-muted"
          data-testid="payload-digest-lock"
          title={t(draftOutboundMessages.payloadLockedTooltip, { digest })}
        >
          <Icon className="shrink-0" icon={SquareLock02Icon} size={11} />
          <span className="truncate">
            {t(draftOutboundMessages.payloadLockedShort, {
              digest: formatShortPayloadDigest(digest),
            })}
          </span>
        </span>
      ) : null}
      {showExpiry ? (
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] tabular-nums",
            urgentExpiry
              ? "border-app-warning/30 bg-app-warning/10 text-app-warning"
              : "border-app-border/80 bg-app-surface-soft text-app-muted",
          )}
          data-testid="background-approval-expiry"
        >
          <Icon className="shrink-0" icon={Clock01Icon} size={11} />
          <span>
            {backgroundRemainingMinutes <= 0
              ? t(draftOutboundMessages.backgroundExpiresSoon)
              : t(draftOutboundMessages.backgroundExpiresInMinutes, {
                  minutes: backgroundRemainingMinutes,
                })}
          </span>
        </span>
      ) : null}
      {editedApplied ? (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-app-border/80 bg-app-surface-soft px-1.5 py-0.5 text-[11px] text-app-muted"
          data-testid="draft-edited-badge"
        >
          <Icon className="shrink-0" icon={PencilEdit01Icon} size={11} />
          <span>{t(draftOutboundMessages.editedBeforeSending)}</span>
        </span>
      ) : null}
    </div>
  );
}

/**
 * In-place Draft-First editor for outbound messages (email, Slack, GitHub).
 * Edits stay local until the Sponsor clicks Send, which submits the edited text
 * so TeamHub re-hashes and locks the payload before dispatching.
 */
export function DraftOutboundEditor({
  body,
  canCompose,
  disabled,
  hasEdits,
  onBodyChange,
  onExitEdit,
  onReset,
  onSubjectChange,
  originalBody,
  originalSubject,
  recoveryScope,
  subject,
  supportsSubject,
  targetAvailable = true,
  targetId,
}: {
  body: string;
  canCompose?: boolean;
  disabled: boolean;
  hasEdits: boolean;
  onBodyChange: (value: string) => void;
  onExitEdit?: () => void;
  onReset: () => void;
  onSubjectChange: (value: string) => void;
  originalBody?: string;
  originalSubject?: string;
  recoveryScope?: EditRecoveryScopeInput;
  subject: string;
  supportsSubject: boolean;
  targetAvailable?: boolean;
  targetId?: string;
}) {
  const t = useT();
  const approvalUx = useOptionalApprovalUxCard();
  const subjectId = useId();
  const bodyId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const fallbackTargetId = useId();

  useEffect(() => {
    if (!approvalUx) return;
    approvalUx.reportDraftEditing(true);
    return () => {
      approvalUx.reportDraftEditing(false);
    };
  }, [approvalUx]);
  const [capturedBaseline, setCapturedBaseline] = useState<{
    body: string;
    subject: string;
  }>(() => ({
    body: originalBody !== undefined ? originalBody : body,
    subject: originalSubject !== undefined ? originalSubject : subject,
  }));

  const baselineBody =
    originalBody !== undefined
      ? originalBody
      : !hasEdits
        ? body
        : capturedBaseline.body;
  const baselineSubject =
    originalSubject !== undefined
      ? originalSubject
      : !hasEdits
        ? subject
        : capturedBaseline.subject;

  const activeComposer = useSyncExternalStore(
    subscribeActiveEditComposerContext,
    getActiveEditComposerContext,
    getActiveEditComposerContext,
  );
  const effectiveScope = recoveryScope ?? activeComposer?.scope ?? null;
  const effectiveCanCompose = canCompose ?? activeComposer?.canCompose ?? true;

  const baselineText = formatOutboundDraftText(
    baselineSubject,
    baselineBody,
    supportsSubject,
    baselineSubject,
  );
  const editedText = formatOutboundDraftText(
    subject,
    body,
    supportsSubject,
    baselineSubject,
  );
  const originalText =
    originalBody === undefined && hasEdits && baselineText === editedText
      ? ""
      : baselineText;

  const handleForceExitEdit = useCallback(() => {
    onExitEdit?.();
    const link = getOrCreateOutboundCardLink(sectionRef.current);
    link?.exitEdit?.();
  }, [onExitEdit]);

  const { clearIntentionalExit, markIntentionalExit } = useEditTargetLossGuard({
    canCompose: effectiveCanCompose,
    editedText,
    isEditing: true,
    onForceExitEdit: handleForceExitEdit,
    originalText,
    scope: effectiveScope,
    targetAvailable,
    targetId: targetId ?? fallbackTargetId,
    targetKind: "outbound_draft",
  });

  useLayoutEffect(() => {
    const link = getOrCreateOutboundCardLink(sectionRef.current);
    if (!link) return;
    if (!link.originalBody) {
      link.originalBody = baselineBody;
    }
    if (!link.originalSubject) {
      link.originalSubject = baselineSubject;
    }
    link.lastEditedBody = body;
    link.lastEditedSubject = subject;
    link.supportsSubject = supportsSubject;
    link.hasUnsavedEdits = hasEdits;
    link.scope = effectiveScope;
    link.epoch = getEditRecoveryEpoch();
    link.markEditorIntentionalExit = markIntentionalExit;
    link.clearEditorIntentionalExit = clearIntentionalExit;
    return () => {
      if (link.markEditorIntentionalExit === markIntentionalExit) {
        link.markEditorIntentionalExit = undefined;
      }
      if (link.clearEditorIntentionalExit === clearIntentionalExit) {
        link.clearEditorIntentionalExit = undefined;
      }
    };
  }, [
    baselineBody,
    baselineSubject,
    body,
    clearIntentionalExit,
    effectiveScope,
    hasEdits,
    markIntentionalExit,
    subject,
    supportsSubject,
  ]);

  const bodyEmpty = body.trim().length === 0;

  return (
    <section
      aria-label={t(draftOutboundMessages.draftEditorRegion)}
      className="mt-1.5 mb-1 flex flex-col gap-2.5 rounded-lg border border-app-border bg-app-surface p-3"
      data-testid="draft-outbound-editor"
      ref={sectionRef}
    >
      {supportsSubject ? (
        <div className="flex flex-col gap-1">
          <label
            className="text-xs font-medium text-app-muted"
            htmlFor={subjectId}
          >
            {t(draftOutboundMessages.draftSubjectLabel)}
          </label>
          <input
            className="h-8 w-full min-w-0 rounded-md border border-app-border bg-app-surface-soft px-2.5 text-sm text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-app-focus focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            disabled={disabled}
            id={subjectId}
            maxLength={MAX_DRAFT_SUBJECT_CHARS}
            onChange={(event) => onSubjectChange(event.target.value)}
            placeholder={t(draftOutboundMessages.draftSubjectPlaceholder)}
            type="text"
            value={subject}
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <label
            className="text-xs font-medium text-app-muted"
            htmlFor={bodyId}
          >
            {t(draftOutboundMessages.draftBodyLabel)}
          </label>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] tabular-nums text-app-muted">
              {t(draftOutboundMessages.draftCharCount, {
                count: body.length,
                max: MAX_DRAFT_BODY_CHARS,
              })}
            </span>
            {hasEdits ? (
              <button
                className="text-[11px] font-medium text-app-muted underline-offset-2 transition-colors hover:text-app-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus disabled:opacity-45"
                data-voice-risk="confirm"
                disabled={disabled}
                onClick={() => {
                  const link = getOrCreateOutboundCardLink(sectionRef.current);
                  if (link) {
                    link.hasUnsavedEdits = false;
                    link.lastEditedBody = link.originalBody;
                    link.lastEditedSubject = link.originalSubject;
                    setCapturedBaseline({
                      body: link.originalBody,
                      subject: link.originalSubject,
                    });
                  }
                  onReset();
                }}
                type="button"
              >
                {t(draftOutboundMessages.resetDraft)}
              </button>
            ) : null}
          </div>
        </div>
        <textarea
          className="min-h-28 w-full min-w-0 resize-y rounded-md border border-app-border bg-app-surface-soft px-2.5 py-2 text-sm leading-6 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-app-focus focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
          disabled={disabled}
          id={bodyId}
          maxLength={MAX_DRAFT_BODY_CHARS}
          onChange={(event) => onBodyChange(event.target.value)}
          placeholder={t(draftOutboundMessages.draftBodyPlaceholder)}
          rows={5}
          value={body}
        />
      </div>
      {bodyEmpty ? (
        <p className="text-[11px] text-app-danger" role="alert">
          {t(draftOutboundMessages.draftBodyEmptyHint)}
        </p>
      ) : (
        <p className="flex items-center gap-1.5 text-[11px] text-app-muted">
          <Icon className="shrink-0" icon={SquareLock02Icon} size={12} />
          <span>{t(draftOutboundMessages.draftRehashHint)}</span>
        </p>
      )}
    </section>
  );
}

/**
 * Draft-First action controls: Send (or Send edited draft), Edit body / Preview
 * draft toggle, and Discard.
 */
export function DraftOutboundActions({
  approveRisk,
  denyRisk,
  disabled,
  editing,
  hasEdits,
  onDiscard,
  onSend,
  onToggleEdit,
  sendDisabled,
}: {
  approveRisk?: VoiceRisk;
  denyRisk?: VoiceRisk;
  disabled: boolean;
  editing: boolean;
  hasEdits: boolean;
  onDiscard: () => void;
  onSend: () => void;
  onToggleEdit: () => void;
  sendDisabled: boolean;
}) {
  const t = useT();
  const approvalUx = useOptionalApprovalUxCard();
  const actionsRef = useRef<HTMLDivElement>(null);
  const linkRef = useRef<OutboundCardLink | null>(null);
  const mountedRef = useRef(false);
  const prevDisabledRef = useRef(disabled);
  const latestPropsRef = useRef({ editing, hasEdits });
  const approveBlocked = Boolean(approvalUx?.approveBlocked);
  const effectiveSendDisabled = disabled || sendDisabled || approveBlocked;
  const approveGuardTitle = approvalUx?.cooldownActive
    ? t(approvalUxMessages.cooldownGuardedHint)
    : approvalUx?.requiresExpandBeforeApprove
      ? t(approvalUxMessages.expandToReviewHint)
      : undefined;

  const activeComposer = useSyncExternalStore(
    subscribeActiveEditComposerContext,
    getActiveEditComposerContext,
    getActiveEditComposerContext,
  );
  const activeComposerRef = useRef(activeComposer);

  useLayoutEffect(() => {
    latestPropsRef.current = { editing, hasEdits };
    activeComposerRef.current = activeComposer;
    const link = getOrCreateOutboundCardLink(actionsRef.current);
    linkRef.current = link;
    if (!link) return;
    link.exitEdit = () => {
      if (latestPropsRef.current.editing) {
        link.intentionalAction = "toggle_edit";
        onToggleEdit();
      }
    };
    if (prevDisabledRef.current && !disabled) {
      link.intentionalAction = null;
      link.clearEditorIntentionalExit?.();
    }
    prevDisabledRef.current = disabled;
  }, [activeComposer, disabled, editing, hasEdits, onToggleEdit]);

  // Recover edited preview drafts if the card expires or resolves while the
  // user toggled to Preview mode without clicking Send or Discard.
  useEffect(() => {
    mountedRef.current = true;
    const actionsEl = actionsRef.current;
    return () => {
      mountedRef.current = false;
      const link = linkRef.current ?? getOrCreateOutboundCardLink(actionsEl);
      if (!link) return;
      const snapshot = {
        decisionId: link.decisionId,
        editing: latestPropsRef.current.editing,
        epoch: link.epoch,
        hasEdits: latestPropsRef.current.hasEdits,
        hasUnsavedEdits: link.hasUnsavedEdits,
        intentionalAction: link.intentionalAction,
        lastEditedBody: link.lastEditedBody,
        lastEditedSubject: link.lastEditedSubject,
        originalBody: link.originalBody,
        originalSubject: link.originalSubject,
        scope: link.scope ?? activeComposerRef.current?.scope ?? null,
        supportsSubject: link.supportsSubject,
      };
      if (
        snapshot.editing ||
        !snapshot.hasEdits ||
        !snapshot.hasUnsavedEdits ||
        !snapshot.scope ||
        snapshot.intentionalAction === "send" ||
        snapshot.intentionalAction === "discard"
      ) {
        return;
      }
      queueMicrotask(() => {
        if (mountedRef.current) return;
        const originalText = formatOutboundDraftText(
          snapshot.originalSubject,
          snapshot.originalBody,
          snapshot.supportsSubject,
          snapshot.originalSubject,
        );
        const editedText = formatOutboundDraftText(
          snapshot.lastEditedSubject,
          snapshot.lastEditedBody,
          snapshot.supportsSubject,
          snapshot.originalSubject,
        );
        recordRecoveredEditDraft(
          {
            editedText,
            originalText,
            reason: "target_removed",
            scope: snapshot.scope!,
            targetId: snapshot.decisionId || "outbound-draft",
            targetKind: "outbound_draft",
          },
          snapshot.epoch,
        );
      });
    };
  }, []);

  const handleSendClick = () => {
    if (effectiveSendDisabled) return;
    const link = getOrCreateOutboundCardLink(actionsRef.current);
    if (link) {
      link.intentionalAction = "send";
      link.markEditorIntentionalExit?.();
    }
    onSend();
  };

  const handleToggleEditClick = () => {
    const link = getOrCreateOutboundCardLink(actionsRef.current);
    if (link) {
      if (editing) {
        link.intentionalAction = "toggle_edit";
        link.markEditorIntentionalExit?.();
      } else {
        link.intentionalAction = null;
      }
    }
    onToggleEdit();
  };

  const handleDiscardClick = () => {
    const link = getOrCreateOutboundCardLink(actionsRef.current);
    if (link) {
      link.intentionalAction = "discard";
      link.markEditorIntentionalExit?.();
    }
    onDiscard();
  };

  const sendLabel = t(
    hasEdits
      ? draftOutboundMessages.sendEditedDraft
      : draftOutboundMessages.sendDraft,
  );
  const toggleEditLabel = t(
    editing
      ? draftOutboundMessages.previewDraft
      : draftOutboundMessages.editBody,
  );
  const discardLabel = t(draftOutboundMessages.discardDraft);
  const latestDraftHandlersRef = useRef({
    handleDiscardClick,
    handleSendClick,
    handleToggleEditClick,
  });
  useLayoutEffect(() => {
    latestDraftHandlersRef.current = {
      handleDiscardClick,
      handleSendClick,
      handleToggleEditClick,
    };
  });

  useEffect(() => {
    if (!approvalUx) return;
    if (editing) {
      approvalUx.registerActions([]);
      return;
    }
    const actions: ApprovalShortcutAction[] = [
      {
        disabled: effectiveSendDisabled,
        id: "send",
        invoke: () => latestDraftHandlersRef.current.handleSendClick(),
        kind: "approve",
        caption: sendLabel,
      },
      {
        disabled,
        id: "edit",
        invoke: () => latestDraftHandlersRef.current.handleToggleEditClick(),
        kind: "secondary",
      },
      {
        disabled,
        id: "discard",
        invoke: () => latestDraftHandlersRef.current.handleDiscardClick(),
        kind: "deny",
        caption: discardLabel,
      },
    ];
    approvalUx.registerActions(actions);
    return () => {
      approvalUx.registerActions([]);
    };
  }, [
    approvalUx,
    disabled,
    discardLabel,
    editing,
    effectiveSendDisabled,
    sendLabel,
  ]);

  return (
    <div className="w-full">
      {!editing ? <ApprovalExpandGuardBar /> : null}
      <div
        aria-label={t(cardsMessages.approvalActions)}
        className="flex flex-wrap items-center gap-2"
        data-testid="draft-outbound-actions"
        ref={actionsRef}
        role="group"
      >
        <Button
          data-approval-cooldown={
            approvalUx?.cooldownActive ? "active" : undefined
          }
          data-approval-expand-guard={
            approvalUx?.requiresExpandBeforeApprove ? "active" : undefined
          }
          data-voice-risk={approveRisk}
          disabled={effectiveSendDisabled}
          onClick={handleSendClick}
          size="large"
          title={approveGuardTitle}
          tone="primary"
        >
          {sendLabel}
          <ApprovalShortcutKbd
            keys={["1", t(approvalUxMessages.keyboardShortcutEnter)]}
            tone="primary"
          />
        </Button>
        <Button
          aria-pressed={editing}
          disabled={disabled}
          onClick={handleToggleEditClick}
          size="large"
          tone="secondary"
        >
          {editing ? (
            toggleEditLabel
          ) : (
            <>
              <Icon className="shrink-0" icon={PencilEdit01Icon} size={14} />
              {toggleEditLabel}
              <ApprovalShortcutKbd keys={["2"]} tone="secondary" />
            </>
          )}
        </Button>
        <Button
          data-voice-risk={denyRisk}
          disabled={disabled}
          onClick={handleDiscardClick}
          size="large"
          tone="ghost"
        >
          {discardLabel}
          <ApprovalShortcutKbd keys={["3"]} tone="secondary" />
        </Button>
      </div>
    </div>
  );
}
