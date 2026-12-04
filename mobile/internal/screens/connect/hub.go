// Package connect implements Linger Mobile's Connection Hub & Pairing screens:
// Saved Desktop Hosts (SwipeRow + ActionSheet), LAN mDNS Radar, 6-digit PIN +
// TOFU short-fingerprint verification Sheet, linger://pair?... QR/paste pairing,
// Direct Remote/Self-Hosted Login, and Connection Diagnostics with Share.
package connect

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/qrscan"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Hub manages local form state, modals, and sheets for the Connection Hub.
type Hub struct {
	store *state.AppStore

	mu              sync.Mutex
	pending         []func()
	segment         int // 0: Hosts, 1: Pair, 2: Direct
	segmentChosen   bool
	advancedOpen    bool
	pairURI         string
	pairPlainHTTP   bool
	manualHostURL   string
	directURL       string
	directEmail     string
	directPassword  string
	directPlain     bool
	busy            bool
	pairingHostName string
	lastPairFromQR  bool
	qrPairFailed    bool
	inlineError     string
	inlineNotice    string

	// Plain-HTTP QR confirmation sheet state
	plainHTTPConfirmOpen bool
	plainHTTPConfirmURI  string
	plainHTTPConfirmHost string
	plainHTTPConfirmURL  string

	// Host ActionSheet, Edit Host Sheet & destructive removal confirmation state
	actionSheetOpen   bool
	actionHost        config.HostProfile
	removeHostConfirm bool
	removeHostTarget  config.HostProfile
	probingAll        bool
	editHostOpen      bool
	editHostID        string
	editHostName      string
	editHostTailscale string
	editHostRelay     string
	editHostPubKey    string
	editHostRouteIdx  int
	editHostErr       string

	// PIN + TOFU verification Sheet state
	pinSheetOpen    bool
	pinManualMode   bool
	pinAddressDraft string
	pinTargetURL    string
	pinPlainHTTP    bool
	pinHostName     string
	pinCode         string
	pinTOFU         *api.TOFUProbeResult
	pinProbing      bool
	pinError        string

	// Diagnostics Sheet & paired device revocation state
	diagOpen         bool
	diagNotice       string
	revokeDevConfirm bool
	revokeDevTarget  api.CompanionDevice
	swipeStates      map[string]*mobile.SwipeState

	// Optional window reference and live QR camera scanner controller.
	win         *mygo.Window
	scanner     *qrscan.Controller
	onOpenPrefs func()
	onConnected func(toastMsg string)
}

// NewHub constructs a Connection Hub bound to store.
func NewHub(store *state.AppStore) *Hub {
	h := &Hub{
		store:       store,
		swipeStates: map[string]*mobile.SwipeState{},
	}
	h.scanner = qrscan.NewController(qrscan.Dependencies{
		OnChange: func() {
			if h.store != nil {
				h.store.Notify()
			}
		},
		OnPairingScanned: func(rawURI string, payload discovery.PairingPayload) {
			h.handleScannedPairingURI(rawURI, payload)
		},
		OnInvalidQR: func(_ string, _ error) {
			components.HapticWarning()
		},
	})
	return h
}

// SetOnOpenPreferences registers a navigation callback from the offline quick-switch card to Preferences.
func (h *Hub) SetOnOpenPreferences(fn func()) {
	h.mu.Lock()
	h.onOpenPrefs = fn
	h.mu.Unlock()
}

// SetOnConnected registers a navigation callback invoked after pairing or direct login succeeds.
func (h *Hub) SetOnConnected(fn func(toastMsg string)) {
	h.mu.Lock()
	h.onConnected = fn
	h.mu.Unlock()
}

// SetWindow attaches the host mygo.Window used when launching camera preview on mobile.
func (h *Hub) SetWindow(w *mygo.Window) {
	h.mu.Lock()
	h.win = w
	h.mu.Unlock()
}

// OpenDiagnostics opens the Connection Diagnostics bottom sheet and refreshes Companion health/devices.
func (h *Hub) OpenDiagnostics() {
	h.mu.Lock()
	h.diagOpen = true
	h.diagNotice = ""
	h.mu.Unlock()

	snap := h.store.Snapshot()
	if snap.ActiveHost != nil && snap.ActiveHost.Mode == config.HostModeCompanion && snap.Phase == state.PhaseConnected {
		go func() {
			_, _ = h.store.FetchCompanionHealth(context.Background())
			_, _ = h.store.FetchCompanionDevices(context.Background())
		}()
	}
}

// SelectSegment switches between Saved Hosts (0), Pair Desktop (1), and Direct Login (2).
func (h *Hub) SelectSegment(idx int) {
	if idx >= 0 && idx <= 2 {
		if idx != 1 {
			h.CloseScanner()
		}
		h.mu.Lock()
		h.segment = idx
		h.segmentChosen = true
		h.mu.Unlock()
	}
}

// PrefillPairURI fills the lingerx://pair?... input and focuses the Pair segment.
// Any active QR scanner overlay or camera permission modal is closed so the
// prefilled pairing link is immediately visible.
func (h *Hub) PrefillPairURI(raw string) {
	h.CloseScanner()
	h.mu.Lock()
	h.pairURI = strings.TrimSpace(raw)
	h.segment = 1
	h.segmentChosen = true
	h.advancedOpen = true
	h.inlineError = ""
	h.mu.Unlock()
}

func (h *Hub) enqueueUI(fn func()) {
	h.mu.Lock()
	h.pending = append(h.pending, fn)
	h.mu.Unlock()
	h.store.Notify()
}

func (h *Hub) drainPending() {
	h.mu.Lock()
	if len(h.pending) == 0 {
		h.mu.Unlock()
		return
	}
	q := h.pending
	h.pending = nil
	h.mu.Unlock()
	for _, fn := range q {
		fn()
	}
}

