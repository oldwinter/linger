import {
  Alert02Icon,
  FlashIcon,
  LaptopIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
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
    case "paused_background":
    case "pause_background":
      return t(m.gameModeActionPausedBackground);
    case "rerouted_to_peer":
    case "reroute_to_peer":
      return t(m.gameModeActionRerouted);
    case "unloaded_models":
    case "unload_models":
      return t(m.gameModeActionUnloaded);
    case "none":
    case "":
    case undefined:
      return null;
    default:
      return action;
  }
}

function formatGb(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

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
  });

  const snapshot = meshQuery.data;
  const peers = Array.isArray(snapshot?.peers) ? snapshot.peers : [];
  const gameMode = snapshot?.game_mode;
  const meshOnline = snapshot?.online ?? online;
  const gameModeMeta = gameMode ? gameModeStateMeta(gameMode, t) : null;
  const activeAction = gameMode
    ? gameModeActionLabel(gameMode.active_action, t)
    : null;

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="space-y-3"
      data-compute-mesh-section={computerId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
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

      <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-outline">
        {meshQuery.isPending ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            {t(m.loading)}
          </p>
        ) : meshQuery.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
            <FormFeedback tone="danger">
              {errorMessage(meshQuery.error) || t(m.loadError)}
            </FormFeedback>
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
                  <Icon
                    className="shrink-0 text-muted-foreground"
                    icon={FlashIcon}
                    size={15}
                  />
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
                gameMode.trigger_process ||
                (typeof gameMode.cooldown_remaining_s === "number" &&
                  gameMode.cooldown_remaining_s > 0) ||
                typeof gameMode.gpu_utilization_pct === "number" ? (
                  <div className="flex flex-wrap gap-2 pt-1 text-xs text-muted-foreground">
                    {activeAction ? (
                      <span className="rounded-md bg-muted px-2 py-0.5 text-foreground">
                        {activeAction}
                      </span>
                    ) : null}
                    {gameMode.trigger_process ? (
                      <span className="rounded-md bg-muted px-2 py-0.5">
                        {t(m.gameModeTrigger, {
                          process: gameMode.trigger_process,
                        })}
                      </span>
                    ) : null}
                    {gameMode.rerouted_peer_id ? (
                      <span className="rounded-md bg-muted px-2 py-0.5">
                        {t(m.gameModeReroutedPeer, {
                          peer: gameMode.rerouted_peer_id,
                        })}
                      </span>
                    ) : null}
                    {typeof gameMode.cooldown_remaining_s === "number" &&
                    gameMode.cooldown_remaining_s > 0 ? (
                      <span className="rounded-md bg-muted px-2 py-0.5 tabular-nums">
                        {t(m.gameModeCooldown, {
                          seconds: String(
                            Math.round(gameMode.cooldown_remaining_s),
                          ),
                        })}
                      </span>
                    ) : null}
                    {typeof gameMode.gpu_utilization_pct === "number" ? (
                      <span className="rounded-md bg-muted px-2 py-0.5 tabular-nums">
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
                <FormFeedback tone="danger">
                  {errorMessage(gameModeMutation.error) || t(m.updateError)}
                </FormFeedback>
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
                    const models = Array.isArray(peer.loaded_models)
                      ? peer.loaded_models
                      : [];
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
                              {peer.display_name || peer.id}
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
                                active: String(peer.active_slots ?? 0),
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
