// Package live implements Tab 2: Live Ops (Active Runs across rooms, Pending
// Approvals Inbox with all 12 Decision Cards, Agents & Skills Manager, and
// Compute / Local Computers / Local Models / BYOK control center).
package live

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/egoist/mygo/ui/netimage"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Segment indices for Tab 2 Live Ops.
const (
	SegmentRuns      = 0
	SegmentApprovals = 1
	SegmentInbox     = SegmentApprovals
	SegmentAgents    = 2
	SegmentCompute   = 3
)

// InboxFilter indices for the unified Needs You / Waiting / Running / Snoozed inbox.
const (
	InboxFilterNeedsYou = 0
	InboxFilterWaiting  = 1
	InboxFilterRunning  = 2
	InboxFilterSnoozed  = 3
)

// NavigationHooks connects Tab 2 Live actions cleanly to Rooms, Terminals, Workspaces, Briefing, and Settings.
type NavigationHooks struct {
	OnOpenConnect             func()
	OnOpenRoom                func(roomID string)
	OnWatchRun                func(roomID, runID string)
	OnOpenSettingsKey         func(kind, key string)
	OnOpenTerminals           func(computerID string)
	OnOpenWorkspaces          func(preferredCwd string)
	OnOpenBriefing            func()
	OnAuthenticate            func(ctx context.Context, reason string) error
	Now                       func() time.Time
	ShowToast                 func(msg string)
	ShellHandlesOfflineBanner bool
}

// Controller manages Tab 2 Live Ops state, sheets, busy locks, and sub-segments.
type Controller struct {
	store *state.AppStore
	nav   NavigationHooks

	mu             sync.Mutex
	lastClient     *api.Client
	segment        int
	refresh        ui.RefreshState
	decisionStates map[string]*components.DecisionCardState
	swipeStates    map[string]*mobile.SwipeState
	inlineNotice   string

	// Zoom lightbox for decision screenshots
	zoomOpen  bool
	zoomURL   string
	zoomTitle string
	zoomState mobile.ZoomState

	// Agents & Skills sheets
	selectedAgent   *api.TenantAgent
	agentSheetOpen  bool
	agentEditName   string
	agentEditDesc   string
	agentEditInstr  string
	agentEditModel  string
	agentBindings   []api.AgentSkillBinding
	agentBusy       bool
	agentError      string
	deleteAgentOpen bool
	createAgentOpen bool
	newAgentName    string
	newAgentDesc    string
	newAgentInstr   string
	newAgentModel   string
	pkgTrial        packageTrialState

	// Confirmation ActionSheets for destructive/disruptive Live Ops actions
	stopRunConfirmOpen    bool
	stopRunTarget         api.RoomRunStatus
	stopRunRoomName       string
	stopBgTaskConfirmOpen bool
	stopBgTaskTarget      api.TenantRunningTask
	stopBgTaskRoomName    string
	makeRoomConfirmOpen   bool
	makeRoomComputerID    string
	makeRoomModelID       string
	makeRoomModelName     string
	makeRoomUnloadIDs     []string
	makeRoomUnloadNames   []string
	forceLoadConfirmOpen  bool
	forceLoadComputerID   string
	forceLoadModelID      string
	forceLoadModelName    string
	forceLoadShortfall    int64

	// Compute / Local Models / Permissions / Browser / BYOK state
	selectedComputerID string
	modelBusy          map[string]string // modelID -> action in flight
	removeModelOpen    bool
	removeModelID      string
	removeModelName    string
	recheckBusy        bool
	permSheetOpen      bool
	permStatus         *api.ComputerPermissionStatus
	permAppGrants      []api.LocalComputerAppGrant
	permAppGrantBusy   string
	browserSheetOpen   bool
	browserStatus      *api.BrowserConnectionStatus
	browserProfile     string
	browserToken       string
	browserBusy        bool
	browserErr         string
	browserNotice      string
	scanResult         string

	// Model Source & BYOK form state
	subRuntime      string
	modelSourceBusy bool
	modelSourceErr  string
	byokSheetOpen   bool
	byokMode        string
	byokRuntime     string
	byokBaseURL     string
	byokPath        string
	byokEndpoint    string
	byokProtocol    string
	byokModelID     string
	byokAPIKey      string
	byokBusy        bool
	byokTestMsg     string
	byokModels      []api.ByokModel

	// Active Runs filter & search state (UI thread)
	runFilter int // 0: All, 1: Active, 2: Completed, 3: Aborted
	runSearch string

	// Unified Needs You / Waiting / Running / Snoozed inbox state.
	inboxFilter     int
	inboxBusyKeys   map[string]bool
	termReplyDrafts map[string]*string

	// Live System Telemetry SSE sheet state
	telemetrySheetOpen bool
	telemetryLive      bool
	telemetryLoading   bool
	telemetryErr       string
	telemetryView      *api.SystemTelemetryView
	telemetryHealth    *api.CompanionHealth
	telemetryGen       uint64
	telemetryCancel    context.CancelFunc

	// Local Speech Control sheet state
	speechSheetOpen     bool
	speechLoading       bool
	speechBusyKey       string
	speechErr           string
	speechNotice        string
	speechView          *api.LocalSpeechView
	speechGen           uint64
	speechRemoveConfirm bool
	speechRemoveID      string
	speechRemoveName    string

	// Background lifecycle management for async tasks (Approval Focus, etc.)
	bgCtx    context.Context
	bgCancel context.CancelFunc
	bgWG     sync.WaitGroup
	closed   bool

	// Deep-linked Pocket Handoff Approval Focus sheet & High-Risk Biometric Guard state
	approvalFocusOpen        bool
	approvalFocusWasOpen     bool
	approvalFocusSheetOpen   bool // UI-thread-only pointer for mobile.Sheet identity
	focusHighRiskConfirmOpen bool // UI-thread-only pointer for 2-step ActionSheet when biometrics unsupported
	focusDecisionID          string
	focusRoomID              string
	focusRefreshGen          uint64
	focusRefreshActiveGen    uint64
	focusRefreshTried        bool
	focusTriageKey           string
	focusTriageEnrichKey     string
	focusTriage              *edgemodel.DecisionTriageResult
	focusTriageCancel        context.CancelFunc
	focusDetailsInspected    bool
	focusRationaleExpanded   bool
	focusExpireTimer         *time.Timer
	focusExpireTarget        time.Time
	focusExpireScheduledAt   time.Time
	focusAuthBusy            bool
	focusBusyAction          string
	focusErr                 string
	focusHighRiskTarget      state.PendingDecisionItem

	// #03 2.0 Live Studio 2.5D Miniature Theater & 30fps 10s Overnight Timelapse state
	studioExpanded               bool
	studioUserToggled            bool
	studioSheetOpen              bool // UI-thread-only pointer for mobile.Sheet identity
	studioSheetOpenReq           bool
	studioAnimOrigin             time.Time
	studioFixedTime              time.Time
	studioDoneSince              map[string]time.Time
	studioInlineHits             []studioHitRect
	studioSheetHits              []studioHitRect
	studioLaneMode               StudioLaneMode
	studioSpotlightActorID       string
	studioSelectedLaneKey        string
	studioInlineLaneHits         []studioLaneHit
	studioSheetLaneHits          []studioLaneHit
	timelapseSheetOpen           bool // UI-thread-only pointer for mobile.Sheet identity
	timelapseSheetOpenReq        bool
	timelapseUnredactConfirmOpen bool // UI-thread-only pointer for confirmation ActionSheet
	timelapsePlaying             bool
	timelapseProgress            float32
	timelapseLastTick            time.Time
	timelapseFixedSet            bool
	timelapseFixedProgress       float32
	timelapseUnredacted          bool
	timelapseAspect              string
}

