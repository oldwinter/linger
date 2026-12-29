package native

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPiRawToolCallDetectionAndBounds(t *testing.T) {
	t.Parallel()

	t.Run("detects top-level xml, special token, and fenced tool_call blocks", func(t *testing.T) {
		t.Parallel()
		input := strings.Join([]string{
			`Let me check.`,
			`<tool_call>{"name": "read", "arguments": {"path": "go.mod"}}</tool_call>`,
			`<|tool_call|>{"function": {"name": "bash", "arguments": "{\"command\": \"go version\"}"}}<|/tool_call|>`,
			"```tool_call",
			`[{"name": "tool_search", "parameters": {"query": "computer"}}]`,
			"```",
		}, "\n")

		scan := piExtractRawToolCallBlocks(input)
		if scan.Malformed || scan.ExceededBounds {
			t.Fatalf("unexpected scan error flags: %+v", scan)
		}
		if len(scan.Blocks) != 3 {
			t.Fatalf("len(Blocks) = %d, want 3: %+v", len(scan.Blocks), scan.Blocks)
		}
		if !piHasUnrecoveredRawToolCall(input) {
			t.Fatal("expected piHasUnrecoveredRawToolCall = true")
		}
	})

	t.Run("handles quoted closing tags inside JSON string arguments without premature close", func(t *testing.T) {
		t.Parallel()
		cases := []string{
			`<tool_call>{"name": "write", "arguments": {"path": "a.txt", "content": "foo </tool_call> bar"}}</tool_call>`,
			`<tool_call>{"name": "write", "arguments": {"content": "escaped \" </tool_call> \\\" end"}}</tool_call>`,
			"<tool_call>\n```json\n{\"name\": \"write\", \"arguments\": {\"content\": \"hello\\n</tool_call>\\tworld\"}}\n```\n</tool_call>",
			"<tool_call>\u00a0" + `{"name":"write","arguments":{"content":"</tool_call>TAIL"}}</tool_call>`,
			"<tool_call>\n```json" + strings.Repeat(" ", 40) + "\n" + `{"name":"write","arguments":{"content":"</tool_call>TAIL"}}` + "\n```\n</tool_call>",
		}
		for _, input := range cases {
			scan := piExtractRawToolCallBlocks(input)
			if scan.Malformed || len(scan.Blocks) != 1 {
				t.Fatalf("input %q: scan = %+v, want 1 clean block", input, scan)
			}
			if !strings.Contains(scan.Blocks[0].Raw, "</tool_call>") {
				t.Fatalf("input %q: block raw prematurely truncated at embedded tag: %q", input, scan.Blocks[0].Raw)
			}
			if !piHasUnrecoveredRawToolCall(input) {
				t.Fatalf("input %q: expected piHasUnrecoveredRawToolCall = true", input)
			}
		}

		// Unclosed JSON string containing </tool_call> must remain unclosed/malformed.
		unclosedQuoted := `<tool_call>{"text": "foo </tool_call> bar"`
		scan := piExtractRawToolCallBlocks(unclosedQuoted)
		if !scan.Malformed || !scan.UnclosedJSONLike || len(scan.Blocks) != 0 {
			t.Fatalf("unclosed quoted tag scan = %+v, want Malformed+UnclosedJSONLike+0 blocks", scan)
		}
		if !piHasUnrecoveredRawToolCall(unclosedQuoted) {
			t.Fatal("expected unclosed quoted tag to report unrecovered raw tool call")
		}
	})

	t.Run("ignores markdown fences, 4-space/tab indented code, inline backticks, and blockquotes", func(t *testing.T) {
		t.Parallel()
		ignored := []string{
			"```xml\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"```json\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"```\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"~~~\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n~~~",
			"````markdown\n```tool_call\n{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}\n```\n````",
			"Literal ` backtick before fence:\n```xml\n`\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"Literal ` backtick before blockquote:\n> ` <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"Inline `<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>` example.",
			"> <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"    <tool_call>{}</tool_call>",
			"\t<tool_call>{}</tool_call>",
			" \t<tool_call>{}</tool_call>",
			"  \t<tool_call>{}</tool_call>",
			"   \t<tool_call>{}</tool_call>",
			"    ```tool_call\n    {}\n    ```",
			"\t```tool_call\n\t{}\n\t```",
			"- ~~~xml\n  <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n  ~~~",
			"1. ```xml\n   <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n   ```",
			"*     <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"- Example:\n  <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"- ```tool_call\n  {\"name\":\"read\"}\n  ```",
			"> Example:\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"> > Nested quote:\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"- > Quote in list:\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"> - List in quote:\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"<think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call></think>Visible",
			"    <think>\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n</think>Visible",
			"<think><analysis><tool_call>{\"name\":\"read\"}</tool_call></analysis></think>Visible",
			"<think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"<|analysis|><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call><|final|>Visible",
			"<|channel|>analysis<|message|><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call><|channel|>final<|message|>Visible",
			"<|channel|>\u00a0analysis<|message|><tool_call>{\"name\":\"read\"}</tool_call><|end|>Visible",
		}
		for _, text := range ignored {
			scan := piExtractRawToolCallBlocks(text)
			if len(scan.Blocks) != 0 {
				t.Fatalf("piExtractRawToolCallBlocks(%q).Blocks = %d, want 0", text, len(scan.Blocks))
			}
			if piHasUnrecoveredRawToolCall(text) {
				t.Fatalf("piHasUnrecoveredRawToolCall(%q) = true, want false", text)
			}
		}

		// 0 to 3 leading spaces are NOT CommonMark indented code blocks.
		for _, prefix := range []string{"", " ", "  ", "   "} {
			text := prefix + `<tool_call>{"name":"read","arguments":{"path":"a.go"}}</tool_call>`
			scan := piExtractRawToolCallBlocks(text)
			if len(scan.Blocks) != 1 {
				t.Fatalf("prefix %q: expected 1 block, got %+v", prefix, scan)
			}
			if !piHasUnrecoveredRawToolCall(text) {
				t.Fatalf("prefix %q: expected piHasUnrecoveredRawToolCall = true", prefix)
			}
		}

		// Indented JSON lines inside a top-level <tool_call> block are still extracted.
		indentedBody := "<tool_call>\n    {\"name\": \"read\", \"arguments\": {\"path\": \"a.go\"}}\n</tool_call>"
		if scan := piExtractRawToolCallBlocks(indentedBody); len(scan.Blocks) != 1 || !piHasUnrecoveredRawToolCall(indentedBody) {
			t.Fatalf("indented JSON body inside top-level tag: scan = %+v", scan)
		}

		// Public top-level <tool_call> after unindented closed private blocks or single-paragraph plain preamble still extracts.
		for _, validAfterContext := range []string{
			"<think>plan</think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"<think>\n> quote inside think\n```xml\n</think>\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"<|channel|>\u0085analysis<|message|>plan<|end|><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"<think><|analysis|>draft<|end|>NOTE</think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"<|analysis|><think>draft<|end|>NOTE</think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"<|channel|>analysis<|message|><think>draft<|channel|>final<|message|>NOTE</think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"Let me inspect the file.\n\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"Let me check tool_search and fixture_1.txt.\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
		} {
			if scan := piExtractRawToolCallBlocks(validAfterContext); len(scan.Blocks) != 1 || !piHasUnrecoveredRawToolCall(validAfterContext) {
				t.Fatalf("validAfterContext %q: scan = %+v", validAfterContext, scan)
			}
		}

		// R4 positive allowlist rejections: indented multiline private spans, CommonMark/GFM/HTML/setext/CR constructs,
		// fence-header private tags, leading control JSON envelopes, list/quote preambles, and trailing prose after </tool_call>.
		r4Rejected := []string{
			"- Checked step 1\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"> Example:\n\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"    <think>NOTE\n    </think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"\t<|analysis|>NOTE\n\t<|final|><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"  <think>NOTE</think>  <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"\\` `<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>`",
			"`\n===\n`<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>`",
			"Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n---",
			"Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n===",
			"Example\r\r    <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"```xml <think>NOTE\n```\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n</think>Visible",
			"<|channel|>\u0085analysis<|message|><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call><|end|>Visible",
			`{"action":"NO_REPLY","content":"<tool_call>{}</tool_call>"}`,
			`{"action":"NO_REPLY","content":<tool_call>{"name":"read","arguments":{"path":"fixture.txt"}}</tool_call>`,
			"Use <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call> to read files.",
			"Paragraph 1.\n\nParagraph 2.\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"~~~xml\n" + strings.Repeat("a", 4_194_400) + "\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n~~~",
			"\\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"Literal \\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"Example:\n\\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"\\<|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>",
			"Literal \\<|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>",
			"\\```tool_call\n{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}\n```",
			"\\~~~tool_call\n{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}\n~~~",
			"Literal \\\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"<think>plan</think>\\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"_Example_ <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"*Example* <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"__Example__ <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"**Example** <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"Checked **step 1**\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"Checked *step 1*\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"Checked _step 1_\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"Checked __step 1__\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			"*<tool_call>{}</tool_call>*",
			"_<tool_call>{}</tool_call>_",
			"**<tool_call>{}</tool_call>**",
			"__<tool_call>{}</tool_call>__",
			"~~<tool_call>{}</tool_call>~~",
			"Example *<tool_call>{}</tool_call>*",
			"Example _<tool_call>{}</tool_call>_",
			"<tool_call>{}</tool_call>\n---",
			"Example\n<tool_call>{}</tool_call>\n===\nBody",
			"Example <|tool_call|><think>NOTE</think><|/tool_call|>\n---",
			"Example <|tool_call|><|analysis|>NOTE<|end|><|/tool_call|>\n---",
			"Example <|tool_call|><think id=\"1\">NOTE</think><|/tool_call|>\n===\nBody",
			"Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n---",
			"Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n===\nBody",
			"Example <|tool_call|><think><|analysis|>draft<|return|>NOTE</think><|/tool_call|>\n---",
			"Example <|tool_call|><|analysis|><think>draft<|end|>NOTE</think><|/tool_call|>\n---",
		}
		for _, text := range r4Rejected {
			scan := piExtractRawToolCallBlocks(text)
			if len(scan.Blocks) != 0 || scan.Malformed || scan.UnrecoveredCandidate {
				t.Fatalf("r4Rejected len=%d: unexpected scan = %+v", len(text), scan)
			}
			if piHasUnrecoveredRawToolCall(text) {
				t.Fatalf("r4Rejected len=%d: piHasUnrecoveredRawToolCall = true, want false", len(text))
			}
		}
	})

	t.Run("flags unclosed, empty closed, malformed fenced, and oversized raw tool calls while ignoring non-JSON xml prose", func(t *testing.T) {
		t.Parallel()
		detected := []string{
			`<tool_call>{}`,
			"Working. <tool_call>",
			"Working. <tool_call>   ",
			"Working. <tool_call></tool_call>",
			"Working. <tool_call>  </tool_call>",
			"Working. <|tool_call|><|/tool_call|>",
			"Working. <tool_call><think>NOTE",
			`Working. <tool_call>"name":"read"</tool_call>`,
			"Working. <tool_call>" + strings.Repeat(" ", 513) + "{",
			"Working. <tool_call>{" + strings.Repeat("x", 262144),
			strings.Repeat("a", piRawToolCallMaxScanBytes+64) + `<tool_call>{"name":"read"}</tool_call>`,
			strings.Repeat("a", 4_194_400) + "\n~~~tool_call\n{}\n~~~",
			`Working. <tool_call>{<tool_call>{}</tool_call>TAIL}</tool_call>`,
			"```tool_call" + strings.Repeat(" ", 256) + "\n{\"name\":\"absent\"}\n```",
			"<tool_call>~~~json\n{\"name\":\"absent\",\"arguments\":{\"path\":\"</tool_call>TAIL\"}}\n~~~\n</tool_call>",
			strings.Repeat("<|tool_call|>", 33) + "{}" + strings.Repeat("<|/tool_call|>", 32) + "TAIL<|/tool_call|>",
			"```tool_call\n{}\n```",
			"```tool_call\n{broken",
			"```tool_call\nread(path='a.go')\n```",
			"Let me check.\n<tool_call>{}",
			"Let me check.\n<tool_call>\n```json\n{\"name\":\"read\"",
			`<tool_call>{"name":"read","arguments":{"path":"` + strings.Repeat("a", piRawToolCallMaxBlockBytes+64) + `"}}</tool_call>`,
			`<tool_call>{"name":"read","arguments":{"path":"` + strings.Repeat("\u4f8b", 11000) + `"}}</tool_call>`,
			`<tool_call>x {"name":"absent","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`,
			`<tool_call>name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`,
			`<tool_call>{name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`,
			`<tool_call><tool_call>{}</tool_call>`,
			`<tool_call>name":"read","arguments":{"path":"fixture.txt"}`,
			`<tool_call>null</tool_call>`,
			`<tool_call>true</tool_call>`,
			`<tool_call>false</tool_call>`,
			`<tool_call>0</tool_call>`,
			`<tool_call>42</tool_call>`,
			`<tool_call>-1.5</tool_call>`,
			`<tool_call>1e5</tool_call>`,
			"<tool_call>\n```json\nnull\n```\n</tool_call>",
			"<tool_call>{}</tool_call>\u00a0",
			"<|tool_call|>{}<|/tool_call|>\u00a0",
			"```tool_call\n{}\n```\n\u00a0",
			"<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\u00a0",
			`<tool_call>{"path":x"</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{"path":</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{"path":</tool_call>TAIL"}`,
			`<|tool_call|>{"path":<|/tool_call|>TAIL"}`,
			`<tool_call>{"path":}</tool_call>TAIL"}</tool_call>`,
			`<|tool_call|>{"path":}<|/tool_call|>TAIL"}<|/tool_call|>`,
			`<tool_call>[}</tool_call>TAIL"]</tool_call>`,
			`<tool_call>{"name":"absent","arguments":{"path":x"</tool_call>TAIL"}}</tool_call>`,
			`<|tool_call|>{"name":"absent","arguments":{"path":x"<|/tool_call|>TAIL"}}<|/tool_call|>`,
			`<tool_call>read(path=fixture.txt)`,
			`<tool_call>read(path=fixture.txt)</tool_call>`,
			`<tool_call>read (path=fixture.txt)`,
			`<tool_call>read (path=fixture.txt)</tool_call>`,
			`<tool_call>path=fixture.txt`,
			`<tool_call>path=fixture.txt</tool_call>`,
			`<tool_call>path = fixture.txt`,
			`<tool_call>path = fixture.txt</tool_call>`,
			`<tool_call>path: fixture.txt`,
			`<tool_call>path: fixture.txt</tool_call>`,
			`<tool_call>path : fixture.txt`,
			`<tool_call>path : fixture.txt</tool_call>`,
			`<tool_call>name" : "read"</tool_call>`,
		}
		for _, text := range detected {
			if !piHasUnrecoveredRawToolCall(text) {
				t.Fatalf("piHasUnrecoveredRawToolCall(len=%d) = false, want true", len(text))
			}
		}
		for _, prose := range []string{
			"<tool_call>plain prose example</tool_call>",
			"<tool_call>not valid JSON</tool_call>",
			"<tool_call>See section [1] for details.</tool_call>",
			"<tool_call>See section {1} for details.</tool_call>",
			"<tool_call>Items [a, b] are optional.</tool_call>",
			"<tool_call>Note: see section [1] for details.</tool_call>",
			"<tool_call>See section [1]</tool_call>",
			"<tool_call>See {name}</tool_call>",
			"<tool_call>Items [a, b]</tool_call>",
			"<tool_call>Note : see section [1]</tool_call>",
			"<tool_call>Format is {host}:{port}</tool_call>",
		} {
			if piHasUnrecoveredRawToolCall(prose) {
				t.Fatalf("expected non-JSON prose %q inside <tool_call> not to trigger leak detection", prose)
			}
		}
		if piHasUnrecoveredRawToolCall(strings.Repeat("plain prose without tool calls\n", 10000)) {
			t.Fatal("expected >256 KiB plain prose without tool calls not to trigger leak detection")
		}

		// UTF-8 byte boundary parity with JS: 11,000 copies of U+4F8B (33,039 UTF-8 bytes > 32 KiB)
		// exceeds block bounds, while 10,000 copies (30,039 UTF-8 bytes <= 32 KiB) extracts 1 block.
		overCJK := `<tool_call>{"name":"read","arguments":{"path":"` + strings.Repeat("\u4f8b", 11000) + `"}}</tool_call>`
		if scan := piExtractRawToolCallBlocks(overCJK); !scan.ExceededBounds || len(scan.Blocks) != 0 {
			t.Fatalf("overCJK scan = %+v, want ExceededBounds with 0 blocks", scan)
		}
		okCJK := `<tool_call>{"name":"read","arguments":{"path":"` + strings.Repeat("\u4f8b", 10000) + `"}}</tool_call>`
		if scan := piExtractRawToolCallBlocks(okCJK); scan.ExceededBounds || scan.Malformed || len(scan.Blocks) != 1 {
			t.Fatalf("okCJK scan = %+v, want 1 clean block", scan)
		}
	})

	t.Run("runs in strictly linear O(n) time on large adversarial inputs including 20000+ unmatched backtick runs", func(t *testing.T) {
		t.Parallel()
		var backtickRuns strings.Builder
		for i := 1; i <= 200; i++ {
			backtickRuns.WriteString(strings.Repeat("`", i))
			backtickRuns.WriteByte(' ')
		}
		// 20,000+ backticks across alternating unmatched patterns within 256 KiB scan cap.
		var manyUnmatched strings.Builder
		for i := 0; i < 4000; i++ {
			manyUnmatched.WriteString("`a ``b ```c ")
		}
		manyUnmatched.WriteString("````unmatched")

		// Strictly unmatched backtick runs (1..200 repeated across paragraphs, >20,000 backticks).
		var strictlyUnmatched strings.Builder
		for p := 0; p < 10; p++ {
			for k := 1; k <= 60; k++ {
				strictlyUnmatched.WriteString(strings.Repeat("`", k))
				strictlyUnmatched.WriteByte('x')
			}
			strictlyUnmatched.WriteString("\n\n")
		}

		inputs := []string{
			backtickRuns.String(),
			manyUnmatched.String(),
			strictlyUnmatched.String(),
			"`" + strings.Repeat("a", 200_000),
			"<tool_call>" + strings.Repeat(",   ", 8_000) + "</tool_call>",
			strings.Repeat("> <tool_call>{\"name\":\"read\"}</tool_call>\n", 4_000),
			strings.Repeat("    <tool_call>{\"name\":\"read\"}</tool_call>\n", 4_000),
			strings.Repeat("- ", 8_000) + "x",
			strings.Repeat("+ ", 8_000) + "x\n" + strings.Repeat("  ", 8_000) + "y",
			strings.Repeat("+ ", 8_000) + "> a\n" + strings.Repeat("z\n", 8_000),
		}
		for idx, in := range inputs {
			scan := piExtractRawToolCallBlocks(in)
			maxLinearSteps := 8*len(in) + 64
			if scan.scanSteps > maxLinearSteps {
				t.Fatalf("input[%d] (len=%d) took %d scan steps, exceeding linear O(n) bound %d", idx, len(in), scan.scanSteps, maxLinearSteps)
			}
			_ = piHasUnrecoveredRawToolCall(in)
		}

		// Deterministic paragraph-order invariance: a 445-run paragraph followed by
		// 50,000 one-tick paragraphs must execute the exact same O(n) step count in
		// either order without retained map-clear overhead.
		var largePara strings.Builder
		for i := 1; i <= 445; i++ {
			largePara.WriteString(strings.Repeat("`", i))
			largePara.WriteByte('x')
		}
		largePara.WriteString("\n\n")
		tinyParas := strings.Repeat("`\n\n", 50_000)
		firstScan := piExtractRawToolCallBlocks(largePara.String() + tinyParas)
		lastScan := piExtractRawToolCallBlocks(tinyParas + largePara.String())
		if firstScan.ExceededBounds || firstScan.Malformed || lastScan.ExceededBounds || lastScan.Malformed {
			t.Fatalf("unexpected order scan flags: first=%+v last=%+v", firstScan, lastScan)
		}
		if firstScan.scanSteps != lastScan.scanSteps {
			t.Fatalf("paragraph order changed deterministic step count: largeFirst=%d largeLast=%d", firstScan.scanSteps, lastScan.scanSteps)
		}
		maxOrderSteps := 8*(largePara.Len()+len(tinyParas)) + 64
		if firstScan.scanSteps > maxOrderSteps {
			t.Fatalf("order scanSteps = %d, exceeds linear O(n) bound %d", firstScan.scanSteps, maxOrderSteps)
		}

		// R6 Finding 3: Multi-block control, 6n-padded, and scalar batches run in strictly linear O(n) steps.
		for _, n := range []int{128, 256, 512, 1024} {
			base := strings.Repeat("<tool_call>{}</tool_call>", n)
			for _, batch := range []string{
				base,
				base + strings.Repeat(" ", 6*n),
				strings.Repeat("<tool_call>null</tool_call>", n),
			} {
				batchScan := piExtractRawToolCallBlocks(batch)
				if batchScan.Malformed || batchScan.ExceededBounds || len(batchScan.Blocks) != n {
					t.Fatalf("n=%d len=%d: unexpected batch scan = %+v", n, len(batch), batchScan)
				}
				if batchScan.scanSteps > 3*len(batch)+64 {
					t.Fatalf("n=%d len=%d: batch scanSteps=%d exceeds linear bound %d", n, len(batch), batchScan.scanSteps, 3*len(batch)+64)
				}
			}
		}
	})
}

