import { useIsMutating, useQuery } from "@tanstack/react-query";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRoomAgentContextTelemetry } from "@/features/teamhub/teamhub-types";

import { parseStrictContextCompactResult } from "./context-compact-guard";

export function compactionKeys(
  tenantId: string,
  room: string,
  entry?: TeamHubRoomAgentContextTelemetry,
) {
  const mutationKey = [
    "context-compaction",
    tenantId,
    room,
    entry?.agent_actor_id,
  ];
  return {
    mutationKey,
    inspectKey: [...mutationKey, "pi", entry?.model, entry?.context_window],
  };
}

// Keep the last managed profile receipt attached to the ring even when the
// popover is closed. A telemetry refresh only knows the default Pi formula.
export function usePiThreshold(
  client: TeamHubClient,
  tenantId: string,
  room: string,
  entry: TeamHubRoomAgentContextTelemetry | undefined,
  inspect: boolean,
) {
  const { mutationKey, inspectKey } = compactionKeys(tenantId, room, entry);
  const pending = useIsMutating({ mutationKey }) > 0;
  const eligible =
    entry?.runtime_type === "pi" &&
    entry.can_manage_compaction === true &&
    entry.pi_threshold_control === true &&
    Boolean(entry.model && entry.context_window);
  const { data, isFetching } = useQuery({
    queryKey: inspectKey,
    queryFn: async () => {
      if (!eligible || !entry.model) return null;
      const { data: rawData, response } = await client.api.POST(
        "/v0/rooms/{roomId}/context-compact",
        {
          params: { path: { roomId: room } },
          body: {
            action: "inspect",
            agent_actor_id: entry.agent_actor_id,
            model: entry.model,
          },
        },
      );
      const parsed = parseStrictContextCompactResult(rawData);
      if (!parsed) return null;
      const ms = Number(
        response.headers.get("X-Linger-Compaction-Cooldown-Ms"),
      );
      return {
        ...parsed,
        cooldownUntil:
          Number.isSafeInteger(ms) && ms > 0 && ms <= 300000
            ? Date.now() + ms
            : 0,
      };
    },
    enabled: eligible && inspect && !pending,
    retry: false,
    networkMode: "always",
    staleTime: 15000,
  });
  if (
    eligible &&
    typeof data?.compaction_threshold_tokens === "number" &&
    Number.isFinite(data.compaction_threshold_tokens) &&
    data.compaction_threshold_tokens > 0 &&
    typeof data.threshold_percent === "number" &&
    Number.isFinite(data.threshold_percent)
  ) {
    return {
      entry: {
        ...entry,
        threshold_percent: data.threshold_percent,
        cooldownUntil: data.cooldownUntil,
        compaction_threshold_tokens: data.compaction_threshold_tokens,
      },
      isFetching,
    };
  }
  return { entry, isFetching };
}