func (ctl *Controller) launchBg(fn func(ctx context.Context)) {
	ctl.mu.Lock()
	if ctl.closed {
		ctl.mu.Unlock()
		return
	}
	parent := ctl.bgCtx
	if parent == nil {
		parent = context.Background()
	}
	ctl.bgWG.Add(1)
	ctl.mu.Unlock()
	go func() {
		defer ctl.bgWG.Done()
		fn(parent)
	}()
}

func (ctl *Controller) isFocusRefreshingLocked() bool {
	return ctl.focusRefreshActiveGen != 0 && ctl.focusRefreshActiveGen == ctl.focusRefreshGen
}

// Close releases active background telemetry streams and cancels/waits for async tasks.
func (ctl *Controller) Close() {
	ctl.mu.Lock()
	ctl.closed = true
	cancel := ctl.bgCancel
	focusTimer := ctl.focusExpireTimer
	ctl.focusExpireTimer = nil
	ctl.focusExpireTarget = time.Time{}
	ctl.focusExpireScheduledAt = time.Time{}
	states := make([]*components.DecisionCardState, 0, len(ctl.decisionStates))
	for _, st := range ctl.decisionStates {
		states = append(states, st)
	}
	ctl.decisionStates = map[string]*components.DecisionCardState{}
	ctl.pkgTrial.resetLocked()
	ctl.pkgTrial.openReq = false
	ctl.pkgTrial.open = false
	ctl.mu.Unlock()
	if focusTimer != nil {
		focusTimer.Stop()
	}
	for _, st := range states {
		st.StopTimers()
	}
	if cancel != nil {
		cancel()
	}
	ctl.stopTelemetryStream()
	ctl.bgWG.Wait()
}

// StopTelemetry cancels any active live system telemetry SSE stream and clears live state.
func (ctl *Controller) StopTelemetry() {
	ctl.stopTelemetryStream()
}

