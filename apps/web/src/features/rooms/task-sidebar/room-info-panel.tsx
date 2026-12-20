import {
  File01Icon,
  PencilEdit01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import {
  ContextRingGauge,
  contextOccupancyTone,
  hasValidExactContextOccupancy,
} from "@/components/ui/telemetry-viz";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import type {
  TeamHubActorRef,
  TeamHubDocument,
} from "@/features/teamhub/teamhub-types";

import { ActorAvatar } from "../members/actor-avatar";
import { RoomAvatar } from "../members/room-avatar";
import { roomContextTelemetryQueryOptions } from "../room-queries";
import { cn } from "@/lib/cn";

import { roomSettingsMessages } from "../room-settings.messages";
import { sidePanelMessages as m } from "./side-panel.messages";

type InfoView = "members" | "files";

const INFO_TABS: ReadonlyArray<{ id: InfoView; label: Message<string> }> = [
  { id: "members", label: roomSettingsMessages.members },
  { id: "files", label: m.filesTab },
];

const kindLabels = { agent: m.kindAgent, human: m.kindHuman };

export function RoomInfoPanel({
  documents,
  hidden = false,
  members,
  onOpenDocument,
  onOpenRoomSettings,
  roomId,
  roomName,
  tenantId,
}: {
  documents: TeamHubDocument[];
  hidden?: boolean;
  members: TeamHubActorRef[];
  onOpenDocument?: (document: TeamHubDocument) => void;
  onOpenRoomSettings?: () => void;
  roomId?: string;
  roomName: string;
  tenantId?: string;
}) {
  const t = useT();
  const [view, setView] = useState<InfoView>("members");
  const tabIdPrefix = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hasAgents = members.some((member) => member.kind === "agent");

  return (
    <div
      className={
        hidden
          ? "hidden"
          : "@container/sidebar workspace-scrollbar h-full overflow-y-auto bg-card"
      }
      data-testid="panel-room-info"
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <div className="mx-auto w-full max-w-[760px] px-3 pb-8 @min-[380px]/sidebar:px-4">
        <header className="flex min-h-[218px] flex-col items-center justify-center pb-3 text-center @min-[500px]/sidebar:min-h-[238px]">
          <RoomAvatar members={members} size="lg" />
          <div className="mt-4 flex max-w-full items-center gap-1.5">
            <h2 className="truncate text-xl text-foreground">{roomName}</h2>
            {onOpenRoomSettings ? (
              <button
                aria-label={t(m.editRoom)}
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={onOpenRoomSettings}
                title={t(m.editRoom)}
                type="button"
              >
                <Icon icon={PencilEdit01Icon} size={14} />
              </button>
            ) : null}
          </div>
          <div
            aria-label={t(m.memberCount, { count: members.length })}
            className="mt-5 flex h-7 items-center justify-center rounded-full bg-muted px-2.5"
          >
            <div className="flex items-center pl-1">
              {members.slice(0, 7).map((member, index) => (
                <span
                  className={cn(
                    "overflow-hidden rounded-[20%] bg-card ring-1 ring-card",
                    index ? "-ml-1" : false,
                  )}
                  key={member.id}
                >
                  <ActorAvatar
                    actorId={member.id}
                    kind={member.kind}
                    name={member.display_name}
                    size="micro"
                  />
                </span>
              ))}
            </div>
            <span className="ml-1.5 text-2xs tabular-nums text-muted-foreground">
              {members.length}
            </span>
          </div>
        </header>

        <div
          aria-label={t(m.roomInfoSections)}
          className="mt-6 flex items-center gap-1 border-b border-app-border/70 pb-3"
          role="tablist"
        >
          {INFO_TABS.map((item, index) => {
            const selected = item.id === view;
            return (
              <button
                aria-controls={`${tabIdPrefix}-panel-${item.id}`}
                aria-selected={selected}
                className={cn(
                  "h-8 shrink-0 whitespace-nowrap rounded-full px-3 text-sm font-medium transition-colors duration-150",
                  selected
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
                id={`${tabIdPrefix}-tab-${item.id}`}
                key={item.id}
                onClick={() => setView(item.id)}
                onKeyDown={(event) => {
                  const nextIndex =
                    event.key === "ArrowRight"
                      ? (index + 1) % INFO_TABS.length
                      : event.key === "ArrowLeft"
                        ? (index - 1 + INFO_TABS.length) % INFO_TABS.length
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? INFO_TABS.length - 1
                            : null;
                  if (nextIndex === null) return;
                  const nextTab = INFO_TABS[nextIndex];
                  if (!nextTab) return;
                  event.preventDefault();
                  tabRefs.current[nextIndex]?.focus();
                  setView(nextTab.id);
                }}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                role="tab"
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                {t(item.label)}
              </button>
            );
          })}
        </div>

        <div
          aria-labelledby={`${tabIdPrefix}-tab-${view}`}
          className="pt-4"
          id={`${tabIdPrefix}-panel-${view}`}
          role="tabpanel"
        >
          {view === "members" ? (
            <div className="space-y-4">
              {!hidden && roomId && tenantId && hasAgents ? (
                <RoomContextSummarySection
                  members={members}
                  roomId={roomId}
                  tenantId={tenantId}
                />
              ) : null}
              {members.length ? (
                <div className="space-y-1">
                  {members.map((member) => (
                    <div
                      className="flex items-center gap-3 rounded-lg px-2 py-2"
                      key={member.id}
                    >
                      <ActorAvatar
                        actorId={member.id}
                        kind={member.kind}
                        name={member.display_name}
                        size="sm"
                      />
                      <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                        {actorDisplayName(member, t)}
                      </span>
                      <span className="text-xs capitalize text-muted-foreground">
                        {t(kindLabels[member.kind])}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <EmptyInfo icon={UserGroupIcon} label={t(m.noMembers)} />
              )}
            </div>
          ) : documents.length ? (
            <div className="space-y-1">
              {documents.map((document) => (
                <button
                  className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors duration-300 hover:bg-muted/70"
                  key={document.id}
                  onClick={() => onOpenDocument?.(document)}
                  type="button"
                >
                  <Icon
                    className="text-muted-foreground"
                    icon={File01Icon}
                    size={14}
                  />
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                    {document.title}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <EmptyInfo icon={File01Icon} label={t(m.noRoomFiles)} />
          )}
        </div>
      </div>
    </div>
  );
}

function RoomContextSummarySection({
  members,
  roomId,
  tenantId,
}: {
  readonly members: readonly TeamHubActorRef[];
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const query = useQuery({
    ...roomContextTelemetryQueryOptions(client, tenantId, roomId),
    enabled: typeof client.api?.GET === "function",
  });
  const items = query.data?.items ?? [];
  if (items.length === 0) return null;

  const memberById = new Map(members.map((member) => [member.id, member]));

  return (
    <section
      aria-label={t(m.roomContextSummaryAria)}
      className="rounded-xl border border-border bg-app-surface-soft/50 p-3"
      data-testid="room-context-summary"
    >
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">
        {t(m.roomContextSummaryTitle)}
      </h3>
      <ul className="space-y-2">
        {items.map((item) => {
          const member = memberById.get(item.agent_actor_id);
          const displayName = member
            ? actorDisplayName(member, t)
            : (item.agent_display_name ?? item.agent_actor_id);
          const hasExactContext = hasValidExactContextOccupancy(item);
          const effectiveAvailability =
            item.availability === "exact" && !hasExactContext
              ? "unavailable"
              : item.availability;
          const occupancyPct = hasExactContext
            ? (item.last_usage?.occupancy_pct ?? null)
            : null;
          const thresholdPct =
            item.compaction_threshold_tokens &&
            item.context_window &&
            item.compaction_threshold_tokens < item.context_window
              ? (item.compaction_threshold_tokens / item.context_window) * 100
              : null;
          const tone =
            occupancyPct != null
              ? contextOccupancyTone(occupancyPct, thresholdPct)
              : "normal";

          return (
            <li
              className="flex items-center gap-2.5 text-xs tabular-nums"
              data-testid={`room-context-agent-${item.agent_actor_id}`}
              key={item.agent_actor_id}
            >
              <ActorAvatar
                actorId={item.agent_actor_id}
                kind="agent"
                name={displayName}
                size="micro"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-foreground">
                  {displayName}
                </div>
                {item.model ? (
                  <div className="mt-0.5 truncate">
                    <span className="inline-block max-w-full truncate rounded-[4px] bg-muted px-1.5 py-0.5 font-mono text-[10px] text-secondary-foreground">
                      {item.model}
                    </span>
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <ContextRingGauge
                  percent={occupancyPct}
                  size={16}
                  state={effectiveAvailability}
                  strokeWidth={2}
                  thresholdPct={thresholdPct}
                />
                <span
                  className={cn(
                    "min-w-[34px] text-right font-mono text-[11px]",
                    tone === "bad"
                      ? "text-[var(--telemetry-bad)]"
                      : tone === "warn"
                        ? "text-[var(--telemetry-warn)]"
                        : "text-muted-foreground",
                  )}
                >
                  {occupancyPct != null
                    ? `${Math.round(occupancyPct)}%`
                    : item.availability === "stale_post_compaction"
                      ? t(m.roomContextCompacted)
                      : t(m.roomContextUsagePending)}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function EmptyInfo({ icon, label }: { icon: IconSvgElement; label: string }) {
  return (
    <div className="flex min-h-28 items-center justify-center rounded-xl border border-dashed border-border px-3 text-center text-sm text-muted-foreground">
      <Icon className="mr-2" icon={icon} size={14} />
      {label}
    </div>
  );
}
