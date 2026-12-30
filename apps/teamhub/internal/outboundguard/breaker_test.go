package outboundguard

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOutboundGuardWindowAndConsecutive429TripAndReset(t *testing.T) {
	now := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	tightCfg := Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      2,
		MaxRequestsPerHour:        10,
		ConsecutiveErrorThreshold: 3,
		BaseCooldownSeconds:       600,
		MaxCooldownSeconds:        3600,
	}
	svc.UpdateTenantConfig("t1", tightCfg)
	// Authenticated connector buckets ignore tenant-level web anti-scrape quotas
	// unless explicitly customized via SetBucketPolicy.
	svc.SetBucketPolicy("connector:gmail", tightCfg)

	if res := svc.CheckAndConsume("t1", "connector:gmail"); !res.Allowed {
		t.Fatalf("first call should be allowed: %+v", res)
	}
	if res := svc.CheckAndConsume("t1", "connector:gmail"); !res.Allowed {
		t.Fatalf("second call should be allowed: %+v", res)
	}
	res3 := svc.CheckAndConsume("t1", "connector:gmail")
	if res3.Allowed || res3.Reason != TripReasonMinuteQuota {
		t.Fatalf("expected minute quota trip, got %+v", res3)
	}

	alerts := svc.ActiveAlerts("t1")
	if len(alerts) != 1 || alerts[0].Target != "connector:gmail" {
		t.Fatalf("expected active alert for connector:gmail, got %+v", alerts)
	}
	if alerts[0].State != "cooldown" || alerts[0].Kind != "rate_limit_cooldown" || alerts[0].RetryAfterUntil == "" || alerts[0].ManualResumeRequired {
		t.Fatalf("incomplete cooldown alert: %+v", alerts[0])
	}

	if cleared := svc.Reset("t1", "connector:gmail"); cleared != 1 {
		t.Fatalf("expected 1 cleared target, got %d", cleared)
	}
	if res := svc.CheckAndConsume("t1", "connector:gmail"); !res.Allowed {
		t.Fatalf("expected allow after manual reset, got %+v", res)
	}

	// A denial during a rate-limit wait must stop all automatic retries.
	if a := svc.RecordOutcome("t1", "https://api.resy.com/book", 429, 0); a != nil {
		t.Fatalf("early alert: %+v", a)
	}
	alert := svc.RecordOutcome("t1", "https://api.resy.com/book", 403, 0)
	if alert == nil || !alert.ShouldNotify || alert.Reason != TripReasonExplicitDenial || alert.Target != "resy.com" {
		t.Fatalf("denial should halt immediately: %+v", alert)
	}
	if a := svc.RecordOutcome("t1", "https://api.resy.com/book", 429, 0); a != nil {
		t.Fatalf("duplicate alert: %+v", a)
	}
	if blocked := svc.CheckAndConsume("t1", "https://resy.com/slots"); blocked.Allowed || !blocked.Halted {
		t.Fatalf("denial lost: %+v", blocked)
	}
}

