import {
  Alert02Icon,
  InformationCircleIcon,
  RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  buildSplitDiffRows,
  computeArtifactDiff,
  type ArtifactDiffHunk,
  type ArtifactDiffLine,
  type ArtifactDiffResult,
} from "./artifact-diff";
import { artifactDiffExportMessages as m } from "./artifact-diff-export.messages";

export type ArtifactDiffLayout = "unified" | "split";

export interface ArtifactDiffViewProps {
  readonly client: TeamHubClient;
  readonly documentId: string;
  readonly fullDocument?: TeamHubDocument;
  readonly currentVersion: TeamHubDocumentVersion;
  readonly currentText?: string;
  readonly initialBaselineVersionNumber?: number | null;
  readonly canRestore: boolean;
  readonly onVersionRestored?: (
    version: TeamHubDocumentVersion,
    restoredText: string,
  ) => void;
}

function lineMarker(kind: ArtifactDiffLine["kind"]): string {
  if (kind === "insert") return "+";
  if (kind === "delete") return "-";
  return " ";
}

function unifiedLineClassName(kind: ArtifactDiffLine["kind"]): string {
  if (kind === "insert") {
    return "bg-emerald-500/12 text-emerald-950 dark:bg-emerald-500/16 dark:text-emerald-200";
  }
  if (kind === "delete") {
    return "bg-red-500/12 text-red-950 dark:bg-red-500/16 dark:text-red-200";
  }
  return "text-app-body";
}

function splitCellClassName(line: ArtifactDiffLine | null): string {
  if (!line) {
    return "bg-muted/40 text-app-subtle";
  }
  if (line.kind === "insert") {
    return "bg-emerald-500/12 text-emerald-950 dark:bg-emerald-500/16 dark:text-emerald-200";
  }
  if (line.kind === "delete") {
    return "bg-red-500/12 text-red-950 dark:bg-red-500/16 dark:text-red-200";
  }
  return "text-app-body";
}

function isValidDocumentVersion(
  entry: unknown,
): entry is TeamHubDocumentVersion {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.trim().length > 0 &&
    typeof record.version_number === "number" &&
    Number.isFinite(record.version_number)
  );
}

function normalizeDocumentVersions(raw: unknown): TeamHubDocumentVersion[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isValidDocumentVersion);
}

