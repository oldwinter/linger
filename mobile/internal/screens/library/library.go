// Package library implements Tab 4 (Library): Persistent Global Search
// (SQLite FTS5 + live TeamHub search), Documents & Document Reader (Markdown,
// Code, Image, sandboxed HTML preview WebView leaf, Versions/History, Comments,
// Link Share, Upload/Create), Personal Wiki & Knowledge Graph, and Memory /
// Voice Captures & Meetings.
package library

import (
	"context"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/audio"
	"github.com/egoist/mygo/plugins/imagepicker"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/editor"
	"github.com/egoist/mygo/ui/markdown"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Segment indices for Tab 4.
const (
	SegmentDocs   = 0
	SegmentWiki   = 1
	SegmentMemory = 2
)

// SearchHit represents a merged global search match from offline FTS5/Vector RRF or live TeamHub API.
type SearchHit struct {
	ID        string
	Kind      string // "message" | "document" | "work_item" | "room" | "pocket_note" | "routine" | "memory" | "wiki"
	Source    string // "live" | "offline_cache" | "hybrid" | "semantic"
	MatchMode string // "live" | "hybrid" | "semantic" | "fts"
	Score     float64
	RoomID    string
	Title     string
	Subtitle  string
	EntityID  string
}

// Deps supplies host services, file/media pickers, and callbacks for Library.
type Deps struct {
	Store             *state.AppStore
	Client            *api.Client
	Cache             *cache.Store
	TenantID          string
	Window            *mygo.Window
	OnOpenRoom        func(roomID string)
	OnOpenWorkItem    func(workItemID string)
	OnOpenPocketNote  func(noteDate string)
	OnOpenRoutine     func(routineID, roomID string)
	OnOpenPinnedCards func(widgetID string)
	ShowToast         func(msg string)
	OnNotify          func()
	Share             func(mygo.ShareOptions) error
	OpenFile          func(mygo.OpenDialogOptions) ([]string, error)
	SaveCopy          func(path, name string) (string, error)
	PickImage         func(context.Context, imagepicker.Options) ([]string, error)
}

// Screen owns state and rendering for Tab 4 (Library).
type Screen struct {
	deps Deps

	mu            sync.Mutex
	closed        bool
	pending       []func()
	rooms         []api.RoomListItem
	documents     []api.Document
	myTree        api.DocumentTree
	sharedTree    api.DocumentTree
	roomDocs      []api.Document
	personalWiki  *api.PersonalWiki
	wikiPreview   map[string]string
	wikiDocs      []api.Document
	wikiGraph     *api.WikiGraphData
	memoryEntries []api.PersonalMemoryEntryC2
	activeCapture *api.VoiceCapture
	loading       bool
	syncError     string

	// Voice SSE / audio runtime handles (guarded by mu).
	voiceStreamCancel     context.CancelFunc
	audioPlayer           *audio.Player
	audioGen              uint64
	htmlPreviewGen        uint64
	previewWebViewFactory func(mygo.WebViewOptions) (*mygo.WebView, error)
	searchDebounceTimer   *time.Timer
	searchGen             uint64

	// UI-thread-only state.
	segment int
	scroll  [3]ui.ScrollState

	// Global Search UI state.
	searchQuery        string
	searchFilter       int // 0: All, 1: Messages, 2: Documents, 3: Offline Cache
	searchBusy         bool
	searchSubmitted    bool
	searchErr          string
	hybridSearchActive bool
	ftsHits            []SearchHit
	liveMsgHits        []SearchHit
	liveDocHits        []SearchHit

	// Docs segment & Reader state.
	docTreeTab        int // 0: My Docs, 1: Shared, 2: Room Docs
	docRoomID         string
	docFolderID       string
	docFolderTrail    []string
	newNoteSheetOpen  bool
	newNoteTitle      string
	newNoteBusy       bool
	newNoteErr        string
	uploadErr         string
	uploadBusy        bool
	readerOpen        bool
	readerDoc         *api.Document
	readerBytes       []byte
	readerText        string
	readerContentType string
	readerBusy        bool
	readerErr         string
	readerNotice      string
	readerVersions    []api.DocumentVersion
	readerHistory     []api.DocumentHistoryEntry
	readerThreads     []api.DocumentCommentThread
	readerImgSrc      ui.ImageSource
	readerImgZoom     mobile.ZoomState
	readerCodeState   *editor.State
	mdOpts            markdown.Options
	versionsSheetOpen bool
	commentsSheetOpen bool
	commentInput      string
	replyThreadID     string
	replyInput        string
	renameSheetOpen   bool
	renameDraft       string
	deleteConfirmOpen bool
	htmlPreviewOpen   bool
	htmlPreviewURL    string
	htmlPreviewErr    string
	htmlWebView       *mygo.WebView

	// Wiki & Knowledge Graph state.
	wikiViewMode     int // 0: Graph, 1: Pages
	wikiModeChosen   bool
	wikiRefreshing   bool
	wikiErr          string
	wikiCategory     string
	graphZoom        mobile.ZoomState
	graphBoxRect     ui.Rect
	graphLayoutCache []graphNodePos
	wikiPageSheet    bool
	wikiSelectedNode *api.WikiGraphNode

	// Memory & Voice Meeting state.
	memoryFilter       int // 0: All, 1: Daily, 2: Weekly, 3: Meetings
	memoryDetailOpen   bool
	memoryDetailEntry  *api.PersonalMemoryEntryC2
	voiceSheetOpen     bool
	voiceCapture       *api.VoiceCapture
	voiceSessionID     string
	voiceTranscripts   []api.VoiceTranscriptEvent
	voicePartial       string
	voiceQuestions     []api.VoiceCaptureQuestion
	voiceQuestionDraft string
	voiceBusy          bool
	voiceErr           string
	voiceAudioStatus   string
	voiceAudioPlaying  bool
	voiceAudioLoaded   bool

	// Life Waste Alchemy (#05) strictly RAM-only state (never written to SQLite).
	alchemy lifeAlchemyState
}

// New constructs a Library screen controller.
func New(deps Deps) *Screen {
	s := &Screen{
		deps:      deps,
		graphZoom: mobile.ZoomState{Scale: 1},
	}
	s.initLifeAlchemyDefaults()
	s.hydrateOfflineCache(context.Background())
	return s
}

// Close releases active Voice SSE streams, WebViews, debounce timers, and audio players.
func (s *Screen) Close() {
	s.mu.Lock()
	s.closed = true
	s.audioGen++
	s.htmlPreviewGen++
	s.searchGen++
	if s.searchDebounceTimer != nil {
		s.searchDebounceTimer.Stop()
		s.searchDebounceTimer = nil
	}
	cancel := s.voiceStreamCancel
	s.voiceStreamCancel = nil
	player := s.audioPlayer
	s.audioPlayer = nil
	s.alchemy.resetLocked()
	s.mu.Unlock()
	s.clearAlchemyFeedbackDraftUI()

	if cancel != nil {
		cancel()
	}
	if player != nil {
		player.Stop()
		player.Close()
	}
	s.destroyPreviewWebView()
}

// SelectSegment switches between Docs (0), Wiki (1), and Memory (2).
func (s *Screen) SelectSegment(idx int) {
	if idx < SegmentDocs || idx > SegmentMemory {
		return
	}
	s.enqueueUI(func() {
		s.segment = idx
	})
}

// OpenDocumentByID switches to the Docs segment and opens the document reader for docID.
func (s *Screen) OpenDocumentByID(docID string) {
	docID = strings.TrimSpace(docID)
	if docID == "" {
		return
	}
	s.enqueueUI(func() {
		s.segment = SegmentDocs
		s.searchQuery = ""
		s.openDocumentByID(docID)
	})
}

// SelectWikiViewMode switches between Knowledge Graph (0) and Wiki Pages (1).
func (s *Screen) SelectWikiViewMode(mode int) {
	if mode != 0 && mode != 1 {
		return
	}
	s.enqueueUI(func() {
		s.wikiViewMode = mode
		s.wikiModeChosen = true
	})
}

// SetSearchQuery updates the search field, executes local FTS5 search, and optionally submits live search.
func (s *Screen) SetSearchQuery(q string, submit bool) {
	s.enqueueUI(func() {
		s.searchQuery = q
		s.runLocalFTS5Search(q)
		if submit {
			s.cancelDebouncedLiveSearch()
			s.submitLiveSearch()
		} else {
			s.scheduleDebouncedLiveSearch(q)
		}
	})
}

func (s *Screen) cancelDebouncedLiveSearch() {
	s.mu.Lock()
	s.searchGen++
	if s.searchDebounceTimer != nil {
		s.searchDebounceTimer.Stop()
		s.searchDebounceTimer = nil
	}
	s.mu.Unlock()
}

func (s *Screen) scheduleDebouncedLiveSearch(q string) {
	trimmed := strings.TrimSpace(q)
	s.mu.Lock()
	s.searchGen++
	gen := s.searchGen
	if s.searchDebounceTimer != nil {
		s.searchDebounceTimer.Stop()
		s.searchDebounceTimer = nil
	}
	if trimmed == "" || s.closed {
		s.mu.Unlock()
		return
	}
	s.searchDebounceTimer = time.AfterFunc(300*time.Millisecond, func() {
		s.mu.Lock()
		if s.closed || s.searchGen != gen {
			s.mu.Unlock()
			return
		}
		s.searchDebounceTimer = nil
		s.mu.Unlock()
		s.enqueueUI(func() {
			if strings.TrimSpace(s.searchQuery) == trimmed {
				s.submitLiveSearch()
			}
		})
	})
	s.mu.Unlock()
}

// Refresh syncs Documents, Trees, Personal Wiki, Graph, Memory journals, and active Voice Capture.
func (s *Screen) Refresh(ctx context.Context) {
	client := s.client()
	tenantID := s.tenantID()
	if client == nil || tenantID == "" {
		s.hydrateOfflineCache(ctx)
		return
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.loading = true
	s.syncError = ""
	alchemyResetGen := s.alchemy.resetGen
	s.mu.Unlock()
	s.notify()

	// Fetch #05 Life Waste Alchemy overview in parallel with Library trees/wiki/memory
	// so tab refresh does not pay an extra serial RTT (strictly RAM-only, redact=true).
	var (
		alchemyWG  sync.WaitGroup
		alchemyPtr *api.LifeAlchemyOverviewResponse
	)
	alchemyWG.Add(1)
	go func() {
		defer alchemyWG.Done()
		if ov, err := client.GetLifeAlchemyOverview(ctx, tenantID, api.LifeAlchemyOverviewOptions{}); err == nil {
			cp := ov
			alchemyPtr = &cp
		}
	}()

	var firstErr error
	var rooms []api.RoomListItem
	if rp, err := client.ListRooms(ctx, tenantID, 50, ""); err == nil {
		rooms = rp.Items
	}

	var docs []api.Document
	if dp, err := client.ListLibraryDocuments(ctx, 50, ""); err == nil {
		docs = dp.Items
		if cs := s.cacheStore(); cs != nil {
			_ = cs.UpsertDocuments(ctx, docs)
		}
	} else {
		firstErr = err
	}

	myTree, _ := client.GetMyDocumentTreeTyped(ctx, tenantID)
	sharedTree, _ := client.GetMySharedDocumentTreeTyped(ctx, tenantID)

	var roomDocs []api.Document
	targetRoomID := s.selectedRoomID(rooms)
	if targetRoomID != "" {
		if rd, err := client.ListRoomDocuments(ctx, targetRoomID, 50, ""); err == nil {
			roomDocs = rd.Items
		}
	}

	var wikiPtr *api.PersonalWiki
	if pw, err := client.GetPersonalWiki(ctx, tenantID); err == nil {
		wikiPtr = &pw
	}
	var wikiDocs []api.Document
	if wd, err := client.ListPersonalWikiDocuments(ctx, tenantID); err == nil {
		wikiDocs = wd.Items
	}
	var graphPtr *api.WikiGraphData
	if wg, err := client.GetPersonalWikiGraphData(ctx, tenantID); err == nil {
		graphPtr = &wg
		if cs := s.cacheStore(); cs != nil && len(wg.Nodes) > 0 {
			_ = cs.UpsertWikiNodes(ctx, tenantID, wg.Nodes)
		}
	}

	var memItems []api.PersonalMemoryEntryC2
	if mp, err := client.ListPersonalMemoryC2(ctx, tenantID, "", 50, ""); err == nil {
		memItems = mp.Items
		if cs := s.cacheStore(); cs != nil && len(memItems) > 0 {
			_ = cs.UpsertMemoryEntries(ctx, tenantID, memItems)
		}
	}

	var activeCapPtr *api.VoiceCapture
	for _, rm := range rooms {
		if vc, err := client.GetActiveVoiceCapture(ctx, rm.ID); err == nil && vc.ID != "" {
			activeCapPtr = &vc
			break
		}
	}

	alchemyWG.Wait()

	s.mu.Lock()
	s.loading = false
	if s.closed {
		s.mu.Unlock()
		return
	}
	if len(rooms) > 0 {
		s.rooms = rooms
	}
	if len(docs) > 0 || firstErr == nil {
		s.documents = docs
	}
	if len(myTree.Items) > 0 {
		s.myTree = myTree
	}
	if len(sharedTree.Items) > 0 {
		s.sharedTree = sharedTree
	}
	s.roomDocs = roomDocs
	if wikiPtr != nil {
		s.personalWiki = wikiPtr
	}
	if len(wikiDocs) > 0 {
		s.wikiDocs = wikiDocs
	}
	if graphPtr != nil {
		s.wikiGraph = graphPtr
	}
	if len(memItems) > 0 || firstErr == nil {
		s.memoryEntries = memItems
	}
	if activeCapPtr != nil {
		s.activeCapture = activeCapPtr
	}
	if alchemyPtr != nil && s.alchemy.resetGen == alchemyResetGen && s.clientLocked() == client {
		if s.alchemy.lastClient == nil {
			s.alchemy.lastClient = client
		}
		if s.alchemy.redact {
			s.alchemy.overview = alchemyPtr
			s.alchemy.errMsg = ""
		}
	}
	if firstErr != nil {
		s.syncError = api.PresentError(firstErr)
	} else {
		s.syncError = ""
	}
	s.mu.Unlock()
	s.notify()
}

// View renders Tab 4 (Library) with persistent Global Search and segment views.
func (s *Screen) View(c *ui.Context) {
	s.drainPending()
	s.syncStoreFallback()
	s.syncAlchemyClientChanged()

	t := c.Theme()
	m := layout.Of(c)
	s.mu.Lock()
	loading := s.loading
	syncErr := s.syncError
	s.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		// Seamless editorial Global Search bar + segment switcher.
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(8, 14, 6, 14).Gap(8).Shrink(0).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					sf := ui.SearchField(c, &s.searchQuery).Grow(1).Basis(0).Radius(999).
						Placeholder(i18n.T("library.search.placeholder")).
						Label(i18n.T("library.search.a11y"))
					if sf.Changed() {
						s.runLocalFTS5Search(s.searchQuery)
						s.scheduleDebouncedLiveSearch(s.searchQuery)
					}
					if sf.Submitted() {
						s.cancelDebouncedLiveSearch()
						s.submitLiveSearch()
					}
					if s.searchBusy {
						ui.Spinner(c).FontSize(16).TextColor(theme.Extra(t).BrandText).Shrink(0)
					}
				})

				if strings.TrimSpace(s.searchQuery) != "" {
					s.viewSearchFilterChips(c)
				} else {
					ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Children(func() {
							components.SegmentedControl(c, &s.segment,
								i18n.T("library.tab.docs"),
								i18n.T("library.tab.wiki"),
								i18n.T("library.tab.memory"))
						})
						refBusy := loading
						refLabel := i18n.T("common.sync")
						if s.segment == SegmentWiki {
							refBusy = loading || s.wikiRefreshing
							refLabel = i18n.T("library.wiki.refresh_btn")
							if s.wikiRefreshing {
								refLabel = i18n.T("library.wiki.refreshing")
							}
						} else if loading {
							refLabel = i18n.T("common.syncing")
						}
						refBtn := components.CompactIconButton(c, refLabel, theme.IconRefresh, refBusy)
						if refBtn.Clicked() {
							components.HapticLight()
							if s.segment == SegmentWiki {
								s.refreshWikiAsync()
							} else {
								go s.Refresh(context.Background())
							}
						}
					})
				}

				if syncErr != "" {
					components.ErrorInline(c, syncErr, func() {
						go s.Refresh(context.Background())
					})
				}
			})
		})

		if strings.TrimSpace(s.searchQuery) != "" {
			s.viewGlobalSearchResults(c)
			return
		}

		switch s.segment {
		case SegmentDocs:
			s.viewDocsSegment(c)
		case SegmentWiki:
			s.viewWikiSegment(c)
		case SegmentMemory:
			s.viewMemorySegment(c)
		}
	})

	// Modal sheets & action sheets.
	s.viewNewNoteSheet(c)
	s.viewDocumentReaderSheet(c)
	s.viewVersionsSheet(c)
	s.viewDocCommentsSheet(c)
	s.viewRenameDocSheet(c)
	s.viewDeleteDocConfirm(c)
	s.viewHTMLPreviewSheet(c)
	s.viewWikiPageDetailSheet(c)
	s.viewMemoryDetailSheet(c)
	s.viewVoiceCaptureSheet(c)
	s.viewLifeAlchemySheet(c)
}

