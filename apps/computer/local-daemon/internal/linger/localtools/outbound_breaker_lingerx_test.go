package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/autoreview"
)

type stubOutboundBreaker struct {
	allow      bool
	msg        string
	checked    []string
	statuses   []int
	retryAfter []time.Duration
}

func (s *stubOutboundBreaker) CheckOutboundDomain(rawTarget string, _ bool) (bool, string) {
	s.checked = append(s.checked, rawTarget)
	return s.allow, s.msg
}

func (s *stubOutboundBreaker) RecordOutboundHTTPStatus(_ string, statusCode int, retryAfter time.Duration) {
	s.statuses = append(s.statuses, statusCode)
	s.retryAfter = append(s.retryAfter, retryAfter)
}

type gateOutboundBreaker struct {
	gate *autoreview.Gate
}

func (g gateOutboundBreaker) CheckOutboundDomain(rawTarget string, consume bool) (bool, string) {
	result := g.gate.CheckOutbound(rawTarget, consume)
	return result.Allowed, result.Message
}

func (g gateOutboundBreaker) RecordOutboundHTTPStatus(rawTarget string, statusCode int, retryAfter time.Duration) {
	g.gate.RecordOutboundOutcome(rawTarget, statusCode, retryAfter)
}

func TestBrowserOutboundBreakerBlocksAndRecords429(t *testing.T) {
	m := &Manager{}
	breaker := &stubOutboundBreaker{
		allow: false,
		msg:   "OUTBOUND_CIRCUIT_OPEN: resy.com paused",
	}
	m.SetOutboundBreaker(breaker)
	op := &operation{manager: m}

	_, err := op.checkOutboundBreaker("browser_navigate", json.RawMessage(`{"url":"https://resy.com/cities/ny"}`), "https://resy.com/cities/ny")
	if err == nil || !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "OUTBOUND_CIRCUIT_OPEN") {
		t.Fatalf("expected errNotSent with OUTBOUND_CIRCUIT_OPEN, got %v", err)
	}

	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"HTTP 429 Too Many Requests\nRetry-After: 45"}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"HTTP 403 Forbidden"}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"HTTP 503 Service Unavailable\nRetry-After: 2"}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"ok"}`), nil)
	if len(breaker.statuses) != 4 || breaker.statuses[0] != 429 || breaker.statuses[1] != 403 || breaker.statuses[2] != 503 || breaker.statuses[3] != 200 {
		t.Fatalf("unexpected recorded statuses: %v", breaker.statuses)
	}
	if len(breaker.retryAfter) != 4 || breaker.retryAfter[0] != 45*time.Second || breaker.retryAfter[2] != 2*time.Second {
		t.Fatalf("retry-after was not forwarded: %v", breaker.retryAfter)
	}
}

func TestBrowserOutboundBreakerForwardsRetryAfterIntoGateStatus(t *testing.T) {
	gate := autoreview.NewGate(autoreview.GateOptions{StateDir: t.TempDir()})
	manager := &Manager{}
	manager.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
	op := &operation{manager: manager}

	op.observeOutboundBrowserOutcome(
		"https://api.northstar.example/docs",
		json.RawMessage(`{"text":"HTTP 429 Too Many Requests\nRetry-After: 45\n"}`),
		nil,
	)
	alerts := gate.Status(context.Background()).CircuitBreakerAlerts
	if len(alerts) != 1 {
		t.Fatalf("expected one cooldown alert, got %+v", alerts)
	}
	alert := alerts[0]
	if alert.Target != "northstar.example" || alert.State != "cooldown" || alert.Kind != "rate_limit_cooldown" || alert.RetryAfterUntil == "" || alert.ManualResumeRequired {
		t.Fatalf("unexpected cooldown alert: %+v", alert)
	}
	until, err := time.Parse(time.RFC3339, alert.RetryAfterUntil)
	if err != nil {
		t.Fatalf("invalid retry_after_until %q: %v", alert.RetryAfterUntil, err)
	}
	if remaining := time.Until(until); remaining < 40*time.Second || remaining > 46*time.Second {
		t.Fatalf("retry-after wait was not forwarded: %s", remaining)
	}
}

func TestParseRetryAfterSupportsSecondsDateAndBounds(t *testing.T) {
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	if got := parseRetryAfter(`Retry-After: 45`, now); got != 45*time.Second {
		t.Fatalf("seconds=%s", got)
	}
	if got := parseRetryAfter(`"Retry-After": "Wed, 30 Dec 2026 12:01:00 GMT"`, now); got != time.Minute {
		t.Fatalf("date=%s", got)
	}
	if got := parseRetryAfter(`Retry-After: -1`, now); got != 0 {
		t.Fatalf("negative=%s", got)
	}
	if got := parseRetryAfter(`Retry-After: 999999999999999999999`, now); got != maxBrowserRetryAfter {
		t.Fatalf("overflow=%s", got)
	}
	if got := parseRetryAfter(`Retry-After: 172800`, now); got != maxBrowserRetryAfter {
		t.Fatalf("bound=%s", got)
	}
	if got := parseRetryAfter(`{"text":"HTTP 429 Too Many Requests\nRetry-After: 45\nContent-Type: text/html"}`, now); got != 45*time.Second {
		t.Fatalf("escaped JSON seconds=%s", got)
	}
	if got := parseRetryAfter(`{"text":"HTTP/1.1 429 Too Many Requests\nRetry-After: Wed, 30 Dec 2026 12:01:00 GMT\n"}`, now); got != time.Minute {
		t.Fatalf("escaped JSON date=%s", got)
	}
	if got := parseRetryAfter(`{"status":429,"headers":{"Retry-After":45,"Content-Type":"text/html"}}`, now); got != 45*time.Second {
		t.Fatalf("JSON numeric header=%s", got)
	}
	if got := parseRetryAfter(`{"status":429,"headers":{"Retry-After":"45","Content-Type":"text/html"}}`, now); got != 45*time.Second {
		t.Fatalf("JSON string header=%s", got)
	}
	if got := parseRetryAfter("X-Retry-After-Policy: strict\nRetry-After: 45", now); got != 45*time.Second {
		t.Fatalf("prefixed header=%s", got)
	}
	if got := parseRetryAfter("X-Retry-After-Policy: strict\nretry-after appears in body", now); got != 0 {
		t.Fatalf("body false positive=%s", got)
	}

	for _, input := range []string{
		"HTTP/1.1 401 Unauthorized",
		"status: 401",
		"401 Unauthorized",
	} {
		breaker := &stubOutboundBreaker{}
		manager := &Manager{}
		manager.SetOutboundBreaker(breaker)
		op := &operation{manager: manager}
		op.observeOutboundBrowserOutcome("https://northstar.example", json.RawMessage(`{"text":"`+input+`"}`), nil)
		if len(breaker.statuses) != 1 || breaker.statuses[0] != 401 {
			t.Fatalf("401 input %q recorded statuses %v", input, breaker.statuses)
		}
	}
	if browserHTTP401Re.MatchString("response body mentioned 401 Unauthorized in prose") {
		t.Fatal("401 matcher accepted an unanchored body mention")
	}
}
