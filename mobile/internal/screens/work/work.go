// Package work implements Tab 3 (Work): Issues & Tasks, Scheduled Routines,
// and offline-resilient Pocket Notes with SQLite outbox durability.
package work

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Segment indices for Tab 3.
const (
	SegmentIssues   = 0
	SegmentRoutines = 1
	SegmentPocket   = 2
)

// Deps supplies host services and navigation callbacks for the Work tab.
type Deps struct {
	Store          *state.AppStore
	Client         *api.Client
	Cache          *cache.Store
	TenantID       string
	CurrentActorID string
	Online         func() bool
	OnOpenRoom     func(roomID string)
	ShowToast      func(msg string)
	OnNotify       func()
}

// PocketSaveState describes the durability state of Today's Pocket Note.
type PocketSaveState string

const (
	PocketStateSaved        PocketSaveState = "saved"
	PocketStateSaving       PocketSaveState = "saving"
	PocketStateSavedOffline PocketSaveState = "saved_offline"
	PocketStateConflict     PocketSaveState = "conflict"
	PocketStateError        PocketSaveState = "error"
)

// Screen owns state and rendering for Tab 3 (Work).
type Screen struct {
	deps Deps

	mu                    sync.Mutex
	closed                bool
	pending               []func()
	workItems             []api.WorkItem
	routines              []api.Routine
	pocketNotes           []api.PocketNoteRecord
	pocketToday           string
	rooms                 []api.RoomListItem
	actors                []api.Actor
	loading               bool
	syncError             string
	outboxPending         int
	memOutbox             []pocketOutboxJob
	pocketMu              sync.Mutex // serializes all Pocket Note disk/network saves and outbox drains
	pocketPending         *pocketSaveReq
	pocketWake            chan struct{}
	workerCancel          context.CancelFunc
	pocketSaveSeq         uint64
	pocketSavedSeq        uint64
	pocketState           PocketSaveState
	pocketLastErr         string
	pocketServerTxt       string
	pocketServerUpdatedAt *string     // nil: unknown, "": empty day on server, RFC3339Nano: stored updated_at
	pocketDirtyFlag       bool        // mutex-protected mirror of unsynced local edits / pending conflict
	pocketDebounceTimer   *time.Timer // coalesces rapid keystrokes before persisting
	pocketDebouncePending bool
	pocketDebounceText    string

	// UI-thread-only state (never mutated directly from background goroutines).
	segment int
	scroll  [3]ui.ScrollState

	// Issues state & sheets.
	issueFilter        int // 0: Active, 1: Mine, 2: Open, 3: In Progress, 4: Waiting, 5: Resolved, 6: Archived
	createSheetOpen    bool
	createBusy         bool
	createError        string
	createKind         int // 0: Issue, 1: Task
	createPriority     int // 0: Low, 1: Medium, 2: High, 3: Urgent
	createTitle        string
	createDesc         string
	createOriginRoomID string
	createAssigneeIDs  map[string]bool

	detailOpen            bool
	detailItemID          string
	detailLoadGen         uint64
	detailItem            *api.WorkItem
	detailComments        []api.WorkItemComment
	detailTimeline        []api.WorkItemTimelineEntry
	detailTaskExec        *api.TaskExecutionProjection
	detailTaskConv        *api.TaskConversation
	detailTaskRuns        *api.TaskRuntimePresentationRunPage
	detailBusy            bool
	detailError           string
	transitionSheet       bool
	assigneeSheet         bool
	editSheetOpen         bool
	editBusy              bool
	editError             string
	editTitle             string
	editDesc              string
	editPriority          int
	commentDraft          string
	editingCommentID      string
	editingCommentVer     int64
	editingCommentBody    string
	commentDelOpen        bool
	commentDelWorkItemID  string
	commentDelItem        *api.WorkItemComment
	assigneeDelOpen       bool
	assigneeDelWorkItemID string
	assigneeDelActorID    string
	assigneeDelActorName  string

	// Routines state & sheets.
	routineRoomFilter    string // "" = All Rooms
	routineBusyID        string
	routineRunBusyID     string
	routineError         string
	routineSheetOpen     bool
	routineEditingID     string
	routineEditingRev    int64
	routineSaving        bool
	routineSaveErr       string
	routineFormRoomID    string
	routineFormName      string
	routineFormInstr     string
	routineFormKind      int // 0: daily, 1: weekly, 2: every_n_hours, 3: every_n_minutes, 4: once
	routineFormHourIdx   int
	routineFormMinIdx    int
	routineFormIntvIdx   int
	routineFormTZIdx     int
	routineFormTZOptions []string
	routineFormTime      uiRoutineTime
	routineWeekdays      [7]bool
	routineDeleteSheet   bool
	routineDeleteItem    *api.Routine

	// Pocket Notes UI state.
	pocketDraft               string
	pocketDirty               bool
	pocketExpandedDate        string
	pocketDeleteSheet         bool
	pocketDeleteDate          string
	pocketConflictPreviewOpen bool
	pocketConflictConfirmOpen bool
	pocketConflictConfirmKind string // "reload" or "keep_mine"
	pocketActionErr           string
	pocketSendBusy            bool
	pocketStructureBusy       bool
	pocketStructured          *edgemodel.StructuredPocketNote
}

