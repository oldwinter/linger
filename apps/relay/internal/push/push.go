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
	"unicode"
	"unicode/utf8"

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
	// LiveActivityPerDevicePerMinute bounds Live Activity updates per minute
	// for one device in an isolated bucket separate from ordinary alerts.
	LiveActivityPerDevicePerMinute = 20
	// LiveActivityPerDevicePerDay bounds Live Activity updates per day for one
	// device in an isolated bucket separate from ordinary alerts.
	LiveActivityPerDevicePerDay = 600
	// GrantsPerMinute bounds grant requests per client address.
	GrantsPerMinute = 20

	// KindLiveActivity is the push kind for iOS APNs Live Activities and
	// Android FCM ongoing progress notifications.
	KindLiveActivity = "liveactivity"
	// DefaultLiveActivityAttributesType is the default iOS ActivityAttributes
	// Swift type name when starting a Live Activity.
	DefaultLiveActivityAttributesType = "PocketHandoffActivityAttributes"
	// LiveActivityEventStart starts a Live Activity via APNs push-to-start or
	// creates an Android ongoing progress notification.
	LiveActivityEventStart = "start"
	// LiveActivityEventUpdate updates an active Live Activity or Android
	// ongoing progress notification.
	LiveActivityEventUpdate = "update"
	// LiveActivityEventEnd ends an active Live Activity or dismisses an
	// Android ongoing progress notification.
	LiveActivityEventEnd = "end"

	grantLabel                = "linger-push-grant/1"
	maxBody                   = 8 << 10
	maxProviderResponseBytes  = 64 << 10
	maxAPNsCollapseIDBytes    = 64
	minFCMTokenBytes          = 8
	maxFCMTokenBytes          = 4096
	defaultHTTPTimeout        = 15 * time.Second
	defaultMaxRateBuckets     = 16384
	maxLiveActivityAgentCount = 99
	maxLiveActivityProgress   = 10000
	maxLiveActivityLabelRunes = 32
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
	// DeliveryRefused indicates the upstream push provider refused the alert
	// before delivery, so retryable verification alerts can safely retry.
	DeliveryRefused
)

// ErrBackendNotConfigured indicates the Push Service has no credentials
// configured for the token's delivery provider.
var ErrBackendNotConfigured = errors.New("push backend is not configured")

var errRedirectsDisabled = errors.New("redirects are disabled")

var (
	expoTokenRE            = regexp.MustCompile(`^Expo(nent)?PushToken\[[A-Za-z0-9_\-]{8,128}\]$`)
	apnsHexRE              = regexp.MustCompile(`^[0-9a-fA-F]{64,256}$`)
	fcmTokenRE             = regexp.MustCompile(`^[A-Za-z0-9_\-:.]+$`)
	hostIDRE               = regexp.MustCompile(`^[0-9a-f]{32}$`)
	idRE                   = regexp.MustCompile(`^[A-Za-z0-9_\-]{1,128}$`)
	liveActivityAttrTypeRE = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)
	avatarKeyRE            = regexp.MustCompile(`^[a-z0-9_-]{1,48}$`)
)

// LiveActivityHandle holds the opaque routing identifiers embedded in a
// Live Activity content state.
type LiveActivityHandle struct {
	HostID     string `json:"host_id"`
	RoomID     string `json:"room_id"`
	EventID    string `json:"event_id"`
	DecisionID string `json:"decision_id,omitempty"`
}

// LiveActivityContentState holds the sanitized, zero-secret dynamic state
// delivered to iOS Live Activities and Android ongoing progress notifications.
type LiveActivityContentState struct {
	ActiveCount       int                `json:"active_count"`
	PrimaryAgentLabel string             `json:"primary_agent_label"`
	PrimaryAvatarKey  string             `json:"primary_avatar_key"`
	State             string             `json:"state"`
	ProgressCurrent   int                `json:"progress_current"`
	ProgressTotal     int                `json:"progress_total"`
	NeedsYouCount     int                `json:"needs_you_count"`
	RiskTier          string             `json:"risk_tier"`
	Handle            LiveActivityHandle `json:"handle"`
}

