import { isRunWorking } from "@/features/teamhub/run-status";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

import {
  selectOpenKitchenSession,
  useOpenKitchenSnapshot,
} from "./open-kitchen-store";
import { OpenKitchenInlineViewport } from "./open-kitchen-viewport";

export interface RoomOpenKitchenDockEntry {
  readonly agent: { readonly id: string };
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
  const { cancelRoomRun, entries, roomId, standalone } = dock;
  const { snapshot } = useOpenKitchenSnapshot();
  const activeRun = entries.find(isLiveEntry);
  const session = selectOpenKitchenSession(snapshot, {
    agentId: activeRun?.agent.id,
    roomId,
    runRef: activeRun?.runId,
  });

  if (!session) return null;

  const handleEmergencyStop =
    activeRun?.runId && cancelRoomRun
      ? async () => {
          await cancelRoomRun(
            activeRun.runId!,
            `open-kitchen-stop-${Date.now()}`,
          );
        }
      : undefined;

  return (
    <div
      className="@container relative room-readable pb-1"
      data-testid={standalone ? "agent-streaming-status-dock" : undefined}
    >
      <OpenKitchenInlineViewport
        agentId={activeRun?.agent.id}
        onEmergencyStop={handleEmergencyStop}
        roomId={roomId}
        runRef={activeRun?.runId}
        variant="dock"
      />
    </div>
  );
}
