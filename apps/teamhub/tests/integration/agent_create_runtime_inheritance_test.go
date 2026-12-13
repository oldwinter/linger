package integration_test

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func piDefaultAndAntigravityDiagnostics() []map[string]any {
	return []map[string]any{
		{
			"type": "pi", "status": "ready", "protocol": "pi-rpc", "checked_at": time.Now().UTC(), "preferred": true,
			"models": []map[string]any{
				{
					"id":                       "localmodels-lib-spark-x2.6-4b",
					"label":                    "Spark X2.6 4B",
					"is_default":               true,
					"allowed_reasoning_effort": []string{"none", "low"},
					"default_reasoning_effort": "low",
				},
			},
		},
		{
			"type": "antigravity", "status": "ready", "protocol": "acp", "checked_at": time.Now().UTC(),
			"models": []map[string]any{
				{
					"id":                       "gemini-4-neon",
					"label":                    "Gemini 4 Neon",
					"is_default":               true,
					"allowed_reasoning_effort": []string{"low", "medium", "high", "xhigh"},
					"default_reasoning_effort": "high",
				},
				{
					"id":                       "gemini-4-pro",
					"label":                    "Gemini 4 Pro",
					"allowed_reasoning_effort": []string{"low", "medium", "high"},
					"default_reasoning_effort": "medium",
				},
			},
		},
		{
			"type": "codex", "status": "ready", "protocol": "app-server", "checked_at": time.Now().UTC(),
			"models": []map[string]any{
				{
					"id":                       "openai/gpt-5.4",
					"label":                    "GPT-5.4",
					"is_default":               true,
					"allowed_reasoning_effort": []string{"low", "medium", "high"},
					"default_reasoning_effort": "medium",
				},
			},
		},
	}
}

type agentCreateWithRuntimeResult struct {
	Status        string `json:"status"`
	ActorID       string `json:"actor_id"`
	RoomID        string `json:"room_id"`
	MessageID     string `json:"message_id"`
	InteractionID string `json:"interaction_id"`
	Runtime       *struct {
		RuntimeType     string `json:"runtime_type"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoning_effort"`
	} `json:"runtime"`
}

