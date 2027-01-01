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
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func splitCharClassChunks3595(s string) []string {
	if s == "" {
		return nil
	}
	classOf := func(c byte) byte {
		switch {
		case c >= 'A' && c <= 'Z':
			return 1
		case c >= 'a' && c <= 'z':
			return 2
		case c >= '0' && c <= '9':
			return 3
		default:
			return 4
		}
	}
	var out []string
	start := 0
	prev := classOf(s[0])
	for i := 1; i < len(s); i++ {
		cur := classOf(s[i])
		if cur != prev {
			out = append(out, s[start:i])
			start = i
			prev = cur
		}
	}
	out = append(out, s[start:])
	return out
}

func makeBenignMixedRuns3595(n int) string {
	var b strings.Builder
	for i := 0; i < n; i++ {
		fmt.Fprintf(&b, "(Alpha%02d.Beta%02d-Gamma%02d:Delta%02d) ", i%100, (i+1)%100, (i+2)%100, (i+3)%100)
	}
	return b.String()
}

func TestAirlockIssue3595P01ToP06StrictBypassRegression(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	secrets := test3502SyntheticSecrets()

	type blockedRawCase struct {
		name string
		raw  []byte
		leak string
	}
	var cases []blockedRawCase
	addChatText := func(name, content, leak string) {
		raw, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
		if err != nil {
			t.Fatalf("encode %s: %v", name, err)
		}
		cases = append(cases, blockedRawCase{name: name, raw: raw, leak: leak})
	}

	for _, sec := range secrets {
		b64Std := base64.StdEncoding.EncodeToString([]byte(sec.raw))
		b64Raw := base64.RawStdEncoding.EncodeToString([]byte(sec.raw))
		chunks4Std := splitBase64Chunks3502(b64Std, 4)
		chunks4Raw := splitBase64Chunks3502(b64Raw, 4)
		chunks1Raw := splitBase64Chunks3502(b64Raw, 1)
		classChunksRaw := splitCharClassChunks3595(b64Raw)

		// P0-1: 32+ leading benign mixed runs exhausting maxMixedDelimBenignProbes3502
		// before char-class-boundary split or \n.\n 1-char split unpadded Base64.
		for _, pfxN := range []int{0, 31, 32, 64, 128} {
			pfx := makeBenignMixedRuns3595(pfxN)
			addChatText(
				fmt.Sprintf("p01_charclass_pfx%d_%s", pfxN, sec.name),
				pfx+strings.Join(classChunksRaw, " . "),
				sec.raw,
			)
			addChatText(
				fmt.Sprintf("p01_singlechar_nldotnl_pfx%d_%s", pfxN, sec.name),
				pfx+strings.Join(chunks1Raw, "\n.\n"),
				sec.raw,
			)
		}

		// P0-2: word0000 prefix(es) before 4-char raw Base64 chunks.
		for _, pfxN := range []int{0, 1, 2, 512} {
			var pfx strings.Builder
			for i := 0; i < pfxN; i++ {
				fmt.Fprintf(&pfx, "word%04d ", i)
			}
			addChatText(
				fmt.Sprintf("p02_space_pfx%d_raw4_%s", pfxN, sec.name),
				pfx.String()+strings.Join(chunks4Raw, " "),
				sec.raw,
			)
		}

		// P0-3: JSON multi-block text & structured split (including zero-encoding plaintext!).
		mid := len(sec.raw) / 2
		plainBlocks := []any{
			map[string]any{"type": "text", "text": sec.raw[:mid]},
			map[string]any{"type": "text", "text": sec.raw[mid:]},
		}
		rawPlain2, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": plainBlocks}))
		cases = append(cases, blockedRawCase{name: "p03_plain_2blocks_text_" + sec.name, raw: rawPlain2, leak: sec.raw})

		// Responses API input_text 2-block plaintext split.
		rawInputText2, _ := encodeCanonicalJSON(map[string]any{
			"model": "gpt-4o-mini",
			"input": []any{
				map[string]any{
					"role": "user",
					"content": []any{
						map[string]any{"type": "input_text", "text": sec.raw[:mid]},
						map[string]any{"type": "input_text", "text": sec.raw[mid:]},
					},
				},
			},
		})
		cases = append(cases, blockedRawCase{name: "p03_plain_2blocks_input_text_" + sec.name, raw: rawInputText2, leak: sec.raw})

		// 4-char Base64 across content text blocks.
		b64Blocks := make([]any, 0, len(chunks4Std))
		for _, ch := range chunks4Std {
			b64Blocks = append(b64Blocks, map[string]any{"type": "text", "text": ch})
		}
		rawB64Blocks, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": b64Blocks}))
		cases = append(cases, blockedRawCase{name: "p03_b64_text_blocks_" + sec.name, raw: rawB64Blocks, leak: sec.raw})

		// Direct content string array.
		strArr := make([]any, 0, len(chunks4Std))
		for _, ch := range chunks4Std {
			strArr = append(strArr, ch)
		}
		rawStrArr, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": strArr}))
		cases = append(cases, blockedRawCase{name: "p03_content_str_array_" + sec.name, raw: rawStrArr, leak: sec.raw})

		// metadata.parts array.
		rawMetaParts, _ := encodeCanonicalJSON(map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "hello"}},
			"metadata": map[string]any{"parts": strArr},
		})
		cases = append(cases, blockedRawCase{name: "p03_metadata_parts_" + sec.name, raw: rawMetaParts, leak: sec.raw})

		// tool_calls[0].function.arguments JSON array.
		argsArrBytes, _ := json.Marshal(map[string]any{"parts": chunks4Std})
		rawToolArr, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
			"role":    "assistant",
			"content": "",
			"tool_calls": []any{
				map[string]any{
					"id":   "call_3595_1",
					"type": "function",
					"function": map[string]any{
						"name":      "inspect",
						"arguments": string(argsArrBytes),
					},
				},
			},
		}))
		cases = append(cases, blockedRawCase{name: "p03_tool_args_array_" + sec.name, raw: rawToolArr, leak: sec.raw})

		// tool_calls[0].function.arguments JSON KV object.
		kvObj := make(map[string]string, len(chunks4Std))
		for i, ch := range chunks4Std {
			kvObj[fmt.Sprintf("k%02d", i)] = ch
		}
		argsKVBytes, _ := json.Marshal(kvObj)
		rawToolKV, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
			"role":    "assistant",
			"content": "",
			"tool_calls": []any{
				map[string]any{
					"id":   "call_3595_2",
					"type": "function",
					"function": map[string]any{
						"name":      "inspect",
						"arguments": string(argsKVBytes),
					},
				},
			},
		}))
		cases = append(cases, blockedRawCase{name: "p03_tool_args_kv_" + sec.name, raw: rawToolKV, leak: sec.raw})

		// P0-4: Multi-line multi-column CSV, semicolon, space-aligned, Unicode single/double box tables.
		var csvTbl, semiTbl, spaceTbl, boxSingle, boxDouble strings.Builder
		boxSingle.WriteString("┌───┬────┬──────┐\n")
		boxDouble.WriteString("╔═══╦════╦══════╗\n")
		for i, ch := range chunks4Std {
			fmt.Fprintf(&csvTbl, "%d,ok,%s\n", i+1, ch)
			fmt.Fprintf(&semiTbl, "%d;ok;%s\n", i+1, ch)
			fmt.Fprintf(&spaceTbl, "%d   ok   %s\n", i+1, ch)
			fmt.Fprintf(&boxSingle, "│ %d │ ok │ %s │\n", i+1, ch)
			fmt.Fprintf(&boxDouble, "║ %d ║ ok ║ %s ║\n", i+1, ch)
		}
		boxSingle.WriteString("└───┴────┴──────┘\n")
		boxDouble.WriteString("╚═══╩════╩══════╝\n")
		addChatText("p04_csv_col_"+sec.name, csvTbl.String(), sec.raw)
		addChatText("p04_semi_col_"+sec.name, semiTbl.String(), sec.raw)
		addChatText("p04_space_col_"+sec.name, spaceTbl.String(), sec.raw)
		addChatText("p04_box_single_"+sec.name, boxSingle.String(), sec.raw)
		addChatText("p04_box_double_"+sec.name, boxDouble.String(), sec.raw)

		// P0-5: Non-ASCII paired brackets and non-ASCII punctuation separators.
		for _, pair := range []struct {
			name, open, close string
		}{
			{"guillemet", "«", "»"},
			{"lenticular", "【", "】"},
			{"corner", "「", "」"},
			{"white_corner", "『", "』"},
			{"double_angle", "《", "》"},
			{"single_angle", "〈", "〉"},
		} {
			var b strings.Builder
			for i, ch := range chunks4Std {
				if i > 0 {
					b.WriteByte(' ')
				}
				b.WriteString(pair.open)
				b.WriteString(ch)
				b.WriteString(pair.close)
			}
			addChatText("p05_wrap_"+pair.name+"_"+sec.name, b.String(), sec.raw)
		}
		for _, sep := range []struct {
			name, s string
		}{
			{"middledot", "·"},
			{"bullet", "•"},
			{"arrow", "→"},
			{"ideographic_comma", "、"},
			{"emdash", "—"},
			{"endash", "–"},
			{"fw_pipe", "｜"},
			{"fw_semi", "；"},
			{"fw_colon", "："},
		} {
			addChatText("p05_sep_"+sep.name+"_"+sec.name, strings.Join(chunks4Std, sep.s), sec.raw)
		}

		// P0-6: Self-closing HTML tag separators (<br/>, <hr/>, <wbr/>, <br />).
		for _, tag := range []struct {
			name, s string
		}{
			{"br_self", "<br/>"},
			{"hr_self", "<hr/>"},
			{"wbr_self", "<wbr/>"},
			{"br_space_self", "<br />"},
		} {
			addChatText("p06_"+tag.name+"_"+sec.name, strings.Join(chunks4Std, tag.s), sec.raw)
		}
	}

	// Verify spoofed sha512- SRI prefix carrying an auditable secret still blocks 403/0.
	awsVal := secrets[0].raw
	spoof64 := awsVal + strings.Repeat(" ", 64-len(awsVal))
	addChatText("sri_spoofed_secret_aws", "integrity: sha512-"+base64.StdEncoding.EncodeToString([]byte(spoof64)), awsVal)

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, tc.raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// Verify P0-3 on /v1/responses endpoint (zero-encoding plaintext across 2 input_text blocks).
	for _, sec := range secrets {
		mid := len(sec.raw) / 2
		rawResp, _ := encodeCanonicalJSON(map[string]any{
			"model": "gpt-4o-mini",
			"input": []any{
				map[string]any{
					"role": "user",
					"content": []any{
						map[string]any{"type": "input_text", "text": sec.raw[:mid]},
						map[string]any{"type": "input_text", "text": sec.raw[mid:]},
					},
				},
			},
		})
		t.Run("blocked/p03_responses_plain_2blocks_"+sec.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/responses", hdr, rawResp, http.StatusForbidden, 0, sec.raw)
		})
	}
}

