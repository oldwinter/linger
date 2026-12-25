import { lazy, Suspense } from "react";

import { shouldShowHumanTakeoverBannerForRoom } from "@/features/rooms/chat/cua-takeover-lingerx/cua-human-takeover-model";
import { roomMessageSender } from "@/features/rooms/chat/room-message-sender";
import { isRunWorking } from "@/features/teamhub/run-status";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

import {
  isBorrowedCrossRoomSession,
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
  const runtime = useOptionalTeamHubRuntime();
  const { snapshot } = useOpenKitchenSnapshot();
  const activeRun = entries.find(isLiveEntry);
  const session = selectOpenKitchenSession(snapshot, {
    agentId: activeRun?.agent.id,
    roomId,
    runRef: activeRun?.runId,
  });
  const borrowedCrossRoom = isBorrowedCrossRoomSession(session, roomId);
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

  const ownerRoomId = session?.roomId;
  const ownerRunRef = session?.runRef;

  const runMatchesCurrentRoom = Boolean(
    !borrowedCrossRoom &&
    activeRun?.runId &&
    (!ownerRunRef || ownerRunRef === activeRun.runId),
  );

  const handleEmergencyStop = borrowedCrossRoom
    ? runtime && ownerRoomId && ownerRunRef
      ? async () => {
          await teamHubData(
            runtime.client.api.POST("/v0/rooms/{roomId}/runs/{runId}/cancel", {
              body: { request_id: `open-kitchen-stop-${Date.now()}` },
              params: { path: { roomId: ownerRoomId, runId: ownerRunRef } },
            }),
          );
        }
      : undefined
    : runMatchesCurrentRoom && cancelRoomRun
      ? async () => {
          await cancelRoomRun(
            activeRun!.runId!,
            `open-kitchen-stop-${Date.now()}`,
          );
        }
      : undefined;

  const targetAgentEntry = borrowedCrossRoom
    ? undefined
    : ((session?.agentId
        ? entries.find((entry) => entry.agent.id === session.agentId)
        : undefined) ?? activeRun);
  const targetAgent =
    targetAgentEntry?.agent.display_name !== undefined
      ? {
          display_name: targetAgentEntry.agent.display_name,
          id: targetAgentEntry.agent.id,
        }
      : undefined;
  const handleSendHandoffNote = borrowedCrossRoom
    ? runtime && ownerRoomId
      ? async (note: string) => {
          const trimmed = note.trim();
          if (!trimmed) return;
          await roomMessageSender(runtime.client).createMessage({
            attachments: [],
            body: trimmed,
            deliveryMode: "steer",
            idempotencyKey: createTeamHubIdempotencyKey(),
            mentions: [],
            roomId: ownerRoomId,
          });
        }
      : undefined
    : onSendHandoffNote
      ? (note: string) => onSendHandoffNote(note, targetAgent)
      : undefined;

  return (
    <div
      className="@container relative room-readable pb-1"
      data-testid={standalone ? "agent-streaming-status-dock" : undefined}
    >
      {showHumanTakeoverBanner ? (
        <Suspense fallback={null}>
          <LazyCuaHumanTakeoverBanner roomId={roomId} />
        </Suspense>
      ) : null}
      {session ? (
        <OpenKitchenInlineViewport
          agentId={borrowedCrossRoom ? session.agentId : activeRun?.agent.id}
          onEmergencyStop={handleEmergencyStop}
          onSendHandoffNote={handleSendHandoffNote}
          roomId={borrowedCrossRoom ? ownerRoomId : roomId}
          runRef={borrowedCrossRoom ? ownerRunRef : activeRun?.runId}
          variant="dock"
        />
      ) : null}
    </div>
  );
}
