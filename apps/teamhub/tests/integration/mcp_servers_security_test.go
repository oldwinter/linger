package integration_test

import (
	"fmt"
	"net/http"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
)

func TestMCPServerReadScopingOwnershipAndConcurrentQuota(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	seedReadyFixtureComputers(t, pool)

	// Read Alice's existing Another Me Agent actor_id.
	var anotherMeActorID string
	if err := pool.QueryRow(t.Context(), `
		SELECT actor_id
		FROM agent_registrations
		WHERE tenant_id = $1 AND agent_type = 'anotherme' AND status = 'active'
		LIMIT 1
	`, acmeTenant).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("find Alice's anotherme agent: %v", err)
	}

	// Create one private (visibility_scope='sponsor') General Agent and one
	// workspace-visible General Agent owned by Alice.
	createAgent := func(name, scope string) string {
		t.Helper()
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
			"name":             name,
			"instructions":     "Test agent for MCP scoping",
			"runtime":          fixtureRuntime("gpt-5"),
			"visibility_scope": scope,
		}, "mcp-scope-agent-"+scope)
		if status != http.StatusCreated {
			t.Fatalf("create %s agent status=%d body=%s", scope, status, body)
		}
		var created struct {
			Actor struct {
				ID string `json:"id"`
			} `json:"actor"`
		}
		decode(t, body, &created)
		return created.Actor.ID
	}
	privateAgentID := createAgent("Private Sponsor Agent", "sponsor")
	workspaceAgentID := createAgent("Shared Workspace Agent", "workspace")

	// Alice creates one MCP server on her private Agent and one on her workspace Agent.
	for _, agentID := range []string{privateAgentID, workspaceAgentID} {
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+agentID+"/mcp-servers", map[string]any{
			"name":      "docs-mcp",
			"transport": "streamable_http",
			"url":       "https://mcp.example.com/v1",
		}, "")
		if status != http.StatusCreated {
			t.Fatalf("create MCP server on %s status=%d body=%s", agentID, status, body)
		}
	}

	// 1. Private sponsor-scoped Agent & Another Me Agent MUST NOT be readable by peer Human Bob.
	for _, hiddenAgentID := range []string{privateAgentID, anotherMeActorID} {
		status, _, body := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/"+hiddenAgentID+"/mcp-servers", nil, "")
		if status != http.StatusNotFound {
			t.Fatalf("Bob leaked private/anotherme agent %s MCP servers: status=%d body=%s, want 404", hiddenAgentID, status, body)
		}
	}
	// Workspace-visible General Agent remains readable by Bob (200), but write is forbidden (403).
	if status, _, body := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/"+workspaceAgentID+"/mcp-servers", nil, ""); status != http.StatusOK {
		t.Fatalf("Bob read workspace agent MCP servers status=%d body=%s, want 200", status, body)
	}
	if status, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+workspaceAgentID+"/mcp-servers", map[string]any{
		"name":      "bob-unauthorized",
		"transport": "streamable_http",
		"url":       "https://mcp.example.com/v2",
	}, ""); status != http.StatusForbidden {
		t.Fatalf("Bob write workspace agent MCP server status=%d body=%s, want 403", status, body)
	}

	// 2. Tenant-shared MCP server deletion is restricted to its creator.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/mcp-servers", map[string]any{
		"name":      "shared-origin",
		"transport": "streamable_http",
		"url":       "https://mcp.example.com/shared",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create tenant shared MCP server status=%d body=%s", status, body)
	}
	var sharedCreated struct {
		McpServerID string `json:"mcp_server_id"`
	}
	decode(t, body, &sharedCreated)
	if delStatus, _, delBody := env.request(bob, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/mcp-servers/"+sharedCreated.McpServerID, nil, ""); delStatus != http.StatusForbidden {
		t.Fatalf("Bob delete Alice's shared MCP server status=%d body=%s, want 403", delStatus, delBody)
	}

	// 3. Concurrent MaxServersPerScope quota enforcement on Per-Agent scope.
	// privateAgentID already has 1 server ("docs-mcp"); fill up to MaxServersPerScope-2.
	for i := 1; i < mcpserver.MaxServersPerScope-2; i++ {
		sStatus, _, sBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+privateAgentID+"/mcp-servers", map[string]any{
			"name":      fmt.Sprintf("fill-%02d", i),
			"transport": "streamable_http",
			"url":       "https://mcp.example.com/fill",
		}, "")
		if sStatus != http.StatusCreated {
			t.Fatalf("prefill agent MCP server %d status=%d body=%s", i, sStatus, sBody)
		}
	}
	const raceCount = 8
	start := make(chan struct{})
	var wg sync.WaitGroup
	codes := make([]int, raceCount)
	for i := range raceCount {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			codes[idx], _, _ = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+privateAgentID+"/mcp-servers", map[string]any{
				"name":      fmt.Sprintf("race-agent-%02d", idx),
				"transport": "streamable_http",
				"url":       "https://mcp.example.com/race",
			}, "")
		}(i)
	}
	close(start)
	wg.Wait()

	var createdCount, conflictCount int
	for _, code := range codes {
		switch code {
		case http.StatusCreated:
			createdCount++
		case http.StatusConflict:
			conflictCount++
		default:
			t.Fatalf("unexpected concurrent agent MCP create status=%d", code)
		}
	}
	if createdCount != 2 || conflictCount != raceCount-2 {
		t.Fatalf("concurrent agent quota raced: created=%d conflict=%d, want 2/%d", createdCount, conflictCount, raceCount-2)
	}
	var totalAgentServers int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM agent_mcp_servers WHERE tenant_id=$1 AND scope='agent' AND agent_actor_id=$2`, acmeTenant, privateAgentID).Scan(&totalAgentServers); err != nil {
		t.Fatalf("count agent MCP servers: %v", err)
	}
	if totalAgentServers != mcpserver.MaxServersPerScope {
		t.Fatalf("total agent MCP servers=%d, want %d", totalAgentServers, mcpserver.MaxServersPerScope)
	}

	// 4. Concurrent MaxServersPerScope quota enforcement on tenant_shared scope.
	// Already has 1 server ("shared-origin"); fill up to MaxServersPerScope-2.
	for i := 1; i < mcpserver.MaxServersPerScope-2; i++ {
		sStatus, _, sBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/mcp-servers", map[string]any{
			"name":      fmt.Sprintf("shared-fill-%02d", i),
			"transport": "streamable_http",
			"url":       "https://mcp.example.com/shared-fill",
		}, "")
		if sStatus != http.StatusCreated {
			t.Fatalf("prefill shared MCP server %d status=%d body=%s", i, sStatus, sBody)
		}
	}
	sharedStart := make(chan struct{})
	var sharedWG sync.WaitGroup
	sharedCodes := make([]int, raceCount)
	for i := range raceCount {
		sharedWG.Add(1)
		go func(idx int) {
			defer sharedWG.Done()
			<-sharedStart
			sharedCodes[idx], _, _ = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/mcp-servers", map[string]any{
				"name":      fmt.Sprintf("race-shared-%02d", idx),
				"transport": "streamable_http",
				"url":       "https://mcp.example.com/shared-race",
			}, "")
		}(i)
	}
	close(sharedStart)
	sharedWG.Wait()

	var sharedCreatedCount, sharedConflictCount int
	for _, code := range sharedCodes {
		switch code {
		case http.StatusCreated:
			sharedCreatedCount++
		case http.StatusConflict:
			sharedConflictCount++
		default:
			t.Fatalf("unexpected concurrent shared MCP create status=%d", code)
		}
	}
	if sharedCreatedCount != 2 || sharedConflictCount != raceCount-2 {
		t.Fatalf("concurrent tenant_shared quota raced: created=%d conflict=%d, want 2/%d", sharedCreatedCount, sharedConflictCount, raceCount-2)
	}
	var totalSharedServers int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM agent_mcp_servers WHERE tenant_id=$1 AND scope='tenant_shared'`, acmeTenant).Scan(&totalSharedServers); err != nil {
		t.Fatalf("count tenant_shared MCP servers: %v", err)
	}
	if totalSharedServers != mcpserver.MaxServersPerScope {
		t.Fatalf("total tenant_shared MCP servers=%d, want %d", totalSharedServers, mcpserver.MaxServersPerScope)
	}
}
