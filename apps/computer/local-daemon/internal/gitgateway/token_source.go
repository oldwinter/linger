package gitgateway

import (
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"sync"
)

// KeychainServiceName is the dedicated host OS Keychain service entry holding
// the Phase-1 Fine-Grained PAT outside Seatbelt reach.
const KeychainServiceName = "com.lingerx.gitgateway"

// KeychainDefaultAccount is the default account label for the host Keychain entry.
const KeychainDefaultAccount = "github-fine-grained-pat"

var (
	// ErrTokenUnavailable indicates no host-side GitHub credential is configured.
	ErrTokenUnavailable = errors.New("git gateway upstream token is unavailable")
)

// TokenSource supplies host-side GitHub credentials to the loopback proxy.
// Phase-1 implements Fine-Grained PAT sources (in-memory or host Keychain);
// Phase-2 can drop in a short-lived GitHub App installation token source
// behind this exact interface without changing proxy or executor code.
type TokenSource interface {
	// Token returns a usable upstream GitHub credential for canonicalRepo
	// ("owner/repo"). The returned token must never be logged or echoed to
	// sandboxed subprocesses.
	Token(ctx context.Context, canonicalRepo string) (string, error)
	// Kind identifies the credential mechanism (e.g. "fine_grained_pat",
	// "github_app") for redacted diagnostics.
	Kind() string
}

// StaticPATSource serves a Fine-Grained PAT held strictly in host memory.
type StaticPATSource struct {
	mu    sync.RWMutex
	token string
}

// NewStaticPATSource creates a TokenSource backed by an in-memory PAT.
func NewStaticPATSource(token string) *StaticPATSource {
	return &StaticPATSource{token: strings.TrimSpace(token)}
}

// Set replaces or clears the stored PAT at runtime.
func (s *StaticPATSource) Set(token string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.token = strings.TrimSpace(token)
	s.mu.Unlock()
}

// Token returns the configured PAT or ErrTokenUnavailable when empty.
func (s *StaticPATSource) Token(_ context.Context, _ string) (string, error) {
	if s == nil {
		return "", ErrTokenUnavailable
	}
	s.mu.RLock()
	tok := s.token
	s.mu.RUnlock()
	if tok == "" {
		return "", ErrTokenUnavailable
	}
	return tok, nil
}

// Kind reports "fine_grained_pat".
func (s *StaticPATSource) Kind() string { return "fine_grained_pat" }

// ScrubToken removes any literal or HTTP Basic-encoded occurrence of realToken
// from text before returning messages or writing audit logs.
func ScrubToken(text, realToken string) string {
	tok := strings.TrimSpace(realToken)
	if tok == "" || text == "" {
		return text
	}
	out := strings.ReplaceAll(text, tok, "[REDACTED]")
	basic := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))
	if basic != "" {
		out = strings.ReplaceAll(out, basic, "[REDACTED]")
	}
	return out
}
