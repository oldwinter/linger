// Package terminals implements Linger Mobile's Pocket Command Center for
// herdr-core (hc) live agents and terminals across local and remote SSH machines.
package terminals

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/herdr"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Status filter indices for the Pocket Command Center overview.
const (
	FilterAll     = 0
	FilterBlocked = 1
	FilterWorking = 2
	FilterDone    = 3
)

const (
	machineFilterAll   = "__all__"
	machineFilterLocal = "__local__"
)

// Deps supplies host services and callbacks for the Terminals Pocket Command Center.
type Deps struct {
	Store           *state.AppStore
	Client          *herdr.Client
	Computers       []api.LocalComputer
	OnOpenConnect   func()
	OnOpenWorkspace func(cwd string)
	OnOpenTerminal  func(address string)
	OnCloseTerminal func()
	ShowToast       func(msg string)
	OnNotify        func()
}

// DisabledButtonColors returns WCAG AA compliant background, foreground, and border colors
// for disabled terminal controls (send button, quick keys) across Town Light and Town Dark.
func DisabledButtonColors(t *ui.Theme) (bg, fg, border ui.Color) {
	ex := theme.Extra(t)
	return ex.MutedBg, t.TextMuted, ex.SubtleBorder
}

// Screen owns state, background sync, attach lifecycle, and rendering for Terminals.
type Screen struct {
	deps Deps

	mu              sync.Mutex
	closed          bool
	pending         []func()
	selectedCompID  string
	loading         bool
	loadedOnce      bool
	unavailable     bool
	computerOffline bool
	syncError       string
	inlineNotice    string
	coreStatus      *herdr.CoreStatus
	terminals       []herdr.Terminal
	machines        []herdr.MachineView
	templates       []herdr.TemplateInfo
	busyAction      map[string]bool
	cachedHerdr     *herdr.Client
	cachedAPI       *api.Client
	cachedCompID    string

	// Active attach stream state (protected by mu).
	attach             *herdr.AttachClient
	attachAddr         string
	attachMode         herdr.AttachMode
	detailOutput       string
	detailRead         *herdr.ReadResult
	detailBusy         bool
	detailError        string
	detailNotice       string
	detailNoticeTone   components.Tone
	detailScrollBottom bool

	// UI-thread-only state.
	machineFilter       string
	statusFilter        int
	overviewSearchOpen  bool
	overviewQuery       string
	compPickerOpen      bool
	highRiskConfirmOpen bool
	highRiskTermAddr    string
	highRiskTermName    string
	highRiskPrompt      string
	listScroll          ui.ScrollState
	compScroll          ui.ScrollState
	detailScroll        ui.ScrollState
	plateToolbarScroll  ui.ScrollState
	detailKeysScroll    ui.ScrollState
	refreshState        ui.RefreshState
	blockedDrafts       map[string]*string

	// Detail view state (UI thread).
	detailAddress        string
	detailPrompt         string
	detailWrap           bool
	detailReadLines      int
	detailSearchOpen     bool
	detailSearchQuery    string
	detailMoreKeysOpen   bool
	interruptConfirmOpen bool
	killConfirmOpen      bool
	rmConfirmOpen        bool
	confirmTargetAdr     string
	confirmTargetNm      string

	// Quick Launch sheet state (UI thread).
	launchOpen     bool
	launchMode     int // 0: template, 1: custom command
	launchTemplate string
	launchTask     string
	launchCommand  string
	launchMachine  string // "" = local
	launchCwd      string
	launchName     string
	launchBusy     bool
	launchErr      string
}

// New constructs a Pocket Command Center Screen controller.
func New(deps Deps) *Screen {
	s := &Screen{
		deps:          deps,
		busyAction:    map[string]bool{},
		attachMode:    herdr.AttachModeDisconnected,
		machineFilter: machineFilterAll,
		blockedDrafts: map[string]*string{},
	}
	if deps.Client != nil && deps.Client.ComputerID() != "" {
		s.selectedCompID = deps.Client.ComputerID()
	}
	return s
}

// Close releases active attach streams and stops background activity.
func (s *Screen) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	att := s.attach
	s.attach = nil
	s.attachAddr = ""
	s.attachMode = herdr.AttachModeDisconnected
	s.mu.Unlock()

	if att != nil {
		_ = att.Close()
	}
}

// SelectComputer changes the active Local Computer and triggers a fresh sync.
func (s *Screen) SelectComputer(computerID string) {
	computerID = strings.TrimSpace(computerID)
	s.stopAttach()
	s.mu.Lock()
	if computerID != "" {
		s.selectedCompID = computerID
	}
	s.unavailable = false
	s.computerOffline = false
	s.syncError = ""
	s.mu.Unlock()

	s.enqueueUI(func() {
		s.detailAddress = ""
		s.machineFilter = machineFilterAll
	})
	go s.Refresh(context.Background())
}

// OpenTerminal switches directly into the Detail & Live Control view for address.
func (s *Screen) OpenTerminal(address string) {
	address = strings.TrimSpace(address)
	if address == "" {
		return
	}
	s.enqueueUI(func() {
		s.requestOpenTerminal(address)
	})
}

// StopAttach closes any active live WebSocket or polling attach stream without
// altering router history. Safe to call repeatedly from lifecycle or tab guards.
func (s *Screen) StopAttach() {
	s.stopAttach()
}

// ExitDetail stops any active attach stream and clears terminal detail state.
func (s *Screen) ExitDetail() {
	s.exitDetail()
}

// HasActiveAttach reports whether a live WebSocket or polling attach stream is open.
func (s *Screen) HasActiveAttach() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.attach != nil
}

// TerminalTitle returns the user-facing display title for a terminal address.
func (s *Screen) TerminalTitle(address string) string {
	address = strings.TrimSpace(address)
	if address == "" {
		return i18n.T("terminals.title")
	}
	title := strings.TrimSpace(s.findTerminal(address).DisplayName())
	if title == "" {
		return i18n.T("terminals.title")
	}
	return title
}

func (s *Screen) requestOpenTerminal(address string) {
	address = strings.TrimSpace(address)
	if address == "" {
		return
	}
	if s.deps.OnOpenTerminal != nil {
		s.deps.OnOpenTerminal(address)
		return
	}
	s.enterDetail(address)
}

// BlockedCount returns the current number of blocked terminals waiting for approval.
func (s *Screen) BlockedCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.unavailable || s.computerOffline {
		return 0
	}
	n := 0
	for _, term := range s.terminals {
		if term.IsBlocked() {
			n++
		}
	}
	if n == 0 && s.coreStatus != nil && s.coreStatus.Available && len(s.terminals) == 0 {
		return s.coreStatus.BlockedCount
	}
	return n
}

