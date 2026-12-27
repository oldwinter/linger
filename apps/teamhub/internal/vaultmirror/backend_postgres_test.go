package vaultmirror

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

type pgQueryCounter struct {
	mu    sync.Mutex
	calls map[string]int
	total int
}

func (c *pgQueryCounter) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if sql, ok := strings.CutPrefix(data.SQL, "-- name: "); ok {
		name, _, _ := strings.Cut(sql, " ")
		c.mu.Lock()
		if c.calls == nil {
			c.calls = make(map[string]int)
		}
		c.calls[name]++
		c.total++
		c.mu.Unlock()
	}
	return ctx
}

func (*pgQueryCounter) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (c *pgQueryCounter) reset() (int, map[string]int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	total := c.total
	calls := c.calls
	c.total = 0
	c.calls = make(map[string]int)
	return total, calls
}

func setupIsolatedVaultMirrorPostgres(t *testing.T) (*pgxpool.Pool, *pgQueryCounter) {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "vaultmirror_it_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		cleanupCtx := context.Background()
		_, _ = controlPool.Exec(cleanupCtx, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, dbName)
		_, _ = controlPool.Exec(cleanupCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize())
	})

	dbURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("build db url: %v", err)
	}
	if err := migrations.Up(ctx, dbURL); err != nil {
		t.Fatalf("migrations.Up: %v", err)
	}
	counter := &pgQueryCounter{}
	cfg, err := pgxpool.ParseConfig(dbURL)
	if err != nil {
		t.Fatalf("parse pool config: %v", err)
	}
	cfg.ConnConfig.Tracer = counter
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("pgxpool.NewWithConfig: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool, counter
}

