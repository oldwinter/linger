package privacy

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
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

func TestAirlockIssue3445P01ToP06StrictBypassRegression(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	aws1111 := "AKIA" + "1111111111111111"
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	chatBlocked := []struct {
		name, content, leak string
	}{
		// P0-1: streaming lower-4 wrapped & delimited witness buffer (must NOT flush stale benign prefix).
		{"p01_stream_benign64_plus_200_gpmp", strings.Repeat("(abcd) ", 64) + strings.Repeat("(gpmp) ", 200), ""},
		{"p01_stream_benign64_200_gpmp_benign64_tail", strings.Repeat("(abcd) ", 64) + strings.Repeat("(gpmp) ", 200) + strings.Repeat("(abcd) ", 64), ""},
		{"p01_stream_benign64_200_gpmp_early_exit", strings.Repeat("(abcd) ", 64) + strings.Repeat("(gpmp) ", 200) + "(hi)", ""},
		{"p01_stream_benign1000_plus_200_gpmp", strings.Repeat("(abcd) ", 1000) + strings.Repeat("(gpmp) ", 200), ""},
		{"p01_delim_stream_benign64_plus_200_gpmp", strings.Repeat("abcd,", 64) + strings.Repeat("gpmp,", 200) + "gpmp", ""},
		{"p01_delim_stream_benign64_200_gpmp_benign64_tail", strings.Repeat("abcd,", 64) + strings.Repeat("gpmp,", 200) + strings.Repeat("abcd,", 64) + "abcd", ""},
		{"p01_delim_stream_benign64_plus_aws", strings.Repeat("abcd,", 64) + "QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=", awsKey},

		// P0-2: NUL/control-heavy all-uppercase '-', '_', '/' binary disguises.
		{"p02_dash_all_upper_nul_binary", "x=AAAB-AAAB-AAAB-AAAB-AAAB-AAB", ""},
		{"p02_under_all_upper_nul_binary", "x=AAAB_AAAB_AAAB_AAAB_AAAB_AAB", ""},
		{"p02_slash_all_upper_nul_binary", "x=AAAAAAAAAAAA/AAAAAAAAAAAA/AAAAAAAAAAAA/AAAAAAAAAAAA", ""},
		{"p02_under_distinct_all_upper_nul_binary", "x=AAAB_AAAC_AAAD_AAAE_AAAF_AAG", ""},
		{"p02_slash_aaab_nul_binary", "x=AAAB/AAAB/AAAB/AAAB/AAAB/AAAB", ""},

		// P0-3: '+'-glued embedded Base64 in body.
		{"p03_body_plus_glued_ssn", "a+MTIzLTQ1LTY3ODk=", ssn},
		{"p03_body_plus_glued_aws", "a+QUtJQTExMTExMTExMTExMTExMTE=", aws1111},
		{"p03_body_plus_glued_png", "a+iVBORw0KGgoAAAANSUhEUg==", ""},
		{"p03_body_plus_glued_binary16", "a+gYKDgYKDgYKDgYKDgYKDgQ==", ""},
		{"p03_body_plus_both_sided_unpadded_ssn", "a+MTIzLTQ1LTY3ODk+b", ssn},
		{"p03_body_eq_then_plus_ssn", "x=a+MTIzLTQ1LTY3ODk=", ssn},
		{"p03_body_see_plus_glued_ssn", "see a+MTIzLTQ1LTY3ODk=", ssn},

		// P0-4: non-alnum / URL / ISO-8601 prefix alignment poisoning across split scanners.
		{"p04_space_a_plus_b_b64_aws", "a+b QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p04_mixed_delim_a_plus_b_b64_aws", "a+b,QUtJ;QTAw,MDBU;RVNU,RkFL;RTk5,OTk=", awsKey},
		{"p04_wrapped_a_plus_b_b64_aws", "(a+b) (QUtJ) (QTAw) (MDBU) (RVNU) (RkFL) (RTk5) (OTk=)", awsKey},
		{"p04_multiline_a_plus_b_b64_aws", "a+b\nQUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk=", awsKey},
		{"p04_url_prefix_delim_b64_aws", "https://a.com?QUtJ&QTAw?MDBU&RVNU?RkFL&RTk5?OTk=", awsKey},
		{"p04_iso8601_prefix_delim_b64_aws", "2026-12-30T10:01:00Z:QUtJ:QTAw:MDBU:RVNU:RkFL:RTk5:OTk=", awsKey},
		{"p04_kv_url_prefix_delim_b64_aws", "url=https://a.com?QUtJ&QTAw?MDBU&RVNU?RkFL&RTk5?OTk=", awsKey},

		// P0-5: 5-layer & >16-layer nesting, double-char delims, non-last table cols, quoted YAML keys, multiline spaced wrappers.
		{"p05_5layer_nested_wrappers_aws", "(((((QUtJ))))) (((((QTAw))))) (((((MDBU))))) (((((RVNU))))) (((((RkFL))))) (((((RTk5))))) (((((OTk=)))))", awsKey},
		{"p05_17layer_nested_wrappers_failclosed", strings.Repeat("(", 17) + "QUtJ" + strings.Repeat(")", 17), ""},
		{"p05_double_amp_delim_aws", "QUtJ&&QTAw&&MDBU&&RVNU&&RkFL&&RTk5&&OTk=", awsKey},
		{"p05_double_colon_delim_aws", "QUtJ::QTAw::MDBU::RVNU::RkFL::RTk5::OTk=", awsKey},
		{"p05_double_comma_delim_aws", "QUtJ,,QTAw,,MDBU,,RVNU,,RkFL,,RTk5,,OTk=", awsKey},
		{"p05_double_semi_delim_aws", "QUtJ;;QTAw;;MDBU;;RVNU;;RkFL;;RTk5;;OTk=", awsKey},
		{"p05_double_pipe_delim_aws", "QUtJ||QTAw||MDBU||RVNU||RkFL||RTk5||OTk=", awsKey},
		{"p05_bang_eq_delim_aws", "QUtJ!=QTAw!=MDBU!=RVNU!=RkFL!=RTk5!=OTk=", awsKey},
		{"p05_double_dot_delim_aws", "QUtJ..QTAw..MDBU..RVNU..RkFL..RTk5..OTk=", awsKey},
		{"p05_table_col0_multiline_aws", "| QUtJ | 1 |\n| QTAw | 2 |\n| MDBU | 3 |\n| RVNU | 4 |\n| RkFL | 5 |\n| RTk5 | 6 |\n| OTk= | 7 |", awsKey},
		{"p05_table_col1_of_3_multiline_aws", "| 1 | QUtJ | ok |\n| 2 | QTAw | ok |\n| 3 | MDBU | ok |\n| 4 | RVNU | ok |\n| 5 | RkFL | ok |\n| 6 | RTk5 | ok |\n| 7 | OTk= | ok |", awsKey},
		{"p05_quoted_dquote_yaml_multiline_aws", "\"a\": QUtJ\n\"b\": QTAw\n\"c\": MDBU\n\"d\": RVNU\n\"e\": RkFL\n\"f\": RTk5\n\"g\": OTk=", awsKey},
		{"p05_quoted_squote_yaml_multiline_aws", "'a': QUtJ\n'b': QTAw\n'c': MDBU\n'd': RVNU\n'e': RkFL\n'f': RTk5\n'g': OTk=", awsKey},
		{"p05_multiline_spaced_parens_aws", "( QUtJ )\n( QTAw )\n( MDBU )\n( RVNU )\n( RkFL )\n( RTk5 )\n( OTk= )", awsKey},
		{"p05_multiline_spaced_brackets_aws", "[ QUtJ ]\n[ QTAw ]\n[ MDBU ]\n[ RVNU ]\n[ RkFL ]\n[ RTk5 ]\n[ OTk= ]", awsKey},
		{"p05_multiline_spaced_braces_aws", "{ QUtJ }\n{ QTAw }\n{ MDBU }\n{ RVNU }\n{ RkFL }\n{ RTk5 }\n{ OTk= }", awsKey},

		// P0-6: data: URI nested [...], {...}, and quoted parameter ')' premature close.
		{"p06_data_uri_nested_brackets_aws", "[data:text/plain,a[b]%2541KIA0000TESTFAKE9999]", awsKey},
		{"p06_data_uri_nested_braces_aws", "{data:text/plain,a{b}%2541KIA0000TESTFAKE9999}", awsKey},
		{"p06_data_uri_quoted_param_close_paren_octet", `(data:application/octet-stream; name=")",hello)`, ""},
		{"p06_data_uri_quoted_param_close_paren_charset_aws", `(data:text/plain; charset="utf-8) ",hello %41KIA0000TESTFAKE9999)`, awsKey},
		{"p06_data_uri_no_ows_quoted_param_close_paren", `(data:application/octet-stream;name=")",hello)`, ""},

		// P1-1..P1-4 security counter-tests.
		{"p11_counter_return_plus_b64_aws", "return QUtJ + QTAw + MDBU + RVNU + RkFL + RTk5 + OTk=", awsKey},
		{"p11_counter_echo_plus_ssn", "echo orderID + userID + MTIzLTQ1LTY3ODk=", ssn},
		{"p14_counter_csp_b64_aws", "Content-Security-Policy: QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=", awsKey},
		{"p14_counter_xcto_b64_ssn", "X-Content-Type-Options: MTIzLTQ1LTY3ODk=", ssn},
		{"p14_counter_acao_url_b64_aws", "Access-Control-Allow-Origin: https://a.com?QUtJ&QTAw?MDBU&RVNU?RkFL&RTk5?OTk=", awsKey},
		{"p14_counter_header_binary", "X-Content-Type-Options: gYKDgYKDgYKDgYKDgYKDgQ==", ""},
	}
	for _, tc := range chatBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-3 & P0-4 Auth / JWT header bypasses.
	skPlusSSN := base64.RawURLEncoding.EncodeToString([]byte("a+MTIzLTQ1LTY3ODk="))
	jwtSigSlashSSN := base64.RawURLEncoding.EncodeToString([]byte("a/MTIzLTQ1LTY3ODk="))
	jwtSigPlusSSN := base64.RawURLEncoding.EncodeToString([]byte("a+MTIzLTQ1LTY3ODk="))
	jwtSigHiPlusAWS := base64.RawURLEncoding.EncodeToString([]byte("Hi+ QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))

	authBlocked := []struct {
		name, hdrVal, leak string
	}{
		{"p03_bearer_sk_plus_ssn", "Bearer sk-" + skPlusSSN, ssn},
		{"p03_jwt_payload_slash_ssn", "Bearer " + test3290BuildJWTWithSig(`{"sub":"a/MTIzLTQ1LTY3ODk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA"), ssn},
		{"p03_jwt_payload_plus_ssn", "Bearer " + test3290BuildJWTWithSig(`{"sub":"a+MTIzLTQ1LTY3ODk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA"), ssn},
		{"p03_jwt_sig_slash_ssn", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtSigSlashSSN), ssn},
		{"p03_jwt_sig_plus_ssn", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtSigPlusSSN), ssn},
		{"p04_jwt_sig_hi_plus_space_aws", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtSigHiPlusAWS), awsKey},
	}
	for _, tc := range authBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			h := http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3445BenignFPCompatibilityAndCrypto(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}`)

	var assign110, logs150, headers80, plus100 strings.Builder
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
		switch i % 3 {
		case 0:
			logs150.WriteString("INFO method=GET url=https://api.example.com/v1/items\n")
		case 1:
			logs150.WriteString("INFO method=POST href=https://api.example.com/v1/orders?page=1&limit=20\n")
		default:
			logs150.WriteString("INFO method=GET endpoint=https://api.example.com/v2/health\n")
		}
	}
	for i := 0; i < 80; i++ {
		headers80.WriteString("Content-Security-Policy: default-src 'self'; script-src 'self'\n")
		headers80.WriteString("Access-Control-Allow-Origin: https://api.example.com\n")
		headers80.WriteString("Access-Control-Allow-Methods: GET, POST, PUT, DELETE\n")
		headers80.WriteString("X-Content-Type-Options: nosniff\n")
	}
	for i := 0; i < 100; i++ {
		plus100.WriteString("return requestID + sessionID + traceID + meta\n")
	}

	benignChat := []struct {
		name, content string
	}{
		// P1-1: keyword-led '+' concatenation.
		{"p11_return_plus_concat", "return requestID + sessionID + traceID + meta"},
		{"p11_echo_plus_concat", "echo orderID + userID + itemID + apiURL"},
		{"p11_100_lines_return_plus_concat", plus100.String()},
		// P1-2: >=65 lines (110 lines) benign assignments and '==' comparisons.
		{"p12_110_lines_assignments_and_eqeq", assign110.String()},
		// P1-3: >=65 lines (150 lines) url=/href=/endpoint=https://... access logs.
		{"p13_150_lines_url_kv_access_logs", logs150.String()},
		// P1-4: standard HTTP security & CORS headers.
		{"p14_csp_header", "Content-Security-Policy: default-src 'self'; script-src 'self'"},
		{"p14_acao_header", "Access-Control-Allow-Origin: https://api.example.com"},
		{"p14_acam_header", "Access-Control-Allow-Methods: GET, POST, PUT, DELETE"},
		{"p14_xcto_header", "X-Content-Type-Options: nosniff"},
		{"p14_80_blocks_http_security_headers", headers80.String()},
		// P0-3 / P0-5 benign code/prose controls.
		{"p03_benign_a_plus_b", "Use a+b and orderID+userID+itemID+apiURL in expressions."},
		{"p05_benign_double_delims_code", "if (std::vector::iterator && a || b && status != error) { range 1..100 }"},
		{"p05_benign_80_lines_cpp_double_colon", strings.Repeat("std::chrono::steady_clock::now && a || b\n", 80)},
	}
	for _, tc := range benignChat {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// Trailing secrets after benign >=65-line P1-1..P1-4 volumes MUST still return 403!
	trailingBlocked := []struct {
		name, content, leak string
	}{
		{"p11_100_return_plus_then_aws", plus100.String() + "return QUtJ + QTAw + MDBU + RVNU + RkFL + RTk5 + OTk=", awsKey},
		{"p12_110_assign_then_ssn", assign110.String() + "export SHELL=\"MTIzLTQ1LTY3ODk=\"\n", ssn},
		{"p13_150_url_logs_then_url_b64_aws", logs150.String() + "INFO url=https://a.com?QUtJ&QTAw?MDBU&RVNU?RkFL&RTk5?OTk=\n", awsKey},
		{"p14_80_headers_then_b64_ssn", headers80.String() + "X-Content-Type-Options: MTIzLTQ1LTY3ODk=\n", ssn},
	}
	for _, tc := range trailingBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// Fresh-seed 400 random sk-proj- keys + 300 random JWT signatures MUST remain 0 FP.
	t.Run("benign_400_sk_proj_and_300_jwt_sigs_3445", func(t *testing.T) {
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

		keyRng := rand.New(rand.NewSource(344501))
		for _, sz := range []int{32, 48, 64, 256} {
			for i := range 100 {
				buf := make([]byte, sz)
				_, _ = keyRng.Read(buf)
				checkOK(fmt.Sprintf("sk_proj_%db_%03d", sz, i), "sk-proj-"+base64.RawURLEncoding.EncodeToString(buf))
			}
		}

		jwtRng := rand.New(rand.NewSource(344502))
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

func TestAirlockIssue3445JSONFastEscapedParity(t *testing.T) {
	t.Parallel()

	pad4k := strings.Repeat(`a\n`, 1400) // 4200 raw bytes (>= 4096 fast path)
	validCases := []struct {
		name      string
		rawInside string
	}{
		{"u0041_tail", pad4k + `\u0041`},
		{"utf8_2byte_tail", pad4k + "\xc3\xa9"},
		{"utf8_3byte_cjk_tail", pad4k + "\xe4\xb8\xad\xe6\x96\x87"},
		{"utf8_4byte_emoji_tail", pad4k + "\xf0\x9f\x9a\x80"},
		{"surrogate_pair_emoji", pad4k + `\uD83D\uDE00`},
		{"lone_high_surrogate_eof", pad4k + `\uD800`},
		{"lone_high_surrogate_before_u0041", pad4k + `\uD800\u0041`},
		{"lone_low_surrogate", pad4k + `\uDC00`},
		{"del_0x7f", pad4k + "\x7f" + `tail`},
		{"invalid_utf8_bytes", pad4k + "\xff\xfe\xc3a\x80"},
		{"large_invalid_utf8_expansion", strings.Repeat(`\n`+"\xff", 2500)},
		{"all_simple_escapes_and_unicode", pad4k + `\"\\\/\b\f\n\r\t\u00e9\u4e2d\uD83D\uDE80`},
	}

	// Exhaustively slide surrogate pairs and 4-byte UTF-8 across the 4096-byte buffer refill boundary.
	for off := 4080; off <= 4100; off++ {
		prefix := strings.Repeat("x", off-2) + `\n`
		validCases = append(validCases,
			struct{ name, rawInside string }{fmt.Sprintf("boundary_surrogate_%d", off), prefix + `\uD83D\uDE00` + strings.Repeat("y", 64)},
			struct{ name, rawInside string }{fmt.Sprintf("boundary_utf8_4b_%d", off), prefix + "\xf0\x9f\x98\x80" + strings.Repeat("y", 64)},
			struct{ name, rawInside string }{fmt.Sprintf("boundary_u_esc_%d", off), prefix + `\u0041` + strings.Repeat("y", 64)},
			struct{ name, rawInside string }{fmt.Sprintf("boundary_invalid_utf8_%d", off), prefix + "\xff" + strings.Repeat("y", 64)},
		)
	}

	for _, tc := range validCases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			rawJSON := []byte(`{"s":"` + tc.rawInside + `"}`)
			var stdObj map[string]string
			if err := json.Unmarshal(rawJSON, &stdObj); err != nil {
				t.Fatalf("stdlib json.Unmarshal failed unexpectedly: %v", err)
			}
			fastObj, _, err := decodeStrictJSONObjectFast3338(rawJSON)
			if err != nil {
				t.Fatalf("decodeStrictJSONObjectFast3338 failed: %v", err)
			}
			got, ok := fastObj["s"].(string)
			if !ok {
				t.Fatalf("fastObj[s] not string: %T", fastObj["s"])
			}
			if got != stdObj["s"] {
				t.Fatalf("parity mismatch: len(got)=%d len(want)=%d", len(got), len(stdObj["s"]))
			}
		})
	}

	invalidCases := []struct {
		name      string
		rawInside string
	}{
		{"raw_nul_ctrl", pad4k + "\x00"},
		{"raw_0x1f_ctrl", pad4k + "\x1f"},
		{"invalid_escape_x", pad4k + `\x41`},
		{"truncated_u_escape", pad4k + `\u00`},
		{"invalid_hex_u_escape", pad4k + `\u00ZZ`},
		{"high_surrogate_then_invalid_u", pad4k + `\uD800\uZZZZ`},
	}
	for _, tc := range invalidCases {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			rawJSON := []byte(`{"s":"` + tc.rawInside + `"}`)
			var stdObj map[string]string
			stdErr := json.Unmarshal(rawJSON, &stdObj)
			_, _, fastErr := decodeStrictJSONObjectFast3338(rawJSON)
			if stdErr == nil {
				t.Fatalf("expected stdlib error for %s", tc.name)
			}
			if fastErr == nil {
				t.Fatalf("expected fast parser error for %s (stdlib=%v)", tc.name, stdErr)
			}
		})
	}
}

