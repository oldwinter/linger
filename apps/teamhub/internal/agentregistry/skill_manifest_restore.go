package agentregistry

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// GetSkillManifestFile resolves exact logical paths only. Storage always uses
// the sealed object key, never a filesystem path supplied by the browser.
func (s *Service) GetSkillManifestFile(ctx context.Context, tenantID, callerID, skillID, version, path string) (httpapi.SkillManifestFileContent, error) {
	var result httpapi.SkillManifestFileContent
	if !skill.SafeSkillFilePath(path) {
		return result, pgx.ErrNoRows
	}
	row, err := s.queries.GetReadableSkillManifest(ctx, store.GetReadableSkillManifestParams{TenantID: tenantID, CallerActorID: callerID, SkillID: skillID, ManifestVersion: version})
	if err != nil {
		return result, err
	}
	var files []skill.ManifestFile
	if err = json.Unmarshal(row.Files, &files); err != nil {
		return result, err
	}
	if err = skill.ValidateManifestFiles(files); err != nil {
		return result, err
	}
	for _, file := range files {
		if file.Path != path {
			continue
		}
		content, err := s.verifiedManifestFile(ctx, file)
		if err != nil {
			return result, err
		}
		result.ContentBase64 = base64.StdEncoding.EncodeToString(content)
		return result, nil
	}
	return result, pgx.ErrNoRows
}

func (s *Service) verifiedManifestFile(ctx context.Context, file skill.ManifestFile) ([]byte, error) {
	hash, err := hex.DecodeString(file.SHA256)
	if err != nil {
		return nil, err
	}
	return s.readSkillPackageObject(ctx, file.ObjectKey, file.SizeBytes, hash)
}

func (s *Service) restoreFiles(ctx context.Context, row store.GetReadableSkillManifestRow) ([]skill.ManifestFile, error) {
	if row.IsDefault || row.AccessScope != "owner" {
		return nil, pgx.ErrNoRows
	}
	if row.Availability != "active" {
		return nil, ErrSkillManifestInactive
	}
	var files []skill.ManifestFile
	if err := json.Unmarshal(row.Files, &files); err != nil {
		return nil, err
	}
	if err := skill.ValidateManifestFiles(files); err != nil {
		return nil, err
	}
	for _, file := range files {
		if !skill.SafeSkillFilePath(file.Path) {
			return nil, ErrSkillInvalid
		}
		if _, err := s.verifiedManifestFile(ctx, file); err != nil {
			return nil, err
		}
	}
	return files, nil
}

// RestoreSkillManifest republishes the exact sealed files and configuration.
// Verify object integrity before taking the global policy lock, then re-check
// authority, availability and immutable identity inside the transaction.
func (s *Service) RestoreSkillManifest(ctx context.Context, accountID, tenantID, callerID, skillID, version, key string, req httpapi.SkillRestoreRequest) (idempotency.Result, error) {
	var empty idempotency.Result
	if (req.AgentId == nil) != (req.ExpectedBindingVersion == nil) || (req.AgentId != nil && (*req.AgentId == "" || *req.ExpectedBindingVersion < 1)) {
		return empty, ErrSkillInvalid
	}
	params := store.GetReadableSkillManifestParams{TenantID: tenantID, CallerActorID: callerID, SkillID: skillID, ManifestVersion: version}
	source, err := s.queries.GetReadableSkillManifest(ctx, params)
	if err != nil {
		return empty, err
	}
	files, err := s.restoreFiles(ctx, source)
	if err != nil {
		return empty, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return empty, err
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if err = q.AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
		return empty, err
	}
	row, err := q.GetReadableSkillManifest(ctx, params)
	if err != nil {
		return empty, err
	}
	if row.IsDefault || row.AccessScope != "owner" || row.Availability != "active" || !bytes.Equal(row.Files, source.Files) {
		return empty, ErrSkillManifestInactive
	}
	idem := idempotency.AccountKey(accountID, "restoreSkillManifest:"+tenantID+":"+callerID, key)
	hash := idempotency.HashRequest(map[string]any{"skill": skillID, "version": version, "target": req})
	if replay, found, err := idempotency.Replay(ctx, tx, idem, hash); err != nil {
		return empty, err
	} else if found {
		replay.Replay = true
		return replay, tx.Commit(ctx)
	}
	latest, err := q.GetLatestActiveSkillManifestVersion(ctx, skillID)
	if err != nil {
		return empty, err
	}
	if latest.State != "active" {
		return empty, ErrSkillManifestInactive
	}
	next, err := nextUploadedManifestVersion(ctx, q, skillID, latest.ManifestVersion, skill.Package{})
	if err != nil {
		return empty, err
	}
	if err = publishTenantSkillManifestInTx(ctx, q, store.CreateSkillManifestParams{
		SkillID:          skillID,
		ManifestVersion:  next,
		CreatedByActorID: textValue(callerID),
		Description:      row.Description,
		ConfigSchema:     row.ConfigSchema,
		FrontmatterExtra: row.FrontmatterExtra,
		ContentHash:      row.ContentHash,
		FileCount:        row.FileCount,
		SizeBytes:        row.SizeBytes,
	}, files); err != nil {
		return empty, err
	}
	manifest, err := loadPublishedSkillManifestInTx(ctx, q, tenantID, callerID, skillID, next)
	if err != nil {
		return empty, err
	}
	result := httpapi.SkillRestoreResult{Manifest: manifest}
	if req.AgentId != nil {
		result.Binding, err = restoreSkillBinding(ctx, tx, q, accountID, tenantID, *req.AgentId, skillID, next, *req.ExpectedBindingVersion)
		if err != nil {
			return empty, err
		}
	}
	body, err := json.Marshal(result)
	if err != nil {
		return empty, err
	}
	if err = idempotency.Save(ctx, tx, idem, hash, idempotency.Record{ResourceID: skillID + "@" + next, Status: http.StatusCreated, Body: body}); err != nil {
		return empty, err
	}
	return idempotency.Result{Body: body, Status: http.StatusCreated}, tx.Commit(ctx)
}

func restoreSkillBinding(ctx context.Context, tx pgx.Tx, q *store.Queries, accountID, tenantID, agentID, skillID, version string, expected int64) (*httpapi.AgentSkillBinding, error) {
	if err := q.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+agentID); err != nil {
		return nil, err
	}
	auth, err := q.AuthorizeAgentSkillBindingWrite(ctx, store.AuthorizeAgentSkillBindingWriteParams{ActorID: agentID, TenantID: tenantID, AccountID: textValue(accountID)})
	if err != nil {
		return nil, err
	}
	reg, err := q.GetSkillAgentForShare(ctx, store.GetSkillAgentForShareParams{AgentActorID: agentID, TenantID: tenantID})
	if err != nil {
		return nil, err
	}
	revision, err := NextAgentSkillBindingVersion(ctx, q, agentID, expected)
	if err != nil {
		return nil, err
	}
	old, err := q.GetAgentSkillBinding(ctx, store.GetAgentSkillBindingParams{AgentActorID: agentID, TenantID: tenantID, SkillID: skillID})
	if err != nil {
		return nil, err
	}
	config, err := decodeJSONObject(old.Config)
	if err != nil {
		return nil, err
	}
	record, err := writeAgentSkillBindingInTx(ctx, tx, q, tenantID, agentID, skillID, auth.CallerActorID, reg.AgentType, revision, httpapi.AgentSkillBindingPutRequest{
		ManifestVersion: version, ExpectedBindingVersion: expected, Enabled: old.Enabled, Config: config,
	})
	if err != nil {
		return nil, err
	}
	model := agentSkillBindingModel(record)
	return &model, nil
}
