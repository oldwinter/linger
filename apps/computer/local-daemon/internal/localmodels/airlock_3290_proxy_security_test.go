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

func testProxy3290NestedBase64(raw []byte, layers int) string {
	cur := raw
	for range layers {
		cur = []byte(base64.StdEncoding.EncodeToString(cur))
	}
	return string(cur)
}

func testProxy3290WrapUneven(s string, widths []int) string {
	var b strings.Builder
	pos := 0
	for i, w := range widths {
		if pos >= len(s) {
			break
		}
		if i > 0 {
			b.WriteByte('\n')
		}
		end := min(len(s), pos+w)
		b.WriteString(s[pos:end])
		pos = end
	}
	if pos < len(s) {
		b.WriteByte('\n')
		b.WriteString(s[pos:])
	}
	return b.String()
}

func testProxy3290PseudoCamelBinary(totalLen int) string {
	blocks := []string{"Abcd", "Efgh", "Ijkl", "Mnop", "Qrst", "Uvwx", "Yzab", "Cdef"}
	var b strings.Builder
	for i := 0; b.Len() < totalLen; i++ {
		b.WriteString(blocks[i%len(blocks)])
	}
	return b.String()[:totalLen]
}

func testProxy3290BuildJWTWithSig(payloadJSON, sig string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(payloadJSON))
	return hdr + "." + pay + "." + sig
}

