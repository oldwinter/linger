package autoreview

import (
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestBreakerAlertJSONRetryAfterOmittedForHaltedStates(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	marshal := func(t *testing.T, alert BreakerAlert) map[string]any {
		t.Helper()
		encoded, err := json.Marshal(alert)
		if err != nil {
			t.Fatalf("marshal alert: %v", err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(encoded, &decoded); err != nil {
			t.Fatalf("unmarshal alert: %v", err)
		}
		return decoded
	}
	assertOmitted := func(t *testing.T, alert *BreakerAlert) {
		t.Helper()
		if alert == nil {
			t.Fatal("expected halted alert")
		}
		if _, exists := marshal(t, *alert)["retry_after_until"]; exists {
			t.Fatalf("halted alert serialized retry_after_until: %+v", alert)
		}
	}

	explicitBreaker := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true}, func() time.Time { return now })
	assertOmitted(t, explicitBreaker.RecordOutcome("explicit.example", 403, 0))

	transientBreaker := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true, ConsecutiveErrorThreshold: 1}, func() time.Time { return now })
	assertOmitted(t, transientBreaker.RecordOutcome("transient.example", 429, 0))

	cooldownBreaker := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true, ConsecutiveErrorThreshold: 3}, func() time.Time { return now })
	if alert := cooldownBreaker.RecordOutcome("cooldown.example", 429, 45*time.Second); alert != nil {
		t.Fatalf("unexpected cooldown notification: %+v", alert)
	}
	active := cooldownBreaker.ActiveAlerts()
	if len(active) != 1 {
		t.Fatalf("expected one cooldown alert, got %+v", active)
	}
	decoded := marshal(t, active[0])
	retryAfter, ok := decoded["retry_after_until"].(string)
	if !ok || retryAfter == "" {
		t.Fatalf("cooldown alert omitted retry_after_until: %+v", decoded)
	}
	if _, err := time.Parse(time.RFC3339, retryAfter); err != nil {
		t.Fatalf("invalid cooldown retry_after_until %q: %v", retryAfter, err)
	}
}

func TestSiteDenialRequiresManualResume(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	b := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true, BaseCooldownSeconds: 2, ConsecutiveErrorThreshold: 3}, func() time.Time { return now })
	const site = "https://a.example.com/"
	var calls, blocked, alerts int
	attempt := func() {
		decision := b.CheckAndConsume(site, true)
		if !decision.Allowed {
			if !decision.Halted || !decision.CooldownUntil.IsZero() {
				t.Fatalf("automatic retry advertised: %+v", decision)
			}
			blocked++
			return
		}
		calls++
		if a := b.RecordOutcome(site, 403, 0); a != nil && a.ShouldNotify && a.Reason == TripReasonExplicitDenial {
			alerts++
		}
	}
	attempt()
	now = now.Add(365 * 24 * time.Hour)
	snap := b.ExportSnapshot()
	b = NewOutboundCircuitBreaker(b.Config(), func() time.Time { return now })
	b.ImportSnapshot(snap)
	for range 4 {
		attempt()
		if a := b.RecordOutcome(site, 200, 0); a != nil {
			t.Fatalf("late outcome: %+v", a)
		}
	}
	states := b.TargetStates()
	if calls != 1 || blocked != 4 || alerts != 1 || len(states) != 1 || !states[0].Halted || states[0].HaltedAt == "" || !states[0].AlertEmitted || states[0].LastStatusCode != 403 {
		t.Fatalf("calls=%d blocked=%d alerts=%d states=%+v", calls, blocked, alerts, states)
	}
	if !b.CheckAndConsume("other.example.org", true).Allowed {
		t.Fatal("unrelated target blocked")
	}
	if b.ResetTarget(site) != 1 || !b.CheckAndConsume(site, true).Allowed {
		t.Fatal("manual resume failed")
	}
	if a := b.Record(site, SiteOutcome{ExplicitDenial: true}); a == nil || !a.ShouldNotify || a.ConsecutiveErrors != 1 {
		t.Fatalf("new halt episode: %+v", a)
	}
	t.Logf("403 upstream_calls=%d blocked_attempts=%d alert_count=%d isolated=true resumed=true", calls, blocked, alerts)
}

func TestSiteTransientWaitAndHalt(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	b := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true, BaseCooldownSeconds: 2, ConsecutiveErrorThreshold: 3}, func() time.Time { return now })
	const site = "example.net"
	alerts := 0
	for i, wait := range []time.Duration{3 * time.Second, 4 * time.Second, 0} {
		if !b.CheckAndConsume(site, true).Allowed {
			t.Fatalf("attempt %d blocked", i+1)
		}
		a := b.RecordOutcome(site, 429, 3*time.Second)
		if a != nil {
			if !a.ShouldNotify || i != 2 || a.Reason != TripReasonTransientLimit {
				t.Fatalf("unexpected alert: %+v", a)
			}
			alerts++
		}
		if wait == 0 {
			break
		}
		if state := b.TargetStates()[0]; state.RetryAfterUntil != now.Add(wait).Format(time.RFC3339) || state.Halted {
			t.Fatalf("wait %s: %+v", wait, state)
		}
		now = now.Add(wait - time.Nanosecond)
		if b.CheckAndConsume(site, true).Allowed {
			t.Fatal("early retry")
		}
		now = now.Add(time.Nanosecond)
	}
	now = now.Add(365 * 24 * time.Hour)
	if alerts != 1 || !b.CheckAndConsume(site, true).Halted || b.RecordOutcome(site, 429, 0) != nil {
		t.Fatal("missing or duplicate halt")
	}
	if b.ResetTarget(site) != 1 || !b.CheckAndConsume(site, true).Allowed {
		t.Fatal("manual resume failed")
	}
	t.Logf("429 upstream_calls=3 waits=3s,4s alert_count=%d resumed=true", alerts)
}

