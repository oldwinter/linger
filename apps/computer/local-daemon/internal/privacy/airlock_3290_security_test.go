package privacy

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func test3290NestedBase64(raw []byte, layers int) string {
	cur := raw
	for range layers {
		cur = []byte(base64.StdEncoding.EncodeToString(cur))
	}
	return string(cur)
}

func test3290BuildJWTWithSig(payloadJSON, sig string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(payloadJSON))
	return hdr + "." + pay + "." + sig
}

func test3290WrapUneven(s string, widths []int) string {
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

func test3290PseudoCamelBinary(totalLen int) string {
	blocks := []string{"Abcd", "Efgh", "Ijkl", "Mnop", "Qrst", "Uvwx", "Yzab", "Cdef"}
	var b strings.Builder
	for i := 0; b.Len() < totalLen; i++ {
		b.WriteString(blocks[i%len(blocks)])
	}
	return b.String()[:totalLen]
}

func TestAirlockIssue3290P01P02P03AuthHeadersAndP1FP1(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	anthropicKey := test3236SyntheticAnthropicKey()
	highEntropy := test3236SyntheticHighEntropy()
	ssn := "123-45-6789"
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	cleanAnthropic := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hello"}]}`)

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	bin60Std := base64.StdEncoding.EncodeToString(test3265Bin60())

	// P0-2: 5-layer Base64 payloads (<= 512 B)
	b64x5UTF16SSN := test3290NestedBase64(test3236EncodeUTF16(ssn, true), 5)
	b64x5UTF32SSN := test3290NestedBase64(test3265EncodeUTF32(ssn, true), 5)
	b64x5Bin60 := test3290NestedBase64(test3265Bin60(), 5)

	// P0-3: Inner decoded auth/JWT blind spots
	dblPctAWS := "%2541%254b%2549%25410000TESTFAKE9999"
	b64DblPctAWS := base64.StdEncoding.EncodeToString([]byte(dblPctAWS))
	jwtDblPctAWS := test3265BuildJWT(`{"sub":"user-123","d":"` + dblPctAWS + `"}`)
	b64PctUnicodeSSN := base64.StdEncoding.EncodeToString([]byte(`%5Cu003123-45-6789`))
	sigSmuggle := base64.RawURLEncoding.EncodeToString([]byte("\x00\x81\x82" + awsKey + "\x00\x81\x82"))
	jwtSigSmuggle := test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, sigSmuggle)
	jwtHighEntropy := test3265BuildJWT(`{"sub":"user-123","d":"` + highEntropy + `"}`)
	b64HighEntropy := base64.StdEncoding.EncodeToString([]byte(highEntropy))
	b64Anthropic := base64.StdEncoding.EncodeToString([]byte(anthropicKey))
	jwtAnthropic := test3265BuildJWT(`{"sub":"user-123","k":"` + anthropicKey + `"}`)

	blocked := []struct {
		name     string
		endpoint string
		body     []byte
		hdrName  string
		hdrVal   string
		leak     string
	}{
		// P0-1: Non-separator punctuation and bare % prefixes
		{"p01_bearer_tilde_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer ~" + b64AWS, awsKey},
		{"p01_bearer_pct_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer %" + b64AWS, awsKey},
		{"p01_bearer_pctz_b64_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer %Z" + b64SSN, ssn},
		{"p01_x_api_key_tilde_60b_std", "/v1/messages", cleanAnthropic, "X-Api-Key", "~" + bin60Std, ""},
		{"p01_x_goog_bang_b64_aws", "/v1/chat/completions", cleanChat, "X-Goog-Api-Key", "!" + b64AWS, awsKey},
		{"p01_api_key_dollar_b64_ssn", "/v1/chat/completions", cleanChat, "Api-Key", "$" + b64SSN, ssn},
		{"p01_bearer_star_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer *" + b64AWS, awsKey},
		{"p01_bearer_caret_b64_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer ^" + b64SSN, ssn},
		{"p01_bearer_pipe_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer |" + b64AWS, awsKey},
		{"p01_bearer_question_b64_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer ?" + b64SSN, ssn},
		{"p01_bearer_hash_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer #" + b64AWS, awsKey},
		// P0-2: 5-layer Base64 at depth cap
		{"p02_bearer_b64x5_utf16le_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + b64x5UTF16SSN, ssn},
		{"p02_bearer_b64x5_utf32le_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + b64x5UTF32SSN, ssn},
		{"p02_x_api_key_b64x5_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", b64x5Bin60, ""},
		// P0-3: Decoded auth/JWT inner blind spots
		{"p03_b64_double_pct_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + b64DblPctAWS, awsKey},
		{"p03_jwt_double_pct_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtDblPctAWS, awsKey},
		{"p03_b64_pct_unicode_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + b64PctUnicodeSSN, ssn},
		{"p03_jwt_sig_printable_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtSigSmuggle, awsKey},
		{"p03_jwt_high_entropy", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtHighEntropy, highEntropy},
		{"p03_b64_high_entropy", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + b64HighEntropy, highEntropy},
		{"p03_x_api_key_b64_sk_ant", "/v1/messages", cleanAnthropic, "X-Api-Key", b64Anthropic, anthropicKey},
		{"p03_jwt_sk_ant", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtAnthropic, anthropicKey},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.body, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P1-FP-1 + benign JWT controls
	rs256Sig := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x9c, 0x3b, 0xe1, 0x04, 0x7a, 0xd2, 0x19, 0xfe}, 8))
	benignRS256JWT := test3290BuildJWTWithSig(
		`{"sub":"user-123","iss":"https://auth.example.com","aud":"api.example.com","jti":"550e8400-e29b-41d4-a716-446655440000","exp":1799999999,"iat":1700000000}`,
		rs256Sig,
	)
	benignHS256JWT := test3265BuildJWT(`{"sub":"user-123","iss":"auth.example","exp":1799999999,"iat":1700000000,"kid":"key-2026-01"}`)

	benign := []struct {
		name     string
		endpoint string
		body     []byte
		hdrName  string
		hdrVal   string
	}{
		{"p1fp1_extgw_short_agent_id_verify", "/v1/chat/completions", cleanChat, "Authorization", "Bearer magpie-lingerx-dsh-3265-verify"},
		{"p1fp1_extgw_short_agent_id_prod", "/v1/chat/completions", cleanChat, "Authorization", "Bearer magpie-lingerx-agent-01-prod"},
		{"p1fp1_extgw_short_agent_id_42", "/v1/chat/completions", cleanChat, "Authorization", "Bearer magpie-lingerx-agent-42"},
		{"p1fp1_extgw_anthropic_x_api_key", "/v1/messages", cleanAnthropic, "X-Api-Key", "magpie-lingerx-dsh-3265-verify"},
		{"benign_hs256_jwt", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + benignHS256JWT},
		{"benign_rs256_jwt", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + benignRS256JWT},
	}
	for _, tc := range benign {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.body, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3290P04PercentZAndDataURIPoisoning(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	mobile := "13812345678"
	cnID := "110101199003074311"
	ip := "192.168.10.42"
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	hdrJSON := http.Header{"Content-Type": []string{"application/json"}}

	headerCases := []struct {
		name, v, leak string
	}{
		{"pctz_aws", "%Z" + awsKey, awsKey},
		{"pctz_ssn", "%Z" + ssn, ssn},
		{"pctz_cn_mobile", "%Z" + mobile, mobile},
		{"pctz_cn_id", "%Z" + cnID, cnID},
		{"pctz_internal_ip", "%Z" + ip, ip},
		{"pctz_b64_ssn", "%Z" + b64SSN, ssn},
	}
	for _, tc := range headerCases {
		t.Run("header/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, "X-Custom-Exfil": []string{tc.v}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}

	urlCases := []struct {
		name, target, leak string
	}{
		{"query_pct25z_ssn", "/v1/models?d=%25Z123-45-6789", ssn},
		{"query_pct25z_aws", "/v1/models?d=%25Z" + awsKey, awsKey},
	}
	for _, tc := range urlCases {
		t.Run("url/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodGet, tc.target, nil, nil, http.StatusForbidden, 0, tc.leak)
		})
	}

	bodyCases := []struct {
		name, content, leak string
	}{
		{"data_uri_body_zz_pct_aws", "data:text/plain,%ZZ%41%4b%49%410000TESTFAKE9999", awsKey},
		{"data_uri_body_zz_pct_ssn", "data:text/plain,%ZZ%31%32%33-45-6789", ssn},
		{"data_uri_param_zz_pct_aws", "data:text/plain;x-exfil=%ZZ%41%4b%49%410000TESTFAKE9999,hi", awsKey},
		{"data_uri_param_z_ssn", "data:text/plain;x-exfil=%Z123-45-6789,hi", ssn},
	}
	for _, tc := range bodyCases {
		t.Run("body/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdrJSON, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3290P05UnicodeCategories(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	blocked := []struct {
		name, content, leak string
	}{
		{"khmer_17b4_aws", "AKIA\u17b40000TESTFAKE9999", awsKey},
		{"khmer_17b5_b64_ssn", "MTIzL\u17b5TQ1LT\u17b5Y3ODk=", ssn},
		{"mongolian_fvs1_180b_aws", "AKIA\u180b0000TESTFAKE9999", awsKey},
		{"mongolian_fvs3_180d_ssn", "123-\u180d45-6789", ssn},
		{"cyrillic_mn_0483_aws", "AKIA\u04830000TESTFAKE9999", awsKey},
		{"arabic_mn_064b_ssn", "123-\u064b45-6789", ssn},
		{"symbols_mn_20d0_aws", "AKIA\u20d00000TESTFAKE9999", awsKey},
		{"halfmarks_mn_fe20_aws", "AKIA\ufe200000TESTFAKE9999", awsKey},
		{"diacritics_ext_1ab0_aws", "AKIA\u1ab00000TESTFAKE9999", awsKey},
		{"diacritics_sup_1dc0_ssn", "123-\u1dc045-6789", ssn},
		{"braille_blank_2800_visa", "4532\u28000151\u28001283\u28000366", "4532015112830366"},
		{"armenian_hyphen_058a_ssn", "123\u058a45\u058a6789", ssn},
		{"small_em_dash_fe58_ssn", "123\ufe5845\ufe586789", ssn},
		{"small_hyphen_fe63_ssn", "123\ufe6345\ufe636789", ssn},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	benign := []struct {
		name, content string
	}{
		{"nfd_combining_prose", "Summarize cafe\u0301 re\u0301sume\u0301 and naive\u0308 notes."},
		{"arabic_with_harakat", "\u0645\u0631\u062d\u0628\u0627\u064b \u0628\u0627\u0644\u0639\u0627\u0644\u0645"},
		{"cjk_with_small_dash", "\u7b2c1\ufe632\u7ae0\uff1a\u6982\u8ff0\u3002"},
	}
	for _, tc := range benign {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3290P06AndP1FP2P1FP3CamelCaseAndCodeReview(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	camel68BNul := "AAaaaAAaaaAAaaa" + strings.Repeat("Abcd", 19)
	camel88B := test3290PseudoCamelBinary(88)
	camel252B := test3290PseudoCamelBinary(252)
	multilineCamel132B := test3236WrapLines(test3290PseudoCamelBinary(176), 24, "")

	blocked := []struct {
		name, content, leak string
	}{
		{"p06_embedded_aws_prefix_suffix", "PrefixTest" + awsKey + "Suffix", awsKey},
		{"p06_embedded_aws_enterprise_handler", "EnterprisePrefixTest" + awsKey + "HandlerSuffix", awsKey},
		{"p06_random_4char_pseudo_camel_high_entropy", "KmpvRxqvNlzwJtcfHbdySaabCdefGhij1234", "KmpvRxqvNlzwJtcfHbdySaabCdefGhij1234"},
		{"p06_camel_68b_nul_binary_base64", "blob " + camel68BNul, ""},
		{"p06_camel_88char_66b_binary_base64", "blob " + camel88B, ""},
		{"p06_camel_252char_189b_binary_base64", "blob " + camel252B, ""},
		{"p06_multiline_24char_camel_132b_binary", "Check:\n" + multilineCamel132B, ""},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P1-FP-2: Developer acronyms and duration-unit CamelCase identifiers
	benignIdents := []struct {
		name, content string
	}{
		{"p1fp2_http2_tls13_aes256_gcm_handler_v2", "Inspect HTTP2TLS13AES256GCMHandlerV2 carefully."},
		{"p1fp2_handle_http2_30s_timeout", "Debug handleHttp2RequestV2RetryAfter503With30sTimeout please."},
		{"p1fp2_retry_after_30s_handler_v2", "Update RetryAfter30sTimeoutHandlerV2 defaults."},
		{"p1fp2_other_units_and_acronyms", "Check timeout500msHandler, maxPayload128kbLimit, enable2faAuthV2, render3dSceneCanvas, getCustomerOrderByIdV2, calculateSHA256Checksum, http2ConnectionPoolSize."},
	}
	for _, tc := range benignIdents {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// P1-FP-3: >256 CamelCase code review prompt allowed, while trailing secret/base64 still blocked
	var codeReview strings.Builder
	codeReview.WriteString("Please review these handlers:\n")
	for i := 1; i <= 285; i++ {
		fmt.Fprintf(&codeReview, "func HandleUserOrderItem%03dRequest(ctx Context) error { return nil }\n", i)
	}
	t.Run("p1fp3_code_review_285_camelcase_allowed", func(t *testing.T) {
		t.Parallel()
		raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": codeReview.String()}))
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
	})
	t.Run("p1fp3_code_review_285_plus_trailing_aws_blocked", func(t *testing.T) {
		t.Parallel()
		raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": codeReview.String() + "\n" + awsKey}))
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, awsKey)
	})
	t.Run("p1fp3_code_review_285_plus_trailing_b64_ssn_blocked", func(t *testing.T) {
		t.Parallel()
		raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": codeReview.String() + "\n" + b64SSN}))
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, ssn)
	})
}

func TestAirlockIssue3290P07P08P09MultilineDataURIJSONNumbersAndReDoS(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	bin60RawURL := base64.RawURLEncoding.EncodeToString(test3265Bin60())
	highBytes36 := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 12))
	highBytes66 := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 22))

	// P0-7: narrow/uneven multiline RawURL binary + call_/resp_ non-NUL binary
	p07Chat := []struct {
		name, content string
	}{
		{"width2_multiline_60b_rawurl", "Check:\n" + test3236WrapLines(bin60RawURL, 2, "")},
		{"width3_multiline_60b_rawurl", "Check:\n" + test3236WrapLines(bin60RawURL, 3, "")},
		{"width4_multiline_60b_rawurl", "Check:\n" + test3236WrapLines(bin60RawURL, 4, "")},
		{"width6_multiline_60b_rawurl", "Check:\n" + test3236WrapLines(bin60RawURL, 6, "")},
		{"uneven_multiline_60b_rawurl", "Check:\n" + test3290WrapUneven(bin60RawURL, []int{13, 11, 14, 10, 12, 20})},
		{"body_call_prefix_66b_non_nul_binary", "blob call_" + highBytes66},
	}
	for _, tc := range p07Chat {
		t.Run("p07/blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0)
		})
	}
	t.Run("p07/blocked/responses_call_id_53_non_nul_binary", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_" + highBytes36, "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})
	t.Run("p07/blocked/responses_prev_resp_id_53_non_nul_binary", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{
			"model":                "gpt-5",
			"previous_response_id": "resp_" + highBytes36,
			"input":                "hi",
		}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})
	t.Run("p07/benign/real_openai_call_and_resp_ids", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{
			"model":                "gpt-5",
			"previous_response_id": "resp_67e9a1b2c3d4e5f6789012345678901234567890abcdef12",
			"input": []map[string]any{
				{"type": "function_call", "call_id": "call_abc123XYZ789012345678901", "name": "lookup", "arguments": "{}"},
				{"type": "function_call_output", "call_id": "call_abc123XYZ789012345678901", "output": "ok"},
			},
		}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusOK, 1)
	})

	// P0-8: data: URI pipe/non-ASCII wrappers & 2-char prose lookahead exhaustion
	twoCharExhaust := "data:text/plain;base64,Imlm " + strings.Repeat("Im lm ", 16) + "QU tJ QT Aw MD BU RV NU Rk FL RT k5 OT k="
	p08Blocked := []struct {
		name, content, leak string
	}{
		{"pipe_wrapped_covert_param", "|data:text/plain;x-exfil=covertdata123,hi|", ""},
		{"guillemet_wrapped_covert_param", "\u00abdata:text/plain;x-exfil=covertdata123,hi\u00bb", ""},
		{"corner_bracket_wrapped_covert_param", "\u300cdata:text/plain;x-exfil=covertdata123,hi\u300d", ""},
		{"two_char_prose_lookahead_exhaust_aws", twoCharExhaust, awsKey},
	}
	for _, tc := range p08Blocked {
		t.Run("p08/blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
	t.Run("p08/benign/clean_wrapped_data_uris_allowed", func(t *testing.T) {
		t.Parallel()
		for _, content := range []string{
			"|data:text/plain,hi|",
			"\u00abdata:text/plain,hi\u00bb",
			"\u300cdata:text/plain,hi\u300d",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh is a greeting.",
		} {
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		}
	})

	// P0-9: >128-char json.Number long integer, leading non-zero frac, negative exp, duplicate-key shadow
	p09RawBodies := []struct {
		name, rawBody, leak string
	}{
		{"long_integer_120_zeros_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + strings.Repeat("0", 120) + `4532015112830366}}`, "4532015112830366"},
		{"leading_nonzero_frac_120_zeros_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.1` + strings.Repeat("0", 120) + `4532015112830366}}`, "4532015112830366"},
		{"neg_exp_120_zeros_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":4532015112830366.` + strings.Repeat("0", 120) + `e-200}}`, "4532015112830366"},
		{"duplicate_key_shadow_120_zeros_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.` + strings.Repeat("0", 120) + `4532015112830366,"n":1}}`, "4532015112830366"},
	}
	for _, tc := range p09RawBodies {
		t.Run("p09/blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}

	// Linear bounded performance across 9 ReDoS / large-input stress vectors (<= 200ms each)
}

func TestAirlockIssue3290ReDoS9StressVectors(t *testing.T) {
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

	var bigCode strings.Builder
	for i := 1; i <= 5000; i++ {
		fmt.Fprintf(&bigCode, "func HandleUserOrderItem%04dRequest(ctx Context) error { return nil }\n", i)
	}
	bigCodeBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": bigCode.String()}))
	bigPctBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": strings.Repeat("%Zabc ", 30000)}))
	bigUnicodeBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": strings.Repeat("cafe\u0301\u0483 ", 25000)}))
	bigTwoCharDataBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": "data:text/plain;base64,Imlm " + strings.Repeat("Im lm ", 5000) + "done."}))
	deepPctHeader := strings.Repeat("%25", 100) + "41"

	stress := []struct {
		name    string
		body    []byte
		hdrName string
		hdrVal  string
		want    int
	}{
		{"1mib_benign_frac_number", []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1.` + strings.Repeat("0", 1048576) + `1}}`), "", "", http.StatusOK},
		{"1mib_benign_int_number", []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + strings.Repeat("0", 1048576) + `1}}`), "", "", http.StatusOK},
		{"1mib_attack_frac_number", []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.1` + strings.Repeat("0", 1048576) + `4532015112830366}}`), "", "", http.StatusForbidden},
		{"1mib_alternating_zero_chunks_number", []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":` + strings.Repeat("12345678000000", 70000) + `1}}`), "", "", http.StatusOK},
		{"large_camelcase_code_review", bigCodeBody, "", "", http.StatusOK},
		{"large_malformed_percent_body", bigPctBody, "", "", http.StatusOK},
		{"large_combining_mark_unicode", bigUnicodeBody, "", "", http.StatusOK},
		{"large_two_char_data_uri_lookahead", bigTwoCharDataBody, "", "", http.StatusOK},
		{"deep_nested_percent_auth_header", []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`), "Authorization", "Bearer " + deepPctHeader, http.StatusForbidden},
	}
	for _, tc := range stress {
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		if tc.hdrName != "" {
			req.Header.Set(tc.hdrName, tc.hdrVal)
		}
		rec := httptest.NewRecorder()
		start := time.Now()
		handler.ServeHTTP(rec, req)
		elapsed := time.Since(start)
		if rec.Code != tc.want || elapsed > 200*time.Millisecond {
			t.Fatalf("%s: status=%d elapsed=%v, want %d/<=200ms", tc.name, rec.Code, elapsed, tc.want)
		}
	}
}
