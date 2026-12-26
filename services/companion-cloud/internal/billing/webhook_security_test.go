package billing

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/entitlement"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func setupBillingSecurityTestEnv(t *testing.T) (*Service, *auth.Service, *entitlement.Service, *storage.DB, *time.Time) {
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
		DefaultProvider:        "redeem_code",
		LemonSqueezyWebhookKey: "ls-secret-key",
		LemonSqueezyVariantPlans: map[string]string{
			"var_sync": config.PlanCompanionSync,
			"var_pro":  config.PlanCompanionPro,
		},
		PaddleWebhookSecret: "pdl-secret-key",
		PaddlePricePlans: map[string]string{
			"pri_sync": config.PlanCompanionSync,
			"pri_pro":  config.PlanCompanionPro,
		},
		StripeWebhookSecret: "whsec_test_secret",
		StripePricePlans: map[string]string{
			"price_sync": config.PlanCompanionSync,
			"price_pro":  config.PlanCompanionPro,
		},
	}

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	authSvc := auth.NewService(db, cfg)
	authSvc.SetClock(clock)
	billSvc := NewService(db, cfg)
	billSvc.SetClock(clock)

	ring := entitlement.NewKeyRing()
	if _, err := ring.Rotate("k1-sec-test"); err != nil {
		t.Fatalf("rotate keyring: %v", err)
	}
	entSvc := entitlement.NewService(db, cfg, ring)
	entSvc.SetClock(clock)

	return billSvc, authSvc, entSvc, db, &now
}

func registerFreeUser(t *testing.T, authSvc *auth.Service, email string) (userID, accessToken string) {
	t.Helper()
	reg, err := authSvc.Register(context.Background(), auth.RegisterRequest{
		Email:    email,
		Password: "strong-password-1234",
	})
	if err != nil {
		t.Fatalf("register %s: %v", email, err)
	}
	return reg.User.ID, reg.AccessToken
}

func stripeHeaders(now time.Time, body []byte) http.Header {
	ts := strconv.FormatInt(now.Unix(), 10)
	sig := signHMAC("whsec_test_secret", []byte(ts+"."+string(body)))
	return http.Header{"Stripe-Signature": []string{"t=" + ts + ",v1=" + sig}}
}

func paddleHeaders(now time.Time, body []byte) http.Header {
	ts := strconv.FormatInt(now.Unix(), 10)
	sig := signHMAC("pdl-secret-key", []byte(ts+":"+string(body)))
	return http.Header{"Paddle-Signature": []string{"ts=" + ts + ";h1=" + sig}}
}

func lemonHeaders(body []byte) http.Header {
	return http.Header{"X-Signature": []string{signHMAC("ls-secret-key", body)}}
}

func assertUserPlan(t *testing.T, authSvc *auth.Service, entSvc *entitlement.Service, userID, token, wantPlan string) {
	t.Helper()
	ctx := context.Background()
	principal, err := authSvc.Authenticate(ctx, token)
	if err != nil {
		t.Fatalf("authenticate: %v", err)
	}
	if principal.Plan != wantPlan {
		t.Fatalf("auth.Authenticate plan = %q, want %q", principal.Plan, wantPlan)
	}
	issued, err := entSvc.IssueForUser(ctx, userID)
	if err != nil {
		t.Fatalf("entitlement.IssueForUser: %v", err)
	}
	if issued.Claims.Plan != wantPlan {
		t.Fatalf("entitlement.IssueForUser plan = %q, want %q", issued.Claims.Plan, wantPlan)
	}
}

func assertNoSubscriptionRows(t *testing.T, db *storage.DB, userID string) {
	t.Helper()
	var count int
	if err := db.QueryRow(context.Background(), `SELECT COUNT(*) FROM subscriptions WHERE user_id = ?`, userID).Scan(&count); err != nil {
		t.Fatalf("count subscriptions: %v", err)
	}
	if count != 0 {
		t.Fatalf("expected 0 subscription rows for user %s, got %d", userID, count)
	}
}

