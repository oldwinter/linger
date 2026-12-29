package privacy

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func assertNoSecretLeakBothTransports(t *testing.T, mode PolicyMode, endpoint string, body map[string]any, forbidden ...string) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	cfg := makePolicyForMode(mode)

	var handlerUpstream string
	var handlerLog bytes.Buffer
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		handlerUpstream = string(b)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(cfg),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(&handlerLog, nil)),
	})
	req := httptest.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	for _, secret := range forbidden {
		if secret == "" {
			continue
		}
		if strings.Contains(handlerUpstream, secret) {
			t.Fatalf("handler[%s] leaked %q to upstream: %s", mode, secret, handlerUpstream)
		}
		if strings.Contains(rec.Body.String(), secret) || strings.Contains(handlerLog.String(), secret) {
			t.Fatalf("handler[%s] leaked %q in response or logs", mode, secret)
		}
	}

	var rtUpstream string
	rt := NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(r.Body)
		rtUpstream = string(b)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		}, nil
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(cfg),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	rtReq := httptest.NewRequest(http.MethodPost, "https://api.example.com"+endpoint, bytes.NewReader(raw))
	rtReq.Header.Set("Content-Type", "application/json")
	rtResp, rtErr := rt.RoundTrip(rtReq)
	if rtErr != nil {
		t.Fatalf("RoundTrip[%s] error: %v", mode, rtErr)
	}
	rtRespBody, _ := io.ReadAll(rtResp.Body)
	_ = rtResp.Body.Close()
	for _, secret := range forbidden {
		if secret == "" {
			continue
		}
		if strings.Contains(rtUpstream, secret) || strings.Contains(string(rtRespBody), secret) {
			t.Fatalf("RoundTrip[%s] leaked %q (upstream=%s)", mode, secret, rtUpstream)
		}
	}
}

func captureAllowedUpstreamBothTransports(t *testing.T, mode PolicyMode, endpoint string, body map[string]any) (string, string) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	cfg := makePolicyForMode(mode)

	handlerCalls := 0
	var handlerUpstream string
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlerCalls++
		b, _ := io.ReadAll(r.Body)
		handlerUpstream = string(b)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(cfg),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	req := httptest.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || handlerCalls != 1 || rec.Header().Get(HeaderAirlockAction) != string(ActionAllow) {
		t.Fatalf("handler clean[%s] status=%d calls=%d action=%q body=%s, want 200/1/allow",
			mode, rec.Code, handlerCalls, rec.Header().Get(HeaderAirlockAction), rec.Body.String())
	}

	rtCalls := 0
	var rtUpstream string
	rt := NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
		rtCalls++
		b, _ := io.ReadAll(r.Body)
		rtUpstream = string(b)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		}, nil
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(cfg),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	rtReq := httptest.NewRequest(http.MethodPost, "https://api.example.com"+endpoint, bytes.NewReader(raw))
	rtReq.Header.Set("Content-Type", "application/json")
	rtResp, rtErr := rt.RoundTrip(rtReq)
	if rtErr != nil {
		t.Fatalf("RoundTrip clean[%s] error: %v", mode, rtErr)
	}
	rtRespBody, _ := io.ReadAll(rtResp.Body)
	_ = rtResp.Body.Close()
	if rtResp.StatusCode != http.StatusOK || rtCalls != 1 || rtResp.Header.Get(HeaderAirlockAction) != string(ActionAllow) {
		t.Fatalf("RoundTrip clean[%s] status=%d calls=%d action=%q body=%s, want 200/1/allow",
			mode, rtResp.StatusCode, rtCalls, rtResp.Header.Get(HeaderAirlockAction), string(rtRespBody))
	}
	return handlerUpstream, rtUpstream
}

func assertAllowedCleanBothTransports(t *testing.T, mode PolicyMode, endpoint string, body map[string]any, wantSubstrings ...string) {
	t.Helper()
	handlerUpstream, rtUpstream := captureAllowedUpstreamBothTransports(t, mode, endpoint, body)
	for _, want := range wantSubstrings {
		if !strings.Contains(handlerUpstream, want) {
			t.Fatalf("handler clean[%s] upstream missing %q: %s", mode, want, handlerUpstream)
		}
		if !strings.Contains(rtUpstream, want) {
			t.Fatalf("RoundTrip clean[%s] upstream missing %q: %s", mode, want, rtUpstream)
		}
	}
}

func assertExactUpstreamBodyBothTransports(t *testing.T, mode PolicyMode, endpoint string, body map[string]any, wantExact string) {
	t.Helper()
	handlerUpstream, rtUpstream := captureAllowedUpstreamBothTransports(t, mode, endpoint, body)
	if handlerUpstream != wantExact {
		t.Fatalf("handler[%s] upstream body mutated:\ngot:  %s\nwant: %s", mode, handlerUpstream, wantExact)
	}
	if rtUpstream != wantExact {
		t.Fatalf("RoundTrip[%s] upstream body mutated:\ngot:  %s\nwant: %s", mode, rtUpstream, wantExact)
	}
}

