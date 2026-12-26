import {
  Alert02Icon,
  Cancel01Icon,
  RotateLeft01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { useWikiVersionRollback } from "./use-wiki-version-rollback";
import { wikiRollbackMessages as m } from "./wiki-rollback.messages";
import {
  createRollbackIdempotencyKey,
  type WikiRollbackSettledOutcome,
} from "./wiki-rollback-model";

export type WikiRollbackNotice =
  | {
      kind: "restored";
      outcome: WikiRollbackSettledOutcome;
    }
  | {
      kind: "already_current";
    }
  | {
      kind: "undone";
      restoredVersionNumber: number;
    };

export interface WikiRollbackUndoBarProps {
  documentId: string;
  notice: WikiRollbackNotice | null;
  onNoticeChange: (notice: WikiRollbackNotice | null) => void;
  tenantId: string;
}

function getNoticeIdentity(notice: WikiRollbackNotice | null): string {
  if (!notice) return "none";
  if (notice.kind === "restored") {
    return `restored:${notice.outcome.newVersionId}:${notice.outcome.previousVersionId}`;
  }
  if (notice.kind === "undone") {
    return `undone:${notice.restoredVersionNumber}`;
  }
  return "already_current";
}

/**
 * Post-restore floating confirmation bar with a one-click Undo action that
 * rolls back cleanly to the immediately preceding version via the same
 * lossless rollback endpoint.
 */
export function WikiRollbackUndoBar({
  documentId,
  notice,
  onNoticeChange,
  tenantId,
}: WikiRollbackUndoBarProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const noticeIdentity = getNoticeIdentity(notice);
  const [undoErrorState, setUndoErrorState] = useState<{
    identity: string;
    message: string;
  } | null>(null);
  const undoKeyRef = useRef<{ identity: string; key: string } | null>(null);
  const rollback = useWikiVersionRollback({ client, tenantId, documentId });

  const undoError =
    undoErrorState && undoErrorState.identity === noticeIdentity
      ? undoErrorState.message
      : null;

  if (!notice) return null;

  async function handleUndo() {
    if (notice?.kind !== "restored") return;
    setUndoErrorState(null);
    if (undoKeyRef.current?.identity !== noticeIdentity) {
      undoKeyRef.current = {
        identity: noticeIdentity,
        key: createRollbackIdempotencyKey(),
      };
    }
    const idempotencyKey = undoKeyRef.current.key;
    try {
      const result = await rollback.mutateAsync({
        targetVersionId: notice.outcome.previousVersionId,
        expectedCurrentVersionId: notice.outcome.newVersionId,
        idempotencyKey,
      });
      undoKeyRef.current = null;
      onNoticeChange({
        kind: "undone",
        restoredVersionNumber: result.version.version_number,
      });
    } catch (error) {
      setUndoErrorState({
        identity: noticeIdentity,
        message:
          error instanceof Error && error.message
            ? error.message
            : t(m.undoFailedToast),
      });
    }
  }

  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-40 flex justify-center sm:inset-x-auto sm:right-6 sm:bottom-6 sm:left-auto">
      <div
        className="town-toast-enter pointer-events-auto flex w-full max-w-md flex-col gap-2 rounded-xl border border-border bg-popover px-4 py-3 text-sm text-app-ink shadow-lg"
        role="status"
      >
        <div className="flex items-start gap-3">
          <span className="mt-0.5 inline-flex shrink-0 text-[var(--app-status-success-text)]">
            <Icon icon={Tick02Icon} size={16} />
          </span>
          <div className="min-w-0 flex-1">
            {notice.kind === "restored" ? (
              <>
                <p className="font-medium text-app-ink">
                  {t(m.restoredToastTitle, {
                    fromVersion: String(
                      notice.outcome.restoredFromVersionNumber,
                    ),
                    newVersion: String(notice.outcome.newVersionNumber),
                  })}
                </p>
                <p className="mt-0.5 text-xs text-app-muted">
                  {t(m.restoredToastSubtitle)}
                </p>
              </>
            ) : notice.kind === "already_current" ? (
              <p className="font-medium text-app-ink">
                {t(m.alreadyCurrentToast)}
              </p>
            ) : (
              <p className="font-medium text-app-ink">
                {t(m.undoSuccessToast, {
                  version: String(notice.restoredVersionNumber),
                })}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {notice.kind === "restored" ? (
              <Button
                loading={rollback.isPending}
                onClick={() => void handleUndo()}
                size="compact"
                tone="secondary"
              >
                <Icon icon={RotateLeft01Icon} size={13} />
                {rollback.isPending ? t(m.undoingRestore) : t(m.undoRestore)}
              </Button>
            ) : null}
            <Button
              aria-label={t(m.dismissNotice)}
              data-voice-close
              onClick={() => {
                setUndoErrorState(null);
                onNoticeChange(null);
              }}
              size="compactIcon"
              tone="ghost"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </Button>
          </div>
        </div>
        {undoError ? (
          <div
            className="flex items-center gap-2 rounded-lg bg-[var(--app-status-danger-surface)] px-2.5 py-1.5 text-xs text-[var(--app-status-danger-text)]"
            role="alert"
          >
            <Icon icon={Alert02Icon} size={14} />
            <span className="min-w-0 flex-1">{undoError}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
