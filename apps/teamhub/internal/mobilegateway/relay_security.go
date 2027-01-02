package mobilegateway

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// relayChallengeSigLabel domain-separates the Relay's static Ed25519 challenge
// signature and matches apps/relay/internal/relay's challengeSigLabel.
const relayChallengeSigLabel = "linger-relay-challenge/1"

var (
	// ErrRelaySPKIPinMismatch is returned when a Relay server's leaf
	// certificate DER SubjectPublicKeyInfo SHA-256 does not match any pinned
	// digest.
	ErrRelaySPKIPinMismatch = errors.New("mobilegateway: relay TLS SPKI pin mismatch")
	// ErrRelayTLSDowngrade is returned when a Relay TLS handshake completes
	// below TLS 1.2.
	ErrRelayTLSDowngrade = errors.New("mobilegateway: relay TLS version below 1.2")
	// ErrRelayPlaintextPinned is returned when a Relay node configured with
	// SPKI pins uses plaintext ws:// instead of wss://.
	ErrRelayPlaintextPinned = errors.New("mobilegateway: pinned relay node requires wss://")
	// ErrRelayChallengeSignature is returned when a Relay host challenge fails
	// static Ed25519 identity signature verification.
	ErrRelayChallengeSignature = errors.New("mobilegateway: relay challenge static identity verification failed")
)

func stripRelaySPKIPinPrefix(trimmed string) string {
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

func parseRelaySPKIPins(rawPins []string) ([][]byte, error) {
	if len(rawPins) == 0 {
		return nil, nil
	}
	parsed := make([][]byte, 0, len(rawPins))
	for _, raw := range rawPins {
		trimmed := stripRelaySPKIPinPrefix(strings.TrimSpace(raw))
		if trimmed == "" {
			return nil, errors.New("relay SPKI pin must not be empty")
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
			return nil, fmt.Errorf("invalid relay SPKI SHA-256 pin length %d", len(trimmed))
		}
		if err != nil || len(digest) != sha256.Size {
			return nil, errors.New("invalid relay SPKI SHA-256 pin encoding")
		}
		parsed = append(parsed, digest)
	}
	return parsed, nil
}

func verifyRelaySPKIPins(parsedPins [][]byte) func(tls.ConnectionState) error {
	return func(cs tls.ConnectionState) error {
		if cs.Version < tls.VersionTLS12 {
			return fmt.Errorf("%w: negotiated 0x%04x", ErrRelayTLSDowngrade, cs.Version)
		}
		if len(cs.PeerCertificates) == 0 {
			return fmt.Errorf("%w: peer presented no certificate", ErrRelaySPKIPinMismatch)
		}
		sum := sha256.Sum256(cs.PeerCertificates[0].RawSubjectPublicKeyInfo)
		matched := 0
		for _, pin := range parsedPins {
			matched |= subtle.ConstantTimeCompare(sum[:], pin)
		}
		if matched != 1 {
			got := base64.RawURLEncoding.EncodeToString(sum[:])
			return fmt.Errorf("%w: leaf SPKI %s did not match any configured pin", ErrRelaySPKIPinMismatch, got)
		}
		return nil
	}
}

func relayDialerForLink(publicOnly bool, spkiPins []string, endpoint string, ledger *networkactivity.Ledger) (*websocket.Dialer, error) {
	return relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
		publicOnly: publicOnly,
		spkiPins:   spkiPins,
		endpoint:   endpoint,
		ledger:     ledger,
	})
}

