package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// LiveActivityTokenKindPushToStart registers an iOS push-to-start token or Android progress fallback grant.
	LiveActivityTokenKindPushToStart = "push_to_start"
	// LiveActivityTokenKindActivityUpdate registers an iOS per-activity update token grant.
	LiveActivityTokenKindActivityUpdate = "activity_update"

	// QuickAskSourceActionButton identifies Action Button / Lock-Screen Intercom prompts.
	QuickAskSourceActionButton = "action_button"
	// QuickAskSourceDesktopHUD identifies Desktop HUD quick-ask prompts.
	QuickAskSourceDesktopHUD = "desktop_hud"
	// QuickAskSourceMobile identifies in-app mobile Quick-Talk prompts.
	QuickAskSourceMobile = "mobile"

	// QuickAskStatusAnswered indicates Another Me answered synchronously within timeout_ms.
	QuickAskStatusAnswered = "answered"
	// QuickAskStatusQueued indicates execution continues asynchronously on the Mac host.
	QuickAskStatusQueued = "queued"

	// DefaultQuickAskTimeoutMs is the default synchronous wait budget for Quick-Talk.
	DefaultQuickAskTimeoutMs = 20000
	minQuickAskTimeoutMs     = 1000
	maxQuickAskTimeoutMs     = 60000
)

// PhoneLiveActivityGrantRequest mirrors PUT /v0/me/phone/live-activity-grant.
type PhoneLiveActivityGrantRequest struct {
	TokenKind      string `json:"token_kind"`
	Grant          string `json:"grant"`
	ActivityID     string `json:"activity_id,omitempty"`
	HandoffEnabled *bool  `json:"handoff_enabled,omitempty"`
}

// TenantQuickAskRequest mirrors POST /v0/tenants/{tenantId}/quick-ask.
type TenantQuickAskRequest struct {
	Utterance      string `json:"utterance"`
	Source         string `json:"source,omitempty"`
	IncludeAudio   bool   `json:"include_audio"`
	TimeoutMs      int    `json:"timeout_ms,omitempty"`
	IdempotencyKey string `json:"-"`
}

// TenantQuickAskResponse mirrors POST /v0/tenants/{tenantId}/quick-ask response.
type TenantQuickAskResponse struct {
	Status                string `json:"status"`
	RoomID                string `json:"room_id"`
	MessageID             string `json:"message_id"`
	RunID                 string `json:"run_id,omitempty"`
	ReplyText             string `json:"reply_text,omitempty"`
	ReplyAudioBase64      string `json:"reply_audio_base64,omitempty"`
	ContentType           string `json:"content_type,omitempty"`
	FriendlyStatusMessage string `json:"friendly_status_message,omitempty"`
}

// NormalizeQuickAskSource maps raw source tags onto a contract-valid QuickAskSource.
func NormalizeQuickAskSource(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case QuickAskSourceActionButton:
		return QuickAskSourceActionButton
	case QuickAskSourceDesktopHUD:
		return QuickAskSourceDesktopHUD
	default:
		return QuickAskSourceMobile
	}
}

func isValidLiveActivityTokenKind(kind string) bool {
	return kind == LiveActivityTokenKindPushToStart || kind == LiveActivityTokenKindActivityUpdate
}

