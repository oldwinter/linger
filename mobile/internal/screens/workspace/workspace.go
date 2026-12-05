// Package workspace implements Linger Mobile's confined read-only Desktop
// Workspace & Git Diff Inspector backed by Companion Gateway /companion/v1/workspaces.
package workspace

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Segment indices for the Workspace Inspector.
const (
	SegmentChanges = 0
	SegmentFiles   = 1
	SegmentCommits = 2
)

// Deps wires the Workspace Inspector into the host Shell and AppStore.
type Deps struct {
	Store         *state.AppStore
	OnOpenConnect func()
	OnOpenFile    func(wsID, relPath string)
	OnOpenDiff    func(wsID, targetPath string, staged bool)
	ShowToast     func(msg string)
	OnNotify      func()
}

// Screen owns workspace list, confined directory/file reader, and git diff/commit viewer state.
type Screen struct {
	deps Deps

	mu           sync.Mutex
	closed       bool
	lastClient   *api.Client
	pending      []func()
	loading      bool
	loadedOnce   bool
	unavailable  bool
	syncErr      string
	inlineNotice string

	workspaces   []api.WorkspaceSummary
	selectedWSID string
	preferredCwd string

	// Git changes & diff state (mu-protected).
	gitData      *api.WorkspaceGitResponse
	gitLoading   bool
	gitErr       string
	gitStaged    bool
	diffData     *api.WorkspaceGitResponse
	diffLoading  bool
	diffErr      string
	diffTarget   string
	diffGen      uint64
	selectedDiff bool

	// File browser & reader state (mu-protected).
	treePath     string
	treeQuery    string
	treeData     *api.WorkspaceTreeResponse
	treeLoading  bool
	treeErr      string
	treeGen      uint64
	selectedFile string
	fileData     *api.WorkspaceFileResponse
	fileLoading  bool
	fileErr      string
	fileGen      uint64

	// UI-thread-only state.
	segment        int
	refreshState   ui.RefreshState
	listScroll     ui.ScrollState
	diffScroll     ui.ScrollState
	diffWrap       bool
	fileScroll     ui.ScrollState
	fileWrap       bool
	fileFilter     string
	treeSearchEdit string
	lastTreeQuery  string
}

// New constructs a Workspace Inspector Screen.
func New(deps Deps) *Screen {
	return &Screen{
		deps:     deps,
		diffWrap: false,
		fileWrap: false,
	}
}

// Close marks the screen closed so background callbacks drop silently.
func (s *Screen) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
}

func (s *Screen) clearStateLocked(nextClient *api.Client, unavailable bool) {
	s.lastClient = nextClient
	s.loading = false
	s.loadedOnce = false
	s.unavailable = unavailable
	s.syncErr = ""
	s.inlineNotice = ""
	s.workspaces = nil
	s.selectedWSID = ""
	s.preferredCwd = ""
	s.gitData = nil
	s.gitLoading = false
	s.gitErr = ""
	s.gitStaged = false
	s.diffData = nil
	s.diffLoading = false
	s.diffErr = ""
	s.diffTarget = ""
	s.diffGen++
	s.selectedDiff = false
	s.treePath = ""
	s.treeQuery = ""
	s.treeData = nil
	s.treeLoading = false
	s.treeErr = ""
	s.treeGen++
	s.selectedFile = ""
	s.fileData = nil
	s.fileLoading = false
	s.fileErr = ""
	s.fileGen++
}

// Reset clears workspace, tree, file, and git diff state when switching hosts or signing out.
func (s *Screen) Reset() {
	cl := s.activeClient()
	s.mu.Lock()
	s.clearStateLocked(cl, cl != nil && cl.Mode() != api.AuthModeCompanion)
	s.mu.Unlock()
	s.enqueueUI(func() {
		s.treeSearchEdit = ""
		s.lastTreeQuery = ""
		s.fileFilter = ""
		s.listScroll.Y = 0
		s.diffScroll.X = 0
		s.diffScroll.Y = 0
		s.fileScroll.X = 0
		s.fileScroll.Y = 0
	})
}

