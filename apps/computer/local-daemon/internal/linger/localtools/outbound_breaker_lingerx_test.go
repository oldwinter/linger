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

	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"status":429,"headers":{"Retry-After":"45"}}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"status":403}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"status":503,"headers":{"Retry-After":2}}`), nil)
	op.observeOutboundBrowserOutcome("https://resy.com/cities/ny", json.RawMessage(`{"text":"ok"}`), nil)
	if len(breaker.statuses) != 4 || breaker.statuses[0] != 429 || breaker.statuses[1] != 403 || breaker.statuses[2] != 503 || breaker.statuses[3] != 200 {
		t.Fatalf("unexpected recorded statuses: %v", breaker.statuses)
	}
	if len(breaker.retryAfter) != 4 || breaker.retryAfter[0] != 45*time.Second || breaker.retryAfter[2] != 2*time.Second || breaker.retryAfter[3] != 0 {
		t.Fatalf("retry-after was not forwarded: %v", breaker.retryAfter)
	}
}

func TestBrowserOutboundBreakerForwardsRetryAfterIntoGateStatus(t *testing.T) {
	t.Run("structured_http_429_result", func(t *testing.T) {
		gate := autoreview.NewGate(autoreview.GateOptions{StateDir: t.TempDir()})
		manager := &Manager{}
		manager.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
		op := &operation{manager: manager}

		op.observeOutboundBrowserOutcome(
			"https://api.northstar.example/docs",
			json.RawMessage(`{"status":429,"headers":{"Retry-After":"45"}}`),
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

func TestBrowserOutboundBreakerIgnoresBenignWebpageProse(t *testing.T) {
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
			name:   "explicit_isError_false_with_429_prose_and_error_field",
			result: json.RawMessage(`{"isError":false,"error":"HTTP 429 Too Many Requests\nRetry-After: 86400","content":[{"type":"text","text":"HTTP 429 Too Many Requests\nRetry-After: 86400"}]}`),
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
				t.Fatalf("benign webpage prose recorded status=%v retryAfter=%v, want [200] [0s]", breaker.statuses, breaker.retryAfter)
			}

			gateManager := &Manager{}
			gateManager.SetOutboundBreaker(gateOutboundBreaker{gate: gate})
			gateOp := &operation{manager: gateManager}
			gateOp.observeOutboundBrowserOutcome("https://docs.example.com/http/429", tc.result, nil)
			if alerts := gate.Status(context.Background()).CircuitBreakerAlerts; len(alerts) != 0 {
				t.Fatalf("benign webpage prose falsely tripped outbound breaker: %+v", alerts)
			}
		})
	}
}

func TestBrowserOutboundBreakerStructuredAndErrorOutcomes(t *testing.T) {
	cases := []struct {
		name           string
		result         json.RawMessage
		callErr        error
		wantRecorded   bool
		wantStatus     int
		wantRetryAfter time.Duration
	}{
		{
			name:           "structured_top_level_429_with_header_string",
			result:         json.RawMessage(`{"status":429,"headers":{"Retry-After":"45"}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "structured_statusCode_429_with_retryAfter_int_and_cap",
			result:         json.RawMessage(`{"statusCode":429,"retryAfter":172800}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: maxBrowserRetryAfter,
		},
		{
			name:           "structured_status_429_ignores_body_retry_after_prose",
			result:         json.RawMessage(`{"status":429,"body":"Retry-After: 86400","text":"Retry-After: 86400"}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "structured_429_rejects_leading_plus_retry_after",
			result:         json.RawMessage(`{"status":429,"headers":{"Retry-After":"+86400"}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 0,
		},
		{
			name:           "structured_429_header_slice_lowercase_key",
			result:         json.RawMessage(`{"http_status":"429","response_headers":{"retry-after":["30"]}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 30 * time.Second,
		},
		{
			name:           "structured_content_nested_429",
			result:         json.RawMessage(`{"isError":true,"structuredContent":{"status_code":429,"headers":{"Retry-After":"60"}},"content":[{"type":"text","text":"rate limited"}]}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: time.Minute,
		},
		{
			name:           "meta_nested_503_with_retry_after",
			result:         json.RawMessage(`{"_meta":{"httpStatus":503,"retry_after":"15"}}`),
			wantRecorded:   true,
			wantStatus:     503,
			wantRetryAfter: 15 * time.Second,
		},
		{
			name:           "response_nested_403_ignores_retry_after",
			result:         json.RawMessage(`{"response":{"status":403,"headers":{"Retry-After":"60"}}}`),
			wantRecorded:   true,
			wantStatus:     403,
			wantRetryAfter: 0,
		},
		{
			name:           "error_object_nested_401",
			result:         json.RawMessage(`{"error":{"status":401}}`),
			wantRecorded:   true,
			wantStatus:     401,
			wantRetryAfter: 0,
		},
		{
			name:           "mcp_isError_true_http_429_content",
			result:         json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"### Error\nHTTP 429 Too Many Requests\nRetry-After: 45\n### Page\n- Page Title: Docs"}]}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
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
			name:           "error_object_message_429",
			result:         json.RawMessage(`{"error":{"message":"HTTP 429 Too Many Requests\nRetry-After: 35"}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 35 * time.Second,
		},
		{
			name:           "top_level_error_string_429",
			result:         json.RawMessage(`{"error":"HTTP/1.1 429 Too Many Requests\nRetry-After: 20"}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 20 * time.Second,
		},
		{
			name:           "callErr_plain_http_429",
			callErr:        errors.New("HTTP 429 Too Many Requests\nRetry-After: 45"),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
		},
		{
			name:           "callErr_json_structured_429",
			callErr:        errors.New(`{"status":429,"headers":{"Retry-After":45}}`),
			wantRecorded:   true,
			wantStatus:     429,
			wantRetryAfter: 45 * time.Second,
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