// Refresh syncs herdr-core status, live+finished terminals, SSH machines, and templates.
func (s *Screen) Refresh(ctx context.Context) {
	cl, compID, offline := s.activeClient()
	if cl == nil || (compID == "" && (cl.API() == nil || cl.API().Mode() != api.AuthModeCompanion)) {
		s.mu.Lock()
		s.loading = false
		s.mu.Unlock()
		s.notify()
		return
	}
	if offline {
		s.mu.Lock()
		s.loading = false
		s.loadedOnce = true
		s.unavailable = true
		s.computerOffline = true
		s.syncError = ""
		s.terminals = nil
		s.coreStatus = nil
		s.mu.Unlock()
		s.notify()
		return
	}

	s.mu.Lock()
	s.loading = true
	s.syncError = ""
	s.mu.Unlock()
	s.notify()

	var (
		wg        sync.WaitGroup
		statusRes herdr.CoreStatus
		statusErr error
		listRes   herdr.ListTerminalsResult
		listErr   error
		machRes   []herdr.MachineView
		machErr   error
		tplRes    []herdr.TemplateInfo
		tplErr    error
	)

	wg.Add(4)
	go func() {
		defer wg.Done()
		statusRes, statusErr = cl.Status(ctx)
	}()
	go func() {
		defer wg.Done()
		listRes, listErr = cl.ListTerminals(ctx, herdr.ListTerminalsOptions{All: true})
	}()
	go func() {
		defer wg.Done()
		machRes, machErr = cl.Machines(ctx)
	}()
	go func() {
		defer wg.Done()
		tplRes, tplErr = cl.Templates(ctx)
	}()
	wg.Wait()

	// Classify unavailable / computer-offline cleanly so missing routes or offline daemons never alarm or crash.
	isOffline := errors.Is(statusErr, herdr.ErrComputerOffline) || errors.Is(listErr, herdr.ErrComputerOffline)
	isUnavailable := isOffline ||
		(statusErr != nil && herdr.IsUnavailable(statusErr)) ||
		(listErr != nil && herdr.IsUnavailable(listErr)) ||
		(statusErr == nil && !statusRes.Available && listErr != nil)

	machines := mergeMachines(machRes, listRes.Machines, statusRes.Machines)

	s.mu.Lock()
	s.loading = false
	s.loadedOnce = true
	if isUnavailable {
		s.unavailable = true
		s.computerOffline = isOffline
		s.syncError = ""
		if statusErr == nil {
			cp := statusRes
			s.coreStatus = &cp
		} else {
			s.coreStatus = nil
		}
		s.terminals = nil
		s.machines = nil
		s.templates = nil
	} else {
		s.unavailable = false
		s.computerOffline = false
		if statusErr == nil {
			cp := statusRes
			s.coreStatus = &cp
		}
		if listErr == nil {
			s.terminals = listRes.Terminals
		}
		if len(machines) > 0 || (machErr == nil && listErr == nil) {
			s.machines = machines
		}
		if tplErr == nil {
			s.templates = tplRes
		}
		switch {
		case listErr != nil:
			s.syncError = presentHerdrError(listErr)
		case statusErr != nil:
			s.syncError = presentHerdrError(statusErr)
		default:
			s.syncError = ""
		}
	}
	s.mu.Unlock()
	s.notify()
}

// View renders the Pocket Command Center overview, terminal detail view, and launch sheets.
func (s *Screen) View(c *ui.Context) {
	s.drainPending()
	if s.detailAddress != "" {
		s.viewDetailOverlay(c, s.detailAddress)
		return
	}
	s.viewOverviewBody(c)
}

// ViewOverview renders the Terminals overview route inside Shell's navigation stack.
// When active is true, any lingering detail attach stream is torn down cleanly.
func (s *Screen) ViewOverview(c *ui.Context, active bool) {
	s.drainPending()
	if active && (s.detailAddress != "" || s.HasActiveAttach()) {
		s.exitDetail()
	}
	s.viewOverviewBody(c)
}

// ViewDetail renders the Terminal detail sub-route (/live/terminals/{address...})
// inside Shell's navigation stack without duplicating the top-bar back button.
func (s *Screen) ViewDetail(c *ui.Context, address string, active bool) {
	s.drainPending()
	address = strings.TrimSpace(address)
	if active && address != "" && s.detailAddress != address {
		s.enterDetail(address)
	}
	s.viewDetailOverlay(c, address)
}

func (s *Screen) viewDetailOverlay(c *ui.Context, address string) {
	s.mu.Lock()
	machines := append([]herdr.MachineView(nil), s.machines...)
	s.mu.Unlock()
	s.viewDetailForAddress(c, address)
	s.viewHighRiskEnterConfirmSheet(c)
	s.viewInterruptConfirmSheet(c)
	s.viewKillConfirmSheet(c)
	s.viewRemoveConfirmSheet(c)
	s.viewLaunchSheet(c, machines)
}

func (s *Screen) viewOverviewBody(c *ui.Context) {
	t := c.Theme()
	m := layout.Of(c)

	s.mu.Lock()
	machines := append([]herdr.MachineView(nil), s.machines...)
	s.mu.Unlock()

	computers := s.computers()
	cl, activeCompID, _ := s.activeClient()

	s.mu.Lock()
	loading := s.loading
	loadedOnce := s.loadedOnce
	unavailable := s.unavailable
	compOffline := s.computerOffline
	syncErr := s.syncError
	notice := s.inlineNotice
	coreStatus := s.coreStatus
	allTerms := append([]herdr.Terminal(nil), s.terminals...)
	s.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		// Unpaired / disconnected empty state.
		if cl == nil && len(computers) == 0 {
			components.EmptyState(c, theme.IconTerminal,
				i18n.T("terminals.empty.connect_title"),
				i18n.T("terminals.empty.connect_body"),
				i18n.T("rooms.open_hub"), func() {
					if s.deps.OnOpenConnect != nil {
						s.deps.OnOpenConnect()
					}
				})
			return
		}
		if activeCompID == "" && len(computers) == 0 && (cl == nil || cl.API() == nil || cl.API().Mode() != api.AuthModeCompanion) {
			components.EmptyState(c, theme.IconHost,
				i18n.T("terminals.empty.no_computers_title"),
				i18n.T("terminals.empty.no_computers_body"),
				i18n.T("common.refresh"), func() {
					go s.Refresh(context.Background())
				})
			return
		}

		// Compact sticky control header: 1 consolidated Computer+Machine bar + 1 status filter row.
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(8, 14, 6, 14).Gap(6).Shrink(0).Children(func() {
				s.viewConsolidatedScopeRow(c, computers, activeCompID, machines, allTerms, loading, unavailable)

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

				if !unavailable {
					if components.SegmentedControl(c, &s.statusFilter,
						i18n.T("terminals.filter.all"),
						i18n.T("terminals.filter.blocked"),
						i18n.T("terminals.filter.working"),
						i18n.T("terminals.filter.done")) {
						components.HapticLight()
					}
					if s.overviewSearchOpen {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
							ui.TextInput(c.Key("terminals_overview_search"), &s.overviewQuery).Grow(1).Basis(0).MinHeight(42).
								Placeholder(i18n.T("terminals.search_placeholder")).
								Label(i18n.T("terminals.search_a11y"))
							if strings.TrimSpace(s.overviewQuery) != "" {
								clr := components.CompactSecondaryButton(c, i18n.T("ws.files.clear_search"), nil, false)
								clr.MinHeight(42)
								if clr.Clicked() {
									s.overviewQuery = ""
								}
							}
						})
					}
				}
			})
		})

		scroll := ui.Scroll(c.Key("terminals_overview")).FillWidth().Grow(1).Basis(0).TrackScroll(&s.listScroll)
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
				ui.Column(c).FillWidth().Padding(6, 14, 24, 14).Gap(11).Children(func() {
					if loading && !loadedOnce {
						components.LoadingSkeleton(c, 3)
						return
					}
					if unavailable {
						body := i18n.T("terminals.empty.unavailable_body")
						if compOffline {
							body = i18n.T("terminals.empty.offline_body")
						} else if coreStatus != nil && strings.TrimSpace(coreStatus.Reason) != "" {
							body = strings.TrimSpace(coreStatus.Reason)
						}
						components.EmptyState(c, theme.IconTerminal,
							i18n.T("terminals.empty.unavailable_title"),
							body,
							i18n.T("common.retry"), func() {
								components.HapticLight()
								go s.Refresh(context.Background())
							})
						if s.deps.OnOpenConnect != nil {
							ui.Row(c).FillWidth().Justify(ui.Center).Children(func() {
								checkBtn := components.SecondaryTouchButton(c, i18n.T("terminals.empty.check_connection"), false)
								checkBtn.MinWidth(180)
								if checkBtn.Clicked() {
									components.HapticLight()
									s.deps.OnOpenConnect()
								}
							})
						}
						return
					}

					actionsRendered := false
					if m.Width >= 560 {
						s.viewCoreSummaryActionStrip(c, coreStatus, allTerms, loading)
						actionsRendered = true
					} else if coreStatus != nil && coreStatus.Available {
						s.viewCoreSummaryOnlyStrip(c, *coreStatus, allTerms)
					}

					visibleTerms := filterTerminalsByQuery(allTerms, s.overviewQuery)
					blockedTerms := filterBlockedByMachine(visibleTerms, s.machineFilter)
					if len(allTerms) == 0 {
						if !actionsRendered {
							ui.Row(c).FillWidth().Justify(ui.End).AlignItems(ui.Center).Gap(6).Children(func() {
								s.viewCompactActionButtons(c, loading)
							})
						}
						components.EmptyState(c, theme.IconTerminal,
							i18n.T("terminals.empty.none_title"),
							i18n.T("terminals.empty.none_body"),
							i18n.T("terminals.launch_btn"), func() {
								components.HapticLight()
								s.openLaunchSheet()
							})
						return
					}

					// When viewing Working or Done while an agent is blocked, show a single
					// tappable jump banner so approval requests are never missed.
					if len(blockedTerms) > 0 && s.statusFilter != FilterAll && s.statusFilter != FilterBlocked {
						bannerText := i18n.Tf("terminals.blocked.banner", map[string]any{"count": len(blockedTerms)})
						components.StatusBanner(c, components.ToneBrand, bannerText, i18n.T("terminals.filter.blocked"), func() {
							components.HapticLight()
							s.statusFilter = FilterBlocked
						})
					}

					// Priority Blocked Inbox at top (no duplicate cards underneath).
					showBlockedInbox := len(blockedTerms) > 0 && (s.statusFilter == FilterAll || s.statusFilter == FilterBlocked)
					if showBlockedInbox {
						var headerTrailing func()
						if !actionsRendered {
							actionsRendered = true
							headerTrailing = func() { s.viewCompactActionButtons(c, loading) }
						}
						s.viewBlockedInbox(c, blockedTerms, m, headerTrailing)
					}

					if s.statusFilter == FilterBlocked {
						if len(blockedTerms) == 0 {
							if !actionsRendered {
								ui.Row(c).FillWidth().Justify(ui.End).AlignItems(ui.Center).Gap(6).Children(func() {
									s.viewCompactActionButtons(c, loading)
								})
							}
							s.viewFilteredEmpty(c)
						}
						return
					}

					filtered := filterTerminals(visibleTerms, s.machineFilter, s.statusFilter)
					if showBlockedInbox {
						filtered = excludeBlockedTerminals(filtered)
					}
					if len(filtered) == 0 {
						if !showBlockedInbox {
							if !actionsRendered {
								ui.Row(c).FillWidth().Justify(ui.End).AlignItems(ui.Center).Gap(6).Children(func() {
									s.viewCompactActionButtons(c, loading)
								})
							}
							s.viewFilteredEmpty(c)
						}
						return
					}

					groups := groupTerminalsHierarchically(filtered)
					var listTrailing func()
					if !actionsRendered {
						listTrailing = func() { s.viewCompactActionButtons(c, loading) }
					}
					components.SectionEyebrow(c, i18n.Tf("terminals.list.section_title", map[string]any{"count": len(filtered)}), listTrailing)
					s.viewTerminalGroups(c, groups, m)
				})
			})
		})
	})

	s.viewComputerPickerSheet(c, computers, activeCompID)
	s.viewHighRiskEnterConfirmSheet(c)
	s.viewLaunchSheet(c, machines)
}

