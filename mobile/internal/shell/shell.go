// Package shell implements Linger Mobile's 5-tab navigation shell
// (Rooms, Live, Work, Library, More), Biometric Lock Gate, Town Light/Dark
// theme integration, toast notifications, and full 5-tab screen routing.
package shell

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/screens/connect"
	"github.com/oldwinter/linger/mobile/internal/screens/library"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/screens/rooms"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/screens/terminals"
	voiceScreen "github.com/oldwinter/linger/mobile/internal/screens/voice"
	"github.com/oldwinter/linger/mobile/internal/screens/work"
	"github.com/oldwinter/linger/mobile/internal/screens/workspace"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// TabHooks lets callers or tests override Tabs 3/4/5 route views cleanly.
type TabHooks struct {
	RouteWork    func(c *ui.Context, r *ui.Route, snap state.Snapshot)
	RouteLibrary func(c *ui.Context, r *ui.Route, snap state.Snapshot)
	RouteMore    func(c *ui.Context, r *ui.Route, snap state.Snapshot) bool
}

// Shell owns the root 5-tab view, Biometric Lock Gate, toast overlay, and all 5 tab controllers.
type Shell struct {
	store        *state.AppStore
	connectHub   *connect.Hub
	roomsCtl     *rooms.Controller
	liveCtl      *live.Controller
	terminalsScr *terminals.Screen
	workspaceScr *workspace.Screen
	workScr      *work.Screen
	libraryScr   *library.Screen
	settingsScr  *settings.Screen
	voiceScr     *voiceScreen.Screen
	systemDark   func() bool

	mu                   sync.Mutex
	shellCtx             context.Context
	shellCancel          context.CancelFunc
	hooks                TabHooks
	syncedKey            string
	syncedClient         *api.Client
	toastMessage         string
	toastTone            components.Tone
	toastUntil           time.Time
	toastTTL             time.Duration
	toastGen             uint64
	toastTimer           *time.Timer
	unlockError          string
	unlocking            bool
	biometricUnsupported bool
	biometricAvail       biometrics.Kind
	authenticateFn       func(context.Context, string) error

	// Quick Host Switcher & Paired Device Revocation sheet state.
	hostSwitcherOpen    bool
	hostSwitcherBusy    bool
	hostProbing         bool
	revokeDeviceConfirm bool
	revokeDeviceTarget  api.CompanionDevice

	// Scenario E: Offline Desktop-Asleep "Mini Emergency Another Me" sheet state.
	edgeAssistOpen        bool
	edgeAssistDraft       string
	edgeAssistBusy        bool
	edgeAssistHandoffBusy bool
	edgeAssistErr         string
	edgeAssistTurns       []edgeAssistTurn
}

// New constructs a Shell bound to store with all 5 tabs (Rooms, Live, Work, Library, More) wired.
func New(store *state.AppStore, systemDark func() bool) *Shell {
	if systemDark == nil {
		systemDark = func() bool { return false }
	}
	shellCtx, shellCancel := context.WithCancel(context.Background())
	s := &Shell{
		store:       store,
		connectHub:  connect.NewHub(store),
		systemDark:  systemDark,
		shellCtx:    shellCtx,
		shellCancel: shellCancel,
	}
	s.connectHub.SetOnOpenPreferences(func() {
		s.OpenMoreRoute("/more/settings?focus=prefs")
	})
	s.connectHub.SetOnConnected(func(toastMsg string) {
		s.resetScreensForHostChange()
		if s.store.Routers[state.TabMore].Path() != "/more" {
			s.store.Routers[state.TabMore].Replace("/more")
		}
		s.store.SetActiveTab(state.TabRooms)
		if toastMsg != "" {
			s.ShowToast(toastMsg)
		}
	})
	s.roomsCtl = rooms.NewController(store, rooms.NavigationHooks{
		OnOpenConnect: s.OpenConnect,
		OnOpenSettingsKey: func(kind, key string) {
			s.OpenMoreRoute("/more/settings?focus=" + kind + "&key=" + key)
		},
		OnOpenCompute: func(computerID, section string) {
			s.OpenLiveCompute(computerID, section)
		},
		OnOpenVoice:         s.OpenVoice,
		OnOpenEdgeAssistant: s.OpenEdgeAssistant,
		OnOpenDocument:      s.OpenLibraryDocument,
		OnOpenRoutine:       s.OpenRoutine,
	})
	s.liveCtl = live.NewController(store, live.NavigationHooks{
		OnOpenConnect: s.OpenConnect,
		OnOpenRoom:    s.OpenRoom,
		OnWatchRun:    s.OpenRunWatch,
		OnOpenSettingsKey: func(kind, key string) {
			s.OpenMoreRoute("/more/settings?focus=" + kind + "&key=" + key)
		},
		OnOpenTerminals:  s.OpenTerminals,
		OnOpenWorkspaces: s.OpenWorkspaces,
	})
	s.terminalsScr = terminals.New(terminals.Deps{
		Store:           store,
		OnOpenConnect:   s.OpenConnect,
		OnOpenWorkspace: s.OpenWorkspaces,
		OnOpenTerminal:  s.OpenTerminalDetail,
		OnCloseTerminal: s.CloseTerminalDetail,
		ShowToast:       s.ShowToast,
		OnNotify:        store.Notify,
	})
	s.workspaceScr = workspace.New(workspace.Deps{
		Store:         store,
		OnOpenConnect: s.OpenConnect,
		ShowToast:     s.ShowToast,
		OnNotify:      store.Notify,
	})
	s.workScr = work.New(work.Deps{
		Store:      store,
		OnOpenRoom: s.OpenRoom,
		ShowToast:  s.ShowToast,
		OnNotify:   store.Notify,
	})
	s.libraryScr = library.New(library.Deps{
		Store:            store,
		OnOpenRoom:       s.OpenRoom,
		OnOpenWorkItem:   s.OpenWorkItem,
		OnOpenPocketNote: s.OpenPocketNote,
		OnOpenRoutine:    s.OpenRoutine,
		ShowToast:        s.ShowToast,
		OnNotify:         store.Notify,
	})
	s.settingsScr = settings.New(settings.Deps{
		Store:         store,
		OnOpenRoom:    s.OpenRoom,
		OnOpenConnect: s.OpenConnect,
		OnHapticsChanged: func(enabled bool) {
			_ = store.SetHapticsPreference(enabled)
		},
		OnComposerReturnChanged: func(sendOnEnter bool) {
			store.SetComposerReturnSends(sendOnEnter)
		},
		OnClearCache: func(ctx context.Context) error {
			return store.ClearCache(ctx)
		},
		OnOpenEdgeAssistant: s.OpenEdgeAssistant,
		OnSignOut: func() {
			s.resetScreensForHostChange()
			store.Disconnect()
			s.OpenConnect()
		},
		ShowToast:      s.ShowToast,
		ShowErrorToast: func(msg string) { s.ShowToastWithTone(components.ToneDanger, msg) },
		OnNotify:       store.Notify,
	})
	s.voiceScr = voiceScreen.New(voiceScreen.Deps{
		Store: store,
		OnOpenVoiceSettings: func() {
			s.OpenMoreRoute("/more/settings?focus=provider_key")
		},
		ShowToast: s.ShowToast,
	})
	return s
}

