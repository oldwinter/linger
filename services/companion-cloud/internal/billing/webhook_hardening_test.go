package billing

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func TestOutOfOrderStaleEventsCannotResurrectTerminalStates(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)

	uid, tok := registerFreeUser(t, authSvc, "ooo-stripe@example.com")
	p1 := now.Add(30 * 24 * time.Hour).Unix()
	p2 := now.Add(60 * 24 * time.Hour).Unix()
	pOld := now.Add(15 * 24 * time.Hour).Unix()

	// 1. Activate at T+100 with period p2 (+60d).
	createBody := []byte(fmt.Sprintf(`{
		"id":"evt_ooo_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_ooo_1","customer":"cus_ooo_1","latest_invoice":"in_ooo_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix()+100, p2, uid))
	res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody)
	if err != nil || !res.Processed {
		t.Fatalf("create sub: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	// 2. Stale event (older created timestamp T+50) trying to downgrade to sync must be ignored.
	staleBody := []byte(fmt.Sprintf(`{
		"id":"evt_ooo_2","type":"customer.subscription.updated","created":%d,
		"data":{"object":{"id":"sub_ooo_1","customer":"cus_ooo_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
	}`, now.Unix()+50, p2, uid))
	res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, staleBody), staleBody)
	if err != nil || !res.Ignored || res.Processed {
		t.Fatalf("stale event must be ignored: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	// 3. Non-monotonic current_period_end (pOld < p2) even at newer timestamp T+120 must be ignored.
	regressedPeriod := []byte(fmt.Sprintf(`{
		"id":"evt_ooo_3","type":"customer.subscription.updated","created":%d,
		"data":{"object":{"id":"sub_ooo_1","customer":"cus_ooo_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix()+120, pOld, uid))
	res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, regressedPeriod), regressedPeriod)
	if err != nil || !res.Ignored || res.Processed {
		t.Fatalf("regressed period_end must be ignored: res=%+v err=%v", res, err)
	}
	sub, err := billSvc.GetUserSubscription(ctx, uid)
	if err != nil || sub.CurrentPeriodEnd == nil || sub.CurrentPeriodEnd.Unix() != p2 {
		t.Fatalf("period_end should remain %d, got %+v err=%v", p2, sub, err)
	}

	// 4. Refund at T+150 transitions subscription to terminal refunded state.
	refundBody := []byte(fmt.Sprintf(`{
		"id":"evt_ooo_4","type":"charge.refunded","created":%d,
		"data":{"object":{"id":"ch_ooo_4","invoice":"in_ooo_1","customer":"cus_ooo_1","status":"succeeded","refunded":true}}
	}`, now.Unix()+150))
	res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, refundBody), refundBody)
	if err != nil || !res.Processed {
		t.Fatalf("refund failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

	// 5. Later customer.subscription.updated (T+200) with future period CANNOT resurrect refunded row.
	resurrectActive := []byte(fmt.Sprintf(`{
		"id":"evt_ooo_5","type":"customer.subscription.updated","created":%d,
		"data":{"object":{"id":"sub_ooo_1","customer":"cus_ooo_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix()+200, p2, uid))
	res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, resurrectActive), resurrectActive)
	if err != nil || !res.Ignored || res.Processed {
		t.Fatalf("refunded row must not be resurrected by active update: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

	// 6. Later invoice.payment_failed (T+210) CANNOT resurrect refunded row to past_due.
	resurrectPastDue := []byte(fmt.Sprintf(`{
		"id":"evt_ooo_6","type":"invoice.payment_failed","created":%d,
		"data":{"object":{"id":"in_ooo_6","subscription":"sub_ooo_1","customer":"cus_ooo_1","status":"open","period_end":%d}}
	}`, now.Unix()+210, p1))
	res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, resurrectPastDue), resurrectPastDue)
	if err != nil || !res.Ignored || res.Processed {
		t.Fatalf("refunded row must not be resurrected by past_due: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

	// 7. Sticky terminal expired state on LemonSqueezy cannot be resurrected either.
	lsUID, lsTok := registerFreeUser(t, authSvc, "ooo-ls@example.com")
	lsCreate := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_created","webhook_id":"wh_exp_1","custom_data":{"user_id":%q}},
		"data":{"type":"subscriptions","id":"sub_ls_exp","attributes":{"status":"active","variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
	}`, lsUID, now.Add(30*24*time.Hour).Format(time.RFC3339), now.Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(lsCreate), lsCreate); err != nil || !res.Processed {
		t.Fatalf("ls create: res=%+v err=%v", res, err)
	}
	lsExpire := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_expired","webhook_id":"wh_exp_2"},
		"data":{"type":"subscriptions","id":"sub_ls_exp","attributes":{"status":"expired","updated_at":%q}}
	}`, now.Add(time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(lsExpire), lsExpire); err != nil || !res.Processed {
		t.Fatalf("ls expire: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, lsUID, lsTok, config.PlanFree)

	lsResurrect := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_updated","webhook_id":"wh_exp_3","custom_data":{"user_id":%q}},
		"data":{"type":"subscriptions","id":"sub_ls_exp","attributes":{"status":"active","variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
	}`, lsUID, now.Add(60*24*time.Hour).Format(time.RFC3339), now.Add(2*time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(lsResurrect), lsResurrect); err != nil || !res.Ignored || res.Processed {
		t.Fatalf("expired row must not be resurrected: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, lsUID, lsTok, config.PlanFree)
}

func TestPreActivationDeletionNotSwallowedAndBlocksLateCreate(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Unix()

	// Case A: deleted arrives first -> retryable error (not committed to billing_events) ->
	// created arrives later (blocked by tombstone) -> retry of deleted succeeds (not Duplicate).
	uidA, tokA := registerFreeUser(t, authSvc, "preact-a@example.com")
	delA := []byte(fmt.Sprintf(`{
		"id":"evt_pre_del_a","type":"customer.subscription.deleted","created":%d,
		"data":{"object":{"id":"sub_pre_a","status":"canceled","metadata":{"user_id":%q}}}
	}`, now.Unix()+20, uidA))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, delA), delA); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
		t.Fatalf("pre-activation delete expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
	}
	var evtCount int
	if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM billing_events WHERE event_id = 'evt_pre_del_a'`).Scan(&evtCount); err != nil || evtCount != 0 {
		t.Fatalf("pre-activation delete must NOT commit billing_events: count=%d err=%v", evtCount, err)
	}

	createA := []byte(fmt.Sprintf(`{
		"id":"evt_pre_crt_a","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_pre_a","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix()+10, futureEnd, uidA))
	res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createA), createA)
	if err != nil || res.Processed || !res.Ignored {
		t.Fatalf("late create after tombstone must fail closed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidA, tokA, config.PlanFree)

	// Retry of original deleted event must NOT be Duplicate:true; it confirms cleanly.
	retryRes, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, delA), delA)
	if err != nil || !retryRes.Processed || retryRes.Duplicate {
		t.Fatalf("retry of pre-activation delete failed: res=%+v err=%v", retryRes, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidA, tokA, config.PlanFree)

	// Case B: deleted arrives before created and is NEVER retried -> user still stays PlanFree.
	uidB, tokB := registerFreeUser(t, authSvc, "preact-b@example.com")
	delB := []byte(fmt.Sprintf(`{
		"id":"evt_pre_del_b","type":"customer.subscription.deleted","created":%d,
		"data":{"object":{"id":"sub_pre_b","status":"canceled","metadata":{"user_id":%q}}}
	}`, now.Unix()+20, uidB))
	if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, delB), delB); !errors.Is(err, ErrUnresolvedWebhookTarget) {
		t.Fatalf("expected ErrUnresolvedWebhookTarget, got %v", err)
	}
	createB := []byte(fmt.Sprintf(`{
		"id":"evt_pre_crt_b","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_pre_b","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix()+10, futureEnd, uidB))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createB), createB); err != nil || !res.Ignored {
		t.Fatalf("late create without retry must still be blocked: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidB, tokB, config.PlanFree)
}

func TestStripeMetadataLessRefundAndDisputeResolveViaLinkage(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Unix()

	// 1. Verify Stripe CreateCheckoutSession sets checkout & subscription metadata.
	session, err := billSvc.CreateCheckout(ctx, CheckoutRequest{
		Provider:  "stripe",
		UserID:    "usr_meta_check",
		UserEmail: "meta@example.com",
		Plan:      config.PlanCompanionPro,
	})
	if err != nil {
		t.Fatalf("CreateCheckout stripe: %v", err)
	}
	parsedURL, err := url.Parse(session.CheckoutURL)
	if err != nil {
		t.Fatalf("parse checkout url: %v", err)
	}
	q := parsedURL.Query()
	for _, key := range []string{"client_reference_id", "metadata[user_id]", "subscription_data[metadata][user_id]", "payment_intent_data[metadata][user_id]"} {
		if q.Get(key) != "usr_meta_check" {
			t.Fatalf("checkout url missing %s=usr_meta_check: %s", key, session.CheckoutURL)
		}
	}

	// 2. Metadata-less charge.refunded resolves via stored customer/invoice/charge linkage.
	uid1, tok1 := registerFreeUser(t, authSvc, "stripe-link-refund@example.com")
	subCreate := []byte(fmt.Sprintf(`{
		"id":"evt_lnk_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_lnk_1","customer":"cus_lnk_1","latest_invoice":"in_lnk_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), futureEnd, uid1))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, subCreate), subCreate); err != nil || !res.Processed {
		t.Fatalf("create sub: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid1, tok1, config.PlanCompanionPro)

	// Valid Stripe Charge payload with NO metadata at all (matches by customer/invoice).
	metaLessRefund := []byte(fmt.Sprintf(`{
		"id":"evt_lnk_2","type":"charge.refunded","created":%d,
		"data":{"object":{"id":"ch_lnk_2","customer":"cus_lnk_1","invoice":"in_lnk_1","status":"succeeded","refunded":true}}
	}`, now.Unix()+10))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, metaLessRefund), metaLessRefund); err != nil || !res.Processed {
		t.Fatalf("metadata-less charge.refunded failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid1, tok1, config.PlanFree)

	// 3. Metadata-less charge.dispute.created resolves via payment_intent/charge linkage.
	uid2, tok2 := registerFreeUser(t, authSvc, "stripe-link-dispute@example.com")
	invPaid := []byte(fmt.Sprintf(`{
		"id":"evt_lnk_3","type":"invoice.paid","created":%d,
		"data":{"object":{"id":"in_lnk_3","subscription":"sub_lnk_3","customer":"cus_lnk_3","charge":"ch_lnk_3","payment_intent":"pi_lnk_3","status":"paid","paid":true,"metadata":{"user_id":%q},"lines":{"data":[{"price":{"id":"price_pro"},"period":{"end":%d}}]}}}
	}`, now.Unix(), uid2, futureEnd))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, invPaid), invPaid); err != nil || !res.Processed {
		t.Fatalf("invoice.paid: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid2, tok2, config.PlanCompanionPro)

	metaLessDispute := []byte(fmt.Sprintf(`{
		"id":"evt_lnk_4","type":"charge.dispute.created","created":%d,
		"data":{"object":{"id":"dp_lnk_4","charge":"ch_lnk_3","payment_intent":"pi_lnk_3","status":"needs_response"}}
	}`, now.Unix()+10))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, metaLessDispute), metaLessDispute); err != nil || !res.Processed {
		t.Fatalf("metadata-less charge.dispute.created failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid2, tok2, config.PlanFree)

	// 3b. Customer-only charge.refunded (no invoice, no charge match, no metadata) resolves unambiguous single customer subscription.
	uidCust, tokCust := registerFreeUser(t, authSvc, "stripe-link-custonly@example.com")
	custCreate := []byte(fmt.Sprintf(`{
		"id":"evt_lnk_cust_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_lnk_cust_1","customer":"cus_lnk_only_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), futureEnd, uidCust))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, custCreate), custCreate); err != nil || !res.Processed {
		t.Fatalf("customer-only sub create: res=%+v err=%v", res, err)
	}
	custRefund := []byte(fmt.Sprintf(`{
		"id":"evt_lnk_cust_2","type":"charge.refunded","created":%d,
		"data":{"object":{"id":"ch_lnk_cust_only","customer":"cus_lnk_only_1","status":"succeeded","refunded":true}}
	}`, now.Unix()+10))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, custRefund), custRefund); err != nil || !res.Processed {
		t.Fatalf("customer-only charge.refunded failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidCust, tokCust, config.PlanFree)

	// 4. Unresolved verified refund returns HTTP 503 (retryable) without committing billing_events.
	mux := http.NewServeMux()
	billSvc.RegisterRoutes(mux, authSvc)
	unresolvedRefund := []byte(fmt.Sprintf(`{
		"id":"evt_lnk_unresolved","type":"charge.refunded","created":%d,
		"data":{"object":{"id":"ch_unknown_999","customer":"cus_unknown_999","status":"succeeded","refunded":true}}
	}`, now.Unix()+20))
	req := httptest.NewRequest(http.MethodPost, "/v1/billing/webhooks/stripe", bytes.NewReader(unresolvedRefund))
	req.Header = stripeHeaders(*now, unresolvedRefund)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	if rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("unresolved refund HTTP status = %d, want 503; body=%s", rr.Code, rr.Body.String())
	}
	var count int
	if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM billing_events WHERE event_id = 'evt_lnk_unresolved'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("unresolved refund must not commit billing_events: count=%d err=%v", count, err)
	}
}

func TestStripeMetadataPriceIDFallbackRejected(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Unix()

	uid1, tok1 := registerFreeUser(t, authSvc, "meta-price-cs@example.com")
	checkoutMetaOnly := []byte(fmt.Sprintf(`{
		"id":"evt_mp_1","type":"checkout.session.completed","created":%d,
		"data":{"object":{"id":"cs_mp_1","subscription":"sub_mp_1","client_reference_id":%q,"status":"complete","payment_status":"paid","current_period_end":%d,"metadata":{"price_id":"price_pro"}}}
	}`, now.Unix(), uid1, futureEnd))
	res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, checkoutMetaOnly), checkoutMetaOnly)
	if err != nil || res.Processed || !res.Ignored {
		t.Fatalf("checkout with metadata.price_id only must be ignored: res=%+v err=%v", res, err)
	}
	assertNoSubscriptionRows(t, db, uid1)
	assertUserPlan(t, authSvc, entSvc, uid1, tok1, config.PlanFree)

	uid2, tok2 := registerFreeUser(t, authSvc, "meta-price-sub@example.com")
	subMetaOnly := []byte(fmt.Sprintf(`{
		"id":"evt_mp_2","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_mp_2","status":"active","current_period_end":%d,"metadata":{"user_id":%q,"price_id":"price_pro"}}}
	}`, now.Unix(), futureEnd, uid2))
	res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, subMetaOnly), subMetaOnly)
	if err != nil || res.Processed || !res.Ignored {
		t.Fatalf("subscription with metadata.price_id only must be ignored: res=%+v err=%v", res, err)
	}
	assertNoSubscriptionRows(t, db, uid2)
	assertUserPlan(t, authSvc, entSvc, uid2, tok2, config.PlanFree)
}

func TestPastDueAndCanceledCannotUpgradePlanTier(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)
	period1 := now.Add(30 * 24 * time.Hour).Unix()
	period2 := now.Add(60 * 24 * time.Hour).Unix()

	uid, tok := registerFreeUser(t, authSvc, "pastdue-upgrade@example.com")
	createSync := []byte(fmt.Sprintf(`{
		"id":"evt_pdu_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_pdu_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
	}`, now.Unix(), period1, uid))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createSync), createSync); err != nil || !res.Processed {
		t.Fatalf("create sync sub: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionSync)

	// past_due carrying price_pro and longer period2 must NOT upgrade plan or extend period.
	pastDuePro := []byte(fmt.Sprintf(`{
		"id":"evt_pdu_2","type":"customer.subscription.updated","created":%d,
		"data":{"object":{"id":"sub_pdu_1","status":"past_due","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix()+10, period2, uid))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pastDuePro), pastDuePro); err != nil || !res.Processed {
		t.Fatalf("past_due update: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionSync)
	sub, err := billSvc.GetUserSubscription(ctx, uid)
	if err != nil || sub.Plan != config.PlanCompanionSync || sub.Status != "past_due" || sub.CurrentPeriodEnd == nil || sub.CurrentPeriodEnd.Unix() != period1 {
		t.Fatalf("past_due must keep companion_sync and period1=%d, got %+v err=%v", period1, sub, err)
	}
}

func TestSubscriptionPeriodAndGraceUpperBounds(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	year2999 := time.Date(2999, 1, 1, 0, 0, 0, 0, time.UTC)

	// 1. Webhook with year 2999 period_end rejected with ErrInvalidWebhookPayload across providers.
	uidS, tokS := registerFreeUser(t, authSvc, "horizon-stripe@example.com")
	stripe2999 := []byte(fmt.Sprintf(`{
		"id":"evt_h_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_h_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), year2999.Unix(), uidS))
	if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, stripe2999), stripe2999); !errors.Is(err, ErrInvalidWebhookPayload) {
		t.Fatalf("stripe 2999 period expected ErrInvalidWebhookPayload, got %v", err)
	}
	assertNoSubscriptionRows(t, db, uidS)
	assertUserPlan(t, authSvc, entSvc, uidS, tokS, config.PlanFree)

	uidP, tokP := registerFreeUser(t, authSvc, "horizon-paddle@example.com")
	paddle2999 := []byte(fmt.Sprintf(`{
		"event_id":"evt_h_2","event_type":"subscription.activated",
		"data":{"id":"sub_h_2","status":"active","custom_data":{"user_id":%q},"current_billing_period":{"ends_at":"2999-01-01T00:00:00Z"},"items":[{"price":{"id":"pri_pro"}}]}
	}`, uidP))
	if _, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, paddle2999), paddle2999); !errors.Is(err, ErrInvalidWebhookPayload) {
		t.Fatalf("paddle 2999 period expected ErrInvalidWebhookPayload, got %v", err)
	}
	assertNoSubscriptionRows(t, db, uidP)
	assertUserPlan(t, authSvc, entSvc, uidP, tokP, config.PlanFree)

	// 2. Tampered DB rows with year 2999 current_period_end or grace_until fail closed / cap at enforcement.
	uidDB, tokDB := registerFreeUser(t, authSvc, "horizon-db@example.com")
	nowStr := now.Format(time.RFC3339Nano)
	if _, err := db.Exec(ctx,
		`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, created_at, updated_at)
		 VALUES ('sub_db_2999', ?, 'stripe', 'ext_db_2999', ?, 'active', '2999-01-01T00:00:00Z', '2999-02-01T00:00:00Z', ?, ?)`,
		uidDB, config.PlanCompanionPro, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert 2999 row: %v", err)
	}
	assertUserPlan(t, authSvc, entSvc, uidDB, tokDB, config.PlanFree)
	subStatus, err := billSvc.GetUserSubscription(ctx, uidDB)
	if err != nil || subStatus.Plan != config.PlanFree || subStatus.Status != "expired" {
		t.Fatalf("GetUserSubscription on 2999 row = %+v, err=%v; want free/expired", subStatus, err)
	}

	// Valid period ended yesterday, but tampered grace_until = 2999-01-01 -> capped to <= 30d!
	if _, err := db.Exec(ctx,
		`UPDATE subscriptions SET current_period_end = ?, grace_until = '2999-01-01T00:00:00Z', updated_at = ? WHERE id = 'sub_db_2999'`,
		now.Add(-24*time.Hour).Format(time.RFC3339Nano), nowStr,
	); err != nil {
		t.Fatalf("update grace row: %v", err)
	}
	issued, err := entSvc.IssueForUser(ctx, uidDB)
	if err != nil {
		t.Fatalf("issue capped grace: %v", err)
	}
	maxExpectedGrace := now.Add(config.MaxGracePeriod).Unix()
	if issued.Claims.GraceUntil > maxExpectedGrace {
		t.Fatalf("grace_until=%d exceeded 30d cap %d", issued.Claims.GraceUntil, maxExpectedGrace)
	}
	// Advance clock to year 2050 -> must resolve strictly to PlanFree.
	*now = time.Date(2050, 1, 1, 0, 0, 0, 0, time.UTC)
	assertUserPlan(t, authSvc, entSvc, uidDB, tokDB, config.PlanFree)
}

func TestUnmatchedOrderRefundDoesNotRevokeWrongSubscription(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)

	// 1. Unrelated one-off LemonSqueezy order_refunded with custom_data.user_id must NOT touch active subscription.
	uid, tok := registerFreeUser(t, authSvc, "multi-ls@example.com")
	createSub := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_created","webhook_id":"wh_ml_1","custom_data":{"user_id":%q}},
		"data":{"type":"subscriptions","id":"sub_ml_pro","attributes":{"status":"active","order_id":7001,"customer_id":8001,"variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
	}`, uid, futureEnd, now.Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(createSub), createSub); err != nil || !res.Processed {
		t.Fatalf("create ls sub: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	oneOffRefund := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"order_refunded","webhook_id":"wh_ml_oneoff","custom_data":{"user_id":%q}},
		"data":{"type":"orders","id":"9999","attributes":{"customer_id":8001,"status":"refunded","refunded":true,"updated_at":%q}}
	}`, uid, now.Add(time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(oneOffRefund), oneOffRefund); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
		t.Fatalf("unrelated one-off order_refunded expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
	}
	// Active subscription must remain intact!
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	// 2. Ambiguous Stripe customer-only refund across 2 active subscriptions fails closed without revoking either.
	uid2, tok2 := registerFreeUser(t, authSvc, "multi-stripe@example.com")
	futureUnix := now.Add(30 * 24 * time.Hour).Unix()
	for _, s := range []struct{ id, price string }{{"sub_ms_1", "price_sync"}, {"sub_ms_2", "price_pro"}} {
		body := []byte(fmt.Sprintf(`{
			"id":"evt_%s","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":%q,"customer":"cus_ms_shared","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":%q}}]}}}
		}`, s.id, now.Unix(), s.id, futureUnix, uid2, s.price))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, body), body); err != nil || !res.Processed {
			t.Fatalf("create %s: res=%+v err=%v", s.id, res, err)
		}
	}
	ambigRefund := []byte(fmt.Sprintf(`{
		"id":"evt_ms_ambig","type":"charge.refunded","created":%d,
		"data":{"object":{"id":"ch_ms_unknown","customer":"cus_ms_shared","status":"succeeded","refunded":true}}
	}`, now.Unix()+10))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, ambigRefund), ambigRefund); !errors.Is(err, ErrAmbiguousWebhookTarget) || res != nil {
		t.Fatalf("ambiguous customer refund expected ErrAmbiguousWebhookTarget, got res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid2, tok2, config.PlanCompanionPro)
}

func TestLemonSqueezyDisputesPartialRefundsPlanChangesAndInvoiceShape(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)
	period1 := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)

	// 1. subscription_plan_changed + dispute_created + blocked update + dispute_resolved(won) + partial_refund.
	uid, tok := registerFreeUser(t, authSvc, "ls-dispute@example.com")
	createSync := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_created","webhook_id":"wh_ld_1","custom_data":{"user_id":%q}},
		"data":{"type":"subscriptions","id":"sub_ld_1","attributes":{"status":"active","order_id":5101,"customer_id":6101,"variant_id":"var_sync","renews_at":%q,"updated_at":%q}}
	}`, uid, period1, now.Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(createSync), createSync); err != nil || !res.Processed {
		t.Fatalf("ls create: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionSync)

	planChanged := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_plan_changed","webhook_id":"wh_ld_2","custom_data":{"user_id":%q}},
		"data":{"type":"subscriptions","id":"sub_ld_1","attributes":{"status":"active","order_id":5101,"variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
	}`, uid, period1, now.Add(time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(planChanged), planChanged); err != nil || !res.Processed {
		t.Fatalf("subscription_plan_changed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	// Real documented Subscription Invoice shape (NO renews_at, NO variant_id) recovers past_due -> active.
	payFail := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_payment_failed","webhook_id":"wh_ld_2b"},
		"data":{"type":"subscription-invoices","id":"inv_ld_fail","attributes":{"subscription_id": "sub_ld_1","status":"pending","updated_at":%q}}
	}`, now.Add(90*time.Second).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(payFail), payFail); err != nil || !res.Processed {
		t.Fatalf("payment_failed: res=%+v err=%v", res, err)
	}
	payRecov := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_payment_recovered","webhook_id":"wh_ld_2c"},
		"data":{"type":"subscription-invoices","id":"inv_ld_recov","attributes":{"subscription_id":"sub_ld_1","billing_reason":"renewal","status":"paid","refunded":false,"updated_at":%q}}
	}`, now.Add(100*time.Second).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(payRecov), payRecov); err != nil || !res.Processed {
		t.Fatalf("payment_recovered real invoice shape: res=%+v err=%v", res, err)
	}
	sub, err := billSvc.GetUserSubscription(ctx, uid)
	if err != nil || sub.Status != "active" || sub.Plan != config.PlanCompanionPro {
		t.Fatalf("expected active companion_pro after recovery, got %+v err=%v", sub, err)
	}

	// dispute_created immediately suspends paid access to PlanFree.
	disputeCreated := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"dispute_created","webhook_id":"wh_ld_3"},
		"data":{"type":"disputes","id":"disp_1","attributes":{"order_id":5101,"status":"open","updated_at":%q}}
	}`, now.Add(2*time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(disputeCreated), disputeCreated); err != nil || !res.Processed {
		t.Fatalf("dispute_created: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

	// Regular subscription_updated cannot bypass disputed state.
	bypassUpdate := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_updated","webhook_id":"wh_ld_4"},
		"data":{"type":"subscriptions","id":"sub_ld_1","attributes":{"status":"active","variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
	}`, period1, now.Add(3*time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(bypassUpdate), bypassUpdate); err != nil || !res.Ignored {
		t.Fatalf("update must not bypass disputed state: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

	// dispute_resolved (won) restores active companion_pro because period is still in future.
	disputeWon := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"dispute_resolved","webhook_id":"wh_ld_5"},
		"data":{"type":"disputes","id":"disp_1","attributes":{"order_id":5101,"status":"won","updated_at":%q}}
	}`, now.Add(4*time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(disputeWon), disputeWon); err != nil || !res.Processed {
		t.Fatalf("dispute_resolved(won): res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	// Partial order_refunded (refunded:false, status:"partial_refund") revokes fail-closed to PlanFree.
	partialRefund := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"order_refunded","webhook_id":"wh_ld_6"},
		"data":{"type":"orders","id":"5101","attributes":{"status":"partial_refund","refunded":false,"refunded_amount":500,"updated_at":%q}}
	}`, now.Add(5*time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(partialRefund), partialRefund); err != nil || !res.Processed {
		t.Fatalf("partial order_refunded: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

	// 2. dispute_resolved (lost) transitions permanently to refunded.
	uidLost, tokLost := registerFreeUser(t, authSvc, "ls-dispute-lost@example.com")
	createLost := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_created","webhook_id":"wh_ldl_1","custom_data":{"user_id":%q}},
		"data":{"type":"subscriptions","id":"sub_ldl_1","attributes":{"status":"active","order_id":5202,"variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
	}`, uidLost, period1, now.Format(time.RFC3339)))
	if _, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(createLost), createLost); err != nil {
		t.Fatalf("create lost sub: %v", err)
	}
	dispLostStart := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"dispute_created","webhook_id":"wh_ldl_2"},
		"data":{"type":"disputes","id":"disp_2","attributes":{"order_id":5202,"status":"open","updated_at":%q}}
	}`, now.Add(time.Minute).Format(time.RFC3339)))
	if _, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(dispLostStart), dispLostStart); err != nil {
		t.Fatalf("dispute start: %v", err)
	}
	dispLostEnd := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"dispute_resolved","webhook_id":"wh_ldl_3"},
		"data":{"type":"disputes","id":"disp_2","attributes":{"order_id":5202,"status":"lost","updated_at":%q}}
	}`, now.Add(2*time.Minute).Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(dispLostEnd), dispLostEnd); err != nil || !res.Processed {
		t.Fatalf("dispute lost: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidLost, tokLost, config.PlanFree)

	// 3. dispute_resolved (won) AFTER paid period has already expired must NOT restore active access.
	uidExp, tokExp := registerFreeUser(t, authSvc, "ls-dispute-won-expired@example.com")
	shortEnd := now.Add(2 * time.Hour).Format(time.RFC3339)
	createExp := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"subscription_created","webhook_id":"wh_lde_1","custom_data":{"user_id":%q}},
		"data":{"type":"subscriptions","id":"sub_lde_1","attributes":{"status":"active","order_id":5303,"variant_id":"var_pro","renews_at":%q,"updated_at":%q}}
	}`, uidExp, shortEnd, now.Format(time.RFC3339)))
	if _, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(createExp), createExp); err != nil {
		t.Fatalf("create short sub: %v", err)
	}
	dispExpStart := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"dispute_created","webhook_id":"wh_lde_2"},
		"data":{"type":"disputes","id":"disp_3","attributes":{"order_id":5303,"status":"open","updated_at":%q}}
	}`, now.Add(time.Minute).Format(time.RFC3339)))
	if _, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(dispExpStart), dispExpStart); err != nil {
		t.Fatalf("dispute exp start: %v", err)
	}
	*now = now.Add(3 * time.Hour)
	dispExpWon := []byte(fmt.Sprintf(`{
		"meta":{"event_name":"dispute_resolved","webhook_id":"wh_lde_3"},
		"data":{"type":"disputes","id":"disp_3","attributes":{"order_id":5303,"status":"won","updated_at":%q}}
	}`, now.Format(time.RFC3339)))
	if res, err := billSvc.HandleWebhook(ctx, "lemon_squeezy", lemonHeaders(dispExpWon), dispExpWon); err != nil || !res.Processed {
		t.Fatalf("dispute won after expiry: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidExp, tokExp, config.PlanFree)
}

func TestPostgresForUpdateOwnershipGuardAndConcurrency(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)
	futureEnd := now.Add(30 * 24 * time.Hour).Unix()

	// 1. Verify PostgreSQL SQL shape uses FOR UPDATE, non-terminal SQL filter,
	// and ownership/disputed/monotonic guards.
	pgSelect := storage.RebindQuery(storage.DriverPostgres, selectSubscriptionByColumnSQL("latest_charge_id", " FOR UPDATE"))
	if !strings.Contains(pgSelect, "FOR UPDATE") ||
		!strings.Contains(pgSelect, "status NOT IN ('refunded', 'expired')") ||
		!strings.Contains(pgSelect, "$1") || !strings.Contains(pgSelect, "$2") {
		t.Fatalf("unexpected postgres select query: %s", pgSelect)
	}
	pgUpsert := storage.RebindQuery(storage.DriverPostgres, upsertSubscriptionSQL())
	if !strings.Contains(pgUpsert, "WHERE subscriptions.user_id = excluded.user_id") ||
		!strings.Contains(pgUpsert, "subscriptions.status NOT IN ('refunded', 'expired', 'disputed')") ||
		!strings.Contains(pgUpsert, "excluded.last_event_at >= subscriptions.last_event_at") ||
		!strings.Contains(pgUpsert, "excluded.current_period_end >= subscriptions.current_period_end") {
		t.Fatalf("upsert missing ownership/terminal/disputed/monotonic guard: %s", pgUpsert)
	}

	// 2. Cross-user hijack attempt referencing another user's external_id fails with ErrSubscriptionOwnershipMismatch.
	uidA, tokA := registerFreeUser(t, authSvc, "owner-a@example.com")
	uidB, tokB := registerFreeUser(t, authSvc, "attacker-b@example.com")

	ownerCreate := []byte(fmt.Sprintf(`{
		"id":"evt_own_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_owned_by_a","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), futureEnd, uidA))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, ownerCreate), ownerCreate); err != nil || !res.Processed {
		t.Fatalf("owner create: res=%+v err=%v", res, err)
	}

	hijack := []byte(fmt.Sprintf(`{
		"id":"evt_own_hijack","type":"customer.subscription.updated","created":%d,
		"data":{"object":{"id":"sub_owned_by_a","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix()+10, futureEnd+86400, uidB))
	if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, hijack), hijack); !errors.Is(err, ErrSubscriptionOwnershipMismatch) {
		t.Fatalf("cross-user hijack expected ErrSubscriptionOwnershipMismatch, got %v", err)
	}
	assertUserPlan(t, authSvc, entSvc, uidA, tokA, config.PlanCompanionPro)
	assertUserPlan(t, authSvc, entSvc, uidB, tokB, config.PlanFree)

	// 3. Concurrent webhook deliveries on same subscription converge safely without races.
	uidC, tokC := registerFreeUser(t, authSvc, "concurrent-c@example.com")
	baseBody := []byte(fmt.Sprintf(`{
		"id":"evt_conc_init","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_conc_1","customer":"cus_conc_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
	}`, now.Unix(), futureEnd, uidC))
	if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, baseBody), baseBody); err != nil {
		t.Fatalf("conc init: %v", err)
	}

	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			body := []byte(fmt.Sprintf(`{
				"id":"evt_conc_%d","type":"customer.subscription.updated","created":%d,
				"data":{"object":{"id":"sub_conc_1","customer":"cus_conc_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
			}`, idx, now.Unix()+int64(idx+1), futureEnd+int64((idx+1)*3600), uidC))
			_, _ = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, body), body)
		}(i)
	}
	close(start)
	wg.Wait()
	assertUserPlan(t, authSvc, entSvc, uidC, tokC, config.PlanCompanionPro)
}

