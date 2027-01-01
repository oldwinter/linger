package billing

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func billingTestPostgresURL() string {
	for _, envKey := range []string{"COMPANION_CLOUD_TEST_PG_URL", "TEST_POSTGRES_URL", "DATABASE_URL"} {
		v := strings.TrimSpace(os.Getenv(envKey))
		lower := strings.ToLower(v)
		if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
			return v
		}
	}
	return ""
}

func isBillingPGDeadlock(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "40P01" {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "deadlock")
}

func billingRandomTag(t *testing.T) string {
	t.Helper()
	buf := make([]byte, 6)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return hex.EncodeToString(buf)
}

func setupBillingConcurrencyEnv(t *testing.T, driver storage.Driver, pgURL string) (*Service, *auth.Service, *storage.DB, time.Time) {
	t.Helper()
	ctx := context.Background()
	dsn := "sqlite://" + filepath.Join(t.TempDir(), "billing-concurrency.db")
	if driver == storage.DriverPostgres {
		dsn = pgURL
	}
	db, err := storage.Open(ctx, dsn)
	if err != nil {
		t.Fatalf("open %s: %v", driver, err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate %s: %v", driver, err)
	}
	if driver == storage.DriverPostgres {
		_, _ = db.Exec(ctx, `SET deadlock_timeout = '100ms'`)
		var warmWG sync.WaitGroup
		warmStart := make(chan struct{})
		for i := 0; i < 16; i++ {
			warmWG.Add(1)
			go func() {
				defer warmWG.Done()
				<-warmStart
				var one int
				_ = db.QueryRow(ctx, `SELECT 1`).Scan(&one)
			}()
		}
		close(warmStart)
		warmWG.Wait()
	}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	cfg.Billing = config.BillingConfig{
		DefaultProvider:          "redeem_code",
		LemonSqueezyWebhookKey:   "ls-secret-key",
		LemonSqueezyVariantPlans: map[string]string{"var_pro": config.PlanCompanionPro, "var_sync": config.PlanCompanionSync},
		PaddleWebhookSecret:      "pdl-secret-key",
		PaddlePricePlans:         map[string]string{"pri_sync": config.PlanCompanionSync, "pri_pro": config.PlanCompanionPro},
		StripeWebhookSecret:      "whsec_test_secret",
		StripePricePlans:         map[string]string{"price_pro": config.PlanCompanionPro, "price_sync": config.PlanCompanionSync},
	}
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	authSvc := auth.NewService(db, cfg)
	authSvc.SetScryptCostForTest(128)
	authSvc.SetClock(func() time.Time { return now })
	billSvc := NewService(db, cfg)
	billSvc.SetClock(func() time.Time { return now })
	return billSvc, authSvc, db, now
}

func TestHandleWebhookConcurrentDeadlockFreeServiceAndHTTP(t *testing.T) {
	runSuite := func(t *testing.T, driver storage.Driver, pgURL string) {
		ctx := context.Background()
		billSvc, authSvc, db, now := setupBillingConcurrencyEnv(t, driver, pgURL)
		tag := billingRandomTag(t)

		mux := http.NewServeMux()
		billSvc.RegisterRoutes(mux, authSvc)
		ts := httptest.NewServer(mux)
		t.Cleanup(ts.Close)

		// Part A: 20 rounds of service-level concurrent direct + fallback webhooks
		// targeting multi-subscription customers (both active and terminal pairs)
		// to trigger conflicting ORDER BY updated_at DESC lock ordering if unfixed.
		var (
			serviceDeadlocks  atomic.Int32
			serviceUnexpected atomic.Int32
		)
		const serviceRounds = 20
		for round := 0; round < serviceRounds; round++ {
			reg, err := authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("wh-svc-%s-%d@example.test", tag, round),
				Password: "strong-password-1234",
			})
			if err != nil {
				t.Fatalf("round %d register: %v", round, err)
			}
			uid := reg.User.ID
			cusID := fmt.Sprintf("cus_svc_%s_%d", tag, round)
			invID := fmt.Sprintf("in_svc_%s_%d", tag, round)
			chID := fmt.Sprintf("ch_svc_%s_%d", tag, round)
			subA := fmt.Sprintf("sub_svc_%s_%d_a", tag, round)
			subB := fmt.Sprintf("sub_svc_%s_%d_b", tag, round)
			subC := fmt.Sprintf("sub_svc_%s_%d_c", tag, round)
			futureEnd := now.Add(30 * 24 * time.Hour).Unix()

			// Seed 3 active subscriptions sharing customer/invoice/charge linkage.
			for i, extID := range []string{subA, subB, subC} {
				subTime := now.Add(time.Duration(i) * time.Second)
				body := []byte(fmt.Sprintf(`{
					"id":"evt_seed_svc_%s_%d_%d",
					"type":"customer.subscription.created",
					"created":%d,
					"data":{"object":{
						"id":%q,
						"customer":%q,
						"latest_invoice":%q,
						"status":"active",
						"current_period_end":%d,
						"metadata":{"user_id":%q},
						"items":{"data":[{"price":{"id":"price_pro"}}]}
					}}
				}`, tag, round, i, subTime.Unix(), extID, cusID, invID, futureEnd, uid))
				billSvc.SetClock(func() time.Time { return subTime })
				if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(subTime, body), body); err != nil {
					t.Fatalf("round %d seed %s: %v", round, extID, err)
				}
			}
			// Populate shared latest_charge_id across subA and subC so charge fallback
			// also contends on multiple rows alongside customer and invoice fallbacks.
			if _, err := db.Exec(ctx,
				`UPDATE subscriptions SET latest_charge_id = ? WHERE provider = 'stripe' AND external_id IN (?, ?)`,
				chID, subA, subC,
			); err != nil {
				t.Fatalf("round %d set latest_charge_id: %v", round, err)
			}

			// Use a real-time advancing clock during the concurrent wave so concurrent
			// subscription updates mutate updated_at continuously (exposing any
			// ORDER BY updated_at DESC lock-order inversion).
			waveTime := now.Add(time.Duration(round+10) * time.Second)
			var tick atomic.Int64
			billSvc.SetClock(func() time.Time {
				n := tick.Add(1)
				return waveTime.Add(time.Duration(n) * time.Millisecond)
			})

			type webhookTask struct {
				name string
				body []byte
			}
			tasks := []webhookTask{
				// Direct updates that mutate updated_at on each subscription in the set.
				{
					name: "direct_subA",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_dirA_%s_%d","type":"customer.subscription.updated","created":%d,
						"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
					}`, tag, round, waveTime.Unix()+1, subA, cusID, invID, futureEnd+3600, uid)),
				},
				{
					name: "direct_subB",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_dirB_%s_%d","type":"customer.subscription.updated","created":%d,
						"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}
					}`, tag, round, waveTime.Unix()+2, subB, cusID, invID, futureEnd+7200, uid)),
				},
				{
					name: "direct_subC",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_dirC_%s_%d","type":"customer.subscription.updated","created":%d,
						"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
					}`, tag, round, waveTime.Unix()+3, subC, cusID, invID, futureEnd+10800, uid)),
				},
				// Customer fallback webhooks (multiple matching active rows -> ErrAmbiguousWebhookTarget, never 40P01).
				{
					name: "fallback_customer_1",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_fc1_%s_%d","type":"charge.refunded","created":%d,
						"data":{"object":{"id":"ch_unmatched_%s_%d_1","customer":%q,"amount":1000,"amount_refunded":1000,"refunded":true}}
					}`, tag, round, waveTime.Unix()+4, tag, round, cusID)),
				},
				{
					name: "fallback_customer_2",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_fc2_%s_%d","type":"charge.refunded","created":%d,
						"data":{"object":{"id":"ch_unmatched_%s_%d_2","customer":%q,"amount":1000,"amount_refunded":1000,"refunded":true}}
					}`, tag, round, waveTime.Unix()+5, tag, round, cusID)),
				},
				// Invoice fallback webhooks.
				{
					name: "fallback_invoice_1",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_fi1_%s_%d","type":"invoice.payment_failed","created":%d,
						"data":{"object":{"id":%q,"customer":%q}}
					}`, tag, round, waveTime.Unix()+6, invID, cusID)),
				},
				{
					name: "fallback_invoice_2",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_fi2_%s_%d","type":"invoice.payment_failed","created":%d,
						"data":{"object":{"id":%q,"customer":%q}}
					}`, tag, round, waveTime.Unix()+7, invID, cusID)),
				},
				// Charge fallback webhooks.
				{
					name: "fallback_charge_1",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_fch1_%s_%d","type":"charge.refunded","created":%d,
						"data":{"object":{"id":%q,"customer":%q,"amount":1000,"amount_refunded":1000,"refunded":true}}
					}`, tag, round, waveTime.Unix()+8, chID, cusID)),
				},
				{
					name: "fallback_charge_2",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_fch2_%s_%d","type":"charge.dispute.created","created":%d,
						"data":{"object":{"id":"dp_%s_%d","charge":%q,"customer":%q}}
					}`, tag, round, waveTime.Unix()+9, tag, round, chID, cusID)),
				},
				// Duplicate event delivery racing alongside mutations.
				{
					name: "dup_direct_subA",
					body: []byte(fmt.Sprintf(`{
						"id":"evt_dirA_%s_%d","type":"customer.subscription.updated","created":%d,
						"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
					}`, tag, round, waveTime.Unix()+1, subA, cusID, invID, futureEnd+3600, uid)),
				},
			}

			start := make(chan struct{})
			var wg sync.WaitGroup
			for _, task := range tasks {
				wg.Add(1)
				go func(tk webhookTask) {
					defer wg.Done()
					<-start
					_, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(waveTime, tk.body), tk.body)
					if err == nil || errors.Is(err, ErrUnresolvedWebhookTarget) {
						return
					}
					if isBillingPGDeadlock(err) {
						serviceDeadlocks.Add(1)
						t.Errorf("service round %d task %s DEADLOCK 40P01: %v", round, tk.name, err)
						return
					}
					serviceUnexpected.Add(1)
					t.Errorf("service round %d task %s unexpected error: %v", round, tk.name, err)
				}(task)
			}
			close(start)
			wg.Wait()
		}

		// Part B: 15 rounds of live HTTP POST /v1/billing/webhooks/stripe concurrent storms
		// verifying 0 HTTP 500 responses.
		var (
			http500Count atomic.Int32
			httpOtherErr atomic.Int32
		)
		const httpRounds = 15
		for round := 0; round < httpRounds; round++ {
			reg, err := authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("wh-http-%s-%d@example.test", tag, round),
				Password: "strong-password-1234",
			})
			if err != nil {
				t.Fatalf("http round %d register: %v", round, err)
			}
			uid := reg.User.ID
			cusID := fmt.Sprintf("cus_http_%s_%d", tag, round)
			invID := fmt.Sprintf("in_http_%s_%d", tag, round)
			sub1 := fmt.Sprintf("sub_http_%s_%d_1", tag, round)
			sub2 := fmt.Sprintf("sub_http_%s_%d_2", tag, round)
			futureEnd := now.Add(30 * 24 * time.Hour).Unix()

			for i, extID := range []string{sub1, sub2} {
				subTime := now.Add(time.Duration(i) * time.Second)
				billSvc.SetClock(func() time.Time { return subTime })
				body := []byte(fmt.Sprintf(`{
					"id":"evt_seed_http_%s_%d_%d",
					"type":"customer.subscription.created",
					"created":%d,
					"data":{"object":{
						"id":%q,"customer":%q,"latest_invoice":%q,
						"status":"active","current_period_end":%d,
						"metadata":{"user_id":%q},
						"items":{"data":[{"price":{"id":"price_pro"}}]}
					}}
				}`, tag, round, i, subTime.Unix(), extID, cusID, invID, futureEnd, uid))
				if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(subTime, body), body); err != nil {
					t.Fatalf("http round %d seed %s: %v", round, extID, err)
				}
			}

			waveTime := now.Add(time.Duration(round+100) * time.Second)
			var httpTick atomic.Int64
			billSvc.SetClock(func() time.Time {
				n := httpTick.Add(1)
				return waveTime.Add(time.Duration(n) * time.Millisecond)
			})

			payloads := [][]byte{
				[]byte(fmt.Sprintf(`{"id":"evt_h1_%s_%d","type":"customer.subscription.updated","created":%d,"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`,
					tag, round, waveTime.Unix()+1, sub1, cusID, invID, futureEnd+3600, uid)),
				[]byte(fmt.Sprintf(`{"id":"evt_h2_%s_%d","type":"customer.subscription.updated","created":%d,"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_sync"}}]}}}}`,
					tag, round, waveTime.Unix()+2, sub2, cusID, invID, futureEnd+7200, uid)),
				[]byte(fmt.Sprintf(`{"id":"evt_h3_%s_%d","type":"invoice.payment_failed","created":%d,"data":{"object":{"id":%q,"customer":%q}}}`,
					tag, round, waveTime.Unix()+3, invID, cusID)),
				[]byte(fmt.Sprintf(`{"id":"evt_h4_%s_%d","type":"invoice.payment_failed","created":%d,"data":{"object":{"id":%q,"customer":%q}}}`,
					tag, round, waveTime.Unix()+4, invID, cusID)),
				[]byte(fmt.Sprintf(`{"id":"evt_h5_%s_%d","type":"charge.refunded","created":%d,"data":{"object":{"id":"ch_unm_%s_%d_a","customer":%q,"amount":1000,"amount_refunded":1000,"refunded":true}}}`,
					tag, round, waveTime.Unix()+5, tag, round, cusID)),
				[]byte(fmt.Sprintf(`{"id":"evt_h6_%s_%d","type":"charge.refunded","created":%d,"data":{"object":{"id":"ch_unm_%s_%d_b","customer":%q,"amount":1000,"amount_refunded":1000,"refunded":true}}}`,
					tag, round, waveTime.Unix()+6, tag, round, cusID)),
				[]byte(fmt.Sprintf(`{"id":"evt_h7_%s_%d","type":"customer.subscription.updated","created":%d,"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`,
					tag, round, waveTime.Unix()+7, sub1, cusID, invID, futureEnd+10800, uid)),
				[]byte(fmt.Sprintf(`{"id":"evt_h8_%s_%d","type":"customer.subscription.updated","created":%d,"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`,
					tag, round, waveTime.Unix()+8, sub2, cusID, invID, futureEnd+14400, uid)),
			}

			start := make(chan struct{})
			var wg sync.WaitGroup
			for i, body := range payloads {
				wg.Add(1)
				go func(idx int, b []byte) {
					defer wg.Done()
					<-start
					req, reqErr := http.NewRequest(http.MethodPost, ts.URL+"/v1/billing/webhooks/stripe", bytes.NewReader(b))
					if reqErr != nil {
						httpOtherErr.Add(1)
						t.Errorf("http round %d req %d: %v", round, idx, reqErr)
						return
					}
					for k, vals := range stripeHeaders(waveTime, b) {
						for _, v := range vals {
							req.Header.Add(k, v)
						}
					}
					resp, doErr := ts.Client().Do(req)
					if doErr != nil {
						httpOtherErr.Add(1)
						t.Errorf("http round %d do %d: %v", round, idx, doErr)
						return
					}
					respBody, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if resp.StatusCode == http.StatusInternalServerError {
						http500Count.Add(1)
						t.Errorf("http round %d req %d returned HTTP 500: %s", round, idx, string(respBody))
						return
					}
					if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusServiceUnavailable {
						httpOtherErr.Add(1)
						t.Errorf("http round %d req %d unexpected status %d: %s", round, idx, resp.StatusCode, string(respBody))
					}
				}(i, body)
			}
			close(start)
			wg.Wait()
		}

		t.Logf("[%s] billing webhook storm summary: serviceDeadlocks=%d serviceUnexpected=%d http500=%d httpOtherErr=%d",
			driver, serviceDeadlocks.Load(), serviceUnexpected.Load(), http500Count.Load(), httpOtherErr.Load())
		if serviceDeadlocks.Load() != 0 || serviceUnexpected.Load() != 0 || http500Count.Load() != 0 || httpOtherErr.Load() != 0 {
			t.Fatalf("[%s] billing webhook storm failed: serviceDeadlocks=%d serviceUnexpected=%d http500=%d httpOtherErr=%d",
				driver, serviceDeadlocks.Load(), serviceUnexpected.Load(), http500Count.Load(), httpOtherErr.Load())
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		runSuite(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := billingTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		runSuite(t, storage.DriverPostgres, pgURL)
	})
}

