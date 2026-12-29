package agentregistry

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// SkillConflictPolicy controls how standalone publication handles an existing
// active personal Skill owned by the caller with the same slug.
type SkillConflictPolicy string

const (
	// SkillConflictError fails with ErrSkillAlreadyExists instead of silently publishing a new version.
	SkillConflictError SkillConflictPolicy = "error"
	// SkillConflictNewVersion publishes the next SemVer version on the caller's existing personal Skill.
	SkillConflictNewVersion SkillConflictPolicy = "new_version"
)

// LocalSkillImportOptions configures importing a validated local Skill package
// into the caller's Skill Library and optionally binding it to a Sponsor-owned Agent.
type LocalSkillImportOptions struct {
	OnConflict     SkillConflictPolicy
	AgentID        string
	ConfirmScripts bool
	RiskFlags      []string
}

// PublishSkillManifest stages a validated Skill package and publishes it
// directly into the caller's Skill Library without requiring an Agent binding.
// When targetSkillID is set, it publishes a new version on that owned Skill or
// forks a shared optional platform/workspace Skill into a private identity.
func (s *Service) PublishSkillManifest(
	ctx context.Context,
	accountID, tenantID, callerActorID, key, targetSkillID string,
	pkg skill.Package,
) (idempotency.Result, error) {
	objects, err := s.storeSkillPackageFiles(ctx, pkg)
	if err != nil {
		return idempotency.Result{}, internal("stage standalone Skill files", err)
	}
	result, referenced, err := s.publishSkillManifestTx(ctx, accountID, tenantID, callerActorID, key, targetSkillID, pkg, objects)
	if !keepSkillPackageObjects(referenced, err) {
		s.deleteSkillPackageObjects(ctx, objects)
	}
	return result, err
}

func (s *Service) publishSkillManifestTx(
	ctx context.Context,
	accountID, tenantID, callerActorID, key, targetSkillID string,
	pkg skill.Package,
	files []storedSkillPackageFile,
) (idempotency.Result, bool, error) {
	request := map[string]any{"package_sha256": hex.EncodeToString(pkg.SHA256[:])}
	if targetSkillID != "" {
		request["skill_id"] = targetSkillID
	}
	requestHash := idempotency.HashRequest(request)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return idempotency.Result{}, false, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err = q.AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
		return idempotency.Result{}, false, err
	}
	operation := "publishSkillManifest:" + tenantID + ":" + callerActorID
	if replay, found, err := idempotency.Replay(ctx, tx, idempotency.AccountKey(accountID, operation, key), requestHash); err != nil {
		return idempotency.Result{}, false, err
	} else if found {
		replay.Replay = true
		return replay, false, tx.Commit(ctx)
	}
	manifest, _, err := publishStandaloneSkillManifestInTx(ctx, q, tenantID, callerActorID, targetSkillID, SkillConflictNewVersion, pkg, files)
	if err != nil {
		return idempotency.Result{}, false, err
	}
	body, err := json.Marshal(manifest)
	if err != nil {
		return idempotency.Result{}, false, err
	}
	if err = idempotency.Save(ctx, tx, idempotency.AccountKey(accountID, operation, key), requestHash, idempotency.Record{
		ResourceID: manifest.SkillId + "@" + manifest.ManifestVersion,
		Status:     http.StatusCreated,
		Body:       body,
	}); err != nil {
		return idempotency.Result{}, false, err
	}
	if err = tx.Commit(ctx); err != nil {
		return idempotency.Result{}, true, errors.Join(errSkillCommitOutcomeUnknown, err)
	}
	return idempotency.Result{Status: http.StatusCreated, Body: body}, true, nil
}

// ImportLocalSkillPackage validates script confirmation and publishes a local
// Computer's Skill package into the caller's personal Skill Library, optionally
// binding it to a Sponsor-owned Agent in the same transaction.
func (s *Service) ImportLocalSkillPackage(
	ctx context.Context,
	accountID, tenantID, callerActorID, key string,
	pkg skill.Package,
	opts LocalSkillImportOptions,
) (idempotency.Result, error) {
	if localSkillRequiresScriptConfirmation(pkg, opts.RiskFlags) && !opts.ConfirmScripts {
		return idempotency.Result{}, ErrLocalSkillScriptsConfirmRequired
	}
	if opts.OnConflict == "" {
		opts.OnConflict = SkillConflictError
	}
	objects, err := s.storeSkillPackageFiles(ctx, pkg)
	if err != nil {
		return idempotency.Result{}, internal("stage imported local Skill files", err)
	}
	result, referenced, err := s.importLocalSkillPackageTx(ctx, accountID, tenantID, callerActorID, key, pkg, objects, opts)
	if !keepSkillPackageObjects(referenced, err) {
		s.deleteSkillPackageObjects(ctx, objects)
	}
	return result, err
}

