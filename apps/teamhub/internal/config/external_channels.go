package config

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"
)

var connectorRelayHostIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{4,128}$`)

// ExternalChannelsConfig configures TeamHub's optional persistent outbound
// tunnel to a Relay connector-ingress node for Slack, GitHub, and Linear
// webhooks. When either RelayURL or RelaySecret is unset, the outbound tunnel
// stays inactive with zero overhead or error noise.
type ExternalChannelsConfig struct {
	// RelayURL is TEAMHUB_CONNECTOR_RELAY_URL: the absolute https origin of
	// the Relay connector-ingress endpoint (http is permitted only for
	// loopback hosts localhost, 127.0.0.1, and ::1).
	RelayURL string
	// RelaySecret is TEAMHUB_CONNECTOR_RELAY_SECRET: the 32-byte key (standard
	// base64 in env) matching Relay's RELAY_CONNECTOR_INGRESS_SECRET used to
	// derive this host's stateless bearer token.
	RelaySecret []byte
	// RelayHostID is TEAMHUB_CONNECTOR_RELAY_HOST_ID: optional explicit Relay
	// host identifier matching ^[a-zA-Z0-9_-]{4,128}$. When empty, TeamHub
	// derives a deterministic host ID from its secret seed or signing key.
	RelayHostID string
	// RelaySPKIPins is TEAMHUB_CONNECTOR_RELAY_SPKI_PINS: optional comma-separated
	// SHA-256 SubjectPublicKeyInfo pins (unpadded base64url, standard base64,
	// or hex) enforced on the connector tunnel's TLS connections.
	RelaySPKIPins []string

	relaySecretRaw   string
	relaySPKIPinsRaw string
}

// TunnelEnabled reports whether both the Relay URL and shared ingress secret
// are configured so the persistent outbound connector tunnel should start.
func (c ExternalChannelsConfig) TunnelEnabled() bool {
	return strings.TrimSpace(c.RelayURL) != "" && len(c.RelaySecret) >= 16
}

func applyExternalChannelsEnvironment(target *ExternalChannelsConfig) {
	setNonemptyEnvironment(&target.RelayURL, "TEAMHUB_CONNECTOR_RELAY_URL")
	setNonemptyEnvironment(&target.relaySecretRaw, "TEAMHUB_CONNECTOR_RELAY_SECRET")
	setNonemptyEnvironment(&target.RelayHostID, "TEAMHUB_CONNECTOR_RELAY_HOST_ID")
	setNonemptyEnvironment(&target.relaySPKIPinsRaw, "TEAMHUB_CONNECTOR_RELAY_SPKI_PINS")
}

func validateExternalChannels(cfg *ExternalChannelsConfig) error {
	cfg.RelayURL = strings.TrimSpace(cfg.RelayURL)
	var parsedURL *url.URL
	if cfg.RelayURL != "" {
		parsed, err := url.Parse(cfg.RelayURL)
		if err != nil || parsed.Host == "" || parsed.Hostname() == "" ||
			(parsed.Scheme != "http" && parsed.Scheme != "https") ||
			parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return fmt.Errorf("TEAMHUB_CONNECTOR_RELAY_URL must be an absolute http or https URL without credentials, query, or fragment: %q", cfg.RelayURL)
		}
		if parsed.Scheme == "http" && !isLoopbackConnectorHost(parsed.Hostname()) {
			return fmt.Errorf("TEAMHUB_CONNECTOR_RELAY_URL must use https for non-loopback hosts: %q", cfg.RelayURL)
		}
		parsedURL = parsed
		cfg.RelayURL = strings.TrimRight(cfg.RelayURL, "/")
	}
	if raw := strings.TrimSpace(cfg.relaySecretRaw); raw != "" {
		decoded, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(decoded) != 32 {
			return errors.New("TEAMHUB_CONNECTOR_RELAY_SECRET must be 32 bytes in standard base64")
		}
		cfg.RelaySecret = decoded
	}
	cfg.RelayHostID = strings.TrimSpace(cfg.RelayHostID)
	if cfg.RelayHostID != "" && !connectorRelayHostIDPattern.MatchString(cfg.RelayHostID) {
		return errors.New("TEAMHUB_CONNECTOR_RELAY_HOST_ID must match ^[a-zA-Z0-9_-]{4,128}$")
	}
	if raw := strings.TrimSpace(cfg.relaySPKIPinsRaw); raw != "" {
		parts := strings.Split(raw, ",")
		pins := make([]string, 0, len(parts))
		for _, part := range parts {
			canonical, err := normalizeConnectorSPKIPin(part)
			if err != nil {
				return fmt.Errorf("TEAMHUB_CONNECTOR_RELAY_SPKI_PINS: %w", err)
			}
			pins = append(pins, canonical)
		}
		cfg.RelaySPKIPins = pins
	} else if len(cfg.RelaySPKIPins) > 0 {
		pins := make([]string, 0, len(cfg.RelaySPKIPins))
		for _, pin := range cfg.RelaySPKIPins {
			canonical, err := normalizeConnectorSPKIPin(pin)
			if err != nil {
				return fmt.Errorf("TEAMHUB_CONNECTOR_RELAY_SPKI_PINS: %w", err)
			}
			pins = append(pins, canonical)
		}
		cfg.RelaySPKIPins = pins
	}
	if len(cfg.RelaySPKIPins) > 0 && parsedURL != nil && parsedURL.Scheme != "https" {
		return fmt.Errorf("TEAMHUB_CONNECTOR_RELAY_URL must use https when TEAMHUB_CONNECTOR_RELAY_SPKI_PINS is set: %q", cfg.RelayURL)
	}
	return nil
}

func isLoopbackConnectorHost(host string) bool {
	host = strings.TrimSpace(host)
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func stripConnectorSPKIPinPrefix(trimmed string) string {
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

func normalizeConnectorSPKIPin(raw string) (string, error) {
	trimmed := stripConnectorSPKIPinPrefix(strings.TrimSpace(raw))
	if trimmed == "" {
		return "", errors.New("SPKI pin must not be empty")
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
		return "", fmt.Errorf("invalid SPKI SHA-256 pin length %d", len(trimmed))
	}
	if err != nil || len(digest) != sha256.Size {
		return "", errors.New("invalid SPKI SHA-256 pin encoding")
	}
	return base64.RawURLEncoding.EncodeToString(digest), nil
}
