package mcpproxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// validateStrictJSON validates UTF-8 encoding, unpaired UTF-16 surrogate
// escapes, JSON syntax, bounded nesting depth, duplicate object keys at every
// depth, and rejects any trailing non-whitespace bytes after the root value.
func validateStrictJSON(raw []byte, maxDepth int) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("empty JSON payload")
	}
	if !utf8.Valid(trimmed) {
		return errors.New("invalid UTF-8 in JSON payload")
	}
	if err := validateNoUnpairedUTF16Surrogates(trimmed); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := validateStrictJSONValue(dec, 0, maxDepth); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing JSON content")
	}
	return nil
}

// validateNoUnpairedUTF16Surrogates rejects lone UTF-16 high or low surrogate
// escape sequences inside JSON strings so distinct unpaired surrogates cannot
// silently coerce to U+FFFD and collide onto identical canonical digests.
func validateNoUnpairedUTF16Surrogates(raw []byte) error {
	inString := false
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		if !inString {
			if b == '"' {
				inString = true
			}
			continue
		}
		if b == '"' {
			inString = false
			continue
		}
		if b != '\\' {
			continue
		}
		if i+1 >= len(raw) {
			return errors.New("unterminated JSON escape sequence")
		}
		if raw[i+1] != 'u' {
			i++
			continue
		}
		codeUnit, ok := parseHex4(raw, i+2)
		if !ok {
			return errors.New("invalid unicode escape sequence in JSON string")
		}
		i += 5
		if codeUnit >= 0xDC00 && codeUnit <= 0xDFFF {
			return errors.New("unpaired UTF-16 low surrogate in JSON string")
		}
		if codeUnit >= 0xD800 && codeUnit <= 0xDBFF {
			if i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
				return errors.New("unpaired UTF-16 high surrogate in JSON string")
			}
			lowUnit, ok := parseHex4(raw, i+3)
			if !ok || lowUnit < 0xDC00 || lowUnit > 0xDFFF {
				return errors.New("unpaired UTF-16 high surrogate in JSON string")
			}
			i += 6
		}
	}
	if inString {
		return errors.New("unterminated JSON string")
	}
	return nil
}

func parseHex4(raw []byte, start int) (uint16, bool) {
	if start+4 > len(raw) {
		return 0, false
	}
	var out uint16
	for idx := range 4 {
		c := raw[start+idx]
		var digit uint16
		switch {
		case c >= '0' && c <= '9':
			digit = uint16(c - '0')
		case c >= 'a' && c <= 'f':
			digit = uint16(c-'a') + 10
		case c >= 'A' && c <= 'F':
			digit = uint16(c-'A') + 10
		default:
			return 0, false
		}
		out = (out << 4) | digit
	}
	return out, true
}

func validateStrictJSONValue(dec *json.Decoder, depth, maxDepth int) error {
	if depth > maxDepth {
		return errors.New("JSON nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	switch v := tok.(type) {
	case json.Delim:
		switch v {
		case '{':
			seen := make(map[string]struct{})
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return err
				}
				key, ok := keyTok.(string)
				if !ok {
					return errors.New("JSON object key must be a string")
				}
				if _, dup := seen[key]; dup {
					return fmt.Errorf("duplicate JSON key %q", key)
				}
				seen[key] = struct{}{}
				if err := validateStrictJSONValue(dec, depth+1, maxDepth); err != nil {
					return err
				}
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim('}') {
				return errors.New("unterminated JSON object")
			}
			return nil
		case '[':
			for dec.More() {
				if err := validateStrictJSONValue(dec, depth+1, maxDepth); err != nil {
					return err
				}
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim(']') {
				return errors.New("unterminated JSON array")
			}
			return nil
		default:
			return errors.New("unexpected JSON delimiter")
		}
	case json.Number, string, bool, nil:
		return nil
	default:
		return errors.New("unsupported JSON token")
	}
}

func hasWrongCaseJSONKey(fields serdeFields, canonicalKeys ...string) bool {
	for k := range fields {
		for _, canonical := range canonicalKeys {
			if k != canonical && strings.EqualFold(k, canonical) {
				return true
			}
		}
	}
	return false
}

func canonicalFoldRune(r rune) rune {
	minR := r
	for next := unicode.SimpleFold(r); next != r; next = unicode.SimpleFold(next) {
		if next < minR {
			minR = next
		}
	}
	return minR
}

func canonicalFoldKey(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		b.WriteRune(canonicalFoldRune(r))
	}
	return b.String()
}

