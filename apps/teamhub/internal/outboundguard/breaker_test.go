package outboundguard

import (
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
