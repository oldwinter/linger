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

	// Round-5 P1-1: mismatched nesting stays suppressed through EOF; balanced
	// mixed nesting releases public prose only after the outermost close.
	`<think><analysis>plan</think>private-note`:              "",
	`<think><analysis>plan</analysis></think>Visible answer`: "Visible answer",

	// Round-5 P1-2: vertical-tab/form-feed leading whitespace is invisible.
	"\v{\"action\":\"NO_REPLY\",\"content\":\"private-note": "",
	"\f{\"action\":\"NO_REPLY\",\"content\":\"private-note": "",
	"\vVisible": "\vVisible",
	"\fVisible": "\fVisible",

	// Round-5 P2-1: "id" alone is not a sticky control key.
	`{"summary":"ok","id":1}`: `{"summary":"ok","id":1}`,
	`{"id":1,"summary":"ok"}`: `{"id":1,"summary":"ok"}`,

	// Round-6 P1-1: whitespace-skipping, case-insensitive channel markers;
	// delimiters consume cleanly without eating following public prose.
	`<|channel|> analysis<|message|>private-note<|end|> OK`: " OK",
	`<|CHANNEL|>ANALYSIS<|MESSAGE|>private-note<|END|>OK`:   "OK",
	`<|channel|>final<|message|>Visible<|end|>tail`:         "Visibletail",

	// Round-6 P1-2: case-insensitive XML tool tags, open and close.
	`<TOOL_CALL>private-note</TOOL_CALL>OK`:        "OK",
	`<Tool_Call Id="1">private-note</TOOL_CALL>OK`: "OK",
	`<think><analysis>x</think>y</analysis>`:       "",

	// Round-7 P1-1: multi-byte whitespace/Cf runes before the channel name
	// are skipped across chunks (invariance splits cover every byte split).
	"<|channel|>\u0085analysis<|message|>private-note<|end|> OK": " OK",
	"<|channel|>\u200banalysis<|message|>private-note<|end|> OK": " OK",
	"<|channel|>\u00a0analysis<|message|>private-note<|end|> OK": " OK",

	// Round-7 P1-2: one unified stack for private + tool tags.
	`<TOOL_CALL><tool_call>x</tool_call>private-note</TOOL_CALL>OK`: "OK",
	`<TOOL_CALL><think>x</TOOL_CALL>y</think>`:                      "",

	// Round-8 P1: quoted attribute values never self-close or end headers.
	`<think><think arg="a/>b">x</think>private-note`:    "",
	`<think><think arg='a>b'>x</think>private-note`:     "",
	`<think><think arg="a/>b">x</think></think>Visible`: "Visible",
	`<TOOL_CALL/>OK`: "OK",

	// P1-8 R2 P2-2: fenced tool_call suppression, quoted </tool_call> inside
	// JSON strings, unclosed JSON <tool_call>, and Markdown fence/indent/quote preservation.
	`<tool_call>{}`:         "",
	"```tool_call\n{}\n```": "",
	"Before\n```tool_call\n{\"name\":\"read\"}\n```\nAfter":                                    "Before\nAfter",
	`<tool_call>{"text":"foo </tool_call> bar"}</tool_call>After`:                              "After",
	`<tool_call>{"text":"foo \" </tool_call> \\"} </tool_call>After`:                           "After",
	`<tool_call>{"text":"foo </tool_call> bar"`:                                                "",
	"<tool_call>\n```json\n{\"text\":\"foo </tool_call> bar\"}\n```\n</tool_call>After":        "After",
	`<|tool_call|>{"text":"<|/tool_call|>"}<|/tool_call|>After`:                                "After",
	"```xml\n<tool_call>{\"name\":\"read\"}</tool_call>\n```":                                  "```xml\n<tool_call>{\"name\":\"read\"}</tool_call>\n```",
	"```json\n{\"action\":\"NO_REPLY\"}\n```":                                                  "```json\n{\"action\":\"NO_REPLY\"}\n```",
	"````markdown\n```tool_call\n{}\n```\n````":                                                "````markdown\n```tool_call\n{}\n```\n````",
	"    <tool_call>{}</tool_call>":                                                            "    <tool_call>{}</tool_call>",
	"\t<tool_call>{}</tool_call>":                                                              "\t<tool_call>{}</tool_call>",
	"   \t<tool_call>{}</tool_call>":                                                           "   \t<tool_call>{}</tool_call>",
	"> <tool_call>{}</tool_call>":                                                              "> <tool_call>{}</tool_call>",
	"    <think>\nNOTE\n</think>Visible":                                                       "    Visible",
	"\t<|analysis|>NOTE<|final|>Visible":                                                       "\tVisible",
	"    {\"action\":\"NO_REPLY\",\"content\":\"NOTE\"}":                                       "",
	"> <think>NOTE</think>Visible":                                                             "> Visible",
	"```xml\n<think>NOTE</think>\n```":                                                         "```xml\n\n```",
	"```<think>NOTE</think>":                                                                   "```",
	"- ~~~xml\n  <tool_call>{\"name\":\"read\"}</tool_call>\n  ~~~":                            "- ~~~xml\n  <tool_call>{\"name\":\"read\"}</tool_call>\n  ~~~",
	"1. ```xml\n   <tool_call>{\"name\":\"read\"}</tool_call>\n   ```":                         "1. ```xml\n   <tool_call>{\"name\":\"read\"}</tool_call>\n   ```",
	"> Example:\n<tool_call>{\"name\":\"read\"}</tool_call>":                                   "> Example:\n<tool_call>{\"name\":\"read\"}</tool_call>",
	"- > Example:\n<tool_call>{\"name\":\"read\"}</tool_call>":                                 "- > Example:\n<tool_call>{\"name\":\"read\"}</tool_call>",
	"Working. <tool_call>":                                                                     "Working. ",
	"Working. <tool_call>   ":                                                                  "Working. ",
	`Working. <tool_call>"name":"read"</tool_call>`:                                            "Working. ",
	`Working. <tool_call>{<tool_call>{}</tool_call>TAIL}</tool_call>`:                          "Working. ",
	"<tool_call>\u00a0" + `{"name":"absent","arguments":{"x":"</tool_call>TAIL"}}</tool_call>`: "",
	"<tool_call>\n```json" + strings.Repeat(" ", 40) + "\n" + `{"name":"absent","arguments":{"x":"</tool_call>TAIL"}}` + "\n```\n</tool_call>After": "After",
	`<|tool_call|>{<|tool_call|>{}<|/tool_call|>TAIL}<|/tool_call|>After`:                                                                           "After",

	// P1-8 R4: indented multiline private spans retain public line indentation,
	// escaped backticks / multi-backtick / multiline inline code / ATX headings /
	// lone-CR indentation preserve documentation examples, fence headers strip
	// embedded private spans, padded tool_call headers and tilde/4-backtick inner
	// wrappers never expose payloads, depth-33 special tokens stay suppressed,
	// and unclosed XML tool blocks with nested private tags drop cleanly at EOF.
	"    <think>NOTE\n    </think><tool_call>{\"name\":\"read\"}</tool_call>":                                                "    <tool_call>{\"name\":\"read\"}</tool_call>",
	"  <think>NOTE</think>  <tool_call>{\"name\":\"read\"}</tool_call>":                                                      "    <tool_call>{\"name\":\"read\"}</tool_call>",
	"\t<|analysis|>NOTE\n\t<|final|><tool_call>{\"name\":\"read\"}</tool_call>":                                              "\t<tool_call>{\"name\":\"read\"}</tool_call>",
	"\\` `<tool_call>{\"name\":\"read\"}</tool_call>`":                                                                       "\\` `<tool_call>{\"name\":\"read\"}</tool_call>`",
	"`\n===\n`<tool_call>{\"name\":\"read\"}</tool_call>`":                                                                   "`\n===\n`<tool_call>{\"name\":\"read\"}</tool_call>`",
	"Example\r\r    <tool_call>{\"name\":\"read\"}</tool_call>":                                                              "Example\r\r    <tool_call>{\"name\":\"read\"}</tool_call>",
	"```xml <think>NOTE\n```\n<tool_call>{\"name\":\"read\"}</tool_call>\n</think>Visible":                                   "```xml Visible",
	"Working. <tool_call>  </tool_call>":                                                                                     "Working. ",
	"Working. <|tool_call|><|/tool_call|>":                                                                                   "Working. ",
	"```tool_call" + strings.Repeat(" ", 256) + "\n{\"name\":\"absent\",\"arguments\":{\"path\":\"</tool_call>TAIL\"}}\n```": "",
	"<tool_call>~~~json\n{\"name\":\"absent\",\"arguments\":{\"path\":\"</tool_call>TAIL\"}}\n~~~\n</tool_call>":             "",
	"<tool_call>````json\n{\"name\":\"absent\",\"arguments\":{\"path\":\"</tool_call>TAIL\"}}\n````\n</tool_call>":           "",
	strings.Repeat("<|tool_call|>", 33) + "{}" + strings.Repeat("<|/tool_call|>", 32) + "TAIL<|/tool_call|>":                 "",
	"Example `<tool_call>{\"name\":\"read\"}</tool_call>` here.":                                                             "Example `<tool_call>{\"name\":\"read\"}</tool_call>` here.",
	"Example ``<tool_call>{\"name\":\"read\"}</tool_call>`` here.":                                                           "Example ``<tool_call>{\"name\":\"read\"}</tool_call>`` here.",
	"Example `<tool_call>\n{\"name\":\"read\"}\n</tool_call>` here.":                                                         "Example `<tool_call>\n{\"name\":\"read\"}\n</tool_call>` here.",
	"# Heading <tool_call>{\"name\":\"read\"}</tool_call>":                                                                   "# Heading <tool_call>{\"name\":\"read\"}</tool_call>",
	"Working. <tool_call><think>NOTE":                                                                                        "Working. ",

	// P1-8 R5: escaped tool examples, pending list-item markers across unordered/ordered
	// XML and special-token examples, setext --- / === heading underlines, malformed
	// JSON prefixes / missing initial quotes with embedded closing tags, and EOF
	// unclosed nested tool tags / malformed argument fragments.
	"\\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>":            "\\<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
	"Literal \\<tool_call>{\"name\":\"read\"}</tool_call>":                                             "Literal \\<tool_call>{\"name\":\"read\"}</tool_call>",
	"\\<|tool_call|>{\"name\":\"read\"}<|/tool_call|>":                                                 "\\<|tool_call|>{\"name\":\"read\"}<|/tool_call|>",
	"\\```tool_call\n{\"name\":\"read\"}\n```":                                                         "\\```tool_call\n{\"name\":\"read\"}\n```",
	"\\~~~tool_call\n{\"name\":\"read\"}\n~~~":                                                         "\\~~~tool_call\n{\"name\":\"read\"}\n~~~",
	"- <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>":            "- <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
	"* <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>":            "* <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
	"+ <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>":            "+ <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
	"1. <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>":           "1. <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
	"1) <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>":           "1) <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>",
	"- <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>":        "- <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>",
	"* <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>":        "* <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>",
	"+ <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>":        "+ <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>",
	"1. <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>":       "1. <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>",
	"1) <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>":       "1) <|tool_call|>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}<|/tool_call|>",
	"Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n---": "Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n---",
	"Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n===": "Example <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"fixture.txt\"}}</tool_call>\n===",
	"Example <tool_call>{\"name\":\"read\"}</tool_call>\n---\nBody":                                    "Example <tool_call>{\"name\":\"read\"}</tool_call>\n---\nBody",
	"Example <|tool_call|>{\"name\":\"read\"}<|/tool_call|>\n===\nBody":                                "Example <|tool_call|>{\"name\":\"read\"}<|/tool_call|>\n===\nBody",
	"Example <tool_call>{\"name\":\"read\"}</tool_call>\n- - -":                                        "Example \n- - -",
	`<tool_call>x {"name":"absent","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`:               "",
	`<tool_call>name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`:                     "",
	`<tool_call>{name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>`:                    "",
	`<|tool_call|>x {"name":"absent","arguments":{"path":"<|/tool_call|>TAIL"}}<|/tool_call|>`:         "",
	`<|tool_call|>name":"read","arguments":{"path":"<|/tool_call|>TAIL"}}<|/tool_call|>`:               "",
	`<tool_call><tool_call>{}</tool_call>`:                                                             "",
	`<tool_call><function_call>{}</function_call>`:                                                     "",
	`<tool_call><|tool_call|>{}<|/tool_call|>`:                                                         "",
	`<tool_call>name":"read","arguments":{"path":"fixture.txt"}`:                                       "",
	`<tool_call>x {"name":"read","arguments":{"path":"fixture.txt"}`:                                   "",
	`<tool_call>null`:                 "",
	`<tool_call>null</tool_call>`:     "",
	"<tool_call>{}</tool_call>\u00a0": "\u00a0",

	// P1-8 R6: unconditional private stripping inside special/XML setext candidates
	// and special-boundary controls, malformed JSON argument quote deletions with
	// embedded closing tags, emphasis/formatted Markdown preservation, tag-only
	// setext heading lines, and EOF suppression of recognizable call/KV fragments.
	"Example <|tool_call|><think>NOTE</think><|/tool_call|>\n---":                                             "Example \n---",
	"Example <|tool_call|><think id=\"1\">NOTE</think><|/tool_call|>\n---":                                    "Example \n---",
	"Example <|tool_call|><|analysis|>NOTE<|end|><|/tool_call|>\n---":                                         "Example \n---",
	"Example <|tool_call|><think>NOTE</think><|/tool_call|>\n===\nBody":                                       "Example \n===\nBody",
	"Example <|tool_call|><|analysis|>NOTE<|return|><|/tool_call|>\n===\nBody":                                "Example \n===\nBody",
	"Example <tool_call><think>NOTE</think></tool_call>\n---":                                                 "Example \n---",
	"Example <tool_call>\"<think>NOTE</think>\"</tool_call>\n---":                                             "Example \n---",
	"Example <|tool_call|>\"<think>NOTE</think>\"<|/tool_call|>\n---":                                         "Example \n---",
	"Example <|tool_call|><think>NOTE":                                                                        "Example ",
	"Example <tool_call>prose <think>NOTE</think> prose":                                                      "Example ",
	"Example <tool_call>prose <think":                                                                         "Example ",
	"<|tool_call|><|analysis|>NOTE<|end|><|/tool_call|>":                                                      "",
	"<|tool_call|><|analysis|>NOTE<|return|><|/tool_call|>":                                                   "",
	"<|tool_call|><|analysis|>NOTE<|final|><|/tool_call|>":                                                    "",
	"<|tool_call|><|channel|>analysis<|message|>NOTE<|end|><|/tool_call|>":                                    "",
	"Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n---":                     "Example \n---",
	"Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n===\nBody":               "Example \n===\nBody",
	"Example <|tool_call|><think><|analysis|>draft<|return|>NOTE</think><|/tool_call|>\n---":                  "Example \n---",
	"Example <|tool_call|><think><|analysis|>draft<|final|>NOTE</think><|/tool_call|>\n---":                   "Example \n---",
	"Example <|tool_call|><think id=\"1\"><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n---":            "Example \n---",
	"Example <|tool_call|><think><|channel|>analysis<|message|>draft<|end|>NOTE</think><|/tool_call|>\n---":   "Example \n---",
	"Example <|tool_call|><|analysis|><think>draft<|end|>NOTE</think><|/tool_call|>\n---":                     "Example \n---",
	"Example <|tool_call|><|analysis|><think>draft<|channel|>final<|message|>NOTE</think><|/tool_call|>\n---": "Example \n---",
	"<|tool_call|><|analysis|>draft<|end|>{\"name\":\"read\"}<|/tool_call|>After":                             "After",
	"<|analysis|><think>draft<|end|>NOTE</think>Visible":                                                      "Visible",
	"<|channel|>analysis<|message|><think>draft<|channel|>final<|message|>NOTE</think>Visible":                "Visible",
	"Example <tool_call><think>\"quote</think></tool_call>\n---":                                              "Example \n---",
	"Example <tool_call><think>\"</tool_call>NOTE</think></tool_call>\n---":                                   "Example ",
	`<tool_call>{"path":x"</tool_call>TAIL"}</tool_call>`:                                                     "",
	`<tool_call>{"path":</tool_call>TAIL"}</tool_call>`:                                                       "",
	`<tool_call>{"path":</tool_call>TAIL"}`:                                                                   "",
	`<|tool_call|>{"path":<|/tool_call|>TAIL"}`:                                                               "",
	`<tool_call>{"path":}</tool_call>TAIL"}</tool_call>`:                                                      "",
	`<|tool_call|>{"path":}<|/tool_call|>TAIL"}<|/tool_call|>`:                                                "",
	`<tool_call>{"path":}</tool_call>TAIL"}</tool_call>After`:                                                 "After",
	`<tool_call>[}</tool_call>TAIL"]</tool_call>After`:                                                        "After",
	`<tool_call>{"name":"absent","arguments":{"path":x"</tool_call>TAIL"}}</tool_call>`:                       "",
	`<|tool_call|>{"name":"absent","arguments":{"path":x"<|/tool_call|>TAIL"}}<|/tool_call|>`:                 "",
	`<|tool_call|>{"path":<|/tool_call|>TAIL"}<|/tool_call|>`:                                                 "",
	`<tool_call>{"name":"absent","arguments":{"path:"</tool_call>TAIL"}}</tool_call>`:                         "",
	`<tool_call>{"path":</tool_call>TAIL "}</tool_call>After`:                                                 "After",
	"*<tool_call>{}</tool_call>*":                                                                             "*<tool_call>{}</tool_call>*",
	"**<tool_call>{}</tool_call>**":                                                                           "**<tool_call>{}</tool_call>**",
	"_<tool_call>{}</tool_call>_":                                                                             "_<tool_call>{}</tool_call>_",
	"__<tool_call>{}</tool_call>__":                                                                           "__<tool_call>{}</tool_call>__",
	"~~<tool_call>{}</tool_call>~~":                                                                           "~~<tool_call>{}</tool_call>~~",
	"_Example_ <tool_call>{}</tool_call>":                                                                     "_Example_ <tool_call>{}</tool_call>",
	"*Example* <tool_call>{}</tool_call>":                                                                     "*Example* <tool_call>{}</tool_call>",
	"__Example__ <tool_call>{}</tool_call>":                                                                   "__Example__ <tool_call>{}</tool_call>",
	"**Example** <tool_call>{}</tool_call>":                                                                   "**Example** <tool_call>{}</tool_call>",
	"Checked *step 1*\n<tool_call>{}</tool_call>":                                                             "Checked *step 1*\n<tool_call>{}</tool_call>",
	"Checked _step 1_\n<tool_call>{}</tool_call>":                                                             "Checked _step 1_\n<tool_call>{}</tool_call>",
	"Example *<tool_call>{}</tool_call>*":                                                                     "Example *<tool_call>{}</tool_call>*",
	"Example _<tool_call>{}</tool_call>_":                                                                     "Example _<tool_call>{}</tool_call>_",
	"<tool_call>{}</tool_call>\n---":                                                                          "<tool_call>{}</tool_call>\n---",
	"<|tool_call|>{}<|/tool_call|>\n===":                                                                      "<|tool_call|>{}<|/tool_call|>\n===",
	"Example\n<tool_call>{}</tool_call>\n===\nBody":                                                           "Example\n<tool_call>{}</tool_call>\n===\nBody",
	"Example\r\n<|tool_call|>{}<|/tool_call|>\r\n---\r\nBody":                                                 "Example\r\n<|tool_call|>{}<|/tool_call|>\r\n---\r\nBody",
	"  <tool_call>{}</tool_call>\n  ---":                                                                      "  <tool_call>{}</tool_call>\n  ---",
	"<tool_call>read(path=fixture.txt)":                                                                       "",
	"Working. <tool_call>read(path=fixture.txt)":                                                              "Working. ",
	"<tool_call>path=fixture.txt":                                                                             "",
	"<tool_call>path: fixture.txt":                                                                            "",
	`<tool_call>name: "read"`:                                                                                 "",
	"<tool_call>read (path=fixture.txt)":                                                                      "",
	"Working. <tool_call>read (path=fixture.txt)":                                                             "Working. ",
	"<tool_call>path : fixture.txt":                                                                           "",
	"<tool_call>path = fixture.txt":                                                                           "",
	`<tool_call>name" : "read"`:                                                                               "",
	"<tool_call>\n```json":                                                                                    "",
}