func (s *Screen) viewFilteredEmpty(c *ui.Context) {
	components.EmptyState(c, theme.IconTerminal,
		i18n.T("terminals.empty.filtered_title"),
		i18n.T("terminals.empty.filtered_body"),
		i18n.T("terminals.empty.show_all"), func() {
			components.HapticLight()
			s.machineFilter = machineFilterAll
			s.statusFilter = FilterAll
			s.overviewQuery = ""
		})
}

func filterTerminalsByQuery(terms []herdr.Terminal, query string) []herdr.Terminal {
	needle := strings.ToLower(strings.TrimSpace(query))
	if needle == "" {
		return terms
	}
	out := make([]herdr.Terminal, 0, len(terms))
	for _, term := range terms {
		st := term.EffectiveStatus()
		hay := strings.ToLower(term.DisplayName() + " " + term.Address + " " + term.EffectiveApp() + " " + term.EffectiveCwd() + " " + term.EffectiveMachine() + " " + st.Msg + " " + st.Title)
		if strings.Contains(hay, needle) {
			out = append(out, term)
		}
	}
	return out
}

func (s *Screen) viewConsolidatedScopeRow(c *ui.Context, computers []api.LocalComputer, activeCompID string, machines []herdr.MachineView, terms []herdr.Terminal, loading, unavailable bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	var activeComp *api.LocalComputer
	for i := range computers {
		if computers[i].ComputerID == activeCompID {
			cp := computers[i]
			activeComp = &cp
			break
		}
	}
	if activeComp == nil && len(computers) > 0 {
		cp := computers[0]
		activeComp = &cp
	}

	ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
		// Compact single computer selector pill (opens Switch Computer ActionSheet when 2+ computers exist)
		// so neighboring computer names never clip harshly at 390px.
		if activeComp != nil {
			online := strings.EqualFold(activeComp.Status, "online")
			dotCol := t.Success
			if !online {
				dotCol = t.Warning
			}
			canSwitch := len(computers) > 1
			compLabel := i18n.Tf("terminals.list.computer_a11y", map[string]any{"name": activeComp.DisplayName})
			if canSwitch {
				compLabel = i18n.Tf("terminals.list.select_computer_a11y", map[string]any{"name": activeComp.DisplayName})
			}
			compPill := ui.Row(c.Key("comp_picker_pill")).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(compLabel).Checked(true)
			bg := t.Accent
			if canSwitch && compPill.Pressed() {
				bg = t.AccentPressed
			}
			compPill.Children(func() {
				ui.Row(c).Height(32).Padding(0, 11).Radius(999).Background(bg).
					AlignItems(ui.Center).Gap(5).Children(func() {
					ui.Box(c).Size(6, 6).Radius(3).Background(dotCol).Shrink(0)
					ui.Text(c, activeComp.DisplayName).FontSize(12.5).FontWeight(600).TextColor(t.AccentText).NoWrap()
					if canSwitch {
						theme.IconBox(c, 12, t.AccentText.Alpha(0.85), theme.IconChevronDown)
					}
				})
			})
			if compPill.Clicked() && canSwitch {
				components.HapticLight()
				s.compPickerOpen = true
			}
		} else if activeCompID != "" {
			components.StatusDotPill(c, activeCompID, components.ToneInfo)
		}

		if unavailable {
			ui.Box(c).Grow(1).Basis(0)
			syncLbl := i18n.T("common.sync")
			if loading {
				syncLbl = i18n.T("common.syncing")
			}
			refBtn := components.CompactIconButton(c, syncLbl, theme.IconRefresh, loading)
			if refBtn.Clicked() {
				components.HapticLight()
				go s.Refresh(context.Background())
			}
			return
		}

		// Whisper vertical divider between Computer selector and scrollable Machine filter pills.
		ui.Box(c).Width(1).Height(18).Background(ex.Divider).Shrink(0)
		s.viewMachineChipsInline(c, machines, terms)
	})
}

func (s *Screen) viewComputerPickerSheet(c *ui.Context, computers []api.LocalComputer, activeCompID string) {
	if len(computers) <= 1 {
		s.compPickerOpen = false
		return
	}
	actions := make([]mobile.Action, 0, len(computers))
	for _, comp := range computers {
		comp := comp
		lbl := comp.DisplayName
		if comp.ComputerID == activeCompID {
			lbl = "\u2713 " + lbl
		}
		if !strings.EqualFold(comp.Status, "online") {
			lbl += " · " + i18n.StatusLabel("offline")
		}
		actions = append(actions, mobile.Action{
			Label: lbl,
			OnTap: func() {
				if comp.ComputerID != activeCompID {
					components.HapticLight()
					s.SelectComputer(comp.ComputerID)
				}
			},
		})
	}
	components.ActionSheet(c, &s.compPickerOpen, mobile.ActionSheetOptions{
		Title:  i18n.T("terminals.list.select_computer_title"),
		Cancel: i18n.T("common.cancel"),
	}, actions...)
}