// LiveActivity holds a validated, zero-secret Live Activity delivery payload.
type LiveActivity struct {
	Event          string
	Timestamp      int64
	DismissalDate  int64
	AttributesType string
	HostName       string
	Handle         LiveActivityHandle
	ContentState   LiveActivityContentState
}

// Alert holds one content-free push notification ready for backend delivery.
type Alert struct {
	// Token is the provider-native device or registration token.
	Token string
	// Title is the notification title.
	Title string
	// Body is the localized content-free notification body.
	Body string
	// Kind is the event kind ("message", "decision", "terminal_blocked", or "liveactivity").
	Kind string
	// Level is the notification interruption level ("active" or "time-sensitive").
	Level string
	// MutableContent requests iOS Notification Service Extension processing (for E2EE previews).
	MutableContent bool
	// Data holds the opaque handle fields routed back to the mobile app.
	Data map[string]string
	// LiveActivity carries the sanitized payload when Kind is KindLiveActivity.
	LiveActivity *LiveActivity
}

type backend interface {
	Deliver(ctx context.Context, msg Alert) (DeliveryStatus, error)
}

const (
	minCiphertextLength = 68
	maxCiphertextLength = 1800
)

func validCiphertext(value string) bool {
	if len(value) < minCiphertextLength || len(value) > maxCiphertextLength {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			continue
		}
		return false
	}
	return true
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
	"verification": {"time-sensitive", map[string]string{
		"en":    "Your task is paused. Tap to return to the chat.",
		"zh-CN": "\u4efb\u52a1\u5df2\u6682\u505c\u3002\u70b9\u6309\u8fd4\u56de\u539f\u804a\u5929\u3002",
	}},
}

const alertTitle = "Linger"

func alertTitleForKind(kind, language string) string {
	if kind != "verification" {
		return alertTitle
	}
	if language == "zh-CN" {
		return "\u8bf7\u63a5\u7ba1\u7f51\u9875\u5b8c\u6210\u9a8c\u8bc1"
	}
	return "Take over the web page to verify"
}

var liveActivityStartBodies = map[string]string{
	"en":    "Linger agents are active on your Mac",
	"zh-CN": "Linger \u667a\u80fd\u4f53\u6b63\u5728\u4f60\u7684 Mac \u4e0a\u8fd0\u884c",
}

var validLiveActivityStates = map[string]struct{}{
	"idle":          {},
	"working":       {},
	"look_around":   {},
	"needs_you":     {},
	"error":         {},
	"waiting_quota": {},
	"done":          {},
}

var validLiveActivityRiskTiers = map[string]struct{}{
	"none":   {},
	"low":    {},
	"medium": {},
	"high":   {},
}

// alertBody is the kind's text in the grant's language, or in English.
func alertBody(kind, language string) string {
	if body, ok := alerts[kind].body[language]; ok {
		return body
	}
	return alerts[kind].body["en"]
}

func liveActivityStartAlertBody(language string) string {
	if body, ok := liveActivityStartBodies[language]; ok {
		return body
	}
	return liveActivityStartBodies["en"]
}