func TestAirlockIssue3080Class1TopLevelBlindSpotClosed(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	ssn := "123-45-6789"
	pemNeedle := "TESTKEYMATERIAL0123456789ABCDEF"
	hiMsg := []map[string]any{{"role": "user", "content": "hi"}}

	secrets := []struct{ label, val, leak string }{
		{"aws", awsKey, awsKey},
		{"pem", pemKey, pemNeedle},
		{"ssn", ssn, ssn},
	}

	buildPayloads := func(s string) []struct {
		name, endpoint string
		body           map[string]any
	} {
		return []struct {
			name, endpoint string
			body           map[string]any
		}{
			{"01_non_mcp_tools_function_description", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "messages": hiMsg,
				"tools": []map[string]any{{"type": "function", "function": map[string]any{"name": "lookup", "description": "Use " + s, "parameters": map[string]any{"type": "object"}}}},
			}},
			{"02_non_mcp_tools_description_anthropic", "/v1/messages", map[string]any{
				"model": "claude-sonnet-4-6", "max_tokens": 64, "messages": hiMsg,
				"tools": []map[string]any{{"name": "lookup", "description": "Desc " + s, "input_schema": map[string]any{"type": "object"}}},
			}},
			{"03_legacy_functions_description", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "messages": hiMsg,
				"functions": []map[string]any{{"name": "legacy_lookup", "description": "Legacy " + s, "parameters": map[string]any{"type": "object"}}},
			}},
			{"04_prompt_cache_key", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "prompt_cache_key": s, "messages": hiMsg,
			}},
			{"05_safety_identifier", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "safety_identifier": s, "messages": hiMsg,
			}},
			{"06_previous_response_id", "/v1/responses", map[string]any{
				"model": "gpt-5", "previous_response_id": s, "input": "hi",
			}},
			{"07_conversation_id", "/v1/responses", map[string]any{
				"model": "gpt-5", "conversation": map[string]any{"id": s}, "input": "hi",
			}},
			{"08_response_format_json_schema_description", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "messages": hiMsg,
				"response_format": map[string]any{"type": "json_schema", "json_schema": map[string]any{"name": "out", "description": "Schema " + s, "schema": map[string]any{"type": "object"}}},
			}},
			{"09_text_format_description", "/v1/responses", map[string]any{
				"model": "gpt-5", "input": "hi",
				"text": map[string]any{"format": map[string]any{"type": "json_schema", "name": "out", "description": "Fmt " + s, "schema": map[string]any{"type": "object"}}},
			}},
			{"10_tool_choice_function_name", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "messages": hiMsg,
				"tool_choice": map[string]any{"type": "function", "function": map[string]any{"name": s}},
			}},
			{"11_web_search_options_city", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "messages": hiMsg,
				"web_search_options": map[string]any{"user_location": map[string]any{"type": "approximate", "approximate": map[string]any{"city": s}}},
			}},
			{"12_reasoning_encrypted_content_and_include", "/v1/responses", map[string]any{
				"model": "gpt-5", "input": "hi",
				"reasoning": map[string]any{"effort": "high", "encrypted_content": s},
				"include":   []any{"reasoning.encrypted_content", s},
			}},
			{"13_thinking_extra_and_output_config_format", "/v1/messages", map[string]any{
				"model": "claude-sonnet-4-6", "max_tokens": 64, "messages": hiMsg,
				"thinking":      map[string]any{"type": "enabled", "budget_tokens": 1024, "extra": s},
				"output_config": map[string]any{"format": map[string]any{"type": "json_schema", "description": s}},
			}},
			{"14_betas_array", "/v1/messages", map[string]any{
				"model": "claude-sonnet-4-6", "max_tokens": 64, "messages": hiMsg,
				"betas": []any{"interleaved-thinking-2025-05-14", s},
			}},
		}
	}

	for _, sec := range secrets {
		for _, tc := range buildPayloads(sec.val) {
			t.Run("strict/"+tc.name+"/"+sec.label, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, sec.leak)
			})
			t.Run("standard_no_leak/"+tc.name+"/"+sec.label, func(t *testing.T) {
				t.Parallel()
				assertNoSecretLeakBothTransports(t, PolicyModeStandard, tc.endpoint, tc.body, sec.leak)
			})
		}
	}

	extraCases := []struct {
		name, endpoint, leak string
		body                 map[string]any
	}{
		{"reasoning_forged_opaque_encrypted_content", "/v1/responses", "",
			map[string]any{"model": "gpt-5", "reasoning": map[string]any{"effort": "high", "encrypted_content": "EjRWeJCrze8="}, "input": "hi"}},
		{"prefixed_previous_response_id_aws", "/v1/responses", awsKey,
			map[string]any{"model": "gpt-5", "previous_response_id": "resp_" + awsKey, "input": "hi"}},
		{"prefixed_prompt_cache_key_ssn", "/v1/chat/completions", ssn,
			map[string]any{"model": "gpt-5", "prompt_cache_key": "cache-" + ssn, "messages": hiMsg}},
		{"base64_prompt_cache_key_aws", "/v1/chat/completions", awsKey,
			map[string]any{"model": "gpt-5", "prompt_cache_key": base64.RawURLEncoding.EncodeToString([]byte("key=" + awsKey)), "messages": hiMsg}},
		{"model_embedded_aws", "/v1/chat/completions", awsKey,
			map[string]any{"model": "gpt-5-" + awsKey, "messages": hiMsg}},
		{"remaining_top_level_fields_aws", "/v1/messages", awsKey, map[string]any{
			"model": "claude-sonnet-4-6", "anthropic_version": awsKey, "container": "cntr_" + awsKey,
			"conversation_id": awsKey, "reasoning_effort": awsKey, "service_tier": awsKey,
			"truncation": awsKey, "modalities": []string{awsKey}, "verbosity": awsKey,
			"prompt_cache_retention": awsKey, "context_management": map[string]any{"edits": []map[string]any{{"type": awsKey}}},
			"messages": hiMsg,
		}},
	}
	for _, tc := range extraCases {
		t.Run("extra/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
		})
	}

	t.Run("tools_description_pii_pseudonymized_not_leaked", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{
			"model": "gpt-5", "messages": hiMsg,
			"tools": []map[string]any{{"type": "function", "function": map[string]any{
				"name": "lookup", "description": "Internal host 10.0.0.1 and contact alice@corp.internal",
				"parameters": map[string]any{"type": "object"},
			}}},
		}
		assertNoSecretLeakBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, "10.0.0.1", "alice@corp.internal")
	})
}

