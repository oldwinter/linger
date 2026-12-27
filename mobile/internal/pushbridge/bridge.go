// Package pushbridge connects native APNs/FCM push registration (via MyGo's
// push plugin) and Expo Push Tokens to TeamHub's Push Service grant lifecycle
// (`POST /v1/push/grants`, `PUT /v0/me/phone/push-grant`, and
// `PUT /v0/me/phone/push-preferences`).
package pushbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

// FirebaseConfig carries optional runtime Firebase Messaging credentials for Android.
type FirebaseConfig struct {
	ProjectID string
	AppID     string
	APIKey    string
	SenderID  string
}

// TokenKind classifies a device push registration token.
type TokenKind string

// Supported device push token classifications.
const (
	TokenKindUnknown          TokenKind = "unknown"
	TokenKindExpo             TokenKind = "expo"
	TokenKindAPNs             TokenKind = "apns"
	TokenKindAPNsLiveActivity TokenKind = "apns_liveactivity"
	TokenKindFCM              TokenKind = "fcm"
)

// TransportMode identifies the active push notification delivery transport.
type TransportMode string

// Supported push notification delivery transports.
const (
	TransportModeUnknown    TransportMode = ""
	TransportModeDirectAPNs TransportMode = "direct_apns"
	TransportModeDirectFCM  TransportMode = "direct_fcm"
	TransportModeExpo       TransportMode = "expo"
)

// ErrCodeBackendNotConfigured matches Relay Push Service's 503 error code when
// the requested push delivery backend is not enabled on the server.
const ErrCodeBackendNotConfigured = "BACKEND_NOT_CONFIGURED"

const (
	minFCMTokenBytes = 8
	maxFCMTokenBytes = 4096
)