var searchFilterKeys = []string{
	"library.search.filter_all",
	"library.search.filter_messages",
	"library.search.filter_docs",
	"library.search.filter_offline",
}

func (s *Screen) viewSearchFilterChips(c *ui.Context) {
	labels := make([]string, len(searchFilterKeys))
	for i, k := range searchFilterKeys {
		labels[i] = i18n.T(k)
	}
	components.FilterPillBar(c, &s.searchFilter, labels...)
}

func (s *Screen) edgeHybridSearchEnabled() bool {
	if s.deps.Store == nil || s.deps.Store.EdgeModel() == nil {
		return false
	}
	return s.deps.Store.Snapshot().Prefs.EdgeAI.HybridSearchEnabled()
}

func (s *Screen) runLocalFTS5Search(q string) {
	q = strings.TrimSpace(q)
	s.searchErr = ""
	if q == "" {
		s.ftsHits = nil
		s.liveMsgHits = nil
		s.liveDocHits = nil
		s.searchSubmitted = false
		s.hybridSearchActive = false
		return
	}
	cs := s.cacheStore()
	if cs == nil {
		s.ftsHits = nil
		s.hybridSearchActive = false
		return
	}
	if s.edgeHybridSearchEnabled() {
		em := s.deps.Store.EdgeModel()
		qVec, _ := em.EmbedText(context.Background(), q)
		res, err := cs.HybridSearch(context.Background(), q, qVec, 30)
		if err == nil {
			s.hybridSearchActive = true
			hits := make([]SearchHit, 0, len(res))
			for _, r := range res {
				src := "offline_cache"
				if r.MatchMode == "hybrid" || r.MatchMode == "semantic" {
					src = r.MatchMode
				}
				hits = append(hits, SearchHit{
					ID:        "hybrid:" + r.EntityType + ":" + r.EntityID,
					Kind:      r.EntityType,
					Source:    src,
					MatchMode: r.MatchMode,
					Score:     r.RRFScore,
					RoomID:    r.RoomID,
					EntityID:  r.EntityID,
					Title:     r.Title,
					Subtitle:  r.Snippet,
				})
			}
			s.ftsHits = hits
			return
		}
	}
	s.hybridSearchActive = false
	res, err := cs.Search(context.Background(), q, 30)
	if err != nil {
		return
	}
	hits := make([]SearchHit, 0, len(res))
	for _, r := range res {
		hits = append(hits, SearchHit{
			ID:        "fts:" + r.EntityType + ":" + r.EntityID,
			Kind:      r.EntityType,
			Source:    "offline_cache",
			MatchMode: "fts",
			RoomID:    r.RoomID,
			EntityID:  r.EntityID,
			Title:     r.Title,
			Subtitle:  r.Snippet,
		})
	}
	s.ftsHits = hits
}

