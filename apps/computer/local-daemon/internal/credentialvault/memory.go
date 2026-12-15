package credentialvault

import (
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
	defaultScrubberMaxEntries = 128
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

func collectScrubVariants(secret []byte) [][]byte {
	rawCopy := make([]byte, len(secret))
	copy(rawCopy, secret)
	variants := [][]byte{rawCopy}
	rawStr := string(secret)
	if escaped := url.QueryEscape(rawStr); escaped != rawStr && len(escaped) >= minScrubSecretBytes {
		variants = append(variants, []byte(escaped))
	}
	if strings.ContainsAny(rawStr, `"\`) {
		jsonEsc := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(rawStr)
		if jsonEsc != rawStr && len(jsonEsc) >= minScrubSecretBytes {
			variants = append(variants, []byte(jsonEsc))
		}
	}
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
