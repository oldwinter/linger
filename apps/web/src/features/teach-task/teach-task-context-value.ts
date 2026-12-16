import { createContext, useCallback, useContext } from "react";

import type { TeachTaskOpenRequest } from "./types";

export interface TeachTaskContextValue {
  readonly isOpen: boolean;
  readonly openStudio: (request: TeachTaskOpenRequest) => void;
  readonly closeStudio: () => void;
}

export const TeachTaskContext = createContext<TeachTaskContextValue | null>(
  null,
);

export function useOptionalTeachTask(): TeachTaskContextValue | null {
  return useContext(TeachTaskContext);
}

// Both room entry points must capture the target at activation time. The
// studio can remain mounted while the underlying room changes.
export function useRoomTeachTask(roomId?: string, directAgentActorId?: string) {
  const openStudio = useOptionalTeachTask()?.openStudio;
  const open = useCallback(
    (entry: "composer_menu" | "composer_slash") => {
      if (!roomId) return;
      openStudio?.({
        entry,
        roomId,
        ...(directAgentActorId
          ? { targetAgentActorId: directAgentActorId }
          : {}),
      });
    },
    [directAgentActorId, openStudio, roomId],
  );
  return openStudio && roomId ? open : undefined;
}
