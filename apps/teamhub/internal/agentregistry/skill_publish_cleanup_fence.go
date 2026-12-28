package agentregistry

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

const defaultMaxSkillCleanupFenceAccounts = 128

// errSkillPublishFenceIncomplete reports that staged Skill cleanup was deferred
// fail-closed because TeamHub could not prove every eligible account in the
// database was fenced against a paused legacy worker.
var errSkillPublishFenceIncomplete = errors.New("cannot prove exhaustive account fencing for staged Skill cleanup")

const stagedSkillObjectsReferencedBatchSQL = `SELECT DISTINCT ref_key FROM (
	SELECT f->>'object_key' AS ref_key
	FROM skill_manifests sm,
		LATERAL jsonb_array_elements(
			CASE
				WHEN jsonb_typeof(sm.files) = 'array' THEN sm.files
				ELSE '[]'::jsonb
			END
		) AS f
	WHERE f->>'object_key' = ANY($1::text[])
	UNION ALL
	SELECT v.content_object_id AS ref_key
	FROM document_versions v
	WHERE v.content_object_id = ANY($1::text[])
	UNION ALL
	SELECT a.content_object_id AS ref_key
	FROM document_assets a
	WHERE a.content_object_id = ANY($1::text[])
	UNION ALL
	SELECT p.content_object_id AS ref_key
	FROM document_latest_projections p
	WHERE p.content_object_id = ANY($1::text[])
	UNION ALL
	SELECT m.object_key AS ref_key
	FROM capture_media_outputs m
	WHERE m.object_key = ANY($1::text[])
	UNION ALL
	SELECT e.playlist_object_key AS ref_key
	FROM voice_media_epochs e
	WHERE e.playlist_object_key = ANY($1::text[])
	UNION ALL
	SELECT sf->>'object_key' AS ref_key
	FROM decisions d,
		LATERAL jsonb_array_elements(
			CASE
				WHEN jsonb_typeof(d.request->'skill_publish'->'staged_files') = 'array'
				THEN d.request->'skill_publish'->'staged_files'
				ELSE '[]'::jsonb
			END
		) AS sf
	WHERE d.kind = 'agent_change'
	  AND d.status IN ('pending', 'approved', 'executing', 'succeeded', 'unknown')
	  AND sf->>'object_key' = ANY($1::text[])
) refs`

func (s *Service) effectiveMaxSkillCleanupFenceAccounts() int {
	if s != nil && s.maxSkillCleanupFenceAccounts > 0 {
		return s.maxSkillCleanupFenceAccounts
	}
	return defaultMaxSkillCleanupFenceAccounts
}

func skillPublishFailedFenceHash(decisionID string) []byte {
	sum := sha256.Sum256([]byte("skill-confirm-decision-failed:" + decisionID))
	return sum[:]
}

func hasStagedCleanupCompletedMarker(resultJSON json.RawMessage) bool {
	if len(resultJSON) == 0 {
		return false
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return false
	}
	stamp, ok := env["staged_cleanup_completed_at"].(string)
	return ok && strings.TrimSpace(stamp) != ""
}

func hasApproveDecisionAnswer(answerJSON json.RawMessage) bool {
	if len(answerJSON) == 0 {
		return false
	}
	var env map[string]any
	if json.Unmarshal(answerJSON, &env) != nil || env == nil {
		return false
	}
	decision, ok := env["decision"].(string)
	return ok && decision == "approve"
}

