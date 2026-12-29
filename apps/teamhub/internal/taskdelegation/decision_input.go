package taskdelegation

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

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

func decisionNoticeRank(status string) int {
	switch strings.TrimSpace(status) {
	case "":
		return 0
	case "failed_pending_confirmation":
		return 1
	case "failed":
		return 2
	case "succeeded":
		return 3
	default:
		return 2
	}
}

func decisionFenceStatus(dbResult json.RawMessage) string {
	if len(dbResult) == 0 {
		return ""
	}
	var env map[string]any
	if json.Unmarshal(dbResult, &env) != nil || env == nil {
		return ""
	}
	if fs, ok := env["fence_status"].(string); ok {
		return strings.TrimSpace(fs)
	}
	return ""
}

func isSkillPublishDecision(dbKind string, dbView json.RawMessage) bool {
	if dbKind != "agent_change" || len(dbView) == 0 {
		return false
	}
	var view struct {
		Action string `json:"action"`
	}
	if json.Unmarshal(dbView, &view) != nil {
		return false
	}
	return view.Action == "skill_publish" || view.Action == "skill_install"
}

func liveDecisionNoticeStatus(dbStatus string, dbResult json.RawMessage) string {
	if dbStatus == "failed" && decisionFenceStatus(dbResult) == "pending" {
		return "failed_pending_confirmation"
	}
	return dbStatus
}

func currentDelegatedNotifiedStatus(dbResult json.RawMessage) string {
	if len(dbResult) == 0 {
		return ""
	}
	var env map[string]any
	if json.Unmarshal(dbResult, &env) != nil || env == nil {
		return ""
	}
	if s, ok := env["delegated_notified_status"].(string); ok && strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	if stamp, ok := env["delegated_notified_at"].(string); ok && strings.TrimSpace(stamp) != "" {
		return "legacy_notified"
	}
	return ""
}

func isDelegatedStatusAlreadyNotified(current, target string) bool {
	if current == "" {
		return false
	}
	if current == "legacy_notified" {
		return target != "succeeded"
	}
	return decisionNoticeRank(current) >= decisionNoticeRank(target)
}

func isLiveDecisionStatusPermitted(dbKind, dbStatus string, dbView, dbResult json.RawMessage, targetStatus string) bool {
	if isSkillPublishDecision(dbKind, dbView) && dbStatus == "failed" {
		switch decisionFenceStatus(dbResult) {
		case "confirmed":
			return targetStatus == "failed"
		case "pending":
			return targetStatus == "failed_pending_confirmation"
		default:
			// Unverified failed Skill publish rows (no fence_status) must never
			// emit definitive "not applied" until cleanup verifies command_replays.
			return false
		}
	}
	live := liveDecisionNoticeStatus(dbStatus, dbResult)
	if live == targetStatus {
		return true
	}
	// Runtime permission decisions hand off while status is still "approved".
	if dbKind == "runtime_permission" && dbStatus == "approved" && targetStatus == "approved" {
		return true
	}
	return false
}

