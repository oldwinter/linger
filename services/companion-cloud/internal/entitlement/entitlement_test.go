package entitlement

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func TestTokenWireFormatGraceAndKeyRotation(t *testing.T) {
	t.Parallel()
	ring := NewKeyRing()
	pub1Rec, err := ring.Rotate("k1-2026a")
	if err != nil {
		t.Fatalf("rotate k1: %v", err)
	}

	baseTime := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	exp := baseTime.Add(24 * time.Hour)
	graceUntil := exp.Add(14 * 24 * time.Hour)

	token, signedClaims, err := ring.Sign(Claims{
		V:        1,
		Iss:      "companion-cloud",
		Sub:      "usr_123",
		Plan:     config.PlanCompanionPro,
		Features: []string{FeatureZeroConfigRelay, FeatureE2EESync, FeaturePublicGardenHost, FeatureCustomDomain},
		Quotas: Quotas{
			SyncStorageBytes:      50 * 1024 * 1024 * 1024,
			MaxDevices:            10,
			MaxGardens:            3,
			SnapshotRetentionDays: 365,
		},
		Iat:        baseTime.Unix(),
		Exp:        exp.Unix(),
		GraceUntil: graceUntil.Unix(),
	})
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}

	// Verify exact Wave 1-B wire format:
	// LGRENT1.<base64url_no_pad(canonical_json)>.<base64url_no_pad(ed25519_sig)>
	// where Ed25519 signs the raw ASCII bytes of the middle base64url segment.
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != "LGRENT1" {
		t.Fatalf("unexpected token format: %q", token)
	}
	if strings.Contains(parts[1], "=") || strings.Contains(parts[2], "=") {
		t.Fatalf("token segments must be unpadded base64url: %q", token)
	}
	pub1Bytes, err := base64.RawURLEncoding.DecodeString(pub1Rec.PublicKey)
	if err != nil {
		t.Fatalf("decode pub1: %v", err)
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode sig: %v", err)
	}
	if !ed25519.Verify(ed25519.PublicKey(pub1Bytes), []byte(parts[1]), sigBytes) {
		t.Fatal("Ed25519 must sign the raw ASCII bytes of the middle payload segment")
	}

	// Active window check.
	res, err := ring.Verify(token, baseTime.Add(2*time.Hour))
	if err != nil {
		t.Fatalf("verify active token: %v", err)
	}
	if res.Status != StatusActive || res.InGrace {
		t.Fatalf("expected active non-grace status, got %+v", res)
	}
	if res.Claims.Kid != "k1-2026a" || res.Claims.Sub != signedClaims.Sub {
		t.Fatalf("unexpected verified claims: %+v", res.Claims)
	}

	// 14-day grace window check (valid but InGrace == true).
	graceRes, err := ring.Verify(token, exp.Add(7*24*time.Hour))
	if err != nil {
		t.Fatalf("verify during 14-day grace period: %v", err)
	}
	if graceRes.Status != StatusGrace || !graceRes.InGrace {
		t.Fatalf("expected grace status, got %+v", graceRes)
	}

	// Expired past 14-day grace window must fail.
	if _, err := ring.Verify(token, graceUntil.Add(time.Second)); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("expected ErrTokenExpired past grace window, got %v", err)
	}

	// Tampered payload must fail signature check.
	tampered := parts[0] + "." + parts[1][:len(parts[1])-1] + "A." + parts[2]
	if _, err := ring.Verify(tampered, baseTime); err == nil {
		t.Fatal("tampered token must not verify")
	}

	// Rotate to k2: old token signed with k1 must still verify, new token uses k2.
	if _, err := ring.Rotate("k2-2026b"); err != nil {
		t.Fatalf("rotate k2: %v", err)
	}
	if _, err := ring.Verify(token, baseTime.Add(time.Hour)); err != nil {
		t.Fatalf("old kid token failed after rotation: %v", err)
	}
	token2, claims2, err := ring.Sign(signedClaims)
	if err != nil {
		t.Fatalf("sign with k2: %v", err)
	}
	if claims2.Kid != "k2-2026b" {
		t.Fatalf("new token kid = %q, want k2-2026b", claims2.Kid)
	}
	if _, err := ring.Verify(token2, baseTime.Add(time.Hour)); err != nil {
		t.Fatalf("verify k2 token: %v", err)
	}
}

