package mobilegateway

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

var (
	// ErrRelayPinRequired reports an unpinned self-signed or untrusted bare-IP
	// TLS peer that requires an explicit SHA-256 certificate fingerprint pin.
	ErrRelayPinRequired = errors.New("mobilegateway: bare-IP relay certificate fingerprint pin required")
	// ErrRelayPinInvalid reports a malformed SHA-256 certificate fingerprint pin.
	ErrRelayPinInvalid = errors.New("mobilegateway: invalid relay SHA-256 certificate fingerprint pin")
	// ErrRelayPinMismatch reports that a relay peer certificate failed pinned
	// SHA-256 certificate or SPKI fingerprint verification.
	ErrRelayPinMismatch = errors.New("mobilegateway: relay TLS SHA-256 certificate fingerprint mismatch")
)

// RelayPinMismatchError carries the observed peer certificate digests so the
// user can inspect and explicitly pin the fingerprint. Connections always fail
// closed; nothing is ever trusted silently.
type RelayPinMismatchError struct {
	Host               string
	PinRequired        bool
	ObservedCertSHA256 string
	ObservedSPKISHA256 string
	Cause              error
}

// Error implements error without exposing credentials or raw URLs.
func (e *RelayPinMismatchError) Error() string {
	if e == nil {
		return ErrRelayPinMismatch.Error()
	}
	if e.PinRequired {
		return fmt.Sprintf("%s for %s (observed cert sha256=%s)", ErrRelayPinRequired.Error(), e.Host, e.ObservedCertSHA256)
	}
	return fmt.Sprintf("%s for %s (observed cert sha256=%s)", ErrRelayPinMismatch.Error(), e.Host, e.ObservedCertSHA256)
}

// Unwrap lets callers match ErrRelayPinRequired or ErrRelayPinMismatch via errors.Is.
func (e *RelayPinMismatchError) Unwrap() error {
	if e == nil {
		return nil
	}
	if e.PinRequired {
		return ErrRelayPinRequired
	}
	return ErrRelayPinMismatch
}

// IsBareIPHost reports whether host (with or without IPv6 brackets or trailing
// dots) is a bare IPv4 or IPv6 literal address without a zone identifier.
func IsBareIPHost(host string) bool {
	trimmed := strings.TrimSpace(host)
	if trimmed == "" || strings.Contains(trimmed, "%") {
		return false
	}
	trimmed = strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "[")
	trimmed = strings.TrimRight(trimmed, ".")
	if trimmed == "" {
		return false
	}
	addr, err := netip.ParseAddr(trimmed)
	return err == nil && addr.IsValid() && addr.Zone() == ""
}

// NormalizeCertPinSHA256 validates and normalizes a SHA-256 certificate or SPKI
// fingerprint into canonical 64-character lowercase hex. Accepted input formats:
//   - 64 hex characters (optionally prefixed with "sha256:")
//   - 32 colon-separated hex byte pairs ("aa:bb:...:ff", optionally "sha256:")
//   - 43-char base64url or 44-char base64 (optionally prefixed with "sha256/", "sha256//", or "sha256:")
func NormalizeCertPinSHA256(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if hasASCIIControlOrWhitespace(trimmed) {
		return "", ErrRelayPinInvalid
	}
	lower := strings.ToLower(trimmed)
	body := trimmed
	switch {
	case strings.HasPrefix(lower, "sha256//"):
		rest := trimmed[len("sha256//"):]
		if len(rest) == 43 && strings.HasSuffix(rest, "=") {
			body = "/" + rest
		} else {
			body = rest
		}
	case strings.HasPrefix(lower, "sha256/"):
		body = trimmed[len("sha256/"):]
	case strings.HasPrefix(lower, "sha256:"):
		body = trimmed[len("sha256:"):]
	}
	if body == "" {
		return "", ErrRelayPinInvalid
	}

	if strings.Contains(body, ":") {
		parts := strings.Split(body, ":")
		if len(parts) != sha256.Size {
			return "", ErrRelayPinInvalid
		}
		var sb strings.Builder
		sb.Grow(sha256.Size * 2)
		for _, part := range parts {
			if len(part) != 2 {
				return "", ErrRelayPinInvalid
			}
			sb.WriteString(part)
		}
		digest, err := hex.DecodeString(sb.String())
		if err != nil || len(digest) != sha256.Size {
			return "", ErrRelayPinInvalid
		}
		return hex.EncodeToString(digest), nil
	}

	switch len(body) {
	case 64:
		digest, err := hex.DecodeString(body)
		if err != nil || len(digest) != sha256.Size {
			return "", ErrRelayPinInvalid
		}
		return hex.EncodeToString(digest), nil
	case 43:
		digest, err := base64.RawURLEncoding.DecodeString(body)
		if err != nil || len(digest) != sha256.Size {
			return "", ErrRelayPinInvalid
		}
		return hex.EncodeToString(digest), nil
	case 44:
		digest, err := base64.StdEncoding.DecodeString(body)
		if err != nil || len(digest) != sha256.Size {
			return "", ErrRelayPinInvalid
		}
		return hex.EncodeToString(digest), nil
	default:
		return "", ErrRelayPinInvalid
	}
}

