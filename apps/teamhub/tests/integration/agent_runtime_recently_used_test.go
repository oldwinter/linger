package integration_test

import (
	"errors"
	"net/http"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestAgentRuntimeListRecentlyUsedContextsFiltersNonActivatableAlterEgoTasks(t *testing.T) {
	allowParallelIntegrationTest(t)

	setupTaskAndMeta := func(t *testing.T, label string) (
		env *testEnv,
		alice *http.Client,
		task workItemResponse,
		workRoomID string,
		service *agentruntimestate.Service,
		alterEgoKey string,
		metaKey string,
	) {
		t.Helper()
		env, alice = newTaskWorkerEnv(t)
		suffix := label + "-" + strconv.FormatInt(time.Now().UnixNano(), 36)
		origin := createPrivateRoom(t, env, alice, "Recently used origin "+suffix, "recently-used-origin-"+suffix)
		if status, body := putRoomMember(t, env, alice, origin, "actor_acme_official", "member"); status != http.StatusOK {
			t.Fatalf("add agent to origin room status=%d body=%s", status, body)
		}
		created := createManagedTaskFixture(t, env, origin, "recently-used-"+suffix)
		workRoomID = createWorkRoomFixture(t, env, alice, created.ID, "Recently used Work Room "+suffix, "actor_acme_official")
		status, _, body := env.request(alice, http.MethodGet, "/v0/work-items/"+created.ID, nil, "")
		if status != http.StatusOK {
			t.Fatalf("get task status=%d body=%s", status, body)
		}
		decode(t, body, &task)

		service = agentruntimestate.New(env.pool)
		epoch := "recently-used-epoch-" + suffix
		startRuntimeEpoch(t, service, epoch)

		metaEnsured, err := service.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
			Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: origin},
			TargetResidency: "active",
		})
		if err != nil {
			t.Fatalf("ensure meta context: %v", err)
		}
		metaKey = metaEnsured.Context.ContextKey

		alterEgoEnsured, err := service.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
			Ref:             agentruntimestate.ContextRef{Kind: "alter_ego", AgentID: acmeOfficialAgentManagementID, TaskID: task.ID},
			TargetResidency: "active",
		})
		if err != nil {
			t.Fatalf("ensure alter_ego context: %v", err)
		}
		alterEgoKey = alterEgoEnsured.Context.ContextKey

		for idx, pair := range []struct {
			contextKey string
			inbox      string
		}{
			{contextKey: metaKey, inbox: "room:" + origin},
			{contextKey: alterEgoKey, inbox: "meta:actor_acme_official:" + task.ID},
		} {
			if _, err := service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
				ContextKey: pair.contextKey,
				Epoch:      epoch,
				Inputs: []agentruntimestate.RuntimeInput{
					runtimeInput("recent-"+label+"-"+strconv.Itoa(idx), "trusted_turn", pair.inbox, "recent run"),
				},
			}); err != nil {
				t.Fatalf("submit recent run for %s: %v", pair.contextKey, err)
			}
			// Suspend both contexts as they appear after idle timeout or restart.
			row := taskArchiveContext(t, env, pair.contextKey)
			if _, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
				ContextKey:       pair.contextKey,
				ExpectedRevision: row.StateRevision,
				TargetResidency:  "suspended",
			}); err != nil {
				t.Fatalf("suspend %s: %v", pair.contextKey, err)
			}
		}
		return env, alice, task, workRoomID, service, alterEgoKey, metaKey
	}

	t.Run("active_alter_ego_and_meta_activate_with_zero_409", func(t *testing.T) {
		env, _, _, _, service, alterEgoKey, metaKey := setupTaskAndMeta(t, "active")

		listed, err := service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts: %v", err)
		}
		if !slices.Contains(listed, alterEgoKey) || !slices.Contains(listed, metaKey) {
			t.Fatalf("expected both alter_ego (%s) and meta (%s) in recently used list, got %v", alterEgoKey, metaKey, listed)
		}
		for _, contextKey := range listed {
			row := taskArchiveContext(t, env, contextKey)
			updated, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
				ContextKey:       contextKey,
				ExpectedRevision: row.StateRevision,
				TargetResidency:  "active",
			})
			if err != nil {
				t.Fatalf("activate recently-used context %s failed (want zero 409): %v", contextKey, err)
			}
			if updated.TargetResidency != "active" {
				t.Fatalf("activated %s target_residency=%q, want active", contextKey, updated.TargetResidency)
			}
		}
	})

	t.Run("resolved_task_excluded_without_terminal_reason", func(t *testing.T) {
		env, _, task, _, service, alterEgoKey, metaKey := setupTaskAndMeta(t, "resolved")

		if _, err := env.pool.Exec(t.Context(), `
			UPDATE work_items
			SET state = 'resolved', task_execution_status = 'idle'
			WHERE id = $1
		`, task.ID); err != nil {
			t.Fatalf("mark task resolved: %v", err)
		}
		// Confirm SetContextResidency rejects activating this suspended alter_ego with ErrConflict (HTTP 409).
		row := taskArchiveContext(t, env, alterEgoKey)
		if row.TerminalReason.Valid {
			t.Fatalf("expected alter_ego terminal_reason to remain NULL, got %+v", row.TerminalReason)
		}
		if _, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:       alterEgoKey,
			ExpectedRevision: row.StateRevision,
			TargetResidency:  "active",
		}); !errors.Is(err, agentruntimestate.ErrConflict) {
			t.Fatalf("SetContextResidency on resolved task err=%v, want ErrConflict", err)
		}

		listed, err := service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts: %v", err)
		}
		if slices.Contains(listed, alterEgoKey) {
			t.Fatalf("resolved task alter_ego %s should not be listed, got %v", alterEgoKey, listed)
		}
		if !slices.Contains(listed, metaKey) {
			t.Fatalf("active meta context %s should still be listed, got %v", metaKey, listed)
		}
	})

	t.Run("deleted_or_missing_work_room_excluded", func(t *testing.T) {
		env, _, task, workRoomID, service, alterEgoKey, metaKey := setupTaskAndMeta(t, "delroom")

		if _, err := env.pool.Exec(t.Context(), `
			UPDATE rooms
			SET deletion_started_at = clock_timestamp(),
				deletion_started_by_actor_id = 'actor_acme_official',
				deleted_at = clock_timestamp(),
				deleted_by_actor_id = 'actor_acme_official'
			WHERE id = $1
		`, workRoomID); err != nil {
			t.Fatalf("soft delete work room: %v", err)
		}
		row := taskArchiveContext(t, env, alterEgoKey)
		if _, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:       alterEgoKey,
			ExpectedRevision: row.StateRevision,
			TargetResidency:  "active",
		}); !errors.Is(err, agentruntimestate.ErrConflict) {
			t.Fatalf("SetContextResidency with deleted work room err=%v, want ErrConflict", err)
		}
		listed, err := service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts after room delete: %v", err)
		}
		if slices.Contains(listed, alterEgoKey) {
			t.Fatalf("alter_ego %s with deleted work room should be excluded, got %v", alterEgoKey, listed)
		}
		if !slices.Contains(listed, metaKey) {
			t.Fatalf("meta context %s should still be listed, got %v", metaKey, listed)
		}

		// Restoring the room restores listing; deleting the work room link excludes it again.
		if _, err := env.pool.Exec(t.Context(), `
			UPDATE rooms
			SET deletion_started_at = NULL,
				deletion_started_by_actor_id = NULL,
				deleted_at = NULL,
				deleted_by_actor_id = NULL
			WHERE id = $1
		`, workRoomID); err != nil {
			t.Fatalf("restore work room: %v", err)
		}
		listed, err = service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts after room restore: %v", err)
		}
		if !slices.Contains(listed, alterEgoKey) {
			t.Fatalf("alter_ego %s should be listed once work room is restored, got %v", alterEgoKey, listed)
		}
		if _, err := env.pool.Exec(t.Context(), `
			DELETE FROM work_item_room_links WHERE work_item_id = $1 AND link_type = 'work'
		`, task.ID); err != nil {
			t.Fatalf("delete work room link: %v", err)
		}
		listed, err = service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts without work link: %v", err)
		}
		if slices.Contains(listed, alterEgoKey) {
			t.Fatalf("alter_ego %s without work room link should be excluded, got %v", alterEgoKey, listed)
		}
	})

	t.Run("archived_and_superseded_generation_excluded", func(t *testing.T) {
		env, alice, task, _, service, alterEgoKey, metaKey := setupTaskAndMeta(t, "lifecycle")

		// 1. Archived task is excluded, then unarchiving restores eligibility.
		status, _, body := env.request(alice, http.MethodPost, "/v0/work-items/"+task.ID+"/archive", map[string]any{"expected_version": task.Version}, "archive-recently-used")
		if status != http.StatusOK {
			t.Fatalf("archive task status=%d body=%s", status, body)
		}
		var archived workItemResponse
		decode(t, body, &archived)
		listed, err := service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts while archived: %v", err)
		}
		if slices.Contains(listed, alterEgoKey) {
			t.Fatalf("archived task alter_ego %s should be excluded, got %v", alterEgoKey, listed)
		}
		if !slices.Contains(listed, metaKey) {
			t.Fatalf("meta context %s should remain listed, got %v", metaKey, listed)
		}

		status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+task.ID+"/unarchive", map[string]any{"expected_version": archived.Version}, "unarchive-recently-used")
		if status != http.StatusOK {
			t.Fatalf("unarchive task status=%d body=%s", status, body)
		}
		listed, err = service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts after unarchive: %v", err)
		}
		if !slices.Contains(listed, alterEgoKey) {
			t.Fatalf("unarchived task alter_ego %s should be listed again, got %v", alterEgoKey, listed)
		}

		// 2. Advance generation to a different participant -> excluded and 409 on activate.
		advanceTaskArchiveFixtureGeneration(t, env, task.ID)
		row := taskArchiveContext(t, env, alterEgoKey)
		if _, err := service.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:       alterEgoKey,
			ExpectedRevision: row.StateRevision,
			TargetResidency:  "active",
		}); !errors.Is(err, agentruntimestate.ErrConflict) {
			t.Fatalf("SetContextResidency after generation advance err=%v, want ErrConflict", err)
		}
		listed, err = service.ListRecentlyUsedContexts(t.Context())
		if err != nil {
			t.Fatalf("ListRecentlyUsedContexts after generation advance: %v", err)
		}
		if slices.Contains(listed, alterEgoKey) {
			t.Fatalf("non-participant superseded generation alter_ego %s should be excluded, got %v", alterEgoKey, listed)
		}
		if !slices.Contains(listed, metaKey) {
			t.Fatalf("meta context %s should remain listed after generation advance, got %v", metaKey, listed)
		}
	})
}
