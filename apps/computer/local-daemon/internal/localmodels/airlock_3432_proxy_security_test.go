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

func TestByokAndExternalGatewayProxyIssue3432All12Findings(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	aws1111 := "AKIA" + "1111111111111111"
	ssn := "123-45-6789"
	cnMobile := "13812345678"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-4o-mini"}`

	jwtSigHiSpace := base64.RawURLEncoding.EncodeToString([]byte("Hi QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))
	jwtSigBareCR := base64.RawURLEncoding.EncodeToString([]byte("QUtJ\rQTAw\rMDBU\rRVNU\rRkFL\rRTk5\rOTk="))
	skXEq := base64.RawURLEncoding.EncodeToString([]byte("x=MTIzLTQ1LTY3ODk="))
	skADash := base64.RawURLEncoding.EncodeToString([]byte("a-MTIzLTQ1LTY3ODk"))
	skTripleEq := base64.RawURLEncoding.EncodeToString([]byte("MTIzLTQ1LTY3ODk==="))
	lowTitleHostEmail := testProxy3386InterleaveLowRatio("Alice.Smith@Company.com")
	lowUpperLocalEmail := testProxy3386InterleaveLowRatio("ALICE@company.com")
	lowCamelLocalEmail := testProxy3386InterleaveLowRatio("johnDoe@company.com")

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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3432")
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
		ShortAgentID:          "dsh-3432-verify",
		ConversationSessionID: "conv-3432-matrix",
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

	longPrefix900 := strings.Repeat("word ", 900)
	longModelBody := fmt.Sprintf(`{"messages":[{"content":"hi","role":"user"}],"model":%q}`, longPrefix900+"aMTIzLTQ1LTY3ODkxxx")
	longCallIDBody := fmt.Sprintf(`{"input":[{"arguments":"{}","call_id":%q,"name":"run","type":"function_call"}],"model":"gpt-4o-mini"}`, longPrefix900+"aMTIzLTQ1LTY3ODkxxx")

	var httpURL70, urls40, iso75, logs75 strings.Builder
	for i := 0; i < 70; i++ {
		httpURL70.WriteString("_ = []string{httpURL, requestID, sessionID, traceID, meta}\n")
	}
	for i := 0; i < 40; i++ {
		urls40.WriteString("https://api.example.com/v1/items\n")
	}
	for i := 0; i < 75; i++ {
		fmt.Fprintf(&iso75, "2026-12-30T10:%02d:%02dZ INFO ok\n", i%60, i%60)
		logs75.WriteString("INFO method=GET path=/api/v1/orders status=200 latency_ms=13 worker=pool-01\n")
	}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// P0-1
		{"p01_standalone_x_eq_ssn", "/v1/chat/completions", nil, chatContent("x=MTIzLTQ1LTY3ODk="), ssn},
		{"p01_standalone_x_eq_aws", "/v1/chat/completions", nil, chatContent("x=QUtJQTExMTExMTExMTExMTExMTE="), aws1111},
		{"p01_standalone_triple_eq_ssn", "/v1/chat/completions", nil, chatContent("MTIzLTQ1LTY3ODk==="), ssn},
		{"p01_standalone_a_dash_ssn", "/v1/chat/completions", nil, chatContent("a-MTIzLTQ1LTY3ODk"), ssn},
		{"p01_standalone_cli_flag_png", "/v1/chat/completions", nil, chatContent("--config-file=iVBORw0KGgoAAAANSUhEUg=="), ""},
		{"p01_standalone_config_file_bin", "/v1/chat/completions", nil, chatContent("config_file=gYKDgYKDgYKDgYKDgYKDgQ=="), ""},
		// P0-2
		{"p02_see_flag_a_dash_ssn", "/v1/chat/completions", nil, chatContent("see --config-file=a-MTIzLTQ1LTY3ODk="), ssn},
		{"p02_standalone_flag_a_dash_ssn", "/v1/chat/completions", nil, chatContent("--config-file=a-MTIzLTQ1LTY3ODk="), ssn},
		{"p02_see_both_sided_dash_ssn", "/v1/chat/completions", nil, chatContent("see a-MTIzLTQ1LTY3ODk-b"), ssn},
		{"p02_standalone_both_sided_dash_ssn", "/v1/chat/completions", nil, chatContent("a-MTIzLTQ1LTY3ODk-b"), ssn},
		{"p02_see_9char_prefix_ssn", "/v1/chat/completions", nil, chatContent("see aaaaaaaaa-MTIzLTQ1LTY3ODk="), ssn},
		{"p02_standalone_9char_prefix_ssn", "/v1/chat/completions", nil, chatContent("aaaaaaaaa-MTIzLTQ1LTY3ODk="), ssn},
		{"p02_see_workspace_ab_under_ssn", "/v1/chat/completions", nil, chatContent("see --workspace=ab_MTIzLTQ1LTY3ODk="), ssn},
		{"p02_see_both_sided_cn_mobile", "/v1/chat/completions", nil, chatContent("see x-MTM4MTIzNDU2Nzg-y"), cnMobile},
		{"p02_see_eq_both_sided_ssn", "/v1/chat/completions", nil, chatContent("see x=a-MTIzLTQ1LTY3ODk-b"), ssn},
		{"p02_standalone_eq_both_sided_ssn", "/v1/chat/completions", nil, chatContent("x=a-MTIzLTQ1LTY3ODk-b"), ssn},
		// P0-3
		{"p03_ua_parens_shift_ssn", "/v1/chat/completions", http.Header{"User-Agent": []string{"Mozilla/5.0 (aMTIzLTQ1LTY3ODkxxx)"}}, cleanChat, ssn},
		{"p03_org_parens_shift_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"(aMTIzLTQ1LTY3ODkxxx)"}}, cleanChat, ssn},
		{"p03_org_amp_shift_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"tenant=aMTIzLTQ1LTY3ODkxxx&foo=bar"}}, cleanChat, ssn},
		{"p03_custom_brackets_shift_ssn", "/v1/chat/completions", http.Header{"X-Custom-Header": []string{"[aMTIzLTQ1LTY3ODkxxx]"}}, cleanChat, ssn},
		{"p03_model_over_4096_shift_ssn", "/v1/chat/completions", nil, longModelBody, ssn},
		{"p03_call_id_over_4096_shift_ssn", "/v1/responses", nil, longCallIDBody, ssn},
		// P0-4
		{"p04_jwt_payload_hi_space_b64_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"Hi QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA")}}, cleanChat, awsKey},
		{"p04_jwt_payload_x_eq_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"x=MTIzLTQ1LTY3ODk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA")}}, cleanChat, ssn},
		{"p04_jwt_sig_hi_space_b64_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtSigHiSpace)}}, cleanChat, awsKey},
		{"p04_bearer_sk_x_eq_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + skXEq}}, cleanChat, ssn},
		{"p04_bearer_sk_a_dash_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + skADash}}, cleanChat, ssn},
		{"p04_bearer_sk_triple_eq_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + skTripleEq}}, cleanChat, ssn},
		// P0-5
		{"p05_bare_cr_note_b64_aws", "/v1/chat/completions", nil, chatContent("Note:\rQUtJ\rQTAw\rMDBU\rRVNU\rRkFL\rRTk5\rOTk="), awsKey},
		{"p05_bare_cr_bullet_b64_aws", "/v1/chat/completions", nil, chatContent("- QUtJ\r- QTAw\r- MDBU\r- RVNU\r- RkFL\r- RTk5\r- OTk="), awsKey},
		{"p05_bare_cr_quote_b64_aws", "/v1/chat/completions", nil, chatContent("> QUtJ\r> QTAw\r> MDBU\r> RVNU\r> RkFL\r> RTk5\r> OTk="), awsKey},
		{"p05_jwt_sig_bare_cr_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtSigBareCR)}}, cleanChat, awsKey},
		// P0-6
		{"p06_data_uri_hdr_ws_charset_aws", "/v1/chat/completions", nil, chatContent("Note: data:text/plain; charset=utf-8,hello %41KIA0000TESTFAKE9999"), awsKey},
		{"p06_data_uri_hdr_ws_octet_name", "/v1/chat/completions", nil, chatContent("Note: data:application/octet-stream; name=x,hello"), ""},
		{"p06_data_uri_nested_paren_aws", "/v1/chat/completions", nil, chatContent("(data:text/plain,a (b) %2541KIA0000TESTFAKE9999)"), awsKey},
		// P0-7
		{"p07_all_upper_nul_stack", "/v1/chat/completions", nil, chatContent("AAAAAAAAAAAAAAAA AAAAAAAAAAAAAAAA AAAAAAAAAAAAAAAA AAAAAAAAAAAAAAAA"), ""},
		{"p07_all_upper_ctrl_stack", "/v1/chat/completions", nil, chatContent("AAECAAECAAEC AAECAAECAAEC AAECAAECAAEC AAECAAECAAEC"), ""},
		{"p07_spaced_parens_b64_aws", "/v1/chat/completions", nil, chatContent("( QUtJ ) ( QTAw ) ( MDBU ) ( RVNU ) ( RkFL ) ( RTk5 ) ( OTk= )"), awsKey},
		{"p07_mixed_wrappers_b64_aws", "/v1/chat/completions", nil, chatContent("(QUtJ) [QTAw] {MDBU} (RVNU) [RkFL] {RTk5} (OTk=)"), awsKey},
		{"p07_nested_wrappers_b64_aws", "/v1/chat/completions", nil, chatContent(`("QUtJ") ("QTAw") ("MDBU") ("RVNU") ("RkFL") ("RTk5") ("OTk=")`), awsKey},
		{"p07_amp_delim_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJ&QTAw&MDBU&RVNU&RkFL&RTk5&OTk="), awsKey},
		{"p07_yaml_key_multiline_aws", "/v1/chat/completions", nil, chatContent("a: QUtJ\nb: QTAw\nc: MDBU\nd: RVNU\ne: RkFL\nf: RTk5\ng: OTk="), awsKey},
		{"p07_multicol_table_b64_aws", "/v1/chat/completions", nil, chatContent("| 1 | QUtJ |\n| 2 | QTAw |\n| 3 | MDBU |\n| 4 | RVNU |\n| 5 | RkFL |\n| 6 | RTk5 |\n| 7 | OTk= |"), awsKey},
		// P1-4
		{"p14_bearer_sk_title_host_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + lowTitleHostEmail}}, cleanChat, "Alice.Smith@Company.com"},
		{"p14_jwt_sig_title_host_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, lowTitleHostEmail)}}, cleanChat, "Alice.Smith@Company.com"},
		{"p14_bearer_sk_upper_local_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + lowUpperLocalEmail}}, cleanChat, "ALICE@company.com"},
		{"p14_jwt_sig_upper_local_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, lowUpperLocalEmail)}}, cleanChat, "ALICE@company.com"},
		{"p14_bearer_sk_camel_local_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + lowCamelLocalEmail}}, cleanChat, "johnDoe@company.com"},
		{"p14_jwt_sig_camel_local_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, lowCamelLocalEmail)}}, cleanChat, "johnDoe@company.com"},
	}

	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		// P0-1 benign
		{"p01_benign_config_file", "/v1/chat/completions", nil, chatContent("--config-file=./config/default.json")},
		{"p01_benign_listen_addr", "/v1/chat/completions", nil, chatContent("--listen-addr=:8080")},
		{"p01_benign_path_orders", "/v1/chat/completions", nil, chatContent("path=/api/v1/orders")},
		{"p01_benign_latency_ms", "/v1/chat/completions", nil, chatContent("latency_ms=13")},
		// P0-3 benign
		{"p03_benign_standard_ua", "/v1/chat/completions", http.Header{"User-Agent": []string{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"}}, cleanChat},
		{"p03_benign_call_id", "/v1/responses", nil, `{"input":[{"arguments":"{}","call_id":"call_abc123","name":"run","type":"function_call"}],"model":"gpt-4o-mini"}`},
		// P1-1 benign (all 10)
		{"p11_export_shell", "/v1/chat/completions", nil, chatContent(`export SHELL="/bin/bash"`)},
		{"p11_export_const_port", "/v1/chat/completions", nil, chatContent(`export const PORT="8080"`)},
		{"p11_const_config", "/v1/chat/completions", nil, chatContent(`const CONFIG="production"`)},
		{"p11_if_order_status_eqeq", "/v1/chat/completions", nil, chatContent(`if order_status=="done"`)},
		{"p11_return_app_mode_eqeq", "/v1/chat/completions", nil, chatContent(`return app_mode=="prod"`)},
		{"p11_export_image", "/v1/chat/completions", nil, chatContent(`export IMAGE="nginx:1.25"`)},
		{"p11_const_region", "/v1/chat/completions", nil, chatContent(`const REGION="us-east-1"`)},
		{"p11_assert_is_ready_eqeq", "/v1/chat/completions", nil, chatContent(`assert is_ready=="true"`)},
		{"p11_while_current_state_eqeq", "/v1/chat/completions", nil, chatContent(`while current_state=="running"`)},
		{"p11_const_value_x", "/v1/chat/completions", nil, chatContent(`const value x="1"`)},
		// P1-2 benign
		{"p12_plus_concat_order_id", "/v1/chat/completions", nil, chatContent("key := orderID + userID + itemID + apiURL")},
		{"p12_plus_concat_http_url", "/v1/chat/completions", nil, chatContent("_ = httpURL + requestID + sessionID + traceID + meta")},
		{"p12_70_lines_http_url_slice", "/v1/chat/completions", nil, chatContent(httpURL70.String())},
		// P1-3 benign
		{"p13_40_https_urls", "/v1/chat/completions", nil, chatContent(urls40.String())},
		{"p13_75_iso8601_timestamps", "/v1/chat/completions", nil, chatContent(iso75.String())},
		{"p13_75_kv_structured_logs", "/v1/chat/completions", nil, chatContent(logs75.String())},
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
