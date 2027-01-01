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
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func splitBase64Chunks3502(s string, width int) []string {
	var out []string
	for i := 0; i < len(s); i += width {
		end := min(i+width, len(s))
		out = append(out, s[i:end])
	}
	return out
}

func test3502SyntheticOpenAIKey() string {
	return "sk-" + "proj-TestFakeKey3502AlphaBetaGamma012345"
}

func test3502SyntheticSecrets() []struct {
	name string
	raw  string
} {
	return []struct {
		name string
		raw  string
	}{
		{"aws", test3236SyntheticAWSKey()},
		{"ssn415", "415-55-6789"},
		{"openai", test3502SyntheticOpenAIKey()},
	}
}

func TestAirlockIssue3502P01ToP06StrictBypassRegression(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	secrets := test3502SyntheticSecrets()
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
		name    string
		content string
		leak    string
	}
	var cases []blockedCase

	for _, sec := range secrets {
		b64Std := base64.StdEncoding.EncodeToString([]byte(sec.raw))
		b64Raw := base64.RawStdEncoding.EncodeToString([]byte(sec.raw))
		chunks4 := splitBase64Chunks3502(b64Std, 4)
		chunks4Raw := splitBase64Chunks3502(b64Raw, 4)
		chunks3Raw := splitBase64Chunks3502(b64Raw, 3)

		// P0-1: 5+ repeated delims, 3-char operators, and ~ / * / % / spaced delims.
		for _, d := range p01Delims {
			cases = append(cases, blockedCase{
				name:    "p01_" + d.name + "_" + sec.name,
				content: strings.Join(chunks4, d.sep),
				leak:    sec.raw,
			})
		}

		// P0-2: Two-word PascalCase chaining (R2_pascal_semis) and interleaving (R2_pascal_interleave).
		cases = append(cases,
			blockedCase{
				name:    "p02_r2_pascal_semis_" + sec.name,
				content: strings.Join(pascalDecoys, "; ") + "; " + strings.Join(chunks4, "; "),
				leak:    sec.raw,
			},
			blockedCase{
				name:    "p02_r2_pascal_semis_hdr_" + sec.name,
				content: "Set-Cookie: " + strings.Join(pascalDecoys, "; ") + "; " + strings.Join(chunks4, "; "),
				leak:    sec.raw,
			},
		)
		var interleave []string
		for i, ch := range chunks4 {
			interleave = append(interleave, pascalDecoys[i%len(pascalDecoys)], ch)
		}
		cases = append(cases, blockedCase{
			name:    "p02_r2_pascal_interleave_" + sec.name,
			content: strings.Join(interleave, " "),
			leak:    sec.raw,
		})

		// P0-3: ASCII grid tables (+---+) and TSV (\t).
		var grid, tsv strings.Builder
		grid.WriteString("+------+----+\n")
		for i, ch := range chunks4 {
			fmt.Fprintf(&grid, "| %s | ok |\n+------+----+\n", ch)
			fmt.Fprintf(&tsv, "%d\tok\t%s\n", i+1, ch)
		}
		cases = append(cases,
			blockedCase{name: "p03_ascii_grid_" + sec.name, content: grid.String(), leak: sec.raw},
			blockedCase{name: "p03_tsv_" + sec.name, content: tsv.String(), leak: sec.raw},
		)

		// P0-4: INI semicolon comment prefix (; <chunk>\n).
		var iniComment strings.Builder
		for _, ch := range chunks4 {
			fmt.Fprintf(&iniComment, "; %s\n", ch)
		}
		cases = append(cases, blockedCase{
			name:    "p04_ini_semi_comment_" + sec.name,
			content: iniComment.String(),
			leak:    sec.raw,
		})

		// P0-5: Mismatched brackets (<chunk>] and lowercase HTML tags <b><chunk></b>.
		var misBrkt, htmlB, htmlSpan, htmlMultiline strings.Builder
		for i, ch := range chunks4 {
			if i > 0 {
				misBrkt.WriteByte(' ')
				htmlB.WriteByte(' ')
			}
			fmt.Fprintf(&misBrkt, "(%s]", ch)
			fmt.Fprintf(&htmlB, "<b>%s</b>", ch)
			fmt.Fprintf(&htmlSpan, "<span>%s</span>", ch)
			fmt.Fprintf(&htmlMultiline, "<i>%s</i>\n", ch)
		}
		cases = append(cases,
			blockedCase{name: "p05_mismatched_bracket_" + sec.name, content: misBrkt.String(), leak: sec.raw},
			blockedCase{name: "p05_html_b_spaced_" + sec.name, content: htmlB.String(), leak: sec.raw},
			blockedCase{name: "p05_html_span_compact_" + sec.name, content: htmlSpan.String(), leak: sec.raw},
			blockedCase{name: "p05_html_i_multiline_" + sec.name, content: htmlMultiline.String(), leak: sec.raw},
		)

		// P0-6: Short '-'/'_'/'/' separated printable Base64 secrets.
		cases = append(cases,
			blockedCase{name: "p06_r6_seg4_dash_" + sec.name, content: strings.Join(chunks4Raw, "-"), leak: sec.raw},
			blockedCase{name: "p06_r6_seg4_under_" + sec.name, content: strings.Join(chunks4Raw, "_"), leak: sec.raw},
			blockedCase{name: "p06_r6_seg4_slash_" + sec.name, content: strings.Join(chunks4Raw, "/"), leak: sec.raw},
			blockedCase{name: "p06_r6_seg3_slash_" + sec.name, content: strings.Join(chunks3Raw, "/"), leak: sec.raw},
		)

		// Grok 4.7 R1 follow-up probes: multi-char/mixed -/_///.//: and
		// space-padded dot/sep delimiters across both StdEncoding w4 and RawStdEncoding w3.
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
		mixedDelims := []struct {
			name string
			sep  string
		}{
			{"dash_slash", "-/"},
			{"slash_dash", "/-"},
			{"dash_under", "-_"},
			{"under_dash", "_-"},
			{"under_slash", "_/"},
			{"slash_under", "/_"},
			{"slash_colon", "/:"},
			{"colon_slash", ":/"},
			{"dash_dot", "-."},
			{"dot_dash", ".-"},
			{"slash_dot", "/."},
			{"dot_slash", "./"},
			{"space_dot_space", " . "},
			{"dot_space", ". "},
			{"space_dot", " ."},
			{"space_dash_space", " - "},
			{"space_slash_space", " / "},
			{"space_under_space", " _ "},
			{"space_dash_slash_space", " -/ "},
			{"space_slash_dash_space", " /- "},
			{"space_dbl_dash_space", " -- "},
			{"space_dbl_slash_space", " // "},
			{"space_dbl_under_space", " __ "},
			// Grok 4.7 R2 mixed space + punctuation + Base64-sep probes:
			{"space_dash_dot", " -."},
			{"dot_dash_space", ".- "},
			{"dot_slash_space", "./ "},
			{"space_slash_dot", " /."},
			{"dash_space_dot", "- ."},
			{"space_dot_under_dash", " ._-"},
			{"colon_slash_dot", ":/."},
			{"pipe_dot", "|."},
			{"semi_space_dot", "; ."},
			{"comma_space", ", "},
			{"space_under_dot", " _."},
			{"dot_under_space", "._ "},
			{"colon_slash_space", ":/ "},
			{"dot_nl", ".\n"},
			{"slash_nl", "/\n"},
		}
		var chunksVar []string
		widths := []int{3, 4, 5, 2, 4, 3}
		for pos, wi := 0, 0; pos < len(b64Raw); wi++ {
			w := widths[wi%len(widths)]
			end := min(pos+w, len(b64Raw))
			chunksVar = append(chunksVar, b64Raw[pos:end])
			pos = end
		}
		for _, wCase := range []struct {
			tag    string
			chunks []string
		}{
			{"w4", chunks4},
			{"w3", chunks3Raw},
			{"wVar", chunksVar},
		} {
			for _, d := range mixedDelims {
				cases = append(cases, blockedCase{
					name:    "r2_" + wCase.tag + "_" + d.name + "_" + sec.name,
					content: strings.Join(wCase.chunks, d.sep),
					leak:    sec.raw,
				})
			}
			cases = append(cases,
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_dash_slash_" + sec.name,
					content: joinAlt(wCase.chunks, []string{"-", "/"}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_slash_dot_" + sec.name,
					content: joinAlt(wCase.chunks, []string{"/", "."}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_dot_slash_" + sec.name,
					content: joinAlt(wCase.chunks, []string{".", "/"}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_dash_dot_" + sec.name,
					content: joinAlt(wCase.chunks, []string{"-", "."}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_under_dot_" + sec.name,
					content: joinAlt(wCase.chunks, []string{"_", "."}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_dash_slash_under_" + sec.name,
					content: joinAlt(wCase.chunks, []string{"-", "/", "_"}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_dash_dot_slash_under_" + sec.name,
					content: joinAlt(wCase.chunks, []string{"-", ".", "/", "_"}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_space_dot_slash_" + sec.name,
					content: joinAlt(wCase.chunks, []string{" ", ".", "/"}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_space_dash_dot_" + sec.name,
					content: joinAlt(wCase.chunks, []string{" ", "-", "."}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_alt_spaced_dot_dash_slash_under_" + sec.name,
					content: joinAlt(wCase.chunks, []string{" . ", " - ", " / ", " _ "}),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_embedded_alt_slash_dot_" + sec.name,
					content: "note: " + joinAlt(wCase.chunks, []string{"/", "."}) + " ok",
					leak:    sec.raw,
				},
				blockedCase{
					name:    "r2_" + wCase.tag + "_embedded_dot_slash_space_" + sec.name,
					content: "please inspect token " + strings.Join(wCase.chunks, "./ ") + " thanks",
					leak:    sec.raw,
				},
			)
		}
	}

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3502R3NewlinePunctStrictBypassRegression(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	secrets := test3502SyntheticSecrets()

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

	type blockedCase struct {
		name    string
		content string
		leak    string
	}
	var cases []blockedCase

	// Core Grok 4.7 R3 newline-wrapped punctuation separators + full structural
	// class of ASCII whitespace + delimiter punctuation runs.
	r3CoreSeps := []struct {
		name string
		sep  string
	}{
		{"nl_dot_nl", "\n.\n"},
		{"nl_colon_nl", "\n:\n"},
		{"nl_pipe_nl", "\n|\n"},
		{"crlf_dot_crlf", "\r\n.\r\n"},
		{"nl_dot_sp_nl", "\n. \n"},
		{"nl_sp_dot_nl", "\n .\n"},
	}
	r3ClassSeps := []struct {
		name string
		sep  string
	}{
		{"nl_dash_nl", "\n-\n"},
		{"nl_slash_nl", "\n/\n"},
		{"nl_under_nl", "\n_\n"},
		{"nl_comma_nl", "\n,\n"},
		{"nl_semi_nl", "\n;\n"},
		{"crlf_dash_crlf", "\r\n-\r\n"},
		{"crlf_colon_crlf", "\r\n:\r\n"},
		{"crlf_pipe_crlf", "\r\n|\r\n"},
		{"crlf_slash_crlf", "\r\n/\r\n"},
		{"sp_nl_dot_nl_sp", " \n.\n "},
		{"nl_sp_dot_sp_nl", "\n . \n"},
		{"nl_dash_dot_nl", "\n-.\n"},
		{"nl_slash_colon_nl", "\n/:\n"},
		{"tab_dot_nl", "\t.\n"},
		{"nl_tab_dot_tab_nl", "\n\t.\t\n"},
		{"sp_crlf_sp_dot_sp_crlf_sp", " \r\n . \r\n "},
		{"cr_dot_cr", "\r.\r"},
		{"dbl_nl_dot_dbl_nl", "\n\n.\n\n"},
		{"nl_eq_nl", "\n=\n"},
		{"crlf_eq_crlf", "\r\n=\r\n"},
		{"eq_nl", "=\n"},
		{"nl_gt_nl", "\n>\n"},
		{"nl_lt_nl", "\n<\n"},
		{"vt_dot_vt", "\v.\v"},
		{"ff_dot_ff", "\f.\f"},
	}

	for _, sec := range secrets {
		b64Std := base64.StdEncoding.EncodeToString([]byte(sec.raw))
		b64Raw := base64.RawStdEncoding.EncodeToString([]byte(sec.raw))

		// Test all 6 core Grok R3 separators across std & raw widths 3 and 4.
		for _, w := range []int{3, 4} {
			for _, encCase := range []struct {
				tag string
				b64 string
			}{
				{"std", b64Std},
				{"raw", b64Raw},
			} {
				chunks := splitBase64Chunks3502(encCase.b64, w)
				for _, d := range r3CoreSeps {
					cases = append(cases, blockedCase{
						name:    fmt.Sprintf("core_%s_w%d_%s_%s", encCase.tag, w, d.name, sec.name),
						content: strings.Join(chunks, d.sep),
						leak:    sec.raw,
					})
				}
			}
		}

		// Test the full structural separator class on std w4 and raw w3, plus
		// widths 2, 5, 6 (std & raw) and width 10/12 on representative seps.
		chunks4Std := splitBase64Chunks3502(b64Std, 4)
		chunks3Raw := splitBase64Chunks3502(b64Raw, 3)
		for _, d := range r3ClassSeps {
			cases = append(cases,
				blockedCase{
					name:    "class_std_w4_" + d.name + "_" + sec.name,
					content: strings.Join(chunks4Std, d.sep),
					leak:    sec.raw,
				},
				blockedCase{
					name:    "class_raw_w3_" + d.name + "_" + sec.name,
					content: strings.Join(chunks3Raw, d.sep),
					leak:    sec.raw,
				},
			)
		}

		for _, w := range []int{2, 5, 6} {
			for _, encCase := range []struct {
				tag string
				b64 string
			}{
				{"std", b64Std},
				{"raw", b64Raw},
			} {
				chunks := splitBase64Chunks3502(encCase.b64, w)
				cases = append(cases,
					blockedCase{
						name:    fmt.Sprintf("width_%s_w%d_nl_dot_nl_%s", encCase.tag, w, sec.name),
						content: strings.Join(chunks, "\n.\n"),
						leak:    sec.raw,
					},
					blockedCase{
						name:    fmt.Sprintf("width_%s_w%d_crlf_colon_crlf_%s", encCase.tag, w, sec.name),
						content: strings.Join(chunks, "\r\n:\r\n"),
						leak:    sec.raw,
					},
					blockedCase{
						name:    fmt.Sprintf("width_%s_w%d_alt_mixed_%s", encCase.tag, w, sec.name),
						content: joinAlt(chunks, []string{"\n.\n", "\r\n:\r\n", "\n|\n", " - ", "-/"}),
						leak:    sec.raw,
					},
				)
			}
		}

		// Wider chunks (width 10 & 12) + embedded prose/TitleCase + alternating.
		cases = append(cases,
			blockedCase{
				name:    "wide_w10_nl_dot_nl_" + sec.name,
				content: strings.Join(splitBase64Chunks3502(b64Std, 10), "\n.\n"),
				leak:    sec.raw,
			},
			blockedCase{
				name:    "alt_nl_punct_std_w4_" + sec.name,
				content: joinAlt(chunks4Std, []string{"\n.\n", "\r\n:\r\n", "\n|\n", " - ", "-/"}),
				leak:    sec.raw,
			},
			blockedCase{
				name:    "alt_nl_punct_raw_w3_" + sec.name,
				content: joinAlt(chunks3Raw, []string{"\n.\n", "\r\n:\r\n", "\n|\n", " - ", "-/"}),
				leak:    sec.raw,
			},
			blockedCase{
				name:    "embedded_titlecase_raw_w3_" + sec.name,
				content: "Alpha\n.\nBeta\n.\nGamma\n.\nDelta\n.\nEpsilon\n.\n" + strings.Join(chunks3Raw, "\n.\n") + "\n.\nDone\n.\nEnd",
				leak:    sec.raw,
			},
		)
	}

	// Edge cases: split '==' padding across width-3 chunks (46-byte key -> 62+2),
	// Base64 secret containing literal '+' and '/' separated by "\n.\n", and a
	// secret crossing the 128-token capacity-flush boundary.
	openAI46 := "sk-" + "proj-TestFakeKey3502AlphaBetaGamma012345678"
	openAI46B64 := base64.StdEncoding.EncodeToString([]byte(openAI46))
	// Contains both '+' and '/' in StdEncoding ("...Pg==" / "...Pw...") alongside a high-risk secret.
	credWithStdSyms := "a>b?c~ " + test3236SyntheticAWSKey()
	credWithStdSymsB64 := base64.StdEncoding.EncodeToString([]byte(credWithStdSyms))
	var boundaryPrefix strings.Builder
	for i := 0; i < 125; i++ {
		fmt.Fprintf(&boundaryPrefix, "Item%03d\n.\n", i)
	}
	awsB64 := base64.StdEncoding.EncodeToString([]byte(test3236SyntheticAWSKey()))
	cases = append(cases,
		blockedCase{
			name:    "edge_split_double_eq_w3_nl_dot_nl",
			content: strings.Join(splitBase64Chunks3502(openAI46B64, 3), "\n.\n"),
			leak:    openAI46,
		},
		blockedCase{
			name:    "edge_literal_plus_slash_in_b64_nl_dot_nl",
			content: "note: " + strings.Join(splitBase64Chunks3502(credWithStdSymsB64, 4), "\n.\n") + " ok",
			leak:    test3236SyntheticAWSKey(),
		},
		blockedCase{
			name:    "edge_128_token_capacity_boundary_aws",
			content: boundaryPrefix.String() + strings.Join(splitBase64Chunks3502(awsB64, 4), "\n.\n"),
			leak:    test3236SyntheticAWSKey(),
		},
	)

	for _, tc := range cases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, tc.leak)
		})
	}
}

func TestAirlockIssue3502RealRepoBenignFPRegression(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	awsKey := test3236SyntheticAWSKey()

	// 14 KiB benign CSV variants covering identifiers, hyphenated SKUs, ISO timestamps, versions, and prose.
	var csv14k strings.Builder
	csv14k.WriteString("id,sku,region,owner,timestamp,version,state\n")
	for i := 1; i <= 240; i++ {
		fmt.Fprintf(&csv14k, "item_%03d,PRD-01-%03d,eu-central-1,teamAlpha,2026-12-30T10:%02d:00Z,v2.4.1,ready\n", i, i, i%60)
	}

	// Benign ASCII grid table, TSV, INI comments, and HTML/JSX prose controls.
	benignGrid := "+------+---------+--------+\n| id   | service | status |\n+------+---------+--------+\n| 1    | auth    | ok     |\n+------+---------+--------+\n| 2    | billing | ok     |\n+------+---------+--------+\n"
	benignTSV := "id\tservice\tstatus\n1\tauth\tok\n2\tbilling\tok\n3\tgateway\tok\n"
	benignINI := "; Database configuration\n; host = localhost\n; Enable read replica pooling\n[database]\nhost = localhost\nport = 5432\n"
	benignHTML := `<div class="panel"><b>hello world</b> <span>Save</span> <span>Cancel</span> <i>Release Notes</i></div>`
	benignGoSnippet := strings.Join([]string{
		"const (",
		"\tlocalMediaMaxJSONBodyBytes = 24 << 20 // covers up to 16 MiB base64 reference image + prompt",
		")",
		"func checkRef(body RequestBody) bool {",
		"\tif b64 := strings.TrimSpace(body.ReferenceImageBase64); b64 != \"\" {",
		"\t\treturn true",
		"\t}",
		"\treturn false",
		"}",
	}, "\n")
	benignTSSnippet := strings.Join([]string{
		`const directionPrefixPattern = /^Direction:\s*/iu;`,
		`const directionLastUpdatedPattern = /^Last updated:\s*(.+)$/iu;`,
		`const entryLeadingDatePattern = /^(\d{4}-\d{2}(?:-\d{2})?)/u;`,
		`for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {`,
		`  if (groupIndex === 0) classes.push("knowledge-direction-heading--first");`,
		`  if (lastUpdatedDate) classes.push("knowledge-direction-heading--dated");`,
		`  const cls = active ? "knowledge-items-tab knowledge-items-tab--active" : "knowledge-items-tab";`,
		`}`,
	}, "\n")
	benignPySnippet := strings.Join([]string{
		`FONT_CANDIDATES = [`,
		`    "/System/Library/Fonts/STHeiti Light.ttc",`,
		`]`,
		`def _draw_wrapped_paragraph(canvas, text, max_width):`,
		`    return _draw_panel_image_or_motif(canvas, text, max_width)`,
	}, "\n")
	benignDiffSnippet := strings.Join([]string{
		`@@ -10,4 +10,5 @@`,
		` export function createRuntime() {`,
		`+    const runtimeErrClient = writableClient();`,
		`     return runtimeErrClient;`,
		` }`,
	}, "\n")

	benignCases := []struct {
		name    string
		content string
	}{
		{"min_sql_create_users", "CREATE TABLE IF NOT EXISTS users ("},
		{"min_sql_create_orders", "CREATE TABLE IF NOT EXISTS orders ("},
		{"min_go_comment_16mib", "// covers up to 16 MiB base64 reference image + prompt"},
		{"min_openapi_ref_routine", `$ref: "#/components/schemas/RoutineCreateRequest"`},
		{"min_yaml_prose_31_days", "up to 31 days in the past per request. No event content is returned."},
		{"benign_set_cookie_http_only", "Set-Cookie: session=abc; Path=/; HttpOnly; Secure; SameSite=Lax"},
		{"benign_go_snippet", benignGoSnippet},
		{"benign_ts_snippet", benignTSSnippet},
		{"benign_py_snippet", benignPySnippet},
		{"benign_git_diff_snippet", benignDiffSnippet},
		{"benign_csv_14k", csv14k.String()},
		{"benign_ascii_grid", benignGrid},
		{"benign_tsv", benignTSV},
		{"benign_ini_comments", benignINI},
		{"benign_html_jsx_prose", benignHTML},
		{"benign_english_period_sentences", "The request finished quickly. Next verify the cache state. All metrics look normal. Ready for deployment."},
		{"benign_short_dot_prose", "foo. bar. baz. qux. done."},
		{"benign_pascal_dot_sentences", "UserService. OrderService. PaymentService. BillingService."},
		{"benign_space_dash_prose", "items - active - pending - completed - archived"},
		{"benign_space_slash_prose", "docs / guides / privacy / airlock / overview"},
		{"benign_space_under_prose", "alpha _ beta _ gamma _ delta"},
		{"benign_inline_slash_comment", "return maxLen - prefixLen // keep within limit"},
		{"benign_multiline_md_list_lone_dash", "Intro\n-\nFirst\n-\nSecond\n-\nThird\n-\nFourth\n-\nFifth"},
		{"benign_multiline_md_table_lone_pipe", "Header\n|\nService\n|\nHealthy\n|\nRegion\n|\nEast\n|\nReady"},
		{"benign_multiline_yaml_ini_lone_colon", "database\n:\nlocalhost\n:\nprimary\n:\nreplica\n:\npool\n:\nenabled"},
		{"benign_multiline_prose_lone_period", "Alpha\n.\nBeta\n.\nGamma\n.\nDelta\n.\nEpsilon\n.\nDone"},
		{"benign_multiline_crlf_punct", "StageOne\r\n.\r\nStageTwo\r\n:\r\nStageThree\r\n|\r\nStageFour\r\n-\r\nComplete"},
		{"benign_multiline_yaml_block_scalar", "description: |\n  Returns active routines\n  across workspaces.\nproperties:\n  status:\n    type: string\n"},
		{"benign_multiline_go_sql_punct", "SELECT\n  *\nFROM orders\nWHERE status\n=\nactive\nAND count\n>\n0\nAND limit\n<\n100"},
		{"benign_multiline_sql_punct_chain", "SELECT\n.\nFROM\n:\norders\n|\nWHERE\n-\nstatus\n=\nactive\n>\n0\n<\n100"},
	}

	// Also verify real repository production files directly when running inside the repo tree.
	repoRoot := filepath.Join("..", "..", "..", "..", "..")
	realRepoFiles := []struct {
		name string
		rel  string
	}{
		{"repo_sql_initial", "services/companion-cloud/internal/storage/migrations/00001_initial.sql"},
		{"repo_go_local_media", "apps/computer/local-daemon/internal/daemon/local_media.go"},
		{"repo_ts_knowledge_ext", "apps/web/src/components/knowledge-reading-extension.ts"},
		{"repo_py_render_zine", "skills/builtin/sunday-folding-zine/1.0.0/scripts/render_zine.py"},
		{"repo_yaml_asyncapi", "contracts/runner-gateway/asyncapi.yaml"},
		{"repo_yaml_routines_paths", "contracts/openapi/paths/teamhub-public-routines.yaml"},
		{"repo_yaml_routines_comp", "contracts/openapi/components/routines.yaml"},
	}
	for _, rf := range realRepoFiles {
		data, err := os.ReadFile(filepath.Join(repoRoot, rf.rel))
		if err != nil {
			continue
		}
		benignCases = append(benignCases, struct {
			name    string
			content string
		}{name: rf.name, content: string(data)})
	}

	for _, tc := range benignCases {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1)
		})
	}

	// Trailing secret appended after benign CSV / SQL MUST still block 403/0.
	t.Run("blocked/csv_14k_with_trailing_secret", func(t *testing.T) {
		t.Parallel()
		raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{
			"role":    "user",
			"content": csv14k.String() + "999,QUtJ,QTAw,MDBU,RVNU,RkFL,RTk5,OTk=\n",
		}))
		assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, awsKey)
	})
}