func hasCompletedSkillPublishReplayInTx(ctx context.Context, tx pgx.Tx, tenantID, requestedByActorID, decisionID string) (bool, error) {
	if tx == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(requestedByActorID) == "" || strings.TrimSpace(decisionID) == "" {
		return false, nil
	}
	operation := "uploadAgentSkillPackage:" + tenantID + ":" + requestedByActorID
	replayKey := "skill-confirm:" + decisionID
	var exists bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
	SELECT 1
	FROM command_replays
	WHERE operation = $1
	  AND key = $2
	  AND state = 'completed'
	  AND scope LIKE 'account:%'
)`, operation, replayKey).Scan(&exists)
	return exists, err
}

func listFenceableAccountsInTx(ctx context.Context, tx pgx.Tx, maxAccounts int) ([]string, error) {
	if maxAccounts <= 0 {
		return nil, errSkillPublishFenceIncomplete
	}
	// actors.account_id references accounts(id), so enumerating all rows in
	// accounts covers bound, unbound, and rebound sponsor accounts alike.
	// Exceeding maxAccounts or finding zero accounts fails closed.
	rows, err := tx.Query(ctx, `SELECT id FROM accounts ORDER BY id LIMIT $1`, maxAccounts+1)
	if err != nil {
		return nil, err
	}
	accounts := make([]string, 0, min(maxAccounts, 16))
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		accounts = append(accounts, id)
	}
	rowsErr := rows.Err()
	rows.Close()
	if rowsErr != nil {
		return nil, rowsErr
	}
	if len(accounts) == 0 || len(accounts) > maxAccounts {
		return nil, errSkillPublishFenceIncomplete
	}
	return accounts, nil
}

// ensureSkillPublishFailedFencesInTx fences every account in the database for
// (operation, replayKey) inside tx so no paused unmodified BASE worker can
// commit a Skill manifest after this decision fails. It returns
// (insertedScopes, completedReplayFound, err). If the account set is empty or
// exceeds the bounded cap, it returns errSkillPublishFenceIncomplete fail-closed.
func (s *Service) ensureSkillPublishFailedFencesInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, requestedByActorID, decisionID string,
) ([]string, bool, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(requestedByActorID) == "" || strings.TrimSpace(decisionID) == "" {
		return nil, false, errSkillPublishFenceIncomplete
	}
	completed, err := hasCompletedSkillPublishReplayInTx(ctx, tx, tenantID, requestedByActorID, decisionID)
	if err != nil {
		return nil, false, err
	}
	if completed {
		return nil, true, nil
	}
	accountIDs, err := listFenceableAccountsInTx(ctx, tx, s.effectiveMaxSkillCleanupFenceAccounts())
	if err != nil {
		return nil, false, err
	}
	operation := "uploadAgentSkillPackage:" + tenantID + ":" + requestedByActorID
	replayKey := "skill-confirm:" + decisionID
	fenceHash := skillPublishFailedFenceHash(decisionID)

	insertedScopes := make([]string, 0, len(accountIDs))
	sawConflict := false
	for _, accountID := range accountIDs {
		scope := idempotency.AccountScope(accountID)
		tag, execErr := tx.Exec(ctx, `INSERT INTO command_replays (scope, operation, key, request_hash, state)
VALUES ($1, $2, $3, $4, 'reserved')
ON CONFLICT (scope, operation, key) DO NOTHING`, scope, operation, replayKey, fenceHash)
		if execErr != nil {
			return nil, false, execErr
		}
		if tag.RowsAffected() == 1 {
			insertedScopes = append(insertedScopes, scope)
		} else {
			sawConflict = true
		}
	}
	if sawConflict {
		completed, err = hasCompletedSkillPublishReplayInTx(ctx, tx, tenantID, requestedByActorID, decisionID)
		if err != nil {
			return nil, false, err
		}
		if completed {
			return insertedScopes, true, nil
		}
	}
	return insertedScopes, false, nil
}

func deleteInsertedSkillPublishFencesInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, requestedByActorID, decisionID string,
	insertedScopes []string,
) error {
	if len(insertedScopes) == 0 {
		return nil
	}
	operation := "uploadAgentSkillPackage:" + tenantID + ":" + requestedByActorID
	replayKey := "skill-confirm:" + decisionID
	fenceHash := skillPublishFailedFenceHash(decisionID)
	for _, scope := range insertedScopes {
		if _, err := tx.Exec(ctx, `DELETE FROM command_replays
