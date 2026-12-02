-- name: InsertLocalBenchmarkSubmission :exec
INSERT INTO local_benchmark_submissions (
  id, submitted_at, measured_at, hardware_fingerprint, hardware_class,
  architecture, platform, arch, gpu_model, normalized_gpu,
  memory_total_gb, vram_total_gb, model_id, quant, engine,
  context_window, slots, kv_quant, prefill_tok_s, decode_tok_s, ttft_ms,
  bandwidth_efficiency_pct, tok_s_per_watt, average_power_w,
  stability_score, throughput_retention_pct, thermal_throttled,
  json_schema_compliance_pct, tool_call_fidelity_pct,
  long_context_degradation_ratio, agent_composite_score,
  bottleneck_kind, integrity_digest, badges
) VALUES (
  sqlc.arg(id)::text,
  sqlc.arg(submitted_at)::timestamptz,
  sqlc.arg(measured_at)::text,
  sqlc.arg(hardware_fingerprint)::text,
  sqlc.arg(hardware_class)::text,
  sqlc.arg(architecture)::text,
  sqlc.arg(platform)::text,
  sqlc.arg(arch)::text,
  sqlc.arg(gpu_model)::text,
  sqlc.arg(normalized_gpu)::text,
  sqlc.arg(memory_total_gb)::bigint,
  sqlc.arg(vram_total_gb)::bigint,
  sqlc.arg(model_id)::text,
  sqlc.arg(quant)::text,
  sqlc.arg(engine)::text,
  sqlc.arg(context_window)::bigint,
  sqlc.arg(slots)::bigint,
  sqlc.arg(kv_quant)::text,
  sqlc.arg(prefill_tok_s)::double precision,
  sqlc.arg(decode_tok_s)::double precision,
  sqlc.arg(ttft_ms)::double precision,
  sqlc.narg(bandwidth_efficiency_pct)::double precision,
  sqlc.narg(tok_s_per_watt)::double precision,
  sqlc.narg(average_power_w)::double precision,
  sqlc.arg(stability_score)::double precision,
  sqlc.arg(throughput_retention_pct)::double precision,
  sqlc.arg(thermal_throttled)::boolean,
  sqlc.arg(json_schema_compliance_pct)::double precision,
  sqlc.arg(tool_call_fidelity_pct)::double precision,
  sqlc.arg(long_context_degradation_ratio)::double precision,
  sqlc.arg(agent_composite_score)::double precision,
  sqlc.arg(bottleneck_kind)::text,
  sqlc.arg(integrity_digest)::text,
  sqlc.arg(badges)::jsonb
);

-- name: ListLocalBenchmarkSubmissions :many
SELECT
  id, submitted_at, measured_at, hardware_fingerprint, hardware_class,
  architecture, platform, arch, gpu_model, normalized_gpu,
  memory_total_gb, vram_total_gb, model_id, quant, engine,
  context_window, slots, kv_quant, prefill_tok_s, decode_tok_s, ttft_ms,
  bandwidth_efficiency_pct, tok_s_per_watt, average_power_w,
  stability_score, throughput_retention_pct, thermal_throttled,
  json_schema_compliance_pct, tool_call_fidelity_pct,
  long_context_degradation_ratio, agent_composite_score,
  bottleneck_kind, integrity_digest, badges
FROM local_benchmark_submissions
ORDER BY submitted_at DESC, id ASC;
