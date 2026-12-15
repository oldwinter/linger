package agentauth

import (
	"context"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"pgregory.net/rapid"
)

var allKnownBusinessActions = []string{
	"apply_document_semantic_mutation", "ask_user", "check_task", "create_document",
	"create_task", "create_room", "create_routine", "create_team_md", "delete_routine",
	"enable_routine", "get_document_comment_thread", "hand_off_to_room",
	"list_agent_templates", "list_available_agents", "list_routines", "get_routine_trigger_options", "pause_routine",
	"replace_document_comment_text", "reply_document_comment", "run_routine",
	"watch_pr_routine", "stop_watch_pr_routine",
	"send_direct_message", "send_emoji", "send_message", "send_message_sequence",
	"send_task", "show_fragment", "stop_task", "update_routine", "update_task",
	"upload_artifact_tree", "upload_artifacts",
	"add_room_member", "create_agent", "dispatch_agent", "get_agent", "update_agent",
	"export_agent_package", "import_agent_package", "publish_agent_skill_package", "list_connected_apps",
	"read_agent_messages", "search_agent_messages",
	"search_app_tools", "execute_app_tool", "manage_auto_reminders",
	"get_personal_profile", "write_personal_profile", "start_personal_profile_build",
	"get_account_profile", "update_account_profile",
	"request_browser_connection", "request_secure_form", "read_computer_permissions",
	"request_computer_permission", "web_search", "list_mcp_servers",
	"generate_local_media",
	"record_shadow_divergence", "act_under_mandate",
	"list_proactive_subscriptions", "drop_proactive_subscription",
	"ask_herdr_pane", "ask_herdr_core_terminal", "call_herdr_core",
	"create_webhook", "list_webhooks", "get_webhook", "update_webhook",
	"rotate_webhook_secret", "delete_webhook", "list_webhook_deliveries", "check_webhook",
	"get_look_around_config", "update_look_around_config", "trigger_look_around_run",
	"list_look_around_suggestions", "create_look_around_suggestion",
	"list_external_askers", "allow_external_asker", "revoke_external_asker",
	"list_external_channel_bindings", "upsert_external_channel_binding",
	"delete_external_channel_binding",
	"list_external_conversation_links", "leave_external_thread", "prepare_external_reply",
	"search_knowledge", "read_knowledge", "list_tracking_items",
	"add_tracking_item", "update_tracking_item", "complete_tracking_item",
}

var readOnlyHerdrTools = map[string]bool{
	"doc_get":         true,
	"file_read":       true,
	"get":             true,
	"list":            true,
	"machines":        true,
	"read":            true,
	"status":          true,
	"templates":       true,
	"worktree_file":   true,
	"worktree_list":   true,
	"worktree_status": true,
	"worktree_tree":   true,
}

var readOnlySweepAllowlist = map[string]bool{
	"create_look_around_suggestion":    true,
	"get_look_around_config":           true,
	"list_look_around_suggestions":     true,
	"search_knowledge":                 true,
	"read_knowledge":                   true,
	"list_tracking_items":              true,
	"list_agent_templates":             true,
	"list_available_agents":            true,
	"get_agent":                        true,
	"list_routines":                    true,
	"get_routine_trigger_options":      true,
	"list_connected_apps":              true,
	"search_app_tools":                 true,
	"get_personal_profile":             true,
	"get_account_profile":              true,
	"read_computer_permissions":        true,
	"web_search":                       true,
	"list_mcp_servers":                 true,
	"list_proactive_subscriptions":     true,
	"list_webhooks":                    true,
	"get_webhook":                      true,
	"list_webhook_deliveries":          true,
	"check_webhook":                    true,
	"list_external_askers":             true,
	"list_external_channel_bindings":   true,
	"list_external_conversation_links": true,
	"get_document_comment_thread":      true,
	"read_agent_messages":              true,
	"search_agent_messages":            true,
}

func isOracleValidReceiptComponent(value string, maxBytes int) bool {
	if value == "" || len(value) > maxBytes || strings.TrimSpace(value) != value || !utf8.ValidString(value) {
		return false
	}
	for i := range len(value) {
		if value[i] < 0x20 || value[i] == 0x7f || value[i] == '|' {
			return false
		}
	}
	return true
}

