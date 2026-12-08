// Package rooms implements Tab 1: Rooms list with filters & SwipeRow actions,
// Catch-Up Walk, New Room/DM sheet, real-time Room Chat & Threads, rich
// IME-safe Composer with attachments/@mentions//skills, Live Run Watch,
// Mail Canvas preview, and Room Inspector.
package rooms

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// NavigationHooks connects Rooms actions to other tabs without tight coupling.
type NavigationHooks struct {
	OnOpenConnect             func()
	OnOpenSettingsKey         func(kind, key string)
	OnOpenCompute             func(computerID, section string)
	OnOpenVoice               func(roomID, roomName string)
	OnOpenEdgeAssistant       func()
	OnOpenDocument            func(docID string)
	OnOpenRoutine             func(routineID, roomID string)
	OnOpenPinnedCards         func(widgetID string)
	OnOpenWorkItem            func(workItemID string)
	ShellHandlesOfflineBanner bool
}

// Controller manages Tab 1 Rooms state, sheets, inspector, run watch, and composer state.
type Controller struct {
	store *state.AppStore
	nav   NavigationHooks
	win   *mygo.Window

	mu              sync.Mutex
	filter          int // 0: All, 1: Unread, 2: Working, 3: Direct, 4: Rooms
	roomSearchQuery string
	refresh         ui.RefreshState
	swipeStates     map[string]*mobile.SwipeState

	// Catch-Up Walk, New Room / DM & Room Organization sheets
	catchUpOpen              bool
	newRoomOpen              bool
	newRoomMode              int // 0: Group Room, 1: Direct Message
	newRoomName              string
	newRoomDesc              string
	newRoomErr               string
	selectedPeers            map[string]bool
	creatingRoom             bool
	leaveConfirmOpen         bool
	leaveConfirmRoomID       string
	leaveConfirmRoomName     string
	inlineNotice             string
	inlineUndoRoomID         string
	inlineUndoRoomName       string
	archivedExpanded         bool
	archiveBusyRoomID        string
	orgMenuOpen              bool
	orgVisibleUnpinnedIDs    []string
	manageSectionsOpen       bool
	sectionEditorOpen        bool
	sectionEditorRename      bool
	sectionEditorID          string
	sectionEditorName        string
	sectionEditorInitRoom    string
	sectionEditorErr         string
	sectionActionOpen        bool
	sectionActionTarget      config.RoomCustomSection
	sectionDeleteConfirmOpen bool
	sectionDeleteTarget      config.RoomCustomSection
	roomActionOpen           bool
	roomActionTarget         roomActionContext
	roomMoveSectionOpen      bool

	// Chat & Thread state
	loadedRooms                 map[string]bool
	decisionStates              map[string]*components.DecisionCardState
	pendingUploads              map[string][]api.MessageAttachmentUpload
	replyTarget                 map[string]*api.Message
	sendErrors                  map[string]string
	uploadingRooms              map[string]int
	sendingRooms                map[string]bool
	draftGuard                  map[string]*edgemodel.DraftGuardResult
	secretOverride              map[string]string
	secretOverrideConfirmOpen   bool
	secretOverrideConfirmRoomID string
	secretOverrideConfirmText   string
	secretOverrideConfirmCount  int
	polishPreview               map[string]*edgemodel.DraftGuardResult
	polishUndo                  map[string]string
	jury                        juryRoomState
	mentionSheetOpen            bool
	skillSheetOpen              bool
	msgActionSheetOpen          bool
	msgActionTarget             *api.Message
	msgActionRoomID             string
	msgActionIsThread           bool
	reactSheetOpen              bool
	reactTargetMsg              *api.Message
	forwardSheetOpen            bool
	forwardTargetMsg            *api.Message

	// Zoomable image lightbox & opt-in HTML fragment WebView preview
	zoomOpen    bool
	zoomURL     string
	zoomTitle   string
	zoomState   mobile.ZoomState
	htmlOpen    bool
	htmlTitle   string
	htmlContent string
	htmlRoomID  string
	htmlMsgID   string
	htmlWebView *mygo.WebView
	pinningKeys map[string]bool

	// Mail Canvas modal
	mailOpen  bool
	mailDocID string
	mailState *api.MailCanvasState
	mailBusy  bool
	mailError string

	// Room Inspector sheet
	inspectorOpen          bool
	inspectorTab           int // 0: Info, 1: Members, 2: Pins & Docs, 3: team.md & Shares
	inspectorRoomID        string
	inspMembers            []api.RoomMember
	inspPins               []api.Message
	inspDocs               []api.Document
	inspTeamMd             *api.TeamMdDocument
	inspShares             []api.RoomHistoryShare
	inspEditName           string
	inspEditDesc           string
	inspBusy               bool
	inspError              string
	inspDeleteRoomOpen     bool
	inspDeleteRoomName     string
	inspRemoveMemberOpen   bool
	inspRemoveMemberTarget api.RoomMember
	inspRevokeShareOpen    bool
	inspRevokeShareTarget  api.RoomHistoryShare
	inspCreatedShareURL    string
	inspShareCopied        bool
	focusedPinByRoom       map[string]*api.Message
	focusedMessageIDByRoom map[string]string
	copyText               func(string)

	// Live Run Watch, Run History & Background Tasks state
	watchRoomID         string
	watchRunID          string
	runActionsOpen      bool
	cancelConfirmOpen   bool
	bgTasksOpen         bool
	bgTasks             []api.RoomBackgroundTask
	bgCancelConfirmOpen bool
	bgCancelTask        api.RoomBackgroundTask
	bgCancelRoomID      string
	expandedActivities  map[string]bool
	runActivityFilter   int // 0: All, 1: Running, 2: Failed, 3: Commands
	runActivityQuery    string
	runHistoryOpen      bool
	runHistoryLoading   bool
	runHistory          []api.RuntimePresentationRun

	// Per-room message timeline scroll & search state (UI-thread-only map entries).
	chatScrolls     map[string]*ui.ScrollState
	scrollToBottom  map[string]bool
	chatSearchOpen  map[string]bool
	chatSearchQuery map[string]*string

	// Last viewed room ID for seamless fold <-> unfold split-pane continuity.
	lastRoomID string
}

// SetPendingUploadsForTest seeds pending upload chips for a room in automated tests.
func (ctl *Controller) SetPendingUploadsForTest(roomID string, uploads []api.MessageAttachmentUpload) {
	ctl.mu.Lock()
	ctl.pendingUploads[roomID] = append([]api.MessageAttachmentUpload(nil), uploads...)
	ctl.mu.Unlock()
}

// NewController constructs a Tab 1 Rooms controller.
func NewController(store *state.AppStore, nav NavigationHooks) *Controller {
	return &Controller{
		store:                  store,
		nav:                    nav,
		swipeStates:            map[string]*mobile.SwipeState{},
		selectedPeers:          map[string]bool{},
		loadedRooms:            map[string]bool{},
		decisionStates:         map[string]*components.DecisionCardState{},
		pendingUploads:         map[string][]api.MessageAttachmentUpload{},
		replyTarget:            map[string]*api.Message{},
		sendErrors:             map[string]string{},
		uploadingRooms:         map[string]int{},
		sendingRooms:           map[string]bool{},
		draftGuard:             map[string]*edgemodel.DraftGuardResult{},
		secretOverride:         map[string]string{},
		polishPreview:          map[string]*edgemodel.DraftGuardResult{},
		polishUndo:             map[string]string{},
		expandedActivities:     map[string]bool{},
		chatScrolls:            map[string]*ui.ScrollState{},
		scrollToBottom:         map[string]bool{},
		chatSearchOpen:         map[string]bool{},
		chatSearchQuery:        map[string]*string{},
		focusedPinByRoom:       map[string]*api.Message{},
		focusedMessageIDByRoom: map[string]string{},
		pinningKeys:            map[string]bool{},
	}
}