func (s *Screen) coreSummaryText(st herdr.CoreStatus, terms []herdr.Terminal) (string, int) {
	liveCount := st.LiveCount
	blockedCount := st.BlockedCount
	workingCount := st.WorkingCount
	if len(terms) > 0 {
		liveCount, blockedCount, workingCount = 0, 0, 0
		for _, term := range terms {
			if !term.IsFinished() {
				liveCount++
			}
			if term.IsBlocked() {
				blockedCount++
			}
			if term.IsWorking() {
				workingCount++
			}
		}
	}
	if strings.TrimSpace(st.Version) != "" {
		return i18n.Tf("terminals.core_summary", map[string]any{
			"version": st.Version,
			"live":    liveCount,
			"blocked": blockedCount,
			"working": workingCount,
		}), blockedCount
	}
	return i18n.Tf("terminals.core_summary_no_ver", map[string]any{
		"live":    liveCount,
		"blocked": blockedCount,
		"working": workingCount,
	}), blockedCount
}

func (s *Screen) viewCoreSummaryOnlyStrip(c *ui.Context, st herdr.CoreStatus, terms []herdr.Terminal) {
	t := c.Theme()
	ex := theme.Extra(t)
	summary, blockedCount := s.coreSummaryText(st, terms)
	ui.Row(c).FillWidth().Padding(7, 12).Radius(12).Background(ex.MutedBg).
		AlignItems(ui.Center).Gap(7).Children(func() {
		dotCol := t.Success
		if blockedCount > 0 {
			dotCol = t.Warning
		}
		ui.Box(c).Size(6, 6).Radius(3).Background(dotCol).Shrink(0)
		ui.Text(c, summary).FontSize(11.5).FontWeight(500).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
	})
}

func (s *Screen) viewCompactActionButtons(c *ui.Context, loading bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	ui.Row(c).AlignItems(ui.Center).Gap(4).Shrink(0).Children(func() {
		launchBtn := components.CompactPrimaryButton(c, i18n.T("terminals.launch_short"), nil, false)
		launchBtn.MinHeight(theme.TouchTarget).Padding(6, 10)
		if launchBtn.Clicked() {
			components.HapticLight()
			s.openLaunchSheet()
		}

		searchActive := s.overviewSearchOpen || strings.TrimSpace(s.overviewQuery) != ""
		searchBg := ex.MutedBg
		searchFg := t.TextMuted
		if searchActive {
			searchBg = ex.BrandTint
			searchFg = ex.BrandText
		}
		searchBtn := ui.Row(c.Key("terminals_search_toggle")).Size(theme.TouchTarget, theme.TouchTarget).
			AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
			Role(ui.RoleButton).Label(i18n.T("terminals.search_a11y")).Checked(s.overviewSearchOpen)
		if !searchActive && searchBtn.Pressed() {
			searchBg = t.SurfacePressed
		}
		searchBtn.Children(func() {
			ui.Row(c).Size(34, 34).Radius(17).Background(searchBg).
				AlignItems(ui.Center).Justify(ui.Center).Children(func() {
				theme.IconBox(c, 15, searchFg, theme.IconSearch)
			})
		})
		if searchBtn.Clicked() {
			components.HapticLight()
			s.overviewSearchOpen = !s.overviewSearchOpen
			if !s.overviewSearchOpen {
				s.overviewQuery = ""
			}
		}

		syncLbl := i18n.T("common.sync")
		if loading {
			syncLbl = i18n.T("common.syncing")
		}
		refBtn := components.CompactIconButton(c, syncLbl, theme.IconRefresh, loading)
		if refBtn.Clicked() {
			components.HapticLight()
			go s.Refresh(context.Background())
		}
	})
}

func (s *Screen) viewCoreSummaryActionStrip(c *ui.Context, st *herdr.CoreStatus, terms []herdr.Terminal, loading bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	var summary string
	var blockedCount int
	if st != nil && st.Available {
		summary, blockedCount = s.coreSummaryText(*st, terms)
	}

	ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
		if summary != "" {
			ui.Row(c).Grow(1).Basis(0).Padding(8, 12).Radius(12).Background(ex.MutedBg).
				AlignItems(ui.Center).Gap(7).Children(func() {
				dotCol := t.Success
				if blockedCount > 0 {
					dotCol = t.Warning
				}
				ui.Box(c).Size(6, 6).Radius(3).Background(dotCol).Shrink(0)
				ui.Text(c, summary).FontSize(11.5).FontWeight(500).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
			})
		} else {
			ui.Box(c).Grow(1).Basis(0)
		}
		s.viewCompactActionButtons(c, loading)
	})
}

func (s *Screen) viewMachineChipsInline(c *ui.Context, machines []herdr.MachineView, terms []herdr.Terminal) {
	t := c.Theme()
	ex := theme.Extra(t)

	type machineOption struct {
		id     string
		label  string
		online bool
		remote bool
	}
	opts := []machineOption{
		{id: machineFilterAll, label: i18n.T("terminals.machine.all"), online: true},
		{id: machineFilterLocal, label: i18n.T("terminals.machine.local"), online: true},
	}
	seen := map[string]bool{}
	for _, m := range machines {
		name := strings.TrimSpace(m.Name)
		if name == "" || strings.EqualFold(name, "local") || seen[name] {
			continue
		}
		seen[name] = true
		opts = append(opts, machineOption{id: name, label: name, online: m.IsOnline(), remote: true})
	}
	for _, term := range terms {
		m := term.EffectiveMachine()
		if m != "" && !seen[m] {
			seen[m] = true
			opts = append(opts, machineOption{id: m, label: m, online: true, remote: true})
		}
	}

	machScroll := ui.ScrollHorizontal(c).Grow(1).Basis(0).TrackScroll(&s.compScroll)
	if s.compScroll.MaxX > 2 && s.compScroll.X < s.compScroll.MaxX-2 {
		canvasBg := t.Background
		machScroll.DrawOver(func(p *ui.Painter, r ui.Rect) {
			p.FillGradient(ui.Rect{X: r.X + r.W - 18, Y: r.Y, W: 18, H: r.H}, ui.LinearGradient{
				Angle: 90,
				Stops: []ui.GradientStop{
					{Color: canvasBg.Alpha(0), At: 0},
					{Color: canvasBg, At: 1},
				},
			}, 0)
		})
	}
	machScroll.Children(func() {
		ui.Row(c).Gap(3).Padding(0, 1).AlignItems(ui.Center).Children(func() {
			for _, opt := range opts {
				opt := opt
				active := s.machineFilter == opt.id
				bg := ui.Transparent
				fg := t.TextMuted
				if active {
					bg = ex.ElevatedBg
					if !t.Dark {
						bg = t.Surface
					}
					fg = t.Text
				}
				chip := ui.Row(c.Key("mach_" + opt.id)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleButton).Label(i18n.Tf("terminals.list.machine_a11y", map[string]any{"name": opt.label})).Checked(active)
				if !active && chip.Pressed() {
					bg = t.SurfacePressed
				}
				chip.Children(func() {
					pill := ui.Row(c).Height(30).Padding(0, 11).Radius(999).Background(bg).AlignItems(ui.Center).Gap(5)
					if active && !t.Dark {
						pill.Shadow(0, 1, 3, 0, ex.CardShadow)
					}
					pill.Children(func() {
						if opt.remote {
							dot := t.Success
							if !opt.online {
								dot = t.Warning
							}
							ui.Box(c).Size(6, 6).Radius(3).Background(dot).Shrink(0)
						}
						txt := ui.Text(c, opt.label).FontSize(12).TextColor(fg).NoWrap()
						if active {
							txt.FontWeight(600)
						} else {
							txt.FontWeight(500)
						}
					})
				})
				if chip.Clicked() && !active {
					components.HapticLight()
					s.machineFilter = opt.id
				}
			}
		})
	})
}

