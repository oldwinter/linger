package agentregistry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

const stagedSkillCleanupTimeout = 30 * time.Second

// StageSkillPackageFiles stores validated Skill package files in object storage
// under decision-bound 39-character keys scoped to tenantID and decisionID
// prior to Sponsor confirmation. Nothing is recorded in skills or bindings
// until the confirmation card is approved.
func (s *Service) StageSkillPackageFiles(ctx context.Context, tenantID, decisionID string, pkg skill.Package) ([]typedcard.StagedSkillFileRef, error) {
	stored, err := s.storeStagedSkillPackageFiles(ctx, tenantID, decisionID, pkg)
	if err != nil {
		return nil, internal("stage Skill package for confirmation", err)
	}
	refs := make([]typedcard.StagedSkillFileRef, 0, len(stored))
	for _, item := range stored {
		refs = append(refs, typedcard.StagedSkillFileRef{
			Path:      item.File.Path,
			MediaType: item.File.MediaType,
			SizeBytes: item.Object.Size,
			SHA256Hex: hex.EncodeToString(item.Object.SHA256[:]),
			ObjectKey: item.Object.Key,
		})
	}
	return refs, nil
}

func (s *Service) effectiveStagedCleanupTimeout() time.Duration {
	if s != nil && s.stagedCleanupTimeout > 0 {
		return s.stagedCleanupTimeout
	}
	return stagedSkillCleanupTimeout
}

// DeleteStagedSkillPackageFiles removes newly staged objects bound to
// (tenantID, decisionID) that are not referenced by any committed Skill
// manifest, document/media artifact, or live confirmation decision. It detaches
// from the caller's request cancellation and short HTTP deadlines once for the
// entire batch, deduplicates keys, and treats already-deleted objects as benign.
func (s *Service) DeleteStagedSkillPackageFiles(ctx context.Context, tenantID, decisionID string, refs []typedcard.StagedSkillFileRef) {
	if s == nil || s.artifacts == nil || len(refs) == 0 {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	batchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.effectiveStagedCleanupTimeout())
	defer cancel()
	_, _ = s.deleteValidatedStagedSkillFiles(batchCtx, tenantID, decisionID, "", refs, true)
}

