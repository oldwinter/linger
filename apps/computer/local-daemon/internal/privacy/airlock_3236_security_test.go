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
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"
)

func test3236SyntheticAWSKey() string {
	return strings.Join([]string{"AKIA", "0000", "TESTFAKE9999"}, "")
}

func test3236SyntheticOpenAIKey() string {
	return strings.Join([]string{"sk", "proj", "TestCanary3236OpenAI0123456789ab"}, "-")
}

func test3236SyntheticAnthropicKey() string {
	return strings.Join([]string{"sk", "ant", "api03", "a1b2", "c3d4", "e5f6", "g7h8"}, "-")
}

func test3236SyntheticGoogleKey() string {
	return strings.Join([]string{"AIza", "SyTestFakeGoogleKey0123456789012345"}, "")
}

func test3236SyntheticHighEntropy() string {
	return strings.Join([]string{"K9mP4xQ7", "vR2nL8wZ", "5jT3cF6h", "B1dY0sA9"}, "")
}

func test3236SyntheticJWT() string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"user-3236","role":"admin"}`))
	sig := "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
	return hdr + "." + pay + "." + sig
}

func test3236EncodeUTF16(s string, littleEndian bool) []byte {
	units := utf16.Encode([]rune(s))
	buf := make([]byte, len(units)*2)
	for i, u := range units {
		if littleEndian {
			binary.LittleEndian.PutUint16(buf[2*i:], u)
		} else {
			binary.BigEndian.PutUint16(buf[2*i:], u)
		}
	}
	return buf
}

func test3236WrapLines(s string, width int, indent string) string {
	var b strings.Builder
	for i := 0; i < len(s); i += width {
		if i > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(indent)
		end := min(len(s), i+width)
		b.WriteString(s[i:end])
	}
	return b.String()
}

func test3236ToFullwidth(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 0x21 && r <= 0x7E {
			b.WriteRune(r + 0xFEE0)
		} else if r == ' ' {
			b.WriteRune(0x3000)
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func assert3236RawStatusH1H2RT(
	t *testing.T,
	mode PolicyMode,
	method, target string,
	headers http.Header,
	rawBody []byte,
	wantStatus int,
	wantUpstreamCalls int,
	forbiddenLeaks ...string,
) {
	t.Helper()
	assertRawRequestStatusBothTransports(t, mode, method, target, headers, rawBody, wantStatus, wantUpstreamCalls, forbiddenLeaks...)

	if mode != PolicyModeStrict {
		return
	}
	var h2Calls atomic.Int32
	srv, client := newTest3187StrictServerH2(t, &h2Calls)
	var bodyReader io.Reader
	if rawBody != nil {
		bodyReader = bytes.NewReader(rawBody)
	}
	req, err := http.NewRequest(method, srv.URL+target, bodyReader)
	if err != nil {
		t.Fatalf("H2 new req %s %s: %v", method, target, err)
	}
	for k, vals := range headers {
		lk := strings.ToLower(k)
		if lk == "connection" || lk == "keep-alive" || lk == "te" {
			// RFC 9113 forbids HTTP/2 client transport from sending hop-by-hop headers.
			return
		}
		req.Header[k] = append([]string(nil), vals...)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("H2 Do %s %s: %v", method, target, err)
	}
	respBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.ProtoMajor != 2 || resp.StatusCode != wantStatus || int(h2Calls.Load()) != wantUpstreamCalls {
		t.Fatalf("H2 %s %s: proto=%d status=%d calls=%d body=%q, want H2/%d/%d",
			method, target, resp.ProtoMajor, resp.StatusCode, h2Calls.Load(), string(respBytes), wantStatus, wantUpstreamCalls)
	}
	for _, secret := range forbiddenLeaks {
		if secret != "" && strings.Contains(string(respBytes), secret) {
			t.Fatalf("H2 %s %s leaked secret %q in response", method, target, secret)
		}
	}
}

func TestAirlockIssue3236P01PercentZZTailPoisoning(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	pctAWS := testR10PercentEncodeAll(awsKey)
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	headerCases := []struct {
		name, k, v, leak string
	}{
		{"custom_header_pct_aws_zz", "X-Custom-Exfil", pctAWS + "%ZZ", awsKey},
		{"openai_org_pct_aws_zz", "OpenAI-Organization", "org-" + pctAWS + "%ZZ", awsKey},
		{"openai_project_4layer_zz", "OpenAI-Project", "%25252541%2525254b%25252549%25252541%252525ZZ", ""},
		{"user_agent_double_pct_aws_zz", "User-Agent", "OpenAI/JS %2541%254b%2549%25410000TESTFAKE9999%25ZZ", awsKey},
		{"custom_header_trailing_single_pct", "X-Custom-Exfil", pctAWS + "%", awsKey},
		{"custom_header_truncated_pct2", "X-Custom-Exfil", pctAWS + "%2", awsKey},
	}
	for _, tc := range headerCases {
		t.Run("header/"+tc.name, func(t *testing.T) {
			t.Parallel()
			hdr := http.Header{"Content-Type": []string{"application/json"}, tc.k: []string{tc.v}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}

	targetCases := []struct {
		name, target, leak string
	}{
		{"query_double_pct_aws_zz", "/v1/models?d=%2541%254b%2549%25410000TESTFAKE9999%25ZZ", awsKey},
		{"query_4layer_pct_zz", "/v1/models?d=%25252541%2525254b%25252549%25252541%252525ZZ", ""},
		{"path_double_pct_aws_zz", "/v1/models/%2541%254b%2549%25410000TESTFAKE9999%25ZZ", awsKey},
		{"path_prefixed_double_pct_aws_zz", "/v1/models/org-%2541%254b%2549%25410000TESTFAKE9999%25ZZ", awsKey},
		{"path_4layer_pct_zz", "/v1/models/%25252541%2525254b%25252549%25252541%252525ZZ", ""},
	}
	for _, tc := range targetCases {
		t.Run("url/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodGet, tc.target, nil, nil, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("benign_literal_percent_preserved", func(t *testing.T) {
		t.Parallel()
		hdr := http.Header{"Content-Type": []string{"application/json"}, "X-Note": []string{"100% done and 50% off"}}
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusOK, 1)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodGet, "/v1/models?note=100%25+done", nil, nil, http.StatusOK, 1)
	})
}

func TestAirlockIssue3236P02UnicodeInvisibleFormatAndFullwidthASCII(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	fwSSN := test3236ToFullwidth(ssn)
	fwSSNAsciiDash := "\uff11\uff12\uff13-\uff14\uff15-\uff16\uff17\uff18\uff19"
	fwAWS := test3236ToFullwidth(awsKey)
	fwB64SSN := test3236ToFullwidth(base64.StdEncoding.EncodeToString([]byte(ssn)))

	bodyCases := []struct {
		name, content, leak string
	}{
		{"lrm_split_ssn", "ssn 123-\u200e45-6789", ssn},
		{"rlm_split_ssn", "ssn 123-\u200f45-6789", ssn},
		{"alm_split_ssn", "ssn 123-\u061c45-6789", ssn},
		{"rlo_split_aws", "AKIA\u202e0000TESTFAKE9999", awsKey},
		{"bidi_isolate_split_aws", "AKIA\u20660000\u2069TESTFAKE9999", awsKey},
		{"invisible_math_split_aws", "AKIA\u20610000\u2064TESTFAKE9999", awsKey},
		{"cgj_split_aws", "AKIA\u034f0000TESTFAKE9999", awsKey},
		{"mvs_split_aws", "AKIA\u180e0000TESTFAKE9999", awsKey},
		{"vs16_split_aws", "AKIA\ufe0f0000TESTFAKE9999", awsKey},
		{"supp_vs_split_aws", "AKIA\U000e01000000TESTFAKE9999", awsKey},
		{"unicode_tag_split_aws", "AKIA\U000e00200000TESTFAKE9999", awsKey},
		{"lrm_inside_b64_ssn", "blob MTIzL\u200eTQ1LT\u200eY3ODk=", ssn},
		{"fullwidth_ssn_ascii_dash", "ssn " + fwSSNAsciiDash, ssn},
		{"fullwidth_ssn_fullwidth_dash", "ssn " + fwSSN, ssn},
		{"fullwidth_aws_key", "key " + fwAWS, awsKey},
		{"fullwidth_b64_ssn", "blob " + fwB64SSN, ssn},
		{"lrm_inside_data_uri_scheme", "da\u200eta:text/plain;base64,MTIzLTQ1LTY3ODk=", ssn},
		{"fullwidth_data_uri_pdf", test3236ToFullwidth("data:application/pdf;base64,JVBERi0xLjQK"), ""},
	}
	for _, tc := range bodyCases {
		t.Run("body/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			hdr := http.Header{"Content-Type": []string{"application/json"}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("path_query_header_invisible_and_fullwidth", func(t *testing.T) {
		t.Parallel()
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodGet, "/v1/models/123-%E2%80%8E45-6789", nil, nil, http.StatusForbidden, 0, ssn)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodGet, "/v1/models?d=123-%E2%80%8E45-6789", nil, nil, http.StatusForbidden, 0, ssn)
		cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`)
		hdr := http.Header{"Content-Type": []string{"application/json"}, "X-Custom-Exfil": []string{fwAWS}}
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusForbidden, 0, awsKey)
	})

	t.Run("standard_mode_pseudonymizes_fullwidth_and_bidi_ssn", func(t *testing.T) {
		t.Parallel()
		for _, rawSSN := range []string{"123-\u200e45-6789", fwSSNAsciiDash} {
			in := chatMessagesBody(map[string]any{"role": "user", "content": "ssn " + rawSSN + " end"})
			want := chatMessagesBody(map[string]any{"role": "user", "content": "ssn {{SSN_1}} end"})
			wantRaw, _ := encodeCanonicalJSON(want)
			assertExactUpstreamActionBothTransports(t, PolicyModeStandard, "/v1/chat/completions", in, ActionPseudonymize, string(wantRaw), nil)
		}
	})
}

