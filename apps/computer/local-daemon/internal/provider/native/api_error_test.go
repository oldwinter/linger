package native

import (
	"encoding/json"
	"testing"
	"time"
)

func TestParseStructuredAPIErrorVariants(t *testing.T) {
	t.Parallel()
	statusEqual := func(a, b *int) bool {
		if a == nil || b == nil {
			return a == b
		}
		return *a == *b
	}
	tests := []struct {
		name string
		raw  string
		want StructuredAPIError
		ok   bool
	}{
		{
			name: "llama top-level string code",
			raw:  `400 {"type":"exceed_context_size_error","code":"400","message":"request (20000 tokens) exceeds the available context size (16384 tokens)"}`,
			want: StructuredAPIError{
				Code:       "400",
				Type:       "exceed_context_size_error",
				Message:    "request (20000 tokens) exceeds the available context size (16384 tokens)",
				StatusCode: intPointer(400),
			},
			ok: true,
		},
		{
			name: "llama top-level numeric code",
			raw:  `POST http://127.0.0.1:8080/v1/chat/completions: 400 {"type":"exceed_context_size_error","code":400,"message":"too many tokens"}`,
			want: StructuredAPIError{
				Code:    "400",
				Type:    "exceed_context_size_error",
				Message: "too many tokens",
			},
			ok: true,
		},
		{
			name: "llama top-level type only",
			raw:  `{"type":"exceed_context_size_error"}`,
			want: StructuredAPIError{
				Type: "exceed_context_size_error",
			},
			ok: true,
		},
		{
			name: "openai nested error object",
			raw:  `{"error":{"code":"context_length_exceeded","type":"invalid_request_error","message":"maximum context length exceeded"}}`,
			want: StructuredAPIError{
				Code:    "context_length_exceeded",
				Type:    "invalid_request_error",
				Message: "maximum context length exceeded",
			},
			ok: true,
		},
		{
			name: "nested numeric code",
			raw:  `{"error":{"code":429,"type":"rate_limit_exceeded","message":"slow down"}}`,
			want: StructuredAPIError{
				Code:    "429",
				Type:    "rate_limit_exceeded",
				Message: "slow down",
			},
			ok: true,
		},
		{
			name: "outer wrapper keeps nested error",
			raw:  `{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"unsupported model","code":"model_not_found"}}`,
			want: StructuredAPIError{
				Code:    "model_not_found",
				Type:    "invalid_request_error",
				Message: "unsupported model",
			},
			ok: true,
		},
		{
			name: "ignores non-string non-number code",
			raw:  `{"code":true,"message":"plain"}`,
			ok:   false,
		},
		{
			name: "ignores message-only json",
			raw:  `{"error":{"message":"something failed"}}`,
			ok:   false,
		},
		{
			name: "plain text",
			raw:  "Request was aborted",
			ok:   false,
		},
		{
			name: "prose with leading number does not parse as HTTP status",
			raw:  "500 tokens exceeded",
			ok:   false,
		},
		{
			name: "bodyless 429 status code",
			raw:  "429 status code (no body)",
			want: StructuredAPIError{StatusCode: intPointer(429)},
			ok:   true,
		},
		{
			name: "429 insufficient_quota json",
			raw:  `429: {"type":"insufficient_quota","message":"quota exceeded"}`,
			want: StructuredAPIError{
				Type:       "insufficient_quota",
				Message:    "quota exceeded",
				StatusCode: intPointer(429),
			},
			ok: true,
		},
		{
			name: "provider wrapper 429 without body",
			raw:  "OpenAI API error (429): 429 status code (no body)",
			want: StructuredAPIError{StatusCode: intPointer(429)},
			ok:   true,
		},
		{
			name: "503 prefix without json",
			raw:  "503: service unavailable",
			want: StructuredAPIError{StatusCode: intPointer(503)},
			ok:   true,
		},
		{
			name: "503 prefix with message-only json",
			raw:  `503 {"error":{"message":"upstream busy"}}`,
			want: StructuredAPIError{StatusCode: intPointer(503)},
			ok:   true,
		},
		{
			name: "bodyless 400 status code",
			raw:  "400 status code (no body)",
			want: StructuredAPIError{StatusCode: intPointer(400)},
			ok:   true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ParseStructuredAPIError(tc.raw)
			if ok != tc.ok || got.Code != tc.want.Code || got.Type != tc.want.Type ||
				got.Message != tc.want.Message || !statusEqual(got.StatusCode, tc.want.StatusCode) {
				t.Fatalf("ParseStructuredAPIError(%q) = (%+v, %v), want (%+v, %v)", tc.raw, got, ok, tc.want, tc.ok)
			}
		})
	}
}