// New constructs a Work screen controller and starts its serialized Pocket Note worker.
func New(deps Deps) *Screen {
	workerCtx, cancel := context.WithCancel(context.Background())
	s := &Screen{
		deps:               deps,
		pocketWake:         make(chan struct{}, 1),
		workerCancel:       cancel,
		pocketState:        PocketStateSaved,
		createPriority:     1,
		createAssigneeIDs:  map[string]bool{},
		routineFormIntvIdx: 1,
	}
	s.initRoutineDefaults()
	s.hydrateOfflineCache(context.Background())
	go s.runPocketWorker(workerCtx)
	return s
}

// Close stops background workers owned by the Work screen.
func (s *Screen) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	if s.pocketDebounceTimer != nil {
		s.pocketDebounceTimer.Stop()
		s.pocketDebounceTimer = nil
	}
	s.pocketDebouncePending = false
	cancel := s.workerCancel
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// SelectSegment switches between Issues (0), Routines (1), and Pocket (2).
func (s *Screen) SelectSegment(idx int) {
	if idx < SegmentIssues || idx > SegmentPocket {
		return
	}
	if idx != SegmentPocket {
		s.flushPocketDebounce()
	}
	s.enqueueUI(func() {
		s.segment = idx
	})
}

// ActiveSegment returns the currently selected segment index (for UI tests).
func (s *Screen) ActiveSegment() int {
	s.drainPending()
	return s.segment
}

// BadgeCount returns active open/in-progress/waiting work items plus pending offline pocket note writes.
func (s *Screen) BadgeCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := s.outboxPending + len(s.memOutbox)
	for _, wi := range s.workItems {
		if wi.ArchivedAt == nil && (wi.State == "open" || wi.State == "in_progress" || wi.State == "waiting") {
			n++
		}
	}
	return n
}

// OpenWorkItemByID switches to the Issues segment and opens the detail sheet for workItemID.
func (s *Screen) OpenWorkItemByID(workItemID string) {
	workItemID = strings.TrimSpace(workItemID)
	s.enqueueUI(func() {
		s.segment = SegmentIssues
		if workItemID == "" {
			return
		}
		s.syncStoreFallback()
		s.mu.Lock()
		items := append([]api.WorkItem(nil), s.workItems...)
		s.mu.Unlock()
		for _, wi := range items {
			if wi.ID == workItemID {
				s.openWorkItemDetail(wi)
				return
			}
		}
		if cs := s.cacheStore(); cs != nil {
			if cached, err := cs.ListWorkItems(context.Background(), s.tenantID()); err == nil {
				for _, wi := range cached {
					if wi.ID == workItemID {
						s.replaceWorkItem(wi)
						s.openWorkItemDetail(wi)
						return
					}
				}
			}
		}
		if cl := s.client(); cl != nil {
			s.detailLoadGen++
			gen := s.detailLoadGen
			go func() {
				if wi, err := cl.GetWorkItem(context.Background(), workItemID); err == nil {
					s.enqueueUI(func() {
						s.replaceWorkItem(wi)
						if s.detailLoadGen != gen {
							return
						}
						s.openWorkItemDetail(wi)
					})
				}
			}()
		}
	})
}