func (s *Service) importLocalSkillPackageTx(
	ctx context.Context,
	accountID, tenantID, callerActorID, key string,
	pkg skill.Package,
	files []storedSkillPackageFile,
	opts LocalSkillImportOptions,
) (idempotency.Result, bool, error) {
	request := map[string]any{
		"package_sha256":  hex.EncodeToString(pkg.SHA256[:]),
		"on_conflict":     string(opts.OnConflict),
		"confirm_scripts": opts.ConfirmScripts,
	}
	if opts.AgentID != "" {
		request["agent_id"] = opts.AgentID
	}
	requestHash := idempotency.HashRequest(request)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return idempotency.Result{}, false, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err = q.AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
		return idempotency.Result{}, false, err
	}
	operation := "importLocalSkill:" + tenantID + ":" + callerActorID
	if replay, found, err := idempotency.Replay(ctx, tx, idempotency.AccountKey(accountID, operation, key), requestHash); err != nil {
		return idempotency.Result{}, false, err
	} else if found {
		replay.Replay = true
		return replay, false, tx.Commit(ctx)
	}
	manifest, updatedExisting, err := publishStandaloneSkillManifestInTx(ctx, q, tenantID, callerActorID, "", opts.OnConflict, pkg, files)
	if err != nil {
		return idempotency.Result{}, false, err
	}
	payload := httpapi.LocalSkillImportResult{
		Manifest:        manifest,
		UpdatedExisting: updatedExisting,
	}
	if opts.AgentID != "" {
		if err = q.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+opts.AgentID); err != nil {
			return idempotency.Result{}, false, err
		}
		authority, err := q.AuthorizeAgentSkillBindingWrite(ctx, store.AuthorizeAgentSkillBindingWriteParams{
			ActorID: opts.AgentID, TenantID: tenantID, AccountID: textValue(accountID),
		})
		if err != nil {
			return idempotency.Result{}, false, err
		}
		registration, err := q.GetSkillAgentForShare(ctx, store.GetSkillAgentForShareParams{
			AgentActorID: authority.ActorID, TenantID: tenantID,
		})
		if err != nil {
			return idempotency.Result{}, false, err
		}
		currentRevision, err := q.GetAgentSkillBindingVersion(ctx, authority.ActorID)
		if err != nil {
			return idempotency.Result{}, false, err
		}
		record, err := writeAgentSkillBindingInTx(ctx, tx, q, tenantID, authority.ActorID, manifest.SkillId, authority.CallerActorID, registration.AgentType, currentRevision+1, httpapi.AgentSkillBindingPutRequest{
			ExpectedBindingVersion: currentRevision,
			ManifestVersion:        manifest.ManifestVersion,
			Enabled:                true,
			Config:                 map[string]any{},
		})
		if err != nil {
			return idempotency.Result{}, false, err
		}
		bindingModel := agentSkillBindingModel(record)
		payload.Binding = &bindingModel
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return idempotency.Result{}, false, err
	}
	if err = idempotency.Save(ctx, tx, idempotency.AccountKey(accountID, operation, key), requestHash, idempotency.Record{
		ResourceID: manifest.SkillId + "@" + manifest.ManifestVersion,
		Status:     http.StatusCreated,
		Body:       body,
	}); err != nil {
		return idempotency.Result{}, false, err
	}
	if err = tx.Commit(ctx); err != nil {
		return idempotency.Result{}, true, errors.Join(errSkillCommitOutcomeUnknown, err)
	}
	return idempotency.Result{Status: http.StatusCreated, Body: body}, true, nil
}

