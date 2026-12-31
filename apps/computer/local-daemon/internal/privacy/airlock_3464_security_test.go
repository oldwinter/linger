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

func buildAllUpperMultiSegBinary3464(sep string) string {
	var b strings.Builder
	for i := 0; i < 25; i++ {
		if i > 0 {
			b.WriteString(sep)
		}
		first := byte('J' + (i / 13))
		last := byte('A' + ((i * 2) % 26))
		b.WriteByte(first)
		b.WriteByte('A')
		b.WriteByte('G')
		b.WriteByte(last)
	}
	return b.String()
}

func buildNineColTableWithCol8AWS3464() string {
	chunks := []string{"QUtJ", "QTAw", "MDBU", "RVNU", "RkFL", "RTk5", "OTk="}
	var b strings.Builder
	b.WriteString("| c1 | c2 | c3 | c4 | c5 | c6 | c7 | c8 | c9 |\n")
	b.WriteString("| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n")
	for i, ch := range chunks {
		fmt.Fprintf(&b, "| %d | a | b | c | d | e | f | %s | ok |\n", i+1, ch)
	}
	return b.String()
}

func build65ColTableOverflow3464() string {
	chunks := []string{"QUtJ", "QTAw", "MDBU", "RVNU", "RkFL", "RTk5", "OTk="}
	var b strings.Builder
	for _, ch := range chunks {
		b.WriteString("|")
		for c := 0; c < 64; c++ {
			b.WriteString(" ok |")
		}
		b.WriteString(" ")
		b.WriteString(ch)
		b.WriteString(" |\n")
	}
	return b.String()
}