var (
	expoTokenRE = regexp.MustCompile(`^Expo(nent)?PushToken\[[A-Za-z0-9_\-]{8,128}\]$`)
	apnsHexRE   = regexp.MustCompile(`^[0-9a-fA-F]{64,256}$`)
	fcmTokenRE  = regexp.MustCompile(`^[A-Za-z0-9_\-:.]+$`)
	hostIDRE    = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

// ErrTokenNotExpo indicates a native APNs/FCM token requires an Expo token bridge
// or an explicit ExpoPushToken before requesting a Push Service grant.
var ErrTokenNotExpo = errors.New("pushbridge: native push token requires Expo push token bridge")

// ErrMissingHostID indicates the host profile has no pinned Noise_XK host ID yet.
var ErrMissingHostID = errors.New("pushbridge: host has no relay host ID")

// ErrNoDeviceToken indicates neither Keychain nor the OS push plugin supplied a token.
var ErrNoDeviceToken = errors.New("pushbridge: no device push token available")

// ErrInvalidToken indicates the provided device push token does not match a valid
// Expo, APNs hex, or FCM registration token format.
var ErrInvalidToken = errors.New("pushbridge: invalid push token format")

// ErrBackendNotConfigured indicates the configured Push Service does not have
// credentials enabled for the requested push transport backend (HTTP 503).
var ErrBackendNotConfigured = errors.New("pushbridge: push backend is not configured")

// BackendNotConfiguredError carries structured context when a Push Service
// refuses a grant because the matching backend (APNs, FCM, or Expo) is not enabled.
type BackendNotConfiguredError struct {
	Kind           TokenKind
	ServiceURL     string
	LegacyExpoOnly bool
}

// Error returns a sanitized diagnostic description without leaking tokens.
func (e *BackendNotConfiguredError) Error() string {
	if e == nil {
		return ErrBackendNotConfigured.Error()
	}
	if e.LegacyExpoOnly {
		return fmt.Sprintf("pushbridge: push service does not support direct %s push tokens (Expo-only)", e.Kind)
	}
	if e.Kind != "" && e.Kind != TokenKindUnknown {
		return fmt.Sprintf("pushbridge: %s push backend is not configured on push service (%s)", e.Kind, ErrCodeBackendNotConfigured)
	}
	return ErrBackendNotConfigured.Error()
}

// Unwrap allows errors.Is matching against ErrBackendNotConfigured.
func (e *BackendNotConfiguredError) Unwrap() error {
	return ErrBackendNotConfigured
}

// CanonicalToken holds a validated push token normalized for Push Service grant requests.
type CanonicalToken struct {
	// Kind classifies the token as Expo, APNs, or FCM.
	Kind TokenKind
	// Canonical is the Push Service token form (ExpoPushToken[...], apns:<lowercase-hex>, or fcm:<reg-token>).
	Canonical string
	// Platform is the Push Service platform field ("expo", "ios", or "android").
	Platform string
	// Raw is the provider-native token value without apns:/fcm: routing prefixes.
	Raw string
}

// PushHandle identifies the content-free alert handle delivered by Push Service.
type PushHandle struct {
	Kind       string `json:"kind"`
	HostID     string `json:"host_id"`
	RoomID     string `json:"room_id"`
	EventID    string `json:"event_id"`
	DecisionID string `json:"decision_id,omitempty"`
}

// Provider abstracts native OS push notification registration and callbacks.
type Provider interface {
	Configure(ctx context.Context, cfg FirebaseConfig) error
	Register(ctx context.Context) (string, error)
	OnToken(fn func(token string)) (off func())
	OnMessage(fn func(data []byte)) (off func())
	OnOpened(fn func(data []byte)) (off func())
}

// TokenExchanger optionally exchanges a native APNs or FCM token for an
// ExpoPushToken[...] accepted by Expo-only Push Services.
type TokenExchanger func(ctx context.Context, kind TokenKind, rawToken string) (string, error)

// Status describes the current sanitized push registration state (never contains
// raw push tokens or sealed grants).
type Status struct {
	Enabled                 bool
	Supported               bool
	GrantActive             bool
	LiveActivityGrantActive bool
	TokenKind               TokenKind
	Transport               TransportMode
	TokenPreview            string
	ServiceURL              string
	GrantExpiresAt          string
	LastError               string
	LastErrorCode           string
}

// EffectiveTransport returns the active transport mode when known, or derives
// the default transport for the stored device token kind.
func (s Status) EffectiveTransport() TransportMode {
	if s.Transport != TransportModeUnknown {
		return s.Transport
	}
	return defaultTransportForKind(s.TokenKind)
}

func defaultTransportForKind(kind TokenKind) TransportMode {
	switch kind {
	case TokenKindAPNs, TokenKindAPNsLiveActivity:
		return TransportModeDirectAPNs
	case TokenKindFCM:
		return TransportModeDirectFCM
	case TokenKindExpo:
		return TransportModeExpo
	default:
		return TransportModeUnknown
	}
}

func isValidFCMToken(tok string) bool {
	return len(tok) >= minFCMTokenBytes && len(tok) <= maxFCMTokenBytes && fcmTokenRE.MatchString(tok)
}

// ParseToken validates raw and normalizes it into the canonical form expected by
// Relay Push Service (`apns:<lowercase-hex>`, `fcm:<reg-token>`, or `ExpoPushToken[...]`).
func ParseToken(raw string) (CanonicalToken, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return CanonicalToken{}, false
	}
	if expoTokenRE.MatchString(trimmed) {
		return CanonicalToken{
			Kind:      TokenKindExpo,
			Canonical: trimmed,
			Platform:  "expo",
			Raw:       trimmed,
		}, true
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "apns-la:") {
		hexTok := strings.TrimSpace(trimmed[len("apns-la:"):])
		if len(hexTok)%2 != 0 || !apnsHexRE.MatchString(hexTok) {
			return CanonicalToken{}, false
		}
		norm := strings.ToLower(hexTok)
		return CanonicalToken{
			Kind:      TokenKindAPNsLiveActivity,
			Canonical: "apns-la:" + norm,
			Platform:  "ios_liveactivity",
			Raw:       norm,
		}, true
	}
	if strings.HasPrefix(lower, "apns:") {
		hexTok := strings.TrimSpace(trimmed[len("apns:"):])
		if len(hexTok)%2 != 0 || !apnsHexRE.MatchString(hexTok) {
			return CanonicalToken{}, false
		}
		norm := strings.ToLower(hexTok)
		return CanonicalToken{
			Kind:      TokenKindAPNs,
			Canonical: "apns:" + norm,
			Platform:  "ios",
			Raw:       norm,
		}, true
	}
	if strings.HasPrefix(lower, "fcm:") {
		regTok := strings.TrimSpace(trimmed[len("fcm:"):])
		if !isValidFCMToken(regTok) {
			return CanonicalToken{}, false
		}
		return CanonicalToken{
			Kind:      TokenKindFCM,
			Canonical: "fcm:" + regTok,
			Platform:  "android",
			Raw:       regTok,
		}, true
	}
	if len(trimmed)%2 == 0 && apnsHexRE.MatchString(trimmed) {
		norm := strings.ToLower(trimmed)
		return CanonicalToken{
			Kind:      TokenKindAPNs,
			Canonical: "apns:" + norm,
			Platform:  "ios",
			Raw:       norm,
		}, true
	}
	if isValidFCMToken(trimmed) {
		return CanonicalToken{
			Kind:      TokenKindFCM,
			Canonical: "fcm:" + trimmed,
			Platform:  "android",
			Raw:       trimmed,
		}, true
	}
	return CanonicalToken{}, false
}

