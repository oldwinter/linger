package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
)

func TestWriteUnifiedDocumentErrorMapsPGSerializationConflictTo409(t *testing.T) {
	t.Parallel()
	const secretDetail = "internal-pg-row-detail-secret"
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{
			name:       "document.ErrConflict",
			err:        document.ErrConflict,
			wantStatus: http.StatusConflict,
			wantCode:   "DOCUMENT_TREE_CONFLICT",
		},
		{
			name:       "raw SQLSTATE 40001",
			err:        &pgconn.PgError{Code: "40001", Message: "could not serialize access due to concurrent update: " + secretDetail},
			wantStatus: http.StatusConflict,
			wantCode:   "DOCUMENT_TREE_CONFLICT",
		},
		{
			name:       "wrapped SQLSTATE 40001",
			err:        fmt.Errorf("trash document: %w", &pgconn.PgError{Code: "40001", Message: secretDetail}),
			wantStatus: http.StatusConflict,
			wantCode:   "DOCUMENT_TREE_CONFLICT",
		},
		{
			name:       "wrapped SQLSTATE 40P01",
			err:        fmt.Errorf("trash document: %w", &pgconn.PgError{Code: "40P01", Message: secretDetail}),
			wantStatus: http.StatusConflict,
			wantCode:   "DOCUMENT_TREE_CONFLICT",
		},
		{
			name:       "non-conflict SQLSTATE 23503 stays 500",
			err:        fmt.Errorf("trash document: %w", &pgconn.PgError{Code: "23503", Message: secretDetail}),
			wantStatus: http.StatusInternalServerError,
			wantCode:   "INTERNAL_ERROR",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodDelete, "/v0/documents/doc_1", nil)
			c.Set("request_id", "req-3744-conflict")
			a := &App{logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))}

			if !a.writeUnifiedDocumentError(c, "trash Document", tc.err) {
				t.Fatal("expected writeUnifiedDocumentError to handle error")
			}
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			var payload struct {
				Error struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("unmarshal error body: %v (raw=%s)", err, rec.Body.String())
			}
			if payload.Error.Code != tc.wantCode {
				t.Fatalf("error code=%q want %q (body=%s)", payload.Error.Code, tc.wantCode, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), secretDetail) {
				t.Fatalf("response leaked internal PostgreSQL message: %s", rec.Body.String())
			}
		})
	}
}

func TestWriteApprovePairedPhoneErrorMapsRevokedAndExpiredTo403And401(t *testing.T) {
	t.Parallel()
	const secretDetail = "internal-approve-phone-secret"
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{
			name:       "not found stays 404",
			err:        pairedphone.ErrNotFound,
			wantStatus: http.StatusNotFound,
			wantCode:   "PHONE_NOT_PENDING",
		},
		{
			name:       "raw ErrPhoneRevoked maps to 403",
			err:        mobilegateway.ErrPhoneRevoked,
			wantStatus: http.StatusForbidden,
			wantCode:   "PHONE_REVOKED",
		},
		{
			name:       "wrapped ErrPhoneRevoked maps to 403 without leak",
			err:        fmt.Errorf("check access (%s): %w", secretDetail, mobilegateway.ErrPhoneRevoked),
			wantStatus: http.StatusForbidden,
			wantCode:   "PHONE_REVOKED",
		},
		{
			name:       "raw ErrSessionExpired maps to 401",
			err:        mobilegateway.ErrSessionExpired,
			wantStatus: http.StatusUnauthorized,
			wantCode:   "SESSION_EXPIRED",
		},
		{
			name:       "wrapped ErrSessionExpired maps to 401 without leak",
			err:        fmt.Errorf("check access (%s): %w", secretDetail, mobilegateway.ErrSessionExpired),
			wantStatus: http.StatusUnauthorized,
			wantCode:   "SESSION_EXPIRED",
		},
		{
			name:       "unexpected error stays 500 without leak",
			err:        fmt.Errorf("db failure: %s", secretDetail),
			wantStatus: http.StatusInternalServerError,
			wantCode:   "INTERNAL_ERROR",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/me/phones/phone_1/approve", nil)
			c.Set("request_id", "req-3744-approve-phone")
			a := &App{logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))}

			if !a.writeApprovePairedPhoneError(c, tc.err) {
				t.Fatal("expected writeApprovePairedPhoneError to handle error")
			}
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			var payload struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("unmarshal error body: %v (raw=%s)", err, rec.Body.String())
			}
			if payload.Error.Code != tc.wantCode {
				t.Fatalf("error code=%q want %q (body=%s)", payload.Error.Code, tc.wantCode, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), secretDetail) {
				t.Fatalf("response leaked internal error detail: %s", rec.Body.String())
			}
		})
	}
}