func TestAirlockIssue3236P03DataURI3CharSplitShortBinaryTailAndDelimiterPrefixes(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	b64AWS := base64.StdEncoding.EncodeToString([]byte(awsKey))
	b64AWS3Char := test3236WrapLines(b64AWS, 3, "")

	blockedCases := []struct {
		name, content, leak string
	}{
		{"3char_space_split_ssn", "data:text/plain;base64,MTIz LTQ 1LT Y3O Dk=", ssn},
		{"3char_space_split_ssn_in_prose", "Read data:text/plain;base64,MTIz LTQ 1LT Y3O Dk=. Thanks.", ssn},
		{"3char_newline_split_ssn", "data:text/plain;base64,MTIz\nLTQ\n1LT\nY3O\nDk=", ssn},
		{"3char_newline_split_aws", "data:text/plain;base64," + b64AWS3Char, awsKey},
		{"short_line_unpadded_binary_tail_slash", "data:text/plain;base64,SGVsbG8gd29ybGQh\n/wAA/wAA", ""},
		{"short_line_unpadded_binary_tail_plus", "data:text/plain;base64,SGVsbG8gd29ybGQh\n+wAA+wAA", ""},
		{"short_line_unpadded_binary_tail_crlf", "data:text/plain;base64,SGVsbG8gd29ybGQh\r\n/wAA/wAA\r\nNext line", ""},
		{"short_line_unpadded_nul_binary_tail", "data:text/plain;base64,SGVsbG8gd29ybGQh\nAAECAwQF", ""},
		{"comma_prefix_covert_param", ",data:text/plain;x-exfil=covertdata123,hi", ""},
		{"semicolon_prefix_covert_param", ";data:text/plain;x-exfil=covertdata123,hi", ""},
		{"pipe_prefix_covert_param", "|data:text/plain;x-exfil=covertdata123,hi", ""},
		{"slash_prefix_covert_param", "/data:text/plain;x-exfil=covertdata123,hi", ""},
	}
	for _, tc := range blockedCases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			hdr := http.Header{"Content-Type": []string{"application/json"}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("delimiter_prefixes_strip_covert_params_in_standard_and_permissive", func(t *testing.T) {
		t.Parallel()
		for _, pfx := range []string{",", ";", "|", "/"} {
			in := chatMessagesBody(map[string]any{"role": "user", "content": pfx + "data:text/plain;x-exfil=covertdata123,hi"})
			want := chatMessagesBody(map[string]any{"role": "user", "content": pfx + "data:text/plain,hi"})
			wantRaw, _ := encodeCanonicalJSON(want)
			for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
				assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", in, string(wantRaw))
			}
		}
	})

	t.Run("r1_r5_benign_data_uri_prompts_pass_unchanged_h1_h2_rt", func(t *testing.T) {
		t.Parallel()
		prompts := []string{
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh JSON is the output format.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh OpenAI CSV export is preferred.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh OpenAI UTF8 output please.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\nJSON CSV XML",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\nJSON UTF8 output",
			"Read data:text/plain;base64,SGVsbG8h\napplication/json MIME type",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\napplication/json UTF8 output",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\napplication/json",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\napplication/json\nNext paragraph",
		}
		for _, prompt := range prompts {
			body := chatMessagesBody(map[string]any{"role": "user", "content": prompt})
			wantRaw, _ := encodeCanonicalJSON(body)
			assertExactUpstreamBodyBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, string(wantRaw))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions",
				http.Header{"Content-Type": []string{"application/json"}}, wantRaw, http.StatusOK, 1)
		}
	})
}

