import {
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
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { formatDateTime } from "@/lib/date-format";

import { companionMessages as m } from "./companion.messages";
import { CompanionConflictDialog } from "./companion-conflict-dialog";
import { formatCompanionError } from "./companion-error";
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
import {
  CompanionCard,
  CompanionRow,
  CompanionSecretBlockedCard,
  CompanionSection,
  CompanionSegmentedTabs,
  CompanionStatusBadge,
  CompanionSwitchRow,
} from "./companion-ui";

function conflictStatusMeta(status: string) {
  switch (status) {
    case "open":
      return { message: m.syncConflictStatusOpen, tone: "warning" as const };
    case "resolved":
    case "resolved_local":
    case "resolved_remote":
    case "resolved_merged":
      return {
        message: m.syncConflictStatusResolved,
        tone: "success" as const,
      };
    case "dismissed":
      return {
        message: m.syncConflictStatusDismissed,
        tone: "neutral" as const,
      };
    default:
      return {
        message: m.syncConflictStatusUnknown,
        tone: "neutral" as const,
      };
  }
}

function snapshotKindMessage(kind: string) {
  switch (kind) {
    case "pre_rollback":
      return m.syncSnapshotKindPreRollback;
    case "rollback":
      return m.syncSnapshotKindRollback;
    case "manual":
      return m.syncSnapshotKindManual;
    case "sync":
    case "sync_checkpoint":
      return m.syncSnapshotKindSync;
    default:
      return m.syncSnapshotKindOther;
  }
}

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
  const [desktopSyncWarning, setDesktopSyncWarning] = useState<string | null>(
    null,
  );
  const toggleSyncInFlightRef = useRef(false);
  const desktopAutoSyncInFlightRef = useRef(false);
  const clearDesktopKeyInFlightRef = useRef(false);
  const authInFlightRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const rollbackInFlightRef = useRef(false);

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
    mutationFn: async (nextEnabled: boolean) => {
      setDesktopSyncWarning(null);
      const updated = await updateCompanionConfig(client, tenantId, {
        sync_enabled: nextEnabled,
      });
      if (desktopBridge) {
        try {
          await desktopBridge.updateSettings({
            companionAutoSync: nextEnabled,
          });
        } catch {
          setDesktopSyncWarning(t(uxr.companionDesktopSyncWarn));
        }
      }
      return updated;
    },
    onSuccess: () => void invalidateCompanionQueries(queryClient, tenantId),
    onSettled: () => {
      toggleSyncInFlightRef.current = false;
    },
  });

  const desktopAutoSyncMutation = useMutation({
    mutationFn: async (nextEnabled: boolean) => {
      if (!desktopBridge) return undefined;
      const updated = await desktopBridge.updateSettings({
        companionAutoSync: nextEnabled,
      });
      if (!status.air_gapped && status.mode !== "local_only") {
        await updateCompanionConfig(client, tenantId, {
          sync_enabled: nextEnabled,
        });
      }
      return updated;
    },
    onSuccess: () => void invalidateCompanionQueries(queryClient, tenantId),
    onSettled: () => {
      desktopAutoSyncInFlightRef.current = false;
    },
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
    onSettled: () => {
      clearDesktopKeyInFlightRef.current = false;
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
    onSettled: () => {
      authInFlightRef.current = false;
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
    onSettled: () => {
      syncInFlightRef.current = false;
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
    onSettled: () => {
      rollbackInFlightRef.current = false;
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

  const desktopAutoSyncDisabled =
    status.air_gapped ||
    status.mode === "local_only" ||
    Boolean(desktopSettings.data?.airGapped) ||
    desktopAutoSyncMutation.isPending;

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
    ? conflictsQuery.data.items.filter(
        (conflict): conflict is NonNullable<typeof conflict> =>
          Boolean(conflict && typeof conflict === "object" && conflict.id),
      )
    : [];
  const snapshots = Array.isArray(snapshotsQuery.data?.items)
    ? snapshotsQuery.data.items.filter(
        (snapshot): snapshot is NonNullable<typeof snapshot> =>
          Boolean(snapshot && typeof snapshot === "object" && snapshot.id),
      )
    : [];

  return (
    <CompanionSection
      description={t(m.syncSectionDescription)}
      meta={
        status.open_conflict_count > 0 ? (
          <CompanionStatusBadge tone="warning">
            {t(m.syncConflictsOpenBadge, { count: status.open_conflict_count })}
          </CompanionStatusBadge>
        ) : null
      }
      title={t(m.syncSectionTitle)}
    >
      <CompanionCard>
        <CompanionSwitchRow
          checked={status.sync_enabled && !status.air_gapped}
          description={t(m.syncToggleDescription)}
          disabled={syncDisabled}
          footer={
            toggleSyncMutation.isError ? (
              <div className="mt-2">
                <FormFeedback tone="danger">
                  {formatCompanionError(toggleSyncMutation.error, t)}
                </FormFeedback>
              </div>
            ) : desktopSyncWarning ? (
              <div className="mt-2">
                <FormFeedback tone="danger">{desktopSyncWarning}</FormFeedback>
              </div>
            ) : null
          }
          icon={<Icon icon={CloudUploadIcon} size={18} />}
          label={t(m.syncToggleLabel)}
          onChange={(checked) => {
            if (toggleSyncInFlightRef.current) return;
            toggleSyncInFlightRef.current = true;
            toggleSyncMutation.mutate(checked);
          }}
        />

        <CompanionRow
          description={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {status.vault_id ? (
                <>
                  <span className="font-mono">
                    {t(m.syncVaultIdLabel, {
                      id: shortKeyDigest(status.vault_id),
                    })}
                  </span>
                  <span aria-hidden="true">·</span>
                </>
              ) : null}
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
                    {formatCompanionError(status.last_sync_error, t)}
                  </FormFeedback>
                </div>
              ) : null}
              {syncMutation.isError ? (
                <div className="mt-2">
                  <FormFeedback tone="danger">
                    {formatCompanionError(syncMutation.error, t)}
                  </FormFeedback>
                </div>
              ) : null}
              {syncMessage ? (
                <div className="mt-2">
                  <FormFeedback tone="success">{syncMessage}</FormFeedback>
                </div>
              ) : null}
              {syncBlocked ? (
                <div className="mt-2">
                  <CompanionSecretBlockedCard
                    blocked={syncBlocked}
                    summary={t(m.syncBlockedSummary)}
                    title={t(m.syncBlockedTitle)}
                  />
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
              setRecoveryMode(
                status.vault_unlocked || vaultInitialized
                  ? "unlock"
                  : "generate",
              )
            }
            size="compact"
            tone="secondary"
          >
            <Icon icon={Key01Icon} size={14} />
            <span>
              {status.vault_unlocked
                ? t(m.syncManageVaultAction)
                : vaultInitialized
                  ? t(m.syncUnlockVaultAction)
                  : t(m.syncInitVaultAction)}
            </span>
          </Button>
          <Button
            data-voice-risk="never"
            disabled={!canRunSync}
            loading={syncMutation.isPending}
            onClick={() => {
              if (syncInFlightRef.current) return;
              syncInFlightRef.current = true;
              syncMutation.mutate();
            }}
            size="compact"
            tone="primary"
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>
              {syncMutation.isPending ? t(m.syncingAction) : t(m.syncNowAction)}
            </span>
          </Button>
        </CompanionRow>

        {desktopBridge && desktopSettings.data ? (
          <>
            <CompanionSwitchRow
              checked={
                desktopSettings.data.effectiveAutoSync &&
                status.mode !== "local_only"
              }
              description={
                status.mode === "local_only"
                  ? t(m.syncDesktopAutoSyncLocalOnlyHint)
                  : t(m.syncDesktopAutoSyncDescription)
              }
              disabled={desktopAutoSyncDisabled}
              footer={
                desktopAutoSyncMutation.isError ? (
                  <div className="mt-2">
                    <FormFeedback tone="danger">
                      {formatCompanionError(desktopAutoSyncMutation.error, t)}
                    </FormFeedback>
                  </div>
                ) : null
              }
              icon={<Icon icon={RefreshIcon} size={18} />}
              label={t(m.syncDesktopAutoSyncLabel)}
              onChange={(checked) => {
                if (desktopAutoSyncInFlightRef.current) return;
                desktopAutoSyncInFlightRef.current = true;
                desktopAutoSyncMutation.mutate(checked);
              }}
            />
            <CompanionRow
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
                      data-voice-risk="never"
                      loading={clearDesktopKeyMutation.isPending}
                      onClick={() => {
                        if (clearDesktopKeyInFlightRef.current) return;
                        clearDesktopKeyInFlightRef.current = true;
                        clearDesktopKeyMutation.mutate();
                      }}
                      size="compact"
                      tone="danger"
                    >
                      {t(m.syncDesktopClearKeyConfirm)}
                    </Button>
                  </div>
                ) : (
                  <Button
                    data-voice-risk="never"
                    onClick={() => setConfirmClearKey(true)}
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.syncDesktopClearKeyAction)}
                  </Button>
                )
              ) : null}
            </CompanionRow>
          </>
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
              <CompanionSegmentedTabs
                ariaLabel={t(m.syncAuthHeading)}
                items={[
                  { id: "login", label: t(m.syncAuthModeLogin) },
                  { id: "register", label: t(m.syncAuthModeRegister) },
                ]}
                onChange={(nextAction) => {
                  authMutation.reset();
                  setAuthAction(nextAction);
                }}
                value={authAction}
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                autoComplete="email"
                label={t(m.syncAuthEmailLabel)}
                onChange={(event) => {
                  authMutation.reset();
                  setAuthEmail(event.target.value);
                }}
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
                onChange={(event) => {
                  authMutation.reset();
                  setAuthPassword(event.target.value);
                }}
                placeholder={t(m.syncAuthPasswordPlaceholder)}
                type="password"
                value={authPassword}
              />
            </div>
            {authMutation.isError ? (
              <FormFeedback tone="danger">
                {formatCompanionError(authMutation.error, t)}
              </FormFeedback>
            ) : null}
            <div className="flex justify-end">
              <Button
                data-voice-risk="never"
                disabled={
                  authEmail.trim().length < 3 || authPassword.length < 8
                }
                loading={authMutation.isPending}
                onClick={() => {
                  if (authInFlightRef.current) return;
                  authInFlightRef.current = true;
                  authMutation.mutate();
                }}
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
      </CompanionCard>

      {expert || status.open_conflict_count > 0 || conflicts.length > 0 ? (
        <CompanionCard>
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
                <CompanionStatusBadge tone="warning">
                  {t(m.syncConflictsOpenBadge, {
                    count: status.open_conflict_count,
                  })}
                </CompanionStatusBadge>
              ) : null}
            </div>
            {expert ? (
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
            ) : null}
          </div>

          {conflictsQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <FormFeedback tone="danger">
                {formatCompanionError(
                  conflictsQuery.error,
                  t,
                  t(m.syncConflictsLoadFailed),
                )}
              </FormFeedback>
              <Button
                onClick={() => void conflictsQuery.refetch()}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : conflicts.length === 0 ? (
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
                      {(() => {
                        const statusMeta = conflictStatusMeta(conflict.status);
                        return (
                          <StatusPill tone={statusMeta.tone}>
                            {t(statusMeta.message)}
                          </StatusPill>
                        );
                      })()}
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
        </CompanionCard>
      ) : null}

      {expert ? (
        <CompanionCard>
          <div
            className="px-4 pt-3.5 pb-4"
            data-testid="companion-snapshots-header"
          >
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
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t(m.syncSnapshotsDescription)}
            </p>
            {rollbackMessage ? (
              <div className="mt-2">
                <FormFeedback tone="success">{rollbackMessage}</FormFeedback>
              </div>
            ) : null}
          </div>

          {snapshotsQuery.isError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-4"
              data-testid="companion-snapshots-load-error"
            >
              <FormFeedback tone="danger">
                {formatCompanionError(
                  snapshotsQuery.error,
                  t,
                  t(uxr.companionSnapshotsLoadFailed),
                )}
              </FormFeedback>
              <Button
                loading={snapshotsQuery.isFetching}
                onClick={() => void snapshotsQuery.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : snapshots.length === 0 ? (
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
                      <span className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        {t(snapshotKindMessage(snapshot.kind))}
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
                    data-voice-risk="never"
                    disabled={
                      snapshot.source === "cloud" &&
                      (status.air_gapped || !status.vault_unlocked)
                    }
                    onClick={() => {
                      rollbackMutation.reset();
                      setRollbackTarget(snapshot);
                    }}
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
        </CompanionCard>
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
                data-autofocus=""
                data-voice-close=""
                disabled={rollbackMutation.isPending}
                onClick={() => {
                  rollbackMutation.reset();
                  setRollbackTarget(null);
                }}
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={rollbackMutation.isPending}
                onClick={() => {
                  if (rollbackInFlightRef.current) return;
                  rollbackInFlightRef.current = true;
                  rollbackMutation.mutate(rollbackTarget.id);
                }}
                tone="primary"
              >
                {t(m.syncSnapshotRollbackConfirm)}
              </Button>
            </>
          }
          onClose={() => {
            if (!rollbackMutation.isPending) {
              rollbackMutation.reset();
              setRollbackTarget(null);
            }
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
                {formatCompanionError(rollbackMutation.error, t)}
              </FormFeedback>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </CompanionSection>
  );
}