// TestNonPaymentWebhooksNeverUpgradeFreeUsers reproduces the P0 billing
// escalation vector across Stripe, Paddle, and LemonSqueezy and verifies that
// free users remain on PlanFree immediately and 10 years later.
func TestNonPaymentWebhooksNeverUpgradeFreeUsers(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)

	stripeUID, stripeTok := registerFreeUser(t, authSvc, "stripe-free@example.com")
	paddleUID, paddleTok := registerFreeUser(t, authSvc, "paddle-free@example.com")
	lsUID, lsTok := registerFreeUser(t, authSvc, "ls-free@example.com")

	// 1. Stripe checkout.session.expired (unpaid abandoned checkout).
	stripeBody := []byte(fmt.Sprintf(`{
		"id":"evt_str_expired_1",
		"type":"checkout.session.expired",
		"data":{"object":{"id":"cs_expired_1","client_reference_id":%q,"status":"expired","payment_status":"unpaid"}}
	}`, stripeUID))
	strRes, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, stripeBody), stripeBody)
	if err != nil {
		t.Fatalf("stripe checkout.session.expired returned error: %v", err)
	}
	if strRes.Processed || strRes.Event.Status == "active" || strRes.Event.Plan == config.PlanCompanionSync || strRes.Event.Plan == config.PlanCompanionPro {
		t.Fatalf("stripe checkout.session.expired must be ignored and non-active: res=%+v event=%+v", strRes, strRes.Event)
	}
	assertNoSubscriptionRows(t, db, stripeUID)
	assertUserPlan(t, authSvc, entSvc, stripeUID, stripeTok, config.PlanFree)

	// 2. Paddle transaction.payment_failed (status: "billed") fails closed with retryable
	// unresolved-target error without committing billing_events or upgrading the free account.
	paddleBody := []byte(fmt.Sprintf(`{
		"event_id":"evt_pdl_failed_1",
		"event_type":"transaction.payment_failed",
		"data":{"id":"txn_failed_1","status":"billed","custom_data":{"user_id":%q}}
	}`, paddleUID))
	pdlRes, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, paddleBody), paddleBody)
	if !errors.Is(err, ErrUnresolvedWebhookTarget) || pdlRes != nil {
		t.Fatalf("paddle transaction.payment_failed expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", pdlRes, err)
	}
	assertNoSubscriptionRows(t, db, paddleUID)
	assertUserPlan(t, authSvc, entSvc, paddleUID, paddleTok, config.PlanFree)

	// 3. LemonSqueezy order_refunded (status: "refunded") fails closed with retryable
	// unresolved-target error without committing billing_events or upgrading the free account.
	lsBody := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"order_refunded","webhook_id":"wh_ls_refund_1","custom_data":{"user_id":%q}},
		"data":{"id":"ord_refund_1","attributes":{"status":"refunded"}}
	}`, lsUID))
	lsRes, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(lsBody), lsBody)
	if !errors.Is(err, ErrUnresolvedWebhookTarget) || lsRes != nil {
		t.Fatalf("lemon_squeezy order_refunded expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", lsRes, err)
	}
	assertNoSubscriptionRows(t, db, lsUID)
	assertUserPlan(t, authSvc, entSvc, lsUID, lsTok, config.PlanFree)

	// Advance clock +10 years and verify all three users still resolve strictly to PlanFree.
	*now = now.AddDate(10, 0, 0)
	assertUserPlan(t, authSvc, entSvc, stripeUID, stripeTok, config.PlanFree)
	assertUserPlan(t, authSvc, entSvc, paddleUID, paddleTok, config.PlanFree)
	assertUserPlan(t, authSvc, entSvc, lsUID, lsTok, config.PlanFree)
}

func TestStripeWebhookFailClosedMatrixForFreeUsers(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Unix()

	cases := []struct {
		name             string
		expectUnresolved bool
		body             func(uid string) string
	}{
		{
			name: "checkout_completed_unpaid",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s1","type":"checkout.session.completed","data":{"object":{"id":"cs_1","client_reference_id":%q,"status":"complete","payment_status":"unpaid","current_period_end":%d,"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid, futureEnd)
			},
		},
		{
			name: "checkout_completed_missing_payment_status",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s2","type":"checkout.session.completed","data":{"object":{"id":"cs_2","client_reference_id":%q,"status":"complete","current_period_end":%d,"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid, futureEnd)
			},
		},
		{
			name: "checkout_completed_paid_unmapped_price",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s3","type":"checkout.session.completed","data":{"object":{"id":"cs_3","client_reference_id":%q,"status":"complete","payment_status":"paid","current_period_end":%d,"metadata":{"plan":"companion_pro"},"items":{"data":[{"price":{"id":"price_unknown"}}]}}}}`, uid, futureEnd)
			},
		},
		{
			name: "checkout_completed_paid_missing_period_end",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s4","type":"checkout.session.completed","data":{"object":{"id":"cs_4","client_reference_id":%q,"status":"complete","payment_status":"paid","items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid)
			},
		},
		{
			name: "checkout_async_payment_failed",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s5","type":"checkout.session.async_payment_failed","data":{"object":{"id":"cs_5","client_reference_id":%q,"status":"complete","payment_status":"unpaid"}}}`, uid)
			},
		},
		{
			name:             "charge_refunded_free_user",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s6","type":"charge.refunded","data":{"object":{"id":"ch_6","status":"succeeded","refunded":true,"metadata":{"user_id":%q}}}}`, uid)
			},
		},
		{
			name:             "invoice_payment_failed_free_user",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s7","type":"invoice.payment_failed","data":{"object":{"id":"in_7","subscription":"sub_7","status":"open","metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid)
			},
		},
		{
			name: "invoice_paid_with_paid_false",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s8","type":"invoice.paid","data":{"object":{"id":"in_8","subscription":"sub_8","status":"open","paid":false,"current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, futureEnd, uid)
			},
		},
		{
			name: "subscription_created_incomplete",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s9","type":"customer.subscription.created","data":{"object":{"id":"sub_9","status":"incomplete","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, futureEnd, uid)
			},
		},
		{
			name: "subscription_created_incomplete_expired",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s10","type":"customer.subscription.created","data":{"object":{"id":"sub_10","status":"incomplete_expired","metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid)
			},
		},
		{
			name: "subscription_created_past_due",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s11","type":"customer.subscription.created","data":{"object":{"id":"sub_11","status":"past_due","metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid)
			},
		},
		{
			name: "subscription_created_unpaid",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s12","type":"customer.subscription.created","data":{"object":{"id":"sub_12","status":"unpaid","metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid)
			},
		},
		{
			name: "subscription_created_paused",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s13","type":"customer.subscription.created","data":{"object":{"id":"sub_13","status":"paused","metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid)
			},
		},
		{
			name: "subscription_created_canceled",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s14","type":"customer.subscription.created","data":{"object":{"id":"sub_14","status":"canceled","metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, uid)
			},
		},
		{
			name: "subscription_created_unknown_status",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s15","type":"customer.subscription.created","data":{"object":{"id":"sub_15","status":"some_new_status","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, futureEnd, uid)
			},
		},
		{
			name: "subscription_created_missing_price_tampered_metadata_plan",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s16","type":"customer.subscription.created","data":{"object":{"id":"sub_16","status":"active","current_period_end":%d,"metadata":{"user_id":%q,"plan":"self_hosted"}}}}`, futureEnd, uid)
			},
		},
		{
			name:             "subscription_deleted_free_user",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s17","type":"customer.subscription.deleted","data":{"object":{"id":"sub_17","status":"canceled","metadata":{"user_id":%q}}}}`, uid)
			},
		},
		{
			name: "unknown_event_type",
			body: func(uid string) string {
				return fmt.Sprintf(`{"id":"evt_s18","type":"payment_intent.created","data":{"object":{"id":"pi_18","status":"requires_payment_method","metadata":{"user_id":%q}}}}`, uid)
			},
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			uid, tok := registerFreeUser(t, authSvc, fmt.Sprintf("stripe-case-%d@example.com", i))
			body := []byte(tc.body(uid))
			res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, body), body)
			if tc.expectUnresolved {
				if !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
					t.Fatalf("expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
				}
			} else {
				if err != nil {
					t.Fatalf("HandleWebhook error: %v", err)
				}
				if res.Processed {
					t.Fatalf("expected non-processed ignored webhook, got res=%+v event=%+v", res, res.Event)
				}
				if !res.Ignored || res.Event.Status == "active" {
					t.Fatalf("expected ignored non-active event, got res=%+v event=%+v", res, res.Event)
				}
			}
			assertNoSubscriptionRows(t, db, uid)
			assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		})
	}
}

