package privacy

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"
)

func test3305WrapWidth1(s string) string {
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

func test3305SyntheticGitHubToken() string {
	return strings.Join([]string{"ghp", "1234567890abcdefghijklmnop"}, "_")
}

func test3305SyntheticStripeKey() string {
	return strings.Join([]string{"sk", "live", "0123456789abcdefghijklmn"}, "_")
}

func test3305SyntheticSlackToken() string {
	return strings.Join([]string{"xoxb", "123456789012", "123456789012", "abcdefghij"}, "-")
}

func TestAirlockIssue3305P01P02P03AuthHeadersAndJWT(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ghToken := test3305SyntheticGitHubToken()
	stripeKey := test3305SyntheticStripeKey()
	slackToken := test3305SyntheticSlackToken()
	openAIKey := test3236SyntheticOpenAIKey()
	anthropicKey := test3236SyntheticAnthropicKey()
	googleKey := test3236SyntheticGoogleKey()
	ssn := "123-45-6789"

	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	cleanAnthropic := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hello"}]}`)

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64AWSRaw := base64.RawStdEncoding.EncodeToString([]byte(awsKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	bin60Std := base64.StdEncoding.EncodeToString(test3265Bin60())
	pdf60RawURL := base64.RawURLEncoding.EncodeToString(append([]byte("%PDF-1.7\n"), bytes.Repeat([]byte{0x81}, 51)...))
	magpieBin60 := "magpie-lingerx-a-" + strings.Repeat("gYK_", 20)
	magpieBin60Hyphen := "magpie-lingerx-a-" + strings.Repeat("gYK-", 20)

	interleavedPctUnicode := "%5Cu002531%5Cu002532%5Cu002533-45-6789"
	jwtInterleaved := test3265BuildJWT(`{"sub":"u1","d":"` + interleavedPctUnicode + `"}`)
	b64Interleaved := base64.StdEncoding.EncodeToString([]byte(interleavedPctUnicode))
	jwtSpaceSplitB64 := test3265BuildJWT(`{"sub":"u1","x":"QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="}`)
	jwtEscapedSlashes := test3265BuildJWT(`{"sub":"u1","b":"` + strings.Repeat(`\/`, 80) + `"}`)

	blocked := []struct {
		name     string
		endpoint string
		body     []byte
		hdrName  string
		hdrVal   string
		leak     string
	}{
		// P0-1: RFC-6750 punctuation prefixes & len%4==1 shifts
		{"p01_bearer_dash_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer -" + b64AWS, awsKey},
		{"p01_bearer_underscore_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer _" + b64AWS, awsKey},
		{"p01_bearer_slash_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer /" + b64AWS, awsKey},
		{"p01_bearer_plus_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer +" + b64AWS, awsKey},
		{"p01_bearer_eq2_b64_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer ==" + b64SSN, ssn},
		{"p01_bearer_a_eq_b_eq_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer a=b=" + b64AWS, awsKey},
		{"p01_bearer_1char_shift_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer a" + b64AWS, awsKey},
		{"p01_bearer_2char_shift_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer ab" + b64AWS, awsKey},
		{"p01_bearer_3char_shift_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer abc" + b64AWS, awsKey},
		{"p01_x_api_key_plus_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", "+" + bin60Std, ""},
		{"p01_x_api_key_dash_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", "-" + bin60Std, ""},
		{"p01_x_api_key_underscore_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", "_" + bin60Std, ""},
		{"p01_x_api_key_slash_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", "/" + bin60Std, ""},
		{"p01_x_api_key_eq2_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", "==" + bin60Std, ""},
		{"p01_x_goog_plus_b64_aws", "/v1/chat/completions", cleanChat, "X-Goog-Api-Key", "+" + b64AWS, awsKey},
		{"p01_api_key_eq2_b64_ssn", "/v1/chat/completions", cleanChat, "Api-Key", "==" + b64SSN, ssn},
		{"p01_magpie_lingerx_underscore_bin60", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + magpieBin60, ""},
		{"p01_magpie_lingerx_hyphen_bin60", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + magpieBin60Hyphen, ""},
		// P0-2: JWT signature segment plaintext secrets & non-Base64URL (:/=)
		{"p02_jwt_sig_plaintext_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, awsKey), awsKey},
		{"p02_jwt_sig_plaintext_ghp", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, ghToken), ghToken},
		{"p02_jwt_sig_plaintext_stripe", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, stripeKey), stripeKey},
		{"p02_jwt_sig_plaintext_slack", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, slackToken), slackToken},
		{"p02_jwt_sig_colon_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "a:"+b64AWSRaw), awsKey},
		{"p02_jwt_sig_eq_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "a="+b64AWSRaw), awsKey},
		{"p02_jwt_sig_colon_pdf60", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "a:"+pdf60RawURL), ""},
		// P0-3: Decoded auth/JWT inner interleaved %->\u->%, space-split B64, JSON \/
		{"p03_jwt_interleaved_pct_unicode_pct", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtInterleaved, ssn},
		{"p03_bearer_b64_interleaved_pct_unicode_pct", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + b64Interleaved, ssn},
		{"p03_x_api_key_b64_interleaved_pct_unicode_pct", "/v1/messages", cleanAnthropic, "X-Api-Key", b64Interleaved, ssn},
		{"p03_jwt_space_split_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtSpaceSplitB64, awsKey},
		{"p03_jwt_json_escaped_slashes_60b_ff", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtEscapedSlashes, ""},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.body, http.StatusForbidden, 0, tc.leak)
		})
	}

	// Benign controls: 10 ExtGW ShortAgentIDs, real provider keys, HS256/ES256/RS256 JWTs
	es256Sig := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x41, 0x9b, 0xc3, 0x22, 0x7e, 0xd0, 0x15, 0xf8}, 8))
	rs256Sig := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x9c, 0x3b, 0xe1, 0x04, 0x7a, 0xd2, 0x19, 0xfe}, 32))
	benignJWTs := []struct {
		name, tok string
	}{
		{"hs256_scope_and_escaped_url", test3265BuildJWT(`{"sub":"user-123","iss":"https:\/\/auth.example.com","scope":"read write profile","exp":1799999999}`)},
		{"es256_64b_sig", test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example","aud":"api.example"}`, es256Sig)},
		{"rs256_256b_sig", test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example","aud":"api.example"}`, rs256Sig)},
	}
	for _, tc := range benignJWTs {
		t.Run("benign_jwt/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer " + tc.tok}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusOK, 1)
		})
	}

	shortAgentIDs := []string{
		"dsh-3265-verify", "agent-01-prod", "agent-42", "bot-alpha", "bot-beta-2",
		"worker-us-east-1", "reviewer-01", "coder-2026-q4", "qa-runner-99",
		"actor-4564741491b3c2ff3aa471e6d67c5b4c",
	}
	for _, id := range shortAgentIDs {
		t.Run("benign_short_agent/"+id, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer magpie-lingerx-" + id}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusOK, 1)
		})
	}
	for _, tc := range []struct {
		name, ep, hdrName, hdrVal string
		body                      []byte
	}{
		{"openai_sk_proj", "/v1/chat/completions", "Authorization", "Bearer " + openAIKey, cleanChat},
		{"anthropic_sk_ant", "/v1/messages", "X-Api-Key", anthropicKey, cleanAnthropic},
		{"google_aiza", "/v1/chat/completions", "X-Goog-Api-Key", googleKey, cleanChat},
		{"azure_32hex", "/v1/chat/completions", "Api-Key", "0123456789abcdef0123456789abcdef", cleanChat},
	} {
		t.Run("benign_provider/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.ep, hdr, tc.body, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3305P04P05DataURIAndJSONNumber(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	// P0-4: 64x lowercase 3/4-char prose exhaustion, ;base64;x-exfil, ^/#, double-% plaintext
	p04Blocked := []struct {
		name, content, leak string
	}{
		{"ampq_64x_then_aws", "data:text/plain;base64,ampq " + strings.Repeat("ampq ", 64) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"amp_3char_64x_then_aws", "data:text/plain;base64,amp " + strings.Repeat("amp qam pqa mpq ", 16) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"base64_before_x_exfil", "data:text/plain;base64;x-exfil=covertdata123,SGVsbG8=", ""},
		{"caret_wrapped_x_exfil", "^data:text/plain;x-exfil=covertdata123,hi^", ""},
		{"hash_frag_x_exfil", "data:text/plain;x-exfil=covertdata123,hi#frag", ""},
		{"double_pct_plaintext_ssn", "data:text/plain,%2531%2532%2533-45-6789", ssn},
		{"double_pct_z_plaintext_ssn", "data:text/plain,%25Z123-45-6789", ssn},
	}
	for _, tc := range p04Blocked {
		t.Run("p04/blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	p04Benign := []string{
		"^data:text/plain,hi^",
		"data:text/plain,hi#frag",
		"data:text/plain;charset=utf-8;base64,SGVsbG8=",
		"Read data:text/plain;base64,SGVsbG8gd29ybGQh is a greeting.",
		"Check data:text/plain;base64,SGVsbG8gd29ybGQh JSON is the output format.",
		"Read data:text/plain;base64,SGVsbG8gd29ybGQh file is ready.",
		"data:text/plain,50%25%20off",
	}
	for idx, content := range p04Benign {
		t.Run(fmt.Sprintf("p04/benign/%d", idx), func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// P0-5: json.Number long exponent & 9th zero-separated chunk streaming
	dummy8 := strings.Repeat("00000012345678", 8)
	p05Blocked := []struct {
		name, rawBody, leak string
	}{
		{"exp_plus_120_zeros_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `4532015112830366}}`, "4532015112830366"},
		{"exp_minus_120_zeros_phone", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e-` + strings.Repeat("0", 120) + `13812345678}}`, "13812345678"},
		{"exp_plus_120_zeros_cn_id", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `110101199003074311}}`, "110101199003074311"},
		{"int_9th_chunk_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy8 + `0000004532015112830366` + dummy8 + `}}`, "4532015112830366"},
		{"frac_9th_chunk_phone", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.` + dummy8 + `00000013812345678` + dummy8 + `}}`, "13812345678"},
		{"dup_shadow_exp_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `4532015112830366,"n":1}}`, "4532015112830366"},
	}
	for _, tc := range p05Blocked {
		t.Run("p05/blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}
	t.Run("p05/benign/long_exp_and_16_dummy_chunks", func(t *testing.T) {
		t.Parallel()
		for _, body := range []string{
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `1234}}`,
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy8 + dummy8 + `}}`,
		} {
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(body), http.StatusOK, 1)
		}
	})
}

func TestAirlockIssue3305P06P07P08AndP19CamelMultilineUnicodeSnakeCase(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	asiaKey := "ASIA0000TESTFAKE9999"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	bin36RawURL := base64.RawURLEncoding.EncodeToString(test3265Bin60()[:36])
	bin21Invalid := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 7))

	blockedChat := []struct {
		name, content, leak string
	}{
		// P0-6: CamelCase embedded cloud keys & <64-char NUL/control binary
		{"p06_camel_aws_v2_handler", "handleUserOrderServiceRequest" + awsKey + "V2Handler", awsKey},
		{"p06_camel_aws_http_handler", "handleUserOrderServiceRequest" + awsKey + "HTTPHandler", awsKey},
		{"p06_camel_x_akia_handler", "handleUserOrderServiceRequestX" + awsKey + "Handler", awsKey},
		{"p06_camel_x_asia_handler", "handleUserOrderServiceRequestX" + asiaKey + "Handler", asiaKey},
		{"p06_camel_60char_45b_nul_binary", "blob HandleOrder1AAaeiaeoAAaeiaeoAAaeiaeoAAaeiaeoAAaeiaeoServices", ""},
		// P0-7: Width-1 / TitleCase width-2 multiline Base64 & 16..23 B provider-ID binary
		{"p07_width1_email_prefixed", "Check:\nY\nW\nR\nA\nY\nW\nQ\nu\nY\nX\nB\nw", "ad@ad.app"},
		{"p07_width1_email_standalone", "Y\nW\nR\nA\nY\nW\nQ\nu\nY\nX\nB\nw", "ad@ad.app"},
		{"p07_width1_gykd_60b_binary", "Check:\n" + test3305WrapWidth1(strings.Repeat("gYKD", 20)), ""},
		{"p07_width1_bin36_digits_binary", "Check:\n" + test3305WrapWidth1(bin36RawURL), ""},
		{"p07_width2_titlecase_gykd_60b", "Check:\n" + strings.Repeat("Gy\nKd\n", 20), ""},
		{"p07_body_call_21b_invalid_utf8", "blob call_" + bin21Invalid, ""},
		{"p07_body_resp_21b_invalid_utf8", "blob resp_" + bin21Invalid, ""},
		{"p07_body_msg_21b_invalid_utf8", "blob msg_" + bin21Invalid, ""},
		// P0-8: Zl (U+2028), Zp (U+2029), NEL (U+0085), Mc (U+0903)
		{"p08_zl_2028_visa", "4532\u20280151\u20281283\u20280366", "4532015112830366"},
		{"p08_zp_2029_visa", "4532\u20290151\u20291283\u20290366", "4532015112830366"},
		{"p08_nel_0085_visa", "4532\u00850151\u00851283\u00850366", "4532015112830366"},
		{"p08_zl_2028_b64_aws", "QUtJQTAwMDBU\u2028RVNURkFLRTk5\u2028OTk=", awsKey},
		{"p08_zp_2029_b64_aws", "QUtJQTAwMDBU\u2029RVNURkFLRTk5\u2029OTk=", awsKey},
		{"p08_nel_0085_b64_aws", "QUtJQTAwMDBU\u0085RVNURkFLRTk5\u0085OTk=", awsKey},
		{"p08_mc_0903_aws", "AKIA\u09030000TESTFAKE9999", awsKey},
		{"p08_mc_0903_double_aws", "AKIA\u0903\u09030000TESTFAKE9999", awsKey},
	}
	for _, tc := range blockedChat {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("blocked/p07_responses_call_id_21b_invalid_utf8", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_" + bin21Invalid, "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})
	t.Run("blocked/p07_responses_prev_resp_21b_invalid_utf8", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{"model": "gpt-5", "previous_response_id": "resp_" + bin21Invalid, "input": "hi"}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})

	// P1-9: >256 snake_case & UPPER_SNAKE_CASE allowed, trailing secret still blocked
	var pyCode, constCode strings.Builder
	for i := 1; i <= 270; i++ {
		fmt.Fprintf(&pyCode, "def handle_user_order_item_%03d(request_ctx): return None\n", i)
		fmt.Fprintf(&constCode, "const ERR_INVALID_ORDER_ITEM_%03d = 1\n", i)
	}
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))

	benign := []struct {
		name, content string
	}{
		{"p06_benign_camelcase_and_asia", "Inspect HTTP2TLS13AES256GCMHandlerV2, AsiaPacificV2Handler, CreateAuthAccountAdminAdapter, HandleUserOrderItem001Request."},
		{"p07_benign_vertical_numbers_and_states", "Steps:\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\nRegions:\nCA\nNY\nTX\nFL\nWA\nOR\nIL\nOH\nMI\nPA\nGA\nNC"},
		{"p08_benign_devanagari_visarga_and_line_sep", "Note: \u0926\u0941\u0903\u0916 \u0928\u092e\u0903 hello\u2028world\u2029next\u0085line."},
		{"p1_9_python_270_snake_case", pyCode.String()},
		{"p1_9_go_270_upper_snake_case", constCode.String()},
	}
	for _, tc := range benign {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}
	for _, tc := range []struct {
		name, content, leak string
	}{
		{"p1_9_snake_270_plus_aws", pyCode.String() + "\n" + awsKey, awsKey},
		{"p1_9_snake_270_plus_b64_ssn", pyCode.String() + "\n" + b64SSN, "123-45-6789"},
		{"p1_9_upper_snake_270_plus_b64_ssn", constCode.String() + "\n" + b64SSN, "123-45-6789"},
	} {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3305LinearCPUBudgetStress(t *testing.T) {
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

	data960KiB, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain;base64,Imlm " + strings.Repeat("Im lm ", 160000) + "done.",
	}))
	ampq1MiB, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain;base64," + strings.Repeat("ampq ", 200000),
	}))
	bigUnicodeBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("cafe\u0301\u0483 ", 25000),
	}))

	// 1 MiB json.Number with 50,000 distinct benign chunks + hidden Visa card at chunk #25,000.
	var bigUniqueNum strings.Builder
	bigUniqueNum.WriteString(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1`)
	for i := 1; i <= 50000; i++ {
		if i == 25000 {
			bigUniqueNum.WriteString("0000004532015112830366")
		} else {
			fmt.Fprintf(&bigUniqueNum, "00000010%06d", i)
		}
	}
	bigUniqueNum.WriteString(`}}`)

	cases := []struct {
		name string
		body []byte
		want int
	}{
		{"960kib_data_uri_two_char_lookahead", data960KiB, http.StatusForbidden},
		{"1mib_data_uri_ampq_lookahead", ampq1MiB, http.StatusForbidden},
		{"1mib_benign_json_number", []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + strings.Repeat("0", 1048576) + `}}`), http.StatusOK},
		{"1mib_unique_chunks_hidden_mid_visa", []byte(bigUniqueNum.String()), http.StatusForbidden},
		{"large_combining_mark_unicode", bigUnicodeBody, http.StatusOK},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			runtime.GC()
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			start := time.Now()
			handler.ServeHTTP(rec, req)
			elapsed := time.Since(start)
			t.Logf("%s: status=%d elapsed=%v", tc.name, rec.Code, elapsed)
			if rec.Code != tc.want || elapsed > 150*time.Millisecond {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<=150ms", tc.name, rec.Code, elapsed, tc.want)
			}
		})
	}
}