func TestPiMarkupToolBlockOverflowNeverReplays(t *testing.T) {
	t.Parallel()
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

func TestPiMarkupOverflowBoundsBuffers(t *testing.T) {
	t.Parallel()
	// P2-2: an over-cap leading JSON key string must not retain key bytes
	// after held overflows; capture is disabled until the object ends.
	keyInput := `{"` + strings.Repeat("k", 131072)
	var kf piMarkupFilter
	if got := kf.push(keyInput); got != "" {
		t.Fatalf("overflow key stream emitted %d bytes", len(got))
	}
	if len(kf.leadKeyBuf) != 0 || len(kf.held) != 0 || kf.leadKey != "" {
		t.Fatalf("key overflow retained leadKeyBuf=%d held=%d leadKey=%q bytes", len(kf.leadKeyBuf), len(kf.held), kf.leadKey)
	}
	if got := kf.flush(); got != "" {
		t.Fatalf("unresolved overflow JSON flushed %q", got)
	}

	// P2-3: attributed tool headers enforce the same 16 KiB cap in
	// piTagAttrs, retaining overflow suppression into piXMLToolBlock.
	attrInput := `<tool_call id="` + strings.Repeat("a", 131072)
	var af piMarkupFilter
	if got := af.push(attrInput); got != "" {
		t.Fatalf("overflow attr stream emitted %d bytes", len(got))
	}
	if af.state != piTagAttrs || !af.toolOverflow || len(af.held) >= piToolBlockLimit {
		t.Fatalf("attr overflow state=%v toolOverflow=%v held=%d bytes", af.state, af.toolOverflow, len(af.held))
	}
	if got := af.push(`">secret</tool_call>Visible`); got != "Visible" {
		t.Fatalf("after attr overflow close pushed = %q, want Visible", got)
	}

	// P2-1: cap enforcement reaches the pending-attribute early return in
	// piXMLToolBlock (quoted 131072-char attribute value stays bounded).
	xmlInput := `<TOOL_CALL><think id="` + strings.Repeat("a", 131072)
	var xf piMarkupFilter
	if got := xf.push(xmlInput); got != "" {
		t.Fatalf("overflow xml pending stream emitted %d bytes", len(got))
	}
	if xf.state != piXMLToolBlock || !xf.toolOverflow || len(xf.held) >= piToolBlockLimit {
		t.Fatalf("xml pending overflow state=%v toolOverflow=%v held=%d bytes", xf.state, xf.toolOverflow, len(xf.held))
	}
	if got := xf.push(`">x</think></TOOL_CALL>Visible`); got != "Visible" {
		t.Fatalf("after xml pending overflow close pushed = %q, want Visible", got)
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
