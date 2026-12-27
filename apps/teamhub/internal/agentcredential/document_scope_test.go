package agentcredential

import "testing"

func TestRunTokenDocumentScopeHelpers(t *testing.T) {
	t.Parallel()

	docClaims := RunTokenClaims{
		ContextKind: ContextKindDocument,
		ContextID:   "doc_primary",
	}
	if !docClaims.IsDocumentScoped() || docClaims.ScopedDocumentID() != "doc_primary" {
		t.Fatalf("unexpected doc scope: scoped=%v id=%q", docClaims.IsDocumentScoped(), docClaims.ScopedDocumentID())
	}
	if !docClaims.AllowsDocumentTarget("doc_primary") {
		t.Fatal("matching document target denied")
	}
	for _, target := range []string{"", " ", "doc_secondary", " doc_primary", "doc_primary "} {
		if docClaims.AllowsDocumentTarget(target) {
			t.Errorf("target %q unexpectedly allowed", target)
		}
	}

	// Normalized case/whitespace ContextKind remains document-scoped.
	upperClaims := RunTokenClaims{ContextKind: " DOCUMENT ", ContextID: "doc_primary"}
	if !upperClaims.IsDocumentScoped() || !upperClaims.AllowsDocumentTarget("doc_primary") || upperClaims.AllowsDocumentTarget("doc_secondary") {
		t.Fatal("normalized document ContextKind failed")
	}

	// Empty or whitespace-padded ContextID fails closed.
	for _, badID := range []string{"", "   ", " doc_primary", "doc_primary "} {
		c := RunTokenClaims{ContextKind: ContextKindDocument, ContextID: badID}
		if c.ScopedDocumentID() != "" || c.AllowsDocumentTarget("doc_primary") || c.AllowsDocumentTarget(badID) {
			t.Errorf("malformed ContextID %q unexpectedly allowed", badID)
		}
	}

	// Non-document Run Tokens and durable credentials stay unscoped.
	for _, kind := range []string{ContextKindRoom, ContextKindTask, ContextKindLookAround} {
		c := RunTokenClaims{ContextKind: kind, ContextID: "ctx_1"}
		if c.IsDocumentScoped() || c.ScopedDocumentID() != "" || !c.AllowsDocumentTarget("doc_secondary") {
			t.Errorf("non-document kind %q failed", kind)
		}
	}
	durable := Principal{CredentialID: "cred_1", TenantID: "t", AgentActorID: "a", AgentID: "m"}
	if durable.IsDocumentScopedRunToken() || durable.ScopedDocumentID() != "" || !durable.AllowsDocumentTarget("doc_secondary") {
		t.Fatal("durable principal should not be document-scoped")
	}
	docPrincipal := Principal{RunToken: &docClaims}
	if !docPrincipal.IsDocumentScopedRunToken() || docPrincipal.ScopedDocumentID() != "doc_primary" ||
		!docPrincipal.AllowsDocumentTarget("doc_primary") || docPrincipal.AllowsDocumentTarget("doc_secondary") {
		t.Fatal("document-scoped principal checks failed")
	}
}
