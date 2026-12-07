// Package pinnedcards implements LingerX Mobile's #06-A Pinned Live Cards Wall:
// a V3 Swiss Ceramic native sheet displaying structured, secret-free summary_json
// cards synced across Web, Desktop floating windows (up to 3), and Mobile (up to 20),
// with OS WidgetKit/Glance summary previews, deep-link focus, metadata editing,
// opt-in untrusted HTML WebView preview, and explicit unpin confirmation.
package pinnedcards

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
	"github.com/oldwinter/linger/mobile/internal/deeplink"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Deps supplies host store, window handle, and navigation callbacks for Pinned Cards.
type Deps struct {
	Store      *state.AppStore
	Window     *mygo.Window
	OnOpenRoom func(roomID string)
	ShowToast  func(tone components.Tone, msg string)
	CopyText   func(text string)
}

// Screen owns the Pinned Live Cards Wall sheet, card detail/editor sheet,
// OS widget preview toggle, opt-in sandboxed WebView preview, and unpin confirm.
type Screen struct {
	deps Deps

	mu              sync.Mutex
	open            bool
	sheetOpen       bool // UI-thread-only mirror for mobile.Sheet
	focusedID       string
	filterDesktop   bool
	showWidgetPrev  bool
	opBusy          bool
	opGen           uint64
	inlineNotice    string
	inlineErr       string
	lastClient      *api.Client
	wallScroll      ui.ScrollState
	detailOpen      bool
	detailSheetOpen bool // UI-thread-only mirror for detail mobile.Sheet
	detailID        string
	editTitle       string
	editHeadline    string
	editSizeIdx     int // 0: compact, 1: medium, 2: wide
	editDesktopPin  bool
	editErr         string
	unpinConfirm    bool
	unpinSheetOpen  bool // UI-thread-only mirror for ActionSheet
	unpinTargetID   string
	unpinTargetName string
	htmlOpen        bool
	htmlSheetOpen   bool // UI-thread-only mirror for WebView preview mobile.Sheet
	htmlTitle       string
	htmlContent     string
	htmlWebView     *mygo.WebView
	webViewFactory  func(mygo.WebViewOptions) (*mygo.WebView, error)
}

// New constructs a Pinned Live Cards Wall screen controller.
func New(deps Deps) *Screen {
	return &Screen{
		deps: deps,
	}
}

// SetWindow updates the mygo.Window used for opt-in untrusted HTML WebView previews.
func (s *Screen) SetWindow(w *mygo.Window) {
	s.mu.Lock()
	s.deps.Window = w
	s.mu.Unlock()
}

// Close destroys any live preview WebView and clears ephemeral state.
func (s *Screen) Close() {
	s.destroyHTMLWebView()
	s.mu.Lock()
	s.opGen++
	s.open = false
	s.detailOpen = false
	s.unpinConfirm = false
	s.htmlOpen = false
	s.htmlTitle = ""
	s.htmlContent = ""
	s.mu.Unlock()
}

// ResetForHostChange closes host-scoped detail/preview sheets and wipes ephemeral drafts.
func (s *Screen) ResetForHostChange() {
	s.destroyHTMLWebView()
	s.mu.Lock()
	s.opGen++
	s.focusedID = ""
	s.inlineNotice = ""
	s.inlineErr = ""
	s.detailOpen = false
	s.detailID = ""
	s.editTitle = ""
	s.editHeadline = ""
	s.editErr = ""
	s.unpinConfirm = false
	s.unpinTargetID = ""
	s.unpinTargetName = ""
	s.htmlOpen = false
	s.htmlTitle = ""
	s.htmlContent = ""
	s.opBusy = false
	s.mu.Unlock()
}

// IsOpen reports whether the Pinned Live Cards Wall sheet is currently presented.
func (s *Screen) IsOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.open
}

// Open presents the Pinned Live Cards Wall sheet, optionally highlighting and
// opening focusWidgetID (from a chat card tap or lingerx://widget/<id> deep link).
func (s *Screen) Open(focusWidgetID string) {
	focusWidgetID = strings.TrimSpace(focusWidgetID)
	s.mu.Lock()
	s.open = true
	s.focusedID = focusWidgetID
	s.inlineErr = ""
	s.inlineNotice = ""
	if focusWidgetID != "" {
		s.filterDesktop = false
	}
	s.mu.Unlock()

	if s.deps.Store != nil {
		snap := s.deps.Store.Snapshot()
		if focusWidgetID != "" {
			for _, w := range snap.PinnedWidgets {
				if w.ID == focusWidgetID {
					s.openDetail(w)
					break
				}
			}
		}
		if startClient := s.deps.Store.Client(); startClient != nil && strings.TrimSpace(snap.TenantID) != "" {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				_ = s.deps.Store.RefreshPinnedWidgets(ctx)
				if s.deps.Store.Client() != startClient {
					return
				}
				if focusWidgetID != "" {
					fresh := s.deps.Store.Snapshot()
					for _, w := range fresh.PinnedWidgets {
						if w.ID == focusWidgetID {
							s.mu.Lock()
							stillOpen := s.open && s.focusedID == focusWidgetID && !s.detailOpen
							s.mu.Unlock()
							if stillOpen {
								s.openDetail(w)
								s.deps.Store.Notify()
							}
							break
						}
					}
				}
			}()
		}
		s.deps.Store.Notify()
	}
}

