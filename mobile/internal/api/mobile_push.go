package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// DefaultPushServiceURL matches TeamHub's default TEAMHUB_MOBILE_PUSH_SERVICE_URL.
const DefaultPushServiceURL = "https://relay.heylinger.com"

// PushGrantResponse is returned by the Relay Push Service (`POST /v1/push/grants`).
type PushGrantResponse struct {
	Grant     string `json:"grant"`
	ExpiresAt string `json:"expires_at"`
}

// PushPreferences mirrors TeamHub's PUT /v0/me/phone/push-preferences payload.
type PushPreferences struct {
	Replies    bool `json:"replies"`
	Decisions  bool `json:"decisions"`
	WhenActive bool `json:"when_active"`
}

// ValidatePushServiceURL validates a Push Service base URL against the endpoint
// security policy. Empty input is allowed (meaning DefaultPushServiceURL).
// Plain HTTP is rejected unless allowLoopbackHTTP is true and the host is loopback.
func ValidatePushServiceURL(rawURL string, allowLoopbackHTTP bool) error {
	if err := checkURLControlChars(rawURL, false); err != nil {
		return err
	}
	base := strings.TrimRight(strings.Trim(rawURL, " "), "/")
	if base == "" {
		return nil
	}
	return validateEndpointPolicy(base, allowLoopbackHTTP && isLoopbackServiceURL(base))
}

func postPushGrant(ctx context.Context, httpClient *http.Client, serviceURL string, body map[string]string) (PushGrantResponse, error) {
	if err := ValidatePushServiceURL(serviceURL, httpClient != nil); err != nil {
		return PushGrantResponse{}, err
	}
	base := strings.TrimRight(strings.Trim(serviceURL, " "), "/")
	if base == "" {
		base = DefaultPushServiceURL
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return PushGrantResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v1/push/grants", bytes.NewReader(payload))
	if err != nil {
		return PushGrantResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", UserAgent)

	client := &http.Client{
		Timeout:       15 * time.Second,
		CheckRedirect: disallowRedirects,
	}
	if httpClient != nil {
		cloned := *httpClient
		if cloned.Timeout <= 0 {
			cloned.Timeout = 15 * time.Second
		}
		cloned.CheckRedirect = disallowRedirects
		client = &cloned
	}
	resp, err := client.Do(req)
	if err != nil {
		return PushGrantResponse{}, err
	}
	defer resp.Body.Close()

	const maxPushGrantBytes int64 = 64 * 1024
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxPushGrantBytes+1))
	if err != nil {
		return PushGrantResponse{}, err
	}
	if int64(len(raw)) > maxPushGrantBytes {
		return PushGrantResponse{}, errors.New("api: push grant response exceeds safety limit")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return PushGrantResponse{}, parseAPIError(resp.StatusCode, raw)
	}
	var out PushGrantResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return PushGrantResponse{}, fmt.Errorf("api: decode push grant response: %w", err)
	}
	if strings.TrimSpace(out.Grant) == "" {
		return PushGrantResponse{}, errors.New("api: push service returned empty grant")
	}
	return out, nil
}

// RequestPushGrant exchanges a device push token (ExpoPushToken[...]) and
// 32-char lowercase hex hostID with the Push Service for a sealed push grant.
func RequestPushGrant(ctx context.Context, httpClient *http.Client, serviceURL, expoToken, hostID, language string) (PushGrantResponse, error) {
	if err := ValidatePushServiceURL(serviceURL, httpClient != nil); err != nil {
		return PushGrantResponse{}, err
	}
	if strings.TrimSpace(expoToken) == "" {
		return PushGrantResponse{}, errors.New("api: push token is required")
	}
	if strings.TrimSpace(hostID) == "" {
		return PushGrantResponse{}, errors.New("api: host ID is required for push grant")
	}
	return postPushGrant(ctx, httpClient, serviceURL, map[string]string{
		"expo_token": strings.TrimSpace(expoToken),
		"host_id":    strings.TrimSpace(hostID),
		"language":   strings.TrimSpace(language),
	})
}

// RequestDirectPushGrant exchanges a native canonical APNs (`apns:<hex>`) or
// FCM (`fcm:<token>`) device push token and hostID with the Push Service for a
// sealed push grant while enforcing HTTPS, no redirects, and bounded reads.
func RequestDirectPushGrant(ctx context.Context, httpClient *http.Client, serviceURL, canonicalToken, platform, hostID, language string) (PushGrantResponse, error) {
	if err := ValidatePushServiceURL(serviceURL, httpClient != nil); err != nil {
		return PushGrantResponse{}, err
	}
	tok := strings.TrimSpace(canonicalToken)
	plat := strings.TrimSpace(platform)
	if tok == "" || plat == "" {
		return PushGrantResponse{}, errors.New("api: canonical push token and platform are required")
	}
	if strings.TrimSpace(hostID) == "" {
		return PushGrantResponse{}, errors.New("api: host ID is required for push grant")
	}
	return postPushGrant(ctx, httpClient, serviceURL, map[string]string{
		"token":    tok,
		"platform": plat,
		"host_id":  strings.TrimSpace(hostID),
		"language": strings.TrimSpace(language),
	})
}

func isLoopbackServiceURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// PutPhonePushGrant registers a sealed Push Service grant with TeamHub
// (`PUT /v0/me/phone/push-grant`).
func (c *Client) PutPhonePushGrant(ctx context.Context, grant, serviceURL string) error {
	body := map[string]string{
		"grant":       strings.TrimSpace(grant),
		"service_url": strings.TrimRight(strings.TrimSpace(serviceURL), "/"),
	}
	return c.DoJSON(ctx, http.MethodPut, "/v0/me/phone/push-grant", body, nil)
}

// DeletePhonePushGrant revokes this phone's active push grant on TeamHub
// (`DELETE /v0/me/phone/push-grant`).
func (c *Client) DeletePhonePushGrant(ctx context.Context) error {
	return c.DoJSON(ctx, http.MethodDelete, "/v0/me/phone/push-grant", nil, nil)
}

// PutPhonePushPreferences updates per-phone push notification switches on
// TeamHub (`PUT /v0/me/phone/push-preferences`).
func (c *Client) PutPhonePushPreferences(ctx context.Context, prefs PushPreferences) error {
	return c.DoJSON(ctx, http.MethodPut, "/v0/me/phone/push-preferences", prefs, nil)
}
