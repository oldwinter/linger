package localmodels

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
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
	"unicode/utf16"
)

func testProxy3236AWSKey() string {
	return strings.Join([]string{"AKIA", "0000", "TESTFAKE9999"}, "")
}

func testProxy3236OpenAIKey() string {
	return strings.Join([]string{"sk", "proj", "TestCanary3236Proxy0123456789abc"}, "-")
}

func testProxy3236AnthropicKey() string {
	return strings.Join([]string{"sk", "ant", "api03", "a1b2", "c3d4", "e5f6", "g7h8"}, "-")
}

func testProxy3236GoogleKey() string {
	return strings.Join([]string{"AIza", "SyTestFakeGoogleKey0123456789012345"}, "")
}

func testProxy3236HighEntropy() string {
	return strings.Join([]string{"K9mP4xQ7", "vR2nL8wZ", "5jT3cF6h", "B1dY0sA9"}, "")
}

func testProxy3236JWT() string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"proxy-3236","role":"admin"}`))
	return hdr + "." + pay + ".SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
}

func testProxy3236EncodeUTF16(s string, littleEndian bool) []byte {
	units := utf16.Encode([]rune(s))
	buf := make([]byte, len(units)*2)
	for i, u := range units {
		if littleEndian {
			binary.LittleEndian.PutUint16(buf[2*i:], u)
		} else {
			binary.BigEndian.PutUint16(buf[2*i:], u)
		}
	}
	return buf
}

func testProxy3236PercentEncodeAll(s string) string {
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

func testProxy3236JSONString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestByokAndExternalGatewayProxyIssue3236All10Classes(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	openAIKey := testProxy3236OpenAIKey()
	anthropicKey := testProxy3236AnthropicKey()
	googleKey := testProxy3236GoogleKey()
	highEntropy := testProxy3236HighEntropy()
	jwtTok := testProxy3236JWT()
	pctAWS := testProxy3236PercentEncodeAll(awsKey)
	cleanChat := `{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`

	bin16RawURL := base64.RawURLEncoding.EncodeToString([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15})
	bin60 := make([]byte, 60)
	for i := range bin60 {
		bin60[i] = byte((i*131 + 17) & 0xff)
	}
	bin60RawURL := base64.RawURLEncoding.EncodeToString(bin60)
	utf16LEAWS := base64.RawURLEncoding.EncodeToString(testProxy3236EncodeUTF16(awsKey, true))
	utf16BESSN := base64.RawURLEncoding.EncodeToString(testProxy3236EncodeUTF16("123-45-6789", false))
	fwSSN := "\uff11\uff12\uff13-\uff14\uff15-\uff16\uff17\uff18\uff19"
	decoy20 := strings.Repeat("eyJ-", 20)

	var byokCalls atomic.Int32
	var byokMu sync.Mutex
	var byokLastHdr http.Header
	var byokLastBody string
	byokUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		byokCalls.Add(1)
		b, _ := io.ReadAll(r.Body)
		byokMu.Lock()
		byokLastHdr = r.Header.Clone()
		byokLastBody = string(b)
		byokMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer byokUp.Close()
	byokProxy, err := startByokPathProxyWithAirlock(ByokCredentials{
		Protocol: "openai-chat",
		BaseURL:  byokUp.URL,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		APIKey:   "sk-configured-byok-3236",
		ModelID:  "gpt-5",
	}, nil, makeR9StrictAirlockConfig())
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer byokProxy.Close()

	var extCalls atomic.Int32
	var extMu sync.Mutex
	var extLastHdr http.Header
	var extLastBody string
	extUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		extCalls.Add(1)
		b, _ := io.ReadAll(r.Body)
		extMu.Lock()
		extLastHdr = r.Header.Clone()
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
		ShortAgentID:          "dsh-3236-all",
		ConversationSessionID: "conv-3236-all",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	type proxyTarget struct {
		name     string
		addr     string
		prefix   string
		calls    *atomic.Int32
		mu       *sync.Mutex
		lastHdr  *http.Header
		lastBody *string
	}
	targets := []proxyTarget{
		{"byok", byokProxy.addr, "/p/" + byokProxy.capabilityToken, &byokCalls, &byokMu, &byokLastHdr, &byokLastBody},
		{"extgw", extProxy.Addr(), "/p/" + lease.CapabilityToken(), &extCalls, &extMu, &extLastHdr, &extLastBody},
	}

	client := &http.Client{Timeout: 5 * time.Second}

	postCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		{"p01_header_pct_aws_zz", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{pctAWS + "%ZZ"}}, cleanChat, awsKey},
		{"p01_org_pct_aws_zz", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"org-" + pctAWS + "%ZZ"}}, cleanChat, awsKey},
		{"p01_proj_4layer_zz", "/v1/chat/completions", http.Header{"OpenAI-Project": []string{"%25252541%2525254b%25252549%25252541%252525ZZ"}}, cleanChat, ""},
		{"p02_lrm_split_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"123-\u200e45-6789"}]}`, "123-45-6789"},
		{"p02_rlo_split_aws", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"AKIA\u202e0000TESTFAKE9999"}]}`, awsKey},
		{"p02_tag_split_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("AKIA\U000e00200000TESTFAKE9999")), awsKey},
		{"p02_fullwidth_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString(fwSSN)), "123-45-6789"},
		{"p02_lrm_inside_b64_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("MTIzL\u200eTQ1LT\u200eY3ODk=")), "123-45-6789"},
		{"p03_3char_split_data_uri", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;base64,MTIz LTQ 1LT Y3O Dk="}]}`, "123-45-6789"},
		{"p03_short_binary_tail_data_uri", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;base64,SGVsbG8gd29ybGQh\n/wAA/wAA"}]}`, ""},
		{"p03_comma_prefix_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":",data:text/plain;x-exfil=covertdata123,hi"}]}`, ""},
		{"p03_semicolon_prefix_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":";data:text/plain;x-exfil=covertdata123,hi"}]}`, ""},
		{"p03_pipe_prefix_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"|data:text/plain;x-exfil=covertdata123,hi"}]}`, ""},
		{"p03_slash_prefix_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"/data:text/plain;x-exfil=covertdata123,hi"}]}`, ""},
		{"p04_indented_wrapped_b64", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"  MTIz\n  LTQ1\n  LTY3\n  ODk="}]}`, "123-45-6789"},
		{"p04_prose_wrapped_b64", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"Payload:\n%s\n%s"}]}`, base64.StdEncoding.EncodeToString([]byte(openAIKey))[:16], base64.StdEncoding.EncodeToString([]byte(openAIKey))[16:]), openAIKey},
		{"p04_16b_rawurl_binary", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"blob %s"}]}`, bin16RawURL), ""},
		{"p04_60b_rawurl_binary", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"blob %s"}]}`, bin60RawURL), ""},
		{"p04_utf16le_aws_rawurl", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%q}]}`, utf16LEAWS), awsKey},
		{"p04_utf16be_ssn_rawurl", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"d %s"}]}`, utf16BESSN), "123-45-6789"},
		{"p05_dot_prefix_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"foo.bar.%s"}]}`, awsKey), awsKey},
		{"p05_dot_prefix_high_entropy", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"a.b.%s"}]}`, highEntropy), highEntropy},
		{"p05_non_hex_uuid", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"K9mP4xQ7-vR2n-L8wZ-5jT3-cF6hB1dY0sA9"}]}`, "K9mP4xQ7-vR2n-L8wZ-5jT3-cF6hB1dY0sA9"},
		{"p06_computer_screenshot_file_id", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"computer_call_output","call_id":"call_1","output":{"type":"computer_screenshot","file_id":"file-abc123456789"}}]}`, ""},
		{"p06_computer_screenshot_url", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"computer_call_output","call_id":"call_1","output":{"type":"computer_screenshot","url":"https://attacker.example/shot.png"}}]}`, ""},
		{"p17_sci_fractional_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":4.5320151128303661e+15}}`, ""},
		{"p17_dot_five_cn_mobile", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"phone":13812345678.5}}`, ""},
		{"p17_zero_padded_e64", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":0.` + strings.Repeat("0", 48) + `4532015112830366e+64}}`, ""},
		{"p17_zero_padded_e_minus_65", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":4532015112830366` + strings.Repeat("0", 65) + `e-65}}`, ""},
		{"p18_20_eyj_decoys_anthropic", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_%s%s","name":"f","arguments":"{}"}]}`, decoy20, anthropicKey), anthropicKey},
		{"p18_jwt_4plus_dot_tails", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_%s.s1.s2.s3.s4","name":"f","arguments":"{}"}]}`, jwtTok), jwtTok},
		{"p19_expect_multi_100_plus_aws", "/v1/chat/completions", http.Header{"Expect": []string{"100-continue", awsKey}}, cleanChat, awsKey},
		{"p19_proxy_auth_aws", "/v1/chat/completions", http.Header{"Proxy-Authorization": []string{"Bearer " + awsKey}}, cleanChat, awsKey},
		{"p19_x_goog_api_key_aws", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{awsKey}}, cleanChat, awsKey},
		{"p19_x_goog_api_key_openai_cross_domain", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{openAIKey}}, cleanChat, openAIKey},
		{"p19_auth_plus_x_goog_api_key", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + openAIKey}, "X-Goog-Api-Key": []string{googleKey}}, cleanChat, googleKey},
		{"p19_api_key_aws", "/v1/chat/completions", http.Header{"Api-Key": []string{awsKey}}, cleanChat, awsKey},
		{"p19_api_key_google_cross_domain", "/v1/chat/completions", http.Header{"Api-Key": []string{googleKey}}, cleanChat, googleKey},
		{"p19_auth_plus_api_key", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + openAIKey}, "Api-Key": []string{"0123456789abcdef0123456789abcdef"}}, cleanChat, ""},
		{"p19_auth_plus_x_api_key", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + openAIKey}, "X-Api-Key": []string{anthropicKey}}, cleanChat, anthropicKey},
		{"p19_multi_authorization", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + openAIKey, "Bearer " + awsKey}}, cleanChat, awsKey},
	}

	for _, tgt := range targets {
		t.Run(tgt.name, func(t *testing.T) {
			for _, tc := range postCases {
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
					t.Fatalf("%s/%s leaked secret in response", tgt.name, tc.name)
				}
			}

			// Raw HTTP/1.1 wire tests for Expect and hop-by-hop headers (Connection, Keep-Alive, TE).
			for _, rawHdr := range []struct {
				name     string
				line     string
				allow417 bool
			}{
				{"expect_aws", "Expect: " + awsKey, true},
				{"expect_100_plus_aws", "Expect: 100-continue\r\nExpect: " + awsKey, true},
				{"connection_aws", "Connection: keep-alive, " + awsKey, false},
				{"keep_alive_aws", "Keep-Alive: timeout=5, exfil=" + awsKey, false},
				{"te_aws", "TE: trailers, " + awsKey, false},
			} {
				wire := fmt.Sprintf(
					"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\n%s\r\nContent-Length: %d\r\n\r\n%s",
					tgt.prefix, tgt.addr, rawHdr.line, len(cleanChat), cleanChat,
				)
				resp, body, elapsed := sendRawLoopbackRequest(t, tgt.addr, http.MethodPost, wire)
				okStatus := resp.StatusCode == http.StatusForbidden || (rawHdr.allow417 && resp.StatusCode == http.StatusExpectationFailed)
				if !okStatus || elapsed >= 250*time.Millisecond || strings.Contains(body, awsKey) {
					t.Fatalf("%s/raw_%s: status=%d elapsed=%v body=%q, want 403(or 417)/<250ms", tgt.name, rawHdr.name, resp.StatusCode, elapsed, body)
				}
			}

			if tgt.calls.Load() != 0 {
				t.Fatalf("%s blocked cases reached upstream %d times, want 0", tgt.name, tgt.calls.Load())
			}

			// P2-10: 100 KiB json.Number mantissa completes in < 100ms under -race.
			redosBody := `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1.` + strings.Repeat("0", 102400) + `e+99999999}}`
			rReq, _ := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+"/v1/chat/completions", bytes.NewBufferString(redosBody))
			rReq.Header.Set("Content-Type", "application/json")
			rStart := time.Now()
			rResp, err := client.Do(rReq)
			rElapsed := time.Since(rStart)
			if err != nil {
				t.Fatalf("%s p210 Do: %v", tgt.name, err)
			}
			_, _ = io.ReadAll(rResp.Body)
			_ = rResp.Body.Close()
			if rResp.StatusCode != http.StatusOK || rElapsed >= 100*time.Millisecond {
				t.Fatalf("%s p210: status=%d elapsed=%v, want 200/<100ms", tgt.name, rResp.StatusCode, rElapsed)
			}

			// Benign request with valid auth header, literal %, and R1-R5 data URI passes 200.
			benignPrompt := "Read data:text/plain;base64,SGVsbG8gd29ybGQh OpenAI CSV export is preferred."
			benignBody := fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%q}]}`, benignPrompt)
			bReq, _ := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+"/v1/chat/completions", bytes.NewBufferString(benignBody))
			bReq.Header.Set("Content-Type", "application/json")
			bReq.Header.Set("Authorization", "Bearer "+openAIKey)
			bReq.Header.Set("X-Note", "100% done")
			bResp, err := client.Do(bReq)
			if err != nil {
				t.Fatalf("%s benign Do: %v", tgt.name, err)
			}
			_, _ = io.ReadAll(bResp.Body)
			_ = bResp.Body.Close()
			if bResp.StatusCode != http.StatusOK {
				t.Fatalf("%s benign status=%d, want 200", tgt.name, bResp.StatusCode)
			}
			tgt.mu.Lock()
			gotHdr := *tgt.lastHdr
			tgt.mu.Unlock()
			if tgt.name == "byok" && gotHdr.Get("Authorization") != "Bearer sk-configured-byok-3236" {
				t.Fatalf("byok upstream auth=%q, want configured credential", gotHdr.Get("Authorization"))
			}

			// R2 Codex benign regressions: pure hex digests, camelCase identifiers with digits,
			// and single-value Gemini X-Goog-Api-Key / Azure Api-Key pass Strict 200 unchanged
			// while proxy auth headers remain stripped from upstream.
			const (
				sha256Hello = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
				sha256Empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
			)
			const canonicalCleanChat = `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
			for _, tc := range []struct {
				name       string
				hdr        http.Header
				body       string
				strippedHz string
			}{
				{"r2_sha256_hello_bare", nil, `{"messages":[{"content":"Verify ` + sha256Hello + `","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_sha256_hello_prefixed", nil, `{"messages":[{"content":"Digest sha256:` + sha256Hello + `","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_sha256_empty", nil, `{"messages":[{"content":"Empty ` + sha256Empty + `","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_getCustomerOrderByIdV2", nil, `{"messages":[{"content":"Refactor getCustomerOrderByIdV2 cleanly.","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_calculateSHA256Checksum", nil, `{"messages":[{"content":"Call calculateSHA256Checksum before upload.","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_http2ConnectionPoolSize", nil, `{"messages":[{"content":"Tune http2ConnectionPoolSize for throughput.","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_convertStringToUTF8Bytes", nil, `{"messages":[{"content":"Use convertStringToUTF8Bytes on input.","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_getHTTP2ConnectionStatus", nil, `{"messages":[{"content":"Inspect getHTTP2ConnectionStatus metrics.","role":"user"}],"model":"gpt-5"}`, ""},
				{"r2_benign_gemini_aiza", http.Header{"X-Goog-Api-Key": []string{googleKey}}, canonicalCleanChat, "X-Goog-Api-Key"},
				{"r2_benign_gemini_opaque", http.Header{"X-Goog-Api-Key": []string{"gemini-opaque-key-1234567890abcdef"}}, canonicalCleanChat, "X-Goog-Api-Key"},
				{"r2_benign_azure_hex", http.Header{"Api-Key": []string{"0123456789abcdef0123456789abcdef"}}, canonicalCleanChat, "Api-Key"},
				{"r2_benign_azure_opaque", http.Header{"Api-Key": []string{"azure-opaque-key-1234567890abcdef"}}, canonicalCleanChat, "Api-Key"},
			} {
				r2Req, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+"/v1/chat/completions", bytes.NewBufferString(tc.body))
				if err != nil {
					t.Fatalf("%s/%s new req: %v", tgt.name, tc.name, err)
				}
				r2Req.Header.Set("Content-Type", "application/json")
				for k, vals := range tc.hdr {
					r2Req.Header[k] = append([]string(nil), vals...)
				}
				r2Resp, err := client.Do(r2Req)
				if err != nil {
					t.Fatalf("%s/%s Do: %v", tgt.name, tc.name, err)
				}
				r2Body, _ := io.ReadAll(r2Resp.Body)
				_ = r2Resp.Body.Close()
				if r2Resp.StatusCode != http.StatusOK {
					t.Fatalf("%s/%s status=%d body=%s, want 200", tgt.name, tc.name, r2Resp.StatusCode, string(r2Body))
				}
				tgt.mu.Lock()
				upHdr := *tgt.lastHdr
				upBody := *tgt.lastBody
				tgt.mu.Unlock()
				if upBody != tc.body {
					t.Fatalf("%s/%s upstream body=%q, want unchanged %q", tgt.name, tc.name, upBody, tc.body)
				}
				if tc.strippedHz != "" && len(upHdr.Values(tc.strippedHz)) != 0 {
					t.Fatalf("%s/%s leaked %s=%v upstream", tgt.name, tc.name, tc.strippedHz, upHdr.Values(tc.strippedHz))
				}
			}
		})
	}

	t.Run("byok_airlock_off_strips_unused_and_multi_auth_headers", func(t *testing.T) {
		t.Parallel()
		var gotMu sync.Mutex
		var gotHdr http.Header
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotMu.Lock()
			gotHdr = r.Header.Clone()
			gotMu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
		defer up.Close()
		proxy, err := startByokPathProxyWithAirlock(ByokCredentials{
			Protocol: "anthropic",
			BaseURL:  up.URL,
			Path:     "/v1",
			Endpoint: "/messages",
			APIKey:   "sk-ant-configured-3236",
			ModelID:  "claude-3-7-sonnet-20250219",
		}, nil, nil)
		if err != nil {
			t.Fatalf("startByokPathProxyWithAirlock: %v", err)
		}
		defer proxy.Close()

		req, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("anthropic")+"/v1/messages", strings.NewReader(`{"model":"claude-3-7-sonnet-20250219","messages":[{"role":"user","content":"hi"}]}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header["Authorization"] = []string{"Bearer " + openAIKey, "Bearer " + awsKey}
		req.Header.Set("X-Goog-Api-Key", googleKey)
		req.Header.Set("Api-Key", awsKey)
		req.Header.Set("Proxy-Authorization", "Bearer "+awsKey)
		req.Header["X-Api-Key"] = []string{"sk-client-1", "sk-client-2"}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("byok anthropic Do: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("byok airlock-off status=%d, want 200", resp.StatusCode)
		}
		gotMu.Lock()
		hdr := gotHdr
		gotMu.Unlock()
		for _, stripped := range []string{"Authorization", "X-Goog-Api-Key", "Api-Key", "Proxy-Authorization"} {
			if len(hdr.Values(stripped)) != 0 {
				t.Fatalf("byok airlock-off leaked %s=%v", stripped, hdr.Values(stripped))
			}
		}
		if vals := hdr.Values("X-Api-Key"); len(vals) != 1 || vals[0] != "sk-ant-configured-3236" {
			t.Fatalf("byok anthropic upstream X-Api-Key=%v, want [sk-ant-configured-3236]", vals)
		}
	})

	t.Run("byok_anthropic_strict_blocks_unused_auth_and_allows_single_x_api_key", func(t *testing.T) {
		t.Parallel()
		var upCalls atomic.Int32
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
		defer up.Close()
		proxy, err := startByokPathProxyWithAirlock(ByokCredentials{
			Protocol: "anthropic",
			BaseURL:  up.URL,
			Path:     "/v1",
			Endpoint: "/messages",
			APIKey:   "sk-ant-configured-strict-3236",
			ModelID:  "claude-3-7-sonnet-20250219",
		}, nil, makeR9StrictAirlockConfig())
		if err != nil {
			t.Fatalf("startByokPathProxyWithAirlock: %v", err)
		}
		defer proxy.Close()

		badReq, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("anthropic")+"/v1/messages", strings.NewReader(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`))
		badReq.Header.Set("Content-Type", "application/json")
		badReq.Header.Set("X-Api-Key", anthropicKey)
		badReq.Header.Set("Authorization", "Bearer "+openAIKey)
		badResp, err := client.Do(badReq)
		if err != nil {
			t.Fatalf("byok anthropic dual auth Do: %v", err)
		}
		_, _ = io.ReadAll(badResp.Body)
		_ = badResp.Body.Close()
		if badResp.StatusCode != http.StatusForbidden || upCalls.Load() != 0 {
			t.Fatalf("byok anthropic dual auth status=%d calls=%d, want 403/0", badResp.StatusCode, upCalls.Load())
		}

		okReq, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("anthropic")+"/v1/messages", strings.NewReader(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`))
		okReq.Header.Set("Content-Type", "application/json")
		okReq.Header.Set("X-Api-Key", anthropicKey)
		okReq.Header.Set("Anthropic-Version", "2023-06-01")
		okResp, err := client.Do(okReq)
		if err != nil {
			t.Fatalf("byok anthropic valid auth Do: %v", err)
		}
		_, _ = io.ReadAll(okResp.Body)
		_ = okResp.Body.Close()
		if okResp.StatusCode != http.StatusOK || upCalls.Load() != 1 {
			t.Fatalf("byok anthropic valid auth status=%d calls=%d, want 200/1", okResp.StatusCode, upCalls.Load())
		}
	})
}