// ResetForHostChange stops active telemetry streams and clears host-bound sheet
// state so data from a previous host never leaks into the next host's UI.
func (ctl *Controller) ResetForHostChange() {
	ctl.stopTelemetryStream()
	ctl.mu.Lock()
	ctl.lastClient = ctl.store.Client()
	ctl.selectedComputerID = ""
	ctl.telemetryLive = false
	ctl.telemetryLoading = false
	ctl.telemetryErr = ""
	ctl.telemetryView = nil
	ctl.telemetryHealth = nil
	ctl.speechGen++
	ctl.speechLoading = false
	ctl.speechBusyKey = ""
	ctl.speechErr = ""
	ctl.speechNotice = ""
	ctl.speechView = nil
	ctl.speechRemoveID = ""
	ctl.speechRemoveName = ""
	ctl.permStatus = nil
	ctl.permAppGrants = nil
	ctl.browserStatus = nil
	ctl.browserErr = ""
	ctl.browserNotice = ""
	ctl.inboxBusyKeys = map[string]bool{}
	ctl.termReplyDrafts = map[string]*string{}
	ctl.stopBgTaskTarget = api.TenantRunningTask{}
	ctl.stopBgTaskRoomName = ""
	ctl.approvalFocusOpen = false
	ctl.approvalFocusWasOpen = false
	ctl.focusDecisionID = ""
	ctl.focusRoomID = ""
	ctl.focusRefreshGen++
	ctl.focusRefreshActiveGen = 0
	ctl.focusRefreshTried = false
	ctl.focusTriageKey = ""
	ctl.focusTriageEnrichKey = ""
	ctl.focusTriage = nil
	triageCancel := ctl.focusTriageCancel
	ctl.focusTriageCancel = nil
	ctl.focusDetailsInspected = false
	ctl.focusRationaleExpanded = false
	focusTimer := ctl.focusExpireTimer
	ctl.focusExpireTimer = nil
	ctl.focusExpireTarget = time.Time{}
	ctl.focusExpireScheduledAt = time.Time{}
	states := make([]*components.DecisionCardState, 0, len(ctl.decisionStates))
	for _, st := range ctl.decisionStates {
		states = append(states, st)
	}
	ctl.decisionStates = map[string]*components.DecisionCardState{}
	ctl.focusAuthBusy = false
	ctl.focusBusyAction = ""
	ctl.focusErr = ""
	ctl.studioExpanded = false
	ctl.studioUserToggled = false
	ctl.studioSheetOpenReq = false
	ctl.studioDoneSince = map[string]time.Time{}
	ctl.studioInlineHits = nil
	ctl.studioSheetHits = nil
	ctl.studioLaneMode = StudioLaneModeSmartActive
	ctl.studioSpotlightActorID = ""
	ctl.studioSelectedLaneKey = ""
	ctl.studioInlineLaneHits = nil
	ctl.studioSheetLaneHits = nil
	ctl.timelapseSheetOpenReq = false
	ctl.timelapsePlaying = false
	ctl.timelapseProgress = 0
	ctl.timelapseLastTick = time.Time{}
	ctl.timelapseUnredacted = false
	ctl.timelapseAspect = "16:9"
	ctl.pkgTrial.resetLocked()
	ctl.pkgTrial.openReq = false
	ctl.pkgTrial.open = false
	ctl.mu.Unlock()
	if focusTimer != nil {
		focusTimer.Stop()
	}
	for _, st := range states {
		st.StopTimers()
	}
	if triageCancel != nil {
		triageCancel()
	}
	ctl.store.EnqueueUI(func() {
		ctl.telemetrySheetOpen = false
		ctl.speechSheetOpen = false
		ctl.speechRemoveConfirm = false
		ctl.permSheetOpen = false
		ctl.browserSheetOpen = false
		ctl.stopBgTaskConfirmOpen = false
		ctl.approvalFocusSheetOpen = false
		ctl.focusHighRiskConfirmOpen = false
		ctl.studioSheetOpen = false
		ctl.timelapseSheetOpen = false
		ctl.timelapseUnredactConfirmOpen = false
		ctl.pkgTrial.open = false
	})
}

func (ctl *Controller) syncClientChanged(cl *api.Client) bool {
	ctl.mu.Lock()
	if ctl.lastClient == cl {
		ctl.mu.Unlock()
		return false
	}
	hadPrev := ctl.lastClient != nil
	ctl.lastClient = cl
	if !hadPrev {
		ctl.mu.Unlock()
		return false
	}
	cancel := ctl.telemetryCancel
	ctl.telemetryCancel = nil
	ctl.telemetryGen++
	ctl.telemetryLive = false
	ctl.telemetryLoading = false
	ctl.telemetryErr = ""
	ctl.telemetryView = nil
	ctl.telemetryHealth = nil
	ctl.selectedComputerID = ""
	ctl.speechGen++
	ctl.speechLoading = false
	ctl.speechBusyKey = ""
	ctl.speechErr = ""
	ctl.speechNotice = ""
	ctl.speechView = nil
	ctl.speechRemoveID = ""
	ctl.speechRemoveName = ""
	ctl.permStatus = nil
	ctl.permAppGrants = nil
	ctl.browserStatus = nil
	ctl.browserErr = ""
	ctl.browserNotice = ""
	ctl.inboxBusyKeys = map[string]bool{}
	ctl.termReplyDrafts = map[string]*string{}
	ctl.stopBgTaskTarget = api.TenantRunningTask{}
	ctl.stopBgTaskRoomName = ""
	ctl.approvalFocusOpen = false
	ctl.approvalFocusWasOpen = false
	ctl.focusDecisionID = ""
	ctl.focusRoomID = ""
	ctl.focusRefreshGen++
	ctl.focusRefreshActiveGen = 0
	ctl.focusRefreshTried = false
	ctl.focusTriageKey = ""
	ctl.focusTriageEnrichKey = ""
	ctl.focusTriage = nil
	triageCancel := ctl.focusTriageCancel
	ctl.focusTriageCancel = nil
	ctl.focusDetailsInspected = false
	ctl.focusRationaleExpanded = false
	focusTimer := ctl.focusExpireTimer
	ctl.focusExpireTimer = nil
	ctl.focusExpireTarget = time.Time{}
	ctl.focusExpireScheduledAt = time.Time{}
	states := make([]*components.DecisionCardState, 0, len(ctl.decisionStates))
	for _, st := range ctl.decisionStates {
		states = append(states, st)
	}
	ctl.decisionStates = map[string]*components.DecisionCardState{}
	ctl.focusAuthBusy = false
	ctl.focusBusyAction = ""
	ctl.focusErr = ""
	ctl.studioExpanded = false
	ctl.studioUserToggled = false
	ctl.studioSheetOpenReq = false
	ctl.studioDoneSince = map[string]time.Time{}
	ctl.studioInlineHits = nil
	ctl.studioSheetHits = nil
	ctl.studioLaneMode = StudioLaneModeSmartActive
	ctl.studioSpotlightActorID = ""
	ctl.studioSelectedLaneKey = ""
	ctl.studioInlineLaneHits = nil
	ctl.studioSheetLaneHits = nil
	ctl.timelapseSheetOpenReq = false
	ctl.timelapsePlaying = false
	ctl.timelapseProgress = 0
	ctl.timelapseLastTick = time.Time{}
	ctl.timelapseUnredacted = false
	ctl.timelapseAspect = "16:9"
	ctl.pkgTrial.resetLocked()
	ctl.pkgTrial.openReq = false
	ctl.pkgTrial.open = false
	ctl.mu.Unlock()
	if focusTimer != nil {
		focusTimer.Stop()
	}
	for _, st := range states {
		st.StopTimers()
	}
	if cancel != nil {
		cancel()
	}
	if triageCancel != nil {
		triageCancel()
	}
	return true
}

