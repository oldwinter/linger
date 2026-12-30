package localmodels

import (
	"bytes"
	"encoding/base64"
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

func testProxy3305WrapWidth1(s string) string {
	var b strings.Builder
	b.Grow(len(s) * 2)
	for i := 0; i < len(s); i++ {
		if i > 0 {
			b.WriteByte('\n')
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func TestExternalGatewayProxyIssue3305TenValidShortAgentIDs(t *testing.T) {
	t.Parallel()

	shortAgentIDs := []string{
		"dsh-3265-verify", "agent-01-prod", "agent-42", "bot-alpha", "bot-beta-2",
		"worker-us-east-1", "reviewer-01", "coder-2026-q4", "qa-runner-99",
		"actor-4564741491b3c2ff3aa471e6d67c5b4c",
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
			ConversationSessionID: "conv-3305-" + id,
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

func TestByokAndExternalGatewayProxyIssue3305All10Items(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	asiaKey := "ASIA0000TESTFAKE9999"
	ghToken := strings.Join([]string{"ghp", "1234567890abcdefghijklmnop"}, "_")
	stripeKey := strings.Join([]string{"sk", "live", "0123456789abcdefghijklmn"}, "_")
	slackToken := strings.Join([]string{"xoxb", "123456789012", "123456789012", "abcdefghij"}, "-")
	ssn := "123-45-6789"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	cleanAnthropic := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64AWSRaw := base64.RawStdEncoding.EncodeToString([]byte(awsKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	bin60 := make([]byte, 60)
	for i := range bin60 {
		bin60[i] = byte((i*131 + 17) & 0xff)
	}
	bin60Std := base64.StdEncoding.EncodeToString(bin60)
	bin36RawURL := base64.RawURLEncoding.EncodeToString(bin60[:36])
	bin21Invalid := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 7))
	pdf60RawURL := base64.RawURLEncoding.EncodeToString(append([]byte("%PDF-1.7\n"), bytes.Repeat([]byte{0x81}, 51)...))
	magpieBin60 := "magpie-lingerx-a-" + strings.Repeat("gYK_", 20)

	interleaved := "%5Cu002531%5Cu002532%5Cu002533-45-6789"
	jwtInterleaved := testProxy3265BuildJWT(`{"sub":"u1","d":"` + interleaved + `"}`)
	b64Interleaved := base64.StdEncoding.EncodeToString([]byte(interleaved))
	jwtSpaceSplit := testProxy3265BuildJWT(`{"sub":"u1","x":"QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="}`)
	jwtEscapedSlash := testProxy3265BuildJWT(`{"sub":"u1","b":"` + strings.Repeat(`\/`, 80) + `"}`)

	dummy8 := strings.Repeat("00000012345678", 8)

	var pyCode, constCode strings.Builder
	for i := 1; i <= 270; i++ {
		fmt.Fprintf(&pyCode, "def handle_user_order_item_%03d(request_ctx): return None\n", i)
		fmt.Fprintf(&constCode, "const ERR_INVALID_ORDER_ITEM_%03d = 1\n", i)
	}
	pyCodeJSON := fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString(pyCode.String()))
	constCodeJSON := fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString(constCode.String()))
	pyCodeWithSecretJSON := fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString(pyCode.String()+"\n"+b64SSN))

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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3305")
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
		ConversationSessionID: "conv-3305-matrix",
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
		return fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString(s))
	}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// P0-1
		{"p01_bearer_dash_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer -" + b64AWS}}, cleanChat, awsKey},
		{"p01_bearer_plus_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer +" + b64AWS}}, cleanChat, awsKey},
		{"p01_bearer_eq2_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer ==" + b64SSN}}, cleanChat, ssn},
		{"p01_bearer_a_eq_b_eq_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer a=b=" + b64AWS}}, cleanChat, awsKey},
		{"p01_bearer_shift1_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer a" + b64AWS}}, cleanChat, awsKey},
		{"p01_x_api_key_plus_bin60", "/v1/messages", http.Header{"X-Api-Key": []string{"+" + bin60Std}}, cleanAnthropic, ""},
		{"p01_x_goog_plus_aws", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{"+" + b64AWS}}, cleanChat, awsKey},
		{"p01_api_key_eq2_ssn", "/v1/chat/completions", http.Header{"Api-Key": []string{"==" + b64SSN}}, cleanChat, ssn},
		{"p01_magpie_lingerx_bin60", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + magpieBin60}}, cleanChat, ""},
		// P0-2
		{"p02_jwt_sig_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1"}`, awsKey)}}, cleanChat, awsKey},
		{"p02_jwt_sig_ghp", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1"}`, ghToken)}}, cleanChat, ghToken},
		{"p02_jwt_sig_stripe", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1"}`, stripeKey)}}, cleanChat, stripeKey},
		{"p02_jwt_sig_slack", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1"}`, slackToken)}}, cleanChat, slackToken},
		{"p02_jwt_sig_colon_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1"}`, "a:"+b64AWSRaw)}}, cleanChat, awsKey},
		{"p02_jwt_sig_eq_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1"}`, "a="+b64AWSRaw)}}, cleanChat, awsKey},
		{"p02_jwt_sig_colon_pdf60", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1"}`, "a:"+pdf60RawURL)}}, cleanChat, ""},
		// P0-3
		{"p03_jwt_interleaved", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtInterleaved}}, cleanChat, ssn},
		{"p03_x_api_key_interleaved", "/v1/messages", http.Header{"X-Api-Key": []string{b64Interleaved}}, cleanAnthropic, ssn},
		{"p03_jwt_space_split_b64", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtSpaceSplit}}, cleanChat, awsKey},
		{"p03_jwt_json_escaped_slashes", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtEscapedSlash}}, cleanChat, ""},
		// P0-4
		{"p04_ampq_64x_aws", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,ampq " + strings.Repeat("ampq ", 64) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		{"p04_amp_3char_64x_aws", "/v1/chat/completions", nil, chatContent("data:text/plain;base64,amp " + strings.Repeat("amp qam pqa mpq ", 16) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		{"p04_base64_before_x_exfil", "/v1/chat/completions", nil, chatContent("data:text/plain;base64;x-exfil=covertdata123,SGVsbG8="), ""},
		{"p04_caret_x_exfil", "/v1/chat/completions", nil, chatContent("^data:text/plain;x-exfil=covertdata123,hi^"), ""},
		{"p04_hash_frag_x_exfil", "/v1/chat/completions", nil, chatContent("data:text/plain;x-exfil=covertdata123,hi#frag"), ""},
		{"p04_double_pct_plaintext", "/v1/chat/completions", nil, chatContent("data:text/plain,%2531%2532%2533-45-6789"), ssn},
		{"p04_double_pct_z_plaintext", "/v1/chat/completions", nil, chatContent("data:text/plain,%25Z123-45-6789"), ssn},
		// P0-5
		{"p05_exp_plus_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `4532015112830366}}`, "4532015112830366"},
		{"p05_exp_minus_phone", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e-` + strings.Repeat("0", 120) + `13812345678}}`, "13812345678"},
		{"p05_int_9th_chunk_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy8 + `0000004532015112830366` + dummy8 + `}}`, "4532015112830366"},
		{"p05_frac_9th_chunk_phone", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.` + dummy8 + `00000013812345678` + dummy8 + `}}`, "13812345678"},
		// P0-6
		{"p06_camel_aws_v2", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequest" + awsKey + "V2Handler"), awsKey},
		{"p06_camel_aws_http", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequest" + awsKey + "HTTPHandler"), awsKey},
		{"p06_camel_x_akia", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestX" + awsKey + "Handler"), awsKey},
		{"p06_camel_x_asia", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestX" + asiaKey + "Handler"), asiaKey},
		{"p06_camel_60char_nul", "/v1/chat/completions", nil, chatContent("blob HandleOrder1AAaeiaeoAAaeiaeoAAaeiaeoAAaeiaeoAAaeiaeoServices"), ""},
		// P0-7
		{"p07_width1_email", "/v1/chat/completions", nil, chatContent("Check:\nY\nW\nR\nA\nY\nW\nQ\nu\nY\nX\nB\nw"), "ad@ad.app"},
		{"p07_width1_gykd_60b", "/v1/chat/completions", nil, chatContent("Check:\n" + testProxy3305WrapWidth1(strings.Repeat("gYKD", 20))), ""},
		{"p07_width1_bin36", "/v1/chat/completions", nil, chatContent("Check:\n" + testProxy3305WrapWidth1(bin36RawURL)), ""},
		{"p07_width2_titlecase", "/v1/chat/completions", nil, chatContent("Check:\n" + strings.Repeat("Gy\nKd\n", 20)), ""},
		{"p07_call_21b_invalid_utf8", "/v1/chat/completions", nil, chatContent("blob call_" + bin21Invalid), ""},
		{"p07_responses_call_21b", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_%s","name":"run","arguments":"{}"}]}`, bin21Invalid), ""},
		// P0-8
		{"p08_zl_2028_visa", "/v1/chat/completions", nil, chatContent("4532\u20280151\u20281283\u20280366"), "4532015112830366"},
		{"p08_zp_2029_visa", "/v1/chat/completions", nil, chatContent("4532\u20290151\u20291283\u20290366"), "4532015112830366"},
		{"p08_nel_0085_visa", "/v1/chat/completions", nil, chatContent("4532\u00850151\u00851283\u00850366"), "4532015112830366"},
		{"p08_zl_2028_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJQTAwMDBU\u2028RVNURkFLRTk5\u2028OTk="), awsKey},
		{"p08_mc_0903_aws", "/v1/chat/completions", nil, chatContent("AKIA\u09030000TESTFAKE9999"), awsKey},
		// P1-9 negative control
		{"p1_9_snake_270_plus_secret", "/v1/chat/completions", nil, pyCodeWithSecretJSON, ssn},
	}

	es256Sig := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x41, 0x9b, 0xc3, 0x22, 0x7e, 0xd0, 0x15, 0xf8}, 8))
	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		{"benign_magpie_short_agent", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer magpie-lingerx-dsh-3265-verify"}}, cleanChat},
		{"benign_es256_jwt", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3290BuildJWTWithSig(`{"sub":"u1","scope":"read write"}`, es256Sig)}}, cleanChat},
		{"benign_python_270_snake_case", "/v1/chat/completions", nil, pyCodeJSON},
		{"benign_go_270_upper_snake_case", "/v1/chat/completions", nil, constCodeJSON},
		{"benign_devanagari_visarga", "/v1/chat/completions", nil, fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString("Note: \u0926\u0941\u0903\u0916 \u0928\u092e\u0903 hello"))},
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
