package pairedphone

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"testing"
	"time"
)

func TestNewReviewInviteValidation(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, 32)
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	expires := time.Date(2027, 1, 15, 0, 0, 0, 0, time.UTC)

	if _, err := NewReviewInvite("short", "review@example.com", expires); err == nil {
		t.Fatal("short token must fail")
	}
	if _, err := NewReviewInvite(encoded, "   ", expires); err == nil {
		t.Fatal("blank email must fail")
	}
	if _, err := NewReviewInvite(encoded, "review@example.com", time.Time{}); err == nil {
		t.Fatal("zero expiration must fail")
	}

	invite, err := NewReviewInvite(encoded, " review@example.com ", expires)
	if err != nil {
		t.Fatalf("NewReviewInvite() error = %v", err)
	}
	if !bytes.Equal(invite.Token, raw) || invite.AccountEmail != "review@example.com" || !invite.ExpiresAt.Equal(expires) {
		t.Fatalf("unexpected review invite: %+v", invite)
	}
}

func TestMatchesReviewInvite(t *testing.T) {
	raw := bytes.Repeat([]byte{0x2a}, 32)
	wrong := bytes.Repeat([]byte{0x2b}, 32)
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	expires := time.Date(2027, 1, 15, 0, 0, 0, 0, time.UTC)

	invite, err := NewReviewInvite(encoded, "review@example.com", expires)
	if err != nil {
		t.Fatal(err)
	}

	disabled := New(nil)
	if disabled.matchesReviewInvite(raw) {
		t.Fatal("disabled service matched a review token")
	}

	service := NewWithReviewInvite(nil, invite)
	service.now = func() time.Time { return expires.Add(-time.Minute) }
	if !service.matchesReviewInvite(raw) {
		t.Fatal("active review invite failed to match its token")
	}
	if service.matchesReviewInvite(wrong) {
		t.Fatal("active review invite matched a wrong token")
	}
	if service.matchesReviewInvite(raw[:16]) {
		t.Fatal("active review invite matched a short token")
	}

	service.now = func() time.Time { return expires }
	if service.matchesReviewInvite(raw) {
		t.Fatal("expired review invite matched its token")
	}
}

func TestResolveEnterpriseMaxLifetimeAndEffectiveCap(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	svc := New(nil)
	if dur, capped, err := svc.resolveEnterpriseMaxLifetime(ctx, "acct_1"); err != nil || capped || dur != 0 {
		t.Fatalf("nil policy = (%s, %v, %v), want (0, false, nil)", dur, capped, err)
	}

	svc.SetSessionLifetimePolicy(func(context.Context, string) (time.Duration, bool, error) {
		return 0, false, nil
	})
	if dur, capped, err := svc.resolveEnterpriseMaxLifetime(ctx, "acct_1"); err != nil || capped || dur != 0 {
		t.Fatalf("uncapped policy = (%s, %v, %v), want (0, false, nil)", dur, capped, err)
	}

	svc.SetSessionLifetimePolicy(func(context.Context, string) (time.Duration, bool, error) {
		return time.Hour, true, nil
	})
	if dur, capped, err := svc.resolveEnterpriseMaxLifetime(ctx, "acct_1"); err != nil || !capped || dur != time.Hour {
		t.Fatalf("1h policy = (%s, %v, %v), want (1h, true, nil)", dur, capped, err)
	}

	svc.SetSessionLifetimePolicy(func(context.Context, string) (time.Duration, bool, error) {
		return 0, true, nil
	})
	if _, _, err := svc.resolveEnterpriseMaxLifetime(ctx, "acct_1"); err == nil {
		t.Fatal("capped non-positive policy must fail closed")
	}

	wantErr := errors.New("policy db unavailable")
	svc.SetSessionLifetimePolicy(func(context.Context, string) (time.Duration, bool, error) {
		return 0, false, wantErr
	})
	if _, _, err := svc.resolveEnterpriseMaxLifetime(ctx, "acct_1"); !errors.Is(err, wantErr) {
		t.Fatalf("policy lookup error = %v, want %v", err, wantErr)
	}

	now := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	if got := effectiveSessionCap(now.Add(-10*time.Minute), now, time.Hour); !got.Equal(now.Add(50 * time.Minute)) {
		t.Fatalf("normal effectiveSessionCap = %s, want %s", got, now.Add(50*time.Minute))
	}
	if got := effectiveSessionCap(now.Add(5*time.Minute), now, time.Hour); !got.Equal(now.Add(time.Hour)) {
		t.Fatalf("mild future skew effectiveSessionCap = %s, want %s", got, now.Add(time.Hour))
	}
	if got := effectiveSessionCap(now.Add(2*time.Hour), now, time.Hour); !got.Equal(now.Add(3 * time.Hour)) {
		t.Fatalf("severe future skew effectiveSessionCap = %s, want %s", got, now.Add(3*time.Hour))
	}
}
