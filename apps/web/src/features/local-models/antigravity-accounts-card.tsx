import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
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
import { localModelsMessages as m } from "./local-models.messages";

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

function bucketToneClass(usedPercent: number): string {
  if (usedPercent >= 100) {
    return "bg-[var(--app-status-danger-surface)] text-app-danger";
  }
  if (usedPercent >= 80) {
    return "bg-[var(--app-status-warning-surface)] text-app-warning";
  }
  return "bg-[var(--app-status-success-surface)] text-app-success";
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
  tenantId,
}: {
  computerId?: string;
  offline: boolean;
  tenantId: string;
}) {
  const t = useT();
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
      (b) =>
        b.used_percent >= 100 &&
        Boolean(b.resets_at) &&
        Date.parse(b.resets_at ?? "") > nowMs,
    ),
  );

  useEffect(() => {
    if (!hasActiveResetCountdown) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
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
  const currentPrimary =
    currentAccount?.email?.trim() ||
    currentAccount?.display_name?.trim() ||
    (currentAccount?.present ? t(m.antigravityCurrentUnknown) : null);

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
          onClick={() => void query.refetch()}
          size="compact"
          tone="secondary"
        >
          {t(m.antigravityAccountsRefresh)}
        </Button>
      </div>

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
            const isCurrent = acct.is_active || Boolean(acct.is_selected);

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
                  <div className="flex flex-wrap gap-1.5">
                    {buckets.map((bucket) => {
                      const bucketName = formatBucketLabel(bucket, t);
                      const countdown =
                        bucket.used_percent >= 100 && bucket.resets_at
                          ? formatResetCountdown(bucket.resets_at, nowMs, t)
                          : null;
                      return (
                        <span
                          key={bucket.id}
                          className={cn(
                            "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums",
                            bucketToneClass(bucket.used_percent),
                          )}
                        >
                          {countdown
                            ? t(m.antigravityQuotaExhausted, {
                                bucket: bucketName,
                                countdown,
                              })
                            : t(m.antigravityQuotaUsed, {
                                bucket: bucketName,
                                percent: bucket.used_percent,
                              })}
                        </span>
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
          {currentAccount?.present && currentPrimary ? (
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
