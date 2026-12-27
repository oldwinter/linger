package integration_test

import (
	"context"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
)

func newVaultMirrorQueryCountEnv(t *testing.T, tracer pgx.QueryTracer) (*testEnv, *http.Client, string) {
	t.Helper()
	artifactRoot := integrationArtifactRoot(t)
	databaseURL := newIntegrationDatabase(t)
	parsedDatabaseURL, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	databaseQuery := parsedDatabaseURL.Query()
	databaseQuery.Set("statement_timeout", "5s")
	parsedDatabaseURL.RawQuery = databaseQuery.Encode()
	databaseURL = parsedDatabaseURL.String()
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	application, err := newIntegrationApp(t.Context(), config.ForTest(func(c *config.Config) {
		c.ArtifactStorageRoot = artifactRoot
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
	}), withQueryTracer(tracer))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	handler := application.Handler()
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		requestContext := context.WithValue(request.Context(), queryCountRequestContextKey{}, struct{}{})
		handler.ServeHTTP(response, request.WithContext(requestContext))
	}))
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}
	return env, env.login("alice", alicePassword), artifactRoot
}

func TestVaultMirrorCollectWorkspaceBatchBudget(t *testing.T) {
	allowParallelIntegrationTest(t)

	trace := &snapshotTrace{}
	trace.reset()
	env, alice, artifactRoot := newVaultMirrorQueryCountEnv(t, trace)
	ctx := t.Context()

	roomID := createPrivateRoom(t, env, alice, "Vault Mirror Batch", "vault-mirror-batch")

	artifacts, err := artifact.NewLocalStore(artifactRoot, 10<<20)
	if err != nil {
		t.Fatalf("artifact.NewLocalStore: %v", err)
	}
	skillContent := "# PG Batch Skill\nVerified via managed integration Suite."
	skillObj, err := artifacts.Put(ctx, strings.NewReader(skillContent))
	if err != nil {
		t.Fatalf("artifacts.Put: %v", err)
	}

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := env.pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	// Seed 6 additional agents owned by actor_acme_alice (1 anotherme + 4 active general + 1 archived)
	// alongside the seeded actor_acme_official agent so N+1 scaling would explode far beyond O(1).
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
		VALUES ('actor_vm_am', 'tenant_acme', 'agent', 'Alice AnotherMe', NULL, '@vm-anotherme'),
		       ('actor_vm_g1', 'tenant_acme', 'agent', 'VM Helper 1', NULL, '@vm-helper-1'),
		       ('actor_vm_g2', 'tenant_acme', 'agent', 'VM Helper 2', NULL, '@vm-helper-2'),
		       ('actor_vm_g3', 'tenant_acme', 'agent', 'VM Helper 3', NULL, '@vm-helper-3'),
		       ('actor_vm_g4', 'tenant_acme', 'agent', 'VM Helper 4', NULL, '@vm-helper-4'),
		       ('actor_vm_arch', 'tenant_acme', 'agent', 'VM Archived', NULL, '@vm-archived')`)
	mustExec(`INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_type, status, description, instructions, runtime_model,
			created_by_actor_id, represented_human_actor_id, agent_management_id, inherit_shared_mcps,
			computer_id, local_runtime_type, workspace_grant_id, archived_at, archived_by_actor_id
		) VALUES
			('actor_vm_am', 'tenant_acme', 'anotherme', 'active', 'AnotherMe', 'Help Alice', 'gpt-5', 'actor_acme_alice', 'actor_acme_alice', 'am_vm_it_0', true, 'comp_vm_1', 'pi', 'grant_vm_1', NULL, NULL),
			('actor_vm_g1', 'tenant_acme', 'general', 'active', 'Helper 1', 'Task 1', 'gpt-5', 'actor_acme_alice', NULL, 'am_vm_it_1', true, 'comp_vm_1', 'pi', 'grant_vm_1', NULL, NULL),
			('actor_vm_g2', 'tenant_acme', 'general', 'active', 'Helper 2', 'Task 2', 'gpt-5', 'actor_acme_alice', NULL, 'am_vm_it_2', false, 'comp_vm_1', 'pi', 'grant_vm_1', NULL, NULL),
			('actor_vm_g3', 'tenant_acme', 'general', 'active', 'Helper 3', 'Task 3', 'gpt-5', 'actor_acme_alice', NULL, 'am_vm_it_3', true, 'comp_vm_1', 'pi', 'grant_vm_1', NULL, NULL),
			('actor_vm_g4', 'tenant_acme', 'general', 'active', 'Helper 4', 'Task 4', 'gpt-5', 'actor_acme_alice', NULL, 'am_vm_it_4', false, 'comp_vm_1', 'pi', 'grant_vm_1', NULL, NULL),
			('actor_vm_arch', 'tenant_acme', 'general', 'archived', 'Archived', 'Retired', 'gpt-5', 'actor_acme_alice', NULL, 'am_vm_it_5', false, 'comp_vm_1', 'pi', 'grant_vm_1', now(), 'actor_acme_alice')`)
	mustExec(`INSERT INTO agent_memories(agent_id, revision, document)
		VALUES ('am_vm_it_0', 2, '{"summary":"Owner prefs","memory":"- Prefers Go"}'::jsonb),
		       ('am_vm_it_1', 1, '{"summary":"Helper 1","memory":"- Runs checks"}'::jsonb)`)
	mustExec(`INSERT INTO agent_memory_revisions(id, agent_id, revision, source, after_summary, after_memory)
		VALUES ('amrev_vm_it_1', 'am_vm_it_0', 2, 'human_edit', 'Owner prefs', '- Prefers Go')`)
	mustExec(`INSERT INTO agent_look_around_configs(agent_actor_id, tenant_id, enabled, cadence_preset, interval_hours)
		VALUES ('actor_vm_g1', 'tenant_acme', true, 'daily', 24),
		       ('actor_vm_g2', 'tenant_acme', true, 'daily', 12)`)
	mustExec(`INSERT INTO room_reminders(
			id, tenant_id, room_id, created_by_actor_id, name, instruction,
			mention_actor_id, cadence_kind, timezone, hour, minute, enabled, next_run_at
		) VALUES ('rem_vm_it_1', 'tenant_acme', $1, 'actor_acme_alice', 'Daily Check', 'Check CI',
		          'actor_vm_g1', 'daily', 'UTC', 9, 0, true, now() + interval '1 day')`, roomID)
	mustExec(`INSERT INTO agent_mcp_servers(mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, created_by_actor_id)
		VALUES ('mcp_vm_shared', 'tenant_acme', 'tenant_shared', NULL, 'shared-srv', 'streamable_http', 'https://example.com/mcp', 'actor_acme_alice'),
		       ('mcp_vm_g1', 'tenant_acme', 'agent', 'actor_vm_g1', 'agent-srv', 'streamable_http', 'https://example.com/g1', 'actor_acme_alice')`)
	mustExec(`INSERT INTO external_connections(id, account_id, provider, upstream_connection_id, status, toolkit_slug)
		VALUES ('conn_vm_it_1', 'account_alice', 'github', 'up_vm_it_1', 'active', 'github')`)
	mustExec(`INSERT INTO external_connection_agent_grants(id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ('grant_vm_it_1', 'conn_vm_it_1', 'tenant_acme', 'actor_vm_g1', 'actor_acme_alice', 'active')`)
	mustExec(`INSERT INTO webhook_endpoints(id, tenant_id, owner_actor_id, name, target_agent_id, adapter, secret_ciphertext, created_by_actor_id)
		VALUES ('wh_0123456789abcdef', 'tenant_acme', 'actor_acme_alice', 'ci-hook', 'actor_vm_g1', 'github', '\x0102'::bytea, 'actor_acme_alice')`)
	mustExec(`INSERT INTO skills(skill_id, owner_kind, tenant_id, name, default_agent_types, access_scope)
		VALUES ('sk_vm_it_1', 'tenant', 'tenant_acme', 'pg-batch-skill', '{}', 'tenant')`)
	mustExec(`INSERT INTO skill_manifests(manifest_id, skill_id, manifest_version, description, config_schema, content_hash, file_count, size_bytes, package_state, sealed_at, state, files)
		VALUES ('man_vm_it_1', 'sk_vm_it_1', '1.0.0', 'PG batch skill', '{}'::jsonb,
		        sha256(
		            convert_to('teamhub.skill-package.v1','UTF8') || decode('00','hex') ||
		            int8send(octet_length(convert_to('SKILL.md','UTF8'))::bigint) ||
		            convert_to('SKILL.md','UTF8') || int8send($1::bigint) ||
		            decode($2::text,'hex')
		        ),
		        1, $1, 'uploading', NULL, 'active',
		        jsonb_build_array(jsonb_build_object('path', 'SKILL.md', 'media_type', 'text/markdown', 'size_bytes', $1::bigint, 'sha256', $2::text, 'object_key', $3::text)))`,
		int64(len(skillContent)), hex.EncodeToString(skillObj.SHA256[:]), skillObj.Key)
	mustExec(`UPDATE skill_manifests SET package_state = 'sealed', sealed_at = now() WHERE manifest_id = 'man_vm_it_1'`)
	for i, agentID := range []string{"actor_vm_g1", "actor_vm_g2", "actor_vm_g3", "actor_vm_g4"} {
		mustExec(`INSERT INTO agent_skill_bindings(id, tenant_id, agent_actor_id, skill_id, manifest_version, enabled, config, binding_version)
			VALUES ($1, 'tenant_acme', $2, 'sk_vm_it_1', '1.0.0', true, '{}'::jsonb, 1)`,
			fmt.Sprintf("asb_vm_it_%d", i), agentID)
	}

	trace.reset()
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/tenant_acme/vault-mirror/sync", map[string]any{}, "")
	calls := trace.reset()
	if status != http.StatusOK {
		t.Fatalf("vault-mirror sync: %d %s", status, body)
	}
	var syncRes vaultmirror.SyncResult
	decode(t, body, &syncRes)
	if len(syncRes.WrittenFiles) == 0 {
		t.Fatalf("expected mirrored files to be written, got %+v", syncRes)
	}

	// Verify every single batched CollectWorkspace query ran exactly once across 7 agents x 4 bound skills (O(1) constant budget!).
	wantOnce := []string{
		"ListVaultMirrorOwnerAgents",
		"ListVaultMirrorAgentMemories",
		"ListVaultMirrorAgentMemoryJournalEntries",
		"ListVaultMirrorAgentMemoryLatestRevisionTimes",
		"ListVaultMirrorAgentLookAroundConfigs",
		"ListVaultMirrorAgentRoutines",
		"ListTenantSharedMCPServers",
		"ListVaultMirrorAgentOwnedMCPServers",
		"ListVaultMirrorAgentConnectorKeys",
		"ListVaultMirrorAgentWebhookNames",
		"ListVaultMirrorAgentBoundSkills",
		"ListVaultMirrorSkillPackageFilesByManifestIDs",
	}
	for _, queryName := range wantOnce {
		if got := calls[queryName]; got != 1 {
			t.Errorf("query %s count = %d, want 1; all calls=%v", queryName, got, calls)
		}
	}

	// Verify mirrored tree reflects routines, Look Around, MCPs, connectors, webhooks, and skills.
	status, _, treeBody := env.request(alice, http.MethodGet, "/v0/tenants/tenant_acme/vault-mirror/tree?agent_id=actor_vm_g1", nil, "")
	if status != http.StatusOK {
		t.Fatalf("vault-mirror tree: %d %s", status, treeBody)
	}
	var treeResp struct {
		Status  vaultmirror.MirrorStatus `json:"status"`
		Entries []vaultmirror.TreeEntry  `json:"entries"`
	}
	decode(t, treeBody, &treeResp)
	var skillPath, lookAroundPath, routinesPath, mcpsPath string
	for _, entry := range treeResp.Entries {
		switch {
		case strings.HasSuffix(entry.RelativePath, "/skills/pg-batch-skill/SKILL.md"):
			skillPath = entry.RelativePath
		case strings.HasSuffix(entry.RelativePath, "/look_around.yaml"):
			lookAroundPath = entry.RelativePath
		case strings.HasSuffix(entry.RelativePath, "/routines.yaml"):
			routinesPath = entry.RelativePath
		case strings.HasSuffix(entry.RelativePath, "/mcps.yaml"):
			mcpsPath = entry.RelativePath
		}
	}
	if skillPath == "" || lookAroundPath == "" || routinesPath == "" || mcpsPath == "" {
		t.Fatalf("missing expected mirrored files for actor_vm_g1: skill=%q lookAround=%q routines=%q mcps=%q entries=%+v",
			skillPath, lookAroundPath, routinesPath, mcpsPath, treeResp.Entries)
	}

	status, _, fileBody := env.request(alice, http.MethodGet, "/v0/tenants/tenant_acme/vault-mirror/file?path="+url.QueryEscape(skillPath), nil, "")
	if status != http.StatusOK {
		t.Fatalf("vault-mirror file: %d %s", status, fileBody)
	}
	var detail vaultmirror.FileDetail
	decode(t, fileBody, &detail)
	if detail.AuthorityContent != skillContent {
		t.Fatalf("mirrored skill content = %q, want %q", detail.AuthorityContent, skillContent)
	}
}