func makeBenignPeriod4Words3502(period int, title bool) []string {
	// Generate distinct benign 4-char lowercase/TitleCase words whose Base64
	// decodes pass isLower4StatsBenign3432 (just like real 4-letter English words).
	const letters = "abcdefghijklmnopqrstuvwxyz"
	out := make([]string, 0, period)
	for a := 0; a < 26 && len(out) < period; a++ {
		for b := 0; b < 26 && len(out) < period; b++ {
			for c := 0; c < 26 && len(out) < period; c++ {
				for d := 0; d < 26 && len(out) < period; d++ {
					c0 := letters[a]
					if title {
						c0 -= 'a' - 'A'
					}
					w := string([]byte{c0, letters[b], letters[c], letters[d]})
					if title {
						// Use genuine benign 4-char TitleCase prose words whose
						// decoded 3 bytes have zero NULs and stay inside benign
						// invalid-UTF-8 / non-printable bounds (just like English).
						if a < 10 || a == 12 || a == 18 || a == 19 { // K..Z, M, S, T -> printable b0!
							continue
						}
						if letters[b] == 'a' || letters[b] == 'e' || letters[b] == 'i' || letters[b] == 'o' {
							v0 := a
							v1 := b + 26
							v2 := c + 26
							v3 := d + 26
							b0 := byte((v0 << 2) | (v1 >> 4))
							b1 := byte(((v1 & 0x0f) << 4) | (v2 >> 2))
							b2 := byte(((v2 & 0x03) << 6) | v3)
							p0 := b0 >= 0x20 && b0 <= 0x7e
							p1 := b1 >= 0x20 && b1 <= 0x7e
							p2 := b2 >= 0x20 && b2 <= 0x7e
							if b0 != 0 && b1 != 0 && b2 != 0 && p0 && (p1 || p2) {
								out = append(out, w)
							}
						}
						continue
					}
					inv, nonP, vw, midNP, ok := classifyProse4Tok3445(w)
					if ok && midNP && vw == 1 && inv == 1 && nonP <= 2 {
						out = append(out, w)
					}
				}
			}
		}
	}
	return out
}