function useArtifactDiffData({
  client,
  currentText,
  currentVersion,
  documentId,
  initialBaselineVersionNumber,
  selectedBaselineId,
}: {
  readonly client: TeamHubClient;
  readonly currentText?: string;
  readonly currentVersion: TeamHubDocumentVersion;
  readonly documentId: string;
  readonly initialBaselineVersionNumber?: number | null;
  readonly selectedBaselineId: string | null;
}) {
  const [versionsState, setVersionsState] = useState<{
    readonly status: "loading" | "ready" | "error";
    readonly items: readonly TeamHubDocumentVersion[];
  }>({ items: [], status: "loading" });
  const [textCache, setTextCache] = useState<Record<string, string>>({});
  const [bodyError, setBodyError] = useState(false);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setVersionsState({ items: [], status: "loading" });

    void teamHubData(
      client.api.GET("/v0/documents/{documentId}/versions", {
        params: { path: { documentId }, query: { limit: 50 } },
        signal: controller.signal,
      }),
    )
      .then((response) => {
        if (!active || controller.signal.aborted) return;
        const sorted = normalizeDocumentVersions(response?.items).sort(
          (left, right) => right.version_number - left.version_number,
        );
        setVersionsState({ items: sorted, status: "ready" });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        setVersionsState({ items: [], status: "error" });
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [client, documentId, currentVersion.id]);

  const comparableVersions = useMemo(
    () =>
      versionsState.items.filter((version) => version.id !== currentVersion.id),
    [currentVersion.id, versionsState.items],
  );

  const defaultBaselineVersion = useMemo(() => {
    if (comparableVersions.length === 0) return null;
    if (
      initialBaselineVersionNumber !== null &&
      initialBaselineVersionNumber !== undefined
    ) {
      const exact = comparableVersions.find(
        (version) => version.version_number === initialBaselineVersionNumber,
      );
      if (exact) return exact;
    }
    const previous = comparableVersions.find(
      (version) => version.version_number < currentVersion.version_number,
    );
    return previous ?? comparableVersions[0] ?? null;
  }, [
    comparableVersions,
    currentVersion.version_number,
    initialBaselineVersionNumber,
  ]);

  const activeBaselineVersion = useMemo(() => {
    if (selectedBaselineId) {
      const picked = comparableVersions.find(
        (version) => version.id === selectedBaselineId,
      );
      if (picked) return picked;
    }
    return defaultBaselineVersion;
  }, [comparableVersions, defaultBaselineVersion, selectedBaselineId]);

  const activeBaselineId = activeBaselineVersion?.id;
  const cachedBaselineText = activeBaselineId
    ? textCache[activeBaselineId]
    : undefined;
  const cachedCurrentText =
    currentText !== undefined ? currentText : textCache[currentVersion.id];

  useEffect(() => {
    const missingIds: string[] = [];
    if (activeBaselineId && textCache[activeBaselineId] === undefined) {
      missingIds.push(activeBaselineId);
    }
    if (
      currentText === undefined &&
      textCache[currentVersion.id] === undefined
    ) {
      missingIds.push(currentVersion.id);
    }
    if (missingIds.length === 0) return;

    let active = true;
    const controller = new AbortController();
    setBodyError(false);

    void Promise.all(
      missingIds.map(async (versionId) => {
        const downloaded = await client.downloadDocumentVersion(versionId, {
          signal: controller.signal,
        });
        return [versionId, await downloaded.blob.text()] as const;
      }),
    )
      .then((entries) => {
        if (!active || controller.signal.aborted) return;
        setTextCache((previous) => {
          const next = { ...previous };
          for (const [id, text] of entries) {
            next[id] = text;
          }
          return next;
        });
      })
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        setBodyError(true);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [activeBaselineId, client, currentText, currentVersion.id, textCache]);

  const diff = useMemo(() => {
    if (cachedBaselineText === undefined || cachedCurrentText === undefined) {
      return null;
    }
    return computeArtifactDiff(cachedBaselineText, cachedCurrentText);
  }, [cachedBaselineText, cachedCurrentText]);

  return {
    activeBaselineVersion,
    bodyError,
    comparableVersions,
    diff,
    isLoadingBodies:
      !bodyError &&
      (cachedBaselineText === undefined || cachedCurrentText === undefined),
    latestVersionInList: versionsState.items[0],
    status: versionsState.status,
  };
}

/**
 * In-place Before / After comparison view with Unified and Side-by-Side modes,
 * historical baseline version picker, and lossless one-click version restore
 * (creates a new latest version preserving all intermediate history).
 *
 * Security invariant: renders all artifact text strictly as React text nodes
 * (never `dangerouslySetInnerHTML`).
 */
export function ArtifactDiffView({
  canRestore,
  client,
  currentText,
  currentVersion,
  documentId,
  fullDocument,
  initialBaselineVersionNumber,
  onVersionRestored,
}: ArtifactDiffViewProps) {
  const t = useT();
  const [layout, setLayout] = useState<ArtifactDiffLayout>("unified");
  const [selectedBaselineScope, setSelectedBaselineScope] = useState<{
    readonly key: string;
    readonly id: string | null;
  }>({ id: null, key: "" });
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Synchronous in-flight guard blocks back-to-back clicks before React re-renders.
  const restoringRef = useRef(false);
  const restoreAttemptRef = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | null>(null);

  const scopeKey = `${documentId}:${currentVersion.id}`;
  const selectedBaselineId =
    selectedBaselineScope.key === scopeKey ? selectedBaselineScope.id : null;

  const {
    activeBaselineVersion,
    bodyError,
    comparableVersions,
    diff,
    isLoadingBodies,
    latestVersionInList,
    status,
  } = useArtifactDiffData({
    client,
    currentText,
    currentVersion,
    documentId,
    initialBaselineVersionNumber,
    selectedBaselineId,
  });

  const expectedCurrentVersionId =
    fullDocument?.current_version?.id ??
    latestVersionInList?.id ??
    currentVersion.id;

  const handleRestoreBaseline = async () => {
    if (!activeBaselineVersion || !canRestore || restoringRef.current) {
      return;
    }
    restoringRef.current = true;
    setRestoring(true);
    setRestoreError(null);
    const attemptKey = `${documentId}:${activeBaselineVersion.id}:${expectedCurrentVersionId}`;
    const idempotencyKey =
      restoreAttemptRef.current?.key === attemptKey
        ? restoreAttemptRef.current.idempotencyKey
        : createTeamHubIdempotencyKey();
    restoreAttemptRef.current = { idempotencyKey, key: attemptKey };
    try {
      const downloaded = await client.downloadDocumentVersion(
        activeBaselineVersion.id,
      );
      const restoredText = await downloaded.blob.text();
      const restoreFilename =
        currentVersion.filename ||
        activeBaselineVersion.filename ||
        fullDocument?.title ||
        "document.md";
      const restoreMediaType =
        activeBaselineVersion.media_type ||
        currentVersion.media_type ||
        downloaded.mediaType ||
        "text/plain";
      const file = new File([downloaded.blob], restoreFilename, {
        type: restoreMediaType,
      });
      const representationFormat =
        fullDocument?.format ??
        fullDocument?.representation_format ??
        "markdown";

      const restoredVersion = await client.uploadDocumentVersion(
        documentId,
        {
          expectedCurrentVersionId,
          file,
          representationFormat,
        },
        idempotencyKey,
      );

      restoreAttemptRef.current = null;
      showToast({
        message: translate(m.restoreSuccess, {
          from: activeBaselineVersion.version_number,
          to: restoredVersion.version_number,
        }),
        tone: "success",
      });
      onVersionRestored?.(restoredVersion, restoredText);
    } catch (error) {
      if (
        error instanceof TeamHubError &&
        (error.status === 409 || error.code === "VERSION_CONFLICT")
      ) {
        restoreAttemptRef.current = null;
        setRestoreError(translate(m.restoreConflict));
      } else {
        setRestoreError(translate(m.restoreFailed));
      }
    } finally {
      restoringRef.current = false;
      setRestoring(false);
    }
  };

  if (status === "loading") {
    return (
      <div
        className="flex h-full items-center justify-center gap-2 p-6 text-sm text-app-muted"
        data-testid="artifact-diff-loading"
        role="status"
      >
        <Spinner size={16} />
        <span>{t(m.loadingComparison)}</span>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-app-danger"
        role="alert"
      >
        <Icon icon={Alert02Icon} size={18} />
        <p>{t(m.comparisonLoadFailed)}</p>
      </div>
    );
  }

  if (!activeBaselineVersion) {
    return (
      <div
        className="flex h-full items-center justify-center p-6 text-center text-sm text-app-muted"
        data-testid="artifact-diff-empty"
      >
        <p>{t(m.noDifferences)}</p>
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-app-surface"
      data-testid="artifact-diff-view"
    >
      <ArtifactDiffToolbar
        activeBaselineVersion={activeBaselineVersion}
        canRestore={canRestore}
        comparableVersions={comparableVersions}
        currentVersion={currentVersion}
        diff={diff}
        documentId={documentId}
        layout={layout}
        onLayoutChange={setLayout}
        onRestore={() => void handleRestoreBaseline()}
        onSelectBaseline={(versionId) => {
          setRestoreError(null);
          setSelectedBaselineScope({ id: versionId, key: scopeKey });
        }}
        restoring={restoring}
      />

      {restoreError ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-destructive sm:px-4"
          data-testid="artifact-restore-error"
          role="alert"
        >
          <Icon icon={Alert02Icon} size={14} />
          <span>{restoreError}</span>
        </div>
      ) : null}

      {diff?.truncated ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-1.5 text-xs text-app-warning sm:px-4"
          data-testid="artifact-diff-truncated-notice"
          role="status"
        >
          <Icon className="shrink-0" icon={InformationCircleIcon} size={14} />
          <span>{t(m.largeDiffFallback)}</span>
        </div>
      ) : null}

      <div className="workspace-scrollbar min-h-0 flex-1 overflow-auto p-3 sm:p-4">
        {isLoadingBodies ? (
          <div
            className="flex h-full items-center justify-center gap-2 text-sm text-app-muted"
            role="status"
          >
            <Spinner size={16} />
            <span>{t(m.loadingComparison)}</span>
          </div>
        ) : bodyError ? (
          <div
            className="flex h-full items-center justify-center text-sm text-app-danger"
            role="alert"
          >
            {t(m.comparisonLoadFailed)}
          </div>
        ) : !diff || !diff.hasChanges ? (
          <div
            className="flex h-full items-center justify-center text-sm text-app-muted"
            data-testid="artifact-diff-no-changes"
          >
            {t(m.noDifferences)}
          </div>
        ) : layout === "unified" ? (
          <UnifiedDiffBody hunks={diff.hunks} />
        ) : (
          <SplitDiffBody
            afterVersion={currentVersion.version_number}
            beforeVersion={activeBaselineVersion.version_number}
            hunks={diff.hunks}
          />
        )}
      </div>
    </div>
  );
}

function ArtifactDiffToolbar({
  activeBaselineVersion,
  canRestore,
  comparableVersions,
  currentVersion,
  diff,
  documentId,
  layout,
  onLayoutChange,
  onRestore,
  onSelectBaseline,
  restoring,
}: {
  readonly activeBaselineVersion: TeamHubDocumentVersion;
  readonly canRestore: boolean;
  readonly comparableVersions: readonly TeamHubDocumentVersion[];
  readonly currentVersion: TeamHubDocumentVersion;
  readonly diff: ArtifactDiffResult | null;
  readonly documentId: string;
  readonly layout: ArtifactDiffLayout;
  readonly onLayoutChange: (next: ArtifactDiffLayout) => void;
  readonly onRestore: () => void;
  readonly onSelectBaseline: (versionId: string) => void;
  readonly restoring: boolean;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-surface-soft px-3 py-2 sm:px-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5 text-xs text-app-muted">
          <label htmlFor={`artifact-diff-baseline-${documentId}`}>
            {t(m.compareFromLabel)}
          </label>
          <div data-testid="artifact-diff-baseline-select">
            <Select
              aria-label={t(m.compareFromLabel)}
              className="h-7 rounded-md border border-app-border bg-app-surface px-2 text-xs font-medium text-app-ink"
              id={`artifact-diff-baseline-${documentId}`}
              onValueChange={onSelectBaseline}
              value={activeBaselineVersion.id}
              variant="subtle"
            >
              {comparableVersions.map((version) => (
                <SelectItem key={version.id} value={version.id}>
                  {t(m.versionOption, { version: version.version_number })}
                </SelectItem>
              ))}
            </Select>
          </div>
        </div>
        <span className="text-xs text-app-subtle">→</span>
        <span className="rounded-md bg-app-rail px-2 py-0.5 text-xs font-medium text-app-ink">
          {t(m.currentVersionOption, {
            version: currentVersion.version_number,
          })}
        </span>
        {diff ? (
          <span
            className="inline-flex items-center gap-1.5 text-xs tabular-nums"
            data-testid="artifact-diff-stats"
          >
            <span className="font-medium text-emerald-700 dark:text-emerald-300">
              +{diff.addedLines}
            </span>
            <span className="font-medium text-red-700 dark:text-red-300">
              -{diff.removedLines}
            </span>
            <span className="text-app-subtle">·</span>
            <span className="text-app-muted">
              {t(m.changedHunksCount, { count: diff.changedHunks })}
            </span>
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          aria-label={t(m.diffLayoutLabel)}
          className="inline-flex rounded-md border border-app-border bg-app-surface p-0.5"
          role="group"
        >
          <button
            aria-pressed={layout === "unified"}
            className={cn(
              "rounded-sm px-2 py-1 text-xs font-medium transition-colors",
              layout === "unified"
                ? "bg-app-selected text-app-ink"
                : "text-app-muted hover:text-app-ink",
            )}
            data-testid="artifact-diff-layout-unified"
            onClick={() => onLayoutChange("unified")}
            type="button"
          >
            {t(m.unifiedDiff)}
          </button>
          <button
            aria-pressed={layout === "split"}
            className={cn(
              "rounded-sm px-2 py-1 text-xs font-medium transition-colors",
              layout === "split"
                ? "bg-app-selected text-app-ink"
                : "text-app-muted hover:text-app-ink",
            )}
            data-testid="artifact-diff-layout-split"
            onClick={() => onLayoutChange("split")}
            type="button"
          >
            {t(m.splitDiff)}
          </button>
        </div>

        {canRestore ? (
          <Button
            data-testid="artifact-restore-version-btn"
            disabled={restoring}
            onClick={onRestore}
            size="compact"
            title={t(m.restoreVersionHint)}
            tone="secondary"
          >
            {restoring ? (
              <Spinner size={13} />
            ) : (
              <Icon icon={RotateLeft01Icon} size={13} />
            )}
            <span>
              {restoring ? t(m.restoringVersion) : t(m.restoreThisVersion)}
            </span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function UnifiedDiffBody({
  hunks,
}: {
  readonly hunks: readonly ArtifactDiffHunk[];
}) {
  return (
    <div
      className="space-y-3 font-mono text-[13px] leading-5"
      data-testid="artifact-diff-unified"
    >
      {hunks.map((hunk) => (
        <div
          className="overflow-x-auto rounded-lg border border-app-border bg-app-surface"
          key={hunk.index}
        >
          <div className="border-b border-app-border bg-app-surface-soft px-3 py-1 text-[11px] text-app-subtle tabular-nums">
            @@ -{hunk.beforeStart},{hunk.beforeCount} +{hunk.afterStart},
            {hunk.afterCount} @@
          </div>
          <div className="divide-y divide-transparent">
            {hunk.lines.map((line, idx) => (
              <div
                className={cn(
                  "grid grid-cols-[3rem_3rem_1.25rem_minmax(0,1fr)] items-baseline px-2 py-0.5",
                  unifiedLineClassName(line.kind),
                )}
                data-diff-kind={line.kind}
                key={`${hunk.index}-${idx}`}
              >
                <span className="select-none pr-2 text-right text-[11px] text-app-subtle tabular-nums">
                  {line.beforeLine ?? ""}
                </span>
                <span className="select-none pr-2 text-right text-[11px] text-app-subtle tabular-nums">
                  {line.afterLine ?? ""}
                </span>
                <span className="select-none font-semibold">
                  {lineMarker(line.kind)}
                </span>
                <code className="whitespace-pre-wrap break-words">
                  {line.text || " "}
                </code>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function SplitDiffBody({
  afterVersion,
  beforeVersion,
  hunks,
}: {
  readonly afterVersion: number;
  readonly beforeVersion: number;
  readonly hunks: readonly ArtifactDiffHunk[];
}) {
  const t = useT();
  return (
    <div
      className="space-y-3 font-mono text-[13px] leading-5"
      data-testid="artifact-diff-split"
    >
      {hunks.map((hunk) => {
        const rows = buildSplitDiffRows(hunk.lines);
        return (
          <div
            className="overflow-x-auto rounded-lg border border-app-border bg-app-surface"
            key={hunk.index}
          >
            <div className="grid grid-cols-2 border-b border-app-border bg-app-surface-soft text-[11px] font-sans font-medium text-app-muted">
              <div className="border-r border-app-border px-3 py-1.5">
                {t(m.beforeColumnHeader, { version: beforeVersion })}
              </div>
              <div className="px-3 py-1.5">
                {t(m.afterColumnHeader, { version: afterVersion })}
              </div>
            </div>
            <div>
              {rows.map((row, idx) => (
                <div
                  className="grid grid-cols-2"
                  key={`${hunk.index}-row-${idx}`}
                >
                  <div
                    className={cn(
                      "grid grid-cols-[2.75rem_1rem_minmax(0,1fr)] items-baseline border-r border-app-border px-2 py-0.5",
                      splitCellClassName(row.before),
                    )}
                    data-diff-kind={row.before?.kind ?? "empty"}
                  >
                    <span className="select-none pr-2 text-right text-[11px] text-app-subtle tabular-nums">
                      {row.before?.beforeLine ?? ""}
                    </span>
                    <span className="select-none font-semibold">
                      {row.before ? lineMarker(row.before.kind) : ""}
                    </span>
                    <code className="whitespace-pre-wrap break-words">
                      {row.before ? row.before.text || " " : ""}
                    </code>
                  </div>
                  <div
                    className={cn(
                      "grid grid-cols-[2.75rem_1rem_minmax(0,1fr)] items-baseline px-2 py-0.5",
                      splitCellClassName(row.after),
                    )}
                    data-diff-kind={row.after?.kind ?? "empty"}
                  >
                    <span className="select-none pr-2 text-right text-[11px] text-app-subtle tabular-nums">
                      {row.after?.afterLine ?? ""}
                    </span>
                    <span className="select-none font-semibold">
                      {row.after ? lineMarker(row.after.kind) : ""}
                    </span>
                    <code className="whitespace-pre-wrap break-words">
                      {row.after ? row.after.text || " " : ""}
                    </code>
                  </div>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
