package app

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	maxCompanionJSONBodyBytes = 256 * 1024
	maxCompanionMergeBytes    = 2 << 20
)

func (a *App) companionReady(c *gin.Context) bool {
	if a.companion == nil {
		a.writeError(c, http.StatusServiceUnavailable, "COMPANION_UNAVAILABLE", "LingerX Companion service is unavailable")
		return false
	}
	return true
}

func (a *App) companionRequestContext(c *gin.Context) (context.Context, string, string, bool) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return nil, "", "", false
	}
	if !a.companionReady(c) {
		return nil, "", "", false
	}
	accountID := currentPrincipal(c).Session.AccountID
	ctx := a.activity.context(c.Request.Context(), networkactivity.Scope{Owner: accountID})
	return ctx, tenantID, accountID, true
}

func (a *App) getCompanionStatus(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	status, err := a.companion.Status(ctx, tenantID, accountID)
	if a.writeCompanionError(c, "read companion status", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, a.toCompanionStatusResponseForRequest(c.Request, status))
}

func (a *App) updateCompanionConfig(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.UpdateCompanionConfigRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxCompanionJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Companion config update is invalid")
		return
	}
	if req.EndpointUrl != nil || req.CustomEntitlementPublicKey != nil {
		if !a.requireEnterpriseOrgAdmin(c, "member_companion_endpoint_denied", "only organization administrators can configure a custom Companion endpoint") {
			return
		}
	}
	var modePtr *string
	if req.Mode != nil {
		m := string(*req.Mode)
		modePtr = &m
	}
	status, err := a.companion.UpdateConfig(ctx, tenantID, accountID, companionclient.UpdateConfigInput{
		EndpointURL:                req.EndpointUrl,
		Mode:                       modePtr,
		DeviceName:                 req.DeviceName,
		SyncEnabled:                req.SyncEnabled,
		RelayEnabled:               req.RelayEnabled,
		AirGapped:                  req.AirGapped,
		CustomEntitlementPublicKey: req.CustomEntitlementPublicKey,
	})
	if a.writeCompanionError(c, "update companion config", err) {
		return
	}
	a.syncMobileRelays(ctx)
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, a.toCompanionStatusResponseForRequest(c.Request, status))
}

func (a *App) authenticateCompanionCloud(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.CompanionAuthRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxCompanionJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Companion auth request is invalid")
		return
	}
	status, err := a.companion.Authenticate(ctx, tenantID, accountID, companionclient.AuthInput{
		Action:   string(req.Action),
		Email:    req.Email,
		Password: req.Password,
	})
	if a.writeCompanionError(c, "authenticate companion cloud", err) {
		return
	}
	a.syncMobileRelays(ctx)
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, a.toCompanionStatusResponseForRequest(c.Request, status))
}

func (a *App) initializeCompanionRecoveryPhrase(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.CompanionRecoveryPhraseRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxCompanionJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Companion recovery phrase request is invalid")
		return
	}
	mnemonic := ""
	if req.Mnemonic != nil {
		mnemonic = *req.Mnemonic
	}
	vaultID := ""
	if req.VaultId != nil {
		vaultID = strings.TrimSpace(*req.VaultId)
	}
	res, err := a.companion.SetupRecoveryPhrase(ctx, tenantID, accountID, companionclient.RecoveryPhraseInput{
		Action:   string(req.Action),
		Mnemonic: mnemonic,
		VaultID:  vaultID,
	})
	if a.writeCompanionError(c, "initialize companion recovery phrase", err) {
		return
	}
	out := httpapi.CompanionRecoveryPhraseResponse{
		VaultId:   res.VaultID,
		Unlocked:  res.Unlocked,
		VerifyTag: res.VerifyTag,
	}
	if res.Mnemonic != "" {
		m := res.Mnemonic
		out.Mnemonic = &m
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, out)
}

func (a *App) triggerCompanionSync(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	res, err := a.companion.Sync(ctx, tenantID, accountID)
	if a.writeCompanionError(c, "run companion sync", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.CompanionSyncResponse{
		CommitId:         res.CommitID,
		ServerSeq:        res.ServerSeq,
		UploadedBlobs:    res.UploadedBlobs,
		ReusedBlobs:      res.ReusedBlobs,
		SyncedFiles:      res.SyncedFiles,
		ConflictsCreated: res.ConflictsCreated,
		SyncedAt:         res.SyncedAt,
	})
}