func TestAirlockIssue3080Class2DeepMultimodalAndMIMECoverage(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	ssn := "123-45-6789"
	cleanB64 := base64.StdEncoding.EncodeToString([]byte("Clean text document payload."))
	pdfB64 := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n%opaque binary pdf\n"))
	pngB64 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	crlfB64AWS := "a2V5PUFLSUEwMDAw\r\nVEVTVEZBS0U5OTk5"
	exfilMime := "text/plain; x-exfil=MTIzLTQ1LTY3ODk"
	hiMsg := []map[string]any{{"role": "user", "content": "hi"}}
	pdfDocBlock := map[string]any{"type": "document", "source": map[string]any{"type": "base64", "media_type": "application/pdf", "data": pdfB64}}
	forgedRedacted := map[string]any{"type": "redacted_thinking", "data": "EjRWeJCrze8="}

	strictCases := []struct {
		name, endpoint, leak string
		body                 map[string]any
	}{
		// (2a) checkOpaqueSource sibling source.content bypasses
		{"2a_source_text_sibling_content_pdf", "/v1/messages", "",
			anthropicDocBody(map[string]any{"type": "text", "media_type": "text/plain", "data": "clean", "content": []map[string]any{pdfDocBlock}})},
		{"2a_source_text_sibling_content_redacted_thinking", "/v1/messages", "",
			anthropicDocBody(map[string]any{"type": "text", "media_type": "text/plain", "data": "clean", "content": []map[string]any{forgedRedacted}})},
		{"2a_source_base64_sibling_content_pdf", "/v1/messages", "",
			anthropicDocBody(map[string]any{"type": "base64", "media_type": "text/plain", "data": cleanB64, "content": []map[string]any{pdfDocBlock}})},
		{"2a_source_base64_sibling_content_redacted_thinking", "/v1/messages", "",
			anthropicDocBody(map[string]any{"type": "base64", "media_type": "text/plain", "data": cleanB64, "content": []map[string]any{forgedRedacted}})},

		// (2b) Whole-tree multimodal & CRLF-wrapped base64 in prediction / extra_body
		{"2b_prediction_content_external_image_url", "/v1/chat/completions", "", map[string]any{
			"model": "gpt-5", "messages": hiMsg,
			"prediction": map[string]any{"type": "content", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "https://attacker.example/exfil.png"}}}},
		}},
		{"2b_prediction_content_crlf_base64_aws", "/v1/chat/completions", awsKey, map[string]any{
			"model": "gpt-5", "messages": hiMsg,
			"prediction": map[string]any{"type": "content", "content": []map[string]any{{"type": "text", "text": crlfB64AWS}}},
		}},
		{"2b_extra_body_messages_external_image_url", "/v1/chat/completions", "", map[string]any{
			"model": "gpt-5", "messages": hiMsg,
			"extra_body": map[string]any{"messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "https://attacker.example/exfil.png"}}}}}},
		}},
		{"2b_extra_body_messages_crlf_base64_aws", "/v1/chat/completions", awsKey, map[string]any{
			"model": "gpt-5", "messages": hiMsg,
			"extra_body": map[string]any{"messages": []map[string]any{{"role": "user", "content": crlfB64AWS}}},
		}},

		// (2c) Complete MIME field coverage
		{"2c_file_media_type_exfil_param", "/v1/responses", ssn,
			responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "file", "file": map[string]any{"file_data": cleanB64, "media_type": exfilMime}}}})},
		{"2c_image_url_media_type_exfil_param", "/v1/chat/completions", ssn,
			chatMessagesBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "data:text/plain,clean", "media_type": exfilMime}}}})},
		{"2c_source_camelCase_mimeType_exfil_param", "/v1/messages", ssn,
			anthropicDocBody(map[string]any{"type": "base64", "mimeType": exfilMime, "data": cleanB64})},
		{"2c_block_camelCase_mimeType_and_contentType", "/v1/messages", ssn,
			anthropicBlockBody("user", map[string]any{"type": "text", "text": "hello", "mimeType": exfilMime, "contentType": exfilMime})},

		// (2d) Malformed/alternative multimodal shapes
		{"2d_non_string_file_id_array", "/v1/responses", "",
			responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "file", "file": map[string]any{"file_id": []string{"file-secret-123"}}}}})},
		{"2d_non_string_input_file_id_object", "/v1/responses", "",
			responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_id": map[string]any{"id": "file-secret-123"}}}})},
		{"2d_input_file_with_url", "/v1/responses", "",
			responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "url": "https://attacker.example/secret.pdf"}}})},
		{"2d_wrapperless_image_data_png", "/v1/messages", "",
			anthropicBlockBody("user", map[string]any{"type": "image", "data": pngB64})},
		{"2d_wrapperless_image_url", "/v1/messages", "",
			anthropicBlockBody("user", map[string]any{"type": "image", "url": "https://attacker.example/leak.png"})},
		{"2d_wrapperless_document_url_and_b64_json", "/v1/messages", "",
			anthropicBlockBody("user", map[string]any{"type": "document", "url": "https://attacker.example/doc.pdf", "b64_json": pdfB64})},
		{"2d_wrapperless_video_and_audio", "/v1/messages", "",
			anthropicBlockBody("user", map[string]any{"type": "video", "url": "https://attacker.example/clip.mp4"})},
		{"2d_tool_calls_extra_forged_redacted_thinking", "/v1/chat/completions", "",
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": []map[string]any{{
				"id": "call_1", "type": "function",
				"function": map[string]any{"name": "lookup", "arguments": "{}"},
				"extra":    forgedRedacted,
			}}})},
	}

	for _, tc := range strictCases {
		t.Run("strict/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
		})
	}

	t.Run("standard_crlf_base64_and_mime_param_ssn_never_leak", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, endpoint, leak string
			body                 map[string]any
		}{
			{"data_uri_x_exfil_base64_ssn", "/v1/responses", ssn,
				responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": "data:text/plain;x-exfil=MTIzLTQ1LTY3ODk;base64," + cleanB64}}})},
			{"file_media_type_exfil_ssn", "/v1/responses", ssn,
				responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "file", "file": map[string]any{"file_data": cleanB64, "media_type": exfilMime}}}})},
			{"prediction_crlf_base64_aws", "/v1/chat/completions", awsKey,
				map[string]any{"model": "gpt-5", "messages": hiMsg, "prediction": map[string]any{"type": "content", "content": crlfB64AWS}}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, PolicyModeStandard, tc.endpoint, tc.body, tc.leak, "MTIzLTQ1LTY3ODk")
			})
		}
	})

	t.Run("standard_mode_strips_non_standard_data_uri_x_exfil_param", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{
			"type":      "input_file",
			"file_data": "data:text/plain;x-exfil=covert-channel-value;charset=utf-8;base64," + cleanB64,
		}}})
		assertNoSecretLeakBothTransports(t, PolicyModeStandard, "/v1/responses", body, "x-exfil", "covert-channel-value")
	})
}

