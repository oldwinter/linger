package agentregistry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// StageSkillPackageFiles stores validated Skill package files in object storage
// prior to Sponsor confirmation. Nothing is recorded in skills or bindings until
// the confirmation card is approved.
func (s *Service) StageSkillPackageFiles(ctx context.Context, pkg skill.Package) ([]typedcard.StagedSkillFileRef, error) {
	stored, err := s.storeSkillPackageFiles(ctx, pkg)
	if err != nil {
		return nil, internal("stage Skill package for confirmation", err)
	}
	refs := make([]typedcard.StagedSkillFileRef, 0, len(stored))
	for _, item := range stored {
		refs = append(refs, typedcard.StagedSkillFileRef{
			Path:      item.File.Path,
			MediaType: item.File.MediaType,
			SizeBytes: item.File.SizeBytes,
			SHA256Hex: hex.EncodeToString(item.File.SHA256[:]),
			ObjectKey: item.Object.Key,
		})
	}
	return refs, nil
}

// DeleteStagedSkillPackageFiles removes staged objects that were never
// referenced by a committed Skill publication. It is idempotent and uses a
// detached bounded context per object so request cancellation cannot strand
// cleanup.
func (s *Service) DeleteStagedSkillPackageFiles(ctx context.Context, refs []typedcard.StagedSkillFileRef) {
	if s == nil || s.artifacts == nil {
		return
	}
	for _, ref := range refs {
		if strings.TrimSpace(ref.ObjectKey) == "" {
			continue
		}
		if err := artifactstore.DeleteDetached(ctx, s.artifacts, ref.ObjectKey); err != nil {
			if s.logger != nil {
				s.logger.Error("remove staged Skill confirmation object", "object_key", ref.ObjectKey, "error", err)
			}
		}
	}
}

// CleanupSkillPublishDecision removes staged Skill package blobs when an
// agent_change Skill publish or install confirmation decision ends without
// taking effect (denied, expired, or terminal failed).
func (s *Service) CleanupSkillPublishDecision(ctx context.Context, decisionID, status string, rawRequest json.RawMessage) {
	if s == nil || len(rawRequest) == 0 {
		return
	}
	var req typedcard.AgentChangeRequest
	if err := json.Unmarshal(rawRequest, &req); err != nil {
		if s.logger != nil {
			s.logger.Error("decode Skill confirmation decision request for cleanup", "decision_id", decisionID, "status", status, "error", err)
		}
		return
	}
	if req.SkillPublish == nil || len(req.SkillPublish.StagedFiles) == 0 {
		return
	}
	s.DeleteStagedSkillPackageFiles(ctx, req.SkillPublish.StagedFiles)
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
		if identityErr := tx.QueryRow(ctx, `SELECT name FROM skills WHERE id = $1`, bindings[index].SkillID).Scan(&name); identityErr != nil {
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
// Terminal failed outcomes clean up unreferenced staged blobs idempotently;
// transient errors and succeeded publications keep staged objects intact.
func (s *Service) runSkillPublishDecision(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.AgentSkillPublishRequest) (typedcard.DecisionResult, error) {
	fail := func(outcome string) (typedcard.DecisionResult, error) {
		s.DeleteStagedSkillPackageFiles(ctx, req.StagedFiles)
		return typedcard.DecisionResult{Status: "failed", Outcome: outcome}, nil
	}
	if strings.TrimSpace(req.AgentManagementID) == "" || len(req.PackageSHA256) != 64 || len(req.StagedFiles) == 0 {
		return fail("the staged Skill package request is incomplete.")
	}
	sponsor, err := s.queries.GetActor(ctx, store.GetActorParams{ID: decision.DeciderActorID, TenantID: decision.TenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return fail("the Sponsor is no longer active.")
	}
	if err != nil {
		return typedcard.DecisionResult{}, err
	}
	if !sponsor.AccountID.Valid {
		return fail("the Sponsor no longer has an account.")
	}

	pkg, storedFiles, outcome := s.loadVerifiedStagedSkillPackage(ctx, req)
	if outcome != "" {
		return fail(outcome)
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
		SkillPackageUploadOptions{},
	)
	if err != nil {
		if !keepSkillPackageObjects(referenced, err) {
			if reason, terminal := skillPublishDecisionFailure(err); terminal {
				return fail(reason)
			}
		}
		return typedcard.DecisionResult{}, err
	}
	var binding struct {
		BindingVersion int64 `json:"binding_version"`
		Skill          struct {
			SkillID         string `json:"skill_id"`
			ManifestVersion string `json:"manifest_version"`
		} `json:"skill"`
	}
	if err := json.Unmarshal(result.Body, &binding); err != nil {
		return typedcard.DecisionResult{}, err
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"skill_id":         binding.Skill.SkillID,
			"name":             pkg.Name,
			"manifest_version": binding.Skill.ManifestVersion,
			"binding_version":  binding.BindingVersion,
			"action":           req.Action,
			"source":           req.Source,
			"replayed":         result.Replay,
		},
	}, nil
}

func (s *Service) loadVerifiedStagedSkillPackage(ctx context.Context, req typedcard.AgentSkillPublishRequest) (skill.Package, []storedSkillPackageFile, string) {
	files := make([]skill.PackageFile, 0, len(req.StagedFiles))
	stored := make([]storedSkillPackageFile, 0, len(req.StagedFiles))
	var totalBytes int64
	var skillMD []byte
	for _, ref := range req.StagedFiles {
		if !skill.ValidatePackageFilePath(ref.Path) || strings.TrimSpace(ref.ObjectKey) == "" || ref.SizeBytes < 0 {
			return skill.Package{}, nil, "staged Skill file metadata is invalid."
		}
		expectedHash, err := hex.DecodeString(ref.SHA256Hex)
		if err != nil || len(expectedHash) != sha256.Size {
			return skill.Package{}, nil, "staged Skill file digest is invalid."
		}
		content, err := s.readSkillPackageObject(ctx, ref.ObjectKey, ref.SizeBytes, expectedHash)
		if err != nil {
			return skill.Package{}, nil, "staged Skill package is no longer available or failed integrity verification."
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
		return skill.Package{}, nil, "staged Skill package is missing root SKILL.md."
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	canonicalDigest := skill.CanonicalPackageDigest(files)
	if hex.EncodeToString(canonicalDigest[:]) != req.PackageSHA256 {
		return skill.Package{}, nil, "staged Skill package digest does not match the approved package."
	}
	matter, err := skill.ParsePackageFrontmatter(skillMD)
	if err != nil {
		return skill.Package{}, nil, "staged SKILL.md frontmatter is invalid."
	}
	pkg := skill.Package{
		Frontmatter: matter,
		Name:        matter.Name,
		Description: matter.Description,
		Files:       files,
		SizeBytes:   totalBytes,
		SHA256:      canonicalDigest,
	}
	return pkg, stored, ""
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
