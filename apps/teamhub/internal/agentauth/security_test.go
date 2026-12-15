package agentauth

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestServiceConcurrentConfigAndFailClosedGuards(t *testing.T) {
	var nilSvc *Service
	nilSvc.SetSigningKey([]byte("secret"))
	nilSvc.SetClock(time.Now)
	nilSvc.SetConnectedApps(func() bool { return true })
	nilSvc.SetConnectedAppAccountChecker(func(context.Context, string, string, string) (bool, error) { return true, nil })
	if _, err := nilSvc.Authorize(context.Background(), "th_agent_x", "send_message"); !errors.Is(err, ErrCredentialInvalid) {
		t.Fatalf("nil Authorize err=%v, want ErrCredentialInvalid", err)
	}
	if _, err := nilSvc.AuthorizeInTx(context.Background(), nil, "th_agent_x", "send_message"); !errors.Is(err, ErrCredentialInvalid) {
		t.Fatalf("nil AuthorizeInTx err=%v, want ErrCredentialInvalid", err)
	}
	if nilSvc.actionConfigured("send_message") {
		t.Fatal("nil Service.actionConfigured returned true")
	}
	if err := nilSvc.checkActionConfiguredForAccount(context.Background(), "t1", "a1", "execute_app_tool"); !errors.Is(err, ErrProviderKeyRequired) {
		t.Fatalf("nil checkActionConfiguredForAccount err=%v, want ErrProviderKeyRequired", err)
	}

	svc := New(nil)
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				svc.SetSigningKey([]byte("0123456789abcdef0123456789abcdef"))
				svc.SetClock(time.Now)
				configured := (idx+j)%2 == 0
				svc.SetConnectedApps(func() bool { return configured })
				svc.SetConnectedAppAccountChecker(func(context.Context, string, string, string) (bool, error) {
					return configured, nil
				})
				_ = svc.actionConfigured("execute_app_tool")
				_ = svc.checkActionConfiguredForAccount(context.Background(), "t1", "a1", "execute_app_tool")
				_, _ = svc.AuthorizeInTx(context.Background(), nil, "th_agent_invalid", "manage_auto_reminders")
			}
		}(i)
	}
	wg.Wait()
}

func TestBusinessCapabilityAndTargetShapeFailClosed(t *testing.T) {
	// Nil principal must fail closed without panicking.
	if businessCapability(Authorization{}, "send_message") {
		t.Fatal("nil Principal passed businessCapability")
	}
	// Unknown action must fail closed instead of falling through default.
	validAuth := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "general"},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if businessCapability(validAuth, "nonexistent_future_action") {
		t.Fatal("unknown action passed businessCapability")
	}
	// Unknown PolicyMode must fail closed.
	unknownPolicy := validAuth
	unknownPolicy.PolicyMode = "admin_override"
	if businessCapability(unknownPolicy, "send_message") {
		t.Fatal("unknown PolicyMode passed businessCapability")
	}

	// Target shape validation.
	for _, badTarget := range []Target{
		{Kind: "", ID: "dangling_id"},
		{Kind: "room", ID: ""},
		{Kind: "room", ID: " room_1 "},
		{Kind: "room", ID: "room\x001"},
		{Kind: "room", ID: "room\r\n1"},
		{Kind: "room", ID: strings.Repeat("a", 257)},
		{Kind: "look_around", ID: ""},
		{Kind: "document", ID: "bad\xffutf8"},
	} {
		if validTargetShape(badTarget) {
			t.Errorf("validTargetShape(%+v) = true, want false", badTarget)
		}
	}
	for _, goodTarget := range []Target{
		{Kind: "", ID: ""},
		{Kind: "room", ID: "room_123"},
		{Kind: "look_around", ID: "la_run_1"},
	} {
		if !validTargetShape(goodTarget) {
			t.Errorf("validTargetShape(%+v) = false, want true", goodTarget)
		}
	}
}