// DeleteSkillManifest archives a custom Skill by soft-deleting all active Agent
// bindings that reference it and revoking all of its sealed Manifest versions.
// Platform and built-in Skills are strictly protected and rejected with
// ErrSkillDeleteForbidden.
func (s *Service) DeleteSkillManifest(
	ctx context.Context,
	tenantID, callerActorID string,
	allowTenantAdmin bool,
	skillID string,
) error {
	if !skillIDPattern.MatchString(skillID) {
		return pgx.ErrNoRows
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err := q.AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
		return err
	}
	identity, err := q.GetSkillManagementIdentityForUpdate(ctx, skillID)
	if err != nil {
		return err
	}
	if err := authorizeSkillManifestDelete(identity, tenantID, callerActorID, allowTenantAdmin); err != nil {
		return err
	}
	hasActive, err := q.HasNonRevokedSkillManifest(ctx, skillID)
	if err != nil {
		return err
	}
	if !hasActive {
		return pgx.ErrNoRows
	}
	boundAgents, err := q.ListActiveAgentSkillBindingAgentIDsBySkill(ctx, store.ListActiveAgentSkillBindingAgentIDsBySkillParams{
		TenantID: tenantID,
		SkillID:  skillID,
	})
	if err != nil {
		return err
	}
	if !allowTenantAdmin {
		for _, agentID := range boundAgents {
			registration, regErr := q.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
				ActorID:  agentID,
				TenantID: tenantID,
			})
			if errors.Is(regErr, pgx.ErrNoRows) {
				return ErrSkillDeleteForbidden
			}
			if regErr != nil {
				return regErr
			}
			effectiveOwnerID := EffectiveRegistrationOwner(
				registration.UserArtifactOwnerActorID,
				registration.RepresentedHumanActorID,
				registration.CreatedByActorID,
			)
			if !canUnbindAgentOnSkillDelete(registration.Status, effectiveOwnerID, callerActorID, allowTenantAdmin) {
				return ErrSkillDeleteForbidden
			}
		}
	}
	for _, agentID := range boundAgents {
		if err := q.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+agentID); err != nil {
			return err
		}
		currentRevision, err := q.GetAgentSkillBindingVersion(ctx, agentID)
		if err != nil {
			return err
		}
		if _, err := q.DeleteAgentSkillBinding(ctx, store.DeleteAgentSkillBindingParams{
			BindingVersion:   currentRevision + 1,
			ChangedByActorID: callerActorID,
			AgentActorID:     agentID,
			TenantID:         tenantID,
			SkillID:          skillID,
		}); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
	if err := q.RevokeSkillManifests(ctx, skillID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func publishStandaloneSkillManifestInTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, callerActorID, targetSkillID string,
	conflictPolicy SkillConflictPolicy,
	pkg skill.Package,
	files []storedSkillPackageFile,
) (httpapi.SkillManifest, bool, error) {
	if targetSkillID != "" {
		manifest, err := publishTargetedSkillManifestInTx(ctx, q, tenantID, callerActorID, targetSkillID, pkg, files)
		return manifest, true, err
	}
	isDefaultName, err := q.PlatformDefaultSkillNameExists(ctx, pkg.Name)
	if err != nil {
		return httpapi.SkillManifest{}, false, err
	}
	if isDefaultName {
		return httpapi.SkillManifest{}, false, ErrSkillDefaultNameConflict
	}
	existing, err := q.FindActiveOwnedSkillByNameForUpdate(ctx, store.FindActiveOwnedSkillByNameForUpdateParams{
		TenantID:     tenantID,
		OwnerActorID: callerActorID,
		Name:         pkg.Name,
	})
	if err == nil {
		if conflictPolicy == SkillConflictError {
			return httpapi.SkillManifest{}, false, ErrSkillAlreadyExists
		}
		latest, latestErr := q.GetLatestActiveSkillManifestVersion(ctx, existing.SkillID)
		if latestErr != nil {
			return httpapi.SkillManifest{}, false, latestErr
		}
		nextVersion, versionErr := nextUploadedManifestVersion(ctx, q, existing.SkillID, latest.ManifestVersion, pkg)
		if versionErr != nil {
			return httpapi.SkillManifest{}, false, versionErr
		}
		configSchema := latest.ConfigSchema
		if len(configSchema) == 0 {
			configSchema = bytes.Clone(emptySkillConfigSchema)
		}
		if err := insertSkillPackageInTx(ctx, q, callerActorID, skillPackageRegistration{
			SkillID: existing.SkillID, ManifestVersion: nextVersion,
			Description: pkg.Description, ConfigSchema: configSchema, Package: pkg,
		}, files); err != nil {
			return httpapi.SkillManifest{}, false, err
		}
		manifest, err := loadPublishedSkillManifestInTx(ctx, q, tenantID, callerActorID, existing.SkillID, nextVersion)
		return manifest, true, err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return httpapi.SkillManifest{}, false, err
	}
	skillID := idgen.New("skill")
	version := uploadedSkillVersion(pkg, "1.0.0")
	if err := createOwnedTenantSkillInTx(ctx, q, tenantID, skillID, pkg.Name, callerActorID); err != nil {
		return httpapi.SkillManifest{}, false, err
	}
	if err := insertSkillPackageInTx(ctx, q, callerActorID, skillPackageRegistration{
		SkillID: skillID, ManifestVersion: version, Description: pkg.Description,
		ConfigSchema: bytes.Clone(emptySkillConfigSchema), Package: pkg,
	}, files); err != nil {
		return httpapi.SkillManifest{}, false, err
	}
	manifest, err := loadPublishedSkillManifestInTx(ctx, q, tenantID, callerActorID, skillID, version)
	return manifest, false, err
}

func loadPublishedSkillManifestInTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, callerActorID, skillID, manifestVersion string,
) (httpapi.SkillManifest, error) {
	row, err := q.GetSkillManifestRow(ctx, store.GetSkillManifestRowParams{
		CallerActorID:   callerActorID,
		SkillID:         skillID,
		ManifestVersion: manifestVersion,
	})
	if err != nil {
		return httpapi.SkillManifest{}, err
	}
	return SkillManifestModel(tenantID, store.ListBindableSkillManifestsRow(row)), nil
}

func publishTargetedSkillManifestInTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, callerActorID, targetSkillID string,
	pkg skill.Package,
	files []storedSkillPackageFile,
) (httpapi.SkillManifest, error) {
	if !skillIDPattern.MatchString(targetSkillID) {
		return httpapi.SkillManifest{}, pgx.ErrNoRows
	}
	identity, err := q.GetSkillManagementIdentityForUpdate(ctx, targetSkillID)
	if err != nil {
		return httpapi.SkillManifest{}, err
	}
	if identity.OwnerKind == "platform" {
		if identity.DefaultAgentTypeCount > 0 {
			return httpapi.SkillManifest{}, ErrSkillDefaultImmutable
		}
	} else {
		if identity.TenantID != tenantID {
			return httpapi.SkillManifest{}, pgx.ErrNoRows
		}
		if identity.AccessScope == "owner" && identity.OwnerActorID != callerActorID {
			return httpapi.SkillManifest{}, pgx.ErrNoRows
		}
	}
	sourceLatest, err := q.GetLatestActiveSkillManifestVersion(ctx, targetSkillID)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.SkillManifest{}, ErrSkillManifestInactive
	}
	if err != nil {
		return httpapi.SkillManifest{}, err
	}
	if sourceLatest.State != "active" {
		return httpapi.SkillManifest{}, ErrSkillManifestInactive
	}
	if identity.Name != pkg.Name {
		return httpapi.SkillManifest{}, ErrSkillIdentityConflict
	}
	publishID := targetSkillID
	baseVersion := sourceLatest.ManifestVersion
	if identity.AccessScope != "owner" || identity.OwnerActorID != callerActorID {
		publishID = privateEditedSkillID(tenantID, callerActorID, targetSkillID)
		forkIdentity, forkErr := q.GetSkillManagementIdentityForUpdate(ctx, publishID)
		if forkErr == nil {
			if forkIdentity.OwnerKind != "tenant" || forkIdentity.TenantID != tenantID ||
				forkIdentity.AccessScope != "owner" || forkIdentity.OwnerActorID != callerActorID ||
				forkIdentity.Name != pkg.Name {
				return httpapi.SkillManifest{}, ErrSkillIdentityConflict
			}
			if forkLatest, err := q.GetLatestActiveSkillManifestVersion(ctx, publishID); err == nil {
				baseVersion = forkLatest.ManifestVersion
			}
		} else if errors.Is(forkErr, pgx.ErrNoRows) {
			if err := createOwnedTenantSkillInTx(ctx, q, tenantID, publishID, pkg.Name, callerActorID); err != nil {
				return httpapi.SkillManifest{}, err
			}
		} else {
			return httpapi.SkillManifest{}, forkErr
		}
	}
	nextVersion, err := nextUploadedManifestVersion(ctx, q, publishID, baseVersion, pkg)
	if err != nil {
		return httpapi.SkillManifest{}, err
	}
	configSchema := sourceLatest.ConfigSchema
	if len(configSchema) == 0 {
		configSchema = bytes.Clone(emptySkillConfigSchema)
	}
	if err := insertSkillPackageInTx(ctx, q, callerActorID, skillPackageRegistration{
		SkillID: publishID, ManifestVersion: nextVersion,
		Description: pkg.Description, ConfigSchema: configSchema, Package: pkg,
	}, files); err != nil {
		return httpapi.SkillManifest{}, err
	}
	return loadPublishedSkillManifestInTx(ctx, q, tenantID, callerActorID, publishID, nextVersion)
}

