// Package push is the Push Service: it seals push grants for phones and
// delivers content-free alerts through Expo Push Service or directly to
// Apple Push Notification service (APNs HTTP/2) and Firebase Cloud Messaging
// (FCM HTTP v1). docs/mobile.md describes the flow.
package push

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/chacha20poly1305"
)

const (
	// DefaultExpoURL is Expo's push delivery endpoint.
	DefaultExpoURL = "https://exp.host/--/api/v2/push/send"
	// GrantLifetime is how long a grant works; the phone renews it well
	// before then.
	GrantLifetime = 30 * 24 * time.Hour
	// PerDevicePerMinute bounds alerts per minute for one device, however many
	// grants name it.
	PerDevicePerMinute = 30
	// PerDevicePerDay bounds alerts per day for one device, however many grants
	// name it.
	PerDevicePerDay = 300
	// GrantsPerMinute bounds grant requests per client address.
	GrantsPerMinute = 20

	grantLabel               = "linger-push-grant/1"
	maxBody                  = 8 << 10
	maxProviderResponseBytes = 64 << 10
	maxAPNsCollapseIDBytes   = 64
	minFCMTokenBytes         = 8
	maxFCMTokenBytes         = 4096
	defaultHTTPTimeout       = 15 * time.Second
	defaultMaxRateBuckets    = 16384
)

// Provider identifies which push delivery backend handles a sealed token.
type Provider string

const (
	// ProviderExpo routes alerts through Expo Push Service.
	ProviderExpo Provider = "expo"
	// ProviderAPNs routes alerts directly to Apple Push Notification service.
	ProviderAPNs Provider = "apns"
	// ProviderFCM routes alerts directly to Firebase Cloud Messaging HTTP v1.
	ProviderFCM Provider = "fcm"
)

// DeliveryStatus reports the outcome of a single alert delivery attempt.
type DeliveryStatus int

const (
	// DeliveryOK indicates the upstream push provider accepted the alert.
	DeliveryOK DeliveryStatus = iota
	// DeliveryGone indicates the device token is permanently invalid and the
	// caller should evict its stored grant.
	DeliveryGone
)

// ErrBackendNotConfigured indicates the Push Service has no credentials
// configured for the token's delivery provider.
var ErrBackendNotConfigured = errors.New("push backend is not configured")

var errRedirectsDisabled = errors.New("redirects are disabled")

var (
	expoTokenRE = regexp.MustCompile(`^Expo(nent)?PushToken\[[A-Za-z0-9_\-]{8,128}\]$`)
	apnsHexRE   = regexp.MustCompile(`^[0-9a-fA-F]{64,256}$`)
	fcmTokenRE  = regexp.MustCompile(`^[A-Za-z0-9_\-:.]+$`)
	hostIDRE    = regexp.MustCompile(`^[0-9a-f]{32}$`)
	idRE        = regexp.MustCompile(`^[A-Za-z0-9_\-]{1,128}$`)
)

// Alert holds one content-free push notification ready for backend delivery.
type Alert struct {
	// Token is the provider-native device or registration token.
	Token string
	// Title is the notification title.
	Title string
	// Body is the localized content-free notification body.
	Body string
	// Kind is the event kind ("message", "decision", or "terminal_blocked").
	Kind string
	// Level is the notification interruption level ("active" or "time-sensitive").
	Level string
	// Data holds the opaque handle fields routed back to the mobile app.
	Data map[string]string
}

type backend interface {
	Deliver(ctx context.Context, msg Alert) (DeliveryStatus, error)
}

// Alert texts per kind and interface language. They name the kind of event,
// never its content. A decision interrupts more than a reply where the app
// holds the time-sensitive entitlement; elsewhere iOS shows it as active.
// English is the fallback for a grant that names no language, or one this
// service does not know; Chinese is written as escaped code points because
// the repository keeps other languages to translation catalogs.
var alerts = map[string]struct {
	level string
	body  map[string]string
}{
	"message": {"active", map[string]string{
		"en":    "You have a new reply",
		"zh-CN": "\u4f60\u6536\u5230\u4e00\u6761\u65b0\u56de\u590d",
	}},
	"decision": {"time-sensitive", map[string]string{
		"en":    "Linger needs your decision",
		"zh-CN": "Linger \u9700\u8981\u4f60\u505a\u51b3\u5b9a",
	}},
	"terminal_blocked": {"time-sensitive", map[string]string{
		"en":    "A coding terminal is waiting for input",
		"zh-CN": "\u6709\u7f16\u7801\u7ec8\u7aef\u6b63\u5728\u7b49\u5f85\u4f60\u7684\u8f93\u5165",
	}},
}

