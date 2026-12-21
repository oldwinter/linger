import {
  ArrowRight01Icon,
  Cancel01Icon,
  CpuIcon,
  Pulse01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  ContextRingGauge,
  contextOccupancyTone,
  hasValidExactContextOccupancy,
} from "@/components/ui/telemetry-viz";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { DesktopPowerAwakeIndicator } from "@/features/local-computer/desktop-power-awake-indicator";
import { appNames } from "@/features/local-computer/runtime-app-names";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { antigravityAccountsQueryOptions } from "@/features/local-models/antigravity-accounts-queries";
import { modelSourceQueryOptions } from "@/features/local-models/model-source-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { OPEN_COMPOSER_CONTEXT_GAUGE_EVENT } from "../chat/composer-context-gauge";
import { roomContextTelemetryQueryOptions } from "../room-queries";

import {
  computeActionCenterSummary,
  countNeedsYouOutsideRoom,
  type ActionCenterTab,
} from "../action-center/action-center-summary";
import {
  normalizeNeedsYouInbox,
  useNeedsYouInbox,
} from "../action-center/use-needs-you-inbox";
import { useRecentlyCompletedTasks } from "../action-center/use-recently-completed-tasks";
import {
  awayRecap,
  awayRecapVisible,
  readAwayRecapDismissal,
  subscribeAwayRecapDismissal,
  writeAwayRecapDismissal,
  type AwayRecap,
} from "../away-recap";
import { beginCatchUp, readCatchUpWalk } from "../catch-up";
import { roomListMessages } from "../room-list.messages";
import { navigationMessages as m } from "../room-navigation.messages";
import { useRoomActivity } from "../use-room-activity";
import { RECENTLY_COMPLETED_TTL_MS } from "../working-now";

type StatusBarNeedsYouUrgency = "high" | "ambient" | "in-room";

function resolveNeedsYouUrgency(
  externalNeedsYouCount: number,
  actionCenterHidden: boolean,
): StatusBarNeedsYouUrgency {
  if (externalNeedsYouCount === 0) return "in-room";
  if (actionCenterHidden) return "high";
  return "ambient";
}

function formatAwaySummary(recap: AwayRecap, t: ReturnType<typeof useT>) {
  const messages = t(roomListMessages.awayRecapNewMessages, {
    count: recap.messageCount,
  });
  if (recap.mentionCount === 0) {
    return t(roomListMessages.awayRecapStripSummary, { messages });
  }
  return t(roomListMessages.awayRecapStripSummaryWithMentions, {
    mentions: t(roomListMessages.awayRecapMentions, {
      count: recap.mentionCount,
    }),
    messages,
  });
}

/**
 * 24px ambient status strip along the bottom edge of the desktop/web shell.
 * Surfaces Local Computer online status, model quota / active runtime, and
 * right-aligned activity reminders (away recap / catch-up, recently completed
 * tasks, and live running / needs-you workload) without adding critical-path
 * latency.
 */
