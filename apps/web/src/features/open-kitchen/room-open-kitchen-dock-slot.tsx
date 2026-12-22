import { lazy, Suspense } from "react";

import { shouldShowHumanTakeoverBannerForRoom } from "@/features/rooms/chat/cua-takeover-lingerx/cua-human-takeover-model";
import { isRunWorking } from "@/features/teamhub/run-status";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

import {
  selectOpenKitchenSession,
  useOpenKitchenSnapshot,
} from "./open-kitchen-store";
import { OpenKitchenInlineViewport } from "./open-kitchen-viewport";

const LazyCuaHumanTakeoverBanner = lazy(async () => ({
  default: (
    await import("@/features/rooms/chat/cua-takeover-lingerx/cua-human-takeover-banner")
  ).CuaHumanTakeoverBanner,
}));

export interface RoomOpenKitchenDockEntry {
  readonly agent: { readonly display_name?: string; readonly id: string };
  readonly runId?: string;
  readonly runtimeStatus?: {
    readonly runStatus: TeamHubRunStatus;
    readonly state: string;
  };
}

function isLiveEntry(entry: RoomOpenKitchenDockEntry): boolean {
  const status = entry.runtimeStatus;
  if (!status) return false;
  return (
    isRunWorking(status.runStatus) &&
    status.state !== "Canceled" &&
    status.state !== "Completed" &&
    status.state !== "Failed" &&
    status.state !== "Superseded"
  );
}

export interface RoomOpenKitchenDockContext {
  readonly cancelRoomRun?: (
    runId: string,
    idempotencyKey: string,
  ) => Promise<unknown>;
  readonly entries: readonly RoomOpenKitchenDockEntry[];
  readonly onSendHandoffNote?: (
    note: string,
    agent?: { readonly display_name: string; readonly id: string },
  ) => Promise<void> | void;
  readonly roomId?: string;
  readonly standalone: boolean;
}

/**
 * Renders the Open Kitchen live browser PiP card above the Room execution dock
 * (or standalone when an active browsing session exists without a foreground
 * card), keeping dock-level stop wiring decoupled from RoomExecutionDock.
 */
export function RoomOpenKitchenDockSlot({
  dock,
}: {
  readonly dock: RoomOpenKitchenDockContext;
}) {
  const { cancelRoomRun, entries, onSendHandoffNote, roomId, standalone } =
    dock;
  const { snapshot } = useOpenKitchenSnapshot();
  const activeRun = entries.find(isLiveEntry);
  const session = selectOpenKitchenSession(snapshot, {
    agentId: activeRun?.agent.id,
    roomId,
    runRef: activeRun?.runId,
  });
  // Never borrow an urgent session belonging to a different room as ownership
  // for this room's human-takeover banner.
  const hasStrictMatchedRoomSession = Boolean(
    session && (!roomId || session.roomId === roomId),
  );
  const showHumanTakeoverBanner = shouldShowHumanTakeoverBannerForRoom(
    snapshot,
    roomId,
    hasStrictMatchedRoomSession,
  );

  if (!session && !showHumanTakeoverBanner) return null;

  const handleEmergencyStop =
    activeRun?.runId && cancelRoomRun
      ? async () => {
          await cancelRoomRun(
            activeRun.runId!,
            `open-kitchen-stop-${Date.now()}`,
          );
        }
      : undefined;

  const targetAgentEntry =
    (session?.agentId
      ? entries.find((entry) => entry.agent.id === session.agentId)
      : undefined) ?? activeRun;
  const targetAgent =
    targetAgentEntry?.agent.display_name !== undefined
      ? {
          display_name: targetAgentEntry.agent.display_name,
          id: targetAgentEntry.agent.id,
        }
      : undefined;
  const handleSendHandoffNote = onSendHandoffNote
    ? (note: string) => onSendHandoffNote(note, targetAgent)
    : undefined;

  return (
    <div
      className="@container relative room-readable pb-1"
      data-testid={standalone ? "agent-streaming-status-dock" : undefined}
    >
      {showHumanTakeoverBanner ? (
        <Suspense fallback={null}>
          <LazyCuaHumanTakeoverBanner
            roomId={roomId}
            sessionId={
              hasStrictMatchedRoomSession ? session?.sessionId : undefined
            }
          />
        </Suspense>
      ) : null}
      {session ? (
        <OpenKitchenInlineViewport
          agentId={activeRun?.agent.id}
          onEmergencyStop={handleEmergencyStop}
          onSendHandoffNote={handleSendHandoffNote}
          roomId={roomId}
          runRef={activeRun?.runId}
          variant="dock"
        />
      ) : null}
    </div>
  );
}
