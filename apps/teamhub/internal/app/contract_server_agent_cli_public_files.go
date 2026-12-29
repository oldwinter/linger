package app

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type agentCLIDocumentService interface {
	ListAgentFilesWithInput(ctx context.Context, input document.ListAgentFilesInput) ([]document.AgentFileEntry, error)
	DownloadAgentFileConditional(ctx context.Context, tenantID, agentID, documentID, format, ifNoneMatch string) (document.AgentFileDownload, error)
	ReplaceAgentDocumentBody(ctx context.Context, input document.ReplaceAgentDocumentBodyInput) (document.ReplaceAgentDocumentBodyResult, error)
	CreateAgentAsset(ctx context.Context, input document.CreateAgentAssetInput) (document.AgentAssetResult, error)
	OpenAgentAssetContent(ctx context.Context, tenantID, agentID, documentID, assetID string) (document.AssetContent, error)
}

var _ agentCLIDocumentService = (*document.Service)(nil)

func (a *App) agentCLIDocumentStore() agentCLIDocumentService {
	if a.agentCLIDocuments != nil {
		return a.agentCLIDocuments
	}
	return a.documents
}

const agentActionAuthKey = "teamhub.agent_action_auth"

func (a *App) authorizeAgentAction(c *gin.Context, action string) (agentcredential.Principal, bool) {
	auth, ok := a.authorizeAgentActionDetails(c, action)
	if !ok || auth.Principal == nil {
		return agentcredential.Principal{}, false
	}
	return *auth.Principal, true
}

