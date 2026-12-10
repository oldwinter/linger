import { Activity01Icon, CpuIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { appNames } from "@/features/local-computer/computer-readiness";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { modelSourceQueryOptions } from "@/features/local-models/model-source-queries";
import { subscriptionAccountsQueryOptions } from "@/features/local-models/subscription-accounts-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  computeActionCenterSummary,
  countNeedsYouOutsideRoom,
  type ActionCenterTab,
} from "../action-center/action-center-summary";
import {
  normalizeNeedsYouInbox,
  useNeedsYouInbox,
} from "../action-center/use-needs-you-inbox";
import { navigationMessages as m } from "../room-navigation.messages";
import { useRoomActivity } from "../use-room-activity";

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

type StatusBarNeedsYouUrgency = "high" | "ambient" | "in-room";

function resolveNeedsYouUrgency(
  externalNeedsYouCount: number,
  actionCenterHidden: boolean,
): StatusBarNeedsYouUrgency {
  if (externalNeedsYouCount === 0) return "in-room";
  if (actionCenterHidden) return "high";
  return "ambient";
}

/**
 * 24px ambient status strip along the bottom edge of the desktop/web shell.
 * Surfaces Local Computer online status, model quota / active runtime, and
 * live running / needs-you workload without adding critical-path latency.
 */