func genSafeReceiptComponent(maxLen int) *rapid.Generator[string] {
	return rapid.Custom(func(t *rapid.T) string {
		n := rapid.IntRange(1, maxLen).Draw(t, "len")
		buf := make([]byte, n)
		for i := range n {
			for {
				b := rapid.ByteRange(0x20, 0x7e).Draw(t, "ch")
				if b == '|' {
					continue
				}
				if (i == 0 || i == n-1) && b == ' ' {
					continue
				}
				buf[i] = b
				break
			}
		}
		return string(buf)
	})
}

// Regression commits: 0b90428a6
func TestPropertyReceiptKeyDelimiterAndCollisionPrevention(t *testing.T) {
	t.Parallel()

	t.Run("validReceiptComponent_oracle_and_adversarial_rejection", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			maxBytes := rapid.IntRange(1, 300).Draw(t, "maxBytes")
			s := rapid.OneOf(
				genSafeReceiptComponent(min(maxBytes, 64)),
				rapid.String(),
				rapid.SampledFrom([]string{
					"",
					" ",
					" lead",
					"trail ",
					"a|b",
					"|",
					"ctrl\x00x",
					"ctrl\nx",
					"ctrl\rx",
					"del\x7fx",
					"bad\xffutf8",
					strings.Repeat("x", maxBytes+1),
				}),
			).Draw(t, "component")

			got := validReceiptComponent(s, maxBytes)
			want := isOracleValidReceiptComponent(s, maxBytes)
			if got != want {
				t.Fatalf("validReceiptComponent(%q, %d) = %v, want %v", s, maxBytes, got, want)
			}
		})
	})

	t.Run("validateReceiptKey_rules_and_collision_free_lock_keys", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			genMaybeBad := rapid.OneOf(
				genSafeReceiptComponent(32),
				rapid.SampledFrom([]string{
					"",
					"a|b",
					" padded",
					"padded ",
					"bad\x00id",
					"bad\nid",
					strings.Repeat("z", maxReceiptIDBytes+1),
				}),
			)
			actorID := genMaybeBad.Draw(t, "actorID")
			op := genMaybeBad.Draw(t, "operation")
			id := rapid.OneOf(rapid.Just(""), genMaybeBad).Draw(t, "id")
			hash := rapid.OneOf(
				rapid.Just([]byte(nil)),
				rapid.Just([]byte{}),
				rapid.SliceOfN(rapid.Byte(), 1, 32),
			).Draw(t, "hash")

			// Nil principal always fails closed with ErrInvalid.
			if _, err := validateReceiptKey(nil, op, id, hash); !errors.Is(err, ErrInvalid) {
				t.Fatalf("validateReceiptKey(nil, ...) err = %v, want ErrInvalid", err)
			}

			p := &agentcredential.Principal{AgentActorID: actorID}
			key, err := validateReceiptKey(p, op, id, hash)
			wantValid := isOracleValidReceiptComponent(actorID, maxReceiptIDBytes) &&
				isOracleValidReceiptComponent(op, maxReceiptOperationBytes) &&
				(id == "" || (isOracleValidReceiptComponent(id, maxReceiptIDBytes) && len(hash) > 0))

			if wantValid {
				if err != nil {
					t.Fatalf("validateReceiptKey(%q,%q,%q,len=%d) unexpected err: %v", actorID, op, id, len(hash), err)
				}
				if key.Scope != "agent:"+actorID || key.Operation != op || key.Key != id {
					t.Fatalf("validateReceiptKey key = %+v, unexpected fields", key)
				}
			} else if !errors.Is(err, ErrInvalid) {
				t.Fatalf("validateReceiptKey(%q,%q,%q,len=%d) err = %v, want ErrInvalid", actorID, op, id, len(hash), err)
			}

			// Collision-free advisory lock key injectivity over distinct valid triples.
			a1 := genSafeReceiptComponent(24).Draw(t, "a1")
			o1 := genSafeReceiptComponent(24).Draw(t, "o1")
			i1 := genSafeReceiptComponent(24).Draw(t, "i1")
			a2 := genSafeReceiptComponent(24).Draw(t, "a2")
			o2 := genSafeReceiptComponent(24).Draw(t, "o2")
			i2 := genSafeReceiptComponent(24).Draw(t, "i2")
			k1, err1 := validateReceiptKey(&agentcredential.Principal{AgentActorID: a1}, o1, i1, []byte{1})
			k2, err2 := validateReceiptKey(&agentcredential.Principal{AgentActorID: a2}, o2, i2, []byte{1})
			if err1 != nil || err2 != nil {
				t.Fatalf("valid receipt triples rejected: %v / %v", err1, err2)
			}
			lock1 := k1.Scope + "|" + k1.Operation + "|" + k1.Key
			lock2 := k2.Scope + "|" + k2.Operation + "|" + k2.Key
			if (a1 != a2 || o1 != o2 || i1 != i2) && lock1 == lock2 {
				t.Fatalf("advisory lock key collision: (%q,%q,%q) vs (%q,%q,%q) -> %q", a1, o1, i1, a2, o2, i2, lock1)
			}
		})
	})
}