WHERE scope = $1 AND operation = $2 AND key = $3 AND request_hash = $4 AND state = 'reserved'`,
			scope, operation, replayKey, fenceHash); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) collectUnreferencedStagedKeysInTx(batchCtx context.Context, tx pgx.Tx, decisionID, status string, validKeys []string) ([]string, error) {
	if len(validKeys) == 0 {
		return nil, nil
	}
	if err := store.New(tx).AcquireUnifiedSkillPolicySharedLock(batchCtx); err != nil {
		if s.logger != nil {
			s.logger.Error("lock skill policy for staged Skill cleanup reference check", "decision_id", decisionID, "status", status, "error", err)
		}
		return nil, err
	}
	return s.collectUnreferencedStagedKeysLockedInTx(batchCtx, tx, decisionID, status, validKeys)
}

func (s *Service) collectUnreferencedStagedKeysLockedInTx(batchCtx context.Context, tx pgx.Tx, decisionID, status string, validKeys []string) ([]string, error) {
	if len(validKeys) == 0 {
		return nil, nil
	}
	if batchCtx.Err() != nil {
		if s.logger != nil {
			s.logger.Error("stop staged Skill cleanup after batch deadline expired", "decision_id", decisionID, "status", status, "error", batchCtx.Err())
		}
		return nil, batchCtx.Err()
	}
	rows, err := tx.Query(batchCtx, stagedSkillObjectsReferencedBatchSQL, validKeys)
	if err != nil {
		if s.logger != nil {
			s.logger.Error("check staged Skill confirmation object references before cleanup", "decision_id", decisionID, "status", status, "error", err)
		}
		return nil, err
	}
	referenced := make(map[string]struct{}, len(validKeys))
	for rows.Next() {
		var key string
		if scanErr := rows.Scan(&key); scanErr != nil {
			rows.Close()
			if s.logger != nil {
				s.logger.Error("scan staged Skill confirmation object references", "decision_id", decisionID, "status", status, "error", scanErr)
			}
			return nil, scanErr
		}
		referenced[key] = struct{}{}
	}
	rowsErr := rows.Err()
	rows.Close()
	if rowsErr != nil {
		if s.logger != nil {
			s.logger.Error("read staged Skill confirmation object references", "decision_id", decisionID, "status", status, "error", rowsErr)
		}
		return nil, rowsErr
	}
	unreferenced := make([]string, 0, len(validKeys))
	for _, key := range validKeys {
		if _, isReferenced := referenced[key]; isReferenced {
			if s.logger != nil {
				s.logger.Warn("skip deleting still-referenced staged Skill confirmation object", "decision_id", decisionID, "status", status, "object_key", key)
			}
			continue
		}
		unreferenced = append(unreferenced, key)
	}
	return unreferenced, nil
}

func parseStagedCleanupDeletedKeys(resultJSON json.RawMessage) map[string]struct{} {
	return parseStagedCleanupDeletedKeysFor(resultJSON, nil)
}

func parseStagedCleanupDeletedKeysFor(resultJSON json.RawMessage, allowedKeys []string) map[string]struct{} {
	deleted := make(map[string]struct{})
	if len(resultJSON) == 0 {
		return deleted
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return deleted
	}
	rawList, ok := env["staged_cleanup_deleted_keys"].([]any)
	if !ok {
		return deleted
	}
	var allowed map[string]struct{}
	if len(allowedKeys) > 0 {
		allowed = make(map[string]struct{}, len(allowedKeys))
		for _, k := range allowedKeys {
			allowed[k] = struct{}{}
		}
	}
	for _, entry := range rawList {
		key, ok := entry.(string)
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		if allowed != nil {
			if _, ok := allowed[key]; !ok {
				continue
			}
		}
		deleted[key] = struct{}{}
	}
	return deleted
}

func mergeSortedDeletedKeysFor(existing map[string]struct{}, added []string, allowedKeys []string) ([]string, map[string]struct{}) {
	allowed := make(map[string]struct{}, len(allowedKeys))
	for _, k := range allowedKeys {
		allowed[k] = struct{}{}
	}
	merged := make(map[string]struct{}, len(existing)+len(added))
	for k := range existing {
		if _, ok := allowed[k]; ok {
			merged[k] = struct{}{}
		}
	}
	for _, k := range added {
		k = strings.TrimSpace(k)
		if _, ok := allowed[k]; ok {
			merged[k] = struct{}{}
		}
	}
	out := make([]string, 0, len(merged))
	for k := range merged {
		out = append(out, k)
	}
	sort.Strings(out)
	return out, merged
}

func allStagedKeysDeleted(requiredKeys []string, deletedSet map[string]struct{}) bool {
	if len(requiredKeys) == 0 {
		return false
	}
	for _, k := range requiredKeys {
		if _, ok := deletedSet[k]; !ok {
			return false
		}
	}
	return true
}

func hasFenceStatus(resultJSON json.RawMessage, want string) bool {
	if len(resultJSON) == 0 {
		return false
	}
	var env map[string]any
	if json.Unmarshal(resultJSON, &env) != nil || env == nil {
		return false
	}
	fs, _ := env["fence_status"].(string)
	return strings.TrimSpace(fs) == want
}

func hasConfirmedFenceStatus(resultJSON json.RawMessage) bool {
	return hasFenceStatus(resultJSON, "confirmed")
}

func encodeReconciledDecisionResult(res typedcard.DecisionResult, prevResult json.RawMessage, originalHandoffExists bool, reconciledAt string) ([]byte, error) {
	stored := map[string]any{
		"outcome":                res.Outcome,
		"reconciled_from_failed": true,
	}
	if strings.TrimSpace(reconciledAt) != "" {
		stored["reconciled_at"] = strings.TrimSpace(reconciledAt)
	}
	if res.Data != nil {
		stored["data"] = res.Data
	}
	if len(prevResult) > 0 {
		var prev map[string]any
		if json.Unmarshal(prevResult, &prev) == nil && prev != nil {
			for _, field := range []string{
				"delegated_notified_at",
				"delegated_notified_status",
				"room_notified_at",
				"room_notified_status",
				"room_original_handoff_status",
				"room_notification_skipped_reason",
				"room_notification_skipped_at",
			} {
				if val, ok := prev[field].(string); ok && strings.TrimSpace(val) != "" {
					stored[field] = val
				}
			}
			if hadPending, ok := prev["had_pending_confirmation"].(bool); ok && hadPending {
				stored["had_pending_confirmation"] = true
			}
			if absentAtSucc, ok := prev["room_original_handoff_absent_at_succeeded"].(bool); ok && absentAtSucc {
				stored["room_original_handoff_absent_at_succeeded"] = true
			}
		}
	}
	if originalHandoffExists {
		if _, hasOrig := stored["room_original_handoff_status"]; !hasOrig {
			if stored["room_notified_status"] == "failed_pending_confirmation" {
				stored["room_original_handoff_status"] = "failed_pending_confirmation"
			} else {
				stored["room_original_handoff_status"] = "failed"
			}
		}
	} else {
		stored["room_original_handoff_absent_at_succeeded"] = true
	}
	return json.Marshal(stored)
}

func (s *Service) reconcileFailedDecisionToSucceededInTx(
	ctx context.Context,
	tx pgx.Tx,
	claim typedcard.ClaimedDecision,
	pub typedcard.AgentSkillPublishRequest,
	prevResult json.RawMessage,
	insertedScopes []string,
) (bool, error) {
	if len(pub.PackageSHA256) != 64 {
		return false, nil
	}
	replayed, found, err := s.lookupCommittedSkillPublishReplayWithDB(ctx, tx, claim, pub)
	if err != nil || !found {
		return false, err
	}
	var (
		originalHandoffExists bool
		reconciledAt          string
	)
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM messages WHERE id = $1),
       to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
		typedcard.DecisionHandoffMessageID(claim.ID)).Scan(&originalHandoffExists, &reconciledAt); err != nil {
		return false, err
	}
	encoded, err := encodeReconciledDecisionResult(replayed, prevResult, originalHandoffExists, reconciledAt)
	if err != nil {
		return false, err
	}
	if delErr := deleteInsertedSkillPublishFencesInTx(ctx, tx, claim.TenantID, claim.RequestedByActorID, claim.ID, insertedScopes); delErr != nil {
		return false, delErr
	}
	tag, err := tx.Exec(ctx, `UPDATE decisions