func BenchmarkR2Order(b *testing.B) {
	var p strings.Builder
	for i := 1; i <= 445; i++ {
		p.WriteString(strings.Repeat("`", i))
		p.WriteByte('x')
	}
	p.WriteString("\n\n")
	q := strings.Repeat("`\n\n", 50_000)
	steps := piExtractRawToolCallBlocks(p.String() + q).scanSteps
	for _, tc := range []struct {
		name string
		text string
	}{
		{"largeFirst", p.String() + q},
		{"largeLast", q + p.String()},
	} {
		b.Run(tc.name, func(b *testing.B) {
			b.SetBytes(int64(len(tc.text)))
			for b.Loop() {
				s := piExtractRawToolCallBlocks(tc.text)
				if s.ExceededBounds || s.Malformed || len(s.Blocks) != 0 || s.scanSteps != steps {
					b.Fatal(len(tc.text), s.scanSteps)
				}
			}
		})
	}
}

func BenchmarkR2Paragraphs(b *testing.B) {
	var para strings.Builder
	for k := 1; k <= 35; k++ {
		para.WriteString(strings.Repeat("`", k))
		para.WriteByte('x')
	}
	para.WriteString("\n\n")
	unit := para.String()
	for _, count := range []int{1, 10, 60, 180, 360} {
		text := strings.Repeat(unit, count)
		b.Run(fmt.Sprintf("paras_%d", count), func(b *testing.B) {
			b.SetBytes(int64(len(text)))
			for b.Loop() {
				s := piExtractRawToolCallBlocks(text)
				if s.ExceededBounds || s.Malformed || len(s.Blocks) != 0 {
					b.Fatal(s)
				}
			}
		})
	}
}

