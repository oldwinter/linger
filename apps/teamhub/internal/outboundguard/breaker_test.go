package outboundguard

import (
	"fmt"
	"testing"
	"time"
)

func TestOutboundGuardWindowAndConsecutive429TripAndReset(t *testing.T) {
	now := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	svc := New(func() time.Time { return now })
	svc.UpdateTenantConfig("t1", Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      2,
		MaxRequestsPerHour:        10,
		ConsecutiveErrorThreshold: 3,
		BaseCooldownSeconds:       600,
		MaxCooldownSeconds:        3600,
	})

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

	if cleared := svc.Reset("t1", "connector:gmail"); cleared != 1 {
		t.Fatalf("expected 1 cleared target, got %d", cleared)
	}
	if res := svc.CheckAndConsume("t1", "connector:gmail"); !res.Allowed {
		t.Fatalf("expected allow after manual reset, got %+v", res)
	}

	// Consecutive 429/403 triggers exponential backoff.
	if alert := svc.RecordOutcome("t1", "https://api.resy.com/book", 429, 0); alert != nil {
		t.Fatalf("first 429 should not trip immediately without Retry-After")
	}
	if alert := svc.RecordOutcome("t1", "https://api.resy.com/book", 403, 0); alert != nil {
		t.Fatalf("second 403 should not trip")
	}
	alert := svc.RecordOutcome("t1", "https://api.resy.com/book", 429, 0)
	if alert == nil || alert.Reason != TripReasonConsecutiveHTTP || alert.Target != "resy.com" {
		t.Fatalf("expected consecutive 429/403 trip on resy.com, got %+v", alert)
	}
	if blocked := svc.CheckAndConsume("t1", "https://resy.com/slots"); blocked.Allowed {
		t.Fatalf("expected resy.com blocked while circuit open")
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
