import type { TeamHubTestSeed } from "./teamhub-seed";
import type { TeamHubTestServer } from "./teamhub-test-server";

/**
 * Installs default Another Me identity and Crew API seed routes for tests that
 * mount RoomShell, Another Me direct chat, or Settings › My Rules.
 */
export function installAnotherMeCrewSeedRoutes(
  server: TeamHubTestServer,
  seed: TeamHubTestSeed,
): void {
  server
    .on("GET", "/v0/tenants/{tenantId}/another-me", () => {
      const agent = seed.tenantAgents.find(
        (candidate) => candidate.agent_type === "anotherme",
      );
      return agent
        ? { agent_actor_id: agent.actor.id, room_id: "room-another-me" }
        : {};
    })
    .on("GET", "/v0/tenants/{tenantId}/crew/overview", () => ({
      another_me_room_id: "room-another-me",
      availability: { status: "ready" as const },
      crew_state_version: 1,
      groups: [],
      helpers: [],
      preferences: {
        declined_matter_keys: [],
        preferred_templates: [],
        proactive_enabled: true,
        updated_at: "2026-12-13T08:00:00Z",
      },
      recent_revisions: [],
      recent_suggestions: [],
      scenarios: [],
      templates: [],
    }))
    .on("PATCH", "/v0/tenants/{tenantId}/crew/preferences", ({ body }) => {
      const input = (body ?? {}) as { proactive_enabled?: boolean };
      return {
        declined_matter_keys: [],
        preferred_templates: [],
        proactive_enabled: input.proactive_enabled ?? true,
        updated_at: "2026-12-13T08:00:00Z",
      };
    });
}