// Close releases background workers, pending toast timers, and native WebViews owned by child tab screens.
func (s *Shell) Close() {
	s.mu.Lock()
	cancel := s.shellCancel
	if s.toastTimer != nil {
		s.toastTimer.Stop()
		s.toastTimer = nil
	}
	s.toastGen++
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if s.connectHub != nil {
		s.connectHub.Close()
	}
	if s.roomsCtl != nil {
		s.roomsCtl.Close()
	}
	if s.liveCtl != nil {
		s.liveCtl.Close()
	}
	if s.terminalsScr != nil {
		s.terminalsScr.Close()
	}
	if s.workspaceScr != nil {
		s.workspaceScr.Close()
	}
	if s.workScr != nil {
		s.workScr.Close()
	}
	if s.libraryScr != nil {
		s.libraryScr.Close()
	}
	if s.voiceScr != nil {
		s.voiceScr.Close()
	}
}

// SetTabHooks registers optional override renderers for Tabs 3/4/5.
func (s *Shell) SetTabHooks(hooks TabHooks) {
	s.mu.Lock()
	s.hooks = hooks
	s.mu.Unlock()
}

// SetWindow passes the host mygo.Window down to platform-aware child controllers.
func (s *Shell) SetWindow(w *mygo.Window) {
	s.connectHub.SetWindow(w)
	s.roomsCtl.SetWindow(w)
	if s.libraryScr != nil {
		s.libraryScr.SetWindow(w)
	}
}

// SetToastTTL overrides the auto-dismiss duration for toasts (used by tests; <=0 restores 4s default).
func (s *Shell) SetToastTTL(d time.Duration) {
	s.mu.Lock()
	s.toastTTL = d
	s.mu.Unlock()
}

// ShowToast displays a brief non-blocking success toast message at the top of the shell.
func (s *Shell) ShowToast(msg string) {
	s.ShowToastWithTone(components.ToneSuccess, msg)
}

// ShowToastWithTone displays a brief semantic toast banner that auto-dismisses cleanly.
func (s *Shell) ShowToastWithTone(tone components.Tone, msg string) {
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return
	}
	s.mu.Lock()
	ttl := s.toastTTL
	if ttl <= 0 {
		ttl = 4 * time.Second
	}
	if s.toastTimer != nil {
		s.toastTimer.Stop()
	}
	s.toastGen++
	gen := s.toastGen
	s.toastMessage = msg
	s.toastTone = tone
	s.toastUntil = time.Now().Add(ttl)
	s.toastTimer = time.AfterFunc(ttl, func() {
		s.mu.Lock()
		changed := false
		if s.toastGen == gen && s.toastMessage != "" {
			s.toastMessage = ""
			s.toastTimer = nil
			changed = true
		}
		s.mu.Unlock()
		if changed {
			s.store.Notify()
		}
	})
	s.mu.Unlock()
	s.store.Notify()
}

// ConnectHub returns the embedded Connection Hub controller.
func (s *Shell) ConnectHub() *connect.Hub { return s.connectHub }

// Rooms returns Tab 1's Rooms controller.
func (s *Shell) Rooms() *rooms.Controller { return s.roomsCtl }

// Live returns Tab 2's Live Control controller.
func (s *Shell) Live() *live.Controller { return s.liveCtl }

// Terminals returns the herdr-core Pocket Command Center screen controller.
func (s *Shell) Terminals() *terminals.Screen { return s.terminalsScr }

// Workspaces returns the confined Desktop Workspace & Git Diff Inspector screen controller.
func (s *Shell) Workspaces() *workspace.Screen { return s.workspaceScr }

// Work returns Tab 3's Work screen controller.
func (s *Shell) Work() *work.Screen { return s.workScr }

// Library returns Tab 4's Library screen controller.
func (s *Shell) Library() *library.Screen { return s.libraryScr }

// Settings returns Tab 5's More/Settings screen controller.
func (s *Shell) Settings() *settings.Screen { return s.settingsScr }

// Voice returns the Live Voice WebRTC sheet screen controller.
func (s *Shell) Voice() *voiceScreen.Screen { return s.voiceScr }

// OpenVoice presents the Live Voice sheet bound to roomID.
func (s *Shell) OpenVoice(roomID, roomName string) {
	if s.voiceScr != nil {
		s.voiceScr.Open(roomID, roomName)
	}
}

// SetSuspended propagates OS background/suspend lifecycle transitions to real-time voice and camera resources.
func (s *Shell) SetSuspended(suspended bool) {
	if s.connectHub != nil {
		s.connectHub.SetSuspended(suspended)
	}
	if s.voiceScr != nil {
		s.voiceScr.SetSuspended(suspended)
	}
}

// RefreshAllTabs triggers background sync for Terminals, Work, Library, and Settings screens.
func (s *Shell) RefreshAllTabs(ctx context.Context) {
	if s.terminalsScr != nil {
		go s.terminalsScr.Refresh(ctx)
	}
	if s.workspaceScr != nil {
		go s.workspaceScr.Refresh(ctx)
	}
	if s.workScr != nil {
		go s.workScr.Refresh(ctx)
	}
	if s.libraryScr != nil {
		go s.libraryScr.Refresh(ctx)
	}
	if s.settingsScr != nil {
		go s.settingsScr.Refresh(ctx)
	}
}

