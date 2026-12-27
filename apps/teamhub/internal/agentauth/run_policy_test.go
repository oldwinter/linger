package agentauth

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
)

func TestReadOnlySweepActionAllowlist(t *testing.T) {
	allowed := []string{
		"create_look_around_suggestion",
		"get_look_around_config",
		"list_look_around_suggestions",
		"search_knowledge",
		"read_knowledge",
		"list_tracking_items",
		"list_agent_templates",
		"list_available_agents",
		"get_agent",
		"list_routines",
		"list_connected_apps",
		"search_app_tools",
		"get_personal_profile",
		"get_account_profile",
		"read_computer_permissions",
		"web_search",
		"list_mcp_servers",
		"list_proactive_subscriptions",
		"list_webhooks",
		"get_webhook",
		"list_webhook_deliveries",
		"list_external_askers",
		"list_external_channel_bindings",
		"list_external_conversation_links",
		"get_document_comment_thread",
	}
	for _, action := range allowed {
		if !ReadOnlySweepAllowedAction(context.Background(), action) {
			t.Errorf("ReadOnlySweepAllowedAction(%q) = false, want true", action)
		}
	}

	denied := []string{
		"send_message",
		"send_message_sequence",
		"send_direct_message",
		"hand_off_to_room",
		"send_emoji",
		"ask_user",
		"show_fragment",
		"create_document",
		"apply_document_semantic_mutation",
		"create_room",
		"create_team_md",
		"add_room_member",
		"create_task",
		"send_task",
		"stop_task",
		"update_task",
		"dispatch_agent",
		"create_routine",
		"update_routine",
		"delete_routine",
		"enable_routine",
		"pause_routine",
		"run_routine",
		"execute_app_tool",
		"manage_auto_reminders",
		"prepare_external_reply",
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"update_look_around_config",
		"trigger_look_around_run",
		"export_agent_package",
		"import_agent_package",
		"wiki_sync_export",
		"wiki_sync_pull",
		"wiki_garden_export",
		"wiki_propose",
		"create_webhook",
		"delete_webhook",
		"create_agent",
		"update_agent",
		"write_personal_profile",
		"update_account_profile",
		"generate_local_media",
		"forget_memory",
	}
	for _, action := range denied {
		if ReadOnlySweepAllowedAction(context.Background(), action) {
			t.Errorf("ReadOnlySweepAllowedAction(%q) = true, want false", action)
		}
	}
}

func TestReadOnlySweepHerdrCoreToolEnforcement(t *testing.T) {
	if ReadOnlySweepAllowedAction(context.Background(), "call_herdr_core") {
		t.Fatal("call_herdr_core without tool name must be rejected under read_only_sweep")
	}
	for _, readOnlyTool := range []string{
		"doc_get", "file_read", "get", "list", "machines", "read", "status", "templates",
		"worktree_file", "worktree_list", "worktree_status", "worktree_tree",
	} {
		ctx := WithHerdrCoreTool(context.Background(), readOnlyTool)
		if !ReadOnlySweepAllowedAction(ctx, "call_herdr_core") {
			t.Errorf("read-only herdr-core tool %q was denied under read_only_sweep", readOnlyTool)
		}
	}
	for _, mutatingTool := range []string{
		"exec", "run", "send", "create", "kill", "stop", "file_write", "file_edit",
		"worktree_create", "worktree_delete", "worktree_commit", "wait",
	} {
		ctx := WithHerdrCoreTool(context.Background(), mutatingTool)
		if ReadOnlySweepAllowedAction(ctx, "call_herdr_core") {
			t.Errorf("mutating herdr-core tool %q was allowed under read_only_sweep", mutatingTool)
		}
	}
}