func relayDialerForLinkWithOptions(ctx context.Context, opts relayDialOptions) (*websocket.Dialer, error) {
	var tlsCfg *tls.Config
	if strings.TrimSpace(opts.certPinSHA256) != "" ||
		(len(opts.spkiPins) == 0 && strings.HasPrefix(strings.ToLower(opts.endpoint), "wss://") && IsBareIPHost(hostFromURL(opts.endpoint))) {
		var tlsErr error
		tlsCfg, tlsErr = NewRelayTLSConfig(opts.endpoint, opts.certPinSHA256, opts.spkiPins, opts.rootCAs)
		if tlsErr != nil {
			return nil, tlsErr
		}
	} else {
		parsedPins, err := parseRelaySPKIPins(opts.spkiPins)
		if err != nil {
			return nil, err
		}
		if len(parsedPins) > 0 && !strings.HasPrefix(strings.ToLower(opts.endpoint), "wss://") {
			return nil, fmt.Errorf("%w: %q", ErrRelayPlaintextPinned, opts.endpoint)
		}
		tlsCfg = &tls.Config{
			MinVersion: tls.VersionTLS12,
			RootCAs:    opts.rootCAs,
		}
		if len(parsedPins) > 0 {
			// InsecureSkipVerify disables default CA chain validation so IP-SAN or
			// self-signed Relay certificates can be authenticated directly against
			// constant-time leaf SPKI pins on fresh and resumed TLS sessions.
			tlsCfg.InsecureSkipVerify = true
			tlsCfg.VerifyConnection = verifyRelaySPKIPins(parsedPins)
		}
	}

	airgapBlocked := func() bool {
		return airgap.Enabled() || (opts.isAirGapped != nil && opts.isAirGapped())
	}
	kind := opts.kind
	if kind == "" {
		kind = "control"
	}
	if airgapBlocked() {
		return &websocket.Dialer{
			HandshakeTimeout: handshakeTimeout,
			TLSClientConfig:  tlsCfg,
			Proxy:            nil,
			NetDialContext: func(_ context.Context, _, addr string) (net.Conn, error) {
				host, _, splitErr := net.SplitHostPort(addr)
				if splitErr != nil {
					host = hostFromURL(opts.endpoint)
				}
				airgap.RecordBlocked(opts.ledger, networkactivity.Scope{}, networkactivity.SourceRelay, kind, host)
				return nil, airgap.ErrBlocked
			},
		}, nil
	}

	if targetURL, eligibleErr := validateProxyRelayTarget(opts.endpoint); eligibleErr == nil {
		proxyChoice, proxyErr := resolveRelayProxy(ctx, targetURL, opts.getenv, opts.sysProxy)
		if proxyErr != nil {
			secrets := collectProxySecrets(opts.getenv)
			safeErr := redactSecretsFromError(proxyErr, secrets)
			return &websocket.Dialer{
				HandshakeTimeout: handshakeTimeout,
				TLSClientConfig:  tlsCfg,
				Proxy: func(*http.Request) (*url.URL, error) {
					return nil, safeErr
				},
			}, nil
		}
		if proxyChoice != nil {
			secrets := collectProxySecrets(opts.getenv, proxyChoice.url)
			targetHost := netaddr.NormalizeHost(targetURL.Hostname())
			return newProxiedRelayDialer(proxyChoice, targetHost, tlsCfg, opts, airgapBlocked, secrets), nil
		}
	}

	return &websocket.Dialer{
		HandshakeTimeout: handshakeTimeout,
		TLSClientConfig:  tlsCfg,
		NetDialContext:   newDirectRelayDialContext(opts, airgapBlocked),
		Proxy:            nil,
	}, nil
}

func parseRelayStaticPublicKey(raw string) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("empty relay static public key")
	}
	var decoded []byte
	var err error
	switch len(trimmed) {
	case 43:
		decoded, err = base64.RawURLEncoding.DecodeString(trimmed)
	case 44:
		decoded, err = base64.StdEncoding.DecodeString(trimmed)
	case 64:
		decoded, err = hex.DecodeString(trimmed)
	default:
		return nil, fmt.Errorf("invalid relay static public key length %d", len(trimmed))
	}
	if err != nil || len(decoded) != ed25519.PublicKeySize {
		return nil, errors.New("invalid relay static public key encoding")
	}
	return ed25519.PublicKey(decoded), nil
}

func challengeHostEndpoint(endpoint string) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Host == "" {
		return "", errors.New("invalid relay endpoint")
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Host))
	if h, p, err := net.SplitHostPort(host); err == nil &&
		((parsed.Scheme == "wss" && p == "443") || (parsed.Scheme == "ws" && p == "80")) {
		if strings.Contains(h, ":") {
			host = "[" + h + "]"
		} else {
			host = h
		}
	}
	path := parsed.Path
	if path == "" {
		path = "/v1/host"
	}
	return host + path, nil
}

