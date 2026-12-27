package agentauth

import (
	"context"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestDocumentScopeAndAllowsDocumentTarget(t *testing.T) {
	t.Parallel()

	basePrincipal := func() *agentcredential.Principal {
		return &agentcredential.Principal{
			CredentialID: "run_token_1",
			TenantID:     "tenant_1",
			AgentActorID: "actor_1",
			AgentID:      "agent_1",
			AgentType:    "anotherme",
		}
	}

	docRunAuth := func(kind, contextID, authDocID string) Authorization {
		p := basePrincipal()
		p.RunToken = &agentcredential.RunTokenClaims{
			JTI:                "run_token_1",
			TenantID:           "tenant_1",
			AgentActorID:       "actor_1",
			AgentID:            "agent_1",
			RunID:              "run_1",
			ContextKind:        kind,
			ContextID:          contextID,
			PolicyMode:         agentcredential.PolicyModeDefault,
			AssignmentRevision: 1,
		}
		return Authorization{
			Principal:  p,
			Target:     Target{Kind: kind, ID: contextID},
			DocumentID: authDocID,
			PolicyMode: agentcredential.PolicyModeDefault,
		}
	}

	t.Run("nil principal fails closed", func(t *testing.T) {
		t.Parallel()
		_, scoped, err := DocumentScope(Authorization{})
		if !scoped || !errors.Is(err, ErrDocumentScopeForbidden) || !errors.Is(err, ErrForbidden) {
			t.Fatalf("DocumentScope(nil) = scoped=%v err=%v", scoped, err)
		}
		if AllowsDocumentTarget(Authorization{}, "doc_primary") {
			t.Fatal("nil principal allowed document target")
		}
	})

	t.Run("non-document authorizations stay unscoped", func(t *testing.T) {
		t.Parallel()
		for name, auth := range map[string]Authorization{
			"legacy_unscoped": {Principal: basePrincipal()},
			"legacy_room":     {Principal: basePrincipal(), Target: Target{Kind: "room", ID: "room_1"}, RoomID: "room_1"},
			"room_run_token":  docRunAuth(agentcredential.ContextKindRoom, "room_1", ""),
			"task_run_token":  docRunAuth(agentcredential.ContextKindTask, "task_1", ""),
			"look_around":     docRunAuth(agentcredential.ContextKindLookAround, "sweep_1", ""),
		} {
			docID, scoped, err := DocumentScope(auth)
			if err != nil || scoped || docID != "" {
				t.Errorf("%s: DocumentScope = (%q, %v, %v), want (\"\", false, nil)", name, docID, scoped, err)
			}
			if !AllowsDocumentTarget(auth, "doc_secondary") {
				t.Errorf("%s: AllowsDocumentTarget unexpectedly denied", name)
			}
		}
	})

	t.Run("document-scoped run tokens enforce exact match and fail closed on empty or malformed scope", func(t *testing.T) {
		t.Parallel()
		valid := docRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_primary")
		docID, scoped, err := DocumentScope(valid)
		if err != nil || !scoped || docID != "doc_primary" {
			t.Fatalf("valid doc scope = (%q, %v, %v)", docID, scoped, err)
		}
		if !AllowsDocumentTarget(valid, "doc_primary") {
			t.Fatal("matching document target denied")
		}
		for _, badTarget := range []string{"", " ", "doc_secondary", " doc_primary", "doc_primary ", "doc_primary\t"} {
			if AllowsDocumentTarget(valid, badTarget) {
				t.Errorf("mismatched or malformed target %q unexpectedly allowed", badTarget)
			}
		}

		// Normalized ContextKind casing/whitespace still enforces document scope.
		upper := docRunAuth(" DOCUMENT ", "doc_primary", "")
		if !AllowsDocumentTarget(upper, "doc_primary") || AllowsDocumentTarget(upper, "doc_secondary") {
			t.Fatal("normalized document ContextKind failed enforcement")
		}

		// Empty, whitespace, padded, or conflicting ContextID / DocumentID fail closed.
		for name, auth := range map[string]Authorization{
			"empty_context_id":      docRunAuth(agentcredential.ContextKindDocument, "", ""),
			"whitespace_context_id": docRunAuth(agentcredential.ContextKindDocument, "   ", ""),
			"padded_context_id":     docRunAuth(agentcredential.ContextKindDocument, " doc_primary ", "doc_primary"),
			"conflicting_doc_id":    docRunAuth(agentcredential.ContextKindDocument, "doc_primary", "doc_secondary"),
			"legacy_empty_doc_id":   {Principal: basePrincipal(), Target: Target{Kind: "document", ID: ""}},
			"legacy_padded_doc_id":  {Principal: basePrincipal(), Target: Target{Kind: "document", ID: "doc_primary"}, DocumentID: " doc_primary "},
		} {
			_, scoped, err := DocumentScope(auth)
			if !scoped || !errors.Is(err, ErrDocumentScopeForbidden) {
				t.Errorf("%s: DocumentScope = (scoped=%v, err=%v), want (true, ErrDocumentScopeForbidden)", name, scoped, err)
			}
			if AllowsDocumentTarget(auth, "doc_primary") {
				t.Errorf("%s: AllowsDocumentTarget unexpectedly allowed doc_primary", name)
			}
		}
	})

	t.Run("requested document id context round trip", func(t *testing.T) {
		t.Parallel()
		if got, ok := RequestedDocumentIDFromContext(context.Background()); ok || got != "" {
			t.Fatalf("empty context returned (%q, %v)", got, ok)
		}
		ctx := WithRequestedDocumentID(context.Background(), "doc_secondary")
		if got, ok := RequestedDocumentIDFromContext(ctx); !ok || got != "doc_secondary" {
			t.Fatalf("context returned (%q, %v), want (doc_secondary, true)", got, ok)
		}
		emptyCtx := WithRequestedDocumentID(context.Background(), "")
		if got, ok := RequestedDocumentIDFromContext(emptyCtx); !ok || got != "" {
			t.Fatalf("empty documentId context returned (%q, %v), want (\"\", true)", got, ok)
		}
	})
}
