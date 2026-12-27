import {
  Clock01Icon,
  RefreshIcon,
  RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { documentCommentsMessages } from "@/features/rooms/documents/document-comments.messages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentVersion } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { WikiRollbackConfirmDialog } from "./version-rollback-lingerx/wiki-rollback-confirm-dialog";
import { wikiRollbackMessages as rm } from "./version-rollback-lingerx/wiki-rollback.messages";
import type { WikiRollbackSettledOutcome } from "./version-rollback-lingerx/wiki-rollback-model";
import { WikiRollbackProvenanceBadge } from "./version-rollback-lingerx/wiki-rollback-provenance-badge";
import { extractWikiChangeLogEntries } from "./wiki-diff";
import { WikiMarkdownDiffView, type WikiDiffViewMode } from "./wiki-diff-view";
import { wikiLivingMessages as m } from "./wiki-living.messages";

function isValidDocumentVersion(
  entry: unknown,
): entry is TeamHubDocumentVersion {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }
  const id = (entry as { id?: unknown }).id;
  return typeof id === "string" && id.trim().length > 0;
}

function safeVersionNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function formatTimestamp(iso: unknown): string {
  if (typeof iso !== "string") return "";
  const trimmed = iso.trim();
  if (!trimmed) return "";
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(parsed);
}

function formatSizeBytes(bytes: unknown): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
}

function formatVersionAuthor(
  createdBy: unknown,
  fallbackLabel: string,
): string {
  if (
    createdBy !== null &&
    typeof createdBy === "object" &&
    "display_name" in createdBy
  ) {
    const displayName = (createdBy as { display_name?: unknown }).display_name;
    if (typeof displayName === "string" && displayName.trim().length > 0) {
      return displayName.trim();
    }
  }
  return fallbackLabel;
}

function versionLabel(
  version: TeamHubDocumentVersion,
  t: ReturnType<typeof useT>,
): string {
  if (
    typeof version.version_number === "number" &&
    Number.isFinite(version.version_number)
  ) {
    return t(m.versionNumber, { version: version.version_number });
  }
  return "\u2014";
}

/**
 * Interactive Evolution Timeline & Markdown Diff drawer for a Wiki page.
 * Reads TeamHub's retained document versions (`wiki_version_retention.go`) and
 * lets the user compare any two versions side-by-side or inline.
 */