func (s *Screen) viewBlockedInbox(c *ui.Context, blocked []herdr.Terminal, m layout.Metrics, headerTrailing func()) {
	t := c.Theme()

	// Single tightly grouped editorial header (eliminates redundant stacked banner + eyebrow).
	ui.Column(c).FillWidth().Gap(2).Children(func() {
		components.SectionEyebrow(c, i18n.Tf("terminals.blocked.section_title", map[string]any{"count": len(blocked)}), headerTrailing)
		ui.Text(c, i18n.T("terminals.blocked.section_sub")).FontSize(12).TextColor(t.TextMuted).Padding(0, 4)
	})

	blockedCols := 1
	if len(blocked) >= 2 && m.GridColumns >= 2 {
		blockedCols = 2
	}
	ui.Column(c.Key("blocked_grid")).FillWidth().Gap(10).Children(func() {
		layout.TwoColumnCards(c, blockedCols, 10, len(blocked), func(i int) {
			term := blocked[i]
			st := term.EffectiveStatus()
			msg := strings.TrimSpace(st.Msg)
			if msg == "" {
				msg = i18n.T("terminals.blocked.prompt_fallback")
			}
			draft := s.blockedDraftFor(term.Address)
			busy := s.isBusy(term.Address)

			card := ui.Column(c.Key("blocked_"+term.Address)).FillWidth().Background(t.Surface).Radius(16).Clip().
				Padding(16, 16, 16, 16).Gap(11)
			components.ApplyCardElevation(card, t)
			card.Children(func() {
				// Identity header: name/address + app + machine + Inspect button.
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
							ui.Text(c, term.DisplayName()).FontSize(15.5).FontWeight(700).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(1)
							components.StatusDotPill(c, i18n.StatusLabel("blocked"), components.ToneBrand)
							if kind := strings.TrimSpace(st.Kind); kind != "" {
								components.StatusPill(c, i18n.TerminalBlockKindLabel(kind), components.ToneInfo)
							}
						})
						meta := term.EffectiveApp() + " · " + s.machineLabel(term.EffectiveMachine())
						if term.Name != "" && term.Name != term.Address {
							meta = term.Address + " · " + meta
						}
						ui.Text(c, meta).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
					})
					inspBtn := components.CompactSecondaryButton(c, i18n.T("terminals.blocked.inspect_btn"), nil, false)
					inspBtn.MinHeight(theme.TouchTarget).Padding(7, 12)
					if inspBtn.Clicked() {
						components.HapticLight()
						s.requestOpenTerminal(term.Address)
					}
				})

				// Linked Room / WorkItem / Parent / Keep badges directly on the approval card.
				s.viewTerminalBadges(c, term)

				// OSC 7501 approval message, optional detail, & cwd on deep ink monospace plate.
				plate := theme.TerminalPlateColors(t)
				ui.Column(c).FillWidth().Padding(12, 14).Radius(12).Background(plate.Bg).Border(1, plate.Border).Gap(4).Children(func() {
					ui.Text(c, msg).Font("monospace").FontSize(12.5).FontWeight(600).LineHeight(1.38).TextColor(plate.Ink)
					if det := strings.TrimSpace(st.Detail); det != "" {
						ui.Text(c, det).Font("monospace").FontSize(11.5).LineHeight(1.36).TextColor(plate.Muted).MaxLines(2)
					}
					if cwd := term.EffectiveCwd(); cwd != "" {
						ui.Text(c, cwd).Font("monospace").FontSize(11).TextColor(plate.Muted).MaxLines(1)
					}
				})

				// Scenario C: On-device commute risk triage badge for blocked terminal prompts.
				var triageRisk edgemodel.RiskLevel
				if s.deps.Store != nil && s.deps.Store.Snapshot().Prefs.EdgeAI.DecisionTriageEnabled() {
					if em := s.deps.Store.EdgeModel(); em != nil {
						if triage, err := em.TriageHerdrPrompt(context.Background(), term.DisplayName(), term.EffectiveApp(), st.Kind, msg, st.Detail, term.EffectiveCwd()); err == nil {
							triageRisk = triage.Risk
							components.EdgeTriageStrip(c, triage)
						}
					}
				}
				highRisk := triageRisk == edgemodel.RiskHigh || isHighRiskTerminalPrompt(st.Kind, msg, st.Detail)

				// Comfortable >=44pt quick approval keys (Enter, Esc, Up, Down, y, n).
				// For high-risk prompts, Enter is styled neutrally and gated by a confirmation sheet
				// so a stray thumb tap cannot approve a destructive command or migration.
				quickKeys := []struct {
					label   string
					key     string
					primary bool
				}{
					{"Enter", "enter", !highRisk},
					{"Esc", "esc", false},
					{"\u2191", "up", false},
					{"\u2193", "down", false},
					{"y", "y", false},
					{"n", "n", false},
				}
				ui.ScrollHorizontal(c).FillWidth().Children(func() {
					ui.Row(c).Gap(6).Padding(1, 1).Children(func() {
						for _, qk := range quickKeys {
							qk := qk
							btn := quickKeyButton(c, "qk_"+term.Address+"_"+qk.key, qk.label, qk.primary, busy)
							if btn.Clicked() {
								if qk.key == "enter" && highRisk {
									components.HapticWarning()
									s.highRiskTermAddr = term.Address
									s.highRiskTermName = term.DisplayName()
									s.highRiskPrompt = msg
									s.highRiskConfirmOpen = true
								} else {
									s.sendKeysAsync(term.Address, term.DisplayName(), []string{qk.key}, qk.label)
								}
							}
						}
					})
				})

				// >=44pt custom reply composer with CAS guard (if="blocked", turn, force=true).
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
					ui.TextInput(c.Key("reply_in_"+term.Address), draft).Grow(1).Basis(0).MinHeight(44).
						Placeholder(i18n.T("terminals.blocked.reply_placeholder")).
						Label(i18n.Tf("terminals.blocked.reply_a11y", map[string]any{"name": term.DisplayName()})).
						Disabled(busy)
					sendLbl := i18n.T("terminals.blocked.send_btn")
					if busy {
						sendLbl = i18n.T("terminals.sending")
					}
					sendBtn := sendTouchButton(c, "reply_send_"+term.Address, sendLbl, busy || strings.TrimSpace(*draft) == "")
					if sendBtn.Clicked() {
						reply := strings.TrimSpace(*draft)
						if reply != "" {
							s.sendBlockedReplyAsync(term, reply)
						}
					}
				})
			})
		})
	})
}

func (s *Screen) viewTerminalBadges(c *ui.Context, term herdr.Terminal) {
	hasExit := term.IsFinished() && term.ExitCode != nil
	hasBadges := strings.TrimSpace(term.Parent) != "" || term.RoomLabel() != "" || term.WorkItemLabel() != "" || term.Keep || hasExit
	if !hasBadges {
		return
	}
	ui.Row(c).FillWidth().Wrap().Gap(5).Children(func() {
		if p := strings.TrimSpace(term.Parent); p != "" {
			components.StatusPill(c, "\u21b3 "+i18n.Tf("terminals.list.subagent_of", map[string]any{"parent": p}), components.ToneNeutral)
		}
		if rm := term.RoomLabel(); rm != "" {
			components.StatusPill(c, i18n.Tf("terminals.list.room_badge", map[string]any{"room": rm}), components.ToneInfo)
		}
		if wi := term.WorkItemLabel(); wi != "" {
			components.StatusPill(c, i18n.Tf("terminals.list.work_item_badge", map[string]any{"item": wi}), components.ToneBrand)
		}
		if term.Keep {
			components.StatusPill(c, i18n.T("terminals.list.keep_badge"), components.ToneSuccess)
		}
		if hasExit {
			exitTone := components.ToneNeutral
			if *term.ExitCode != 0 {
				exitTone = components.ToneDanger
			}
			components.StatusPill(c, i18n.Tf("terminals.list.exit_code", map[string]any{"code": *term.ExitCode}), exitTone)
		}
	})
}

