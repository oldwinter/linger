import {
  Clock01Icon,
  PencilEdit01Icon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { VoiceRisk } from "../chat/voice-mode/voice-ui-bridge";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cardsMessages } from "./cards.messages";
import { draftOutboundMessages } from "./draft-outbound-card.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";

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
  const digest = card.payload_digest?.trim() || undefined;
  const editedApplied = Boolean(card.answer?.edited_body_applied);
  const showExpiry = backgroundRemainingMinutes !== undefined;
  if (!digest && !showExpiry && !editedApplied) return null;

  const urgentExpiry = showExpiry && backgroundRemainingMinutes <= 2;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 pt-1 pb-1.5"
      data-testid="approval-payload-trust-meta"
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
  disabled,
  hasEdits,
  onBodyChange,
  onReset,
  onSubjectChange,
  subject,
  supportsSubject,
}: {
  body: string;
  disabled: boolean;
  hasEdits: boolean;
  onBodyChange: (value: string) => void;
  onReset: () => void;
  onSubjectChange: (value: string) => void;
  subject: string;
  supportsSubject: boolean;
}) {
  const t = useT();
  const subjectId = useId();
  const bodyId = useId();
  const bodyEmpty = body.trim().length === 0;

  return (
    <section
      aria-label={t(draftOutboundMessages.draftEditorRegion)}
      className="mt-1.5 mb-1 flex flex-col gap-2.5 rounded-lg border border-app-border bg-app-surface p-3"
      data-testid="draft-outbound-editor"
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
                onClick={onReset}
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
  return (
    <div
      aria-label={t(cardsMessages.approvalActions)}
      className="flex flex-wrap items-center gap-2"
      data-testid="draft-outbound-actions"
      role="group"
    >
      <Button
        data-voice-risk={approveRisk}
        disabled={disabled || sendDisabled}
        onClick={onSend}
        size="large"
        tone="primary"
      >
        {t(
          hasEdits
            ? draftOutboundMessages.sendEditedDraft
            : draftOutboundMessages.sendDraft,
        )}
      </Button>
      <Button
        aria-pressed={editing}
        disabled={disabled}
        onClick={onToggleEdit}
        size="large"
        tone="secondary"
      >
        {editing ? (
          t(draftOutboundMessages.previewDraft)
        ) : (
          <>
            <Icon className="shrink-0" icon={PencilEdit01Icon} size={14} />
            {t(draftOutboundMessages.editBody)}
          </>
        )}
      </Button>
      <Button
        data-voice-risk={denyRisk}
        disabled={disabled}
        onClick={onDiscard}
        size="large"
        tone="ghost"
      >
        {t(draftOutboundMessages.discardDraft)}
      </Button>
    </div>
  );
}
