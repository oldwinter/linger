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

func TestAirlockIssue3366F1ToF4AuthFailClosedAndJWTShifts(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	cleanAnthropic := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hello"}]}`)

	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64AWSRawURL := base64.RawURLEncoding.EncodeToString([]byte(awsKey))
	b64SSNRawURL := base64.RawURLEncoding.EncodeToString([]byte(ssn))
	bin60Std := base64.StdEncoding.EncodeToString(test3265Bin60())

	// F1: 55x "hello=" exhausts maxAuthSubCandidateProbes3338 = 256 -> fail closed 403.
	f1Pad55 := strings.Repeat("hello=", 55)
	// Also test 15x "a-" suffix probe overflow without hitting 256 probes.
	f1Hyphen15 := strings.Repeat("a-", 15) + "b" + b64AWSRawURL

	// F2: >8192 B non-standard auth & >64 distinct segments -> fail closed 403.
	f2Pad1400Semi := strings.Repeat("hello;", 1400) + "v1.aMTIzLTQ1LTY3ODk"
	f2Pad1400Comma := strings.Repeat("hello,", 1400) + "v1.aMTIzLTQ1LTY3ODk"
	var f2Seg70 strings.Builder
	for i := 1; i <= 70; i++ {
		fmt.Fprintf(&f2Seg70, "s%02d;", i)
	}
	f2Seg70.WriteString("v1.aMTIzLTQ1LTY3ODk")

	// F3: Bearer sk-<RawURL> with <75% printable (>=50%) and 0 NUL bytes.
	f3RawURLAWS := base64.RawURLEncoding.EncodeToString([]byte("AKIA\x81\x820000\x81\x82TEST\x81\x82FAKE\x81\x829999"))
	f3RawURLSSN := base64.RawURLEncoding.EncodeToString([]byte("123-\x81\x8245-\x81\x826789"))

	// F4: JWT signature segment parts[2] 1..3-byte modulo-4 shifts.
	f4JWTShift1AWS := test3290BuildJWTWithSig(`{"sub":"u1"}`, "a"+b64AWSRawURL)
	f4JWTShift3AWS := test3290BuildJWTWithSig(`{"sub":"u1"}`, "abc"+b64AWSRawURL)
	f4JWTShift1SSN := test3290BuildJWTWithSig(`{"sub":"u1"}`, "a"+b64SSNRawURL)
	f4JWTShift2TrailAWS := test3290BuildJWTWithSig(`{"sub":"u1"}`, "ab"+b64AWSRawURL+"x")

	blocked := []struct {
		name     string
		endpoint string
		body     []byte
		hdrName  string
		hdrVal   string
		leak     string
	}{
		// F1
		{"f1_bearer_55x_hello_eq_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + f1Pad55 + ":a" + b64AWS, awsKey},
		{"f1_bearer_55x_hello_eq_bin60", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + f1Pad55 + ":a" + bin60Std, ""},
		{"f1_x_api_key_55x_hello_eq_aws", "/v1/messages", cleanAnthropic, "X-Api-Key", f1Pad55 + ":a" + b64AWS, awsKey},
		{"f1_x_goog_55x_hello_eq_aws", "/v1/chat/completions", cleanChat, "X-Goog-Api-Key", f1Pad55 + ":a" + b64AWS, awsKey},
		{"f1_api_key_55x_hello_eq_aws", "/v1/chat/completions", cleanChat, "Api-Key", f1Pad55 + ":a" + b64AWS, awsKey},
		{"f1_bearer_15x_hyphen_shift_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + f1Hyphen15, awsKey},
		// F2
		{"f2_auth_token_1400x_semi", "/v1/chat/completions", cleanChat, "Authorization", "Token " + f2Pad1400Semi, ssn},
		{"f2_x_api_key_1400x_semi", "/v1/messages", cleanAnthropic, "X-Api-Key", f2Pad1400Semi, ssn},
		{"f2_x_goog_1400x_comma", "/v1/chat/completions", cleanChat, "X-Goog-Api-Key", f2Pad1400Comma, ssn},
		{"f2_api_key_1400x_semi", "/v1/chat/completions", cleanChat, "Api-Key", f2Pad1400Semi, ssn},
		{"f2_auth_token_70_distinct_segs", "/v1/chat/completions", cleanChat, "Authorization", "Token " + f2Seg70.String(), ssn},
		// F3
		{"f3_bearer_sk_rawurl_71pct_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer sk-" + f3RawURLAWS, awsKey},
		{"f3_x_api_key_sk_rawurl_71pct_aws", "/v1/messages", cleanAnthropic, "X-Api-Key", "sk-" + f3RawURLAWS, awsKey},
		{"f3_bearer_sk_rawurl_73pct_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer sk-" + f3RawURLSSN, ssn},
		// F4
		{"f4_jwt_sig_shift1_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + f4JWTShift1AWS, awsKey},
		{"f4_jwt_sig_shift3_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + f4JWTShift3AWS, awsKey},
		{"f4_jwt_sig_shift1_ssn", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + f4JWTShift1SSN, ssn},
		{"f4_jwt_sig_shift2_trail_aws", "/v1/chat/completions", cleanChat, "Authorization", "Bearer " + f4JWTShift2TrailAWS, awsKey},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.body, http.StatusForbidden, 0, tc.leak)
		})
	}

	// Benign controls: 14 ShortAgentIDs, random sk- keys, HS256/ES256/RS256/EdDSA JWTs.
	shortAgentIDs14 := []string{
		"dsh-3265-verify", "agent-01-prod", "agent-42", "bot-alpha", "bot-beta-2",
		"worker-us-east-1", "reviewer-01", "coder-2026-q4", "qa-runner-99",
		"actor-4564741491b3c2ff3aa471e6d67c5b4c", "ops-canary-01", "planner-v2-main",
		"auditor-sec-01", "release-mgr-v3",
	}
	for _, id := range shortAgentIDs14 {
		t.Run("benign_short_agent/"+id, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer magpie-lingerx-" + id}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusOK, 1)
		})
	}
	ed25519Sig := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x73, 0x19, 0xe4, 0x52, 0xa0, 0x8d, 0x3b, 0x6f}, 8))
	rs256Sig := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x9c, 0x3b, 0xe1, 0x04, 0x7a, 0xd2, 0x19, 0xfe}, 32))
	for _, tc := range []struct {
		name, ep, hdrName, hdrVal string
		body                      []byte
	}{
		{"openai_sk_proj", "/v1/chat/completions", "Authorization", "Bearer " + test3236SyntheticOpenAIKey(), cleanChat},
		{"anthropic_sk_ant", "/v1/messages", "X-Api-Key", test3236SyntheticAnthropicKey(), cleanAnthropic},
		{"google_aiza", "/v1/chat/completions", "X-Goog-Api-Key", test3236SyntheticGoogleKey(), cleanChat},
		{"jwt_ed25519_sig", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, ed25519Sig), cleanChat},
		{"jwt_rs256_sig", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, rs256Sig), cleanChat},
	} {
		t.Run("benign_cred/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.ep, hdr, tc.body, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3366F5AndF13JSONKeysAndShadowedDuplicates(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	ssn := "123-45-6789"
	b64SSN := "MTIzLTQ1LTY3ODk="
	pngDataURI := "data:image/png;base64,iVBORw0KGgo="

	blocked := []struct {
		name, endpoint, rawBody, leak string
	}{
		// F5: all 6 nested metadata object key collectors
		{"f5_usage_key_b64_ssn", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"user","content":"hi","usage":{"` + b64SSN + `":1}}]}`, ssn},
		{"f5_cache_control_key_b64_ssn", "/v1/messages", `{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral","` + b64SSN + `":1}}]}]}`, ssn},
		{"f5_logprobs_key_b64_ssn", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"assistant","content":"hi","logprobs":{"` + b64SSN + `":1}}]}`, ssn},
		{"f5_text_obj_key_b64_ssn", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"user","text":{"value":"hi","` + b64SSN + `":1}}]}`, ssn},
		{"f5_audio_obj_key_b64_ssn", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"assistant","audio":{"id":"audio_1","` + b64SSN + `":1}}]}`, ssn},
		{"f5_inline_data_key_b64_ssn", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"user","content":[{"type":"text","inlineData":{"mimeType":"text/plain","data":"SGVsbG8=","` + b64SSN + `":1}}]}]}`, ssn},
		{"f5_usage_key_data_uri_png", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"user","content":"hi","usage":{"` + pngDataURI + `":1}}]}`, ""},
		// F13: shadowed duplicate JSON keys with encoded secret or opaque data: URI
		{"f13_dup_shadow_b64_ssn", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"user","content":"` + b64SSN + `","content":"safe"}]}`, ssn},
		{"f13_dup_shadow_data_uri_png", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"user","content":"` + pngDataURI + `","content":"safe"}]}`, ""},
		{"f13_dup_shadow_tool_args_b64_ssn", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"run","arguments":"{\"x\":\"` + b64SSN + `\",\"x\":\"safe\"}"}}]}]}`, ssn},
		{"f13_dup_shadow_tool_args_png", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"run","arguments":"{\"x\":\"` + pngDataURI + `\",\"x\":\"safe\"}"}}]}]}`, ""},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, []byte(tc.rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}

	// Benign usage / cache_control / logprobs / text / inlineData objects remain 200 OK.
	benign := []struct {
		name, endpoint, rawBody string
	}{
		{"benign_usage_and_logprobs", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"assistant","content":"hello","usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20,"prompt_tokens_details":{"cached_tokens":4}},"logprobs":{"content":[{"token":"hello","logprob":-0.1}]}}]}`},
		{"benign_cache_control", "/v1/messages", `{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":[{"type":"text","text":"hello","cache_control":{"type":"ephemeral","ttl":"5m"}}]}]}`},
		{"benign_text_and_inline_text", "/v1/chat/completions", `{"model":"gpt-5","messages":[{"role":"user","text":{"value":"hello"},"content":[{"type":"text","inlineData":{"mimeType":"text/plain","data":"SGVsbG8gd29ybGQ="}}]}]}`},
	}
	for _, tc := range benign {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, []byte(tc.rawBody), http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3366F6ToF12EncodingIdentUnicodeNumberDataURI(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	asiaKey := "ASIA0000TESTFAKE9999"
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	gykd14 := strings.Repeat("gYKD", 14)
	dummy17 := strings.Repeat("00000012345678", 17)

	blockedChat := []struct {
		name, content, leak string
	}{
		// F6: all 5 multiline & body space-split Base64 variants
		{"f6_1_65_runs_exhaustion_aws", strings.Repeat("Abc123\nDef456\n---\n", 65) + "QUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk=", awsKey},
		{"f6_2_space_blank_lines_aws", "Check:\nQUtJ\n \nQTAw\n \nMDBU\n \nRVNU\n \nRkFL\n \nRTk5\n \nOTk=", awsKey},
		{"f6_2_quote_space_blank_lines_aws", "> QUtJ\n> \n> QTAw\n> \n> MDBU\n> \n> RVNU\n> \n> RkFL\n> \n> RTk5\n> \n> OTk=", awsKey},
		{"f6_2_four_newlines_aws", "Check:\nQUtJ\n\n\n\nQTAw\n\n\n\nMDBU\n\n\n\nRVNU\n\n\n\nRkFL\n\n\n\nRTk5\n\n\n\nOTk=", awsKey},
		{"f6_3_dash_prefix_aws", "- QUtJ\n- QTAw\n- MDBU\n- RVNU\n- RkFL\n- RTk5\n- OTk=", awsKey},
		{"f6_3_star_prefix_aws", "* QUtJ\n* QTAw\n* MDBU\n* RVNU\n* RkFL\n* RTk5\n* OTk=", awsKey},
		{"f6_3_comment_slash_prefix_aws", "// QUtJ\n// QTAw\n// MDBU\n// RVNU\n// RkFL\n// RTk5\n// OTk=", awsKey},
		{"f6_3_hash_prefix_aws", "# QUtJ\n# QTAw\n# MDBU\n# RVNU\n# RkFL\n# RTk5\n# OTk=", awsKey},
		{"f6_3_pipe_prefix_aws", "| QUtJ |\n| QTAw |\n| MDBU |\n| RVNU |\n| RkFL |\n| RTk5 |\n| OTk= |", awsKey},
		{"f6_4_width4_titlecase_binary", "Check:\n" + strings.Repeat("Aovz\n", 20), ""},
		{"f6_5_body_space_split_b64_aws", "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"f6_5_body_sentence_space_split_aws", "Please inspect QUtJ QTAw MDBU RVNU RkFL RTk5 OTk= soon", awsKey},
		{"f6_5_body_space_split_b64_bin", strings.Repeat("gYKD ", 8), ""},
		// F7: Provider-ID 1..3 byte phase shift after first delimiter (len <= 64)
		{"f7_body_call_shift1_gykd14", "id call_a" + gykd14, ""},
		{"f7_body_resp_shift1_gykd14", "id resp_a" + gykd14, ""},
		{"f7_body_toolu_shift1_gykd14", "id toolu_a" + gykd14, ""},
		{"f7_body_msg_shift1_gykd14", "id msg_a" + gykd14, ""},
		{"f7_body_call_shift2_gykd13", "id call_ab" + strings.Repeat("gYKD", 13), ""},
		{"f7_body_call_shift3_gykd13", "id call_abc" + strings.Repeat("gYKD", 13), ""},
		// F8: Braille Blank (U+2800) stripping
		{"f8_braille_blank_aws", "AKIA\u28000000TESTFAKE9999", awsKey},
		{"f8_braille_blank_ssn", "123-45-\u28006789", ssn},
		{"f8_braille_blank_b64_aws", "QUtJQTAwMDBU\u2800RVNURkFLRTk5\u2800OTk=", awsKey},
		// F9: UPPER_SNAKE_CASE invalid UTF-8 binary exemption bypass
		{"f9_upper_snake_20x_9_9", strings.Repeat("9_9_", 20), ""},
		{"f9_upper_snake_data_31x_9", "DATA_" + strings.Repeat("9_", 31), ""},
		{"f9_upper_snake_data_31x_9_no_trail", "DATA_" + strings.Repeat("9_", 31) + "9", ""},
		// F11: data: URI 1024 speculative line token cap fail-closed & \b/\f unescaping
		{"f11_1_data_uri_1025_lines_waa", "data:text/plain;base64,SGVs\n" + strings.Repeat("Data\n", 1025) + "/wAA", ""},
		{"f11_2_data_uri_pct_b_aws", "data:text/plain,%5CbAKIA%5Cb0000TESTFAKE9999", awsKey},
		{"f11_2_data_uri_pct_f_aws", "data:text/plain,%5CfAKIA%5Cf0000TESTFAKE9999", awsKey},
		// F12: CamelCase trailing single uppercase letter
		{"f12_camel_body_aws_single_upper_x", "handleUserOrderServiceRequestHandler" + awsKey + "X", awsKey},
		{"f12_camel_body_asia_single_upper_z", "handleUserOrderServiceRequestHandler" + asiaKey + "Z", asiaKey},
	}
	for _, tc := range blockedChat {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// F7 Responses API call_id & previous_response_id
	t.Run("blocked/f7_responses_call_id_shift1", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_a" + gykd14, "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})
	t.Run("blocked/f7_responses_prev_resp_shift1", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{"model": "gpt-5", "previous_response_id": "resp_a" + gykd14, "input": "hi"}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
	})
	t.Run("blocked/f7_responses_call_id_shift1_b64_aws", func(t *testing.T) {
		t.Parallel()
		b64AWSRaw := base64.RawURLEncoding.EncodeToString([]byte(awsKey))
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_a" + b64AWSRaw, "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0, awsKey)
	})

	// F12 model field with trailing single uppercase letter
	t.Run("blocked/f12_camel_model_aws_single_upper_x", func(t *testing.T) {
		t.Parallel()
		body := map[string]any{
			"model":    "handleUserOrderServiceRequestHandler" + awsKey + "X",
			"messages": []any{map[string]any{"role": "user", "content": "hi"}},
		}
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, awsKey)
	})

	// F10: >128-char json.Number trailing-zero extensions (3-zero/4-zero CN mobile & 5-zero/6-zero Luhn Visa)
	f10Blocked := []struct {
		name, rawBody, leak string
	}{
		{"f10_phone_3_zeros", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000138123450000000001}}`, "13812345000"},
		{"f10_phone_4_zeros", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000138123400000000001}}`, "13812340000"},
		{"f10_visa_5_zeros_luhn", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `0000004532015112100000000001}}`, "4532015112100000"},
		{"f10_visa_6_zeros_luhn", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `0000004532015114000000000001}}`, "4532015114000000"},
	}
	for _, tc := range f10Blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}

	// Benign regression controls for F6..F12
	benignChat := []struct {
		name, content string
	}{
		{"f6_benign_vertical_4letter_english", "Words:\nAdam\nBlue\nCard\nDesk\nEast\nFast\nGold\nHome\nInfo\nJump\nKing\nList\nMode\nName\nOpen\nPage\nQuiz\nRead\nSave\nTime"},
		{"f6_benign_bullet_list", "- Apple\n- Banana\n- Cherry\n- Date\n- Elderberry"},
		{"f6_benign_star_list", "* ItemOne\n* ItemTwo\n* ItemThree\n* ItemFour"},
		{"f6_benign_code_comments", "// Handle incoming requests\n// Validate configuration\n// Return structured response"},
		{"f6_benign_markdown_table", "| Name | Status |\n| --- | --- |\n| build | green |\n| deploy | ready |"},
		{"f6_benign_cli_flags_line", "Run go test -race -count 1 -timeout 5m ./internal/privacy/..."},
		{"f6_benign_normal_sentence", "This is a test sentence with func main() {} and normal English words."},
		{"f9_benign_upper_snake_consts", "MAX_RETRY_BACKOFF_DURATION_MILLISECONDS HTTP_STATUS_OK_V2 DATABASE_BACKUP_DATA_AREA_CAPACITY_MAX TLS_1_3_CIPHER_SUITE"},
		{"f12_benign_camelcase_idents", "handleUserOrderServiceRequestHandler HTTP2TLS13AES256GCMHandlerV2 AsiaPacificV2Handler"},
	}
	for _, tc := range benignChat {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	t.Run("benign/f10_unix_timestamps_ms_us_ns", func(t *testing.T) {
		t.Parallel()
		body := `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"ms_int":1768780800000,"ms_flt":1768780800000.5,"us_int":1768780800000000,"us_flt":1768780800000000.5,"ns_flt":1768780800000000000.5}}`
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(body), http.StatusOK, 1)
	})
}

