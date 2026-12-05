package agentauth

import (
	"context"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestRetiredBuilderCannotAcquireBusinessCapability(t *testing.T) {
	builder := Authorization{Principal: &agentcredential.Principal{AgentType: "builder"}}
	for _, tool := range []string{"send_message", "create_document", "update_agent", "apply_document_semantic_mutation"} {
		if businessCapability(builder, tool) {
			t.Fatalf("retired Builder can execute %s", tool)
		}
	}
	for _, tool := range []string{"set_agent_build_status", "update_name", "update_prompt", "update_skills", "set_profile"} {
		if businessAction(tool) {
			t.Fatalf("retired capability %s is still exposed", tool)
		}
	}
	for _, agentType := range []string{"general", "anotherme"} {
		if !businessCapability(Authorization{Principal: &agentcredential.Principal{AgentType: agentType}}, "send_message") {
			t.Fatalf("ordinary %s collaboration was rejected", agentType)
		}
	}
}

func TestAllowsRoomTargetRequiresCallerRoomContext(t *testing.T) {
	for _, test := range []struct {
		name      string
		authority Authorization
		roomID    string
		want      bool
	}{
		{name: "same Room Context", authority: Authorization{RoomID: "room_a"}, roomID: "room_a", want: true},
		{name: "no Room Context", authority: Authorization{}, roomID: "room_a"},
		{name: "another Room Context", authority: Authorization{RoomID: "room_b"}, roomID: "room_a"},
		{name: "empty target Room", authority: Authorization{RoomID: "room_a"}, roomID: ""},
		{name: "Task participant gets no other Room", authority: Authorization{RoomID: "room_work", ParticipantTaskID: "task_1"}, roomID: "room_a"},
		{name: "Task participant still needs a Room", authority: Authorization{ParticipantTaskID: "task_1"}, roomID: ""},
	} {
		if got := AllowsRoomTarget(test.authority, test.roomID); got != test.want {
			t.Errorf("%s: AllowsRoomTarget=%v want %v", test.name, got, test.want)
		}
	}
}

func TestAgentManagementActionsNeedAMetaContext(t *testing.T) {
	for _, action := range []string{"list_available_agents", "get_agent", "create_agent", "update_agent"} {
		if !businessAction(action) {
			t.Fatalf("%s is not exposed", action)
		}
		for _, agentType := range []string{"general", "anotherme"} {
			meta := Authorization{Principal: &agentcredential.Principal{AgentType: agentType}}
			if !businessCapability(meta, action) {
				t.Fatalf("%s meta cannot run %s", agentType, action)
			}
			task, document := meta, meta
			task.ParticipantTaskID = "task_1"
			document.Target.Kind = "document"
			if businessCapability(task, action) || businessCapability(document, action) {
				t.Fatalf("%s %s ran outside a meta Context", agentType, action)
			}
		}
	}
}

func TestRoomMemberAdditionNeedsTheMetaOfARoom(t *testing.T) {
	if !businessAction("add_room_member") {
		t.Fatal("add_room_member is not exposed")
	}
	for _, agentType := range []string{"general", "anotherme"} {
		principal := &agentcredential.Principal{AgentType: agentType}
		for _, test := range []struct {
			name      string
			authority Authorization
			want      bool
		}{
			{name: "Room Meta", authority: Authorization{Principal: principal, Target: Target{Kind: "room", ID: "room_1"}, RoomID: "room_1"}, want: true},
			{name: "no Context", authority: Authorization{Principal: principal}},
			{name: "Task", authority: Authorization{Principal: principal, Target: Target{Kind: "task", ID: "task_1"}, RoomID: "room_1", ParticipantTaskID: "task_1"}},
			{name: "document", authority: Authorization{Principal: principal, Target: Target{Kind: "document", ID: "document_1"}}},
		} {
			if got := businessCapability(test.authority, "add_room_member"); got != test.want {
				t.Errorf("%s %s: allowed=%v want %v", agentType, test.name, got, test.want)
			}
		}
	}
}

func TestRoomHandoffNeedsARoomMetaContext(t *testing.T) {
	if !businessAction("hand_off_to_room") {
		t.Fatal("hand_off_to_room is not exposed")
	}
	if !taskContextBlocked("hand_off_to_room") {
		t.Fatal("hand_off_to_room must remain blocked in Task Contexts")
	}
	for _, agentType := range []string{"general", "anotherme"} {
		principal := &agentcredential.Principal{AgentType: agentType}
		for _, test := range []struct {
			name      string
			authority Authorization
			want      bool
		}{
			{name: "Room Meta", authority: Authorization{Principal: principal, Target: Target{Kind: "room", ID: "room_1"}, RoomID: "room_1"}, want: true},
			{name: "no Context", authority: Authorization{Principal: principal}},
			{name: "Task", authority: Authorization{Principal: principal, Target: Target{Kind: "task", ID: "task_1"}, RoomID: "room_1", ParticipantTaskID: "task_1"}},
			{name: "document", authority: Authorization{Principal: principal, Target: Target{Kind: "document", ID: "document_1"}}},
		} {
			if got := businessCapability(test.authority, "hand_off_to_room"); got != test.want {
				t.Errorf("%s %s: allowed=%v want %v", agentType, test.name, got, test.want)
			}
		}
	}
	builder := Authorization{
		Principal: &agentcredential.Principal{AgentType: "builder"},
		Target:    Target{Kind: "room", ID: "room_1"},
		RoomID:    "room_1",
	}
	if businessCapability(builder, "hand_off_to_room") {
		t.Fatal("retired Builder must not acquire hand_off_to_room")
	}
}

func TestOwnerProfileActionsNeedAnAnotherMeWithAnOwner(t *testing.T) {
	principal := func(agentType, owner string) *agentcredential.Principal {
		return &agentcredential.Principal{AgentType: agentType, UserArtifactOwnerActorID: owner}
	}
	for _, action := range []string{"get_personal_profile", "write_personal_profile", "start_personal_profile_build", "get_account_profile", "update_account_profile"} {
		if !businessAction(action) {
			t.Fatalf("%s is not exposed", action)
		}
		for _, test := range []struct {
			name      string
			authority Authorization
			want      bool
		}{
			{name: "AnotherMe Meta", authority: Authorization{Principal: principal("anotherme", "actor_human")}, want: true},
			{name: "AnotherMe Task", authority: Authorization{Principal: principal("anotherme", "actor_human"), ParticipantTaskID: "task_1"}, want: true},
			{name: "general Agent", authority: Authorization{Principal: principal("general", "actor_human")}},
			{name: "document target", authority: Authorization{Principal: principal("anotherme", "actor_human"), Target: Target{Kind: "document", ID: "document_1"}}},
			{name: "no owner", authority: Authorization{Principal: principal("anotherme", "")}},
		} {
			if got := businessCapability(test.authority, action); got != test.want {
				t.Errorf("%s %s: allowed=%v want %v", test.name, action, got, test.want)
			}
		}
	}
}

func TestOnlyAnAnotherMeMetaAsksAboutItsOwnersHerdrAgents(t *testing.T) {
	principal := func(agentType, owner string) *agentcredential.Principal {
		return &agentcredential.Principal{AgentType: agentType, UserArtifactOwnerActorID: owner}
	}
	if !businessAction("ask_herdr_pane") {
		t.Fatal("ask_herdr_pane is not exposed")
	}
	for _, test := range []struct {
		name      string
		authority Authorization
		want      bool
	}{
		{name: "AnotherMe Meta", authority: Authorization{Principal: principal("anotherme", "actor_human")}, want: true},
		{name: "AnotherMe Task", authority: Authorization{Principal: principal("anotherme", "actor_human"), ParticipantTaskID: "task_1"}},
		{name: "general Agent", authority: Authorization{Principal: principal("general", "actor_human")}},
		{name: "document target", authority: Authorization{Principal: principal("anotherme", "actor_human"), Target: Target{Kind: "document", ID: "document_1"}}},
		{name: "no owner", authority: Authorization{Principal: principal("anotherme", "")}},
	} {
		if got := businessCapability(test.authority, "ask_herdr_pane"); got != test.want {
			t.Errorf("%s: allowed=%v want %v", test.name, got, test.want)
		}
	}
}

// Without a Composio API key the connected app actions that reach Composio
// leave the allowlist; saving a key brings them back on the next request.
// Listing grants stays allowed so the Agent can ask for the key.
func TestConnectedAppActionsNeedAComposioKey(t *testing.T) {
	configured := false
	service := New(nil)
	service.SetConnectedApps(func() bool { return configured })
	if !service.actionConfigured("list_connected_apps") {
		t.Fatal("listing grants must not need a Composio key")
	}
	appActions := []string{"search_app_tools", "execute_app_tool", "manage_auto_reminders"}
	for _, action := range appActions {
		if !businessAction(action) {
			t.Fatalf("%s is not in the allowlist", action)
		}
		if service.actionConfigured(action) {
			t.Fatalf("%s is allowed without a Composio key", action)
		}
	}
	if !service.actionConfigured("send_message") || !service.actionConfigured("create_routine") {
		t.Fatal("actions without a configuration premise must stay allowed")
	}
	configured = true
	for _, action := range appActions {
		if !service.actionConfigured(action) {
			t.Fatalf("%s is refused with a Composio key", action)
		}
	}
	if !New(nil).actionConfigured("execute_app_tool") {
		t.Fatal("a Service without the capability check must not refuse app actions")
	}
}

func TestConnectedAppAccountCheckerBypassesMissingComposioKeyForDirectGoogle(t *testing.T) {
	ctx := context.Background()
	globalConfigured := false
	directActive := false
	var checkErr error
	checkerCalls := 0

	service := New(nil)
	service.SetConnectedApps(func() bool { return globalConfigured })
	service.SetConnectedAppAccountChecker(func(_ context.Context, tenantID, accountID, action string) (bool, error) {
		checkerCalls++
		if tenantID != "tenant_1" || accountID != "acct_1" {
			return false, nil
		}
		if checkErr != nil {
			return false, checkErr
		}
		return directActive, nil
	})

	// Neither Composio nor Direct Google active: all connected-app actions require a Composio key.
	for _, action := range []string{"search_app_tools", "execute_app_tool", "manage_auto_reminders"} {
		if err := service.checkActionConfiguredForAccount(ctx, "tenant_1", "acct_1", action); !errors.Is(err, ErrProviderKeyRequired) {
			t.Fatalf("%s without providers = %v, want ErrProviderKeyRequired", action, err)
		}
	}
	if checkerCalls != 2 {
		t.Fatalf("checkerCalls = %d, want 2 (manage_auto_reminders must not call account fallback)", checkerCalls)
	}

	// Direct Google active for this account: search_app_tools and execute_app_tool succeed,
	// while manage_auto_reminders still requires a Composio/Feishu provider key.
	directActive = true
	for _, action := range []string{"search_app_tools", "execute_app_tool"} {
		if err := service.checkActionConfiguredForAccount(ctx, "tenant_1", "acct_1", action); err != nil {
			t.Fatalf("%s with active Direct Google = %v, want nil", action, err)
		}
	}
	// Explicit non-Google/non-Feishu app keys still require a Composio key even
	// when Direct Google OAuth is active for this account.
	callsBeforeNonGoogle := checkerCalls
	for _, appKey := range []string{"slack", "linear", "notion", "github"} {
		appCtx := WithConnectedAppKey(ctx, appKey)
		if err := service.checkActionConfiguredForAccount(appCtx, "tenant_1", "acct_1", "search_app_tools"); !errors.Is(err, ErrProviderKeyRequired) {
			t.Fatalf("search_app_tools(app_key=%q) with only Direct Google = %v, want ErrProviderKeyRequired", appKey, err)
		}
	}
	if checkerCalls != callsBeforeNonGoogle {
		t.Fatalf("non-Google app keys should fail fast with ErrProviderKeyRequired without calling account checker, got %d calls", checkerCalls-callsBeforeNonGoogle)
	}
	// Direct Google and Feishu Mail app keys pass the account-level check when Direct Google is active.
	for _, appKey := range []string{"gmail", "google_calendar", "googledrive", "feishu_mail"} {
		appCtx := WithConnectedAppKey(ctx, appKey)
		if err := service.checkActionConfiguredForAccount(appCtx, "tenant_1", "acct_1", "search_app_tools"); err != nil {
			t.Fatalf("search_app_tools(app_key=%q) with active Direct Google = %v, want nil", appKey, err)
		}
	}
	if err := service.checkActionConfiguredForAccount(ctx, "tenant_1", "acct_1", "manage_auto_reminders"); !errors.Is(err, ErrProviderKeyRequired) {
		t.Fatalf("manage_auto_reminders with only Direct Google = %v, want ErrProviderKeyRequired", err)
	}
	// Another account without Direct Google OAuth still gets ErrProviderKeyRequired.
	if err := service.checkActionConfiguredForAccount(ctx, "tenant_1", "acct_other", "execute_app_tool"); !errors.Is(err, ErrProviderKeyRequired) {
		t.Fatalf("execute_app_tool for inactive account = %v, want ErrProviderKeyRequired", err)
	}
	// Missing Sponsor account ID never bypasses the provider key check.
	if err := service.checkActionConfiguredForAccount(ctx, "tenant_1", "", "execute_app_tool"); !errors.Is(err, ErrProviderKeyRequired) {
		t.Fatalf("execute_app_tool without sponsor account = %v, want ErrProviderKeyRequired", err)
	}

	// Checker errors propagate rather than collapsing to ErrProviderKeyRequired.
	sentinel := errors.New("temporary db failure")
	checkErr = sentinel
	if err := service.checkActionConfiguredForAccount(ctx, "tenant_1", "acct_1", "execute_app_tool"); !errors.Is(err, sentinel) {
		t.Fatalf("execute_app_tool on checker error = %v, want %v", err, sentinel)
	}

	// When a global provider (Composio/Feishu) is configured, the fallback checker is skipped.
	checkErr = nil
	globalConfigured = true
	callsBefore := checkerCalls
	for _, action := range []string{"search_app_tools", "execute_app_tool", "manage_auto_reminders", "list_connected_apps"} {
		if err := service.checkActionConfiguredForAccount(ctx, "tenant_1", "acct_1", action); err != nil {
			t.Fatalf("%s with global provider = %v, want nil", action, err)
		}
	}
	if checkerCalls != callsBefore {
		t.Fatalf("global provider called account fallback %d times, want 0", checkerCalls-callsBefore)
	}
}

func TestSpecialistMobilizationActionsRequireRoomOrMetaContext(t *testing.T) {
	for _, action := range []string{"dispatch_agent", "trigger_look_around_run"} {
		if !businessAction(action) {
			t.Fatalf("%s is not in businessAction allowlist", action)
		}
		if !taskContextBlocked(action) {
			t.Fatalf("%s must be blocked in Task Context", action)
		}
	}
	for _, agentType := range []string{"general", "anotherme"} {
		principal := &agentcredential.Principal{AgentType: agentType}
		roomMeta := Authorization{Principal: principal, Target: Target{Kind: "room", ID: "room_1"}, RoomID: "room_1"}
		noCtx := Authorization{Principal: principal}
		taskCtx := Authorization{Principal: principal, Target: Target{Kind: "task", ID: "task_1"}, RoomID: "room_1", ParticipantTaskID: "task_1"}
		docCtx := Authorization{Principal: principal, Target: Target{Kind: "document", ID: "doc_1"}}

		if !businessCapability(roomMeta, "dispatch_agent") {
			t.Fatalf("%s Room Meta cannot run dispatch_agent", agentType)
		}
		if businessCapability(noCtx, "dispatch_agent") || businessCapability(taskCtx, "dispatch_agent") || businessCapability(docCtx, "dispatch_agent") {
			t.Fatalf("%s dispatch_agent allowed outside Room Meta", agentType)
		}
		if !businessCapability(roomMeta, "trigger_look_around_run") || !businessCapability(noCtx, "trigger_look_around_run") {
			t.Fatalf("%s Meta cannot run trigger_look_around_run", agentType)
		}
		if businessCapability(taskCtx, "trigger_look_around_run") || businessCapability(docCtx, "trigger_look_around_run") {
			t.Fatalf("%s trigger_look_around_run allowed in Task or Document Context", agentType)
		}
	}
	builder := Authorization{
		Principal: &agentcredential.Principal{AgentType: "builder"},
		Target:    Target{Kind: "room", ID: "room_1"},
		RoomID:    "room_1",
	}
	if businessCapability(builder, "dispatch_agent") || businessCapability(builder, "trigger_look_around_run") {
		t.Fatal("retired Builder must not acquire specialist mobilization actions")
	}
}

func TestReadOnlySweepAllowlistEnforcesStrictServerSideReadOnlyBoundary(t *testing.T) {
	ctx := context.Background()
	allowed := []string{
		"create_look_around_suggestion",
		"get_look_around_config",
		"list_look_around_suggestions",
		"list_routines",
		"list_agent_templates",
		"list_available_agents",
		"get_agent",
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
		"list_subscription_accounts",
		"read_subscription_accounts_usage",
		"list_external_askers",
		"list_external_channel_bindings",
		"list_external_conversation_links",
		"get_document_comment_thread",
		"search_knowledge",
		"read_knowledge",
		"list_tracking_items",
	}
	for _, action := range allowed {
		if !ReadOnlySweepAllowed(ctx, action) {
			t.Errorf("ReadOnlySweepAllowed(%q) = false, want true", action)
		}
	}

	denied := []string{
		"send_message",
		"send_message_sequence",
		"send_direct_message",
		"hand_off_to_room",
		"send_emoji",
		"ask_user",
		"create_document",
		"apply_document_semantic_mutation",
		"create_room",
		"add_room_member",
		"create_routine",
		"update_routine",
		"delete_routine",
		"pause_routine",
		"enable_routine",
		"run_routine",
		"create_task",
		"send_task",
		"stop_task",
		"update_task",
		"dispatch_agent",
		"create_agent",
		"update_agent",
		"export_agent_package",
		"import_agent_package",
		"execute_app_tool",
		"manage_auto_reminders",
		"write_personal_profile",
		"update_account_profile",
		"create_webhook",
		"update_webhook",
		"delete_webhook",
		"rotate_webhook_secret",
		"update_look_around_config",
		"trigger_look_around_run",
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"prepare_external_reply",
		"upload_artifacts",
		"upload_artifact_tree",
		"add_tracking_item",
		"update_tracking_item",
		"complete_tracking_item",
		"call_herdr_core",
	}
	for _, action := range denied {
		if ReadOnlySweepAllowed(ctx, action) {
			t.Errorf("ReadOnlySweepAllowed(%q) = true, want false", action)
		}
	}

	for _, tool := range []string{"status", "list", "get", "read", "templates", "machines", "file_read", "doc_get"} {
		if !ReadOnlySweepAllowed(WithHerdrCoreTool(ctx, tool), "call_herdr_core") {
			t.Errorf("call_herdr_core read tool %q was denied under read_only_sweep", tool)
		}
	}
	for _, tool := range []string{"send", "exec", "create", "kill", "file_write", "doc_edit", ""} {
		if ReadOnlySweepAllowed(WithHerdrCoreTool(ctx, tool), "call_herdr_core") {
			t.Errorf("call_herdr_core write/unknown tool %q was allowed under read_only_sweep", tool)
		}
	}
}

func TestSensitiveLegacyWriteActionCoversPrivilegedWrites(t *testing.T) {
	sensitive := []string{
		"create_room",
		"send_direct_message",
		"dispatch_agent",
		"create_task",
		"execute_app_tool",
		"prepare_external_reply",
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"create_webhook",
		"delete_webhook",
		"update_look_around_config",
		"trigger_look_around_run",
		"create_look_around_suggestion",
		"export_agent_package",
		"import_agent_package",
	}
	for _, action := range sensitive {
		if !SensitiveLegacyWriteAction(action) {
			t.Errorf("SensitiveLegacyWriteAction(%q) = false, want true", action)
		}
	}
	for _, readOnly := range []string{"list_available_agents", "list_routines", "list_connected_apps", "search_knowledge", "web_search"} {
		if SensitiveLegacyWriteAction(readOnly) {
			t.Errorf("SensitiveLegacyWriteAction(%q) = true, want false", readOnly)
		}
	}
}