func (s *Shell) stopLiveTelemetry() {
	if s.liveCtl != nil {
		s.liveCtl.StopTelemetry()
	}
}

func (s *Shell) stopTerminalAttach() {
	if s.terminalsScr != nil {
		s.terminalsScr.StopAttach()
	}
}

func (s *Shell) resetScreensForHostChange() {
	if s.liveCtl != nil {
		s.liveCtl.ResetForHostChange()
	}
	if s.terminalsScr != nil {
		s.terminalsScr.ExitDetail()
	}
	if s.workspaceScr != nil {
		s.workspaceScr.Reset()
	}
}

// OpenRoom switches to Tab 1 and opens roomID.
func (s *Shell) OpenRoom(roomID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.roomsCtl.OpenRoom(roomID)
}

// OpenWorkItem switches to Tab 3 Work > Issues and opens the work item detail sheet.
func (s *Shell) OpenWorkItem(workItemID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabWork)
	if s.store.Routers[state.TabWork].Path() != "/work" {
		s.store.Routers[state.TabWork].Replace("/work")
	}
	if s.workScr != nil {
		s.workScr.OpenWorkItemByID(workItemID)
	}
}

// OpenPocketNote switches to Tab 3 Work > Pocket Notes and focuses noteDate.
func (s *Shell) OpenPocketNote(noteDate string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabWork)
	if s.store.Routers[state.TabWork].Path() != "/work" {
		s.store.Routers[state.TabWork].Replace("/work")
	}
	if s.workScr != nil {
		s.workScr.OpenPocketNoteByDate(noteDate)
	}
}

// OpenRoutine switches to Tab 3 Work > Routines and focuses/opens routineID.
func (s *Shell) OpenRoutine(routineID, roomID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabWork)
	if s.store.Routers[state.TabWork].Path() != "/work" {
		s.store.Routers[state.TabWork].Replace("/work")
	}
	if s.workScr != nil {
		s.workScr.OpenRoutineByID(routineID, roomID)
	}
}

// OpenLibraryDocument switches to Tab 4 Library > Docs and opens docID in the Document Reader.
func (s *Shell) OpenLibraryDocument(docID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabLibrary)
	if s.store.Routers[state.TabLibrary].Path() != "/library" {
		s.store.Routers[state.TabLibrary].Replace("/library")
	}
	if s.libraryScr != nil {
		s.libraryScr.OpenDocumentByID(docID)
	}
}

// OpenRunWatch switches to Tab 1 and opens the Live Run Watch view for (roomID, runID).
func (s *Shell) OpenRunWatch(roomID, runID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.roomsCtl.OpenRunWatch(roomID, runID)
}

// OpenConnect switches to Tab 5 More and pushes the Connection Hub.
func (s *Shell) OpenConnect() {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabMore)
	if s.store.Routers[state.TabMore].Path() != "/more/connect" {
		s.store.Routers[state.TabMore].Push("/more/connect")
	}
}

// OpenMoreRoute switches to Tab 5 More and navigates to a target section or sub-route.
func (s *Shell) OpenMoreRoute(target string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabMore)
	if strings.HasPrefix(target, "/more/connect") {
		if s.store.Routers[state.TabMore].Path() != "/more/connect" {
			s.store.Routers[state.TabMore].Push("/more/connect")
		}
		return
	}
	s.applySettingsDeepLink(target)
	if s.store.Routers[state.TabMore].Path() != "/more" {
		s.store.Routers[state.TabMore].Replace("/more")
	}
}

// OpenLiveCompute switches to Tab 2 Compute segment and optionally opens permissions or browser sheet.
func (s *Shell) OpenLiveCompute(computerID, section string) {
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabLive)
	if s.store.Routers[state.TabLive].Path() != "/live" {
		s.store.Routers[state.TabLive].Replace("/live")
	}
	s.liveCtl.OpenComputeSection(computerID, section)
}

// OpenTerminals switches to Tab 2 and opens the herdr-core Pocket Command Center.
func (s *Shell) OpenTerminals(computerID string) {
	s.stopLiveTelemetry()
	if s.terminalsScr != nil {
		s.terminalsScr.ExitDetail()
		if strings.TrimSpace(computerID) != "" {
			s.terminalsScr.SelectComputer(computerID)
		}
	}
	s.store.SetActiveTab(state.TabLive)
	cur := s.store.Routers[state.TabLive].Path()
	switch {
	case cur == "/live/terminals":
		// Already on Terminals overview.
	case strings.HasPrefix(cur, "/live/terminals/"):
		s.store.Routers[state.TabLive].Replace("/live/terminals")
	default:
		s.store.Routers[state.TabLive].Push("/live/terminals")
	}
	if s.terminalsScr != nil {
		go s.terminalsScr.Refresh(s.shellCtx)
	}
}

// OpenTerminalDetail pushes /live/terminals/<address> on Tab 2's router stack so
// Shell's top-bar back chevron pops cleanly back to /live/terminals.
func (s *Shell) OpenTerminalDetail(address string) {
	address = strings.TrimSpace(address)
	if address == "" {
		return
	}
	s.stopLiveTelemetry()
	s.store.SetActiveTab(state.TabLive)
	router := s.store.Routers[state.TabLive]
	target := "/live/terminals/" + address
	cur := router.Path()
	if cur == target {
		return
	}
	if cur != "/live/terminals" && !strings.HasPrefix(cur, "/live/terminals/") {
		router.Push("/live/terminals")
	}
	router.Push(target)
}

// CloseTerminalDetail returns from a terminal detail sub-route to the Terminals list.
func (s *Shell) CloseTerminalDetail() {
	if s.terminalsScr != nil {
		s.terminalsScr.ExitDetail()
	}
	router := s.store.Routers[state.TabLive]
	if strings.HasPrefix(router.Path(), "/live/terminals/") {
		if router.CanGoBack() {
			router.Back()
			return
		}
		router.Replace("/live/terminals")
	}
}

