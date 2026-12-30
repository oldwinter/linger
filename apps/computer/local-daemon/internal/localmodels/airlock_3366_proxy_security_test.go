package localmodels

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testProxy3366BuildJWTWithSig(payloadJSON, sig string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(payloadJSON))
	return hdr + "." + pay + "." + sig
}

func TestExternalGatewayProxyIssue3366FourteenValidShortAgentIDs(t *testing.T) {
	t.Parallel()

	shortAgentIDs := []string{
		"dsh-3265-verify", "agent-01-prod", "agent-42", "bot-alpha", "bot-beta-2",
		"worker-us-east-1", "reviewer-01", "coder-2026-q4", "qa-runner-99",
		"actor-4564741491b3c2ff3aa471e6d67c5b4c", "ops-canary-01", "planner-v2-main",
		"auditor-sec-01", "release-mgr-v3",
	}

	var calls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer up.Close()

	extProxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, up),
		Airlock:      &extgwStubAirlockProvider{active: true, cfg: makeR9StrictAirlockConfig()},
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer extProxy.Close()

	client := &http.Client{Timeout: 5 * time.Second}
	chatBody := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	anthBody := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`

	for _, id := range shortAgentIDs {
		lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
			ShortAgentID:          id,
			ConversationSessionID: "conv-3366-" + id,
		})
		if err != nil {
			t.Fatalf("RegisterOperation(%s): %v", id, err)
		}
		for _, tc := range []struct{ ep, body string }{
			{"/v1/chat/completions", chatBody},
			{"/v1/messages", anthBody},
		} {
			req, err := http.NewRequest(http.MethodPost, "http://"+extProxy.Addr()+"/p/"+lease.CapabilityToken()+tc.ep, bytes.NewBufferString(tc.body))
			if err != nil {
				lease.Revoke()
				t.Fatalf("new req(%s %s): %v", id, tc.ep, err)
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				lease.Revoke()
				t.Fatalf("Do(%s %s): %v", id, tc.ep, err)
			}
			b, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				lease.Revoke()
				t.Fatalf("ShortAgentID=%s ep=%s status=%d body=%s, want 200", id, tc.ep, resp.StatusCode, string(b))
			}
		}
		lease.Revoke()
	}
	if calls.Load() != int32(len(shortAgentIDs)*2) {
		t.Fatalf("upstream calls=%d, want %d", calls.Load(), len(shortAgentIDs)*2)
	}
}

func TestByokAndExternalGatewayProxyIssue3366All13Defects(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	ssn := "123-45-6789"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	cleanAnthropic := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64AWSRawURL := base64.RawURLEncoding.EncodeToString([]byte(awsKey))
	b64SSNRawURL := base64.RawURLEncoding.EncodeToString([]byte(ssn))
	b64SSN := "MTIzLTQ1LTY3ODk="
	pngDataURI := "data:image/png;base64,iVBORw0KGgo="

	f1Pad55 := strings.Repeat("hello=", 55)
	f2Pad1400Semi := strings.Repeat("hello;", 1400) + "v1.aMTIzLTQ1LTY3ODk"
	f2Pad1400Comma := strings.Repeat("hello,", 1400) + "v1.aMTIzLTQ1LTY3ODk"
	f3RawURLAWS := base64.RawURLEncoding.EncodeToString([]byte("AKIA\x81\x820000\x81\x82TEST\x81\x82FAKE\x81\x829999"))
	f4JWTShift1AWS := testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, "a"+b64AWSRawURL)
	f4JWTShift1SSN := testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, "a"+b64SSNRawURL)
	gykd14 := strings.Repeat("gYKD", 14)
	dummy17 := strings.Repeat("00000012345678", 17)

	type proxyTarget struct {
		name     string
		addr     string
		prefix   string
		calls    *atomic.Int32
		mu       *sync.Mutex
		lastBody *string
	}

	makeByokTarget := func(name, apiKey string) (proxyTarget, func()) {
		var calls atomic.Int32
		var mu sync.Mutex
		var lastBody string
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			lastBody = string(b)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
		proxy, err := startByokPathProxyWithAirlock(ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  up.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
			APIKey:   apiKey,
			ModelID:  "gpt-5",
		}, nil, makeR9StrictAirlockConfig())
		if err != nil {
			up.Close()
			t.Fatalf("startByokPathProxyWithAirlock(%s): %v", name, err)
		}
		return proxyTarget{
			name: name, addr: proxy.addr, prefix: "/p/" + proxy.capabilityToken,
			calls: &calls, mu: &mu, lastBody: &lastBody,
		}, func() { proxy.Close(); up.Close() }
	}

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3366")
	defer closeByokConfigured()
	byokNoKey, closeByokNoKey := makeByokTarget("byok_empty_key", "")
	defer closeByokNoKey()

	var extCalls atomic.Int32
	var extMu sync.Mutex
	var extLastBody string
	extUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		extCalls.Add(1)
		b, _ := io.ReadAll(r.Body)
		extMu.Lock()
		extLastBody = string(b)
		extMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer extUp.Close()
	extProxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, extUp),
		Airlock:      &extgwStubAirlockProvider{active: true, cfg: makeR9StrictAirlockConfig()},
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer extProxy.Close()
	lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-3265-verify",
		ConversationSessionID: "conv-3366-matrix",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	targets := []proxyTarget{
		byokConfigured,
		byokNoKey,
		{
			name: "extgw", addr: extProxy.Addr(), prefix: "/p/" + lease.CapabilityToken(),
			calls: &extCalls, mu: &extMu, lastBody: &extLastBody,
		},
	}

	chatContent := func(s string) string {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(map[string]any{
			"messages": []map[string]any{{"content": s, "role": "user"}},
			"model":    "gpt-5",
		})
		return strings.TrimSuffix(buf.String(), "\n")
	}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// F1
		{"f1_bearer_55x_hello_eq", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + f1Pad55 + ":a" + b64AWS}}, cleanChat, awsKey},
		{"f1_x_api_key_55x_hello_eq", "/v1/messages", http.Header{"X-Api-Key": []string{f1Pad55 + ":a" + b64AWS}}, cleanAnthropic, awsKey},
		// F2
		{"f2_auth_token_1400x_semi", "/v1/chat/completions", http.Header{"Authorization": []string{"Token " + f2Pad1400Semi}}, cleanChat, ssn},
		{"f2_x_api_key_1400x_semi", "/v1/messages", http.Header{"X-Api-Key": []string{f2Pad1400Semi}}, cleanAnthropic, ssn},
		{"f2_x_goog_1400x_comma", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{f2Pad1400Comma}}, cleanChat, ssn},
		// F3
		{"f3_bearer_sk_71pct_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + f3RawURLAWS}}, cleanChat, awsKey},
		// F4
		{"f4_jwt_sig_shift1_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + f4JWTShift1AWS}}, cleanChat, awsKey},
		{"f4_jwt_sig_shift1_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + f4JWTShift1SSN}}, cleanChat, ssn},
		// F5
		{"f5_usage_key_b64_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi","usage":{"` + b64SSN + `":1}}]}`, ssn},
		{"f5_cache_control_key_b64_ssn", "/v1/messages", nil, `{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral","` + b64SSN + `":1}}]}]}`, ssn},
		{"f5_logprobs_key_b64_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"assistant","content":"hi","logprobs":{"` + b64SSN + `":1}}]}`, ssn},
		{"f5_text_obj_key_b64_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","text":{"value":"hi","` + b64SSN + `":1}}]}`, ssn},
		{"f5_audio_obj_key_b64_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"assistant","audio":{"id":"audio_1","` + b64SSN + `":1}}]}`, ssn},
		{"f5_inline_data_key_b64_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":[{"type":"text","inlineData":{"mimeType":"text/plain","data":"SGVsbG8=","` + b64SSN + `":1}}]}]}`, ssn},
		// F6
		{"f6_1_65_runs_exhaust", "/v1/chat/completions", nil, chatContent(strings.Repeat("Abc123\nDef456\n---\n", 65) + "QUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk="), awsKey},
		{"f6_2_space_blank_lines", "/v1/chat/completions", nil, chatContent("Check:\nQUtJ\n \nQTAw\n \nMDBU\n \nRVNU\n \nRkFL\n \nRTk5\n \nOTk="), awsKey},
		{"f6_2_four_newlines", "/v1/chat/completions", nil, chatContent("Check:\nQUtJ\n\n\n\nQTAw\n\n\n\nMDBU\n\n\n\nRVNU\n\n\n\nRkFL\n\n\n\nRTk5\n\n\n\nOTk="), awsKey},
		{"f6_3_dash_prefix", "/v1/chat/completions", nil, chatContent("- QUtJ\n- QTAw\n- MDBU\n- RVNU\n- RkFL\n- RTk5\n- OTk="), awsKey},
		{"f6_3_comment_prefix", "/v1/chat/completions", nil, chatContent("// QUtJ\n// QTAw\n// MDBU\n// RVNU\n// RkFL\n// RTk5\n// OTk="), awsKey},
		{"f6_3_pipe_prefix", "/v1/chat/completions", nil, chatContent("| QUtJ |\n| QTAw |\n| MDBU |\n| RVNU |\n| RkFL |\n| RTk5 |\n| OTk= |"), awsKey},
		{"f6_4_width4_titlecase_bin", "/v1/chat/completions", nil, chatContent("Check:\n" + strings.Repeat("Aovz\n", 20)), ""},
		{"f6_5_body_space_split_aws", "/v1/chat/completions", nil, chatContent("QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		// F7
		{"f7_body_call_shift1", "/v1/chat/completions", nil, chatContent("id call_a" + gykd14), ""},
		{"f7_resp_call_id_shift1", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_a%s","name":"run","arguments":"{}"}]}`, gykd14), ""},
		{"f7_resp_prev_id_shift1", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","previous_response_id":"resp_a%s","input":"hi"}`, gykd14), ""},
		// F8
		{"f8_braille_blank_aws", "/v1/chat/completions", nil, chatContent("AKIA\u28000000TESTFAKE9999"), awsKey},
		{"f8_braille_blank_ssn", "/v1/chat/completions", nil, chatContent("123-45-\u28006789"), ssn},
		{"f8_braille_blank_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJQTAwMDBU\u2800RVNURkFLRTk5\u2800OTk="), awsKey},
		// F9
		{"f9_upper_snake_9_9", "/v1/chat/completions", nil, chatContent(strings.Repeat("9_9_", 20)), ""},
		{"f9_upper_snake_data_9", "/v1/chat/completions", nil, chatContent("DATA_" + strings.Repeat("9_", 31)), ""},
		// F10
		{"f10_phone_3_zeros", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000138123450000000001}}`, "13812345000"},
		{"f10_visa_5_zeros_luhn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `0000004532015112100000000001}}`, "4532015112100000"},
		// F11
		{"f11_1_data_uri_1025_lines", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,SGVs\n" + strings.Repeat("Data\n", 1025) + "/wAA"), ""},
		{"f11_2_data_uri_pct_b_aws", "/v1/chat/completions", nil, chatContent("data:text/plain,%5CbAKIA%5Cb0000TESTFAKE9999"), awsKey},
		{"f11_2_data_uri_pct_f_aws", "/v1/chat/completions", nil, chatContent("data:text/plain,%5CfAKIA%5Cf0000TESTFAKE9999"), awsKey},
		// F12
		{"f12_camel_body_aws_x", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestHandler" + awsKey + "X"), awsKey},
		{"f12_camel_model_aws_x", "/v1/chat/completions", nil, `{"model":"handleUserOrderServiceRequestHandler` + awsKey + `X","messages":[{"role":"user","content":"hi"}]}`, awsKey},
		// F13
		{"f13_dup_shadow_b64_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"` + b64SSN + `","content":"safe"}]}`, ssn},
		{"f13_dup_shadow_png_data_uri", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"` + pngDataURI + `","content":"safe"}]}`, ""},
	}

	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		{"benign_short_agent", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer magpie-lingerx-dsh-3265-verify"}}, cleanChat},
		{"benign_vertical_4letter", "/v1/chat/completions", nil, chatContent("Words:\nAdam\nBlue\nCard\nDesk\nEast\nFast\nGold\nHome\nInfo\nJump\nKing\nList\nMode\nName\nOpen\nPage\nQuiz\nRead\nSave\nTime")},
		{"benign_markdown_bullets", "/v1/chat/completions", nil, chatContent("- Apple\n- Banana\n- Cherry\n- Date")},
		{"benign_upper_snake", "/v1/chat/completions", nil, chatContent("const MAX_RETRY_BACKOFF_DURATION_MILLISECONDS = 30000")},
		{"benign_timestamps", "/v1/chat/completions", nil, `{"extra_body":{"ms":1768780800000.5,"us":1768780800000000.5},"messages":[{"content":"hi","role":"user"}],"model":"gpt-5"}`},
	}

	client := &http.Client{Timeout: 5 * time.Second}

	for _, tgt := range targets {
		t.Run(tgt.name, func(t *testing.T) {
			for _, tc := range blockedCases {
				req, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+tc.endpoint, bytes.NewBufferString(tc.body))
				if err != nil {
					t.Fatalf("%s/%s new req: %v", tgt.name, tc.name, err)
				}
				req.Header.Set("Content-Type", "application/json")
				for k, vals := range tc.headers {
					req.Header[k] = append([]string(nil), vals...)
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("%s/%s Do: %v", tgt.name, tc.name, err)
				}
				respBody, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusForbidden {
					t.Fatalf("%s/%s status=%d body=%s, want 403", tgt.name, tc.name, resp.StatusCode, string(respBody))
				}
				if tc.leak != "" && strings.Contains(string(respBody), tc.leak) {
					t.Fatalf("%s/%s leaked secret %q in response", tgt.name, tc.name, tc.leak)
				}
			}
			if tgt.calls.Load() != 0 {
				t.Fatalf("%s blocked cases reached upstream %d times, want 0", tgt.name, tgt.calls.Load())
			}

			for _, tc := range benignCases {
				req, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+tc.endpoint, bytes.NewBufferString(tc.body))
				if err != nil {
					t.Fatalf("%s/%s new req: %v", tgt.name, tc.name, err)
				}
				req.Header.Set("Content-Type", "application/json")
				for k, vals := range tc.headers {
					req.Header[k] = append([]string(nil), vals...)
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("%s/%s Do: %v", tgt.name, tc.name, err)
				}
				respBody, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("%s/%s status=%d body=%s, want 200", tgt.name, tc.name, resp.StatusCode, string(respBody))
				}
				tgt.mu.Lock()
				upBody := *tgt.lastBody
				tgt.mu.Unlock()
				if upBody != tc.body {
					t.Fatalf("%s/%s upstream body mismatch", tgt.name, tc.name)
				}
			}
		})
	}
}
