package relaytransport

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

var (
	// ErrSPKIPinMismatch is returned when a Relay server's leaf certificate
	// SubjectPublicKeyInfo SHA-256 digest does not match any configured pin.
	ErrSPKIPinMismatch = errors.New("relaytransport: TLS SPKI pin mismatch")
	// ErrTLSDowngrade is returned when a TLS connection negotiates below TLS 1.2.
	ErrTLSDowngrade = errors.New("relaytransport: TLS version below 1.2")
	// ErrPlaintextPinnedRelay is returned when a pinned Relay endpoint uses
	// plaintext ws:// or http:// instead of wss:// or https://.
	ErrPlaintextPinnedRelay = errors.New("relaytransport: pinned relay endpoint requires wss://")
	// ErrConflictingRelaySPKIPins is returned when multiple raw endpoint URLs
	// normalize to the same canonical key with different SPKI pin sets.
	ErrConflictingRelaySPKIPins = errors.New("relaytransport: conflicting SPKI pins for canonical relay endpoint")
	// ErrConflictingRelayStaticKey is returned when multiple raw endpoint URLs
	// normalize to the same canonical key with different static identity public keys.
	ErrConflictingRelayStaticKey = errors.New("relaytransport: conflicting static public keys for canonical relay endpoint")
)

// ComputeSPKIPin returns the canonical 43-character unpadded base64url SHA-256
// digest of a certificate's DER RawSubjectPublicKeyInfo bytes.
func ComputeSPKIPin(spkiDER []byte) string {
	sum := sha256.Sum256(spkiDER)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func stripSPKIPinPrefix(trimmed string) string {
	if rest, ok := strings.CutPrefix(trimmed, "sha256//"); ok {
		// Standard base64 of a 32-byte digest with digest[0] >= 0xfc starts with '/'
		// and is 44 chars ending with '='. Under the single-slash "sha256/" prefix
		// it appears as "sha256//" followed by 43 chars ending with '='; preserve '/'.
		if len(rest) == 43 && strings.HasSuffix(rest, "=") {
			return "/" + rest
		}
		return rest
	}
	if rest, ok := strings.CutPrefix(trimmed, "sha256/"); ok {
		return rest
	}
	if rest, ok := strings.CutPrefix(trimmed, "sha256:"); ok {
		return rest
	}
	return trimmed
}

// ParseSPKIPin parses a SHA-256 SPKI pin encoded as unpadded base64url (43
// chars), standard base64 (44 chars), or hex (64 chars), with optional
// "sha256//" / "sha256/" / "sha256:" prefix, and returns the 32-byte digest.
func ParseSPKIPin(raw string) ([]byte, error) {
	trimmed := stripSPKIPinPrefix(strings.TrimSpace(raw))
	if trimmed == "" {
		return nil, errors.New("relaytransport: SPKI pin must not be empty")
	}
	var digest []byte
	var err error
	switch len(trimmed) {
	case 43:
		digest, err = base64.RawURLEncoding.DecodeString(trimmed)
	case 44:
		digest, err = base64.StdEncoding.DecodeString(trimmed)
	case 64:
		digest, err = hex.DecodeString(trimmed)
	default:
		return nil, fmt.Errorf("relaytransport: invalid SPKI pin length %d", len(trimmed))
	}
	if err != nil || len(digest) != sha256.Size {
		return nil, errors.New("relaytransport: invalid SPKI SHA-256 pin encoding")
	}
	return digest, nil
}

func parseSPKIPins(pins []string) ([][]byte, error) {
	if len(pins) == 0 {
		return nil, nil
	}
	out := make([][]byte, 0, len(pins))
	for _, raw := range pins {
		digest, err := ParseSPKIPin(raw)
		if err != nil {
			return nil, err
		}
		out = append(out, digest)
	}
	return out, nil
}

func canonicalSPKIPinSet(digests [][]byte) []string {
	seen := make(map[string]struct{}, len(digests))
	out := make([]string, 0, len(digests))
	for _, digest := range digests {
		encoded := base64.RawURLEncoding.EncodeToString(digest)
		if _, dup := seen[encoded]; dup {
			continue
		}
		seen[encoded] = struct{}{}
		out = append(out, encoded)
	}
	slices.Sort(out)
	return out
}

func canonicalOrderedSPKIPins(digests [][]byte) []string {
	seen := make(map[string]struct{}, len(digests))
	out := make([]string, 0, len(digests))
	for _, digest := range digests {
		encoded := base64.RawURLEncoding.EncodeToString(digest)
		if _, dup := seen[encoded]; dup {
			continue
		}
		seen[encoded] = struct{}{}
		out = append(out, encoded)
	}
	return out
}

func extractRelayStaticPublicKeysBatch(relays []RelayEndpoint) (map[string]string, error) {
	if len(relays) == 0 {
		return nil, nil
	}
	var out map[string]string
	for _, r := range relays {
		if strings.TrimSpace(r.URL) == "" {
			continue
		}
		key := NormalizeRelayEndpointKey(r.URL)
		rawPub := strings.TrimSpace(r.StaticPublicKey)
		if key == "" || rawPub == "" {
			continue
		}
		decoded, err := ParseKey(rawPub)
		if err != nil {
			return nil, fmt.Errorf("invalid relay static public key for %q: %w", r.URL, err)
		}
		canonical := EncodeKey(decoded)
		if existing, exists := out[key]; exists {
			if existing != canonical {
				return nil, fmt.Errorf("%w: %s", ErrConflictingRelayStaticKey, key)
			}
			continue
		}
		if out == nil {
			out = map[string]string{}
		}
		out[key] = canonical
	}
	return out, nil
}

// ExtractRelaySecurityBatch extracts validated per-endpoint SPKI pin lists and
// canonical Ed25519 static public keys from a batch of RelayEndpoints.
// Equivalent endpoint aliases with identical canonical pin sets or static keys are
// deduplicated; any conflicting pin set or static key for the same canonical
// endpoint fails the entire batch closed without returning partial maps.
func ExtractRelaySecurityBatch(relays []RelayEndpoint) (spkiPins map[string][]string, staticKeys map[string]string, err error) {
	if len(relays) == 0 {
		return nil, nil, nil
	}
	var (
		pinsOut     map[string][]string
		pinCanonSet map[string][]string
		keysOut     map[string]string
	)
	for _, r := range relays {
		if strings.TrimSpace(r.URL) == "" {
			continue
		}
		key := NormalizeRelayEndpointKey(r.URL)
		if key == "" {
			continue
		}
		if len(r.SPKIPins) > 0 {
			parsed, pinErr := parseSPKIPins(r.SPKIPins)
			if pinErr != nil {
				return nil, nil, fmt.Errorf("invalid relay SPKI pin for %q: %w", r.URL, pinErr)
			}
			canonSet := canonicalSPKIPinSet(parsed)
			if existingSet, exists := pinCanonSet[key]; exists {
				if !slices.Equal(existingSet, canonSet) {
					return nil, nil, fmt.Errorf("%w: %s", ErrConflictingRelaySPKIPins, key)
				}
			} else {
				if pinsOut == nil {
					pinsOut = map[string][]string{}
					pinCanonSet = map[string][]string{}
				}
				pinCanonSet[key] = canonSet
				pinsOut[key] = canonicalOrderedSPKIPins(parsed)
			}
		}
		if rawPub := strings.TrimSpace(r.StaticPublicKey); rawPub != "" {
			decoded, keyErr := ParseKey(rawPub)
			if keyErr != nil {
				return nil, nil, fmt.Errorf("invalid relay static public key for %q: %w", r.URL, keyErr)
			}
			canonical := EncodeKey(decoded)
			if existing, exists := keysOut[key]; exists {
				if existing != canonical {
					return nil, nil, fmt.Errorf("%w: %s", ErrConflictingRelayStaticKey, key)
				}
			} else {
				if keysOut == nil {
					keysOut = map[string]string{}
				}
				keysOut[key] = canonical
			}
		}
	}
	return pinsOut, keysOut, nil
}

// NormalizeRelaySPKIPinsMap canonicalizes raw Relay endpoint -> SPKI pin entries
// deterministically. Equivalent endpoint aliases with identical canonical pin sets
// are deduplicated; conflicting pin sets fail closed with ErrConflictingRelaySPKIPins.
func NormalizeRelaySPKIPinsMap(raw map[string][]string) (map[string][]string, error) {
	if len(raw) == 0 {
		return map[string][]string{}, nil
	}
	rawURLs := make([]string, 0, len(raw))
	for rawURL := range raw {
		rawURLs = append(rawURLs, rawURL)
	}
	slices.Sort(rawURLs)

	out := make(map[string][]string, len(raw))
	canonSets := make(map[string][]string, len(raw))
	for _, rawURL := range rawURLs {
		pins := raw[rawURL]
		key := NormalizeRelayEndpointKey(rawURL)
		if key == "" || len(pins) == 0 {
			continue
		}
		parsed, err := parseSPKIPins(pins)
		if err != nil {
			return nil, fmt.Errorf("invalid relay SPKI pin for %q: %w", rawURL, err)
		}
		canonSet := canonicalSPKIPinSet(parsed)
		if existingSet, exists := canonSets[key]; exists {
			if !slices.Equal(existingSet, canonSet) {
				return nil, fmt.Errorf("%w: %s", ErrConflictingRelaySPKIPins, key)
			}
			continue
		}
		canonSets[key] = canonSet
		out[key] = append([]string(nil), pins...)
	}
	return out, nil
}

// NormalizeRelayStaticPublicKeysMap canonicalizes raw Relay endpoint -> Ed25519
// static public key entries deterministically. Equivalent endpoint aliases with the
// same canonical key are deduplicated; conflicting keys fail closed with
// ErrConflictingRelayStaticKey.
func NormalizeRelayStaticPublicKeysMap(raw map[string]string) (map[string]string, error) {
	if len(raw) == 0 {
		return map[string]string{}, nil
	}
	rawURLs := make([]string, 0, len(raw))
	for rawURL := range raw {
		rawURLs = append(rawURLs, rawURL)
	}
	slices.Sort(rawURLs)

	out := make(map[string]string, len(raw))
	for _, rawURL := range rawURLs {
		key := NormalizeRelayEndpointKey(rawURL)
		trimmed := strings.TrimSpace(raw[rawURL])
		if key == "" || trimmed == "" {
			continue
		}
		decoded, err := ParseKey(trimmed)
		if err != nil {
			return nil, fmt.Errorf("invalid relay static public key for %q: %w", rawURL, err)
		}
		canonical := EncodeKey(decoded)
		if existing, exists := out[key]; exists {
			if existing != canonical {
				return nil, fmt.Errorf("%w: %s", ErrConflictingRelayStaticKey, key)
			}
			continue
		}
		out[key] = canonical
	}
	return out, nil
}

// NormalizeRelayEndpointKey normalizes a Relay endpoint URL to a canonical map
// key (lowercase scheme with http(s) mapped to ws(s), canonical IPv6 or FQDN
// without trailing root dot, default ports omitted, no path/trailing slash) so
// SPKI pins and static public keys match regardless of formatting differences.
// Hostless or malformed inputs return "".
func NormalizeRelayEndpointKey(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "https":
		scheme = "wss"
	case "http":
		scheme = "ws"
	}
	if scheme == "" {
		return ""
	}

	rawHost := parsed.Hostname()
	if rawHost == "" {
		return ""
	}
	var host string
	if addr, ipErr := netip.ParseAddr(rawHost); ipErr == nil {
		host = strings.ToLower(addr.String())
		if strings.Contains(host, "%") {
			host = strings.ReplaceAll(host, "%", "%25")
		}
	} else {
		host = strings.ToLower(rawHost)
		if strings.HasSuffix(host, ".") && !strings.HasSuffix(host, "..") {
			candidate := strings.TrimSuffix(host, ".")
			if candidate == "" {
				return ""
			}
			if _, ipErr := netip.ParseAddr(candidate); ipErr != nil {
				host = candidate
			}
		}
	}

	port := parsed.Port()
	if port != "" {
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return ""
			}
		}
		p, portErr := strconv.Atoi(port)
		if portErr != nil || p < 1 || p > 65535 {
			return ""
		}
		port = strconv.Itoa(p)
		if (scheme == "wss" && port == "443") || (scheme == "ws" && port == "80") {
			port = ""
		}
	}

	var hostPort string
	if port != "" {
		hostPort = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		hostPort = "[" + host + "]"
	} else {
		hostPort = host
	}
	return scheme + "://" + hostPort
}