// ClassifyToken identifies whether raw is an Expo Push Token, APNs hex token,
// or FCM registration token.
func ClassifyToken(raw string) TokenKind {
	parsed, ok := ParseToken(raw)
	if !ok {
		return TokenKindUnknown
	}
	return parsed.Kind
}

// PresentError translates pushbridge and Push Service grant errors into
// localized user-facing copy (including clear 503 BACKEND_NOT_CONFIGURED hints).
func PresentError(err error) string {
	if err == nil {
		return ""
	}
	var bnc *BackendNotConfiguredError
	if errors.As(err, &bnc) {
		return backendNotConfiguredMessage(bnc.Kind)
	}
	if errors.Is(err, ErrBackendNotConfigured) || errors.Is(err, ErrTokenNotExpo) {
		return i18n.T("settings.push.err_backend_not_configured")
	}
	if errors.Is(err, ErrMissingHostID) {
		return i18n.T("settings.push.err_missing_host_id")
	}
	if errors.Is(err, ErrInvalidToken) {
		return i18n.T("settings.push.err_invalid_token")
	}
	if errors.Is(err, errors.ErrUnsupported) || errors.Is(err, ErrNoDeviceToken) {
		return i18n.T("settings.push.err_os_unsupported")
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusServiceUnavailable &&
		strings.EqualFold(strings.TrimSpace(apiErr.Code), ErrCodeBackendNotConfigured) {
		return i18n.T("settings.push.err_backend_not_configured")
	}
	return api.PresentError(err)
}

// PresentStatusHint returns a localized inline hint for recoverable push grant
// states (such as an Expo-only Push Service returning 503 BACKEND_NOT_CONFIGURED).
func PresentStatusHint(st Status) string {
	if st.GrantActive {
		return ""
	}
	if st.LastErrorCode == ErrCodeBackendNotConfigured {
		return backendNotConfiguredMessage(st.TokenKind)
	}
	return ""
}

func backendNotConfiguredMessage(kind TokenKind) string {
	switch kind {
	case TokenKindAPNs, TokenKindAPNsLiveActivity:
		return i18n.T("settings.push.err_backend_not_configured_apns")
	case TokenKindFCM:
		return i18n.T("settings.push.err_backend_not_configured_fcm")
	case TokenKindExpo:
		return i18n.T("settings.push.err_backend_not_configured_expo")
	default:
		return i18n.T("settings.push.err_backend_not_configured")
	}
}

// MaskToken returns a short, non-sensitive display preview of a push token.
func MaskToken(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) <= 10 {
		return "••••"
	}
	return string(runes[:4]) + "…" + string(runes[len(runes)-4:])
}

// MapPushLanguage maps a mobile UI locale string onto Push Service alert languages.
func MapPushLanguage(locale string) string {
	lower := strings.ToLower(strings.TrimSpace(locale))
	if strings.HasPrefix(lower, "zh") {
		return "zh-CN"
	}
	return "en"
}

// ParsePushHandle extracts a PushHandle from either a flat JSON payload (FCM /
// custom data) or an APNs payload nesting custom fields under "data".
func ParsePushHandle(raw []byte) (PushHandle, bool) {
	if len(raw) == 0 {
		return PushHandle{}, false
	}
	var top map[string]any
	if err := json.Unmarshal(raw, &top); err != nil {
		return PushHandle{}, false
	}
	extract := func(m map[string]any) PushHandle {
		str := func(key string) string {
			v, _ := m[key].(string)
			return strings.TrimSpace(v)
		}
		return PushHandle{
			Kind:       str("kind"),
			HostID:     str("host_id"),
			RoomID:     str("room_id"),
			EventID:    str("event_id"),
			DecisionID: str("decision_id"),
		}
	}
	h := extract(top)
	if h.Kind == "" && h.RoomID == "" && h.EventID == "" {
		if nested, ok := top["data"].(map[string]any); ok {
			h = extract(nested)
		}
	}
	if h.Kind == "" && h.RoomID == "" && h.EventID == "" {
		return PushHandle{}, false
	}
	return h, true
}

// Manager coordinates native push token registration, Push Service grant sealing,
// and TeamHub push-grant/push-preferences synchronization.
type Manager struct {
	cfg            *config.Store
	provider       Provider
	httpClient     *http.Client
	exchanger      TokenExchanger
	handoffTracker *HandoffProgressTracker

	mu                            sync.RWMutex
	started                       bool
	unsubs                        []func()
	status                        Status
	hostEpoch                     uint64
	supported                     bool
	onLiveActivityOpen            func(rawURI string)
	liveActivityAuthorizer        func(LiveActivityPushPayload) (generation uint64, allowed bool)
	liveActivitySessionAuthorizer func(LiveActivityPushPayload) (stamp LiveActivitySessionStamp, allowed bool)
}