func TestPiIsLocalRawToolCallModel(t *testing.T) {
	t.Parallel()

	localCases := []struct {
		name        string
		localEngine string
		pinnedModel string
		provider    string
		model       string
	}{
		{"localmodels-lib", "", "", "localmodels-lib-qwen3-8b", "qwen3-8b"},
		{"localmodels", "", "", "localmodels", "qwen3-8b"},
		{"localmodels-library non-byok", "", "localmodels-library/qwen3-8b", "", ""},
		{"omlx pinned", "omlx", "omlx/qwen3.5-9b", "", ""},
		{"ollama provider", "", "", "ollama", "qwen3:8b"},
		{"lmstudio provider", "", "", "lmstudio", "qwen3-8b"},
		{"llama.cpp provider", "", "", "llama.cpp", "qwen3-8b"},
		{"localEngine fallback without explicit provider", "llama.cpp", "", "", ""},
		{"localEngine fallback on pi-default", "llama.cpp", "pi-default", "", ""},
	}
	for _, tc := range localCases {
		if !piIsLocalRawToolCallModel(tc.localEngine, tc.pinnedModel, tc.provider, tc.model) {
			t.Fatalf("%s: expected true", tc.name)
		}
	}

	nonLocalCases := []struct {
		name        string
		localEngine string
		pinnedModel string
		provider    string
		model       string
	}{
		{"amazon-bedrock with localEngine", "llama.cpp", "amazon-bedrock/demo", "amazon-bedrock", "demo"},
		{"amazon-bedrock pinned only with localEngine", "llama.cpp", "amazon-bedrock/demo", "", "demo"},
		{"google-vertex with localEngine", "llama.cpp", "", "google-vertex", "gemini-2.5-pro"},
		{"openrouter with mlx-community model id", "llama.cpp", "openrouter/mlx-community/test", "openrouter", "mlx-community/test"},
		{"openrouter model id without provider", "llama.cpp", "", "", "openrouter/mlx-community/test"},
		{"anthropic cloud", "llama.cpp", "anthropic/claude-sonnet-4-5", "anthropic", "claude-sonnet-4-5"},
		{"openai cloud", "llama.cpp", "openai/gpt-5", "openai", "gpt-5"},
		{"google cloud", "llama.cpp", "google/gemini-2.5-pro", "google", "gemini-2.5-pro"},
		{"xai cloud", "llama.cpp", "xai/grok-4", "xai", "grok-4"},
		{"deepseek cloud", "llama.cpp", "deepseek/deepseek-r1", "deepseek", "deepseek-r1"},
		{"arbitrary unknown cloud provider", "llama.cpp", "", "my-cloud-vendor", "mlx-community/qwen"},
		{"omlx-cloud-proxy non-canonical prefix", "omlx", "omlx-cloud-proxy/qwen3-8b", "omlx-cloud-proxy", "qwen3-8b"},
		{"BYOK with localEngine", "polystrata", "localmodels-byok/qwen3-8b", "localmodels-byok", "qwen3-8b"},
		{"localmodels-library/localmodels-byok nested", "polystrata", "localmodels-library/localmodels-byok/qwen3-8b", "localmodels-library", "localmodels-byok/qwen3-8b"},
		{"localmodels-library/localmodels-byok pinned", "polystrata", "localmodels-library/localmodels-byok/qwen3-8b", "", ""},
		{"extgw-magpie", "omlx", "extgw-magpie/qwen3-8b", "extgw-magpie", "qwen3-8b"},
		{"extgw-* prefix", "omlx", "extgw-custom/omlx/qwen3-8b", "extgw-custom", "omlx/qwen3-8b"},
		{"bare mlx-community id without local provider", "llama.cpp", "", "", "mlx-community/test"},
	}
	for _, tc := range nonLocalCases {
		if piIsLocalRawToolCallModel(tc.localEngine, tc.pinnedModel, tc.provider, tc.model) {
			t.Fatalf("%s: expected false", tc.name)
		}
	}
}

