// Package state holds Linger Mobile's thread-safe reactive AppStore,
// connecting config, discovery, api, realtime SSE, SQLite cache, and UI views.
package state

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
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
}

// Options configures AppStore construction.
type Options struct {
	ConfigStore             *config.Store
	DataDir                 string
	DeviceName              string
	OnNotify                func() // invokes Window.Update / redraw on state mutation
	OnNavigate              func(tab int, path string)
	OnHTTPClientReady       func(client *http.Client)
	OnHapticsChanged        func(enabled bool)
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
	cfg               *config.Store
	dataDir           string
	deviceName        string
	onNotify          func()
	onNavigate        func(tab int, path string)
	onHTTPClientReady func(client *http.Client)
	onHapticsChanged  func(enabled bool)
	cacheOpener       cache.Opener
	onThemeChanged    func(config.ThemePreference)
	onLanguageChanged func(config.LanguagePreference)

	platformFields

	mu                 sync.RWMutex
	sessionTheme       *config.ThemePreference
	sessionLang        *config.LanguagePreference
	connGen            uint64
	connectCancel      context.CancelFunc
	connSessionCtx     context.Context
	connSessionCancel  context.CancelFunc
	refreshRunning     bool
	refreshPending     bool
	uiPending          []func()
	activeTab          int
	phase              ConnectionPhase
	sseState           realtime.StreamState
	online             bool
	suspended          bool
	biometricLocked    bool
	rttMs              int
	rttPinned          bool
	activeVia          string
	activeRouteTier    string
	activeEndpoint     string
	relayEncrypted     bool
	relayPendingCode   string
	pushStatus         pushbridge.Status
	needsYouAvailable  bool
	needsYouCounts     api.NeedsYouInboxCounts
	blockedTerminals   []api.NeedsYouInboxHerdrTerminalItem
	waitingWorkItems   []api.NeedsYouInboxWorkItemEntry
	needsYouDecisions  []PendingDecisionItem
	snoozedDecisions   []PendingDecisionItem
	snoozedWorkItems   []api.NeedsYouInboxWorkItemEntry
	snoozedTerminals   []api.NeedsYouInboxHerdrTerminalItem
	lastHB             time.Time
	statusMessage      string
	transientError     string
	pendingPairURI     string
	pendingDeepLink    string
	liveHandoff        *pushbridge.LiveHandoffState
	pendingQuickAsks   int
	memQuickAsks       []quickAskMemJob
	onQuickAskFlushed  func(count int)
	messageDrainMu     sync.Mutex
	edgeHandoffDrainMu sync.Mutex
	quickAskDrainMu    sync.Mutex

	client              *api.Client
	stream              *realtime.StreamManager
	streamCancel        context.CancelFunc
	presentation        *realtime.RunPresentationTracker
	cacheStore          *cache.Store
	browser             *discovery.Browser
	browserCancel       context.CancelFunc
	discovered          []discovery.DiscoveredHost
	companionStatus     *api.CompanionStatus
	identity            *api.CurrentIdentity
	identityHostID      string
	tenants             []api.Tenant
	tenantID            string
	rooms               []api.RoomListItem
	activeRuns          []api.RoomRunStatus
	runningTasks        []api.TenantRunningTask
	runningTasksByRoom  map[string][]api.TenantRunningTask
	workItems           []api.WorkItem
	routines            []api.Routine
	pocketNotes         []api.PocketNote
	documents           []api.Document
	computers           []api.LocalComputer
	localModels         *api.LocalModelsView
	cacheStats          cache.CacheStats
	offlineViewingCache bool
	actors              []api.Actor
	agents              []api.TenantAgent
	agentAvailability   map[string]api.TenantAgentAvailabilitySnapshot
	skillManifests      []api.SkillManifest
	modelSource         *api.ModelSourceView
	roomMessages        map[string][]api.Message
	roomHasMore         map[string]bool
	roomNextCursor      map[string]string
	roomDrafts          map[string]string
	roomDraftSeq        map[string]uint64
	runPresEvents       map[string][]api.RuntimePresentationEvent
	pendingDecisions    []PendingDecisionItem
	workingRoomIDs      map[string]bool
	hostProbes          map[string]HostProbeResult
	companionHealth     *api.CompanionHealth
	companionDevices    []api.CompanionDevice
	edgeModel           *edgemodel.EdgeModel
	pendingHandoffs     int
	memHandoffs         []edgeHandoffJob
	updaterMgr          *updater.Manager
	pushMgr             *pushbridge.Manager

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
}