// NewController constructs a Tab 2 Live Ops controller.
func NewController(store *state.AppStore, nav NavigationHooks) *Controller {
	bgCtx, bgCancel := context.WithCancel(context.Background())
	return &Controller{
		store:           store,
		nav:             nav,
		bgCtx:           bgCtx,
		bgCancel:        bgCancel,
		decisionStates:  map[string]*components.DecisionCardState{},
		swipeStates:     map[string]*mobile.SwipeState{},
		modelBusy:       map[string]string{},
		inboxBusyKeys:   map[string]bool{},
		termReplyDrafts: map[string]*string{},
		studioDoneSince: map[string]time.Time{},
		timelapseAspect: "16:9",
		byokMode:        "local",
		byokRuntime:     "pi",
		byokProtocol:    "openai-chat",
		byokPath:        "/v1",
		byokEndpoint:    "/chat/completions",
	}
}

// SelectSegment switches between Runs (0), Approvals/Inbox (1), Agents (2), and Compute (3).
func (ctl *Controller) SelectSegment(idx int) {
	if idx >= SegmentRuns && idx <= SegmentCompute {
		ctl.mu.Lock()
		ctl.segment = idx
		ctl.mu.Unlock()
	}
}

// SelectInboxFilter switches between Needs You (0), Waiting (1), Running (2), and Snoozed (3).
func (ctl *Controller) SelectInboxFilter(idx int) {
	if idx >= InboxFilterNeedsYou && idx <= InboxFilterSnoozed {
		ctl.mu.Lock()
		ctl.inboxFilter = idx
		ctl.mu.Unlock()
	}
}

// OpenComputeSection jumps directly to Compute (and optionally opens permissions or browser sheet).
func (ctl *Controller) OpenComputeSection(computerID, section string) {
	ctl.mu.Lock()
	ctl.segment = SegmentCompute
	if computerID != "" {
		ctl.selectedComputerID = computerID
	}
	ctl.mu.Unlock()
	switch section {
	case "permissions":
		ctl.openPermissionsSheet(computerID)
	case "browser":
		ctl.openBrowserSheet(computerID)
	case "telemetry":
		ctl.openTelemetrySheet(computerID)
	case "speech":
		ctl.openSpeechSheet(computerID)
	}
}

// Route renders Tab 2 inside Tab 2's ui.Router.
func (ctl *Controller) Route(c *ui.Context, r *ui.Route, snap state.Snapshot) {
	r.Title(i18n.T("live.title"))
	ctl.View(c, snap)
}

