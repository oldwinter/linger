package localtools

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

type stubOutboundBreaker struct {
	allow    bool
	msg      string
	checked  []string
	statuses []int
}

func (s *stubOutboundBreaker) CheckOutboundDomain(rawTarget string, _ bool) (bool, string) {
	s.checked = append(s.checked, rawTarget)
	return s.allow, s.msg
}

func (s *stubOutboundBreaker) RecordOutboundHTTPStatus(_ string, statusCode int) {
	s.statuses = append(s.statuses, statusCode)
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

	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"HTTP 429 Too Many Requests"}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"HTTP 403 Forbidden"}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"ok"}`), nil)
	if len(breaker.statuses) != 3 || breaker.statuses[0] != 429 || breaker.statuses[1] != 403 || breaker.statuses[2] != 200 {
		t.Fatalf("unexpected recorded statuses: %v", breaker.statuses)
	}
}
