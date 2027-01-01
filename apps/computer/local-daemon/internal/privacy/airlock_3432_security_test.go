package privacy

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestAirlockIssue3432P01ToP07StrictBypassRegression(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	aws1111 := "AKIA" + "1111111111111111"
	ssn := "123-45-6789"
	cnMobile := "13812345678"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	// P0-1, P0-2, P0-5, P0-6, P0-7 body bypasses across H1, H2 TLS, and AirlockRoundTripper.
	chatBlocked := []struct {
		name, content, leak string
	}{
		// P0-1: standalone JSON string values glued with '=', '-', '_', '==='.
		{"p01_standalone_x_eq_ssn", "x=MTIzLTQ1LTY3ODk=", ssn},
		{"p01_standalone_x_eq_aws", "x=QUtJQTExMTExMTExMTExMTExMTE=", aws1111},
		{"p01_standalone_triple_eq_ssn", "MTIzLTQ1LTY3ODk===", ssn},
		{"p01_standalone_a_dash_ssn", "a-MTIzLTQ1LTY3ODk", ssn},
		{"p01_standalone_cli_flag_png", "--config-file=iVBORw0KGgoAAAANSUhEUg==", ""},
		{"p01_standalone_config_file_bin16", "config_file=gYKDgYKDgYKDgYKDgYKDgQ==", ""},

		// P0-2: compound prefix+suffix and >8-char low-entropy prefix (both "see " and standalone).
		{"p02_see_flag_a_dash_ssn", "see --config-file=a-MTIzLTQ1LTY3ODk=", ssn},
		{"p02_standalone_flag_a_dash_ssn", "--config-file=a-MTIzLTQ1LTY3ODk=", ssn},
		{"p02_see_both_sided_dash_ssn", "see a-MTIzLTQ1LTY3ODk-b", ssn},
		{"p02_standalone_both_sided_dash_ssn", "a-MTIzLTQ1LTY3ODk-b", ssn},
		{"p02_see_9char_prefix_ssn", "see aaaaaaaaa-MTIzLTQ1LTY3ODk=", ssn},
		{"p02_standalone_9char_prefix_ssn", "aaaaaaaaa-MTIzLTQ1LTY3ODk=", ssn},
		{"p02_see_workspace_ab_under_ssn", "see --workspace=ab_MTIzLTQ1LTY3ODk=", ssn},
		{"p02_standalone_workspace_ab_under_ssn", "--workspace=ab_MTIzLTQ1LTY3ODk=", ssn},
		{"p02_see_both_sided_cn_mobile", "see x-MTM4MTIzNDU2Nzg-y", cnMobile},
		{"p02_standalone_both_sided_cn_mobile", "x-MTM4MTIzNDU2Nzg-y", cnMobile},
		{"p02_see_eq_and_both_sided_ssn", "see x=a-MTIzLTQ1LTY3ODk-b", ssn},
		{"p02_standalone_eq_and_both_sided_ssn", "x=a-MTIzLTQ1LTY3ODk-b", ssn},
		{"p02_standalone_eq_both_sided_png", "x=a-iVBORw0KGgoAAAANSUhEUg==-b", ""},
		{"p02_excess_non_benign_dash_seps_failclosed", "see " + strings.Repeat("aB-", 26) + "MTIzLTQ1LTY3ODk=", ssn},

		// P0-5: bare CR (\r) line breaks in body multiline Base64.
		{"p05_bare_cr_note_b64_aws", "Note:\rQUtJ\rQTAw\rMDBU\rRVNU\rRkFL\rRTk5\rOTk=", awsKey},
		{"p05_bare_cr_bullet_b64_aws", "- QUtJ\r- QTAw\r- MDBU\r- RVNU\r- RkFL\r- RTk5\r- OTk=", awsKey},
		{"p05_bare_cr_quote_b64_aws", "> QUtJ\r> QTAw\r> MDBU\r> RVNU\r> RkFL\r> RTk5\r> OTk=", awsKey},

		// P0-6: data: URI header parameter whitespace & nested parenthesis truncation.
		{"p06_data_uri_hdr_ws_charset_plain_aws", "Note: data:text/plain; charset=utf-8,hello %41KIA0000TESTFAKE9999", awsKey},
		{"p06_data_uri_hdr_ws_octet_stream_name", "Note: data:application/octet-stream; name=x,hello", ""},
		{"p06_data_uri_nested_paren_double_pct_aws", "(data:text/plain,a (b) %2541KIA0000TESTFAKE9999)", awsKey},
		{"p06_data_uri_hdr_ws_and_nested_paren_aws", "(data:text/plain; charset=utf-8,a (b) %2541KIA0000TESTFAKE9999)", awsKey},
		{"p06_data_uri_hdr_ws_b64_aws", "Note: data:text/plain; charset=utf-8; base64,QUtJQTAwMDBURVNURkFLRTk5OTk=", awsKey},

		// P0-7: all-uppercase binary stacks, spaced/mixed/nested wrappers, extra delims, YAML & multi-col tables.
		{"p07_all_upper_nul_stack", "AAAAAAAAAAAAAAAA AAAAAAAAAAAAAAAA AAAAAAAAAAAAAAAA AAAAAAAAAAAAAAAA", ""},
		{"p07_all_upper_ctrl_stack", "AAECAAECAAEC AAECAAECAAEC AAECAAECAAEC AAECAAECAAEC", ""},
		{"p07_all_upper_nul_comma_stack", "AAAAAAAAAAAAAAAA,AAAAAAAAAAAAAAAA,AAAAAAAAAAAAAAAA,AAAAAAAAAAAAAAAA", ""},
		{"p07_spaced_parens_b64_aws", "( QUtJ ) ( QTAw ) ( MDBU ) ( RVNU ) ( RkFL ) ( RTk5 ) ( OTk= )", awsKey},
		{"p07_mixed_wrappers_b64_aws", "(QUtJ) [QTAw] {MDBU} (RVNU) [RkFL] {RTk5} (OTk=)", awsKey},
		{"p07_nested_wrappers_b64_aws", `("QUtJ") ("QTAw") ("MDBU") ("RVNU") ("RkFL") ("RTk5") ("OTk=")`, awsKey},
		{"p07_amp_delim_b64_aws", "QUtJ&QTAw&MDBU&RVNU&RkFL&RTk5&OTk=", awsKey},
		{"p07_bang_delim_b64_aws", "QUtJ!QTAw!MDBU!RVNU!RkFL!RTk5!OTk=", awsKey},
		{"p07_at_delim_b64_aws", "QUtJ@QTAw@MDBU@RVNU@RkFL@RTk5@OTk=", awsKey},
		{"p07_hash_delim_b64_aws", "QUtJ#QTAw#MDBU#RVNU#RkFL#RTk5#OTk=", awsKey},
		{"p07_dollar_delim_b64_aws", "QUtJ$QTAw$MDBU$RVNU$RkFL$RTk5$OTk=", awsKey},
		{"p07_quest_delim_b64_aws", "QUtJ?QTAw?MDBU?RVNU?RkFL?RTk5?OTk=", awsKey},
		{"p07_caret_delim_b64_aws", "QUtJ^QTAw^MDBU^RVNU^RkFL^RTk5^OTk=", awsKey},
		{"p07_eqeq_delim_b64_aws", "QUtJ==QTAw==MDBU==RVNU==RkFL==RTk5==OTk=", awsKey},
		{"p07_yaml_key_multiline_b64_aws", "a: QUtJ\nb: QTAw\nc: MDBU\nd: RVNU\ne: RkFL\nf: RTk5\ng: OTk=", awsKey},
		{"p07_multicol_table_multiline_b64_aws", "| 1 | QUtJ |\n| 2 | QTAw |\n| 3 | MDBU |\n| 4 | RVNU |\n| 5 | RkFL |\n| 6 | RTk5 |\n| 7 | OTk= |", awsKey},

		// P1-1 security counter-tests: real Base64/binary RHS or random uppercase LHS without RHS MUST stay blocked.
		{"p11_counter_export_shell_b64_ssn", `export SHELL="MTIzLTQ1LTY3ODk="`, ssn},
		{"p11_counter_const_config_png", `const CONFIG="iVBORw0KGgoAAAANSUhEUg=="`, ""},
		{"p11_counter_eq_binary_rhs", `if order_status=="gYKDgYKDgYKDgYKDgYKDgQ=="`, ""},
		{"p11_counter_random_upper_no_rhs", "export ZXCVBNMASDF=", ""},
	}
	for _, tc := range chatBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-3: header delimiter blind spots + >4096 cliff on model and /v1/responses call_id.
	p03Headers := []struct {
		name, hdrName, hdrVal, leak string
	}{
		{"p03_ua_parens_shift_ssn", "User-Agent", "Mozilla/5.0 (aMTIzLTQ1LTY3ODkxxx)", ssn},
		{"p03_org_parens_shift_ssn", "OpenAI-Organization", "(aMTIzLTQ1LTY3ODkxxx)", ssn},
		{"p03_org_amp_shift_ssn", "OpenAI-Organization", "tenant=aMTIzLTQ1LTY3ODkxxx&foo=bar", ssn},
		{"p03_custom_brackets_shift_ssn", "X-Custom-Header", "[aMTIzLTQ1LTY3ODkxxx]", ssn},
		{"p03_org_dquotes_shift_ssn", "OpenAI-Organization", `"aMTIzLTQ1LTY3ODkxxx"`, ssn},
		{"p03_custom_quest_shift_ssn", "X-Custom-Header", "q?v=aMTIzLTQ1LTY3ODkxxx", ssn},
	}
	for _, tc := range p03Headers {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}

	longPrefix900 := strings.Repeat("word ", 900)
	t.Run("blocked/p03_model_over_4096_shift_ssn", func(t *testing.T) {
		t.Parallel()
		body, _ := encodeCanonicalJSON(map[string]any{
			"model":    longPrefix900 + "aMTIzLTQ1LTY3ODkxxx",
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
		})
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, body, http.StatusForbidden, 0, ssn)
	})
	t.Run("blocked/p03_responses_call_id_over_4096_shift_ssn", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": longPrefix900 + "aMTIzLTQ1LTY3ODkxxx", "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0, ssn)
	})
	t.Run("blocked/p03_model_over_8192_failclosed", func(t *testing.T) {
		t.Parallel()
		body, _ := encodeCanonicalJSON(map[string]any{
			"model":    strings.Repeat("word ", 2000) + "aMTIzLTQ1LTY3ODkxxx",
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
		})
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, body, http.StatusForbidden, 0, ssn)
	})

	// P0-4, P0-5 (JWT sig bare CR), and P1-4 (low-ratio email casing) auth header bypasses.
	jwtSigHiSpace := base64.RawURLEncoding.EncodeToString([]byte("Hi QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))
	jwtSigBareCR := base64.RawURLEncoding.EncodeToString([]byte("QUtJ\rQTAw\rMDBU\rRVNU\rRkFL\rRTk5\rOTk="))
	skXEq := base64.RawURLEncoding.EncodeToString([]byte("x=MTIzLTQ1LTY3ODk="))
	skADash := base64.RawURLEncoding.EncodeToString([]byte("a-MTIzLTQ1LTY3ODk"))
	skTripleEq := base64.RawURLEncoding.EncodeToString([]byte("MTIzLTQ1LTY3ODk==="))
	skInterleavedXEq := base64.RawURLEncoding.EncodeToString([]byte("x=MTIz\x81LTQ1LTY3ODk="))

	lowTitleHostEmail := test3386InterleaveLowRatio("Alice.Smith@Company.com")
	lowUpperLocalEmail := test3386InterleaveLowRatio("ALICE@company.com")
	lowCamelLocalEmail := test3386InterleaveLowRatio("johnDoe@company.com")
	lowUpperDomainEmail := test3386InterleaveLowRatio("Alice.Smith@ACME.COM")

	authBlocked := []struct {
		name, hdrVal, leak string
	}{
		// P0-4
		{"p04_jwt_payload_hi_space_b64_aws", "Bearer " + test3290BuildJWTWithSig(`{"sub":"Hi QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA"), awsKey},
		{"p04_jwt_payload_x_eq_ssn", "Bearer " + test3290BuildJWTWithSig(`{"sub":"x=MTIzLTQ1LTY3ODk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA"), ssn},
		{"p04_jwt_sig_hi_space_b64_aws", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtSigHiSpace), awsKey},
		{"p04_jwt_sig_shifted_hi_space_b64_aws", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "a"+jwtSigHiSpace), awsKey},
		{"p04_bearer_sk_x_eq_ssn", "Bearer sk-" + skXEq, ssn},
		{"p04_bearer_sk_a_dash_ssn", "Bearer sk-" + skADash, ssn},
		{"p04_bearer_sk_triple_eq_ssn", "Bearer sk-" + skTripleEq, ssn},
		{"p04_bearer_sk_x81_x_eq_ssn", "Bearer sk-" + skInterleavedXEq, ssn},
		// P0-5 auth
		{"p05_jwt_sig_bare_cr_multiline_aws", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtSigBareCR), awsKey},
		{"p05_jwt_payload_bare_cr_multiline_aws", "Bearer " + test3290BuildJWTWithSig(`{"sub":"- QUtJ\r- QTAw\r- MDBU\r- RVNU\r- RkFL\r- RTk5\r- OTk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA"), awsKey},
		// P1-4 low-ratio email casing in Bearer sk- and JWT parts[2]
		{"p14_bearer_sk_title_host_email", "Bearer sk-" + lowTitleHostEmail, "Alice.Smith@Company.com"},
		{"p14_jwt_sig_title_host_email", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowTitleHostEmail), "Alice.Smith@Company.com"},
		{"p14_bearer_sk_upper_local_email", "Bearer sk-" + lowUpperLocalEmail, "ALICE@company.com"},
		{"p14_jwt_sig_upper_local_email", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowUpperLocalEmail), "ALICE@company.com"},
		{"p14_bearer_sk_camel_local_email", "Bearer sk-" + lowCamelLocalEmail, "johnDoe@company.com"},
		{"p14_jwt_sig_camel_local_email", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowCamelLocalEmail), "johnDoe@company.com"},
		{"p14_bearer_sk_upper_domain_email", "Bearer sk-" + lowUpperDomainEmail, "Alice.Smith@ACME.COM"},
		{"p14_jwt_sig_upper_domain_email", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowUpperDomainEmail), "Alice.Smith@ACME.COM"},
	}
	for _, tc := range authBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3432BenignCodeURLLogsAndCryptoCompatibility(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}`)

	var httpURL70, urls100, iso100, logs100 strings.Builder
	for i := 0; i < 70; i++ {
		httpURL70.WriteString("_ = []string{httpURL, requestID, sessionID, traceID, meta}\n")
	}
	for i := 0; i < 100; i++ {
		urls100.WriteString("https://api.example.com/v1/items\n")
		fmt.Fprintf(&iso100, "2026-12-30T10:%02d:%02dZ INFO ok\n", i%60, i%60)
		logs100.WriteString("INFO method=GET path=/api/v1/orders status=200 latency_ms=13 worker=pool-01\n")
	}

	benignChat := []struct {
		name, content string
	}{
		// P0-1 benign standalone values
		{"p01_benign_standalone_config_file", "--config-file=./config/default.json"},
		{"p01_benign_standalone_listen_addr", "--listen-addr=:8080"},
		{"p01_benign_standalone_path_orders", "path=/api/v1/orders"},
		{"p01_benign_standalone_latency_ms", "latency_ms=13"},
		// P0-6 benign prose
		{"p06_benign_data_prose", "Note: data: see section 1, page 2 for details."},
		// P0-7 benign uppercase acronyms
		{"p07_benign_upper_acronyms", "HTTP JSON REST GRPC API OPENAPI WEBSOCKET GRAPHQL"},
		{"p07_benign_http_methods", "GET POST PUT DELETE PATCH HEAD OPTIONS"},
		// P1-1 benign Shell/TS/JS/Python assignments & == comparisons (all 10)
		{"p11_export_shell", `export SHELL="/bin/bash"`},
		{"p11_export_const_port", `export const PORT="8080"`},
		{"p11_const_config", `const CONFIG="production"`},
		{"p11_if_order_status_eqeq", `if order_status=="done"`},
		{"p11_return_app_mode_eqeq", `return app_mode=="prod"`},
		{"p11_export_image", `export IMAGE="nginx:1.25"`},
		{"p11_const_region", `const REGION="us-east-1"`},
		{"p11_assert_is_ready_eqeq", `assert is_ready=="true"`},
		{"p11_while_current_state_eqeq", `while current_state=="running"`},
		{"p11_const_value_x", `const value x="1"`},
		// P1-2 benign httpURL & + concatenation Go/TS code
		{"p12_plus_concat_order_id", "key := orderID + userID + itemID + apiURL"},
		{"p12_plus_concat_http_url", "_ = httpURL + requestID + sessionID + traceID + meta"},
		{"p12_70_lines_http_url_slice", httpURL70.String()},
		{"p12_short_tech_acronyms", "_ = []string{httpURL, dbURL, ctxID, msgID, svcID, rpcID, srcIP, dstIP, pkgID}"},
		// P1-3 benign URLs, ISO-8601 timestamps, and structured key=value logs
		{"p13_100_https_urls", urls100.String()},
		{"p13_100_iso8601_timestamps", iso100.String()},
		{"p13_iso8601_offset_and_frac", strings.Repeat("2026-12-30T10:01:00.123+08:00 INFO ok\n", 80)},
		{"p13_100_kv_structured_logs", logs100.String()},
	}
	for _, tc := range benignChat {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// P0-3 benign standard User-Agent, model, and call_id.
	t.Run("benign/p03_standard_ua_and_model", func(t *testing.T) {
		t.Parallel()
		h := http.Header{
			"Content-Type": []string{"application/json"},
			"User-Agent":   []string{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"},
		}
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusOK, 1)
	})
	t.Run("benign/p03_normal_responses_call_id", func(t *testing.T) {
		t.Parallel()
		raw, _ := encodeCanonicalJSON(responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_abc123", "name": "run", "arguments": "{}",
		}))
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusOK, 1)
	})

	// Trailing secrets after benign P1-2 / P1-3 volumes MUST still return 403!
	trailingBlocked := []struct {
		name, content, leak string
	}{
		{"p12_http_url_70_then_plus_b64_aws", httpURL70.String() + "// QUtJ + QTAw + MDBU + RVNU + RkFL + RTk5 + OTk=", awsKey},
		{"p13_urls_100_then_b64_url_aws", urls100.String() + "https://api.example.com/v1/QUtJQTAwMDBURVNURkFLRTk5OTk=", awsKey},
		{"p13_logs_100_then_kv_b64_ssn", logs100.String() + "INFO token=MTIzLTQ1LTY3ODk=", ssn},
	}
	for _, tc := range trailingBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// Fresh-seed 400 random sk-proj- keys + 300 random JWT signatures MUST remain 0 FP.
	t.Run("benign_400_sk_proj_and_300_jwt_sigs_3432", func(t *testing.T) {
		t.Parallel()
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:           NewVault(VaultConfig{}),
			Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
			MaxPayloadBytes: 2 * 1024 * 1024,
		})
		checkOK := func(desc, bearer string) {
			t.Helper()
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(cleanChat))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+bearer)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s: got HTTP %d, want 200 (token=%q)", desc, rec.Code, bearer)
			}
		}

		keyRng := rand.New(rand.NewSource(343201))
		for _, sz := range []int{32, 48, 64, 256} {
			for i := range 100 {
				buf := make([]byte, sz)
				_, _ = keyRng.Read(buf)
				checkOK(fmt.Sprintf("sk_proj_%db_%03d", sz, i), "sk-proj-"+base64.RawURLEncoding.EncodeToString(buf))
			}
		}

		jwtRng := rand.New(rand.NewSource(343202))
		for _, sz := range []int{32, 64, 256} {
			for i := range 100 {
				buf := make([]byte, sz)
				_, _ = jwtRng.Read(buf)
				sig := base64.RawURLEncoding.EncodeToString(buf)
				checkOK(fmt.Sprintf("jwt_sig_%db_%03d", sz, i), test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, sig))
			}
		}
	})
}

func TestAirlockIssue3432StressTimingBudget(t *testing.T) {
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 2 * 1024 * 1024,
	})

	multiline20k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("> - > - > - > - abcd\n", 20000),
	}))
	mixedDelims40k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("a,b;c|d:e\\f=g ", 40000),
	}))
	wrapped80k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("(abcd) ", 80000),
	}))

	for _, tc := range []struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}{
		{"p15_multiline_20k_nested_prefix_abcd", multiline20k, http.StatusOK, 50 * time.Millisecond},
		{"p15_mixed_delims_40k", mixedDelims40k, http.StatusOK, 50 * time.Millisecond},
		{"p15_wrapped_80k_parens", wrapped80k, http.StatusOK, 50 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runtime.GC()
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			start := time.Now()
			handler.ServeHTTP(rec, req)
			elapsed := time.Since(start)
			t.Logf("%s: status=%d elapsed=%v", tc.name, rec.Code, elapsed)
			if rec.Code != tc.want || elapsed > tc.maxBudget {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<=%v", tc.name, rec.Code, elapsed, tc.want, tc.maxBudget)
			}
		})
	}
}
