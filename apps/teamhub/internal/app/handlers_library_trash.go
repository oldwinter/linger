package app

import (
	"bytes"
	"encoding/json"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getMyDocumentFolderSummary(c *gin.Context) {
	summary, err := a.documents.GetFolderSummary(c.Request.Context(), document.FolderSummaryInput{
		AccountID:   currentPrincipal(c).Session.AccountID,
		TenantID:    c.Param("tenantId"),
		PlacementID: c.Param("placementId"),
	})
	if a.writeUnifiedDocumentError(c, "get My Document Folder summary", err) {
		return
	}
	c.JSON(http.StatusOK, documentFolderSummaryModel(summary))
}

func (a *App) getMySharedDocumentFolderSummary(c *gin.Context) {
	summary, err := a.documents.GetSharedFolderSummary(c.Request.Context(), document.SharedFolderSummaryInput{
		AccountID: currentPrincipal(c).Session.AccountID,
		TenantID:  c.Param("tenantId"),
		FolderID:  c.Param("folderId"),
	})
	if a.writeUnifiedDocumentError(c, "get shared Document Folder summary", err) {
		return
	}
	c.JSON(http.StatusOK, documentFolderSummaryModel(summary))
}

func (a *App) batchTrashDocuments(c *gin.Context) {
	var request httpapi.DocumentBatchTrashRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Document batch trash input is invalid")
		return
	}
	result, err := a.documents.BatchTrash(c.Request.Context(), document.BatchTrashInput{
		AccountID:   currentPrincipal(c).Session.AccountID,
		DocumentIDs: request.DocumentIds,
	})
	if a.writeUnifiedDocumentError(c, "batch trash Documents", err) {
		return
	}
	failed := make([]httpapi.DocumentBatchTrashFailure, 0, len(result.Failed))
	for _, item := range result.Failed {
		failed = append(failed, httpapi.DocumentBatchTrashFailure{
			DocumentId: item.DocumentID,
			Code:       item.Code,
			Message:    item.Message,
		})
	}
	c.JSON(http.StatusOK, httpapi.DocumentBatchTrashResult{
		Succeeded: result.Succeeded,
		Failed:    failed,
	})
}

func (a *App) listLibraryTrashDocuments(c *gin.Context) {
	params := contractParams[httpapi.ListLibraryTrashDocumentsParams](c)
	limit := 50
	if params.Limit != nil {
		limit = *params.Limit
	}
	cursor := ""
	if params.Cursor != nil {
		cursor = *params.Cursor
	}
	page, err := a.documents.ListTrash(c.Request.Context(), document.ListTrashInput{
		AccountID: currentPrincipal(c).Session.AccountID,
		TenantID:  c.Param("tenantId"),
		Cursor:    cursor,
		Limit:     limit,
	})
	if a.writeUnifiedDocumentError(c, "list Library Trash Documents", err) {
		return
	}
	items := make([]httpapi.LibraryTrashDocument, 0, len(page.Items))
	for _, item := range page.Items {
		items = append(items, httpapi.LibraryTrashDocument{
			Id:                   item.ID,
			Title:                item.Title,
			Format:               item.Format,
			RepresentationFormat: item.RepresentationFormat,
			Owner:                unifiedDocumentActorModel(item.Owner),
			SizeBytes:            item.SizeBytes,
			TrashedAt:            item.TrashedAt,
		})
	}
	logicalSizeBytes := page.LogicalSizeBytes
	c.JSON(http.StatusOK, httpapi.LibraryTrashPage{
		Items:            items,
		TotalCount:       page.TotalCount,
		TotalSizeBytes:   page.TotalSizeBytes,
		LogicalSizeBytes: &logicalSizeBytes,
		SnapshotToken:    page.SnapshotToken,
		Page:             documentPageMeta(page.NextCursor, page.HasMore),
	})
}

func (a *App) purgeLibraryTrashDocuments(c *gin.Context) {
	var raw map[string]json.RawMessage
	if decodeJSON(c, &raw) != nil || raw == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Trash purge input is invalid")
		return
	}
	for key := range raw {
		if key != "document_ids" && key != "purge_all" && key != "expected_snapshot_token" {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Trash purge input contains an unknown field")
			return
		}
	}
	rawDocIDs, hasDocIDs := raw["document_ids"]
	rawPurgeAll, hasPurgeAll := raw["purge_all"]
	rawSnapshot, hasSnapshot := raw["expected_snapshot_token"]

	var (
		docIDs        []string
		purgeAll      bool
		snapshotToken string
	)
	if hasPurgeAll {
		if hasDocIDs || !hasSnapshot || bytes.Equal(bytes.TrimSpace(rawPurgeAll), []byte("null")) || bytes.Equal(bytes.TrimSpace(rawSnapshot), []byte("null")) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Trash purge input is invalid")
			return
		}
		if err := json.Unmarshal(rawPurgeAll, &purgeAll); err != nil || !purgeAll {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Trash purge input is invalid")
			return
		}
		if err := json.Unmarshal(rawSnapshot, &snapshotToken); err != nil || snapshotToken == "" {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Trash purge input is invalid")
			return
		}
	} else {
		if !hasDocIDs || hasSnapshot || bytes.Equal(bytes.TrimSpace(rawDocIDs), []byte("null")) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Trash purge input is invalid")
			return
		}
		if err := json.Unmarshal(rawDocIDs, &docIDs); err != nil || len(docIDs) == 0 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Library Trash purge input is invalid")
			return
		}
	}

	result, err := a.documents.PurgeTrash(c.Request.Context(), document.PurgeTrashInput{
		AccountID:             currentPrincipal(c).Session.AccountID,
		TenantID:              c.Param("tenantId"),
		DocumentIDs:           docIDs,
		DocumentIDsPresent:    hasDocIDs,
		PurgeAll:              purgeAll,
		ExpectedSnapshotToken: snapshotToken,
	})
	if a.writeUnifiedDocumentError(c, "purge Library Trash Documents", err) {
		return
	}
	c.JSON(http.StatusOK, httpapi.LibraryTrashPurgeResult{
		PurgedDocuments:  result.PurgedDocuments,
		FreedBytes:       result.FreedBytes,
		SkippedDocuments: result.SkippedDocuments,
	})
}

func documentFolderSummaryModel(value document.FolderSummary) httpapi.DocumentFolderSummary {
	return httpapi.DocumentFolderSummary{
		FolderCount:            value.FolderCount,
		DocumentCount:          value.DocumentCount,
		DeletableDocumentCount: value.DeletableDocumentCount,
		TotalSizeBytes:         value.TotalSizeBytes,
	}
}

func documentFolderDeleteResultModel(value document.DeleteFolderResult) httpapi.DocumentFolderDeleteResult {
	trashedIDs := value.TrashedDocumentIDs
	if trashedIDs == nil {
		trashedIDs = []string{}
	}
	return httpapi.DocumentFolderDeleteResult{
		DeletedFolders:     value.DeletedFolders,
		TrashedDocuments:   value.TrashedDocuments,
		KeptDocuments:      value.KeptDocuments,
		TrashedDocumentIds: &trashedIDs,
	}
}
