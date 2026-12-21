package app

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestTenantStorageSummaryModel(t *testing.T) {
	now := time.Date(2026, 12, 21, 14, 0, 0, 0, time.UTC)
	dbBytes := int64(48 * 1024 * 1024)
	summary := tenantStorageSummaryModel(document.StorageSummary{
		ActiveDocumentsCount: 5,
		ActiveLogicalBytes:   12_000,
		ActiveUniqueBytes:    9_000,
		Owned: document.StorageScopeBreakdown{
			DocumentsCount: 3,
			LogicalBytes:   7_000,
			UniqueBytes:    5_000,
		},
		Shared: document.StorageScopeBreakdown{
			DocumentsCount: 2,
			LogicalBytes:   5_000,
			UniqueBytes:    4_000,
		},
		TrashDocumentsCount:   1,
		TrashReclaimableBytes: 2_000,
		TrashLogicalBytes:     2_500,
		TrashSnapshotToken:    "trash_abc123",
		TopLargeDocuments: []document.StorageLargeDocument{
			{
				ID:                   "doc_1",
				Title:                "Quarterly Report.pdf",
				Format:               "pdf",
				RepresentationFormat: "pdf",
				SizeBytes:            4_000,
				UpdatedAt:            now,
				Owner: document.Actor{
					ID:          "act_1",
					TenantID:    "ten_1",
					Kind:        "human",
					DisplayName: "Alice",
				},
				Scope: document.StorageDocumentScopeOwned,
				Capabilities: document.StorageLargeDocumentCapabilities{
					Delete:     true,
					CanRestore: true,
				},
			},
			{
				ID:                   "doc_2",
				Title:                "Agent Research.md",
				Format:               "blocknote",
				RepresentationFormat: "markdown",
				SizeBytes:            3_000,
				UpdatedAt:            now,
				Owner: document.Actor{
					ID:          "act_ag",
					TenantID:    "ten_1",
					Kind:        "agent",
					DisplayName: "Research Helper",
				},
				Scope: document.StorageDocumentScopeShared,
				Capabilities: document.StorageLargeDocumentCapabilities{
					Delete:     true,
					CanRestore: false,
				},
			},
		},
		ByOwner: []document.StorageOwnerBreakdown{
			{
				Owner: document.Actor{
					ID:          "act_1",
					TenantID:    "ten_1",
					Kind:        "human",
					DisplayName: "Alice",
				},
				Scope:          document.StorageDocumentScopeOwned,
				DocumentsCount: 3,
				LogicalBytes:   7_000,
				UniqueBytes:    5_000,
			},
		},
		DatabaseSizeBytes: &dbBytes,
	})

	if summary.ActiveDocumentsCount != 5 || summary.ActiveLogicalBytes != 12_000 || summary.ActiveUniqueBytes != 9_000 {
		t.Fatalf("unexpected active totals: %+v", summary)
	}
	if summary.Owned.DocumentsCount != 3 || summary.Shared.DocumentsCount != 2 {
		t.Fatalf("unexpected scope breakdowns: owned=%+v shared=%+v", summary.Owned, summary.Shared)
	}
	if summary.TrashDocumentsCount != 1 || summary.TrashReclaimableBytes != 2_000 || summary.TrashLogicalBytes != 2_500 || summary.TrashSnapshotToken != "trash_abc123" {
		t.Fatalf("unexpected trash summary: %+v", summary)
	}
	if len(summary.TopLargeDocuments) != 2 {
		t.Fatalf("len(TopLargeDocuments)=%d want 2", len(summary.TopLargeDocuments))
	}
	if summary.TopLargeDocuments[0].Scope != httpapi.StorageDocumentScopeOwned || !summary.TopLargeDocuments[0].Capabilities.CanRestore {
		t.Fatalf("unexpected first top doc: %+v", summary.TopLargeDocuments[0])
	}
	if summary.TopLargeDocuments[1].Scope != httpapi.StorageDocumentScopeShared || summary.TopLargeDocuments[1].Capabilities.CanRestore {
		t.Fatalf("unexpected second top doc: %+v", summary.TopLargeDocuments[1])
	}
	if len(summary.ByOwner) != 1 || summary.ByOwner[0].UniqueBytes != 5_000 {
		t.Fatalf("unexpected by_owner: %+v", summary.ByOwner)
	}
	if summary.DatabaseSizeBytes == nil || *summary.DatabaseSizeBytes != dbBytes {
		t.Fatalf("DatabaseSizeBytes=%v want %d", summary.DatabaseSizeBytes, dbBytes)
	}
}

func TestGetTenantStorageSummaryRejectsInvalidTenantID(t *testing.T) {
	a := &App{documents: document.New(nil)}

	for _, tenantID := range []string{"", " ten_1 ", "ten/bad", "-leading-dash"} {
		t.Run("tenant_"+tenantID, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "test-req")
			c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acc_1", HumanTenantID: "ten_1"}})
			c.Params = gin.Params{{Key: "tenantId", Value: tenantID}}
			c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/invalid/storage/summary", nil)
			a.getTenantStorageSummary(c)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("tenantId=%q status=%d want 400 body=%s", tenantID, rec.Code, rec.Body.String())
			}
		})
	}
}