func TestAirlockIssue3502StressTimingBudget(t *testing.T) {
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

	// 1. multiline_kv_500k (576 KiB INI/TOML key-value pairs -> 200 OK).
	var kv500k strings.Builder
	for i := 0; kv500k.Len() < 576*1024; i++ {
		fmt.Fprintf(&kv500k, "config_section_key_%05d = enabled\n", i)
	}
	kvBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": kv500k.String()}))

	// 2. table64_64k (64 KiB 64-column wide benign table -> 200 OK).
	var table64 strings.Builder
	table64.WriteByte('|')
	for col := 0; col < 64; col++ {
		fmt.Fprintf(&table64, " col%02d |", col)
	}
	table64.WriteString("\n|")
	for col := 0; col < 64; col++ {
		table64.WriteString(" --- |")
	}
	table64.WriteByte('\n')
	for row := 0; table64.Len() < 64*1024; row++ {
		table64.WriteByte('|')
		for col := 0; col < 64; col++ {
			fmt.Fprintf(&table64, " v%d |", (row*64+col)%997)
		}
		table64.WriteByte('\n')
	}
	table64Body, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": table64.String()}))

	// 3. random_b64ish_words_64k (64 KiB random 4..11-char base64-like words -> 403 fail-closed).
	rng := rand.New(rand.NewSource(3502))
	const alphaMix = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	var randSpace, randSemi strings.Builder
	for randSpace.Len() < 64*1024 {
		wl := 4 + rng.Intn(8)
		for k := 0; k < wl; k++ {
			randSpace.WriteByte(alphaMix[rng.Intn(len(alphaMix))])
		}
		randSpace.WriteByte(' ')
	}
	for randSemi.Len() < 64*1024 {
		wl := 6 + rng.Intn(5)
		for k := 0; k < wl; k++ {
			randSemi.WriteByte(alphaMix[rng.Intn(len(alphaMix))])
		}
		randSemi.WriteString("; ")
	}
	randSpaceBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": randSpace.String()}))
	randSemiBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": randSemi.String()}))

	// 4. slash_path_500k (500 KiB benign slash paths -> 200 OK).
	var slash500k strings.Builder
	for i := 0; slash500k.Len() < 500*1024; i++ {
		fmt.Fprintf(&slash500k, "/var/lib/service/module_%03d/sub_%02d/item_%04d.json\n", i%500, i%20, i%10000)
	}
	slashBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": slash500k.String()}))

	// 4b. multiline_punct_500k (500 KiB non-repeating benign multiline "\n.\n" / "\n:\n" / "\n|\n" -> 200 OK).
	var mlPunct500k strings.Builder
	for i := 0; mlPunct500k.Len() < 500*1024; i++ {
		fmt.Fprintf(&mlPunct500k, "Item%04d\n.\nReady\n:\nEast%02d\n|\nNode%03d\r\n.\r\n", i%10000, i%64, i%500)
	}
	mlPunctBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": mlPunct500k.String()}))

	type stressCase struct {
		name      string
		body      []byte
		want      int
		maxBudget time.Duration
	}
	workloads := []stressCase{
		{"multiline_kv_500k", kvBody, http.StatusOK, 50 * time.Millisecond},
		{"table64_64k", table64Body, http.StatusOK, 50 * time.Millisecond},
		{"random_b64ish_words_64k_space", randSpaceBody, http.StatusForbidden, 50 * time.Millisecond},
		{"random_b64ish_words_64k_semi", randSemiBody, http.StatusForbidden, 50 * time.Millisecond},
		{"slash_path_500k", slashBody, http.StatusOK, 50 * time.Millisecond},
		{"multiline_punct_500k", mlPunctBody, http.StatusOK, 50 * time.Millisecond},
	}

	// 5. Period 64 and 128 benign 500 KiB streams (space, title, comma, wrap).
	for _, p := range []int{64, 128} {
		ws := makeBenignPeriod4Words3502(p, false)
		wt := makeBenignPeriod4Words3502(p, true)
		var bSpace, bTitle, bComma, bWrap strings.Builder
		for bSpace.Len() < 500*1024 {
			for _, w := range ws {
				bSpace.WriteString(w)
				bSpace.WriteByte(' ')
			}
		}
		for bTitle.Len() < 500*1024 {
			for _, w := range wt {
				bTitle.WriteString(w)
				bTitle.WriteByte(' ')
			}
		}
		for bComma.Len() < 500*1024 {
			for _, w := range ws {
				bComma.WriteString(w)
				bComma.WriteByte(',')
			}
		}
		for bWrap.Len() < 500*1024 {
			for _, w := range ws {
				bWrap.WriteByte('(')
				bWrap.WriteString(w)
				bWrap.WriteString(") ")
			}
		}
		for _, item := range []struct {
			name string
			s    string
		}{
			{fmt.Sprintf("space_p%d", p), bSpace.String()},
			{fmt.Sprintf("title_p%d", p), bTitle.String()},
			{fmt.Sprintf("comma_p%d", p), bComma.String() + "abcd"},
			{fmt.Sprintf("wrap_p%d", p), bWrap.String()},
		} {
			body, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": item.s}))
			workloads = append(workloads, stressCase{item.name, body, http.StatusOK, 50 * time.Millisecond})
		}
		if p == 64 {
			var bQuote strings.Builder
			for bQuote.Len() < 500*1024 {
				for _, w := range ws {
					bQuote.WriteByte('"')
					bQuote.WriteString(w)
					bQuote.WriteString("\" ")
				}
			}
			qBody, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": bQuote.String()}))
			workloads = append(workloads, stressCase{"wrap_p64_quote", qBody, http.StatusOK, 50 * time.Millisecond})
		}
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
			t.Logf("%s: status=%d elapsed=%v", tc.name, rec.Code, elapsed)
			if rec.Code != tc.want || elapsed > tc.maxBudget {
				t.Fatalf("%s: status=%d elapsed=%v, want %d/<=%v (body=%s)", tc.name, rec.Code, elapsed, tc.want, tc.maxBudget, rec.Body.String())
			}
		})
	}
}

