import {
  Alert02Icon,
  Cancel01Icon,
  RefreshIcon,
  RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { documentQueryKey } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import {
  useWikiVersionRollback,
  wikiDocumentVersionsQueryKey,
} from "./use-wiki-version-rollback";
import { WikiMarkdownDiffView } from "./wiki-markdown-diff-view";
import { wikiRollbackMessages as m } from "./wiki-rollback.messages";
import {
  classifyWikiRollbackConflict,
  parseRollbackProvenance,
  shortContentDigest,
  type WikiRollbackSettledOutcome,
  type WikiRollbackViewMode,
} from "./wiki-rollback-model";

const versionDateFormat: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};

export interface WikiVersionTimelineDialogProps {
  canRestore?: boolean;
  client: TeamHubClient;
  document: TeamHubDocument;
  initialViewMode?: WikiRollbackViewMode;
  onClose: () => void;
  onRollbackSettled: (outcome: WikiRollbackSettledOutcome) => void;
  tenantId: string;
}

/**
 * Evolution Timeline for Personal Knowledge Base (Wiki) documents. Lists
 * immutable versions with rollback provenance badges, Everyday/Engineering
 * copy modes, and a diff-verified lossless restore flow with 409 conflict
 * recovery.
 */
export function WikiVersionTimelineDialog({
  canRestore,
  client,
  document,
  initialViewMode = "everyday",
  onClose,
  onRollbackSettled,
  tenantId,
}: WikiVersionTimelineDialogProps) {
  const { language, t } = useTranslation();
  const queryClient = useQueryClient();
  const [viewMode, setViewMode] =
    useState<WikiRollbackViewMode>(initialViewMode);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(
    null,
  );
  const [confirmTargetId, setConfirmTargetId] = useState<string | null>(null);
  const [refreshingConflict, setRefreshingConflict] = useState(false);

  const versionsQuery = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/documents/{documentId}/versions", {
          params: { path: { documentId: document.id }, query: { limit: 50 } },
        }),
      ),
    queryKey: wikiDocumentVersionsQueryKey(document.id),
  });

  const versions = versionsQuery.data?.items ?? [];
  // Versions return newest-first (version_number DESC), so versions[0] reflects
  // a freshly refetched head even before parent document props re-render.
  const currentVersion =
    versions[0] ??
    versions.find((version) => version.id === document.current_version?.id);
  const selectedVersion =
    versions.find((version) => version.id === selectedVersionId) ??
    currentVersion;
  const confirmTarget =
    versions.find((version) => version.id === confirmTargetId) ?? null;

  const isWikiPage = document.from.some(
    (source) => source.binding_kind === "wiki_page",
  );
  // Active Personal Wiki pages have read=true, write=false (collaborative editor
  // is locked); the owner Human still has lossless rollback access unless a
  // caller explicitly disables it.
  const restoreAllowed =
    canRestore ??
    (document.status === "active" &&
      (document.capabilities.write ||
        (isWikiPage && document.capabilities.read)));

  const currentContentQuery = useWikiVersionMarkdown(
    client,
    currentVersion?.id,
  );
  const selectedContentQuery = useWikiVersionMarkdown(
    client,
    selectedVersion?.id,
  );
  const confirmTargetContentQuery = useWikiVersionMarkdown(
    client,
    confirmTarget?.id,
  );

  const rollback = useWikiVersionRollback({
    client,
    tenantId,
    documentId: document.id,
  });

  function openConfirm(version: TeamHubDocumentVersion) {
    rollback.reset();
    rollback.resetAttemptKey();
    setSelectedVersionId(version.id);
    setConfirmTargetId(version.id);
  }

  function closeConfirm() {
    rollback.reset();
    setConfirmTargetId(null);
  }

  async function handleConfirmRestore() {
    if (!confirmTarget || !currentVersion) return;
    try {
      const result = await rollback.mutateAsync({
        targetVersionId: confirmTarget.id,
        expectedCurrentVersionId: currentVersion.id,
      });
      setConfirmTargetId(null);
      onClose();
      onRollbackSettled({
        status: result.status,
        previousVersionId: currentVersion.id,
        previousVersionNumber: currentVersion.version_number,
        restoredFromVersionId: result.restored_from_version_id,
        restoredFromVersionNumber: result.restored_from_version_number,
        newVersionId: result.version.id,
        newVersionNumber: result.version.version_number,
        wikiRevisionId: result.wiki_revision_id,
      });
    } catch {
      // Handled inline inside the confirmation dialog via rollback.error.
    }
  }

  async function handleRefreshAndRecompare() {
    setRefreshingConflict(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: documentQueryKey(tenantId, document.id),
        }),
        versionsQuery.refetch(),
        currentContentQuery.refetch(),
        confirmTargetContentQuery.refetch(),
      ]);
      rollback.reset();
      rollback.resetAttemptKey();
    } finally {
      setRefreshingConflict(false);
    }
  }

  const conflict = classifyWikiRollbackConflict(rollback.error);

  return (
    <>
      <ModalDialog
        ariaLabel={t(m.timelineTitle)}
        className="fixed inset-0 z-50 m-0 max-h-none max-w-none overflow-hidden border-0 bg-popover p-0 shadow-lg backdrop:bg-[var(--app-overlay)] backdrop:backdrop-blur-sm sm:inset-0 sm:m-auto sm:h-[min(660px,84dvh)] sm:w-[calc(100%-2.5rem)] sm:max-w-4xl sm:rounded-[var(--app-modal-radius)]"
        onClose={onClose}
      >
        <div className="flex h-full min-h-0 flex-col">
          <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-app-border px-4 py-3">
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-sm font-semibold text-app-ink">
                {t(m.timelineTitle)}
              </h2>
              <p className="mt-0.5 text-xs text-app-muted">
                {viewMode === "engineering"
                  ? t(m.timelineDescriptionEngineering)
                  : t(m.timelineDescriptionEveryday)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <div
                aria-label={t(m.viewModeLabel)}
                className="inline-flex rounded-lg border border-app-border bg-app-sidebar/60 p-0.5 text-xs"
                role="group"
              >
                <button
                  aria-pressed={viewMode === "everyday"}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    viewMode === "everyday"
                      ? "bg-app-surface text-app-ink shadow-xs"
                      : "text-app-muted hover:text-app-ink"
                  }`}
                  onClick={() => setViewMode("everyday")}
                  type="button"
                >
                  {t(m.everydayMode)}
                </button>
                <button
                  aria-pressed={viewMode === "engineering"}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    viewMode === "engineering"
                      ? "bg-app-surface text-app-ink shadow-xs"
                      : "text-app-muted hover:text-app-ink"
                  }`}
                  onClick={() => setViewMode("engineering")}
                  type="button"
                >
                  {t(m.engineeringMode)}
                </button>
              </div>
              <Button
                aria-label={t(m.closeTimeline)}
                data-voice-close
                onClick={onClose}
                size="icon"
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={16} />
              </Button>
            </div>
          </header>

          <div className="min-h-0 flex-1 overflow-hidden">
            <div className="grid h-full min-h-0 grid-cols-1 sm:grid-cols-[280px_minmax(0,1fr)]">
              <aside className="workspace-scrollbar max-h-60 min-h-0 overflow-y-auto border-b border-app-border p-3 sm:max-h-none sm:border-r sm:border-b-0">
                <WikiVersionList
                  canRestore={restoreAllowed}
                  currentVersionId={currentVersion?.id}
                  error={versionsQuery.error}
                  items={versions}
                  language={language}
                  onRequestRestore={openConfirm}
                  onSelect={setSelectedVersionId}
                  pending={versionsQuery.isPending}
                  selectedId={selectedVersion?.id}
                  viewMode={viewMode}
                />
              </aside>

              <section className="flex min-h-0 min-w-0 flex-col">
                {selectedVersion ? (
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border px-4 py-2.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-app-ink">
                          {t(m.versionNumber, {
                            version: String(selectedVersion.version_number),
                          })}
                        </span>
                        {selectedVersion.id === currentVersion?.id ? (
                          <span className="rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-success-text)]">
                            {t(m.currentBadge)}
                          </span>
                        ) : null}
                        <RollbackProvenanceBadge
                          sourceInvocationId={
                            selectedVersion.source_invocation_id
                          }
                        />
                      </div>
                      <p className="mt-0.5 truncate text-xs text-app-muted">
                        {formatDateTime(
                          selectedVersion.created_at,
                          versionDateFormat,
                          formatLocale(language),
                        )}{" "}
                        · {selectedVersion.created_by.display_name}
                      </p>
                    </div>
                    {restoreAllowed &&
                    currentVersion &&
                    selectedVersion.id !== currentVersion.id ? (
                      <Button
                        onClick={() => openConfirm(selectedVersion)}
                        size="compact"
                        tone="primary"
                      >
                        <Icon icon={RotateLeft01Icon} size={13} />
                        {t(m.restoreThisVersion)}
                      </Button>
                    ) : null}
                  </div>
                ) : null}

                {selectedVersion && viewMode === "engineering" ? (
                  <dl className="grid shrink-0 grid-cols-2 gap-x-4 gap-y-1 border-b border-app-border bg-app-sidebar/40 px-4 py-2 font-mono text-[11px] text-app-muted sm:grid-cols-3">
                    <div className="min-w-0">
                      <dt className="font-sans text-[10px] uppercase tracking-wide opacity-75">
                        {t(m.engineeringVersionId)}
                      </dt>
                      <dd className="truncate text-app-ink">
                        {selectedVersion.id}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="font-sans text-[10px] uppercase tracking-wide opacity-75">
                        {t(m.engineeringContentHash)}
                      </dt>
                      <dd className="truncate text-app-ink">
                        {shortContentDigest(selectedVersion.sha256)}
                      </dd>
                    </div>
                    {selectedVersion.base_version_id ? (
                      <div className="min-w-0">
                        <dt className="font-sans text-[10px] uppercase tracking-wide opacity-75">
                          {t(m.engineeringBaseVersionId)}
                        </dt>
                        <dd className="truncate text-app-ink">
                          {selectedVersion.base_version_id}
                        </dd>
                      </div>
                    ) : null}
                    {selectedVersion.source_invocation_id ? (
                      <div className="min-w-0">
                        <dt className="font-sans text-[10px] uppercase tracking-wide opacity-75">
                          {t(m.engineeringSourceTag)}
                        </dt>
                        <dd className="truncate text-app-ink">
                          {selectedVersion.source_invocation_id}
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                ) : null}

                <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
                  {!selectedVersion ? (
                    <div className="flex h-full items-center justify-center text-sm text-app-muted">
                      {t(m.selectVersionHint)}
                    </div>
                  ) : selectedContentQuery.isPending ? (
                    <div
                      className="flex h-full items-center justify-center gap-2 text-sm text-app-muted"
                      role="status"
                    >
                      <Spinner size={16} />
                      {t(m.previewLoading)}
                    </div>
                  ) : selectedContentQuery.error ? (
                    <p
                      className="py-8 text-center text-sm text-app-danger"
                      role="alert"
                    >
                      {selectedContentQuery.error instanceof Error
                        ? selectedContentQuery.error.message
                        : t(m.previewLoadFailed)}
                    </p>
                  ) : selectedVersion.id !== currentVersion?.id &&
                    currentContentQuery.data !== undefined &&
                    selectedContentQuery.data !== undefined ? (
                    <WikiMarkdownDiffView
                      after={selectedContentQuery.data}
                      afterLabel={t(m.diffAfterLabel, {
                        version: String(selectedVersion.version_number),
                      })}
                      before={currentContentQuery.data}
                      beforeLabel={t(m.diffBeforeLabel, {
                        version: String(currentVersion?.version_number ?? ""),
                      })}
                      collapseContext
                    />
                  ) : selectedContentQuery.data ? (
                    <pre className="whitespace-pre-wrap break-words rounded-lg border border-app-border bg-app-surface p-4 font-sans text-sm leading-6 text-app-ink">
                      {selectedContentQuery.data}
                    </pre>
                  ) : (
                    <div className="flex h-full items-center justify-center text-sm text-app-muted">
                      {t(m.previewEmpty)}
                    </div>
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>
      </ModalDialog>

      {confirmTarget && currentVersion ? (
        <ModalDialog
          description={
            viewMode === "engineering"
              ? t(m.confirmDescriptionEngineering, {
                  version: String(confirmTarget.version_number),
                  expectedVersionId: currentVersion.id,
                })
              : t(m.confirmDescriptionEveryday)
          }
          footer={
            <>
              <Button
                disabled={rollback.isPending}
                onClick={closeConfirm}
                tone="secondary"
              >
                {t(m.cancelAction)}
              </Button>
              <Button
                disabled={
                  confirmTargetContentQuery.isPending ||
                  currentContentQuery.isPending ||
                  conflict !== null
                }
                loading={rollback.isPending}
                onClick={() => void handleConfirmRestore()}
                tone="primary"
              >
                <Icon icon={RotateLeft01Icon} size={14} />
                {rollback.isPending ? t(m.restoringAction) : t(m.confirmAction)}
              </Button>
            </>
          }
          onClose={closeConfirm}
          size="lg"
          title={t(m.confirmTitle, {
            version: String(confirmTarget.version_number),
          })}
        >
          <div className="flex flex-col gap-3">
            {conflict ? (
              <div
                className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-[var(--app-status-danger-surface)] p-3 text-xs text-[var(--app-status-danger-text)] sm:flex-row sm:items-center sm:justify-between"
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

            {currentContentQuery.isPending ||
            confirmTargetContentQuery.isPending ? (
              <div
                className="flex items-center justify-center gap-2 py-10 text-sm text-app-muted"
                role="status"
              >
                <Spinner size={16} />
                {t(m.previewLoading)}
              </div>
            ) : (
              <WikiMarkdownDiffView
                after={confirmTargetContentQuery.data ?? ""}
                afterLabel={t(m.diffAfterLabel, {
                  version: String(confirmTarget.version_number),
                })}
                before={currentContentQuery.data ?? ""}
                beforeLabel={t(m.diffBeforeLabel, {
                  version: String(currentVersion.version_number),
                })}
                collapseContext
              />
            )}
          </div>
        </ModalDialog>
      ) : null}
    </>
  );
}

function useWikiVersionMarkdown(
  client: TeamHubClient,
  versionId: string | undefined,
) {
  return useQuery({
    enabled: Boolean(versionId),
    queryFn: async () => {
      if (!versionId) return "";
      const { data } = await client.api.GET(
        "/v0/document-versions/{documentVersionId}/content",
        {
          params: { path: { documentVersionId: versionId } },
          parseAs: "text",
        },
      );
      return typeof data === "string" ? data : "";
    },
    queryKey: ["teamhub", "document-version", versionId, "markdown"],
  });
}

function RollbackProvenanceBadge({
  sourceInvocationId,
}: {
  sourceInvocationId?: string | null;
}) {
  const t = useT();
  const provenance = parseRollbackProvenance(sourceInvocationId);
  if (!provenance) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
      <Icon icon={RotateLeft01Icon} size={11} />
      {t(m.restoredFromBadge, {
        version: String(provenance.restoredFromVersionNumber),
      })}
    </span>
  );
}

function WikiVersionList({
  canRestore,
  currentVersionId,
  error,
  items,
  language,
  onRequestRestore,
  onSelect,
  pending,
  selectedId,
  viewMode,
}: {
  canRestore: boolean;
  currentVersionId?: string;
  error: Error | null;
  items: readonly TeamHubDocumentVersion[];
  language: "en" | "zh-CN";
  onRequestRestore: (version: TeamHubDocumentVersion) => void;
  onSelect: (id: string) => void;
  pending: boolean;
  selectedId?: string;
  viewMode: WikiRollbackViewMode;
}) {
  const t = useT();
  if (pending) {
    return (
      <p
        className="flex items-center justify-center gap-2 py-12 text-sm text-app-muted"
        role="status"
      >
        <Spinner size={16} />
        {t(m.loadingVersions)}
      </p>
    );
  }
  if (error) {
    return (
      <p className="py-10 text-center text-sm text-app-danger" role="alert">
        {error.message || t(m.versionsLoadFailed)}
      </p>
    );
  }
  if (items.length === 0) {
    return (
      <p className="py-12 text-center text-sm text-app-muted">
        {t(m.noVersions)}
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-1.5">
      {items.map((item) => {
        const isCurrent = item.id === currentVersionId;
        const isSelected = item.id === selectedId;
        return (
          <li
            className={`rounded-lg border transition-colors ${
              isSelected
                ? "border-app-border bg-accent/80"
                : "border-transparent hover:bg-muted/60"
            }`}
            key={item.id}
          >
            <div className="flex flex-col gap-2 p-2.5">
              <button
                aria-pressed={isSelected}
                className="flex w-full items-start gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSelect(item.id)}
                type="button"
              >
                <ActorAvatar
                  actorId={item.created_by.id}
                  kind={item.created_by.kind}
                  name={item.created_by.display_name}
                  size="xs"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <strong className="text-sm font-semibold text-app-ink">
                      {t(m.versionNumber, {
                        version: String(item.version_number),
                      })}
                    </strong>
                    {isCurrent ? (
                      <span className="rounded-full bg-[var(--app-status-success-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-success-text)]">
                        {t(m.currentBadge)}
                      </span>
                    ) : null}
                    <RollbackProvenanceBadge
                      sourceInvocationId={item.source_invocation_id}
                    />
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-app-muted">
                    {formatDateTime(
                      item.created_at,
                      versionDateFormat,
                      formatLocale(language),
                    )}
                  </span>
                  <span className="block truncate text-[11px] text-app-muted">
                    {item.created_by.display_name}
                  </span>
                  {viewMode === "engineering" ? (
                    <span className="mt-1 block truncate font-mono text-[10px] text-app-muted/85">
                      {item.id} · {shortContentDigest(item.sha256)}
                    </span>
                  ) : null}
                </span>
              </button>
              {canRestore && !isCurrent ? (
                <div className="flex justify-end">
                  <Button
                    onClick={() => onRequestRestore(item)}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={RotateLeft01Icon} size={12} />
                    {t(m.restoreThisVersion)}
                  </Button>
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
