package native

import (
	"regexp"
	"strings"
)

// An angle token's closing '>' must lie within the first 64 bytes.
const piAngleLimit = 64

var (
	piControlTagNames = []string{
		"think",
		"thinking",
		"analysis",
		"reasoning",
		"tool_call",
		"tool_response",
	}
	piTruncatedControlTagPattern = regexp.MustCompile(`(?i)</?(?:think|thinking|analysis|reasoning|tool_call|tool_response)(?:\b|[\s>/]|$)`)
)

// piToolBlockLimit bounds a leaked XML tool block (<tool_call>...</tool_call>
// or <tool_response>...</tool_response>). Blocks longer than this or left
// unclosed fall back to literal text so memory stays bounded and chunk
// invariance holds across all split boundaries.
const piToolBlockLimit = 16 * 1024

const piAltQuote = `<|"|>`

type piMarkupState uint8

const (
	piPlain piMarkupState = iota
	piPrefix
	piName
	piObject
	piAngle
	piXMLToolBlock
	piSkipName
)

// piMarkupFilter removes model control fragments from assistant text. It is
// byte-oriented; push holds back possible fragment prefixes until more bytes
// arrive, and flush releases anything still incomplete as literal text.
// Only ambiguous bytes are retained. A balanced object or bounded XML tool
// block can be discarded immediately, while an unterminated fragment is
// returned verbatim at EOF.
type piMarkupFilter struct {
	state                      piMarkupState
	held                       []byte
	prefix                     string
	closeTag                   string
	depth                      int
	quoted, escaped, alternate bool
	altMatch                   int
}

func piFilterMarkup(text string) string {
	var f piMarkupFilter
	visible := f.push(text)
	return visible + f.flush()
}

func (f *piMarkupFilter) flush() string {
	literal := string(f.held)
	*f = piMarkupFilter{}
	return literal
}

// hasUnclosedControl reports whether the filter is currently holding an
// unterminated model control fragment (<tool_call>, <tool_response>,
// call:name{..., response:name{..., or <|... / truncated control tag) at EOF.
func (f *piMarkupFilter) hasUnclosedControl() bool {
	switch f.state {
	case piXMLToolBlock, piObject:
		return true
	case piAngle:
		return piHasTrailingPartialControlTag(string(f.held))
	default:
		return false
	}
}

func piHasTrailingPartialControlTag(raw string) bool {
	idx := strings.LastIndexByte(raw, '<')
	if idx < 0 {
		return false
	}
	tail := raw[idx:]
	if strings.ContainsRune(tail, '>') {
		return false
	}
	if strings.HasPrefix(tail, "<|") {
		return true
	}
	lower := strings.ToLower(tail)
	if len(lower) < 4 {
		return false
	}
	for _, tag := range piControlTagNames {
		if strings.HasPrefix("<"+tag, lower) || strings.HasPrefix("</"+tag, lower) {
			return true
		}
	}
	return false
}

// piTextHasUnsafeTruncatedControl reports whether raw assistant text contains
// control/thinking/tool markup or an unclosed tool-call/control fragment that
// must fail closed when a response hits stopReason=length/max_tokens.
func piTextHasUnsafeTruncatedControl(raw string) bool {
	if raw == "" {
		return false
	}
	if piTruncatedControlTagPattern.MatchString(raw) || piHasTrailingPartialControlTag(raw) {
		return true
	}
	var f piMarkupFilter
	_ = f.push(raw)
	return f.hasUnclosedControl()
}

func piNameByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-'
}

func piToolBlockCloseTag(name string) string {
	switch name {
	case "tool_call":
		return "</tool_call>"
	case "tool_response":
		return "</tool_response>"
	default:
		return ""
	}
}

func (f *piMarkupFilter) push(chunk string) string {
	var out strings.Builder
	for i := 0; i < len(chunk); i++ {
		f.consume(chunk[i], &out)
	}
	return out.String()
}

