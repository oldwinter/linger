import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Select, SelectItem } from "@/components/ui/select";
import { appNames } from "@/features/local-computer/computer-readiness";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { type Translate, translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  AntigravityNativeVaultCard,
  BucketCooldownBadges,
  minBucketCooldownRemainingMs,
  storageModeLabel,
} from "./antigravity-vault-section";
import { localModelsMessages as m } from "./local-models.messages";
import {
  createSubscriptionAccount,
  deleteSubscriptionAccount,
  resetSubscriptionAccountCooldown,
  type SubscriptionAccount,
  type SubscriptionAccountRuntime,
  type SubscriptionAccountStatus,
  subscriptionAccountsQueryKey,
  subscriptionAccountsQueryOptions,
  updateSubscriptionAccount,
} from "./subscription-accounts-queries";

const POOL_RUNTIMES: readonly SubscriptionAccountRuntime[] = [
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
];

const inputClassName =
  "h-9 w-full rounded-xl border border-transparent bg-muted/50 px-3 text-sm text-foreground transition-[background-color,border-color,box-shadow] duration-150 placeholder:text-app-placeholder hover:bg-muted/75 focus:border-foreground/15 focus:bg-card focus:shadow-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none";

function accountStatusTone(
  status: SubscriptionAccountStatus | null | undefined,
) {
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

export function formatCountdown(
  isoTimestamp: string,
  nowMs: number,
  t: Translate = translate,
): string | null {
  const targetMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(targetMs)) return null;
  const remainingSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1_000));
  if (remainingSec <= 0) return null;
  const hours = Math.floor(remainingSec / 3_600);
  const minutes = Math.floor((remainingSec % 3_600) / 60);
  const seconds = remainingSec % 60;
  if (hours > 0) {
    return t(m.subscriptionPoolCountdownHoursMinutes, { hours, minutes });
  }
  if (minutes > 0) {
    return t(m.subscriptionPoolCountdownMinutesSeconds, { minutes, seconds });
  }
  return t(m.subscriptionPoolCountdownSeconds, { seconds });
}