// Dismiss closes the Pinned Live Cards Wall and releases any open preview WebView.
func (s *Screen) Dismiss() {
	s.destroyHTMLWebView()
	s.mu.Lock()
	s.open = false
	s.detailOpen = false
	s.unpinConfirm = false
	s.htmlOpen = false
	s.htmlContent = ""
	s.mu.Unlock()
	if s.deps.Store != nil {
		s.deps.Store.Notify()
	}
}

// OSWidgetSnapshot projects the active host's pinned live cards into a zero-secret
// structured snapshot for iOS WidgetKit and Android Glance.
func (s *Screen) OSWidgetSnapshot(snap state.Snapshot, now time.Time) pushbridge.OSWidgetPinnedSnapshot {
	hostID, hostName := "", ""
	if snap.ActiveHost != nil {
		hostID = snap.ActiveHost.ID
		hostName = snap.ActiveHost.Name
	}
	return pushbridge.BuildOSWidgetPinnedSnapshot(hostID, hostName, snap.PinnedWidgets, now)
}

func (s *Screen) syncClientChanged() {
	if s.deps.Store == nil {
		return
	}
	cl := s.deps.Store.Client()
	s.mu.Lock()
	changed := s.lastClient != nil && s.lastClient != cl
	s.lastClient = cl
	s.mu.Unlock()
	if changed {
		s.ResetForHostChange()
	}
}

// View renders the Pinned Live Cards Wall modal sheet (when open) plus its child sheets.
func (s *Screen) View(c *ui.Context, snap state.Snapshot) {
	s.syncClientChanged()
	s.mu.Lock()
	wantOpen := s.open
	s.mu.Unlock()
	s.sheetOpen = wantOpen
	mobile.Sheet(c, &s.sheetOpen, mobile.SheetOptions{
		Detents: []float32{0.86, 0.96},
		Label:   i18n.T("pinned.wall_title"),
	}, func() {
		s.ViewContent(c, snap, true)
	})
	if wantOpen && !s.sheetOpen {
		s.destroyHTMLWebView()
		s.mu.Lock()
		s.open = false
		s.detailOpen = false
		s.unpinConfirm = false
		s.htmlOpen = false
		s.htmlContent = ""
		s.mu.Unlock()
	}
	s.viewDetailSheet(c, snap)
	s.viewHTMLPreviewSheet(c)
	s.viewUnpinConfirmSheet(c)
}