func (a *App) listCompanionSyncConflicts(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	openOnly := strings.ToLower(strings.TrimSpace(c.Query("status"))) != "all"
	rows, err := a.companion.ListConflicts(ctx, tenantID, accountID, openOnly)
	if a.writeCompanionError(c, "list companion conflicts", err) {
		return
	}
	items := make([]httpapi.CompanionSyncConflict, 0, len(rows))
	for _, row := range rows {
		items = append(items, toCompanionConflictResponse(row))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.CompanionSyncConflictListResponse{Items: items})
}

func (a *App) resolveCompanionSyncConflict(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.ResolveCompanionSyncConflictRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxCompanionMergeBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Conflict resolution request is invalid")
		return
	}
	merged := ""
	if req.MergedContent != nil {
		merged = *req.MergedContent
	}
	resolved, err := a.companion.ResolveConflict(ctx, tenantID, accountID, c.Param("conflictId"), string(req.Resolution), merged)
	if a.writeCompanionError(c, "resolve companion conflict", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toCompanionConflictResponse(resolved))
}

func (a *App) listCompanionSnapshots(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	rows, err := a.companion.ListSnapshots(ctx, tenantID, accountID)
	if a.writeCompanionError(c, "list companion snapshots", err) {
		return
	}
	items := make([]httpapi.CompanionSnapshotSummary, 0, len(rows))
	for _, row := range rows {
		item := httpapi.CompanionSnapshotSummary{
			Id:         row.ID,
			Source:     httpapi.CompanionSnapshotSummarySource(row.Source),
			Kind:       httpapi.CompanionSnapshotSummaryKind(row.Kind),
			CommitId:   row.CommitID,
			ServerSeq:  row.ServerSeq,
			DeviceId:   row.DeviceID,
			FileCount:  row.FileCount,
			TotalBytes: row.TotalBytes,
			Summary:    row.Summary,
			CreatedAt:  row.CreatedAt,
		}
		if row.TargetCommitID != "" {
			tc := row.TargetCommitID
			item.TargetCommitId = &tc
		}
		items = append(items, item)
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.CompanionSnapshotListResponse{Items: items})
}

func (a *App) rollbackCompanionSnapshot(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	res, err := a.companion.RollbackToSnapshot(ctx, tenantID, accountID, c.Param("snapshotId"))
	if a.writeCompanionError(c, "rollback companion snapshot", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.CompanionRollbackResponse{
		PreRollbackSnapshotId: res.PreRollbackSnapshotID,
		RestoredSnapshotId:    res.RestoredSnapshotID,
		NewCommitId:           res.NewCommitID,
		RestoredFiles:         res.RestoredFiles,
		RolledBackAt:          res.RolledBackAt,
	})
}

func (a *App) listCompanionGardens(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	rows, err := a.companion.ListGardens(ctx, tenantID, accountID)
	if a.writeCompanionError(c, "list companion gardens", err) {
		return
	}
	items := make([]httpapi.CompanionGardenDeployment, 0, len(rows))
	for _, row := range rows {
		items = append(items, toCompanionGardenDeployment(row))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.CompanionGardenListResponse{Items: items})
}