// VerifySPKIPinsConnection returns a tls.Config.VerifyConnection callback that
// enforces TLS >= 1.2 and constant-time DER RawSubjectPublicKeyInfo SHA-256
// matching against one or more pins (supporting primary + backup rotation) on
// both fresh and resumed TLS sessions.
func VerifySPKIPinsConnection(pins []string) (func(tls.ConnectionState) error, error) {
	parsedPins, err := parseSPKIPins(pins)
	if err != nil {
		return nil, err
	}
	if len(parsedPins) == 0 {
		return nil, errors.New("relaytransport: at least one SPKI pin is required")
	}
	return verifyParsedSPKIPins(parsedPins), nil
}

func verifyParsedSPKIPins(parsedPins [][]byte) func(tls.ConnectionState) error {
	return func(cs tls.ConnectionState) error {
		if cs.Version < tls.VersionTLS12 {
			return fmt.Errorf("%w: negotiated 0x%04x", ErrTLSDowngrade, cs.Version)
		}
		if len(cs.PeerCertificates) == 0 {
			return fmt.Errorf("%w: peer presented no certificate", ErrSPKIPinMismatch)
		}
		sum := sha256.Sum256(cs.PeerCertificates[0].RawSubjectPublicKeyInfo)
		matched := 0
		for _, pin := range parsedPins {
			matched |= subtle.ConstantTimeCompare(sum[:], pin)
		}
		if matched != 1 {
			got := base64.RawURLEncoding.EncodeToString(sum[:])
			return fmt.Errorf("%w: leaf SPKI %s did not match any configured pin", ErrSPKIPinMismatch, got)
		}
		return nil
	}
}