// OpenPocketNoteByDate switches to the Pocket Notes segment and focuses noteDate.
func (s *Screen) OpenPocketNoteByDate(noteDate string) {
	noteDate = strings.TrimSpace(noteDate)
	if _, after, ok := strings.Cut(noteDate, ":"); ok && strings.TrimSpace(after) != "" {
		noteDate = strings.TrimSpace(after)
	}
	s.enqueueUI(func() {
		s.segment = SegmentPocket
		if noteDate != "" && noteDate != s.pocketToday {
			s.pocketExpandedDate = noteDate
		}
	})
}

// OpenRoutineByID switches to the Routines segment, optionally filters by roomID,
// and opens the matching routine editor when found.
func (s *Screen) OpenRoutineByID(routineID, roomID string) {
	routineID = strings.TrimSpace(routineID)
	roomID = strings.TrimSpace(roomID)
	s.enqueueUI(func() {
		s.segment = SegmentRoutines
		if roomID != "" {
			s.routineRoomFilter = roomID
		}
		if routineID == "" {
			return
		}
		s.syncStoreFallback()
		s.mu.Lock()
		routines := append([]api.Routine(nil), s.routines...)
		s.mu.Unlock()
		for _, rt := range routines {
			if rt.ID == routineID {
				s.openEditRoutineSheet(rt)
				return
			}
		}
		if cs := s.cacheStore(); cs != nil {
			if cached, err := cs.ListRoutines(context.Background()); err == nil {
				for _, rt := range cached {
					if rt.ID == routineID {
						s.mu.Lock()
						s.routines = append([]api.Routine{rt}, s.routines...)
						s.mu.Unlock()
						s.openEditRoutineSheet(rt)
						return
					}
				}
			}
		}
	})
}