// FocusByPath prefers the workspace matching cwd (e.g., when jumping from a terminal)
// and resets sub-view readers so the user lands directly on that repository.
func (s *Screen) FocusByPath(cwd string) {
	cwd = strings.TrimSpace(cwd)
	s.mu.Lock()
	s.preferredCwd = cwd
	s.selectedDiff = false
	s.diffTarget = ""
	s.selectedFile = ""
	s.fileData = nil
	s.fileErr = ""
	matched := matchWorkspaceByPath(s.workspaces, cwd)
	if matched != "" {
		s.selectedWSID = matched
		s.treePath = ""
		s.treeQuery = ""
	}
	loaded := s.loadedOnce
	wsID := s.selectedWSID
	s.mu.Unlock()

	s.enqueueUI(func() {
		s.treeSearchEdit = ""
		s.lastTreeQuery = ""
		s.fileFilter = ""
	})

	if !loaded || matched == "" {
		go s.Refresh(context.Background())
		return
	}
	if wsID != "" {
		go s.loadWorkspaceDetails(context.Background(), wsID)
	}
}

// SelectWorkspace switches the active workspace and reloads its git status and root tree.
func (s *Screen) SelectWorkspace(wsID string) {
	wsID = strings.TrimSpace(wsID)
	if wsID == "" {
		return
	}
	s.mu.Lock()
	s.selectedWSID = wsID
	s.selectedDiff = false
	s.diffTarget = ""
	s.diffData = nil
	s.diffErr = ""
	s.selectedFile = ""
	s.fileData = nil
	s.fileErr = ""
	s.treePath = ""
	s.treeQuery = ""
	s.gitStaged = false
	s.mu.Unlock()

	s.enqueueUI(func() {
		s.treeSearchEdit = ""
		s.lastTreeQuery = ""
		s.fileFilter = ""
		s.listScroll.Y = 0
	})
	go s.loadWorkspaceDetails(context.Background(), wsID)
}

// Refresh fetches the confined workspace list from Companion Gateway and loads the selected workspace.
func (s *Screen) Refresh(ctx context.Context) {
	cl := s.activeClient()
	if cl == nil {
		s.mu.Lock()
		s.clearStateLocked(nil, false)
		s.mu.Unlock()
		s.notify()
		return
	}
	if cl.Mode() != api.AuthModeCompanion {
		s.mu.Lock()
		s.clearStateLocked(cl, true)
		s.loadedOnce = true
		s.mu.Unlock()
		s.notify()
		return
	}

	s.mu.Lock()
	if s.lastClient != cl {
		s.clearStateLocked(cl, false)
	}
	s.loading = true
	s.syncErr = ""
	s.mu.Unlock()
	s.notify()

	list, err := cl.ListCompanionWorkspaces(ctx)
	if err != nil {
		unavail := isWorkspaceUnavailable(err)
		s.mu.Lock()
		if s.activeClient() != cl {
			s.mu.Unlock()
			return
		}
		if unavail {
			s.clearStateLocked(cl, true)
			s.loadedOnce = true
		} else {
			s.loading = false
			s.loadedOnce = true
			s.unavailable = false
			s.syncErr = api.PresentError(err)
		}
		s.mu.Unlock()
		s.notify()
		return
	}

	s.mu.Lock()
	if s.activeClient() != cl {
		s.mu.Unlock()
		return
	}
	s.lastClient = cl
	s.loading = false
	s.loadedOnce = true
	s.unavailable = false
	s.syncErr = ""
	s.workspaces = list

	selected := s.selectedWSID
	if s.preferredCwd != "" {
		if matched := matchWorkspaceByPath(list, s.preferredCwd); matched != "" {
			selected = matched
		}
	}
	if !containsWorkspace(list, selected) {
		if len(list) > 0 {
			selected = list[0].ID
		} else {
			selected = ""
		}
	}
	s.selectedWSID = selected
	s.mu.Unlock()
	s.notify()

	if selected != "" {
		s.loadWorkspaceDetails(ctx, selected)
	}
}

func (s *Screen) loadWorkspaceDetails(ctx context.Context, wsID string) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		s.loadGit(ctx, wsID, "", s.currentGitStaged())
	}()
	go func() {
		defer wg.Done()
		s.mu.Lock()
		p := s.treePath
		q := s.treeQuery
		s.mu.Unlock()
		s.loadTree(ctx, wsID, p, q)
	}()
	wg.Wait()
}