// View renders the Connection Hub inside the active tab's scrollable content area.
func (h *Hub) View(c *ui.Context) {
	h.drainPending()
	snap := h.store.Snapshot()
	if pending := h.store.ConsumePendingPairURI(); pending != "" {
		h.PrefillPairURI(pending)
	}

	hasHosts := len(snap.Hosts) > 0
	h.mu.Lock()
	if !hasHosts && (!h.segmentChosen || h.segment == 0) {
		h.segment = 1
	}
	seg := h.segment
	inlineErr := h.inlineError
	inlineNotice := h.inlineNotice
	busy := h.busy
	qrPairFailed := h.qrPairFailed
	openPrefs := h.onOpenPrefs
	h.mu.Unlock()

	t := c.Theme()
	m := layout.Of(c)

	ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(2, 16, 16, 16).Gap(8).Children(func() {
				// Active transient error or status banners (cleared automatically on recovery).
				if snap.TransientError != "" {
					actionLbl := i18n.T("common.dismiss")
					onAct := func() { h.store.ClearTransientError() }
					if qrPairFailed && !busy {
						actionLbl = i18n.T("connect.qr_scan_again")
						onAct = func() {
							h.store.ClearTransientError()
							h.triggerCameraScan()
						}
					}
					components.StatusBanner(c, components.ToneDanger, snap.TransientError, actionLbl, onAct)
				} else if inlineErr != "" {
					actionLbl := i18n.T("common.dismiss")
					onAct := func() { h.setInlineError("") }
					if qrPairFailed && !busy {
						actionLbl = i18n.T("connect.qr_scan_again")
						onAct = func() {
							h.setInlineError("")
							h.triggerCameraScan()
						}
					}
					components.StatusBanner(c, components.ToneDanger, inlineErr, actionLbl, onAct)
				}
				if inlineNotice != "" {
					components.StatusBanner(c, components.ToneSuccess, inlineNotice, i18n.T("common.ok"), func() {
						h.setInlineNotice("")
					})
				}

				renderAppearance := func() {
					components.AppearanceQuickCard(c, snap.Prefs,
						func(pref config.ThemePreference) {
							_ = h.store.SetThemePreference(pref)
						},
						func(pref config.LanguagePreference) {
							_ = h.store.SetLanguagePreference(pref)
						},
						openPrefs,
					)
				}

				// When hosts exist or a host is active, show the active host overview card
				// (side-by-side with Appearance on unfolded foldables). On first-launch
				// unpaired onboarding (0 saved hosts), omit the redundant "No Active Host"
				// card so Scan QR Code + Nearby Computers sit cleanly above the fold.
				showOverview := hasHosts || snap.ActiveHost != nil
				appearanceRenderedTop := false
				if showOverview {
					if m.GridColumns >= 2 {
						appearanceRenderedTop = true
						layout.TwoPaneRow(c, true, 12, func() {
							h.viewConnectionOverviewCard(c, snap)
						}, renderAppearance)
					} else {
						h.viewConnectionOverviewCard(c, snap)
					}
				}

				// Narrow-screen-safe segmented switcher. Hide empty "Saved Hosts" tab when
				// 0 hosts are paired so onboarding stays focused on Pair Desktop & Direct Login.
				if hasHosts {
					if components.SegmentedControl(c, &seg, i18n.T("connect.tab.saved"), i18n.T("connect.tab.pair"), i18n.T("connect.tab.direct")) {
						if seg != 1 {
							h.CloseScanner()
						}
						h.mu.Lock()
						h.segment = seg
						h.segmentChosen = true
						h.inlineError = ""
						h.mu.Unlock()
					}
				} else {
					unpairedSeg := 0
					if seg == 2 {
						unpairedSeg = 1
					}
					if components.SegmentedControl(c, &unpairedSeg, i18n.T("connect.tab.pair"), i18n.T("connect.tab.direct")) {
						nextSeg := 1
						if unpairedSeg == 1 {
							nextSeg = 2
							h.CloseScanner()
						}
						seg = nextSeg
						h.mu.Lock()
						h.segment = seg
						h.segmentChosen = true
						h.inlineError = ""
						h.mu.Unlock()
					}
				}

				switch seg {
				case 0:
					h.viewSavedHosts(c, snap, busy)
				case 1:
					h.viewPairDesktop(c, snap, busy)
				case 2:
					h.viewDirectLogin(c, busy)
				}

				if !appearanceRenderedTop {
					renderAppearance()
				}

				// Quiet footer link to diagnostics.
				ui.Row(c).FillWidth().Justify(ui.Center).Padding(4, 0).Children(func() {
					btn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 18).Radius(999).
						AlignItems(ui.Center).Justify(ui.Center).
						Role(ui.RoleButton).Label(i18n.T("connect.diagnostics_title"))
					if btn.Pressed() {
						btn.Background(theme.Extra(t).MutedBg)
					}
					btn.Children(func() {
						ui.Text(c, i18n.T("connect.diagnostics_title")).FontSize(13).FontWeight(500).TextColor(t.TextMuted).NoWrap()
					})
					if btn.Clicked() {
						h.OpenDiagnostics()
					}
				})
				_ = t
			})
		})
	})

	// Modal sheets, live QR scanner overlay, and action sheets rendered in overlay layer.
	h.viewHostActionSheet(c, snap)
	h.viewEditHostSheet(c)
	h.viewRemoveHostConfirm(c)
	h.viewPINSheet(c)
	h.viewPlainHTTPConfirmSheet(c)
	h.viewDiagnosticsSheet(c, snap)
	h.viewRevokeDeviceConfirm(c)
	h.viewQRScannerOverlay(c, snap)
}

func (h *Hub) viewConnectionOverviewCard(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	title := i18n.T("connect.no_active_host")
	hostName := ""
	subtitle := i18n.T("connect.zero_config_hint")
	if snap.ActiveHost != nil {
		title = snap.ActiveHost.Name
		hostName = snap.ActiveHost.Name
		subtitle = snap.ActiveHost.PrimaryURL
		if subtitle == "" {
			subtitle = snap.ActiveHost.RelayURL
		}
		switch {
		case snap.ActiveVia == "relay" || snap.ActiveHost.Mode == config.HostModeRelay:
			ep := snap.ActiveEndpoint
			if ep == "" {
				ep = snap.ActiveHost.RelayURL
			}
			subtitle = ep + i18n.T("connect.relay_failover")
		case snap.ActiveVia == "fallback" && snap.ActiveHost.TailscaleURL != "":
			subtitle = snap.ActiveHost.TailscaleURL + i18n.T("connect.tailscale_failover")
		}
	}

	tlsPinned := snap.ActiveHost != nil && snap.ActiveHost.TLS && snap.ActiveHost.TLSFingerprint != ""
	plainHTTP := snap.ActiveHost != nil && !snap.ActiveHost.TLS
	connected := snap.Phase == state.PhaseConnected
	ex := theme.Extra(t)

	// Unpaired flagship onboarding masthead: borderless editorial header with ambient radial glow directly on canvas.
	if snap.ActiveHost == nil {
		ui.Row(c).FillWidth().Padding(2, 4, 0, 4).Gap(11).AlignItems(ui.Center).Children(func() {
			ui.Box(c).Size(48, 48).Shrink(0).Draw(func(p *ui.Painter, r ui.Rect) {
				p.FillRadialGradient(r, ui.RadialGradient{
					Stops: []ui.GradientStop{
						{Color: ex.VoiceGlowInner, At: 0},
						{Color: ex.VoiceGlowOuter, At: 1},
					},
					Oklab: true,
				}, r.W/2)
				markSize := float32(36)
				mx := r.X + (r.W-markSize)/2
				my := r.Y + (r.H-markSize)/2
				theme.IconBrandMark(p, ui.Rect{X: mx, Y: my, W: markSize, H: markSize}, t.Text)
			})
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, title).FontSize(18).FontWeight(700).LetterSpacing(-0.35).TextColor(t.Text)
				ui.Text(c, subtitle).FontSize(11.5).LineHeight(1.32).TextColor(t.TextMuted)
			})
		})
		return
	}

	hero := ui.Column(c).FillWidth().Background(t.Surface).Radius(20).Padding(16, 16).Gap(10)
	components.ApplyCardElevation(hero, t)
	hero.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
			components.AvatarBadge(c, hostName, 42)
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, title).FontSize(16.5).FontWeight(600).LetterSpacing(-0.25).TextColor(t.Text).MaxLines(1)
				ui.Text(c, subtitle).FontSize(12.5).LineHeight(1.35).TextColor(t.TextMuted).MaxLines(2)
			})
			if layout.Of(c).GridColumns < 2 {
				components.ConnectionHealthChip(c, hostName, connected, tlsPinned, plainHTTP, snap.RTTMs, func() {
					h.OpenDiagnostics()
				})
			}
		})

		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			modeLabel := i18n.T("connect.mode.companion")
			switch snap.ActiveHost.Mode {
			case config.HostModeDirect:
				modeLabel = i18n.T("connect.mode.direct")
			case config.HostModeRelay:
				modeLabel = i18n.T("connect.mode.relay")
			}
			components.StatusPill(c, modeLabel, components.ToneInfo)
			if snap.RelayEncrypted || snap.ActiveHost.Mode == config.HostModeRelay {
				components.StatusDotPill(c, i18n.T("connect.relay_noise_badge"), components.ToneSuccess)
			} else if tlsPinned {
				if sf, err := discovery.ShortFingerprint(snap.ActiveHost.TLSFingerprint); err == nil {
					components.StatusDotPill(c, i18n.Tf("connect.pin_short", map[string]any{"pin": sf[:9]}), components.ToneSuccess)
				}
			} else if plainHTTP {
				components.StatusDotPill(c, i18n.T("connect.plain_http_opt_in"), components.ToneWarning)
			}
			sseLabel := i18n.Tf("conn.badge.sse_status", map[string]any{"status": i18n.SSEStatusLabel(string(snap.SSEState))})
			components.StatusDotPill(c, sseLabel, func() components.Tone {
				if snap.SSEState == "connected" {
					return components.ToneSuccess
				}
				return components.ToneNeutral
			}())
		})
		if snap.RelayPendingCode != "" {
			components.StatusBanner(c, components.ToneInfo, i18n.Tf("connect.relay_pending_code", map[string]any{"code": snap.RelayPendingCode}), "", nil)
		}
		if snap.CompanionStatus != nil {
			ver := snap.CompanionStatus.DesktopVersion
			if ver != "" && ver[0] >= '0' && ver[0] <= '9' {
				ver = "v" + ver
			}
			ui.Text(c, i18n.Tf("connect.desktop_summary", map[string]any{
				"version":  ver,
				"runtime":  i18n.StatusLabel(snap.CompanionStatus.RuntimeState),
				"opsCount": snap.CompanionStatus.ActiveOperations,
			})).FontSize(12).TextColor(t.TextMuted)
		}
	})
}