const alertTitle = "Linger"

// alertBody is the kind's text in the grant's language, or in English.
func alertBody(kind, language string) string {
	if body, ok := alerts[kind].body[language]; ok {
		return body
	}
	return alerts[kind].body["en"]
}

// ParseToken validates a push token and optional platform hint, returning the
// canonical sealed form (ExponentPushToken[...], apns:<hex>, or fcm:<token>),
// its target Provider, and the backend-native raw token.
func ParseToken(raw, platform string) (canonical string, provider Provider, target string, ok bool) {
	input := strings.TrimSpace(raw)
	if input == "" {
		return "", "", "", false
	}
	plat := strings.ToLower(strings.TrimSpace(platform))
	switch plat {
	case "", "expo", "ios", "apns", "android", "fcm":
	default:
		return "", "", "", false
	}

	if expoTokenRE.MatchString(input) {
		if plat != "" && plat != "expo" {
			return "", "", "", false
		}
		return input, ProviderExpo, input, true
	}
	if strings.HasPrefix(input, "apns:") {
		if plat != "" && plat != "ios" && plat != "apns" {
			return "", "", "", false
		}
		hexTok := strings.TrimPrefix(input, "apns:")
		if len(hexTok)%2 != 0 || !apnsHexRE.MatchString(hexTok) {
			return "", "", "", false
		}
		norm := strings.ToLower(hexTok)
		return "apns:" + norm, ProviderAPNs, norm, true
	}
	if strings.HasPrefix(input, "fcm:") {
		if plat != "" && plat != "android" && plat != "fcm" {
			return "", "", "", false
		}
		regTok := strings.TrimPrefix(input, "fcm:")
		if !isValidFCMToken(regTok) {
			return "", "", "", false
		}
		return "fcm:" + regTok, ProviderFCM, regTok, true
	}

	// Unprefixed native tokens are accepted only when platform explicitly names
	// the direct delivery target.
	switch plat {
	case "ios", "apns":
		if len(input)%2 != 0 || !apnsHexRE.MatchString(input) {
			return "", "", "", false
		}
		norm := strings.ToLower(input)
		return "apns:" + norm, ProviderAPNs, norm, true
	case "android", "fcm":
		if !isValidFCMToken(input) {
			return "", "", "", false
		}
		return "fcm:" + input, ProviderFCM, input, true
	default:
		return "", "", "", false
	}
}

func isValidFCMToken(tok string) bool {
	return len(tok) >= minFCMTokenBytes && len(tok) <= maxFCMTokenBytes && fcmTokenRE.MatchString(tok)
}

func parseCanonicalToken(canonical string) (Provider, string, bool) {
	_, provider, target, ok := ParseToken(canonical, "")
	return provider, target, ok
}

// Options configures the Push Service.
type Options struct {
	// SealKey seals grants; rotating it invalidates every grant, and phones
	// get new ones the next time they connect.
	SealKey []byte
	// ExpoAccessToken authenticates sends when Expo enhanced push security is
	// on, which makes a leaked Expo token useless without this service.
	ExpoAccessToken string
	// ExpoURL overrides Expo's push endpoint when Expo delivery is enabled.
	ExpoURL string
	// APNs optionally enables direct HTTP/2 delivery to Apple APNs.
	APNs *APNsConfig
	// FCM optionally enables direct HTTP v1 delivery to Firebase Cloud Messaging.
	FCM *FCMConfig
	// Client overrides the shared HTTP client for configured backends that do
	// not supply their own Client.
	Client *http.Client
	// Logger receives metadata-only push.* events; never logs tokens or secrets.
	Logger *slog.Logger
	// ClientAddress picks the rate-limit key of a request.
	ClientAddress func(*http.Request) string
	// MaxRateBuckets bounds distinct keys tracked per rate-limit table; zero
	// defaults to 16384.
	MaxRateBuckets int
	// Now overrides the clock for tests.
	Now func() time.Time
}