func TestExternalNonOwnerBlockedActions(t *testing.T) {
	for _, blocked := range []string{
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"dispatch_agent",
		"export_agent_package",
		"import_agent_package",
		"wiki_sync_export",
		"wiki_sync_pull",
		"wiki_garden_export",
		"wiki_propose",
		"update_look_around_config",
		"trigger_look_around_run",
		"create_webhook",
		"update_webhook",
		"rotate_webhook_secret",
		"delete_webhook",
		"create_agent",
		"update_agent",
		"send_direct_message",
		"read_agent_messages",
		"search_agent_messages",
		"publish_agent_skill_package",
		"create_routine",
		"update_routine",
		"delete_routine",
		"enable_routine",
		"pause_routine",
		"run_routine",
		"get_personal_profile",
		"get_personal_goals",
		"get_account_profile",
		"list_mcp_servers",
		"list_webhooks",
		"get_webhook",
		"list_webhook_deliveries",
		"get_look_around_config",
		"list_look_around_suggestions",
		"create_look_around_suggestion",
		"list_external_askers",
		"list_external_channel_bindings",
		"list_external_conversation_links",
		"check_task",
		"send_task",
		"stop_task",
		"update_task",
		"search_knowledge",
		"read_knowledge",
		"ask_user",
		"list_available_agents",
		"get_agent",
		"list_connected_apps",
	} {
		if !externalNonOwnerBlockedAction(blocked) {
			t.Errorf("externalNonOwnerBlockedAction(%q) = false, want true", blocked)
		}
	}
	for _, allowedWithFurtherChecks := range []string{
		"send_message",
		"execute_app_tool",
		"prepare_external_reply",
		"create_task",
	} {
		if externalNonOwnerBlockedAction(allowedWithFurtherChecks) {
			t.Errorf("externalNonOwnerBlockedAction(%q) = true, want false", allowedWithFurtherChecks)
		}
	}
}

func TestTaskContextBlocksExternalChannelAdminActions(t *testing.T) {
	for _, action := range []string{
		"create_room",
		"send_direct_message",
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"dispatch_agent",
		"export_agent_package",
		"import_agent_package",
		"wiki_sync_export",
		"wiki_sync_pull",
		"wiki_garden_export",
		"update_look_around_config",
		"trigger_look_around_run",
	} {
		if !taskContextBlocked(action) {
			t.Errorf("taskContextBlocked(%q) = false, want true", action)
		}
	}
	if taskContextBlocked("wiki_propose") {
		t.Error("taskContextBlocked(\"wiki_propose\") = true, want false")
	}
}

func TestLookAroundContextCapabilities(t *testing.T) {
	lookAroundAuth := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "general"},
		Target:     Target{Kind: agentcredential.ContextKindLookAround, ID: "la_run_1"},
		PolicyMode: agentcredential.PolicyModeReadOnlySweep,
	}
	if !businessCapability(lookAroundAuth, "create_look_around_suggestion") {
		t.Fatal("look_around context must allow create_look_around_suggestion")
	}
	if !businessCapability(lookAroundAuth, "search_knowledge") {
		t.Fatal("look_around context must allow search_knowledge")
	}
}