const maxShebangInspectBytes = 256

func authorizeSkillManifestDelete(
	identity store.GetSkillManagementIdentityForUpdateRow,
	tenantID, callerActorID string,
	allowTenantAdmin bool,
) error {
	if identity.OwnerKind == "platform" || identity.DefaultAgentTypeCount > 0 {
		return ErrSkillDeleteForbidden
	}
	if identity.TenantID != tenantID {
		return pgx.ErrNoRows
	}
	switch identity.AccessScope {
	case "owner":
		if callerActorID == "" || identity.OwnerActorID != callerActorID {
			return pgx.ErrNoRows
		}
	case "tenant":
		if !allowTenantAdmin && (callerActorID == "" || identity.CreatedByActorID == "" || identity.CreatedByActorID != callerActorID) {
			return ErrSkillDeleteForbidden
		}
	default:
		return ErrSkillDeleteForbidden
	}
	return nil
}

func canUnbindAgentOnSkillDelete(agentStatus, sponsorActorID, callerActorID string, allowTenantAdmin bool) bool {
	if allowTenantAdmin || agentStatus == "revoked" {
		return true
	}
	return callerActorID != "" && sponsorActorID == callerActorID
}

func localSkillRequiresScriptConfirmation(pkg skill.Package, riskFlags []string) bool {
	if slices.Contains(riskFlags, "contains_scripts") || slices.Contains(riskFlags, "contains_executables") {
		return true
	}
	for _, file := range pkg.Files {
		if isScriptDirectoryPath(file.Path) || hasRunnableScriptExtension(file.Path) || hasShebangPrefix(file.Content) {
			return true
		}
	}
	return false
}

func isScriptDirectoryPath(relativePath string) bool {
	normalized := strings.ReplaceAll(relativePath, `\`, "/")
	cleaned := strings.TrimPrefix(path.Clean(normalized), "/")
	segments := strings.Split(cleaned, "/")
	if len(segments) < 2 {
		return false
	}
	for _, segment := range segments[:len(segments)-1] {
		if strings.EqualFold(segment, "scripts") {
			return true
		}
	}
	return false
}

func hasRunnableScriptExtension(filePath string) bool {
	normalized := strings.ReplaceAll(filePath, `\`, "/")
	switch strings.ToLower(path.Ext(normalized)) {
	case ".sh", ".bash", ".zsh", ".ksh", ".csh", ".fish", ".command",
		".py", ".rb", ".pl", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts",
		".ps1", ".psm1", ".bat", ".cmd", ".vbs", ".wsf", ".exe", ".com":
		return true
	default:
		return false
	}
}

func hasShebangPrefix(content []byte) bool {
	prefix := content
	if len(prefix) > maxShebangInspectBytes {
		prefix = prefix[:maxShebangInspectBytes]
	}
	prefix = bytes.TrimPrefix(prefix, []byte{0xef, 0xbb, 0xbf})
	if !bytes.HasPrefix(prefix, []byte("#!")) {
		return false
	}
	firstLine := prefix
	if nl := bytes.IndexByte(firstLine, '\n'); nl >= 0 {
		firstLine = firstLine[:nl]
	}
	return bytes.IndexByte(firstLine, 0) < 0
}
