package credentialvault

import (
	"bytes"
	"encoding/json"
	"fmt"
	"html"
	"net/url"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

// RedactedPlaceholder replaces any accidental echo of a vault secret in tool
// outputs, DOM snapshots, or error strings before they can reach an Agent.
const RedactedPlaceholder = "[REDACTED_VAULT_SECRET]"

// ZeroBytes overwrites every byte in buf with zero and keeps buf live across
// the wipe so the compiler cannot elide dead stores.
func ZeroBytes(buf []byte) {
	if len(buf) == 0 {
		return
	}
	clear(buf)
	runtime.KeepAlive(buf)
}

// SecureBytes holds sensitive secret material in a mutable byte slice that can
// be explicitly scrubbed from main memory via Clear. String and GoString always
// return a static redaction marker so formatting or slog never leaks plaintext.
type SecureBytes struct {
	buf []byte
}

// NewSecureBytes copies src into a dedicated mutable slice.
func NewSecureBytes(src []byte) *SecureBytes {
	if len(src) == 0 {
		return &SecureBytes{}
	}
	cp := make([]byte, len(src))
	copy(cp, src)
	return &SecureBytes{buf: cp}
}

// NewSecureBytesFromString copies s into a dedicated mutable byte slice.
func NewSecureBytesFromString(s string) *SecureBytes {
	if s == "" {
		return &SecureBytes{}
	}
	return &SecureBytes{buf: []byte(s)}
}

// Bytes returns the underlying mutable slice. Callers must not retain it past
// Clear.
func (s *SecureBytes) Bytes() []byte {
	if s == nil {
		return nil
	}
	return s.buf
}

// Len reports the byte length of the held secret.
func (s *SecureBytes) Len() int {
	if s == nil {
		return 0
	}
	return len(s.buf)
}

// Clear overwrites the backing buffer with zeros and releases it.
func (s *SecureBytes) Clear() {
	if s == nil {
		return
	}
	ZeroBytes(s.buf)
	s.buf = nil
}

// String implements fmt.Stringer with unconditional redaction.
func (s *SecureBytes) String() string { return RedactedPlaceholder }

// GoString implements fmt.GoStringer with unconditional redaction.
func (s *SecureBytes) GoString() string { return RedactedPlaceholder }

type scrubberEntry struct {
	raw       []byte
	expiresAt time.Time
}

const (
	defaultScrubberTTL        = 30 * time.Minute
	defaultScrubberMaxEntries = 512
	minScrubSecretBytes       = 4
)

// SecretScrubber maintains an ephemeral, bounded registry of sensitive values
// recently injected into a browser DOM so any subsequent snapshot, tool reply,
// or error text reflecting those values is scrubbed before reaching an Agent.
type SecretScrubber struct {
	mu         sync.Mutex
	entries    []scrubberEntry
	ttl        time.Duration
	maxEntries int
	now        func() time.Time
}

// NewSecretScrubber creates an empty scrubber with bounded retention and TTL.
func NewSecretScrubber(ttl time.Duration, maxEntries int) *SecretScrubber {
	if ttl <= 0 {
		ttl = defaultScrubberTTL
	}
	if maxEntries <= 0 {
		maxEntries = defaultScrubberMaxEntries
	}
	return &SecretScrubber{
		ttl:        ttl,
		maxEntries: maxEntries,
		now:        time.Now,
	}
}

// Register records a sensitive value (and common encoded representations such
// as URL query encoding) for active output scrubbing. Short values under 4
// bytes are ignored to avoid corrupting unrelated JSON tokens, except exact
// 6- or 8-digit TOTP codes which are always >= 6 bytes.
func (s *SecretScrubber) Register(secret []byte) {
	if s == nil || len(secret) < minScrubSecretBytes {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneLocked(now)

	candidates := collectScrubVariants(secret)
	exp := now.Add(s.ttl)
	for _, cand := range candidates {
		if len(cand) < minScrubSecretBytes {
			ZeroBytes(cand)
			continue
		}
		updated := false
		for i := range s.entries {
			if string(s.entries[i].raw) == string(cand) {
				s.entries[i].expiresAt = exp
				updated = true
				ZeroBytes(cand)
				break
			}
		}
		if updated {
			continue
		}
		if len(s.entries) >= s.maxEntries {
			ZeroBytes(s.entries[0].raw)
			s.entries[0].raw = nil
			s.entries = s.entries[1:]
		}
		s.entries = append(s.entries, scrubberEntry{raw: cand, expiresAt: exp})
	}
	// Keep longest secrets first so a shorter substring never leaves fragments.
	sort.SliceStable(s.entries, func(i, j int) bool {
		return len(s.entries[i].raw) > len(s.entries[j].raw)
	})
}

func jsEncodeURIComponent(s string) string {
	var b strings.Builder
	b.Grow(len(s) * 2)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '!' || c == '~' || c == '*' || c == '\'' || c == '(' || c == ')' {
			b.WriteByte(c)
			continue
		}
		_, _ = fmt.Fprintf(&b, "%%%02X", c)
	}
	return b.String()
}

func jsonStringInner(s string, escapeHTML bool) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(escapeHTML)
	if err := enc.Encode(s); err != nil {
		return ""
	}
	encoded := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if len(encoded) < 2 || encoded[0] != '"' || encoded[len(encoded)-1] != '"' {
		return ""
	}
	return string(encoded[1 : len(encoded)-1])
}