// End-to-end verification of the General Agent creation runtime inheritance
// chain:
//  1. Explicit runtime/model/reasoning_effort always wins.
//  2. Independent initiating Agent passes its own runtime/model/effort to new Agents.
//  3. Initiating Agent following default (follows_another_me_runtime=true) falls
//     back to Sponsor's live Another Me (Linger), even if the follower row lagged.
//  4. Human direct creation omitting runtime inherits Sponsor's Another Me (Linger).
//  5. Approval-delayed creation via confirmation card inherits initiating Agent / Linger.
func TestAgentCreateRuntimeInheritancePriorityChain(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentProfileMcpEnv(t, &recordingAgentManagement{}, starting(app.JobQueue))
	anotherMeID, computerID := connectAnotherMeComputerWithDiagnostics(
		t, env, acmeTenant, "actor_acme_alice", piDefaultAndAntigravityDiagnostics(),
	)

	// Confirm computer default provisioned Another Me onto preferred "pi" first,
	// then switch Another Me (Linger) to antigravity / gemini-4-neon / xhigh
	// while the Computer's preferred runtime remains local Pi.
	status, _, body := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeID, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model": "gemini-4-neon", "reasoning_effort": "xhigh",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "antigravity", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("switch Another Me to antigravity status=%d body=%s", status, body)
	}

	// (3) Human direct creation via POST /v0/tenants/{tenantId}/agents omitting
	// runtime inherits Sponsor's Another Me (antigravity / gemini-4-neon / xhigh).
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "Human Inherited Bot",
		"instructions": "Help with architecture reviews.",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("Human create omitting runtime status=%d body=%s", status, body)
	}
	var humanInherited tenantAgentUpdateView
	decode(t, body, &humanInherited)
	humanRow := readAgentRuntimeRow(t, env, humanInherited.Actor.ID)
	if humanRow.RuntimeType != "antigravity" || humanRow.Model != "gemini-4-neon" || humanRow.Effort != "xhigh" ||
		humanRow.ComputerID != computerID || humanRow.WorkspaceGrantID != anotherMeFixtureGrant || !humanRow.FollowsAnotherMeRuntime {
		t.Fatalf("Human omitted-runtime Bot did not inherit Another Me: %+v", humanRow)
	}

	// (3b) Human direct creation with partial runtime (model override only, as
	// sent by Mobile) inherits placement & runtime_type from Another Me while
	// honoring explicit model and resolving its default effort.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "Human Partial Override Bot",
		"instructions": "Use Gemini 4 Pro.",
		"runtime": map[string]any{
			"model": "gemini-4-pro",
		},
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("Human partial runtime create status=%d body=%s", status, body)
	}
	var humanPartial tenantAgentUpdateView
	decode(t, body, &humanPartial)
	partialRow := readAgentRuntimeRow(t, env, humanPartial.Actor.ID)
	if partialRow.RuntimeType != "antigravity" || partialRow.Model != "gemini-4-pro" || partialRow.Effort != "medium" || partialRow.FollowsAnotherMeRuntime {
		t.Fatalf("Human partial override Bot unexpected row: %+v", partialRow)
	}

	// (5) Explicit full runtime on Human API is never overwritten by Another Me.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "Control Center",
		"instructions": "Coordinate specialist Bots.",
		"runtime": map[string]any{
			"model": "openai/gpt-5.4", "reasoning_effort": "low",
			"placement": map[string]any{
				"type": "local", "computer_id": computerID, "runtime_type": "codex", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("explicit codex Bot create status=%d body=%s", status, body)
	}
	var controlCenter tenantAgentUpdateView
	decode(t, body, &controlCenter)
	ccRow := readAgentRuntimeRow(t, env, controlCenter.Actor.ID)
	if ccRow.RuntimeType != "codex" || ccRow.Model != "openai/gpt-5.4" || ccRow.Effort != "low" || ccRow.FollowsAnotherMeRuntime {
		t.Fatalf("Control Center explicit runtime mismatch: %+v", ccRow)
	}

	// (1) Agent-initiated creation by independent Control Center (codex / gpt-5.4 / low)
	// inherits Control Center's runtime (not Another Me's antigravity, and not Computer's pi).
	sharedRoomID := createPrivateRoom(t, env, alice, "Architecture Room", "inherit-room-shared")
	if status, memberBody := putRoomMember(t, env, alice, sharedRoomID, controlCenter.Actor.ID, "member"); status != http.StatusOK {
		t.Fatalf("add Control Center to room status=%d body=%s", status, memberBody)
	}
	ccIssued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), controlCenter.AgentManagementID, "control center CLI")
	if err != nil {
		t.Fatal(err)
	}
	ccAgent := agentCommandCaller{t: t, env: env, token: ccIssued.AccessToken}
	status, body = ccAgent.in("room", sharedRoomID).post("agents", map[string]any{
		"invocation_id": agentInvocation("cc-create-specialist"),
		"name":          "Codex Specialist",
		"prompt":        "Execute specialist coding work.",
	})
	if status != http.StatusOK {
		t.Fatalf("Control Center agent create status=%d body=%s", status, body)
	}
	var ccCreated agentCreateWithRuntimeResult
	decode(t, body, &ccCreated)
	if ccCreated.Status != "applied" || ccCreated.ActorID == "" || ccCreated.Runtime == nil ||
		ccCreated.Runtime.RuntimeType != "codex" || ccCreated.Runtime.Model != "openai/gpt-5.4" || ccCreated.Runtime.ReasoningEffort != "low" {
		t.Fatalf("unexpected Control Center create response: %+v (%s)", ccCreated, body)
	}
	ccChildRow := readAgentRuntimeRow(t, env, ccCreated.ActorID)
	if ccChildRow.RuntimeType != "codex" || ccChildRow.Model != "openai/gpt-5.4" || ccChildRow.Effort != "low" || ccChildRow.FollowsAnotherMeRuntime {
		t.Fatalf("Codex Specialist did not inherit Control Center runtime: %+v", ccChildRow)
	}

	// (5b) Agent-initiated creation with explicit runtime/model/effort overrides wins over caller.
	status, body = ccAgent.in("room", sharedRoomID).post("agents", map[string]any{
		"invocation_id":    agentInvocation("cc-create-explicit-ag"),
		"name":             "Explicit AG Specialist",
		"prompt":           "Run on Antigravity explicitly.",
		"runtime_type":     "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "high",
	})
	if status != http.StatusOK {
		t.Fatalf("explicit agent create status=%d body=%s", status, body)
	}
	var explicitCreated agentCreateWithRuntimeResult
	decode(t, body, &explicitCreated)
	if explicitCreated.Runtime == nil || explicitCreated.Runtime.RuntimeType != "antigravity" ||
		explicitCreated.Runtime.Model != "gemini-4-neon" || explicitCreated.Runtime.ReasoningEffort != "high" {
		t.Fatalf("unexpected explicit agent create response: %+v", explicitCreated)
	}
	explicitRow := readAgentRuntimeRow(t, env, explicitCreated.ActorID)
	if explicitRow.RuntimeType != "antigravity" || explicitRow.Model != "gemini-4-neon" || explicitRow.Effort != "high" || explicitRow.FollowsAnotherMeRuntime {
		t.Fatalf("explicit agent row mismatch: %+v", explicitRow)
	}

	// (5c) Agent-initiated creation with runtime_type only switches model to target runtime's default.
	status, body = ccAgent.in("room", sharedRoomID).post("agents", map[string]any{
		"invocation_id": agentInvocation("cc-create-runtime-only"),
		"name":          "Runtime Only Specialist",
		"prompt":        "Run on Antigravity default model.",
		"runtime_type":  "antigravity",
	})
	if status != http.StatusOK {
		t.Fatalf("runtime-only agent create status=%d body=%s", status, body)
	}
	var rtOnlyCreated agentCreateWithRuntimeResult
	decode(t, body, &rtOnlyCreated)
	rtOnlyRow := readAgentRuntimeRow(t, env, rtOnlyCreated.ActorID)
	if rtOnlyRow.RuntimeType != "antigravity" || rtOnlyRow.Model != "gemini-4-neon" || rtOnlyRow.Effort != "high" {
		t.Fatalf("runtime-only agent row did not map default model/effort: %+v", rtOnlyRow)
	}

	// Invalid explicit reasoning_effort fails cleanly with 400 invalid_request.
	status, body = ccAgent.in("room", sharedRoomID).post("agents", map[string]any{
		"invocation_id":    agentInvocation("cc-create-invalid-effort"),
		"name":             "Invalid Effort Bot",
		"prompt":           "Should fail validation.",
		"reasoning_effort": "bad effort!",
	})
	if status != http.StatusBadRequest || !containsJSONText(body, "invalid_request") {
		t.Fatalf("invalid reasoning_effort status=%d body=%s", status, body)
	}

	// (2) Initiating Bot that follows Another Me (follows_another_me_runtime=true)
	// whose own DB row temporarily lagged on old local Pi inherits Sponsor's live
	// Another Me (antigravity / gemini-4-neon / xhigh), NOT stale Pi.
	followerID := findSponsorAgentIDByName(t, env, "Research Analyst")
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET local_runtime_type='pi', runtime_model='localmodels-lib-spark-x2.6-4b',
		    runtime_reasoning_effort='low', follows_another_me_runtime=true
		WHERE actor_id=$1 AND tenant_id=$2
	`, followerID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if status, memberBody := putRoomMember(t, env, alice, sharedRoomID, followerID, "member"); status != http.StatusOK {
		t.Fatalf("add follower to room status=%d body=%s", status, memberBody)
	}
	followerMgmtID := readAgentRuntimeRow(t, env, followerID).AgentManagementID
	followerIssued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), followerMgmtID, "follower CLI")
	if err != nil {
		t.Fatal(err)
	}
	followerAgent := agentCommandCaller{t: t, env: env, token: followerIssued.AccessToken}
	status, body = followerAgent.in("room", sharedRoomID).post("agents", map[string]any{
		"invocation_id": agentInvocation("follower-create-inherits-linger"),
		"name":          "Follower Spawned Bot",
		"prompt":        "Inherit live Linger runtime.",
	})
	if status != http.StatusOK {
		t.Fatalf("follower agent create status=%d body=%s", status, body)
	}
	var followerCreated agentCreateWithRuntimeResult
	decode(t, body, &followerCreated)
	followerChildRow := readAgentRuntimeRow(t, env, followerCreated.ActorID)
	if followerChildRow.RuntimeType != "antigravity" || followerChildRow.Model != "gemini-4-neon" || followerChildRow.Effort != "xhigh" || !followerChildRow.FollowsAnotherMeRuntime {
		t.Fatalf("follower-spawned Bot did not fall back to live Another Me: %+v", followerChildRow)
	}

	// (6) Approval-delayed creation via confirmation card (Room without Sponsor)
	// inherits initiating Agent's effective runtime (and preserves explicit overrides
	// when provided).
	status, _, directBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": controlCenter.Actor.ID,
	}, "")
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("open Control Center direct room status=%d body=%s", status, directBody)
	}
	elsewhereRoomID := createPrivateRoom(t, env, alice, "Sponsor Absent Room", "inherit-room-elsewhere")
	if status, memberBody := putRoomMember(t, env, alice, elsewhereRoomID, controlCenter.Actor.ID, "member"); status != http.StatusOK {
		t.Fatalf("add Control Center to elsewhere room status=%d body=%s", status, memberBody)
	}
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE room_id=$1 AND actor_id='actor_acme_alice'`, elsewhereRoomID); err != nil {
		t.Fatal(err)
	}

	// (6a) Approval-delayed creation with zero runtime flags inherits initiating Bot.
	status, body = ccAgent.in("room", elsewhereRoomID).post("agents", map[string]any{
		"invocation_id": agentInvocation("delayed-inherit-cc"),
		"name":          "Delayed Inherited Bot",
		"prompt":        "Created after approval.",
	})
	if status != http.StatusOK {
		t.Fatalf("delayed create status=%d body=%s", status, body)
	}
	var delayedPending agentChangeResult
	decode(t, body, &delayedPending)
	if delayedPending.Status != "confirmation_pending" {
		t.Fatalf("expected confirmation_pending, got %+v", delayedPending)
	}
	decideAgentChange(t, env, alice, delayedPending, map[string]any{"decision": "approve"}, "succeeded")
	delayedID := findSponsorAgentIDByName(t, env, "Delayed Inherited Bot")
	delayedRow := readAgentRuntimeRow(t, env, delayedID)
	if delayedRow.RuntimeType != "codex" || delayedRow.Model != "openai/gpt-5.4" || delayedRow.Effort != "low" || delayedRow.FollowsAnotherMeRuntime {
		t.Fatalf("approval-delayed Bot did not inherit Control Center runtime: %+v", delayedRow)
	}

	// (6b) Approval-delayed creation with explicit runtime overrides applies them on approval.
	status, body = ccAgent.in("room", elsewhereRoomID).post("agents", map[string]any{
		"invocation_id":    agentInvocation("delayed-explicit-ag"),
		"name":             "Delayed Explicit Bot",
		"prompt":           "Created after approval with explicit Antigravity.",
		"runtime_type":     "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "xhigh",
	})
	if status != http.StatusOK {
		t.Fatalf("delayed explicit create status=%d body=%s", status, body)
	}
	var delayedExplicitPending agentChangeResult
	decode(t, body, &delayedExplicitPending)
	if delayedExplicitPending.Status != "confirmation_pending" {
		t.Fatalf("expected confirmation_pending, got %+v", delayedExplicitPending)
	}
	decideAgentChange(t, env, alice, delayedExplicitPending, map[string]any{"decision": "approve"}, "succeeded")
	delayedExplicitID := findSponsorAgentIDByName(t, env, "Delayed Explicit Bot")
	delayedExplicitRow := readAgentRuntimeRow(t, env, delayedExplicitID)
	if delayedExplicitRow.RuntimeType != "antigravity" || delayedExplicitRow.Model != "gemini-4-neon" || delayedExplicitRow.Effort != "xhigh" || delayedExplicitRow.FollowsAnotherMeRuntime {
		t.Fatalf("approval-delayed explicit Bot mismatch: %+v", delayedExplicitRow)
	}

	// Ensure no BYOK credential or secret fields leak in created Agent responses.
	if containsJSONText(body, "api_key") || containsJSONText(body, "apiKey") || containsJSONText(body, "secret") {
		t.Fatalf("unexpected credential-like field leaked in create response: %s", body)
	}
}

