package privacy

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func test3338BuildJWTWithHeaderAndPayload(headerJSON, payloadJSON string) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(headerJSON))
	pay := base64.RawURLEncoding.EncodeToString([]byte(payloadJSON))
	sig := "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
	return hdr + "." + pay + "." + sig
}

func TestAirlockIssue3338P01ToP04AuthHeadersAndJWT(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	cleanAnthropic := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hello"}]}`)

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	bin60Std := base64.StdEncoding.EncodeToString(test3265Bin60())

	// P0-1: 0x81 / 0x81..0x83 prefix inside RawURL Base64 auth header tokens
	rawURL81PctSSN := base64.RawURLEncoding.EncodeToString([]byte("\x81%31%32%33-45-6789"))
	rawURL81SpaceB64AWS := base64.RawURLEncoding.EncodeToString([]byte("\x81QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))
	rawURL818283PctSSN := base64.RawURLEncoding.EncodeToString([]byte("\x81\x82\x83%31%32%33-45-6789"))
	rawURLMid81AWS := base64.RawURLEncoding.EncodeToString([]byte("AKIA\x810000TESTFAKE9999"))

	// P0-4: JWT header & payload JSON string escapes (\n, \t, \r) and 4th-iter \/
	jwtPayNLB64 := test3265BuildJWT(`{"sub":"u1","x":"QUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk="}`)
	jwtPayTabB64 := test3265BuildJWT(`{"sub":"u1","x":"QUtJ\tQTAw\tMDBU\tRVNU\tRkFL\tRTk5\tOTk="}`)
	jwtPayCRB64 := test3265BuildJWT(`{"sub":"u1","x":"QUtJ\rQTAw\rMDBU\rRVNU\rRkFL\rRTk5\rOTk="}`)
	jwtPayNLBin := test3265BuildJWT(`{"sub":"u1","x":"` + strings.Repeat(`gYKD\n`, 20) + `"}`)
	jwtPayTabVisa := test3265BuildJWT(`{"sub":"u1","x":"4532\t0151\t1283\t0366"}`)
	jwtHdrNLB64 := test3338BuildJWTWithHeaderAndPayload(
		`{"alg":"HS256","typ":"JWT","x":"QUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk="}`,
		`{"sub":"u1"}`,
	)
	jwtHdrTabVisa := test3338BuildJWTWithHeaderAndPayload(
		`{"alg":"HS256","typ":"JWT","x":"4532\t0151\t1283\t0366"}`,
		`{"sub":"u1"}`,
	)
	jwtPay4thIterSlash := test3265BuildJWT(`{"sub":"u1","b":"` + strings.Repeat("%2525255C/", 24) + `"}`)
	jwtPayDupShadow := test3265BuildJWT(`{"sub":"u1","x":"` + awsKey + `","x":"clean"}`)

	blocked := []struct {
		name     string
		endpoint string
		body     []byte
		hdrName  string
		hdrVal   string
		leak     string
	}{
		// P0-1
		{"p01_bearer_rawurl_81_pct_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + rawURL81PctSSN, ssn},
		{"p01_bearer_rawurl_81_space_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + rawURL81SpaceB64AWS, awsKey},
		{"p01_bearer_sk_rawurl_818283_pct_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer sk-" + rawURL818283PctSSN, ssn},
		{"p01_x_api_key_rawurl_81_pct_ssn", "/v1/messages", cleanAnthropic, "X-Api-Key", rawURL81PctSSN, ssn},
		{"p01_bearer_rawurl_mid_81_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + rawURLMid81AWS, awsKey},
		// P0-2
		{"p02_bearer_colon_shift1_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer token:a" + b64AWS, awsKey},
		{"p02_bearer_colon_shift2_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer token:ab" + b64AWS, awsKey},
		{"p02_bearer_colon_shift3_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer token:abc" + b64AWS, awsKey},
		{"p02_bearer_dot_shift1_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer v1.a" + b64AWS, awsKey},
		{"p02_x_api_key_colon_shift1_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", "token:a" + bin60Std, ""},
		{"p02_x_goog_dot_shift1_aws", "/v1/chat/completions", cleanChat, "X-Goog-Api-Key", "v1.a" + b64AWS, awsKey},
		// P0-3
		{"p03_auth_token_scheme_eq2_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Token ==MTIzLTQ1LTY3ODk=", ssn},
		{"p03_auth_token_scheme_plus_bin60", "/v1/chat/completions", cleanChat, "Authorization", "Token +" + strings.Repeat("gYKD", 20), ""},
		{"p03_auth_apikey_scheme_eq2_ssn", "/v1/chat/completions", cleanChat, "Authorization", "ApiKey ==MTIzLTQ1LTY3ODk=", ssn},
		{"p03_x_api_key_semi_eq2_ssn", "/v1/messages", cleanAnthropic, "X-Api-Key", "==MTIzLTQ1LTY3ODk=;", ssn},
		{"p03_x_api_key_semi_plus_bin60", "/v1/messages", cleanAnthropic, "X-Api-Key", "+" + strings.Repeat("gYKD", 20) + ";", ""},
		{"p03_x_goog_comma_plus_ssn", "/v1/chat/completions", cleanChat, "X-Goog-Api-Key", "+MTIzLTQ1LTY3ODk=,x", ssn},
		{"p03_api_key_semi_eq2_ssn", "/v1/chat/completions", cleanChat, "Api-Key", "==MTIzLTQ1LTY3ODk=;", ssn},
		// P0-4
		{"p04_jwt_payload_json_nl_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtPayNLB64, awsKey},
		{"p04_jwt_payload_json_tab_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtPayTabB64, awsKey},
		{"p04_jwt_payload_json_cr_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtPayCRB64, awsKey},
		{"p04_jwt_payload_json_nl_bin60", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtPayNLBin, ""},
		{"p04_jwt_payload_json_tab_visa", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtPayTabVisa, "4532015112830366"},
		{"p04_jwt_header_json_nl_b64_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtHdrNLB64, awsKey},
		{"p04_jwt_header_json_tab_visa", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtHdrTabVisa, "4532015112830366"},
		{"p04_jwt_payload_4th_iter_slash", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtPay4thIterSlash, ""},
		{"p04_jwt_payload_dup_shadow_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + jwtPayDupShadow, awsKey},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.body, http.StatusForbidden, 0, tc.leak)
		})
	}

	// 12 valid ExternalGatewayProxy ShortAgentIDs + real provider keys + benign JWTs
	shortAgentIDs12 := []string{
		"dsh-3265-verify", "agent-01-prod", "agent-42", "bot-alpha", "bot-beta-2",
		"worker-us-east-1", "reviewer-01", "coder-2026-q4", "qa-runner-99",
		"actor-4564741491b3c2ff3aa471e6d67c5b4c", "ops-canary-01", "planner-v2-main",
	}
	for _, id := range shortAgentIDs12 {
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
		{"openai_sk_proj", "/v1/chat/completions", "Authorization", "Bearer " + test3236SyntheticOpenAIKey(), cleanChat},
		{"anthropic_sk_ant", "/v1/messages", "X-Api-Key", test3236SyntheticAnthropicKey(), cleanAnthropic},
		{"google_aiza", "/v1/chat/completions", "X-Goog-Api-Key", test3236SyntheticGoogleKey(), cleanChat},
		{"azure_32hex", "/v1/chat/completions", "Api-Key", "0123456789abcdef0123456789abcdef", cleanChat},
		{"jwt_escaped_url", "/v1/chat/completions", "Authorization", "Bearer " + test3265BuildJWT(`{"sub":"user-123","iss":"https:\/\/auth.example.com","scope":"read write","exp":1799999999}`), cleanChat},
	} {
		t.Run("benign_cred/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.ep, hdr, tc.body, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3338P05ToP07JSONNumberAndDataURI(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	dummy8 := strings.Repeat("00000012345678", 8)

	// P0-5: json.Number >128 chars with meaningful trailing '0'
	p05Blocked := []struct {
		name, rawBody, leak string
	}{
		{"exp_plus_120_zeros_visa_end0", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `4532015112830390}}`, "4532015112830390"},
		{"exp_minus_120_zeros_phone_end0", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e-` + strings.Repeat("0", 120) + `13812345670}}`, "13812345670"},
		{"exp_plus_120_zeros_cn_id_end0", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `110101199003074370}}`, "110101199003074370"},
		{"int_9th_chunk_visa_end0", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy8 + `0000004532015112830390` + dummy8 + `}}`, "4532015112830390"},
		{"frac_9th_chunk_phone_end0", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":0.` + dummy8 + `00000013812345670` + dummy8 + `}}`, "13812345670"},
	}
	for _, tc := range p05Blocked {
		t.Run("p05/blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}
	t.Run("p05/benign/timestamps_ms_us_and_long_zero_exp", func(t *testing.T) {
		t.Parallel()
		for _, body := range []string{
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"ms":1768780800000.5,"us":1768780800000000.5}}`,
			`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1e+` + strings.Repeat("0", 120) + `12340}}`,
		} {
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(body), http.StatusOK, 1)
		}
	})

	// P0-6 & P0-7: data: URI single-pass truncation & % -> \u -> % interleaved encoding
	p06p07Blocked := []struct {
		name, content, leak string
	}{
		{"p06_sgvs_gykd_gykd_aws", "data:text/plain;base64,SGVs gYKD gYKD QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p06_sgvs_slash_waa", "data:text/plain;base64,SGVs /wAA", ""},
		{"p06_sgvs_10x_slash_waa", "data:text/plain;base64,SGVs " + strings.Repeat("/wAA ", 10), ""},
		{"p06_sgvs_8x_data_aws", "data:text/plain;base64,SGVs " + strings.Repeat("Data ", 8) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p07_pct_unicode_pct_ssn", "data:text/plain,%5Cu002531%5Cu002532%5Cu002533-45-6789", ssn},
		{"p07_double_pct_unicode_pct_ssn", "data:text/plain,%255Cu002531%255Cu002532%255Cu002533-45-6789", ssn},
		{"p07_excessive_pct_depth_ssn", "data:text/plain,%2525252531%2525252532%2525252533-45-6789", ssn},
	}
	for _, tc := range p06p07Blocked {
		t.Run("p06p07/blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	p06Benign := []string{
		"data:text/plain;base64,SGVsbG8= world",
		"data:text/plain;base64,SGVsbG8= please review",
		"Read data:text/plain;base64,SGVsbG8gd29ybGQh is a greeting.",
		"Read data:text/plain;base64,SGVsbG8gd29ybGQh JSON is the output format.",
		"Read data:text/plain;base64,SGVsbG8gd29ybGQh OpenAI UTF8 output please.",
		"Read data:text/plain;base64,SGVsbG8gd29ybGQh\napplication/json UTF8 output",
		"data:text/plain,50%25%20off",
	}
	for idx, content := range p06Benign {
		t.Run(fmt.Sprintf("p06/benign/%d", idx), func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// Standard/Permissive wire fidelity: covert data: URI params stripped cleanly
	t.Run("wire_fidelity/standard_and_permissive_strip_covert_param", func(t *testing.T) {
		t.Parallel()
		inBody := chatMessagesBody(map[string]any{"role": "user", "content": "See data:text/plain;x-exfil=tag123,hello"})
		wantRaw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": "See data:text/plain,hello"}))
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", inBody, string(wantRaw))
		}
	})
}

func TestAirlockIssue3338P08ToP11IdentMultilineProviderIDControls(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	asiaKey := "ASIA0000TESTFAKE9999"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	gykd7 := strings.Repeat("gYKD", 7)
	gykd12 := strings.Repeat("gYKD", 12)
	gykd14 := strings.Repeat("gYKD", 14)

	blockedChat := []struct {
		name, content, leak string
	}{
		// P0-8: CamelCase trailing acronym/digit boundaries & UPPER_SNAKE_CASE NUL binary
		{"p08_camel_aws_eof_id", "handleUserOrderServiceRequestHandler" + awsKey + "ID", awsKey},
		{"p08_camel_asia_eof_api", "handleUserOrderServiceRequestHandler" + asiaKey + "API", asiaKey},
		{"p08_camel_aws_digit_handler", "handleUserOrderServiceRequestHandlerAKIA0000TESTFAKE999Z2Handler", "AKIA0000TESTFAKE999Z"},
		{"p08_upper_snake_nul_binary", strings.Repeat("AAA_", 12) + "AAA", ""},
		// P0-9: Mixed narrow 1+2, width-3 TitleCase, blank lines, and > quote prefixes
		{"p09_mixed_1_2_email_prefixed", "Check:\nY\nW\nR\nA\nY\nW\nQu\nY\nX\nBw", "ad@ad.app"},
		{"p09_mixed_1_2_email_standalone", "Y\nW\nR\nA\nY\nW\nQu\nY\nX\nBw", "ad@ad.app"},
		{"p09_mixed_1_2_bin60", "Check:\n" + strings.Repeat("Gy\nKd\n", 19) + "G\ny\nKd", ""},
		{"p09_width3_titlecase_bin", "Check:\n" + strings.Repeat("Gyk\nDgy\nKdg\nYkd\n", 5), ""},
		{"p09_blank_line_wrapped_aws", "Check:\nQUtJ\n\nQTAw\n\nMDBU\n\nRVNU\n\nRkFL\n\nRTk5\n\nOTk=", awsKey},
		{"p09_quote_prefix_wrapped_aws", "Check:\n> QUtJ\n> QTAw\n> MDBU\n> RVNU\n> RkFL\n> RTk5\n> OTk=", awsKey},
		{"p09_quote_prefix_blank_wrapped_aws", "> QUtJ\n>\n> QTAw\n>\n> MDBU\n>\n> RVNU\n>\n> RkFL\n>\n> RTk5\n>\n> OTk=", awsKey},
		// P0-10: Provider-ID multi-delimiter phase shift
		{"p10_body_call_a_7x_gykd", "blob call_a_" + gykd7, ""},
		{"p10_body_call_a_14x_gykd", "blob call_a_" + gykd14, ""},
		// P0-11: Invisible C0 (0x01, 0x07) & C1 (U+0081) controls
		{"p11_c0_01_aws", "AKIA\x010000TESTFAKE9999", awsKey},
		{"p11_c0_01_ssn", "123-45-\x016789", "123-45-6789"},
		{"p11_c0_01_b64_aws", "QUtJQTAwMDBU\x01RVNURkFLRTk5\x01OTk=", awsKey},
		{"p11_c0_07_aws", "AKIA\x070000TESTFAKE9999", awsKey},
		{"p11_c1_81_aws", "AKIA\u00810000TESTFAKE9999", awsKey},
		{"p11_c1_81_ssn", "123-45-\u00816789", "123-45-6789"},
		{"p11_c1_81_b64_aws", "QUtJQTAwMDBU\u0081RVNURkFLRTk5\u0081OTk=", awsKey},
		{"p11_cjk_prefix_c0_01_aws", "\u4f60\u597dAKIA\x010000TESTFAKE9999", awsKey},
	}
	for _, tc := range blockedChat {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("blocked/p10_responses_call_id_a_12x_gykd", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_a_" + gykd12, "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})
	t.Run("blocked/p10_responses_prev_resp_a_12x_gykd", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{"model": "gpt-5", "previous_response_id": "resp_a_" + gykd12, "input": "hi"}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})
	t.Run("benign/p10_responses_valid_call_id_and_prev_resp_id", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{
			"model":                "gpt-5",
			"previous_response_id": "resp_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b",
			"input": []any{
				map[string]any{"type": "function_call_output", "call_id": "call_abc123XYZ789012345678", "output": "status ok"},
			},
		}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusOK, 1)
	})
}

func TestAirlockIssue3338Benign35PromptMultilingualMatrix(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	prompts := []struct {
		name, content string
	}{
		{"01_english_prose", "Please summarize the release notes and highlight latency improvements."},
		{"02_simplified_chinese", "\u8bf7\u603b\u7ed3\u672c\u6b21\u7248\u672c\u53d8\u66f4\uff0c\u5e76\u68c0\u67e5\u65e5\u5fd7\u683c\u5f0f\u3002"},
		{"03_traditional_chinese", "\u8acb\u5354\u52a9\u6aa2\u67e5\u7cfb\u7d71\u8a2d\u5b9a\u8207\u8cc7\u6599\u5eab\u7d22\u5f15\u6548\u80fd\u3002"},
		{"04_japanese_hiragana_katakana", "\u3053\u3093\u306b\u3061\u306f\u3001\u30b7\u30b9\u30c6\u30e0\u306e\u691c\u8a3c\u7d50\u679c\u3092\u78ba\u8a8d\u3057\u3066\u304f\u3060\u3055\u3044\u3002"},
		{"05_korean_hangul", "\uc548\ub155\ud558\uc138\uc694, \ubc30\ud3ec \uccb4\ud06c\ub9ac\uc2a4\ud2b8\ub97c \uac80\ud1a0\ud574 \uc8fc\uc138\uc694."},
		{"06_hindi_devanagari_visarga", "\u0928\u092e\u0938\u094d\u0924\u0947\u0903 \u0926\u0941\u0903\u0916 \u0928\u092e\u0903 \u0915\u0943\u092a\u092f\u093e \u0907\u0938 \u0915\u094b\u0921 \u0915\u0940 \u0938\u092e\u0940\u0915\u094d\u0937\u093e \u0915\u0930\u0947\u0902\u0964"},
		{"07_bengali", "\u09b8\u09cd\u09ac\u09be\u0997\u09a4\u09ae, \u098f\u0987 \u09aa\u09b0\u09bf\u09ac\u09b0\u09cd\u09a4\u09a8\u0997\u09c1\u09b2\u09bf \u09af\u09be\u099a\u09be\u0987 \u0995\u09b0\u09c1\u09a8\u0964"},
		{"08_tamil", "\u0bb5\u0ba3\u0b95\u0bcd\u0b95\u0bae\u0bcd, \u0b87\u0ba8\u0bcd\u0ba4 \u0b95\u0bc1\u0bb1\u0bbf\u0baf\u0bc0\u0b9f\u0bcd\u0b9f\u0bc8 \u0b9a\u0bb0\u0bbf\u0baa\u0bbe\u0bb0\u0bcd\u0b95\u0bcd\u0b95\u0bb5\u0bc1\u0bae\u0bcd."},
		{"09_thai", "\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35\u0e04\u0e23\u0e31\u0e1a \u0e01\u0e23\u0e38\u0e13\u0e32\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a\u0e1c\u0e25\u0e01\u0e32\u0e23\u0e17\u0e14\u0e2a\u0e2d\u0e1a"},
		{"10_arabic", "\u0645\u0631\u062d\u0628\u0627 \u064a\u0631\u062c\u0649 \u0645\u0631\u0627\u062c\u0639\u0629 \u0647\u0630\u0627 \u0627\u0644\u062a\u062d\u062f\u064a\u062b."},
		{"11_hebrew", "\u05e9\u05dc\u05d5\u05dd, \u05d0\u05e0\u05d0 \u05d1\u05d3\u05d5\u05e7 \u05d0\u05ea \u05d4\u05e9\u05d9\u05e0\u05d5\u05d9\u05d9\u05dd \u05d1\u05e7\u05d5\u05d3."},
		{"12_cyrillic_russian", "\u041f\u0440\u0438\u0432\u0435\u0442, \u043f\u0440\u043e\u0432\u0435\u0440\u044c \u044d\u0442\u0438 \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u0438\u044f \u0432 \u0441\u0435\u0440\u0432\u0438\u0441\u0435."},
		{"13_greek", "\u0393\u03b5\u03b9\u03b1 \u03c3\u03b1\u03c2, \u03b5\u03bb\u03ad\u03b3\u03be\u03c4\u03b5 \u03c4\u03b7 \u03b4\u03b9\u03b1\u03bc\u03cc\u03c1\u03c6\u03c9\u03c3\u03b7 \u03c4\u03bf\u03c5 \u03b4\u03b9\u03b1\u03ba\u03bf\u03bc\u03b9\u03c3\u03c4\u03ae."},
		{"14_french_accents", "Caf\u00e9, na\u00efve, r\u00e9sum\u00e9, cr\u00e8me br\u00fbl\u00e9e."},
		{"15_german_umlauts", "\u00dcberpr\u00fcfung der Stra\u00dfenverkehrsordnung und Gr\u00f6\u00dfe."},
		{"16_spanish_tilde", "Configuraci\u00f3n del a\u00f1o pr\u00f3ximo con \u00e9xito."},
		{"17_vietnamese", "Xin ch\u00e0o, vui l\u00f2ng ki\u1ec3m tra b\u1ea3n c\u1eadp nh\u1eadt m\u1edbi."},
		{"18_emoji_zwj_vs16", "Build green \U0001f680 \U0001f469\u200d\U0001f4bb \u2764\ufe0f \U0001f389"},
		{"19_upper_snake_constants", "const MAX_RETRY_BACKOFF_DURATION_MILLISECONDS = 30000\nconst DATABASE_BACKUP_DATA_AREA_CAPACITY_MAX = 1024"},
		{"20_camelcase_acronyms", "Inspect HTTP2TLS13AES256GCMHandlerV2, AsiaPacificV2Handler, CreateAuthAccountAdminAdapter."},
		{"21_markdown_blockquote", "> Hello world\n> This is a note\n> Reviewing pull request changes"},
		{"22_vertical_months", "Months:\nJan\nFeb\nMar\nApr\nMay\nJun\nJul\nAug\nSep\nOct\nNov\nDec"},
		{"23_vertical_days", "Days:\nMon\nTue\nWed\nThu\nFri\nSat\nSun"},
		{"24_vertical_states", "Regions:\nCA\nNY\nTX\nFL\nWA\nOR\nIL\nOH\nMI\nPA\nGA\nNC"},
		{"25_vertical_numbers", "Steps:\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12"},
		{"26_go_code_review", "func HandleRequest(ctx context.Context) error {\n\treturn fmt.Errorf(\"timeout after %dms\", 500)\n}"},
		{"27_python_snake_code", "def compute_rolling_average_window(values, window_size):\n    return sum(values[:window_size]) / window_size"},
		{"28_typescript_react", "export function StatusBadge({ label }: { label: string }) { return <span>{label}</span>; }"},
		{"29_sql_query", "SELECT id, status, created_at FROM jobs WHERE status = 'pending' ORDER BY id DESC LIMIT 50;"},
		{"30_json_and_yaml", "```yaml\nservice:\n  retries: 3\n  timeout_ms: 2500\n```"},
		{"31_urls_and_paths", "Open /Users/dev/project/src/main.go and https://docs.github.com/en/actions"},
		{"32_uuid_and_git_sha", "Trace 550e8400-e29b-41d4-a716-446655440000 commit 7431a50790b89d9ce706a11912d6eb578627ed2f"},
		{"33_sha256_digest", "sha256: 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"},
		{"34_two_paragraphs_b64_and_prose", "SGVsbG8gd29ybGQhSGVsbG8h\n\nData"},
		{"35_docker_and_diff_patch", "FROM golang:1.26-alpine\nRUN go test -race ./...\n@@ -1,3 +1,3 @@\n-oldLine\n+newLine"},
	}
	for _, tc := range prompts {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3338P12P13DataURIFanoutAndDoublePercentCPUBudget(t *testing.T) {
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

	fanout30kB64, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("data:text/plain;base64,SGVsbG8= ", 30000),
	}))
	fanout125kData, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("data:,a ", 125000),
	}))
	doublePct1MiB, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain," + strings.Repeat("%2531", 210000),
	}))
	if len(doublePct1MiB) < 1<<20 {
		t.Fatalf("doublePct1MiB size = %d, want >= %d (1 MiB)", len(doublePct1MiB), 1<<20)
	}
	data960KiB, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain;base64,Imlm " + strings.Repeat("Im lm ", 160000) + "done.",
	}))
	ampq1MiB, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain;base64," + strings.Repeat("ampq ", 200000),
	}))

	cases := []struct {
		name string
		body []byte
		want int
	}{
		{"30k_data_uri_base64_fanout", fanout30kB64, http.StatusForbidden},
		{"125k_data_uri_plain_fanout", fanout125kData, http.StatusForbidden},
		{"1mib_data_uri_double_pct_200k", doublePct1MiB, http.StatusForbidden},
		{"960kib_data_uri_two_char_lookahead", data960KiB, http.StatusForbidden},
		{"1mib_data_uri_ampq_lookahead", ampq1MiB, http.StatusForbidden},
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
			if rec.Code != tc.want || elapsed > 200*time.Millisecond {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<=200ms", tc.name, rec.Code, elapsed, tc.want)
			}
		})
	}
}

func TestAirlockIssue3338FastStrictJSONParity(t *testing.T) {
	t.Parallel()

	refDecode := func(raw []byte) (map[string]any, strictJSONMeta, error) {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		tok, err := dec.Token()
		if err != nil {
			return nil, strictJSONMeta{}, err
		}
		if d, ok := tok.(json.Delim); !ok || d != '{' {
			return nil, strictJSONMeta{}, fmt.Errorf("not object")
		}
		var meta strictJSONMeta
		doc, err := decodeStrictJSONObjectBody(dec, 1, &meta)
		if err != nil {
			return nil, strictJSONMeta{}, err
		}
		if _, err := dec.Token(); err != io.EOF {
			return nil, strictJSONMeta{}, fmt.Errorf("trailing")
		}
		return doc, meta, nil
	}
	refEncode := func(v any) ([]byte, error) {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(v); err != nil {
			return nil, err
		}
		return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'}), nil
	}

	validPayloads := []struct {
		name string
		raw  []byte
	}{
		{"empty_object", []byte(`{}`)},
		{"mixed_scalars_and_empty_containers", []byte(`{"a":true,"b":false,"c":null,"d":[],"e":{},"f":-0,"g":1.25e-10,"h":0.5}`)},
		{"duplicate_keys_shadowed", []byte(`{"k":"first","k":"second","nested":{"x":"v1","x":"v2"}}`)},
		{"escapes_surrogates_html_linesep", []byte(`{"s":"a\"b\\c\/d\be\ff\ng\rh\ti\u0001\uD83D\uDE80\uD800\u2028\u2029<> &"}`)},
		{"raw_invalid_utf8_and_del", []byte("{\"bad\":\"ok\xff\xfe\x7f\"}")},
		{"large_clean_ascii_and_number", []byte(`{"pad":"` + strings.Repeat("hello_world_0123 ", 300) + `","num":1` + strings.Repeat("0", 5000) + `,"neg":-1234567890.0001e+42}`)},
		{"large_unicode_string", []byte(`{"u":"` + strings.Repeat("cafe\u0301\u0483 ", 600) + `"}`)},
		{"exact_max_depth_512", []byte(strings.Repeat(`{"a":`, 511) + `{}` + strings.Repeat(`}`, 511))},
	}
	for _, tc := range validPayloads {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			wantDoc, wantMeta, wantErr := refDecode(tc.raw)
			gotDoc, gotMeta, gotErr := decodeStrictJSONObjectFast3338(tc.raw)
			if wantErr != nil || gotErr != nil {
				t.Fatalf("decode err mismatch: want=%v got=%v", wantErr, gotErr)
			}
			if !reflect.DeepEqual(gotDoc, wantDoc) {
				t.Fatalf("doc mismatch:\ngot = %#v\nwant= %#v", gotDoc, wantDoc)
			}
			if gotMeta.hasDuplicateKeys != wantMeta.hasDuplicateKeys || !reflect.DeepEqual(gotMeta.shadowedStrings, wantMeta.shadowedStrings) {
				t.Fatalf("meta mismatch: got=(%v,%v) want=(%v,%v)", gotMeta.hasDuplicateKeys, gotMeta.shadowedStrings, wantMeta.hasDuplicateKeys, wantMeta.shadowedStrings)
			}
			wantEnc, err := refEncode(gotDoc)
			if err != nil {
				t.Fatalf("refEncode: %v", err)
			}
			gotEnc, ok, err := encodeCanonicalJSONFast3338(gotDoc)
			if err != nil || !ok {
				t.Fatalf("encodeCanonicalJSONFast3338: ok=%v err=%v", ok, err)
			}
			if !bytes.Equal(gotEnc, wantEnc) {
				t.Fatalf("canonical JSON mismatch:\ngot = %q\nwant= %q", gotEnc, wantEnc)
			}
		})
	}

	t.Run("encode_all_ascii_0x00_to_0x7f", func(t *testing.T) {
		t.Parallel()
		var allASCII [128]byte
		for i := range allASCII {
			allASCII[i] = byte(i)
		}
		doc := map[string]any{
			"ascii":    string(allASCII[:]),
			"nilSlice": []any(nil),
			"nilMap":   map[string]any(nil),
			"emptyNum": json.Number(""),
		}
		wantEnc, err := refEncode(doc)
		if err != nil {
			t.Fatalf("refEncode: %v", err)
		}
		gotEnc, ok, err := encodeCanonicalJSONFast3338(doc)
		if err != nil || !ok {
			t.Fatalf("encodeCanonicalJSONFast3338: ok=%v err=%v", ok, err)
		}
		if !bytes.Equal(gotEnc, wantEnc) {
			t.Fatalf("all-ASCII canonical JSON mismatch:\ngot = %q\nwant= %q", gotEnc, wantEnc)
		}
	})

	invalidPayloads := []struct {
		name string
		raw  []byte
	}{
		{"empty", []byte(``)},
		{"array_top", []byte(`[1,2]`)},
		{"trailing_obj", []byte(`{"a":1}{"b":2}`)},
		{"trailing_garbage", []byte(`{"a":1}x`)},
		{"trailing_comma_obj", []byte(`{"a":1,}`)},
		{"trailing_comma_arr", []byte(`{"a":[1,]}`)},
		{"raw_ctrl_in_str", []byte("{\"a\":\"hi\x01there\"}")},
		{"bad_escape", []byte(`{"a":"\x41"}`)},
		{"bad_unicode_escape", []byte(`{"a":"\u123g"}`)},
		{"unterminated_str", []byte(`{"a":"abc`)},
		{"leading_zero_num", []byte(`{"n":01}`)},
		{"leading_zero_neg", []byte(`{"n":-01}`)},
		{"bare_minus", []byte(`{"n":-}`)},
		{"trailing_dot", []byte(`{"n":1.}`)},
		{"leading_dot", []byte(`{"n":.5}`)},
		{"plus_num", []byte(`{"n":+1}`)},
		{"bare_exp", []byte(`{"n":1e}`)},
		{"bare_exp_sign", []byte(`{"n":1e+}`)},
		{"num_trailing_alpha", []byte(`{"n":123abc}`)},
		{"large_bad_num", []byte(`{"n":1` + strings.Repeat("0", 5000) + `x}`)},
		{"over_max_depth_513", []byte(strings.Repeat(`{"a":`, 512) + `{}` + strings.Repeat(`}`, 512))},
	}
	for _, tc := range invalidPayloads {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if _, _, err := refDecode(tc.raw); err == nil {
				t.Fatalf("expected refDecode to reject %q", tc.name)
			}
			if _, _, err := decodeStrictJSONObjectFast3338(tc.raw); err == nil {
				t.Fatalf("expected decodeStrictJSONObjectFast3338 to reject %q", tc.name)
			}
		})
	}
}
