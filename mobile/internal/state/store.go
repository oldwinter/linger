// Package state holds Linger Mobile's thread-safe reactive AppStore,
// connecting config, discovery, api, realtime SSE, SQLite cache, and UI views.
package state

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/companion"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

// TabIndex identifies the 5 top-level bottom-bar tabs.
const (
	TabRooms   = 0
	TabLive    = 1
	TabWork    = 2
	TabLibrary = 3
	TabMore    = 4
)

// ConnectionPhase describes the active host session lifecycle.
type ConnectionPhase string

const (
	PhaseDisconnected ConnectionPhase = "disconnected"
	PhaseConnecting   ConnectionPhase = "connecting"
	PhaseConnected    ConnectionPhase = "connected"
	PhaseReconnecting ConnectionPhase = "reconnecting"
	PhaseExpired      ConnectionPhase = "expired"
)

// Snapshot is an immutable read-only copy of AppStore state consumed by views.
type Snapshot struct {
	WorkspaceScope             string
	WorkspaceGeneration        uint64
	WorkspaceVerified          bool
	ActiveTab                  int
	Hosts                      []config.HostProfile
	ActiveHost                 *config.HostProfile
	Prefs                      config.AppPreferences
	Phase                      ConnectionPhase
	SSEState                   realtime.StreamState
	Online                     bool
	Suspended                  bool
	BiometricLocked            bool
	RTTMs                      int
	ActiveVia                  string
	ActiveRouteTier            string
	ActiveEndpoint             string
	RelayEncrypted             bool
	RelayPendingCode           string
	RouteDiagnostics           relaytransport.RouteDiagnostics
	CompanionCloudStatus       *companion.ReadOnlySummary
	PushStatus                 pushbridge.Status
	NeedsYouAvailable          bool
	NeedsYouCounts             api.NeedsYouInboxCounts
	BlockedTerminals           []api.NeedsYouInboxHerdrTerminalItem
	WaitingWorkItems           []api.NeedsYouInboxWorkItemEntry
	SnoozedDecisions           []PendingDecisionItem
	SnoozedWorkItems           []api.NeedsYouInboxWorkItemEntry
	SnoozedTerminals           []api.NeedsYouInboxHerdrTerminalItem
	LastHeartbeat              time.Time
	StatusMessage              string
	TransientError             string
	Discovered                 []discovery.DiscoveredHost
	CompanionStatus            *api.CompanionStatus
	Identity                   *api.CurrentIdentity
	Tenants                    []api.Tenant
	TenantID                   string
	Rooms                      []api.RoomListItem
	RoomOrganization           config.RoomSidebarOrganization
	ActiveRuns                 []api.RoomRunStatus
	RunningTasks               []api.TenantRunningTask
	RunningTasksByRoom         map[string][]api.TenantRunningTask
	WorkItems                  []api.WorkItem
	Routines                   []api.Routine
	PocketNotes                []api.PocketNote
	Documents                  []api.Document
	Computers                  []api.LocalComputer
	LocalModels                *api.LocalModelsView
	CacheStats                 cache.CacheStats
	StreamCursors              map[string]int64
	PendingPairURI             string
	PendingDeepLink            string
	LiveHandoff                *pushbridge.LiveHandoffState
	PendingQuickAsks           int
	ComposerReturnSends        bool
	OfflineViewingCache        bool
	Actors                     []api.Actor
	Agents                     []api.TenantAgent
	AgentAvailability          map[string]api.TenantAgentAvailabilitySnapshot
	SkillManifests             []api.SkillManifest
	ModelSource                *api.ModelSourceView
	PendingDecisions           []PendingDecisionItem
	WorkingRoomIDs             map[string]bool
	HostProbes                 map[string]HostProbeResult
	CompanionHealth            *api.CompanionHealth
	CompanionDevices           []api.CompanionDevice
	EdgeStatus                 edgemodel.EngineStatus
	PendingHandoffs            int
	Update                     updater.Snapshot
	StudioSnapshot             *api.LiveStudioSnapshotResponse
	StudioErr                  string
	StudioLoading              bool
	StudioLastSyncedAt         time.Time
	StudioTimelapse            *api.LiveStudioTimelapseResponse
	StudioTimelapseErr         string
	StudioTimelapseUnavailable bool
	StudioTimelapseLoading     bool
	PinnedWidgets              []api.PinnedWidget
	PinnedWidgetsMax           int
	PinnedWidgetsMaxDesktop    int
	PinnedWidgetsDesktopCount  int
	PinnedWidgetsLoading       bool
	PinnedWidgetsErr           string
	PinnedWidgetsSyncedAt      time.Time
	Helpers                    []helpers.Helper
	HelperRecoveredDrafts      []helpers.RecoveredDraft
}

// Options configures AppStore construction.
type Options struct {
	AttachmentCacheDir      string
	ConfigStore             *config.Store
	DataDir                 string
	DeviceName              string
	OnNotify                func() // invokes Window.Update / redraw on state mutation
	OnNavigate              func(tab int, path string)
	OnHTTPClientReady       func(client *http.Client)
	OnPocketSync            func(context.Context)
	OnHapticsChanged        func(enabled bool)
	OnRouteEvent            func(relaytransport.RouteEvent)
	CacheOpener             cache.Opener
	ThemeOverride           *config.ThemePreference
	LanguageOverride        *config.LanguagePreference
	Updater                 *updater.Manager
	PushProvider            pushbridge.Provider
	PushHTTPClient          *http.Client
	PushExchanger           pushbridge.TokenExchanger
	AndroidProgressNotifier pushbridge.AndroidProgressNotifier
	RoomOrgSyncDebounce     time.Duration
	StudioRefreshDebounce   time.Duration
}

// AppStore owns all runtime services and thread-safe application state.
type AppStore struct {
	attachments       attachmentDownloads
	cfg               *config.Store
	dataDir           string
	deviceName        string
	onNotify          func()
	onNavigate        func(tab int, path string)
	onHTTPClientReady func(client *http.Client)
	onPocketSync      func(context.Context)
	onHapticsChanged  func(enabled bool)
	onRouteEvent      func(relaytransport.RouteEvent)
	cacheOpener       cache.Opener
	onThemeChanged    func(config.ThemePreference)
	onLanguageChanged func(config.LanguagePreference)

	platformFields

	mu sync.RWMutex
	// cacheWriteMu serializes SQLite cache writes (RLock) against retraction
	// scrubs (exclusive Lock) so concurrent UpsertRooms/UpsertMessages never
	// block each other while stale writers can never resurrect withdrawn data.
	// Lock ordering invariant: ALWAYS acquire cacheWriteMu BEFORE s.mu.
	cacheWriteMu                sync.RWMutex
	sessionTheme                *config.ThemePreference
	sessionLang                 *config.LanguagePreference
	connGen                     uint64
	selection                   uint64
	workspaceMu                 sync.Mutex
	workspaceScope              string
	profileAddedAt              time.Time
	workspaceGen                uint64
	workspaceKey                config.CredentialBinding
	workspaceCtx                context.Context
	workspaceCancel             context.CancelFunc
	workspaceDrafts             map[string]map[string]string
	workspaceDraftMeta          map[string]map[string]RoomDraftMeta
	connectCancel               context.CancelFunc
	connSessionCtx              context.Context
	connSessionCancel           context.CancelFunc
	refreshRunning              bool
	refreshPending              bool
	refreshSeq                  uint64
	appliedRefreshSeq           uint64
	pendingRoutines             routineRooms
	routineSession              *routineSession
	streamSeen                  bool
	sseRecoveryDrainGen         uint64
	uiPending                   []func()
	activeTab                   int
	phase                       ConnectionPhase
	sseState                    realtime.StreamState
	online                      bool
	offlineGen                  uint64
	recheckIdentity             bool
	rechecking                  chan struct{}
	observedAccountID           string
	observedIdentitySeq         uint64
	drainActive                 int
	drainIdleCh                 chan struct{}
	suspended                   bool
	suspendedAtomic             atomic.Bool
	suspendSeq                  uint64
	resumeEpoch                 uint64
	resumeEpochAtomic           atomic.Uint64
	suspendApplyMu              sync.Mutex
	resumeCancel                context.CancelFunc
	testBeforeResumeLANUpgrade  func(context.Context) func()
	testBeforeLANRoutePublish   func()
	testAfterRelayWithdraw      func()
	testBeforeBindWorkspace     func()
	testAfterBindWorkspace      func()
	testBeforeSupersededErrLock func()
	testBeforeCacheUpsert       func(roomID string)
	testBeforeOnlineMessagePost func(roomID string)
	testUpdateOutboxPayloadHook func(ctx context.Context, cs *cache.Store, id int64, payload any) error
	roomCatchupRetryBaseDelay   time.Duration
	biometricLocked             bool
	notificationPrivacyEpoch    uint64
	rttMs                       int
	rttPinned                   bool
	activeVia                   string
	activeRouteTier             string
	activeEndpoint              string
	relayEncrypted              bool
	relayPendingCode            string
	routeDiag                   relaytransport.RouteDiagnostics
	lastCommittedRouteSeq       uint64
	lastWelcomeInstallSeq       uint64
	welcomePersistMu            sync.Mutex
	preferredRouteSaveSeqByHost map[string]uint64
	companionCloudStatus        *companion.ReadOnlySummary
	pushStatus                  pushbridge.Status
	needsYouAvailable           bool
	needsYouCounts              api.NeedsYouInboxCounts
	blockedTerminals            []api.NeedsYouInboxHerdrTerminalItem
	waitingWorkItems            []api.NeedsYouInboxWorkItemEntry
	needsYouDecisions           []PendingDecisionItem
	snoozedDecisions            []PendingDecisionItem
	snoozedWorkItems            []api.NeedsYouInboxWorkItemEntry
	snoozedTerminals            []api.NeedsYouInboxHerdrTerminalItem
	lastHB                      time.Time
	statusMessage               string
	transientError              string
	pendingPairURI              string
	pendingDeepLink             string
	liveHandoff                 *pushbridge.LiveHandoffState
	pendingQuickAsks            int
	memQuickAsks                []quickAskMemJob
	onQuickAskFlushed           func(count int)
	messageDrainMu              sync.Mutex
	edgeHandoffDrainMu          sync.Mutex
	quickAskDrainMu             sync.Mutex

	client                *api.Client
	stream                *realtime.StreamManager
	streamCancel          context.CancelFunc
	presentation          *realtime.RunPresentationTracker
	cacheStore            *cache.Store
	browser               *discovery.Browser
	browserCancel         context.CancelFunc
	discoveryWanted       bool
	discoveryParentCtx    context.Context
	discovered            []discovery.DiscoveredHost
	companionStatus       *api.CompanionStatus
	identity              *api.CurrentIdentity
	identityHostID        string
	tenants               []api.Tenant
	tenantID              string
	rooms                 []api.RoomListItem
	activeRuns            []api.RoomRunStatus
	runningTasks          []api.TenantRunningTask
	runningTasksByRoom    map[string][]api.TenantRunningTask
	workItems             []api.WorkItem
	routines              []api.Routine
	pocketNotes           []api.PocketNote
	documents             []api.Document
	computers             []api.LocalComputer
	computersLoaded       bool
	pausedTargetOutbox    map[int64]pausedOutboxMarker
	localModels           *api.LocalModelsView
	cacheStats            cache.CacheStats
	offlineViewingCache   bool
	actors                []api.Actor
	agents                []api.TenantAgent
	allHelperAgents       []api.TenantAgent
	agentAvailability     map[string]api.TenantAgentAvailabilitySnapshot
	skillManifests        []api.SkillManifest
	modelSource           *api.ModelSourceView
	roomMessages          map[string][]api.Message
	roomBodies            roomBodySync
	roomHasMore           map[string]bool
	roomNextCursor        map[string]string
	roomDrafts            map[string]string
	roomDraftMeta         map[string]RoomDraftMeta
	roomDraftSeq          map[string]uint64
	roomPins              map[string][]api.Message
	retractedMessages     map[string]map[string]bool
	retractedRoomOrder    map[string][]string
	retractedOrder        []retractedTombstoneEntry
	retractedTotal        int
	inferredRetractedSeq  map[string]map[string]int64
	pendingCacheScrubs    map[string]map[string]bool
	nextInFlightSendID    uint64
	inFlightSends         map[uint64]*inFlightSend
	onMessageRetracted    func(RetractedMessageEvent)
	nextCancelAttemptSeq  uint64
	cancelAttemptSeq      map[string]uint64
	nextRunMutationSeq    uint64
	runMutationSeq        map[string]uint64
	recentTerminalRuns    map[string]terminalRunWatermark
	runPresEvents         map[string][]api.RuntimePresentationEvent
	pendingDecisions      []PendingDecisionItem
	workingRoomIDs        map[string]bool
	hostProbes            map[string]HostProbeResult
	companionHealth       *api.CompanionHealth
	companionDevices      []api.CompanionDevice
	edgeModel             *edgemodel.EdgeModel
	edgeFenceGen          atomic.Uint64
	edgeStreamMu          sync.Mutex
	edgeStreamClosed      bool
	nextEdgeStreamNum     uint64
	activeEdgeStream      *activeEdgeStream
	onEdgeStreamEvent     func(EdgeStreamEvent)
	edgePump              *edgeStreamPump
	edgeProducersInFlight int
	edgeStreamWG          sync.WaitGroup
	pendingHandoffs       int
	memHandoffs           []edgeHandoffJob
	updaterMgr            *updater.Manager
	pushMgr               *pushbridge.Manager

	orgSyncDebounce      time.Duration
	orgSyncGen           uint64
	orgRevision          uint64
	orgLastAppliedPutRev uint64
	orgCloudDisabled     bool
	orgSyncTenantID      string
	orgPendingPush       bool
	orgPutInFlight       bool
	orgPutRerun          bool
	orgPutTimer          *time.Timer
	orgPutCancel         context.CancelFunc
	orgGetCancel         context.CancelFunc
	orgSyncWG            sync.WaitGroup
	bgWG                 sync.WaitGroup
	closeCtx             context.Context
	closeCancel          context.CancelFunc

	studioRefreshDebounce      time.Duration
	studioRefreshTimer         *time.Timer
	studioSnapshot             *api.LiveStudioSnapshotResponse
	studioErr                  string
	studioLoading              bool
	studioLastSyncedAt         time.Time
	studioTimelapse            *api.LiveStudioTimelapseResponse
	studioTimelapseErr         string
	studioTimelapseUnavailable bool
	studioTimelapseLoading     bool

	pinnedWidgets             []api.PinnedWidget
	pinnedWidgetsMax          int
	pinnedWidgetsMaxDesktop   int
	pinnedWidgetsDesktopCount int
	pinnedWidgetsLoading      bool
	pinnedWidgetsErr          string
	pinnedWidgetsSyncedAt     time.Time
	pinnedWidgetsMutGen       uint64

	helpers               []helpers.Helper
	helperRecoveredDrafts []helpers.RecoveredDraft
	helperRestoreInFlight map[string]bool
	helperBackend         HelperBackend
}