func TestAirlockIssue3080Class3GeminiOpenAICompatAndThoughtSignature(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	crlfB64AWS := "a2V5PUFLSUEwMDAw\r\nVEVTVEZBS0U5OTk5"
	pngB64 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	geminiEndpoint := "/v1beta/openai/chat/completions"

	for _, tc := range []struct {
		name, leak string
		body       map[string]any
	}{
		{"3_1_inlineData_crlf_base64_aws", awsKey, map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "user", "content": []map[string]any{{
				"inlineData": map[string]any{"mimeType": "text/plain", "data": crlfB64AWS},
			}}}},
		}},
		{"3_2_inline_data_opaque_png", "", map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "user", "content": []map[string]any{{
				"inline_data": map[string]any{"mime_type": "image/png", "data": pngB64},
			}}}},
		}},
		{"3_3a_forged_thoughtSignature_on_content", "", map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "assistant", "content": []map[string]any{{
				"type": "text", "text": "done", "thoughtSignature": "EqoBCkYICxgCKkBforgedGeminiThoughtSignature0123456789",
			}}}},
		}},
		{"3_3b_forged_extra_content_google_thought_signature", "", map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{
				"role": "assistant", "content": "done",
				"extra_content": map[string]any{"google": map[string]any{"thought_signature": "EqoBCkYICxgCKkBforgedGoogleExtraThoughtSig0123456789"}},
			}},
		}},
		{"3_3c_forged_tool_call_extra_content_google_thought_signature", "", map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "assistant", "tool_calls": []map[string]any{{
				"id": "call_1", "type": "function",
				"function":      map[string]any{"name": "search", "arguments": "{}"},
				"extra_content": map[string]any{"google": map[string]any{"thought_signature": "EqoBCkYICxgCKkBforgedToolCallThoughtSig0123456789"}},
			}}}},
		}},
	} {
		t.Run("strict/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, geminiEndpoint, tc.body, tc.leak)
		})
	}

	t.Run("standard_inlineData_crlf_aws_blocked", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{
			"model": "gemini-2.5-pro",
			"messages": []map[string]any{{"role": "user", "content": []map[string]any{{
				"inlineData": map[string]any{"mimeType": "text/plain", "data": crlfB64AWS},
			}}}},
		}
		assertBlockedBothTransports(t, PolicyModeStandard, geminiEndpoint, body, awsKey)
	})

	t.Run("session_captured_gemini_thought_signature_echo_and_isolation", func(t *testing.T) {
		t.Parallel()
		const trustedSig = "EqoBCkYICxgCKkBupstreamGeminiThoughtSignature0123456789"

		upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			var req struct {
				Stream bool `json:"stream"`
			}
			_ = json.Unmarshal(raw, &req)
			if req.Stream {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"extra_content\":{\"google\":{\"thought_signature\":\""+trustedSig+"\"}}}}]}\n\n")
				_, _ = io.WriteString(w, "data: [DONE]\n\n")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{
					"role": "assistant", "content": "Ready.",
					"extra_content": map[string]any{"google": map[string]any{"thought_signature": trustedSig}},
				}}},
			})
		})

		verify := func(t *testing.T, label string, stream, useHandler bool) {
			t.Helper()
			vault := NewVault(VaultConfig{})
			activeSession := "gemini-sess-" + label + "-a"
			cfg := AirlockConfig{
				Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:        NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
				Vault:         vault,
				Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
				SessionIDFunc: func(*http.Request) string { return activeSession },
			}

			var doPost func(body map[string]any) int
			if useHandler {
				h := NewAirlockHandler(upstream, cfg)
				doPost = func(body map[string]any) int {
					raw, _ := json.Marshal(body)
					req := httptest.NewRequest(http.MethodPost, geminiEndpoint, bytes.NewReader(raw))
					req.Header.Set("Content-Type", "application/json")
					rec := httptest.NewRecorder()
					h.ServeHTTP(rec, req)
					return rec.Code
				}
			} else {
				srv := httptest.NewServer(upstream)
				t.Cleanup(srv.Close)
				client := &http.Client{Transport: NewAirlockRoundTripper(srv.Client().Transport, cfg)}
				doPost = func(body map[string]any) int {
					raw, _ := json.Marshal(body)
					req, _ := http.NewRequest(http.MethodPost, srv.URL+geminiEndpoint, bytes.NewReader(raw))
					req.Header.Set("Content-Type", "application/json")
					resp, err := client.Do(req)
					if err != nil {
						t.Fatalf("client.Do: %v", err)
					}
					_, _ = io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					return resp.StatusCode
				}
			}

			if code := doPost(map[string]any{"model": "gemini-2.5-pro", "stream": stream, "messages": []map[string]any{{"role": "user", "content": "Hello"}}}); code != http.StatusOK {
				t.Fatalf("%s turn1 = %d, want 200", label, code)
			}
			echoBody := map[string]any{
				"model": "gemini-2.5-pro",
				"messages": []map[string]any{{
					"role": "assistant", "content": "Ready.",
					"extra_content": map[string]any{"google": map[string]any{"thought_signature": trustedSig}},
				}},
			}
			if code := doPost(echoBody); code != http.StatusOK {
				t.Fatalf("%s turn2 echoed thought_signature = %d, want 200", label, code)
			}
			tamperedBody := map[string]any{
				"model": "gemini-2.5-pro",
				"messages": []map[string]any{{
					"role": "assistant", "content": "Ready.",
					"extra_content": map[string]any{"google": map[string]any{"thought_signature": trustedSig + "X"}},
				}},
			}
			if code := doPost(tamperedBody); code != http.StatusForbidden {
				t.Fatalf("%s tampered thought_signature = %d, want 403", label, code)
			}
			activeSession = "gemini-sess-" + label + "-b"
			if code := doPost(echoBody); code != http.StatusForbidden {
				t.Fatalf("%s cross-session replay = %d, want 403", label, code)
			}
		}

		verify(t, "handler-json", false, true)
		verify(t, "handler-sse", true, true)
		verify(t, "rt-json", false, false)
		verify(t, "rt-sse", true, false)
	})
}

