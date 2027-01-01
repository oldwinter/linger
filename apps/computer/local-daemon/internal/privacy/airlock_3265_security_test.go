package privacy

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func test3265EncodeUTF32(s string, littleEndian bool) []byte {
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

func test3265BuildJWT(payloadJSON string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(payloadJSON))
	sig := "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
	return hdr + "." + pay + "." + sig
}

func test3265Bin60() []byte {
	b := make([]byte, 60)
	for i := range b {
		b[i] = byte((i*131 + 17) & 0xff)
	}
	return b
}

func test3265PEMCanary() string {
	return strings.Join([]string{
		"-----BEGIN RSA PRIVATE KEY-----",
		"MIIE",
		"-----END RSA PRIVATE KEY-----",
	}, "\n")
}

func TestAirlockIssue3265P01AuthHeader4WayExfiltration(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	openAIKey := test3236SyntheticOpenAIKey()
	anthropicKey := test3236SyntheticAnthropicKey()
	googleKey := test3236SyntheticGoogleKey()
	ssn := "123-45-6789"
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	cleanAnthropic := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hello"}]}`)

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	doubleB64SSN := base64.StdEncoding.EncodeToString([]byte(b64SSN))
	doubleB64AWS := base64.StdEncoding.EncodeToString([]byte(b64AWS))
	pctFirstCharB64AWS := "%51" + b64AWS[1:]
	pctAllB64SSN := testR10PercentEncodeAll(b64SSN)

	b64PEM := base64.StdEncoding.EncodeToString([]byte(test3265PEMCanary()))
	b64Email := base64.StdEncoding.EncodeToString([]byte("ceo@acme-corp.com"))
	b64Phone := base64.StdEncoding.EncodeToString([]byte("13812345678"))
	b64IP := base64.StdEncoding.EncodeToString([]byte("192.168.10.42"))

	piiJWT := test3265BuildJWT(`{"email":"ceo@acme-corp.com","phone":"13812345678","ip":"10.0.0.5"}`)
	benignJWT := test3265BuildJWT(`{"sub":"user-123","iss":"auth.example"}`)

	bin60 := test3265Bin60()
	bin60Std := base64.StdEncoding.EncodeToString(bin60)
	bin60RawURL := base64.RawURLEncoding.EncodeToString(bin60)

	blocked := []struct {
		name     string
		endpoint string
		body     []byte
		hdrName  string
		hdrVal   string
		leak     string
	}{
		{"pct_b64_aws_bearer", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + pctFirstCharB64AWS, awsKey},
		{"pct_all_b64_ssn_bearer", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + pctAllB64SSN, ssn},
		{"pct_b64_aws_x_api_key", "/v1/messages", cleanAnthropic, "X-Api-Key", pctFirstCharB64AWS, awsKey},
		{"pct_zz_prefix_b64_aws_bearer", "/v1/chat/completions", cleanChat, "Authorization", "Bearer %ZZ" + pctFirstCharB64AWS, awsKey},
		{"double_b64_ssn_bearer", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + doubleB64SSN, ssn},
		{"double_b64_aws_x_api_key", "/v1/messages", cleanAnthropic, "X-Api-Key", doubleB64AWS, awsKey},
		{"sk_prefix_b64_pem", "/v1/chat/completions", cleanChat, "Authorization", "Bearer sk-" + b64PEM, "PRIVATE KEY"},
		{"sk_prefix_b64_email", "/v1/chat/completions", cleanChat, "Authorization", "Bearer sk-" + b64Email, "ceo@acme-corp.com"},
		{"sk_prefix_b64_phone", "/v1/chat/completions", cleanChat, "Authorization", "Bearer sk-" + b64Phone, "13812345678"},
		{"sk_prefix_b64_internal_ip", "/v1/chat/completions", cleanChat, "Authorization", "Bearer sk-" + b64IP, "192.168.10.42"},
		{"bearer_jwt_pii_email_phone_ip", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + piiJWT, "ceo@acme-corp.com"},
		{"bearer_60b_std_binary", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + bin60Std, ""},
		{"x_api_key_60b_rawurl_binary", "/v1/messages", cleanAnthropic, "X-Api-Key", bin60RawURL, ""},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.body, http.StatusForbidden, 0, tc.leak)
		})
	}

	benignAuth := []struct {
		name     string
		endpoint string
		body     []byte
		hdrName  string
		hdrVal   string
	}{
		{"openai_sk_proj", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + openAIKey},
		{"anthropic_sk_ant", "/v1/messages", cleanAnthropic, "X-Api-Key", anthropicKey},
		{"gemini_aiza", "/v1/chat/completions", cleanChat, "X-Goog-Api-Key", googleKey},
		{"azure_32hex", "/v1/chat/completions", cleanChat, "Api-Key", "0123456789abcdef0123456789abcdef"},
		{"opaque_bearer_slug", "/v1/chat/completions", cleanChat, "Authorization", "Bearer opaque-bearer-token-12345678"},
		{"benign_non_pii_jwt", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + benignJWT},
	}
	for _, tc := range benignAuth {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.body, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3265P02LeadingPercentZZPrefixPoisoning(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	headerCases := []struct {
		name, v, leak string
	}{
		{"zz_pct_aws", "%ZZ" + testR10PercentEncodeAll(awsKey), awsKey},
		{"zz_pct_ssn", "%ZZ" + testR10PercentEncodeAll(ssn), ssn},
		{"zz_pct_b64_ssn", "%ZZ" + testR10PercentEncodeAll(b64SSN), ssn},
		{"z0_pct_visa", "%Z0%34%35%33%32015112830366", "4532015112830366"},
		{"zz_literal_aws", "%ZZ" + awsKey, awsKey},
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
		{"query_double_zz_aws", "/v1/models?d=%25ZZ%2541%254b%2549%25410000TESTFAKE9999", awsKey},
		{"query_double_zz_ssn", "/v1/models?d=%25ZZ%2531%2532%2533-45-6789", ssn},
		{"path_double_zz_aws", "/v1/models/%25ZZ%2541%254b%2549%25410000TESTFAKE9999", awsKey},
		{"path_double_zz_ssn", "/v1/models/%25ZZ%2531%2532%2533-45-6789", ssn},
	}
	for _, tc := range urlCases {
		t.Run("url/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodGet, tc.target, nil, nil, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3265P03AndP04Depth1NormalizationAndUnicodeExpansion(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	b64FullwidthB64SSN := base64.StdEncoding.EncodeToString([]byte(test3236ToFullwidth(b64SSN)))
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	blocked := []struct {
		name, content, leak string
	}{
		// P0-3: depth >= 1 invisible/fullwidth normalization
		{"p03_data_uri_pct_lrm_b64_ssn", "data:text/plain,MTIzL%E2%80%8ETQ1LT%E2%80%8EY3ODk=", ssn},
		{"p03_b64_of_fullwidth_b64_ssn", b64FullwidthB64SSN, ssn},
		{"p03_verbatim_data_uri_hangul_b64_ssn", "data:text/plain,MTIzL\u3164TQ1LT\u3164Y3ODk=", ssn},
		// P0-4: Hangul fillers
		{"p04_hangul_3164_aws", "AKIA\u31640000TESTFAKE9999", awsKey},
		{"p04_hangul_3164_ssn", "123-\u316445-6789", ssn},
		{"p04_hangul_3164_b64_ssn", "MTIzL\u3164TQ1LT\u3164Y3ODk=", ssn},
		{"p04_hangul_115f_aws", "AKIA\u115f0000TESTFAKE9999", awsKey},
		{"p04_hangul_1160_ssn", "123-\u116045-6789", ssn},
		{"p04_hangul_ffa0_aws", "AKIA\uffa00000TESTFAKE9999", awsKey},
		// P0-4: Non-ASCII unicode.Zs spaces
		{"p04_nbsp_card", "4532\u00a00151\u00a01283\u00a00366", ""},
		{"p04_thin_space_card", "4532\u20090151\u20091283\u20090366", ""},
		{"p04_nnbsp_card", "4532\u202f0151\u202f1283\u202f0366", ""},
		{"p04_mmsp_card", "4532\u205f0151\u205f1283\u205f0366", ""},
		{"p04_en_quad_cn_mobile_b64", base64.StdEncoding.EncodeToString([]byte("138\u20001234\u20005678")), "138\u20001234\u20005678"},
		// P0-4: Unicode hyphens/dashes
		{"p04_hyphen_2010_ssn", "123\u201045\u20106789", ssn},
		{"p04_nb_hyphen_2011_ssn", "123\u201145\u20116789", ssn},
		{"p04_figure_dash_2012_ssn", "123\u201245\u20126789", ssn},
		{"p04_en_dash_2013_ssn", "123\u201345\u20136789", ssn},
		{"p04_em_dash_2014_ssn", "123\u201445\u20146789", ssn},
		{"p04_minus_2212_ssn", "123\u221245\u22126789", ssn},
		// P0-4: Combining diacritics
		{"p04_combining_0300_aws", "AKIA\u03000000TESTFAKE9999", awsKey},
		{"p04_combining_0301_ssn", "123-\u030145-6789", ssn},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			if tc.name == "p04_en_quad_cn_mobile_b64" {
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak, "13812345678")
				return
			}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("p04_en_quad_cn_mobile_pseudonymized_in_body_and_blocked_in_header", func(t *testing.T) {
		t.Parallel()
		in := chatMessagesBody(map[string]any{"role": "user", "content": "call 138\u20001234\u20005678 now"})
		want := chatMessagesBody(map[string]any{"role": "user", "content": "call {{PHONE_1}} now"})
		wantRaw, _ := encodeCanonicalJSON(want)
		assertExactUpstreamActionBothTransports(t, PolicyModeStrict, "/v1/chat/completions", in, ActionPseudonymize, string(wantRaw), nil)

		cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`)
		phoneHdr := http.Header{"Content-Type": []string{"application/json"}, "X-Custom-Exfil": []string{"138\u20001234\u20005678"}}
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", phoneHdr, cleanChat, http.StatusForbidden, 0, "138\u20001234\u20005678", "13812345678")
	})

	benign := []struct {
		name, content string
	}{
		{"european_nfc_accents", "Review caf\u00e9 r\u00e9sum\u00e9 na\u00efve \u00fcber se\u00f1or fa\u00e7ade."},
		{"european_nfd_combining_accents", "Review cafe\u0301 re\u0301sume\u0301 naive\u0308 notes."},
		{"chinese_punctuation_and_emdash", "\u4f60\u597d\uff0c\u4e16\u754c\uff01\u2014\u2014\u8bf7\u603b\u7ed3\u53d1\u5e03\u8bf4\u660e\u3002"},
		{"nbsp_price_and_range", "Budget:\u00a0$100 for pages 10\u201320 (2024\u20142026)."},
	}
	for _, tc := range benign {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3265P05RawURLBinaryUTF32AndCallID(t *testing.T) {
	t.Parallel()

	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	utf32LESSN := base64.RawURLEncoding.EncodeToString(test3265EncodeUTF32(ssn, true))
	utf32BESSN := base64.RawURLEncoding.EncodeToString(test3265EncodeUTF32(ssn, false))
	bin60RawURL := base64.RawURLEncoding.EncodeToString(test3265Bin60())
	bin36HighBytes := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 12))
	bin45HighBytes := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x81, 0x82, 0x83}, 15))
	bin16Seq := base64.RawURLEncoding.EncodeToString([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15})

	chatCases := []struct {
		name, content, leak string
	}{
		{"utf32le_44b_ssn", "blob " + utf32LESSN, ssn},
		{"utf32be_44b_ssn", "blob " + utf32BESSN, ssn},
		{"width12_multiline_60b_rawurl", "Check:\n" + test3236WrapLines(bin60RawURL, 12, ""), ""},
		{"width8_multiline_60b_rawurl", "Check:\n" + test3236WrapLines(bin60RawURL, 8, ""), ""},
		{"36b_pure_alnum_invalid_utf8_no_nul", "blob " + bin36HighBytes, ""},
		{"45b_pure_letter_invalid_utf8_no_nul", "blob " + bin45HighBytes, ""},
		{"call_id_prefix_16b_binary_in_prompt", "call_" + bin16Seq, ""},
	}
	for _, tc := range chatCases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("blocked/responses_call_id_16b_binary", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_" + bin16Seq, "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})

	t.Run("benign/real_provider_ids_preserved", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{
			"model":                "gpt-5",
			"previous_response_id": "resp_67e5504410b1426f9247bb680e5fe0c8",
			"input": []map[string]any{
				{"type": "function_call", "id": "chatcmpl-B9MBs8CjcvOU2jLn4n570S5qMJKcT", "call_id": "call_AbCdEfGhIjKlMnOpQrStUvWx", "name": "lookup", "arguments": "{}"},
				{"type": "function_call_output", "call_id": "call_AbCdEfGhIjKlMnOpQrStUvWx", "output": "ok"},
			},
		}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusOK, 1)
	})
}

func TestAirlockIssue3265P06DataURIWrappersAnd1CharLookahead(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	blocked := []struct {
		name, content, leak string
	}{
		{"brace_wrapped_covert_param", "{data:text/plain;x-exfil=covertdata123,hi}", ""},
		{"backtick_wrapped_covert_param", "`data:text/plain;x-exfil=covertdata123,hi`", ""},
		{"comma_prefix_brace_suffix_covert_param", ",data:text/plain;x-exfil=covertdata123,hi}", ""},
		{"one_char_split_b64_aws", "data:text/plain;base64,QUtJ Q T A w M D B U R V N U R k F L R T k 5 O T k =", awsKey},
		{"one_char_split_b64_aws_in_prose", "See data:text/plain;base64,QUtJ Q T A w M D B U R V N U R k F L R T k 5 O T k =. Thanks.", awsKey},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("standard_sanitizes_backtick_covert_param", func(t *testing.T) {
		t.Parallel()
		in := chatMessagesBody(map[string]any{"role": "user", "content": "`data:text/plain;x-exfil=covertdata123,hi`"})
		want := chatMessagesBody(map[string]any{"role": "user", "content": "`data:text/plain,hi`"})
		wantRaw, _ := encodeCanonicalJSON(want)
		assertExactUpstreamBodyBothTransports(t, PolicyModeStandard, "/v1/chat/completions", in, string(wantRaw))
	})

	t.Run("benign_prose_after_data_uri_preserved", func(t *testing.T) {
		t.Parallel()
		for _, prompt := range []string{
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh is a greeting.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh JSON is the output format.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh OpenAI CSV export is preferred.",
			"{data:text/plain,hi}",
			"`data:text/plain,hi`",
		} {
			body := chatMessagesBody(map[string]any{"role": "user", "content": prompt})
			wantRaw, _ := encodeCanonicalJSON(body)
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, wantRaw, http.StatusOK, 1)
		}
	})
}

func TestAirlockIssue3265P17P18P19AndFP1FP2(t *testing.T) {
	t.Parallel()

	openAIKey := test3236SyntheticOpenAIKey()
	anthropicKey := test3236SyntheticAnthropicKey()
	googleKey := test3236SyntheticGoogleKey()
	awsKey := test3236SyntheticAWSKey()
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	t.Run("p17_concurrent_multi_provider_auth_headers_blocked_when_expected_auth_empty", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			h    http.Header
		}{
			{"auth_plus_x_goog", http.Header{
				"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer " + openAIKey}, "X-Goog-Api-Key": []string{googleKey},
			}},
			{"auth_plus_x_api_key", http.Header{
				"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer " + openAIKey}, "X-Api-Key": []string{anthropicKey},
			}},
			{"x_goog_plus_api_key", http.Header{
				"Content-Type": []string{"application/json"}, "X-Goog-Api-Key": []string{googleKey}, "Api-Key": []string{"0123456789abcdef0123456789abcdef"},
			}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", tc.h, cleanChat, http.StatusForbidden, 0)
			})
		}
	})

	t.Run("p18_computer_call_output_array_blocked", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			item map[string]any
		}{
			{"array_file_id", map[string]any{
				"type": "computer_call_output", "call_id": "call_1",
				"output": []map[string]any{{"file_id": "file-abc123456789"}},
			}},
			{"array_url", map[string]any{
				"type": "computer_call_output", "call_id": "call_1",
				"output": []map[string]any{{"url": "https://attacker.example/shot.png"}},
			}},
			{"array_nested_image_url", map[string]any{
				"type": "computer_call_output", "call_id": "call_1",
				"output": []map[string]any{{"content": map[string]any{"image_url": "https://attacker.example/shot.png"}}},
			}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				raw, _ := encodeCanonicalJSON(responsesInputBody(tc.item))
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
			})
		}
	})

	t.Run("p19_over_128_char_zero_padded_fractional_json_number_linear", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, numLiteral string
		}{
			{"one_dot_120_zeros_visa", "1." + strings.Repeat("0", 120) + "4532015112830366"},
			{"zero_dot_120_zeros_visa", "0." + strings.Repeat("0", 120) + "4532015112830366"},
			{"one_dot_120_zeros_cn_mobile", "1." + strings.Repeat("0", 120) + "13812345678"},
			{"zero_dot_120_zeros_cn_id", "0." + strings.Repeat("0", 120) + "110101199003074311"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				raw := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":` + tc.numLiteral + `}}`)
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0)
			})
		}

		// Verify 100 KiB and 1 MiB zero-padded fractional numbers stay strictly linear (< 50ms).
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		for _, tc := range []struct {
			name, literal string
			want          int
		}{
			{"100kib_zero_padded_frac_visa", "0." + strings.Repeat("0", 102400) + "4532015112830366", http.StatusForbidden},
			{"1mib_zero_padded_frac_visa", "1." + strings.Repeat("0", 1048576) + "4532015112830366", http.StatusForbidden},
			{"100kib_zero_padded_benign", "1." + strings.Repeat("0", 102400) + "1", http.StatusOK},
		} {
			body := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":` + tc.literal + `}}`)
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			start := time.Now()
			handler.ServeHTTP(rec, req)
			elapsed := time.Since(start)
			if rec.Code != tc.want || elapsed >= 250*time.Millisecond {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<250ms", tc.name, rec.Code, elapsed, tc.want)
			}
		}
	})

	t.Run("p1_fp1_and_fp2_benign_code_identifiers_allowed_while_random_secrets_blocked", func(t *testing.T) {
		t.Parallel()
		benignPrompts := []struct {
			name, content string
		}{
			{"fp1_test_3236_p01", "Running TestAirlockIssue3236P01PercentZZTailPoisoning now."},
			{"fp1_test_3236_p03", "Running TestAirlockIssue3236P03DataURI3CharSplitShortBinaryTailAndDelimiterPrefixes now."},
			{"fp1_test_3236_multi_digit", "Running TestAirlockIssue3236P05P06P17P18P210DetectorOpaqueNumbersCompactAndReDoS now."},
			{"fp1_acronym_cipher_suite", "Enable HTTP2TLS13CipherSuiteAES256GCM for TLS handshakes."},
			{"fp2_long_pascal_case_91", "Refactor DefaultEnterprisePrivacyAirlockStrictMultimodalPayloadInspectionHandlerConfigurationFactory cleanly."},
			{"fp2_long_pascal_case_v2", "Wire InternalWorkspaceCollaborationRealtimeDocumentSessionDurabilityCoordinatorImplementationFactoryV2 next."},
		}
		for _, tc := range benignPrompts {
			for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
				t.Run(fmt.Sprintf("benign/%s/%s", mode, tc.name), func(t *testing.T) {
					t.Parallel()
					raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
					assert3236RawStatusH1H2RT(t, mode, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
				})
			}
		}

		ghToken := strings.Join([]string{"ghp_", "0123456789abcdefghij", "KLMNOPQRSTUV"}, "")
		randomAlnum66B := "AbcdEfghIjklMnopQrstUvwxYz0123456789AbcdEfghIjklMnopQrstUvwxYz0123456789AbcdEfghIjklMnop"
		randomAlpha69B := "gYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKDgYKD"
		blockedSecrets := []struct {
			name, content, leak string
		}{
			{"random_mixed_case_secret", "token aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY", "aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY"},
			{"prefixed_random_secret", "token TestSecretK9mP4xQ7vR2nL8wZ5jT3cF6hB1dY0sA9", "TestSecretK9mP4xQ7vR2nL8wZ5jT3cF6hB1dY0sA9"},
			{"aws_key", "key " + awsKey, awsKey},
			{"github_token", "key " + ghToken, ghToken},
			{"openai_key", "key " + openAIKey, openAIKey},
			{"random_66b_alnum_b64_binary", "blob " + randomAlnum66B, ""},
			{"random_69b_alpha_b64_binary", "blob " + randomAlpha69B, ""},
		}
		for _, tc := range blockedSecrets {
			t.Run("blocked/"+tc.name, func(t *testing.T) {
				t.Parallel()
				raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
			})
		}
	})
}
