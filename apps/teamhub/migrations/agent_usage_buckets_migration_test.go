package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAgentUsageBucketsMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00976_agent_usage_buckets.sql")
	if err != nil {
		t.Fatalf("read 00976_agent_usage_buckets.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00976_agent_usage_buckets.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00976_agent_usage_buckets.sql missing -- +goose Up header")
	}

	for _, required := range []string{
		"CREATE TABLE IF NOT EXISTS public.agent_usage_buckets",
		"PRIMARY KEY (tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model)",
		"input_tokens bigint",
		"cache_read_tokens bigint",
		"cache_write_tokens bigint",
		"output_tokens bigint",
		"reasoning_tokens bigint",
		"local_tokens bigint",
		"cloud_tokens bigint",
		"run_count bigint",
		"succeeded_count bigint",
		"failed_count bigint",
		"canceled_count bigint",
		"compaction_count bigint",
		"estimated_cost_microusd bigint",
		"CREATE INDEX IF NOT EXISTS agent_usage_buckets_tenant_day_idx",
		"CREATE INDEX IF NOT EXISTS agent_usage_buckets_tenant_agent_day_idx",
		"CREATE INDEX IF NOT EXISTS agent_usage_buckets_tenant_room_day_idx",
		"ADD COLUMN IF NOT EXISTS estimated_context_breakdown jsonb",
		"ON CONFLICT (tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model) DO NOTHING",
	} {
		if !strings.Contains(upPart, required) {
			t.Errorf("up migration missing expected DDL/backfill clause %q", required)
		}
	}

	for _, required := range []string{
		"DROP TABLE IF EXISTS public.agent_usage_buckets",
		"DROP INDEX IF EXISTS public.agent_usage_buckets_tenant_day_idx",
		"DROP COLUMN IF EXISTS estimated_context_breakdown",
	} {
		if !strings.Contains(downPart, required) {
			t.Errorf("down migration missing expected teardown clause %q", required)
		}
	}
}