// Refresh syncs Work Items, Routines, Pocket Notes, Rooms, and Actors from TeamHub
// and drains any pending offline Pocket Note outbox mutations.
func (s *Screen) Refresh(ctx context.Context) {
	client := s.client()
	tenantID := s.tenantID()
	if client == nil || tenantID == "" {
		s.hydrateOfflineCache(ctx)
		return
	}

	s.mu.Lock()
	s.loading = true
	s.syncError = ""
	s.mu.Unlock()
	s.notify()

	// Sync offline Pocket Note outbox first so server catches up before reading.
	var pocketSyncErr error
	if s.isOnline() {
		pocketSyncErr = s.SyncPocketOutbox(ctx)
	}

	var firstErr error
	var rooms []api.RoomListItem
	if rp, err := client.ListRooms(ctx, tenantID, 50, ""); err == nil {
		rooms = rp.Items
		if cs := s.cacheStore(); cs != nil {
			_ = cs.UpsertRooms(ctx, rooms)
		}
	} else {
		firstErr = err
	}

	if ap, err := client.ListActors(ctx, tenantID, 50, ""); err == nil {
		s.mu.Lock()
		s.actors = ap.Items
		s.mu.Unlock()
		if cs := s.cacheStore(); cs != nil {
			_ = cs.UpsertActors(ctx, ap.Items)
		}
	}

	var workItems []api.WorkItem
	if wp, err := client.ListWorkItemsFiltered(ctx, tenantID, api.WorkItemListOptions{Limit: 100}); err == nil {
		workItems = wp.Items
		if archPage, aErr := client.ListWorkItemsFiltered(ctx, tenantID, api.WorkItemListOptions{
			Archived: boolPtr(true),
			Limit:    50,
		}); aErr == nil {
			workItems = mergeWorkItems(workItems, archPage.Items)
		}
		if cs := s.cacheStore(); cs != nil {
			_ = cs.UpsertWorkItems(ctx, workItems)
		}
	} else if firstErr == nil {
		firstErr = err
	}

	// Collect routines across all known rooms (or store rooms).
	roomPool := rooms
	if len(roomPool) == 0 && s.deps.Store != nil {
		roomPool = s.deps.Store.Snapshot().Rooms
	}
	var allRoutines []api.Routine
	for _, rm := range roomPool {
		if rts, err := client.ListRoomRoutines(ctx, rm.ID); err == nil {
			allRoutines = append(allRoutines, rts...)
		}
	}
	if cs := s.cacheStore(); cs != nil && len(allRoutines) > 0 {
		_ = cs.UpsertRoutines(ctx, allRoutines)
	}

	var pocketOK bool
	var pocketApplyToday bool
	var pocketTodayText string
	var pocketNextUpdatedAt *string
	s.mu.Lock()
	pocketStartSeq := s.pocketSaveSeq
	s.mu.Unlock()
	if np, err := client.ListPocketNotesC2(ctx, tenantID, 30, ""); err == nil {
		pocketOK = true
		s.pocketMu.Lock()
		s.mu.Lock()
		protected := s.isPocketProtectedLocked(pocketSyncErr) || s.pocketSaveSeq != pocketStartSeq
		today := np.Today
		if today == "" {
			today = s.pocketToday
		}
		if s.pocketToday == "" && np.Today != "" {
			s.pocketToday = np.Today
		}
		if protected {
			// Preserve today's unsynced/conflicted local draft and its expected_updated_at
			// precondition, while still refreshing past days cleanly.
			var localToday *api.PocketNoteRecord
			for i := range s.pocketNotes {
				if s.pocketNotes[i].Date == today && today != "" {
					cp := s.pocketNotes[i]
					localToday = &cp
					break
				}
			}
			merged := make([]api.PocketNoteRecord, 0, len(np.Items)+1)
			if localToday != nil {
				merged = append(merged, *localToday)
			}
			pastCache := make([]api.PocketNote, 0, len(np.Items))
			for _, it := range np.Items {
				if it.Date == today && today != "" {
					s.pocketServerTxt = it.Text
					continue
				}
				merged = append(merged, it)
				pastCache = append(pastCache, it.ToPocketNote())
			}
			s.pocketNotes = merged
			s.mu.Unlock()
			if cs := s.cacheStore(); cs != nil && len(pastCache) > 0 {
				_ = cs.UpsertPocketNotes(ctx, tenantID, pastCache)
			}
		} else {
			pocketApplyToday = true
			s.pocketNotes = np.Items
			if np.Today != "" {
				s.pocketToday = np.Today
			}
			effectiveToday := s.pocketToday
			foundToday := false
			for _, it := range np.Items {
				if it.Date == effectiveToday || (effectiveToday == "" && it.Date != "") {
					foundToday = true
					pocketTodayText = it.Text
					if it.Text == "" {
						empty := ""
						pocketNextUpdatedAt = &empty
					} else if !it.UpdatedAt.IsZero() {
						ts := it.UpdatedAt.UTC().Format(time.RFC3339Nano)
						pocketNextUpdatedAt = &ts
					}
					break
				}
			}
			if !foundToday {
				pocketTodayText = ""
				empty := ""
				pocketNextUpdatedAt = &empty
			}
			s.mu.Unlock()
			if cs := s.cacheStore(); cs != nil {
				conv := make([]api.PocketNote, 0, len(np.Items)+1)
				for _, it := range np.Items {
					conv = append(conv, it.ToPocketNote())
				}
				if !foundToday && effectiveToday != "" {
					conv = append(conv, api.PocketNote{NoteDate: effectiveToday, Body: ""})
				}
				_ = cs.UpsertPocketNotes(ctx, tenantID, conv)
			}
		}
		s.pocketMu.Unlock()
	}

	s.mu.Lock()
	s.loading = false
	if len(rooms) > 0 {
		s.rooms = rooms
	}
	if len(workItems) > 0 || firstErr == nil {
		s.workItems = workItems
	}
	if len(allRoutines) > 0 || len(roomPool) > 0 {
		s.routines = allRoutines
	}
	if firstErr != nil {
		s.syncError = api.PresentError(firstErr)
	} else {
		s.syncError = ""
	}
	s.mu.Unlock()

	s.enqueueUI(func() {
		if !s.pocketDirty && pocketOK && pocketApplyToday {
			s.mu.Lock()
			if !s.isPocketProtectedLocked(nil) && s.pocketSaveSeq == pocketStartSeq {
				s.pocketDraft = pocketTodayText
				s.pocketServerTxt = pocketTodayText
				s.pocketServerUpdatedAt = cloneStringPtr(pocketNextUpdatedAt)
			}
			s.mu.Unlock()
		}
		if s.detailOpen && s.detailItemID != "" {
			s.syncDetailItemFromSlice()
		}
	})
	s.notify()
}