func TestOutboundGuardTenantIsolationOverflowAndHardBucketCap1511(t *testing.T) {
	now := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })

	t.Run("cross_tenant_and_unscoped_strictly_isolated", func(t *testing.T) {
		svc.UpdateTenantConfig("tenant_A", Config{
			Enabled:                   true,
			MaxRequestsPerMinute:      1,
			MaxRequestsPerHour:        10,
			ConsecutiveErrorThreshold: 1,
			BaseCooldownSeconds:       600,
			MaxCooldownSeconds:        3600,
		})
		_ = svc.CheckAndConsume("tenant_A", "https://secretcorp.com/api")
		if res := svc.CheckAndConsume("tenant_A", "https://secretcorp.com/api"); res.Allowed {
			t.Fatalf("expected tenant_A secretcorp.com to trip")
		}
		// Even unscoped empty-tenant traffic must never leak into tenant_B.
		_ = svc.RecordOutcome("", "https://unscoped.internal/path", 429, time.Minute)

		if alertsB := svc.ActiveAlerts("tenant_B"); len(alertsB) != 0 {
			t.Fatalf("tenant_B leaked cross-tenant alerts: %+v", alertsB)
		}
		if statesB := svc.TargetStates("tenant_B"); len(statesB) != 0 {
			t.Fatalf("tenant_B leaked cross-tenant target states: %+v", statesB)
		}
		if cleared := svc.Reset("tenant_B", "secretcorp.com"); cleared != 0 {
			t.Fatalf("tenant_B reset cleared = %d, want 0", cleared)
		}
		if cleared := svc.Reset("tenant_B", "*"); cleared != 0 {
			t.Fatalf("tenant_B wildcard reset cleared = %d, want 0", cleared)
		}
		if cleared := svc.Reset("", "*"); cleared != 0 {
			t.Fatalf("empty tenant reset cleared = %d, want 0", cleared)
		}
		if res := svc.CheckAndConsume("tenant_A", "https://secretcorp.com/api"); res.Allowed {
			t.Fatalf("tenant_A circuit must remain open after tenant_B reset attempt")
		}
	})

	t.Run("huge_cooldown_clamped_against_int64_overflow", func(t *testing.T) {
		saved := svc.UpdateTenantConfig("tenant_overflow", Config{
			Enabled:                   true,
			MaxRequestsPerMinute:      5,
			MaxRequestsPerHour:        50,
			ConsecutiveErrorThreshold: 1,
			BaseCooldownSeconds:       10000000000,
			MaxCooldownSeconds:        10000000000,
		})
		if saved.BaseCooldownSeconds > MaxAllowedCooldownSeconds || saved.MaxCooldownSeconds > MaxAllowedCooldownSeconds {
			t.Fatalf("expected cooldowns clamped <= %d, got %+v", MaxAllowedCooldownSeconds, saved)
		}
		alert := svc.RecordOutcome("tenant_overflow", "https://rate.example.com/v1", 429, 0)
		if alert == nil {
			t.Fatalf("expected 429 to trip breaker")
		}
		cooldownUntil, err := time.Parse(time.RFC3339, alert.CooldownUntil)
		if err != nil {
			t.Fatalf("parse CooldownUntil %q: %v", alert.CooldownUntil, err)
		}
		if !cooldownUntil.After(now) {
			t.Fatalf("CooldownUntil %s must be in the future relative to %s (overflow regression)", cooldownUntil, now)
		}
		if next := svc.CheckAndConsume("tenant_overflow", "https://rate.example.com/v1"); next.Allowed {
			t.Fatalf("expected target blocked while circuit open after clamped cooldown")
		}
	})

	t.Run("hard_bucket_cap_enforced_when_all_targets_open", func(t *testing.T) {
		svc.UpdateTenantConfig("tenant_cap", Config{
			Enabled:                   true,
			MaxRequestsPerMinute:      5,
			MaxRequestsPerHour:        50,
			ConsecutiveErrorThreshold: 1,
			BaseCooldownSeconds:       600,
			MaxCooldownSeconds:        3600,
		})
		for i := range 300 {
			_ = svc.RecordOutcome("tenant_cap", fmt.Sprintf("https://target-%03d.example.com/x", i), 429, 0)
		}
		states := svc.TargetStates("tenant_cap")
		if len(states) > maxTargetsPerTenant {
			t.Fatalf("tracked targets = %d, want <= %d", len(states), maxTargetsPerTenant)
		}
	})
}

func TestOutboundGuardSiteRateLimitVisibleUntilExpiry(t *testing.T) {
	now := time.Now()
	guard := New(func() time.Time { return now })
	if a := guard.RecordOutcome("tenant", "https://api.example.org/", 429, time.Minute); a != nil {
		t.Fatalf("transient wait emitted a notification: %+v", a)
	}
	alerts := guard.ActiveAlerts("tenant")
	if len(alerts) != 1 || alerts[0].Target != "example.org" || alerts[0].Reason != TripReasonUpstreamRateLimit || alerts[0].ShouldNotify {
		t.Fatalf("missing non-notifying cooldown: %+v", alerts)
	}
	now = now.Add(time.Minute)
	if alerts := guard.ActiveAlerts("tenant"); len(alerts) != 0 {
		t.Fatalf("expired cooldown still visible: %+v", alerts)
	}
}

func TestOutboundGuardWebOpenSearchQuotaAndSiteDenial(t *testing.T) {
	const target = WebSearchTargetPrefix + "open:example.org"
	now := time.Now()
	guard := New(func() time.Time { return now })
	guard.SetBucketPolicy(WebSearchTargetPrefix, Config{Enabled: true, ConsecutiveErrorThreshold: 2})
	guard.RecordOutcome("tenant", target, 429, time.Minute)
	if c := guard.CheckAndConsume("tenant", target); !c.Allowed {
		t.Fatalf("blocked below search threshold: %+v", c)
	}
	for _, delay := range []time.Duration{time.Minute, time.Second} {
		guard.RecordOutcome("tenant", target, 429, delay)
		if c := guard.Peek("tenant", target); c.Allowed || c.Halted || c.RetryAfter != delay {
			t.Fatalf("want search cooldown %s, got %+v", delay, c)
		}
		now = now.Add(delay)
		if c := guard.CheckAndConsume("tenant", target); !c.Allowed || !c.HalfOpenProbe {
			t.Fatalf("missing search probe: %+v", c)
		}
	}
	if a := guard.RecordOutcome("tenant", target, 403, 0); a == nil || !a.ShouldNotify || !guard.Peek("tenant", target).Halted {
		t.Fatalf("web open denial did not halt: %+v", a)
	}
}

