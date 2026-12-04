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
	"strings"
	"sync"
	"time"
)

const (
	// DefaultFCMEndpoint is Google's Firebase Cloud Messaging HTTP v1 base URL.
	DefaultFCMEndpoint = "https://fcm.googleapis.com"
	// DefaultFCMTokenURL is Google's OAuth2 token endpoint for service account assertions.
	DefaultFCMTokenURL = "https://oauth2.googleapis.com/token" //nolint:gosec // G101: public Google OAuth2 endpoint URL, not a credential

	fcmMessagingScope    = "https://www.googleapis.com/auth/firebase.messaging"
	fcmJWTBearerGrant    = "urn:ietf:params:oauth:grant-type:jwt-bearer" //nolint:gosec // G101: RFC 7523 OAuth2 grant type URN, not a credential
	fcmAssertionLifetime = time.Hour
	fcmTokenEarlyRefresh = 5 * time.Minute
	fcmMinRSAKeyBits     = 2048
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
	if projectID == "" {
		return nil, errors.New("fcm project ID is required")
	}
	if clientEmail == "" {
		return nil, errors.New("fcm client email is required")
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

// Deliver sends one content-free alert through FCM HTTP v1 and reports whether
// the registration token is permanently invalid.
func (b *FCMBackend) Deliver(ctx context.Context, msg Alert) (DeliveryStatus, error) {
	regToken := strings.TrimSpace(msg.Token)
	if !isValidFCMToken(regToken) {
		return DeliveryGone, nil
	}
	accessToken, err := b.oauthAccessToken(ctx)
	if err != nil {
		return DeliveryOK, err
	}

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
	payload, err := json.Marshal(map[string]any{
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

	// Run the exchange under a detached timeout so one cancelled peer does not
	// fail deduplicated callers waiting on the same token refresh.
	exchangeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), b.client.Timeout)
	defer cancel()
	tok, expiresIn, err := b.exchangeOAuthToken(exchangeCtx)

	b.tokenMu.Lock()
	if err == nil {
		ttl := time.Duration(expiresIn) * time.Second
		if ttl <= 0 {
			ttl = fcmAssertionLifetime
		}
		if ttl > fcmTokenEarlyRefresh {
			ttl -= fcmTokenEarlyRefresh
		} else {
			ttl /= 2
		}
		issued := b.now().UTC()
		b.cachedAccess = tok
		b.tokenIssuedAt = issued
		b.tokenRefreshAt = issued.Add(ttl)
	}
	flight.token = tok
	flight.err = err
	b.inflight = nil
	close(flight.done)
	b.tokenMu.Unlock()

	if err != nil {
		return "", err
	}
	return tok, nil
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
	return accessToken, tokenResp.ExpiresIn, nil
}

func parseFCMPrivateKey(pemBytes []byte) (*rsa.PrivateKey, error) {
	if len(bytes.TrimSpace(pemBytes)) == 0 {
		return nil, errors.New("fcm private key is required")
	}
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("fcm private key must be PEM encoded")
	}
	var parsed any
	var err error
	parsed, err = x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		rsaKey, pkcs1Err := x509.ParsePKCS1PrivateKey(block.Bytes)
		if pkcs1Err != nil {
			return nil, errors.New("fcm private key could not be parsed as PKCS#8 or PKCS#1 RSA key")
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