func TestAirlockIssue3445StressTimingBudget(t *testing.T) {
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

	escPrefix := strings.Repeat(`a\n`, 160000)
	json500kEscTailU0041 := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"` + escPrefix + `\u0041"}]}`)
	json500kEscTailUTF8 := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"` + escPrefix + "\xc3\xa9" + `"}]}`)
	delim500kMixed4Char, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("abcd,efgh;ijkl|mnop:qrst\\uvwx=yzab! ", 14000),
	}))
	wrap500kAlt4Types, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("(abcd) [efgh] {ijkl} <mnop> ", 18000),
	}))
	wrap500kAltCase, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("(abcd) (Abcd) ", 32000),
	}))

	for _, tc := range []struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}{
		{"json_500k_esc_tail_u0041", json500kEscTailU0041, http.StatusOK, 50 * time.Millisecond},
		{"json_500k_esc_tail_utf8", json500kEscTailUTF8, http.StatusForbidden, 50 * time.Millisecond},
		{"delim_500k_mixed_4char", delim500kMixed4Char, http.StatusOK, 50 * time.Millisecond},
		{"wrap_500k_alternating_4types", wrap500kAlt4Types, http.StatusOK, 50 * time.Millisecond},
		{"wrap_500k_alternating_case", wrap500kAltCase, http.StatusOK, 50 * time.Millisecond},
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
