package billing

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func setupBillingTestEnv(t *testing.T) (*Service, *auth.Service, *storage.DB) {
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
	cfg.Mode = config.ModeCloud
	cfg.Billing = config.BillingConfig{
		DefaultProvider:          "redeem_code",
		LemonSqueezyWebhookKey:   "ls-secret-key",
		LemonSqueezyVariantPlans: map[string]string{"var_pro": config.PlanCompanionPro},
		PaddleWebhookSecret:      "pdl-secret-key",
		PaddlePricePlans:         map[string]string{"pri_sync": config.PlanCompanionSync},
		StripeWebhookSecret:      "whsec_test_secret",
		StripePricePlans:         map[string]string{"price_pro": config.PlanCompanionPro},
	}
	authSvc := auth.NewService(db, cfg)
	authSvc.SetScryptCostForTest(128)
	billSvc := NewService(db, cfg)
	return billSvc, authSvc, db
}

func TestRedeemCodeConcurrentAntiDoubleSpend(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	billSvc, authSvc, _ := setupBillingTestEnv(t)

	codes, err := billSvc.RedeemProvider().CreateBatch(ctx, BatchCreateRequest{
		Plan:         config.PlanCompanionPro,
		DurationDays: 30,
		Count:        1,
		MaxUses:      1,
		Prefix:       "PRO",
	})
	if err != nil || len(codes) != 1 {
		t.Fatalf("create batch: %v, len=%d", err, len(codes))
	}
	code := codes[0]

	const racers = 8
	userIDs := make([]string, racers)
	var regWG sync.WaitGroup
	regErrs := make([]error, racers)
	for i := 0; i < racers; i++ {
		regWG.Add(1)
		go func(idx int) {
			defer regWG.Done()
			reg, err := authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("racer%d@example.com", idx),
				Password: "strong-password-123",
			})
			if err != nil {
				regErrs[idx] = err
				return
			}
			userIDs[idx] = reg.User.ID
		}(i)
	}
	regWG.Wait()
	for i, err := range regErrs {
		if err != nil {
			t.Fatalf("register racer %d: %v", i, err)
		}
	}

	var (
		wg        sync.WaitGroup
		succeeded atomic.Int32
		exhausted atomic.Int32
		start     = make(chan struct{})
	)
	for _, uid := range userIDs {
		wg.Add(1)
		go func(userID string) {
			defer wg.Done()
			<-start
			_, err := billSvc.Redeem(ctx, userID, code)
			if err == nil {
				succeeded.Add(1)
			} else if errors.Is(err, ErrRedeemCodeExhausted) {
				exhausted.Add(1)
			} else {
				t.Errorf("unexpected redeem error: %v", err)
			}
		}(uid)
	}
	close(start)
	wg.Wait()

	if succeeded.Load() != 1 {
		t.Fatalf("succeeded = %d, want strictly 1 (no double-spend)", succeeded.Load())
	}
	if exhausted.Load() != racers-1 {
		t.Fatalf("exhausted = %d, want %d", exhausted.Load(), racers-1)
	}
}

func TestRedeemCodeExpiredRejected(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	billSvc, authSvc, _ := setupBillingTestEnv(t)
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	billSvc.SetClock(func() time.Time { return now })

	expiredAt := now.Add(-time.Hour)
	codes, err := billSvc.RedeemProvider().CreateBatch(ctx, BatchCreateRequest{
		Plan:         config.PlanCompanionSync,
		DurationDays: 30,
		Count:        1,
		ExpiresAt:    &expiredAt,
	})
	if err != nil {
		t.Fatalf("create expired code: %v", err)
	}
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "late@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	if _, err := billSvc.Redeem(ctx, reg.User.ID, codes[0]); !errors.Is(err, ErrRedeemCodeExpired) {
		t.Fatalf("expected ErrRedeemCodeExpired, got %v", err)
	}
}

