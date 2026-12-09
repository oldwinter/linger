package daemon

import (
	"encoding/json"
	"net/netip"
	"net/url"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
)

// gatewayHTTPOrigin derives the Hub's HTTP(S) origin from a non-loopback
// Runner Gateway WebSocket URL (for example Tailscale IPv4/IPv6, MagicDNS
// *.ts.net, `tailscale serve` HTTPS, or LAN). Loopback gateways return "" so
// local same-machine installations keep their direct loopback service ports.
func gatewayHTTPOrigin(controlPlane transport.ControlPlane) string {
	var rawGatewayURL string
	switch gw := controlPlane.(type) {
	case transport.GatewayControlPlane:
		rawGatewayURL = gw.URL
	case *transport.GatewayControlPlane:
		if gw != nil {
			rawGatewayURL = gw.URL
		}
	default:
		return ""
	}
	parsed, err := url.Parse(strings.TrimSpace(rawGatewayURL))
	if err != nil || parsed.Host == "" {
		return ""
	}
	var scheme string
	switch strings.ToLower(parsed.Scheme) {
	case "ws":
		scheme = "http"
	case "wss":
		scheme = "https"
	default:
		return ""
	}
	if isLoopbackHostname(parsed.Hostname()) {
		return ""
	}
	return (&url.URL{Scheme: scheme, Host: parsed.Host}).String()
}

func isLoopbackHostname(host string) bool {
	trimmed := strings.TrimSpace(host)
	trimmed = strings.TrimPrefix(trimmed, "[")
	trimmed = strings.TrimSuffix(trimmed, "]")
	trimmed = strings.TrimSuffix(trimmed, ".")
	lower := strings.ToLower(trimmed)
	if lower == "" {
		return false
	}
	if lower == "localhost" {
		return true
	}
	if addr, err := netip.ParseAddr(lower); err == nil {
		return addr.Unmap().IsLoopback()
	}
	return false
}

// rewriteLoopbackURLToOrigin rewrites a loopback HTTP(S) URL received from an
// older or proxy-unaware Hub to the remote Hub's gateway origin while leaving
// non-loopback URLs untouched.
func rewriteLoopbackURLToOrigin(rawURL, gatewayOrigin string) string {
	if rawURL == "" || gatewayOrigin == "" {
		return rawURL
	}
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Host == "" {
		return rawURL
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return rawURL
	}
	if !isLoopbackHostname(parsed.Hostname()) {
		return rawURL
	}
	target, err := url.Parse(gatewayOrigin)
	if err != nil || target.Host == "" || (target.Scheme != "http" && target.Scheme != "https") {
		return rawURL
	}
	rewritten := *parsed
	rewritten.Scheme = target.Scheme
	rewritten.Host = target.Host
	return rewritten.String()
}

func (d *Daemon) resolveGatewayLoopbackURL(rawURL string) string {
	if d == nil {
		return rawURL
	}
	return rewriteLoopbackURLToOrigin(rawURL, d.gatewayOrigin)
}

func (d *Daemon) rewriteLoopbackMCPRelays(encoded json.RawMessage) json.RawMessage {
	if d == nil || d.gatewayOrigin == "" || len(encoded) == 0 {
		return encoded
	}
	var entries []map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &entries); err != nil || len(entries) == 0 {
		return encoded
	}
	changed := false
	for _, entry := range entries {
		rawRelayURL, ok := entry["relay_url"]
		if !ok {
			continue
		}
		var relayURL string
		if err := json.Unmarshal(rawRelayURL, &relayURL); err != nil {
			continue
		}
		rewritten := d.resolveGatewayLoopbackURL(relayURL)
		if rewritten == relayURL {
			continue
		}
		marshaled, err := json.Marshal(rewritten)
		if err != nil {
			continue
		}
		entry["relay_url"] = marshaled
		changed = true
	}
	if !changed {
		return encoded
	}
	out, err := json.Marshal(entries)
	if err != nil {
		return encoded
	}
	return out
}
