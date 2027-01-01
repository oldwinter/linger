package push

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultAPNsProductionEndpoint is Apple's production HTTP/2 APNs endpoint.
	DefaultAPNsProductionEndpoint = "https://api.push.apple.com"
	// DefaultAPNsSandboxEndpoint is Apple's sandbox HTTP/2 APNs endpoint.
	DefaultAPNsSandboxEndpoint = "https://api.sandbox.push.apple.com"
	// APNsTokenRefreshInterval bounds how long a signed ES256 provider JWT is
	// reused before minting a fresh one. Apple rejects tokens older than 60m
	// and throttles re-issuance more frequent than 20m.
	APNsTokenRefreshInterval = 45 * time.Minute
)

// APNsConfig configures direct HTTP/2 delivery to Apple Push Notification service.
type APNsConfig struct {
	// KeyID is the 10-character Apple Developer APNs Auth Key ID ("kid").
	KeyID string
	// TeamID is the 10-character Apple Developer Team ID ("iss").
	TeamID string
	// BundleID is the iOS app bundle identifier sent as the apns-topic header.
	BundleID string
	// PrivateKeyPEM is the PEM-encoded P-256 ECDSA private key (.p8 contents).
	PrivateKeyPEM []byte
	// Sandbox routes alerts to api.sandbox.push.apple.com when Endpoint is empty.
	Sandbox bool
	// Endpoint overrides the APNs base URL (primarily for tests).
	Endpoint string
	// Client overrides the HTTP/2 client (primarily for tests).
	Client *http.Client
	// Now overrides the clock (primarily for tests).
	Now func() time.Time
}

// APNsBackend delivers content-free alerts directly to Apple Push Notification
// service over HTTP/2 using ES256 JWT authentication.
type APNsBackend struct {
	keyID    string
	teamID   string
	bundleID string
	key      *ecdsa.PrivateKey
	endpoint string
	client   *http.Client
	now      func() time.Time

	tokenMu       sync.Mutex
	cachedToken   string
	tokenIssuedAt time.Time
}

