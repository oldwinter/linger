import type { TeamHubTestServer } from "./teamhub-test-server";

export function installLocalAiTestSeedRoutes(server: TeamHubTestServer): void {
  server
    .on("GET", "/v0/tenants/{tenantId}/local-ai/companion-health", () => ({
      observed_at: new Date().toISOString(),
      retrieval: {
        available: true,
        enabled: true,
        embedding_enabled: true,
        rerank_enabled: true,
        embedding_model: "qwen3-embedding",
        rerank_model: "qwen3-reranker",
        circuit_open: false,
        consecutive_failures: 0,
        in_flight: 0,
      },
      decision: {
        available: true,
        enabled: true,
        model: "clef-flash-4bit",
        circuit_open: false,
        consecutive_failures: 0,
        in_flight: 0,
      },
      model_queue: {
        available: true,
        total_active_leases: 0,
        total_waiting: 0,
        lanes: [],
      },
    }))
    .on(
      "GET",
      "/v0/local-computers/{computerId}/compute-mesh",
      ({ params }) => ({
        computer_id: params.computerId,
        peers: [],
        game_mode: {
          enabled: true,
          state: "normal",
          active_action: "none",
        },
        is_local_fallback: true,
        online: true,
        supported: true,
      }),
    )
    .on(
      "PUT",
      "/v0/local-computers/{computerId}/compute-mesh/game-mode",
      ({ body }) => {
        const enabled = Boolean((body as { enabled?: unknown })?.enabled);
        return {
          enabled,
          state: enabled ? "normal" : "disabled",
          active_action: "none",
        };
      },
    );
}