func (a *App) publishCompanionGarden(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.PublishCompanionGardenRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxCompanionJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Companion Public Garden publish request is invalid")
			return
		}
	}

	pages, err := a.loadCompanionGardenPages(ctx, tenantID, accountID, req.PageKeys)
	if a.writeCompanionError(c, "load personal wiki pages for garden publish", err) {
		return
	}

	input := companionclient.GardenPublishInput{Pages: pages}
	if req.Slug != nil {
		input.Slug = *req.Slug
	}
	if req.Title != nil {
		input.Title = *req.Title
	}
	if req.Description != nil {
		input.Description = *req.Description
	}
	if req.LocalOnly != nil {
		input.LocalOnly = *req.LocalOnly
	}

	res, err := a.companion.PublishGarden(ctx, tenantID, accountID, input)
	if a.writeCompanionError(c, "publish companion garden", err) {
		return
	}

	files := make([]httpapi.CompanionGardenPublishedFile, 0, len(res.Files))
	for _, f := range res.Files {
		item := httpapi.CompanionGardenPublishedFile{
			Path:        f.Path,
			ContentType: f.ContentType,
			Sha256:      f.SHA256,
		}
		if res.LocalOnly {
			encoded := base64.StdEncoding.EncodeToString(f.Content)
			item.ContentBase64 = &encoded
		}
		files = append(files, item)
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.PublishCompanionGardenResponse{
		Slug:         res.Slug,
		Title:        res.Title,
		LocalOnly:    res.LocalOnly,
		PublicUrl:    res.PublicURL,
		PageCount:    res.PageCount,
		BundleSha256: res.BundleSHA256,
		CspPolicy:    res.CSPPolicy,
		PublishedAt:  res.PublishedAt,
		Files:        files,
	})
}

func (a *App) unpublishCompanionGarden(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	if err := a.companion.UnpublishGarden(ctx, tenantID, accountID, c.Param("slug")); a.writeCompanionError(c, "unpublish companion garden", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) bindCompanionGardenCustomDomain(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.CompanionGardenCustomDomainRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxCompanionJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Custom domain request is invalid")
		return
	}
	verify := req.Verify != nil && *req.Verify
	res, err := a.companion.BindGardenCustomDomain(ctx, tenantID, accountID, c.Param("slug"), req.Domain, verify)
	if a.writeCompanionError(c, "bind companion garden custom domain", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.CompanionGardenCustomDomainResponse{
		Slug:              res.Slug,
		Domain:            res.Domain,
		Status:            httpapi.CompanionGardenCustomDomainResponseStatus(res.Status),
		VerificationToken: res.VerificationToken,
		CnameTarget:       res.CNAMETarget,
	})
}

func (a *App) getCompanionRelayStatus(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	refresh := strings.EqualFold(strings.TrimSpace(c.Query("refresh")), "true") || c.Query("refresh") == "1"
	view, err := a.companion.RelayStatus(ctx, tenantID, accountID, refresh)
	if a.writeCompanionError(c, "read companion relay status", err) {
		return
	}
	if refresh {
		a.syncMobileRelays(ctx)
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, a.toCompanionRelayStatusResponseForRequest(c.Request, view))
}

func (a *App) getCompanionEntitlement(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	refresh := strings.EqualFold(strings.TrimSpace(c.Query("refresh")), "true") || c.Query("refresh") == "1"
	eval, err := a.companion.Entitlement(ctx, tenantID, accountID, refresh)
	if a.writeCompanionError(c, "read companion entitlement", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toCompanionEntitlementResponse(eval))
}

func (a *App) redeemCompanionEntitlementCode(c *gin.Context) {
	ctx, tenantID, accountID, ok := a.companionRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.RedeemCompanionEntitlementRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxCompanionJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Entitlement redemption request is invalid")
		return
	}
	code, token := "", ""
	if req.Code != nil {
		code = *req.Code
	}
	if req.Token != nil {
		token = *req.Token
	}
	eval, err := a.companion.RedeemEntitlement(ctx, tenantID, accountID, code, token)
	if a.writeCompanionError(c, "redeem companion entitlement", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toCompanionEntitlementResponse(eval))
}

