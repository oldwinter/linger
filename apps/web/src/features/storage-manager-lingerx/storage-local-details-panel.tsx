import {
  Alert02Icon,
  Folder01Icon,
  FolderOpenIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { toSafeStorageCount } from "./storage-count-format";
import {
  formatStorageBytes,
  type AllowedStorageFolderTarget,
  type DesktopStorageDirectoryEntry,
  type DesktopStorageSummary,
} from "./storage-manager-client";
import { storageLocalDetailsA11yMessages as a11y } from "./storage-local-details-a11y.messages";
import { storageManagerMessages as m } from "./storage-manager.messages";

export interface StorageLocalDetailsPanelProps {
  readonly desktopError?: boolean;
  readonly desktopLoading?: boolean;
  readonly desktopSummary?: DesktopStorageSummary;
  readonly isDesktopAvailable: boolean;
  readonly mode: "simple" | "expert";
  readonly onOpenFolder: (target: AllowedStorageFolderTarget) => Promise<void>;
  readonly onRetryDesktop?: () => void;
  readonly openingTarget: AllowedStorageFolderTarget | null;
  readonly tenantId: string;
}

export function StorageLocalDetailsPanel({
  desktopError = false,
  desktopLoading = false,
  desktopSummary,
  isDesktopAvailable,
  mode,
  onOpenFolder,
  onRetryDesktop,
  openingTarget,
  tenantId,
}: StorageLocalDetailsPanelProps) {
  const t = useT();

  function entryTitle(
    key: string,
    fallback: Message<string> = a11y.unknownEntry,
  ): string {
    const simple = mode === "simple";
    switch (key) {
      case "library_artifacts":
        return simple
          ? t(m.dirLibraryArtifactsSimple)
          : t(m.dirLibraryArtifactsExpert);
      case "vault_mirror":
        return simple ? t(m.dirVaultMirrorSimple) : t(m.dirVaultMirrorExpert);
      case "local_recovery":
        return simple
          ? t(m.dirLocalRecoverySimple)
          : t(m.dirLocalRecoveryExpert);
      case "database_data":
        return simple ? t(m.dirDatabaseSimple) : t(m.dirDatabaseExpert);
      case "backups":
        return simple ? t(m.dirBackupsSimple) : t(m.dirBackupsExpert);
      case "local_models":
      case "daemon_local_models":
        return simple ? t(m.dirLocalModelsSimple) : t(m.dirLocalModelsExpert);
      case "local_speech":
        return simple ? t(m.dirLocalSpeechSimple) : t(m.dirLocalSpeechExpert);
      case "local_tts":
        return simple ? t(m.dirLocalTtsSimple) : t(m.dirLocalTtsExpert);
      case "preview_caches":
        return simple
          ? t(m.dirPreviewCachesSimple)
          : t(m.dirPreviewCachesExpert);
      case "logs_and_updates":
        return simple ? t(m.dirLogsUpdatesSimple) : t(m.dirLogsUpdatesExpert);
      case "user_workspace":
        return simple
          ? t(m.dirUserWorkspaceSimple)
          : t(m.dirUserWorkspaceExpert);
      case "context_views":
        return simple ? t(m.dirContextViewsSimple) : t(m.dirContextViewsExpert);
      case "task_workspaces":
        return simple
          ? t(m.dirTaskWorkspacesSimple)
          : t(m.dirTaskWorkspacesExpert);
      case "runtime_homes":
        return simple ? t(m.dirRuntimeHomesSimple) : t(m.dirRuntimeHomesExpert);
      case "worktrees":
        return simple ? t(m.dirWorktreesSimple) : t(m.dirWorktreesExpert);
      case "operation_tmp":
        return simple ? t(m.dirOperationTmpSimple) : t(m.dirOperationTmpExpert);
      case "computer_tools":
        return simple
          ? t(m.dirComputerToolsSimple)
          : t(m.dirComputerToolsExpert);
      case "browser_profiles":
        return simple
          ? t(m.dirBrowserProfilesSimple)
          : t(m.dirBrowserProfilesExpert);
      default:
        return t(fallback);
    }
  }

  if (!isDesktopAvailable) {
    return (
      <div
        className="px-4 py-8 text-center text-xs text-muted-foreground"
        data-testid="storage-local-details-web-empty"
      >
        {t(m.localDetailsEmpty)}
      </div>
    );
  }

  if (desktopLoading && !desktopSummary) {
    return (
      <div
        aria-busy="true"
        className="space-y-2.5 p-4"
        data-testid="storage-local-details-loading"
      >
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
      </div>
    );
  }

  if (desktopError && !desktopSummary) {
    return (
      <div
        className="flex flex-col items-center gap-2.5 px-4 py-8 text-center"
        data-testid="storage-local-details-error"
        role="alert"
      >
        <Icon
          className="text-[var(--app-status-warning-text)]"
          icon={Alert02Icon}
          size={18}
        />
        <p className="text-xs text-muted-foreground">
          {t(m.localDetailsLoadError)}
        </p>
        {onRetryDesktop ? (
          <Button onClick={onRetryDesktop} size="compact" tone="secondary">
            <Icon icon={RefreshIcon} size={13} />
            {t(m.sourceRetry)}
          </Button>
        ) : null}
      </div>
    );
  }

  if (!desktopSummary) {
    return (
      <div
        className="px-4 py-8 text-center text-xs text-muted-foreground"
        data-testid="storage-local-details-web-empty"
      >
        {t(m.localDetailsEmpty)}
      </div>
    );
  }

  // Sort entries by bytes DESC so largest directories float to top.
  // In Simple mode, hide zero-byte uncreated daemon technical folders to keep it calm.
  const visibleEntries: readonly DesktopStorageDirectoryEntry[] = [
    ...desktopSummary.entries,
  ]
    .filter((entry) => mode === "expert" || entry.bytes > 0 || entry.exists)
    .sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key));

  const modelsHref = `/t/${encodeURIComponent(tenantId)}/settings/models`;
  const visibleEntryTitles = new Map<string, number>();
  for (const entry of visibleEntries) {
    const title = entryTitle(entry.key);
    visibleEntryTitles.set(title, (visibleEntryTitles.get(title) ?? 0) + 1);
  }

  function actionTitle(entry: DesktopStorageDirectoryEntry): string {
    const title = entryTitle(entry.key);
    if ((visibleEntryTitles.get(title) ?? 0) < 2) return title;

    const sourceTitle =
      entry.source === "desktop" ? t(a11y.desktopSource) : t(a11y.daemonSource);
    const sourceMatches = visibleEntries.filter(
      (candidate) =>
        candidate.source === entry.source &&
        entryTitle(candidate.key) === title,
    );
    if (sourceMatches.length < 2) return `${title} · ${sourceTitle}`;

    const disambiguator =
      mode === "expert" && entry.path ? entry.path : entry.key;
    return `${title} · ${sourceTitle} · ${disambiguator}`;
  }

  return (
    <div
      className="flex flex-col divide-y divide-border/60"
      data-testid="storage-local-details-panel"
    >
      <section>
        <div className="px-4 py-3">
          <h3 className="text-[14px] font-semibold text-foreground">
            {t(m.localDetailsTitle)}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {mode === "simple"
              ? t(m.localDetailsSubtitleSimple)
              : t(m.localDetailsSubtitleExpert)}
          </p>
        </div>

        <div className="divide-y divide-border/50">
          {visibleEntries.map((entry) => {
            const title = entryTitle(entry.key);
            const actionLabelTitle = actionTitle(entry);
            const isProtected = !entry.cleanupCategory;
            const isModelRow =
              entry.key === "local_models" ||
              entry.key === "daemon_local_models" ||
              entry.key === "local_speech" ||
              entry.key === "local_tts";
            const activeCount = toSafeStorageCount(entry.activeCount);
            const entryFilesCount = toSafeStorageCount(entry.entryCount);
            const protectedNote =
              entry.protectedReason === "editable_local_copies" ||
              entry.key === "preview_caches"
                ? t(m.localEntryEditableProtectedNote)
                : entry.protectedReason === "worktrees_excluded" ||
                    entry.key === "worktrees"
                  ? t(m.localEntryWorktreesProtectedNote)
                  : null;
            return (
              <div
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-muted/25"
                data-testid={`storage-local-entry-${entry.key}`}
                key={`${entry.source}:${entry.key}`}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <Icon
                    className="mt-0.5 shrink-0 text-muted-foreground"
                    icon={Folder01Icon}
                    size={15}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13px] font-medium text-foreground">
                        {title}
                      </span>
                      {isProtected ? (
                        <span className="rounded-full border border-border/80 bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {t(m.localEntryProtectedBadge)}
                        </span>
                      ) : null}
                      {activeCount > 0 ? (
                        <span className="rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-warning-text)] tabular-nums">
                          {t(m.localEntryActiveBadge, {
                            count: activeCount,
                          })}
                        </span>
                      ) : null}
                      {entry.reclaimableBytes > 0 ? (
                        <span className="rounded-full border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-foreground tabular-nums">
                          {t(m.localEntryReclaimableBadge, {
                            size: formatStorageBytes(entry.reclaimableBytes),
                          })}
                        </span>
                      ) : null}
                    </div>

                    {protectedNote ? (
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        {protectedNote}
                      </p>
                    ) : null}

                    {mode === "expert" && entry.path ? (
                      <div
                        className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                        data-testid={`storage-local-path-${entry.key}`}
                        title={entry.path}
                      >
                        {entry.path}
                      </div>
                    ) : null}

                    {mode === "expert" ? (
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                        <span>
                          {entry.exists
                            ? t(m.localEntryFilesCount, {
                                count: entryFilesCount,
                              })
                            : t(m.localEntryNotCreated)}
                        </span>
                        {entry.truncated ? (
                          <span>· {t(m.localEntryTruncatedHint)}</span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {isModelRow ? (
                    <Link
                      aria-label={t(a11y.manageModelsFor, {
                        title: actionLabelTitle,
                      })}
                      className="text-xs font-medium text-app-link underline-offset-2 hover:underline"
                      to={modelsHref}
                    >
                      {t(m.manageModelsLink)}
                    </Link>
                  ) : null}

                  {mode === "expert" &&
                  entry.openFolderTarget &&
                  entry.exists ? (
                    <Button
                      aria-label={t(a11y.openFolderFor, {
                        title: actionLabelTitle,
                      })}
                      data-testid={`storage-open-folder-${entry.openFolderTarget}`}
                      loading={openingTarget === entry.openFolderTarget}
                      onClick={() => void onOpenFolder(entry.openFolderTarget!)}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={FolderOpenIcon} size={13} />
                      {t(m.localEntryOpenFolder)}
                    </Button>
                  ) : null}

                  <span className="min-w-[68px] text-right text-[13px] font-medium text-foreground tabular-nums">
                    {formatStorageBytes(entry.bytes)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Expert-only helper runtime/context drill-down */}
      {mode === "expert" && desktopSummary.daemonContexts.length > 0 ? (
        <section data-testid="storage-local-contexts-section">
          <div className="px-4 py-3">
            <h3 className="text-[14px] font-semibold text-foreground">
              {t(m.localContextsTitle)}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.localContextsSubtitle)}
            </p>
          </div>
          <div className="divide-y divide-border/50">
            {desktopSummary.daemonContexts.slice(0, 20).map((ctxItem) => (
              <div
                className="flex items-center justify-between gap-3 px-4 py-2 text-xs"
                key={`${ctxItem.category}:${ctxItem.id}`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "inline-flex shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                      ctxItem.active
                        ? "border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                        : "border border-border/80 bg-muted/50 text-muted-foreground",
                    )}
                  >
                    {ctxItem.active
                      ? t(m.localContextActive)
                      : t(m.localContextIdle)}
                  </span>
                  <span className="truncate font-medium text-foreground">
                    {ctxItem.label}
                  </span>
                  <span className="truncate font-mono text-[11px] text-muted-foreground">
                    {entryTitle(ctxItem.category, a11y.unknownContext)}
                  </span>
                </div>
                <span className="shrink-0 font-medium text-foreground tabular-nums">
                  {formatStorageBytes(ctxItem.bytes)}
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
