package config

import (
	"encoding/base64"
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// CompanionConfig configures the optional LingerX Companion engine (E2EE sync,
// zero-config Relay, hosted Public Gardens, and offline entitlement checks).
// Endpoint defaults to empty so deployments remain strictly local-only (LAN and
// Tailscale) unless the operator or Human explicitly opts in.
type CompanionConfig struct {
	// Endpoint is TEAMHUB_COMPANION_ENDPOINT: an optional absolute http(s)
	// origin for a self-hosted or official Companion Cloud deployment.
	Endpoint string
	// AirGapped is TEAMHUB_COMPANION_AIR_GAPPED: when true, hard-blocks all
	// outbound Companion and Relay traffic with zero bytes egress.
	AirGapped bool
	// EntitlementPublicKey is TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY: an
	// optional Ed25519 public key (32 bytes encoded in base64 or base64url,
	// optionally prefixed with "<kid>:") trusted for self-hosted LGRENT1
	// entitlement tokens.
	EntitlementPublicKey string
}

// applyCompanion reads TEAMHUB_COMPANION_ENDPOINT, TEAMHUB_COMPANION_AIR_GAPPED,
// and TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY.
func applyCompanion(cfg *Config) error {
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_COMPANION_ENDPOINT")); value != "" {
		cfg.Companion.Endpoint = value
	}
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_COMPANION_AIR_GAPPED")); value != "" {
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return errors.New("TEAMHUB_COMPANION_AIR_GAPPED must be true or false")
		}
		cfg.Companion.AirGapped = enabled
	}
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY")); value != "" {
		cfg.Companion.EntitlementPublicKey = value
	}
	return nil
}

// NormalizeCompanionEndpoint validates and trims a Companion Cloud HTTP(S)
// origin URL, rejecting credentials, query strings, fragments, non-public
// hosts, loopback, RFC1918/CGNAT, and cloud IMDS endpoints.
func NormalizeCompanionEndpoint(raw string) (string, error) {
	return NormalizeCompanionEndpointWithPolicy(raw, netaddr.PolicyPublicOnly)
}

// NormalizeCompanionEndpointWithPolicy validates and trims a Companion Cloud
// HTTP(S) origin URL under the provided SSRF dial policy. Production callers
// use NormalizeCompanionEndpoint (netaddr.PolicyPublicOnly).
func NormalizeCompanionEndpointWithPolicy(raw string, policy netaddr.DialPolicy) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", errors.New("TEAMHUB_COMPANION_ENDPOINT must be an absolute http or https URL without credentials, query, or fragment")
	}
	host := parsed.Hostname()
	switch policy {
	case netaddr.PolicyPublicOnly:
		if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
			return "", errors.New("TEAMHUB_COMPANION_ENDPOINT must target a public host")
		}
	default:
		if err := netaddr.ValidateHostSyntax(host); err != nil {
			return "", errors.New("TEAMHUB_COMPANION_ENDPOINT host is not allowed")
		}
	}
	return strings.TrimRight(parsed.String(), "/"), nil
}

// validateCompanion checks and normalizes CompanionConfig fields.
func validateCompanion(cfg *CompanionConfig) error {
	normalized, err := NormalizeCompanionEndpoint(cfg.Endpoint)
	if err != nil {
		return err
	}
	cfg.Endpoint = normalized
	cfg.EntitlementPublicKey = strings.TrimSpace(cfg.EntitlementPublicKey)
	if cfg.EntitlementPublicKey != "" {
		if err := validateEd25519PublicKeyConfig(cfg.EntitlementPublicKey); err != nil {
			return errors.New("TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY must be a 32-byte base64/base64url Ed25519 public key (or kid:key)")
		}
	}
	return nil
}

func validateEd25519PublicKeyConfig(raw string) error {
	keyPart := raw
	if kid, rest, hasPrefix := strings.Cut(raw, ":"); hasPrefix {
		if strings.TrimSpace(kid) == "" {
			return errors.New("empty key id")
		}
		keyPart = strings.TrimSpace(rest)
	}
	for _, enc := range []*base64.Encoding{
		base64.RawURLEncoding,
		base64.URLEncoding,
		base64.StdEncoding,
		base64.RawStdEncoding,
	} {
		decoded, err := enc.DecodeString(keyPart)
		if err == nil && len(decoded) == 32 {
			return nil
		}
	}
	return errors.New("invalid ed25519 public key encoding")
}