// ParseToken validates a push token and optional platform hint, returning the
// canonical sealed form (ExponentPushToken[...], apns:<hex>, apns-la:<hex>,
// or fcm:<token>), its target Provider, and the backend-native raw token.
func ParseToken(raw, platform string) (canonical string, provider Provider, target string, ok bool) {
	input := strings.TrimSpace(raw)
	if input == "" {
		return "", "", "", false
	}
	plat := strings.ToLower(strings.TrimSpace(platform))
	switch plat {
	case "", "expo", "ios", "apns", "android", "fcm", "ios_liveactivity", "apns_liveactivity", "liveactivity":
	default:
		return "", "", "", false
	}

	if expoTokenRE.MatchString(input) {
		if plat != "" && plat != "expo" {
			return "", "", "", false
		}
		return input, ProviderExpo, input, true
	}
	if strings.HasPrefix(input, "apns-la:") {
		switch plat {
		case "", "ios", "apns", "ios_liveactivity", "apns_liveactivity", "liveactivity":
		default:
			return "", "", "", false
		}
		hexTok := strings.TrimPrefix(input, "apns-la:")
		if len(hexTok)%2 != 0 || !apnsHexRE.MatchString(hexTok) {
			return "", "", "", false
		}
		norm := strings.ToLower(hexTok)
		return "apns-la:" + norm, ProviderAPNs, norm, true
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
	case "ios_liveactivity", "apns_liveactivity", "liveactivity":
		if len(input)%2 != 0 || !apnsHexRE.MatchString(input) {
			return "", "", "", false
		}
		norm := strings.ToLower(input)
		return "apns-la:" + norm, ProviderAPNs, norm, true
	case "android", "fcm":
		if !isValidFCMToken(input) {
			return "", "", "", false
		}
		return "fcm:" + input, ProviderFCM, input, true
	default:
		return "", "", "", false
	}
}

func isLiveActivityToken(canonical string) bool {
	return strings.HasPrefix(canonical, "apns-la:")
}

func isTokenAllowedForKind(canonical string, provider Provider, kind string) bool {
	if kind == KindLiveActivity {
		switch provider {
		case ProviderAPNs:
			return isLiveActivityToken(canonical)
		case ProviderFCM:
			return true
		default:
			return false
		}
	}
	return !isLiveActivityToken(canonical)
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

type sendHandle struct {
	HostID     string `json:"host_id"`
	RoomID     string `json:"room_id"`
	EventID    string `json:"event_id"`
	DecisionID string `json:"decision_id,omitempty"`
}

type liveActivityAttributesRequest struct {
	HostID   string `json:"host_id"`
	HostName string `json:"host_name"`
}

type liveActivityContentStateRequest struct {
	ActiveCount       int    `json:"active_count"`
	PrimaryAgentLabel string `json:"primary_agent_label"`
	PrimaryAvatarKey  string `json:"primary_avatar_key"`
	State             string `json:"state"`
	ProgressCurrent   int    `json:"progress_current"`
	ProgressTotal     int    `json:"progress_total"`
	NeedsYouCount     int    `json:"needs_you_count"`
	RiskTier          string `json:"risk_tier"`
}

type liveActivityRequest struct {
	Event          string                          `json:"event"`
	Timestamp      int64                           `json:"timestamp"`
	DismissalDate  int64                           `json:"dismissal_date"`
	AttributesType string                          `json:"attributes_type"`
	Attributes     *liveActivityAttributesRequest  `json:"attributes"`
	ContentState   liveActivityContentStateRequest `json:"content_state"`
}

type sendRequest struct {
	Grant        string               `json:"grant"`
	Kind         string               `json:"kind"`
	Handle       sendHandle           `json:"handle"`
	LiveActivity *liveActivityRequest `json:"live_activity,omitempty"`
	// Ciphertext is an optional end-to-end encrypted preview envelope sealed by
	// the user's computer for the target phone. The Push Service validates its
	// shape and forwards it untouched without inspecting or logging it.
	Ciphertext string `json:"ciphertext,omitempty"`
}

var (
	liveActivityURLRe  = regexp.MustCompile(`(?i)\b(?:https?|wss?|file)://\S+`)
	liveActivityPathRe = regexp.MustCompile(`(?:~[/\\]\S+|(?:\b[A-Za-z]:\\[^\s"']+)|(?:/(?:Users|home|etc|var|tmp|private|opt|srv|root|Volumes|Library|System)\b[^\s"']*))`)
)

func isBidiControlRune(r rune) bool {
	return r == '\u061C' || r == '\u200E' || r == '\u200F' ||
		(r >= '\u202A' && r <= '\u202E') ||
		(r >= '\u2066' && r <= '\u2069')
}

func sanitizeLiveActivityLabel(raw string) string {
	if raw == "" {
		return ""
	}
	valid := strings.ToValidUTF8(raw, "")
	var b strings.Builder
	b.Grow(len(valid))
	for _, r := range valid {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) || r == '\u2028' || r == '\u2029' || isBidiControlRune(r) {
			continue
		}
		b.WriteRune(r)
	}
	cleaned := liveActivityURLRe.ReplaceAllString(b.String(), " ")
	cleaned = liveActivityPathRe.ReplaceAllString(cleaned, " ")
	trimmed := strings.Join(strings.Fields(cleaned), " ")
	if utf8.RuneCountInString(trimmed) <= maxLiveActivityLabelRunes {
		return trimmed
	}
	runes := []rune(trimmed)
	return strings.TrimSpace(string(runes[:maxLiveActivityLabelRunes]))
}