func TestWebSearchRateLimitThresholdAndCooldown(t *testing.T) {
	const target = "service:websearch:tavily"
	for _, tc := range []struct {
		name       string
		wait, want time.Duration
	}{
		{"short", 12 * time.Second, 12 * time.Second},
		{"capped", 24 * time.Hour, 2 * time.Hour},
		{"unspecified", 0, 15 * time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Now()
			guard := New(func() time.Time { return now })
			for _, status := range []int{429, 200, 429, 402, 429, 429} {
				if alert := guard.RecordOutcome("tenant", target, status, tc.wait); alert != nil {
					t.Fatalf("tripped before three consecutive rejections: %+v", alert)
				}
				if result := guard.CheckAndConsume("tenant", target); !result.Allowed {
					t.Fatalf("unexpected rejection: %+v", result)
				}
			}
			if alert := guard.RecordOutcome("tenant", target, 429, tc.wait); alert == nil {
				t.Fatal("three consecutive rate limits did not trip the breaker")
			}
			if result := guard.CheckAndConsume("tenant", target); result.Allowed || result.RetryAfter != tc.want {
				t.Fatalf("want cooldown %v, got %+v", tc.want, result)
			}
			now = now.Add(tc.want)
			if result := guard.CheckAndConsume("tenant", target); !result.Allowed {
				t.Fatalf("still blocked after cooldown: %+v", result)
			}
		})
	}
}

type capturedRecord struct {
	level slog.Level
	msg   string
	attrs map[string]any
}

type capturingHandler struct {
	mu      sync.Mutex
	records []capturedRecord
}

func (h *capturingHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *capturingHandler) Handle(_ context.Context, r slog.Record) error {
	attrs := make(map[string]any)
	r.Attrs(func(a slog.Attr) bool {
		attrs[a.Key] = a.Value.Any()
		return true
	})
	h.mu.Lock()
	h.records = append(h.records, capturedRecord{
		level: r.Level,
		msg:   r.Message,
		attrs: attrs,
	})
	h.mu.Unlock()
	return nil
}

func (h *capturingHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *capturingHandler) WithGroup(string) slog.Handler      { return h }

func (h *capturingHandler) snapshot() []capturedRecord {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]capturedRecord, len(h.records))
	copy(out, h.records)
	return out
}

func TestConnectorOperationBucketsIsolationAndAuthenticatedQuotas(t *testing.T) {
	now := time.Date(2026, 12, 26, 8, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	svc.SetLogger(slog.New(slog.DiscardHandler))

	readBucket := ConnectorTarget("github", OperationRead)
	searchBucket := ConnectorTarget("github", OperationSearch)
	writeBucket := ConnectorTarget("github", OperationWrite)
	if readBucket != "connector:github:read" || searchBucket != "connector:github:search" || writeBucket != "connector:github:write" {
		t.Fatalf("unexpected targets: read=%q search=%q write=%q", readBucket, searchBucket, writeBucket)
	}

	// 1. Multi-agent burst of 40 concurrent read + 25 concurrent write 200 OKs
	// must NOT trip authenticated connector buckets (old 15/min cap tripped at 16).
	var wg sync.WaitGroup
	var readBlocked, writeBlocked atomic.Int32
	for range 40 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res := svc.CheckAndConsume("tenant_prod", readBucket)
			if !res.Allowed {
				readBlocked.Add(1)
				return
			}
			svc.Record("tenant_prod", readBucket, Outcome{StatusCode: http.StatusOK, Epoch: res.Epoch, HasEpoch: true})
		}()
	}
	for range 25 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res := svc.CheckAndConsume("tenant_prod", writeBucket)
			if !res.Allowed {
				writeBlocked.Add(1)
				return
			}
			svc.Record("tenant_prod", writeBucket, Outcome{StatusCode: http.StatusOK, Epoch: res.Epoch, HasEpoch: true})
		}()
	}
	wg.Wait()
	if readBlocked.Load() != 0 || writeBlocked.Load() != 0 {
		t.Fatalf("expected 0 false trips on normal authenticated traffic, got readBlocked=%d writeBlocked=%d",
			readBlocked.Load(), writeBlocked.Load())
	}

	// 2. Exhausting connector:github:search (30/min) trips ONLY search with a
	// 60s gentle cooldown, leaving read and write completely unaffected.
	for i := range 30 {
		if res := svc.CheckAndConsume("tenant_prod", searchBucket); !res.Allowed {
			t.Fatalf("search request %d unexpectedly blocked: %+v", i+1, res)
		}
	}
	searchTripped := svc.CheckAndConsume("tenant_prod", searchBucket)
	if searchTripped.Allowed || searchTripped.Reason != TripReasonMinuteQuota || searchTripped.RetryAfter != 60*time.Second {
		t.Fatalf("expected search 31st call to trip with 60s cooldown, got %+v", searchTripped)
	}
	if res := svc.CheckAndConsume("tenant_prod", readBucket); !res.Allowed {
		t.Fatalf("read bucket must stay open when search trips: %+v", res)
	}
	if res := svc.CheckAndConsume("tenant_prod", writeBucket); !res.Allowed {
		t.Fatalf("write bucket must stay open when search trips: %+v", res)
	}

	// 3. Unauthenticated web host keeps strict 15/min + 15m anti-scrape cap.
	for i := range 15 {
		if res := svc.CheckAndConsume("tenant_prod", "https://scrape.example.org/item"); !res.Allowed {
			t.Fatalf("web request %d unexpectedly blocked: %+v", i+1, res)
		}
	}
	webTripped := svc.CheckAndConsume("tenant_prod", "https://scrape.example.org/item")
	if webTripped.Allowed || webTripped.RetryAfter != 15*time.Minute {
		t.Fatalf("expected unauthenticated web host to keep 15m anti-scrape cooldown, got %+v", webTripped)
	}

	// 4. Parent Reset("connector:github") resets all connector:github:* sub-buckets.
	_ = svc.Record("tenant_prod", "connector:gmail:read", Outcome{
		StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true,
	})
	cleared := svc.Reset("tenant_prod", "connector:github")
	if cleared < 3 {
		t.Fatalf("expected Reset(connector:github) to clear read/search/write sub-buckets, got %d", cleared)
	}
	if res := svc.Peek("tenant_prod", searchBucket); !res.Allowed {
		t.Fatalf("search bucket should be open after parent reset: %+v", res)
	}
	if res := svc.Peek("tenant_prod", "connector:gmail:read"); res.Allowed {
		t.Fatal("unrelated connector:gmail:read must remain open after resetting connector:github")
	}
}

