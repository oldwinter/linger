package account

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestSessionsEffectiveMaxLifetimeClamping(t *testing.T) {
	t.Parallel()

	s := NewSessionsWithMaxLifetime(nil, 90*24*time.Hour)
	if got := s.effectiveMaxLifetime(time.Hour).Microseconds; got != time.Hour.Microseconds() {
		t.Fatalf("stricter override = %d us, want %d us", got, time.Hour.Microseconds())
	}
	if got := s.effectiveMaxLifetime(365 * 24 * time.Hour).Microseconds; got != (90 * 24 * time.Hour).Microseconds() {
		t.Fatalf("looser override must not widen store maxLifetime: got %d us, want %d us", got, (90 * 24 * time.Hour).Microseconds())
	}
	if got := s.effectiveMaxLifetime(0).Microseconds; got != (90 * 24 * time.Hour).Microseconds() {
		t.Fatalf("zero override = %d us, want %d us", got, (90 * 24 * time.Hour).Microseconds())
	}
	if got := s.effectiveMaxLifetime(-time.Minute).Microseconds; got != (90 * 24 * time.Hour).Microseconds() {
		t.Fatalf("negative override = %d us, want %d us", got, (90 * 24 * time.Hour).Microseconds())
	}

	zeroStore := &Sessions{}
	if got := zeroStore.effectiveMaxLifetime(0).Microseconds; got != config.SessionMaxLifetime.Microseconds() {
		t.Fatalf("zero store fallback = %d us, want %d us", got, config.SessionMaxLifetime.Microseconds())
	}
	if got := zeroStore.effectiveMaxLifetime(2 * time.Hour).Microseconds; got != (2 * time.Hour).Microseconds() {
		t.Fatalf("zero store with 2h override = %d us, want %d us", got, (2 * time.Hour).Microseconds())
	}
}

func TestSessionsWithMaxLifetimeNilGuards(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	if _, err := (&Sessions{}).CreateWithMaxLifetime(ctx, "acct_1", "hash", []byte("digest"), time.Now().Add(time.Hour), time.Hour); err == nil {
		t.Fatal("unconfigured CreateWithMaxLifetime unexpectedly succeeded")
	}
	if _, err := (&Sessions{}).CreateLocalOwnerSessionWithMaxLifetime(ctx, []byte("digest"), time.Now().Add(time.Hour), time.Hour); err == nil {
		t.Fatal("unconfigured CreateLocalOwnerSessionWithMaxLifetime unexpectedly succeeded")
	}
	if _, err := (&Sessions{}).RenewWithMaxLifetime(ctx, []byte("digest"), time.Hour, time.Hour); err == nil {
		t.Fatal("unconfigured RenewWithMaxLifetime unexpectedly succeeded")
	}
	s := &Sessions{maxLifetime: NewSessionsWithMaxLifetime(nil, time.Hour).maxLifetime}
	if _, err := s.RenewWithMaxLifetime(ctx, nil, time.Hour, time.Hour); err == nil || errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("expected unconfigured error before input check, got %v", err)
	}
}
