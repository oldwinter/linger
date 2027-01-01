package localmodels

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func splitProxyCharClassChunks3595(s string) []string {
	var out []string
	for i := 0; i < len(s); {
		j := i + 1
		switch {
		case s[i] >= 'A' && s[i] <= 'Z':
			for j < len(s) && s[j] >= 'A' && s[j] <= 'Z' {
				j++
			}
		case s[i] >= 'a' && s[i] <= 'z':
			for j < len(s) && s[j] >= 'a' && s[j] <= 'z' {
				j++
			}
		case s[i] >= '0' && s[i] <= '9':
			for j < len(s) && s[j] >= '0' && s[j] <= '9' {
				j++
			}
		}
		out = append(out, s[i:j])
		i = j
	}
	return out
}

func joinProxyMixedSeps3595(chunks []string) string {
	seps := []string{".", "-", ":", ";", "|", ","}
	var b strings.Builder
	for i, ch := range chunks {
		if i > 0 {
			b.WriteString(seps[(i-1)%len(seps)])
		}
		b.WriteString(ch)
	}
	return b.String()
}

func TestByokAndSSEExternalGatewayProxyIssue3595Matrix(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3236AWSKey()
	ssn415 := "415-55-6789"
	openAIKey := "sk-" + "proj-TestFakeKey3595AlphaBetaGamma012345"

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

	byokConfigured, closeByokConfigured := makeByokTarget("byok_configured_key", "sk-configured-byok-3595")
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
		ShortAgentID:          "dsh-3595-verify",
		ConversationSessionID: "conv-3595-matrix",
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

	encodeJSON := func(v any) string {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(v)
		return strings.TrimSuffix(buf.String(), "\n")
	}
	chatContent := func(s string) string {
		return encodeJSON(map[string]any{
			"messages": []map[string]any{{"content": s, "role": "user"}},
			"model":    "gpt-4o-mini",
		})
	}

	secrets := []struct {
		name string
		raw  string
	}{
		{"aws", awsKey},
		{"ssn415", ssn415},
		{"openai", openAIKey},
	}

	type blockedCase struct {
		name string
		body string
		leak string
	}
	var blockedCases []blockedCase

	for _, sec := range secrets {
		b64Raw := base64.RawStdEncoding.EncodeToString([]byte(sec.raw))
		w4 := splitProxyBase64Chunks3502(b64Raw, 4)

		// P0-1: 32-probe budget exhaustion fail-open (prefix=0,31,32,64,128).
		for _, pfxN := range []int{0, 31, 32, 64, 128} {
			var pfx strings.Builder
			for i := 0; i < pfxN; i++ {
				fmt.Fprintf(&pfx, "(Alpha%02d.Beta%02d-Gamma%02d:Delta%02d) ", i%100, i%100, i%100, i%100)
			}
			ccBody := joinProxyMixedSeps3595(splitProxyCharClassChunks3595(b64Raw))
			blockedCases = append(blockedCases, blockedCase{
				name: fmt.Sprintf("p01_charclass_pfx%d_%s", pfxN, sec.name),
				body: chatContent(pfx.String() + ccBody),
				leak: sec.raw,
			})
			c1 := splitProxyBase64Chunks3502(b64Raw, 1)
			blockedCases = append(blockedCases, blockedCase{
				name: fmt.Sprintf("p01_singlechar_nldot_pfx%d_%s", pfxN, sec.name),
				body: chatContent(pfx.String() + strings.Join(c1, "\n.\n")),
				leak: sec.raw,
			})
		}

		// P0-2: word0000 prefix space-split raw4 (pfx=1,2,512).
		for _, pfxN := range []int{1, 2, 512} {
			var pfx strings.Builder
			for i := 0; i < pfxN; i++ {
				fmt.Fprintf(&pfx, "word%04d ", i%10000)
			}
			blockedCases = append(blockedCases, blockedCase{
				name: fmt.Sprintf("p02_space_pfx%d_raw4_%s", pfxN, sec.name),
				body: chatContent(pfx.String() + strings.Join(w4, " ")),
				leak: sec.raw,
			})
		}

		// P0-3: JSON zero-encoding plaintext across 2 text blocks + Base64 across blocks/arrays/metadata/tool_calls/KV.
		mid := len(sec.raw) / 2
		blockedCases = append(blockedCases,
			blockedCase{
				name: "p03_plain_2blocks_text_" + sec.name,
				body: encodeJSON(map[string]any{
					"model": "gpt-4o-mini",
					"messages": []map[string]any{{
						"role": "user",
						"content": []map[string]any{
							{"type": "text", "text": sec.raw[:mid]},
							{"type": "text", "text": sec.raw[mid:]},
						},
					}},
				}),
				leak: sec.raw,
			},
			blockedCase{
				name: "p03_b64_content_str_array_" + sec.name,
				body: encodeJSON(map[string]any{
					"model":    "gpt-4o-mini",
					"messages": []map[string]any{{"role": "user", "content": w4}},
				}),
				leak: sec.raw,
			},
			blockedCase{
				name: "p03_b64_metadata_parts_" + sec.name,
				body: encodeJSON(map[string]any{
					"model":    "gpt-4o-mini",
					"messages": []map[string]any{{"role": "user", "content": "hi"}},
					"metadata": map[string]any{"parts": w4},
				}),
				leak: sec.raw,
			},
			blockedCase{
				name: "p03_b64_tool_call_args_array_" + sec.name,
				body: encodeJSON(map[string]any{
					"model": "gpt-4o-mini",
					"messages": []map[string]any{{
						"role":    "assistant",
						"content": "",
						"tool_calls": []map[string]any{{
							"id":   "call_3595",
							"type": "function",
							"function": map[string]any{
								"name":      "emit",
								"arguments": encodeJSON(map[string]any{"parts": w4}),
							},
						}},
					}},
				}),
				leak: sec.raw,
			},
		)
		kvArgs := make(map[string]any, len(w4))
		for idx, ch := range w4 {
			kvArgs[fmt.Sprintf("k%d", idx)] = ch
		}
		blockedCases = append(blockedCases, blockedCase{
			name: "p03_b64_tool_call_kv_" + sec.name,
			body: encodeJSON(map[string]any{
				"model": "gpt-4o-mini",
				"messages": []map[string]any{{
					"role":    "assistant",
					"content": "",
					"tool_calls": []map[string]any{{
						"id":   "call_3595_kv",
						"type": "function",
						"function": map[string]any{
							"name":      "emit",
							"arguments": encodeJSON(kvArgs),
						},
					}},
				}},
			}),
			leak: sec.raw,
		})

		// P0-4: Multi-line multi-column CSV, semicolon, space-aligned, Unicode single & double box tables.
		var csvTbl, semiTbl, spaceTbl, boxSingle, boxDouble strings.Builder
		boxSingle.WriteString("┌───┬────┬──────┐\n")
		boxDouble.WriteString("╔═══╦════╦══════╗\n")
		for idx, ch := range w4 {
			fmt.Fprintf(&csvTbl, "%d,ok,%s\n", idx+1, ch)
			fmt.Fprintf(&semiTbl, "%d;ok;%s\n", idx+1, ch)
			fmt.Fprintf(&spaceTbl, "%d   ok   %s\n", idx+1, ch)
			fmt.Fprintf(&boxSingle, "│ %d │ ok │ %s │\n", idx+1, ch)
			fmt.Fprintf(&boxDouble, "║ %d ║ ok ║ %s ║\n", idx+1, ch)
		}
		boxSingle.WriteString("└───┴────┴──────┘\n")
		boxDouble.WriteString("╚═══╩════╩══════╝\n")
		blockedCases = append(blockedCases,
			blockedCase{"p04_csv_" + sec.name, chatContent(csvTbl.String()), sec.raw},
			blockedCase{"p04_semi_" + sec.name, chatContent(semiTbl.String()), sec.raw},
			blockedCase{"p04_space_" + sec.name, chatContent(spaceTbl.String()), sec.raw},
			blockedCase{"p04_box_single_" + sec.name, chatContent(boxSingle.String()), sec.raw},
			blockedCase{"p04_box_double_" + sec.name, chatContent(boxDouble.String()), sec.raw},
		)

		// P0-5: Non-ASCII paired brackets & non-ASCII punctuation delimiters.
		for _, wr := range []struct{ name, l, r string }{
			{"guillemet", "«", "»"},
			{"lenticular", "【", "】"},
			{"corner", "「", "」"},
		} {
			var wb strings.Builder
			for i, ch := range w4 {
				if i > 0 {
					wb.WriteByte(' ')
				}
				wb.WriteString(wr.l)
				wb.WriteString(ch)
				wb.WriteString(wr.r)
			}
			blockedCases = append(blockedCases, blockedCase{"p05_wrap_" + wr.name + "_" + sec.name, chatContent(wb.String()), sec.raw})
		}
		for _, dl := range []struct{ name, sep string }{
			{"middot", "·"},
			{"bullet", "•"},
			{"arrow", "→"},
			{"ideographic_comma", "、"},
		} {
			blockedCases = append(blockedCases, blockedCase{"p05_delim_" + dl.name + "_" + sec.name, chatContent(strings.Join(w4, dl.sep)), sec.raw})
		}

		// P0-6: Self-closing HTML tag separators.
		for _, tg := range []struct{ name, sep string }{
			{"br_self", "<br/>"},
			{"br_space_self", "<br />"},
			{"hr_self", "<hr/>"},
			{"wbr_self", "<wbr/>"},
		} {
			blockedCases = append(blockedCases, blockedCase{"p06_html_" + tg.name + "_" + sec.name, chatContent(strings.Join(w4, tg.sep)), sec.raw})
		}
	}

	// Ensure spoofed sha512- SRI prefix hiding an auditable secret still blocks 403/0.
	spoofPayload := awsKey + strings.Repeat(" ", 64-len(awsKey))
	blockedCases = append(blockedCases, blockedCase{
		name: "sri_spoofed_secret_blocked",
		body: chatContent("integrity: sha512-" + base64.StdEncoding.EncodeToString([]byte(spoofPayload))),
		leak: awsKey,
	})

	// R2 P0-1: Third-value/fourth-value masking in JSON KV maps, arrays, and
	// multi-block text arrays across BYOK (configured/empty) and SSE gateway.
	card4111 := "4111111111111111"
	for _, s3 := range []struct{ name, raw, p1, p2 string }{
		{"ssn415", ssn415, "415-55-", "6789"},
		{"card4111", card4111, "41111111", "11111111"},
		{"aws", awsKey, awsKey[:len(awsKey)/2], awsKey[len(awsKey)/2:]},
		{"openai", openAIKey, openAIKey[:len(openAIKey)/2], openAIKey[len(openAIKey)/2:]},
	} {
		blockedCases = append(blockedCases,
			blockedCase{
				name: "r2_bag_k1_k2_k10_" + s3.name,
				body: encodeJSON(map[string]any{
					"model":    "gpt-4o-mini",
					"messages": []map[string]any{{"role": "user", "content": "hi"}},
					"metadata": map[string]any{"bag": map[string]any{"k1": s3.p1, "k2": s3.p2, "k10": "0"}},
				}),
				leak: s3.raw,
			},
			blockedCase{
				name: "r2_meta_abc_trail0_" + s3.name,
				body: encodeJSON(map[string]any{
					"model":    "gpt-4o-mini",
					"messages": []map[string]any{{"role": "user", "content": "hi"}},
					"metadata": map[string]any{"a": s3.p1, "b": s3.p2, "c": "999"},
				}),
				leak: s3.raw,
			},
			blockedCase{
				name: "r2_parts_flanked_" + s3.name,
				body: encodeJSON(map[string]any{
					"model":    "gpt-4o-mini",
					"messages": []map[string]any{{"role": "user", "content": "hi"}},
					"metadata": map[string]any{"parts": []string{"prefix", s3.p1, s3.p2, "9"}},
				}),
				leak: s3.raw,
			},
			blockedCase{
				name: "r2_3text_blocks_trail0_" + s3.name,
				body: encodeJSON(map[string]any{
					"model": "gpt-4o-mini",
					"messages": []map[string]any{{
						"role": "user",
						"content": []map[string]any{
							{"type": "text", "text": s3.p1},
							{"type": "text", "text": s3.p2},
							{"type": "text", "text": "0"},
						},
					}},
				}),
				leak: s3.raw,
			},
			blockedCase{
				name: "r2_3text_blocks_lead0_" + s3.name,
				body: encodeJSON(map[string]any{
					"model": "gpt-4o-mini",
					"messages": []map[string]any{{
						"role": "user",
						"content": []map[string]any{
							{"type": "text", "text": "0"},
							{"type": "text", "text": s3.p1},
							{"type": "text", "text": s3.p2},
						},
					}},
				}),
				leak: s3.raw,
			},
		)
	}
	b64SsnRaw := splitProxyBase64Chunks3502(base64.RawStdEncoding.EncodeToString([]byte(ssn415)), 4)
	blockedCases = append(blockedCases,
		blockedCase{
			name: "r2_parts_b64_trail0_ssn415",
			body: encodeJSON(map[string]any{
				"model":    "gpt-4o-mini",
				"messages": []map[string]any{{"role": "user", "content": "hi"}},
				"metadata": map[string]any{"parts": append(append([]string{}, b64SsnRaw...), "0")},
			}),
			leak: ssn415,
		},
		blockedCase{
			name: "r2_parts_b64_lead0_ssn415",
			body: encodeJSON(map[string]any{
				"model":    "gpt-4o-mini",
				"messages": []map[string]any{{"role": "user", "content": "hi"}},
				"metadata": map[string]any{"parts": append([]string{"0"}, b64SsnRaw...)},
			}),
			leak: ssn415,
		},
	)

	type benignCase struct {
		name string
		body string
	}
	benignCases := []benignCase{
		{"fp1_md_table_sep", chatContent("| Col A | Col B |\n| --------------------------------- | --------------------------------- |\n| ok | ok |")},
		{"fp2_vault_camelcase", chatContent("ExpiresAt: sess.lastAccessed.Add(v.ttl),")},
		{"fp3_jsx_close_tags", chatContent("</TaskActivityLinksProvider>\n</SettingsRow>\n</SettingsGroup>")},
		{"fp4_plus_code_exprs", chatContent("limit := MaxVideoBytes+1\ndefaultName := runtimeType+\"-default\"\nmaxBytes := SkillPackageMaxArchiveBytes + (1 << 20)")},
		{"fp5_camelcase_plusplus", chatContent("const id = ++searchId.current;\nlen3StrictVowelLines++")},
		{"fp6_int64_ident", chatContent("func TestSpotCommitNearMaxInt64NoReset() {}")},
		{"fp7_basic_auth_prose", chatContent("// Basic authentication is disabled for local proxy requests.")},
		{"fp8_template_kebab", chatContent("const key = `about-changelog-release-${release.version}`;")},
		{"fp9_single_seg_unix_paths", chatContent(`const blocked = ["/home", "/users", "/tmp", "/var"];`)},
		{"fp10_trailing_slash_dirs", chatContent("Check knowledge/, timeline/, and session_summaries/ directories.")},
		{"benign_cjk_prose", chatContent("\u300c\u7cfb\u7edf\u72b6\u6001\u6b63\u5e38\u300d\u3010\u672c\u5730\u6a21\u5f0f\u3011\u300a\u67b6\u6784\u8bbe\u8ba1\u300b\u6587\u6863\u00b7\u6e05\u5355\u2022\u8bf4\u660e\u2192\u5b8c\u6210\u3001\u5f52\u6863\u3002")},
		{"r2_benign_3text_blocks", encodeJSON(map[string]any{
			"model": "gpt-4o-mini",
			"messages": []map[string]any{{
				"role": "user",
				"content": []map[string]any{
					{"type": "text", "text": "Hello team."},
					{"type": "text", "text": "Build 2.4 passed."},
					{"type": "text", "text": "Ready to ship."},
				},
			}},
		})},
		{"r2_benign_metadata_bag", encodeJSON(map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []map[string]any{{"role": "user", "content": "status check"}},
			"metadata": map[string]any{"bag": map[string]any{"k1": "region-us", "k2": "zone-east", "k10": "2026"}},
		})},
	}

	repoRoot := filepath.Join("..", "..", "..", "..", "..")
	for _, rf := range []struct{ name, rel string }{
		{"repo_docs_readme", "docs/README.md"},
		{"repo_go_vault", "apps/computer/local-daemon/internal/privacy/vault.go"},
		{"repo_go_types", "apps/computer/local-daemon/internal/privacy/types.go"},
		{"repo_docs_license_audit", "docs/plans/calendar-planner-license-audit-2026-12-21.md"},
		{"repo_go_spot_proofs", "apps/teamhub/internal/enterprise/inferencepool/quotamath/spot_proofs.go"},
		{"repo_ts_mobile_companion", "apps/desktop/src/main/mobile-companion.ts"},
		{"repo_ts_avail_events", "apps/node-services/src/hybrid-router/availability-events.ts"},
		{"repo_go_3187_zw", "apps/computer/local-daemon/internal/privacy/airlock_3187_binary_zw_helpers.go"},
	} {
		data, err := os.ReadFile(filepath.Join(repoRoot, rf.rel))
		if err != nil {
			t.Fatalf("missing repo file %s: %v", rf.rel, err)
		}
		benignCases = append(benignCases, benignCase{rf.name, chatContent(string(data))})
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
