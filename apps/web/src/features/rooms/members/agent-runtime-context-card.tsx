import {
  Activity01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  ContextRingGauge,
  SegmentedBar,
  contextOccupancyTone,
  formatCompactTokens,
  formatDurationMs,
  hasValidExactContextOccupancy,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import { establishedExternalConnections } from "@/features/apps/connection-state";
import { externalConnectionsQueryOptions as connectedAppsQuery } from "@/features/apps/connected-apps-queries";
import { agentMcpServersQueryKey } from "@/features/apps/agent-mcp-servers-section";
import {
  createPrivacyRouterClient,
  normalizeSessionAuditSummary,
  type PrivacyRouterClient,
} from "@/features/privacy-router/api";
import { usePrivacyRouterOverview } from "@/features/privacy-router/queries";
import { agentSkillBindingsQueryOptions } from "@/features/skills/skills-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubTenantAgent,
  TeamHubTenantUsageRecentRun,
} from "@/features/teamhub/teamhub-types";
import { normalizeRecentRuns } from "@/features/usage-telemetry/usage-telemetry-normalize";
import { tenantUsageSummaryQueryOptions as agentUsageSummaryQuery } from "@/features/usage-telemetry/usage-telemetry-queries";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  AGENT_INFO_CARD_SURFACE_CLASS,
  AGENT_INFO_INTERACTIVE_CARD_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
} from "../task-sidebar/right-sidebar-layout";
import { EstimatedContextSourcesSection } from "../chat/estimated-context-sources";
import { normalizeRoomContextTelemetryItem } from "../context-telemetry-normalizer";
import { roomContextTelemetryQueryOptions } from "../room-queries";
import { agentInfoMessages as m } from "./agent-info.messages";

export interface AgentRuntimeContextCardProps {
  readonly actorId: string;
  readonly client: TeamHubClient;
  readonly defaultOpen?: boolean;
  readonly privacyClientOverride?: PrivacyRouterClient;
  readonly registration?: TeamHubTenantAgent;
  readonly roomId?: string;
  readonly tenantId: string;
}

/**
 * Collapsible "Runtime & Context" card in the Agent Info Details tab.
 * Surfaces active room context occupancy, a last-10-runs token/duration bar
 * sparkline (with failure markers), mounted capabilities counts, and Privacy
 * Airlock session counters when active.
 */
