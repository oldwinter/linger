package agentregistry

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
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

func (s *Service) cleanupCommittedSkillPublishDecision(batchCtx context.Context, callerTenantID, decisionID, status string) error {
	// Lock order strictly matches uploadAgentSkillPackageTx and finishDecision:
	// decisions FOR UPDATE -> AcquireUnifiedSkillPolicySharedLock -> command_replays.
	tx, err := s.pool.Begin(batchCtx)
	if err != nil {
		if s.logger != nil {
			s.logger.Error("begin committed Skill cleanup tx", "decision_id", decisionID, "status", status, "error", err)
		}
		return err
	}
	defer tx.Rollback(batchCtx)

	var (
		dbStatus      string
		dbTenant      string
		dbRequestedBy string
		dbView        json.RawMessage
		dbRequest     json.RawMessage
		dbAnswer      json.RawMessage
		dbResult      json.RawMessage
	)
	scanErr := tx.QueryRow(batchCtx, `SELECT status, tenant_id, requested_by_actor_id, view, request, answer, result
FROM decisions
WHERE id = $1
FOR UPDATE`, decisionID).Scan(
		&dbStatus, &dbTenant, &dbRequestedBy, &dbView, &dbRequest, &dbAnswer, &dbResult,
	)
	if errors.Is(scanErr, pgx.ErrNoRows) {
		return nil
	}
	if scanErr != nil {
		if s.logger != nil {
			s.logger.Error("load decision row for staged Skill cleanup", "decision_id", decisionID, "status", status, "error", scanErr)
		}
		return scanErr
	}
	if !isTerminalCleanupDecisionStatus(dbStatus) {
		if s.logger != nil {
			s.logger.Warn("skip staged Skill cleanup because decision is not in terminal non-succeeded status", "decision_id", decisionID, "db_status", dbStatus, "status", status)
		}
		return nil
	}
	if strings.TrimSpace(callerTenantID) != "" && callerTenantID != dbTenant {
		if s.logger != nil {
			s.logger.Warn("skip staged Skill cleanup due to decision tenant mismatch", "decision_id", decisionID, "status", dbStatus)
		}
		return nil
	}
	if hasStagedCleanupCompletedMarker(dbResult) {
		return nil
	}
	if !s.isCleanupDecisionPayloadLockValid(decisionID, dbStatus, dbView, dbRequest, dbAnswer) {
		return nil
	}
	pub, ok := decodeSkillPublishRequest(dbRequest)
	if !ok || len(pub.StagedFiles) == 0 {
		return nil
	}
	dedupKeys := deduplicateStagedObjectKeys(pub.StagedFiles)
	validKeys := s.filterOwnedStagedObjectKeys(dbTenant, decisionID, dbStatus, pub.StagedFiles, false)
	if len(validKeys) == 0 {
		return nil
	}

	if err := store.New(tx).AcquireUnifiedSkillPolicySharedLock(batchCtx); err != nil {
		if s.logger != nil {
			s.logger.Error("lock skill policy for staged Skill cleanup reference check", "decision_id", decisionID, "status", dbStatus, "error", err)
		}
		return err
	}

	// Prove exhaustive account fencing inside the locked transaction BEFORE any
	// staged blob may be deleted on any failed (or approved-answer) decision.
	needsFence := dbStatus == "failed" || hasApproveDecisionAnswer(dbAnswer)
	if needsFence {
		_, completedReplay, fenceErr := s.ensureSkillPublishFailedFencesInTx(batchCtx, tx, dbTenant, dbRequestedBy, decisionID)
		if fenceErr != nil {
			if s.logger != nil {
				s.logger.Warn("defer staged Skill cleanup because exhaustive account fencing could not be proven", "decision_id", decisionID, "status", dbStatus, "error", fenceErr)
			}
			return fenceErr
		}
		if completedReplay {
			if s.logger != nil {
				s.logger.Warn("skip staged Skill cleanup because a completed Skill publication replay exists", "decision_id", decisionID, "status", dbStatus)
			}
			return nil
		}
	}

	deleteKeys, refErr := s.collectUnreferencedStagedKeysLockedInTx(batchCtx, tx, decisionID, dbStatus, validKeys)
	if refErr != nil {
		return refErr
	}
	if len(deleteKeys) == 0 {
		return nil
	}

	// Commit the fence rows (and release DB locks) BEFORE unlinking any files in
	// object storage so any paused unmodified BASE worker hits ErrConflict/23505.
	if err := tx.Commit(batchCtx); err != nil {
		if s.logger != nil {
			s.logger.Error("commit staged Skill cleanup fence tx", "decision_id", decisionID, "status", dbStatus, "error", err)
		}
		return err
	}

	if deleteErr := s.deleteStagedKeysInBatch(batchCtx, decisionID, dbStatus, deleteKeys); deleteErr != nil {
		return deleteErr
	}

	// Mark cleanup persistently completed ONLY when every staged file in the
	// request was owned, unreferenced, and deleted without error.
	if len(validKeys) == len(dedupKeys) && len(deleteKeys) == len(validKeys) {
		if err := s.markStagedCleanupCompleted(batchCtx, decisionID); err != nil {
			if s.logger != nil {
				s.logger.Error("record staged Skill cleanup completion marker", "decision_id", decisionID, "status", dbStatus, "error", err)
			}
			return err
		}
	}
	return nil
}

func (s *Service) markStagedCleanupCompleted(ctx context.Context, decisionID string) error {
	completedAt := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.pool.Exec(ctx, `UPDATE decisions
SET result = coalesce(result, '{}'::jsonb) || jsonb_build_object('staged_cleanup_completed_at', to_jsonb($2::text))
WHERE id = $1
  AND status IN ('failed', 'denied', 'expired')`, decisionID, completedAt)
	return err
}

// ReconcileCommittedSkillPublishInTx inspects command_replays inside
// finishDecision's locked transaction (while holding decisions FOR UPDATE) so a
// racing failed completion promotes to succeeded whenever an approved Skill
// publication already committed for this decision. When no publication
// committed and every eligible account fits within the bounded fencing cap, it
// inserts reserved command_replays fence rows atomically in the same
// transaction so paused unmodified BASE writers hit an idempotency conflict.
func (s *Service) ReconcileCommittedSkillPublishInTx(ctx context.Context, tx pgx.Tx, claim typedcard.ClaimedDecision) (typedcard.DecisionResult, bool, error) {
	if s == nil || tx == nil || len(claim.Request) == 0 {
		return typedcard.DecisionResult{}, false, nil
	}
	pub, ok := decodeSkillPublishRequest(claim.Request)
	if !ok {
		return typedcard.DecisionResult{}, false, nil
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
		// Allow finishDecision to record terminal failed status while
		// post-commit CleanupSkillPublishDecision defers blob deletion fail-closed.
		return typedcard.DecisionResult{}, false, nil
	}
	if err != nil {
		return typedcard.DecisionResult{}, false, err
	}
	if completedReplay && len(pub.PackageSHA256) == 64 {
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