// View renders the segmented Tab 2 Live Control view.
func (ctl *Controller) View(c *ui.Context, snap state.Snapshot) {
	ctl.store.DrainUI()
	if ctl.syncClientChanged(ctl.store.Client()) {
		ctl.telemetrySheetOpen = false
		ctl.speechSheetOpen = false
		ctl.speechRemoveConfirm = false
		ctl.permSheetOpen = false
		ctl.browserSheetOpen = false
		ctl.stopBgTaskConfirmOpen = false
		ctl.approvalFocusSheetOpen = false
		ctl.focusHighRiskConfirmOpen = false
		ctl.studioSheetOpen = false
		ctl.timelapseSheetOpen = false
		ctl.timelapseUnredactConfirmOpen = false
	}
	ctl.mu.Lock()
	seg := ctl.segment
	notice := ctl.inlineNotice
	ctl.mu.Unlock()

	activeCount := len(snap.RunningTasks)
	for _, run := range snap.ActiveRuns {
		if run.Status == "active" {
			activeCount++
		}
	}
	runsLbl := i18n.T("live.tab.runs")
	if activeCount > 0 {
		runsLbl = i18n.Tf("live.tab.runs_count", map[string]any{"count": activeCount})
	}
	appLbl := i18n.T("live.tab.approvals")
	needsYouTotal := len(snap.PendingDecisions) + len(snap.BlockedTerminals)
	if needsYouTotal > 0 {
		appLbl = i18n.Tf("live.tab.approvals_count", map[string]any{"count": needsYouTotal})
	}

	m := layout.Of(c)

	ui.Column(c).Fill().Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(8, 12, 6, 12).Gap(8).Children(func() {
				if snap.OfflineViewingCache && !ctl.nav.ShellHandlesOfflineBanner {
					components.StatusBanner(c, components.ToneWarning, i18n.T("live.offline_banner"), "", nil)
				} else if !snap.OfflineViewingCache && snap.TransientError != "" {
					components.StatusBanner(c, components.ToneDanger, snap.TransientError, i18n.T("common.dismiss"), func() {
						ctl.store.ClearTransientError()
					})
				}
				if notice != "" {
					components.StatusBanner(c, components.ToneSuccess, notice, i18n.T("common.ok"), func() {
						ctl.mu.Lock()
						ctl.inlineNotice = ""
						ctl.mu.Unlock()
					})
				}

				if components.SegmentedControl(c, &seg, runsLbl, appLbl, i18n.T("live.tab.agents"), i18n.T("live.tab.compute")) {
					ctl.SelectSegment(seg)
				}
			})
		})

		if snap.ActiveHost == nil && len(snap.ActiveRuns) == 0 && len(snap.RunningTasks) == 0 && len(snap.PendingDecisions) == 0 &&
			len(snap.BlockedTerminals) == 0 && len(snap.WaitingWorkItems) == 0 &&
			len(snap.SnoozedDecisions) == 0 && len(snap.SnoozedWorkItems) == 0 &&
			len(snap.SnoozedTerminals) == 0 && len(snap.Agents) == 0 {
			components.EmptyState(c, theme.IconLive, i18n.T("live.empty_title"),
				i18n.T("live.empty_body"),
				i18n.T("rooms.open_hub"), func() {
					if ctl.nav.OnOpenConnect != nil {
						ctl.nav.OnOpenConnect()
					}
				})
			return
		}

		// Per-segment keyed scroll container preserves independent scroll state!
		scroll := ui.Scroll(c.Key(fmt.Sprintf("live_seg_%d", seg))).FillWidth().Grow(1).Basis(0)
		if scroll.PullToRefresh(&ctl.refresh) {
			go func() {
				_ = ctl.store.RefreshActiveHost(context.Background())
				ctl.store.EnqueueUI(func() {
					ctl.refresh.Refreshing = false
				})
			}()
		}
		scroll.Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(8, 14, 24, 14).Gap(12).Children(func() {
					switch seg {
					case SegmentRuns:
						ctl.viewActiveRuns(c, snap)
					case SegmentApprovals:
						ctl.viewApprovalsInbox(c, snap)
					case SegmentAgents:
						ctl.viewAgents(c, snap)
					case SegmentCompute:
						ctl.viewCompute(c, snap)
					}
				})
			})
		})
	})

	// Modal sheets across Live segments.
	ctl.viewZoomLightbox(c)
	ctl.viewStopRunConfirm(c)
	ctl.viewStopBgTaskConfirm(c)
	ctl.viewMakeRoomConfirm(c)
	ctl.viewForceLoadConfirm(c)
	ctl.viewAgentDetailSheet(c, snap)
	ctl.viewCreateAgentSheet(c, snap)
	ctl.viewDeleteAgentConfirm(c)
	ctl.viewRemoveModelConfirm(c, snap)
	ctl.viewPermissionsSheet(c, snap)
	ctl.viewBrowserSheet(c, snap)
	ctl.viewBYOKSheet(c, snap)
	ctl.viewTelemetrySheet(c, snap)
	ctl.viewSpeechSheet(c, snap)
	ctl.viewApprovalFocusSheet(c, snap)
	ctl.viewStudioFullScreenSheet(c, snap)
	ctl.viewStudioTimelapseSheet(c, snap)
	ctl.viewPackageTrialSheet(c, snap)
}

func (ctl *Controller) viewBriefingEntryCard(c *ui.Context) {
	if ctl.nav.OnOpenBriefing == nil {
		return
	}
	t := c.Theme()
	ex := theme.Extra(t)
	title := i18n.T("briefing.title")
	sub := i18n.T("briefing.live_entry_subtitle")

	card := ui.Row(c.Key("live_open_briefing")).FillWidth().MinHeight(56).Padding(10, 14).Gap(12).
		Radius(18).Background(t.Surface).AlignItems(ui.Center).
		Role(ui.RoleButton).Label(title)
	components.ApplyCardElevation(card, t)
	if card.Pressed() {
		card.Background(t.SurfacePressed).Scale(0.99, 0.99)
	}
	card.Children(func() {
		ui.Row(c).Size(36, 36).Radius(18).Background(ex.BrandTint).
			AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
			theme.IconBox(c, 18, ex.BrandText, theme.IconHeadphones)
		})
		ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
			ui.Text(c, title).FontSize(14.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
			ui.Text(c, sub).FontSize(12.5).TextColor(t.TextMuted).MaxLines(1)
		})
		theme.IconBox(c, 16, ex.TextSubtle, theme.IconChevronRight)
	})
	if card.Clicked() {
		components.HapticLight()
		ctl.nav.OnOpenBriefing()
	}
}

