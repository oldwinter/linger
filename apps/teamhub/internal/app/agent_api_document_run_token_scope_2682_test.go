package app

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentdocument"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type spyAgentCLIDocuments struct {
	listFilesCalls    atomic.Int32
	downloadFileCalls atomic.Int32
	replaceBodyCalls  atomic.Int32
	createAssetCalls  atomic.Int32
	openAssetCalls    atomic.Int32

	lastDocumentID string
	fileEntries    []document.AgentFileEntry
	fileDownload   document.AgentFileDownload
	assetBytes     []byte
}

func (s *spyAgentCLIDocuments) ListAgentFilesWithInput(_ context.Context, _ document.ListAgentFilesInput) ([]document.AgentFileEntry, error) {
	s.listFilesCalls.Add(1)
	if len(s.fileEntries) > 0 {
		return append([]document.AgentFileEntry(nil), s.fileEntries...), nil
	}
	return []document.AgentFileEntry{
		{DocumentID: "doc_primary", Name: "Primary.md", VersionID: "ver_1", VersionNumber: 1, Role: "editor", Editable: true},
		{DocumentID: "doc_secondary", Name: "Secondary.md", VersionID: "ver_2", VersionNumber: 1, Role: "editor", Editable: true},
	}, nil
}

func (s *spyAgentCLIDocuments) DownloadAgentFileConditional(_ context.Context, _, _, documentID, _, _ string) (document.AgentFileDownload, error) {
	s.downloadFileCalls.Add(1)
	s.lastDocumentID = documentID
	out := s.fileDownload
	out.DocumentID = documentID
	return out, nil
}

func (s *spyAgentCLIDocuments) ReplaceAgentDocumentBody(_ context.Context, input document.ReplaceAgentDocumentBodyInput) (document.ReplaceAgentDocumentBodyResult, error) {
	s.replaceBodyCalls.Add(1)
	s.lastDocumentID = input.DocumentID
	return document.ReplaceAgentDocumentBodyResult{
		SemanticMutationResult: document.SemanticMutationResult{
			SemanticMutationID: "mut_1",
			Status:             document.SemanticMutationApplied,
			RevisionID:         "rev_2",
			HistoryEntryID:     "hist_2",
		},
		SHA256: strings.Repeat("a", 64),
	}, nil
}

func (s *spyAgentCLIDocuments) CreateAgentAsset(_ context.Context, input document.CreateAgentAssetInput) (document.AgentAssetResult, error) {
	s.createAssetCalls.Add(1)
	s.lastDocumentID = input.DocumentID
	return document.AgentAssetResult{
		Asset: document.Asset{
			ID:        "asset_created_1",
			Filename:  input.Filename,
			MediaType: "image/png",
			SizeBytes: 16,
			SHA256:    strings.Repeat("b", 64),
		},
	}, nil
}

func (s *spyAgentCLIDocuments) OpenAgentAssetContent(_ context.Context, _, _, documentID, assetID string) (document.AssetContent, error) {
	s.openAssetCalls.Add(1)
	s.lastDocumentID = documentID
	payload := s.assetBytes
	if len(payload) == 0 {
		payload = []byte("synthetic-asset-bytes")
	}
	return document.AssetContent{
		Asset: document.Asset{
			ID:        assetID,
			Filename:  "diagram.png",
			MediaType: "image/png",
			SizeBytes: int64(len(payload)),
			SHA256:    strings.Repeat("c", 64),
		},
		Reader: io.NopCloser(bytes.NewReader(payload)),
	}, nil
}

func (s *spyAgentCLIDocuments) totalCalls() int32 {
	return s.listFilesCalls.Load() +
		s.downloadFileCalls.Load() +
		s.replaceBodyCalls.Load() +
		s.createAssetCalls.Load() +
		s.openAssetCalls.Load()
}

type spySemanticMutator struct {
	calls atomic.Int32
}

func (s *spySemanticMutator) ApplySemanticMutation(_ context.Context, input document.ApplySemanticMutationInput) (document.SemanticMutationResult, error) {
	s.calls.Add(1)
	return document.SemanticMutationResult{
		SemanticMutationID: "mut_sem_" + input.DocumentID,
		Status:             document.SemanticMutationApplied,
		RevisionID:         "rev_sem_1",
		HistoryEntryID:     "hist_sem_1",
	}, nil
}

type spyCommentBackend struct {
	getCalls     atomic.Int32
	replyCalls   atomic.Int32
	replaceCalls atomic.Int32
	threads      map[string]document.Thread
}