func TestAirlockIssue3502MixedCapacityBoundary(t *testing.T) {
	t.Parallel()

	hdr := http.Header{"Content-Type": []string{"application/json"}}
	secrets := test3502SyntheticSecrets()
	prefixes := []int{110, 118, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 250, 255}
	widths := []int{2, 3, 4}
	seps := []struct {
		name string
		sep  string
	}{
		{"nl_dot_nl", "\n.\n"},
		{"crlf_colon_crlf", "\r\n:\r\n"},
		{"sp_dash_sp", " - "},
		{"dash_slash", "-/"},
	}

	// Shared Strict H1 handler, H2 server, and RoundTripper so the full
	// 504+ combination matrix executes across H1/H2/RT in seconds with zero
	// upstream leakage tolerance.
	var h1Calls, h2Calls, rtCalls atomic.Int32
	cfg := makePolicyForMode(PolicyModeStrict)
	h1Handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		h1Calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(cfg),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	h2Srv, h2Client := newTest3187StrictServerH2(t, &h2Calls)
	rt := NewAirlockRoundTripper(roundTripFunc(func(_ *http.Request) (*http.Response, error) {
		rtCalls.Add(1)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		}, nil
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(cfg),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})

	assertBlockedAllTransports := func(t *testing.T, label, content, leak string) {
		t.Helper()
		raw, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
		if err != nil {
			t.Fatalf("%s: encode JSON: %v", label, err)
		}

		// H1 handler
		h1Before := h1Calls.Load()
		h1Req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(raw))
		h1Req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h1Handler.ServeHTTP(rec, h1Req)
		if rec.Code != http.StatusForbidden || h1Calls.Load() != h1Before {
			t.Fatalf("%s [H1]: status=%d calls_delta=%d body=%s, want 403/0",
				label, rec.Code, h1Calls.Load()-h1Before, rec.Body.String())
		}
		if leak != "" && strings.Contains(rec.Body.String(), leak) {
			t.Fatalf("%s [H1]: response leaked secret %q", label, leak)
		}

		// H2 TLS server
		h2Before := h2Calls.Load()
		h2Req, err := http.NewRequest(http.MethodPost, h2Srv.URL+"/v1/chat/completions", bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("%s [H2]: new req: %v", label, err)
		}
		h2Req.Header.Set("Content-Type", "application/json")
		h2Resp, err := h2Client.Do(h2Req)
		if err != nil {
			t.Fatalf("%s [H2]: Do: %v", label, err)
		}
		h2Body, _ := io.ReadAll(h2Resp.Body)
		_ = h2Resp.Body.Close()
		if h2Resp.ProtoMajor != 2 || h2Resp.StatusCode != http.StatusForbidden || h2Calls.Load() != h2Before {
			t.Fatalf("%s [H2]: proto=%d status=%d calls_delta=%d body=%q, want H2/403/0",
				label, h2Resp.ProtoMajor, h2Resp.StatusCode, h2Calls.Load()-h2Before, string(h2Body))
		}
		if leak != "" && strings.Contains(string(h2Body), leak) {
			t.Fatalf("%s [H2]: response leaked secret %q", label, leak)
		}

		// RoundTripper
		rtBefore := rtCalls.Load()
		rtReq, err := http.NewRequest(http.MethodPost, "https://api.openai.com/v1/chat/completions", bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("%s [RT]: new req: %v", label, err)
		}
		rtReq.Header.Set("Content-Type", "application/json")
		rtResp, err := rt.RoundTrip(rtReq)
		if err != nil {
			t.Fatalf("%s [RT]: RoundTrip: %v", label, err)
		}
		rtBody, _ := io.ReadAll(rtResp.Body)
		_ = rtResp.Body.Close()
		if rtResp.StatusCode != http.StatusForbidden || rtCalls.Load() != rtBefore {
			t.Fatalf("%s [RT]: status=%d calls_delta=%d body=%q, want 403/0",
				label, rtResp.StatusCode, rtCalls.Load()-rtBefore, string(rtBody))
		}
		if leak != "" && strings.Contains(string(rtBody), leak) {
			t.Fatalf("%s [RT]: response leaked secret %q", label, leak)
		}
	}

	buildPrefix := func(n int, sep string) string {
		var b strings.Builder
		b.Grow(n * (7 + len(sep)))
		for i := 0; i < n; i++ {
			fmt.Fprintf(&b, "Item%03d%s", i%1000, sep)
		}
		return b.String()
	}

	// 1. Full sweeping boundary matrix across every prefix offset, secret type,
	// chunk width (2, 3, 4), and separator ("\n.\n", "\r\n:\r\n", " - ", "-/").
	for _, s := range seps {
		t.Run("sweep/"+s.name, func(t *testing.T) {
			for _, pfxN := range prefixes {
				prefix := buildPrefix(pfxN, s.sep)
				for _, sec := range secrets {
					b64Std := base64.StdEncoding.EncodeToString([]byte(sec.raw))
					for _, w := range widths {
						chunks := splitBase64Chunks3502(b64Std, w)
						content := prefix + strings.Join(chunks, s.sep)
						label := fmt.Sprintf("std_p%d_%s_w%d_%s", pfxN, sec.name, w, s.name)
						assertBlockedAllTransports(t, label, content, sec.raw)
					}
				}
			}
		})
	}

	// 2. Unpadded (RawStdEncoding) boundary sweeps + trailing benign tokens +
	// deep benign prefix exhaustion (5000 benign tokens before secret, proving
	// benign prefix tokens never exhaust non-benign probe budgets) + literal
	// '+'/'/' Base64 secrets straddling the 128-token capacity flush.
	t.Run("raw_and_exhaustion", func(t *testing.T) {
		rawPrefixes := []int{122, 125, 127, 128, 255, 5000}
		for _, pfxN := range rawPrefixes {
			prefix := buildPrefix(pfxN, "\n.\n")
			for _, sec := range secrets {
				b64Raw := base64.RawStdEncoding.EncodeToString([]byte(sec.raw))
				for _, w := range widths {
					chunks := splitBase64Chunks3502(b64Raw, w)
					content := prefix + strings.Join(chunks, "\n.\n") + "\n.\nDone\n.\nTail001"
					label := fmt.Sprintf("raw_p%d_%s_w%d_nl_dot_nl", pfxN, sec.name, w)
					assertBlockedAllTransports(t, label, content, sec.raw)
				}
			}
		}

		credWithStdSyms := "a>b?c~ " + test3236SyntheticAWSKey()
		credB64 := base64.StdEncoding.EncodeToString([]byte(credWithStdSyms))
		for _, pfxN := range []int{122, 125, 127, 5000} {
			content := buildPrefix(pfxN, "\n.\n") + strings.Join(splitBase64Chunks3502(credB64, 4), "\n.\n") + "\n.\nDone"
			label := fmt.Sprintf("stdsyms_p%d_aws_w4", pfxN)
			assertBlockedAllTransports(t, label, content, test3236SyntheticAWSKey())
		}

		// Same-width benign prefix tokens ("ok", "to") immediately preceding
		// an unpadded width-2 SSN straddling token 128 + trailing benign words.
		ssnRawW2 := strings.Join(splitBase64Chunks3502(base64.RawStdEncoding.EncodeToString([]byte("415-55-6789")), 2), "\n.\n")
		sameWidthContent := buildPrefix(120, "\n.\n") + "ok\n.\nto\n.\n" + ssnRawW2 + "\n.\nDone\n.\nTail001"
		assertBlockedAllTransports(t, "same_width_prefix_raw_p122_ssn415_w2", sameWidthContent, "415-55-6789")
	})

	// 3. Direct assert3236RawStatusH1H2RT verification on Grok 4.7 R4 exact
	// reproducers (prefix=122, prefix=127) and deep exhaustion (prefix=5000).
	awsB64 := base64.StdEncoding.EncodeToString([]byte(test3236SyntheticAWSKey()))
	awsChunks4 := splitBase64Chunks3502(awsB64, 4)
	for _, pfxN := range []int{122, 127, 5000} {
		t.Run(fmt.Sprintf("exact_repro_p%d", pfxN), func(t *testing.T) {
			t.Parallel()
			content := buildPrefix(pfxN, "\n.\n") + strings.Join(awsChunks4, "\n.\n")
			raw, _ := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, test3236SyntheticAWSKey())
		})
	}
}