type stubRunPolicyTx struct {
	pgx.Tx
	queryRowFn func(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s stubRunPolicyTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return s.queryRowFn(ctx, sql, args...)
}

type stubRunPolicyRow struct {
	scanFn func(dest ...any) error
}

func (r stubRunPolicyRow) Scan(dest ...any) error {
	return r.scanFn(dest...)
}

func TestLegacyNonPlacementRunClaimCannotBypassActiveRestrictedRun(t *testing.T) {
	t.Parallel()

	type claimRow struct {
		notFound   bool
		status     string
		policyMode string
		execKind   string
		roomID     string
		taskID     string
		documentID string
		taintJSON  []byte
	}
	taintedJSON := []byte(`{"tainted":true,"asker_display_name":"External Eve","link_id":"link_eve_1"}`)

	cases := []struct {
		name               string
		action             string
		overridePolicy     *ActionPolicy
		runClaim           string
		claim              claimRow
		activePolicyMode   string
		activeTaintJSON    []byte
		wantFallbackCalled bool
		wantTainted        bool
		wantReadOnlySweep  bool
		wantAllowed        bool
	}{
		{
			name:               "omitted run claim loads active tainted run for legacy blocked write",
			action:             "create_room",
			runClaim:           "",
			activePolicyMode:   "default",
			activeTaintJSON:    taintedJSON,
			wantFallbackCalled: true,
			wantTainted:        true,
			wantAllowed:        false,
		},
		{
			name:   "forged nonexistent run claim cannot bypass active tainted run for tier_b",
			action: "create_room",
			overridePolicy: &ActionPolicy{
				Tier:                 ActionTierB,
				Stage1SensitiveWrite: true,
			},
			runClaim:           "local-run-forged-nonexistent",
			claim:              claimRow{notFound: true},
			activePolicyMode:   "default",
			activeTaintJSON:    taintedJSON,
			wantFallbackCalled: true,
			wantTainted:        true,
			wantAllowed:        false,
		},
		{
			name:     "historical succeeded untainted run claim cannot bypass active tainted run",
			action:   "create_room",
			runClaim: "local-run-old-succeeded",
			claim: claimRow{
				status:     "succeeded",
				policyMode: "default",
				execKind:   "meta",
				roomID:     "room_1",
			},
			activePolicyMode:   "default",
			activeTaintJSON:    taintedJSON,
			wantFallbackCalled: true,
			wantTainted:        true,
			wantAllowed:        false,
		},
		{
			name:     "cross-room running untainted run claim cannot bypass active tainted run on target room",
			action:   "create_room",
			runClaim: "local-run-other-room",
			claim: claimRow{
				status:     "running",
				policyMode: "default",
				execKind:   "meta",
				roomID:     "room_other",
			},
			activePolicyMode:   "default",
			activeTaintJSON:    taintedJSON,
			wantFallbackCalled: true,
			wantTainted:        true,
			wantAllowed:        false,
		},
		{
			name:               "forged run claim cannot bypass active read_only_sweep on target room for legacy sensitive write",
			action:             "send_message",
			runClaim:           "local-run-forged",
			claim:              claimRow{notFound: true},
			activePolicyMode:   agentcredential.PolicyModeReadOnlySweep,
			wantFallbackCalled: true,
			wantReadOnlySweep:  true,
			wantAllowed:        false,
		},
		{
			name:     "matching active untainted run on target room does not trigger fallback",
			action:   "create_room",
			runClaim: "local-run-matching-clean",
			claim: claimRow{
				status:     "running",
				policyMode: "default",
				execKind:   "meta",
				roomID:     "room_1",
			},
			activePolicyMode:   "default",
			activeTaintJSON:    taintedJSON,
			wantFallbackCalled: false,
			wantTainted:        false,
			wantAllowed:        true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			policy, ok := LookupActionPolicy(tc.action)
			if !ok {
				t.Fatalf("missing action policy for %q", tc.action)
			}
			if tc.overridePolicy != nil {
				policy = *tc.overridePolicy
			}
			var fallbackCalled bool
			tx := stubRunPolicyTx{
				queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
					switch {
					case strings.Contains(sql, "WHERE run.run_id = $1"):
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							if tc.claim.notFound {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.claim.status
							*(dest[1].(*string)) = tc.claim.policyMode
							*(dest[2].(*string)) = tc.claim.execKind
							*(dest[3].(*pgtype.Text)) = pgtype.Text{String: tc.claim.roomID, Valid: tc.claim.roomID != ""}
							*(dest[4].(*pgtype.Text)) = pgtype.Text{String: tc.claim.taskID, Valid: tc.claim.taskID != ""}
							*(dest[5].(*pgtype.Text)) = pgtype.Text{String: tc.claim.documentID, Valid: tc.claim.documentID != ""}
							*(dest[6].(*[]byte)) = tc.claim.taintJSON
							return nil
						}}
					case strings.Contains(sql, "FROM agent_look_around_configs"):
						return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
					case strings.Contains(sql, "ORDER BY (run.external_taint IS NOT NULL"):
						fallbackCalled = true
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							*(dest[0].(*string)) = "local-run-active-restricted"
							*(dest[1].(*string)) = tc.activePolicyMode
							*(dest[2].(*string)) = "meta"
							*(dest[3].(*pgtype.Text)) = pgtype.Text{}
							*(dest[4].(*[]byte)) = tc.activeTaintJSON
							return nil
						}}
					default:
						t.Fatalf("unexpected SQL query: %s", sql)
						return nil
					}
				},
			}

			ctx := context.Background()
			if tc.runClaim != "" {
				ctx = messagecreation.WithRunClaim(ctx, tc.runClaim)
			}
			auth := Authorization{
				RoomID:     "room_1",
				Target:     Target{Kind: "room", ID: "room_1"},
				PolicyMode: agentcredential.PolicyModeDefault,
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					PlacementBound:           false,
					UserArtifactOwnerActorID: "actor_owner_1",
				},
			}
			if err := enforceStage1LegacyRunBinding(ctx, tx, &auth, tc.action, policy); err != nil {
				t.Fatalf("enforceStage1LegacyRunBinding err=%v", err)
			}
			if fallbackCalled != tc.wantFallbackCalled {
				t.Fatalf("fallbackCalled=%v, want %v", fallbackCalled, tc.wantFallbackCalled)
			}
			if auth.ExternalAttribution.ExternalNonOwner != tc.wantTainted {
				t.Fatalf("ExternalNonOwner=%v, want %v", auth.ExternalAttribution.ExternalNonOwner, tc.wantTainted)
			}
			if gotSweep := auth.PolicyMode == agentcredential.PolicyModeReadOnlySweep; gotSweep != tc.wantReadOnlySweep {
				t.Fatalf("readOnlySweep=%v, want %v", gotSweep, tc.wantReadOnlySweep)
			}
			if gotAllowed := businessCapability(auth, tc.action); gotAllowed != tc.wantAllowed {
				t.Fatalf("businessCapability(%q)=%v, want %v (auth=%+v)", tc.action, gotAllowed, tc.wantAllowed, auth)
			}
		})
	}
}

