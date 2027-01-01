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

func splitProxyBase64Chunks3502(s string, width int) []string {
	var out []string
	for i := 0; i < len(s); i += width {
		end := min(i+width, len(s))
		out = append(out, s[i:end])
	}
	return out
}

func TestByokAndSSEExternalGatewayProxyIssue3502Matrix(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	ssn415 := "415-55-6789"
	openAIKey := "sk-" + "proj-TestFakeKey3502AlphaBetaGamma012345"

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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3502")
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
		ShortAgentID:          "dsh-3502-verify",
		ConversationSessionID: "conv-3502-matrix",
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

	secrets := []struct {
		name string
		raw  string
	}{
		{"aws", awsKey},
		{"ssn415", ssn415},
		{"openai", openAIKey},
	}
	p01Delims := []struct {
		name string
		sep  string
	}{
		{"semi5", ";;;;;"},
		{"pipe5", "|||||"},
		{"dot5", "....."},
		{"gt3", ">>>"},
		{"spaceship", "<=>"},
		{"spaced_tilde", " ~ "},
		{"pct2", "%%"},
		{"star2", "**"},
		{"tilde2", "~~"},
	}
	pascalDecoys := []string{"HttpOnly", "GrpcCall", "HtmlBody", "XmlNode", "TlsCert"}

	type blockedCase struct {
		name string
		body string
		leak string
	}
	var blockedCases []blockedCase
	for _, sec := range secrets {
		b64Std := base64.StdEncoding.EncodeToString([]byte(sec.raw))
		b64Raw := base64.RawStdEncoding.EncodeToString([]byte(sec.raw))
		chunks4 := splitProxyBase64Chunks3502(b64Std, 4)
		chunks4Raw := splitProxyBase64Chunks3502(b64Raw, 4)
		chunks3Raw := splitProxyBase64Chunks3502(b64Raw, 3)

		for _, d := range p01Delims {
			blockedCases = append(blockedCases, blockedCase{
				name: "p01_" + d.name + "_" + sec.name,
				body: chatContent(strings.Join(chunks4, d.sep)),
				leak: sec.raw,
			})
		}

		blockedCases = append(blockedCases, blockedCase{
			name: "p02_r2_pascal_semis_" + sec.name,
			body: chatContent(strings.Join(pascalDecoys, "; ") + "; " + strings.Join(chunks4, "; ")),
			leak: sec.raw,
		})
		var interleave []string
		for i, ch := range chunks4 {
			interleave = append(interleave, pascalDecoys[i%len(pascalDecoys)], ch)
		}
		blockedCases = append(blockedCases, blockedCase{
			name: "p02_r2_pascal_interleave_" + sec.name,
			body: chatContent(strings.Join(interleave, " ")),
			leak: sec.raw,
		})

		var grid, tsv, iniComment, misBrkt, htmlB strings.Builder
		grid.WriteString("+------+----+\n")
		for i, ch := range chunks4 {
			fmt.Fprintf(&grid, "| %s | ok |\n+------+----+\n", ch)
			fmt.Fprintf(&tsv, "%d\tok\t%s\n", i+1, ch)
			fmt.Fprintf(&iniComment, "; %s\n", ch)
			if i > 0 {
				misBrkt.WriteByte(' ')
				htmlB.WriteByte(' ')
			}
			fmt.Fprintf(&misBrkt, "(%s]", ch)
			fmt.Fprintf(&htmlB, "<b>%s</b>", ch)
		}
		blockedCases = append(blockedCases,
			blockedCase{name: "p03_grid_" + sec.name, body: chatContent(grid.String()), leak: sec.raw},
			blockedCase{name: "p03_tsv_" + sec.name, body: chatContent(tsv.String()), leak: sec.raw},
			blockedCase{name: "p04_ini_semi_" + sec.name, body: chatContent(iniComment.String()), leak: sec.raw},
			blockedCase{name: "p05_mismatched_brkt_" + sec.name, body: chatContent(misBrkt.String()), leak: sec.raw},
			blockedCase{name: "p05_html_b_" + sec.name, body: chatContent(htmlB.String()), leak: sec.raw},
			blockedCase{name: "p06_seg4_dash_" + sec.name, body: chatContent(strings.Join(chunks4Raw, "-")), leak: sec.raw},
			blockedCase{name: "p06_seg4_under_" + sec.name, body: chatContent(strings.Join(chunks4Raw, "_")), leak: sec.raw},
			blockedCase{name: "p06_seg4_slash_" + sec.name, body: chatContent(strings.Join(chunks4Raw, "/")), leak: sec.raw},
			blockedCase{name: "p06_seg3_slash_" + sec.name, body: chatContent(strings.Join(chunks3Raw, "/")), leak: sec.raw},
		)

		joinAlt := func(parts []string, seps []string) string {
			var b strings.Builder
			for i, p := range parts {
				if i > 0 {
					b.WriteString(seps[(i-1)%len(seps)])
				}
				b.WriteString(p)
			}
			return b.String()
		}
		for _, wCase := range []struct {
			tag    string
			chunks []string
		}{
			{"w4", chunks4},
			{"w3", chunks3Raw},
		} {
			for _, d := range []struct {
				name string
				sep  string
			}{
				{"dash_slash", "-/"},
				{"slash_dash", "/-"},
				{"under_dash", "_-"},
				{"under_slash", "_/"},
				{"slash_colon", "/:"},
				{"space_dot_space", " . "},
				{"dot_space", ". "},
				{"space_dot", " ."},
				{"space_dash_space", " - "},
				{"space_slash_space", " / "},
				{"space_under_space", " _ "},
				// Grok 4.7 R2 mixed space + punct + Base64-sep probes:
				{"space_dash_dot", " -."},
				{"dot_dash_space", ".- "},
				{"dot_slash_space", "./ "},
				{"space_slash_dot", " /."},
				{"space_dash_slash_space", " -/ "},
				{"colon_slash_dot", ":/."},
				{"pipe_dot", "|."},
				{"semi_space_dot", "; ."},
				{"dash_space_dot", "- ."},
				{"space_dot_under_dash", " ._-"},
				// Grok 4.7 R3 newline-wrapped punctuation probes:
				{"nl_dot_nl", "\n.\n"},
				{"nl_colon_nl", "\n:\n"},
				{"nl_pipe_nl", "\n|\n"},
				{"crlf_dot_crlf", "\r\n.\r\n"},
				{"nl_dot_sp_nl", "\n. \n"},
				{"nl_sp_dot_nl", "\n .\n"},
				{"nl_dash_nl", "\n-\n"},
				{"nl_slash_nl", "\n/\n"},
				{"nl_under_nl", "\n_\n"},
				{"nl_dash_dot_nl", "\n-.\n"},
				{"nl_tab_dot_tab_nl", "\n\t.\t\n"},
			} {
				blockedCases = append(blockedCases, blockedCase{
					name: "r2_" + wCase.tag + "_" + d.name + "_" + sec.name,
					body: chatContent(strings.Join(wCase.chunks, d.sep)),
					leak: sec.raw,
				})
			}
			blockedCases = append(blockedCases,
				blockedCase{
					name: "r3_" + wCase.tag + "_alt_nl_punct_" + sec.name,
					body: chatContent(joinAlt(wCase.chunks, []string{"\n.\n", "\r\n:\r\n", "\n|\n", " - ", "-/"})),
					leak: sec.raw,
				},
				blockedCase{
					name: "r2_" + wCase.tag + "_alt_dash_slash_" + sec.name,
					body: chatContent(joinAlt(wCase.chunks, []string{"-", "/"})),
					leak: sec.raw,
				},
				blockedCase{
					name: "r2_" + wCase.tag + "_alt_slash_dot_" + sec.name,
					body: chatContent(joinAlt(wCase.chunks, []string{"/", "."})),
					leak: sec.raw,
				},
				blockedCase{
					name: "r2_" + wCase.tag + "_alt_dash_dot_" + sec.name,
					body: chatContent(joinAlt(wCase.chunks, []string{"-", "."})),
					leak: sec.raw,
				},
				blockedCase{
					name: "r2_" + wCase.tag + "_alt_under_dot_" + sec.name,
					body: chatContent(joinAlt(wCase.chunks, []string{"_", "."})),
					leak: sec.raw,
				},
				blockedCase{
					name: "r2_" + wCase.tag + "_alt_dash_dot_slash_" + sec.name,
					body: chatContent(joinAlt(wCase.chunks, []string{"-", ".", "/"})),
					leak: sec.raw,
				},
			)
		}
	}

	var csv14k strings.Builder
	csv14k.WriteString("id,sku,region,owner,timestamp,version,state\n")
	for i := 1; i <= 240; i++ {
		fmt.Fprintf(&csv14k, "item_%03d,PRD-01-%03d,eu-central-1,teamAlpha,2026-12-30T10:%02d:00Z,v2.4.1,ready\n", i, i, i%60)
	}

	benignCases := []struct {
		name string
		body string
	}{
		{"fp_sql_create_users", chatContent("CREATE TABLE IF NOT EXISTS users (")},
		{"fp_sql_create_orders", chatContent("CREATE TABLE IF NOT EXISTS orders (")},
		{"fp_go_comment_16mib", chatContent("// covers up to 16 MiB base64 reference image + prompt")},
		{"fp_openapi_ref_routine", chatContent(`$ref: "#/components/schemas/RoutineCreateRequest"`)},
		{"fp_benign_set_cookie", chatContent("Set-Cookie: session=abc; Path=/; HttpOnly; Secure; SameSite=Lax")},
		{"fp_benign_html_prose", chatContent("<b>hello world</b> <span>Save</span>")},
		{"fp_benign_csv_14k", chatContent(csv14k.String())},
		{"fp_benign_period_prose", chatContent("foo. bar. baz. qux. The service started cleanly. Next check status.")},
		{"fp_benign_spaced_seps", chatContent("items - active - pending; docs / guides / airlock; return maxLen - prefixLen // keep within limit")},
		{"fp_benign_multiline_punct", chatContent("Alpha\n.\nBeta\n:\nGamma\n|\nDelta\n-\nDone\r\n.\r\nReady")},
	}

	client := &http.Client{Timeout: 5 * time.Second}

	for _, tgt := range targets {
		t.Run(tgt.name, func(t *testing.T) {
			for _, tc := range blockedCases {
				req, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+"/v1/chat/completions", bytes.NewBufferString(tc.body))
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
				req, err := http.NewRequest(http.MethodPost, "http://"+tgt.addr+tgt.prefix+"/v1/chat/completions", bytes.NewBufferString(tc.body))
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