func TestConcurrentInFlight429DoesNotAmplifyTripCount(t *testing.T) {
	now := time.Date(2026, 12, 26, 8, 30, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	svc.SetLogger(slog.New(slog.DiscardHandler))
	target := ConnectorTarget("github", OperationWrite)

	const workers = 32
	checks := make([]CheckResult, workers)
	for i := range workers {
		checks[i] = svc.CheckAndConsume("tenant_wave", target)
		if !checks[i].Allowed {
			t.Fatalf("pre-trip CheckAndConsume %d blocked: %+v", i, checks[i])
		}
	}

	// All 32 concurrent in-flight requests return 429 simultaneously.
	var wg sync.WaitGroup
	var alerts atomic.Int32
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if alert := svc.Record("tenant_wave", target, Outcome{
				StatusCode:  http.StatusTooManyRequests,
				RateLimited: true,
				Epoch:       checks[idx].Epoch,
				HasEpoch:    true,
			}); alert != nil {
				alerts.Add(1)
			}
		}(i)
	}
	wg.Wait()

	if alerts.Load() != 1 {
		t.Fatalf("expected exactly 1 trip alert for a single concurrent 429 wave, got %d", alerts.Load())
	}
	states := svc.TargetStates("tenant_wave")
	if len(states) != 1 || states[0].TripCount != 1 || states[0].State != "open" {
		t.Fatalf("expected trip_count=1 and state=open, got %+v", states)
	}
	peek := svc.Peek("tenant_wave", target)
	if peek.Allowed || peek.RetryAfter != 30*time.Second {
		t.Fatalf("expected base 30s cooldown (not exponential blow-up), got %+v", peek)
	}
}