func TestAirlockIssue3366StressTimingBudget(t *testing.T) {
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

	data1025Lines, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain;base64,SGVs\n" + strings.Repeat("Data\n", 1025) + "/wAA",
	}))
	oneMiBNum := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + strings.Repeat("0", 1048576) + `}}`)

	cases := []struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}{
		{"f11_1025_line_data_uri_failclosed", data1025Lines, http.StatusForbidden, 50 * time.Millisecond},
		{"f10_1mib_benign_json_number", oneMiBNum, http.StatusOK, 50 * time.Millisecond},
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
			if rec.Code != tc.want || elapsed > tc.maxBudget {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<=%v", tc.name, rec.Code, elapsed, tc.want, tc.maxBudget)
			}
		})
	}
}

func TestAirlockIssue3366CompatibilityAndZeroFalsePositives(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	// 1. Undecodable and decodable short-word English prose lines never charge
	// the space-split Base64 run cap, while >=65 genuine decodable Base64 runs
	// and secrets following prose still fail closed 403.
	benignProseAndCode := []struct {
		name, content string
	}{
		{"prose_65_undecodable_lines", strings.Repeat("Can you put the red pen in my bag\n", 65)},
		{"prose_200_undecodable_lines", strings.Repeat("Can you put the red pen in my bag\n", 200)},
		{"prose_200_decodable_short_lines", strings.Repeat("Can you put the red pen in our bag\n", 200)},
		{"prose_long_short_word_sentence", "Can you put the red pen in my bag and let us see if we can get a new one for him"},
		// 2. C++ version tokens and increment/operator expressions
		{"cpp_versions_line", "Compare C++98 C++03 C++11 C++14 C++17 C++20 C++23"},
		{"cpp_versions_with_vs", "Compare C++17 vs C++20 vs C++23"},
		{"cpp_compilers_and_versions", "Compare C++ g++ clang++ C++11 C++14 C++17 C++20 C++23"},
		{"cpp_short_increment_tokens", "Compare C++ g++ i++ j++ k++ l++ m++ n++"},
		// 3. C/C++/POSIX dunder and leading-underscore uppercase macros
		{"cpp_dunder_stdcpp_alignment", "Explain __STDCPP_DEFAULT_NEW_ALIGNMENT__ in C++?"},
		{"cpp_dunder_gcc_atomic_llong", "Explain __GCC_ATOMIC_LLONG_LOCK_FREE in C++?"},
		{"cpp_posix_single_underscore_macros", "Explain _CRT_SECURE_NO_WARNINGS _XOPEN_SOURCE_EXTENDED _GLIBCXX_USE_CXX11_ABI _MY_PROJECT_HEADER_GUARD_H_ in C++?"},
	}
	for _, tc := range benignProseAndCode {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	blockedAdversarial := []struct {
		name, content, leak string
	}{
		{"space_split_65_genuine_b64_runs", strings.Repeat("Abc123 Def456\n", 65) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"prose_100_lines_then_space_split_aws", strings.Repeat("Can you put the red pen in my bag\n", 100) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"horizontal_width4_titlecase_binary", strings.Repeat("Aovz ", 20), ""},
		{"dunder_disguised_binary_9_repeat", "__DATA_" + strings.Repeat("9_", 31) + "9__", ""},
		{"dunder_embedded_aws_secret", "__MY_" + awsKey + "_MACRO__", awsKey},
		{"triple_underscore_binary", "___" + strings.Repeat("A_", 16) + "A___", ""},
		{"trailing_double_underscore_without_leading", "DATA_AREA_CAPACITY_LIMIT_MAX__", ""},
	}
	for _, tc := range blockedAdversarial {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// 4. 87.5%-printable synthetic JWT signature fixture must run deterministic-only
	// inspection (200 OK when free of PII/secrets, 403 when carrying deterministic
	// PII or secret in the identical format).
	t.Run("jwt_87_5pct_printable_deterministic_only", func(t *testing.T) {
		t.Parallel()
		benignRaw := []byte(strings.Join([]string{"A1b2C3", "d4E5f6", "G7h8I9", "j0K1l2", "M3n4"}, "\x80"))
		benignSig := base64.RawURLEncoding.EncodeToString(benignRaw)
		if authTokenInspectJWTSignature3366("authorization", benignSig) {
			t.Fatalf("expected deterministic-only JWT signature check to allow benign 87.5%%-printable fixture")
		}
		benignJWT := test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, benignSig)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", http.Header{
			"Content-Type":  []string{"application/json"},
			"Authorization": []string{"Bearer " + benignJWT},
		}, cleanChat, http.StatusOK, 1)

		awsRaw := []byte(strings.Join([]string{"AKIA00", "00TEST", "FAKE99", "99abcd", "M3n4"}, "\x80"))
		awsJWT := test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, base64.RawURLEncoding.EncodeToString(awsRaw))
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", http.Header{
			"Content-Type":  []string{"application/json"},
			"Authorization": []string{"Bearer " + awsJWT},
		}, cleanChat, http.StatusForbidden, 0, awsKey)

		ssnRaw := []byte(strings.Join([]string{"123-45", "-6789 ", "G7h8I9", "j0K1l2", "M3n4"}, "\x80"))
		ssnJWT := test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, base64.RawURLEncoding.EncodeToString(ssnRaw))
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", http.Header{
			"Content-Type":  []string{"application/json"},
			"Authorization": []string{"Bearer " + ssnJWT},
		}, cleanChat, http.StatusForbidden, 0, ssn)
	})

	// 5. Exact seed-3366 Bearer sk-proj- repro + 100/100 random keys across
	// 32B/48B/64B/256B + 300/300 random JWT signatures all pass 200 OK, while
	// deliberate NUL-heavy/control-heavy binary inside sk-proj- stays 403.
	t.Run("random_sk_proj_and_jwt_sigs_zero_false_positives", func(t *testing.T) {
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

		checkBearer := func(desc, bearerVal string, want int) {
			t.Helper()
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(cleanChat))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+bearerVal)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("%s: got HTTP %d, want %d (token=%q, body=%s)", desc, rec.Code, want, bearerVal, rec.Body.String())
			}
		}

		// Exact seed-3366 40000-byte final-48B repro
		seedRng := rand.New(rand.NewSource(3366))
		seedBuf := make([]byte, 40000)
		_, _ = seedRng.Read(seedBuf)
		seedKey := "sk-proj-" + base64.RawURLEncoding.EncodeToString(seedBuf[len(seedBuf)-48:])
		checkBearer("seed_3366_exact_48b", seedKey, http.StatusOK)

		// 100/100 synthetic sk-proj- keys for each of 32B, 48B, 64B, 256B
		keyRng := rand.New(rand.NewSource(336601))
		for _, sz := range []int{32, 48, 64, 256} {
			for i := range 100 {
				buf := make([]byte, sz)
				_, _ = keyRng.Read(buf)
				key := "sk-proj-" + base64.RawURLEncoding.EncodeToString(buf)
				checkBearer(fmt.Sprintf("sk_proj_%db_%03d", sz, i), key, http.StatusOK)
			}
		}

		// 300/300 random JWT signatures (100x 32B, 100x 64B, 100x 256B)
		jwtRng := rand.New(rand.NewSource(336602))
		for _, sz := range []int{32, 64, 256} {
			for i := range 100 {
				buf := make([]byte, sz)
				_, _ = jwtRng.Read(buf)
				sig := base64.RawURLEncoding.EncodeToString(buf)
				tok := test3290BuildJWTWithSig(`{"sub":"user-123","iss":"auth.example"}`, sig)
				checkBearer(fmt.Sprintf("jwt_sig_%db_%03d", sz, i), tok, http.StatusOK)
			}
		}

		// Deliberate NUL-heavy and dense-control binary inside sk-proj- still fails closed 403
		nulHeavy := "sk-proj-" + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x00, 0xff, 0xfe}, 16))
		checkBearer("sk_proj_nul_heavy_binary", nulHeavy, http.StatusForbidden)
		ctrlDense := "sk-proj-" + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x00, 0x01, 0x02, 0x03}, 8))
		checkBearer("sk_proj_dense_ctrl_binary", ctrlDense, http.StatusForbidden)
	})
}