// ViewContent renders the standalone Pinned Live Cards Wall body (usable inside
// sheets as well as golden/visual snapshot tests).
func (s *Screen) ViewContent(c *ui.Context, snap state.Snapshot, showClose bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	s.mu.Lock()
	filterDesktop := s.filterDesktop
	showWidgetPrev := s.showWidgetPrev
	focusedID := s.focusedID
	inlineNotice := s.inlineNotice
	inlineErr := s.inlineErr
	s.mu.Unlock()

	maxWidgets := snap.PinnedWidgetsMax
	if maxWidgets <= 0 {
		maxWidgets = api.DefaultMaxPinnedWidgets
	}
	maxDesktop := snap.PinnedWidgetsMaxDesktop
	if maxDesktop <= 0 {
		maxDesktop = api.DefaultMaxDesktopPinnedWidgets
	}

	visible := make([]api.PinnedWidget, 0, len(snap.PinnedWidgets))
	for _, w := range snap.PinnedWidgets {
		if filterDesktop && !w.DesktopPinned {
			continue
		}
		visible = append(visible, w)
	}

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		// Header bar
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(10, 16, 8, 16).Gap(8).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("pinned.wall_title")).FontSize(18).Bold().LetterSpacing(-0.2).TextColor(t.Text).MaxLines(1)
						ui.Text(c, i18n.Tf("pinned.capacity_meta", map[string]any{
							"count":       len(snap.PinnedWidgets),
							"max":         maxWidgets,
							"desktop":     snap.PinnedWidgetsDesktopCount,
							"max_desktop": maxDesktop,
						})).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
					})
					ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
						refBtn := ui.Row(c).Size(theme.TouchTarget, theme.TouchTarget).Radius(12).
							Background(ex.MutedBg).Border(1, ex.SubtleBorder).
							AlignItems(ui.Center).Justify(ui.Center).
							Role(ui.RoleButton).Label(i18n.T("common.refresh")).
							Disabled(snap.PinnedWidgetsLoading || snap.ActiveHost == nil)
						if refBtn.Pressed() {
							refBtn.Background(t.SurfacePressed)
						}
						refBtn.Children(func() {
							theme.IconBox(c, 16, t.Text, theme.IconRefresh)
						})
						if refBtn.Clicked() && s.deps.Store != nil {
							go func() {
								_ = s.deps.Store.RefreshPinnedWidgets(context.Background())
							}()
						}
						if showClose {
							closeBtn := ui.Row(c).Size(theme.TouchTarget, theme.TouchTarget).Radius(12).
								Background(ex.MutedBg).Border(1, ex.SubtleBorder).
								AlignItems(ui.Center).Justify(ui.Center).
								Role(ui.RoleButton).Label(i18n.T("common.close"))
							if closeBtn.Pressed() {
								closeBtn.Background(t.SurfacePressed)
							}
							closeBtn.Children(func() {
								theme.IconBox(c, 16, t.Text, theme.IconClose)
							})
							if closeBtn.Clicked() {
								s.Dismiss()
							}
						}
					})
				})

				// Filter & OS widget preview toggle pills (touch-safe >=44pt)
				ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Gap(6).Children(func() {
					allPill := wallFilterPill(c, i18n.Tf("pinned.filter_all", map[string]any{"count": len(snap.PinnedWidgets)}), !filterDesktop)
					if allPill.Clicked() {
						s.mu.Lock()
						s.filterDesktop = false
						s.mu.Unlock()
					}
					deskPill := wallFilterPill(c, i18n.Tf("pinned.filter_desktop", map[string]any{
						"count": snap.PinnedWidgetsDesktopCount,
						"max":   maxDesktop,
					}), filterDesktop)
					if deskPill.Clicked() {
						s.mu.Lock()
						s.filterDesktop = true
						s.mu.Unlock()
					}
					prevPill := wallFilterPill(c, i18n.T("pinned.os_widget_preview_btn"), showWidgetPrev)
					if prevPill.Clicked() {
						s.mu.Lock()
						s.showWidgetPrev = !s.showWidgetPrev
						s.mu.Unlock()
					}
				})

				if inlineNotice != "" {
					components.StatusBanner(c, components.ToneSuccess, inlineNotice, i18n.T("common.dismiss"), func() {
						s.mu.Lock()
						s.inlineNotice = ""
						s.mu.Unlock()
					})
				}
				if inlineErr != "" {
					components.StatusBanner(c, components.ToneDanger, inlineErr, i18n.T("common.dismiss"), func() {
						s.mu.Lock()
						s.inlineErr = ""
						s.mu.Unlock()
					})
				} else if snap.PinnedWidgetsErr != "" {
					components.ErrorInline(c, snap.PinnedWidgetsErr, func() {
						if s.deps.Store != nil {
							go func() {
								_ = s.deps.Store.RefreshPinnedWidgets(context.Background())
							}()
						}
					})
				}
			})
		})

		components.InsetDivider(c, 0)

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&s.wallScroll).Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 28, 16).Gap(12).Children(func() {
					if showWidgetPrev {
						s.viewOSWidgetPreviewStrip(c, snap)
					}

					if snap.PinnedWidgetsLoading && len(snap.PinnedWidgets) == 0 {
						components.LoadingSkeleton(c, 3)
						return
					}

					if len(visible) == 0 {
						emptyTitle := i18n.T("pinned.empty_title")
						emptyBody := i18n.T("pinned.empty_body")
						if filterDesktop {
							emptyTitle = i18n.T("pinned.empty_desktop_title")
							emptyBody = i18n.T("pinned.empty_desktop_body")
						}
						components.EmptyState(c, theme.IconPin, emptyTitle, emptyBody, "", nil)
						return
					}

					// Responsive layout: single-column on narrow phones; 2-column pairing
					// on wide/foldable displays (wide preset cards still span full width).
					if m.GridColumns >= 2 {
						for i := 0; i < len(visible); {
							cur := visible[i]
							preset := api.NormalizePinnedWidgetSizePreset(cur.SizePreset)
							if preset != api.PinnedWidgetSizeWide && i+1 < len(visible) &&
								api.NormalizePinnedWidgetSizePreset(visible[i+1].SizePreset) != api.PinnedWidgetSizeWide {
								next := visible[i+1]
								ui.Row(c.Key("pw_pair_" + cur.ID)).FillWidth().Gap(12).AlignItems(ui.Stretch).Children(func() {
									ui.Column(c).Grow(1).Basis(0).Children(func() {
										s.viewLiveCard(c, cur, cur.ID == focusedID, true)
									})
									ui.Column(c).Grow(1).Basis(0).Children(func() {
										s.viewLiveCard(c, next, next.ID == focusedID, true)
									})
								})
								i += 2
								continue
							}
							s.viewLiveCard(c, cur, cur.ID == focusedID, true)
							i++
						}
					} else {
						for _, w := range visible {
							s.viewLiveCard(c, w, w.ID == focusedID, false)
						}
					}
				})
			})
		})
	})
}