func TestHalfOpenSingleFlightProbeGateAndTransitions(t *testing.T) {
	var mu sync.Mutex
	now := time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	svc := New(getNow)
	svc.SetLogger(slog.New(slog.DiscardHandler))
	target := ConnectorTarget("github", OperationRead)

	// Open the breaker with a 30s cooldown.
	if alert := svc.Record("tenant_ho", target, Outcome{
		StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true,
	}); alert == nil {
		t.Fatal("expected initial 429 with Retry-After to open circuit")
	}

	// While open, Peek reports blocked without consuming quota.
	if peek := svc.Peek("tenant_ho", target); peek.Allowed || peek.RetryAfter != 30*time.Second {
		t.Fatalf("expected Peek blocked for 30s, got %+v", peek)
	}

	// Advance past cooldown and race 24 concurrent callers: only 1 probe admitted.
	advance(30 * time.Second)
	const callers = 24
	var wg sync.WaitGroup
	var admitted atomic.Int32
	var probeCheck CheckResult
	var probeMu sync.Mutex
	var fastFailed atomic.Int32
	for range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res := svc.CheckAndConsume("tenant_ho", target)
			if res.Allowed {
				admitted.Add(1)
				probeMu.Lock()
				probeCheck = res
				probeMu.Unlock()
			} else if res.Reason == TripReasonHalfOpenProbe && res.RetryAfter >= time.Second {
				fastFailed.Add(1)
			}
		}()
	}
	wg.Wait()

	if admitted.Load() != 1 || fastFailed.Load() != callers-1 || !probeCheck.HalfOpenProbe {
		t.Fatalf("expected 1 single-flight half_open probe and %d fast-fails, got admitted=%d fastFailed=%d probe=%+v",
			callers-1, admitted.Load(), fastFailed.Load(), probeCheck)
	}
	if peek := svc.Peek("tenant_ho", target); peek.Allowed || peek.Reason != TripReasonHalfOpenProbe {
		t.Fatalf("expected Peek while probe active to fast-fail with half_open_probe_in_progress, got %+v", peek)
	}

	// ReleaseProbe releases the slot without tripping, allowing a replacement probe.
	svc.ReleaseProbe("tenant_ho", target, probeCheck.Epoch)
	replacement := svc.CheckAndConsume("tenant_ho", target)
	if !replacement.Allowed || !replacement.HalfOpenProbe {
		t.Fatalf("expected replacement probe after ReleaseProbe, got %+v", replacement)
	}

	// Probe failure re-opens the circuit (half_open -> open, tripCount=2, 60s cooldown).
	reopenAlert := svc.Record("tenant_ho", target, Outcome{
		StatusCode: http.StatusServiceUnavailable,
		Epoch:      replacement.Epoch,
		HasEpoch:   true,
	})
	if reopenAlert == nil {
		t.Fatal("expected failed half_open probe to re-open circuit")
	}
	if peek := svc.Peek("tenant_ho", target); peek.Allowed || peek.RetryAfter != 60*time.Second {
		t.Fatalf("expected second open cooldown=60s, got %+v", peek)
	}

	// Advance 60s, admit single probe, succeed -> half_open -> closed!
	advance(60 * time.Second)
	okProbe := svc.CheckAndConsume("tenant_ho", target)
	if !okProbe.Allowed || !okProbe.HalfOpenProbe {
		t.Fatalf("expected half_open probe after 60s, got %+v", okProbe)
	}
	svc.Record("tenant_ho", target, Outcome{
		StatusCode: http.StatusOK,
		Epoch:      okProbe.Epoch,
		HasEpoch:   true,
	})
	states := svc.TargetStates("tenant_ho")
	if len(states) != 1 || states[0].State != "closed" {
		t.Fatalf("expected closed state after successful probe, got %+v", states)
	}
	if next := svc.CheckAndConsume("tenant_ho", target); !next.Allowed || next.HalfOpenProbe {
		t.Fatalf("expected normal closed admission after recovery, got %+v", next)
	}
}

func TestTripCountHealthDecayByTrafficAndStabilityWindow(t *testing.T) {
	t.Run("healthy_traffic_decays_trip_count_to_zero", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
		svc := New(func() time.Time { return now })
		svc.SetLogger(slog.New(slog.DiscardHandler))
		target := ConnectorTarget("github", OperationRead)

		// Trip twice across two cooldown windows -> tripCount = 2.
		_ = svc.Record("tenant_decay", target, Outcome{StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true})
		now = now.Add(30 * time.Second)
		p := svc.CheckAndConsume("tenant_decay", target)
		_ = svc.Record("tenant_decay", target, Outcome{StatusCode: http.StatusTooManyRequests, RateLimited: true, Epoch: p.Epoch, HasEpoch: true})
		if st := svc.TargetStates("tenant_decay"); len(st) != 1 || st[0].TripCount != 2 {
			t.Fatalf("want tripCount=2, got %+v", st)
		}

		// Recover via half_open probe (healthySuccesses=1), then send 9 more 200 OKs
		// to decay 2 -> 1 (after 5) and 1 -> 0 (after 10).
		now = now.Add(60 * time.Second)
		p = svc.CheckAndConsume("tenant_decay", target)
		svc.Record("tenant_decay", target, Outcome{StatusCode: http.StatusOK, Epoch: p.Epoch, HasEpoch: true})
		for range 4 {
			res := svc.CheckAndConsume("tenant_decay", target)
			svc.Record("tenant_decay", target, Outcome{StatusCode: http.StatusOK, Epoch: res.Epoch, HasEpoch: true})
		}
		if st := svc.TargetStates("tenant_decay"); len(st) != 1 || st[0].TripCount != 1 {
			t.Fatalf("want tripCount decayed to 1 after 5 healthy calls, got %+v", st)
		}
		for range 5 {
			res := svc.CheckAndConsume("tenant_decay", target)
			svc.Record("tenant_decay", target, Outcome{StatusCode: http.StatusOK, Epoch: res.Epoch, HasEpoch: true})
		}
		if st := svc.TargetStates("tenant_decay"); len(st) != 1 || st[0].TripCount != 0 {
			t.Fatalf("want tripCount decayed to 0 after 10 healthy calls, got %+v", st)
		}

		// Next wave starts fresh at tripCount=1 with base 30s cooldown (never locked at 2h).
		_ = svc.Record("tenant_decay", target, Outcome{StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true})
		if peek := svc.Peek("tenant_decay", target); peek.Allowed || peek.RetryAfter != 30*time.Second {
			t.Fatalf("want fresh 30s cooldown after full decay, got %+v", peek)
		}
	})

	t.Run("stability_window_decays_trip_count_without_traffic", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 11, 0, 0, 0, time.UTC)
		svc := New(func() time.Time { return now })
		svc.SetLogger(slog.New(slog.DiscardHandler))
		target := ConnectorTarget("github", OperationWrite)

		// Reach tripCount=3 across three waves.
		_ = svc.Record("tenant_quiet", target, Outcome{StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true})
		now = now.Add(30 * time.Second)
		p := svc.CheckAndConsume("tenant_quiet", target)
		_ = svc.Record("tenant_quiet", target, Outcome{StatusCode: http.StatusTooManyRequests, RateLimited: true, Epoch: p.Epoch, HasEpoch: true})
		now = now.Add(60 * time.Second)
		p = svc.CheckAndConsume("tenant_quiet", target)
		_ = svc.Record("tenant_quiet", target, Outcome{StatusCode: http.StatusTooManyRequests, RateLimited: true, Epoch: p.Epoch, HasEpoch: true})

		// Wait out 120s cooldown, recover via probe, then stay quiet for 20 minutes.
		now = now.Add(120 * time.Second)
		p = svc.CheckAndConsume("tenant_quiet", target)
		svc.Record("tenant_quiet", target, Outcome{StatusCode: http.StatusOK, Epoch: p.Epoch, HasEpoch: true})

		now = now.Add(20 * time.Minute)
		if res := svc.CheckAndConsume("tenant_quiet", target); !res.Allowed {
			t.Fatalf("expected allowed after quiet stability window: %+v", res)
		}
		if st := svc.TargetStates("tenant_quiet"); len(st) != 1 || st[0].TripCount != 0 {
			t.Fatalf("expected tripCount decayed to 0 after 20m quiet window, got %+v", st)
		}
	})
}