// OpenWorkspaces switches to Tab 2 and opens the confined Desktop Workspace & Git Diff Inspector.
func (s *Shell) OpenWorkspaces(preferredCwd string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabLive)
	if s.store.Routers[state.TabLive].Path() != "/live/workspaces" {
		s.store.Routers[state.TabLive].Push("/live/workspaces")
	}
	if s.workspaceScr != nil {
		if strings.TrimSpace(preferredCwd) != "" {
			s.workspaceScr.FocusByPath(preferredCwd)
		} else {
			go s.workspaceScr.Refresh(s.shellCtx)
		}
	}
}

func (s *Shell) applySettingsDeepLink(target string) {
	if s.settingsScr == nil {
		return
	}
	low := strings.ToLower(target)
	switch {
	case strings.Contains(low, "focus=provider_key"), strings.Contains(low, "focus=search_key"),
		strings.Contains(low, "focus=connection_auth"), strings.Contains(low, "integrations"), strings.Contains(low, "connectors"):
		s.settingsScr.SelectSection(settings.SectionIntegrations)
	case strings.Contains(low, "rules"):
		s.settingsScr.SelectSection(settings.SectionRules)
	case strings.Contains(low, "profile"):
		s.settingsScr.SelectSection(settings.SectionProfile)
	case strings.Contains(low, "focus=updates"), strings.Contains(low, "focus=update"):
		s.settingsScr.FocusUpdates()
	case strings.Contains(low, "prefs"), strings.Contains(low, "preferences"), strings.Contains(low, "security"), strings.Contains(low, "update"):
		s.settingsScr.SelectSection(settings.SectionPreferences)
	}
}

func (s *Shell) maybeSyncTabsForConnection(snap state.Snapshot) {
	cl := s.store.Client()
	s.mu.Lock()
	prevClient := s.syncedClient
	clientChanged := prevClient != nil && prevClient != cl
	if cl == nil {
		s.syncedClient = nil
		s.syncedKey = ""
	}
	s.mu.Unlock()
	if clientChanged {
		s.resetScreensForHostChange()
	}
	if snap.Phase != state.PhaseConnected || snap.TenantID == "" {
		return
	}
	hostID := ""
	if snap.ActiveHost != nil {
		hostID = snap.ActiveHost.ID
	}
	key := hostID + "|" + snap.TenantID
	s.mu.Lock()
	if s.syncedKey == key && s.syncedClient == cl {
		s.mu.Unlock()
		return
	}
	hadPrev := s.syncedKey != "" && s.syncedKey != key
	s.syncedKey = key
	s.syncedClient = cl
	s.mu.Unlock()
	if hadPrev {
		s.resetScreensForHostChange()
	}
	s.RefreshAllTabs(s.shellCtx)
}

// View renders the entire Linger Mobile application inside a MyGo window or ui.Tester.
func (s *Shell) View(c *ui.Context) {
	s.store.DrainUI()
	snap := s.store.Snapshot()
	s.maybeSyncTabsForConnection(snap)
	livePath := s.store.Routers[state.TabLive].Path()
	if snap.ActiveTab != state.TabLive || livePath != "/live" {
		s.stopLiveTelemetry()
	}
	inTerminalDetail := snap.ActiveTab == state.TabLive &&
		strings.HasPrefix(livePath, "/live/terminals/") &&
		strings.TrimPrefix(livePath, "/live/terminals/") != ""
	if !inTerminalDetail {
		s.stopTerminalAttach()
	}
	if !strings.HasPrefix(livePath, "/live/terminals/") && s.terminalsScr != nil {
		s.terminalsScr.ExitDetail()
	}
	if snap.ActiveTab != state.TabMore || !strings.HasPrefix(s.store.Routers[state.TabMore].Path(), "/more/connect") {
		if s.connectHub != nil {
			s.connectHub.CloseScanner()
		}
	}
	resolvedTheme := theme.ResolveWithDensity(snap.Prefs.Theme, s.systemDark(), snap.Prefs.CompactMode)
	c.SetTheme(resolvedTheme)
	t := c.Theme()
	m := layout.Of(c)

	renderMainStage := func(activeTab int, router *ui.Router) {
		// Editorial top navigation bar with live connection health beacon.
		s.viewTopBar(c, snap, activeTab, router, m)

		// Non-intrusive app update bar when a newer unskipped release is available.
		inUpdatePrefs := activeTab == state.TabMore &&
			router.Path() == "/more" &&
			s.settingsScr != nil &&
			s.settingsScr.ActiveSection() == settings.SectionPreferences
		if snap.Update.HasBannerUpdate() && snap.Update.Release != nil && !inUpdatePrefs {
			s.viewUpdateBanner(c, snap)
		}

		// Optional transient semantic toast banner (auto-dismissed via cancellable timer).
		s.mu.Lock()
		toastMsg := s.toastMessage
		toastTone := s.toastTone
		if toastTone == "" {
			toastTone = components.ToneSuccess
		}
		if toastMsg != "" && !s.toastUntil.IsZero() && time.Now().After(s.toastUntil) {
			s.toastMessage = ""
			toastMsg = ""
		}
		s.mu.Unlock()
		if toastMsg != "" {
			ui.Box(c).FillWidth().Padding(4, 14, 4, 14).Shrink(0).Children(func() {
				components.StatusBanner(c, toastTone, toastMsg, i18n.T("common.ok"), func() {
					s.mu.Lock()
					if s.toastTimer != nil {
						s.toastTimer.Stop()
						s.toastTimer = nil
					}
					s.toastGen++
					s.toastMessage = ""
					s.mu.Unlock()
				})
			})
		}

		// Active tab router stack (each tab preserves independent navigation history).
		ui.Column(c.Key(activeTab)).FillWidth().Grow(1).Basis(0).Children(func() {
			if activeTab == state.TabRooms && m.UseSplitPane && (snap.ActiveHost != nil || len(snap.Rooms) > 0) {
				// Render Tab 1 split-pane directly from router state so the left Master
				// list stays pinned at the physical fold crease without duplicating
				// stateful scroll/swipe handles during router push/pop animations.
				s.roomsCtl.ViewSplitPane(c, router, snap, m)
				return
			}
			router.View(c, func(r *ui.Route) {
				switch activeTab {
				case state.TabRooms:
					s.roomsCtl.Route(c, r, snap)
				case state.TabLive:
					s.routeLive(c, r, snap)
				case state.TabWork:
					s.routeWork(c, r, snap)
				case state.TabLibrary:
					s.routeLibrary(c, r, snap)
				case state.TabMore:
					s.routeMore(c, r, snap)
				}
			})
		})
	}

	if snap.BiometricLocked {
		ui.Column(c).Fill().Background(t.Background).Children(func() {
			s.viewBiometricLockGate(c, m)
		})
		return
	}

	activeTab := snap.ActiveTab
	router := s.store.Routers[activeTab]

	// Unfolded foldables (iPhone Duo inner 669pt+, Galaxy Z Fold 720dp+, Pixel Fold 800dp+,
	// and landscape tablets) switch to an editorial left Navigation Rail so vertical space
	// goes directly to content and two-pane layouts.
	if m.UseNavRail {
		ui.Row(c).Fill().Background(t.Background).Children(func() {
			s.viewNavRail(c, snap, activeTab, m)
			ui.Column(c).Grow(1).Basis(0).FillHeight().Children(func() {
				renderMainStage(activeTab, router)
			})
		})
		if s.voiceScr != nil {
			s.voiceScr.ViewSheet(c, snap)
		}
		s.viewHostSwitcherSheet(c, snap)
		s.viewEdgeAssistantSheet(c, snap)
		return
	}

	// MyGo's window root already keeps content inside SafeArea insets; do not add
	// SafeArea padding a second time so TopBar and BottomBar sit flush with system bars.
	root := ui.Column(c).Fill().Background(t.Background)
	root.Children(func() {
		renderMainStage(activeTab, router)

		// Refined 5-destination elevated dock bar with duotone active icons and haloed badges.
		s.viewBottomBar(c, snap, activeTab, m)
	})
	if s.voiceScr != nil {
		s.voiceScr.ViewSheet(c, snap)
	}
	s.viewHostSwitcherSheet(c, snap)
	s.viewEdgeAssistantSheet(c, snap)
}

