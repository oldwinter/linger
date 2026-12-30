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

// validateStrictJSON validates UTF-8 encoding, JSON syntax, bounded nesting
// depth, duplicate object keys at every depth, and rejects any trailing
// non-whitespace bytes after the root JSON value.
func validateStrictJSON(raw []byte, maxDepth int) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("empty JSON payload")
	}
	if !utf8.Valid(trimmed) {
		return errors.New("invalid UTF-8 in JSON payload")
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
// object keys at every nesting level, normalizing JSON numbers, and emitting
// compact deterministic JSON with lexicographically sorted keys.
func canonicalizeStrictJSON(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("empty JSON value")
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