// OpenInspector opens the Room Info sheet for roomID (used by Shell top bar action).
func (ctl *Controller) OpenInspector(roomID string, snap state.Snapshot) {
	if strings.TrimSpace(roomID) == "" {
		return
	}
	ctl.openInspector(roomID, snap)
}

// ToggleChatSearch toggles the inline in-room message search bar for roomID.
func (ctl *Controller) ToggleChatSearch(roomID string) {
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		return
	}
	ctl.mu.Lock()
	next := !ctl.chatSearchOpen[roomID]
	ctl.chatSearchOpen[roomID] = next
	if !next {
		if q := ctl.chatSearchQuery[roomID]; q != nil {
			*q = ""
		}
	}
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// IsChatSearchOpen reports whether in-room message search is open for roomID.
func (ctl *Controller) IsChatSearchOpen(roomID string) bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.chatSearchOpen[strings.TrimSpace(roomID)]
}

// SetWindow attaches the mygo.Window for camera/WebView preview sheets.
func (ctl *Controller) SetWindow(w *mygo.Window) {
	ctl.mu.Lock()
	ctl.win = w
	ctl.mu.Unlock()
}

// Close releases any native WebViews or resources owned by the Rooms controller.
func (ctl *Controller) Close() {
	ctl.destroyHTMLWebView()
	ctl.mu.Lock()
	ctl.jury.resetLocked()
	states := make([]*components.DecisionCardState, 0, len(ctl.decisionStates))
	for _, st := range ctl.decisionStates {
		states = append(states, st)
	}
	ctl.decisionStates = map[string]*components.DecisionCardState{}
	ctl.mu.Unlock()
	for _, st := range states {
		st.StopTimers()
	}
}

// SetFilter selects one of the 5 Room list filters (0=All,1=Unread,2=Working,3=Direct,4=Rooms).
func (ctl *Controller) SetFilter(idx int) {
	if idx >= 0 && idx <= 4 {
		ctl.mu.Lock()
		ctl.filter = idx
		ctl.mu.Unlock()
	}
}

// OpenRoom navigates Tab 1's router to roomID and ensures its messages are loaded.
func (ctl *Controller) OpenRoom(roomID string) {
	ctl.selectRoom(roomID, false)
}

// OpenRoomMessage navigates Tab 1's router to roomID and focuses messageID
// inside the room timeline (used by cross-device lingerx://room/<id>?message=<msgId> links).
func (ctl *Controller) OpenRoomMessage(roomID, messageID string) {
	roomID = strings.TrimSpace(roomID)
	messageID = strings.TrimSpace(messageID)
	if roomID == "" {
		return
	}
	if messageID != "" {
		ctl.mu.Lock()
		if ctl.focusedMessageIDByRoom == nil {
			ctl.focusedMessageIDByRoom = map[string]string{}
		}
		ctl.focusedMessageIDByRoom[roomID] = messageID
		ctl.mu.Unlock()
	}
	ctl.selectRoom(roomID, false)
	ctl.store.Notify()
}

// FocusedMessageID returns the currently deep-link-focused message ID for roomID, if any.
func (ctl *Controller) FocusedMessageID(roomID string) string {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.focusedMessageIDByRoom[strings.TrimSpace(roomID)]
}

// ResetForHostChange clears host-scoped focus markers and stops decision card
// expiration timers when switching paired hosts.
func (ctl *Controller) ResetForHostChange() {
	ctl.mu.Lock()
	ctl.focusedPinByRoom = map[string]*api.Message{}
	ctl.focusedMessageIDByRoom = map[string]string{}
	states := make([]*components.DecisionCardState, 0, len(ctl.decisionStates))
	for _, st := range ctl.decisionStates {
		states = append(states, st)
	}
	ctl.decisionStates = map[string]*components.DecisionCardState{}
	ctl.mu.Unlock()
	for _, st := range states {
		st.StopTimers()
	}
}

func (ctl *Controller) selectRoom(roomID string, inSplitPane bool) {
	ctl.mu.Lock()
	ctl.lastRoomID = roomID
	ctl.mu.Unlock()
	ctl.ensureRoomLoaded(roomID)
	ctl.store.SetActiveTab(state.TabRooms)
	router := ctl.store.Routers[state.TabRooms]
	target := "/rooms/" + roomID
	cur := router.Path()
	if cur == target {
		return
	}
	if inSplitPane {
		// Keep "/rooms" at the bottom of the back stack so folding back to a cover
		// screen always preserves a working Back button, while switching rooms on an
		// unfolded display never accumulates redundant room history entries.
		for steps := 0; steps < 4 && router.CanGoBack() && !isSingleRoomPath(cur) && cur != "/rooms"; steps++ {
			router.Back()
			cur = router.Path()
		}
		if isSingleRoomPath(cur) {
			router.Replace(target)
			return
		}
		router.Push(target)
		return
	}
	router.Push(target)
}

func isSingleRoomPath(path string) bool {
	if !strings.HasPrefix(path, "/rooms/") {
		return false
	}
	rest := strings.TrimPrefix(path, "/rooms/")
	return rest != "" && !strings.Contains(rest, "/")
}

// OpenRunWatch opens the Live Run Watch screen for (roomID, runID).
func (ctl *Controller) OpenRunWatch(roomID, runID string) {
	ctl.mu.Lock()
	ctl.lastRoomID = roomID
	ctl.watchRoomID = roomID
	ctl.watchRunID = runID
	ctl.mu.Unlock()
	go func() {
		_ = ctl.store.SyncRunPresentation(context.Background(), roomID, runID)
	}()
	ctl.store.SetActiveTab(state.TabRooms)
	ctl.store.Routers[state.TabRooms].Push("/rooms/" + roomID + "/runs/" + runID)
}

// Route renders Tab 1 routes inside Tab 1's ui.Router (single-pane mode).
func (ctl *Controller) Route(c *ui.Context, r *ui.Route, snap state.Snapshot) {
	ctl.store.DrainUI()

	switch {
	case r.Match("/rooms/{roomId}/runs/{runId}"):
		roomID := r.Param("roomId")
		runID := r.Param("runId")
		ctl.rememberRoom(roomID)
		r.Title(i18n.T("rooms.title.live_run"))
		ctl.ViewRunWatch(c, snap, roomID, runID)
	case r.Match("/rooms/{roomId}/thread/{threadId}"):
		parentID := r.Param("roomId")
		threadID := r.Param("threadId")
		ctl.rememberRoom(parentID)
		r.Title(i18n.T("rooms.title.thread"))
		ctl.ensureRoomLoaded(threadID)
		ctl.viewChat(c, snap, threadID, parentID, true)
	case r.Match("/rooms/{roomId}"):
		roomID := r.Param("roomId")
		ctl.rememberRoom(roomID)
		r.Title(roomTitle(snap, roomID))
		ctl.ensureRoomLoaded(roomID)
		ctl.viewChat(c, snap, roomID, "", false)
	default:
		r.Title(i18n.T("tab.rooms"))
		ctl.viewRoomList(c, snap)
	}
}

func parseSplitRoomPath(path string) (mode, roomID, subID string) {
	trimmed := strings.TrimPrefix(strings.TrimSpace(path), "/")
	parts := strings.Split(trimmed, "/")
	if len(parts) < 2 || parts[0] != "rooms" || parts[1] == "" {
		return "list", "", ""
	}
	roomID = parts[1]
	if len(parts) >= 4 && parts[2] == "runs" && parts[3] != "" {
		return "run", roomID, parts[3]
	}
	if len(parts) >= 4 && parts[2] == "thread" && parts[3] != "" {
		return "thread", roomID, parts[3]
	}
	return "room", roomID, ""
}