type navTabSpec struct {
	Index      int
	Label      string
	Icon       theme.IconFunc
	ActiveIcon theme.IconFunc
	Badge      string
	BadgeDot   bool
	BadgeColor ui.Color
	BadgeText  ui.Color
}

func (s *Shell) navTabSpecs(c *ui.Context, snap state.Snapshot) []navTabSpec {
	t := c.Theme()
	ex := theme.Extra(t)

	var unreadTotal int64
	for _, rm := range snap.Rooms {
		unreadTotal += rm.UnreadMessageCount
	}
	roomsBadge := formatBadge(int(unreadTotal))

	blockedTerms := len(snap.BlockedTerminals)
	if s.terminalsScr != nil {
		if tc := s.terminalsScr.BlockedCount(); tc > blockedTerms {
			blockedTerms = tc
		}
	}
	liveNeedsYou := len(snap.PendingDecisions) + blockedTerms
	activeRunCount := 0
	for _, run := range snap.ActiveRuns {
		if run.Status == "active" {
			activeRunCount++
		}
	}
	liveBadge := formatBadge(liveNeedsYou)
	liveDot := liveNeedsYou == 0 && activeRunCount > 0
	liveBadgeColor := t.Danger
	liveBadgeText := ex.OnDanger
	if liveDot {
		liveBadgeColor = ex.Brand
		liveBadgeText = ex.OnBrand
	}

	workBadge := ""
	if s.workScr != nil {
		workBadge = formatBadge(s.workScr.BadgeCount())
	}

	moreBadge := ""
	if snap.Update.HasPendingUpdate() {
		moreBadge = "1"
	}

	return []navTabSpec{
		{
			Index:      state.TabRooms,
			Label:      i18n.T("tab.rooms"),
			Icon:       theme.IconRooms,
			ActiveIcon: theme.IconRoomsActive,
			Badge:      roomsBadge,
			BadgeColor: ex.Brand,
			BadgeText:  ex.OnBrand,
		},
		{
			Index:      state.TabLive,
			Label:      i18n.T("tab.live"),
			Icon:       theme.IconLive,
			ActiveIcon: theme.IconLiveActive,
			Badge:      liveBadge,
			BadgeDot:   liveDot,
			BadgeColor: liveBadgeColor,
			BadgeText:  liveBadgeText,
		},
		{
			Index:      state.TabWork,
			Label:      i18n.T("tab.work"),
			Icon:       theme.IconWork,
			ActiveIcon: theme.IconWorkActive,
			Badge:      workBadge,
			BadgeColor: t.Accent,
			BadgeText:  t.AccentText,
		},
		{
			Index:      state.TabLibrary,
			Label:      i18n.T("tab.library"),
			Icon:       theme.IconLibrary,
			ActiveIcon: theme.IconLibraryActive,
		},
		{
			Index:      state.TabMore,
			Label:      i18n.T("tab.more"),
			Icon:       theme.IconMore,
			ActiveIcon: theme.IconMoreActive,
			Badge:      moreBadge,
			BadgeColor: ex.Brand,
			BadgeText:  ex.OnBrand,
		},
	}
}

func (s *Shell) activateNavTab(snap state.Snapshot, idx int, active bool) {
	if !active {
		components.HapticLight()
		if idx != state.TabLive {
			s.stopLiveTelemetry()
			s.stopTerminalAttach()
		}
		s.store.SetActiveTab(idx)
	} else if idx == state.TabMore && snap.Phase == state.PhaseConnected &&
		strings.HasPrefix(s.store.Routers[state.TabMore].Path(), "/more/connect") {
		components.HapticLight()
		s.store.Routers[state.TabMore].Replace("/more")
	}
}

