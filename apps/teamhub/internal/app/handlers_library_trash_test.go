package app

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func TestDocumentModelIncludesSizeBytes(t *testing.T) {
	model := documentModel(document.Document{
		ID:        "doc_1",
		SizeBytes: 123456,
	})
	if model.SizeBytes == nil || *model.SizeBytes != 123456 {
		t.Fatalf("documentModel SizeBytes=%v want 123456", model.SizeBytes)
	}
	treeModel := documentTreeSummaryModel(document.PlacementDocumentSummary{
		ID:        "doc_1",
		SizeBytes: 654321,
	})
	if treeModel.SizeBytes == nil || *treeModel.SizeBytes != 654321 {
		t.Fatalf("documentTreeSummaryModel SizeBytes=%v want 654321", treeModel.SizeBytes)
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
		DeletedFolders:   3,
		TrashedDocuments: 4,
		KeptDocuments:    1,
	})
	if del.DeletedFolders != 3 || del.TrashedDocuments != 4 || del.KeptDocuments != 1 {
		t.Fatalf("unexpected folder delete result model: %+v", del)
	}
}

func TestBatchTrashAndPurgeHandlersRejectInvalidJSON(t *testing.T) {
	a := &App{}

	for _, tc := range []struct {
		name    string
		path    string
		handler func(*gin.Context)
	}{
		{name: "batch trash", path: "/v0/documents/batch-trash", handler: a.batchTrashDocuments},
		{name: "purge trash", path: "/v0/tenants/ten_1/library/trash/purge", handler: a.purgeLibraryTrashDocuments},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "test-req")
			c.Request = httptest.NewRequest(http.MethodPost, tc.path, bytes.NewBufferString("{invalid"))
			c.Request.Header.Set("Content-Type", "application/json")
			tc.handler(c)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s invalid json status=%d want 400 body=%s", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
}