// ViewSplitPane renders Tab 1's hinge-aligned two-pane Master (Rooms list) |
// Detail (Room Chat / Thread / Live Run Watch) workspace on unfolded foldables.
func (ctl *Controller) ViewSplitPane(c *ui.Context, router *ui.Router, snap state.Snapshot, m layout.Metrics) {
	ctl.store.DrainUI()
	t := c.Theme()
	ex := theme.Extra(t)

	mode, selectedRoomID, subID := parseSplitRoomPath(router.Path())
	switch mode {
	case "run":
		ctl.rememberRoom(selectedRoomID)
	case "thread":
		ctl.rememberRoom(selectedRoomID)
		ctl.ensureRoomLoaded(subID)
	case "room":
		ctl.rememberRoom(selectedRoomID)
		ctl.ensureRoomLoaded(selectedRoomID)
	default:
		mode = "room"
		selectedRoomID = ctl.resolveDefaultRoomID(snap)
		if selectedRoomID != "" {
			ctl.rememberRoom(selectedRoomID)
			ctl.ensureRoomLoaded(selectedRoomID)
		}
	}

	ui.Row(c).Fill().Children(func() {
		// Left Master Pane: clipped and aligned cleanly along the foldable crease.
		ui.Column(c.Key("rooms_master")).Width(m.MasterWidth).FillHeight().Clip().Shrink(0).
			BorderWidth(0, 0.75, 0, 0).BorderColor(ex.Divider).
			Role(ui.RoleRegion).Label(i18n.T("tab.rooms")).Children(func() {
			ctl.viewRoomListPane(c, snap, selectedRoomID, true)
		})

		// Right Detail Pane: Room Chat, Thread, or Live Run Watch.
		ui.Column(c.Key("rooms_detail")).Grow(1).Basis(0).FillHeight().Clip().
			Role(ui.RoleRegion).Label(roomTitle(snap, selectedRoomID)).Children(func() {
			switch mode {
			case "run":
				ctl.ViewRunWatch(c, snap, selectedRoomID, subID)
			case "thread":
				ctl.viewChatPane(c, snap, subID, selectedRoomID, true, true)
			default:
				if selectedRoomID != "" {
					ctl.viewChatPane(c, snap, selectedRoomID, "", false, true)
				} else {
					ui.Column(c).Fill().AlignItems(ui.Center).Justify(ui.Center).Padding(24, 24).Children(func() {
						components.EmptyState(c, theme.IconRooms, i18n.T("rooms.empty_filtered_title"),
							i18n.T("rooms.empty_filtered_body"), "", nil)
					})
				}
			}
		})
	})

	// Modal sheets render once at overlay root across both panes.
	ctl.viewCatchUpSheet(c, snap)
	ctl.viewNewRoomSheet(c, snap)
	ctl.viewLeaveConfirmSheet(c)
	ctl.viewOrganizeSheets(c, snap)
}

func (ctl *Controller) rememberRoom(roomID string) {
	if roomID == "" {
		return
	}
	ctl.mu.Lock()
	ctl.lastRoomID = roomID
	ctl.mu.Unlock()
}

func (ctl *Controller) resolveDefaultRoomID(snap state.Snapshot) string {
	ctl.mu.Lock()
	last := ctl.lastRoomID
	filter := ctl.filter
	ctl.mu.Unlock()

	if last != "" {
		for _, rm := range snap.Rooms {
			if rm.ID == last {
				return last
			}
		}
	}
	sections := buildVisibleRoomSections(snap, filter, "")
	for _, sec := range sections {
		if len(sec.Rooms) > 0 {
			return sec.Rooms[0].ID
		}
	}
	allSections := buildVisibleRoomSections(snap, 0, "")
	for _, sec := range allSections {
		if len(sec.Rooms) > 0 {
			return sec.Rooms[0].ID
		}
	}
	return ""
}

func (ctl *Controller) viewRoomList(c *ui.Context, snap state.Snapshot) {
	ctl.viewRoomListPane(c, snap, "", false)
	ctl.viewCatchUpSheet(c, snap)
	ctl.viewNewRoomSheet(c, snap)
	ctl.viewLeaveConfirmSheet(c)
	ctl.viewOrganizeSheets(c, snap)
}

