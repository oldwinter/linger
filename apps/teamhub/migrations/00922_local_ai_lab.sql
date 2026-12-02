-- +goose Up
-- Durable PostgreSQL storage for anonymized Silicon Leaderboard submissions,
-- per-Computer Privacy Airlock / Hybrid Router non-secret settings, and
-- Compute Mesh preferences. Raw session pseudonym vaults remain volatile
-- in-memory on the Local Computer Daemon and are never persisted here.

CREATE TABLE public.local_benchmark_submissions (
    id text PRIMARY KEY,
    submitted_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    measured_at text NOT NULL,
    hardware_fingerprint text NOT NULL,
    hardware_class text NOT NULL
        CHECK (hardware_class IN ('apple_silicon_uma', 'nvidia_discrete', 'amd_discrete', 'cpu_only')),
    architecture text NOT NULL DEFAULT '',
    platform text NOT NULL DEFAULT '',
    arch text NOT NULL DEFAULT '',
    gpu_model text NOT NULL,
    normalized_gpu text NOT NULL,
    memory_total_gb bigint NOT NULL CHECK (memory_total_gb >= 0),
    vram_total_gb bigint NOT NULL DEFAULT 0 CHECK (vram_total_gb >= 0),
    model_id text NOT NULL,
    quant text NOT NULL,
    engine text NOT NULL,
    context_window bigint NOT NULL CHECK (context_window >= 0),
    slots bigint NOT NULL CHECK (slots >= 0),
    kv_quant text NOT NULL DEFAULT '',
    prefill_tok_s double precision NOT NULL DEFAULT 0,
    decode_tok_s double precision NOT NULL CHECK (decode_tok_s > 0),
    ttft_ms double precision NOT NULL DEFAULT 0,
    bandwidth_efficiency_pct double precision,
    tok_s_per_watt double precision,
    average_power_w double precision,
    stability_score double precision NOT NULL DEFAULT 0,
    throughput_retention_pct double precision NOT NULL DEFAULT 0,
    thermal_throttled boolean NOT NULL DEFAULT false,
    json_schema_compliance_pct double precision NOT NULL DEFAULT 0,
    tool_call_fidelity_pct double precision NOT NULL DEFAULT 0,
    long_context_degradation_ratio double precision NOT NULL DEFAULT 0,
    agent_composite_score double precision NOT NULL DEFAULT 0,
    bottleneck_kind text NOT NULL DEFAULT '',
    integrity_digest text NOT NULL DEFAULT '',
    badges jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(badges) = 'array')
);

CREATE INDEX idx_local_benchmark_submissions_class_model
    ON public.local_benchmark_submissions (hardware_class, model_id, quant);

CREATE INDEX idx_local_benchmark_submissions_normalized_gpu
    ON public.local_benchmark_submissions (normalized_gpu, memory_total_gb);

CREATE INDEX idx_local_benchmark_submissions_submitted_at
    ON public.local_benchmark_submissions (submitted_at DESC);

CREATE TABLE public.local_privacy_router_configs (
    tenant_id text NOT NULL,
    computer_id text NOT NULL,
    policy_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(policy_json) = 'object'),
    glossary_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(glossary_json) = 'array'),
    routing_policies_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(routing_policies_json) = 'object'),
    reference_model_id text NOT NULL DEFAULT 'claude-sonnet-4-5',
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, computer_id)
);

CREATE TABLE public.local_compute_mesh_configs (
    computer_id text PRIMARY KEY,
    game_mode_enabled boolean NOT NULL DEFAULT true,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

-- +goose Down
DROP TABLE public.local_compute_mesh_configs;
DROP TABLE public.local_privacy_router_configs;
DROP TABLE public.local_benchmark_submissions;