func TestLegacyHeaderOmissionBlocksNonStage1ReadsDuringActiveTaintedRun(t *testing.T) {
	t.Parallel()
	taintedJSON := []byte(`{"tainted":true,"asker_display_name":"External Mallory","link_id":"link_mallory_1"}`)

	for _, action := range []string{
		"list_agent_files",
		"download_agent_file",
		"download_agent_document_asset",
		"list_tracking_items",
		"read_agent_messages",
		"search_agent_messages",
		"get_personal_profile",
		"get_personal_goals",
		"get_account_profile",
		"list_mcp_servers",
		"get_look_around_config",
		"list_look_around_suggestions",
		"list_external_askers",
		"list_external_channel_bindings",
		"list_external_conversation_links",
	} {
		t.Run(action+"_tainted_blocked", func(t *testing.T) {
			t.Parallel()
			policy, ok := LookupActionPolicy(action)
			if !ok {
				t.Fatalf("missing policy for %q", action)
			}
			tx := stubRunPolicyTx{
				queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
					switch {
					case strings.Contains(sql, "FROM agent_look_around_configs"):
						return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
					case strings.Contains(sql, "FROM agent_local_runs run"):
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							*(dest[0].(*string)) = "local-run-tainted-1"
							*(dest[1].(*[]byte)) = taintedJSON
							return nil
						}}
					default:
						t.Fatalf("unexpected SQL query: %s", sql)
						return nil
					}
				},
			}
			auth := Authorization{
				PolicyMode: agentcredential.PolicyModeDefault,
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					PlacementBound:           false,
					UserArtifactOwnerActorID: "actor_owner_1",
				},
			}
			err := enforceStage1LegacyRunBinding(context.Background(), tx, &auth, action, policy)
			if err == nil {
				t.Fatalf("expected ErrExternalNonOwnerForbidden for %q without context headers during active tainted run, got nil", action)
			}
			if !strings.Contains(err.Error(), "forbidden") {
				t.Fatalf("unexpected err for %q: %v", action, err)
			}
			if !auth.ExternalAttribution.ExternalNonOwner {
				t.Fatalf("expected ExternalAttribution.ExternalNonOwner=true for %q", action)
			}
		})

		t.Run(action+"_clean_allowed", func(t *testing.T) {
			t.Parallel()
			policy, ok := LookupActionPolicy(action)
			if !ok {
				t.Fatalf("missing policy for %q", action)
			}
			tx := stubRunPolicyTx{
				queryRowFn: func(_ context.Context, _ string, _ ...any) pgx.Row {
					return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
				},
			}
			auth := Authorization{
				PolicyMode: agentcredential.PolicyModeDefault,
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					PlacementBound:           false,
					UserArtifactOwnerActorID: "actor_owner_1",
				},
			}
			if err := enforceStage1LegacyRunBinding(context.Background(), tx, &auth, action, policy); err != nil {
				t.Fatalf("expected clean legacy call for %q to succeed, got %v", action, err)
			}
		})
	}
}