// Regression commits: 0b90428a6, 1ca578d95
func TestPropertyExternalNonOwnerAndStage1ActionPolicy(t *testing.T) {
	t.Parallel()

	sensitiveExternalBlocked := []string{
		"allow_external_asker", "revoke_external_asker",
		"upsert_external_channel_binding", "delete_external_channel_binding",
		"leave_external_thread",
		"dispatch_agent",
		"export_agent_package", "import_agent_package",
		"update_look_around_config", "trigger_look_around_run",
		"create_webhook", "update_webhook", "rotate_webhook_secret", "delete_webhook",
		"watch_pr_routine", "stop_watch_pr_routine",
		"create_agent", "update_agent",
		"write_personal_profile", "start_personal_profile_build", "update_account_profile",
		"manage_auto_reminders", "drop_proactive_subscription",
		"ask_herdr_pane", "ask_herdr_core_terminal", "call_herdr_core",
		"request_computer_permission", "request_browser_connection", "request_secure_form",
		"add_room_member", "hand_off_to_room", "create_room", "create_team_md",
		"send_direct_message", "read_agent_messages", "search_agent_messages",
		"publish_agent_skill_package",
		"create_routine", "update_routine", "delete_routine",
		"enable_routine", "pause_routine", "run_routine",
		"get_personal_profile", "get_personal_goals", "get_account_profile",
		"list_mcp_servers",
		"list_webhooks", "get_webhook", "list_webhook_deliveries",
		"get_look_around_config", "list_look_around_suggestions", "create_look_around_suggestion",
		"list_external_askers", "list_external_channel_bindings", "list_external_conversation_links",
	}

	sensitiveStage1Actions := []string{
		"execute_app_tool", "prepare_external_reply",
		"create_routine", "update_routine", "delete_routine",
		"enable_routine", "pause_routine", "run_routine",
		"watch_pr_routine", "stop_watch_pr_routine",
		"create_agent", "update_agent",
		"manage_auto_reminders", "generate_local_media",
		"apply_document_semantic_mutation", "reply_document_comment", "replace_document_comment_text",
		"write_personal_profile", "start_personal_profile_build", "update_account_profile",
		"act_under_mandate", "add_room_member",
		"ask_herdr_pane", "ask_herdr_core_terminal",
	}

	genTool := rapid.OneOf(
		rapid.SampledFrom([]string{
			"", "   ", "doc_get", "file_read", "get", "list", "machines", "read",
			"status", "templates", "worktree_file", "worktree_list", "worktree_status",
			"worktree_tree", "exec", "run", "send", "create", "kill", "stop",
			"file_write", "file_edit", "worktree_create", "worktree_delete",
		}),
		rapid.String(),
	)

	rapid.Check(t, func(t *rapid.T) {
		action := rapid.OneOf(
			rapid.SampledFrom(allKnownBusinessActions),
			rapid.String(),
		).Draw(t, "action")
		padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "padL")
		padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, "padR")
		rawTool := padL + genTool.Draw(t, "tool") + padR
		ctx := WithHerdrCoreTool(context.Background(), rawTool)

		// Every policy with ExternalChannelWrite must be blocked for external non-owners,
		// blocked in task context, and gated under Stage 1 legacy tokens.
		if policy, ok := LookupActionPolicy(action); ok && policy.ExternalChannelWrite {
			if !externalNonOwnerBlockedAction(action) {
				t.Fatalf("policy(%q).ExternalChannelWrite=true but externalNonOwnerBlockedAction=false", action)
			}
			if !taskContextBlocked(action) {
				t.Fatalf("policy(%q).ExternalChannelWrite=true but taskContextBlocked=false", action)
			}
			if !stage1SensitiveWriteAction(ctx, action) {
				t.Fatalf("policy(%q).ExternalChannelWrite=true but stage1SensitiveWriteAction=false", action)
			}
		}

		// Every taskContextBlocked action is gated under Stage 1 legacy tokens.
		if taskContextBlocked(action) && !stage1SensitiveWriteAction(ctx, action) {
			t.Fatalf("taskContextBlocked(%q)=true but stage1SensitiveWriteAction=false", action)
		}

		// Sensitive profile/reminder/herdr/room/permission mutations are blocked for external non-owners.
		blockedSample := rapid.SampledFrom(sensitiveExternalBlocked).Draw(t, "blockedSample")
		if !externalNonOwnerBlockedAction(blockedSample) {
			t.Fatalf("expected externalNonOwnerBlockedAction(%q)=true", blockedSample)
		}
		stage1Sample := rapid.SampledFrom(sensitiveStage1Actions).Draw(t, "stage1Sample")
		if !stage1SensitiveWriteAction(ctx, stage1Sample) {
			t.Fatalf("expected stage1SensitiveWriteAction(%q)=true", stage1Sample)
		}

		// call_herdr_core is Stage 1 sensitive iff !IsReadOnlyHerdrCoreTool(tool).
		wantSensitiveHerdr := !IsReadOnlyHerdrCoreTool(HerdrCoreToolFromContext(ctx))
		if got := stage1SensitiveWriteAction(ctx, "call_herdr_core"); got != wantSensitiveHerdr {
			t.Fatalf("stage1SensitiveWriteAction(tool=%q, call_herdr_core) = %v, want %v", rawTool, got, wantSensitiveHerdr)
		}

		// externalAttributionFromTaint invariants.
		taint := agentcredential.ExternalTaint{
			Tainted:             rapid.Bool().Draw(t, "tainted"),
			Provider:            rapid.StringN(0, 24, -1).Draw(t, "provider"),
			LinkID:              rapid.StringN(0, 24, -1).Draw(t, "linkID"),
			AskerExternalUserID: rapid.StringN(0, 24, -1).Draw(t, "askerExtID"),
			AskerDisplayName:    rapid.OneOf(rapid.Just(""), rapid.Just("   "), rapid.StringN(0, 24, -1)).Draw(t, "askerName"),
			AgentDisplayName:    rapid.StringN(0, 24, -1).Draw(t, "agentName"),
		}
		attr := externalAttributionFromTaint(taint)
		if !taint.Tainted {
			if attr != (ExternalAttribution{}) {
				t.Fatalf("untainted attribution = %+v, want zero", attr)
			}
		} else {
			wantAsker := strings.TrimSpace(taint.AskerDisplayName)
			if wantAsker == "" {
				wantAsker = strings.TrimSpace(taint.AskerExternalUserID)
			}
			wantAttr := ExternalAttribution{
				ExternalNonOwner: true,
				AskerDisplayName: wantAsker,
				AgentDisplayName: strings.TrimSpace(taint.AgentDisplayName),
				Provider:         strings.TrimSpace(taint.Provider),
				LinkID:           strings.TrimSpace(taint.LinkID),
			}
			if attr != wantAttr {
				t.Fatalf("externalAttributionFromTaint = %+v, want %+v", attr, wantAttr)
			}
		}
	})
}

