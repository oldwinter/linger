package account

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrStaleCredentials reports that the Account's password changed, or the
// Account disappeared, after the caller verified the password.
var ErrStaleCredentials = errors.New("verified credentials are stale")

// Sessions stores browser Sessions by token digest; the raw token never
// reaches the database.
type Sessions struct {
	pool        *pgxpool.Pool
	queries     *store.Queries
	maxLifetime pgtype.Interval
}

// NewSessions builds the Session store with the standard maximum Session lifetime.
func NewSessions(pool *pgxpool.Pool) *Sessions {
	return NewSessionsWithMaxLifetime(pool, config.SessionMaxLifetime)
}

// NewSessionsWithMaxLifetime builds the Session store with the given maximum
// Session lifetime.
func NewSessionsWithMaxLifetime(pool *pgxpool.Pool, maxLifetime time.Duration) *Sessions {
	if maxLifetime <= 0 {
		maxLifetime = config.SessionMaxLifetime
	}
	var queries *store.Queries
	if pool != nil {
		queries = store.New(pool)
	}
	return &Sessions{
		pool:        pool,
		queries:     queries,
		maxLifetime: pgtype.Interval{Microseconds: maxLifetime.Microseconds(), Valid: true},
	}
}

// AccountByEmail reads the Account a sign-in names. It reports
// pgx.ErrNoRows for an unknown address.
func (s *Sessions) AccountByEmail(ctx context.Context, email string) (store.GetAccountByEmailRow, error) {
	if s == nil || s.queries == nil {
		return store.GetAccountByEmailRow{}, errors.New("session store is not configured")
	}
	trimmed := strings.TrimSpace(email)
	if trimmed == "" || len(trimmed) > 320 || !utf8.ValidString(trimmed) || strings.ContainsRune(trimmed, '\x00') {
		return store.GetAccountByEmailRow{}, pgx.ErrNoRows
	}
	return s.queries.GetAccountByEmail(ctx, trimmed)
}