// NewAppStore initializes an AppStore with 5 independent per-tab routers.
func NewAppStore(opts Options) *AppStore {
	if opts.AttachmentCacheDir == "" && opts.DataDir != "" {
		opts.AttachmentCacheDir = filepath.Join(opts.DataDir, "cache")
	}
	cfgStore := opts.ConfigStore
	if cfgStore == nil {
		cfgStore = config.NewStore(nil, nil)
	}
	prefs := cfgStore.Preferences()
	var sessTheme *config.ThemePreference
	if opts.ThemeOverride != nil {
		norm := config.NormalizeThemePreference(string(*opts.ThemeOverride))
		sessTheme = &norm
		prefs.Theme = norm
	}
	var sessLang *config.LanguagePreference
	if opts.LanguageOverride != nil {
		norm := config.NormalizeLanguagePreference(string(*opts.LanguageOverride))
		sessLang = &norm
		prefs.Language = norm
	}
	if opts.LanguageOverride != nil || prefs.Language != config.LanguageSystem {
		i18n.SetPreference(prefs.Language)
	}
	orgDebounce := opts.RoomOrgSyncDebounce
	if orgDebounce <= 0 {
		orgDebounce = DefaultRoomOrgSyncDebounce
	}
	studioDebounce := opts.StudioRefreshDebounce
	if studioDebounce <= 0 {
		studioDebounce = DefaultStudioRefreshDebounce
	}
	closeCtx, closeCancel := context.WithCancel(context.Background())
	s := &AppStore{
		attachments:           attachmentDownloads{dir: opts.AttachmentCacheDir},
		cfg:                   cfgStore,
		closeCtx:              closeCtx,
		closeCancel:           closeCancel,
		dataDir:               opts.DataDir,
		deviceName:            sanitizeDeviceName(opts.DeviceName),
		onNotify:              opts.OnNotify,
		onNavigate:            opts.OnNavigate,
		onHTTPClientReady:     opts.OnHTTPClientReady,
		onPocketSync:          opts.OnPocketSync,
		onHapticsChanged:      opts.OnHapticsChanged,
		onRouteEvent:          opts.OnRouteEvent,
		cacheOpener:           opts.CacheOpener,
		sessionTheme:          sessTheme,
		sessionLang:           sessLang,
		orgSyncDebounce:       orgDebounce,
		studioRefreshDebounce: studioDebounce,
		phase:                 PhaseDisconnected,
		sseState:              realtime.StateDisconnected,
		online:                true,
		biometricLocked:       prefs.BiometricLock,
		agentAvailability:     map[string]api.TenantAgentAvailabilitySnapshot{},
		roomMessages:          map[string][]api.Message{},
		roomHasMore:           map[string]bool{},
		roomNextCursor:        map[string]string{},
		roomDrafts:            map[string]string{},
		roomDraftMeta:         map[string]RoomDraftMeta{},
		roomDraftSeq:          map[string]uint64{},
		roomPins:              map[string][]api.Message{},
		retractedMessages:     map[string]map[string]bool{},
		retractedRoomOrder:    map[string][]string{},
		inferredRetractedSeq:  map[string]map[string]int64{},
		pendingCacheScrubs:    map[string]map[string]bool{},
		inFlightSends:         map[uint64]*inFlightSend{},
		runPresEvents:         map[string][]api.RuntimePresentationEvent{},
		workingRoomIDs:        map[string]bool{},
		hostProbes:            map[string]HostProbeResult{},
		helperRestoreInFlight: map[string]bool{},
		edgeModel:             edgemodel.New(prefs.EdgeAI),
		pushMgr: pushbridge.NewManager(pushbridge.Options{
			ConfigStore:             cfgStore,
			Provider:                opts.PushProvider,
			HTTPClient:              opts.PushHTTPClient,
			Exchanger:               opts.PushExchanger,
			AndroidProgressNotifier: opts.AndroidProgressNotifier,
		}),
		platformFields: newPlatformFields(),
	}
	s.notifyHapticsChanged(prefs.HapticsEnabled())
	if _, ok := cfgStore.ActiveHost(); !ok {
		// Guide first-time users directly to More / Connection Hub.
		s.activeTab = TabMore
		s.replacePlatformRouter(TabMore, "/more/connect")
		s.emitNavigate(TabMore, "/more/connect")
	}
	if s.pushMgr != nil {
		s.pushMgr.SetLiveActivitySessionAuthorizer(s.authorizeLiveActivitySession)
		s.pushStatus = s.pushMgr.Status()
	}
	s.browser = discovery.NewBrowser(func(found []discovery.DiscoveredHost) {
		s.mu.Lock()
		s.discovered = found
		s.mu.Unlock()
		s.notify()
	})
	if opts.Updater != nil {
		s.updaterMgr = opts.Updater
	} else {
		cacheDir := ""
		if strings.TrimSpace(opts.DataDir) != "" {
			cacheDir = filepath.Join(strings.TrimSpace(opts.DataDir), "cache")
		}
		s.updaterMgr = updater.NewManager(updater.Options{
			CacheDir: cacheDir,
			LoadPrefs: func() config.UpdatePreferences {
				return s.cfg.Preferences().Updates
			},
			SavePrefs: func(u config.UpdatePreferences) error {
				return s.SetUpdatePreferences(u)
			},
			OnChange: func(_ updater.Snapshot) {
				s.notify()
			},
		})
	}
	return s
}

// SetNotifier sets the UI repaint callback (e.g. calling win.Update).
func (s *AppStore) SetNotifier(fn func()) {
	s.mu.Lock()
	s.onNotify = fn
	s.mu.Unlock()
}

// SetOnThemeChanged registers a runtime callback invoked whenever ThemePreference changes.
func (s *AppStore) SetOnThemeChanged(fn func(config.ThemePreference)) {
	s.mu.Lock()
	s.onThemeChanged = fn
	s.mu.Unlock()
}

// SetOnLanguageChanged registers a runtime callback invoked whenever LanguagePreference changes.
func (s *AppStore) SetOnLanguageChanged(fn func(config.LanguagePreference)) {
	s.mu.Lock()
	s.onLanguageChanged = fn
	s.mu.Unlock()
}

// SetDataDir updates the base directory used for per-host SQLite cache files.
func (s *AppStore) SetDataDir(dir string) {
	trimmed := strings.TrimSpace(dir)
	s.mu.Lock()
	s.dataDir = trimmed
	upd := s.updaterMgr
	s.mu.Unlock()
	if upd != nil && trimmed != "" {
		upd.SetCacheDir(filepath.Join(trimmed, "cache"))
	}
}

// Updater returns the app update manager.
func (s *AppStore) Updater() *updater.Manager {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.updaterMgr
}

// SetUpdater replaces the active update manager (primarily for UI tests).
func (s *AppStore) SetUpdater(m *updater.Manager) {
	s.mu.Lock()
	s.updaterMgr = m
	s.mu.Unlock()
	s.notify()
}

// SetUpdatePreferences persists app update preferences without clobbering other fields.
func (s *AppStore) SetUpdatePreferences(u config.UpdatePreferences) error {
	p := s.effectivePreferences()
	p.Updates = config.NormalizeUpdatePreferences(u)
	return s.UpdatePreferences(p)
}

// WorldRadioPreferences returns normalized World Radio preferences.
func (s *AppStore) WorldRadioPreferences() config.WorldRadioPreferences {
	return s.cfg.WorldRadioPreferences()
}

