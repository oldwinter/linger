package autoreview

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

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
