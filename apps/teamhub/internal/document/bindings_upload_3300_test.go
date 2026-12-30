package document

import (
	"strings"
	"testing"
)

func TestHumanVisibleWorkItemGuard3300Invariants(t *testing.T) {
	t.Parallel()

	visSQL := humanVisibleWorkItemSQL("actor.id")
	for _, want := range []string{
		"item.kind <> 'task'",
		"item.created_by_actor_id=actor.id",
		"task_room.deleted_at IS NULL",
		"task_room.deletion_started_at IS NULL",
		"task_access_room.id=COALESCE(task_room.parent_room_id, task_room.id)",
		"task_access_room.deleted_at IS NULL",
		"task_access_room.deletion_started_at IS NULL",
		"task_access_room.parent_room_id IS NULL",
		"room_actor_participating(task_access_room.id, actor.id)",
		"COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id)=actor.id",
	} {
		if !strings.Contains(visSQL, want) {
			t.Fatalf("humanVisibleWorkItemSQL missing %q:\n%s", want, visSQL)
		}
	}

	emSQL := humanEnterpriseMembershipActiveSQL("actor")
	for _, want := range []string{
		"enterprise_memberships em",
		"em.tenant_id=actor.tenant_id",
		"em.actor_id=actor.id",
		"em.account_id=actor.account_id",
		"em.status IN ('suspended', 'offboarded')",
	} {
		if !strings.Contains(emSQL, want) {
			t.Fatalf("humanEnterpriseMembershipActiveSQL missing %q:\n%s", want, emSQL)
		}
	}
}