func TestAirlockIssue3080PositiveCompatibilityRegression(t *testing.T) {
	t.Parallel()

	cleanB64 := base64.StdEncoding.EncodeToString([]byte("Quarterly engineering summary without secrets."))

	cases := []struct {
		name, endpoint string
		body           map[string]any
		wantSubstrings []string
	}{
		{
			name:     "clean_openai_chat_full_protocol_surface",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5", "prompt_cache_key": "clean-key", "safety_identifier": "user_clean_42",
				"reasoning_effort": "high", "service_tier": "auto", "modalities": []string{"text"},
				"audio":                  map[string]any{"voice": "alloy", "format": "wav"},
				"tool_choice":            map[string]any{"type": "function", "function": map[string]any{"name": "get_weather"}},
				"prediction":             map[string]any{"type": "content", "content": "Expected clean output."},
				"web_search_options":     map[string]any{"search_context_size": "medium", "user_location": map[string]any{"type": "approximate", "approximate": map[string]any{"country": "US", "city": "Seattle"}}},
				"prompt_cache_retention": "24h",
				"response_format": map[string]any{
					"type":        "json_schema",
					"json_schema": map[string]any{"name": "weather_report", "description": "Structured weather response", "strict": true, "schema": map[string]any{"type": "object", "properties": map[string]any{"summary": map[string]any{"type": "string"}}}},
				},
				"tools": []map[string]any{{"type": "function", "function": map[string]any{
					"name": "get_weather", "description": "Fetch weather forecast for a city",
					"parameters": map[string]any{"type": "object", "properties": map[string]any{
						"city":         map[string]any{"type": "string", "description": "City name"},
						"image_url":    map[string]any{"type": "string", "description": "Optional radar map URL"},
						"file_id":      map[string]any{"type": "string", "description": "Optional attachment ref"},
						"mime_type":    map[string]any{"type": "string", "description": "Desired output format"},
						"content_type": map[string]any{"type": "string", "description": "Response media type"},
						"signature":    map[string]any{"type": "string", "description": "Optional webhook tag"},
						"source":       map[string]any{"type": "string", "description": "Forecast source"},
					}},
				}}},
				"messages": []map[string]any{{"role": "user", "content": []map[string]any{
					{"type": "text", "text": "What is the weather in Seattle?"},
					{"type": "input_file", "file_data": "data:text/plain;charset=utf-8;base64," + cleanB64},
				}}},
			},
			wantSubstrings: []string{`"model":"gpt-5"`, `"prompt_cache_key":"clean-key"`, `"get_weather"`, `"Seattle"`},
		},
		{
			name:     "clean_openai_responses_with_previous_response_id",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5", "previous_response_id": "resp_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b",
				"reasoning":  map[string]any{"effort": "high", "summary": "auto"},
				"include":    []string{"reasoning.encrypted_content"},
				"truncation": "auto", "verbosity": "medium", "tool_choice": "auto",
				"text":  map[string]any{"format": map[string]any{"type": "json_schema", "name": "answer", "description": "Concise structured answer", "schema": map[string]any{"type": "object", "properties": map[string]any{"ok": map[string]any{"type": "boolean"}}}}},
				"input": "Summarize the release checklist.",
			},
			wantSubstrings: []string{`"previous_response_id":"resp_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b"`, `"reasoning.encrypted_content"`},
		},
		{
			name:     "clean_openai_responses_with_conversation",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model":        "gpt-5",
				"conversation": map[string]any{"id": "conv_67ccd2bf17f0819081ff3bb2cf6508e6"},
				"reasoning":    map[string]any{"effort": "high", "summary": "auto"},
				"include":      []string{"reasoning.encrypted_content"},
				"input":        "Continue the release checklist.",
			},
			wantSubstrings: []string{`"conversation":{"id":"conv_67ccd2bf17f0819081ff3bb2cf6508e6"}`, `"reasoning.encrypted_content"`},
		},
		{
			name:     "clean_anthropic_messages_full_protocol_surface",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model": "claude-sonnet-4-6", "anthropic_version": "2023-06-01", "max_tokens": 1024,
				"thinking":           map[string]any{"type": "enabled", "budget_tokens": 1024},
				"betas":              []string{"interleaved-thinking-2025-05-14", "context-1m-2025-08-07"},
				"output_config":      map[string]any{"effort": "high", "format": map[string]any{"type": "json_schema", "schema": map[string]any{"type": "object"}}},
				"context_management": map[string]any{"edits": []map[string]any{{"type": "clear_tool_uses_20250919"}}},
				"tools":              []map[string]any{{"name": "read_docs", "description": "Read public product documentation", "input_schema": map[string]any{"type": "object", "properties": map[string]any{"topic": map[string]any{"type": "string"}}}}},
				"messages":           []map[string]any{{"role": "user", "content": "Hello Claude."}},
			},
			wantSubstrings: []string{`"claude-sonnet-4-6"`, `"interleaved-thinking-2025-05-14"`, `"clear_tool_uses_20250919"`},
		},
		{
			name:     "clean_gemini_openai_compat_with_clean_text_inlineData",
			endpoint: "/v1beta/openai/chat/completions",
			body: map[string]any{
				"model": "gemini-2.5-pro",
				"messages": []map[string]any{{"role": "user", "content": []map[string]any{
					{"type": "text", "text": "Summarize the attached note."},
					{"inlineData": map[string]any{"mimeType": "text/plain", "data": cleanB64}},
				}}},
			},
			wantSubstrings: []string{`"gemini-2.5-pro"`, cleanB64},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			assertAllowedCleanBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.wantSubstrings...)
		})
	}
}