func TestClassifyStructuredAPIErrorMappings(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name     string
		apiErr   StructuredAPIError
		wantCode string
		wantDiag string
	}{
		{"exceed_context_size_error", StructuredAPIError{Code: "400", Type: "exceed_context_size_error"}, "context_too_long", "contextWindowExceeded"},
		{"context_length_exceeded", StructuredAPIError{Code: "context_length_exceeded"}, "context_too_long", "contextWindowExceeded"},
		{"context_window_exceeded", StructuredAPIError{Code: "context_window_exceeded"}, "context_too_long", "contextWindowExceeded"},
		{"contextWindowExceeded", StructuredAPIError{Type: "contextWindowExceeded"}, "context_too_long", "contextWindowExceeded"},
		{"prompt_too_long", StructuredAPIError{Code: "prompt_too_long"}, "context_too_long", "contextWindowExceeded"},
		{"invalid_api_key", StructuredAPIError{Code: "invalid_api_key"}, "authentication_required", ""},
		{"authentication_error", StructuredAPIError{Type: "authentication_error"}, "authentication_required", ""},
		{"authentication_failed", StructuredAPIError{Code: "authentication_failed"}, "authentication_required", ""},
		{"unauthorized", StructuredAPIError{Type: "unauthorized"}, "authentication_required", ""},
		{"UNAUTHENTICATED", StructuredAPIError{Type: "UNAUTHENTICATED"}, "authentication_required", ""},
		{"PERMISSION_DENIED", StructuredAPIError{Code: "PERMISSION_DENIED"}, "authentication_required", ""},
		{"rate_limit_exceeded", StructuredAPIError{Code: "rate_limit_exceeded"}, "rate_limited", ""},
		{"rate_limit", StructuredAPIError{Code: "rate_limit"}, "rate_limited", ""},
		{"rate_limit_error", StructuredAPIError{Type: "rate_limit_error"}, "rate_limited", ""},
		{"too_many_requests", StructuredAPIError{Type: "too_many_requests"}, "rate_limited", ""},
		{"RESOURCE_EXHAUSTED", StructuredAPIError{Type: "RESOURCE_EXHAUSTED"}, "rate_limited", ""},
		{"model_not_found", StructuredAPIError{Code: "model_not_found"}, "model_unavailable", ""},
		{"server_error", StructuredAPIError{Code: "server_error"}, "model_service_error", ""},
		{"overloaded_error", StructuredAPIError{Type: "overloaded_error"}, "model_service_error", ""},
		{"service_unavailable", StructuredAPIError{Code: "service_unavailable"}, "model_service_error", ""},
		{"unavailable_error", StructuredAPIError{Type: "unavailable_error"}, "model_service_error", ""},
		{"model_not_loaded", StructuredAPIError{Code: "model_not_loaded"}, "model_service_error", ""},
		{"UNAVAILABLE", StructuredAPIError{Type: "UNAVAILABLE"}, "model_service_error", ""},
		{"INTERNAL", StructuredAPIError{Code: "INTERNAL"}, "model_service_error", ""},
		{"provider_transport_failure", StructuredAPIError{Code: "provider_transport_failure"}, "network_error", "provider_transport_failure"},
		{"ECONNRESET", StructuredAPIError{Code: "ECONNRESET"}, "network_error", "ECONNRESET"},
		{"ECONNREFUSED", StructuredAPIError{Code: "ECONNREFUSED"}, "network_error", "ECONNREFUSED"},
		{"ETIMEDOUT", StructuredAPIError{Code: "ETIMEDOUT"}, "network_error", "ETIMEDOUT"},
		{"ENOTFOUND", StructuredAPIError{Code: "ENOTFOUND"}, "network_error", "ENOTFOUND"},
		{"EAI_AGAIN", StructuredAPIError{Code: "EAI_AGAIN"}, "network_error", "EAI_AGAIN"},
		{"EPIPE", StructuredAPIError{Code: "EPIPE"}, "network_error", "EPIPE"},
		{"EHOSTUNREACH", StructuredAPIError{Code: "EHOSTUNREACH"}, "network_error", "EHOSTUNREACH"},
		{"ENETUNREACH", StructuredAPIError{Code: "ENETUNREACH"}, "network_error", "ENETUNREACH"},
		{"UND_ERR_CONNECT_TIMEOUT", StructuredAPIError{Code: "UND_ERR_CONNECT_TIMEOUT"}, "network_error", "UND_ERR_CONNECT_TIMEOUT"},
		{"UND_ERR_SOCKET", StructuredAPIError{Code: "UND_ERR_SOCKET"}, "network_error", "UND_ERR_SOCKET"},
		{"UND_ERR_HEADERS_TIMEOUT", StructuredAPIError{Code: "UND_ERR_HEADERS_TIMEOUT"}, "network_error", "UND_ERR_HEADERS_TIMEOUT"},
		{"UND_ERR_BODY_TIMEOUT", StructuredAPIError{Code: "UND_ERR_BODY_TIMEOUT"}, "network_error", "UND_ERR_BODY_TIMEOUT"},
		{"transport_token_in_type", StructuredAPIError{Type: "ECONNRESET"}, "network_error", "ECONNRESET"},
		{"unclassified generic error", StructuredAPIError{Type: "invalid_request_error"}, "", ""},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			code, diag := ClassifyStructuredAPIError(tc.apiErr)
			if code != tc.wantCode || diag.Code != tc.wantDiag {
				t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want (%q, %q)", tc.apiErr, code, diag, tc.wantCode, tc.wantDiag)
			}
		})
	}

	t.Run("anthropic_nested_http_429_envelope", func(t *testing.T) {
		raw := `{"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`
		apiErr, ok := ParseStructuredAPIError(raw)
		if !ok {
			t.Fatalf("ParseStructuredAPIError(%q) failed", raw)
		}
		code, diag := ClassifyStructuredAPIError(apiErr)
		if code != "rate_limited" || !diag.empty() {
			t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want rate_limited", apiErr, code, diag)
		}
	})

	t.Run("http_status_without_error_token_preserves_status", func(t *testing.T) {
		for _, tc := range []struct {
			raw        string
			wantStatus int
		}{
			{"401 status code (no body)", 401},
			{"403: forbidden", 403},
			{"429 status code (no body)", 429},
			{`429: {"type":"insufficient_quota","message":"quota exceeded"}`, 429},
			{"OpenAI API error (429): 429 status code (no body)", 429},
			{"503: service unavailable", 503},
			{`503 {"error":{"message":"upstream busy"}}`, 503},
			{"400 status code (no body)", 400},
		} {
			t.Run(tc.raw, func(t *testing.T) {
				apiErr, ok := ParseStructuredAPIError(tc.raw)
				if !ok {
					t.Fatalf("ParseStructuredAPIError(%q) = false", tc.raw)
				}
				code, diag := ClassifyStructuredAPIError(apiErr)
				if code != "" || diag.StatusCode == nil || *diag.StatusCode != tc.wantStatus {
					t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want code=%q status=%d", apiErr, code, diag, "", tc.wantStatus)
				}
			})
		}
	})

	t.Run("transport_token_with_http_status_does_not_classify_as_network_error", func(t *testing.T) {
		code, diag := ClassifyStructuredAPIError(StructuredAPIError{
			Code:       "ECONNRESET",
			StatusCode: intPointer(502),
		})
		if code != "" || diag.Code != "" || diag.StatusCode == nil || *diag.StatusCode != 502 {
			t.Fatalf("ClassifyStructuredAPIError = (%q, %+v), want empty code with status 502", code, diag)
		}
	})

	t.Run("http_413_preserved_on_outer_and_multi_field_error_payloads", func(t *testing.T) {
		for _, raw := range []string{
			`{"status":413,"error":{"type":"invalid_request_error","message":"Payload too large"}}`,
			`{"status":500,"statusCode":413,"error":{"type":"invalid_request_error","message":"Payload too large"}}`,
			`{"error":{"status":500,"statusCode":413,"type":"invalid_request_error","message":"Payload too large"}}`,
			`{"status":500,"statusCode":413}`,
			`{"status":500,"statusCode":413,"type":"invalid_request_error"}`,
			`500: {"status":413}`,
			`500: {"status":413,"error":{"type":"invalid_request_error","message":"Payload too large"}}`,
			`500: {"error":{"status":413,"type":"invalid_request_error","message":"Payload too large"}}`,
			`413: {"error":{"status":500,"message":"Payload too large"}}`,
		} {
			apiErr, ok := ParseStructuredAPIError(raw)
			if !ok {
				t.Fatalf("ParseStructuredAPIError(%q) = false", raw)
			}
			code, diag := ClassifyStructuredAPIError(apiErr)
			if code != "context_too_long" || diag.StatusCode == nil || *diag.StatusCode != 413 {
				t.Fatalf("ClassifyStructuredAPIError(%q -> %+v) = (%q, %+v), want context_too_long with status 413", raw, apiErr, code, diag)
			}
		}
		decoded, ok := decodeAPIErrorData(json.RawMessage(`{"status":413,"error":{"status":500,"type":"invalid_request_error","message":"Payload too large"}}`))
		if !ok || decoded.StatusCode == nil || *decoded.StatusCode != 413 {
			t.Fatalf("decodeAPIErrorData mixed 413/500 = (%+v, %v), want status 413", decoded, ok)
		}
	})
}

func TestDecodeAPIErrorData(t *testing.T) {
	t.Parallel()
	statusEqual := func(a, b *int) bool {
		if a == nil || b == nil {
			return a == b
		}
		return *a == *b
	}
	tests := []struct {
		name            string
		raw             string
		want            StructuredAPIError
		ok              bool
		wantFailureCode string
		wantDiagCode    string
	}{
		{
			name: "google_canonical_nested_429_resource_exhausted",
			raw:  `{"error":{"code":429,"message":"quota exceeded","status":"RESOURCE_EXHAUSTED"}}`,
			want: StructuredAPIError{
				Code:       "429",
				Type:       "RESOURCE_EXHAUSTED",
				Message:    "quota exceeded",
				StatusCode: intPointer(429),
			},
			ok:              true,
			wantFailureCode: "rate_limited",
		},
		{
			name: "google_canonical_grpc_code_8_omits_http_status",
			raw:  `{"error":{"code":8,"status":"RESOURCE_EXHAUSTED"}}`,
			want: StructuredAPIError{
				Code: "8",
				Type: "RESOURCE_EXHAUSTED",
			},
			ok:              true,
			wantFailureCode: "rate_limited",
		},
		{
			name: "google_canonical_top_level_503",
			raw:  `{"code":503,"status":"UNAVAILABLE"}`,
			want: StructuredAPIError{
				Code:       "503",
				Type:       "UNAVAILABLE",
				StatusCode: intPointer(503),
			},
			ok:              true,
			wantFailureCode: "model_service_error",
		},
		{
			name: "nested_rate_limit_exceeded",
			raw:  `{"error":{"code":"rate_limit_exceeded"}}`,
			want: StructuredAPIError{
				Code: "rate_limit_exceeded",
			},
			ok:              true,
			wantFailureCode: "rate_limited",
		},
		{
			name: "nested_snake_http_status_and_error_code",
			raw:  `{"error":{"http_status_code":503,"error_code":"UNAVAILABLE"}}`,
			want: StructuredAPIError{
				Code:       "UNAVAILABLE",
				StatusCode: intPointer(503),
			},
			ok:              true,
			wantFailureCode: "model_service_error",
		},
		{
			name: "nested_prefers_nested_fields_over_top_level",
			raw:  `{"statusCode":403,"code":"top_code","error":{"status":500,"reason":"PERMISSION_DENIED"}}`,
			want: StructuredAPIError{
				Code:       "PERMISSION_DENIED",
				StatusCode: intPointer(500),
			},
			ok:              true,
			wantFailureCode: "authentication_required",
		},
		{
			name: "nested_fills_missing_status_from_top_level",
			raw:  `{"statusCode":403,"error":{"reason":"PERMISSION_DENIED"}}`,
			want: StructuredAPIError{
				Code:       "PERMISSION_DENIED",
				StatusCode: intPointer(403),
			},
			ok:              true,
			wantFailureCode: "authentication_required",
		},
		{
			name: "status_only_object_succeeds",
			raw:  `{"httpStatusCode":429,"message":"slow down"}`,
			want: StructuredAPIError{
				StatusCode: intPointer(429),
				Message:    "",
			},
			ok: true,
		},
		{
			name: "message_only_object_returns_false",
			raw:  `{"message":"HTTP 429 RESOURCE_EXHAUSTED"}`,
			ok:   false,
		},
		{
			name: "non_object_returns_false",
			raw:  `"429 RESOURCE_EXHAUSTED"`,
			ok:   false,
		},
		{
			name: "prose_string_status_and_bad_code_classify_empty",
			raw:  `{"message":"HTTP 503 UNAVAILABLE","status":"429","code":"bad code"}`,
			want: StructuredAPIError{
				Code:    "bad code",
				Type:    "429",
				Message: "HTTP 503 UNAVAILABLE",
			},
			ok: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := decodeAPIErrorData(json.RawMessage(tc.raw))
			if ok != tc.ok {
				t.Fatalf("decodeAPIErrorData(%s) ok=%v, want %v (got=%+v)", tc.raw, ok, tc.ok, got)
			}
			if !ok {
				return
			}
			if got.Code != tc.want.Code || got.Type != tc.want.Type || !statusEqual(got.StatusCode, tc.want.StatusCode) {
				t.Fatalf("decodeAPIErrorData(%s) = %+v, want %+v", tc.raw, got, tc.want)
			}
			failureCode, diag := ClassifyStructuredAPIError(got)
			if failureCode != tc.wantFailureCode || diag.Code != tc.wantDiagCode || !statusEqual(diag.StatusCode, tc.want.StatusCode) {
				t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want (%q, code=%q status=%v)", got, failureCode, diag, tc.wantFailureCode, tc.wantDiagCode, tc.want.StatusCode)
			}
		})
	}
}

