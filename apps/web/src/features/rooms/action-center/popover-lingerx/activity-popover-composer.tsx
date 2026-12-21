import {
  ArrowUp02Icon,
  Cancel01Icon,
  File01Icon,
  PlusSignIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import {
  type ClipboardEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import {
  type TeamHubCompositionAttachmentInput,
  useOptionalTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { roomMessageSender } from "../../chat/room-message-sender";
import {
  filesFromClipboard,
  useComposerAttachments,
} from "../../chat/use-composer-attachments";
import {
  activityPopoverAttachmentKey,
  useActivityPopoverDraft,
} from "./activity-popover-drafts";
import { activityPopoverMessages as pm } from "./activity-popover.messages";

export interface ActivityPopoverComposerSubmitPayload {
  readonly attachments: TeamHubCompositionAttachmentInput[];
  readonly body: string;
  readonly deliveryMode: TeamHubMessageDeliveryMode;
  readonly idempotencyKey?: string;
  readonly noteOnly: boolean;
}

export interface ActivityPopoverComposerProps {
  readonly attachmentRoomId?: string;
  readonly canSendToRoom?: boolean;
  readonly disabled?: boolean;
  readonly helperHint?: string;
  readonly itemKey: string;
  readonly noteOnlyHelperHint?: string;
  readonly onSubmit: (
    payload: ActivityPopoverComposerSubmitPayload,
  ) => Promise<void>;
  readonly placeholder: string;
  readonly placeholderNoteOnly?: string;
  readonly showDeliveryModeToggle?: boolean;
  readonly showNoteOnlyToggle?: boolean;
  readonly submitLabel?: string;
}

/**
 * Orca-style persistent bottom composer for the Activity Popover.
 * Keeps unsent text & staged attachments in memory per itemKey, supports file
 * upload via TeamHub's roomMessageSender, optional Work Item "Note only" toggle,
 * and optional "Queue / Steer" delivery mode toggle for active Room runs.
 */
export function ActivityPopoverComposer({
  attachmentRoomId,
  canSendToRoom = true,
  disabled = false,
  helperHint,
  itemKey,
  noteOnlyHelperHint,
  onSubmit,
  placeholder,
  placeholderNoteOnly,
  showDeliveryModeToggle = false,
  showNoteOnlyToggle = false,
  submitLabel,
}: ActivityPopoverComposerProps) {
  const { t } = useTranslation();
  const runtime = useOptionalTeamHubRuntime();
  const { clear, draft, update } = useActivityPopoverDraft(itemKey);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const effectiveNoteOnly = showNoteOnlyToggle
    ? !canSendToRoom || draft.noteOnly
    : false;
  const attachmentEnabled = Boolean(
    !effectiveNoteOnly &&
    canSendToRoom &&
    attachmentRoomId &&
    runtime?.client &&
    typeof runtime.client.uploadMessageAttachment === "function",
  );

  const sender = useMemo(
    () => (runtime?.client ? roomMessageSender(runtime.client) : null),
    [runtime?.client],
  );

  const attachments = useComposerAttachments({
    attachmentDraftKey: activityPopoverAttachmentKey(itemKey),
    attachmentEnabled,
    disabled,
    onCancelAttachment:
      sender && attachmentRoomId
        ? ({ attachmentClientId, idempotencyKey }) =>
            sender.cancelAttachment({
              attachmentClientId,
              idempotencyKey,
              roomId: attachmentRoomId,
            })
        : undefined,
    onStageAttachment:
      sender && attachmentRoomId
        ? ({ attachment, idempotencyKey, onProgress, signal }) =>
            sender.stageAttachment({
              attachment,
              idempotencyKey,
              onProgress,
              roomId: attachmentRoomId,
              signal,
            })
        : undefined,
    submitting,
    voiceModeEntered: false,
  });

  useEffect(() => {
    setSubmitError(null);
  }, [itemKey]);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [draft.text, itemKey, resizeTextarea]);

  const hasUploadingAttachment = attachments.selectedFiles.some(
    (file) => file.status === "uploading",
  );
  const hasFailedAttachment = attachments.selectedFiles.some(
    (file) => file.status === "failed",
  );
  const readyAttachments = effectiveNoteOnly
    ? []
    : attachments.selectedFiles
        .filter((file) => file.status === "ready")
        .map((file) => ({ clientId: file.clientId, file: file.file }));

  const canSubmit =
    !disabled &&
    !submitting &&
    !hasUploadingAttachment &&
    !hasFailedAttachment &&
    (draft.text.trim().length > 0 || readyAttachments.length > 0);

  const isMac =
    typeof navigator !== "undefined" &&
    /mac/i.test(navigator.platform || navigator.userAgent);
  const sendShortcut = isMac ? "⌘↵" : "Ctrl+Enter";

  async function handleFormSubmit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onSubmit({
        attachments: readyAttachments,
        body: draft.text.trim(),
        deliveryMode: draft.deliveryMode,
        idempotencyKey: attachments.attachmentIntentKeyRef.current,
        noteOnly: effectiveNoteOnly,
      });
      clear();
      attachments.setAttachmentError(null);
    } catch (error) {
      setSubmitError(
        error instanceof Error && error.message
          ? error.message
          : t(pm.sendFailed),
      );
    } finally {
      setSubmitting(false);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!attachmentEnabled || !event.clipboardData) return;
    const pasted = filesFromClipboard(event.clipboardData);
    if (pasted.length > 0) {
      event.preventDefault();
      attachments.addFiles(pasted);
    }
  }

  const activeHint = effectiveNoteOnly ? noteOnlyHelperHint : helperHint;
  const activePlaceholder =
    effectiveNoteOnly && placeholderNoteOnly
      ? placeholderNoteOnly
      : placeholder;

  return (
    <form
      className="shrink-0 border-t border-border/75 bg-card/90 px-4 py-3"
      data-testid="activity-popover-composer"
      onSubmit={(event) => void handleFormSubmit(event)}
    >
      {showNoteOnlyToggle || showDeliveryModeToggle || activeHint ? (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span className="min-w-0 truncate">{activeHint}</span>

          <div className="flex shrink-0 items-center gap-1.5">
            {showDeliveryModeToggle ? (
              <div
                aria-label={t(pm.deliveryModeTooltip)}
                className="inline-flex items-center rounded-md border border-border/80 bg-app-surface-soft p-0.5"
                role="group"
                title={t(pm.deliveryModeTooltip)}
              >
                <button
                  aria-pressed={draft.deliveryMode === "queue"}
                  className={cn(
                    "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    draft.deliveryMode === "queue"
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid="activity-popover-mode-queue"
                  onClick={() => update({ deliveryMode: "queue" })}
                  type="button"
                >
                  {t(pm.deliveryModeQueue)}
                </button>
                <button
                  aria-pressed={draft.deliveryMode === "steer"}
                  className={cn(
                    "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    draft.deliveryMode === "steer"
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid="activity-popover-mode-steer"
                  onClick={() => update({ deliveryMode: "steer" })}
                  type="button"
                >
                  {t(pm.deliveryModeSteer)}
                </button>
              </div>
            ) : null}

            {showNoteOnlyToggle ? (
              <button
                aria-checked={effectiveNoteOnly}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60",
                  effectiveNoteOnly
                    ? "border-foreground/25 bg-accent text-foreground"
                    : "border-border/80 bg-app-surface-soft/75 text-muted-foreground hover:text-foreground",
                )}
                data-testid="activity-popover-note-only-toggle"
                disabled={!canSendToRoom || submitting}
                onClick={() => update({ noteOnly: !draft.noteOnly })}
                role="switch"
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 rounded-full transition-colors",
                    effectiveNoteOnly
                      ? "bg-foreground"
                      : "bg-muted-foreground/45",
                  )}
                />
                <span>{t(pm.composerNoteOnlyLabel)}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {!effectiveNoteOnly && attachments.selectedFiles.length > 0 ? (
        <div
          className="mb-2 flex flex-wrap gap-1.5"
          data-testid="activity-popover-attachments"
        >
          {attachments.selectedFiles.map((file) => (
            <div
              className={cn(
                "inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px]",
                file.status === "failed"
                  ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                  : "border-border bg-app-surface-soft text-foreground",
              )}
              key={file.clientId}
            >
              <Icon
                className="shrink-0 text-muted-foreground"
                icon={File01Icon}
                size={12}
              />
              <span className="max-w-36 truncate">{file.file.name}</span>
              {file.status === "uploading" ? (
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {file.progress > 0 && file.progress < 1
                    ? `${Math.round(file.progress * 100)}%`
                    : t(pm.uploadingAttachment)}
                </span>
              ) : null}
              {file.status === "failed" ? (
                <button
                  className="inline-flex items-center gap-0.5 font-medium underline"
                  onClick={() => attachments.retryAttachment(file)}
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={10} />
                  <span>{t(pm.retryUpload)}</span>
                </button>
              ) : null}
              <button
                aria-label={t(pm.removeAttachment, { name: file.file.name })}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded hover:bg-accent"
                data-voice-risk="never"
                onClick={() => attachments.removeAttachment(file)}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={10} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {submitError || attachments.attachmentError ? (
        <p
          className="mb-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          {submitError ?? attachments.attachmentError}
        </p>
      ) : null}

      <div className="flex items-end gap-2 rounded-xl border border-border bg-background px-2.5 py-2 transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring">
        {attachmentEnabled ? (
          <>
            <input
              aria-hidden="true"
              className="hidden"
              multiple
              onChange={attachments.handleFiles}
              ref={attachments.fileInputRef}
              tabIndex={-1}
              type="file"
            />
            <button
              aria-label={t(pm.attachFile)}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
              data-testid="activity-popover-attach"
              disabled={disabled || submitting}
              onClick={() => attachments.fileInputRef.current?.click()}
              title={t(pm.attachFile)}
              type="button"
            >
              <Icon icon={PlusSignIcon} size={15} />
            </button>
          </>
        ) : null}

        <textarea
          aria-label={activePlaceholder}
          className="max-h-36 min-h-[28px] min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 text-foreground placeholder:text-app-placeholder focus:outline-none"
          data-testid="activity-popover-input"
          disabled={disabled || submitting}
          onChange={(event) => update({ text: event.target.value })}
          onKeyDown={(event) => {
            if (isImeComposition(event)) return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void handleFormSubmit();
            }
          }}
          onPaste={handlePaste}
          placeholder={activePlaceholder}
          ref={textareaRef}
          rows={1}
          value={draft.text}
        />

        <button
          aria-label={
            submitLabel ?? t(pm.composerSendHint, { shortcut: sendShortcut })
          }
          className="inline-flex size-7.5 shrink-0 items-center justify-center rounded-lg bg-foreground text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35"
          data-testid="activity-popover-send"
          data-voice-risk="never"
          disabled={!canSubmit}
          title={
            submitLabel ?? t(pm.composerSendHint, { shortcut: sendShortcut })
          }
          type="submit"
        >
          <Icon
            className={cn(submitting && "motion-safe:animate-spin")}
            icon={submitting ? RefreshIcon : ArrowUp02Icon}
            size={15}
          />
        </button>
      </div>
    </form>
  );
}