SET status = 'succeeded',
    result = $2::jsonb,
    finished_at = coalesce(finished_at, clock_timestamp())
WHERE id = $1
  AND status = 'failed'`, claim.ID, encoded)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

func (s *Service) cleanupCommittedSkillPublishDecision(batchCtx context.Context, callerTenantID, decisionID, status string) (typedcard.DecisionCleanupOutcome, error) {
	// Lock order strictly matches uploadAgentSkillPackageTx and finishDecision:
	// decisions FOR UPDATE -> AcquireUnifiedSkillPolicySharedLock -> command_replays.
	tx, err := s.pool.Begin(batchCtx)
	if err != nil {
		if s.logger != nil {
			s.logger.Error("begin committed Skill cleanup tx", "decision_id", decisionID, "status", status, "error", err)
		}
		return typedcard.DecisionCleanupOutcomeSkipped, err
	}
	defer tx.Rollback(batchCtx)

	var (
		dbStatus      string
		dbTenant      string
		dbRoomID      string
		dbRequestedBy string
		dbDeciderID   string
		dbView        json.RawMessage
		dbRequest     json.RawMessage
		dbAnswer      json.RawMessage
		dbResult      json.RawMessage
	)
	scanErr := tx.QueryRow(batchCtx, `SELECT status, tenant_id, room_id, requested_by_actor_id, decider_actor_id, view, request, answer, result