// RequestLiveActivityGrant exchanges an iOS Live Activity token (`apns-la:<hex>`,
// platform `ios_liveactivity`) or Android FCM token (`fcm:<token>`, platform `android`)
// with the Relay Push Service (`POST /v1/push/grants`) for a sealed grant.
func RequestLiveActivityGrant(
	ctx context.Context,
	httpClient *http.Client,
	serviceURL, token, platform, hostID, language string,
) (PushGrantResponse, error) {
	base := strings.TrimRight(strings.TrimSpace(serviceURL), "/")
	if base == "" {
		base = DefaultPushServiceURL
	}
	allowLoopbackHTTP := httpClient != nil && isLoopbackServiceURL(base)
	if err := validateEndpointPolicy(base, allowLoopbackHTTP); err != nil {
		return PushGrantResponse{}, err
	}
	tok := strings.TrimSpace(token)
	if tok == "" {
		return PushGrantResponse{}, errors.New("api: live activity push token is required")
	}
	host := strings.TrimSpace(hostID)
	if host == "" {
		return PushGrantResponse{}, errors.New("api: host ID is required for live activity grant")
	}

	plat := strings.ToLower(strings.TrimSpace(platform))
	lowTok := strings.ToLower(tok)
	switch {
	case strings.HasPrefix(lowTok, "apns-la:"):
		if plat == "" {
			plat = "ios_liveactivity"
		}
		switch plat {
		case "ios_liveactivity", "apns_liveactivity", "liveactivity", "ios", "apns":
		default:
			return PushGrantResponse{}, errors.New("api: incompatible platform for apns-la live activity token")
		}
	case strings.HasPrefix(lowTok, "fcm:"):
		if plat == "" {
			plat = "android"
		}
		if plat != "android" && plat != "fcm" {
			return PushGrantResponse{}, errors.New("api: incompatible platform for fcm live activity token")
		}
	default:
		if plat != "ios_liveactivity" && plat != "apns_liveactivity" && plat != "liveactivity" && plat != "android" && plat != "fcm" {
			return PushGrantResponse{}, errors.New("api: live activity grant requires apns-la: or fcm: token")
		}
	}

	body := map[string]string{
		"token":    tok,
		"platform": plat,
		"host_id":  host,
		"language": strings.TrimSpace(language),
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
		return PushGrantResponse{}, fmt.Errorf("api: decode live activity grant response: %w", err)
	}
	if strings.TrimSpace(out.Grant) == "" {
		return PushGrantResponse{}, errors.New("api: push service returned empty live activity grant")
	}
	return out, nil
}

// PutPhoneLiveActivityGrant registers a sealed Live Activity push-to-start,
// activity-update, or Android progress fallback grant via PUT /v0/me/phone/live-activity-grant.
func (c *Client) PutPhoneLiveActivityGrant(ctx context.Context, req PhoneLiveActivityGrantRequest) error {
	req.TokenKind = strings.TrimSpace(req.TokenKind)
	req.Grant = strings.TrimSpace(req.Grant)
	req.ActivityID = strings.TrimSpace(req.ActivityID)
	if !isValidLiveActivityTokenKind(req.TokenKind) {
		return fmt.Errorf("api: invalid live activity token_kind %q", req.TokenKind)
	}
	if req.Grant == "" {
		return errors.New("api: live activity grant is required")
	}
	return c.DoJSON(ctx, http.MethodPut, "/v0/me/phone/live-activity-grant", req, nil)
}

// DeletePhoneLiveActivityGrant clears either one token_kind grant or all Live
// Activity grants (when tokenKind is empty) via DELETE /v0/me/phone/live-activity-grant.
func (c *Client) DeletePhoneLiveActivityGrant(ctx context.Context, tokenKind string) error {
	kind := strings.TrimSpace(tokenKind)
	path := "/v0/me/phone/live-activity-grant"
	if kind != "" {
		if !isValidLiveActivityTokenKind(kind) {
			return fmt.Errorf("api: invalid live activity token_kind %q", kind)
		}
		q := url.Values{}
		q.Set("token_kind", kind)
		path += BuildQuery(q)
	}
	return c.DoJSON(ctx, http.MethodDelete, path, nil, nil)
}

// SubmitQuickAsk sends a low-latency Quick-Ask utterance to Another Me via
// POST /v0/tenants/{tenantId}/quick-ask.
func (c *Client) SubmitQuickAsk(ctx context.Context, tenantID string, req TenantQuickAskRequest) (TenantQuickAskResponse, error) {
	var out TenantQuickAskResponse
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" {
		return out, errors.New("api: tenantID is required")
	}
	req.Utterance = strings.TrimSpace(req.Utterance)
	if req.Utterance == "" {
		return out, errors.New("api: quick-ask utterance is required")
	}
	req.Source = NormalizeQuickAskSource(req.Source)
	if req.TimeoutMs < 0 {
		req.TimeoutMs = 0
	} else if req.TimeoutMs > 0 {
		if req.TimeoutMs < minQuickAskTimeoutMs {
			req.TimeoutMs = minQuickAskTimeoutMs
		} else if req.TimeoutMs > maxQuickAskTimeoutMs {
			req.TimeoutMs = maxQuickAskTimeoutMs
		}
	}
	path := fmt.Sprintf("/v0/tenants/%s/quick-ask", url.PathEscape(tenantID))
	var headers map[string]string
	if ikey := strings.TrimSpace(req.IdempotencyKey); ikey != "" {
		headers = map[string]string{"Idempotency-Key": ikey}
	}
	err := c.DoJSONWithHeaders(ctx, http.MethodPost, path, req, headers, &out)
	return out, err
}
