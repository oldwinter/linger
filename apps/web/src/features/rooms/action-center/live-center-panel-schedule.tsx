import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useMemo } from "react";

import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import { actionCenterMessages as m } from "./action-center.messages";
import {
  type AggregatedRoutineEntry,
  LiveCenterAutomationsSection,
  selectLiveCenterAutomations,
} from "./live-center-automations";
import { LiveCenterEmptyState } from "./live-center-controls";
import {
  type LiveCenterUpNextAgentOption,
  LiveCenterUpNextSection,
  useLiveCenterUpNextData,
} from "./live-center-up-next";
import type { PopoverSuggestionTarget } from "./popover-lingerx/activity-popover-types";

export interface LiveCenterScheduleViewProps {
  agentActorId: string | null;
  agentOptions: readonly LiveCenterUpNextAgentOption[];
  hasDraft?: (key: string) => boolean;
  nowMs: number;
  onClearFilter: () => void;
  onJumpToRoom: (roomId: string) => void;
  onPromoted: (workItemId: string) => void;
  onSelectRoutine?: (entry: AggregatedRoutineEntry) => void;
  onSelectSuggestion?: (suggestion: PopoverSuggestionTarget) => void;
  query: string;
  rooms: readonly TeamHubRoomListItem[];
  routines: readonly TeamHubRoutine[] | undefined;
  routinesLoading: boolean;
  selectedTargetKey?: string | null;
  tenantId: string;
}

export function LiveCenterScheduleView(props: LiveCenterScheduleViewProps) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const canFetchUpNext = Boolean(
    runtime &&
    queryClient &&
    typeof runtime.client.api?.GET === "function" &&
    props.tenantId,
  );
  if (canFetchUpNext) {
    return <LiveCenterScheduleViewConnected {...props} />;
  }
  return (
    <LiveCenterScheduleViewContent
      {...props}
      upNextCount={0}
      upNextLoading={false}
      upNextLooking={false}
    />
  );
}

function LiveCenterScheduleViewConnected(props: LiveCenterScheduleViewProps) {
  const upNext = useLiveCenterUpNextData({
    agentActorId: props.agentActorId,
    agentOptions: props.agentOptions,
    query: props.query,
    tenantId: props.tenantId,
  });
  return (
    <LiveCenterScheduleViewContent
      {...props}
      upNextCount={upNext.suggestions.length}
      upNextLoading={upNext.isLoading}
      upNextLooking={upNext.anyLooking}
    />
  );
}

function LiveCenterScheduleViewContent({
  agentActorId,
  agentOptions,
  hasDraft,
  nowMs,
  onClearFilter,
  onJumpToRoom,
  onPromoted,
  onSelectRoutine,
  onSelectSuggestion,
  query,
  rooms,
  routines,
  routinesLoading,
  selectedTargetKey,
  tenantId,
  upNextCount,
  upNextLoading,
  upNextLooking,
}: LiveCenterScheduleViewProps & {
  upNextCount: number;
  upNextLoading: boolean;
  upNextLooking: boolean;
}) {
  const { t } = useTranslation();
  const scheduleFilterActive = Boolean(agentActorId || query.trim());

  const filteredAutomationsCount = useMemo(
    () =>
      selectLiveCenterAutomations({
        agentActorId,
        nowMs,
        query,
        rooms,
        routines,
      }).length,
    [agentActorId, nowMs, query, rooms, routines],
  );

  const showFilteredEmptyState =
    scheduleFilterActive &&
    !routinesLoading &&
    !upNextLoading &&
    !upNextLooking &&
    filteredAutomationsCount === 0 &&
    upNextCount === 0;

  return (
    <div className="flex flex-col gap-4">
      <LiveCenterAutomationsSection
        agentActorId={agentActorId}
        hasDraft={hasDraft}
        hideWhenEmpty={scheduleFilterActive}
        nowMs={nowMs}
        onJumpToRoom={onJumpToRoom}
        onSelectRoutine={onSelectRoutine}
        query={query}
        rooms={rooms}
        selectedTargetKey={selectedTargetKey}
        tenantId={tenantId}
      />
      <LiveCenterUpNextSection
        agentActorId={agentActorId}
        agentOptions={agentOptions}
        hasDraft={hasDraft}
        hideWhenEmpty={scheduleFilterActive}
        onPromoted={onPromoted}
        onSelectSuggestion={onSelectSuggestion}
        query={query}
        selectedTargetKey={selectedTargetKey}
        tenantId={tenantId}
      />
      {showFilteredEmptyState ? (
        <LiveCenterEmptyState
          description={t(m.emptyFilteredDescription)}
          onClearFilter={onClearFilter}
          title={t(m.emptyFilteredTitle)}
        />
      ) : null}
    </div>
  );
}
