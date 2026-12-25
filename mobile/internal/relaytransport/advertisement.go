package relaytransport

import (
	"net/url"
	"strings"
)

// RetiredOrigin identifies old built-in routes in unlabelled phone caches.
// Never use this to discard an explicitly entered custom node.
func RetiredOrigin(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	switch strings.ToLower(strings.TrimRight(u.Hostname(), ".")) {
	case "relay.heylinger.com", "120.26.232.218":
		return true
	}
	return false
}

// AdvertisedRelays treats a present array as authoritative, including [].
// The singular field is a mirror for older phones, never a fallback for
// a filtered or withdrawn route. Nil means the host sent no update.
func AdvertisedRelays(nodes []RelayEndpoint, legacy string) []RelayEndpoint {
	if nodes == nil {
		if strings.TrimSpace(legacy) == "" {
			return nil
		}
		nodes = []RelayEndpoint{{URL: legacy}}
	}
	out := make([]RelayEndpoint, 0, len(nodes))
	for _, node := range nodes {
		node.URL = strings.TrimRight(strings.TrimSpace(node.URL), "/")
		if node.URL == "" || strings.HasPrefix(node.ID, "relay_official_") {
			continue
		}
		if node.ID == "relay_companion" && !strings.HasPrefix(strings.ToLower(node.URL), "wss://") {
			continue
		}
		if RetiredOrigin(node.URL) && (!strings.HasPrefix(node.ID, "relay_") || node.ID == "relay_companion") {
			continue
		}
		out = append(out, node)
	}
	return out
}

func (w WelcomePayload) RelayURLs() []string {
	nodes := AdvertisedRelays(w.Relays, w.Relay)
	if nodes == nil {
		return nil
	}
	urls := make([]string, 0, len(nodes))
	for _, r := range nodes {
		urls = append(urls, r.URL)
	}
	return urls
}