func (s *Screen) viewOSWidgetPreviewStrip(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	osSnap := s.OSWidgetSnapshot(snap, snap.PinnedWidgetsSyncedAt)

	card := ui.Column(c.Key("os_widget_preview")).FillWidth().Background(ex.SidebarBg).
		Radius(16).Padding(12, 14).Gap(8).Border(1, ex.SubtleBorder)
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Gap(6).Grow(1).Basis(0).Children(func() {
				theme.IconBox(c, 14, ex.BrandText, theme.IconShield)
				ui.Text(c, i18n.T("pinned.os_widget_title")).FontSize(12.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
			})
			components.StatusPill(c, i18n.T("pinned.os_widget_badge"), components.ToneSuccess)
		})
		ui.Text(c, i18n.T("pinned.os_widget_subtitle")).FontSize(11.5).TextColor(t.TextMuted).MaxLines(2)
		if len(osSnap.Cards) == 0 {
			ui.Text(c, i18n.T("pinned.os_widget_empty")).FontSize(11.5).TextColor(ex.TextSubtle)
			return
		}
		first := osSnap.Cards[0]
		tile := ui.Column(c).FillWidth().Background(t.Surface).Radius(14).Padding(11, 13).Gap(6).Border(1, ex.SubtleBorder)
		tile.Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
				ui.Text(c, first.Title).FontSize(13).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
				if first.DesktopPinned {
					components.StatusPill(c, i18n.T("pinned.desktop_badge"), components.ToneBrand)
				}
			})
			if first.Headline != "" {
				ui.Text(c, first.Headline).FontSize(11.5).TextColor(t.TextMuted).MaxLines(2)
			}
			if len(first.Metrics) > 0 {
				ui.Row(c).FillWidth().Gap(8).Wrap().Children(func() {
					for mi, mt := range first.Metrics {
						if mi >= 2 {
							break
						}
						dotCol := metricToneColor(t, api.PinnedWidgetMetricTone(mt.Tone))
						ui.Row(c.Key(fmt.Sprintf("os_m_%d", mi))).AlignItems(ui.Center).Gap(5).Children(func() {
							ui.Box(c).Size(6, 6).Radius(3).Background(dotCol)
							ui.Text(c, mt.Value).FontSize(12.5).Bold().TextColor(t.Text).NoWrap()
							ui.Text(c, mt.Label).FontSize(11).TextColor(t.TextMuted).NoWrap()
						})
					}
				})
			}
			ui.Text(c, first.DeepLinkURI).FontSize(10.5).TextColor(ex.TextSubtle).MaxLines(1)
		})
	})
}