// Service handles /v1/push/* and routes deliveries across configured backends.
type Service struct {
	key      []byte
	options  Options
	backends map[Provider]backend
	counters *rateTable
	grants   *rateTable
}

type rateTable struct {
	mu         sync.Mutex
	maxBuckets int
	entries    map[string]*counter
	lastSweep  time.Time
}

type counter struct {
	minute      time.Time
	minuteCount int
	day         time.Time
	dayCount    int
	lastSeen    time.Time
}

func newRateTable(maxBuckets int) *rateTable {
	if maxBuckets <= 0 {
		maxBuckets = defaultMaxRateBuckets
	}
	return &rateTable{
		maxBuckets: maxBuckets,
		entries:    map[string]*counter{},
	}
}

type sealedGrant struct {
	Token     string `json:"t"`
	HostID    string `json:"h"`
	ExpiresAt int64  `json:"e"`
	// Language is the phone's interface language for alert text; a grant
	// sealed before phones sent one has none and gets English.
	Language string `json:"l,omitempty"`
}

// New builds the Service; SealKey must be 32 bytes.
func New(options Options) (*Service, error) {
	if len(options.SealKey) != chacha20poly1305.KeySize {
		return nil, fmt.Errorf("push seal key has %d bytes, want %d", len(options.SealKey), chacha20poly1305.KeySize)
	}
	if _, err := chacha20poly1305.NewX(options.SealKey); err != nil {
		return nil, err
	}
	sharedClient := hardenHTTPClient(options.Client)
	options.Client = sharedClient
	if options.Now == nil {
		options.Now = time.Now
	}
	if options.Logger == nil {
		options.Logger = slog.Default()
	}
	if options.ClientAddress == nil {
		options.ClientAddress = func(r *http.Request) string { return r.RemoteAddr }
	}

	backends := map[Provider]backend{}
	if options.ExpoAccessToken != "" || strings.TrimSpace(options.ExpoURL) != "" {
		if strings.ContainsAny(options.ExpoAccessToken, "\r\n\x00") {
			return nil, errors.New("expo access token contains invalid control characters")
		}
		expoURL := strings.TrimSpace(options.ExpoURL)
		if expoURL == "" {
			expoURL = DefaultExpoURL
		}
		backends[ProviderExpo] = &expoBackend{
			accessToken: options.ExpoAccessToken,
			url:         expoURL,
			client:      sharedClient,
		}
	}
	if options.APNs != nil {
		apnsCfg := *options.APNs
		if apnsCfg.Client == nil {
			apnsCfg.Client = sharedClient
		}
		if apnsCfg.Now == nil {
			apnsCfg.Now = options.Now
		}
		apnsBackend, err := NewAPNsBackend(apnsCfg)
		if err != nil {
			return nil, err
		}
		backends[ProviderAPNs] = apnsBackend
	}
	if options.FCM != nil {
		fcmCfg := *options.FCM
		if fcmCfg.Client == nil {
			fcmCfg.Client = sharedClient
		}
		if fcmCfg.Now == nil {
			fcmCfg.Now = options.Now
		}
		fcmBackend, err := NewFCMBackend(fcmCfg)
		if err != nil {
			return nil, err
		}
		backends[ProviderFCM] = fcmBackend
	}

	return &Service{
		key:      append([]byte(nil), options.SealKey...),
		options:  options,
		backends: backends,
		counters: newRateTable(options.MaxRateBuckets),
		grants:   newRateTable(options.MaxRateBuckets),
	}, nil
}

// HasBackend reports whether the Service has provider configured.
func (s *Service) HasBackend(provider Provider) bool {
	_, ok := s.backends[provider]
	return ok
}

// Register mounts the Push Service routes.
func (s *Service) Register(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/push/grants", s.handleGrant)
	mux.HandleFunc("POST /v1/push/send", s.handleSend)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code}})
}