// UpdateWorldRadioPreferences atomically mutates and persists World Radio preferences
// and notifies listeners when updated.
func (s *AppStore) UpdateWorldRadioPreferences(mutate func(*config.WorldRadioPreferences) error) (config.WorldRadioPreferences, error) {
	updated, err := s.cfg.UpdateWorldRadioPreferences(mutate)
	if err != nil {
		return config.WorldRadioPreferences{}, err
	}
	s.notify()
	return updated, nil
}

func (s *AppStore) notify() {
	s.mu.RLock()
	fn := s.onNotify
	s.mu.RUnlock()
	if fn != nil {
		fn()
	}
}

func (s *AppStore) effectivePreferencesLocked() config.AppPreferences {
	prefs := s.cfg.Preferences()
	if s.sessionTheme != nil {
		prefs.Theme = *s.sessionTheme
	}
	if s.sessionLang != nil {
		prefs.Language = *s.sessionLang
	}
	return prefs
}

func (s *AppStore) effectivePreferences() config.AppPreferences {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.effectivePreferencesLocked()
}

// Project the same eligible routes into native host forms and diagnostics
// as the dialer uses. Keep suppressed legacy entries in storage for rollback.
func visibleHost(h config.HostProfile) config.HostProfile {
	if !h.RelayListKnown {
		for url := range h.RelaySPKIPins {
			if url != h.ManualRelayURL && relaytransport.RetiredOrigin(url) {
				delete(h.RelaySPKIPins, url)
			}
		}
		for url := range h.RelayStaticPublicKeys {
			if url != h.ManualRelayURL && relaytransport.RetiredOrigin(url) {
				delete(h.RelayStaticPublicKeys, url)
			}
		}
	}
	h.RelayURLs = h.EffectiveRelayURLs()
	h.RelayURL = ""
	if len(h.RelayURLs) > 0 {
		h.RelayURL = h.RelayURLs[0]
	}
	return h
}

// Snapshot returns a thread-safe point-in-time snapshot for UI rendering.
func (s *AppStore) Snapshot() Snapshot {
	s.mu.RLock()
	upd := s.updaterMgr
	clientRef := s.client
	s.mu.RUnlock()
	var updateSnap updater.Snapshot
	if upd != nil {
		updateSnap = upd.Snapshot()
	}
	liveRouteSnap := snapshotClientRoute(clientRef)

	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.client != clientRef {
		liveRouteSnap = nil
	}
	prefs := s.effectivePreferencesLocked()
	hosts := s.cfg.Hosts()
	for i := range hosts {
		hosts[i] = visibleHost(hosts[i])
	}
	var activeHost *config.HostProfile
	if h, ok := s.cfg.ActiveHost(); ok {
		h = visibleHost(h)
		activeHost = &h
	}
	session := s.outboxSessionLocked()
	if session.Scope == "" && activeHost != nil {
		activeHost.AccountID = ""
		for i := range hosts {
			if hosts[i].ID == activeHost.ID {
				hosts[i].AccountID = ""
			}
		}
	}
	if s.biometricLocked || s.phase == PhaseExpired || (s.workspaceScope != "" && session.Scope == "") {
		return Snapshot{ActiveTab: s.activeTab, ActiveHost: activeHost, Hosts: hosts, Prefs: prefs, Phase: s.phase, SSEState: s.sseState, Online: s.online, Suspended: s.suspended, BiometricLocked: s.biometricLocked, WorkspaceGeneration: s.workspaceGen, RelayPendingCode: s.relayPendingCode, TransientError: s.transientError, Update: updateSnap}
	}
	var cursors map[string]int64
	if s.stream != nil {
		cursors = s.stream.Cursors()
	}
	var compCopy *api.CompanionStatus
	if s.companionStatus != nil {
		c := *s.companionStatus
		compCopy = &c
	}
	var idCopy *api.CurrentIdentity
	if s.identity != nil {
		id := *s.identity
		idCopy = &id
	}
	var lmCopy *api.LocalModelsView
	if s.localModels != nil {
		lm := *s.localModels
		lmCopy = &lm
	}
	var msCopy *api.ModelSourceView
	if s.modelSource != nil {
		ms := *s.modelSource
		msCopy = &ms
	}
	availCopy := make(map[string]api.TenantAgentAvailabilitySnapshot, len(s.agentAvailability))
	for k, v := range s.agentAvailability {
		availCopy[k] = v
	}
	workingCopy := make(map[string]bool, len(s.workingRoomIDs))
	for k, v := range s.workingRoomIDs {
		workingCopy[k] = v
	}
	runningTasksCopy := append([]api.TenantRunningTask(nil), s.runningTasks...)
	var runningTasksByRoomCopy map[string][]api.TenantRunningTask
	if len(s.runningTasksByRoom) > 0 {
		runningTasksByRoomCopy = make(map[string][]api.TenantRunningTask, len(s.runningTasksByRoom))
		for k, v := range s.runningTasksByRoom {
			runningTasksByRoomCopy[k] = append([]api.TenantRunningTask(nil), v...)
		}
	}
	probesCopy := make(map[string]HostProbeResult, len(s.hostProbes))
	for k, v := range s.hostProbes {
		probesCopy[k] = v
	}
	var healthCopy *api.CompanionHealth
	if s.companionHealth != nil {
		hc := *s.companionHealth
		healthCopy = &hc
	}

	var liveHandoffCopy *pushbridge.LiveHandoffState
	if s.liveHandoff != nil {
		lh := *s.liveHandoff
		liveHandoffCopy = &lh
	}

	routeFields, cloudStatusCopy, rttMs := s.snapshotRouteAndCompanionLocked(liveRouteSnap)
	return Snapshot{
		WorkspaceScope: session.Scope, WorkspaceGeneration: session.Generation, WorkspaceVerified: session.Verified,
		ActiveTab:                  s.activeTab,
		Hosts:                      hosts,
		ActiveHost:                 activeHost,
		Prefs:                      prefs,
		Phase:                      s.phase,
		SSEState:                   s.sseState,
		Online:                     s.online,
		Suspended:                  s.suspended,
		BiometricLocked:            s.biometricLocked,
		RTTMs:                      rttMs,
		ActiveVia:                  routeFields.activeVia,
		ActiveRouteTier:            routeFields.activeRouteTier,
		ActiveEndpoint:             routeFields.activeEndpoint,
		RelayEncrypted:             routeFields.relayEncrypted,
		RelayPendingCode:           s.relayPendingCode,
		RouteDiagnostics:           routeFields.routeDiag,
		CompanionCloudStatus:       cloudStatusCopy,
		PushStatus:                 s.pushStatus,
		NeedsYouAvailable:          s.needsYouAvailable,
		NeedsYouCounts:             s.needsYouCounts,
		BlockedTerminals:           append([]api.NeedsYouInboxHerdrTerminalItem(nil), s.blockedTerminals...),
		WaitingWorkItems:           append([]api.NeedsYouInboxWorkItemEntry(nil), s.waitingWorkItems...),
		SnoozedDecisions:           append([]PendingDecisionItem(nil), s.snoozedDecisions...),
		SnoozedWorkItems:           append([]api.NeedsYouInboxWorkItemEntry(nil), s.snoozedWorkItems...),
		SnoozedTerminals:           append([]api.NeedsYouInboxHerdrTerminalItem(nil), s.snoozedTerminals...),
		LastHeartbeat:              s.lastHB,
		StatusMessage:              s.statusMessage,
		TransientError:             s.transientError,
		Discovered:                 append([]discovery.DiscoveredHost(nil), s.discovered...),
		CompanionStatus:            compCopy,
		Identity:                   idCopy,
		Tenants:                    append([]api.Tenant(nil), s.tenants...),
		TenantID:                   s.tenantID,
		Rooms:                      append([]api.RoomListItem(nil), s.rooms...),
		RoomOrganization:           s.loadRoomOrganizationLocked(),
		ActiveRuns:                 append([]api.RoomRunStatus(nil), s.activeRuns...),
		RunningTasks:               runningTasksCopy,
		RunningTasksByRoom:         runningTasksByRoomCopy,
		WorkItems:                  append([]api.WorkItem(nil), s.workItems...),
		Routines:                   append([]api.Routine(nil), s.routines...),
		PocketNotes:                append([]api.PocketNote(nil), s.pocketNotes...),
		Documents:                  append([]api.Document(nil), s.documents...),
		Computers:                  append([]api.LocalComputer(nil), s.computers...),
		LocalModels:                lmCopy,
		CacheStats:                 s.cacheStats,
		StreamCursors:              cursors,
		PendingPairURI:             s.pendingPairURI,
		PendingDeepLink:            s.pendingDeepLink,
		LiveHandoff:                liveHandoffCopy,
		PendingQuickAsks:           s.pendingQuickAsks + len(s.memQuickAsks),
		ComposerReturnSends:        prefs.ComposerReturnSends,
		OfflineViewingCache:        s.offlineViewingCache,
		Actors:                     append([]api.Actor(nil), s.actors...),
		Agents:                     append([]api.TenantAgent(nil), s.agents...),
		AgentAvailability:          availCopy,
		SkillManifests:             append([]api.SkillManifest(nil), s.skillManifests...),
		ModelSource:                msCopy,
		PendingDecisions:           append([]PendingDecisionItem(nil), s.pendingDecisions...),
		WorkingRoomIDs:             workingCopy,
		HostProbes:                 probesCopy,
		CompanionHealth:            healthCopy,
		CompanionDevices:           append([]api.CompanionDevice(nil), s.companionDevices...),
		EdgeStatus:                 s.edgeModel.Status(),
		PendingHandoffs:            s.pendingHandoffs + len(s.memHandoffs),
		Update:                     updateSnap,
		StudioSnapshot:             cloneStudioSnapshot(s.studioSnapshot),
		StudioErr:                  s.studioErr,
		StudioLoading:              s.studioLoading,
		StudioLastSyncedAt:         s.studioLastSyncedAt,
		StudioTimelapse:            cloneStudioTimelapse(s.studioTimelapse),
		StudioTimelapseErr:         s.studioTimelapseErr,
		StudioTimelapseUnavailable: s.studioTimelapseUnavailable,
		StudioTimelapseLoading:     s.studioTimelapseLoading,
		PinnedWidgets:              clonePinnedWidgets(s.pinnedWidgets),
		PinnedWidgetsMax:           max(s.pinnedWidgetsMax, api.DefaultMaxPinnedWidgets),
		PinnedWidgetsMaxDesktop:    max(s.pinnedWidgetsMaxDesktop, api.DefaultMaxDesktopPinnedWidgets),
		PinnedWidgetsDesktopCount:  s.pinnedWidgetsDesktopCount,
		PinnedWidgetsLoading:       s.pinnedWidgetsLoading,
		PinnedWidgetsErr:           s.pinnedWidgetsErr,
		PinnedWidgetsSyncedAt:      s.pinnedWidgetsSyncedAt,
		Helpers:                    cloneHelpers(s.helpers),
		HelperRecoveredDrafts:      append([]helpers.RecoveredDraft(nil), s.helperRecoveredDrafts...),
	}
}

// Client returns the active *api.Client (nil when disconnected).
func (s *AppStore) Client() *api.Client {
	return s.OutboxSession().Client
}