func (s *Screen) currentGitStaged() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gitStaged
}

func (s *Screen) activeClient() *api.Client {
	if s.deps.Store == nil {
		return nil
	}
	return s.deps.Store.Client()
}

func (s *Screen) notify() {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return
	}
	if s.deps.OnNotify != nil {
		s.deps.OnNotify()
	}
}

func (s *Screen) toast(msg string) {
	if s.deps.ShowToast != nil && strings.TrimSpace(msg) != "" {
		s.deps.ShowToast(msg)
	}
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
	q := s.pending
	s.pending = nil
	s.mu.Unlock()
	for _, fn := range q {
		fn()
	}
}

// FileTitle returns the top-bar title for the active file reader route.
func (s *Screen) FileTitle() string {
	s.mu.Lock()
	rel := strings.TrimSpace(s.selectedFile)
	s.mu.Unlock()
	if rel == "" {
		return i18n.T("ws.tab.files")
	}
	if idx := strings.LastIndex(rel, "/"); idx >= 0 && idx+1 < len(rel) {
		return rel[idx+1:]
	}
	return rel
}

// DiffTitle returns the top-bar title for the active git diff reader route.
func (s *Screen) DiffTitle() string {
	s.mu.Lock()
	target := strings.TrimSpace(s.diffTarget)
	s.mu.Unlock()
	if target == "" {
		return i18n.T("ws.git.full_diff_title")
	}
	if idx := strings.LastIndex(target, "/"); idx >= 0 && idx+1 < len(target) {
		return target[idx+1:]
	}
	return target
}

// ExitSubView clears active file/diff reader selection when popping back to /live/workspaces.
func (s *Screen) ExitSubView() {
	s.mu.Lock()
	s.selectedFile = ""
	s.fileData = nil
	s.fileErr = ""
	s.selectedDiff = false
	s.diffTarget = ""
	s.diffData = nil
	s.diffErr = ""
	s.mu.Unlock()
}

// View renders the Workspace Inspector overview, file reader, or git diff viewer in standalone mode.
func (s *Screen) View(c *ui.Context) {
	s.drainPending()
	s.syncClientState()

	cl := s.activeClient()
	s.mu.Lock()
	unavailable := s.unavailable
	selectedWSID := s.selectedWSID
	selectedFile := s.selectedFile
	selectedDiff := s.selectedDiff
	s.mu.Unlock()

	if cl != nil && !unavailable && cl.Mode() == api.AuthModeCompanion {
		if selectedFile != "" {
			s.viewFileReader(c, selectedWSID, selectedFile, s.deps.OnOpenFile == nil)
			return
		}
		if selectedDiff {
			s.viewDiffReader(c, selectedWSID, s.deps.OnOpenDiff == nil)
			return
		}
	}
	s.viewOverviewBody(c)
}

// ViewOverview renders the /live/workspaces route inside Shell's TabLive router stack.
func (s *Screen) ViewOverview(c *ui.Context, _ bool) {
	s.drainPending()
	s.syncClientState()
	s.viewOverviewBody(c)
}

// ViewFileRoute renders /live/workspaces/file inside Shell's TabLive router stack
// without duplicating the top-bar back button.
func (s *Screen) ViewFileRoute(c *ui.Context, _ bool) {
	s.drainPending()
	s.syncClientState()
	s.mu.Lock()
	wsID := s.selectedWSID
	relPath := s.selectedFile
	s.mu.Unlock()
	if relPath == "" {
		ui.Box(c).Fill().Background(c.Theme().Background)
		return
	}
	s.viewFileReader(c, wsID, relPath, false)
}

// ViewDiffRoute renders /live/workspaces/diff inside Shell's TabLive router stack
// without duplicating the top-bar back button.
func (s *Screen) ViewDiffRoute(c *ui.Context, _ bool) {
	s.drainPending()
	s.syncClientState()
	s.mu.Lock()
	wsID := s.selectedWSID
	hasDiff := s.selectedDiff
	s.mu.Unlock()
	if !hasDiff {
		ui.Box(c).Fill().Background(c.Theme().Background)
		return
	}
	s.viewDiffReader(c, wsID, false)
}

