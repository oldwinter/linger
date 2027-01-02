package corebridge

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/deeplink"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/qrscan"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/updater"
	"github.com/oldwinter/linger/mobile/internal/voice"
)

const (
	defaultDispatchTimeout = 30 * time.Second
	maxQRDecodeGrayDim     = 4096
	maxQRDecodeGrayBytes   = 12 * 1024 * 1024
	maxQRDecodeImageBytes  = 16 * 1024 * 1024
	maxQRDecodedTextBytes  = 4096
)

// Runtime owns one isolated AppStore and host-adapter lifecycle inside the process.
type activeVoiceLease struct {
	id        uint64
	sessionID string
	scope     string
	hostID    string
	client    *api.Client
	ctx       context.Context
	cancel    context.CancelFunc
}

type Runtime struct {
	cfg            StartConfig
	host           HostBridge
	cfgStore       *config.Store
	store          *state.AppStore
	pushProv       *hostPushProvider
	media          *mediaCache
	workspaceMedia map[string]*mediaCache
	coalescer      *notifyCoalescer

	baseCtx    context.Context
	baseCancel context.CancelFunc

	mu                        sync.RWMutex
	closed                    bool
	inflight                  sync.WaitGroup
	systemDark                bool
	osLocale                  string
	httpClient                *http.Client
	terminalPollInterval      time.Duration
	demo                      *demoState
	demoSessionGen            uint64
	work                      *workActionState
	createAttempts            map[string]*pendingHelperCreateAttempt
	handoffAttempts           map[string]*pendingGoalHandoffAttempt
	activeVoice               *activeVoiceLease
	nextVoiceLeaseID          uint64
	demoEdgeFenceGen          atomic.Uint64
	demoEdgeStreamMu          sync.Mutex
	demoEdgeStreamClosed      bool
	demoEdgeStream            *demoEdgeStreamHandle
	demoEdgePump              *demoEdgeStreamPump
	demoEdgeProducersInFlight int
	demoEdgeProducerWG        sync.WaitGroup
	nextDemoEdgeStreamID      uint64
	stopOnce                  sync.Once
}

// Start boots the Linger shared Go core from JSON StartConfig and attaches host.
func Start(cfgJSON []byte, host HostBridge) (*Runtime, error) {
	return StartWithOptions(cfgJSON, host, StartOptions{})
}

// StartWithOptions boots the core with optional Go-side test/embedding hooks.
func StartWithOptions(cfgJSON []byte, host HostBridge, opts StartOptions) (*Runtime, error) {
	var cfg StartConfig
	if len(strings.TrimSpace(string(cfgJSON))) > 0 {
		if err := json.Unmarshal(cfgJSON, &cfg); err != nil {
			return nil, fmt.Errorf("corebridge: parse start config: %w", err)
		}
	}
	dataDir := strings.TrimSpace(cfg.DataDir)
	cacheDir := strings.TrimSpace(cfg.CacheDir)
	if cacheDir == "" && dataDir != "" {
		cacheDir = filepath.Join(dataDir, "cache")
	}
	if dataDir != "" {
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return nil, fmt.Errorf("corebridge: create data dir: %w", err)
		}
	}

	var prefsBackend config.PreferencesBackend
	if cfg.UseHostPrefs && host != nil {
		prefsBackend = hostPrefsBackend{host: host}
	} else if dataDir != "" {
		prefsBackend = config.NewFilePreferencesBackend(filepath.Join(dataDir, "preferences.json"))
	} else {
		prefsBackend = config.NewMemoryPreferencesBackend()
	}

	var secretsBackend config.SecretsBackend
	if host != nil {
		secretsBackend = hostSecretsBackend{host: host}
	} else {
		secretsBackend = config.NewMemorySecretsBackend()
	}

	cfgStore := config.NewStore(prefsBackend, secretsBackend)

	appVersion := strings.TrimSpace(cfg.AppVersion)
	if appVersion != "" {
		updater.SetRuntimeVersionFunc(func() string { return appVersion })
	}

	mediaDir := cacheDir
	if mediaDir == "" {
		mediaDir = filepath.Join(os.TempDir(), "lingerx-corebridge")
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	rt := &Runtime{
		cfg:                  cfg,
		host:                 host,
		cfgStore:             cfgStore,
		pushProv:             newHostPushProvider(host),
		media:                newMediaCache(filepath.Join(mediaDir, "demo-v1")),
		baseCtx:              baseCtx,
		baseCancel:           baseCancel,
		systemDark:           cfg.IsDark,
		osLocale:             strings.TrimSpace(cfg.Locale),
		terminalPollInterval: opts.TerminalPollInterval,
	}
	if cfg.DemoMode {
		rt.demo = newDemoState()
	}

	rt.coalescer = newNotifyCoalescer(opts.CoalesceWindow, func(rev uint64, dirty []string) {
		rt.emitEvent(EventEnvelope{
			Type:  "snapshot.changed",
			Rev:   rev,
			Dirty: dirty,
		})
	})

	i18n.SetSystemLocaleFunc(func() string {
		rt.mu.RLock()
		loc := rt.osLocale
		rt.mu.RUnlock()
		return loc
	})
	i18n.SetPreference(cfgStore.Preferences().Language)

	updPlatform := hostUpdaterPlatform{
		host:        host,
		appVersion:  appVersion,
		versionCode: cfg.VersionCode,
		cacheDir:    cacheDir,
	}
	updMgr := updater.NewManager(updater.Options{
		Platform: updPlatform,
		CacheDir: cacheDir,
		LoadPrefs: func() config.UpdatePreferences {
			return cfgStore.Preferences().Updates
		},
		SavePrefs: func(u config.UpdatePreferences) error {
			p := cfgStore.Preferences()
			p.Updates = u
			return cfgStore.SetPreferences(p)
		},
		OnChange: func(_ updater.Snapshot) {
			rt.coalescer.MarkDirty("core", "settings")
		},
	})

	var progressNotifier pushbridge.AndroidProgressNotifier
	if host != nil && strings.EqualFold(strings.TrimSpace(cfg.Platform), "android") {
		progressNotifier = hostAndroidProgressNotifier{host: host}
	}
	rt.store = state.NewAppStore(state.Options{
		ConfigStore:             cfgStore,
		AttachmentCacheDir:      cacheDir,
		DataDir:                 dataDir,
		DeviceName:              strings.TrimSpace(cfg.DeviceName),
		CacheOpener:             opts.CacheOpener,
		OnPocketSync:            rt.syncPendingPocket,
		Updater:                 updMgr,
		PushProvider:            rt.pushProv,
		PushHTTPClient:          opts.PushHTTPClient,
		AndroidProgressNotifier: progressNotifier,
		OnNotify: func() {
			rt.coalescer.MarkDirty("core", "hosts", "discovered", "rooms", "live", "work", "library", "helpers", "settings")
		},
		OnNavigate: func(tab int, path string) {
			rt.emitEvent(EventEnvelope{
				Type: "nav.replace",
				Rev:  rt.coalescer.Rev(),
				Data: map[string]any{
					"tab":  tab,
					"path": path,
				},
			})
		},
		OnHTTPClientReady: func(client *http.Client) {
			rt.mu.Lock()
			rt.httpClient = client
			rt.mu.Unlock()
		},
		OnHapticsChanged: func(enabled bool) {
			rt.emitEvent(EventEnvelope{
				Type: "haptics.changed",
				Rev:  rt.coalescer.Rev(),
				Data: map[string]any{"enabled": enabled},
			})
		},
		OnRouteEvent: func(ev relaytransport.RouteEvent) { rt.emitRouteChanged(ev) },
	})

	rt.store.SetOnThemeChanged(func(pref config.ThemePreference) {
		rt.emitEvent(EventEnvelope{
			Type: "theme.changed",
			Rev:  rt.coalescer.Rev(),
			Data: map[string]any{"theme": pref},
		})
	})
	rt.store.SetOnLanguageChanged(func(pref config.LanguagePreference) {
		resolved := i18n.ActiveLocale()
		rt.emitEvent(EventEnvelope{
			Type: "locale.changed",
			Rev:  rt.coalescer.Rev(),
			Data: map[string]any{
				"preference": pref,
				"locale":     resolved,
			},
		})
	})
	rt.store.SetOnMessageRetracted(func(ev state.RetractedMessageEvent) {
		dirty := []string{"core", "rooms", "live", "room:" + ev.RoomID}
		rt.coalescer.MarkDirty(dirty...)
		rt.emitEvent(EventEnvelope{
			Type:  "message.retracted",
			Rev:   rt.coalescer.Rev(),
			Dirty: dirty,
			Data:  toRetractedMessageEventDTO(ev),
		})
	})
	rt.store.SetOnEdgeStreamEvent(rt.emitEdgeStreamEvent)

	if cfg.StartDiscovery && !cfg.DemoMode {
		rt.store.StartDiscovery(baseCtx)
	}
	if !cfg.DemoMode {
		rt.store.StartPushBridge()
		if cfg.AutoConnect {
			if ah, ok := cfgStore.ActiveHost(); ok && rt.beginOp() {
				go func(hostID string) {
					defer rt.inflight.Done()
					if baseCtx.Err() != nil {
						return
					}
					_ = rt.store.AutoConnectHost(baseCtx, hostID)
				}(ah.ID)
			}
		}
	}

	return rt, nil
}

func (r *Runtime) beginOp() bool {
	r.mu.RLock()
	if r.closed {
		r.mu.RUnlock()
		return false
	}
	r.inflight.Add(1)
	r.mu.RUnlock()
	return true
}

// Stop gracefully shuts down all goroutines, streams, timers, and storage handles.
// Stop is a blocking drain barrier: it waits until all in-flight Dispatch,
// Snapshot, emitEvent (HostBridge.OnEvent), coalescer, and demo stream pump
// callbacks return before completing. HostBridge.OnEvent callbacks may
// synchronously invoke Dispatch (including demo.disable, host.disconnect, and
// edge.*) without deadlocking, and must invoke Stop off-callback (for example
// on a separate goroutine or host teardown thread).
func (r *Runtime) Stop() error {
	if r == nil {
		return nil
	}
	r.stopOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		r.host = nil
		r.demoSessionGen++
		var prevLeaseCancel context.CancelFunc
		if r.activeVoice != nil {
			prevLeaseCancel = r.activeVoice.cancel
			r.activeVoice = nil
		}
		r.mu.Unlock()
		if prevLeaseCancel != nil {
			prevLeaseCancel()
		}
		r.baseCancel()
		r.closeDemoEdgeStreams()

		r.inflight.Wait()
		if r.coalescer != nil {
			r.coalescer.Close()
		}
		if r.store != nil {
			if upd := r.store.Updater(); upd != nil {
				upd.Close()
			}
			r.store.StopDiscovery()
			r.store.StopPushBridge()
			r.store.Close()
		}
	})
	return nil
}

// Store returns the underlying state.AppStore for Go-level integration tests.
func (r *Runtime) Store() *state.AppStore {
	if r == nil {
		return nil
	}
	return r.store
}

