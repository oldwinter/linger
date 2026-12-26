import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { invalidateLocalComputersQuery } from "@/features/local-computer/local-computer-queries";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  antigravityAccountsQueryOptions,
  type AntigravityQuotaBucket,
} from "./antigravity-accounts-queries";
import { runtimeOverrideEnvVarNames } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";

export interface AntigravityRuntimeIdentity {
  account_email?: string;
  executable_override?: string;
  executable_override_source?: "config" | "env";
}

function formatResetCountdown(
  resetsAt: string,
  nowMs: number,
  t: Translate,
): string | null {
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  const totalSeconds = Math.max(1, Math.ceil((targetMs - nowMs) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return t(m.antigravityCountdownHoursMinutes, { hours, minutes });
  }
  if (minutes > 0) {
    return t(m.antigravityCountdownMinutesSeconds, { minutes, seconds });
  }
  return t(m.antigravityCountdownSeconds, { seconds });
}

function formatBucketLabel(
  bucket: AntigravityQuotaBucket,
  t: Translate,
): string {
  const family =
    bucket.bucket === "gemini"
      ? t(m.antigravityBucketGemini)
      : bucket.bucket === "3p"
        ? t(m.antigravityBucketThirdParty)
        : t(m.antigravityBucketAll);
  if (bucket.window === "5h") {
    return `${family} · ${t(m.antigravityWindowFiveHours)}`;
  }
  if (bucket.window === "weekly") {
    return `${family} · ${t(m.antigravityWindowWeekly)}`;
  }
  return family;
}

function bucketBarColorVar(usedPercent: number): string {
  if (usedPercent >= 100) return "var(--telemetry-bad)";
  if (usedPercent >= 80) return "var(--telemetry-warn)";
  return "var(--telemetry-ok)";
}

function bucketTextToneClass(usedPercent: number): string {
  if (usedPercent >= 100) return "text-[var(--app-status-danger-text)]";
  if (usedPercent >= 80) return "text-[var(--app-status-warning-text)]";
  return "text-foreground";
}

function orderQuotaBuckets(
  buckets: readonly AntigravityQuotaBucket[],
): readonly AntigravityQuotaBucket[] {
  const familyOrder = (bucket: AntigravityQuotaBucket["bucket"]) =>
    bucket === "gemini" ? 0 : bucket === "3p" ? 1 : 2;
  const windowOrder = (window: AntigravityQuotaBucket["window"]) =>
    window === "5h" ? 0 : window === "weekly" ? 1 : 2;
  return [...buckets].sort(
    (left, right) =>
      familyOrder(left.bucket) - familyOrder(right.bucket) ||
      windowOrder(left.window) - windowOrder(right.window),
  );
}

function inspectErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TeamHubError && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export function AntigravityAccountsCard({
  computerId,
  offline,
  runtime,
  simpleMode = false,
  tenantId,
}: {
  computerId?: string;
  offline: boolean;
  runtime?: AntigravityRuntimeIdentity;
  simpleMode?: boolean;
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const { client } = useTeamHubRuntime();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const query = useQuery({
    ...antigravityAccountsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(tenantId && computerId) && !offline,
  });

  const data = query.data;
  const accounts = data?.accounts ?? [];
  const hasActiveResetCountdown = accounts.some((acct) =>
    (acct.quota_buckets ?? []).some(
      (b) => Boolean(b.resets_at) && Date.parse(b.resets_at ?? "") > nowMs,
    ),
  );

  useEffect(() => {
    if (!hasActiveResetCountdown) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [hasActiveResetCountdown]);

  if (!computerId) return null;

  if (
    query.isError &&
    query.error instanceof TeamHubError &&
    query.error.code === "FORBIDDEN"
  ) {
    return null;
  }

  const unsupported =
    query.isError &&
    query.error instanceof TeamHubError &&
    query.error.code === "ANTIGRAVITY_VAULT_UNSUPPORTED";

  const source = data?.source ?? "native_single";
  const currentAccount = data?.current_account;
  const runtimeAccountEmail = runtime?.account_email?.trim();
  const runtimeOverridePath = runtime?.executable_override?.trim();
  const runtimeOverrideSource = runtime?.executable_override_source;
  const hasAnyActiveAccount = accounts.some((acct) => acct.is_active);
  const displayedActiveAccount =
    source === "orca"
      ? (accounts.find((acct) => acct.is_active) ??
        accounts.find((acct) => Boolean(acct.is_selected)))
      : undefined;
  const displayedActiveEmail =
    source === "orca"
      ? displayedActiveAccount?.email?.trim()
      : currentAccount?.email?.trim();
  const hasRuntimeAccountMismatch = Boolean(
    !runtimeOverridePath &&
    runtimeAccountEmail &&
    displayedActiveEmail &&
    runtimeAccountEmail.toLowerCase() !== displayedActiveEmail.toLowerCase(),
  );
  const hostSignedIn = Boolean(currentAccount?.present);
  const currentPrimary = hostSignedIn
    ? currentAccount?.email?.trim() ||
      currentAccount?.display_name?.trim() ||
      (!runtimeOverridePath ? runtimeAccountEmail : undefined) ||
      t(m.antigravityCurrentUnknown)
    : null;

  const description =
    source === "orca"
      ? t(m.antigravityAccountsDescriptionOrca)
      : data?.orca_installed
        ? t(m.antigravityAccountsDescriptionNativeWithOrca)
        : t(m.antigravityAccountsDescriptionNative);

  return (
    <div
      className="rounded-2xl bg-card p-5 shadow-outline"
      data-antigravity-accounts=""
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/65">
              <RuntimeLogo size={16} type="antigravity" />
            </span>
            <h2 className="text-base font-medium text-foreground">
              {t(m.antigravityAccountsHeading)}
            </h2>
            {data ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {source === "orca"
                  ? t(m.antigravitySourceOrca)
                  : t(m.antigravitySourceAgyCli)}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        </div>

        <Button
          disabled={offline || query.isFetching}
          onClick={() => {
            void query.refetch();
            void invalidateLocalComputersQuery(queryClient, tenantId);
          }}
          size="compact"
          tone="secondary"
        >
          {t(m.antigravityAccountsRefresh)}
        </Button>
      </div>

      {runtimeOverridePath ? (
        <div
          className="mt-4 rounded-xl border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface)/60 px-3.5 py-2.5 text-xs text-(--app-status-warning-text)"
          data-antigravity-runtime-override=""
        >
          <p className="font-medium select-text">
            {runtimeAccountEmail
              ? t(m.antigravityRuntimeOverrideWithAccount, {
                  email: runtimeAccountEmail,
                  path: runtimeOverridePath,
                })
              : t(m.antigravityRuntimeOverrideOnly, {
                  path: runtimeOverridePath,
                })}
          </p>
          {!simpleMode &&
          (runtimeOverrideSource === "env" ||
            runtimeOverrideSource === "config") ? (
            <p className="mt-1 text-[11px] opacity-90">
              {runtimeOverrideSource === "env"
                ? t(m.antigravityRuntimeOverrideEnvNote, {
                    envVar: runtimeOverrideEnvVarNames.antigravity,
                  })
                : t(m.antigravityRuntimeOverrideConfigNote)}
            </p>
          ) : null}
        </div>
      ) : hasRuntimeAccountMismatch && runtimeAccountEmail ? (
        <div
          className="mt-4 rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground"
          data-antigravity-runtime-mismatch=""
        >
          {t(m.antigravityRuntimeActiveMismatch, {
            email: runtimeAccountEmail,
          })}
        </div>
      ) : null}

      {offline ? (
        <div className="mt-4">
          <FormFeedback tone="info">{t(m.antigravityOfflineHint)}</FormFeedback>
        </div>
      ) : query.isPending ? (
        <p className="mt-4 text-xs text-muted-foreground">
          {t(m.antigravityAccountsLoading)}
        </p>
      ) : unsupported ? (
        <div className="mt-4">
          <FormFeedback tone="info">{t(m.antigravityUnsupported)}</FormFeedback>
        </div>
      ) : query.isError ? (
        <div className="mt-4">
          <FormFeedback tone="danger">
            {inspectErrorMessage(
              query.error,
              t(m.antigravityAccountsLoadFailed),
            )}
          </FormFeedback>
        </div>
      ) : source === "orca" && accounts.length > 0 ? (
        <ul
          className="mt-4 divide-y divide-border/55 overflow-hidden rounded-xl border border-border/60"
          data-antigravity-account-list=""
        >
          {accounts.map((acct) => {
            const label =
              acct.display_name.trim() || acct.email?.trim() || acct.id;
            const subtitle =
              acct.email?.trim() && acct.email.trim() !== label
                ? acct.email.trim()
                : null;
            const buckets = acct.quota_buckets ?? [];
            const isCurrent = hasAnyActiveAccount
              ? acct.is_active
              : Boolean(acct.is_selected);

            return (
              <li
                key={acct.id}
                className={cn(
                  "flex flex-col gap-2 px-4 py-3",
                  isCurrent ? "bg-muted/35" : "bg-transparent",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {label}
                      </span>
                      {isCurrent ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[11px] font-medium text-app-success">
                          <span className="size-1.5 rounded-full bg-app-success" />
                          {t(m.antigravityActiveBadge)}
                        </span>
                      ) : null}
                    </div>
                    {subtitle ? (
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {subtitle}
                      </p>
                    ) : null}
                  </div>
                </div>

                {buckets.length > 0 ? (
                  <div
                    className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                    data-antigravity-quota-grid=""
                  >
                    {orderQuotaBuckets(buckets).map((bucket) => {
                      const bucketName = formatBucketLabel(bucket, t);
                      const clampedPct = Math.min(
                        100,
                        Math.max(0, Math.round(bucket.used_percent)),
                      );
                      const countdown = bucket.resets_at
                        ? formatResetCountdown(bucket.resets_at, nowMs, t)
                        : null;
                      const isExhausted = bucket.used_percent >= 100;
                      const summaryText =
                        isExhausted && countdown
                          ? t(m.antigravityQuotaExhausted, {
                              bucket: bucketName,
                              countdown,
                            })
                          : t(m.antigravityQuotaUsed, {
                              bucket: bucketName,
                              percent: bucket.used_percent,
                            });
                      return (
                        <div
                          className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2"
                          data-antigravity-quota-bar={bucket.id}
                          key={bucket.id}
                        >
                          <div className="flex flex-wrap items-baseline justify-between gap-1.5 text-[11px] tabular-nums">
                            <span
                              className={cn(
                                "font-medium tabular-nums",
                                bucketTextToneClass(bucket.used_percent),
                              )}
                            >
                              {summaryText}
                            </span>
                            {!isExhausted && countdown ? (
                              <span
                                className="font-mono text-[10px] text-muted-foreground tabular-nums"
                                data-antigravity-quota-countdown=""
                              >
                                {t(m.antigravityQuotaResetsIn, { countdown })}
                              </span>
                            ) : null}
                          </div>
                          <div
                            aria-label={summaryText}
                            aria-valuemax={100}
                            aria-valuemin={0}
                            aria-valuenow={clampedPct}
                            className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted"
                            role="progressbar"
                          >
                            <div
                              className="h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
                              style={{
                                backgroundColor: bucketBarColorVar(
                                  bucket.used_percent,
                                ),
                                width: `${clampedPct}%`,
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <div
          className="mt-4 rounded-xl border border-border/60 bg-muted/20 px-4 py-3"
          data-antigravity-current=""
        >
          <p className="text-xs font-medium text-muted-foreground">
            {t(m.antigravityCurrentLabel)}
          </p>
          {hostSignedIn && currentPrimary ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">
                {currentPrimary}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--app-status-success-surface)] px-2 py-0.5 text-[11px] font-medium text-app-success">
                <span className="size-1.5 rounded-full bg-app-success" />
                {t(m.antigravitySignedInBadge)}
              </span>
            </div>
          ) : (
            <p className="mt-1.5 text-xs text-muted-foreground">
              {t(m.antigravityCurrentUnsigned)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
