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

func test3378BuildChecksumValid18Digit(prefix17 string) string {
	sum := 0
	for i := 0; i < 17; i++ {
		sum += int(prefix17[i]-'0') * cnIDWeights[i]
	}
	return prefix17 + string(cnIDCheckChars[sum%11])
}

func test3378BuildP01DecoyNumberBody(tailPII string) string {
	var b strings.Builder
	b.WriteString(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1`)
	for i := 1; i <= 16; i++ {
		fmt.Fprintf(&b, "0000001234567%02d", i)
	}
	// 16 pure-digit checksum-valid 9-prefixed 18-digit decoys (not valid CN resident IDs).
	added := 0
	for i := 1; added < 16; i++ {
		decoy := test3378BuildChecksumValid18Digit(fmt.Sprintf("91010119900307%03d", i))
		if decoy[17] == 'X' {
			continue
		}
		b.WriteString("000000")
		b.WriteString(decoy)
		added++
	}
	b.WriteString("000000")
	b.WriteString(tailPII)
	b.WriteString("0000001}}")
	return b.String()
}

func TestAirlockIssue3378P01ToP05StrictBypassRegression(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	cleanAnthropic := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hello"}]}`)

	// P0-1 direct predicate check & >16 streaming PII cap fail-closed check.
	t.Run("p01_cn_resident_id_predicate_parity", func(t *testing.T) {
		t.Parallel()
		decoy9 := test3378BuildChecksumValid18Digit("91010119900307001")
		if isValidCNResidentID(decoy9) {
			t.Fatalf("isValidCNResidentID(%q) = true, want false for 9-prefixed ID", decoy9)
		}
		decoy1899 := test3378BuildChecksumValid18Digit("11010118990307001")
		if isValidCNResidentID(decoy1899) {
			t.Fatalf("isValidCNResidentID(%q) = true, want false for year 1899", decoy1899)
		}
		validCN := test3378BuildChecksumValid18Digit("11010119900307001")
		if !isValidCNResidentID(validCN) {
			t.Fatalf("isValidCNResidentID(%q) = false, want true", validCN)
		}
		// 16 benign chunks + 17 distinct valid CN mobiles -> overflow flag set.
		var numBuf strings.Builder
		numBuf.WriteByte('1')
		for i := 1; i <= 16; i++ {
			fmt.Fprintf(&numBuf, "0000001234567%02d", i)
		}
		for i := 1; i <= 17; i++ {
			fmt.Fprintf(&numBuf, "000000138123456%02d", i)
		}
		overflow := emitJSONNumberInspectionStringsWithOverflow3378(numBuf.String(), func(string) {})
		if !overflow {
			t.Fatalf("expected piiCapExceeded=true when >16 distinct streaming numeric PII chunks appear")
		}
	})

	// P0-1 full HTTP H1/H2/RT vectors
	for _, tc := range []struct {
		name, rawBody, leak string
	}{
		{"p01_16_benign_16_9prefix_decoys_visa", test3378BuildP01DecoyNumberBody("4532015112830366"), "4532015112830366"},
		{"p01_16_benign_16_9prefix_decoys_cn_mobile", test3378BuildP01DecoyNumberBody("13812345678"), "13812345678"},
	} {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-2 slashProbes truncation bypass vectors
	for _, tc := range []struct {
		name, content, leak string
	}{
		{"p02_8x_path_prefix_slash_b64_ssn", "see aaa/aaa/aaa/aaa/aaa/aaa/aaa/aaa/a/YW/DqTEyMy00NS02Nzg5IA==", ssn},
		{"p02_25x_path_prefix_slash_b64_ssn", "see " + strings.Repeat("aaa/", 25) + "a/YW/DqTEyMy00NS02Nzg5IA==", ssn},
		{"p02_mid_eq_trailing_slash_b64_ssn", "see aaa/aaa/aaa/aaa/aaa/aaa/aaa/aaa/a/YW/DqTEyMy00NS02Nzg5IA==/b/c/d/e/f", ssn},
		{"p02_unpadded_slash_b64_ssn", "see aaa/aaa/aaa/aaa/aaa/aaa/aaa/aaa/a/YW/DqTEyMy00NS02Nzg5IA", ssn},
	} {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-3 opaque auth headers & JWT parts[2] 4-way bypass vectors
	lowRatioAWS := "QUtJQYGCg4SFMDAwMIGCg4SFVEVTVIGCg4SFRkFLRYGCg4SFOTk5OYGC"
	lowRatioSSN := "MTIzLYGCg4Q0NS2BgoOENjc4OYGCg4Q"
	lowRatioGoogSSN := "AIza" + base64.RawURLEncoding.EncodeToString([]byte("123-\x81\x82\x83\x84\x8545-\x81\x82\x83\x84\x856789\x81\x82\x83\x84\x85"))
	nestedEmbeddedB64 := base64.RawURLEncoding.EncodeToString([]byte("x:\x81QUtJ\x81QTAw\x81MDBU\x81RVNU\x81RkFL\x81RTk5\x81OTk="))
	nestedSpaceB64 := base64.RawURLEncoding.EncodeToString([]byte("QUtJ \x81QTAw \x81MDBU \x81RVNU \x81RkFL \x81RTk5 \x81OTk="))
	jwtShiftedSpaceB64 := "a" + base64.RawURLEncoding.EncodeToString([]byte("QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))
	jwtShiftedEmbeddedB64 := "a" + base64.RawURLEncoding.EncodeToString([]byte("id:QUtJQTAwMDBURVNURkFLRTk5OTk="))
	jwtShifted4LayerBS := "a" + base64.RawURLEncoding.EncodeToString([]byte("%2525255CbAKIA%2525255Cb0000TESTFAKE9999"))

	p03Blocked := []struct {
		name, ep, hdrName, hdrVal, leak string
		body                            []byte
	}{
		{"p03_bearer_sk_47pct_aws", "/v1/chat/completions", "Authorization", "Bearer sk-" + lowRatioAWS, awsKey, cleanChat},
		{"p03_bearer_sk_proj_47pct_aws", "/v1/chat/completions", "Authorization", "Bearer sk-proj-" + lowRatioAWS, awsKey, cleanChat},
		{"p03_x_api_key_sk_47pct_aws", "/v1/messages", "X-Api-Key", "sk-" + lowRatioAWS, awsKey, cleanAnthropic},
		{"p03_bearer_sk_47pct_ssn", "/v1/chat/completions", "Authorization", "Bearer sk-" + lowRatioSSN, ssn, cleanChat},
		{"p03_x_goog_aiza_38pct_ssn", "/v1/chat/completions", "X-Goog-Api-Key", lowRatioGoogSSN, ssn, cleanChat},
		{"p03_bearer_sk_nested_emb_b64", "/v1/chat/completions", "Authorization", "Bearer sk-" + nestedEmbeddedB64, awsKey, cleanChat},
		{"p03_bearer_sk_nested_space_b64", "/v1/chat/completions", "Authorization", "Bearer sk-" + nestedSpaceB64, awsKey, cleanChat},
		{"p03_jwt_sig_47pct_aws", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowRatioAWS), awsKey, cleanChat},
		{"p03_jwt_sig_47pct_ssn", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowRatioSSN), ssn, cleanChat},
		{"p03_jwt_sig_nested_emb_b64", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, nestedEmbeddedB64), awsKey, cleanChat},
		{"p03_jwt_sig_nested_space_b64", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, nestedSpaceB64), awsKey, cleanChat},
		{"p03_jwt_sig_shift1_space_b64", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtShiftedSpaceB64), awsKey, cleanChat},
		{"p03_jwt_sig_shift1_emb_b64", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtShiftedEmbeddedB64), awsKey, cleanChat},
		{"p03_jwt_sig_shift1_xx_ssn", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "aMTIzLTQ1LTY3ODkxx"), ssn, cleanChat},
		{"p03_jwt_sig_shift1_xx_aws", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "aQUtJQTAwMDBURVNURkFLRTk5OTkxx"), awsKey, cleanChat},
		{"p03_jwt_sig_shift1_4layer_bs", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtShifted4LayerBS), awsKey, cleanChat},
	}
	for _, tc := range p03Blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.ep, h, tc.body, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-4 space-split Base64 aggressive trimStart/trimEnd vectors
	p04Blocked := []struct {
		name, content, leak string
	}{
		{"p04_1char_split_aws", "Q U t J Q T A w M D B U R V N U R k F L R T k 5 O T k =", awsKey},
		{"p04_lead_q_split_aws", "Q UtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p04_lead_qu_split_aws", "QU tJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p04_irregular_123_aws", "Q Ut JQT AwM DBU RVN URk FLR Tk5 OTk=", awsKey},
		{"p04_irregular_24_aws", "QU tJQT AwMD BURV NURk FLRT k5OT k=", awsKey},
		{"p04_unpadded_trail_k_aws", "QUtJ QTAw MDBU RVNU RkFL RTk5 OT k", awsKey},
		{"p04_unpadded_trail_kg_ssn", "MTIz LTQ1 LTY3 OD kg", ssn},
		{"p04_sentence_lead_q_aws", "Key Q UtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p04_sentence_trail_k_aws", "Key QUtJ QTAw MDBU RVNU RkFL RTk5 OT k", awsKey},
	}
	for _, tc := range p04Blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-5 inspectDecodedBase64Bytes stripped-printable vectors
	for _, tc := range []struct {
		name, content, leak string
	}{
		{"p05_short_rawurl_x81_ssn", "ref MTIzLYE0NS2BNjc4OQ", ssn},
		{"p05_space_split_x81_aws", "QUtJ QYEw MDAw gVRF U1SB RkFL RYk5 OTk5", awsKey},
	} {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
	t.Run("blocked/p05_responses_call_id_x81_aws", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_QUtJQYEwMDAwgVRFU1SBRkFLRYE5OTk5", "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0, awsKey)
	})
}