export function AgentRuntimeContextCard({
  actorId,
  client,
  defaultOpen = true,
  privacyClientOverride,
  registration,
  roomId,
  tenantId,
}: AgentRuntimeContextCardProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const computerId = registration?.runtime?.placement?.computer_id;

  const canQueryApi = typeof client.api?.GET === "function";

  const roomTelemetryQuery = useQuery({
    ...roomContextTelemetryQueryOptions(client, tenantId, roomId ?? ""),
    enabled: Boolean(open && canQueryApi && tenantId && roomId),
  });

  const usageSummaryQuery = useQuery({
    ...agentUsageSummaryQuery(client, tenantId, {
      range: "30d",
      agentActorId: actorId,
    }),
    enabled: Boolean(open && canQueryApi && tenantId && actorId),
    retry: false,
  });

  const skillBindingsQuery = useQuery({
    ...agentSkillBindingsQueryOptions(client, tenantId, actorId),
    enabled: Boolean(open && canQueryApi && tenantId && actorId),
    retry: false,
  });

  const mcpServersQuery = useQuery({
    queryKey: agentMcpServersQueryKey(tenantId, actorId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers", {
          params: { path: { tenantId, agentId: actorId } },
        }),
      ),
    enabled: Boolean(open && canQueryApi && tenantId && actorId),
    staleTime: 60_000,
    retry: false,
  });

  const connectionsQuery = useQuery({
    ...connectedAppsQuery(client),
    enabled: Boolean(open && canQueryApi),
    retry: false,
  });

  const privacyClient = useMemo(
    () =>
      privacyClientOverride ??
      createPrivacyRouterClient({
        tenantId,
        computerId: computerId ?? "",
      }),
    [computerId, privacyClientOverride, tenantId],
  );
  const privacyOverviewQuery = usePrivacyRouterOverview(
    privacyClient,
    tenantId,
    computerId ?? "",
    Boolean(open && (computerId || privacyClientOverride)),
  );

  const roomTelemetry = useMemo(() => {
    if (!Array.isArray(roomTelemetryQuery.data?.items)) return undefined;
    const found = roomTelemetryQuery.data.items.find(
      (item) => item?.agent_actor_id === actorId,
    );
    return found
      ? (normalizeRoomContextTelemetryItem(found) ?? undefined)
      : undefined;
  }, [actorId, roomTelemetryQuery.data?.items]);

  const recentRuns = useMemo(() => {
    const runs = normalizeRecentRuns(usageSummaryQuery.data?.recent_runs);
    // Backend returns newest first; render chronologically left → right.
    return [...runs].slice(0, 10).reverse();
  }, [usageSummaryQuery.data?.recent_runs]);

  const kpi = usageSummaryQuery.data?.kpi;

  const skillCount = useMemo(() => {
    const ids = new Set<string>();
    const registrationBindings = Array.isArray(registration?.skill_bindings)
      ? registration.skill_bindings
      : [];
    for (const item of registrationBindings) {
      if (item?.skill_id) ids.add(item.skill_id);
    }
    const fetchedBindings = Array.isArray(skillBindingsQuery.data?.items)
      ? skillBindingsQuery.data.items
      : [];
    for (const item of fetchedBindings) {
      if (item && item.enabled !== false && item.skill?.skill_id) {
        ids.add(item.skill.skill_id);
      }
    }
    return ids.size;
  }, [registration?.skill_bindings, skillBindingsQuery.data?.items]);

  const mcpServerCount = useMemo(() => {
    const data = mcpServersQuery.data;
    if (!data) return 0;
    const own = (Array.isArray(data.servers) ? data.servers : []).filter(
      (server) => server?.enabled,
    ).length;
    const inherited = data.inherit_shared_mcps
      ? (Array.isArray(data.shared_servers) ? data.shared_servers : []).filter(
          (server) => server?.enabled,
        ).length
      : 0;
    return own + inherited;
  }, [mcpServersQuery.data]);

  const connectedAppCount = useMemo(
    () =>
      establishedExternalConnections(
        Array.isArray(connectionsQuery.data?.connections)
          ? connectionsQuery.data.connections
          : [],
      ).length,
    [connectionsQuery.data?.connections],
  );

  const sessionAudit = privacyOverviewQuery.data?.session_audit
    ? normalizeSessionAuditSummary(privacyOverviewQuery.data.session_audit)
    : undefined;
  const airlockActive = Boolean(
    sessionAudit &&
    sessionAudit.total_requests > 0 &&
    privacyOverviewQuery.data?.policy?.mode !== "off",
  );
  const airlockSegments: SegmentedBarSegment[] = useMemo(() => {
    if (!airlockActive || !sessionAudit) return [];
    return [
      {
        id: "allowed",
        label: t(m.airlockAllowed),
        value: sessionAudit.allowed_count,
        color: "var(--telemetry-ok)",
        formattedValue: String(sessionAudit.allowed_count),
      },
      {
        id: "masked",
        label: t(m.airlockMasked),
        value: sessionAudit.pseudonymized_count,
        color: "var(--telemetry-warn)",
        formattedValue: String(sessionAudit.pseudonymized_count),
      },
      {
        id: "blocked",
        label: t(m.airlockBlocked),
        value: sessionAudit.blocked_count,
        color: "var(--telemetry-bad)",
        formattedValue: String(sessionAudit.blocked_count),
      },
    ].filter((segment) => segment.value > 0);
  }, [airlockActive, sessionAudit, t]);

  const hasExactContext = hasValidExactContextOccupancy(roomTelemetry);
  const lastUsage = hasExactContext ? roomTelemetry?.last_usage : undefined;
  const effectiveAvailability =
    roomTelemetry?.availability === "exact" && !hasExactContext
      ? "unavailable"
      : (roomTelemetry?.availability ?? "unavailable");
  const occupancyPct =
    hasExactContext &&
    typeof lastUsage?.occupancy_pct === "number" &&
    Number.isFinite(lastUsage.occupancy_pct)
      ? lastUsage.occupancy_pct
      : null;
  const contextWindow =
    typeof roomTelemetry?.context_window === "number" &&
    Number.isFinite(roomTelemetry.context_window) &&
    roomTelemetry.context_window > 0
      ? roomTelemetry.context_window
      : undefined;
  const compactionThreshold =
    typeof roomTelemetry?.compaction_threshold_tokens === "number" &&
    Number.isFinite(roomTelemetry.compaction_threshold_tokens) &&
    roomTelemetry.compaction_threshold_tokens > 0
      ? roomTelemetry.compaction_threshold_tokens
      : undefined;
  const thresholdPct =
    compactionThreshold && contextWindow && compactionThreshold < contextWindow
      ? (compactionThreshold / contextWindow) * 100
      : null;
  const modelLabel =
    typeof roomTelemetry?.model === "string" ? roomTelemetry.model : undefined;
  const cacheHitPct =
    typeof lastUsage?.cache_hit_pct === "number" &&
    Number.isFinite(lastUsage.cache_hit_pct)
      ? lastUsage.cache_hit_pct
      : null;
  const occupancyTone =
    occupancyPct != null
      ? contextOccupancyTone(occupancyPct, thresholdPct)
      : "normal";

  return (
    <section
      aria-label={t(m.runtimeAndContext)}
      className={AGENT_INFO_SECTION_INSET_CLASS}
      data-testid="agent-runtime-context-card"
    >
      <button
        aria-expanded={open}
        className={`flex min-h-11 w-full items-center justify-between gap-3 px-4 py-3 text-left text-xs font-medium text-app-ink ${AGENT_INFO_INTERACTIVE_CARD_CLASS}`}
        data-testid="agent-runtime-context-toggle"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <span className="shrink-0 text-app-muted">
            <Icon icon={Activity01Icon} size={16} />
          </span>
          <span className="truncate">{t(m.runtimeAndContext)}</span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {!open && occupancyPct != null ? (
            <span className="text-[11px] font-normal text-muted-foreground tabular-nums">
              {Math.round(occupancyPct)}%
            </span>
          ) : null}
          <Icon
            className="shrink-0 text-app-muted"
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={16}
          />
        </span>
      </button>

      {open ? (
        <div
          className={`mt-2 space-y-3 p-3.5 text-xs ${AGENT_INFO_CARD_SURFACE_CLASS}`}
        >
          {/* Active Room Context Occupancy */}
          <div className="flex items-center gap-3">
            <ContextRingGauge
              percent={occupancyPct}
              size={30}
              state={effectiveAvailability}
              strokeWidth={3}
              thresholdPct={thresholdPct}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2 tabular-nums">
                <span className="font-medium text-foreground">
                  {occupancyPct != null &&
                  lastUsage &&
                  roomTelemetry?.context_window
                    ? t(m.runtimeContextOccupancyValue, {
                        used: formatCompactTokens(
                          lastUsage.context_used_tokens,
                        ),
                        window: formatCompactTokens(
                          roomTelemetry.context_window,
                        ),
                      })
                    : lastUsage
                      ? t(m.runtimeContextTokensOnly, {
                          used: formatCompactTokens(
                            lastUsage.context_used_tokens,
                          ),
                        })
                      : t(m.runtimeContextNoRoomData)}
                </span>
                {occupancyPct != null ? (
                  <span
                    className={cn(
                      "shrink-0 text-[11px] font-medium",
                      occupancyTone === "bad"
                        ? "text-[var(--telemetry-bad)]"
                        : occupancyTone === "warn"
                          ? "text-[var(--telemetry-warn)]"
                          : "text-muted-foreground",
                    )}
                  >
                    {Math.round(occupancyPct)}%
                  </span>
                ) : null}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                {modelLabel ? (
                  <span className="truncate">{modelLabel}</span>
                ) : null}
                {cacheHitPct != null ? (
                  <span>
                    {t(m.runtimeContextCacheHit, {
                      percent: String(Math.round(cacheHitPct)),
                    })}
                  </span>
                ) : null}
                {lastUsage?.kv_degraded_reason ? (
                  <span className="inline-flex items-center gap-1 text-foreground">
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: "var(--telemetry-warn)" }}
                    />
                    <span>{t(m.runtimeContextKvWarning)}</span>
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          {roomTelemetry?.estimated_context_breakdown ? (
            <EstimatedContextSourcesSection
              breakdown={roomTelemetry.estimated_context_breakdown}
            />
          ) : null}

          {/* Last 10 Runs Mini Bar Sparkline */}
          <div className="border-t border-border/70 pt-2.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-medium text-foreground">
                {t(m.runtimeRecentRunsTitle)}
              </span>
              {kpi && kpi.total_runs > 0 ? (
                <span className="text-muted-foreground tabular-nums">
                  {t(m.runtimeRecentRunsSummary, {
                    runs: kpi.total_runs,
                    tokens: formatCompactTokens(kpi.total_tokens),
                  })}
                </span>
              ) : null}
            </div>
            {recentRuns.length > 0 ? (
              <AgentRecentRunsSparkline runs={recentRuns} />
            ) : (
              <p className="mt-1.5 text-[11px] text-muted-foreground">
                {t(m.runtimeNoRecentRuns)}
              </p>
            )}
          </div>

          {/* Mounted Capabilities Strip */}
          <div
            className="border-t border-border/70 pt-2.5"
            data-testid="agent-mounted-capabilities"
          >
            <div className="mb-1.5 text-[11px] font-medium text-foreground">
              {t(m.mountedCapabilitiesTitle)}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] leading-4 tabular-nums">
              <span className="inline-flex h-5 items-center rounded-[4px] bg-muted px-1.5 text-secondary-foreground">
                {t(m.capabilitySkillsCount, { count: skillCount })}
              </span>
              <span className="inline-flex h-5 items-center rounded-[4px] bg-muted px-1.5 text-secondary-foreground">
                {t(m.capabilityMcpCount, { count: mcpServerCount })}
              </span>
              <span className="inline-flex h-5 items-center rounded-[4px] bg-muted px-1.5 text-secondary-foreground">
                {t(m.capabilityAppsCount, { count: connectedAppCount })}
              </span>
              <span
                className="town-badge h-5 px-1.5 text-[10.5px] text-secondary-foreground"
                style={
                  { "--town-badge-dot": "var(--telemetry-ok)" } as CSSProperties
                }
              >
                <span>{t(m.capabilityMemoryActive)}</span>
              </span>
            </div>
          </div>

          {/* Privacy Airlock Session Counter Mini-Bar */}
          {airlockActive && airlockSegments.length > 0 && sessionAudit ? (
            <div
              className="border-t border-border/70 pt-2.5"
              data-testid="agent-privacy-airlock-bar"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
                <span className="font-medium text-foreground">
                  {t(m.privacyAirlockTitle)}
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {t(m.privacyAirlockRequests, {
                    count: sessionAudit.total_requests,
                  })}
                </span>
              </div>
              <SegmentedBar
                ariaLabel={t(m.privacyAirlockAria)}
                height="xs"
                segments={airlockSegments}
                showLegend
                total={sessionAudit.total_requests}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function AgentRecentRunsSparkline({
  runs,
}: {
  readonly runs: readonly TeamHubTenantUsageRecentRun[];
}) {
  const t = useT();
  const maxTokens = Math.max(
    1,
    ...runs.map((run) =>
      Math.max(
        1,
        Math.max(0, run.prompt_tokens) + Math.max(0, run.output_tokens),
      ),
    ),
  );
  const width = 220;
  const height = 42;
  const topPad = 8;
  const bottomPad = 2;
  const chartHeight = height - topPad - bottomPad;
  const slotWidth = width / Math.max(runs.length, 1);
  const barWidth = Math.max(6, Math.min(16, slotWidth - 4));

  return (
    <div
      className="mt-2 rounded-lg border border-border/70 bg-muted/25 px-2 py-1.5"
      data-testid="agent-recent-runs-sparkline"
    >
      <svg
        aria-label={t(m.runtimeRecentRunsSparklineAria, {
          count: runs.length,
        })}
        className="block h-[42px] w-full overflow-visible"
        role="img"
        viewBox={`0 0 ${width} ${height}`}
      >
        <line
          stroke="var(--telemetry-track)"
          strokeWidth={1}
          x1={0}
          x2={width}
          y1={height - bottomPad}
          y2={height - bottomPad}
        />
        {runs.map((run, index) => {
          const prompt = Math.max(0, run.prompt_tokens);
          const output = Math.max(0, run.output_tokens);
          const total = prompt + output;
          const totalHeight = Math.max(
            3,
            Math.round((total / maxTokens) * chartHeight),
          );
          const outputHeight =
            total > 0 ? Math.round((output / total) * totalHeight) : 0;
          const promptHeight = Math.max(0, totalHeight - outputHeight);
          const x = index * slotWidth + (slotWidth - barWidth) / 2;
          const baseY = height - bottomPad;
          const promptY = baseY - totalHeight;
          const outputY = baseY - outputHeight;
          const isFailed = run.status === "failed";
          const titleText = [
            `${formatCompactTokens(total)} tok`,
            run.duration_ms > 0 ? formatDurationMs(run.duration_ms) : null,
            run.status,
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <g
              data-run-status={run.status}
              data-testid="agent-recent-run-bar"
              key={`${run.run_id}-${index}`}
            >
              <title>{titleText}</title>
              {prompt > 0 && promptHeight > 0 ? (
                <rect
                  fill="var(--telemetry-weights)"
                  height={promptHeight}
                  rx={1.5}
                  width={barWidth}
                  x={x}
                  y={promptY}
                />
              ) : null}
              {output > 0 && outputHeight > 0 ? (
                <rect
                  fill="var(--telemetry-compute)"
                  height={outputHeight}
                  rx={1.5}
                  width={barWidth}
                  x={x}
                  y={outputY}
                />
              ) : null}
              {prompt === 0 && output === 0 ? (
                <rect
                  fill="var(--telemetry-track)"
                  height={3}
                  rx={1.5}
                  width={barWidth}
                  x={x}
                  y={baseY - 3}
                />
              ) : null}
              {isFailed ? (
                <circle
                  cx={x + barWidth / 2}
                  cy={Math.max(3, promptY - 4)}
                  data-testid="agent-recent-run-failed-dot"
                  fill="var(--telemetry-bad)"
                  r={2.5}
                />
              ) : null}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