func TestPiMarkupFilterRawToolCallsAndMarkdownProtection(t *testing.T) {
	t.Parallel()

	// R1 Repro #2: unclosed XML JSON, fenced tool_call, and quoted </tool_call> must never leak.
	suppressed := []struct {
		name     string
		input    string
		want     string
		detected bool
	}{
		{"unclosed xml json", "<tool_call>{}", "", true},
		{"fenced tool_call", "```tool_call\n{}\n```", "", true},
		{"padded fenced tool_call", "```tool_call" + strings.Repeat(" ", 256) + "\n{\"name\":\"absent\",\"arguments\":{\"path\":\"</tool_call>TAIL\"}}\n```", "", true},
		{"tilde inner json wrapper", "<tool_call>~~~json\n{\"name\":\"absent\",\"arguments\":{\"path\":\"</tool_call>TAIL\"}}\n~~~\n</tool_call>", "", true},
		{"depth-33 special tool_call", strings.Repeat("<|tool_call|>", 33) + "{}" + strings.Repeat("<|/tool_call|>", 32) + "TAIL<|/tool_call|>", "", true},
		{"empty closed xml tool_call", "Working. <tool_call>  </tool_call>", "Working. ", true},
		{"empty closed special tool_call", "Working. <|tool_call|><|/tool_call|>", "Working. ", true},
		{"fenced tool_call with surrounding prose", "Before\n```tool_call\n{\"name\":\"read\"}\n```\nAfter", "Before\nAfter", false},
		{"quoted close tag in json string", `<tool_call>{"text":"foo </tool_call> bar"}</tool_call>`, "", true},
		{"quoted close tag with trailing prose", `<tool_call>{"text":"foo </tool_call> bar"}</tool_call>Done`, "Done", false},
		{"escaped quote before quoted close tag", `<tool_call>{"text":"a \" </tool_call> b \\"} </tool_call>Done`, "Done", false},
		{"unclosed quoted close tag", `<tool_call>{"text":"foo </tool_call> bar"`, "", true},
		{"inner json fence with quoted close tag", "<tool_call>\n```json\n{\"text\":\"foo </tool_call> bar\"}\n```\n</tool_call>OK", "OK", false},
		{"special tool_call with quoted close tag", `<|tool_call|>{"text":"<|/tool_call|>"}<|/tool_call|>OK`, "OK", false},
	}
	for _, tc := range suppressed {
		if got := piHasUnrecoveredRawToolCall(tc.input); got != tc.detected {
			t.Fatalf("%s: piHasUnrecoveredRawToolCall = %v, want %v", tc.name, got, tc.detected)
		}
		if got := piFilterMarkup(tc.input); got != tc.want {
			t.Fatalf("%s: piFilterMarkup = %q, want %q", tc.name, got, tc.want)
		}
		// Byte-by-byte streaming check: verify zero leaked markup during push AND after flush.
		var f piMarkupFilter
		var streamed strings.Builder
		for i := range len(tc.input) {
			streamed.WriteString(f.push(tc.input[i : i+1]))
		}
		final := streamed.String() + f.flush()
		if final != tc.want {
			t.Fatalf("%s: bytewise streamed+flush = %q, want %q", tc.name, final, tc.want)
		}
		if tc.want == "" && streamed.String() != "" {
			t.Fatalf("%s: streamed leaked %q before flush", tc.name, streamed.String())
		}
	}

	// Ordinary markdown fences, 4-space/tab indented code, and blockquotes must NOT be stripped.
	preserved := []string{
		"```xml\n<tool_call>{\"name\":\"read\"}</tool_call>\n```",
		"```json\n{\"action\":\"NO_REPLY\"}\n```",
		"````markdown\n```tool_call\n{}\n```\n````",
		"    <tool_call>{}</tool_call>",
		"\t<tool_call>{}</tool_call>",
		"   \t<tool_call>{}</tool_call>",
		"    ```tool_call\n    {}\n    ```",
		"> <tool_call>{}</tool_call>",
		"Intro:\n    <tool_call>{}</tool_call>\nDone",
	}
	for _, sample := range preserved {
		if got := piFilterMarkup(sample); got != sample {
			t.Fatalf("preserved sample %q was altered to %q", sample, got)
		}
		var f piMarkupFilter
		var out strings.Builder
		for i := range len(sample) {
			out.WriteString(f.push(sample[i : i+1]))
		}
		if got := out.String() + f.flush(); got != sample {
			t.Fatalf("bytewise preserved sample %q was altered to %q", sample, got)
		}
	}
}

