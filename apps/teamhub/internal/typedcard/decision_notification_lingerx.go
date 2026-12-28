package typedcard

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// DecisionNotice tells a delegated Task's AlterEgo how its decision ended;
// the caller appends Text to the Task's private inbox.
type DecisionNotice struct {
	DecisionID        string
	Status            string
	AgentManagementID string
	AlterEgoTaskID    string
	Text              string
}

func decisionNotificationRank(status string) int {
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

func fenceStatus(resultJSON json.RawMessage) string {
	if len(resultJSON) == 0 {
		return ""
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return ""
	}
	fs, _ := env["fence_status"].(string)
	return strings.TrimSpace(fs)
}

func decisionNoticeStatus(status string, resultJSON json.RawMessage) string {
	if status == "failed" && fenceStatus(resultJSON) == "pending" {
		return "failed_pending_confirmation"
	}
	return status
}

func isUnverifiedSkillPublishFailed(kind string, viewJSON, resultJSON json.RawMessage, status string) bool {
	if status != "failed" || !isSkillPublishView(kind, viewJSON) {
		return false
	}
	fs := fenceStatus(resultJSON)
	return fs != "confirmed" && fs != "pending"
}

func hadPendingConfirmation(resultJSON json.RawMessage) bool {
	if len(resultJSON) == 0 {
		return false
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return false
	}
	if had, _ := env["had_pending_confirmation"].(bool); had {
		return true
	}
	if fs, _ := env["fence_status"].(string); strings.TrimSpace(fs) == "pending" {
		return true
	}
	if rns, _ := env["room_notified_status"].(string); strings.TrimSpace(rns) == "failed_pending_confirmation" {
		return true
	}
	return false
}

func currentDelegatedNotifiedStatus(resultJSON json.RawMessage) string {
	if len(resultJSON) == 0 {
		return ""
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return ""
	}
	if notifiedStatus, ok := env["delegated_notified_status"].(string); ok && strings.TrimSpace(notifiedStatus) != "" {
		return strings.TrimSpace(notifiedStatus)
	}
	if stamp, ok := env["delegated_notified_at"].(string); ok && strings.TrimSpace(stamp) != "" {
		return "legacy_notified"
	}
	return ""
}

func roomNotifiedStatus(resultJSON json.RawMessage) string {
	if len(resultJSON) == 0 {
		return ""
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return ""
	}
	if s, ok := env["room_notified_status"].(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}

func hasNotifiedDelegatedStatus(resultJSON json.RawMessage, targetStatus string) bool {
	current := currentDelegatedNotifiedStatus(resultJSON)
	if current == "" {
		return false
	}
	if current == "legacy_notified" {
		return targetStatus != "succeeded"
	}
	return decisionNotificationRank(current) >= decisionNotificationRank(targetStatus)
}

func hasNotifiedRoomStatus(resultJSON json.RawMessage, targetStatus string) bool {
	current := roomNotifiedStatus(resultJSON)
	if current == "" {
		return false
	}
	return decisionNotificationRank(current) >= decisionNotificationRank(targetStatus)
}

func isReconciledFromFailed(resultJSON json.RawMessage) bool {
	if len(resultJSON) == 0 {
		return false
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return false
	}
	reconciled, _ := env["reconciled_from_failed"].(bool)
	return reconciled
}

func isSkillPublishView(kind string, viewJSON json.RawMessage) bool {
	if kind != DecisionKindAgentChange || len(viewJSON) == 0 {
		return false
	}
	var view AgentChangeView
	return json.Unmarshal(viewJSON, &view) == nil && view.IsSkillAction()
}

type roomHandoffOutcome uint8

const (
	roomHandoffOutcomeNone roomHandoffOutcome = iota
	roomHandoffOutcomeDelivered
	roomHandoffOutcomeAlreadyDelivered
	roomHandoffOutcomeTerminalSkipped
)

func decisionStatusHandoffMessageID(decisionID, noticeStatus string) string {
	digest := sha256.Sum256([]byte("decision-handoff:" + decisionID + ":" + noticeStatus))
	return "message_" + hex.EncodeToString(digest[:16])
}

// decisionRoomHandoffMessageID preserves BASE's exact decisionHandoffMessageID
// for initial terminal/pending Room handoffs (failed_pending_confirmation,
// direct succeeded, direct confirmed failed, denied, expired, and all
// non-Skill decisions) so an unmodified BASE worker resuming Room handoff
// always sees originalID occupied and never emits a wrong or duplicate notice.
// Distinct deterministic status-scoped IDs are used strictly for follow-up
// transitions: reconciled failed->succeeded corrections and confirmed failed
// finalizations after an earlier failed_pending_confirmation notice.
func decisionRoomHandoffMessageID(decisionID, kind string, viewJSON, resultJSON json.RawMessage, noticeStatus string) string {
	if isSkillPublishView(kind, viewJSON) {
		if noticeStatus == "succeeded" && isReconciledFromFailed(resultJSON) {
			return decisionStatusHandoffMessageID(decisionID, "reconciled_succeeded")
		}
		if noticeStatus == "failed" && hadPendingConfirmation(resultJSON) {
			return decisionStatusHandoffMessageID(decisionID, "confirmed_failed")
		}
	}
	return decisionHandoffMessageID(decisionID)
}

// resolveRoomHandoffPublishTarget returns the deterministic Room handoff
// Message ID to publish for decision and whether publishing should proceed.
// Caller holds FOR UPDATE OF decision, card.
func resolveRoomHandoffPublishTarget(
	ctx context.Context,
	tx pgx.Tx,
	decisionID string,
	decision decisionRecord,
	noticeStatus string,
	recordRoomStatus bool,
) (string, bool, error) {
	if hasNotifiedRoomStatus(decision.Result, noticeStatus) {
		return "", false, nil
	}
	targetID := decisionRoomHandoffMessageID(decisionID, decision.Kind, decision.View, decision.Result, noticeStatus)
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM messages WHERE id=$1)`, targetID).Scan(&exists); err != nil {
		return "", false, err
	}
	if exists {
		if recordRoomStatus && isSkillPublishView(decision.Kind, decision.View) {
			if err := recordRoomNotifiedStatusInTx(ctx, tx, decisionID, decision.Result, noticeStatus); err != nil {
				return "", false, err
			}
		}
		return "", false, nil
	}
	return targetID, true, nil
}

func recordRoomNotificationSkippedInTx(ctx context.Context, tx pgx.Tx, decisionID, reason string) error {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return nil
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	patchJSON, err := json.Marshal(map[string]any{
		"room_notification_skipped_reason": reason,
		"room_notification_skipped_at":     stamp,
	})
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || $2::jsonb
WHERE id = $1
  AND alter_ego_task_id IS NULL`, decisionID, patchJSON)
	return err
}