func (ctl *Controller) viewRoomListPane(c *ui.Context, snap state.Snapshot, selectedRoomID string, inSplitPane bool) {
	t := c.Theme()

	ctl.mu.Lock()
	filter := ctl.filter
	notice := ctl.inlineNotice
	undoRoomID := ctl.inlineUndoRoomID
	undoRoomName := ctl.inlineUndoRoomName
	ctl.mu.Unlock()

	scroll := ui.Scroll(c).FillWidth().Grow(1).Basis(0)
	if scroll.PullToRefresh(&ctl.refresh) {
		go func() {
			_ = ctl.store.RefreshActiveHost(context.Background())
			ctl.store.EnqueueUI(func() {
				ctl.refresh.Refreshing = false
			})
		}()
	}

	listPadH := float32(14)
	if inSplitPane {
		listPadH = 10
	}

	scroll.Children(func() {
		ui.Column(c).FillWidth().Padding(10, listPadH, 24, listPadH).Gap(10).Children(func() {
			if snap.OfflineViewingCache && !ctl.nav.ShellHandlesOfflineBanner {
				components.StatusBanner(c, components.ToneWarning, i18n.T("rooms.offline_banner"), i18n.T("rooms.reconnect"), func() {
					if snap.ActiveHost != nil {
						go func() { _ = ctl.store.ConnectHost(context.Background(), snap.ActiveHost.ID) }()
					}
				})
				if snap.Prefs.EdgeAI.EmergencyAssistEnabled() && ctl.nav.OnOpenEdgeAssistant != nil {
					components.StatusBanner(c, components.ToneBrand, i18n.T("edge.assist.offline_cta_banner"), i18n.T("edge.assist.open_btn"), func() {
						components.HapticLight()
						ctl.nav.OnOpenEdgeAssistant()
					})
				}
			} else if !snap.OfflineViewingCache && snap.TransientError != "" {
				components.StatusBanner(c, components.ToneDanger, snap.TransientError, i18n.T("nav.connect"), func() {
					if ctl.nav.OnOpenConnect != nil {
						ctl.nav.OnOpenConnect()
					}
				})
			}
			if notice != "" {
				actionLbl := i18n.T("common.ok")
				onAction := func() {
					ctl.mu.Lock()
					ctl.inlineNotice = ""
					ctl.inlineUndoRoomID = ""
					ctl.inlineUndoRoomName = ""
					ctl.mu.Unlock()
				}
				if undoRoomID != "" {
					actionLbl = i18n.T("rooms.action.undo")
					rid, rname := undoRoomID, undoRoomName
					onAction = func() {
						components.HapticLight()
						ctl.mu.Lock()
						ctl.inlineNotice = ""
						ctl.inlineUndoRoomID = ""
						ctl.inlineUndoRoomName = ""
						ctl.mu.Unlock()
						ctl.setRoomArchiveAsync(rid, rname, false, false)
					}
				}
				components.StatusBanner(c, components.ToneSuccess, notice, actionLbl, onAction)
			}

			if snap.ActiveHost == nil && len(snap.Rooms) == 0 {
				components.EmptyState(c, theme.IconRooms, i18n.T("rooms.connect_host_title"),
					i18n.T("rooms.connect_host_body"),
					i18n.T("rooms.open_hub"), func() {
						if ctl.nav.OnOpenConnect != nil {
							ctl.nav.OnOpenConnect()
						}
					})
				return
			}

			// Precompute visible sections so the Organize toolbar button can seed
			// manual_order cleanly from the current visible room order.
			sections := buildVisibleRoomSections(snap, filter, ctl.roomSearchQuery)
			_, allArchivedRooms := state.PartitionArchivedRooms(snap.Rooms)
			searching := strings.TrimSpace(ctl.roomSearchQuery) != ""
			var visibleArchivedRooms []api.RoomListItem
			if searching {
				visibleArchivedRooms = filterRoomsByQuery(allArchivedRooms, ctl.roomSearchQuery)
			} else if filter == 0 {
				visibleArchivedRooms = allArchivedRooms
			}
			var visibleUnpinnedIDs []string
			totalVisibleRooms := 0
			for _, sec := range sections {
				totalVisibleRooms += len(sec.Rooms)
				if sec.Kind == state.SectionKindAll {
					for _, rm := range sec.Rooms {
						visibleUnpinnedIDs = append(visibleUnpinnedIDs, rm.ID)
					}
				}
			}

			ex := theme.Extra(t)
			unreadCount := countUnreadRooms(snap.Rooms)

			// Row 1 (V3 Swiss Ceramic): Unified search bar + Organize trigger + crisp circular "+" New Room action.
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(7).Children(func() {
				ui.SearchField(c.Key("rooms_list_search"), &ctl.roomSearchQuery).Grow(1).Basis(0).MinHeight(42).Radius(999).
					Placeholder(i18n.T("rooms.search_placeholder")).
					Label(i18n.T("rooms.search_a11y"))
				ctl.renderOrganizeTriggerButton(c, snap.RoomOrganization, visibleUnpinnedIDs)
				newDisabled := snap.ActiveHost == nil
				newBtn := ui.Row(c.Key("rooms_new_btn")).Size(theme.TouchTarget, theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleButton).Label(i18n.T("rooms.new_room")).Disabled(newDisabled)
				if !newDisabled && newBtn.Pressed() {
					newBtn.Scale(0.95, 0.95)
				}
				newBtn.Children(func() {
					circBg := t.Surface
					circFg := t.Text
					if t.Dark {
						circBg = ex.ElevatedBg
					}
					if newDisabled {
						circBg = ex.MutedBg
						circFg = ex.TextSubtle
					}
					circ := ui.Row(c).Size(40, 40).Radius(20).Background(circBg).
						Border(1, ex.SubtleBorder).AlignItems(ui.Center).Justify(ui.Center)
					if !newDisabled && !t.Dark {
						circ.Shadow(0, 2, 8, 0, ex.CardShadow)
					}
					circ.Children(func() {
						theme.IconBox(c, 18, circFg, theme.IconPlus)
					})
				})
				if newBtn.Clicked() {
					ctl.mu.Lock()
					ctl.newRoomErr = ""
					ctl.newRoomOpen = true
					ctl.mu.Unlock()
				}
			})

			// Row 2: V3 Swiss minimal underline horizontal filter tabs (zero pill soup).
			if components.SegmentedControl(c, &filter,
				i18n.T("rooms.filter.all"),
				i18n.T("rooms.filter.unread"),
				i18n.T("rooms.filter.working"),
				i18n.T("rooms.filter.direct"),
				i18n.T("rooms.filter.rooms"),
			) {
				ctl.SetFilter(filter)
			}

			// Row 3: Quiet V3 inline Catch-Up strip directly on canvas (replaces bulky pastel pill row).
			catchLabel := i18n.T("rooms.catch_up")
			if unreadCount > 0 {
				catchLabel = i18n.Tf("rooms.catch_up_count", map[string]any{"count": unreadCount})
			}
			catchFg := t.TextMuted
			catchIconCol := ex.TextSubtle
			if unreadCount > 0 {
				catchFg = t.Text
				catchIconCol = ex.BrandText
			}
			catchBtn := ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).Padding(4, 4).Radius(12).
				AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).
				Role(ui.RoleButton).Label(catchLabel)
			if catchBtn.Pressed() {
				catchBtn.Background(ex.MutedBg.Alpha(0.75))
			}
			catchBtn.Children(func() {
				ui.Row(c).Grow(1).Basis(0).Clip().AlignItems(ui.Center).Gap(7).Children(func() {
					theme.IconBox(c, 15, catchIconCol, theme.IconSparkle)
					ui.Text(c, catchLabel).FontSize(13).FontWeight(500).TextColor(catchFg).NoWrap().MaxLines(1)
				})
				ui.Row(c).AlignItems(ui.Center).Gap(3).Shrink(0).Children(func() {
					ui.Text(c, i18n.T("rooms.catch_up_cta")).FontSize(12.5).FontWeight(600).TextColor(ex.BrandText).NoWrap()
					theme.IconBox(c, 12, ex.BrandText, theme.IconChevronRight)
				})
			})
			if catchBtn.Clicked() {
				ctl.mu.Lock()
				ctl.catchUpOpen = true
				ctl.mu.Unlock()
			}

			// Non-default sort mode status indicator with one-tap reset.
			ctl.renderActiveSortModeBar(c, snap.RoomOrganization)

			if totalVisibleRooms == 0 && len(sections) == 0 && len(visibleArchivedRooms) == 0 {
				components.EmptyState(c, theme.IconRooms, i18n.T("rooms.empty_filtered_title"),
					i18n.T("rooms.empty_filtered_body"), i18n.T("rooms.show_all"), func() {
						ctl.SetFilter(0)
						ctl.roomSearchQuery = ""
					})
				return
			}

			// V3 Swiss Ceramic grouped room cards with 1px cool inner hairlines & Cobalt unread counters.
			ui.Column(c).FillWidth().Padding(2, 0).Gap(10).Children(func() {
				for _, sec := range sections {
					sec := sec
					secRoomIDs := make([]string, len(sec.Rooms))
					for i, rm := range sec.Rooms {
						secRoomIDs[i] = rm.ID
					}

					ui.Column(c.Key("sec_" + sec.ID)).FillWidth().Gap(4).Children(func() {
						if sec.ShowHeader {
							ctl.renderSectionHeader(c, sec, snap.RoomOrganization, inSplitPane)
						}
						if sec.Collapsed {
							return
						}
						if len(sec.Rooms) == 0 {
							ui.Row(c).FillWidth().Padding(6, 12, 10, 12).Children(func() {
								ui.Text(c, i18n.T("rooms.org.section_empty_hint")).FontSize(12.5).TextColor(t.TextMuted).Grow(1).Basis(0)
							})
							return
						}
						components.GroupedCard(c, func() {
							for idx, rm := range sec.Rooms {
								rm := rm
								if idx > 0 {
									components.InsetDivider(c, 68)
								}
								working := snap.WorkingRoomIDs[rm.ID]
								bgTasks := snap.RunningTasksForRoom(rm.ID)
								pinned := rm.PinnedAt != nil
								left := rm.Participation != nil && *rm.Participation == "left"
								pinLabel := i18n.T("rooms.action.pin")
								if pinned {
									pinLabel = i18n.T("rooms.action.unpin")
								}
								leaveLabel := i18n.T("rooms.action.snooze")
								if left {
									leaveLabel = i18n.T("rooms.action.rejoin")
								}
								displayName := roomDisplayName(rm)
								actCtx := roomActionContext{
									Room:                  rm,
									SectionKind:           sec.Kind,
									CustomSectionID:       sec.CustomSectionID,
									SectionRoomIDs:        secRoomIDs,
									AllVisibleUnpinnedIDs: visibleUnpinnedIDs,
								}

								mobile.SwipeRow(c.Key(rm.ID), ctl.swipeStateFor(rm.ID), mobile.SwipeOptions{
									Leading: []mobile.SwipeAction{
										{
											Label: pinLabel,
											OnTap: func() {
												components.HapticLight()
												go func() { _ = ctl.store.ToggleRoomPin(context.Background(), rm.ID, !pinned) }()
											},
										},
										{
											Label: i18n.T("rooms.action.organize"),
											OnTap: func() {
												ctl.openRoomOrganizeActions(actCtx)
											},
										},
									},
									Trailing: []mobile.SwipeAction{
										{
											Label: i18n.T("rooms.action.read"),
											OnTap: func() {
												components.HapticLight()
												go func() { _ = ctl.store.MarkRoomRead(context.Background(), rm.ID) }()
											},
										},
										{
											Label:       leaveLabel,
											Destructive: !left,
											OnTap: func() {
												if left {
													components.HapticLight()
													go func() { _ = ctl.store.SetRoomParticipation(context.Background(), rm.ID, "joined") }()
													return
												}
												components.HapticWarning()
												ctl.mu.Lock()
												ctl.leaveConfirmRoomID = rm.ID
												ctl.leaveConfirmRoomName = displayName
												ctl.leaveConfirmOpen = true
												ctl.mu.Unlock()
											},
										},
									},
								}, func() {
									selected := inSplitPane && selectedRoomID != "" && rm.ID == selectedRoomID
									rowBg := t.Surface
									if selected {
										rowBg = ex.BrandTint
									}
									rowPadH := float32(14)
									if inSplitPane {
										rowPadH = 10
									}
									rowLabel := i18n.Tf("rooms.a11y_row", map[string]any{"name": displayName, "unread": rm.UnreadMessageCount})
									if len(bgTasks) > 0 {
										rowLabel = i18n.Tf("rooms.a11y_row_running_tasks", map[string]any{
											"name":   displayName,
											"unread": rm.UnreadMessageCount,
											"tasks":  len(bgTasks),
										})
									}
									row := ui.Row(c).FillWidth().MinHeight(72).Background(rowBg).AlignItems(ui.Center).Clip()
									row.Children(func() {
										openBtn := ui.Row(c.Key("open_"+rm.ID)).Grow(1).Basis(0).MinHeight(72).
											Padding(13, 4, 13, rowPadH).Gap(13).Clip().
											AlignItems(ui.Center).Role(ui.RoleButton).Label(rowLabel)
										if openBtn.Pressed() {
											openBtn.Background(t.SurfaceHover)
										}
										openBtn.Children(func() {
											renderRoomAvatarMosaic(c, rm, working, bgTasks, rowBg)
											ui.Column(c).Grow(1).Basis(0).Clip().Gap(4).Children(func() {
												ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
													ui.Row(c).Grow(1).Basis(0).Clip().AlignItems(ui.Center).Gap(5).Children(func() {
														if pinned {
															theme.IconBox(c, 12, ex.BrandText, theme.IconPin)
														}
														ui.Text(c, displayName).FontSize(15.5).FontWeight(600).LetterSpacing(-0.2).
															TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
													})
													ts := i18n.FormatRoomTime(rm.UpdatedAt)
													if rm.LatestMessage != nil {
														ts = i18n.FormatRoomTime(rm.LatestMessage.CreatedAt)
													}
													ui.Text(c, ts).Font("monospace").FontSize(11).TextColor(ex.TextSubtle).NoWrap().Shrink(0)
												})
												ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
													preview := i18n.T("rooms.no_messages")
													if rm.LatestMessage != nil && strings.TrimSpace(rm.LatestMessage.RawMessage) != "" {
														preview = rm.LatestMessage.Author.DisplayName + ": " + rm.LatestMessage.RawMessage
													}
													ui.Text(c, preview).FontSize(13.5).LineHeight(1.34).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
													if rm.UnreadMessageCount > 0 {
														ui.Row(c).MinWidth(21).Height(21).Padding(0, 6).Radius(10.5).
															Background(ex.Brand).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
															Role(ui.RoleStatus).Label(i18n.Tf("rooms.unread_count", map[string]any{"count": rm.UnreadMessageCount})).Children(func() {
															ui.Text(c, fmt.Sprintf("%d", rm.UnreadMessageCount)).FontSize(11).FontWeight(700).TextColor(ex.OnBrand).NoWrap()
														})
													}
												})
												if working || len(bgTasks) > 0 || left {
													ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Gap(10).Padding(2, 0, 0, 0).Children(func() {
														if working {
															workLbl := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(i18n.T("rooms.working_dot")), "●"))
															ui.Row(c).AlignItems(ui.Center).Gap(5).Role(ui.RoleStatus).Label(workLbl).Children(func() {
																ui.Box(c).Size(6, 6).Radius(3).Background(t.Success).Shrink(0)
																ui.Text(c, workLbl).FontSize(11.5).FontWeight(600).TextColor(t.Success).NoWrap()
															})
														}
														if len(bgTasks) > 0 {
															pillLbl, pillTone := roomRunningTasksBadge(bgTasks)
															dotCol := t.Success
															if pillTone == components.ToneWarning {
																dotCol = t.Warning
															} else if pillTone == components.ToneBrand {
																dotCol = ex.BrandText
															}
															ui.Row(c).AlignItems(ui.Center).Gap(5).Role(ui.RoleStatus).Label(pillLbl).Children(func() {
																ui.Box(c).Size(6, 6).Radius(3).Background(dotCol).Shrink(0)
																ui.Text(c, pillLbl).FontSize(11.5).FontWeight(600).TextColor(dotCol).NoWrap()
															})
														}
														if left {
															ui.Row(c).AlignItems(ui.Center).Gap(5).Role(ui.RoleStatus).Label(i18n.T("rooms.snoozed")).Children(func() {
																ui.Box(c).Size(6, 6).Radius(3).Background(ex.TextSubtle).Shrink(0)
																ui.Text(c, i18n.T("rooms.snoozed")).FontSize(11.5).FontWeight(500).TextColor(ex.TextSubtle).NoWrap()
															})
														}
													})
												}
											})
										})
										if openBtn.LongPressed() || openBtn.RightClicked() {
											ctl.openRoomOrganizeActions(actCtx)
										} else if openBtn.Clicked() {
											ctl.selectRoom(rm.ID, inSplitPane)
										}

										moreBtn := ui.Row(c.Key("more_"+rm.ID)).Size(theme.TouchTarget, theme.TouchTarget).
											AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
											Role(ui.RoleButton).Label(i18n.Tf("rooms.org.row_actions_a11y", map[string]any{"name": displayName}))
										moreBtn.Children(func() {
											halo := ui.Row(c).Size(32, 32).Radius(16).AlignItems(ui.Center).Justify(ui.Center)
											if moreBtn.Pressed() {
												halo.Background(t.SurfacePressed)
											}
											halo.Children(func() {
												theme.IconBox(c, 15, ex.TextSubtle, theme.IconMoreHorizontal)
											})
										})
										if moreBtn.Clicked() {
											ctl.openRoomOrganizeActions(actCtx)
										}
									})
								})
							}
						})
					})
				}
				if len(visibleArchivedRooms) > 0 {
					ctl.renderArchivedRoomsSection(c, snap, visibleArchivedRooms, selectedRoomID, inSplitPane, searching)
				}
			})
		})
	})
}