func recordDelegatedNoticeInTx(ctx context.Context, tx pgx.Tx, decisionID, noticeStatus string) error {
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	patch := map[string]any{
		"delegated_notified_at":     stamp,
		"delegated_notified_status": noticeStatus,
	}
	if noticeStatus == "succeeded" {
		patch["reconciled_notice_delivered_at"] = stamp
	}
	patchJSON, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || $2::jsonb
WHERE id = $1`, decisionID, patchJSON)
	return err
}

// SendDecisionSystemInput wakes a delegated Task's AlterEgo with one decision
// notice at most once per (decisionID, noticeStatus) while serializing
// cross-status transitions under decisions FOR UPDATE.
//
// Inside one atomic transaction (lock order: per-agent idempotency advisory
// lock -> decisions FOR UPDATE -> work_items FOR UPDATE via
// LockTaskExecutionSnapshot):
//  1. Re-verifies the live decisions row status and enforces monotonic rank
//     ("" < "failed_pending_confirmation" < "failed" < "succeeded") so a stale
//     pending notice can never deliver after or downgrade a confirmed/succeeded
//     notification.
//  2. Deduplicates strictly by command_replays keyed by
//     (agentManagementID, taskID, decisionID, noticeStatus) so distinct
//     decisions with identical notice text (for example two decision_connection
//     approvals for the same app) never collide.
//  3. Runs a legacy task_input_revisions backfill check ONLY for agent_change
//     notices whose canonical body embeds the unique decisionID and was created
//     at or after the decision row, so BASE->new retries deduplicate without
//     false collisions across distinct decisions.
//  4. Persists task_input_revisions, submit_agent_turn effect, command_replays,
//     and decisions.result.delegated_notified_status atomically.
//
// Rolling-upgrade deployment boundary: new->new deliveries are strictly
// deduplicated per (decisionID, noticeStatus) for every decision kind, and
// cross-version BASE->new legacy backfill applies only to ID-bearing
// agent_change (skill_publish) decisions whose canonical body embeds
// decisionID. Legacy non-ID-bearing decisions (such as connection_auth) and
// unmodified pre-#2994 BASE SendSystemInput (which only verifies the Task
// exists and is not canceled without checking decisions or command_replays)
// require draining in-flight pre-#2994 decision.run workers during cutover
// when zero duplicate retry inputs are required.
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

	// Lock the decision row BEFORE checking replay/legacy tables or writing any
	// Task input so cross-status deliveries (pending vs confirmed failed vs
	// succeeded) serialize strictly and can never run out of order or downgrade
	// delegated_notified_status.
	var (
		dbKind      string
		dbStatus    string
		dbView      json.RawMessage
		dbResult    json.RawMessage
		dbCreatedAt time.Time
	)
	if err := tx.QueryRow(ctx, `SELECT kind, status, view, result, created_at
FROM decisions
WHERE id = $1
FOR UPDATE`, decisionID).Scan(&dbKind, &dbStatus, &dbView, &dbResult, &dbCreatedAt); errors.Is(err, pgx.ErrNoRows) {
		return ChangeResult{}, ErrNotFound
	} else if err != nil {
		return ChangeResult{}, err
	}

	if !isLiveDecisionStatusPermitted(dbKind, dbStatus, dbView, dbResult, noticeStatus) {
		if err := tx.Commit(ctx); err != nil {
			return ChangeResult{}, err
		}
		return ChangeResult{TaskID: taskID, Delivery: "stale_skipped", Replay: true}, nil
	}
	currentNotified := currentDelegatedNotifiedStatus(dbResult)
	if isDelegatedStatusAlreadyNotified(currentNotified, noticeStatus) {
		if err := tx.Commit(ctx); err != nil {
			return ChangeResult{}, err
		}
		return ChangeResult{TaskID: taskID, Delivery: "replayed", Replay: true}, nil
	}

	if _, _, found, err := idempotency.Stored(ctx, tx, idemKey); err != nil {
		return ChangeResult{}, err
	} else if found {
		if err := recordDelegatedNoticeInTx(ctx, tx, decisionID, noticeStatus); err != nil {
			return ChangeResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ChangeResult{}, err
		}
		return ChangeResult{TaskID: taskID, Delivery: "replayed", Replay: true}, nil
	}
	// Back-compat with prior single-key receipts (before status suffixing):
	// suppress duplicate initial notices without blocking confirmed failed or
	// succeeded promotions.
	if noticeStatus != "succeeded" && !(noticeStatus == "failed" && currentNotified == "failed_pending_confirmation") {
		legacyKey := idempotency.AgentKey(agentManagementID, operation, decisionID)
		if _, _, found, err := idempotency.Stored(ctx, tx, legacyKey); err != nil {
			return ChangeResult{}, err
		} else if found {
			if err := recordDelegatedNoticeInTx(ctx, tx, decisionID, noticeStatus); err != nil {
				return ChangeResult{}, err
			}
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
	// Lock work_items AFTER decisions so any in-flight legacy BASE
	// SendSystemInput commits before we inspect task_input_revisions.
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

	// Legacy BASE detection is strictly scoped to agent_change notices that
	// carry the unique decisionID in their canonical body (never matching
	// decision_connection or other decision kinds without embedded decisionID).
	if dbKind == "agent_change" && strings.Contains(body, decisionID) {
		var legacyDelivered bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (
	SELECT 1
	FROM task_input_revisions
	WHERE task_id = $1
	  AND cause = 'system'
	  AND created_at >= $2
	  AND input_manifest->'public_context_message'->>'raw_message' = $3
)`, taskID, dbCreatedAt.Add(-time.Second), body).Scan(&legacyDelivered); err != nil {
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
			if err := recordDelegatedNoticeInTx(ctx, tx, decisionID, noticeStatus); err != nil {
				return ChangeResult{}, err
			}
			if err := tx.Commit(ctx); err != nil {
				return ChangeResult{}, err
			}
			return ChangeResult{TaskID: taskID, Delivery: "replayed", Replay: true}, nil
		}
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
	if err := recordDelegatedNoticeInTx(ctx, tx, decisionID, noticeStatus); err != nil {
		return ChangeResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ChangeResult{}, err
	}
	return ChangeResult{
		TaskID: taskID, Status: result.Status, Delivery: result.Delivery, ExecutionRevision: result.ExecutionRevision,
	}, nil
}
