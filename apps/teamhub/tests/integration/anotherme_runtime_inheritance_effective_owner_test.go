package integration_test

import (
	"errors"
	"net/http"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestAnotherMeRuntimeInheritanceAndRegistryEffectiveOwner(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice, _, _ := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = "0123456789abcdef0123456789abcdef"
	}))
	ctx := t.Context()
	bob := seedPeerHuman(t, env)

	const (
		bobComputerID       = "comp_bob_r2_3137"
		bobGrantID          = "grant_bob_r2_3137"
		bobAnotherMeActorID = "actor_bob_am_r2_3137"
		bobAnotherMeMgmtID  = "agent_mgmt_bob_am_r2_3137"
		bobGeneralActorID   = "actor_bob_gen_r2_3137"
		bobGeneralMgmtID    = "agent_mgmt_bob_gen_r2_3137"
	)

	// Register Bob's online Local Computer with a writable workspace grant and ready codex runtime.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO local_computers (
			computer_id, display_name, status, owner_tenant_id, owner_actor_id,
			runtime_inventory, workspace_grants, runtime_diagnostics, last_seen_at
		) VALUES (
			$1, 'Bob Mac R2', 'online', $2, 'actor_acme_bob',
			'["codex"]'::jsonb,
			jsonb_build_array(jsonb_build_object(
				'grant_id', $3::text,
				'tenant_id', $2::text,
				'scope', 'owner',
				'label', 'Bob Workspace',
				'mode', 'workspace-write'
			)),
			jsonb_build_array(jsonb_build_object(
				'type', 'codex',
				'status', 'ready',
				'protocol', 'app-server',
				'checked_at', to_jsonb(now()),
				'models', jsonb_build_array(jsonb_build_object(
					'id', 'gpt-5.4',
					'label', 'GPT-5.4',
					'is_default', true,
					'allowed_reasoning_effort', jsonb_build_array('low', 'medium', 'high'),
					'default_reasoning_effort', 'high'
				))
			)),
			now()
		)
	`, bobComputerID, acmeTenant, bobGrantID); err != nil {
		t.Fatalf("insert Bob local computer: %v", err)
	}

	// Seed Admin Alice provisioning Bob's AnotherMe on Bob's Local Computer:
	// created_by_actor_id = actor_acme_alice,
	// represented_human_actor_id = actor_acme_bob,
	// user_artifact_owner_actor_id = actor_acme_bob (set by DB trigger).
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe R2', 'bob-am-r2-3137')
	`, bobAnotherMeActorID, acmeTenant); err != nil {
		t.Fatalf("insert bob anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, represented_human_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope,
			receives_all_messages, assignment_revision
		) VALUES (
			$1, $2, 'anotherme', 'active', 'Represent Bob safely',
			'actor_acme_alice', 'actor_acme_bob', $3, 'gpt-5.4',
			$4, 'codex', $5, 'sponsor', true, 1
		)
	`, bobAnotherMeActorID, acmeTenant, bobAnotherMeMgmtID, bobComputerID, bobGrantID); err != nil {
		t.Fatalf("insert bob anotherme registration: %v", err)
	}

	// Seed Bob's normal General Agent with NULL user_artifact_owner_actor_id and NULL represented_human_actor_id.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob Normal General R2', 'bob-gen-r2-3137')
	`, bobGeneralActorID, acmeTenant); err != nil {
		t.Fatalf("insert bob general actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope,
			follows_another_me_runtime, assignment_revision
		) VALUES (
			$1, $2, 'general', 'active', 'Normal user-created general helper',
			'actor_acme_bob', $3, 'gpt-5.4',
			$4, 'codex', $5, 'sponsor', false, 1
		)
	`, bobGeneralActorID, acmeTenant, bobGeneralMgmtID, bobComputerID, bobGrantID); err != nil {
		t.Fatalf("insert bob general registration: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations
		SET user_artifact_owner_actor_id = NULL
		WHERE actor_id = $1
	`, bobGeneralActorID); err != nil {
		t.Fatalf("null user_artifact_owner_actor_id on general agent: %v", err)
	}

	queries := store.New(env.pool)

	assertInheritanceAndRegistryQueries := func(t *testing.T, label string) {
		t.Helper()

		// 1. ResolveInheritedAgentRuntimeInTx with initiating caller = Bob's AnotherMe.
		res, err := agentregistry.ResolveInheritedAgentRuntimeInTx(
			ctx, queries, acmeTenant, "actor_acme_bob", bobAnotherMeActorID, agentregistry.RuntimeOverride{},
		)
		if err != nil {
			t.Fatalf("[%s] Bob ResolveInheritedAgentRuntimeInTx err = %v", label, err)
		}
		if res.Source != agentregistry.RuntimeInheritanceSourceAnotherMe || !res.FollowsAnotherMeRuntime ||
			res.Runtime.Model != "gpt-5.4" || *res.Runtime.Placement.ComputerId != bobComputerID ||
			*res.Runtime.Placement.WorkspaceGrantId != bobGrantID {
			t.Fatalf("[%s] unexpected Bob runtime inheritance: %+v", label, res)
		}
		if _, err := agentregistry.ResolveInheritedAgentRuntimeInTx(
			ctx, queries, acmeTenant, "actor_acme_alice", bobAnotherMeActorID, agentregistry.RuntimeOverride{},
		); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
			t.Fatalf("[%s] Admin Alice ResolveInheritedAgentRuntimeInTx on Bob AnotherMe err = %v, want ErrAgentSponsorRequired", label, err)
		}

		// 2. Direct Human creation (callerActorID == ""): GetSponsorAnotherMeRuntimeSource matches Bob, never Alice.
		amRow, err := queries.GetSponsorAnotherMeRuntimeSource(ctx, store.GetSponsorAnotherMeRuntimeSourceParams{
			TenantID:       acmeTenant,
			SponsorActorID: "actor_acme_bob",
		})
		if err != nil || amRow.ActorID != bobAnotherMeActorID {
			t.Fatalf("[%s] Bob GetSponsorAnotherMeRuntimeSource = (%+v, %v), want %s", label, amRow, err, bobAnotherMeActorID)
		}
		if _, err := queries.GetSponsorAnotherMeRuntimeSource(ctx, store.GetSponsorAnotherMeRuntimeSourceParams{
			TenantID:       acmeTenant,
			SponsorActorID: "actor_acme_alice",
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("[%s] Admin Alice GetSponsorAnotherMeRuntimeSource err = %v, want pgx.ErrNoRows", label, err)
		}

		directBob, err := agentregistry.ResolveInheritedAgentRuntimeInTx(
			ctx, queries, acmeTenant, "actor_acme_bob", "", agentregistry.RuntimeOverride{},
		)
		if err != nil || directBob.Source != agentregistry.RuntimeInheritanceSourceAnotherMe || *directBob.Runtime.Placement.ComputerId != bobComputerID {
			t.Fatalf("[%s] Bob direct ResolveInheritedAgentRuntimeInTx = (%+v, %v)", label, directBob, err)
		}

		// 3. Computer placement & model status queries resolve Bob's AnotherMe for Bob, not Alice.
		statuses, err := queries.ListComputerAgentModelStatuses(ctx, store.ListComputerAgentModelStatusesParams{
			TenantID:     acmeTenant,
			OwnerActorID: "actor_acme_bob",
			ComputerID:   bobComputerID,
		})
		if err != nil {
			t.Fatalf("[%s] Bob ListComputerAgentModelStatuses err = %v", label, err)
		}
		sawBobAM := false
		for _, st := range statuses {
			if st.ActorID == bobAnotherMeActorID {
				sawBobAM = true
			}
		}
		if !sawBobAM {
			t.Fatalf("[%s] Bob ListComputerAgentModelStatuses omitted %s: %+v", label, bobAnotherMeActorID, statuses)
		}
		aliceStatuses, err := queries.ListComputerAgentModelStatuses(ctx, store.ListComputerAgentModelStatusesParams{
			TenantID:     acmeTenant,
			OwnerActorID: "actor_acme_alice",
			ComputerID:   bobComputerID,
		})
		if err != nil {
			t.Fatalf("[%s] Alice ListComputerAgentModelStatuses err = %v", label, err)
		}
		for _, st := range aliceStatuses {
			if st.ActorID == bobAnotherMeActorID {
				t.Fatalf("[%s] Alice ListComputerAgentModelStatuses leaked Bob AnotherMe: %+v", label, st)
			}
		}

		placements, err := queries.ListAgentRunnerPlacementsOnComputer(ctx, bobComputerID)
		if err != nil {
			t.Fatalf("[%s] ListAgentRunnerPlacementsOnComputer err = %v", label, err)
		}
		sawPlacement := false
		for _, p := range placements {
			if p.ActorID == bobAnotherMeActorID {
				sawPlacement = true
			}
		}
		if !sawPlacement {
			t.Fatalf("[%s] ListAgentRunnerPlacementsOnComputer omitted Bob AnotherMe: %+v", label, placements)
		}

		compPlacement, err := queries.GetAgentLocalComputerPlacement(ctx, store.GetAgentLocalComputerPlacementParams{
			ActorID:  bobAnotherMeActorID,
			TenantID: acmeTenant,
		})
		if err != nil || compPlacement.ComputerID != bobComputerID || compPlacement.OwnerActorID != "actor_acme_bob" {
			t.Fatalf("[%s] GetAgentLocalComputerPlacement = (%+v, %v), want (%s, actor_acme_bob)", label, compPlacement, err, bobComputerID)
		}
	}

	t.Run("admin-provisioned AnotherMe succeeds for Bob and denies Admin Alice across inheritance and HTTP mutations", func(t *testing.T) {
		assertInheritanceAndRegistryQueries(t, "admin-provisioned")

		// End-to-end HTTP checks on Bob's Admin-provisioned AnotherMe:
		// Bob can rename his AnotherMe (PATCH /v0/tenants/:t/agents/:a) and edit its background card;
		// Admin Alice gets 403 Forbidden on both.
		agentPath := "/v0/tenants/" + acmeTenant + "/agents/" + bobAnotherMeActorID
		bgPath := agentPath + "/background-card"

		if code, _, body := env.request(alice, http.MethodPatch, agentPath, map[string]any{
			"name":                            "Alice Hijacked Name",
			"expected_configuration_revision": 1,
		}, ""); code != http.StatusForbidden {
			t.Fatalf("Admin Alice PATCH %s = %d want 403 body=%s", agentPath, code, body)
		}
		if code, _, body := env.request(bob, http.MethodPatch, agentPath, map[string]any{
			"name":                            "Bob Renamed AnotherMe",
			"expected_configuration_revision": 1,
		}, ""); code != http.StatusOK {
			t.Fatalf("Bob PATCH %s = %d want 200 body=%s", agentPath, code, body)
		}

		if code, _, body := env.request(alice, http.MethodPut, bgPath, map[string]any{
			"content":            "Injected by Admin Alice",
			"expected_source_id": "",
		}, ""); code != http.StatusForbidden {
			t.Fatalf("Admin Alice PUT %s = %d want 403 body=%s", bgPath, code, body)
		}
		if code, _, body := env.request(bob, http.MethodPut, bgPath, map[string]any{
			"content":            "Bob personal background note",
			"expected_source_id": "",
		}, ""); code != http.StatusOK {
			t.Fatalf("Bob PUT %s = %d want 200 body=%s", bgPath, code, body)
		}

		// Bob creates a General Agent via HTTP inheriting runtime from his Admin-provisioned AnotherMe.
		agentsCreatePath := "/v0/tenants/" + acmeTenant + "/agents"
		if code, _, body := env.request(bob, http.MethodPost, agentsCreatePath, map[string]any{
			"name":         "Bob Inherited Helper",
			"instructions": "Help Bob organize daily engineering work.",
		}, "bob-create-inherited-r2"); code != http.StatusCreated {
			t.Fatalf("Bob POST %s (inheriting Admin-provisioned AnotherMe runtime) = %d want 201 body=%s", agentsCreatePath, code, body)
		}
	})

	t.Run("normal non-AnotherMe general agent preserves created_by_actor_id fallback", func(t *testing.T) {
		res, err := agentregistry.ResolveInheritedAgentRuntimeInTx(
			ctx, queries, acmeTenant, "actor_acme_bob", bobGeneralActorID, agentregistry.RuntimeOverride{},
		)
		if err != nil {
			t.Fatalf("Bob normal general ResolveInheritedAgentRuntimeInTx err = %v", err)
		}
		if res.Source != agentregistry.RuntimeInheritanceSourceInitiatingAgent || res.FollowsAnotherMeRuntime ||
			*res.Runtime.Placement.ComputerId != bobComputerID {
			t.Fatalf("unexpected normal general inherited runtime: %+v", res)
		}
		if _, err := agentregistry.ResolveInheritedAgentRuntimeInTx(
			ctx, queries, acmeTenant, "actor_acme_alice", bobGeneralActorID, agentregistry.RuntimeOverride{},
		); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
			t.Fatalf("non-owner Alice on Bob general agent err = %v, want ErrAgentSponsorRequired", err)
		}
		genPath := "/v0/tenants/" + acmeTenant + "/agents/" + bobGeneralActorID
		if code, _, body := env.request(alice, http.MethodPatch, genPath, map[string]any{
			"name":                            "Alice Tamper General",
			"expected_configuration_revision": 1,
		}, ""); code != http.StatusForbidden {
			t.Fatalf("non-owner Alice PATCH %s = %d want 403 body=%s", genPath, code, body)
		}
		if code, _, body := env.request(bob, http.MethodPatch, genPath, map[string]any{
			"name":                            "Bob Renamed General",
			"expected_configuration_revision": 1,
		}, ""); code != http.StatusOK {
			t.Fatalf("owner Bob PATCH %s = %d want 200 body=%s", genPath, code, body)
		}
	})

	t.Run("intermediate fallback with null user_artifact_owner resolves to represented_human Bob", func(t *testing.T) {
		if _, err := env.pool.Exec(ctx, `ALTER TABLE agent_registrations DISABLE TRIGGER agent_registration_user_artifact_owner_initialize`); err != nil {
			t.Fatalf("disable owner trigger: %v", err)
		}
		t.Cleanup(func() {
			_, _ = env.pool.Exec(t.Context(), `ALTER TABLE agent_registrations ENABLE TRIGGER agent_registration_user_artifact_owner_initialize`)
		})
		if _, err := env.pool.Exec(ctx, `
			UPDATE agent_registrations
			SET user_artifact_owner_actor_id = NULL
			WHERE actor_id = $1
		`, bobAnotherMeActorID); err != nil {
			t.Fatalf("null user_artifact_owner_actor_id: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `ALTER TABLE agent_registrations ENABLE TRIGGER agent_registration_user_artifact_owner_initialize`); err != nil {
			t.Fatalf("re-enable owner trigger: %v", err)
		}

		var ownerIsNull bool
		if err := env.pool.QueryRow(ctx, `
			SELECT user_artifact_owner_actor_id IS NULL
			FROM agent_registrations
			WHERE actor_id = $1
		`, bobAnotherMeActorID).Scan(&ownerIsNull); err != nil || !ownerIsNull {
			t.Fatalf("expected user_artifact_owner_actor_id IS NULL, got %v (err=%v)", ownerIsNull, err)
		}

		assertInheritanceAndRegistryQueries(t, "fallback-represented-human")

		// Verify CreateSponsorAgent end-to-end with Bob's AnotherMe as callerActorID
		// even when user_artifact_owner_actor_id is NULL (represented_human fallback).
		name := "Bob Voice Helper Fallback"
		instructions := "Summarize Bob's daily notes safely."
		created, err := agentregistry.New(env.pool, nil, nil, nil, nil).CreateSponsorAgent(
			ctx, "account_bob", acmeTenant, bobAnotherMeActorID,
			agentregistry.AgentProfileChange{Name: &name, Instructions: &instructions},
			"bob-fallback-create-sponsor-agent",
		)
		if err != nil || created == "" {
			t.Fatalf("Bob CreateSponsorAgent (fallback AnotherMe) = (%q, %v), want created actor ID", created, err)
		}
		// Admin Alice calling CreateSponsorAgent with Bob's AnotherMe must fail with ErrAgentSponsorRequired.
		if _, err := agentregistry.New(env.pool, nil, nil, nil, nil).CreateSponsorAgent(
			ctx, "account_alice", acmeTenant, bobAnotherMeActorID,
			agentregistry.AgentProfileChange{Name: &name, Instructions: &instructions},
			"alice-denied-create-sponsor-agent",
		); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
			t.Fatalf("Admin Alice CreateSponsorAgent with Bob AnotherMe err = %v, want ErrAgentSponsorRequired", err)
		}
		// Keep httpapi imported cleanly by asserting the created agent's type is general.
		var createdType string
		if err := env.pool.QueryRow(ctx, `SELECT agent_type FROM agent_registrations WHERE actor_id=$1`, created).Scan(&createdType); err != nil || createdType != string(httpapi.CreatableAgentTypeGeneral) {
			t.Fatalf("created agent_type = %q (err=%v), want general", createdType, err)
		}
	})
}