func collectScrubVariants(secret []byte) [][]byte {
	rawStr := string(secret)
	seen := make(map[string]struct{}, 10)
	variants := make([][]byte, 0, 10)
	add := func(cand string) {
		if len(cand) < minScrubSecretBytes {
			return
		}
		if _, dup := seen[cand]; dup {
			return
		}
		seen[cand] = struct{}{}
		variants = append(variants, []byte(cand))
	}

	add(rawStr)
	queryEsc := url.QueryEscape(rawStr)
	add(queryEsc)
	add(strings.ReplaceAll(queryEsc, "+", "%20"))
	add(url.PathEscape(rawStr))
	add(jsEncodeURIComponent(rawStr))
	add(jsonStringInner(rawStr, true))
	add(jsonStringInner(rawStr, false))
	add(html.EscapeString(rawStr))
	add(strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&apos;",
	).Replace(rawStr))
	return variants
}

// ScrubString replaces every registered secret occurrence in text with
// RedactedPlaceholder.
func (s *SecretScrubber) ScrubString(text string) string {
	if s == nil || text == "" {
		return text
	}
	s.mu.Lock()
	s.pruneLocked(s.now())
	if len(s.entries) == 0 {
		s.mu.Unlock()
		return text
	}
	tokens := make([]string, len(s.entries))
	for i, e := range s.entries {
		tokens[i] = string(e.raw)
	}
	s.mu.Unlock()

	out := text
	for _, tok := range tokens {
		if tok != "" && strings.Contains(out, tok) {
			out = strings.ReplaceAll(out, tok, RedactedPlaceholder)
		}
	}
	return out
}

// ScrubBytes replaces every registered secret occurrence in raw bytes.
func (s *SecretScrubber) ScrubBytes(raw []byte) []byte {
	if s == nil || len(raw) == 0 {
		return raw
	}
	scrubbed := s.ScrubString(string(raw))
	if scrubbed == string(raw) {
		return raw
	}
	return []byte(scrubbed)
}

// ScrubJSONBytes decodes JSON string escapes (such as \u0026, \u003c, \u003e,
// or arbitrary \uXXXX escapes) before scrubbing every string value recursively,
// then re-encodes without HTML escaping and applies a final raw-byte pass.
// When no registered secrets are present, raw is returned unchanged.
func (s *SecretScrubber) ScrubJSONBytes(raw []byte) []byte {
	if s == nil || len(raw) == 0 || s.Count() == 0 {
		return raw
	}
	var decoded any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return s.ScrubBytes(raw)
	}
	scrubbedVal, changed := s.scrubJSONValue(decoded)
	if !changed {
		return s.ScrubBytes(raw)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(scrubbedVal); err != nil {
		return s.ScrubBytes(raw)
	}
	out := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	return s.ScrubBytes(out)
}

func (s *SecretScrubber) scrubJSONValue(v any) (any, bool) {
	switch typed := v.(type) {
	case string:
		scrubbed := s.ScrubString(typed)
		return scrubbed, scrubbed != typed
	case []any:
		changed := false
		for i, item := range typed {
			next, itemChanged := s.scrubJSONValue(item)
			if itemChanged {
				typed[i] = next
				changed = true
			}
		}
		return typed, changed
	case map[string]any:
		changed := false
		out := typed
		for k, val := range typed {
			nextKey := s.ScrubString(k)
			nextVal, valChanged := s.scrubJSONValue(val)
			if nextKey != k {
				if !changed {
					out = make(map[string]any, len(typed))
					for origK, origV := range typed {
						out[origK] = origV
					}
				}
				delete(out, k)
				out[nextKey] = nextVal
				changed = true
				continue
			}
			if valChanged {
				out[k] = nextVal
				changed = true
			}
		}
		return out, changed
	default:
		return v, false
	}
}

// Clear zeroes and drops all tracked secret buffers immediately.
func (s *SecretScrubber) Clear() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.entries {
		ZeroBytes(s.entries[i].raw)
		s.entries[i].raw = nil
	}
	s.entries = nil
}

// Count returns the number of active registered scrub patterns (for diagnostics/tests).
func (s *SecretScrubber) Count() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneLocked(s.now())
	return len(s.entries)
}

func (s *SecretScrubber) pruneLocked(now time.Time) {
	kept := s.entries[:0]
	for _, e := range s.entries {
		if !now.Before(e.expiresAt) {
			ZeroBytes(e.raw)
			continue
		}
		kept = append(kept, e)
	}
	for i := len(kept); i < len(s.entries); i++ {
		s.entries[i] = scrubberEntry{}
	}
	s.entries = kept
}