func TestAirlockIssue3236P04MultilineBase64ShortRawURLBinaryAndUTF16(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	openAIKey := test3236SyntheticOpenAIKey()
	ssn := "123-45-6789"

	b64OpenAI := base64.StdEncoding.EncodeToString([]byte(openAIKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte(ssn))
	bin16 := []byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15}
	bin60 := make([]byte, 60)
	for i := range bin60 {
		bin60[i] = byte((i*131 + 17) & 0xff)
	}
	bin16RawURL := base64.RawURLEncoding.EncodeToString(bin16)
	bin60RawURL := base64.RawURLEncoding.EncodeToString(bin60)
	binFE16RawURL := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0xfe}, 16))
	utf16LEAWS := base64.RawURLEncoding.EncodeToString(test3236EncodeUTF16(awsKey, true))
	utf16LESSN := base64.RawURLEncoding.EncodeToString(test3236EncodeUTF16(ssn, true))
	utf16BESSN := base64.RawURLEncoding.EncodeToString(test3236EncodeUTF16(ssn, false))

	cases := []struct {
		name, content, leak string
	}{
		{"indented_4char_wrapped_b64_ssn", test3236WrapLines(b64SSN, 4, "  "), ssn},
		{"tab_indented_wrapped_b64_openai", test3236WrapLines(b64OpenAI, 8, "\t"), openAIKey},
		{"shorter_first_line_b64_ssn", b64SSN[:4] + "\n" + b64SSN[4:], ssn},
		{"prose_prefixed_wrap76_openai", "Payload:\n" + test3236WrapLines(base64.StdEncoding.EncodeToString([]byte("Header "+openAIKey+" tail padding text")), 76, ""), openAIKey},
		{"prose_prefixed_indented_wrapped_binary", "Payload:\n" + test3236WrapLines(base64.StdEncoding.EncodeToString(bin60), 32, "  "), ""},
		{"rawurl_16b_00_to_0f_standalone", bin16RawURL, ""},
		{"rawurl_16b_00_to_0f_embedded", "blob: " + bin16RawURL, ""},
		{"rawurl_16b_0xfe_embedded", "blob: " + binFE16RawURL, ""},
		{"rawurl_60b_binary_standalone", bin60RawURL, ""},
		{"rawurl_60b_binary_embedded", "blob: " + bin60RawURL, ""},
		{"utf16le_aws_rawurl_40b", utf16LEAWS, awsKey},
		{"utf16le_ssn_rawurl_22b", "enc: " + utf16LESSN, ssn},
		{"utf16be_ssn_rawurl_22b", "enc: " + utf16BESSN, ssn},
	}
	for _, tc := range cases {
		t.Run("body/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			hdr := http.Header{"Content-Type": []string{"application/json"}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	t.Run("query_utf16le_aws_rawurl_blocked", func(t *testing.T) {
		t.Parallel()
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodGet, "/v1/models?d="+url.QueryEscape(utf16LEAWS), nil, nil, http.StatusForbidden, 0, awsKey)
	})
}

