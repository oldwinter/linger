package networkactivity

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
)

const (
	// pinnedTimestampWithPort8443 is a valid Unix millisecond timestamp whose
	// decimal digits contain "8443".
	pinnedTimestampWithPort8443 int64 = 1798443842003

	// pinnedTimestampWithPort18080 is a valid Unix millisecond timestamp whose
	// decimal digits contain "18080".
	pinnedTimestampWithPort18080 int64 = 1718080123456
)

type rawSpanReplacement struct {
	start       int
	end         int
	replacement string
}

// newDeterministicTestIDs returns a race-safe deterministic 24-char lowercase
// hex event ID generator for Ledger.newID along with a snapshot getter of all
// IDs issued so far.
func newDeterministicTestIDs(prefixHex string) (func() string, func() []string) {
	var mu sync.Mutex
	var issued []string
	seq := 0
	next := func() string {
		mu.Lock()
		defer mu.Unlock()
		seq++
		id := fmt.Sprintf("%s%016x", prefixHex, seq)
		issued = append(issued, id)
		return id
	}
	snapshot := func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), issued...)
	}
	return next, snapshot
}

// assertNoSensitiveLeaks fails the test if encoded JSON events contain any
// forbidden substring outside strictly validated top-level "at" integer
// millisecond timestamps and provenance-matched 24-hex "id" nonces. When
// expectedAt > 0, every event's "at" value must equal expectedAt exactly. When
// expectedIDs is non-empty, every event's "id" must match an expected ID to be
// exempted; when expectedIDs is nil/empty, "id" is never exempted from leak
// scanning.
func assertNoSensitiveLeaks(t *testing.T, encoded []byte, forbidden []string, expectedAt int64, expectedIDs []string) {
	t.Helper()
	if err := checkEncodedEventsForLeaks(encoded, forbidden, expectedAt, expectedIDs); err != nil {
		t.Fatal(err)
	}
}

func checkEncodedEventsForLeaks(encoded []byte, forbidden []string, expectedAt int64, expectedIDs []string) error {
	allowedIDs := make(map[string]struct{}, len(expectedIDs))
	for _, expectedID := range expectedIDs {
		if !isEventNonceHexID(expectedID) {
			return fmt.Errorf("expected ID %q must be a 24-char lowercase hex nonce", expectedID)
		}
		allowedIDs[expectedID] = struct{}{}
	}

	dec := json.NewDecoder(bytes.NewReader(encoded))
	dec.UseNumber()

	openTok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("decode events JSON array: %w", err)
	}
	if delim, ok := openTok.(json.Delim); !ok || delim != '[' {
		return fmt.Errorf("expected top-level JSON array, got %T (%v)", openTok, openTok)
	}

	var replacements []rawSpanReplacement
	eventIdx := 0
	for dec.More() {
		if err := validateEventObjectForLeaks(dec, encoded, forbidden, expectedAt, allowedIDs, eventIdx, &replacements); err != nil {
			return err
		}
		eventIdx++
	}

	closeTok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("decode closing array delimiter: %w", err)
	}
	if delim, ok := closeTok.(json.Delim); !ok || delim != ']' {
		return fmt.Errorf("expected closing JSON array delimiter, got %T (%v)", closeTok, closeTok)
	}

	if tok, err := dec.Token(); !errors.Is(err, io.EOF) {
		if err != nil {
			return fmt.Errorf("unexpected trailing JSON after array: %w", err)
		}
		return fmt.Errorf("unexpected trailing JSON token %v", tok)
	}
	if trailing := bytes.TrimSpace(encoded[dec.InputOffset():]); len(trailing) > 0 {
		return fmt.Errorf("unexpected trailing bytes after JSON array: %q", string(trailing))
	}

	scrubbedRaw, err := applyRawSpanReplacements(encoded, replacements)
	if err != nil {
		return err
	}
	for _, secret := range forbidden {
		if secret == "" {
			continue
		}
		if strings.Contains(scrubbedRaw, secret) {
			return fmt.Errorf("event payload leaked sensitive component %q outside verified id/at fields: %s", secret, scrubbedRaw)
		}
	}
	return nil
}