func (h *Hub) viewSavedHosts(c *ui.Context, snap state.Snapshot, busy bool) {
	t := c.Theme()
	if len(snap.Hosts) == 0 {
		components.EmptyState(c, theme.IconHost, i18n.T("connect.no_saved_hosts"),
			i18n.T("connect.no_saved_subtitle"),
			i18n.T("connect.pair_a_desktop"), func() {
				h.SelectSegment(1)
			})
		return
	}

	h.mu.Lock()
	probingAll := h.probingAll
	h.mu.Unlock()

	components.SectionCard(c, i18n.T("connect.saved_title"), i18n.T("connect.saved_subtitle"), func() {
		lbl := i18n.T("switcher.probe_all_btn")
		if probingAll {
			lbl = i18n.T("switcher.probing_btn")
		}
		probeBtn := components.CompactSecondaryButton(c, lbl, theme.IconRadar, probingAll)
		if probeBtn.Clicked() {
			components.HapticLight()
			h.probeAllHostsAsync()
		}
	}, func() {
		ui.Column(c).FillWidth().Gap(8).Children(func() {
			for _, host := range snap.Hosts {
				host := host
				isActive := snap.ActiveHost != nil && snap.ActiveHost.ID == host.ID
				probe, hasProbe := snap.HostProbes[host.ID]
				sw := h.swipeStateFor(host.ID)
				mobile.SwipeRow(c.Key(host.ID), sw, mobile.SwipeOptions{
					Trailing: []mobile.SwipeAction{
						{
							Label: i18n.T("common.switch"),
							OnTap: func() {
								h.connectAsync(host.ID)
							},
						},
						{
							Label:       i18n.T("common.remove"),
							Destructive: true,
							OnTap: func() {
								h.mu.Lock()
								h.removeHostTarget = host
								h.removeHostConfirm = true
								h.mu.Unlock()
							},
						},
					},
				}, func() {
					ex := theme.Extra(t)
					row := ui.Row(c).FillWidth().MinHeight(62).Padding(12, 14).Gap(12).
						Radius(14).Background(ex.MutedBg).
						AlignItems(ui.Center).Role(ui.RoleButton).Label(i18n.Tf("connect.host_a11y", map[string]any{"name": host.Name}))
					if isActive {
						row.Border(1.25, ex.Brand.Alpha(0.65))
					}

					row.Children(func() {
						components.AvatarBadge(c, host.Name, 38)
						ui.Column(c).Grow(1).Basis(0).Gap(3).Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
								ui.Text(c, host.Name).FontSize(14.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
								if isActive {
									components.StatusDotPill(c, i18n.T("common.active"), components.ToneSuccess)
								}
							})
							hostURL := host.PrimaryURL
							if hostURL == "" {
								hostURL = host.RelayURL
							}
							ui.Text(c, hostURL).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
							ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
								if host.Mode == config.HostModeRelay {
									components.StatusDotPill(c, i18n.T("connect.relay_noise_badge"), components.ToneSuccess)
								} else if host.TLS && host.TLSFingerprint != "" {
									components.StatusDotPill(c, i18n.T("conn.badge.tls_pinned"), components.ToneSuccess)
								} else if !host.TLS {
									components.StatusDotPill(c, i18n.T("conn.badge.plain_http"), components.ToneWarning)
								} else {
									components.StatusDotPill(c, i18n.T("conn.badge.https"), components.ToneInfo)
								}
								if hasProbe {
									if probe.Reachable {
										components.StatusDotPill(c, i18n.Tf("switcher.reachable_ms", map[string]any{"ms": probe.RTTMs}), components.ToneSuccess)
									} else {
										components.StatusDotPill(c, i18n.T("switcher.unreachable"), components.ToneDanger)
									}
								} else if host.LastRTTMs > 0 {
									components.StatusPill(c, i18n.Tf("connect.ms", map[string]any{"ms": fmt.Sprintf("%d", host.LastRTTMs)}), components.ToneNeutral)
								}
								if host.TailscaleURL != "" {
									components.StatusPill(c, i18n.T("switcher.tailscale_ready"), components.ToneInfo)
								}
								if host.HasRelayConfig() && host.Mode != config.HostModeRelay {
									components.StatusPill(c, i18n.T("switcher.relay_ready"), components.ToneInfo)
								}
							})
						})
						theme.IconBox(c, 16, ex.TextSubtle, theme.IconChevronRight)
					})
					if row.Clicked() && !busy {
						h.mu.Lock()
						h.actionHost = host
						h.actionSheetOpen = true
						h.mu.Unlock()
					}
				})
			}
		})
	})
}