func TestSelfHostedAutoEntitlementAndKeyFilePersistence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	keyFile := filepath.Join(t.TempDir(), "entitlement-keys.json")
	ring, err := LoadOrGenerate(keyFile, "")
	if err != nil {
		t.Fatalf("load or generate keyring: %v", err)
	}
	reloaded, err := LoadOrGenerate(keyFile, "")
	if err != nil {
		t.Fatalf("reload keyring: %v", err)
	}
	if reloaded.ActiveKid() != ring.ActiveKid() {
		t.Fatalf("reloaded kid = %q, want %q", reloaded.ActiveKid(), ring.ActiveKid())
	}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeSelfHosted
	authSvc := auth.NewService(db, cfg)
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "selfhost@example.org",
		Password: "local-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	entSvc := NewService(db, cfg, reloaded)
	issued, err := entSvc.IssueForUser(ctx, reg.User.ID)
	if err != nil {
		t.Fatalf("issue entitlement: %v", err)
	}
	if issued.Claims.Plan != config.PlanSelfHosted {
		t.Fatalf("plan = %q, want self_hosted", issued.Claims.Plan)
	}
	if issued.Claims.Quotas.SyncStorageBytes != config.Unlimited || issued.Claims.Quotas.MaxGardens != int(config.Unlimited) {
		t.Fatalf("expected unlimited quotas for self_hosted, got %+v", issued.Claims.Quotas)
	}
	if _, err := entSvc.Verify(issued.Token); err != nil {
		t.Fatalf("verify issued self_hosted token: %v", err)
	}
}

func TestExpiredActiveSubscriptionDowngradesToFreeInsteadOfPerpetualRenewal(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	ring := NewKeyRing()
	if _, err := ring.Rotate("k1-exp"); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	authSvc := auth.NewService(db, cfg)
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "expired-pro@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	entSvc := NewService(db, cfg, ring)
	entSvc.SetClock(func() time.Time { return now })

	// 1. Both current_period_end and grace_until expired 1 year ago while status remained "active"
	// (e.g. prepaid redeem code). Must downgrade to PlanFree rather than minting a fresh Pro TTL.
	pastEnd := now.Add(-365 * 24 * time.Hour).Format(time.RFC3339Nano)
	pastGrace := now.Add(-351 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
		t.Fatalf("update user plan: %v", err)
	}
	if _, err := db.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_expired', ?, 'redeem_code', 'ext_expired', ?, 'active', ?, ?, ?, ?)`,
		reg.User.ID, config.PlanCompanionPro, pastEnd, pastGrace, pastEnd, pastEnd,
	); err != nil {
		t.Fatalf("insert expired subscription: %v", err)
	}

	issued, err := entSvc.IssueForUser(ctx, reg.User.ID)
	if err != nil {
		t.Fatalf("issue after expiry: %v", err)
	}
	if issued.Claims.Plan != config.PlanFree {
		t.Fatalf("expired active subscription minted plan = %q, want %q", issued.Claims.Plan, config.PlanFree)
	}
	if issued.Claims.Quotas.MaxGardens != 0 || issued.Claims.HasFeature(FeaturePublicGardenHost) {
		t.Fatalf("expired active subscription retained pro quotas/features: %+v", issued.Claims)
	}

	// 2. Period elapsed 2 days ago, but still within grace_until (+12 days):
	// must emit StatusGrace with InGrace=true and Exp in the past (not renewed to now+TokenTTL).
	gracePeriodEnd := now.Add(-2 * 24 * time.Hour)
	graceEnd := now.Add(12 * 24 * time.Hour)
	if _, err := db.Exec(ctx,
		`UPDATE subscriptions SET current_period_end = ?, grace_until = ?, updated_at = ? WHERE id = 'sub_expired'`,
		gracePeriodEnd.Format(time.RFC3339Nano), graceEnd.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("update subscription to grace window: %v", err)
	}

	inGraceIssued, err := entSvc.IssueForUser(ctx, reg.User.ID)
	if err != nil {
		t.Fatalf("issue in grace: %v", err)
	}
	if inGraceIssued.Claims.Plan != config.PlanCompanionPro {
		t.Fatalf("in-grace plan = %q, want companion_pro", inGraceIssued.Claims.Plan)
	}
	if inGraceIssued.Status != StatusGrace || !inGraceIssued.InGrace {
		t.Fatalf("in-grace expected status=grace in_grace=true, got status=%q in_grace=%v", inGraceIssued.Status, inGraceIssued.InGrace)
	}
	if inGraceIssued.Claims.Exp >= now.Unix() {
		t.Fatalf("in-grace token illegally renewed exp=%d >= now=%d", inGraceIssued.Claims.Exp, now.Unix())
	}
	if inGraceIssued.Claims.GraceUntil != graceEnd.Unix() {
		t.Fatalf("in-grace grace_until=%d, want %d", inGraceIssued.Claims.GraceUntil, graceEnd.Unix())
	}
}

