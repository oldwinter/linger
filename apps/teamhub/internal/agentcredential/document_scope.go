package agentcredential

import "strings"

// IsDocumentScoped reports whether the Run Token is bound to a Document Context.
func (c RunTokenClaims) IsDocumentScoped() bool {
	return strings.EqualFold(strings.TrimSpace(c.ContextKind), ContextKindDocument)
}

// ScopedDocumentID returns the exact Document identifier bound by a
// document-scoped Run Token, or "" when the token is not document-scoped or
// carries an empty or whitespace-padded ContextID.
func (c RunTokenClaims) ScopedDocumentID() string {
	if !c.IsDocumentScoped() {
		return ""
	}
	trimmed := strings.TrimSpace(c.ContextID)
	if trimmed == "" || trimmed != c.ContextID {
		return ""
	}
	return trimmed
}

// AllowsDocumentTarget reports whether the Run Token may access documentID.
// Non-document Run Tokens return true; document-scoped Run Tokens fail closed
// unless ContextID is non-empty, has no surrounding whitespace, and equals
// documentID exactly.
func (c RunTokenClaims) AllowsDocumentTarget(documentID string) bool {
	if !c.IsDocumentScoped() {
		return true
	}
	scopedID := c.ScopedDocumentID()
	if scopedID == "" {
		return false
	}
	if documentID == "" || strings.TrimSpace(documentID) != documentID {
		return false
	}
	return documentID == scopedID
}

// IsDocumentScopedRunToken reports whether the Principal authenticated with a
// document-scoped th_run_* Run Token.
func (p Principal) IsDocumentScopedRunToken() bool {
	return p.RunToken != nil && p.RunToken.IsDocumentScoped()
}

// ScopedDocumentID returns the exact bound Document identifier for a
// document-scoped Run Token, or "" otherwise.
func (p Principal) ScopedDocumentID() string {
	if p.RunToken == nil {
		return ""
	}
	return p.RunToken.ScopedDocumentID()
}

// AllowsDocumentTarget reports whether the Principal's Run Token scope allows
// accessing documentID. Durable credentials and non-document Run Tokens return
// true; document-scoped Run Tokens fail closed unless ContextID is valid and
// equals documentID exactly.
func (p Principal) AllowsDocumentTarget(documentID string) bool {
	if p.RunToken == nil {
		return true
	}
	return p.RunToken.AllowsDocumentTarget(documentID)
}