// View renders Tab 3 (Work) inside a scrollable container and sheet overlays.
func (s *Screen) View(c *ui.Context) {
	s.drainPending()
	s.syncStoreFallback()

	t := c.Theme()
	m := layout.Of(c)
	s.mu.Lock()
	loading := s.loading
	syncErr := s.syncError
	s.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		// Seamless editorial segmented control header.
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(8, 14, 6, 14).Gap(8).Shrink(0).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					segWrap := ui.Column(c).Grow(1).Basis(0)
					segWrap.Children(func() {
						prevSeg := s.segment
						if components.SegmentedControl(c, &s.segment,
							i18n.T("work.tab.issues"),
							i18n.T("work.tab.routines"),
							i18n.T("work.tab.pocket")) && prevSeg == SegmentPocket && s.segment != SegmentPocket {
							s.flushPocketDebounce()
						}
					})
					refreshLabel := i18n.T("common.sync")
					if loading {
						refreshLabel = i18n.T("common.syncing")
					}
					refBtn := components.CompactIconButton(c, refreshLabel, theme.IconRefresh, loading)
					if refBtn.Clicked() {
						go s.Refresh(context.Background())
					}
				})
				if syncErr != "" {
					components.ErrorInline(c, syncErr, func() {
						go s.Refresh(context.Background())
					})
				}
			})
		})

		// Each segment keeps its own ScrollState across switches.
		switch s.segment {
		case SegmentIssues:
			s.viewIssuesSegment(c)
		case SegmentRoutines:
			s.viewRoutinesSegment(c)
		case SegmentPocket:
			s.viewPocketSegment(c)
		}
	})

	// Modal bottom sheets & action sheets.
	s.viewCreateWorkItemSheet(c)
	s.viewWorkItemDetailSheet(c)
	s.viewRemoveAssigneeConfirm(c)
	s.viewDeleteCommentConfirm(c)
	s.viewWorkItemEditSheet(c)
	s.viewTransitionActionSheet(c)
	s.viewAssigneeSheet(c)
	s.viewRoutineFormSheet(c)
	s.viewRoutineDeleteActionSheet(c)
	s.viewPocketConflictConfirmSheet(c)
	s.viewPocketDeleteActionSheet(c)
}

func (s *Screen) enqueueUI(fn func()) {
	if fn == nil {
		return
	}
	s.mu.Lock()
	s.pending = append(s.pending, fn)
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) drainPending() {
	s.mu.Lock()
	if len(s.pending) == 0 {
		s.mu.Unlock()
		return
	}
	jobs := s.pending
	s.pending = nil
	s.mu.Unlock()
	for _, fn := range jobs {
		fn()
	}
}