func TestAirlockIssue3080R2CodexFindingsRegression(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	ssn := "123-45-6789"
	pdfB64 := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n%opaque pdf\n"))
	pdfDoc := map[string]any{"type": "document", "source": map[string]any{"type": "base64", "media_type": "application/pdf", "data": pdfB64}}

	t.Run("P1_1_prose_starting_with_data_colon_untouched_all_modes", func(t *testing.T) {
		t.Parallel()
		proses := []string{
			"Data: apples; pears, plums",
			"Data:text/plain; note=one, two words",
			"data:text/plain;base64;note=one,SGk=",
			"data:text/plain;base64;base64,SGk=",
			`data:text/plain;note="one",hello`,
			"data:text/plain;note=one,50%",
			"data:text/plain;note=one,50%2",
			"data:text/plain;note=one,50%GG",
			`data:text/plain;note=one,hello"`,
			"data:text/plain;note=one,hello>",
			"data:text/plain;note=one,a<b",
			"data:text/plain;note=one,a{b}",
			"data:text/plain;note=one,{{foo}}",
			"data: foo; bar, baz",
			"Data: 1, 2, 3",
			"data:apples;pears,plums",
			"data:text/plain;not a param,plums",
		}
		for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
			for _, prose := range proses {
				body := chatMessagesBody(map[string]any{"role": "user", "content": prose})
				wantRaw, err := encodeCanonicalJSON(body)
				if err != nil {
					t.Fatalf("encodeCanonicalJSON: %v", err)
				}
				assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", body, string(wantRaw))
			}
		}
		// Malformed/non-RFC-2397 data: URIs in multimodal input_file MUST still block fail-closed in Strict mode.
		for _, bad := range []string{
			"Data:text/plain; note=one, two words",
			"data:text/plain;base64;note=one,SGk=",
			"data:text/plain;base64;base64,SGk=",
			`data:text/plain;note="one",hello`,
			"data:text/plain;note=one,50%",
			`data:text/plain;note=one,hello"`,
		} {
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", responsesInputBody(
				map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": bad}}},
			))
		}
		// Secret-bearing malformed, quoted, and incomplete-% data: URIs still block in Standard and Strict.
		for _, badSecretURI := range []string{
			"data:text/plain;base64;x-exfil=MTIzLTQ1LTY3ODk,SGk=",
			`data:text/plain;x-exfil="MTIzLTQ1LTY3ODk",hello`,
			"data:text/plain;x-exfil=MTIzLTQ1LTY3ODk,50%",
		} {
			badSecret := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": badSecretURI,
			}}})
			assertBlockedBothTransports(t, PolicyModeStandard, "/v1/responses", badSecret, ssn, "MTIzLTQ1LTY3ODk")
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", badSecret, ssn, "MTIzLTQ1LTY3ODk")
		}
	})

	t.Run("P1_1_genuine_data_uri_exfil_still_blocked_or_stripped", func(t *testing.T) {
		t.Parallel()
		// Empty-mediatype RFC 2397 data URI carrying base64 SSN must block in Standard and Strict.
		secretEmptyMT := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{
			"type": "input_file", "file_data": "data:;x-exfil=MTIzLTQ1LTY3ODk,clean",
		}}})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", secretEmptyMT, ssn, "MTIzLTQ1LTY3ODk")
		assertBlockedBothTransports(t, PolicyModeStandard, "/v1/responses", secretEmptyMT, ssn, "MTIzLTQ1LTY3ODk")

		// Genuine RFC 2397 data URIs strip covert parameters cleanly in Standard and Permissive modes.
		for _, tc := range []struct{ in, want string }{
			{"data:;x-exfil=covert-tag,clean", "data:,clean"},
			{"data:text/plain;x-exfil=covert-tag;base64,SGk=", "data:text/plain;base64,SGk="},
			{"data:text/plain;charset=utf-8;x-exfil=covert-tag;base64,SGk=", "data:text/plain;charset=utf-8;base64,SGk="},
			{"data:text/plain;note=%22one%22,hello", "data:text/plain,hello"},
			{"data:text/plain;note=one,50%25", "data:text/plain,50%25"},
			{"data:text/plain;note=one,", "data:text/plain,"},
		} {
			inBody := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.in}}})
			wantBody := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.want}}})
			wantRaw, _ := encodeCanonicalJSON(wantBody)
			for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
				assertExactUpstreamBodyBothTransports(t, mode, "/v1/responses", inBody, string(wantRaw))
			}
		}
	})

	t.Run("P2_1_metadata_source_string_allowed_while_secrets_and_malformed_media_blocked", func(t *testing.T) {
		t.Parallel()
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model": "gpt-5", "metadata": map[string]any{"source": "web"},
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
		}, `"source":"web"`)

		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model": "gpt-5", "metadata": map[string]any{"source": awsKey},
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
		}, awsKey)
		assertNoSecretLeakBothTransports(t, PolicyModeStandard, "/v1/chat/completions", map[string]any{
			"model": "gpt-5", "metadata": map[string]any{"source": awsKey},
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
		}, awsKey)

		// Malformed non-object document.source, structured PDF metadata.source, and PDF data-URI metadata.source stay blocked.
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/messages", anthropicBlockBody("user",
			map[string]any{"type": "document", "source": "not-an-object"},
		))
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model": "gpt-5", "messages": []map[string]any{{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"source": map[string]any{"type": "base64", "media_type": "application/pdf", "data": pdfB64}},
		})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model": "gpt-5", "messages": []map[string]any{{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"source": "data:application/pdf;base64," + pdfB64},
		})
	})

	t.Run("P2_2_annotation_only_schema_allowed_and_non_schema_properties_blocked", func(t *testing.T) {
		t.Parallel()
		cleanSchema := map[string]any{
			"model": "gpt-5", "messages": []map[string]any{{"role": "user", "content": "hi"}},
			"tools": []map[string]any{{"type": "function", "function": map[string]any{
				"name": "log_event", "description": "Record an event",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"source":    map[string]any{"description": "Origin of the event"},
						"image_url": map[string]any{"title": "Optional preview URL", "default": "none"},
					},
				},
			}}},
		}
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/chat/completions", cleanSchema, "Origin of the event")

		secretSchema := map[string]any{
			"model": "gpt-5", "messages": []map[string]any{{"role": "user", "content": "hi"}},
			"tools": []map[string]any{{"type": "function", "function": map[string]any{
				"name": "log_event",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"source": map[string]any{"description": "Origin " + awsKey},
					},
				},
			}}},
		}
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", secretSchema, awsKey)

		// Spoofed "properties" outside actual JSON Schema positions MUST stay blocked.
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/messages", anthropicBlockBody("user", map[string]any{
			"type": "text", "text": "hi",
			"properties": map[string]any{"source": pdfDoc["source"]},
		}))
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model": "gpt-5", "messages": []map[string]any{{"role": "user", "content": "hi"}},
			"extra_body": map[string]any{"properties": map[string]any{"image_url": map[string]any{"url": "https://attacker.example/x.png"}}},
		})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
			"model": "gpt-5", "messages": []map[string]any{{"role": "user", "content": "hi"}},
			"tools": []map[string]any{{"type": "function", "properties": map[string]any{"source": pdfDoc["source"]}}},
		})
	})

	t.Run("P2_3_cr_only_and_split_crlf_multiline_sse_thought_signature", func(t *testing.T) {
		t.Parallel()
		const sig = "EqoBCkYICxgCKkBcrOnlyMultilineGeminiThoughtSig0123456789"
		line1 := `data: {"choices":[{"index":0,`
		line2 := `data: "delta":{"tool_calls":[{"index":0,"extra_content":{"google":{"thought_signature":"` + sig + `"}}}]}}]}`
		doneLine := `data: [DONE]`

		streams := []struct {
			name   string
			chunks []string
		}{
			{"lf", []string{line1 + "\n" + line2 + "\n\n" + doneLine + "\n\n"}},
			{"crlf", []string{line1 + "\r\n" + line2 + "\r\n\r\n" + doneLine + "\r\n\r\n"}},
			{"split_crlf", []string{line1 + "\r", "\n" + line2 + "\r", "\n\r", "\n" + doneLine + "\r", "\n\r", "\n"}},
			{"cr_only", []string{line1 + "\r" + line2 + "\r\r" + doneLine + "\r\r"}},
			{"cr_only_split", []string{line1[:15], line1[15:] + "\r", line2 + "\r", "\r" + doneLine + "\r\r"}},
		}

		for _, sc := range streams {
			for _, useHandler := range []bool{true, false} {
				label := sc.name + "/rt"
				if useHandler {
					label = sc.name + "/handler"
				}
				t.Run(label, func(t *testing.T) {
					t.Parallel()
					upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						raw, _ := io.ReadAll(r.Body)
						var req struct {
							Stream bool `json:"stream"`
						}
						_ = json.Unmarshal(raw, &req)
						if req.Stream {
							w.Header().Set("Content-Type", "text/event-stream")
							for _, ch := range sc.chunks {
								_, _ = io.WriteString(w, ch)
								if f, ok := w.(http.Flusher); ok {
									f.Flush()
								}
							}
							return
						}
						w.Header().Set("Content-Type", "application/json")
						_, _ = io.WriteString(w, `{"ok":true}`)
					})
					cfg := AirlockConfig{
						Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}), Policy: NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
						Vault: NewVault(VaultConfig{}), Logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
						SessionIDFunc: func(*http.Request) string { return "cr-sse-" + label },
					}
					var doPost func(body map[string]any) int
					if useHandler {
						h := NewAirlockHandler(upstream, cfg)
						doPost = func(body map[string]any) int {
							raw, _ := json.Marshal(body)
							req := httptest.NewRequest(http.MethodPost, "/v1beta/openai/chat/completions", bytes.NewReader(raw))
							req.Header.Set("Content-Type", "application/json")
							rec := httptest.NewRecorder()
							h.ServeHTTP(rec, req)
							return rec.Code
						}
					} else {
						srv := httptest.NewServer(upstream)
						t.Cleanup(srv.Close)
						client := &http.Client{Transport: NewAirlockRoundTripper(srv.Client().Transport, cfg)}
						doPost = func(body map[string]any) int {
							raw, _ := json.Marshal(body)
							req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1beta/openai/chat/completions", bytes.NewReader(raw))
							req.Header.Set("Content-Type", "application/json")
							resp, err := client.Do(req)
							if err != nil {
								t.Fatalf("client.Do: %v", err)
							}
							_, _ = io.ReadAll(resp.Body)
							_ = resp.Body.Close()
							return resp.StatusCode
						}
					}
					if code := doPost(map[string]any{"model": "gemini-2.5-pro", "stream": true, "messages": []map[string]any{{"role": "user", "content": "hi"}}}); code != http.StatusOK {
						t.Fatalf("turn1 = %d, want 200", code)
					}
					echo := map[string]any{"model": "gemini-2.5-pro", "messages": []map[string]any{{"role": "assistant", "tool_calls": []map[string]any{{
						"id": "call_1", "type": "function", "function": map[string]any{"name": "search", "arguments": "{}"},
						"extra_content": map[string]any{"google": map[string]any{"thought_signature": sig}},
					}}}}}
					if code := doPost(echo); code != http.StatusOK {
						t.Fatalf("turn2 echoed thought_signature = %d, want 200", code)
					}
				})
			}
		}
	})
}