func (s *spyCommentBackend) GetThreadForAgent(_ context.Context, _, threadID string) (document.Thread, error) {
	s.getCalls.Add(1)
	th, ok := s.threads[threadID]
	if !ok {
		return document.Thread{}, document.ErrNotFound
	}
	return th, nil
}

func (s *spyCommentBackend) ReplyForAgent(_ context.Context, input document.AgentReplyInput) (document.CommentResult, error) {
	s.replyCalls.Add(1)
	return document.CommentResult{Comment: document.Comment{ID: "comment_1"}}, nil
}

func (s *spyCommentBackend) ApplyCommentTextReplacement(_ context.Context, input document.ApplyCommentTextReplacementInput) (document.CommentTextReplacementResult, error) {
	s.replaceCalls.Add(1)
	return document.CommentTextReplacementResult{
		SemanticMutationResult: document.SemanticMutationResult{
			SemanticMutationID: "mut_comment_1",
			Status:             document.SemanticMutationApplied,
			RevisionID:         "rev_c_1",
			HistoryEntryID:     "hist_c_1",
		},
	}, nil
}

func newDocumentScopeTestApp(t *testing.T, auth agentauth.Authorization) (*App, *spyAgentCLIDocuments) {
	t.Helper()
	store, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	payload := []byte("primary-document-content")
	obj, err := store.Put(context.Background(), bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("artifact Put: %v", err)
	}
	spy := &spyAgentCLIDocuments{
		fileDownload: document.AgentFileDownload{
			AgentFileEntry: document.AgentFileEntry{
				DocumentID:    "doc_primary",
				Name:          "primary.md",
				VersionID:     "ver_1",
				VersionNumber: 1,
				Role:          "editor",
				Editable:      true,
				ReadOnly:      false,
			},
			LatestDownloadContent: document.LatestDownloadContent{
				Filename:  "primary.md",
				MediaType: "text/markdown",
				ObjectKey: obj.Key,
				SHA256:    hex.EncodeToString(obj.SHA256[:]),
				SizeBytes: obj.Size,
			},
		},
	}
	app := &App{
		logger:            slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
		artifacts:         store,
		agentCLIDocuments: spy,
		agentAuth: &fakeMcpContextService{
			authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
				return auth, nil
			},
		},
	}
	return app, spy
}

func makeDocumentScopedRunAuth(contextKind, contextID, authDocID, policyMode string) agentauth.Authorization {
	if policyMode == "" {
		policyMode = agentcredential.PolicyModeDefault
	}
	p := &agentcredential.Principal{
		CredentialID:   "run_token_scope_test",
		TenantID:       "tenant_test",
		AgentActorID:   "actor_agent_test",
		AgentID:        "agent_test",
		AgentType:      "anotherme",
		PlacementBound: true,
		RunToken: &agentcredential.RunTokenClaims{
			JTI:                "run_token_scope_test",
			TenantID:           "tenant_test",
			AgentActorID:       "actor_agent_test",
			AgentID:            "agent_test",
			RunID:              "run_test_1",
			ContextKind:        contextKind,
			ContextID:          contextID,
			PolicyMode:         policyMode,
			AssignmentRevision: 1,
		},
	}
	return agentauth.Authorization{
		Principal:  p,
		Target:     agentauth.Target{Kind: contextKind, ID: contextID},
		DocumentID: authDocID,
		RunID:      "run_test_1",
		PolicyMode: policyMode,
	}
}

func makeNonDocumentAuth(kind, contextID string, runToken bool) agentauth.Authorization {
	p := &agentcredential.Principal{
		CredentialID: "agent_cred_test",
		TenantID:     "tenant_test",
		AgentActorID: "actor_agent_test",
		AgentID:      "agent_test",
		AgentType:    "anotherme",
	}
	auth := agentauth.Authorization{
		Principal:  p,
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if kind != "" {
		auth.Target = agentauth.Target{Kind: kind, ID: contextID}
		if kind == agentcredential.ContextKindRoom {
			auth.RoomID = contextID
		}
		if kind == agentcredential.ContextKindTask {
			auth.ParticipantTaskID = contextID
		}
	}
	if runToken {
		p.CredentialID = "run_token_nondoc_test"
		p.PlacementBound = true
		policyMode := agentcredential.PolicyModeDefault
		if kind == agentcredential.ContextKindLookAround {
			policyMode = agentcredential.PolicyModeReadOnlySweep
		}
		participantTask := ""
		if kind == agentcredential.ContextKindTask {
			participantTask = contextID
		}
		p.RunToken = &agentcredential.RunTokenClaims{
			JTI:                "run_token_nondoc_test",
			TenantID:           "tenant_test",
			AgentActorID:       "actor_agent_test",
			AgentID:            "agent_test",
			RunID:              "run_nondoc_1",
			ContextKind:        kind,
			ContextID:          contextID,
			ParticipantTaskID:  participantTask,
			PolicyMode:         policyMode,
			AssignmentRevision: 1,
		}
		auth.PolicyMode = policyMode
		auth.RunID = "run_nondoc_1"
	}
	return auth
}

func assertDocumentScopeForbiddenResponse(t *testing.T, rec *httptest.ResponseRecorder, forbiddenLeaks ...string) {
	t.Helper()
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status=%d want 403; body=%s", rec.Code, rec.Body.String())
	}
	var env teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode error envelope %q: %v", rec.Body.String(), err)
	}
	if env.Error.Code != teamhubagentapi.AgentApiErrorCodeForbidden {
		t.Fatalf("error.code=%q want %q; body=%s", env.Error.Code, teamhubagentapi.AgentApiErrorCodeForbidden, rec.Body.String())
	}
	if strings.TrimSpace(env.Error.RequestId) == "" {
		t.Fatalf("missing request_id in error envelope: %s", rec.Body.String())
	}
	bodyText := rec.Body.String()
	for _, leak := range forbiddenLeaks {
		if leak != "" && strings.Contains(bodyText, leak) {
			t.Fatalf("error body leaked %q: %s", leak, bodyText)
		}
	}
}