func (ctl *Controller) viewActiveRuns(c *ui.Context, snap state.Snapshot) {
	ctl.viewStudioInlineCard(c, snap)
	ctl.viewBriefingEntryCard(c)
	if len(snap.ActiveRuns) == 0 && len(snap.RunningTasks) == 0 {
		components.EmptyState(c, theme.IconLive, i18n.T("live.runs_idle_title"),
			i18n.T("live.runs_idle_body"),
			i18n.T("common.refresh"), func() {
				go func() { _ = ctl.store.RefreshActiveHost(context.Background()) }()
			})
		return
	}

	roomNames := map[string]string{}
	for _, rm := range snap.Rooms {
		roomNames[rm.ID] = rm.Name
	}
	delegatedByRoom := delegatedTasksByWorkRoom(snap.WorkItems)

	// Filter & search bar across active/completed/aborted runs and running background tasks.
	ui.Column(c).FillWidth().Gap(8).Children(func() {
		ui.TextInput(c.Key("live_runs_search"), &ctl.runSearch).FillWidth().MinHeight(theme.TouchTarget).
			Placeholder(i18n.T("live.runs.search_placeholder")).
			Label(i18n.T("live.runs.search_a11y"))
		if components.SegmentedControl(c, &ctl.runFilter,
			i18n.T("live.runs.filter_all"),
			i18n.T("live.runs.filter_active"),
			i18n.T("live.runs.filter_completed"),
			i18n.T("live.runs.filter_aborted")) {
			components.HapticLight()
		}
	})

	needle := strings.ToLower(strings.TrimSpace(ctl.runSearch))
	var filteredTasks []api.TenantRunningTask
	if ctl.runFilter == 0 || ctl.runFilter == 1 {
		for _, task := range snap.RunningTasks {
			if needle != "" {
				hay := strings.ToLower(strings.Join([]string{
					task.Title,
					task.AssigneeName,
					task.AssigneeAgentID,
					roomNames[task.OriginRoomID],
					roomNames[task.AssigneeRoomID],
					task.OriginRoomID,
					task.LatestSummary,
					task.TaskID,
					task.WorkItemID,
					task.Status,
				}, " "))
				if !strings.Contains(hay, needle) {
					continue
				}
			}
			filteredTasks = append(filteredTasks, task)
		}
	}

	filteredRuns := make([]api.RoomRunStatus, 0, len(snap.ActiveRuns))
	for _, run := range snap.ActiveRuns {
		switch ctl.runFilter {
		case 1:
			if run.Status != "active" {
				continue
			}
		case 2:
			if run.Status != "completed" {
				continue
			}
		case 3:
			if run.Status != "aborted" {
				continue
			}
		}
		if needle != "" {
			rName := roomNames[run.RoomID]
			extra := ""
			if wi, ok := delegatedByRoom[run.RoomID]; ok {
				extra = " " + wi.Title + " " + wi.CreatedBy.DisplayName
				if sp := wi.DelegatedSpecialist(); sp != nil {
					extra += " " + sp.DisplayName
				}
			}
			hay := strings.ToLower(run.Agent.DisplayName + " " + rName + " " + run.RunID + " " + run.Status + extra)
			if !strings.Contains(hay, needle) {
				continue
			}
		}
		filteredRuns = append(filteredRuns, run)
	}

	if len(filteredTasks) == 0 && len(filteredRuns) == 0 {
		components.EmptyState(c, theme.IconSearch, i18n.T("live.runs.filter_empty_title"),
			i18n.T("live.runs.filter_empty_body"),
			i18n.T("live.runs.filter_reset"), func() {
				ctl.runFilter = 0
				ctl.runSearch = ""
			})
		return
	}

	ctl.renderRunsAndBackgroundTasks(c, filteredTasks, filteredRuns, roomNames, delegatedByRoom)
}

func (ctl *Controller) renderRunsAndBackgroundTasks(
	c *ui.Context,
	runningTasks []api.TenantRunningTask,
	runs []api.RoomRunStatus,
	roomNames map[string]string,
	delegatedByRoom map[string]api.WorkItem,
) {
	cols := 1
	if layout.Of(c).Class == layout.ClassExpanded {
		cols = 2
	}
	if len(runningTasks) > 0 {
		components.SectionEyebrow(c, i18n.Tf("live.bg_tasks.section_title", map[string]any{"count": len(runningTasks)}), nil)
		layout.TwoColumnCards(c, cols, 10, len(runningTasks), func(i int) {
			ctl.renderBackgroundTaskCard(c, runningTasks[i], roomNames)
		})
	}
	if len(runs) > 0 {
		if len(runningTasks) > 0 {
			components.SectionEyebrow(c, i18n.Tf("live.runs.section_title", map[string]any{"count": len(runs)}), nil)
		}
		layout.TwoColumnCards(c, cols, 10, len(runs), func(i int) {
			ctl.renderRunCard(c, runs[i], roomNames, delegatedByRoom)
		})
	}
}

