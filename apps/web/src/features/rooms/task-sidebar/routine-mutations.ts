import { teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubScheduledRoutine } from "@/features/teamhub/teamhub-types";

import { removeRoutineProvisioningNoticeForRoutine } from "./routine-provisioning-store";

/** Deletes a scheduled Automation at its current revision. */
export async function deleteRoomRoutine(
  client: TeamHubClient,
  routine: Pick<TeamHubScheduledRoutine, "id" | "revision">,
) {
  await teamHubDone(
    client.api.DELETE("/v0/routines/{routineId}", {
      params: {
        path: { routineId: routine.id },
        query: { expected_revision: routine.revision },
      },
    }),
  );
  removeRoutineProvisioningNoticeForRoutine(routine.id);
}
