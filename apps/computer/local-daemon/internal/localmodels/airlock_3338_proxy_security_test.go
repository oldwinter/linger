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

func testProxy3338BuildJWT(headerJSON, payloadJSON string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(headerJSON))
	pay := base64.RawURLEncoding.EncodeToString([]byte(payloadJSON))
	sig := "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
	return hdr + "." + pay + "." + sig
}

func TestExternalGatewayProxyIssue3338TwelveValidShortAgentIDs(t *testing.T) {
	t.Parallel()

	shortAgentIDs := []string{
		"dsh-3265-verify", "agent-01-prod", "agent-42", "bot-alpha", "bot-beta-2",
		"worker-us-east-1", "reviewer-01", "coder-2026-q4", "qa-runner-99",
		"actor-4564741491b3c2ff3aa471e6d67c5b4c", "ops-canary-01", "planner-v2-main",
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
			ConversationSessionID: "conv-3338-" + id,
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

func TestByokAndExternalGatewayProxyIssue3338All11P0And2P1(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	asiaKey := "ASIA0000TESTFAKE9999"
	ssn := "123-45-6789"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	cleanAnthropic := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	bin60 := make([]byte, 60)
	for i := range bin60 {
		bin60[i] = byte((i*131 + 17) & 0xff)
	}
	bin60Std := base64.StdEncoding.EncodeToString(bin60)
	rawURL81PctSSN := base64.RawURLEncoding.EncodeToString([]byte("\x81%31%32%33-45-6789"))
	rawURL81SpaceB64AWS := base64.RawURLEncoding.EncodeToString([]byte("\x81QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))
	rawURL818283PctSSN := base64.RawURLEncoding.EncodeToString([]byte("\x81\x82\x83%31%32%33-45-6789"))
	jwtPayNL := testProxy3265BuildJWT(`{"sub":"u1","x":"QUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk="}`)
	jwtPayTabVisa := testProxy3265BuildJWT(`{"sub":"u1","x":"4532\t0151\t1283\t0366"}`)
	jwtHdrNL := testProxy3338BuildJWT(`{"alg":"HS256","typ":"JWT","x":"QUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk="}`, `{"sub":"u1"}`)
	jwt4thIterSlash := testProxy3265BuildJWT(`{"sub":"u1","b":"` + strings.Repeat("%2525255C/", 24) + `"}`)

	dummy8 := strings.Repeat("00000012345678", 8)
	gykd7 := strings.Repeat("gYKD", 7)
	gykd12 := strings.Repeat("gYKD", 12)
	gykd14 := strings.Repeat("gYKD", 14)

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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3338")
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
		ConversationSessionID: "conv-3338-matrix",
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
		// P0-1
		{"p01_bearer_81_pct_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + rawURL81PctSSN}}, cleanChat, ssn},
		{"p01_bearer_81_space_b64_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + rawURL81SpaceB64AWS}}, cleanChat, awsKey},
		{"p01_bearer_sk_818283_pct_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + rawURL818283PctSSN}}, cleanChat, ssn},
		{"p01_x_api_key_81_pct_ssn", "/v1/messages", http.Header{"X-Api-Key": []string{rawURL81PctSSN}}, cleanAnthropic, ssn},
		// P0-2
		{"p02_bearer_colon_shift1", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer token:a" + b64AWS}}, cleanChat, awsKey},
		{"p02_bearer_dot_shift1", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer v1.a" + b64AWS}}, cleanChat, awsKey},
		{"p02_x_api_key_colon_bin60", "/v1/messages", http.Header{"X-Api-Key": []string{"token:a" + bin60Std}}, cleanAnthropic, ""},
		{"p02_x_goog_dot_shift1", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{"v1.a" + b64AWS}}, cleanChat, awsKey},
		// P0-3
		{"p03_token_scheme_eq2_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Token ==MTIzLTQ1LTY3ODk="}}, cleanChat, ssn},
		{"p03_token_scheme_plus_bin60", "/v1/chat/completions", http.Header{"Authorization": []string{"Token +" + strings.Repeat("gYKD", 20)}}, cleanChat, ""},
		{"p03_x_api_key_semi_eq2", "/v1/messages", http.Header{"X-Api-Key": []string{"==MTIzLTQ1LTY3ODk=;"}}, cleanAnthropic, ssn},
		{"p03_x_api_key_semi_plus_bin60", "/v1/messages", http.Header{"X-Api-Key": []string{"+" + strings.Repeat("gYKD", 20) + ";"}}, cleanAnthropic, ""},
		{"p03_x_goog_comma_plus_ssn", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{"+MTIzLTQ1LTY3ODk=,x"}}, cleanChat, ssn},
		{"p03_api_key_semi_eq2_ssn", "/v1/chat/completions", http.Header{"Api-Key": []string{"==MTIzLTQ1LTY3ODk=;"}}, cleanChat, ssn},
		// P0-4
		{"p04_jwt_pay_nl_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtPayNL}}, cleanChat, awsKey},
		{"p04_jwt_pay_tab_visa", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtPayTabVisa}}, cleanChat, "4532015112830366"},
		{"p04_jwt_hdr_nl_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtHdrNL}}, cleanChat, awsKey},
		{"p04_jwt_4th_iter_slash", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwt4thIterSlash}}, cleanChat, ""},
		// P0-5
		{"p05_exp_visa_end0", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `4532015112830390}}`, "4532015112830390"},
		{"p05_exp_phone_end0", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e-` + strings.Repeat("0", 120) + `13812345670}}`, "13812345670"},
		{"p05_exp_cn_id_end0", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `110101199003074370}}`, "110101199003074370"},
		{"p05_int_9th_visa_end0", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy8 + `0000004532015112830390` + dummy8 + `}}`, "4532015112830390"},
		// P0-6
		{"p06_sgvs_gykd_aws", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,SGVs gYKD gYKD QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		{"p06_sgvs_slash_waa", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,SGVs /wAA"), ""},
		{"p06_sgvs_10x_slash_waa", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,SGVs " + strings.Repeat("/wAA ", 10)), ""},
		{"p06_sgvs_8x_data_aws", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,SGVs " + strings.Repeat("Data ", 8) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		// P0-7
		{"p07_pct_u_pct", "/v1/chat/completions", nil, chatContent("data:text/plain,%5Cu002531%5Cu002532%5Cu002533-45-6789"), ssn},
		{"p07_dbl_pct_u_pct", "/v1/chat/completions", nil, chatContent("data:text/plain,%255Cu002531%255Cu002532%255Cu002533-45-6789"), ssn},
		// P0-8
		{"p08_camel_aws_id", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestHandler" + awsKey + "ID"), awsKey},
		{"p08_camel_asia_api", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestHandler" + asiaKey + "API"), asiaKey},
		{"p08_camel_digit_handler", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestHandlerAKIA0000TESTFAKE999Z2Handler"), "AKIA0000TESTFAKE999Z"},
		{"p08_upper_snake_nul", "/v1/chat/completions", nil, chatContent(strings.Repeat("AAA_", 12) + "AAA"), ""},
		// P0-9
		{"p09_mixed_1_2_email", "/v1/chat/completions", nil, chatContent("Check:\nY\nW\nR\nA\nY\nW\nQu\nY\nX\nBw"), "ad@ad.app"},
		{"p09_mixed_1_2_bin60", "/v1/chat/completions", nil, chatContent("Check:\n" + strings.Repeat("Gy\nKd\n", 19) + "G\ny\nKd"), ""},
		{"p09_width3_titlecase", "/v1/chat/completions", nil, chatContent("Check:\n" + strings.Repeat("Gyk\nDgy\nKdg\nYkd\n", 5)), ""},
		{"p09_blank_lines_aws", "/v1/chat/completions", nil, chatContent("Check:\nQUtJ\n\nQTAw\n\nMDBU\n\nRVNU\n\nRkFL\n\nRTk5\n\nOTk="), awsKey},
		{"p09_quote_prefix_aws", "/v1/chat/completions", nil, chatContent("Check:\n> QUtJ\n> QTAw\n> MDBU\n> RVNU\n> RkFL\n> RTk5\n> OTk="), awsKey},
		// P0-10
		{"p10_body_call_a_7x", "/v1/chat/completions", nil, chatContent("blob call_a_" + gykd7), ""},
		{"p10_body_call_a_14x", "/v1/chat/completions", nil, chatContent("blob call_a_" + gykd14), ""},
		{"p10_resp_call_id_a_12x", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_a_%s","name":"run","arguments":"{}"}]}`, gykd12), ""},
		{"p10_resp_prev_id_a_12x", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","previous_response_id":"resp_a_%s","input":"hi"}`, gykd12), ""},
		// P0-11
		{"p11_c0_01_aws", "/v1/chat/completions", nil, chatContent("AKIA\x010000TESTFAKE9999"), awsKey},
		{"p11_c0_01_ssn", "/v1/chat/completions", nil, chatContent("123-45-\x016789"), ssn},
		{"p11_c0_01_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJQTAwMDBU\x01RVNURkFLRTk5\x01OTk="), awsKey},
		{"p11_c0_07_aws", "/v1/chat/completions", nil, chatContent("AKIA\x070000TESTFAKE9999"), awsKey},
		{"p11_c1_81_aws", "/v1/chat/completions", nil, chatContent("AKIA\u00810000TESTFAKE9999"), awsKey},
		// P1-13
		{"p13_30k_data_uri_fanout", "/v1/chat/completions", nil, chatContent(strings.Repeat("data:text/plain;base64,SGVsbG8= ", 300)), ""},
	}

	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		{"benign_magpie_agent", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer magpie-lingerx-dsh-3265-verify"}}, cleanChat},
		{"benign_data_uri_prose", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,SGVsbG8= please review")},
		{"benign_upper_snake_const", "/v1/chat/completions", nil, chatContent("const MAX_RETRY_BACKOFF_DURATION_MILLISECONDS = 30000")},
		{"benign_markdown_quote", "/v1/chat/completions", nil, chatContent("> Hello world\n> This is a note")},
		{"benign_multilingual_devanagari", "/v1/chat/completions", nil, chatContent("\u0928\u092e\u0938\u094d\u0924\u0947\u0903 \u4f60\u597d \U0001f680")},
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