// ConnectionContext returns a context tied to the active host connection
// lifetime. It is canceled immediately when Disconnect or another ConnectHost runs.
func (s *AppStore) ConnectionContext() context.Context {
	s.mu.RLock()
	ctx := s.connSessionCtx
	s.mu.RUnlock()
	if ctx != nil {
		return ctx
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	return canceled
}

// OutboxSession binds the client, tenant and cache to the same host even if
// another connection replaces them while a request is in flight.
type OutboxSession struct {
	MediaBase  string
	Scope      string
	Generation uint64
	Verified   bool
	Lifetime   context.Context
	Client     *api.Client
	Cache      *cache.Store
	TenantID   string
	Online     bool
	connGen    uint64
	offlineGen uint64
	hostID     string
}

func (s *AppStore) OutboxSession() OutboxSession {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.outboxSessionLocked()
}

// Cache returns the active host's SQLite *cache.Store (nil when disconnected or not opened).
func (s *AppStore) Cache() *cache.Store {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.outboxSessionLocked().Cache
}

// Notify triggers a UI repaint callback when child screen controllers mutate state.
func (s *AppStore) Notify() {
	s.notify()
}

// SetActiveTab switches the active bottom tab.
func (s *AppStore) SetActiveTab(idx int) {
	if idx < 0 || idx > 4 {
		return
	}
	s.mu.Lock()
	s.activeTab = idx
	s.mu.Unlock()
	s.notify()
}

// SetTransientError sets a user-visible inline error banner.
func (s *AppStore) SetTransientError(msg string) {
	s.mu.Lock()
	s.transientError = strings.TrimSpace(msg)
	s.mu.Unlock()
	s.notify()
}

// ClearTransientError removes any transient error banner.
func (s *AppStore) ClearTransientError() {
	s.mu.Lock()
	s.transientError = ""
	s.mu.Unlock()
	s.notify()
}

// SetStatusMessage sets an informational banner message.
func (s *AppStore) SetStatusMessage(msg string) {
	s.mu.Lock()
	s.statusMessage = strings.TrimSpace(msg)
	s.mu.Unlock()
	s.notify()
}

// SetRTTMs overrides the measured connection RTT in milliseconds (used by deterministic UI snapshots).
func (s *AppStore) SetRTTMs(ms int) {
	if ms < 0 {
		ms = 0
	}
	s.mu.Lock()
	s.rttMs = ms
	s.rttPinned = true
	s.mu.Unlock()
	s.notify()
}

// EnqueueUI schedules fn to run on the UI thread before the next frame renders.
func (s *AppStore) EnqueueUI(fn func()) {
	if fn == nil {
		return
	}
	s.mu.Lock()
	s.uiPending = append(s.uiPending, fn)
	s.mu.Unlock()
	s.notify()
}

// DrainUI executes any queued UI-thread actions (must be called on the UI thread).
func (s *AppStore) DrainUI() {
	s.mu.Lock()
	if len(s.uiPending) == 0 {
		s.mu.Unlock()
		return
	}
	q := s.uiPending
	s.uiPending = nil
	s.mu.Unlock()
	for _, fn := range q {
		fn()
	}
}

// SetPendingPairURI records an incoming linger://pair?... deep link and routes to Connection Hub.
func (s *AppStore) SetPendingPairURI(uri string) {
	s.mu.Lock()
	s.pendingPairURI = strings.TrimSpace(uri)
	s.activeTab = TabMore
	s.queuePlatformRouterLocked(TabMore, "/more/connect")
	s.mu.Unlock()
	s.emitNavigate(TabMore, "/more/connect")
	s.notify()
}

// ConsumePendingPairURI returns and clears the pending deep-link URI.
func (s *AppStore) ConsumePendingPairURI() string {
	s.mu.Lock()
	u := s.pendingPairURI
	s.pendingPairURI = ""
	s.mu.Unlock()
	return u
}

// IsBiometricLocked reports whether the app overlay is currently biometric-locked.
func (s *AppStore) IsBiometricLocked() bool {
	s.mu.RLock()
	locked := s.biometricLocked
	s.mu.RUnlock()
	return locked
}

func (s *AppStore) setBiometricLockedLocked(locked bool) {
	if s.biometricLocked == locked {
		return
	}
	s.biometricLocked = locked
	if locked {
		s.pauseRoomOrgLocked()
		s.recheckIdentity = s.workspaceScope != ""
		s.liveHandoff = nil
		if s.pushMgr != nil {
			s.pushMgr.ResetLiveActivityState()
		}
	}
	s.invalidateRefreshLocked()
	s.advanceWorkspaceLocked()
}

// SetBiometricLocked locks or unlocks the app overlay.
func (s *AppStore) SetBiometricLocked(locked bool) {
	s.mu.Lock()
	s.setBiometricLockedLocked(locked)
	resume := !locked && s.client != nil && s.online && s.identityHostID != ""
	ctx := s.connSessionCtx
	if resume && ctx != nil {
		s.beginBackgroundDrainLocked()
	}
	var (
		reconcileClient *api.Client
		reconcileGen    uint64
		reconcileEpoch  uint64
		reconcileCtx    context.Context
	)
	if !locked && !s.suspended && s.client != nil &&
		s.phase != PhaseExpired && s.relayPendingCode == "" &&
		s.activeRouteTier != "" && s.activeRouteTier != relaytransport.RouteLAN {
		reconcileClient = s.client
		reconcileGen = s.connGen
		reconcileEpoch = s.resumeEpoch
		if s.connSessionCtx != nil {
			reconcileCtx = s.connSessionCtx
		} else {
			reconcileCtx = context.Background()
		}
	}
	s.mu.Unlock()
	if reconcileClient != nil && reconcileCtx.Err() == nil {
		s.publishUpgradedRoute(
			reconcileGen,
			reconcileEpoch,
			reconcileClient,
			reconcileCtx,
			reconcileCtx,
			func() bool {
				return reconcileCtx.Err() == nil &&
					!s.suspendedAtomic.Load() &&
					s.resumeEpochAtomic.Load() == reconcileEpoch
			},
		)
	}
	if resume && ctx != nil {
		s.bgWG.Go(func() {
			defer s.endBackgroundDrain()
			s.resumeWorkspace(ctx)
		})
	}
	s.notify()
}

// UpdatePreferences persists new AppPreferences and fires theme/language callbacks when changed.
func (s *AppStore) UpdatePreferences(prefs config.AppPreferences) error {
	prefs.Theme = config.NormalizeThemePreference(string(prefs.Theme))
	prefs.Language = config.NormalizeLanguagePreference(string(prefs.Language))

	s.mu.Lock()
	prev := s.effectivePreferencesLocked()
	prevDisk := s.cfg.Preferences()
	if prefs.Equal(prev) && i18n.ActivePreference() == prefs.Language {
		s.mu.Unlock()
		return nil
	}
	disk := prefs.Clone()
	themeChanged := prefs.Theme != prev.Theme
	langChanged := prefs.Language != prev.Language
	if themeChanged {
		s.sessionTheme = nil
	} else {
		disk.Theme = prevDisk.Theme
	}
	if langChanged {
		s.sessionLang = nil
	} else {
		disk.Language = prevDisk.Language
	}
	onTheme := s.onThemeChanged
	onLang := s.onLanguageChanged
	s.mu.Unlock()

	if !disk.Equal(prevDisk) {
		if err := s.cfg.SetPreferences(disk); err != nil {
			return err
		}
	}
	if themeChanged && onTheme != nil {
		onTheme(prefs.Theme)
	}
	if langChanged && onLang != nil {
		onLang(prefs.Language)
	}
	if langChanged || i18n.ActivePreference() != prefs.Language {
		i18n.SetPreference(prefs.Language)
	}
	if langChanged {
		if session, ah, ok := s.sessionWithHostFor(context.Background()); ok && ah.PushEnabled && session.Client != nil {
			go func(sess OutboxSession) {
				ctx, release := sess.Bind(context.Background())
				defer release()
				_, _ = s.SyncPushGrant(ctx)
			}(session)
		}
	}
	if s.edgeModel != nil {
		s.edgeModel.Configure(prefs.EdgeAI)
	}
	s.notifyHapticsChanged(prefs.HapticsEnabled())
	s.notify()
	return nil
}

// SetHapticsPreference enables or disables tactile haptic feedback and persists it.
func (s *AppStore) SetHapticsPreference(enabled bool) error {
	p := s.effectivePreferences()
	p.HapticsDisabled = !enabled
	return s.UpdatePreferences(p)
}

// SetThemePreference updates the Town Light/Dark/System theme preference.
func (s *AppStore) SetThemePreference(pref config.ThemePreference) error {
	p := s.effectivePreferences()
	p.Theme = config.NormalizeThemePreference(string(pref))
	return s.UpdatePreferences(p)
}

// SetLanguagePreference updates the System/English/Simplified Chinese language preference.
func (s *AppStore) SetLanguagePreference(pref config.LanguagePreference) error {
	p := s.effectivePreferences()
	p.Language = config.NormalizeLanguagePreference(string(pref))
	return s.UpdatePreferences(p)
}

// SetBiometricPreference toggles Biometric App Lock.
func (s *AppStore) SetBiometricPreference(enabled bool) error {
	p := s.effectivePreferences()
	p.BiometricLock = enabled
	if !enabled {
		s.SetBiometricLocked(false)
	}
	return s.UpdatePreferences(p)
}

func (s *AppStore) beginBackgroundDrainLocked() {
	s.drainActive++
	if s.drainIdleCh == nil {
		s.drainIdleCh = make(chan struct{})
	}
}

func (s *AppStore) beginBackgroundDrain() {
	s.mu.Lock()
	s.beginBackgroundDrainLocked()
	s.mu.Unlock()
}

func (s *AppStore) endBackgroundDrain() {
	s.mu.Lock()
	s.drainActive--
	if s.drainActive == 0 && s.drainIdleCh != nil {
		close(s.drainIdleCh)
		s.drainIdleCh = nil
	}
	s.mu.Unlock()
}

// WaitBackgroundDrains blocks until all currently scheduled background outbox
// drain tasks finish or ctx is canceled.
func (s *AppStore) WaitBackgroundDrains(ctx context.Context) error {
	for {
		s.mu.RLock()
		ch := s.drainIdleCh
		s.mu.RUnlock()
		if ch == nil {
			return nil
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (s *AppStore) drainOutboxes(ctx context.Context) {
	session := s.SessionFor(ctx)
	s.drainOutboxesForSession(ctx, session)
}

func (s *AppStore) drainOutboxesForSession(ctx context.Context, session OutboxSession) {
	if !session.Online || session.Client == nil {
		return
	}
	s.beginBackgroundDrain()
	defer s.endBackgroundDrain()
	ctx, cancel := session.Bind(ctx)
	defer cancel()
	_, _ = s.DrainMessageOutbox(ctx)
	_, _ = s.DrainEdgeHandoffOutbox(ctx)
	_, _ = s.DrainQuickAskOutbox(ctx)
	if s.onPocketSync != nil && ctx.Err() == nil {
		s.onPocketSync(ctx)
	}
}

// SetOnline propagates OS network reachability changes to the SSE engine.
func (s *AppStore) SetOnline(online bool) {
	s.mu.Lock()
	if s.online && !online {
		s.offlineGen++
		s.pauseWorkspaceLocked()
		s.rechecking = nil
	} else if !s.online && online {
		// Even a successful refresh while offline is not a verification
		// for the new transport. Fence attempts that started before this edge.
		s.invalidateRefreshLocked()
		if s.workspaceScope != "" && s.identity != nil {
			s.recheckIdentity = true
			s.advanceWorkspaceLocked()
		}
	}
	s.online = online
	stream, client, ctx, gen := s.stream, s.client, s.connSessionCtx, s.connGen
	if online {
		s.transientError = ""
	}
	recover := online && client != nil && !s.biometricLocked && s.rechecking == nil
	var ready chan struct{}
	if recover && s.recheckIdentity {
		ready = make(chan struct{})
		s.rechecking = ready
	}
	if recover {
		s.beginBackgroundDrainLocked()
	}
	s.mu.Unlock()
	if stream != nil {
		stream.SetOnline(online)
	}
	if recover {
		if ctx == nil {
			ctx = s.closeContext()
		}
		s.bgWG.Go(func() {
			defer s.endBackgroundDrain()
			s.TryLANUpgrade(ctx)
			if ready != nil {
				verifiedSession, err := s.refreshHost(ctx, nil, ready, true)
				s.mu.Lock()
				current := s.connGen == gen && s.rechecking == ready
				if current {
					s.rechecking = nil
				}
				close(ready)
				s.mu.Unlock()
				if !current || err != nil {
					return
				}
				s.notify()
				if verifiedSession.Verified {
					s.onRoomOrgOnlineRecovered()
					s.drainOutboxesForSession(ctx, verifiedSession)
				}
				return
			}
			if s.OutboxSession().Verified {
				s.onRoomOrgOnlineRecovered()
				s.drainOutboxes(ctx)
			} else {
				s.resumeWorkspace(ctx)
			}
		})
	}
	s.notify()
}

// Suspended reports whether the store is currently in OS background/suspended state.
func (s *AppStore) Suspended() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.suspended
}

// syncSuspendTargets serializes delivery of the latest suspend state to the
// active SSE stream and API/Relay client outside s.mu, re-reading until
// suspendSeq converges so concurrent SetSuspended / connectHost / startStream
// edges can never overwrite a newer resume with a stale suspend.
func (s *AppStore) syncSuspendTargets() {
	s.suspendApplyMu.Lock()
	defer s.suspendApplyMu.Unlock()
	for {
		s.mu.RLock()
		seq := s.suspendSeq
		suspended := s.suspended
		stream := s.stream
		client := s.client
		s.mu.RUnlock()

		if stream != nil {
			stream.SetSuspended(suspended)
		}
		if client != nil {
			client.SetSuspended(suspended)
		}

		s.mu.RLock()
		done := s.suspendSeq == seq
		s.mu.RUnlock()
		if done {
			return
		}
	}
}

// SetSuspended propagates OS background/sleep transitions to the SSE engine,
// Noise_XK relay transport keepalives, mDNS discovery browser, and biometric lock.
func (s *AppStore) SetSuspended(suspended bool) {
	s.SetSuspendedWithLock(suspended, true)
}

// SetSuspendedWithLock propagates OS background/sleep transitions and optionally
// defers immediate biometric locking when the platform manages a lock timeout
// (e.g. iOS 1/5/15 min grace window during an active UIBackgroundTask).
func (s *AppStore) SetSuspendedWithLock(suspended bool, lockOnSuspend bool) {
	var (
		cancelBrowser     context.CancelFunc
		restartBrowser    *discovery.Browser
		restartBrowserCtx context.Context
		prevResumeCancel  context.CancelFunc
		resumeCtx         context.Context
	)
	s.mu.Lock()
	s.suspended = suspended
	s.suspendedAtomic.Store(suspended)
	s.suspendSeq++
	seq := s.suspendSeq
	s.resumeEpoch++
	epoch := s.resumeEpoch
	s.resumeEpochAtomic.Store(epoch)
	prevResumeCancel = s.resumeCancel
	s.resumeCancel = nil
	if prevResumeCancel != nil {
		prevResumeCancel()
		prevResumeCancel = nil
	}
	client := s.client
	sessCtx := s.connSessionCtx
	if suspended {
		cancelBrowser = s.browserCancel
		s.browserCancel = nil
	} else {
		if s.discoveryWanted && s.browserCancel == nil && s.browser != nil {
			parent := s.discoveryParentCtx
			if parent == nil {
				parent = context.Background()
			}
			if parent.Err() == nil {
				ctx, cancel := context.WithCancel(parent)
				s.browserCancel = cancel
				restartBrowser = s.browser
				restartBrowserCtx = ctx
			}
		}
		if client != nil {
			parent := sessCtx
			if parent == nil {
				parent = s.closeCtx
			}
			if parent == nil {
				parent = context.Background()
			}
			if parent.Err() == nil {
				ctx, cancel := context.WithCancel(parent)
				s.resumeCancel = cancel
				resumeCtx = ctx
			}
		}
	}
	if suspended && lockOnSuspend && s.cfg.Preferences().BiometricLock {
		s.setBiometricLockedLocked(true)
	}
	s.mu.Unlock()
	if cancelBrowser != nil {
		cancelBrowser()
	}
	if restartBrowser != nil {
		go func() {
			if restartBrowserCtx.Err() != nil {
				return
			}
			_ = restartBrowser.Run(restartBrowserCtx)
		}()
	}
	s.syncSuspendTargets()
	if !suspended && resumeCtx != nil {
		s.mu.RLock()
		stillActive := !s.suspended && s.suspendSeq == seq && s.resumeEpoch == epoch && s.client == client && resumeCtx.Err() == nil
		locked := s.biometricLocked
		needsReconcileLAN := stillActive &&
			!locked && s.phase != PhaseExpired && s.relayPendingCode == "" &&
			s.activeRouteTier != "" && s.activeRouteTier != relaytransport.RouteLAN
		beforeUpgrade := s.testBeforeResumeLANUpgrade
		connGen := s.connGen
		s.mu.RUnlock()
		if needsReconcileLAN {
			s.publishUpgradedRoute(connGen, epoch, client, resumeCtx, resumeCtx, func() bool {
				return resumeCtx.Err() == nil && !s.suspendedAtomic.Load() && s.resumeEpochAtomic.Load() == epoch
			})
		}
		if stillActive {
			s.onRoomOrgOnlineRecovered()
			if !locked {
				go func() {
					if beforeUpgrade != nil {
						done := beforeUpgrade(resumeCtx)
						defer done()
					}
					if resumeCtx.Err() != nil {
						return
					}
					s.mu.RLock()
					ok := !s.suspended && !s.biometricLocked && s.resumeEpoch == epoch && s.client == client
					s.mu.RUnlock()
					if !ok {
						return
					}
					s.tryLANUpgrade(resumeCtx, epoch)
				}()
			}
		}
	}
	s.notify()
}

// StartDiscovery begins LAN mDNS browsing for _linger._tcp.local. hosts.
// If the app is currently suspended, browsing is deferred until SetSuspended(false).
func (s *AppStore) StartDiscovery(parent context.Context) {
	if parent == nil {
		parent = context.Background()
	}
	s.mu.Lock()
	s.discoveryWanted = true
	s.discoveryParentCtx = parent
	if s.suspended || s.browserCancel != nil || parent.Err() != nil {
		s.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parent)
	s.browserCancel = cancel
	browser := s.browser
	s.mu.Unlock()

	go func() {
		_ = browser.Run(ctx)
	}()
}

// StopDiscovery stops the background mDNS browser and clears desired discovery state.
func (s *AppStore) StopDiscovery() {
	s.mu.Lock()
	s.discoveryWanted = false
	s.discoveryParentCtx = nil
	cancel := s.browserCancel
	s.browserCancel = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// DiscoveryActive reports whether the mDNS LAN browser is currently running.
func (s *AppStore) DiscoveryActive() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.browserCancel != nil
}

// InjectDiscoveredHosts injects hosts into discovery state (used by UI tests and preview harnesses).
func (s *AppStore) InjectDiscoveredHosts(hosts []discovery.DiscoveredHost) {
	s.mu.Lock()
	s.discovered = append([]discovery.DiscoveredHost(nil), hosts...)
	s.mu.Unlock()
	s.notify()
}

// ConnectHost activates a saved profile, checks the current identity before
// opening its workspace and starts the connection's single SSE engine.
// Concurrent ConnectHost calls are generation-guarded so superseded attempts cancel
// and close their resources cleanly without leaking streams or SQLite handles.
func (s *AppStore) ConnectHost(ctx context.Context, hostID string) error {
	return s.connectHost(s.beginSelection(ctx), hostID, false)
}

func (s *AppStore) connectHost(ctx context.Context, hostID string, asyncAfterPair bool) error {
	profile, ok := s.cfg.Host(hostID)
	if !ok {
		return errors.New(i18n.Tf("state.err.host_not_found", map[string]any{"id": hostID}))
	}
	token, tokenErr := s.cfg.LoadSecret(hostID)
	noisePriv, noiseErr := s.cfg.LoadNoisePrivateKey(hostID)
	if profile.Mode == config.HostModeRelay {
		if noiseErr != nil || len(noisePriv) != 32 {
			s.SetTransientError(i18n.Tf("state.err.missing_credentials", map[string]any{"name": profile.Name}))
			if noiseErr == nil {
				noiseErr = config.ErrSecretNotFound
			}
			return noiseErr
		}
	} else if tokenErr != nil && (noiseErr != nil || !profile.HasRelayConfig()) {
		s.SetTransientError(i18n.Tf("state.err.missing_credentials", map[string]any{"name": profile.Name}))
		return tokenErr
	}

	connCtx, connCancel := context.WithCancel(ctx)
	sessCtx, sessCancel := context.WithCancel(s.closeContext())
	s.mu.Lock()
	current, exists := s.cfg.Host(hostID)
	if !exists || !current.AddedAt.Equal(profile.AddedAt) || !s.selectionCurrentLocked(ctx) || !s.cfg.PairingComplete(hostID) {
		s.mu.Unlock()
		connCancel()
		sessCancel()
		return context.Canceled
	}
	profile, previousScope := current, s.attachmentScopeLocked()
	if err := s.cfg.SetActiveHost(hostID); err != nil {
		s.mu.Unlock()
		connCancel()
		sessCancel()
		return err
	}
	s.connGen++
	s.appliedRefreshSeq = 0
	s.observedAccountID = ""
	s.observedIdentitySeq = 0
	myGen := s.connGen
	orgCancels := s.resetRoomOrgSyncLocked()
	s.switchWorkspaceLocked(previousScope, config.WorkspaceScope(profile, profile.AccountID, profile.TenantID))
	s.workspaceKey = config.BindCredentials(token, noisePriv)
	s.identityHostID = profile.ID
	s.profileAddedAt = profile.AddedAt
	prevConnectCancel := s.connectCancel
	s.connectCancel = connCancel
	prevSessionCancel := s.connSessionCancel
	s.connSessionCtx = sessCtx
	s.connSessionCancel = sessCancel
	prevStreamCancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	prevClient := s.client
	s.client = nil
	prevCache := s.cacheStore
	s.cacheStore = nil
	s.pendingRoutines = nil
	s.streamSeen, s.sseRecoveryDrainGen = false, 0
	s.refreshRunning = false
	s.refreshPending = false
	s.phase = PhaseConnecting
	s.sseState = realtime.StateDisconnected
	s.transientError = ""
	s.relayPendingCode = ""
	s.routeDiag = relaytransport.RouteDiagnostics{}
	s.lastCommittedRouteSeq = 0
	s.lastWelcomeInstallSeq = 0
	s.mu.Unlock()

	invokeCancelFuncs(orgCancels)
	if prevConnectCancel != nil {
		prevConnectCancel()
	}
	if prevSessionCancel != nil {
		prevSessionCancel()
	}
	if prevStreamCancel != nil {
		prevStreamCancel()
	}
	if prevClient != nil {
		_ = prevClient.Close()
	}
	if prevCache != nil {
		_ = prevCache.Close()
	}

	s.notify()

	isSuperseded := func() bool {
		s.mu.RLock()
		defer s.mu.RUnlock()
		return s.connGen != myGen
	}

	mode := api.AuthModeCompanion
	switch profile.Mode {
	case config.HostModeDirect:
		mode = api.AuthModeDirect
	case config.HostModeRelay:
		mode = api.AuthModeRelay
	}
	var clientPtr atomic.Pointer[api.Client]
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:               profile.PrimaryURL,
		FallbackURL:           profile.TailscaleURL,
		RelayURL:              profile.ManualRelayURL,
		RelayURLs:             profile.EffectiveRelayURLs(),
		RelaySPKIPins:         profile.RelaySPKIPins,
		RelayStaticPublicKeys: profile.RelayStaticPublicKeys,
		LANNoiseURLs:          profile.LANNoiseURLs,
		VPNNoiseURLs:          profile.VPNNoiseURLs,
		HostPublicKey:         profile.HostPublicKey,
		PhonePrivateKey:       noisePriv,
		PreferredRoute:        profile.EffectivePreferredRoute(),
		Mode:                  mode,
		Token:                 token,
		TLSFingerprint:        profile.TLSFingerprint,
		AllowPlainHTTP:        profile.AllowPlainHTTP,
		OnTokenChanged: func(newToken string) {
			s.mu.Lock()
			defer s.mu.Unlock()
			if active, ok := s.cfg.ActiveHost(); ok && active.ID == hostID && active.AddedAt.Equal(profile.AddedAt) && myGen == s.connGen && s.identityHostID == hostID && s.cfg.SaveSecret(hostID, newToken) == nil {
				s.workspaceKey = config.BindCredentials(newToken, noisePriv)
				if s.outboxSessionLocked().Verified {
					_ = s.cfg.RememberWorkspace(active, s.workspaceKey)
				}
			}
		},
		OnRouteChanged: func(via, ep string) {
			s.handleRouteChanged(myGen, via, ep)
		},
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			s.handleRouteEvent(myGen, ev)
		},
		OnRTTUpdated: func(rtt time.Duration) {
			s.handleRTTUpdated(myGen, rtt)
		},
		OnRelayWelcomeSeq: func(w relaytransport.WelcomePayload, installSeq uint64, sec relaytransport.WelcomeSecuritySnapshot) {
			_ = s.mergeRelayWelcomeWithSecurity(hostID, myGen, profile.AddedAt, installSeq, clientPtr.Load(), w, sec)
		},
		OnRelayRevoked: func(err error) {
			s.handleRelayRevokedForPairing(hostID, myGen, profile.HostPublicKey, profile.AddedAt, err)
		},
	})
	if err != nil {
		connCancel()
		sessCancel()
		if !isSuperseded() {
			s.mu.Lock()
			if s.connGen == myGen {
				s.connSessionCtx = nil
				s.connSessionCancel = nil
				s.phase = PhaseDisconnected
				s.transientError = api.PresentError(err)
			}
			s.mu.Unlock()
			s.notify()
		}
		return err
	}
	clientPtr.Store(client)

	// Probe 3-tier failover (LAN -> Tailscale -> Noise_XK E2EE Relay) whenever
	// Tailscale, Relay, or pure Noise_XK Relay mode is configured.
	if profile.TailscaleURL != "" || profile.HasRelayConfig() || profile.Mode == config.HostModeRelay {
		if res, probeErr := client.ProbeAndSelectEndpoint(connCtx, discovery.DefaultLANProbeTimeout); probeErr == nil {
			s.mu.Lock()
			if s.connGen == myGen {
				s.syncClientRouteLocked(client)
				if !s.rttPinned {
					s.rttMs = int(res.RTT.Milliseconds())
				}
			}
			s.mu.Unlock()
		} else if profile.Mode == config.HostModeRelay && isTerminalRelayPendingError(probeErr) {
			_ = client.Close()
			connCancel()
			sessCancel()
			s.mu.Lock()
			if s.connGen == myGen {
				s.connSessionCtx = nil
				s.connSessionCancel = nil
				s.relayPendingCode = ""
				if relayPendingErrorPhase(probeErr) == PhaseExpired {
					s.invalidateRefreshLocked()
					s.expireWorkspaceLocked()
					if s.identityHostID != hostID {
						_ = s.cfg.ForgetWorkspaceProof(hostID)
					}
					s.sseState = realtime.StateExpired
				} else {
					s.phase = PhaseDisconnected
				}
				s.transientError = api.PresentError(probeErr)
				s.mu.Unlock()
				s.notify()
			} else {
				s.mu.Unlock()
			}
			return probeErr
		}
	}

	if profile.Mode == config.HostModeRelay {
		if tr := client.RelayTransport(); tr != nil {
			if pendingSess := tr.Session(); pendingSess != nil && pendingSess.Pending() {
				pendingCode := pendingSess.ConfirmationCode()
				var startWaiter bool
				s.mu.Lock()
				if s.connGen != myGen {
					s.mu.Unlock()
					_ = client.Close()
					connCancel()
					sessCancel()
					return context.Canceled
				}
				s.client = client
				s.syncClientRouteLocked(client)
				s.relayPendingCode = pendingCode
				s.phase = PhaseConnecting
				s.transientError = ""
				s.statusMessage = i18n.Tf("connect.relay_pending_code", map[string]any{"code": pendingCode})
				if sessCtx.Err() == nil {
					s.bgWG.Add(1)
					startWaiter = true
				}
				s.suspendSeq++
				s.mu.Unlock()
				s.syncSuspendTargets()
				s.notifyHTTPClientReady(client.AuthenticatedHTTPClient())
				s.notify()
				connCancel()
				if startWaiter {
					go func() {
						defer s.bgWG.Done()
						s.waitRelayApproval(sessCtx, myGen, profile.ID, client, pendingSess)
					}()
				}
				return nil
			}
		}
	}

	s.mu.Lock()
	if s.connGen != myGen {
		s.mu.Unlock()
		_ = client.Close()
		connCancel()
		return context.Canceled
	}
	s.client = client
	s.syncClientRouteLocked(client)
	s.suspendSeq++
	s.mu.Unlock()
	s.syncSuspendTargets()
	s.notifyHTTPClientReady(client.AuthenticatedHTTPClient())

	if asyncAfterPair {
		profile.LastRTTMs = int(client.LastRTT().Milliseconds())
		s.mu.Lock()
		if !s.currentConnectionLocked(myGen, profile, client) {
			s.mu.Unlock()
			connCancel()
			return context.Canceled
		}
		_ = s.cfg.RecordHostConnection(profile.ID, profile.LastRTTMs)
		s.phase = PhaseConnected
		s.offlineViewingCache = false
		if !s.rttPinned {
			s.rttMs = profile.LastRTTMs
		}
		s.syncClientRouteLocked(client)
		s.transientError = ""
		s.beginBackgroundDrainLocked()
		s.mu.Unlock()
		s.notify()

		refreshDone := make(chan struct{})
		s.bgWG.Go(func() {
			ended := false
			finishDrain := func() {
				if !ended {
					ended = true
					s.endBackgroundDrain()
				}
			}
			defer finishDrain()
			defer close(refreshDone)
			bgCtx, prof := sessCtx, profile
			if err := s.RefreshActiveHost(bgCtx); err != nil {
				if isSuperseded() || bgCtx.Err() != nil {
					return
				}
				if identityDenied(err) {
					var streamCancel context.CancelFunc
					s.mu.Lock()
					if s.connGen == myGen {
						s.invalidateRefreshLocked()
						s.expireWorkspaceLocked()
						s.sseState, s.sseRecoveryDrainGen = realtime.StateExpired, 0
						if relaytransport.IsPhoneRevokedError(err) {
							s.transientError = api.PresentError(err)
						} else {
							s.transientError = i18n.T("state.err.session_expired_device")
						}
						streamCancel = s.streamCancel
						s.streamCancel = nil
						s.stream = nil
					}
					s.mu.Unlock()
					if streamCancel != nil {
						streamCancel()
					}
					s.notify()
					return
				}
				if s.markInitialRefreshRetry(myGen, prof, client, err) {
					s.notify()
				}
				return
			}
			if !s.recordRefreshedConnection(bgCtx, myGen, prof, client) {
				return
			}
			s.drainOutboxes(bgCtx)
			finishDrain()
			if prof.PushEnabled {
				_, _ = s.SyncPushGrant(bgCtx)
			}
		})

		timer := time.NewTimer(pairInitialRefreshWait)
		defer timer.Stop()
		select {
		case <-refreshDone:
		case <-timer.C:
		case <-ctx.Done():
		}
		connCancel()
		if !isSuperseded() {
			s.startRealtime(client, myGen)
		}
		return nil
	}

	if err := s.RefreshActiveHost(connCtx); err != nil {
		if errors.Is(connCtx.Err(), context.Canceled) {
			s.mu.Lock()
			if s.connGen == myGen && s.client == client {
				s.closeConnectionLocked("") // Canceling a reconnect keeps the saved owner.
			} else {
				s.mu.Unlock()
			}
			return context.Canceled
		}
		if api.IsHostUnreachableError(err) && !identityDenied(err) {
			s.resumeOffline(connCtx, client, myGen, profile)
		}
		if isSuperseded() {
			connCancel()
			return context.Canceled
		}
		if identityDenied(err) {
			connCancel()
			s.mu.Lock()
			if s.connGen == myGen {
				s.invalidateRefreshLocked()
				s.expireWorkspaceLocked()
				s.sseState, s.sseRecoveryDrainGen = realtime.StateExpired, 0
				if relaytransport.IsPhoneRevokedError(err) {
					s.transientError = api.PresentError(err)
				} else {
					s.transientError = i18n.T("state.err.session_expired_device")
				}
			}
			s.mu.Unlock()
			s.notify()
			return err
		}
		if !s.markInitialRefreshRetry(myGen, profile, client, err) {
			return err
		}
		// Start SSE realtime engine even after transient initial refresh failure
		// so the store recovers automatically once the host comes back online.
		s.startRealtime(client, myGen)
		s.notify()
		return err
	}

	if isSuperseded() {
		connCancel()
		return context.Canceled
	}

	profile.LastRTTMs = int(client.LastRTT().Milliseconds())
	s.mu.Lock()
	if !s.currentConnectionLocked(myGen, profile, client) {
		s.mu.Unlock()
		connCancel()
		return context.Canceled
	}
	_ = s.cfg.RecordHostConnection(profile.ID, profile.LastRTTMs)
	s.phase = PhaseConnected
	s.offlineViewingCache = false
	if !s.rttPinned {
		s.rttMs = profile.LastRTTMs
	}
	s.syncClientRouteLocked(client)
	s.transientError = ""
	s.beginBackgroundDrainLocked()
	s.mu.Unlock()
	s.notify()

	// Start single /v0/events SSE engine after PhaseConnected is recorded so an
	// immediate StateConnected callback does not trigger a redundant full refresh,
	// then drain any queued offline messages & edge handoffs.
	s.startRealtime(client, myGen)
	s.bgWG.Go(func() {
		func() {
			defer s.endBackgroundDrain()
			s.drainOutboxes(sessCtx)
		}()
		if profile.PushEnabled {
			_, _ = s.SyncPushGrant(sessCtx)
		}
	})
	return nil
}