// Options configures a pushbridge Manager.
type Options struct {
	ConfigStore             *config.Store
	Provider                Provider
	HTTPClient              *http.Client
	Exchanger               TokenExchanger
	AndroidProgressNotifier AndroidProgressNotifier
}

// NewManager creates a Push Bridge Manager backed by cfgStore and provider.
func NewManager(opts Options) *Manager {
	prov := opts.Provider
	if prov == nil {
		prov = defaultProvider()
	}
	m := &Manager{
		cfg:            opts.ConfigStore,
		provider:       prov,
		httpClient:     opts.HTTPClient,
		exchanger:      opts.Exchanger,
		handoffTracker: NewHandoffProgressTracker(opts.AndroidProgressNotifier, nil),
		supported:      true,
	}
	m.refreshTokenStatusLocked()
	return m
}

func (m *Manager) refreshTokenStatusLocked() {
	if m.cfg == nil {
		return
	}
	if tok, err := m.cfg.LoadDevicePushToken(); err == nil && tok != "" {
		m.status.TokenKind = ClassifyToken(tok)
		m.status.TokenPreview = MaskToken(tok)
	} else {
		m.status.TokenKind = TokenKindUnknown
		m.status.TokenPreview = ""
	}
	if !m.status.GrantActive || m.status.Transport == TransportModeUnknown {
		m.status.Transport = defaultTransportForKind(m.status.TokenKind)
	}
	m.status.Supported = m.supported || m.status.TokenPreview != ""
}

// Status returns a sanitized snapshot of current push registration state.
func (m *Manager) Status() Status {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.status
}

func (m *Manager) currentHostEpoch() uint64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.hostEpoch
}

// ResetHostStatus clears host- and workspace-scoped push grant fields while
// preserving device-level OS push capability and token metadata, and advances
// the internal epoch so in-flight grant syncs from a previous workspace cannot
// overwrite status after a workspace switch, disconnect, or expiry.
func (m *Manager) ResetHostStatus() Status {
	m.mu.Lock()
	m.hostEpoch++
	m.status.Enabled = false
	m.status.GrantActive = false
	m.status.LiveActivityGrantActive = false
	m.status.ServiceURL = ""
	m.status.GrantExpiresAt = ""
	m.status.LastError = ""
	m.status.LastErrorCode = ""
	m.status.Transport = TransportModeUnknown
	m.refreshTokenStatusLocked()
	st := m.status
	m.mu.Unlock()
	return st
}

// SetLiveActivityAuthorizer registers a workspace/session/biometric gate checked
// before any incoming liveactivity push payload reaches HandoffProgressTracker
// or AndroidProgressNotifier. The callback returns the active workspace generation
// (nonzero) and whether payload is authorized.
func (m *Manager) SetLiveActivityAuthorizer(fn func(LiveActivityPushPayload) (generation uint64, allowed bool)) {
	m.mu.Lock()
	m.liveActivityAuthorizer = fn
	m.liveActivitySessionAuthorizer = nil
	tracker := m.handoffTracker
	m.mu.Unlock()
	if tracker != nil {
		if fn == nil {
			tracker.SetSessionStampProvider(nil)
		} else {
			tracker.SetSessionStampProvider(func(hostID string) (LiveActivitySessionStamp, bool) {
				gen, allowed := fn(LiveActivityPushPayload{HostID: hostID})
				if !allowed || gen == 0 {
					return LiveActivitySessionStamp{}, false
				}
				return LiveActivitySessionStamp{WorkspaceGeneration: gen}, true
			})
		}
	}
}

// SetLiveActivitySessionAuthorizer registers a full workspace/session gate returning
// a source-captured LiveActivitySessionStamp (generation, workspace_scope, host_profile_id,
// privacy_epoch) propagated verbatim across Android progress IPC.
func (m *Manager) SetLiveActivitySessionAuthorizer(fn func(LiveActivityPushPayload) (stamp LiveActivitySessionStamp, allowed bool)) {
	m.mu.Lock()
	m.liveActivitySessionAuthorizer = fn
	m.liveActivityAuthorizer = nil
	tracker := m.handoffTracker
	m.mu.Unlock()
	if tracker != nil {
		if fn == nil {
			tracker.SetSessionStampProvider(nil)
		} else {
			tracker.SetSessionStampProvider(func(hostID string) (LiveActivitySessionStamp, bool) {
				return fn(LiveActivityPushPayload{HostID: hostID})
			})
		}
	}
}

// FenceWorkspace advances the minimum workspace generation accepted for
// liveactivity deliveries so payloads from superseded generations are discarded.
func (m *Manager) FenceWorkspace(generation uint64) {
	if m.handoffTracker != nil {
		m.handoffTracker.FenceWorkspace(generation)
	}
}

