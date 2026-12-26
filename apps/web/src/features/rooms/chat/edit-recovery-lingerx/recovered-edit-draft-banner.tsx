import {
  AlertCircleIcon,
  Cancel01Icon,
  Copy01Icon,
  PencilEdit02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { editRecoveryLingerxMessages as m } from "./edit-recovery-lingerx.messages";
import type { RecoveredEditDraftEntry } from "./edit-target-recovery-store";

export interface RecoveredEditDraftBannerProps {
  readonly canCompose: boolean;
  readonly entry: RecoveredEditDraftEntry;
  readonly onAppendToDraft?: (editedText: string) => void;
  readonly onDiscard: () => void;
  readonly onDismissNotice: () => void;
}

const COPIED_RESET_DELAY_MS = 2_000;

/**
 * Two-tier lossless edit-recovery notice rendered above the Room composer:
 * - Tier 1 (`auto_backfilled`): calm single-row notice confirming unsaved
 *   edits were preserved in the empty composer draft, with a one-click dismiss.
 * - Tier 2 (`needs_action`): non-destructive recovery card showing the kept
 *   snippet without overwriting an existing draft (or in read-only Rooms),
 *   offering Append to draft (writable only), synchronous Copy, and Discard.
 */
export function RecoveredEditDraftBanner({
  canCompose,
  entry,
  onAppendToDraft,
  onDiscard,
  onDismissNotice,
}: RecoveredEditDraftBannerProps) {
  const t = useT();
  const [feedback, setFeedback] = useState<{ id: string; ok: boolean } | null>(
    null,
  );
  const latestCopy = useRef(0);
  const result = feedback?.id === entry.id ? feedback.ok : undefined;
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(
      () => setFeedback(null),
      COPIED_RESET_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [feedback]);

  if (entry.status === "auto_backfilled") {
    const noticeText =
      entry.reason === "navigated"
        ? t(m.tier1NoticeNavigated)
        : entry.targetKind === "outbound_draft"
          ? t(m.tier1NoticeOutbound)
          : t(m.tier1NoticeRemoved);

    return (
      <section
        aria-label={t(m.tier1NoticeRegionAria)}
        className="room-readable mb-1.5 min-w-0 max-w-full"
        data-recovery-tier="tier1"
        data-testid="recovered-edit-draft-banner"
      >
        <div
          className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-app-surface-soft/85 px-3 py-2 text-xs text-app-ink"
          role="status"
        >
          <Icon
            aria-hidden="true"
            className="shrink-0 text-app-muted"
            icon={PencilEdit02Icon}
            size={14}
          />
          <p className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">
            {noticeText}
          </p>
          <button
            aria-label={t(m.dismissNoticeAria)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-testid="edit-recovery-dismiss"
            data-voice-close=""
            onClick={onDismissNotice}
            title={t(m.dismissNoticeAria)}
            type="button"
          >
            <Icon aria-hidden="true" icon={Cancel01Icon} size={13} />
          </button>
        </div>
      </section>
    );
  }

  const readOnlyMode = !canCompose;
  const headingText = readOnlyMode
    ? entry.targetKind === "outbound_draft"
      ? t(m.tier2HeadingReadOnlyOutbound)
      : t(m.tier2HeadingReadOnlyRemoved)
    : entry.reason === "navigated"
      ? t(m.tier2HeadingNavigated)
      : entry.targetKind === "outbound_draft"
        ? t(m.tier2HeadingExistingDraftOutbound)
        : t(m.tier2HeadingExistingDraftRemoved);

  const sourceLabel =
    entry.targetKind === "outbound_draft"
      ? t(m.sourceOutboundLabel)
      : t(m.sourceQueuedLabel);

  async function handleCopyClick() {
    const attempt = ++latestCopy.current;
    setFeedback(null);
    // Start the write within the click gesture, then wait for actual success.
    try {
      await writeClipboardText(entry.editedText);
      if (attempt === latestCopy.current)
        setFeedback({ id: entry.id, ok: true });
    } catch {
      if (attempt === latestCopy.current)
        setFeedback({ id: entry.id, ok: false });
    }
  }

  return (
    <section
      aria-label={t(m.tier2NoticeRegionAria)}
      className="room-readable mb-1.5 min-w-0 max-w-full"
      data-recovery-readonly={readOnlyMode ? "true" : "false"}
      data-recovery-tier="tier2"
      data-testid="recovered-edit-draft-banner"
    >
      <div
        className="rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2.5 text-xs text-app-ink"
        role="status"
      >
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Icon
              aria-hidden="true"
              className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
              icon={AlertCircleIcon}
              size={14}
            />
            <p className="min-w-0 flex-1 font-medium leading-5 text-app-ink [overflow-wrap:anywhere]">
              {headingText}
            </p>
          </div>
          <span className="shrink-0 rounded-md border border-border/75 bg-card/85 px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
            {sourceLabel}
          </span>
        </div>

        <p
          className="mt-1.5 line-clamp-3 whitespace-pre-wrap rounded-lg bg-card/85 px-2.5 py-1.5 text-xs leading-5 text-app-ink [overflow-wrap:anywhere]"
          data-testid="edit-recovery-preview"
        >
          {entry.editedText}
        </p>

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {canCompose && onAppendToDraft ? (
            <Button
              className="h-7 px-2.5 text-xs"
              data-testid="edit-recovery-append"
              onClick={() => onAppendToDraft(entry.editedText)}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.appendToDraftAction)}
            </Button>
          ) : null}
          <Button
            className="h-7 gap-1 px-2.5 text-xs"
            data-testid="edit-recovery-copy"
            onClick={() => void handleCopyClick()}
            size="compact"
            tone={canCompose && onAppendToDraft ? "secondary" : "primary"}
            type="button"
          >
            <Icon
              aria-hidden="true"
              icon={result ? Tick02Icon : Copy01Icon}
              size={12}
            />
            <span>
              {result === undefined
                ? t(m.copyAction)
                : result
                  ? t(m.copiedAction)
                  : t(commonMessages.copyFailed)}
            </span>
          </Button>
          <Button
            className="h-7 px-2.5 text-xs text-app-muted hover:text-app-ink"
            data-testid="edit-recovery-discard"
            data-voice-risk="never"
            onClick={onDiscard}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(m.discardAction)}
          </Button>
        </div>
      </div>
    </section>
  );
}
