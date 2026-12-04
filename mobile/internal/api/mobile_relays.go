package api

import (
	"context"
	"net/http"
	"strings"
)

// MobileRelayNode describes one Relay node registered with TeamHub.
type MobileRelayNode struct {
	ID        string `json:"id"`
	URL       string `json:"url"`
	Label     string `json:"label"`
	Enabled   bool   `json:"enabled"`
	Connected bool   `json:"connected"`
	Default   bool   `json:"default,omitempty"`
	Custom    bool   `json:"custom,omitempty"`
}

// MobileRelayListResponse wraps TeamHub's GET /v0/mobile/relays response.
type MobileRelayListResponse struct {
	Items []MobileRelayNode `json:"items"`
}

// ListMobileRelays returns the Relay nodes configured on the connected computer.
func (c *Client) ListMobileRelays(ctx context.Context) ([]MobileRelayNode, error) {
	var resp MobileRelayListResponse
	if err := c.DoJSON(ctx, http.MethodGet, "/v0/mobile/relays", nil, &resp); err != nil {
		return nil, err
	}
	return resp.Items, nil
}

// CreateMobileRelay registers a custom Relay node URL with the connected computer.
func (c *Client) CreateMobileRelay(ctx context.Context, relayURL, label string) (MobileRelayNode, error) {
	body := map[string]string{
		"url":   strings.TrimRight(strings.TrimSpace(relayURL), "/"),
		"label": strings.TrimSpace(label),
	}
	var out MobileRelayNode
	if err := c.DoJSON(ctx, http.MethodPost, "/v0/mobile/relays", body, &out); err != nil {
		return MobileRelayNode{}, err
	}
	return out, nil
}
