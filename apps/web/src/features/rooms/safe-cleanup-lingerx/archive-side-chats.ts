import type { QueryClient } from "@tanstack/react-query";
import { showToast } from "@/components/ui/toast-store";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { translate } from "@/i18n/language";
import { roomQueryKey } from "../room-queries";
import { roomSurfaceMessages } from "../room-surface.messages";
import {
  invalidateRoomSideChats,
  updateRoomSideChat,
} from "../side-chat/side-chat-queries";
import { captureCleanupSession } from "./cleanup-session";
import { cleanupMessages as m } from "./safe-cleanup.messages";

export async function archiveSideChats(
  client: TeamHubClient,
  queryClient: QueryClient,
  tenantId: string,
  parentId: string,
  ids: readonly string[],
  mode: "manual" | "idle" = "manual",
) {
  const isCurrent = captureCleanupSession(queryClient, tenantId);
  async function update(targets: readonly string[], archived: boolean) {
    const results = await Promise.allSettled(
      targets.map((id) =>
        updateRoomSideChat(
          client,
          parentId,
          id,
          archived && mode === "idle"
            ? { archive_if_idle: true }
            : { archived },
        ),
      ),
    );
    const changed = targets.filter(
      (_, i) => results[i]?.status === "fulfilled",
    );
    if (!isCurrent()) return changed;
    invalidateRoomSideChats(queryClient, tenantId, parentId);
    for (const id of changed)
      void queryClient.invalidateQueries({
        queryKey: roomQueryKey(tenantId, id),
      });
    return changed;
  }
  const archivedIds = await update(ids, true);
  if (!isCurrent()) return archivedIds;
  const count = archivedIds.length;
  const failed = ids.length - count;
  let undone = false;
  showToast({
    message:
      count === 0
        ? translate(failed === 1 ? m.archiveFailedOne : m.archiveFailed, {
            count: failed,
          })
        : failed
          ? translate(m.partial, { count, failed })
          : translate(count === 1 ? m.archivedOne : m.archived, { count }),
    durationMs: 6000,
    tone: failed ? "danger" : "neutral",
    ...(count
      ? {
          action: {
            label: translate(roomSurfaceMessages.archiveRoomUndo),
            onClick: () => {
              if (undone || !isCurrent()) return;
              undone = true;
              void update(archivedIds, false).then((restored) => {
                if (!isCurrent()) return;
                const missing = count - restored.length;
                showToast({
                  message: missing
                    ? translate(
                        missing === 1 ? m.restoreFailedOne : m.restoreFailed,
                        { count: missing },
                      )
                    : translate(count === 1 ? m.restoredOne : m.restored, {
                        count,
                      }),
                  tone: missing ? "danger" : "neutral",
                });
              });
            },
          },
        }
      : {}),
  });
  return archivedIds;
}
