package agentauth

import (
	"context"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

// ErrDocumentScopeForbidden reports a request targeting a Document outside a
// document-scoped Run Token or Document Context authorization.
var ErrDocumentScopeForbidden = fmt.Errorf("%w outside the Run Token Document scope", ErrForbidden)

type requestedDocumentIDKey struct{}

type requestedDocumentID struct {
	id      string
	present bool
}

// WithRequestedDocumentID records the route-level :documentId target on ctx so
// authorization fails closed for document-scoped credentials targeting another
// Document.
func WithRequestedDocumentID(ctx context.Context, documentID string) context.Context {
	return context.WithValue(ctx, requestedDocumentIDKey{}, requestedDocumentID{
		id:      documentID,
		present: true,
	})
}

// RequestedDocumentIDFromContext returns the route-level :documentId recorded
// by WithRequestedDocumentID and whether one was present on the route.
func RequestedDocumentIDFromContext(ctx context.Context) (string, bool) {
	value, ok := ctx.Value(requestedDocumentIDKey{}).(requestedDocumentID)
	if !ok || !value.present {
		return "", false
	}
	return value.id, true
}

// DocumentScope returns the single Document ID an Authorization is confined to
// when operating in a Document Context or under a document-scoped th_run_* Run
// Token. It returns ("", false, nil) when the Authorization is not confined to
// a single Document, and ("", true, ErrDocumentScopeForbidden) when a
// document-scoped Authorization carries an empty, whitespace-padded, or
// conflicting Document identifier.
func DocumentScope(authority Authorization) (documentID string, scoped bool, err error) {
	if authority.Principal == nil {
		return "", true, ErrDocumentScopeForbidden
	}

	var runScopedID string
	runScoped := false
	if authority.Principal.RunToken != nil && authority.Principal.RunToken.IsDocumentScoped() {
		runScoped = true
		runScopedID = authority.Principal.RunToken.ScopedDocumentID()
		if runScopedID == "" {
			return "", true, ErrDocumentScopeForbidden
		}
	}

	targetDocScoped := strings.EqualFold(strings.TrimSpace(authority.Target.Kind), agentcredential.ContextKindDocument)
	authDocID := authority.DocumentID
	if !runScoped && !targetDocScoped && authDocID == "" {
		return "", false, nil
	}
	if authDocID != "" {
		trimmed := strings.TrimSpace(authDocID)
		if trimmed == "" || trimmed != authDocID {
			return "", true, ErrDocumentScopeForbidden
		}
		if runScoped && trimmed != runScopedID {
			return "", true, ErrDocumentScopeForbidden
		}
		documentID = trimmed
	}
	if runScoped && documentID == "" {
		documentID = runScopedID
	}
	if documentID == "" {
		return "", true, ErrDocumentScopeForbidden
	}
	return documentID, true, nil
}

// AllowsDocumentTarget reports whether authority may access documentID.
// Authorizations outside a Document Context return true; document-scoped
// authorizations fail closed unless their bound Document ID is valid and equals
// documentID without surrounding whitespace.
func AllowsDocumentTarget(authority Authorization, documentID string) bool {
	scopedDocID, scoped, err := DocumentScope(authority)
	if err != nil {
		return false
	}
	if !scoped {
		return true
	}
	if documentID == "" || strings.TrimSpace(documentID) != documentID {
		return false
	}
	return documentID == scopedDocID
}