func (ctl *Controller) renderArchivedRoomsSection(
	c *ui.Context,
	snap state.Snapshot,
	archivedRooms []api.RoomListItem,
	selectedRoomID string,
	inSplitPane bool,
	forceExpanded bool,
) {
	if len(archivedRooms) == 0 {
		return
	}
	t := c.Theme()
	ex := theme.Extra(t)
	ctl.mu.Lock()
	expanded := ctl.archivedExpanded || forceExpanded
	busyRoomID := ctl.archiveBusyRoomID
	ctl.mu.Unlock()

	toggleLabel := i18n.Tf("rooms.archived_section_toggle", map[string]any{"count": len(archivedRooms)})
	ui.Column(c.Key("sec_archived")).FillWidth().Gap(4).Padding(4, 0, 0, 0).Children(func() {
		chev := theme.IconChevronRight
		if expanded {
			chev = theme.IconChevronDown
		}
		hdr := ui.Row(c.Key("sec_archived_toggle")).FillWidth().MinHeight(theme.TouchTarget).Padding(4, 6).Radius(10).
			AlignItems(ui.Center).Gap(6).Role(ui.RoleButton).Label(toggleLabel)
		if hdr.Pressed() {
			hdr.Background(ex.MutedBg.Alpha(0.75))
		}
		hdr.Children(func() {
			theme.IconBox(c, 13, ex.TextSubtle, chev)
			theme.IconBox(c, 14, ex.TextSubtle, theme.IconIssueArchived)
			ui.Text(c, toggleLabel).FontSize(12.5).FontWeight(600).TextColor(t.TextMuted).NoWrap().MaxLines(1).Grow(1).Basis(0)
		})
		if hdr.Clicked() {
			components.HapticLight()
			ctl.mu.Lock()
			ctl.archivedExpanded = !ctl.archivedExpanded
			ctl.mu.Unlock()
		}
		if !expanded {
			return
		}
		components.GroupedCard(c, func() {
			for idx, rm := range archivedRooms {
				rm := rm
				if idx > 0 {
					components.InsetDivider(c, 68)
				}
				displayName := roomDisplayName(rm)
				selected := inSplitPane && selectedRoomID == rm.ID
				rowBg := t.Surface
				if selected {
					rowBg = ex.BrandTint
				}
				ui.Row(c.Key("archived_"+rm.ID)).FillWidth().Background(rowBg).AlignItems(ui.Center).Padding(4, 8, 4, 12).Gap(8).Children(func() {
					tapRow := ui.Row(c.Key("archived_open_" + rm.ID)).Grow(1).Basis(0).MinHeight(54).AlignItems(ui.Center).Gap(10).
						Role(ui.RoleButton).Label(i18n.Tf("rooms.archived_a11y_row", map[string]any{"name": displayName}))
					if tapRow.Pressed() {
						tapRow.Background(t.SurfacePressed)
					}
					tapRow.Children(func() {
						renderRoomAvatarMosaic(c, rm, false, nil, rowBg)
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
								ui.Text(c, displayName).FontSize(14.5).FontWeight(600).TextColor(t.TextMuted).MaxLines(1).Grow(1).Basis(0)
								components.StatusPill(c, i18n.T("rooms.archived_badge"), components.ToneNeutral)
							})
							if rm.LatestMessage != nil && strings.TrimSpace(rm.LatestMessage.RawMessage) != "" {
								ui.Text(c, rm.LatestMessage.Author.DisplayName+": "+rm.LatestMessage.RawMessage).
									FontSize(12.5).TextColor(ex.TextSubtle).MaxLines(1)
							}
						})
					})
					if tapRow.Clicked() {
						components.HapticLight()
						ctl.selectRoom(rm.ID, inSplitPane)
					}
					if canManageRoomArchive(snap, &rm, nil) {
						restoreBtn := components.CompactSecondaryButton(c, i18n.T("rooms.action.restore"), nil, busyRoomID == rm.ID)
						restoreBtn.Label(i18n.Tf("rooms.archived_restore_a11y", map[string]any{"name": displayName}))
						if restoreBtn.Clicked() {
							components.HapticLight()
							ctl.setRoomArchiveAsync(rm.ID, displayName, false, false)
						}
					}
				})
			}
		})
	})
}

