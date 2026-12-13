package app

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
)

func TestAppActionPolicyTableCrossCheck(t *testing.T) {
	t.Parallel()

	policies := agentauth.AllActionPolicies()
	if len(policies) == 0 {
		t.Fatal("AllActionPolicies returned empty table")
	}

	for action, policy := range policies {
		if err := agentauth.ValidateActionPolicy(action, policy); err != nil {
			t.Errorf("policy %q failed validation: %v", action, err)
		}
	}

	// Representative existing app-layer actions must remain registered.
	for _, action := range []string{
		"send_message",
		"create_document",
		"create_task",
		"dispatch_agent",
		"execute_app_tool",
		"read_computer_permissions",
		"call_herdr_core",
		"allow_external_asker",
		"search_knowledge",
		"wiki_sync_export",
		"wiki_sync_pull",
		"wiki_garden_export",
		"wiki_propose",
		"jury_guard",
		"jury_run",
		"jury_post_verdict",
	} {
		if _, ok := agentauth.LookupActionPolicy(action); !ok {
			t.Errorf("expected pre-Wave-0 action %q in ActionPolicyTable", action)
		}
	}

	// Unregistered actions must fail closed.
	if _, ok := agentauth.LookupActionPolicy("wave1_unregistered_action"); ok {
		t.Fatal("unregistered action must not be present in ActionPolicyTable")
	}
}