// Disconnect stops SSE, cancels in-flight connects, closes the SQLite cache, and clears active runtime handles.
func (s *AppStore) Disconnect() {
	s.mu.Lock()
	s.selection++
	s.disconnectLocked()
}

// A new pairing may already be saved under the same host ID while an
// activation still holds the old profile, or has just re-read the new one.
func (s *AppStore) currentConnectionLocked(gen uint64, profile config.HostProfile, client *api.Client) bool {
	if s.connGen != gen || s.client != client || s.phase == PhaseExpired {
		return false
	}
	active, ok := s.cfg.ActiveHost()
	return ok && active.ID == profile.ID && active.AddedAt.Equal(profile.AddedAt) &&
		s.profileAddedAt.Equal(active.AddedAt)
}

// A revoked pairing can cancel a refresh without replacing the client or
// advancing connGen. Never turn its late error into a retryable connection.
func (s *AppStore) markInitialRefreshRetry(gen uint64, profile config.HostProfile, client *api.Client, err error) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.currentConnectionLocked(gen, profile, client) {
		return false
	}
	s.phase = PhaseReconnecting
	s.offlineViewingCache = len(s.rooms) > 0
	s.transientError = api.PresentError(err)
	return true
}

// recordRefreshedConnection serializes both asynchronous activation paths with
// profile edits. A late refresh must not record success for a replacement key.
func (s *AppStore) recordRefreshedConnection(ctx context.Context, gen uint64, profile config.HostProfile, client *api.Client) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil || s.identityHostID != profile.ID || !s.currentConnectionLocked(gen, profile, client) {
		return false
	}
	_ = s.cfg.RecordHostConnection(profile.ID, int(client.LastRTT().Milliseconds()))
	return true
}

