package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestDocumentModelIncludesSizeBytesAndCanRestore(t *testing.T) {
	model := documentModel(document.Document{
		ID:        "doc_1",
		SizeBytes: 123456,
		Capabilities: document.Capabilities{
			Read:       true,
			Delete:     true,
			CanRestore: false,
		},
	})
	if model.SizeBytes == nil || *model.SizeBytes != 123456 {
		t.Fatalf("documentModel SizeBytes=%v want 123456", model.SizeBytes)
	}
	if model.Capabilities.CanRestore == nil || *model.Capabilities.CanRestore != false {
		t.Fatalf("documentModel CanRestore=%v want false", model.Capabilities.CanRestore)
	}
	treeModel := documentTreeSummaryModel(document.PlacementDocumentSummary{
		ID:        "doc_1",
		SizeBytes: 654321,
		Capabilities: document.Capabilities{
			Read:       true,
			Delete:     true,
			CanRestore: true,
		},
	})
	if treeModel.SizeBytes == nil || *treeModel.SizeBytes != 654321 {
		t.Fatalf("documentTreeSummaryModel SizeBytes=%v want 654321", treeModel.SizeBytes)
	}
	if treeModel.Capabilities.CanRestore == nil || !*treeModel.Capabilities.CanRestore {
		t.Fatalf("documentTreeSummaryModel CanRestore=%v want true", treeModel.Capabilities.CanRestore)
	}
}

func TestFolderSummaryAndDeleteResultModels(t *testing.T) {
	summary := documentFolderSummaryModel(document.FolderSummary{
		FolderCount:            2,
		DocumentCount:          5,
		DeletableDocumentCount: 4,
		TotalSizeBytes:         9876543,
	})
	if summary.FolderCount != 2 || summary.DocumentCount != 5 || summary.DeletableDocumentCount != 4 || summary.TotalSizeBytes != 9876543 {
		t.Fatalf("unexpected folder summary model: %+v", summary)
	}
	del := documentFolderDeleteResultModel(document.DeleteFolderResult{
		DeletedFolders:     3,
		TrashedDocuments:   4,
		KeptDocuments:      1,
		TrashedDocumentIDs: []string{"doc_a", "doc_b"},
	})
	if del.DeletedFolders != 3 || del.TrashedDocuments != 4 || del.KeptDocuments != 1 {
		t.Fatalf("unexpected folder delete result model: %+v", del)
	}
	if del.TrashedDocumentIds == nil || len(*del.TrashedDocumentIds) != 2 || (*del.TrashedDocumentIds)[0] != "doc_a" {
		t.Fatalf("unexpected TrashedDocumentIds: %+v", del.TrashedDocumentIds)
	}
}

func TestWriteUnifiedDocumentErrorMapsTrashSnapshotConflict(t *testing.T) {
	a := &App{}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("request_id", "test-req")
	handled := a.writeUnifiedDocumentError(c, "purge Library Trash Documents", document.ErrTrashSnapshotChanged)
	if !handled {
		t.Fatal("expected writeUnifiedDocumentError to handle ErrTrashSnapshotChanged")
	}
	if rec.Code != http.StatusConflict {
		t.Fatalf("status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal error body: %v", err)
	}
	if payload.Error.Code != "LIBRARY_TRASH_CHANGED" {
		t.Fatalf("error code=%q want LIBRARY_TRASH_CHANGED", payload.Error.Code)
	}
}

func TestBatchTrashAndPurgeHandlersRejectInvalidPayloads(t *testing.T) {
	a := &App{documents: document.New(nil)}

	for _, tc := range []struct {
		name    string
		path    string
		body    string
		handler func(*gin.Context)
	}{
		{name: "batch trash invalid json", path: "/v0/documents/batch-trash", body: "{invalid", handler: a.batchTrashDocuments},
		{name: "batch trash empty object", path: "/v0/documents/batch-trash", body: `{}`, handler: a.batchTrashDocuments},
		{name: "batch trash uppercase key alias", path: "/v0/documents/batch-trash", body: `{"DOCUMENT_IDS":["doc_1"]}`, handler: a.batchTrashDocuments},
		{name: "batch trash null document_ids", path: "/v0/documents/batch-trash", body: `{"document_ids":null}`, handler: a.batchTrashDocuments},
		{name: "batch trash unknown field", path: "/v0/documents/batch-trash", body: `{"document_ids":["doc_1"],"extra":true}`, handler: a.batchTrashDocuments},
		{name: "batch trash whitespace padded id", path: "/v0/documents/batch-trash", body: `{"document_ids":[" doc_1 "]}`, handler: a.batchTrashDocuments},
		{name: "purge invalid json", path: "/v0/tenants/ten_1/library/trash/purge", body: "{invalid", handler: a.purgeLibraryTrashDocuments},
		{name: "purge empty object", path: "/v0/tenants/ten_1/library/trash/purge", body: `{}`, handler: a.purgeLibraryTrashDocuments},
		{name: "purge unknown field", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"document_ids":["doc_1"],"extra":true}`, handler: a.purgeLibraryTrashDocuments},
		{name: "purge_all missing snapshot token", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"purge_all":true}`, handler: a.purgeLibraryTrashDocuments},
		{name: "purge_all with empty document_ids", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"purge_all":true,"expected_snapshot_token":"trash_1","document_ids":[]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "purge_all with null document_ids", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"purge_all":true,"expected_snapshot_token":"trash_1","document_ids":null}`, handler: a.purgeLibraryTrashDocuments},
		{name: "purge_all false with document_ids", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"purge_all":false,"document_ids":["doc_1"]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "selected ids with snapshot token", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"document_ids":["doc_1"],"expected_snapshot_token":"trash_1"}`, handler: a.purgeLibraryTrashDocuments},
		{name: "selected ids null", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"document_ids":null}`, handler: a.purgeLibraryTrashDocuments},
		{name: "selected ids empty", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"document_ids":[]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "selected ids whitespace padded", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"document_ids":["doc_1 "]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "targets empty", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"targets":[]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "targets null", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"targets":null}`, handler: a.purgeLibraryTrashDocuments},
		{name: "targets missing trashed_at", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"targets":[{"document_id":"doc_1"}]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "targets bad timestamp", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"targets":[{"document_id":"doc_1","expected_trashed_at":"not-a-date"}]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "targets uppercase key", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"targets":[{"DOCUMENT_ID":"doc_1","expected_trashed_at":"2026-10-01T00:00:00Z"}]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "targets combined with document_ids", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"targets":[{"document_id":"doc_1","expected_trashed_at":"2026-10-01T00:00:00Z"}],"document_ids":["doc_1"]}`, handler: a.purgeLibraryTrashDocuments},
		{name: "targets combined with purge_all", path: "/v0/tenants/ten_1/library/trash/purge", body: `{"targets":[{"document_id":"doc_1","expected_trashed_at":"2026-10-01T00:00:00Z"}],"purge_all":true,"expected_snapshot_token":"trash_1"}`, handler: a.purgeLibraryTrashDocuments},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "test-req")
			c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acc_1", HumanTenantID: "ten_1"}})
			c.Params = gin.Params{{Key: "tenantId", Value: "ten_1"}}
			c.Request = httptest.NewRequest(http.MethodPost, tc.path, bytes.NewBufferString(tc.body))
			c.Request.Header.Set("Content-Type", "application/json")
			tc.handler(c)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s status=%d want 400 body=%s", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
}