// Regression commits: 606454bc0, dfd232a14
func TestPropertyDirectConnectedAppActionScopingAndAppKeyGating(t *testing.T) {
	t.Parallel()

	nonComposioKeys := map[string]bool{
		"gmail":           true,
		"google_calendar": true,
		"googledrive":     true,
		"feishu_mail":     true,
	}

	rapid.Check(t, func(t *rapid.T) {
		rawAppKey := rapid.OneOf(
			rapid.Just(""),
			rapid.Just("   "),
			rapid.SampledFrom([]string{
				"gmail", " gmail ", "google_calendar", "googledrive", "feishu_mail",
				"slack", "linear", "notion", "github", "GMAIL", "Gmail", "jira",
			}),
			rapid.String(),
		).Draw(t, "rawAppKey")

		ctx := WithConnectedAppKey(context.Background(), rawAppKey)
		if got := ConnectedAppKeyFromContext(ctx); got != strings.TrimSpace(rawAppKey) {
			t.Fatalf("ConnectedAppKeyFromContext(%q) = %q, want %q", rawAppKey, got, strings.TrimSpace(rawAppKey))
		}
		wantNonComposio := nonComposioKeys[strings.TrimSpace(rawAppKey)]
		if got := isNonComposioAppKey(rawAppKey); got != wantNonComposio {
			t.Fatalf("isNonComposioAppKey(%q) = %v, want %v", rawAppKey, got, wantNonComposio)
		}

		action := rapid.OneOf(
			rapid.SampledFrom([]string{"search_app_tools", "execute_app_tool", "manage_auto_reminders", "list_connected_apps"}),
			rapid.SampledFrom(allKnownBusinessActions),
			rapid.String(),
		).Draw(t, "action")

		wantDirect := action == "search_app_tools" || action == "execute_app_tool"
		if got := supportsDirectConnectedAppAction(action); got != wantDirect {
			t.Fatalf("supportsDirectConnectedAppAction(%q) = %v, want %v", action, got, wantDirect)
		}

		tenantID := rapid.OneOf(rapid.Just(""), rapid.Just("  "), rapid.Just("tenant_1")).Draw(t, "tenantID")
		accountID := rapid.OneOf(rapid.Just(""), rapid.Just("  "), rapid.Just("acct_1")).Draw(t, "accountID")
		checkerAllowed := rapid.Bool().Draw(t, "checkerAllowed")
		checkerCalls := 0

		svc := New(nil)
		svc.SetConnectedApps(func() bool { return false })
		svc.SetConnectedAppAccountChecker(func(context.Context, string, string, string) (bool, error) {
			checkerCalls++
			return checkerAllowed, nil
		})

		err := svc.checkActionConfiguredForAccount(ctx, tenantID, accountID, action)
		requiresProvider := action == "search_app_tools" || action == "execute_app_tool" || action == "manage_auto_reminders"
		switch {
		case !requiresProvider:
			if err != nil || checkerCalls != 0 {
				t.Fatalf("non-provider action %q: err=%v calls=%d, want nil/0", action, err, checkerCalls)
			}
		case !wantDirect:
			// manage_auto_reminders must fail closed without invoking accountChecker.
			if !errors.Is(err, ErrProviderKeyRequired) || checkerCalls != 0 {
				t.Fatalf("non-direct action %q: err=%v calls=%d, want ErrProviderKeyRequired/0", action, err, checkerCalls)
			}
		case strings.TrimSpace(tenantID) == "" || strings.TrimSpace(accountID) == "":
			if !errors.Is(err, ErrProviderKeyRequired) || checkerCalls != 0 {
				t.Fatalf("missing tenant/account: err=%v calls=%d, want ErrProviderKeyRequired/0", err, checkerCalls)
			}
		case strings.TrimSpace(rawAppKey) != "" && !wantNonComposio:
			// Explicit Composio-only app key must fail closed without calling accountChecker.
			if !errors.Is(err, ErrProviderKeyRequired) || checkerCalls != 0 {
				t.Fatalf("composio app_key %q on %q: err=%v calls=%d, want ErrProviderKeyRequired/0", rawAppKey, action, err, checkerCalls)
			}
		default:
			if checkerCalls != 1 {
				t.Fatalf("expected exactly 1 checker call for action=%q appKey=%q, got %d", action, rawAppKey, checkerCalls)
			}
			if checkerAllowed && err != nil {
				t.Fatalf("allowed account failed: %v", err)
			}
			if !checkerAllowed && !errors.Is(err, ErrProviderKeyRequired) {
				t.Fatalf("disallowed account err = %v, want ErrProviderKeyRequired", err)
			}
		}
	})
}