// closeConnectionLocked consumes the lock and closes detached resources outside it.
func (s *AppStore) closeConnectionLocked(revokedScope string) {
	s.connGen++
	s.observedAccountID, s.observedIdentitySeq, s.sseRecoveryDrainGen = "", 0, 0
	orgCancels := s.resetRoomOrgSyncLocked()
	s.identityHostID = ""
	connectCancel := s.connectCancel
	s.connectCancel = nil
	resumeCancel := s.resumeCancel
	s.resumeCancel = nil
	s.resumeEpoch++
	s.resumeEpochAtomic.Store(s.resumeEpoch)
	sessionCancel := s.connSessionCancel
	s.connSessionCancel = nil
	s.connSessionCtx = nil
	cancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	client := s.client
	s.client = nil
	cs := s.cacheStore
	s.cacheStore = nil
	s.switchWorkspaceLocked(revokedScope, "")
	s.workspaceKey = config.CredentialBinding{}
	s.phase = PhaseDisconnected
	s.sseState = realtime.StateDisconnected
	s.activeVia, s.activeRouteTier, s.activeEndpoint = "", "", ""
	s.routeDiag = relaytransport.RouteDiagnostics{}
	s.lastCommittedRouteSeq = 0
	s.lastWelcomeInstallSeq = 0
	s.relayEncrypted = false
	s.relayPendingCode = ""
	s.mu.Unlock()

	invokeCancelFuncs(orgCancels)
	if connectCancel != nil {
		connectCancel()
	}
	if resumeCancel != nil {
		resumeCancel()
	}
	if sessionCancel != nil {
		sessionCancel()
	}
	if cancel != nil {
		cancel()
	}
	if client != nil {
		_ = client.Close()
	}
	if cs != nil {
		_ = cs.Close()
	}
	s.notifyHTTPClientReady(nil)
	s.notify()
}

