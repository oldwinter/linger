package store

import (
	"strings"
	"testing"
)

const (
	unqualifiedEffectiveOwnerExpr     = "COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id)"
	qualifiedEffectiveOwnerExpr       = "COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)"
	messageComputerEffectiveOwnerExpr = "COALESCE(NULLIF(registration.user_artifact_owner_actor_id, ''), NULLIF(registration.represented_human_actor_id, ''), registration.created_by_actor_id)"
)

func TestAgentRegistryEffectiveOwnerSQLInvariants(t *testing.T) {
	t.Parallel()

	t.Run("GetAgentRuntimeInheritanceSource projects effective owner columns", func(t *testing.T) {
		for _, want := range []string{
			"represented_human_actor_id",
			"user_artifact_owner_actor_id",
		} {
			if !strings.Contains(getAgentRuntimeInheritanceSource, want) {
				t.Fatalf("getAgentRuntimeInheritanceSource missing %q:\n%s", want, getAgentRuntimeInheritanceSource)
			}
		}
	})

	t.Run("GetSponsorAnotherMeRuntimeSource filters by canonical effective owner", func(t *testing.T) {
		for _, want := range []string{
			"represented_human_actor_id",
			"user_artifact_owner_actor_id",
			unqualifiedEffectiveOwnerExpr + " = $2::text",
		} {
			if !strings.Contains(getSponsorAnotherMeRuntimeSource, want) {
				t.Fatalf("getSponsorAnotherMeRuntimeSource missing %q:\n%s", want, getSponsorAnotherMeRuntimeSource)
			}
		}
		if strings.Contains(getSponsorAnotherMeRuntimeSource, "AND created_by_actor_id =") {
			t.Fatalf("getSponsorAnotherMeRuntimeSource contains raw created_by_actor_id filter:\n%s", getSponsorAnotherMeRuntimeSource)
		}
	})

	t.Run("GetAgentRegistrationForUpdate projects effective owner columns", func(t *testing.T) {
		for _, want := range []string{
			"represented_human_actor_id",
			"user_artifact_owner_actor_id",
		} {
			if !strings.Contains(getAgentRegistrationForUpdate, want) {
				t.Fatalf("getAgentRegistrationForUpdate missing %q:\n%s", want, getAgentRegistrationForUpdate)
			}
		}
	})

	t.Run("ListSponsorRuntimeFollowerActorIDs and CountSponsorGeneralAgents use effective owner", func(t *testing.T) {
		for name, sqlText := range map[string]string{
			"listSponsorRuntimeFollowerActorIDs": listSponsorRuntimeFollowerActorIDs,
			"countSponsorGeneralAgents":          countSponsorGeneralAgents,
		} {
			if !strings.Contains(sqlText, unqualifiedEffectiveOwnerExpr+"=$2::text") {
				t.Fatalf("%s missing canonical effective owner predicate:\n%s", name, sqlText)
			}
			if strings.Contains(sqlText, "AND created_by_actor_id=") {
				t.Fatalf("%s contains raw created_by_actor_id filter:\n%s", name, sqlText)
			}
		}
	})

	t.Run("ListComputerAgentModelStatuses uses effective owner", func(t *testing.T) {
		if !strings.Contains(listComputerAgentModelStatuses, qualifiedEffectiveOwnerExpr+"=$2::text") {
			t.Fatalf("listComputerAgentModelStatuses missing effective owner predicate:\n%s", listComputerAgentModelStatuses)
		}
		if strings.Contains(listComputerAgentModelStatuses, "AND registration.created_by_actor_id=") {
			t.Fatalf("listComputerAgentModelStatuses contains raw creator filter:\n%s", listComputerAgentModelStatuses)
		}
	})

	t.Run("Directory visibility and computer placement joins use effective owner", func(t *testing.T) {
		for name, sqlText := range map[string]string{
			"agentRegistrationCursorExists":       agentRegistrationCursorExists,
			"listTenantAgentsForAccount":          listTenantAgentsForAccount,
			"getVisibleAgentAvatarImage":          getVisibleAgentAvatarImage,
			"listLocalAgentComputerObservations":  listLocalAgentComputerObservations,
			"getAgentLocalComputerPlacement":      getAgentLocalComputerPlacement,
			"listAgentRunnerPlacementsOnComputer": listAgentRunnerPlacementsOnComputer,
			"listLocalModelUsersOnComputer":       listLocalModelUsersOnComputer,
		} {
			if !strings.Contains(sqlText, qualifiedEffectiveOwnerExpr) {
				t.Fatalf("%s missing %q:\n%s", name, qualifiedEffectiveOwnerExpr, sqlText)
			}
			for _, forbid := range []string{
				"registration.created_by_actor_id=caller.id",
				"registration.created_by_actor_id=$3::text",
				"computer.owner_actor_id=registration.created_by_actor_id",
			} {
				if strings.Contains(sqlText, forbid) {
					t.Fatalf("%s contains raw creator leak %q:\n%s", name, forbid, sqlText)
				}
			}
		}
	})

	t.Run("Runtime state projections include effective owner columns", func(t *testing.T) {
		for name, sqlText := range map[string]string{
			"listAgentRunnerPlacementsOnComputer":                     listAgentRunnerPlacementsOnComputer,
			"getMaterializableAgentRuntimeRegistrationByManagementID": getMaterializableAgentRuntimeRegistrationByManagementID,
			"getAgentRuntimeRegistrationForRunnerByManagementID":      getAgentRuntimeRegistrationForRunnerByManagementID,
		} {
			for _, want := range []string{
				"registration.represented_human_actor_id",
				"registration.user_artifact_owner_actor_id",
			} {
				if !strings.Contains(sqlText, want) {
					t.Fatalf("%s missing %q:\n%s", name, want, sqlText)
				}
			}
		}
	})

	t.Run("MessageDeliveredOnlyToComputer authorizes an admin-created Another Me", func(t *testing.T) {
		for _, want := range []string{
			"COALESCE(",
			"NULLIF(registration.user_artifact_owner_actor_id, '')",
			"NULLIF(registration.represented_human_actor_id, '')",
			"registration.created_by_actor_id",
			") = $2::text",
		} {
			if !strings.Contains(messageDeliveredOnlyToComputer, want) {
				t.Fatalf("messageDeliveredOnlyToComputer missing effective owner fragment %q:\n%s", want, messageDeliveredOnlyToComputer)
			}
		}
		if strings.Contains(messageDeliveredOnlyToComputer, "registration.created_by_actor_id = $2::text") {
			t.Fatalf("messageDeliveredOnlyToComputer contains raw creator ownership:\n%s", messageDeliveredOnlyToComputer)
		}
	})
}