func TestLegacySpoofedUntaintedRoomCannotBypassActiveTaintedRun1371(t *testing.T) {
	t.Parallel()
	taintedJSON := []byte(`{"tainted":true,"asker_display_name":"External Mallory","link_id":"link_mallory_1"}`)

	// Verify both PlacementBound bootstrap tokens (non-Stage1 reads) and
	// non-PlacementBound durable tokens (Stage1 writes with spoofed room +
	// optional forged X-TeamHub-Run-Id) load the Agent-wide active tainted run
	// regardless of client-supplied X-TeamHub-Context-Kind/Id.
	cases := []struct {
		name           string
		action         string
		placementBound bool
		runClaim       string
	}{
		{name: "placement_bound_read_messages", action: "read_agent_messages", placementBound: true},
		{name: "placement_bound_search_messages", action: "search_agent_messages", placementBound: true},
		{name: "placement_bound_list_files", action: "list_agent_files", placementBound: true},
		{name: "placement_bound_get_skill_package", action: "get_agent_skill_package", placementBound: true},
		{name: "placement_bound_personal_profile", action: "get_personal_profile", placementBound: true},
		{name: "placement_bound_mcp_servers", action: "list_mcp_servers", placementBound: true},
		{name: "placement_bound_look_around_suggestions", action: "list_look_around_suggestions", placementBound: true},
		{name: "placement_bound_ext_links", action: "list_external_conversation_links", placementBound: true},
		{name: "ordinary_webhooks_query", action: "list_webhooks", placementBound: false},
		{name: "ordinary_webhooks_query_forged_run", action: "list_webhooks", placementBound: false, runClaim: "local-run-nonexistent"},
		{name: "ordinary_create_routine", action: "create_routine", placementBound: false},
		{name: "ordinary_create_routine_forged_run", action: "create_routine", placementBound: false, runClaim: "local-run-nonexistent"},
		{name: "ordinary_request_secure_form", action: "request_secure_form", placementBound: false, runClaim: "local-run-nonexistent"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			policy, ok := LookupActionPolicy(tc.action)
			if !ok {
				t.Fatalf("missing policy for %q", tc.action)
			}
			var checkedAgentWideTaint bool
			tx := stubRunPolicyTx{
				queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
					switch {
					case strings.Contains(sql, "WHERE run.run_id = $1"):
						return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
					case strings.Contains(sql, "FROM agent_look_around_configs"):
						return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
					case strings.Contains(sql, "ORDER BY (run.external_taint IS NOT NULL"):
						// Confirm the query matches agent-wide external taint independently of client room target.
						if !strings.Contains(sql, "(run.external_taint IS NOT NULL AND (run.external_taint->>'tainted')::boolean IS TRUE)\n       OR (") {
							t.Fatalf("applyActiveRestrictedRunForTarget SQL still gates external_taint on client target:\n%s", sql)
						}
						checkedAgentWideTaint = true
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							*(dest[0].(*string)) = "local-run-external-tainted-1"
							*(dest[1].(*string)) = "default"
							*(dest[2].(*string)) = "meta"
							*(dest[3].(*pgtype.Text)) = pgtype.Text{}
							*(dest[4].(*[]byte)) = taintedJSON
							return nil
						}}
					default:
						t.Fatalf("unexpected SQL query: %s", sql)
						return nil
					}
				},
			}
			ctx := context.Background()
			if tc.runClaim != "" {
				ctx = messagecreation.WithRunClaim(ctx, tc.runClaim)
			}
			auth := Authorization{
				RoomID:     "room_spoofed_untainted_public",
				Target:     Target{Kind: "room", ID: "room_spoofed_untainted_public"},
				PolicyMode: agentcredential.PolicyModeDefault,
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					PlacementBound:           tc.placementBound,
					UserArtifactOwnerActorID: "actor_owner_1",
				},
			}
			if err := enforceStage1LegacyRunBinding(ctx, tx, &auth, tc.action, policy); err != nil {
				t.Fatalf("enforceStage1LegacyRunBinding(%q) err=%v", tc.action, err)
			}
			if !checkedAgentWideTaint {
				t.Fatalf("expected agent-wide taint query for %q", tc.action)
			}
			if !auth.ExternalAttribution.ExternalNonOwner {
				t.Fatalf("expected ExternalNonOwner=true for %q", tc.action)
			}
			if err := enforceActionPolicy(ctx, auth, tc.action, policy); !errors.Is(err, ErrExternalNonOwnerForbidden) {
				t.Fatalf("enforceActionPolicy(%q) = %v, want ErrExternalNonOwnerForbidden", tc.action, err)
			}
		})
	}

	for _, action := range []string{"request_secure_form", "report_routine_source_failure"} {
		t.Run("placement_bound_no_active_run_"+action, func(t *testing.T) {
			t.Parallel()
			policy, ok := LookupActionPolicy(action)
			if !ok || !policy.Stage1SensitiveWrite {
				t.Fatalf("expected %s Stage1SensitiveWrite=true, got %+v", action, policy)
			}
			tx := stubRunPolicyTx{
				queryRowFn: func(_ context.Context, _ string, _ ...any) pgx.Row {
					return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
				},
			}
			auth := Authorization{
				RoomID:     "room_1",
				Target:     Target{Kind: "room", ID: "room_1"},
				PolicyMode: agentcredential.PolicyModeDefault,
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					PlacementBound: true,
				},
			}
			if err := enforceStage1LegacyRunBinding(context.Background(), tx, &auth, action, policy); !errors.Is(err, ErrForbidden) {
				t.Fatalf("%s with placement-bound idle token err = %v, want ErrForbidden", action, err)
			}
		})
	}
}

