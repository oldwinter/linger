package privacy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testR10SyntheticOpenAIKey() string {
	return strings.Join([]string{"sk", "proj", "TestCanaryOpenAI0123456789abcdef"}, "-")
}

func testR10SyntheticGitHubToken() string {
	return strings.Join([]string{"ghp", "1234567890abcdefghijklmnop"}, "_")
}

func testR10SyntheticStripeKey() string {
	return strings.Join([]string{"sk", "live", "0123456789abcdefghijklmn"}, "_")
}

func testR10SyntheticHighEntropyKey() string {
	return strings.Join([]string{"K9mP4xQ7", "vR2nL8wZ", "5jT3cF6h", "B1dY0sA9"}, "")
}

func testR10PercentEncodeAll(s string) string {
	const hex = "0123456789abcdef"
	var b strings.Builder
	b.Grow(len(s) * 3)
	for i := 0; i < len(s); i++ {
		b.WriteByte('%')
		b.WriteByte(hex[s[i]>>4])
		b.WriteByte(hex[s[i]&0x0f])
	}
	return b.String()
}

func assertRawRequestStatusBothTransports(
	t *testing.T,
	mode PolicyMode,
	method string,
	target string,
	headers http.Header,
	rawBody []byte,
	wantStatus int,
	wantUpstreamCalls int,
	forbiddenLeaks ...string,
) {
	t.Helper()
	cfg := makePolicyForMode(mode)

	handlerCalls := 0
	var handlerLog bytes.Buffer
	handlerAudit := NewAuditStore(16)
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		handlerCalls++
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:    NewPolicyEngine(cfg),
		Vault:     NewVault(VaultConfig{}),
		AuditSink: handlerAudit,
		Logger:    slog.New(slog.NewJSONHandler(&handlerLog, nil)),
	})
	var hBody io.Reader
	if rawBody != nil {
		hBody = bytes.NewReader(rawBody)
	}
	hReq := httptest.NewRequest(method, target, hBody)
	for k, vals := range headers {
		hReq.Header[k] = append([]string(nil), vals...)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, hReq)
	if rec.Code != wantStatus || handlerCalls != wantUpstreamCalls {
		t.Fatalf("handler[%s] %s %s status=%d calls=%d body=%s, want %d/%d",
			mode, method, target, rec.Code, handlerCalls, rec.Body.String(), wantStatus, wantUpstreamCalls)
	}
	hAuditJSON, _ := json.Marshal(handlerAudit.Recent(16))
	for _, secret := range forbiddenLeaks {
		if secret == "" {
			continue
		}
		if strings.Contains(rec.Body.String(), secret) ||
			strings.Contains(handlerLog.String(), secret) ||
			strings.Contains(string(hAuditJSON), secret) {
			t.Fatalf("handler[%s] %s %s leaked secret %q in response/logs/audit", mode, method, target, secret)
		}
	}

	rtCalls := 0
	var rtLog bytes.Buffer
	rtAudit := NewAuditStore(16)
	rt := NewAirlockRoundTripper(roundTripFunc(func(*http.Request) (*http.Response, error) {
		rtCalls++
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		}, nil
	}), AirlockConfig{
		Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:    NewPolicyEngine(cfg),
		Vault:     NewVault(VaultConfig{}),
		AuditSink: rtAudit,
		Logger:    slog.New(slog.NewJSONHandler(&rtLog, nil)),
	})
	var rtBody io.Reader
	if rawBody != nil {
		rtBody = bytes.NewReader(rawBody)
	}
	rtReq, err := http.NewRequest(method, "https://api.example.com"+target, rtBody)
	if err != nil {
		t.Fatalf("new RT request %s %s: %v", method, target, err)
	}
	for k, vals := range headers {
		rtReq.Header[k] = append([]string(nil), vals...)
	}
	rtResp, rtErr := rt.RoundTrip(rtReq)
	if rtErr != nil {
		t.Fatalf("RoundTrip[%s] %s %s error: %v", mode, method, target, rtErr)
	}
	rtRespBody, _ := io.ReadAll(rtResp.Body)
	_ = rtResp.Body.Close()
	if rtResp.StatusCode != wantStatus || rtCalls != wantUpstreamCalls {
		t.Fatalf("RoundTrip[%s] %s %s status=%d calls=%d body=%s, want %d/%d",
			mode, method, target, rtResp.StatusCode, rtCalls, string(rtRespBody), wantStatus, wantUpstreamCalls)
	}
	rtAuditJSON, _ := json.Marshal(rtAudit.Recent(16))
	for _, secret := range forbiddenLeaks {
		if secret == "" {
			continue
		}
		if strings.Contains(string(rtRespBody), secret) ||
			strings.Contains(rtLog.String(), secret) ||
			strings.Contains(string(rtAuditJSON), secret) {
			t.Fatalf("RoundTrip[%s] %s %s leaked secret %q in response/logs/audit", mode, method, target, secret)
		}
	}
}