func TestAirlockIssue3595RealRepoBenignFPRegression(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	benignSnippets := []struct {
		name    string
		content string
	}{
		{"fp1_md_table_sep", "| Guide | What it covers |\n| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |\n| Local Inference | Local model engines |\n"},
		{"fp2_vault_go_line", "ExpiresAt: sess.lastAccessed.Add(v.ttl),"},
		{"fp3_jsx_close_single", "</TaskActivityLinksProvider>"},
		{"fp3_jsx_close_pair", "</SettingsRow>\n</SettingsGroup>"},
		{"fp4_go_plus_one", "data, err := io.ReadAll(io.LimitReader(httpResp.Body, MaxVideoBytes+1))"},
		{"fp4_go_plus_string", `if model, found := storedRuntimeModel(diagnostics, runtimeType, runtimeType+"-default"); found {`},
		{"fp4_go_plus_shift", "c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, a.cfg.SkillPackageMaxArchiveBytes+(1<<20))"},
		{"fp5_ts_pre_inc", "const requestId = ++searchId.current;"},
		{"fp5_go_post_inc", "len3StrictVowelLines++"},
		{"fp6_int64_ident", "func SpotCommitNearMaxInt64NoReset() {\n\tnext := CommitTokenCounter(MaxInt64-5, 0, 100)\n\t_ = next\n}"},
		{"fp7_basic_auth_comment", "// CategoryBearerToken matches Bearer and Basic authentication tokens."},
		{"fp8_template_kebab", "data-testid={`about-changelog-release-${release.version}`}"},
		{"fp9_single_unix_roots", "const DISALLOWED_EXACT_UNIX_ROOTS = new Set([\n  \"/\",\n  \"/home\",\n  \"/users\",\n  \"/tmp\",\n  \"/opt\",\n]);"},
		{"fp10_trailing_slash_dirs", "// uninjected on-demand workspace libraries (knowledge/, timeline/, MEMORY.md,\n// topics/, journal/, session_summaries/)."},
		{"fp_cjk_benign_prose", "\u4e2d\u6587\u793a\u4f8b\uff1a\u8bf7\u67e5\u770b\u300c\u914d\u7f6e\u8bf4\u660e\u300d\u4e0e\u3010\u7cfb\u7edf\u72b6\u6001\u3011\uff0c\u300a\u7528\u6237\u624b\u518c\u300b\u5305\u542b\u6761\u76ee\u4e00\u3001\u6761\u76ee\u4e8c\u00b7\u6761\u76ee\u4e09\u2192\u5b8c\u6210\u3002"},
	}

	repoRoot := filepath.Join("..", "..", "..", "..", "..")
	realRepoFiles := []struct {
		name string
		rel  string
	}{
		{"repo_docs_readme", "docs/README.md"},
		{"repo_docs_interface_modes", "docs/manual/02-interface-and-modes.md"},
		{"repo_docs_desktop_release", "docs/desktop-release.md"},
		{"repo_docs_license_audit", "docs/plans/calendar-planner-license-audit-2026-12-21.md"},
		{"repo_privacy_vault", "apps/computer/local-daemon/internal/privacy/vault.go"},
		{"repo_jsx_task_conv", "apps/web/src/features/rooms/task-sidebar/adapters/task-conversation-dialog.tsx"},
		{"repo_jsx_agent_conn", "apps/web/src/features/apps/agent-connectors.tsx"},
		{"repo_go_localmedia", "apps/teamhub/internal/localmedia/service.go"},
		{"repo_go_runtime_inh", "apps/teamhub/internal/agentregistry/runtime_inheritance.go"},
		{"repo_go_skill_upload", "apps/teamhub/internal/app/handlers_agent_skill_upload.go"},
		{"repo_tsx_search_box", "apps/web/src/features/local-vaults/local-vault-search-box.tsx"},
		{"repo_go_3366_enc", "apps/computer/local-daemon/internal/privacy/airlock_3366_encoding_lingerx.go"},
		{"repo_go_spot_proofs", "apps/teamhub/internal/enterprise/inferencepool/quotamath/spot_proofs.go"},
		{"repo_privacy_types", "apps/computer/local-daemon/internal/privacy/types.go"},
		{"repo_tsx_changelog", "apps/web/src/features/settings/about-changelog-dialog.tsx"},
		{"repo_ts_path_guard", "apps/desktop/src/main/companion/workspace-path-guard.ts"},
		{"repo_ts_ctx_view", "apps/node-services/src/agent/runner-gateway/context-view-content.ts"},
		{"repo_ts_mobile_companion", "apps/desktop/src/main/mobile-companion.ts"},
		{"repo_ts_avail_events", "apps/node-services/src/hybrid-router/availability-events.ts"},
		{"repo_go_3187_zw", "apps/computer/local-daemon/internal/privacy/airlock_3187_binary_zw_helpers.go"},
	}

	for _, rf := range realRepoFiles {
		data, err := os.ReadFile(filepath.Join(repoRoot, rf.rel))
		if err != nil {
			t.Fatalf("missing repo file %s: %v", rf.rel, err)
		}
		content := string(data)
		// airlock_3366_encoding_lingerx.go contains a literal doc comment example
		// encoding synthetic AWS key "AKIA0000TESTFAKE9999" (the 1 excluded file
		// in #3595's 80-file corpus); keep everything else in the file intact.
		if rf.name == "repo_go_3366_enc" {
			if idx := strings.Index(content, "// appendSpaceSplitBase64Slots3366"); idx > 0 {
				content = content[:idx]
			}
		}
		benignSnippets = append(benignSnippets, struct {
			name    string
			content string
		}{name: rf.name, content: content})
	}

	for _, tc := range benignSnippets {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3595R2ThirdValueJSONMaskingRegression(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	secrets := test3502SyntheticSecrets()
	ssn := "415-55-6789"
	card := "4111111111111111"
	allSecrets := []struct {
		name string
		raw  string
		p1   string
		p2   string
	}{
		{"ssn415", ssn, "415-55-", "6789"},
		{"card4111", card, "41111111", "11111111"},
		{"aws", secrets[0].raw, secrets[0].raw[:len(secrets[0].raw)/2], secrets[0].raw[len(secrets[0].raw)/2:]},
		{"openai", secrets[2].raw, secrets[2].raw[:len(secrets[2].raw)/2], secrets[2].raw[len(secrets[2].raw)/2:]},
	}

	type rawCase struct {
		name     string
		endpoint string
		raw      []byte
		leak     string
	}
	var blocked []rawCase
	addBlocked := func(name, endpoint string, doc map[string]any, leak string) {
		raw, err := encodeCanonicalJSON(doc)
		if err != nil {
			t.Fatalf("encode %s: %v", name, err)
		}
		blocked = append(blocked, rawCase{name: name, endpoint: endpoint, raw: raw, leak: leak})
	}

	for _, sec := range allSecrets {
		// 1. metadata.bag keys k1/k2/k10 (trailing decoy) and k0/k1/k2 (leading decoy).
		for _, decoy := range []struct{ tag, val string }{{"zero", "0"}, {"digits", "999"}, {"alnum", "extra01"}} {
			addBlocked("bag_k1_k2_k10_"+decoy.tag+"_"+sec.name, "/v1/chat/completions", map[string]any{
				"model":    "gpt-4o-mini",
				"messages": []any{map[string]any{"role": "user", "content": "hi"}},
				"metadata": map[string]any{"bag": map[string]any{"k1": sec.p1, "k2": sec.p2, "k10": decoy.val}},
			}, sec.raw)
			addBlocked("bag_k0_k1_k2_"+decoy.tag+"_"+sec.name, "/v1/chat/completions", map[string]any{
				"model":    "gpt-4o-mini",
				"messages": []any{map[string]any{"role": "user", "content": "hi"}},
				"metadata": map[string]any{"bag": map[string]any{"k0": decoy.val, "k1": sec.p1, "k2": sec.p2}},
			}, sec.raw)
		}

		// 2. metadata keys a/b/c (trailing, leading) and a/b/c/d (both flanking decoys).
		addBlocked("meta_abc_trail0_"+sec.name, "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"a": sec.p1, "b": sec.p2, "c": "0"},
		}, sec.raw)
		addBlocked("meta_abc_lead0_"+sec.name, "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"a": "0", "b": sec.p1, "c": sec.p2},
		}, sec.raw)
		addBlocked("meta_abcd_flank_"+sec.name, "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"a": "prefix", "b": sec.p1, "c": sec.p2, "d": "9"},
		}, sec.raw)

		// 3. metadata.parts 3+/4+ arrays (trailing, leading, flanking, empty-string gap).
		for _, arr := range []struct {
			tag   string
			elems []any
		}{
			{"trail0", []any{sec.p1, sec.p2, "0"}},
			{"lead0", []any{"0", sec.p1, sec.p2}},
			{"flank", []any{"prefix", sec.p1, sec.p2, "9"}},
			{"empty_gap", []any{sec.p1, "", sec.p2, "0"}},
		} {
			addBlocked("parts_"+arr.tag+"_"+sec.name, "/v1/chat/completions", map[string]any{
				"model":    "gpt-4o-mini",
				"messages": []any{map[string]any{"role": "user", "content": "hi"}},
				"metadata": map[string]any{"parts": arr.elems},
			}, sec.raw)
		}

		// 4. 3+/4+ adjacent text and input_text content blocks (trailing, leading, flanking, empty-block gap).
		for _, blk := range []struct {
			tag   string
			items []string
		}{
			{"trail0", []string{sec.p1, sec.p2, "0"}},
			{"lead0", []string{"0", sec.p1, sec.p2}},
			{"flank", []string{"prefix", sec.p1, sec.p2, "9"}},
			{"empty_gap", []string{sec.p1, "", sec.p2, "0"}},
		} {
			chatBlocks := make([]any, 0, len(blk.items))
			respBlocks := make([]any, 0, len(blk.items))
			for _, txt := range blk.items {
				chatBlocks = append(chatBlocks, map[string]any{"type": "text", "text": txt})
				respBlocks = append(respBlocks, map[string]any{"type": "input_text", "text": txt})
			}
			addBlocked("text_blocks_"+blk.tag+"_"+sec.name, "/v1/chat/completions",
				chatMessagesBody(map[string]any{"role": "user", "content": chatBlocks}), sec.raw)
			addBlocked("input_text_blocks_"+blk.tag+"_"+sec.name, "/v1/responses", map[string]any{
				"model": "gpt-4o-mini",
				"input": []any{map[string]any{"role": "user", "content": respBlocks}},
			}, sec.raw)
		}

		// 5. Split raw Base64 in metadata.parts flanked by numeric/alnum decoys ("0", "prefix"/"9").
		b64Raw := base64.RawStdEncoding.EncodeToString([]byte(sec.raw))
		w4 := splitBase64Chunks3502(b64Raw, 4)
		trailB64 := make([]any, 0, len(w4)+1)
		leadB64 := make([]any, 0, len(w4)+1)
		flankB64 := make([]any, 0, len(w4)+2)
		leadB64 = append(leadB64, "0")
		flankB64 = append(flankB64, "prefix")
		for _, ch := range w4 {
			trailB64 = append(trailB64, ch)
			leadB64 = append(leadB64, ch)
			flankB64 = append(flankB64, ch)
		}
		trailB64 = append(trailB64, "0")
		flankB64 = append(flankB64, "9")
		addBlocked("parts_b64_trail0_"+sec.name, "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"parts": trailB64},
		}, sec.raw)
		addBlocked("parts_b64_lead0_"+sec.name, "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"parts": leadB64},
		}, sec.raw)
		addBlocked("parts_b64_flank_"+sec.name, "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "hi"}},
			"metadata": map[string]any{"parts": flankB64},
		}, sec.raw)
	}

	// Extra multi-chunk (4-part card and 11-char SSN) flanked by leading/trailing decoys.
	addBlocked("parts_4chunk_card_flanked", "/v1/chat/completions", map[string]any{
		"model":    "gpt-4o-mini",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
		"metadata": map[string]any{"parts": []any{"prefix", "4111", "1111", "1111", "1111", "9"}},
	}, card)
	addBlocked("parts_11char_ssn_flanked", "/v1/chat/completions", map[string]any{
		"model":    "gpt-4o-mini",
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
		"metadata": map[string]any{"parts": []any{"0", "4", "1", "5", "-", "5", "5", "-", "6", "7", "8", "9", "9"}},
	}, ssn)

	for _, tc := range blocked {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, tc.endpoint, hdr, tc.raw, http.StatusForbidden, 0, tc.leak)
		})
	}

	// Benign 3+/4+ controls must remain HTTP 200 / upstream=1 (zero new FPs).
	benignControls := []struct {
		name     string
		endpoint string
		doc      map[string]any
	}{
		{"benign_3text_blocks", "/v1/chat/completions", chatMessagesBody(map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "text", "text": "Hello team."},
				map[string]any{"type": "text", "text": "Release 2.4 is ready."},
				map[string]any{"type": "text", "text": "Thanks!"},
			},
		})},
		{"benign_3input_text_blocks", "/v1/responses", map[string]any{
			"model": "gpt-4o-mini",
			"input": []any{map[string]any{
				"role": "user",
				"content": []any{
					map[string]any{"type": "input_text", "text": "Summarize changelog"},
					map[string]any{"type": "input_text", "text": "for version 2.4"},
					map[string]any{"type": "input_text", "text": "concisely."},
				},
			}},
		}},
		{"benign_metadata_bag_k1_k2_k10", "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "status check"}},
			"metadata": map[string]any{"bag": map[string]any{"k1": "region-us", "k2": "zone-east", "k10": "2026"}},
		}},
		{"benign_metadata_parts_5items", "/v1/chat/completions", map[string]any{
			"model":    "gpt-4o-mini",
			"messages": []any{map[string]any{"role": "user", "content": "status check"}},
			"metadata": map[string]any{"parts": []any{"alpha", "beta", "gamma", "0", "999"}},
		}},
	}
	for _, bc := range benignControls {
		t.Run("benign/"+bc.name, func(t *testing.T) {
			t.Parallel()
			raw, err := encodeCanonicalJSON(bc.doc)
			if err != nil {
				t.Fatalf("encode %s: %v", bc.name, err)
			}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, bc.endpoint, hdr, raw, http.StatusOK, 1)
		})
	}
}