function formatCompactTokens(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function runtimeDisplayName(runtime: string | null | undefined): string {
  if (runtime && Object.hasOwn(appNames, runtime)) {
    return appNames[runtime as keyof typeof appNames];
  }
  return typeof runtime === "string" ? runtime : "";
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof TeamHubError && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export function SubscriptionAccountsPanel({
  antigravityAvailable = false,
  computerId,
  defaultRuntime = "claude",
  disabled,
  offline = false,
  tenantId,
}: {
  antigravityAvailable?: boolean;
  computerId?: string;
  defaultRuntime?: SubscriptionAccountRuntime;
  disabled: boolean;
  offline?: boolean;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const runtimeFieldId = useId();
  const labelFieldId = useId();
  const homeDirFieldId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  const [adding, setAdding] = useState(false);
  const [runtime, setRuntime] =
    useState<SubscriptionAccountRuntime>(defaultRuntime);
  const [label, setLabel] = useState("");
  const [homeDir, setHomeDir] = useState("");
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [pendingRemoveAccount, setPendingRemoveAccount] =
    useState<SubscriptionAccount | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const query = useQuery({
    ...subscriptionAccountsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(computerId),
  });

  const accounts = Array.isArray(query.data?.accounts)
    ? query.data.accounts
    : [];
  const summary = query.data?.summary;
  const viewerIsOwner = query.data?.viewer_is_owner ?? false;
  const canMutate = Boolean(computerId && viewerIsOwner && !disabled);

  const activeCooldownRemainingMs = accounts.reduce<number | null>(
    (minRemaining, acct) => {
      let next = minRemaining;
      const bucketMin = minBucketCooldownRemainingMs(
        acct.bucket_cooldowns,
        nowMs,
      );
      if (bucketMin !== null) {
        next = next === null ? bucketMin : Math.min(next, bucketMin);
      }
      if (acct.status === "rate_limited" && acct.cooldown_until) {
        const targetMs = Date.parse(acct.cooldown_until);
        if (Number.isFinite(targetMs)) {
          const remaining = targetMs - nowMs;
          if (remaining > 0) {
            next = next === null ? remaining : Math.min(next, remaining);
          }
        }
      }
      return next;
    },
    null,
  );
  const hasActiveCooldown = activeCooldownRemainingMs !== null;
  const fastCountdownTick =
    activeCooldownRemainingMs !== null && activeCooldownRemainingMs < 3_600_000;
  const hadActiveCooldownRef = useRef(false);

  useEffect(() => {
    if (!hasActiveCooldown) {
      if (hadActiveCooldownRef.current && computerId) {
        hadActiveCooldownRef.current = false;
        void queryClient.invalidateQueries({
          queryKey: subscriptionAccountsQueryKey(tenantId, computerId),
        });
      }
      return;
    }
    hadActiveCooldownRef.current = true;
    const tickMs = fastCountdownTick ? 1_000 : 30_000;
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, tickMs);
    return () => window.clearInterval(interval);
  }, [computerId, fastCountdownTick, hasActiveCooldown, queryClient, tenantId]);

  const invalidatePool = () =>
    computerId
      ? queryClient.invalidateQueries({
          queryKey: subscriptionAccountsQueryKey(tenantId, computerId),
        })
      : Promise.resolve();

  const createMutation = useMutation({
    mutationFn: () =>
      createSubscriptionAccount(client, tenantId, computerId!, {
        label: label.trim(),
        runtime,
        ...(homeDir.trim() ? { home_dir: homeDir.trim() } : {}),
      }),
    onError: (error) => {
      setFeedbackError(errorMessage(error, t(m.subscriptionPoolActionFailed)));
    },
    onSuccess: async () => {
      setFeedbackError(null);
      setLabel("");
      setHomeDir("");
      setAdding(false);
      await invalidatePool();
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      accountId,
      body,
    }: {
      accountId: string;
      body: Parameters<typeof updateSubscriptionAccount>[4];
    }) =>
      updateSubscriptionAccount(client, tenantId, computerId!, accountId, body),
    onError: (error) => {
      setFeedbackError(errorMessage(error, t(m.subscriptionPoolActionFailed)));
    },
    onSuccess: async () => {
      setFeedbackError(null);
      await invalidatePool();
    },
  });

  const resetMutation = useMutation({
    mutationFn: (accountId: string) =>
      resetSubscriptionAccountCooldown(
        client,
        tenantId,
        computerId!,
        accountId,
      ),
    onError: (error) => {
      setFeedbackError(errorMessage(error, t(m.subscriptionPoolActionFailed)));
    },
    onSuccess: async () => {
      setFeedbackError(null);
      await invalidatePool();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (account: SubscriptionAccount) =>
      deleteSubscriptionAccount(client, tenantId, computerId!, account.id),
    onError: (error) => {
      const message = errorMessage(error, t(m.subscriptionPoolActionFailed));
      setFeedbackError(message);
      setRemoveError(message);
    },
    onSuccess: async (_data, account) => {
      setFeedbackError(null);
      setRemoveError(null);
      setPendingRemoveAccount(null);
      setStatusNotice(
        t(m.subscriptionPoolRemovedNotice, { label: account.label }),
      );
      await invalidatePool();
    },
  });

  if (!computerId) return null;

  const isMutating =
    createMutation.isPending ||
    updateMutation.isPending ||
    resetMutation.isPending ||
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

  const handleSubmitAdd = (event: FormEvent) => {
    event.preventDefault();
    if (!label.trim() || !canMutate || isMutating) return;
    createMutation.mutate();
  };

  const reorderAccount = (account: SubscriptionAccount, direction: -1 | 1) => {
    const siblings = accounts.filter(
      (item) => item.runtime === account.runtime,
    );
    const index = siblings.findIndex((item) => item.id === account.id);
    const swap = siblings[index + direction];
    if (!swap) return;
    const nextPriority =
      swap.priority === account.priority
        ? Math.max(1, account.priority + direction)
        : swap.priority;
    updateMutation.mutate({
      accountId: account.id,
      body: { priority: nextPriority },
    });
  };

  const showAntigravityVault = Boolean(
    computerId &&
    viewerIsOwner &&
    (antigravityAvailable ||
      defaultRuntime === "antigravity" ||
      accounts.some((item) => item.runtime === "antigravity")),
  );

  return (
    <div className="flex flex-col gap-4">
      {showAntigravityVault ? (
        <AntigravityNativeVaultCard
          computerId={computerId}
          disabled={disabled}
          formatRemaining={formatCountdown}
          offline={offline}
          tenantId={tenantId}
        />
      ) : null}

      <div
        className="rounded-2xl bg-card p-4 shadow-outline sm:p-5"
        ref={panelRef}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-medium text-foreground">
              {t(m.subscriptionPoolHeading)}
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(m.subscriptionPoolDescription)}
            </p>
          </div>
          {canMutate ? (
            <Button
              aria-expanded={adding}
              disabled={isMutating}
              onClick={() => {
                setFeedbackError(null);
                if (!adding) {
                  setRuntime(defaultRuntime);
                }
                setAdding((open) => !open);
              }}
              size="compact"
              tone={adding ? "secondary" : "primary"}
              type="button"
            >
              {adding
                ? t(m.subscriptionPoolCancelAdd)
                : t(m.subscriptionPoolAddButton)}
            </Button>
          ) : null}
        </div>

        {summary && summary.total_profiles > 0 ? (
          <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-xl bg-muted/45 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">
                {t(m.subscriptionPoolStatReady)}
              </div>
              <div className="mt-0.5 text-sm font-medium text-foreground">
                {summary.ready_profiles} / {summary.total_profiles}
              </div>
            </div>
            <div className="rounded-xl bg-muted/45 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">
                {t(m.subscriptionPoolStatCooling)}
              </div>
              <div className="mt-0.5 text-sm font-medium text-foreground">
                {summary.rate_limited_profiles}
              </div>
            </div>
            <div className="rounded-xl bg-muted/45 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">
                {t(m.subscriptionPoolStatRequests)}
              </div>
              <div className="mt-0.5 text-sm font-medium text-foreground">
                {summary.total_requests}
              </div>
            </div>
            <div className="rounded-xl bg-muted/45 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">
                {t(m.subscriptionPoolStatTokens)}
              </div>
              <div className="mt-0.5 font-mono text-xs font-medium text-foreground">
                {formatCompactTokens(summary.total_input_tokens)} /{" "}
                {formatCompactTokens(summary.total_output_tokens)}
              </div>
            </div>
          </div>
        ) : null}

        {adding && canMutate ? (
          <form
            className="mt-4 rounded-xl border border-border/60 bg-muted/25 p-4"
            onSubmit={handleSubmitAdd}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label
                  className="mb-1 block text-xs font-medium text-foreground"
                  htmlFor={runtimeFieldId}
                >
                  {t(m.subscriptionPoolFieldRuntime)}
                </label>
                <Select
                  aria-label={t(m.subscriptionPoolFieldRuntime)}
                  className="h-9 w-full rounded-xl border border-input px-3 text-sm hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
                  id={runtimeFieldId}
                  onValueChange={(next) =>
                    setRuntime(next as SubscriptionAccountRuntime)
                  }
                  value={runtime}
                  variant="field"
                >
                  {POOL_RUNTIMES.map((item) => (
                    <SelectItem key={item} value={item}>
                      {appNames[item]}
                    </SelectItem>
                  ))}
                </Select>
              </div>
              <div>
                <label
                  className="mb-1 block text-xs font-medium text-foreground"
                  htmlFor={labelFieldId}
                >
                  {t(m.subscriptionPoolFieldLabel)}
                </label>
                <input
                  className={inputClassName}
                  id={labelFieldId}
                  maxLength={120}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder={t(m.subscriptionPoolFieldLabelPlaceholder)}
                  required
                  type="text"
                  value={label}
                />
              </div>
              <div>
                <label
                  className="mb-1 block text-xs font-medium text-foreground"
                  htmlFor={homeDirFieldId}
                >
                  {t(m.subscriptionPoolFieldHomeDir)}
                </label>
                <input
                  className={inputClassName}
                  id={homeDirFieldId}
                  maxLength={1024}
                  onChange={(event) => setHomeDir(event.target.value)}
                  placeholder={t(m.subscriptionPoolFieldHomeDirPlaceholder)}
                  type="text"
                  value={homeDir}
                />
              </div>
            </div>
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button
                disabled={!label.trim() || createMutation.isPending}
                loading={createMutation.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {t(m.subscriptionPoolSaveButton)}
              </Button>
            </div>
          </form>
        ) : null}

        {feedbackError ? (
          <div className="mt-3">
            <FormFeedback tone="danger">{feedbackError}</FormFeedback>
          </div>
        ) : null}

        {statusNotice ? (
          <p
            aria-live="polite"
            className="mt-3 text-xs text-(--app-status-success-text)"
            role="status"
          >
            {statusNotice}
          </p>
        ) : null}

        {query.isLoading ? (
          <p className="mt-4 text-sm text-muted-foreground" role="status">
            {t(m.subscriptionPoolLoading)}
          </p>
        ) : query.isError ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <FormFeedback tone="danger">
              {t(m.subscriptionPoolLoadFailed)}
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
        ) : accounts.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed border-border/70 px-4 py-4 text-sm text-muted-foreground">
            {t(m.subscriptionPoolEmpty)}
          </p>
        ) : (
          <div className="mt-4 divide-y divide-border/55 overflow-hidden rounded-xl border border-border/60">
            {accounts.map((account) => {
              const siblings = accounts.filter(
                (item) => item.runtime === account.runtime,
              );
              const siblingIndex = siblings.findIndex(
                (item) => item.id === account.id,
              );
              const countdown =
                account.status === "rate_limited" && account.cooldown_until
                  ? formatCountdown(account.cooldown_until, nowMs, t)
                  : null;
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
                  className="flex flex-col gap-2.5 px-4 py-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65">
                        <RuntimeLogo size={18} type={account.runtime} />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className="min-w-0 max-w-full truncate text-sm font-medium text-foreground"
                            title={account.label}
                          >
                            {account.label}
                          </span>
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {runtimeDisplayName(account.runtime)} · #
                            {account.priority}
                          </span>
                          {account.is_native_active ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-success-text)]">
                              <span
                                aria-hidden="true"
                                className="size-1.5 rounded-full bg-app-success"
                              />
                              {t(m.antigravityVaultActiveBadge)}
                            </span>
                          ) : null}
                          {accountStorageLabel ? (
                            <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                              {accountStorageLabel}
                            </span>
                          ) : null}
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-[11px] font-medium",
                              accountStatusTone(account.status),
                            )}
                          >
                            {statusLabel(account.status)}
                          </span>
                          {countdown ? (
                            <span className="font-mono text-[11px] text-[var(--app-status-warning-text)]">
                              {t(m.subscriptionPoolResetsIn, {
                                countdown,
                              })}
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                          {account.account_email ? (
                            <span className="break-all">
                              {account.account_email}
                            </span>
                          ) : null}
                          {account.home_dir ? (
                            <span className="break-all font-mono">
                              {account.home_dir}
                            </span>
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
                    </div>

                    {canMutate ? (
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {siblings.length > 1 ? (
                          <>
                            <Button
                              aria-label={t(m.subscriptionPoolMoveUp, {
                                label: account.label,
                              })}
                              disabled={isMutating || siblingIndex <= 0}
                              onClick={() => reorderAccount(account, -1)}
                              size="compact"
                              tone="ghost"
                              type="button"
                            >
                              {t(m.subscriptionPoolPriorityUp)}
                            </Button>
                            <Button
                              aria-label={t(m.subscriptionPoolMoveDown, {
                                label: account.label,
                              })}
                              disabled={
                                isMutating ||
                                siblingIndex >= siblings.length - 1
                              }
                              onClick={() => reorderAccount(account, 1)}
                              size="compact"
                              tone="ghost"
                              type="button"
                            >
                              {t(m.subscriptionPoolPriorityDown)}
                            </Button>
                          </>
                        ) : null}
                        {account.status === "rate_limited" ||
                        account.status === "auth_expired" ||
                        minBucketCooldownRemainingMs(
                          account.bucket_cooldowns,
                          nowMs,
                        ) !== null ? (
                          <Button
                            aria-label={t(m.subscriptionPoolResetCooldownAria, {
                              label: account.label,
                            })}
                            data-voice-risk="confirm"
                            disabled={isMutating}
                            onClick={() => resetMutation.mutate(account.id)}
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
                            { label: account.label },
                          )}
                          disabled={isMutating}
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
                          aria-label={t(m.subscriptionPoolRemoveAria, {
                            label: account.label,
                          })}
                          data-voice-risk="never"
                          disabled={isMutating}
                          onClick={() => {
                            setRemoveError(null);
                            setStatusNotice(null);
                            setPendingRemoveAccount(account);
                          }}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.subscriptionPoolRemove)}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  {account.bucket_cooldowns &&
                  Object.keys(account.bucket_cooldowns).length > 0 ? (
                    <BucketCooldownBadges
                      bucketCooldowns={account.bucket_cooldowns}
                      formatRemaining={formatCountdown}
                      nowMs={nowMs}
                      t={t}
                    />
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

        {pendingRemoveAccount ? (
          <ConfirmDialog
            confirmLabel={t(m.subscriptionPoolRemoveConfirmAction)}
            description={t(m.subscriptionPoolRemoveConfirmDescription, {
              label: pendingRemoveAccount.label,
              runtime: runtimeDisplayName(pendingRemoveAccount.runtime),
            })}
            error={removeError}
            onCancel={() => {
              setRemoveError(null);
              setPendingRemoveAccount(null);
            }}
            onConfirm={() => {
              setRemoveError(null);
              deleteMutation.mutate(pendingRemoveAccount);
            }}
            pending={deleteMutation.isPending}
            returnFocusTo={() =>
              panelRef.current?.querySelector<HTMLElement>(
                "button:not([disabled])",
              ) ?? null
            }
            title={t(m.subscriptionPoolRemoveConfirmTitle, {
              label: pendingRemoveAccount.label,
            })}
          />
        ) : null}
      </div>
    </div>
  );
}
