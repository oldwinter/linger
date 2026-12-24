import {
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  FolderExportIcon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";

import { libraryMessages as m } from "./library.messages";
import type { LibraryBulkOutcome } from "./use-library-bulk-actions";

/**
 * Viewport-bottom floating action bar for multi-selected files and folders,
 * plus an inline outcome receipt when an operation finishes or partially fails.
 */
export function LibraryFloatingBulkBar({
  canCopy,
  canMove,
  canTrash,
  documentCount,
  folderCount,
  locked,
  selectionWarning,
  onDeselectLocked,
  onClear,
  onCopyLinks,
  onMove,
  onTrash,
  outcome,
  pending,
  totalSizeBytes,
}: {
  canCopy: boolean;
  canMove: boolean;
  canTrash: boolean;
  documentCount: number;
  folderCount: number;
  locked: number;
  selectionWarning?: string;
  onDeselectLocked: () => void;
  onClear: () => void;
  onCopyLinks: () => void;
  onMove: () => void;
  onTrash: () => void;
  outcome: LibraryBulkOutcome | null;
  pending: boolean;
  totalSizeBytes: number;
}) {
  const t = useT();
  const totalCount = documentCount + folderCount;

  const summaryParts: string[] = [];
  if (folderCount > 0) {
    summaryParts.push(t(m.selectedFolderCount, { count: folderCount }));
  }
  if (documentCount > 0) {
    summaryParts.push(t(m.selectedFileCount, { count: documentCount }));
  }

  return (
    <>
      {outcome ? (
        <div
          className={
            outcome.failed
              ? "mb-3 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-danger-hover)] px-3 py-2 text-sm text-app-danger"
              : "mb-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-app-muted"
          }
          role={outcome.failed ? "alert" : "status"}
        >
          {outcome.message}
        </div>
      ) : null}
      {totalCount > 0 ? (
        <div
          aria-label={t(m.selectedDocuments)}
          className="fixed bottom-5 left-1/2 z-40 flex max-w-[calc(100vw-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-2xl border border-border bg-card/95 px-4 py-2.5 text-sm shadow-xl backdrop-blur-md"
          data-testid="library-floating-bulk-bar"
          role="group"
        >
          {selectionWarning || locked ? (
            <div
              className="basis-full text-center text-xs text-app-body"
              role="status"
            >
              {selectionWarning ?? t(m.cannotDeleteFiles, { count: locked })}
              {!selectionWarning && locked > 0 ? (
                <button
                  className="ml-2 font-medium underline"
                  disabled={pending}
                  onClick={onDeselectLocked}
                  type="button"
                >
                  {t(m.deselectLocked)}
                </button>
              ) : null}
            </div>
          ) : null}
          <span className="inline-flex items-center gap-1.5 pr-1 text-xs font-medium text-app-ink tabular-nums">
            <span>
              {folderCount > 0
                ? summaryParts.join(" · ")
                : t(m.selectedCount, { count: totalCount })}
            </span>
            {totalSizeBytes > 0 ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-normal text-app-muted">
                {formatBytes(totalSizeBytes)}
              </span>
            ) : null}
          </span>
          <span
            aria-hidden="true"
            className="hidden h-4 w-px bg-border sm:inline-block"
          />
          {canMove || selectionWarning ? (
            <Button
              disabled={pending || !canMove}
              onClick={onMove}
              size="compact"
              tone="secondary"
            >
              <Icon icon={FolderExportIcon} size={14} />
              {t(m.moveToFolder)}
            </Button>
          ) : null}
          <Button
            data-voice-risk="never"
            disabled={pending || !canTrash}
            onClick={onTrash}
            size="compact"
            tone="danger"
          >
            <Icon icon={Delete02Icon} size={14} />
            {t(commonMessages.delete)}
          </Button>
          {canCopy ? (
            <Button
              disabled={pending}
              onClick={onCopyLinks}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Copy01Icon} size={14} />
              {t(m.copyLinks)}
            </Button>
          ) : null}
          <Button
            aria-label={t(m.clearSelection)}
            disabled={pending}
            onClick={onClear}
            size="compact"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
            {t(m.clearSelection)}
          </Button>
        </div>
      ) : null}
    </>
  );
}
