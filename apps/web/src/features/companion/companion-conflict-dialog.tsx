import { GitMergeIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  WikiMarkdownDiffView,
  type WikiDiffViewMode,
} from "@/features/wiki/wiki-diff-view";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";
import { safeString } from "@/lib/payload-records";

import { companionMessages as m } from "./companion.messages";
import { formatCompanionError } from "./companion-error";
import {
  invalidateCompanionQueries,
  resolveCompanionSyncConflict,
  type CompanionSyncConflict,
  type ResolveCompanionSyncConflictRequest,
} from "./companion-queries";

/**
 * Lossless side-by-side / inline diff and resolution dialog for concurrent
 * multi-device E2EE sync conflicts.
 */
export function CompanionConflictDialog({
  conflict,
  onClose,
  onResolved,
  tenantId,
}: {
  conflict: CompanionSyncConflict;
  onClose: () => void;
  onResolved?: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const localContent = safeString(conflict.local_content);
  const remoteContent = safeString(conflict.remote_content);
  const sourcePath = safeString(conflict.source_path);
  const conflictPath = safeString(conflict.conflict_path);
  const remoteDeviceId = safeString(conflict.remote_device_id);
  const createdAt = safeString(conflict.created_at);

  const [diffMode, setDiffMode] = useState<WikiDiffViewMode>("split");
  const [mergeMode, setMergeMode] = useState(false);
  const [mergedText, setMergedText] = useState(localContent);
  const resolveInFlightRef = useRef(false);

  const resolveMutation = useMutation({
    mutationFn: (body: ResolveCompanionSyncConflictRequest) =>
      resolveCompanionSyncConflict(client, tenantId, conflict.id, body),
    onSuccess: async () => {
      await invalidateCompanionQueries(queryClient, tenantId);
      onResolved?.();
      onClose();
    },
    onSettled: () => {
      resolveInFlightRef.current = false;
    },
  });

  const triggerResolve = (body: ResolveCompanionSyncConflictRequest) => {
    if (resolveInFlightRef.current) return;
    resolveInFlightRef.current = true;
    resolveMutation.mutate(body);
  };

  const busy = resolveMutation.isPending;

  return (
    <ModalDialog
      closeDisabled={busy}
      closeOnBackdrop
      description={t(m.conflictDialogDescription, {
        path: sourcePath,
      })}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-voice-close=""
              disabled={busy}
              onClick={onClose}
              tone="secondary"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              data-voice-risk="never"
              disabled={busy}
              onClick={() => triggerResolve({ resolution: "dismiss" })}
              size="compact"
              tone="ghost"
            >
              {t(m.conflictDismissAction)}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {mergeMode ? (
              <Button
                data-voice-risk="never"
                loading={busy}
                onClick={() =>
                  triggerResolve({
                    merged_content: mergedText,
                    resolution: "keep_merged",
                  })
                }
                size="compact"
                tone="primary"
              >
                <Icon icon={GitMergeIcon} size={14} />
                <span>{t(m.conflictSaveMergedAction)}</span>
              </Button>
            ) : (
              <>
                <Button
                  disabled={busy}
                  onClick={() => {
                    resolveMutation.reset();
                    setMergedText(localContent);
                    setMergeMode(true);
                  }}
                  size="compact"
                  tone="ghost"
                >
                  <Icon icon={GitMergeIcon} size={14} />
                  <span>{t(m.conflictEditMergedAction)}</span>
                </Button>
                <Button
                  data-voice-risk="never"
                  disabled={busy}
                  onClick={() => triggerResolve({ resolution: "keep_remote" })}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.conflictKeepRemoteAction)}
                </Button>
                <Button
                  data-voice-risk="never"
                  loading={busy}
                  onClick={() => triggerResolve({ resolution: "keep_local" })}
                  size="compact"
                  tone="primary"
                >
                  {t(m.conflictKeepLocalAction)}
                </Button>
              </>
            )}
          </div>
        </div>
      }
      onClose={onClose}
      size="xl"
      title={t(m.conflictDialogTitle)}
    >
      <div className="flex max-h-[76vh] flex-col gap-3 overflow-y-auto px-5 pt-1 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-foreground">{sourcePath}</span>
            <span aria-hidden="true">·</span>
            <span>{t(m.syncConflictPathMeta, { path: conflictPath })}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {remoteDeviceId ? (
              <span>
                {t(m.syncConflictRemoteDevice, {
                  device: remoteDeviceId,
                })}
              </span>
            ) : null}
            <span>{formatDateTime(createdAt, undefined, formatLocale())}</span>
          </div>
        </div>

        {resolveMutation.isError ? (
          <FormFeedback tone="danger">
            {formatCompanionError(resolveMutation.error, t)}
          </FormFeedback>
        ) : null}

        {mergeMode ? (
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">
              {t(m.conflictMergedLabel)}
            </span>
            <textarea
              className="min-h-[16rem] w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              disabled={busy}
              onChange={(event) => {
                resolveMutation.reset();
                setMergedText(event.target.value);
              }}
              rows={14}
              value={mergedText}
            />
          </label>
        ) : (
          <div className="min-h-[16rem] flex-1 overflow-y-auto">
            <WikiMarkdownDiffView
              after={remoteContent}
              baseLabel={t(m.conflictLocalLabel)}
              before={localContent}
              mode={diffMode}
              onModeChange={setDiffMode}
              targetLabel={t(m.conflictRemoteLabel)}
            />
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