func (s *Screen) submitLiveSearch() {
	q := strings.TrimSpace(s.searchQuery)
	if q == "" {
		return
	}
	s.runLocalFTS5Search(q)
	s.searchSubmitted = true
	s.searchErr = ""

	client := s.client()
	tenantID := s.tenantID()
	if client == nil {
		return
	}
	s.searchBusy = true
	go func() {
		ctx := context.Background()
		var msgHits []SearchHit
		var docHits []SearchHit
		var errMsgs []string

		var wg sync.WaitGroup
		var resMu sync.Mutex

		if tenantID != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				mp, err := client.SearchTenantMessages(ctx, tenantID, q, 25)
				resMu.Lock()
				defer resMu.Unlock()
				if err != nil {
					errMsgs = append(errMsgs, api.PresentError(err))
					return
				}
				for _, hit := range mp.Items {
					msgHits = append(msgHits, SearchHit{
						ID:       "msg:" + hit.Message.ID,
						Kind:     "message",
						Source:   "live",
						RoomID:   hit.Room.ID,
						EntityID: hit.Message.ID,
						Title:    hit.Room.Name + " \u00b7 " + hit.Message.Author.DisplayName,
						Subtitle: hit.Message.RawMessage,
					})
				}
			}()
		}

		wg.Add(1)
		go func() {
			defer wg.Done()
			dp, err := client.SearchLibraryDocuments(ctx, q, 25)
			resMu.Lock()
			defer resMu.Unlock()
			if err != nil {
				errMsgs = append(errMsgs, api.PresentError(err))
				return
			}
			for _, doc := range dp.Items {
				docHits = append(docHits, SearchHit{
					ID:       "doc:" + doc.ID,
					Kind:     "document",
					Source:   "live",
					EntityID: doc.ID,
					Title:    doc.Title,
					Subtitle: i18n.DocKindLabel(doc.Format) + " \u00b7 " + i18n.DocStatusLabel(doc.Status),
				})
			}
		}()

		wg.Wait()
		s.enqueueUI(func() {
			s.searchBusy = false
			s.liveMsgHits = msgHits
			s.liveDocHits = docHits
			if len(errMsgs) > 0 && len(msgHits) == 0 && len(docHits) == 0 {
				s.searchErr = strings.Join(errMsgs, "; ")
			} else {
				s.searchErr = ""
			}
		})
	}()
}

