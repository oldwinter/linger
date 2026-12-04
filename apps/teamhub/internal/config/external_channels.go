package config

import (
	"encoding/base64"
	"errors"
	"fmt"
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
	// RelayURL is TEAMHUB_CONNECTOR_RELAY_URL: the absolute http(s) origin of
	// the Relay connector-ingress endpoint.
	RelayURL string
	// RelaySecret is TEAMHUB_CONNECTOR_RELAY_SECRET: the 32-byte key (standard
	// base64 in env) matching Relay's RELAY_CONNECTOR_INGRESS_SECRET used to
	// derive this host's stateless bearer token.
	RelaySecret []byte
	// RelayHostID is TEAMHUB_CONNECTOR_RELAY_HOST_ID: optional explicit Relay
	// host identifier matching ^[a-zA-Z0-9_-]{4,128}$. When empty, TeamHub
	// derives a deterministic host ID from its secret seed or signing key.
	RelayHostID string

	relaySecretRaw string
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
}

func validateExternalChannels(cfg *ExternalChannelsConfig) error {
	cfg.RelayURL = strings.TrimSpace(cfg.RelayURL)
	if cfg.RelayURL != "" {
		parsed, err := url.Parse(cfg.RelayURL)
		if err != nil || parsed.Host == "" ||
			(parsed.Scheme != "http" && parsed.Scheme != "https") ||
			parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return fmt.Errorf("TEAMHUB_CONNECTOR_RELAY_URL must be an absolute http or https URL without credentials, query, or fragment: %q", cfg.RelayURL)
		}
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
	return nil
}
