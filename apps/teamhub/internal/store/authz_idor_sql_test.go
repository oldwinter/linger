package store

import (
	"strings"
	"testing"
)

func TestAuthorizeReadQueriesEnforceSponsorOrRepresentedHumanOwnership(t *testing.T) {
	t.Parallel()

	t.Run("AuthorizeExternalChannelRead restricts private agents and AnotherMe", func(t *testing.T) {
		for _, want := range []string{
			"COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)::text AS sponsor_actor_id",
			"COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id",
			"registration.agent_type = 'general' AND registration.visibility_scope = 'workspace'",
		} {
			if !strings.Contains(authorizeExternalChannelRead, want) {
				t.Fatalf("authorizeExternalChannelRead missing %q:\n%s", want, authorizeExternalChannelRead)
			}
		}
		if strings.Contains(authorizeExternalChannelRead, "registration.created_by_actor_id = caller.id") {
			t.Fatalf("authorizeExternalChannelRead must not authorize via raw created_by_actor_id:\n%s", authorizeExternalChannelRead)
		}
	})

	t.Run("AuthorizeAgentLookAroundRead restricts private agents and AnotherMe", func(t *testing.T) {
		for _, want := range []string{
			"COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id",
			"registration.agent_type = 'general' AND registration.visibility_scope = 'workspace'",
		} {
			if !strings.Contains(authorizeAgentLookAroundRead, want) {
				t.Fatalf("authorizeAgentLookAroundRead missing %q:\n%s", want, authorizeAgentLookAroundRead)
			}
		}
		if strings.Contains(authorizeAgentLookAroundRead, "registration.created_by_actor_id = caller.id") {
			t.Fatalf("authorizeAgentLookAroundRead must not authorize via raw created_by_actor_id:\n%s", authorizeAgentLookAroundRead)
		}
	})

	t.Run("ListOpenAgentSuggestionsForHuman mirrors AuthorizeAgentLookAroundRead", func(t *testing.T) {
		for _, want := range []string{
			"registration.status = 'active'",
			"registration.agent_type IN ('general', 'anotherme')",
			"caller.kind = 'human'",
			"COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id",
			"registration.agent_type = 'general' AND registration.visibility_scope = 'workspace'",
		} {
			if !strings.Contains(listOpenAgentSuggestionsForHuman, want) {
				t.Fatalf("listOpenAgentSuggestionsForHuman missing %q:\n%s", want, listOpenAgentSuggestionsForHuman)
			}
		}
		if strings.Contains(listOpenAgentSuggestionsForHuman, "registration.created_by_actor_id = caller.id") {
			t.Fatalf("listOpenAgentSuggestionsForHuman must not authorize via raw created_by_actor_id:\n%s", listOpenAgentSuggestionsForHuman)
		}
	})

	t.Run("AuthorizeAgentSkillBinding restricts private agents and AnotherMe", func(t *testing.T) {
		for _, want := range []string{
			"COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id",
			"registration.agent_type='general' AND registration.visibility_scope='workspace'",
		} {
			if !strings.Contains(authorizeAgentSkillBinding, want) {
				t.Fatalf("authorizeAgentSkillBinding missing %q:\n%s", want, authorizeAgentSkillBinding)
			}
		}
		if strings.Contains(authorizeAgentSkillBinding, "registration.created_by_actor_id=caller.id") {
			t.Fatalf("authorizeAgentSkillBinding must not authorize via raw created_by_actor_id:\n%s", authorizeAgentSkillBinding)
		}
	})
}