export function WikiEvolutionTimeline({
  canRestore = false,
  documentId,
  tenantId,
  title,
  onClose,
  onRollbackSettled,
}: {
  canRestore?: boolean;
  documentId: string;
  tenantId: string;
  title: string;
  onClose: () => void;
  onRollbackSettled?: (outcome: WikiRollbackSettledOutcome) => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(null);
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [diffMode, setDiffMode] = useState<WikiDiffViewMode>("inline");
  const [rollbackTargetId, setRollbackTargetId] = useState<string | null>(null);

  const versionsQuery = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/documents/{documentId}/versions", {
          params: { path: { documentId }, query: { limit: 50 } },
        }),
      ),
    queryKey: ["teamhub", tenantId, "wiki-versions", documentId],
    staleTime: 30_000,
  });

  const versions = useMemo(() => {
    const rawItems: unknown = versionsQuery.data?.items;
    if (!Array.isArray(rawItems)) return [];
    const seenIds = new Set<string>();
    const sanitized: TeamHubDocumentVersion[] = [];
    for (const entry of rawItems) {
      if (!isValidDocumentVersion(entry) || seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      sanitized.push(entry);
    }
    return sanitized.sort(
      (left, right) =>
        safeVersionNumber(right.version_number) -
        safeVersionNumber(left.version_number),
    );
  }, [versionsQuery.data?.items]);

  const latestVersion = versions[0];
  const previousVersion = versions[1];

  const effectiveTargetId =
    selectedTargetId && versions.some((item) => item.id === selectedTargetId)
      ? selectedTargetId
      : (latestVersion?.id ?? "");
  const effectiveBaseId =
    selectedBaseId && versions.some((item) => item.id === selectedBaseId)
      ? selectedBaseId
      : (previousVersion?.id ?? latestVersion?.id ?? "");

  const baseVersion = versions.find((item) => item.id === effectiveBaseId);
  const targetVersion = versions.find((item) => item.id === effectiveTargetId);
  const rollbackTarget =
    versions.find((item) => item.id === rollbackTargetId) ?? null;

  const baseContentQuery = useQuery({
    enabled: Boolean(effectiveBaseId),
    queryFn: async () =>
      (await client.downloadDocumentVersion(effectiveBaseId)).blob.text(),
    queryKey: ["teamhub", tenantId, "wiki-version-content", effectiveBaseId],
    staleTime: Infinity,
  });

  const targetContentQuery = useQuery({
    enabled: Boolean(effectiveTargetId),
    queryFn: async () =>
      (await client.downloadDocumentVersion(effectiveTargetId)).blob.text(),
    queryKey: ["teamhub", tenantId, "wiki-version-content", effectiveTargetId],
    staleTime: Infinity,
  });

  const changeLogEntries = useMemo(
    () =>
      targetContentQuery.data
        ? extractWikiChangeLogEntries(targetContentQuery.data)
        : [],
    [targetContentQuery.data],
  );

  const loadingDiff =
    baseContentQuery.isPending || targetContentQuery.isPending;
  const diffError = baseContentQuery.error ?? targetContentQuery.error;

  return (
    <ModalDialog
      closeOnBackdrop
      description={
        <span>
          {title} &middot; {t(m.evolutionTimelineDescription)}
        </span>
      }
      footer={
        <Button
          data-voice-close
          onClick={onClose}
          size="compact"
          tone="secondary"
        >
          {t(commonMessages.close)}
        </Button>
      }
      onClose={onClose}
      size="xl"
      title={t(m.evolutionTimelineTitle)}
    >
      <div className="flex max-h-[70vh] min-h-[20rem] flex-col gap-4 overflow-hidden px-5 pt-1 pb-2">
        {versionsQuery.isPending ? (
          <div className="flex flex-1 items-center justify-center gap-2 py-12 text-sm text-app-muted">
            <Spinner size={16} />
            <span>{t(m.loadingVersions)}</span>
          </div>
        ) : versionsQuery.error ? (
          <div
            className="flex flex-col items-start gap-3 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-danger-hover)] p-4"
            role="alert"
          >
            <p className="text-sm text-app-danger">
              {versionsQuery.error instanceof Error &&
              versionsQuery.error.message
                ? versionsQuery.error.message
                : t(m.versionsUnavailable)}
            </p>
            <Button
              onClick={() => void versionsQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : versions.length === 0 ? (
          <div className="rounded-lg border border-border bg-app-surface px-4 py-8 text-center text-sm text-app-muted">
            {t(m.noVersions)}
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-hidden md:grid-cols-[15rem_minmax(0,1fr)]">
            {/* Chronological timeline rail */}
            <aside
              aria-label={t(m.evolutionTimelineTitle)}
              className="flex min-h-0 flex-col gap-2 overflow-y-auto border-b border-border pb-3 md:border-r md:border-b-0 md:pr-3 md:pb-0"
            >
              <div className="flex items-center justify-between text-xs font-medium text-app-muted">
                <span>
                  {t(m.retainedVersionCount, { count: versions.length })}
                </span>
              </div>
              <ol className="flex flex-col gap-1.5">
                {versions.map((version, index) => {
                  const isLatest = index === 0;
                  const isBase = version.id === effectiveBaseId;
                  const isTarget = version.id === effectiveTargetId;
                  const timestamp = formatTimestamp(version.created_at);
                  const authorName = formatVersionAuthor(
                    version.created_by,
                    t(documentCommentsMessages.unknownAuthor),
                  );
                  const sizeLabel = formatSizeBytes(version.size_bytes);
                  return (
                    <li
                      className={`rounded-lg border transition-colors ${
                        isBase || isTarget
                          ? "border-primary/40 bg-secondary/70 text-foreground"
                          : "border-transparent bg-transparent text-app-ink hover:bg-accent"
                      }`}
                      key={version.id}
                    >
                      <button
                        className="flex w-full flex-col items-start gap-1 px-2.5 py-2 text-left"
                        onClick={() => {
                          if (
                            latestVersion &&
                            version.id !== latestVersion.id
                          ) {
                            setSelectedBaseId(version.id);
                            setSelectedTargetId(latestVersion.id);
                          } else if (previousVersion) {
                            setSelectedBaseId(previousVersion.id);
                            setSelectedTargetId(version.id);
                          }
                        }}
                        type="button"
                      >
                        <div className="flex w-full flex-wrap items-center justify-between gap-1.5">
                          <span className="inline-flex items-center gap-1 text-xs font-semibold tabular-nums">
                            <Icon icon={Clock01Icon} size={13} />
                            {versionLabel(version, t)}
                          </span>
                          <div className="flex flex-wrap items-center gap-1">
                            {isLatest ? (
                              <span className="rounded-full bg-[var(--app-status-success-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-success-text)]">
                                {t(m.latestBadge)}
                              </span>
                            ) : null}
                            {versions.length > 1 && isBase && !isTarget ? (
                              <span className="rounded-full bg-[var(--app-status-neutral-surface)] px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                                {t(m.baseVersionLabel)}
                              </span>
                            ) : null}
                            <WikiRollbackProvenanceBadge
                              sourceInvocationId={version.source_invocation_id}
                            />
                          </div>
                        </div>
                        {timestamp ? (
                          <span className="text-[11px] text-app-muted">
                            {timestamp}
                          </span>
                        ) : null}
                        <span className="text-[11px] text-app-muted">
                          {sizeLabel ? (
                            <>
                              {authorName} &middot; {sizeLabel}
                            </>
                          ) : (
                            authorName
                          )}
                        </span>
                      </button>
                      {canRestore && !isLatest ? (
                        <div className="flex justify-end px-2.5 pb-2">
                          <Button
                            onClick={() => setRollbackTargetId(version.id)}
                            size="compact"
                            tone="secondary"
                          >
                            <Icon icon={RotateLeft01Icon} size={12} />
                            {t(rm.restoreThisVersion)}
                          </Button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>

              {/* Change Log entries extracted from the target version */}
              <div className="mt-2 border-t border-border pt-2.5">
                <h3 className="mb-1.5 text-xs font-semibold text-foreground">
                  {t(m.changeLogHeading)}
                </h3>
                {changeLogEntries.length > 0 ? (
                  <ul className="space-y-1.5 text-xs text-app-muted">
                    {changeLogEntries.slice(0, 6).map((entry, idx) => (
                      <li
                        className="leading-relaxed"
                        key={`${entry.date ?? "undated"}-${idx}`}
                      >
                        {entry.date ? (
                          <span className="mr-1.5 font-mono text-[11px] text-foreground">
                            {entry.date}
                          </span>
                        ) : null}
                        <span>{entry.summary}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-app-muted">
                    {t(m.noChangeLogEntries)}
                  </p>
                )}
              </div>
            </aside>

            {/* Right panel: Version selectors + Diff view */}
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
              {versions.length === 1 ? (
                <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
                  <p className="rounded-lg border border-border bg-[var(--app-status-neutral-surface)] px-3 py-2 text-xs text-app-muted">
                    {t(m.singleVersionNotice)}
                  </p>
                  {targetContentQuery.isPending ? (
                    <div className="flex items-center gap-2 py-8 text-sm text-app-muted">
                      <Spinner size={16} />
                      <span>{t(m.loadingVersionDiff)}</span>
                    </div>
                  ) : targetContentQuery.error ? (
                    <p className="text-sm text-app-danger" role="alert">
                      {t(m.versionContentUnavailable)}
                    </p>
                  ) : (
                    <pre className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-app-surface p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-app-ink">
                      {targetContentQuery.data ?? ""}
                    </pre>
                  )}
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-app-muted">
                        {t(m.baseVersionLabel)}
                      </span>
                      <Select
                        aria-label={t(m.selectBaseVersion)}
                        onValueChange={setSelectedBaseId}
                        value={effectiveBaseId}
                        variant="pill"
                      >
                        {versions.map((version) => {
                          const timestamp = formatTimestamp(version.created_at);
                          return (
                            <SelectItem key={version.id} value={version.id}>
                              {timestamp
                                ? `${versionLabel(version, t)} · ${timestamp}`
                                : versionLabel(version, t)}
                            </SelectItem>
                          );
                        })}
                      </Select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-app-muted">
                        {t(m.targetVersionLabel)}
                      </span>
                      <Select
                        aria-label={t(m.selectTargetVersion)}
                        onValueChange={setSelectedTargetId}
                        value={effectiveTargetId}
                        variant="pill"
                      >
                        {versions.map((version) => {
                          const timestamp = formatTimestamp(version.created_at);
                          return (
                            <SelectItem key={version.id} value={version.id}>
                              {timestamp
                                ? `${versionLabel(version, t)} · ${timestamp}`
                                : versionLabel(version, t)}
                            </SelectItem>
                          );
                        })}
                      </Select>
                    </div>
                  </div>

                  {loadingDiff ? (
                    <div className="flex flex-1 items-center justify-center gap-2 py-12 text-sm text-app-muted">
                      <Spinner size={16} />
                      <span>{t(m.loadingVersionDiff)}</span>
                    </div>
                  ) : diffError ? (
                    <div
                      className="flex flex-col items-start gap-2 rounded-lg border border-[var(--app-danger-border)] bg-[var(--app-danger-hover)] p-3"
                      role="alert"
                    >
                      <p className="text-sm text-app-danger">
                        {t(m.versionContentUnavailable)}
                      </p>
                      <Button
                        onClick={() => {
                          void baseContentQuery.refetch();
                          void targetContentQuery.refetch();
                        }}
                        size="compact"
                        tone="secondary"
                      >
                        {t(commonMessages.retry)}
                      </Button>
                    </div>
                  ) : (
                    <WikiMarkdownDiffView
                      after={targetContentQuery.data ?? ""}
                      baseLabel={
                        baseVersion
                          ? versionLabel(baseVersion, t)
                          : effectiveBaseId
                      }
                      before={baseContentQuery.data ?? ""}
                      mode={diffMode}
                      onModeChange={setDiffMode}
                      targetLabel={
                        targetVersion
                          ? versionLabel(targetVersion, t)
                          : effectiveTargetId
                      }
                    />
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
      {rollbackTarget && latestVersion ? (
        <WikiRollbackConfirmDialog
          currentVersion={latestVersion}
          documentId={documentId}
          onClose={() => setRollbackTargetId(null)}
          onRefreshVersions={() => versionsQuery.refetch()}
          onSettled={(outcome) => {
            setRollbackTargetId(null);
            onRollbackSettled?.(outcome);
          }}
          targetVersion={rollbackTarget}
          tenantId={tenantId}
        />
      ) : null}
    </ModalDialog>
  );
}
