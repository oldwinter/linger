import {
  teamHubErrorResponse,
  type TeamHubTestServer,
} from "./teamhub-test-server";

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
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/system-telemetry",
      ({ params }) => ({
        computer_id: params.computerId,
        display_name: "",
        viewer_is_owner: true,
        online: false,
        supported: true,
      }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/system-telemetry/perf-rollup",
      ({ params, query }) => {
        const win = query.get("window") === "30d" ? "30d" : "7d";
        return {
          computer_id: params.computerId,
          online: true,
          supported: true,
          window: win,
          window_days: win === "30d" ? 30 : 7,
          generated_at: new Date().toISOString(),
          models: [],
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-benchmarks/runs/current",
      ({ params }) => ({
        computer_id: params.computerId,
        online: true,
        supported: true,
        state: "idle",
        phase: "idle",
        progress_pct: 0,
      }),
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-benchmarks/runs",
      ({ body, params }) => {
        const modelId =
          typeof (body as { model_id?: unknown })?.model_id === "string"
            ? (body as { model_id: string }).model_id
            : "qwen3-8b";
        return {
          computer_id: params.computerId,
          online: true,
          supported: true,
          run_id: "bench-seed-1",
          state: "running",
          phase: "starting",
          progress_pct: 5,
          model_id: modelId,
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-benchmarks/runs/cancel",
      ({ params }) => ({
        computer_id: params.computerId,
        online: true,
        supported: true,
        run_id: "bench-seed-1",
        state: "cancelled",
        phase: "cancelled",
        progress_pct: 20,
      }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/hub-search",
      ({ params, query }) => ({
        computer_id: params.computerId,
        online: true,
        supported: true,
        query: query.get("q") ?? "",
        hub: query.get("hub") ?? "all",
        format: query.get("format") ?? "auto",
        platform: "darwin",
        arch: "arm64",
        supported_formats: ["omlx", "mlx", "gguf"],
        memory_budget: {
          total_bytes: 24 * 1024 * 1024 * 1024,
          system_reserve_bytes: 8 * 1024 * 1024 * 1024,
          safe_budget_bytes: 15 * 1024 * 1024 * 1024,
          comfortable_bytes: 12 * 1024 * 1024 * 1024,
          constrained_24gb: true,
        },
        results: [],
        warnings: [],
      }),
    )
    .on("GET", "/v0/local-benchmarks/leaderboard", ({ query }) => ({
      axis: query.get("axis") ?? "speed",
      total: 0,
      limit: 10,
      offset: 0,
      has_more: false,
      entries: [],
    }))
    .on("GET", "/v0/local-benchmarks/recommendations", () => ({
      gpu_model: "",
      hardware_class: "apple_silicon_uma",
      memory_gb: 24,
      match_scope: "none",
      sample_count: 0,
      median_decode_tok_s: 0,
      median_prefill_tok_s: 0,
      p90_decode_tok_s: 0,
      best_quant: "",
      recommended_engine: "",
      recommended_slots: 0,
      recommended_context_window: 0,
      recommended_kv_quant: "",
      badges: [],
    }))
    .on("POST", "/v0/local-benchmarks/submissions", ({ body }) => ({
      submission: {
        id: "sub-seed-1",
        submitted_at: new Date().toISOString(),
        measured_at: new Date().toISOString(),
        hardware_fingerprint: "fp-seed",
        hardware_class: "apple_silicon_uma",
        architecture: "uma",
        platform: "darwin",
        arch: "arm64",
        gpu_model: "Apple M4 Pro",
        normalized_gpu: "apple m4 pro",
        memory_total_gb: 24,
        model_id: "qwen3-8b",
        quant: "MLX-4bit",
        engine: "omlx",
        context_window: 32768,
        slots: 2,
        prefill_tok_s: 500,
        decode_tok_s: 48,
        ttft_ms: 140,
        stability_score: 96,
        throughput_retention_pct: 97,
        thermal_throttled: false,
        json_schema_compliance_pct: 100,
        tool_call_fidelity_pct: 100,
        long_context_degradation_ratio: 0.95,
        agent_composite_score: 98,
        bottleneck_kind: "healthy",
        badges: ["bandwidth_maximizer"],
        ...(typeof body === "object" && body !== null ? body : {}),
      },
      percentiles: {
        speed: 82,
        efficiency: 88,
        endurance: 94,
        agent: 96,
        overall: 90,
      },
      badges: ["bandwidth_maximizer"],
    }))
    .on("GET", "/v0/enterprise/sso/providers", () => ({
      enterprise_mode: false,
      providers: [],
    }))
    .on("GET", "/v0/tenants/{tenantId}/enterprise/status", () =>
      teamHubErrorResponse(
        404,
        "ENTERPRISE_MODE_DISABLED",
        "enterprise mode is not enabled on this deployment",
      ),
    )
    .on("GET", "/v0/tenants/{tenantId}/enterprise/security-policy", () =>
      teamHubErrorResponse(
        404,
        "ENTERPRISE_MODE_DISABLED",
        "enterprise mode is not enabled on this deployment",
      ),
    );
}
