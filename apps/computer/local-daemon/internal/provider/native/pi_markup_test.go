package native

import (
	"fmt"
	"strings"
	"testing"
)

var piMarkupExamples = map[string]string{
	`call:x{text:<|"|>{unfinished}`:       `call:x{text:<|"|>{unfinished}`,
	`call:acall:b{}.`:                     "call:a.",
	`response:tool{q:<|"|>}|{x}}done`:     "done",
	`call:tool{"split": "<|"|>{value}"}!`: "!",

	// Round-3 P1-2: a direct <|analysis|> token now opens a private channel
	// payload suppressed until an explicit public/final boundary (none here).
	`Début <|analysis|>hidden call:tool{"path":"{value}","nested":{"x":1}} Fin`:        "Début ",
	`a response:tool{value:<|"|>{literal}<|"|>} b`:                                     "a  b",
	`<plain> & call: prose <|incomplete`:                                               `<plain> & call: prose <|incomplete`,
	`visible <assistant|> tail`:                                                        "visible  tail",
	`<|x>name rest`:                                                                    " rest",
	`call:tool{"unterminated`:                                                          `call:tool{"unterminated`,
	`recall:x{"a":"}"} done <||> <a|b|c>`:                                              `re done <||> <a|b|c>`,
	`escaped response:t{"q\"}"} end`:                                                   `escaped  end`,
	`<|` + strings.Repeat("a", 61) + `|> <|` + strings.Repeat("a", 60) + `|>x`:         `<|` + strings.Repeat("a", 61) + `|> `,
	`Before <tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call> After`: "Before  After",
	"Head <tool_call>\n<function=read>\n<parameter=path>/tmp/a</parameter>\n</function>\n</tool_call> Tail": "Head  Tail",
	`X <tool_response>{"ok":true}</tool_response> Y`:                                                        "X  Y",
	`keep <tool_call>unterminated json`:                                                                     `keep <tool_call>unterminated json`,
	`<tool_c|>visible <tool_call>{"name":"ls"}</tool_call> done`:                                            "visible  done",

	// Round-2 P1-2: private reasoning tags and non-final channels suppress
	// their payloads (including split across chunks via invariance below);
	// unclosed private content is dropped at flush, never released literal.
	`<think>secret</think>visible`:                                           "visible",
	`<thinking>secret</thinking>visible`:                                     "visible",
	`<scratchpad>secret</scratchpad>visible`:                                 "visible",
	`<thought>secret</thought>visible`:                                       "visible",
	`<reasoning>secret</reasoning>visible`:                                   "visible",
	`<analysis>secret</analysis>visible`:                                     "visible",
	`<think>private-note`:                                                    "",
	`<think mode="x">secret</think>visible`:                                  "visible",
	`<scratchpad data-y="1">secret</scratchpad>visible`:                      "visible",
	`<think/>visible`:                                                        "visible",
	`<scratchpad>private-note`:                                               "",
	`<|channel|>analysis<|message|>secret<|end|>visible`:                     "visible",
	`<|channel|>commentary<|message|>secret<|return|>visible`:                "visible",
	`<|channel|>final<|message|>visible<|return|>`:                           "visible",
	`<|channel|>analysis<|message|>private-note`:                             "",
	`<|channel|>analysis<|message|>secret<|channel|>final<|message|>visible`: "visible",
	`Partial answer <tool_cal`:                                               `Partial answer <tool_cal`,

	// Round-2 P1-1 / Round-4 P1-1: a leading candidate JSON object is held
	// in full until it closes (dropped when any decoded top-level key is a
	// control key, released intact when verified non-control) and unresolved
	// JSON bytes are NEVER flushed at EOF.
	`{"action":"NO_REPLY","content":"private-note`:               "",
	`{"tool_call":{"name":"read","args":"private-note`:           "",
	`{"action":"send_message","content":"hi"}visible`:            "visible",
	`{"key":"value"} rest`:                                       `{"key":"value"} rest`,
	`{"summary":"ok"} rest`:                                      `{"summary":"ok"} rest`,
	`{"\u0061ction":"NO_REPLY","reason":"private-note`:           "",
	`{"meta":0,"\u0061ction":"NO_REPLY","content":"private-note`: "",

	// Round-3 P1-1: JSON key escapes are decoded before control-key checks,
	// and candidate JSON is buffered at the first visible token even when a
	// closed private block precedes it.
	`{"\u0061ction":"NO_REPLY","content":"private-note`:               "",
	`{"act\u0069on":"NO_REPLY","content":"private-note`:               "",
	`<think>plan</think>{"action":"NO_REPLY","content":"private-note`: "",

	// Round-3 P1-2: direct private special tokens and attributed tool-call
	// headers suppress until an explicit boundary/close.
	`<|analysis|>private-note`:                            "",
	`<|analysis|>plan<|end|>visible`:                      "visible",
	`<|thought|>plan<|channel|>final<|message|>visible`:   "visible",
	`<|commentary|>plan<|return|>visible`:                 "visible",
	`<tool_call id="1">private-note`:                      `<tool_call id="1">private-note`,
	`<tool_call id="1">secret</tool_call>visible`:         "visible",
	`<function_call id="1">secret</function_call>visible`: "visible",
	`<invoke id="1">secret</invoke>visible`:               "visible",

	// Round-3 P2: closed private blocks preserve the public prose cleanly.
	`<think>plan</think>Visible answer`:                                           "Visible answer",
	`<|channel|>analysis<|message|>plan<|channel|>final<|message|>Visible answer`: "Visible answer",

	// Round-4 P1-2: leading invisible Cf/whitespace runes are held across
	// chunks and dropped when a control envelope follows.
	"\u200B{\"action\":\"NO_REPLY\",\"content\":\"private-note":                    "",
	"<think>plan</think>\u200B{\"action\":\"NO_REPLY\",\"content\":\"private-note": "",

	// Round-4 P1-4: nested private tags need matching closes for every level.
	`<think><think>plan</think>private-note`:              "",
	`<think><think>plan</think></think>Visible`:           "Visible",
	`<think><scratchpad>plan</scratchpad></think>Visible`: "Visible",

	// Round-4 P2-1: JSON inside a closed private span is not a public envelope.
	`<think>{"action":"plan"}</think>Visible answer`: "Visible answer",
}