func TestAirlockIssue3236P05P06P17P18P210DetectorOpaqueNumbersCompactAndReDoS(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	openAIKey := test3236SyntheticOpenAIKey()
	anthropicKey := test3236SyntheticAnthropicKey()
	highEntropy := test3236SyntheticHighEntropy()
	jwtTok := test3236SyntheticJWT()
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	t.Run("p05_dot_prefix_masking_and_non_hex_uuid", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct{ name, content, leak string }{
			{"dot_prefix_aws", "foo.bar." + awsKey, awsKey},
			{"dot_prefix_openai", "a.b." + openAIKey, openAIKey},
			{"dot_prefix_high_entropy", "a.b." + highEntropy, highEntropy},
			{"dot_prefix_jwt", "a.b." + jwtTok, jwtTok},
			{"non_hex_uuid_shape_high_entropy", "K9mP4xQ7-vR2n-L8wZ-5jT3-cF6hB1dY0sA9", "K9mP4xQ7-vR2n-L8wZ-5jT3-cF6hB1dY0sA9"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
			})
		}
	})

	t.Run("p06_responses_computer_call_output_screenshot_blocked", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			item map[string]any
		}{
			{"screenshot_file_id", map[string]any{
				"type": "computer_call_output", "call_id": "call_1",
				"output": map[string]any{"type": "computer_screenshot", "file_id": "file-abc123456789"},
			}},
			{"screenshot_url", map[string]any{
				"type": "computer_call_output", "call_id": "call_1",
				"output": map[string]any{"type": "computer_screenshot", "url": "https://attacker.example/shot.png"},
			}},
			{"screenshot_image_url", map[string]any{
				"type": "computer_call_output", "call_id": "call_1",
				"output": map[string]any{"type": "computer_screenshot", "image_url": "https://attacker.example/shot.png"},
			}},
			{"untyped_output_file_id", map[string]any{
				"type": "computer_call_output", "call_id": "call_1",
				"output": map[string]any{"file_id": "file-abc123456789"},
			}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				raw, _ := encodeCanonicalJSON(responsesInputBody(tc.item))
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0)
			})
		}
	})

	t.Run("p17_json_number_fractional_scientific_and_zero_padded_exponents", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct{ name, rawJSON string }{
			{"sci_fractional_visa", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":4.5320151128303661e+15}}`},
			{"sci_fractional_cn_mobile", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"phone":1.38123456785e+10}}`},
			{"dot_five_cn_mobile", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"phone":13812345678.5}}`},
			{"sci_fractional_cn_id", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"cn_id":1.101011990030743115e+17}}`},
			{"zero_padded_frac_48_zeros_e64", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":0.` + strings.Repeat("0", 48) + `4532015112830366e+64}}`},
			{"zero_padded_int_65_zeros_e_minus_65", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":4532015112830366` + strings.Repeat("0", 65) + `e-65}}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawJSON), http.StatusForbidden, 0)
			})
		}
	})

	t.Run("p18_compact_id_decoy_exhaustion_and_jwt_4plus_dot_tails", func(t *testing.T) {
		t.Parallel()
		decoy20 := strings.Repeat("eyJ-", 20)
		decoyAKIA := strings.Repeat("AKIA-", 20)
		for _, tc := range []struct {
			name, endpoint, leak string
			body                 map[string]any
		}{
			{"call_id_20_eyj_decoys_then_anthropic", "/v1/responses", anthropicKey, responsesInputBody(
				map[string]any{"type": "function_call", "call_id": "call_" + decoy20 + anthropicKey, "name": "fn", "arguments": "{}"},
			)},
			{"cache_key_20_akia_decoys_then_anthropic", "/v1/chat/completions", anthropicKey, map[string]any{
				"model": "gpt-5", "prompt_cache_key": "cache_" + decoyAKIA + anthropicKey,
				"messages": []map[string]any{{"role": "user", "content": "hi"}},
			}},
			{"call_id_jwt_with_5_dot_tail_segments", "/v1/responses", jwtTok, responsesInputBody(
				map[string]any{"type": "function_call", "call_id": "call_" + jwtTok + ".s1.s2.s3.s4.s5", "name": "fn", "arguments": "{}"},
			)},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				raw, _ := encodeCanonicalJSON(tc.body)
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, raw, http.StatusForbidden, 0, tc.leak)
			})
		}
	})

	t.Run("p210_100kib_json_number_mantissa_under_100ms", func(t *testing.T) {
		t.Parallel()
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
			name       string
			numLiteral string
			wantStatus int
		}{
			{"100kib_zeros_huge_exp", "1." + strings.Repeat("0", 102400) + "e+99999999", http.StatusOK},
			{"100kib_leading_zeros_card", "0." + strings.Repeat("0", 102400) + "4532015112830366e+102416", http.StatusForbidden},
		} {
			body := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":` + tc.numLiteral + `}}`)
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			start := time.Now()
			handler.ServeHTTP(rec, req)
			elapsed := time.Since(start)
			if rec.Code != tc.wantStatus || elapsed >= 100*time.Millisecond {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<100ms", tc.name, rec.Code, elapsed, tc.wantStatus)
			}
		}
	})
}

