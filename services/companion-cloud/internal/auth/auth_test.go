package auth

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func newTestAuthService(t *testing.T, mode string) (*Service, *storage.DB) {
	t.Helper()
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.Mode = mode
	return NewService(db, cfg), db
}

func TestRegisterLoginRevokeAndDeviceQuota(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, _ := newTestAuthService(t, config.ModeCloud)
	svc.SetScryptCostForTest(128)

	reg, err := svc.Register(ctx, RegisterRequest{
		Email:      "Alice@Example.com",
		Password:   "correct-horse-battery",
		DeviceName: "MacBook Pro",
		Platform:   "darwin",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	if reg.User.Email != "alice@example.com" {
		t.Fatalf("email = %q, want normalized lowercase", reg.User.Email)
	}
	if reg.User.Plan != config.PlanFree {
		t.Fatalf("cloud register plan = %q, want free", reg.User.Plan)
	}

	if _, err := svc.Register(ctx, RegisterRequest{
		Email:    "alice@example.com",
		Password: "another-password",
	}); !errors.Is(err, ErrEmailTaken) {
		t.Fatalf("expected ErrEmailTaken, got %v", err)
	}

	// Free plan allows 2 devices; second login succeeds, third fails.
	login2, err := svc.Login(ctx, LoginRequest{
		Email:      "alice@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "iPhone",
		Platform:   "ios",
	})
	if err != nil {
		t.Fatalf("second device login: %v", err)
	}
	if _, err := svc.Login(ctx, LoginRequest{
		Email:      "alice@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "iPad",
		Platform:   "ios",
	}); !errors.Is(err, ErrDeviceLimitReached) {
		t.Fatalf("expected ErrDeviceLimitReached on 3rd free device, got %v", err)
	}

	principal, err := svc.Authenticate(ctx, login2.AccessToken)
	if err != nil || principal.UserID != reg.User.ID || principal.DeviceID != login2.Device.ID {
		t.Fatalf("authenticate login2 failed: %+v, %v", principal, err)
	}

	// Revoking device 2 invalidates its token and frees a slot.
	if err := svc.RevokeDevice(ctx, reg.User.ID, login2.Device.ID); err != nil {
		t.Fatalf("revoke device: %v", err)
	}
	if _, err := svc.Authenticate(ctx, login2.AccessToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized after revocation, got %v", err)
	}
	if _, err := svc.Login(ctx, LoginRequest{
		Email:      "alice@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "iPad",
		Platform:   "ios",
	}); err != nil {
		t.Fatalf("login after revocation should succeed: %v", err)
	}
}

func TestSelfHostedAutoPlanAndUnlimitedDevices(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, _ := newTestAuthService(t, config.ModeSelfHosted)
	svc.SetScryptCostForTest(128)

	reg, err := svc.Register(ctx, RegisterRequest{
		Email:    "owner@home.local",
		Password: "super-secret-passphrase",
	})
	if err != nil {
		t.Fatalf("register self-hosted: %v", err)
	}
	if reg.User.Plan != config.PlanSelfHosted {
		t.Fatalf("self-hosted plan = %q, want self_hosted", reg.User.Plan)
	}
	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := 0; i < len(errs); i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, errs[idx] = svc.Login(ctx, LoginRequest{
				Email:    "owner@home.local",
				Password: "super-secret-passphrase",
			})
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("self-hosted login #%d failed: %v", i, err)
		}
	}
}

func TestAuthenticateAndLoginDowngradeExpiredProSubscription(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, db := newTestAuthService(t, config.ModeCloud)
	svc.SetScryptCostForTest(128)

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return now })

	reg, err := svc.Register(ctx, RegisterRequest{
		Email:      "pro-expired@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "Device-1",
		Platform:   "darwin",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	pastEnd := now.Add(-365 * 24 * time.Hour).Format(time.RFC3339Nano)
	pastGrace := now.Add(-351 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
		t.Fatalf("update user plan: %v", err)
	}
	if _, err := db.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_auth_exp', ?, 'redeem_code', 'ext_auth_exp', ?, 'active', ?, ?, ?, ?)`,
		reg.User.ID, config.PlanCompanionPro, pastEnd, pastGrace, pastEnd, pastEnd,
	); err != nil {
		t.Fatalf("insert expired sub: %v", err)
	}

	principal, err := svc.Authenticate(ctx, reg.AccessToken)
	if err != nil {
		t.Fatalf("authenticate: %v", err)
	}
	if principal.Plan != config.PlanFree {
		t.Fatalf("Authenticate plan = %q after expiry, want %q", principal.Plan, config.PlanFree)
	}

	// Login must also report PlanFree and enforce Free's 2-device ceiling (not Pro's 10).
	login2, err := svc.Login(ctx, LoginRequest{
		Email:      "pro-expired@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "Device-2",
		Platform:   "ios",
	})
	if err != nil {
		t.Fatalf("second device login: %v", err)
	}
	if login2.User.Plan != config.PlanFree {
		t.Fatalf("Login plan = %q after expiry, want %q", login2.User.Plan, config.PlanFree)
	}
	if _, err := svc.Login(ctx, LoginRequest{
		Email:      "pro-expired@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "Device-3",
		Platform:   "ios",
	}); !errors.Is(err, ErrDeviceLimitReached) {
		t.Fatalf("expected ErrDeviceLimitReached under downgraded free quota, got %v", err)
	}

	// Within explicit grace window, principal stays on companion_pro.
	futureGrace := now.Add(5 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx,
		`UPDATE subscriptions SET grace_until = ?, updated_at = ? WHERE id = 'sub_auth_exp'`,
		futureGrace, now.Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("update sub grace: %v", err)
	}
	inGracePrincipal, err := svc.Authenticate(ctx, reg.AccessToken)
	if err != nil {
		t.Fatalf("authenticate in grace: %v", err)
	}
	if inGracePrincipal.Plan != config.PlanCompanionPro {
		t.Fatalf("in-grace plan = %q, want companion_pro", inGracePrincipal.Plan)
	}
}