export function AmbientStatusBar({
  accountId,
  actionCenterHidden = false,
  activeRoomId,
  onOpenActionCenter,
  rooms,
  tenantId,
}: {
  readonly accountId?: string;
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

  const modelSourceQuery = useQuery({
    ...modelSourceQueryOptions(client, tenantId, primaryComputerId),
    enabled: Boolean(primaryComputerId) && canQueryApi,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const antigravityAccountsQuery = useQuery({
    ...antigravityAccountsQueryOptions(client, tenantId, primaryComputerId),
    enabled: Boolean(primaryComputerId) && canQueryApi,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });

  const activeRoomContextQuery = useQuery({
    ...roomContextTelemetryQueryOptions(client, tenantId, activeRoomId ?? ""),
    enabled: Boolean(activeRoomId) && canQueryApi,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 15_000,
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

  const recentlyCompleted = useRecentlyCompletedTasks({
    enabled: Boolean(tenantId) && rooms.length > 0 && canQueryApi,
    runningTasks,
    tenantId,
    ttlMs: RECENTLY_COMPLETED_TTL_MS,
  });
  const latestCompleted =
    recentlyCompleted.items.length > 0
      ? recentlyCompleted.items[recentlyCompleted.items.length - 1]
      : undefined;

  const recap = useMemo(
    () => awayRecap(rooms, activeRoomId),
    [activeRoomId, rooms],
  );
  const recapScopeKey = `${accountId}:${tenantId}`;
  const [recapDismissal, setRecapDismissal] = useState<{
    at: string | null;
    scopeKey: string;
  }>(() => ({
    at: readAwayRecapDismissal(accountId, tenantId),
    scopeKey: recapScopeKey,
  }));
  const awayRecapDismissedAt =
    recapDismissal.scopeKey === recapScopeKey
      ? recapDismissal.at
      : readAwayRecapDismissal(accountId, tenantId);
  useEffect(
    () =>
      subscribeAwayRecapDismissal(accountId, tenantId, (cutoff) => {
        setRecapDismissal({ at: cutoff, scopeKey: `${accountId}:${tenantId}` });
      }),
    [accountId, tenantId],
  );
  const roomDeckEnabled = useCoreModuleEnabled("room-deck");
  const showingAwayRecap =
    roomDeckEnabled && awayRecapVisible(recap, awayRecapDismissedAt);
  const catchUpCount = useMemo(() => beginCatchUp(rooms).rooms.length, [rooms]);
  const storedCatchUp = accountId
    ? readCatchUpWalk(accountId, tenantId)
    : undefined;
  const remainingCatchUpCount =
    storedCatchUp && storedCatchUp.index < storedCatchUp.rooms.length
      ? storedCatchUp.rooms.length - storedCatchUp.index
      : 0;
  const catchUpLink =
    roomDeckEnabled && (catchUpCount > 0 || remainingCatchUpCount > 0)
      ? {
          ariaLabel:
            catchUpCount > 0
              ? t(roomListMessages.catchUpChats, { count: catchUpCount })
              : t(roomListMessages.resumeCatchUpChats, {
                  count: remainingCatchUpCount,
                }),
          count: catchUpCount > 0 ? catchUpCount : remainingCatchUpCount,
          label: t(
            catchUpCount > 0
              ? roomListMessages.catchUp
              : roomListMessages.resumeCatchUp,
          ),
        }
      : null;

  function dismissAwayRecap() {
    const cutoff = recap.newestAt ?? new Date().toISOString();
    writeAwayRecapDismissal(accountId, tenantId, cutoff);
    setRecapDismissal({ at: cutoff, scopeKey: recapScopeKey });
  }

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

  // Active model source display.
  const quotaView = useMemo(() => {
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
        label: t(m.statusModelSource, { label: detail }),
      };
    }

    const readyRuntime = primaryOnlineComputer?.runtimes.find(
      (runtime) => runtime.status === "ready",
    );
    if (readyRuntime) {
      return {
        label: t(m.statusModelSource, { label: appNames[readyRuntime.type] }),
      };
    }

    return null;
  }, [modelSourceQuery.data?.status, primaryOnlineComputer?.runtimes, t]);

  const activeRoomContext = useMemo(() => {
    if (!activeRoomId) return null;
    const items = activeRoomContextQuery.data?.items ?? [];
    let best: {
      readonly occupancyPct: number;
      readonly thresholdPct: number | null;
    } | null = null;
    for (const item of items) {
      if (!hasValidExactContextOccupancy(item)) continue;
      const pct = item.last_usage?.occupancy_pct;
      if (pct == null || !Number.isFinite(pct)) continue;
      const thresholdPct =
        item.compaction_threshold_tokens &&
        item.context_window &&
        item.compaction_threshold_tokens < item.context_window
          ? (item.compaction_threshold_tokens / item.context_window) * 100
          : null;
      if (!best || pct > best.occupancyPct) {
        best = { occupancyPct: pct, thresholdPct };
      }
    }
    return best;
  }, [activeRoomContextQuery.data?.items, activeRoomId]);

  const highQuotaAlert = useMemo(() => {
    const accounts = antigravityAccountsQuery.data?.accounts ?? [];
    if (accounts.length === 0) return null;
    const activeAccounts = accounts.filter(
      (account) => account.is_active || account.is_selected,
    );
    const candidates = activeAccounts.length > 0 ? activeAccounts : accounts;
    let highest: {
      readonly bucket: string;
      readonly usedPercent: number;
      readonly resetsAt?: string;
    } | null = null;
    for (const account of candidates) {
      for (const bucket of account.quota_buckets ?? []) {
        if (
          typeof bucket.used_percent === "number" &&
          Number.isFinite(bucket.used_percent) &&
          (!highest || bucket.used_percent > highest.usedPercent)
        ) {
          highest = {
            bucket: bucket.bucket,
            usedPercent: bucket.used_percent,
            resetsAt: bucket.resets_at,
          };
        }
      }
    }
    if (!highest || highest.usedPercent < 70) return null;
    const isCooldown = highest.usedPercent >= 100;
    return {
      ...highest,
      isCooldown,
    };
  }, [antigravityAccountsQuery.data?.accounts]);

  const encodedTenant = encodeURIComponent(tenantId);
  const modelsSettingsPath = primaryComputerId
    ? `/t/${encodedTenant}/settings/models?computer=${encodeURIComponent(primaryComputerId)}`
    : `/t/${encodedTenant}/settings/models`;
  const hasAwayOrCatchUp = showingAwayRecap || Boolean(catchUpLink);
  const hasLeadingRightReminder = hasAwayOrCatchUp || Boolean(latestCompleted);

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
              title={quotaView.label}
              to={`/t/${encodedTenant}/settings/models`}
            >
              <Icon className="shrink-0 opacity-75" icon={CpuIcon} size={12} />
              <span className="truncate">{quotaView.label}</span>
            </Link>
          </>
        ) : null}

        {activeRoomContext && activeRoomId ? (
          <>
            {computerStatus || quotaView ? (
              <span
                aria-hidden="true"
                className="h-3 w-px shrink-0 bg-border/80"
              />
            ) : null}
            <button
              aria-label={t(m.statusContextAria, {
                percent: String(Math.round(activeRoomContext.occupancyPct)),
              })}
              className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-testid="status-bar-context"
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
                    detail: { roomId: activeRoomId },
                  }),
                );
              }}
              title={t(m.statusContextAria, {
                percent: String(Math.round(activeRoomContext.occupancyPct)),
              })}
              type="button"
            >
              <ContextRingGauge
                percent={activeRoomContext.occupancyPct}
                size={12}
                state="exact"
                strokeWidth={1.75}
                thresholdPct={activeRoomContext.thresholdPct}
              />
              <span
                className={cn(
                  "tabular-nums",
                  contextOccupancyTone(
                    activeRoomContext.occupancyPct,
                    activeRoomContext.thresholdPct,
                  ) === "bad"
                    ? "text-[var(--telemetry-bad)]"
                    : contextOccupancyTone(
                          activeRoomContext.occupancyPct,
                          activeRoomContext.thresholdPct,
                        ) === "warn"
                      ? "text-[var(--telemetry-warn)]"
                      : undefined,
                )}
              >
                {Math.round(activeRoomContext.occupancyPct)}%
              </span>
            </button>
          </>
        ) : null}

        {highQuotaAlert ? (
          <>
            {computerStatus || quotaView || activeRoomContext ? (
              <span
                aria-hidden="true"
                className="h-3 w-px shrink-0 bg-border/80"
              />
            ) : null}
            <Link
              className="inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-testid="status-bar-quota-alert"
              title={t(m.statusQuotaAlertTooltip, {
                bucket: highQuotaAlert.bucket,
                percent: String(Math.round(highQuotaAlert.usedPercent)),
              })}
              to={modelsSettingsPath}
            >
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{
                  backgroundColor:
                    highQuotaAlert.isCooldown ||
                    highQuotaAlert.usedPercent >= 90
                      ? "var(--telemetry-bad)"
                      : "var(--telemetry-warn)",
                }}
              />
              <span className="tabular-nums">
                {highQuotaAlert.isCooldown
                  ? t(m.statusQuotaCooldown)
                  : t(m.statusQuotaHigh, {
                      percent: String(Math.round(highQuotaAlert.usedPercent)),
                    })}
              </span>
            </Link>
          </>
        ) : null}
      </div>

      <div className="flex min-w-0 items-center justify-end gap-1.5">
        {showingAwayRecap ? (
          <div
            className="inline-flex h-5 min-w-0 max-w-72 items-center gap-0.5 rounded px-1 transition-colors hover:bg-app-hover"
            data-testid="status-bar-away-recap"
          >
            <Link
              aria-label={
                catchUpLink?.ariaLabel ??
                t(roomListMessages.catchUpChats, { count: recap.roomCount })
              }
              className="inline-flex h-5 min-w-0 items-center gap-1 rounded px-1 text-app-ink transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              title={formatAwaySummary(recap, t)}
              to={`/t/${encodedTenant}/rooms/catch-up`}
            >
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-app-info"
              />
              <span className="truncate font-medium">
                {formatAwaySummary(recap, t)}
              </span>
              <span className="hidden shrink-0 text-app-muted xl:inline">
                {" · "}
                {catchUpLink?.label ?? t(roomListMessages.catchUp)}
              </span>
              <Icon
                className="shrink-0 text-app-muted"
                icon={ArrowRight01Icon}
                size={11}
              />
            </Link>
            <button
              aria-label={t(roomListMessages.dismissRecap)}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded text-app-muted transition-colors hover:bg-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-testid="status-bar-dismiss-recap"
              data-voice-close
              onClick={dismissAwayRecap}
              title={t(roomListMessages.dismiss)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={10} />
            </button>
          </div>
        ) : catchUpLink ? (
          <Link
            aria-label={catchUpLink.ariaLabel}
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="status-bar-catch-up"
            to={`/t/${encodedTenant}/rooms/catch-up`}
          >
            <span className="font-medium">{catchUpLink.label}</span>
            <span className="text-app-muted">{catchUpLink.count}</span>
            <Icon
              className="shrink-0 text-app-muted"
              icon={ArrowRight01Icon}
              size={11}
            />
          </Link>
        ) : null}

        {latestCompleted ? (
          <>
            {hasAwayOrCatchUp ? (
              <span
                aria-hidden="true"
                className="h-3 w-px shrink-0 bg-border/80"
              />
            ) : null}
            <div
              className="inline-flex h-5 min-w-0 max-w-52 items-center gap-0.5 rounded px-1 transition-colors hover:bg-app-hover"
              data-testid="status-bar-completed"
            >
              <Link
                aria-label={`${t(roomListMessages.pulseJustCompleted)}: ${latestCompleted.title}`}
                className="inline-flex h-5 min-w-0 items-center gap-1 rounded px-1 text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                to={`/t/${encodedTenant}/rooms/${encodeURIComponent(latestCompleted.originRoomId)}/chat`}
              >
                <Icon
                  className="shrink-0 text-(--app-status-success-text)"
                  icon={Tick02Icon}
                  size={11}
                />
                <span className="truncate">
                  <span className="font-medium text-(--app-status-success-text)">
                    {t(roomListMessages.pulseJustCompleted)}
                  </span>
                  {" · "}
                  {latestCompleted.title}
                </span>
              </Link>
              <button
                aria-label={t(roomListMessages.pulseDismissCompleted, {
                  title: latestCompleted.title,
                })}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded text-app-muted transition-colors hover:bg-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                data-voice-close
                onClick={() =>
                  recentlyCompleted.dismissTask(latestCompleted.taskId)
                }
                type="button"
              >
                <Icon icon={Cancel01Icon} size={10} />
              </button>
            </div>
          </>
        ) : null}

        {hasLeadingRightReminder ? (
          <span aria-hidden="true" className="h-3 w-px shrink-0 bg-border/80" />
        ) : null}

        <DesktopPowerAwakeIndicator tenantId={tenantId} variant="statusbar" />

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
                {t(m.statusRunningCount, {
                  count: activitySummary.runningCount,
                })}
              </span>
            </>
          ) : (
            <>
              <Icon
                className="shrink-0 opacity-70"
                icon={Pulse01Icon}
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
      </div>
    </footer>
  );
}
