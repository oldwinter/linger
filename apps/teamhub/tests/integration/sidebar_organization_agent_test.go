package integration_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestAgentSidebarOrganizationIsolationIdempotencySecurityAndConcurrency(t *testing.T) {
	allowParallelIntegrationTest(t)
	const signingSecret = "sidebar-agent-integration-signing-key-32b!"

	env, alice, _, metaRoomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
	}))
	ctx := t.Context()
	signingKey := []byte(signingSecret)

	// Promote Alice's official agent to AnotherMe representing Alice.
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations
		SET agent_type='anotherme', represented_human_actor_id='actor_acme_alice'
		WHERE actor_id='actor_acme_official' AND tenant_id=$1
	`, acmeTenant); err != nil {
		t.Fatalf("promote official agent to anotherme: %v", err)
	}

	// Load Alice's local computer placement and assignment revision to seed life bots cleanly.
	var computerID, grantID string
	var officialRev int64
	if err := env.pool.QueryRow(ctx, `
		SELECT coalesce(computer_id,''), coalesce(workspace_grant_id,''), assignment_revision
		FROM agent_registrations
		WHERE actor_id='actor_acme_official' AND tenant_id=$1
	`, acmeTenant).Scan(&computerID, &grantID, &officialRev); err != nil {
		t.Fatalf("read official placement: %v", err)
	}

	// Seed a peer Human Bob in acmeTenant and Carol in a separate Tenant.
	bob := seedPeerHuman(t, env)
	bobRoomID := createPrivateRoom(t, env, bob, "Bob Secret Room", "bob-sidebar-secret-room")

	if _, err := env.pool.Exec(ctx, `INSERT INTO accounts(id,email,password_hash) VALUES('account_carol_sidebar_cli','carol-sidebar-cli@example.com',$1)`,
		lowCostIntegrationPasswordHash("carol-sidebar-cli@example.com", bobPassword)); err != nil {
		t.Fatalf("seed carol account: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES('actor_other_carol_sb','tenant_other_sb','human','carol','account_carol_sidebar_cli')`); err != nil {
		t.Fatalf("seed carol actor: %v", err)
	}
	carol := env.login("carol-sidebar-cli@example.com", bobPassword)
	carolStatus, _, carolBody := env.request(carol, http.MethodPost, "/v0/tenants/tenant_other_sb/rooms", map[string]any{"name": "Carol Other Tenant Room"}, "carol-sidebar-room")
	if carolStatus != http.StatusCreated {
		t.Fatalf("create carol other-tenant room status=%d body=%s", carolStatus, carolBody)
	}
	var carolRoom struct {
		ID string `json:"id"`
	}
	decode(t, carolBody, &carolRoom)
	carolRoomID := carolRoom.ID

	// Seed two active General Bots owned by Alice + one General Bot owned by Bob.
	seedBot := func(actorID, mgmtID, name, creatorActorID string, client *http.Client) string {
		t.Helper()
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO actors(id,tenant_id,kind,display_name,handle)
			VALUES($1,$2,'agent',$3,$4)
		`, actorID, acmeTenant, name, actorID); err != nil {
			t.Fatalf("insert bot actor %s: %v", actorID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_registrations(
				actor_id,tenant_id,agent_type,status,instructions,created_by_actor_id,
				agent_management_id,runtime_model,computer_id,local_runtime_type,workspace_grant_id,assignment_revision
			) VALUES($1,$2,'general','active','Helper bot',$3,$4,'codex-default',NULLIF($5,''),'codex',NULLIF($6,''),1)
		`, actorID, acmeTenant, creatorActorID, mgmtID, computerID, grantID); err != nil {
			t.Fatalf("insert bot reg %s: %v", actorID, err)
		}
		status, _, body := env.request(client, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
			"peer_actor_id": actorID,
		}, "open-direct-"+actorID)
		if status != http.StatusCreated && status != http.StatusOK {
			t.Fatalf("open direct room for %s status=%d body=%s", actorID, status, body)
		}
		var opened struct {
			ID string `json:"id"`
		}
		decode(t, body, &opened)
		return opened.ID
	}

	lifeBot1Actor := "actor_alice_lifebot_1"
	lifeBot1Mgmt := "agent_alice_lifebot_1"
	lifeBot1DirectRoom := seedBot(lifeBot1Actor, lifeBot1Mgmt, "Fitness Coach", "actor_acme_alice", alice)

	lifeBot2Actor := "actor_alice_lifebot_2"
	lifeBot2Mgmt := "agent_alice_lifebot_2"
	lifeBot2DirectRoom := seedBot(lifeBot2Actor, lifeBot2Mgmt, "Meal Planner", "actor_acme_alice", alice)

	bobBotActor := "actor_bob_bot_1"
	bobBotMgmt := "agent_bob_bot_1"
	_ = seedBot(bobBotActor, bobBotMgmt, "Bob Private Bot", "actor_acme_bob", bob)

	collabRoomID := createPrivateRoom(t, env, alice, "Daily Life Squad", "alice-life-squad-room")

	// Issue signed Run Tokens backed by real agent_run_tokens rows.
	now := time.Now().UTC()
	expiresAt := now.Add(10 * time.Minute)
	signToken := func(claims agentcredential.RunTokenClaims) string {
		t.Helper()
		claims.IAT = now.Unix()
		claims.EXP = expiresAt.Unix()
		if claims.AssignmentRevision == 0 {
			claims.AssignmentRevision = 1
		}
		tok, err := agentcredential.SignRunToken(signingKey, claims)
		if err != nil {
			t.Fatalf("SignRunToken: %v", err)
		}
		var taintJSON *string
		if claims.ExternalNonOwner {
			raw, _ := json.Marshal(agentcredential.ExternalTaint{
				Tainted:          true,
				Provider:         "wechat",
				AskerDisplayName: claims.AskerDisplayName,
			})
			s := string(raw)
			taintJSON = &s
		}
		if claims.ContextKind == agentcredential.ContextKindLookAround {
			if _, err := env.pool.Exec(ctx, `
				INSERT INTO agent_look_around_configs(agent_actor_id, tenant_id, enabled, last_status)
				VALUES($1, $2, true, 'running')
				ON CONFLICT (agent_actor_id) DO UPDATE SET last_status = 'running'
			`, claims.AgentActorID, claims.TenantID); err != nil {
				t.Fatalf("insert agent_look_around_configs %s: %v", claims.AgentActorID, err)
			}
		} else {
			var ctxKey string
			qErr := env.pool.QueryRow(ctx, `
				SELECT context_key FROM agent_execution_contexts
				WHERE tenant_id = $1 AND agent_actor_id = $2 AND room_id = $3 AND context_kind = 'meta'
				LIMIT 1
			`, claims.TenantID, claims.AgentActorID, claims.ContextID).Scan(&ctxKey)
			if qErr != nil {
				ctxKey = "sbctx:" + claims.RunID
				if _, err := env.pool.Exec(ctx, `
					INSERT INTO agent_execution_contexts(
						context_key, tenant_id, agent_actor_id, agent_management_id,
						context_kind, target_residency, room_id, membership_epoch_id, room_kind
					) VALUES($1, $2, $3, $4, 'meta', 'active', $5, $6, 'direct')
				`, ctxKey, claims.TenantID, claims.AgentActorID, claims.AgentID, claims.ContextID, "epoch_"+claims.RunID); err != nil {
					t.Fatalf("insert agent_execution_contexts %s: %v", ctxKey, err)
				}
			}
			if _, err := env.pool.Exec(ctx, `
				INSERT INTO agent_local_runs(run_id, context_key, status)
				VALUES($1, $2, 'queued')
			`, claims.RunID, ctxKey); err != nil {
				t.Fatalf("insert agent_local_runs %s: %v", claims.RunID, err)
			}
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_run_tokens(
				jti, tenant_id, agent_actor_id, agent_management_id, run_id,
				context_kind, context_id, participant_task_id, policy_mode,
				external_taint, assignment_revision, issued_at, expires_at
			) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)
		`,
			claims.JTI, claims.TenantID, claims.AgentActorID, claims.AgentID, claims.RunID,
			claims.ContextKind, claims.ContextID, claims.ParticipantTaskID, claims.PolicyMode,
			taintJSON, claims.AssignmentRevision, now, expiresAt,
		); err != nil {
			t.Fatalf("insert agent_run_tokens %s: %v", claims.JTI, err)
		}
		return tok
	}

	anotherMeToken := signToken(agentcredential.RunTokenClaims{
		JTI:                "run_token_sb_anotherme",
		TenantID:           acmeTenant,
		AgentID:            acmeOfficialAgentManagementID,
		AgentActorID:       "actor_acme_official",
		RunID:              "run_sb_anotherme",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          metaRoomID,
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: officialRev,
	})
	readOnlySweepToken := signToken(agentcredential.RunTokenClaims{
		JTI:                "run_token_sb_sweep",
		TenantID:           acmeTenant,
		AgentID:            acmeOfficialAgentManagementID,
		AgentActorID:       "actor_acme_official",
		RunID:              "run_sb_sweep",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "look_around_1",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: officialRev,
	})
	taintedToken := signToken(agentcredential.RunTokenClaims{
		JTI:                "run_token_sb_tainted",
		TenantID:           acmeTenant,
		AgentID:            acmeOfficialAgentManagementID,
		AgentActorID:       "actor_acme_official",
		RunID:              "run_sb_tainted",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          metaRoomID,
		PolicyMode:         agentcredential.PolicyModeDefault,
		ExternalNonOwner:   true,
		AskerDisplayName:   "External Guest",
		AssignmentRevision: officialRev,
	})
	generalBotToken := signToken(agentcredential.RunTokenClaims{
		JTI:                "run_token_sb_general",
		TenantID:           acmeTenant,
		AgentID:            lifeBot1Mgmt,
		AgentActorID:       lifeBot1Actor,
		RunID:              "run_sb_general",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          lifeBot1DirectRoom,
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: 1,
	})

	callAgent := func(token, method, path, opID string, body any) (int, []byte) {
		t.Helper()
		var reader *bytes.Reader
		if body != nil {
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			reader = bytes.NewReader(raw)
		} else {
			reader = bytes.NewReader(nil)
		}
		req, err := http.NewRequestWithContext(ctx, method, env.server.URL+path, reader)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if opID != "" {
			req.Header.Set("X-TeamHub-Operation-Id", opID)
		}
		resp, err := env.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out bytes.Buffer
		_, _ = out.ReadFrom(resp.Body)
		return resp.StatusCode, out.Bytes()
	}

	// 1. Security gates: read_only_sweep allows GET (Tier A) and blocks POST (Tier B);
	// ExternalNonOwner blocks both GET and POST; General Agent allows GET and blocks POST.
	if status, body := callAgent(readOnlySweepToken, http.MethodGet, "/api/agent/v1/sidebar", "", nil); status != http.StatusOK {
		t.Fatalf("read_only_sweep GET status=%d want 200 body=%s", status, body)
	}
	if status, body := callAgent(readOnlySweepToken, http.MethodPost, "/api/agent/v1/sidebar/groups", "op-sweep", map[string]any{"name": "Denied"}); status != http.StatusForbidden {
		t.Fatalf("read_only_sweep POST status=%d want 403 body=%s", status, body)
	}
	if status, body := callAgent(taintedToken, http.MethodGet, "/api/agent/v1/sidebar", "", nil); status != http.StatusForbidden {
		t.Fatalf("external taint GET status=%d want 403 body=%s", status, body)
	}
	if status, body := callAgent(taintedToken, http.MethodPost, "/api/agent/v1/sidebar/groups", "op-taint", map[string]any{"name": "Denied"}); status != http.StatusForbidden {
		t.Fatalf("external taint POST status=%d want 403 body=%s", status, body)
	}
	if status, body := callAgent(generalBotToken, http.MethodGet, "/api/agent/v1/sidebar", "", nil); status != http.StatusOK {
		t.Fatalf("general agent GET status=%d want 200 body=%s", status, body)
	}
	if status, body := callAgent(generalBotToken, http.MethodPost, "/api/agent/v1/sidebar/groups", "op-gen", map[string]any{"name": "Denied"}); status != http.StatusForbidden {
		t.Fatalf("general agent POST status=%d want 403 body=%s", status, body)
	}

	// 2. Reject nonexistent, cross-account (Bob), and cross-tenant (Carol) Room IDs and Bob's Agent ID.
	for name, payload := range map[string]map[string]any{
		"unknown room":      {"name": "Bad", "room_ids": []string{"room_does_not_exist"}},
		"bob private room":  {"name": "Bad", "room_ids": []string{bobRoomID}},
		"carol tenant room": {"name": "Bad", "room_ids": []string{carolRoomID}},
		"bob private agent": {"name": "Bad", "agent_ids": []string{bobBotActor}},
		"nonexistent agent": {"name": "Bad", "agent_ids": []string{"actor_unknown_bot"}},
	} {
		if status, body := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/groups", "", payload); status != http.StatusNotFound {
			t.Fatalf("case %q status=%d want 404 body=%s", name, status, body)
		}
	}

	// 3. Create custom group mixing Room ID + Agent Actor ID + Agent Management ID + idempotent replay/conflict.
	createPayload := map[string]any{
		"name":      "Daily Life",
		"room_ids":  []string{collabRoomID},
		"agent_ids": []string{lifeBot1Actor, lifeBot2Mgmt},
	}
	status, body := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/groups", "op-create-life-1", createPayload)
	if status != http.StatusOK {
		t.Fatalf("create group status=%d body=%s", status, body)
	}
	var created teamhubagentapi.AgentSidebarOrganizationResponse
	decode(t, body, &created)
	if created.AffectedSectionId == nil || *created.AffectedSectionId == "" {
		t.Fatalf("expected affected_section_id in create response: %+v", created)
	}
	lifeGroupID := *created.AffectedSectionId
	wantRooms := []string{collabRoomID, lifeBot1DirectRoom, lifeBot2DirectRoom}
	if len(created.CustomSections) != 1 || !slices.Equal(created.CustomSections[0].RoomIds, wantRooms) {
		t.Fatalf("custom_sections=%+v want room_ids=%v", created.CustomSections, wantRooms)
	}
	if created.Replayed != nil && *created.Replayed {
		t.Fatal("initial create must not report replayed=true")
	}

	// Replay with same operation_id + same payload returns exact same section without duplicating.
	status, replayBody := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/groups", "op-create-life-1", createPayload)
	if status != http.StatusOK {
		t.Fatalf("replay create status=%d body=%s", status, replayBody)
	}
	var replayed teamhubagentapi.AgentSidebarOrganizationResponse
	decode(t, replayBody, &replayed)
	if replayed.Replayed == nil || !*replayed.Replayed || *replayed.AffectedSectionId != lifeGroupID || len(replayed.CustomSections) != 1 {
		t.Fatalf("unexpected replay response: %+v", replayed)
	}

	// Reusing operation_id with different payload fails with 409 IDEMPOTENCY_CONFLICT.
	if status, conflictBody := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/groups", "op-create-life-1", map[string]any{
		"name": "Different Group",
	}); status != http.StatusConflict {
		t.Fatalf("idempotency conflict status=%d want 409 body=%s", status, conflictBody)
	}

	// Verify Alice's Human public GET /v0/tenants/:tenantId/sidebar-organization sees the exact synced group,
	// while Bob's sidebar remains completely isolated.
	hStatus, _, hBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/sidebar-organization", nil, "")
	if hStatus != http.StatusOK {
		t.Fatalf("alice human GET status=%d body=%s", hStatus, hBody)
	}
	var humanState httpapi.RoomSidebarOrganizationState
	decode(t, hBody, &humanState)
	if len(humanState.Organization.CustomSections) != 1 || humanState.Organization.CustomSections[0].Id != lifeGroupID {
		t.Fatalf("human sidebar did not reflect agent update: %+v", humanState)
	}

	bobStatus, _, bobBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/sidebar-organization", nil, "")
	if bobStatus != http.StatusOK {
		t.Fatalf("bob human GET status=%d body=%s", bobStatus, bobBody)
	}
	var bobState httpapi.RoomSidebarOrganizationState
	decode(t, bobBody, &bobState)
	if len(bobState.Organization.CustomSections) != 0 {
		t.Fatalf("bob sidebar leaked alice groups: %+v", bobState)
	}

	// 4. Rename, sort, collapse, and pin/unpin preserve unrelated sections cleanly.
	if status, body := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/groups/rename", "op-rename-1", map[string]any{
		"group": "Daily Life",
		"name":  "Everyday Life",
	}); status != http.StatusOK {
		t.Fatalf("rename status=%d body=%s", status, body)
	}
	if status, body := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/sort", "op-sort-1", map[string]any{
		"sort_mode": "running-first",
	}); status != http.StatusOK {
		t.Fatalf("sort status=%d body=%s", status, body)
	}
	if status, body := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/collapse", "op-collapse-1", map[string]any{
		"section":   "Everyday Life",
		"collapsed": true,
	}); status != http.StatusOK {
		t.Fatalf("collapse status=%d body=%s", status, body)
	}
	status, pinBody := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/pin", "op-pin-1", map[string]any{
		"agent_ids": []string{lifeBot1Actor},
		"pinned":    true,
	})
	if status != http.StatusOK {
		t.Fatalf("pin status=%d body=%s", status, pinBody)
	}
	var pinnedResp teamhubagentapi.AgentSidebarOrganizationResponse
	decode(t, pinBody, &pinnedResp)
	if len(pinnedResp.PinnedRooms) != 1 || pinnedResp.PinnedRooms[0].RoomId != lifeBot1DirectRoom {
		t.Fatalf("expected lifeBot1DirectRoom pinned, got %+v", pinnedResp.PinnedRooms)
	}
	if pinnedResp.SortMode != teamhubagentapi.AgentSidebarSortModeRunningFirst ||
		len(pinnedResp.CustomSections) != 1 ||
		pinnedResp.CustomSections[0].Name != "Everyday Life" ||
		!pinnedResp.CustomSections[0].Collapsed {
		t.Fatalf("pin clobbered existing organization state: %+v", pinnedResp)
	}

	// 5. Delete group removes ONLY container and collapsed key; every Room stays alive and accessible.
	if status, delBody := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/groups/delete", "op-del-1", map[string]any{
		"group": lifeGroupID,
	}); status != http.StatusOK {
		t.Fatalf("delete group status=%d body=%s", status, delBody)
	}
	for _, rid := range wantRooms {
		roomStatus, _, roomBody := env.request(alice, http.MethodGet, "/v0/rooms/"+rid, nil, "")
		if roomStatus != http.StatusOK {
			t.Fatalf("room %s must remain intact after group deletion: status=%d body=%s", rid, roomStatus, roomBody)
		}
	}

	// 6. Concurrency: 8 parallel group creations serialize via advisory lock and retain ALL 8 groups!
	const parallelGroups = 8
	var wg sync.WaitGroup
	errCh := make(chan error, parallelGroups)
	for i := range parallelGroups {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			code, respBytes := callAgent(anotherMeToken, http.MethodPost, "/api/agent/v1/sidebar/groups", fmt.Sprintf("op-conc-%d", idx), map[string]any{
				"id":   fmt.Sprintf("sec_conc_%d", idx),
				"name": fmt.Sprintf("Concurrent Group %d", idx),
			})
			if code != http.StatusOK {
				errCh <- fmt.Errorf("concurrent create %d failed: status=%d body=%s", idx, code, respBytes)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for writeErr := range errCh {
		t.Fatal(writeErr)
	}

	status, finalBody := callAgent(anotherMeToken, http.MethodGet, "/api/agent/v1/sidebar", "", nil)
	if status != http.StatusOK {
		t.Fatalf("final GET status=%d body=%s", status, finalBody)
	}
	var finalResp teamhubagentapi.AgentSidebarOrganizationResponse
	decode(t, finalBody, &finalResp)
	if len(finalResp.CustomSections) != parallelGroups {
		t.Fatalf("expected all %d concurrent groups preserved, got %d: %+v", parallelGroups, len(finalResp.CustomSections), finalResp.CustomSections)
	}
	if finalResp.SortMode != teamhubagentapi.AgentSidebarSortModeRunningFirst || len(finalResp.PinnedRooms) != 1 {
		t.Fatalf("concurrent writes clobbered sort_mode or pinned_rooms: %+v", finalResp)
	}
}