func (s *Screen) viewHighRiskEnterConfirmSheet(c *ui.Context) {
	if strings.TrimSpace(s.highRiskTermAddr) == "" {
		s.highRiskConfirmOpen = false
		return
	}
	addr := s.highRiskTermAddr
	name := s.highRiskTermName
	prompt := s.highRiskPrompt
	components.ActionSheet(c, &s.highRiskConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("terminals.blocked.confirm_title"),
		Message: prompt,
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("terminals.blocked.confirm_enter"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			if s.currentDetailAddress() == addr {
				s.detailSendKeysAsync(addr, name, "enter", "Enter")
			} else {
				s.sendKeysAsync(addr, name, []string{"enter"}, "Enter")
			}
		},
	})
}

func isHighRiskTerminalPrompt(kind, msg, detail string) bool {
	hay := strings.ToLower(strings.TrimSpace(kind + " " + msg + " " + detail))
	if hay == "" {
		return false
	}
	for _, token := range []string{
		"migration", "migrate", "drop ", "delete", "rm -rf", "rm -r",
		"--force", "force push", "reset --hard", "truncate", "production",
		"prod ", "sudo ", "chmod ", "chown ", "destroy", "deploy",
		"database", "kubectl delete", "terraform apply", "terraform destroy",
		"confirm_destructive", "destructive",
	} {
		if strings.Contains(hay, token) {
			return true
		}
	}
	return false
}

func (s *Screen) viewTerminalGroups(c *ui.Context, groups [][]orderedTerminal, m layout.Metrics) {
	if m.GridColumns >= 2 && len(groups) >= 2 {
		// Balance parent+child groups across 2 independent columns by estimated height weight
		// so foldable viewports never create ~180px empty dead zones beside parent+child clusters.
		var leftGroups, rightGroups [][]orderedTerminal
		leftWeight, rightWeight := 0, 0
		for _, grp := range groups {
			w := 2 + (len(grp) - 1)
			if leftWeight <= rightWeight {
				leftGroups = append(leftGroups, grp)
				leftWeight += w
			} else {
				rightGroups = append(rightGroups, grp)
				rightWeight += w
			}
		}
		ui.Row(c.Key("terms_grid")).FillWidth().AlignItems(ui.Start).Gap(10).Children(func() {
			ui.Column(c.Key("terms_col_l")).Grow(1).Basis(0).Gap(10).Children(func() {
				for _, grp := range leftGroups {
					s.viewTerminalGroupCard(c, grp)
				}
			})
			ui.Column(c.Key("terms_col_r")).Grow(1).Basis(0).Gap(10).Children(func() {
				for _, grp := range rightGroups {
					s.viewTerminalGroupCard(c, grp)
				}
			})
		})
		return
	}

	ui.Column(c.Key("terms_grid")).FillWidth().Gap(10).Children(func() {
		for _, grp := range groups {
			s.viewTerminalGroupCard(c, grp)
		}
	})
}

func (s *Screen) viewTerminalGroupCard(c *ui.Context, grp []orderedTerminal) {
	if len(grp) == 0 {
		return
	}
	if len(grp) == 1 {
		s.viewTerminalCard(c, grp[0].term, grp[0].isChild)
		return
	}
	t := c.Theme()
	ex := theme.Extra(t)
	parent := grp[0].term

	surface := ui.Column(c.Key("grp_card_" + parent.Address)).FillWidth().Background(t.Surface).Radius(18).Clip()
	components.ApplyCardElevation(surface, t)
	surface.Children(func() {
		s.viewTerminalCardInner(c, parent)
		for _, childEntry := range grp[1:] {
			ch := childEntry.term
			st := ch.EffectiveStatus()
			tone := statusTone(st.State)
			components.InsetDivider(c, 16)

			row := ui.Row(c.Key("term_"+ch.Address)).FillWidth().MinHeight(54).
				Padding(10, 14, 10, 16).Gap(10).AlignItems(ui.Center).
				Role(ui.RoleButton).Label(i18n.Tf("terminals.list.row_a11y", map[string]any{
				"name":   ch.DisplayName(),
				"status": i18n.StatusLabel(st.State),
			}))
			if row.Pressed() {
				row.Background(t.SurfacePressed)
			}
			row.Children(func() {
				ui.Box(c).Width(2).Height(32).Radius(1).Background(ex.Brand.Alpha(0.45)).Shrink(0)
				ui.Column(c).Grow(1).Basis(0).Gap(3).Children(func() {
					ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
						ui.Text(c, ch.DisplayName()).FontSize(13.5).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
						components.StatusDotPill(c, i18n.StatusLabel(st.State), tone)
					})
					s.viewTerminalBadges(c, ch)
					preview := strings.TrimSpace(st.Msg)
					if preview == "" {
						preview = strings.TrimSpace(st.Title)
					}
					if preview == "" {
						preview = ch.EffectiveApp() + " · " + s.machineLabel(ch.EffectiveMachine())
					}
					if preview != "" {
						ui.Text(c, preview).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
					}
				})
				theme.IconBox(c, 14, ex.TextSubtle, theme.IconChevronRight)
			})
			if row.Clicked() {
				components.HapticLight()
				s.requestOpenTerminal(ch.Address)
			}
		}
	})
}

func (s *Screen) viewTerminalCardInner(c *ui.Context, term herdr.Terminal) {
	t := c.Theme()
	ex := theme.Extra(t)
	st := term.EffectiveStatus()
	tone := statusTone(st.State)

	card := ui.Column(c.Key("term_"+term.Address)).FillWidth().Padding(14, 16).Gap(8).
		Role(ui.RoleButton).Label(i18n.Tf("terminals.list.row_a11y", map[string]any{
		"name":   term.DisplayName(),
		"status": i18n.StatusLabel(st.State),
	}))
	if card.Pressed() {
		card.Background(t.SurfacePressed)
	}
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, term.DisplayName()).FontSize(14.5).FontWeight(600).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(1)
				sub := term.EffectiveApp() + " · " + s.machineLabel(term.EffectiveMachine())
				if term.Name != "" && term.Name != term.Address {
					sub = term.Address + " · " + sub
				}
				ui.Text(c, sub).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
			})
			components.StatusDotPill(c, i18n.StatusLabel(st.State), tone)
			theme.IconBox(c, 15, ex.TextSubtle, theme.IconChevronRight)
		})

		s.viewTerminalBadges(c, term)

		preview := strings.TrimSpace(st.Msg)
		if preview == "" {
			preview = strings.TrimSpace(st.Title)
		}
		if preview == "" {
			preview = strings.TrimSpace(term.Title)
		}
		if preview == "" {
			preview = strings.TrimSpace(term.Where)
		}
		if preview != "" {
			ui.Text(c, preview).FontSize(12.5).LineHeight(1.35).TextColor(t.Text).MaxLines(2)
		}

		if pct, hasProg := st.ProgressPercent(); hasProg && !term.IsFinished() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Progress(c, float64(pct)/100.0).Grow(1).Basis(0).Height(4)
				ui.Text(c, fmt.Sprintf("%d%%", pct)).FontSize(11.5).FontWeight(600).TextColor(ex.Info).NoWrap()
			})
		}

		if cwd := term.EffectiveCwd(); cwd != "" {
			ui.Text(c, cwd).Font("monospace").FontSize(11).TextColor(t.TextMuted).MaxLines(1)
		}
	})
	if card.Clicked() {
		components.HapticLight()
		s.requestOpenTerminal(term.Address)
	}
}