// RotateActiveToken calls POST /companion/v1/token/rotate and persists the new secret.
func (s *AppStore) RotateActiveToken(ctx context.Context) error {
	if s.isWorkspaceContextStale(ctx) {
		return context.Canceled
	}
	session, ah, ok := s.sessionWithHostFor(ctx)
	client := session.Client
	if client == nil || !ok || ah.Mode != config.HostModeCompanion || session.Scope == "" || session.Generation == 0 || !session.Verified {
		return errors.New(i18n.T("state.err.token_rotation_companion"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	resp, err := client.RotateCompanionToken(ctx)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	s.mu.Lock()
	active, activeOK := s.cfg.ActiveHost()
	if !s.sameWorkspaceSessionLocked(session) || !activeOK || active.ID != ah.ID || !active.AddedAt.Equal(ah.AddedAt) || ctx.Err() != nil {
		s.mu.Unlock()
		return context.Canceled
	}
	err = s.cfg.SaveSecret(ah.ID, resp.Token)
	if err == nil {
		noise, _ := s.cfg.LoadNoisePrivateKey(ah.ID)
		s.workspaceKey = config.BindCredentials(resp.Token, noise)
		err = s.cfg.RememberWorkspace(active, s.workspaceKey)
	}
	if err != nil {
		s.transientError = api.PresentError(err)
		s.mu.Unlock()
		s.notify()
		return err
	}
	s.transientError = ""
	s.statusMessage = i18n.T("state.toast.token_rotated")
	s.mu.Unlock()
	s.notify()
	return nil
}

// UnpairHost revokes the remote Companion device (best-effort) and deletes the saved profile.
func (s *AppStore) UnpairHost(ctx context.Context, hostID string) error {
	ctx = s.beginSelection(ctx)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	host, ok := s.cfg.Host(hostID)
	if !ok {
		return nil
	}
	unpairCtx, unpairCancel := context.WithTimeout(ctx, 3*time.Second)
	defer unpairCancel()
	s.mu.Lock()
	activeHost, hasActive := s.cfg.ActiveHost()
	client := s.outboxSessionLocked().Client
	valid := s.selectionCurrentLocked(ctx)
	var unpairSel uint64
	if valid && hasActive && activeHost.ID == hostID {
		unpairSel = s.selection
		s.attachments.unpairing = unpairSel
		_ = s.attachments.purge(s.workspaceScope)
	}
	s.mu.Unlock()
	if !valid {
		return context.Canceled
	}
	if unpairSel != 0 {
		defer func() {
			s.mu.Lock()
			if s.attachments.unpairing == unpairSel {
				s.attachments.unpairing = 0
			}
			s.mu.Unlock()
		}()
	}
	if hasActive && activeHost.ID == hostID {
		if client != nil {
			if host.Mode == config.HostModeCompanion {
				_, _ = client.UnpairCompanion(unpairCtx)
			} else if host.Mode == config.HostModeRelay {
				_ = client.DeletePhonePushGrant(unpairCtx)
			} else {
				_ = client.Logout(unpairCtx)
			}
		}
	} else {
		s.bestEffortRemoteUnpairInactive(unpairCtx, host)
	}
	s.mu.Lock()
	if !s.selectionCurrentLocked(ctx) {
		s.mu.Unlock()
		return context.Canceled
	}
	active, ok := s.cfg.ActiveHost()
	if !ok || active.ID != hostID || s.workspaceScope == "" {
		_ = s.attachments.removeScope(config.WorkspaceScope(host, host.AccountID, host.TenantID))
	}
	err := s.cfg.RemoveHost(hostID)
	if err == nil {
		delete(s.hostProbes, hostID)
	}
	if ok && active.ID == hostID {
		s.disconnectLocked()
	} else {
		s.mu.Unlock()
	}
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.ClearTransientError()
	s.SetStatusMessage(i18n.Tf("state.toast.removed_host", map[string]any{"name": host.Name}))
	return nil
}

// DiagnosticsText builds a sanitized, shareable diagnostics summary (zero secrets).
func (s *AppStore) DiagnosticsText() string {
	snap := s.Snapshot()
	var b strings.Builder
	b.WriteString(i18n.T("state.diag.title") + "\n")
	b.WriteString("===================================\n")
	b.WriteString(i18n.Tf("state.diag.platform", map[string]any{"goos": runtime.GOOS, "goarch": runtime.GOARCH}) + "\n")
	b.WriteString(i18n.Tf("state.diag.phase", map[string]any{"phase": string(snap.Phase), "sse": string(snap.SSEState), "online": fmt.Sprintf("%v", snap.Online)}) + "\n")
	if snap.ActiveHost != nil {
		shortFP := i18n.T("common.none")
		if snap.ActiveHost.TLSFingerprint != "" {
			if sf, err := discovery.ShortFingerprint(snap.ActiveHost.TLSFingerprint); err == nil {
				shortFP = sf
			}
		}
		b.WriteString(i18n.Tf("state.diag.active_host", map[string]any{"name": snap.ActiveHost.Name, "mode": string(snap.ActiveHost.Mode)}) + "\n")
		b.WriteString(i18n.Tf("state.diag.primary_url", map[string]any{"url": snap.ActiveHost.PrimaryURL}) + "\n")
		if snap.ActiveHost.TailscaleURL != "" {
			b.WriteString(i18n.Tf("state.diag.tailscale_url", map[string]any{"url": snap.ActiveHost.TailscaleURL}) + "\n")
		}
		if snap.ActiveHost.RelayURL != "" {
			b.WriteString(i18n.Tf("state.diag.relay_url", map[string]any{
				"url":   snap.ActiveHost.RelayURL,
				"route": snap.ActiveHost.EffectivePreferredRoute(),
				"e2ee":  fmt.Sprintf("%v", snap.RelayEncrypted),
			}) + "\n")
		}
		b.WriteString(i18n.Tf("state.diag.push", map[string]any{
			"enabled": fmt.Sprintf("%v", snap.ActiveHost.PushEnabled),
			"active":  fmt.Sprintf("%v", snap.PushStatus.GrantActive),
			"kind":    string(snap.PushStatus.TokenKind),
		}) + "\n")
		b.WriteString(i18n.Tf("state.diag.transport", map[string]any{
			"tls":   fmt.Sprintf("%v", snap.ActiveHost.TLS),
			"plain": fmt.Sprintf("%v", snap.ActiveHost.AllowPlainHTTP),
			"pin":   shortFP,
			"via":   snap.ActiveVia,
			"rtt":   snap.RTTMs,
		}) + "\n")
		appendRouteTransparencyDiagnostics(&b, snap.RouteDiagnostics)
	} else {
		b.WriteString(i18n.T("state.diag.active_host_none") + "\n")
	}
	if snap.CompanionStatus != nil {
		b.WriteString(i18n.Tf("state.diag.desktop", map[string]any{
			"version": snap.CompanionStatus.DesktopVersion,
			"runtime": snap.CompanionStatus.RuntimeState,
			"daemon":  snap.CompanionStatus.DaemonConnection,
			"ops":     snap.CompanionStatus.ActiveOperations,
			"devices": snap.CompanionStatus.PairedDevicesCount,
		}) + "\n")
	}
	if snap.CompanionHealth != nil {
		b.WriteString(i18n.Tf("state.diag.gateway_health", map[string]any{
			"total":      snap.CompanionHealth.ActiveConnections.Total,
			"sse":        snap.CompanionHealth.ActiveConnections.SSE,
			"ws":         snap.CompanionHealth.ActiveConnections.WS,
			"workspaces": snap.CompanionHealth.WorkspacesAvailable,
			"uptime":     i18n.FormatElapsed(snap.CompanionHealth.UptimeSec),
		}) + "\n")
	}
	b.WriteString(i18n.Tf("state.diag.sse_cursors", map[string]any{"count": len(snap.StreamCursors)}) + "\n")
	b.WriteString(i18n.Tf("state.diag.sqlite_cache", map[string]any{
		"rooms":    snap.CacheStats.Rooms,
		"messages": snap.CacheStats.Messages,
		"work":     snap.CacheStats.WorkItems,
		"docs":     snap.CacheStats.Documents,
		"outbox":   snap.CacheStats.Outbox,
	}) + "\n")
	return b.String()
}

func (s *AppStore) startRealtime(client *api.Client, gen uint64) {
	ctx, cancel := context.WithCancel(context.Background())
	mgr := realtime.NewStreamManager(client, realtime.StreamCallbacks{
		OnState: func(st realtime.StreamState, err error) {
			s.applyRealtimeState(ctx, gen, st, err)
			if st == realtime.StateConnected && s.OutboxSession().Verified {
				s.catchUpCurrentRoom(ctx, gen, realtime.ResourceInvalidation{})
			}
		},
		OnRoomEvent: func(ev api.RoomEventEnvelope) {
			s.mu.RLock()
			session, tracker := s.outboxSessionLocked(), s.presentation
			s.mu.RUnlock()
			if session.connGen != gen || !session.Verified || ev.TenantID != "" && session.TenantID != ev.TenantID {
				return
			}
			s.handleLiveRoomEvent(context.WithValue(ctx, workspaceContextKey{}, session), gen, ev)
			if ev.EventType == "routine.changed" && s.matchesRoutineTenant(ev.TenantID) {
				s.scheduleRefresh(ctx, gen, routineRooms{ev.RoomID: true})
			}
			if tracker != nil {
				bound, release := session.Bind(ctx)
				_ = tracker.HandleRoomEvent(bound, ev)
				release()
			}
			s.notify()
		},
		OnInvalidated: func(inv realtime.ResourceInvalidation) {
			targets := routineRooms{}
			if inv.Resource == "room" && inv.ID != "" {
				s.catchUpCurrentRoom(ctx, gen, inv)
				s.verifyRoomQuoteTargetsAsync(ctx, gen, inv.ID)
				if s.matchesRoutineTenant(inv.TenantID) {
					targets[inv.ID] = true
				}
			} else if inv.Resource == "room-run-status" {
				s.refreshRoomRunStatusesAsync(ctx, gen, inv.ID)
				if inv.ID != "" {
					s.catchUpCurrentRoom(ctx, gen, realtime.ResourceInvalidation{Resource: "room", ID: inv.ID, TenantID: inv.TenantID})
					s.verifyRoomQuoteTargetsAsync(ctx, gen, inv.ID)
				}
			}
			s.scheduleRefresh(ctx, gen, targets)
		},
		OnResync: func(reason string) {
			if reason != "connected" {
				s.catchUpCurrentRoom(ctx, gen, realtime.ResourceInvalidation{})
				s.scheduleCoalescedRefresh(ctx, gen)
			}
		},
		OnHeartbeat: func(at time.Time) {
			s.mu.Lock()
			if s.connGen == gen {
				s.lastHB = at
			}
			s.mu.Unlock()
		},
		OnSessionExpired: func(_, message string) {
			s.mu.Lock()
			if s.connGen != gen {
				s.mu.Unlock()
				return
			}
			s.invalidateRefreshLocked()
			s.expireWorkspaceLocked()
			s.sseState, s.sseRecoveryDrainGen = realtime.StateExpired, 0
			s.transientError = i18n.Tf("state.toast.session_expired_err", map[string]any{"err": message})
			s.mu.Unlock()
			s.notify()
		},
	}, realtime.StreamOptions{})

	s.mu.Lock()
	if s.connGen != gen || s.client != client || s.phase == PhaseExpired {
		s.mu.Unlock()
		cancel()
		return
	}
	prevCancel := s.streamCancel
	// A list watermark can seed a subscription, but cannot acknowledge a
	// later event or a message page on an established stream.
	for _, r := range s.rooms {
		if r.ID != s.roomBodies.current {
			mgr.SetRoomCursor(r.ID, r.LatestRoomSeq)
		}
	}
	if id := s.roomBodies.current; id != "" {
		mgr.SetRoomCursor(id, s.roomBodies.applied[id])
	}
	online := s.online
	s.stream, s.streamCancel, s.sseRecoveryDrainGen = mgr, cancel, 0
	s.suspendSeq++
	s.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}

	mgr.SetOnline(online)
	s.syncSuspendTargets()
	s.bgWG.Go(func() {
		_ = mgr.Run(ctx)
	})
}

// applyRealtimeState updates connection state from an SSE lifecycle transition
// and emits a UI notify only when visible state actually changed, avoiding
// redundant full-screen repaints on repeated reconnect backoff ticks.
func (s *AppStore) applyRealtimeState(ctx context.Context, gen uint64, st realtime.StreamState, err error) bool {
	s.mu.Lock()
	if s.connGen != gen || s.phase == PhaseExpired {
		s.mu.Unlock()
		return false
	}
	prevSSE, prevPhase, prevOffline, prevErr := s.sseState, s.phase, s.offlineViewingCache, s.transientError
	s.sseState = st
	if s.online && prevSSE == realtime.StateConnected && !s.recheckIdentity &&
		(st == realtime.StateReconnecting || st == realtime.StateDisconnected ||
			(st == realtime.StatePaused && (!s.suspended || s.biometricLocked || len(s.attachments.jobs) == 0))) {
		s.pauseWorkspaceLocked()
	}
	if st == realtime.StatePaused || st == realtime.StateReconnecting || st == realtime.StateDisconnected {
		s.sseRecoveryDrainGen = gen + 1
	}
	needHydrate, needDrain := false, false
	switch st {
	case realtime.StateConnected:
		// Catch up once per reconnect; skip redundant drains on initial connect or duplicate StateConnected.
		needHydrate = s.recheckIdentity || s.phase != PhaseConnected || (s.streamSeen && prevSSE != realtime.StateConnected)
		needDrain = !needHydrate && (s.sseRecoveryDrainGen == gen+1 || prevSSE == realtime.StatePaused || prevSSE == realtime.StateReconnecting || prevSSE == realtime.StateDisconnected)
		s.sseRecoveryDrainGen = 0
		s.streamSeen = true
		s.phase = PhaseConnected
		s.offlineViewingCache = false
		s.transientError = ""
	case realtime.StateReconnecting:
		s.phase = PhaseReconnecting
		if err != nil {
			s.transientError = i18n.Tf("state.toast.reconnecting_stream", map[string]any{"err": api.PresentError(err)})
		}
	case realtime.StateExpired:
		s.sseRecoveryDrainGen = 0
		s.invalidateRefreshLocked()
		s.expireWorkspaceLocked()
		s.transientError = i18n.T("state.toast.session_expired")
	}
	changed := s.sseState != prevSSE || s.phase != prevPhase || s.offlineViewingCache != prevOffline || s.transientError != prevErr
	if needHydrate || needDrain {
		s.beginBackgroundDrainLocked()
	}
	s.mu.Unlock()
	if needHydrate {
		s.scheduleCoalescedRefresh(ctx, gen)
		s.endBackgroundDrain()
	} else if needDrain {
		s.bgWG.Go(func() {
			defer s.endBackgroundDrain()
			s.drainOutboxes(ctx)
		})
	}
	if changed {
		s.notify()
	}
	return changed
}

func (s *AppStore) emitNavigate(tab int, path string) {
	if s.onNavigate != nil {
		s.onNavigate(tab, path)
	}
}

func (s *AppStore) notifyHTTPClientReady(client *http.Client) {
	if s.onHTTPClientReady != nil {
		s.onHTTPClientReady(client)
		return
	}
	defaultHTTPClientReady(client)
}

func (s *AppStore) notifyHapticsChanged(enabled bool) {
	if s.onHapticsChanged != nil {
		s.onHapticsChanged(enabled)
		return
	}
	defaultHapticsChanged(enabled)
}

func (s *AppStore) hydrateFromCache(ctx context.Context, cs *cache.Store, tenantID string) {
	session := s.SessionFor(ctx)
	if session.Cache != cs {
		return
	}
	ctx, release := session.Bind(ctx)
	defer release()
	rooms, _ := cs.ListRooms(ctx, tenantID)
	wis, _ := cs.ListWorkItems(ctx, tenantID)
	docs, _ := cs.ListDocuments(ctx, tenantID)
	pages, err := cs.RoutinePages(ctx, tenantID)
	if err != nil {
		pages = cache.RoutinePages{}
	}
	rts := pages.Visible()
	if err == nil {
		_ = cs.SyncRoutines(ctx, tenantID, pages, rts)
	}
	var notes []api.PocketNote
	var cachedHelpers []helpers.Helper
	var recoveredDrafts []helpers.RecoveredDraft
	if tenantID != "" {
		notes, _ = cs.ListPocketNotes(ctx, tenantID)
		cachedHelpers, _ = cs.ListHelpers(ctx, tenantID)
		recoveredDrafts, _ = cs.ListRecoveredDrafts(ctx, tenantID)
	}
	stats, _ := cs.Stats(ctx)
	handoffs, _ := cs.ListOutboxByKind(ctx, OutboxKindEdgeHandoff)
	quickAsks, _ := cs.ListOutboxByKind(ctx, OutboxKindQuickAsk)
	persistedDraftMeta, _ := cs.ListRoomDraftMeta(ctx)

	s.mu.Lock()
	if s.cacheStore != cs || s.workspaceGen != session.Generation || s.biometricLocked || ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	s.restorePersistedRoomDraftsLocked(persistedDraftMeta)
	if len(rooms) > 0 && len(s.rooms) == 0 {
		s.rooms = rooms
	}
	if len(wis) > 0 && len(s.workItems) == 0 {
		s.workItems = wis
	}
	s.routineSession = &routineSession{tenant: tenantID, pages: pages}
	s.routines = rts
	if len(docs) > 0 && len(s.documents) == 0 {
		s.documents = docs
	}
	if len(notes) > 0 && len(s.pocketNotes) == 0 {
		s.pocketNotes = notes
	}
	s.helperRecoveredDrafts = recoveredDrafts
	if len(cachedHelpers) > 0 && len(s.helpers) == 0 {
		s.helpers = cachedHelpers
		s.attachRecoveredDraftsLocked()
	}
	s.cacheStats = stats
	s.pendingHandoffs = countEdgeHandoffs(handoffs, tenantID)
	s.pendingQuickAsks = countQuickAsks(quickAsks, tenantID)
	s.mu.Unlock()
	s.notify()
}
