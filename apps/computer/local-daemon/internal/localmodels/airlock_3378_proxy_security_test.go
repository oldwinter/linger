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

func testProxy3378ChecksumValid18Digit(prefix17 string) string {
	weights := [17]int{7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2}
	const checkChars = "10X98765432"
	sum := 0
	for i := 0; i < 17; i++ {
		sum += int(prefix17[i]-'0') * weights[i]
	}
	return prefix17 + string(checkChars[sum%11])
}

func testProxy3378BuildP01Body(tailPII string) string {
	var b strings.Builder
	b.WriteString(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1`)
	for i := 1; i <= 16; i++ {
		fmt.Fprintf(&b, "0000001234567%02d", i)
	}
	added := 0
	for i := 1; added < 16; i++ {
		decoy := testProxy3378ChecksumValid18Digit(fmt.Sprintf("91010119900307%03d", i))
		if decoy[17] == 'X' {
			continue
		}
		b.WriteString("000000")
		b.WriteString(decoy)
		added++
	}
	b.WriteString("000000")
	b.WriteString(tailPII)
	b.WriteString("0000001}}")
	return b.String()
}

func TestByokAndExternalGatewayProxyIssue3378All12Defects(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	ssn := "123-45-6789"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	cleanAnthropic := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`

	lowRatioAWS := "QUtJQYGCg4SFMDAwMIGCg4SFVEVTVIGCg4SFRkFLRYGCg4SFOTk5OYGC"
	lowRatioSSN := "MTIzLYGCg4Q0NS2BgoOENjc4OYGCg4Q"
	lowRatioGoogSSN := "AIza" + base64.RawURLEncoding.EncodeToString([]byte("123-\x81\x82\x83\x84\x8545-\x81\x82\x83\x84\x856789\x81\x82\x83\x84\x85"))
	nestedEmbB64 := base64.RawURLEncoding.EncodeToString([]byte("x:\x81QUtJ\x81QTAw\x81MDBU\x81RVNU\x81RkFL\x81RTk5\x81OTk="))
	nestedSpaceB64 := base64.RawURLEncoding.EncodeToString([]byte("QUtJ \x81QTAw \x81MDBU \x81RVNU \x81RkFL \x81RTk5 \x81OTk="))
	jwtShiftSpace := "a" + base64.RawURLEncoding.EncodeToString([]byte("QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))
	jwtShift4LayerBS := "a" + base64.RawURLEncoding.EncodeToString([]byte("%2525255CbAKIA%2525255Cb0000TESTFAKE9999"))
	dummy17 := strings.Repeat("00000012345678", 17)
	pad8200 := strings.Repeat(" ", 8200)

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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3378")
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
		ShortAgentID:          "dsh-3378-verify",
		ConversationSessionID: "conv-3378-matrix",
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
		{"p01_16_decoys_visa", "/v1/chat/completions", nil, testProxy3378BuildP01Body("4532015112830366"), "4532015112830366"},
		{"p01_16_decoys_cn_mobile", "/v1/chat/completions", nil, testProxy3378BuildP01Body("13812345678"), "13812345678"},
		// P0-2
		{"p02_slash_probes_9th_ssn", "/v1/chat/completions", nil, chatContent("see aaa/aaa/aaa/aaa/aaa/aaa/aaa/aaa/a/YW/DqTEyMy00NS02Nzg5IA=="), ssn},
		// P0-3
		{"p03_bearer_sk_47pct_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + lowRatioAWS}}, cleanChat, awsKey},
		{"p03_x_api_key_sk_47pct_aws", "/v1/messages", http.Header{"X-Api-Key": []string{"sk-" + lowRatioAWS}}, cleanAnthropic, awsKey},
		{"p03_x_goog_aiza_38pct_ssn", "/v1/chat/completions", http.Header{"X-Goog-Api-Key": []string{lowRatioGoogSSN}}, cleanChat, ssn},
		{"p03_bearer_sk_nested_emb", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + nestedEmbB64}}, cleanChat, awsKey},
		{"p03_bearer_sk_nested_space", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + nestedSpaceB64}}, cleanChat, awsKey},
		{"p03_jwt_47pct_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, lowRatioSSN)}}, cleanChat, ssn},
		{"p03_jwt_shift1_space_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtShiftSpace)}}, cleanChat, awsKey},
		{"p03_jwt_shift1_xx_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, "aMTIzLTQ1LTY3ODkxx")}}, cleanChat, ssn},
		{"p03_jwt_shift1_4layer_bs", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtShift4LayerBS)}}, cleanChat, awsKey},
		// P0-4
		{"p04_1char_split_aws", "/v1/chat/completions", nil, chatContent("Q U t J Q T A w M D B U R V N U R k F L R T k 5 O T k ="), awsKey},
		{"p04_lead_q_split_aws", "/v1/chat/completions", nil, chatContent("Q UtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		{"p04_trail_k_aws", "/v1/chat/completions", nil, chatContent("QUtJ QTAw MDBU RVNU RkFL RTk5 OT k"), awsKey},
		{"p04_trail_kg_ssn", "/v1/chat/completions", nil, chatContent("MTIz LTQ1 LTY3 OD kg"), ssn},
		// P0-5
		{"p05_short_rawurl_x81_ssn", "/v1/chat/completions", nil, chatContent("ref MTIzLYE0NS2BNjc4OQ"), ssn},
		{"p05_space_split_x81_aws", "/v1/chat/completions", nil, chatContent("QUtJ QYEw MDAw gVRF U1SB RkFL RYk5 OTk5"), awsKey},
		{"p05_responses_call_id_x81_aws", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_QUtJQYEwMDAwgVRFU1SBRkFLRYE5OTk5","name":"run","arguments":"{}"}]}`, awsKey},
		// P0-6
		{"p06_data_uri_4layer_bs_aws", "/v1/chat/completions", nil, chatContent("data:text/plain,%252525255CbAKIA%252525255Cb0000TESTFAKE9999"), awsKey},
		{"p06_data_uri_8kib_intermediate_aws", "/v1/chat/completions", nil, chatContent("data:text/plain," + pad8200 + "%2541KIA0000TESTFAKE9999%25255Cu0031"), awsKey},
		// P0-7
		{"p07_visa_8_zeros", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `0000004532015700000000000001}}`, "4532015700000000"},
		{"p07_cn_mobile_7_zeros", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000138100000000000001}}`, "13810000000"},
		// P0-8
		{"p08_hdr_openai_org_shift1_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"aMTIzLTQ1LTY3ODk="}}, cleanChat, ssn},
		{"p08_hdr_openai_org_eq2_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"==MTIzLTQ1LTY3ODk="}}, cleanChat, ssn},
		{"p08_hdr_custom_shift1_ssn", "/v1/chat/completions", http.Header{"X-Custom-Header": []string{"aMTIzLTQ1LTY3ODk="}}, cleanChat, ssn},
		{"p08_model_shift2_aws", "/v1/chat/completions", nil, `{"model":"gpt-abQUtJQTAwMDBURVNURkFLRTk5OTk","messages":[{"role":"user","content":"hi"}]}`, awsKey},
		{"p08_responses_call_id_xx_ssn", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_aMTIzLTQ1LTY3ODkxx","name":"run","arguments":"{}"}]}`, ssn},
		// P0-9
		{"p09_u2065_aws", "/v1/chat/completions", nil, chatContent("AKIA\u20650000TESTFAKE9999"), awsKey},
		{"p09_ue0080_aws", "/v1/chat/completions", nil, chatContent("AKIA\U000e00800000TESTFAKE9999"), awsKey},
		// P1-1
		{"p1_1_comma_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk="), awsKey},
		{"p1_1_backtick_b64_aws", "/v1/chat/completions", nil, chatContent("`QUtJ` `QTAw` `MDBU` `RVNU` `RkFL` `RTk5` `OTk=`"), awsKey},
		{"p1_1_numbered_list_aws", "/v1/chat/completions", nil, chatContent("1. QUtJ\n2. QTAw\n3. MDBU\n4. RVNU\n5. RkFL\n6. RTk5\n7. OTk="), awsKey},
		{"p1_1_compound_quote_dash_aws", "/v1/chat/completions", nil, chatContent("> - QUtJ\n> - QTAw\n> - MDBU\n> - RVNU\n> - RkFL\n> - RTk5\n> - OTk="), awsKey},
		{"p1_1_width5_titlecase_bin", "/v1/chat/completions", nil, chatContent("Check:\n" + strings.Repeat("Aovza\n", 20)), ""},
		{"p1_1_nonuniform_5_3_bin", "/v1/chat/completions", nil, chatContent(strings.Repeat("gYKDg YKD ", 10)), ""},
		// P1-2
		{"p1_2_camel_aws_digit1", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestHandler" + awsKey + "1"), awsKey},
		{"p1_2_camel_aws_7upper", "/v1/chat/completions", nil, chatContent("handleUserOrderServiceRequestHandlerManagerController" + awsKey + "ABCDEFG"), awsKey},
		// P2-1
		{"p2_1_upper_snake_mixed_3char", "/v1/chat/completions", nil, chatContent("DATA_AREA_A1B_C2E_D3I_F4O_G5U_H6A_J7E_K8I_L9O_M0U_N1A_P2E_Q3I_R4O_S5U_T6A_V7E_W8I_X9O_Y0U_Z1AA"), ""},
	}

	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		{"benign_protocol_headers", "/v1/chat/completions", http.Header{
			"OpenAI-Organization": []string{"org-aBcDeFgHiJkLmNoPqRsTuVwX"},
			"OpenAI-Project":      []string{"proj_aBcDeFgHiJkLmNoPqRsTuVwX"},
			"Anthropic-Beta":      []string{"prompt-caching-2024-07-31"},
			"X-Request-Id":        []string{"req_0123456789abcdef0123456789abcdef"},
		}, cleanChat},
		{"benign_deep_path_and_csv", "/v1/chat/completions", nil, chatContent("Inspect a/b/c/d/e/f/g/h/i/j/file.go with a, b, c; col1 | col2 | col3; `alpha` `beta`")},
		{"benign_numbered_and_names", "/v1/chat/completions", nil, chatContent("1. First item\n2. Second item\nAlice Bob Carol Dave Eve Frank")},
		{"benign_cpp_and_macros", "/v1/chat/completions", nil, chatContent("C++20 C++23 __STDCPP_DEFAULT_NEW_ALIGNMENT__ HTTP2_MAX_FRAME_SIZE")},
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