func (h *Hub) viewPairDesktop(c *ui.Context, snap state.Snapshot, busy bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	h.mu.Lock()
	pairingHost := h.pairingHostName
	h.mu.Unlock()

	if busy && pairingHost != "" {
		progCard := ui.Column(c).FillWidth().Background(ex.BrandTint).Radius(18).Padding(14, 16).Gap(6).
			Role(ui.RoleStatus).
			Label(i18n.Tf("connect.qr_pairing_progress", map[string]any{"name": pairingHost}))
		progCard.Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(10).Children(func() {
				ui.Spinner(c).FontSize(18).TextColor(ex.BrandText).Label(i18n.T("connect.qr_pairing_spinner_a11y"))
				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					ui.Text(c, i18n.Tf("connect.qr_pairing_progress", map[string]any{"name": pairingHost})).
						FontSize(14).FontWeight(600).TextColor(t.Text)
					ui.Text(c, i18n.T("connect.qr_pairing_progress_sub")).
						FontSize(12).TextColor(t.TextMuted)
				})
			})
		})
	}

	// 1. Primary above-the-fold CTA: Scan Desktop QR Code.
	qrCard := ui.Column(c).FillWidth().Background(t.Surface).Radius(20).Padding(14, 16).Gap(10)
	components.ApplyCardElevation(qrCard, t)
	qrCard.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
			if len(snap.Hosts) == 0 && snap.ActiveHost == nil {
				ui.Box(c).Size(44, 44).Shrink(0).Draw(func(p *ui.Painter, r ui.Rect) {
					p.FillRadialGradient(r, ui.RadialGradient{
						Stops: []ui.GradientStop{
							{Color: ex.VoiceGlowInner, At: 0},
							{Color: ex.VoiceGlowOuter, At: 1},
						},
						Oklab: true,
					}, r.W/2)
					markSize := float32(34)
					mx := r.X + (r.W-markSize)/2
					my := r.Y + (r.H-markSize)/2
					theme.IconBrandMark(p, ui.Rect{X: mx, Y: my, W: markSize, H: markSize}, t.Text)
				})
			} else {
				ui.Row(c).Size(36, 36).Radius(18).Background(ex.BrandTint).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
					theme.IconBox(c, 17, ex.BrandText, theme.IconQR)
				})
			}
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, i18n.T("connect.qr_title")).FontSize(16).FontWeight(700).LetterSpacing(-0.25).TextColor(t.Text)
				ui.Text(c, i18n.T("connect.qr_subtitle")).FontSize(12.5).LineHeight(1.35).TextColor(t.TextMuted)
			})
		})
		if len(snap.Hosts) == 0 && snap.ActiveHost == nil {
			ui.Text(c, i18n.T("connect.zero_config_hint")).FontSize(12).LineHeight(1.38).TextColor(t.TextMuted)
		}
		scanBtn := components.PrimaryTouchButton(c, i18n.T("connect.scan_qr"), busy)
		scanBtn.FillWidth().MinHeight(48)
		if scanBtn.Clicked() {
			h.triggerCameraScan()
		}
	})

	// 2. Nearby Computers (automatic LAN discovery, above the fold).
	foundTone := components.ToneNeutral
	if len(snap.Discovered) > 0 {
		foundTone = components.ToneBrand
	}
	nearbyCard := ui.Column(c).FillWidth().Background(t.Surface).Radius(20).Padding(11, 14).Gap(6)
	components.ApplyCardElevation(nearbyCard, t)
	nearbyCard.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, i18n.T("connect.mdns_title")).FontSize(15.5).FontWeight(600).LetterSpacing(-0.2).TextColor(t.Text)
				ui.Text(c, i18n.T("connect.mdns_subtitle")).FontSize(12.5).LineHeight(1.35).TextColor(t.TextMuted)
			})
			components.StatusDotPill(c, i18n.Tf("connect.mdns_found", map[string]any{"count": len(snap.Discovered)}), foundTone)
		})
		if len(snap.Discovered) == 0 {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(10).Padding(4, 0, 0, 0).Children(func() {
				ui.Row(c).Size(32, 32).Radius(16).Background(ex.MutedBg).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
					theme.IconBox(c, 16, t.TextMuted, theme.IconRadar)
				})
				ui.Text(c, i18n.T("connect.mdns_empty")).
					Grow(1).Basis(0).FontSize(12.5).LineHeight(1.4).TextColor(t.TextMuted)
			})
		} else {
			ui.Column(c).FillWidth().Gap(0).Children(func() {
				for _, dh := range snap.Discovered {
					dh := dh
					components.InsetDivider(c, 0)
					ui.Row(c.Key(dh.HostID)).FillWidth().MinHeight(64).Padding(12, 0).Gap(12).
						AlignItems(ui.Center).Children(func() {
						ui.Row(c).Size(38, 38).Radius(19).Background(ex.MutedBg).
							AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
							theme.IconBox(c, 18, t.Text, theme.IconHost)
						})
						ui.Column(c).Grow(1).Basis(0).Gap(3).Children(func() {
							ui.Text(c, dh.Name).FontSize(15).FontWeight(600).TextColor(t.Text).MaxLines(1)
							ui.Text(c, dh.BaseURL()).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
							ui.Row(c).Wrap().Gap(6).Children(func() {
								if dh.TLS {
									components.StatusDotPill(c, i18n.T("connect.tls13"), components.ToneSuccess)
								} else {
									components.StatusDotPill(c, i18n.T("conn.badge.plain_http"), components.ToneWarning)
								}
								if dh.PairingOpen {
									components.StatusDotPill(c, i18n.T("connect.pairing_open"), components.ToneInfo)
								}
							})
						})
						pairBtn := components.CompactSecondaryButton(c, i18n.T("connect.pin_pair"), nil, busy)
						pairBtn.MinHeight(theme.TouchTarget)
						if pairBtn.Clicked() {
							// Never auto-opt-in to plain HTTP from mDNS TXT tls=0;
							// require explicit user confirmation inside the PIN sheet.
							h.openPINProbe(dh.BaseURL(), dh.Name, false)
						}
					})
				}
			})
		}
	})

	// 3. Collapsible Advanced / Tailscale disclosure (paste link, manual URL probe, single plain-HTTP opt-in).
	h.mu.Lock()
	advOpen := h.advancedOpen
	h.mu.Unlock()
	advCard := ui.Column(c).FillWidth().Background(t.Surface).Radius(20).Padding(6, 14).Gap(6)
	components.ApplyCardElevation(advCard, t)
	advCard.Children(func() {
		toggle := ui.Row(c).FillWidth().MinHeight(46).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(10).
			Role(ui.RoleButton).Label(i18n.T("connect.advanced_toggle"))
		toggle.Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, i18n.T("connect.advanced_toggle")).FontSize(15).FontWeight(600).LetterSpacing(-0.18).TextColor(t.Text)
				ui.Text(c, i18n.T("connect.advanced_subtitle")).FontSize(12.5).LineHeight(1.35).TextColor(t.TextMuted)
			})
			if advOpen {
				ui.Text(c, "\u25be").FontSize(15).TextColor(t.TextMuted).NoWrap()
			} else {
				theme.IconBox(c, 16, ex.TextSubtle, theme.IconChevronRight)
			}
		})
		if toggle.Clicked() {
			h.mu.Lock()
			h.advancedOpen = !h.advancedOpen
			h.mu.Unlock()
			advOpen = !advOpen
		}

		if advOpen {
			components.InsetDivider(c, 0)
			components.FormField(c, i18n.T("connect.pairing_uri_label"), i18n.T("connect.pairing_uri_placeholder"), &h.pairURI, false)

			// Live parsed preview + ShortFingerprint / Noise_XK Relay preview.
			if trimmed := strings.TrimSpace(h.pairURI); trimmed != "" {
				if discovery.IsRelayPairingURI(trimmed) {
					if relayParsed, err := discovery.ParseRelayPairingURI(trimmed); err == nil {
						ep := ""
						if relays := relayParsed.RelayURLs(); len(relays) > 0 {
							ep = relays[0]
						} else if len(relayParsed.LAN) > 0 {
							ep = relayParsed.LAN[0]
						}
						ui.Column(c).FillWidth().Padding(8, 10).Radius(10).Background(ex.MutedBg).Gap(4).Children(func() {
							ui.Text(c, i18n.Tf("connect.relay_parsed_host", map[string]any{"name": relayParsed.Name, "endpoint": ep})).FontSize(12).FontWeight(600).TextColor(t.Text)
							components.StatusPill(c, i18n.T("connect.relay_noise_badge"), components.ToneSuccess)
						})
					} else {
						ui.Text(c, api.PresentError(err)).FontSize(12).TextColor(t.Danger)
					}
				} else if parsed, err := discovery.ParsePairingURI(trimmed); err == nil {
					shortFP := i18n.T("connect.plain_http_no_pin")
					tone := components.ToneWarning
					if parsed.TLS {
						if sf, sfErr := discovery.ShortFingerprint(parsed.TLSFingerprint); sfErr == nil {
							shortFP = i18n.Tf("connect.tls_pin_value", map[string]any{"pin": sf})
							tone = components.ToneSuccess
						}
					}
					ui.Column(c).FillWidth().Padding(8, 10).Radius(10).Background(ex.MutedBg).Gap(4).Children(func() {
						ui.Text(c, i18n.Tf("connect.parsed_host", map[string]any{"name": parsed.Name, "url": parsed.PrimaryURL()})).FontSize(12).FontWeight(600).TextColor(t.Text)
						components.StatusPill(c, shortFP, tone)
					})
				} else {
					ui.Text(c, api.PresentError(err)).FontSize(12).TextColor(t.Danger)
				}
			}

			pairBtn := components.PrimaryTouchButton(c, i18n.T("connect.pair_link"), busy || strings.TrimSpace(h.pairURI) == "")
			pairBtn.FillWidth()
			if pairBtn.Clicked() {
				h.pairURIAsync(h.pairURI, h.pairPlainHTTP)
			}

			components.InsetDivider(c, 0)
			components.FormField(c, i18n.T("connect.manual_url_label"), i18n.T("connect.manual_url_placeholder"), &h.manualHostURL, false)
			probeBtn := components.SecondaryTouchButton(c, i18n.T("connect.probe_pin_button"), busy || strings.TrimSpace(h.manualHostURL) == "")
			probeBtn.FillWidth()
			if probeBtn.Clicked() {
				h.openPINProbe(strings.TrimSpace(h.manualHostURL), strings.TrimSpace(h.manualHostURL), h.pairPlainHTTP)
			}

			components.InsetDivider(c, 0)
			ui.Row(c).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Text(c, i18n.T("connect.allow_plain_http_advanced")).FontSize(12).TextColor(t.TextMuted).Grow(1).Basis(0)
				mobile.Switch(c, &h.pairPlainHTTP).Label(i18n.T("connect.allow_plain_http_advanced"))
			})
		}
	})
}

