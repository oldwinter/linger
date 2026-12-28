package taskdelegation

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

func normalizeSystemInputBody(body string) string {
	body = strings.TrimSpace(body)
	if runes := []rune(body); len(runes) > taskexecution.MaxTaskInputRunes {
		body = string(runes[:taskexecution.MaxTaskInputRunes-len("\n[truncated]")]) + "\n[truncated]"
	}
	return body
}

// SendDecisionSystemInput wakes a delegated Task's AlterEgo with one decision
// notice at most once per (decisionID, noticeStatus). Inside the same
// transaction as AppendTaskInput it checks:
//  1. command_replays scoped by (agentManagementID, taskID, decisionID, noticeStatus)
//     (and legacy single-key receipts for non-succeeded notices so a later
//     succeeded correction after unfenced failure is still delivered once), and
//  2. legacy persisted system inputs in task_input_revisions while holding the
//     work_items row lock (LockTaskExecutionSnapshot), so any notice already
//     written by an unmodified BASE replica via SendSystemInput is detected,
//     backfilled into command_replays, and never duplicated.
//
// Rolling-cutover invariant: BASE->new (including concurrent BASE-locked-first)
// and new->new deliveries are strictly deduplicated per (decisionID, noticeStatus).
// Unmodified BASE SendSystemInput performs no idempotency check of its own, so a
// paused legacy goroutine that has not yet acquired LockTaskExecutionSnapshot
// before a new replica commits could still append once until all replicas run
// this version.
func (s *Service) SendDecisionSystemInput(
	ctx context.Context,
	decisionID, noticeStatus, agentManagementID, taskID, body string,
) (ChangeResult, error) {
	decisionID = strings.TrimSpace(decisionID)
	if decisionID == "" {
		return s.SendSystemInput(ctx, agentManagementID, taskID, body)
	}
	if s == nil || s.pool == nil {
		return ChangeResult{}, ErrUnavailable
	}
	agentManagementID = strings.TrimSpace(agentManagementID)
	taskID = strings.TrimSpace(taskID)
	body = normalizeSystemInputBody(body)
	if agentManagementID == "" || taskID == "" || body == "" {
		return ChangeResult{}, ErrInvalid
	}
	noticeStatus = strings.TrimSpace(noticeStatus)
	if noticeStatus == "" {
		noticeStatus = "final"
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ChangeResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	operation := "deliverDecisionNotice:" + taskID
	idemKey := idempotency.AgentKey(agentManagementID, operation, decisionID+":"+noticeStatus)
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return ChangeResult{}, err
	}
	if _, _, found, err := idempotency.Stored(ctx, tx, idemKey); err != nil {
		return ChangeResult{}, err
	} else if found {
		if err := tx.Commit(ctx); err != nil {
			return ChangeResult{}, err
		}
		return ChangeResult{TaskID: taskID, Delivery: "replayed", Replay: true}, nil
	}
	// Back-compat with prior single-key receipts: suppress duplicate non-succeeded
	// notices while still permitting a succeeded correction notice once.
	if noticeStatus != "succeeded" {
		legacyKey := idempotency.AgentKey(agentManagementID, operation, decisionID)
		if _, _, found, err := idempotency.Stored(ctx, tx, legacyKey); err != nil {
			return ChangeResult{}, err
		} else if found {
			if err := tx.Commit(ctx); err != nil {
				return ChangeResult{}, err
			}
			return ChangeResult{TaskID: taskID, Delivery: "replayed", Replay: true}, nil
		}
	}

	queries := store.New(tx)
	if _, err := queries.GetDelegatedTaskForAlterEgo(ctx, store.GetDelegatedTaskForAlterEgoParams{
		AgentManagementID: agentManagementID, TaskID: taskID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return ChangeResult{}, ErrNotFound
	} else if err != nil {
		return ChangeResult{}, err
	}
	// Acquire the same work_items row lock that BASE SendSystemInput acquires via
	// AppendTaskInput so an in-flight legacy delivery commits before we inspect
	// task_input_revisions.
	if _, err := queries.LockTaskExecutionSnapshot(ctx, taskID); errors.Is(err, pgx.ErrNoRows) {
		return ChangeResult{}, ErrNotFound
	} else if err != nil {
		return ChangeResult{}, err
	}

	reqHash := idempotency.HashRequest(map[string]string{
		"decision_id":   decisionID,
		"notice_status": noticeStatus,
		"task_id":       taskID,
	})
	var legacyDelivered bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
	SELECT 1
	FROM task_input_revisions
	WHERE task_id = $1
	  AND cause = 'system'
	  AND input_manifest->'public_context_message'->>'raw_message' = $2
)`, taskID, body).Scan(&legacyDelivered); err != nil {
		return ChangeResult{}, err
	}
	if legacyDelivered {
		if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
			ResourceID: taskID,
			Status:     http.StatusOK,
			Body:       []byte(`{"delivered":true,"backfilled_legacy":true}`),
		}); err != nil {
			return ChangeResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ChangeResult{}, err
		}
		return ChangeResult{TaskID: taskID, Delivery: "replayed", Replay: true}, nil
	}

	result, err := taskexecution.AppendTaskInput(ctx, queries, taskexecution.TaskInput{
		TaskID: taskID, Cause: taskexecution.TaskInputSystem, Body: body,
	})
	if err != nil {
		return ChangeResult{}, mapTaskExecutionError(err)
	}
	if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
		ResourceID: taskID,
		Status:     http.StatusOK,
		Body:       []byte(`{"delivered":true}`),
	}); err != nil {
		return ChangeResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ChangeResult{}, err
	}
	return ChangeResult{
		TaskID: taskID, Status: result.Status, Delivery: result.Delivery, ExecutionRevision: result.ExecutionRevision,
	}, nil
}
