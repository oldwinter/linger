import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import {
  putAgentSkillBinding,
  uploadAgentSkillPackage,
} from "../skills-queries";
import type { Target, Source, Example, Pair } from "./cases";
import { actions, redact } from "./cases";

const route =
  "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}/rehearsals";

function path({ binding }: Target) {
  return {
    tenantId: binding.tenant_id,
    agentId: binding.agent_actor_id,
    skillId: binding.skill.skill_id,
  };
}

// Force same-machine origin, even with a configured remote TeamHub base.
// A redirected POST must never forward a draft or example.
export function localOrigin() {
  const { protocol, hostname, origin } = window.location;
  return ["http:", "https:"].includes(protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(hostname)
    ? origin
    : null;
}

function localOnly() {
  const baseUrl = localOrigin();
  if (!baseUrl) throw new Error("Local access required");
  return { baseUrl, redirect: "error" as const, cache: "no-store" as const };
}

export function sourceOptions(client: TeamHubClient, target: Target) {
  const scope = path(target);
  return {
    queryKey: [
      "teamhub",
      scope.tenantId,
      "skill-rehearsal",
      target.actorId,
      scope.agentId,
      scope.skillId,
      target.revision,
    ] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const data = await teamHubData(
        client.api.GET(route, {
          ...localOnly(),
          params: { path: scope },
          signal,
        }),
      );
      return Array.isArray(data?.items)
        ? data.items.filter(
            (item) => item?.message_id && item.room_id && item.run_id,
          )
        : [];
    },
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
  };
}

export async function loadInput(
  client: TeamHubClient,
  target: Target,
  source: Source,
  signal: AbortSignal,
) {
  const message = await teamHubData(
    client.api.GET("/v0/rooms/{roomId}/messages/{messageId}", {
      ...localOnly(),
      params: {
        path: { roomId: source.room_id, messageId: source.message_id },
      },
      signal,
    }),
  );
  if (
    message?.id !== source.message_id ||
    message.tenant_id !== target.binding.tenant_id ||
    message.room_id !== source.room_id ||
    message.author?.kind !== "human" ||
    message.author.id !== target.actorId ||
    message.message_kind !== "conversation" ||
    typeof message.raw_message !== "string"
  )
    throw new Error("Invalid source");
  return redact(message.raw_message);
}

export async function compare(
  client: TeamHubClient,
  target: Target,
  draft: string,
  examples: Example[],
  signal: AbortSignal,
  onPair: (pair: Pair) => void,
) {
  for (const example of examples) {
    signal.throwIfAborted();
    const pair = await teamHubData(
      client.api.POST(route, {
        ...localOnly(),
        params: { path: path(target) },
        signal,
        body: {
          manifest_version: target.binding.skill.manifest_version,
          candidate: draft,
          input: redact(example.input),
        },
      }),
    );
    signal.throwIfAborted();
    for (const trial of [pair?.baseline, pair?.candidate]) {
      if (
        !trial ||
        typeof trial.output !== "string" ||
        !Array.isArray(trial.actions) ||
        !trial.actions.every((action) => actions.includes(action)) ||
        !Number.isFinite(trial.elapsed_ms) ||
        !["ok", "tool_blocked", "invalid_output", "unavailable"].includes(
          trial.status,
        )
      )
        throw new Error("Invalid comparison");
    }
    onPair(pair);
    if (
      pair.baseline.status === "unavailable" ||
      pair.candidate.status === "unavailable"
    )
      break;
  }
}

export function publish(
  client: TeamHubClient,
  target: Target,
  draft: string,
  key: string,
) {
  const { tenantId, agentId, skillId } = path(target);
  return uploadAgentSkillPackage(
    client,
    tenantId,
    agentId,
    new File([draft], "SKILL.md", { type: "text/markdown" }),
    key,
    { expected_binding_version: target.revision, expected_skill_id: skillId },
    localOnly(),
  );
}

export function restore(
  client: TeamHubClient,
  target: Target,
  version: string,
) {
  const { tenantId, agentId, skillId } = path(target);
  return putAgentSkillBinding(
    client,
    tenantId,
    agentId,
    skillId,
    {
      enabled: target.binding.enabled,
      config: target.binding.config,
      expected_binding_version: target.revision,
      manifest_version: version,
    },
    localOnly(),
  );
}