func (s *Screen) syncClientState() {
	cl := s.activeClient()
	s.mu.Lock()
	if cl == nil {
		if s.lastClient != nil || len(s.workspaces) > 0 || s.selectedFile != "" || s.selectedDiff {
			s.clearStateLocked(nil, false)
		}
	} else if cl.Mode() != api.AuthModeCompanion {
		if s.lastClient != cl || !s.unavailable || s.selectedFile != "" || s.selectedDiff {
			s.clearStateLocked(cl, true)
			s.loadedOnce = true
		}
	} else if s.lastClient != nil && s.lastClient != cl {
		s.clearStateLocked(cl, false)
	}
	s.mu.Unlock()
}

func (s *Screen) viewOverviewBody(c *ui.Context) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	cl := s.activeClient()
	s.mu.Lock()
	loading := s.loading
	loadedOnce := s.loadedOnce
	unavailable := s.unavailable
	syncErr := s.syncErr
	notice := s.inlineNotice
	workspaces := append([]api.WorkspaceSummary(nil), s.workspaces...)
	selectedWSID := s.selectedWSID
	s.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		if cl == nil {
			components.EmptyState(c, theme.IconFolder,
				i18n.T("ws.empty.connect_title"),
				i18n.T("ws.empty.connect_body"),
				i18n.T("rooms.open_hub"), func() {
					if s.deps.OnOpenConnect != nil {
						s.deps.OnOpenConnect()
					}
				})
			return
		}
		if unavailable || cl.Mode() != api.AuthModeCompanion {
			components.EmptyState(c, theme.IconShield,
				i18n.T("ws.unavailable_title"),
				i18n.T("ws.unavailable_body"),
				i18n.T("common.refresh"), func() {
					go s.Refresh(context.Background())
				})
			return
		}

		// Sticky workspace switcher + segment control header.
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(8, 14, 6, 14).Gap(8).Shrink(0).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Row(c).Grow(1).Basis(0).AlignItems(ui.Center).Gap(6).Children(func() {
						theme.IconBox(c, 16, ex.Info, theme.IconFolder)
						ui.Text(c, i18n.Tf("ws.count_label", map[string]any{"count": len(workspaces)})).
							FontSize(13).FontWeight(600).TextColor(t.Text).MaxLines(1)
					})
					refBtn := components.CompactSecondaryButton(c, i18n.T("common.refresh"), theme.IconRefresh, loading)
					refBtn.MinHeight(theme.TouchTarget)
					if refBtn.Clicked() {
						components.HapticLight()
						go s.Refresh(context.Background())
					}
				})

				if notice != "" {
					components.StatusBanner(c, components.ToneSuccess, notice, i18n.T("common.ok"), func() {
						s.mu.Lock()
						s.inlineNotice = ""
						s.mu.Unlock()
					})
				}
				if syncErr != "" {
					components.ErrorInline(c, syncErr, func() {
						go s.Refresh(context.Background())
					})
				}

				if len(workspaces) > 0 {
					s.viewWorkspaceChips(c, workspaces, selectedWSID)
					if components.SegmentedControl(c, &s.segment,
						i18n.T("ws.tab.changes"),
						i18n.T("ws.tab.files"),
						i18n.T("ws.tab.commits")) {
						components.HapticLight()
					}
				}
			})
		})

		scroll := ui.Scroll(c.Key("ws_scroll")).FillWidth().Grow(1).Basis(0).TrackScroll(&s.listScroll)
		if scroll.PullToRefresh(&s.refreshState) {
			go func() {
				s.Refresh(context.Background())
				s.enqueueUI(func() {
					s.refreshState.Refreshing = false
				})
			}()
		}
		scroll.Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(6, 14, 24, 14).Gap(12).Children(func() {
					if loading && !loadedOnce {
						components.LoadingSkeleton(c, 3)
						return
					}
					if len(workspaces) == 0 {
						components.EmptyState(c, theme.IconFolder,
							i18n.T("ws.empty.none_title"),
							i18n.T("ws.empty.none_body"),
							i18n.T("common.refresh"), func() {
								go s.Refresh(context.Background())
							})
						return
					}

					activeWS := findWorkspace(workspaces, selectedWSID)
					switch s.segment {
					case SegmentChanges:
						s.viewChangesSegment(c, activeWS)
					case SegmentFiles:
						s.viewFilesSegment(c, activeWS)
					case SegmentCommits:
						s.viewCommitsSegment(c, activeWS)
					}
				})
			})
		})
	})
}