func TestStripeCheckoutNoPaymentRequiredAndEmptyStatusRejections(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	futureUnix := now.Add(14 * 24 * time.Hour).Unix()
	futureISO := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)

	// 1. Stripe checkout.session.completed payment_status="no_payment_required" with verified catalog price + bounded period.
	uidTrial, tokTrial := registerFreeUser(t, authSvc, "stripe-trial@example.com")
	trialCS := []byte(fmt.Sprintf(`{
		"id":"evt_npr_1","type":"checkout.session.completed","created":%d,
		"data":{"object":{"id":"cs_npr_1","mode":"subscription","subscription":"sub_npr_1","client_reference_id":%q,"status":"complete","payment_status":"no_payment_required","current_period_end":%d,"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), uidTrial, futureUnix))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, trialCS), trialCS); err != nil || !res.Processed {
		t.Fatalf("no_payment_required verified checkout failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidTrial, tokTrial, config.PlanCompanionPro)

	// 2. Stripe checkout.session.completed payment_status="no_payment_required" WITHOUT period_end/items fails closed;
	// companion customer.subscription.created (trialing) authoritatively activates it.
	uidCoupon, tokCoupon := registerFreeUser(t, authSvc, "stripe-coupon@example.com")
	couponCS := []byte(fmt.Sprintf(`{
		"id":"evt_npr_2","type":"checkout.session.completed","created":%d,
		"data":{"object":{"id":"cs_npr_2","mode":"subscription","subscription":"sub_npr_2","client_reference_id":%q,"status":"complete","payment_status":"no_payment_required"}}
	}`, now.Unix(), uidCoupon))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, couponCS), couponCS); err != nil || !res.Ignored {
		t.Fatalf("unbounded no_payment_required checkout must fail closed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidCoupon, tokCoupon, config.PlanFree)

	couponSub := []byte(fmt.Sprintf(`{
		"id":"evt_npr_3","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_npr_2","status":"trialing","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
	}`, now.Unix()+1, futureUnix, uidCoupon))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, couponSub), couponSub); err != nil || !res.Processed {
		t.Fatalf("authoritative trialing subscription.created failed: res=%+v err=%v", res, err)
	}
	assertUserPlan(t, authSvc, entSvc, uidCoupon, tokCoupon, config.PlanCompanionSync)

	// 3. Finding #11: empty status / paid==nil rejected as active across Paddle, LemonSqueezy, and Stripe.
	emptyCases := []struct {
		name     string
		provider string
		body     func(uid string) []byte
	}{
		{
			name:     "paddle_activated_empty_status",
			provider: "paddle",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"event_id":"evt_es_1","event_type":"subscription.activated","data":{"id":"sub_es_1","status":"","custom_data":{"user_id":%q},"current_billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}}`, uid, futureISO))
			},
		},
		{
			name:     "paddle_resumed_empty_status",
			provider: "paddle",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"event_id":"evt_es_2","event_type":"subscription.resumed","data":{"id":"sub_es_2","status":"","custom_data":{"user_id":%q},"current_billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}}`, uid, futureISO))
			},
		},
		{
			name:     "paddle_tx_completed_empty_status",
			provider: "paddle",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"event_id":"evt_es_3","event_type":"transaction.completed","data":{"id":"txn_es_3","status":"","custom_data":{"user_id":%q},"billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}}`, uid, futureISO))
			},
		},
		{
			name:     "paddle_tx_paid_empty_status",
			provider: "paddle",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"event_id":"evt_es_4","event_type":"transaction.paid","data":{"id":"txn_es_4","status":"","custom_data":{"user_id":%q},"billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}}`, uid, futureISO))
			},
		},
		{
			name:     "lemon_payment_success_empty_status",
			provider: "lemon_squeezy",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"meta":{"event_name":"subscription_payment_success","webhook_id":"wh_es_5","custom_data":{"user_id":%q}},"data":{"id":"inv_es_5","attributes":{"subscription_id":"sub_es_5","status":"","variant_id":"var_pro","renews_at":%q}}}`, uid, futureISO))
			},
		},
		{
			name:     "lemon_payment_recovered_empty_status",
			provider: "lemon_squeezy",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"meta":{"event_name":"subscription_payment_recovered","webhook_id":"wh_es_6","custom_data":{"user_id":%q}},"data":{"id":"inv_es_6","attributes":{"subscription_id":"sub_es_6","status":"","variant_id":"var_pro","renews_at":%q}}}`, uid, futureISO))
			},
		},
		{
			name:     "stripe_invoice_paid_nil_paid",
			provider: "stripe",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"id":"evt_es_7","type":"invoice.paid","data":{"object":{"id":"in_es_7","subscription":"sub_es_7","status":"paid","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, futureUnix, uid))
			},
		},
		{
			name:     "stripe_invoice_paid_empty_status",
			provider: "stripe",
			body: func(uid string) []byte {
				return []byte(fmt.Sprintf(`{"id":"evt_es_8","type":"invoice.paid","data":{"object":{"id":"in_es_8","subscription":"sub_es_8","status":"","paid":true,"current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`, futureUnix, uid))
			},
		},
	}

	for i, tc := range emptyCases {
		t.Run(tc.name, func(t *testing.T) {
			uid, tok := registerFreeUser(t, authSvc, fmt.Sprintf("empty-status-%d@example.com", i))
			body := tc.body(uid)
			var hdrs http.Header
			switch tc.provider {
			case "stripe":
				hdrs = stripeHeaders(*now, body)
			case "paddle":
				hdrs = paddleHeaders(*now, body)
			case "lemon_squeezy":
				hdrs = lemonHeaders(body)
			}
			res, err := billSvc.HandleWebhook(ctx, tc.provider, hdrs, body)
			if err != nil || res.Processed || !res.Ignored {
				t.Fatalf("expected ignored webhook for %s, got res=%+v err=%v", tc.name, res, err)
			}
			assertNoSubscriptionRows(t, db, uid)
			assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		})
	}
}