func (s *Shell) viewNavRail(c *ui.Context, snap state.Snapshot, activeTab int, m layout.Metrics) {
	t := c.Theme()
	ex := theme.Extra(t)
	tabs := s.navTabSpecs(c, snap)

	bleedBottom := m.SafeBottom
	if m.SafeBottom > 120 {
		bleedBottom = 0
	}

	rail := ui.Column(c).Width(m.RailWidth+m.SafeLeft).
		Background(ex.SidebarBg).
		Padding(12+m.SafeTop, 6, 12+bleedBottom, 6+m.SafeLeft).
		Margin(-m.SafeTop, 0, -bleedBottom, -m.SafeLeft).
		Gap(6).AlignItems(ui.Center).Shrink(0).
		BorderWidth(0, 0.75, 0, 0).BorderColor(ex.SubtleBorder).
		Role(ui.RoleTabList).Label(i18n.T("nav.navigation"))
	if m.Height > 0 {
		rail.Height(m.Height - (m.SafeBottom - bleedBottom))
	} else {
		rail.FillHeight()
	}

	rail.Children(func() {
		// Minimal brand mark at the top of the rail.
		brandWrap := ui.Row(c).Size(38, 38).Radius(12).Background(t.Surface).
			AlignItems(ui.Center).Justify(ui.Center).Shrink(0)
		components.ApplyCardElevation(brandWrap, t)
		brandWrap.Children(func() {
			theme.IconBox(c, 24, t.Text, theme.IconBrandMark)
		})

		ui.Box(c).FillWidth().Height(6).Shrink(0)

		for _, item := range tabs {
			item := item
			active := item.Index == activeTab
			iconCol := ex.TextSubtle
			lblCol := ex.TextSubtle
			iconFn := item.Icon
			itemBg := ui.Transparent
			if active {
				iconCol = t.Text
				lblCol = t.Text
				iconFn = item.ActiveIcon
				itemBg = ex.DockActivePill
			}

			tabBtn := ui.Column(c.Key(item.Index)).FillWidth().MinHeight(52).Padding(6, 4).Gap(3).
				Radius(14).Background(itemBg).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleTab).Label(item.Label).Checked(active)
			if tabBtn.Pressed() {
				tabBtn.Scale(0.96, 0.96)
			}
			tabBtn.Children(func() {
				renderTabIcon(c, item, iconCol, iconFn, ex.SidebarBg, false)
				txt := ui.Text(c, item.Label).FontSize(10.5).TextColor(lblCol).NoWrap().MaxLines(1)
				if active {
					txt.FontWeight(600)
				} else {
					txt.FontWeight(500)
				}
			})
			if tabBtn.Clicked() {
				s.activateNavTab(snap, item.Index, active)
			}
		}
	})
}

func renderTabIcon(c *ui.Context, item navTabSpec, iconCol ui.Color, iconFn theme.IconFunc, haloSurf ui.Color, activePill bool) {
	ex := theme.Extra(c.Theme())
	pillBg := ui.Transparent
	if activePill {
		pillBg = ex.DockActivePill
	}
	iconWrap := ui.Row(c).Size(48, 28).Radius(14).Background(pillBg).AlignItems(ui.Center).Justify(ui.Center)
	if item.Badge != "" {
		badgeTxt := item.Badge
		badgeBg := item.BadgeColor
		badgeFg := item.BadgeText
		iconWrap.DrawOver(func(p *ui.Painter, r ui.Rect) {
			bw := float32(15)
			if len(badgeTxt) >= 2 {
				bw = 20
			}
			if len(badgeTxt) >= 3 {
				bw = 25
			}
			bh := float32(15)
			bx := r.X + r.W - bw - 2
			by := r.Y - 2
			outer := ui.Rect{X: bx - 1.5, Y: by - 1.5, W: bw + 3, H: bh + 3}
			p.Fill(outer, haloSurf, (bh+3)/2)
			p.Fill(ui.Rect{X: bx, Y: by, W: bw, H: bh}, badgeBg, bh/2)
			tw, th := p.MeasureText(0, ui.Span{Text: badgeTxt, Size: 8.5})
			tx := bx + (bw-tw)/2
			if tx < bx+2 {
				tx = bx + 2
			}
			ty := by + (bh-th)/2
			p.Text(tx, ty, badgeTxt, 8.5, badgeFg)
		})
	} else if item.BadgeDot {
		dotCol := item.BadgeColor
		iconWrap.DrawOver(func(p *ui.Painter, r ui.Rect) {
			const dotSize = float32(7)
			dx := r.X + r.W - dotSize - 2
			dy := r.Y - 1
			p.Fill(ui.Rect{X: dx - 1.5, Y: dy - 1.5, W: dotSize + 3, H: dotSize + 3}, haloSurf, (dotSize+3)/2)
			p.Fill(ui.Rect{X: dx, Y: dy, W: dotSize, H: dotSize}, dotCol, dotSize/2)
		})
	}
	iconWrap.Children(func() {
		theme.IconBox(c, 19.5, iconCol, iconFn)
	})
}

func (s *Shell) viewBottomBar(c *ui.Context, snap state.Snapshot, activeTab int, m layout.Metrics) {
	t := c.Theme()
	ex := theme.Extra(t)
	tabs := s.navTabSpecs(c, snap)

	safeBottom := m.SafeBottom
	if safeBottom > 120 {
		// Hide the dock bar while the mobile software keyboard is visible, matching mobile.BottomBar.
		return
	}

	padTop := float32(6)
	padBottom := 8 + safeBottom
	btnMinH := float32(48)
	if m.ShortHeight {
		// Compact vertical chrome on short displays such as iPhone Duo cover (466x678).
		padTop = 4
		padBottom = 5 + safeBottom
		btnMinH = 44
	}

	dock := ui.Row(c).Background(ex.DockBg).
		Padding(padTop, 8+m.SafeRight, padBottom, 8+m.SafeLeft).
		Margin(0, -m.SafeRight, -safeBottom, -m.SafeLeft).
		Gap(2).Shrink(0).
		BorderWidth(0.5, 0, 0, 0).BorderColor(ex.Divider).
		Role(ui.RoleTabList).Label(i18n.T("nav.navigation"))
	if (m.SafeLeft > 0 || m.SafeRight > 0) && m.Width > 0 {
		// Bleed edge-to-edge under horizontal safe-area insets (e.g. iPhone Duo cover
		// screen's right-edge Dynamic Island status pillar or landscape phone cutouts).
		dock.Width(m.Width)
	} else {
		dock.FillWidth()
	}
	dock.Children(func() {
		for _, item := range tabs {
			item := item
			active := item.Index == activeTab
			iconCol := ex.TextSubtle
			lblCol := ex.TextSubtle
			iconFn := item.Icon
			if active {
				iconCol = t.Text
				lblCol = t.Text
				iconFn = item.ActiveIcon
			}

			tabBtn := ui.Column(c.Key(item.Index)).Grow(1).Basis(0).MinHeight(btnMinH).Padding(2, 2, 2, 2).Gap(3).
				Radius(12).AlignItems(ui.Center).Justify(ui.Center).
				Role(ui.RoleTab).Label(item.Label).Checked(active)
			if tabBtn.Pressed() {
				tabBtn.Scale(0.96, 0.96)
			}
			tabBtn.Children(func() {
				renderTabIcon(c, item, iconCol, iconFn, ex.DockBg, active)
				txt := ui.Text(c, item.Label).FontSize(10.5).TextColor(lblCol).NoWrap().MaxLines(1)
				if active {
					txt.FontWeight(600)
				} else {
					txt.FontWeight(500)
				}
			})
			if tabBtn.Clicked() {
				s.activateNavTab(snap, item.Index, active)
			}
		}
	})
}