func (s *Screen) viewLiveCard(c *ui.Context, w api.PinnedWidget, focused, isWide bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	preset := api.NormalizePinnedWidgetSizePreset(w.SizePreset)
	summary := api.SanitizePinnedWidgetSummary(w.SummaryJSON)

	padV := float32(14)
	if preset == api.PinnedWidgetSizeCompact {
		padV = 11
	}

	el := ui.Column(c.Key("pw_"+w.ID)).FillWidth().Background(t.Surface).Radius(18).
		Padding(padV, 15).Gap(10).
		Role(ui.RoleButton).Label(i18n.Tf("pinned.card_a11y", map[string]any{"title": w.Title}))
	components.ApplyCardElevation(el, t)
	if focused {
		el.Border(1.5, ex.Brand)
	}
	if el.Pressed() {
		el.Background(t.SurfacePressed)
	}

	el.Children(func() {
		// Card header row
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).Grow(1).Basis(0).AlignItems(ui.Center).Gap(7).Children(func() {
				theme.IconBox(c, 15, ex.BrandText, theme.IconPin)
				ui.Text(c, api.ScrubPinnedWidgetText(w.Title)).FontSize(15).FontWeight(600).
					LetterSpacing(-0.15).TextColor(t.Text).Grow(1).Basis(0).MaxLines(2)
			})
			ui.Row(c).AlignItems(ui.Center).Gap(5).Shrink(0).Children(func() {
				if w.DesktopPinned {
					components.StatusDotPill(c, i18n.T("pinned.desktop_badge"), components.ToneBrand)
				}
				components.StatusPill(c, sizePresetLabel(preset), components.ToneNeutral)
			})
		})

		// Structured headline or safe scrubbed fallback
		if summary.Headline != "" {
			maxLines := 2
			if preset == api.PinnedWidgetSizeWide {
				maxLines = 3
			}
			ui.Text(c, summary.Headline).FontSize(13).TextColor(t.TextMuted).MaxLines(maxLines)
		} else if len(summary.Metrics) == 0 {
			fallback := api.ExtractPlainTextFromHTMLFragment(w.HTMLFragment, 120)
			if fallback == "" {
				fallback = i18n.T("pinned.no_summary_fallback")
			}
			ui.Text(c, fallback).FontSize(12.5).TextColor(t.TextMuted).MaxLines(2)
		}

		// Structured metric tiles (zero raw HTML / zero script execution)
		if len(summary.Metrics) > 0 {
			cols := 2
			if isWide && preset == api.PinnedWidgetSizeWide {
				switch {
				case len(summary.Metrics) == 4:
					cols = 4
				case len(summary.Metrics) >= 3:
					cols = 3
				}
			}
			for i := 0; i < len(summary.Metrics); i += cols {
				end := min(i+cols, len(summary.Metrics))
				rowIdx := i
				ui.Row(c.Key(fmt.Sprintf("pw_mrow_%s_%d", w.ID, rowIdx))).FillWidth().Gap(8).Children(func() {
					for j := rowIdx; j < end; j++ {
						mt := summary.Metrics[j]
						viewMetricTile(c.Key(fmt.Sprintf("pw_m_%s_%d", w.ID, j)), mt)
					}
					for pad := end - rowIdx; pad < cols; pad++ {
						ui.Box(c).Grow(1).Basis(0)
					}
				})
			}
		}

		// Footer row
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			updated := summary.UpdatedLabel
			if updated == "" && !w.UpdatedAt.IsZero() {
				updated = w.UpdatedAt.Local().Format("01-02 15:04")
			}
			if updated != "" {
				ui.Text(c, updated).FontSize(11.5).TextColor(ex.TextSubtle).Grow(1).Basis(0).MaxLines(1)
			} else {
				ui.Box(c).Grow(1).Basis(0)
			}
			ui.Row(c).AlignItems(ui.Center).Gap(4).Shrink(0).Children(func() {
				ui.Text(c, i18n.T("pinned.manage_hint")).FontSize(11.5).FontWeight(500).TextColor(ex.BrandText).NoWrap()
				theme.IconBox(c, 13, ex.BrandText, theme.IconChevronRight)
			})
		})
	})

	if el.Clicked() {
		s.openDetail(w)
	}
}

func viewMetricTile(c *ui.Context, mt api.PinnedWidgetSummaryMetric) {
	t := c.Theme()
	ex := theme.Extra(t)
	tone := api.NormalizePinnedWidgetMetricTone(mt.Tone)
	bg, fg := metricTileColors(t, tone)

	tile := ui.Column(c).Grow(1).Basis(0).Background(bg).Radius(12).
		Padding(8, 10).Gap(2).Border(0.75, ex.SubtleBorder)
	tile.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(5).Children(func() {
			ui.Box(c).Size(6, 6).Radius(3).Background(fg).Shrink(0)
			ui.Text(c, mt.Label).FontSize(11).FontWeight(500).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
		})
		ui.Text(c, mt.Value).FontSize(15).Bold().LetterSpacing(-0.2).TextColor(t.Text).MaxLines(1)
	})
}

func metricToneColor(t *ui.Theme, tone api.PinnedWidgetMetricTone) ui.Color {
	ex := theme.Extra(t)
	switch tone {
	case api.PinnedWidgetMetricPositive:
		return t.Success
	case api.PinnedWidgetMetricWarning:
		return t.Warning
	case api.PinnedWidgetMetricDanger:
		return t.Danger
	default:
		return ex.BrandText
	}
}

func metricTileColors(t *ui.Theme, tone api.PinnedWidgetMetricTone) (bg, dot ui.Color) {
	ex := theme.Extra(t)
	switch tone {
	case api.PinnedWidgetMetricPositive:
		return ex.OKTint, t.Success
	case api.PinnedWidgetMetricWarning:
		return ex.WarnTint, t.Warning
	case api.PinnedWidgetMetricDanger:
		return ex.DangerTint, t.Danger
	default:
		return ex.MutedBg, ex.TextSubtle
	}
}

func wallFilterPill(c *ui.Context, label string, active bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.MutedBg
	fg := t.TextMuted
	if t.Dark {
		bg = ex.ElevatedBg
	}
	if active {
		bg = ex.DockActivePill
		fg = ex.DockActiveText
	}
	outer := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleTab).Label(label).Checked(active)
	outer.Children(func() {
		inner := ui.Row(c).Height(32).Padding(0, 12).Radius(999).Background(bg).AlignItems(ui.Center)
		if !active {
			inner.Border(1, ex.SubtleBorder)
		}
		inner.Children(func() {
			ui.Text(c, label).FontSize(12).FontWeight(600).TextColor(fg).NoWrap()
		})
	})
	return outer
}

func sizePresetToIndex(p api.PinnedWidgetSizePreset) int {
	switch api.NormalizePinnedWidgetSizePreset(p) {
	case api.PinnedWidgetSizeCompact:
		return 0
	case api.PinnedWidgetSizeWide:
		return 2
	default:
		return 1
	}
}

