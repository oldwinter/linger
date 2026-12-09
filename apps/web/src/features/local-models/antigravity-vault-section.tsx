import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import { showToast } from "@/components/ui/toast";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { type Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsMessages as m } from "./local-models.messages";
import {
  type AntigravityNativeAccount,
  type AntigravityNativeVaultView,
  antigravityAccountsQueryKey,
  antigravityAccountsQueryOptions,
  deleteAntigravityAccount,
  reorderAntigravityAccounts,
  resetAntigravityAccountCooldown,
  saveCurrentAntigravityAccount,
  selectAntigravityAccount,
  type SubscriptionAccountStatus,
  type SubscriptionAccountStorageMode,
  subscriptionAccountsQueryKey,
  updateAntigravityAccount,
} from "./subscription-accounts-queries";

export type AntigravityQuotaBucket = "gemini" | "3p";

const renameInputClassName =
  "h-8 w-full max-w-xs rounded-lg border border-border/70 bg-muted/45 px-2.5 text-sm text-foreground transition-[background-color,border-color,box-shadow] duration-150 placeholder:text-app-placeholder focus:border-foreground/20 focus:bg-card focus:shadow-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none";

export function storageModeLabel(
  mode: SubscriptionAccountStorageMode | null | undefined,
  t: Translate,
): string {
  switch (mode) {
    case "keychain":
      return t(m.subscriptionPoolStorageKeychain);
    case "secret_service":
      return t(m.subscriptionPoolStorageSecretService);
    case "file_store":
      return t(m.subscriptionPoolStorageFileStore);
    case "isolated_home":
      return t(m.subscriptionPoolStorageIsolatedHome);
    default: {
      const raw: unknown = mode;
      return typeof raw === "string" ? raw.trim() : "";
    }
  }
}

export function resolveBucketResetAt(
  bucketCooldowns: Record<string, string> | undefined,
  bucket: AntigravityQuotaBucket,
  nowMs: number,
): string | null {
  if (!bucketCooldowns) return null;
  let latestIso: string | null = null;
  let latestMs = nowMs;
  for (const key of [bucket, "all"] as const) {
    const candidate = bucketCooldowns[key];
    if (!candidate) continue;
    const ts = Date.parse(candidate);
    if (Number.isFinite(ts) && ts > latestMs) {
      latestMs = ts;
      latestIso = candidate;
    }
  }
  return latestIso;
}

export function minBucketCooldownRemainingMs(
  bucketCooldowns: Record<string, string> | undefined,
  nowMs: number,
): number | null {
  if (!bucketCooldowns) return null;
  let minRemaining: number | null = null;
  for (const iso of Object.values(bucketCooldowns)) {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) continue;
    const remaining = ts - nowMs;
    if (remaining <= 0) continue;
    minRemaining =
      minRemaining === null ? remaining : Math.min(minRemaining, remaining);
  }
  return minRemaining;
}

function accountStatusTone(
  status: SubscriptionAccountStatus | null | undefined,
): string {
  switch (status) {
    case "ready":
      return "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]";
    case "rate_limited":
      return "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]";
    case "auth_expired":
      return "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]";
    case "disabled":
    default:
      return "bg-muted text-muted-foreground";
  }
}

function formatCompactTokens(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function vaultErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TeamHubError && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export function BucketCooldownBadges({
  bucketCooldowns,
  formatRemaining,
  nowMs,
  t,
}: {
  bucketCooldowns?: Record<string, string>;
  formatRemaining: (
    iso: string,
    now: number,
    translateFn: Translate,
  ) => string | null;
  nowMs: number;
  t: Translate;
}) {
  const buckets: { id: AntigravityQuotaBucket; label: string }[] = [
    { id: "gemini", label: t(m.subscriptionPoolBucketGemini) },
    { id: "3p", label: t(m.subscriptionPoolBucketThirdParty) },
  ];

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {buckets.map((bucket) => {
        const resetAt = resolveBucketResetAt(bucketCooldowns, bucket.id, nowMs);
        const countdown = resetAt ? formatRemaining(resetAt, nowMs, t) : null;
        return (
          <span
            key={bucket.id}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
              countdown
                ? "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                : "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full",
                countdown ? "bg-app-warning" : "bg-app-success",
              )}
            />
            <span className={countdown ? "font-mono" : undefined}>
              {countdown
                ? t(m.subscriptionPoolBucketCooling, {
                    bucket: bucket.label,
                    countdown,
                  })
                : t(m.subscriptionPoolBucketReady, { bucket: bucket.label })}
            </span>
          </span>
        );
      })}
    </div>
  );
}