// NewPinnedTLSConfig returns a *tls.Config enforcing MinVersion >= TLS 1.2 and,
// when pins is non-empty, constant-time leaf SPKI verification via
// VerifyConnection (supporting primary + backup dual pins).
func NewPinnedTLSConfig(pins []string) (*tls.Config, error) {
	parsedPins, err := parseSPKIPins(pins)
	if err != nil {
		return nil, err
	}
	cfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
	}
	if len(parsedPins) > 0 {
		// InsecureSkipVerify disables default CA chain validation so IP-SAN or
		// self-signed Relay certificates authenticate directly against
		// constant-time leaf SPKI pins on fresh and resumed TLS sessions.
		cfg.InsecureSkipVerify = true //nolint:gosec // G402: enforced via VerifyConnection SPKI pin check
		cfg.VerifyConnection = verifyParsedSPKIPins(parsedPins)
	}
	return cfg, nil
}

func dialerForRelay(baseDialer *websocket.Dialer, targetURL string, spkiPins []string) (*websocket.Dialer, error) {
	parsedPins, err := parseSPKIPins(spkiPins)
	if err != nil {
		return nil, err
	}
	if len(parsedPins) > 0 && !strings.HasPrefix(strings.ToLower(targetURL), "wss://") {
		return nil, fmt.Errorf("%w: %q", ErrPlaintextPinnedRelay, targetURL)
	}
	var d websocket.Dialer
	if baseDialer != nil {
		d = *baseDialer
	} else {
		d = websocket.Dialer{
			HandshakeTimeout: 10 * time.Second,
			ReadBufferSize:   16 * 1024,
			WriteBufferSize:  16 * 1024,
		}
	}
	var tlsCfg *tls.Config
	if d.TLSClientConfig != nil {
		tlsCfg = d.TLSClientConfig.Clone()
	} else {
		tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	if tlsCfg.MinVersion < tls.VersionTLS12 {
		tlsCfg.MinVersion = tls.VersionTLS12
	}
	if len(parsedPins) > 0 {
		pinVerify := verifyParsedSPKIPins(parsedPins)
		prevVerify := tlsCfg.VerifyConnection
		if tlsCfg.RootCAs == nil {
			tlsCfg.InsecureSkipVerify = true //nolint:gosec // G402: enforced via VerifyConnection SPKI pin check
		}
		tlsCfg.VerifyConnection = func(cs tls.ConnectionState) error {
			if prevVerify != nil {
				if err := prevVerify(cs); err != nil {
					return err
				}
			}
			return pinVerify(cs)
		}
	}
	d.TLSClientConfig = tlsCfg
	return &d, nil
}