func TestLemonSqueezyPaddleStripeWebhooksAndIdempotency(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	billSvc, authSvc, _ := setupBillingTestEnv(t)
	fixedNow := time.Date(2026, 12, 13, 15, 0, 0, 0, time.UTC)
	billSvc.SetClock(func() time.Time { return fixedNow })

	emails := []string{"ls@example.com", "pdl@example.com", "str@example.com"}
	users := make([]*auth.AuthResponse, len(emails))
	regErrs := make([]error, len(emails))
	var regWG sync.WaitGroup
	for i, email := range emails {
		regWG.Add(1)
		go func(idx int, addr string) {
			defer regWG.Done()
			users[idx], regErrs[idx] = authSvc.Register(ctx, auth.RegisterRequest{Email: addr, Password: "password-1234"})
		}(i, email)
	}
	regWG.Wait()
	for i, err := range regErrs {
		if err != nil {
			t.Fatalf("register user%d: %v", i+1, err)
		}
	}
	user1, user2, user3 := users[0], users[1], users[2]

	// 1. Lemon Squeezy positive + negative + idempotent replay.
	lsBody := []byte(fmt.Sprintf(`{
		"meta": {"event_name":"subscription_created","webhook_id":"wh_ls_1","custom_data":{"user_id":%q}},
		"data": {"id":"sub_ls_99","attributes":{"status":"active","variant_id":"var_pro","renews_at":"2027-01-13T15:00:00Z"}}
	}`, user1.User.ID))
	lsBadHeaders := http.Header{"X-Signature": []string{"deadbeef"}}
	if _, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lsBadHeaders, lsBody); !errors.Is(err, ErrInvalidWebhookSig) {
		t.Fatalf("lemon_squeezy bad signature expected ErrInvalidWebhookSig, got %v", err)
	}
	lsSig := signHMAC("ls-secret-key", lsBody)
	lsHeaders := http.Header{"X-Signature": []string{lsSig}}
	res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lsHeaders, lsBody)
	if err != nil || !res.Processed || res.Duplicate {
		t.Fatalf("lemon_squeezy valid webhook failed: %+v, %v", res, err)
	}
	replay, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lsHeaders, lsBody)
	if err != nil || replay.Processed || !replay.Duplicate {
		t.Fatalf("lemon_squeezy replay should be idempotent duplicate: %+v, %v", replay, err)
	}
	sub1, err := billSvc.GetUserSubscription(ctx, user1.User.ID)
	if err != nil || sub1.Plan != config.PlanCompanionPro || sub1.Status != "active" {
		t.Fatalf("user1 subscription mismatch: %+v, %v", sub1, err)
	}

	// 2. Paddle positive + negative (bad sig + stale timestamp) + secondary rotated h1.
	pdlBody := []byte(fmt.Sprintf(`{
		"event_id":"evt_pdl_1",
		"event_type":"subscription.activated",
		"data":{
			"id":"sub_pdl_42",
			"status":"active",
			"custom_data":{"user_id":%q},
			"current_billing_period":{"ends_at":"2027-01-13T15:00:00Z"},
			"items":[{"price":{"id":"pri_sync"}}]
		}
	}`, user2.User.ID))
	tsStr := strconv.FormatInt(fixedNow.Unix(), 10)
	pdlSig := signHMAC("pdl-secret-key", []byte(tsStr+":"+string(pdlBody)))
	if _, err := billSvc.HandleWebhook(ctx, "paddle", http.Header{
		"Paddle-Signature": []string{"ts=" + tsStr + ";h1=00000000"},
	}, pdlBody); !errors.Is(err, ErrInvalidWebhookSig) {
		t.Fatalf("paddle bad sig expected ErrInvalidWebhookSig, got %v", err)
	}
	oldTS := strconv.FormatInt(fixedNow.Add(-15*time.Minute).Unix(), 10)
	oldSig := signHMAC("pdl-secret-key", []byte(oldTS+":"+string(pdlBody)))
	if _, err := billSvc.HandleWebhook(ctx, "paddle", http.Header{
		"Paddle-Signature": []string{"ts=" + oldTS + ";h1=" + oldSig},
	}, pdlBody); !errors.Is(err, ErrWebhookTimestampSkew) {
		t.Fatalf("paddle stale timestamp expected ErrWebhookTimestampSkew, got %v", err)
	}
	pdlRes, err := billSvc.HandleWebhook(ctx, "paddle", http.Header{
		"Paddle-Signature": []string{"ts=" + tsStr + ";h1=badrotated;h1=" + pdlSig},
	}, pdlBody)
	if err != nil || !pdlRes.Processed {
		t.Fatalf("paddle valid webhook failed: %+v, %v", pdlRes, err)
	}
	sub2, err := billSvc.GetUserSubscription(ctx, user2.User.ID)
	if err != nil || sub2.Plan != config.PlanCompanionSync {
		t.Fatalf("user2 subscription mismatch: %+v, %v", sub2, err)
	}

	// 3. Stripe positive + negative (bad sig + tampered body + replay skew).
	strBody := []byte(fmt.Sprintf(`{
		"id":"evt_str_1",
		"type":"customer.subscription.created",
		"data":{
			"object":{
				"id":"sub_str_77",
				"status":"active",
				"current_period_end":1799852400,
				"metadata":{"user_id":%q},
				"items":{"data":[{"price":{"id":"price_pro"}}]}
			}
		}
	}`, user3.User.ID))
	strSig := signHMAC("whsec_test_secret", []byte(tsStr+"."+string(strBody)))
	if _, err := billSvc.HandleWebhook(ctx, "stripe", http.Header{
		"Stripe-Signature": []string{"t=" + tsStr + ",v1=deadbeef"},
	}, strBody); !errors.Is(err, ErrInvalidWebhookSig) {
		t.Fatalf("stripe bad sig expected ErrInvalidWebhookSig, got %v", err)
	}
	tamperedBody := append([]byte(nil), strBody...)
	tamperedBody[len(tamperedBody)-1] = ' '
	if _, err := billSvc.HandleWebhook(ctx, "stripe", http.Header{
		"Stripe-Signature": []string{"t=" + tsStr + ",v1=" + strSig},
	}, tamperedBody); !errors.Is(err, ErrInvalidWebhookSig) {
		t.Fatalf("stripe tampered body expected ErrInvalidWebhookSig, got %v", err)
	}
	strRes, err := billSvc.HandleWebhook(ctx, "stripe", http.Header{
		"Stripe-Signature": []string{"t=" + tsStr + ",v1=" + strSig},
	}, strBody)
	if err != nil || !strRes.Processed {
		t.Fatalf("stripe valid webhook failed: %+v, %v", strRes, err)
	}
	sub3, err := billSvc.GetUserSubscription(ctx, user3.User.ID)
	if err != nil || sub3.Plan != config.PlanCompanionPro {
		t.Fatalf("user3 subscription mismatch: %+v, %v", sub3, err)
	}
}

func signHMAC(secret string, payload []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(payload)
	return hex.EncodeToString(mac.Sum(nil))
}