func TestExternalGatewayProxyIssue3290StrictValidShortAgentIDsAllowed(t *testing.T) {
	t.Parallel()

	for _, shortAgentID := range []string{"dsh-3265-verify", "agent-01-prod"} {
		t.Run("short_agent_id/"+shortAgentID, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			var mu sync.Mutex
			var lastAuth, lastAPIKey, lastBody string
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				lastAuth = r.Header.Get("Authorization")
				lastAPIKey = r.Header.Get("X-Api-Key")
				lastBody = string(b)
				mu.Unlock()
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

			lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
				ShortAgentID:          shortAgentID,
				ConversationSessionID: "conv-3290-" + shortAgentID,
			})
			if err != nil {
				t.Fatalf("RegisterOperation(%s): %v", shortAgentID, err)
			}
			defer lease.Revoke()

			wantKey := "magpie-lingerx-" + shortAgentID
			client := &http.Client{Timeout: 5 * time.Second}

			// OpenAI chat request -> ExternalGatewayProxy injects Authorization: Bearer magpie-lingerx-<shortAgentID>
			chatBody := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
			req, err := http.NewRequest(http.MethodPost, "http://"+extProxy.Addr()+"/p/"+lease.CapabilityToken()+"/v1/chat/completions", bytes.NewBufferString(chatBody))
			if err != nil {
				t.Fatalf("new chat req: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("chat Do: %v", err)
			}
			respBody, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("chat status=%d body=%s, want 200", resp.StatusCode, string(respBody))
			}
			mu.Lock()
			gotAuth, gotBody := lastAuth, lastBody
			mu.Unlock()
			if gotAuth != "Bearer "+wantKey || gotBody != chatBody {
				t.Fatalf("chat upstream auth=%q body=%q, want Bearer %s / %s", gotAuth, gotBody, wantKey, chatBody)
			}

			// Anthropic messages request -> ExternalGatewayProxy injects X-Api-Key: magpie-lingerx-<shortAgentID>
			anthBody := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`
			aReq, err := http.NewRequest(http.MethodPost, "http://"+extProxy.Addr()+"/p/"+lease.CapabilityToken()+"/v1/messages", bytes.NewBufferString(anthBody))
			if err != nil {
				t.Fatalf("new anthropic req: %v", err)
			}
			aReq.Header.Set("Content-Type", "application/json")
			aResp, err := client.Do(aReq)
			if err != nil {
				t.Fatalf("anthropic Do: %v", err)
			}
			aRespBody, _ := io.ReadAll(aResp.Body)
			_ = aResp.Body.Close()
			if aResp.StatusCode != http.StatusOK {
				t.Fatalf("anthropic status=%d body=%s, want 200", aResp.StatusCode, string(aRespBody))
			}
			mu.Lock()
			gotAPIKey := lastAPIKey
			mu.Unlock()
			if gotAPIKey != wantKey {
				t.Fatalf("anthropic upstream X-Api-Key=%q, want %q", gotAPIKey, wantKey)
			}
			if calls.Load() != 2 {
				t.Fatalf("upstream calls=%d, want 2", calls.Load())
			}
		})
	}
}

func TestByokAndExternalGatewayProxyIssue3290All12Items(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	anthropicKey := testProxy3236AnthropicKey()
	highEntropy := strings.Join([]string{"K9mP4xQ7", "vR2nL8wZ", "5jT3cF6h", "B1dY0sA9"}, "")
	ssn := "123-45-6789"
	mobile := "13812345678"
	cnID := "110101199003074311"
	ip := "192.168.10.42"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	cleanAnthropic := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	bin60 := make([]byte, 60)
	for i := range bin60 {
		bin60[i] = byte((i*131 + 17) & 0xff)
	}
	bin60Std := base64.StdEncoding.EncodeToString(bin60)
	bin60RawURL := base64.RawURLEncoding.EncodeToString(bin60)
	highBytes36 := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 12))
	highBytes66 := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 22))

	utf16SSN := make([]byte, len(ssn)*2)
	for i := 0; i < len(ssn); i++ {
		utf16SSN[2*i] = ssn[i]
	}
	b64x5UTF16SSN := testProxy3290NestedBase64(utf16SSN, 5)
	b64x5Bin60 := testProxy3290NestedBase64(bin60, 5)

	dblPctAWS := "%2541%254b%2549%25410000TESTFAKE9999"
	b64DblPctAWS := base64.StdEncoding.EncodeToString([]byte(dblPctAWS))
	jwtDblPctAWS := testProxy3265BuildJWT(`{"sub":"user-123","d":"` + dblPctAWS + `"}`)
	b64PctUnicodeSSN := base64.StdEncoding.EncodeToString([]byte(`%5Cu003123-45-6789`))
	sigSmuggle := base64.RawURLEncoding.EncodeToString([]byte("\x00\x81\x82" + awsKey + "\x00\x81\x82"))
	jwtSigSmuggle := testProxy3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, sigSmuggle)
	jwtHighEntropy := testProxy3265BuildJWT(`{"sub":"user-123","d":"` + highEntropy + `"}`)
	b64Anthropic := base64.StdEncoding.EncodeToString([]byte(anthropicKey))
	jwtAnthropic := testProxy3265BuildJWT(`{"sub":"user-123","k":"` + anthropicKey + `"}`)

	camel68BNul := "AAaaaAAaaaAAaaa" + strings.Repeat("Abcd", 19)
	camel88B := testProxy3290PseudoCamelBinary(88)
	multilineCamel132B := testProxy3265WrapLines(testProxy3290PseudoCamelBinary(176), 24)
	twoCharExhaust := "data:text/plain;base64,Imlm " + strings.Repeat("Im lm ", 16) + "QU tJ QT Aw MD BU RV NU Rk FL RT k5 OT k="

	var codeReview strings.Builder
	codeReview.WriteString("Review handlers:\n")
	for i := 1; i <= 285; i++ {
		fmt.Fprintf(&codeReview, "func HandleUserOrderItem%03dRequest(ctx Context) error { return nil }\n", i)
	}
	codeReviewJSON := fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString(codeReview.String()))
	codeReviewWithSecretJSON := fmt.Sprintf(`{"messages":[{"content":%s,"role":"user"}],"model":"gpt-5"}`, testProxy3236JSONString(codeReview.String()+"\n"+b64SSN))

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
		cleanup := func() {
			proxy.Close()
			up.Close()
		}
		return proxyTarget{
			name: name, addr: proxy.addr, prefix: "/p/" + proxy.capabilityToken,
			calls: &calls, mu: &mu, lastBody: &lastBody,
		}, cleanup
	}

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3290")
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
		ConversationSessionID: "conv-3290-matrix",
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

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// P0-1
		{"p01_bearer_tilde_b64_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer ~" + b64AWS}}, cleanChat, awsKey},
		{"p01_bearer_pct_b64_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer %" + b64AWS}}, cleanChat, awsKey},
		{"p01_bearer_pctz_b64_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer %Z" + b64SSN}}, cleanChat, ssn},
		{"p01_x_api_key_tilde_60b_std", "/v1/messages", http.Header{"X-Api-Key": []string{"~" + bin60Std}}, cleanAnthropic, ""},
		{"p01_x_goog_bang_b64_aws", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{"!" + b64AWS}}, cleanChat, awsKey},
		{"p01_api_key_dollar_b64_ssn", "/v1/chat/completions", http.Header{"Api-Key": []string{"$" + b64SSN}}, cleanChat, ssn},
		// P0-2
		{"p02_bearer_b64x5_utf16le_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + b64x5UTF16SSN}}, cleanChat, ssn},
		{"p02_x_api_key_b64x5_bin60", "/v1/messages", http.Header{"X-Api-Key": []string{b64x5Bin60}}, cleanAnthropic, ""},
		// P0-3
		{"p03_b64_double_pct_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + b64DblPctAWS}}, cleanChat, awsKey},
		{"p03_jwt_double_pct_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtDblPctAWS}}, cleanChat, awsKey},
		{"p03_b64_pct_unicode_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + b64PctUnicodeSSN}}, cleanChat, ssn},
		{"p03_jwt_sig_printable_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtSigSmuggle}}, cleanChat, awsKey},
		{"p03_jwt_high_entropy", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtHighEntropy}}, cleanChat, highEntropy},
		{"p03_x_api_key_b64_sk_ant", "/v1/messages", http.Header{"X-Api-Key": []string{b64Anthropic}}, cleanAnthropic, anthropicKey},
		{"p03_jwt_sk_ant", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + jwtAnthropic}}, cleanChat, anthropicKey},
		// P0-4
		{"p04_header_pctz_aws", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%Z" + awsKey}}, cleanChat, awsKey},
		{"p04_header_pctz_ssn", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%Z" + ssn}}, cleanChat, ssn},
		{"p04_header_pctz_mobile", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%Z" + mobile}}, cleanChat, mobile},
		{"p04_header_pctz_cn_id", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%Z" + cnID}}, cleanChat, cnID},
		{"p04_header_pctz_ip", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%Z" + ip}}, cleanChat, ip},
		{"p04_header_pctz_b64_ssn", "/v1/chat/completions", http.Header{"X-Custom-Exfil": []string{"%Z" + b64SSN}}, cleanChat, ssn},
		{"p04_data_uri_zz_pct_aws", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain,%ZZ%41%4b%49%410000TESTFAKE9999"}]}`, awsKey},
		{"p04_data_uri_zz_pct_ssn", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain,%ZZ%31%32%33-45-6789"}]}`, ssn},
		{"p04_data_uri_param_zz_pct_aws", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;x-exfil=%ZZ%41%4b%49%410000TESTFAKE9999,hi"}]}`, awsKey},
		// P0-5
		{"p05_khmer_17b4_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("AKIA\u17b40000TESTFAKE9999")), awsKey},
		{"p05_khmer_17b5_b64_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("MTIzL\u17b5TQ1LT\u17b5Y3ODk=")), ssn},
		{"p05_mongolian_180b_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("AKIA\u180b0000TESTFAKE9999")), awsKey},
		{"p05_cyrillic_0483_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("AKIA\u04830000TESTFAKE9999")), awsKey},
		{"p05_braille_2800_visa", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("4532\u28000151\u28001283\u28000366")), "4532015112830366"},
		{"p05_armenian_058a_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("123\u058a45\u058a6789")), ssn},
		{"p05_small_em_dash_fe58_ssn", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("123\ufe5845\ufe586789")), ssn},
		// P0-6
		{"p06_embedded_aws_camel", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"PrefixTest` + awsKey + `Suffix"}]}`, awsKey},
		{"p06_random_4char_camel", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"KmpvRxqvNlzwJtcfHbdySaabCdefGhij1234"}]}`, "KmpvRxqvNlzwJtcfHbdySaabCdefGhij1234"},
		{"p06_camel_68b_nul_binary", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"blob ` + camel68BNul + `"}]}`, ""},
		{"p06_camel_88char_binary", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"blob ` + camel88B + `"}]}`, ""},
		{"p06_multiline_camel_132b", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("Check:\n"+multilineCamel132B)), ""},
		// P0-7
		{"p07_width2_multiline_60b", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("Check:\n"+testProxy3265WrapLines(bin60RawURL, 2))), ""},
		{"p07_width4_multiline_60b", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("Check:\n"+testProxy3265WrapLines(bin60RawURL, 4))), ""},
		{"p07_uneven_multiline_60b", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("Check:\n"+testProxy3290WrapUneven(bin60RawURL, []int{13, 11, 14, 10, 12, 20}))), ""},
		{"p07_responses_call_id_53_binary", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_%s","name":"run","arguments":"{}"}]}`, highBytes36), ""},
		{"p07_responses_prev_resp_53_binary", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","previous_response_id":"resp_%s","input":"hi"}`, highBytes36), ""},
		{"p07_body_call_66b_binary", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"blob call_` + highBytes66 + `"}]}`, ""},
		// P0-8
		{"p08_pipe_covert_param", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"|data:text/plain;x-exfil=covertdata123,hi|"}]}`, ""},
		{"p08_guillemet_covert_param", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("\u00abdata:text/plain;x-exfil=covertdata123,hi\u00bb")), ""},
		{"p08_corner_bracket_covert_param", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString("\u300cdata:text/plain;x-exfil=covertdata123,hi\u300d")), ""},
		{"p08_two_char_exhaust_aws", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":%s}]}`, testProxy3236JSONString(twoCharExhaust)), awsKey},
		// P0-9
		{"p09_long_int_120_zeros_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + strings.Repeat("0", 120) + `4532015112830366}}`, "4532015112830366"},
		{"p09_leading_nonzero_frac_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.1` + strings.Repeat("0", 120) + `4532015112830366}}`, "4532015112830366"},
		{"p09_neg_exp_120_zeros_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":4532015112830366.` + strings.Repeat("0", 120) + `e-200}}`, "4532015112830366"},
		{"p09_dup_key_shadow_visa", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.` + strings.Repeat("0", 120) + `4532015112830366,"n":1}}`, "4532015112830366"},
		// P1-FP-3 negative control: trailing Base64 secret after 285 CamelCase functions still blocked
		{"p1fp3_code_review_plus_secret", "/v1/chat/completions", nil, codeReviewWithSecretJSON, ssn},
	}

	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		{"p1fp1_bearer_magpie_short_agent", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer magpie-lingerx-dsh-3265-verify"}}, cleanChat},
		{"p1fp1_bearer_magpie_agent_42", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer magpie-lingerx-agent-42"}}, cleanChat},
		{"p1fp2_http2_tls13_aes256_gcm_handler_v2", "/v1/chat/completions", nil, `{"messages":[{"content":"Inspect HTTP2TLS13AES256GCMHandlerV2 carefully.","role":"user"}],"model":"gpt-5"}`},
		{"p1fp2_handle_http2_30s_timeout", "/v1/chat/completions", nil, `{"messages":[{"content":"Debug handleHttp2RequestV2RetryAfter503With30sTimeout please.","role":"user"}],"model":"gpt-5"}`},
		{"p1fp2_retry_after_30s_handler_v2", "/v1/chat/completions", nil, `{"messages":[{"content":"Update RetryAfter30sTimeoutHandlerV2 defaults.","role":"user"}],"model":"gpt-5"}`},
		{"p1fp3_code_review_285_camelcase", "/v1/chat/completions", nil, codeReviewJSON},
		{"benign_real_openai_ids", "/v1/responses", nil, `{"input":[{"arguments":"{}","call_id":"call_abc123XYZ789012345678901","name":"lookup","type":"function_call"}],"model":"gpt-5","previous_response_id":"resp_67e9a1b2c3d4e5f6789012345678901234567890abcdef12"}`},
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
