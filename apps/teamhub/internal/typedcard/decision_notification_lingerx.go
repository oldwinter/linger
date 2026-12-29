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

func roomOriginalHandoffStatus(resultJSON json.RawMessage) string {
	if len(resultJSON) == 0 {
		return ""
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return ""
	}
	if s, ok := env["room_original_handoff_status"].(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}

func wasOriginalRoomHandoffAbsentAtSucceeded(resultJSON json.RawMessage) bool {
	if len(resultJSON) == 0 {
		return false
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return false
	}
	absent, _ := env["room_original_handoff_absent_at_succeeded"].(bool)
	return absent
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

// DecisionHandoffMessageID returns the deterministic Room handoff Message ID
// used for a decision's initial Room Agent handoff (matching legacy BASE).
func DecisionHandoffMessageID(decisionID string) string {
	return decisionHandoffMessageID(decisionID)
}

func decisionStatusHandoffMessageID(decisionID, noticeStatus string) string {
	digest := sha256.Sum256([]byte("decision-handoff:" + decisionID + ":" + noticeStatus))
	return "message_" + hex.EncodeToString(digest[:16])
}

// originalRoomHandoffAlreadyCoversStatus reports, using pure structured
// decision metadata (never message prose or non-causal timestamp cutoffs),
// whether an already-persisted Room message at BASE's original
// decisionHandoffMessageID already represents noticeStatus or a higher-rank
// status.
func originalRoomHandoffAlreadyCoversStatus(
	decision decisionRecord,
	noticeStatus string,
) bool {
	if origStatus := roomOriginalHandoffStatus(decision.Result); origStatus != "" {
		return decisionNotificationRank(origStatus) >= decisionNotificationRank(noticeStatus)
	}
	switch noticeStatus {
	case "succeeded":
		if rns := roomNotifiedStatus(decision.Result); rns != "" && decisionNotificationRank(rns) < decisionNotificationRank("succeeded") {
			return false
		}
		if !isReconciledFromFailed(decision.Result) && !hadPendingConfirmation(decision.Result) {
			return true
		}
		// Only trust atomic provenance recorded in the same transaction that
		// promoted the decision to succeeded (or first occupied originalID
		// with succeeded). Unstamped legacy reconciled rows without proof of
		// absence at promotion fail safe to deliver reconciled_succeeded so a
		// published Skill never remains stuck on a stale non-applied notice.
		return wasOriginalRoomHandoffAbsentAtSucceeded(decision.Result)
	case "failed":
		// Emit follow-up confirmed_failed ONLY when originalID was structurally
		// recorded as failed_pending_confirmation (room_original_handoff_status
		// above for R12+, or room_notified_status for legacy R11). Any untagged
		// originalID on a failed decision is structurally definitive failed
		// because unmodified BASE never writes pending confirmation notices.
		return roomNotifiedStatus(decision.Result) != "failed_pending_confirmation"
	default:
		return true
	}
}

// resolveRoomHandoffPublishTarget returns the deterministic Room handoff
// Message ID to publish for decision, whether that target is BASE's original
// handoff ID, and whether publishing should proceed.
//
// For Skill publish decisions backed by PostgreSQL, first-vs-followup ID
// selection is grounded strictly in whether BASE's originalID row exists in
// messages plus atomic structured provenance (never message prose or
// non-causal timestamps): if originalID is absent, ANY status writes into
// originalID first so subsequent unmodified BASE retries deduplicate against
// originalID; if originalID exists with a different prior outcome, the
// follow-up status uses its deterministic status-scoped ID
// (reconciled_succeeded or confirmed_failed).
// Caller holds FOR UPDATE OF decision, card.
func resolveRoomHandoffPublishTarget(
	ctx context.Context,
	tx pgx.Tx,
	decisionID string,
	decision decisionRecord,
	noticeStatus string,
	recordRoomStatus bool,
) (string, bool, bool, error) {
	if hasNotifiedRoomStatus(decision.Result, noticeStatus) {
		return "", false, false, nil
	}
	originalID := decisionHandoffMessageID(decisionID)
	var originalExists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM messages WHERE id=$1)`, originalID).Scan(&originalExists); err != nil {
		return "", false, false, err
	}
	if !originalExists {
		return originalID, true, true, nil
	}
	if !recordRoomStatus || !isSkillPublishView(decision.Kind, decision.View) {
		return "", false, false, nil
	}
	if originalRoomHandoffAlreadyCoversStatus(decision, noticeStatus) {
		origStatusToRecord := ""
		if roomOriginalHandoffStatus(decision.Result) == "" && (noticeStatus == "failed" || noticeStatus == "succeeded") {
			origStatusToRecord = noticeStatus
		}
		if err := recordRoomNotifiedStatusInTx(ctx, tx, decisionID, decision.Result, noticeStatus, origStatusToRecord); err != nil {
			return "", false, false, err
		}
		return "", false, false, nil
	}

	var followUpTag string
	switch noticeStatus {
	case "succeeded":
		followUpTag = "reconciled_succeeded"
	case "failed":
		followUpTag = "confirmed_failed"
	default:
		return "", false, false, nil
	}
	followUpID := decisionStatusHandoffMessageID(decisionID, followUpTag)
	var followUpExists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM messages WHERE id=$1)`, followUpID).Scan(&followUpExists); err != nil {
		return "", false, false, err
	}
	if followUpExists {
		if err := recordRoomNotifiedStatusInTx(ctx, tx, decisionID, decision.Result, noticeStatus, ""); err != nil {
			return "", false, false, err
		}
		return "", false, false, nil
	}
	return followUpID, false, true, nil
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

func recordRoomNotifiedStatusInTx(ctx context.Context, tx pgx.Tx, decisionID string, currentResult json.RawMessage, targetStatus, originalHandoffStatus string) error {
	targetStatus = strings.TrimSpace(targetStatus)
	originalHandoffStatus = strings.TrimSpace(originalHandoffStatus)
	if targetStatus == "" || hasNotifiedRoomStatus(currentResult, targetStatus) {
		return nil
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	patch := map[string]any{
		"room_notified_status": targetStatus,
		"room_notified_at":     stamp,
	}
	if originalHandoffStatus != "" && roomOriginalHandoffStatus(currentResult) == "" {
		patch["room_original_handoff_status"] = originalHandoffStatus
		if originalHandoffStatus == "succeeded" {
			patch["room_original_handoff_absent_at_succeeded"] = true
		}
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