// ResetLiveActivityState clears tracked Pocket Handoff Live Activity states and
// cancels any active Android ongoing progress notifications without clearing
// host push grant metadata or invoking AppStore callbacks.
func (m *Manager) ResetLiveActivityState() {
	if m.handoffTracker != nil {
		cancelReqs, notifier := m.handoffTracker.ResetSilentStamped()
		m.handoffTracker.cancelStampedAsync(cancelReqs, notifier)
	}
}

// ResetWorkspaceState resets host-scoped push grant status and clears tracked
// Pocket Handoff Live Activity states without invoking AppStore callbacks.
func (m *Manager) ResetWorkspaceState() Status {
	st := m.ResetHostStatus()
	m.ResetLiveActivityState()
	return st
}

// ApplyLiveActivity applies payload to the HandoffProgressTracker only when
// authorized by the current workspace/session, biometric state, and generation.
func (m *Manager) ApplyLiveActivity(payload LiveActivityPushPayload) (*LiveHandoffState, bool) {
	m.mu.RLock()
	auth := m.liveActivityAuthorizer
	sessionAuth := m.liveActivitySessionAuthorizer
	epoch := m.hostEpoch
	tracker := m.handoffTracker
	m.mu.RUnlock()

	var trackerEpoch uint64
	if tracker != nil {
		trackerEpoch = tracker.ResetEpoch()
	}

	var stamp LiveActivitySessionStamp
	switch {
	case sessionAuth != nil:
		s, allowed := sessionAuth(payload)
		if !allowed || s.WorkspaceGeneration == 0 {
			return nil, false
		}
		stamp = s
	case auth != nil:
		gen, allowed := auth(payload)
		if !allowed || gen == 0 {
			return nil, false
		}
		stamp = LiveActivitySessionStamp{WorkspaceGeneration: gen}
	}
	if m.currentHostEpoch() != epoch {
		return nil, false
	}
	if tracker == nil {
		return nil, true
	}

	verify := func() bool {
		if m.currentHostEpoch() != epoch {
			return false
		}
		switch {
		case sessionAuth != nil:
			s, allowed := sessionAuth(payload)
			if !allowed || s.WorkspaceGeneration == 0 || s != stamp {
				return false
			}
		case auth != nil:
			gen, allowed := auth(payload)
			if !allowed || gen == 0 || gen != stamp.WorkspaceGeneration {
				return false
			}
		}
		return true
	}
	return tracker.ApplyFencedWithStamp(payload, trackerEpoch, stamp, verify)
}

// Start attaches OS token rotation, foreground message, and notification tap
// listeners once.
func (m *Manager) Start(onToken func(token string), onMessage func(PushHandle), onOpened func(PushHandle)) {
	m.mu.Lock()
	if m.started {
		m.mu.Unlock()
		return
	}
	m.started = true
	prov := m.provider
	m.mu.Unlock()

	if prov == nil {
		return
	}
	offToken := prov.OnToken(func(tok string) {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			return
		}
		if m.cfg != nil {
			_ = m.cfg.SaveDevicePushToken(tok)
		}
		m.mu.Lock()
		m.supported = true
		m.status.Transport = defaultTransportForKind(ClassifyToken(tok))
		m.refreshTokenStatusLocked()
		m.mu.Unlock()
		if onToken != nil {
			onToken(tok)
		}
	})
	offMsg := prov.OnMessage(func(data []byte) {
		if la, ok := ParseLiveActivityPush(data); ok {
			if _, applied := m.ApplyLiveActivity(la); !applied {
				return
			}
			if onMessage != nil {
				onMessage(PushHandle{
					Kind:       la.Kind,
					HostID:     la.HostID,
					RoomID:     la.RoomID,
					EventID:    la.EventID,
					DecisionID: la.DecisionID,
				})
			}
			return
		}
		if h, ok := ParsePushHandle(data); ok && onMessage != nil {
			onMessage(h)
		}
	})
	offOpen := prov.OnOpened(func(data []byte) {
		if la, ok := ParseLiveActivityPush(data); ok {
			if la.Event == LiveActivityEventEnd {
				_, _ = m.ApplyLiveActivity(la)
			}
			m.mu.RLock()
			openDL := m.onLiveActivityOpen
			m.mu.RUnlock()
			if uri := la.DeepLinkURI(); uri != "" && openDL != nil {
				openDL(uri)
				return
			}
		}
		if h, ok := ParsePushHandle(data); ok && onOpened != nil {
			onOpened(h)
		}
	})

	m.mu.Lock()
	m.unsubs = append(m.unsubs, offToken, offMsg, offOpen)
	m.mu.Unlock()
}

