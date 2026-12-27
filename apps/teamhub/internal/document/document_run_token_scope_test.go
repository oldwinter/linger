package document

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestDocumentServiceMethodsFailClosedOnCrossDocumentRunToken(t *testing.T) {
	t.Parallel()

	makePrincipal := func(kind, contextID string) agentcredential.Principal {
		return agentcredential.Principal{
			CredentialID:   "run_token_doc_scope",
			TenantID:       "tenant_1",
			AgentActorID:   "actor_agent_1",
			AgentID:        "agent_1",
			AgentType:      "anotherme",
			PlacementBound: true,
			RunToken: &agentcredential.RunTokenClaims{
				JTI:                "run_token_doc_scope",
				TenantID:           "tenant_1",
				AgentActorID:       "actor_agent_1",
				AgentID:            "agent_1",
				RunID:              "run_1",
				ContextKind:        kind,
				ContextID:          contextID,
				PolicyMode:         agentcredential.PolicyModeDefault,
				AssignmentRevision: 1,
			},
		}
	}

	svc := &Service{}
	crossDocCases := []struct {
		name      string
		principal agentcredential.Principal
		targetID  string
	}{
		{"cross_document", makePrincipal(agentcredential.ContextKindDocument, "doc_primary"), "doc_secondary"},
		{"empty_context_id", makePrincipal(agentcredential.ContextKindDocument, ""), "doc_primary"},
		{"whitespace_context_id", makePrincipal(agentcredential.ContextKindDocument, "   "), "doc_primary"},
		{"uppercase_kind_cross_document", makePrincipal("DOCUMENT", "doc_primary"), "doc_secondary"},
		{"padded_target_document_id", makePrincipal(agentcredential.ContextKindDocument, "doc_primary"), " doc_primary "},
	}

	for _, tc := range crossDocCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := agentcredential.WithPrincipal(context.Background(), tc.principal)

			if _, err := svc.CreateAgentAsset(ctx, CreateAgentAssetInput{
				TenantID:    "tenant_1",
				AgentID:     "agent_1",
				DocumentID:  tc.targetID,
				Filename:    "image.png",
				OperationID: "op_asset_scope_1",
				Contents:    strings.NewReader("not-even-read"),
			}); !errors.Is(err, ErrNotFound) {
				t.Errorf("CreateAgentAsset err=%v want ErrNotFound", err)
			}

			if _, err := svc.OpenAgentAssetContent(ctx, "tenant_1", "agent_1", tc.targetID, "asset_1"); !errors.Is(err, ErrNotFound) {
				t.Errorf("OpenAgentAssetContent err=%v want ErrNotFound", err)
			}

			if _, err := svc.DownloadAgentFileConditional(ctx, "tenant_1", "agent_1", tc.targetID, "markdown", ""); !errors.Is(err, ErrNotFound) {
				t.Errorf("DownloadAgentFileConditional err=%v want ErrNotFound", err)
			}

			pCopy := tc.principal
			if _, err := svc.ReplaceAgentDocumentBody(ctx, ReplaceAgentDocumentBodyInput{
				Principal:      &pCopy,
				DocumentID:     tc.targetID,
				BaseRevisionID: "rev_1",
				OperationID:    "op_replace_scope_1",
				Format:         "html",
				Content:        strings.NewReader("<p>body</p>"),
			}); !errors.Is(err, ErrNotFound) {
				t.Errorf("ReplaceAgentDocumentBody err=%v want ErrNotFound", err)
			}

			if principalSemanticScopeAllowed(&pCopy, tc.targetID) {
				t.Errorf("principalSemanticScopeAllowed unexpectedly allowed %q", tc.targetID)
			}
		})
	}

	t.Run("list_agent_files_empty_context_id_fails_closed", func(t *testing.T) {
		t.Parallel()
		for _, badID := range []string{"", "   ", " doc_primary "} {
			ctx := agentcredential.WithPrincipal(context.Background(), makePrincipal(agentcredential.ContextKindDocument, badID))
			if _, err := svc.ListAgentFiles(ctx, "tenant_1", "agent_1", "", 50, false); !errors.Is(err, ErrForbidden) {
				t.Errorf("ListAgentFiles(contextID=%q) err=%v want ErrForbidden", badID, err)
			}
			if _, err := svc.ListAgentFilesWithInput(ctx, ListAgentFilesInput{
				TenantID:         "tenant_1",
				AgentID:          "agent_1",
				Limit:            50,
				ScopedDocumentID: "doc_primary",
			}); !errors.Is(err, ErrForbidden) {
				t.Errorf("ListAgentFilesWithInput(contextID=%q) err=%v want ErrForbidden", badID, err)
			}
		}
	})

	t.Run("list_agent_files_with_input_scope_resolution_and_conflict_checks", func(t *testing.T) {
		t.Parallel()

		// Conflicting ScopedDocumentID vs Principal document Run Token scope fails closed.
		docCtx := agentcredential.WithPrincipal(context.Background(), makePrincipal(agentcredential.ContextKindDocument, "doc_primary"))
		if _, err := svc.ListAgentFilesWithInput(docCtx, ListAgentFilesInput{
			TenantID:         "tenant_1",
			AgentID:          "agent_1",
			Limit:            1,
			ScopedDocumentID: "doc_secondary",
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("conflicting ScopedDocumentID err=%v want ErrForbidden", err)
		}

		// Whitespace-only or whitespace-padded ScopedDocumentID fails closed even for legacy credentials.
		legacyPrincipal := agentcredential.Principal{
			CredentialID: "agent_cred_legacy",
			TenantID:     "tenant_1",
			AgentActorID: "actor_agent_1",
			AgentID:      "agent_1",
			AgentType:    "anotherme",
		}
		legacyCtx := agentcredential.WithPrincipal(context.Background(), legacyPrincipal)
		for _, badScoped := range []string{"   ", " doc_zeta", "doc_zeta "} {
			if _, err := svc.ListAgentFilesWithInput(legacyCtx, ListAgentFilesInput{
				TenantID:         "tenant_1",
				AgentID:          "agent_1",
				Limit:            1,
				ScopedDocumentID: badScoped,
			}); !errors.Is(err, ErrForbidden) {
				t.Errorf("bad ScopedDocumentID %q err=%v want ErrForbidden", badScoped, err)
			}
		}

		// Valid legacy document-context ScopedDocumentID resolves to the exact ID for SQL narrowing.
		if got, err := resolveScopedListDocumentID(legacyCtx, "doc_zeta"); err != nil || got != "doc_zeta" {
			t.Fatalf("resolveScopedListDocumentID(legacy, doc_zeta) = (%q, %v), want (doc_zeta, nil)", got, err)
		}
		// Matching Run Token and input ScopedDocumentID resolve cleanly.
		if got, err := resolveScopedListDocumentID(docCtx, "doc_primary"); err != nil || got != "doc_primary" {
			t.Fatalf("resolveScopedListDocumentID(run_token, doc_primary) = (%q, %v), want (doc_primary, nil)", got, err)
		}
		// Unscoped credential with empty ScopedDocumentID stays unscoped.
		if got, err := resolveScopedListDocumentID(legacyCtx, ""); err != nil || got != "" {
			t.Fatalf("resolveScopedListDocumentID(unscoped) = (%q, %v), want (\"\", nil)", got, err)
		}
	})
}
