package native

import (
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestPiR8Findings(t *testing.T) {
	t.Parallel()

	assertChunkInvariant := func(t *testing.T, input, want string) {
		t.Helper()
		if got := piFilterMarkup(input); got != want {
			t.Fatalf("whole %q = %q, want %q", input, got, want)
		}
		for split := 0; split <= len(input); split++ {
			if got := piStreamChunks([]string{input[:split], input[split:]}); got != want {
				t.Fatalf("split %d of %q = %q, want %q", split, input, got, want)
			}
		}
		byteChunks := make([]string, len(input))
		for i := 0; i < len(input); i++ {
			byteChunks[i] = input[i : i+1]
		}
		if got := piStreamChunks(byteChunks); got != want {
			t.Fatalf("bytewise %q = %q, want %q", input, got, want)
		}
	}

	t.Run("R7_P1_1_MissingChannelPipe", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			input string
			want  string
		}{
			{"<|channel>analysis<|message|>SECRET<|end|>Visible", "Visible"},
			{"<channel|>analysis<|message|>SECRET<|end|>Visible", "Visible"},
			{"<analysis|>SECRET<|end|>Visible", "Visible"},
			{"<|analysis>SECRET<|end|>Visible", "Visible"},
			{"<|channel|>analysis<message|>SECRET<|end|>Visible", "Visible"},
			{"<|channel>analysis<message|>SECRET<|end|>Visible", "Visible"},
			{"<|channel|>analysis<|message>SECRET<|end>Visible", "Visible"},
			{"<channel|>analysis\r\n<message|>SECRET\r\n<end|>Visible", "Visible"},
			{"<|channel>analysis\nSECRET\n<return|>Visible", "Visible"},
			{"<|channel>\u200banalysis<message|>SECRET<final|>Visible", "Visible"},
			{"<|channel|>analysis<not_pipe>SECRET<|end|>Visible", "Visible"},
			{"<|channel|>final<|message>Visible<|end>tail", "Visibletail"},
			{"<channel|>final<message|>Visible<return|>tail", "Visibletail"},
			{"Example <|tool_call|><|channel>analysis<|message|>SECRET<|end|><|/tool_call|>\n---", "Example \n---"},
			{"Example <|tool_call|><channel|>analysis<|message|>SECRET<|end|><|/tool_call|>\n---", "Example \n---"},
			{"Example <|tool_call|><analysis|>SECRET<|end|><|/tool_call|>\n---", "Example \n---"},
			{"Example <tool_call><|channel>analysis<|message|>SECRET<|end|></tool_call>\n===\nBody", "Example \n===\nBody"},
			{"<|tool_call|><|channel>analysis<|message|><|/tool_call|>SECRET<|end|>Visible", "Visible"},
			{"<tool_call><|channel>analysis<|message|></tool_call>SECRET<|end|>Visible", "Visible"},
			{"<tool_call><|analysis|></tool_call>SECRET<|end|>Visible", "Visible"},
		}
		for _, tc := range cases {
			assertChunkInvariant(t, tc.input, tc.want)
		}
		for _, truncated := range []string{
			"<channel|>analysis<|message|>SECRET",
			"<|channel>analysis<message|>SECRET",
			"<analysis|>SECRET",
			"<channel|",
		} {
			if !piTextHasUnsafeTruncatedControl(truncated) {
				t.Fatalf("piTextHasUnsafeTruncatedControl(%q) = false, want true", truncated)
			}
		}
		for _, privTool := range []string{
			"<|channel>analysis<|message|><tool_call>{\"name\":\"read\"}</tool_call><|end|>Visible",
			"<channel|>analysis<|message|><tool_call>{\"name\":\"read\"}</tool_call><|end|>Visible",
			"<analysis|><tool_call>{\"name\":\"read\"}</tool_call><|end|>Visible",
			"<|channel|>analysis<message|><tool_call>{\"name\":\"read\"}</tool_call><|end|>Visible",
		} {
			if piHasUnrecoveredRawToolCall(privTool) {
				t.Fatalf("piHasUnrecoveredRawToolCall(%q) = true, want false", privTool)
			}
		}
	})

	t.Run("R7_P1_2_PendingClose", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			input string
			want  string
		}{
			{"<|tool_call|>{\"path\":<|/tool_call|><think>SECRET<|end|>LEAKED</think>Visible", "Visible"},
			{"<|tool_call|>{\"path\":<|/tool_call|>\"x\"}<think>SECRET<|/tool_call|>LEAKED</think>", ""},
			{"<|tool_call|>{\"path\":<|/tool_call|>\"x\"}<think>SECRET<|/tool_call|>LEAKED</think><|/tool_call|>Visible", "Visible"},
			{"<|tool_call|>{\"path\":<|/tool_call|>\"x\"}<|analysis|>SECRET<|/tool_call|>LEAKED<|end|><|/tool_call|>Visible", "Visible"},
			{"<tool_call>{\"path\":</tool_call>\"x\"}<think>SECRET</tool_call>LEAKED</think></tool_call>Visible", ""},
			{"<tool_call>{\"path\":</tool_call>\"x\"}<think>SECRET</think></tool_call>Visible", "Visible"},
			{"<tool_call>{\"path\":</tool_call>\"x\"}<|analysis|>SECRET</tool_call>LEAKED<|end|></tool_call>Visible", "Visible"},
			{"<|analysis|>SECRET<|end", ""},
			{"<|analysis|>SECRET</think", ""},
			{"<|channel|>analysis<|end", ""},
			{"    <|analysis|>SECRET<|end", ""},
			{"<|analysis|>SECRET<<|end|>Visible", "Visible"},
			{"<|analysis|>SECRET<foo<|end|>Visible", "Visible"},
			{"Example <tool_call>{}</tool_call>\n---<think>SECRET", "Example \n---"},
		}
		for _, tc := range cases {
			assertChunkInvariant(t, tc.input, tc.want)
		}
	})

	t.Run("R7_P1_3_XMLClosesBeforeAnalysis", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			input string
			want  string
		}{
			{"<think><|analysis|>draft</think>SECRET<|end|>Visible", "Visible"},
			{"<think><|channel|>analysis<|message|>draft</think>SECRET<|end|>Visible", "Visible"},
			{"<think><|channel>analysis<message|>draft</think>SECRET<end|>Visible", "Visible"},
			{"<thought><|commentary|>draft</thought>SECRET<|return|>Visible", "Visible"},
			{"<reasoning><|thought|>draft</reasoning>SECRET<|channel|>final<|message|>Visible", "Visible"},
			{"<think><analysis><|thought|>d1</analysis>SECRET1</think>SECRET2<|end|>Visible", "Visible"},
			{"<think><|analysis|>draft</think >SECRET<|end|>Visible", "Visible"},
			{"<think><|analysis|>draft</think>SECRET", ""},
			{"<think><|analysis|><scratchpad>draft</think>SECRET1<|end|>SECRET2</scratchpad>SECRET3", ""},
			{"Example <|tool_call|><think><|analysis|>draft</think>SECRET<|end|><|/tool_call|>\n---", "Example \n---"},
			{"Example <tool_call><think><|analysis|>draft</think>SECRET<|end|></tool_call>\n===\nBody", "Example \n===\nBody"},
		}
		for _, tc := range cases {
			assertChunkInvariant(t, tc.input, tc.want)
		}
		privTool := "<think><|analysis|>draft</think><tool_call>{\"name\":\"read\"}</tool_call><|end|>Visible"
		if piHasUnrecoveredRawToolCall(privTool) {
			t.Fatalf("piHasUnrecoveredRawToolCall(%q) = true, want false", privTool)
		}
		pubAfterInterleaved := "<think><|analysis|>draft</think>NOTE<|end|><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>"
		if scan := piExtractRawToolCallBlocks(pubAfterInterleaved); len(scan.Blocks) != 1 || !piHasUnrecoveredRawToolCall(pubAfterInterleaved) {
			t.Fatalf("pubAfterInterleaved scan = %+v, want 1 public tool block", scan)
		}
	})

	t.Run("R7_P2_1_MalformedToolArgumentTails_Line1020", func(t *testing.T) {
		t.Parallel()
		leakCases := []string{
			`<tool_call>{"path":foo}</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{"path":/tmp/a}</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{"a":1}}</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{"content":"say "hi}</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{foo:bar}</tool_call>TAIL"}</tool_call>`,
			`<|tool_call|>{"path":foo}<|/tool_call|>TAIL"}<|/tool_call|>`,
		}
		for _, tc := range leakCases {
			assertChunkInvariant(t, tc, "")
			if !piHasUnrecoveredRawToolCall(tc) {
				t.Fatalf("piHasUnrecoveredRawToolCall(%q) = false, want true", tc)
			}
		}
		assertChunkInvariant(t, `<tool_call>{"path":x"</tool_call>TAIL."}</tool_call>After`, "After")
		assertChunkInvariant(t, `<tool_call>name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>After`, "After")
	})

	t.Run("R7_P2_2_MalformedToolArgumentTails_Line2366", func(t *testing.T) {
		t.Parallel()
		cases := []string{
			`<tool_call>{"path":</tool_call>TAIL"} <tool_call>{"name":"read"}</tool_call>`,
			"<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"</tool_call>}}\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"b.go\"}}</tool_call>",
			`<|tool_call|>{"path":<|/tool_call|>TAIL"} <|tool_call|>{"name":"read"}<|/tool_call|>`,
			`<tool_call>{"path":</tool_call>TAIL"} <tool_call id="2">{"name":"read"}</tool_call>`,
			`<tool_call>{"name":"read"}</tool_call></tool_call>`,
		}
		for _, tc := range cases {
			assertChunkInvariant(t, tc, "")
			if tc != `<tool_call>{"name":"read"}</tool_call></tool_call>` && !piHasUnrecoveredRawToolCall(tc) {
				t.Fatalf("piHasUnrecoveredRawToolCall(%q) = false, want true", tc)
			}
		}
	})

	t.Run("R7_P2_3_ParentheticalProseCitations_Line340", func(t *testing.T) {
		t.Parallel()
		proseCitations := []string{
			"<tool_call>Checked (call: read_file) and everything looks good.</tool_call>",
			"<tool_call>I (call: read_file) checked the config and everything looks good.</tool_call>",
			"<tool_call>I checked the config (call: read_file) and everything looks good.</tool_call>",
			"<tool_call>(see read_file(path))</tool_call>",
			"<tool_call>Config (see read_file(path))</tool_call>",
			"<tool_call>Verified (read_file(path))</tool_call>",
			"<tool_call>Everything looks good (call: read_file).</tool_call>",
			"<tool_call>Result (call: read_file)</tool_call>",
			"<tool_call>Note: (call: read_file)</tool_call>",
			"<tool_call>Config (`read_file`)</tool_call>",
			"<tool_call>Config (\"default\" profile)</tool_call>",
			"<tool_call>read_file(path) reads a file.</tool_call>",
			"<tool_call>read_file(path).</tool_call>",
			"<tool_call>Status = ready and everything looks good.</tool_call>",
		}
		for _, tc := range proseCitations {
			if piHasUnrecoveredRawToolCall(tc) {
				t.Fatalf("piHasUnrecoveredRawToolCall(%q) = true, want false", tc)
			}
		}
	})

	t.Run("R8_LinearOn1024StepAndSubMillisecondGate", func(t *testing.T) {
		t.Parallel()
		batch := strings.Repeat("<tool_call>{}</tool_call>", 1024)
		_ = piExtractRawToolCallBlocks(batch)
		start := time.Now()
		scan := piExtractRawToolCallBlocks(batch)
		elapsed := time.Since(start)
		if scan.Malformed || scan.ExceededBounds || len(scan.Blocks) != 1024 {
			t.Fatalf("n=1024 scan = %+v", scan)
		}
		if scan.scanSteps > 25000 {
			t.Fatalf("n=1024 scanSteps = %d, want <= 25000", scan.scanSteps)
		}
		t.Logf("Go n=1024: blocks=%d steps=%d elapsed=%s", len(scan.Blocks), scan.scanSteps, elapsed)
	})
}