func TestGetUserSubscriptionReturnsEffectivePlanAfterExpiry(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, _, _, now := setupBillingSecurityTestEnv(t)

	uid, tok := registerFreeUser(t, authSvc, "expired-api@example.com")
	periodEnd := now.Add(10 * 24 * time.Hour)
	createBody := []byte(fmt.Sprintf(`{
		"id":"evt_expapi_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_expapi_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), periodEnd.Unix(), uid))
	if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil || !res.Processed {
		t.Fatalf("create sub: res=%+v err=%v", res, err)
	}

	mux := http.NewServeMux()
	billSvc.RegisterRoutes(mux, authSvc)

	fetchSub := func() SubscriptionStatus {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/v1/billing/subscription", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		rr := httptest.NewRecorder()
		mux.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			t.Fatalf("GET /v1/billing/subscription status = %d, body=%s", rr.Code, rr.Body.String())
		}
		var out SubscriptionStatus
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode subscription status: %v", err)
		}
		return out
	}

	// Active before expiry.
	activeSub := fetchSub()
	if activeSub.Plan != config.PlanCompanionPro || activeSub.Status != "active" {
		t.Fatalf("before expiry expected companion_pro/active, got %+v", activeSub)
	}

	// Still within 14d grace window after periodEnd.
	*now = periodEnd.Add(5 * 24 * time.Hour)
	graceSub := fetchSub()
	if graceSub.Plan != config.PlanCompanionPro {
		t.Fatalf("within grace expected companion_pro, got %+v", graceSub)
	}

	// Past current_period_end + grace_until -> GET /v1/billing/subscription MUST return free/expired.
	*now = periodEnd.Add(15 * 24 * time.Hour)
	expiredSub := fetchSub()
	if expiredSub.Plan != config.PlanFree || expiredSub.Status != "expired" {
		t.Fatalf("after expiry expected free/expired, got %+v", expiredSub)
	}
}