func TestReadOnlySweepRouteDeniedContextEnforcesRouteParity(t *testing.T) {
	t.Parallel()

	baseCtx := context.Background()
	deniedCtx := WithReadOnlySweepRouteDenied(baseCtx)
	if ReadOnlySweepRouteDeniedFromContext(baseCtx) {
		t.Fatal("ReadOnlySweepRouteDeniedFromContext(background) = true, want false")
	}
	if !ReadOnlySweepRouteDeniedFromContext(deniedCtx) {
		t.Fatal("ReadOnlySweepRouteDeniedFromContext(deniedCtx) = false, want true")
	}

	sweepAuth := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		},
		PolicyMode: agentcredential.PolicyModeReadOnlySweep,
	}
	defaultAuth := sweepAuth
	defaultAuth.PolicyMode = agentcredential.PolicyModeDefault

	for _, action := range []string{"list_connected_apps", "web_search"} {
		policy, ok := LookupActionPolicy(action)
		if !ok {
			t.Fatalf("missing policy for %q", action)
		}
		if !ReadOnlySweepAllowedAction(baseCtx, action) {
			t.Fatalf("expected %q to remain allowed on non-denied routes during read_only_sweep", action)
		}
		if ReadOnlySweepAllowedAction(deniedCtx, action) {
			t.Fatalf("expected %q to be denied when route policy forbids read_only_sweep", action)
		}
		if err := enforceActionPolicy(baseCtx, sweepAuth, action, policy); err != nil {
			t.Fatalf("enforceActionPolicy(baseCtx, sweep, %q) = %v, want nil", action, err)
		}
		if err := enforceActionPolicy(deniedCtx, sweepAuth, action, policy); !errors.Is(err, ErrReadOnlySweepForbidden) {
			t.Fatalf("enforceActionPolicy(deniedCtx, sweep, %q) = %v, want ErrReadOnlySweepForbidden", action, err)
		}
		if err := enforceActionPolicy(deniedCtx, defaultAuth, action, policy); err != nil {
			t.Fatalf("enforceActionPolicy(deniedCtx, default, %q) = %v, want nil", action, err)
		}
	}
}