func (h *Hub) viewDirectLogin(c *ui.Context, busy bool) {
	t := c.Theme()
	components.SectionCard(c, i18n.T("connect.direct_title"), i18n.T("connect.direct_subtitle"), nil, func() {
		components.FormField(c, i18n.T("connect.server_url"), i18n.T("connect.server_url_placeholder"), &h.directURL, false)
		components.FormField(c, i18n.T("connect.email"), i18n.T("connect.email_placeholder"), &h.directEmail, false)
		components.FormField(c, i18n.T("connect.password"), i18n.T("connect.password_placeholder"), &h.directPassword, true)
		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("connect.allow_plain_http_direct")).FontSize(12).TextColor(t.TextMuted).Grow(1).Basis(0)
			mobile.Switch(c, &h.directPlain).Label(i18n.T("connect.allow_plain_http_direct"))
		})
		canSubmit := !busy && strings.TrimSpace(h.directURL) != "" && strings.TrimSpace(h.directEmail) != "" && h.directPassword != ""
		signInBtn := components.PrimaryTouchButton(c, i18n.T("connect.sign_in"), !canSubmit)
		signInBtn.FillWidth()
		if signInBtn.Clicked() {
			h.directLoginAsync(h.directURL, h.directEmail, h.directPassword, h.directPlain)
		}
	})
}

func (h *Hub) viewHostActionSheet(c *ui.Context, snap state.Snapshot) {
	h.mu.Lock()
	host := h.actionHost
	h.mu.Unlock()
	isActive := snap.ActiveHost != nil && snap.ActiveHost.ID == host.ID

	actions := []mobile.Action{
		{
			Label: i18n.T("connect.action.connect_switch"),
			OnTap: func() {
				h.connectAsync(host.ID)
			},
		},
		{
			Label: i18n.T("connect.action.edit_host"),
			OnTap: func() {
				h.mu.Lock()
				h.editHostID = host.ID
				h.editHostName = host.Name
				h.editHostTailscale = host.TailscaleURL
				h.editHostRelay = host.RelayURL
				h.editHostPubKey = host.HostPublicKey
				h.editHostRouteIdx = routePrefToIndex(host.EffectivePreferredRoute())
				h.editHostErr = ""
				h.editHostOpen = true
				h.mu.Unlock()
			},
		},
		{
			Label: i18n.T("connect.action.diagnostics"),
			OnTap: func() {
				h.OpenDiagnostics()
			},
		},
	}
	if isActive {
		actions = append(actions, mobile.Action{
			Label: i18n.T("switcher.reconnect_btn"),
			OnTap: func() {
				h.reconnectAsync()
			},
		})
	}
	if host.Mode == config.HostModeCompanion {
		actions = append(actions, mobile.Action{
			Label: i18n.T("connect.action.rotate_token"),
			OnTap: func() {
				h.rotateTokenAsync()
			},
		})
	}
	actions = append(actions, mobile.Action{
		Label:       i18n.T("connect.action.unpair_remove"),
		Destructive: true,
		OnTap: func() {
			h.mu.Lock()
			h.removeHostTarget = host
			h.removeHostConfirm = true
			h.mu.Unlock()
		},
	})

	components.ActionSheet(c, &h.actionSheetOpen, mobile.ActionSheetOptions{
		Title:   host.Name,
		Message: hostDisplayEndpoint(host),
		Cancel:  i18n.T("common.cancel"),
	}, actions...)
}

