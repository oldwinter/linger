package pairedphone

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// AccountAccessChecker optionally verifies that accountID in tenantID is still
// permitted to hold or resume a Paired Phone session (for example, rejecting
// suspended or offboarded enterprise members before Noise Resume can rotate or
// mint a session). Returning a non-nil error fails closed.
type AccountAccessChecker func(ctx context.Context, tenantID, accountID string) error

// SetAccountAccessChecker installs an optional account access check enforced
// across Pair, Approve, and Noise Resume so suspended or offboarded enterprise
// members cannot pair, approve, or mint fresh device sessions on resume.
func (s *Service) SetAccountAccessChecker(checker AccountAccessChecker) {
	if s != nil {
		s.accessChecker = checker
	}
}

func (s *Service) checkAccountAccess(ctx context.Context, accountID string) error {
	if s == nil || s.accessChecker == nil {
		return nil
	}
	var tenantID string
	err := s.pool.QueryRow(ctx, `SELECT tenant_id FROM actors WHERE account_id = $1 AND kind = 'human'`, accountID).Scan(&tenantID)
	if errors.Is(err, pgx.ErrNoRows) {
		return mobilegateway.ErrSessionExpired
	}
	if err != nil {
		return err
	}
	return s.accessChecker(ctx, tenantID, accountID)
}

// ApprovedSession carries the newly minted device Session metadata created
// when a Human approves a pending Paired Phone.
type ApprovedSession struct {
	AccountID        string
	SessionID        string
	SessionDigest    []byte
	SessionExpiresAt time.Time
}

// ApproveWithSession confirms a pending phone and returns its newly created
// device Session digest and effective expiration timestamp.
func (s *Service) ApproveWithSession(ctx context.Context, accountID, phoneID string) (ApprovedSession, error) {
	if err := s.checkAccountAccess(ctx, accountID); err != nil {
		return ApprovedSession{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return ApprovedSession{}, fmt.Errorf("begin approval: %w", err)
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	sessionID, digest, expiresAt, err := s.createSession(ctx, q, accountID)
	if err != nil {
		return ApprovedSession{}, err
	}
	_, err = q.ApprovePairedPhone(ctx, store.ApprovePairedPhoneParams{
		ID: phoneID, AccountID: accountID, SessionID: pgtype.Text{String: sessionID, Valid: true},
		PendingLifetime: interval(PendingLifetime),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ApprovedSession{}, ErrNotFound
	}
	if err != nil {
		return ApprovedSession{}, fmt.Errorf("approve paired phone: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return ApprovedSession{}, fmt.Errorf("commit approval: %w", err)
	}
	return ApprovedSession{
		AccountID:        accountID,
		SessionID:        sessionID,
		SessionDigest:    digest,
		SessionExpiresAt: expiresAt,
	}, nil
}