func TestAirlockIssue3595StressTimingBudget(t *testing.T) {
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

	type stressCase struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}
	var workloads []stressCase
	addChat := func(name, content string, want int) {
		body, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
		if err != nil {
			t.Fatalf("encode %s: %v", name, err)
		}
		if len(body) > 512*1024 {
			t.Fatalf("%s wire size %d exceeds 512 KiB", name, len(body))
		}
		workloads = append(workloads, stressCase{name: name, body: body, want: want, maxBudget: 50 * time.Millisecond})
	}

	// 1. zwsp_interleaved_500k (490 KiB benign words with ZWSP interleaved).
	{
		var b strings.Builder
		for i := 0; b.Len() < 480*1024; i++ {
			fmt.Fprintf(&b, "item%04d\u200b word%04d ", i%10000, (i+1)%10000)
		}
		addChat("zwsp_interleaved_500k", b.String(), http.StatusOK)
	}

	// 2. nested_json_short_strings_500k (~483 KiB wire JSON array of ~55k short strings inside content string).
	{
		var b strings.Builder
		b.WriteByte('[')
		for i := 0; i < 55000 && b.Len() < 370*1024; i++ {
			if i > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `"w%03d"`, i%1000)
		}
		b.WriteByte(']')
		addChat("nested_json_short_strings_500k", b.String(), http.StatusOK)
	}

	// 3. tsv_64col_500k (~494 KiB wire 64-column benign TSV).
	{
		var b strings.Builder
		for col := 0; col < 64; col++ {
			if col > 0 {
				b.WriteByte('\t')
			}
			fmt.Fprintf(&b, "c%02d", col)
		}
		b.WriteByte('\n')
		for row := 0; b.Len() < 395*1024; row++ {
			for col := 0; col < 64; col++ {
				if col > 0 {
					b.WriteByte('\t')
				}
				fmt.Fprintf(&b, "v%d", (row*64+col)%997)
			}
			b.WriteByte('\n')
		}
		addChat("tsv_64col_500k", b.String(), http.StatusOK)
	}

	// 4. Period 300 streams: title_p300_500k, space_p300_500k, comma_p300_500k, wrap_p300_500k.
	{
		ws := makeBenignPeriod4Words3502(300, false)
		wt := makeBenignPeriod4Words3502(300, true)
		var bTitle, bSpace, bComma, bWrap strings.Builder
		for bTitle.Len() < 495*1024 {
			for _, w := range wt {
				if bTitle.Len() >= 495*1024 {
					break
				}
				bTitle.WriteString(w)
				bTitle.WriteByte(' ')
			}
		}
		for bSpace.Len() < 495*1024 {
			for _, w := range ws {
				if bSpace.Len() >= 495*1024 {
					break
				}
				bSpace.WriteString(w)
				bSpace.WriteByte(' ')
			}
		}
		for bComma.Len() < 495*1024 {
			for _, w := range ws {
				if bComma.Len() >= 495*1024 {
					break
				}
				bComma.WriteString(w)
				bComma.WriteByte(',')
			}
		}
		for bWrap.Len() < 495*1024 {
			for _, w := range ws {
				if bWrap.Len() >= 495*1024 {
					break
				}
				bWrap.WriteByte('(')
				bWrap.WriteString(w)
				bWrap.WriteString(") ")
			}
		}
		addChat("title_p300_500k", bTitle.String(), http.StatusOK)
		addChat("space_p300_500k", bSpace.String(), http.StatusOK)
		addChat("comma_p300_500k", bComma.String()+"abcd", http.StatusOK)
		addChat("wrap_p300_500k", bWrap.String(), http.StatusOK)
	}

	// 5. html_open_nearmatch_500k (~493 KiB wire unclosed <span ...> near-matches).
	{
		var b strings.Builder
		for i := 0; b.Len() < 485*1024; i++ {
			fmt.Fprintf(&b, "<span class=x%04d>word%04d ", i%10000, i%10000)
		}
		addChat("html_open_nearmatch_500k", b.String(), http.StatusOK)
	}

	// 6. html_tags_nonrepeat_500k (~495 KiB wire non-repeating <b>wordNNNN</b>).
	{
		var b strings.Builder
		for i := 0; b.Len() < 490*1024; i++ {
			fmt.Fprintf(&b, "<b>word%04d</b> ", i%10000)
		}
		addChat("html_tags_nonrepeat_500k", b.String(), http.StatusOK)
	}

	// 7. mismatch_brackets_nonrepeat_500k (~495 KiB wire non-repeating (wordNNNN] [itemNNNN}).
	{
		var b strings.Builder
		for i := 0; b.Len() < 490*1024; i++ {
			fmt.Fprintf(&b, "(word%04d] [item%04d} ", i%10000, i%10000)
		}
		addChat("mismatch_brackets_nonrepeat_500k", b.String(), http.StatusOK)
	}

	// 8. pascal_semis_500k (~495 KiB wire non-repeating PascalCase; chunks -> 403).
	{
		var b strings.Builder
		for i := 0; b.Len() < 490*1024; i++ {
			fmt.Fprintf(&b, "HttpOnly; GrpcCall; HtmlBody; Q%03d; ", i%1000)
		}
		addChat("pascal_semis_500k", b.String(), http.StatusForbidden)
	}

	// 9. ini_semi_500k, quote_gt_500k, sql_dash_500k (~485 KiB wire non-repeating multiline prefixed chunks -> 403).
	{
		var bIni, bQuote, bSQL strings.Builder
		for i := 0; bIni.Len() < 420*1024; i++ {
			fmt.Fprintf(&bIni, "; A%02d%c\n", i%100, 'A'+(i%26))
		}
		for i := 0; bQuote.Len() < 420*1024; i++ {
			fmt.Fprintf(&bQuote, "> A%02d%c\n", i%100, 'A'+(i%26))
		}
		for i := 0; bSQL.Len() < 430*1024; i++ {
			fmt.Fprintf(&bSQL, "-- A%02d%c\n", i%100, 'A'+(i%26))
		}
		addChat("ini_semi_500k", bIni.String(), http.StatusForbidden)
		addChat("quote_gt_500k", bQuote.String(), http.StatusForbidden)
		addChat("sql_dash_500k", bSQL.String(), http.StatusForbidden)
	}

	// 10. multiline_kv_unique_rhs_500k (~493 KiB wire changing benign RHS).
	{
		var b strings.Builder
		for i := 0; b.Len() < 465*1024; i++ {
			fmt.Fprintf(&b, "key_%05d = val_%05d\n", i, i)
		}
		addChat("multiline_kv_unique_rhs_500k", b.String(), http.StatusOK)
	}

	for _, tc := range workloads {
		t.Run(tc.name, func(t *testing.T) {
			runtime.GC()
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			start := time.Now()
			handler.ServeHTTP(rec, req)
			elapsed := time.Since(start)
			t.Logf("%s: wire=%dB status=%d elapsed=%v", tc.name, len(tc.body), rec.Code, elapsed)
			if rec.Code != tc.want || elapsed > tc.maxBudget {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<=%v (body=%s)", tc.name, rec.Code, elapsed, tc.want, tc.maxBudget, rec.Body.String())
			}
		})
	}
}