// emitEvent delivers asynchronous notifications while holding r.inflight so
// Runtime.Stop() drains all in-flight HostBridge.OnEvent callbacks before
// returning. Shutdown fences new deliveries atomically via r.closed and r.host.
func (r *Runtime) emitEvent(ev EventEnvelope) {
	if r == nil {
		return
	}
	r.mu.RLock()
	if r.closed || r.host == nil {
		r.mu.RUnlock()
		return
	}
	host := r.host
	r.inflight.Add(1)
	r.mu.RUnlock()
	defer r.inflight.Done()
	if raw := marshalEvent(ev); len(raw) > 0 {
		host.OnEvent(raw)
	}
}

// Raw fields distinguish legacy requests from explicitly empty, null or
// incomplete native stamps. Both actions and snapshots use the same check.
type workspaceStamp struct {
	Scope      json.RawMessage `json:"workspace_scope"`
	Generation json.RawMessage `json:"workspace_generation"`
}

func (w workspaceStamp) matches(scope string, generation uint64) bool {
	if w.Scope == nil && w.Generation == nil {
		return true
	}
	var expected string
	var epoch uint64
	return scope != "" && generation != 0 && json.Unmarshal(w.Scope, &expected) == nil &&
		json.Unmarshal(w.Generation, &epoch) == nil && scope == expected && generation == epoch
}

func (w workspaceStamp) matchesLeaseScope(scope string) bool {
	if strings.TrimSpace(scope) == "" || w.Scope == nil || w.Generation == nil {
		return false
	}
	var expected string
	var epoch uint64
	return json.Unmarshal(w.Scope, &expected) == nil &&
		json.Unmarshal(w.Generation, &epoch) == nil &&
		expected == scope && epoch != 0
}