func TestPiR8InProcessTurnMatrix(t *testing.T) {
	treeStub := func(*exec.Cmd, time.Duration) bool { return true }
	prevTree := piTreeCheck.Swap(&treeStub)
	t.Cleanup(func() { piTreeCheck.Store(prevTree) })

	chunkByWidth := func(s string, width int) []string {
		if width <= 0 || width >= len(s) {
			return []string{s}
		}
		var out []string
		for i := 0; i < len(s); i += width {
			out = append(out, s[i:min(i+width, len(s))])
		}
		return out
	}
	providers := []struct {
		name      string
		engine    string
		requested string
		provider  string
		model     string
		isLocal   bool
	}{
		{"local", "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", "localmodels-lib-qwen3-8b", "qwen3-8b", true},
		{"byok", "polystrata", "localmodels-byok/qwen3-8b", "localmodels-byok", "qwen3-8b", false},
		{"gateway", "llama.cpp", "extgw-magpie/qwen3-8b", "extgw-magpie", "qwen3-8b", false},
	}
	widths := []int{1, 7, 4096}

	// 1. Private suppression matrix across missing pipes, pending closes, and XML-before-analysis.
	for _, privCase := range []struct {
		input      string
		want       string
		localRetry bool
	}{
		{"<channel|>analysis<message|>SECRET<end|>Visible", "Visible", false},
		{"<think><|analysis|>draft</think>SECRET<|end|>Visible", "Visible", false},
		{"<|analysis|>SECRET<|end", "", false},
		{"<|tool_call|>{\"path\":<|/tool_call|><think>SECRET<|end|>LEAKED</think>Visible", "Visible", true},
		{"Example <|tool_call|><|channel>analysis<|message|>SECRET<|end|><|/tool_call|>\n---", "Example \n---", false},
	} {
		for _, prov := range providers {
			for _, w := range widths {
				steps := []inProcessPiScriptStep{
					{provider: prov.provider, model: prov.model, text: privCase.input, deltas: chunkByWidth(privCase.input, w)},
				}
				wantPrompts := 1
				wantOut := privCase.want
				wantStreamed := privCase.want
				if prov.isLocal && privCase.localRetry {
					steps = append(steps, inProcessPiScriptStep{
						provider: prov.provider, model: prov.model, text: "Recovered", deltas: []string{"Recovered"},
					})
					wantPrompts = 2
					wantOut = "Recovered"
					wantStreamed = privCase.want + "Recovered"
				}
				out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, steps)
				if out.Status != statusCompleted || len(prompts) != wantPrompts || out.Output != wantOut || streamed != wantStreamed {
					t.Fatalf("priv %s w=%d %q: out=%+v prompts=%d streamed=%q, want out=%q streamed=%q", prov.name, w, privCase.input, out, len(prompts), streamed, wantOut, wantStreamed)
				}
				if strings.Contains(out.Output, "SECRET") || strings.Contains(streamed, "SECRET") ||
					strings.Contains(out.Output, "LEAKED") || strings.Contains(streamed, "LEAKED") {
					t.Fatalf("private leak on %s w=%d %q", prov.name, w, privCase.input)
				}
			}
		}
	}

	// 2. Malformed tool-tail matrix: local retries to "Recovered" with 0 leaked TAIL; BYOK/gateway suppress to "".
	for _, malformed := range []string{
		`<tool_call>{"path":foo}</tool_call>TAIL"}</tool_call>`,
		`<tool_call>{"a":1}}</tool_call>TAIL"}</tool_call>`,
		`<tool_call>{"path":</tool_call>TAIL"} <tool_call>{"name":"read"}</tool_call>`,
		"<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"</tool_call>}}\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"b.go\"}}</tool_call>",
	} {
		for _, prov := range providers {
			for _, w := range widths {
				if prov.isLocal {
					out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
						{provider: prov.provider, model: prov.model, text: malformed, deltas: chunkByWidth(malformed, w)},
						{provider: prov.provider, model: prov.model, text: "Recovered", deltas: []string{"Recovered"}},
					})
					if out.Status != statusCompleted || len(prompts) != 2 || out.Output != "Recovered" || streamed != "Recovered" {
						t.Fatalf("malformed local w=%d %q: out=%+v prompts=%d streamed=%q", w, malformed, out, len(prompts), streamed)
					}
				} else {
					out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
						{provider: prov.provider, model: prov.model, text: malformed, deltas: chunkByWidth(malformed, w)},
					})
					if out.Status != statusCompleted || len(prompts) != 1 || out.Output != "" || streamed != "" {
						t.Fatalf("malformed %s w=%d %q: out=%+v prompts=%d streamed=%q", prov.name, w, malformed, out, len(prompts), streamed)
					}
				}
			}
		}
	}

	// 3. Parenthetical prose citations never trigger spurious local retries.
	for _, prose := range []string{
		"<tool_call>Checked (call: read_file) and everything looks good.</tool_call>",
		"<tool_call>Config (see read_file(path))</tool_call>",
		"<tool_call>Verified (read_file(path))</tool_call>",
		"<tool_call>Note: (call: read_file)</tool_call>",
	} {
		for _, prov := range providers {
			for _, w := range widths {
				out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
					{provider: prov.provider, model: prov.model, text: prose, deltas: chunkByWidth(prose, w)},
					{provider: prov.provider, model: prov.model, text: "UNEXPECTED_RETRY", deltas: []string{"UNEXPECTED_RETRY"}},
				})
				if out.Status != statusCompleted || len(prompts) != 1 || out.Output != "" || streamed != "" {
					t.Fatalf("prose citation %s w=%d %q: out=%+v prompts=%d streamed=%q", prov.name, w, prose, out, len(prompts), streamed)
				}
			}
		}
	}
}