// Regression commits: 7a5e92e56
func TestPropertyHerdrAskAnotherMeOnlyCapability(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// Legacy answer_herdr_pane is permanently removed.
		if businessAction("answer_herdr_pane") {
			t.Fatalf("businessAction(answer_herdr_pane) must always be false")
		}

		agentType := rapid.SampledFrom([]string{"anotherme", "general", "builder", ""}).Draw(t, "agentType")
		ownerID := rapid.SampledFrom([]string{"", "actor_owner_1"}).Draw(t, "ownerID")
		participantTaskID := rapid.SampledFrom([]string{"", "task_1"}).Draw(t, "participantTaskID")
		targetKind := rapid.SampledFrom([]string{"", "room", "task", "document", "look_around"}).Draw(t, "targetKind")
		roomID := rapid.SampledFrom([]string{"", "room_1"}).Draw(t, "roomID")

		auth := Authorization{
			Principal: &agentcredential.Principal{
				AgentType:                agentType,
				UserArtifactOwnerActorID: ownerID,
			},
			Target:            Target{Kind: targetKind, ID: "res_1"},
			RoomID:            roomID,
			ParticipantTaskID: participantTaskID,
			PolicyMode:        agentcredential.PolicyModeDefault,
		}

		if businessCapability(auth, "answer_herdr_pane") {
			t.Fatalf("businessCapability allowed removed answer_herdr_pane")
		}

		wantAsk := agentType == "anotherme" && ownerID != "" && participantTaskID == "" && targetKind != "document"
		if got := businessCapability(auth, "ask_herdr_pane"); got != wantAsk {
			t.Fatalf("businessCapability(ask_herdr_pane) = %v, want %v for auth=%+v", got, wantAsk, auth)
		}
	})
}