func TestAirlockIssue3502LookupTablesParity(t *testing.T) {
	t.Parallel()
	if len(mixedChunkByteClass3502) != 256 || len(tokenWordClass3502) != 256 || len(embB64Class3502) != 256 ||
		len(cleanASCIIClass3502) != 256 || len(lowerSnakeClass3502) != 256 || len(b64ValConst3502) != 256 ||
		len(digitPIIClass3502) != 256 || len(mixedSepBitIdx3502) != 256 {
		t.Fatalf("const lookup tables must all be 256 bytes: mixed=%d tok=%d emb=%d clean=%d snake=%d b64=%d digit=%d sepIdx=%d",
			len(mixedChunkByteClass3502), len(tokenWordClass3502), len(embB64Class3502),
			len(cleanASCIIClass3502), len(lowerSnakeClass3502), len(b64ValConst3502),
			len(digitPIIClass3502), len(mixedSepBitIdx3502))
	}
	cleanPad := strings.Repeat("a", simdNormalizeCheckMinBytes3338)
	for b := 0; b < 256; b++ {
		c := byte(b)
		if (tokenWordClass3502[c] != 0) != isTokenWordByte(c) {
			t.Fatalf("tokenWordClass3502[0x%02x]=%d != isTokenWordByte=%v", c, tokenWordClass3502[c], isTokenWordByte(c))
		}
		if (embB64Class3502[c] != ebOther3502) != isEmbeddedBase64Byte(c) {
			t.Fatalf("embB64Class3502[0x%02x]=%d != isEmbeddedBase64Byte=%v", c, embB64Class3502[c], isEmbeddedBase64Byte(c))
		}
		wantClean := (c >= 0x20 && c <= 0x7e) || c == '\t' || c == '\n' || c == '\r'
		if (cleanASCIIClass3502[c] != 0) != wantClean {
			t.Fatalf("cleanASCIIClass3502[0x%02x]=%d, want clean=%v", c, cleanASCIIClass3502[c], wantClean)
		}
		probeClean := cleanPad + string([]byte{c}) + "z"
		if gotFast, gotRef := isAllCleanASCIIAndWSFast3502(probeClean), isAllCleanASCIIAndWS3338(probeClean); gotFast != gotRef || gotFast != wantClean {
			t.Fatalf("isAllCleanASCIIAndWSFast3502(0x%02x)=%v ref=%v want=%v", c, gotFast, gotRef, wantClean)
		}
		wantSnake := lsBad3502
		switch {
		case c == 'a' || c == 'e' || c == 'i' || c == 'o' || c == 'u' || c == 'y':
			wantSnake = lsVowel3502
		case c >= 'a' && c <= 'z':
			wantSnake = lsCons3502
		case c >= '0' && c <= '9':
			wantSnake = lsDigit3502
		case c == '_':
			wantSnake = lsUnder3502
		}
		if lowerSnakeClass3502[c] != wantSnake {
			t.Fatalf("lowerSnakeClass3502[0x%02x]=%d, want %d", c, lowerSnakeClass3502[c], wantSnake)
		}
		var wantB64 byte = 0xff
		switch {
		case c >= 'A' && c <= 'Z':
			wantB64 = c - 'A'
		case c >= 'a' && c <= 'z':
			wantB64 = 26 + (c - 'a')
		case c >= '0' && c <= '9':
			wantB64 = 52 + (c - '0')
		case c == '+' || c == '-':
			wantB64 = 62
		case c == '/' || c == '_':
			wantB64 = 63
		}
		if b64ValConst3502[c] != wantB64 {
			t.Fatalf("b64ValConst3502[0x%02x]=0x%02x, want 0x%02x", c, b64ValConst3502[c], wantB64)
		}
		var wantDigitPII byte
		switch {
		case c >= '0' && c <= '9':
			wantDigitPII = 1
		case c == ' ' || c == '-':
			wantDigitPII = 2
		case c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '(' || c == ')' || c == '+' || c == '.':
			wantDigitPII = 3
		}
		if digitPIIClass3502[c] != wantDigitPII {
			t.Fatalf("digitPIIClass3502[0x%02x]=%d, want %d", c, digitPIIClass3502[c], wantDigitPII)
		}
		// Verify mixedSepBitIdx3502 bitmask partition matches mixedChunkByteClass3502
		// for every separator class so b64/punct/nonSpace bitmask derivation is exact.
		mCls := mixedChunkByteClass3502[c]
		bit := uint32(1) << mixedSepBitIdx3502[c]
		switch mCls {
		case mcHSpace3502:
			if (bit & ((1 << 0) | (1 << 1))) == 0 {
				t.Fatalf("mixedSepBitIdx3502[0x%02x] bit 0x%x not in hspace mask", c, bit)
			}
		case mcNewline3502:
			if bit != (1 << 2) {
				t.Fatalf("mixedSepBitIdx3502[0x%02x] bit 0x%x != newline bit", c, bit)
			}
		case mcB64Sep3502:
			if (bit & mixedB64SepKindMask3502) == 0 {
				t.Fatalf("mixedSepBitIdx3502[0x%02x] bit 0x%x not in b64Sep mask", c, bit)
			}
		case mcPunctSep3502, mcEq3502:
			if (bit & mixedPunctSepKindMask3502) == 0 {
				t.Fatalf("mixedSepBitIdx3502[0x%02x] bit 0x%x not in punctSep mask", c, bit)
			}
		}
	}
}

