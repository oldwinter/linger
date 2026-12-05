package push

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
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
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultFCMEndpoint is Google's Firebase Cloud Messaging HTTP v1 base URL.
	DefaultFCMEndpoint = "https://fcm.googleapis.com"
	// DefaultFCMTokenURL is Google's OAuth2 token endpoint for service account assertions.
	DefaultFCMTokenURL = "https://oauth2.googleapis.com/token" //nolint:gosec // G101: public Google OAuth2 endpoint URL, not a credential

	fcmMessagingScope     = "https://www.googleapis.com/auth/firebase.messaging"
	fcmJWTBearerGrant     = "urn:ietf:params:oauth:grant-type:jwt-bearer" //nolint:gosec // G101: RFC 7523 OAuth2 grant type URN, not a credential
	fcmAssertionLifetime  = time.Hour
	fcmTokenEarlyRefresh  = 5 * time.Minute
	fcmMaxTokenTTLSeconds = int64(24 * 60 * 60)
	fcmMinRSAKeyBits      = 2048
)

// FCMConfig configures direct delivery to Firebase Cloud Messaging HTTP v1
// using a Google Service Account RSA private key.
type FCMConfig struct {
	// ProjectID is the Firebase / Google Cloud project identifier.
	ProjectID string
	// ClientEmail is the Google Service Account email ("iss").
	ClientEmail string
	// PrivateKeyPEM is the PEM-encoded RSA private key from the Service Account JSON.
	PrivateKeyPEM []byte
	// Endpoint overrides the FCM HTTP v1 base URL (default: https://fcm.googleapis.com).
	Endpoint string
	// TokenURL overrides the Google OAuth2 token endpoint (default: https://oauth2.googleapis.com/token).
	TokenURL string
	// Client overrides the HTTP client (primarily for tests).
	Client *http.Client
	// Now overrides the clock (primarily for tests).
	Now func() time.Time
}

type oauthTokenFlight struct {
	done  chan struct{}
	token string
	err   error
}

// FCMBackend delivers content-free alerts directly to Firebase Cloud Messaging
// HTTP v1 using Google Service Account RS256 OAuth2 token exchange.
type FCMBackend struct {
	projectID   string
	clientEmail string
	key         *rsa.PrivateKey
	endpoint    string
	tokenURL    string
	client      *http.Client
	now         func() time.Time

	tokenMu        sync.Mutex
	cachedAccess   string
	tokenIssuedAt  time.Time
	tokenRefreshAt time.Time
	inflight       *oauthTokenFlight
}