func (a *App) authorizeAgentActionDetails(c *gin.Context, action string) (agentauth.Authorization, bool) {
	token, ok := strictAgentBearer(c)
	if !ok {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Agent credential is required")
		return agentauth.Authorization{}, false
	}
	if a.agentAuth == nil {
		a.writeError(c, http.StatusServiceUnavailable, "UNAVAILABLE", "Authorization service is temporarily unavailable")
		return agentauth.Authorization{}, false
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, action)
	switch {
	case err == nil && auth.Principal != nil:
		p := *auth.Principal
		c.Set(agentActionAuthKey, auth)
		c.Request = c.Request.WithContext(agentcredential.WithPrincipal(c.Request.Context(), p))
		return auth, true
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Agent credential is invalid")
		return agentauth.Authorization{}, false
	case errors.Is(err, agentauth.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Agent command target is invalid")
		return agentauth.Authorization{}, false
	case errors.Is(err, agentauth.ErrDocumentScopeForbidden):
		a.writeDocumentScopeForbidden(c)
		return agentauth.Authorization{}, false
	case errors.Is(err, agentauth.ErrReadOnlySweepForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Document writes are forbidden under read_only_sweep policy")
		return agentauth.Authorization{}, false
	case errors.Is(err, agentauth.ErrExternalNonOwnerForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "File operation is forbidden in an external non-Owner context")
		return agentauth.Authorization{}, false
	case errors.Is(err, agentauth.ErrForbidden), err == nil:
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Agent file operation is forbidden")
		return agentauth.Authorization{}, false
	default:
		a.writeError(c, http.StatusServiceUnavailable, "UNAVAILABLE", "Authorization service is temporarily unavailable")
		return agentauth.Authorization{}, false
	}
}

func agentActionAuthorization(c *gin.Context, p agentcredential.Principal) agentauth.Authorization {
	if raw, ok := c.Get(agentActionAuthKey); ok {
		if auth, valid := raw.(agentauth.Authorization); valid && auth.Principal != nil {
			return auth
		}
	}
	principalCopy := p
	return agentauth.Authorization{Principal: &principalCopy}
}

func (a *App) requireAgentDocumentScope(c *gin.Context, p agentcredential.Principal, documentID string) bool {
	if !agentauth.AllowsDocumentTarget(agentActionAuthorization(c, p), documentID) {
		a.writeDocumentScopeForbidden(c)
		return false
	}
	return true
}

func (a *App) resolveAgentDocumentScope(c *gin.Context, p agentcredential.Principal) (string, bool, bool) {
	scopedDocumentID, scoped, scopeErr := agentauth.DocumentScope(agentActionAuthorization(c, p))
	if scopeErr != nil {
		a.writeDocumentScopeForbidden(c)
		return "", false, false
	}
	return scopedDocumentID, scoped, true
}

func (a *App) publicListAgentCLIFiles(c *gin.Context) {
	params := contractParams[teamhubagentapi.PublicListAgentCLIFilesParams](c)
	p, ok := a.authorizeAgentAction(c, "list_agent_files")
	if !ok {
		return
	}
	scopedDocumentID, scoped, ok := a.resolveAgentDocumentScope(c, p)
	if !ok {
		return
	}
	limit := 100
	if params.Limit != nil {
		limit = *params.Limit
	}
	after := ""
	if params.AfterId != nil {
		after = *params.AfterId
	}
	sharedOnly := params.SharedWithMe != nil && *params.SharedWithMe
	files, err := a.agentCLIDocumentStore().ListAgentFilesWithInput(c.Request.Context(), document.ListAgentFilesInput{
		TenantID:         p.TenantID,
		AgentID:          p.AgentID,
		AfterID:          after,
		Limit:            limit,
		SharedOnly:       sharedOnly,
		ScopedDocumentID: scopedDocumentID,
	})
	if a.writeAgentCLIFileError(c, err) {
		return
	}
	items := make([]teamhubagentapi.AgentCLIFile, 0, len(files))
	for _, file := range files {
		if scoped && file.DocumentID != scopedDocumentID {
			continue
		}
		item := teamhubagentapi.AgentCLIFile{
			DocumentId:    file.DocumentID,
			Name:          file.Name,
			VersionId:     file.VersionID,
			VersionNumber: file.VersionNumber,
			Role:          teamhubagentapi.AgentCLIFileRole(file.Role),
			Editable:      file.Editable,
			ReadOnly:      file.ReadOnly,
			SharedWithMe:  file.SharedWithMe,
		}
		items = append(items, item)
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"files": items})
}
func (a *App) publicDownloadAgentCLIFile(c *gin.Context) {
	documentID := c.Param("documentId")
	params := contractParams[teamhubagentapi.PublicDownloadAgentCLIFileParams](c)
	p, ok := a.authorizeAgentAction(c, "download_agent_file")
	if !ok || !a.requireAgentDocumentScope(c, p, documentID) {
		return
	}
	format := "markdown"
	if params.Format != nil {
		format = string(*params.Format)
	}
	result, err := a.agentCLIDocumentStore().DownloadAgentFileConditional(c.Request.Context(), p.TenantID, p.AgentID, documentID, format, c.GetHeader("If-None-Match"))
	if a.writeAgentCLIFileError(c, err) {
		return
	}
	c.Header("X-Document-Version-Id", result.VersionID)
	c.Header("X-Document-Read-Only", strconv.FormatBool(result.ReadOnly))
	c.Header("X-Content-Sha256", result.SHA256)
	c.Header("X-Document-Filename", base64.RawURLEncoding.EncodeToString([]byte(result.Filename)))
	writeLatestContentCacheHeaders(c)
	if tag := result.CacheTag(); tag != "" {
		c.Header("ETag", tag)
	}
	if result.NotModified {
		c.Status(http.StatusNotModified)
		return
	}
	a.writeImmutableObjectContentWithHeaders(c, immutableObjectContent{filename: result.Filename, mediaType: result.MediaType, objectKey: result.ObjectKey, sha256: result.SHA256, sizeBytes: result.SizeBytes}, func(c *gin.Context, content immutableObjectContent) {
		a.writeLatestObjectContentHeaders(c, content)
		if tag := result.CacheTag(); tag != "" {
			c.Header("ETag", tag)
		} else {
			c.Writer.Header().Del("ETag")
		}
	})
}
func (a *App) publicReplaceAgentCLIDocumentBody(c *gin.Context) {
	documentID := c.Param("documentId")
	params := contractParams[teamhubagentapi.PublicReplaceAgentCLIDocumentBodyParams](c)
	p, ok := a.authorizeAgentAction(c, "replace_agent_document_body")
	if !ok || !a.requireAgentDocumentScope(c, p, documentID) {
		return
	}
	if p.IsReadOnlySweep() {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Document writes are forbidden under read_only_sweep policy")
		return
	}
	format := "html"
	if params.Format != nil {
		format = string(*params.Format)
	}
	result, err := a.agentCLIDocumentStore().ReplaceAgentDocumentBody(c.Request.Context(), document.ReplaceAgentDocumentBodyInput{
		Principal: &p, DocumentID: documentID, BaseRevisionID: params.BaseRevisionId, OperationID: params.OperationId,
		Content: http.MaxBytesReader(c.Writer, c.Request.Body, (1<<20)+1), Format: format,
	})
	if errors.Is(err, document.ErrConflict) {
		err = document.ErrVersionConflict
	}
	if a.writeAgentCLIFileError(c, err) {
		return
	}
	c.JSON(http.StatusOK, gin.H{"document_id": documentID, "revision_id": result.RevisionID, "history_entry_id": result.HistoryEntryID, "sha256": result.SHA256, "replayed": result.Replayed})
}
