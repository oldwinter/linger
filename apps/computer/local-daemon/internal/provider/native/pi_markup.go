package native

import (
	"encoding/json"
	"regexp"
	"strings"
)

// An angle token's closing '>' must lie within the first 64 bytes.
const piAngleLimit = 64

var (
	piControlTagNames = []string{
		"think",
		"thinking",
		"scratchpad",
		"thought",
		"analysis",
		"reasoning",
		"tool_call",
		"tool_response",
	}
	piTruncatedControlTagPattern = regexp.MustCompile(`(?i)</?(?:think|thinking|scratchpad|thought|analysis|reasoning|tool_call|tool_response)(?:\b|[\s>/]|$)`)
	// Harmony-style channel headers carry private reasoning payloads under
	// non-final channels; any channel header in truncated text fails closed.
	piChannelControlPattern = regexp.MustCompile(`(?i)<\|channel\|>|<\|(?:analysis|commentary|thought|internal)\|>`)
	// A JSON key with a control/tool name signals an internal envelope even
	// when the object is truncated mid-string and json.Valid fails.
	piControlEnvelopeKeyPattern = regexp.MustCompile(`"(?:action|no_reply|tool_call|tool_calls|tool_name|function_call)"\s*:`)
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
	piPrivateBlock
	piChannelName
	piSuppressChannel
	piLeadJSON
	piTagAttrs
)

// piPrivateBlockTags are reasoning/scratchpad tags whose contents must never
// stream out as visible text; suppression runs until the matching close tag.
var piPrivateBlockTags = map[string]bool{
	"think":      true,
	"thinking":   true,
	"scratchpad": true,
	"thought":    true,
	"reasoning":  true,
	"analysis":   true,
}

func piIsPrivateBlockTag(body string) bool {
	return piPrivateBlockTags[strings.ToLower(body)]
}

// piControlEnvelopeFirstKeys are JSON object keys that structurally begin an
// internal action/tool envelope. A truncated prefix that is still a prefix of
// one of these keys (e.g. {"act) fails closed as well.
var piControlEnvelopeFirstKeys = []string{
	"action", "no_reply", "tool_call", "tool_calls", "tool", "tool_name",
	"function_call", "function", "name", "arguments", "args", "type",
	"content", "input", "parameters",
}

// piHasControlEnvelope reports whether raw contains a JSON object envelope
// beginning with a control/tool key, complete or truncated mid-JSON. The
// strict-key pattern catches envelopes whose control key is not first.
func piHasControlEnvelope(raw string) bool {
	if piControlEnvelopeKeyPattern.MatchString(raw) {
		return true
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] != '{' {
			continue
		}
		isLead := strings.TrimSpace(raw[:i]) == ""
		j := i + 1
		for j < len(raw) && (raw[j] == ' ' || raw[j] == '\t' || raw[j] == '\n' || raw[j] == '\r') {
			j++
		}
		if j >= len(raw) {
			if isLead {
				return true
			}
			continue
		}
		if raw[j] != '"' {
			continue
		}
		k := j + 1
		escaped := false
		closed := false
		for k < len(raw) {
			c := raw[k]
			if escaped {
				escaped = false
				k++
				continue
			}
			if c == '\\' {
				escaped = true
				k++
				continue
			}
			if c == '"' {
				closed = true
				break
			}
			k++
		}
		if !closed {
			partial := raw[j+1:]
			if partial == "" {
				if isLead {
					return true
				}
				continue
			}
			for _, key := range piControlEnvelopeFirstKeys {
				if strings.HasPrefix(key, partial) {
					return true
				}
			}
			continue
		}
		key := raw[j+1 : k]
		for _, candidate := range piControlEnvelopeFirstKeys {
			if key == candidate {
				return true
			}
		}
	}
	return false
}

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

	// Private reasoning blocks keep only a close-tag suffix tail so memory
	// stays bounded while content is suppressed across chunk boundaries.
	angleSuppress  bool
	tagLastByte    byte
	channelBuf     []byte
	hasChannel     bool
	channelPrivate bool
	leadDone       bool
	bracket        int
	leadExpectKey  bool
	leadPendingKey bool
	leadKey        string
	leadKeyString  bool
	leadKeyBuf     []byte
}

func piFilterMarkup(text string) string {
	var f piMarkupFilter
	visible := f.push(text)
	return visible + f.flush()
}

func (f *piMarkupFilter) flush() string {
	// Unclosed private reasoning/channel content is dropped at EOF rather
	// than released as literal text, so a truncated private payload can
	// never reach visible output through the flush path.
	switch f.state {
	case piPrivateBlock, piSuppressChannel, piChannelName, piTagAttrs:
		*f = piMarkupFilter{}
		return ""
	}
	literal := string(f.held)
	*f = piMarkupFilter{}
	return literal
}

