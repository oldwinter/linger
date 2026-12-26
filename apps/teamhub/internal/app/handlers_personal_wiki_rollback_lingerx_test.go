package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestPersonalWikiDocumentVersionRollbackModel(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	baseID := "ver_2"
	invocationID := "wiki_rollback_v2"
	model := personalWikiDocumentVersionRollbackModel(document.RollbackWikiDocumentVersionResult{
		Status: document.WikiRollbackRestored,
		Version: document.Version{
			ID:                   "ver_4",
			DocumentID:           "doc_wiki_1",
			VersionNumber:        4,
			Filename:             "overview.md",
			RepresentationFormat: "markdown",
			MediaType:            "text/markdown",
			SizeBytes:            42,
			SHA256:               "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			Source:               "wiki_page",
			BaseVersionID:        &baseID,
			SourceInvocationID:   &invocationID,
			CreatedAt:            now,
			CreatedBy: document.Actor{
				ID:          "actor_human_1",
				TenantID:    "tenant_1",
				Kind:        "human",
				DisplayName: "Alice",
			},
		},
		RestoredFromVersionID:     "ver_2",
		RestoredFromVersionNumber: 2,
		WikiRevisionID:            "rev_9",
	})

	if model.Status != httpapi.PersonalWikiDocumentVersionRollbackStatusRestored {
		t.Fatalf("status = %q, want restored", model.Status)
	}
	if model.Version.Id != "ver_4" || model.Version.VersionNumber != 4 {
		t.Fatalf("unexpected version = %+v", model.Version)
	}
	if model.Version.SourceInvocationId == nil || *model.Version.SourceInvocationId != "wiki_rollback_v2" {
		t.Fatalf("source_invocation_id = %v, want wiki_rollback_v2", model.Version.SourceInvocationId)
	}
	if model.RestoredFromVersionId != "ver_2" || model.RestoredFromVersionNumber != 2 {
		t.Fatalf("unexpected restored_from = %s v%d", model.RestoredFromVersionId, model.RestoredFromVersionNumber)
	}
	if model.WikiRevisionId != "rev_9" {
		t.Fatalf("wiki_revision_id = %q, want rev_9", model.WikiRevisionId)
	}
}

func TestWritePersonalWikiRollbackErrorResponses(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &App{}

	cases := []struct {
		name           string
		err            error
		wantStatus     int
		wantCode       string
		wantDetailSize int
	}{
		{
			name: "version conflict includes current version details",
			err: &document.WikiVersionConflictError{
				CurrentVersionID:     "ver_current",
				CurrentVersionNumber: 5,
			},
			wantStatus:     http.StatusConflict,
			wantCode:       "DOCUMENT_VERSION_CONFLICT",
			wantDetailSize: 2,
		},
		{
			name:       "refresh in progress returns 409",
			err:        document.ErrWikiRefreshInProgress,
			wantStatus: http.StatusConflict,
			wantCode:   "WIKI_REFRESH_IN_PROGRESS",
		},
		{
			name:       "idempotency conflict returns 409",
			err:        document.ErrIdempotencyConflict,
			wantStatus: http.StatusConflict,
			wantCode:   "IDEMPOTENCY_KEY_REUSED",
		},
		{
			name:       "not found returns 404",
			err:        document.ErrNotFound,
			wantStatus: http.StatusNotFound,
			wantCode:   "NOT_FOUND",
		},
		{
			name:       "invalid input returns 400",
			err:        document.ErrInvalidInput,
			wantStatus: http.StatusBadRequest,
			wantCode:   "INVALID_REQUEST",
		},
		{
			name:       "object store unavailable returns 503",
			err:        document.ErrObjectStoreUnavailable,
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "DOCUMENT_OBJECT_STORE_UNAVAILABLE",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(recorder)
			ctx.Set("request_id", "req_test_1")

			handled := app.writePersonalWikiRollbackError(ctx, tc.err)
			if !handled {
				t.Fatalf("expected error to be handled")
			}
			if recorder.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body=%s)", recorder.Code, tc.wantStatus, recorder.Body.String())
			}
			var payload httpapi.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
				t.Fatalf("decode error envelope: %v", err)
			}
			if payload.Error.Code != tc.wantCode {
				t.Fatalf("code = %q, want %q", payload.Error.Code, tc.wantCode)
			}
			gotDetails := 0
			if payload.Error.Details != nil {
				gotDetails = len(*payload.Error.Details)
			}
			if gotDetails != tc.wantDetailSize {
				t.Fatalf("details len = %d, want %d (%+v)", gotDetails, tc.wantDetailSize, payload.Error.Details)
			}
			if tc.wantDetailSize == 2 {
				details := *payload.Error.Details
				if details[0].Field != "expected_current_version_id" || details[0].Reason != "ver_current" {
					t.Fatalf("unexpected detail[0]: %+v", details[0])
				}
				if details[1].Field != "current_version_number" || details[1].Reason != "5" {
					t.Fatalf("unexpected detail[1]: %+v", details[1])
				}
			}
		})
	}
}

func TestRollbackPersonalWikiDocumentVersionRejectsMissingExpectedVersion(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &App{}
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Set("request_id", "req_test_2")
	ctx.Set(contractParamsKey, httpapi.RollbackPersonalWikiDocumentVersionParams{
		IdempotencyKey: "rollback-key-123456",
	})
	ctx.Request = httptest.NewRequest(
		http.MethodPost,
		"/v0/tenants/tenant_1/personal-wiki/documents/doc_1/versions/ver_1/rollback",
		bytes.NewBufferString(`{"expected_current_version_id":"   "}`),
	)
	ctx.Request.Header.Set("Content-Type", "application/json")

	app.rollbackPersonalWikiDocumentVersion(ctx)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (body=%s)", recorder.Code, recorder.Body.String())
	}
	var payload httpapi.ErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if payload.Error.Code != "INVALID_REQUEST" {
		t.Fatalf("code = %q, want INVALID_REQUEST", payload.Error.Code)
	}
}