export function AmbientStatusBar({
  actionCenterHidden = false,
  activeRoomId,
  onOpenActionCenter,
  rooms,
  tenantId,
}: {
  readonly actionCenterHidden?: boolean;
  readonly activeRoomId?: string;
  readonly onOpenActionCenter: (tab?: ActionCenterTab) => void;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const canListComputers =
    Boolean(tenantId) && typeof client.listTenantLocalComputers === "function";
  const canQueryApi =
    Boolean(tenantId) && typeof client.api?.GET === "function";

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: canListComputers,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });

  const computers = useMemo(
    () => computersQuery.data?.items ?? [],
    [computersQuery.data?.items],
  );
  const onlineComputers = useMemo(
    () => computers.filter((computer) => computer.status === "online"),
    [computers],
  );
  const primaryOnlineComputer = onlineComputers[0];
  const primaryComputerId = primaryOnlineComputer?.computer_id ?? "";

  const subscriptionPoolQuery = useQuery({
    ...subscriptionAccountsQueryOptions(client, tenantId, primaryComputerId),
    enabled: Boolean(primaryComputerId) && canQueryApi,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const modelSourceQuery = useQuery({
    ...modelSourceQueryOptions(client, tenantId, primaryComputerId),
    enabled: Boolean(primaryComputerId) && canQueryApi,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const { failedRoomIds, runningRoomIds, runningTasks } = useRoomActivity(
    tenantId,
    Boolean(tenantId) && rooms.length > 0 && canQueryApi,
    { intervalMs: 15_000 },
  );
  const needsYouInbox = useNeedsYouInbox(tenantId, canQueryApi);
  const activitySummary = useMemo(
    () =>
      computeActionCenterSummary({
        failedRoomIds,
        inbox: normalizeNeedsYouInbox(needsYouInbox.data),
        rooms: [...rooms],
        runningRoomIds,
        runningTasks,
      }),
    [failedRoomIds, needsYouInbox.data, rooms, runningRoomIds, runningTasks],
  );
  const externalNeedsYouCount = countNeedsYouOutsideRoom(
    activitySummary,
    activeRoomId,
  );
  const needsYouUrgency = resolveNeedsYouUrgency(
    externalNeedsYouCount,
    actionCenterHidden,
  );

  // Computer online status label and tone (omit while the initial probe is pending
  // so fresh loads never flash "No computer connected" before inventory arrives).
  const computerStatus: {
    readonly dotClass: string;
    readonly label: string;
  } | null = useMemo(() => {
    if (canListComputers && computersQuery.isPending && !computersQuery.data) {
      return null;
    }
    if (onlineComputers.length > 1) {
      return {
        dotClass: "bg-app-success",
        label: t(m.statusComputersOnline, {
          online: onlineComputers.length,
          total: computers.length,
        }),
      };
    }
    if (primaryOnlineComputer) {
      return {
        dotClass: "bg-app-success",
        label: t(m.statusComputerOnline, {
          name: primaryOnlineComputer.display_name,
        }),
      };
    }
    if (computers.length > 0) {
      return {
        dotClass: "bg-(--app-status-warning-text)",
        label: t(m.statusComputerOffline),
      };
    }
    return {
      dotClass: "bg-app-muted/50",
      label: t(m.statusNoComputer),
    };
  }, [
    canListComputers,
    computers.length,
    computersQuery.data,
    computersQuery.isPending,
    onlineComputers.length,
    primaryOnlineComputer,
    t,
  ]);

  // Model quota / active model source display.
  const quotaView = useMemo(() => {
    const summary = subscriptionPoolQuery.data?.summary;
    if (summary && summary.total_profiles > 0) {
      const readyRatio = Math.max(
        0,
        Math.min(1, summary.ready_profiles / summary.total_profiles),
      );
      const barTone =
        summary.ready_profiles === 0
          ? "bg-app-danger"
          : summary.rate_limited_profiles > 0
            ? "bg-(--app-status-warning-text)"
            : "bg-app-success";
      const totalTokens =
        summary.total_input_tokens + summary.total_output_tokens;
      const label =
        summary.rate_limited_profiles > 0
          ? t(m.statusQuotaCooling, {
              cooling: summary.rate_limited_profiles,
              ready: summary.ready_profiles,
              total: summary.total_profiles,
            })
          : t(m.statusQuotaReady, {
              ready: summary.ready_profiles,
              total: summary.total_profiles,
            });
      return {
        barTone,
        label,
        ratio: readyRatio,
        tokensLabel:
          totalTokens > 0
            ? t(m.statusQuotaTokens, {
                tokens: formatCompactTokens(totalTokens),
              })
            : null,
      };
    }

    const sourceStatus = modelSourceQuery.data?.status;
    if (sourceStatus) {
      const modeLabel =
        sourceStatus.mode === "local"
          ? t(m.statusModelSourceLocal)
          : sourceStatus.mode === "byok"
            ? t(m.statusModelSourceByok)
            : sourceStatus.runtime in appNames
              ? appNames[sourceStatus.runtime]
              : sourceStatus.runtime;
      const detail = sourceStatus.runtime_model
        ? `${modeLabel} · ${sourceStatus.runtime_model}`
        : modeLabel;
      return {
        barTone: null,
        label: t(m.statusModelSource, { label: detail }),
        ratio: null,
        tokensLabel: null,
      };
    }

    const readyRuntime = primaryOnlineComputer?.runtimes.find(
      (runtime) => runtime.status === "ready",
    );
    if (readyRuntime) {
      return {
        barTone: null,
        label: t(m.statusModelSource, { label: appNames[readyRuntime.type] }),
        ratio: null,
        tokensLabel: null,
      };
    }

    return null;
  }, [
    modelSourceQuery.data?.status,
    primaryOnlineComputer?.runtimes,
    subscriptionPoolQuery.data?.summary,
    t,
  ]);

  const encodedTenant = encodeURIComponent(tenantId);

  return (
    <footer
      aria-label={t(m.statusBarLabel)}
      className="ambient-status-bar hidden h-6 shrink-0 items-center justify-between gap-3 border-t border-border/70 bg-card px-2.5 text-[11px] leading-none text-app-muted tabular-nums select-none md:flex"
      data-testid="ambient-status-bar"
    >
      <div className="flex min-w-0 items-center gap-2">
        {computerStatus ? (
          <Link
            className="inline-flex h-5 max-w-56 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="status-bar-computer"
            title={computerStatus.label}
            to={`/t/${encodedTenant}/settings/computers`}
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                computerStatus.dotClass,
              )}
            />
            <span className="truncate">{computerStatus.label}</span>
          </Link>
        ) : null}

        {quotaView ? (
          <>
            {computerStatus ? (
              <span
                aria-hidden="true"
                className="h-3 w-px shrink-0 bg-border/80"
              />
            ) : null}
            <Link
              className="inline-flex h-5 max-w-80 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-testid="status-bar-quota"
              title={
                quotaView.tokensLabel
                  ? `${quotaView.label} · ${quotaView.tokensLabel}`
                  : quotaView.label
              }
              to={`/t/${encodedTenant}/settings/models`}
            >
              <Icon className="shrink-0 opacity-75" icon={CpuIcon} size={12} />
              {quotaView.ratio !== null && quotaView.barTone ? (
                <span
                  aria-hidden="true"
                  className="inline-flex h-1.5 w-8 shrink-0 overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className={cn("h-full rounded-full", quotaView.barTone)}
                    style={{ width: `${Math.round(quotaView.ratio * 100)}%` }}
                  />
                </span>
              ) : null}
              <span className="truncate">{quotaView.label}</span>
              {quotaView.tokensLabel ? (
                <span className="hidden shrink-0 opacity-75 lg:inline">
                  · {quotaView.tokensLabel}
                </span>
              ) : null}
            </Link>
          </>
        ) : null}
      </div>

      <button
        className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        data-testid="status-bar-activity"
        onClick={() =>
          onOpenActionCenter(
            activitySummary.runningCount > 0 ? "running" : "needs-you",
          )
        }
        type="button"
      >
        {activitySummary.runningCount > 0 ? (
          <>
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-app-success motion-safe:animate-pulse"
            />
            <span className="font-medium text-app-ink">
              {t(m.statusRunningCount, { count: activitySummary.runningCount })}
            </span>
          </>
        ) : (
          <>
            <Icon
              className="shrink-0 opacity-70"
              icon={Activity01Icon}
              size={12}
            />
            <span>{t(m.statusIdle)}</span>
          </>
        )}
        {activitySummary.needsYouCount > 0 ? (
          needsYouUrgency === "high" ? (
            <span
              className="inline-flex h-4 items-center rounded-full bg-(--app-unread) px-1.5 text-[10px] font-semibold text-(--app-unread-foreground)"
              data-testid="status-bar-needs-you"
              data-urgency="high"
            >
              {t(m.statusNeedsYouCount, {
                count: activitySummary.needsYouCount,
              })}
            </span>
          ) : (
            <span
              className={cn(
                "inline-flex h-4 items-center gap-1 rounded-full bg-muted px-1.5 text-[10px] font-medium",
                needsYouUrgency === "ambient"
                  ? "text-app-ink"
                  : "text-app-muted",
              )}
              data-testid="status-bar-needs-you"
              data-urgency={needsYouUrgency}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  needsYouUrgency === "ambient"
                    ? "bg-app-warning"
                    : "bg-app-muted/60",
                )}
              />
              <span>
                {t(m.statusNeedsYouCount, {
                  count: activitySummary.needsYouCount,
                })}
              </span>
            </span>
          )
        ) : null}
      </button>
    </footer>
  );
}