// Regression commits: 1ca578d95
func TestPropertyReadOnlySweepActionAndHerdrToolAllowlist(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		rawTool := rapid.OneOf(
			rapid.SampledFrom([]string{
				"", "   ", "\t\n",
				"doc_get", "file_read", "get", "list", "machines", "read", "status", "templates",
				"worktree_file", "worktree_list", "worktree_status", "worktree_tree",
				"exec", "run", "send", "create", "kill", "stop", "file_write", "file_edit",
				"LIST", "Read", "doc_get_all",
			}),
			rapid.String(),
		).Draw(t, "rawTool")
		padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "padL")
		padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, "padR")
		paddedTool := padL + rawTool + padR

		ctx := WithHerdrCoreTool(context.Background(), paddedTool)
		if got := HerdrCoreToolFromContext(ctx); got != strings.TrimSpace(paddedTool) {
			t.Fatalf("HerdrCoreToolFromContext(%q) = %q, want %q", paddedTool, got, strings.TrimSpace(paddedTool))
		}

		wantReadOnlyTool := readOnlyHerdrTools[strings.TrimSpace(paddedTool)]
		if got := IsReadOnlyHerdrCoreTool(paddedTool); got != wantReadOnlyTool {
			t.Fatalf("IsReadOnlyHerdrCoreTool(%q) = %v, want %v", paddedTool, got, wantReadOnlyTool)
		}

		// call_herdr_core under read_only_sweep equals IsReadOnlyHerdrCoreTool(tool) and fails closed when absent.
		if got := ReadOnlySweepAllowedAction(ctx, "call_herdr_core"); got != wantReadOnlyTool {
			t.Fatalf("ReadOnlySweepAllowedAction(tool=%q, call_herdr_core) = %v, want %v", paddedTool, got, wantReadOnlyTool)
		}
		if ReadOnlySweepAllowedAction(context.Background(), "call_herdr_core") {
			t.Fatalf("ReadOnlySweepAllowedAction(empty ctx, call_herdr_core) must fail closed")
		}

		// All other actions match the explicit read-only sweep allowlist.
		action := rapid.OneOf(
			rapid.SampledFrom(allKnownBusinessActions),
			rapid.String(),
		).Draw(t, "action")
		gotAllowed := ReadOnlySweepAllowedAction(ctx, action)
		wantAllowed := readOnlySweepAllowlist[action]
		if action == "call_herdr_core" {
			wantAllowed = wantReadOnlyTool
		}
		if gotAllowed != wantAllowed {
			t.Fatalf("ReadOnlySweepAllowedAction(action=%q, tool=%q) = %v, want %v", action, paddedTool, gotAllowed, wantAllowed)
		}
	})
}

