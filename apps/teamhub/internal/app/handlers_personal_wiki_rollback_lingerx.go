package app

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) rollbackPersonalWikiDocumentVersion(c *gin.Context) {
	params := contractParams[httpapi.RollbackPersonalWikiDocumentVersionParams](c)
	var request httpapi.PersonalWikiDocumentVersionRollbackRequest
	if decodeJSON(c, &request) != nil || strings.TrimSpace(request.ExpectedCurrentVersionId) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "expected_current_version_id is required")
		return
	}
	result, err := a.documents.RollbackWikiDocumentVersion(c.Request.Context(), document.RollbackWikiDocumentVersionInput{
		AccountID:                currentPrincipal(c).Session.AccountID,
		TenantID:                 c.Param("tenantId"),
		DocumentID:               c.Param("documentId"),
		TargetVersionID:          c.Param("documentVersionId"),
		ExpectedCurrentVersionID: strings.TrimSpace(request.ExpectedCurrentVersionId),
		IdempotencyKey:           params.IdempotencyKey,
	})
	if a.writePersonalWikiRollbackError(c, err) {
		return
	}
	statusCode := http.StatusCreated
	if result.Status == document.WikiRollbackAlreadyCurrent {
		statusCode = http.StatusOK
	}
	c.JSON(statusCode, personalWikiDocumentVersionRollbackModel(result))
}

func personalWikiDocumentVersionRollbackModel(
	result document.RollbackWikiDocumentVersionResult,
) httpapi.PersonalWikiDocumentVersionRollbackResult {
	return httpapi.PersonalWikiDocumentVersionRollbackResult{
		Status:                    httpapi.PersonalWikiDocumentVersionRollbackStatus(result.Status),
		Version:                   documentVersionModel(result.Version),
		RestoredFromVersionId:     result.RestoredFromVersionID,
		RestoredFromVersionNumber: result.RestoredFromVersionNumber,
		WikiRevisionId:            result.WikiRevisionID,
	}
}

func (a *App) writePersonalWikiRollbackError(c *gin.Context, err error) bool {
	if err == nil {
		return false
	}
	var conflictErr *document.WikiVersionConflictError
	switch {
	case errors.As(err, &conflictErr):
		a.writeErrorWithDetails(
			c,
			http.StatusConflict,
			"DOCUMENT_VERSION_CONFLICT",
			"Document current Version changed",
			[]httpapi.ErrorDetail{
				{Field: "expected_current_version_id", Reason: conflictErr.CurrentVersionID},
				{Field: "current_version_number", Reason: strconv.Itoa(conflictErr.CurrentVersionNumber)},
			},
		)
		return true
	case errors.Is(err, document.ErrWikiRefreshInProgress):
		a.writeError(c, http.StatusConflict, "WIKI_REFRESH_IN_PROGRESS", "Personal Wiki refresh is in progress")
		return true
	default:
		return a.writeUnifiedDocumentError(c, "rollback Personal Wiki Document Version", err)
	}
}