// NewFCMBackend validates cfg, parses its RSA service-account key, and returns
// a ready FCM HTTP v1 direct delivery backend.
func NewFCMBackend(cfg FCMConfig) (*FCMBackend, error) {
	projectID := strings.TrimSpace(cfg.ProjectID)
	clientEmail := strings.TrimSpace(cfg.ClientEmail)
	if projectID == "" || projectID == "." || projectID == ".." ||
		strings.ContainsAny(projectID, "/\\?#%\r\n\x00") {
		return nil, errors.New("fcm project ID is required and must be a valid path segment")
	}
	if clientEmail == "" || strings.ContainsAny(clientEmail, "\r\n\x00") {
		return nil, errors.New("fcm client email is required and must not contain control characters")
	}
	key, err := parseFCMPrivateKey(cfg.PrivateKeyPEM)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if endpoint == "" {
		endpoint = DefaultFCMEndpoint
	}
	tokenURL := strings.TrimSpace(cfg.TokenURL)
	if tokenURL == "" {
		tokenURL = DefaultFCMTokenURL
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &FCMBackend{
		projectID:   projectID,
		clientEmail: clientEmail,
		key:         key,
		endpoint:    endpoint,
		tokenURL:    tokenURL,
		client:      hardenHTTPClient(cfg.Client),
		now:         now,
	}, nil
}

// Deliver sends one content-free alert or data-only Live Activity fallback
// through FCM HTTP v1 and reports whether the registration token is permanently invalid.
func (b *FCMBackend) Deliver(ctx context.Context, msg Alert) (DeliveryStatus, error) {
	regToken := strings.TrimSpace(msg.Token)
	if !isValidFCMToken(regToken) {
		return DeliveryGone, nil
	}
	accessToken, err := b.oauthAccessToken(ctx)
	if err != nil {
		return DeliveryOK, err
	}

	var payload []byte
	if msg.Kind == KindLiveActivity {
		la := msg.LiveActivity
		if la == nil {
			return DeliveryOK, errors.New("fcm liveactivity payload is required")
		}
		payload, err = b.marshalLiveActivityPayload(regToken, msg, la)
		if err != nil {
			return DeliveryOK, fmt.Errorf("fcm marshal liveactivity payload: %w", err)
		}
	} else {
		collapse := collapseKey(msg.Kind, msg.Data["room_id"])
		notifPriority := "PRIORITY_DEFAULT"
		if msg.Level == "time-sensitive" {
			notifPriority = "PRIORITY_HIGH"
		}
		androidNotif := map[string]any{
			"sound":                 "default",
			"channel_id":            fcmChannelID(msg.Kind),
			"notification_priority": notifPriority,
		}
		if collapse != "" {
			androidNotif["tag"] = collapse
		}
		androidCfg := map[string]any{
			"priority":     "HIGH",
			"notification": androidNotif,
		}
		if collapse != "" {
			androidCfg["collapse_key"] = collapse
		}
		payload, err = json.Marshal(map[string]any{
			"message": map[string]any{
				"token": regToken,
				"notification": map[string]string{
					"title": msg.Title,
					"body":  msg.Body,
				},
				"data":    msg.Data,
				"android": androidCfg,
			},
		})
		if err != nil {
			return DeliveryOK, fmt.Errorf("fcm marshal payload: %w", err)
		}
	}

	reqURL := b.endpoint + "/v1/projects/" + url.PathEscape(b.projectID) + "/messages:send"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, reqURL, bytes.NewReader(payload)) //nolint:gosec // G704: operator-configured FCM HTTP v1 endpoint
	if err != nil {
		return DeliveryOK, fmt.Errorf("fcm build request: %w", unwrapURLError(err))
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := b.client.Do(req) //nolint:gosec // G704: operator-configured FCM HTTP v1 endpoint with redirects disabled
	if err != nil {
		return DeliveryOK, fmt.Errorf("fcm request failed: %w", unwrapURLError(err))
	}
	defer resp.Body.Close()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxProviderResponseBytes))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return DeliveryOK, nil
	}
	if resp.StatusCode == http.StatusUnauthorized {
		b.invalidateAccessToken(accessToken)
		return DeliveryOK, fmt.Errorf("fcm answered %d: unauthorized", resp.StatusCode)
	}
	if readErr != nil {
		return DeliveryOK, fmt.Errorf("fcm answered %d", resp.StatusCode)
	}

	fcmCode, apiStatus := parseFCMErrorCodes(rawBody)
	switch {
	case fcmCode == "UNREGISTERED",
		fcmCode == "INVALID_ARGUMENT",
		fcmCode == "SENDER_ID_MISMATCH",
		apiStatus == "UNREGISTERED",
		apiStatus == "INVALID_ARGUMENT":
		return DeliveryGone, nil
	case fcmCode != "":
		return DeliveryOK, fmt.Errorf("fcm answered %d: %s", resp.StatusCode, fcmCode)
	case apiStatus != "":
		return DeliveryOK, fmt.Errorf("fcm answered %d: %s", resp.StatusCode, apiStatus)
	default:
		return DeliveryOK, fmt.Errorf("fcm answered %d", resp.StatusCode)
	}
}

func (b *FCMBackend) marshalLiveActivityPayload(regToken string, msg Alert, la *LiveActivity) ([]byte, error) {
	ts := la.Timestamp
	if ts <= 0 {
		ts = b.now().Unix()
	}
	state := la.ContentState.State
	if state == "" {
		state = "idle"
	}
	riskTier := la.ContentState.RiskTier
	if riskTier == "" {
		riskTier = "none"
	}
	data := map[string]string{
		"kind":                KindLiveActivity,
		"event":               la.Event,
		"timestamp":           strconv.FormatInt(ts, 10),
		"host_id":             la.Handle.HostID,
		"room_id":             la.Handle.RoomID,
		"event_id":            la.Handle.EventID,
		"active_count":        strconv.Itoa(la.ContentState.ActiveCount),
		"primary_agent_label": la.ContentState.PrimaryAgentLabel,
		"primary_avatar_key":  la.ContentState.PrimaryAvatarKey,
		"state":               state,
		"progress_current":    strconv.Itoa(la.ContentState.ProgressCurrent),
		"progress_total":      strconv.Itoa(la.ContentState.ProgressTotal),
		"needs_you_count":     strconv.Itoa(la.ContentState.NeedsYouCount),
		"risk_tier":           riskTier,
	}
	if la.Handle.DecisionID != "" {
		data["decision_id"] = la.Handle.DecisionID
	}
	if la.Event == LiveActivityEventEnd && la.DismissalDate > 0 {
		data["dismissal_date"] = strconv.FormatInt(la.DismissalDate, 10)
	}
	if la.HostName != "" {
		data["host_name"] = la.HostName
	}

	priority := "NORMAL"
	if liveActivityHighPriority(la) {
		priority = "HIGH"
	}
	androidCfg := map[string]any{
		"priority": priority,
	}
	hostID := la.Handle.HostID
	if hostID == "" {
		hostID = msg.Data["host_id"]
	}
	if collapse := collapseKey(KindLiveActivity, hostID); collapse != "" {
		androidCfg["collapse_key"] = collapse
	}
	return json.Marshal(map[string]any{
		"message": map[string]any{
			"token":   regToken,
			"data":    data,
			"android": androidCfg,
		},
	})
}

