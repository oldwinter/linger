import {
  Alert02Icon,
  RefreshIcon,
  RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { documentQueryKey } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentVersion } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { WikiMarkdownDiffView } from "../wiki-diff-view";
import {
  useWikiVersionRollback,
  wikiEvolutionVersionsQueryKey,
} from "./use-wiki-version-rollback";
import { wikiRollbackMessages as m } from "./wiki-rollback.messages";
import {
  classifyWikiRollbackConflict,
  formatRollbackVersionNumber,
  safeRollbackVersionNumber,
  shortContentDigest,
  type WikiRollbackSettledOutcome,
  type WikiRollbackViewMode,
} from "./wiki-rollback-model";

export interface WikiRollbackConfirmDialogProps {
  currentVersion: TeamHubDocumentVersion;
  documentId: string;
  initialViewMode?: WikiRollbackViewMode;
  onClose: () => void;
  onRefreshVersions: () => Promise<unknown>;
  onSettled: (outcome: WikiRollbackSettledOutcome) => void;
  targetVersion: TeamHubDocumentVersion;
  tenantId: string;
}

/**
 * Preview and confirmation ModalDialog for lossless Personal Wiki version
 * rollback. Displays a WikiMarkdownDiffView (`before={latestContent}`,
 * `after={targetContent}`), Everyday vs Engineering copy, and inline 409
 * conflict recovery with Refresh & Re-compare.
 */