func formatBadge(n int) string {
	if n <= 0 {
		return ""
	}
	if n > 99 {
		return "99+"
	}
	return fmt.Sprintf("%d", n)
}

func isTopLevelRoomPath(path string) bool {
	if path == "" || path == "/rooms" {
		return true
	}
	if !strings.HasPrefix(path, "/rooms/") {
		return false
	}
	rest := strings.TrimPrefix(path, "/rooms/")
	return rest != "" && !strings.Contains(rest, "/")
}

func (s *Shell) viewTopBar(c *ui.Context, snap state.Snapshot, tab int, router *ui.Router, m layout.Metrics) {
	t := c.Theme()
	ex := theme.Extra(t)
	suppressSplitBack := tab == state.TabRooms && m.UseSplitPane && isTopLevelRoomPath(router.Path())
	title := s.topBarTitle(tab, router)
	if suppressSplitBack {
		title = i18n.T("tab.rooms")
	}

	tlsPinned := snap.ActiveHost != nil && snap.ActiveHost.TLS && snap.ActiveHost.TLSFingerprint != ""
	plainHTTP := snap.ActiveHost != nil && !snap.ActiveHost.TLS
	connected := snap.Phase == state.PhaseConnected
	hostName := ""
	if snap.ActiveHost != nil {
		hostName = snap.ActiveHost.Name
	}

	if router.CanGoBack() && !suppressSplitBack {
		// Clean pushed sub-screen bar with back chevron and whisper bottom hairline.
		minH := float32(50)
		if m.ShortHeight {
			minH = 44
		}
		ui.Row(c).FillWidth().MinHeight(minH).Padding(4, 16, 6, 8).Gap(6).Background(t.Background).
			AlignItems(ui.Center).BorderWidth(0, 0, 0.5, 0).BorderColor(ex.Divider).Shrink(0).Children(func() {
			if components.TopBarIconButton(c, i18n.T("nav.back"), theme.IconBack, t.Text).Clicked() {
				router.Back()
			}
			ui.Text(c, title).FontSize(17).FontWeight(600).LetterSpacing(-0.25).TextColor(t.Text).
				Grow(1).Basis(0).MaxLines(1)
			components.ConnectionHealthChip(c, hostName, connected, tlsPinned, plainHTTP, snap.RTTMs, s.OpenHostSwitcher)
		})
		return
	}

	// Seamless chrome-free root-tab header blending directly into the warm canvas.
	minH := float32(52)
	padTop := float32(6)
	padBottom := float32(4)
	titleSize := float32(22)
	if m.ShortHeight {
		minH = 44
		padTop = 3
		padBottom = 2
		titleSize = 19
	}
	bar := ui.Row(c).FillWidth().MinHeight(minH).Padding(padTop, 16, padBottom, 18).Gap(8).Background(t.Background).
		AlignItems(ui.Center).Justify(ui.SpaceBetween).Shrink(0)
	bar.Children(func() {
		ui.Text(c, title).FontSize(titleSize).FontWeight(700).LetterSpacing(-0.45).TextColor(t.Text).
			Grow(1).Basis(0).MaxLines(1)
		if tab == state.TabLive && s.workspaceScr != nil {
			wsBtn := components.TopBarIconButton(c, i18n.T("ws.nav_a11y"), theme.IconFolder, t.Text)
			if wsBtn.Clicked() {
				components.HapticLight()
				s.OpenWorkspaces("")
			}
		}
		if tab == state.TabLive && s.terminalsScr != nil {
			termBtn := components.TopBarIconButton(c, i18n.T("terminals.nav_a11y"), theme.IconTerminal, t.Text)
			if s.terminalsScr.BlockedCount() > 0 || len(snap.BlockedTerminals) > 0 {
				dotCol := t.Danger
				surf := t.Background
				termBtn.DrawOver(func(p *ui.Painter, r ui.Rect) {
					dx := r.X + r.W - 10
					dy := r.Y + 6
					p.Fill(ui.Rect{X: dx - 1.5, Y: dy - 1.5, W: 10, H: 10}, surf, 5)
					p.Fill(ui.Rect{X: dx, Y: dy, W: 7, H: 7}, dotCol, 3.5)
				})
			}
			if termBtn.Clicked() {
				components.HapticLight()
				s.OpenTerminals("")
			}
		}
		components.ConnectionHealthChip(c, hostName, connected, tlsPinned, plainHTTP, snap.RTTMs, s.OpenHostSwitcher)
	})
}

func (s *Shell) topBarTitle(tab int, router *ui.Router) string {
	path := router.Path()
	if tab == state.TabRooms {
		if strings.Contains(path, "/runs/") {
			return i18n.T("rooms.title.live_run")
		}
		if strings.Contains(path, "/thread/") {
			return i18n.T("rooms.title.thread")
		}
	}
	if tab == state.TabLive {
		if strings.HasPrefix(path, "/live/terminals/") {
			if addr := strings.TrimPrefix(path, "/live/terminals/"); addr != "" && s.terminalsScr != nil {
				return s.terminalsScr.TerminalTitle(addr)
			}
		}
		if path == "/live/terminals" {
			return i18n.T("terminals.title")
		}
		if path == "/live/workspaces" {
			return i18n.T("ws.title")
		}
	}
	if title := router.Title(); title != "" {
		return title
	}
	switch tab {
	case state.TabRooms:
		return i18n.T("tab.rooms")
	case state.TabLive:
		return i18n.T("tab.live")
	case state.TabWork:
		return i18n.T("tab.work")
	case state.TabLibrary:
		return i18n.T("tab.library")
	default:
		if strings.HasPrefix(path, "/more/connect") {
			return i18n.T("nav.connect")
		}
		return i18n.T("tab.more")
	}
}