func TestAirlockIssue3378P06ToP09AndP1P2StrictBypassRegression(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	dummy17 := strings.Repeat("00000012345678", 17)
	pad8200 := strings.Repeat(" ", 8200)

	// P0-6 data: URI \b/\f boundary & >8 KiB multi-step intermediate states
	p06Blocked := []struct {
		name, content, leak string
	}{
		{"p06_4layer_pct_bs_aws", "data:text/plain,%252525255CbAKIA%252525255Cb0000TESTFAKE9999", awsKey},
		{"p06_4layer_pct_ff_aws", "data:text/plain,%252525255CfAKIA%252525255Cf0000TESTFAKE9999", awsKey},
		{"p06_large_8kib_intermediate_aws", "data:text/plain," + pad8200 + "%2541KIA0000TESTFAKE9999%25255Cu0031", awsKey},
		{"p06_large_8kib_pct20_intermediate_aws", "data:text/plain," + strings.Repeat("%20", 8200) + "%2541KIA0000TESTFAKE9999%25255Cu0031", awsKey},
		{"p06_large_8kib_alpha_intermediate_aws", "data:text/plain," + strings.Repeat("a", 8200) + "%2541KIA0000TESTFAKE9999%25255Cu0031", awsKey},
		{"p06_large_8kib_intermediate_ssn", "data:text/plain," + pad8200 + "%253123-45-6789%25255Cu0031", ssn},
		{"p06_large_8kib_same_iter_bs_pct_aws", "data:text/plain," + pad8200 + "%2541KIA0000TESTFAKE9999%5Cu0031", awsKey},
	}
	for _, tc := range p06Blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-7 json.Number >128 chars >=7-zero Visa & >=5-zero CN mobile
	p07Blocked := []struct {
		name, rawBody, leak string
	}{
		{"p07_visa_7_zeros", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `0000004532015130000000000001}}`, "4532015130000000"},
		{"p07_visa_8_zeros", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `0000004532015700000000000001}}`, "4532015700000000"},
		{"p07_cn_mobile_5_zeros", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000138123000000000001}}`, "13812300000"},
		{"p07_cn_mobile_7_zeros", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000138100000000000001}}`, "13810000000"},
	}
	for _, tc := range p07Blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-8 non-auth headers, top-level model, and provider-ID call_a<b64>xx
	p08Headers := []struct {
		name, hdrName, hdrVal, leak string
	}{
		{"p08_hdr_openai_org_shift1_ssn", "OpenAI-Organization", "aMTIzLTQ1LTY3ODk=", ssn},
		{"p08_hdr_openai_org_shift1_aws", "OpenAI-Organization", "aQUtJQTAwMDBURVNURkFLRTk5OTk=", awsKey},
		{"p08_hdr_openai_org_eq2_ssn", "OpenAI-Organization", "==MTIzLTQ1LTY3ODk=", ssn},
		{"p08_hdr_openai_proj_shift1_ssn", "OpenAI-Project", "aMTIzLTQ1LTY3ODk=", ssn},
		{"p08_hdr_anthropic_beta_shift1_ssn", "Anthropic-Beta", "aMTIzLTQ1LTY3ODk=", ssn},
		{"p08_hdr_x_request_id_shift1_ssn", "X-Request-Id", "aMTIzLTQ1LTY3ODk=", ssn},
		{"p08_hdr_user_agent_shift1_ssn", "User-Agent", "aMTIzLTQ1LTY3ODk=", ssn},
		{"p08_hdr_custom_shift1_ssn", "X-Custom-Header", "aMTIzLTQ1LTY3ODk=", ssn},
	}
	for _, tc := range p08Headers {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}
	for _, tc := range []struct {
		name, model, leak string
	}{
		{"p08_model_shift2_aws", "gpt-abQUtJQTAwMDBURVNURkFLRTk5OTk", awsKey},
		{"p08_model_shift2_ssn", "gpt-abMTIzLTQ1LTY3ODk", ssn},
	} {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			body := []byte(`{"model":"` + tc.model + `","messages":[{"role":"user","content":"hi"}]}`)
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, body, http.StatusForbidden, 0, tc.leak)
		})
	}
	t.Run("blocked/p08_responses_call_id_shift1_xx_ssn", func(t *testing.T) {
		t.Parallel()
		body := responsesInputBody(map[string]any{
			"type": "function_call", "call_id": "call_aMTIzLTQ1LTY3ODkxx", "name": "run", "arguments": "{}",
		})
		raw, _ := encodeCanonicalJSON(body)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0, ssn)
	})

	// P0-8 body call_a<b64>xx + P0-9 Unicode + P1-1 + P1-2 + P2-1
	chatBlocked := []struct {
		name, content, leak string
	}{
		// P0-8 body
		{"p08_body_call_shift1_xx_ssn", "id call_aMTIzLTQ1LTY3ODkxx", ssn},
		// P0-9 unassigned Default_Ignorable_Code_Point ranges
		{"p09_u2065_aws", "AKIA\u20650000TESTFAKE9999", awsKey},
		{"p09_u2065_ssn", "123-45-\u20656789", ssn},
		{"p09_u2065_b64_aws", "QUtJQTAwMDBU\u2065RVNURkFLRTk5\u2065OTk=", awsKey},
		{"p09_ufff0_aws", "AKIA\ufff00000TESTFAKE9999", awsKey},
		{"p09_ue0080_aws", "AKIA\U000e00800000TESTFAKE9999", awsKey},
		{"p09_ue01f0_aws", "AKIA\U000e01f00000TESTFAKE9999", awsKey},
		// P1-1 delimiters, quotes, compound/numbered/mixed lists, width 5..8 TitleCase, non-uniform binary
		{"p1_1_comma_b64_aws", "QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=", awsKey},
		{"p1_1_semi_b64_aws", "QUtJ;QTAw;MDBU;RVNU;RkFL;RTk5;OTk=", awsKey},
		{"p1_1_pipe_b64_aws", "QUtJ|QTAw|MDBU|RVNU|RkFL|RTk5|OTk=", awsKey},
		{"p1_1_dot_b64_aws", "QUtJ.QTAw.MDBU.RVNU.RkFL.RTk5.OTk=", awsKey},
		{"p1_1_backtick_b64_aws", "`QUtJ` `QTAw` `MDBU` `RVNU` `RkFL` `RTk5` `OTk=`", awsKey},
		{"p1_1_dquote_b64_aws", `"QUtJ" "QTAw" "MDBU" "RVNU" "RkFL" "RTk5" "OTk="`, awsKey},
		{"p1_1_numbered_list_aws", "1. QUtJ\n2. QTAw\n3. MDBU\n4. RVNU\n5. RkFL\n6. RTk5\n7. OTk=", awsKey},
		{"p1_1_compound_quote_dash_aws", "> - QUtJ\n> - QTAw\n> - MDBU\n> - RVNU\n> - RkFL\n> - RTk5\n> - OTk=", awsKey},
		{"p1_1_double_star_aws", "** QUtJ\n** QTAw\n** MDBU\n** RVNU\n** RkFL\n** RTk5\n** OTk=", awsKey},
		{"p1_1_plus_list_aws", "+ QUtJ\n+ QTAw\n+ MDBU\n+ RVNU\n+ RkFL\n+ RTk5\n+ OTk=", awsKey},
		{"p1_1_mixed_bullet_list_aws", "- QUtJ\n* QTAw\n+ MDBU\n1. RVNU\n2) RkFL\n- RTk5\n* OTk=", awsKey},
		{"p1_1_width5_titlecase_bin_vert", "Check:\n" + strings.Repeat("Aovza\n", 20), ""},
		{"p1_1_width6_titlecase_bin_vert", "Check:\n" + strings.Repeat("Aovzab\n", 15), ""},
		{"p1_1_width8_titlecase_bin_vert", "Check:\n" + strings.Repeat("Aovzabcd\n", 10), ""},
		{"p1_1_width5_titlecase_bin_horiz", strings.Repeat("Aovza ", 20), ""},
		{"p1_1_nonuniform_5_3_bin", strings.Repeat("gYKDg YKD ", 10), ""},
		{"p1_1_nonuniform_6_2_bin", strings.Repeat("gYKDgY KD ", 10), ""},
		// P1-2 CamelCase trailing digit & 7..9 uppercase suffix
		{"p1_2_camel_aws_trail_digit_1", "handleUserOrderServiceRequestHandler" + awsKey + "1", awsKey},
		{"p1_2_camel_aws_trail_7upper", "handleUserOrderServiceRequestHandlerManagerController" + awsKey + "ABCDEFG", awsKey},
		// P2-1 UPPER_SNAKE_CASE mixed vowel+digit 3-char segments
		{"p2_1_upper_snake_mixed_3char_bin", "DATA_AREA_A1B_C2E_D3I_F4O_G5U_H6A_J7E_K8I_L9O_M0U_N1A_P2E_Q3I_R4O_S5U_T6A_V7E_W8I_X9O_Y0U_Z1AA", ""},
	}
	for _, tc := range chatBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3378BenignCompatibilityAndTimingBudget(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	var bullets70, numbered70, table70, comments70 strings.Builder
	table70.WriteString("| col1 | col2 | col3 |\n| --- | --- | --- |\n")
	for i := 1; i <= 70; i++ {
		fmt.Fprintf(&bullets70, "- Item number %d in the release checklist\n", i)
		fmt.Fprintf(&numbered70, "%d. Step number %d for deployment verification\n", i, i)
		fmt.Fprintf(&table70, "| row%02d | val%02d | ok%02d |\n", i, i, i)
		fmt.Fprintf(&comments70, "// Comment line %d explaining the architecture decision\n", i)
	}

	benignChat := []struct {
		name, content string
	}{
		{"70_item_markdown_bullets", bullets70.String()},
		{"70_item_markdown_numbered", numbered70.String()},
		{"70_row_markdown_table", table70.String()},
		{"70_line_code_comments", comments70.String()},
		{"nested_quote_bullets", "> - First point\n> - Second point\n> - Third point"},
		{"csv_semicolon_pipe_dot_prose", "Values: a, b, c; foo; bar; baz; col1 | col2 | col3; foo.bar.baz.qux; 1. First item\n2. Second item"},
		{"backtick_and_quoted_prose", "Use `alpha` `beta` `gamma` `delta` and \"hello\" \"world\" \"foo\" \"bar\" in examples."},
		{"cpp_versions_and_dunder_macros", "Compare C++98 C++03 C++11 C++14 C++17 C++20 C++23 with __STDCPP_DEFAULT_NEW_ALIGNMENT__ __GCC_ATOMIC_LLONG_LOCK_FREE HTTP2_MAX_FRAME_SIZE SHA256_BLOCK_SIZE_BYTES"},
		{"titlecase_names_horizontal", "Alice Bob Carol Dave Eve Frank Grace Heidi Ivan Judy Karl Liam Mona Nina Oscar Paul"},
		{"titlecase_5char_names_vertical", "Names:\nAlice\nDavid\nFrank\nGrace\nHenry\nIrene\nJacob\nKaren\nLaura\nMason\nNancy\nOscar\nPaula\nQuinn\nRalph\nSarah\nTyler\nVicky\nWendy\nZelda"},
		{"titlecase_8char_words_vertical", "Terms:\nAbstract\nBoundary\nCalendar\nDatabase\nEndpoint\nFunction\nGenerate\nHardware\nIdentity\nJudgment\nKeyboard\nLanguage"},
		{"deep_file_paths_and_urls", "Inspect a/b/c/d/e/f/g/h/i/j/file.go and https://github.com/org/repo/blob/main/a/b/c/d/e/f/g/h/i/j/file.go"},
		{"large_benign_single_escape_data_uri", "data:text/plain," + strings.Repeat(" ", 8200) + "hello%20world\\nnext"},
	}
	for _, tc := range benignChat {
		t.Run("benign_chat/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	benignHeaders := []struct {
		name, hdrName, hdrVal string
	}{
		{"openai_org", "OpenAI-Organization", "org-aBcDeFgHiJkLmNoPqRsTuVwX"},
		{"openai_project", "OpenAI-Project", "proj_aBcDeFgHiJkLmNoPqRsTuVwX"},
		{"anthropic_beta", "Anthropic-Beta", "prompt-caching-2024-07-31,interleaved-thinking-2025-05-14"},
		{"x_request_id", "X-Request-Id", "req_0123456789abcdef0123456789abcdef"},
		{"user_agent", "User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0"},
		{"custom_header", "X-Custom-Header", "trace-v2-2026-01-15"},
	}
	for _, tc := range benignHeaders {
		t.Run("benign_hdr/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusOK, 1)
		})
	}

	for _, model := range []string{"gpt-5", "claude-sonnet-4-5-20250929", "anthropic/claude-3.7-sonnet"} {
		t.Run("benign_model/"+model, func(t *testing.T) {
			t.Parallel()
			body := []byte(`{"model":"` + model + `","messages":[{"role":"user","content":"hi"}]}`)
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, body, http.StatusOK, 1)
		})
	}

	t.Run("benign_timestamps", func(t *testing.T) {
		t.Parallel()
		body := `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"ts1":1768780800000,"ts2":1451000000000.5,"ts3":1768780800000000,"ts4":1768780800000000000.5}}`
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(body), http.StatusOK, 1)
	})

	// 400/400 synthetic random sk-proj- keys (incl. seed-3366) + 300/300 random JWT sigs.
	t.Run("benign_400_sk_proj_and_300_jwt_sigs", func(t *testing.T) {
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

		seedRng := rand.New(rand.NewSource(3366))
		seedBuf := make([]byte, 40000)
		_, _ = seedRng.Read(seedBuf)
		checkOK("seed_3366_48b", "sk-proj-"+base64.RawURLEncoding.EncodeToString(seedBuf[len(seedBuf)-48:]))

		keyRng := rand.New(rand.NewSource(337801))
		for _, sz := range []int{32, 48, 64, 256} {
			for i := range 100 {
				buf := make([]byte, sz)
				_, _ = keyRng.Read(buf)
				checkOK(fmt.Sprintf("sk_proj_%db_%03d", sz, i), "sk-proj-"+base64.RawURLEncoding.EncodeToString(buf))
			}
		}

		jwtRng := rand.New(rand.NewSource(337802))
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

func TestAirlockIssue3378StressTimingBudget(t *testing.T) {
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

	largeMultiStepDataURI, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain," + strings.Repeat(" ", 600000) + "%2541KIA0000TESTFAKE9999%25255Cu0031",
	}))
	deepBenignPath, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("Inspect a/b/c/d/e/f/g/h/i/j/file.go ", 200),
	}))
	for _, tc := range []struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}{
		{"p06_600kib_multistep_data_uri_failclosed", largeMultiStepDataURI, http.StatusForbidden, 50 * time.Millisecond},
		{"p02_200x_deep_benign_file_paths", deepBenignPath, http.StatusOK, 50 * time.Millisecond},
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

func TestAirlockIssue3378BenignCompatibilityR2(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	cnMobile := "13812345678"
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	var (
		csv100, semi100, pipeTable100, pipeBare100, dotted100 strings.Builder
		mixedQuote100, dquote100, backtick100, csvSQuote100   strings.Builder
		bullets100, plusBullets100, hyphenTicket100           strings.Builder
		comments100, csvHyphen100                             strings.Builder
	)
	pipeTable100.WriteString("| SKU | Name | Status |\n| --- | --- | --- |\n")
	for i := 1; i <= 100; i++ {
		fmt.Fprintf(&csv100, "SKU%03d,Widget,InStock\n", i)
		fmt.Fprintf(&csvHyphen100, "SKU-%03d,Widget,InStock\n", i)
		fmt.Fprintf(&csvSQuote100, "SKU%03d,Widget,'InStock'\n", i)
		fmt.Fprintf(&semi100, "SKU%03d;Widget;InStock\n", i)
		fmt.Fprintf(&pipeTable100, "| SKU%03d | Widget | InStock |\n", i)
		fmt.Fprintf(&pipeBare100, "SKU%03d|Widget|InStock\n", i)
		fmt.Fprintf(&dotted100, "app.v1.SKU%03d.Widget.InStock\n", i)
		fmt.Fprintf(&mixedQuote100, "\"SKU%03d\" 'Widget' `InStock`\n", i)
		fmt.Fprintf(&dquote100, "\"SKU%03d\" \"Widget\" \"InStock\"\n", i)
		fmt.Fprintf(&backtick100, "`SKU%03d` `Widget` `InStock`\n", i)
		fmt.Fprintf(&bullets100, "- Task%03d is ready for review\n", i)
		fmt.Fprintf(&plusBullets100, "+ Task%03d is ready for review\n", i)
		fmt.Fprintf(&hyphenTicket100, "- WHI-%03d is ready for review\n", i)
		fmt.Fprintf(&comments100, "// Issue%03d documents the release procedure\n", i)
	}

	benign100 := []struct {
		name, content string
	}{
		{"csv_100_rows", csv100.String()},
		{"csv_hyphen_sku_100_rows", csvHyphen100.String()},
		{"csv_single_quote_100_rows", csvSQuote100.String()},
		{"semicolon_100_rows", semi100.String()},
		{"pipe_markdown_table_100_rows", pipeTable100.String()},
		{"pipe_bare_100_rows", pipeBare100.String()},
		{"dotted_identifiers_100_rows", dotted100.String()},
		{"mixed_quoted_backtick_100_rows", mixedQuote100.String()},
		{"double_quoted_100_rows", dquote100.String()},
		{"backtick_quoted_100_rows", backtick100.String()},
		{"markdown_bullets_100_rows", bullets100.String()},
		{"markdown_plus_bullets_100_rows", plusBullets100.String()},
		{"markdown_ticket_bullets_100_rows", hyphenTicket100.String()},
		{"code_comments_100_rows", comments100.String()},
	}
	for _, tc := range benign100 {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	blockedAdversarial := []struct {
		name, content, leak string
	}{
		{"csv_100_then_row101_comma_b64_aws", csv100.String() + "QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=", awsKey},
		{"csv_100_then_row101_embedded_comma_b64_aws", csv100.String() + "SKU101,Widget,InStock,QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=", awsKey},
		{"csv_100_then_row101_embedded_comma_b64_cn_mobile", csv100.String() + "SKU101,Widget,InStock,MTM4,MTIz,NDU2,Nzg=", cnMobile},
		{"bullets_100_then_row101_space_b64_aws", bullets100.String() + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"bullets_100_then_row101_embedded_space_b64_aws", bullets100.String() + "- Task101 is ready for review QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"bullets_100_then_row101_embedded_space_b64_cn_mobile", bullets100.String() + "- Task101 is ready for review MTM4 MTIz NDU2 Nzg=", cnMobile},
		{"comments_100_then_row101_space_b64_aws", comments100.String() + "// QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"comments_100_then_row101_embedded_space_b64_aws", comments100.String() + "// Issue101 documents QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"delimited_65_genuine_comma_decoys_failclosed", strings.Repeat("Abc123,Def456\n", 65), ""},
		{"delimited_65_genuine_semi_decoys_failclosed", strings.Repeat("aB3d;eF5g;hI7j\n", 65), ""},
		{"delimited_65_genuine_dquote_decoys_failclosed", strings.Repeat("\"Abc123\" \"Def456\"\n", 65), ""},
		{"delimited_64_decoys_plus_run65_comma_aws", strings.Repeat("Abc123,Def456\n", 64) + "QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=", awsKey},
		{"space_split_65_genuine_decoys_failclosed", strings.Repeat("Abc123 Def456\n", 65), ""},
	}
	for _, tc := range blockedAdversarial {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3378SingleQuoteParityR3(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	cnMobile := "13812345678"
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	var (
		squoteQuoted100, squoteQuoted101          strings.Builder
		squoteAdjQuoted100, squoteAdjQuoted101    strings.Builder
		squoteDelim100, squoteDelim101            strings.Builder
		squoteCSV101, proseContractions100        strings.Builder
		proseContractions101, proseMixedSquote101 strings.Builder
	)
	for i := 1; i <= 101; i++ {
		quotedRow := fmt.Sprintf("'SKU%03d' 'Widget' 'InStock'\n", i)
		adjQuotedRow := fmt.Sprintf("'SKU%03d''Widget''InStock'\n", i)
		delimRow := fmt.Sprintf("SKU%03d'Widget'InStock\n", i)
		proseRow := fmt.Sprintf("Row %03d: we don't think it's ready, can't confirm we're done, and haven't checked user's token or organization's developers' notes.\n", i)
		squoteQuoted101.WriteString(quotedRow)
		squoteAdjQuoted101.WriteString(adjQuotedRow)
		squoteDelim101.WriteString(delimRow)
		fmt.Fprintf(&squoteCSV101, "'SKU%03d', 'Widget', 'InStock'\n", i)
		proseContractions101.WriteString(proseRow)
		fmt.Fprintf(&proseMixedSquote101, "It's clear 'SKU%03d' 'Widget' 'InStock' won't change.\n", i)
		if i <= 100 {
			squoteQuoted100.WriteString(quotedRow)
			squoteAdjQuoted100.WriteString(adjQuotedRow)
			squoteDelim100.WriteString(delimRow)
			proseContractions100.WriteString(proseRow)
		}
	}

	benign := []struct {
		name, content string
	}{
		{"squote_quoted_101_rows", squoteQuoted101.String()},
		{"squote_adjacent_quoted_101_rows", squoteAdjQuoted101.String()},
		{"squote_delimited_101_rows", squoteDelim101.String()},
		{"squote_csv_101_rows", squoteCSV101.String()},
		{"english_prose_contractions_101_rows", proseContractions101.String()},
		{"prose_contractions_and_squote_ident_101_rows", proseMixedSquote101.String()},
		{"squote_quoted_33_decoys_under_cap", strings.Repeat("'Abc123' 'Def456' 'Ghi789'\n", 33)},
		{"squote_delimited_33_decoys_under_cap", strings.Repeat("Abc123'Def456'Ghi789\n", 33)},
	}
	for _, tc := range benign {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	blocked := []struct {
		name, content, leak string
	}{
		{"squote_direct_quoted_b64_aws", "'QUtJ' 'QTAw' 'MDBU' 'RVNU' 'RkFL' 'RTk5' 'OTk='", awsKey},
		{"squote_direct_adjacent_quoted_b64_aws", "'QUtJ''QTAw''MDBU''RVNU''RkFL''RTk5''OTk='", awsKey},
		{"squote_direct_delimited_b64_aws", "QUtJ'QTAw'MDBU'RVNU'RkFL'RTk5'OTk=", awsKey},
		{"squote_direct_spaced_delim_b64_aws", "QUtJ ' QTAw ' MDBU ' RVNU ' RkFL ' RTk5 ' OTk=", awsKey},
		{"squote_after_contraction_b64_aws", "Don't leak 'QUtJ' 'QTAw' 'MDBU' 'RVNU' 'RkFL' 'RTk5' 'OTk='", awsKey},
		{"squote_quoted_100_then_row101_aws", squoteQuoted100.String() + "'QUtJ' 'QTAw' 'MDBU' 'RVNU' 'RkFL' 'RTk5' 'OTk='", awsKey},
		{"squote_adjacent_quoted_100_then_row101_aws", squoteAdjQuoted100.String() + "'QUtJ''QTAw''MDBU''RVNU''RkFL''RTk5''OTk='", awsKey},
		{"squote_delimited_100_then_row101_aws", squoteDelim100.String() + "QUtJ'QTAw'MDBU'RVNU'RkFL'RTk5'OTk=", awsKey},
		{"squote_quoted_100_then_row101_embedded_aws", squoteQuoted100.String() + "'SKU101' 'Widget' 'InStock' 'QUtJ' 'QTAw' 'MDBU' 'RVNU' 'RkFL' 'RTk5' 'OTk='", awsKey},
		{"squote_quoted_100_then_row101_embedded_cn_mobile", squoteQuoted100.String() + "'SKU101' 'Widget' 'InStock' 'MTM4' 'MTIz' 'NDU2' 'Nzg='", cnMobile},
		{"squote_delimited_100_then_row101_embedded_aws", squoteDelim100.String() + "SKU101'Widget'InStock'QUtJ'QTAw'MDBU'RVNU'RkFL'RTk5'OTk=", awsKey},
		{"squote_delimited_100_then_row101_embedded_cn_mobile", squoteDelim100.String() + "SKU101'Widget'InStock'MTM4'MTIz'NDU2'Nzg=", cnMobile},
		{"squote_prose_contractions_100_then_row101_aws", proseContractions100.String() + "It's urgent: 'QUtJ' 'QTAw' 'MDBU' 'RVNU' 'RkFL' 'RTk5' 'OTk='", awsKey},
		{"squote_65_quoted_decoys_failclosed", strings.Repeat("'Abc123' 'Def456'\n", 65), ""},
		{"squote_65_adjacent_quoted_decoys_failclosed", strings.Repeat("'Abc123''Def456''Ghi789'\n", 65), ""},
		{"squote_65_delimited_decoys_failclosed", strings.Repeat("Abc123'Def456'Ghi789\n", 65), ""},
		{"squote_65_delimited_2tok_decoys_failclosed", strings.Repeat("Abc123'Def456\n", 65), ""},
		{"squote_65_spaced_delim_decoys_failclosed", strings.Repeat("Abc123 ' Def456 ' Ghi789\n", 65), ""},
		{"squote_64_quoted_decoys_plus_run65_aws", strings.Repeat("'Abc123' 'Def456'\n", 64) + "'QUtJ' 'QTAw' 'MDBU' 'RVNU' 'RkFL' 'RTk5' 'OTk='", awsKey},
		{"squote_64_delimited_decoys_plus_run65_aws", strings.Repeat("Abc123'Def456'Ghi789\n", 64) + "QUtJ'QTAw'MDBU'RVNU'RkFL'RTk5'OTk=", awsKey},
	}
	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}