func TestCollectWorkspace_PostgresBatchedQueriesExecuteCleanly(t *testing.T) {
	pool, counter := setupIsolatedVaultMirrorPostgres(t)
	ctx := t.Context()

	// Seed tenant, human owner, 3 agents (anotherme + 2 general), memory, journal, revision,
	// look-around config, shared + agent MCP server, webhook, and sealed skill package.
	artifacts, err := artifact.NewLocalStore(t.TempDir(), 10<<20)
	if err != nil {
		t.Fatalf("artifact.NewLocalStore: %v", err)
	}
	skillContent := "# PG Test Skill\nVerified on real Postgres."
	skillObj, err := artifacts.Put(ctx, strings.NewReader(skillContent))
	if err != nil {
		t.Fatalf("artifacts.Put: %v", err)
	}

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ('acc_vm', 'vm@example.com', 'x')`)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
		VALUES ('act_owner', 'ten_vm', 'human', 'VM Owner', 'acc_vm', NULL),
		       ('act_am', 'ten_vm', 'agent', 'Linger', NULL, '@linger-am'),
		       ('act_g1', 'ten_vm', 'agent', 'Helper One', NULL, '@helper-1'),
		       ('act_g2', 'ten_vm', 'agent', 'Helper Two', NULL, '@helper-2')`)
	mustExec(`INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_type, status, description, instructions, runtime_model,
			created_by_actor_id, represented_human_actor_id, agent_management_id, inherit_shared_mcps,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES
			('act_am', 'ten_vm', 'anotherme', 'active', 'AnotherMe', 'Help owner', 'localmodels-lib-qwen/Qwen3-14B', 'act_owner', 'act_owner', 'am_vm_0', true, 'comp_1', 'pi', 'grant_1'),
			('act_g1', 'ten_vm', 'general', 'active', 'Helper 1', 'Do work 1', 'localmodels-lib-qwen/Qwen3-14B', 'act_owner', NULL, 'am_vm_1', true, 'comp_1', 'pi', 'grant_1'),
			('act_g2', 'ten_vm', 'general', 'active', 'Helper 2', 'Do work 2', 'localmodels-lib-qwen/Qwen3-14B', 'act_owner', NULL, 'am_vm_2', false, 'comp_1', 'pi', 'grant_1')`)
	mustExec(`INSERT INTO agent_memories(agent_id, revision, document)
		VALUES ('am_vm_0', 2, '{"summary":"Owner prefs","memory":"- Prefers Go"}'::jsonb),
		       ('am_vm_1', 1, '{"summary":"Helper 1","memory":"- Runs checks"}'::jsonb)`)
	mustExec(`INSERT INTO agent_memory_revisions(id, agent_id, revision, source, after_summary, after_memory)
		VALUES ('amrev_1', 'am_vm_0', 2, 'human_edit', 'Owner prefs', '- Prefers Go')`)
	mustExec(`INSERT INTO agent_look_around_configs(agent_actor_id, tenant_id, enabled, cadence_preset, interval_hours)
		VALUES ('act_g1', 'ten_vm', true, 'daily', 24)`)
	mustExec(`INSERT INTO agent_mcp_servers(mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, created_by_actor_id)
		VALUES ('mcp_shared', 'ten_vm', 'tenant_shared', NULL, 'shared-srv', 'streamable_http', 'https://example.com/mcp', 'act_owner'),
		       ('mcp_g1', 'ten_vm', 'agent', 'act_g1', 'agent-srv', 'streamable_http', 'https://example.com/g1', 'act_owner')`)
	mustExec(`INSERT INTO webhook_endpoints(id, tenant_id, owner_actor_id, name, target_agent_id, adapter, secret_ciphertext, created_by_actor_id)
		VALUES ('wh_0123456789abcdef', 'ten_vm', 'act_owner', 'ci-hook', 'act_g1', 'github', '\x0102'::bytea, 'act_owner')`)
	mustExec(`INSERT INTO skills(skill_id, owner_kind, tenant_id, name, default_agent_types, access_scope)
		VALUES ('sk_pg_1', 'tenant', 'ten_vm', 'pg-skill', '{}', 'tenant')`)
	mustExec(`INSERT INTO skill_manifests(manifest_id, skill_id, manifest_version, description, config_schema, content_hash, file_count, size_bytes, package_state, sealed_at, state, files)
		VALUES ('man_pg_1', 'sk_pg_1', '1.0.0', 'PG skill', '{}'::jsonb,
		        sha256(
		            convert_to('teamhub.skill-package.v1','UTF8') || decode('00','hex') ||
		            int8send(octet_length(convert_to('SKILL.md','UTF8'))::bigint) ||
		            convert_to('SKILL.md','UTF8') || int8send($1::bigint) ||
		            decode($2::text,'hex')
		        ),
		        1, $1, 'uploading', NULL, 'active',
		        jsonb_build_array(jsonb_build_object('path', 'SKILL.md', 'media_type', 'text/markdown', 'size_bytes', $1::bigint, 'sha256', $2::text, 'object_key', $3::text)))`,
		int64(len(skillContent)), hex.EncodeToString(skillObj.SHA256[:]), skillObj.Key)
	mustExec(`UPDATE skill_manifests SET package_state = 'sealed', sealed_at = now() WHERE manifest_id = 'man_pg_1'`)
	mustExec(`INSERT INTO agent_skill_bindings(id, tenant_id, agent_actor_id, skill_id, manifest_version, enabled, config, binding_version)
		VALUES ('asb_1', 'ten_vm', 'act_g1', 'sk_pg_1', '1.0.0', true, '{}'::jsonb, 1),
		       ('asb_2', 'ten_vm', 'act_g2', 'sk_pg_1', '1.0.0', true, '{}'::jsonb, 1)`)

	backend := &pgAuthorityBackend{
		pool:              pool,
		artifacts:         artifacts,
		agentRuntimeState: &agentruntimestate.Service{},
		lookAround:        &lookaround.Service{},
		mcpServers:        &mcpserver.Service{},
	}
	counter.reset()
	ws, err := backend.CollectWorkspace(ctx, OwnerIdentity{
		TenantID:     "ten_vm",
		OwnerActorID: "act_owner",
		AccountID:    "acc_vm",
	})
	total, calls := counter.reset()
	if err != nil {
		t.Fatalf("CollectWorkspace on Postgres: %v", err)
	}
	if total != 12 {
		t.Fatalf("Postgres CollectWorkspace queries = %d, want 12; calls=%v", total, calls)
	}
	if len(ws.Agents) != 3 {
		t.Fatalf("len(ws.Agents) = %d, want 3", len(ws.Agents))
	}
	if ws.Agents[0].Agent.ActorID != "act_am" || !ws.Agents[0].HasMemory || ws.Agents[0].Memory.Summary != "Owner prefs" || ws.Agents[0].Memory.UpdatedAt == nil {
		t.Fatalf("unexpected anotherme snapshot: %+v", ws.Agents[0])
	}
	if !ws.Agents[1].HasLookAround || !ws.Agents[1].LookAround.Enabled || len(ws.Agents[1].MCPServers) != 1 || len(ws.Agents[1].SharedMCPServers) != 1 {
		t.Fatalf("unexpected act_g1 snapshot: %+v", ws.Agents[1])
	}
	if len(ws.Agents[1].Webhooks) != 1 || ws.Agents[1].Webhooks[0] != "ci-hook" {
		t.Fatalf("unexpected act_g1 webhooks: %+v", ws.Agents[1].Webhooks)
	}
	if len(ws.Agents[1].Skills) != 1 || string(ws.Agents[1].Skills[0].Files["SKILL.md"]) != skillContent {
		t.Fatalf("unexpected act_g1 skills: %+v", ws.Agents[1].Skills)
	}
	if len(ws.Agents[2].Skills) != 1 || string(ws.Agents[2].Skills[0].Files["SKILL.md"]) != skillContent {
		t.Fatalf("unexpected act_g2 skills: %+v", ws.Agents[2].Skills)
	}
}
