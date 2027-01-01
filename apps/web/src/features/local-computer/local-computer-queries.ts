import { type QueryClient, queryOptions } from "@tanstack/react-query";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubPluginConfigureView } from "@/features/teamhub/teamhub-types";

import { normalizeLocalPlugins } from "./local-plugin";

export function localComputersQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-computers"] as const;
}

export function invalidateLocalComputersQuery(
  queryClient: QueryClient,
  tenantId: string,
) {
  return queryClient.invalidateQueries({
    queryKey: localComputersQueryKey(tenantId),
  });
}

export function localComputersQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) => {
      const page = await client.listTenantLocalComputers(tenantId, { signal });
      if (!page || typeof page !== "object") {
        return { items: [] };
      }
      const rawItems = Array.isArray(page.items) ? page.items : [];
      const items = rawItems
        .filter(
          (computer): computer is (typeof rawItems)[number] =>
            Boolean(computer) && typeof computer === "object",
        )
        .map((computer) =>
          computer.local_plugins !== undefined
            ? {
                ...computer,
                local_plugins: normalizeLocalPlugins(computer.local_plugins),
              }
            : computer,
        );
      return { ...page, items };
    },
    queryKey: localComputersQueryKey(tenantId),
    refetchInterval: (query) => {
      const items = query.state.data?.items;
      if (!Array.isArray(items)) return false;
      return items.some(
        (computer) =>
          Boolean(computer) &&
          typeof computer === "object" &&
          computer.status === "online" &&
          Array.isArray(computer.local_plugins) &&
          computer.local_plugins.some(
            (plugin) =>
              Boolean(plugin) &&
              typeof plugin === "object" &&
              (plugin.sign_in === "pending" ||
                plugin.install?.state === "installing" ||
                (Boolean(plugin.enabled) &&
                  Array.isArray(plugin.connectors) &&
                  plugin.connectors.some(
                    (connector) =>
                      Boolean(connector) &&
                      typeof connector === "object" &&
                      connector.authorization_attempt === "pending",
                  ))),
          ),
      )
        ? 2500
        : false;
    },
    retry: false,
    staleTime: 2_000,
  });
}

// The Computer answers before its inventory event. An immediate GET can undo
// the confirmed change until the event arrives.
export async function applyPluginConfigureView(
  queryClient: QueryClient,
  client: TeamHubClient,
  tenantId: string,
  { computer_id, allow_unverified, plugin }: TeamHubPluginConfigureView,
) {
  const { queryKey } = localComputersQueryOptions(client, tenantId);
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData(queryKey, (page) =>
    page
      ? {
          ...page,
          items: page.items.map((computer) =>
            computer.computer_id === computer_id
              ? {
                  ...computer,
                  ...(allow_unverified === undefined
                    ? {}
                    : { allow_unverified_plugins: allow_unverified }),
                  local_plugins: computer.local_plugins?.map((item) =>
                    item.id === plugin.id &&
                    item.fingerprint === plugin.fingerprint
                      ? plugin
                      : item,
                  ),
                }
              : computer,
          ),
        }
      : page,
  );
  await queryClient.invalidateQueries({ queryKey, refetchType: "none" });
}