func TestDocumentRunTokenScope2682HandlersFailClosedBeforeDocumentService(t *testing.T) {
	t.Parallel()

	type handlerCase struct {
		name      string
		invoke    func(a *App, c *gin.Context, documentID string)
		spyCalls  func(s *spyAgentCLIDocuments) int32
		writeOnly bool
	}
	handlers := []handlerCase{
		{
			name: "upload_document_asset",
			invoke: func(a *App, c *gin.Context, documentID string) {
				c.Params = gin.Params{{Key: "documentId", Value: documentID}}
				c.Set(contractParamsKey, teamhubagentapi.PublicUploadAgentCLIDocumentAssetParams{
					Filename:    "diagram.png",
					OperationId: "op_asset_2682_1",
				})
				a.publicUploadAgentCLIDocumentAsset(c)
			},
			spyCalls:  func(s *spyAgentCLIDocuments) int32 { return s.createAssetCalls.Load() },
			writeOnly: true,
		},
		{
			name: "download_document_asset",
			invoke: func(a *App, c *gin.Context, documentID string) {
				c.Params = gin.Params{{Key: "documentId", Value: documentID}, {Key: "assetId", Value: "asset_1"}}
				a.publicDownloadAgentCLIDocumentAsset(c)
			},
			spyCalls: func(s *spyAgentCLIDocuments) int32 { return s.openAssetCalls.Load() },
		},
		{
			name: "download_cli_file",
			invoke: func(a *App, c *gin.Context, documentID string) {
				c.Params = gin.Params{{Key: "documentId", Value: documentID}}
				c.Set(contractParamsKey, teamhubagentapi.PublicDownloadAgentCLIFileParams{})
				a.publicDownloadAgentCLIFile(c)
			},
			spyCalls: func(s *spyAgentCLIDocuments) int32 { return s.downloadFileCalls.Load() },
		},
		{
			name: "replace_document_body",
			invoke: func(a *App, c *gin.Context, documentID string) {
				c.Params = gin.Params{{Key: "documentId", Value: documentID}}
				c.Set(contractParamsKey, teamhubagentapi.PublicReplaceAgentCLIDocumentBodyParams{
					BaseRevisionId: "rev_1",
					OperationId:    "op_replace_2682_1",
				})
				a.publicReplaceAgentCLIDocumentBody(c)
			},
			spyCalls:  func(s *spyAgentCLIDocuments) int32 { return s.replaceBodyCalls.Load() },
			writeOnly: true,
		},
	}

	denyCases := []struct {
		name     string
		auth     agentauth.Authorization
		targetID string
	}{
		{
			name:     "cross_document_run_token",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
			targetID: "doc_secondary",
		},
		{
			name:     "cross_document_run_token_without_auth_doc_id",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "", agentcredential.PolicyModeDefault),
			targetID: "doc_secondary",
		},
		{
			name:     "empty_context_id_fail_closed",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "", "", agentcredential.PolicyModeDefault),
			targetID: "doc_primary",
		},
		{
			name:     "whitespace_context_id_fail_closed",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "   ", "", agentcredential.PolicyModeDefault),
			targetID: "doc_primary",
		},
		{
			name:     "padded_context_id_fail_closed",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, " doc_primary ", "doc_primary", agentcredential.PolicyModeDefault),
			targetID: "doc_primary",
		},
		{
			name:     "uppercase_context_kind_cross_document",
			auth:     makeDocumentScopedRunAuth("DOCUMENT", "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
			targetID: "doc_secondary",
		},
		{
			name:     "whitespace_context_kind_cross_document",
			auth:     makeDocumentScopedRunAuth(" document ", "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
			targetID: "doc_secondary",
		},
		{
			name:     "whitespace_padded_target_document_id",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
			targetID: " doc_primary ",
		},
		{
			name:     "trailing_space_target_document_id",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
			targetID: "doc_primary ",
		},
		{
			name:     "empty_target_document_id",
			auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
			targetID: "",
		},
		{
			name: "legacy_document_context_cross_document",
			auth: agentauth.Authorization{
				Principal:  makeNonDocumentAuth("", "", false).Principal,
				Target:     agentauth.Target{Kind: agentcredential.ContextKindDocument, ID: "doc_primary"},
				DocumentID: "doc_primary",
				PolicyMode: agentcredential.PolicyModeDefault,
			},
			targetID: "doc_secondary",
		},
		{
			name: "legacy_document_context_empty_doc_id",
			auth: agentauth.Authorization{
				Principal:  makeNonDocumentAuth("", "", false).Principal,
				Target:     agentauth.Target{Kind: agentcredential.ContextKindDocument, ID: ""},
				DocumentID: "",
				PolicyMode: agentcredential.PolicyModeDefault,
			},
			targetID: "doc_primary",
		},
	}

	for _, h := range handlers {
		for _, dc := range denyCases {
			t.Run(h.name+"/deny/"+dc.name, func(t *testing.T) {
				t.Parallel()
				app, spy := newDocumentScopeTestApp(t, dc.auth)
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Set("request_id", "req_scope_deny")
				c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/files/test", strings.NewReader("not-valid-payload"))
				c.Request.Header.Set("Authorization", "Bearer th_run_synthetic_token")
				h.invoke(app, c, dc.targetID)

				assertDocumentScopeForbiddenResponse(t, rec, "doc_primary", "doc_secondary", "/home/")
				if spy.totalCalls() != 0 {
					t.Fatalf("%s called document service %d times on denied cross-document request, want 0", h.name, spy.totalCalls())
				}
			})
		}

		allowCases := []struct {
			name     string
			auth     agentauth.Authorization
			targetID string
		}{
			{
				name:     "same_document_run_token",
				auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
				targetID: "doc_primary",
			},
			{
				name:     "room_run_token",
				auth:     makeNonDocumentAuth(agentcredential.ContextKindRoom, "room_1", true),
				targetID: "doc_secondary",
			},
			{
				name:     "task_run_token",
				auth:     makeNonDocumentAuth(agentcredential.ContextKindTask, "task_1", true),
				targetID: "doc_secondary",
			},
			{
				name:     "legacy_unscoped_token",
				auth:     makeNonDocumentAuth("", "", false),
				targetID: "doc_secondary",
			},
			{
				name:     "legacy_room_token",
				auth:     makeNonDocumentAuth(agentcredential.ContextKindRoom, "room_1", false),
				targetID: "doc_secondary",
			},
		}
		if !h.writeOnly {
			allowCases = append(allowCases, struct {
				name     string
				auth     agentauth.Authorization
				targetID string
			}{
				name:     "look_around_sweep_run_token",
				auth:     makeNonDocumentAuth(agentcredential.ContextKindLookAround, "sweep_1", true),
				targetID: "doc_secondary",
			})
		}

		for _, ac := range allowCases {
			t.Run(h.name+"/allow/"+ac.name, func(t *testing.T) {
				t.Parallel()
				app, spy := newDocumentScopeTestApp(t, ac.auth)
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Set("request_id", "req_scope_allow")
				c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/files/test", strings.NewReader("<p>ok</p>"))
				c.Request.Header.Set("Authorization", "Bearer th_run_synthetic_token")
				h.invoke(app, c, ac.targetID)

				if rec.Code != http.StatusOK {
					t.Fatalf("%s %s status=%d want 200; body=%s", h.name, ac.name, rec.Code, rec.Body.String())
				}
				if got := h.spyCalls(spy); got != 1 {
					t.Fatalf("%s %s spy calls=%d want 1", h.name, ac.name, got)
				}
				if spy.lastDocumentID != ac.targetID {
					t.Fatalf("%s %s documentID=%q want %q", h.name, ac.name, spy.lastDocumentID, ac.targetID)
				}
			})
		}
	}
}