func TestExternalNonOwnerAndStage1HardeningPolicies(t *testing.T) {
	for _, action := range []string{
		"write_personal_profile",
		"start_personal_profile_build",
		"update_account_profile",
		"manage_auto_reminders",
		"drop_proactive_subscription",
		"ask_herdr_pane",
		"ask_herdr_core_terminal",
		"call_herdr_core",
		"request_computer_permission",
		"request_browser_connection",
		"request_secure_form",
		"add_room_member",
		"hand_off_to_room",
		"create_room",
		"create_team_md",
	} {
		if !externalNonOwnerBlockedAction(action) {
			t.Errorf("externalNonOwnerBlockedAction(%q) = false, want true", action)
		}
		tainted := Authorization{
			Principal: &agentcredential.Principal{
				AgentType:                "anotherme",
				UserArtifactOwnerActorID: "actor_owner",
			},
			Target:              Target{Kind: "room", ID: "room_1"},
			RoomID:              "room_1",
			PolicyMode:          agentcredential.PolicyModeDefault,
			ExternalAttribution: ExternalAttribution{ExternalNonOwner: true, AskerDisplayName: "External Eve"},
		}
		if businessCapability(tainted, action) {
			t.Errorf("tainted external non-Owner acquired %q", action)
		}
	}

	// Mutating herdr-core calls and terminal asks are Stage 1 sensitive writes;
	// read-only herdr-core inspection tools remain read actions.
	if !stage1SensitiveWriteAction(context.Background(), "call_herdr_core") {
		t.Fatal("call_herdr_core without tool name must be treated as sensitive write")
	}
	if !stage1SensitiveWriteAction(WithHerdrCoreTool(context.Background(), "exec"), "call_herdr_core") {
		t.Fatal("mutating herdr-core tool exec must be treated as sensitive write")
	}
	if stage1SensitiveWriteAction(WithHerdrCoreTool(context.Background(), "list"), "call_herdr_core") {
		t.Fatal("read-only herdr-core tool list should not be treated as sensitive write")
	}
	for _, action := range []string{"ask_herdr_pane", "ask_herdr_core_terminal"} {
		if !stage1SensitiveWriteAction(context.Background(), action) {
			t.Errorf("stage1SensitiveWriteAction(%q) = false, want true", action)
		}
	}
}

func TestReceiptValidationRejectsCollisionAndMalformedInputs(t *testing.T) {
	validPrincipal := &agentcredential.Principal{AgentActorID: "actor_agent_1", CredentialID: "cred_1"}
	validHash := []byte{1, 2, 3, 4}

	if _, _, err := LookupReceipt(context.Background(), nil, validPrincipal, "create_task", "inv_1", validHash); !errors.Is(err, ErrInvalid) {
		t.Fatalf("nil tx LookupReceipt err=%v, want ErrInvalid", err)
	}
	if err := SaveReceipt(context.Background(), nil, validPrincipal, "create_task", "inv_1", validHash, Receipt{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("nil tx SaveReceipt err=%v, want ErrInvalid", err)
	}

	for _, tc := range []struct {
		name string
		p    *agentcredential.Principal
		op   string
		id   string
		hash []byte
	}{
		{"nil principal", nil, "create_task", "inv_1", validHash},
		{"empty actor id", &agentcredential.Principal{AgentActorID: ""}, "create_task", "inv_1", validHash},
		{"pipe in actor id", &agentcredential.Principal{AgentActorID: "a|b"}, "create_task", "inv_1", validHash},
		{"empty operation", validPrincipal, "", "inv_1", validHash},
		{"pipe in operation", validPrincipal, "create|task", "inv_1", validHash},
		{"pipe in invocation id", validPrincipal, "create_task", "inv|1", validHash},
		{"nul in invocation id", validPrincipal, "create_task", "inv\x001", validHash},
		{"oversized invocation id", validPrincipal, "create_task", strings.Repeat("x", maxReceiptIDBytes+1), validHash},
		{"empty hash for deduplicated id", validPrincipal, "create_task", "inv_1", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := validateReceiptKey(tc.p, tc.op, tc.id, tc.hash); !errors.Is(err, ErrInvalid) {
				t.Fatalf("validateReceiptKey(%s) err=%v, want ErrInvalid", tc.name, err)
			}
		})
	}

	// Valid deduplicated and non-deduplicated keys pass validation.
	if key, err := validateReceiptKey(validPrincipal, "create_task", "inv_1", validHash); err != nil || key.Key != "inv_1" {
		t.Fatalf("valid deduplicated receipt key failed: key=%+v err=%v", key, err)
	}
	if key, err := validateReceiptKey(validPrincipal, "create_task", "", nil); err != nil || key.Key != "" {
		t.Fatalf("valid non-deduplicated receipt key failed: key=%+v err=%v", key, err)
	}
}