func (ctl *Controller) setRoomArchiveAsync(roomID, roomName string, archived, closeInspector bool) {
	if strings.TrimSpace(roomID) == "" {
		return
	}
	ctl.mu.Lock()
	ctl.archiveBusyRoomID = roomID
	if closeInspector || ctl.inspectorRoomID == roomID {
		ctl.inspBusy = true
		ctl.inspError = ""
	}
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		_, err := ctl.store.SetRoomArchive(context.Background(), roomID, archived)
		ctl.store.EnqueueUI(func() {
			ctl.mu.Lock()
			if ctl.archiveBusyRoomID == roomID {
				ctl.archiveBusyRoomID = ""
			}
			if closeInspector || ctl.inspectorRoomID == roomID {
				ctl.inspBusy = false
			}
			if err != nil {
				msg := api.PresentError(err)
				if ctl.inspectorRoomID == roomID {
					ctl.inspError = msg
				}
				ctl.mu.Unlock()
				ctl.store.SetTransientError(msg)
				return
			}
			label := strings.TrimSpace(roomName)
			if label == "" {
				label = roomID
			}
			if archived {
				ctl.inlineNotice = i18n.Tf("rooms.toast_archived", map[string]any{"name": label})
				ctl.inlineUndoRoomID = roomID
				ctl.inlineUndoRoomName = label
			} else {
				ctl.inlineNotice = i18n.Tf("rooms.toast_restored", map[string]any{"name": label})
				ctl.inlineUndoRoomID = ""
				ctl.inlineUndoRoomName = ""
			}
			if closeInspector {
				ctl.inspectorOpen = false
			}
			ctl.mu.Unlock()
			if archived {
				ctl.store.SetStatusMessage(i18n.Tf("rooms.toast_archived", map[string]any{"name": label}))
			} else {
				ctl.store.SetStatusMessage(i18n.Tf("rooms.toast_restored", map[string]any{"name": label}))
			}
		})
	}()
}

func findRoomByID(snap state.Snapshot, roomID string) *api.RoomListItem {
	for i := range snap.Rooms {
		if snap.Rooms[i].ID == roomID {
			rm := snap.Rooms[i]
			return &rm
		}
	}
	return nil
}

func roomDisplayName(rm api.RoomListItem) string {
	if rm.Kind == "direct" && rm.DirectPeer != nil && strings.TrimSpace(rm.DirectPeer.DisplayName) != "" {
		return rm.DirectPeer.DisplayName
	}
	return rm.Name
}

func currentActorIDForTenant(snap state.Snapshot) string {
	if snap.Identity == nil || len(snap.Identity.Actors) == 0 {
		return ""
	}
	if snap.TenantID != "" {
		for _, a := range snap.Identity.Actors {
			if a.TenantID == snap.TenantID {
				return a.ID
			}
		}
		return ""
	}
	return snap.Identity.Actors[0].ID
}

func isActiveSideChat(rm *api.RoomListItem) bool {
	if rm == nil || rm.SideChatOfRoomID == nil || strings.TrimSpace(*rm.SideChatOfRoomID) == "" {
		return false
	}
	return rm.DirectPeerActive == nil || *rm.DirectPeerActive
}

func isCurrentActorRoomOwner(snap state.Snapshot, rm *api.RoomListItem, members []api.RoomMember) bool {
	myID := currentActorIDForTenant(snap)
	if myID != "" && len(members) > 0 {
		for _, m := range members {
			if m.Actor.ID == myID {
				return m.Role == "owner"
			}
		}
	}
	if rm != nil && rm.Kind == "direct" && rm.DirectPeerActive != nil && !*rm.DirectPeerActive {
		return true
	}
	if rm != nil && myID != "" && rm.CreatedBy.ID == myID {
		return true
	}
	return false
}

func canManageRoomArchive(snap state.Snapshot, rm *api.RoomListItem, members []api.RoomMember) bool {
	if rm == nil || isActiveSideChat(rm) || !api.IsArchivableRoom(rm.Kind, rm.DirectPeerActive) {
		return false
	}
	return isCurrentActorRoomOwner(snap, rm, members)
}