func recordRoomNotifiedStatusInTx(ctx context.Context, tx pgx.Tx, decisionID string, currentResult json.RawMessage, targetStatus string) error {
	targetStatus = strings.TrimSpace(targetStatus)
	if targetStatus == "" || hasNotifiedRoomStatus(currentResult, targetStatus) {
		return nil
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	patch := map[string]any{
		"room_notified_status": targetStatus,
		"room_notified_at":     stamp,
	}
	if targetStatus == "failed_pending_confirmation" {
		patch["had_pending_confirmation"] = true
	}
	if targetStatus == "succeeded" {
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

// MarkDelegatedNoticeDelivered monotonically records a status-scoped marker in
// decisions.result while holding decisions FOR UPDATE so a late or retried
// lower-rank notice can never downgrade delegated_notified_status.
func (s *Service) MarkDelegatedNoticeDelivered(ctx context.Context, decisionID, noticeStatus string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(decisionID) == "" {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	noticeStatus = strings.TrimSpace(noticeStatus)
	if noticeStatus == "" {
		noticeStatus = "final"
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	var (
		dbKind   string
		dbStatus string
		dbView   json.RawMessage
		dbResult json.RawMessage
	)
	if err := tx.QueryRow(ctx, `SELECT kind, status, view, result FROM decisions WHERE id = $1 AND alter_ego_task_id IS NOT NULL FOR UPDATE`, decisionID).Scan(&dbKind, &dbStatus, &dbView, &dbResult); errors.Is(err, pgx.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	if isUnverifiedSkillPublishFailed(dbKind, dbView, dbResult, dbStatus) {
		return tx.Commit(ctx)
	}
	liveStatus := decisionNoticeStatus(dbStatus, dbResult)
	if liveStatus != noticeStatus || hasNotifiedDelegatedStatus(dbResult, noticeStatus) {
		return tx.Commit(ctx)
	}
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
	if _, err := tx.Exec(ctx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || $2::jsonb
WHERE id = $1`, decisionID, patchJSON); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// MarkReconciledNoticeDelivered records that a reconciled failed->succeeded
// decision has delivered its post-promotion handoff notice.
func (s *Service) MarkReconciledNoticeDelivered(ctx context.Context, decisionID string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(decisionID) == "" {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.pool.Exec(ctx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || jsonb_build_object('reconciled_notice_delivered_at', to_jsonb($2::text))
WHERE id = $1
  AND status = 'succeeded'`, decisionID, stamp)
	return err
}
