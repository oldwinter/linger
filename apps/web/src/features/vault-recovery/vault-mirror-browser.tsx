import {
  Alert02Icon,
  CheckmarkCircle01Icon,
  File01Icon,
  FolderOpenIcon,
  LockIcon,
  RefreshIcon,
  Search01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type {
  VaultMirrorClient,
  VaultMirrorFileSyncStatus,
  VaultMirrorPolicy,
  VaultMirrorRedactionFinding,
  VaultMirrorSettingsPatchRequest,
  VaultMirrorTreeEntry,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { DiffViewer } from "./diff-viewer";
import { RecoveryEmptyPane, RecoverySplitPane } from "./split-pane";
import { mirrorFileRows } from "./vault-mirror-file-labels";
import { vaultRecoveryMessages as m } from "./vault-recovery.messages";
import { useVaultMirrorFile } from "./vault-recovery-queries";

export interface VaultMirrorBrowserProps {
  readonly client: VaultMirrorClient;
  readonly tenantId: string;
  readonly entries: readonly VaultMirrorTreeEntry[];
  readonly localMirrorPath?: string;
  readonly canRevealOnDesktop: boolean;
  readonly isExpert: boolean;
  readonly policy: VaultMirrorPolicy;
  readonly selectedPath: string | undefined;
  readonly onSelectPath: (relativePath: string) => void;
  readonly onRevealFile?: (relativePath: string) => void;
  readonly onApply: (relativePath: string, force: boolean) => Promise<void>;
  readonly onDiscard: (relativePath: string) => Promise<void>;
  readonly onSavePolicy: (
    patch: VaultMirrorSettingsPatchRequest,
  ) => Promise<void>;
  readonly applyPending: boolean;
  readonly discardPending: boolean;
  readonly policySaving: boolean;
  readonly blockedSecrets: readonly VaultMirrorRedactionFinding[];
}

function statusPillProps(
  status: VaultMirrorFileSyncStatus,
  t: ReturnType<typeof useT>,
): {
  label: string;
  tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  switch (status) {
    case "synced":
      return { label: t(m.statusSynced), tone: "success" };
    case "local_modified":
      return { label: t(m.statusLocalModified), tone: "warning" };
    case "conflict":
      return { label: t(m.statusConflict), tone: "danger" };
    case "read_only_modified":
      return { label: t(m.statusReadOnlyModified), tone: "warning" };
    case "redacted_readonly":
      return { label: t(m.statusRedactedReadonly), tone: "info" };
    case "orphaned_local_edit":
      return { label: t(m.statusOrphaned), tone: "warning" };
    case "missing_on_disk":
      return { label: t(m.statusMissing), tone: "neutral" };
    default:
      return { label: String(status), tone: "neutral" };
  }
}

const SIMPLE_CORE_KINDS = new Set([
  "user_profile",
  "style_profile",
  "rules",
  "agent_soul",
  "agent_memory",
  "agent_journal",
]);

function hasPendingDiskChange(status: VaultMirrorFileSyncStatus): boolean {
  return (
    status === "local_modified" ||
    status === "conflict" ||
    status === "read_only_modified" ||
    status === "orphaned_local_edit"
  );
}

export function VaultMirrorBrowser(props: VaultMirrorBrowserProps) {
  return (
    <VaultMirrorBrowserContent
      key={`${props.tenantId}\0${props.localMirrorPath ?? ""}`}
      {...props}
    />
  );
}

function VaultMirrorBrowserContent({
  applyPending,
  blockedSecrets,
  canRevealOnDesktop,
  client,
  discardPending,
  entries,
  isExpert,
  localMirrorPath,
  onApply,
  onDiscard,
  onRevealFile,
  onSavePolicy,
  onSelectPath,
  policy,
  policySaving,
  selectedPath,
  tenantId,
}: VaultMirrorBrowserProps) {
  const t = useT();
  const [search, setSearch] = useState("");
  const [showAdvancedInSimple, setShowAdvancedInSimple] = useState(false);

  const policySignature = `${policy.auto_sync}|${policy.debounce_ms}|${policy.retention_days}|${policy.max_snapshots}|${policy.max_total_bytes}`;
  const buildPolicyDraft = () => ({
    autoSync: policy.auto_sync,
    debounce: String(policy.debounce_ms),
    maxMiB: String(Math.round(policy.max_total_bytes / (1024 * 1024))),
    maxSnapshots: String(policy.max_snapshots),
    retention: String(policy.retention_days),
    signature: policySignature,
  });
  const [policyDraftState, setPolicyDraftState] = useState(buildPolicyDraft);
  const activePolicyDraft =
    policyDraftState.signature === policySignature
      ? policyDraftState
      : buildPolicyDraft();
  const autoSyncDraft = activePolicyDraft.autoSync;
  const debounceDraft = activePolicyDraft.debounce;
  const retentionDraft = activePolicyDraft.retention;
  const maxSnapshotsDraft = activePolicyDraft.maxSnapshots;
  const maxMiBDraft = activePolicyDraft.maxMiB;

  const updatePolicyDraft = (
    patch: Partial<Omit<typeof activePolicyDraft, "signature">>,
  ) => {
    setPolicyDraftState({
      ...activePolicyDraft,
      ...patch,
      signature: policySignature,
    });
  };

  const vaultScopeKey = `${tenantId}\0${localMirrorPath ?? ""}`;
  const activeScopeRef = useRef(vaultScopeKey);
  const seqRef = useRef(0);
  const actionPendingRef = useRef(false);
  useEffect(() => {
    activeScopeRef.current = vaultScopeKey;
    seqRef.current += 1;
    actionPendingRef.current = false;
    return () => {
      activeScopeRef.current = "";
      seqRef.current += 1;
      actionPendingRef.current = false;
    };
  }, [vaultScopeKey]);

  const safeEntries = useMemo<readonly VaultMirrorTreeEntry[]>(
    () => (Array.isArray(entries) ? entries : []),
    [entries],
  );
  const safeBlockedSecrets: readonly VaultMirrorRedactionFinding[] =
    Array.isArray(blockedSecrets) ? blockedSecrets : [];

  const rows = useMemo(
    () => mirrorFileRows(safeEntries, isExpert, t),
    [safeEntries, isExpert, t],
  );
  const { hiddenAdvancedCount, visibleEntries, profileRows, agentGroups } =
    useMemo(() => {
      const q = search.trim().toLowerCase();
      let hidden = 0;
      const out: VaultMirrorTreeEntry[] = [];
      const profileRows: typeof rows = [];
      const groups = new Map<string, typeof rows>();
      for (const row of rows) {
        const { entry, key } = row;
        const matchesSearch =
          !q ||
          entry.relative_path.toLowerCase().includes(q) ||
          (entry.agent_name?.toLowerCase().includes(q) ?? false);
        if (!matchesSearch) continue;

        const isAdvancedOnly =
          !SIMPLE_CORE_KINDS.has(entry.asset_kind) &&
          !hasPendingDiskChange(entry.sync_status);
        if (!isExpert && !showAdvancedInSimple && isAdvancedOnly) {
          hidden += 1;
          continue;
        }
        out.push(entry);
        if (!key) profileRows.push(row);
        else {
          const group = groups.get(key);
          if (group) group.push(row);
          else groups.set(key, [row]);
        }
      }
      return {
        hiddenAdvancedCount: hidden,
        visibleEntries: out,
        profileRows,
        agentGroups: [...groups.values()],
      };
    }, [rows, isExpert, search, showAdvancedInSimple]);

  const effectivePath =
    selectedPath && safeEntries.some((e) => e.relative_path === selectedPath)
      ? selectedPath
      : (visibleEntries.find((e) => hasPendingDiskChange(e.sync_status))
          ?.relative_path ?? visibleEntries[0]?.relative_path);

  const fileQuery = useVaultMirrorFile(client, tenantId, effectivePath);
  const detail =
    fileQuery.data &&
    (!effectivePath ||
      !fileQuery.data.entry?.relative_path ||
      fileQuery.data.entry.relative_path === effectivePath)
      ? fileQuery.data
      : undefined;
  const detailRedactions = Array.isArray(detail?.redactions)
    ? detail.redactions
    : [];
  const detailDiffHunks = Array.isArray(detail?.diff_hunks)
    ? detail.diff_hunks
    : [];

  async function runScopedVaultAction(action: () => Promise<void>) {
    if (actionPendingRef.current) return;
    const reqScope = vaultScopeKey;
    const reqSeq = ++seqRef.current;
    actionPendingRef.current = true;
    try {
      await action();
    } finally {
      if (activeScopeRef.current === reqScope && seqRef.current === reqSeq) {
        actionPendingRef.current = false;
      }
    }
  }

  async function handlePolicySubmit(event: React.FormEvent) {
    event.preventDefault();
    const debounceMs = Number.parseInt(debounceDraft, 10);
    const retentionDays = Number.parseInt(retentionDraft, 10);
    const maxSnapshots = Number.parseInt(maxSnapshotsDraft, 10);
    const maxMiB = Number.parseInt(maxMiBDraft, 10);
    await runScopedVaultAction(() =>
      onSavePolicy({
        auto_sync: autoSyncDraft,
        ...(Number.isFinite(debounceMs) ? { debounce_ms: debounceMs } : {}),
        ...(Number.isFinite(retentionDays)
          ? { retention_days: retentionDays }
          : {}),
        ...(Number.isFinite(maxSnapshots)
          ? { max_snapshots: maxSnapshots }
          : {}),
        ...(Number.isFinite(maxMiB)
          ? { max_total_bytes: maxMiB * 1024 * 1024 }
          : {}),
      }),
    );
  }

  return (
    <div className="space-y-4">
      <RecoverySplitPane
        left={
          <>
            <div className="border-b border-app-border p-3">
              <label className="relative flex items-center">
                <Icon
                  className="pointer-events-none absolute left-2.5 text-app-muted"
                  icon={Search01Icon}
                  size={14}
                />
                <input
                  aria-label={t(m.mirrorSearchPlaceholder)}
                  className="h-8 w-full rounded-lg border border-border bg-app-surface-soft pr-3 pl-8 text-xs text-app-ink placeholder:text-app-placeholder focus:border-app-field-focus focus:outline-none"
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t(m.mirrorSearchPlaceholder)}
                  type="search"
                  value={search}
                />
              </label>
            </div>

            <div className="max-h-[32rem] flex-1 overflow-y-auto p-2">
              {visibleEntries.length === 0 && hiddenAdvancedCount === 0 ? (
                safeEntries.length > 0 && search.trim().length > 0 ? (
                  <div
                    className="flex flex-col items-center gap-2 px-2.5 py-6 text-center"
                    data-testid="vault-mirror-filter-empty"
                  >
                    <p className="text-xs text-app-muted">
                      {t(m.mirrorFilterEmpty)}
                    </p>
                    <Button
                      onClick={() => setSearch("")}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      {t(m.mirrorClearFilter)}
                    </Button>
                  </div>
                ) : (
                  <p className="px-2.5 py-6 text-center text-xs text-app-muted">
                    {t(m.mirrorEmpty)}
                  </p>
                )
              ) : (
                <div className="space-y-3">
                  {profileRows.length > 0 ? (
                    <div>
                      <div className="px-2 pb-1 text-[11px] font-medium text-app-muted">
                        {t(m.mirrorGroupProfile)}
                      </div>
                      <div className="space-y-0.5">
                        {profileRows.map(({ entry, label, accessibleName }) => (
                          <FileTreeRow
                            accessibleName={accessibleName}
                            entry={entry}
                            isExpert={isExpert}
                            key={entry.relative_path}
                            label={label}
                            onSelect={onSelectPath}
                            selected={entry.relative_path === effectivePath}
                          />
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {agentGroups.length > 0 ? (
                    <div className="space-y-2.5">
                      <div className="px-2 text-[11px] font-medium text-app-muted">
                        {t(m.mirrorGroupAgents)}
                      </div>
                      {agentGroups.map((group) => (
                        <div className="space-y-0.5" key={group[0]!.key}>
                          <div className="truncate px-2 pb-0.5 text-[11px] font-medium text-app-ink">
                            {group[0]!.heading}
                          </div>
                          {group.map(({ entry, label, accessibleName }) => (
                            <FileTreeRow
                              accessibleName={accessibleName}
                              entry={entry}
                              isExpert={isExpert}
                              key={entry.relative_path}
                              label={label}
                              onSelect={onSelectPath}
                              selected={entry.relative_path === effectivePath}
                            />
                          ))}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {!isExpert &&
                  (hiddenAdvancedCount > 0 || showAdvancedInSimple) ? (
                    <div className="border-t border-app-border pt-2">
                      <button
                        className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
                        onClick={() => setShowAdvancedInSimple((prev) => !prev)}
                        type="button"
                      >
                        {showAdvancedInSimple
                          ? t(m.mirrorHideAdvancedFiles)
                          : t(m.mirrorShowAdvancedFiles, {
                              count: hiddenAdvancedCount,
                            })}
                      </button>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </>
        }
        right={
          !effectivePath ? (
            <RecoveryEmptyPane message={t(m.mirrorSelectPrompt)} />
          ) : fileQuery.isPending ? (
            <div className="space-y-3 p-4">
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-32 w-full" />
            </div>
          ) : fileQuery.isError ? (
            <div className="p-4">
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-xs",
                  "border-app-danger-border bg-app-status-danger-surface text-app-danger",
                )}
                data-testid="vault-mirror-file-error"
                role="alert"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={Alert02Icon}
                    size={15}
                  />
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium">{t(m.mirrorFileLoadFailed)}</p>
                    {fileQuery.error instanceof Error &&
                    fileQuery.error.message ? (
                      <p className="break-words opacity-90">
                        {fileQuery.error.message}
                      </p>
                    ) : null}
                  </div>
                </div>
                <Button
                  loading={fileQuery.isFetching}
                  onClick={() => void fileQuery.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={13} />
                  <span>{t(commonMessages.retry)}</span>
                </Button>
              </div>
            </div>
          ) : detail ? (
            <div className="flex min-w-0 flex-col">
              {/* File Header */}
              <div
                className="flex items-start justify-between gap-3 border-b border-app-border px-4 py-3"
                data-testid="vault-mirror-detail-header"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-mono text-xs font-medium text-app-ink">
                      {detail.entry.relative_path}
                    </span>
                    <StatusPill
                      tone={statusPillProps(detail.entry.sync_status, t).tone}
                    >
                      {statusPillProps(detail.entry.sync_status, t).label}
                    </StatusPill>
                  </div>
                  <div
                    className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-app-muted"
                    data-testid="vault-mirror-detail-meta"
                  >
                    <span>
                      {detail.entry.editable
                        ? t(m.editableBadge)
                        : t(m.readOnlyBadge)}
                    </span>
                    {detail.entry.agent_name ? (
                      <span>{detail.entry.agent_name}</span>
                    ) : null}
                    {isExpert && detail.entry.base_revision ? (
                      <span
                        className="font-mono"
                        data-testid="vault-mirror-detail-revision"
                        title={detail.entry.base_revision}
                      >
                        {t(m.expertMetadataRevision)}:{" "}
                        {detail.entry.base_revision.length > 20
                          ? `${detail.entry.base_revision.slice(0, 8)}…${detail.entry.base_revision.slice(-8)}`
                          : detail.entry.base_revision}
                      </span>
                    ) : null}
                    {isExpert && detail.entry.authority_sha256 ? (
                      <span
                        className="font-mono"
                        data-testid="vault-mirror-detail-digest"
                        title={detail.entry.authority_sha256}
                      >
                        {t(m.expertMetadataDigest)}:{" "}
                        {detail.entry.authority_sha256.slice(0, 12)}
                      </span>
                    ) : null}
                  </div>
                </div>

                {canRevealOnDesktop && onRevealFile ? (
                  <Button
                    className="shrink-0"
                    onClick={() => onRevealFile(detail.entry.relative_path)}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={FolderOpenIcon} size={14} />
                    {t(m.revealInFolder)}
                  </Button>
                ) : null}
              </div>

              <div className="min-w-0 space-y-3 p-4">
                {/* Redacted Notice */}
                {detail.entry.apply_back_blocked ||
                detailRedactions.length > 0 ? (
                  <div className="flex items-start gap-2.5 rounded-lg border border-app-border bg-app-surface-soft px-3.5 py-2.5 text-xs text-app-ink">
                    <Icon
                      className="mt-0.5 shrink-0 text-app-info"
                      icon={Shield01Icon}
                      size={16}
                    />
                    <div className="min-w-0 space-y-1">
                      <p>{t(m.redactedNotice)}</p>
                      {isExpert && detailRedactions.length > 0 ? (
                        <ul className="space-y-0.5 font-mono text-[11px] text-app-muted">
                          {detailRedactions.map((finding, idx) => (
                            <li key={`${finding.masked_location}-${idx}`}>
                              {finding.masked_location} ({finding.rule})
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {/* Secret-Blocked Apply Notice */}
                {safeBlockedSecrets.length > 0 ? (
                  <div className="flex items-start gap-2.5 rounded-lg border border-app-danger-border bg-app-status-danger-surface px-3.5 py-2.5 text-xs text-app-danger">
                    <Icon
                      className="mt-0.5 shrink-0"
                      icon={Alert02Icon}
                      size={16}
                    />
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium">{t(m.secretBlockedTitle)}</p>
                      <p>{t(m.secretBlockedBody)}</p>
                      <ul className="font-mono text-[11px]">
                        {safeBlockedSecrets.map((finding, idx) => (
                          <li key={`${finding.masked_location}-${idx}`}>
                            {finding.masked_location} ({finding.rule})
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : null}

                {/* External Edit / Conflict / Orphaned Review Bar */}
                {hasPendingDiskChange(detail.entry.sync_status) ? (
                  <div className="space-y-3">
                    <div
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-3 text-xs",
                        detail.entry.sync_status === "conflict"
                          ? "border-app-danger-border bg-app-status-danger-surface"
                          : "border-app-border-strong bg-app-surface-soft",
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="font-medium text-app-ink">
                          {detail.entry.sync_status === "conflict"
                            ? t(m.conflictBannerTitle)
                            : detail.entry.sync_status === "orphaned_local_edit"
                              ? t(m.orphanedBannerTitle)
                              : t(m.externalEditBannerTitle)}
                        </p>
                        <p className="text-app-muted">
                          {detail.entry.sync_status === "conflict"
                            ? t(m.conflictBannerBody)
                            : detail.entry.sync_status === "orphaned_local_edit"
                              ? t(m.orphanedBannerBody)
                              : t(m.externalEditBannerBody)}
                        </p>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {detail.entry.editable &&
                        !detail.entry.apply_back_blocked &&
                        detail.entry.sync_status !== "orphaned_local_edit" ? (
                          <Button
                            data-voice-risk="never"
                            loading={applyPending}
                            onClick={() =>
                              void runScopedVaultAction(() =>
                                onApply(
                                  detail.entry.relative_path,
                                  detail.entry.sync_status === "conflict",
                                ),
                              )
                            }
                            size="compact"
                            tone="primary"
                          >
                            <Icon icon={CheckmarkCircle01Icon} size={14} />
                            {detail.entry.sync_status === "conflict"
                              ? t(m.applyForceChanges)
                              : t(m.applyLocalChanges)}
                          </Button>
                        ) : null}
                        <Button
                          data-voice-risk="never"
                          loading={discardPending}
                          onClick={() =>
                            void runScopedVaultAction(() =>
                              onDiscard(detail.entry.relative_path),
                            )
                          }
                          size="compact"
                          tone="secondary"
                        >
                          {detail.entry.sync_status === "orphaned_local_edit"
                            ? t(m.discardOrphanedFile)
                            : t(m.discardLocalChanges)}
                        </Button>
                      </div>
                    </div>

                    {detailDiffHunks.length > 0 ? (
                      <DiffViewer
                        addedLines={detail.added_lines}
                        afterLabel={t(m.diffLabelLocalDisk)}
                        beforeLabel={t(m.diffLabelAuthority)}
                        hunks={detailDiffHunks}
                        removedLines={detail.removed_lines}
                        title={detail.entry.relative_path}
                      />
                    ) : (
                      <div className="overflow-hidden rounded-lg border border-app-border bg-app-surface-soft">
                        <pre className="max-h-[420px] overflow-auto p-3.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-app-ink">
                          {detail.disk_content ?? detail.authority_content}
                        </pre>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="overflow-hidden rounded-lg border border-app-border bg-app-surface-soft">
                    <pre className="max-h-[420px] overflow-auto p-3.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-app-ink">
                      {detail.authority_content}
                    </pre>
                  </div>
                )}
              </div>
            </div>
          ) : null
        }
      />

      {/* Expert Mode: Retention & Sync Policy Card */}
      {isExpert ? (
        <section className="@container rounded-xl border border-app-border bg-app-surface p-4">
          <h3 className="text-xs font-medium text-app-ink">
            {t(m.expertPolicyTitle)}
          </h3>
          <form
            className="mt-3 grid grid-cols-1 gap-3 @sm:grid-cols-2 @xl:grid-cols-3 @4xl:grid-cols-[max-content_repeat(4,minmax(0,1fr))_auto] @4xl:gap-x-2"
            onSubmit={(e) => void handlePolicySubmit(e)}
          >
            <label className="flex items-center gap-2 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2 text-xs text-app-ink">
              <input
                checked={autoSyncDraft}
                onChange={(e) =>
                  updatePolicyDraft({ autoSync: e.target.checked })
                }
                type="checkbox"
              />
              <span>{t(m.expertAutoSync)}</span>
            </label>

            <label className="flex flex-col gap-1 text-[11px] text-app-muted">
              <span>{t(m.expertDebounceLabel)}</span>
              <input
                className="h-8 rounded-lg border border-border bg-app-surface-soft px-2.5 font-mono text-xs text-app-ink"
                max={15000}
                min={250}
                onChange={(e) =>
                  updatePolicyDraft({ debounce: e.target.value })
                }
                type="number"
                value={debounceDraft}
              />
            </label>

            <label className="flex flex-col gap-1 text-[11px] text-app-muted">
              <span>{t(m.expertRetentionDaysLabel)}</span>
              <input
                className="h-8 rounded-lg border border-border bg-app-surface-soft px-2.5 font-mono text-xs text-app-ink"
                max={365}
                min={7}
                onChange={(e) =>
                  updatePolicyDraft({ retention: e.target.value })
                }
                type="number"
                value={retentionDraft}
              />
            </label>

            <label className="flex flex-col gap-1 text-[11px] text-app-muted">
              <span>{t(m.expertMaxSnapshotsLabel)}</span>
              <input
                className="h-8 rounded-lg border border-border bg-app-surface-soft px-2.5 font-mono text-xs text-app-ink"
                max={2000}
                min={20}
                onChange={(e) =>
                  updatePolicyDraft({ maxSnapshots: e.target.value })
                }
                type="number"
                value={maxSnapshotsDraft}
              />
            </label>

            <label className="flex flex-col gap-1 text-[11px] text-app-muted">
              <span>{t(m.expertMaxSizeLabel)}</span>
              <input
                className="h-8 rounded-lg border border-border bg-app-surface-soft px-2.5 font-mono text-xs text-app-ink"
                max={1024}
                min={10}
                onChange={(e) => updatePolicyDraft({ maxMiB: e.target.value })}
                type="number"
                value={maxMiBDraft}
              />
            </label>
            <Button
              className="self-end justify-self-end"
              data-voice-risk="never"
              loading={policySaving}
              size="compact"
              tone="secondary"
              type="submit"
            >
              {t(m.expertSavePolicy)}
            </Button>
          </form>
        </section>
      ) : null}
    </div>
  );
}

function FileTreeRow({
  accessibleName,
  entry,
  isExpert,
  label,
  onSelect,
  selected,
}: {
  readonly accessibleName: string;
  readonly entry: VaultMirrorTreeEntry;
  readonly isExpert: boolean;
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: (path: string) => void;
}) {
  const isChanged = hasPendingDiskChange(entry.sync_status);
  return (
    <button
      aria-current={selected ? "true" : undefined}
      aria-label={accessibleName}
      className={cn(
        "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
        selected
          ? "bg-app-selected font-medium text-app-ink"
          : "text-app-ink hover:bg-app-hover",
      )}
      onClick={() => onSelect(entry.relative_path)}
      type="button"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <Icon
          className="shrink-0 text-app-muted"
          icon={entry.editable ? File01Icon : LockIcon}
          size={14}
        />
        <span
          className={cn("truncate", isExpert ? "font-mono text-[11.5px]" : "")}
          title={label}
        >
          {label}
        </span>
      </span>
      {isChanged ? (
        <span
          className={cn(
            "h-2 w-2 shrink-0 rounded-full",
            entry.sync_status === "conflict"
              ? "bg-app-danger"
              : "bg-app-warning",
          )}
        />
      ) : null}
    </button>
  );
}
