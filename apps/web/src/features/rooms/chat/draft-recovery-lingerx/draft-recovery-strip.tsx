import {
  Alert02Icon,
  Cancel01Icon,
  Copy01Icon,
  Tick02Icon,
  Undo03Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { k5MemoryDraftMessages } from "../long-reply-lingerx/k5-memory-draft.messages";

export type DraftRecoveryNoticeKind = "memory_only" | "discarded" | "restored";

interface DraftRecoveryStripProps {
  readonly body: string;
  readonly notice: DraftRecoveryNoticeKind;
  readonly onClearRestored: () => void;
  readonly onDismiss: () => void;
  readonly onUndoDiscard: () => void;
}

/**
 * Compact single-row draft recovery notice rendered above the composer box
 * strictly when storage quota degrades, a long draft was cleared/replaced, or
 * a stale draft was restored across a reload. Never loaded during normal typing.
 */
export default function DraftRecoveryStrip({
  body,
  notice,
  onClearRestored,
  onDismiss,
  onUndoDiscard,
}: DraftRecoveryStripProps) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopyBackup = () => {
    void writeClipboardText(body).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  const isMemoryOnly = notice === "memory_only";
  const isDiscarded = notice === "discarded";

  return (
    <div
      className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-border bg-app-surface-soft px-3 py-1.5 text-xs text-app-ink"
      data-draft-recovery-kind={notice}
      data-testid="draft-recovery-strip"
      role={isMemoryOnly ? "alert" : "status"}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {isMemoryOnly ? (
          <Icon
            className="shrink-0 text-app-warning"
            icon={Alert02Icon}
            size={14}
          />
        ) : null}
        <span className="min-w-0 break-words leading-4">
          {isMemoryOnly
            ? t(k5MemoryDraftMessages.draftMemoryOnlyNotice)
            : isDiscarded
              ? t(k5MemoryDraftMessages.draftClearedNotice)
              : t(k5MemoryDraftMessages.draftRestoredNotice)}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isMemoryOnly ? (
          <button
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-app-border bg-card px-2 py-0.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="draft-recovery-copy-backup"
            onClick={handleCopyBackup}
            type="button"
          >
            <Icon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
            <span>
              {t(
                copied
                  ? k5MemoryDraftMessages.draftBackupCopied
                  : k5MemoryDraftMessages.copyDraftBackup,
              )}
            </span>
          </button>
        ) : isDiscarded ? (
          <button
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-app-border bg-card px-2 py-0.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="draft-recovery-undo-btn"
            onClick={onUndoDiscard}
            type="button"
          >
            <Icon icon={Undo03Icon} size={12} />
            <span>{t(k5MemoryDraftMessages.undoClearDraft)}</span>
          </button>
        ) : (
          <button
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-app-border bg-card px-2 py-0.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="draft-recovery-clear-btn"
            data-voice-risk="never"
            onClick={onClearRestored}
            type="button"
          >
            <span>{t(k5MemoryDraftMessages.clearRestoredDraft)}</span>
          </button>
        )}
        <button
          aria-label={t(k5MemoryDraftMessages.dismissDraftNotice)}
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="draft-recovery-dismiss-btn"
          data-voice-close=""
          onClick={onDismiss}
          title={t(k5MemoryDraftMessages.dismissDraftNotice)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>
    </div>
  );
}