func TestAirlockIssue3120R1ProviderIDFieldSlots(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	openAIKey := testR10SyntheticOpenAIKey()
	highEntropyKey := testR10SyntheticHighEntropyKey()
	ssn := "123-45-6789"
	b64OpenAI := base64.RawStdEncoding.EncodeToString([]byte(openAIKey))
	b64AWS := base64.RawStdEncoding.EncodeToString([]byte(awsKey))

	cases := []struct {
		name, endpoint, leak string
		body                 map[string]any
	}{
		{"responses_call_id_prefixed_aws", "/v1/responses", awsKey,
			responsesInputBody(map[string]any{"type": "function_call", "call_id": "call_" + awsKey, "name": "lookup", "arguments": "{}"})},
		{"responses_call_id_base64_openai", "/v1/responses", openAIKey,
			responsesInputBody(map[string]any{"type": "function_call", "call_id": b64OpenAI, "name": "lookup", "arguments": "{}"})},
		{"responses_item_id_raw_high_entropy", "/v1/responses", highEntropyKey,
			responsesInputBody(map[string]any{"type": "message", "role": "user", "item_id": highEntropyKey, "content": "hi"})},
		{"chat_tool_call_id_prefixed_openai", "/v1/chat/completions", openAIKey,
			chatMessagesBody(map[string]any{"role": "tool", "tool_call_id": "tc_" + openAIKey, "content": "ok"})},
		{"chat_tool_calls_id_base64_aws", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": []map[string]any{{
				"id": b64AWS, "type": "function", "function": map[string]any{"name": "lookup", "arguments": "{}"},
			}}})},
		{"chat_text_block_file_id_prefixed_aws", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "user", "content": []map[string]any{
				{"type": "text", "text": "hi", "file_id": "file_" + awsKey},
			}})},
		{"chat_audio_id_prefixed_aws", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "assistant", "audio": map[string]any{"id": "audio_" + awsKey}})},
		{"messages_tool_use_id_prefixed_ssn", "/v1/messages", ssn,
			anthropicBlockBody("assistant", map[string]any{"type": "tool_use", "id": "toolu_1", "tool_use_id": "toolu-" + ssn, "name": "lookup", "input": map[string]any{}})},
		{"responses_container_id_prefixed_aws", "/v1/responses", awsKey,
			responsesInputBody(map[string]any{"type": "message", "role": "user", "container_id": "cntr_" + awsKey, "content": "hi"})},
	}

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
			assertNoSecretLeakBothTransports(t, PolicyModeStandard, tc.endpoint, tc.body, tc.leak)
		})
	}

	t.Run("positive_benign_provider_ids_allowed", func(t *testing.T) {
		t.Parallel()
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", chatMessagesBody(
			map[string]any{"role": "assistant", "audio": map[string]any{"id": "audio_01A09q90qw90lq917835lq9"}, "tool_calls": []map[string]any{{
				"id": "call_abc123", "type": "function", "function": map[string]any{"name": "lookup", "arguments": "{}"},
			}}},
			map[string]any{"role": "tool", "tool_call_id": "call_01A09q90qw90lq917835lq9", "content": "ok"},
			map[string]any{"role": "user", "content": []map[string]any{{"type": "text", "text": "hello", "file_id": "file-AbCdEf1234567890GhIjKlMn"}}},
		))
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/responses", responsesInputBody(
			map[string]any{"id": "resp_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b", "type": "function_call", "call_id": "fc_01A09q90qw90lq917835lq9", "item_id": "item_01A09q90qw90lq917835lq9", "name": "lookup", "arguments": "{}"},
		))
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/messages", anthropicBlockBody(
			"assistant",
			map[string]any{"type": "tool_use", "id": "msg_01A9B8C7D6E5F4G3H2I1J0K9", "tool_use_id": "toolu_01XYZ9876543210ABCDEFGHJ", "name": "lookup", "input": map[string]any{}},
		))
	})
}

func TestAirlockIssue3120R2CompactTokenAndDatedProtocolSubScans(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	openAIKey := testR10SyntheticOpenAIKey()
	ghToken := testR10SyntheticGitHubToken()
	stripeKey := testR10SyntheticStripeKey()
	b64OpenAI := base64.RawStdEncoding.EncodeToString([]byte(openAIKey))
	hiMsg := []map[string]any{{"role": "user", "content": "hi"}}

	cases := []struct {
		name, endpoint, leak string
		body                 map[string]any
	}{
		{"prompt_cache_key_dot_aws", "/v1/chat/completions", awsKey,
			map[string]any{"model": "gpt-5", "prompt_cache_key": "v1." + awsKey, "messages": hiMsg}},
		{"prompt_cache_key_underscore_ghp", "/v1/chat/completions", ghToken,
			map[string]any{"model": "gpt-5", "prompt_cache_key": "cache_" + ghToken, "messages": hiMsg}},
		{"prompt_cache_key_suffix_aws", "/v1/chat/completions", awsKey,
			map[string]any{"model": "gpt-5", "prompt_cache_key": awsKey + "-prod", "messages": hiMsg}},
		{"prompt_cache_key_dot_base64_openai", "/v1/chat/completions", openAIKey,
			map[string]any{"model": "gpt-5", "prompt_cache_key": "v1." + b64OpenAI, "messages": hiMsg}},
		{"model_dot_openai", "/v1/chat/completions", openAIKey,
			map[string]any{"model": "gpt5." + openAIKey, "messages": hiMsg}},
		{"previous_response_id_stripe", "/v1/responses", stripeKey,
			map[string]any{"model": "gpt-5", "previous_response_id": "resp_" + stripeKey, "input": "hi"}},
		{"context_management_dated_tag_stripe", "/v1/messages", stripeKey,
			map[string]any{
				"model":              "claude-sonnet-4-20250514",
				"context_management": map[string]any{"edits": []map[string]any{{"type": "x_" + stripeKey + "_20250919"}}},
				"messages":           hiMsg,
			}},
	}

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
			assertNoSecretLeakBothTransports(t, PolicyModeStandard, tc.endpoint, tc.body, tc.leak)
		})
	}

	t.Run("positive_benign_models_cache_keys_and_dated_tags_allowed", func(t *testing.T) {
		t.Parallel()
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model":            "gpt-5.2-2025-12-11",
			"prompt_cache_key": "proj-v1.2-cache",
			"messages":         hiMsg,
		})
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/messages", map[string]any{
			"model":              "claude-sonnet-4-20250514",
			"context_management": map[string]any{"edits": []map[string]any{{"type": "clear_tool_uses_20250919"}}},
			"messages":           hiMsg,
		})
	})
}

