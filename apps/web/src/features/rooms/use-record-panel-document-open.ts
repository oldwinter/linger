import { useMutation, useQueryClient } from "@tanstack/react-query";
import { libraryDocumentsQueryKey } from "@/features/library/library-queries";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

// Only explicit selections count. A panel can mount on delivery or be restored
// from storage, and selecting an already mounted file needs no new session.
export function useRecordPanelDocumentOpen(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { mutate } = useMutation({
    mutationFn: (documentId: string) =>
      teamHubDone(
        client.api.POST("/v0/documents/{documentId}/recent-open", {
          params: { path: { documentId } },
        }),
      ),
    // Both views read Recent. A first fetch started before the POST committed
    // would otherwise be reused by invalidateQueries, even after navigation.
    onSuccess: () =>
      Promise.all(
        ["recent", "week"].map(async (view) => {
          const queryKey = libraryDocumentsQueryKey(tenantId, view);
          await queryClient.cancelQueries({ queryKey });
          await queryClient.invalidateQueries({ queryKey });
        }),
      ),
  });
  return mutate;
}
