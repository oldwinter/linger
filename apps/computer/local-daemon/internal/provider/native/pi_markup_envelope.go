package native

import (
	"encoding/json"
	"strconv"
	"strings"
	"unicode"
)

const piLeadJSONLimit = 64 * 1024

var piControlEnvelopeFirstKeys = []string{
	"action", "no_reply", "tool_call", "tool_calls", "tool", "tool_name",
	"function_call", "function", "name", "arguments", "args", "type",
	"content", "input", "parameters",
}

var piStrictControlKeys = map[string]bool{
	"action": true, "no_reply": true, "tool_call": true,
	"tool_calls": true, "tool_name": true, "function_call": true,
}

var piLeadControlKeys = map[string]bool{
	"action": true, "no_reply": true, "tool_call": true, "tool_calls": true,
	"tool": true, "tool_name": true, "function_call": true, "function": true,
	"name": true, "arguments": true, "args": true, "type": true,
	"content": true, "input": true, "parameters": true,
}

func piDecodeJSONStringContent(content string) (decoded string, dangling bool) {
	var b strings.Builder
	b.Grow(len(content))
	for i := 0; i < len(content); {
		c := content[i]
		if c != '\\' {
			b.WriteByte(c)
			i++
			continue
		}
		if i+1 >= len(content) {
			return b.String(), true
		}
		switch content[i+1] {
		case '"', '\\', '/':
			b.WriteByte(content[i+1])
			i += 2
		case 'b':
			b.WriteByte('\b')
			i += 2
		case 'f':
			b.WriteByte('\f')
			i += 2
		case 'n':
			b.WriteByte('\n')
			i += 2
		case 'r':
			b.WriteByte('\r')
			i += 2
		case 't':
			b.WriteByte('\t')
			i += 2
		case 'u':
			if i+6 > len(content) {
				return b.String(), true
			}
			v, err := strconv.ParseUint(content[i+2:i+6], 16, 32)
			if err != nil {
				b.WriteRune(unicode.ReplacementChar)
				i += 6
				continue
			}
			r := rune(v)
			switch {
			case r >= 0xD800 && r <= 0xDBFF:
				if i+12 <= len(content) && content[i+6] == '\\' && content[i+7] == 'u' {
					if v2, err2 := strconv.ParseUint(content[i+8:i+12], 16, 32); err2 == nil {
						if r2 := rune(v2); r2 >= 0xDC00 && r2 <= 0xDFFF {
							b.WriteRune(0x10000 + ((r - 0xD800) << 10) + (r2 - 0xDC00))
							i += 12
							continue
						}
					}
				}
				b.WriteRune(unicode.ReplacementChar)
				i += 6
			case r >= 0xDC00 && r <= 0xDFFF:
				b.WriteRune(unicode.ReplacementChar)
				i += 6
			default:
				b.WriteRune(r)
				i += 6
			}
		default:
			b.WriteByte(content[i+1])
			i += 2
		}
	}
	return b.String(), false
}

func piHasControlEnvelope(raw string) bool {
	if strings.TrimSpace(raw) == "{" {
		return true
	}
	firstNonWS := -1
	for i := 0; i < len(raw); i++ {
		if !piIsJSONSpace(raw[i]) {
			firstNonWS = i
			break
		}
	}
	for i := 0; i < len(raw); {
		if raw[i] != '"' {
			i++
			continue
		}
		prevIdx := -1
		var prev byte
		for p := i - 1; p >= 0; p-- {
			if !piIsJSONSpace(raw[p]) {
				prevIdx, prev = p, raw[p]
				break
			}
		}
		isFirstKey := prev == '{'
		isLeadBrace := isFirstKey && prevIdx == firstNonWS
		j := i + 1
		escaped, closed := false, false
		for j < len(raw) {
			c := raw[j]
			if escaped {
				escaped = false
				j++
				continue
			}
			if c == '\\' {
				escaped = true
				j++
				continue
			}
			if c == '"' {
				closed = true
				break
			}
			j++
		}
		if !closed {
			decoded, dangling := piDecodeJSONStringContent(raw[i+1:])
			if piStrictControlKeys[decoded] {
				return true
			}
			if isFirstKey {
				for _, key := range piControlEnvelopeFirstKeys {
					if strings.HasPrefix(key, decoded) && (decoded != "" || dangling || isLeadBrace) {
						return true
					}
				}
			}
			return false
		}
		decoded, _ := piDecodeJSONStringContent(raw[i+1 : j])
		k := j + 1
		for k < len(raw) && piIsJSONSpace(raw[k]) {
			k++
		}
		if k < len(raw) && raw[k] == ':' && piStrictControlKeys[decoded] {
			return true
		}
		if isFirstKey {
			for _, candidate := range piControlEnvelopeFirstKeys {
				if decoded == candidate {
					return true
				}
			}
		}
		i = j + 1
	}
	return false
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
	control := f.leadJSONControl
	overflow := f.leadOverflow
	f.leadJSONControl = false
	f.leadOverflow = false
	if f.leadEmitControl {
		out.Write(held)
		return
	}
	if control || overflow || piLeadJSONIsControl(held) {
		return
	}
	for _, b := range held {
		f.observeStagePlainByte(b)
	}
	out.Write(held)
}

func (f *piMarkupFilter) consumeLeadJSON(c byte, out *strings.Builder) {
	if !f.leadOverflow {
		f.held = append(f.held, c)
		if len(f.held) > piLeadJSONLimit {
			f.leadOverflow = true
			f.held = nil
			f.leadKeyBuf = nil
			f.leadKey = ""
			f.leadPendingKey = false
			f.leadKeyString = false
		}
	}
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
					decoded, _ := piDecodeJSONStringContent(string(f.leadKeyBuf[1 : len(f.leadKeyBuf)-1]))
					f.leadKey = decoded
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
		f.leadKeyString = !f.leadOverflow && f.depth == 1 && f.bracket == 0 && f.leadExpectKey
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
				if piLeadControlKeys[f.leadKey] {
					f.leadJSONControl = true
				}
			}
		}
	}
}
