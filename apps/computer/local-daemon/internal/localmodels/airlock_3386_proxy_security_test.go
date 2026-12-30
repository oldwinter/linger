package localmodels

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testProxy3386InterleaveLowRatio(s string) string {
	var b []byte
	for i := 0; i < len(s); i++ {
		b = append(b, s[i], 0x81)
		if i%4 == 3 {
			b = append(b, 0x82)
		}
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func TestByokAndExternalGatewayProxyIssue3386All17Findings(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	ssn := "123-45-6789"
	cnMobile := "13812345678"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-5"}`
	cleanAnthropic := `{"max_tokens":32,"messages":[{"content":"hello","role":"user"}],"model":"claude-3-7-sonnet-20250219"}`
	dummy17 := strings.Repeat("00000012345678", 17)
	benign32Space := strings.Repeat("abcdefghijkl ", 32)
	benign32Colon := strings.Repeat("abcdefghijkl:", 32)

	jwtSigComma := base64.RawURLEncoding.EncodeToString([]byte("QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk="))
	skInterleavedComma := base64.RawURLEncoding.EncodeToString([]byte("QUtJ\x81,QTAw\x81,MDBU\x81,RVNU\x81,RkFL\x81,RTk5\x81,OTk="))
	lowCapEmail := testProxy3386InterleaveLowRatio("Alice.Smith@company.com")
	lowShortEmail := testProxy3386InterleaveLowRatio("ceo@x.io")

	type proxyTarget struct {
		name     string
		addr     string
		prefix   string
		calls    *atomic.Int32
		mu       *sync.Mutex
		lastBody *string
	}

	makeByokTarget := func(name, apiKey string) (proxyTarget, func()) {
		var calls atomic.Int32
		var mu sync.Mutex
		var lastBody string
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			lastBody = string(b)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
		proxy, err := startByokPathProxyWithAirlock(ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  up.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
			APIKey:   apiKey,
			ModelID:  "gpt-5",
		}, nil, makeR9StrictAirlockConfig())
		if err != nil {
			up.Close()
			t.Fatalf("startByokPathProxyWithAirlock(%s): %v", name, err)
		}
		return proxyTarget{
			name: name, addr: proxy.addr, prefix: "/p/" + proxy.capabilityToken,
			calls: &calls, mu: &mu, lastBody: &lastBody,
		}, func() { proxy.Close(); up.Close() }
	}

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3386")
	defer closeByokConfigured()
	byokNoKey, closeByokNoKey := makeByokTarget("byok_empty_key", "")
	defer closeByokNoKey()

	var extCalls atomic.Int32
	var extMu sync.Mutex
	var extLastBody string
	extUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		extCalls.Add(1)
		b, _ := io.ReadAll(r.Body)
		extMu.Lock()
		extLastBody = string(b)
		extMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer extUp.Close()
	extProxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, extUp),
		Airlock:      &extgwStubAirlockProvider{active: true, cfg: makeR9StrictAirlockConfig()},
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer extProxy.Close()
	lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-3386-verify",
		ConversationSessionID: "conv-3386-matrix",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	targets := []proxyTarget{
		byokConfigured,
		byokNoKey,
		{
			name: "extgw", addr: extProxy.Addr(), prefix: "/p/" + lease.CapabilityToken(),
			calls: &extCalls, mu: &extMu, lastBody: &extLastBody,
		},
	}

	chatContent := func(s string) string {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(map[string]any{
			"messages": []map[string]any{{"content": s, "role": "user"}},
			"model":    "gpt-5",
		})
		return strings.TrimSuffix(buf.String(), "\n")
	}

	var go70 strings.Builder
	for i := 0; i < 70; i++ {
		fmt.Fprintf(&go70, "func processItem%03d(ctx context.Context, orderID int, userID string, apiURL string, httpReq string, dbConn string) error { return nil }\n", i)
	}
	var snake100 strings.Builder
	for i := 1; i <= 100; i++ {
		fmt.Fprintf(&snake100, "CONFIG_ITEM_ALPHA_%02d\nCONFIG_ITEM_BETA_%02d\n\n", i, i)
	}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// F-P0-1
		{"fp01_space_cn_mobile", "/v1/chat/completions", nil, chatContent("MTM 4 MT Iz NDU 2 Nzg"), cnMobile},
		{"fp01_space_vvv_ssn", "/v1/chat/completions", nil, chatContent("VVVVVVVVVVVV IDE y My 00 NS 02 Nzg 5"), ssn},
		{"fp01_space_vvv_aws", "/v1/chat/completions", nil, chatContent("VVVVVVVVVVVV IEFLSUE w MDA w VEVTVEZBS 0 U 5 OT k 5"), awsKey},
		{"fp01_comma_vvv_aws", "/v1/chat/completions", nil, chatContent("VVVVVVVVVVVV,IEFLSUE,w,MDA,w,VEVTVEZBS,0,U,5,OT,k,5"), awsKey},
		// F-P0-2
		{"fp02_jwt_payload_comma_b64", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA")}}, cleanChat, awsKey},
		{"fp02_jwt_payload_multiline_b64", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"1. QUtJ\n2. QTAw\n3. MDBU\n4. RVNU\n5. RkFL\n6. RTk5\n7. OTk="}`, "c2lnbmF0dXJlMTIzNDU2Nzg5MA")}}, cleanChat, awsKey},
		{"fp02_jwt_sig_comma_b64", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtSigComma)}}, cleanChat, awsKey},
		{"fp02_jwt_sig_shift_comma_b64", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, "a"+jwtSigComma)}}, cleanChat, awsKey},
		{"fp02_bearer_sk_x81_comma_b64", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + skInterleavedComma}}, cleanChat, awsKey},
		// F-P0-3
		{"fp03_org_a_xxx_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"aMTIzLTQ1LTY3ODkxxx"}}, cleanChat, ssn},
		{"fp03_org_0_x_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"MTIzLTQ1LTY3ODkx"}}, cleanChat, ssn},
		{"fp03_ua_a_xxx_cn", "/v1/chat/completions", http.Header{"User-Agent": []string{"aMTM4MTIzNDU2Nzgxxx"}}, cleanChat, cnMobile},
		{"fp03_custom_a_xxx_ssn", "/v1/chat/completions", http.Header{"X-Custom-Header": []string{"aMTIzLTQ1LTY3ODkxxx"}}, cleanChat, ssn},
		{"fp03_bearer_sk_a_xxx_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-aMTIzLTQ1LTY3ODkxxx"}}, cleanChat, ssn},
		{"fp03_x_api_key_sk_a_xxx_ssn", "/v1/messages", http.Header{"X-Api-Key": []string{"sk-aMTIzLTQ1LTY3ODkxxx"}}, cleanAnthropic, ssn},
		{"fp03_jwt_sig_0_xxx_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, "MTIzLTQ1LTY3ODkxxx")}}, cleanChat, ssn},
		{"fp03_jwt_sig_len3_trim1_ssn", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, "aICAxMjMtNDUtNjc4OTA")}}, cleanChat, ssn},
		{"fp03_responses_call_a_xxx_ssn", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_aMTIzLTQ1LTY3ODkxxx","name":"run","arguments":"{}"}]}`, ssn},
		{"fp03_messages_toolu_a_xxx_ssn", "/v1/messages", nil, `{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_aMTIzLTQ1LTY3ODkxxx","name":"run","input":{}}]}]}`, ssn},
		// F-P0-4
		{"fp04_org_tenant_eq_aws", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"tenant=QUtJQTAwMDBURVNURkFLRTk5OTk="}}, cleanChat, awsKey},
		{"fp04_org_triple_eq_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"MTIzLTQ1LTY3ODk==="}}, cleanChat, ssn},
		{"fp04_ua_32_benign_words_shift_ssn", "/v1/chat/completions", http.Header{"User-Agent": []string{benign32Space + "aMTIzLTQ1LTY3ODk="}}, cleanChat, ssn},
		{"fp04_org_32_colon_words_shift_ssn", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{benign32Colon + "aMTIzLTQ1LTY3ODk="}}, cleanChat, ssn},
		{"fp04_org_multi_pct_aws", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"a" + base64.RawURLEncoding.EncodeToString([]byte("%2541KIA0000TESTFAKE9999"))}}, cleanChat, awsKey},
		{"fp04_org_nested_b64_aws", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"a" + base64.RawURLEncoding.EncodeToString([]byte("QUtJQTAwMDBURVNURkFLRTk5OTk="))}}, cleanChat, awsKey},
		{"fp04_org_json_bs_aws", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"a" + base64.RawURLEncoding.EncodeToString([]byte(`AKIA\b0000TESTFAKE9999`))}}, cleanChat, awsKey},
		{"fp04_org_space_b64_aws", "/v1/chat/completions", http.Header{"OpenAI-Organization": []string{"a" + base64.RawURLEncoding.EncodeToString([]byte("QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))}}, cleanChat, awsKey},
		// F-P0-5
		{"fp05_5th_interior_eq_ssn", "/v1/chat/completions", nil, chatContent("see aaaaaaaaaaaa=/b=/c=/d=/a/a/a/a/a/a/a/a/YW/DqTEyMy00NS02Nzg5IA==/z"), ssn},
		{"fp05_9th_slash_mixed_aws", "/v1/chat/completions", nil, chatContent("see a/b/c/d/e/f/g/h/i/QUtJQTExMTF/VEVTVEZ/QUtFMTExMQ"), "AKIA" + "1111TESTFAKE1111"},
		// F-P0-6
		{"fp06_x_eq_ssn", "/v1/chat/completions", nil, chatContent("see x=MTIzLTQ1LTY3ODk="), ssn},
		{"fp06_x_eq_visa", "/v1/chat/completions", nil, chatContent("see x=NDUzMjAxNTExMjgzMDM2Ng=="), "4532015112830366"},
		{"fp06_x_eq_aws", "/v1/chat/completions", nil, chatContent("see x=QUtJQTExMTExMTExMTExMTExMTE="), "AKIA" + "1111111111111111"},
		{"fp06_cli_flag_eq_ssn", "/v1/chat/completions", nil, chatContent("see --workspace=MTIzLTQ1LTY3ODk="), ssn},
		{"fp06_cli_config_file_eq_ssn", "/v1/chat/completions", nil, chatContent("see --config-file=MTIzLTQ1LTY3ODk="), ssn},
		{"fp06_left_b64_dot_json_ssn", "/v1/chat/completions", nil, chatContent("see MTIzLTQ1LTY3ODk=.json"), ssn},
		{"fp06_left_b64_dot_txt_email", "/v1/chat/completions", nil, chatContent("see Y2VvQHguaW8=.txt"), "ceo@x.io"},
		{"fp06_left_b64_16b_binary_dot_bin", "/v1/chat/completions", nil, chatContent("see gYKDgYKDgYKDgYKDgYKDgQ==.bin"), ""},
		{"fp06_left_b64_8b_binary_dot_bin", "/v1/chat/completions", nil, chatContent("see gYKDgYKDgYK=.bin"), ""},
		{"fp06_all_nul_16_b64_standalone", "/v1/chat/completions", nil, chatContent("AAAAAAAAAAAAAAA="), ""},
		{"fp06_random_upper_12_b64", "/v1/chat/completions", nil, chatContent("see ZXCVBNMASDF="), ""},
		{"fp06_space_nonbenign_prefix_plus_cache_flag", "/v1/chat/completions", nil, chatContent("gYKD gYKD gYKD --cache-dir="), ""},
		{"fp06_space_nonbenign_prefix_plus_config_flag", "/v1/chat/completions", nil, chatContent("gYKD gYKD gY --config-file="), ""},
		{"fp06_space_cmd_plus_bin12", "/v1/chat/completions", nil, chatContent("python gYKDgYKDgYK="), ""},
		{"fp06_triple_eq_ssn", "/v1/chat/completions", nil, chatContent("see MTIzLTQ1LTY3ODk==="), ssn},
		{"fp06_left_b64_glued_suffix_ssn", "/v1/chat/completions", nil, chatContent("see MTIzLTQ1LTY3ODk=foo"), ssn},
		{"fp06_mid_eq_b64_ssn", "/v1/chat/completions", nil, chatContent("see x=MTIzLTQ1LTY3ODk=y"), ssn},
		{"fp06_dash_prefix_ssn", "/v1/chat/completions", nil, chatContent("see a-MTIzLTQ1LTY3ODk"), ssn},
		{"fp06_under_prefix_ssn", "/v1/chat/completions", nil, chatContent("see id_MTIzLTQ1LTY3ODk="), ssn},
		// F-P0-7
		{"fp07_space_lead_q_ut_aws", "/v1/chat/completions", nil, chatContent("Key Q Ut JQT AwM DBU RVN URk FLR Tk5 OTk="), awsKey},
		{"fp07_comma_trail_kg_hello_ssn", "/v1/chat/completions", nil, chatContent("Key,MTIz,LTQ1,LTY3,OD,kg,hello"), ssn},
		// F-P0-8
		{"fp08_visa_42_14zeros", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `00000042000000000000000000001}}`, "4200000000000000"},
		{"fp08_cn_mobile_8zeros_dup", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"n":1` + dummy17 + `00000013800000000000001,"n":1}}`, "13800000000"},
		// F-P0-9
		{"fp09_prefixed_spaced_data_uri", "/v1/chat/completions", nil, chatContent("Note: data:text/plain,hello %41KIA0000TESTFAKE9999"), awsKey},
		{"fp09_multi_spaced_data_uri", "/v1/chat/completions", nil, chatContent("data:text/plain,hello %41KIA0000TESTFAKE9999 data:text/plain,ok"), awsKey},
		// F-P1-3
		{"fp13_colon_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJ:QTAw:MDBU:RVNU:RkFL:RTk5:OTk="), awsKey},
		{"fp13_equals_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJ=QTAw=MDBU=RVNU=RkFL=RTk5=OTk="), awsKey},
		{"fp13_parens_b64_aws", "/v1/chat/completions", nil, chatContent("(QUtJ) (QTAw) (MDBU) (RVNU) (RkFL) (RTk5) (OTk=)"), awsKey},
		{"fp13_curly_dquote_b64_aws", "/v1/chat/completions", nil, chatContent("\u201cQUtJ\u201d \u201cQTAw\u201d \u201cMDBU\u201d \u201cRVNU\u201d \u201cRkFL\u201d \u201cRTk5\u201d \u201cOTk=\u201d"), awsKey},
		{"fp13_mixed_delims_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJ, QTAw; MDBU|RVNU.RkFL,RTk5;OTk="), awsKey},
		{"fp13_multiline_dquote_b64_aws", "/v1/chat/completions", nil, chatContent("\"QUtJ\"\n\"QTAw\"\n\"MDBU\"\n\"RVNU\"\n\"RkFL\"\n\"RTk5\"\n\"OTk=\""), awsKey},
		{"fp13_multiline_comma_b64_aws", "/v1/chat/completions", nil, chatContent("QUtJ,\nQTAw,\nMDBU,\nRVNU,\nRkFL,\nRTk5,\nOTk="), awsKey},
		// F-P1-4
		{"fp14_depth4_prefix_b64_aws", "/v1/chat/completions", nil, chatContent("> - > - QUtJ\n> - > - QTAw\n> - > - MDBU\n> - > - RVNU\n> - > - RkFL\n> - > - RTk5\n> - > - OTk="), awsKey},
		{"fp14_checkbox_b64_aws", "/v1/chat/completions", nil, chatContent("- [ ] QUtJ\n- [ ] QTAw\n- [x] MDBU\n- [ ] RVNU\n- [X] RkFL\n- [ ] RTk5\n- [ ] OTk="), awsKey},
		{"fp14_alternating_prefix_b64_aws", "/v1/chat/completions", nil, chatContent("> QUtJ\n- QTAw\n> MDBU\n- RVNU\n> RkFL\n- RTk5\n> OTk="), awsKey},
		{"fp14_width9_titlecase_vert_bin", "/v1/chat/completions", nil, chatContent("Check:\n" + strings.Repeat("Aovzabcde\n", 10)), ""},
		{"fp14_nonuniform_36b_bin", "/v1/chat/completions", nil, chatContent(strings.Repeat("gYKDg YKD ", 6)), ""},
		// F-P1-5
		{"fp15_bearer_sk_cap_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer sk-" + lowCapEmail}}, cleanChat, "Alice.Smith@company.com"},
		{"fp15_jwt_sig_short_email", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, lowShortEmail)}}, cleanChat, "ceo@x.io"},
		// F-P2-1
		{"fp21_upper_snake_alt_bin", "/v1/chat/completions", nil, chatContent("DATA_AREA_A1B_BADE_C2E_CAFE_D3I_FADE_F4O_BABE_G5U_DADE_H6A_FACE_J7E_CAGE_K8I_MADE_L9O_WADE_M0U_ZADE"), ""},
		{"fp21_glued_low_entropy_ghp", "/v1/chat/completions", nil, chatContent("prefix" + "ghp_" + strings.Repeat("0", 36)), "ghp_" + strings.Repeat("0", 36)},
		{"fp21_glued_low_entropy_stripe", "/v1/chat/completions", nil, chatContent("prefix" + "sk_" + "live_" + strings.Repeat("0", 24)), "sk_" + "live_" + strings.Repeat("0", 24)},
		// F-P2-2
		{"fp22_ufffc_aws", "/v1/chat/completions", nil, chatContent("AKIA\ufffc0000TESTFAKE9999"), awsKey},
		// F-P2-3 across BYOK (configured & empty) and ExternalGatewayProxy
		{"fp23_600kib_plain_data_uri_zz", "/v1/chat/completions", nil, chatContent("data:text/plain," + strings.Repeat("a", 600000) + "%ZZ%41KIA0000TESTFAKE9999"), awsKey},
		{"fp23_600kib_b64_data_uri_zz", "/v1/chat/completions", nil, chatContent("data:text/plain;base64," + strings.Repeat("AAAA", 150000) + "%ZZ"), ""},
		{"fp23_600kib_b64_data_uri_malformed", "/v1/chat/completions", nil, chatContent("data:text/plain;base64," + strings.Repeat("QUFB", 150000) + "!"), ""},
		// Trailing secrets after benign Go code & UPPER_SNAKE_CASE blocks
		{"fp11_go_70_then_trailing_aws", "/v1/chat/completions", nil, chatContent(go70.String() + "// QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk="), awsKey},
		{"fp12_snake_100_then_trailing_aws", "/v1/chat/completions", nil, chatContent(snake100.String() + "QUtJQTAwMDBU\nRVNURkFLRTk5\nOTk=\n"), awsKey},
	}

	benignCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
	}{
		{"fp11_benign_go_70_lines_orderID", "/v1/chat/completions", nil, chatContent(go70.String())},
		{"fp12_benign_upper_snake_100_blocks", "/v1/chat/completions", nil, chatContent(snake100.String())},
		{"benign_9char_titlecase_words", "/v1/chat/completions", nil, chatContent("Algorithm\nBenchmark\nComponent\nDeveloper\nEcosystem\nFramework\nGenerator\nHeartbeat\nInterface\nKnowledge")},
		{"benign_cli_workspace_eq", "/v1/chat/completions", nil, chatContent("npm run build --workspace=frontend")},
		{"benign_cli_config_file_dot_slash", "/v1/chat/completions", nil, chatContent("--config-file=./config/default.json")},
		{"benign_cli_config_file_dot_dot_slash", "/v1/chat/completions", nil, chatContent("--config-file=../prod/settings.yaml")},
		{"benign_cli_output_dir_tilde", "/v1/chat/completions", nil, chatContent("--output-dir=~/dist/build")},
		{"benign_cli_listen_addr_colon", "/v1/chat/completions", nil, chatContent("--listen-addr=:8080")},
		{"benign_cli_title_dquote", "/v1/chat/completions", nil, chatContent(`--title="hello world"`)},
		{"benign_cli_tag_squote", "/v1/chat/completions", nil, chatContent("--tag='release-v1'")},
		{"benign_cli_cache_dir_dollar", "/v1/chat/completions", nil, chatContent("--cache-dir=$HOME/.cache")},
		{"benign_cli_items_bracket", "/v1/chat/completions", nil, chatContent("--items=[1,2,3]")},
		{"benign_cli_options_brace", "/v1/chat/completions", nil, chatContent("--options={mode:fast}")},
		{"benign_cli_package_scope_at", "/v1/chat/completions", nil, chatContent("--package-scope=@org/pkg")},
		{"benign_cli_config_file_bare_empty", "/v1/chat/completions", nil, chatContent("--config-file=")},
		{"benign_cli_cache_dir_bare_empty", "/v1/chat/completions", nil, chatContent("--cache-dir=")},
		{"benign_cli_package_scope_bare_empty", "/v1/chat/completions", nil, chatContent("--package-scope=")},
		{"benign_cmd_python_config_file_dot_slash", "/v1/chat/completions", nil, chatContent("python --config-file=./config/default.json")},
		{"benign_cmd_npm_run_config_file_dot_slash", "/v1/chat/completions", nil, chatContent("npm run --config-file=./config/default.json")},
		{"benign_cmd_node_cache_dir_dollar", "/v1/chat/completions", nil, chatContent("node --cache-dir=$HOME/.cache")},
		{"benign_cmd_run_output_dir_tilde", "/v1/chat/completions", nil, chatContent("run --output-dir=~/dist/build")},
		{"benign_cli_slash_and_long_flag_assignments", "/v1/chat/completions", nil, chatContent(`--root=/etc/app.conf --config-file=/etc/app.conf --cache-dir=/etc/app.conf --package-scope=/usr/local/lib/pkg.json --config-file-path-name-v1=./config/default.json output-path=./dist server_host=:8080 max_retries= DATA_PATH_1=./data ENVIRONMENT=./prod current_status=="active"`)},
		{"benign_css_data_status_eq", "/v1/chat/completions", nil, chatContent("[data-status=complete] { color: green; }")},
		{"benign_cli_css_html_env_assignments", "/v1/chat/completions", nil, chatContent(`--output=dist/bundle.js --config=release --format=json class="btn" aria-label=submit aria-hidden=true data-testid=checkout NODE_ENV=production width=100 border=none min-width=320px`)},
		{"benign_code_identifiers_and_equality", "/v1/chat/completions", nil, chatContent("orderStatus=completed contentType=application/json current_status==active userPermission==admin expected_value===actual response_status===200 Data-Status=complete X-Api-Token=placeholder s3BucketUrl=https v1ApiClient=http src/my/path/data-status=complete arg=--production-mode-flag")},
	}

	client := &http.Client{Timeout: 5 * time.Second}

	for _, tgt := range targets {
		t.Run(tgt.name, func(t *testing.T) {
			for _, tc := range blockedCases {
				req, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+tc.endpoint, bytes.NewBufferString(tc.body))
				if err != nil {
					t.Fatalf("%s/%s new req: %v", tgt.name, tc.name, err)
				}
				req.Header.Set("Content-Type", "application/json")
				for k, vals := range tc.headers {
					req.Header[k] = append([]string(nil), vals...)
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("%s/%s Do: %v", tgt.name, tc.name, err)
				}
				respBody, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusForbidden {
					t.Fatalf("%s/%s status=%d body=%s, want 403", tgt.name, tc.name, resp.StatusCode, string(respBody))
				}
				if tc.leak != "" && strings.Contains(string(respBody), tc.leak) {
					t.Fatalf("%s/%s leaked secret %q in response", tgt.name, tc.name, tc.leak)
				}
			}
			if tgt.calls.Load() != 0 {
				t.Fatalf("%s blocked cases reached upstream %d times, want 0", tgt.name, tgt.calls.Load())
			}

			for _, tc := range benignCases {
				req, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+tc.endpoint, bytes.NewBufferString(tc.body))
				if err != nil {
					t.Fatalf("%s/%s new req: %v", tgt.name, tc.name, err)
				}
				req.Header.Set("Content-Type", "application/json")
				for k, vals := range tc.headers {
					req.Header[k] = append([]string(nil), vals...)
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("%s/%s Do: %v", tgt.name, tc.name, err)
				}
				respBody, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("%s/%s status=%d body=%s, want 200", tgt.name, tc.name, resp.StatusCode, string(respBody))
				}
				tgt.mu.Lock()
				upBody := *tgt.lastBody
				tgt.mu.Unlock()
				if upBody != tc.body {
					t.Fatalf("%s/%s upstream body mismatch", tgt.name, tc.name)
				}
			}
		})
	}
}