func (r *Runtime) setActiveVoiceLease(sessionID, scope, hostID string, client *api.Client) {
	id := strings.TrimSpace(sessionID)
	sc := strings.TrimSpace(scope)
	hid := strings.TrimSpace(hostID)
	if id == "" || sc == "" || hid == "" || client == nil {
		return
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	var prevCancel context.CancelFunc
	if r.activeVoice != nil {
		prevCancel = r.activeVoice.cancel
	}
	r.nextVoiceLeaseID++
	leaseCtx, leaseCancel := context.WithCancel(r.baseCtx)
	r.activeVoice = &activeVoiceLease{
		id:        r.nextVoiceLeaseID,
		sessionID: id,
		scope:     sc,
		hostID:    hid,
		client:    client,
		ctx:       leaseCtx,
		cancel:    leaseCancel,
	}
	r.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
}

func (r *Runtime) clearActiveVoiceLease(sessionID string) {
	id := strings.TrimSpace(sessionID)
	r.mu.Lock()
	var prevCancel context.CancelFunc
	if r.activeVoice != nil && (id == "" || r.activeVoice.sessionID == id) {
		prevCancel = r.activeVoice.cancel
		r.activeVoice = nil
	}
	r.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
}

func (r *Runtime) clearActiveVoiceLeaseByID(leaseID uint64) {
	if leaseID == 0 {
		return
	}
	r.mu.Lock()
	var prevCancel context.CancelFunc
	if r.activeVoice != nil && r.activeVoice.id == leaseID {
		prevCancel = r.activeVoice.cancel
		r.activeVoice = nil
	}
	r.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
}

// dispatchVoiceRefreshToken enforces a matching live activeVoiceLease (exact
// lease.id, sessionID, scope, hostID, client) BOTH before and after HTTP IO
// for ALL voice.refreshToken calls — including unstamped/legacy callers — so
// ended or replaced voice calls can never return a LiveKit grant.
func (r *Runtime) dispatchVoiceRefreshToken(
	ctx context.Context,
	payload json.RawMessage,
	stamp workspaceStamp,
) (any, string, error) {
	var p struct {
		SessionID string `json:"session_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	sessionID := strings.TrimSpace(p.SessionID)
	if sessionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: voice.refreshToken requires session_id")
	}
	hasStamp := stamp.Scope != nil || stamp.Generation != nil
	r.mu.RLock()
	lease := r.activeVoice
	r.mu.RUnlock()
	if lease == nil || lease.sessionID != sessionID || lease.scope == "" || lease.hostID == "" || lease.client == nil {
		if hasStamp {
			session := r.store.OutboxSession()
			if !stamp.matches(session.Scope, session.Generation) {
				return nil, "WORKSPACE_CHANGED", context.Canceled
			}
		}
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", context.Canceled
		}
		return nil, "VOICE_LEASE_REVOKED", context.Canceled
	}
	if hasStamp && !stamp.matchesLeaseScope(lease.scope) {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	client, activeEndpoint, connCtx, ok := r.store.ClientForActiveVoice(lease.scope, lease.hostID, lease.client)
	if !ok {
		r.clearActiveVoiceLeaseByID(lease.id)
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", context.Canceled
		}
		return nil, "VOICE_LEASE_REVOKED", context.Canceled
	}
	callCtx, callCancel := context.WithCancel(ctx)
	stopLease := context.AfterFunc(lease.ctx, callCancel)
	var stopConn func() bool
	if connCtx != nil {
		stopConn = context.AfterFunc(connCtx, callCancel)
	}
	defer func() {
		if stopConn != nil {
			_ = stopConn()
		}
		_ = stopLease()
		callCancel()
	}()

	cred, err := client.CreateVoiceSessionCredential(callCtx, sessionID)
	if err != nil {
		return nil, "", err
	}
	r.mu.RLock()
	cur := r.activeVoice
	sameLease := !r.closed && cur != nil &&
		cur.id == lease.id &&
		cur.sessionID == lease.sessionID &&
		cur.scope == lease.scope &&
		cur.hostID == lease.hostID &&
		cur.client == lease.client
	r.mu.RUnlock()
	if !sameLease || lease.ctx.Err() != nil || callCtx.Err() != nil {
		return nil, "VOICE_LEASE_REVOKED", context.Canceled
	}
	_, curEndpoint, _, stillValid := r.store.ClientForActiveVoice(lease.scope, lease.hostID, lease.client)
	if !stillValid {
		r.clearActiveVoiceLeaseByID(lease.id)
		return nil, "VOICE_LEASE_REVOKED", context.Canceled
	}
	if curEndpoint != "" {
		activeEndpoint = curEndpoint
	}
	if err := voice.ValidateLiveKitEndpoint(cred.Endpoint, activeEndpoint); err != nil {
		return nil, "INVALID_LIVEKIT_ENDPOINT", err
	}
	return cred, "", nil
}

// tryDispatchActiveVoiceLease allows strictly scoped `voice.endSession`
// operations for the live voice session lease established by
// `voice.prepareSession` while biometric lock is active or across same-owner
// workspace generation increments (e.g. G7 -> G9). All other actions, unknown
// session IDs, empty scopes, cross-scope/cross-account stamps, disconnected
// hosts, replaced leases, and expired sessions fail closed.
func (r *Runtime) tryDispatchActiveVoiceLease(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
	stamp workspaceStamp,
) (bool, any, string, error) {
	if actionType != "voice.endSession" {
		return false, nil, "", nil
	}
	var p struct {
		SessionID string `json:"session_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return false, nil, "", nil
	}
	sessionID := strings.TrimSpace(p.SessionID)
	if sessionID == "" {
		return false, nil, "", nil
	}
	r.mu.RLock()
	lease := r.activeVoice
	r.mu.RUnlock()
	if lease == nil || lease.sessionID != sessionID || lease.scope == "" || lease.hostID == "" || lease.client == nil {
		return false, nil, "", nil
	}
	hasStamp := stamp.Scope != nil || stamp.Generation != nil
	if hasStamp && !stamp.matchesLeaseScope(lease.scope) {
		return false, nil, "", nil
	}
	client, _, connCtx, ok := r.store.ClientForActiveVoice(lease.scope, lease.hostID, lease.client)
	if !ok {
		r.clearActiveVoiceLeaseByID(lease.id)
		return false, nil, "", nil
	}
	callCtx, callCancel := context.WithCancel(ctx)
	stopLease := context.AfterFunc(lease.ctx, callCancel)
	var stopConn func() bool
	if connCtx != nil {
		stopConn = context.AfterFunc(connCtx, callCancel)
	}
	defer func() {
		if stopConn != nil {
			_ = stopConn()
		}
		_ = stopLease()
		callCancel()
	}()

	sess, err := client.CloseVoiceSession(callCtx, sessionID)
	if err != nil {
		return true, nil, "", err
	}
	r.clearActiveVoiceLeaseByID(lease.id)
	return true, map[string]any{"closed": true, "session": sess}, "", nil
}

// Dispatch executes one JSON ActionRequest against the core runtime and always
// returns a valid JSON ActionResponse envelope.
func (r *Runtime) Dispatch(actionJSON []byte) ([]byte, error) {
	if r == nil {
		return r.encodeActionErr("", "NOT_STARTED", "corebridge runtime is nil"), errors.New("corebridge: runtime is nil")
	}
	if !r.beginOp() {
		return r.encodeActionErr("", "STOPPED", "corebridge runtime is stopped"), errors.New("corebridge: runtime is stopped")
	}
	defer r.inflight.Done()

	var wire struct {
		ActionRequest
		Scope      json.RawMessage `json:"workspace_scope"`
		Generation json.RawMessage `json:"workspace_generation"`
	}
	if err := json.Unmarshal(actionJSON, &wire); err != nil {
		return r.encodeActionErr("", "INVALID_JSON", err.Error()), err
	}
	req := wire.ActionRequest
	req.Type = strings.TrimSpace(req.Type)
	if req.Type == "" {
		err := errors.New("corebridge: action type is required")
		return r.encodeActionErr(req.ID, "INVALID_ACTION", err.Error()), err
	}

	ctx, cancel := context.WithTimeout(r.baseCtx, dispatchTimeout(req.Type))
	defer cancel()

	session := r.store.OutboxSession()
	r.mu.RLock()
	demoAtStart := r.demo != nil
	demoGenAtStart := r.demoSessionGen
	r.mu.RUnlock()
	scoped := workspaceAction(req.Type) && !demoAtStart
	stamp := workspaceStamp{wire.Scope, wire.Generation}
	if req.Type == "voice.refreshToken" && !r.hasDemo() {
		data, code, err := r.dispatchVoiceRefreshToken(ctx, req.Payload, stamp)
		if err != nil {
			if code == "" {
				code = classifyErrorCode(err)
			}
			return r.encodeActionErr(req.ID, code, err.Error(), data), err
		}
		rev := r.coalescer.Rev()
		out, mErr := json.Marshal(ActionResponse{
			V:    SchemaVersion,
			ID:   req.ID,
			OK:   true,
			Rev:  rev,
			Data: data,
		})
		if mErr != nil {
			return r.encodeActionErr(req.ID, "MARSHAL_ERROR", mErr.Error()), mErr
		}
		return out, nil
	}
	if req.Type == "voice.endSession" && !r.hasDemo() {
		if handled, data, code, err := r.tryDispatchActiveVoiceLease(ctx, req.Type, req.Payload, stamp); handled {
			if err != nil {
				if code == "" {
					code = classifyErrorCode(err)
				}
				return r.encodeActionErr(req.ID, code, err.Error(), data), err
			}
			rev := r.coalescer.Rev()
			out, mErr := json.Marshal(ActionResponse{
				V:    SchemaVersion,
				ID:   req.ID,
				OK:   true,
				Rev:  rev,
				Data: data,
			})
			if mErr != nil {
				return r.encodeActionErr(req.ID, "MARSHAL_ERROR", mErr.Error()), mErr
			}
			return out, nil
		}
	}
	if !stamp.matches(session.Scope, session.Generation) {
		return r.encodeActionErr(req.ID, "WORKSPACE_CHANGED", "workspace changed"), context.Canceled
	}
	if scoped {
		if r.store.IsBiometricLocked() {
			return r.encodeActionErr(req.ID, "BIOMETRIC_LOCKED", "workspace locked"), context.Canceled
		}
		var release context.CancelFunc
		ctx, release = session.Bind(ctx)
		defer release()
	}
	ctx = withDemoSessionSnapshot(ctx, demoSessionSnapshot{
		inDemo:     demoAtStart,
		sessionGen: demoGenAtStart,
	})
	data, code, err := r.dispatchAction(ctx, req.Type, req.Payload)
	if scoped {
		current := r.store.OutboxSession()
		lockedNow := r.store.IsBiometricLocked()
		if lockedNow || session.Generation != current.Generation || session.Scope != current.Scope {
			if req.Type == "voice.prepareSession" {
				if prepared, ok := data.(VoicePreparedSessionDTO); ok && prepared.SessionID != "" {
					r.clearActiveVoiceLease(prepared.SessionID)
					if session.Client != nil {
						closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
						_, _ = session.Client.CloseVoiceSession(closeCtx, prepared.SessionID)
						closeCancel()
					}
				}
			}
			if lockedNow {
				return r.encodeActionErr(req.ID, "BIOMETRIC_LOCKED", "workspace locked"), context.Canceled
			}
			return r.encodeActionErr(req.ID, "WORKSPACE_CHANGED", "workspace changed"), context.Canceled
		}
	}
	if err != nil {
		if code == "" {
			code = classifyErrorCode(err)
		}
		return r.encodeActionErr(req.ID, code, err.Error(), data), err
	}
	rev := r.coalescer.Rev()
	out, mErr := json.Marshal(ActionResponse{
		V:    SchemaVersion,
		ID:   req.ID,
		OK:   true,
		Rev:  rev,
		Data: data,
	})
	if mErr != nil {
		return r.encodeActionErr(req.ID, "MARSHAL_ERROR", mErr.Error()), mErr
	}
	return out, nil
}

func (r *Runtime) dispatchAction(ctx context.Context, actionType string, payload json.RawMessage) (any, string, error) {
	switch actionType {
	// --- Demo mode toggle / seeding ---
	case "demo.enable":
		r.mu.Lock()
		if r.demo == nil {
			r.demo = newDemoState()
		}
		r.demoSessionGen++
		var prevLeaseCancel context.CancelFunc
		if r.activeVoice != nil {
			prevLeaseCancel = r.activeVoice.cancel
			r.activeVoice = nil
		}
		var prevDemoStreamCancel context.CancelFunc
		r.demoEdgeStreamMu.Lock()
		r.demoEdgeFenceGen.Add(1)
		if handle := r.demoEdgeStream; handle != nil {
			handle.superseded = true
			prevDemoStreamCancel = handle.cancel
			r.demoEdgeStream = nil
		}
		if r.demoEdgePump != nil {
			r.demoEdgePump.queue = nil
			r.demoEdgePump.cond.Broadcast()
		}
		r.demoEdgeStreamMu.Unlock()
		r.mu.Unlock()
		if prevDemoStreamCancel != nil {
			prevDemoStreamCancel()
		}
		if prevLeaseCancel != nil {
			prevLeaseCancel()
		}
		r.coalescer.MarkDirty("core", "hosts", "discovered", "rooms", "live", "work", "library", "settings")
		return map[string]any{"demo_mode": true}, "", nil

	case "demo.disable":
		r.disableDemoIfActive()
		r.coalescer.MarkDirty("core", "hosts", "discovered", "rooms", "live", "work", "library", "settings")
		return map[string]any{"demo_mode": false}, "", nil

	// --- Lifecycle ---
	case "lifecycle.setOnline":
		var p struct {
			Online bool `json:"online"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.store.SetOnline(p.Online)
		r.coalescer.MarkDirty("core")
		return map[string]any{"online": p.Online}, "", nil

	case "lifecycle.setSuspended":
		var p struct {
			Suspended bool `json:"suspended"`
			DeferLock bool `json:"defer_lock"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.store.SetSuspendedWithLock(p.Suspended, !p.DeferLock)
		if !p.Suspended {
			if upd := r.store.Updater(); upd != nil {
				go upd.OnAppResumed(r.baseCtx)
			}
		}
		r.coalescer.MarkDirty("core")
		return map[string]any{
			"suspended":        p.Suspended,
			"biometric_locked": r.store.IsBiometricLocked(),
		}, "", nil

	case "lifecycle.setLocale":
		var p struct {
			Locale string `json:"locale"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.mu.Lock()
		r.osLocale = strings.TrimSpace(p.Locale)
		r.mu.Unlock()
		changed, resolved := i18n.RefreshSystemLocale(p.Locale)
		if changed {
			r.coalescer.MarkDirty("core", "settings")
		}
		return map[string]any{"changed": changed, "locale": resolved}, "", nil

	case "lifecycle.setSystemDark":
		var p struct {
			IsDark bool `json:"is_dark"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.mu.Lock()
		r.systemDark = p.IsDark
		r.mu.Unlock()
		r.coalescer.MarkDirty("core")
		return map[string]any{"is_dark": p.IsDark}, "", nil

	case "lifecycle.openUrl":
		var p struct {
			URL string `json:"url"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if len(p.URL) > deeplink.MaxURILength {
			return nil, "INVALID_DEEP_LINK", fmt.Errorf("%w (oversized: URI exceeds max length)", deeplink.ErrInvalidURI)
		}
		link, err := deeplink.Parse(p.URL)
		if err != nil {
			return nil, "INVALID_DEEP_LINK", err
		}
		if link.Kind == deeplink.KindPair {
			r.store.SetPendingPairURI(p.URL)
		} else {
			r.store.SetPendingDeepLink(p.URL)
		}
		r.coalescer.MarkDirty("core")
		return map[string]any{"kind": link.Kind, "raw_uri": link.RawURI}, "", nil

	case "lifecycle.consumePendingPairUri":
		uri := r.store.ConsumePendingPairURI()
		return map[string]any{"uri": uri}, "", nil

	case "lifecycle.consumePendingDeepLink":
		uri := r.store.ConsumePendingDeepLink()
		return map[string]any{"uri": uri}, "", nil

	case "lifecycle.setBiometricLocked":
		var p struct {
			Locked bool `json:"locked"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.store.SetBiometricLocked(p.Locked)
		r.coalescer.MarkDirty("core")
		return map[string]any{"locked": p.Locked}, "", nil

	case "lifecycle.setNotificationPrivacyEpoch":
		var p struct {
			PrivacyEpoch uint64 `json:"privacy_epoch"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.store.SetNotificationPrivacyEpoch(p.PrivacyEpoch)
		return map[string]any{"privacy_epoch": p.PrivacyEpoch}, "", nil

	case "lifecycle.setActiveTab":
		var p struct {
			Tab int `json:"tab"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.store.SetActiveTab(p.Tab)
		r.coalescer.MarkDirty("core")
		return map[string]any{"active_tab": p.Tab}, "", nil

	case "lifecycle.clearError":
		r.store.ClearTransientError()
		r.coalescer.MarkDirty("core")
		return map[string]any{"cleared": true}, "", nil

	// --- Discovery ---
	case "discovery.start":
		r.store.StartDiscovery(r.baseCtx)
		return map[string]any{"started": true}, "", nil

	case "discovery.stop":
		r.store.StopDiscovery()
		return map[string]any{"stopped": true}, "", nil

	// --- Offline QR decoding (CameraX Y-plane / PNG / JPEG, zero GMS) ---
	case "qr.decodeGray":
		var p struct {
			Width      int    `json:"width"`
			Height     int    `json:"height"`
			LumaBase64 string `json:"luma_base64"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if p.Width <= 0 || p.Height <= 0 {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: qr.decodeGray requires positive width and height")
		}
		if p.Width > maxQRDecodeGrayDim || p.Height > maxQRDecodeGrayDim {
			return nil, "FRAME_TOO_LARGE", qrscan.ErrFrameTooLarge
		}
		needed := int64(p.Width) * int64(p.Height)
		if needed > maxQRDecodeGrayBytes {
			return nil, "FRAME_TOO_LARGE", qrscan.ErrFrameTooLarge
		}
		luma, code, err := decodeBoundedBase64(p.LumaBase64, maxQRDecodeGrayBytes)
		if err != nil {
			return nil, code, err
		}
		if int64(len(luma)) < needed {
			return nil, "INVALID_PAYLOAD", qrscan.ErrEmptyFrame
		}
		text, err := qrscan.DecodeGray(p.Width, p.Height, luma[:int(needed)])
		if errors.Is(err, qrscan.ErrNoQRCode) {
			return QRDecodeResultDTO{Found: false}, "", nil
		}
		if err != nil {
			if errors.Is(err, qrscan.ErrFrameTooLarge) {
				return nil, "FRAME_TOO_LARGE", err
			}
			return nil, "INVALID_PAYLOAD", err
		}
		return classifyQRPayload(text), "", nil

	case "qr.decodeImage":
		var p struct {
			ImageBase64 string `json:"image_base64"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		raw, code, err := decodeBoundedBase64(p.ImageBase64, maxQRDecodeImageBytes)
		if err != nil {
			return nil, code, err
		}
		if len(raw) == 0 {
			return nil, "INVALID_PAYLOAD", qrscan.ErrEmptyFrame
		}
		text, err := qrscan.DecodeBytes(raw)
		if errors.Is(err, qrscan.ErrNoQRCode) {
			return QRDecodeResultDTO{Found: false}, "", nil
		}
		if err != nil {
			if errors.Is(err, qrscan.ErrFrameTooLarge) {
				return nil, "FRAME_TOO_LARGE", err
			}
			return nil, "INVALID_IMAGE", err
		}
		return classifyQRPayload(text), "", nil

	// --- Pairing & Auth ---
	case "pair.withUri":
		var p struct {
			URI            string `json:"uri"`
			AllowPlainHTTP bool   `json:"allow_plain_http"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if _, rErr := discovery.ParseRelayPairingURI(p.URI); rErr == nil {
			host, err := r.store.PairWithRelayURI(ctx, p.URI)
			if err != nil {
				return nil, "", err
			}
			r.disableDemoIfActive()
			r.coalescer.MarkDirty("core", "hosts", "rooms", "live", "settings")
			return map[string]any{"host": host, "mode": "relay"}, "", nil
		}
		host, err := r.store.PairWithURI(ctx, p.URI, p.AllowPlainHTTP)
		if err != nil {
			return nil, "", err
		}
		r.disableDemoIfActive()
		r.coalescer.MarkDirty("core", "hosts", "rooms", "live", "settings")
		return map[string]any{"host": host, "mode": "companion"}, "", nil

	case "pair.withRelayUri":
		var p struct {
			URI string `json:"uri"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		host, err := r.store.PairWithRelayURI(ctx, p.URI)
		if err != nil {
			return nil, "", err
		}
		r.disableDemoIfActive()
		r.coalescer.MarkDirty("core", "hosts", "rooms", "live", "settings")
		return map[string]any{"host": host}, "", nil

	case "pair.probePin":
		var p struct {
			BaseURL        string `json:"base_url"`
			AllowPlainHTTP bool   `json:"allow_plain_http"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		res, err := r.store.ProbePINHost(ctx, p.BaseURL, p.AllowPlainHTTP)
		if err != nil {
			return nil, "", err
		}
		return PairProbeDTO{
			ProtocolVersion:     res.Info.ProtocolVersion,
			HostID:              res.Info.HostID,
			HostName:            res.Info.HostName,
			DesktopVersion:      res.Info.DesktopVersion,
			PairingOpen:         res.Info.PairingOpen,
			TLS:                 res.Info.TLS,
			TLSFingerprint:      res.Info.TLSFingerprint,
			ObservedFingerprint: res.ObservedFingerprint,
			ShortCode:           res.ShortCode,
			RTTMs:               res.RTT.Milliseconds(),
		}, "", nil

	case "pair.withPin":
		var p struct {
			BaseURL        string `json:"base_url"`
			PIN            string `json:"pin"`
			ConfirmedFP    string `json:"confirmed_fp"`
			AllowPlainHTTP bool   `json:"allow_plain_http"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		host, err := r.store.PairWithPIN(ctx, p.BaseURL, p.PIN, p.ConfirmedFP, p.AllowPlainHTTP)
		if err != nil {
			return nil, "", err
		}
		r.disableDemoIfActive()
		r.coalescer.MarkDirty("core", "hosts", "rooms", "live", "settings")
		return map[string]any{"host": host}, "", nil

	case "auth.loginDirect":
		var p struct {
			URL            string `json:"url"`
			Email          string `json:"email"`
			Password       string `json:"password"`
			AllowPlainHTTP bool   `json:"allow_plain_http"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		host, err := r.store.LoginDirect(ctx, p.URL, p.Email, p.Password, p.AllowPlainHTTP)
		if err != nil {
			return nil, "", err
		}
		r.disableDemoIfActive()
		r.coalescer.MarkDirty("core", "hosts", "rooms", "live", "settings")
		return map[string]any{"host": host}, "", nil

	// --- Host lifecycle ---
	case "host.connect":
		var p struct {
			HostID string `json:"host_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if r.hasDemo() && p.HostID == demoHostID {
			r.coalescer.MarkDirty("core", "hosts", "rooms")
			return map[string]any{"connected": true, "demo": true}, "", nil
		}
		if err := r.store.ConnectHost(ctx, p.HostID); err != nil {
			return nil, "", err
		}
		r.disableDemoIfActive()
		r.coalescer.MarkDirty("core", "hosts", "rooms", "live", "work", "library", "helpers", "settings")
		return map[string]any{"connected": true}, "", nil

	case "host.reconnect":
		if r.hasDemo() {
			return map[string]any{"connected": true, "demo": true}, "", nil
		}
		if err := r.store.ReconnectActiveHost(ctx); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "rooms", "live")
		return map[string]any{"connected": true}, "", nil

	case "host.disconnect":
		r.disableDemoIfActive()
		r.store.Disconnect()
		r.mu.Lock()
		r.httpClient = nil
		var prevLeaseCancel context.CancelFunc
		if r.activeVoice != nil {
			prevLeaseCancel = r.activeVoice.cancel
			r.activeVoice = nil
		}
		r.createAttempts, r.handoffAttempts = nil, nil
		r.mu.Unlock()
		if prevLeaseCancel != nil {
			prevLeaseCancel()
		}
		r.coalescer.MarkDirty("core", "rooms", "live", "work", "library", "helpers", "settings")
		return map[string]any{"disconnected": true}, "", nil

	case "host.refresh":
		if r.hasDemo() {
			return map[string]any{"refreshed": true, "demo": true}, "", nil
		}
		if err := r.store.RefreshActiveHost(ctx); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "rooms", "live", "work", "library", "helpers", "settings")
		return map[string]any{"refreshed": true}, "", nil

	case "host.probe":
		var p struct {
			HostID string `json:"host_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		res := r.store.ProbeSavedHost(ctx, p.HostID)
		r.coalescer.MarkDirty("diagnostics", "hosts")
		return toHostProbeDTO(res), "", nil

	case "host.probeAll":
		results := r.store.ProbeAllSavedHosts(ctx)
		out := make(map[string]HostProbeDTO, len(results))
		for id, res := range results {
			out[id] = toHostProbeDTO(res)
		}
		r.coalescer.MarkDirty("diagnostics", "hosts")
		return out, "", nil

	case "host.updateMeta":
		var p struct {
			HostID       string `json:"host_id"`
			Name         string `json:"name"`
			TailscaleURL string `json:"tailscale_url"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.UpdateSavedHostMeta(p.HostID, p.Name, p.TailscaleURL); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "hosts", "settings")
		return map[string]any{"updated": true}, "", nil

	case "host.updateRelay":
		var p struct {
			HostID string `json:"host_id"`
			config.HostRelayUpdate
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.UpdateSavedHostRelay(p.HostID, p.HostRelayUpdate); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "hosts", "settings")
		return map[string]any{"updated": true}, "", nil

	case "host.setPreferredRoute":
		var p struct {
			HostID string `json:"host_id"`
			Route  string `json:"route"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.SetHostPreferredRoute(ctx, p.HostID, p.Route); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "hosts", "settings", "diagnostics")
		return map[string]any{"updated": true}, "", nil

	case "host.tryLanUpgrade":
		return r.handleTryLANUpgrade(ctx)

	case "host.rotateToken":
		session := r.store.SessionFor(ctx)
		if ctx.Err() != nil {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		if err := r.store.RotateActiveToken(ctx); err != nil {
			if errors.Is(err, context.Canceled) || r.store.SessionFor(ctx).Generation != session.Generation {
				return nil, "WORKSPACE_CHANGED", context.Canceled
			}
			return nil, "", err
		}
		if r.store.SessionFor(ctx).Generation != session.Generation {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"rotated": true}, "", nil

	case "host.unpair":
		var p struct {
			HostID string `json:"host_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.UnpairHost(ctx, p.HostID); err != nil {
			return nil, "", err
		}
		if r.store.SessionFor(ctx).Client == nil {
			r.mu.Lock()
			r.httpClient = nil
			r.mu.Unlock()
		}

		r.coalescer.MarkDirty("core", "hosts", "rooms", "live", "work", "library", "helpers", "settings")
		return map[string]any{"unpaired": true}, "", nil

	case "companion.devices":
		devices, err := r.store.FetchCompanionDevices(ctx)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("settings")
		return map[string]any{"devices": nonNilSlice(devices)}, "", nil

	case "companion.revokeDevice":
		var p struct {
			DeviceID string `json:"device_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if strings.TrimSpace(p.DeviceID) == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: companion.revokeDevice requires device_id")
		}
		if err := r.store.RevokeCompanionDevice(ctx, p.DeviceID); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"revoked": true, "device_id": p.DeviceID}, "", nil

	// --- Rooms & Chat ---
	case "rooms.loadMessages":
		var p struct {
			RoomID string `json:"room_id"`
			Older  bool   `json:"older"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if r.hasDemo() {
			return map[string]any{"loaded": true, "room_id": p.RoomID, "demo": true}, "", nil
		}
		if err := r.store.LoadRoomMessages(ctx, p.RoomID, p.Older); err != nil {
			return nil, roomHistoryErrorCode(err), err
		}
		r.coalescer.MarkDirty("room:" + p.RoomID)
		return map[string]any{"loaded": true, "room_id": p.RoomID}, "", nil

	case "rooms.sendMessage":
		if err := rejectDuplicateTargetComputerField(payload); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		var p roomSendPayload
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		clientMsgID, idErr := p.effectiveClientMessageID()
		if idErr != nil {
			return nil, "INVALID_PAYLOAD", idErr
		}
		if msg, code, ok, err := r.demoSendMessageWithTarget(p); ok {
			if err != nil {
				if code == "" {
					code = "INVALID_PAYLOAD"
				}
				return nil, code, err
			}
			r.coalescer.MarkDirty("rooms", "room:"+p.RoomID)
			return map[string]any{"message": msg}, "", nil
		}
		msg, err := r.store.SendMessageWithOptions(
			ctx,
			p.RoomID,
			p.Text,
			p.ReplyToID,
			p.UploadIDs,
			state.SendMessageOptions{
				PreserveDraft:       p.effectivePreserveDraft(),
				ClientMessageID:     clientMsgID,
				InlineQuotes:        p.InlineQuotes,
				TargetComputerID:    p.TargetComputerID.value,
				ClearTargetComputer: p.TargetComputerID.present && p.TargetComputerID.value == "",
			},
		)
		if err != nil {
			if errors.Is(err, state.ErrQuotedMessageWithdrawn) {
				r.coalescer.MarkDirty("core", "room:"+p.RoomID)
				return nil, "QUOTED_MESSAGE_WITHDRAWN", err
			}
			if code, ok := api.ClassifyTargetComputerError(err); ok {
				r.coalescer.MarkDirty("core", "room:"+p.RoomID)
				return nil, code, err
			}
			return nil, observedSendCode(p.ObserveDelivery, err), err
		}
		r.coalescer.MarkDirty("rooms", "room:"+p.RoomID)
		return map[string]any{"message": msg}, "", nil

	case "rooms.setDraft":
		var p struct {
			RoomID           string              `json:"room_id"`
			Text             string              `json:"text"`
			ReplyToID        *string             `json:"reply_to_id,omitempty"`
			InlineQuotes     []state.InlineQuote `json:"inline_quotes,omitempty"`
			TargetComputerID *string             `json:"target_computer_id,omitempty"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if p.ReplyToID != nil || p.InlineQuotes != nil {
			replyID := ""
			if p.ReplyToID != nil {
				replyID = *p.ReplyToID
			}
			r.store.SetDraftWithFullMetaFor(ctx, p.RoomID, p.Text, replyID, p.InlineQuotes, p.TargetComputerID)
			if d := r.demoRef(); d != nil {
				d.setDraftWithFullMeta(p.RoomID, p.Text, replyID, p.InlineQuotes, p.TargetComputerID)
			}
		} else {
			r.store.SetDraftFor(ctx, p.RoomID, p.Text)
			if p.TargetComputerID != nil {
				r.store.SetDraftTargetComputerFor(ctx, p.RoomID, *p.TargetComputerID)
			}
			if d := r.demoRef(); d != nil {
				d.setDraft(p.RoomID, p.Text)
				if p.TargetComputerID != nil {
					d.setDraftTargetComputer(p.RoomID, *p.TargetComputerID)
				}
			}
		}
		return map[string]any{"room_id": p.RoomID, "seq": r.store.DraftSeq(p.RoomID)}, "", nil

	case "rooms.markRead":
		var p struct {
			RoomID string `json:"room_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if d := r.demoRef(); d != nil {
			d.markRead(p.RoomID)
			r.coalescer.MarkDirty("core", "rooms", "room:"+p.RoomID)
			return map[string]any{"marked": true, "demo": true}, "", nil
		}
		if err := r.store.MarkRoomRead(ctx, p.RoomID); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "rooms", "room:"+p.RoomID)
		return map[string]any{"marked": true}, "", nil

	case "rooms.markAllRead":
		if d := r.demoRef(); d != nil {
			d.markAllRead()
			r.coalescer.MarkDirty("core", "rooms")
			return map[string]any{"marked_all": true, "demo": true}, "", nil
		}
		if err := r.store.MarkAllRoomsRead(ctx); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "rooms")
		return map[string]any{"marked_all": true}, "", nil

	case "rooms.togglePin":
		var p struct {
			RoomID string `json:"room_id"`
			Pinned bool   `json:"pinned"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if d := r.demoRef(); d != nil {
			d.togglePin(p.RoomID, p.Pinned)
			r.coalescer.MarkDirty("rooms", "room:"+p.RoomID)
			return map[string]any{"pinned": p.Pinned, "demo": true}, "", nil
		}
		if err := r.store.ToggleRoomPin(ctx, p.RoomID, p.Pinned); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("rooms", "room:"+p.RoomID)
		return map[string]any{"pinned": p.Pinned}, "", nil

	case "rooms.setParticipation":
		var p struct {
			RoomID string `json:"room_id"`
			Status string `json:"status"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if p.Status != "joined" && p.Status != "left" {
			return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: participation status must be joined or left, got %q", p.Status)
		}
		if d := r.demoRef(); d != nil {
			d.setParticipation(p.RoomID, p.Status)
			r.coalescer.MarkDirty("rooms", "room:"+p.RoomID)
			return map[string]any{"updated": true, "demo": true}, "", nil
		}
		if err := r.store.SetRoomParticipation(ctx, p.RoomID, p.Status); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("rooms", "room:"+p.RoomID)
		return map[string]any{"updated": true}, "", nil

	case "rooms.create":
		var p struct {
			Name        string   `json:"name"`
			Description string   `json:"description"`
			MemberIDs   []string `json:"member_ids"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		room, err := r.store.CreateRoom(ctx, p.Name, p.Description, p.MemberIDs)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("rooms")
		return map[string]any{"room": room}, "", nil

	case "rooms.openDirect":
		var p struct {
			PeerActorID string `json:"peer_actor_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		room, err := r.store.OpenDirectRoom(ctx, p.PeerActorID)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("rooms")
		return map[string]any{"room": room}, "", nil

	case "rooms.decideCard":
		p, err := decodeDecideCardPayload(payload)
		if err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if d := r.demoRef(); d != nil {
			msg, err := d.decideCard(p.RoomID, p.DecisionID, p.Request.Decision)
			if err != nil {
				return nil, "NOT_FOUND", err
			}
			r.coalescer.MarkDirty("core", "rooms", "live", "room:"+p.RoomID)
			return map[string]any{"message": msg, "demo": true}, "", nil
		}
		msg, err := r.store.DecideCard(ctx, p.RoomID, p.DecisionID, p.Request)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "rooms", "live", "room:"+p.RoomID)
		return map[string]any{"message": msg}, "", nil

	// --- Inbox / Live / Runs ---
	case "inbox.refresh":
		if r.hasDemo() {
			return map[string]any{"refreshed": true, "demo": true}, "", nil
		}
		if err := r.store.RefreshNeedsYouInbox(ctx); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "live")
		return map[string]any{"refreshed": true}, "", nil

	case "inbox.snooze":
		var p struct {
			ItemKind     string    `json:"item_kind"`
			ItemID       string    `json:"item_id"`
			SnoozedUntil time.Time `json:"snoozed_until"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.SnoozeNeedsYouItem(ctx, p.ItemKind, p.ItemID, p.SnoozedUntil); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "live")
		return map[string]any{"snoozed": true}, "", nil

	case "inbox.unsnooze":
		var p struct {
			ItemKind string `json:"item_kind"`
			ItemID   string `json:"item_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.UnsnoozeNeedsYouItem(ctx, p.ItemKind, p.ItemID); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "live")
		return map[string]any{"unsnoozed": true}, "", nil

	case "inbox.replyTerminal":
		var p struct {
			Item api.NeedsYouInboxHerdrTerminalItem `json:"item"`
			Text string                             `json:"text"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if d := r.demoRef(); d != nil {
			d.replyTerminal(p.Item.ID)
			r.coalescer.MarkDirty("core", "live")
			return map[string]any{"sent": true, "demo": true}, "", nil
		}
		if err := r.store.ReplyBlockedTerminal(ctx, p.Item, p.Text); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "live")
		return map[string]any{"sent": true}, "", nil

	case "runs.syncPresentation":
		var p struct {
			RoomID string `json:"room_id"`
			RunID  string `json:"run_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.SyncRunPresentation(ctx, p.RoomID, p.RunID); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("run:" + p.RunID)
		return map[string]any{"synced": true}, "", nil

	case "runs.cancel":
		var p struct {
			RoomID    string `json:"room_id"`
			RunID     string `json:"run_id"`
			RequestID string `json:"request_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		roomID := strings.TrimSpace(p.RoomID)
		runID := strings.TrimSpace(p.RunID)
		if roomID == "" || runID == "" {
			return nil, "INVALID_PAYLOAD", errors.New("room_id and run_id are required")
		}
		reqID := strings.TrimSpace(p.RequestID)
		if reqID == "" {
			reqID = fmt.Sprintf("cancel_%s_%d", runID, time.Now().UnixNano())
		}
		res, err := r.store.CancelRunWithRequestID(ctx, roomID, runID, reqID)
		if err != nil {
			return map[string]any{
				"room_id":            roomID,
				"run_id":             runID,
				"request_id":         reqID,
				"status":             "delivery_failed",
				"canceled":           false,
				"cancel_requested":   false,
				"confirmed_terminal": false,
			}, "", err
		}
		resRunID := strings.TrimSpace(res.RunID)
		if resRunID != "" && resRunID != runID {
			mismatchErr := fmt.Errorf("corebridge: cancel run receipt run_id mismatch: got %q, want %q", resRunID, runID)
			return map[string]any{
				"room_id":            roomID,
				"run_id":             runID,
				"request_id":         reqID,
				"status":             "delivery_failed",
				"canceled":           false,
				"cancel_requested":   false,
				"confirmed_terminal": false,
			}, "", mismatchErr
		}
		if resRunID == "" {
			resRunID = runID
		}
		confirmedTerminal := res.Status == "canceled" || res.Status == "already_terminal"
		r.coalescer.MarkDirty("live", "room:"+roomID)
		return map[string]any{
			"room_id":            roomID,
			"run_id":             resRunID,
			"request_id":         reqID,
			"status":             res.Status,
			"canceled":           confirmedTerminal,
			"cancel_requested":   res.Status == "cancel_requested",
			"confirmed_terminal": confirmedTerminal,
		}, "", nil

	case "runs.redeliver":
		var p struct {
			RoomID string `json:"room_id"`
			RunID  string `json:"run_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if strings.TrimSpace(p.RoomID) == "" || strings.TrimSpace(p.RunID) == "" {
			return nil, "INVALID_PAYLOAD", errors.New("room_id and run_id are required")
		}
		if err := r.store.RedeliverRunInputs(ctx, p.RoomID, p.RunID); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "run:"+p.RunID)
		return map[string]any{"redelivered": true}, "", nil

	case "runs.resume":
		return r.handleRunsResume(ctx, payload)

	case "runs.cancelTask":
		var p struct {
			RoomID string `json:"room_id"`
			TaskID string `json:"task_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.CancelBackgroundTask(ctx, p.RoomID, p.TaskID); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("live", "room:"+p.RoomID)
		return map[string]any{"canceled": true}, "", nil

	// --- Work items, Routines & Pocket Notes ---
	case "work.transitionItem":
		var p struct {
			WorkItemID      string `json:"work_item_id"`
			State           string `json:"state"`
			ExpectedVersion int64  `json:"expected_version"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		updated, err := r.store.TransitionWorkItemState(ctx, p.WorkItemID, p.State, p.ExpectedVersion)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("work", "live")
		return map[string]any{"work_item": updated}, "", nil

	case "work.toggleRoutine":
		var p struct {
			RoutineID string `json:"routine_id"`
			Enabled   bool   `json:"enabled"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		updated, err := r.store.ToggleRoutineEnabled(ctx, p.RoutineID, p.Enabled)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("work")
		return map[string]any{"routine": updated}, "", nil

	case "work.addPocketNote":
		var p struct {
			Text string `json:"text"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		saved, err := r.store.AppendTodayPocketNote(ctx, p.Text)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("work")
		return map[string]any{"pocket_note": saved}, "", nil

	// --- Local search & authenticated media ---
	case "search.query":
		var p struct {
			Query string `json:"query"`
			Limit int    `json:"limit"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		res, err := r.globalSearch(ctx, p.Query, p.Limit)
		if err != nil {
			return nil, "", err
		}
		return res, "", nil

	case "media.fetch":
		var p struct {
			URL          string `json:"url"`
			ForceRefresh bool   `json:"force_refresh"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		session := r.store.ReplaySession(ctx)
		m := r.scopedMedia(session.Scope)
		if m == nil {
			return nil, "NOT_CONNECTED", errors.New("corebridge: media requires a workspace")
		}
		var client *http.Client
		baseEndpoint := session.MediaBase
		if session.Verified && session.Client != nil {
			baseEndpoint = mediaEndpoint(session.Client.ActiveEndpoint(), session.Client.BaseURL())
			if session.Online {
				client = session.Client.AuthenticatedHTTPClient()
			}
		}
		res, err := m.fetch(ctx, client, baseEndpoint, p.URL, p.ForceRefresh)
		if session.Generation != r.store.OutboxSession().Generation {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		if err != nil {
			return nil, "", err
		}
		return res, "", nil

	// --- Voice signaling & policy (native livekit-android / livekit-client-swift handles media) ---
	case "voice.prepareSession":
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", errors.New("corebridge: voice session blocked while app is biometric locked")
		}
		var p struct {
			RoomID  string `json:"room_id"`
			Purpose string `json:"purpose"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		roomID, idErr := validateSafePathID("room_id", p.RoomID)
		if idErr != nil {
			return nil, "INVALID_PAYLOAD", idErr
		}
		p.RoomID = roomID
		purpose := voice.NormalizePurpose(p.Purpose)
		if r.hasDemo() {
			return VoicePreparedSessionDTO{
				Allowed:        true,
				SessionID:      "vs_demo_1",
				RoomID:         p.RoomID,
				Purpose:        purpose,
				Endpoint:       "wss://demo.livekit.invalid",
				Token:          "demo-preview-token",
				Generation:     1,
				ExpiresAt:      time.Now().UTC().Add(15 * time.Minute),
				ReplyTrackName: api.VoiceLiveReplyTrackName,
				DataTopic:      api.VoiceLiveDataTopic,
				Demo:           true,
			}, "", nil
		}
		prepSession := r.store.SessionFor(ctx)
		client := prepSession.Client
		snap := r.store.Snapshot()
		if client == nil || snap.TenantID == "" {
			return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before starting voice")
		}
		prepScope := strings.TrimSpace(prepSession.Scope)
		if prepScope == "" || prepSession.Generation == 0 {
			return nil, "WORKSPACE_CHANGED", errors.New("corebridge: verified workspace scope is required for voice")
		}
		activeHostID := ""
		if snap.ActiveHost != nil {
			activeHostID = strings.TrimSpace(snap.ActiveHost.ID)
		}
		if activeHostID == "" {
			return nil, "NOT_CONNECTED", errors.New("corebridge: active host is required for voice")
		}
		pol, err := client.GetVoiceMediaPolicyC2(ctx, snap.TenantID)
		if err != nil {
			return nil, "", err
		}
		decision := voice.EvaluatePolicy(&pol, purpose)
		if !decision.Allowed {
			return VoicePreparedSessionDTO{
				Allowed:         false,
				PolicyReason:    string(decision.Reason),
				FallbackPurpose: decision.FallbackPurpose,
				RoomID:          p.RoomID,
				Purpose:         decision.Purpose,
				ReplyTrackName:  api.VoiceLiveReplyTrackName,
				DataTopic:       api.VoiceLiveDataTopic,
			}, "", nil
		}
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", context.Canceled
		}
		if ctx.Err() != nil {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		// Run the mutating CreateVoiceSession POST with a bounded detached context
		// anchored only to r.baseCtx (NOT workspace session.Lifetime) so a biometric
		// lock landing after server-side creation cannot abort reading sess.ID before
		// closeOrphan deletes the exact created session on the server.
		createCtx, createCancel := context.WithTimeout(r.baseCtx, 10*time.Second)
		sess, err := client.CreateVoiceSession(createCtx, p.RoomID, decision.Purpose)
		createCancel()
		if err != nil {
			return nil, "", err
		}
		closeOrphan := func(sid string) {
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer closeCancel()
			_, _ = client.CloseVoiceSession(closeCtx, sid)
		}
		if r.store.IsBiometricLocked() {
			closeOrphan(sess.ID)
			return nil, "BIOMETRIC_LOCKED", context.Canceled
		}
		if cur := r.store.OutboxSession(); ctx.Err() != nil ||
			cur.Scope != prepScope || cur.Generation != prepSession.Generation || cur.Client != client {
			closeOrphan(sess.ID)
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		cred, err := client.CreateVoiceSessionCredential(ctx, sess.ID)
		if err != nil {
			closeOrphan(sess.ID)
			return nil, "", err
		}
		if err := voice.ValidateLiveKitEndpoint(cred.Endpoint, snap.ActiveEndpoint); err != nil {
			closeOrphan(sess.ID)
			return nil, "INVALID_LIVEKIT_ENDPOINT", err
		}
		if r.store.IsBiometricLocked() {
			closeOrphan(sess.ID)
			return nil, "BIOMETRIC_LOCKED", context.Canceled
		}
		curSession := r.store.OutboxSession()
		if curSession.Scope != prepScope || curSession.Generation != prepSession.Generation || curSession.Client != client {
			closeOrphan(sess.ID)
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		r.setActiveVoiceLease(sess.ID, prepScope, activeHostID, client)
		return VoicePreparedSessionDTO{
			Allowed:        true,
			SessionID:      sess.ID,
			RoomID:         p.RoomID,
			Purpose:        decision.Purpose,
			Endpoint:       cred.Endpoint,
			Token:          cred.Credential,
			Generation:     cred.Generation,
			ExpiresAt:      cred.ExpiresAt,
			ReplyTrackName: api.VoiceLiveReplyTrackName,
			DataTopic:      api.VoiceLiveDataTopic,
		}, "", nil

	case "voice.refreshToken":
		return r.dispatchVoiceRefreshToken(ctx, payload, workspaceStamp{})

	case "voice.endSession":
		var p struct {
			SessionID string `json:"session_id"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if r.hasDemo() {
			return map[string]any{"closed": true, "demo": true}, "", nil
		}
		client := r.store.SessionFor(ctx).Client
		if client == nil {
			return map[string]any{"closed": true}, "", nil
		}
		sess, err := client.CloseVoiceSession(ctx, p.SessionID)
		if err != nil {
			return nil, "", err
		}
		r.clearActiveVoiceLease(p.SessionID)
		return map[string]any{"closed": true, "session": sess}, "", nil

	// --- Preferences & Cache ---
	case "prefs.setTheme":
		var p struct {
			Theme string `json:"theme"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		pref := config.NormalizeThemePreference(p.Theme)
		if err := r.store.SetThemePreference(pref); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"theme": pref}, "", nil

	case "prefs.setLanguage":
		var p struct {
			Language string `json:"language"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		pref := config.NormalizeLanguagePreference(p.Language)
		if err := r.store.SetLanguagePreference(pref); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"language": pref, "locale": i18n.ActiveLocale()}, "", nil

	case "prefs.setHaptics":
		var p struct {
			Enabled bool `json:"enabled"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.SetHapticsPreference(p.Enabled); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"enabled": p.Enabled}, "", nil

	case "prefs.setBiometric":
		var p struct {
			Enabled bool `json:"enabled"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.SetBiometricPreference(p.Enabled); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"enabled": p.Enabled}, "", nil

	case "prefs.setComposerReturnSends":
		var p struct {
			Enabled bool `json:"enabled"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.store.SetComposerReturnSends(p.Enabled)
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"enabled": p.Enabled}, "", nil

	case "prefs.update":
		var p config.AppPreferences
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		if err := r.store.UpdatePreferences(p); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("core", "settings")
		return map[string]any{"prefs": r.store.Snapshot().Prefs}, "", nil

	case "cache.clear":
		if err := r.store.ClearCache(ctx); err != nil {
			return nil, "", err
		}
		if m := r.mediaFor(ctx); m != nil {
			if err := m.clear(); err != nil {
				return nil, "", err
			}
		}
		r.coalescer.MarkDirty("core", "settings", "diagnostics")
		return map[string]any{"cleared": true}, "", nil

	// --- Push & Updater ---
	case "push.register":
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", errors.New("push registration blocked while app is biometric locked")
		}
		session := r.store.SessionFor(ctx)
		if ctx.Err() != nil {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		var p struct {
			Firebase *pushbridge.FirebaseConfig `json:"firebase,omitempty"`
		}
		if len(payload) > 0 {
			if err := decodePayload(payload, &p); err != nil {
				return nil, "INVALID_PAYLOAD", err
			}
		}
		if err := r.store.RegisterOSPush(ctx, p.Firebase); err != nil {
			if errors.Is(err, context.Canceled) || r.store.SessionFor(ctx).Generation != session.Generation {
				return nil, "WORKSPACE_CHANGED", context.Canceled
			}
			return nil, "", err
		}
		if r.store.SessionFor(ctx).Generation != session.Generation {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		r.coalescer.MarkDirty("settings")
		return map[string]any{"status": r.store.Snapshot().PushStatus}, "", nil

	case "push.tokenRefreshed":
		var p struct {
			Token string `json:"token"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		r.pushProv.emitToken(p.Token)
		return map[string]any{"accepted": true}, "", nil

	case "push.messageReceived":
		r.pushProv.emitMessage(payload)
		return map[string]any{"accepted": true}, "", nil

	case "push.notificationOpened":
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", errors.New("push notification navigation blocked while app is biometric locked")
		}
		r.pushProv.emitOpened(payload)
		return map[string]any{"accepted": true}, "", nil

	case "push.syncGrant":
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", errors.New("push grant sync blocked while app is biometric locked")
		}
		session := r.store.SessionFor(ctx)
		if ctx.Err() != nil {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		st, err := r.store.SyncPushGrant(ctx)
		if err != nil {
			if errors.Is(err, context.Canceled) || r.store.SessionFor(ctx).Generation != session.Generation {
				return nil, "WORKSPACE_CHANGED", context.Canceled
			}
			return nil, "", err
		}
		if r.store.SessionFor(ctx).Generation != session.Generation {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		r.coalescer.MarkDirty("settings")
		return map[string]any{"status": st}, "", nil

	case "updater.check", "updater.cancel", "updater.download", "updater.install":
		upd := r.store.Updater()
		if upd == nil {
			return nil, "UNSUPPORTED", errors.ErrUnsupported
		}
		switch actionType {
		case "updater.check":
			return upd.CheckNow(ctx), "", nil
		case "updater.cancel":
			upd.CancelDownload()
			return upd.Snapshot(), "", nil
		case "updater.download":
			return upd.DownloadAndInstall(ctx), "", nil
		default:
			return upd.InstallDownloaded(ctx), "", nil
		}

	// --- Localization helper ---
	case "i18n.format":
		var p struct {
			Key    string         `json:"key"`
			Locale string         `json:"locale,omitempty"`
			Args   map[string]any `json:"args,omitempty"`
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		var text string
		if strings.TrimSpace(p.Locale) != "" {
			text = i18n.Tp(p.Locale, p.Key, p.Args)
		} else if len(p.Args) > 0 {
			text = i18n.Tf(p.Key, p.Args)
		} else {
			text = i18n.T(p.Key)
		}
		return map[string]any{"text": text, "locale": i18n.ActiveLocale()}, "", nil

	default:
		if data, code, handled, err := r.dispatchChatAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchDecisionAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchRoomAdminAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchDocsAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchWikiMemoryAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchWorkAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchWorkspaceAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchTerminalsAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchOpsAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchCompanionSurfacesAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchSettingsDepthAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchHelpersAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchWorldRadioAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchPersonalPulseAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchVoiceVocabularyAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		if data, code, handled, err := r.dispatchEdgeStreamAction(ctx, actionType, payload); handled {
			return data, code, err
		}
		return nil, "UNKNOWN_ACTION", fmt.Errorf("corebridge: unknown action %q", actionType)
	}
}

// Snapshot reads one or more revision-stamped projections as a JSON SnapshotResponse.
func (r *Runtime) Snapshot(scopeJSON []byte) ([]byte, error) {
	if r == nil {
		return r.encodeSnapshotErr("NOT_STARTED", "corebridge runtime is nil"), errors.New("corebridge: runtime is nil")
	}
	if !r.beginOp() {
		return r.encodeSnapshotErr("STOPPED", "corebridge runtime is stopped"), errors.New("corebridge: runtime is stopped")
	}
	defer r.inflight.Done()
	var wire struct {
		SnapshotRequest
		Scope      json.RawMessage `json:"workspace_scope"`
		Generation json.RawMessage `json:"workspace_generation"`
	}
	if len(strings.TrimSpace(string(scopeJSON))) > 0 {
		if err := json.Unmarshal(scopeJSON, &wire); err != nil {
			return r.encodeSnapshotErr("INVALID_JSON", err.Error()), err
		}
	}
	req := wire.SnapshotRequest
	stamp := workspaceStamp{wire.Scope, wire.Generation}
	initial := r.store.OutboxSession()
	if !stamp.matches(initial.Scope, initial.Generation) {
		return r.encodeSnapshotErr("WORKSPACE_CHANGED", "workspace changed"), context.Canceled
	}
	rev := r.coalescer.Rev()
	if req.SinceRev > 0 && req.SinceRev >= rev {
		out, err := json.Marshal(SnapshotResponse{
			V:         SchemaVersion,
			OK:        true,
			Rev:       rev,
			Unchanged: true,
		})
		return out, err
	}
	scopes := req.Scopes
	if len(scopes) == 0 {
		scopes = []string{"core"}
	}

	r.mu.RLock()
	sysDark := r.systemDark
	demo := r.demo
	r.mu.RUnlock()

	snap := r.store.Snapshot()
	if !stamp.matches(snap.WorkspaceScope, snap.WorkspaceGeneration) {
		return r.encodeSnapshotErr("WORKSPACE_CHANGED", "workspace changed"), context.Canceled
	}
	data := make(map[string]any, len(scopes))

	for _, rawScope := range scopes {
		sc := strings.TrimSpace(rawScope)
		switch {
		case sc == "core":
			data["core"] = r.buildCoreScope(snap, demo, sysDark)

		case sc == "hosts":
			if demo != nil {
				data["hosts"] = demo.hosts()
			} else {
				data["hosts"] = nonNilSlice(snap.Hosts)
			}

		case sc == "discovered":
			if demo != nil {
				data["discovered"] = toDiscoveredHostDTOs(demo.discovered())
			} else {
				data["discovered"] = toDiscoveredHostDTOs(snap.Discovered)
			}

		case sc == "rooms":
			data["rooms"] = r.buildRoomsScope(snap, demo)

		case sc == "room" || strings.HasPrefix(sc, "room:"):
			roomID := req.RoomID
			if strings.HasPrefix(sc, "room:") {
				roomID = strings.TrimPrefix(sc, "room:")
			}
			data[sc] = r.buildRoomDetailScope(snap, demo, roomID)

		case sc == "run" || strings.HasPrefix(sc, "run:"):
			runID := req.RunID
			if strings.HasPrefix(sc, "run:") {
				runID = strings.TrimPrefix(sc, "run:")
			}
			data[sc] = RunScopeDTO{
				RunID:  runID,
				Events: nonNilSlice(r.store.RunPresentationEvents(runID)),
			}

		case sc == "live":
			data["live"] = r.buildLiveScope(snap, demo)

		case sc == "work":
			data["work"] = WorkScopeDTO{
				WorkItems:   nonNilSlice(snap.WorkItems),
				Routines:    nonNilSlice(filterGlobalRoutinesForActiveHelpers(snap, snap.Routines)),
				PocketNotes: nonNilSlice(snap.PocketNotes),
			}

		case sc == "library":
			agents := snap.Agents
			actors := snap.Actors
			if demo != nil {
				agents = demo.agents()
				actors = demo.actors()
			}
			data["library"] = LibraryScopeDTO{
				Documents:         nonNilSlice(snap.Documents),
				Actors:            nonNilSlice(actors),
				Agents:            nonNilSlice(agents),
				AgentAvailability: snap.AgentAvailability,
				SkillManifests:    nonNilSlice(snap.SkillManifests),
				ActorAvatars:      BuildActorAvatarMap(agents, actors, nil, nil),
			}

		case sc == "helpers":
			data["helpers"] = r.buildHelpersScope(snap)

		case sc == "settings":
			data["settings"] = r.buildSettingsScope(snap, demo)

		case sc == "diagnostics":
			data["diagnostics"] = r.buildDiagnosticsScope(snap, demo)
		}
	}

	if current := r.store.OutboxSession(); snap.WorkspaceGeneration != current.Generation || snap.WorkspaceScope != current.Scope {
		return r.encodeSnapshotErr("WORKSPACE_CHANGED", "workspace changed"), context.Canceled
	}
	out, err := json.Marshal(SnapshotResponse{
		V:    SchemaVersion,
		OK:   true,
		Rev:  rev,
		Data: data,
	})
	if err != nil {
		return r.encodeSnapshotErr("MARSHAL_ERROR", err.Error()), err
	}
	return out, nil
}

func (r *Runtime) buildCoreScope(snap state.Snapshot, demo *demoState, sysDark bool) CoreScopeDTO {
	var lastHB *time.Time
	if !snap.LastHeartbeat.IsZero() {
		t := snap.LastHeartbeat
		lastHB = &t
	}
	routeDiagPtr := optionalRouteDiagnostics(snap.RouteDiagnostics)
	dto := CoreScopeDTO{
		WorkspaceScope: snap.WorkspaceScope, WorkspaceGeneration: snap.WorkspaceGeneration, WorkspaceVerified: snap.WorkspaceVerified,
		DemoMode:              demo != nil,
		ActiveTab:             snap.ActiveTab,
		ActiveHost:            snap.ActiveHost,
		Prefs:                 snap.Prefs,
		ActiveLocale:          i18n.ActiveLocale(),
		SystemDark:            sysDark,
		Phase:                 snap.Phase,
		SSEState:              snap.SSEState,
		Online:                snap.Online,
		Suspended:             snap.Suspended,
		BiometricLocked:       snap.BiometricLocked,
		RTTMs:                 snap.RTTMs,
		ActiveVia:             snap.ActiveVia,
		ActiveRouteTier:       snap.ActiveRouteTier,
		ActiveEndpoint:        snap.ActiveEndpoint,
		RelayEncrypted:        snap.RelayEncrypted,
		RelayHost:             snap.RouteDiagnostics.RelayHost,
		StaticPublicKeyPinned: snap.RouteDiagnostics.StaticPublicKeyPinned,
		SPKIPinned:            snap.RouteDiagnostics.SPKIPinned,
		RouteDiagnostics:      routeDiagPtr,
		RelayPendingCode:      snap.RelayPendingCode,
		TenantID:              snap.TenantID,
		Identity:              snap.Identity,
		Tenants:               snap.Tenants,
		NeedsYouAvailable:     snap.NeedsYouAvailable,
		NeedsYouCounts:        snap.NeedsYouCounts,
		PendingDecisionCnt:    len(snap.PendingDecisions),
		BlockedTerminalCnt:    len(snap.BlockedTerminals),
		OfflineViewingCache:   snap.OfflineViewingCache,
		StatusMessage:         snap.StatusMessage,
		TransientError:        snap.TransientError,
		PendingPairURI:        snap.PendingPairURI,
		PendingDeepLink:       snap.PendingDeepLink,
		LastHeartbeat:         lastHB,
		ComposerReturnSends:   snap.ComposerReturnSends,
	}
	if demo != nil {
		demo.fillCore(&dto)
		return dto
	}
	for _, rm := range snap.Rooms {
		dto.UnreadRoomTotal += rm.UnreadMessageCount
	}
	return dto
}

func (r *Runtime) buildRoomsScope(snap state.Snapshot, demo *demoState) RoomsScopeDTO {
	if demo != nil {
		return demo.roomsScope(snap.RoomOrganization)
	}
	working := snap.WorkingRoomIDs
	if working == nil {
		working = map[string]bool{}
	}
	return RoomsScopeDTO{
		Rooms:              nonNilSlice(snap.Rooms),
		Organization:       snap.RoomOrganization,
		WorkingRoomIDs:     working,
		RunningTasksByRoom: snap.RunningTasksByRoom,
		PendingDecisions:   toPendingDecisionDTOs(snap.PendingDecisions),
		ActorAvatars:       BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil),
	}
}

func (r *Runtime) buildRoomDetailScope(snap state.Snapshot, demo *demoState, roomID string) RoomDetailScopeDTO {
	if demo != nil {
		return demo.roomDetailScope(roomID)
	}
	var roomCopy *api.RoomListItem
	for i := range snap.Rooms {
		if snap.Rooms[i].ID == roomID {
			rm := snap.Rooms[i]
			roomCopy = &rm
			break
		}
	}
	msgs, hasMore := r.store.RoomMessages(roomID)
	draftMeta := r.store.GetDraftMeta(roomID)
	var roomsForAvatars []api.RoomListItem
	if roomCopy != nil {
		roomsForAvatars = []api.RoomListItem{*roomCopy}
	}
	return RoomDetailScopeDTO{
		RoomID:                roomID,
		Room:                  roomCopy,
		Messages:              nonNilSlice(msgs),
		HasMore:               hasMore,
		Draft:                 r.store.GetDraft(roomID),
		DraftReplyToID:        draftMeta.ReplyToID,
		DraftTargetComputerID: draftMeta.TargetComputerID,
		RetractedMessageIDs:   r.store.RetractedMessageIDs(roomID),
		RunStatuses:           r.store.RoomRunStatuses(roomID),
		RunningTasks:          r.store.RunningTasksForRoom(roomID),
		ActorAvatars:          BuildActorAvatarMap(snap.Agents, snap.Actors, roomsForAvatars, msgs),
	}
}

func (r *Runtime) buildLiveScope(snap state.Snapshot, demo *demoState) LiveScopeDTO {
	if demo != nil {
		return demo.liveScope()
	}
	return LiveScopeDTO{
		ActiveRuns:        nonNilSlice(snap.ActiveRuns),
		RunningTasks:      nonNilSlice(snap.RunningTasks),
		PendingDecisions:  toPendingDecisionDTOs(snap.PendingDecisions),
		SnoozedDecisions:  toPendingDecisionDTOs(snap.SnoozedDecisions),
		BlockedTerminals:  nonNilSlice(snap.BlockedTerminals),
		SnoozedTerminals:  nonNilSlice(snap.SnoozedTerminals),
		WaitingWorkItems:  nonNilSlice(snap.WaitingWorkItems),
		SnoozedWorkItems:  nonNilSlice(snap.SnoozedWorkItems),
		Computers:         nonNilSlice(snap.Computers),
		LocalModels:       snap.LocalModels,
		ModelSource:       snap.ModelSource,
		ActorAvatars:      BuildActorAvatarMap(snap.Agents, snap.Actors, snap.Rooms, nil),
		NeedsYouAvailable: snap.NeedsYouAvailable,
		NeedsYouCounts:    snap.NeedsYouCounts,
	}
}

// mediaBaseEndpoint returns an HTTP(S) base URL suitable for resolving relative
// TeamHub media paths (such as /v0/tenants/.../agents/.../avatar-image). When
// connected over Noise_XK Relay or LAN Noise WS, snap.ActiveEndpoint is wss://
// or ws:// while api.Client tunnels HTTP requests over the E2EE transport using
// its synthetic https:// base URL.
func (r *Runtime) mediaBaseEndpoint(ctx context.Context, activeEndpoint string) string {
	base := ""
	if client := r.store.SessionFor(ctx).Client; client != nil {
		base = client.BaseURL()
	}
	return mediaEndpoint(activeEndpoint, base)
}

func mediaEndpoint(activeEndpoint, base string) string {
	trimmed := strings.TrimSpace(activeEndpoint)
	if parsed, err := url.Parse(trimmed); err == nil && parsed.IsAbs() {
		scheme := strings.ToLower(parsed.Scheme)
		if scheme == "http" || scheme == "https" {
			return trimmed
		}
	}
	if strings.TrimSpace(base) != "" {
		return base
	}
	return trimmed
}

func (r *Runtime) hasDemo() bool {
	return r.demoRef() != nil
}

func (r *Runtime) demoRef() *demoState {
	r.mu.RLock()
	d := r.demo
	r.mu.RUnlock()
	return d
}

// disableDemoIfActive atomically clears demo mode, bumps demoSessionGen, and
// supersedes/purges any active demo edge stream under r.mu -> demoEdgeStreamMu
// (leaf lock, never held across host callbacks).
func (r *Runtime) disableDemoIfActive() {
	r.mu.Lock()
	r.demo = nil
	r.demoSessionGen++
	r.createAttempts, r.handoffAttempts = nil, nil
	var cancelFn context.CancelFunc
	r.demoEdgeStreamMu.Lock()
	r.demoEdgeFenceGen.Add(1)
	if handle := r.demoEdgeStream; handle != nil {
		handle.superseded = true
		cancelFn = handle.cancel
		r.demoEdgeStream = nil
	}
	if r.demoEdgePump != nil {
		r.demoEdgePump.queue = nil
		r.demoEdgePump.cond.Broadcast()
	}
	r.demoEdgeStreamMu.Unlock()
	r.mu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
}

func (r *Runtime) demoSendMessage(roomID, text string) (api.Message, bool, error) {
	d := r.demoRef()
	if d == nil {
		return api.Message{}, false, nil
	}
	msg, err := d.sendMessage(roomID, text)
	return msg, true, err
}

func (r *Runtime) encodeActionErr(id, code, message string, data ...any) []byte {
	var rev uint64
	if r != nil && r.coalescer != nil {
		rev = r.coalescer.Rev()
	}
	var payload any
	if len(data) > 0 {
		payload = data[0]
	}
	raw, _ := json.Marshal(ActionResponse{V: SchemaVersion, ID: id, OK: false, Rev: rev, Code: code, Message: message, Data: payload})
	return raw
}

func (r *Runtime) encodeSnapshotErr(code, message string) []byte {
	var rev uint64
	if r != nil && r.coalescer != nil {
		rev = r.coalescer.Rev()
	}
	raw, _ := json.Marshal(SnapshotResponse{
		V:       SchemaVersion,
		OK:      false,
		Rev:     rev,
		Code:    code,
		Message: message,
	})
	return raw
}

func decodePayload(raw json.RawMessage, dst any) error {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	return json.Unmarshal(raw, dst)
}

func classifyErrorCode(err error) string {
	var apiErr *api.APIError
	if errors.As(err, &apiErr) && apiErr.IsConflict() {
		return "CONFLICT"
	}
	switch {
	case errors.Is(err, api.ErrUnauthorized):
		return "UNAUTHORIZED"
	case errors.Is(err, errors.ErrUnsupported):
		return "UNSUPPORTED"
	case errors.Is(err, context.Canceled):
		return "CANCELED"
	case errors.Is(err, context.DeadlineExceeded):
		return "TIMEOUT"
	case errors.Is(err, config.ErrSecretNotFound):
		return "NOT_FOUND"
	default:
		return "ACTION_FAILED"
	}
}

func toRetractedMessageEventDTO(ev state.RetractedMessageEvent) RetractedMessageEventDTO {
	return RetractedMessageEventDTO{
		WorkspaceScope:       ev.WorkspaceScope,
		WorkspaceGeneration:  ev.WorkspaceGeneration,
		RoomID:               ev.RoomID,
		MessageIDs:           nonNilSlice(ev.MessageIDs),
		DraftCleared:         ev.DraftCleared,
		DraftText:            ev.DraftText,
		DraftReplyToID:       ev.DraftReplyToID,
		DraftReplyCleared:    ev.DraftReplyCleared,
		OutboxUpdatedCount:   ev.OutboxUpdatedCount,
		OutboxDroppedCount:   ev.OutboxDroppedCount,
		PinsRemovedCount:     ev.PinsRemovedCount,
		TimelineRemovedCount: ev.TimelineRemovedCount,
		CacheScrubError:      ev.CacheScrubError,
	}
}

func toPendingDecisionDTOs(items []state.PendingDecisionItem) []PendingDecisionDTO {
	out := make([]PendingDecisionDTO, len(items))
	for i, it := range items {
		out[i] = PendingDecisionDTO{
			RoomID:         it.RoomID,
			RoomName:       it.RoomName,
			RoomKind:       it.RoomKind,
			ParentRoomID:   it.ParentRoomID,
			AlterEgoTaskID: it.AlterEgoTaskID,
			MessageID:      it.MessageID,
			Card:           it.Card,
			CreatedAt:      it.CreatedAt,
			Snoozed:        it.Snoozed,
			SnoozedUntil:   it.SnoozedUntil,
		}
	}
	return out
}

func toHostProbeDTO(pr state.HostProbeResult) HostProbeDTO {
	return HostProbeDTO{
		HostID:    pr.HostID,
		Reachable: pr.Reachable,
		Via:       pr.Via,
		RTTMs:     pr.RTTMs,
		Error:     pr.Error,
		CheckedAt: pr.CheckedAt,
	}
}

func toDiscoveredHostDTOs(items []discovery.DiscoveredHost) []DiscoveredHostDTO {
	out := make([]DiscoveredHostDTO, len(items))
	for i, it := range items {
		out[i] = DiscoveredHostDTO{
			InstanceName:    it.InstanceName,
			HostID:          it.HostID,
			Name:            it.Name,
			Host:            it.Host,
			Port:            it.Port,
			ProtocolVersion: it.ProtocolVersion,
			TLS:             it.TLS,
			TLSFingerprint:  it.TLSFingerprint,
			PairingOpen:     it.PairingOpen,
			BaseURL:         it.BaseURL(),
			LastSeen:        it.LastSeen,
		}
	}
	return out
}

func nonNilSlice[T any](in []T) []T {
	if in == nil {
		return []T{}
	}
	return in
}

func decodeBoundedBase64(encoded string, maxBytes int) ([]byte, string, error) {
	trimmed := strings.TrimSpace(encoded)
	if trimmed == "" {
		return nil, "INVALID_PAYLOAD", qrscan.ErrEmptyFrame
	}
	// Strip line breaks allowed by MIME/Android Base64.DEFAULT callers before bounds check.
	if strings.ContainsAny(trimmed, "\r\n") {
		trimmed = strings.NewReplacer("\r", "", "\n", "").Replace(trimmed)
	}
	if maxBytes > 0 {
		// Each 4 base64 chars produce at most 3 decoded bytes. Allow 2 trailing padding bytes.
		if (len(trimmed)/4)*3-2 > maxBytes {
			return nil, "FRAME_TOO_LARGE", qrscan.ErrFrameTooLarge
		}
	}
	raw, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid base64 payload: %w", err)
	}
	if maxBytes > 0 && len(raw) > maxBytes {
		return nil, "FRAME_TOO_LARGE", qrscan.ErrFrameTooLarge
	}
	return raw, "", nil
}

func containsControlChar(s string) bool {
	if !utf8.ValidString(s) {
		return true
	}
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) || r == '\u2028' || r == '\u2029' || r == '\uFEFF' {
			return true
		}
		if r == '\u200E' || r == '\u200F' || r == '\u061C' ||
			(r >= '\u202A' && r <= '\u202E') || (r >= '\u2066' && r <= '\u2069') {
			return true
		}
	}
	return false
}

func classifyQRPayload(raw string) QRDecodeResultDTO {
	if len(raw) > maxQRDecodedTextBytes {
		return QRDecodeResultDTO{
			Found:        true,
			IsPairingURI: false,
			Error:        "QR payload exceeds maximum length",
		}
	}
	if containsControlChar(raw) {
		return QRDecodeResultDTO{
			Found:        true,
			IsPairingURI: false,
			Error:        "QR payload contains invalid control characters",
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return QRDecodeResultDTO{Found: false}
	}
	if discovery.IsRelayPairingURI(raw) {
		rp, err := discovery.ParseRelayPairingURI(raw)
		if err == nil {
			return QRDecodeResultDTO{
				Found:                 true,
				Text:                  trimmed,
				IsPairingURI:          true,
				Mode:                  "relay",
				Kind:                  string(deeplink.KindPair),
				HostName:              rp.Name,
				RelayCount:            len(rp.RelayURLs()),
				StaticPublicKeyPinned: len(rp.RelayStaticPublicKeys()) > 0,
				SPKIPinned:            len(rp.RelaySPKIPins()) > 0,
			}
		}
		return QRDecodeResultDTO{
			Found:        true,
			Text:         trimmed,
			IsPairingURI: false,
			Error:        err.Error(),
		}
	}
	if cp, err := discovery.ParsePairingURI(raw); err == nil {
		return QRDecodeResultDTO{
			Found:        true,
			Text:         trimmed,
			IsPairingURI: true,
			Mode:         "companion",
			Kind:         string(deeplink.KindPair),
			HostName:     cp.Name,
		}
	} else {
		if link, dErr := deeplink.Parse(raw); dErr == nil && link.Kind != deeplink.KindPair {
			return QRDecodeResultDTO{
				Found:        true,
				Text:         link.RawURI,
				IsPairingURI: false,
				Kind:         string(link.Kind),
			}
		}
		return QRDecodeResultDTO{
			Found:        true,
			Text:         trimmed,
			IsPairingURI: false,
			Error:        err.Error(),
		}
	}
}
