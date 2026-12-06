import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Moon02Icon,
  Search01Icon,
  Sun01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";
import { AgentAvatarPortrait } from "@/features/rooms/members/agent-avatar-portrait";
import { useT } from "@/i18n/use-translation";

import { liveStudioMessages as m } from "./live-studio.messages";
import { formatQuotaCountdown } from "./queries";
import type {
  LiveStudioAgentEntry,
  LiveStudioHandoffEdge,
  StudioAgentState,
  StudioLighting,
} from "./types";

const MAX_HANDOFF_ARCS = 6;
const CONFETTI_DOT_IDS = ["c1", "c2", "c3", "c4", "c5"] as const;

export interface StudioMicroOfficeProps {
  readonly agents: readonly LiveStudioAgentEntry[];
  readonly handoffEdges: readonly LiveStudioHandoffEdge[];
  readonly lighting: StudioLighting;
  readonly onSelectAgent: (agent: LiveStudioAgentEntry) => void;
  readonly quotaResetAt?: string | null;
  readonly reducedMotion: boolean;
  readonly selectedActorId?: string;
  readonly visible: boolean;
}

function stateLabel(
  state: StudioAgentState,
  t: ReturnType<typeof useT>,
): string {
  switch (state) {
    case "idle":
      return t(m.stateIdle);
    case "working":
      return t(m.stateWorking);
    case "look_around":
      return t(m.stateLookAround);
    case "needs_you":
      return t(m.stateNeedsYou);
    case "error":
      return t(m.stateError);
    case "waiting_quota":
      return t(m.stateWaitingQuota);
    case "done":
      return t(m.stateDone);
  }
}

function statePillTone(
  state: StudioAgentState,
): "danger" | "info" | "neutral" | "success" | "warning" {
  switch (state) {
    case "working":
    case "look_around":
      return "info";
    case "needs_you":
    case "waiting_quota":
      return "warning";
    case "error":
      return "danger";
    case "done":
      return "success";
    case "idle":
      return "neutral";
  }
}

function computeDeskPoint(index: number, total: number, maxCols = 3) {
  const cols = Math.min(maxCols, Math.max(1, total));
  const rows = Math.max(1, Math.ceil(total / cols));
  const col = index % cols;
  const row = Math.floor(index / cols);
  return {
    x: ((col + 0.5) / cols) * 1000,
    y: ((row + 0.5) / rows) * 420,
  };
}

function resolveEarliestQuotaReset(
  studioQuotaResetAt: string | null | undefined,
  agents: readonly LiveStudioAgentEntry[],
): string | null {
  const candidates: string[] = [];
  if (studioQuotaResetAt) candidates.push(studioQuotaResetAt);
  for (const agent of agents) {
    if (agent.quota_reset_at) candidates.push(agent.quota_reset_at);
  }
  let earliest: string | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const value of candidates) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed < earliestMs) {
      earliestMs = parsed;
      earliest = value;
    }
  }
  return earliest;
}

function useQuotaCountdownNow(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return nowMs;
}

function QuotaWallCountdownBadge({
  resetAt,
  visible,
}: {
  readonly resetAt: string | null;
  readonly visible: boolean;
}) {
  const t = useT();
  const nowMs = useQuotaCountdownNow(visible && Boolean(resetAt));
  const countdown = formatQuotaCountdown(resetAt, nowMs);
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-app-surface-soft px-2.5 py-0.5 text-xs font-medium text-app-ink tabular-nums"
      data-testid="quota-wall-countdown"
    >
      <Icon icon={Clock01Icon} size={12} />
      <span>
        {countdown
          ? t(m.quotaCountdownLabel, { countdown })
          : t(m.quotaReadySoon)}
      </span>
    </span>
  );
}

function QuotaDeskCountdownLabel({
  resetAt,
  visible,
}: {
  readonly resetAt: string | null | undefined;
  readonly visible: boolean;
}) {
  const t = useT();
  const nowMs = useQuotaCountdownNow(visible && Boolean(resetAt));
  const countdown = formatQuotaCountdown(resetAt, nowMs);
  if (!countdown) return null;
  return (
    <span className="shrink-0 font-medium text-app-warning">
      {t(m.quotaDeskReset, { countdown })}
    </span>
  );
}

/**
 * Seven-state real-event micro-office radar reusing all 24 curated animated
 * WebP avatars, paper-plane handoff arcs, context-compaction robot vacuum,
 * quota night-light countdown, monitor smoke (`error_streak >= 3`), and
 * restrained 1.4s completion confetti.
 */