// NewAppStore initializes an AppStore with 5 independent per-tab routers.
func NewAppStore(opts Options) *AppStore {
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
	s := &AppStore{
		cfg:                   cfgStore,
		dataDir:               opts.DataDir,
		deviceName:            sanitizeDeviceName(opts.DeviceName),
		onNotify:              opts.OnNotify,
		onNavigate:            opts.OnNavigate,
		onHTTPClientReady:     opts.OnHTTPClientReady,
		onHapticsChanged:      opts.OnHapticsChanged,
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
		roomDraftSeq:          map[string]uint64{},
		runPresEvents:         map[string][]api.RuntimePresentationEvent{},
		workingRoomIDs:        map[string]bool{},
		hostProbes:            map[string]HostProbeResult{},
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

// Snapshot returns a thread-safe point-in-time snapshot for UI rendering.
func (s *AppStore) Snapshot() Snapshot {
	hosts := s.cfg.Hosts()
	var activeHost *config.HostProfile
	if ah, ok := s.cfg.ActiveHost(); ok {
		cp := ah
		activeHost = &cp
	}

	s.mu.RLock()
	upd := s.updaterMgr
	s.mu.RUnlock()
	var updateSnap updater.Snapshot
	if upd != nil {
		updateSnap = upd.Snapshot()
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	prefs := s.effectivePreferencesLocked()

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

	return Snapshot{
		ActiveTab:                  s.activeTab,
		Hosts:                      hosts,
		ActiveHost:                 activeHost,
		Prefs:                      prefs,
		Phase:                      s.phase,
		SSEState:                   s.sseState,
		Online:                     s.online,
		Suspended:                  s.suspended,
		BiometricLocked:            s.biometricLocked,
		RTTMs:                      s.rttMs,
		ActiveVia:                  s.activeVia,
		ActiveRouteTier:            s.activeRouteTier,
		ActiveEndpoint:             s.activeEndpoint,
		RelayEncrypted:             s.relayEncrypted,
		RelayPendingCode:           s.relayPendingCode,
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
	}
}

// Client returns the active *api.Client (nil when disconnected).
func (s *AppStore) Client() *api.Client {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.client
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

// Cache returns the active host's SQLite *cache.Store (nil when disconnected or not opened).
func (s *AppStore) Cache() *cache.Store {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cacheStore
}

// ClearCache wipes cached tables in the active host's SQLite store and refreshes CacheStats.
func (s *AppStore) ClearCache(ctx context.Context) error {
	cs := s.Cache()
	if cs == nil {
		return nil
	}
	if err := cs.Clear(ctx); err != nil {
		return err
	}
	st, _ := cs.Stats(ctx)
	s.mu.Lock()
	s.cacheStats = st
	s.mu.Unlock()
	s.notify()
	return nil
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

// SetBiometricLocked locks or unlocks the app overlay.
func (s *AppStore) SetBiometricLocked(locked bool) {
	s.mu.Lock()
	s.biometricLocked = locked
	s.mu.Unlock()
	s.notify()
}

// UpdatePreferences persists new AppPreferences and fires theme/language callbacks when changed.
func (s *AppStore) UpdatePreferences(prefs config.AppPreferences) error {
	prefs.Theme = config.NormalizeThemePreference(string(prefs.Theme))
	prefs.Language = config.NormalizeLanguagePreference(string(prefs.Language))

	s.mu.Lock()
	prev := s.effectivePreferencesLocked()
	prevDisk := s.cfg.Preferences()
	if prefs == prev && i18n.ActivePreference() == prefs.Language {
		s.mu.Unlock()
		return nil
	}
	disk := prefs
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

	if disk != prevDisk {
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
		if ah, ok := s.cfg.ActiveHost(); ok && ah.PushEnabled && s.Client() != nil {
			go func() {
				_, _ = s.SyncPushGrant(context.Background())
			}()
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

// SetOnline propagates OS network reachability changes to the SSE engine.
func (s *AppStore) SetOnline(online bool) {
	s.mu.Lock()
	s.online = online
	stream := s.stream
	client := s.client
	sessCtx := s.connSessionCtx
	if online {
		s.transientError = ""
	}
	s.mu.Unlock()
	if stream != nil {
		stream.SetOnline(online)
	}
	if online && client != nil {
		if sessCtx == nil {
			sessCtx = context.Background()
		}
		s.onRoomOrgOnlineRecovered()
		go func(ctx context.Context) {
			s.TryLANUpgrade(ctx)
			_, _ = s.DrainMessageOutbox(ctx)
			_, _ = s.DrainEdgeHandoffOutbox(ctx)
			_, _ = s.DrainQuickAskOutbox(ctx)
		}(sessCtx)
	}
	s.notify()
}

// SetSuspended propagates OS background/sleep transitions to the SSE engine and biometric lock.
func (s *AppStore) SetSuspended(suspended bool) {
	s.mu.Lock()
	s.suspended = suspended
	stream := s.stream
	client := s.client
	sessCtx := s.connSessionCtx
	if suspended && s.cfg.Preferences().BiometricLock {
		s.biometricLocked = true
	}
	s.mu.Unlock()
	if stream != nil {
		stream.SetSuspended(suspended)
	}
	if !suspended && client != nil {
		if sessCtx == nil {
			sessCtx = context.Background()
		}
		s.onRoomOrgOnlineRecovered()
		go s.TryLANUpgrade(sessCtx)
	}
	s.notify()
}

// StartDiscovery begins LAN mDNS browsing for _linger._tcp.local. hosts.
func (s *AppStore) StartDiscovery(parent context.Context) {
	s.mu.Lock()
	if s.browserCancel != nil {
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

// StopDiscovery stops the background mDNS browser.
func (s *AppStore) StopDiscovery() {
	s.mu.Lock()
	cancel := s.browserCancel
	s.browserCancel = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// InjectDiscoveredHosts injects hosts into discovery state (used by UI tests and preview harnesses).
func (s *AppStore) InjectDiscoveredHosts(hosts []discovery.DiscoveredHost) {
	s.mu.Lock()
	s.discovered = append([]discovery.DiscoveredHost(nil), hosts...)
	s.mu.Unlock()
	s.notify()
}

// PairWithURI parses either a TeamHub Noise_XK pairing URI (`linger://pair?d=...`)
// or a Companion Gateway pairing URI (`lingerx://pair?v=1&...`), saves profile &
// keychain secrets, and connects.
func (s *AppStore) PairWithURI(ctx context.Context, rawURI string, allowPlainHTTP bool) (config.HostProfile, error) {
	if discovery.IsRelayPairingURI(rawURI) {
		return s.PairWithRelayURI(ctx, rawURI)
	}
	payload, err := discovery.ParsePairingURI(rawURI)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	if !payload.TLS && !allowPlainHTTP {
		err := errors.New(i18n.T("state.err.plain_http_required"))
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        payload.PrimaryURL(),
		FallbackURL:    payload.TailscaleURL(),
		Mode:           api.AuthModeNone,
		TLSFingerprint: payload.TLSFingerprint,
		AllowPlainHTTP: !payload.TLS && allowPlainHTTP,
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	defer client.CloseIdleConnections()

	if payload.TailscaleURL() != "" {
		_, _ = client.ProbeAndSelectEndpoint(ctx, discovery.DefaultLANProbeTimeout)
	}

	pairReq := api.PairRequest{
		Code:       payload.Code,
		DeviceName: s.deviceNameForPairing(),
		Platform:   runtime.GOOS,
		AppVersion: s.currentAppVersion(),
	}
	pairResp, err := client.Pair(ctx, pairReq)
	if err != nil && ctx.Err() == nil && payload.TailscaleURL() != "" && client.ActiveVia() != "fallback" && isTransportFailoverError(err) {
		if fbClient, fbErr := api.NewClient(api.ClientConfig{
			BaseURL:        payload.TailscaleURL(),
			Mode:           api.AuthModeNone,
			TLSFingerprint: payload.TLSFingerprint,
			AllowPlainHTTP: !payload.TLS && allowPlainHTTP,
		}); fbErr == nil {
			defer fbClient.CloseIdleConnections()
			if fbResp, retryErr := fbClient.Pair(ctx, pairReq); retryErr == nil {
				pairResp = fbResp
				err = nil
			} else {
				err = retryErr
			}
		}
	}
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	relayHostID := ""
	if payload.HostKey != "" {
		if pub, kErr := relaytransport.ParseKey(payload.HostKey); kErr == nil {
			relayHostID = relaytransport.HostIDOf(pub)
		}
	}
	profile := config.HostProfile{
		ID:             pairResp.HostID,
		Name:           firstNonEmpty(pairResp.HostName, payload.Name),
		Mode:           config.HostModeCompanion,
		PrimaryURL:     payload.PrimaryURL(),
		TailscaleURL:   payload.TailscaleURL(),
		RelayURL:       payload.RelayURL,
		HostPublicKey:  payload.HostKey,
		RelayHostID:    relayHostID,
		PreferredRoute: config.RoutePreferenceAuto,
		PushServiceURL: derivePushServiceURL(payload.RelayURL),
		TLS:            payload.TLS,
		TLSFingerprint: firstNonEmpty(payload.TLSFingerprint, pairResp.TLSFingerprint),
		AllowPlainHTTP: !payload.TLS && allowPlainHTTP,
		DeviceID:       pairResp.DeviceID,
		TenantID:       pairResp.TenantID,
		SessionMode:    pairResp.SessionMode,
		AddedAt:        time.Now().UTC(),
	}
	if profile.HasRelayConfig() {
		if _, kErr := s.cfg.LoadNoisePrivateKey(profile.ID); kErr != nil {
			if kp, genErr := relaytransport.GenerateKeyPair(); genErr == nil {
				_ = s.cfg.SaveNoisePrivateKey(profile.ID, kp.Private)
			}
		}
	}
	if err := s.saveAndActivatePairedHost(ctx, profile, pairResp.Token); err != nil {
		return config.HostProfile{}, err
	}
	return profile, nil
}

// ProbePINHost probes a LAN/Tailscale host via TOFU so the user can visually
// verify ShortFingerprint (XXXX-XXXX-XXXX-XXXX) before submitting a 6-digit PIN.
func (s *AppStore) ProbePINHost(ctx context.Context, baseURL string, allowPlainHTTP bool) (api.TOFUProbeResult, error) {
	res, err := api.ProbeCompanionTOFU(ctx, baseURL, allowPlainHTTP)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return api.TOFUProbeResult{}, err
	}
	s.ClearTransientError()
	return res, nil
}

// NormalizePairingPIN strips whitespace and hyphens from a user-entered
// pairing PIN (such as "482 915" or "482-915") before validation or submission.
func NormalizePairingPIN(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if unicode.IsSpace(r) || r == '-' || r == '\u2010' || r == '\u2013' || r == '\u2014' {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// IsValidPairingPIN reports whether raw normalizes to exactly 6 ASCII digits.
func IsValidPairingPIN(raw string) bool {
	pin := NormalizePairingPIN(raw)
	if len(pin) != 6 {
		return false
	}
	for i := 0; i < len(pin); i++ {
		if pin[i] < '0' || pin[i] > '9' {
			return false
		}
	}
	return true
}

// PairWithPIN completes PIN pairing after the user confirms the host fingerprint.
func (s *AppStore) PairWithPIN(ctx context.Context, baseURL, pin, confirmedFP string, allowPlainHTTP bool) (config.HostProfile, error) {
	pin = NormalizePairingPIN(pin)
	if !IsValidPairingPIN(pin) {
		err := errors.New(i18n.T("state.err.pin_six_digits"))
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	isTLS := strings.HasPrefix(strings.ToLower(strings.TrimSpace(baseURL)), "https://")
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        baseURL,
		Mode:           api.AuthModeNone,
		TLSFingerprint: confirmedFP,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	defer client.CloseIdleConnections()

	pairResp, err := client.Pair(ctx, api.PairRequest{
		PIN:        pin,
		DeviceName: s.deviceNameForPairing(),
		Platform:   runtime.GOOS,
		AppVersion: s.currentAppVersion(),
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	var tsURL string
	if info, infoErr := client.GetCompanionInfo(ctx); infoErr == nil && len(info.Addresses.Tailscale) > 0 {
		tsURL = buildTailscaleFallbackURL(baseURL, info.Addresses.Tailscale)
	}

	profile := config.HostProfile{
		ID:             pairResp.HostID,
		Name:           firstNonEmpty(pairResp.HostName, baseURL),
		Mode:           config.HostModeCompanion,
		PrimaryURL:     strings.TrimRight(baseURL, "/"),
		TailscaleURL:   tsURL,
		TLS:            isTLS,
		TLSFingerprint: firstNonEmpty(confirmedFP, pairResp.TLSFingerprint),
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		DeviceID:       pairResp.DeviceID,
		TenantID:       pairResp.TenantID,
		SessionMode:    pairResp.SessionMode,
		AddedAt:        time.Now().UTC(),
	}
	if err := s.saveAndActivatePairedHost(ctx, profile, pairResp.Token); err != nil {
		return config.HostProfile{}, err
	}
	return profile, nil
}

// LoginDirect signs in directly to a remote or self-hosted TeamHub URL with email + password.
func (s *AppStore) LoginDirect(ctx context.Context, rawURL, email, password string, allowPlainHTTP bool) (config.HostProfile, error) {
	rawURL = strings.TrimRight(strings.TrimSpace(rawURL), "/")
	isTLS := strings.HasPrefix(strings.ToLower(rawURL), "https://")
	var capturedCookie string
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        rawURL,
		Mode:           api.AuthModeDirect,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		OnTokenChanged: func(tok string) { capturedCookie = tok },
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	defer client.CloseIdleConnections()

	sess, err := client.Login(ctx, strings.TrimSpace(email), password)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	if capturedCookie == "" {
		err := errors.New(i18n.T("state.err.no_session_cookie"))
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	hostLabel := rawURL
	if u, err := url.Parse(rawURL); err == nil && u.Host != "" {
		hostLabel = u.Host
	}
	h := sha256.Sum256([]byte(rawURL + "|" + strings.ToLower(strings.TrimSpace(email))))
	hostID := "direct_" + hex.EncodeToString(h[:6])
	tenantID := ""
	if len(sess.Identity.Actors) > 0 {
		tenantID = sess.Identity.Actors[0].TenantID
	}

	profile := config.HostProfile{
		ID:             hostID,
		Name:           hostLabel,
		Mode:           config.HostModeDirect,
		PrimaryURL:     rawURL,
		TLS:            isTLS,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		TenantID:       tenantID,
		SessionMode:    "direct",
		AccountEmail:   sess.Identity.Account.Email,
		AddedAt:        time.Now().UTC(),
	}
	if err := s.saveAndActivateHost(ctx, profile, capturedCookie); err != nil {
		return config.HostProfile{}, err
	}
	return profile, nil
}

// ConfigurePreviewHost connects directly with CLI preview flags (--host-url, --token).
func (s *AppStore) ConfigurePreviewHost(ctx context.Context, hostURL, token, tlsFP string, allowPlainHTTP bool) error {
	hostURL = strings.TrimRight(strings.TrimSpace(hostURL), "/")
	isTLS := strings.HasPrefix(strings.ToLower(hostURL), "https://")
	profile := config.HostProfile{
		ID:             "preview_host",
		Name:           "Preview Desktop",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     hostURL,
		TLS:            isTLS,
		TLSFingerprint: tlsFP,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		SessionMode:    "dedicated",
		AddedAt:        time.Now().UTC(),
	}
	return s.saveAndActivateHost(ctx, profile, token)
}

func (s *AppStore) saveAndActivateHost(ctx context.Context, profile config.HostProfile, secret string) error {
	if err := s.cfg.UpsertHost(profile); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	if err := s.cfg.SaveSecret(profile.ID, secret); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	if err := s.cfg.SetActiveHost(profile.ID); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.ClearTransientError()
	s.SetStatusMessage(i18n.Tf("state.toast.connected_to", map[string]any{"name": profile.Name}))
	return s.ConnectHost(ctx, profile.ID)
}

const pairInitialRefreshWait = 500 * time.Millisecond

// saveAndActivatePairedHost persists a freshly minted pairing session and starts
// live SSE + background hydration without failing the pairing action when an
// initial eager workspace refresh is slow or transiently unavailable.
func (s *AppStore) saveAndActivatePairedHost(ctx context.Context, profile config.HostProfile, secret string) error {
	if err := s.cfg.UpsertHost(profile); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	if err := s.cfg.SaveSecret(profile.ID, secret); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	if err := s.cfg.SetActiveHost(profile.ID); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.ClearTransientError()
	s.SetStatusMessage(i18n.Tf("state.toast.connected_to", map[string]any{"name": profile.Name}))
	return s.connectHost(ctx, profile.ID, true)
}

// ConnectHost activates a saved host, opens its SQLite cache, hydrates offline
// rows, probes LAN->Tailscale, fetches live data, and starts the single SSE engine.
// Concurrent ConnectHost calls are generation-guarded so superseded attempts cancel
// and close their resources cleanly without leaking streams or SQLite handles.
func (s *AppStore) ConnectHost(ctx context.Context, hostID string) error {
	return s.connectHost(ctx, hostID, false)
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
	sessCtx, sessCancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.connGen++
	myGen := s.connGen
	orgCancels := s.resetRoomOrgSyncLocked()
	s.resetStudioStateLocked()
	s.resetPinnedWidgetsLocked()
	s.identityHostID = ""
	prevConnectCancel := s.connectCancel
	s.connectCancel = connCancel
	prevSessionCancel := s.connSessionCancel
	s.connSessionCtx = sessCtx
	s.connSessionCancel = sessCancel
	prevStreamCancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.presentation = nil
	prevClient := s.client
	s.client = nil
	prevCache := s.cacheStore
	s.cacheStore = nil
	s.phase = PhaseConnecting
	s.sseState = realtime.StateDisconnected
	s.transientError = ""
	s.companionHealth = nil
	s.companionDevices = nil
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

	_ = s.cfg.SetActiveHost(hostID)
	s.notify()

	isSuperseded := func() bool {
		s.mu.RLock()
		defer s.mu.RUnlock()
		return s.connGen != myGen
	}

	// Open per-host SQLite cache and hydrate offline snapshot immediately.
	cacheStore, cacheErr := s.openHostCache(connCtx, hostID)
	if cacheErr == nil {
		s.mu.Lock()
		if s.connGen != myGen {
			s.mu.Unlock()
			_ = cacheStore.Close()
			connCancel()
			return context.Canceled
		}
		s.cacheStore = cacheStore
		s.mu.Unlock()
		s.hydrateFromCache(connCtx, cacheStore, profile.TenantID)
	}

	mode := api.AuthModeCompanion
	switch profile.Mode {
	case config.HostModeDirect:
		mode = api.AuthModeDirect
	case config.HostModeRelay:
		mode = api.AuthModeRelay
	}
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:         profile.PrimaryURL,
		FallbackURL:     profile.TailscaleURL,
		RelayURL:        profile.RelayURL,
		RelayURLs:       profile.RelayURLs,
		RelaySPKIPins:   profile.RelaySPKIPins,
		LANNoiseURLs:    profile.LANNoiseURLs,
		HostPublicKey:   profile.HostPublicKey,
		PhonePrivateKey: noisePriv,
		PreferredRoute:  profile.EffectivePreferredRoute(),
		Mode:            mode,
		Token:           token,
		TLSFingerprint:  profile.TLSFingerprint,
		AllowPlainHTTP:  profile.AllowPlainHTTP,
		OnTokenChanged: func(newToken string) {
			_ = s.cfg.SaveSecret(hostID, newToken)
		},
		OnRouteChanged: func(via, ep string) {
			s.handleRouteChanged(myGen, via, ep)
		},
		OnRelayWelcome: func(w relaytransport.WelcomePayload) {
			s.mergeRelayWelcome(hostID, w)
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

	// Probe 3-tier failover (LAN -> Tailscale -> Noise_XK E2EE Relay) whenever
	// Tailscale, Relay, or pure Noise_XK Relay mode is configured.
	if profile.TailscaleURL != "" || profile.HasRelayConfig() || profile.Mode == config.HostModeRelay {
		if res, probeErr := client.ProbeAndSelectEndpoint(connCtx, discovery.DefaultLANProbeTimeout); probeErr == nil {
			s.mu.Lock()
			if s.connGen == myGen {
				s.activeVia = client.ActiveVia()
				s.activeRouteTier = client.ActiveRouteTier()
				s.activeEndpoint = client.ActiveEndpoint()
				s.relayEncrypted = client.IsRelayEncrypted()
				if !s.rttPinned {
					s.rttMs = int(res.RTT.Milliseconds())
				}
			}
			s.mu.Unlock()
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
	s.activeVia = client.ActiveVia()
	s.activeRouteTier = client.ActiveRouteTier()
	s.activeEndpoint = client.ActiveEndpoint()
	s.relayEncrypted = client.IsRelayEncrypted()
	s.mu.Unlock()
	s.notifyHTTPClientReady(client.AuthenticatedHTTPClient())

	if asyncAfterPair {
		profile.LastConnectedAt = time.Now().UTC()
		profile.LastRTTMs = int(client.LastRTT().Milliseconds())
		_ = s.cfg.UpsertHost(profile)

		s.mu.Lock()
		if s.connGen != myGen {
			s.mu.Unlock()
			connCancel()
			return context.Canceled
		}
		s.phase = PhaseConnected
		s.offlineViewingCache = false
		if !s.rttPinned {
			s.rttMs = profile.LastRTTMs
		}
		s.activeVia = client.ActiveVia()
		s.activeRouteTier = client.ActiveRouteTier()
		s.activeEndpoint = client.ActiveEndpoint()
		s.relayEncrypted = client.IsRelayEncrypted()
		s.transientError = ""
		s.mu.Unlock()
		s.notify()

		refreshDone := make(chan struct{})
		go func(bgCtx context.Context, prof config.HostProfile) {
			defer close(refreshDone)
			if err := s.RefreshActiveHost(bgCtx); err != nil {
				if isSuperseded() || bgCtx.Err() != nil {
					return
				}
				if errors.Is(err, api.ErrUnauthorized) {
					s.mu.Lock()
					if s.connGen == myGen {
						s.phase = PhaseExpired
						s.transientError = i18n.T("state.err.session_expired_device")
					}
					s.mu.Unlock()
					s.notify()
					return
				}
				s.mu.Lock()
				if s.connGen == myGen {
					s.phase = PhaseReconnecting
					s.offlineViewingCache = len(s.rooms) > 0
					s.transientError = api.PresentError(err)
				}
				s.mu.Unlock()
				s.notify()
				return
			}
			if isSuperseded() || bgCtx.Err() != nil {
				return
			}
			prof.LastConnectedAt = time.Now().UTC()
			prof.LastRTTMs = int(client.LastRTT().Milliseconds())
			snapAfter := s.Snapshot()
			if snapAfter.TenantID != "" {
				prof.TenantID = snapAfter.TenantID
			}
			if snapAfter.Identity != nil && strings.TrimSpace(snapAfter.Identity.Account.ID) != "" {
				prof.AccountID = strings.TrimSpace(snapAfter.Identity.Account.ID)
			}
			_ = s.cfg.UpsertHost(prof)
			_, _ = s.DrainMessageOutbox(bgCtx)
			_, _ = s.DrainEdgeHandoffOutbox(bgCtx)
			_, _ = s.DrainQuickAskOutbox(bgCtx)
			if prof.PushEnabled {
				_, _ = s.SyncPushGrant(bgCtx)
			}
		}(sessCtx, profile)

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
		if isSuperseded() {
			connCancel()
			return context.Canceled
		}
		if errors.Is(err, api.ErrUnauthorized) {
			connCancel()
			s.mu.Lock()
			if s.connGen == myGen {
				s.phase = PhaseExpired
				s.transientError = i18n.T("state.err.session_expired_device")
			}
			s.mu.Unlock()
			s.notify()
			return err
		}
		s.mu.Lock()
		if s.connGen == myGen {
			s.phase = PhaseReconnecting
			s.offlineViewingCache = len(s.rooms) > 0
			s.transientError = api.PresentError(err)
		}
		s.mu.Unlock()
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

	profile.LastConnectedAt = time.Now().UTC()
	profile.LastRTTMs = int(client.LastRTT().Milliseconds())
	snapAfter := s.Snapshot()
	if snapAfter.TenantID != "" {
		profile.TenantID = snapAfter.TenantID
	}
	if snapAfter.Identity != nil && strings.TrimSpace(snapAfter.Identity.Account.ID) != "" {
		profile.AccountID = strings.TrimSpace(snapAfter.Identity.Account.ID)
	}
	_ = s.cfg.UpsertHost(profile)

	s.mu.Lock()
	if s.connGen != myGen {
		s.mu.Unlock()
		connCancel()
		return context.Canceled
	}
	s.phase = PhaseConnected
	s.offlineViewingCache = false
	if !s.rttPinned {
		s.rttMs = profile.LastRTTMs
	}
	s.activeVia = client.ActiveVia()
	s.activeRouteTier = client.ActiveRouteTier()
	s.activeEndpoint = client.ActiveEndpoint()
	s.relayEncrypted = client.IsRelayEncrypted()
	s.transientError = ""
	s.mu.Unlock()
	s.notify()

	// Start single /v0/events SSE engine after PhaseConnected is recorded so an
	// immediate StateConnected callback does not trigger a redundant full refresh,
	// then drain any queued offline messages & edge handoffs.
	s.startRealtime(client, myGen)
	go func(ctx context.Context) {
		_, _ = s.DrainMessageOutbox(ctx)
		_, _ = s.DrainEdgeHandoffOutbox(ctx)
		_, _ = s.DrainQuickAskOutbox(ctx)
		if profile.PushEnabled {
			_, _ = s.SyncPushGrant(ctx)
		}
	}(sessCtx)
	return nil
}

// Disconnect stops SSE, cancels in-flight connects, closes the SQLite cache, and clears active runtime handles.
func (s *AppStore) Disconnect() {
	s.mu.Lock()
	s.connGen++
	orgCancels := s.resetRoomOrgSyncLocked()
	s.resetStudioStateLocked()
	s.resetPinnedWidgetsLocked()
	s.identityHostID = ""
	connectCancel := s.connectCancel
	s.connectCancel = nil
	sessionCancel := s.connSessionCancel
	s.connSessionCancel = nil
	s.connSessionCtx = nil
	cancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.presentation = nil
	client := s.client
	s.client = nil
	cs := s.cacheStore
	s.cacheStore = nil
	s.phase = PhaseDisconnected
	s.sseState = realtime.StateDisconnected
	s.activeVia = ""
	s.activeRouteTier = ""
	s.activeEndpoint = ""
	s.companionStatus = nil
	s.identity = nil
	s.tenants = nil
	s.tenantID = ""
	s.rooms = nil
	s.activeRuns = nil
	s.workItems = nil
	s.routines = nil
	s.pocketNotes = nil
	s.documents = nil
	s.computers = nil
	s.localModels = nil
	s.offlineViewingCache = false
	s.actors = nil
	s.agents = nil
	s.agentAvailability = map[string]api.TenantAgentAvailabilitySnapshot{}
	s.skillManifests = nil
	s.modelSource = nil
	s.roomMessages = map[string][]api.Message{}
	s.roomHasMore = map[string]bool{}
	s.roomNextCursor = map[string]string{}
	s.roomDrafts = map[string]string{}
	s.roomDraftSeq = map[string]uint64{}
	s.runPresEvents = map[string][]api.RuntimePresentationEvent{}
	s.pendingDecisions = nil
	s.workingRoomIDs = map[string]bool{}
	s.companionHealth = nil
	s.companionDevices = nil
	s.relayEncrypted = false
	s.relayPendingCode = ""
	s.needsYouAvailable = false
	s.needsYouCounts = api.NeedsYouInboxCounts{}
	s.blockedTerminals = nil
	s.waitingWorkItems = nil
	s.needsYouDecisions = nil
	s.snoozedDecisions = nil
	s.snoozedWorkItems = nil
	s.snoozedTerminals = nil
	s.runningTasks = nil
	s.runningTasksByRoom = nil
	s.mu.Unlock()

	invokeCancelFuncs(orgCancels)
	if connectCancel != nil {
		connectCancel()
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

// RefreshActiveHost fetches identity, companion status, rooms, work items,
// routines, pocket notes, documents, computers, and updates SQLite cache.
func (s *AppStore) RefreshActiveHost(ctx context.Context) error {
	client, connGen := s.activeClientAndGen()
	if client == nil {
		return errors.New(i18n.T("state.err.not_connected"))
	}

	me, err := client.GetMe(ctx)
	if err != nil {
		return err
	}

	tenants, _ := client.ListTenants(ctx)
	tenantID := ""
	if len(tenants) > 0 {
		tenantID = tenants[0].ID
	} else if len(me.Actors) > 0 {
		tenantID = me.Actors[0].TenantID
	}

	var compStatus *api.CompanionStatus
	if client.Mode() == api.AuthModeCompanion {
		if st, stErr := client.GetCompanionStatus(ctx); stErr == nil {
			compStatus = &st
		}
	}

	var rooms []api.RoomListItem
	var activeRuns []api.RoomRunStatus
	var runningTasks []api.TenantRunningTask
	runningRoomSet := map[string]bool{}
	var workItems []api.WorkItem
	var routines []api.Routine
	var notes []api.PocketNote
	var docs []api.Document
	var computers []api.LocalComputer
	var localModels *api.LocalModelsView
	var modelSource *api.ModelSourceView
	var actors []api.Actor
	var agents []api.TenantAgent
	var avail []api.TenantAgentAvailabilitySnapshot
	var skills []api.SkillManifest
	var needsYouAvailable bool
	var needsYouCounts api.NeedsYouInboxCounts
	var blockedTerminals []api.NeedsYouInboxHerdrTerminalItem
	var snoozedTerminals []api.NeedsYouInboxHerdrTerminalItem
	var waitingWorkItems []api.NeedsYouInboxWorkItemEntry
	var snoozedWorkItems []api.NeedsYouInboxWorkItemEntry
	var needsYouDecisions []PendingDecisionItem
	var snoozedDecisions []PendingDecisionItem
	var studioSnap *api.LiveStudioSnapshotResponse
	var studioSyncedAt time.Time
	var pinnedList *api.PinnedWidgetListResponse
	var pinnedSyncedAt time.Time
	s.mu.RLock()
	pinnedStartGen := s.pinnedWidgetsMutGen
	s.mu.RUnlock()

	if tenantID != "" {
		const maxRefreshConcurrency = 6
		sem := make(chan struct{}, maxRefreshConcurrency)
		var wg sync.WaitGroup
		runBounded := func(fn func()) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				select {
				case sem <- struct{}{}:
					defer func() { <-sem }()
				case <-ctx.Done():
					return
				}
				fn()
			}()
		}

		runBounded(func() {
			if ny, nyErr := client.GetNeedsYouInbox(ctx, tenantID, true, 100); nyErr == nil {
				needsYouAvailable = true
				needsYouCounts = ny.Counts
				needsYouDecisions, snoozedDecisions = partitionNeedsYouDecisions(ny.Decisions)
				waitingWorkItems, snoozedWorkItems = partitionNeedsYouWorkItems(ny.WaitingWorkItems)
				blockedTerminals, snoozedTerminals = partitionNeedsYouTerminals(ny.HerdrTerminals)
			}
		})
		runBounded(func() {
			if rp, rErr := client.ListRooms(ctx, tenantID, 50, ""); rErr == nil {
				rooms = rp.Items
			}
		})
		runBounded(func() {
			if act, aErr := client.GetRoomActivity(ctx, tenantID); aErr == nil {
				runningTasks = NormalizeRunningTasks(act.RunningTasks)
				for _, rid := range act.RunningRoomIDs {
					if rid == "" {
						continue
					}
					runningRoomSet[rid] = true
					if runs, rsErr := client.ListRoomRunStatuses(ctx, rid); rsErr == nil {
						activeRuns = append(activeRuns, runs...)
					}
				}
			}
		})
		runBounded(func() {
			if ap, aErr := client.ListActors(ctx, tenantID, 100, ""); aErr == nil {
				actors = ap.Items
			}
		})
		runBounded(func() {
			if ag, aErr := client.ListTenantAgents(ctx, tenantID); aErr == nil {
				agents = ag.Items
			}
		})
		runBounded(func() {
			if av, aErr := client.ListTenantAgentAvailability(ctx, tenantID); aErr == nil {
				avail = av
			}
		})
		runBounded(func() {
			if sk, sErr := client.ListSkillManifests(ctx, tenantID); sErr == nil {
				skills = sk.Items
			}
		})
		runBounded(func() {
			if wp, wErr := client.ListWorkItems(ctx, tenantID, "", 50, ""); wErr == nil {
				workItems = wp.Items
			}
		})
		runBounded(func() {
			if np, nErr := client.ListPocketNotes(ctx, tenantID, 14, ""); nErr == nil {
				notes = np.Items
			}
		})
		runBounded(func() {
			if cs, cErr := client.ListLocalComputers(ctx, tenantID); cErr == nil {
				computers = cs
				if len(cs) > 0 {
					if lm, lmErr := client.GetLocalComputerModels(ctx, tenantID, cs[0].ComputerID); lmErr == nil {
						localModels = &lm
					}
					if ms, msErr := client.GetLocalComputerModelSource(ctx, tenantID, cs[0].ComputerID); msErr == nil {
						modelSource = &ms
					}
				}
			}
		})
		runBounded(func() {
			if stSnap, stErr := client.GetLiveStudioSnapshot(ctx, tenantID); stErr == nil {
				studioSnap = cloneStudioSnapshot(&stSnap)
				studioSyncedAt = time.Now().UTC()
			}
		})
		runBounded(func() {
			if pwList, pwErr := client.ListPinnedWidgets(ctx, tenantID); pwErr == nil {
				cp := pwList
				pinnedList = &cp
				pinnedSyncedAt = time.Now().UTC()
			}
		})
		runBounded(func() {
			if dp, dErr := client.ListLibraryDocuments(ctx, 50, ""); dErr == nil {
				docs = dp.Items
			}
		})
		wg.Wait()

		if len(rooms) > 0 {
			routines = fetchAllRoomRoutines(ctx, client, rooms)
		}
	} else {
		if dp, dErr := client.ListLibraryDocuments(ctx, 50, ""); dErr == nil {
			docs = dp.Items
		}
	}

	// Legacy fallback: only scan the first 12 rooms when connected to an older host
	// that does not expose /v0/tenants/{tenantId}/inbox/needs-you.
	scannedMsgs := map[string][]api.Message{}
	if !needsYouAvailable {
		for i, rm := range rooms {
			if i >= 12 {
				break
			}
			if mp, mErr := client.ListMessages(ctx, rm.ID, 30, ""); mErr == nil {
				scannedMsgs[rm.ID] = mp.Items
			}
		}
	}

	s.mu.Lock()
	if s.connGen != connGen || s.client != client {
		s.mu.Unlock()
		return context.Canceled
	}
	s.identity = &me
	if ah, ok := s.cfg.ActiveHost(); ok {
		s.identityHostID = strings.TrimSpace(ah.ID)
	} else {
		s.identityHostID = ""
	}
	s.tenants = tenants
	s.tenantID = tenantID
	s.companionStatus = compStatus
	// Clone slices stored under s.mu so post-unlock cache upserts and stream cursor
	// updates on the local slices cannot race with concurrent in-place store mutations.
	s.rooms = append([]api.RoomListItem(nil), rooms...)
	s.activeRuns = activeRuns
	s.runningTasks = runningTasks
	s.runningTasksByRoom = GroupRunningTasksByRoom(runningTasks)
	s.actors = actors
	s.agents = agents
	s.agentAvailability = make(map[string]api.TenantAgentAvailabilitySnapshot, len(avail))
	for _, av := range avail {
		s.agentAvailability[av.ActorID] = av
	}
	s.skillManifests = skills
	s.needsYouAvailable = needsYouAvailable
	s.needsYouCounts = needsYouCounts
	s.blockedTerminals = blockedTerminals
	s.snoozedTerminals = snoozedTerminals
	s.waitingWorkItems = waitingWorkItems
	s.snoozedWorkItems = snoozedWorkItems
	s.needsYouDecisions = needsYouDecisions
	s.snoozedDecisions = snoozedDecisions
	if studioSnap != nil {
		s.studioSnapshot = studioSnap
		s.studioErr = ""
		s.studioLastSyncedAt = studioSyncedAt
	}
	if pinnedList != nil && s.pinnedWidgetsMutGen == pinnedStartGen {
		s.applyPinnedWidgetListLocked(*pinnedList, pinnedSyncedAt)
	}
	s.workItems = append([]api.WorkItem(nil), workItems...)
	s.routines = append([]api.Routine(nil), routines...)
	s.pocketNotes = append([]api.PocketNote(nil), notes...)
	s.documents = append([]api.Document(nil), docs...)
	s.computers = computers
	if localModels != nil {
		lmCopy := *localModels
		s.localModels = &lmCopy
	} else {
		s.localModels = nil
	}
	s.modelSource = modelSource
	s.workingRoomIDs = make(map[string]bool)
	for rid := range runningRoomSet {
		s.workingRoomIDs[rid] = true
	}
	for _, run := range activeRuns {
		if run.Status == "active" && !run.Replied {
			s.workingRoomIDs[run.RoomID] = true
		}
	}
	for roomID, msgs := range scannedMsgs {
		s.roomMessages[roomID] = msgs
	}
	s.rebuildPendingDecisionsLocked()
	if !s.rttPinned {
		s.rttMs = int(client.LastRTT().Milliseconds())
	}
	s.offlineViewingCache = false
	s.transientError = ""
	cs := s.cacheStore
	stream := s.stream
	s.mu.Unlock()

	if strings.TrimSpace(me.Account.ID) != "" {
		if ah, ok := s.cfg.ActiveHost(); ok && ah.AccountID != strings.TrimSpace(me.Account.ID) {
			_, _ = s.cfg.UpdateHostAccountID(ah.ID, me.Account.ID)
		}
	}

	if tenantID != "" {
		s.triggerRoomOrgCloudSync(client, connGen, tenantID)
	}

	if stream != nil {
		for _, r := range rooms {
			stream.SetRoomCursor(r.ID, r.LatestRoomSeq)
		}
	}
	if cs != nil && ctx.Err() == nil {
		// Re-verify generation before touching SQLite cache so a concurrent
		// Disconnect() cannot race with cache writes or stats updates.
		s.mu.RLock()
		stillCurrent := s.connGen == connGen && s.client == client && s.cacheStore == cs
		s.mu.RUnlock()
		if !stillCurrent {
			return context.Canceled
		}
		_ = cs.UpsertRooms(ctx, rooms)
		_ = cs.UpsertWorkItems(ctx, workItems)
		_ = cs.UpsertRoutines(ctx, routines)
		if tenantID != "" {
			_ = cs.UpsertPocketNotes(ctx, tenantID, notes)
		}
		_ = cs.UpsertDocuments(ctx, docs)
		if localModels != nil {
			_ = cs.SaveLocalModelsSnapshot(ctx, localModels.Computer.ComputerID, *localModels)
		}
		if st, err := cs.Stats(ctx); err == nil {
			s.mu.Lock()
			if s.connGen == connGen && s.client == client {
				s.cacheStats = st
			}
			s.mu.Unlock()
		}
	}
	s.notify()
	return nil
}

// RotateActiveToken calls POST /companion/v1/token/rotate and persists the new secret.
func (s *AppStore) RotateActiveToken(ctx context.Context) error {
	client := s.Client()
	ah, ok := s.cfg.ActiveHost()
	if client == nil || !ok || ah.Mode != config.HostModeCompanion {
		return errors.New(i18n.T("state.err.token_rotation_companion"))
	}
	resp, err := client.RotateCompanionToken(ctx)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	if err := s.cfg.SaveSecret(ah.ID, resp.Token); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.ClearTransientError()
	s.SetStatusMessage(i18n.T("state.toast.token_rotated"))
	return nil
}

// UnpairHost revokes the remote Companion device (best-effort) and deletes the saved profile.
func (s *AppStore) UnpairHost(ctx context.Context, hostID string) error {
	host, ok := s.cfg.Host(hostID)
	if !ok {
		return nil
	}
	unpairCtx, unpairCancel := context.WithTimeout(ctx, 3*time.Second)
	defer unpairCancel()
	if ah, hasActive := s.cfg.ActiveHost(); hasActive && ah.ID == hostID {
		if client := s.Client(); client != nil {
			if host.Mode == config.HostModeCompanion {
				_, _ = client.UnpairCompanion(unpairCtx)
			} else if host.Mode == config.HostModeRelay {
				_ = client.DeletePhonePushGrant(unpairCtx)
			} else {
				_ = client.Logout(unpairCtx)
			}
		}
		s.Disconnect()
	} else {
		s.bestEffortRemoteUnpairInactive(unpairCtx, host)
	}
	if err := s.cfg.RemoveHost(hostID); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.mu.Lock()
	delete(s.hostProbes, hostID)
	s.mu.Unlock()
	s.ClearTransientError()
	s.SetStatusMessage(i18n.Tf("state.toast.removed_host", map[string]any{"name": host.Name}))
	return nil
}

func (s *AppStore) bestEffortRemoteUnpairInactive(ctx context.Context, host config.HostProfile) {
	switch host.Mode {
	case config.HostModeCompanion:
		token, err := s.cfg.LoadSecret(host.ID)
		if err != nil || strings.TrimSpace(token) == "" {
			return
		}
		client, err := api.NewClient(api.ClientConfig{
			BaseURL:        host.PrimaryURL,
			FallbackURL:    host.TailscaleURL,
			Mode:           api.AuthModeCompanion,
			Token:          token,
			TLSFingerprint: host.TLSFingerprint,
			AllowPlainHTTP: host.AllowPlainHTTP,
			Timeout:        3 * time.Second,
		})
		if err != nil {
			return
		}
		defer func() { _ = client.Close() }()
		if host.TailscaleURL != "" {
			_, _ = client.ProbeAndSelectEndpoint(ctx, 1*time.Second)
		}
		_, _ = client.UnpairCompanion(ctx)
	case config.HostModeDirect:
		token, err := s.cfg.LoadSecret(host.ID)
		if err != nil || strings.TrimSpace(token) == "" {
			return
		}
		client, err := api.NewClient(api.ClientConfig{
			BaseURL:        host.PrimaryURL,
			Mode:           api.AuthModeDirect,
			Token:          token,
			AllowPlainHTTP: host.AllowPlainHTTP,
			Timeout:        3 * time.Second,
		})
		if err != nil {
			return
		}
		defer func() { _ = client.Close() }()
		_ = client.Logout(ctx)
	case config.HostModeRelay:
		noisePriv, err := s.cfg.LoadNoisePrivateKey(host.ID)
		if err != nil || len(noisePriv) != 32 {
			return
		}
		client, err := api.NewClient(api.ClientConfig{
			RelayURL:        host.RelayURL,
			RelayURLs:       host.RelayURLs,
			RelaySPKIPins:   host.RelaySPKIPins,
			LANNoiseURLs:    host.LANNoiseURLs,
			HostPublicKey:   host.HostPublicKey,
			PhonePrivateKey: noisePriv,
			PreferredRoute:  host.EffectivePreferredRoute(),
			Mode:            api.AuthModeRelay,
			Timeout:         3 * time.Second,
		})
		if err != nil {
			return
		}
		defer func() { _ = client.Close() }()
		_ = client.DeletePhonePushGrant(ctx)
	}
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

func (s *AppStore) scheduleCoalescedRefresh(ctx context.Context, gen uint64) {
	s.mu.Lock()
	if s.connGen != gen {
		s.mu.Unlock()
		return
	}
	if s.refreshRunning {
		s.refreshPending = true
		s.mu.Unlock()
		return
	}
	s.refreshRunning = true
	s.refreshPending = false
	s.mu.Unlock()

	go func() {
		for {
			if ctx.Err() != nil {
				s.mu.Lock()
				s.refreshRunning = false
				s.refreshPending = false
				s.mu.Unlock()
				return
			}
			_ = s.RefreshActiveHost(ctx)
			s.mu.Lock()
			if !s.refreshPending || s.connGen != gen {
				s.refreshRunning = false
				s.refreshPending = false
				s.mu.Unlock()
				return
			}
			s.refreshPending = false
			s.mu.Unlock()
		}
	}()
}

func (s *AppStore) startRealtime(client *api.Client, gen uint64) {
	ctx, cancel := context.WithCancel(context.Background())
	tracker := realtime.NewRunPresentationTracker(client, func(_, runID string, ev api.RuntimePresentationEvent) {
		s.appendRunPresentationEvent(runID, ev)
		s.notify()
	})
	mgr := realtime.NewStreamManager(client, realtime.StreamCallbacks{
		OnState: func(st realtime.StreamState, err error) {
			s.applyRealtimeState(ctx, gen, st, err)
		},
		OnRoomEvent: func(ev api.RoomEventEnvelope) {
			s.handleLiveRoomEvent(ctx, ev)
			_ = tracker.HandleRoomEvent(ctx, ev)
			s.notify()
		},
		OnInvalidated: func(_ realtime.ResourceInvalidation) {
			s.scheduleCoalescedRefresh(ctx, gen)
		},
		OnResync: func(_ string) {
			s.scheduleCoalescedRefresh(ctx, gen)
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
			s.phase = PhaseExpired
			s.sseState = realtime.StateExpired
			s.transientError = i18n.Tf("state.toast.session_expired_err", map[string]any{"err": message})
			s.mu.Unlock()
			s.notify()
		},
	}, realtime.StreamOptions{})

	s.mu.Lock()
	if s.connGen != gen {
		s.mu.Unlock()
		cancel()
		return
	}
	prevCancel := s.streamCancel
	for _, r := range s.rooms {
		mgr.SetRoomCursor(r.ID, r.LatestRoomSeq)
	}
	online := s.online
	suspended := s.suspended
	s.stream = mgr
	s.streamCancel = cancel
	s.presentation = tracker
	s.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}

	mgr.SetOnline(online)
	mgr.SetSuspended(suspended)
	go func() {
		_ = mgr.Run(ctx)
	}()
}

// applyRealtimeState updates connection state from an SSE lifecycle transition
// and emits a UI notify only when visible state actually changed, avoiding
// redundant full-screen repaints on repeated reconnect backoff ticks.
func (s *AppStore) applyRealtimeState(ctx context.Context, gen uint64, st realtime.StreamState, err error) bool {
	s.mu.Lock()
	if s.connGen != gen {
		s.mu.Unlock()
		return false
	}
	prevSSE := s.sseState
	prevPhase := s.phase
	prevOffline := s.offlineViewingCache
	prevErr := s.transientError
	s.sseState = st
	needHydrate := false
	switch st {
	case realtime.StateConnected:
		needHydrate = s.identity == nil || s.phase != PhaseConnected
		s.phase = PhaseConnected
		s.offlineViewingCache = false
		s.transientError = ""
	case realtime.StateReconnecting:
		s.phase = PhaseReconnecting
		if err != nil {
			s.transientError = i18n.Tf("state.toast.reconnecting_stream", map[string]any{"err": api.PresentError(err)})
		}
	case realtime.StateExpired:
		s.phase = PhaseExpired
		s.transientError = i18n.T("state.toast.session_expired")
	}
	changed := s.sseState != prevSSE ||
		s.phase != prevPhase ||
		s.offlineViewingCache != prevOffline ||
		s.transientError != prevErr
	s.mu.Unlock()
	if st == realtime.StateConnected {
		if needHydrate {
			s.scheduleCoalescedRefresh(ctx, gen)
		}
		go func() {
			_, _ = s.DrainMessageOutbox(ctx)
			_, _ = s.DrainEdgeHandoffOutbox(ctx)
			_, _ = s.DrainQuickAskOutbox(ctx)
		}()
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

func (s *AppStore) openHostCache(ctx context.Context, hostID string) (*cache.Store, error) {
	s.mu.RLock()
	dataDir := s.dataDir
	opener := s.cacheOpener
	s.mu.RUnlock()
	var cs *cache.Store
	var err error
	if dataDir == "" {
		cs, err = cache.OpenWith(ctx, ":memory:", opener)
	} else {
		safeName := strings.NewReplacer("/", "_", "\\", "_", ":", "_").Replace(hostID)
		dbPath := filepath.Join(dataDir, "cache", safeName+".sqlite")
		cs, err = cache.OpenWith(ctx, dbPath, opener)
	}
	if err != nil {
		return nil, err
	}
	s.attachCacheEmbedder(cs)
	return cs, nil
}

func (s *AppStore) hydrateFromCache(ctx context.Context, cs *cache.Store, tenantID string) {
	rooms, _ := cs.ListRooms(ctx, tenantID)
	wis, _ := cs.ListWorkItems(ctx, tenantID)
	docs, _ := cs.ListDocuments(ctx, tenantID)
	rts, _ := cs.ListRoutines(ctx)
	var notes []api.PocketNote
	if tenantID != "" {
		notes, _ = cs.ListPocketNotes(ctx, tenantID)
	}
	stats, _ := cs.Stats(ctx)
	handoffs, _ := cs.ListOutboxByKind(ctx, OutboxKindEdgeHandoff)
	quickAsks, _ := cs.ListOutboxByKind(ctx, OutboxKindQuickAsk)

	s.mu.Lock()
	if len(rooms) > 0 && len(s.rooms) == 0 {
		s.rooms = rooms
	}
	if len(wis) > 0 && len(s.workItems) == 0 {
		s.workItems = wis
	}
	if len(rts) > 0 && len(s.routines) == 0 {
		s.routines = rts
	}
	if len(docs) > 0 && len(s.documents) == 0 {
		s.documents = docs
	}
	if len(notes) > 0 && len(s.pocketNotes) == 0 {
		s.pocketNotes = notes
	}
	s.cacheStats = stats
	s.pendingHandoffs = len(handoffs)
	s.pendingQuickAsks = len(quickAsks)
	s.mu.Unlock()
	s.notify()
}

func sanitizeDeviceName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	clean := strings.TrimSpace(b.String())
	runes := []rune(clean)
	if len(runes) > 64 {
		clean = strings.TrimSpace(string(runes[:64]))
	}
	return clean
}

func (s *AppStore) deviceNameForPairing() string {
	if s != nil {
		s.mu.RLock()
		custom := s.deviceName
		s.mu.RUnlock()
		if custom != "" {
			return custom
		}
	}
	return defaultDeviceName()
}

func defaultDeviceName() string {
	host, err := os.Hostname()
	if err == nil {
		trimmed := strings.TrimSpace(host)
		lower := strings.ToLower(trimmed)
		if trimmed != "" && lower != "localhost" && lower != "localhost.localdomain" {
			return i18n.WindowTitle(trimmed)
		}
	}
	return i18n.T("app.title")
}

func isTransportFailoverError(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		return false
	}
	if errors.Is(err, api.ErrTLSFingerprintMismatch) ||
		errors.Is(err, api.ErrPlainHTTPDisallowed) ||
		errors.Is(err, api.ErrUnauthorized) ||
		errors.Is(err, context.Canceled) {
		return false
	}
	return true
}

// buildTailscaleFallbackURL prefers IPv4 Tailscale addresses over IPv6 and
// formats IPv6 literals with brackets via net.JoinHostPort.
func buildTailscaleFallbackURL(baseURL string, addrs []string) string {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || u.Scheme == "" {
		return ""
	}
	port := u.Port()
	if port == "" {
		port = fmt.Sprintf("%d", discovery.DefaultCompanionPort)
	}
	selected := ""
	for _, raw := range addrs {
		candidate := strings.TrimSpace(raw)
		if candidate == "" {
			continue
		}
		if ip := net.ParseIP(candidate); ip != nil && ip.To4() != nil {
			selected = candidate
			break
		}
		if selected == "" {
			selected = candidate
		}
	}
	if selected == "" {
		return ""
	}
	return (&url.URL{
		Scheme: u.Scheme,
		Host:   net.JoinHostPort(selected, port),
	}).String()
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