export function WikiRollbackConfirmDialog({
  currentVersion,
  documentId,
  initialViewMode = "everyday",
  onClose,
  onRefreshVersions,
  onSettled,
  targetVersion,
  tenantId,
}: WikiRollbackConfirmDialogProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [viewMode, setViewMode] =
    useState<WikiRollbackViewMode>(initialViewMode);
  const [refreshingConflict, setRefreshingConflict] = useState(false);

  const contextKey = `${tenantId}:${documentId}:${currentVersion.id}:${targetVersion.id}`;
  const isMountedRef = useRef(true);
  const activeContextKeyRef = useRef(contextKey);
  const confirmInFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const confirmAttemptIdRef = useRef(0);

  const latestContentQuery = useQuery({
    enabled: Boolean(currentVersion.id),
    queryFn: async () =>
      (await client.downloadDocumentVersion(currentVersion.id)).blob.text(),
    queryKey: ["teamhub", tenantId, "wiki-version-content", currentVersion.id],
    staleTime: Infinity,
  });

  const targetContentQuery = useQuery({
    enabled: Boolean(targetVersion.id),
    queryFn: async () =>
      (await client.downloadDocumentVersion(targetVersion.id)).blob.text(),
    queryKey: ["teamhub", tenantId, "wiki-version-content", targetVersion.id],
    staleTime: Infinity,
  });

  const rollback = useWikiVersionRollback({
    client,
    tenantId,
    documentId,
  });
  const { reset: resetRollback, resetAttemptKey } = rollback;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      confirmAttemptIdRef.current += 1;
      confirmInFlightRef.current = false;
      refreshInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeContextKeyRef.current !== contextKey) {
      activeContextKeyRef.current = contextKey;
      confirmAttemptIdRef.current += 1;
      confirmInFlightRef.current = false;
      resetRollback();
      resetAttemptKey();
    }
  }, [contextKey, resetAttemptKey, resetRollback]);

  const conflict = classifyWikiRollbackConflict(rollback.error);

  const loadingDiff =
    latestContentQuery.isPending || targetContentQuery.isPending;
  const hasDiffLoadError =
    latestContentQuery.isError || targetContentQuery.isError;
  const diffLoadError = latestContentQuery.error ?? targetContentQuery.error;

  async function handleConfirm() {
    if (
      confirmInFlightRef.current ||
      rollback.isPending ||
      loadingDiff ||
      hasDiffLoadError ||
      conflict !== null
    ) {
      return;
    }
    confirmInFlightRef.current = true;
    const attemptId = confirmAttemptIdRef.current + 1;
    confirmAttemptIdRef.current = attemptId;
    const expectedContextKey = activeContextKeyRef.current;
    const targetId = targetVersion.id;
    const currentId = currentVersion.id;
    const previousVersionNumber = safeRollbackVersionNumber(
      currentVersion.version_number,
    );
    const targetVersionNumber = safeRollbackVersionNumber(
      targetVersion.version_number,
    );

    try {
      const result = await rollback.mutateAsync({
        targetVersionId: targetId,
        expectedCurrentVersionId: currentId,
      });
      if (
        !isMountedRef.current ||
        confirmAttemptIdRef.current !== attemptId ||
        activeContextKeyRef.current !== expectedContextKey
      ) {
        return;
      }
      resetAttemptKey();
      onSettled({
        status: result.status,
        previousVersionId: currentId,
        previousVersionNumber,
        restoredFromVersionId:
          typeof result.restored_from_version_id === "string" &&
          result.restored_from_version_id.length > 0
            ? result.restored_from_version_id
            : targetId,
        restoredFromVersionNumber: safeRollbackVersionNumber(
          result.restored_from_version_number,
          targetVersionNumber,
        ),
        newVersionId:
          typeof result.version?.id === "string" ? result.version.id : "",
        newVersionNumber: safeRollbackVersionNumber(
          result.version?.version_number,
        ),
        wikiRevisionId:
          typeof result.wiki_revision_id === "string"
            ? result.wiki_revision_id
            : "",
      });
    } catch {
      // Handled inline via rollback.error and conflict banner.
    } finally {
      if (confirmAttemptIdRef.current === attemptId) {
        confirmInFlightRef.current = false;
      }
    }
  }

  async function handleRefreshAndRecompare() {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setRefreshingConflict(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: documentQueryKey(tenantId, documentId),
        }),
        queryClient.invalidateQueries({
          queryKey: wikiEvolutionVersionsQueryKey(tenantId, documentId),
        }),
        onRefreshVersions(),
        latestContentQuery.refetch(),
        targetContentQuery.refetch(),
      ]);
      if (!isMountedRef.current) return;
      resetRollback();
      resetAttemptKey();
    } finally {
      refreshInFlightRef.current = false;
      setRefreshingConflict(false);
    }
  }

  async function handleRetryDiffLoad() {
    const tasks: Array<Promise<unknown>> = [];
    if (latestContentQuery.isError) {
      tasks.push(latestContentQuery.refetch());
    }
    if (targetContentQuery.isError) {
      tasks.push(targetContentQuery.refetch());
    }
    if (tasks.length === 0) {
      tasks.push(latestContentQuery.refetch(), targetContentQuery.refetch());
    }
    await Promise.all(tasks);
  }

  const targetVersionLabel = formatRollbackVersionNumber(
    targetVersion.version_number,
  );
  const currentVersionLabel = formatRollbackVersionNumber(
    currentVersion.version_number,
  );
  const targetDigest = shortContentDigest(targetVersion.sha256) || "\u2014";
  const targetSourceInvocationId =
    typeof targetVersion.source_invocation_id === "string" &&
    targetVersion.source_invocation_id.trim().length > 0
      ? targetVersion.source_invocation_id.trim()
      : null;

  return (
    <ModalDialog
      description={
        viewMode === "engineering"
          ? t(m.confirmDescriptionEngineering, {
              version: targetVersionLabel,
              expectedVersionId: currentVersion.id,
            })
          : t(m.confirmDescriptionEveryday)
      }
      footer={
        <>
          <Button
            disabled={rollback.isPending}
            onClick={onClose}
            tone="secondary"
          >
            {t(m.cancelAction)}
          </Button>
          <Button
            disabled={loadingDiff || hasDiffLoadError || conflict !== null}
            loading={rollback.isPending}
            onClick={() => void handleConfirm()}
            tone="primary"
          >
            <Icon icon={RotateLeft01Icon} size={14} />
            {rollback.isPending ? t(m.restoringAction) : t(m.confirmAction)}
          </Button>
        </>
      }
      headerActions={
        <div
          aria-label={t(m.viewModeLabel)}
          className="inline-flex rounded-lg border border-border bg-app-surface p-0.5 text-xs"
          role="group"
        >
          <button
            aria-pressed={viewMode === "everyday"}
            className={`rounded-md px-2 py-1 font-medium transition-colors ${
              viewMode === "everyday"
                ? "bg-secondary text-secondary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setViewMode("everyday")}
            type="button"
          >
            {t(m.everydayMode)}
          </button>
          <button
            aria-pressed={viewMode === "engineering"}
            className={`rounded-md px-2 py-1 font-medium transition-colors ${
              viewMode === "engineering"
                ? "bg-secondary text-secondary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setViewMode("engineering")}
            type="button"
          >
            {t(m.engineeringMode)}
          </button>
        </div>
      }
      onClose={onClose}
      size="xl"
      title={t(m.confirmTitle, {
        version: targetVersionLabel,
      })}
    >
      <div className="flex max-h-[65vh] flex-col gap-3 overflow-hidden px-5 pt-1 pb-2">
        {viewMode === "engineering" ? (
          <dl className="grid shrink-0 grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-border bg-app-surface px-3 py-2 font-mono text-[11px] text-app-muted sm:grid-cols-3">
            <div className="min-w-0">
              <dt className="font-sans text-[10px] uppercase tracking-wide opacity-75">
                {t(m.engineeringVersionId)}
              </dt>
              <dd className="truncate text-app-ink">{targetVersion.id}</dd>
            </div>
            <div className="min-w-0">
              <dt className="font-sans text-[10px] uppercase tracking-wide opacity-75">
                {t(m.engineeringContentHash)}
              </dt>
              <dd className="truncate text-app-ink">{targetDigest}</dd>
            </div>
            {targetSourceInvocationId ? (
              <div className="min-w-0">
                <dt className="font-sans text-[10px] uppercase tracking-wide opacity-75">
                  {t(m.engineeringSourceTag)}
                </dt>
                <dd className="truncate text-app-ink">
                  {targetSourceInvocationId}
                </dd>
              </div>
            ) : null}
          </dl>
        ) : null}

        {conflict ? (
          <div
            className="flex flex-col gap-2 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] p-3 text-xs text-[var(--app-status-danger-text)] sm:flex-row sm:items-center sm:justify-between"
            role="alert"
          >
            <div className="flex min-w-0 items-start gap-2">
              <span className="mt-0.5 shrink-0">
                <Icon icon={Alert02Icon} size={15} />
              </span>
              <div className="min-w-0">
                <p className="font-semibold">
                  {conflict.kind === "refresh_in_progress"
                    ? t(m.conflictRefreshInProgressTitle)
                    : t(m.conflictVersionChangedTitle)}
                </p>
                <p className="mt-0.5 opacity-90">
                  {conflict.kind === "refresh_in_progress"
                    ? t(m.conflictRefreshInProgressBody)
                    : conflict.currentVersionNumber !== undefined
                      ? t(m.conflictVersionChangedBodyVersion, {
                          version: String(conflict.currentVersionNumber),
                        })
                      : t(m.conflictVersionChangedBody)}
                </p>
              </div>
            </div>
            <Button
              className="shrink-0"
              loading={refreshingConflict}
              onClick={() => void handleRefreshAndRecompare()}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={13} />
              {refreshingConflict
                ? t(m.refreshingLatest)
                : t(m.refreshAndRecompare)}
            </Button>
          </div>
        ) : rollback.error ? (
          <p
            className="rounded-lg bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
            role="alert"
          >
            {rollback.error instanceof Error && rollback.error.message
              ? rollback.error.message
              : t(m.rollbackFailed)}
          </p>
        ) : null}

        {loadingDiff ? (
          <div
            className="flex items-center justify-center gap-2 py-12 text-sm text-app-muted"
            role="status"
          >
            <Spinner size={16} />
            <span>{t(m.loadingDiff)}</span>
          </div>
        ) : hasDiffLoadError ? (
          <div
            className="flex flex-col gap-2 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-xs text-[var(--app-status-danger-text)] sm:flex-row sm:items-center sm:justify-between"
            role="alert"
          >
            <div className="flex min-w-0 items-start gap-2">
              <span className="mt-0.5 shrink-0">
                <Icon icon={Alert02Icon} size={15} />
              </span>
              <div className="min-w-0">
                <p className="font-semibold">{t(m.diffLoadFailed)}</p>
                {diffLoadError instanceof Error && diffLoadError.message ? (
                  <p className="mt-0.5 opacity-90">{diffLoadError.message}</p>
                ) : null}
              </div>
            </div>
            <Button
              className="shrink-0"
              loading={
                latestContentQuery.isFetching || targetContentQuery.isFetching
              }
              onClick={() => void handleRetryDiffLoad()}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={13} />
              {t(m.retryLoadDiff)}
            </Button>
          </div>
        ) : (
          <WikiMarkdownDiffView
            after={targetContentQuery.data ?? ""}
            baseLabel={t(m.diffBeforeLabel, {
              version: currentVersionLabel,
            })}
            before={latestContentQuery.data ?? ""}
            targetLabel={t(m.diffAfterLabel, {
              version: targetVersionLabel,
            })}
          />
        )}
      </div>
    </ModalDialog>
  );
}