func indexToSizePreset(idx int) api.PinnedWidgetSizePreset {
	switch idx {
	case 0:
		return api.PinnedWidgetSizeCompact
	case 2:
		return api.PinnedWidgetSizeWide
	default:
		return api.PinnedWidgetSizeMedium
	}
}

func sizePresetLabel(p api.PinnedWidgetSizePreset) string {
	switch api.NormalizePinnedWidgetSizePreset(p) {
	case api.PinnedWidgetSizeCompact:
		return i18n.T("pinned.size_compact")
	case api.PinnedWidgetSizeWide:
		return i18n.T("pinned.size_wide")
	default:
		return i18n.T("pinned.size_medium")
	}
}

func (s *Screen) openDetail(w api.PinnedWidget) {
	s.mu.Lock()
	s.focusedID = w.ID
	s.detailID = w.ID
	s.editTitle = w.Title
	s.editHeadline = w.SummaryJSON.Headline
	s.editSizeIdx = sizePresetToIndex(w.SizePreset)
	s.editDesktopPin = w.DesktopPinned
	s.editErr = ""
	s.detailOpen = true
	s.mu.Unlock()
}

func (s *Screen) findWidget(snap state.Snapshot, id string) (api.PinnedWidget, bool) {
	for _, w := range snap.PinnedWidgets {
		if w.ID == id {
			return w, true
		}
	}
	return api.PinnedWidget{}, false
}

func (s *Screen) viewDetailSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	s.mu.Lock()
	wantOpen := s.detailOpen
	s.mu.Unlock()
	s.detailSheetOpen = wantOpen
	mobile.Sheet(c, &s.detailSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.78, 0.94},
		Label:   i18n.T("pinned.detail_title"),
	}, func() {
		s.mu.Lock()
		detailID := s.detailID
		busy := s.opBusy
		editErr := s.editErr
		s.mu.Unlock()

		w, ok := s.findWidget(snap, detailID)
		if !ok {
			ui.Column(c).FillWidth().Padding(20, 16).Gap(12).Children(func() {
				ui.Text(c, i18n.T("pinned.not_found")).FontSize(14).TextColor(t.TextMuted)
				if components.SecondaryTouchButton(c, i18n.T("common.close"), false).Clicked() {
					s.mu.Lock()
					s.detailOpen = false
					s.focusedID = ""
					s.mu.Unlock()
					s.detailSheetOpen = false
				}
			})
			return
		}

		maxDesktop := snap.PinnedWidgetsMaxDesktop
		if maxDesktop <= 0 {
			maxDesktop = api.DefaultMaxDesktopPinnedWidgets
		}
		hostID := ""
		if snap.ActiveHost != nil {
			hostID = snap.ActiveHost.ID
		}
		widgetURI := deeplink.BuildWidgetURI(w.ID, w.SourceRoomID, hostID)

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(10, 16, 28, 16).Gap(12).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
					ui.Text(c, i18n.T("pinned.detail_title")).FontSize(17).Bold().TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
					if components.CompactSecondaryButton(c, i18n.T("common.close"), nil, false).Clicked() {
						s.mu.Lock()
						s.detailOpen = false
						s.focusedID = ""
						s.mu.Unlock()
						s.detailSheetOpen = false
					}
				})

				if editErr != "" {
					components.ErrorInline(c, editErr, nil)
				}

				components.FormField(c, i18n.T("pinned.field_title"), i18n.T("pinned.field_title_placeholder"), &s.editTitle, false)
				components.FormField(c, i18n.T("pinned.field_headline"), i18n.T("pinned.field_headline_placeholder"), &s.editHeadline, false)

				ui.Column(c).FillWidth().Gap(6).Children(func() {
					ui.Text(c, i18n.T("pinned.field_size")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
					components.SegmentedControl(c, &s.editSizeIdx,
						i18n.T("pinned.size_compact"),
						i18n.T("pinned.size_medium"),
						i18n.T("pinned.size_wide"))
				})

				// Desktop floating window pin toggle (max 3 per owner)
				components.GroupedCard(c, func() {
					ui.Row(c).FillWidth().MinHeight(56).Padding(10, 14).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(10).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, i18n.T("pinned.desktop_toggle_title")).FontSize(14).FontWeight(600).TextColor(t.Text)
							ui.Text(c, i18n.Tf("pinned.desktop_toggle_sub", map[string]any{
								"count": snap.PinnedWidgetsDesktopCount,
								"max":   maxDesktop,
							})).FontSize(11.5).TextColor(t.TextMuted).MaxLines(2)
						})
						mobile.Switch(c, &s.editDesktopPin)
					})
				})

				saveLbl := i18n.T("pinned.save_btn")
				if busy {
					saveLbl = i18n.T("common.saving")
				}
				saveBtn := components.PrimaryTouchButton(c, saveLbl, busy || strings.TrimSpace(s.editTitle) == "")
				saveBtn.FillWidth()
				if saveBtn.Clicked() {
					s.saveChangesAsync(w)
				}

				// Quick actions: Open Source Room, Preview Sandboxed HTML, Copy Widget Link
				ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
					if w.SourceRoomID != "" && s.deps.OnOpenRoom != nil {
						rmBtn := components.CompactSecondaryButton(c, i18n.T("pinned.open_room_btn"), theme.IconRooms, busy)
						if rmBtn.Clicked() {
							roomID := w.SourceRoomID
							s.Dismiss()
							s.deps.OnOpenRoom(roomID)
						}
					}
					if strings.TrimSpace(w.HTMLFragment) != "" {
						prevBtn := components.CompactSecondaryButton(c, i18n.T("chat.preview_btn"), theme.IconSparkle, busy)
						if prevBtn.Clicked() {
							s.openHTMLPreview(w.Title, w.HTMLFragment)
						}
					}
					if widgetURI != "" {
						copyBtn := components.CompactSecondaryButton(c, i18n.T("pinned.copy_link_btn"), theme.IconShare, busy)
						if copyBtn.Clicked() {
							s.copyWidgetURI(widgetURI)
						}
					}
				})

				if widgetURI != "" {
					ui.Text(c, i18n.Tf("pinned.deeplink_caption", map[string]any{"uri": widgetURI})).
						FontSize(11).TextColor(ex.TextSubtle).MaxLines(2)
				}

				// Destructive Unpin CTA -> opens explicit confirmation ActionSheet
				unpinBtn := components.DangerTouchButton(c, i18n.T("pinned.unpin_btn"), busy)
				unpinBtn.FillWidth()
				if unpinBtn.Clicked() {
					s.mu.Lock()
					s.unpinTargetID = w.ID
					s.unpinTargetName = w.Title
					s.unpinConfirm = true
					s.mu.Unlock()
				}
			})
		})
	})
	if wantOpen && !s.detailSheetOpen {
		s.mu.Lock()
		s.detailOpen = false
		s.focusedID = ""
		s.mu.Unlock()
	}
}