func (s *Screen) viewWorkspaceChips(c *ui.Context, list []api.WorkspaceSummary, selectedID string) {
	t := c.Theme()
	ex := theme.Extra(t)
	ui.ScrollHorizontal(c).FillWidth().Children(func() {
		ui.Row(c).Gap(6).Padding(1, 1).Children(func() {
			for _, ws := range list {
				ws := ws
				active := ws.ID == selectedID
				bg := ex.MutedBg
				fg := t.TextMuted
				if active {
					bg = t.Accent
					fg = t.AccentText
				}
				chip := ui.Row(c.Key("ws_chip_" + ws.ID)).MinHeight(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleTab).Label(ws.Name).Checked(active)
				chip.Children(func() {
					ui.Row(c).Height(32).Padding(0, 12).Radius(999).
						Background(bg).AlignItems(ui.Center).Gap(6).Children(func() {
						ui.Text(c, ws.Name).FontSize(12).FontWeight(600).TextColor(fg).NoWrap()
						if ws.Branch != "" {
							ui.Text(c, ws.Branch).FontSize(11).TextColor(fg.Alpha(0.80)).NoWrap()
						}
						if ws.DirtyCount > 0 {
							dotCol := ex.Brand
							if active {
								dotCol = t.AccentText
							}
							ui.Box(c).Size(6, 6).Radius(3).Background(dotCol).Shrink(0)
						}
					})
				})
				if chip.Clicked() && !active {
					components.HapticLight()
					s.SelectWorkspace(ws.ID)
				}
			}
		})
	})
}

func (s *Screen) shareText(text string) {
	text = strings.TrimSpace(text)
	if text == "" {
		return
	}
	go func() {
		err := mygo.Share(mygo.ShareOptions{Text: text})
		switch {
		case errors.Is(err, errors.ErrUnsupported):
			s.toast(i18n.T("connect.share_unavailable"))
		case err != nil:
			s.toast(i18n.Tf("connect.share_failed", map[string]any{"err": err.Error()}))
		default:
			s.toast(i18n.T("ws.toast.shared"))
		}
	}()
}

func isWorkspaceUnavailable(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode == 404 || apiErr.StatusCode == 501 || apiErr.StatusCode == 405
	}
	return false
}

func containsWorkspace(list []api.WorkspaceSummary, id string) bool {
	for _, ws := range list {
		if ws.ID == id {
			return true
		}
	}
	return false
}

func findWorkspace(list []api.WorkspaceSummary, id string) api.WorkspaceSummary {
	for _, ws := range list {
		if ws.ID == id {
			return ws
		}
	}
	if len(list) > 0 {
		return list[0]
	}
	return api.WorkspaceSummary{}
}

func matchWorkspaceByPath(list []api.WorkspaceSummary, cwd string) string {
	cwd = strings.TrimSpace(strings.ReplaceAll(cwd, "\\", "/"))
	if cwd == "" || len(list) == 0 {
		return ""
	}
	bestID := ""
	bestScore := 0
	for _, ws := range list {
		disp := strings.TrimSpace(strings.ReplaceAll(ws.DisplayPath, "\\", "/"))
		root := strings.TrimSpace(ws.RootName)
		if disp != "" && (cwd == disp || strings.HasSuffix(cwd, "/"+strings.TrimPrefix(disp, "~/")) || strings.Contains(cwd, disp)) {
			if len(disp) > bestScore {
				bestScore = len(disp)
				bestID = ws.ID
			}
		}
		if root != "" && (strings.HasSuffix(cwd, "/"+root) || strings.Contains(cwd, "/"+root+"/")) {
			if len(root) > bestScore {
				bestScore = len(root)
				bestID = ws.ID
			}
		}
	}
	return bestID
}

func formatByteCount(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1024*1024 {
		return fmt.Sprintf("%.1f KB", float64(n)/1024.0)
	}
	return fmt.Sprintf("%.1f MB", float64(n)/(1024.0*1024.0))
}
