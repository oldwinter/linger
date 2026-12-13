package integration_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestAgentRuntimeListRecentlyUsedContextsMatchesResidencyEligibility(t *testing.T) {
	allowParallelIntegrationTest(t)

	setupAlterEgo := func(t *testing.T, instance string) (*testEnv, workItemResponse, *agentruntimestate.Service, string, agentruntimestate.Context) {
		t.Helper()
		env, _, task, service, contextKey := newTaskArchiveContextFixture(t)
		startRuntimeEpoch(t, service, instance)
		if _, err := service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
			ContextKey: contextKey,
			Epoch:      instance,
			Inputs: []agentruntimestate.RuntimeInput{
				runtimeInput("recent-alter-ego-turn", "trusted_turn", "meta:actor_acme_official:"+task.ID, "execute task"),
			},
		}); err != nil {
			t.Fatalf("submit alter_ego turn: %v", err)
		}
		current, err := service.GetContext(t.Context(), contextKey)
		if err != nil {
			t.Fatalf("get alter_ego Context: %v", err)
		}
		suspended, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:       contextKey,
			ExpectedRevision: current.StateRevision,
			TargetResidency:  "suspended",
		})
		if err != nil {
			t.Fatalf("suspend alter_ego Context: %v", err)
		}
		return env, task, service, contextKey, suspended
	}

	assertListed := func(t *testing.T, service *agentruntimestate.Service, contextKey string, want bool, label string) {
		t.Helper()
		rows, err := service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("%s: list recently used Contexts: %v", label, err)
		}
		if got := slices.Contains(rows, contextKey); got != want {
			t.Fatalf("%s: ListRecentlyUsedContexts contains %s = %v, want %v (rows=%+v)", label, contextKey, got, want, rows)
		}
	}

	assertResidencyActivateConflict := func(t *testing.T, service *agentruntimestate.Service, contextKey string, expectedRevision int64, label string) {
		t.Helper()
		if _, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:       contextKey,
			ExpectedRevision: expectedRevision,
			TargetResidency:  "active",
		}); !errors.Is(err, agentruntimestate.ErrConflict) {
			t.Fatalf("%s: SetContextResidency(active) err = %v, want ErrConflict", label, err)
		}
	}

	t.Run("active_and_reversible_task_ineligibility", func(t *testing.T) {
		env, task, service, contextKey, suspended := setupAlterEgo(t, "recently-used-reversible")

		// Active alter_ego Task Context is listed and activates cleanly without 409.
		assertListed(t, service, contextKey, true, "active task generation")
		activated, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:       contextKey,
			ExpectedRevision: suspended.StateRevision,
			TargetResidency:  "active",
		})
		if err != nil {
			t.Fatalf("active task residency restore failed: %v", err)
		}
		suspended, err = service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:       contextKey,
			ExpectedRevision: activated.StateRevision,
			TargetResidency:  "suspended",
		})
		if err != nil {
			t.Fatalf("re-suspend alter_ego Context: %v", err)
		}

		// Resolved Task (state='resolved', task_execution_status='idle') must be excluded.
		if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET task_execution_status='idle', state='resolved', resolution='completed' WHERE id=$1`, task.ID); err != nil {
			t.Fatal(err)
		}
		assertListed(t, service, contextKey, false, "resolved task")
		assertResidencyActivateConflict(t, service, contextKey, suspended.StateRevision, "resolved task")
		if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET task_execution_status='running', state='in_progress', resolution=NULL WHERE id=$1`, task.ID); err != nil {
			t.Fatal(err)
		}
		assertListed(t, service, contextKey, true, "reopened task")

		// Archived Task (archived_at IS NOT NULL) must be excluded.
		if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET archived_at=clock_timestamp() WHERE id=$1`, task.ID); err != nil {
			t.Fatal(err)
		}
		assertListed(t, service, contextKey, false, "archived task")
		assertResidencyActivateConflict(t, service, contextKey, suspended.StateRevision, "archived task")
		if _, err := env.pool.Exec(t.Context(), `UPDATE work_items SET archived_at=NULL WHERE id=$1`, task.ID); err != nil {
			t.Fatal(err)
		}
		assertListed(t, service, contextKey, true, "unarchived task")

		// Deleted Work Room must be excluded.
		var workRoomID string
		if err := env.pool.QueryRow(t.Context(), `SELECT room_id FROM work_item_room_links WHERE work_item_id=$1 AND link_type='work'`, task.ID).Scan(&workRoomID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			UPDATE rooms
			SET deletion_started_at=clock_timestamp(),
			    deletion_started_by_actor_id='actor_acme_alice',
			    deleted_at=clock_timestamp(),
			    deleted_by_actor_id='actor_acme_alice'
			WHERE id=$1`, workRoomID); err != nil {
			t.Fatal(err)
		}
		assertListed(t, service, contextKey, false, "deleted work room")
		assertResidencyActivateConflict(t, service, contextKey, suspended.StateRevision, "deleted work room")
		if _, err := env.pool.Exec(t.Context(), `
			UPDATE rooms
			SET deletion_started_at=NULL,
			    deletion_started_by_actor_id=NULL,
			    deleted_at=NULL,
			    deleted_by_actor_id=NULL
			WHERE id=$1`, workRoomID); err != nil {
			t.Fatal(err)
		}
		assertListed(t, service, contextKey, true, "restored work room")
	})

	t.Run("terminated_task_generation", func(t *testing.T) {
		env, task, service, contextKey, suspended := setupAlterEgo(t, "recently-used-terminal-gen")
		assertListed(t, service, contextKey, true, "before terminal_at")
		if _, err := env.pool.Exec(t.Context(), `ALTER TABLE task_execution_generations DROP CONSTRAINT IF EXISTS task_execution_generations_open_check`); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `UPDATE task_execution_generations SET terminal_status='terminated', terminal_reason_code='test_terminal', terminal_at=clock_timestamp() WHERE task_id=$1 AND generation=1`, task.ID); err != nil {
			t.Fatal(err)
		}
		assertListed(t, service, contextKey, false, "terminated task generation")
		assertResidencyActivateConflict(t, service, contextKey, suspended.StateRevision, "terminated task generation")
	})

	t.Run("superseded_generation_participant", func(t *testing.T) {
		env, task, service, contextKey, suspended := setupAlterEgo(t, "recently-used-superseded-gen")
		assertListed(t, service, contextKey, true, "before generation advance")
		advanceTaskArchiveFixtureGeneration(t, env, task.ID)
		assertListed(t, service, contextKey, false, "superseded generation participant")
		assertResidencyActivateConflict(t, service, contextKey, suspended.StateRevision, "superseded generation participant")
	})
}
