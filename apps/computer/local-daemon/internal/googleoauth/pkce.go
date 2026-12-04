package googleoauth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"sync"
	"time"
)

// PKCEPair holds an RFC 7636 Proof Key for Code Exchange verifier and its S256
// code challenge.
type PKCEPair struct {
	CodeVerifier  string
	CodeChallenge string
	Method        string
}

// String redacts the PKCE code verifier so it is never leaked in logs.
func (p PKCEPair) String() string {
	return fmt.Sprintf("PKCEPair{Method:%s, CodeChallenge:%s, CodeVerifier:[REDACTED]}", p.Method, p.CodeChallenge)
}

// GeneratePKCE creates a cryptographically random RFC 7636 S256 verifier and
// challenge pair (256 bits of entropy, 43-character base64url verifier).
func GeneratePKCE() (PKCEPair, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return PKCEPair{}, fmt.Errorf("generate PKCE verifier: %w", err)
	}
	verifier := base64.RawURLEncoding.EncodeToString(raw[:])
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	return PKCEPair{
		CodeVerifier:  verifier,
		CodeChallenge: challenge,
		Method:        "S256",
	}, nil
}

// VerifyPKCE validates that verifier produces the given S256 challenge using
// constant-time comparison.
func VerifyPKCE(verifier, challenge string) bool {
	if len(verifier) < 43 || len(verifier) > 128 || challenge == "" {
		return false
	}
	sum := sha256.Sum256([]byte(verifier))
	expected := base64.RawURLEncoding.EncodeToString(sum[:])
	return subtle.ConstantTimeCompare([]byte(expected), []byte(challenge)) == 1
}

// StateNonce enforces single-use, short-TTL, constant-time OAuth 2.0 state
// validation to protect loopback callbacks against CSRF and replay attacks.
type StateNonce struct {
	mu        sync.Mutex
	expected  string
	expiresAt time.Time
	consumed  bool
	now       func() time.Time
}

// NewStateNonce generates a 256-bit random OAuth state nonce valid for ttl.
func NewStateNonce(ttl time.Duration, nowFn func() time.Time) (*StateNonce, error) {
	if ttl <= 0 {
		ttl = defaultStateTTL
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, fmt.Errorf("generate OAuth state nonce: %w", err)
	}
	return &StateNonce{
		expected:  base64.RawURLEncoding.EncodeToString(raw[:]),
		expiresAt: nowFn().Add(ttl),
		now:       nowFn,
	}, nil
}

// Value returns the generated state value for inclusion in the authorization URL.
func (s *StateNonce) Value() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.expected
}

// Consume validates candidate against the expected nonce using constant-time
// comparison, checks the TTL, and invalidates the nonce on first valid use.
func (s *StateNonce) Consume(candidate string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.consumed || s.expected == "" {
		return ErrInvalidState
	}
	match := subtle.ConstantTimeCompare([]byte(s.expected), []byte(candidate)) == 1
	if !match {
		return ErrInvalidState
	}
	if s.now().After(s.expiresAt) {
		s.consumed = true
		return ErrStateExpired
	}
	s.consumed = true
	return nil
}
