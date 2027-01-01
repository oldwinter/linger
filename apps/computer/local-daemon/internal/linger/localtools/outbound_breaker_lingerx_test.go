package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/autoreview"
)

type stubTypedHTTPStatusError struct {
	code int
	msg  string
	tags []string // intentionally non-comparable to verify unwrap never panics
}

func (e stubTypedHTTPStatusError) Error() string       { return e.msg }
func (e stubTypedHTTPStatusError) HTTPStatusCode() int { return e.code }

type stubTypedStatusCodeError struct {
	code int
	msg  string
}

func (e stubTypedStatusCodeError) Error() string   { return e.msg }
func (e stubTypedStatusCodeError) StatusCode() int { return e.code }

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

	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"isError":true,"structuredContent":{"status":429,"headers":{"Retry-After":"45"}}}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"isError":true,"structuredContent":{"status":403}}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"isError":true,"structuredContent":{"status":503,"headers":{"Retry-After":2}}}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"ok"}`), nil)
	if len(breaker.statuses) != 4 || breaker.statuses[0] != 429 || breaker.statuses[1] != 403 || breaker.statuses[2] != 503 || breaker.statuses[3] != 200 {
		t.Fatalf("unexpected recorded statuses: %v", breaker.statuses)
	}
	if len(breaker.retryAfter) != 4 || breaker.retryAfter[0] != 45*time.Second || breaker.retryAfter[2] != 2*time.Second || breaker.retryAfter[3] != 0 {
		t.Fatalf("retry-after was not forwarded: %v", breaker.retryAfter)
	}
}

func TestBrowserOutboundBreakerForwardsRetryAfterIntoGateStatus(t *testing.T) {
	t.Run("isError_structured_http_429_result", func(t *testing.T) {
		gate := autoreview.NewGate(autoreview.GateOptions{StateDir: t.TempDir()})
		manager := &Manager{}
		manager.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
		op := &operation{manager: manager}

		op.observeOutboundBrowserOutcome(
			"https://api.northstar.example/docs",
			json.RawMessage(`{"isError":true,"structuredContent":{"status":429,"headers":{"Retry-After":"45"}}}`),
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
	})

	t.Run("call_error_429_with_bounded_retry_after", func(t *testing.T) {
		gate := autoreview.NewGate(autoreview.GateOptions{StateDir: t.TempDir()})
		manager := &Manager{}
		manager.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
		op := &operation{manager: manager}

		op.observeOutboundBrowserOutcome(
			"https://api.northstar.example/docs",
			nil,
			errors.New("HTTP 429 Too Many Requests\nRetry-After: 45"),
		)
		alerts := gate.Status(context.Background()).CircuitBreakerAlerts
		if len(alerts) != 1 {
			t.Fatalf("expected one cooldown alert from callErr, got %+v", alerts)
		}
		until, err := time.Parse(time.RFC3339, alerts[0].RetryAfterUntil)
		if err != nil {
			t.Fatalf("invalid retry_after_until %q: %v", alerts[0].RetryAfterUntil, err)
		}
		if remaining := time.Until(until); remaining < 40*time.Second || remaining > 46*time.Second {
			t.Fatalf("callErr retry-after wait was not forwarded: %s", remaining)
		}
	})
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
	if got := parseRetryAfter(`Retry-After: +60`, now); got != 0 {
		t.Fatalf("leading plus=%s", got)
	}
	if got := parseRetryAfter(`Retry-After: +99999999999999999999`, now); got != 0 {
		t.Fatalf("leading plus overflow=%s", got)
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
		op.observeOutboundBrowserOutcome("https://northstar.example", nil, errors.New(input))
		if len(breaker.statuses) != 1 || breaker.statuses[0] != 401 {
			t.Fatalf("401 callErr %q recorded statuses %v", input, breaker.statuses)
		}

		proseBreaker := &stubOutboundBreaker{}
		proseManager := &Manager{}
		proseManager.SetOutboundBreaker(proseBreaker)
		proseOp := &operation{manager: proseManager}
		proseOp.observeOutboundBrowserOutcome("https://northstar.example", json.RawMessage(`{"text":"`+input+`"}`), nil)
		if len(proseBreaker.statuses) != 1 || proseBreaker.statuses[0] != 200 {
			t.Fatalf("benign prose %q recorded statuses %v, want [200]", input, proseBreaker.statuses)
		}
	}
	if browserHTTP401Re.MatchString("response body mentioned 401 Unauthorized in prose") {
		t.Fatal("401 matcher accepted an unanchored body mention")
	}
}

func TestBrowserOutboundBreakerIgnoresSuccessfulResultsAndBenignProse(t *testing.T) {
	cases := []struct {
		name   string
		result json.RawMessage
	}{
		{
			name:   "text_prose_429_and_retry_after_24h",
			result: json.RawMessage(`{"text":"API documentation: servers return HTTP 429 Too Many Requests\nRetry-After: 86400"}`),
		},
		{
			name:   "playwright_mcp_snapshot_docs_page",
			result: json.RawMessage(`{"content":[{"type":"text","text":"### Page\n- Page URL: https://docs.example.com/http/429\n- Page Title: 429 Too Many Requests\n### Snapshot\n- heading \"HTTP 429 Too Many Requests\"\n- paragraph \"Retry-After: 86400\""}]}`),
		},
		{
			name:   "playwright_mcp_prose_with_fake_error_heading",
			result: json.RawMessage(`{"content":[{"type":"text","text":"### Error\nHTTP 429 Too Many Requests\nRetry-After: 86400"}]}`),
		},
		{
			name:   "body_html_markdown_snapshot_title_prose",
			result: json.RawMessage(`{"title":"429 Too Many Requests","body":"HTTP/1.1 429 Too Many Requests\nRetry-After: 86400","html":"<h1>403 Forbidden</h1>","markdown":"503 Service Unavailable\nRetry-After: 300","snapshot":"401 Unauthorized"}`),
		},
		{
			name:   "structuredContent_status_429_without_isError",
			result: json.RawMessage(`{"structuredContent":{"status":429,"headers":{"Retry-After":"86400"}}}`),
		},
		{
			name:   "structuredContent_status_429_minimal_without_isError",
			result: json.RawMessage(`{"structuredContent":{"status":429}}`),
		},
		{
			name:   "response_status_429_with_retry_after_without_isError",
			result: json.RawMessage(`{"response":{"status":429,"headers":{"Retry-After":"86400"}}}`),
		},
		{
			name:   "response_status_429_minimal_without_isError",
			result: json.RawMessage(`{"response":{"status":429}}`),
		},
		{
			name:   "structuredContent_nested_response_status_429_without_isError",
			result: json.RawMessage(`{"structuredContent":{"response":{"status":429,"headers":{"Retry-After":"86400"}}}}`),
		},
		{
			name:   "top_level_status_429_without_isError",
			result: json.RawMessage(`{"status":429,"headers":{"Retry-After":"86400"}}`),
		},
		{
			name:   "meta_httpStatus_503_without_isError",
			result: json.RawMessage(`{"_meta":{"httpStatus":503,"retry_after":"86400"}}`),
		},
		{
			name:   "error_object_without_isError",
			result: json.RawMessage(`{"error":{"status":429,"message":"HTTP 429 Too Many Requests\nRetry-After: 86400"}}`),
		},
		{
			name:   "explicit_isError_false_with_structured_429_and_error_field",
			result: json.RawMessage(`{"isError":false,"status":429,"structuredContent":{"status":429,"headers":{"Retry-After":"86400"}},"error":"HTTP 429 Too Many Requests\nRetry-After: 86400","content":[{"type":"text","text":"HTTP 429 Too Many Requests\nRetry-After: 86400"}]}`),
		},
		{
			name:   "structured_200_with_429_prose_in_body",
			result: json.RawMessage(`{"status":200,"text":"HTTP 429 Too Many Requests\nRetry-After: 86400","body":"status: 429\nRetry-After: 86400"}`),
		},
		{
			name:   "non_numeric_status_ok_with_429_prose",
			result: json.RawMessage(`{"status":"ok","message":"Explaining HTTP 429 Too Many Requests\nRetry-After: 86400","text":"status: 429"}`),
		},
		{
			name:   "raw_json_string_with_429_prose",
			result: json.RawMessage(`"HTTP 429 Too Many Requests\nRetry-After: 86400"`),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gate := autoreview.NewGate(autoreview.GateOptions{StateDir: t.TempDir()})
			breaker := &stubOutboundBreaker{allow: true}
			m := &Manager{}
			m.SetOutboundBreaker(breaker)
			op := &operation{manager: m}

			op.observeOutboundBrowserOutcome("https://docs.example.com/http/429", tc.result, nil)
			if len(breaker.statuses) != 1 || breaker.statuses[0] != 200 || breaker.retryAfter[0] != 0 {
				t.Fatalf("successful result recorded status=%v retryAfter=%v, want [200] [0s]", breaker.statuses, breaker.retryAfter)
			}

			gateManager := &Manager{}
			gateManager.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
			gateOp := &operation{manager: gateManager}
			gateOp.observeOutboundBrowserOutcome("https://docs.example.com/http/429", tc.result, nil)
			if alerts := gate.Status(context.Background()).CircuitBreakerAlerts; len(alerts) != 0 {
				t.Fatalf("successful result falsely tripped outbound breaker: %+v", alerts)
			}
		})
	}
}

func TestBrowserOutboundBreakerStructuredAndErrorOutcomes(t *testing.T) {
	largePadding := strings.Repeat("x", 12*1024)
	cases := []struct {
		name           string
		result         json.RawMessage
		callErr        error
		wantRecorded   bool
		wantStatus     int
		wantRetryAfter time.Duration
	}{
		{
			name:           "isError_top_level_429_with_header_string",
			result:         json.RawMessage(`{"isError":true,"status":429,"headers":{"Retry-After":"45"}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "isError_statusCode_429_with_retryAfter_int_and_cap",
			result:         json.RawMessage(`{"isError":true,"statusCode":429,"retryAfter":172800}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: maxBrowserRetryAfter,
		},
		{
			name:           "isError_status_429_ignores_body_retry_after_prose",
			result:         json.RawMessage(`{"isError":true,"status":429,"body":"Retry-After: 86400","text":"Retry-After: 86400"}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "isError_429_rejects_leading_plus_retry_after",
			result:         json.RawMessage(`{"isError":true,"status":429,"headers":{"Retry-After":"+86400"}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "isError_429_header_slice_lowercase_key",
			result:         json.RawMessage(`{"isError":true,"http_status":"429","response_headers":{"retry-after":["30"]}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 30 * time.Second,
		},
		{
			name:           "isError_structuredContent_nested_429",
			result:         json.RawMessage(`{"isError":true,"structuredContent":{"status_code":429,"headers":{"Retry-After":"60"}},"content":[{"type":"text","text":"rate limited"}]}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: time.Minute,
		},
		{
			name:           "isError_over_8KiB_json_trailing_structured_429",
			result:         json.RawMessage(`{"content":[{"type":"text","text":"` + largePadding + `"}],"isError":true,"structuredContent":{"status":429,"headers":{"Retry-After":"45"}}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:         "isError_deep_nested_beyond_depth_cap_is_ignored",
			result:       json.RawMessage(`{"isError":true,"structuredContent":{"response":{"http":{"response":{"status":429,"headers":{"Retry-After":"45"}}}}}}`),
			wantRecorded: false,
		},
		{
			name:           "isError_meta_nested_503_with_retry_after",
			result:         json.RawMessage(`{"isError":true,"_meta":{"httpStatus":503,"retry_after":"15"}}`),
			wantRecorded:   true,
			wantStatus:     503,
			wantRetryAfter: 15 * time.Second,
		},
		{
			name:           "isError_response_nested_403_ignores_retry_after",
			result:         json.RawMessage(`{"isError":true,"response":{"status":403,"headers":{"Retry-After":"60"}}}`),
			wantRecorded:   true,
			wantStatus:     403,
			wantRetryAfter: 0,
		},
		{
			name:           "isError_error_object_nested_401",
			result:         json.RawMessage(`{"isError":true,"error":{"status":401}}`),
			wantRecorded:   true,
			wantStatus:     401,
			wantRetryAfter: 0,
		},
		{
			name:           "isError_error_object_message_429",
			result:         json.RawMessage(`{"isError":true,"error":{"message":"HTTP 429 Too Many Requests\nRetry-After: 35"}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 35 * time.Second,
		},
		{
			name:           "isError_top_level_error_string_429",
			result:         json.RawMessage(`{"isError":true,"error":"HTTP/1.1 429 Too Many Requests\nRetry-After: 20"}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 20 * time.Second,
		},
		{
			name:           "mcp_isError_true_http_429_content",
			result:         json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"### Error\nHTTP 429 Too Many Requests\nRetry-After: 45\n### Page\n- Page Title: Docs"}]}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:         "mcp_isError_true_embedded_too_many_requests_prose",
			result:       json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"### Error\nnavigation failed while page text said Too Many Requests"}]}`),
			wantRecorded: false,
		},
		{
			name:         "mcp_isError_true_assertion_expected_http_429_prose",
			result:       json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"### Error\nassertion failed: expected HTTP 429 Too Many Requests\nRetry-After: 86400"}]}`),
			wantRecorded: false,
		},
		{
			name:         "mcp_isError_true_unknown_token_foo_prefix_503_does_not_trip",
			result:       json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"foo: HTTP 503 Service Unavailable"}]}`),
			wantRecorded: false,
		},
		{
			name:         "mcp_isError_true_unknown_token_heading_prefix_503_does_not_trip",
			result:       json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"### Error\nheading: HTTP 503 Service Unavailable"}]}`),
			wantRecorded: false,
		},
		{
			name:         "mcp_isError_true_timeout_ignores_appended_snapshot_429_prose",
			result:       json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"### Error\nTimeoutError: locator.click timed out\n### Page\n- Page URL: https://docs.example.com/429\n- Page Title: 429 Too Many Requests\n### Snapshot\n- paragraph \"Retry-After: 86400\""}]}`),
			wantRecorded: false,
		},
		{
			name:         "mcp_isError_true_timeout_ignores_fenced_error_heading_in_snapshot",
			result:       json.RawMessage("{\"isError\":true,\"content\":[{\"type\":\"text\",\"text\":\"### Error\\nTimeoutError: locator.click timed out\\n### Snapshot\\n```yaml\\n### Error\\nHTTP 429 Too Many Requests\\nRetry-After: 86400\\n```\"}]}"),
			wantRecorded: false,
		},
		{
			name:         "callErr_ignores_non_error_result_structured_429",
			result:       json.RawMessage(`{"structuredContent":{"status":429,"headers":{"Retry-After":"86400"}}}`),
			callErr:      errors.New("browser session close failed"),
			wantRecorded: false,
		},
		{
			name:         "callErr_unknown_token_result_prefix_http_429_does_not_trip",
			callErr:      errors.New("result: HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_unknown_token_bar_prefix_http_429_does_not_trip",
			callErr:      errors.New("bar: HTTP 429"),
			wantRecorded: false,
		},
		{
			name:         "callErr_unknown_token_heading_prefix_http_503_does_not_trip",
			callErr:      errors.New("heading: HTTP 503 Service Unavailable"),
			wantRecorded: false,
		},
		{
			name:         "callErr_page_error_note_http_429_does_not_trip",
			callErr:      errors.New("page error: note: HTTP 429"),
			wantRecorded: false,
		},
		{
			name:         "callErr_page_error_note_http_503_does_not_trip",
			callErr:      errors.New("page error: note: HTTP 503"),
			wantRecorded: false,
		},
		{
			name:         "callErr_note_prefix_http_429_does_not_trip",
			callErr:      errors.New("note: HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_body_prefix_http_429_does_not_trip",
			callErr:      errors.New("body: HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_text_prefix_http_503_does_not_trip",
			callErr:      errors.New("text: HTTP 503 Service Unavailable"),
			wantRecorded: false,
		},
		{
			name:         "callErr_page_error_http_429_does_not_trip",
			callErr:      errors.New("page error: HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_browser_navigate_note_http_429_does_not_trip",
			callErr:      errors.New("browser_navigate: note: HTTP 429"),
			wantRecorded: false,
		},
		{
			name:         "callErr_error_body_http_429_does_not_trip",
			callErr:      errors.New("Error: body: HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_expected_label_http_429_does_not_trip",
			callErr:      errors.New("expected: HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_wrapped_note_prose_leaf_does_not_trip",
			callErr:      fmt.Errorf("browser_navigate: %w", errors.New("note: HTTP 429")),
			wantRecorded: false,
		},
		{
			name:         "callErr_typed_http_200_error_does_not_trip",
			callErr:      fmt.Errorf("outer: %w", stubTypedHTTPStatusError{code: 200, msg: "HTTP 429 Too Many Requests", tags: []string{"doc"}}),
			wantRecorded: false,
		},
		{
			name:         "callErr_assertion_expected_http_429_does_not_trip",
			callErr:      errors.New("assertion failed: expected HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_assertion_expected_http_429_with_retry_after_does_not_trip",
			callErr:      errors.New("assertion failed: expected HTTP 429 Too Many Requests (Retry-After: 86400)"),
			wantRecorded: false,
		},
		{
			name:         "callErr_page_contained_http_429_does_not_trip",
			callErr:      errors.New("navigation failed because page contained HTTP 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_element_missing_expected_status_429_does_not_trip",
			callErr:      errors.New("element missing: expected status 429 on docs page"),
			wantRecorded: false,
		},
		{
			name:         "callErr_selector_quoted_http_429_does_not_trip",
			callErr:      errors.New(`selector failed: text "HTTP 429 Too Many Requests" not found`),
			wantRecorded: false,
		},
		{
			name:         "callErr_selector_quoted_colon_http_429_does_not_trip",
			callErr:      errors.New(`selector failed: text "docs: HTTP 429 Too Many Requests" not found`),
			wantRecorded: false,
		},
		{
			name:         "callErr_assertion_expected_http_503_does_not_trip",
			callErr:      errors.New("assertion failed: expected HTTP 503 Service Unavailable"),
			wantRecorded: false,
		},
		{
			name:         "callErr_assertion_expected_http_403_does_not_trip",
			callErr:      errors.New("assertion failed: expected HTTP 403 Forbidden"),
			wantRecorded: false,
		},
		{
			name:         "callErr_expected_status_equals_429_does_not_trip",
			callErr:      errors.New("navigation failed: expected status=429"),
			wantRecorded: false,
		},
		{
			name:         "callErr_contained_status_equals_429_does_not_trip",
			callErr:      errors.New("navigation failed: page text contained status=429"),
			wantRecorded: false,
		},
		{
			name:         "callErr_embedded_too_many_requests_prose_does_not_trip",
			callErr:      errors.New("navigation failed while page text said Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_selector_rate_limit_prose_does_not_trip",
			callErr:      errors.New("selector failed: text 'Rate limit exceeded' not found"),
			wantRecorded: false,
		},
		{
			name:         "callErr_embedded_unanchored_429_prose_does_not_trip",
			callErr:      errors.New("navigation failed while page text said 429 Too Many Requests"),
			wantRecorded: false,
		},
		{
			name:         "callErr_quoted_429_selector_text_does_not_trip",
			callErr:      errors.New("selector failed: text '429 Too Many Requests' not found"),
			wantRecorded: false,
		},
		{
			name:         "callErr_quoted_http_429_locator_text_does_not_trip",
			callErr:      errors.New("locator.click: waiting for getByText('HTTP 429') timed out"),
			wantRecorded: false,
		},
		{
			name:         "callErr_quoted_403_selector_text_does_not_trip",
			callErr:      errors.New(`selector failed: text "403 Forbidden" not found`),
			wantRecorded: false,
		},
		{
			name:         "callErr_embedded_unanchored_503_prose_does_not_trip",
			callErr:      errors.New("navigation failed while page text said 503 Service Unavailable"),
			wantRecorded: false,
		},
		{
			name:         "callErr_json_body_only_does_not_trip",
			callErr:      errors.New(`{"body":"HTTP 429 Too Many Requests\nRetry-After: 86400","code":"TIMEOUT"}`),
			wantRecorded: false,
		},
		{
			name:         "callErr_wrapped_json_200_ignores_body_429",
			callErr:      errors.New(`relay error: {"status":200,"body":"HTTP 429 Too Many Requests\nRetry-After: 86400"}`),
			wantRecorded: false,
		},
		{
			name:           "callErr_plain_http_429",
			callErr:        errors.New("HTTP 429 Too Many Requests\nRetry-After: 45"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "callErr_wrapped_browser_navigate_http_429",
			callErr:        errors.New("browser_navigate: HTTP 429 Too Many Requests"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "callErr_wrapped_live_browser_http11_429_with_paren_retry_after",
			callErr:        errors.New("live browser failed: HTTP/1.1 429 Too Many Requests (Retry-After: 60)"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: time.Minute,
		},
		{
			name:           "callErr_wrapped_live_browser_http11_429_rejects_plus_paren_retry_after",
			callErr:        errors.New("live browser failed: HTTP/1.1 429 Too Many Requests (Retry-After: +60)"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "callErr_error_prefix_http_429",
			callErr:        errors.New("Error: HTTP 429 Too Many Requests"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "callErr_uppercase_transport_code_prefix_http_429",
			callErr:        errors.New("BROWSER_ERROR: HTTP 429 Too Many Requests"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "callErr_native_browser_call_failed_http_429",
			callErr:        errors.New("native browser call failed: HTTP 429 Too Many Requests\nRetry-After: 45"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "callErr_multilevel_go_error_unwrap_http_429",
			callErr:        fmt.Errorf("outer: %w", fmt.Errorf("wrapper: %w", errors.New("HTTP 429 Too Many Requests"))),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "callErr_multilevel_go_error_unwrap_inherits_outer_retry_after",
			callErr:        fmt.Errorf("outer (Retry-After: 60): %w", fmt.Errorf("wrapper: %w", errors.New("HTTP 429 Too Many Requests"))),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: time.Minute,
		},
		{
			name:           "callErr_joined_go_error_unwrap_http_503",
			callErr:        errors.Join(errors.New("cleanup failed"), errors.New("HTTP 503 Service Unavailable\nRetry-After: 10")),
			wantRecorded:   true,
			wantStatus:     503,
			wantRetryAfter: 10 * time.Second,
		},
		{
			name:           "callErr_typed_http_status_code_429_non_comparable",
			callErr:        fmt.Errorf("outer: %w", stubTypedHTTPStatusError{code: 429, msg: "rate limited\nRetry-After: 35", tags: []string{"browser"}}),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 35 * time.Second,
		},
		{
			name:           "callErr_typed_status_code_503",
			callErr:        fmt.Errorf("outer: %w", stubTypedStatusCodeError{code: 503, msg: "temporarily unavailable\nRetry-After: 8"}),
			wantRecorded:   true,
			wantStatus:     503,
			wantRetryAfter: 8 * time.Second,
		},
		{
			name:           "callErr_wrapped_possessive_apostrophe_http_429",
			callErr:        fmt.Errorf("the user's Chrome failed: %w", errors.New("HTTP 429 Too Many Requests (Retry-After: 45)")),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "callErr_http2_429",
			callErr:        errors.New("request rejected: HTTP/2 429\nRetry-After: 30"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 30 * time.Second,
		},
		{
			name:           "callErr_browser_navigate_status_equals_429",
			callErr:        errors.New("browser_navigate: status=429"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "callErr_status_429_variants",
			callErr:        errors.New("browser navigation failed: status_code=429\nRetry-After: 172800"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: maxBrowserRetryAfter,
		},
		{
			name:           "callErr_statusCode_429",
			callErr:        errors.New("http request rejected: statusCode: 429\nRetry-After: 25"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 25 * time.Second,
		},
		{
			name:           "callErr_status_space_429",
			callErr:        errors.New("browser_navigate: status 429\nRetry-After: 12"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 12 * time.Second,
		},
		{
			name:           "callErr_keyval_metadata_status_429_with_semicolon_retry_after",
			callErr:        errors.New("browser_tabs: method=GET status=429; Retry-After: 30"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 30 * time.Second,
		},
		{
			name:           "callErr_prefixed_429_too_many_requests",
			callErr:        errors.New("browser_click: 429 Too Many Requests\nRetry-After: 40"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 40 * time.Second,
		},
		{
			name:           "callErr_bare_line_429_too_many_requests",
			callErr:        errors.New("429 Too Many Requests\nRetry-After: 15"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 15 * time.Second,
		},
		{
			name:           "callErr_json_structured_429",
			callErr:        errors.New(`{"status":429,"headers":{"Retry-After":45}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "callErr_wrapped_json_structured_429",
			callErr:        errors.New(`relay error: {"status":429,"headers":{"Retry-After":45}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "callErr_json_error_string_429",
			callErr:        errors.New(`{"error":"HTTP 429 Too Many Requests\nRetry-After: 20"}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 20 * time.Second,
		},
		{
			name:         "callErr_json_structured_200_ignores_body_429",
			callErr:      errors.New(`{"status":200,"body":"HTTP 429 Too Many Requests\nRetry-After: 86400"}`),
			wantRecorded: false,
		},
		{
			name:           "callErr_http_503",
			callErr:        errors.New("HTTP 503 Service Unavailable\nRetry-After: 2"),
			wantRecorded:   true,
			wantStatus:     503,
			wantRetryAfter: 2 * time.Second,
		},
		{
			name:           "callErr_http_502_bad_gateway",
			callErr:        errors.New("browser_navigate: HTTP/1.1 502 Bad Gateway"),
			wantRecorded:   true,
			wantStatus:     502,
			wantRetryAfter: 0,
		},
		{
			name:           "callErr_http_403",
			callErr:        errors.New("HTTP 403 Forbidden"),
			wantRecorded:   true,
			wantStatus:     403,
			wantRetryAfter: 0,
		},
		{
			name:         "callErr_non_http_does_not_record_200_or_trip",
			callErr:      context.DeadlineExceeded,
			wantRecorded: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			breaker := &stubOutboundBreaker{allow: true}
			m := &Manager{}
			m.SetOutboundBreaker(breaker)
			op := &operation{manager: m}

			op.observeOutboundBrowserOutcome("https://api.example.com/resource", tc.result, tc.callErr)
			if !tc.wantRecorded {
				if len(breaker.statuses) != 0 {
					t.Fatalf("expected no breaker outcome recorded, got status=%v retryAfter=%v", breaker.statuses, breaker.retryAfter)
				}
				return
			}
			if len(breaker.statuses) != 1 || breaker.statuses[0] != tc.wantStatus || breaker.retryAfter[0] != tc.wantRetryAfter {
				t.Fatalf("recorded status=%v retryAfter=%v, want [%d] [%s]", breaker.statuses, breaker.retryAfter, tc.wantStatus, tc.wantRetryAfter)
			}
		})
	}
}

func TestBrowserOutboundBreakerRejectsUnregisteredPrefixWildcards(t *testing.T) {
	probes := []string{
		"browser_title: HTTP 429 Too Many Requests (Retry-After: 86400)",
		"mcp_text: HTTP 429 Too Many Requests (Retry-After: 86400)",
		"HTTP_BODY: HTTP 429 Too Many Requests (Retry-After: 86400)",
		"browser title check failed: HTTP 429 Too Many Requests (Retry-After: 86400)",
		"browser_open: HTTP 429 Too Many Requests (Retry-After: 86400)",
	}
	target := "https://docs.example.com/status"
	for _, probe := range probes {
		t.Run(probe[:strings.IndexByte(probe, ':')], func(t *testing.T) {
			gate := autoreview.NewGate(autoreview.GateOptions{StateDir: t.TempDir()})
			m := &Manager{}
			m.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
			op := &operation{manager: m}

			op.observeOutboundBrowserOutcome(target, nil, errors.New(probe))
			mcpErr, err := json.Marshal(map[string]any{
				"isError": true,
				"content": []map[string]string{{"type": "text", "text": "### Error\n" + probe}},
			})
			if err != nil {
				t.Fatal(err)
			}
			op.observeOutboundBrowserOutcome(target, mcpErr, nil)

			if alerts := gate.Status(context.Background()).CircuitBreakerAlerts; len(alerts) != 0 {
				t.Fatalf("unregistered prefix %q tripped breaker alerts=%+v", probe, alerts)
			}
			if check := gate.CheckOutbound(target, false); !check.Allowed {
				t.Fatalf("unregistered prefix %q blocked outbound check: %+v", probe, check)
			}
		})
	}
}

func TestBrowserOutboundBreakerConcurrentObserveAndSwap(t *testing.T) {
	gate := autoreview.NewGate(autoreview.GateOptions{StateDir: t.TempDir()})
	m := &Manager{}
	m.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
	op := &operation{manager: m}

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for j := range 25 {
				if j%5 == 0 {
					m.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
				}
				_, _ = op.checkOutboundBreaker("browser_snapshot", json.RawMessage(`{"url":"https://docs.example.com/429"}`), "")
				if worker%2 == 0 {
					op.observeOutboundBrowserOutcome(
						"https://docs.example.com/429",
						json.RawMessage(`{"structuredContent":{"status":429,"headers":{"Retry-After":"86400"}}}`),
						nil,
					)
				} else {
					op.observeOutboundBrowserOutcome(
						"https://docs.example.com/429",
						nil,
						errors.New("navigation failed while page text said Too Many Requests"),
					)
				}
			}
		}(i)
	}
	wg.Wait()

	if alerts := gate.Status(context.Background()).CircuitBreakerAlerts; len(alerts) != 0 {
		t.Fatalf("concurrent benign outcomes falsely tripped outbound breaker: %+v", alerts)
	}
}

func TestParseRetryAfterValueEnforcesUnsignedDelaySeconds(t *testing.T) {
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		input string
		want  time.Duration
	}{
		{input: "0", want: 0},
		{input: "0000000000000000000000000000", want: 0},
		{input: "60", want: time.Minute},
		{input: "  60  ", want: time.Minute},
		{input: `"60"`, want: time.Minute},
		{input: "86400", want: maxBrowserRetryAfter},
		{input: "172800", want: maxBrowserRetryAfter},
		{input: "99999999999999999999", want: maxBrowserRetryAfter},
		{input: "+60", want: 0},
		{input: "+0", want: 0},
		{input: "+99999999999999999999", want: 0},
		{input: `"+60"`, want: 0},
		{input: "-60", want: 0},
		{input: "-1", want: 0},
		{input: "-99999999999999999999", want: 0},
		{input: ",60", want: 0},
		{input: "60.5", want: 0},
		{input: "1e2", want: 0},
		{input: "60s", want: 0},
		{input: "\u0666\u0660", want: 0},
		{input: "", want: 0},
		{input: "   ", want: 0},
		{input: "not-a-date", want: 0},
		{input: "Wed, 30 Dec 2026 12:01:00 GMT", want: time.Minute},
		{input: "Wednesday, 30-Dec-26 12:01:00 GMT", want: time.Minute},
		{input: "Wed Dec 30 12:01:00 2026", want: time.Minute},
		{input: "Wed, 30 Dec 2026 11:59:00 GMT", want: 0},
		{input: "Fri, 01 Jan 2027 12:00:00 GMT", want: maxBrowserRetryAfter},
	}
	for _, tc := range cases {
		if got := parseRetryAfterValue(tc.input, now); got != tc.want {
			t.Errorf("parseRetryAfterValue(%q) = %s, want %s", tc.input, got, tc.want)
		}
	}
}