func (s *Screen) syncStoreFallback() {
	if s.deps.Store == nil {
		return
	}
	snap := s.deps.Store.Snapshot()
	s.mu.Lock()
	if len(s.workItems) == 0 && len(snap.WorkItems) > 0 {
		s.workItems = append([]api.WorkItem(nil), snap.WorkItems...)
	}
	if len(s.routines) == 0 && len(snap.Routines) > 0 {
		s.routines = append([]api.Routine(nil), snap.Routines...)
	}
	if len(s.rooms) == 0 && len(snap.Rooms) > 0 {
		s.rooms = append([]api.RoomListItem(nil), snap.Rooms...)
	}
	if len(s.actors) == 0 && len(snap.Actors) > 0 {
		s.actors = append([]api.Actor(nil), snap.Actors...)
	}
	if len(s.pocketNotes) == 0 && len(snap.PocketNotes) > 0 {
		for _, pn := range snap.PocketNotes {
			s.pocketNotes = append(s.pocketNotes, api.PocketNoteRecord{
				Date:      pn.NoteDate,
				Text:      pn.Body,
				UpdatedAt: pn.UpdatedAt,
			})
		}
	}
	s.mu.Unlock()
}

func (s *Screen) hydrateOfflineCache(ctx context.Context) {
	cs := s.cacheStore()
	if cs == nil {
		return
	}
	tenantID := s.tenantID()
	wis, _ := cs.ListWorkItems(ctx, tenantID)
	notes, _ := cs.ListPocketNotes(ctx, tenantID)
	rooms, _ := cs.ListRooms(ctx, tenantID)
	outbox, _ := cs.ListOutbox(ctx)

	var pocketPending int
	var hasOutboxDraft bool
	var latestOutboxPayload pocketOutboxPayload
	for _, item := range outbox {
		if item.Kind == "pocket_note.put" {
			pocketPending++
			var pl pocketOutboxPayload
			if json.Unmarshal([]byte(item.PayloadJSON), &pl) == nil {
				hasOutboxDraft = true
				latestOutboxPayload = pl
			}
		}
	}

	s.mu.Lock()
	if len(wis) > 0 && len(s.workItems) == 0 {
		s.workItems = wis
	}
	if len(rooms) > 0 && len(s.rooms) == 0 {
		s.rooms = rooms
	}
	if len(notes) > 0 && len(s.pocketNotes) == 0 {
		for _, n := range notes {
			if n.Body == "" {
				continue
			}
			s.pocketNotes = append(s.pocketNotes, api.PocketNoteRecord{
				Date: n.NoteDate, Text: n.Body, UpdatedAt: n.UpdatedAt,
			})
		}
	}
	if hasOutboxDraft && latestOutboxPayload.Date != "" && s.pocketToday == "" {
		s.pocketToday = latestOutboxPayload.Date
	}
	today := s.pocketToday
	if today == "" {
		today = time.Now().Format("2006-01-02")
	}
	var todayNote *api.PocketNote
	for i := range notes {
		if notes[i].NoteDate == today {
			cp := notes[i]
			todayNote = &cp
			break
		}
	}
	if todayNote != nil && s.pocketToday == "" {
		s.pocketToday = today
	}
	s.outboxPending = pocketPending
	if pocketPending > 0 {
		s.pocketState = PocketStateSavedOffline
		s.pocketDirtyFlag = true
		if hasOutboxDraft && s.pocketServerUpdatedAt == nil && latestOutboxPayload.ExpectedUpdatedAt != nil {
			s.pocketServerUpdatedAt = cloneStringPtr(latestOutboxPayload.ExpectedUpdatedAt)
		}
	} else if s.pocketServerUpdatedAt == nil && todayNote != nil {
		s.pocketServerTxt = todayNote.Body
		if todayNote.Body == "" {
			empty := ""
			s.pocketServerUpdatedAt = &empty
		} else if !todayNote.UpdatedAt.IsZero() {
			ts := todayNote.UpdatedAt.UTC().Format(time.RFC3339Nano)
			s.pocketServerUpdatedAt = &ts
		}
	}
	s.mu.Unlock()

	if hasOutboxDraft || todayNote != nil {
		s.enqueueUI(func() {
			if !s.pocketDirty {
				if hasOutboxDraft {
					s.pocketDraft = latestOutboxPayload.Text
					s.pocketDirty = true
				} else if todayNote != nil {
					s.pocketDraft = todayNote.Body
				}
			}
		})
	}
}