// FormatCertPinSHA256 formats a canonical 64-hex SHA-256 digest into uppercase
// colon-separated pairs for human verification in advanced details.
func FormatCertPinSHA256(canonicalHex string) string {
	norm, err := NormalizeCertPinSHA256(canonicalHex)
	if err != nil || len(norm) != 64 {
		return ""
	}
	upper := strings.ToUpper(norm)
	var sb strings.Builder
	sb.Grow(95)
	for i := 0; i < len(upper); i += 2 {
		if i > 0 {
			sb.WriteByte(':')
		}
		sb.WriteString(upper[i : i+2])
	}
	return sb.String()
}

// ComputeCertAndSPKIFingerprints returns canonical lowercase 64-hex SHA-256
// fingerprints for both the full DER leaf certificate and its DER SPKI.
func ComputeCertAndSPKIFingerprints(cert *x509.Certificate) (certSHA256, spkiSHA256 string) {
	if cert == nil {
		return "", ""
	}
	certSum := sha256.Sum256(cert.Raw)
	spkiSum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return hex.EncodeToString(certSum[:]), hex.EncodeToString(spkiSum[:])
}

func hasASCIIControlOrWhitespace(s string) bool {
	for i := range len(s) {
		if s[i] <= 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// ParsedRelayEndpoint describes a validated and normalized relay endpoint.
type ParsedRelayEndpoint struct {
	CanonicalURL string
	DialWSURL    string
	DialHostPort string
	Host         string
	Port         int
	Scheme       string
	DedupeKey    string
	BareIP       bool
}

// ParseRelayEndpointURL validates a relay chain endpoint URL. Only wss:// and
// https:// are allowed in production; allowInsecureLocalhost permits ws:// and
// http:// strictly for loopback addresses in unit tests.
func ParseRelayEndpointURL(raw string, allowInsecureLocalhost bool) (ParsedRelayEndpoint, error) {
	for i := range len(raw) {
		ch := raw[i]
		if ch < 0x20 || ch == 0x7f {
			return ParsedRelayEndpoint{}, ErrRelayChainInvalid
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 512 {
		return ParsedRelayEndpoint{}, ErrRelayChainInvalid
	}
	for i := range len(trimmed) {
		ch := trimmed[i]
		if ch < 0x20 || ch == 0x7f || ch == ' ' || ch == '\t' {
			return ParsedRelayEndpoint{}, ErrRelayChainInvalid
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" || parsed.User != nil || parsed.Host == "" {
		return ParsedRelayEndpoint{}, ErrRelayChainInvalid
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return ParsedRelayEndpoint{}, ErrRelayChainInvalid
	}
	cleanPath := strings.TrimRight(parsed.Path, "/")
	if cleanPath != "" {
		return ParsedRelayEndpoint{}, ErrRelayChainInvalid
	}

	scheme := strings.ToLower(parsed.Scheme)
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" || strings.Contains(host, "%") || strings.Contains(host, "..") {
		return ParsedRelayEndpoint{}, ErrRelayChainInvalid
	}
	trimmedHost := strings.TrimRight(host, ".")
	if trimmedHost == "" {
		return ParsedRelayEndpoint{}, ErrRelayChainInvalid
	}
	hasTrailingDot := len(trimmedHost) != len(host)

	bareIP := false
	if addr, parseErr := netip.ParseAddr(trimmedHost); parseErr == nil {
		// Reject trailing-dot IP literals (e.g. "203.0.113.10.") so they can
		// never bypass bare-IP pin enforcement or deduplication.
		if hasTrailingDot || !addr.IsValid() || addr.Zone() != "" {
			return ParsedRelayEndpoint{}, ErrRelayChainInvalid
		}
		if netaddr.IsDisallowedMetadataOrSpecial(addr) && (!allowInsecureLocalhost || !addr.IsLoopback()) {
			return ParsedRelayEndpoint{}, ErrRelayChainInvalid
		}
		host = addr.Unmap().String()
		bareIP = true
	} else {
		if netaddr.IsNonCanonicalNumericHost(trimmedHost) || netaddr.ValidateHostSyntax(trimmedHost) != nil {
			return ParsedRelayEndpoint{}, ErrRelayChainInvalid
		}
		host = trimmedHost
	}

	isLoopback := host == "localhost"
	if bareIP {
		if addr, parseErr := netip.ParseAddr(host); parseErr == nil && addr.IsLoopback() {
			isLoopback = true
		}
	}

	switch scheme {
	case "wss", "https":
	case "ws", "http":
		if !allowInsecureLocalhost || !isLoopback {
			return ParsedRelayEndpoint{}, ErrRelayChainInvalid
		}
	default:
		return ParsedRelayEndpoint{}, ErrRelayChainInvalid
	}

	defaultPort := 443
	if scheme == "ws" || scheme == "http" {
		defaultPort = 80
	}
	port := defaultPort
	if portStr := parsed.Port(); portStr != "" {
		p, convErr := strconv.Atoi(portStr)
		if convErr != nil || p < 1 || p > 65535 || strconv.Itoa(p) != portStr {
			return ParsedRelayEndpoint{}, ErrRelayChainInvalid
		}
		port = p
	}

	hostFormatted := host
	if strings.Contains(host, ":") {
		hostFormatted = "[" + host + "]"
	}
	authority := hostFormatted
	if port != defaultPort {
		authority = net.JoinHostPort(host, strconv.Itoa(port))
	}

	wsScheme := "wss"
	if scheme == "ws" || scheme == "http" {
		wsScheme = "ws"
	}
	return ParsedRelayEndpoint{
		CanonicalURL: scheme + "://" + authority,
		DialWSURL:    wsScheme + "://" + authority,
		DialHostPort: net.JoinHostPort(host, strconv.Itoa(port)),
		Host:         host,
		Port:         port,
		Scheme:       scheme,
		DedupeKey:    net.JoinHostPort(host, strconv.Itoa(port)),
		BareIP:       bareIP,
	}, nil
}

// NewRelayTLSConfig constructs a fail-closed tls.Config (TLS >= 1.2) supporting
// exact SHA-256 certificate / SPKI pinning and bare-IP peer verification.
//
// Invariants:
//   - TLS versions below 1.2 are always rejected.
//   - When pinnedSHA256 or extraSPKIPins is non-empty, VerifyConnection enforces
//     a constant-time SHA-256 match against either the leaf DER certificate or
//     leaf DER SPKI, returning RelayPinMismatchError on mismatch.
//   - When the endpoint host is a bare IP and no pin is supplied, VerifyConnection
//     runs full x509 chain & IP-SAN verification against rootCAs; if verification
//     fails (for example a self-signed bare-IP cert), the handshake fails closed
//     with RelayPinMismatchError{PinRequired: true, ObservedCertSHA256: ...}.
//   - Unpinned DNS hostnames keep standard Go verification (InsecureSkipVerify=false).
func NewRelayTLSConfig(endpoint string, pinnedSHA256 string, extraSPKIPins []string, rootCAs *x509.CertPool) (*tls.Config, error) {
	parsedURL, err := url.Parse(strings.TrimSpace(endpoint))
	if err != nil || parsedURL.Host == "" {
		return nil, ErrRelayChainInvalid
	}
	scheme := strings.ToLower(parsedURL.Scheme)
	host := strings.ToLower(strings.TrimSpace(parsedURL.Hostname()))
	if host == "" || strings.Contains(host, "%") || strings.Contains(host, "..") {
		return nil, ErrRelayChainInvalid
	}
	trimmedHost := strings.TrimRight(host, ".")
	if trimmedHost == "" {
		return nil, ErrRelayChainInvalid
	}
	if len(trimmedHost) != len(host) {
		if _, parseErr := netip.ParseAddr(trimmedHost); parseErr == nil {
			return nil, ErrRelayChainInvalid
		}
	}
	bareIP := IsBareIPHost(host)

	var expectedPins [][]byte
	if strings.TrimSpace(pinnedSHA256) != "" {
		normHex, normErr := NormalizeCertPinSHA256(pinnedSHA256)
		if normErr != nil {
			return nil, normErr
		}
		digest, decErr := hex.DecodeString(normHex)
		if decErr != nil || len(digest) != sha256.Size {
			return nil, ErrRelayPinInvalid
		}
		expectedPins = append(expectedPins, digest)
	}
	if len(extraSPKIPins) > 0 {
		extra, pinErr := parseRelaySPKIPins(extraSPKIPins)
		if pinErr != nil {
			return nil, pinErr
		}
		expectedPins = append(expectedPins, extra...)
	}

	if scheme != "wss" && scheme != "https" {
		if len(expectedPins) > 0 {
			return nil, fmt.Errorf("%w: %q", ErrRelayPlaintextPinned, endpoint)
		}
		return nil, ErrRelayChainInvalid
	}

	tlsCfg := &tls.Config{
		MinVersion:         tls.VersionTLS12,
		RootCAs:            rootCAs,
		ServerName:         trimmedHost,
		ClientSessionCache: nil,
	}

	if len(expectedPins) > 0 {
		// InsecureSkipVerify disables default CA verification so bare-IP and
		// self-signed Relay certificates authenticate exclusively via
		// constant-time SHA-256 leaf cert / SPKI pin checks on every handshake.
		tlsCfg.InsecureSkipVerify = true
		tlsCfg.VerifyConnection = func(cs tls.ConnectionState) error {
			if cs.Version < tls.VersionTLS12 {
				return fmt.Errorf("%w: negotiated 0x%04x", ErrRelayTLSDowngrade, cs.Version)
			}
			if len(cs.PeerCertificates) == 0 {
				return &RelayPinMismatchError{Host: host, PinRequired: false}
			}
			leaf := cs.PeerCertificates[0]
			certSum := sha256.Sum256(leaf.Raw)
			spkiSum := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
			matched := 0
			for _, pin := range expectedPins {
				matched |= subtle.ConstantTimeCompare(certSum[:], pin)
				matched |= subtle.ConstantTimeCompare(spkiSum[:], pin)
			}
			if matched != 1 {
				return &RelayPinMismatchError{
					Host:               host,
					PinRequired:        false,
					ObservedCertSHA256: hex.EncodeToString(certSum[:]),
					ObservedSPKISHA256: hex.EncodeToString(spkiSum[:]),
				}
			}
			return nil
		}
		return tlsCfg, nil
	}

	if bareIP {
		// VerifyConnection performs full x509 chain + IP-SAN validation and
		// fails closed with observed fingerprints when a self-signed bare-IP
		// certificate lacks an explicit user pin.
		tlsCfg.InsecureSkipVerify = true
		tlsCfg.VerifyConnection = func(cs tls.ConnectionState) error {
			if cs.Version < tls.VersionTLS12 {
				return fmt.Errorf("%w: negotiated 0x%04x", ErrRelayTLSDowngrade, cs.Version)
			}
			if len(cs.PeerCertificates) == 0 {
				return &RelayPinMismatchError{Host: host, PinRequired: true}
			}
			leaf := cs.PeerCertificates[0]
			intermediates := x509.NewCertPool()
			for _, cert := range cs.PeerCertificates[1:] {
				intermediates.AddCert(cert)
			}
			verifyOpts := x509.VerifyOptions{
				DNSName:       host,
				Roots:         rootCAs,
				Intermediates: intermediates,
				CurrentTime:   time.Now(),
				KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
			}
			if _, verifyErr := leaf.Verify(verifyOpts); verifyErr != nil {
				certHex, spkiHex := ComputeCertAndSPKIFingerprints(leaf)
				return &RelayPinMismatchError{
					Host:               host,
					PinRequired:        true,
					ObservedCertSHA256: certHex,
					ObservedSPKISHA256: spkiHex,
					Cause:              verifyErr,
				}
			}
			return nil
		}
	}

	return tlsCfg, nil
}