func (ctl *Controller) renderBackgroundTaskCard(c *ui.Context, task api.TenantRunningTask, roomNames map[string]string) {
	t := c.Theme()
	ex := theme.Extra(t)

	title := nonEmptyOr(strings.TrimSpace(task.Title), task.TaskID)
	agentName := nonEmptyOr(strings.TrimSpace(task.AssigneeName), nonEmptyOr(strings.TrimSpace(task.AssigneeAgentID), i18n.T("role.agent")))
	originRoomName := strings.TrimSpace(roomNames[task.OriginRoomID])
	if originRoomName == "" {
		originRoomName = nonEmptyOr(strings.TrimSpace(task.OriginRoomID), i18n.T("rooms.title.room_fallback"))
	}
	targetRoomID := strings.TrimSpace(task.OriginRoomID)
	if targetRoomID == "" {
		targetRoomID = strings.TrimSpace(task.AssigneeRoomID)
	}

	statusTone := components.ToneSuccess
	statusLabel := i18n.T("live.bg_tasks.running_status")
	if task.IsWaitingForApproval() {
		statusTone = components.ToneWarning
		statusLabel = i18n.T("live.bg_tasks.waiting_approval")
	}

	metaLine := i18n.Tf("live.bg_tasks.origin_room", map[string]any{"room": originRoomName})
	if !task.StartedAt.IsZero() {
		metaLine = i18n.Tf("live.bg_tasks.meta", map[string]any{
			"room":    originRoomName,
			"elapsed": formatElapsedSince(task.StartedAt),
		})
	}

	busyKey := "bg_stop:" + task.TaskID
	stopping := ctl.isInboxBusy(busyKey)

	card := ui.Column(c.Key("bg_task_"+task.TaskID)).FillWidth().Background(t.Surface).Radius(18).Padding(16, 16).Gap(10)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(10).Children(func() {
			components.AvatarBadge(c, agentName, 36)
			ui.Column(c).Grow(1).Basis(0).Clip().Gap(2).Children(func() {
				ui.Text(c, agentName).FontSize(13.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
				ui.Text(c, metaLine).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
			})
			components.StatusDotPill(c, statusLabel, statusTone)
		})

		ui.Text(c, title).FontSize(15.5).FontWeight(600).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(2)

		if summary := strings.TrimSpace(task.LatestSummary); summary != "" {
			ui.Box(c).FillWidth().Padding(9, 12).Radius(12).Background(ex.MutedBg).Children(func() {
				ui.Text(c, summary).FontSize(12.5).LineHeight(1.38).TextColor(t.Text).MaxLines(3)
			})
		}

		ui.Row(c).FillWidth().Gap(8).Children(func() {
			canOpen := targetRoomID != "" && ctl.nav.OnOpenRoom != nil
			openBtn := components.PrimaryTouchButton(c, i18n.T("live.inbox.open_room_btn"), !canOpen)
			openBtn.Grow(1).Basis(0).Label(i18n.Tf("live.bg_tasks.open_room_a11y", map[string]any{"room": originRoomName}))
			if openBtn.Clicked() && canOpen {
				components.HapticLight()
				ctl.nav.OnOpenRoom(targetRoomID)
			}

			stopLbl := i18n.T("live.stop_btn")
			if stopping {
				stopLbl = i18n.T("live.bg_tasks.stopping_btn")
			}
			canStop := !stopping && strings.TrimSpace(task.OriginRoomID) != "" && strings.TrimSpace(task.TaskID) != ""
			stopBtn := components.DangerTouchButton(c, stopLbl, !canStop)
			stopBtn.Shrink(0).Label(i18n.Tf("live.bg_tasks.stop_a11y", map[string]any{"title": title}))
			if stopBtn.Clicked() && canStop {
				ctl.mu.Lock()
				ctl.stopBgTaskTarget = task
				ctl.stopBgTaskRoomName = originRoomName
				ctl.stopBgTaskConfirmOpen = true
				ctl.mu.Unlock()
			}
		})
	})
}

func (ctl *Controller) viewStopBgTaskConfirm(c *ui.Context) {
	ctl.mu.Lock()
	task := ctl.stopBgTaskTarget
	roomName := ctl.stopBgTaskRoomName
	ctl.mu.Unlock()
	if strings.TrimSpace(task.TaskID) == "" {
		ctl.stopBgTaskConfirmOpen = false
		return
	}
	title := nonEmptyOr(strings.TrimSpace(task.Title), task.TaskID)
	components.ActionSheet(c, &ctl.stopBgTaskConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("run.bg_cancel_title"),
		Message: i18n.Tf("live.bg_tasks.stop_confirm_body", map[string]any{"title": title, "room": roomName}),
		Cancel:  i18n.T("run.bg_keep_running"),
	}, mobile.Action{
		Label:       i18n.T("run.bg_cancel_confirm"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			busyKey := "bg_stop:" + task.TaskID
			ctl.setInboxBusy(busyKey, true)
			ctl.store.Notify()
			ctl.launchBg(func(parent context.Context) {
				defer func() {
					ctl.setInboxBusy(busyKey, false)
					ctl.store.Notify()
				}()
				_ = ctl.store.CancelBackgroundTask(parent, task.OriginRoomID, task.TaskID)
			})
		},
	})
}

func (ctl *Controller) renderRunCard(c *ui.Context, run api.RoomRunStatus, roomNames map[string]string, delegatedByRoom map[string]api.WorkItem) {
	t := c.Theme()
	rName := roomNames[run.RoomID]
	delegatedTask, hasDelegated := delegatedByRoom[run.RoomID]
	if rName == "" {
		if hasDelegated {
			rName = i18n.Tf("live.runs.delegated_task", map[string]any{"num": delegatedTask.Number, "title": delegatedTask.Title})
		} else {
			rName = run.RoomID
		}
	}
	tone := components.ToneInfo
	switch run.Status {
	case "completed":
		tone = components.ToneSuccess
	case "aborted", "failed", "error":
		tone = components.ToneDanger
	}
	elapsed := formatElapsedSince(run.CreatedAt)

	card := ui.Column(c.Key(run.RunID)).FillWidth().Background(t.Surface).Radius(18).Padding(16, 16).Gap(10)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(11).Children(func() {
			components.AvatarBadge(c, run.Agent.DisplayName, 40)
			ui.Column(c).Grow(1).Basis(0).Clip().Gap(2).Children(func() {
				ui.Text(c, run.Agent.DisplayName).FontSize(15.5).FontWeight(600).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(1)
				ui.Text(c, i18n.Tf("live.run_meta", map[string]any{"room": rName, "elapsed": elapsed})).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
			})
			components.StatusDotPill(c, i18n.StatusLabel(run.Status), tone)
		})
		if hasDelegated {
			if specialist := delegatedTask.DelegatedSpecialist(); specialist != nil {
				renderDelegatedTaskBadge(c, delegatedTask, *specialist)
			}
		}
		ui.Text(c, i18n.Tf("live.run_ordinal", map[string]any{"ordinal": run.EventOrdinal, "id": run.RunID})).FontSize(12).TextColor(theme.Extra(t).TextSubtle).MaxLines(1)
		ui.Row(c).FillWidth().Gap(8).Children(func() {
			watchLabel := i18n.T("chat.view_run")
			if run.Status == "active" {
				watchLabel = i18n.T("chat.watch_live")
			}
			watchBtn := components.PrimaryTouchButton(c, watchLabel, false)
			watchBtn.Grow(1).Basis(0)
			if watchBtn.Clicked() && ctl.nav.OnWatchRun != nil {
				ctl.nav.OnWatchRun(run.RoomID, run.RunID)
			}
			if run.Status == "active" {
				stopBtn := components.DangerTouchButton(c, i18n.T("live.stop_btn"), false)
				if stopBtn.Clicked() {
					ctl.mu.Lock()
					ctl.stopRunTarget = run
					ctl.stopRunRoomName = rName
					ctl.stopRunConfirmOpen = true
					ctl.mu.Unlock()
				}
			}
		})
	})
}