func (s *Screen) viewTerminalCard(c *ui.Context, term herdr.Terminal, isChild bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	st := term.EffectiveStatus()
	tone := statusTone(st.State)

	outer := ui.Row(c.Key("term_" + term.Address)).FillWidth().AlignItems(ui.Stretch)
	if isChild {
		outer.Padding(0, 0, 0, 14).Gap(8)
	}
	outer.Children(func() {
		if isChild {
			ui.Box(c).Width(2).Background(ex.SubtleBorder).Radius(1).Shrink(0)
		}
		card := ui.Column(c).Grow(1).Basis(0).Background(t.Surface).Radius(18).Padding(14, 16).Gap(8).
			Role(ui.RoleButton).Label(i18n.Tf("terminals.list.row_a11y", map[string]any{
			"name":   term.DisplayName(),
			"status": i18n.StatusLabel(st.State),
		}))
		components.ApplyCardElevation(card, t)
		if card.Pressed() {
			card.Background(t.SurfacePressed)
		}
		card.Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					ui.Text(c, term.DisplayName()).FontSize(14.5).FontWeight(600).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(1)
					sub := term.EffectiveApp() + " · " + s.machineLabel(term.EffectiveMachine())
					if term.Name != "" && term.Name != term.Address {
						sub = term.Address + " · " + sub
					}
					ui.Text(c, sub).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
				})
				components.StatusDotPill(c, i18n.StatusLabel(st.State), tone)
				theme.IconBox(c, 15, ex.TextSubtle, theme.IconChevronRight)
			})

			s.viewTerminalBadges(c, term)

			// Preview line: OSC 7501 msg or title/where.
			preview := strings.TrimSpace(st.Msg)
			if preview == "" {
				preview = strings.TrimSpace(st.Title)
			}
			if preview == "" {
				preview = strings.TrimSpace(term.Title)
			}
			if preview == "" {
				preview = strings.TrimSpace(term.Where)
			}
			if preview != "" {
				ui.Text(c, preview).FontSize(12.5).LineHeight(1.35).TextColor(t.Text).MaxLines(2)
			}

			// Live working progress bar when OSC 7501 progress is reported.
			if pct, hasProg := st.ProgressPercent(); hasProg && !term.IsFinished() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Progress(c, float64(pct)/100.0).Grow(1).Basis(0).Height(4)
					ui.Text(c, fmt.Sprintf("%d%%", pct)).FontSize(11.5).FontWeight(600).TextColor(ex.Info).NoWrap()
				})
			}

			if cwd := term.EffectiveCwd(); cwd != "" {
				ui.Text(c, cwd).Font("monospace").FontSize(11).TextColor(t.TextMuted).MaxLines(1)
			}
		})
		if card.Clicked() {
			components.HapticLight()
			s.requestOpenTerminal(term.Address)
		}
	})
}

func quickKeyButton(c *ui.Context, keyID, label string, primary, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	var bg, fg ui.Color
	switch {
	case disabled:
		bg, fg, _ = DisabledButtonColors(t)
	case primary:
		bg = t.Accent
		fg = t.AccentText
	default:
		if t.Dark {
			bg = ex.ElevatedBg
		} else {
			bg = ex.MutedBg
		}
		fg = t.Text
	}

	btn := ui.Row(c.Key(keyID)).MinHeight(44).MinWidth(44).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled && btn.Pressed() {
		if primary {
			bg = t.AccentPressed
		} else {
			bg = t.SurfacePressed
		}
	}
	btn.Children(func() {
		ui.Row(c).Height(34).MinWidth(38).Padding(0, 8).Radius(10).Background(bg).
			AlignItems(ui.Center).Justify(ui.Center).Children(func() {
			ui.Text(c, label).Font("monospace").FontSize(12).FontWeight(600).TextColor(fg).NoWrap()
		})
	})
	return btn
}

