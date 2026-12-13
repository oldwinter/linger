import {
  Alert02Icon,
  ArrowTurnBackwardIcon,
  Clock01Icon,
  CloudUploadIcon,
  GitCompareIcon,
  Key01Icon,
  LockKeyIcon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import { StatusDot } from "@/features/local-computer/computer-row";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";

import { companionMessages as m } from "./companion.messages";
import { CompanionConflictDialog } from "./companion-conflict-dialog";
import {
  authenticateCompanionCloud,
  companionConflictsQueryOptions,
  companionSnapshotsQueryOptions,
  desktopCompanion,
  desktopCompanionSettingsQueryOptions,
  formatCompanionBytes,
  invalidateCompanionQueries,
  rollbackCompanionSnapshot,
  shortKeyDigest,
  triggerCompanionSync,
  updateCompanionConfig,
  type CompanionSecretBlockedResponse,
  type CompanionSnapshotSummary,
  type CompanionStatus,
  type CompanionSyncConflict,
} from "./companion-queries";
import {
  CompanionRecoveryDialog,
  type CompanionRecoveryDialogMode,
} from "./companion-recovery-dialog";

export function CompanionSyncSection({
  expert,
  status,
  tenantId,
}: {
  expert: boolean;
  status: CompanionStatus;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktopBridge = desktopCompanion();

  const [recoveryMode, setRecoveryMode] =
    useState<CompanionRecoveryDialogMode | null>(null);
  const [selectedConflict, setSelectedConflict] =
    useState<CompanionSyncConflict | null>(null);
  const [conflictFilter, setConflictFilter] = useState<"open" | "all">("open");
  const [rollbackTarget, setRollbackTarget] =
    useState<CompanionSnapshotSummary | null>(null);
  const [confirmClearKey, setConfirmClearKey] = useState(false);

  const [authAction, setAuthAction] = useState<"login" | "register">("login");
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");

  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncBlocked, setSyncBlocked] =
    useState<CompanionSecretBlockedResponse | null>(null);
  const [rollbackMessage, setRollbackMessage] = useState<string | null>(null);
  const [desktopKeyMessage, setDesktopKeyMessage] = useState<string | null>(
    null,
  );

  const desktopSettings = useQuery(
    desktopCompanionSettingsQueryOptions(desktopBridge),
  );

  const conflictsQuery = useQuery({
    ...companionConflictsQueryOptions(client, tenantId, conflictFilter),
    enabled: expert || status.open_conflict_count > 0,
  });

  const snapshotsQuery = useQuery({
    ...companionSnapshotsQueryOptions(client, tenantId),
    enabled: expert,
  });

  const toggleSyncMutation = useMutation({
    mutationFn: (nextEnabled: boolean) =>
      updateCompanionConfig(client, tenantId, { sync_enabled: nextEnabled }),
    onSuccess: () => void invalidateCompanionQueries(queryClient, tenantId),
  });

  const desktopAutoSyncMutation = useMutation({
    mutationFn: async (nextEnabled: boolean) => {
      if (!desktopBridge) return undefined;
      return await desktopBridge.updateSettings({
        companionAutoSync: nextEnabled,
      });
    },
    onSuccess: () => void invalidateCompanionQueries(queryClient, tenantId),
  });

  const clearDesktopKeyMutation = useMutation({
    mutationFn: async () => {
      if (!desktopBridge) return undefined;
      return await desktopBridge.clearVaultKey();
    },
    onSuccess: (result) => {
      setConfirmClearKey(false);
      if (result?.ok) {
        setDesktopKeyMessage(t(m.syncDesktopClearKeyDone));
      }
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const authMutation = useMutation({
    mutationFn: () =>
      authenticateCompanionCloud(client, tenantId, {
        action: authAction,
        email: authEmail.trim(),
        password: authPassword,
      }),
    onSuccess: () => {
      setAuthPassword("");
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const syncMutation = useMutation({
    mutationFn: () => triggerCompanionSync(client, tenantId),
    onError: () => {
      setSyncBlocked(null);
      setSyncMessage(null);
    },
    onSuccess: (outcome) => {
      if (outcome.blocked) {
        setSyncMessage(null);
        setSyncBlocked(outcome.response);
        return;
      }
      setSyncBlocked(null);
      setSyncMessage(
        t(m.syncResultSummary, {
          conflicts: outcome.sync.conflicts_created,
          files: outcome.sync.synced_files,
          reused: outcome.sync.reused_blobs,
          uploaded: outcome.sync.uploaded_blobs,
        }),
      );
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (snapshotId: string) =>
      rollbackCompanionSnapshot(client, tenantId, snapshotId),
    onSuccess: (result) => {
      setRollbackTarget(null);
      setRollbackMessage(
        t(m.syncSnapshotRollbackDone, {
          files: result.restored_files,
          snapshotId: result.pre_rollback_snapshot_id,
        }),
      );
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const syncDisabled =
    status.air_gapped ||
    status.mode === "local_only" ||
    toggleSyncMutation.isPending;

  const canRunSync =
    !status.air_gapped &&
    status.mode !== "local_only" &&
    status.authenticated &&
    status.vault_unlocked;

  const vaultInitialized = Boolean(status.vault_id);
  const vaultTone = status.vault_unlocked
    ? "success"
    : vaultInitialized
      ? "warning"
      : "neutral";
  const vaultStateText = status.vault_unlocked
    ? t(m.syncVaultUnlocked)
    : vaultInitialized
      ? t(m.syncVaultLocked)
      : t(m.syncVaultNotInitialized);

  const conflicts = Array.isArray(conflictsQuery.data?.items)
    ? conflictsQuery.data.items
    : [];
  const snapshots = Array.isArray(snapshotsQuery.data?.items)
    ? snapshotsQuery.data.items
    : [];

  return (
    <SettingsSection
      description={t(m.syncSectionDescription)}
      meta={
        status.open_conflict_count > 0 ? (
          <SettingsStatusBadge tone="warning">
            {t(m.syncConflictsOpenBadge, { count: status.open_conflict_count })}
          </SettingsStatusBadge>
        ) : null
      }
      title={t(m.syncSectionTitle)}
    >
      <SettingsCard>
        <div className="px-4 py-3">
          <label
            className={cn(
              "flex min-h-8 w-full items-center justify-between gap-4",
              syncDisabled ? "cursor-default" : "cursor-pointer",
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center text-foreground/70">
                <Icon icon={CloudUploadIcon} size={18} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">
                  {t(m.syncToggleLabel)}
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {t(m.syncToggleDescription)}
                </span>
              </span>
            </span>
            <input
              aria-checked={status.sync_enabled && !status.air_gapped}
              aria-label={t(m.syncToggleLabel)}
              checked={status.sync_enabled && !status.air_gapped}
              className="agent-connector-switch"
              disabled={syncDisabled}
              onChange={(event) =>
                toggleSyncMutation.mutate(event.target.checked)
              }
              role="switch"
              type="checkbox"
            />
          </label>
          {toggleSyncMutation.isError ? (
            <div className="mt-2">
              <FormFeedback tone="danger">
                {toggleSyncMutation.error.message}
              </FormFeedback>
            </div>
          ) : null}
        </div>

        <SettingRow
          description={
            <span className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5">
                <StatusDot
                  tone={status.vault_unlocked ? "success" : "neutral"}
                />
                {vaultStateText}
              </span>
              {status.vault_id ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">
                    {t(m.syncVaultIdLabel, {
                      id: shortKeyDigest(status.vault_id),
                    })}
                  </span>
                </>
              ) : null}
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {status.last_synced_at
                  ? t(m.syncLastSyncedAt, {
                      time: formatDateTime(
                        status.last_synced_at,
                        undefined,
                        formatLocale(),
                      ),
                    })
                  : t(m.syncNeverSynced)}
              </span>
              {status.last_server_seq > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {t(m.syncCursorLabel, { seq: status.last_server_seq })}
                  </span>
                </>
              ) : null}
            </span>
          }
          footer={
            <div className="space-y-2">
              {status.last_sync_error ? (
                <div className="mt-2">
                  <FormFeedback tone="danger">
                    {status.last_sync_error}
                  </FormFeedback>
                </div>
              ) : null}
              {syncMutation.isError ? (
                <div className="mt-2">
                  <FormFeedback tone="danger">
                    {syncMutation.error.message}
                  </FormFeedback>
                </div>
              ) : null}
              {syncMessage ? (
                <div className="mt-2">
                  <FormFeedback tone="success">{syncMessage}</FormFeedback>
                </div>
              ) : null}
              {syncBlocked ? (
                <div
                  className="mt-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-3 text-xs text-[var(--app-status-danger-text)]"
                  role="alert"
                >
                  <div className="flex items-start gap-2">
                    <Icon
                      className="mt-0.5 shrink-0"
                      icon={Alert02Icon}
                      size={15}
                    />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <p className="font-semibold">{t(m.syncBlockedTitle)}</p>
                      <p className="opacity-90">{t(m.syncBlockedSummary)}</p>
                      <ul className="space-y-1">
                        {syncBlocked.findings.map((finding) => (
                          <li
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-[11px] text-foreground"
                            key={`${finding.file}:${finding.line}:${finding.column}:${finding.rule}`}
                          >
                            <span className="[overflow-wrap:anywhere]">
                              {finding.masked_location}
                            </span>
                            <span className="text-muted-foreground">
                              {finding.severity} · {finding.rule}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          }
          label={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>{t(m.syncVaultStatusLabel)}</span>
              <StatusPill tone={vaultTone}>{vaultStateText}</StatusPill>
            </span>
          }
          leading={<Icon icon={LockKeyIcon} size={18} />}
        >
          <Button
            onClick={() =>
              setRecoveryMode(vaultInitialized ? "unlock" : "generate")
            }
            size="compact"
            tone="secondary"
          >
            <Icon icon={Key01Icon} size={14} />
            <span>
              {vaultInitialized
                ? t(m.syncUnlockVaultAction)
                : t(m.syncInitVaultAction)}
            </span>
          </Button>
          <Button
            disabled={!canRunSync}
            loading={syncMutation.isPending}
            onClick={() => syncMutation.mutate()}
            size="compact"
            tone="primary"
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>
              {syncMutation.isPending ? t(m.syncingAction) : t(m.syncNowAction)}
            </span>
          </Button>
        </SettingRow>

        {desktopBridge && desktopSettings.data ? (
          <SettingRow
            description={
              desktopSettings.data.encryptionAvailable
                ? desktopSettings.data.hasCachedVaultKey
                  ? t(m.syncDesktopKeystoreCached)
                  : t(m.syncDesktopKeystoreEmpty)
                : t(m.syncDesktopKeystoreUnavailable)
            }
            footer={
              desktopKeyMessage ? (
                <div className="mt-2">
                  <FormFeedback tone="success">
                    {desktopKeyMessage}
                  </FormFeedback>
                </div>
              ) : null
            }
            label={t(m.syncDesktopKeystoreLabel)}
            leading={<Icon icon={Shield01Icon} size={18} />}
          >
            <input
              aria-checked={desktopSettings.data.effectiveAutoSync}
              aria-label={t(m.syncDesktopAutoSyncLabel)}
              checked={desktopSettings.data.effectiveAutoSync}
              className="agent-connector-switch"
              disabled={
                status.air_gapped ||
                desktopSettings.data.airGapped ||
                desktopAutoSyncMutation.isPending
              }
              onChange={(event) =>
                desktopAutoSyncMutation.mutate(event.target.checked)
              }
              role="switch"
              type="checkbox"
            />
            {expert && desktopSettings.data.hasCachedVaultKey ? (
              confirmClearKey ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    disabled={clearDesktopKeyMutation.isPending}
                    onClick={() => setConfirmClearKey(false)}
                    size="compact"
                    tone="ghost"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    loading={clearDesktopKeyMutation.isPending}
                    onClick={() => clearDesktopKeyMutation.mutate()}
                    size="compact"
                    tone="danger"
                  >
                    {t(m.syncDesktopClearKeyConfirm)}
                  </Button>
                </div>
              ) : (
                <Button
                  onClick={() => setConfirmClearKey(true)}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.syncDesktopClearKeyAction)}
                </Button>
              )
            ) : null}
          </SettingRow>
        ) : null}

        {expert &&
        status.mode !== "local_only" &&
        !status.air_gapped &&
        !status.authenticated ? (
          <div className="space-y-3 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t(m.syncAuthHeading)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.syncAuthDescription)}
                </p>
              </div>
              <div
                aria-label={t(m.syncAuthHeading)}
                className="inline-flex items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
                role="tablist"
              >
                <button
                  aria-selected={authAction === "login"}
                  className={
                    authAction === "login"
                      ? "rounded-lg bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-xs"
                      : "rounded-lg px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                  }
                  onClick={() => setAuthAction("login")}
                  role="tab"
                  type="button"
                >
                  {t(m.syncAuthModeLogin)}
                </button>
                <button
                  aria-selected={authAction === "register"}
                  className={
                    authAction === "register"
                      ? "rounded-lg bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-xs"
                      : "rounded-lg px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                  }
                  onClick={() => setAuthAction("register")}
                  role="tab"
                  type="button"
                >
                  {t(m.syncAuthModeRegister)}
                </button>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                autoComplete="email"
                label={t(m.syncAuthEmailLabel)}
                onChange={(event) => setAuthEmail(event.target.value)}
                placeholder={t(m.syncAuthEmailPlaceholder)}
                type="email"
                value={authEmail}
              />
              <Field
                autoComplete={
                  authAction === "register"
                    ? "new-password"
                    : "current-password"
                }
                label={t(m.syncAuthPasswordLabel)}
                onChange={(event) => setAuthPassword(event.target.value)}
                placeholder={t(m.syncAuthPasswordPlaceholder)}
                type="password"
                value={authPassword}
              />
            </div>
            {authMutation.isError ? (
              <FormFeedback tone="danger">
                {authMutation.error.message}
              </FormFeedback>
            ) : null}
            <div className="flex justify-end">
              <Button
                disabled={
                  authEmail.trim().length < 3 || authPassword.length < 8
                }
                loading={authMutation.isPending}
                onClick={() => authMutation.mutate()}
                size="compact"
                tone="primary"
              >
                {authAction === "register"
                  ? t(m.syncAuthSubmitRegister)
                  : t(m.syncAuthSubmitLogin)}
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsCard>

      {expert ? (
        <SettingsCard>
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <div className="flex items-center gap-2">
              <Icon
                className="text-muted-foreground"
                icon={GitCompareIcon}
                size={16}
              />
              <h3 className="text-sm font-medium text-foreground">
                {t(m.syncConflictsHeading)}
              </h3>
              {status.open_conflict_count > 0 ? (
                <SettingsStatusBadge tone="warning">
                  {t(m.syncConflictsOpenBadge, {
                    count: status.open_conflict_count,
                  })}
                </SettingsStatusBadge>
              ) : null}
            </div>
            <Button
              onClick={() =>
                setConflictFilter((current) =>
                  current === "open" ? "all" : "open",
                )
              }
              size="compact"
              tone="ghost"
            >
              {conflictFilter === "open"
                ? t(m.syncConflictsShowAll)
                : t(m.syncConflictsShowOpen)}
            </Button>
          </div>

          {conflicts.length === 0 ? (
            <p className="px-4 py-4 text-xs text-muted-foreground">
              {t(m.syncConflictsEmpty)}
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {conflicts.map((conflict) => (
                <li
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  key={conflict.id}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-mono text-xs font-medium text-foreground">
                        {conflict.source_path}
                      </span>
                      <StatusPill
                        tone={
                          conflict.status === "open" ? "warning" : "neutral"
                        }
                      >
                        {conflict.status}
                      </StatusPill>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t(m.syncConflictPathMeta, {
                        path: conflict.conflict_path,
                      })}{" "}
                      ·{" "}
                      {formatDateTime(
                        conflict.created_at,
                        undefined,
                        formatLocale(),
                      )}
                    </p>
                  </div>
                  {conflict.status === "open" ? (
                    <Button
                      onClick={() => setSelectedConflict(conflict)}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={GitCompareIcon} size={13} />
                      <span>{t(m.syncConflictCompareAction)}</span>
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </SettingsCard>
      ) : null}

      {expert ? (
        <SettingsCard>
          <div className="px-4 py-3">
            <div className="flex items-center gap-2">
              <Icon
                className="text-muted-foreground"
                icon={Clock01Icon}
                size={16}
              />
              <h3 className="text-sm font-medium text-foreground">
                {t(m.syncSnapshotsHeading)}
              </h3>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.syncSnapshotsDescription)}
            </p>
            {rollbackMessage ? (
              <div className="mt-2">
                <FormFeedback tone="success">{rollbackMessage}</FormFeedback>
              </div>
            ) : null}
          </div>

          {snapshots.length === 0 ? (
            <p className="px-4 py-4 text-xs text-muted-foreground">
              {t(m.syncSnapshotsEmpty)}
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {snapshots.map((snapshot) => (
                <li
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  key={snapshot.id}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {snapshot.summary || snapshot.id}
                      </span>
                      <StatusPill
                        tone={snapshot.source === "cloud" ? "info" : "neutral"}
                      >
                        {snapshot.source === "cloud"
                          ? t(m.syncSnapshotSourceCloud)
                          : t(m.syncSnapshotSourceLocal)}
                      </StatusPill>
                      <span className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {snapshot.kind}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {t(m.syncSnapshotFilesMeta, {
                        bytes: formatCompanionBytes(snapshot.total_bytes),
                        files: snapshot.file_count,
                      })}{" "}
                      ·{" "}
                      {formatDateTime(
                        snapshot.created_at,
                        undefined,
                        formatLocale(),
                      )}
                    </p>
                  </div>
                  <Button
                    disabled={
                      snapshot.source === "cloud" &&
                      (status.air_gapped || !status.vault_unlocked)
                    }
                    onClick={() => setRollbackTarget(snapshot)}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={ArrowTurnBackwardIcon} size={13} />
                    <span>{t(m.syncSnapshotRollbackAction)}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </SettingsCard>
      ) : null}

      {recoveryMode ? (
        <CompanionRecoveryDialog
          companionEndpoint={status.endpoint_url}
          initialMode={recoveryMode}
          onClose={() => setRecoveryMode(null)}
          tenantId={tenantId}
        />
      ) : null}

      {selectedConflict ? (
        <CompanionConflictDialog
          conflict={selectedConflict}
          onClose={() => setSelectedConflict(null)}
          tenantId={tenantId}
        />
      ) : null}

      {rollbackTarget ? (
        <ModalDialog
          closeOnBackdrop={!rollbackMutation.isPending}
          description={t(m.syncSnapshotRollbackDescription, {
            id: rollbackTarget.id,
          })}
          footer={
            <>
              <Button
                disabled={rollbackMutation.isPending}
                onClick={() => setRollbackTarget(null)}
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={rollbackMutation.isPending}
                onClick={() => rollbackMutation.mutate(rollbackTarget.id)}
                tone="primary"
              >
                {t(m.syncSnapshotRollbackConfirm)}
              </Button>
            </>
          }
          onClose={() => {
            if (!rollbackMutation.isPending) setRollbackTarget(null);
          }}
          size="sm"
          title={t(m.syncSnapshotRollbackTitle)}
        >
          <div className="space-y-2 px-5 pt-1 pb-4 text-xs text-muted-foreground">
            <p className="font-mono text-foreground">{rollbackTarget.id}</p>
            <p className="tabular-nums">
              {t(m.syncSnapshotFilesMeta, {
                bytes: formatCompanionBytes(rollbackTarget.total_bytes),
                files: rollbackTarget.file_count,
              })}
            </p>
            {rollbackMutation.isError ? (
              <FormFeedback tone="danger">
                {rollbackMutation.error.message}
              </FormFeedback>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </SettingsSection>
  );
}