func TestSiteHaltConcurrentReports(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	b := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true, BaseCooldownSeconds: 2, ConsecutiveErrorThreshold: 3}, func() time.Time { return now })
	var wg sync.WaitGroup
	var alerts atomic.Int32
	for range 24 {
		wg.Go(func() {
			if a := b.RecordOutcome("example.com", 401, 0); a != nil && a.ShouldNotify {
				alerts.Add(1)
			}
		})
	}
	wg.Wait()
	if alerts.Load() != 1 {
		t.Fatalf("alerts=%d", alerts.Load())
	}
	for _, out := range []SiteOutcome{{StatusCode: 502}, {StatusCode: 503}, {StatusCode: 504}, {NetworkError: true}} {
		b.ResetTarget("example.com")
		if a := b.Record("example.com", out); a != nil {
			t.Fatalf("premature alert: %+v", a)
		}
		if c := b.CheckAndConsume("example.com", true); c.Allowed || c.Halted || !c.CooldownUntil.Equal(now.Add(2*time.Second)) {
			t.Fatalf("bad wait: %+v", c)
		}
	}
}

func TestSiteDenialAfterBoundedWait(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	b := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true, BaseCooldownSeconds: 2, MaxCooldownSeconds: 10, ConsecutiveErrorThreshold: 3}, func() time.Time { return now })
	const site = "reports.example.org"
	if a := b.RecordOutcome(site, 429, 365*24*time.Hour); a != nil {
		t.Fatalf("early alert: %+v", a)
	}
	if c := b.CheckAndConsume(site, false); c.Allowed || !c.CooldownUntil.Equal(now.Add(10*time.Second)) {
		t.Fatalf("unbounded wait: %+v", c)
	}
	now = now.Add(10 * time.Second)
	if a := b.RecordOutcome(site, 403, 0); a == nil || !a.ShouldNotify || a.Reason != TripReasonExplicitDenial {
		t.Fatalf("denial lost after wait: %+v", a)
	}
	if c := b.CheckAndConsume(site, false); c.Allowed || !c.Halted {
		t.Fatalf("halt missing: %+v", c)
	}
}

func TestDirectSiteReportsDuringCooldown(t *testing.T) {
	for _, window := range []string{"unadmitted", "pruned"} {
		t.Run(window, func(t *testing.T) {
			now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
			b := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true, ConsecutiveErrorThreshold: 3, BaseCooldownSeconds: 10}, func() time.Time { return now })
			const site = "example.org"
			if window == "pruned" {
				if !b.CheckAndConsume(site, true).Allowed {
					t.Fatal("initial request blocked")
				}
				now = now.Add(2 * time.Hour)
			}
			if a := b.RecordOutcome(site, 429, 0); a != nil {
				t.Fatalf("first wait: %+v", a)
			}
			var wg sync.WaitGroup
			for range 32 {
				wg.Go(func() {
					if a := b.RecordOutcome(site, 429, 0); a != nil {
						t.Errorf("burst emitted alert: %+v", a)
					}
				})
			}
			wg.Wait()
			if state := b.TargetStates()[0]; state.Halted || state.ConsecutiveErrors != 1 || state.TripCount != 1 || state.RequestsLastHour != 0 {
				t.Fatalf("burst amplified: %+v", state)
			}
			if a := b.RecordOutcome(site, 403, 0); a == nil || a.Reason != TripReasonExplicitDenial || !a.ShouldNotify {
				t.Fatalf("denial lost: %+v", a)
			}
			now = now.Add(365 * 24 * time.Hour)
			for range 4 {
				if c := b.CheckAndConsume(site, true); c.Allowed || !c.Halted || c.Reason != TripReasonExplicitDenial {
					t.Fatalf("automatic retry: %+v", c)
				}
			}
			t.Log("429_reports=33 consecutive_errors=1 denial_alerts=1 auto_upstream_calls=0 blocked=4")
		})
	}
}

func TestHaltedTargetCapacityAndSnapshot(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	b := NewOutboundCircuitBreaker(CircuitBreakerConfig{Enabled: true}, func() time.Time { return now })
	for i := range maxTrackedBreakerTargets {
		if a := b.RecordOutcome(fmt.Sprintf("example-%d.org", i), 403, 0); a == nil {
			t.Fatalf("target %d did not halt", i)
		}
	}
	if c := b.CheckAndConsume("overflow.org", true); c.Allowed || !c.Halted || c.Reason != "target_capacity" {
		t.Fatalf("capacity: %+v", c)
	}
	now = now.Add(2 * 24 * time.Hour)
	snap := b.ExportSnapshot()
	const domain = "example-0.org"
	// A persisted latch is authoritative even if older counters were cleared.
	snap.Targets[domain].ConsecutiveErrors = 0
	b.ImportSnapshot(snap)
	saved := b.ExportSnapshot()
	if len(saved.Targets) != maxTrackedBreakerTargets || saved.Targets[domain] == nil {
		t.Fatalf("lost halted target, saved %d", len(saved.Targets))
	}
	b.ImportSnapshot(saved)
	if c := b.CheckAndConsume(domain, true); c.Allowed || !c.Halted || c.Reason != TripReasonExplicitDenial {
		t.Fatalf("snapshot lost latch: %+v", c)
	}
}