// Verifies (4) fallback to Computer default when neither initiating Agent nor
// Another Me exists, and (7) strict cross-Tenant / cross-Sponsor isolation so
// a Sponsor can never inherit another Tenant's or another Sponsor's Agent,
// Another Me, or Computer.
func TestAgentCreateRuntimeInheritanceFallbackAndIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentProfileMcpEnv(t, &recordingAgentManagement{}, starting(app.JobQueue))
	aliceAnotherMeID, _ := connectAnotherMeComputerWithDiagnostics(
		t, env, acmeTenant, "actor_acme_alice", piDefaultAndAntigravityDiagnostics(),
	)

	// Move Alice's Another Me to Antigravity / gemini-4-neon / xhigh.
	status, _, body := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+aliceAnotherMeID, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model": "gemini-4-neon", "reasoning_effort": "xhigh",
			"placement": map[string]any{
				"type": "local", "computer_id": anotherMeFixtureComputerID(acmeTenant, "actor_acme_alice"),
				"runtime_type": "antigravity", "workspace_grant_id": anotherMeFixtureGrant,
			},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("switch Alice Another Me status=%d body=%s", status, body)
	}

	// (7a) Same-tenant different Sponsor (Bob) has NO Another Me and NO Computer:
	// creating an Agent without runtime must fail closed (409) and NEVER inherit
	// Alice's Another Me or Alice's Computer.
	bob := seedPeerHuman(t, env)
	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "Bob Isolated Bot",
		"instructions": "Must not inherit Alice's computer.",
	}, "")
	if status != http.StatusConflict || !containsJSONText(body, "AGENT_PLACEMENT_TARGET_UNAVAILABLE") {
		t.Fatalf("Bob without computer should fail closed with 409, got status=%d body=%s", status, body)
	}

	// (4) Give Bob his own Computer (only Codex ready) with NO Another Me:
	// creating an Agent without runtime falls back cleanly to Bob's Computer default.
	bobComputerID := "computer_bob_fallback"
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO local_computers(
			computer_id, display_name, status, owner_tenant_id, owner_actor_id,
			last_seen_at, runtime_diagnostics, workspace_grants
		) VALUES (
			$1, 'Bob Mac', 'online', $2, 'actor_acme_bob',
			clock_timestamp(),
			'[{"type":"codex","status":"ready","preferred":true,"models":[{"id":"openai/gpt-5.4","label":"GPT-5.4","is_default":true,"allowed_reasoning_effort":["low","medium","high"],"default_reasoning_effort":"medium"}]}]'::jsonb,
			'[{"grant_id":"grant_bob_ws","tenant_id":"tenant_acme","scope":"owner","label":"Bob Workspace","mode":"workspace-write"}]'::jsonb
		)
	`, bobComputerID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	status, _, body = env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "Bob Computer Default Bot",
		"instructions": "Fallback to own computer default.",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("Bob fallback create status=%d body=%s", status, body)
	}
	var bobCreated tenantAgentUpdateView
	decode(t, body, &bobCreated)
	bobRow := readAgentRuntimeRow(t, env, bobCreated.Actor.ID)
	if bobRow.ComputerID != bobComputerID || bobRow.WorkspaceGrantID != "grant_bob_ws" ||
		bobRow.RuntimeType != "codex" || bobRow.Model != "openai/gpt-5.4" || bobRow.Effort != "medium" ||
		bobRow.FollowsAnotherMeRuntime {
		t.Fatalf("Bob fallback Bot did not use Bob's Computer default: %+v", bobRow)
	}

	// (7b) Direct service-level cross-Sponsor and cross-Tenant isolation checks:
	// Bob cannot inherit from Alice's Another Me as callerActorID, and another
	// tenant cannot read Alice's registration at all.
	queries := store.New(env.pool)
	if _, err := agentregistry.ResolveInheritedAgentRuntimeInTx(
		t.Context(), queries, acmeTenant, "actor_acme_bob", aliceAnotherMeID, agentregistry.RuntimeOverride{},
	); !errors.Is(err, collaboration.ErrAgentSponsorRequired) {
		t.Fatalf("cross-sponsor inheritance err=%v want ErrAgentSponsorRequired", err)
	}
	if _, err := agentregistry.ResolveInheritedAgentRuntimeInTx(
		t.Context(), queries, "tenant_beta", "actor_beta_owner", aliceAnotherMeID, agentregistry.RuntimeOverride{},
	); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("cross-tenant inheritance err=%v want pgx.ErrNoRows", err)
	}
}