func TestAirlockIssue3464P01ToP08StrictBypassRegression(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	aws1111 := "AKIA" + "1111111111111111"
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	qacaSpace := "Qaca Aksa Akka Qaca " + strings.TrimSpace(strings.Repeat("Macx ", 8))
	qacaComma := "Qaca,Aksa,Akka,Qaca," + strings.TrimSuffix(strings.Repeat("Macx,", 8), ",")
	qacaWrap := "(Qaca) (Aksa) (Akka) (Qaca) " + strings.TrimSpace(strings.Repeat("(Macx) ", 8))
	qacaMultiline := "Qaca\nAksa\nAkka\nQaca\n" + strings.TrimSuffix(strings.Repeat("Macx\n", 8), "\n")
	qacaAfterAbcd64 := strings.Repeat("(abcd) ", 64) + qacaWrap
	qacaDelimAfterAbcd64 := strings.Repeat("abcd,", 64) + qacaComma
	ssnTitle4Wrap := "(abcd) (abcd) (Macy) (Mwct) (Naca) (Ngct) (Nzga) (Ajkx)"
	dilutedWrap := strings.Repeat("(abcd) ", 64) + strings.Repeat("(gpmp) ", 24) + strings.Repeat("(abcd) ", 64)
	dilutedDelim := strings.Repeat("abcd,", 64) + strings.Repeat("gpmp,", 24) + strings.Repeat("abcd,", 64) + "abcd"
	dilutedSpace := strings.Repeat("abcd ", 64) + strings.Repeat("gpmp ", 24) + strings.Repeat("abcd ", 64)

	shell65 := strings.Repeat("export SHELL=\"/bin/bash\"\n", 65)
	longYAMLKey := func(idx int, val string) string {
		return fmt.Sprintf("very_long_yaml_configuration_key_exceeding_32_bytes_%02d: %s\n", idx, val)
	}
	var longYAML strings.Builder
	for i, ch := range []string{"QUtJ", "QTAw", "MDBU", "RVNU", "RkFL", "RTk5", "OTk="} {
		longYAML.WriteString(longYAMLKey(i, ch))
	}

	wrap17Single := strings.Repeat("(", 17) + "Q" + strings.Repeat(")", 17) + " " +
		strings.Repeat("(", 17) + "U" + strings.Repeat(")", 17)

	jagaDash := buildAllUpperMultiSegBinary3464("-")
	jagaUnder := buildAllUpperMultiSegBinary3464("_")
	jagaSlash := buildAllUpperMultiSegBinary3464("/")
	kikiDash := strings.TrimSuffix(strings.Repeat("KIKI-", 25), "-")
	kikiUnder := strings.TrimSuffix(strings.Repeat("KIKI_", 25), "_")
	kikiSlash := strings.TrimSuffix(strings.Repeat("KIKI/", 25), "/")

	chatBlocked := []struct {
		name, content, leak string
	}{
		// P0-1: [A-Z][a-z]{3} stripped-printable bypass + 16-token ring window binary dilution.
		{"p01_title4_aws_space", qacaSpace, aws1111},
		{"p01_title4_aws_comma", qacaComma, aws1111},
		{"p01_title4_aws_wrapped", qacaWrap, aws1111},
		{"p01_title4_aws_multiline", qacaMultiline, aws1111},
		{"p01_title4_aws_after_64_abcd_wrap", qacaAfterAbcd64, aws1111},
		{"p01_title4_aws_after_64_abcd_delim", qacaDelimAfterAbcd64, aws1111},
		{"p01_title4_ssn_wrapped", ssnTitle4Wrap, "123-56-7891"},
		{"p01_ring_dilution_wrap_64_24_64", dilutedWrap, ""},
		{"p01_ring_dilution_delim_64_24_64", dilutedDelim, ""},
		{"p01_ring_dilution_space_64_24_64", dilutedSpace, ""},

		// P0-2: leading-word trimming on benign '+' code runs.
		{"p02_return_plus_split_aws", "return QU + t + JQTA + w + MDBURVNUR + k + FLRT + k5 + OT + kg", awsKey},
		{"p02_return_plus_split_ssn", "return MT + Iz + LTQ + 1 + LTY + 3 + OD + kg", ssn},
		{"p02_ident_plus_split_aws", "x + QU + t + JQTA + w + MDBURVNUR + k + FLRT + k5 + OT + kg", awsKey},
		{"p02_const_assign_plus_split_aws", "const x = a + QU + t + JQTA + w + MDBURVNUR + k + FLRT + k5 + OT + kg", awsKey},
		{"p02_return_two_vars_plus_split_aws", "return a + b + QU + t + JQTA + w + MDBURVNUR + k + FLRT + k5 + OT + kg", awsKey},

		// P0-3: trailing x="1" assignment poisoning trimEnd / sawPad alignment.
		{"p03_space_aws_trailing_x_eq_1", `QUtJ QTAw MDBU RVNU RkFL RTk5 OTkg x="1"`, awsKey},
		{"p03_space_ssn_trailing_x_eq_1", `MTIz LTQ1 LTY3 ODkg x="1"`, ssn},
		{"p03_65_export_shell_then_foo_aws_trailing_x_eq_1", shell65 + `foo QUtJ QTAw MDBU RVNU RkFL RTk5 OTkg x="1"`, awsKey},
		{"p03_foo_ssn_split_trailing_key_eq_x", `foo MT Iz LTQ 1 LTY 3 OD kg key="x"`, ssn},
		{"p03_return_plus_aws_trailing_x_eq_1", `return QU + t + JQTA + w + MDBURVNUR + k + FLRT + k5 + OT + kg x="1"`, awsKey},

		// P0-4: isBenignHTTPHeaderDelimRun3445 suppressing full[1:] check.
		{"p04_csp_header_colon_split_aws", "Content-Security-Policy: Q:Ut:J:Q:T:Aw:M:D:B:U:R:V:N:U:Rk:F:L:R:Tk:5:O:T:kg", awsKey},
		{"p04_x_custom_token_colon_split_aws", "X-Custom-Token: Q:Ut:J:Q:T:Aw:M:D:B:U:R:V:N:U:Rk:F:L:R:Tk:5:O:T:kg", awsKey},
		{"p04_set_cookie_colon_split_aws", "Set-Cookie: Q:Ut:J:Q:T:Aw:M:D:B:U:R:V:N:U:Rk:F:L:R:Tk:5:O:T:kg", awsKey},
		{"p04_www_auth_colon_split_aws", "WWW-Authenticate: Q:Ut:J:Q:T:Aw:M:D:B:U:R:V:N:U:Rk:F:L:R:Tk:5:O:T:kg", awsKey},

		// P0-5: 5+ non-alnum prefixes defeating maxPrefixAdvance=4.
		{"p05_space_5_non_alnum_prefixes_aws", "a+bc a+bc a+bc a+bc a+b QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p05_space_10_non_alnum_prefixes_aws", strings.Repeat("a+bc ", 10) + "QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
		{"p05_space_5_prefixes_unpadded_aws", "a+bc a+bc a+bc a+bc a+b QUtJ QTAw MDBU RVNU RkFL RTk5 OTkg", awsKey},
		{"p05_mixed_delim_5_prefixes_aws", "a+bc,a+bc;a+bc,a+bc;a+b,QUtJ;QTAw,MDBU;RVNU,RkFL;RTk5,OTk=", awsKey},
		{"p05_wrapped_5_prefixes_aws", "(a+bc) (a+bc) (a+bc) (a+bc) (a+b) (QUtJ) (QTAw) (MDBU) (RVNU) (RkFL) (RTk5) (OTk=)", awsKey},
		{"p05_multiline_5_prefixes_aws", "a+bc\na+bc\na+bc\na+bc\na+b\nQUtJ\nQTAw\nMDBU\nRVNU\nRkFL\nRTk5\nOTk=", awsKey},

		// P0-6: 9-col table, >64-col fail-closed, 3-char/2-char delims, TOML/INI/no-space/>32B keys, 17-layer 1-char wrap.
		{"p06_table_9col_col8_aws", buildNineColTableWithCol8AWS3464(), awsKey},
		{"p06_table_65col_overflow_failclosed", build65ColTableOverflow3464(), awsKey},
		{"p06_delim_triple_colon_aws", "QUtJ:::QTAw:::MDBU:::RVNU:::RkFL:::RTk5:::OTk=", awsKey},
		{"p06_delim_triple_eq_aws", "QUtJ===QTAw===MDBU===RVNU===RkFL===RTk5===OTk=", awsKey},
		{"p06_delim_triple_dot_aws", "QUtJ...QTAw...MDBU...RVNU...RkFL...RTk5...OTk=", awsKey},
		{"p06_delim_triple_amp_aws", "QUtJ&&&QTAw&&&MDBU&&&RVNU&&&RkFL&&&RTk5&&&OTk=", awsKey},
		{"p06_delim_double_quest_aws", "QUtJ??QTAw??MDBU??RVNU??RkFL??RTk5??OTk=", awsKey},
		{"p06_delim_arrow_aws", "QUtJ->QTAw->MDBU->RVNU->RkFL->RTk5->OTk=", awsKey},
		{"p06_delim_fat_arrow_aws", "QUtJ=>QTAw=>MDBU=>RVNU=>RkFL=>RTk5=>OTk=", awsKey},
		{"p06_delim_colon_eq_aws", "QUtJ:=QTAw:=MDBU:=RVNU:=RkFL:=RTk5:=OTk=", awsKey},
		{"p06_delim_shl_aws", "QUtJ<<QTAw<<MDBU<<RVNU<<RkFL<<RTk5<<OTk=", awsKey},
		{"p06_delim_shr_aws", "QUtJ>>QTAw>>MDBU>>RVNU>>RkFL>>RTk5>>OTk=", awsKey},
		{"p06_multiline_quoted_nospace_aws", "\"a\":QUtJ\n\"b\":QTAw\n\"c\":MDBU\n\"d\":RVNU\n\"e\":RkFL\n\"f\":RTk5\n\"g\":OTk=", awsKey},
		{"p06_multiline_toml_eq_aws", "a = QUtJ\nb = QTAw\nc = MDBU\nd = RVNU\ne = RkFL\nf = RTk5\ng = OTk=", awsKey},
		{"p06_multiline_ini_eq_aws", "a=QUtJ\nb=QTAw\nc=MDBU\nd=RVNU\ne=RkFL\nf=RTk5\ng=OTk=", awsKey},
		{"p06_multiline_over32b_yaml_key_aws", longYAML.String(), awsKey},
		{"p06_17layer_single_char_wrap_failclosed", wrap17Single, ""},

		// P0-7: data: URI <...> angle-bracket truncation & RFC 2045 (comment) header bypass.
		{"p07_data_uri_angle_nested_aws", "<data:text/plain,a<b>%2541KIA0000TESTFAKE9999>", awsKey},
		{"p07_data_uri_angle_nested_spaced_aws", "<data:text/plain,a<b> %2541KIA0000TESTFAKE9999>", awsKey},
		{"p07_data_uri_rfc2045_comment_aws", "Note: data:text/plain (comment); charset=utf-8,hello %2541KIA0000TESTFAKE9999", awsKey},
		{"p07_data_uri_rfc2045_nested_comment_aws", "Note: data:text/plain (outer (inner)); charset=utf-8,hello %41KIA0000TESTFAKE9999", awsKey},
		{"p07_data_uri_rfc2045_unclosed_comment_failclosed", "Note: data:text/plain (unclosed; charset=utf-8,hello", ""},
		{"p07_data_uri_rfc2045_comment_octet_stream", "Note: data:application/octet-stream (comment),hello", ""},

		// P0-8: all-upper multi-segment >=64B non-control invalid-UTF-8 binary.
		{"p08_kv_dash_all_upper_invalid_utf8", "x=" + jagaDash, ""},
		{"p08_under_all_upper_invalid_utf8", jagaUnder, ""},
		{"p08_kv_under_all_upper_invalid_utf8", "x=" + jagaUnder, ""},
		{"p08_slash_all_upper_invalid_utf8", jagaSlash, ""},
		{"p08_kv_slash_all_upper_invalid_utf8", "x=" + jagaSlash, ""},
		{"p08_kv_dash_zero_ctrl_invalid_utf8", "x=" + kikiDash, ""},
		{"p08_under_zero_ctrl_invalid_utf8", kikiUnder, ""},
		{"p08_slash_zero_ctrl_invalid_utf8", kikiSlash, ""},
	}

	for _, tc := range chatBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// P0-5 Auth/JWT header bypass with 5 non-alnum prefixes.
	jwtSig5HiPlus := base64.RawURLEncoding.EncodeToString([]byte("Hi+a Hi+a Hi+a Hi+a Hi+ QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))
	t.Run("blocked/p05_jwt_sig_5_hi_plus_prefixes_aws", func(t *testing.T) {
		t.Parallel()
		h := http.Header{
			"Content-Type":  []string{"application/json"},
			"Authorization": []string{"Bearer " + test3290BuildJWTWithSig(`{"sub":"u1"}`, jwtSig5HiPlus)},
		}
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", h, cleanChat, http.StatusForbidden, 0, awsKey)
	})
}

func TestAirlockIssue3464BenignDevFPAndCounterTests(t *testing.T) {
	t.Parallel()

	awsKey := test3236SyntheticAWSKey()
	ssn := "123-45-6789"
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	var setCookie80, wwwAuth80, accessLogs80, mdTable40, mdTableYesNo40 strings.Builder
	for i := 0; i < 80; i++ {
		setCookie80.WriteString("Set-Cookie: theme=dark; Path=/; HttpOnly; Secure; SameSite=Lax\n")
		wwwAuth80.WriteString("WWW-Authenticate: Bearer realm=\"api\"\n")
		fmt.Fprintf(&accessLogs80, "INFO timestamp=2026-12-30T10:%02d:00Z method=GET path=/api/v1/items status=200\n", i%60)
	}
	mdTable40.WriteString("| id | service | status |\n| --- | --- | --- |\n")
	mdTableYesNo40.WriteString("| id | feature | enabled |\n| --- | --- | --- |\n")
	for i := 1; i <= 40; i++ {
		fmt.Fprintf(&mdTable40, "| %d | auth | ok |\n", i)
		val := "yes"
		if i%2 == 0 {
			val = "no"
		}
		fmt.Fprintf(&mdTableYesNo40, "| %d | flag | %s |\n", i, val)
	}

	benignCases := []struct {
		name, content string
	}{
		// P1-FP-1: single and repeated standard Set-Cookie with Path=/.
		{"p1fp1_single_set_cookie_root_path", "Set-Cookie: theme=dark; Path=/; HttpOnly; Secure; SameSite=Lax"},
		{"p1fp1_80_lines_set_cookie_root_path", setCookie80.String()},
		// P1-FP-2: >=65 lines of standard WWW-Authenticate.
		{"p1fp2_80_lines_www_authenticate", wwwAuth80.String()},
		// P1-FP-3: >=65 lines of structured access logs with timestamp=ISO8601.
		{"p1fp3_80_lines_timestamp_kv_logs", accessLogs80.String()},
		// P1-FP-4: >=27 lines of benign Markdown pipe tables with short lowercase status column.
		{"p1fp4_40_rows_md_table_ok_status", mdTable40.String()},
		{"p1fp4_40_rows_md_table_yes_no_status", mdTableYesNo40.String()},
		// Benign controls for P0-2, P0-6, P0-7, P0-8.
		{"p02_benign_return_a_plus_b_plus_c", "return a + b + c"},
		{"p02_benign_order_user_item_url", "orderID + userID + itemID + apiURL"},
		{"p02_benign_80_lines_short_var_plus", strings.Repeat("return a1 + b2 + c3 + d4 + e5 + f6 + g7 + h8\n", 80)},
		{"p06_benign_operators_and_ini", "if (a === b && c !== d) { p->next->val }\nstd::cout << msg << std::endl\nhost=localhost\nport=8080\nmode=production"},
		{"p07_benign_prose_data_parenthetical", "We support data:text/plain (standard format), and JSON payloads."},
		{"p08_benign_upper_snake_constant", "DATABASE_BACKUP_DATA_AREA_CAPACITY_MAX"},
		{"p08_benign_kv_upper_snake_constant", "x=DATABASE_BACKUP_DATA_AREA_CAPACITY_MAX"},
	}

	for _, tc := range benignCases {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// Trailing secrets after benign P1-FP-1..P1-FP-4 volumes MUST still block 403/0.
	trailingBlocked := []struct {
		name, content, leak string
	}{
		{"p1fp1_80_set_cookie_then_b64_ssn", setCookie80.String() + "Set-Cookie: MTIzLTQ1LTY3ODk=\n", ssn},
		{"p1fp2_80_www_auth_then_b64_aws", wwwAuth80.String() + "WWW-Authenticate: Q:Ut:J:Q:T:Aw:M:D:B:U:R:V:N:U:Rk:F:L:R:Tk:5:O:T:kg\n", awsKey},
		{"p1fp3_80_timestamp_logs_then_ssn", accessLogs80.String() + "INFO token=MTIzLTQ1LTY3ODk=\n", ssn},
		{"p1fp4_md_table_ok_plus_hidden_aws_col", mdTable40.String() + "\n" + buildNineColTableWithCol8AWS3464(), awsKey},
	}
	for _, tc := range trailingBlocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3464StressTimingBudget(t *testing.T) {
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

	p9Tokens := []string{"abcd", "efgh", "ijkl", "mnop", "qrst", "uvwx", "yzab", "cdef", "ghij"}
	p16Tokens := []string{
		"abcd", "efgh", "ijkl", "mnop", "qrst", "uvwx", "yzab", "cdef",
		"ghij", "klmn", "opqr", "stuv", "wxyz", "abce", "efgi", "ijkm",
	}

	var p9WrapUnit, p16WrapUnit, p9DelimUnit, p9MixedUnit strings.Builder
	for _, tok := range p9Tokens {
		p9WrapUnit.WriteString("(" + tok + ") ")
		p9DelimUnit.WriteString(tok + ",")
	}
	mixedSeps := []byte{',', ';', '|', ':', '\\', '=', '!', '^', '?'}
	for i, tok := range p9Tokens {
		p9MixedUnit.WriteString(tok)
		p9MixedUnit.WriteByte(mixedSeps[i%len(mixedSeps)])
	}
	for _, tok := range p16Tokens {
		p16WrapUnit.WriteString("(" + tok + ") ")
	}

	repeatTo := func(unit string, target int) string {
		reps := max(1, target/len(unit))
		return strings.Repeat(unit, reps)
	}

	p9Wrap500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": repeatTo(p9WrapUnit.String(), 500000),
	}))
	p16Wrap500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": repeatTo(p16WrapUnit.String(), 500000),
	}))
	p9Delim500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": repeatTo(p9DelimUnit.String(), 500000) + "abcd",
	}))
	p9MixedDelim500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": repeatTo(p9MixedUnit.String(), 500000) + "abcd",
	}))
	httpHdr500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": strings.Repeat("Content-Security-Policy: default-src 'self'; script-src 'self'\n", 8400),
	}))
	plusBenign500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": repeatTo("orderID+userID+itemID+apiURL+traceID+sessionID ", 500000),
	}))
	plusNonBenign500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": repeatTo("aB+cD+eF+gH+iJ+kL+mN+oP+qR+sT+uV+wX ", 500000),
	}))
	table12ColRow := "| aB1c | dE2f | gH3i | jK4l | mN5o | pQ6r | sT7u | vW8x | yZ9a | bC0d | eF1g | hI2j |\n"
	table12Col500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": repeatTo(table12ColRow, 513000),
	}))
	dataURISpacedBrackets500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "[data:text/plain," + repeatTo(" [a]", 500000) + " %ZZ]",
	}))
	dataURISqBrackets500k, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": "[data:text/plain," + repeatTo("a[b]", 500000) + "]",
	}))

	for _, tc := range []struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}{
		{"cpu_p9_wrap_500k", p9Wrap500k, http.StatusOK, 50 * time.Millisecond},
		{"cpu_p16_wrap_500k", p16Wrap500k, http.StatusOK, 50 * time.Millisecond},
		{"cpu_p9_delim_500k", p9Delim500k, http.StatusOK, 50 * time.Millisecond},
		{"cpu_p9_mixed_delim_500k", p9MixedDelim500k, http.StatusOK, 50 * time.Millisecond},
		{"cpu_http_hdr_500k", httpHdr500k, http.StatusOK, 50 * time.Millisecond},
		{"cpu_plus_heavy_benign_500k", plusBenign500k, http.StatusOK, 50 * time.Millisecond},
		{"cpu_plus_heavy_nonbenign_500k", plusNonBenign500k, http.StatusForbidden, 50 * time.Millisecond},
		{"cpu_table12col_500k", table12Col500k, http.StatusForbidden, 50 * time.Millisecond},
		{"cpu_data_uri_spaced_brackets_500k", dataURISpacedBrackets500k, http.StatusForbidden, 50 * time.Millisecond},
		{"cpu_data_uri_sqbrackets_500k", dataURISqBrackets500k, http.StatusOK, 50 * time.Millisecond},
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