func renderRoomAvatarMosaic(c *ui.Context, rm api.RoomListItem, working bool, bgTasks []api.TenantRunningTask, haloBg ui.Color) {
	t := c.Theme()
	ex := theme.Extra(t)
	wrap := ui.Box(c).Size(46, 46).Shrink(0)
	if working || len(bgTasks) > 0 {
		dotCol := ex.Brand
		if !working {
			dotCol = t.Success
			if allTasksWaitingApproval(bgTasks) {
				dotCol = t.Warning
			}
		}
		wrap.DrawOver(func(p *ui.Painter, r ui.Rect) {
			dot := float32(9.5)
			cx := r.X + r.W - 4
			cy := r.Y + r.H - 4
			p.Fill(ui.Rect{X: cx - dot/2 - 2.2, Y: cy - dot/2 - 2.2, W: dot + 4.4, H: dot + 4.4}, haloBg, (dot+4.4)/2)
			p.Fill(ui.Rect{X: cx - dot/2, Y: cy - dot/2, W: dot, H: dot}, dotCol, dot/2)
		})
	}
	wrap.Children(func() {
		if rm.Kind == "direct" || len(rm.MemberPreview) <= 1 {
			name := roomDisplayName(rm)
			if rm.Kind != "direct" && len(rm.MemberPreview) == 1 && strings.TrimSpace(rm.MemberPreview[0].DisplayName) != "" {
				name = rm.MemberPreview[0].DisplayName
			}
			components.AvatarBadge(c, name, 46)
			return
		}
		// Overlapping circular duo-avatar cluster using crisp single-letter initials
		// and a canvas cutout ring so overlapping circles never clip multi-letter text.
		firstInitial := singleAvatarRune(rm.MemberPreview[0].DisplayName)
		secondInitial := singleAvatarRune(rm.MemberPreview[1].DisplayName)
		ui.Box(c).Size(46, 46).Children(func() {
			ui.Row(c).Absolute().Left(0).Top(0).Size(30, 30).Radius(15).
				Background(theme.AvatarColor(rm.MemberPreview[0].DisplayName)).
				AlignItems(ui.Center).Justify(ui.Center).Children(func() {
				ui.Text(c, firstInitial).FontSize(12).FontWeight(600).TextColor(ex.OnAvatar).NoWrap()
			})
			ui.Row(c).Absolute().Right(0).Bottom(0).Size(32, 32).Radius(16).Background(haloBg).
				Padding(2, 2).AlignItems(ui.Center).Justify(ui.Center).Children(func() {
				ui.Row(c).Size(28, 28).Radius(14).
					Background(theme.AvatarColor(rm.MemberPreview[1].DisplayName)).
					AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(c, secondInitial).FontSize(11.5).FontWeight(600).TextColor(ex.OnAvatar).NoWrap()
				})
			})
		})
	})
}

func singleAvatarRune(name string) string {
	for _, r := range strings.TrimSpace(name) {
		return strings.ToUpper(string(r))
	}
	return "?"
}

func (ctl *Controller) viewCatchUpSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.catchUpOpen, mobile.SheetOptions{
		Detents: []float32{0.65, 0.92},
		Label:   i18n.T("rooms.catch_up"),
	}, func() {
		var unread []api.RoomListItem
		for _, rm := range snap.Rooms {
			if rm.ArchivedAt == nil && rm.Kind != "thread" && rm.UnreadMessageCount > 0 {
				unread = append(unread, rm)
			}
		}
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, layout.Of(c).SheetMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(10).Children(func() {
					ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Text(c, i18n.T("rooms.catch_up")).FontSize(18).Bold().TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
						if len(unread) > 0 {
							markBtn := components.CompactSecondaryButton(c, i18n.T("rooms.catchup_mark_all"), theme.IconCheck, false)
							if markBtn.Clicked() {
								components.HapticSuccess()
								go func() { _ = ctl.store.MarkAllRoomsRead(context.Background()) }()
								ctl.catchUpOpen = false
							}
						}
					})
					if len(unread) == 0 {
						components.EmptyState(c, theme.IconCheck, i18n.T("rooms.catchup_done_title"),
							i18n.T("rooms.catchup_done_body"), i18n.T("common.done"), func() {
								ctl.catchUpOpen = false
							})
						return
					}
					for _, rm := range unread {
						rm := rm
						preview := ""
						if rm.LatestMessage != nil {
							preview = rm.LatestMessage.Author.DisplayName + ": " + rm.LatestMessage.RawMessage
						}
						components.SectionCard(c, roomDisplayName(rm), i18n.Tf("rooms.catchup_unread_msg", map[string]any{"count": rm.UnreadMessageCount}), func() {
							btn := components.CompactPrimaryButton(c, i18n.T("rooms.catchup_jump"), nil, false)
							if btn.Clicked() {
								ctl.catchUpOpen = false
								ctl.OpenRoom(rm.ID)
							}
						}, func() {
							if preview != "" {
								ui.Text(c, preview).FontSize(13).LineHeight(1.35).TextColor(t.TextMuted).MaxLines(2)
							}
						})
					}
				})
			})
		})
	})
}

func (ctl *Controller) viewLeaveConfirmSheet(c *ui.Context) {
	ctl.mu.Lock()
	roomID := ctl.leaveConfirmRoomID
	roomName := ctl.leaveConfirmRoomName
	ctl.mu.Unlock()
	if roomID == "" {
		ctl.leaveConfirmOpen = false
		return
	}
	components.ActionSheet(c, &ctl.leaveConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.Tf("rooms.leave_confirm_title", map[string]any{"name": roomName}),
		Message: i18n.T("rooms.leave_confirm_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("rooms.leave_confirm_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			go func() { _ = ctl.store.SetRoomParticipation(context.Background(), roomID, "left") }()
		},
	})
}

func (ctl *Controller) viewNewRoomSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.newRoomOpen, mobile.SheetOptions{
		Detents: []float32{0.72, 0.92},
		Label:   i18n.T("rooms.new_modal_a11y"),
	}, func() {
		ctl.mu.Lock()
		mode := ctl.newRoomMode
		creating := ctl.creatingRoom
		newErr := ctl.newRoomErr
		ctl.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, layout.Of(c).SheetMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(12).Children(func() {
					ui.Text(c, i18n.T("rooms.new_modal_title")).FontSize(18).Bold().TextColor(t.Text)
					if components.SegmentedControl(c, &mode, i18n.T("rooms.new_kind_group"), i18n.T("rooms.new_kind_dm")) {
						ctl.mu.Lock()
						ctl.newRoomMode = mode
						ctl.newRoomErr = ""
						ctl.mu.Unlock()
					}
					if newErr != "" {
						components.ErrorInline(c, newErr, nil)
					}

					if mode == 0 {
						nameField := components.FormField(c, i18n.T("rooms.new_name_label"), i18n.T("rooms.new_name_placeholder"), &ctl.newRoomName, false)
						if nameField.Changed() && newErr != "" {
							ctl.mu.Lock()
							ctl.newRoomErr = ""
							ctl.mu.Unlock()
						}
						components.FormField(c, i18n.T("rooms.new_desc_label"), i18n.T("rooms.new_desc_placeholder"), &ctl.newRoomDesc, false)
						if len(snap.Actors) > 0 {
							ui.Text(c, i18n.T("rooms.invite_members")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
							for _, act := range snap.Actors {
								act := act
								checked := ctl.selectedPeers[act.ID]
								chk := ui.Checkbox(c.Key(act.ID), &checked, act.DisplayName+" ("+i18n.ActorRoleLabel(act.Kind)+")").MinHeight(theme.TouchTarget)
								if chk.Changed() {
									ctl.selectedPeers[act.ID] = checked
								}
							}
						}
						btn := components.PrimaryTouchButton(c, i18n.T("rooms.create_room_btn"), creating || strings.TrimSpace(ctl.newRoomName) == "")
						btn.FillWidth()
						if btn.Clicked() {
							name := strings.TrimSpace(ctl.newRoomName)
							desc := strings.TrimSpace(ctl.newRoomDesc)
							var memberIDs []string
							for id, on := range ctl.selectedPeers {
								if on {
									memberIDs = append(memberIDs, id)
								}
							}
							ctl.mu.Lock()
							ctl.creatingRoom = true
							ctl.newRoomErr = ""
							ctl.mu.Unlock()
							go func() {
								rm, err := ctl.store.CreateRoom(context.Background(), name, desc, memberIDs)
								ctl.store.EnqueueUI(func() {
									ctl.mu.Lock()
									ctl.creatingRoom = false
									if err == nil {
										ctl.newRoomName = ""
										ctl.newRoomDesc = ""
										ctl.newRoomErr = ""
										ctl.selectedPeers = map[string]bool{}
										ctl.newRoomOpen = false
										ctl.inlineNotice = i18n.Tf("rooms.toast.created", map[string]any{"name": rm.Name})
									} else {
										ctl.newRoomErr = api.PresentError(err)
									}
									ctl.mu.Unlock()
									if err != nil {
										components.HapticWarning()
									} else {
										ctl.OpenRoom(rm.ID)
									}
								})
							}()
						}
					} else {
						ui.Text(c, i18n.T("rooms.dm_select_hint")).FontSize(13).TextColor(t.TextMuted)
						components.GroupedCard(c, func() {
							for idx, act := range snap.Actors {
								act := act
								if idx > 0 {
									components.InsetDivider(c, 58)
								}
								row := ui.Row(c.Key("dm_"+act.ID)).FillWidth().MinHeight(56).Padding(10, 14).Gap(10).
									Background(t.Surface).AlignItems(ui.Center).
									Role(ui.RoleButton).Label(i18n.Tf("rooms.dm_a11y", map[string]any{"name": act.DisplayName}))
								if row.Pressed() {
									row.Background(t.SurfacePressed)
								}
								row.Children(func() {
									components.AvatarBadge(c, act.DisplayName, 36)
									ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
										ui.Text(c, act.DisplayName).FontSize(14.5).FontWeight(600).TextColor(t.Text)
										ui.Text(c, i18n.ActorRoleLabel(act.Kind)).FontSize(12).TextColor(t.TextMuted)
									})
									theme.IconBox(c, 16, theme.Extra(t).TextSubtle, theme.IconChevronRight)
								})
								if row.Clicked() && !creating {
									ctl.mu.Lock()
									ctl.creatingRoom = true
									ctl.newRoomErr = ""
									ctl.mu.Unlock()
									go func() {
										rm, err := ctl.store.OpenDirectRoom(context.Background(), act.ID)
										ctl.store.EnqueueUI(func() {
											ctl.mu.Lock()
											ctl.creatingRoom = false
											if err == nil {
												ctl.newRoomErr = ""
												ctl.newRoomOpen = false
											} else {
												ctl.newRoomErr = api.PresentError(err)
											}
											ctl.mu.Unlock()
											if err != nil {
												components.HapticWarning()
											} else {
												ctl.OpenRoom(rm.ID)
											}
										})
									}()
								}
							}
						})
					}
				})
			})
		})
	})
}