func TestAirlockIssue3366SpaceSplitBase64AllocationBudget(t *testing.T) {
	// Intentionally non-parallel: testing.AllocsPerRun measures process-wide
	// runtime.MemStats across goroutines and requires exclusive execution.
	prose20k := strings.Repeat("Can you put the red pen in our bag\n", 20000)
	aovz64x80 := strings.Repeat(strings.Repeat("Aovz ", 80)+"\n", 64)

	t.Run("prose_20000_lines_o1_allocs", func(t *testing.T) {
		trustedHits := 0
		var slotCount int
		trusted := func(opaqueTokenKind, string) bool {
			trustedHits++
			return false
		}
		allocs := testing.AllocsPerRun(5, func() {
			var slots []textSlot
			appendSpaceSplitBase64Slots3366(prose20k, 0, trusted, &slots)
			slotCount = len(slots)
		})
		t.Logf("prose_20000_lines: allocs/run=%.1f trustedHits=%d slots=%d", allocs, trustedHits, slotCount)
		if trustedHits != 0 || slotCount != 0 {
			t.Fatalf("prose_20000_lines: unexpected trustedHits=%d slotCount=%d", trustedHits, slotCount)
		}
		if allocs > 5 {
			t.Fatalf("prose_20000_lines: got %.1f allocs/run, want <= 5 (O(1) scratch reuse)", allocs)
		}
	})

	t.Run("qualifying_64x80_aovz_single_decode_allocs", func(t *testing.T) {
		trustedHits := 0
		trusted := func(opaqueTokenKind, string) bool {
			trustedHits++
			return false
		}
		allocs := testing.AllocsPerRun(5, func() {
			trustedHits = 0
			var slots []textSlot
			appendSpaceSplitBase64Slots3366(aovz64x80, 0, trusted, &slots)
		})
		t.Logf("qualifying_64x80_aovz: allocs/run=%.1f trustedHits=%d", allocs, trustedHits)
		if trustedHits != 64 {
			t.Fatalf("qualifying_64x80_aovz: got trustedHits=%d, want 64", trustedHits)
		}
		if allocs > 140 {
			t.Fatalf("qualifying_64x80_aovz: got %.1f allocs/run, want <= 140 (single decode)", allocs)
		}

		// End-to-end Strict Airlock request still fails closed with HTTP 403.
		hdr := http.Header{"Content-Type": []string{"application/json"}}
		raw, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": aovz64x80}))
		if err != nil {
			t.Fatalf("encodeCanonicalJSON: %v", err)
		}
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0)
	})
}

func BenchmarkAirlockIssue3366SpaceSplitBase64Allocations(b *testing.B) {
	prose20k := strings.Repeat("Can you put the red pen in our bag\n", 20000)
	aovz64x80 := strings.Repeat(strings.Repeat("Aovz ", 80)+"\n", 64)

	b.Run("prose_20000_lines", func(b *testing.B) {
		trusted := func(opaqueTokenKind, string) bool { return false }
		b.ReportAllocs()
		b.ResetTimer()
		for range b.N {
			var slots []textSlot
			appendSpaceSplitBase64Slots3366(prose20k, 0, trusted, &slots)
		}
	})

	b.Run("qualifying_64x80_aovz", func(b *testing.B) {
		trusted := func(opaqueTokenKind, string) bool { return false }
		b.ReportAllocs()
		b.ResetTimer()
		for range b.N {
			var slots []textSlot
			appendSpaceSplitBase64Slots3366(aovz64x80, 0, trusted, &slots)
		}
	})
}