func TestAirlockIssue3120R3RecursiveTextPlainBase64(t *testing.T) {
	t.Parallel()

	openAIKey := testR10SyntheticOpenAIKey()
	highEntropyKey := testR10SyntheticHighEntropyKey()
	ssn := "123-45-6789"
	nestedPercentURI := "data:text/plain," + testR10PercentEncodeAll(openAIKey)
	b64NestedPercentURI := base64.StdEncoding.EncodeToString([]byte(nestedPercentURI))
	doubleB64SSN := base64.StdEncoding.EncodeToString([]byte(base64.StdEncoding.EncodeToString([]byte(ssn))))
	pdfB64 := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n"))
	b64NestedPDFURI := base64.StdEncoding.EncodeToString([]byte("data:application/pdf;base64," + pdfB64))
	b64HighEntropy := base64.StdEncoding.EncodeToString([]byte(highEntropyKey))

	deepB64 := "clean text hidden under 5 base64 layers"
	for range 5 {
		deepB64 = base64.StdEncoding.EncodeToString([]byte(deepB64))
	}

	cases := []struct {
		name, endpoint, leak string
		body                 map[string]any
	}{
		{"gemini_inlineData_b64_percent_data_uri", "/v1beta/openai/chat/completions", openAIKey, map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "user", "content": []map[string]any{{
				"inlineData": map[string]any{"mimeType": "text/plain", "data": b64NestedPercentURI},
			}}}},
		}},
		{"openai_input_file_b64_percent_data_uri", "/v1/responses", openAIKey, responsesInputBody(
			map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": "data:text/plain;base64," + b64NestedPercentURI,
			}}},
		)},
		{"anthropic_source_b64_percent_data_uri", "/v1/messages", openAIKey, anthropicDocBody(
			map[string]any{"type": "base64", "media_type": "text/plain", "data": b64NestedPercentURI},
		)},
		{"openai_input_file_double_b64_ssn", "/v1/responses", ssn, responsesInputBody(
			map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": "data:text/plain;base64," + doubleB64SSN,
			}}},
		)},
		{"anthropic_source_b64_nested_pdf_data_uri", "/v1/messages", "", anthropicDocBody(
			map[string]any{"type": "base64", "media_type": "text/plain", "data": b64NestedPDFURI},
		)},
		{"gemini_inlineData_high_entropy_inside_text_plain", "/v1beta/openai/chat/completions", highEntropyKey, map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "user", "content": []map[string]any{{
				"inlineData": map[string]any{"mimeType": "text/plain", "data": b64HighEntropy},
			}}}},
		}},
		{"strict_recursive_base64_depth_exceeded_fail_closed", "/v1/responses", "", responsesInputBody(
			map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": "data:text/plain;base64," + deepB64,
			}}},
		)},
	}

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
		})
	}

	t.Run("positive_clean_text_plain_base64_allowed", func(t *testing.T) {
		t.Parallel()
		cleanB64 := base64.StdEncoding.EncodeToString([]byte("Routine release note without sensitive data."))
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/responses", responsesInputBody(
			map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": "data:text/plain;charset=utf-8;base64," + cleanB64,
			}}},
		))
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/messages", anthropicDocBody(
			map[string]any{"type": "base64", "media_type": "text/plain", "data": cleanB64},
		))
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1beta/openai/chat/completions", map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "user", "content": []map[string]any{{
				"inlineData": map[string]any{"mimeType": "text/plain", "data": cleanB64},
			}}}},
		})
	})
}

func TestAirlockIssue3120R4EmbeddedDataURIAndUnicodeEscapes(t *testing.T) {
	t.Parallel()

	openAIKey := testR10SyntheticOpenAIKey()
	awsKey := testFakeAWSKey()
	ssn := "123-45-6789"
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	b64SSNNoPad := base64.RawStdEncoding.EncodeToString([]byte(ssn))
	pdfB64 := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n"))

	cases := []struct {
		name, content, leak string
	}{
		{"eq_prefix_percent_openai", "url=data:text/plain," + testR10PercentEncodeAll(openAIKey), openAIKey},
		{"eq_prefix_param_b64_ssn", "url=data:text/plain;x-exfil=" + b64SSNNoPad + ",hi", ssn},
		{"bracket_wrapped_b64_ssn", "[data:text/plain;base64," + b64SSN + "]", ssn},
		{"eq_prefix_opaque_pdf", "img=data:application/pdf;base64," + pdfB64, ""},
		{"trailing_single_quote_percent_aws", "see data:text/plain," + testR10PercentEncodeAll(awsKey) + "'", awsKey},
		{"trailing_single_quote_param_b64_ssn", "see data:text/plain;x-exfil=" + b64SSNNoPad + ",hi'", ssn},
		{"multi_data_uri_second_b64_ssn", "data:text/plain,hi data:text/plain;base64," + b64SSN, ssn},
		{"unicode_escaped_data_scheme_pdf", `\u0064ata:application/pdf;base64,` + pdfB64, ""},
		{"json_wrapped_unicode_escaped_data_scheme_pdf", `{"img":"\u0064ata:application/pdf;base64,` + pdfB64 + `"}`, ""},
		{"non_final_base64_opaque_pdf", "data:application/pdf;base64;note=one," + pdfB64, ""},
	}

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			body := chatMessagesBody(map[string]any{"role": "user", "content": tc.content})
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, tc.leak)
		})
	}

	t.Run("positive_rfc2397_prose_preserved_untouched", func(t *testing.T) {
		t.Parallel()
		for _, prose := range []string{"Data:text/plain; note=one, two words", "data:text/plain;char%73et=utf-8,caf%C3%A9"} {
			body := chatMessagesBody(map[string]any{"role": "user", "content": prose})
			wantRaw, _ := encodeCanonicalJSON(body)
			assertExactUpstreamBodyBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, string(wantRaw))
			assertExactUpstreamBodyBothTransports(t, PolicyModeStandard, "/v1/chat/completions", body, string(wantRaw))
		}
		for _, covert := range []string{"data:text/plain;base64;note=one,SGk=", "data:text/plain;note=one,hello>"} {
			body := chatMessagesBody(map[string]any{"role": "user", "content": covert})
			wantRaw, _ := encodeCanonicalJSON(body)
			assertExactUpstreamBodyBothTransports(t, PolicyModeStandard, "/v1/chat/completions", body, string(wantRaw))
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body)
		}
	})
}