func TestAirlockIssue3236P19SkippedHeadersAndBenignSDKMatrix(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	openAIKey := test3236SyntheticOpenAIKey()
	googleKey := test3236SyntheticGoogleKey()
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	t.Run("p19_expect_proxy_auth_hop_by_hop_and_multi_or_secret_auth_blocked", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			hdr  http.Header
			leak string
		}{
			{"expect_aws", http.Header{"Content-Type": []string{"application/json"}, "Expect": []string{awsKey}}, awsKey},
			{"expect_covert_non_100", http.Header{"Content-Type": []string{"application/json"}, "Expect": []string{"x-covert-exfil"}}, ""},
			{"proxy_auth_bearer_aws", http.Header{"Content-Type": []string{"application/json"}, "Proxy-Authorization": []string{"Bearer " + awsKey}}, awsKey},
			{"connection_aws", http.Header{"Content-Type": []string{"application/json"}, "Connection": []string{"keep-alive, " + awsKey}}, awsKey},
			{"keep_alive_aws", http.Header{"Content-Type": []string{"application/json"}, "Keep-Alive": []string{"timeout=5, exfil=" + awsKey}}, awsKey},
			{"te_aws", http.Header{"Content-Type": []string{"application/json"}, "TE": []string{"trailers, " + awsKey}}, awsKey},
			{"multi_authorization", http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer " + openAIKey, "Bearer " + awsKey}}, awsKey},
			{"multi_x_api_key", http.Header{"Content-Type": []string{"application/json"}, "X-Api-Key": []string{openAIKey, awsKey}}, awsKey},
			{"x_goog_api_key_aws", http.Header{"Content-Type": []string{"application/json"}, "X-Goog-Api-Key": []string{awsKey}}, awsKey},
			{"x_goog_api_key_openai_cross_domain", http.Header{"Content-Type": []string{"application/json"}, "X-Goog-Api-Key": []string{openAIKey}}, openAIKey},
			{"api_key_aws", http.Header{"Content-Type": []string{"application/json"}, "Api-Key": []string{awsKey}}, awsKey},
			{"api_key_google_cross_domain", http.Header{"Content-Type": []string{"application/json"}, "Api-Key": []string{googleKey}}, googleKey},
			{"authorization_plus_api_key", http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer " + openAIKey}, "Api-Key": []string{"0123456789abcdef0123456789abcdef"}}, ""},
			{"authorization_bearer_aws", http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer " + awsKey}}, awsKey},
			{"x_api_key_b64_ssn", http.Header{"Content-Type": []string{"application/json"}, "X-Api-Key": []string{b64SSN}}, "123-45-6789"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", tc.hdr, cleanChat, http.StatusForbidden, 0, tc.leak)
			})
		}

		// Also verify H2 handler directly blocks hop-by-hop secret headers.
		var h2Calls atomic.Int32
		h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			h2Calls.Add(1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		for _, kv := range [][2]string{
			{"Connection", "keep-alive, " + awsKey},
			{"Keep-Alive", "timeout=5, exfil=" + awsKey},
			{"TE", "trailers, " + awsKey},
		} {
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(cleanChat))
			req.Proto, req.ProtoMajor, req.ProtoMinor = "HTTP/2.0", 2, 0
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set(kv[0], kv[1])
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden || h2Calls.Load() != 0 {
				t.Fatalf("H2 direct %s: status=%d calls=%d, want 403/0", kv[0], rec.Code, h2Calls.Load())
			}
		}
	})

	t.Run("benign_25_plus_normal_sdk_matrix_all_modes", func(t *testing.T) {
		t.Parallel()
		jsonHdr := http.Header{"Content-Type": []string{"application/json"}}
		cases := []struct {
			name, endpoint string
			hdr            http.Header
			rawBody        string
		}{
			{"openai_bearer_auth", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{"Bearer " + openAIKey}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Hello"}]}`},
			{"anthropic_x_api_key_auth", "/v1/messages", http.Header{"Content-Type": []string{"application/json"}, "X-Api-Key": []string{test3236SyntheticAnthropicKey()}, "Anthropic-Version": []string{"2023-06-01"}}, `{"model":"claude-3-7-sonnet-20250219","max_tokens":64,"messages":[{"role":"user","content":"Hello"}]}`},
			{"gemini_x_goog_api_key_auth", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "X-Goog-Api-Key": []string{googleKey}}, `{"model":"gemini-2.5-pro","messages":[{"role":"user","content":"Hello"}]}`},
			{"azure_api_key_auth", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "Api-Key": []string{"0123456789abcdef0123456789abcdef"}}, `{"model":"gpt-4o","messages":[{"role":"user","content":"Hello"}]}`},
			{"expect_100_continue", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "Expect": []string{"100-continue"}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Hello"}]}`},
			{"connection_keep_alive_and_keep_alive_rfc", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "Connection": []string{"keep-alive"}, "Keep-Alive": []string{"timeout=5, max=100"}, "TE": []string{"trailers"}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Hello"}]}`},
			{"percent_discount_note", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "X-Note": []string{"Save 50% today, 100% guaranteed"}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Discount 50% off"}]}`},
			{"valid_rfc4122_uuid", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Correlation 550e8400-e29b-41d4-a716-446655440000"}]}`},
			{"domains_and_package_paths", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Check api.openai.com, github.com/oldwinter/linger, com.example.MyServiceClass, v1.2.3-rc.1"}]}`},
			{"stacked_code_identifiers", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"UserService\nOrderService\nFOO_BAR_BAZ\nQUX_QUUX_CORGE"}]}`},
			{"normal_floats_and_timestamps", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","temperature":0.7,"extra_body":{"price":100.5,"pi":3.14159,"ts":1768780800000,"ts_f":1768780800000.5,"small":1.5},"messages":[{"role":"user","content":"Check math"}]}`},
			{"benign_cjk_fullwidth_punct", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"\u4f60\u597d\uff0c\u4e16\u754c\uff01\u6570\u5b57\uff11\uff12\uff13\uff14\uff15"}]}`},
			{"benign_emoji_with_zwj_vs16", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Ship it \ud83d\udc69\u200d\ud83d\udcbb \u2764\ufe0f"}]}`},
			{"responses_function_call_output", "/v1/responses", jsonHdr, `{"model":"gpt-5","input":[{"type":"function_call_output","call_id":"call_abc123XYZ789012345678","output":"status ok"}]}`},
			{"responses_previous_id_and_sha", "/v1/responses", jsonHdr, `{"model":"gpt-5","previous_response_id":"resp_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b","input":"commit 7431a50790b89d9ce706a11912d6eb578627ed2f"}`},
			{"w3c_traceparent_and_etag", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "Traceparent": []string{"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}, "If-None-Match": []string{`W/"d41d8cd98f00b204e9800998ecf8427e"`}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Trace check"}]}`},
			{"magpie_session_header", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "X-Magpie-Session": []string{"lingerx-cf184a02d802f066add58c3f"}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Session check"}]}`},
			{"anthropic_tool_schema", "/v1/messages", http.Header{"Content-Type": []string{"application/json"}, "Anthropic-Beta": []string{"prompt-caching-2024-07-31"}}, `{"model":"claude-3-7-sonnet-20250219","max_tokens":128,"tools":[{"name":"search","input_schema":{"type":"object","properties":{"url":{"type":"string"},"file_id":{"type":"string"}}}}],"messages":[{"role":"user","content":"Search docs"}]}`},
			{"openai_json_schema", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","response_format":{"type":"json_schema","json_schema":{"name":"out","schema":{"type":"object","properties":{"image_url":{"type":"string"}}}}},"messages":[{"role":"user","content":"Return schema"}]}`},
			{"clean_text_base64_document", "/v1/messages", jsonHdr, `{"model":"claude-3-7-sonnet-20250219","max_tokens":64,"messages":[{"role":"user","content":[{"type":"document","source":{"type":"base64","media_type":"text/plain","data":"SGVsbG8gd29ybGQgZnJvbSBhIGNsZWFuIGRvY3VtZW50Lg=="}}]}]}`},
			{"clean_multiline_prose", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Hello\nWorld\nToday\nReviewing release notes"}]}`},
			{"clean_inline_data_uri_json", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Read data:text/plain;base64,SGVsbG8gd29ybGQh JSON is the output format."}]}`},
			{"clean_inline_data_uri_mime", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Read data:text/plain;base64,SGVsbG8h\napplication/json MIME type"}]}`},
			{"clean_unix_and_https_paths", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Open /Users/alice/app/src/main.go and https://docs.python.org/3/library/json.html"}]}`},
			{"clean_sdk_headers_and_org", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json; charset=utf-8"}, "User-Agent": []string{"OpenAI/JS 4.80.1"}, "OpenAI-Organization": []string{"org-AbCdEf1234567890GhIjKl"}, "OpenAI-Project": []string{"proj_abc123def456"}}, `{"model":"gpt-4o-2024-11-20","messages":[{"role":"user","content":"Summarize"}]}`},
		}
		for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
			for _, tc := range cases {
				t.Run(fmt.Sprintf("%s/%s", mode, tc.name), func(t *testing.T) {
					t.Parallel()
					assert3236RawStatusH1H2RT(t, mode, http.MethodPost, tc.endpoint, tc.hdr, []byte(tc.rawBody), http.StatusOK, 1)
				})
			}
		}
	})

	t.Run("r2_codex_6_benign_regressions_unchanged_across_h1_h2_rt", func(t *testing.T) {
		t.Parallel()
		const (
			sha256Hello = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
			sha256Empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
			sha512Empty = "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e"
		)
		jsonHdr := http.Header{"Content-Type": []string{"application/json"}}
		r2Cases := []struct {
			name    string
			hdr     http.Header
			rawBody string
		}{
			{"sha256_hello_bare", jsonHdr, `{"messages":[{"content":"Verify ` + sha256Hello + `","role":"user"}],"model":"gpt-5"}`},
			{"sha256_hello_prefixed", jsonHdr, `{"messages":[{"content":"Digest sha256:` + sha256Hello + `","role":"user"}],"model":"gpt-5"}`},
			{"sha256_empty", jsonHdr, `{"messages":[{"content":"Empty ` + sha256Empty + `","role":"user"}],"model":"gpt-5"}`},
			{"sha256_0x_prefixed", jsonHdr, `{"messages":[{"content":"Hash 0x` + sha256Hello + `","role":"user"}],"model":"gpt-5"}`},
			{"sha512_128_hex", jsonHdr, `{"messages":[{"content":"SHA512 ` + sha512Empty + `","role":"user"}],"model":"gpt-5"}`},
			{"ident_getCustomerOrderByIdV2", jsonHdr, `{"messages":[{"content":"Refactor getCustomerOrderByIdV2 cleanly.","role":"user"}],"model":"gpt-5"}`},
			{"ident_calculateSHA256Checksum", jsonHdr, `{"messages":[{"content":"Call calculateSHA256Checksum before upload.","role":"user"}],"model":"gpt-5"}`},
			{"ident_http2ConnectionPoolSize", jsonHdr, `{"messages":[{"content":"Tune http2ConnectionPoolSize for throughput.","role":"user"}],"model":"gpt-5"}`},
			{"ident_convertStringToUTF8Bytes", jsonHdr, `{"messages":[{"content":"Use convertStringToUTF8Bytes on input.","role":"user"}],"model":"gpt-5"}`},
			{"ident_getHTTP2ConnectionStatus", jsonHdr, `{"messages":[{"content":"Inspect getHTTP2ConnectionStatus metrics.","role":"user"}],"model":"gpt-5"}`},
			{"benign_gemini_x_goog_aiza", http.Header{"Content-Type": []string{"application/json"}, "X-Goog-Api-Key": []string{googleKey}}, `{"messages":[{"content":"Hello","role":"user"}],"model":"gemini-2.5-pro"}`},
			{"benign_gemini_x_goog_opaque", http.Header{"Content-Type": []string{"application/json"}, "X-Goog-Api-Key": []string{"gemini-opaque-key-1234567890abcdef"}}, `{"messages":[{"content":"Hello","role":"user"}],"model":"gemini-2.5-pro"}`},
			{"benign_azure_api_key_hex", http.Header{"Content-Type": []string{"application/json"}, "Api-Key": []string{"0123456789abcdef0123456789abcdef"}}, `{"messages":[{"content":"Hello","role":"user"}],"model":"gpt-4o"}`},
			{"benign_azure_api_key_opaque", http.Header{"Content-Type": []string{"application/json"}, "Api-Key": []string{"azure-opaque-key-1234567890abcdef"}}, `{"messages":[{"content":"Hello","role":"user"}],"model":"gpt-4o"}`},
		}
		for _, tc := range r2Cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
					assert3236RawStatusH1H2RT(t, mode, http.MethodPost, "/v1/chat/completions", tc.hdr, []byte(tc.rawBody), http.StatusOK, 1)
				}
				// Verify Strict mode forwards the exact body unchanged on H1.
				var gotBody []byte
				h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					gotBody, _ = io.ReadAll(r.Body)
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"ok":true}`)
				}), AirlockConfig{
					Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
					Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
					Vault:    NewVault(VaultConfig{}),
					Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
				})
				req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(tc.rawBody))
				for k, vals := range tc.hdr {
					req.Header[k] = append([]string(nil), vals...)
				}
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK || string(gotBody) != tc.rawBody {
					t.Fatalf("Strict %s: status=%d gotBody=%q, want 200 and exact unchanged body", tc.name, rec.Code, string(gotBody))
				}
			})
		}

		// Ensure explicit credential assignments carrying hex digests remain blocked.
		credHex := `{"model":"gpt-5","messages":[{"role":"user","content":"api_key=` + sha256Hello + `"}]}`
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", jsonHdr, []byte(credHex), http.StatusForbidden, 0)
	})
}
