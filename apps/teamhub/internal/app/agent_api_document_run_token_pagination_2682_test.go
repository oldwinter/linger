package app

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type sqlLikeFileListSpy struct {
	spyAgentCLIDocuments
	allFiles        []document.AgentFileEntry
	mu              sync.Mutex
	seenScopedIDs   []string
	lastListRequest document.ListAgentFilesInput
}

func (s *sqlLikeFileListSpy) ListAgentFilesWithInput(ctx context.Context, input document.ListAgentFilesInput) ([]document.AgentFileEntry, error) {
	s.listFilesCalls.Add(1)
	scopedID := input.ScopedDocumentID
	if p, ok := agentcredential.PrincipalFromContext(ctx); ok && p.IsDocumentScopedRunToken() {
		principalScoped := p.ScopedDocumentID()
		if principalScoped == "" || (scopedID != "" && scopedID != principalScoped) {
			return nil, document.ErrForbidden
		}
		scopedID = principalScoped
	}
	s.mu.Lock()
	s.seenScopedIDs = append(s.seenScopedIDs, input.ScopedDocumentID)
	s.lastListRequest = input
	s.mu.Unlock()
	return s.query(input.AfterID, input.Limit, scopedID), nil
}

func (s *sqlLikeFileListSpy) query(afterID string, limit int, scopedID string) []document.AgentFileEntry {
	out := make([]document.AgentFileEntry, 0, limit)
	for _, entry := range s.allFiles {
		if entry.DocumentID <= afterID {
			continue
		}
		if scopedID != "" && entry.DocumentID != scopedID {
			continue
		}
		out = append(out, entry)
		if len(out) >= limit {
			break
		}
	}
	return out
}

func TestDocumentRunTokenScope2682LegacyDocumentContextListFilesPagination(t *testing.T) {
	t.Parallel()

	entries := []document.AgentFileEntry{
		{DocumentID: "doc_alpha", Name: "Alpha.md", VersionID: "ver_1", VersionNumber: 1, Role: "editor", Editable: true},
		{DocumentID: "doc_zeta", Name: "Zeta.md", VersionID: "ver_2", VersionNumber: 1, Role: "editor", Editable: true},
	}

	legacyDocAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			CredentialID: "agent_cred_legacy",
			TenantID:     "tenant_test",
			AgentActorID: "actor_agent_test",
			AgentID:      "agent_test",
			AgentType:    "anotherme",
		},
		Target:     agentauth.Target{Kind: agentcredential.ContextKindDocument, ID: "doc_zeta"},
		DocumentID: "doc_zeta",
		PolicyMode: agentcredential.PolicyModeDefault,
	}

	runTokenDocAuth := makeDocumentScopedRunAuth(
		agentcredential.ContextKindDocument,
		"doc_zeta",
		"doc_zeta",
		agentcredential.PolicyModeDefault,
	)

	roomRunTokenAuth := makeNonDocumentAuth(agentcredential.ContextKindRoom, "room_1", true)

	for _, tc := range []struct {
		name         string
		auth         agentauth.Authorization
		wantScopedID string
		wantIDs      []string
	}{
		{"legacy_th_agent_document_context", legacyDocAuth, "doc_zeta", []string{"doc_zeta"}},
		{"signed_th_run_document_context", runTokenDocAuth, "doc_zeta", []string{"doc_zeta"}},
		{"unscoped_room_run_token", roomRunTokenAuth, "", []string{"doc_alpha", "doc_zeta"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			spy := &sqlLikeFileListSpy{allFiles: entries}
			app := &App{
				logger:            slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
				agentCLIDocuments: spy,
				agentAuth: &fakeMcpContextService{
					authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
						return tc.auth, nil
					},
				},
			}

			fetchPage := func(limit int, afterID string) []string {
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Set("request_id", "req_list_page")
				params := teamhubagentapi.PublicListAgentCLIFilesParams{Limit: &limit}
				if afterID != "" {
					params.AfterId = &afterID
				}
				c.Set(contractParamsKey, params)
				c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/files", nil)
				c.Request.Header.Set("Authorization", "Bearer th_agent_synthetic_token")
				app.publicListAgentCLIFiles(c)
				if rec.Code != http.StatusOK {
					t.Fatalf("status=%d want 200; body=%s", rec.Code, rec.Body.String())
				}
				var payload struct {
					Files []teamhubagentapi.AgentCLIFile `json:"files"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
					t.Fatalf("decode response: %v", err)
				}
				ids := make([]string, 0, len(payload.Files))
				for _, f := range payload.Files {
					ids = append(ids, f.DocumentId)
				}
				return ids
			}

			fullIDs := fetchPage(500, "")
			if !slices.Equal(fullIDs, tc.wantIDs) {
				t.Fatalf("limit=500 returned %v, want %v", fullIDs, tc.wantIDs)
			}

			var walkedIDs []string
			after := ""
			for range 5 {
				page := fetchPage(1, after)
				if len(page) == 0 {
					break
				}
				walkedIDs = append(walkedIDs, page...)
				after = page[len(page)-1]
			}
			if !slices.Equal(walkedIDs, tc.wantIDs) {
				t.Fatalf("limit=1 cursor walk returned %v, want %v (full=%v)", walkedIDs, tc.wantIDs, fullIDs)
			}

			spy.mu.Lock()
			seen := append([]string(nil), spy.seenScopedIDs...)
			spy.mu.Unlock()
			if len(seen) < 2 {
				t.Fatalf("expected at least 2 ListAgentFilesWithInput calls, got %d", len(seen))
			}
			for i, gotScopedID := range seen {
				if gotScopedID != tc.wantScopedID {
					t.Fatalf("call %d passed ScopedDocumentID=%q, want %q", i, gotScopedID, tc.wantScopedID)
				}
			}
		})
	}
}