func (s *Shell) routeLive(c *ui.Context, r *ui.Route, snap state.Snapshot) {
	curPath := s.store.Routers[state.TabLive].Path()
	active := curPath == r.Path()
	if r.Match("/live/terminals") {
		r.Title(i18n.T("terminals.title"))
		if s.terminalsScr != nil {
			s.terminalsScr.ViewOverview(c, active)
		}
		return
	}
	if r.Match("/live/terminals/{address...}") {
		if addr := strings.TrimSpace(r.Param("address")); addr != "" {
			if s.terminalsScr != nil {
				r.Title(s.terminalsScr.TerminalTitle(addr))
				s.terminalsScr.ViewDetail(c, addr, active)
			}
			return
		}
	}
	if r.Match("/live/workspaces") {
		r.Title(i18n.T("ws.title"))
		if s.workspaceScr != nil {
			s.workspaceScr.View(c)
		}
		return
	}
	s.liveCtl.Route(c, r, snap)
}

func (s *Shell) routeWork(c *ui.Context, r *ui.Route, snap state.Snapshot) {
	s.mu.Lock()
	hook := s.hooks.RouteWork
	s.mu.Unlock()
	if hook != nil {
		hook(c, r, snap)
		return
	}
	r.Title(i18n.T("tab.work"))
	if s.workScr != nil {
		s.workScr.View(c)
		return
	}
}

func (s *Shell) routeLibrary(c *ui.Context, r *ui.Route, snap state.Snapshot) {
	s.mu.Lock()
	hook := s.hooks.RouteLibrary
	s.mu.Unlock()
	if hook != nil {
		hook(c, r, snap)
		return
	}
	r.Title(i18n.T("tab.library"))
	if s.libraryScr != nil {
		s.libraryScr.View(c)
		return
	}
}

func (s *Shell) routeMore(c *ui.Context, r *ui.Route, snap state.Snapshot) {
	if r.Match("/more/connect") {
		r.Title(i18n.T("nav.connect"))
		s.connectHub.View(c)
		return
	}
	s.mu.Lock()
	hook := s.hooks.RouteMore
	s.mu.Unlock()
	if hook != nil && hook(c, r, snap) {
		return
	}
	r.Title(i18n.T("tab.more"))
	if s.settingsScr != nil {
		s.settingsScr.View(c)
		return
	}
}

func (s *Shell) viewBiometricLockGate(c *ui.Context, m layout.Metrics) {
	t := c.Theme()
	s.mu.Lock()
	unlockErr := s.unlockError
	unlocking := s.unlocking
	unsupported := s.biometricUnsupported
	s.mu.Unlock()

	ui.Column(c).Fill().AlignItems(ui.Center).Justify(ui.Center).Padding(24, 24).Gap(20).
		Role(ui.RoleDialog).Label(i18n.T("auth.biometric_title")).Children(func() {
		card := ui.Column(c).FillWidth().Background(t.Surface).Radius(24).Padding(30, 24).
			AlignItems(ui.Center).Gap(16)
		if m.SheetMaxWidth > 0 {
			card.MaxWidth(440)
		}
		components.ApplyCardElevation(card, t)
		card.Children(func() {
			theme.IconBox(c, 64, t.Text, theme.IconBrandMark)
			ui.Column(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
				ui.Text(c, i18n.T("auth.locked_title")).FontSize(22).FontWeight(700).LetterSpacing(-0.35).
					TextColor(t.Text).TextAlign(ui.Center)
				ui.Text(c, i18n.T("auth.locked_subtitle")).
					FontSize(14).LineHeight(1.45).TextColor(t.TextMuted).TextAlign(ui.Center)
			})
			if unlockErr != "" {
				components.StatusBanner(c, components.ToneWarning, unlockErr, "", nil)
			}
			unlockBtn := components.PrimaryTouchButton(c, i18n.T("auth.unlock"), unlocking)
			unlockBtn.FillWidth()
			if unlockBtn.Clicked() {
				s.triggerBiometricUnlock()
			}
			if unsupported {
				disableBtn := components.DangerTouchButton(c, i18n.T("auth.disable_biometric"), false)
				disableBtn.FillWidth()
				if disableBtn.Clicked() {
					s.mu.Lock()
					s.biometricUnsupported = false
					s.unlockError = ""
					s.mu.Unlock()
					_ = s.store.SetBiometricPreference(false)
				}
			}
		})
	})
}

func (s *Shell) triggerBiometricUnlock() {
	s.mu.Lock()
	if s.unlocking {
		s.mu.Unlock()
		return
	}
	s.unlocking = true
	s.unlockError = ""
	s.mu.Unlock()

	go func() {
		s.mu.Lock()
		authFn := s.authenticateFn
		s.mu.Unlock()
		if authFn == nil {
			authFn = biometrics.Authenticate
		}
		err := authFn(context.Background(), i18n.T("auth.unlock_prompt"))
		s.mu.Lock()
		s.unlocking = false
		switch {
		case err == nil:
			s.unlockError = ""
			s.biometricUnsupported = false
			s.mu.Unlock()
			s.store.SetBiometricLocked(false)
			return
		case errors.Is(err, errors.ErrUnsupported):
			// Fail closed: never auto-unlock when biometric hardware is unavailable.
			s.biometricUnsupported = true
			s.unlockError = i18n.T("auth.biometrics_unavailable")
		case errors.Is(err, biometrics.ErrCanceled):
			s.unlockError = i18n.T("auth.canceled")
		default:
			s.unlockError = i18n.Tf("auth.failed", map[string]any{"err": err.Error()})
		}
		s.mu.Unlock()
		s.store.Notify()
	}()
}
