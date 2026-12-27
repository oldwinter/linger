package billing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/entitlement"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func getSubscriptionViaHTTP(t *testing.T, mux *http.ServeMux, token string) SubscriptionStatus {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/v1/billing/subscription", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("GET /v1/billing/subscription status=%d body=%s", rr.Code, rr.Body.String())
	}
	var got SubscriptionStatus
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode /v1/billing/subscription: %v", err)
	}
	return got
}

func TestPastDueCannotResurrectExpiredSubscriptionOrRollGrace(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)

	mux := http.NewServeMux()
	billSvc.RegisterRoutes(mux, authSvc)

	// 1. Expired subscription (50 days past period_end, 36 days past 14d grace)
	// must NEVER resurrect to companion_pro on 1 or 2 invoice.payment_failed webhooks.
	uid, tok := registerFreeUser(t, authSvc, "expired-pastdue@example.com")
	initialPeriodEnd := now.Add(30 * 24 * time.Hour)
	createBody := []byte(fmt.Sprintf(`{
		"id":"evt_pd_exp_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_pd_exp_1","customer":"cus_pd_exp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), initialPeriodEnd.Unix(), uid))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil || !res.Processed {
		t.Fatalf("create sub: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	// Advance clock 50 days past initialPeriodEnd (36 days past its 14d grace window).
	*now = initialPeriodEnd.Add(50 * 24 * time.Hour)
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	subBefore := getSubscriptionViaHTTP(t, mux, tok)
	if subBefore.Plan != config.PlanFree || subBefore.Status != "expired" {
		t.Fatalf("before payment_failed expected free/expired, got %+v", subBefore)
	}

	// First invoice.payment_failed carrying a failed renewal invoice's future period (+30d).
	failedRenewalEnd1 := now.Add(30 * 24 * time.Hour).Unix()
	failBody1 := []byte(fmt.Sprintf(`{
		"id":"evt_pd_exp_2","type":"invoice.payment_failed","created":%d,
		"data":{"object":{"id":"in_pd_exp_2","subscription":"sub_pd_exp_1","customer":"cus_pd_exp_1","status":"open","lines":{"data":[{"period":{"end":%d}}]}}}
	}`, now.Unix(), failedRenewalEnd1))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, failBody1), failBody1); err != nil || !res.Processed {
		t.Fatalf("first payment_failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	subAfter1 := getSubscriptionViaHTTP(t, mux, tok)
	if subAfter1.Plan != config.PlanFree || subAfter1.Status != "expired" {
		t.Fatalf("after 1st payment_failed expected free/expired, got %+v", subAfter1)
	}
	expectedGraceEnd := initialPeriodEnd.Add(config.DefaultGraceDays * 24 * time.Hour)
	if subAfter1.GraceUntil == nil || !subAfter1.GraceUntil.Equal(expectedGraceEnd) {
		t.Fatalf("after 1st payment_failed grace_until=%v, want %v", subAfter1.GraceUntil, expectedGraceEnd)
	}

	// Advance clock another 13 days and send a second invoice.payment_failed with future period.
	*now = now.Add(13 * 24 * time.Hour)
	failedRenewalEnd2 := now.Add(30 * 24 * time.Hour).Unix()
	failBody2 := []byte(fmt.Sprintf(`{
		"id":"evt_pd_exp_3","type":"invoice.payment_failed","created":%d,
		"data":{"object":{"id":"in_pd_exp_3","subscription":"sub_pd_exp_1","customer":"cus_pd_exp_1","status":"open","lines":{"data":[{"period":{"end":%d}}]}}}
	}`, now.Unix(), failedRenewalEnd2))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, failBody2), failBody2); err != nil || !res.Processed {
		t.Fatalf("second payment_failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	subAfter2 := getSubscriptionViaHTTP(t, mux, tok)
	if subAfter2.Plan != config.PlanFree || subAfter2.Status != "expired" {
		t.Fatalf("after 2nd payment_failed expected free/expired, got %+v", subAfter2)
	}
	if subAfter2.GraceUntil == nil || !subAfter2.GraceUntil.Equal(expectedGraceEnd) {
		t.Fatalf("after 2nd payment_failed grace_until=%v, want %v", subAfter2.GraceUntil, expectedGraceEnd)
	}

	// 2. Repeated payment_failed during an active grace window must NOT roll grace past period_end + maxGrace.
	uidRoll, tokRoll := registerFreeUser(t, authSvc, "rolling-grace@example.com")
	rollPeriodEnd := now.Add(10 * 24 * time.Hour)
	rollCreate := []byte(fmt.Sprintf(`{
		"id":"evt_pd_roll_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_pd_roll_1","customer":"cus_pd_roll_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), rollPeriodEnd.Unix(), uidRoll))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, rollCreate), rollCreate); err != nil || !res.Processed {
		t.Fatalf("create roll sub: res=%+v err=%v", res, err)
	}

	// At period_end + 5d (still within 14d grace), payment_failed keeps pro within original grace.
	*now = rollPeriodEnd.Add(5 * 24 * time.Hour)
	rollFail1 := []byte(fmt.Sprintf(`{
		"id":"evt_pd_roll_2","type":"invoice.payment_failed","created":%d,
		"data":{"object":{"id":"in_pd_roll_2","subscription":"sub_pd_roll_1","customer":"cus_pd_roll_1","status":"open","lines":{"data":[{"period":{"end":%d}}]}}}
	}`, now.Unix(), now.Add(30*24*time.Hour).Unix()))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, rollFail1), rollFail1); err != nil || !res.Processed {
		t.Fatalf("roll fail 1: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidRoll, tokRoll, config.PlanCompanionPro)

	// At period_end + 15d (1 day past original 14d grace), another payment_failed must NOT extend grace.
	*now = rollPeriodEnd.Add(15 * 24 * time.Hour)
	rollFail2 := []byte(fmt.Sprintf(`{
		"id":"evt_pd_roll_3","type":"invoice.payment_failed","created":%d,
		"data":{"object":{"id":"in_pd_roll_3","subscription":"sub_pd_roll_1","customer":"cus_pd_roll_1","status":"open","lines":{"data":[{"period":{"end":%d}}]}}}
	}`, now.Unix(), now.Add(30*24*time.Hour).Unix()))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, rollFail2), rollFail2); err != nil || !res.Processed {
		t.Fatalf("roll fail 2: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidRoll, tokRoll, config.PlanFree)
	rollSub := getSubscriptionViaHTTP(t, mux, tokRoll)
	if rollSub.Plan != config.PlanFree || rollSub.Status != "expired" {
		t.Fatalf("past original grace window expected free/expired, got %+v", rollSub)
	}
}

func TestOneOffRefundWithCustomerIDDoesNotRevokeActiveSubscription(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)
	futureISO := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)
	futureUnix := now.Add(30 * 24 * time.Hour).Unix()

	// 1. LemonSqueezy: unrelated one-off order_refunded and dispute_created WITH matching customer_id.
	t.Run("lemonsqueezy_one_off_order_with_customer_id", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "ls-oneoff-cust@example.com")
		createSub := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"subscription_created","webhook_id":"wh_r3_ls_1","custom_data":{"user_id":%q}},
			"data":{"type":"subscriptions","id":"sub_r3_ls_pro","attributes":{"status":"active","order_id":7001,"customer_id":8001,"variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
		}`, uid, futureISO, now.Format(time.RFC3339)))
		if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(createSub), createSub); err != nil || !res.Processed {
			t.Fatalf("create ls sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		oneOffRefund := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"order_refunded","webhook_id":"wh_r3_ls_2","custom_data":{"user_id":%q}},
			"data":{"type":"orders","id":"9999","attributes":{"customer_id":8001,"status":"refunded","refunded":true,"updated_at":%q}}
		}`, uid, now.Add(time.Minute).Format(time.RFC3339)))
		if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(oneOffRefund), oneOffRefund); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("unrelated order_refunded with customer_id expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		oneOffDispute := []byte(fmt.Sprintf(`{
			"meta":{"event_name":"dispute_created","webhook_id":"wh_r3_ls_3"},
			"data":{"type":"disputes","id":"disp_r3_9999","attributes":{"order_id":9999,"customer_id":8001,"status":"open","updated_at":%q}}
		}`, now.Add(2*time.Minute).Format(time.RFC3339)))
		if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(oneOffDispute), oneOffDispute); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("unrelated dispute_created with customer_id expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})

	// 2. Paddle: one-off transaction.refunded without subscription_id carrying customer_id must not revoke active sub.
	t.Run("paddle_one_off_transaction_refunded_with_customer_id", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "pdl-oneoff-cust@example.com")
		createSub := []byte(fmt.Sprintf(`{
			"event_id":"evt_r3_pdl_1","event_type":"subscription.activated",
			"data":{"id":"sub_r3_pdl_1","customer_id":"ctm_r3_pdl_1","status":"active","custom_data":{"user_id":%q},"current_billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}
		}`, uid, futureISO))
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, createSub), createSub); err != nil || !res.Processed {
			t.Fatalf("create paddle sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		oneOffTxRefund := []byte(fmt.Sprintf(`{
			"event_id":"evt_r3_pdl_2","event_type":"transaction.refunded",
			"data":{"id":"txn_r3_oneoff_99","customer_id":"ctm_r3_pdl_1","status":"completed","custom_data":{"user_id":%q}}
		}`, uid))
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, oneOffTxRefund), oneOffTxRefund); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("paddle one-off transaction.refunded expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})

	// 3. Stripe: one-off non-invoice charge.refunded or mismatched-invoice charge.refunded
	// must NOT revoke an invoice-backed active subscription, while matching invoice DOES revoke.
	t.Run("stripe_non_invoice_and_mismatched_invoice_charge_refunded", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "str-oneoff-cust@example.com")
		createSub := []byte(fmt.Sprintf(`{
			"id":"evt_r3_str_1","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_r3_str_1","customer":"cus_r3_str_1","latest_invoice":"in_r3_sub_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now.Unix(), futureUnix, uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createSub), createSub); err != nil || !res.Processed {
			t.Fatalf("create stripe sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		oneOffCharge := []byte(fmt.Sprintf(`{
			"id":"evt_r3_str_2","type":"charge.refunded","created":%d,
			"data":{"object":{"id":"ch_r3_oneoff","customer":"cus_r3_str_1","status":"succeeded","refunded":true}}
		}`, now.Unix()+10))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, oneOffCharge), oneOffCharge); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("stripe non-invoice one-off charge.refunded expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		mismatchedInvCharge := []byte(fmt.Sprintf(`{
			"id":"evt_r3_str_3","type":"charge.refunded","created":%d,
			"data":{"object":{"id":"ch_r3_other_inv","invoice":"in_r3_other_999","customer":"cus_r3_str_1","status":"succeeded","refunded":true}}
		}`, now.Unix()+20))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, mismatchedInvCharge), mismatchedInvCharge); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("stripe mismatched-invoice charge.refunded expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		matchingInvCharge := []byte(fmt.Sprintf(`{
			"id":"evt_r3_str_4","type":"charge.refunded","created":%d,
			"data":{"object":{"id":"ch_r3_match_inv","invoice":"in_r3_sub_1","customer":"cus_r3_str_1","status":"succeeded","refunded":true}}
		}`, now.Unix()+30))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, matchingInvCharge), matchingInvCharge); err != nil || !res.Processed {
			t.Fatalf("stripe matching-invoice charge.refunded failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	})
}

func TestCustomerFallbackNonTerminalSQLFilterC1AndC2(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureUnix := now.Add(30 * 24 * time.Hour).Unix()

	// Case C1: 2 active subscriptions (sub_c1_1 sync, sub_c1_2 pro) + 1 newer refunded (sub_c1_3).
	// Customer-only charge.refunded MUST return ErrAmbiguousWebhookTarget and NOT revoke sub_c1_2.
	t.Run("case_c1_two_active_plus_one_newer_refunded", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "c1-shared@example.com")
		subs := []struct {
			id    string
			price string
			step  time.Duration
		}{
			{"sub_c1_1", "price_sync", 0},
			{"sub_c1_2", "price_pro", time.Second},
			{"sub_c1_3", "price_sync", 2 * time.Second},
		}
		for _, s := range subs {
			*now = now.Add(s.step)
			body := []byte(fmt.Sprintf(`{
				"id":"evt_%s","type":"customer.subscription.created","created":%d,
				"data":{"object":{"id":%q,"customer":"cus_c1_shared","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":%q}}]}}}
			}`, s.id, now.Unix(), s.id, futureUnix, uid, s.price))
			if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, body), body); err != nil || !res.Processed {
				t.Fatalf("create %s: res=%+v err=%v", s.id, res, err)
			}
		}
		// Refund sub_c1_3 at a strictly newer timestamp so it sorts first by updated_at DESC.
		*now = now.Add(10 * time.Second)
		if _, err := db.Exec(ctx,
			`UPDATE subscriptions SET status = 'refunded', plan = ?, current_period_end = NULL, grace_until = NULL, updated_at = ? WHERE external_id = 'sub_c1_3'`,
			config.PlanFree, formatSQLTimestamp(*now),
		); err != nil {
			t.Fatalf("mark sub_c1_3 refunded: %v", err)
		}

		ambigRefund := []byte(fmt.Sprintf(`{
			"id":"evt_c1_ambig","type":"charge.refunded","created":%d,
			"data":{"object":{"id":"ch_c1_ambig","customer":"cus_c1_shared","status":"succeeded","refunded":true}}
		}`, now.Unix()+10))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, ambigRefund), ambigRefund); !errors.Is(err, ErrAmbiguousWebhookTarget) || res != nil {
			t.Fatalf("Case C1 expected ErrAmbiguousWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		var statusC12 string
		if err := db.QueryRow(ctx, `SELECT status FROM subscriptions WHERE external_id = 'sub_c1_2'`).Scan(&statusC12); err != nil || statusC12 != "active" {
			t.Fatalf("sub_c1_2 status=%q err=%v, want active", statusC12, err)
		}
	})

	// Case C2: 1 active subscription (sub_c2_1 pro) + 2 newer refunded (sub_c2_2, sub_c2_3).
	// Customer-only charge.refunded MUST revoke the sole active sub_c2_1.
	t.Run("case_c2_one_active_plus_two_newer_refunded", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "c2-shared@example.com")
		subs := []struct {
			id    string
			price string
			step  time.Duration
		}{
			{"sub_c2_1", "price_pro", time.Second},
			{"sub_c2_2", "price_sync", time.Second},
			{"sub_c2_3", "price_sync", time.Second},
		}
		for _, s := range subs {
			*now = now.Add(s.step)
			body := []byte(fmt.Sprintf(`{
				"id":"evt_%s","type":"customer.subscription.created","created":%d,
				"data":{"object":{"id":%q,"customer":"cus_c2_shared","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":%q}}]}}}
			}`, s.id, now.Unix(), s.id, futureUnix, uid, s.price))
			if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, body), body); err != nil || !res.Processed {
				t.Fatalf("create %s: res=%+v err=%v", s.id, res, err)
			}
		}
		// Mark sub_c2_2 and sub_c2_3 refunded at strictly newer timestamps.
		for _, id := range []string{"sub_c2_2", "sub_c2_3"} {
			*now = now.Add(10 * time.Second)
			if _, err := db.Exec(ctx,
				`UPDATE subscriptions SET status = 'refunded', plan = ?, current_period_end = NULL, grace_until = NULL, updated_at = ? WHERE external_id = ?`,
				config.PlanFree, formatSQLTimestamp(*now), id,
			); err != nil {
				t.Fatalf("mark %s refunded: %v", id, err)
			}
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		custRefund := []byte(fmt.Sprintf(`{
			"id":"evt_c2_revoke","type":"charge.refunded","created":%d,
			"data":{"object":{"id":"ch_c2_revoke","customer":"cus_c2_shared","status":"succeeded","refunded":true}}
		}`, now.Unix()+10))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, custRefund), custRefund); err != nil || !res.Processed {
			t.Fatalf("Case C2 expected sole active sub revoked, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		var statusC21 string
		if err := db.QueryRow(ctx, `SELECT status FROM subscriptions WHERE external_id = 'sub_c2_1'`).Scan(&statusC21); err != nil || statusC21 != "refunded" {
			t.Fatalf("sub_c2_1 status=%q err=%v, want refunded", statusC21, err)
		}
	})
}

func TestConcurrentInsertRacePreservesDisputedAndMonotonicState(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)

	p30 := now.Add(30 * 24 * time.Hour)
	p60 := now.Add(60 * 24 * time.Hour)
	t10 := now.Add(10 * time.Second)
	t20 := now.Add(20 * time.Second)

	insertWinningRow := func(tx *storage.Tx, subID, uid, extID, plan, status string, periodEnd, lastEventAt time.Time) error {
		nowStr := formatSQLTimestamp(*now)
		_, err := tx.Exec(ctx,
			`INSERT INTO subscriptions (
				id, user_id, provider, external_id, plan, status,
				current_period_end, grace_until, metadata_json, last_event_at,
				created_at, updated_at
			) VALUES (?, ?, 'stripe', ?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
			subID, uid, extID, plan, status,
			formatSQLTimestamp(periodEnd), formatSQLTimestamp(periodEnd.Add(14*24*time.Hour)),
			formatSQLTimestamp(lastEventAt), nowStr, nowStr,
		)
		return err
	}

	// 1. HandleWebhook concurrent insert race: Tx 1 commits disputed/pro/+60d/T+20
	// right before Tx 2 (active/sync/+30d/T+10) attempts INSERT ... ON CONFLICT DO NOTHING.
	t.Run("handle_webhook_race_preserves_disputed_and_monotonic_fields", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "race-disputed@example.com")
		billSvc.beforeInsertTxHook = func(_ context.Context, tx *storage.Tx, _ *WebhookEvent) error {
			return insertWinningRow(tx, "sub_race_win_1", uid, "sub_race_disp_1", config.PlanCompanionPro, "disputed", p60, t20)
		}
		t.Cleanup(func() { billSvc.beforeInsertTxHook = nil })

		staleActive := []byte(fmt.Sprintf(`{
			"id":"evt_race_disp_2","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_race_disp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
		}`, t10.Unix(), p30.Unix(), uid))
		res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, staleActive), staleActive)
		if err != nil || !res.Ignored || res.Processed {
			t.Fatalf("stale concurrent insert must be ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		var plan, status, periodEndStr, lastEventStr string
		if err := db.QueryRow(ctx,
			`SELECT plan, status, current_period_end, last_event_at FROM subscriptions WHERE external_id = 'sub_race_disp_1'`,
		).Scan(&plan, &status, &periodEndStr, &lastEventStr); err != nil {
			t.Fatalf("query winning row: %v", err)
		}
		if status != "disputed" || plan != config.PlanCompanionPro ||
			periodEndStr != formatSQLTimestamp(p60) || lastEventStr != formatSQLTimestamp(t20) {
			t.Fatalf("winning row corrupted: status=%s plan=%s period_end=%s last_event_at=%s", status, plan, periodEndStr, lastEventStr)
		}
	})

	// 2. HandleWebhook concurrent insert race: Tx 1 commits active/pro/+60d/T+10,
	// Tx 2 (newer T+20 but regressed period +30d & downgrade sync) must be ignored.
	t.Run("handle_webhook_race_blocks_period_regression_and_downgrade", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "race-regress@example.com")
		billSvc.beforeInsertTxHook = func(_ context.Context, tx *storage.Tx, _ *WebhookEvent) error {
			return insertWinningRow(tx, "sub_race_win_2", uid, "sub_race_reg_1", config.PlanCompanionPro, "active", p60, t10)
		}
		t.Cleanup(func() { billSvc.beforeInsertTxHook = nil })

		regressed := []byte(fmt.Sprintf(`{
			"id":"evt_race_reg_2","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_race_reg_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
		}`, t20.Unix(), p30.Unix(), uid))
		res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, regressed), regressed)
		if err != nil || !res.Ignored || res.Processed {
			t.Fatalf("regressed concurrent insert must be ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		var plan, periodEndStr string
		if err := db.QueryRow(ctx,
			`SELECT plan, current_period_end FROM subscriptions WHERE external_id = 'sub_race_reg_1'`,
		).Scan(&plan, &periodEndStr); err != nil {
			t.Fatalf("query winning row: %v", err)
		}
		if plan != config.PlanCompanionPro || periodEndStr != formatSQLTimestamp(p60) {
			t.Fatalf("winning row downgraded/regressed: plan=%s period_end=%s", plan, periodEndStr)
		}
	})

	// 3. HandleWebhook concurrent insert race: cross-user ownership hijack must fail.
	t.Run("handle_webhook_race_blocks_cross_user_hijack", func(t *testing.T) {
		uidOwner, _ := registerFreeUser(t, authSvc, "race-owner@example.com")
		uidAttacker, _ := registerFreeUser(t, authSvc, "race-attacker@example.com")
		billSvc.beforeInsertTxHook = func(_ context.Context, tx *storage.Tx, _ *WebhookEvent) error {
			return insertWinningRow(tx, "sub_race_win_3", uidOwner, "sub_race_own_1", config.PlanCompanionPro, "active", p60, t10)
		}
		t.Cleanup(func() { billSvc.beforeInsertTxHook = nil })

		hijack := []byte(fmt.Sprintf(`{
			"id":"evt_race_own_2","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_race_own_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, t20.Unix(), p60.Unix(), uidAttacker))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, hijack), hijack); !errors.Is(err, ErrSubscriptionOwnershipMismatch) {
			t.Fatalf("cross-user race expected ErrSubscriptionOwnershipMismatch, got %v", err)
		}
	})

	// 4. Direct upsertSubscriptionTx ON CONFLICT DO UPDATE guards disputed & monotonic timestamps.
	t.Run("direct_upsert_sql_blocks_disputed_and_stale_overwrite", func(t *testing.T) {
		uid, _ := registerFreeUser(t, authSvc, "direct-upsert-guard@example.com")
		err := db.WithTx(ctx, func(tx *storage.Tx) error {
			if err := insertWinningRow(tx, "sub_direct_1", uid, "ext_direct_1", config.PlanCompanionPro, "disputed", p60, t20); err != nil {
				return err
			}
			// Attempt to overwrite disputed -> active even with newer timestamps.
			err := upsertSubscriptionTx(ctx, tx, subscriptionUpsert{
				ID:               "sub_direct_2",
				UserID:           uid,
				Provider:         "stripe",
				ExternalID:       "ext_direct_1",
				Plan:             config.PlanCompanionSync,
				Status:           "active",
				CurrentPeriodEnd: formatSQLTimestamp(p60.Add(24 * time.Hour)),
				GraceUntil:       formatSQLTimestamp(p60.Add(15 * 24 * time.Hour)),
				MetadataJSON:     "{}",
				LastEventAt:      formatSQLTimestamp(t20.Add(time.Minute)),
				Now:              formatSQLTimestamp(*now),
			})
			if !errors.Is(err, errTerminalSubscriptionConflict) {
				t.Fatalf("expected errTerminalSubscriptionConflict on disputed row, got %v", err)
			}

			// Active row with +60d and T+20 cannot be overwritten by stale T+10 or regressed +30d.
			if err := insertWinningRow(tx, "sub_direct_3", uid, "ext_direct_2", config.PlanCompanionPro, "active", p60, t20); err != nil {
				return err
			}
			err = upsertSubscriptionTx(ctx, tx, subscriptionUpsert{
				ID:               "sub_direct_4",
				UserID:           uid,
				Provider:         "stripe",
				ExternalID:       "ext_direct_2",
				Plan:             config.PlanCompanionSync,
				Status:           "active",
				CurrentPeriodEnd: formatSQLTimestamp(p60),
				GraceUntil:       formatSQLTimestamp(p60.Add(14 * 24 * time.Hour)),
				MetadataJSON:     "{}",
				LastEventAt:      formatSQLTimestamp(t10),
				Now:              formatSQLTimestamp(*now),
			})
			if !errors.Is(err, errTerminalSubscriptionConflict) {
				t.Fatalf("expected errTerminalSubscriptionConflict on stale last_event_at, got %v", err)
			}

			err = upsertSubscriptionTx(ctx, tx, subscriptionUpsert{
				ID:               "sub_direct_5",
				UserID:           uid,
				Provider:         "stripe",
				ExternalID:       "ext_direct_2",
				Plan:             config.PlanCompanionSync,
				Status:           "active",
				CurrentPeriodEnd: formatSQLTimestamp(p30),
				GraceUntil:       formatSQLTimestamp(p30.Add(14 * 24 * time.Hour)),
				MetadataJSON:     "{}",
				LastEventAt:      formatSQLTimestamp(t20.Add(time.Second)),
				Now:              formatSQLTimestamp(*now),
			})
			if !errors.Is(err, errTerminalSubscriptionConflict) {
				t.Fatalf("expected errTerminalSubscriptionConflict on regressed current_period_end, got %v", err)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("direct upsert tx: %v", err)
		}
	})
}

func TestRevocationTombstoneFixedWidthTimestampOrdering(t *testing.T) {
	ctx := context.Background()
	billSvc, _, _, db, now := setupBillingSecurityTestEnv(t)

	tWhole := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	tHalf := time.Date(2026, 12, 26, 12, 0, 0, 500_000_000, time.UTC)
	nowStr := formatSQLTimestamp(*now)

	// 1. Whole-second tombstone followed by +500ms tombstone must advance event_at to .500000000Z.
	if err := billSvc.recordRevocationTombstone(ctx, revocationTombstone{
		Provider:   "stripe",
		ExternalID: "sub_tomb_ord_1",
		Status:     "canceled",
		EventID:    "evt_tomb_whole",
		EventAt:    tWhole,
	}, nowStr); err != nil {
		t.Fatalf("record whole-second tombstone: %v", err)
	}
	if err := billSvc.recordRevocationTombstone(ctx, revocationTombstone{
		Provider:   "stripe",
		ExternalID: "sub_tomb_ord_1",
		Status:     "refunded",
		EventID:    "evt_tomb_half",
		EventAt:    tHalf,
	}, nowStr); err != nil {
		t.Fatalf("record half-second tombstone: %v", err)
	}

	var stored1 string
	if err := db.QueryRow(ctx, `SELECT event_at FROM billing_revocation_tombstones WHERE external_id = 'sub_tomb_ord_1'`).Scan(&stored1); err != nil {
		t.Fatalf("query tombstone 1: %v", err)
	}
	if stored1 != formatSQLTimestamp(tHalf) {
		t.Fatalf("tombstone 1 event_at=%q, want %q", stored1, formatSQLTimestamp(tHalf))
	}

	// 2. +500ms tombstone followed by older whole-second tombstone must retain .500000000Z.
	if err := billSvc.recordRevocationTombstone(ctx, revocationTombstone{
		Provider:   "stripe",
		ExternalID: "sub_tomb_ord_2",
		Status:     "refunded",
		EventID:    "evt_tomb_half_2",
		EventAt:    tHalf,
	}, nowStr); err != nil {
		t.Fatalf("record half-second tombstone 2: %v", err)
	}
	if err := billSvc.recordRevocationTombstone(ctx, revocationTombstone{
		Provider:   "stripe",
		ExternalID: "sub_tomb_ord_2",
		Status:     "canceled",
		EventID:    "evt_tomb_whole_2",
		EventAt:    tWhole,
	}, nowStr); err != nil {
		t.Fatalf("record whole-second tombstone 2: %v", err)
	}

	var stored2 string
	if err := db.QueryRow(ctx, `SELECT event_at FROM billing_revocation_tombstones WHERE external_id = 'sub_tomb_ord_2'`).Scan(&stored2); err != nil {
		t.Fatalf("query tombstone 2: %v", err)
	}
	if stored2 != formatSQLTimestamp(tHalf) {
		t.Fatalf("tombstone 2 event_at=%q, want %q", stored2, formatSQLTimestamp(tHalf))
	}
}

func TestExactHorizon400dAndGrace30dBoundaries(t *testing.T) {
	ctx := context.Background()

	t.Run("horizon_400d_accepted_vs_401d_rejected", func(t *testing.T) {
		billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
		mux := http.NewServeMux()
		billSvc.RegisterRoutes(mux, authSvc)

		// Exact 400d horizon is accepted.
		uid400, tok400 := registerFreeUser(t, authSvc, "horizon-400d@example.com")
		end400 := now.Add(400 * 24 * time.Hour)
		body400 := []byte(fmt.Sprintf(`{
			"id":"evt_h400","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_h400","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now.Unix(), end400.Unix(), uid400))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, body400), body400); err != nil || !res.Processed {
			t.Fatalf("400d horizon should be accepted: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid400, tok400, config.PlanCompanionPro)
		if sub := getSubscriptionViaHTTP(t, mux, tok400); sub.Plan != config.PlanCompanionPro || sub.Status != "active" {
			t.Fatalf("400d GET /v1/billing/subscription = %+v, want companion_pro/active", sub)
		}

		// 401d exceeds horizon and is rejected with ErrInvalidWebhookPayload.
		uid401, tok401 := registerFreeUser(t, authSvc, "horizon-401d@example.com")
		end401 := now.Add(401 * 24 * time.Hour)
		body401 := []byte(fmt.Sprintf(`{
			"id":"evt_h401","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_h401","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now.Unix(), end401.Unix(), uid401))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, body401), body401); !errors.Is(err, ErrInvalidWebhookPayload) {
			t.Fatalf("401d horizon expected ErrInvalidWebhookPayload, got %v", err)
		}
		assertNoSubscriptionRows(t, db, uid401)
		assertUserPlan(t, authSvc, entSvc, uid401, tok401, config.PlanFree)

		// Direct DB enforcement also honors 400d and fails closed at 401d.
		if _, err := db.Exec(ctx,
			`UPDATE subscriptions SET current_period_end = ?, updated_at = ? WHERE external_id = 'sub_h400'`,
			formatSQLTimestamp(end401), formatSQLTimestamp(*now),
		); err != nil {
			t.Fatalf("tamper db row to 401d: %v", err)
		}
		assertUserPlan(t, authSvc, entSvc, uid400, tok400, config.PlanFree)
		if sub := getSubscriptionViaHTTP(t, mux, tok400); sub.Plan != config.PlanFree || sub.Status != "expired" {
			t.Fatalf("tampered 401d DB row expected free/expired, got %+v", sub)
		}
	})

	t.Run("grace_30d_accepted_vs_31d_clamped", func(t *testing.T) {
		if got := config.EffectiveGracePeriod(30 * 24 * time.Hour); got != 30*24*time.Hour {
			t.Fatalf("EffectiveGracePeriod(30d) = %v, want 30d", got)
		}
		if got := config.EffectiveGracePeriod(31 * 24 * time.Hour); got != 30*24*time.Hour {
			t.Fatalf("EffectiveGracePeriod(31d) = %v, want 30d", got)
		}

		newEnvWithGrace := func(grace time.Duration) (*Service, *auth.Service, *entitlement.Service, *storage.DB, *time.Time) {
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
			cfg.GracePeriod = grace
			cfg.Billing = config.BillingConfig{
				DefaultProvider:     "redeem_code",
				StripeWebhookSecret: "whsec_test_secret",
				StripePricePlans:    map[string]string{"price_pro": config.PlanCompanionPro},
			}
			now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
			clock := func() time.Time { return now }
			authSvc := auth.NewService(db, cfg)
			authSvc.SetClock(clock)
			billSvc := NewService(db, cfg)
			billSvc.SetClock(clock)
			ring := entitlement.NewKeyRing()
			if _, err := ring.Rotate("k1-grace-bound"); err != nil {
				t.Fatalf("rotate keyring: %v", err)
			}
			entSvc := entitlement.NewService(db, cfg, ring)
			entSvc.SetClock(clock)
			return billSvc, authSvc, entSvc, db, &now
		}

		// 30d grace is honored up to period_end + 30d and expires immediately after.
		bill30, auth30, ent30, _, now30 := newEnvWithGrace(30 * 24 * time.Hour)
		uid30, tok30 := registerFreeUser(t, auth30, "grace-30d@example.com")
		periodEnd30 := now30.Add(10 * 24 * time.Hour)
		body30 := []byte(fmt.Sprintf(`{
			"id":"evt_g30","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_g30","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now30.Unix(), periodEnd30.Unix(), uid30))
		res30, err := bill30.HandleWebhook(ctx, "stripe", stripeHeaders(*now30, body30), body30)
		if err != nil || !res30.Processed {
			t.Fatalf("create 30d grace sub: res=%+v err=%v", res30, err)
		}
		wantGrace30 := periodEnd30.Add(30 * 24 * time.Hour)
		if res30.Event.GraceUntil == nil || !res30.Event.GraceUntil.Equal(wantGrace30) {
			t.Fatalf("30d grace_until = %v, want %v", res30.Event.GraceUntil, wantGrace30)
		}
		*now30 = wantGrace30.Add(-time.Minute)
		assertUserPlan(t, auth30, ent30, uid30, tok30, config.PlanCompanionPro)
		*now30 = wantGrace30.Add(time.Minute)
		assertUserPlan(t, auth30, ent30, uid30, tok30, config.PlanFree)

		// 31d configured grace and tampered 31d DB grace_until are both clamped to 30d.
		bill31, auth31, ent31, db31, now31 := newEnvWithGrace(31 * 24 * time.Hour)
		uid31, tok31 := registerFreeUser(t, auth31, "grace-31d@example.com")
		periodEnd31 := now31.Add(10 * 24 * time.Hour)
		body31 := []byte(fmt.Sprintf(`{
			"id":"evt_g31","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_g31","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now31.Unix(), periodEnd31.Unix(), uid31))
		res31, err := bill31.HandleWebhook(ctx, "stripe", stripeHeaders(*now31, body31), body31)
		if err != nil || !res31.Processed {
			t.Fatalf("create 31d grace sub: res=%+v err=%v", res31, err)
		}
		wantClampedGrace := periodEnd31.Add(30 * 24 * time.Hour)
		if res31.Event.GraceUntil == nil || !res31.Event.GraceUntil.Equal(wantClampedGrace) {
			t.Fatalf("31d webhook grace_until = %v, want clamped %v", res31.Event.GraceUntil, wantClampedGrace)
		}
		if _, err := db31.Exec(ctx,
			`UPDATE subscriptions SET grace_until = ?, updated_at = ? WHERE external_id = 'sub_g31'`,
			formatSQLTimestamp(periodEnd31.Add(31*24*time.Hour)), formatSQLTimestamp(*now31),
		); err != nil {
			t.Fatalf("tamper 31d grace_until: %v", err)
		}
		issued, err := ent31.IssueForUser(ctx, uid31)
		if err != nil {
			t.Fatalf("issue entitlement: %v", err)
		}
		if issued.Claims.GraceUntil > wantClampedGrace.Unix() {
			t.Fatalf("entitlement grace_until = %d exceeded 30d cap %d", issued.Claims.GraceUntil, wantClampedGrace.Unix())
		}
		*now31 = wantClampedGrace.Add(-time.Minute)
		assertUserPlan(t, auth31, ent31, uid31, tok31, config.PlanCompanionPro)
		*now31 = wantClampedGrace.Add(time.Minute)
		assertUserPlan(t, auth31, ent31, uid31, tok31, config.PlanFree)
		sub31, err := bill31.GetUserSubscription(ctx, uid31)
		if err != nil || sub31.Plan != config.PlanFree || sub31.Status != "expired" {
			t.Fatalf("past 30d cap expected free/expired, got %+v err=%v", sub31, err)
		}
	})
}