func TestPaddleWebhookFailClosedMatrixForFreeUsers(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)

	cases := []struct {
		name             string
		expectUnresolved bool
		body             func(uid string) string
	}{
		{
			name:             "transaction_payment_failed_billed",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p1","event_type":"transaction.payment_failed","data":{"id":"txn_1","status":"billed","custom_data":{"user_id":%q}}}`, uid)
			},
		},
		{
			name: "transaction_completed_with_billed_status",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p2","event_type":"transaction.completed","data":{"id":"txn_2","status":"billed","custom_data":{"user_id":%q},"billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}}`, uid, futureEnd)
			},
		},
		{
			name: "transaction_completed_unmapped_price",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p3","event_type":"transaction.completed","data":{"id":"txn_3","status":"completed","custom_data":{"user_id":%q,"plan":"companion_pro"},"billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_unknown"}}]}}`, uid, futureEnd)
			},
		},
		{
			name: "transaction_completed_missing_period_end",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p4","event_type":"transaction.completed","data":{"id":"txn_4","status":"completed","custom_data":{"user_id":%q},"items":[{"price":{"id":"pri_pro"}}]}}`, uid)
			},
		},
		{
			name: "subscription_created_paused",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p5","event_type":"subscription.created","data":{"id":"sub_p5","status":"paused","custom_data":{"user_id":%q},"current_billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_sync"}}]}}`, uid, futureEnd)
			},
		},
		{
			name: "subscription_created_past_due",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p6","event_type":"subscription.created","data":{"id":"sub_p6","status":"past_due","custom_data":{"user_id":%q},"items":[{"price":{"id":"pri_sync"}}]}}`, uid)
			},
		},
		{
			name: "subscription_created_canceled",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p7","event_type":"subscription.created","data":{"id":"sub_p7","status":"canceled","custom_data":{"user_id":%q},"items":[{"price":{"id":"pri_sync"}}]}}`, uid)
			},
		},
		{
			name: "subscription_created_unknown_status",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p8","event_type":"subscription.created","data":{"id":"sub_p8","status":"unexpected_state","custom_data":{"user_id":%q},"current_billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_sync"}}]}}`, uid, futureEnd)
			},
		},
		{
			name: "subscription_activated_tampered_custom_plan_no_price",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p9","event_type":"subscription.activated","data":{"id":"sub_p9","status":"active","custom_data":{"user_id":%q,"plan":"self_hosted"},"current_billing_period":{"ends_at":%q}}}`, uid, futureEnd)
			},
		},
		{
			name:             "subscription_canceled_free_user",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p10","event_type":"subscription.canceled","data":{"id":"sub_p10","status":"canceled","custom_data":{"user_id":%q}}}`, uid)
			},
		},
		{
			name:             "adjustment_refund_free_user",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p11","event_type":"adjustment.created","data":{"id":"adj_11","action":"refund","status":"approved","custom_data":{"user_id":%q}}}`, uid)
			},
		},
		{
			name: "unknown_event_type",
			body: func(uid string) string {
				return fmt.Sprintf(`{"event_id":"evt_p12","event_type":"transaction.created","data":{"id":"txn_12","status":"draft","custom_data":{"user_id":%q}}}`, uid)
			},
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			uid, tok := registerFreeUser(t, authSvc, fmt.Sprintf("paddle-case-%d@example.com", i))
			body := []byte(tc.body(uid))
			res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, body), body)
			if tc.expectUnresolved {
				if !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
					t.Fatalf("expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
				}
			} else {
				if err != nil {
					t.Fatalf("HandleWebhook error: %v", err)
				}
				if res.Processed {
					t.Fatalf("expected non-processed ignored webhook, got res=%+v event=%+v", res, res.Event)
				}
				if !res.Ignored || res.Event.Status == "active" {
					t.Fatalf("expected ignored non-active event, got res=%+v event=%+v", res, res.Event)
				}
			}
			assertNoSubscriptionRows(t, db, uid)
			assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		})
	}
}

