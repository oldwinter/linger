package localtools

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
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
}