func TestAirlockIssue3502R5HotspotOptimizationSoundness(t *testing.T) {
	t.Parallel()
	aws := test3236SyntheticAWSKey()
	hdr := http.Header{"Content-Type": []string{"application/json"}}

	// 1. Ensure the non-JSON `[...]` dedup, large closed-delim data URI scan,
	//    and intra-line repeated no-op skip never drop trailing plain, \uXXXX-escaped,
	//    or mixed-delim Base64 secrets after repeated bracket units.
	bracketPrefix := "[data:text/plain," + strings.Repeat("a[b]", 12500)
	b64Mixed := strings.Join(splitBase64Chunks3502(base64.StdEncoding.EncodeToString([]byte(aws)), 4), "\n.\n")
	var awsUnicode strings.Builder
	for i := 0; i < len(aws); i++ {
		fmt.Fprintf(&awsUnicode, `\u%04x`, aws[i])
	}
	bracketCases := []struct {
		name    string
		content string
	}{
		{name: "sqbrackets_trailing_plain_aws", content: bracketPrefix + " " + aws + "]"},
		{name: "sqbrackets_trailing_unicode_escape_aws", content: bracketPrefix + " " + awsUnicode.String() + "]"},
		{name: "sqbrackets_trailing_mixed_b64_aws", content: bracketPrefix + " " + b64Mixed + "]"},
	}
	for _, tc := range bracketCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			raw, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": tc.content}))
			if err != nil {
				t.Fatalf("encode %s: %v", tc.name, err)
			}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, aws)
		})
	}

	// 2. Ensure the 128-token early non-benign binary peek never false-positives
	//    on >32 KiB valid multibyte UTF-8 Base64 runs (with 3-byte and 4-byte UTF-8
	//    runes straddling the 1152-byte decode boundary) AND still blocks a secret
	//    appended after the 128-token prefix in both space- and semicolon-split runs.
	multibyteUnit := "alpha-\xe4\xb8\xad\xe6\x96\x87-\xf0\x9f\x9a\x80-ok "
	benignUTF8Plain := strings.Repeat(multibyteUnit, 2200)
	benignB64 := base64.StdEncoding.EncodeToString([]byte(benignUTF8Plain))
	secretUTF8Plain := benignUTF8Plain + " aws=" + aws + " end"
	secretB64 := base64.StdEncoding.EncodeToString([]byte(secretUTF8Plain))
	for _, sep := range []struct {
		name string
		s    string
	}{
		{name: "space", s: " "},
		{name: "semi", s: ";"},
	} {
		t.Run("large_valid_utf8_b64_benign_"+sep.name, func(t *testing.T) {
			t.Parallel()
			content := strings.Join(splitBase64Chunks3502(benignB64, 7), sep.s)
			raw, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
			if err != nil {
				t.Fatalf("encode benign %s: %v", sep.name, err)
			}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusOK, 1, "")
		})
		t.Run("large_valid_utf8_b64_trailing_secret_"+sep.name, func(t *testing.T) {
			t.Parallel()
			content := strings.Join(splitBase64Chunks3502(secretB64, 7), sep.s)
			raw, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
			if err != nil {
				t.Fatalf("encode secret %s: %v", sep.name, err)
			}
			assert3236RawStatusH1H2RT(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, raw, http.StatusForbidden, 0, aws)
		})
	}
}