func (s *Screen) client() *api.Client {
	if s.deps.Client != nil {
		return s.deps.Client
	}
	if s.deps.Store != nil {
		return s.deps.Store.Client()
	}
	return nil
}

func (s *Screen) cacheStore() *cache.Store {
	if s.deps.Cache != nil {
		return s.deps.Cache
	}
	if s.deps.Store != nil {
		return s.deps.Store.Cache()
	}
	return nil
}

func (s *Screen) tenantID() string {
	if strings.TrimSpace(s.deps.TenantID) != "" {
		return s.deps.TenantID
	}
	if s.deps.Store != nil {
		return s.deps.Store.Snapshot().TenantID
	}
	return ""
}

func (s *Screen) currentActorID() string {
	if strings.TrimSpace(s.deps.CurrentActorID) != "" {
		return s.deps.CurrentActorID
	}
	if s.deps.Store != nil {
		snap := s.deps.Store.Snapshot()
		if snap.Identity != nil && len(snap.Identity.Actors) > 0 {
			return snap.Identity.Actors[0].ID
		}
	}
	return ""
}

func (s *Screen) isOnline() bool {
	if s.deps.Online != nil {
		return s.deps.Online()
	}
	if s.deps.Store != nil {
		return s.deps.Store.Snapshot().Online
	}
	return true
}

func (s *Screen) notify() {
	if s.deps.OnNotify != nil {
		s.deps.OnNotify()
		return
	}
	if s.deps.Store != nil {
		s.deps.Store.Notify()
	}
}

func (s *Screen) toast(msg string) {
	if s.deps.ShowToast != nil && strings.TrimSpace(msg) != "" {
		s.deps.ShowToast(msg)
	}
}

func (s *Screen) roomName(roomID string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, rm := range s.rooms {
		if rm.ID == roomID {
			return rm.Name
		}
	}
	if roomID == "" {
		return i18n.T("work.workspace_fallback")
	}
	return roomID
}

func boolPtr(b bool) *bool { return &b }

func mergeWorkItems(primary, extra []api.WorkItem) []api.WorkItem {
	seen := make(map[string]struct{}, len(primary))
	out := make([]api.WorkItem, 0, len(primary)+len(extra))
	for _, wi := range primary {
		seen[wi.ID] = struct{}{}
		out = append(out, wi)
	}
	for _, wi := range extra {
		if _, ok := seen[wi.ID]; !ok {
			out = append(out, wi)
		}
	}
	return out
}

func priorityTone(p string) components.Tone {
	switch p {
	case "urgent":
		return components.ToneDanger
	case "high":
		return components.ToneWarning
	case "medium":
		return components.ToneInfo
	default:
		return components.ToneNeutral
	}
}

func stateTone(st string) components.Tone {
	switch st {
	case "resolved":
		return components.ToneSuccess
	case "in_progress":
		return components.ToneInfo
	case "waiting":
		return components.ToneWarning
	case "open":
		return components.ToneNeutral
	default:
		return components.ToneNeutral
	}
}

func formatWorkItemState(st string) string {
	if st == "" {
		return i18n.WorkStateLabel("open")
	}
	return i18n.WorkStateLabel(st)
}

func unusedThemeRef(t *ui.Theme) ui.Color {
	return theme.Extra(t).MutedBg
}