func relayChallengeSignatureInput(relayPublic, nonce []byte, hostEndpoint string) []byte {
	endpointBytes := []byte(hostEndpoint)
	buf := make([]byte, 0, len(relayChallengeSigLabel)+4+len(relayPublic)+4+len(nonce)+4+len(endpointBytes))
	buf = append(buf, relayChallengeSigLabel...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(relayPublic)))
	buf = append(buf, relayPublic...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(nonce)))
	buf = append(buf, nonce...)
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(endpointBytes)))
	buf = append(buf, endpointBytes...)
	return buf
}

// verifyRelayChallenge verifies the Relay's static Ed25519 challenge signature
// over (relayPublic, nonce, hostEndpoint) BEFORE the host computes or transmits
// its hello proof. When pinnedStaticPub is non-empty, verification is mandatory
// and fails closed on missing signature, identity key mismatch, wrong endpoint,
// or invalid signature. When pinnedStaticPub is empty, unsigned challenges stay
// backward-compatible for unpinned custom relays while self-asserted signatures
// are still verified for integrity.
func verifyRelayChallenge(endpoint, pinnedStaticPub string, relayPublic, nonce []byte, gotIdentityKey, gotChallengeSig string) error {
	hostEndpoint, err := challengeHostEndpoint(endpoint)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrRelayChallengeSignature, err)
	}
	pinnedStaticPub = strings.TrimSpace(pinnedStaticPub)
	gotIdentityKey = strings.TrimSpace(gotIdentityKey)
	gotChallengeSig = strings.TrimSpace(gotChallengeSig)

	if pinnedStaticPub != "" {
		expectedPub, err := parseRelayStaticPublicKey(pinnedStaticPub)
		if err != nil {
			return fmt.Errorf("%w: invalid pinned static key: %w", ErrRelayChallengeSignature, err)
		}
		if gotChallengeSig == "" {
			return fmt.Errorf("%w: missing challenge signature", ErrRelayChallengeSignature)
		}
		if gotIdentityKey != "" {
			gotPub, err := parseRelayStaticPublicKey(gotIdentityKey)
			if err != nil || subtle.ConstantTimeCompare(gotPub, expectedPub) != 1 {
				return fmt.Errorf("%w: relay identity key mismatch", ErrRelayChallengeSignature)
			}
		}
		sig, err := base64.RawURLEncoding.DecodeString(gotChallengeSig)
		if err != nil || len(sig) != ed25519.SignatureSize {
			return fmt.Errorf("%w: malformed challenge signature", ErrRelayChallengeSignature)
		}
		if !ed25519.Verify(expectedPub, relayChallengeSignatureInput(relayPublic, nonce, hostEndpoint), sig) {
			return fmt.Errorf("%w: signature mismatch for %s", ErrRelayChallengeSignature, hostEndpoint)
		}
		return nil
	}

	// Unpinned custom Relay: allow unsigned challenges for backward
	// compatibility, but reject partial or corrupted signatures.
	if gotChallengeSig == "" && gotIdentityKey == "" {
		return nil
	}
	if gotChallengeSig == "" || gotIdentityKey == "" {
		return fmt.Errorf("%w: incomplete challenge identity fields", ErrRelayChallengeSignature)
	}
	gotPub, err := parseRelayStaticPublicKey(gotIdentityKey)
	if err != nil {
		return fmt.Errorf("%w: malformed relay identity key: %w", ErrRelayChallengeSignature, err)
	}
	sig, err := base64.RawURLEncoding.DecodeString(gotChallengeSig)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return fmt.Errorf("%w: malformed challenge signature", ErrRelayChallengeSignature)
	}
	if !ed25519.Verify(gotPub, relayChallengeSignatureInput(relayPublic, nonce, hostEndpoint), sig) {
		return fmt.Errorf("%w: self-signed challenge signature invalid", ErrRelayChallengeSignature)
	}
	return nil
}