func TestActiveSubscriptionWithoutPeriodEndDowngradesToFree(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	ring := NewKeyRing()
	if _, err := ring.Rotate("k1-unbounded"); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	authSvc := auth.NewService(db, cfg)
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "unbounded-ent@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	nowStr := now.Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionSync, reg.User.ID); err != nil {
		t.Fatalf("update user plan: %v", err)
	}
	if _, err := db.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_unbounded_ent', ?, 'stripe', 'ext_unbounded_ent', ?, 'active', NULL, NULL, ?, ?)`,
		reg.User.ID, config.PlanCompanionSync, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert unbounded sub: %v", err)
	}

	entSvc := NewService(db, cfg, ring)
	entSvc.SetClock(func() time.Time { return now })
	issued, err := entSvc.IssueForUser(ctx, reg.User.ID)
	if err != nil {
		t.Fatalf("issue now: %v", err)
	}
	if issued.Claims.Plan != config.PlanFree {
		t.Fatalf("unbounded active subscription minted plan = %q, want %q", issued.Claims.Plan, config.PlanFree)
	}

	entSvc.SetClock(func() time.Time { return now.AddDate(10, 0, 0) })
	futureIssued, err := entSvc.IssueForUser(ctx, reg.User.ID)
	if err != nil {
		t.Fatalf("issue +10y: %v", err)
	}
	if futureIssued.Claims.Plan != config.PlanFree {
		t.Fatalf("unbounded active subscription (+10y) minted plan = %q, want %q", futureIssued.Claims.Plan, config.PlanFree)
	}
}

func TestOutOfHorizonPeriodEndAndGraceCappedAtEntitlement(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, "sqlite://:memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	ring := NewKeyRing()
	if _, err := ring.Rotate("k1-horizon"); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	authSvc := auth.NewService(db, cfg)
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "horizon-ent@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	nowStr := now.Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_ent_2999', ?, 'stripe', 'ext_ent_2999', ?, 'active', '2999-01-01T00:00:00Z', '2999-02-01T00:00:00Z', ?, ?)`,
		reg.User.ID, config.PlanCompanionPro, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert 2999 sub: %v", err)
	}

	entSvc := NewService(db, cfg, ring)
	entSvc.SetClock(func() time.Time { return now })
	issued, err := entSvc.IssueForUser(ctx, reg.User.ID)
	if err != nil || issued.Claims.Plan != config.PlanFree {
		t.Fatalf("year 2999 period must mint PlanFree, got issued=%+v err=%v", issued, err)
	}

	// Even in year 2050, far-future row must still resolve strictly to PlanFree.
	entSvc.SetClock(func() time.Time { return time.Date(2050, 1, 1, 0, 0, 0, 0, time.UTC) })
	issued2050, err := entSvc.IssueForUser(ctx, reg.User.ID)
	if err != nil || issued2050.Claims.Plan != config.PlanFree {
		t.Fatalf("year 2050 check must mint PlanFree, got issued=%+v err=%v", issued2050, err)
	}
}