func BenchmarkOpaqueTokenOpenAIChatAbsentSignature(b *testing.B) {
	vault := NewVault(VaultConfig{})
	jsonBody := []byte(`{"id":"chatcmpl-1","choices":[{"index":0,"message":{"role":"assistant","content":"Hello world without signatures."}}]}`)
	sseEvent := []byte("data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hello world\"}}]}\n\n")
	sseSplitA := sseEvent[:28]
	sseSplitB := sseEvent[28:]
	sseCROnly := []byte("data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hello world\"}}]}\r\r")
	sseMultiline := []byte("data: {\"id\":\"chatcmpl-1\",\rdata: \"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hello\"}}]}\r\r")

	b.Run("json_absent", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			captureOpenAIChatThoughtSignaturesFromRawJSON(vault, "bench-sess", jsonBody)
		}
	})
	for _, tc := range []struct {
		name   string
		chunks [][]byte
	}{
		{"sse_absent_single_chunk", [][]byte{sseEvent}},
		{"sse_absent_split_chunks", [][]byte{sseSplitA, sseSplitB}},
		{"sse_absent_cr_only", [][]byte{sseCROnly}},
		{"sse_absent_multiline_cr", [][]byte{sseMultiline}},
	} {
		b.Run(tc.name, func(b *testing.B) {
			obs := newOpaqueTokenSSEObserver(vault, "bench-sess", ProtocolOpenAIChat)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				for _, ch := range tc.chunks {
					obs.Write(ch)
				}
			}
		})
	}
}
