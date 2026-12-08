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
	"github.com/oldwinter/linger/mobile/internal/deeplink"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/screens/briefing"
	"github.com/oldwinter/linger/mobile/internal/screens/connect"
	"github.com/oldwinter/linger/mobile/internal/screens/library"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/screens/pinnedcards"
	"github.com/oldwinter/linger/mobile/internal/screens/quicktalk"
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
	briefingScr  *briefing.Screen
	quickTalkScr *quicktalk.Screen
	pinnedScr    *pinnedcards.Screen
	systemDark   func() bool

	mu             sync.Mutex
	shellCtx       context.Context
	shellCancel    context.CancelFunc
	hooks          TabHooks
	syncedKey      string
	syncedClient   *api.Client
	toastMessage   string
	toastTone      components.Tone
	toastUntil     time.Time
	toastTTL       time.Duration
	toastGen       uint64
	toastTimer     *time.Timer
	unlockError    string
	unlocking      bool
	biometricAvail biometrics.Kind
	authenticateFn func(context.Context, string) error

	// Deferred cross-host deep link held until SwitchHostByRelayOrID finishes
	// connecting and resetScreensForHostChange completes on the target host.
	deferredDeepLink string
	deferredHostID   string
	deferredAt       time.Time

	// Quick Host Switcher & Paired Device Revocation sheet state.
	hostSwitcherOpen    bool
	hostSwitcherBusy    bool
	hostProbing         bool
	hostDiagOpen        bool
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
			// Replace with a fresh router so switching back to TabMore later renders
			// /more immediately at full opacity instead of replaying a stale
			// /more/connect -> /more cross-fade (Opacity(0.0) blank frame + offscreen
			// group layer compositing) on the first frame after returning to TabMore.
			s.store.Routers[state.TabMore] = ui.NewRouter("/more")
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
		OnOpenVoice:               s.OpenVoice,
		OnOpenEdgeAssistant:       s.OpenEdgeAssistant,
		OnOpenDocument:            s.OpenLibraryDocument,
		OnOpenRoutine:             s.OpenRoutine,
		OnOpenPinnedCards:         s.OpenPinnedCards,
		OnOpenWorkItem:            s.OpenWorkItem,
		ShellHandlesOfflineBanner: true,
	})
	s.liveCtl = live.NewController(store, live.NavigationHooks{
		OnOpenConnect: s.OpenConnect,
		OnOpenRoom:    s.OpenRoom,
		OnWatchRun:    s.OpenRunWatch,
		OnOpenSettingsKey: func(kind, key string) {
			s.OpenMoreRoute("/more/settings?focus=" + kind + "&key=" + key)
		},
		OnOpenTerminals:           s.OpenTerminals,
		OnOpenWorkspaces:          s.OpenWorkspaces,
		OnOpenBriefing:            s.OpenBriefing,
		OnAuthenticate:            s.authenticateBiometric,
		ShowToast:                 s.ShowToast,
		ShellHandlesOfflineBanner: true,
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
		OnOpenFile: func(_, _ string) {
			s.openWorkspaceSubRoute("/live/workspaces/file")
		},
		OnOpenDiff: func(_, _ string, _ bool) {
			s.openWorkspaceSubRoute("/live/workspaces/diff")
		},
		ShowToast: s.ShowToast,
		OnNotify:  store.Notify,
	})
	s.workScr = work.New(work.Deps{
		Store:      store,
		OnOpenRoom: s.OpenRoom,
		ShowToast:  s.ShowToast,
		OnNotify:   store.Notify,
	})
	s.libraryScr = library.New(library.Deps{
		Store:             store,
		OnOpenRoom:        s.OpenRoom,
		OnOpenWorkItem:    s.OpenWorkItem,
		OnOpenPocketNote:  s.OpenPocketNote,
		OnOpenRoutine:     s.OpenRoutine,
		OnOpenPinnedCards: s.OpenPinnedCards,
		ShowToast:         s.ShowToast,
		OnNotify:          store.Notify,
	})
	s.settingsScr = settings.New(settings.Deps{
		Store:         store,
		OnOpenRoom:    s.OpenRoom,
		OnOpenConnect: s.OpenConnect,
		OnOpenCompute: func() {
			s.OpenLiveCompute("", "")
		},
		OnNavigateSection: s.navigateSettingsSection,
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
	s.briefingScr = briefing.New(briefing.Deps{
		Store:      store,
		OnOpenRoom: s.OpenRoom,
		ShowToast:  s.ShowToast,
	})
	s.quickTalkScr = quicktalk.New(quicktalk.Deps{
		Store: store,
		IsVoiceCallActive: func() bool {
			return s.voiceScr != nil && s.voiceScr.IsCallActive()
		},
		OnOpenRoom: s.OpenRoom,
		ShowToast:  s.ShowToast,
	})
	s.pinnedScr = pinnedcards.New(pinnedcards.Deps{
		Store:      store,
		OnOpenRoom: s.OpenRoom,
		ShowToast:  s.ShowToastWithTone,
	})
	store.SetOnQuickAskFlushed(func(count int) {
		if count > 0 {
			s.ShowToast(i18n.Tf("quicktalk.toast_flushed", map[string]any{"count": count}))
		}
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
	if s.settingsScr != nil {
		s.settingsScr.Close()
	}
	if s.voiceScr != nil {
		s.voiceScr.Close()
	}
	if s.briefingScr != nil {
		s.briefingScr.Close()
	}
	if s.quickTalkScr != nil {
		s.quickTalkScr.Close()
	}
	if s.pinnedScr != nil {
		s.pinnedScr.Close()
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
	if s.pinnedScr != nil {
		s.pinnedScr.SetWindow(w)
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

// BriefingScreen returns the Bot FM & Commute Briefing player screen controller.
func (s *Shell) BriefingScreen() *briefing.Screen { return s.briefingScr }

// QuickTalkScreen returns the Pocket Handoff Quick-Talk intercom screen controller.
func (s *Shell) QuickTalkScreen() *quicktalk.Screen { return s.quickTalkScr }

// PinnedCardsScreen returns the Pinned Live Cards Wall screen controller.
func (s *Shell) PinnedCardsScreen() *pinnedcards.Screen { return s.pinnedScr }

// OpenPinnedCards presents the Pinned Live Cards Wall modal sheet, optionally
// focusing widgetID when opened from a chat card or lingerx://widget/<id> deep link.
func (s *Shell) OpenPinnedCards(widgetID string) {
	if s.quickTalkScr != nil && s.quickTalkScr.IsOpen() {
		s.quickTalkScr.Dismiss()
	}
	if s.briefingScr != nil {
		s.briefingScr.MinimizeIfOpen()
	}
	if s.pinnedScr != nil {
		s.pinnedScr.Open(widgetID)
	}
}

func (s *Shell) authenticateBiometric(ctx context.Context, reason string) error {
	s.mu.Lock()
	authFn := s.authenticateFn
	s.mu.Unlock()
	if authFn == nil {
		authFn = biometrics.Authenticate
	}
	return authFn(ctx, reason)
}

// OpenQuickTalk presents the Lock-Screen / Action Button Quick-Talk Intercom sheet.
// Automatically pauses and minimizes any active Briefing playback and avoids
// stacking sheets with Live Voice or Approval Focus.
func (s *Shell) OpenQuickTalk(utterance, source string) {
	if s.briefingScr != nil {
		s.briefingScr.Pause()
		s.briefingScr.MinimizeIfOpen()
	}
	if s.voiceScr != nil {
		if s.voiceScr.IsCallActive() {
			if s.voiceScr.IsOpen() {
				s.voiceScr.Minimize()
			}
		} else if s.voiceScr.IsOpen() {
			s.voiceScr.Dismiss()
		}
	}
	if s.liveCtl != nil && s.liveCtl.IsApprovalFocusOpen() {
		s.liveCtl.CloseApprovalFocus()
	}
	if s.quickTalkScr != nil {
		s.quickTalkScr.Open(utterance, source)
	}
}

// OpenApprovalFocus routes to Tab 2 Live > Approvals > Needs You and opens the
// Pocket Handoff risk-triaged Approval Focus sheet for decisionID.
func (s *Shell) OpenApprovalFocus(decisionID, roomID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	if s.quickTalkScr != nil && s.quickTalkScr.IsOpen() {
		s.quickTalkScr.Dismiss()
	}
	if s.briefingScr != nil {
		s.briefingScr.MinimizeIfOpen()
	}
	s.store.SetActiveTab(state.TabLive)
	if s.store.Routers[state.TabLive].Path() != "/live" {
		s.store.Routers[state.TabLive].Replace("/live")
	}
	if s.liveCtl != nil {
		s.liveCtl.OpenApprovalFocus(decisionID, roomID)
	}
}

// HandleDeepLink parses and dispatches a lingerx:// or linger:// URI inside Shell.
// When the URI targets a different saved host, it initiates the host switch and
// defers dispatch until the new host connects and host-scoped screens finish resetting.
func (s *Shell) HandleDeepLink(rawURL string) bool {
	link, err := deeplink.Parse(rawURL)
	if err != nil {
		if deeplink.IsSupportedScheme(rawURL) {
			s.ShowToastWithTone(components.ToneWarning, i18n.T(deeplink.ErrorI18nKey(err)))
		}
		return false
	}
	if link.HostID != "" && link.Kind != deeplink.KindPair {
		switching, targetHostID := s.store.SwitchHostByRelayOrID(s.shellCtx, link.HostID)
		if targetHostID == "" {
			s.mu.Lock()
			s.deferredDeepLink = ""
			s.deferredHostID = ""
			s.deferredAt = time.Time{}
			s.mu.Unlock()
			s.ShowToastWithTone(components.ToneWarning, i18n.T("handoff.deeplink.unknown_host"))
			return false
		}
		snap := s.store.Snapshot()
		waitingConnect := snap.Phase == state.PhaseConnecting && snap.TenantID == ""
		if switching || waitingConnect {
			s.mu.Lock()
			s.deferredDeepLink = link.RawURI
			s.deferredHostID = targetHostID
			s.deferredAt = time.Now()
			s.mu.Unlock()
			s.store.Notify()
			return true
		}
	}
	s.mu.Lock()
	s.deferredDeepLink = ""
	s.deferredHostID = ""
	s.deferredAt = time.Time{}
	s.mu.Unlock()
	return s.dispatchParsedDeepLink(link)
}

func (s *Shell) dispatchParsedDeepLink(link deeplink.Link) bool {
	switch link.Kind {
	case deeplink.KindPair:
		s.store.SetPendingPairURI(link.RawURI)
		s.OpenConnect()
		return true
	case deeplink.KindBriefing:
		s.OpenBriefing()
		return true
	case deeplink.KindRoom:
		if link.MessageID != "" {
			s.OpenRoomMessage(link.RoomID, link.MessageID)
		} else {
			s.OpenRoom(link.RoomID)
		}
		return true
	case deeplink.KindTalk:
		s.OpenQuickTalk(link.Utterance, link.Source)
		return true
	case deeplink.KindApproval:
		s.OpenApprovalFocus(link.DecisionID, link.RoomID)
		return true
	case deeplink.KindWidget:
		s.OpenPinnedCards(link.WidgetID)
		return true
	default:
		return false
	}
}

func (s *Shell) consumeReadyDeferredDeepLink(snap state.Snapshot) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.deferredDeepLink == "" {
		return ""
	}
	if !s.deferredAt.IsZero() && time.Since(s.deferredAt) > 20*time.Second {
		s.deferredDeepLink = ""
		s.deferredHostID = ""
		s.deferredAt = time.Time{}
		return ""
	}
	if snap.ActiveHost == nil {
		return ""
	}
	if s.deferredHostID != "" && snap.ActiveHost.ID != s.deferredHostID {
		return ""
	}
	if snap.Phase == state.PhaseConnecting {
		return ""
	}
	if snap.Phase == state.PhaseConnected && snap.TenantID == "" {
		return ""
	}
	uri := s.deferredDeepLink
	s.deferredDeepLink = ""
	s.deferredHostID = ""
	s.deferredAt = time.Time{}
	return uri
}

// OpenBriefing presents the Bot FM & Commute Briefing player sheet.
// To prevent stacked modal sheets or competing audio streams with Live Voice,
// an idle Live Voice sheet is dismissed and an active Live Voice call keeps
// audio focus (minimized while briefing stays paused).
func (s *Shell) OpenBriefing() {
	if s.quickTalkScr != nil && s.quickTalkScr.IsOpen() {
		s.quickTalkScr.Dismiss()
	}
	if s.voiceScr != nil {
		if s.voiceScr.IsCallActive() {
			if s.voiceScr.IsOpen() {
				s.voiceScr.Minimize()
			}
			if s.briefingScr != nil {
				s.briefingScr.Pause()
			}
		} else if s.voiceScr.IsOpen() {
			s.voiceScr.Dismiss()
		}
	}
	if s.briefingScr != nil {
		s.briefingScr.Open()
	}
}

// OpenVoice presents the Live Voice sheet bound to roomID.
// Automatically pauses and minimizes any active Commute Briefing session so
// Live Voice and Bot FM audio never play simultaneously or stack sheets.
func (s *Shell) OpenVoice(roomID, roomName string) {
	if s.quickTalkScr != nil && s.quickTalkScr.IsOpen() {
		s.quickTalkScr.Dismiss()
	}
	if s.briefingScr != nil {
		s.briefingScr.Pause()
		s.briefingScr.MinimizeIfOpen()
	}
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
	if s.briefingScr != nil {
		s.briefingScr.SetSuspended(suspended)
	}
	if s.quickTalkScr != nil {
		s.quickTalkScr.SetSuspended(suspended)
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
	if s.briefingScr != nil {
		s.briefingScr.ResetForHostChange()
	}
	if s.quickTalkScr != nil {
		s.quickTalkScr.ResetForHostChange()
	}
	if s.pinnedScr != nil {
		s.pinnedScr.ResetForHostChange()
	}
	if s.libraryScr != nil {
		s.libraryScr.ResetForHostChange()
	}
	if s.settingsScr != nil {
		s.settingsScr.ResetPrivacyRouterForHostChange()
	}
	if s.roomsCtl != nil {
		s.roomsCtl.ResetForHostChange()
	}
}

// OpenRoom switches to Tab 1 and opens roomID.
func (s *Shell) OpenRoom(roomID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.roomsCtl.OpenRoom(roomID)
}

// OpenRoomMessage switches to Tab 1, opens roomID, and focuses messageID.
func (s *Shell) OpenRoomMessage(roomID, messageID string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.roomsCtl.OpenRoomMessage(roomID, messageID)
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

// OpenConnect switches to Tab 5 More and opens the Connection Hub.
func (s *Shell) OpenConnect() {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabMore)
	snap := s.store.Snapshot()
	router := s.store.Routers[state.TabMore]
	if router.Path() == "/more/connect" {
		return
	}
	if len(snap.Hosts) == 0 && snap.ActiveHost == nil && snap.Phase != state.PhaseConnected {
		router.Replace("/more/connect")
		return
	}
	router.Push("/more/connect")
}

// OpenMoreRoute switches to Tab 5 More and navigates to a target section or sub-route.
func (s *Shell) OpenMoreRoute(target string) {
	s.stopLiveTelemetry()
	s.stopTerminalAttach()
	s.store.SetActiveTab(state.TabMore)
	if strings.HasPrefix(target, "/more/connect") {
		s.OpenConnect()
		return
	}
	if s.applySettingsDeepLink(target) {
		return
	}
	if s.store.Routers[state.TabMore].Path() != "/more" {
		s.store.Routers[state.TabMore].Replace("/more")
	}
}

func settingsRouteForSection(section int) string {
	switch section {
	case settings.SectionRules:
		return "/more/settings/rules"
	case settings.SectionProfile:
		return "/more/settings/profile"
	case settings.SectionIntegrations:
		return "/more/settings/integrations"
	case settings.SectionPreferences:
		return "/more/settings/preferences"
	default:
		return "/more"
	}
}

func (s *Shell) navigateSettingsSection(section int) {
	target := settingsRouteForSection(section)
	router := s.store.Routers[state.TabMore]
	cur := router.Path()
	if cur == target {
		return
	}
	if target == "/more" {
		if router.CanGoBack() {
			router.Back()
			if router.Path() == "/more" {
				return
			}
		}
		router.Replace("/more")
		return
	}
	if strings.HasPrefix(cur, "/more/settings/") {
		router.Replace(target)
		return
	}
	router.Push(target)
}

func (s *Shell) openWorkspaceSubRoute(target string) {
	router := s.store.Routers[state.TabLive]
	cur := router.Path()
	if cur == target {
		return
	}
	if cur != "/live/workspaces" && !strings.HasPrefix(cur, "/live/workspaces/") {
		router.Push("/live/workspaces")
	}
	if strings.HasPrefix(router.Path(), "/live/workspaces/") {
		router.Replace(target)
		return
	}
	router.Push(target)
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

func (s *Shell) applySettingsDeepLink(target string) bool {
	if s.settingsScr == nil {
		return false
	}
	low := strings.ToLower(target)
	switch {
	case strings.Contains(low, "focus=provider_key"), strings.Contains(low, "focus=search_key"),
		strings.Contains(low, "focus=connection_auth"), strings.Contains(low, "integrations"), strings.Contains(low, "connectors"):
		s.settingsScr.SelectSection(settings.SectionIntegrations)
		return true
	case strings.Contains(low, "rules"):
		s.settingsScr.SelectSection(settings.SectionRules)
		return true
	case strings.Contains(low, "profile"):
		s.settingsScr.SelectSection(settings.SectionProfile)
		return true
	case strings.Contains(low, "focus=updates"), strings.Contains(low, "focus=update"):
		s.settingsScr.FocusUpdates()
		return true
	case strings.Contains(low, "prefs"), strings.Contains(low, "preferences"), strings.Contains(low, "security"), strings.Contains(low, "update"):
		s.settingsScr.SelectSection(settings.SectionPreferences)
		return true
	default:
		return false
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
	// Sync connection & reset host-scoped screens BEFORE dispatching deep links so
	// a cross-host switch never wipes out the newly opened Approval Focus or Quick-Talk sheet.
	s.maybeSyncTabsForConnection(snap)
	s.store.DrainUI()
	snap = s.store.Snapshot()
	// Consume queued lingerx:// deep links only once unlocked so incoming
	// approval or talk links never bypass the Biometric Lock Gate.
	if !snap.BiometricLocked {
		if deferredURI := s.consumeReadyDeferredDeepLink(snap); deferredURI != "" {
			if link, err := deeplink.Parse(deferredURI); err == nil {
				s.dispatchParsedDeepLink(link)
				snap = s.store.Snapshot()
			}
		}
		if snap.PendingDeepLink != "" {
			if pendingURI := s.store.ConsumePendingDeepLink(); pendingURI != "" {
				s.HandleDeepLink(pendingURI)
				snap = s.store.Snapshot()
			}
		}
	}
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
	if !strings.HasPrefix(livePath, "/live/workspaces") && s.workspaceScr != nil {
		s.workspaceScr.ExitSubView()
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

	activeTab := snap.ActiveTab
	router := s.store.Routers[activeTab]
	unpairedOnboarding := len(snap.Hosts) == 0 && snap.ActiveHost == nil && snap.Phase != state.PhaseConnected &&
		activeTab == state.TabMore &&
		strings.HasPrefix(router.Path(), "/more/connect")

	renderMainStage := func(activeTab int, router *ui.Router) {
		// Editorial top navigation bar with live connection health beacon.
		s.viewTopBar(c, snap, activeTab, router, m)

		// Persistent minimized bar: never stack Live Voice, Briefing, and Pocket Handoff
		// banners vertically; prioritize Live Voice > Briefing > Pocket Handoff progress.
		if s.voiceScr != nil && s.voiceScr.IsMinimizedActive() {
			s.viewMinimizedVoiceBanner(c)
		} else if s.briefingScr != nil && s.briefingScr.IsMinimizedActive() {
			s.viewMinimizedBriefingBanner(c)
		} else if snap.LiveHandoff != nil && snap.LiveHandoff.Active && !unpairedOnboarding {
			s.viewLiveHandoffBanner(c, snap.LiveHandoff)
		}

		// Global Offline / Reconnecting status banner with direct one-tap Ask Offline Assistant CTA.
		if !unpairedOnboarding && snap.ActiveHost != nil && (snap.OfflineViewingCache || snap.Phase == state.PhaseReconnecting || !snap.Online) {
			s.viewOfflineBanner(c, snap)
		}

		// Non-intrusive app update bar when a newer unskipped release is available.
		inUpdatePrefs := activeTab == state.TabMore &&
			router.Path() == "/more/settings/preferences"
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
			if c.Preferences().ReduceMotion {
				router.Transition = ui.TransitionNone
			} else {
				router.Transition = ui.TransitionAuto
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

	// Unfolded foldables (iPhone Duo inner 669pt+, Galaxy Z Fold 720dp+, Pixel Fold 800dp+,
	// and landscape tablets) switch to an editorial left Navigation Rail so vertical space
	// goes directly to content and two-pane layouts. Hide empty nav chrome during unpaired onboarding.
	if m.UseNavRail && !unpairedOnboarding {
		ui.Row(c).Fill().Background(t.Background).Children(func() {
			s.viewNavRail(c, snap, activeTab, m)
			ui.Column(c).Grow(1).Basis(0).FillHeight().Children(func() {
				renderMainStage(activeTab, router)
			})
		})
		if s.voiceScr != nil {
			s.voiceScr.ViewSheet(c, snap)
		}
		if s.briefingScr != nil {
			s.briefingScr.ViewSheet(c, snap)
		}
		if s.quickTalkScr != nil {
			s.quickTalkScr.ViewSheet(c, snap)
		}
		if s.pinnedScr != nil {
			s.pinnedScr.View(c, snap)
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

		// Refined 5-destination elevated dock bar (hidden during focused first-launch unpaired onboarding).
		if !unpairedOnboarding {
			s.viewBottomBar(c, snap, activeTab, m)
		}
	})
	if s.voiceScr != nil {
		s.voiceScr.ViewSheet(c, snap)
	}
	if s.briefingScr != nil {
		s.briefingScr.ViewSheet(c, snap)
	}
	if s.quickTalkScr != nil {
		s.quickTalkScr.ViewSheet(c, snap)
	}
	if s.pinnedScr != nil {
		s.pinnedScr.View(c, snap)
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

	archivedIDs := make(map[string]bool)
	for _, rm := range snap.Rooms {
		if rm.ArchivedAt != nil {
			archivedIDs[rm.ID] = true
		}
	}
	var unreadTotal int64
	for _, rm := range snap.Rooms {
		if rm.ArchivedAt != nil || (rm.ParentRoomID != nil && archivedIDs[*rm.ParentRoomID]) {
			continue
		}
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
	liveDot := liveNeedsYou == 0 && (activeRunCount > 0 || len(snap.RunningTasks) > 0)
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
			haloBg := ex.SidebarBg
			if active {
				iconCol = ex.DockActiveText
				lblCol = ex.DockActiveText
				iconFn = item.ActiveIcon
				itemBg = ex.DockActivePill
				haloBg = ex.DockActivePill
			}

			tabBtn := ui.Column(c.Key(item.Index)).FillWidth().MinHeight(52).Padding(6, 4).Gap(3).
				Radius(16).Background(itemBg).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleTab).Label(item.Label).Checked(active)
			if tabBtn.Pressed() {
				tabBtn.Scale(0.96, 0.96)
			}
			tabBtn.Children(func() {
				renderTabIcon(c, item, iconCol, iconFn, haloBg, active)
				txt := ui.Text(c, item.Label).FontSize(10.5).TextColor(lblCol).NoWrap().MaxLines(1)
				if active {
					txt.FontWeight(700)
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

const (
	tabIconWrapWidth  float32 = 48
	tabIconWrapHeight float32 = 24
	tabIconGlyphSize  float32 = 19
)

// tabBadgeRect computes the overlay badge pill rectangle anchored outward from
// the upper-right shoulder of the centered tab icon so wide badges like "99+"
// expand rightward instead of occluding the icon center, while leaving clean
// vertical clearance inside the active tab capsule.
func tabBadgeRect(iconWrap ui.Rect, badgeTxt string) ui.Rect {
	cx := iconWrap.X + iconWrap.W/2
	bw := float32(15)
	bx := cx + 4.5
	if len(badgeTxt) >= 2 {
		bw = 19.5
		bx = cx + 4
	}
	if len(badgeTxt) >= 3 {
		bw = 23
		bx = cx + 3.5
	}
	bh := float32(15)
	by := iconWrap.Y - 1
	return ui.Rect{X: bx, Y: by, W: bw, H: bh}
}

func tabBadgeFontSize(badgeTxt string) float32 {
	if len(badgeTxt) >= 3 {
		return 8
	}
	return 8.5
}

func renderTabIcon(c *ui.Context, item navTabSpec, iconCol ui.Color, iconFn theme.IconFunc, haloSurf ui.Color, active bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	iconWrap := ui.Row(c).Size(tabIconWrapWidth, tabIconWrapHeight).Radius(12).Background(ui.Transparent).AlignItems(ui.Center).Justify(ui.Center)
	if item.Badge != "" {
		badgeTxt := item.Badge
		badgeBg := item.BadgeColor
		badgeFg := item.BadgeText
		// When the active tab already sits inside the Cobalt capsule, invert Cobalt badges to crisp white-on-Cobalt.
		if active && (badgeBg == ex.DockActivePill || badgeBg == ex.Brand || badgeBg == t.Accent) {
			badgeBg = ex.DockActiveText
			badgeFg = ex.DockActivePill
		}
		iconWrap.DrawOver(func(p *ui.Painter, r ui.Rect) {
			br := tabBadgeRect(r, badgeTxt)
			outer := ui.Rect{X: br.X - 1.5, Y: br.Y - 1.5, W: br.W + 3, H: br.H + 3}
			p.Fill(outer, haloSurf, outer.H/2)
			p.Fill(br, badgeBg, br.H/2)
			fontSize := tabBadgeFontSize(badgeTxt)
			tw, th := p.MeasureText(0, ui.Span{Text: badgeTxt, Size: fontSize})
			tx := br.X + (br.W-tw)/2
			if tx < br.X+1.5 {
				tx = br.X + 1.5
			}
			// Digits have no descender; nudge down 1pt for true optical centering.
			ty := br.Y + (br.H-th)/2 + 1
			p.Text(tx, ty, badgeTxt, fontSize, badgeFg)
		})
	} else if item.BadgeDot {
		dotCol := item.BadgeColor
		if active && (dotCol == ex.DockActivePill || dotCol == ex.Brand || dotCol == t.Accent) {
			dotCol = ex.DockActiveText
		}
		iconWrap.DrawOver(func(p *ui.Painter, r ui.Rect) {
			const dotSize = float32(7)
			cx := r.X + r.W/2
			dx := cx + 6
			dy := r.Y
			p.Fill(ui.Rect{X: dx - 1.5, Y: dy - 1.5, W: dotSize + 3, H: dotSize + 3}, haloSurf, (dotSize+3)/2)
			p.Fill(ui.Rect{X: dx, Y: dy, W: dotSize, H: dotSize}, dotCol, dotSize/2)
		})
	}
	iconWrap.Children(func() {
		theme.IconBox(c, tabIconGlyphSize, iconCol, iconFn)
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

	outerTop := float32(4)
	outerBottom := 8 + safeBottom
	outerSide := float32(14)
	btnMinH := float32(48)
	if m.Width > 0 && m.Width < 360 {
		outerSide = 10
	}
	if m.ShortHeight {
		// Compact vertical chrome on short displays such as iPhone Duo cover (466x678).
		outerTop = 2
		outerBottom = 5 + safeBottom
		btnMinH = 44
	}

	// Signature V3 Swiss Ceramic detached floating pill navigation dock hovering above the safe edge.
	tray := ui.Row(c).Background(t.Background).
		Padding(outerTop, outerSide+m.SafeRight, outerBottom, outerSide+m.SafeLeft).
		Margin(0, -m.SafeRight, -safeBottom, -m.SafeLeft).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleTabList).Label(i18n.T("nav.navigation"))
	if (m.SafeLeft > 0 || m.SafeRight > 0) && m.Width > 0 {
		tray.Width(m.Width)
	} else {
		tray.FillWidth()
	}

	tray.Children(func() {
		dock := ui.Row(c).FillWidth().Background(ex.DockBg).
			Radius(29).Padding(5, 6).Gap(2).Shrink(0).
			Border(1, ex.DockBorder).Shadow(0, 6, 20, 0, ex.DockShadow)
		if t.Dark {
			dock.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
		}
		dock.Children(func() {
			for _, item := range tabs {
				item := item
				active := item.Index == activeTab
				iconCol := ex.TextSubtle
				lblCol := ex.TextSubtle
				iconFn := item.Icon
				itemBg := ui.Transparent
				haloSurf := ex.DockBg
				if active {
					iconCol = ex.DockActiveText
					lblCol = ex.DockActiveText
					iconFn = item.ActiveIcon
					itemBg = ex.DockActivePill
					haloSurf = ex.DockActivePill
				}

				tabBtn := ui.Column(c.Key(item.Index)).Grow(1).Basis(0).MinHeight(btnMinH).
					Padding(5, 2, 5, 2).Gap(2.5).
					Radius(24).Background(itemBg).AlignItems(ui.Center).Justify(ui.Center).
					Role(ui.RoleTab).Label(item.Label).Checked(active)
				if tabBtn.Pressed() {
					tabBtn.Scale(0.96, 0.96)
				}
				tabBtn.Children(func() {
					renderTabIcon(c, item, iconCol, iconFn, haloSurf, active)
					txt := ui.Text(c, item.Label).FontSize(10).TextColor(lblCol).NoWrap().MaxLines(1)
					if active {
						txt.FontWeight(700)
					} else {
						txt.FontWeight(500)
					}
				})
				if tabBtn.Clicked() {
					s.activateNavTab(snap, item.Index, active)
				}
			}
		})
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
		ui.Row(c).FillWidth().MinHeight(minH).Padding(4, 16, 6, 8).Gap(4).Background(t.Background).
			AlignItems(ui.Center).BorderWidth(0, 0, 0.5, 0).BorderColor(ex.Divider).Shrink(0).Children(func() {
			if components.TopBarIconButton(c, i18n.T("nav.back"), theme.IconBack, t.Text).Clicked() {
				router.Back()
			}
			ui.Text(c, title).FontSize(17).FontWeight(600).LetterSpacing(-0.25).TextColor(t.Text).
				Grow(1).Basis(0).MaxLines(1)
			if tab == state.TabRooms && isTopLevelRoomPath(router.Path()) && router.Path() != "/rooms" && s.roomsCtl != nil {
				roomID := strings.TrimPrefix(router.Path(), "/rooms/")
				searchCol := t.Text
				if s.roomsCtl.IsChatSearchOpen(roomID) {
					searchCol = ex.BrandText
				}
				if components.TopBarIconButton(c, i18n.T("chat.search_a11y"), theme.IconSearch, searchCol).Clicked() {
					components.HapticLight()
					s.roomsCtl.ToggleChatSearch(roomID)
				}
				if components.TopBarIconButton(c, i18n.T("rooms.title.inspector"), theme.IconInfo, t.Text).Clicked() {
					components.HapticLight()
					s.roomsCtl.OpenInspector(roomID, snap)
				}
			}
			components.ConnectionHealthChip(c, hostName, connected, tlsPinned, plainHTTP, snap.RTTMs, s.OpenHostSwitcher)
		})
		return
	}

	// Seamless Swiss modernist root-tab header blending directly into the porcelain/obsidian canvas.
	minH := float32(52)
	padTop := float32(8)
	padBottom := float32(4)
	titleSize := float32(24)
	if m.ShortHeight {
		minH = 44
		padTop = 3
		padBottom = 2
		titleSize = 20
	}
	padRight := float32(16)
	padLeft := float32(18)
	barGap := float32(8)
	compactLiveChip := false
	dotOnlyLiveChip := false
	if tab == state.TabLive && m.Width > 0 && m.Width <= 414 {
		padRight = 10
		padLeft = 14
		barGap = 2
		compactLiveChip = true
		if titleSize > 20 {
			titleSize = 20
		}
		if m.Width < 360 {
			padRight = 8
			padLeft = 10
			barGap = 0
			dotOnlyLiveChip = true
			if titleSize > 18 {
				titleSize = 18
			}
		}
	}
	bar := ui.Row(c).FillWidth().MinHeight(minH).Padding(padTop, padRight, padBottom, padLeft).Gap(barGap).Background(t.Background).
		AlignItems(ui.Center).Justify(ui.SpaceBetween).Shrink(0)
	bar.Children(func() {
		ui.Text(c, title).FontSize(titleSize).FontWeight(700).LetterSpacing(-0.55).TextColor(t.Text).
			Grow(1).Basis(0).MaxLines(1)
		if tab == state.TabLive && s.briefingScr != nil {
			briefBtn := components.TopBarIconButton(c, i18n.T("briefing.nav_a11y"), theme.IconHeadphones, t.Text)
			if s.briefingScr.IsPlaying() {
				dotCol := ex.Brand
				surf := t.Background
				briefBtn.DrawOver(func(p *ui.Painter, r ui.Rect) {
					dx := r.X + r.W - 10
					dy := r.Y + 6
					p.Fill(ui.Rect{X: dx - 1.5, Y: dy - 1.5, W: 10, H: 10}, surf, 5)
					p.Fill(ui.Rect{X: dx, Y: dy, W: 7, H: 7}, dotCol, 3.5)
				})
			}
			if briefBtn.Clicked() {
				components.HapticLight()
				s.OpenBriefing()
			}
		}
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
		if compactLiveChip {
			components.ConnectionHealthChipCompact(c, hostName, connected, tlsPinned, plainHTTP, snap.RTTMs, s.OpenHostSwitcher, dotOnlyLiveChip)
		} else {
			components.ConnectionHealthChip(c, hostName, connected, tlsPinned, plainHTTP, snap.RTTMs, s.OpenHostSwitcher)
		}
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
		if path == "/live/workspaces/file" && s.workspaceScr != nil {
			return s.workspaceScr.FileTitle()
		}
		if path == "/live/workspaces/diff" && s.workspaceScr != nil {
			return s.workspaceScr.DiffTitle()
		}
		if path == "/live/workspaces" {
			return i18n.T("ws.title")
		}
	}
	if tab == state.TabMore {
		switch path {
		case "/more/settings/rules":
			return i18n.T("settings.nav.rules_title")
		case "/more/settings/profile":
			return i18n.T("settings.nav.profile_title")
		case "/more/settings/integrations":
			return i18n.T("settings.nav.connectors_title")
		case "/more/settings/preferences":
			return i18n.T("settings.nav.prefs_title")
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
	if r.Match("/live/workspaces/file") {
		if s.workspaceScr != nil {
			r.Title(s.workspaceScr.FileTitle())
			s.workspaceScr.ViewFileRoute(c, active)
		}
		return
	}
	if r.Match("/live/workspaces/diff") {
		if s.workspaceScr != nil {
			r.Title(s.workspaceScr.DiffTitle())
			s.workspaceScr.ViewDiffRoute(c, active)
		}
		return
	}
	if r.Match("/live/workspaces") {
		r.Title(i18n.T("ws.title"))
		if s.workspaceScr != nil {
			s.workspaceScr.ViewOverview(c, active)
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
	if s.settingsScr != nil {
		curPath := s.store.Routers[state.TabMore].Path()
		active := curPath == r.Path()
		switch {
		case r.Match("/more/settings/rules"):
			r.Title(i18n.T("settings.nav.rules_title"))
			s.settingsScr.ViewRoutedSection(c, settings.SectionRules, active)
			return
		case r.Match("/more/settings/profile"):
			r.Title(i18n.T("settings.nav.profile_title"))
			s.settingsScr.ViewRoutedSection(c, settings.SectionProfile, active)
			return
		case r.Match("/more/settings/integrations"):
			r.Title(i18n.T("settings.nav.connectors_title"))
			s.settingsScr.ViewRoutedSection(c, settings.SectionIntegrations, active)
			return
		case r.Match("/more/settings/preferences"):
			r.Title(i18n.T("settings.nav.prefs_title"))
			s.settingsScr.ViewRoutedSection(c, settings.SectionPreferences, active)
			return
		}
		r.Title(i18n.T("tab.more"))
		s.settingsScr.ViewRoutedSection(c, settings.SectionOverview, active)
		return
	}
	r.Title(i18n.T("tab.more"))
}

func (s *Shell) viewMinimizedVoiceBanner(c *ui.Context) {
	t := c.Theme()
	ex := theme.Extra(t)
	roomName := s.voiceScr.ActiveRoomName()
	bannerText := i18n.Tf("voice.minimized_banner", map[string]any{"room": roomName})

	ui.Box(c).FillWidth().Padding(4, 14, 4, 14).Shrink(0).Children(func() {
		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).Padding(4, 6, 4, 12).Gap(8).
			Radius(16).Background(ex.OKTint).Border(0.75, t.Success.Alpha(0.38)).
			AlignItems(ui.Center).Children(func() {
			retBtn := ui.Row(c.Key("voice_minimized_return")).Grow(1).Basis(0).MinHeight(theme.TouchTarget).
				AlignItems(ui.Center).Gap(8).Role(ui.RoleButton).Label(bannerText)
			retBtn.Children(func() {
				ui.Box(c).Size(8, 8).Radius(4).Background(t.Success).Shrink(0)
				theme.IconBox(c, 15, t.Success, theme.IconMic)
				ui.Text(c, bannerText).FontSize(12.5).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
			})
			if retBtn.Clicked() {
				components.HapticLight()
				s.voiceScr.Reopen()
			}

			endBtn := ui.Row(c.Key("voice_minimized_end")).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(i18n.T("voice.btn.disconnect"))
			endBtn.Children(func() {
				ui.Row(c).Height(30).Padding(0, 12).Radius(999).Background(t.Danger).
					AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(c, i18n.T("voice.btn.end_short")).FontSize(12).FontWeight(600).TextColor(ex.OnDanger).NoWrap()
				})
			})
			if endBtn.Clicked() {
				components.HapticWarning()
				s.voiceScr.EndCall()
			}
		})
	})
}

func (s *Shell) viewMinimizedBriefingBanner(c *ui.Context) {
	t := c.Theme()
	ex := theme.Extra(t)
	title := s.briefingScr.ActiveTitle()
	chapter := s.briefingScr.ActiveChapterTitle()
	playing := s.briefingScr.IsPlaying()

	reopenA11y := i18n.Tf("briefing.mini_bar_a11y", map[string]any{"title": title})
	toggleA11y := i18n.T("briefing.btn.play")
	toggleIcon := theme.IconPlay
	dotCol := t.TextMuted
	if playing {
		toggleA11y = i18n.T("briefing.btn.pause")
		toggleIcon = theme.IconPause
		dotCol = ex.Brand
	}

	ui.Box(c).FillWidth().Padding(4, 14, 4, 14).Shrink(0).Children(func() {
		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).Padding(4, 6, 4, 12).Gap(6).
			Radius(16).Background(ex.BrandTint).Border(0.75, ex.Brand.Alpha(0.30)).
			AlignItems(ui.Center).Children(func() {
			reopenBtn := ui.Row(c.Key("briefing_mini_reopen")).Grow(1).Basis(0).MinHeight(theme.TouchTarget).
				AlignItems(ui.Center).Gap(8).Role(ui.RoleButton).Label(reopenA11y)
			reopenBtn.Children(func() {
				ui.Box(c).Size(7, 7).Radius(3.5).Background(dotCol).Shrink(0)
				theme.IconBox(c, 16, ex.BrandText, theme.IconHeadphones)
				ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
					ui.Text(c, title).FontSize(12.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
					ui.Text(c, chapter).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
				})
			})
			if reopenBtn.Clicked() {
				components.HapticLight()
				s.briefingScr.Reopen()
			}

			toggleBtn := ui.Row(c.Key("briefing_mini_toggle")).Size(theme.TouchTarget, theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(toggleA11y)
			toggleBtn.Children(func() {
				ui.Row(c).Size(34, 34).Radius(17).Background(t.Accent).
					AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					theme.IconBox(c, 14, t.AccentText, toggleIcon)
				})
			})
			if toggleBtn.Clicked() {
				components.HapticLight()
				s.briefingScr.TogglePlayPause()
			}

			closeBtn := components.CompactIconButton(c, i18n.T("briefing.btn.close_mini"), theme.IconClose, false)
			if closeBtn.Clicked() {
				components.HapticLight()
				s.briefingScr.StopMiniBar()
			}
		})
	})
}

func (s *Shell) viewLiveHandoffBanner(c *ui.Context, handoff *pushbridge.LiveHandoffState) {
	if handoff == nil || !handoff.Active {
		return
	}
	t := c.Theme()
	ex := theme.Extra(t)
	pl := handoff.Payload

	agent := strings.TrimSpace(pl.PrimaryAgentLabel)
	if agent == "" {
		agent = "LingerX"
	}
	var primaryLine string
	if pl.ProgressTotal > 0 {
		primaryLine = i18n.Tf("handoff.banner.active_summary", map[string]any{
			"agent":   agent,
			"current": pl.ProgressCurrent,
			"total":   pl.ProgressTotal,
		})
	} else {
		primaryLine = i18n.Tf("handoff.banner.active_simple", map[string]any{
			"agent": agent,
		})
	}

	bg := ex.BrandTint
	borderCol := ex.Brand.Alpha(0.30)
	dotCol := ex.Brand
	switch pl.RiskTier {
	case "high":
		bg = ex.DangerTint
		borderCol = t.Danger.Alpha(0.35)
		dotCol = t.Danger
	case "medium":
		bg = ex.WarnTint
		borderCol = t.Warning.Alpha(0.35)
		dotCol = t.Warning
	case "low":
		bg = ex.OKTint
		borderCol = t.Success.Alpha(0.35)
		dotCol = t.Success
	}

	openA11y := i18n.Tf("handoff.banner.open_a11y", map[string]any{"title": primaryLine})
	ui.Box(c).FillWidth().Padding(4, 14, 4, 14).Shrink(0).Children(func() {
		ui.Row(c.Key("pocket_handoff_banner")).FillWidth().MinHeight(theme.TouchTarget).
			Padding(4, 6, 4, 12).Gap(8).Radius(16).
			Background(bg).Border(0.75, borderCol).AlignItems(ui.Center).Children(func() {
			openBtn := ui.Row(c.Key("pocket_handoff_banner_open")).Grow(1).Basis(0).
				MinHeight(theme.TouchTarget).AlignItems(ui.Center).Gap(8).
				Role(ui.RoleButton).Label(openA11y)
			openBtn.Children(func() {
				ui.Box(c).Size(8, 8).Radius(4).Background(dotCol).Shrink(0)
				ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
					ui.Text(c, primaryLine).FontSize(12.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
					if pl.NeedsYouCount > 0 {
						ui.Text(c, i18n.Tf("handoff.banner.needs_you_badge", map[string]any{"count": pl.NeedsYouCount})).
							FontSize(11).TextColor(t.TextMuted).MaxLines(1)
					}
				})
				ui.Text(c, i18n.T("handoff.banner.open_btn")).FontSize(12).FontWeight(600).TextColor(ex.BrandText).Shrink(0)
			})
			if openBtn.Clicked() {
				components.HapticLight()
				target := strings.TrimSpace(handoff.DeepLinkURI)
				if target == "" {
					target = pl.DeepLinkURI()
				}
				s.HandleDeepLink(target)
			}

			dismissBtn := components.CompactIconButton(c, i18n.T("handoff.banner.dismiss_a11y"), theme.IconClose, false)
			if dismissBtn.Clicked() {
				components.HapticLight()
				s.store.ClearLiveHandoff(pl.HostID)
			}
		})
	})
}

func (s *Shell) viewOfflineBanner(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	msg := i18n.T("rooms.offline_banner")
	if !snap.OfflineViewingCache && snap.Phase == state.PhaseReconnecting {
		msg = i18n.T("shell.offline_reconnecting")
	}
	canAssist := s.store.EdgeModel() != nil && !snap.Prefs.EdgeAI.EmergencyAssistDisabled

	ui.Box(c).FillWidth().Padding(4, 14, 4, 14).Shrink(0).Children(func() {
		ui.Column(c).FillWidth().Padding(10, 12).Gap(8).Radius(14).
			Background(ex.WarnTint).Border(0.75, t.Warning.Alpha(0.34)).Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Box(c).Size(7, 7).Radius(3.5).Background(t.Warning).Shrink(0)
				ui.Text(c, msg).FontSize(12.5).FontWeight(500).LineHeight(1.35).TextColor(t.Text).Grow(1).Basis(0)
			})
			ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Gap(8).Children(func() {
				if canAssist {
					assistBtn := components.CompactPrimaryButton(c, i18n.T("edge.assist.offline_cta_btn"), theme.IconSparkle, false)
					if assistBtn.Clicked() {
						components.HapticLight()
						s.OpenEdgeAssistant()
					}
				}
				recBtn := components.CompactSecondaryButton(c, i18n.T("rooms.reconnect"), theme.IconRefresh, false)
				if recBtn.Clicked() {
					components.HapticLight()
					go func() { _ = s.store.ReconnectActiveHost(s.shellCtx) }()
				}
			})
		})
	})
}

func (s *Shell) viewBiometricLockGate(c *ui.Context, m layout.Metrics) {
	t := c.Theme()
	s.mu.Lock()
	unlockErr := s.unlockError
	unlocking := s.unlocking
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
			s.mu.Unlock()
			s.store.SetBiometricLocked(false)
			return
		case errors.Is(err, errors.ErrUnsupported):
			// Fail closed: never offer a zero-auth bypass when device auth is unavailable.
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
