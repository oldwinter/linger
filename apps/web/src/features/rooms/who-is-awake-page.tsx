import {
  AiChipIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  LaptopIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { m as motionElem, useReducedMotion } from "motion/react";
import { useId, useMemo, useState } from "react";
import { Link, useParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { runtimeDiagnosticsLingerxMessages as rdm } from "@/features/local-computer/runtime-diagnostics-lingerx.messages";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { beginCatchUp } from "./catch-up";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import { ActorAvatar } from "./members/actor-avatar";
import {
  availabilityLabel,
  resolveAvailabilitySummary,
} from "./members/agent-availability-text";
import { roomActionsMessages as m } from "./room-actions.messages";
import { roomDeckMessages as dm } from "./room-deck/room-deck.messages";
import {
  RoomDeckEmptyCard,
  RoomDeckErrorBanner,
  RoomDeckFilterTab,
  RoomDeckLoadingCard,
  RoomDeckPageShell,
  RoomDeckToolbar,
} from "./room-deck/room-deck-chrome";
import { useRoomDeckPreferences } from "./room-deck/room-deck-preferences";
import {
  deterministicSwatchForSeed,
  isLocalRuntimeAgent,
} from "./room-deck/room-deck-reasons";
import {
  INDEX_DECK_SPRING,
  INSTANT_TRANSITION,
  prefersReducedMotion,
} from "./room-deck/room-deck-stage-motion";
import {
  AwakeConstellationDial,
  SplitFlapHeaderStrip,
  SplitFlapPerforations,
} from "./room-deck/room-deck-visuals";
import {
  teamHubIdentityQueryOptions,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "./room-queries";
import { roomChatPath } from "./room-routes";
import { shellExtrasMessages } from "./shell-extras.messages";
import { useRoomActivity } from "./use-room-activity";
import {
  arrangeAwakeAgents,
  awakeSummary,
  countAwakeFilters,
  filterAwakeAgents,
  type AwakeAgent,
  type AwakeAgentFilter,
} from "./who-is-awake";

/** Who can hear you right now, updated as agents come and go. */
export function WhoIsAwakePage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const interfaceMode = useInterfaceMode();
  const simpleMode = interfaceMode?.simple ?? false;
  const reducedMotionHook = useReducedMotion();
  const reducedMotion = Boolean(reducedMotionHook) || prefersReducedMotion();

  const canQuery = typeof client.api?.GET === "function";
  const identity = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: canQuery,
    retry: false,
  });
  const accountId = identity.data?.account?.id;
  const { preferences, updatePreferences } = useRoomDeckPreferences(accountId);

  const agents = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const availability = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    refetchInterval: 5_000,
  });
  const rooms = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const activity = useRoomActivity(tenantId, canQuery);

  const [filter, setFilter] = useState<AwakeAgentFilter>("all");
  const [cheerByActor, setCheerByActor] = useState<Record<string, number>>({});
  const [expandedDiagnosticByActor, setExpandedDiagnosticByActor] = useState<
    Record<string, string>
  >({});
  const detailIdPrefix = useId();

  const roomItems = useMemo(
    () => (Array.isArray(rooms.data?.items) ? rooms.data.items : []),
    [rooms.data?.items],
  );
  const agentItems = useMemo(
    () => (Array.isArray(agents.data?.items) ? agents.data.items : []),
    [agents.data?.items],
  );
  const availabilityItems = useMemo(
    () =>
      Array.isArray(availability.data?.items) ? availability.data.items : [],
    [availability.data?.items],
  );

  const runningRoomIdSet = useMemo(
    () => new Set(activity.runningRoomIds),
    [activity.runningRoomIds],
  );

  const roomByActor = useMemo(
    () =>
      new Map(
        roomItems.flatMap((room) =>
          room?.direct_peer?.id &&
          !room.archived_at &&
          room.participation !== "left"
            ? [[room.direct_peer.id, room.id] as const]
            : [],
        ),
      ),
    [roomItems],
  );

  const people = useMemo(
    () =>
      arrangeAwakeAgents(
        agentItems.flatMap((agent): AwakeAgent[] => {
          if (!agent?.actor?.id) return [];
          const snapshot = availabilityItems.find(
            (item) => item?.actor_id === agent.actor.id,
          );
          const roomId = roomByActor.get(agent.actor.id);
          const runningTasks = roomId
            ? (activity.runningTasksByRoom.get(roomId) ?? [])
            : [];
          const activeTaskCount =
            snapshot?.availability?.active_task_count ?? 0;
          const working =
            activeTaskCount > 0 ||
            Boolean(roomId && runningRoomIdSet.has(roomId)) ||
            runningTasks.length > 0;
          const runningTaskSummary = runningTasks.find(
            (task) => task.latest_summary,
          )?.latest_summary;
          const runtimeContext =
            snapshot?.local_runtime_status ??
            (agent.runtime?.placement?.runtime_type
              ? { runtime_type: agent.runtime.placement.runtime_type }
              : undefined);
          const resolvedSummary =
            !runningTaskSummary && snapshot?.availability
              ? resolveAvailabilitySummary(
                  snapshot.availability,
                  t,
                  runtimeContext,
                )
              : undefined;
          const taskSummary = runningTaskSummary ?? resolvedSummary?.text;
          const isEmptyCatalogDiagnostic =
            !runningTaskSummary &&
            resolvedSummary?.kind === "empty_model_catalog";
          const diagnosticDetail = isEmptyCatalogDiagnostic
            ? resolvedSummary.rawDiagnostic
            : undefined;
          const rawName = agent.actor.display_name;
          const displayName =
            typeof rawName === "string" && rawName.trim().length > 0
              ? rawName
              : t(shellExtrasMessages.unknownActor);
          return [
            {
              actorId: agent.actor.id,
              avatarKey:
                typeof agent.avatar_key === "string"
                  ? agent.avatar_key
                  : undefined,
              description:
                typeof agent.description === "string"
                  ? agent.description.trim() || undefined
                  : undefined,
              diagnosticDetail,
              diagnosticNotice: isEmptyCatalogDiagnostic,
              label: snapshot?.availability
                ? availabilityLabel(snapshot.availability, t)
                : t(m.whoIsAwakeStatusUnavailable),
              local: isLocalRuntimeAgent(agent, snapshot),
              model:
                typeof agent.runtime?.model === "string" && agent.runtime.model
                  ? agent.runtime.model
                  : undefined,
              name: displayName,
              online: snapshot?.availability?.status === "online",
              roomId,
              skillsCount: Array.isArray(agent.skill_bindings)
                ? agent.skill_bindings.length
                : 0,
              summary: taskSummary,
              working,
            },
          ];
        }),
      ),
    [
      activity.runningTasksByRoom,
      agentItems,
      availabilityItems,
      roomByActor,
      runningRoomIdSet,
      t,
    ],
  );

  const filterCounts = useMemo(() => countAwakeFilters(people), [people]);
  const visiblePeople = useMemo(
    () => filterAwakeAgents(people, filter),
    [filter, people],
  );
  const unreadTotal = useMemo(
    () => beginCatchUp(roomItems).rooms.length,
    [roomItems],
  );

  const loading = agents.isPending || availability.isPending || rooms.isPending;
  const failed = agents.isError || availability.isError || rooms.isError;
  const chatsPath = `/t/${encodeURIComponent(tenantId)}/rooms`;

  const filterItems: Array<{
    id: AwakeAgentFilter;
    label: string;
    count: number;
  }> = [
    { count: filterCounts.all, id: "all", label: t(dm.awakeFilterAll) },
    {
      count: filterCounts.online,
      id: "online",
      label: t(dm.awakeFilterOnline),
    },
    { count: filterCounts.local, id: "local", label: t(dm.awakeFilterLocal) },
    {
      count: filterCounts.working,
      id: "working",
      label: t(dm.awakeFilterWorking),
    },
  ];

  const triggerCheer = (actorId: string) => {
    setCheerByActor((current) => ({
      ...current,
      [actorId]: (current[actorId] ?? 0) + 1,
    }));
  };

  return (
    <RoomDeckPageShell style={preferences.style}>
      <SubpageHeader
        backLabel={t(m.backToChats)}
        backTo={chatsPath}
        description={t(m.whoIsAwakeDescription)}
        title={t(m.whoIsAwakeTitle)}
      />

      <RoomDeckToolbar
        active="awake"
        awakeCount={filterCounts.online}
        onChangeStyle={(nextStyle) => updatePreferences({ style: nextStyle })}
        showSound={false}
        soundEnabled={preferences.soundEnabled}
        style={preferences.style}
        tenantId={tenantId}
        unreadCount={unreadTotal}
      />

      {loading ? (
        <RoomDeckLoadingCard label={t(m.whoIsAwakeLoading)} />
      ) : failed ? (
        <RoomDeckErrorBanner
          message={t(m.whoIsAwakeLoadFailed)}
          onRetry={() => {
            if (agents.isError) void agents.refetch();
            if (availability.isError) void availability.refetch();
            if (rooms.isError) void rooms.refetch();
          }}
        />
      ) : (
        <>
          {/* Style-specific top visual instrument */}
          {preferences.style === "orbital-dial" && people.length > 0 ? (
            <AwakeConstellationDial
              agents={people.map((agent) => ({
                actorId: agent.actorId,
                name: agent.name,
                online: agent.online,
                working: Boolean(agent.working),
              }))}
              reducedMotion={reducedMotion}
            />
          ) : preferences.style === "split-flap" ? (
            <SplitFlapHeaderStrip
              code={`${String(filterCounts.online).padStart(2, "0")}/${String(people.length).padStart(2, "0")}`}
              reducedMotion={reducedMotion}
              tag={t(dm.flapAwakeTag)}
              title={awakeSummary(people, t)}
            />
          ) : null}

          {/* Filter chips + live awake summary */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div
              aria-label={t(dm.awakeFilterLabel)}
              className="flex flex-wrap items-center gap-1.5"
              role="tablist"
            >
              {filterItems.map((item) => (
                <RoomDeckFilterTab
                  count={item.count}
                  key={item.id}
                  label={item.label}
                  onClick={() => setFilter(item.id)}
                  selected={item.id === filter}
                />
              ))}
            </div>

            <p
              className="text-xs font-medium text-muted-foreground"
              role="status"
            >
              {awakeSummary(people, t)}
            </p>
          </div>

          {visiblePeople.length === 0 ? (
            <RoomDeckEmptyCard>
              <p className="text-sm font-medium text-foreground">
                {t(dm.awakeEmptyFilterTitle)}
              </p>
              {filter !== "all" ? (
                <Button
                  onClick={() => setFilter("all")}
                  size="compact"
                  tone="secondary"
                >
                  {t(dm.awakeEmptyFilterReset)}
                </Button>
              ) : null}
            </RoomDeckEmptyCard>
          ) : (
            <ul
              aria-label={t(m.whoIsAwakeAgentsList)}
              className={cn(
                "flex flex-col gap-2.5",
                preferences.style === "split-flap" && "gap-2",
              )}
            >
              {visiblePeople.map((agent, index) => {
                const talkLabel = t(m.whoIsAwakeTalkTo, {
                  name: agent.name,
                });
                const tint = deterministicSwatchForSeed(agent.actorId);
                const statusTone = agent.working
                  ? "warning"
                  : agent.online
                    ? "success"
                    : "neutral";
                const secondaryLine = agent.summary || agent.description;
                const diagnosticDetail = agent.diagnosticDetail;
                const detailsOpen = Boolean(
                  diagnosticDetail &&
                  expandedDiagnosticByActor[agent.actorId] === diagnosticDetail,
                );
                const detailPanelId = `${detailIdPrefix}-${agent.actorId}`;

                return (
                  <motionElem.li
                    animate={{ opacity: 1, y: 0 }}
                    className={cn(
                      "group relative flex flex-col items-start gap-3 border bg-card p-4 transition-colors duration-150 hover:border-border-hover sm:flex-row sm:items-center sm:justify-between sm:gap-4 motion-reduce:transition-none",
                      preferences.style === "split-flap"
                        ? "rounded-xl border-border-hover pl-6 shadow-sm"
                        : "rounded-2xl border-border shadow-sm",
                    )}
                    initial={reducedMotion ? false : { opacity: 0.92, y: 5 }}
                    key={agent.actorId}
                    onMouseEnter={() => triggerCheer(agent.actorId)}
                    style={{ overflow: "clip" }}
                    transition={
                      reducedMotion
                        ? INSTANT_TRANSITION
                        : {
                            ...INDEX_DECK_SPRING,
                            delay: Math.min(index * 0.025, 0.15),
                          }
                    }
                  >
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-0 top-0 h-px"
                      style={{
                        background:
                          "linear-gradient(90deg, transparent, currentColor, transparent)",
                        opacity: 0.12,
                      }}
                    />
                    {agent.online ? (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute rounded-full"
                        style={{
                          backgroundColor: tint,
                          filter: "blur(36px)",
                          height: 112,
                          left: -32,
                          opacity: 0.08,
                          top: -32,
                          width: 112,
                        }}
                      />
                    ) : null}

                    {preferences.style === "split-flap" ? (
                      <SplitFlapPerforations
                        count={3}
                        insetY={10}
                        sides="left"
                        slotHeight="h-1.5"
                      />
                    ) : null}

                    <div className="relative z-10 flex w-full min-w-0 items-start gap-3 sm:flex-1 sm:items-center">
                      <div className="relative shrink-0">
                        <ActorAvatar
                          actorId={agent.actorId}
                          animate={Boolean(agent.working)}
                          avatarKey={agent.avatarKey}
                          cheer={cheerByActor[agent.actorId] ?? 0}
                          kind="agent"
                          name={agent.name}
                          showTitle={false}
                          size="md"
                        />
                        <span
                          aria-hidden="true"
                          className={cn(
                            "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-card",
                            agent.working
                              ? "bg-app-warning"
                              : agent.online
                                ? "bg-app-success"
                                : "bg-muted-foreground/45",
                          )}
                        />
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          {preferences.style === "split-flap" ? (
                            <span className="font-mono text-2xs text-app-subtle tabular-nums">
                              #{String(index + 1).padStart(2, "0")}
                            </span>
                          ) : null}
                          <span
                            className="max-w-full truncate text-sm font-semibold tracking-tight text-foreground"
                            title={agent.name}
                          >
                            {agent.name}
                          </span>
                          <StatusPill tone={statusTone}>
                            {agent.label}
                          </StatusPill>
                          {agent.working ? (
                            <StatusPill tone="warning">
                              {t(dm.badgeWorking)}
                            </StatusPill>
                          ) : null}
                        </div>

                        {secondaryLine ? (
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                              <p
                                aria-label={
                                  agent.diagnosticNotice
                                    ? secondaryLine
                                    : undefined
                                }
                                className="line-clamp-2 break-words [overflow-wrap:anywhere] text-xs leading-5 text-muted-foreground"
                                role={
                                  agent.diagnosticNotice ? "note" : undefined
                                }
                                title={
                                  agent.diagnosticNotice
                                    ? secondaryLine
                                    : undefined
                                }
                              >
                                {secondaryLine}
                              </p>
                              {diagnosticDetail ? (
                                <button
                                  aria-controls={detailPanelId}
                                  aria-expanded={detailsOpen}
                                  aria-label={t(
                                    detailsOpen
                                      ? rdm.hideDiagnosticDetailsAria
                                      : rdm.showDiagnosticDetailsAria,
                                  )}
                                  className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px] font-medium text-app-subtle transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                                  data-testid="runtime-diagnostic-details-toggle"
                                  data-voice-close={detailsOpen || undefined}
                                  onClick={() =>
                                    setExpandedDiagnosticByActor((current) => {
                                      if (
                                        current[agent.actorId] ===
                                        diagnosticDetail
                                      ) {
                                        const next = { ...current };
                                        delete next[agent.actorId];
                                        return next;
                                      }
                                      return {
                                        ...current,
                                        [agent.actorId]: diagnosticDetail,
                                      };
                                    })
                                  }
                                  title={t(
                                    detailsOpen
                                      ? rdm.hideDiagnosticDetailsAria
                                      : rdm.showDiagnosticDetailsAria,
                                  )}
                                  type="button"
                                >
                                  <Icon
                                    icon={
                                      detailsOpen
                                        ? ArrowDown01Icon
                                        : ArrowRight01Icon
                                    }
                                    size={11}
                                  />
                                  <span>
                                    {t(
                                      detailsOpen
                                        ? rdm.hideDiagnosticDetails
                                        : rdm.showDiagnosticDetails,
                                    )}
                                  </span>
                                </button>
                              ) : null}
                            </div>
                            {detailsOpen && diagnosticDetail ? (
                              <div
                                className="rounded-md border border-border/75 bg-muted/45 px-2.5 py-1.5"
                                data-testid="runtime-diagnostic-details-panel"
                                id={detailPanelId}
                              >
                                <p className="text-[10px] font-medium text-muted-foreground">
                                  {t(rdm.diagnosticDetailsHeading)}
                                </p>
                                <p className="mt-0.5 font-mono text-[11px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                                  {diagnosticDetail}
                                </p>
                              </div>
                            ) : null}
                          </div>
                        ) : null}

                        {!simpleMode ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-2xs text-secondary-foreground">
                              <Icon
                                className="opacity-75"
                                icon={agent.local ? LaptopIcon : AiChipIcon}
                                size={11}
                              />
                              <span>
                                {agent.local
                                  ? t(dm.awakeLocalBadge)
                                  : t(dm.awakeCloudBadge)}
                              </span>
                            </span>
                            {agent.model ? (
                              <span className="max-w-48 truncate rounded-md bg-muted px-1.5 py-0.5 font-mono text-2xs text-secondary-foreground">
                                {agent.model}
                              </span>
                            ) : null}
                            {agent.skillsCount && agent.skillsCount > 0 ? (
                              <span className="rounded-md bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums">
                                {t(dm.awakeSkillsCount, {
                                  count: agent.skillsCount,
                                })}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </div>

                    <div className="relative z-10 w-full shrink-0 sm:w-auto">
                      {agent.roomId ? (
                        <Link
                          aria-label={talkLabel}
                          className={cn(
                            buttonClassName({
                              size: "compact",
                              tone: agent.online ? "primary" : "secondary",
                            }),
                            "min-h-11 max-w-full justify-center sm:min-h-8 sm:max-w-56",
                          )}
                          title={talkLabel}
                          to={roomChatPath(tenantId, agent.roomId)}
                        >
                          <span className="truncate">{talkLabel}</span>
                          <Icon
                            className="shrink-0"
                            icon={ArrowUpRight01Icon}
                            size={13}
                          />
                        </Link>
                      ) : (
                        <span className="inline-flex text-xs text-app-subtle">
                          {t(dm.awakeNoRoomYet)}
                        </span>
                      )}
                    </div>
                  </motionElem.li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </RoomDeckPageShell>
  );
}