export function StudioMicroOffice({
  agents,
  handoffEdges,
  lighting,
  onSelectAgent,
  quotaResetAt,
  reducedMotion,
  selectedActorId,
  visible,
}: StudioMicroOfficeProps) {
  const t = useT();
  const hasWaitingQuotaAgent = agents.some(
    (agent) => agent.state === "waiting_quota",
  );
  const effectiveLighting: StudioLighting =
    lighting === "night_quota_wait" || hasWaitingQuotaAgent
      ? "night_quota_wait"
      : "day";
  const isNightQuota = effectiveLighting === "night_quota_wait";

  const effectiveQuotaResetAt = useMemo(
    () => resolveEarliestQuotaReset(quotaResetAt, agents),
    [agents, quotaResetAt],
  );

  const deskIndexByActor = useMemo(() => {
    const map = new Map<string, number>();
    agents.forEach((agent, index) => {
      map.set(agent.actor_id, index);
    });
    return map;
  }, [agents]);

  const actorNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents) {
      map.set(agent.actor_id, agent.display_name);
    }
    return map;
  }, [agents]);

  const visibleHandoffs = useMemo(
    () =>
      handoffEdges
        .filter(
          (edge) =>
            edge.from_actor_id !== edge.to_actor_id &&
            deskIndexByActor.has(edge.from_actor_id) &&
            deskIndexByActor.has(edge.to_actor_id),
        )
        .slice(0, MAX_HANDOFF_ARCS),
    [deskIndexByActor, handoffEdges],
  );

  const counts = useMemo(() => {
    let working = 0;
    let lookAround = 0;
    let needsYou = 0;
    let error = 0;
    let done = 0;
    for (const agent of agents) {
      if (agent.state === "working") working += 1;
      else if (agent.state === "look_around") lookAround += 1;
      else if (agent.state === "needs_you") needsYou += 1;
      else if (agent.state === "error") error += 1;
      else if (agent.state === "done") done += 1;
    }
    return { done, error, lookAround, needsYou, working };
  }, [agents]);

  return (
    <section
      aria-label={t(m.tabFloor)}
      className="live-studio-floor p-4 sm:p-5"
      data-lighting={effectiveLighting}
      data-testid="live-studio-floor"
    >
      {/* Top studio wall bar: lighting mode, quota countdown, and active counts */}
      <div className="relative z-10 mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-app-surface/90 px-3.5 py-2.5 backdrop-blur-sm">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={isNightQuota ? "warning" : "neutral"}>
            <span className="inline-flex items-center gap-1.5">
              <Icon icon={isNightQuota ? Moon02Icon : Sun01Icon} size={13} />
              <span>
                {isNightQuota
                  ? t(m.lightingNightQuotaLabel)
                  : t(m.lightingDayLabel)}
              </span>
            </span>
          </StatusPill>

          {isNightQuota ? (
            <QuotaWallCountdownBadge
              resetAt={effectiveQuotaResetAt}
              visible={visible}
            />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs text-app-muted tabular-nums">
          {counts.working > 0 ? (
            <StatusPill tone="info">
              {t(m.activeCountLabel, { count: counts.working })}
            </StatusPill>
          ) : null}
          {counts.lookAround > 0 ? (
            <StatusPill tone="info">
              {t(m.lookAroundCountLabel, { count: counts.lookAround })}
            </StatusPill>
          ) : null}
          {counts.needsYou > 0 ? (
            <StatusPill tone="warning">
              {t(m.needsYouCountLabel, { count: counts.needsYou })}
            </StatusPill>
          ) : null}
          {counts.error > 0 ? (
            <StatusPill tone="danger">
              {t(m.errorCountLabel, { count: counts.error })}
            </StatusPill>
          ) : null}
          {counts.done > 0 ? (
            <StatusPill tone="success">
              {t(m.doneCountLabel, { count: counts.done })}
            </StatusPill>
          ) : null}
          {visibleHandoffs.length > 0 ? (
            <span className="rounded-full border border-border bg-app-surface-soft px-2 py-0.5 text-2xs text-app-muted">
              {t(m.handoffArcCountLabel, { count: visibleHandoffs.length })}
            </span>
          ) : null}
        </div>
      </div>

      {/* Workstation desks + subtle flying paper-plane handoff SVG overlay */}
      <div className="relative">
        {visibleHandoffs.length > 0 ? (
          <svg
            aria-label={t(m.handoffArcCountLabel, {
              count: visibleHandoffs.length,
            })}
            className="pointer-events-none absolute inset-0 z-0 hidden h-full w-full overflow-visible lg:block"
            data-reduced-motion={reducedMotion ? "true" : "false"}
            data-testid="handoff-arcs-overlay"
            preserveAspectRatio="none"
            viewBox="0 0 1000 420"
          >
            <defs>
              <marker
                id="studio-handoff-arrow"
                markerHeight="6"
                markerWidth="6"
                orient="auto"
                refX="5"
                refY="3"
              >
                <path
                  d="M0,0 L6,3 L0,6 Z"
                  fill="currentColor"
                  className="text-app-info"
                />
              </marker>
            </defs>
            {visibleHandoffs.map((edge, idx) => {
              const fromIndex = deskIndexByActor.get(edge.from_actor_id) ?? 0;
              const toIndex = deskIndexByActor.get(edge.to_actor_id) ?? 0;
              const maxCols = selectedActorId ? 2 : 3;
              const fromPt = computeDeskPoint(
                fromIndex,
                agents.length,
                maxCols,
              );
              const toPt = computeDeskPoint(toIndex, agents.length, maxCols);
              const midX = (fromPt.x + toPt.x) / 2;
              const midY = Math.min(fromPt.y, toPt.y) - 48 - (idx % 3) * 14;
              const pathD = `M ${fromPt.x} ${fromPt.y} Q ${midX} ${midY} ${toPt.x} ${toPt.y}`;
              const fromName =
                actorNameById.get(edge.from_actor_id) ?? edge.from_actor_id;
              const toName =
                actorNameById.get(edge.to_actor_id) ?? edge.to_actor_id;
              const edgeKey = `${edge.from_actor_id}-${edge.to_actor_id}-${edge.kind}-${edge.occurred_at ?? idx}`;
              return (
                <g
                  aria-label={t(m.paperPlaneArcAria, {
                    from: fromName,
                    to: toName,
                  })}
                  data-edge-kind={edge.kind}
                  data-testid="handoff-arc"
                  key={edgeKey}
                >
                  <path
                    className="live-studio-handoff-path"
                    d={pathD}
                    data-kind={edge.kind}
                    markerEnd="url(#studio-handoff-arrow)"
                  />
                  {!reducedMotion ? (
                    <g
                      className="live-studio-paper-plane"
                      data-testid="handoff-paper-plane"
                      transform={`translate(${midX}, ${midY + 24})`}
                    >
                      <polygon points="-7,-4 8,0 -7,4 -4,0" />
                    </g>
                  ) : null}
                </g>
              );
            })}
          </svg>
        ) : null}

        <div
          className={`relative z-10 grid grid-cols-1 gap-3.5 sm:grid-cols-2 ${
            selectedActorId ? "2xl:grid-cols-3" : "lg:grid-cols-3"
          }`}
          data-testid="studio-desk-grid"
        >
          {agents.map((agent) => (
            <StudioAgentDeskCard
              agent={agent}
              key={agent.actor_id}
              onSelect={onSelectAgent}
              reducedMotion={reducedMotion}
              selected={selectedActorId === agent.actor_id}
              visible={visible}
            />
          ))}
        </div>
      </div>
    </section>
  );
}

interface StudioAgentDeskCardProps {
  readonly agent: LiveStudioAgentEntry;
  readonly onSelect: (agent: LiveStudioAgentEntry) => void;
  readonly reducedMotion: boolean;
  readonly selected: boolean;
  readonly visible: boolean;
}

function StudioAgentDeskCard({
  agent,
  onSelect,
  reducedMotion,
  selected,
  visible,
}: StudioAgentDeskCardProps) {
  const t = useT();
  const avatarKey = resolveAgentAvatarKey({
    actorId: agent.actor_id,
    avatarKey: agent.avatar_key,
    name: agent.display_name,
  });
  const appearance = agentAvatarAppearance(avatarKey);
  const label = stateLabel(agent.state, t);
  const shouldAnimateAvatar =
    visible &&
    !reducedMotion &&
    (agent.state === "working" || agent.state === "look_around");
  const showMonitorSmoke = agent.state === "error" && agent.error_streak >= 3;
  const showConfetti = agent.state === "done" && !reducedMotion;

  const hoverTitle =
    agent.state === "idle"
      ? agent.role
        ? t(m.deskIdleHover, { role: agent.role })
        : t(m.deskIdleNoRole)
      : (agent.activity_label ?? label);

  return (
    <button
      aria-label={t(m.deskCardAria, { name: agent.display_name, state: label })}
      aria-pressed={selected}
      className={`live-studio-desk group flex min-w-0 w-full cursor-pointer flex-col gap-3 p-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        selected ? "ring-2 ring-ring" : ""
      }`}
      data-actor-id={agent.actor_id}
      data-compacting={agent.compacting ? "true" : "false"}
      data-motion-family={appearance.motion}
      data-state={agent.state}
      data-testid={`studio-desk-${agent.actor_id}`}
      data-voice-risk="confirm"
      onClick={() => onSelect(agent)}
      title={hoverTitle}
      type="button"
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        {/* Character workstation avatar zone */}
        <div
          className={`relative flex min-w-0 flex-1 items-center gap-3 ${
            agent.state === "look_around" && !reducedMotion
              ? "live-studio-patrol-actor"
              : ""
          }`}
          data-patrol={agent.state === "look_around" ? "true" : undefined}
        >
          <div className="relative size-12 shrink-0">
            <AgentAvatarPortrait
              animate={shouldAnimateAvatar}
              avatarKey={avatarKey}
              cheer={agent.state === "done" && !reducedMotion ? 1 : 0}
            />

            {/* Idle static zZ glyph */}
            {agent.state === "idle" ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -top-1.5 -right-1.5 rounded-full border border-border bg-app-surface px-1 text-2xs font-medium text-app-muted"
                data-testid="idle-zz-badge"
              >
                zZ
              </span>
            ) : null}

            {/* Single non-looping "!" visual pop on entering working */}
            {agent.state === "working" ? (
              <span
                aria-hidden="true"
                className="live-studio-working-cue pointer-events-none absolute -top-2 -right-1.5 inline-flex size-4 items-center justify-center rounded-full bg-app-info text-2xs font-bold text-primary-foreground"
                data-testid="working-cue-pop"
                key={`${agent.actor_id}-${agent.updated_at ?? "working"}`}
              >
                !
              </span>
            ) : null}

            {/* Look Around detective magnifying glass badge */}
            {agent.state === "look_around" ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -right-1.5 -bottom-1.5 inline-flex size-5 items-center justify-center rounded-full border border-border bg-app-surface text-app-info shadow-sm"
                data-testid="look-around-badge"
              >
                <Icon icon={Search01Icon} size={11} />
              </span>
            ) : null}

            {/* Restrained 1.4s done confetti burst */}
            {showConfetti ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-1/2 top-0"
                data-testid="done-confetti"
              >
                {CONFETTI_DOT_IDS.map((dotId) => (
                  <span className="live-studio-confetti-dot" key={dotId} />
                ))}
              </span>
            ) : null}
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-app-ink">
                {agent.display_name}
              </span>
            </div>
            {agent.role ? (
              <p className="truncate text-xs text-app-muted">{agent.role}</p>
            ) : null}
          </div>
        </div>

        {/* Right status badge / sign / monitor smoke */}
        <div className="flex shrink-0 flex-col items-end gap-1">
          {agent.state === "needs_you" ? (
            <span
              className="live-studio-sign-badge inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-semibold shadow-sm"
              data-testid="needs-you-sign"
            >
              <Icon icon={Alert02Icon} size={12} />
              <span>{t(m.needsYouSignLabel)}</span>
            </span>
          ) : (
            <StatusPill tone={statePillTone(agent.state)}>
              <span className="inline-flex items-center gap-1">
                {agent.state === "done" ? (
                  <Icon icon={CheckmarkCircle02Icon} size={11} />
                ) : null}
                {agent.state === "waiting_quota" ? (
                  <Icon icon={Moon02Icon} size={11} />
                ) : null}
                <span>{label}</span>
              </span>
            </StatusPill>
          )}

          {agent.state === "error" && agent.error_streak > 0 ? (
            <span className="text-2xs font-medium text-(--app-status-danger-text) tabular-nums">
              {t(m.errorStreakBadge, { count: agent.error_streak })}
            </span>
          ) : null}
        </div>
      </div>

      {/* State-specific workstation strip */}
      {agent.state === "working" ? (
        <div className="space-y-1.5">
          {agent.activity_label ? (
            <p className="truncate text-xs text-app-body">
              {agent.activity_label}
            </p>
          ) : null}
          <div className="live-studio-working-bar" aria-hidden="true">
            <div className="live-studio-working-bar-fill" />
          </div>
        </div>
      ) : null}

      {agent.state === "look_around" ? (
        <p className="truncate text-xs text-app-muted">
          {agent.activity_label || t(m.lookAroundPatrolLabel)}
        </p>
      ) : null}

      {agent.state === "needs_you" ? (
        agent.activity_label ? (
          <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
            <span className="min-w-0 flex-1 truncate text-app-body">
              {agent.activity_label}
            </span>
            <span className="shrink-0 font-medium text-app-warning">
              {t(m.needsYouClickHint)}
            </span>
          </div>
        ) : (
          <p className="truncate text-xs font-medium text-app-warning">
            {t(m.needsYouClickHint)}
          </p>
        )
      ) : null}

      {agent.state === "waiting_quota" ? (
        <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-app-muted tabular-nums">
          <span className="min-w-0 flex-1 truncate">
            {agent.activity_label || t(m.lightingNightQuotaLabel)}
          </span>
          <QuotaDeskCountdownLabel
            resetAt={agent.quota_reset_at}
            visible={visible}
          />
        </div>
      ) : null}

      {agent.state === "error" ? (
        <div className="flex items-center justify-between gap-2">
          <p className="min-w-0 flex-1 truncate text-xs text-(--app-status-danger-text)">
            {agent.activity_label || t(m.stateError)}
          </p>
          {showMonitorSmoke && !reducedMotion ? (
            <svg
              aria-label={t(m.errorSmokeAria)}
              className="h-7 w-9 shrink-0 overflow-visible"
              data-testid="monitor-smoke"
              role="img"
              viewBox="0 0 36 28"
            >
              <circle
                className="live-studio-smoke-puff"
                cx="14"
                cy="11"
                r="3"
              />
              <circle
                className="live-studio-smoke-puff"
                cx="20"
                cy="9"
                r="3.5"
              />
              <circle
                className="live-studio-smoke-puff"
                cx="17"
                cy="12"
                r="2.5"
              />
              <rect
                className="fill-app-surface-soft stroke-app-danger"
                height="10"
                rx="2"
                strokeWidth="1.2"
                width="16"
                x="10"
                y="15"
              />
              <line
                className="stroke-app-muted"
                strokeWidth="1.2"
                x1="14"
                x2="22"
                y1="27"
                y2="27"
              />
            </svg>
          ) : showMonitorSmoke && reducedMotion ? (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-1.5 py-0.5 text-2xs font-medium text-(--app-status-danger-text)"
              data-testid="monitor-smoke-static-warning"
            >
              <Icon icon={Alert02Icon} size={11} />
              <span>
                {t(m.errorStreakBadge, { count: agent.error_streak })}
              </span>
            </span>
          ) : null}
        </div>
      ) : null}

      {agent.state === "done" ? (
        <p className="truncate text-xs text-app-success">
          {agent.activity_label || t(m.doneCalmLabel)}
        </p>
      ) : null}

      {agent.state === "idle" ? (
        <p className="truncate text-xs text-app-muted">
          {agent.activity_label || t(m.deskIdleNoRole)}
        </p>
      ) : null}

      {/* Context compaction robot vacuum easter egg */}
      {agent.compacting ? (
        reducedMotion ? (
          <div
            className="inline-flex items-center gap-1.5 self-start rounded-full border border-border bg-app-surface-soft px-2.5 py-0.5 text-2xs font-medium text-app-muted"
            data-testid="compacting-static-pill"
          >
            <span>{t(m.compactingBadge)}</span>
          </div>
        ) : (
          <div
            aria-label={t(m.robotVacuumAria)}
            className="live-studio-vacuum-track flex items-center justify-between px-2.5"
            data-testid="robot-vacuum"
            role="img"
          >
            <svg
              aria-hidden="true"
              className="live-studio-vacuum-bot h-4 w-5 text-app-ink"
              viewBox="0 0 24 18"
            >
              <ellipse cx="12" cy="11" fill="currentColor" rx="9" ry="5" />
              <circle className="fill-app-info" cx="12" cy="9" r="2" />
            </svg>
            <span className="ml-auto text-2xs font-medium text-app-muted">
              {t(m.compactingBadge)}
            </span>
          </div>
        )
      ) : null}
    </button>
  );
}
