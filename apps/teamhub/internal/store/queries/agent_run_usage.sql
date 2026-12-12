-- name: RecordAgentLocalRunOperation :exec
-- A Run keeps one entry per Runner Operation, written when the Operation
-- starts with no usage yet; Message activities resolve native records by it.
UPDATE agent_local_runs
SET usage=coalesce(usage,'{}'::jsonb)||jsonb_build_object(sqlc.arg(operation_id)::text,'[]'::jsonb),
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND NOT coalesce(usage,'{}'::jsonb) ? sqlc.arg(operation_id)::text;

-- name: RecordAgentLocalRunTurn :exec
-- A Run keeps each Runtime turn its Operations started once; a Run runs a
-- handful of Operations, so the cap only bounds a misbehaving Runtime.
UPDATE agent_local_runs
SET turn_ids=array_append(turn_ids,sqlc.arg(turn_id)::text),
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND NOT sqlc.arg(turn_id)::text=ANY(turn_ids)
  AND cardinality(turn_ids)<64;

-- name: RecordAgentLocalRunUsage :execrows
-- One Runner Operation's usage lands on its Run once; a repeated terminal of
-- the same Operation changes nothing.
UPDATE agent_local_runs
SET usage=coalesce(usage,'{}'::jsonb)||jsonb_build_object(sqlc.arg(operation_id)::text,sqlc.arg(usage)::jsonb),
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND coalesce(usage->sqlc.arg(operation_id)::text,'[]'::jsonb)='[]'::jsonb;

-- name: AddAgentUsageTotals :exec
INSERT INTO agent_usage_totals(provider,model,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,reasoning_tokens,compaction_count)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
ON CONFLICT (provider,model) DO UPDATE SET
 input_tokens=agent_usage_totals.input_tokens+EXCLUDED.input_tokens,
 cache_read_tokens=agent_usage_totals.cache_read_tokens+EXCLUDED.cache_read_tokens,
 cache_write_tokens=agent_usage_totals.cache_write_tokens+EXCLUDED.cache_write_tokens,
 output_tokens=agent_usage_totals.output_tokens+EXCLUDED.output_tokens,
 reasoning_tokens=agent_usage_totals.reasoning_tokens+EXCLUDED.reasoning_tokens,
 compaction_count=agent_usage_totals.compaction_count+EXCLUDED.compaction_count;

-- name: RecordAgentLocalRunEstimatedContextBreakdown :execrows
-- Stores the latest pre-send semantic context breakdown estimate on a Run
-- separately from exact provider-reported token counts in usage.
UPDATE agent_local_runs
SET estimated_context_breakdown=sqlc.arg(estimated_context_breakdown)::jsonb,
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text;

-- name: GetAgentLocalRunUsageBucketScope :one
-- Resolves tenant, agent, effective room, workload context, and active runtime
-- metadata for a Run so daily agent_usage_buckets rollups commit atomically.
SELECT ctx.tenant_id,
       ctx.agent_actor_id,
       coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '')::text AS effective_room_id,
       ctx.context_kind,
       coalesce(reg.local_runtime_type, '')::text AS runtime_type,
       coalesce(reg.runtime_model, '')::text AS runtime_model,
       run.status,
       run.usage,
       run.created_at,
       run.finished_at
FROM agent_local_runs run
JOIN agent_execution_contexts ctx
  ON ctx.context_key = run.context_key
LEFT JOIN agent_registrations reg
  ON reg.actor_id = ctx.agent_actor_id
 AND reg.tenant_id = ctx.tenant_id
 AND reg.status = 'active'
WHERE run.run_id = sqlc.arg(run_id)::text;

-- name: UpsertAgentUsageBucket :exec
INSERT INTO agent_usage_buckets(
    tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model,
    input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
    local_tokens, cloud_tokens,
    run_count, succeeded_count, failed_count, canceled_count,
    compaction_count, estimated_cost_microusd, updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(bucket_day)::date,
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(room_id)::text,
    sqlc.arg(workload_kind)::text,
    sqlc.arg(provider)::text,
    sqlc.arg(model)::text,
    sqlc.arg(input_tokens)::bigint,
    sqlc.arg(cache_read_tokens)::bigint,
    sqlc.arg(cache_write_tokens)::bigint,
    sqlc.arg(output_tokens)::bigint,
    sqlc.arg(reasoning_tokens)::bigint,
    sqlc.arg(local_tokens)::bigint,
    sqlc.arg(cloud_tokens)::bigint,
    sqlc.arg(run_count)::bigint,
    sqlc.arg(succeeded_count)::bigint,
    sqlc.arg(failed_count)::bigint,
    sqlc.arg(canceled_count)::bigint,
    sqlc.arg(compaction_count)::bigint,
    sqlc.arg(estimated_cost_microusd)::bigint,
    clock_timestamp()
)
ON CONFLICT (tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model)
DO UPDATE SET
    input_tokens = agent_usage_buckets.input_tokens + EXCLUDED.input_tokens,
    cache_read_tokens = agent_usage_buckets.cache_read_tokens + EXCLUDED.cache_read_tokens,
    cache_write_tokens = agent_usage_buckets.cache_write_tokens + EXCLUDED.cache_write_tokens,
    output_tokens = agent_usage_buckets.output_tokens + EXCLUDED.output_tokens,
    reasoning_tokens = agent_usage_buckets.reasoning_tokens + EXCLUDED.reasoning_tokens,
    local_tokens = agent_usage_buckets.local_tokens + EXCLUDED.local_tokens,
    cloud_tokens = agent_usage_buckets.cloud_tokens + EXCLUDED.cloud_tokens,
    run_count = agent_usage_buckets.run_count + EXCLUDED.run_count,
    succeeded_count = agent_usage_buckets.succeeded_count + EXCLUDED.succeeded_count,
    failed_count = agent_usage_buckets.failed_count + EXCLUDED.failed_count,
    canceled_count = agent_usage_buckets.canceled_count + EXCLUDED.canceled_count,
    compaction_count = agent_usage_buckets.compaction_count + EXCLUDED.compaction_count,
    estimated_cost_microusd = agent_usage_buckets.estimated_cost_microusd + EXCLUDED.estimated_cost_microusd,
    updated_at = clock_timestamp();