func TestLemonSqueezyWebhookFailClosedMatrixForFreeUsers(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)

	cases := []struct {
		name             string
		expectUnresolved bool
		body             func(uid string) string
	}{
		{
			name:             "order_refunded",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"order_refunded","webhook_id":"wh_l1","custom_data":{"user_id":%q}},"data":{"id":"ord_1","attributes":{"status":"refunded"}}}`, uid)
			},
		},
		{
			name: "order_created_non_subscription",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"order_created","webhook_id":"wh_l2","custom_data":{"user_id":%q}},"data":{"id":"ord_2","attributes":{"status":"paid","variant_id":"var_pro"}}}`, uid)
			},
		},
		{
			name:             "subscription_payment_failed_free_user",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_payment_failed","webhook_id":"wh_l3","custom_data":{"user_id":%q}},"data":{"id":"inv_3","attributes":{"subscription_id":"sub_l3","status":"pending","variant_id":"var_pro"}}}`, uid)
			},
		},
		{
			name:             "subscription_payment_refunded_free_user",
			expectUnresolved: true,
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_payment_refunded","webhook_id":"wh_l4","custom_data":{"user_id":%q}},"data":{"id":"inv_4","attributes":{"subscription_id":"sub_l4","status":"refunded"}}}`, uid)
			},
		},
		{
			name: "subscription_created_unpaid",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l5","custom_data":{"user_id":%q}},"data":{"id":"sub_l5","attributes":{"status":"unpaid","variant_id":"var_pro","renews_at":%q}}}`, uid, futureEnd)
			},
		},
		{
			name: "subscription_created_past_due",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l6","custom_data":{"user_id":%q}},"data":{"id":"sub_l6","attributes":{"status":"past_due","variant_id":"var_pro"}}}`, uid)
			},
		},
		{
			name: "subscription_created_paused",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l7","custom_data":{"user_id":%q}},"data":{"id":"sub_l7","attributes":{"status":"paused","variant_id":"var_pro"}}}`, uid)
			},
		},
		{
			name: "subscription_created_cancelled",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l8","custom_data":{"user_id":%q}},"data":{"id":"sub_l8","attributes":{"status":"cancelled","variant_id":"var_pro"}}}`, uid)
			},
		},
		{
			name: "subscription_created_expired",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l9","custom_data":{"user_id":%q}},"data":{"id":"sub_l9","attributes":{"status":"expired","variant_id":"var_pro"}}}`, uid)
			},
		},
		{
			name: "subscription_created_unknown_status",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l10","custom_data":{"user_id":%q}},"data":{"id":"sub_l10","attributes":{"status":"mystery","variant_id":"var_pro","renews_at":%q}}}`, uid, futureEnd)
			},
		},
		{
			name: "subscription_created_unmapped_variant_tampered_plan",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l11","custom_data":{"user_id":%q,"plan":"companion_pro"}},"data":{"id":"sub_l11","attributes":{"status":"active","variant_id":"var_unknown","renews_at":%q}}}`, uid, futureEnd)
			},
		},
		{
			name: "subscription_created_missing_period_end",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_created","webhook_id":"wh_l12","custom_data":{"user_id":%q}},"data":{"id":"sub_l12","attributes":{"status":"active","variant_id":"var_pro"}}}`, uid)
			},
		},
		{
			name: "subscription_payment_success_with_refunded_status",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"subscription_payment_success","webhook_id":"wh_l13","custom_data":{"user_id":%q}},"data":{"id":"inv_13","attributes":{"subscription_id":"sub_l13","status":"refunded","refunded":true,"variant_id":"var_pro","renews_at":%q}}}`, uid, futureEnd)
			},
		},
		{
			name: "unknown_event_type",
			body: func(uid string) string {
				return fmt.Sprintf(`{"meta":{"event_name":"license_key_created","webhook_id":"wh_l14","custom_data":{"user_id":%q}},"data":{"id":"lk_14","attributes":{"status":"active"}}}`, uid)
			},
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			uid, tok := registerFreeUser(t, authSvc, fmt.Sprintf("ls-case-%d@example.com", i))
			body := []byte(tc.body(uid))
			res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(body), body)
			if tc.expectUnresolved {
				if !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
					t.Fatalf("expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
				}
			} else {
				if err != nil {
					t.Fatalf("HandleWebhook error: %v", err)
				}
				if res.Processed {
					t.Fatalf("expected non-processed ignored webhook, got res=%+v event=%+v", res, res.Event)
				}
				if !res.Ignored || res.Event.Status == "active" {
					t.Fatalf("expected ignored non-active event, got res=%+v event=%+v", res, res.Event)
				}
			}
			assertNoSubscriptionRows(t, db, uid)
			assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		})
	}
}

func TestPaidSubscriptionLifecycleDowngradeRefundAndRenewalAcrossAllProviders(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)

	// --- 1. Stripe lifecycle: paid checkout -> payment_failed -> renewal -> charge.refunded ---
	t.Run("stripe_paid_fail_renew_refund", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "stripe-life@example.com")
		period1 := now.Add(30 * 24 * time.Hour).Unix()
		period2 := now.Add(60 * 24 * time.Hour).Unix()

		checkoutPaid := []byte(fmt.Sprintf(`{
			"id":"evt_str_life_1","type":"checkout.session.completed","created":%d,
			"data":{"object":{"id":"cs_life_1","subscription":"sub_str_life","customer":"cus_str_life","client_reference_id":%q,"status":"complete","payment_status":"paid","current_period_end":%d,"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now.Unix(), uid, period1))
		res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, checkoutPaid), checkoutPaid)
		if err != nil || !res.Processed {
			t.Fatalf("stripe paid checkout failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Payment failure moves existing subscription to past_due without losing paid period.
		payFail := []byte(fmt.Sprintf(`{
			"id":"evt_str_life_2","type":"invoice.payment_failed","created":%d,
			"data":{"object":{"id":"in_fail_2","subscription":"sub_str_life","customer":"cus_str_life","status":"open"}}
		}`, now.Unix()+10))
		res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, payFail), payFail)
		if err != nil || !res.Processed {
			t.Fatalf("stripe payment_failed failed: res=%+v err=%v", res, err)
		}
		sub, err := billSvc.GetUserSubscription(ctx, uid)
		if err != nil || sub.Status != "past_due" || sub.Plan != config.PlanCompanionPro {
			t.Fatalf("expected past_due companion_pro, got %+v err=%v", sub, err)
		}

		// Renewal invoice.paid restores active status, extends period_end, and records charge/invoice linkage.
		renew := []byte(fmt.Sprintf(`{
			"id":"evt_str_life_3","type":"invoice.paid","created":%d,
			"data":{"object":{"id":"in_paid_3","subscription":"sub_str_life","customer":"cus_str_life","charge":"ch_refund_4","payment_intent":"pi_life_3","status":"paid","paid":true,"lines":{"data":[{"period":{"end":%d}}]}}}
		}`, now.Unix()+20, period2))
		res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, renew), renew)
		if err != nil || !res.Processed {
			t.Fatalf("stripe invoice.paid failed: res=%+v err=%v", res, err)
		}
		sub, err = billSvc.GetUserSubscription(ctx, uid)
		if err != nil || sub.Status != "active" || sub.Plan != config.PlanCompanionPro || sub.CurrentPeriodEnd == nil || sub.CurrentPeriodEnd.Unix() != period2 {
			t.Fatalf("expected renewed active companion_pro until %d, got %+v err=%v", period2, sub, err)
		}

		// Refund with real Stripe Charge linkage (and NO metadata) immediately revokes paid access to PlanFree.
		refund := []byte(fmt.Sprintf(`{
			"id":"evt_str_life_4","type":"charge.refunded","created":%d,
			"data":{"object":{"id":"ch_refund_4","invoice":"in_paid_3","customer":"cus_str_life","payment_intent":"pi_life_3","status":"succeeded","refunded":true}}
		}`, now.Unix()+30))
		res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, refund), refund)
		if err != nil || !res.Processed {
			t.Fatalf("stripe charge.refunded failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		// Replay of refund is idempotent duplicate.
		replay, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, refund), refund)
		if err != nil || replay.Processed || !replay.Duplicate {
			t.Fatalf("expected duplicate replay, got %+v err=%v", replay, err)
		}
	})

	// --- 2. Paddle lifecycle: transaction.completed -> paused -> resumed -> adjustment refund ---
	t.Run("paddle_paid_pause_resume_refund", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "paddle-life@example.com")
		period1 := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)
		period2 := now.Add(60 * 24 * time.Hour).Format(time.RFC3339)

		txDone := []byte(fmt.Sprintf(`{
			"event_id":"evt_pdl_life_1","event_type":"transaction.completed",
			"data":{"id":"txn_life_1","subscription_id":"sub_pdl_life","status":"completed","custom_data":{"user_id":%q},"billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_sync"}}]}
		}`, uid, period1))
		res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, txDone), txDone)
		if err != nil || !res.Processed {
			t.Fatalf("paddle transaction.completed failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionSync)

		// Pause downgrades immediately to PlanFree.
		paused := []byte(`{
			"event_id":"evt_pdl_life_2","event_type":"subscription.paused",
			"data":{"id":"sub_pdl_life","status":"paused"}
		}`)
		res, err = billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, paused), paused)
		if err != nil || !res.Processed {
			t.Fatalf("paddle subscription.paused failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		// Resume reactivates subscription.
		resumed := []byte(fmt.Sprintf(`{
			"event_id":"evt_pdl_life_3","event_type":"subscription.resumed",
			"data":{"id":"sub_pdl_life","status":"active","current_billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}
		}`, period2))
		res, err = billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, resumed), resumed)
		if err != nil || !res.Processed {
			t.Fatalf("paddle subscription.resumed failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Refund adjustment revokes immediately to PlanFree.
		refund := []byte(`{
			"event_id":"evt_pdl_life_4","event_type":"adjustment.created",
			"data":{"id":"adj_life_4","subscription_id":"sub_pdl_life","action":"refund","status":"approved"}
		}`)
		res, err = billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, refund), refund)
		if err != nil || !res.Processed {
			t.Fatalf("paddle adjustment refund failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	})

	// --- 3. LemonSqueezy lifecycle: subscription_created -> payment_failed -> payment_success -> order_refunded ---
	t.Run("lemonsqueezy_paid_fail_renew_refund", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "ls-life@example.com")
		period1 := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)
		period2 := now.Add(60 * 24 * time.Hour).Format(time.RFC3339)

		created := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"subscription_created","webhook_id":"wh_ls_life_1","custom_data":{"user_id":%q}},
			"data":{"type":"subscriptions","id":"sub_ls_life","attributes":{"status":"active","order_id":4001,"customer_id":9001,"variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
		}`, uid, period1, now.Format(time.RFC3339)))
		res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(created), created)
		if err != nil || !res.Processed {
			t.Fatalf("ls subscription_created failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Payment failure transitions existing subscription to past_due.
		payFail := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"subscription_payment_failed","webhook_id":"wh_ls_life_2"},
			"data":{"type":"subscription-invoices","id":"inv_ls_2","attributes":{"subscription_id":"sub_ls_life","customer_id":9001,"status":"pending","updated_at":%q}}
		}`, now.Add(10*time.Second).Format(time.RFC3339)))
		res, err = billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(payFail), payFail)
		if err != nil || !res.Processed {
			t.Fatalf("ls payment_failed failed: res=%+v err=%v", res, err)
		}
		sub, err := billSvc.GetUserSubscription(ctx, uid)
		if err != nil || sub.Status != "past_due" {
			t.Fatalf("expected past_due, got %+v err=%v", sub, err)
		}

		// Real documented LemonSqueezy Subscription Invoice payload has NO renews_at;
		// subscription_payment_success recovers past_due -> active, and subscription_updated extends renews_at.
		renewInv := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"subscription_payment_success","webhook_id":"wh_ls_life_3"},
			"data":{"type":"subscription-invoices","id":"inv_ls_3","attributes":{"subscription_id":"sub_ls_life","customer_id":9001,"billing_reason":"renewal","status":"paid","refunded":false,"updated_at":%q}}
		}`, now.Add(20*time.Second).Format(time.RFC3339)))
		res, err = billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(renewInv), renewInv)
		if err != nil || !res.Processed {
			t.Fatalf("ls payment_success failed: res=%+v err=%v", res, err)
		}
		renewSub := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"subscription_updated","webhook_id":"wh_ls_life_3b"},
			"data":{"type":"subscriptions","id":"sub_ls_life","attributes":{"status":"active","order_id":4001,"customer_id":9001,"variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
		}`, period2, now.Add(25*time.Second).Format(time.RFC3339)))
		res, err = billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(renewSub), renewSub)
		if err != nil || !res.Processed {
			t.Fatalf("ls subscription_updated renewal failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Order refund matching the subscription's order_id (4001) immediately revokes paid access to PlanFree.
		refund := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"order_refunded","webhook_id":"wh_ls_life_4","custom_data":{"user_id":%q}},
			"data":{"type":"orders","id":"4001","attributes":{"status":"refunded","refunded":true,"updated_at":%q}}
		}`, uid, now.Add(30*time.Second).Format(time.RFC3339)))
		res, err = billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(refund), refund)
		if err != nil || !res.Processed {
			t.Fatalf("ls order_refunded failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	})

	// --- 4. Canceled subscription honors remaining paid period without extending grace ---
	t.Run("canceled_subscription_downgrades_after_period_end", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "cancel-life@example.com")
		periodEnd := now.Add(5 * 24 * time.Hour)

		created := []byte(fmt.Sprintf(`{
			"id":"evt_str_cancel_1","type":"customer.subscription.created",
			"data":{"object":{"id":"sub_str_cancel","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
		}`, periodEnd.Unix(), uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, created), created); err != nil {
			t.Fatalf("create sub: %v", err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionSync)

		deleted := []byte(fmt.Sprintf(`{
			"id":"evt_str_cancel_2","type":"customer.subscription.deleted",
			"data":{"object":{"id":"sub_str_cancel","status":"canceled","current_period_end":%d,"metadata":{"user_id":%q}}}
		}`, periodEnd.Unix(), uid))
		res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, deleted), deleted)
		if err != nil || !res.Processed {
			t.Fatalf("delete sub: res=%+v err=%v", res, err)
		}
		// Still within paid period -> retains companion_sync.
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionSync)

		// 1 second after paid period end -> immediately PlanFree (no extra 14d grace on cancel).
		*now = periodEnd.Add(time.Second)
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	})
}