func TestBusiness4xxNeverTripsConnectorWhileRateLimit403And5xxDo(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	svc.SetLogger(slog.New(slog.DiscardHandler))
	target := ConnectorTarget("github", OperationWrite)

	// 1. Plain 400, 401, 404, 422, and non-rate-limit 403 must never trip connector buckets.
	for _, status := range []int{
		http.StatusBadRequest,
		http.StatusUnauthorized,
		http.StatusForbidden,
		http.StatusNotFound,
		http.StatusUnprocessableEntity,
	} {
		for range 5 {
			if alert := svc.RecordOutcome("tenant_4xx", target, status, 0); alert != nil {
				t.Fatalf("status %d must not trip connector circuit: %+v", status, alert)
			}
		}
	}
	if alerts := svc.ActiveAlerts("tenant_4xx"); len(alerts) != 0 {
		t.Fatalf("expected 0 alerts after business 4xx errors, got %+v", alerts)
	}

	// 2. GitHub rate-limit 403 (with Retry-After or explicit RateLimited flag) DOES trip.
	if alert := svc.Record("tenant_4xx", target, Outcome{
		StatusCode:  http.StatusForbidden,
		RetryAfter:  45 * time.Second,
		RateLimited: true,
	}); alert == nil || alert.Reason != TripReasonUpstreamRateLimit {
		t.Fatalf("expected rate-limit 403 to open circuit, got %+v", alert)
	}
	svc.Reset("tenant_4xx", target)

	// 3. Three consecutive 5xx / network timeout errors DO trip.
	for range 2 {
		if alert := svc.Record("tenant_4xx", target, Outcome{StatusCode: http.StatusBadGateway}); alert != nil {
			t.Fatalf("should not trip before threshold: %+v", alert)
		}
	}
	alert := svc.Record("tenant_4xx", target, Outcome{StatusCode: http.StatusGatewayTimeout, NetworkError: true})
	if alert == nil || alert.Reason != TripReasonConsecutiveUpstreamError {
		t.Fatalf("expected 3rd consecutive 5xx/timeout to trip, got %+v", alert)
	}
}

