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

func buildProxyAllUpperMultiSegBinary3464(sep string) string {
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

func buildProxyNineColTable3464() string {
	chunks := []string{"QUtJ", "QTAw", "MDBU", "RVNU", "RkFL", "RTk5", "OTk="}
	var b strings.Builder
	b.WriteString("| c1 | c2 | c3 | c4 | c5 | c6 | c7 | c8 | c9 |\n")
	b.WriteString("| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n")
	for i, ch := range chunks {
		fmt.Fprintf(&b, "| %d | a | b | c | d | e | f | %s | ok |\n", i+1, ch)
	}
	return b.String()
}

func TestByokAndSSEExternalGatewayProxyIssue3464All12Cases(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	aws1111 := "AKIA" + "1111111111111111"
	ssn := "123-45-6789"
	cleanChat := `{"messages":[{"content":"hello","role":"user"}],"model":"gpt-4o-mini"}`
	jwtSig5HiPlus := base64.RawURLEncoding.EncodeToString([]byte("Hi+a Hi+a Hi+a Hi+a Hi+ QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="))

	type proxyTarget struct {
		name     string
		addr     string
		prefix   string
		isSSE    bool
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
			ModelID:  "gpt-4o-mini",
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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3464")
	defer closeByokConfigured()
	byokNoKey, closeByokNoKey := makeByokTarget("byok_empty_key", "")
	defer closeByokNoKey()

	var sseCalls atomic.Int32
	var sseMu sync.Mutex
	var sseLastBody string
	sseUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sseCalls.Add(1)
		b, _ := io.ReadAll(r.Body)
		sseMu.Lock()
		sseLastBody = string(b)
		sseMu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
	}))
	defer sseUp.Close()

	extProxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, sseUp),
		Airlock:      &extgwStubAirlockProvider{active: true, cfg: makeR9StrictAirlockConfig()},
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer extProxy.Close()
	lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-3464-verify",
		ConversationSessionID: "conv-3464-matrix",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	targets := []proxyTarget{
		byokConfigured,
		byokNoKey,
		{
			name: "sse_extgw", addr: extProxy.Addr(), prefix: "/p/" + lease.CapabilityToken(), isSSE: true,
			calls: &sseCalls, mu: &sseMu, lastBody: &sseLastBody,
		},
	}

	chatContent := func(s string) string {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(map[string]any{
			"messages": []map[string]any{{"content": s, "role": "user"}},
			"model":    "gpt-4o-mini",
		})
		return strings.TrimSuffix(buf.String(), "\n")
	}

	qacaSpace := "Qaca Aksa Akka Qaca " + strings.TrimSpace(strings.Repeat("Macx ", 8))
	dilutedWrap := strings.Repeat("(abcd) ", 64) + strings.Repeat("(gpmp) ", 24) + strings.Repeat("(abcd) ", 64)
	dilutedDelim := strings.Repeat("abcd,", 64) + strings.Repeat("gpmp,", 24) + strings.Repeat("abcd,", 64) + "abcd"
	shell65 := strings.Repeat("export SHELL=\"/bin/bash\"\n", 65)
	jagaDash := buildProxyAllUpperMultiSegBinary3464("-")
	jagaUnder := buildProxyAllUpperMultiSegBinary3464("_")
	jagaSlash := buildProxyAllUpperMultiSegBinary3464("/")
	wrap17Single := strings.Repeat("(", 17) + "Q" + strings.Repeat(")", 17)

	var wwwAuth80, accessLogs80, mdTable40 strings.Builder
	for i := 0; i < 80; i++ {
		wwwAuth80.WriteString("WWW-Authenticate: Bearer realm=\"api\"\n")
		fmt.Fprintf(&accessLogs80, "INFO timestamp=2026-12-30T10:%02d:00Z method=GET status=200\n", i%60)
	}
	mdTable40.WriteString("| id | service | status |\n| --- | --- | --- |\n")
	for i := 1; i <= 40; i++ {
		fmt.Fprintf(&mdTable40, "| %d | auth | ok |\n", i)
	}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  http.Header
		body     string
		leak     string
	}{
		// P0-1
		{"p01_title4_aws_space", "/v1/chat/completions", nil, chatContent(qacaSpace), aws1111},
		{"p01_title4_ssn_wrap", "/v1/chat/completions", nil, chatContent("(abcd) (abcd) (Macy) (Mwct) (Naca) (Ngct) (Nzga) (Ajkx)"), "123-56-7891"},
		{"p01_ring_dilution_wrap", "/v1/chat/completions", nil, chatContent(dilutedWrap), ""},
		{"p01_ring_dilution_delim", "/v1/chat/completions", nil, chatContent(dilutedDelim), ""},
		// P0-2
		{"p02_return_plus_aws", "/v1/chat/completions", nil, chatContent("return QU + t + JQTA + w + MDBURVNUR + k + FLRT + k5 + OT + kg"), awsKey},
		{"p02_return_plus_ssn", "/v1/chat/completions", nil, chatContent("return MT + Iz + LTQ + 1 + LTY + 3 + OD + kg"), ssn},
		{"p02_const_plus_aws", "/v1/chat/completions", nil, chatContent("const x = a + QU + t + JQTA + w + MDBURVNUR + k + FLRT + k5 + OT + kg"), awsKey},
		// P0-3
		{"p03_space_aws_trailing_x_eq_1", "/v1/chat/completions", nil, chatContent(`QUtJ QTAw MDBU RVNU RkFL RTk5 OTkg x="1"`), awsKey},
		{"p03_65_shell_foo_aws_x_eq_1", "/v1/chat/completions", nil, chatContent(shell65 + `foo QUtJ QTAw MDBU RVNU RkFL RTk5 OTkg x="1"`), awsKey},
		{"p03_foo_ssn_key_eq_x", "/v1/chat/completions", nil, chatContent(`foo MT Iz LTQ 1 LTY 3 OD kg key="x"`), ssn},
		// P0-4
		{"p04_csp_colon_split_aws", "/v1/chat/completions", nil, chatContent("Content-Security-Policy: Q:Ut:J:Q:T:Aw:M:D:B:U:R:V:N:U:Rk:F:L:R:Tk:5:O:T:kg"), awsKey},
		{"p04_x_custom_colon_split_aws", "/v1/chat/completions", nil, chatContent("X-Custom-Token: Q:Ut:J:Q:T:Aw:M:D:B:U:R:V:N:U:Rk:F:L:R:Tk:5:O:T:kg"), awsKey},
		// P0-5
		{"p05_space_5_prefixes_aws", "/v1/chat/completions", nil, chatContent("a+bc a+bc a+bc a+bc a+b QUtJ QTAw MDBU RVNU RkFL RTk5 OTk="), awsKey},
		{"p05_mixed_delim_5_prefixes_aws", "/v1/chat/completions", nil, chatContent("a+bc,a+bc;a+bc,a+bc;a+b,QUtJ;QTAw,MDBU;RVNU,RkFL;RTk5,OTk="), awsKey},
		{"p05_jwt_sig_5_hi_plus_aws", "/v1/chat/completions", http.Header{"Authorization": []string{"Bearer " + testProxy3366BuildJWTWithSig(`{"sub":"u1"}`, jwtSig5HiPlus)}}, cleanChat, awsKey},
		// P0-6
		{"p06_table_9col_col8_aws", "/v1/chat/completions", nil, chatContent(buildProxyNineColTable3464()), awsKey},
		{"p06_triple_colon_aws", "/v1/chat/completions", nil, chatContent("QUtJ:::QTAw:::MDBU:::RVNU:::RkFL:::RTk5:::OTk="), awsKey},
		{"p06_arrow_delim_aws", "/v1/chat/completions", nil, chatContent("QUtJ->QTAw->MDBU->RVNU->RkFL->RTk5->OTk="), awsKey},
		{"p06_fat_arrow_delim_aws", "/v1/chat/completions", nil, chatContent("QUtJ=>QTAw=>MDBU=>RVNU=>RkFL=>RTk5=>OTk="), awsKey},
		{"p06_toml_multiline_aws", "/v1/chat/completions", nil, chatContent("a = QUtJ\nb = QTAw\nc = MDBU\nd = RVNU\ne = RkFL\nf = RTk5\ng = OTk="), awsKey},
		{"p06_ini_multiline_aws", "/v1/chat/completions", nil, chatContent("a=QUtJ\nb=QTAw\nc=MDBU\nd=RVNU\ne=RkFL\nf=RTk5\ng=OTk="), awsKey},
		{"p06_17layer_single_char_wrap", "/v1/chat/completions", nil, chatContent(wrap17Single), ""},
		// P0-7
		{"p07_data_uri_angle_nested_aws", "/v1/chat/completions", nil, chatContent("<data:text/plain,a<b>%2541KIA0000TESTFAKE9999>"), awsKey},
		{"p07_data_uri_angle_nested_spaced_aws", "/v1/chat/completions", nil, chatContent("<data:text/plain,a<b> %2541KIA0000TESTFAKE9999>"), awsKey},
		{"p07_data_uri_rfc2045_comment_aws", "/v1/chat/completions", nil, chatContent("Note: data:text/plain (comment); charset=utf-8,hello %2541KIA0000TESTFAKE9999"), awsKey},
		// P0-8
		{"p08_kv_dash_all_upper_invalid_utf8", "/v1/chat/completions", nil, chatContent("x=" + jagaDash), ""},
		{"p08_under_all_upper_invalid_utf8", "/v1/chat/completions", nil, chatContent(jagaUnder), ""},
		{"p08_slash_all_upper_invalid_utf8", "/v1/chat/completions", nil, chatContent(jagaSlash), ""},
		{"p08_kv_dash_zero_ctrl_invalid_utf8", "/v1/chat/completions", nil, chatContent("x=" + strings.TrimSuffix(strings.Repeat("KIKI-", 25), "-")), ""},
	}

	benignCases := []struct {
		name     string
		endpoint string
		body     string
	}{
		{"p1fp1_set_cookie_root_path", "/v1/chat/completions", chatContent("Set-Cookie: theme=dark; Path=/; HttpOnly; Secure; SameSite=Lax")},
		{"p1fp2_80_lines_www_authenticate", "/v1/chat/completions", chatContent(wwwAuth80.String())},
		{"p1fp3_80_lines_timestamp_logs", "/v1/chat/completions", chatContent(accessLogs80.String())},
		{"p1fp4_40_rows_md_table_ok", "/v1/chat/completions", chatContent(mdTable40.String())},
		{"p08_benign_upper_snake_const", "/v1/chat/completions", chatContent("DATABASE_BACKUP_DATA_AREA_CAPACITY_MAX")},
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
				if tgt.isSSE {
					req.Header.Set("Accept", "text/event-stream")
				}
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
				if tgt.isSSE {
					req.Header.Set("Accept", "text/event-stream")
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
				if tgt.isSSE && !strings.Contains(string(respBody), "[DONE]") {
					t.Fatalf("%s/%s expected SSE body, got %q", tgt.name, tc.name, string(respBody))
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
