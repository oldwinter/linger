import {
  Alert02Icon,
  LaptopIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import {
  SegmentedBar,
  type SegmentedBarSegment,
} from "@/features/local-models/viz";
import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { computeMeshMessages as m } from "./compute-mesh.messages";

export type ComputeMeshSnapshot = components["schemas"]["ComputeMeshSnapshot"];
export type ComputeMeshGameModeStatus =
  components["schemas"]["ComputeMeshGameModeStatus"];
export type ComputeMeshPeerStatus =
  components["schemas"]["ComputeMeshPeerStatus"];

function normalizePeers(peers: ComputeMeshPeerStatus[] | undefined) {
  if (!Array.isArray(peers)) return [];
  return peers
    .filter((peer) => typeof peer?.id === "string" && peer.id.trim())
    .map((peer) => ({
      ...peer,
      display_name:
        typeof peer.display_name === "string" && peer.display_name.trim()
          ? peer.display_name
          : peer.id,
      active_slots:
        typeof peer.active_slots === "number" ? peer.active_slots : 0,
      transport: typeof peer.transport === "string" ? peer.transport : "",
      loaded_models: Array.isArray(peer.loaded_models)
        ? peer.loaded_models.filter((model) => typeof model === "string")
        : [],
    }));
}

export function computeMeshQueryKey(computerId: string) {
  return ["teamhub", "local-computer", computerId, "compute-mesh"] as const;
}

function gameModeStateMeta(
  status: ComputeMeshGameModeStatus,
  t: Translate,
): {
  readonly label: string;
  readonly tone: "info" | "neutral" | "success" | "warning";
} {
  if (!status.enabled || status.state === "disabled") {
    return { label: t(m.gameModeStateDisabled), tone: "neutral" };
  }
  switch (status.state) {
    case "yielding":
    case "yielded":
      return { label: t(m.gameModeStateYielding), tone: "warning" };
    case "cooldown":
    case "recovering":
      return { label: t(m.gameModeStateCooldown), tone: "info" };
    case "normal":
    case "idle":
      return { label: t(m.gameModeStateNormal), tone: "success" };
    default:
      return { label: t(m.gameModeStateActive), tone: "info" };
  }
}

function gameModeActionLabel(
  action: string | undefined,
  t: Translate,
): string | null {
  switch (action) {
    case "pause_background_models":
    case "paused_background":
    case "pause_background":
      return t(m.gameModeActionPausedBackground);
    case "migrate_to_peer":
    case "rerouted_to_peer":
    case "reroute_to_peer":
      return t(m.gameModeActionRerouted);
    case "resume_after_cooldown":
      return t(m.gameModeActionResumedAfterCooldown);
    case "unloaded_models":
    case "unload_models":
      return t(m.gameModeActionUnloaded);
    case "none":
    case "":
    case undefined:
      return null;
    default:
      return t(m.gameModeActionOther);
  }
}

function formatGb(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

const MESH_PEER_COLOR_VARS = [
  "var(--telemetry-weights)",
  "var(--telemetry-kv)",
  "var(--telemetry-compute)",
  "var(--telemetry-pinned)",
  "var(--telemetry-multimodal)",
] as const;

export interface ComputeMeshSectionProps {
  readonly computerId: string;
  readonly online?: boolean;
  readonly teamHubApi: TeamHubApi;
}

/**
 * Displays live Compute Mesh peer telemetry and controls GPU Game Mode
 * Auto-Yield for a Local Computer via TeamHub's compute-mesh routes.
 */
export function ComputeMeshSection({
  computerId,
  online = true,
  teamHubApi,
}: ComputeMeshSectionProps) {
  const t = useT();
  const queryClient = useQueryClient();

  const meshQuery = useQuery({
    queryKey: computeMeshQueryKey(computerId),
    queryFn: ({ signal }) =>
      teamHubData(
        teamHubApi.GET("/v0/local-computers/{computerId}/compute-mesh", {
          params: { path: { computerId } },
          signal,
        }),
      ),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const gameModePendingRef = useRef(false);
  const gameModeMutation = useMutation({
    mutationFn: (enabled: boolean) =>
      teamHubData(
        teamHubApi.PUT(
          "/v0/local-computers/{computerId}/compute-mesh/game-mode",
          {
            params: { path: { computerId } },
            body: { enabled },
          },
        ),
      ),
    onSuccess: (nextGameMode) => {
      queryClient.setQueryData<ComputeMeshSnapshot>(
        computeMeshQueryKey(computerId),
        (previous) =>
          previous
            ? {
                ...previous,
                game_mode: nextGameMode,
              }
            : previous,
      );
    },
    onSettled: () => {
      gameModePendingRef.current = false;
    },
  });

  const snapshot = meshQuery.data;
  const peers = normalizePeers(snapshot?.peers);
  const gameMode = snapshot?.game_mode;
  const meshOnline = snapshot?.online ?? online;
  const gameModeMeta = gameMode ? gameModeStateMeta(gameMode, t) : null;
  const activeAction = gameMode
    ? gameModeActionLabel(gameMode.active_action, t)
    : null;
  const triggerProcess =
    typeof gameMode?.trigger_process === "string"
      ? gameMode.trigger_process
      : undefined;
  const reroutedId =
    typeof gameMode?.rerouted_peer_id === "string"
      ? gameMode.rerouted_peer_id
      : undefined;
  const reroutedPeerLabel =
    reroutedId &&
    (peers.find((peer) => peer.id === reroutedId)?.display_name ?? reroutedId);
  const isGameModeEngaged = Boolean(
    gameMode &&
    (gameMode.state === "yielding" ||
      gameMode.state === "yielded" ||
      gameMode.state === "cooldown" ||
      gameMode.state === "recovering" ||
      triggerProcess ||
      reroutedId ||
      (typeof gameMode.cooldown_remaining_s === "number" &&
        gameMode.cooldown_remaining_s > 0)),
  );

  // Aggregate Mesh VRAM across all healthy/online peers with reported VRAM.
  const onlineVramPeers = peers.filter(
    (peer) =>
      peer.healthy &&
      typeof peer.total_vram_gb === "number" &&
      peer.total_vram_gb > 0,
  );
  const aggregateTotalVramGb = onlineVramPeers.reduce(
    (sum, peer) => sum + (peer.total_vram_gb ?? 0),
    0,
  );
  const aggregateFreeVramGb = onlineVramPeers.reduce((sum, peer) => {
    const total = peer.total_vram_gb ?? 0;
    const free =
      typeof peer.free_vram_gb === "number" &&
      Number.isFinite(peer.free_vram_gb)
        ? Math.min(total, Math.max(0, peer.free_vram_gb))
        : 0;
    return sum + free;
  }, 0);
  const aggregateUsedVramGb = Math.max(
    0,
    aggregateTotalVramGb - aggregateFreeVramGb,
  );
  const aggregateVramSegments: SegmentedBarSegment[] = [];
  onlineVramPeers.forEach((peer, idx) => {
    const total = peer.total_vram_gb ?? 0;
    const free =
      typeof peer.free_vram_gb === "number" &&
      Number.isFinite(peer.free_vram_gb)
        ? Math.min(total, Math.max(0, peer.free_vram_gb))
        : 0;
    const used = Math.max(0, total - free);
    if (used > 0) {
      aggregateVramSegments.push({
        colorVar: MESH_PEER_COLOR_VARS[idx % MESH_PEER_COLOR_VARS.length]!,
        id: `peer-used-${peer.id}`,
        interactive: false,
        label: t(m.meshVramPeerUsed, {
          name: peer.display_name,
        }),
        value: used,
      });
    }
  });
  if (aggregateFreeVramGb > 0) {
    aggregateVramSegments.push({
      colorVar: "var(--telemetry-free)",
      hatch: "free",
      id: "mesh-free",
      interactive: false,
      label: t(m.meshVramFreeSegment),
      value: aggregateFreeVramGb,
    });
  }

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="space-y-3"
      data-compute-mesh-section={computerId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-muted-foreground">
            {t(m.sectionTitle)}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.sectionSubtitle)}
          </p>
        </div>
        <Button
          disabled={meshQuery.isFetching}
          onClick={() => {
            void meshQuery.refetch();
          }}
          size="compact"
          tone="ghost"
        >
          <Icon
            className={
              meshQuery.isFetching
                ? "animate-spin motion-reduce:animate-none"
                : undefined
            }
            icon={RefreshIcon}
            size={14}
          />
          {t(m.refresh)}
        </Button>
      </div>

      <div className="overflow-hidden rounded-2xl bg-card shadow-outline">
        {meshQuery.isPending ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            {t(m.loading)}
          </p>
        ) : meshQuery.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
            <FormFeedback tone="danger">{t(m.loadError)}</FormFeedback>
            <Button
              onClick={() => void meshQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              {t(m.retry)}
            </Button>
          </div>
        ) : snapshot && gameMode ? (
          <div className="divide-y divide-border/60">
            {/* Game Mode Auto-Yield control row */}
            <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground">
                    {t(m.gameModeTitle)}
                  </span>
                  {gameModeMeta ? (
                    <StatusPill tone={gameModeMeta.tone}>
                      {gameModeMeta.label}
                    </StatusPill>
                  ) : null}
                  <StatusPill
                    tone={
                      !meshOnline
                        ? "neutral"
                        : snapshot.is_local_fallback
                          ? "info"
                          : "success"
                    }
                  >
                    {!meshOnline
                      ? t(m.statusOffline)
                      : snapshot.is_local_fallback
                        ? t(m.statusFallback)
                        : t(m.statusOnline)}
                  </StatusPill>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(m.gameModeDescription)}
                </p>
                {activeAction ||
                triggerProcess ||
                reroutedId ||
                (typeof gameMode.cooldown_remaining_s === "number" &&
                  gameMode.cooldown_remaining_s > 0) ||
                typeof gameMode.gpu_utilization_pct === "number" ? (
                  <div
                    className={cn(
                      "mt-2 flex max-w-full min-w-0 flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs tabular-nums",
                      isGameModeEngaged
                        ? gameMode.state === "cooldown" ||
                          gameMode.state === "recovering"
                          ? "border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)] text-foreground"
                          : "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/55 text-foreground"
                        : "border-border/60 bg-muted/35 text-muted-foreground",
                    )}
                    data-game-mode-yield-banner=""
                  >
                    {activeAction ? (
                      <StatusPill
                        tone={
                          gameMode.state === "cooldown" ||
                          gameMode.state === "recovering"
                            ? "info"
                            : "warning"
                        }
                      >
                        {activeAction}
                      </StatusPill>
                    ) : null}
                    {triggerProcess ? (
                      <span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md bg-card/80 px-2 py-0.5 font-medium break-all text-foreground">
                        <Icon
                          className="shrink-0 text-app-warning"
                          icon={Alert02Icon}
                          size={12}
                        />
                        <span className="min-w-0 break-all">
                          {t(m.gameModeTrigger, {
                            process: triggerProcess,
                          })}
                        </span>
                      </span>
                    ) : null}
                    {reroutedPeerLabel ? (
                      <span className="max-w-full min-w-0 rounded-md bg-card/80 px-2 py-0.5 font-medium break-all text-foreground">
                        {t(m.gameModeReroutedPeer, {
                          peer: reroutedPeerLabel,
                        })}
                      </span>
                    ) : null}
                    {typeof gameMode.cooldown_remaining_s === "number" &&
                    gameMode.cooldown_remaining_s > 0 ? (
                      <StatusPill tone="info">
                        {t(m.gameModeCooldown, {
                          seconds: String(
                            Math.round(gameMode.cooldown_remaining_s),
                          ),
                        })}
                      </StatusPill>
                    ) : null}
                    {typeof gameMode.gpu_utilization_pct === "number" ? (
                      <span className="rounded-md bg-card/70 px-2 py-0.5 font-mono text-muted-foreground">
                        {t(m.gameModeGpuUtilization, {
                          pct: String(Math.round(gameMode.gpu_utilization_pct)),
                        })}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <button
                aria-checked={gameMode.enabled}
                aria-label={t(m.gameModeToggleLabel)}
                className={cn(
                  "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                  gameMode.enabled ? "bg-primary" : "bg-muted-foreground/30",
                )}
                disabled={gameModeMutation.isPending}
                onClick={() => {
                  if (
                    gameModePendingRef.current ||
                    gameModeMutation.isPending
                  ) {
                    return;
                  }
                  gameModePendingRef.current = true;
                  gameModeMutation.mutate(!gameMode.enabled);
                }}
                role="switch"
                type="button"
              >
                <span
                  className={cn(
                    "pointer-events-none block size-5 rounded-full bg-background shadow-sm transition-transform",
                    gameMode.enabled ? "translate-x-5" : "translate-x-0",
                  )}
                />
              </button>
            </div>

            {gameModeMutation.isError ? (
              <div className="px-4 py-2.5">
                <FormFeedback tone="danger">{t(m.updateError)}</FormFeedback>
              </div>
            ) : null}

            {aggregateTotalVramGb > 0 ? (
              <div className="space-y-2 px-4 py-3.5" data-mesh-vram-bar="">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
                  <span className="font-medium text-foreground">
                    {t(m.meshVramTitle)}
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {t(m.meshVramSummary, {
                      free: formatGb(aggregateFreeVramGb),
                      online: String(onlineVramPeers.length),
                      total: formatGb(aggregateTotalVramGb),
                      used: formatGb(aggregateUsedVramGb),
                    })}
                  </span>
                </div>
                <SegmentedBar
                  ariaLabel={t(m.meshVramAria, {
                    online: String(onlineVramPeers.length),
                    total: formatGb(aggregateTotalVramGb),
                    used: formatGb(aggregateUsedVramGb),
                  })}
                  formatValue={(gb) => `${formatGb(gb)} GB`}
                  segments={aggregateVramSegments}
                  showLegend
                  size="md"
                  total={aggregateTotalVramGb}
                />
              </div>
            ) : null}

            {/* Mesh peers list */}
            <div className="space-y-2.5 px-4 py-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {t(m.peersHeading)}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t(m.peersCount, { count: peers.length })}
                </span>
              </div>

              {peers.length === 0 ? (
                <p className="rounded-lg bg-muted/45 px-3 py-3 text-xs text-muted-foreground">
                  {t(m.peersEmpty)}
                </p>
              ) : (
                <ul className="space-y-2">
                  {peers.map((peer) => {
                    const models = peer.loaded_models;
                    const isFailover =
                      Boolean(snapshot.failover_target_id) &&
                      snapshot.failover_target_id === peer.id;
                    return (
                      <li
                        className="rounded-xl border border-border/60 bg-app-surface px-3 py-2.5"
                        key={peer.id}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Icon
                              className="shrink-0 text-muted-foreground"
                              icon={LaptopIcon}
                              size={15}
                            />
                            <span className="truncate text-sm font-medium text-foreground">
                              {peer.display_name}
                            </span>
                            {peer.is_local ? (
                              <StatusPill tone="neutral">
                                {t(m.peerLocalBadge)}
                              </StatusPill>
                            ) : null}
                            {isFailover ? (
                              <StatusPill tone="info">
                                {t(m.peerFailoverTarget)}
                              </StatusPill>
                            ) : null}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {peer.thermal_throttled ? (
                              <StatusPill tone="warning">
                                <span className="inline-flex items-center gap-1">
                                  <Icon icon={Alert02Icon} size={12} />
                                  {t(m.peerThermalThrottled)}
                                </span>
                              </StatusPill>
                            ) : null}
                            <StatusPill
                              tone={peer.healthy ? "success" : "danger"}
                            >
                              {peer.healthy
                                ? t(m.peerHealthy)
                                : t(m.peerUnhealthy)}
                            </StatusPill>
                          </div>
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                          {typeof peer.total_vram_gb === "number" &&
                          peer.total_vram_gb > 0 ? (
                            <span>
                              {t(m.peerVram, {
                                free: formatGb(peer.free_vram_gb),
                                total: formatGb(peer.total_vram_gb),
                              })}
                            </span>
                          ) : null}
                          {typeof peer.latency_ms === "number" &&
                          peer.latency_ms > 0 ? (
                            <span>
                              {t(m.peerLatency, {
                                ms: String(Math.round(peer.latency_ms)),
                              })}
                            </span>
                          ) : null}
                          {typeof peer.max_slots === "number" &&
                          peer.max_slots > 0 ? (
                            <span>
                              {t(m.peerSlots, {
                                active: String(peer.active_slots),
                                max: String(peer.max_slots),
                              })}
                            </span>
                          ) : null}
                          {peer.transport ? (
                            <span className="uppercase">{peer.transport}</span>
                          ) : null}
                        </div>

                        {models.length > 0 ? (
                          <div className="mt-2 flex flex-wrap gap-1">
                            {models.map((model) => (
                              <span
                                className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                                key={model}
                              >
                                {model}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