func sendTouchButton(c *ui.Context, keyID, label string, disabled bool) ui.Element {
	t := c.Theme()
	var bg, fg ui.Color
	if disabled {
		bg, fg, _ = DisabledButtonColors(t)
	} else {
		bg = t.Accent
		fg = t.AccentText
	}
	btn := ui.Row(c.Key(keyID)).MinHeight(44).MinWidth(64).Padding(10, 16).Radius(999).Background(bg).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled && btn.Pressed() {
		btn.Background(t.AccentPressed).Scale(0.985, 0.985)
	}
	btn.Children(func() {
		ui.Text(c, label).FontSize(13).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

func (s *Screen) sendBlockedReplyAsync(term herdr.Terminal, text string) {
	cl, _, _ := s.activeClient()
	if cl == nil {
		return
	}
	address := term.Address
	displayName := term.DisplayName()
	if !s.trySetBusy(address) {
		return
	}
	components.HapticLight()
	go func() {
		req := herdr.SendRequest{
			Address: address,
			Text:    text,
			If:      "blocked",
			Force:   true,
		}
		if term.Turn > 0 {
			turn := term.Turn
			req.Turn = &turn
		}
		_, err := cl.Send(context.Background(), req)
		s.clearBusy(address)
		if err != nil {
			if errors.Is(err, herdr.ErrPreconditionFailed) {
				components.HapticWarning()
				s.toast(i18n.Tf("terminals.toast.cas_stale", map[string]any{"name": displayName}))
				s.Refresh(context.Background())
				return
			}
			components.HapticWarning()
			s.mu.Lock()
			s.syncError = presentHerdrError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		components.HapticSuccess()
		s.enqueueUI(func() {
			if d := s.blockedDrafts[address]; d != nil {
				*d = ""
			}
		})
		s.toast(i18n.Tf("terminals.toast.delivered", map[string]any{"name": displayName}))
		s.Refresh(context.Background())
	}()
}

func (s *Screen) sendKeysAsync(address, displayName string, keys []string, keyLabel string) {
	cl, _, _ := s.activeClient()
	if cl == nil {
		return
	}
	if !s.trySetBusy(address) {
		return
	}
	components.HapticLight()
	go func() {
		_, err := cl.Keys(context.Background(), herdr.KeysRequest{
			Address: address,
			Keys:    keys,
		})
		s.clearBusy(address)
		if err != nil {
			components.HapticWarning()
			msg := presentHerdrError(err)
			s.mu.Lock()
			s.syncError = msg
			s.detailError = msg
			s.mu.Unlock()
			s.notify()
			return
		}
		components.HapticSuccess()
		s.toast(i18n.Tf("terminals.toast.keys_sent", map[string]any{"key": keyLabel, "name": displayName}))
		if s.currentDetailAddress() == address {
			s.mu.Lock()
			s.detailScrollBottom = true
			s.mu.Unlock()
			s.refreshDetailSnapshot(context.Background(), address)
		}
		s.Refresh(context.Background())
	}()
}

func presentHerdrError(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, herdr.ErrNotConnected):
		return i18n.T("terminals.err.not_connected")
	case errors.Is(err, herdr.ErrComputerOffline):
		return i18n.T("terminals.err.offline")
	case errors.Is(err, herdr.ErrUnavailable):
		return i18n.T("terminals.err.unavailable")
	case errors.Is(err, herdr.ErrTerminalNotFound):
		return i18n.T("terminals.err.not_found")
	case errors.Is(err, herdr.ErrUnauthorized):
		return i18n.T("err.session_expired")
	case errors.Is(err, herdr.ErrPreconditionFailed):
		return i18n.T("err.conflict")
	}
	var ce *herdr.ClientError
	if errors.As(err, &ce) && ce.Cause != nil {
		return api.PresentError(ce.Cause)
	}
	return api.PresentError(err)
}

func (s *Screen) activeClient() (*herdr.Client, string, bool) {
	computers := s.computers()

	s.mu.Lock()
	compID := s.selectedCompID
	s.mu.Unlock()

	if compID == "" && len(computers) > 0 {
		for _, comp := range computers {
			if strings.EqualFold(comp.Status, "online") {
				compID = comp.ComputerID
				break
			}
		}
		if compID == "" {
			compID = computers[0].ComputerID
		}
		s.mu.Lock()
		if s.selectedCompID == "" {
			s.selectedCompID = compID
		} else {
			compID = s.selectedCompID
		}
		s.mu.Unlock()
	}

	offline := false
	for _, comp := range computers {
		if comp.ComputerID == compID {
			if comp.Status != "" && !strings.EqualFold(comp.Status, "online") {
				offline = true
			}
			break
		}
	}

	if s.deps.Client != nil {
		if compID != "" && s.deps.Client.ComputerID() != compID {
			return s.deps.Client.WithComputer(compID), compID, offline
		}
		cid := compID
		if cid == "" {
			cid = s.deps.Client.ComputerID()
		}
		return s.deps.Client, cid, offline
	}
	if s.deps.Store != nil {
		if ac := s.deps.Store.Client(); ac != nil {
			if compID == "" {
				snap := s.deps.Store.Snapshot()
				if snap.CompanionStatus != nil && strings.TrimSpace(snap.CompanionStatus.ComputerID) != "" {
					compID = strings.TrimSpace(snap.CompanionStatus.ComputerID)
				}
			}
			s.mu.Lock()
			if s.cachedHerdr == nil || s.cachedAPI != ac || s.cachedCompID != compID {
				s.cachedHerdr = herdr.NewClientFromAPI(ac, compID)
				s.cachedAPI = ac
				s.cachedCompID = compID
			}
			cached := s.cachedHerdr
			s.mu.Unlock()
			return cached, compID, offline
		}
	}
	return nil, compID, offline
}

func (s *Screen) computers() []api.LocalComputer {
	if len(s.deps.Computers) > 0 {
		return s.deps.Computers
	}
	if s.deps.Store != nil {
		return s.deps.Store.Snapshot().Computers
	}
	return nil
}

func (s *Screen) machineLabel(machine string) string {
	if strings.TrimSpace(machine) == "" {
		return i18n.T("terminals.machine.local")
	}
	return machine
}

func (s *Screen) blockedDraftFor(address string) *string {
	if p, ok := s.blockedDrafts[address]; ok {
		return p
	}
	v := ""
	s.blockedDrafts[address] = &v
	return &v
}

func (s *Screen) trySetBusy(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.busyAction[key] {
		return false
	}
	s.busyAction[key] = true
	return true
}

func (s *Screen) clearBusy(key string) {
	s.mu.Lock()
	delete(s.busyAction, key)
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) isBusy(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.busyAction[key]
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

func (s *Screen) notify() {
	if s.deps.OnNotify != nil {
		s.deps.OnNotify()
	}
}

func (s *Screen) toast(msg string) {
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return
	}
	if s.deps.ShowToast != nil {
		s.deps.ShowToast(msg)
		return
	}
	s.mu.Lock()
	s.inlineNotice = msg
	s.mu.Unlock()
	s.notify()
}

func statusTone(st string) components.Tone {
	switch strings.ToLower(strings.TrimSpace(st)) {
	case "blocked":
		return components.ToneBrand
	case "working", "running", "busy":
		return components.ToneInfo
	case "idle", "ready", "live":
		return components.ToneSuccess
	case "error", "failed":
		return components.ToneDanger
	default:
		return components.ToneNeutral
	}
}

func filterBlockedByMachine(terms []herdr.Terminal, machineFilter string) []herdr.Terminal {
	var out []herdr.Terminal
	for _, term := range terms {
		if !term.IsBlocked() {
			continue
		}
		if !matchesMachineFilter(term, machineFilter) {
			continue
		}
		out = append(out, term)
	}
	return out
}

func excludeBlockedTerminals(terms []herdr.Terminal) []herdr.Terminal {
	var out []herdr.Terminal
	for _, term := range terms {
		if !term.IsBlocked() {
			out = append(out, term)
		}
	}
	return out
}

func filterTerminals(terms []herdr.Terminal, machineFilter string, statusFilter int) []herdr.Terminal {
	var out []herdr.Terminal
	for _, term := range terms {
		if !matchesMachineFilter(term, machineFilter) {
			continue
		}
		switch statusFilter {
		case FilterBlocked:
			if !term.IsBlocked() {
				continue
			}
		case FilterWorking:
			if !term.IsWorking() {
				continue
			}
		case FilterDone:
			if !term.IsFinished() {
				continue
			}
		}
		out = append(out, term)
	}
	return out
}

func matchesMachineFilter(term herdr.Terminal, filter string) bool {
	switch filter {
	case "", machineFilterAll:
		return true
	case machineFilterLocal:
		return term.EffectiveMachine() == ""
	default:
		return strings.EqualFold(term.EffectiveMachine(), filter)
	}
}

type orderedTerminal struct {
	term    herdr.Terminal
	isChild bool
}

// groupTerminalsHierarchically keeps each parent terminal bonded with its child
// sub-agents so both single-column phones and 2-column unfolded foldables preserve
// visual parent-child hierarchy.
func groupTerminalsHierarchically(terms []herdr.Terminal) [][]orderedTerminal {
	sorted := append([]herdr.Terminal(nil), terms...)
	sort.SliceStable(sorted, func(i, j int) bool {
		pi := terminalSortRank(sorted[i])
		pj := terminalSortRank(sorted[j])
		if pi != pj {
			return pi < pj
		}
		return sorted[i].Address < sorted[j].Address
	})

	byAddr := make(map[string]herdr.Terminal, len(sorted))
	childrenOf := make(map[string][]herdr.Terminal)
	for _, term := range sorted {
		byAddr[term.Address] = term
	}

	var roots []herdr.Terminal
	for _, term := range sorted {
		p := strings.TrimSpace(term.Parent)
		if p != "" && p != term.Address {
			if _, hasParent := byAddr[p]; hasParent {
				childrenOf[p] = append(childrenOf[p], term)
				continue
			}
		}
		roots = append(roots, term)
	}

	var groups [][]orderedTerminal
	emitted := make(map[string]bool, len(sorted))
	var collect func(term herdr.Terminal, child bool, dst *[]orderedTerminal)
	collect = func(term herdr.Terminal, child bool, dst *[]orderedTerminal) {
		if emitted[term.Address] {
			return
		}
		emitted[term.Address] = true
		*dst = append(*dst, orderedTerminal{term: term, isChild: child || strings.TrimSpace(term.Parent) != ""})
		for _, ch := range childrenOf[term.Address] {
			collect(ch, true, dst)
		}
	}
	for _, r := range roots {
		var grp []orderedTerminal
		collect(r, false, &grp)
		if len(grp) > 0 {
			groups = append(groups, grp)
		}
	}
	for _, term := range sorted {
		if emitted[term.Address] {
			continue
		}
		var grp []orderedTerminal
		collect(term, strings.TrimSpace(term.Parent) != "", &grp)
		if len(grp) > 0 {
			groups = append(groups, grp)
		}
	}
	return groups
}

func terminalSortRank(term herdr.Terminal) int {
	switch {
	case term.IsBlocked():
		return 0
	case term.IsWorking():
		return 1
	case !term.IsFinished():
		return 2
	default:
		return 3
	}
}

func mergeMachines(groups ...[]herdr.MachineView) []herdr.MachineView {
	seen := map[string]int{}
	var out []herdr.MachineView
	for _, g := range groups {
		for _, m := range g {
			name := strings.TrimSpace(m.Name)
			if name == "" {
				continue
			}
			if idx, ok := seen[name]; ok {
				if out[idx].Version == "" {
					out[idx].Version = m.Version
				}
				if out[idx].EffectiveState() == "" {
					out[idx].State = m.EffectiveState()
				}
				if out[idx].Online == nil && m.Online != nil {
					v := *m.Online
					out[idx].Online = &v
				}
				continue
			}
			seen[name] = len(out)
			out = append(out, m)
		}
	}
	return out
}
