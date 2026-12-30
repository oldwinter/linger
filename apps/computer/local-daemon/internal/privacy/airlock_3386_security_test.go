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

func test3386InterleaveLowRatio(s string) string {
	var b []byte
	for i := 0; i < len(s); i++ {
		b = append(b, s[i], 0x81)
		if i%4 == 3 {
			b = append(b, 0x82)
		}
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func test3386BuildRealGoCode(lines int) string {
	var b strings.Builder
	b.WriteString("package service\n\nimport (\n\t\"context\"\n\t\"fmt\"\n)\n\n")
	for i := 0; i < lines; i++ {
		fmt.Fprintf(&b,
			"func processItem%03d(ctx context.Context, orderID int, userID string, apiURL string, httpReq string, dbConn string) error {\n"+
				"\tmeta := map[string]string{\"order\": fmt.Sprintf(\"id=%%d\", orderID), \"url\": apiURL}\n"+
				"\titems := []string{userID, httpReq, dbConn, meta[\"url\"]}\n"+
				"\tif len(items) == 0 { return nil }\n"+
				"\treturn nil\n}\n",
			i,
		)
	}
	return b.String()
}

func test3386BuildUpperSnakeBlocks(blocks int) string {
	var b strings.Builder
	for i := 1; i <= blocks; i++ {
		fmt.Fprintf(&b, "CONFIG_ITEM_ALPHA_%02d\nCONFIG_ITEM_BETA_%02d\n\n", i, i)
	}
	return b.String()
}

func TestAirlockIssue3386P01ToP05StrictBypassRegression(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	cnMobile := "13812345678"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	cleanAnthropic := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hello"}]}`)

	// F-P0-1: allWordOrIdent early-return bypass vectors.
	p01Chat := []struct {
		name, content, leak string
	}{
		{"fp01_space_cn_mobile", "MTM 4 MT Iz NDU 2 Nzg", cnMobile},
		{"fp01_prose_space_cn_mobile", "See MTM 4 MT Iz NDU 2 Nzg", cnMobile},
		{"fp01_space_vvv_ssn", "VVVVVVVVVVVV IDE y My 00 NS 02 Nzg 5", ssn},
		{"fp01_space_vvv_aws", "VVVVVVVVVVVV IEFLSUE w MDA w VEVTVEZBS 0 U 5 OT k 5", awsKey},
		{"fp01_comma_vvv_aws", "VVVVVVVVVVVV,IEFLSUE,w,MDA,w,VEVTVEZBS,0,U,5,OT,k,5", awsKey},
		{"fp01_dquote_vvv_aws", `"VVVVVVVVVVVV" "IEFLSUE" "w" "MDA" "w" "VEVTVEZBS" "0" "U" "5" "OT" "k" "5"`, awsKey},
	}
	for _, tc := range p01Chat {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// F-P0-2: JWT parts[1]/parts[2] & \x81-interleaved Bearer sk- delimited/multiline Base64 + fail-closed cap.
	t.Run("unit/fp02_stripped_space_split_cap_failclosed", func(t *testing.T) {
		t.Parallel()
		decoys65 := strings.Repeat("Abc123 Def456!\n", 65)
		if !authTokenCheckSpaceSplitBase64Stripped3378(decoys65, 0) {
			t.Fatalf("expected fail-closed true when stripped space-split runs exceed cap")
		}
	})

	jwtSigComma := base64.RawURLEncoding.EncodeToString([]byte("QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk="))
	skInterleavedComma := base64.RawURLEncoding.EncodeToString([]byte("QUtJ\x81,QTAw\x81,MDBU\x81,RVNU\x81,RkFL\x81,RTk5\x81,OTk="))
	p02Headers := []struct {
		name, hdrVal, leak string
	}{
		{"fp02_jwt_payload_comma_b64", "Bearer " + test3290BuildJWTWithSig(`{"sub":"QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA"), awsKey},
		{"fp02_jwt_payload_multiline_numbered_b64", "Bearer " + test3290BuildJWTWithSig(`{"sub":"1. QUtJ\n2. QTAw\n3. MDBU\n4. RVNU\n5. RkFL\n6. RTk5\n7. OTk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA"), awsKey},
		{"fp02_jwt_sig_comma_b64", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtSigComma), awsKey},
		{"fp02_jwt_sig_shifted_comma_b64", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "a"+jwtSigComma), awsKey},
		{"fp02_bearer_sk_x81_comma_b64", "Bearer sk-" + skInterleavedComma, awsKey},
	}
	for _, tc := range p02Headers {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}

	// F-P0-3: Asymmetric prefix/suffix mod-4 shift matrix across headers, auth, JWT, Responses, and Messages.
	p03Headers := []struct {
		name, ep, hdrName, hdrVal, leak string
		body                            []byte
	}{
		{"fp03_org_a_xxx_ssn", "/v1/chat/completions", "OpenAI-Organization", "aMTIzLTQ1LTY3ODkxxx", ssn, cleanChat},
		{"fp03_org_0_x_ssn", "/v1/chat/completions", "OpenAI-Organization", "MTIzLTQ1LTY3ODkx", ssn, cleanChat},
		{"fp03_org_0_xxx_ssn", "/v1/chat/completions", "OpenAI-Organization", "MTIzLTQ1LTY3ODkxxx", ssn, cleanChat},
		{"fp03_ua_a_xxx_cn", "/v1/chat/completions", "User-Agent", "aMTM4MTIzNDU2Nzgxxx", cnMobile, cleanChat},
		{"fp03_custom_a_xxx_ssn", "/v1/chat/completions", "X-Custom-Header", "aMTIzLTQ1LTY3ODkxxx", ssn, cleanChat},
		{"fp03_bearer_sk_a_xxx_ssn", "/v1/chat/completions", "Authorization", "Bearer sk-aMTIzLTQ1LTY3ODkxxx", ssn, cleanChat},
		{"fp03_bearer_sk_a_x_ssn", "/v1/chat/completions", "Authorization", "Bearer sk-aMTIzLTQ1LTY3ODkx", ssn, cleanChat},
		{"fp03_bearer_sk_proj_a_xxx_ssn", "/v1/chat/completions", "Authorization", "Bearer sk-proj-aMTIzLTQ1LTY3ODkxxx", ssn, cleanChat},
		{"fp03_x_api_key_sk_a_xxx_ssn", "/v1/messages", "X-Api-Key", "sk-aMTIzLTQ1LTY3ODkxxx", ssn, cleanAnthropic},
		{"fp03_jwt_sig_0_x_ssn", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "MTIzLTQ1LTY3ODkx"), ssn, cleanChat},
		{"fp03_jwt_sig_0_xxx_ssn", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "MTIzLTQ1LTY3ODkxxx"), ssn, cleanChat},
		{"fp03_jwt_sig_len3_trim1_ssn", "/v1/chat/completions", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, "aICAxMjMtNDUtNjc4OTA"), ssn, cleanChat},
	}
	for _, tc := range p03Headers {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.ep, h, tc.body, http.StatusForbidden, 0, tc.leak)
		})
	}
	for _, idPfx := range []string{"call_", "resp_", "msg_", "fc_", "rs_"} {
		t.Run("blocked/fp03_responses_"+idPfx+"a_xxx_ssn", func(t *testing.T) {
			t.Parallel()
			body := responsesInputBody(map[string]any{
				"type": "function_call", "call_id": idPfx + "aMTIzLTQ1LTY3ODkxxx", "name": "run", "arguments": "{}",
			})
			raw, _ := encodeCanonicalJSON(body)
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, raw, http.StatusForbidden, 0, ssn)
		})
	}
	t.Run("blocked/fp03_messages_toolu_a_xxx_ssn", func(t *testing.T) {
		t.Parallel()
		body := []byte(`{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_aMTIzLTQ1LTY3ODkxxx","name":"run","input":{}}]}]}`)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/messages", hdr, body, http.StatusForbidden, 0, ssn)
	})
	t.Run("matrix/fp03_full_4x4_shift_matrix", func(t *testing.T) {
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
		prefixes := []string{"", "a", "ab", "abc"}
		suffixes := []string{"", "x", "xx", "xxx"}
		secrets := []string{"MTIzLTQ1LTY3ODk", "MTM4MTIzNDU2Nzg"}
		for _, sec := range secrets {
			for _, pfx := range prefixes {
				for _, sfx := range suffixes {
					tok := pfx + sec + sfx
					for _, vec := range []struct {
						name, hdrName, hdrVal string
					}{
						{"org", "OpenAI-Organization", tok},
						{"sk", "Authorization", "Bearer sk-" + tok},
						{"jwt", "Authorization", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, tok)},
					} {
						req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(cleanChat))
						req.Header.Set("Content-Type", "application/json")
						req.Header.Set(vec.hdrName, vec.hdrVal)
						rec := httptest.NewRecorder()
						handler.ServeHTTP(rec, req)
						if rec.Code != http.StatusForbidden {
							t.Fatalf("matrix %s sec=%s pfx=%q sfx=%q: got %d, want 403", vec.name, sec, pfx, sfx, rec.Code)
						}
					}
				}
			}
		}
	})

	// F-P0-4: appendCompactShiftedBase64Slots3378 caps, key=<b64>/===, and multi-round decode.
	benign32Space := strings.Repeat("abcdefghijkl ", 32)
	benign32Colon := strings.Repeat("abcdefghijkl:", 32)
	p04Headers := []struct {
		name, hdrName, hdrVal, leak string
	}{
		{"fp04_org_tenant_eq_aws", "OpenAI-Organization", "tenant=QUtJQTAwMDBURVNURkFLRTk5OTk=", awsKey},
		{"fp04_org_tenant_eq_ssn", "OpenAI-Organization", "tenant=MTIzLTQ1LTY3ODk=", ssn},
		{"fp04_org_triple_eq_ssn", "OpenAI-Organization", "MTIzLTQ1LTY3ODk===", ssn},
		{"fp04_ua_32_benign_words_shift_ssn", "User-Agent", benign32Space + "aMTIzLTQ1LTY3ODk=", ssn},
		{"fp04_org_32_colon_words_shift_ssn", "OpenAI-Organization", benign32Colon + "aMTIzLTQ1LTY3ODk=", ssn},
		{"fp04_hdr_over_8192_failclosed", "X-Custom-Header", strings.Repeat("abcdefghijkl ", 700), ""},
		{"fp04_org_multi_pct_aws", "OpenAI-Organization", "a" + base64.RawURLEncoding.EncodeToString([]byte("%2541KIA0000TESTFAKE9999")), awsKey},
		{"fp04_org_nested_b64_aws", "OpenAI-Organization", "a" + base64.RawURLEncoding.EncodeToString([]byte("QUtJQTAwMDBURVNURkFLRTk5OTk=")), awsKey},
		{"fp04_org_json_bs_aws", "OpenAI-Organization", "a" + base64.RawURLEncoding.EncodeToString([]byte(`AKIA\b0000TESTFAKE9999`)), awsKey},
		{"fp04_org_space_b64_aws", "OpenAI-Organization", "a" + base64.RawURLEncoding.EncodeToString([]byte("QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=")), awsKey},
	}
	for _, tc := range p04Headers {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, tc.hdrName: []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}
	t.Run("blocked/fp04_model_32_colon_words_shift_ssn", func(t *testing.T) {
		t.Parallel()
		body := []byte(`{"model":"` + benign32Colon + `aMTIzLTQ1LTY3ODk=","messages":[{"role":"user","content":"hi"}]}`)
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, body, http.StatusForbidden, 0, ssn)
	})

	// F-P0-5: probeEmbeddedSlashBase643378 endBoundsBuf cap & benignPath 8-slash early exit.
	p05Chat := []struct {
		name, content, leak string
	}{
		{"fp05_5th_interior_eq_ssn", "see aaaaaaaaaaaa=/b=/c=/d=/a/a/a/a/a/a/a/a/YW/DqTEyMy00NS02Nzg5IA==/z", ssn},
		{"fp05_9th_slash_mixed_case_aws", "see a/b/c/d/e/f/g/h/i/QUtJQTExMTF/VEVTVEZ/QUtFMTExMQ", "AKIA" + "1111TESTFAKE1111"},
		{"fp05_10_interior_eq_failclosed", "see aaaaaaaaaaaa=/b=/c=/d=/e=/f=/g=/h=/i=/j=/z", ""},
	}
	for _, tc := range p05Chat {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3386P06ToP09AndP1P2StrictBypassRegression(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)
	dummy17 := strings.Repeat("00000012345678", 17)

	// F-P0-6, F-P0-7, F-P0-9, F-P1-3, F-P1-4, F-P2-1, F-P2-2 body vectors.
	chatBlocked := []struct {
		name, content, leak string
	}{
		// F-P0-6
		{"fp06_x_eq_ssn", "see x=MTIzLTQ1LTY3ODk=", ssn},
		{"fp06_x_eq_visa", "see x=NDUzMjAxNTExMjgzMDM2Ng==", "4532015112830366"},
		{"fp06_x_eq_aws", "see x=QUtJQTExMTExMTExMTExMTExMTE=", "AKIA" + "1111111111111111"},
		{"fp06_cli_flag_eq_ssn", "see --workspace=MTIzLTQ1LTY3ODk=", ssn},
		{"fp06_cli_config_file_eq_ssn", "see --config-file=MTIzLTQ1LTY3ODk=", ssn},
		{"fp06_cli_config_file_eq_ssn_json", "see --config-file=MTIzLTQ1LTY3ODk=.json", ssn},
		{"fp06_cli_config_file_eq_bin12_ext", "see --config-file=gYKDgYKDgYK=.bin", ""},
		{"fp06_cli_cache_dir_slash_ssn", "see --cache-dir=/usr/local/lib/MTIzLTQ1LTY3ODk=", ssn},
		{"fp06_triple_eq_ssn", "see MTIzLTQ1LTY3ODk===", ssn},
		{"fp06_left_b64_glued_suffix_ssn", "see MTIzLTQ1LTY3ODk=foo", ssn},
		{"fp06_left_b64_dot_json_ssn", "see MTIzLTQ1LTY3ODk=.json", ssn},
		{"fp06_left_b64_triple_eq_suffix_ssn", "see MTIzLTQ1LTY3ODk===foo", ssn},
		{"fp06_mid_eq_b64_ssn", "see x=MTIzLTQ1LTY3ODk=y", ssn},
		{"fp06_left_b64_short_email", "see Y2VvQHguaW8=foo", "ceo@x.io"},
		{"fp06_left_b64_dot_txt_email", "see Y2VvQHguaW8=.txt", "ceo@x.io"},
		{"fp06_left_b64_16b_binary", "see gYKDgYKDgYKDgYKDgYKDgQ==foo", ""},
		{"fp06_left_b64_16b_binary_dot_bin", "see gYKDgYKDgYKDgYKDgYKDgQ==.bin", ""},
		{"fp06_left_b64_8b_binary_dot_bin", "see gYKDgYKDgYK=.bin", ""},
		{"fp06_all_nul_16_b64_standalone", "AAAAAAAAAAAAAAA=", ""},
		{"fp06_all_nul_12_b64_standalone", "AAAAAAAAAAA=", ""},
		{"fp06_all_nul_12_b64_dot_bin", "see AAAAAAAAAAA=.bin", ""},
		{"fp06_random_upper_12_b64", "see ZXCVBNMASDF=", ""},
		{"fp06_random_upper_12_b64_dot_bin", "see ZXCVBNMASDF=.bin", ""},
		{"fp06_dash_prefix_ssn", "see a-MTIzLTQ1LTY3ODk", ssn},
		{"fp06_dash_2char_prefix_ssn", "see ab-MTIzLTQ1LTY3ODk", ssn},
		{"fp06_double_dash_prefix_bin12", "see --gYKDgYKDgYK=", ""},
		{"fp06_under_prefix_ssn", "see id_MTIzLTQ1LTY3ODk=", ssn},
		{"fp06_under_prefix_bin12", "see id_gYKDgYKDgYK=", ""},
		{"fp06_space_nonbenign_prefix_plus_cache_flag", "gYKD gYKD gYKD --cache-dir=", ""},
		{"fp06_space_nonbenign_prefix_plus_config_flag", "gYKD gYKD gY --config-file=", ""},
		{"fp06_space_cmd_plus_bin12", "python gYKDgYKDgYK=", ""},
		{"fp06_space_cmd_plus_upper12", "python ZXCVBNMASDF=", ""},
		{"fp06_space_cmd_plus_nul12", "python AAAAAAAAAAA=", ""},
		{"fp06_space_nul_words_plus_flag", "AAAA AAAA AAAA --a=", ""},
		// F-P0-7
		{"fp07_space_multiword_lead_aws", "Key Q Ut JQT AwM DBU RVN URk FLR Tk5 OTk=", awsKey},
		{"fp07_comma_multiword_lead_aws", "Key,Q,Ut,JQT,AwM,DBU,RVN,URk,FLR,Tk5,OTk=", awsKey},
		{"fp07_space_trail_kg_hello_ssn", "Key MTIz LTQ1 LTY3 OD kg hello", ssn},
		{"fp07_comma_trail_kg_hello_ssn", "Key,MTIz,LTQ1,LTY3,OD,kg,hello", ssn},
		// F-P0-9
		{"fp09_prefixed_spaced_data_uri", "Note: data:text/plain,hello %41KIA0000TESTFAKE9999", awsKey},
		{"fp09_multi_spaced_data_uri", "data:text/plain,hello %41KIA0000TESTFAKE9999 data:text/plain,ok", awsKey},
		// F-P1-3
		{"fp13_colon_b64_aws", "QUtJ:QTAw:MDBU:RVNU:RkFL:RTk5:OTk=", awsKey},
		{"fp13_backslash_b64_aws", `QUtJ\QTAw\MDBU\RVNU\RkFL\RTk5\OTk=`, awsKey},
		{"fp13_equals_b64_aws", "QUtJ=QTAw=MDBU=RVNU=RkFL=RTk5=OTk=", awsKey},
		{"fp13_parens_b64_aws", "(QUtJ) (QTAw) (MDBU) (RVNU) (RkFL) (RTk5) (OTk=)", awsKey},
		{"fp13_brackets_b64_aws", "[QUtJ] [QTAw] [MDBU] [RVNU] [RkFL] [RTk5] [OTk=]", awsKey},
		{"fp13_braces_b64_aws", "{QUtJ} {QTAw} {MDBU} {RVNU} {RkFL} {RTk5} {OTk=}", awsKey},
		{"fp13_angle_b64_aws", "<QUtJ> <QTAw> <MDBU> <RVNU> <RkFL> <RTk5> <OTk=>", awsKey},
		{"fp13_star_b64_aws", "*QUtJ* *QTAw* *MDBU* *RVNU* *RkFL* *RTk5* *OTk=*", awsKey},
		{"fp13_tilde_b64_aws", "~QUtJ~ ~QTAw~ ~MDBU~ ~RVNU~ ~RkFL~ ~RTk5~ ~OTk=~", awsKey},
		{"fp13_curly_dquote_b64_aws", "\u201cQUtJ\u201d \u201cQTAw\u201d \u201cMDBU\u201d \u201cRVNU\u201d \u201cRkFL\u201d \u201cRTk5\u201d \u201cOTk=\u201d", awsKey},
		{"fp13_curly_squote_b64_aws", "\u2018QUtJ\u2019 \u2018QTAw\u2019 \u2018MDBU\u2019 \u2018RVNU\u2019 \u2018RkFL\u2019 \u2018RTk5\u2019 \u2018OTk=\u2019", awsKey},
		{"fp13_escaped_dquote_b64_aws", `\"QUtJ\" \"QTAw\" \"MDBU\" \"RVNU\" \"RkFL\" \"RTk5\" \"OTk=\"`, awsKey},
		{"fp13_mixed_delims_b64_aws", "QUtJ, QTAw; MDBU|RVNU.RkFL,RTk5;OTk=", awsKey},
		{"fp13_multiline_dquote_b64_aws", "\"QUtJ\"\n\"QTAw\"\n\"MDBU\"\n\"RVNU\"\n\"RkFL\"\n\"RTk5\"\n\"OTk=\"", awsKey},
		{"fp13_multiline_comma_b64_aws", "QUtJ,\nQTAw,\nMDBU,\nRVNU,\nRkFL,\nRTk5,\nOTk=", awsKey},
		{"fp13_multiline_json_arr_b64_aws", "[\n  \"QUtJ\",\n  \"QTAw\",\n  \"MDBU\",\n  \"RVNU\",\n  \"RkFL\",\n  \"RTk5\",\n  \"OTk=\"\n]", awsKey},
		// F-P1-4
		{"fp14_depth4_prefix_b64_aws", "> - > - QUtJ\n> - > - QTAw\n> - > - MDBU\n> - > - RVNU\n> - > - RkFL\n> - > - RTk5\n> - > - OTk=", awsKey},
		{"fp14_alpha_list_b64_aws", "a) QUtJ\nb) QTAw\nc) MDBU\nd) RVNU\ne) RkFL\nf) RTk5\ng) OTk=", awsKey},
		{"fp14_checkbox_list_b64_aws", "- [ ] QUtJ\n- [ ] QTAw\n- [x] MDBU\n- [ ] RVNU\n- [X] RkFL\n- [ ] RTk5\n- [ ] OTk=", awsKey},
		{"fp14_unicode_bullet_b64_aws", "\u2022 QUtJ\n\u2022 QTAw\n\u2022 MDBU\n\u2022 RVNU\n\u2022 RkFL\n\u2022 RTk5\n\u2022 OTk=", awsKey},
		{"fp14_sql_comment_b64_aws", "-- QUtJ\n-- QTAw\n-- MDBU\n-- RVNU\n-- RkFL\n-- RTk5\n-- OTk=", awsKey},
		{"fp14_alternating_prefix_b64_aws", "> QUtJ\n- QTAw\n> MDBU\n- RVNU\n> RkFL\n- RTk5\n> OTk=", awsKey},
		{"fp14_width9_titlecase_vert_bin", "Check:\n" + strings.Repeat("Aovzabcde\n", 10), ""},
		{"fp14_width9_titlecase_horiz_bin", strings.Repeat("Aovzabcde ", 10), ""},
		{"fp14_nonuniform_36b_bin", strings.Repeat("gYKDg YKD ", 6), ""},
		// F-P2-1
		{"fp21_upper_snake_alt_bin", "DATA_AREA_A1B_BADE_C2E_CAFE_D3I_FADE_F4O_BABE_G5U_DADE_H6A_FACE_J7E_CAGE_K8I_MADE_L9O_WADE_M0U_ZADE", ""},
		{"fp21_glued_low_entropy_ghp", "prefix" + "ghp_" + strings.Repeat("0", 36), "ghp_" + strings.Repeat("0", 36)},
		{"fp21_glued_low_entropy_stripe", "prefix" + "sk_" + "live_" + strings.Repeat("0", 24), "sk_" + "live_" + strings.Repeat("0", 24)},
		// F-P2-2
		{"fp22_ufffc_aws", "AKIA\ufffc0000TESTFAKE9999", awsKey},
		// F-P2-3 across H1, H2 TLS, and AirlockRoundTripper
		{"fp23_600kib_plain_data_uri_zz_failclosed", "data:text/plain," + strings.Repeat("a", 600000) + "%ZZ%41KIA0000TESTFAKE9999", awsKey},
		{"fp23_600kib_b64_data_uri_zz_failclosed", "data:text/plain;base64," + strings.Repeat("AAAA", 150000) + "%ZZ", ""},
		{"fp23_600kib_b64_data_uri_malformed_failclosed", "data:text/plain;base64," + strings.Repeat("QUFB", 150000) + "!", ""},
	}
	for _, tc := range chatBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// F-P0-8: json.Number (>128 chars) baseLen 2..3, >12 trailing zeros, 8-zero CN mobile, & duplicate-key piiCapExceeded.
	p08Numbers := []struct {
		name, num, leak string
	}{
		{"fp08_visa_42_14zeros", "4200000000000000", "4200000000000000"},
		{"fp08_visa_401_13zeros", "4010000000000000", "4010000000000000"},
		{"fp08_mc_552_13zeros", "5520000000000000", "5520000000000000"},
		{"fp08_amex_372_12zeros", "372000000000000", "372000000000000"},
		{"fp08_cn_mobile_8zeros", "13800000000", "13800000000"},
	}
	for _, tc := range p08Numbers {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			rawBody := `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000` + tc.num + `0000001}}`
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(rawBody), http.StatusForbidden, 0, tc.leak)
		})
		t.Run("blocked/"+tc.name+"_dup_key", func(t *testing.T) {
			t.Parallel()
			rawBody := `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `000000` + tc.num + `0000001,"n":1}}`
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(rawBody), http.StatusForbidden, 0, tc.leak)
		})
	}
	t.Run("blocked/fp08_dup_key_pii_cap_exceeded_even_when_phone_allowed", func(t *testing.T) {
		t.Parallel()
		var numBuf strings.Builder
		numBuf.WriteByte('1')
		for i := 1; i <= 16; i++ {
			fmt.Fprintf(&numBuf, "0000001234567%02d", i)
		}
		for i := 1; i <= 17; i++ {
			fmt.Fprintf(&numBuf, "000000138123456%02d", i)
		}
		numBuf.WriteString("00000045320151128303660000001")
		rawBody := `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":` + numBuf.String() + `,"n":1}}`

		cfg := makePolicyForMode(PolicyModeStrict)
		cfg.AllowCategories = []EntityCategory{CategoryPhone}
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:          NewPolicyEngine(cfg),
			Vault:           NewVault(VaultConfig{}),
			Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
			MaxPayloadBytes: 2 * 1024 * 1024,
		})
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(rawBody))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("duplicate-key piiCapExceeded: got HTTP %d body=%s, want 403", rec.Code, rec.Body.String())
		}
	})

	// F-P1-5: Low-ratio capitalized and <10-char emails in Bearer sk- and JWT parts[2].
	lowCapEmail := test3386InterleaveLowRatio("Alice.Smith@company.com")
	lowShortEmail := test3386InterleaveLowRatio("ceo@x.io")
	p15Headers := []struct {
		name, hdrVal, leak string
	}{
		{"fp15_bearer_sk_cap_email", "Bearer sk-" + lowCapEmail, "Alice.Smith@company.com"},
		{"fp15_jwt_sig_cap_email", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowCapEmail), "Alice.Smith@company.com"},
		{"fp15_bearer_sk_short_email", "Bearer sk-" + lowShortEmail, "ceo@x.io"},
		{"fp15_jwt_sig_short_email", "Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, lowShortEmail), "ceo@x.io"},
	}
	for _, tc := range p15Headers {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := http.Header{"Content-Type": []string{"application/json"}, "Authorization": []string{tc.hdrVal}}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3386BenignRealCodeAndExpandedCompatibility(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	// F-P1-1: 70-line & 105-line real Go code with orderID/userID/itemID/apiURL/httpReq/dbConn.
	var go70Exact strings.Builder
	for i := 0; i < 70; i++ {
		fmt.Fprintf(&go70Exact, "func processItem%03d(ctx context.Context, orderID int) error { return nil }\n", i)
	}
	go105Full := test3386BuildRealGoCode(105)
	// F-P1-2: 65 & 105 blocks of two-line UPPER_SNAKE_CASE.
	snake65 := test3386BuildUpperSnakeBlocks(65)
	snake105 := test3386BuildUpperSnakeBlocks(105)

	// Expanded benign code/HTML/JSON/TitleCase/Windows-path matrix.
	var jsonArr101, html101, winPaths101, curlyProse101 strings.Builder
	jsonArr101.WriteString("[\n")
	for i := 1; i <= 101; i++ {
		comma := ","
		if i == 101 {
			comma = ""
		}
		fmt.Fprintf(&jsonArr101, "  \"item%03d\"%s\n", i, comma)
		fmt.Fprintf(&html101, "<div></div><span></span><p>row %03d</p>\n", i)
		fmt.Fprintf(&winPaths101, "C:\\Users\\Alice\\Documents\\Project\\src\\module%03d\\handler.go\n", i)
		fmt.Fprintf(&curlyProse101, "Row %03d: \u201calpha\u201d \u201cbeta\u201d (orderID) [userID] {apiURL} key%03d=val%03d a:b:c\n", i, i, i)
	}
	jsonArr101.WriteString("]\n")

	benignChat := []struct {
		name, content string
	}{
		{"fp11_go_70_lines_orderID", go70Exact.String()},
		{"fp11_go_105_funcs_full_identifiers", go105Full},
		{"fp12_upper_snake_65_blocks", snake65},
		{"fp12_upper_snake_105_blocks", snake105},
		{"json_string_array_101_lines", jsonArr101.String()},
		{"html_adjacent_tags_101_lines", html101.String()},
		{"windows_paths_101_lines", winPaths101.String()},
		{"code_wrappers_delims_101_lines", curlyProse101.String()},
		{"benign_9char_titlecase_vertical", "Terms:\nAlgorithm\nBenchmark\nComponent\nDeveloper\nEcosystem\nFramework\nGenerator\nHeartbeat\nInterface\nKnowledge\nLifecycle\nMigration"},
		{"benign_9char_titlecase_horizontal", "Algorithm Benchmark Component Developer Ecosystem Framework Generator Heartbeat Interface Knowledge Lifecycle Migration"},
		{"benign_snake_similar_to_ghp_stripe", "highp_config_value_01 task_live_update_handler_01 disk_live_snapshot_02"},
		{"benign_spaced_data_uri_prose", "Note: data:text/plain,hello world is 50% complete today."},
		{"benign_cli_workspace_eq", "npm run build --workspace=frontend"},
		{"benign_cli_config_file_dot_slash", "--config-file=./config/default.json"},
		{"benign_cli_config_file_dot_dot_slash", "--config-file=../prod/settings.yaml"},
		{"benign_cli_output_dir_tilde", "--output-dir=~/dist/build"},
		{"benign_cli_listen_addr_colon", "--listen-addr=:8080"},
		{"benign_cli_title_dquote", `--title="hello world"`},
		{"benign_cli_tag_squote", "--tag='release-v1'"},
		{"benign_cli_cache_dir_dollar", "--cache-dir=$HOME/.cache"},
		{"benign_cli_items_bracket", "--items=[1,2,3]"},
		{"benign_cli_options_brace", "--options={mode:fast}"},
		{"benign_cli_package_scope_at", "--package-scope=@org/pkg"},
		{"benign_cli_config_file_bare_empty", "--config-file="},
		{"benign_cli_cache_dir_bare_empty", "--cache-dir="},
		{"benign_cli_package_scope_bare_empty", "--package-scope="},
		{"benign_cli_help_bare_empty_flags", "Usage: app --config-file= --cache-dir= --package-scope= --listen-addr= <path>"},
		{"benign_cli_root_slash_path", "--root=/etc/app.conf"},
		{"benign_cli_config_file_slash_path", "--config-file=/etc/app.conf"},
		{"benign_cli_cache_dir_slash_path", "--cache-dir=/etc/app.conf"},
		{"benign_cli_package_scope_slash_path", "--package-scope=/usr/local/lib/pkg.json"},
		{"benign_cli_long_flag_dot_slash", "--config-file-path-name-v1=./config/default.json"},
		{"benign_key_output_path_dot_slash", "output-path=./dist"},
		{"benign_key_server_host_colon", "server_host=:8080"},
		{"benign_key_max_retries_empty", "max_retries="},
		{"benign_key_data_path_1_dot_slash", "DATA_PATH_1=./data"},
		{"benign_key_environment_dot_slash", "ENVIRONMENT=./prod"},
		{"benign_eq_current_status_quoted", `current_status=="active"`},
		{"benign_cmd_python_config_file_dot_slash", "python --config-file=./config/default.json"},
		{"benign_cmd_docker_config_file_dot_slash", "docker --config-file=./config/default.json"},
		{"benign_cmd_npm_run_config_file_dot_slash", "npm run --config-file=./config/default.json"},
		{"benign_cmd_node_cache_dir_dollar", "node --cache-dir=$HOME/.cache"},
		{"benign_cmd_node_package_scope_at", "node --package-scope=@org/pkg"},
		{"benign_cmd_node_title_dquote", `node --title="hello world"`},
		{"benign_cmd_node_items_bracket", "node --items=[1,2,3]"},
		{"benign_cmd_go_options_brace", "go --options={mode:fast}"},
		{"benign_cmd_docker_tag_squote", "docker --tag='release-v1'"},
		{"benign_cmd_run_output_dir_tilde", "run --output-dir=~/dist/build"},
		{"benign_cmd_go_listen_addr_colon", "go --listen-addr=:8080"},
		{"benign_cli_slash_and_long_flag_assignments", `--root=/etc/app.conf --config-file=/etc/app.conf --cache-dir=/etc/app.conf --package-scope=/usr/local/lib/pkg.json --config-file-path-name-v1=./config/default.json output-path=./dist server_host=:8080 max_retries= DATA_PATH_1=./data ENVIRONMENT=./prod current_status=="active"`},
		{"benign_css_data_status_eq", "[data-status=complete] { color: green; }"},
		{"benign_cli_css_html_env_assignments", `--output=dist/bundle.js --config=release --format=json class="btn" aria-label=submit aria-hidden=true data-testid=checkout NODE_ENV=production width=100 border=none min-width=320px`},
		{"benign_code_identifiers_and_equality", "orderStatus=completed contentType=application/json current_status==active userPermission==admin expected_value===actual response_status===200 Data-Status=complete X-Api-Token=placeholder s3BucketUrl=https v1ApiClient=http src/my/path/data-status=complete arg=--production-mode-flag"},
	}
	for _, tc := range benignChat {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// Trailing secret at row 101 after benign Go code & UPPER_SNAKE_CASE blocks MUST still return 403!
	trailingBlocked := []struct {
		name, content, leak string
	}{
		{"fp11_go_105_then_trailing_aws_b64", go105Full + "\n// QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=", awsKey},
		{"fp11_go_70_then_trailing_space_aws", go70Exact.String() + "\n// QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"fp12_snake_105_then_trailing_multiline_aws", snake105 + "QUtJQTAwMDBU\nRVNURkFLRTk5\nOTk=\n", awsKey},
	}
	for _, tc := range trailingBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// 400 benign random sk-proj- keys + 300 benign random JWT signatures (fresh 3386 seeds).
	t.Run("benign_400_sk_proj_and_300_jwt_sigs_3386", func(t *testing.T) {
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

		keyRng := rand.New(rand.NewSource(338601))
		for _, sz := range []int{32, 48, 64, 256} {
			for i := range 100 {
				buf := make([]byte, sz)
				_, _ = keyRng.Read(buf)
				checkOK(fmt.Sprintf("sk_proj_%db_%03d", sz, i), "sk-proj-"+base64.RawURLEncoding.EncodeToString(buf))
			}
		}

		jwtRng := rand.New(rand.NewSource(338602))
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

func TestAirlockIssue3386StressTimingBudget(t *testing.T) {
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

	plain600KiBZZ, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain," + strings.Repeat("a", 600000) + "%ZZ%41KIA0000TESTFAKE9999",
	}))
	plain600KiBAllZZ, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain," + strings.Repeat("%ZZ", 200000),
	}))
	b64600KiBZZ, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain;base64," + strings.Repeat("AAAA", 150000) + "%ZZ",
	}))
	b64600KiBMalformed, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain;base64," + strings.Repeat("QUFB", 150000) + "!",
	}))
	plain600KiBDoubleZZ, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "data:text/plain," + strings.Repeat("a", 600000) + "%25ZZ",
	}))

	for _, tc := range []struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}{
		{"fp23_600kib_plain_data_uri_zz_failclosed", plain600KiBZZ, http.StatusForbidden, 50 * time.Millisecond},
		{"fp23_600kib_plain_data_uri_all_zz_failclosed", plain600KiBAllZZ, http.StatusForbidden, 50 * time.Millisecond},
		{"fp23_600kib_b64_data_uri_zz_failclosed", b64600KiBZZ, http.StatusForbidden, 50 * time.Millisecond},
		{"fp23_600kib_b64_data_uri_malformed_failclosed", b64600KiBMalformed, http.StatusForbidden, 50 * time.Millisecond},
		{"fp23_600kib_plain_data_uri_double_zz_failclosed", plain600KiBDoubleZZ, http.StatusForbidden, 50 * time.Millisecond},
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

	// Non-Strict Standard mode keeps fallback decoding intact on >8 KiB malformed data: URI with a secret.
	t.Run("fp23_standard_mode_fallback_intact", func(t *testing.T) {
		var sawSecret bool
		stdHandler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			if strings.Contains(string(b), test3236SyntheticAWSKey()) {
				sawSecret = true
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStandard)),
			Vault:           NewVault(VaultConfig{}),
			Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
			MaxPayloadBytes: 2 * 1024 * 1024,
		})
		body, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
			"role":    "user",
			"content": "data:text/plain," + strings.Repeat("a", 9000) + "%ZZ%41KIA0000TESTFAKE9999",
		}))
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		stdHandler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden || sawSecret {
			t.Fatalf("Standard mode >8 KiB malformed data: URI with secret: status=%d sawSecret=%v, want 403/false", rec.Code, sawSecret)
		}
	})
}