func validateAndSanitizeLiveActivity(req *liveActivityRequest, handle sendHandle, now time.Time) (*LiveActivity, bool) {
	if req == nil {
		return nil, false
	}
	switch req.Event {
	case LiveActivityEventStart, LiveActivityEventUpdate, LiveActivityEventEnd:
	default:
		return nil, false
	}
	if req.DismissalDate < 0 {
		return nil, false
	}
	ts := req.Timestamp
	if ts <= 0 {
		ts = now.Unix()
	}
	var dismissalDate int64
	if req.Event == LiveActivityEventEnd && req.DismissalDate > 0 {
		dismissalDate = req.DismissalDate
	}

	if req.AttributesType != "" && !liveActivityAttrTypeRE.MatchString(req.AttributesType) {
		return nil, false
	}
	attrType := ""
	if req.Event == LiveActivityEventStart {
		attrType = req.AttributesType
		if attrType == "" {
			attrType = DefaultLiveActivityAttributesType
		}
	}

	hostName := ""
	if req.Attributes != nil {
		if req.Attributes.HostID != "" &&
			(!hostIDRE.MatchString(req.Attributes.HostID) || req.Attributes.HostID != handle.HostID) {
			return nil, false
		}
		hostName = sanitizeLiveActivityLabel(req.Attributes.HostName)
	}

	cs := req.ContentState
	if cs.ActiveCount < 0 || cs.ActiveCount > maxLiveActivityAgentCount ||
		cs.NeedsYouCount < 0 || cs.NeedsYouCount > maxLiveActivityAgentCount ||
		cs.ProgressCurrent < 0 || cs.ProgressCurrent > maxLiveActivityProgress ||
		cs.ProgressTotal < 0 || cs.ProgressTotal > maxLiveActivityProgress {
		return nil, false
	}

	state := cs.State
	if state == "" {
		state = "idle"
	} else if _, ok := validLiveActivityStates[state]; !ok {
		return nil, false
	}

	riskTier := cs.RiskTier
	if riskTier == "" {
		riskTier = "none"
	} else if _, ok := validLiveActivityRiskTiers[riskTier]; !ok {
		return nil, false
	}

	if cs.PrimaryAvatarKey != "" && !avatarKeyRE.MatchString(cs.PrimaryAvatarKey) {
		return nil, false
	}

	laHandle := LiveActivityHandle{
		HostID:     handle.HostID,
		RoomID:     handle.RoomID,
		EventID:    handle.EventID,
		DecisionID: handle.DecisionID,
	}
	return &LiveActivity{
		Event:          req.Event,
		Timestamp:      ts,
		DismissalDate:  dismissalDate,
		AttributesType: attrType,
		HostName:       hostName,
		Handle:         laHandle,
		ContentState: LiveActivityContentState{
			ActiveCount:       cs.ActiveCount,
			PrimaryAgentLabel: sanitizeLiveActivityLabel(cs.PrimaryAgentLabel),
			PrimaryAvatarKey:  cs.PrimaryAvatarKey,
			State:             state,
			ProgressCurrent:   cs.ProgressCurrent,
			ProgressTotal:     cs.ProgressTotal,
			NeedsYouCount:     cs.NeedsYouCount,
			RiskTier:          riskTier,
			Handle:            laHandle,
		},
	}, true
}