func TestSanitizedStructuredTransitionLogsNeverLeakSecrets(t *testing.T) {
	now := time.Date(2026, 12, 26, 13, 0, 0, 0, time.UTC)
	capture := &capturingHandler{}
	svc := New(func() time.Time { return now })
	svc.SetLogger(slog.New(capture))

	rawTarget := "connector:github:search?token=ghp_super_secret_999&cookie=sid_leak#frag"
	_ = svc.Record("tenant_log", rawTarget, Outcome{
		StatusCode:  http.StatusTooManyRequests,
		RetryAfter:  30 * time.Second,
		RateLimited: true,
	})
	// In-flight suppressed 429 while already open.
	_ = svc.Record("tenant_log", rawTarget, Outcome{
		StatusCode:  http.StatusTooManyRequests,
		RateLimited: true,
	})
	now = now.Add(30 * time.Second)
	probe := svc.CheckAndConsume("tenant_log", rawTarget)
	svc.Record("tenant_log", rawTarget, Outcome{StatusCode: http.StatusOK, Epoch: probe.Epoch, HasEpoch: true})

	records := capture.snapshot()
	var sawOpen, sawHalfOpen, sawClosed, sawSuppressed bool
	for _, rec := range records {
		for k, v := range rec.attrs {
			serialized := fmt.Sprintf("%s=%v", k, v)
			if strings.Contains(serialized, "ghp_super_secret_999") || strings.Contains(serialized, "sid_leak") || strings.Contains(serialized, "token=") {
				t.Fatalf("secret leaked in structured log %q: %s", rec.msg, serialized)
			}
		}
		if rec.msg == "outboundguard.state_transition" {
			from, _ := rec.attrs["from_state"].(string)
			to, _ := rec.attrs["to_state"].(string)
			bucket, _ := rec.attrs["bucket"].(string)
			if bucket != "connector:github:search" {
				t.Fatalf("expected sanitized bucket connector:github:search, got %q", bucket)
			}
			switch from + "->" + to {
			case "closed->open":
				sawOpen = true
				if rec.attrs["cooldown_seconds"].(int64) != 30 || rec.attrs["trip_count"].(int64) != 1 {
					t.Fatalf("unexpected closed->open attrs: %+v", rec.attrs)
				}
			case "open->half_open":
				sawHalfOpen = true
			case "half_open->closed":
				sawClosed = true
			}
		}
		if rec.msg == "outboundguard.upstream_failure" && rec.attrs["suppressed"] == true {
			sawSuppressed = true
		}
	}
	if !sawOpen || !sawHalfOpen || !sawClosed || !sawSuppressed {
		t.Fatalf("missing expected transition logs: open=%v half_open=%v closed=%v suppressed=%v (records=%+v)",
			sawOpen, sawHalfOpen, sawClosed, sawSuppressed, records)
	}
}

func TestUpdateTenantConfigDoesNotClobberConnectorQuotas(t *testing.T) {
	now := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	svc.SetLogger(slog.New(slog.DiscardHandler))

	// Simulates saving a partial circuit_breaker PATCH (for example toggling
	// enabled) which writes GetTenantConfig(tenant) back via UpdateTenantConfig.
	cfg := svc.GetTenantConfig("tenant_patch")
	svc.UpdateTenantConfig("tenant_patch", cfg)

	// 1. Authenticated connector:github:read keeps 120/min quota (20 calls pass).
	for i := range 20 {
		if res := svc.CheckAndConsume("tenant_patch", "connector:github:read"); !res.Allowed {
			t.Fatalf("connector:github:read call %d unexpectedly blocked after UpdateTenantConfig: %+v", i+1, res)
		}
	}

	// 2. Unauthenticated web host strictly keeps 15/min anti-scrape quota.
	for i := range 15 {
		if res := svc.CheckAndConsume("tenant_patch", "https://scrape.example.net/item"); !res.Allowed {
			t.Fatalf("web call %d unexpectedly blocked: %+v", i+1, res)
		}
	}
	if blocked := svc.CheckAndConsume("tenant_patch", "https://scrape.example.net/item"); blocked.Allowed || blocked.Reason != TripReasonMinuteQuota {
		t.Fatalf("expected 16th web call to trip 15/min quota, got %+v", blocked)
	}

	// 3. Explicit SetBucketPolicy precisely overrides the target connector bucket
	// without affecting sibling connector buckets.
	svc.SetBucketPolicy("connector:github:search", Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      3,
		MaxRequestsPerHour:        30,
		ConsecutiveErrorThreshold: 3,
		BaseCooldownSeconds:       45,
		MaxCooldownSeconds:        300,
	})
	for i := range 3 {
		if res := svc.CheckAndConsume("tenant_patch", "connector:github:search"); !res.Allowed {
			t.Fatalf("search call %d blocked before explicit policy cap: %+v", i+1, res)
		}
	}
	if blocked := svc.CheckAndConsume("tenant_patch", "connector:github:search"); blocked.Allowed || blocked.RetryAfter != 45*time.Second {
		t.Fatalf("expected explicit SetBucketPolicy to trip on 4th call with 45s cooldown, got %+v", blocked)
	}
	if res := svc.CheckAndConsume("tenant_patch", "connector:github:write"); !res.Allowed {
		t.Fatalf("sibling connector:github:write should remain unaffected: %+v", res)
	}

	// 4. Tenant-wide Enabled=false kill switch still disables connector buckets.
	disabledCfg := svc.GetTenantConfig("tenant_patch")
	disabledCfg.Enabled = false
	svc.UpdateTenantConfig("tenant_patch", disabledCfg)
	if res := svc.CheckAndConsume("tenant_patch", "connector:github:search"); !res.Allowed {
		t.Fatalf("tenant kill switch Enabled=false must bypass open connector circuit: %+v", res)
	}
}