func TestHandleWebhookConcurrentDualRevocationNeverLeavesStalePaidPlan(t *testing.T) {
	runDualRevoke := func(t *testing.T, driver storage.Driver, pgURL string) {
		ctx := context.Background()
		billSvc, authSvc, db, now := setupBillingConcurrencyEnv(t, driver, pgURL)
		tag := billingRandomTag(t)

		const rounds = 10
		for round := 0; round < rounds; round++ {
			reg, err := authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("dual-revoke-%s-%d@example.test", tag, round),
				Password: "strong-password-1234",
			})
			if err != nil {
				t.Fatalf("round %d register: %v", round, err)
			}
			uid := reg.User.ID
			sub1 := fmt.Sprintf("sub_dr_%s_%d_1", tag, round)
			sub2 := fmt.Sprintf("sub_dr_%s_%d_2", tag, round)
			futureEnd := now.Add(30 * 24 * time.Hour).Unix()

			for i, extID := range []string{sub1, sub2} {
				body := []byte(fmt.Sprintf(`{
					"id":"evt_dr_seed_%s_%d_%d","type":"customer.subscription.created","created":%d,
					"data":{"object":{"id":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
				}`, tag, round, i, now.Unix(), extID, futureEnd, uid))
				if _, err := billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(now, body), body); err != nil {
					t.Fatalf("round %d seed %s: %v", round, extID, err)
				}
			}

			// Populate distinct latest_charge_id on each subscription, then concurrently
			// refund BOTH active subscriptions for the same user.
			ch1 := fmt.Sprintf("ch_dr_%s_%d_1", tag, round)
			ch2 := fmt.Sprintf("ch_dr_%s_%d_2", tag, round)
			if _, err := db.Exec(ctx, `UPDATE subscriptions SET latest_charge_id = ? WHERE provider = 'stripe' AND external_id = ?`, ch1, sub1); err != nil {
				t.Fatalf("round %d set ch1: %v", round, err)
			}
			if _, err := db.Exec(ctx, `UPDATE subscriptions SET latest_charge_id = ? WHERE provider = 'stripe' AND external_id = ?`, ch2, sub2); err != nil {
				t.Fatalf("round %d set ch2: %v", round, err)
			}

			// Final users.plan MUST deterministically be free (never stuck on companion_pro).
			ev1 := []byte(fmt.Sprintf(`{
				"id":"evt_dr_ref1_%s_%d","type":"charge.refunded","created":%d,
				"data":{"object":{"id":%q,"amount":1000,"amount_refunded":1000,"refunded":true}}
			}`, tag, round, now.Unix()+60, ch1))
			ev2 := []byte(fmt.Sprintf(`{
				"id":"evt_dr_ref2_%s_%d","type":"charge.refunded","created":%d,
				"data":{"object":{"id":%q,"amount":1000,"amount_refunded":1000,"refunded":true}}
			}`, tag, round, now.Unix()+60, ch2))

			start := make(chan struct{})
			errs := make([]error, 2)
			var wg sync.WaitGroup
			for i, body := range [][]byte{ev1, ev2} {
				wg.Add(1)
				go func(idx int, b []byte) {
					defer wg.Done()
					<-start
					_, errs[idx] = billSvc.HandleWebhook(ctx, "stripe", stripeHeaders(now, b), b)
				}(i, body)
			}
			close(start)
			wg.Wait()
			for i, err := range errs {
				if err != nil {
					t.Fatalf("round %d concurrent delete %d failed: %v", round, i, err)
				}
			}

			var storedPlan string
			if err := db.QueryRow(ctx, `SELECT plan FROM users WHERE id = ?`, uid).Scan(&storedPlan); err != nil {
				t.Fatalf("round %d query users.plan: %v", round, err)
			}
			if storedPlan != config.PlanFree {
				t.Fatalf("round %d stale users.plan = %q after both subscriptions expired, want %q", round, storedPlan, config.PlanFree)
			}
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		runDualRevoke(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := billingTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		runDualRevoke(t, storage.DriverPostgres, pgURL)
	})
}