func TestPiMarkupToolBlockOverflowNeverReplays(t *testing.T) {
	input := `<tool_call id="1">private-note` + strings.Repeat("x", 16354)
	if got := piFilterMarkup(input); got != "" {
		t.Fatalf("unclosed overflow tool block flushed %d bytes, want bounded suppression to EOF", len(got))
	}
	var f piMarkupFilter
	var out strings.Builder
	for i := 0; i < len(input); i += 1024 {
		end := i + 1024
		if end > len(input) {
			end = len(input)
		}
		out.WriteString(f.push(input[i:end]))
	}
	if out.Len() != 0 {
		t.Fatalf("overflow tool block streamed %d bytes before close", out.Len())
	}
	if got := f.push("</tool_call>Visible"); got != "Visible" {
		t.Fatalf("after overflow close pushed = %q, want Visible", got)
	}
	if got := f.flush(); got != "" {
		t.Fatalf("flush after close = %q, want empty", got)
	}
}

func piStreamChunks(chunks []string) string {
	var filter piMarkupFilter
	var out strings.Builder
	for _, chunk := range chunks {
		out.WriteString(filter.push(chunk))
	}
	out.WriteString(filter.flush())
	return out.String()
}

func TestPiMarkupFilterChunkInvariance(t *testing.T) {
	for input, want := range piMarkupExamples {
		if got := piFilterMarkup(input); got != want {
			t.Errorf("whole %q = %q, want %q", input, got, want)
		}
		if got := piStreamChunks([]string{input}); got != want {
			t.Errorf("one chunk %q = %q", input, got)
		}
		for split := 0; split <= len(input); split++ {
			if got := piStreamChunks([]string{input[:split], input[split:]}); got != want {
				t.Fatalf("split %d of %q = %q, want %q", split, input, got, want)
			}
		}
		bytes := make([]string, len(input))
		for i := 0; i < len(input); i++ {
			bytes[i] = input[i : i+1]
		}
		if got := piStreamChunks(bytes); got != want {
			t.Errorf("bytewise %q = %q, want %q", input, got, want)
		}
	}
}

func TestPiMarkupFilterStreamsVisibleTextEarly(t *testing.T) {
	var filter piMarkupFilter
	if got := filter.push("hello <|ana"); got != "hello " {
		t.Fatalf("pushed = %q", got)
	}
	// The completed <|analysis|> token opens a private payload suppressed
	// until the explicit <|end|> boundary; only public text streams early.
	if got := filter.push("lysis|>secret<|end|> more."); got != " more." {
		t.Fatalf("pushed = %q", got)
	}
	if got := filter.push(" ca"); got != " " {
		t.Fatalf("held prefix = %q", got)
	}
	if got := filter.flush(); got != "ca" {
		t.Fatalf("flushed = %q", got)
	}
}

func TestPiMarkupLargeByteStream(t *testing.T) {
	input := "call:tool{" + strings.Repeat(`"key":{"q":"\\"},`, 10000) + `value:<|"|>{literal}<|"|>}done`
	var f piMarkupFilter
	var out strings.Builder
	for i := range len(input) {
		out.WriteString(f.push(input[i : i+1]))
	}
	if got := out.String() + f.flush(); got != "done" {
		t.Fatalf("unexpected output (%d bytes)", len(got))
	}
}

func BenchmarkPiMarkupByteStream(b *testing.B) {
	for _, size := range []int{4096, 65536, 1048576} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			input := `response:tool{"value":"` + strings.Repeat("a", size) + `"}`
			b.SetBytes(int64(len(input)))
			for b.Loop() {
				var f piMarkupFilter
				for i := range len(input) {
					f.push(input[i : i+1])
				}
				if got := f.flush(); got != "" {
					b.Fatal("markup remained")
				}
			}
		})
	}
}