// Regression commits: 1ca578d95
func TestPropertyBusinessCapabilityPolicyAndTaintGate(t *testing.T) {
	t.Parallel()

	genAuth := rapid.Custom(func(t *rapid.T) Authorization {
		var principal *agentcredential.Principal
		if rapid.Bool().Draw(t, "hasPrincipal") {
			principal = &agentcredential.Principal{
				AgentType:                rapid.SampledFrom([]string{"general", "anotherme", "builder", "", "unknown"}).Draw(t, "agentType"),
				UserArtifactOwnerActorID: rapid.SampledFrom([]string{"", "actor_owner"}).Draw(t, "ownerID"),
			}
		}
		return Authorization{
			Principal:         principal,
			Target:            Target{Kind: rapid.SampledFrom([]string{"", "room", "task", "document", "look_around", "thread"}).Draw(t, "targetKind"), ID: "res_1"},
			RoomID:            rapid.SampledFrom([]string{"", "room_1"}).Draw(t, "roomID"),
			ParticipantTaskID: rapid.SampledFrom([]string{"", "task_1"}).Draw(t, "taskID"),
			PolicyMode:        rapid.SampledFrom([]string{"", agentcredential.PolicyModeDefault, agentcredential.PolicyModeReadOnlySweep, "admin", "unrestricted"}).Draw(t, "policyMode"),
			ExternalAttribution: ExternalAttribution{
				ExternalNonOwner: rapid.Bool().Draw(t, "externalNonOwner"),
				AskerDisplayName: "External User",
			},
		}
	})

	t.Run("policy_mode_and_non_owner_gates", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			auth := genAuth.Draw(t, "auth")
			action := rapid.OneOf(
				rapid.SampledFrom(allKnownBusinessActions),
				rapid.SampledFrom([]string{"", "answer_herdr_pane", "unknown_action"}),
				rapid.String(),
			).Draw(t, "action")

			got := businessCapability(auth, action)

			if auth.Principal == nil && got {
				t.Fatalf("nil Principal allowed action %q", action)
			}
			if !businessAction(action) && got {
				t.Fatalf("unknown action %q was allowed", action)
			}
			if auth.Principal != nil && auth.AgentType != "general" && auth.AgentType != "anotherme" && got {
				t.Fatalf("unsupported AgentType %q allowed action %q", auth.AgentType, action)
			}
			if auth.PolicyMode != "" && auth.PolicyMode != agentcredential.PolicyModeDefault && auth.PolicyMode != agentcredential.PolicyModeReadOnlySweep && got {
				t.Fatalf("invalid PolicyMode %q allowed action %q", auth.PolicyMode, action)
			}
			if auth.PolicyMode == agentcredential.PolicyModeReadOnlySweep &&
				action != "call_herdr_core" &&
				!ReadOnlySweepAllowedAction(context.Background(), action) && got {
				t.Fatalf("read_only_sweep allowed disallowed action %q", action)
			}
			if auth.ExternalAttribution.ExternalNonOwner && externalNonOwnerBlockedAction(action) && got {
				t.Fatalf("ExternalNonOwner allowed blocked action %q (auth=%+v)", action, auth)
			}
		})
	})

	t.Run("read_only_sweep_with_external_non_owner_call_herdr_core", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			agentType := rapid.SampledFrom([]string{"general", "anotherme"}).Draw(t, "agentType")
			targetKind := rapid.SampledFrom([]string{"", "room", "look_around"}).Draw(t, "targetKind")
			auth := Authorization{
				Principal:           &agentcredential.Principal{AgentType: agentType},
				Target:              Target{Kind: targetKind, ID: "res_1"},
				PolicyMode:          agentcredential.PolicyModeReadOnlySweep,
				ExternalAttribution: ExternalAttribution{ExternalNonOwner: true, AskerDisplayName: "External"},
			}
			if businessCapability(auth, "call_herdr_core") {
				t.Fatalf("ExternalNonOwner in read_only_sweep allowed blocked action call_herdr_core (agentType=%q, targetKind=%q)", agentType, targetKind)
			}
		})
	})
}