func hasCaseCollidingJSONKeys(fields serdeFields) bool {
	if len(fields) < 2 {
		return false
	}
	seen := make(map[string]struct{}, len(fields))
	for k := range fields {
		folded := canonicalFoldKey(k)
		if _, dup := seen[folded]; dup {
			return true
		}
		seen[folded] = struct{}{}
	}
	return false
}

func hasCaseCollidingMapKeys(obj map[string]any) bool {
	if len(obj) < 2 {
		return false
	}
	seen := make(map[string]struct{}, len(obj))
	for k := range obj {
		folded := canonicalFoldKey(k)
		if _, dup := seen[folded]; dup {
			return true
		}
		seen[folded] = struct{}{}
	}
	return false
}

func hasOnlyJSONKeys(fields serdeFields, allowed ...string) bool {
	for k := range fields {
		matched := false
		for _, okKey := range allowed {
			if k == okKey {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func isStrictMethodNotFoundError(raw json.RawMessage) bool {
	fields, ok := decodeSerdeStruct(raw)
	if !ok {
		return false
	}
	if hasWrongCaseJSONKey(fields, "code", "message", "data") ||
		hasCaseCollidingJSONKeys(fields) ||
		!hasOnlyJSONKeys(fields, "code", "message", "data") {
		return false
	}
	rawCode, hasCode := fields["code"]
	if !hasCode || isJSONNull(rawCode) {
		return false
	}
	num, err := canonicalizeBaselineJSONNumber(json.Number(bytes.TrimSpace(rawCode)))
	if err != nil || string(num) != strconv.Itoa(jsonRPCMethodNotFoundCode) {
		return false
	}
	rawMsg, hasMsg := fields["message"]
	if !hasMsg {
		return false
	}
	msg, ok := jsonString(rawMsg)
	return ok && utf8.ValidString(msg)
}

func isCoreToolField(key string) bool {
	switch key {
	case "name", "title", "description", "inputSchema", "outputSchema", "annotations", "_meta":
		return true
	default:
		return false
	}
}

func mapHasAnyFoldedKey(obj map[string]any, forbidden ...string) bool {
	for k := range obj {
		for _, f := range forbidden {
			if strings.EqualFold(k, f) {
				return true
			}
		}
	}
	return false
}

func mapHasWrongCaseKey(obj map[string]any, canonicalKeys ...string) bool {
	for k := range obj {
		for _, canonical := range canonicalKeys {
			if k != canonical && strings.EqualFold(k, canonical) {
				return true
			}
		}
	}
	return false
}

// canonicalizeStrictJSON recursively decodes raw JSON while rejecting duplicate
// and case-colliding object keys at every nesting level, unpaired UTF-16
// surrogates, normalizing JSON numbers, and emitting compact deterministic JSON.
func canonicalizeStrictJSON(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("empty JSON value")
	}
	if !utf8.Valid(trimmed) {
		return nil, errors.New("invalid UTF-8 in JSON value")
	}
	if err := validateNoUnpairedUTF16Surrogates(trimmed); err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	val, err := decodeStrictCanonicalValue(dec, 0)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("unexpected trailing JSON content")
	}
	encoded, err := json.Marshal(val)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(encoded), nil
}

func canonicalizeStrictJSONObject(raw json.RawMessage) (json.RawMessage, map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil, errors.New("empty JSON object")
	}
	if !utf8.Valid(trimmed) {
		return nil, nil, errors.New("invalid UTF-8 in JSON object")
	}
	if err := validateNoUnpairedUTF16Surrogates(trimmed); err != nil {
		return nil, nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	val, err := decodeStrictCanonicalValue(dec, 0)
	if err != nil {
		return nil, nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, nil, errors.New("unexpected trailing JSON content")
	}
	obj, ok := val.(map[string]any)
	if !ok {
		return nil, nil, errors.New("expected JSON object")
	}
	encoded, err := json.Marshal(obj)
	if err != nil {
		return nil, nil, err
	}
	return json.RawMessage(encoded), obj, nil
}

func decodeStrictCanonicalValue(dec *json.Decoder, depth int) (any, error) {
	if depth > maxCanonicalJSONDepth {
		return nil, errors.New("JSON nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch v := tok.(type) {
	case json.Delim:
		switch v {
		case '{':
			obj := make(map[string]any)
			foldedKeys := make(map[string]struct{})
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := keyTok.(string)
				if !ok {
					return nil, errors.New("JSON object key must be a string")
				}
				if _, dup := obj[key]; dup {
					return nil, fmt.Errorf("duplicate JSON key %q", key)
				}
				folded := canonicalFoldKey(key)
				if _, dupFold := foldedKeys[folded]; dupFold {
					return nil, fmt.Errorf("case-colliding JSON key %q", key)
				}
				foldedKeys[folded] = struct{}{}
				elem, err := decodeStrictCanonicalValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				obj[key] = elem
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim('}') {
				return nil, errors.New("unterminated JSON object")
			}
			return obj, nil
		case '[':
			arr := make([]any, 0)
			for dec.More() {
				elem, err := decodeStrictCanonicalValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				arr = append(arr, elem)
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim(']') {
				return nil, errors.New("unterminated JSON array")
			}
			return arr, nil
		default:
			return nil, errors.New("unexpected JSON delimiter")
		}
	case json.Number:
		return canonicalizeBaselineJSONNumber(v)
	case string, bool, nil:
		return v, nil
	default:
		return nil, errors.New("unsupported JSON token")
	}
}

func canonicalizeBaselineJSONNumber(raw json.Number) (json.Number, error) {
	s := strings.TrimSpace(string(raw))
	matches := canonicalJSONNumberPattern.FindStringSubmatch(s)
	if matches == nil {
		return "", errors.New("invalid JSON number")
	}
	neg := matches[1] == "-"
	intPart := matches[2]
	fracPart := matches[3]
	expPart := matches[4]

	var exp int64
	if expPart != "" {
		parsed, err := strconv.ParseInt(expPart, 10, 64)
		if err != nil || parsed < -maxBaselineJSONNumberExp || parsed > maxBaselineJSONNumberExp {
			return "", errors.New("JSON number exponent out of bounds")
		}
		exp = parsed
	}
	digits := strings.TrimLeft(intPart+fracPart, "0")
	if digits == "" {
		return json.Number("0"), nil
	}
	scale := int64(len(fracPart)) - exp
	for len(digits) > 0 && digits[len(digits)-1] == '0' {
		digits = digits[:len(digits)-1]
		scale--
	}
	sign := ""
	if neg {
		sign = "-"
	}
	if scale <= 0 {
		trailingZeros := int(-scale)
		if len(digits)+trailingZeros > maxBaselineJSONDigits {
			return "", errors.New("JSON number exceeds digit budget")
		}
		return json.Number(sign + digits + strings.Repeat("0", trailingZeros)), nil
	}
	if int64(len(digits)) > scale {
		if len(digits) > maxBaselineJSONDigits {
			return "", errors.New("JSON number exceeds digit budget")
		}
		split := len(digits) - int(scale)
		return json.Number(sign + digits[:split] + "." + digits[split:]), nil
	}
	leadingZeros := int(scale) - len(digits)
	if leadingZeros+len(digits) > maxBaselineJSONDigits {
		return "", errors.New("JSON number exceeds digit budget")
	}
	return json.Number(sign + "0." + strings.Repeat("0", leadingZeros) + digits), nil
}
