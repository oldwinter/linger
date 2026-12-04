import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  GameController02Icon,
  GlobalIcon,
  Layers01Icon,
  RefreshIcon,
  ServerStack01Icon,
  Wifi01Icon,
} from "@hugeicons/core-free-icons";

import { Link } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { formatLocale, type Language, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localArenaStrings as m } from "./local-arena.messages";
import type {
  ClusterPoolPreview,
  ComputeMeshSnapshot,
  DiscoverySource,
  GameModeYieldStatus,
  MeshPeerStatus,
} from "./types";

const GIB = 1024 ** 3;

export interface ComputeMeshPanelProps {
  readonly mesh?: ComputeMeshSnapshot;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly gameModeError?: string | null;
  readonly noComputer?: boolean;
  readonly computersHref?: string;
  readonly togglingGameMode?: boolean;
  readonly onToggleGameMode?: (enabled: boolean) => void;
  readonly onRefresh?: () => void;
}

function formatGiB(bytes: number, language: Language): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 GB";
  const gib = bytes / GIB;
  const digits = gib >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat(formatLocale(language), {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  }).format(gib)} GB`;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function transportMeta(
  source: DiscoverySource,
  t: Translate,
): { readonly label: string; readonly icon: IconSvgElement } {
  switch (source) {
    case "local":
      return { icon: ComputerIcon, label: t(m.transportLocal) };
    case "mdns":
      return { icon: Wifi01Icon, label: t(m.transportMdns) };
    case "tailscale":
      return { icon: GlobalIcon, label: t(m.transportTailscale) };
    case "manual":
      return { icon: ServerStack01Icon, label: t(m.transportManual) };
  }
}

function peerHealthBadge(
  peer: MeshPeerStatus,
  t: Translate,
): {
  readonly label: string;
  readonly tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  if (!peer.online) {
    return { label: t(m.peerOffline), tone: "neutral" };
  }
  switch (peer.circuit_state) {
    case "open":
      return { label: t(m.circuitOpen), tone: "danger" };
    case "half_open":
      return { label: t(m.circuitHalfOpen), tone: "warning" };
    case "closed":
      return { label: t(m.circuitHealthy), tone: "success" };
  }
}

function gameModeStateBadge(
  gm: GameModeYieldStatus,
  t: Translate,
): {
  readonly label: string;
  readonly tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  switch (gm.state) {
    case "yielding":
      return { label: t(m.gameModeStateYielding), tone: "warning" };
    case "cooldown":
      return { label: t(m.gameModeStateCooldown), tone: "info" };
    case "normal":
      return { label: t(m.gameModeStateStandby), tone: "success" };
    case "disabled":
      return { label: t(m.gameModeStateDisabled), tone: "neutral" };
  }
}

function gameModeActionCopy(gm: GameModeYieldStatus, t: Translate): string {
  switch (gm.active_action) {
    case "pause_background_models":
      return t(m.gameModeActionPause);
    case "migrate_to_peer":
      return t(m.gameModeActionMigrate, {
        peer: gm.target_peer_id ?? "peer",
      });
    case "resume_after_cooldown":
      return t(m.gameModeActionResume);
    case "none":
      return t(m.gameModeActionNone);
  }
}

export function ComputeMeshPanel({
  computersHref,
  error,
  gameModeError,
  loading = false,
  mesh,
  noComputer = false,
  onRefresh,
  onToggleGameMode,
  togglingGameMode = false,
}: ComputeMeshPanelProps) {
  const { language, t } = useTranslation();

  if (error) {
    return (
      <div
        className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center text-xs text-app-danger"
        role="alert"
      >
        <span>{error || t(m.meshLoadError)}</span>
        {onRefresh ? (
          <Button onClick={onRefresh} size="compact" tone="secondary">
            {t(m.retryButton)}
          </Button>
        ) : null}
      </div>
    );
  }

  if (loading && !mesh) {
    return (
      <div className="flex items-center justify-center rounded-xl border border-border bg-card py-12">
        <Spinner size={20} />
      </div>
    );
  }

  if (noComputer && !mesh) {
    return (
      <section
        className="rounded-xl border border-border bg-card p-8 text-center"
        data-mesh-no-computer="true"
      >
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.meshNoComputerTitle)}
        </h3>
        <p className="mx-auto mt-1.5 max-w-md text-xs text-muted-foreground">
          {t(m.meshNoComputerHint)}
        </p>
        {computersHref ? (
          <div className="mt-4">
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
              to={computersHref}
            >
              {t(m.meshOpenComputers)}
            </Link>
          </div>
        ) : null}
      </section>
    );
  }

  if (!mesh) {
    return (
      <div className="rounded-xl border border-border bg-card p-8 text-center text-xs text-muted-foreground">
        {t(m.meshPeersEmpty)}
      </div>
    );
  }

  const onlinePeers = mesh.peers.filter((peer) => peer.online);
  const aggregateFreeBytes = onlinePeers.reduce(
    (sum, peer) => sum + Math.max(0, peer.free_memory_bytes),
    0,
  );
  const activeSlots = onlinePeers.reduce(
    (sum, peer) => sum + peer.active_slots,
    0,
  );
  const totalSlots = onlinePeers.reduce(
    (sum, peer) => sum + peer.total_slots,
    0,
  );
  const activePeer = mesh.peers.find(
    (peer) => peer.peer_id === mesh.active_route_peer_id,
  );

  const gmBadge = gameModeStateBadge(mesh.game_mode, t);

  return (
    <div className="space-y-4" data-local-arena="compute-mesh">
      {/* 1. Multi-Host Compute Pool Topology Summary */}
      <section
        aria-label={t(m.meshSummaryTitle)}
        className="rounded-xl border border-border bg-card p-4 shadow-2xs"
        data-mesh-card="pool-topology"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-1.5">
              <Icon
                className="text-app-info"
                icon={ServerStack01Icon}
                size={16}
              />
              <h3 className="text-sm font-semibold text-foreground">
                {t(m.meshSummaryTitle)}
              </h3>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.meshSummarySubtitle)}
            </p>
          </div>
          {onRefresh ? (
            <Button
              data-action="refresh-mesh"
              loading={loading}
              onClick={onRefresh}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />
              <span>{t(m.refreshButton)}</span>
            </Button>
          ) : null}
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <SummaryStat
            label={t(m.meshOnlinePeers)}
            value={`${String(onlinePeers.length)} / ${String(mesh.peers.length)}`}
          />
          <SummaryStat
            label={t(m.meshPoolFreeVram)}
            value={formatGiB(aggregateFreeBytes, language)}
          />
          <SummaryStat
            label={t(m.meshActiveSlots)}
            value={`${String(activeSlots)} / ${String(totalSlots)}`}
          />
          <SummaryStat
            label={t(m.meshFailoverPolicy)}
            value={
              mesh.is_local_fallback || !activePeer
                ? t(m.meshFailoverLocal)
                : t(m.meshFailoverRemote, { peer: activePeer.display_name })
            }
          />
        </div>
      </section>

      {/* 2. Game-Mode Auto-Yield Live Toggle & Cooldown Status Badge */}
      <section
        aria-label={t(m.gameModeTitle)}
        className="rounded-xl border border-border bg-card p-4 shadow-2xs"
        data-mesh-card="game-mode-yield"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Icon
                className="text-app-warning"
                icon={GameController02Icon}
                size={16}
              />
              <h3 className="text-sm font-semibold text-foreground">
                {t(m.gameModeTitle)}
              </h3>
              <StatusPill tone={gmBadge.tone}>{gmBadge.label}</StatusPill>
              {mesh.game_mode.cooldown_remaining_s > 0 ? (
                <span
                  className="rounded-md bg-app-info/15 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-app-info"
                  data-game-mode-cooldown={mesh.game_mode.cooldown_remaining_s}
                >
                  {t(m.gameModeCooldownBadge, {
                    seconds: mesh.game_mode.cooldown_remaining_s,
                  })}
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(m.gameModeSubtitle)}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="font-medium text-foreground">
                {gameModeActionCopy(mesh.game_mode, t)}
              </span>
              {mesh.game_mode.trigger_process ? (
                <span className="font-mono text-muted-foreground">
                  {t(m.gameModeTriggerProcess, {
                    process: mesh.game_mode.trigger_process,
                  })}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              aria-checked={mesh.game_mode.enabled}
              aria-label={t(m.gameModeToggleLabel)}
              className={cn(
                "inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                mesh.game_mode.enabled ? "bg-primary" : "bg-muted",
              )}
              data-action="toggle-game-mode"
              disabled={togglingGameMode || !onToggleGameMode}
              onClick={() => onToggleGameMode?.(!mesh.game_mode.enabled)}
              role="switch"
              type="button"
            >
              <span
                className={cn(
                  "pointer-events-none block h-5 w-5 rounded-full bg-card shadow-xs transition-transform",
                  mesh.game_mode.enabled ? "translate-x-5" : "translate-x-0",
                )}
              />
            </button>
          </div>
        </div>
        {gameModeError ? (
          <div className="mt-3">
            <FormFeedback tone="danger">{gameModeError}</FormFeedback>
          </div>
        ) : null}
      </section>

      {/* 3. Peer Health / VRAM / RTT Rows */}
      <section
        aria-label={t(m.meshPeersHeading)}
        className="rounded-xl border border-border bg-card shadow-2xs"
        data-mesh-card="peer-rows"
      >
        <div className="border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-foreground">
            {t(m.meshPeersHeading)}
          </h3>
        </div>
        {mesh.peers.length === 0 ? (
          <div className="p-6 text-center text-xs text-muted-foreground">
            {t(m.meshPeersEmpty)}
          </div>
        ) : (
          <div className="divide-y divide-border" role="list">
            {mesh.peers.map((peer) => (
              <PeerRow
                isActiveRoute={peer.peer_id === mesh.active_route_peer_id}
                key={peer.peer_id}
                language={language}
                peer={peer}
                t={t}
              />
            ))}
          </div>
        )}
      </section>

      {/* 4. Distributed Cluster Pool Preview */}
      <ClusterPoolCard cluster={mesh.cluster} language={language} t={t} />
    </div>
  );
}

function SummaryStat({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/40 px-3 py-2">
      <div className="truncate text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 truncate text-base font-semibold tabular-nums text-foreground">
        {value}
      </div>
    </div>
  );
}

function PeerRow({
  isActiveRoute,
  language,
  peer,
  t,
}: {
  readonly isActiveRoute: boolean;
  readonly language: Language;
  readonly peer: MeshPeerStatus;
  readonly t: Translate;
}) {
  const transport = transportMeta(peer.discovery_source, t);
  const health = peerHealthBadge(peer, t);
  const usedBytes = Math.max(
    0,
    peer.total_memory_bytes - peer.free_memory_bytes,
  );
  const usedPct =
    peer.total_memory_bytes > 0
      ? clampPct((usedBytes / peer.total_memory_bytes) * 100)
      : 0;

  return (
    <div
      className={cn(
        "flex flex-col gap-3 px-4 py-3 lg:flex-row lg:items-center lg:justify-between",
        isActiveRoute && "bg-app-accent-surface/40",
      )}
      data-mesh-peer-id={peer.peer_id}
      role="listitem"
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Icon
            className="text-muted-foreground"
            icon={transport.icon}
            size={15}
          />
          <span className="truncate text-sm font-semibold text-foreground">
            {peer.display_name}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
            {transport.label}
          </span>
          <StatusPill tone={health.tone}>{health.label}</StatusPill>
          <StatusPill tone={peer.thermally_healthy ? "success" : "danger"}>
            {peer.thermally_healthy ? t(m.peerThermalOk) : t(m.peerThermalHot)}
          </StatusPill>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
          <span>
            {t(m.peerRttLabel, {
              rtt: peer.is_local ? "0.0" : peer.rtt_ms.toFixed(1),
            })}
          </span>
          <span>·</span>
          <span>
            {t(m.peerQueueLabel, {
              active: peer.active_slots,
              queued: peer.queued_requests,
              total: peer.total_slots,
            })}
          </span>
          <span>·</span>
          <span className="font-mono text-[11px]">{peer.endpoint_url}</span>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {peer.loaded_models.length > 0 ? (
            peer.loaded_models.map((model) => (
              <span
                className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-secondary-foreground"
                key={model}
              >
                {model}
              </span>
            ))
          ) : (
            <span className="text-[11px] text-muted-foreground">
              {t(m.peerNoModelsLoaded)}
            </span>
          )}
        </div>
      </div>

      <div className="w-full shrink-0 space-y-1 lg:w-56">
        <div className="flex items-center justify-between text-[11px] tabular-nums">
          <span className="text-muted-foreground">
            {t(m.peerMemoryLabel, {
              free: formatGiB(peer.free_memory_bytes, language),
              total: formatGiB(peer.total_memory_bytes, language),
            })}
          </span>
          <span className="font-mono text-foreground">
            {Math.round(usedPct)}%
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              "h-full rounded-full",
              usedPct >= 90
                ? "bg-telemetry-bad"
                : usedPct >= 75
                  ? "bg-telemetry-warn"
                  : "bg-telemetry-weights",
            )}
            style={{ width: `${String(usedPct)}%` }}
          />
        </div>
      </div>
    </div>
  );
}

function ClusterPoolCard({
  cluster,
  language,
  t,
}: {
  readonly cluster?: ClusterPoolPreview | null;
  readonly language: Language;
  readonly t: Translate;
}) {
  return (
    <section
      aria-label={t(m.clusterTitle)}
      className="rounded-xl border border-border bg-card p-4 shadow-2xs"
      data-mesh-card="cluster-topology"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5">
            <Icon className="text-app-info" icon={Layers01Icon} size={16} />
            <h3 className="text-sm font-semibold text-foreground">
              {t(m.clusterTitle)}
            </h3>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.clusterSubtitle)}
          </p>
        </div>

        {cluster ? (
          <StatusPill tone={cluster.valid ? "success" : "danger"}>
            {cluster.valid
              ? t(m.clusterBudgetValid)
              : t(m.clusterBudgetInvalid)}
          </StatusPill>
        ) : null}
      </div>

      {!cluster ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {t(m.clusterEmpty)}
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-foreground">
                {cluster.name}
              </span>
              <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-secondary-foreground">
                {cluster.backend === "mlx_distributed"
                  ? t(m.clusterBackendMlx)
                  : t(m.clusterBackendLlamaRpc)}
              </span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {cluster.parallelism_mode === "tensor"
                  ? t(m.clusterModeTensor)
                  : t(m.clusterModePipeline)}
              </span>
              <span className="font-mono text-foreground/80">
                {cluster.model_id} · {cluster.quant}
              </span>
            </div>
            <span className="font-mono tabular-nums text-muted-foreground">
              {t(m.clusterAggregateLabel, {
                pct: Math.round(cluster.cluster_utilization_pct),
                required: formatGiB(cluster.total_required_bytes, language),
                usable: formatGiB(cluster.total_usable_cluster_bytes, language),
              })}
            </span>
          </div>

          {cluster.errors.length > 0 ? (
            <div className="space-y-1 rounded-lg border border-destructive/30 bg-app-danger/10 p-2.5 text-xs text-app-danger">
              {cluster.errors.map((issue) => (
                <div
                  className="flex items-center gap-1.5"
                  key={`${issue.code}-${issue.node_id ?? ""}`}
                >
                  <Icon icon={Alert02Icon} size={14} />
                  <span>{issue.message}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-xs text-app-success">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{t(m.clusterBudgetValid)}</span>
            </div>
          )}

          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {cluster.shards.map((shard) => {
              const pct = clampPct(shard.budget_utilization_pct);
              return (
                <div
                  className="rounded-lg border border-border bg-card p-3"
                  data-cluster-shard={shard.node_id}
                  key={shard.node_id}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-foreground">
                        {shard.display_name}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {shard.gpu_model}
                      </div>
                    </div>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-foreground">
                      {t(m.clusterShardLayers, {
                        count: shard.layer_count,
                        end: shard.layer_end,
                        start: shard.layer_start,
                      })}
                    </span>
                  </div>

                  <div className="mt-2 space-y-1">
                    <div className="flex justify-between text-[11px] tabular-nums text-muted-foreground">
                      <span>
                        {t(m.clusterShardBudget, {
                          assigned: formatGiB(
                            shard.total_assigned_bytes,
                            language,
                          ),
                          budget: formatGiB(
                            shard.usable_budget_bytes,
                            language,
                          ),
                          pct: Math.round(pct),
                        })}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-full rounded-full",
                          pct > 95
                            ? "bg-telemetry-bad"
                            : pct > 80
                              ? "bg-telemetry-warn"
                              : "bg-telemetry-kv",
                        )}
                        style={{ width: `${String(pct)}%` }}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