func (a *App) loadCompanionGardenPages(ctx context.Context, tenantID, accountID string, filterKeys *[]string) ([]companionclient.GardenPageSource, error) {
	baseStore := a.wikiSyncStore()
	if a.wikiGardenStoreOverride != nil {
		baseStore = bridgedWikiSyncStore{
			wikiSyncStore: baseStore,
			approvals:     a.wikiGardenStoreOverride,
		}
	}
	wiki, err := baseStore.GetPersonalWiki(ctx, accountID, tenantID)
	if errors.Is(err, document.ErrNotFound) {
		return []companionclient.GardenPageSource{}, nil
	}
	if err != nil {
		return nil, err
	}
	_, updatedAt, candidates, err := loadWikiGardenCandidates(ctx, baseStore, tenantID, wiki.OwnerActorID)
	if errors.Is(err, document.ErrNotFound) {
		return []companionclient.GardenPageSource{}, nil
	}
	if err != nil {
		return nil, err
	}
	var filterSet map[string]bool
	if filterKeys != nil && len(*filterKeys) > 0 {
		filterSet = make(map[string]bool, len(*filterKeys))
		for _, k := range *filterKeys {
			trimmed := strings.ToLower(strings.TrimLeft(strings.TrimSpace(k), "/"))
			if trimmed != "" {
				filterSet[trimmed] = true
			}
		}
	}
	pages := make([]companionclient.GardenPageSource, 0, len(candidates))
	updatedStr := updatedAt.UTC().Format(time.RFC3339)
	for _, cand := range candidates {
		if filterSet != nil && !filterSet[strings.ToLower(cand.page.PageKey)] {
			continue
		}
		pages = append(pages, companionclient.GardenPageSource{
			DocumentID:      cand.page.DocumentID,
			PageKey:         cand.page.PageKey,
			Title:           cand.title,
			Collection:      cand.collection,
			UpdatedAt:       updatedStr,
			Markdown:        cand.rawMarkdown,
			PublishApproved: cand.publishApproved,
		})
	}
	return pages, nil
}

