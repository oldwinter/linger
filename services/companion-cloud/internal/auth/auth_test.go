package auth

import (
	"context"
	"errors"
	"testing"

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
	ctx := context.Background()
	svc, _ := newTestAuthService(t, config.ModeCloud)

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
	ctx := context.Background()
	svc, _ := newTestAuthService(t, config.ModeSelfHosted)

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
	for i := 0; i < 6; i++ {
		if _, err := svc.Login(ctx, LoginRequest{
			Email:    "owner@home.local",
			Password: "super-secret-passphrase",
		}); err != nil {
			t.Fatalf("self-hosted login #%d failed: %v", i, err)
		}
	}
}