// Create starts a Session for an Account whose password hash the caller
// verified. It locks the Account row and reports ErrStaleCredentials when the
// hash changed since the unlocked read.
func (s *Sessions) Create(ctx context.Context, accountID, verifiedHash string, digest []byte, expiresAt time.Time) (store.CreateSessionRow, error) {
	if s == nil || s.pool == nil {
		return store.CreateSessionRow{}, errors.New("session store is not configured")
	}
	if accountID == "" || strings.ContainsRune(accountID, '\x00') || verifiedHash == "" || len(digest) == 0 {
		return store.CreateSessionRow{}, ErrStaleCredentials
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return store.CreateSessionRow{}, fmt.Errorf("begin login: %w", err)
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	currentHash, err := queries.LockAccountPasswordHash(ctx, accountID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && subtle.ConstantTimeCompare([]byte(currentHash), []byte(verifiedHash)) != 1) {
		return store.CreateSessionRow{}, ErrStaleCredentials
	}
	if err != nil {
		return store.CreateSessionRow{}, fmt.Errorf("lock account: %w", err)
	}
	created, err := queries.CreateSession(ctx, store.CreateSessionParams{
		ID: idgen.New("session"), AccountID: accountID, TokenHash: digest,
		ExpiresAt:   pgtype.Timestamptz{Time: expiresAt, Valid: true},
		MaxLifetime: s.maxLifetime,
	})
	if err != nil {
		return store.CreateSessionRow{}, fmt.Errorf("create session: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return store.CreateSessionRow{}, fmt.Errorf("commit login: %w", err)
	}
	return created, nil
}

// CreateLocalOwnerSession starts a Session for the local installation's owner
// Account without requiring a password. It reports pgx.ErrNoRows when no owner
// Account has been provisioned yet.
func (s *Sessions) CreateLocalOwnerSession(ctx context.Context, digest []byte, expiresAt time.Time) (store.GetActiveSessionRow, error) {
	if s == nil || s.pool == nil {
		return store.GetActiveSessionRow{}, errors.New("session store is not configured")
	}
	if len(digest) == 0 {
		return store.GetActiveSessionRow{}, errors.New("session token digest is empty")
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return store.GetActiveSessionRow{}, fmt.Errorf("begin local session: %w", err)
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	owner, err := queries.GetOwnerAccount(ctx)
	if errors.Is(err, pgx.ErrNoRows) {
		return store.GetActiveSessionRow{}, pgx.ErrNoRows
	}
	if err != nil {
		return store.GetActiveSessionRow{}, fmt.Errorf("load owner account: %w", err)
	}
	created, err := queries.CreateSession(ctx, store.CreateSessionParams{
		ID: idgen.New("session"), AccountID: owner.ID, TokenHash: digest,
		ExpiresAt:   pgtype.Timestamptz{Time: expiresAt, Valid: true},
		MaxLifetime: s.maxLifetime,
	})
	if err != nil {
		return store.GetActiveSessionRow{}, fmt.Errorf("create local session: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return store.GetActiveSessionRow{}, fmt.Errorf("commit local session: %w", err)
	}
	return store.GetActiveSessionRow{
		ID:               created.ID,
		AccountID:        owner.ID,
		CreatedAt:        created.CreatedAt,
		ExpiresAt:        created.ExpiresAt,
		Email:            owner.Email,
		AccountCreatedAt: owner.CreatedAt,
	}, nil
}

// Active reads the live Session of a token digest. It reports pgx.ErrNoRows
// for an expired, revoked or unknown token.
func (s *Sessions) Active(ctx context.Context, digest []byte) (store.GetActiveSessionRow, error) {
	if s == nil || s.queries == nil {
		return store.GetActiveSessionRow{}, errors.New("session store is not configured")
	}
	if len(digest) == 0 {
		return store.GetActiveSessionRow{}, pgx.ErrNoRows
	}
	return s.queries.GetActiveSession(ctx, digest)
}

// Revoke ends the Session of a token digest.
func (s *Sessions) Revoke(ctx context.Context, digest []byte) error {
	if s == nil || s.queries == nil {
		return errors.New("session store is not configured")
	}
	if len(digest) == 0 {
		return nil
	}
	return s.queries.RevokeSession(ctx, digest)
}

// Renew extends an idle Session by ttl at most once per renewal interval and
// rereads it, because a logout or password reset may have raced the update.
// It reports pgx.ErrNoRows when the Session is no longer live.
func (s *Sessions) Renew(ctx context.Context, digest []byte, ttl time.Duration) (store.GetActiveSessionRow, error) {
	if s == nil || s.queries == nil {
		return store.GetActiveSessionRow{}, errors.New("session store is not configured")
	}
	if len(digest) == 0 || ttl <= 0 {
		return store.GetActiveSessionRow{}, pgx.ErrNoRows
	}
	_, err := s.queries.RenewSession(ctx, store.RenewSessionParams{
		TokenHash:       digest,
		IdleTtl:         pgtype.Interval{Microseconds: ttl.Microseconds(), Valid: true},
		RenewalInterval: pgtype.Interval{Microseconds: min(5*time.Minute, ttl/10).Microseconds(), Valid: true},
		MaxLifetime:     s.maxLifetime,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return store.GetActiveSessionRow{}, fmt.Errorf("renew session: %w", err)
	}
	session, err := s.queries.GetActiveSession(ctx, digest)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return store.GetActiveSessionRow{}, fmt.Errorf("load renewed session: %w", err)
	}
	return session, err
}

// Actors lists the Actors of an Account.
func (s *Sessions) Actors(ctx context.Context, accountID string) ([]store.Actor, error) {
	if s == nil || s.queries == nil {
		return nil, errors.New("session store is not configured")
	}
	if accountID == "" || strings.ContainsRune(accountID, '\x00') {
		return nil, nil
	}
	return s.queries.ListActorsForAccount(ctx, pgtype.Text{String: accountID, Valid: true})
}

// OwnerAccountID reads the deployment owner Account ID. It reports
// pgx.ErrNoRows when no owner Account has been provisioned yet.
func (s *Sessions) OwnerAccountID(ctx context.Context) (string, error) {
	if s == nil || s.queries == nil {
		return "", errors.New("session store is not configured")
	}
	owner, err := s.queries.GetOwnerAccount(ctx)
	if err != nil {
		return "", err
	}
	return owner.ID, nil
}