func TestOMLXHTTP503MetalOOMRawPiEventsAndClassification(t *testing.T) {
	t.Parallel()

	t.Run("positive_503_allowlisted_metal_oom_shapes", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name     string
			raw      string
			wantCode string
		}{
			{
				name:     "nested_error_code_metal_oom",
				raw:      `503 {"error":{"code":"metal_oom","type":"out_of_memory","message":"Metal memory limit exceeded"}}`,
				wantCode: "metal_oom",
			},
			{
				name:     "nested_type_metal_oom_with_service_unavailable_code",
				raw:      `503 {"error":{"code":"service_unavailable","type":"metal_oom","message":"Metal OOM"}}`,
				wantCode: "metal_oom",
			},
			{
				name:     "string_error_metal_oom",
				raw:      `503 {"error":"metal_oom"}`,
				wantCode: "metal_oom",
			},
			{
				name:     "json_embedded_503_kv_cache_oom",
				raw:      `{"status":503,"error":{"code":"kv_cache_oom","message":"KV cache full"}}`,
				wantCode: "kv_cache_oom",
			},
			{
				name:     "provider_wrapped_503_omlx_metal_oom",
				raw:      `oMLX API error (503): {"code":"omlx_metal_oom","message":"pressure"}`,
				wantCode: "omlx_metal_oom",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				parsed, ok := ParseStructuredAPIError(tc.raw)
				if !ok {
					t.Fatalf("ParseStructuredAPIError(%q) = false", tc.raw)
				}
				failureCode, diag := ClassifyStructuredAPIError(parsed)
				if failureCode != "model_service_error" || diag.Code != tc.wantCode || diag.StatusCode == nil || *diag.StatusCode != 503 {
					t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want model_service_error + code=%q status=503", parsed, failureCode, diag, tc.wantCode)
				}
				retryDiag := retryDiagnostics(parsed)
				if retryDiag == nil || retryDiag.Code != tc.wantCode || retryDiag.StatusCode == nil || *retryDiag.StatusCode != 503 {
					t.Fatalf("retryDiagnostics(%+v) = %+v, want code=%q status=503", parsed, retryDiag, tc.wantCode)
				}
			})
		}
	})

	t.Run("negative_non_oom_503_and_non_503_oom_and_arbitrary_codes", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			raw         string
			wantFailure string
			wantDiag    string
			wantStatus  int
		}{
			{
				name:        "generic_503_service_unavailable_no_oom_code",
				raw:         `503 {"error":{"code":"service_unavailable","message":"Metal memory limit exceeded"}}`,
				wantFailure: "model_service_error",
				wantDiag:    "",
				wantStatus:  503,
			},
			{
				name:        "prose_only_503_never_classified_as_oom",
				raw:         `503 {"error":{"message":"Metal OOM out of memory"}}`,
				wantFailure: "",
				wantDiag:    "",
				wantStatus:  503,
			},
			{
				name:        "http_500_metal_oom_not_503",
				raw:         `500 {"error":{"code":"metal_oom","message":"crash"}}`,
				wantFailure: "",
				wantDiag:    "",
				wantStatus:  500,
			},
			{
				name:        "outer_http_500_beats_nested_503_metal_oom",
				raw:         `500 {"error":{"status":503,"code":"metal_oom","message":"nested spoofed 503"}}`,
				wantFailure: "",
				wantDiag:    "",
				wantStatus:  500,
			},
			{
				name:        "outer_http_413_beats_nested_503_metal_oom",
				raw:         `413 {"error":{"status":503,"code":"metal_oom","message":"payload too large"}}`,
				wantFailure: "context_too_long",
				wantDiag:    "contextWindowExceeded",
				wantStatus:  413,
			},
			{
				name:        "arbitrary_unallowlisted_code_never_leaked",
				raw:         `503 {"error":{"code":"secret_prompt_token_12345","message":"boom"}}`,
				wantFailure: "",
				wantDiag:    "",
				wantStatus:  503,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				parsed, ok := ParseStructuredAPIError(tc.raw)
				if !ok {
					t.Fatalf("ParseStructuredAPIError(%q) = false", tc.raw)
				}
				failureCode, diag := ClassifyStructuredAPIError(parsed)
				if failureCode != tc.wantFailure || diag.Code != tc.wantDiag || diag.StatusCode == nil || *diag.StatusCode != tc.wantStatus {
					t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want (%q, code=%q status=%d)", parsed, failureCode, diag, tc.wantFailure, tc.wantDiag, tc.wantStatus)
				}
			})
		}
	})

	t.Run("raw_pi_message_end_and_retry_events_preserve_503_metal_oom", func(t *testing.T) {
		t.Parallel()
		parseMsg := func(payload map[string]any) piWireMessage {
			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			var msg piWireMessage
			if err := json.Unmarshal(raw, &msg); err != nil {
				t.Fatal(err)
			}
			return msg
		}

		// 1. Raw message_end errorMessage carrying 503 metal_oom.
		turn := newTestPiTurn(t)
		msg := parseMsg(map[string]any{
			"role":         "assistant",
			"model":        "omlx/qwen3-8b:4bit",
			"stopReason":   "error",
			"errorMessage": `503 {"error":{"code":"metal_oom","type":"out_of_memory","message":"Metal memory limit exceeded"}}`,
		})
		turn.applyMessageEnd(msg, time.Unix(1_700_000_000, 0))
		outcome := turn.outcomeFor(time.Unix(1_700_000_000, 0), statusFailed, msg.ErrorMessage)
		if outcome.FailureCode != "model_service_error" || outcome.Diagnostics.Code != "metal_oom" ||
			outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 503 {
			t.Fatalf("raw message_end outcome = FailureCode=%q Diagnostics=%+v", outcome.FailureCode, outcome.Diagnostics)
		}

		// 2. Split: errorMessage carries {"error":{"code":"metal_oom"}} and diagnostics carries status=503.
		turnSplit := newTestPiTurn(t)
		msgSplit := parseMsg(map[string]any{
			"role":         "assistant",
			"model":        "omlx/qwen3-8b:4bit",
			"stopReason":   "error",
			"errorMessage": `{"error":{"code":"metal_oom"}}`,
			"diagnostics": []any{
				map[string]any{
					"type":    "provider_error",
					"details": map[string]any{"status": 503},
				},
			},
		})
		turnSplit.applyMessageEnd(msgSplit, time.Unix(1_700_000_000, 0))
		if turnSplit.failureCode != "model_service_error" || turnSplit.diagnostics.Code != "metal_oom" ||
			turnSplit.diagnostics.StatusCode == nil || *turnSplit.diagnostics.StatusCode != 503 {
			t.Fatalf("split message_end got failureCode=%q diag=%+v", turnSplit.failureCode, turnSplit.diagnostics)
		}

		// 3. Split: errorMessage carries generic 503 service_unavailable and diagnostics carries metal_oom.
		turnDiagCode := newTestPiTurn(t)
		msgDiagCode := parseMsg(map[string]any{
			"role":         "assistant",
			"model":        "omlx/qwen3-8b:4bit",
			"stopReason":   "error",
			"errorMessage": `503 {"error":{"code":"service_unavailable"}}`,
			"diagnostics": []any{
				map[string]any{
					"type":    "provider_error",
					"error":   map[string]any{"code": "metal_oom"},
					"details": map[string]any{"status": 503},
				},
			},
		})
		turnDiagCode.applyMessageEnd(msgDiagCode, time.Unix(1_700_000_000, 0))
		if turnDiagCode.failureCode != "model_service_error" || turnDiagCode.diagnostics.Code != "metal_oom" ||
			turnDiagCode.diagnostics.StatusCode == nil || *turnDiagCode.diagnostics.StatusCode != 503 {
			t.Fatalf("diagnostics-code merge got failureCode=%q diag=%+v", turnDiagCode.failureCode, turnDiagCode.diagnostics)
		}

		// 4. Negative raw message_end: generic 503 service_unavailable keeps Diagnostics.Code empty.
		turnGeneric := newTestPiTurn(t)
		msgGeneric := parseMsg(map[string]any{
			"role":         "assistant",
			"model":        "omlx/qwen3-8b:4bit",
			"stopReason":   "error",
			"errorMessage": `503 {"error":{"code":"service_unavailable","message":"starting up"}}`,
		})
		turnGeneric.applyMessageEnd(msgGeneric, time.Unix(1_700_000_000, 0))
		if turnGeneric.failureCode != "model_service_error" || turnGeneric.diagnostics.Code != "" ||
			turnGeneric.diagnostics.StatusCode == nil || *turnGeneric.diagnostics.StatusCode != 503 {
			t.Fatalf("generic 503 message_end got failureCode=%q diag=%+v", turnGeneric.failureCode, turnGeneric.diagnostics)
		}

		// 5. Raw auto_retry_start event preserves 503 metal_oom on EventRetry diagnostics.
		turnRetry := newTestPiTurn(t)
		retryRaw, _ := json.Marshal(map[string]any{
			"type":         "auto_retry_start",
			"errorMessage": `503 {"error":{"code":"metal_oom","type":"out_of_memory"}}`,
		})
		var retryFrame piEventFrame
		if err := json.Unmarshal(retryRaw, &retryFrame); err != nil {
			t.Fatal(err)
		}
		turnRetry.apply(retryFrame, time.Unix(1_700_000_000, 0))
		select {
		case ev := <-turnRetry.events:
			if ev.Kind != EventRetry || ev.Diagnostics == nil || ev.Diagnostics.Code != "metal_oom" ||
				ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 503 {
				t.Fatalf("auto_retry_start emitted unexpected event: %+v diag=%+v", ev, ev.Diagnostics)
			}
		default:
			t.Fatal("expected EventRetry from auto_retry_start")
		}

		// 6. noteFailure preserves 503 metal_oom on terminal error event.
		turnFail := newTestPiTurn(t)
		turnFail.noteFailure(`503 {"error":{"code":"metal_oom","message":"Metal memory limit"}}`)
		if turnFail.failureCode != "model_service_error" || turnFail.diagnostics.Code != "metal_oom" ||
			turnFail.diagnostics.StatusCode == nil || *turnFail.diagnostics.StatusCode != 503 {
			t.Fatalf("noteFailure got failureCode=%q diag=%+v", turnFail.failureCode, turnFail.diagnostics)
		}

		// 7. Conflicting outer JSON status 500 + nested 503 metal_oom MUST NOT promote.
		parsedOuter500, ok := ParseStructuredAPIError(`{"status":500,"error":{"status":503,"code":"metal_oom"}}`)
		if !ok {
			t.Fatal("ParseStructuredAPIError outer 500 JSON returned false")
		}
		fc500, diag500 := ClassifyStructuredAPIError(parsedOuter500)
		if fc500 == "model_service_error" || diag500.Code == "metal_oom" || (diag500.StatusCode != nil && *diag500.StatusCode == 503) {
			t.Fatalf("outer JSON status 500 must not promote nested 503 metal_oom: fc=%q diag=%+v", fc500, diag500)
		}
		decodedData500, ok := decodeAPIErrorData(json.RawMessage(`{"status":500,"error":{"status":503,"code":"metal_oom"}}`))
		if !ok || decodedData500.StatusCode == nil || *decodedData500.StatusCode != 500 {
			t.Fatalf("decodeAPIErrorData outer 500 + nested 503 = (%+v, %v), want status=500", decodedData500, ok)
		}
		if fcData, diagData := ClassifyStructuredAPIError(decodedData500); diagData.Code == "metal_oom" || fcData == "model_service_error" {
			t.Fatalf("decodeAPIErrorData outer 500 must not classify as metal_oom: fc=%q diag=%+v", fcData, diagData)
		}

		// 8. Outer 500 in errorMessage must not be overridden by a conflicting nested 503 diagnostic.
		turnConflict := newTestPiTurn(t)
		msgConflict := parseMsg(map[string]any{
			"role":         "assistant",
			"model":        "omlx/qwen3-8b:4bit",
			"stopReason":   "error",
			"errorMessage": `500 {"error":{"code":"metal_oom"}}`,
			"diagnostics": []any{
				map[string]any{
					"type":    "provider_error",
					"error":   map[string]any{"code": "metal_oom"},
					"details": map[string]any{"status": 503},
				},
			},
		})
		turnConflict.applyMessageEnd(msgConflict, time.Unix(1_700_000_000, 0))
		if turnConflict.diagnostics.Code == "metal_oom" || turnConflict.diagnostics.StatusCode == nil || *turnConflict.diagnostics.StatusCode != 500 {
			t.Fatalf("outer 500 message_end overridden by nested 503 diagnostic: fc=%q diag=%+v", turnConflict.failureCode, turnConflict.diagnostics)
		}

		// 9. R5 P2-3: JSON errorMessage with outer status=500 + nested status=503 metal_oom
		// COMBINED WITH simultaneous provider diagnostic status=503 MUST preserve explicit
		// status=500 and NEVER promote to model_service_error / metal_oom.
		for _, tc := range []struct {
			name        string
			errMsg      string
			diagnostics []any
			wantFailure string
		}{
			{
				name:   "json_outer_500_nested_503_oom_plus_status_only_503_diag",
				errMsg: `{"status":500,"error":{"status":503,"code":"metal_oom"}}`,
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"details": map[string]any{"status": 503},
					},
				},
				wantFailure: "",
			},
			{
				name:   "json_outer_500_nested_503_oom_plus_oom_503_diag",
				errMsg: `{"status":500,"error":{"status":503,"code":"metal_oom"}}`,
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"code": "metal_oom"},
						"details": map[string]any{"status": 503},
					},
				},
				wantFailure: "",
			},
			{
				name:   "json_outer_500_service_unavailable_plus_oom_503_diag",
				errMsg: `{"status":500,"error":{"code":"service_unavailable"}}`,
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"code": "metal_oom"},
						"details": map[string]any{"status": 503},
					},
				},
				wantFailure: "model_service_error",
			},
			{
				name:   "nested_503_oom_plus_conflicting_500_diag",
				errMsg: `{"error":{"status":503,"code":"metal_oom"}}`,
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"details": map[string]any{"status": 500},
					},
				},
				wantFailure: "",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				turnCombined := newTestPiTurn(t)
				msgCombined := parseMsg(map[string]any{
					"role":         "assistant",
					"model":        "omlx/qwen3-8b:4bit",
					"stopReason":   "error",
					"errorMessage": tc.errMsg,
					"diagnostics":  tc.diagnostics,
				})
				turnCombined.applyMessageEnd(msgCombined, time.Unix(1_700_000_000, 0))
				if turnCombined.failureCode != tc.wantFailure ||
					turnCombined.diagnostics.Code != "" ||
					turnCombined.diagnostics.StatusCode == nil ||
					*turnCombined.diagnostics.StatusCode != 500 {
					t.Fatalf("%s got failureCode=%q diag=%+v, want failureCode=%q code=\"\" status=500",
						tc.name, turnCombined.failureCode, turnCombined.diagnostics, tc.wantFailure)
				}
			})
		}

		// 10. R5 P2-3: auto_retry_start with explicit event.statusCode=500 + diagnostic 503 metal_oom
		// (and JSON outer 500 errorMessage + diagnostic 503) MUST preserve status=500 and NEVER promote.
		for _, tc := range []struct {
			name    string
			payload map[string]any
		}{
			{
				name: "retry_event_status_500_beats_diag_503_metal_oom",
				payload: map[string]any{
					"type":       "auto_retry_start",
					"statusCode": 500,
					"diagnostics": []any{
						map[string]any{
							"type":    "provider_error",
							"error":   map[string]any{"code": "metal_oom"},
							"details": map[string]any{"status": 503},
						},
					},
				},
			},
			{
				name: "retry_event_status_500_beats_errorMessage_503_metal_oom",
				payload: map[string]any{
					"type":         "auto_retry_start",
					"statusCode":   500,
					"errorMessage": `{"status":503,"error":{"code":"metal_oom"}}`,
				},
			},
			{
				name: "retry_json_outer_500_errorMessage_beats_diag_503",
				payload: map[string]any{
					"type":         "auto_retry_start",
					"errorMessage": `{"status":500,"error":{"status":503,"code":"metal_oom"}}`,
					"diagnostics": []any{
						map[string]any{
							"type":    "provider_error",
							"error":   map[string]any{"code": "metal_oom"},
							"details": map[string]any{"status": 503},
						},
					},
				},
			},
			{
				name: "r6_retry_structured_event_error_500_beats_diag_503_metal_oom",
				payload: map[string]any{
					"type":  "auto_retry_start",
					"error": map[string]any{"status": 500},
					"diagnostics": []any{
						map[string]any{
							"type":    "provider_error",
							"error":   map[string]any{"code": "metal_oom"},
							"details": map[string]any{"status": 503},
						},
					},
				},
			},
			{
				name: "r6_retry_code_only_diag_metal_oom_reads_errorMessage_500",
				payload: map[string]any{
					"type":         "auto_retry_start",
					"errorMessage": `500 {"error":{"code":"metal_oom"}}`,
					"diagnostics": []any{
						map[string]any{
							"type":  "provider_error",
							"error": map[string]any{"code": "metal_oom"},
						},
					},
				},
			},
			{
				name: "r6_retry_code_only_diag_metal_oom_with_statusCode_503_beaten_by_errorMessage_500",
				payload: map[string]any{
					"type":         "auto_retry_start",
					"statusCode":   503,
					"errorMessage": `{"status":500,"error":{"status":503,"code":"metal_oom"}}`,
					"diagnostics": []any{
						map[string]any{
							"type":  "provider_error",
							"error": map[string]any{"code": "metal_oom"},
						},
					},
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				turnR := newTestPiTurn(t)
				raw, err := json.Marshal(tc.payload)
				if err != nil {
					t.Fatal(err)
				}
				var frame piEventFrame
				if err := json.Unmarshal(raw, &frame); err != nil {
					t.Fatal(err)
				}
				turnR.apply(frame, time.Unix(1_700_000_000, 0))
				select {
				case ev := <-turnR.events:
					if ev.Kind != EventRetry || ev.Diagnostics == nil ||
						ev.Diagnostics.Code == "metal_oom" ||
						ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 500 {
						t.Fatalf("%s emitted unexpected retry event: %+v diag=%+v", tc.name, ev, ev.Diagnostics)
					}
				default:
					t.Fatalf("%s expected EventRetry", tc.name)
				}
			})
		}

		// 11. R6 P2-3: Genuine consistent 503 across code-only diagnostic + errorMessage
		// STILL classifies as 503 metal_oom, and nested 500 disagrees with outer 503.
		turnConsistent := newTestPiTurn(t)
		rawConsistent, _ := json.Marshal(map[string]any{
			"type":         "auto_retry_start",
			"errorMessage": `503 {"error":{"message":"Metal OOM"}}`,
			"diagnostics": []any{
				map[string]any{
					"type":  "provider_error",
					"error": map[string]any{"code": "metal_oom"},
				},
			},
		})
		var frameConsistent piEventFrame
		if err := json.Unmarshal(rawConsistent, &frameConsistent); err != nil {
			t.Fatal(err)
		}
		turnConsistent.apply(frameConsistent, time.Unix(1_700_000_000, 0))
		select {
		case ev := <-turnConsistent.events:
			if ev.Kind != EventRetry || ev.Diagnostics == nil ||
				ev.Diagnostics.Code != "metal_oom" ||
				ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 503 {
				t.Fatalf("consistent code-only diag + 503 errorMessage got %+v diag=%+v", ev, ev.Diagnostics)
			}
		default:
			t.Fatal("expected EventRetry for consistent 503 test")
		}

		if parsedDisagree, ok := ParseStructuredAPIError(`{"status":503,"error":{"status":500,"code":"metal_oom"}}`); !ok ||
			parsedDisagree.StatusCode == nil || *parsedDisagree.StatusCode != 500 {
			t.Fatalf("disagreeing outer 503 / nested 500 parsed = (%+v, %v), want status=500", parsedDisagree, ok)
		}

		// 12. R5/R6 P2-3: HTTP 413 precedence preserved across statusCode, event.error, and diagnostics.
		for _, payload := range []map[string]any{
			{
				"type":       "auto_retry_start",
				"statusCode": 500,
				"diagnostics": []any{
					map[string]any{
						"type":    "provider_error",
						"details": map[string]any{"status": 413},
					},
				},
			},
			{
				"type":  "auto_retry_start",
				"error": map[string]any{"status": 413},
				"diagnostics": []any{
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"code": "metal_oom"},
						"details": map[string]any{"status": 503},
					},
				},
			},
			{
				// R7 P2-3: Two unrecovered provider_error diagnostics: earlier 413 + later 503 metal_oom -> 413!
				"type": "auto_retry_start",
				"diagnostics": []any{
					map[string]any{
						"type":    "provider_error",
						"details": map[string]any{"status": 413},
					},
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"code": "metal_oom"},
						"details": map[string]any{"status": 503},
					},
				},
			},
			{
				// R7 P2-4: Prefixed errorMessage 503 with nested status=413 + metal_oom -> 413!
				"type":         "auto_retry_start",
				"errorMessage": `503 {"error":{"status":413,"code":"metal_oom"}}`,
			},
		} {
			turn413 := newTestPiTurn(t)
			raw413, _ := json.Marshal(payload)
			var frame413 piEventFrame
			if err := json.Unmarshal(raw413, &frame413); err != nil {
				t.Fatal(err)
			}
			turn413.apply(frame413, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turn413.events:
				if ev.Kind != EventRetry || ev.Diagnostics == nil ||
					ev.Diagnostics.Code != "contextWindowExceeded" ||
					ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 413 {
					t.Fatalf("413 precedence retry event = %+v diag=%+v", ev, ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry for 413 precedence test")
			}
		}

		// 13. R7 P2-3: Multi-diagnostic & multi-key veto cases on auto_retry_start AND applyMessageEnd.
		for _, tc := range []struct {
			name        string
			errMsg      string
			diagnostics []any
		}{
			{
				name: "r7_two_unrecovered_provider_errors_earlier_500_later_503_metal_oom",
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"details": map[string]any{"status": 500},
					},
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"code": "metal_oom"},
						"details": map[string]any{"status": 503},
					},
				},
			},
			{
				name: "r7_multi_key_single_entry_status_500_and_statusCode_503",
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"code": "metal_oom"},
						"details": map[string]any{"status": 500, "statusCode": 503},
					},
				},
			},
			{
				name: "r7_multi_key_single_entry_status_503_and_statusCode_500",
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"code": "metal_oom"},
						"details": map[string]any{"status": 503, "statusCode": 500},
					},
				},
			},
			{
				name: "r7_multi_key_single_entry_httpStatus_500_and_error_status_503",
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"status": 503, "code": "metal_oom"},
						"details": map[string]any{"httpStatus": 500},
					},
				},
			},
			{
				name: "r7_nested_error_status_500_vs_details_status_503",
				diagnostics: []any{
					map[string]any{
						"type":    "provider_error",
						"error":   map[string]any{"status": 500, "code": "metal_oom"},
						"details": map[string]any{"status": 503},
					},
				},
			},
			{
				name:   "r7_prefixed_503_with_nested_500_metal_oom",
				errMsg: `503 {"error":{"status":500,"code":"metal_oom"}}`,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				// Retry path:
				turnR := newTestPiTurn(t)
				retryPayload := map[string]any{
					"type":         "auto_retry_start",
					"errorMessage": tc.errMsg,
					"diagnostics":  tc.diagnostics,
				}
				raw, _ := json.Marshal(retryPayload)
				var frame piEventFrame
				if err := json.Unmarshal(raw, &frame); err != nil {
					t.Fatal(err)
				}
				turnR.apply(frame, time.Unix(1_700_000_000, 0))
				select {
				case ev := <-turnR.events:
					if ev.Kind != EventRetry || ev.Diagnostics == nil ||
						ev.Diagnostics.Code == "metal_oom" ||
						ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 500 {
						t.Fatalf("%s retry event = %+v diag=%+v, want non-oom status=500", tc.name, ev, ev.Diagnostics)
					}
				default:
					t.Fatalf("%s expected EventRetry", tc.name)
				}

				// message_end path:
				turnEnd := newTestPiTurn(t)
				msgEnd := parseMsg(map[string]any{
					"role":         "assistant",
					"model":        "omlx/qwen3-8b:4bit",
					"stopReason":   "error",
					"errorMessage": tc.errMsg,
					"diagnostics":  tc.diagnostics,
				})
				turnEnd.applyMessageEnd(msgEnd, time.Unix(1_700_000_000, 0))
				if turnEnd.diagnostics.Code == "metal_oom" ||
					turnEnd.diagnostics.StatusCode == nil || *turnEnd.diagnostics.StatusCode != 500 {
					t.Fatalf("%s message_end got failureCode=%q diag=%+v, want non-oom status=500",
						tc.name, turnEnd.failureCode, turnEnd.diagnostics)
				}
			})
		}

		// 14. R7 P2-4: Direct ParseStructuredAPIError + message_end on prefixed 503 with nested 500 and nested 413.
		if parsed503Nested500, ok := ParseStructuredAPIError(`503 {"error":{"status":500,"code":"metal_oom"}}`); !ok ||
			parsed503Nested500.StatusCode == nil || *parsed503Nested500.StatusCode != 500 {
			t.Fatalf("ParseStructuredAPIError prefixed 503 + nested 500 = (%+v, %v), want status=500", parsed503Nested500, ok)
		} else if fc, diag := ClassifyStructuredAPIError(parsed503Nested500); fc == "model_service_error" || diag.Code == "metal_oom" || diag.StatusCode == nil || *diag.StatusCode != 500 {
			t.Fatalf("ClassifyStructuredAPIError prefixed 503 + nested 500 = (%q, %+v), want non-oom status=500", fc, diag)
		}
		if parsed503Nested413, ok := ParseStructuredAPIError(`503 {"error":{"status":413,"code":"metal_oom"}}`); !ok ||
			parsed503Nested413.StatusCode == nil || *parsed503Nested413.StatusCode != 413 {
			t.Fatalf("ParseStructuredAPIError prefixed 503 + nested 413 = (%+v, %v), want status=413", parsed503Nested413, ok)
		} else if fc, diag := ClassifyStructuredAPIError(parsed503Nested413); fc != "context_too_long" || diag.Code != "contextWindowExceeded" || diag.StatusCode == nil || *diag.StatusCode != 413 {
			t.Fatalf("ClassifyStructuredAPIError prefixed 503 + nested 413 = (%q, %+v), want context_too_long status=413", fc, diag)
		}
		turnEnd413 := newTestPiTurn(t)
		msgEnd413 := parseMsg(map[string]any{
			"role":         "assistant",
			"model":        "omlx/qwen3-8b:4bit",
			"stopReason":   "error",
			"errorMessage": `503 {"error":{"status":413,"code":"metal_oom"}}`,
		})
		turnEnd413.applyMessageEnd(msgEnd413, time.Unix(1_700_000_000, 0))
		if turnEnd413.failureCode != "context_too_long" || turnEnd413.diagnostics.Code != "contextWindowExceeded" ||
			turnEnd413.diagnostics.StatusCode == nil || *turnEnd413.diagnostics.StatusCode != 413 {
			t.Fatalf("message_end prefixed 503 + nested 413 = failureCode=%q diag=%+v, want context_too_long 413",
				turnEnd413.failureCode, turnEnd413.diagnostics)
		}

		// 15. R8 P2-4: Consume decoded JSON envelopes as one unit so arbitrary
		// nested metadata objects (e.g. previousAttempt) NEVER promote or
		// override current HTTP status across ParseStructuredAPIError,
		// auto_retry_start, and applyMessageEnd.
		t.Run("r8_previous_attempt_503_does_not_promote_without_current_status", func(t *testing.T) {
			rawMsg := `{"error":{"code":"metal_oom"},"previousAttempt":{"status":503}}`
			if parsed, ok := ParseStructuredAPIError(rawMsg); !ok || parsed.StatusCode != nil {
				t.Fatalf("ParseStructuredAPIError(%q) = (%+v, %v), want StatusCode=nil", rawMsg, parsed, ok)
			}
			if got := extractAllStructuredHTTPStatuses(rawMsg); len(got) != 0 {
				t.Fatalf("extractAllStructuredHTTPStatuses(%q) = %v, want empty", rawMsg, got)
			}

			// Retry path:
			turnR := newTestPiTurn(t)
			raw, _ := json.Marshal(map[string]any{
				"type":         "auto_retry_start",
				"errorMessage": rawMsg,
			})
			var frame piEventFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
				t.Fatal(err)
			}
			turnR.apply(frame, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnR.events:
				if ev.Kind != EventRetry {
					t.Fatalf("expected EventRetry, got %+v", ev)
				}
				if ev.Diagnostics != nil && (ev.Diagnostics.Code == "metal_oom" || (ev.Diagnostics.StatusCode != nil && *ev.Diagnostics.StatusCode == 503)) {
					t.Fatalf("previousAttempt.status=503 must NOT promote retry to 503 metal_oom, got diag=%+v", ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry")
			}

			// message_end path:
			turnEnd := newTestPiTurn(t)
			turnEnd.applyMessageEnd(parseMsg(map[string]any{
				"role":         "assistant",
				"model":        "omlx/qwen3-8b:4bit",
				"stopReason":   "error",
				"errorMessage": rawMsg,
			}), time.Unix(1_700_000_000, 0))
			if turnEnd.diagnostics.Code == "metal_oom" || (turnEnd.diagnostics.StatusCode != nil && *turnEnd.diagnostics.StatusCode == 503) {
				t.Fatalf("previousAttempt.status=503 must NOT promote message_end to 503 metal_oom, got failureCode=%q diag=%+v",
					turnEnd.failureCode, turnEnd.diagnostics)
			}
		})

		t.Run("r8_previous_attempt_413_does_not_override_current_503_metal_oom", func(t *testing.T) {
			rawMsg := `{"status":503,"error":{"code":"metal_oom"},"previousAttempt":{"status":413}}`
			if structuredErrorMessageIndicatesHTTP413(rawMsg) {
				t.Fatalf("structuredErrorMessageIndicatesHTTP413(%q) = true, want false", rawMsg)
			}
			if got := extractAllStructuredHTTPStatuses(rawMsg); len(got) != 1 || got[0] != 503 {
				t.Fatalf("extractAllStructuredHTTPStatuses(%q) = %v, want [503]", rawMsg, got)
			}
			if parsed, ok := ParseStructuredAPIError(rawMsg); !ok || parsed.StatusCode == nil || *parsed.StatusCode != 503 {
				t.Fatalf("ParseStructuredAPIError(%q) = (%+v, %v), want StatusCode=503", rawMsg, parsed, ok)
			} else if fc, diag := ClassifyStructuredAPIError(parsed); fc != "model_service_error" || diag.Code != "metal_oom" || diag.StatusCode == nil || *diag.StatusCode != 503 {
				t.Fatalf("ClassifyStructuredAPIError = (%q, %+v), want model_service_error metal_oom 503", fc, diag)
			}

			// Retry path:
			turnR := newTestPiTurn(t)
			raw, _ := json.Marshal(map[string]any{
				"type":         "auto_retry_start",
				"errorMessage": rawMsg,
			})
			var frame piEventFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
				t.Fatal(err)
			}
			turnR.apply(frame, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnR.events:
				if ev.Kind != EventRetry || ev.Diagnostics == nil ||
					ev.Diagnostics.Code != "metal_oom" ||
					ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 503 {
					t.Fatalf("previousAttempt.status=413 must NOT override current 503 metal_oom on retry, got %+v diag=%+v", ev, ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry")
			}

			// message_end path:
			turnEnd := newTestPiTurn(t)
			turnEnd.applyMessageEnd(parseMsg(map[string]any{
				"role":         "assistant",
				"model":        "omlx/qwen3-8b:4bit",
				"stopReason":   "error",
				"errorMessage": rawMsg,
			}), time.Unix(1_700_000_000, 0))
			if turnEnd.failureCode != "model_service_error" || turnEnd.diagnostics.Code != "metal_oom" ||
				turnEnd.diagnostics.StatusCode == nil || *turnEnd.diagnostics.StatusCode != 503 {
				t.Fatalf("previousAttempt.status=413 must NOT override current 503 metal_oom on message_end, got failureCode=%q diag=%+v",
					turnEnd.failureCode, turnEnd.diagnostics)
			}
		})

		t.Run("r8_status_code_snake_and_diagnostic_previous_attempt_ignored", func(t *testing.T) {
			if parsed, ok := ParseStructuredAPIError(`{"status_code":500,"error":{"status":503,"code":"metal_oom"}}`); !ok ||
				parsed.StatusCode == nil || *parsed.StatusCode != 500 {
				t.Fatalf("status_code=500 vs error.status=503 expected veto to 500, got (%+v, %v)", parsed, ok)
			}
			turnR := newTestPiTurn(t)
			raw, _ := json.Marshal(map[string]any{
				"type": "auto_retry_start",
				"diagnostics": []any{
					map[string]any{
						"type":  "provider_error",
						"error": map[string]any{"code": "metal_oom"},
						"details": map[string]any{
							"previousAttempt": map[string]any{"status": 503},
						},
					},
				},
			})
			var frame piEventFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
				t.Fatal(err)
			}
			turnR.apply(frame, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnR.events:
				if ev.Kind != EventRetry {
					t.Fatalf("expected EventRetry, got %+v", ev)
				}
				if ev.Diagnostics != nil && (ev.Diagnostics.Code == "metal_oom" || (ev.Diagnostics.StatusCode != nil && *ev.Diagnostics.StatusCode == 503)) {
					t.Fatalf("diagnostic details.previousAttempt must NOT promote to 503 metal_oom, got diag=%+v", ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry")
			}
		})

		// 16. R9 P2-3: Frame complete top-level JSON objects via json.RawMessage
		// and decode fields via map[string]json.RawMessage so non-string optional
		// fields (e.g. "message": [] or "message": {"nested":true}) never cause
		// partial fallback scanning into nested objects like previousAttempt.
		t.Run("r9_non_string_message_array_preserves_outer_500_ignores_previousAttempt_503", func(t *testing.T) {
			rawMsg := `{"status":500,"message":[],"error":{"code":"metal_oom"},"previousAttempt":{"status":503}}`
			if got := extractAllStructuredHTTPStatuses(rawMsg); len(got) != 1 || got[0] != 500 {
				t.Fatalf("extractAllStructuredHTTPStatuses(%q) = %v, want [500]", rawMsg, got)
			}
			if parsed, ok := ParseStructuredAPIError(rawMsg); !ok || parsed.StatusCode == nil || *parsed.StatusCode != 500 {
				t.Fatalf("ParseStructuredAPIError(%q) = (%+v, %v), want StatusCode=500", rawMsg, parsed, ok)
			} else if fc, diag := ClassifyStructuredAPIError(parsed); fc == "model_service_error" || diag.Code == "metal_oom" || diag.StatusCode == nil || *diag.StatusCode != 500 {
				t.Fatalf("ClassifyStructuredAPIError = (%q, %+v), want non-oom status=500", fc, diag)
			}
			if decoded, ok := decodeAPIErrorData(json.RawMessage(rawMsg)); !ok || decoded.StatusCode == nil || *decoded.StatusCode != 500 {
				t.Fatalf("decodeAPIErrorData(%q) = (%+v, %v), want StatusCode=500", rawMsg, decoded, ok)
			}

			// Retry path via errorMessage:
			turnR := newTestPiTurn(t)
			raw, _ := json.Marshal(map[string]any{
				"type":         "auto_retry_start",
				"errorMessage": rawMsg,
			})
			var frame piEventFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
				t.Fatal(err)
			}
			turnR.apply(frame, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnR.events:
				if ev.Kind != EventRetry || ev.Diagnostics == nil ||
					ev.Diagnostics.Code == "metal_oom" ||
					ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 500 {
					t.Fatalf("retry errorMessage with message:[] expected non-oom status=500, got %+v diag=%+v", ev, ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry")
			}

			// Retry path via structured event.error object:
			turnRObj := newTestPiTurn(t)
			rawObj, _ := json.Marshal(map[string]any{
				"type":  "auto_retry_start",
				"error": json.RawMessage(rawMsg),
			})
			var frameObj piEventFrame
			if err := json.Unmarshal(rawObj, &frameObj); err != nil {
				t.Fatal(err)
			}
			turnRObj.apply(frameObj, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnRObj.events:
				if ev.Kind != EventRetry || ev.Diagnostics == nil ||
					ev.Diagnostics.Code == "metal_oom" ||
					ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 500 {
					t.Fatalf("retry event.error with message:[] expected non-oom status=500, got %+v diag=%+v", ev, ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry")
			}

			// message_end path:
			turnEnd := newTestPiTurn(t)
			turnEnd.applyMessageEnd(parseMsg(map[string]any{
				"role":         "assistant",
				"model":        "omlx/qwen3-8b:4bit",
				"stopReason":   "error",
				"errorMessage": rawMsg,
			}), time.Unix(1_700_000_000, 0))
			if turnEnd.diagnostics.Code == "metal_oom" ||
				turnEnd.diagnostics.StatusCode == nil || *turnEnd.diagnostics.StatusCode != 500 {
				t.Fatalf("message_end with message:[] expected non-oom status=500, got failureCode=%q diag=%+v",
					turnEnd.failureCode, turnEnd.diagnostics)
			}
		})

		t.Run("r9_non_string_message_object_preserves_current_503_ignores_previousAttempt_413", func(t *testing.T) {
			rawMsg := `{"status":503,"message":{"nested":true},"error":{"code":"metal_oom"},"previousAttempt":{"status":413}}`
			if structuredErrorMessageIndicatesHTTP413(rawMsg) {
				t.Fatalf("structuredErrorMessageIndicatesHTTP413(%q) = true, want false", rawMsg)
			}
			if got := extractAllStructuredHTTPStatuses(rawMsg); len(got) != 1 || got[0] != 503 {
				t.Fatalf("extractAllStructuredHTTPStatuses(%q) = %v, want [503]", rawMsg, got)
			}
			if parsed, ok := ParseStructuredAPIError(rawMsg); !ok || parsed.StatusCode == nil || *parsed.StatusCode != 503 {
				t.Fatalf("ParseStructuredAPIError(%q) = (%+v, %v), want StatusCode=503", rawMsg, parsed, ok)
			} else if fc, diag := ClassifyStructuredAPIError(parsed); fc != "model_service_error" || diag.Code != "metal_oom" || diag.StatusCode == nil || *diag.StatusCode != 503 {
				t.Fatalf("ClassifyStructuredAPIError = (%q, %+v), want model_service_error metal_oom 503", fc, diag)
			}

			// Retry path via errorMessage:
			turnR := newTestPiTurn(t)
			raw, _ := json.Marshal(map[string]any{
				"type":         "auto_retry_start",
				"errorMessage": rawMsg,
			})
			var frame piEventFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
				t.Fatal(err)
			}
			turnR.apply(frame, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnR.events:
				if ev.Kind != EventRetry || ev.Diagnostics == nil ||
					ev.Diagnostics.Code != "metal_oom" ||
					ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 503 {
					t.Fatalf("retry errorMessage with message:{} expected 503 metal_oom, got %+v diag=%+v", ev, ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry")
			}

			// Retry path via structured event.error object:
			turnRObj := newTestPiTurn(t)
			rawObj, _ := json.Marshal(map[string]any{
				"type":  "auto_retry_start",
				"error": json.RawMessage(rawMsg),
			})
			var frameObj piEventFrame
			if err := json.Unmarshal(rawObj, &frameObj); err != nil {
				t.Fatal(err)
			}
			turnRObj.apply(frameObj, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnRObj.events:
				if ev.Kind != EventRetry || ev.Diagnostics == nil ||
					ev.Diagnostics.Code != "metal_oom" ||
					ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 503 {
					t.Fatalf("retry event.error with message:{} expected 503 metal_oom, got %+v diag=%+v", ev, ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry")
			}

			// message_end path:
			turnEnd := newTestPiTurn(t)
			turnEnd.applyMessageEnd(parseMsg(map[string]any{
				"role":         "assistant",
				"model":        "omlx/qwen3-8b:4bit",
				"stopReason":   "error",
				"errorMessage": rawMsg,
			}), time.Unix(1_700_000_000, 0))
			if turnEnd.failureCode != "model_service_error" || turnEnd.diagnostics.Code != "metal_oom" ||
				turnEnd.diagnostics.StatusCode == nil || *turnEnd.diagnostics.StatusCode != 503 {
				t.Fatalf("message_end with message:{} expected 503 metal_oom, got failureCode=%q diag=%+v",
					turnEnd.failureCode, turnEnd.diagnostics)
			}
		})

		// 17. R10 P2: Case-insensitive key matching inside framed json.RawMessage
		// envelopes (top-level, direct error sub-object, and diagnostic Details).
		t.Run("r10_case_insensitive_keys_in_framed_envelopes", func(t *testing.T) {
			for _, tc := range []struct {
				name            string
				rawMsg          string
				wantStatus      int
				wantFailureCode string
				wantDiagCode    string
				wantAllStatuses []int
			}{
				{
					name:            "uppercase_StatusCode_500_vetoes_nested_503_metal_oom",
					rawMsg:          `{"StatusCode":500,"error":{"status":503,"code":"metal_oom"}}`,
					wantStatus:      500,
					wantFailureCode: "",
					wantDiagCode:    "",
					wantAllStatuses: []int{500, 503},
				},
				{
					name:            "uppercase_StatusCode_413_overrides_nested_503_metal_oom",
					rawMsg:          `{"StatusCode":413,"error":{"status":503,"code":"metal_oom"}}`,
					wantStatus:      413,
					wantFailureCode: "context_too_long",
					wantDiagCode:    "contextWindowExceeded",
					wantAllStatuses: []int{413, 503},
				},
				{
					name:            "all_caps_STATUS_500_and_Error_StatusCode_503_Code_metal_oom_vetoed",
					rawMsg:          `{"STATUS":500,"Error":{"StatusCode":503,"Code":"metal_oom"}}`,
					wantStatus:      500,
					wantFailureCode: "",
					wantDiagCode:    "",
					wantAllStatuses: []int{500, 503},
				},
				{
					name:            "same_object_mixed_case_status_503_and_Status_500_vetoed",
					rawMsg:          `{"status":503,"Status":500,"Error":{"Code":"metal_oom"}}`,
					wantStatus:      500,
					wantFailureCode: "",
					wantDiagCode:    "",
					wantAllStatuses: []int{500, 503},
				},
			} {
				t.Run(tc.name, func(t *testing.T) {
					gotStatuses := extractAllStructuredHTTPStatuses(tc.rawMsg)
					if len(gotStatuses) != len(tc.wantAllStatuses) {
						t.Fatalf("extractAllStructuredHTTPStatuses(%q) = %v, want %v", tc.rawMsg, gotStatuses, tc.wantAllStatuses)
					}
					for _, want := range tc.wantAllStatuses {
						found := false
						for _, got := range gotStatuses {
							if got == want {
								found = true
								break
							}
						}
						if !found {
							t.Fatalf("extractAllStructuredHTTPStatuses(%q) = %v missing %d", tc.rawMsg, gotStatuses, want)
						}
					}

					parsed, ok := ParseStructuredAPIError(tc.rawMsg)
					if !ok || parsed.StatusCode == nil || *parsed.StatusCode != tc.wantStatus {
						t.Fatalf("ParseStructuredAPIError(%q) = (%+v, %v), want StatusCode=%d", tc.rawMsg, parsed, ok, tc.wantStatus)
					}
					fc, diag := ClassifyStructuredAPIError(parsed)
					if fc != tc.wantFailureCode || diag.Code != tc.wantDiagCode || diag.StatusCode == nil || *diag.StatusCode != tc.wantStatus {
						t.Fatalf("ClassifyStructuredAPIError(%+v) = (%q, %+v), want (%q, code=%q status=%d)",
							parsed, fc, diag, tc.wantFailureCode, tc.wantDiagCode, tc.wantStatus)
					}

					// Retry path via errorMessage:
					turnR := newTestPiTurn(t)
					raw, _ := json.Marshal(map[string]any{
						"type":         "auto_retry_start",
						"errorMessage": tc.rawMsg,
					})
					var frame piEventFrame
					if err := json.Unmarshal(raw, &frame); err != nil {
						t.Fatal(err)
					}
					turnR.apply(frame, time.Unix(1_700_000_000, 0))
					select {
					case ev := <-turnR.events:
						if ev.Kind != EventRetry || ev.Diagnostics == nil ||
							ev.Diagnostics.Code == "metal_oom" ||
							ev.Diagnostics.Code != tc.wantDiagCode ||
							ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != tc.wantStatus {
							t.Fatalf("%s retry errorMessage got %+v diag=%+v, want code=%q status=%d",
								tc.name, ev, ev.Diagnostics, tc.wantDiagCode, tc.wantStatus)
						}
					default:
						t.Fatalf("%s expected EventRetry", tc.name)
					}

					// Retry path via structured event.error object:
					turnRObj := newTestPiTurn(t)
					rawObj, _ := json.Marshal(map[string]any{
						"type":  "auto_retry_start",
						"error": json.RawMessage(tc.rawMsg),
					})
					var frameObj piEventFrame
					if err := json.Unmarshal(rawObj, &frameObj); err != nil {
						t.Fatal(err)
					}
					turnRObj.apply(frameObj, time.Unix(1_700_000_000, 0))
					select {
					case ev := <-turnRObj.events:
						if ev.Kind != EventRetry || ev.Diagnostics == nil ||
							ev.Diagnostics.Code == "metal_oom" ||
							ev.Diagnostics.Code != tc.wantDiagCode ||
							ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != tc.wantStatus {
							t.Fatalf("%s retry event.error got %+v diag=%+v, want code=%q status=%d",
								tc.name, ev, ev.Diagnostics, tc.wantDiagCode, tc.wantStatus)
						}
					default:
						t.Fatalf("%s expected EventRetry", tc.name)
					}

					// message_end path:
					turnEnd := newTestPiTurn(t)
					turnEnd.applyMessageEnd(parseMsg(map[string]any{
						"role":         "assistant",
						"model":        "omlx/qwen3-8b:4bit",
						"stopReason":   "error",
						"errorMessage": tc.rawMsg,
					}), time.Unix(1_700_000_000, 0))
					if turnEnd.failureCode != tc.wantFailureCode || turnEnd.diagnostics.Code != tc.wantDiagCode ||
						turnEnd.diagnostics.StatusCode == nil || *turnEnd.diagnostics.StatusCode != tc.wantStatus {
						t.Fatalf("%s message_end got failureCode=%q diag=%+v, want (%q, code=%q status=%d)",
							tc.name, turnEnd.failureCode, turnEnd.diagnostics, tc.wantFailureCode, tc.wantDiagCode, tc.wantStatus)
					}
				})
			}

			// Also verify case-insensitive Details status key in diagnostics:
			turnDiag := newTestPiTurn(t)
			rawDiag, _ := json.Marshal(map[string]any{
				"type": "auto_retry_start",
				"diagnostics": []any{
					map[string]any{
						"type":    "provider_error",
						"Error":   map[string]any{"Status": 503, "Code": "metal_oom"},
						"details": map[string]any{"StatusCode": 500},
					},
				},
			})
			var frameDiag piEventFrame
			if err := json.Unmarshal(rawDiag, &frameDiag); err != nil {
				t.Fatal(err)
			}
			turnDiag.apply(frameDiag, time.Unix(1_700_000_000, 0))
			select {
			case ev := <-turnDiag.events:
				if ev.Kind != EventRetry || ev.Diagnostics == nil ||
					ev.Diagnostics.Code == "metal_oom" ||
					ev.Diagnostics.StatusCode == nil || *ev.Diagnostics.StatusCode != 500 {
					t.Fatalf("case-insensitive diagnostic Details.StatusCode=500 expected non-oom status=500, got %+v diag=%+v", ev, ev.Diagnostics)
				}
			default:
				t.Fatal("expected EventRetry for case-insensitive diagnostic Details test")
			}
		})
	})
}