// Close unsubscribes all native push provider listeners.
func (m *Manager) Close() {
	m.mu.Lock()
	unsubs := m.unsubs
	m.unsubs = nil
	m.started = false
	m.mu.Unlock()
	for _, off := range unsubs {
		if off != nil {
			off()
		}
	}
}

// RegisterDevice requests OS notification permission and acquires a fresh
// APNs/FCM device push token, storing it strictly in SecretsBackend.
func (m *Manager) RegisterDevice(ctx context.Context, firebase *FirebaseConfig) (string, error) {
	if m.provider == nil {
		return "", errors.ErrUnsupported
	}
	epoch := m.currentHostEpoch()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if firebase != nil && strings.TrimSpace(firebase.ProjectID) != "" {
		if err := m.provider.Configure(ctx, *firebase); err != nil && !errors.Is(err, errors.ErrUnsupported) {
			return "", err
		}
	}
	tok, err := m.provider.Register(ctx)
	if err != nil {
		if errors.Is(err, errors.ErrUnsupported) {
			m.mu.Lock()
			if m.hostEpoch == epoch && ctx.Err() == nil {
				m.supported = false
				m.refreshTokenStatusLocked()
			}
			m.mu.Unlock()
		}
		return "", err
	}
	if ctx.Err() != nil || m.currentHostEpoch() != epoch {
		return "", context.Canceled
	}
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return "", errors.New("pushbridge: empty push token returned by OS")
	}
	if m.cfg != nil {
		if err := m.cfg.SaveDevicePushToken(tok); err != nil {
			return "", err
		}
	}
	m.mu.Lock()
	if m.hostEpoch != epoch || ctx.Err() != nil {
		m.mu.Unlock()
		return "", context.Canceled
	}
	m.supported = true
	m.status.Transport = defaultTransportForKind(ClassifyToken(tok))
	m.refreshTokenStatusLocked()
	m.mu.Unlock()
	return tok, nil
}

// SaveToken persists an externally obtained push token (for example an
// ExpoPushToken[...] bridge token) in SecretsBackend.
func (m *Manager) SaveToken(token string) error {
	trimmed := strings.TrimSpace(token)
	if m.cfg != nil {
		if err := m.cfg.SaveDevicePushToken(trimmed); err != nil {
			return err
		}
	}
	m.mu.Lock()
	m.status.Transport = defaultTransportForKind(ClassifyToken(trimmed))
	m.refreshTokenStatusLocked()
	m.mu.Unlock()
	return nil
}

// ResolveHostID returns the 32-char lowercase hex Relay Host ID for host.
func ResolveHostID(host config.HostProfile) string {
	id := strings.ToLower(strings.TrimSpace(host.RelayHostID))
	if hostIDRE.MatchString(id) {
		return id
	}
	if strings.TrimSpace(host.HostPublicKey) != "" {
		if pub, err := relaytransport.ParseKey(host.HostPublicKey); err == nil {
			return relaytransport.HostIDOf(pub)
		}
	}
	return ""
}