func (s *Screen) mergedSearchHits() []SearchHit {
	seen := map[string]struct{}{}
	var out []SearchHit

	appendUnique := func(h SearchHit) {
		if !s.matchSearchFilter(h) {
			return
		}
		key := h.Kind + ":" + h.EntityID
		if h.EntityID != "" {
			if _, ok := seen[key]; ok {
				return
			}
			seen[key] = struct{}{}
		}
		out = append(out, h)
	}

	for _, h := range s.liveMsgHits {
		appendUnique(h)
	}
	for _, h := range s.liveDocHits {
		appendUnique(h)
	}
	for _, h := range s.ftsHits {
		appendUnique(h)
	}
	return out
}

func (s *Screen) matchSearchFilter(h SearchHit) bool {
	switch s.searchFilter {
	case 1: // Messages
		return h.Kind == "message"
	case 2: // Documents
		return h.Kind == "document"
	case 3: // Offline Cache (including Hybrid & Semantic local hits)
		return h.Source != "live"
	default:
		return true
	}
}

func (s *Screen) viewGlobalSearchResults(c *ui.Context) {
	t := c.Theme()
	m := layout.Of(c)
	hits := s.mergedSearchHits()
	q := strings.TrimSpace(s.searchQuery)

	ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(10).Children(func() {
				if s.searchErr != "" {
					components.StatusBanner(c, components.ToneWarning, s.searchErr, i18n.T("common.retry"), s.submitLiveSearch)
				}
				if s.searchBusy && len(hits) == 0 {
					components.LoadingSkeleton(c, 3)
					return
				}
				if len(hits) == 0 {
					title := i18n.Tf("library.search.empty_title", map[string]any{"query": strconv.Quote(q)})
					sub := i18n.T("library.search.empty_filtered")
					if !s.searchSubmitted {
						sub = i18n.T("library.search.empty_offline")
					}
					components.EmptyState(c, theme.IconLibrary, title, sub, i18n.T("library.search.clear_btn"), func() {
						s.searchQuery = ""
						s.runLocalFTS5Search("")
					})
					return
				}

				ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
					ui.Text(c, i18n.Tf("library.search.count", map[string]any{
						"count": len(hits),
						"query": strconv.Quote(q),
					})).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
					if s.hybridSearchActive {
						components.StatusDotPill(c, i18n.T("library.search.hybrid_badge"), components.ToneBrand)
					}
				})

				layout.TwoColumnCards(c, m.GridColumns, 10, len(hits), func(i int) {
					hit := hits[i]
					kindLabel := i18n.SearchSourceLabel(hit.Kind)
					srcLabel := i18n.SearchSourceLabel(hit.Source)
					row := ui.Column(c.Key(hit.ID)).FillWidth().Padding(12, 14).Gap(5).
						Radius(10).Background(t.Surface).
						Role(ui.RoleButton).Label(kindLabel + " " + hit.Title)
					components.ApplyCardElevation(row, t)
					if row.Pressed() {
						row.Background(t.SurfacePressed)
					}
					row.Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
							ui.Text(c, hit.Title).FontSize(14).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
							ui.Row(c).Gap(4).Shrink(0).Children(func() {
								components.StatusPill(c, kindLabel, components.ToneInfo)
								srcTone := components.ToneNeutral
								switch hit.Source {
								case "live":
									srcTone = components.ToneSuccess
								case "hybrid":
									srcTone = components.ToneBrand
								case "semantic":
									srcTone = components.ToneInfo
								}
								components.StatusPill(c, srcLabel, srcTone)
							})
						})
						if strings.TrimSpace(hit.Subtitle) != "" {
							ui.Text(c, hit.Subtitle).FontSize(12).TextColor(t.TextMuted).MaxLines(2)
						}
					})
					if row.Clicked() {
						switch hit.Kind {
						case "message", "room":
							if hit.RoomID != "" && s.deps.OnOpenRoom != nil {
								s.deps.OnOpenRoom(hit.RoomID)
							}
						case "document":
							if hit.EntityID != "" {
								s.openDocumentByID(hit.EntityID)
							}
						case "memory":
							s.openCachedMemoryByID(hit.EntityID)
						case "wiki":
							s.openCachedWikiByID(hit.EntityID)
						case "work_item":
							if hit.EntityID != "" && s.deps.OnOpenWorkItem != nil {
								s.deps.OnOpenWorkItem(hit.EntityID)
							}
						case "pocket_note":
							if s.deps.OnOpenPocketNote != nil {
								noteDate := strings.TrimSpace(hit.EntityID)
								if _, after, ok := strings.Cut(noteDate, ":"); ok && strings.TrimSpace(after) != "" {
									noteDate = strings.TrimSpace(after)
								}
								if noteDate == "" {
									noteDate = strings.TrimSpace(hit.Title)
								}
								s.deps.OnOpenPocketNote(noteDate)
							}
						case "routine":
							if s.deps.OnOpenRoutine != nil {
								s.deps.OnOpenRoutine(hit.EntityID, hit.RoomID)
							}
						}
					}
				})
			})
		})
	})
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
	if len(s.rooms) == 0 && len(snap.Rooms) > 0 {
		s.rooms = append([]api.RoomListItem(nil), snap.Rooms...)
	}
	if len(s.documents) == 0 && len(snap.Documents) > 0 {
		s.documents = append([]api.Document(nil), snap.Documents...)
	}
	s.mu.Unlock()
}

