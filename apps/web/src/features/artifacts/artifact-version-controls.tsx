import {
  Cancel01Icon,
  GitCompareIcon,
  Tick02Icon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubDocumentVersion } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { computeArtifactDiff } from "./artifact-diff";
import { artifactDiffExportMessages as m } from "./artifact-diff-export.messages";
import type { ArtifactDiffViewProps } from "./artifact-diff-view";

const LazyArtifactDiffView = lazy(async () => ({
  default: (await import("./artifact-diff-view")).ArtifactDiffView,
}));

async function fetchBaselineChangeCount(input: {
  readonly baselineVersionNumber: number;
  readonly client: TeamHubClient;
  readonly currentText?: string;
  readonly currentVersionId: string;
  readonly documentId: string;
  readonly signal: AbortSignal;
}): Promise<number | null> {
  const list = await teamHubData(
    input.client.api.GET("/v0/documents/{documentId}/versions", {
      params: { path: { documentId: input.documentId }, query: { limit: 50 } },
      signal: input.signal,
    }),
  );
  const items = Array.isArray(list?.items) ? list.items : [];
  const baseline = items.find(
    (item): item is TeamHubDocumentVersion =>
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0 &&
      typeof item.version_number === "number" &&
      Number.isFinite(item.version_number) &&
      item.version_number === input.baselineVersionNumber,
  );
  if (!baseline) return null;

  const [baselineDownload, resolvedCurrentText] = await Promise.all([
    input.client.downloadDocumentVersion(baseline.id, {
      signal: input.signal,
    }),
    input.currentText !== undefined
      ? Promise.resolve(input.currentText)
      : input.client
          .downloadDocumentVersion(input.currentVersionId, {
            signal: input.signal,
          })
          .then((res) => res.blob.text()),
  ]);
  const baselineText = await baselineDownload.blob.text();
  return computeArtifactDiff(baselineText, resolvedCurrentText).changedHunks;
}

/** Lazy-loaded wrapper for `ArtifactDiffView` so diff UI adds 0 B to initial JS. */
export function ArtifactDiffViewLoader(props: ArtifactDiffViewProps) {
  const t = useT();
  return (
    <Suspense
      fallback={
        <div
          className="flex h-full items-center justify-center gap-2 p-6 text-sm text-app-muted"
          role="status"
        >
          <Spinner size={16} />
          <span>{t(m.loadingComparison)}</span>
        </div>
      }
    >
      <LazyArtifactDiffView {...props} />
    </Suspense>
  );
}

/**
 * Compact header toggle between Preview and Before / After comparison mode.
 * Shown only when the artifact is diffable and has version history (> v1).
 */
export function ArtifactViewModeToggle({
  diffActive,
  onToggleDiff,
  compact = false,
}: {
  readonly diffActive: boolean;
  readonly onToggleDiff: (next: boolean) => void;
  readonly compact?: boolean;
}) {
  const t = useT();
  if (compact) {
    return (
      <button
        aria-label={t(diffActive ? m.previewMode : m.beforeAfterMode)}
        aria-pressed={diffActive}
        className={cn(
          "flex size-8 items-center justify-center rounded-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
          diffActive
            ? "bg-app-selected text-app-ink"
            : "text-app-muted hover:bg-app-hover hover:text-app-ink",
        )}
        data-testid="artifact-diff-toggle"
        onClick={() => onToggleDiff(!diffActive)}
        title={t(diffActive ? m.previewMode : m.beforeAfterMode)}
        type="button"
      >
        <Icon icon={diffActive ? ViewIcon : GitCompareIcon} size={14} />
      </button>
    );
  }

  return (
    <div
      aria-label={t(m.viewModeLabel)}
      className="inline-flex items-center rounded-md border border-app-border bg-app-surface-soft p-0.5"
      role="group"
    >
      <button
        aria-pressed={!diffActive}
        className={cn(
          "inline-flex items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium transition-colors",
          !diffActive
            ? "bg-app-surface text-app-ink shadow-2xs"
            : "text-app-muted hover:text-app-ink",
        )}
        data-testid="artifact-mode-preview"
        onClick={() => onToggleDiff(false)}
        type="button"
      >
        <Icon icon={ViewIcon} size={13} />
        <span>{t(m.previewMode)}</span>
      </button>
      <button
        aria-pressed={diffActive}
        className={cn(
          "inline-flex items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium transition-colors",
          diffActive
            ? "bg-app-surface text-app-ink shadow-2xs"
            : "text-app-muted hover:text-app-ink",
        )}
        data-testid="artifact-mode-diff"
        onClick={() => onToggleDiff(true)}
        type="button"
      >
        <Icon icon={GitCompareIcon} size={13} />
        <span>{t(m.beforeAfterMode)}</span>
      </button>
    </div>
  );
}