func liveActivityHighPriority(la *LiveActivity) bool {
	if la == nil {
		return false
	}
	return la.Event == LiveActivityEventStart ||
		la.Event == LiveActivityEventEnd ||
		la.ContentState.NeedsYouCount > 0 ||
		la.ContentState.State == "needs_you"
}

func (s *Service) handleSend(w http.ResponseWriter, r *http.Request) {
	var request sendRequest
	if json.NewDecoder(io.LimitReader(r.Body, maxBody)).Decode(&request) != nil {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	if !idRE.MatchString(request.Handle.RoomID) || !idRE.MatchString(request.Handle.EventID) ||
		(request.Handle.DecisionID != "" && !idRE.MatchString(request.Handle.DecisionID)) {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	now := s.options.Now()
	isLiveActivity := request.Kind == KindLiveActivity
	var (
		alert struct {
			level string
			body  map[string]string
		}
		liveActivity *LiveActivity
	)
	if isLiveActivity {
		var ok bool
		liveActivity, ok = validateAndSanitizeLiveActivity(request.LiveActivity, request.Handle, now)
		if !ok {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
	} else {
		var ok bool
		alert, ok = alerts[request.Kind]
		if !ok {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
	}
	if request.Ciphertext != "" && !validCiphertext(request.Ciphertext) {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	grant, err := s.open(request.Grant)
	if err != nil || grant.HostID != request.Handle.HostID {
		writeError(w, http.StatusUnauthorized, "GRANT_INVALID")
		return
	}
	if now.Unix() > grant.ExpiresAt {
		writeError(w, http.StatusGone, "GRANT_EXPIRED")
		return
	}
	provider, target, ok := parseCanonicalToken(grant.Token)
	if !ok {
		writeError(w, http.StatusUnauthorized, "GRANT_INVALID")
		return
	}
	if !isTokenAllowedForKind(grant.Token, provider, request.Kind) {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	if !s.HasBackend(provider) {
		s.options.Logger.Warn("push.backend_not_configured", "provider", provider)
		writeError(w, http.StatusServiceUnavailable, "BACKEND_NOT_CONFIGURED")
		return
	}

	digest := sha256.Sum256([]byte(grant.Token))
	digestHex := hex.EncodeToString(digest[:])
	bucketKey := "alert:" + digestHex
	perMinute, perDay := PerDevicePerMinute, PerDevicePerDay
	if isLiveActivity {
		bucketKey = "la:" + digestHex
		perMinute, perDay = LiveActivityPerDevicePerMinute, LiveActivityPerDevicePerDay
	}
	if !s.allow(s.grants, bucketKey, perMinute, perDay) {
		writeError(w, http.StatusTooManyRequests, "RATE_LIMITED")
		return
	}
	var msg Alert
	if isLiveActivity {
		title := ""
		body := ""
		if liveActivity.Event == LiveActivityEventStart {
			title = alertTitleForKind(KindLiveActivity, grant.Language)
			body = liveActivityStartAlertBody(grant.Language)
		}
		msg = Alert{
			Token:        target,
			Title:        title,
			Body:         body,
			Kind:         KindLiveActivity,
			LiveActivity: liveActivity,
		}
	} else {
		data := map[string]string{
			"kind":     request.Kind,
			"host_id":  request.Handle.HostID,
			"room_id":  request.Handle.RoomID,
			"event_id": request.Handle.EventID,
		}
		if request.Handle.DecisionID != "" {
			data["decision_id"] = request.Handle.DecisionID
		}
		if request.Ciphertext != "" {
			data["ct"] = request.Ciphertext
		}
		msg = Alert{
			Token:          target,
			Title:          alertTitleForKind(request.Kind, grant.Language),
			Body:           alertBody(request.Kind, grant.Language),
			Kind:           request.Kind,
			Level:          alert.level,
			MutableContent: request.Ciphertext != "",
			Data:           data,
		}
	}

	status, err := s.deliver(r.Context(), provider, msg)
	switch {
	case errors.Is(err, ErrBackendNotConfigured):
		s.options.Logger.Warn("push.backend_not_configured", "provider", provider)
		writeError(w, http.StatusServiceUnavailable, "BACKEND_NOT_CONFIGURED")
	case err != nil:
		s.options.Logger.Warn("push.delivery_failed", "provider", provider, "error", err)
		// A missing receipt can follow delivery. Only a known refusal
		// or a failed dial is safe for the verification sender to retry.
		var op *net.OpError
		if request.Kind == "verification" && (status == DeliveryRefused || (errors.As(err, &op) && op.Op == "dial")) {
			writeError(w, http.StatusServiceUnavailable, "DELIVERY_FAILED")
			return
		}
		writeError(w, http.StatusBadGateway, "DELIVERY_FAILED")
	case status == DeliveryGone:
		writeError(w, http.StatusGone, "DEVICE_NOT_REGISTERED")
	default:
		if liveActivity != nil {
			s.options.Logger.Info("push.delivered",
				"provider", provider,
				"kind", request.Kind,
				"event", liveActivity.Event,
				"state", liveActivity.ContentState.State,
			)
		} else {
			s.options.Logger.Info("push.delivered", "provider", provider, "kind", request.Kind)
		}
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

const maxAPNSCollapseIDBytes = 64

// pushCollapseKey derives an APNs-safe (<= 64-byte) collapseId / Android tag.
// Message alerts hash (room_id, event_id) so distinct Agent replies stack per
// Room without exceeding APNs's 64-byte apns-collapse-id limit on real IDs;
// decision and verification alerts keep "<kind>:<room_id>" when <= 64 bytes
// and hash the room ID otherwise.
func pushCollapseKey(kind, roomID, eventID string) string {
	if kind == "message" {
		sum := sha256.Sum256([]byte(roomID + "\x00" + eventID))
		return "message:" + hex.EncodeToString(sum[:16])
	}
	key := kind + ":" + roomID
	if len(key) <= maxAPNSCollapseIDBytes {
		return key
	}
	sum := sha256.Sum256([]byte(roomID))
	return kind + ":" + hex.EncodeToString(sum[:16])
}

type expoBackend struct {
	accessToken string
	url         string
	client      *http.Client
}

// Deliver sends one alert through Expo Push Service and reports whether the
// device token is gone.
func (b *expoBackend) Deliver(ctx context.Context, msg Alert) (DeliveryStatus, error) {
	if msg.Kind == KindLiveActivity {
		return DeliveryOK, errors.New("expo backend does not support liveactivity pushes")
	}
	// Message alerts stack per Room (threadId) without overwriting earlier
	// Agents' unread replies; decision and verification alerts still collapse
	// per Room and kind.
	collapseKey := pushCollapseKey(msg.Data["kind"], msg.Data["room_id"], msg.Data["event_id"])
	message := map[string]any{
		"to": msg.Token, "title": msg.Title, "body": msg.Body, "data": msg.Data,
		"sound": "default", "priority": "high",
		"collapseId": collapseKey, "tag": collapseKey, "threadId": msg.Data["room_id"],
		"interruptionLevel": msg.Level,
	}
	if msg.MutableContent {
		message["mutableContent"] = true
	}
	if msg.Data["kind"] == "verification" {
		// Do not let a provider queue the alert beyond the maximum page wait.
		message["ttl"] = int((12 * time.Hour).Seconds())
	}
	payload, err := json.Marshal([]map[string]any{message})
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
	if response.StatusCode >= 400 && response.StatusCode < 500 && response.StatusCode != http.StatusRequestTimeout {
		return DeliveryRefused, fmt.Errorf("expo answered %d", response.StatusCode)
	}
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
		return DeliveryRefused, fmt.Errorf("expo refused the alert: %s", sanitizeReason(result.Data[0].Details.Error))
	}
	if result.Data[0].Status != "ok" {
		return DeliveryOK, errors.New("expo returned an unknown receipt")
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