// hasUnclosedControl reports whether the filter is currently holding an
// unterminated model control fragment (<tool_call>, <tool_response>,
// call:name{..., response:name{..., or <|... / truncated control tag) at EOF.
func (f *piMarkupFilter) hasUnclosedControl() bool {
	switch f.state {
	case piXMLToolBlock, piObject, piPrivateBlock, piSuppressChannel, piLeadJSON, piChannelName, piTagAttrs:
		return true
	case piAngle:
		if f.angleSuppress {
			return true
		}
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
	if piTruncatedControlTagPattern.MatchString(raw) || piHasTrailingPartialControlTag(raw) ||
		piChannelControlPattern.MatchString(raw) || piHasControlEnvelope(raw) {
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
			f.leadDone = true
			f.state = piAngle
		case 'c':
			f.leadDone = true
			f.prefix = "call:"
			f.state = piPrefix
		case 'r':
			f.leadDone = true
			f.prefix = "response:"
			f.state = piPrefix
		case '{':
			if !f.leadDone {
				// A leading JSON object may be an internal control/tool
				// envelope. Hold it until it completes or diverges into
				// ordinary prose so truncated envelopes never stream out.
				f.leadDone = true
				f.state = piLeadJSON
				f.held = append(f.held[:0], c)
				f.depth = 1
				f.bracket = 0
				f.quoted = false
				f.escaped = false
				f.leadExpectKey = true
				f.leadPendingKey = false
				f.leadKeyString = false
				f.leadKeyBuf = f.leadKeyBuf[:0]
				return
			}
			f.leadDone = true
			out.WriteByte(c)
			return
		default:
			if c != ' ' && c != '\t' && c != '\n' && c != '\r' {
				f.leadDone = true
			}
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
		if c != '>' && (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/') && piIsPrivateBlockTag(body) {
			// Attributed or self-closing private tag header: drop bytes
			// until '>' in piTagAttrs, then suppress to the close tag.
			f.closeTag = "</" + strings.ToLower(body) + ">"
			f.tagLastByte = c
			f.held = f.held[:0]
			f.state = piTagAttrs
			return
		}
		core := strings.Trim(body, "|")
		if c == '>' && core != "" && !strings.Contains(core, "|") && (body[0] == '|' || body[len(body)-1] == '|') {
			leadingPipe := body[0] == '|'
			f.held = f.held[:0]
			if f.angleSuppress {
				f.angleSuppress = false
				switch core {
				case "channel":
					f.state = piChannelName
					f.channelBuf = f.channelBuf[:0]
					f.hasChannel = false
					f.channelPrivate = false
				case "end", "return":
					f.state = piPlain
					f.hasChannel = false
					f.channelPrivate = false
				default:
					f.state = piSuppressChannel
				}
				return
			}
			f.state = piPlain
			if leadingPipe {
				switch core {
				case "channel":
					f.state = piChannelName
					f.channelBuf = f.channelBuf[:0]
					f.hasChannel = false
					f.channelPrivate = false
					return
				case "message":
					if f.hasChannel {
						private := f.channelPrivate
						f.hasChannel = false
						f.channelPrivate = false
						if private {
							f.state = piSuppressChannel
						}
						return
					}
					return
				default:
					f.state = piSkipName
				}
			}
			return
		}
		if c == '>' && piIsPrivateBlockTag(body) {
			f.held = f.held[:0]
			if f.angleSuppress {
				f.angleSuppress = false
				f.state = piSuppressChannel
				return
			}
			f.closeTag = "</" + strings.ToLower(body) + ">"
			f.state = piPrivateBlock
			return
		}
		if c == '>' {
			if closeTag := piToolBlockCloseTag(body); closeTag != "" {
				if f.angleSuppress {
					f.held = f.held[:0]
					f.angleSuppress = false
					f.state = piSuppressChannel
					return
				}
				f.held = append(f.held, c)
				f.closeTag = closeTag
				f.state = piXMLToolBlock
				return
			}
		}
		// The bounded angle candidate may contain a trailing call prefix.
		held := f.held
		f.held = nil
		if f.angleSuppress {
			f.angleSuppress = false
			f.state = piSuppressChannel
			return
		}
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
	case piPrivateBlock:
		f.held = append(f.held, c)
		if len(f.held) >= len(f.closeTag) && strings.EqualFold(string(f.held[len(f.held)-len(f.closeTag):]), f.closeTag) {
			f.held = f.held[:0]
			f.closeTag = ""
			f.state = piPlain
			return
		}
		if len(f.held) > len(f.closeTag)-1 {
			trim := len(f.held) - (len(f.closeTag) - 1)
			copy(f.held, f.held[trim:])
			f.held = f.held[:len(f.closeTag)-1]
		}
	case piChannelName:
		if piNameByte(c) {
			if len(f.channelBuf) < 128 {
				f.channelBuf = append(f.channelBuf, c)
			}
			return
		}
		name := strings.ToLower(string(f.channelBuf))
		f.channelBuf = f.channelBuf[:0]
		f.hasChannel = true
		f.channelPrivate = name != "" && name != "final"
		if c == '<' {
			f.state = piAngle
			f.angleSuppress = false
			f.held = append(f.held[:0], c)
			return
		}
		if f.channelPrivate {
			f.state = piSuppressChannel
			return
		}
		f.state = piPlain
		f.consume(c, out)
	case piSuppressChannel:
		if c == '<' {
			f.state = piAngle
			f.angleSuppress = true
			f.held = append(f.held[:0], c)
		}
	case piLeadJSON:
		f.consumeLeadJSON(c, out)
	case piTagAttrs:
		if c == '>' {
			if f.angleSuppress {
				f.angleSuppress = false
				f.state = piSuppressChannel
			} else if f.tagLastByte == '/' {
				f.state = piPlain
			} else {
				f.held = f.held[:0]
				f.state = piPrivateBlock
			}
			return
		}
		f.tagLastByte = c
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

var piLeadControlKeys = map[string]bool{
	"action": true, "no_reply": true, "tool_call": true, "tool_calls": true,
	"tool": true, "tool_name": true, "function_call": true, "function": true,
	"name": true, "arguments": true, "args": true, "type": true,
	"content": true, "input": true, "parameters": true, "id": true,
}

func piLeadJSONIsControl(raw []byte) bool {
	var envelope map[string]any
	if json.Unmarshal(raw, &envelope) != nil {
		return false
	}
	for _, key := range []string{"action", "no_reply", "tool_call", "tool_calls", "tool", "tool_name", "function_call"} {
		if _, ok := envelope[key]; ok {
			return true
		}
	}
	if _, ok := envelope["name"]; ok {
		for _, key := range []string{"arguments", "args", "input", "parameters"} {
			if _, present := envelope[key]; present {
				return true
			}
		}
	}
	if typ, _ := envelope["type"].(string); typ == "tool_call" || typ == "function_call" {
		return true
	}
	return false
}

func (f *piMarkupFilter) completeLeadJSON(out *strings.Builder) {
	held := f.held
	f.held = nil
	f.state = piPlain
	f.depth = 0
	f.bracket = 0
	f.quoted = false
	f.escaped = false
	f.leadKeyString = false
	f.leadPendingKey = false
	if piLeadJSONIsControl(held) {
		return
	}
	out.Write(held)
}

// consumeLeadJSON buffers a leading JSON object. It diverges back to plain
// text as soon as a completed depth-1 key cannot begin a control envelope,
// drops the object when it completes as a control envelope, and otherwise
// releases it verbatim at completion or flush.
func (f *piMarkupFilter) consumeLeadJSON(c byte, out *strings.Builder) {
	f.held = append(f.held, c)
	if f.quoted {
		if f.leadKeyString {
			f.leadKeyBuf = append(f.leadKeyBuf, c)
		}
		if f.escaped {
			f.escaped = false
			return
		}
		if c == '\\' {
			f.escaped = true
			return
		}
		if c == '"' {
			f.quoted = false
			if f.leadKeyString {
				f.leadKeyString = false
				if len(f.leadKeyBuf) >= 2 {
					f.leadKey = string(f.leadKeyBuf[1 : len(f.leadKeyBuf)-1])
				} else {
					f.leadKey = ""
				}
				f.leadPendingKey = true
				f.leadKeyBuf = f.leadKeyBuf[:0]
			}
		}
		return
	}
	switch c {
	case '"':
		f.quoted = true
		f.escaped = false
		f.leadKeyString = f.depth == 1 && f.bracket == 0 && f.leadExpectKey
		if f.leadKeyString {
			f.leadKeyBuf = append(f.leadKeyBuf[:0], c)
		}
	case '{':
		f.depth++
	case '}':
		f.depth--
		if f.depth == 0 {
			f.completeLeadJSON(out)
		}
	case '[':
		f.bracket++
	case ']':
		if f.bracket > 0 {
			f.bracket--
		}
	case ',':
		if f.depth == 1 && f.bracket == 0 {
			f.leadExpectKey = true
			f.leadPendingKey = false
		}
	case ':':
		if f.depth == 1 && f.bracket == 0 {
			f.leadExpectKey = false
			if f.leadPendingKey {
				f.leadPendingKey = false
				if !piLeadControlKeys[f.leadKey] {
					held := f.held
					f.held = nil
					f.state = piPlain
					out.Write(held)
				}
			}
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