func (s *Screen) saveChangesAsync(orig api.PinnedWidget) {
	if s.deps.Store == nil {
		return
	}
	startClient := s.deps.Store.Client()
	s.mu.Lock()
	opGen := s.opGen
	title := strings.TrimSpace(s.editTitle)
	headline := strings.TrimSpace(s.editHeadline)
	preset := indexToSizePreset(s.editSizeIdx)
	desktopPin := s.editDesktopPin
	s.opBusy = true
	s.editErr = ""
	s.mu.Unlock()
	s.deps.Store.Notify()

	summary := orig.SummaryJSON
	summary.Headline = headline
	req := api.UpdatePinnedWidgetRequest{
		Title:         &title,
		SizePreset:    &preset,
		DesktopPinned: &desktopPin,
		SummaryJSON:   &summary,
	}

	go func() {
		_, err := s.deps.Store.UpdatePinnedWidget(context.Background(), orig.ID, req)
		s.mu.Lock()
		if s.opGen != opGen || s.deps.Store.Client() != startClient {
			s.mu.Unlock()
			return
		}
		s.opBusy = false
		if err != nil {
			s.editErr = api.PresentError(err)
		} else {
			s.detailOpen = false
			s.focusedID = ""
			s.inlineNotice = i18n.T("pinned.saved_toast")
		}
		s.mu.Unlock()
		if err == nil && s.deps.ShowToast != nil {
			s.deps.ShowToast(components.ToneSuccess, i18n.T("pinned.saved_toast"))
		}
		s.deps.Store.Notify()
	}()
}

func (s *Screen) viewUnpinConfirmSheet(c *ui.Context) {
	s.mu.Lock()
	wantOpen := s.unpinConfirm
	targetID := s.unpinTargetID
	targetName := s.unpinTargetName
	s.mu.Unlock()

	s.unpinSheetOpen = wantOpen
	components.ActionSheet(c, &s.unpinSheetOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("pinned.unpin_confirm_title"),
		Message: i18n.Tf("pinned.unpin_confirm_msg", map[string]any{"title": targetName}),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("pinned.unpin_confirm_action"),
		Destructive: true,
		OnTap: func() {
			s.mu.Lock()
			s.unpinConfirm = false
			s.mu.Unlock()
			s.deleteWidgetAsync(targetID)
		},
	})
	if wantOpen && !s.unpinSheetOpen {
		s.mu.Lock()
		s.unpinConfirm = false
		s.mu.Unlock()
	}
}