func (h *Hub) viewEditHostSheet(c *ui.Context) {
	t := c.Theme()
	mobile.Sheet(c, &h.editHostOpen, mobile.SheetOptions{
		Detents: []float32{0.58, 0.82},
		Label:   i18n.T("connect.edit_host_title"),
	}, func() {
		h.mu.Lock()
		hostID := h.editHostID
		errMsg := h.editHostErr
		h.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(12).Children(func() {
				ui.Text(c, i18n.T("connect.edit_host_title")).FontSize(18).Bold().TextColor(t.Text)
				ui.Text(c, i18n.T("connect.edit_host_subtitle")).FontSize(12.5).TextColor(t.TextMuted)
				if errMsg != "" {
					components.ErrorInline(c, errMsg, nil)
				}
				components.FormField(c, i18n.T("connect.edit_host_name_label"), i18n.T("connect.edit_host_name_placeholder"), &h.editHostName, false)
				components.FormField(c, i18n.T("connect.edit_host_tailscale_label"), i18n.T("connect.edit_host_tailscale_placeholder"), &h.editHostTailscale, false)
				components.FormField(c, i18n.T("connect.edit_host_relay_label"), i18n.T("connect.edit_host_relay_placeholder"), &h.editHostRelay, false)
				components.FormField(c, i18n.T("connect.edit_host_pubkey_label"), i18n.T("connect.edit_host_pubkey_placeholder"), &h.editHostPubKey, false)
				ui.Text(c, i18n.T("connect.route_pref_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
				components.SegmentedControl(c, &h.editHostRouteIdx,
					i18n.T("connect.route_auto"),
					i18n.T("connect.route_lan"),
					i18n.T("connect.route_tailscale"),
					i18n.T("connect.route_relay"),
				)

				ui.Row(c).FillWidth().Gap(8).Children(func() {
					saveBtn := components.PrimaryTouchButton(c, i18n.T("common.save"), strings.TrimSpace(h.editHostName) == "")
					saveBtn.Grow(1).Basis(0)
					if saveBtn.Clicked() {
						if err := h.store.UpdateSavedHostMeta(hostID, h.editHostName, h.editHostTailscale); err != nil {
							h.mu.Lock()
							h.editHostErr = api.PresentError(err)
							h.mu.Unlock()
						} else if err := h.store.UpdateSavedHostRelay(hostID, h.editHostRelay, h.editHostPubKey, indexToRoutePref(h.editHostRouteIdx)); err != nil {
							h.mu.Lock()
							h.editHostErr = api.PresentError(err)
							h.mu.Unlock()
						} else {
							components.HapticSuccess()
							h.mu.Lock()
							h.editHostOpen = false
							h.editHostErr = ""
							h.inlineNotice = i18n.T("connect.toast.host_updated")
							h.mu.Unlock()
							h.store.Notify()
						}
					}
					cancelBtn := components.SecondaryTouchButton(c, i18n.T("common.cancel"), false)
					cancelBtn.Grow(1).Basis(0)
					if cancelBtn.Clicked() {
						h.editHostOpen = false
					}
				})
			})
		})
	})
}

func (h *Hub) viewRemoveHostConfirm(c *ui.Context) {
	h.mu.Lock()
	host := h.removeHostTarget
	h.mu.Unlock()
	if host.ID == "" {
		h.removeHostConfirm = false
		return
	}
	components.ActionSheet(c, &h.removeHostConfirm, mobile.ActionSheetOptions{
		Title:   i18n.Tf("connect.remove_confirm_title", map[string]any{"name": host.Name}),
		Message: i18n.Tf("connect.remove_confirm_body", map[string]any{"name": host.Name, "url": hostDisplayEndpoint(host)}),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("connect.action.unpair_remove"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			h.unpairAsync(host.ID)
		},
	})
}

func (h *Hub) viewPINSheet(c *ui.Context) {
	t := c.Theme()
	mobile.Sheet(c, &h.pinSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.68, 0.90},
		Label:   i18n.T("connect.pin_sheet_a11y"),
	}, func() {
		h.mu.Lock()
		manualMode := h.pinManualMode
		targetURL := h.pinTargetURL
		hostName := h.pinHostName
		probing := h.pinProbing
		tofu := h.pinTOFU
		pinErr := h.pinError
		plain := h.pinPlainHTTP
		busy := h.busy
		h.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(12).Children(func() {
				if manualMode && strings.TrimSpace(targetURL) == "" {
					ui.Text(c, i18n.T("connect.pin_manual_title")).FontSize(18).Bold().TextColor(t.Text)
					ui.Text(c, i18n.T("connect.pin_manual_subtitle")).FontSize(13).LineHeight(1.4).TextColor(t.TextMuted)
					if pinErr != "" {
						components.ErrorInline(c, pinErr, nil)
					}
					components.FormField(c, i18n.T("connect.manual_url_label"), i18n.T("connect.manual_url_placeholder"), &h.pinAddressDraft, false)
					ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Text(c, i18n.T("connect.allow_plain_http_pairing")).FontSize(12).TextColor(t.TextMuted).Grow(1).Basis(0)
						mobile.Switch(c, &h.pinPlainHTTP).Label(i18n.T("connect.allow_plain_http_pairing"))
					})
					addr := strings.TrimSpace(h.pinAddressDraft)
					contBtn := components.PrimaryTouchButton(c, i18n.T("connect.pin_manual_continue"), busy || addr == "")
					contBtn.FillWidth()
					if contBtn.Clicked() {
						components.HapticLight()
						h.mu.Lock()
						h.manualHostURL = addr
						allowPlain := h.pinPlainHTTP
						h.mu.Unlock()
						h.openPINProbeWithManual(addr, addr, allowPlain, true)
					}
					return
				}

				ui.Text(c, i18n.T("connect.pin_sheet_title")).FontSize(18).Bold().TextColor(t.Text)
				ui.Text(c, fmt.Sprintf("%s (%s)", hostName, targetURL)).FontSize(13).TextColor(t.TextMuted)
				if manualMode {
					chgBtn := components.SecondaryTouchButton(c, i18n.T("connect.pin_change_address"), probing || busy)
					if chgBtn.Clicked() {
						h.mu.Lock()
						h.pinTargetURL = ""
						h.pinTOFU = nil
						h.pinError = ""
						h.pinProbing = false
						h.mu.Unlock()
					}
				}

				if pinErr != "" {
					components.ErrorInline(c, pinErr, func() {
						h.openPINProbeWithManual(targetURL, hostName, plain, manualMode)
					})
				}

				if probing {
					components.LoadingSkeleton(c, 2)
					return
				}

				isHTTPS := strings.HasPrefix(strings.ToLower(strings.TrimSpace(targetURL)), "https://")
				if !isHTTPS && !plain {
					components.StatusBanner(c, components.ToneWarning,
						i18n.T("connect.pin_plain_http_warn"), "", nil)
					optIn := false
					ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Text(c, i18n.T("connect.allow_plain_http_pairing")).FontSize(12).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0)
						sw := mobile.Switch(c, &optIn).Label(i18n.T("connect.allow_plain_http_pairing"))
						if sw.Changed() && optIn {
							h.openPINProbeWithManual(targetURL, hostName, true, manualMode)
						}
					})
				} else if tofu != nil && tofu.ShortCode != "" {
					ui.Column(c).FillWidth().Padding(12, 12).Radius(10).Background(theme.Extra(t).OKTint).
						Border(1, t.Success.Alpha(0.35)).Gap(4).Children(func() {
						ui.Text(c, i18n.T("connect.verify_tls_title")).FontSize(12).FontWeight(600).TextColor(t.Success)
						ui.Text(c, tofu.ShortCode).FontSize(18).Bold().TextColor(t.Text)
						ui.Text(c, i18n.T("connect.verify_tls_hint")).
							FontSize(12).TextColor(t.TextMuted)
					})
				} else if plain {
					components.StatusBanner(c, components.ToneWarning,
						i18n.T("connect.plain_http_mode_hint"), "", nil)
				}

				components.FormField(c, i18n.T("connect.pin_input_label"), "123 456", &h.pinCode, false)

				confirmedFP := ""
				tofuReady := false
				if isHTTPS {
					if tofu != nil && tofu.ObservedFingerprint != "" && tofu.ShortCode != "" {
						confirmedFP = tofu.ObservedFingerprint
						tofuReady = true
					}
				} else {
					tofuReady = plain && tofu != nil
				}
				normalizedPIN := state.NormalizePairingPIN(h.pinCode)
				canPair := !busy && tofuReady && state.IsValidPairingPIN(normalizedPIN)
				btn := components.PrimaryTouchButton(c, i18n.T("connect.confirm_pair"), !canPair)
				btn.FillWidth()
				if btn.Clicked() {
					h.pairPINAsync(targetURL, normalizedPIN, confirmedFP, plain)
				}
			})
		})
	})
}