func (s *Service) deleteValidatedStagedSkillFiles(batchCtx context.Context, tenantID, decisionID, status string, refs []typedcard.StagedSkillFileRef, requireDecisionBound bool) (typedcard.DecisionCleanupOutcome, error) {
	validKeys := s.filterOwnedStagedObjectKeys(tenantID, decisionID, status, refs, requireDecisionBound)
	if len(validKeys) == 0 {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	deleteKeys, refErr := s.resolveUnreferencedStagedKeys(batchCtx, decisionID, status, validKeys)
	if len(deleteKeys) == 0 {
		return typedcard.DecisionCleanupOutcomeSkipped, refErr
	}
	deleteErr := errors.Join(refErr, s.deleteStagedKeysInBatch(batchCtx, decisionID, status, deleteKeys))
	if deleteErr != nil {
		return typedcard.DecisionCleanupOutcomeSkipped, deleteErr
	}
	return typedcard.DecisionCleanupOutcomeCleaned, nil
}

func hasDecisionBoundStagedSkillKey(keys []string) bool {
	for _, key := range keys {
		if artifactstore.IsDecisionBoundStagedSkillKey(key) {
			return true
		}
	}
	return false
}

func hasDecisionBoundStagedFileRef(refs []typedcard.StagedSkillFileRef) bool {
	for _, ref := range refs {
		if artifactstore.IsDecisionBoundStagedSkillKey(strings.TrimSpace(ref.ObjectKey)) {
			return true
		}
	}
	return false
}

func validateStagedSkillKeyForDecision(tenantID, decisionID, key string, requireDecisionBound bool) error {
	if err := artifactstore.ValidateObjectKey(key); err != nil {
		return err
	}
	if requireDecisionBound || artifactstore.IsDecisionBoundStagedSkillKey(key) {
		return artifactstore.ValidateDecisionBoundStagedSkillKey(tenantID, decisionID, key)
	}
	return nil
}

func (s *Service) filterOwnedStagedObjectKeys(tenantID, decisionID, status string, refs []typedcard.StagedSkillFileRef, requireDecisionBound bool) []string {
	keys := deduplicateStagedObjectKeys(refs)
	if len(keys) == 0 {
		return nil
	}
	strict := requireDecisionBound || hasDecisionBoundStagedSkillKey(keys)
	valid := make([]string, 0, len(keys))
	for _, key := range keys {
		if err := validateStagedSkillKeyForDecision(tenantID, decisionID, key, strict); err != nil {
			if s.logger != nil {
				s.logger.Warn("skip deleting staged Skill confirmation object failing tenant/decision ownership check", "decision_id", decisionID, "status", status, "object_key", key, "error", err)
			}
			continue
		}
		valid = append(valid, key)
	}
	return valid
}

func (s *Service) resolveUnreferencedStagedKeys(batchCtx context.Context, decisionID, status string, validKeys []string) ([]string, error) {
	if s.stagedObjectRefChecker != nil {
		unreferenced := make([]string, 0, len(validKeys))
		var refErr error
		for _, key := range validKeys {
			if batchCtx.Err() != nil {
				if s.logger != nil {
					s.logger.Error("stop staged Skill cleanup after batch deadline expired", "decision_id", decisionID, "status", status, "object_key", key, "error", batchCtx.Err())
				}
				return unreferenced, errors.Join(refErr, batchCtx.Err())
			}
			referenced, err := s.stagedObjectRefChecker(batchCtx, decisionID, key)
			if err != nil {
				if s.logger != nil {
					s.logger.Error("check staged Skill confirmation object references before cleanup", "decision_id", decisionID, "status", status, "object_key", key, "error", err)
				}
				refErr = errors.Join(refErr, err)
				if batchCtx.Err() != nil {
					return unreferenced, refErr
				}
				continue
			}
			if referenced {
				if s.logger != nil {
					s.logger.Warn("skip deleting still-referenced staged Skill confirmation object", "decision_id", decisionID, "status", status, "object_key", key)
				}
				continue
			}
			unreferenced = append(unreferenced, key)
		}
		return unreferenced, refErr
	}
	if s.pool == nil {
		return validKeys, nil
	}
	tx, err := s.pool.BeginTx(batchCtx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		if s.logger != nil {
			s.logger.Error("begin staged Skill cleanup reference check tx", "decision_id", decisionID, "status", status, "error", err)
		}
		return nil, err
	}
	defer tx.Rollback(batchCtx)
	return s.collectUnreferencedStagedKeysInTx(batchCtx, tx, decisionID, status, validKeys)
}

func (s *Service) deleteStagedKeysInBatch(batchCtx context.Context, decisionID, status string, keys []string) error {
	_, err := s.deleteStagedKeysInBatchWithProgress(batchCtx, decisionID, status, keys)
	return err
}

func (s *Service) deleteStagedKeysInBatchWithProgress(batchCtx context.Context, decisionID, status string, keys []string) ([]string, error) {
	var (
		deleted   []string
		deleteErr error
	)
	for _, key := range keys {
		if batchCtx.Err() != nil {
			if s.logger != nil {
				s.logger.Error("stop staged Skill cleanup after batch deadline expired", "decision_id", decisionID, "status", status, "object_key", key, "error", batchCtx.Err())
			}
			deleteErr = errors.Join(deleteErr, batchCtx.Err())
			break
		}
		if err := s.artifacts.Delete(batchCtx, key); err != nil {
			if errors.Is(err, artifactstore.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
				deleted = append(deleted, key)
				continue
			}
			if s.logger != nil {
				s.logger.Error("remove staged Skill confirmation object", "decision_id", decisionID, "status", status, "object_key", key, "error", err)
			}
			deleteErr = errors.Join(deleteErr, err)
			if batchCtx.Err() != nil {
				break
			}
			continue
		}
		deleted = append(deleted, key)
	}
	return deleted, deleteErr
}

func deduplicateStagedObjectKeys(refs []typedcard.StagedSkillFileRef) []string {
	seen := make(map[string]struct{}, len(refs))
	keys := make([]string, 0, len(refs))
	for _, ref := range refs {
		key := strings.TrimSpace(ref.ObjectKey)
		if key == "" {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		keys = append(keys, key)
	}
	return keys
}

func batchCleanupContext(parent context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	if parent == nil {
		return context.WithTimeout(context.Background(), timeout)
	}
	if deadline, ok := parent.Deadline(); ok && parent.Err() == nil && time.Until(deadline) < timeout {
		return context.WithDeadline(context.WithoutCancel(parent), deadline)
	}
	return context.WithTimeout(context.WithoutCancel(parent), timeout)
}

func isTerminalCleanupDecisionStatus(status string) bool {
	return status == "failed" || status == "denied" || status == "expired"
}

func isApprovedSkillPublishPayloadValid(view, request, answer []byte) bool {
	return typedcard.VerifyApprovedDecisionPayloadLock(typedcard.DecisionKindAgentChange, view, request, answer) == nil
}

func (s *Service) isCleanupDecisionPayloadLockValid(decisionID, dbStatus string, dbView, dbRequest, dbAnswer []byte) bool {
	var lockErr error
	if dbStatus == "failed" {
		lockErr = typedcard.VerifyApprovedDecisionPayloadLock(typedcard.DecisionKindAgentChange, dbView, dbRequest, dbAnswer)
	} else {
		lockErr = typedcard.VerifyDecisionPayloadLock(typedcard.DecisionKindAgentChange, dbView, dbRequest, dbAnswer)
	}
	if lockErr != nil {
		if s.logger != nil {
			s.logger.Warn("skip staged Skill cleanup because stored decision payload lock failed integrity verification", "decision_id", decisionID, "status", dbStatus, "error", lockErr)
		}
		return false
	}
	return true
}

// CleanupSkillPublishDecision removes unreferenced staged Skill package blobs
// after an agent_change Skill publish or install confirmation decision commits
// a terminal non-succeeded status (denied, expired, or failed). When backed by
// PostgreSQL, it independently verifies the committed decision row's status,
// authoritative tenant_id, sealed request and approved-answer payload lock,
// decision-bound key ownership, exhaustive account fencing (for failed or
// approved decisions), and batched live references inside one lock-ordered
// transaction before deleting and persisting completion progress. It returns a
// non-nil error only when cleanup could not complete due to a retryable lock,
// fencing-cap deferral, database, or object-store failure.
func (s *Service) CleanupSkillPublishDecision(ctx context.Context, tenantID, decisionID, status string, rawRequest json.RawMessage) (typedcard.DecisionCleanupOutcome, error) {
	if s == nil || s.artifacts == nil || (len(rawRequest) == 0 && s.pool == nil) {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	batchCtx, cancel := batchCleanupContext(ctx, s.effectiveStagedCleanupTimeout())
	defer cancel()

	if s.pool != nil && strings.TrimSpace(decisionID) != "" {
		return s.cleanupCommittedSkillPublishDecision(batchCtx, tenantID, decisionID, status)
	}

	pub, ok := decodeSkillPublishRequest(rawRequest)
	if !ok || len(pub.StagedFiles) == 0 {
		return typedcard.DecisionCleanupOutcomeSkipped, nil
	}
	return s.deleteValidatedStagedSkillFiles(batchCtx, tenantID, decisionID, status, pub.StagedFiles, false)
}

func decodeSkillPublishRequest(raw json.RawMessage) (typedcard.AgentSkillPublishRequest, bool) {
	var req typedcard.AgentChangeRequest
	if json.Unmarshal(raw, &req) != nil || req.SkillPublish == nil {
		return typedcard.AgentSkillPublishRequest{}, false
	}
	return *req.SkillPublish, true
}

// SkillPublishPreview describes the resolved target Agent and planned manifest
// version for a Skill publish or install confirmation card.
type SkillPublishPreview struct {
	AgentName       string
	ManifestVersion string
}

// CheckAgentSkillPublishPreconditions verifies that the Agent exists, is owned
// by its Sponsor, and does not collide with a managed default Skill name before
// posting a confirmation card.
func (s *Service) CheckAgentSkillPublishPreconditions(ctx context.Context, tenantID, agentManagementID string, pkg skill.Package) (SkillPublishPreview, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return SkillPublishPreview{}, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	authority, err := q.AuthorizeAgentSkillBindingRuntimeWrite(ctx, store.AuthorizeAgentSkillBindingRuntimeWriteParams{
		AgentManagementID: agentManagementID, TenantID: tenantID,
	})
	if err != nil {
		return SkillPublishPreview{}, err
	}
	agentActor, err := q.GetActor(ctx, store.GetActorParams{ID: authority.ActorID, TenantID: tenantID})
	if err != nil {
		return SkillPublishPreview{}, err
	}
	bindings, err := q.ListAgentSkillBindings(ctx, store.ListAgentSkillBindingsParams{
		AgentActorID: authority.ActorID, TenantID: tenantID,
	})
	if err != nil {
		return SkillPublishPreview{}, err
	}
	var matched *store.AgentSkillBinding
	for index := range bindings {
		var name string
		if identityErr := tx.QueryRow(
			ctx,
			`SELECT name FROM skills WHERE skill_id = $1 AND ((owner_kind = 'tenant' AND tenant_id = $2) OR (owner_kind = 'platform' AND tenant_id IS NULL))`,
			bindings[index].SkillID,
			tenantID,
		).Scan(&name); identityErr != nil {
			return SkillPublishPreview{}, identityErr
		}
		if name == pkg.Name {
			matched = &bindings[index]
			break
		}
	}
	if matched == nil {
		defaults, defaultErr := q.ListAllowedRequiredPlatformSkillSnapshotPackagesForAgent(ctx, authority.ActorID)
		if defaultErr != nil {
			return SkillPublishPreview{}, defaultErr
		}
		for _, item := range defaults {
			if item.PackageName == pkg.Name || item.Name == pkg.Name {
				return SkillPublishPreview{}, ErrSkillDefaultNameConflict
			}
		}
		return SkillPublishPreview{
			AgentName:       agentActor.DisplayName,
			ManifestVersion: uploadedSkillVersion(pkg, "1.0.0"),
		}, nil
	}
	nextVersion, err := nextUploadedManifestVersion(ctx, q, matched.SkillID, matched.ManifestVersion, pkg)
	if err != nil {
		return SkillPublishPreview{}, err
	}
	return SkillPublishPreview{
		AgentName:       agentActor.DisplayName,
		ManifestVersion: nextVersion,
	}, nil
}

// runSkillPublishDecision executes an approved Skill publish or install
// confirmation idempotently once, re-verifying every staged object hash and the
// canonical package digest before committing any Skill or binding rows.
// It never deletes staged blobs directly; post-commit cleanup is owned
// exclusively by typedcard once a terminal failed decision status commits.
func (s *Service) runSkillPublishDecision(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.AgentSkillPublishRequest) (typedcard.DecisionResult, error) {
	// Always recover an already-committed publication (including legacy BASE
	// decisions whose finishDecision hit 40001/retry) before validating staged
	// metadata or re-checking Sponsor authority.
	if len(req.PackageSHA256) == 64 {
		if replayed, found, err := s.lookupCommittedSkillPublishReplay(ctx, decision, req); err != nil {
			return typedcard.DecisionResult{}, err
		} else if found {
			return replayed, nil
		}
	}
	if strings.TrimSpace(req.AgentManagementID) == "" || len(req.PackageSHA256) != 64 || len(req.StagedFiles) == 0 {
		return typedcard.DecisionResult{Status: "failed", Outcome: "the staged Skill package request is incomplete."}, nil
	}
	if !isApprovedSkillPublishPayloadValid(decision.View, decision.Request, decision.Answer) {
		return typedcard.DecisionResult{
			Status:  "failed",
			Outcome: "payload_digest_mismatch: the approved payload changed before execution, so nothing ran. Request a fresh approval.",
		}, nil
	}
	approvedDigest, _ := typedcard.ApprovedDecisionPayloadDigest(decision.Answer)
	sponsor, err := s.queries.GetActor(ctx, store.GetActorParams{ID: decision.DeciderActorID, TenantID: decision.TenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return typedcard.DecisionResult{Status: "failed", Outcome: "the Sponsor is no longer active."}, nil
	}
	if err != nil {
		return typedcard.DecisionResult{}, err
	}
	if !sponsor.AccountID.Valid {
		return typedcard.DecisionResult{Status: "failed", Outcome: "the Sponsor no longer has an account."}, nil
	}

	pkg, storedFiles, err := s.loadVerifiedStagedSkillPackage(ctx, decision.TenantID, decision.ID, req)
	if err != nil {
		var terminalErr terminalSkillPublishError
		if errors.As(err, &terminalErr) {
			return typedcard.DecisionResult{Status: "failed", Outcome: terminalErr.outcome}, nil
		}
		return typedcard.DecisionResult{}, err
	}

	upload := s.uploadAgentSkillPackageTx
	if s.skillPublishUploader != nil {
		upload = s.skillPublishUploader
	}
	result, referenced, err := upload(
		ctx,
		SponsorSkillUploadCaller(sponsor.AccountID.String),
		decision.TenantID,
		decision.RequestedByActorID,
		"skill-confirm:"+decision.ID,
		pkg,
		storedFiles,
		SkillPackageUploadOptions{
			ConfirmDecisionID:            decision.ID,
			ConfirmClaimToken:            decision.ClaimToken,
			ConfirmApprovedPayloadDigest: approvedDigest,
		},
	)
	if err != nil {
		if errors.Is(err, errSkillPublishDecisionPayloadLockMismatch) {
			return typedcard.DecisionResult{
				Status:  "failed",
				Outcome: "payload_digest_mismatch: the approved payload changed before execution, so nothing ran. Request a fresh approval.",
			}, nil
		}
		if errors.Is(err, errSkillPublishDecisionNotExecuting) {
			if replayed, found, replayErr := s.lookupCommittedSkillPublishReplay(ctx, decision, req); replayErr != nil {
				return typedcard.DecisionResult{}, replayErr
			} else if found {
				return replayed, nil
			}
			return typedcard.DecisionResult{Status: "failed", Outcome: "the Skill confirmation decision is no longer executing."}, nil
		}
		if !keepSkillPackageObjects(referenced, err) {
			if reason, terminal := skillPublishDecisionFailure(err); terminal {
				// Re-check committed replay in case a concurrent attempt committed
				// before Sponsor or Agent authorization lapsed.
				if replayed, found, replayErr := s.lookupCommittedSkillPublishReplay(ctx, decision, req); replayErr != nil {
					return typedcard.DecisionResult{}, replayErr
				} else if found {
					return replayed, nil
				}
				return typedcard.DecisionResult{Status: "failed", Outcome: reason}, nil
			}
		}
		return typedcard.DecisionResult{}, err
	}
	return buildSkillPublishSuccessResult(result.Body, pkg.Name, req, result.Replay)
}

func buildSkillPublishSuccessResult(body []byte, skillName string, req typedcard.AgentSkillPublishRequest, replayed bool) (typedcard.DecisionResult, error) {
	var binding struct {
		BindingVersion int64 `json:"binding_version"`
		Skill          struct {
			SkillID         string `json:"skill_id"`
			ManifestVersion string `json:"manifest_version"`
		} `json:"skill"`
	}
	if err := json.Unmarshal(body, &binding); err != nil {
		return typedcard.DecisionResult{}, err
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"skill_id":         binding.Skill.SkillID,
			"name":             skillName,
			"manifest_version": binding.Skill.ManifestVersion,
			"binding_version":  binding.BindingVersion,
			"action":           req.Action,
			"source":           req.Source,
			"replayed":         replayed,
		},
	}, nil
}

type skillPublishRowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s *Service) lookupCommittedSkillPublishReplay(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.AgentSkillPublishRequest) (typedcard.DecisionResult, bool, error) {
	if strings.TrimSpace(decision.ID) == "" || strings.TrimSpace(decision.TenantID) == "" || strings.TrimSpace(decision.RequestedByActorID) == "" {
		return typedcard.DecisionResult{}, false, nil
	}
	if s.skillPublishReplayLookup != nil {
		responseBody, skillName, found, err := s.skillPublishReplayLookup(ctx, decision.TenantID, decision.RequestedByActorID, decision.ID, req.PackageSHA256)
		if err != nil || !found {
			return typedcard.DecisionResult{}, false, err
		}
		return s.finalizeCommittedSkillPublishReplay(ctx, s.pool, decision, req, responseBody, skillName)
	}
	if s.pool == nil {
		return typedcard.DecisionResult{}, false, nil
	}
	return s.lookupCommittedSkillPublishReplayWithDB(ctx, s.pool, decision, req)
}

func (s *Service) lookupCommittedSkillPublishReplayWithDB(ctx context.Context, db skillPublishRowQuerier, decision typedcard.ClaimedDecision, req typedcard.AgentSkillPublishRequest) (typedcard.DecisionResult, bool, error) {
	if db == nil || strings.TrimSpace(decision.ID) == "" || strings.TrimSpace(decision.TenantID) == "" || strings.TrimSpace(decision.RequestedByActorID) == "" {
		return typedcard.DecisionResult{}, false, nil
	}
	operation := "uploadAgentSkillPackage:" + decision.TenantID + ":" + decision.RequestedByActorID
	replayKey := "skill-confirm:" + decision.ID
	requestHash := idempotency.HashRequest(map[string]any{"package_sha256": req.PackageSHA256})
	var responseBody []byte
	queryErr := db.QueryRow(ctx, `SELECT response_body
FROM command_replays
WHERE operation = $1
  AND key = $2
  AND request_hash = $3
  AND state = 'completed'
  AND scope LIKE 'account:%'
ORDER BY created_at DESC
LIMIT 1`, operation, replayKey, requestHash).Scan(&responseBody)
	if errors.Is(queryErr, pgx.ErrNoRows) {
		return typedcard.DecisionResult{}, false, nil
	}
	if queryErr != nil {
		return typedcard.DecisionResult{}, false, queryErr
	}
	return s.finalizeCommittedSkillPublishReplay(ctx, db, decision, req, responseBody, "")
}

func (s *Service) finalizeCommittedSkillPublishReplay(ctx context.Context, db skillPublishRowQuerier, decision typedcard.ClaimedDecision, req typedcard.AgentSkillPublishRequest, responseBody []byte, skillName string) (typedcard.DecisionResult, bool, error) {
	if skillName == "" && len(decision.View) > 0 {
		var view typedcard.AgentChangeView
		if json.Unmarshal(decision.View, &view) == nil && view.SkillReview != nil {
			skillName = strings.TrimSpace(view.SkillReview.SkillName)
		}
	}
	if skillName == "" && db != nil {
		var binding struct {
			Skill struct {
				SkillID string `json:"skill_id"`
			} `json:"skill"`
		}
		if json.Unmarshal(responseBody, &binding) == nil && strings.TrimSpace(binding.Skill.SkillID) != "" {
			if nameErr := db.QueryRow(ctx, `SELECT name FROM skills WHERE skill_id = $1`, binding.Skill.SkillID).Scan(&skillName); nameErr != nil && !errors.Is(nameErr, pgx.ErrNoRows) {
				return typedcard.DecisionResult{}, false, nameErr
			}
		}
	}
	res, err := buildSkillPublishSuccessResult(responseBody, skillName, req, true)
	if err != nil {
		return typedcard.DecisionResult{}, false, err
	}
	return res, true, nil
}

type terminalSkillPublishError struct {
	outcome string
}

func (e terminalSkillPublishError) Error() string { return e.outcome }

func isPermanentStagedObjectReadError(err error) bool {
	return errors.Is(err, artifactstore.ErrNotFound) ||
		errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, artifactstore.ErrInvalidObjectKey) ||
		errors.Is(err, artifactstore.ErrContentMismatch)
}

func (s *Service) loadVerifiedStagedSkillPackage(ctx context.Context, tenantID, decisionID string, req typedcard.AgentSkillPublishRequest) (skill.Package, []storedSkillPackageFile, error) {
	files := make([]skill.PackageFile, 0, len(req.StagedFiles))
	stored := make([]storedSkillPackageFile, 0, len(req.StagedFiles))
	strictDecisionBound := hasDecisionBoundStagedFileRef(req.StagedFiles)
	var totalBytes int64
	var skillMD []byte
	for _, ref := range req.StagedFiles {
		if !skill.ValidatePackageFilePath(ref.Path) || validateStagedSkillKeyForDecision(tenantID, decisionID, ref.ObjectKey, strictDecisionBound) != nil || ref.SizeBytes < 0 {
			return skill.Package{}, nil, terminalSkillPublishError{outcome: "staged Skill file metadata is invalid."}
		}
		expectedHash, err := hex.DecodeString(ref.SHA256Hex)
		if err != nil || len(expectedHash) != sha256.Size {
			return skill.Package{}, nil, terminalSkillPublishError{outcome: "staged Skill file digest is invalid."}
		}
		content, err := s.readSkillPackageObject(ctx, ref.ObjectKey, ref.SizeBytes, expectedHash)
		if err != nil {
			if isPermanentStagedObjectReadError(err) {
				return skill.Package{}, nil, terminalSkillPublishError{outcome: "staged Skill package is no longer available or failed integrity verification."}
			}
			return skill.Package{}, nil, err
		}
		var digest [sha256.Size]byte
		copy(digest[:], expectedHash)
		pkgFile := skill.PackageFile{
			Path:      ref.Path,
			MediaType: ref.MediaType,
			SizeBytes: ref.SizeBytes,
			SHA256:    digest,
			Content:   content,
		}
		if ref.Path == "SKILL.md" {
			skillMD = content
		}
		totalBytes += ref.SizeBytes
		files = append(files, pkgFile)
		stored = append(stored, storedSkillPackageFile{
			File:   pkgFile,
			Object: artifactstore.Object{Key: ref.ObjectKey, Size: ref.SizeBytes, SHA256: digest},
		})
	}
	if len(skillMD) == 0 {
		return skill.Package{}, nil, terminalSkillPublishError{outcome: "staged Skill package is missing root SKILL.md."}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	canonicalDigest := skill.CanonicalPackageDigest(files)
	if hex.EncodeToString(canonicalDigest[:]) != req.PackageSHA256 {
		return skill.Package{}, nil, terminalSkillPublishError{outcome: "staged Skill package digest does not match the approved package."}
	}
	matter, err := skill.ParsePackageFrontmatter(skillMD)
	if err != nil {
		return skill.Package{}, nil, terminalSkillPublishError{outcome: "staged SKILL.md frontmatter is invalid."}
	}
	pkg := skill.Package{
		Frontmatter: matter,
		Name:        matter.Name,
		Description: matter.Description,
		Files:       files,
		SizeBytes:   totalBytes,
		SHA256:      canonicalDigest,
	}
	return pkg, stored, nil
}

func skillPublishDecisionFailure(err error) (string, bool) {
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return "the requesting Agent is no longer active or editable.", true
	case errors.Is(err, ErrSkillDefaultNameConflict), errors.Is(err, ErrAgentSkillEffectiveSetInvalid):
		return "the Skill conflicts with an existing managed default or effective Skill policy.", true
	case errors.Is(err, ErrSkillPackageImmutable):
		return "the requested Skill manifest version already exists.", true
	case errors.Is(err, ErrSkillIdentityConflict):
		return "SKILL.md name does not match the bound Skill identity.", true
	case errors.Is(err, ErrSkillInvalid):
		return "the Skill configuration is invalid.", true
	case errors.Is(err, ErrSkillManifestInactive):
		return "the Skill manifest is not active.", true
	default:
		return "", false
	}
}
