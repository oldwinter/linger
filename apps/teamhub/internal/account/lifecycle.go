// Package account owns TeamHub Account provisioning, password hashing and
// changes, the Settings profile, and Tenant change hints. A deployment has one
// operator-created Account; there is no public registration, email delivery,
// or Tenant invitation.
package account

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/mail"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
)

// SessionMaxLifetimeResolver resolves an optional absolute session lifetime cap
// (such as an enterprise organization's strictest max_session_ttl_hours) for
// accountID. Returning capped=false leaves stored expires_at as the sole bound;
// returning an error fails closed.
type SessionMaxLifetimeResolver func(ctx context.Context, accountID string) (maxLifetime time.Duration, capped bool, err error)

type Lifecycle struct {
	pool               *pgxpool.Pool
	sessionMaxLifetime SessionMaxLifetimeResolver
}

func NewLifecycle(pool *pgxpool.Pool) *Lifecycle {
	return &Lifecycle{pool: pool}
}

// SetSessionMaxLifetimeResolver attaches an optional policy cap checked inside
// ChangePassword and ChangeEmail after locking the authenticated Session row.
func (l *Lifecycle) SetSessionMaxLifetimeResolver(fn SessionMaxLifetimeResolver) {
	if l != nil {
		l.sessionMaxLifetime = fn
	}
}

type RateLimitError struct {
	RetryAfter time.Duration
}

func (e *RateLimitError) Error() string { return "password change is rate limited" }

var ErrInvalidEmail = errors.New("invalid email address")

// maxEmailLocalPart keeps the local part, which names the owner's Human Actor
// and Tenant, inside their 120-character name limits.
const (
	maxEmailLocalPart = 100
	maxRawEmailBytes  = 1024
)

func normalizeEmail(value string) (string, error) {
	if len(value) == 0 || len(value) > maxRawEmailBytes || !utf8.ValidString(value) {
		return "", ErrInvalidEmail
	}
	for _, r := range value {
		if r == '\x00' || unicode.IsControl(r) {
			return "", ErrInvalidEmail
		}
	}
	normalized := strings.ToLower(strings.TrimSpace(value))
	if normalized == "" || len(normalized) > 320 || strings.Count(normalized, "@") != 1 {
		return "", ErrInvalidEmail
	}
	for _, r := range normalized {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", ErrInvalidEmail
		}
	}
	parsed, err := mail.ParseAddress(normalized)
	if err != nil || parsed.Address != normalized {
		return "", ErrInvalidEmail
	}
	at := strings.LastIndexByte(normalized, '@')
	if at <= 0 || at >= len(normalized)-1 {
		return "", ErrInvalidEmail
	}
	localPart := normalized[:at]
	if utf8.RuneCountInString(localPart) > maxEmailLocalPart || len(localPart) > MaxNameBytes {
		return "", ErrInvalidEmail
	}
	return normalized, nil
}

func newRandomID(prefix string) (string, error) {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		return "", fmt.Errorf("generate %s id: %w", prefix, err)
	}
	return fmt.Sprintf("%s_%x", prefix, data), nil
}