func (s *Service) handleGrant(w http.ResponseWriter, r *http.Request) {
	if !s.allow(s.counters, "grant:"+s.options.ClientAddress(r), GrantsPerMinute, 0) {
		writeError(w, http.StatusTooManyRequests, "RATE_LIMITED")
		return
	}
	var request struct {
		ExpoToken string `json:"expo_token"`
		Token     string `json:"token"`
		Platform  string `json:"platform"`
		HostID    string `json:"host_id"`
		// Language is optional; an unknown one falls back to English.
		Language string `json:"language"`
	}
	if json.NewDecoder(io.LimitReader(r.Body, maxBody)).Decode(&request) != nil ||
		!hostIDRE.MatchString(request.HostID) {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	trimmedExpo := strings.TrimSpace(request.ExpoToken)
	trimmedToken := strings.TrimSpace(request.Token)
	if trimmedExpo != "" && trimmedToken != "" && trimmedExpo != trimmedToken {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	rawToken := trimmedToken
	if rawToken == "" {
		rawToken = trimmedExpo
	}
	canonicalToken, provider, _, ok := ParseToken(rawToken, request.Platform)
	if !ok {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	if !s.HasBackend(provider) {
		writeError(w, http.StatusServiceUnavailable, "BACKEND_NOT_CONFIGURED")
		return
	}

	expires := s.options.Now().Add(GrantLifetime).UTC().Truncate(time.Second)
	language := request.Language
	if _, known := alerts["message"].body[language]; !known {
		language = ""
	}
	grant, err := s.seal(sealedGrant{Token: canonicalToken, HostID: request.HostID, ExpiresAt: expires.Unix(), Language: language})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "INTERNAL_ERROR")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"grant": grant, "expires_at": expires.Format(time.RFC3339)})
}

type sendRequest struct {
	Grant  string `json:"grant"`
	Kind   string `json:"kind"`
	Handle struct {
		HostID  string `json:"host_id"`
		RoomID  string `json:"room_id"`
		EventID string `json:"event_id"`
	} `json:"handle"`
}

