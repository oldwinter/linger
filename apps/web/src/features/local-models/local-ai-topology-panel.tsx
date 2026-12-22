import {
  Activity01Icon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import {
  computeMeshQueryKey,
  type ComputeMeshSnapshot,
} from "@/features/local-computer/compute-mesh-section";
import {
  formatSystemModelTarget,
  useSystemModelRoutes,
} from "@/features/settings/system-model-routes-queries";
import { networkMessages } from "@/features/system-monitor/network-activity.messages";
import {
  formatGiB,
  formatInteger,
} from "@/features/system-monitor/system-monitor-format";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubSystemWorkloadKind } from "@/features/teamhub/teamhub-types";
import { localSpeechQueryOptions } from "@/features/voice-settings/voice-settings-queries";
import { localTtsQueryOptions } from "@/features/voice-settings/voice-tts-queries";
import type { Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localAiCompanionHealthQueryOptions } from "./companion-health-queries";
import { useCheckupInterfaceMode } from "./health-checkup/checkup-command-copy";
import {
  getTakenOverRuntimes,
  isMagpieActive,
  localGatewayQueryOptions,
  type LocalGatewayView,
} from "./local-gateway-queries";
import { localAiTopologyMessages as m } from "./local-ai-topology.messages";
import { resolveByokDisplayLabel } from "./locmodel-ux-lingerx/byok-alias-helpers";
import type {
  LocalModelsView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import type { ModelSourceStatus } from "./model-source-queries";
import { hasUnifiedMultimodalHost } from "./multimodal-budget";
import {
  PINNED_RETRIEVAL_RESERVE_BYTES,
  resolvePinnedRetrievalFootprint,
} from "./retrieval-memory-footprint";

type RouteKind =
  | "cloud_fallback"
  | "compute_mesh"
  | "local_hot_only"
  | "local_on_demand"
  | "local_resident"
  | "magpie_byok";

function routeBadgeMeta(
  kind: RouteKind,
  t: Translate,
): {
  readonly label: string;
  readonly tone: "info" | "neutral" | "success" | "warning";
} {
  switch (kind) {
    case "local_resident":
      return { label: t(m.routeLocalResident), tone: "success" };
    case "local_on_demand":
      return { label: t(m.routeLocalOnDemand), tone: "info" };
    case "local_hot_only":
      return { label: t(m.routeLocalHotOnly), tone: "info" };
    case "compute_mesh":
      return { label: t(m.routeComputeMesh), tone: "success" };
    case "magpie_byok":
      return { label: t(m.routeMagpieByok), tone: "neutral" };
    case "cloud_fallback":
    default:
      return { label: t(m.routeCloudFallback), tone: "warning" };
  }
}

function HealthDot({
  tone,
}: {
  readonly tone: "bad" | "muted" | "ok" | "warn";
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        tone === "ok" && "bg-telemetry-ok",
        tone === "warn" && "bg-telemetry-warn",
        tone === "bad" && "bg-telemetry-bad",
        tone === "muted" && "bg-muted-foreground/45",
      )}
    />
  );
}

function workloadShortLabel(
  kind: TeamHubSystemWorkloadKind,
  t: Translate,
): string {
  switch (kind) {
    case "wiki":
      return t(m.workloadWiki);
    case "wiki_lint":
      return t(m.workloadWikiLint);
    case "memory":
      return t(m.workloadMemory);
    case "agent_memory":
      return t(m.workloadAgentMemory);
    case "profile_insight":
      return t(m.workloadProfileInsight);
    case "voice":
      return t(m.workloadVoice);
    case "approval":
      return t(m.workloadApproval);
    case "look_around":
      return t(m.workloadLookAround);
    case "triage":
      return t(m.workloadTriage);
    case "routine_default":
      return t(m.workloadRoutineDefault);
    default:
      return String(kind);
  }
}