// SyncHostGrant seals a push grant for host with the Push Service and registers
// it on TeamHub via `PUT /v0/me/phone/push-grant` + `PUT /v0/me/phone/push-preferences`.
// Native iOS APNs and Android FCM tokens are submitted directly (`apns:<hex>` /
// `fcm:<reg>` plus `platform`) to self-hosted Relay Push Services, falling back
// cleanly to an optional TokenExchanger or explicit Expo Push Token when the
// Push Service only configures Expo delivery. When host.PushEnabled is false,
// any active grant is revoked instead.
func (m *Manager) SyncHostGrant(ctx context.Context, client *api.Client, host config.HostProfile, locale string) (Status, error) {
	if client == nil {
		return m.Status(), errors.New("pushbridge: API client is nil")
	}
	epoch := m.currentHostEpoch()
	serviceURL := strings.TrimRight(strings.TrimSpace(host.PushServiceURL), "/")
	if serviceURL == "" {
		serviceURL = api.DefaultPushServiceURL
	}

	if !host.PushEnabled {
		_ = client.DeletePhonePushGrant(ctx)
		_ = client.DeletePhoneLiveActivityGrant(ctx, "")
		m.mu.Lock()
		if m.hostEpoch != epoch || ctx.Err() != nil {
			m.mu.Unlock()
			return Status{}, context.Canceled
		}
		if m.cfg != nil {
			_ = m.cfg.DeletePushGrant(host.ID)
		}
		m.status.Enabled = false
		m.status.GrantActive = false
		m.status.LiveActivityGrantActive = false
		m.status.GrantExpiresAt = ""
		m.status.ServiceURL = serviceURL
		m.status.LastError = ""
		m.status.LastErrorCode = ""
		m.refreshTokenStatusLocked()
		st := m.status
		m.mu.Unlock()
		return st, nil
	}

	hostID := ResolveHostID(host)
	if hostID == "" {
		return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, ErrMissingHostID)
	}

	rawToken := ""
	if m.cfg != nil {
		rawToken, _ = m.cfg.LoadDevicePushToken()
	}
	var regErr error
	if rawToken == "" {
		regTok, err := m.RegisterDevice(ctx, nil)
		if err == nil && regTok != "" {
			rawToken = regTok
		} else {
			regErr = err
		}
	}
	if rawToken == "" {
		err := ErrNoDeviceToken
		if regErr != nil {
			err = regErr
		}
		return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, err)
	}

	parsed, ok := ParseToken(rawToken)
	if !ok {
		return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, ErrInvalidToken)
	}

	lang := MapPushLanguage(locale)
	var (
		grantResp       api.PushGrantResponse
		activeTransport TransportMode
		err             error
	)

	switch parsed.Kind {
	case TokenKindExpo:
		grantResp, err = requestExpoPushGrant(ctx, m.httpClient, serviceURL, parsed.Canonical, hostID, lang)
		if err != nil {
			return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, err)
		}
		activeTransport = TransportModeExpo

	case TokenKindAPNs, TokenKindFCM:
		grantResp, err = requestDirectPushGrant(ctx, m.httpClient, serviceURL, parsed, hostID, lang)
		if err == nil {
			activeTransport = defaultTransportForKind(parsed.Kind)
		} else if isDirectGrantFallbackError(err) {
			if m.exchanger != nil {
				exchanged, exErr := m.exchanger(ctx, parsed.Kind, parsed.Raw)
				if exErr != nil {
					return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, exErr)
				}
				if ClassifyToken(exchanged) != TokenKindExpo {
					exErr = fmt.Errorf("%w: exchanger returned non-Expo token", ErrTokenNotExpo)
					return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, exErr)
				}
				grantResp, err = requestExpoPushGrant(ctx, m.httpClient, serviceURL, exchanged, hostID, lang)
				if err != nil {
					return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, err)
				}
				activeTransport = TransportModeExpo
			} else {
				if !errors.Is(err, ErrBackendNotConfigured) {
					err = &BackendNotConfiguredError{
						Kind:           parsed.Kind,
						ServiceURL:     serviceURL,
						LegacyExpoOnly: true,
					}
				}
				return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, err)
			}
		} else {
			return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, err)
		}

	default:
		return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, ErrInvalidToken)
	}

	if err := client.PutPhonePushGrant(ctx, grantResp.Grant, serviceURL); err != nil {
		return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, err)
	}
	prefs := api.PushPreferences{
		Replies:    host.PushRepliesEnabled(),
		Decisions:  host.PushDecisionsEnabled(),
		WhenActive: host.PushWhenActive,
	}
	if err := client.PutPhonePushPreferences(ctx, prefs); err != nil {
		return m.recordErrorForEpoch(ctx, epoch, serviceURL, true, err)
	}

	// Automatic Android FCM progress fallback registration: reuse the already-sealed
	// direct FCM grant so zero extra Relay round-trip is needed, and degrade gracefully
	// if an older TeamHub host does not expose /v0/me/phone/live-activity-grant yet.
	laGrantActive := false
	if parsed.Kind == TokenKindFCM && activeTransport == TransportModeDirectFCM && strings.TrimSpace(grantResp.Grant) != "" {
		enabled := true
		if err := client.PutPhoneLiveActivityGrant(ctx, api.PhoneLiveActivityGrantRequest{
			TokenKind:      api.LiveActivityTokenKindPushToStart,
			Grant:          grantResp.Grant,
			HandoffEnabled: &enabled,
		}); err == nil {
			laGrantActive = true
		}
	}

	m.mu.Lock()
	if m.hostEpoch != epoch || ctx.Err() != nil {
		m.mu.Unlock()
		return Status{}, context.Canceled
	}
	if m.cfg != nil {
		_ = m.cfg.SavePushGrant(host.ID, grantResp.Grant)
	}
	m.status.Enabled = true
	m.status.GrantActive = true
	if laGrantActive {
		m.status.LiveActivityGrantActive = true
	}
	m.status.ServiceURL = serviceURL
	m.status.GrantExpiresAt = grantResp.ExpiresAt
	m.status.LastError = ""
	m.status.LastErrorCode = ""
	m.refreshTokenStatusLocked()
	m.status.Transport = activeTransport
	st := m.status
	m.mu.Unlock()
	return st, nil
}

// SyncHostPreferences updates only TeamHub's per-phone push switches without
// re-requesting a Push Service grant.
func (m *Manager) SyncHostPreferences(ctx context.Context, client *api.Client, host config.HostProfile) error {
	if client == nil {
		return errors.New("pushbridge: API client is nil")
	}
	return client.PutPhonePushPreferences(ctx, api.PushPreferences{
		Replies:    host.PushRepliesEnabled(),
		Decisions:  host.PushDecisionsEnabled(),
		WhenActive: host.PushWhenActive,
	})
}

