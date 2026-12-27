package billing

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func postStripeWebhookViaHTTP(t *testing.T, mux *http.ServeMux, now time.Time, body []byte) (int, WebhookResult) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/billing/webhooks/stripe", bytes.NewReader(body))
	for k, vals := range stripeHeaders(now, body) {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)
	var out WebhookResult
	if rr.Code == http.StatusOK {
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode webhook result: %v body=%s", err, rr.Body.String())
		}
	}
	return rr.Code, out
}

func TestDuplicateWebhookReplayUsesOnConflictDoNothingCleanTx(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)

	// 1. Verify PostgreSQL-rebound SQL uses ON CONFLICT(provider, event_id) DO NOTHING
	// so duplicate delivery never raises 23505 or aborts an open PG transaction.
	pgInsert := storage.RebindQuery(storage.DriverPostgres, insertBillingEventIfAbsentSQL())
	if !strings.Contains(pgInsert, "ON CONFLICT(provider, event_id) DO NOTHING") ||
		!strings.Contains(pgInsert, "$1") || !strings.Contains(pgInsert, "$6") {
		t.Fatalf("unexpected postgres billing_events insert SQL: %s", pgInsert)
	}

	// 2. Duplicate insert inside a single transaction returns (false, nil) without
	// raising a unique-constraint error, leaving the transaction cleanly usable.
	if err := db.WithTx(ctx, func(tx *storage.Tx) error {
		nowStr := formatSQLTimestamp(*now)
		first, err := insertBillingEventIfAbsentTx(ctx, tx, "evt_row_1", "stripe", "evt_dup_tx_1", "customer.subscription.created", "abc", nowStr)
		if err != nil || !first {
			t.Fatalf("first insert = (%v, %v), want (true, nil)", first, err)
		}
		second, err := insertBillingEventIfAbsentTx(ctx, tx, "evt_row_2", "stripe", "evt_dup_tx_1", "customer.subscription.created", "abc", nowStr)
		if err != nil || second {
			t.Fatalf("second insert = (%v, %v), want (false, nil)", second, err)
		}
		var count int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM billing_events WHERE provider = 'stripe' AND event_id = 'evt_dup_tx_1'`).Scan(&count); err != nil {
			t.Fatalf("follow-up query in same tx failed: %v", err)
		}
		if count != 1 {
			t.Fatalf("billing_events count = %d, want 1", count)
		}
		return nil
	}); err != nil {
		t.Fatalf("duplicate insert tx failed: %v", err)
	}

	// 3. Full HTTP replay returns 200 OK with Duplicate: true (never 500).
	mux := http.NewServeMux()
	billSvc.RegisterRoutes(mux, authSvc)
	uid, tok := registerFreeUser(t, authSvc, "dup-replay-http@example.com")
	body := []byte(fmt.Sprintf(`{
		"id":"evt_dup_http_1","type":"customer.subscription.created","created":%d,
		"data":{"object":{"id":"sub_dup_http_1","customer":"cus_dup_http_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
	}`, now.Unix(), now.Add(30*24*time.Hour).Unix(), uid))

	code1, res1 := postStripeWebhookViaHTTP(t, mux, *now, body)
	if code1 != http.StatusOK || !res1.Processed || res1.Duplicate {
		t.Fatalf("first webhook HTTP status=%d res=%+v, want 200 processed", code1, res1)
	}
	code2, res2 := postStripeWebhookViaHTTP(t, mux, *now, body)
	if code2 != http.StatusOK || res2.Processed || !res2.Duplicate {
		t.Fatalf("duplicate webhook HTTP status=%d res=%+v, want 200 duplicate", code2, res2)
	}
	assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

	// 4. Opt-in live PostgreSQL verification when a test PG URL is configured.
	t.Run("postgres_live_duplicate_replay", func(t *testing.T) {
		var pgURL string
		for _, envKey := range []string{"COMPANION_CLOUD_TEST_PG_URL", "TEST_POSTGRES_URL", "DATABASE_URL"} {
			v := strings.TrimSpace(os.Getenv(envKey))
			lower := strings.ToLower(v)
			if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
				pgURL = v
				break
			}
		}
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured")
		}
		pgDB, err := storage.Open(ctx, pgURL)
		if err != nil {
			t.Fatalf("open postgres: %v", err)
		}
		t.Cleanup(func() { _ = pgDB.Close() })

		var wg sync.WaitGroup
		migrateErrs := make([]error, 4)
		for i := range migrateErrs {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				migrateErrs[idx] = pgDB.Migrate(ctx)
			}(i)
		}
		wg.Wait()
		for i, mErr := range migrateErrs {
			if mErr != nil {
				t.Fatalf("concurrent postgres migrate[%d]: %v", i, mErr)
			}
		}

		cfg := config.DefaultConfig()
		cfg.Mode = config.ModeCloud
		cfg.Billing = config.BillingConfig{
			DefaultProvider:     "redeem_code",
			StripeWebhookSecret: "whsec_test_secret",
			StripePricePlans:    map[string]string{"price_pro": config.PlanCompanionPro},
		}
		pgNow := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		pgAuth := auth.NewService(pgDB, cfg)
		pgAuth.SetClock(func() time.Time { return pgNow })
		pgBill := NewService(pgDB, cfg)
		pgBill.SetClock(func() time.Time { return pgNow })
		pgMux := http.NewServeMux()
		pgBill.RegisterRoutes(pgMux, pgAuth)

		suffix := fmt.Sprintf("%d", time.Now().UnixNano())
		pgUID, _ := registerFreeUser(t, pgAuth, "pg-dup-"+suffix+"@example.test")
		pgBody := []byte(fmt.Sprintf(`{
			"id":"evt_pg_dup_%s","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_pg_dup_%s","customer":"cus_pg_dup_%s","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, suffix, pgNow.Unix(), suffix, suffix, pgNow.Add(30*24*time.Hour).Unix(), pgUID))

		c1, r1 := postStripeWebhookViaHTTP(t, pgMux, pgNow, pgBody)
		if c1 != http.StatusOK || !r1.Processed || r1.Duplicate {
			t.Fatalf("pg first webhook status=%d res=%+v", c1, r1)
		}
		c2, r2 := postStripeWebhookViaHTTP(t, pgMux, pgNow, pgBody)
		if c2 != http.StatusOK || r2.Processed || !r2.Duplicate {
			t.Fatalf("pg duplicate webhook status=%d res=%+v, want 200 duplicate", c2, r2)
		}
	})
}

func TestPausedSubscriptionCanceledOrPastDueNeverResurrectsPaid(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	mux := http.NewServeMux()
	billSvc.RegisterRoutes(mux, authSvc)

	setupPausedPro := func(t *testing.T, email, subID, custID string) (string, string, time.Time) {
		t.Helper()
		uid, tok := registerFreeUser(t, authSvc, email)
		periodEnd := now.Add(30 * 24 * time.Hour)
		createBody := []byte(fmt.Sprintf(`{
			"id":"evt_create_%s","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":%q,"customer":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, subID, now.Unix(), subID, custID, periodEnd.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil || !res.Processed {
			t.Fatalf("create %s: res=%+v err=%v", subID, res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		pauseBody := []byte(fmt.Sprintf(`{
			"id":"evt_pause_%s","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":%q,"customer":%q,"status":"paused","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, subID, now.Unix()+10, subID, custID, periodEnd.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pauseBody), pauseBody); err != nil || !res.Processed {
			t.Fatalf("pause %s: res=%+v err=%v", subID, res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		return uid, tok, periodEnd
	}

	t.Run("paused_to_canceled_no_period_end_stays_free", func(t *testing.T) {
		uid, tok, _ := setupPausedPro(t, "paused-cancel-noperiod@example.com", "sub_pc_1", "cus_pc_1")
		cancelBody := []byte(fmt.Sprintf(`{
			"id":"evt_cancel_sub_pc_1","type":"customer.subscription.deleted","created":%d,
			"data":{"object":{"id":"sub_pc_1","customer":"cus_pc_1","status":"canceled","metadata":{"user_id":%q}}}
		}`, now.Unix()+20, uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, cancelBody), cancelBody); err != nil || !res.Processed {
			t.Fatalf("cancel paused sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		sub := getSubscriptionViaHTTP(t, mux, tok)
		if sub.Plan != config.PlanFree || sub.Status != "expired" {
			t.Fatalf("paused->canceled expected free/expired, got %+v", sub)
		}
		var storedPlan string
		if err := db.QueryRow(ctx, `SELECT plan FROM subscriptions WHERE external_id = 'sub_pc_1'`).Scan(&storedPlan); err != nil || storedPlan != config.PlanFree {
			t.Fatalf("stored plan=%q err=%v, want %q", storedPlan, err, config.PlanFree)
		}
	})

	t.Run("paused_to_canceled_with_future_period_end_stays_free", func(t *testing.T) {
		uid, tok, periodEnd := setupPausedPro(t, "paused-cancel-future@example.com", "sub_pc_2", "cus_pc_2")
		cancelBody := []byte(fmt.Sprintf(`{
			"id":"evt_cancel_sub_pc_2","type":"customer.subscription.deleted","created":%d,
			"data":{"object":{"id":"sub_pc_2","customer":"cus_pc_2","status":"canceled","current_period_end":%d,"metadata":{"user_id":%q}}}
		}`, now.Unix()+20, periodEnd.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, cancelBody), cancelBody); err != nil || !res.Processed {
			t.Fatalf("cancel paused sub with period_end: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		sub := getSubscriptionViaHTTP(t, mux, tok)
		if sub.Plan != config.PlanFree || sub.Status != "expired" {
			t.Fatalf("paused->canceled(future period) expected free/expired, got %+v", sub)
		}
	})

	t.Run("paused_to_past_due_stays_free", func(t *testing.T) {
		uid, tok, periodEnd := setupPausedPro(t, "paused-pastdue@example.com", "sub_pc_3", "cus_pc_3")
		pastDueBody := []byte(fmt.Sprintf(`{
			"id":"evt_pastdue_sub_pc_3","type":"invoice.payment_failed","created":%d,
			"data":{"object":{"id":"in_pc_3","subscription":"sub_pc_3","customer":"cus_pc_3","status":"open","lines":{"data":[{"period":{"end":%d}}]}}}
		}`, now.Unix()+20, periodEnd.Unix()))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pastDueBody), pastDueBody); err != nil || !res.Processed {
			t.Fatalf("past_due paused sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		sub := getSubscriptionViaHTTP(t, mux, tok)
		if sub.Plan != config.PlanFree || sub.Status != "expired" {
			t.Fatalf("paused->past_due expected free/expired, got %+v", sub)
		}
	})

	t.Run("paused_explicit_active_resume_restores_paid", func(t *testing.T) {
		uid, tok, periodEnd := setupPausedPro(t, "paused-resume@example.com", "sub_pc_4", "cus_pc_4")
		resumeBody := []byte(fmt.Sprintf(`{
			"id":"evt_resume_sub_pc_4","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_pc_4","customer":"cus_pc_4","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now.Unix()+20, periodEnd.Add(24*time.Hour).Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, resumeBody), resumeBody); err != nil || !res.Processed {
			t.Fatalf("resume paused sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})
}

func TestSameTimestampStaleActiveCannotResurrectCanceledOrPaused(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	mux := http.NewServeMux()
	billSvc.RegisterRoutes(mux, authSvc)
	futureEnd := now.Add(30 * 24 * time.Hour)

	t.Run("canceled_same_timestamp_active_ignored_strictly_newer_resumes", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "same-ts-cancel@example.com")
		ts := now.Unix()

		createBody := []byte(fmt.Sprintf(`{
			"id":"evt_sts_c_1","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_sts_c_1","customer":"cus_sts_c_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, futureEnd.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil || !res.Processed {
			t.Fatalf("create sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Immediate cancellation at the exact same timestamp T.
		deleteBody := []byte(fmt.Sprintf(`{
			"id":"evt_sts_c_2","type":"customer.subscription.deleted","created":%d,
			"data":{"object":{"id":"sub_sts_c_1","customer":"cus_sts_c_1","status":"canceled","current_period_end":%d,"metadata":{"user_id":%q}}}
		}`, ts, ts, uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, deleteBody), deleteBody); err != nil || !res.Processed {
			t.Fatalf("delete sub at T: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		// Out-of-order stale active update at the EXACT same timestamp T must fail closed.
		staleActive := []byte(fmt.Sprintf(`{
			"id":"evt_sts_c_3","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_sts_c_1","customer":"cus_sts_c_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, futureEnd.Unix(), uid))
		res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, staleActive), staleActive)
		if err != nil || res.Processed || !res.Ignored {
			t.Fatalf("same-timestamp active update must be ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
		subAfterStale := getSubscriptionViaHTTP(t, mux, tok)
		if subAfterStale.Plan != config.PlanFree || subAfterStale.Status != "expired" {
			t.Fatalf("after same-timestamp stale active expected free/expired, got %+v", subAfterStale)
		}
		var dbStatus string
		if err := db.QueryRow(ctx, `SELECT status FROM subscriptions WHERE external_id = 'sub_sts_c_1'`).Scan(&dbStatus); err != nil || dbStatus != "canceled" {
			t.Fatalf("db status=%q err=%v, want canceled", dbStatus, err)
		}

		// Strictly newer timestamp T+1s legitimately reactivates the subscription.
		newerActive := []byte(fmt.Sprintf(`{
			"id":"evt_sts_c_4","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_sts_c_1","customer":"cus_sts_c_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts+1, futureEnd.Unix(), uid))
		res, err = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, newerActive), newerActive)
		if err != nil || !res.Processed || res.Ignored {
			t.Fatalf("strictly newer T+1s active resume failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
		subAfterResume := getSubscriptionViaHTTP(t, mux, tok)
		if subAfterResume.Plan != config.PlanCompanionPro || subAfterResume.Status != "active" {
			t.Fatalf("after T+1s resume expected companion_pro/active, got %+v", subAfterResume)
		}
	})

	t.Run("paused_same_timestamp_active_ignored_strictly_newer_resumes", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "same-ts-pause@example.com")
		ts := now.Unix()

		createBody := []byte(fmt.Sprintf(`{
			"id":"evt_sts_p_1","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_sts_p_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, futureEnd.Unix(), uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil {
			t.Fatalf("create sub: %v", err)
		}
		pauseBody := []byte(fmt.Sprintf(`{
			"id":"evt_sts_p_2","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_sts_p_1","status":"paused","current_period_end":%d,"metadata":{"user_id":%q}}}
		}`, ts, futureEnd.Unix(), uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pauseBody), pauseBody); err != nil {
			t.Fatalf("pause sub: %v", err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		staleActive := []byte(fmt.Sprintf(`{
			"id":"evt_sts_p_3","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_sts_p_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, futureEnd.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, staleActive), staleActive); err != nil || res.Processed || !res.Ignored {
			t.Fatalf("same-timestamp active on paused must be ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		newerActive := []byte(fmt.Sprintf(`{
			"id":"evt_sts_p_4","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_sts_p_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts+1, futureEnd.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, newerActive), newerActive); err != nil || !res.Processed {
			t.Fatalf("strictly newer T+1s resume on paused failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})
}

func TestPaddleAdjustmentRefundAndChargeIDNoCustomerFallback(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, _, now := setupBillingSecurityTestEnv(t)
	futureISO := now.Add(30 * 24 * time.Hour).Format(time.RFC3339)
	futureUnix := now.Add(30 * 24 * time.Hour).Unix()

	t.Run("paddle_adjustment_created_customer_only_does_not_revoke_unrelated_sub", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "pdl-adj-custonly@example.com")
		createSub := []byte(fmt.Sprintf(`{
			"event_id":"evt_r5_pdl_1","event_type":"subscription.activated",
			"data":{"id":"sub_r5_pdl_1","customer_id":"ctm_r5_pdl_1","status":"active","custom_data":{"user_id":%q},"current_billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}
		}`, uid, futureISO))
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, createSub), createSub); err != nil || !res.Processed {
			t.Fatalf("create paddle sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// One-off adjustment.created without subscription_id or transaction_id carrying customer_id.
		adjNoTxn := []byte(`{
			"event_id":"evt_r5_pdl_adj_1","event_type":"adjustment.created",
			"data":{"id":"adj_r5_1","customer_id":"ctm_r5_pdl_1","action":"refund","status":"approved"}
		}`)
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, adjNoTxn), adjNoTxn); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("paddle customer-only adjustment.created expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// One-off adjustment.created with mismatched transaction_id on activated-only sub (empty latest_charge_id).
		adjMismatchTxn := []byte(`{
			"event_id":"evt_r5_pdl_adj_2","event_type":"adjustment.created",
			"data":{"id":"adj_r5_2","transaction_id":"txn_r5_oneoff_999","customer_id":"ctm_r5_pdl_1","action":"refund","status":"approved"}
		}`)
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, adjMismatchTxn), adjMismatchTxn); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("paddle mismatched-txn adjustment.created expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Mixed-case adjustment.updated without subscription_id must also refuse customer fallback.
		adjUpdated := []byte(`{
			"event_id":"evt_r5_pdl_adj_3","event_type":"Adjustment.Updated",
			"data":{"id":"adj_r5_3","transaction_id":"txn_r5_oneoff_998","customer_id":"ctm_r5_pdl_1","action":"refund","status":"approved"}
		}`)
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, adjUpdated), adjUpdated); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("paddle adjustment.updated expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})

	t.Run("paddle_adjustment_matching_transaction_id_revokes_and_mismatch_does_not", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "pdl-adj-txnmatch@example.com")
		txDone := []byte(fmt.Sprintf(`{
			"event_id":"evt_r5_pdl_tx_1","event_type":"transaction.completed",
			"data":{"id":"txn_r5_sub_1","subscription_id":"sub_r5_pdl_2","customer_id":"ctm_r5_pdl_2","status":"completed","custom_data":{"user_id":%q},"billing_period":{"ends_at":%q},"items":[{"price":{"id":"pri_pro"}}]}
		}`, uid, futureISO))
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, txDone), txDone); err != nil || !res.Processed {
			t.Fatalf("create paddle tx sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Mismatched transaction_id must not revoke.
		adjOther := []byte(`{
			"event_id":"evt_r5_pdl_tx_2","event_type":"adjustment.created",
			"data":{"id":"adj_r5_other","transaction_id":"txn_r5_unrelated","customer_id":"ctm_r5_pdl_2","action":"refund","status":"approved"}
		}`)
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, adjOther), adjOther); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("mismatched txn adjustment expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Matching transaction_id revokes directly via latest_charge_id.
		adjMatch := []byte(`{
			"event_id":"evt_r5_pdl_tx_3","event_type":"adjustment.created",
			"data":{"id":"adj_r5_match","transaction_id":"txn_r5_sub_1","customer_id":"ctm_r5_pdl_2","action":"refund","status":"approved"}
		}`)
		if res, err := billSvc.HandleWebhook(ctx, "paddle", paddleHeaders(*now, adjMatch), adjMatch); err != nil || !res.Processed {
			t.Fatalf("matching txn adjustment failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)
	})

	t.Run("stripe_charge_dispute_created_refuses_unmatched_charge_and_non_invoice_customer_fallback", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "str-dispute-custfb@example.com")
		createSub := []byte(fmt.Sprintf(`{
			"id":"evt_r5_disp_1","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_r5_disp_1","customer":"cus_r5_disp_1","latest_invoice":"in_r5_disp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, now.Unix(), futureUnix, uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createSub), createSub); err != nil || !res.Processed {
			t.Fatalf("create stripe sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Unmatched charge_id on charge.dispute.created refuses customer fallback.
		disputeUnmatchedCharge := []byte(fmt.Sprintf(`{
			"id":"evt_r5_disp_2","type":"charge.dispute.created","created":%d,
			"data":{"object":{"id":"dp_r5_2","charge":"ch_r5_other_charge","customer":"cus_r5_disp_1","status":"needs_response"}}
		}`, now.Unix()+10))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, disputeUnmatchedCharge), disputeUnmatchedCharge); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("unmatched-charge dispute expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)

		// Non-invoice charge.dispute.created without charge_id also refuses customer fallback against invoice-backed sub.
		disputeCustOnly := []byte(fmt.Sprintf(`{
			"id":"evt_r5_disp_3","type":"charge.dispute.created","created":%d,
			"data":{"object":{"id":"dp_r5_3","customer":"cus_r5_disp_1","status":"needs_response"}}
		}`, now.Unix()+20))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, disputeCustOnly), disputeCustOnly); !errors.Is(err, ErrUnresolvedWebhookTarget) || res != nil {
			t.Fatalf("non-invoice customer-only dispute expected ErrUnresolvedWebhookTarget, got res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})
}

func TestSameTimestampActiveAfterPastDueAndLegacyRowFallback(t *testing.T) {
	ctx := context.Background()
	billSvc, authSvc, entSvc, db, now := setupBillingSecurityTestEnv(t)
	mux := http.NewServeMux()
	billSvc.RegisterRoutes(mux, authSvc)
	p30 := now.Add(30 * 24 * time.Hour)
	p60 := now.Add(60 * 24 * time.Hour)

	t.Run("paused_to_past_due_T_to_active_T_ignored_and_T_plus_1_resumes", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "r5-paused-pd-active@example.com")
		ts := now.Unix()

		createBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_pp_1","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_r5_pp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts-20, p30.Unix(), uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil {
			t.Fatalf("create sub: %v", err)
		}
		pauseBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_pp_2","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_pp_1","status":"paused","current_period_end":%d,"metadata":{"user_id":%q}}}
		}`, ts-10, p30.Unix(), uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pauseBody), pauseBody); err != nil {
			t.Fatalf("pause sub: %v", err)
		}
		pastDueBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_pp_3","type":"invoice.payment_failed","created":%d,
			"data":{"object":{"id":"in_r5_pp_3","subscription":"sub_r5_pp_1","status":"open"}}
		}`, ts))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pastDueBody), pastDueBody); err != nil || !res.Processed {
			t.Fatalf("past_due sub: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		// Equal-timestamp active at T must fail closed.
		staleActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_pp_4","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_pp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, p60.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, staleActive), staleActive); err != nil || res.Processed || !res.Ignored {
			t.Fatalf("same-ts active after paused->past_due must be ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		// Strictly newer T+1s resumes cleanly.
		newerActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_pp_5","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_pp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts+1, p60.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, newerActive), newerActive); err != nil || !res.Processed {
			t.Fatalf("T+1s active resume failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})

	t.Run("canceled_to_past_due_T_to_active_T_ignored_and_T_plus_1_resumes", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "r5-canceled-pd-active@example.com")
		ts := now.Unix()

		createBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_cp_1","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_r5_cp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts-20, p30.Unix(), uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil {
			t.Fatalf("create sub: %v", err)
		}
		cancelBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_cp_2","type":"customer.subscription.deleted","created":%d,
			"data":{"object":{"id":"sub_r5_cp_1","status":"canceled","current_period_end":%d,"metadata":{"user_id":%q}}}
		}`, ts-10, ts-10, uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, cancelBody), cancelBody); err != nil {
			t.Fatalf("cancel sub: %v", err)
		}
		pastDueBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_cp_3","type":"invoice.payment_failed","created":%d,
			"data":{"object":{"id":"in_r5_cp_3","subscription":"sub_r5_cp_1","status":"open"}}
		}`, ts))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pastDueBody), pastDueBody); err != nil || !res.Processed {
			t.Fatalf("past_due after cancel: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		staleActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_cp_4","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_cp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, p60.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, staleActive), staleActive); err != nil || res.Processed || !res.Ignored {
			t.Fatalf("same-ts active after canceled->past_due must be ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		newerActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_cp_5","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_cp_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts+1, p60.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, newerActive), newerActive); err != nil || !res.Processed {
			t.Fatalf("T+1s active resume failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})

	t.Run("active_to_past_due_T_to_active_T_does_not_extend_and_T_plus_1_resumes", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "r5-active-pd-active@example.com")
		ts := now.Unix()

		createBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_ap_1","type":"customer.subscription.created","created":%d,
			"data":{"object":{"id":"sub_r5_ap_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts-10, p30.Unix(), uid))
		if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, createBody), createBody); err != nil {
			t.Fatalf("create sub: %v", err)
		}
		pastDueBody := []byte(fmt.Sprintf(`{
			"id":"evt_r5_ap_2","type":"invoice.payment_failed","created":%d,
			"data":{"object":{"id":"in_r5_ap_2","subscription":"sub_r5_ap_1","status":"open"}}
		}`, ts))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, pastDueBody), pastDueBody); err != nil || !res.Processed {
			t.Fatalf("past_due: res=%+v err=%v", res, err)
		}

		// Equal-timestamp active at T must NOT clear past_due or extend current_period_end to +60d.
		staleActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_ap_3","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_ap_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, p60.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, staleActive), staleActive); err != nil || res.Processed || !res.Ignored {
			t.Fatalf("same-ts active after active->past_due must be ignored: res=%+v err=%v", res, err)
		}
		subAfterStale := getSubscriptionViaHTTP(t, mux, tok)
		if subAfterStale.Status != "past_due" || subAfterStale.CurrentPeriodEnd == nil || subAfterStale.CurrentPeriodEnd.Unix() != p30.Unix() {
			t.Fatalf("expected past_due with p30=%d, got %+v", p30.Unix(), subAfterStale)
		}

		// Strictly newer T+1s resumes to active with extended +60d period.
		newerActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_ap_4","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_ap_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts+1, p60.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, newerActive), newerActive); err != nil || !res.Processed {
			t.Fatalf("T+1s active resume failed: res=%+v err=%v", res, err)
		}
		subAfterResume := getSubscriptionViaHTTP(t, mux, tok)
		if subAfterResume.Status != "active" || subAfterResume.CurrentPeriodEnd == nil || subAfterResume.CurrentPeriodEnd.Unix() != p60.Unix() {
			t.Fatalf("expected active with p60=%d, got %+v", p60.Unix(), subAfterResume)
		}
	})

	t.Run("legacy_null_last_event_at_falls_back_to_updated_at", func(t *testing.T) {
		uid, tok := registerFreeUser(t, authSvc, "r5-legacy-null-lastevent@example.com")
		ts := now.Unix()
		tsStr := formatSQLTimestamp(*now)

		if _, err := db.Exec(ctx,
			`INSERT INTO subscriptions (id, user_id, provider, external_id, plan, status, current_period_end, grace_until, metadata_json, last_event_at, created_at, updated_at)
			 VALUES ('sub_row_legacy_1', ?, 'stripe', 'sub_r5_legacy_1', ?, 'canceled', ?, ?, '{}', NULL, ?, ?)`,
			uid, config.PlanCompanionPro, tsStr, tsStr, tsStr, tsStr,
		); err != nil {
			t.Fatalf("insert legacy row: %v", err)
		}

		// Stale event older than updated_at is ignored.
		olderActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_leg_1","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_legacy_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts-10, p30.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, olderActive), olderActive); err != nil || res.Processed || !res.Ignored {
			t.Fatalf("older active against legacy row expected ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		// Equal-timestamp active against canceled legacy row is ignored.
		sameTSActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_leg_2","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_legacy_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts, p30.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, sameTSActive), sameTSActive); err != nil || res.Processed || !res.Ignored {
			t.Fatalf("same-ts active against legacy canceled row expected ignored: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanFree)

		// Strictly newer active at T+1s resumes cleanly.
		newerActive := []byte(fmt.Sprintf(`{
			"id":"evt_r5_leg_3","type":"customer.subscription.updated","created":%d,
			"data":{"object":{"id":"sub_r5_legacy_1","status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
		}`, ts+1, p30.Unix(), uid))
		if res, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(*now, newerActive), newerActive); err != nil || !res.Processed {
			t.Fatalf("T+1s active against legacy row failed: res=%+v err=%v", res, err)
		}
		assertUserPlan(t, authSvc, entSvc, uid, tok, config.PlanCompanionPro)
	})
}