func TestDocumentRunTokenScope2682ListFilesConfinesToScopedDocument(t *testing.T) {
	t.Parallel()

	t.Run("document_scoped_filters_out_other_documents", func(t *testing.T) {
		t.Parallel()
		app, spy := newDocumentScopeTestApp(t, makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault))
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_list_doc")
		c.Set(contractParamsKey, teamhubagentapi.PublicListAgentCLIFilesParams{})
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/files", nil)
		c.Request.Header.Set("Authorization", "Bearer th_run_synthetic_token")
		app.publicListAgentCLIFiles(c)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d want 200; body=%s", rec.Code, rec.Body.String())
		}
		if spy.listFilesCalls.Load() != 1 {
			t.Fatalf("listFilesCalls=%d want 1", spy.listFilesCalls.Load())
		}
		var payload struct {
			Files []teamhubagentapi.AgentCLIFile `json:"files"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if len(payload.Files) != 1 || payload.Files[0].DocumentId != "doc_primary" {
			t.Fatalf("files=%+v want only doc_primary", payload.Files)
		}
	})

	t.Run("empty_context_id_denies_list_files_before_service", func(t *testing.T) {
		t.Parallel()
		app, spy := newDocumentScopeTestApp(t, makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "", "", agentcredential.PolicyModeDefault))
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_list_empty")
		c.Set(contractParamsKey, teamhubagentapi.PublicListAgentCLIFilesParams{})
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/files", nil)
		c.Request.Header.Set("Authorization", "Bearer th_run_synthetic_token")
		app.publicListAgentCLIFiles(c)

		assertDocumentScopeForbiddenResponse(t, rec, "doc_primary", "doc_secondary")
		if spy.listFilesCalls.Load() != 0 {
			t.Fatalf("listFilesCalls=%d want 0", spy.listFilesCalls.Load())
		}
	})

	t.Run("room_run_token_lists_all_visible_documents", func(t *testing.T) {
		t.Parallel()
		app, _ := newDocumentScopeTestApp(t, makeNonDocumentAuth(agentcredential.ContextKindRoom, "room_1", true))
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_list_room")
		c.Set(contractParamsKey, teamhubagentapi.PublicListAgentCLIFilesParams{})
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/files", nil)
		c.Request.Header.Set("Authorization", "Bearer th_run_synthetic_token")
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
		if len(payload.Files) != 2 {
			t.Fatalf("files=%+v want 2 files for room token", payload.Files)
		}
	})
}

func TestDocumentRunTokenScope2682MiddlewareChokePointAcrossRoutes(t *testing.T) {
	t.Parallel()

	signingKey := []byte("synthetic-signing-key-32-bytes!!")
	now := time.Now().UTC()
	docToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_mw_doc_1",
		TenantID:           "tenant_test",
		AgentActorID:       "actor_agent_test",
		AgentID:            "agent_test",
		RunID:              "run_mw_doc_1",
		ContextKind:        agentcredential.ContextKindDocument,
		ContextID:          "doc_primary",
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatalf("SignRunToken doc: %v", err)
	}
	roomToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_mw_room_1",
		TenantID:           "tenant_test",
		AgentActorID:       "actor_agent_test",
		AgentID:            "agent_test",
		RunID:              "run_mw_room_1",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          "room_1",
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatalf("SignRunToken room: %v", err)
	}

	var authCalls atomic.Int32
	docAuth := makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault)
	roomAuth := makeNonDocumentAuth(agentcredential.ContextKindRoom, "room_1", true)

	app, spy := newDocumentScopeTestApp(t, docAuth)
	app.signingKey = signingKey
	app.agentAuth = &fakeMcpContextService{
		authorize: func(_ context.Context, token string, _ string) (agentauth.Authorization, error) {
			authCalls.Add(1)
			if token == roomToken {
				return roomAuth, nil
			}
			return docAuth, nil
		},
	}

	var futureHandlerCalls atomic.Int32
	router := newAgentAPITargetRouter()
	router.POST("/api/agent/v1/files/:documentId/assets", func(c *gin.Context) {
		c.Set(contractParamsKey, teamhubagentapi.PublicUploadAgentCLIDocumentAssetParams{
			Filename: "diagram.png", OperationId: "op_mw_asset_1",
		})
	}, app.agentAPITarget, app.publicUploadAgentCLIDocumentAsset)
	router.GET("/api/agent/v1/files/:documentId/assets/:assetId/content", app.agentAPITarget, app.publicDownloadAgentCLIDocumentAsset)
	router.GET("/api/agent/v1/files/:documentId/content", func(c *gin.Context) {
		c.Set(contractParamsKey, teamhubagentapi.PublicDownloadAgentCLIFileParams{})
	}, app.agentAPITarget, app.publicDownloadAgentCLIFile)
	router.POST("/api/agent/v1/files/:documentId/body", func(c *gin.Context) {
		c.Set(contractParamsKey, teamhubagentapi.PublicReplaceAgentCLIDocumentBodyParams{
			BaseRevisionId: "rev_1", OperationId: "op_mw_body_1",
		})
	}, app.agentAPITarget, app.publicReplaceAgentCLIDocumentBody)
	router.GET("/api/agent/v1/future-docs/:documentId/export", app.agentAPITarget, func(c *gin.Context) {
		futureHandlerCalls.Add(1)
		c.Status(http.StatusOK)
	})

	crossDocURLs := []struct {
		name   string
		method string
		url    string
	}{
		{"upload_asset_cross_doc", http.MethodPost, "/api/agent/v1/files/doc_secondary/assets"},
		{"download_asset_cross_doc", http.MethodGet, "/api/agent/v1/files/doc_secondary/assets/asset_1/content"},
		{"download_file_cross_doc", http.MethodGet, "/api/agent/v1/files/doc_secondary/content"},
		{"replace_body_cross_doc", http.MethodPost, "/api/agent/v1/files/doc_secondary/body"},
		{"future_doc_route_cross_doc", http.MethodGet, "/api/agent/v1/future-docs/doc_secondary/export"},
		{"encoded_leading_trailing_space", http.MethodGet, "/api/agent/v1/files/%20doc_primary%20/content"},
		{"encoded_trailing_space", http.MethodGet, "/api/agent/v1/files/doc_primary%20/content"},
		{"encoded_secondary_id", http.MethodGet, "/api/agent/v1/files/doc%5Fsecondary/content"},
		{"encoded_double_slash_token", http.MethodGet, "/api/agent/v1/files/doc_primary%252F..%252Fdoc_secondary/content"},
	}

	for _, tc := range crossDocURLs {
		t.Run("deny/"+tc.name, func(t *testing.T) {
			beforeAuth := authCalls.Load()
			beforeSpy := spy.totalCalls()
			beforeFuture := futureHandlerCalls.Load()
			body := &countingReadCloser{r: strings.NewReader("payload-must-not-be-read")}
			req := httptest.NewRequest(tc.method, tc.url, body)
			req.Header.Set("Authorization", "Bearer "+docToken)
			// Spoofed room headers must never bypass signed document scope.
			req.Header.Set("X-TeamHub-Context-Kind", "room")
			req.Header.Set("X-TeamHub-Context-Id", "room_1")
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			assertDocumentScopeForbiddenResponse(t, rec, "doc_primary", "doc_secondary")
			if body.n.Load() != 0 {
				t.Fatalf("%s read %d body bytes before rejecting cross-document request", tc.name, body.n.Load())
			}
			if authCalls.Load() != beforeAuth {
				t.Fatalf("%s invoked agentAuth after middleware rejection", tc.name)
			}
			if spy.totalCalls() != beforeSpy {
				t.Fatalf("%s invoked documents service after middleware rejection", tc.name)
			}
			if futureHandlerCalls.Load() != beforeFuture {
				t.Fatalf("%s reached future document handler", tc.name)
			}
		})
	}

	sameDocURLs := []struct {
		name   string
		method string
		url    string
		token  string
	}{
		{"doc_token_upload_same_doc", http.MethodPost, "/api/agent/v1/files/doc_primary/assets", docToken},
		{"doc_token_download_asset_same_doc", http.MethodGet, "/api/agent/v1/files/doc_primary/assets/asset_1/content", docToken},
		{"doc_token_download_file_same_doc", http.MethodGet, "/api/agent/v1/files/doc_primary/content", docToken},
		{"doc_token_replace_body_same_doc", http.MethodPost, "/api/agent/v1/files/doc_primary/body", docToken},
		{"doc_token_future_same_doc", http.MethodGet, "/api/agent/v1/future-docs/doc_primary/export", docToken},
		{"room_token_upload_secondary", http.MethodPost, "/api/agent/v1/files/doc_secondary/assets", roomToken},
		{"room_token_download_asset_secondary", http.MethodGet, "/api/agent/v1/files/doc_secondary/assets/asset_1/content", roomToken},
		{"room_token_download_file_secondary", http.MethodGet, "/api/agent/v1/files/doc_secondary/content", roomToken},
		{"room_token_replace_body_secondary", http.MethodPost, "/api/agent/v1/files/doc_secondary/body", roomToken},
	}

	for _, tc := range sameDocURLs {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.url, strings.NewReader("<p>ok</p>"))
			req.Header.Set("Authorization", "Bearer "+tc.token)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s status=%d want 200; body=%s", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestDocumentRunTokenScope2682SiblingSemanticAndCommentRoutes(t *testing.T) {
	t.Parallel()

	t.Run("semantic_tool_blocks_cross_document_and_empty_context_id", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name     string
			auth     agentauth.Authorization
			targetID string
			wantCode int
			wantCall int32
		}{
			{
				name:     "cross_doc_denied",
				auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
				targetID: "doc_secondary",
				wantCode: http.StatusForbidden,
				wantCall: 0,
			},
			{
				name:     "empty_context_id_denied",
				auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "", "", agentcredential.PolicyModeDefault),
				targetID: "doc_primary",
				wantCode: http.StatusForbidden,
				wantCall: 0,
			},
			{
				name:     "uppercase_kind_cross_doc_denied",
				auth:     makeDocumentScopedRunAuth("DOCUMENT", "doc_primary", "", agentcredential.PolicyModeDefault),
				targetID: "doc_secondary",
				wantCode: http.StatusForbidden,
				wantCall: 0,
			},
			{
				name:     "same_doc_allowed",
				auth:     makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault),
				targetID: "doc_primary",
				wantCode: http.StatusOK,
				wantCall: 1,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				mutator := &spySemanticMutator{}
				tool := agentdocument.NewSemanticTool(&fakeMcpContextService{
					authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
						return tc.auth, nil
					},
				}, mutator)
				app := &App{agentDocumentSemanticMutations: tool}
				body := validAgentDocumentSemanticBody()
				body["document_id"] = tc.targetID
				rec := performAgentDocumentSemanticRequest(t, app, body)
				if rec.Code != tc.wantCode {
					t.Fatalf("status=%d want %d; body=%s", rec.Code, tc.wantCode, rec.Body.String())
				}
				if mutator.calls.Load() != tc.wantCall {
					t.Fatalf("mutator calls=%d want %d", mutator.calls.Load(), tc.wantCall)
				}
			})
		}
	})

	t.Run("comment_routes_block_cross_document_thread_and_empty_context_id", func(t *testing.T) {
		t.Parallel()
		backend := &spyCommentBackend{
			threads: map[string]document.Thread{
				"thread_primary": {
					ID:           "thread_primary",
					DocumentID:   "doc_primary",
					AnchorStatus: "attached",
				},
				"thread_secondary": {
					ID:           "thread_secondary",
					DocumentID:   "doc_secondary",
					AnchorStatus: "attached",
				},
			},
		}
		auth := makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary", agentcredential.PolicyModeDefault)
		tool := agentdocument.NewCommentTool(&fakeMcpContextService{
			authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
				return auth, nil
			},
		}, backend, backend)
		app := &App{agentDocumentComments: tool}

		router := newAgentAPITargetRouter()
		router.POST("/api/agent/v1/document-comments/thread", app.getAgentDocumentCommentThread)
		router.POST("/api/agent/v1/document-comments/replies", app.replyAgentDocumentComment)
		router.POST("/api/agent/v1/document-comments/text-replacements", app.replaceAgentDocumentCommentText)

		post := func(path string, payload map[string]any) *httptest.ResponseRecorder {
			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
			req.Header.Set("Authorization", "Bearer th_run_synthetic_token")
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			return rec
		}

		// Cross-document thread must be denied across all three comment routes.
		if rec := post("/api/agent/v1/document-comments/thread", map[string]any{"thread_id": "thread_secondary"}); rec.Code != http.StatusForbidden {
			t.Fatalf("cross-doc thread read status=%d want 403; body=%s", rec.Code, rec.Body.String())
		}
		if rec := post("/api/agent/v1/document-comments/replies", map[string]any{
			"thread_id":     "thread_secondary",
			"invocation_id": "agent-invocation-sha256:" + strings.Repeat("d", 64),
			"segments":      []map[string]any{{"type": "text", "content": "hello"}},
		}); rec.Code != http.StatusForbidden {
			t.Fatalf("cross-doc reply status=%d want 403; body=%s", rec.Code, rec.Body.String())
		}
		if rec := post("/api/agent/v1/document-comments/text-replacements", map[string]any{
			"thread_id":     "thread_secondary",
			"replace_str":   "hijack",
			"invocation_id": "agent-invocation-sha256:" + strings.Repeat("e", 64),
		}); rec.Code != http.StatusForbidden {
			t.Fatalf("cross-doc text replacement status=%d want 403; body=%s", rec.Code, rec.Body.String())
		}
		if backend.replyCalls.Load() != 0 || backend.replaceCalls.Load() != 0 {
			t.Fatalf("cross-doc comment writes ran: reply=%d replace=%d", backend.replyCalls.Load(), backend.replaceCalls.Load())
		}

		// Same-document thread succeeds for thread read and reply.
		if rec := post("/api/agent/v1/document-comments/thread", map[string]any{"thread_id": "thread_primary"}); rec.Code != http.StatusOK {
			t.Fatalf("same-doc thread read status=%d want 200; body=%s", rec.Code, rec.Body.String())
		}
		if rec := post("/api/agent/v1/document-comments/replies", map[string]any{
			"thread_id":     "thread_primary",
			"invocation_id": "agent-invocation-sha256:" + strings.Repeat("f", 64),
			"segments":      []map[string]any{{"type": "text", "content": "same doc"}},
		}); rec.Code != http.StatusOK {
			t.Fatalf("same-doc reply status=%d want 200; body=%s", rec.Code, rec.Body.String())
		}

		// Empty, whitespace, or padded ContextID (and legacy empty DocumentID) must fail closed
		// with 403 before touching GetThreadForAgent, ReplyForAgent, or ApplyCommentTextReplacement.
		malformedAuths := []struct {
			name string
			auth agentauth.Authorization
		}{
			{"empty_context_id", makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "", "", agentcredential.PolicyModeDefault)},
			{"whitespace_context_id", makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, "   ", "", agentcredential.PolicyModeDefault)},
			{"padded_context_id", makeDocumentScopedRunAuth(agentcredential.ContextKindDocument, " doc_primary ", "doc_primary", agentcredential.PolicyModeDefault)},
			{
				name: "legacy_empty_document_id",
				auth: agentauth.Authorization{
					Principal:  makeNonDocumentAuth("", "", false).Principal,
					Target:     agentauth.Target{Kind: agentcredential.ContextKindDocument, ID: ""},
					DocumentID: "",
					PolicyMode: agentcredential.PolicyModeDefault,
				},
			},
		}
		for _, mc := range malformedAuths {
			t.Run("malformed/"+mc.name, func(t *testing.T) {
				t.Parallel()
				malformedBackend := &spyCommentBackend{threads: backend.threads}
				malformedTool := agentdocument.NewCommentTool(&fakeMcpContextService{
					authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
						return mc.auth, nil
					},
				}, malformedBackend, malformedBackend)
				malformedApp := &App{agentDocumentComments: malformedTool}
				malformedRouter := newAgentAPITargetRouter()
				malformedRouter.POST("/api/agent/v1/document-comments/thread", malformedApp.getAgentDocumentCommentThread)
				malformedRouter.POST("/api/agent/v1/document-comments/replies", malformedApp.replyAgentDocumentComment)
				malformedRouter.POST("/api/agent/v1/document-comments/text-replacements", malformedApp.replaceAgentDocumentCommentText)

				postMalformed := func(path string, payload map[string]any) *httptest.ResponseRecorder {
					raw, err := json.Marshal(payload)
					if err != nil {
						t.Fatal(err)
					}
					req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
					req.Header.Set("Authorization", "Bearer th_run_synthetic_token")
					req.Header.Set("Content-Type", "application/json")
					rec := httptest.NewRecorder()
					malformedRouter.ServeHTTP(rec, req)
					return rec
				}

				if rec := postMalformed("/api/agent/v1/document-comments/thread", map[string]any{"thread_id": "thread_primary"}); rec.Code != http.StatusForbidden {
					t.Fatalf("malformed thread read status=%d want 403; body=%s", rec.Code, rec.Body.String())
				}
				if rec := postMalformed("/api/agent/v1/document-comments/replies", map[string]any{
					"thread_id":     "thread_primary",
					"invocation_id": "agent-invocation-sha256:" + strings.Repeat("1", 64),
					"segments":      []map[string]any{{"type": "text", "content": "denied"}},
				}); rec.Code != http.StatusForbidden {
					t.Fatalf("malformed reply status=%d want 403; body=%s", rec.Code, rec.Body.String())
				}
				if rec := postMalformed("/api/agent/v1/document-comments/text-replacements", map[string]any{
					"thread_id":     "thread_primary",
					"replace_str":   "denied",
					"invocation_id": "agent-invocation-sha256:" + strings.Repeat("2", 64),
				}); rec.Code != http.StatusForbidden {
					t.Fatalf("malformed text replacement status=%d want 403; body=%s", rec.Code, rec.Body.String())
				}
				if malformedBackend.getCalls.Load() != 0 || malformedBackend.replyCalls.Load() != 0 || malformedBackend.replaceCalls.Load() != 0 {
					t.Fatalf("malformed document scope reached comment backend: get=%d reply=%d replace=%d",
						malformedBackend.getCalls.Load(), malformedBackend.replyCalls.Load(), malformedBackend.replaceCalls.Load())
				}
			})
		}
	})
}
