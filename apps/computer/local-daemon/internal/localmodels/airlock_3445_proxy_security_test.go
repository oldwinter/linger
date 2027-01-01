package localmodels

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestByokAndExternalGatewayProxyIssue3445All11Findings(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	aws1111 := "AKIA" + "1111111111111111"
	ssn := "123-45-6789"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-4o-mini"}`

	skPlusSSN := base64.RawURLEncoding.EncodeToString([]byte("a+MTIzLTQ1LTY3ODk="))
	jwtSigSlashSSN := base64.RawURLEncoding.EncodeToString([]byte("a/MTIzLTQ1LTY3ODk="))
	jwtSigPlusSSN := base64.RawURLEncoding.EncodeToString([]byte("a+MTIzLTQ1LTY3ODk="))
	jwtSigHiPlusAWS := base64.RawURLEncoding.EncodeToString([]byte("Hi+ QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))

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
			ModelID:  "gpt-4o-mini",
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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3445")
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
		ShortAgentID:          "dsh-3445-verify",
		ConversationSessionID: "conv-3445-matrix",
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
			"model":    "gpt-4o-mini",
		})
		return strings.TrimSuffix(buf.String(), "\n")
	}

	var assign110, logs150 strings.Builder
	for i := 0; i < 110; i++ {
		switch i % 3 {
		case 0:
			assign110.WriteString("export SHELL=\"/bin/bash\"\n")
		case 1:
			assign110.WriteString("if order_status==\"done\"\n")
		default:
			assign110.WriteString("const CONFIG=\"production\"\n")
		}
	}
	for i := 0; i < 150; i++ {
		logs150.WriteString("INFO method=GET url=https://api.example.com/v1/items\n")
	}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// P0-1
		{"p01_stream_benign64_plus_200_gpmp", "/v1/chat/completions", nil, chatContent(strings.Repeat("(abcd) ", 64) + strings.Repeat("(gpmp) ", 200)), ""},
		// P0-2
		{"p02_dash_all_upper_nul", "/v1/chat/completions", nil, chatContent("x=AAAB-AAAB-AAAB-AAAB-AAAB-AAB"), ""},
		{"p02_under_all_upper_nul", "/v1/chat/completions", nil, chatContent("x=AAAB_AAAB_AAAB_AAAB_AAAB_AAB"), ""},
		{"p02_slash_all_upper_nul", "/v1/chat/completions", nil, chatContent("x=AAAAAAAAAAAA/AAAAAAAAAAAA/AAAAAAAAAAAA/AAAAAAAAAAAA"), ""},
		// P0-3
		{"p03_body_plus_ssn", "/v1/chat/completions", nil, chatContent("a+MTIzLTQ1LTY3ODk="), ssn},
		{"p03_body_plus_aws", "/v1/chat/completions", nil, chatContent("a+QUtJQTExMTExMTExMTExMTExMTE="), aws1111},
		{"p03_body_plus_png", "/v1/chat/completions", nil, chatContent("a+iVBORw0KGgoAAAANSUhEUg=="), ""},
		{"p03_body_plus_bin16", "/v1/chat/completions", nil, chatContent("a+gYKDgYKDgYKDgYKDgYKDgQ=="), ""},
		{"p03_bearer_sk_plus_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + skPlusSSN}}, cleanChat, ssn},
		{"p03_jwt_payload_slash_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"a/MTIzLTQ1LTY3ODk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA")}}, cleanChat, ssn},
		{"p03_jwt_payload_plus_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"a+MTIzLTQ1LTY3ODk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA")}}, cleanChat, ssn},
		{"p03_jwt_sig_slash_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtSigSlashSSN)}}, cleanChat, ssn},
		{"p03_jwt_sig_plus_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtSigPlusSSN)}}, cleanChat, ssn},
		// P0-4
		{"p04_space_a_plus_b_aws", "/v1/chat/completions", nil, chatContent("a+b QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		{"p04_mixed_delim_a_plus_b_aws", "/v1/chat/completions", nil, chatContent("a+b,QUtJ;QTAw,MDBU;RVNU,RkFL;RTk5,OTk="), awsKey},
		{"p04_wrapped_a_plus_b_aws", "/v1/chat/completions", nil, chatContent("(a+b) (QUtJ) (QTAw) (MDBU) (RVNU) (RkFL) (RTk5) (OTk=)"), awsKey},
		{"p04_multiline_a_plus_b_aws", "/v1/chat/completions", nil, chatContent("a+b\nQUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk="), awsKey},
		{"p04_url_prefix_delim_aws", "/v1/chat/completions", nil, chatContent("https://a.com?QUtJ&QTAw?MDBU&RVNU?RkFL&RTk5?OTk="), awsKey},
		{"p04_iso8601_prefix_delim_aws", "/v1/chat/completions", nil, chatContent("2026-12-30T10:01:00Z:QUtJ:QTAw:MDBU:RVNU:RkFL:RTk5:OTk="), awsKey},
		{"p04_jwt_sig_hi_plus_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtSigHiPlusAWS)}}, cleanChat, awsKey},
		// P0-5
		{"p05_5layer_nested_aws", "/v1/chat/completions", nil, chatContent("(((((QUtJ))))) (((((QTAw))))) (((((MDBU))))) (((((RVNU))))) (((((RkFL))))) (((((RTk5))))) (((((OTk=)))))"), awsKey},
		{"p05_17layer_failclosed", "/v1/chat/completions", nil, chatContent(strings.Repeat("(", 17) + "QUtJ" + strings.Repeat(")", 17)), ""},
		{"p05_double_amp_aws", "/v1/chat/completions", nil, chatContent("QUtJ&&QTAw&&MDBU&&RVNU&&RkFL&&RTk5&&OTk="), awsKey},
		{"p05_double_colon_aws", "/v1/chat/completions", nil, chatContent("QUtJ::QTAw::MDBU::RVNU::RkFL::RTk5::OTk="), awsKey},
		{"p05_table_col0_aws", "/v1/chat/completions", nil, chatContent("| QUtJ | 1 |\n| QTAw | 2 |\n| MDBU | 3 |\n| RVNU | 4 |\n| RkFL | 5 |\n| RTk5 | 6 |\n| OTk= | 7 |"), awsKey},
		{"p05_quoted_yaml_aws", "/v1/chat/completions", nil, chatContent("\"a\": QUtJ\n\"b\": QTAw\n\"c\": MDBU\n\"d\": RVNU\n\"e\": RkFL\n\"f\": RTk5\n\"g\": OTk="), awsKey},
		{"p05_multiline_spaced_parens_aws", "/v1/chat/completions", nil, chatContent("( QUtJ )\n( QTAw )\n( MDBU )\n( RVNU )\n( RkFL )\n( RTk5 )\n( OTk= )"), awsKey},
		// P0-6
		{"p06_nested_brackets_data_uri", "/v1/chat/completions", nil, chatContent("[data:text/plain,a[b]%2541KIA0000TESTFAKE9999]"), awsKey},
		{"p06_nested_braces_data_uri", "/v1/chat/completions", nil, chatContent("{data:text/plain,a{b}%2541KIA0000TESTFAKE9999}"), awsKey},
		{"p06_quoted_param_close_paren_octet", "/v1/chat/completions", nil, chatContent(`(data:application/octet-stream; name=")",hello)`), ""},
		{"p06_quoted_param_close_paren_charset", "/v1/chat/completions", nil, chatContent(`(data:text/plain; charset="utf-8) ",hello %41KIA0000TESTFAKE9999)`), awsKey},
	}

	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		// P1-1
		{"p11_return_plus_concat", "/v1/chat/completions", nil, chatContent("return requestID + sessionID + traceID + meta")},
		{"p11_echo_plus_concat", "/v1/chat/completions", nil, chatContent("echo orderID + userID + itemID + apiURL")},
		// P1-2
		{"p12_110_lines_assign_eqeq", "/v1/chat/completions", nil, chatContent(assign110.String())},
		// P1-3
		{"p13_150_lines_url_logs", "/v1/chat/completions", nil, chatContent(logs150.String())},
		// P1-4
		{"p14_csp_header", "/v1/chat/completions", nil, chatContent("Content-Security-Policy: default-src 'self'; script-src 'self'")},
		{"p14_acao_header", "/v1/chat/completions", nil, chatContent("Access-Control-Allow-Origin: https://api.example.com")},
		{"p14_acam_header", "/v1/chat/completions", nil, chatContent("Access-Control-Allow-Methods: GET, POST, PUT, DELETE")},
		{"p14_xcto_header", "/v1/chat/completions", nil, chatContent("X-Content-Type-Options: nosniff")},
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