/**
 * Restrained "What Changed Since Last Viewed" banner.
 * Only mounts when `latestVersionNumber > baselineVersionNumber`, lazily
 * computing the exact changed hunk count (`M`) against `baselineVersionNumber`.
 */
export function ArtifactChangeBanner({
  baselineVersionNumber,
  client,
  currentText,
  currentVersion,
  diffActive,
  diffable,
  documentId,
  onMarkAsRead,
  onOpenDiff,
}: {
  readonly baselineVersionNumber: number;
  readonly client: TeamHubClient;
  readonly currentText?: string;
  readonly currentVersion: TeamHubDocumentVersion;
  readonly diffActive: boolean;
  readonly diffable: boolean;
  readonly documentId: string;
  readonly onMarkAsRead: () => void;
  readonly onOpenDiff: () => void;
}) {
  const t = useT();
  const [changedCountState, setChangedCountState] = useState<{
    readonly key: string;
    readonly count: number | null;
  }>({ count: null, key: "" });

  const countKey = `${documentId}:${baselineVersionNumber}:${currentVersion.id}`;

  useEffect(() => {
    if (!diffable) {
      return;
    }
    let active = true;
    const controller = new AbortController();

    void fetchBaselineChangeCount({
      baselineVersionNumber,
      client,
      currentText,
      currentVersionId: currentVersion.id,
      documentId,
      signal: controller.signal,
    })
      .then((count) => {
        if (!active || controller.signal.aborted || count === null) return;
        setChangedCountState({ count, key: countKey });
      })
      .catch(() => {
        // Best-effort count; banner still displays clean "Updated since vN".
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [
    baselineVersionNumber,
    client,
    countKey,
    currentText,
    currentVersion.id,
    diffable,
    documentId,
  ]);

  const changedCount =
    changedCountState.key === countKey ? changedCountState.count : null;

  const summaryText =
    changedCount !== null && changedCount > 0
      ? t(m.changedSinceVersion, {
          count: changedCount,
          version: baselineVersionNumber,
        })
      : t(m.updatedSinceVersion, {
          version: baselineVersionNumber,
        });

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-surface-soft px-3 py-1.5 text-xs text-app-ink sm:px-4"
      data-baseline-version={baselineVersionNumber}
      data-testid="artifact-change-banner"
      role="status"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-app-accent"
        />
        <span className="truncate font-medium">{summaryText}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {diffable && !diffActive ? (
          <Button
            data-testid="artifact-banner-compare-btn"
            onClick={onOpenDiff}
            size="compact"
            tone="secondary"
          >
            <Icon icon={GitCompareIcon} size={13} />
            <span>{t(m.compareChanges)}</span>
          </Button>
        ) : null}
        <Button
          data-testid="artifact-banner-mark-read-btn"
          onClick={onMarkAsRead}
          size="compact"
          tone="ghost"
        >
          <Icon icon={Tick02Icon} size={13} />
          <span>{t(m.markAsRead)}</span>
        </Button>
        <button
          aria-label={t(m.dismissBanner)}
          className="flex size-6 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          data-testid="artifact-banner-dismiss-btn"
          data-voice-close=""
          onClick={onMarkAsRead}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>
    </div>
  );
}