func (s *Screen) deleteWidgetAsync(widgetID string) {
	if s.deps.Store == nil || strings.TrimSpace(widgetID) == "" {
		return
	}
	startClient := s.deps.Store.Client()
	s.mu.Lock()
	opGen := s.opGen
	s.opBusy = true
	s.editErr = ""
	s.inlineErr = ""
	s.mu.Unlock()
	s.deps.Store.Notify()

	go func() {
		err := s.deps.Store.DeletePinnedWidget(context.Background(), widgetID)
		s.mu.Lock()
		if s.opGen != opGen || s.deps.Store.Client() != startClient {
			s.mu.Unlock()
			return
		}
		s.opBusy = false
		if err != nil {
			s.editErr = api.PresentError(err)
			s.inlineErr = s.editErr
		} else {
			s.detailOpen = false
			s.unpinConfirm = false
			if s.focusedID == widgetID {
				s.focusedID = ""
			}
			s.inlineNotice = i18n.T("pinned.unpinned_toast")
		}
		s.mu.Unlock()
		if err == nil && s.deps.ShowToast != nil {
			s.deps.ShowToast(components.ToneSuccess, i18n.T("pinned.unpinned_toast"))
		}
		s.deps.Store.Notify()
	}()
}

func (s *Screen) copyWidgetURI(uri string) {
	if s.deps.CopyText != nil {
		s.deps.CopyText(uri)
	} else {
		go func(u string) { mygo.Clipboard.WriteText(u) }(uri)
	}
	if s.deps.ShowToast != nil {
		s.deps.ShowToast(components.ToneSuccess, i18n.T("pinned.link_copied_toast"))
	} else {
		s.mu.Lock()
		s.inlineNotice = i18n.T("pinned.link_copied_toast")
		s.mu.Unlock()
	}
}

// AllowHTMLNavigation enforces fail-closed WebView navigation for sandboxed pinned cards.
func AllowHTMLNavigation(rawURL string) bool {
	u := strings.TrimSpace(rawURL)
	return u == "" || strings.EqualFold(u, "about:blank")
}

func (s *Screen) destroyHTMLWebView() {
	s.mu.Lock()
	wv := s.htmlWebView
	s.htmlWebView = nil
	s.mu.Unlock()
	if wv != nil {
		wv.Destroy()
	}
}

func (s *Screen) openHTMLPreview(title, html string) {
	s.destroyHTMLWebView()
	s.mu.Lock()
	s.htmlTitle = api.ScrubPinnedWidgetText(title)
	s.htmlContent = html
	s.htmlOpen = true
	win := s.deps.Window
	factory := s.webViewFactory
	var wv *mygo.WebView
	if factory != nil {
		if created, err := factory(mygo.WebViewOptions{Page: mygo.PageOptions{Untrusted: true}}); err == nil && created != nil {
			created.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
				if !AllowHTMLNavigation(e.URL) {
					e.PreventDefault()
				}
			})
			s.htmlWebView = created
			wv = created
		}
	} else if win != nil {
		if created, err := win.NewWebView(mygo.WebViewOptions{
			Page: mygo.PageOptions{
				Untrusted: true,
			},
		}); err == nil && created != nil {
			created.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
				if !AllowHTMLNavigation(e.URL) {
					e.PreventDefault()
				}
			})
			s.htmlWebView = created
			wv = created
		}
	}
	s.mu.Unlock()
	if wv != nil {
		wv.Page().LoadHTML(html, "")
	}
}

func (s *Screen) viewHTMLPreviewSheet(c *ui.Context) {
	t := c.Theme()
	s.mu.Lock()
	wantOpen := s.htmlOpen
	s.mu.Unlock()
	s.htmlSheetOpen = wantOpen
	mobile.Sheet(c, &s.htmlSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.75, 0.92},
		Label:   i18n.T("chat.html_preview_title"),
	}, func() {
		s.mu.Lock()
		title := s.htmlTitle
		html := s.htmlContent
		wv := s.htmlWebView
		s.mu.Unlock()
		ui.Column(c).Fill().Padding(10, 14, 16, 14).Gap(8).Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Text(c, title).FontSize(16).Bold().TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
				if components.SecondaryTouchButton(c, i18n.T("common.close"), false).Clicked() {
					s.mu.Lock()
					s.htmlOpen = false
					s.mu.Unlock()
					s.htmlSheetOpen = false
					s.destroyHTMLWebView()
				}
			})
			if wv != nil {
				ui.WebView(c, wv).FillWidth().Grow(1).Basis(0)
			} else {
				// Never execute scripts when WebView is unavailable: show scrubbed plain text.
				plain := api.ExtractPlainTextFromHTMLFragment(html, 1200)
				if plain == "" {
					plain = i18n.T("pinned.no_summary_fallback")
				}
				ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
					ui.Text(c, plain).FontSize(13).TextColor(t.TextMuted)
				})
			}
		})
	})
	if wantOpen && !s.htmlSheetOpen {
		s.destroyHTMLWebView()
		s.mu.Lock()
		s.htmlOpen = false
		s.htmlContent = ""
		s.mu.Unlock()
	}
}