func (m *Manager) recordErrorForEpoch(ctx context.Context, epoch uint64, serviceURL string, enabled bool, err error) (Status, error) {
	m.mu.Lock()
	if m.hostEpoch != epoch {
		m.mu.Unlock()
		return Status{}, context.Canceled
	}
	if ctx.Err() != nil {
		m.mu.Unlock()
		return Status{}, err
	}
	m.status.Enabled = enabled
	m.status.GrantActive = false
	m.status.ServiceURL = serviceURL
	if err != nil {
		m.status.LastError = api.RedactSensitiveErrorText(err.Error())
		m.status.LastErrorCode = extractPushErrorCode(err)
	} else {
		m.status.LastError = ""
		m.status.LastErrorCode = ""
	}
	m.refreshTokenStatusLocked()
	st := m.status
	m.mu.Unlock()
	return st, err
}

func extractPushErrorCode(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, ErrBackendNotConfigured) {
		return ErrCodeBackendNotConfigured
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		return strings.ToUpper(strings.TrimSpace(apiErr.Code))
	}
	return ""
}

func isDirectGrantFallbackError(err error) bool {
	if errors.Is(err, ErrBackendNotConfigured) {
		return true
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
		if apiErr.StatusCode == http.StatusServiceUnavailable && code == ErrCodeBackendNotConfigured {
			return true
		}
		if apiErr.StatusCode == http.StatusBadRequest && (code == "INVALID_REQUEST" || code == "") {
			return true
		}
	}
	return false
}

func requestExpoPushGrant(ctx context.Context, httpClient *http.Client, serviceURL, expoToken, hostID, language string) (api.PushGrantResponse, error) {
	resp, err := api.RequestPushGrant(ctx, httpClient, serviceURL, expoToken, hostID, language)
	if err != nil {
		var apiErr *api.APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusServiceUnavailable &&
			strings.EqualFold(strings.TrimSpace(apiErr.Code), ErrCodeBackendNotConfigured) {
			return api.PushGrantResponse{}, &BackendNotConfiguredError{
				Kind:       TokenKindExpo,
				ServiceURL: strings.TrimRight(strings.TrimSpace(serviceURL), "/"),
			}
		}
		return api.PushGrantResponse{}, err
	}
	return resp, nil
}

func requestDirectPushGrant(ctx context.Context, httpClient *http.Client, serviceURL string, tok CanonicalToken, hostID, language string) (api.PushGrantResponse, error) {
	if tok.Canonical == "" || tok.Platform == "" {
		return api.PushGrantResponse{}, ErrInvalidToken
	}
	if strings.TrimSpace(hostID) == "" {
		return api.PushGrantResponse{}, ErrMissingHostID
	}
	resp, err := api.RequestDirectPushGrant(ctx, httpClient, serviceURL, tok.Canonical, tok.Platform, hostID, language)
	if err != nil {
		var apiErr *api.APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusServiceUnavailable &&
			strings.EqualFold(strings.TrimSpace(apiErr.Code), ErrCodeBackendNotConfigured) {
			base := strings.TrimRight(strings.TrimSpace(serviceURL), "/")
			if base == "" {
				base = api.DefaultPushServiceURL
			}
			return api.PushGrantResponse{}, &BackendNotConfiguredError{
				Kind:       tok.Kind,
				ServiceURL: base,
			}
		}
		return api.PushGrantResponse{}, err
	}
	return resp, nil
}

func parsePushServiceError(statusCode int, raw []byte) *api.APIError {
	var envelope struct {
		Error *api.APIError `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err == nil && envelope.Error != nil {
		envelope.Error.StatusCode = statusCode
		envelope.Error.Message = truncateUTF8Bytes(api.RedactSensitiveErrorText(strings.TrimSpace(envelope.Error.Message)), 240)
		return envelope.Error
	}
	msg := truncateUTF8Bytes(api.RedactSensitiveErrorText(strings.TrimSpace(string(raw))), 240)
	return &api.APIError{
		StatusCode: statusCode,
		Code:       http.StatusText(statusCode),
		Message:    msg,
	}
}

// truncateUTF8Bytes returns the longest valid UTF-8 prefix of s whose byte
// length does not exceed maxBytes, stopping cleanly on a rune boundary.
func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "\uFFFD")
	}
	if len(s) <= maxBytes {
		return s
	}
	end := 0
	for i, r := range s {
		n := utf8.RuneLen(r)
		if i+n > maxBytes {
			break
		}
		end = i + n
	}
	return s[:end]
}