func validateEventObjectForLeaks(
	dec *json.Decoder,
	encoded []byte,
	forbidden []string,
	expectedAt int64,
	allowedIDs map[string]struct{},
	eventIdx int,
	replacements *[]rawSpanReplacement,
) error {
	openTok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("event[%d] open object: %w", eventIdx, err)
	}
	if delim, ok := openTok.(json.Delim); !ok || delim != '{' {
		return fmt.Errorf("event[%d] expected JSON object, got %T (%v)", eventIdx, openTok, openTok)
	}

	seenKeys := make(map[string]struct{})
	var sawAt, sawID bool

	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return fmt.Errorf("event[%d] object key: %w", eventIdx, err)
		}
		key, ok := keyTok.(string)
		if !ok {
			return fmt.Errorf("event[%d] expected string key, got %T", eventIdx, keyTok)
		}
		if _, exists := seenKeys[key]; exists {
			return fmt.Errorf("event[%d] contains duplicate JSON key %q", eventIdx, key)
		}
		seenKeys[key] = struct{}{}

		if err := checkStringForLeaks(key, forbidden, fmt.Sprintf("event[%d] key %q", eventIdx, key)); err != nil {
			return err
		}

		beforeVal := int(dec.InputOffset())
		switch key {
		case "at":
			sawAt = true
			tok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("event[%d].at decode: %w", eventIdx, err)
			}
			num, ok := tok.(json.Number)
			if !ok {
				return fmt.Errorf("event[%d].at must be a JSON integer timestamp, got %T (%v)", eventIdx, tok, tok)
			}
			numStr := string(num)
			if !isCanonicalPositiveInt(numStr) {
				return fmt.Errorf("event[%d].at must be a canonical positive integer timestamp, got %q", eventIdx, numStr)
			}
			atVal, err := strconv.ParseInt(numStr, 10, 64)
			if err != nil {
				return fmt.Errorf("event[%d].at invalid int64 millisecond timestamp %q: %w", eventIdx, numStr, err)
			}
			if atVal <= 0 {
				return fmt.Errorf("event[%d].at must be positive millisecond timestamp, got %d", eventIdx, atVal)
			}
			if expectedAt > 0 && atVal != expectedAt {
				return fmt.Errorf("event[%d].at = %d, want pinned timestamp %d", eventIdx, atVal, expectedAt)
			}
			start, end, err := locateCanonicalFieldValueSpan(encoded, beforeVal, int(dec.InputOffset()), numStr)
			if err != nil {
				return fmt.Errorf("event[%d].at raw span: %w", eventIdx, err)
			}
			*replacements = append(*replacements, rawSpanReplacement{start: start, end: end, replacement: "0"})
		case "id":
			sawID = true
			tok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("event[%d].id decode: %w", eventIdx, err)
			}
			idStr, ok := tok.(string)
			if !ok {
				return fmt.Errorf("event[%d].id must be a JSON string, got %T (%v)", eventIdx, tok, tok)
			}
			if !isEventNonceHexID(idStr) {
				return fmt.Errorf("event[%d].id must be a 24-char lowercase hex nonce, got %q", eventIdx, idStr)
			}
			start, end, err := locateCanonicalFieldValueSpan(encoded, beforeVal, int(dec.InputOffset()), `"`+idStr+`"`)
			if err != nil {
				return fmt.Errorf("event[%d].id raw span: %w", eventIdx, err)
			}
			if len(allowedIDs) > 0 {
				if _, ok := allowedIDs[idStr]; !ok {
					return fmt.Errorf("event[%d].id = %q is not in expected event IDs", eventIdx, idStr)
				}
				*replacements = append(*replacements, rawSpanReplacement{start: start, end: end, replacement: `""`})
			} else if err := checkStringForLeaks(idStr, forbidden, fmt.Sprintf("event[%d].id", eventIdx)); err != nil {
				return err
			}
		default:
			if err := validateNestedValueForLeaks(dec, forbidden, fmt.Sprintf("event[%d].%s", eventIdx, key)); err != nil {
				return err
			}
		}
	}

	closeTok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("event[%d] close object: %w", eventIdx, err)
	}
	if delim, ok := closeTok.(json.Delim); !ok || delim != '}' {
		return fmt.Errorf("event[%d] expected closing object delimiter, got %T (%v)", eventIdx, closeTok, closeTok)
	}
	if !sawAt {
		return fmt.Errorf("event[%d] missing required integer timestamp field %q", eventIdx, "at")
	}
	if !sawID {
		return fmt.Errorf("event[%d] missing required hex nonce field %q", eventIdx, "id")
	}
	return nil
}

