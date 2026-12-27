package billing

import (
	"bytes"
	"context"
	"encoding/json"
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