func (h *Hub) viewDiagnosticsSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	mobile.Sheet(c, &h.diagOpen, mobile.SheetOptions{
		Detents: []float32{0.65, 0.92},
		Label:   i18n.T("connect.diagnostics_title"),
	}, func() {
		diagText := h.store.DiagnosticsText()
		h.mu.Lock()
		notice := h.diagNotice
		h.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(12).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
					ui.Text(c, i18n.T("connect.diagnostics_title")).FontSize(18).Bold().TextColor(t.Text)
					components.StatusPill(c, i18n.SSEStatusLabel(string(snap.Phase)), func() components.Tone {
						if snap.Phase == state.PhaseConnected {
							return components.ToneSuccess
						}
						return components.ToneWarning
					}())
				})

				if notice != "" {
					components.StatusBanner(c, components.ToneInfo, notice, "", nil)
				}

				ui.Column(c).FillWidth().Padding(12, 12).Radius(10).Background(theme.Extra(t).MutedBg).
					Border(1, t.Border).Children(func() {
					ui.Text(c, diagText).FontSize(12).TextColor(t.Text)
				})

				if snap.ActiveHost != nil && snap.ActiveHost.Mode == config.HostModeCompanion && len(snap.CompanionDevices) > 0 {
					ex := theme.Extra(t)
					components.SectionCard(c, i18n.Tf("switcher.devices_title", map[string]any{"count": len(snap.CompanionDevices)}), i18n.T("switcher.devices_sub"), nil, func() {
						ui.Column(c).FillWidth().Gap(8).Children(func() {
							for _, dev := range snap.CompanionDevices {
								dev := dev
								ui.Row(c.Key("diag_dev_"+dev.DeviceID)).FillWidth().MinHeight(50).Padding(8, 10).Gap(8).
									Radius(10).Background(ex.MutedBg).Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Children(func() {
									theme.IconBox(c, 16, t.TextMuted, theme.IconDevices)
									ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
										ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
											ui.Text(c, dev.DeviceName).FontSize(13).FontWeight(600).TextColor(t.Text).MaxLines(1)
											if dev.IsCurrent {
												components.StatusPill(c, i18n.T("switcher.this_device"), components.ToneBrand)
											}
										})
										ui.Text(c, i18n.Tf("switcher.device_meta", map[string]any{
											"platform": dev.Platform,
											"conns":    dev.ActiveConnections,
										})).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
									})
									if !dev.IsCurrent {
										revBtn := components.DangerTouchButton(c, i18n.T("switcher.revoke_btn"), false)
										revBtn.MinHeight(theme.TouchTarget)
										if revBtn.Clicked() {
											components.HapticWarning()
											h.mu.Lock()
											h.revokeDevTarget = dev
											h.revokeDevConfirm = true
											h.mu.Unlock()
										}
									}
								})
							}
						})
					})
				}

				ui.Row(c).FillWidth().Gap(8).Children(func() {
					shareBtn := components.PrimaryTouchButton(c, i18n.T("connect.share_diagnostics"), false)
					shareBtn.Grow(1).Basis(0)
					if shareBtn.Clicked() {
						go func() {
							err := mygo.Share(mygo.ShareOptions{Text: diagText})
							var msg string
							if errors.Is(err, errors.ErrUnsupported) {
								msg = i18n.T("connect.share_unavailable")
							} else if err != nil {
								msg = i18n.Tf("connect.share_failed", map[string]any{"err": err.Error()})
							} else {
								msg = i18n.T("connect.diagnostics_shared")
							}
							h.enqueueUI(func() {
								h.mu.Lock()
								h.diagNotice = msg
								h.mu.Unlock()
							})
						}()
					}
					closeBtn := components.SecondaryTouchButton(c, i18n.T("common.close"), false)
					closeBtn.Grow(1).Basis(0)
					if closeBtn.Clicked() {
						h.diagOpen = false
					}
				})
			})
		})
	})
}

func (h *Hub) swipeStateFor(hostID string) *mobile.SwipeState {
	h.mu.Lock()
	defer h.mu.Unlock()
	st, ok := h.swipeStates[hostID]
	if !ok {
		st = &mobile.SwipeState{}
		h.swipeStates[hostID] = st
	}
	return st
}

func (h *Hub) setInlineError(msg string) {
	h.mu.Lock()
	h.inlineError = msg
	h.mu.Unlock()
}

func (h *Hub) setInlineNotice(msg string) {
	h.mu.Lock()
	h.inlineNotice = msg
	h.mu.Unlock()
}

func (h *Hub) triggerCameraScan() {
	h.mu.Lock()
	if h.busy {
		h.mu.Unlock()
		return
	}
	win := h.win
	h.inlineError = ""
	h.inlineNotice = ""
	h.qrPairFailed = false
	h.mu.Unlock()
	components.HapticLight()
	h.scanner.Open(win)
}

func (h *Hub) openManualPINSheet() {
	h.mu.Lock()
	h.pinSheetOpen = true
	h.pinManualMode = true
	h.pinTargetURL = ""
	h.pinHostName = ""
	if strings.TrimSpace(h.pinAddressDraft) == "" {
		h.pinAddressDraft = strings.TrimSpace(h.manualHostURL)
	}
	h.pinPlainHTTP = false
	h.pinCode = ""
	h.pinTOFU = nil
	h.pinError = ""
	h.pinProbing = false
	h.mu.Unlock()
}

func (h *Hub) openPINProbe(targetURL, hostName string, allowPlain bool) {
	h.openPINProbeWithManual(targetURL, hostName, allowPlain, false)
}

func (h *Hub) openPINProbeWithManual(targetURL, hostName string, allowPlain, manualMode bool) {
	isPlainHTTP := strings.HasPrefix(strings.ToLower(strings.TrimSpace(targetURL)), "http://")
	shouldProbe := !isPlainHTTP || allowPlain

	h.mu.Lock()
	h.pinSheetOpen = true
	h.pinManualMode = manualMode
	h.pinTargetURL = targetURL
	h.pinHostName = hostName
	h.pinPlainHTTP = allowPlain
	h.pinCode = ""
	h.pinTOFU = nil
	h.pinError = ""
	h.pinProbing = shouldProbe
	h.mu.Unlock()

	if !shouldProbe {
		return
	}

	go func() {
		res, err := h.store.ProbePINHost(context.Background(), targetURL, allowPlain)
		h.enqueueUI(func() {
			h.mu.Lock()
			h.pinProbing = false
			if err != nil {
				h.pinError = api.PresentError(err)
			} else {
				cp := res
				h.pinTOFU = &cp
				if res.Info.HostName != "" {
					h.pinHostName = res.Info.HostName
				}
			}
			h.mu.Unlock()
		})
	}()
}

func (h *Hub) pairPINAsync(targetURL, pin, confirmedFP string, allowPlain bool) {
	h.mu.Lock()
	h.busy = true
	h.pinError = ""
	h.mu.Unlock()

	go func() {
		prof, err := h.store.PairWithPIN(context.Background(), targetURL, pin, confirmedFP, allowPlain)
		h.enqueueUI(func() {
			var onConn func(string)
			var toastMsg string
			h.mu.Lock()
			h.busy = false
			if err != nil {
				h.pinError = api.PresentError(err)
			} else {
				h.pinSheetOpen = false
				h.pinCode = ""
				h.segment = 0
				h.inlineError = ""
				toastMsg = i18n.Tf("connect.toast.paired", map[string]any{"name": prof.Name})
				h.inlineNotice = toastMsg
				onConn = h.onConnected
			}
			h.mu.Unlock()
			if onConn != nil {
				onConn(toastMsg)
			}
		})
	}()
}