func TestConnectorBusiness4xxResetsConsecutiveErrorsWithoutDecayingTripCount(t *testing.T) {
	now := time.Date(2026, 12, 26, 15, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	svc.SetLogger(slog.New(slog.DiscardHandler))
	target := ConnectorTarget("github", OperationRead)

	// Open once (tripCount=1), then recover via a healthy probe.
	_ = svc.Record("tenant_4xx_reset", target, Outcome{StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true})
	now = now.Add(30 * time.Second)
	probe := svc.CheckAndConsume("tenant_4xx_reset", target)
	svc.Record("tenant_4xx_reset", target, Outcome{StatusCode: http.StatusOK, Epoch: probe.Epoch, HasEpoch: true})

	// Two consecutive 503s build consecutiveErrors=2 without tripping.
	for range 2 {
		if alert := svc.Record("tenant_4xx_reset", target, Outcome{StatusCode: http.StatusServiceUnavailable}); alert != nil {
			t.Fatalf("unexpected trip before 3 consecutive errors: %+v", alert)
		}
	}

	// Business 404 proves upstream is reachable: resets consecutiveErrors to 0
	// without advancing healthySuccesses toward tripCount decay.
	if alert := svc.Record("tenant_4xx_reset", target, Outcome{StatusCode: http.StatusNotFound}); alert != nil {
		t.Fatalf("business 404 must not trip: %+v", alert)
	}
	states := svc.TargetStates("tenant_4xx_reset")
	if len(states) != 1 || states[0].ConsecutiveErrors != 0 {
		t.Fatalf("expected consecutiveErrors=0 after business 404, got %+v", states)
	}

	// One subsequent 503 must NOT trip (streak restarted at 1).
	if alert := svc.Record("tenant_4xx_reset", target, Outcome{StatusCode: http.StatusServiceUnavailable}); alert != nil {
		t.Fatalf("single 503 after business 404 reset must not trip: %+v", alert)
	}

	// Repeated business 4xx responses must NEVER increment healthySuccesses to
	// decay tripCount (still tripCount=1).
	for range 10 {
		svc.Record("tenant_4xx_reset", target, Outcome{StatusCode: http.StatusUnprocessableEntity})
	}
	states = svc.TargetStates("tenant_4xx_reset")
	if len(states) != 1 || states[0].TripCount != 1 || states[0].ConsecutiveErrors != 0 {
		t.Fatalf("expected tripCount=1 (not decayed by 4xx) and consecutiveErrors=0, got %+v", states)
	}
}

func TestStrictEpochRejectsStaleAndOutOfRangeEpochsAfterBucketEviction(t *testing.T) {
	now := time.Date(2026, 12, 26, 16, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	svc.SetLogger(slog.New(slog.DiscardHandler))
	target := ConnectorTarget("github", OperationRead)

	// Bump the target's epoch via several trip/reset cycles, then capture a
	// check token that will stay "in flight" across bucket eviction.
	for range 3 {
		_ = svc.Record("tenant_evict", target, Outcome{StatusCode: http.StatusTooManyRequests, RetryAfter: 30 * time.Second, RateLimited: true})
		svc.Reset("tenant_evict", target)
	}
	inFlightBeforeEvict := svc.CheckAndConsume("tenant_evict", target)
	if !inFlightBeforeEvict.Allowed || inFlightBeforeEvict.Epoch == 0 {
		t.Fatalf("expected allowed check with non-zero epoch, got %+v", inFlightBeforeEvict)
	}

	// Flood >maxTargetsPerTenant distinct targets at a later timestamp so the
	// idle connector:github:read bucket is evicted.
	now = now.Add(time.Minute)
	for i := range maxTargetsPerTenant + 8 {
		_ = svc.CheckAndConsume("tenant_evict", fmt.Sprintf("connector:fill-%03d:read", i))
	}

	// Recreate connector:github:read: its epoch must be strictly greater than
	// the evicted bucket's epoch.
	now = now.Add(time.Second)
	fresh := svc.CheckAndConsume("tenant_evict", target)
	if !fresh.Allowed || fresh.Epoch <= inFlightBeforeEvict.Epoch {
		t.Fatalf("expected fresh epoch > %d after eviction, got %+v", inFlightBeforeEvict.Epoch, fresh)
	}

	// Both the stale pre-eviction epoch AND a bogus higher future epoch must be
	// rejected without opening or polluting the freshly recreated bucket.
	if alert := svc.Record("tenant_evict", target, Outcome{
		StatusCode:  http.StatusTooManyRequests,
		RetryAfter:  60 * time.Second,
		RateLimited: true,
		Epoch:       inFlightBeforeEvict.Epoch,
		HasEpoch:    true,
	}); alert != nil {
		t.Fatalf("stale pre-eviction epoch must not trip recreated bucket: %+v", alert)
	}
	if alert := svc.Record("tenant_evict", target, Outcome{
		StatusCode:  http.StatusTooManyRequests,
		RetryAfter:  60 * time.Second,
		RateLimited: true,
		Epoch:       fresh.Epoch + 42,
		HasEpoch:    true,
	}); alert != nil {
		t.Fatalf("future mismatched epoch must not trip recreated bucket: %+v", alert)
	}
	if alerts := svc.ActiveAlerts("tenant_evict"); len(alerts) != 0 {
		t.Fatalf("expected 0 active alerts after mismatched-epoch outcomes, got %+v", alerts)
	}
}