func (s *Screen) openCachedMemoryByID(entryID string) {
	s.mu.Lock()
	entries := append([]api.PersonalMemoryEntryC2(nil), s.memoryEntries...)
	s.mu.Unlock()
	for _, e := range entries {
		if e.ID == entryID {
			s.openMemoryEntry(e)
			return
		}
	}
	if cs := s.cacheStore(); cs != nil {
		if mems, err := cs.ListMemoryEntries(context.Background(), s.tenantID()); err == nil {
			for _, e := range mems {
				if e.ID == entryID {
					s.openMemoryEntry(e)
					return
				}
			}
		}
	}
}

func (s *Screen) openCachedWikiByID(nodeID string) {
	s.mu.Lock()
	var nodes []api.WikiGraphNode
	if s.wikiGraph != nil {
		nodes = append(nodes, s.wikiGraph.Nodes...)
	}
	s.mu.Unlock()
	for _, n := range nodes {
		if n.ID == nodeID {
			cp := n
			s.wikiSelectedNode = &cp
			s.wikiPageSheet = true
			return
		}
	}
	if cs := s.cacheStore(); cs != nil {
		if cached, err := cs.ListWikiNodes(context.Background(), s.tenantID()); err == nil {
			for _, n := range cached {
				if n.ID == nodeID {
					cp := n
					s.wikiSelectedNode = &cp
					s.wikiPageSheet = true
					return
				}
			}
		}
	}
}