func (h *Hub) pairURIAsync(rawURI string, allowPlain bool) {
	hostLabel := ""
	if trimmed := strings.TrimSpace(rawURI); trimmed != "" {
		if discovery.IsRelayPairingURI(trimmed) {
			if p, err := discovery.ParseRelayPairingURI(trimmed); err == nil {
				hostLabel = strings.TrimSpace(p.Name)
			}
		} else if p, err := discovery.ParsePairingURI(trimmed); err == nil {
			hostLabel = strings.TrimSpace(p.Name)
			if hostLabel == "" {
				hostLabel = strings.TrimSpace(p.Host)
			}
		}
	}
	h.mu.Lock()
	h.busy = true
	if h.pairingHostName == "" {
		if hostLabel != "" {
			h.pairingHostName = hostLabel
		} else {
			h.pairingHostName = i18n.T("connect.qr_default_host")
		}
	}
	fromQR := h.lastPairFromQR
	h.inlineError = ""
	h.qrPairFailed = false
	h.mu.Unlock()
	h.store.Notify()

	go func() {
		prof, err := h.store.PairWithURI(context.Background(), rawURI, allowPlain)
		h.enqueueUI(func() {
			var onConn func(string)
			var toastMsg string
			h.mu.Lock()
			h.busy = false
			h.pairingHostName = ""
			h.lastPairFromQR = false
			if err != nil {
				h.inlineError = api.PresentError(err)
				h.qrPairFailed = fromQR
			} else {
				h.pairURI = ""
				h.segment = 0
				h.inlineError = ""
				h.qrPairFailed = false
				toastMsg = i18n.Tf("connect.toast.paired", map[string]any{"name": prof.Name})
				h.inlineNotice = toastMsg
				onConn = h.onConnected
			}
			h.mu.Unlock()
			if onConn != nil {
				onConn(toastMsg)
			}
		})
	}()
}

func (h *Hub) directLoginAsync(rawURL, email, password string, allowPlain bool) {
	h.mu.Lock()
	h.busy = true
	h.inlineError = ""
	h.mu.Unlock()

	go func() {
		prof, err := h.store.LoginDirect(context.Background(), rawURL, email, password, allowPlain)
		h.enqueueUI(func() {
			var onConn func(string)
			var toastMsg string
			h.mu.Lock()
			h.busy = false
			if err != nil {
				h.inlineError = api.PresentError(err)
			} else {
				h.directPassword = ""
				h.segment = 0
				h.inlineError = ""
				toastMsg = i18n.Tf("connect.toast.signed_in", map[string]any{"name": prof.Name})
				h.inlineNotice = toastMsg
				onConn = h.onConnected
			}
			h.mu.Unlock()
			if onConn != nil {
				onConn(toastMsg)
			}
		})
	}()
}

func (h *Hub) connectAsync(hostID string) {
	h.mu.Lock()
	h.busy = true
	h.inlineError = ""
	h.mu.Unlock()

	go func() {
		err := h.store.ConnectHost(context.Background(), hostID)
		h.enqueueUI(func() {
			h.mu.Lock()
			h.busy = false
			if err != nil {
				h.inlineError = api.PresentError(err)
			} else {
				h.inlineError = ""
				h.inlineNotice = i18n.T("connect.toast.connected")
			}
			h.mu.Unlock()
		})
	}()
}

func (h *Hub) rotateTokenAsync() {
	h.mu.Lock()
	h.busy = true
	h.inlineError = ""
	h.mu.Unlock()

	go func() {
		err := h.store.RotateActiveToken(context.Background())
		h.enqueueUI(func() {
			h.mu.Lock()
			h.busy = false
			if err != nil {
				h.inlineError = api.PresentError(err)
			} else {
				h.inlineNotice = i18n.T("connect.toast.token_rotated")
			}
			h.mu.Unlock()
		})
	}()
}

func (h *Hub) viewRevokeDeviceConfirm(c *ui.Context) {
	h.mu.Lock()
	dev := h.revokeDevTarget
	h.mu.Unlock()
	if dev.DeviceID == "" {
		h.revokeDevConfirm = false
		return
	}
	components.ActionSheet(c, &h.revokeDevConfirm, mobile.ActionSheetOptions{
		Title:   i18n.Tf("switcher.revoke_confirm_title", map[string]any{"name": dev.DeviceName}),
		Message: i18n.T("switcher.revoke_confirm_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("switcher.revoke_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			go func() {
				err := h.store.RevokeCompanionDevice(context.Background(), dev.DeviceID)
				h.enqueueUI(func() {
					h.mu.Lock()
					if err != nil {
						h.diagNotice = api.PresentError(err)
					} else {
						h.diagNotice = i18n.Tf("switcher.toast.revoked", map[string]any{"name": dev.DeviceName})
					}
					h.mu.Unlock()
				})
			}()
		},
	})
}

func (h *Hub) probeAllHostsAsync() {
	h.mu.Lock()
	if h.probingAll {
		h.mu.Unlock()
		return
	}
	h.probingAll = true
	h.mu.Unlock()
	h.store.Notify()

	go func() {
		h.store.ProbeAllSavedHosts(context.Background())
		h.enqueueUI(func() {
			h.mu.Lock()
			h.probingAll = false
			h.mu.Unlock()
		})
	}()
}

func (h *Hub) reconnectAsync() {
	h.mu.Lock()
	h.busy = true
	h.inlineError = ""
	h.mu.Unlock()

	go func() {
		err := h.store.ReconnectActiveHost(context.Background())
		h.enqueueUI(func() {
			h.mu.Lock()
			h.busy = false
			if err != nil {
				h.inlineError = api.PresentError(err)
			} else {
				h.inlineNotice = i18n.T("switcher.toast.reconnected")
			}
			h.mu.Unlock()
		})
	}()
}

func (h *Hub) unpairAsync(hostID string) {
	h.mu.Lock()
	h.busy = true
	h.inlineError = ""
	h.mu.Unlock()

	go func() {
		err := h.store.UnpairHost(context.Background(), hostID)
		h.enqueueUI(func() {
			h.mu.Lock()
			h.busy = false
			if err != nil {
				h.inlineError = api.PresentError(err)
			} else {
				h.inlineNotice = i18n.T("connect.toast.host_removed")
			}
			h.mu.Unlock()
		})
	}()
}

func hostDisplayEndpoint(host config.HostProfile) string {
	if ep := strings.TrimSpace(host.PrimaryURL); ep != "" {
		return ep
	}
	if ep := strings.TrimSpace(host.TailscaleURL); ep != "" {
		return ep
	}
	return strings.TrimSpace(host.RelayURL)
}

func routePrefToIndex(pref string) int {
	switch config.NormalizeRoutePreference(pref) {
	case config.RoutePreferenceLAN:
		return 1
	case config.RoutePreferenceTailscale:
		return 2
	case config.RoutePreferenceRelay:
		return 3
	default:
		return 0
	}
}

func indexToRoutePref(idx int) string {
	switch idx {
	case 1:
		return config.RoutePreferenceLAN
	case 2:
		return config.RoutePreferenceTailscale
	case 3:
		return config.RoutePreferenceRelay
	default:
		return config.RoutePreferenceAuto
	}
}
