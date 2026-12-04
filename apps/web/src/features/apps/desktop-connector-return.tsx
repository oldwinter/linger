import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { desktopConnectorOAuth } from "@/lib/desktop-connector-oauth";

export function DesktopConnectorReturn() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  useEffect(
    () =>
      desktopConnectorOAuth()?.onReturn((connectedAccountId) => {
        void client
          .completeExternalConnectionAuthorization(connectedAccountId)
          .catch(() => undefined)
          .then(async () => {
            const { isExternalSourceAccountQuery } =
              await import("./connected-apps-queries");
            await queryClient.invalidateQueries({
              predicate: ({ queryKey }) =>
                isExternalSourceAccountQuery(queryKey),
            });
          });
      }),
    [client, queryClient],
  );
  return null;
}