func (a *App) writeCompanionError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var scanErr *companionclient.SecretScanError
	if errors.As(err, &scanErr) {
		code := httpapi.CompanionSecretBlockedCodeSync
		msg := "Sync blocked because the secret scanner detected potential credentials"
		if errors.Is(err, companionclient.ErrGardenBlocked) {
			code = httpapi.CompanionSecretBlockedCodeGarden
			msg = "Public Garden publish blocked because the secret scanner detected potential credentials"
		}
		findings := make([]httpapi.CompanionSecretFinding, 0, len(scanErr.Findings))
		for _, f := range scanErr.Findings {
			findings = append(findings, httpapi.CompanionSecretFinding{
				File:           f.File,
				Line:           f.Line,
				Column:         f.Column,
				Rule:           f.Rule,
				Severity:       f.Severity,
				MaskedLocation: f.MaskedLocation,
			})
		}
		c.Header("Cache-Control", "private, no-store")
		c.JSON(http.StatusUnprocessableEntity, httpapi.CompanionSecretBlockedResponse{
			Code:     code,
			Message:  msg,
			Findings: findings,
		})
		return true
	}

	switch {
	case errors.Is(err, companionclient.ErrAirGapped):
		a.writeError(c, http.StatusForbidden, "COMPANION_AIR_GAPPED", "Outbound Companion traffic is blocked while Air-Gapped mode is enabled")
	case errors.Is(err, companionclient.ErrEntitlementRequired):
		a.writeError(c, http.StatusForbidden, "COMPANION_ENTITLEMENT_REQUIRED", "An active Companion entitlement is required for this cloud feature")
	case errors.Is(err, companionclient.ErrNotAuthenticated):
		a.writeError(c, http.StatusUnauthorized, "COMPANION_UNAUTHENTICATED", "Sign into your Companion Cloud endpoint first")
	case errors.Is(err, companionclient.ErrNotConfigured):
		a.writeError(c, http.StatusBadRequest, "COMPANION_NOT_CONFIGURED", "Configure a Companion Cloud endpoint first")
	case errors.Is(err, companionclient.ErrVaultLocked):
		a.writeError(c, http.StatusBadRequest, "COMPANION_VAULT_LOCKED", "Unlock your E2EE vault with your 24-word recovery phrase first")
	case errors.Is(err, companionclient.ErrVaultNotFound):
		a.writeError(c, http.StatusNotFound, "COMPANION_VAULT_NOT_FOUND", "No initialized Companion E2EE vault was found. Generate a recovery phrase first or check the Vault ID")
	case errors.Is(err, companionclient.ErrVerifyTagMismatch):
		a.writeError(c, http.StatusBadRequest, "COMPANION_RECOVERY_PHRASE_MISMATCH", "The 24-word recovery phrase does not match this vault")
	case errors.Is(err, companionclient.ErrInvalidConfig),
		errors.Is(err, companioncrypto.ErrInvalidEntitlementFormat),
		errors.Is(err, companioncrypto.ErrUnknownEntitlementKey),
		errors.Is(err, companioncrypto.ErrInvalidEntitlementSignature),
		errors.Is(err, companioncrypto.ErrInvalidMnemonicWordCount),
		errors.Is(err, companioncrypto.ErrUnknownMnemonicWord),
		errors.Is(err, companioncrypto.ErrInvalidMnemonicChecksum):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, companionclient.ErrConflictNotFound):
		a.writeError(c, http.StatusNotFound, "COMPANION_CONFLICT_NOT_FOUND", "Sync conflict not found")
	case errors.Is(err, companionclient.ErrSnapshotNotFound):
		a.writeError(c, http.StatusNotFound, "COMPANION_SNAPSHOT_NOT_FOUND", "Snapshot not found")
	case errors.Is(err, companionclient.ErrGardenNotFound):
		a.writeError(c, http.StatusNotFound, "COMPANION_GARDEN_NOT_FOUND", "Public Garden deployment not found")
	case errors.Is(err, companionclient.ErrCommitConflict):
		a.writeError(c, http.StatusConflict, "COMMIT_CONFLICT", "Concurrent sync conflict could not be settled after retries")
	case errors.Is(err, companionclient.ErrCloudUpstream):
		a.writeError(c, http.StatusBadGateway, "COMPANION_CLOUD_ERROR", "Companion Cloud returned an error")
	case errors.Is(err, companionclient.ErrSecretStorageUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SECRET_STORAGE_UNAVAILABLE", "Local secret encryption key is not configured")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) toCompanionStatusResponseForRequest(r *http.Request, s companionclient.StatusView) companionTunnelStatus {
	gardens := make([]httpapi.CompanionGardenDeployment, 0, len(s.Gardens))
	for _, g := range s.Gardens {
		gardens = append(gardens, toCompanionGardenDeployment(g))
	}
	return companionTunnelStatus{
		IntranetTunnelEnabled: a.mobileGateway != nil && a.mobileGateway.IntranetTunnel().Enabled,
		CompanionStatusResponse: httpapi.CompanionStatusResponse{
			Mode:                       httpapi.CompanionMode(s.Mode),
			EndpointUrl:                s.EndpointURL,
			VaultId:                    s.VaultID,
			DeviceId:                   s.DeviceID,
			DeviceName:                 s.DeviceName,
			Configured:                 s.Configured,
			Authenticated:              s.Authenticated,
			VaultUnlocked:              s.VaultUnlocked,
			SyncEnabled:                s.SyncEnabled,
			RelayEnabled:               s.RelayEnabled,
			AirGapped:                  s.AirGapped,
			AirGappedByEnv:             s.AirGappedByEnv,
			CustomEntitlementPublicKey: s.CustomEntitlementPublicKey,
			LastHeadCommitId:           s.LastHeadCommitID,
			LastServerSeq:              s.LastServerSeq,
			LastSyncedAt:               s.LastSyncedAt,
			LastSyncError:              s.LastSyncError,
			OpenConflictCount:          s.OpenConflictCount,
			Entitlement:                toCompanionEntitlementResponse(s.Entitlement),
			Relay:                      a.toCompanionRelayStatusResponseForRequest(r, s.Relay),
			Gardens:                    gardens,
		},
	}
}

func (a *App) toCompanionRelayStatusResponse(r companionclient.RelayStatusView) httpapi.CompanionRelayStatusResponse {
	return a.toCompanionRelayStatusResponseForRequest(nil, r)
}