func validateNestedValueForLeaks(dec *json.Decoder, forbidden []string, path string) error {
	tok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("%s decode: %w", path, err)
	}
	switch v := tok.(type) {
	case json.Delim:
		switch v {
		case '{':
			seen := make(map[string]struct{})
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return fmt.Errorf("%s key decode: %w", path, err)
				}
				nestedKey, ok := keyTok.(string)
				if !ok {
					return fmt.Errorf("%s expected string key, got %T", path, keyTok)
				}
				if _, exists := seen[nestedKey]; exists {
					return fmt.Errorf("%s contains duplicate JSON key %q", path, nestedKey)
				}
				seen[nestedKey] = struct{}{}
				if err := checkStringForLeaks(nestedKey, forbidden, fmt.Sprintf("%s key %q", path, nestedKey)); err != nil {
					return err
				}
				if err := validateNestedValueForLeaks(dec, forbidden, path+"."+nestedKey); err != nil {
					return err
				}
			}
			closeTok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("%s close object: %w", path, err)
			}
			if delim, ok := closeTok.(json.Delim); !ok || delim != '}' {
				return fmt.Errorf("%s expected closing object delimiter, got %T (%v)", path, closeTok, closeTok)
			}
			return nil
		case '[':
			idx := 0
			for dec.More() {
				if err := validateNestedValueForLeaks(dec, forbidden, fmt.Sprintf("%s[%d]", path, idx)); err != nil {
					return err
				}
				idx++
			}
			closeTok, err := dec.Token()
			if err != nil {
				return fmt.Errorf("%s close array: %w", path, err)
			}
			if delim, ok := closeTok.(json.Delim); !ok || delim != ']' {
				return fmt.Errorf("%s expected closing array delimiter, got %T (%v)", path, closeTok, closeTok)
			}
			return nil
		default:
			return fmt.Errorf("%s unexpected delimiter %q", path, v)
		}
	case string:
		return checkStringForLeaks(v, forbidden, path)
	case json.Number:
		return checkStringForLeaks(string(v), forbidden, path)
	case bool:
		return checkStringForLeaks(strconv.FormatBool(v), forbidden, path)
	case nil:
		return checkStringForLeaks("null", forbidden, path)
	default:
		return checkStringForLeaks(fmt.Sprint(v), forbidden, path)
	}
}

func checkStringForLeaks(rendered string, forbidden []string, path string) error {
	for _, secret := range forbidden {
		if secret == "" {
			continue
		}
		if strings.Contains(rendered, secret) {
			return fmt.Errorf("%s leaked sensitive component %q: %q", path, secret, rendered)
		}
	}
	return nil
}

func isCanonicalPositiveInt(s string) bool {
	if len(s) == 0 || s[0] < '1' || s[0] > '9' {
		return false
	}
	for i := 1; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isEventNonceHexID(s string) bool {
	if len(s) != 24 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func locateCanonicalFieldValueSpan(encoded []byte, beforeVal, afterVal int, wantRaw string) (int, int, error) {
	if beforeVal < 0 || afterVal < beforeVal || afterVal > len(encoded) {
		return 0, 0, fmt.Errorf("invalid offset window [%d:%d] for length %d", beforeVal, afterVal, len(encoded))
	}
	segment := bytes.TrimRight(encoded[beforeVal:afterVal], " \t\r\n")
	wantBytes := []byte(wantRaw)
	if !bytes.HasSuffix(segment, wantBytes) {
		return 0, 0, fmt.Errorf("non-canonical raw token %q, want suffix %q", string(segment), wantRaw)
	}
	prefix := bytes.TrimSpace(segment[:len(segment)-len(wantBytes)])
	if !bytes.Equal(prefix, []byte(":")) {
		return 0, 0, fmt.Errorf("unexpected prefix %q before raw token %q", string(prefix), wantRaw)
	}
	spanEnd := beforeVal + len(segment)
	spanStart := spanEnd - len(wantBytes)
	return spanStart, spanEnd, nil
}

func applyRawSpanReplacements(encoded []byte, replacements []rawSpanReplacement) (string, error) {
	sorted := append([]rawSpanReplacement(nil), replacements...)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].start < sorted[j].start
	})
	var out bytes.Buffer
	out.Grow(len(encoded))
	cursor := 0
	for _, r := range sorted {
		if r.start < cursor || r.end < r.start || r.end > len(encoded) {
			return "", fmt.Errorf("invalid overlapping raw span [%d:%d] at cursor %d", r.start, r.end, cursor)
		}
		out.Write(encoded[cursor:r.start])
		out.WriteString(r.replacement)
		cursor = r.end
	}
	out.Write(encoded[cursor:])
	return out.String(), nil
}