function formatGbShort(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

function buildSystemMonitorPath(tenantId: string, computerId: string): string {
  const encodedTenant = encodeURIComponent(tenantId);
  const encodedComputer = encodeURIComponent(computerId);
  return `/t/${encodedTenant}/settings/system?computer=${encodedComputer}`;
}

export interface LocalAiTopologyPanelProps {
  readonly computerId: string;
  readonly defaultOpen?: boolean;
  readonly gatewayView?: LocalGatewayView;
  readonly liveMultimodalStatus?: LocalMultimodalStatusView | null;
  readonly offline?: boolean;
  readonly status?: ModelSourceStatus;
  readonly tenantId: string;
  readonly view?: LocalModelsView;
}

/**
 * Unified Town editorial flow-matrix bridging Interactive Chat, 6 Background
 * Workloads, Memory Intelligence (Node-Services companion health), Media &
 * Voice, Privacy Airlock, and Compute Mesh peers in one scannable table.
 */
export function LocalAiTopologyPanel({
  computerId,
  defaultOpen,
  gatewayView,
  liveMultimodalStatus,
  offline = false,
  status,
  tenantId,
  view,
}: LocalAiTopologyPanelProps) {
  const { language, t } = useTranslation();
  const isSimpleMode = useCheckupInterfaceMode()?.simple === true;
  const { client } = useTeamHubRuntime();
  const [searchParams] = useSearchParams();
  const initialOpen = defaultOpen ?? searchParams.get("section") === "topology";
  const [open, setOpen] = useState(initialOpen);
  const panelId = useId();
  const queriesEnabled = open && Boolean(tenantId && computerId) && !offline;
  const ownerDiagnosticsEnabled =
    queriesEnabled && view?.viewer_is_owner !== false;

  const gatewayQuery = useQuery({
    ...localGatewayQueryOptions(client, tenantId, computerId),
    enabled: ownerDiagnosticsEnabled && gatewayView === undefined,
  });
  const effectiveGatewayView = gatewayView ?? gatewayQuery.data;

  const companionQuery = useQuery({
    ...localAiCompanionHealthQueryOptions(client, tenantId, computerId),
    enabled: ownerDiagnosticsEnabled,
  });

  const systemRoutesQuery = useSystemModelRoutes(open ? tenantId : "");

  const speechQuery = useQuery({
    ...localSpeechQueryOptions(client, tenantId, computerId),
    enabled: queriesEnabled,
  });

  const ttsQuery = useQuery({
    ...localTtsQueryOptions(client, tenantId, computerId),
    enabled: queriesEnabled,
  });

  const meshQuery = useQuery({
    queryKey: computeMeshQueryKey(computerId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/local-computers/{computerId}/compute-mesh", {
          params: { path: { computerId } },
          signal,
        }),
      ),
    enabled: ownerDiagnosticsEnabled,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const privacyQuery = useQuery({
    queryKey: ["privacy-router", tenantId, computerId, "overview"] as const,
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
          {
            params: { path: { computerId, tenantId } },
            signal,
          },
        ),
      ),
    enabled: ownerDiagnosticsEnabled,
    refetchOnWindowFocus: false,
    retry: false,
  });

  // 1. Interactive Chat Agents summary
  const allEntries = Array.isArray(view?.models) ? view.models : [];
  const loadedChatEntries = allEntries.filter(
    (entry) => entry.model?.state === "loaded",
  );
  const loadedChatBytes = loadedChatEntries.reduce(
    (sum, entry) => sum + (entry.model?.memory_bytes ?? 0),
    0,
  );
  const boundAgentNames = new Set<string>();
  for (const entry of loadedChatEntries) {
    for (const agent of entry.used_by ?? []) {
      if (agent?.name || agent?.agent_id) {
        boundAgentNames.add(agent.name || agent.agent_id);
      }
    }
  }
  const magpieActive = isMagpieActive(effectiveGatewayView);
  const takenOverRuntimes = getTakenOverRuntimes(effectiveGatewayView?.status);

  const chatRouteKind: RouteKind = magpieActive
    ? "magpie_byok"
    : status?.mode === "byok"
      ? "magpie_byok"
      : loadedChatEntries.length > 0 || status?.mode === "local"
        ? "local_resident"
        : "cloud_fallback";

  const queueHealth = companionQuery.data?.model_queue;
  const queueLanes = queueHealth?.lanes ?? [];
  const passthroughLanes = queueLanes.filter(
    (lane) =>
      lane.mode === "passthrough" ||
      (lane.mode === undefined && lane.runtime_type !== "pi"),
  );
  const protectedLocalLanes = queueLanes.filter(
    (lane) =>
      lane.mode === "protected" ||
      (lane.mode === undefined && lane.runtime_type === "pi"),
  );
  const passthroughActive = passthroughLanes.reduce(
    (sum, lane) => sum + lane.active_leases,
    0,
  );
  const protectedLocalActive = protectedLocalLanes.reduce(
    (sum, lane) => sum + lane.active_leases,
    0,
  );
  const protectedLocalQueued = protectedLocalLanes.reduce(
    (sum, lane) => sum + lane.queue_depth,
    0,
  );
  const protectedLocalCap = protectedLocalLanes.reduce(
    (sum, lane) => sum + (lane.concurrency_limit ?? 0),
    0,
  );
  const hasOverloadCooldown = protectedLocalLanes.some(
    (lane) => lane.overload_cooldown_active,
  );
  const hasQuietWindow = protectedLocalLanes.some(
    (lane) => lane.quiet_window_active,
  );

  // 2. Background Workloads summary
  const routeItems = Array.isArray(systemRoutesQuery.data?.items)
    ? systemRoutesQuery.data.items
    : [];
  const customRoutesCount = routeItems.filter(
    (item) => item.mode === "custom",
  ).length;
  const fallbackRoutesCount = routeItems.filter(
    (item) => item.effective?.source === "another_me_fallback",
  ).length;
  const followingRoutesCount = Math.max(
    0,
    routeItems.length - customRoutesCount,
  );
  const backgroundRouteKind: RouteKind =
    fallbackRoutesCount > 0
      ? "cloud_fallback"
      : customRoutesCount > 0 || status?.mode === "local"
        ? "local_resident"
        : magpieActive || status?.mode === "byok"
          ? "magpie_byok"
          : "cloud_fallback";

  // 3. Memory Intelligence summary (Node-Services companion health + real runtime residency)
  const retrieval = companionQuery.data?.retrieval;
  const decision = companionQuery.data?.decision;
  const companionAvailable = Boolean(
    retrieval?.available || decision?.available,
  );
  const anyMemoryCircuitOpen = Boolean(
    retrieval?.circuit_open || decision?.circuit_open,
  );
  const enabledMemoryComponentCount =
    Number(Boolean(retrieval?.embedding_enabled)) +
    Number(Boolean(retrieval?.rerank_enabled)) +
    Number(Boolean(decision?.enabled));
  const anyMemoryEnabled = enabledMemoryComponentCount > 0;
  const memoryRouteKind: RouteKind =
    !companionAvailable || !anyMemoryEnabled || anyMemoryCircuitOpen
      ? "cloud_fallback"
      : "local_resident";
  const unifiedPoolHolders = Array.isArray(view?.pools)
    ? (view.pools.find((pool) => pool?.kind === "unified")?.holders ?? [])
    : [];
  const poolComponentBytes = unifiedPoolHolders
    .filter((holder) => holder.kind === "component")
    .reduce((sum, holder) => sum + Math.max(0, holder.bytes), 0);
  const memoryFootprint = resolvePinnedRetrievalFootprint({
    defaultReserveBytes:
      view && hasUnifiedMultimodalHost(view)
        ? PINNED_RETRIEVAL_RESERVE_BYTES
        : 0,
    includeOnnxRetrieval: true,
    liveStatus: liveMultimodalStatus,
    poolComponentBytes,
  });
  const memoryFootprintLabel = (() => {
    const reserveText =
      memoryFootprint.reservedBytes > 0
        ? formatGiB(memoryFootprint.reservedBytes, language)
        : null;
    switch (memoryFootprint.kind) {
      case "measured_resident": {
        const sizeText = formatGiB(memoryFootprint.residentBytes, language);
        return reserveText && memoryFootprint.partial
          ? t(m.memoryFootprintMeasuredWithReserve, {
              reserve: reserveText,
              size: sizeText,
            })
          : t(m.memoryFootprintMeasured, { size: sizeText });
      }
      case "estimated_resident": {
        const sizeText = formatGiB(memoryFootprint.residentBytes, language);
        if (memoryFootprint.source === "onnx" && !isSimpleMode) {
          return reserveText
            ? t(m.memoryFootprintEstimatedOnnxWithReserve, {
                reserve: reserveText,
                size: sizeText,
              })
            : t(m.memoryFootprintEstimatedOnnx, { size: sizeText });
        }
        return reserveText && memoryFootprint.partial
          ? t(m.memoryFootprintEstimatedWithReserve, {
              reserve: reserveText,
              size: sizeText,
            })
          : t(m.memoryFootprintEstimated, { size: sizeText });
      }
      case "inactive":
        return reserveText
          ? t(m.memoryFootprintInactiveWithReserve, { reserve: reserveText })
          : t(m.memoryFootprintInactive);
      case "telemetry_unavailable":
        return reserveText
          ? t(m.memoryFootprintTelemetryUnavailableWithReserve, {
              reserve: reserveText,
            })
          : t(m.memoryFootprintTelemetryUnavailable);
      default: {
        const _exhaustive: never = memoryFootprint;
        return _exhaustive;
      }
    }
  })();
  const companionSummaryPill = (() => {
    if (!companionAvailable) return null;
    if (anyMemoryCircuitOpen) {
      return {
        label: t(m.collapsedCompanionDegraded),
        tone: "warning" as const,
      };
    }
    if (enabledMemoryComponentCount === 0) {
      return {
        label: t(m.collapsedCompanionStandby),
        tone: "neutral" as const,
      };
    }
    if (enabledMemoryComponentCount < 3) {
      return {
        label: t(m.collapsedCompanionPartial, {
          active: formatInteger(enabledMemoryComponentCount, language),
          total: formatInteger(3, language),
        }),
        tone: "info" as const,
      };
    }
    return {
      label: t(m.collapsedCompanionOk),
      tone: "success" as const,
    };
  })();

  // 4. Media & Voice summary
  const multimodalModels = Array.isArray(liveMultimodalStatus?.models)
    ? liveMultimodalStatus.models
    : [];
  const activeMultimodal = multimodalModels.filter(
    (item) => item.installed || item.state === "installed",
  );
  const activeMultimodalBytes =
    liveMultimodalStatus?.arbiter?.active_multimodal_bytes ?? 0;
  const speechRuntime = speechQuery.data?.runtime;
  const ttsRuntime = ttsQuery.data?.runtime;
  const speechBytes =
    (speechRuntime?.vram_used_bytes ?? 0) +
    (speechRuntime?.ram_used_bytes ?? 0);
  const ttsBytes =
    (ttsRuntime?.vram_used_bytes ?? 0) + (ttsRuntime?.ram_used_bytes ?? 0);
  const totalMediaVoiceBytes = activeMultimodalBytes + speechBytes + ttsBytes;
  const hasAnyLocalMedia =
    activeMultimodal.length > 0 ||
    Boolean(speechRuntime?.running || speechRuntime?.active_model) ||
    Boolean(ttsRuntime?.running || ttsRuntime?.active_model);
  const mediaRouteKind: RouteKind = hasAnyLocalMedia
    ? "local_on_demand"
    : "cloud_fallback";

  // 5. Privacy Airlock summary
  const privacy = privacyQuery.data;
  const classifierStatus = privacy?.classifier_status;
  const privacyOff = privacy?.policy?.mode === "off";
  const hotLlmRequested =
    !privacyOff &&
    (classifierStatus?.active_engine === "hot_llm" ||
      (classifierStatus?.active_engine == null &&
        Boolean(privacy?.policy?.local_classifier_enabled)));
  const hotLlmReady =
    hotLlmRequested && Boolean(classifierStatus?.hot_llm_available);
  const privacyRouteKind: RouteKind = privacyOff
    ? "cloud_fallback"
    : hotLlmReady
      ? "local_hot_only"
      : "local_resident";
  const privacyMaskedRaw = privacy?.session_audit?.total_masked;
  const privacyMasked =
    typeof privacyMaskedRaw === "number" && Number.isFinite(privacyMaskedRaw)
      ? privacyMaskedRaw
      : 0;
  const offloadPct =
    typeof privacy?.savings?.local_offload_ratio_pct === "number"
      ? Math.round(privacy.savings.local_offload_ratio_pct)
      : null;
  const savedUsd =
    typeof privacy?.savings?.month_saved_usd === "number"
      ? privacy.savings.month_saved_usd.toFixed(2)
      : null;

  // 6. Compute Mesh summary
  const mesh: ComputeMeshSnapshot | undefined = meshQuery.data;
  const meshPeers = Array.isArray(mesh?.peers)
    ? mesh.peers.filter(
        (peer): peer is NonNullable<typeof peer> =>
          Boolean(peer) && typeof peer === "object",
      )
    : [];
  const onlineMeshPeers = meshPeers.filter((peer) => peer.healthy);
  const remoteOnlinePeers = onlineMeshPeers.filter((peer) => !peer.is_local);
  const meshTotalVramGb = onlineMeshPeers.reduce(
    (sum, peer) =>
      sum + (typeof peer.total_vram_gb === "number" ? peer.total_vram_gb : 0),
    0,
  );
  const meshFreeVramGb = onlineMeshPeers.reduce(
    (sum, peer) =>
      sum + (typeof peer.free_vram_gb === "number" ? peer.free_vram_gb : 0),
    0,
  );
  const failoverPeer = mesh?.failover_target_id
    ? meshPeers.find((peer) => peer.id === mesh.failover_target_id)
    : undefined;
  const meshRouteKind: RouteKind =
    remoteOnlinePeers.length > 0 ? "compute_mesh" : "local_resident";

  const systemMonitorUrl = buildSystemMonitorPath(tenantId, computerId);
  const systemModelsUrl = `/t/${encodeURIComponent(tenantId)}/settings/system-models`;
  const privacyRouterUrl = `/t/${encodeURIComponent(tenantId)}/settings/privacy-router?computer=${encodeURIComponent(computerId)}`;

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="mt-6 overflow-hidden rounded-2xl bg-card shadow-outline"
      data-local-ai-topology={computerId}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <button
          aria-controls={panelId}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-start gap-2.5 text-left focus-visible:rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-topology-toggle=""
          onClick={() => setOpen((current) => !current)}
          type="button"
        >
          <Icon
            className={cn(
              "mt-0.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={15}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-medium text-foreground">
                {t(m.sectionTitle)}
              </h2>
              {loadedChatEntries.length > 0 ? (
                <span className="town-badge town-badge-neutral tabular-nums">
                  {t(m.collapsedLoadedModels, {
                    count: formatInteger(loadedChatEntries.length, language),
                  })}
                </span>
              ) : null}
              {companionSummaryPill ? (
                <StatusPill tone={companionSummaryPill.tone}>
                  {companionSummaryPill.label}
                </StatusPill>
              ) : null}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.sectionSubtitle)}
            </p>
          </div>
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {[
            { href: systemMonitorUrl, label: t(m.openSystemMonitor) },
            {
              href: `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`,
              label: t(networkMessages.title),
            },
          ].map(({ href, label }) => (
            <Link
              key={href}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              to={href}
            >
              <Icon
                className="text-muted-foreground"
                icon={Activity01Icon}
                size={13}
              />
              <span>{label}</span>
              <Icon
                className="text-muted-foreground"
                icon={ArrowUpRight01Icon}
                size={12}
              />
            </Link>
          ))}
        </div>
      </div>

      {open ? (
        <AutoHeight>
          <div
            className="border-t border-border/60"
            data-topology-matrix=""
            id={panelId}
          >
            <div className="hidden grid-cols-[minmax(0,13.5rem)_minmax(0,11.5rem)_minmax(0,1fr)] gap-3 border-b border-border/60 bg-muted/30 px-4 py-2 text-[11px] font-medium text-muted-foreground md:grid">
              <span>{t(m.columnCapability)}</span>
              <span>{t(m.columnRoute)}</span>
              <span>{t(m.columnTarget)}</span>
            </div>

            <div className="divide-y divide-border/60">
              {/* Row 1: Interactive Chat Agents */}
              <TopologyRow
                description={t(m.rowChatDesc)}
                id="interactive-chat"
                route={routeBadgeMeta(chatRouteKind, t)}
                title={t(m.rowChatTitle)}
              >
                <div className="space-y-1.5 text-xs tabular-nums">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-foreground">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <HealthDot
                        tone={
                          loadedChatEntries.length > 0 || magpieActive
                            ? "ok"
                            : "muted"
                        }
                      />
                      {magpieActive
                        ? t(m.chatMagpieRouted, {
                            count: formatInteger(
                              takenOverRuntimes.size,
                              language,
                            ),
                          })
                        : status?.mode === "byok" && status.byok?.model_id
                          ? t(m.chatByokTarget, {
                              model: resolveByokDisplayLabel(
                                status.byok,
                                status.byok.model_id,
                              ),
                            })
                          : status?.mode === "subscription"
                            ? t(m.chatSubscriptionTarget, {
                                runtime: status.runtime,
                              })
                            : loadedChatEntries.length > 0
                              ? t(m.chatModelsLoaded, {
                                  count: formatInteger(
                                    loadedChatEntries.length,
                                    language,
                                  ),
                                  memory: formatGiB(loadedChatBytes, language),
                                })
                              : t(m.chatNoLocalLoaded)}
                    </span>
                    {boundAgentNames.size > 0 ? (
                      <span className="text-muted-foreground">
                        {t(m.chatAgentsBound, {
                          count: formatInteger(boundAgentNames.size, language),
                        })}
                      </span>
                    ) : null}
                  </div>
                  {loadedChatEntries.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {loadedChatEntries.map((entry) => (
                        <span
                          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                          key={entry.model.id}
                        >
                          {entry.model.name}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {queueHealth?.available ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                      {passthroughLanes.length > 0 ||
                      protectedLocalLanes.length === 0 ? (
                        <span
                          className="font-mono"
                          data-testid="topology-passthrough-summary"
                        >
                          {t(m.passthroughSummary, {
                            active: formatInteger(passthroughActive, language),
                          })}
                        </span>
                      ) : null}
                      {protectedLocalLanes.length > 0 ? (
                        <>
                          <span
                            className="font-mono"
                            data-testid="topology-local-queue-summary"
                          >
                            {t(m.queueSummary, {
                              active: formatInteger(
                                protectedLocalActive,
                                language,
                              ),
                              cap: formatInteger(protectedLocalCap, language),
                              queued: formatInteger(
                                protectedLocalQueued,
                                language,
                              ),
                            })}
                          </span>
                          {hasOverloadCooldown ? (
                            <StatusPill tone="warning">
                              {t(m.queueOverloadCooldown)}
                            </StatusPill>
                          ) : null}
                          {hasQuietWindow ? (
                            <StatusPill tone="info">
                              {t(m.queueQuietWindow)}
                            </StatusPill>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </TopologyRow>

              {/* Row 2: Background Workloads */}
              <TopologyRow
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      className="inline-flex items-center gap-0.5 text-[11px] font-medium text-foreground underline-offset-2 hover:underline"
                      to={`${systemModelsUrl}#token-saving-preset`}
                    >
                      <span>{t(m.tokenSavingPresetLink)}</span>
                      <Icon icon={ArrowUpRight01Icon} size={11} />
                    </Link>
                    <Link
                      className="inline-flex items-center gap-0.5 text-[11px] font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      to={systemModelsUrl}
                    >
                      <span>{t(m.configureLink)}</span>
                      <Icon icon={ArrowUpRight01Icon} size={11} />
                    </Link>
                  </div>
                }
                description={t(m.rowBackgroundDesc)}
                id="background-workloads"
                route={routeBadgeMeta(backgroundRouteKind, t)}
                title={t(m.rowBackgroundTitle)}
              >
                {routeItems.length > 0 ? (
                  <div className="space-y-1.5 text-xs tabular-nums">
                    <div className="flex flex-wrap items-center gap-2 text-foreground">
                      <span className="font-medium">
                        {t(m.backgroundSummary, {
                          custom: formatInteger(customRoutesCount, language),
                          following: formatInteger(
                            followingRoutesCount,
                            language,
                          ),
                        })}
                      </span>
                      {fallbackRoutesCount > 0 ? (
                        <StatusPill tone="warning">
                          {t(m.backgroundFallbackCount, {
                            count: formatInteger(fallbackRoutesCount, language),
                          })}
                        </StatusPill>
                      ) : null}
                    </div>
                    <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                      {routeItems.map((item) => {
                        const isFallback =
                          item.effective?.source === "another_me_fallback";
                        const target =
                          item.mode === "follow_another_me" && !isFallback
                            ? t(m.workloadFollowDefault)
                            : (formatSystemModelTarget(
                                item.effective,
                                t(m.workloadFollowDefault),
                              ) ?? t(m.workloadFollowDefault));
                        return (
                          <div
                            className="flex min-w-0 items-center justify-between gap-2 overflow-hidden rounded-md bg-muted/40 px-2 py-1 text-[11px]"
                            key={item.workload_kind}
                          >
                            <span className="shrink-0 text-muted-foreground">
                              {workloadShortLabel(item.workload_kind, t)}
                            </span>
                            <span className="flex min-w-0 flex-1 items-center justify-end gap-1 font-mono text-foreground">
                              <span className="min-w-0 truncate">{target}</span>
                              {isFallback ? (
                                <span className="shrink-0">
                                  <StatusPill tone="warning">
                                    {t(m.workloadFallbackTag)}
                                  </StatusPill>
                                </span>
                              ) : null}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t(m.backgroundUnavailable)}
                  </p>
                )}
              </TopologyRow>

              {/* Row 3: Memory Intelligence (qwen3-embedding, qwen3-reranker, clef-flash-4bit) */}
              <TopologyRow
                description={t(m.rowMemoryDesc)}
                id="memory-intelligence"
                route={routeBadgeMeta(memoryRouteKind, t)}
                title={t(m.rowMemoryTitle)}
              >
                {companionAvailable ? (
                  <div className="space-y-1.5 text-xs tabular-nums">
                    <div className="flex flex-wrap items-center gap-2">
                      <CompanionChip
                        circuitOpen={Boolean(retrieval?.circuit_open)}
                        enabled={Boolean(retrieval?.embedding_enabled)}
                        failures={retrieval?.consecutive_failures ?? 0}
                        inFlight={retrieval?.in_flight ?? 0}
                        label={t(m.memoryEmbeddingLabel)}
                        t={t}
                      />
                      <CompanionChip
                        circuitOpen={Boolean(retrieval?.circuit_open)}
                        enabled={Boolean(retrieval?.rerank_enabled)}
                        failures={retrieval?.consecutive_failures ?? 0}
                        inFlight={0}
                        label={t(m.memoryRerankerLabel)}
                        t={t}
                      />
                      <CompanionChip
                        circuitOpen={Boolean(decision?.circuit_open)}
                        enabled={Boolean(decision?.enabled)}
                        failures={decision?.consecutive_failures ?? 0}
                        inFlight={decision?.in_flight ?? 0}
                        label={t(m.memoryDecisionLabel, {
                          model: decision?.model || "clef-flash-4bit",
                        })}
                        t={t}
                      />
                    </div>
                    <div
                      className="font-mono text-[11px] text-muted-foreground"
                      data-memory-footprint-state={memoryFootprint.kind}
                    >
                      {memoryFootprintLabel}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">
                      {t(m.healthUnavailable)}
                    </p>
                    {memoryFootprint.kind === "measured_resident" ||
                    memoryFootprint.kind === "estimated_resident" ? (
                      <div
                        className="font-mono text-[11px] text-muted-foreground"
                        data-memory-footprint-state={memoryFootprint.kind}
                      >
                        {memoryFootprintLabel}
                      </div>
                    ) : null}
                  </div>
                )}
              </TopologyRow>

              {/* Row 4: Media & Voice (mflux, mlx-video, STT, TTS) */}
              <TopologyRow
                description={t(m.rowMediaDesc)}
                id="media-voice"
                route={routeBadgeMeta(mediaRouteKind, t)}
                title={t(m.rowMediaTitle)}
              >
                <div className="space-y-1.5 text-xs tabular-nums">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-0.5 text-[11px] text-foreground">
                      <HealthDot
                        tone={activeMultimodal.length > 0 ? "ok" : "muted"}
                      />
                      {activeMultimodal.length > 0
                        ? t(m.mediaMultimodalReady, {
                            models: activeMultimodal
                              .map((item) => item.engine || item.id)
                              .join(", "),
                          })
                        : t(m.mediaMultimodalIdle)}
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-0.5 text-[11px] text-foreground">
                      <HealthDot
                        tone={speechRuntime?.running ? "ok" : "muted"}
                      />
                      {speechRuntime?.active_model
                        ? t(m.mediaSttLoaded, {
                            model: speechRuntime.active_model,
                          })
                        : t(m.mediaSttIdle)}
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-0.5 text-[11px] text-foreground">
                      <HealthDot tone={ttsRuntime?.running ? "ok" : "muted"} />
                      {ttsRuntime?.active_model
                        ? t(m.mediaTtsLoaded, {
                            model: ttsRuntime.active_model,
                          })
                        : t(m.mediaTtsIdle)}
                    </span>
                  </div>
                  {totalMediaVoiceBytes > 0 ? (
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {t(m.mediaMemoryFootprint, {
                        size: formatGiB(totalMediaVoiceBytes, language),
                      })}
                    </div>
                  ) : null}
                </div>
              </TopologyRow>

              {/* Row 5: Privacy Airlock (L1 + L2 Hot LLM) */}
              <TopologyRow
                action={
                  <Link
                    className="inline-flex items-center gap-0.5 text-[11px] font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    to={privacyRouterUrl}
                  >
                    <span>{t(m.privacyLink)}</span>
                    <Icon icon={ArrowUpRight01Icon} size={11} />
                  </Link>
                }
                description={t(m.rowPrivacyDesc)}
                id="privacy-airlock"
                route={routeBadgeMeta(privacyRouteKind, t)}
                title={t(m.rowPrivacyTitle)}
              >
                {privacy ? (
                  <div className="space-y-1 text-xs tabular-nums">
                    <div className="flex flex-wrap items-center gap-2 text-foreground">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <HealthDot
                          tone={
                            privacyOff
                              ? "muted"
                              : hotLlmRequested && !hotLlmReady
                                ? "warn"
                                : "ok"
                          }
                        />
                        {privacyOff
                          ? t(m.routeCloudFallback)
                          : hotLlmReady
                            ? t(m.privacyL1AndL2, {
                                model:
                                  classifierStatus?.hot_llm_model || "Hot LLM",
                              })
                            : t(m.privacyL1Only)}
                      </span>
                      {privacyMasked > 0 ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {t(m.privacyMaskedCount, {
                            count: formatInteger(privacyMasked, language),
                          })}
                        </span>
                      ) : null}
                    </div>
                    {offloadPct != null && savedUsd != null ? (
                      <div className="font-mono text-[11px] text-muted-foreground">
                        {t(m.privacyOffloadShare, {
                          pct: formatInteger(offloadPct, language),
                          saved: savedUsd,
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t(m.privacyUnavailable)}
                  </p>
                )}
              </TopologyRow>

              {/* Row 6: Compute Mesh Peers */}
              <TopologyRow
                description={t(m.rowMeshDesc)}
                id="compute-mesh"
                route={routeBadgeMeta(meshRouteKind, t)}
                title={t(m.rowMeshTitle)}
              >
                {mesh ? (
                  <div className="space-y-1 text-xs tabular-nums">
                    <div className="flex flex-wrap items-center gap-2 text-foreground">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <HealthDot
                          tone={onlineMeshPeers.length > 0 ? "ok" : "muted"}
                        />
                        {meshPeers.length > 0
                          ? t(m.meshPeersOnline, {
                              free: formatGbShort(meshFreeVramGb),
                              online: formatInteger(
                                onlineMeshPeers.length,
                                language,
                              ),
                              total: formatInteger(meshPeers.length, language),
                              totalVram: formatGbShort(meshTotalVramGb),
                            })
                          : t(m.meshLocalOnly)}
                      </span>
                      {failoverPeer ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {t(m.meshFailoverTarget, {
                            peer: failoverPeer.display_name || failoverPeer.id,
                          })}
                        </span>
                      ) : null}
                      {mesh.game_mode?.trigger_process &&
                      (mesh.game_mode.state === "yielding" ||
                        mesh.game_mode.state === "yielded") ? (
                        <StatusPill tone="warning">
                          {t(m.meshGameModeYielding, {
                            process: mesh.game_mode.trigger_process,
                          })}
                        </StatusPill>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t(m.meshUnavailable)}
                  </p>
                )}
              </TopologyRow>
            </div>
          </div>
        </AutoHeight>
      ) : null}
    </section>
  );
}

function TopologyRow({
  action,
  children,
  description,
  id,
  route,
  title,
}: {
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly description: string;
  readonly id: string;
  readonly route: {
    readonly label: string;
    readonly tone: "info" | "neutral" | "success" | "warning";
  };
  readonly title: string;
}) {
  return (
    <div
      className="grid grid-cols-1 gap-2.5 px-4 py-3 md:grid-cols-[minmax(0,13.5rem)_minmax(0,11.5rem)_minmax(0,1fr)] md:items-start md:gap-3"
      data-topology-row={id}
    >
      <div className="min-w-0">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-foreground">{title}</h3>
          {action}
        </div>
        <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
          {description}
        </p>
      </div>
      <div className="flex items-center md:pt-0.5">
        <StatusPill tone={route.tone}>{route.label}</StatusPill>
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function CompanionChip({
  circuitOpen,
  enabled,
  failures,
  inFlight,
  label,
  t,
}: {
  readonly circuitOpen: boolean;
  readonly enabled: boolean;
  readonly failures: number;
  readonly inFlight: number;
  readonly label: string;
  readonly t: Translate;
}) {
  const tone = !enabled
    ? "muted"
    : circuitOpen
      ? "bad"
      : failures > 0
        ? "warn"
        : "ok";
  const detail = !enabled
    ? t(m.healthDisabled)
    : circuitOpen
      ? t(m.healthCircuitOpen, { failures })
      : inFlight > 0
        ? t(m.healthInFlight, { count: inFlight })
        : t(m.healthHealthy);

  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px]">
      <HealthDot tone={tone} />
      <span className="font-mono text-foreground">{label}</span>
      <span className="text-muted-foreground">· {detail}</span>
    </span>
  );
}