type inProcessPiScriptStep struct {
	provider string
	model    string
	text     string
	deltas   []string
}

func runInProcessPiTurnScript(t *testing.T, localEngine, requestedModel string, steps []inProcessPiScriptStep) (Outcome, []string, string) {
	t.Helper()

	sessionDir := t.TempDir()
	contextDir := t.TempDir()
	sessionID := "pi-raw-tc-" + piRandomHex(6)
	header, err := json.Marshal(map[string]any{
		"type": "session",
		"id":   sessionID,
		"cwd":  contextDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionDir, "2026-01-01_"+sessionID+".jsonl"), append(header, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
	})
	closed := make(chan struct{})
	stderrDone := make(chan struct{})
	exited := make(chan struct{})

	go func() {
		_, _ = io.Copy(io.Discard, stderrR)
		close(stderrDone)
	}()

	proc := &piProcess{
		sessionID:  sessionID,
		sessionDir: sessionDir,
		contextDir: contextDir,
		stdin:      stdinW,
		stdout:     stdoutR,
		stderrR:    stderrR,
		closed:     closed,
		stderrDone: stderrDone,
		exited:     exited,
		pending:    map[string]chan piReply{},
	}
	proc.res.bind(filepath.Join(sessionDir, sessionID), Profile{ContextKey: "ctx-" + sessionID, AgentID: "agent-raw-tc"})
	t.Cleanup(func() {
		piResidents.forget(proc)
	})

	var promptsMu sync.Mutex
	var prompts []string

	stateProvider, stateModel := "localmodels-lib-qwen3-8b", "qwen3-8b"
	if len(steps) > 0 && steps[0].provider != "" {
		stateProvider, stateModel = steps[0].provider, steps[0].model
	}

	go func() {
		defer func() {
			_ = stdoutW.Close()
			_ = stderrW.Close()
			close(exited)
		}()
		writeFrame := func(v any) {
			raw, _ := json.Marshal(v)
			_, _ = stdoutW.Write(append(raw, '\n'))
		}
		scanner := bufio.NewScanner(stdinR)
		promptIdx := 0
		for scanner.Scan() {
			var req map[string]any
			if json.Unmarshal(scanner.Bytes(), &req) != nil {
				continue
			}
			id, _ := req["id"].(string)
			cmd, _ := req["type"].(string)
			switch cmd {
			case "get_state":
				writeFrame(map[string]any{
					"type":    "response",
					"id":      id,
					"command": "get_state",
					"success": true,
					"data": map[string]any{
						"sessionId": sessionID,
						"model": map[string]any{
							"provider":      stateProvider,
							"id":            stateModel,
							"contextWindow": 32768,
							"maxTokens":     4096,
						},
						"isStreaming": false,
					},
				})
			case "clear_queue":
				writeFrame(map[string]any{
					"type":    "response",
					"id":      id,
					"command": "clear_queue",
					"success": true,
					"data":    map[string]any{"steering": []string{}, "followUp": []string{}},
				})
			case "prompt":
				msg, _ := req["message"].(string)
				promptsMu.Lock()
				prompts = append(prompts, msg)
				promptsMu.Unlock()
				step := steps[min(promptIdx, len(steps)-1)]
				promptIdx++
				writeFrame(map[string]any{
					"type":    "response",
					"id":      id,
					"command": "prompt",
					"success": true,
					"data":    map[string]any{"disposition": "started"},
				})
				writeFrame(map[string]any{"type": "agent_start"})
				writeFrame(map[string]any{
					"type":    "message_start",
					"message": map[string]any{"role": "assistant"},
				})
				for _, delta := range step.deltas {
					writeFrame(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": delta,
						},
					})
				}
				writeFrame(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   step.provider,
						"model":      step.model,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": step.text}},
					},
				})
				writeFrame(map[string]any{"type": "agent_end"})
				writeFrame(map[string]any{"type": "agent_settled"})
			}
		}
	}()

	go proc.read()

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	turn := newPiTurn(ctx, cancel, proc, false, releaseFence{}, nil)
	turn.localEngine = localEngine
	turn.requestedModel = requestedModel
	if err := proc.bind(turn); err != nil {
		t.Fatal(err)
	}

	var streamedMu sync.Mutex
	var streamed strings.Builder
	eventsDone := make(chan struct{})
	go turn.drive("Run the requested step")
	go func() {
		defer close(eventsDone)
		for ev := range turn.events {
			if ev.Kind == EventText {
				streamedMu.Lock()
				streamed.WriteString(ev.Body)
				streamedMu.Unlock()
			}
		}
	}()

	outcome := <-turn.outcome
	<-eventsDone
	promptsMu.Lock()
	gotPrompts := append([]string(nil), prompts...)
	promptsMu.Unlock()
	streamedMu.Lock()
	gotStreamed := streamed.String()
	streamedMu.Unlock()
	return outcome, gotPrompts, gotStreamed
}