func (s *Service) handleSend(w http.ResponseWriter, r *http.Request) {
	var request sendRequest
	if json.NewDecoder(io.LimitReader(r.Body, maxBody)).Decode(&request) != nil {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	alert, ok := alerts[request.Kind]
	if !ok || !idRE.MatchString(request.Handle.RoomID) || !idRE.MatchString(request.Handle.EventID) {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	grant, err := s.open(request.Grant)
	if err != nil || grant.HostID != request.Handle.HostID {
		writeError(w, http.StatusUnauthorized, "GRANT_INVALID")
		return
	}
	if s.options.Now().Unix() > grant.ExpiresAt {
		writeError(w, http.StatusGone, "GRANT_EXPIRED")
		return
	}
	provider, target, ok := parseCanonicalToken(grant.Token)
	if !ok {
		writeError(w, http.StatusUnauthorized, "GRANT_INVALID")
		return
	}
	if !s.HasBackend(provider) {
		s.options.Logger.Warn("push.backend_not_configured", "provider", provider)
		writeError(w, http.StatusServiceUnavailable, "BACKEND_NOT_CONFIGURED")
		return
	}
	digest := sha256.Sum256([]byte(grant.Token))
	if !s.allow(s.grants, hex.EncodeToString(digest[:]), PerDevicePerMinute, PerDevicePerDay) {
		writeError(w, http.StatusTooManyRequests, "RATE_LIMITED")
		return
	}
	status, err := s.deliver(r.Context(), provider, Alert{
		Token: target,
		Title: alertTitle,
		Body:  alertBody(request.Kind, grant.Language),
		Kind:  request.Kind,
		Level: alert.level,
		Data: map[string]string{
			"kind": request.Kind, "host_id": request.Handle.HostID, "room_id": request.Handle.RoomID, "event_id": request.Handle.EventID,
		},
	})
	switch {
	case errors.Is(err, ErrBackendNotConfigured):
		s.options.Logger.Warn("push.backend_not_configured", "provider", provider)
		writeError(w, http.StatusServiceUnavailable, "BACKEND_NOT_CONFIGURED")
	case err != nil:
		s.options.Logger.Warn("push.delivery_failed", "provider", provider, "error", err)
		writeError(w, http.StatusBadGateway, "DELIVERY_FAILED")
	case status == DeliveryGone:
		writeError(w, http.StatusGone, "DEVICE_NOT_REGISTERED")
	default:
		s.options.Logger.Info("push.delivered", "provider", provider, "kind", request.Kind)
		w.WriteHeader(http.StatusAccepted)
	}
}

func (s *Service) deliver(ctx context.Context, provider Provider, msg Alert) (DeliveryStatus, error) {
	b, ok := s.backends[provider]
	if !ok {
		return DeliveryOK, fmt.Errorf("%w: %s", ErrBackendNotConfigured, provider)
	}
	return b.Deliver(ctx, msg)
}

type expoBackend struct {
	accessToken string
	url         string
	client      *http.Client
}

// Deliver sends one alert through Expo Push Service and reports whether the
// device token is gone.
func (b *expoBackend) Deliver(ctx context.Context, msg Alert) (DeliveryStatus, error) {
	// One notification per Room and kind: a new one replaces the last on
	// iOS (collapseId) and Android (tag), and a Room's alerts group together.
	room := msg.Data["kind"] + ":" + msg.Data["room_id"]
	payload, err := json.Marshal([]map[string]any{{
		"to": msg.Token, "title": msg.Title, "body": msg.Body, "data": msg.Data,
		"sound": "default", "priority": "high",
		"collapseId": room, "tag": room, "threadId": msg.Data["room_id"],
		"interruptionLevel": msg.Level,
	}})
	if err != nil {
		return DeliveryOK, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, b.url, bytes.NewReader(payload)) //nolint:gosec // G704: operator-configured Expo push endpoint
	if err != nil {
		return DeliveryOK, unwrapURLError(err)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json")
	if b.accessToken != "" {
		request.Header.Set("Authorization", "Bearer "+b.accessToken)
	}
	response, err := b.client.Do(request) //nolint:gosec // G704: operator-configured Expo push endpoint with redirects disabled
	if err != nil {
		return DeliveryOK, fmt.Errorf("expo request failed: %w", unwrapURLError(err))
	}
	defer response.Body.Close()
	var result struct {
		Data []struct {
			Status  string `json:"status"`
			Details struct {
				Error string `json:"error"`
			} `json:"details"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, maxProviderResponseBytes)).Decode(&result); err != nil {
		return DeliveryOK, fmt.Errorf("expo answered %d without a receipt", response.StatusCode)
	}
	if response.StatusCode >= 300 || len(result.Data) != 1 {
		return DeliveryOK, fmt.Errorf("expo answered %d", response.StatusCode)
	}
	if result.Data[0].Status == "error" {
		if result.Data[0].Details.Error == "DeviceNotRegistered" {
			return DeliveryGone, nil
		}
		return DeliveryOK, fmt.Errorf("expo refused the alert: %s", sanitizeReason(result.Data[0].Details.Error))
	}
	return DeliveryOK, nil
}

func (s *Service) seal(grant sealedGrant) (string, error) {
	plain, err := json.Marshal(grant)
	if err != nil {
		return "", err
	}
	aead, _ := chacha20poly1305.NewX(s.key)
	nonce := make([]byte, aead.NonceSize())
	_, _ = rand.Read(nonce)
	sealed := aead.Seal(nonce, nonce, plain, []byte(grantLabel))
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

var errGrant = errors.New("grant is invalid")

func (s *Service) open(encoded string) (sealedGrant, error) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(encoded))
	aead, _ := chacha20poly1305.NewX(s.key)
	if err != nil || len(raw) < aead.NonceSize()+aead.Overhead() {
		return sealedGrant{}, errGrant
	}
	plain, err := aead.Open(nil, raw[:aead.NonceSize()], raw[aead.NonceSize():], []byte(grantLabel))
	if err != nil {
		return sealedGrant{}, errGrant
	}
	var grant sealedGrant
	if err := json.Unmarshal(plain, &grant); err != nil {
		return sealedGrant{}, errGrant
	}
	_, _, validToken := parseCanonicalToken(grant.Token)
	if !validToken || !hostIDRE.MatchString(grant.HostID) {
		return sealedGrant{}, errGrant
	}
	return grant, nil
}

// allow counts one event under key against a per-minute and, when perDay is
// positive, a per-day limit. Memory is strictly bounded by table.maxBuckets
// with periodic expiration sweeps and oldest-first eviction under pressure.
func (s *Service) allow(table *rateTable, key string, perMinute, perDay int) bool {
	return table.allow(key, s.options.Now(), perMinute, perDay)
}

func (t *rateTable) sweepExpiredLocked(now, minute, day time.Time, hasDayLimit bool) {
	for k, c := range t.entries {
		if hasDayLimit {
			if c.day.Before(day) && c.minute.Before(minute) {
				delete(t.entries, k)
			}
		} else if c.minute.Before(minute) {
			delete(t.entries, k)
		}
	}
	t.lastSweep = now
}

func (t *rateTable) evictExcessLocked(minute time.Time, hasDayLimit bool) {
	target := (t.maxBuckets * 3) / 4
	if target >= t.maxBuckets {
		target = t.maxBuckets - 1
	}
	if target < 0 {
		target = 0
	}
	if hasDayLimit {
		for k, c := range t.entries {
			if len(t.entries) <= target {
				return
			}
			if c.minute.Before(minute) && c.dayCount <= 1 {
				delete(t.entries, k)
			}
		}
	}
	if len(t.entries) <= target {
		return
	}
	type agedCounter struct {
		key      string
		lastSeen time.Time
	}
	aged := make([]agedCounter, 0, len(t.entries))
	for k, c := range t.entries {
		aged = append(aged, agedCounter{key: k, lastSeen: c.lastSeen})
	}
	slices.SortFunc(aged, func(a, b agedCounter) int {
		return cmp.Compare(a.lastSeen.UnixNano(), b.lastSeen.UnixNano())
	})
	drop := len(t.entries) - target
	for i := range drop {
		delete(t.entries, aged[i].key)
	}
}

func (t *rateTable) allow(key string, now time.Time, perMinute, perDay int) bool {
	minute := now.Truncate(time.Minute)
	day := now.Truncate(24 * time.Hour)
	hasDayLimit := perDay > 0

	t.mu.Lock()
	defer t.mu.Unlock()

	if t.lastSweep.IsZero() {
		t.lastSweep = now
	} else if now.Sub(t.lastSweep) >= time.Minute || now.Before(t.lastSweep) {
		t.sweepExpiredLocked(now, minute, day, hasDayLimit)
	}

	c := t.entries[key]
	if c == nil {
		if len(t.entries) >= t.maxBuckets {
			t.sweepExpiredLocked(now, minute, day, hasDayLimit)
			if len(t.entries) >= t.maxBuckets {
				t.evictExcessLocked(minute, hasDayLimit)
			}
		}
		c = &counter{}
		t.entries[key] = c
	}
	if !c.minute.Equal(minute) {
		c.minute, c.minuteCount = minute, 0
	}
	if !c.day.Equal(day) {
		c.day, c.dayCount = day, 0
	}
	c.lastSeen = now
	if c.minuteCount >= perMinute || (hasDayLimit && c.dayCount >= perDay) {
		return false
	}
	c.minuteCount++
	c.dayCount++
	return true
}

func (t *rateTable) len() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.entries)
}

// hardenHTTPClient returns a cloned HTTP client with strict timeouts,
// TLS 1.2+ with HTTP/2 enabled by default, and redirects disabled so
// credential-bearing requests never forward authorization headers.
func hardenHTTPClient(base *http.Client) *http.Client {
	if base == nil {
		transport := &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   10 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          64,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 10 * time.Second,
			ExpectContinueTimeout: time.Second,
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS12,
			},
		}
		return &http.Client{
			Transport:     transport,
			Timeout:       defaultHTTPTimeout,
			CheckRedirect: disallowRedirects,
		}
	}
	cloned := *base
	if cloned.Timeout <= 0 {
		cloned.Timeout = defaultHTTPTimeout
	}
	cloned.CheckRedirect = disallowRedirects
	return &cloned
}

func disallowRedirects(*http.Request, []*http.Request) error {
	return errRedirectsDisabled
}

// unwrapURLError strips nested *url.Error wrappers so request paths (such as
// APNs device tokens in /3/device/<token>) never leak into error messages or logs.
func unwrapURLError(err error) error {
	var urlErr *url.Error
	for errors.As(err, &urlErr) && urlErr.Err != nil {
		err = urlErr.Err
	}
	return err
}

func collapseKey(kind, roomID string) string {
	if kind == "" && roomID == "" {
		return ""
	}
	raw := kind + ":" + roomID
	if len(raw) <= maxAPNsCollapseIDBytes {
		return raw
	}
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func sanitizeReason(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(trimmed), 64))
	for i := 0; i < len(trimmed) && b.Len() < 64; i++ {
		ch := trimmed[i]
		if ch >= 0x20 && ch <= 0x7e {
			b.WriteByte(ch)
		}
	}
	return b.String()
}