// NewAPNsBackend validates cfg, parses its P-256 private key, and returns a
// ready APNs direct delivery backend.
func NewAPNsBackend(cfg APNsConfig) (*APNsBackend, error) {
	keyID := strings.TrimSpace(cfg.KeyID)
	teamID := strings.TrimSpace(cfg.TeamID)
	bundleID := strings.TrimSpace(cfg.BundleID)
	if keyID == "" || strings.ContainsAny(keyID, "\r\n\x00") {
		return nil, errors.New("apns key ID is required and must not contain control characters")
	}
	if teamID == "" || strings.ContainsAny(teamID, "\r\n\x00") {
		return nil, errors.New("apns team ID is required and must not contain control characters")
	}
	if bundleID == "" || strings.ContainsAny(bundleID, "\r\n\x00") {
		return nil, errors.New("apns bundle ID is required and must not contain control characters")
	}
	key, err := parseAPNsPrivateKey(cfg.PrivateKeyPEM)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if endpoint == "" {
		if cfg.Sandbox {
			endpoint = DefaultAPNsSandboxEndpoint
		} else {
			endpoint = DefaultAPNsProductionEndpoint
		}
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &APNsBackend{
		keyID:    keyID,
		teamID:   teamID,
		bundleID: bundleID,
		key:      key,
		endpoint: endpoint,
		client:   hardenHTTPClient(cfg.Client),
		now:      now,
	}, nil
}

// Deliver sends one content-free alert or Live Activity update directly to APNs
// and reports whether the device token is permanently invalid.
func (b *APNsBackend) Deliver(ctx context.Context, msg Alert) (DeliveryStatus, error) {
	deviceToken := strings.ToLower(strings.TrimSpace(msg.Token))
	if len(deviceToken)%2 != 0 || !apnsHexRE.MatchString(deviceToken) {
		return DeliveryGone, nil
	}
	authJWT, err := b.providerToken()
	if err != nil {
		return DeliveryOK, fmt.Errorf("apns sign token: %w", err)
	}

	var (
		payload    []byte
		topic      = b.bundleID
		pushType   = "alert"
		priority   = "10"
		collapseID string
	)
	if msg.Kind == KindLiveActivity {
		la := msg.LiveActivity
		if la == nil {
			return DeliveryOK, errors.New("apns liveactivity payload is required")
		}
		payload, err = b.marshalLiveActivityPayload(msg, la)
		if err != nil {
			return DeliveryOK, fmt.Errorf("apns marshal liveactivity payload: %w", err)
		}
		topic = b.bundleID + ".push-type.liveactivity"
		pushType = "liveactivity"
		if !liveActivityHighPriority(la) {
			priority = "5"
		}
		hostID := la.Handle.HostID
		if hostID == "" {
			hostID = msg.Data["host_id"]
		}
		collapseID = collapseKey(KindLiveActivity, hostID)
	} else {
		aps := map[string]any{
			"alert": map[string]string{
				"title": msg.Title,
				"body":  msg.Body,
			},
			"sound": "default",
		}
		if threadID := msg.Data["room_id"]; threadID != "" {
			aps["thread-id"] = threadID
		}
		if msg.Level != "" {
			aps["interruption-level"] = msg.Level
		}
		if msg.MutableContent {
			aps["mutable-content"] = 1
		}
		payload, err = json.Marshal(map[string]any{
			"aps":  aps,
			"data": msg.Data,
		})
		if err != nil {
			return DeliveryOK, fmt.Errorf("apns marshal payload: %w", err)
		}
		collapseID = collapseKey(msg.Kind, msg.Data["room_id"])
	}

	reqURL := b.endpoint + "/3/device/" + url.PathEscape(deviceToken)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, reqURL, bytes.NewReader(payload)) //nolint:gosec // G704: operator-configured APNs endpoint with validated hex device token
	if err != nil {
		return DeliveryOK, fmt.Errorf("apns build request: %w", unwrapURLError(err))
	}
	req.Header.Set("Authorization", "bearer "+authJWT)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("apns-topic", topic)
	req.Header.Set("apns-push-type", pushType)
	req.Header.Set("apns-priority", priority)
	if collapseID != "" {
		req.Header.Set("apns-collapse-id", collapseID)
	}

	resp, err := b.client.Do(req) //nolint:gosec // G704: operator-configured APNs endpoint with redirects disabled
	if err != nil {
		return DeliveryOK, fmt.Errorf("apns request failed: %w", unwrapURLError(err))
	}
	defer resp.Body.Close()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxProviderResponseBytes))
	if resp.StatusCode == http.StatusOK {
		return DeliveryOK, nil
	}
	if readErr != nil {
		return DeliveryOK, fmt.Errorf("apns answered %d", resp.StatusCode)
	}

	var apnsErr struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(rawBody, &apnsErr)
	reason := sanitizeReason(apnsErr.Reason)

	switch {
	case resp.StatusCode == http.StatusGone,
		reason == "Unregistered",
		reason == "BadDeviceToken",
		reason == "DeviceTokenNotForTopic":
		return DeliveryGone, nil
	case resp.StatusCode == http.StatusForbidden && reason == "ExpiredProviderToken":
		b.invalidateProviderToken(authJWT)
		return DeliveryOK, fmt.Errorf("apns answered %d: %s", resp.StatusCode, reason)
	case reason != "":
		return DeliveryOK, fmt.Errorf("apns answered %d: %s", resp.StatusCode, reason)
	default:
		return DeliveryOK, fmt.Errorf("apns answered %d", resp.StatusCode)
	}
}