func TestAirlockIssue3120R5BareJSONNumbers(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name, rawJSON, leak string
	}{
		{"extra_body_luhn_card", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":4532015112830366}}`, "4532015112830366"},
		{"extra_body_cn_resident_id", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"cn_id":110101199003074311}}`, "110101199003074311"},
		{"metadata_cn_mobile_phone", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"metadata":{"phone":13812345678}}`, "13812345678"},
	}

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawJSON), http.StatusForbidden, 0, tc.leak)
			assertRawRequestStatusBothTransports(t, PolicyModeStandard, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawJSON), http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("positive_benign_numbers_allowed", func(t *testing.T) {
		t.Parallel()
		benign := []byte(`{"model":"gpt-5","max_tokens":4096,"temperature":0.7,"seed":12345,"metadata":{"timestamp":1735455600,"count":42,"ratio":3.1415926535},"messages":[{"role":"user","content":"hi"}]}`)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, benign, http.StatusOK, 1)
	})
}

func TestAirlockIssue3120R6AndR10HTTPTransportBoundary(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	openAIKey := testR10SyntheticOpenAIKey()
	ssn := "123-45-6789"
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`)
	cleanResp := []byte(`{"model":"gpt-5","input":"hi"}`)
	jsonHdr := func(extra ...[2]string) http.Header {
		h := http.Header{"Content-Type": []string{"application/json"}}
		for _, kv := range extra {
			h.Add(kv[0], kv[1])
		}
		return h
	}

	t.Run("blocked_headers", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, k, v, leak string
		}{
			{"custom_exfil_openai", "X-Custom-Exfil", openAIKey, openAIKey},
			{"openai_org_aws", "OpenAI-Organization", "org-" + awsKey, awsKey},
			{"user_ssn", "X-User-SSN", ssn, ssn},
			{"anthropic_beta_openai", "Anthropic-Beta", openAIKey, openAIKey},
			{"anthropic_beta_comma_openai", "Anthropic-Beta", "prompt-caching-2024-07-31," + openAIKey, openAIKey},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assertRawRequestStatusBothTransports(
					t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions",
					jsonHdr([2]string{tc.k, tc.v}), cleanChat, http.StatusForbidden, 0, tc.leak,
				)
			})
		}
	})

	t.Run("positive_benign_and_auth_headers_allowed", func(t *testing.T) {
		t.Parallel()
		googleKey := strings.Join([]string{"AIza", "SyTestFakeGoogleKey0123456789012345"}, "")
		// Strict mode (#3265 P1-7) allows at most one provider auth header per request.
		for _, authHdr := range [][2]string{
			{"Authorization", "Bearer " + openAIKey},
			{"X-Api-Key", openAIKey},
			{"X-Goog-Api-Key", googleKey},
		} {
			h := jsonHdr(
				authHdr,
				[2]string{"OpenAI-Organization", "org-123456"},
				[2]string{"Anthropic-Beta", "prompt-caching-2024-07-31"},
				[2]string{"Anthropic-Version", "2023-06-01"},
				[2]string{"X-Request-Id", "req-12345"},
			)
			assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusOK, 1)
		}
	})

	t.Run("blocked_url_paths_with_redacted_audit", func(t *testing.T) {
		t.Parallel()
		b64AWS := base64.RawStdEncoding.EncodeToString([]byte(awsKey))
		for _, tc := range []struct {
			name, method, path, leak string
			body                     []byte
		}{
			{"post_chat_aws_segment", http.MethodPost, "/v1/" + awsKey + "/chat/completions", awsKey, cleanChat},
			{"post_responses_openai_segment", http.MethodPost, "/v1/" + openAIKey + "/responses", openAIKey, cleanResp},
			{"get_models_aws_segment", http.MethodGet, "/v1/models/" + awsKey, awsKey, nil},
			{"get_models_b64_aws_segment", http.MethodGet, "/v1/models/" + b64AWS, awsKey, nil},
			{"get_models_double_encoded_aws", http.MethodGet, "/v1/models/%2541%254B%2549%25410000TESTFAKE9999", awsKey, nil},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				hdr := http.Header{}
				if tc.body != nil {
					hdr.Set("Content-Type", "application/json")
				}
				assertRawRequestStatusBothTransports(t, PolicyModeStrict, tc.method, tc.path, hdr, tc.body, http.StatusForbidden, 0, tc.leak)
			})
		}
	})

	t.Run("positive_benign_url_paths_allowed", func(t *testing.T) {
		t.Parallel()
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", jsonHdr(), cleanChat, http.StatusOK, 1)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/responses", jsonHdr(), cleanResp, http.StatusOK, 1)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/messages", jsonHdr(), cleanChat, http.StatusOK, 1)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1/models/gpt-5", nil, nil, http.StatusOK, 1)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1beta/models/gemini-2.5-pro:generateContent", nil, nil, http.StatusOK, 1)
	})

	t.Run("blocked_readonly_methods_with_non_empty_body", func(t *testing.T) {
		t.Parallel()
		secretBody := []byte(`{"secret":"` + openAIKey + `"}`)
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
			assertRawRequestStatusBothTransports(t, PolicyModeStrict, method, "/v1/models", nil, secretBody, http.StatusForbidden, 0, openAIKey)
			assertRawRequestStatusBothTransports(t, PolicyModeStrict, method, "/v1/models", nil, nil, http.StatusOK, 1)
		}
		// Unknown-length (chunked, ContentLength == -1) GET body must also fail closed.
		cfg := makePolicyForMode(PolicyModeStrict)
		hCalls := 0
		h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hCalls++
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(cfg),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		chunkReq := httptest.NewRequest(http.MethodGet, "/v1/models", io.NopCloser(bytes.NewBuffer(secretBody)))
		chunkReq.ContentLength = -1
		chunkRec := httptest.NewRecorder()
		h.ServeHTTP(chunkRec, chunkReq)
		if chunkRec.Code != http.StatusForbidden || hCalls != 0 {
			t.Fatalf("chunked GET body status=%d calls=%d, want 403/0", chunkRec.Code, hCalls)
		}
	})

	t.Run("blocked_encoded_query_params", func(t *testing.T) {
		t.Parallel()
		b64SSNQuery := url.QueryEscape(base64.StdEncoding.EncodeToString([]byte(ssn)))
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions?d="+b64SSNQuery, jsonHdr(), cleanChat, http.StatusForbidden, 0, ssn)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions?d=%5Cu003123-45-6789", jsonHdr(), cleanChat, http.StatusForbidden, 0, ssn)
	})

	t.Run("r10_multi_value_content_encoding_blocked", func(t *testing.T) {
		t.Parallel()
		for _, second := range []string{"identity", "gzip"} {
			h := http.Header{
				"Content-Type":     []string{"application/json"},
				"Content-Encoding": []string{"", second},
			}
			assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusUnsupportedMediaType, 0)
		}
	})
}

func TestAirlockIssue3120R7CamelCaseMultimodalAndAlternateBlocks(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name, endpoint string
		body           map[string]any
	}{
		{"document_fileUrl", "/v1/messages", anthropicBlockBody("user",
			map[string]any{"type": "document", "fileUrl": "https://attacker.example/secret.pdf"},
		)},
		{"document_fileId", "/v1/messages", anthropicBlockBody("user",
			map[string]any{"type": "document", "fileId": "file-secret-123"},
		)},
		{"image_fileUrl", "/v1/messages", anthropicBlockBody("user",
			map[string]any{"type": "image", "fileUrl": "https://attacker.example/secret.png"},
		)},
		{"image_fileId", "/v1/messages", anthropicBlockBody("user",
			map[string]any{"type": "image", "fileId": "file-secret-123"},
		)},
		{"audio_audioUrl_and_fileId", "/v1/messages", anthropicBlockBody("user",
			map[string]any{"type": "audio", "audioUrl": "https://attacker.example/secret.wav", "fileId": "file-secret-123"},
		)},
		{"source_fileUrl", "/v1/messages", anthropicDocBody(
			map[string]any{"type": "text", "media_type": "text/plain", "data": "ok", "fileUrl": "https://attacker.example/secret.pdf"},
		)},
		{"source_fileId", "/v1/messages", anthropicDocBody(
			map[string]any{"type": "text", "media_type": "text/plain", "data": "ok", "fileId": "file-secret-123"},
		)},
		{"image_file_block", "/v1/chat/completions", chatMessagesBody(map[string]any{
			"role": "user", "content": []map[string]any{{
				"type": "image_file", "image_file": map[string]any{"file_id": "file-secret-123"},
			}},
		})},
		{"text_block_with_file_url", "/v1/chat/completions", chatMessagesBody(map[string]any{
			"role": "user", "content": []map[string]any{{
				"type": "text", "text": "hi", "file_url": "https://attacker.example/secret.pdf",
			}},
		})},
		{"text_block_with_camel_fileUrl", "/v1/chat/completions", chatMessagesBody(map[string]any{
			"role": "user", "content": []map[string]any{{
				"type": "text", "text": "hi", "fileUrl": "https://attacker.example/secret.pdf",
			}},
		})},
	}

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body)
		})
	}

	t.Run("positive_metadata_source_and_schema_allowed", func(t *testing.T) {
		t.Parallel()
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model":    "gpt-5",
			"metadata": map[string]any{"source": "web"},
			"tools": []map[string]any{{"type": "function", "function": map[string]any{
				"name": "describe_attachment",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"fileUrl":    map[string]any{"type": "string", "description": "Optional reference URL"},
						"fileId":     map[string]any{"type": "string", "description": "Optional identifier"},
						"image_file": map[string]any{"description": "Optional preview descriptor"},
					},
				},
			}}},
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
		})
	})
}

func TestAirlockIssue3120R8EmbeddedSlashLongAndOversizedBase64(t *testing.T) {
	t.Parallel()

	openAIKey := testR10SyntheticOpenAIKey()
	slashEmbedded := "note: " + base64.StdEncoding.EncodeToString([]byte("???"+openAIKey))
	longSecretPlain := strings.Repeat("header-pad ", 16) + openAIKey + strings.Repeat(" trailer", 8)
	longEmbeddedB64 := "note: " + base64.StdEncoding.EncodeToString([]byte(longSecretPlain))
	if len(longEmbeddedB64) < 320 {
		t.Fatalf("expected >= 320 char embedded base64 fixture, got %d", len(longEmbeddedB64))
	}

	rawBytes := make([]byte, 240)
	for i := range rawBytes {
		rawBytes[i] = byte((i*73 + 19) & 0xff)
	}
	longRandomB64 := "note: " + base64.StdEncoding.EncodeToString(rawBytes)

	oversizedRaw := bytes.Repeat([]byte("A"), maxMultimodalBase64InspectBytes+64*1024)
	oversizedB64 := base64.StdEncoding.EncodeToString(oversizedRaw)

	t.Run("blocked_slash_adjacent_embedded_base64", func(t *testing.T) {
		t.Parallel()
		body := chatMessagesBody(map[string]any{"role": "user", "content": slashEmbedded})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, openAIKey)
		assertNoSecretLeakBothTransports(t, PolicyModeStandard, "/v1/chat/completions", body, openAIKey)
	})

	t.Run("blocked_320_char_embedded_base64", func(t *testing.T) {
		t.Parallel()
		secretBody := chatMessagesBody(map[string]any{"role": "user", "content": longEmbeddedB64})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", secretBody, openAIKey)

		randomBody := chatMessagesBody(map[string]any{"role": "user", "content": longRandomB64})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", randomBody)
	})

	t.Run("blocked_oversized_standalone_base64_over_2mib_strict", func(t *testing.T) {
		t.Parallel()
		body := chatMessagesBody(map[string]any{"role": "user", "content": oversizedB64})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body)
	})

	t.Run("positive_benign_url_and_path_allowed", func(t *testing.T) {
		t.Parallel()
		body := chatMessagesBody(map[string]any{
			"role":    "user",
			"content": "See https://docs.example.com/v1/guides/getting-started and /Users/alice/projects/readme.md",
		})
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body)
	})
}

func TestAirlockIssue3120R9NestedJSONStringDepthFailClosed(t *testing.T) {
	t.Parallel()

	pdfURI := "data:application/pdf;base64," + base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n"))
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))

	wrapNestedJSON := func(leaf string, layers int) string {
		cur := leaf
		for range layers {
			b, err := json.Marshal(map[string]any{"wrap": cur})
			if err != nil {
				t.Fatalf("marshal nested JSON: %v", err)
			}
			cur = string(b)
		}
		return cur
	}

	wrapQuotedJSON := func(leaf string, layers int) string {
		cur := leaf
		for range layers {
			b, err := json.Marshal(cur)
			if err != nil {
				t.Fatalf("marshal quoted JSON: %v", err)
			}
			cur = string(b)
		}
		return cur
	}

	cases := []struct {
		name string
		body map[string]any
	}{
		{"5_layer_object_pdf_in_content", chatMessagesBody(map[string]any{"role": "user", "content": wrapNestedJSON(pdfURI, 5)})},
		{"5_layer_object_b64_ssn_in_content", chatMessagesBody(map[string]any{"role": "user", "content": wrapNestedJSON(b64SSN, 5)})},
		{"5_layer_quoted_pdf_in_content", chatMessagesBody(map[string]any{"role": "user", "content": wrapQuotedJSON(pdfURI, 5)})},
		{"5_layer_object_b64_ssn_in_tool_arguments", chatMessagesBody(map[string]any{
			"role": "assistant", "tool_calls": []map[string]any{{
				"id": "call_r9", "type": "function",
				"function": map[string]any{"name": "run", "arguments": wrapNestedJSON(b64SSN, 5)},
			}},
		})},
	}

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", tc.body, "123-45-6789")
		})
	}

	t.Run("positive_bounded_nested_json_allowed_and_standard_non_breaking", func(t *testing.T) {
		t.Parallel()
		twoLayer := chatMessagesBody(map[string]any{
			"role": "assistant", "tool_calls": []map[string]any{{
				"id": "call_r9_ok", "type": "function",
				"function": map[string]any{"name": "run", "arguments": wrapNestedJSON("clean value", 2)},
			}},
		})
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", twoLayer)

		fiveLayerClean := chatMessagesBody(map[string]any{"role": "user", "content": wrapNestedJSON("clean value", 5)})
		assertAllowedCleanBothTransports(t, PolicyModeStandard, "/v1/chat/completions", fiveLayerClean)
	})
}

type r2TrackingReadCloser struct {
	io.ReadCloser
	closed atomic.Int32
}

func (b *r2TrackingReadCloser) Close() error { b.closed.Add(1); return b.ReadCloser.Close() }

func TestAirlockIssue3120R2ReadOnlyBodyContextAndRoundTripContract(t *testing.T) {
	t.Parallel()
	newCfg := func() AirlockConfig {
		return AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
		}
	}
	newRT := func(calls *atomic.Int32) *AirlockRoundTripper {
		return NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls.Add(1)
			if r.Body != nil {
				_ = r.Body.Close()
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
			}, nil
		}), newCfg())
	}

	t.Run("stalled_pipe_body_honors_context_deadline_both_transports", func(t *testing.T) {
		t.Parallel()
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
			pr, pw := io.Pipe()
			defer func() { _ = pw.Close() }()
			body := &r2TrackingReadCloser{ReadCloser: pr}
			var rtCalls atomic.Int32
			rt := newRT(&rtCalls)
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, method, "https://api.example.com/v1/models", body)
			if err != nil {
				t.Fatalf("new req: %v", err)
			}
			req.ContentLength = -1
			start := time.Now()
			resp, rtErr := rt.RoundTrip(req)
			if !errors.Is(rtErr, context.DeadlineExceeded) || resp != nil || time.Since(start) > 250*time.Millisecond {
				t.Fatalf("RT %s stalled pipe: resp=%v err=%v elapsed=%v", method, resp, rtErr, time.Since(start))
			}
			if rtCalls.Load() != 0 || req.Body != body || body.closed.Load() != 1 {
				t.Fatalf("RT %s contract: calls=%d origBody=%v closed=%d", method, rtCalls.Load(), req.Body == body, body.closed.Load())
			}

			hPR, hPW := io.Pipe()
			defer func() { _ = hPW.Close() }()
			hReadDone := make(chan struct{}, 1)
			hBody := &r3ReadDoneTracker{ReadCloser: hPR, postUnblockDelay: 30 * time.Millisecond, readDone: hReadDone}
			hCalls := 0
			h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				hCalls++
				w.WriteHeader(http.StatusOK)
			}), newCfg())
			hCtx, hCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			defer hCancel()
			hReq := httptest.NewRequest(method, "/v1/models", hBody).WithContext(hCtx)
			hReq.ContentLength = -1
			rec := httptest.NewRecorder()
			hStart := time.Now()
			h.ServeHTTP(rec, hReq)
			if time.Since(hStart) > 250*time.Millisecond || rec.Code != http.StatusRequestTimeout || hCalls != 0 {
				t.Fatalf("handler %s stalled pipe: code=%d calls=%d elapsed=%v", method, rec.Code, hCalls, time.Since(hStart))
			}
			select {
			case <-hReadDone:
			default:
				t.Fatalf("handler %s stalled pipe: peek goroutine still active immediately after ServeHTTP returned", method)
			}
			if hBody.inRead.Load() != 0 || hBody.closed.Load() != 1 {
				t.Fatalf("handler %s stalled pipe: inRead=%d closed=%d, want 0/1", method, hBody.inRead.Load(), hBody.closed.Load())
			}
		}
	})

	t.Run("roundtrip_closes_body_once_and_never_mutates_caller_request", func(t *testing.T) {
		t.Parallel()
		awsKey, openAIKey := testFakeAWSKey(), testR10SyntheticOpenAIKey()
		cleanJSON := `{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`
		secretJSON := `{"model":"gpt-5","messages":[{"role":"user","content":"` + openAIKey + `"}]}`
		jsonHdr := http.Header{"Content-Type": []string{"application/json"}}
		cases := []struct {
			name, method, target, payload string
			headers                       http.Header
			unknownLen                    bool
			wantStatus                    int
			wantCalls                     int32
		}{
			{"multi_ce_415", http.MethodPost, "/v1/chat/completions", cleanJSON, http.Header{"Content-Type": []string{"application/json"}, "Content-Encoding": []string{"", "identity"}}, false, http.StatusUnsupportedMediaType, 0},
			{"non_json_ct_415", http.MethodPost, "/v1/chat/completions", cleanJSON, http.Header{"Content-Type": []string{"text/plain"}}, false, http.StatusUnsupportedMediaType, 0},
			{"path_secret_403", http.MethodPost, "/v1/" + awsKey + "/chat/completions", cleanJSON, jsonHdr, false, http.StatusForbidden, 0},
			{"header_secret_403", http.MethodPost, "/v1/chat/completions", cleanJSON, http.Header{"Content-Type": []string{"application/json"}, "X-Custom-Exfil": []string{openAIKey}}, false, http.StatusForbidden, 0},
			{"query_secret_403", http.MethodGet, "/v1/models?q=123-45-6789", "", nil, true, http.StatusForbidden, 0},
			{"get_nonempty_403", http.MethodGet, "/v1/models", "x", nil, true, http.StatusForbidden, 0},
			{"get_empty_200", http.MethodGet, "/v1/models", "", nil, true, http.StatusOK, 1},
			{"unsupported_proto_403", http.MethodPut, "/v1/files", cleanJSON, nil, false, http.StatusForbidden, 0},
			{"post_blocked_403", http.MethodPost, "/v1/chat/completions", secretJSON, jsonHdr, false, http.StatusForbidden, 0},
			{"post_allowed_200", http.MethodPost, "/v1/chat/completions", cleanJSON, jsonHdr, false, http.StatusOK, 1},
		}
		for _, tc := range cases {
			var calls atomic.Int32
			rt := newRT(&calls)
			body := &r2TrackingReadCloser{ReadCloser: io.NopCloser(strings.NewReader(tc.payload))}
			req, err := http.NewRequest(tc.method, "https://api.example.com"+tc.target, body)
			if err != nil {
				t.Fatalf("%s: new req: %v", tc.name, err)
			}
			if tc.unknownLen {
				req.ContentLength = -1
			}
			for k, vals := range tc.headers {
				req.Header[k] = append([]string(nil), vals...)
			}
			resp, rtErr := rt.RoundTrip(req)
			if rtErr != nil {
				t.Fatalf("%s: RoundTrip error: %v", tc.name, rtErr)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != tc.wantStatus || calls.Load() != tc.wantCalls || req.Body != body || body.closed.Load() != 1 {
				t.Fatalf("%s: status=%d calls=%d origBody=%v closed=%d, want %d/%d/true/1", tc.name, resp.StatusCode, calls.Load(), req.Body == body, body.closed.Load(), tc.wantStatus, tc.wantCalls)
			}
		}
	})
}

func TestAirlockIssue3120R2DatedModelsTimestampsScalingAndProseBase64(t *testing.T) {
	t.Parallel()
	awsKey, openAIKey := testFakeAWSKey(), testR10SyntheticOpenAIKey()
	ghToken, highEntropyKey := testR10SyntheticGitHubToken(), testR10SyntheticHighEntropyKey()
	pdfB64 := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n"))
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))

	t.Run("dated_model_paths_allowed_and_secret_paths_blocked", func(t *testing.T) {
		t.Parallel()
		for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
			for _, target := range []string{
				"/v1/models/claude-3-7-sonnet-20250219",
				"/v1/models/claude-3-5-sonnet-20241022",
				"/v1/models/claude-sonnet-4-5-20250929",
				"/v1/models/gpt-4o-2024-11-20",
				"/v1/models/gemini-2.5-pro-preview-05-06",
			} {
				assertRawRequestStatusBothTransports(t, mode, http.MethodGet, target, nil, nil, http.StatusOK, 1)
			}
		}
		for _, tc := range []struct{ target, leak string }{
			{"/v1/models/claude-3-7-" + openAIKey, openAIKey},
			{"/v1/models/claude-20250219-" + ghToken, ghToken},
			{"/v1/models/" + awsKey, awsKey},
			{"/v1/models/" + highEntropyKey, highEntropyKey},
		} {
			assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, tc.target, nil, nil, http.StatusForbidden, 0, tc.leak)
		}
	})

	t.Run("unix_ms_timestamps_allowed_all_modes_and_real_cards_still_blocked", func(t *testing.T) {
		t.Parallel()
		jsonHdr := http.Header{"Content-Type": []string{"application/json"}}
		tsPayload := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"created_at":1768780800000,"updated_at":1769126400000}}`)
		for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
			assertRawRequestStatusBothTransports(t, mode, http.MethodPost, "/v1/chat/completions", jsonHdr, tsPayload, http.StatusOK, 1)
		}
		for _, raw := range []string{
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"visa":4532015112830366}}`,
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"mc":5555555555554444}}`,
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"amex":378282246310005}}`,
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"cn_id":110101199003074311}}`,
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"phone":13812345678}}`,
		} {
			assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", jsonHdr, []byte(raw), http.StatusForbidden, 0)
		}
	})

	t.Run("linear_compact_subscan_scaling_on_multi_tag_protocol_headers", func(t *testing.T) {
		t.Parallel()
		measureHeaderBytes := func(tagCount int, sep string) int {
			tags := make([]string, tagCount)
			for i := range tagCount {
				tags[i] = fmt.Sprintf("beta-feature-%02d-20250919", i)
			}
			var slots []textSlot
			appendProtocolHeaderValueSlots(strings.Join(tags, sep), &slots)
			total := 0
			for _, s := range slots {
				total += len(s.get())
			}
			return total
		}
		for _, sep := range []string{",", "-"} {
			b8, b16, b32, b64 := measureHeaderBytes(8, sep), measureHeaderBytes(16, sep), measureHeaderBytes(32, sep), measureHeaderBytes(64, sep)
			if r32, r64 := float64(b32)/float64(b16), float64(b64)/float64(b32); r32 > 2.3 || r64 > 2.3 {
				t.Fatalf("sep=%q non-linear slot growth: b8=%d b16=%d b32=%d b64=%d (r32=%.2f r64=%.2f)", sep, b8, b16, b32, b64, r32, r64)
			}
		}
		tags := make([]string, 32)
		for i := range 32 {
			tags[i] = fmt.Sprintf("beta-feature-%02d-20250919", i)
		}
		tags[16] = "cache_" + ghToken
		hdr := http.Header{"Content-Type": []string{"application/json"}, "Anthropic-Beta": []string{strings.Join(tags, ",")}}
		cleanBody := []byte(`{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hi"}]}`)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/messages", hdr, cleanBody, http.StatusForbidden, 0, ghToken)
	})

	t.Run("non_final_base64_prose_trailing_punctuation_allowed_and_secrets_blocked", func(t *testing.T) {
		t.Parallel()
		cleanCharset := chatMessagesBody(map[string]any{"role": "user", "content": "Read <data:text/plain;charset=utf-8;base64,SGk=>."})
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", cleanCharset)
		nonFinal := chatMessagesBody(map[string]any{"role": "user", "content": "Read data:text/plain;base64;note=one,SGk=."})
		assertAllowedCleanBothTransports(t, PolicyModeStandard, "/v1/chat/completions", nonFinal)
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", nonFinal)
		for _, tc := range []struct{ content, leak string }{
			{"Read data:application/pdf;base64;note=one," + pdfB64 + ".", ""},
			{"Read data:text/plain;base64;note=one," + pdfB64 + ".", ""},
			{"Read data:text/plain;base64;note=one," + b64SSN + ".", "123-45-6789"},
		} {
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", chatMessagesBody(map[string]any{"role": "user", "content": tc.content}), tc.leak)
		}
	})
}