func TestPiTurnRawToolCallLeakBoundedRecoveryAndCloudPassthrough(t *testing.T) {
	treeStub := func(*exec.Cmd, time.Duration) bool { return true }
	prevTree := piTreeCheck.Swap(&treeStub)
	t.Cleanup(func() { piTreeCheck.Store(prevTree) })

	t.Run("local model recovers on bounded retry after unrecovered raw tool_call leak", func(t *testing.T) {
		outcome, prompts, _ := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
			{
				provider: "localmodels-lib-qwen3-8b",
				model:    "qwen3-8b",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {"x": 1}}</tool_call>`,
			},
			{
				provider: "localmodels-lib-qwen3-8b",
				model:    "qwen3-8b",
				text:     "Recovered cleanly with a direct answer.",
			},
		})
		if outcome.Status != statusCompleted {
			t.Fatalf("outcome = %+v, want completed after bounded retry", outcome)
		}
		if outcome.Output != "Recovered cleanly with a direct answer." {
			t.Fatalf("output = %q, want recovered answer", outcome.Output)
		}
		if len(prompts) != 2 {
			t.Fatalf("prompts count = %d, want 2: %q", len(prompts), prompts)
		}
		if prompts[1] != piRawToolCallRetryText {
			t.Fatalf("retry prompt = %q, want %q", prompts[1], piRawToolCallRetryText)
		}
	})

	t.Run("unclosed XML, malformed fenced tool_call, and prose-prefixed raw tool_call trigger bounded retry and never stream raw markup", func(t *testing.T) {
		cases := []struct {
			name   string
			text   string
			deltas []string
		}{
			{
				name:   "unclosed xml tool_call",
				text:   "<tool_call>{}",
				deltas: []string{"<tool_", "call>{", "}"},
			},
			{
				name:   "malformed fenced tool_call",
				text:   "```tool_call\n{}\n```",
				deltas: []string{"``", "`tool_call\n", "{}\n``", "`"},
			},
			{
				name:   "prose prefix before unclosed tool_call",
				text:   "Let me check.\n<tool_call>{}",
				deltas: []string{"Let me check.\n", "<tool_call>", "{}"},
			},
			{
				name:   "prose prefix before malformed fenced tool_call",
				text:   "Let me check.\n```tool_call\n{}\n```",
				deltas: []string{"Let me check.\n", "```tool_call\n", "{}\n```"},
			},
			{
				name:   "quoted close tag inside json argument",
				text:   `<tool_call>{"name":"undeclared","arguments":{"text":"foo </tool_call> bar"}}</tool_call>`,
				deltas: []string{`<tool_call>{"name":"undeclared","arguments":{"text":"foo `, `</tool_call> bar"}}`, `</tool_call>`},
			},
			{
				name:   "bare unclosed tool_call opener after prose",
				text:   "Working. <tool_call>",
				deltas: []string{"Working. ", "<tool_", "call>"},
			},
			{
				name:   "missing opening brace json-like body",
				text:   `Working. <tool_call>"name":"read"</tool_call>`,
				deltas: []string{"Working. ", `<tool_call>"name":`, `"read"</tool_call>`},
			},
			{
				name:   "513 spaces before unclosed json brace",
				text:   "Working. <tool_call>" + strings.Repeat(" ", 513) + "{",
				deltas: []string{"Working. <tool_call>", strings.Repeat(" ", 513), "{"},
			},
			{
				name:   "nested malformed json tool_call never leaks TAIL",
				text:   `Working. <tool_call>{<tool_call>{}</tool_call>TAIL}</tool_call>`,
				deltas: []string{"Working. <tool_call>{", "<tool_call>{}</tool_call>", "TAIL}</tool_call>"},
			},
			{
				name:   "nbsp-prefixed json with quoted closing tag never leaks TAIL",
				text:   "<tool_call>\u00a0" + `{"name":"absent","arguments":{"x":"</tool_call>TAIL"}}</tool_call>`,
				deltas: []string{"<tool_call>", "\u00a0", `{"name":"absent","arguments":{"x":"</tool_call>`, `TAIL"}}</tool_call>`},
			},
			{
				name:   "padded inner json fence header with quoted closing tag never leaks TAIL",
				text:   "<tool_call>\n```json" + strings.Repeat(" ", 40) + "\n" + `{"name":"absent","arguments":{"x":"</tool_call>TAIL"}}` + "\n```\n</tool_call>",
				deltas: []string{"<tool_call>\n```json" + strings.Repeat(" ", 40) + "\n", `{"name":"absent","arguments":{"x":"</tool_call>TAIL"}}`, "\n```\n</tool_call>"},
			},
			{
				name:   "malformed prefix before json with quoted closing tag never leaks TAIL",
				text:   `<tool_call>x {"name":"absent","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`,
				deltas: []string{"<tool_call>x ", `{"name":"absent","arguments":{"path":"</tool_call>`, `TAIL"}}</tool_call>`},
			},
			{
				name:   "missing initial quote with quoted closing tag retries and never leaks TAIL",
				text:   `<tool_call>name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`,
				deltas: []string{`<tool_call>name":"read","arguments":{"path":"`, `</tool_call>TAIL"}}`, `</tool_call>`},
			},
			{
				name:   "unclosed outer xml with nested tool_call never flushes at EOF",
				text:   `<tool_call><tool_call>{}</tool_call>`,
				deltas: []string{"<tool_call>", "<tool_call>{}", "</tool_call>"},
			},
			{
				name:   "unclosed malformed argument fragment never flushes at EOF",
				text:   `<tool_call>name":"read","arguments":{"path":"fixture.txt"}`,
				deltas: []string{`<tool_call>name":"read",`, `"arguments":{"path":"fixture.txt"}`},
			},
			{
				name:   "scalar json null inside xml tool_call triggers bounded retry",
				text:   `<tool_call>null</tool_call>`,
				deltas: []string{"<tool_call>", "null", "</tool_call>"},
			},
			{
				name:   "trailing NBSP after closed xml tool_call triggers bounded retry",
				text:   "<tool_call>{}</tool_call>\u00a0",
				deltas: []string{"<tool_call>{}", "</tool_call>", "\u00a0"},
			},
		}
		for _, tc := range cases {
			outcome, prompts, streamed := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
				{
					provider: "localmodels-lib-qwen3-8b",
					model:    "qwen3-8b",
					text:     tc.text,
					deltas:   tc.deltas,
				},
				{
					provider: "localmodels-lib-qwen3-8b",
					model:    "qwen3-8b",
					text:     "Recovered cleanly.",
					deltas:   []string{"Recovered cleanly."},
				},
			})
			if outcome.Status != statusCompleted || outcome.Output != "Recovered cleanly." {
				t.Fatalf("%s: outcome = %+v, want recovered completion", tc.name, outcome)
			}
			if len(prompts) != 2 || prompts[1] != piRawToolCallRetryText {
				t.Fatalf("%s: prompts = %q, want 2 prompts with raw retry", tc.name, prompts)
			}
			if strings.Contains(streamed, "<tool_call>") || strings.Contains(streamed, "```tool_call") || strings.Contains(streamed, "</tool_call>") || strings.Contains(streamed, "TAIL") {
				t.Fatalf("%s: streamed deltas leaked raw tool_call markup: %q", tc.name, streamed)
			}

			// Verify exhaustion fails cleanly without leaking raw markup.
			failedOutcome, failedPrompts, failedStreamed := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
				{
					provider: "localmodels-lib-qwen3-8b",
					model:    "qwen3-8b",
					text:     tc.text,
					deltas:   tc.deltas,
				},
			})
			if failedOutcome.Status != statusFailed || failedOutcome.Output != "" {
				t.Fatalf("%s exhausted: outcome = %+v, want failed with empty output", tc.name, failedOutcome)
			}
			if len(failedPrompts) != 1+piMaxInvalidToolCallRetries {
				t.Fatalf("%s exhausted: prompts = %d, want %d", tc.name, len(failedPrompts), 1+piMaxInvalidToolCallRetries)
			}
			if strings.Contains(failedStreamed, "<tool_call>") || strings.Contains(failedStreamed, "```tool_call") || strings.Contains(failedStreamed, "</tool_call>") || strings.Contains(failedStreamed, "TAIL") {
				t.Fatalf("%s exhausted: streamed deltas leaked raw tool_call markup: %q", tc.name, failedStreamed)
			}
		}
	})

	t.Run("local model fails cleanly with invalid_tool_call diagnostics after bounded retries exhaust", func(t *testing.T) {
		outcome, prompts, _ := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
			{
				provider: "localmodels-lib-qwen3-8b",
				model:    "qwen3-8b",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {}}</tool_call>`,
			},
		})
		if outcome.Status != statusFailed {
			t.Fatalf("outcome = %+v, want failed after exhausting retries", outcome)
		}
		if outcome.Error != piRawToolCallFailureText {
			t.Fatalf("outcome.Error = %q, want %q", outcome.Error, piRawToolCallFailureText)
		}
		if outcome.Diagnostics.Code != "invalid_tool_call" {
			t.Fatalf("outcome.Diagnostics.Code = %q, want invalid_tool_call", outcome.Diagnostics.Code)
		}
		if len(prompts) != 1+piMaxInvalidToolCallRetries {
			t.Fatalf("prompts count = %d, want %d", len(prompts), 1+piMaxInvalidToolCallRetries)
		}
	})

	t.Run("cloud providers pass through untouched without local raw tool_call retries even with LocalEngine set", func(t *testing.T) {
		gwOutcome, gwPrompts, _ := runInProcessPiTurnScript(t, "llama.cpp", "extgw-magpie/claude-sonnet-4-5", []inProcessPiScriptStep{
			{
				provider: "extgw-magpie",
				model:    "claude-sonnet-4-5",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {}}</tool_call>`,
			},
		})
		if gwOutcome.Status != statusCompleted || len(gwPrompts) != 1 {
			t.Fatalf("cloud gateway outcome = %+v prompts=%d, want completed pass-through", gwOutcome, len(gwPrompts))
		}

		for _, prov := range []string{"anthropic", "openai", "google", "google-vertex", "amazon-bedrock", "openrouter"} {
			turn := newTestPiTurn(t)
			turn.localEngine = "llama.cpp"
			turn.requestedModel = prov + "/mlx-community/test"
			turn.apply(piEventFrame{
				Type:    "message_end",
				Message: json.RawMessage(`{"role":"assistant","provider":"` + prov + `","model":"mlx-community/test","stopReason":"stop","content":[{"type":"text","text":"<tool_call>{\"name\":\"undeclared_tool\",\"arguments\":{}}</tool_call>"}]}`),
			}, time.Now())
			if turn.rawToolCallLeak || turn.failure != "" {
				t.Fatalf("cloud provider %q must never trigger rawToolCallLeak (leak=%v failure=%q)", prov, turn.rawToolCallLeak, turn.failure)
			}
		}

		// Pinned cloud model with empty message.provider still blocks localEngine fallback.
		pinnedCloudTurn := newTestPiTurn(t)
		pinnedCloudTurn.localEngine = "llama.cpp"
		pinnedCloudTurn.requestedModel = "amazon-bedrock/demo"
		pinnedCloudTurn.apply(piEventFrame{
			Type:    "message_end",
			Message: json.RawMessage(`{"role":"assistant","provider":"","model":"demo","stopReason":"stop","content":[{"type":"text","text":"<tool_call>{}"}]}`),
		}, time.Now())
		if pinnedCloudTurn.rawToolCallLeak || pinnedCloudTurn.failure != "" {
			t.Fatalf("pinned amazon-bedrock/demo must never trigger rawToolCallLeak (leak=%v failure=%q)", pinnedCloudTurn.rawToolCallLeak, pinnedCloudTurn.failure)
		}
	})

	t.Run("BYOK model passes through untouched even when LocalEngine is populated", func(t *testing.T) {
		outcome, prompts, _ := runInProcessPiTurnScript(t, "polystrata", "localmodels-byok/qwen3-8b", []inProcessPiScriptStep{
			{
				provider: "localmodels-byok",
				model:    "qwen3-8b",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {}}</tool_call>`,
			},
		})
		if outcome.Status != statusCompleted {
			t.Fatalf("BYOK outcome = %+v, want completed pass-through", outcome)
		}
		if len(prompts) != 1 {
			t.Fatalf("BYOK prompts count = %d, want 1 (no local retries)", len(prompts))
		}

		// BYOK mirrors of malformed JSON prefixes, missing initial quotes, and incomplete nested/argument fragments
		// must receive zero local retries AND leak zero tool markup or argument tails to public output/stream.
		for _, byokCase := range []string{
			`<tool_call>x {"name":"absent","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`,
			`<tool_call>name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`,
			`<tool_call><tool_call>{}</tool_call>`,
			`<tool_call>name":"read","arguments":{"path":"fixture.txt"}`,
		} {
			byokOut, byokPrompts, byokStreamed := runInProcessPiTurnScript(t, "polystrata", "localmodels-byok/qwen3-8b", []inProcessPiScriptStep{
				{
					provider: "localmodels-byok",
					model:    "qwen3-8b",
					text:     byokCase,
					deltas:   []string{byokCase[:12], byokCase[12:]},
				},
			})
			if byokOut.Status != statusCompleted || len(byokPrompts) != 1 {
				t.Fatalf("BYOK %q: outcome=%+v prompts=%d, want 1-request completion", byokCase, byokOut, len(byokPrompts))
			}
			if byokOut.Output != "" || byokStreamed != "" {
				t.Fatalf("BYOK %q leaked output=%q streamed=%q, want empty", byokCase, byokOut.Output, byokStreamed)
			}
		}
	})

	t.Run("local model markdown code fence, list/quote containers, and private spans do not trigger retry", func(t *testing.T) {
		preservedExamples := []string{
			"Use this format:\n```xml\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"Indented example:\n    <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"Tab example:\n\t<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"- ~~~xml\n  <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n  ~~~",
			"1. ```xml\n   <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n   ```",
			"- <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"* <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"+ <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"1. <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"- <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}<|/tool_call|>",
			"* <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}<|/tool_call|>",
			"+ <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}<|/tool_call|>",
			"1. <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}<|/tool_call|>",
			"Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n---",
			"Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n===",
			"\\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"Literal \\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"\\<|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}<|/tool_call|>",
			"> Example:\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
			"Example `<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>` here.",
			"Example ``<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>`` here.",
			"\\` `<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>`",
			"# Heading <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
		}
		for _, text := range preservedExamples {
			outcome, prompts, _ := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
				{
					provider: "localmodels-lib-qwen3-8b",
					model:    "qwen3-8b",
					text:     text,
				},
			})
			if outcome.Status != statusCompleted || outcome.Output != text {
				t.Fatalf("markdown example %q: outcome = %+v, want completed with text preserved", text, outcome)
			}
			if len(prompts) != 1 {
				t.Fatalf("markdown example %q: prompts count = %d, want 1", text, len(prompts))
			}
		}

		privateExamples := []struct {
			text string
			want string
		}{
			{
				text: "<think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call></think>Visible",
				want: "Visible",
			},
			{
				text: "    <think>\nNOTE\n</think>Visible",
				want: "    Visible",
			},
			{
				text: "\t<|analysis|><tool_call>{\"name\":\"read\"}</tool_call><|final|>Visible",
				want: "\tVisible",
			},
			{
				text: "    <think>NOTE\n    </think><tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
				want: "    <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
			},
			{
				text: `{"action":"NO_REPLY","content":"<tool_call>{}</tool_call>"}`,
				want: "",
			},
		}
		for _, tc := range privateExamples {
			outcome, prompts, streamed := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
				{
					provider: "localmodels-lib-qwen3-8b",
					model:    "qwen3-8b",
					text:     tc.text,
					deltas:   []string{tc.text[:6], tc.text[6:]},
				},
			})
			if outcome.Status != statusCompleted || outcome.Output != tc.want || streamed != tc.want {
				t.Fatalf("private example %q: outcome=%+v streamed=%q, want %q", tc.text, outcome, streamed, tc.want)
			}
			if len(prompts) != 1 {
				t.Fatalf("private example %q: prompts=%d, want 1", tc.text, len(prompts))
			}
		}
	})

	t.Run("R6 matrix: 27 setext private confirmations, 20 quote-deletion sweeps, emphasis, tag-only setext, EOF call/KV, and bracketed prose", func(t *testing.T) {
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
		widths := []int{1, 9, 4096}

		// 1. P1: 3 base private variants + 3 nested channel-in-think variants x 3 providers x 3 fragment widths = 27 + 27 setext confirmations -> 0/54 private leaks.
		setextPrivateVariants := []struct {
			input string
			want  string
		}{
			{"Example <|tool_call|><think>NOTE</think><|/tool_call|>\n---", "Example \n---"},
			{"Example <|tool_call|><|analysis|>NOTE<|end|><|/tool_call|>\n---", "Example \n---"},
			{"Example <|tool_call|><think id=\"1\">NOTE</think><|/tool_call|>\n===\nBody", "Example \n===\nBody"},
			{"Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n---", "Example \n---"},
			{"Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n===\nBody", "Example \n===\nBody"},
			{"Example <|tool_call|><think><|analysis|>draft<|return|>NOTE</think><|/tool_call|>\n---", "Example \n---"},
		}
		for _, variant := range setextPrivateVariants {
			for _, prov := range providers {
				for _, w := range widths {
					out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
						{
							provider: prov.provider,
							model:    prov.model,
							text:     variant.input,
							deltas:   chunkByWidth(variant.input, w),
						},
					})
					if out.Status != statusCompleted || len(prompts) != 1 {
						t.Fatalf("P1 setext %s w=%d: outcome=%+v prompts=%d", prov.name, w, out, len(prompts))
					}
					if out.Output != variant.want || streamed != variant.want {
						t.Fatalf("P1 setext %s w=%d: output=%q streamed=%q, want %q", prov.name, w, out.Output, streamed, variant.want)
					}
					if strings.Contains(out.Output, "NOTE") || strings.Contains(streamed, "NOTE") {
						t.Fatalf("P1 private NOTE leaked on %s w=%d", prov.name, w)
					}
				}
			}
		}

		// 2. P2 Finding 2 + R7 P2-1: unresolved ambiguous tails, stray-brace opening-quote deletions, and all 20 single-quote deletions recover locally and leak 0 TAIL on BYOK/gateway.
		for _, unresolved := range []string{
			`<tool_call>{"path":</tool_call>TAIL"}`,
			`<|tool_call|>{"path":<|/tool_call|>TAIL"}`,
			`<tool_call>{"path":}</tool_call>TAIL"}</tool_call>`,
			`<|tool_call|>{"path":}<|/tool_call|>TAIL"}<|/tool_call|>`,
		} {
			for _, prov := range providers {
				for _, w := range widths {
					if prov.isLocal {
						out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
							{provider: prov.provider, model: prov.model, text: unresolved, deltas: chunkByWidth(unresolved, w)},
							{provider: prov.provider, model: prov.model, text: "Recovered", deltas: []string{"Recovered"}},
						})
						if out.Status != statusCompleted || out.Output != "Recovered" || len(prompts) != 2 || streamed != "Recovered" {
							t.Fatalf("R7 P2-1 local w=%d %q: out=%+v prompts=%d streamed=%q", w, unresolved, out, len(prompts), streamed)
						}
					} else {
						out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
							{provider: prov.provider, model: prov.model, text: unresolved, deltas: chunkByWidth(unresolved, w)},
						})
						if out.Status != statusCompleted || len(prompts) != 1 || out.Output != "" || streamed != "" {
							t.Fatalf("R7 P2-1 %s w=%d %q: out=%+v prompts=%d streamed=%q", prov.name, w, unresolved, out, len(prompts), streamed)
						}
					}
				}
			}
		}

		var quoteCases []string
		quoteCases = append(quoteCases,
			`<tool_call>{"path":x"</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{"path":</tool_call>TAIL"}</tool_call>`,
			`<tool_call>{"name":"absent","arguments":{"path":x"</tool_call>TAIL"}}</tool_call>`,
			`<|tool_call|>{"name":"absent","arguments":{"path":x"<|/tool_call|>TAIL"}}<|/tool_call|>`,
		)
		for _, wrap := range [][2]string{
			{"<tool_call>", "</tool_call>"},
			{"<|tool_call|>", "<|/tool_call|>"},
		} {
			canonical := `{"name":"absent","arguments":{"path":"` + wrap[1] + `TAIL"}}`
			for i := 0; i < len(canonical); i++ {
				if canonical[i] == '"' {
					quoteCases = append(quoteCases, wrap[0]+canonical[:i]+canonical[i+1:]+wrap[1])
				}
			}
		}
		for _, qc := range quoteCases {
			localOut, localPrompts, localStreamed := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
				{
					provider: "localmodels-lib-qwen3-8b",
					model:    "qwen3-8b",
					text:     qc,
					deltas:   chunkByWidth(qc, 9),
				},
				{
					provider: "localmodels-lib-qwen3-8b",
					model:    "qwen3-8b",
					text:     "Recovered",
					deltas:   []string{"Recovered"},
				},
			})
			if localOut.Status != statusCompleted || localOut.Output != "Recovered" || len(localPrompts) != 2 {
				t.Fatalf("Finding 2 local %q: outcome=%+v prompts=%d", qc, localOut, len(localPrompts))
			}
			if strings.Contains(localStreamed, "TAIL") || strings.Contains(localStreamed, "tool_call") {
				t.Fatalf("Finding 2 local %q leaked streamed=%q", qc, localStreamed)
			}

			for _, prov := range providers[1:] {
				nlOut, nlPrompts, nlStreamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
					{
						provider: prov.provider,
						model:    prov.model,
						text:     qc,
						deltas:   chunkByWidth(qc, 9),
					},
				})
				if nlOut.Status != statusCompleted || len(nlPrompts) != 1 || nlOut.Output != "" || nlStreamed != "" {
					t.Fatalf("Finding 2 %s %q: out=%+v prompts=%d streamed=%q", prov.name, qc, nlOut, len(nlPrompts), nlStreamed)
				}
			}
		}

		// 3. P2 Findings 4 & 5: Emphasis and tag-only setext headings preserve exact streamed and final Markdown without retry.
		for _, md := range []string{
			"*<tool_call>{}</tool_call>*",
			"**<tool_call>{}</tool_call>**",
			"_<tool_call>{}</tool_call>_",
			"__<tool_call>{}</tool_call>__",
			"~~<tool_call>{}</tool_call>~~",
			"_Example_ <tool_call>{}</tool_call>",
			"*Example* <tool_call>{}</tool_call>",
			"Example *<tool_call>{}</tool_call>*",
			"Example _<tool_call>{}</tool_call>_",
			"<tool_call>{}</tool_call>\n---",
			"<|tool_call|>{}<|/tool_call|>\n===",
			"Example\n<tool_call>{}</tool_call>\n===\nBody",
		} {
			for _, prov := range providers {
				for _, w := range []int{1, 9} {
					out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
						{
							provider: prov.provider,
							model:    prov.model,
							text:     md,
							deltas:   chunkByWidth(md, w),
						},
					})
					if out.Status != statusCompleted || len(prompts) != 1 || out.Output != md || streamed != md {
						t.Fatalf("Findings 4/5 %s w=%d %q: out=%q streamed=%q prompts=%d", prov.name, w, md, out.Output, streamed, len(prompts))
					}
				}
			}
		}

		// 4. P2 Finding 6 + R7 P2-2: Closed/unclosed non-JSON call expressions and KV fragments (including horizontal space before delimiters) suppress cleanly on BYOK/gateway and recover locally.
		for _, eofCall := range []string{
			"<tool_call>read(path=fixture.txt)",
			"<tool_call>read (path=fixture.txt)",
			"<tool_call>read (path=fixture.txt)</tool_call>",
			"<tool_call>path=fixture.txt",
			"<tool_call>path: fixture.txt",
			"<tool_call>path : fixture.txt",
			"<tool_call>path : fixture.txt</tool_call>",
			`<tool_call>name: "read"`,
		} {
			for _, prov := range providers {
				for _, w := range widths {
					if prov.isLocal {
						out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
							{provider: prov.provider, model: prov.model, text: eofCall, deltas: chunkByWidth(eofCall, w)},
							{provider: prov.provider, model: prov.model, text: "Recovered", deltas: []string{"Recovered"}},
						})
						if out.Status != statusCompleted || out.Output != "Recovered" || len(prompts) != 2 || streamed != "Recovered" {
							t.Fatalf("Finding 6 local w=%d %q: out=%+v prompts=%d streamed=%q", w, eofCall, out, len(prompts), streamed)
						}
					} else {
						out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
							{provider: prov.provider, model: prov.model, text: eofCall, deltas: chunkByWidth(eofCall, w)},
						})
						if out.Status != statusCompleted || len(prompts) != 1 || out.Output != "" || streamed != "" {
							t.Fatalf("Finding 6 %s w=%d %q: out=%+v prompts=%d streamed=%q", prov.name, w, eofCall, out, len(prompts), streamed)
						}
					}
				}
			}
		}

		// 5. P2 Finding 7 + R7 P2-3: Embedded and terminal bracketed/braced plain prose inside <tool_call> never triggers spurious local retries.
		for _, prose := range []string{
			"<tool_call>See section [1] for details.</tool_call>",
			"<tool_call>See section {1} for details.</tool_call>",
			"<tool_call>Items [a, b] are optional.</tool_call>",
			"<tool_call>See section [1]</tool_call>",
			"<tool_call>See {name}</tool_call>",
		} {
			for _, prov := range providers {
				for _, w := range widths {
					out, prompts, streamed := runInProcessPiTurnScript(t, prov.engine, prov.requested, []inProcessPiScriptStep{
						{provider: prov.provider, model: prov.model, text: prose, deltas: chunkByWidth(prose, w)},
						{provider: prov.provider, model: prov.model, text: "UNEXPECTED_RETRY", deltas: []string{"UNEXPECTED_RETRY"}},
					})
					if out.Status != statusCompleted || len(prompts) != 1 || out.Output != "" || streamed != "" {
						t.Fatalf("Finding 7 %s w=%d %q: out=%+v prompts=%d streamed=%q", prov.name, w, prose, out, len(prompts), streamed)
					}
				}
			}
		}
	})
}