func (ctl *Controller) ensureRoomLoaded(roomID string) {
	if roomID == "" {
		return
	}
	ctl.mu.Lock()
	already := ctl.loadedRooms[roomID]
	ctl.loadedRooms[roomID] = true
	ctl.mu.Unlock()
	if !already {
		go func() {
			_ = ctl.store.LoadRoomMessages(context.Background(), roomID, false)
			_ = ctl.store.MarkRoomRead(context.Background(), roomID)
		}()
	}
}

func (ctl *Controller) swipeStateFor(roomID string) *mobile.SwipeState {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	st, ok := ctl.swipeStates[roomID]
	if !ok {
		st = &mobile.SwipeState{}
		ctl.swipeStates[roomID] = st
	}
	return st
}

func (ctl *Controller) decisionStateFor(decisionID string) *components.DecisionCardState {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	st, ok := ctl.decisionStates[decisionID]
	if !ok {
		st = &components.DecisionCardState{}
		ctl.decisionStates[decisionID] = st
	}
	return st
}

func allTasksWaitingApproval(tasks []api.TenantRunningTask) bool {
	if len(tasks) == 0 {
		return false
	}
	for _, task := range tasks {
		if !task.IsWaitingForApproval() {
			return false
		}
	}
	return true
}

func roomRunningTasksBadge(tasks []api.TenantRunningTask) (string, components.Tone) {
	allWaiting := allTasksWaitingApproval(tasks)
	var earliest time.Time
	for _, task := range tasks {
		if !task.StartedAt.IsZero() && (earliest.IsZero() || task.StartedAt.Before(earliest)) {
			earliest = task.StartedAt
		}
	}
	tone := components.ToneSuccess
	if allWaiting {
		tone = components.ToneWarning
	}
	args := map[string]any{"count": len(tasks)}
	if !earliest.IsZero() {
		sec := int64(time.Since(earliest).Seconds())
		if sec < 0 {
			sec = 0
		}
		args["elapsed"] = i18n.FormatElapsed(sec)
		if allWaiting {
			return i18n.Tf("rooms.bg_tasks_waiting_elapsed", args), tone
		}
		return i18n.Tf("rooms.bg_tasks_running_elapsed", args), tone
	}
	if allWaiting {
		return i18n.Tf("rooms.bg_tasks_waiting", args), tone
	}
	return i18n.Tf("rooms.bg_tasks_running", args), tone
}

func buildVisibleRoomSections(snap state.Snapshot, filter int, query string) []state.RoomSection {
	filtered := filterRoomsByQuery(filterRoomsByTab(snap.Rooms, snap, filter), query)
	isFiltered := filter != 0 || strings.TrimSpace(query) != ""
	tasksByRoom := snap.RunningTasksByRoom
	if tasksByRoom == nil && len(snap.RunningTasks) > 0 {
		tasksByRoom = state.GroupRunningTasksByRoom(snap.RunningTasks)
	}
	return state.BuildRoomSections(state.RoomSectionBuildParams{
		Rooms:              filtered,
		Organization:       snap.RoomOrganization,
		WorkingRoomIDs:     snap.WorkingRoomIDs,
		RunningTasksByRoom: tasksByRoom,
		IsFiltered:         isFiltered,
		FilterRunningOnly:  filter == 2,
	})
}

func filterRoomsByTab(rooms []api.RoomListItem, snap state.Snapshot, filter int) []api.RoomListItem {
	out := make([]api.RoomListItem, 0, len(rooms))
	for _, rm := range rooms {
		if rm.Kind == "thread" || rm.ArchivedAt != nil {
			continue
		}
		switch filter {
		case 1:
			if rm.UnreadMessageCount <= 0 {
				continue
			}
		case 2:
			if !snap.HasRoomRunningActivity(rm.ID) {
				continue
			}
		case 3:
			if rm.Kind != "direct" {
				continue
			}
		case 4:
			if rm.Kind == "direct" {
				continue
			}
		}
		out = append(out, rm)
	}
	return out
}

func filterRoomsByQuery(rooms []api.RoomListItem, query string) []api.RoomListItem {
	needle := strings.ToLower(strings.TrimSpace(query))
	if needle == "" {
		return rooms
	}
	out := make([]api.RoomListItem, 0, len(rooms))
	for _, rm := range rooms {
		hay := strings.ToLower(roomDisplayName(rm) + " " + rm.Name)
		if rm.Description != nil {
			hay += " " + strings.ToLower(*rm.Description)
		}
		if rm.LatestMessage != nil {
			hay += " " + strings.ToLower(rm.LatestMessage.Author.DisplayName+" "+rm.LatestMessage.RawMessage)
		}
		if strings.Contains(hay, needle) {
			out = append(out, rm)
		}
	}
	return out
}

func countUnreadRooms(rooms []api.RoomListItem) int {
	n := 0
	for _, rm := range rooms {
		if rm.ArchivedAt != nil || rm.Kind == "thread" {
			continue
		}
		if rm.UnreadMessageCount > 0 {
			n++
		}
	}
	return n
}

func roomTitle(snap state.Snapshot, roomID string) string {
	for _, rm := range snap.Rooms {
		if rm.ID == roomID {
			return roomDisplayName(rm)
		}
	}
	return i18n.T("rooms.title.room_fallback")
}
