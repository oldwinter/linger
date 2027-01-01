package integration_test

import (
	"errors"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestAnotherMeEffectiveOwnerAuthAcrossExternalChannelsVoiceLiveAndPersonalPulse(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice, _, _ := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = "0123456789abcdef0123456789abcdef"
	}))
	ctx := t.Context()
	bob := seedPeerHuman(t, env)

	// Seed a third Human (Charlie) as an unrelated peer and third-party work item creator.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO accounts(id, email, password_hash)
		VALUES ('account_charlie', 'charlie@example.com', $1)
	`, lowCostIntegrationPasswordHash("charlie@example.com", "teamhub-dev-charlie")); err != nil {
		t.Fatalf("seed charlie account: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, account_id)
		VALUES ('actor_acme_charlie', $1, 'human', 'charlie', 'account_charlie')
	`, acmeTenant); err != nil {
		t.Fatalf("seed charlie actor: %v", err)
	}

	var computerID, grantID string
	if err := env.pool.QueryRow(ctx, `
		SELECT computer_id, workspace_grant_id
		FROM agent_registrations
		WHERE agent_management_id = $1
	`, acmeOfficialAgentManagementID).Scan(&computerID, &grantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}

	// Register an online local computer for GetVoiceLiveComputerTarget checks.
	const liveComputerID = "comp_p1_3137_online"
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO local_computers (
			computer_id, display_name, status, owner_tenant_id, owner_actor_id,
			runtime_inventory, workspace_grants, runtime_diagnostics, last_seen_at
		) VALUES (
			$1, 'Effective Owner Test Mac', 'online', $2, 'actor_acme_bob',
			'["codex"]'::jsonb, '[]'::jsonb, '[]'::jsonb, now()
		)
	`, liveComputerID, acmeTenant); err != nil {
		t.Fatalf("insert online local computer: %v", err)
	}

	// 1. Seed Admin Alice provisioning Employee Bob's AnotherMe:
	//    created_by_actor_id = actor_acme_alice,
	//    represented_human_actor_id = actor_acme_bob,
	//    user_artifact_owner_actor_id = actor_acme_bob (set by DB trigger).
	const (
		bobAnotherMeActorID = "actor_bob_am_3137"
		bobAnotherMeMgmtID  = "agent_mgmt_bob_am_3137"
	)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe 3137', 'bob-am-3137')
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
			'actor_acme_alice', 'actor_acme_bob', $3, 'codex-default',
			$4, 'codex', $5, 'sponsor', true, 1
		)
	`, bobAnotherMeActorID, acmeTenant, bobAnotherMeMgmtID, liveComputerID, grantID); err != nil {
		t.Fatalf("insert bob anotherme registration: %v", err)
	}

	var storedOwner string
	if err := env.pool.QueryRow(ctx, `
		SELECT COALESCE(user_artifact_owner_actor_id, '')
		FROM agent_registrations
		WHERE actor_id = $1
	`, bobAnotherMeActorID).Scan(&storedOwner); err != nil || storedOwner != "actor_acme_bob" {
		t.Fatalf("stored user_artifact_owner_actor_id = %q (err=%v), want actor_acme_bob", storedOwner, err)
	}

	// 2. Seed a normal user-owned General Agent (created_by=Bob, user_artifact_owner=NULL,
	//    represented_human=NULL) to verify fallback to created_by_actor_id.
	const (
		bobGeneralActorID = "actor_bob_gen_3137"
		bobGeneralMgmtID  = "agent_mgmt_bob_gen_3137"
	)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob General 3137', 'bob-gen-3137')
	`, bobGeneralActorID, acmeTenant); err != nil {
		t.Fatalf("insert bob general actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
		) VALUES (
			$1, $2, 'general', 'active', 'Bob general specialist',
			'actor_acme_bob', $3, 'codex-default',
			$4, 'codex', $5, 'sponsor', 1
		)
	`, bobGeneralActorID, acmeTenant, bobGeneralMgmtID, liveComputerID, grantID); err != nil {
		t.Fatalf("insert bob general registration: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations
		SET user_artifact_owner_actor_id = NULL
		WHERE actor_id = $1
	`, bobGeneralActorID); err != nil {
		t.Fatalf("clear user_artifact_owner_actor_id on bob general agent: %v", err)
	}

	// 3. Seed a workspace-visible General Agent owned by Alice (non-owner reads, cannot write).
	const (
		wsGeneralActorID = "actor_ws_gen_3137"
		wsGeneralMgmtID  = "agent_mgmt_ws_gen_3137"
	)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Workspace Bot 3137', 'ws-bot-3137')
	`, wsGeneralActorID, acmeTenant); err != nil {
		t.Fatalf("insert workspace general actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
		) VALUES (
			$1, $2, 'general', 'active', 'Shared workspace bot',
			'actor_acme_alice', $3, 'codex-default',
			$4, 'codex', $5, 'workspace', 1
		)
	`, wsGeneralActorID, acmeTenant, wsGeneralMgmtID, computerID, grantID); err != nil {
		t.Fatalf("insert workspace general registration: %v", err)
	}

	// Seed work items created by Charlie and assigned exclusively to Bob's AnotherMe and Bob's General Agent.
	now := time.Now().UTC()
	const (
		wiAnotherMeID = "wi_p1_3137_anotherme"
		wiGeneralID   = "wi_p1_3137_general"
	)
	for idx, wi := range []struct {
		id         string
		number     int64
		title      string
		assigneeID string
	}{
		{wiAnotherMeID, 913701, "Confidential Bob AnotherMe Work Item", bobAnotherMeActorID},
		{wiGeneralID, 913702, "Bob General Specialist Work Item", bobGeneralActorID},
	} {
		ts := now.Add(-time.Duration(idx+1) * time.Minute)
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO public.work_items (
				id, tenant_id, number, kind, title, description, priority, state,
				created_by_actor_id, updated_by_actor_id, created_at, updated_at
			) VALUES (
				$1, $2, $3, 'task', $4, 'Assigned exclusively to agent', 'high', 'open',
				'actor_acme_charlie', 'actor_acme_charlie', $5, $5
			)
		`, wi.id, acmeTenant, wi.number, wi.title, ts); err != nil {
			t.Fatalf("insert work item %s: %v", wi.id, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO public.work_item_assignments (
				work_item_id, tenant_id, actor_id, assigned_by_actor_id
			) VALUES ($1, $2, $3, 'actor_acme_charlie')
		`, wi.id, acmeTenant, wi.assigneeID); err != nil {
			t.Fatalf("insert assignment for %s: %v", wi.id, err)
		}
	}

	queries := store.New(env.pool)

	assertPulseWorkItems := func(t *testing.T, label, ownerActorID, wantID, forbidID string) {
		t.Helper()
		rows, err := queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
			TenantID:     acmeTenant,
			OwnerActorID: ownerActorID,
			LimitRows:    50,
		})
		if err != nil {
			t.Fatalf("[%s] ListRecentOwnerWorkItemsForPulse(%s): %v", label, ownerActorID, err)
		}
		ids := make([]string, 0, len(rows))
		for _, r := range rows {
			ids = append(ids, r.ID)
		}
		if wantID != "" && !slices.Contains(ids, wantID) {
			t.Fatalf("[%s] Pulse work items for %s = %v, missing expected %q", label, ownerActorID, ids, wantID)
		}
		if forbidID != "" && slices.Contains(ids, forbidID) {
			t.Fatalf("[%s] Pulse work items for %s = %v, leaked forbidden %q", label, ownerActorID, ids, forbidID)
		}
	}

	assertAnotherMeQueries := func(t *testing.T, label string) {
		t.Helper()

		// External channels Read: Bob allowed with SponsorActorID=Bob; Alice & Charlie denied.
		readRow, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
			AgentActorID: bobAnotherMeActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_bob",
		})
		if err != nil {
			t.Fatalf("[%s] Bob AuthorizeExternalChannelRead err = %v", label, err)
		}
		if readRow.SponsorActorID != "actor_acme_bob" || readRow.CallerActorID != "actor_acme_bob" {
			t.Fatalf("[%s] Bob AuthorizeExternalChannelRead = %+v, want actor_acme_bob", label, readRow)
		}
		for _, deniedAcct := range []string{"account_alice", "account_charlie"} {
			if _, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
				AgentActorID: bobAnotherMeActorID,
				TenantID:     acmeTenant,
				AccountID:    deniedAcct,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("[%s] %s AuthorizeExternalChannelRead err = %v, want pgx.ErrNoRows", label, deniedAcct, err)
			}
		}

		// External channels Write: Bob allowed with SponsorActorID=Bob; Alice & Charlie denied.
		writeRow, err := queries.AuthorizeExternalChannelWrite(ctx, store.AuthorizeExternalChannelWriteParams{
			AgentActorID: bobAnotherMeActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_bob",
		})
		if err != nil {
			t.Fatalf("[%s] Bob AuthorizeExternalChannelWrite err = %v", label, err)
		}
		if writeRow.SponsorActorID != "actor_acme_bob" || writeRow.CallerActorID != "actor_acme_bob" {
			t.Fatalf("[%s] Bob AuthorizeExternalChannelWrite = %+v, want actor_acme_bob", label, writeRow)
		}
		for _, deniedAcct := range []string{"account_alice", "account_charlie"} {
			if _, err := queries.AuthorizeExternalChannelWrite(ctx, store.AuthorizeExternalChannelWriteParams{
				AgentActorID: bobAnotherMeActorID,
				TenantID:     acmeTenant,
				AccountID:    deniedAcct,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("[%s] %s AuthorizeExternalChannelWrite err = %v, want pgx.ErrNoRows", label, deniedAcct, err)
			}
		}

		// External channel AgentInfo: SponsorActorID must be Bob (never Alice).
		info, err := queries.GetExternalChannelAgentInfo(ctx, store.GetExternalChannelAgentInfoParams{
			AgentActorID: bobAnotherMeActorID,
			TenantID:     acmeTenant,
		})
		if err != nil || info.SponsorActorID != "actor_acme_bob" {
			t.Fatalf("[%s] GetExternalChannelAgentInfo = (%+v, %v), want SponsorActorID=actor_acme_bob", label, info, err)
		}

		// Voice Live Computer Target: Bob allowed, Alice & Charlie denied.
		target, err := queries.GetVoiceLiveComputerTarget(ctx, store.GetVoiceLiveComputerTargetParams{
			AgentActorID: bobAnotherMeActorID,
			TenantID:     acmeTenant,
			HumanActorID: "actor_acme_bob",
		})
		if err != nil || target.AgentManagementID != bobAnotherMeMgmtID || target.ComputerID != liveComputerID {
			t.Fatalf("[%s] Bob GetVoiceLiveComputerTarget = (%+v, %v), want (%s, %s)", label, target, err, bobAnotherMeMgmtID, liveComputerID)
		}
		for _, deniedHuman := range []string{"actor_acme_alice", "actor_acme_charlie"} {
			if _, err := queries.GetVoiceLiveComputerTarget(ctx, store.GetVoiceLiveComputerTargetParams{
				AgentActorID: bobAnotherMeActorID,
				TenantID:     acmeTenant,
				HumanActorID: deniedHuman,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("[%s] %s GetVoiceLiveComputerTarget err = %v, want pgx.ErrNoRows", label, deniedHuman, err)
			}
		}

		// Personal Pulse Work Items: Bob sees Bob's AnotherMe work item; Alice does NOT.
		assertPulseWorkItems(t, label, "actor_acme_bob", wiAnotherMeID, "")
		assertPulseWorkItems(t, label, "actor_acme_alice", "", wiAnotherMeID)
	}

	t.Run("admin-provisioned AnotherMe authorizes Bob and denies provisioning Admin Alice", func(t *testing.T) {
		assertAnotherMeQueries(t, "admin-provisioned")

		// End-to-end HTTP verification on external-askers and external-channels (default_room_id).
		bobPrivateRoom := createPrivateRoom(t, env, bob, "Bob External Room 3137", "bob-ext-room-3137")
		askersPath := "/v0/tenants/" + acmeTenant + "/agents/" + bobAnotherMeActorID + "/external-askers"
		channelsPath := "/v0/tenants/" + acmeTenant + "/agents/" + bobAnotherMeActorID + "/external-channels"

		if code, _, body := env.request(alice, http.MethodGet, askersPath, nil, ""); code != http.StatusNotFound {
			t.Fatalf("Admin Alice GET %s = %d want 404 body=%s", askersPath, code, body)
		}
		if code, _, body := env.request(alice, http.MethodPost, askersPath, map[string]any{
			"provider":         "slack",
			"workspace_id":     "T_ALICE",
			"external_user_id": "U_ALICE_ATTACK",
			"display_name":     "Unauthorized Asker",
		}, ""); code != http.StatusNotFound {
			t.Fatalf("Admin Alice POST %s = %d want 404 body=%s", askersPath, code, body)
		}

		if code, _, body := env.request(bob, http.MethodGet, askersPath, nil, ""); code != http.StatusOK {
			t.Fatalf("Bob GET %s = %d want 200 body=%s", askersPath, code, body)
		}
		if code, _, body := env.request(bob, http.MethodPost, askersPath, map[string]any{
			"provider":         "slack",
			"workspace_id":     "T_BOB",
			"external_user_id": "U_PARTNER",
			"display_name":     "Trusted Partner",
		}, ""); code != http.StatusCreated {
			t.Fatalf("Bob POST %s = %d want 201 body=%s", askersPath, code, body)
		}
		if code, _, body := env.request(bob, http.MethodPost, channelsPath, map[string]any{
			"provider":        "slack",
			"workspace_id":    "T_BOB_BIND",
			"default_room_id": bobPrivateRoom,
		}, ""); code != http.StatusCreated {
			t.Fatalf("Bob POST %s with Bob private default_room_id = %d want 201 body=%s", channelsPath, code, body)
		}
	})

	t.Run("normal non-AnotherMe general agents preserve created_by_actor_id fallback", func(t *testing.T) {
		// Sponsor-scoped general agent with NULL user_artifact_owner_actor_id and NULL represented_human_actor_id.
		readRow, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
			AgentActorID: bobGeneralActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_bob",
		})
		if err != nil || readRow.SponsorActorID != "actor_acme_bob" {
			t.Fatalf("Bob general AuthorizeExternalChannelRead = (%+v, %v), want actor_acme_bob", readRow, err)
		}
		writeRow, err := queries.AuthorizeExternalChannelWrite(ctx, store.AuthorizeExternalChannelWriteParams{
			AgentActorID: bobGeneralActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_bob",
		})
		if err != nil || writeRow.SponsorActorID != "actor_acme_bob" {
			t.Fatalf("Bob general AuthorizeExternalChannelWrite = (%+v, %v), want actor_acme_bob", writeRow, err)
		}
		if _, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
			AgentActorID: bobGeneralActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_alice",
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("non-owner Alice general Read err = %v, want pgx.ErrNoRows", err)
		}
		if _, err := queries.AuthorizeExternalChannelWrite(ctx, store.AuthorizeExternalChannelWriteParams{
			AgentActorID: bobGeneralActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_alice",
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("non-owner Alice general Write err = %v, want pgx.ErrNoRows", err)
		}
		target, err := queries.GetVoiceLiveComputerTarget(ctx, store.GetVoiceLiveComputerTargetParams{
			AgentActorID: bobGeneralActorID,
			TenantID:     acmeTenant,
			HumanActorID: "actor_acme_bob",
		})
		if err != nil || target.AgentManagementID != bobGeneralMgmtID {
			t.Fatalf("Bob general GetVoiceLiveComputerTarget = (%+v, %v), want %s", target, err, bobGeneralMgmtID)
		}
		if _, err := queries.GetVoiceLiveComputerTarget(ctx, store.GetVoiceLiveComputerTargetParams{
			AgentActorID: bobGeneralActorID,
			TenantID:     acmeTenant,
			HumanActorID: "actor_acme_alice",
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("non-owner Alice general GetVoiceLiveComputerTarget err = %v, want pgx.ErrNoRows", err)
		}
		assertPulseWorkItems(t, "general-agent", "actor_acme_bob", wiGeneralID, "")
		assertPulseWorkItems(t, "general-agent", "actor_acme_alice", "", wiGeneralID)

		// Workspace-scoped general agent: peer Bob can read (200) but cannot write (403).
		if _, err := queries.AuthorizeExternalChannelRead(ctx, store.AuthorizeExternalChannelReadParams{
			AgentActorID: wsGeneralActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_bob",
		}); err != nil {
			t.Fatalf("peer Bob workspace general Read err = %v, want nil", err)
		}
		if _, err := queries.AuthorizeExternalChannelWrite(ctx, store.AuthorizeExternalChannelWriteParams{
			AgentActorID: wsGeneralActorID,
			TenantID:     acmeTenant,
			AccountID:    "account_bob",
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("peer Bob workspace general Write err = %v, want pgx.ErrNoRows", err)
		}
		wsAskersPath := "/v0/tenants/" + acmeTenant + "/agents/" + wsGeneralActorID + "/external-askers"
		if code, _, body := env.request(bob, http.MethodPost, wsAskersPath, map[string]any{
			"provider":         "slack",
			"workspace_id":     "T_WS",
			"external_user_id": "U_WS_DENIED",
		}, ""); code != http.StatusForbidden {
			t.Fatalf("peer Bob POST workspace general %s = %d want 403 body=%s", wsAskersPath, code, body)
		}
	})

	t.Run("intermediate fallback with null user_artifact_owner resolves to represented_human Bob", func(t *testing.T) {
		// Temporarily disable the owner-sync trigger in this isolated test DB so we can
		// exercise the SQL COALESCE fallback (NULL, represented_human=Bob, created_by=Alice).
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
			t.Fatalf("null user_artifact_owner_actor_id on bob anotherme: %v", err)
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

		assertAnotherMeQueries(t, "fallback-represented-human")
	})
}
