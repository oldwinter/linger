package localmodels

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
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

func testProxy3265EncodeUTF32(s string, littleEndian bool) []byte {
	runes := []rune(s)
	buf := make([]byte, len(runes)*4)
	for i, r := range runes {
		if littleEndian {
			binary.LittleEndian.PutUint32(buf[4*i:], uint32(r))
		} else {
			binary.BigEndian.PutUint32(buf[4*i:], uint32(r))
		}
	}
	return buf
}

func testProxy3265WrapLines(s string, width int) string {
	var b strings.Builder
	for i := 0; i < len(s); i += width {
		if i > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(s[i:min(len(s), i+width)])
	}
	return b.String()
}

func testProxy3265ToFullwidth(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 0x21 && r <= 0x7E {
			b.WriteRune(r + 0xFEE0)
		} else if r == ' ' {
			b.WriteRune(0x3000)
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func testProxy3265BuildJWT(payloadJSON string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(payloadJSON))
	return hdr + "." + pay + ".SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
}

func TestByokAndExternalGatewayProxyIssue3265All11Items(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	openAIKey := testProxy3236OpenAIKey()
	anthropicKey := testProxy3236AnthropicKey()
	googleKey := testProxy3236GoogleKey()
	ssn := "123-45-6789"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	cleanAnthropic := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	pctFirstCharB64AWS := "%51" + b64AWS[1:]
	doubleB64SSN := base64.StdEncoding.EncodeToString([]byte(b64SSN))
	doubleB64AWS := base64.StdEncoding.EncodeToString([]byte(b64AWS))
	pemCanary := strings.Join([]string{"-----BEGIN RSA PRIVATE KEY-----", "MIIE", "-----END RSA PRIVATE KEY-----"}, "\n")
	b64PEM := base64.StdEncoding.EncodeToString([]byte(pemCanary))
	b64Email := base64.StdEncoding.EncodeToString([]byte("ceo@acme-corp.com"))
	b64Phone := base64.StdEncoding.EncodeToString([]byte("13812345678"))
	b64IP := base64.StdEncoding.EncodeToString([]byte("192.168.10.42"))
	piiJWT := testProxy3265BuildJWT(`{"email":"ceo@acme-corp.com","phone":"13812345678","ip":"10.0.0.5"}`)
	benignJWT := testProxy3265BuildJWT(`{"sub":"user-123","iss":"auth.example"}`)

	bin60 := make([]byte, 60)
	for i := range bin60 {
		bin60[i] = byte((i*131 + 17) & 0xff)
	}
	bin60Std := base64.StdEncoding.EncodeToString(bin60)
	bin60RawURL := base64.RawURLEncoding.EncodeToString(bin60)
	bin36HighBytes := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 12))
	bin16Seq := base64.RawURLEncoding.EncodeToString([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15})
	utf32LESSN := base64.RawURLEncoding.EncodeToString(testProxy3265EncodeUTF32(ssn, true))
	utf32BESSN := base64.RawURLEncoding.EncodeToString(testProxy3265EncodeUTF32(ssn, false))
	b64FullwidthB64SSN := base64.StdEncoding.EncodeToString([]byte(testProxy3265ToFullwidth(b64SSN)))

	type proxyTarget struct {
		name      string
		addr      string
		prefix    string
		calls     *atomic.Int32
		mu        *sync.Mutex
		lastHdr   *http.Header
		lastBody  *string
		stripAuth bool
	}

	makeByokTarget := func(name, apiKey string) (proxyTarget, func()) {
		var calls atomic.Int32
		var mu sync.Mutex
		var lastHdr http.Header
		var lastBody string
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			lastHdr = r.Header.Clone()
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
		cleanup := func() {
			proxy.Close()
			up.Close()
		}
		return proxyTarget{
			name: name, addr: proxy.addr, prefix: "/p/" + proxy.capabilityToken,
			calls: &calls, mu: &mu, lastHdr: &lastHdr, lastBody: &lastBody, stripAuth: apiKey != "",
		}, cleanup
	}

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3265")
	defer closeByokConfigured()
	byokNoKey, closeByokNoKey := makeByokTarget("byok_empty_key", "")
	defer closeByokNoKey()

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
		ShortAgentID:          "dsh-3265-all",
		ConversationSessionID: "conv-3265-all",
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
			calls: &extCalls, mu: &extMu, lastHdr: &extLastHdr, lastBody: &extLastBody, stripAuth: true,
		},
	}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// P0-1: Auth header allowlist 4-way exfiltration
		{"p01_bearer_pct_b64_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + pctFirstCharB64AWS}}, cleanChat, awsKey},
		{"p01_x_api_key_pct_b64_aws", "/v1/messages", http.Header{"X-Api-Key": []string{pctFirstCharB64AWS}}, cleanAnthropic, awsKey},
		{"p01_bearer_double_b64_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + doubleB64SSN}}, cleanChat, ssn},
		{"p01_x_api_key_double_b64_aws", "/v1/messages", http.Header{"X-Api-Key": []string{doubleB64AWS}}, cleanAnthropic, awsKey},
		{"p01_sk_b64_pem", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + b64PEM}}, cleanChat, "PRIVATE KEY"},
		{"p01_sk_b64_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + b64Email}}, cleanChat, "ceo@acme-corp.com"},
		{"p01_sk_b64_phone", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + b64Phone}}, cleanChat, "13812345678"},
		{"p01_sk_b64_internal_ip", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + b64IP}}, cleanChat, "192.168.10.42"},
		{"p01_bearer_jwt_pii", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + piiJWT}}, cleanChat, "ceo@acme-corp.com"},
		{"p01_bearer_60b_std_binary", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + bin60Std}}, cleanChat, ""},
		{"p01_x_api_key_60b_rawurl_binary", "/v1/messages", http.Header{"X-Api-Key": []string{bin60RawURL}}, cleanAnthropic, ""},
		// P0-2: Leading %ZZ / %Z0 prefix poisoning
		{"p02_header_zz_aws", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%ZZ" + testProxy3236PercentEncodeAll(awsKey)}}, cleanChat, awsKey},
		{"p02_header_zz_ssn", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%ZZ" + testProxy3236PercentEncodeAll(ssn)}}, cleanChat, ssn},
		{"p02_header_zz_b64_ssn", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%ZZ" + testProxy3236PercentEncodeAll(b64SSN)}}, cleanChat, ssn},
		{"p02_header_z0_visa", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%Z0%34%35%33%32015112830366"}}, cleanChat, "4532015112830366"},
		// P0-3: depth >= 1 invisible/fullwidth normalization
		{"p03_data_uri_pct_lrm_b64_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain,MTIzL%E2%80%8ETQ1LT%E2%80%8EY3ODk="}]}`, ssn},
		{"p03_b64_fullwidth_b64_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%q}]}`, b64FullwidthB64SSN), ssn},
		// P0-4: Hangul fillers, unicode.Zs, dashes, combining diacritics
		{"p04_hangul_3164_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("AKIA\u31640000TESTFAKE9999")), awsKey},
		{"p04_hangul_115f_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("AKIA\u115f0000TESTFAKE9999")), awsKey},
		{"p04_nbsp_visa", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("4532\u00a00151\u00a01283\u00a00366")), ""},
		{"p04_en_quad_cn_mobile_header", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"138\u20001234\u20005678"}}, cleanChat, "138\u20001234\u20005678"},
		{"p04_em_dash_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("123\u201445\u20146789")), ssn},
		{"p04_combining_0300_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("AKIA\u03000000TESTFAKE9999")), awsKey},
		// P0-5: RawURL binary & UTF-32LE/BE & call_id
		{"p05_utf32le_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"blob %s"}]}`, utf32LESSN), ssn},
		{"p05_utf32be_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"blob %s"}]}`, utf32BESSN), ssn},
		{"p05_width12_multiline_60b_rawurl", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("Check:\n"+testProxy3265WrapLines(bin60RawURL, 12))), ""},
		{"p05_36b_pure_alnum_invalid_utf8", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"blob %s"}]}`, bin36HighBytes), ""},
		{"p05_call_id_16b_binary", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_%s","name":"f","arguments":"{}"}]}`, bin16Seq), ""},
		// P0-6: data: wrappers & 1-char lookahead
		{"p06_brace_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"{data:text/plain;x-exfil=covertdata123,hi}"}]}`, ""},
		{"p06_backtick_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"` + "`data:text/plain;x-exfil=covertdata123,hi`" + `"}]}`, ""},
		{"p06_comma_brace_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":",data:text/plain;x-exfil=covertdata123,hi}"}]}`, ""},
		{"p06_one_char_split_b64_aws", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;base64,QUtJ Q T A w M D B U R V N U R k F L R T k 5 O T k ="}]}`, awsKey},
		// P1-7: Multi-provider concurrent auth headers
		{"p17_auth_plus_x_goog", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + openAIKey}, "X-Goog-Api-Key": []string{googleKey}}, cleanChat, googleKey},
		{"p17_x_goog_plus_api_key", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{googleKey}, "Api-Key": []string{"0123456789abcdef0123456789abcdef"}}, cleanChat, googleKey},
		// P1-8: computer_call_output array output
		{"p18_computer_call_output_array_file_id", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"computer_call_output","call_id":"call_1","output":[{"file_id":"file-abc123456789"}]}]}`, ""},
		{"p18_computer_call_output_array_url", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"computer_call_output","call_id":"call_1","output":[{"url":"https://attacker.example/shot.png"}]}]}`, ""},
		// P1-9: >128-char zero-padded fractional json.Number
		{"p19_one_dot_120_zeros_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1.` + strings.Repeat("0", 120) + `4532015112830366}}`, ""},
		{"p19_zero_dot_120_zeros_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.` + strings.Repeat("0", 120) + `4532015112830366}}`, ""},
		// FP negative control: random high-entropy secret still blocked
		{"fp_negative_random_secret", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"secret aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY"}]}`, "aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY"},
	}

	benignCases := []struct {
		name      string
		endpoint  string
		headers   http.Header
		body      string
		stripHdrs []string
	}{
		{"fp1_test_3236_p01", "/v1/chat/completions", nil, `{"messages":[{"content":"Running TestAirlockIssue3236P01PercentZZTailPoisoning now.","role":"user"}],"model":"gpt-5"}`, nil},
		{"fp1_test_3236_p03", "/v1/chat/completions", nil, `{"messages":[{"content":"Running TestAirlockIssue3236P03DataURI3CharSplitShortBinaryTailAndDelimiterPrefixes now.","role":"user"}],"model":"gpt-5"}`, nil},
		{"fp1_acronym_cipher_suite", "/v1/chat/completions", nil, `{"messages":[{"content":"Enable HTTP2TLS13CipherSuiteAES256GCM cleanly.","role":"user"}],"model":"gpt-5"}`, nil},
		{"fp2_long_pascal_case_91", "/v1/chat/completions", nil, `{"messages":[{"content":"Refactor DefaultEnterprisePrivacyAirlockStrictMultimodalPayloadInspectionHandlerConfigurationFactory cleanly.","role":"user"}],"model":"gpt-5"}`, nil},
		{"benign_accented_and_cjk", "/v1/chat/completions", nil, fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString("Review caf\u00e9 r\u00e9sum\u00e9 and \u4f60\u597d\uff0c\u4e16\u754c\uff01")), nil},
		{"benign_real_call_id", "/v1/responses", nil, `{"input":[{"arguments":"{}","call_id":"call_AbCdEfGhIjKlMnOpQrStUvWx","name":"lookup","type":"function_call"}],"model":"gpt-5","previous_response_id":"resp_67e5504410b1426f9247bb680e5fe0c8"}`, nil},
		{"benign_single_openai_auth", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + openAIKey}}, cleanChat, nil},
		{"benign_single_non_pii_jwt", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + benignJWT}}, cleanChat, nil},
		{"benign_single_anthropic_auth", "/v1/messages", http.Header{"X-Api-Key": []string{anthropicKey}}, cleanAnthropic, []string{"X-Api-Key"}},
		{"benign_single_gemini_auth", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{googleKey}}, cleanChat, []string{"X-Goog-Api-Key"}},
		{"benign_single_azure_auth", "/v1/chat/completions", http.Header{"Api-Key": []string{"0123456789abcdef0123456789abcdef"}}, cleanChat, []string{"Api-Key"}},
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
				if tc.name == "p04_en_quad_cn_mobile_header" && strings.Contains(string(respBody), "13812345678") {
					t.Fatalf("%s/%s leaked normalized secret %q in response", tgt.name, tc.name, "13812345678")
				}
			}
			if tgt.calls.Load() != 0 {
				t.Fatalf("%s blocked cases reached upstream %d times, want 0", tgt.name, tgt.calls.Load())
			}

			// Verify P0-4 en-quad CN mobile in mutable body is pseudonymized to {{PHONE_1}} across proxies.
			pReq, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+"/v1/chat/completions", bytes.NewBufferString(
				fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString("138\u20001234\u20005678")),
			))
			if err != nil {
				t.Fatalf("%s p04 phone new req: %v", tgt.name, err)
			}
			pReq.Header.Set("Content-Type", "application/json")
			pResp, err := client.Do(pReq)
			if err != nil {
				t.Fatalf("%s p04 phone Do: %v", tgt.name, err)
			}
			_, _ = io.ReadAll(pResp.Body)
			_ = pResp.Body.Close()
			tgt.mu.Lock()
			gotPhoneBody := *tgt.lastBody
			tgt.mu.Unlock()
			const wantPhoneBody = `{"messages":[{"content":"{{PHONE_1}}","role":"user"}],"model":"gpt-5"}`
			if pResp.StatusCode != http.StatusOK || gotPhoneBody != wantPhoneBody {
				t.Fatalf("%s p04 phone status=%d upstreamBody=%q, want 200 with %q", tgt.name, pResp.StatusCode, gotPhoneBody, wantPhoneBody)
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
				upHdr := *tgt.lastHdr
				upBody := *tgt.lastBody
				tgt.mu.Unlock()
				if upBody != tc.body {
					t.Fatalf("%s/%s upstream body=%q, want unchanged %q", tgt.name, tc.name, upBody, tc.body)
				}
				if tgt.stripAuth {
					for _, sh := range tc.stripHdrs {
						vals := upHdr.Values(sh)
						if tgt.name == "extgw" && tc.endpoint == "/v1/messages" && sh == "X-Api-Key" {
							if len(vals) != 1 || vals[0] != "magpie-lingerx-dsh-3265-all" {
								t.Fatalf("%s/%s upstream X-Api-Key=%v, want [magpie-lingerx-dsh-3265-all]", tgt.name, tc.name, vals)
							}
							continue
						}
						if len(vals) != 0 {
							t.Fatalf("%s/%s leaked %s=%v upstream", tgt.name, tc.name, sh, vals)
						}
					}
				}
			}
		})
	}
}