export function AntigravityNativeVaultCard({
  computerId,
  disabled,
  formatRemaining,
  offline,
  tenantId,
}: {
  computerId: string;
  disabled: boolean;
  formatRemaining: (
    iso: string,
    now: number,
    translateFn: Translate,
  ) => string | null;
  offline: boolean;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const cardRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const isRenameComposingRef = useRef(false);
  const activeGuardHintId = useId();

  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [pendingRemove, setPendingRemove] =
    useState<AntigravityNativeAccount | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!renamingId) return;
    isRenameComposingRef.current = false;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renamingId]);

  const query = useQuery({
    ...antigravityAccountsQueryOptions(client, tenantId, computerId),
    enabled: Boolean(computerId),
  });

  const vault = query.data;
  const accounts = Array.isArray(vault?.accounts) ? vault.accounts : [];
  const currentAccount = vault?.current_account ?? null;
  const canMutate = Boolean(computerId && !disabled && !offline);

  const activeCooldownRemainingMs = accounts.reduce<number | null>(
    (minRemaining, acct) => {
      const bucketMin = minBucketCooldownRemainingMs(
        acct.bucket_cooldowns,
        nowMs,
      );
      let next = minRemaining;
      if (bucketMin !== null) {
        next = next === null ? bucketMin : Math.min(next, bucketMin);
      }
      if (acct.cooldown_until) {
        const ts = Date.parse(acct.cooldown_until);
        if (Number.isFinite(ts) && ts > nowMs) {
          const remaining = ts - nowMs;
          next = next === null ? remaining : Math.min(next, remaining);
        }
      }
      return next;
    },
    null,
  );
  const hasActiveCooldown = activeCooldownRemainingMs !== null;
  const fastTick =
    activeCooldownRemainingMs !== null && activeCooldownRemainingMs < 3_600_000;
  const hadActiveCooldownRef = useRef(false);

  useEffect(() => {
    if (!hasActiveCooldown) {
      if (hadActiveCooldownRef.current && computerId) {
        hadActiveCooldownRef.current = false;
        void queryClient.invalidateQueries({
          queryKey: antigravityAccountsQueryKey(tenantId, computerId),
        });
      }
      return;
    }
    hadActiveCooldownRef.current = true;
    const interval = window.setInterval(
      () => setNowMs(Date.now()),
      fastTick ? 1_000 : 30_000,
    );
    return () => window.clearInterval(interval);
  }, [computerId, fastTick, hasActiveCooldown, queryClient, tenantId]);

  const applyUpdatedVault = (updated: AntigravityNativeVaultView) => {
    queryClient.setQueryData(
      antigravityAccountsQueryKey(tenantId, computerId),
      updated,
    );
    void queryClient.invalidateQueries({
      queryKey: subscriptionAccountsQueryKey(tenantId, computerId),
    });
  };

  const saveCurrentMutation = useMutation({
    mutationFn: () =>
      saveCurrentAntigravityAccount(client, tenantId, computerId),
    onError: (error) => {
      setFeedbackError(
        vaultErrorMessage(error, t(m.antigravityVaultActionFailed)),
      );
    },
    onSuccess: (updated) => {
      setFeedbackError(null);
      applyUpdatedVault(updated);
      const updatedAccounts = Array.isArray(updated?.accounts)
        ? updated.accounts
        : [];
      const savedAccount = updatedAccounts.find(
        (acct) => acct.id === updated?.target_account_id || acct.is_active,
      );
      const accountLabel =
        savedAccount?.display_name ??
        updated?.current_account?.display_name ??
        updated?.current_account?.email ??
        t(m.antigravityVaultCurrentUnknown);
      const notice = updated?.deduplicated
        ? t(m.antigravityVaultUpdatedSnapshotNotice, { label: accountLabel })
        : t(m.antigravityVaultSavedNotice, { label: accountLabel });
      setStatusNotice(notice);
      showToast({ message: notice, tone: "success" });
    },
  });

  const selectMutation = useMutation({
    mutationFn: (account: AntigravityNativeAccount) =>
      selectAntigravityAccount(client, tenantId, computerId, {
        account_id: account.id,
        ...(vault?.revision ? { expected_revision: vault.revision } : {}),
      }),
    onError: (error) => {
      const message = vaultErrorMessage(
        error,
        t(m.antigravityVaultActionFailed),
      );
      setFeedbackError(message);
      showToast({ message, tone: "danger" });
    },
    onSuccess: (updated, account) => {
      setFeedbackError(null);
      applyUpdatedVault(updated);
      const notice = t(m.antigravityVaultSwitchedNotice, {
        label: account.display_name,
      });
      setStatusNotice(notice);
      showToast({ message: notice, tone: "success" });
    },
  });

  const reorderMutation = useMutation({
    mutationFn: (accountIds: string[]) =>
      reorderAntigravityAccounts(client, tenantId, computerId, {
        account_ids: accountIds,
      }),
    onError: (error) => {
      setFeedbackError(
        vaultErrorMessage(error, t(m.antigravityVaultActionFailed)),
      );
    },
    onSuccess: (updated) => {
      setFeedbackError(null);
      applyUpdatedVault(updated);
    },
  });

  const resetCooldownMutation = useMutation({
    mutationFn: (accountId: string) =>
      resetAntigravityAccountCooldown(client, tenantId, computerId, {
        account_id: accountId,
      }),
    onError: (error) => {
      setFeedbackError(
        vaultErrorMessage(error, t(m.antigravityVaultActionFailed)),
      );
    },
    onSuccess: (updated) => {
      setFeedbackError(null);
      applyUpdatedVault(updated);
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      accountId,
      body,
    }: {
      accountId: string;
      body: Parameters<typeof updateAntigravityAccount>[4];
    }) =>
      updateAntigravityAccount(client, tenantId, computerId, accountId, body),
    onError: (error) => {
      setFeedbackError(
        vaultErrorMessage(error, t(m.antigravityVaultActionFailed)),
      );
    },
    onSuccess: (updated, variables) => {
      setFeedbackError(null);
      applyUpdatedVault(updated);
      if (variables.body.display_name) {
        setRenamingId(null);
        setRenameValue("");
        setStatusNotice(
          t(m.antigravityVaultRenamedNotice, {
            label: variables.body.display_name,
          }),
        );
      }
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (account: AntigravityNativeAccount) =>
      deleteAntigravityAccount(client, tenantId, computerId, account.id),
    onError: (error) => {
      const message = vaultErrorMessage(
        error,
        t(m.antigravityVaultActionFailed),
      );
      setFeedbackError(message);
      setRemoveError(message);
    },
    onSuccess: (updated, account) => {
      setFeedbackError(null);
      setRemoveError(null);
      setPendingRemove(null);
      applyUpdatedVault(updated);
      const notice = t(m.antigravityVaultRemovedNotice, {
        label: account.display_name,
      });
      setStatusNotice(notice);
      showToast({ message: notice, tone: "neutral" });
    },
  });

  const isMutating =
    saveCurrentMutation.isPending ||
    selectMutation.isPending ||
    reorderMutation.isPending ||
    resetCooldownMutation.isPending ||
    updateMutation.isPending ||
    deleteMutation.isPending;

  const statusLabel = (
    status: SubscriptionAccountStatus | null | undefined,
  ): string => {
    switch (status) {
      case "ready":
        return t(m.subscriptionPoolStatusReady);
      case "rate_limited":
        return t(m.subscriptionPoolStatusRateLimited);
      case "auth_expired":
        return t(m.subscriptionPoolStatusAuthExpired);
      case "disabled":
        return t(m.subscriptionPoolStatusDisabled);
      default: {
        const rawValue: unknown = status;
        const raw = typeof rawValue === "string" ? rawValue.trim() : "";
        return raw || t(m.subscriptionPoolStatusDisabled);
      }
    }
  };

  const handleReorder = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= accounts.length) return;
    const nextOrder = accounts.map((item) => item.id);
    const moved = nextOrder[index];
    nextOrder[index] = nextOrder[target]!;
    nextOrder[target] = moved!;
    reorderMutation.mutate(nextOrder);
  };

  const handleRenameSubmit = (
    event: FormEvent,
    account: AntigravityNativeAccount,
  ) => {
    event.preventDefault();
    const trimmed = renameValue.trim();
    if (!trimmed || !canMutate || isMutating) return;
    updateMutation.mutate({
      accountId: account.id,
      body: { display_name: trimmed },
    });
  };

  const isUnsupportedError =
    query.error instanceof TeamHubError &&
    query.error.code === "ANTIGRAVITY_VAULT_UNSUPPORTED";

  const activeStorageModeLabel = storageModeLabel(
    currentAccount?.storage_mode ?? vault?.storage_mode,
    t,
  );
  const currentStorageModeLabel = storageModeLabel(
    currentAccount?.storage_mode,
    t,
  );

  const currentAccountTitle =
    currentAccount?.display_name ??
    currentAccount?.email ??
    (currentAccount?.present ? t(m.antigravityVaultCurrentUnknown) : null);

  return (
    <div
      className="rounded-2xl bg-card p-4 shadow-outline sm:p-5"
      ref={cardRef}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/65">
            <RuntimeLogo size={20} type="antigravity" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-medium text-foreground">
                {t(m.antigravityVaultHeading)}
              </h3>
              {activeStorageModeLabel ? (
                <span className="rounded-full bg-muted px-2.5 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
                  {activeStorageModeLabel}
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(m.antigravityVaultDescription)}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            disabled={disabled || offline || query.isFetching || isMutating}
            loading={query.isFetching && !query.isLoading}
            onClick={() => {
              setFeedbackError(null);
              void query.refetch();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.antigravityVaultRefresh)}
          </Button>
          <Button
            disabled={!canMutate || isMutating || isUnsupportedError}
            loading={saveCurrentMutation.isPending}
            onClick={() => {
              setFeedbackError(null);
              saveCurrentMutation.mutate();
            }}
            size="compact"
            tone="primary"
            type="button"
          >
            {t(m.antigravityVaultSaveCurrent)}
          </Button>
        </div>
      </div>

      {offline ? (
        <div className="mt-3">
          <FormFeedback tone="info">
            {t(m.antigravityVaultOfflineHint)}
          </FormFeedback>
        </div>
      ) : null}

      {vault && currentAccount ? (
        <div className="mt-4 rounded-xl border border-border/60 bg-muted/35 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(m.antigravityVaultCurrentLabel)}
              </div>
              {currentAccount.present ? (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <span
                    className="min-w-0 max-w-full truncate text-sm font-medium text-foreground"
                    title={currentAccountTitle ?? undefined}
                  >
                    {currentAccountTitle}
                  </span>
                  {currentAccount.email &&
                  currentAccount.email !== currentAccountTitle ? (
                    <span className="break-all text-xs text-muted-foreground">
                      {currentAccount.email}
                    </span>
                  ) : null}
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-[11px] font-medium",
                      currentAccount.saved
                        ? "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
                        : "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]",
                    )}
                  >
                    {currentAccount.saved
                      ? t(m.antigravityVaultCurrentSaved)
                      : t(m.antigravityVaultCurrentUnsaved)}
                  </span>
                </div>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t(m.antigravityVaultCurrentUnsigned)}
                </p>
              )}
            </div>
            {currentStorageModeLabel ? (
              <span className="shrink-0 rounded-full bg-card px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground shadow-outline">
                {currentStorageModeLabel}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {feedbackError ? (
        <div className="mt-3">
          <FormFeedback tone="danger">{feedbackError}</FormFeedback>
        </div>
      ) : null}

      {statusNotice ? (
        <p
          aria-live="polite"
          className="mt-3 text-xs text-[var(--app-status-success-text)]"
          role="status"
        >
          {statusNotice}
        </p>
      ) : null}

      {query.isLoading ? (
        <p className="mt-4 text-sm text-muted-foreground" role="status">
          {t(m.antigravityVaultLoading)}
        </p>
      ) : query.isError ? (
        isUnsupportedError ? (
          <div className="mt-4">
            <FormFeedback tone="info">
              {t(m.antigravityVaultUnsupported)}
            </FormFeedback>
          </div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <FormFeedback tone="danger">
              {vaultErrorMessage(query.error, t(m.antigravityVaultLoadFailed))}
            </FormFeedback>
            <Button
              onClick={() => void query.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        )
      ) : accounts.length === 0 ? (
        <p className="mt-4 rounded-xl border border-dashed border-border/70 px-4 py-4 text-sm text-muted-foreground">
          {t(m.antigravityVaultEmpty)}
        </p>
      ) : (
        <div className="mt-4 flex flex-col gap-3">
          {accounts.map((account, index) => {
            const geminiReset = resolveBucketResetAt(
              account.bucket_cooldowns,
              "gemini",
              nowMs,
            );
            const thirdPartyReset = resolveBucketResetAt(
              account.bucket_cooldowns,
              "3p",
              nowMs,
            );
            const hasCooldownToReset =
              Boolean(geminiReset || thirdPartyReset) ||
              account.status === "rate_limited" ||
              account.status === "auth_expired";
            const isRenaming = renamingId === account.id;
            const isSwitchingThis =
              selectMutation.isPending &&
              selectMutation.variables?.id === account.id;
            const accountStorageLabel = storageModeLabel(
              account.storage_mode,
              t,
            );
            const usageRequests =
              typeof account.usage?.requests === "number" &&
              Number.isFinite(account.usage.requests)
                ? account.usage.requests
                : 0;

            return (
              <div
                key={account.id}
                className={cn(
                  "flex flex-col gap-3 rounded-xl border px-4 py-3.5 transition-colors duration-150 motion-reduce:transition-none",
                  account.is_active
                    ? "border-[var(--app-status-success-border)] bg-muted/25"
                    : "border-border/60 bg-card",
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    {isRenaming ? (
                      <form
                        className="flex flex-wrap items-center gap-2"
                        onSubmit={(event) => handleRenameSubmit(event, account)}
                      >
                        <input
                          aria-label={t(m.antigravityVaultRenamePlaceholder)}
                          className={renameInputClassName}
                          maxLength={120}
                          onChange={(event) =>
                            setRenameValue(event.target.value)
                          }
                          onCompositionEnd={() => {
                            isRenameComposingRef.current = false;
                          }}
                          onCompositionStart={() => {
                            isRenameComposingRef.current = true;
                          }}
                          onKeyDown={(event) => {
                            if (
                              isRenameComposingRef.current ||
                              event.nativeEvent.isComposing ||
                              event.keyCode === 229
                            ) {
                              if (event.key === "Enter") {
                                event.preventDefault();
                              }
                              return;
                            }
                            if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              setRenamingId(null);
                              setRenameValue("");
                            }
                          }}
                          placeholder={t(m.antigravityVaultRenamePlaceholder)}
                          ref={renameInputRef}
                          required
                          type="text"
                          value={renameValue}
                        />
                        <Button
                          disabled={
                            !renameValue.trim() || updateMutation.isPending
                          }
                          loading={updateMutation.isPending}
                          size="compact"
                          tone="primary"
                          type="submit"
                        >
                          {t(m.antigravityVaultRenameSave)}
                        </Button>
                        <Button
                          onClick={() => {
                            setRenamingId(null);
                            setRenameValue("");
                          }}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.subscriptionPoolCancelAdd)}
                        </Button>
                      </form>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="min-w-0 max-w-full truncate text-sm font-medium text-foreground"
                          title={account.display_name}
                        >
                          {account.display_name}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          #{account.priority}
                        </span>
                        {account.is_active ? (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--app-status-success-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--app-status-success-text)]">
                            <span
                              aria-hidden="true"
                              className="size-1.5 rounded-full bg-app-success"
                            />
                            {t(m.antigravityVaultActiveBadge)}
                          </span>
                        ) : null}
                        {!account.enabled ||
                        account.status === "auth_expired" ? (
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-[11px] font-medium",
                              accountStatusTone(account.status),
                            )}
                          >
                            {statusLabel(account.status)}
                          </span>
                        ) : null}
                        {accountStorageLabel ? (
                          <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                            {accountStorageLabel}
                          </span>
                        ) : null}
                      </div>
                    )}

                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                      {account.email ? (
                        <span className="break-all">{account.email}</span>
                      ) : null}
                      <span>
                        {t(m.subscriptionPoolUsageLine, {
                          input: formatCompactTokens(
                            account.usage?.input_tokens ?? 0,
                          ),
                          output: formatCompactTokens(
                            account.usage?.output_tokens ?? 0,
                          ),
                          requests: String(usageRequests),
                        })}
                      </span>
                    </div>
                  </div>

                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {!account.is_active ? (
                      <Button
                        aria-label={t(m.antigravityVaultSwitchAria, {
                          label: account.display_name,
                        })}
                        disabled={!canMutate || !account.enabled || isMutating}
                        loading={isSwitchingThis}
                        onClick={() => {
                          setFeedbackError(null);
                          selectMutation.mutate(account);
                        }}
                        size="compact"
                        tone="primary"
                        type="button"
                      >
                        {t(m.antigravityVaultSwitchButton)}
                      </Button>
                    ) : null}

                    {accounts.length > 1 ? (
                      <>
                        <Button
                          aria-label={t(m.subscriptionPoolMoveUp, {
                            label: account.display_name,
                          })}
                          disabled={!canMutate || isMutating || index <= 0}
                          onClick={() => handleReorder(index, -1)}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.subscriptionPoolPriorityUp)}
                        </Button>
                        <Button
                          aria-label={t(m.subscriptionPoolMoveDown, {
                            label: account.display_name,
                          })}
                          disabled={
                            !canMutate ||
                            isMutating ||
                            index >= accounts.length - 1
                          }
                          onClick={() => handleReorder(index, 1)}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.subscriptionPoolPriorityDown)}
                        </Button>
                      </>
                    ) : null}

                    {!isRenaming ? (
                      <Button
                        aria-label={t(m.antigravityVaultRenameAria, {
                          label: account.display_name,
                        })}
                        disabled={!canMutate || isMutating}
                        onClick={() => {
                          setRenamingId(account.id);
                          setRenameValue(account.display_name);
                        }}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        {t(m.antigravityVaultRename)}
                      </Button>
                    ) : null}

                    {hasCooldownToReset ? (
                      <Button
                        aria-label={t(m.subscriptionPoolResetCooldownAria, {
                          label: account.display_name,
                        })}
                        data-voice-risk="confirm"
                        disabled={!canMutate || isMutating}
                        onClick={() => resetCooldownMutation.mutate(account.id)}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        {t(m.subscriptionPoolResetCooldown)}
                      </Button>
                    ) : null}

                    <Button
                      aria-label={t(
                        account.enabled
                          ? m.subscriptionPoolDisableAria
                          : m.subscriptionPoolEnableAria,
                        { label: account.display_name },
                      )}
                      disabled={!canMutate || isMutating}
                      onClick={() =>
                        updateMutation.mutate({
                          accountId: account.id,
                          body: { enabled: !account.enabled },
                        })
                      }
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      {account.enabled
                        ? t(m.subscriptionPoolDisable)
                        : t(m.subscriptionPoolEnable)}
                    </Button>

                    <Button
                      aria-describedby={
                        account.is_active ? activeGuardHintId : undefined
                      }
                      aria-label={t(m.subscriptionPoolRemoveAria, {
                        label: account.display_name,
                      })}
                      data-voice-risk="never"
                      disabled={!canMutate || isMutating || account.is_active}
                      onClick={() => {
                        setRemoveError(null);
                        setStatusNotice(null);
                        setPendingRemove(account);
                      }}
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      {t(m.subscriptionPoolRemove)}
                    </Button>
                  </div>
                </div>

                <BucketCooldownBadges
                  bucketCooldowns={account.bucket_cooldowns}
                  formatRemaining={formatRemaining}
                  nowMs={nowMs}
                  t={t}
                />

                {account.is_active ? (
                  <p
                    className="text-xs text-muted-foreground"
                    id={activeGuardHintId}
                  >
                    {t(m.antigravityVaultActiveRemoveHint)}
                  </p>
                ) : null}

                {account.last_error ? (
                  <p className="rounded-lg bg-muted/45 px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {account.last_error}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {pendingRemove ? (
        <ConfirmDialog
          confirmLabel={t(m.antigravityVaultRemoveConfirmAction)}
          description={t(m.antigravityVaultRemoveConfirmDescription, {
            label: pendingRemove.display_name,
          })}
          error={removeError}
          onCancel={() => {
            setRemoveError(null);
            setPendingRemove(null);
          }}
          onConfirm={() => {
            setRemoveError(null);
            deleteMutation.mutate(pendingRemove);
          }}
          pending={deleteMutation.isPending}
          returnFocusTo={() =>
            cardRef.current?.querySelector<HTMLElement>(
              "button:not([disabled])",
            ) ?? null
          }
          title={t(m.antigravityVaultRemoveConfirmTitle, {
            label: pendingRemove.display_name,
          })}
        />
      ) : null}
    </div>
  );
}
