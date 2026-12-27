import { openPanelTab } from "../task-sidebar/panel-tab-store";
import type { TenantFailedRoomRun } from "../use-room-activity";

/**
 * Pre-opens the target Room's right-hand Activity tab directly on a failed
 * Run before navigating to that Room.
 */
export function openFailedRunActivityTab({
  accountId,
  failedRun,
  tenantId,
}: {
  accountId: string;
  failedRun: TenantFailedRoomRun;
  tenantId: string;
}) {
  openPanelTab(
    { accountId, roomId: failedRun.room_id, tenantId },
    {
      kind: "agentActivity",
      actorId: failedRun.agent_actor_id,
      activityRunId: failedRun.run_id,
      activityRoomId: failedRun.status_room_id ?? failedRun.room_id,
      title: failedRun.agent_display_name,
    },
  );
}