func (ctl *Controller) viewStopRunConfirm(c *ui.Context) {
	ctl.mu.Lock()
	run := ctl.stopRunTarget
	roomName := ctl.stopRunRoomName
	ctl.mu.Unlock()
	if run.RunID == "" {
		ctl.stopRunConfirmOpen = false
		return
	}
	components.ActionSheet(c, &ctl.stopRunConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("run.stop_dialog_title"),
		Message: i18n.Tf("live.stop_confirm_body", map[string]any{"agent": run.Agent.DisplayName, "room": roomName}),
		Cancel:  i18n.T("run.keep_running"),
	}, mobile.Action{
		Label:       i18n.T("run.stop_now"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			ctl.launchBg(func(parent context.Context) {
				_ = ctl.store.CancelRun(parent, run.RoomID, run.RunID)
			})
		},
	})
}

func delegatedTasksByWorkRoom(items []api.WorkItem) map[string]api.WorkItem {
	out := make(map[string]api.WorkItem)
	for _, wi := range items {
		if wi.WorkRoomID == nil || *wi.WorkRoomID == "" || wi.DelegatedSpecialist() == nil {
			continue
		}
		out[*wi.WorkRoomID] = wi
	}
	return out
}

func renderDelegatedTaskBadge(c *ui.Context, wi api.WorkItem, specialist api.ActorRef) {
	t := c.Theme()
	ex := theme.Extra(t)
	byLabel := i18n.Tf("live.runs.delegated_by", map[string]any{
		"specialist":  specialist.DisplayName,
		"coordinator": wi.CreatedBy.DisplayName,
	})
	taskLabel := i18n.Tf("live.runs.delegated_task", map[string]any{
		"num":   wi.Number,
		"title": wi.Title,
	})
	ui.Row(c).FillWidth().Padding(7, 10).Radius(12).
		Background(ex.BrandTint).
		AlignItems(ui.Center).Gap(8).Role(ui.RoleStatus).Label(byLabel).Children(func() {
		components.AvatarBadge(c, specialist.DisplayName, 22)
		ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
			ui.Text(c, byLabel).FontSize(12).FontWeight(600).TextColor(ex.BrandText).MaxLines(1)
			ui.Text(c, taskLabel).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
		})
	})
}

func (ctl *Controller) decisionStateFor(id string) *components.DecisionCardState {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	st, ok := ctl.decisionStates[id]
	if !ok {
		st = &components.DecisionCardState{}
		ctl.decisionStates[id] = st
	}
	return st
}

func (ctl *Controller) swipeStateFor(id string) *mobile.SwipeState {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	st, ok := ctl.swipeStates[id]
	if !ok {
		st = &mobile.SwipeState{}
		ctl.swipeStates[id] = st
	}
	return st
}

func (ctl *Controller) openZoom(url, title string) {
	ctl.mu.Lock()
	ctl.zoomURL = url
	ctl.zoomTitle = title
	ctl.zoomState.Reset()
	ctl.zoomOpen = true
	ctl.mu.Unlock()
}

func (ctl *Controller) viewZoomLightbox(c *ui.Context) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.zoomOpen, mobile.SheetOptions{Detents: []float32{0.88}, Label: i18n.T("live.screenshot_title")}, func() {
		ctl.mu.Lock()
		u := ctl.zoomURL
		title := ctl.zoomTitle
		ctl.mu.Unlock()
		ui.Column(c).Fill().Padding(10, 12, 16, 12).Gap(8).Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
				ui.Text(c, title).FontSize(15).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
				if components.SecondaryTouchButton(c, i18n.T("common.close"), false).Clicked() {
					ctl.zoomOpen = false
				}
			})
			mobile.Zoomable(c, &ctl.zoomState, mobile.ZoomOptions{Min: 1, Max: 4, DoubleTap: 2}, func() {
				netimage.Image(c, u, netimage.Options{Fit: ui.Contain, MaxSide: 2048, NoFade: true}).Fill()
			}).FillWidth().Grow(1).Basis(0)
		})
	})
}

func (ctl *Controller) setNotice(msg string) {
	ctl.mu.Lock()
	ctl.inlineNotice = msg
	ctl.mu.Unlock()
}

func formatElapsedSince(ts time.Time) string {
	if ts.IsZero() {
		return i18n.FormatElapsed(0)
	}
	return i18n.FormatElapsed(int64(time.Since(ts).Seconds()))
}

func formatBytesGB(b int64) string {
	return i18n.FormatMemorySize(b)
}

func nonEmptyOr(s, fallback string) string {
	if strings.TrimSpace(s) == "" {
		return fallback
	}
	return s
}