func (s *Screen) hydrateOfflineCache(ctx context.Context) {
	cs := s.cacheStore()
	if cs == nil {
		return
	}
	tid := s.tenantID()
	docs, _ := cs.ListDocuments(ctx, tid)
	rooms, _ := cs.ListRooms(ctx, tid)
	mems, _ := cs.ListMemoryEntries(ctx, tid)
	wikiNodes, _ := cs.ListWikiNodes(ctx, tid)
	s.mu.Lock()
	if len(docs) > 0 && len(s.documents) == 0 {
		s.documents = docs
	}
	if len(rooms) > 0 && len(s.rooms) == 0 {
		s.rooms = rooms
	}
	if len(mems) > 0 && len(s.memoryEntries) == 0 {
		s.memoryEntries = mems
	}
	if len(wikiNodes) > 0 && s.wikiGraph == nil {
		s.wikiGraph = &api.WikiGraphData{Nodes: wikiNodes}
	}
	s.mu.Unlock()
}

func (s *Screen) selectedRoomID(rooms []api.RoomListItem) string {
	s.mu.Lock()
	rid := s.docRoomID
	s.mu.Unlock()
	if rid != "" {
		return rid
	}
	if len(rooms) > 0 {
		return rooms[0].ID
	}
	return ""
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

// SetWindow attaches the host mygo.Window so Document Reader can open WebView previews.
func (s *Screen) SetWindow(w *mygo.Window) {
	s.mu.Lock()
	s.deps.Window = w
	s.mu.Unlock()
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

func (s *Screen) notify() {
	if s.deps.OnNotify != nil {
		s.deps.OnNotify()
	}
}

func (s *Screen) toast(msg string) {
	if s.deps.ShowToast != nil && strings.TrimSpace(msg) != "" {
		s.deps.ShowToast(msg)
	}
}

func (s *Screen) share(opts mygo.ShareOptions) error {
	if s.deps.Share != nil {
		return s.deps.Share(opts)
	}
	return mygo.Share(opts)
}

func (s *Screen) openFile(opts mygo.OpenDialogOptions) ([]string, error) {
	if s.deps.OpenFile != nil {
		return s.deps.OpenFile(opts)
	}
	return mygo.Dialog.Open(opts)
}

func (s *Screen) saveCopy(srcPath, name string) (string, error) {
	if s.deps.SaveCopy != nil {
		return s.deps.SaveCopy(srcPath, name)
	}
	return mygo.Dialog.SaveCopy(srcPath, name)
}

func (s *Screen) pickImage(ctx context.Context, opts imagepicker.Options) ([]string, error) {
	if s.deps.PickImage != nil {
		return s.deps.PickImage(ctx, opts)
	}
	return imagepicker.Pick(ctx, opts)
}

var _ = realtime.NewVoiceSessionStream