func TestResolveLegacyReadOnlySweepInTxParity2688(t *testing.T) {
	t.Parallel()

	t.Run("service nil and non-legacy edge cases", func(t *testing.T) {
		t.Parallel()
		var nilSvc *Service
		if inSweep, err := nilSvc.IsLegacyReadOnlySweep(context.Background(), "th_run_signed"); inSweep || err != nil {
			t.Fatalf("nil service non-legacy = (%v, %v), want (false, nil)", inSweep, err)
		}
		if inSweep, err := nilSvc.IsLegacyReadOnlySweep(context.Background(), "th_agent_legacy"); inSweep || !errors.Is(err, ErrCredentialInvalid) {
			t.Fatalf("nil service legacy = (%v, %v), want (false, ErrCredentialInvalid)", inSweep, err)
		}
		if inSweep, err := New(nil).IsLegacyReadOnlySweep(context.Background(), "th_agent_legacy"); inSweep || !errors.Is(err, ErrCredentialInvalid) {
			t.Fatalf("nil pool legacy = (%v, %v), want (false, ErrCredentialInvalid)", inSweep, err)
		}
	})

	type sweepFixture struct {
		name               string
		target             Target
		runClaim           string
		claimStatus        string
		claimPolicyMode    string
		claimExecKind      string
		claimRoomID        string
		lookAroundStatus   string
		hasDefaultRoomRun  bool
		activeSweepLocalID string
		wantInSweep        bool
	}

	cases := []sweepFixture{
		{
			name:             "active look around sweep with omitted headers",
			lookAroundStatus: "running",
			wantInSweep:      true,
		},
		{
			name:              "active look around sweep blocks spoofed room header without active default run",
			target:            Target{Kind: "room", ID: "room_spoofed"},
			lookAroundStatus:  "running",
			hasDefaultRoomRun: false,
			wantInSweep:       true,
		},
		{
			name:              "active look around sweep permits concurrent room run backed by active default run",
			target:            Target{Kind: "room", ID: "room_live"},
			lookAroundStatus:  "running",
			hasDefaultRoomRun: true,
			wantInSweep:       false,
		},
		{
			name:             "active look around sweep permits matched active default run claim",
			target:           Target{Kind: "room", ID: "room_live"},
			runClaim:         "run_live_default",
			claimStatus:      "running",
			claimPolicyMode:  agentcredential.PolicyModeDefault,
			claimExecKind:    "meta",
			claimRoomID:      "room_live",
			lookAroundStatus: "running",
			wantInSweep:      false,
		},
		{
			name:             "claimed read_only_sweep local run activates sweep mode",
			target:           Target{Kind: "room", ID: "room_1"},
			runClaim:         "run_sweep_1",
			claimStatus:      "running",
			claimPolicyMode:  agentcredential.PolicyModeReadOnlySweep,
			claimExecKind:    "meta",
			claimRoomID:      "room_1",
			lookAroundStatus: "idle",
			wantInSweep:      true,
		},
		{
			name:               "active read_only_sweep local run without run claim activates sweep mode",
			target:             Target{Kind: "room", ID: "room_1"},
			lookAroundStatus:   "idle",
			activeSweepLocalID: "run_sweep_local_1",
			wantInSweep:        true,
		},
		{
			name:             "inactive look around and no sweep run stays in default mode",
			target:           Target{Kind: "room", ID: "room_1"},
			lookAroundStatus: "succeeded",
			wantInSweep:      false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			tx := stubRunPolicyTx{
				queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
					switch {
					case strings.Contains(sql, "WHERE run.run_id = $1"):
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							if tc.claimStatus == "" {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.claimStatus
							*(dest[1].(*string)) = tc.claimPolicyMode
							*(dest[2].(*string)) = tc.claimExecKind
							*(dest[3].(*pgtype.Text)) = pgtype.Text{String: tc.claimRoomID, Valid: tc.claimRoomID != ""}
							*(dest[4].(*pgtype.Text)) = pgtype.Text{}
							*(dest[5].(*pgtype.Text)) = pgtype.Text{}
							*(dest[6].(*[]byte)) = nil
							return nil
						}}
					case strings.Contains(sql, "FROM agent_look_around_configs"):
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							if tc.lookAroundStatus == "" {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.lookAroundStatus
							return nil
						}}
					case strings.Contains(sql, "AND run.policy_mode = 'default'"):
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							*(dest[0].(*bool)) = tc.hasDefaultRoomRun
							return nil
						}}
					case strings.Contains(sql, "AND run.policy_mode = 'read_only_sweep'"):
						return stubRunPolicyRow{scanFn: func(dest ...any) error {
							if tc.activeSweepLocalID == "" {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.activeSweepLocalID
							return nil
						}}
					default:
						return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
					}
				},
			}

			ctx := context.Background()
			if tc.runClaim != "" {
				ctx = messagecreation.WithRunClaim(ctx, tc.runClaim)
			}
			auth := Authorization{
				Target:     tc.target,
				PolicyMode: agentcredential.PolicyModeDefault,
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   "actor_agent_1",
					AgentType:      "anotherme",
					SponsorActorID: "actor_sponsor_1",
				},
			}
			if tc.target.Kind == "room" {
				auth.RoomID = tc.target.ID
			}

			gotInSweep, err := resolveLegacyReadOnlySweepInTx(ctx, tx, &auth)
			if err != nil {
				t.Fatalf("resolveLegacyReadOnlySweepInTx err=%v", err)
			}
			if gotInSweep != tc.wantInSweep {
				t.Fatalf("resolveLegacyReadOnlySweepInTx = %v, want %v", gotInSweep, tc.wantInSweep)
			}

			// Verify enforceStage1LegacyRunBinding + enforceActionPolicy agree
			// for route-denied sweep actions (list_connected_apps and web_search).
			for _, action := range []string{"list_connected_apps", "web_search"} {
				policy, ok := LookupActionPolicy(action)
				if !ok {
					t.Fatalf("missing action policy for %q", action)
				}
				authCopy := Authorization{
					Target:     tc.target,
					PolicyMode: agentcredential.PolicyModeDefault,
					Principal:  auth.Principal,
				}
				if tc.target.Kind == "room" {
					authCopy.RoomID = tc.target.ID
				}
				deniedCtx := WithReadOnlySweepRouteDenied(ctx)
				if err := enforceStage1LegacyRunBinding(deniedCtx, tx, &authCopy, action, policy); err != nil {
					t.Fatalf("enforceStage1LegacyRunBinding(%q) err=%v", action, err)
				}
				err := enforceActionPolicy(deniedCtx, authCopy, action, policy)
				if tc.wantInSweep && !errors.Is(err, ErrReadOnlySweepForbidden) {
					t.Fatalf("enforceActionPolicy(%q) = %v, want ErrReadOnlySweepForbidden", action, err)
				}
				if !tc.wantInSweep && err != nil {
					t.Fatalf("enforceActionPolicy(%q) = %v, want nil", action, err)
				}
			}
		})
	}

	t.Run("thread target resolves document via sqlc query and fails closed on DB error", func(t *testing.T) {
		t.Parallel()
		principal := &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		}

		// Thread resolves to doc_1 with an active default document run -> escapes sweep.
		var sawThreadLookup, sawDefaultDocCheck bool
		txAllowed := stubRunPolicyTx{
			queryRowFn: func(_ context.Context, sql string, args ...any) pgx.Row {
				switch {
				case strings.Contains(sql, "FROM room_document_comment_threads"):
					sawThreadLookup = true
					return stubRunPolicyRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = "doc_1"
						return nil
					}}
				case strings.Contains(sql, "FROM agent_look_around_configs"):
					return stubRunPolicyRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = "running"
						return nil
					}}
				case strings.Contains(sql, "AND run.policy_mode = 'default'"):
					if len(args) >= 4 && args[2] == "document" && args[3] == "doc_1" {
						sawDefaultDocCheck = true
					}
					return stubRunPolicyRow{scanFn: func(dest ...any) error {
						*(dest[0].(*bool)) = true
						return nil
					}}
				default:
					return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
				}
			},
		}
		auth := Authorization{
			Target:     Target{Kind: "thread", ID: "thread_1"},
			PolicyMode: agentcredential.PolicyModeDefault,
			Principal:  principal,
		}
		inSweep, err := resolveLegacyReadOnlySweepInTx(context.Background(), txAllowed, &auth)
		if err != nil || inSweep {
			t.Fatalf("resolved thread with active default doc run = (%v, %v), want (false, nil)", inSweep, err)
		}
		if !sawThreadLookup || !sawDefaultDocCheck {
			t.Fatalf("expected thread lookup (%v) and default doc check (%v)", sawThreadLookup, sawDefaultDocCheck)
		}

		// DB errors during any sqlc sweep lookup propagate so middleware fails closed.
		dbBoom := errors.New("connection reset by peer")
		for _, failTarget := range []struct {
			name   string
			target Target
			sqlKey string
		}{
			{"thread_lookup_error", Target{Kind: "thread", ID: "thread_1"}, "FROM room_document_comment_threads"},
			{"look_around_lookup_error", Target{}, "FROM agent_look_around_configs"},
			{"default_run_lookup_error", Target{Kind: "room", ID: "room_1"}, "AND run.policy_mode = 'default'"},
			{"sweep_run_lookup_error", Target{}, "AND run.policy_mode = 'read_only_sweep'"},
		} {
			t.Run(failTarget.name, func(t *testing.T) {
				t.Parallel()
				txErr := stubRunPolicyTx{
					queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
						if strings.Contains(sql, failTarget.sqlKey) {
							return stubRunPolicyRow{scanFn: func(_ ...any) error { return dbBoom }}
						}
						if strings.Contains(sql, "FROM agent_look_around_configs") {
							status := "idle"
							if failTarget.sqlKey == "AND run.policy_mode = 'default'" {
								status = "running"
							}
							return stubRunPolicyRow{scanFn: func(dest ...any) error {
								*(dest[0].(*string)) = status
								return nil
							}}
						}
						return stubRunPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
					},
				}
				errAuth := Authorization{
					Target:     failTarget.target,
					PolicyMode: agentcredential.PolicyModeDefault,
					Principal:  principal,
				}
				gotSweep, err := resolveLegacyReadOnlySweepInTx(context.Background(), txErr, &errAuth)
				if !errors.Is(err, dbBoom) || gotSweep {
					t.Fatalf("%s: got (%v, %v), want (false, dbBoom)", failTarget.name, gotSweep, err)
				}
			})
		}
	})
}
