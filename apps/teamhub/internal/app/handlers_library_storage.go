package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getTenantStorageSummary(c *gin.Context) {
	summary, err := a.documents.GetStorageSummary(c.Request.Context(), document.StorageSummaryInput{
		AccountID:           currentPrincipal(c).Session.AccountID,
		TenantID:            c.Param("tenantId"),
		IncludeDatabaseSize: a.cfg.IsLocalInstallation(),
	})
	if a.writeUnifiedDocumentError(c, "get Tenant Storage summary", err) {
		return
	}
	c.JSON(http.StatusOK, tenantStorageSummaryModel(summary))
}

func storageDocumentScopeModel(scope document.StorageDocumentScope) httpapi.StorageDocumentScope {
	if scope == document.StorageDocumentScopeOwned {
		return httpapi.StorageDocumentScopeOwned
	}
	return httpapi.StorageDocumentScopeShared
}

func tenantStorageSummaryModel(value document.StorageSummary) httpapi.TenantStorageSummary {
	topDocs := make([]httpapi.StorageLargeDocument, 0, len(value.TopLargeDocuments))
	for _, doc := range value.TopLargeDocuments {
		topDocs = append(topDocs, httpapi.StorageLargeDocument{
			Id:                   doc.ID,
			Title:                doc.Title,
			Format:               doc.Format,
			RepresentationFormat: doc.RepresentationFormat,
			SizeBytes:            doc.SizeBytes,
			UpdatedAt:            doc.UpdatedAt,
			Owner:                unifiedDocumentActorModel(doc.Owner),
			Scope:                storageDocumentScopeModel(doc.Scope),
			Capabilities: httpapi.StorageLargeDocumentCapabilities{
				Delete:     doc.Capabilities.Delete,
				CanRestore: doc.Capabilities.CanRestore,
			},
		})
	}
	byOwner := make([]httpapi.StorageOwnerBreakdown, 0, len(value.ByOwner))
	for _, owner := range value.ByOwner {
		byOwner = append(byOwner, httpapi.StorageOwnerBreakdown{
			Owner:          unifiedDocumentActorModel(owner.Owner),
			Scope:          storageDocumentScopeModel(owner.Scope),
			DocumentsCount: owner.DocumentsCount,
			LogicalBytes:   owner.LogicalBytes,
			UniqueBytes:    owner.UniqueBytes,
		})
	}
	return httpapi.TenantStorageSummary{
		ActiveDocumentsCount: value.ActiveDocumentsCount,
		ActiveLogicalBytes:   value.ActiveLogicalBytes,
		ActiveUniqueBytes:    value.ActiveUniqueBytes,
		Owned: httpapi.TenantStorageScopeBreakdown{
			DocumentsCount: value.Owned.DocumentsCount,
			LogicalBytes:   value.Owned.LogicalBytes,
			UniqueBytes:    value.Owned.UniqueBytes,
		},
		Shared: httpapi.TenantStorageScopeBreakdown{
			DocumentsCount: value.Shared.DocumentsCount,
			LogicalBytes:   value.Shared.LogicalBytes,
			UniqueBytes:    value.Shared.UniqueBytes,
		},
		TrashDocumentsCount:   value.TrashDocumentsCount,
		TrashReclaimableBytes: value.TrashReclaimableBytes,
		TrashLogicalBytes:     value.TrashLogicalBytes,
		TrashSnapshotToken:    value.TrashSnapshotToken,
		TopLargeDocuments:     topDocs,
		ByOwner:               byOwner,
		DatabaseSizeBytes:     value.DatabaseSizeBytes,
	}
}