func fcmChannelID(kind string) string {
	switch kind {
	case "decision":
		return "decision"
	case "terminal_blocked":
		return "terminal_blocked"
	default:
		return "message"
	}
}

func parseFCMErrorCodes(rawBody []byte) (fcmCode, apiStatus string) {
	var errResp struct {
		Error struct {
			Status  string `json:"status"`
			Details []struct {
				Type      string `json:"@type"`
				ErrorCode string `json:"errorCode"`
			} `json:"details"`
		} `json:"error"`
	}
	if json.Unmarshal(rawBody, &errResp) != nil {
		return "", ""
	}
	apiStatus = sanitizeReason(errResp.Error.Status)
	for _, d := range errResp.Error.Details {
		if code := sanitizeReason(d.ErrorCode); code != "" {
			return code, apiStatus
		}
	}
	return "", apiStatus
}

// oauthAccessToken returns a cached Google OAuth2 bearer token or performs a
// deduplicated RS256 JWT assertion exchange with early refresh before expiry.
func (b *FCMBackend) oauthAccessToken(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	now := b.now().UTC()
	b.tokenMu.Lock()
	if b.cachedAccess != "" && !now.Before(b.tokenIssuedAt) && now.Before(b.tokenRefreshAt) {
		tok := b.cachedAccess
		b.tokenMu.Unlock()
		return tok, nil
	}
	if flight := b.inflight; flight != nil {
		b.tokenMu.Unlock()
		select {
		case <-flight.done:
			return flight.token, flight.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	flight := &oauthTokenFlight{done: make(chan struct{})}
	b.inflight = flight
	b.tokenMu.Unlock()

	// Run the exchange in a timeout-bounded goroutine so one cancelled caller
	// (including the leader) unblocks promptly without failing deduplicated
	// waiters sharing the same token refresh, and always clear inflight state
	// via defer even if the exchange aborts unexpectedly.
	exchangeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), b.client.Timeout)
	go func() {
		var (
			tok       string
			expiresIn int64
			err       error
			completed bool
		)
		defer func() {
			cancel()
			b.tokenMu.Lock()
			if !completed && err == nil {
				err = errors.New("fcm oauth token exchange aborted")
			}
			if err == nil {
				ttl := clampFCMTokenTTL(expiresIn)
				issued := b.now().UTC()
				b.cachedAccess = tok
				b.tokenIssuedAt = issued
				b.tokenRefreshAt = issued.Add(ttl)
			}
			flight.token = tok
			flight.err = err
			if b.inflight == flight {
				b.inflight = nil
			}
			close(flight.done)
			b.tokenMu.Unlock()
		}()
		tok, expiresIn, err = b.exchangeOAuthToken(exchangeCtx)
		completed = true
	}()

	select {
	case <-flight.done:
		return flight.token, flight.err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func clampFCMTokenTTL(expiresIn int64) time.Duration {
	if expiresIn <= 0 {
		return fcmAssertionLifetime - fcmTokenEarlyRefresh
	}
	clamped := min(expiresIn, fcmMaxTokenTTLSeconds)
	ttl := time.Duration(clamped) * time.Second
	if ttl > fcmTokenEarlyRefresh {
		return ttl - fcmTokenEarlyRefresh
	}
	return ttl / 2
}

func (b *FCMBackend) invalidateAccessToken(used string) {
	b.tokenMu.Lock()
	if b.cachedAccess == used {
		b.cachedAccess = ""
		b.tokenIssuedAt = time.Time{}
		b.tokenRefreshAt = time.Time{}
	}
	b.tokenMu.Unlock()
}

func (b *FCMBackend) exchangeOAuthToken(ctx context.Context) (string, int64, error) {
	assertion, err := signFCMAssertion(b.key, b.clientEmail, b.tokenURL, b.now().UTC())
	if err != nil {
		return "", 0, fmt.Errorf("fcm sign oauth assertion: %w", err)
	}
	form := url.Values{
		"grant_type": {fcmJWTBearerGrant},
		"assertion":  {assertion},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.tokenURL, strings.NewReader(form.Encode())) //nolint:gosec // G704: operator-configured Google OAuth2 endpoint
	if err != nil {
		return "", 0, fmt.Errorf("fcm build oauth request: %w", unwrapURLError(err))
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := b.client.Do(req) //nolint:gosec // G704: operator-configured Google OAuth2 endpoint with redirects disabled
	if err != nil {
		return "", 0, fmt.Errorf("fcm oauth request failed: %w", unwrapURLError(err))
	}
	defer resp.Body.Close()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxProviderResponseBytes))
	if readErr != nil {
		return "", 0, fmt.Errorf("fcm oauth answered %d", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		var oauthErr struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(rawBody, &oauthErr)
		if code := sanitizeReason(oauthErr.Error); code != "" {
			return "", 0, fmt.Errorf("fcm oauth answered %d: %s", resp.StatusCode, code)
		}
		return "", 0, fmt.Errorf("fcm oauth answered %d", resp.StatusCode)
	}
	var tokenResp struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(rawBody, &tokenResp); err != nil {
		return "", 0, errors.New("fcm oauth returned invalid response")
	}
	accessToken := strings.TrimSpace(tokenResp.AccessToken)
	if accessToken == "" {
		return "", 0, errors.New("fcm oauth returned empty access token")
	}
	if strings.ContainsAny(accessToken, "\r\n\x00") {
		return "", 0, errors.New("fcm oauth returned invalid access token")
	}
	return accessToken, tokenResp.ExpiresIn, nil
}

func parseFCMPrivateKey(pemBytes []byte) (*rsa.PrivateKey, error) {
	if len(bytes.TrimSpace(pemBytes)) == 0 {
		return nil, errors.New("fcm private key is required")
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
			rsaKey, pkcs1Err := x509.ParsePKCS1PrivateKey(block.Bytes)
			if pkcs1Err != nil {
				lastErr = errors.New("fcm private key could not be parsed as PKCS#8 or PKCS#1 RSA key")
				continue
			}
			parsed = rsaKey
		}
		rsaKey, ok := parsed.(*rsa.PrivateKey)
		if !ok {
			return nil, errors.New("fcm private key must be an RSA key")
		}
		if rsaKey.N == nil || rsaKey.N.BitLen() < fcmMinRSAKeyBits {
			return nil, fmt.Errorf("fcm private key must be at least %d-bit RSA", fcmMinRSAKeyBits)
		}
		return rsaKey, nil
	}
	if !foundPEM {
		return nil, errors.New("fcm private key must be PEM encoded")
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errors.New("fcm private key could not be parsed as PKCS#8 or PKCS#1 RSA key")
}

// signFCMAssertion produces a compact RFC 7515 RS256 JWT assertion for Google
// OAuth2 service account token exchange.
func signFCMAssertion(key *rsa.PrivateKey, clientEmail, tokenURL string, issuedAt time.Time) (string, error) {
	headerJSON, err := json.Marshal(struct {
		Alg string `json:"alg"`
		Typ string `json:"typ"`
	}{Alg: "RS256", Typ: "JWT"})
	if err != nil {
		return "", err
	}
	claimsJSON, err := json.Marshal(struct {
		Iss   string `json:"iss"`
		Scope string `json:"scope"`
		Aud   string `json:"aud"`
		Iat   int64  `json:"iat"`
		Exp   int64  `json:"exp"`
	}{
		Iss:   clientEmail,
		Scope: fcmMessagingScope,
		Aud:   tokenURL,
		Iat:   issuedAt.Unix(),
		Exp:   issuedAt.Add(fcmAssertionLifetime).Unix(),
	})
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." +
		base64.RawURLEncoding.EncodeToString(claimsJSON)

	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}