func TestActiveSubscriptionWithoutPeriodEndFailsClosedToFree(t *testing.T) {
	ctx := context.Background()
	svc, db := newTestAuthService(t, config.ModeCloud)

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return now })

	reg, err := svc.Register(ctx, RegisterRequest{
		Email:      "unbounded-sub@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "Device-1",
		Platform:   "darwin",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	nowStr := now.Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionSync, reg.User.ID); err != nil {
		t.Fatalf("update user plan: %v", err)
	}
	if _, err := db.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_unbounded', ?, 'stripe', 'ext_unbounded', ?, 'active', NULL, NULL, ?, ?)`,
		reg.User.ID, config.PlanCompanionSync, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert unbounded sub: %v", err)
	}

	principal, err := svc.Authenticate(ctx, reg.AccessToken)
	if err != nil {
		t.Fatalf("authenticate: %v", err)
	}
	if principal.Plan != config.PlanFree {
		t.Fatalf("Authenticate plan = %q for active sub missing current_period_end, want %q", principal.Plan, config.PlanFree)
	}

	svc.SetClock(func() time.Time { return now.AddDate(10, 0, 0) })
	futurePrincipal, err := svc.Authenticate(ctx, reg.AccessToken)
	if err != nil {
		t.Fatalf("authenticate +10y: %v", err)
	}
	if futurePrincipal.Plan != config.PlanFree {
		t.Fatalf("Authenticate(+10y) plan = %q for active sub missing current_period_end, want %q", futurePrincipal.Plan, config.PlanFree)
	}
}

func TestOutOfHorizonPeriodEndAndGraceCappedAtAuth(t *testing.T) {
	ctx := context.Background()
	svc, db := newTestAuthService(t, config.ModeCloud)

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return now })

	reg, err := svc.Register(ctx, RegisterRequest{
		Email:      "horizon-auth@example.com",
		Password:   "correct-horse-battery",
		DeviceName: "Device-1",
		Platform:   "darwin",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	nowStr := now.Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_auth_2999', ?, 'stripe', 'ext_auth_2999', ?, 'active', '2999-01-01T00:00:00Z', '2999-02-01T00:00:00Z', ?, ?)`,
		reg.User.ID, config.PlanCompanionPro, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert 2999 sub: %v", err)
	}

	principal, err := svc.Authenticate(ctx, reg.AccessToken)
	if err != nil || principal.Plan != config.PlanFree {
		t.Fatalf("year 2999 period must fail closed to free: principal=%+v err=%v", principal, err)
	}

	// Past period with absurd grace_until=2999-01-01 must cap at 30 days.
	if _, err := db.Exec(ctx,
		`UPDATE subscriptions SET current_period_end = ?, grace_until = '2999-01-01T00:00:00Z', updated_at = ? WHERE id = 'sub_auth_2999'`,
		now.Add(-24*time.Hour).Format(time.RFC3339Nano), nowStr,
	); err != nil {
		t.Fatalf("update grace: %v", err)
	}
	svc.SetClock(func() time.Time { return now.Add(31 * 24 * time.Hour) })
	afterCap, err := svc.Authenticate(ctx, reg.AccessToken)
	if err != nil || afterCap.Plan != config.PlanFree {
		t.Fatalf("grace past 30d cap must fail closed to free: principal=%+v err=%v", afterCap, err)
	}
}

func TestDefaultScryptWorkFactor(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, _ := newTestAuthService(t, config.ModeCloud)
	if svc.scryptN != scryptN {
		t.Fatalf("default scryptN = %d, want %d", svc.scryptN, scryptN)
	}
	if _, err := svc.Register(ctx, RegisterRequest{
		Email:    "scrypt-default@example.com",
		Password: "correct-horse-battery",
	}); err != nil {
		t.Fatalf("register with default scryptN: %v", err)
	}
	if _, err := svc.Login(ctx, LoginRequest{
		Email:    "scrypt-default@example.com",
		Password: "correct-horse-battery",
	}); err != nil {
		t.Fatalf("login with default scryptN: %v", err)
	}
}
