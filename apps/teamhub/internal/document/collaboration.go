package document

import (
	"context"
	"crypto/rand"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// CollaborationCredential is a signed connection token for one Document. The
// Document Runtime verifies it when the connection opens; no row records it.
type CollaborationCredential struct {
	DocumentID, CollaborationCredential string
	ExpiresAt                           time.Time
}

// ErrSessionInactive reports that the caller's auth_sessions row was revoked
// or expired before a collaboration credential could be signed.
var ErrSessionInactive = errors.New("session is inactive or expired")

// IssueCollaborationCredentialInput specifies the subject, target Document,
// and upper expiration bound for a stateless collaboration credential.
type IssueCollaborationCredentialInput struct {
	AccountID, DocumentID, SessionID string
	ExpiresAt                        time.Time
	Background                       bool // Open only: session maintenance or a separately tracked panel.
}

// ConfigureConnectionTokens sets the key that signs Document connection
// tokens. TeamHub and the Document Runtime derive it from LINGER_SECRET_SEED
// with the same label, so the Runtime verifies every token itself.
func (s *Service) ConfigureConnectionTokens(key string) {
	trimmed := strings.TrimSpace(key)
	s.configMu.Lock()
	defer s.configMu.Unlock()
	if trimmed == "" {
		s.connectionTokenKey = nil
		return
	}
	s.connectionTokenKey = []byte(trimmed)
}

func (s *Service) signingConnectionTokenKey() ([]byte, error) {
	s.configMu.RLock()
	if len(s.connectionTokenKey) > 0 {
		key := append([]byte(nil), s.connectionTokenKey...)
		s.configMu.RUnlock()
		return key, nil
	}
	if len(s.ephemeralConnectionTokenKey) > 0 {
		key := append([]byte(nil), s.ephemeralConnectionTokenKey...)
		s.configMu.RUnlock()
		return key, nil
	}
	s.configMu.RUnlock()

	s.configMu.Lock()
	defer s.configMu.Unlock()
	if len(s.connectionTokenKey) > 0 {
		return append([]byte(nil), s.connectionTokenKey...), nil
	}
	if len(s.ephemeralConnectionTokenKey) == 0 {
		ephemeral := make([]byte, 32)
		if _, err := rand.Read(ephemeral); err != nil {
			return nil, err
		}
		s.ephemeralConnectionTokenKey = ephemeral
	}
	return append([]byte(nil), s.ephemeralConnectionTokenKey...), nil
}

func (s *Service) IssueCollaborationCredential(
	ctx context.Context,
	input IssueCollaborationCredentialInput,
) (CollaborationCredential, error) {
	return s.issueCollaborationCredential(ctx, input, "write")
}

func (s *Service) IssueReadCollaborationCredential(
	ctx context.Context,
	input IssueCollaborationCredentialInput,
) (CollaborationCredential, error) {
	return s.issueCollaborationCredential(ctx, input, "read")
}

func (s *Service) issueCollaborationCredential(
	ctx context.Context,
	input IssueCollaborationCredentialInput,
	accessMode string,
) (CollaborationCredential, error) {
	if input.AccountID == "" || input.DocumentID == "" || input.ExpiresAt.IsZero() {
		return CollaborationCredential{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return CollaborationCredential{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	credential, err := s.issueCollaborationCredentialTx(ctx, tx, input, accessMode, nil)
	if err != nil {
		return CollaborationCredential{}, err
	}
	return credential, tx.Commit(ctx)
}

// issueCollaborationCredentialTx reads the permission count before it checks
// access. A permission change that commits after the read increments the
// count, so the token no longer opens a connection; one that committed before
// it is already visible to the access check.
func (s *Service) issueCollaborationCredentialTx(ctx context.Context, tx pgx.Tx,
	input IssueCollaborationCredentialInput, accessMode string, value *Document,
) (CollaborationCredential, error) {
	var tenantID, status, format string
	var permissionCount int64
	var databaseNow time.Time
	if value != nil {
		tenantID, status, format, databaseNow = value.TenantID, value.Status, value.Format, value.readAt
		if err := tx.QueryRow(ctx, `SELECT permission_count FROM document_permission_counts WHERE document_id=$1`,
			input.DocumentID).Scan(&permissionCount); err != nil {
			return CollaborationCredential{}, err
		}
	} else {
		err := tx.QueryRow(ctx, `SELECT document.tenant_id,document.status,document.format,
			permission.permission_count,clock_timestamp()
		FROM documents document
		JOIN document_permission_counts permission ON permission.document_id=document.id
		WHERE document.id=$1
		FOR NO KEY UPDATE OF document`, input.DocumentID).Scan(
			&tenantID, &status, &format, &permissionCount, &databaseNow,
		)
		if errors.Is(err, pgx.ErrNoRows) {
			return CollaborationCredential{}, ErrNotFound
		}
		if err != nil {
			return CollaborationCredential{}, err
		}
	}
	if status != "active" || format != "blocknote" {
		return CollaborationCredential{}, ErrNotFound
	}
	access, err := store.New(tx).ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
		AccountID:  input.AccountID,
		DocumentID: input.DocumentID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return CollaborationCredential{}, ErrNotFound
	}
	if err != nil {
		return CollaborationCredential{}, err
	}
	if access.TenantID != tenantID || !access.CanRead || (accessMode == "write" && !access.CanWrite) {
		return CollaborationCredential{}, ErrNotFound
	}
	actorID := access.ActorID
	expiresAt := input.ExpiresAt
	if input.SessionID != "" {
		bounds, boundsErr := store.New(tx).GetAuthSessionBoundsByID(ctx, store.GetAuthSessionBoundsByIDParams{
			ID:        input.SessionID,
			AccountID: input.AccountID,
		})
		if errors.Is(boundsErr, pgx.ErrNoRows) {
			return CollaborationCredential{}, ErrSessionInactive
		}
		if boundsErr != nil {
			return CollaborationCredential{}, boundsErr
		}
		if bounds.RevokedAt.Valid || !bounds.ExpiresAt.Valid || !bounds.ExpiresAt.Time.After(databaseNow) {
			return CollaborationCredential{}, ErrSessionInactive
		}
		if bounds.ExpiresAt.Time.Before(expiresAt) {
			expiresAt = bounds.ExpiresAt.Time
		}
	}
	if !expiresAt.After(databaseNow) {
		if input.SessionID != "" {
			return CollaborationCredential{}, ErrSessionInactive
		}
		return CollaborationCredential{}, ErrInvalidInput
	}
	signingKey, err := s.signingConnectionTokenKey()
	if err != nil {
		return CollaborationCredential{}, err
	}
	token, err := signConnectionToken(signingKey, ConnectionTokenClaims{
		SessionID: "document_session_" + uuid.NewString(), DocumentID: input.DocumentID,
		ActorID: actorID, Mode: accessMode, ExpiresAtMillis: expiresAt.UnixMilli(),
		PermissionCount: permissionCount,
	})
	if err != nil {
		return CollaborationCredential{}, err
	}
	return CollaborationCredential{
		DocumentID: input.DocumentID, CollaborationCredential: token,
		ExpiresAt: expiresAt,
	}, nil
}