func (b *APNsBackend) marshalLiveActivityPayload(msg Alert, la *LiveActivity) ([]byte, error) {
	ts := la.Timestamp
	if ts <= 0 {
		ts = b.now().Unix()
	}
	cs := la.ContentState
	if cs.State == "" {
		cs.State = "idle"
	}
	if cs.RiskTier == "" {
		cs.RiskTier = "none"
	}
	aps := map[string]any{
		"timestamp":     ts,
		"event":         la.Event,
		"content-state": cs,
	}
	if la.Event == LiveActivityEventStart {
		attrType := la.AttributesType
		if attrType == "" {
			attrType = DefaultLiveActivityAttributesType
		}
		aps["attributes-type"] = attrType
		attrs := map[string]string{
			"host_id": la.Handle.HostID,
		}
		if la.HostName != "" {
			attrs["host_name"] = la.HostName
		}
		aps["attributes"] = attrs

		title := msg.Title
		body := msg.Body
		if title == "" {
			title = alertTitle
		}
		if body == "" {
			body = liveActivityStartAlertBody("en")
		}
		aps["alert"] = map[string]string{
			"title": title,
			"body":  body,
		}
	}
	if la.Event == LiveActivityEventEnd && la.DismissalDate > 0 {
		aps["dismissal-date"] = la.DismissalDate
	}
	return json.Marshal(map[string]any{
		"aps": aps,
	})
}

func (b *APNsBackend) providerToken() (string, error) {
	now := b.now().UTC()
	b.tokenMu.Lock()
	defer b.tokenMu.Unlock()
	if b.cachedToken != "" && !now.Before(b.tokenIssuedAt) && now.Sub(b.tokenIssuedAt) < APNsTokenRefreshInterval {
		return b.cachedToken, nil
	}
	tok, err := signAPNsJWT(b.key, b.keyID, b.teamID, now)
	if err != nil {
		return "", err
	}
	b.cachedToken = tok
	b.tokenIssuedAt = now
	return tok, nil
}

func (b *APNsBackend) invalidateProviderToken(used string) {
	b.tokenMu.Lock()
	if b.cachedToken == used {
		b.cachedToken = ""
		b.tokenIssuedAt = time.Time{}
	}
	b.tokenMu.Unlock()
}

func parseAPNsPrivateKey(pemBytes []byte) (*ecdsa.PrivateKey, error) {
	if len(bytes.TrimSpace(pemBytes)) == 0 {
		return nil, errors.New("apns private key is required")
	}
	rest := pemBytes
	foundPEM := false
	var lastErr error
	for blocks := 0; len(bytes.TrimSpace(rest)) > 0 && blocks < 16; blocks++ {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		foundPEM = true
		var parsed any
		var err error
		parsed, err = x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			ecKey, ecErr := x509.ParseECPrivateKey(block.Bytes)
			if ecErr != nil {
				lastErr = errors.New("apns private key could not be parsed as PKCS#8 or EC private key")
				continue
			}
			parsed = ecKey
		}
		ecKey, ok := parsed.(*ecdsa.PrivateKey)
		if !ok {
			return nil, errors.New("apns private key must be an ECDSA key")
		}
		if ecKey.Curve != elliptic.P256() {
			return nil, errors.New("apns private key must use the P-256 curve")
		}
		return ecKey, nil
	}
	if !foundPEM {
		return nil, errors.New("apns private key must be PEM encoded")
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errors.New("apns private key could not be parsed as PKCS#8 or EC private key")
}

// signAPNsJWT produces a compact RFC 7515 ES256 JWS accepted by Apple APNs.
func signAPNsJWT(key *ecdsa.PrivateKey, keyID, teamID string, issuedAt time.Time) (string, error) {
	headerJSON, err := json.Marshal(struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}{Alg: "ES256", Kid: keyID})
	if err != nil {
		return "", err
	}
	claimsJSON, err := json.Marshal(struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
	}{Iss: teamID, Iat: issuedAt.Unix()})
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." +
		base64.RawURLEncoding.EncodeToString(claimsJSON)

	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", err
	}
	// RFC 7518 Section 3.4: ES256 signature is the 64-byte raw concatenation R || S.
	var sig [64]byte
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig[:]), nil
}