FROM decisions
WHERE id = $1
FOR UPDATE`, decisionID).Scan(
		&dbStatus, &dbTenant, &dbRoomID, &dbRequestedBy, &dbDeciderID, &dbView, &dbRequest, &dbAnswer, &dbResult,
	)
	if errors.Is(scanErr, pgx.ErrNoRows) {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	if scanErr != nil {
		if s.logger != nil {
			s.logger.Error("load decision row for staged Skill cleanup", "decision_id", decisionID, "status", status, "error", scanErr)
		}
		return typedcard.DecisionCleanupOutcomeSkipped, scanErr
	}
	if !isTerminalCleanupDecisionStatus(dbStatus) {
		if s.logger != nil {
			s.logger.Warn("skip staged Skill cleanup because decision is not in terminal non-succeeded status", "decision_id", decisionID, "db_status", dbStatus, "status", status)
		}
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	if strings.TrimSpace(callerTenantID) != "" && callerTenantID != dbTenant {
		if s.logger != nil {
			s.logger.Warn("skip staged Skill cleanup due to decision tenant mismatch", "decision_id", decisionID, "status", dbStatus)
		}
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	if hasStagedCleanupCompletedMarker(dbResult) {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	if !s.isCleanupDecisionPayloadLockValid(decisionID, dbStatus, dbView, dbRequest, dbAnswer) {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	pub, ok := decodeSkillPublishRequest(dbRequest)
	if !ok || len(pub.StagedFiles) == 0 {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	dedupKeys := deduplicateStagedObjectKeys(pub.StagedFiles)
	validKeys := s.filterOwnedStagedObjectKeys(dbTenant, decisionID, dbStatus, pub.StagedFiles, false)
	if len(validKeys) == 0 {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	// Filter persisted deleted keys strictly against validKeys (exact set
	// membership -- never trust unrelated injected keys or slice lengths).
	alreadyDeleted := parseStagedCleanupDeletedKeysFor(dbResult, validKeys)
	remainingKeys := make([]string, 0, len(validKeys))
	for _, key := range validKeys {
		if _, done := alreadyDeleted[key]; !done {
			remainingKeys = append(remainingKeys, key)
		}
	}
	if len(remainingKeys) == 0 {
		if len(validKeys) == len(dedupKeys) && allStagedKeysDeleted(validKeys, alreadyDeleted) {
			completedAt := time.Now().UTC().Format(time.RFC3339Nano)
			if _, execErr := tx.Exec(batchCtx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || jsonb_build_object('staged_cleanup_completed_at', to_jsonb($2::text))
WHERE id = $1
  AND status IN ('failed', 'denied', 'expired')`, decisionID, completedAt); execErr != nil {
				return typedcard.DecisionCleanupOutcomeSkipped, execErr
			}
			if commitErr := tx.Commit(batchCtx); commitErr != nil {
				return typedcard.DecisionCleanupOutcomeSkipped, commitErr
			}
		}
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}

	if err := store.New(tx).AcquireUnifiedSkillPolicySharedLock(batchCtx); err != nil {
		if s.logger != nil {
			s.logger.Error("lock skill policy for staged Skill cleanup reference check", "decision_id", decisionID, "status", dbStatus, "error", err)
		}
		return typedcard.DecisionCleanupOutcomeSkipped, err
	}

	claim := typedcard.ClaimedDecision{
		ID:                 decisionID,
		Kind:               typedcard.DecisionKindAgentChange,
		TenantID:           dbTenant,
		RoomID:             dbRoomID,
		RequestedByActorID: dbRequestedBy,
		DeciderActorID:     dbDeciderID,
		Status:             dbStatus,
		View:               dbView,
		Request:            dbRequest,
		Answer:             dbAnswer,
	}

	// Prove exhaustive account fencing inside the locked transaction BEFORE any
	// staged blob may be deleted on any failed (or approved-answer) decision.
	needsFence := dbStatus == "failed" || hasApproveDecisionAnswer(dbAnswer)
	confirmedPendingFence := false
	if needsFence {
		insertedScopes, completedReplay, fenceErr := s.ensureSkillPublishFailedFencesInTx(batchCtx, tx, dbTenant, dbRequestedBy, decisionID)
		if fenceErr != nil {
			if s.logger != nil {
				s.logger.Warn("defer staged Skill cleanup because exhaustive account fencing could not be proven", "decision_id", decisionID, "status", dbStatus, "error", fenceErr)
			}
			return typedcard.DecisionCleanupOutcomeSkipped, fenceErr
		}
		if completedReplay {
			if dbStatus == "failed" {
				promoted, promoteErr := s.reconcileFailedDecisionToSucceededInTx(batchCtx, tx, claim, pub, dbResult, insertedScopes)
				if promoteErr != nil {
					return typedcard.DecisionCleanupOutcomeSkipped, promoteErr
				}
				if promoted {
					if commitErr := tx.Commit(batchCtx); commitErr != nil {
						return typedcard.DecisionCleanupOutcomeSkipped, commitErr
					}
					return typedcard.DecisionCleanupOutcomeReconciled, nil
				}
			}
			if s.logger != nil {
				s.logger.Warn("skip staged Skill cleanup because a completed Skill publication replay exists", "decision_id", decisionID, "status", dbStatus)
			}
			return typedcard.DecisionCleanupOutcomeSkipped, nil
		}
		// Exhaustive fencing succeeded with no late publication: mark
		// fence_status confirmed (both for previously pending failures and for
		// legacy unverified failed rows) so Room and delegated Task notices
		// advance to definitive non-application only after replay verification.
		if dbStatus == "failed" && !hasConfirmedFenceStatus(dbResult) {
			patchObj := map[string]any{"fence_status": "confirmed"}
			if hasFenceStatus(dbResult, "pending") {
				patchObj["had_pending_confirmation"] = true
			}
			var prevEnv map[string]any
			_ = json.Unmarshal(dbResult, &prevEnv)
			origStatus, _ := prevEnv["room_original_handoff_status"].(string)
			notifiedStatus, _ := prevEnv["room_notified_status"].(string)
			if strings.TrimSpace(origStatus) == "" {
				var originalExists bool
				if existsErr := tx.QueryRow(batchCtx, `SELECT EXISTS(SELECT 1 FROM messages WHERE id = $1)`, typedcard.DecisionHandoffMessageID(decisionID)).Scan(&originalExists); existsErr != nil {
					return typedcard.DecisionCleanupOutcomeSkipped, existsErr
				}
				if originalExists {
					if strings.TrimSpace(notifiedStatus) == "failed_pending_confirmation" {
						patchObj["room_original_handoff_status"] = "failed_pending_confirmation"
					} else {
						patchObj["room_original_handoff_status"] = "failed"
					}
				}
			}
			patch, marshalErr := json.Marshal(patchObj)
			if marshalErr != nil {
				return typedcard.DecisionCleanupOutcomeSkipped, marshalErr
			}
			if _, execErr := tx.Exec(batchCtx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || $2::jsonb
WHERE id = $1
  AND status = 'failed'`, decisionID, patch); execErr != nil {
				return typedcard.DecisionCleanupOutcomeSkipped, execErr
			}
			confirmedPendingFence = true
		}
	}

	deleteKeys, refErr := s.collectUnreferencedStagedKeysLockedInTx(batchCtx, tx, decisionID, dbStatus, remainingKeys)
	if refErr != nil {
		return typedcard.DecisionCleanupOutcomeSkipped, refErr
	}
	if len(deleteKeys) == 0 {
		if confirmedPendingFence {
			if commitErr := tx.Commit(batchCtx); commitErr != nil {
				return typedcard.DecisionCleanupOutcomeSkipped, commitErr
			}
		}
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}

	// Commit the fence rows (and release DB locks) BEFORE unlinking any files in
	// object storage so any paused unmodified BASE worker hits ErrConflict/23505.
	if err := tx.Commit(batchCtx); err != nil {
		if s.logger != nil {
			s.logger.Error("commit staged Skill cleanup fence tx", "decision_id", decisionID, "status", dbStatus, "error", err)
		}
		return typedcard.DecisionCleanupOutcomeSkipped, err
	}

	newlyDeleted, deleteErr := s.deleteStagedKeysInBatchWithProgress(batchCtx, decisionID, dbStatus, deleteKeys)
	updatedDeleted, updatedDeletedSet := mergeSortedDeletedKeysFor(alreadyDeleted, newlyDeleted, validKeys)
	allComplete := deleteErr == nil && len(validKeys) == len(dedupKeys) && allStagedKeysDeleted(validKeys, updatedDeletedSet)
	if len(newlyDeleted) > 0 || allComplete {
		if persistErr := s.recordStagedCleanupProgress(batchCtx, decisionID, updatedDeleted, allComplete); persistErr != nil {
			if s.logger != nil {
				s.logger.Error("record staged Skill cleanup progress", "decision_id", decisionID, "status", dbStatus, "error", persistErr)
			}
			return typedcard.DecisionCleanupOutcomeSkipped, errors.Join(deleteErr, persistErr)
		}
	}
	if deleteErr != nil {
		return typedcard.DecisionCleanupOutcomeSkipped, deleteErr
	}
	if len(newlyDeleted) == 0 {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	return typedcard.DecisionCleanupOutcomeCleaned, nil
}

func (s *Service) recordStagedCleanupProgress(ctx context.Context, decisionID string, deletedKeys []string, completed bool) error {
	patch := map[string]any{
		"staged_cleanup_deleted_keys": deletedKeys,
	}
	if completed {
		patch["staged_cleanup_completed_at"] = time.Now().UTC().Format(time.RFC3339Nano)
	}
	patchJSON, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `UPDATE decisions
SET result = CASE
		WHEN jsonb_typeof(result) = 'object' THEN result
		ELSE '{}'::jsonb
	END || $2::jsonb
WHERE id = $1
  AND status IN ('failed', 'denied', 'expired')`, decisionID, patchJSON)
	return err
}

// ReconcileCommittedSkillPublishInTx acquires the shared unified Skill policy
// lock inside finishDecision's locked transaction (strict lock order:
// decisions FOR UPDATE -> AcquireUnifiedSkillPolicySharedLock ->
// command_replays) so any in-flight unmodified BASE publish finishes before
// command_replays is inspected. When a committed publication exists, it
// promotes the decision directly to succeeded; otherwise it inserts reserved
// command_replays fence rows across all eligible accounts within the cap.
func (s *Service) ReconcileCommittedSkillPublishInTx(ctx context.Context, tx pgx.Tx, claim typedcard.ClaimedDecision) (typedcard.DecisionResult, bool, error) {
	if s == nil || tx == nil || len(claim.Request) == 0 {
		return typedcard.DecisionResult{}, false, nil
	}
	pub, ok := decodeSkillPublishRequest(claim.Request)
	if !ok {
		return typedcard.DecisionResult{}, false, nil
	}
	lockCtx, cancel := context.WithTimeout(ctx, s.effectiveStagedCleanupTimeout())
	defer cancel()
	if err := store.New(tx).AcquireUnifiedSkillPolicySharedLock(lockCtx); err != nil {
		return typedcard.DecisionResult{}, false, err
	}
	if len(pub.PackageSHA256) == 64 {
		if replayed, found, err := s.lookupCommittedSkillPublishReplayWithDB(ctx, tx, claim, pub); err != nil || found {
			return replayed, found, err
		}
	}
	if strings.TrimSpace(claim.ID) == "" || strings.TrimSpace(claim.TenantID) == "" || strings.TrimSpace(claim.RequestedByActorID) == "" {
		return typedcard.DecisionResult{}, false, nil
	}
	insertedScopes, completedReplay, err := s.ensureSkillPublishFailedFencesInTx(ctx, tx, claim.TenantID, claim.RequestedByActorID, claim.ID)
	if errors.Is(err, errSkillPublishFenceIncomplete) {
		// Allow finishDecision to record terminal failed status with
		// fence_status=pending so Room/Task notices report pending confirmation
		// while post-commit cleanup defers blob deletion fail-closed.
		return typedcard.DecisionResult{Status: "failed", FenceStatus: "pending"}, true, nil
	}
	if err != nil {
		return typedcard.DecisionResult{}, false, err
	}
	if completedReplay {
		if len(pub.PackageSHA256) == 64 {
			replayed, found, replayErr := s.lookupCommittedSkillPublishReplayWithDB(ctx, tx, claim, pub)
			if replayErr != nil {
				return typedcard.DecisionResult{}, false, replayErr
			}
			if found {
				if delErr := deleteInsertedSkillPublishFencesInTx(ctx, tx, claim.TenantID, claim.RequestedByActorID, claim.ID, insertedScopes); delErr != nil {
					return typedcard.DecisionResult{}, false, delErr
				}
				return replayed, true, nil
			}
		}
		return typedcard.DecisionResult{}, false, nil
	}
	return typedcard.DecisionResult{Status: "failed", FenceStatus: "confirmed"}, true, nil
}