func (f *piMarkupFilter) consume(c byte, out *strings.Builder) {
	switch f.state {
	case piPlain:
		switch c {
		case '<':
			f.state = piAngle
		case 'c':
			f.prefix = "call:"
			f.state = piPrefix
		case 'r':
			f.prefix = "response:"
			f.state = piPrefix
		default:
			out.WriteByte(c)
			return
		}
		f.held = append(f.held, c)
	case piPrefix:
		if c == f.prefix[len(f.held)] {
			f.held = append(f.held, c)
			if len(f.held) == len(f.prefix) {
				f.state = piName
			}
			return
		}
		out.Write(f.held)
		f.held = f.held[:0]
		f.state = piPlain
		f.consume(c, out)
	case piName:
		if piNameByte(c) {
			f.held = append(f.held, c)
			return
		}
		if c == '{' && len(f.held) > len(f.prefix) {
			f.held = append(f.held, c)
			f.state = piObject
			f.depth = 1
			return
		}
		// A malformed name can itself end with the start of a new call.
		if c == ':' {
			name := f.held[len(f.prefix):]
			for _, prefix := range []string{"call:", "response:"} {
				n := len(prefix) - 1
				if len(name) >= n && string(name[len(name)-n:]) == prefix[:n] {
					out.Write(f.held[:len(f.held)-n])
					f.held = append(f.held[:0], prefix...)
					f.prefix = prefix
					return
				}
			}
		}
		out.Write(f.held)
		f.held = f.held[:0]
		f.state = piPlain
		f.consume(c, out)
	case piAngle:
		if len(f.held) < piAngleLimit-1 && (piNameByte(c) || c == '|') {
			f.held = append(f.held, c)
			return
		}
		body := string(f.held[1:])
		core := strings.Trim(body, "|")
		if c == '>' && core != "" && !strings.Contains(core, "|") && (body[0] == '|' || body[len(body)-1] == '|') {
			f.held = f.held[:0]
			f.state = piPlain
			if body[0] == '|' {
				f.state = piSkipName
			}
			return
		}
		if c == '>' {
			if closeTag := piToolBlockCloseTag(body); closeTag != "" {
				f.held = append(f.held, c)
				f.closeTag = closeTag
				f.state = piXMLToolBlock
				return
			}
		}
		// The bounded angle candidate may contain a trailing call prefix.
		held := f.held
		f.held = nil
		f.state = piPlain
		out.WriteByte('<')
		for _, b := range held[1:] {
			f.consume(b, out)
		}
		f.consume(c, out)
	case piXMLToolBlock:
		f.held = append(f.held, c)
		if c == '>' && len(f.held) >= len(f.closeTag) && string(f.held[len(f.held)-len(f.closeTag):]) == f.closeTag {
			f.held = f.held[:0]
			f.closeTag = ""
			f.state = piPlain
			return
		}
		if len(f.held) >= piToolBlockLimit {
			held := f.held
			f.held = nil
			f.closeTag = ""
			f.state = piPlain
			out.WriteByte('<')
			for _, b := range held[1:] {
				f.consume(b, out)
			}
		}
	case piSkipName:
		if !piNameByte(c) {
			f.state = piPlain
			f.consume(c, out)
		}
	case piObject:
		f.held = append(f.held, c)
		if f.escaped {
			f.escaped = false
			return
		}
		if c == piAltQuote[f.altMatch] {
			f.altMatch++
			if f.altMatch == len(piAltQuote) {
				if !f.quoted {
					f.alternate = !f.alternate
				}
				f.altMatch = 0
			}
			return
		}
		for i := 0; i < f.altMatch; i++ {
			f.objectByte(piAltQuote[i])
		}
		f.altMatch = 0
		if c == piAltQuote[0] {
			f.altMatch = 1
			return
		}
		f.objectByte(c)
		if f.depth == 0 {
			f.held = f.held[:0]
			f.state = piPlain
		}
	}
}

func (f *piMarkupFilter) objectByte(c byte) {
	switch {
	case f.quoted:
		if c == '\\' {
			f.escaped = true
		} else if c == '"' {
			f.quoted = false
		}
	case f.alternate:
		if c == '|' {
			f.alternate = false
		}
	case c == '"':
		f.quoted = true
	case c == '{':
		f.depth++
	case c == '}':
		f.depth--
	}
}