func (a *App) toCompanionRelayStatusResponseForRequest(req *http.Request, r companionclient.RelayStatusView) httpapi.CompanionRelayStatusResponse {
	lanAddrs := []string{}
	tailscaleAddrs := []string{}
	vpnAddrs := []string{}
	var manualVirtualNetHosts *[]string
	includeManualHosts := !isPhoneOrRemoteVirtualNetCaller(req)
	connected := false
	if a.mobileGateway != nil {
		buckets := a.mobileGateway.AutoDirectAddressBuckets()
		if includeManualHosts {
			buckets = a.mobileGateway.DirectAddressBuckets()
			hosts := a.mobileGateway.ManualVirtualNetHosts()
			manualVirtualNetHosts = &hosts
		}
		lanAddrs = buckets.LAN
		tailscaleAddrs = buckets.Tailscale
		vpnAddrs = buckets.VPN
		if r.Enabled && !r.AirGapped && r.RelayURL != "" {
			if origin, err := companionclient.ValidatePublicRelayURL(r.RelayURL); err == nil {
				connected = a.mobileGateway.RelayConnected(origin)
			}
		}
	} else if includeManualHosts {
		empty := []string{}
		manualVirtualNetHosts = &empty
	}
	pins := r.SPKIPins
	if pins == nil {
		pins = []string{}
	}
	return httpapi.CompanionRelayStatusResponse{
		Enabled:               r.Enabled,
		AirGapped:             r.AirGapped,
		RelayUrl:              r.RelayURL,
		StaticPublicKey:       r.StaticPublicKey,
		SpkiPins:              pins,
		Connected:             connected,
		LanAddresses:          lanAddrs,
		TailscaleAddresses:    tailscaleAddrs,
		VpnAddresses:          &vpnAddrs,
		ManualVirtualNetHosts: manualVirtualNetHosts,
	}
}

func toCompanionEntitlementResponse(e companioncrypto.EntitlementEvaluation) httpapi.CompanionEntitlementResponse {
	features := e.Features
	if features == nil {
		features = []string{}
	}
	out := httpapi.CompanionEntitlementResponse{
		State:             httpapi.CompanionEntitlementState(e.State),
		Plan:              httpapi.CompanionEntitlementPlan(e.Plan),
		Features:          features,
		LocalFeaturesFree: e.LocalFeaturesFree,
		Quotas: httpapi.CompanionEntitlementQuotas{
			SyncStorageBytes:      e.Quotas.SyncStorageBytes,
			MaxDevices:            e.Quotas.MaxDevices,
			MaxGardens:            e.Quotas.MaxGardens,
			SnapshotRetentionDays: e.Quotas.SnapshotRetentionDays,
		},
	}
	if e.Claims != nil {
		if e.Claims.ExpiresAt > 0 {
			ts := time.Unix(e.Claims.ExpiresAt, 0).UTC()
			out.ExpiresAt = &ts
		}
		if e.Claims.GraceUntil > 0 {
			ts := time.Unix(e.Claims.GraceUntil, 0).UTC()
			out.GraceUntil = &ts
		}
		if e.Claims.KeyID != "" {
			kid := e.Claims.KeyID
			out.KeyId = &kid
		}
	}
	return out
}

func toCompanionConflictResponse(r companionclient.SyncConflictRecord) httpapi.CompanionSyncConflict {
	return httpapi.CompanionSyncConflict{
		Id:             r.ID,
		SourcePath:     r.SourcePath,
		ConflictPath:   r.ConflictPath,
		LocalCommitId:  r.LocalCommitID,
		RemoteCommitId: r.RemoteCommitID,
		RemoteDeviceId: r.RemoteDeviceID,
		LocalContent:   r.LocalContent,
		RemoteContent:  r.RemoteContent,
		Status:         httpapi.CompanionSyncConflictStatus(r.Status),
		ResolvedAt:     r.ResolvedAt,
		CreatedAt:      r.CreatedAt,
	}
}

func toCompanionGardenDeployment(g companionclient.GardenDeploymentRecord) httpapi.CompanionGardenDeployment {
	return httpapi.CompanionGardenDeployment{
		Slug:               g.Slug,
		Title:              g.Title,
		PublicUrl:          g.PublicURL,
		CustomDomain:       g.CustomDomain,
		CustomDomainStatus: httpapi.CompanionGardenDeploymentCustomDomainStatus(g.CustomDomainStatus),
		VerificationToken:  g.VerificationToken,
		PageCount:          g.PageCount,
		BundleSha256:       g.BundleSHA256,
		Status:             httpapi.CompanionGardenDeploymentStatus(g.Status),
		PublishedAt:        g.PublishedAt,
		UpdatedAt:          g.UpdatedAt,
	}
}
