package connect

import (
	"image"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/qrscan"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Scanner exposes the Connection Hub's QR scanner controller for lifecycle hooks and tests.
func (h *Hub) Scanner() *qrscan.Controller {
	return h.scanner
}

// SetScannerBackend overrides the camera scanner backend (used by tests and E2E harnesses).
func (h *Hub) SetScannerBackend(b qrscan.CameraBackend) {
	if h.scanner != nil {
		h.scanner.SetBackend(b)
	}
}

// SetScannerPermissions overrides the OS camera permission provider (used by tests).
func (h *Hub) SetScannerPermissions(p qrscan.PermissionProvider) {
	if h.scanner != nil {
		h.scanner.SetPermissionProvider(p)
	}
}

// InjectQRFrame decodes a synthetic or captured QR image frame and drives the full
// scanner validation and pairing pipeline.
func (h *Hub) InjectQRFrame(img image.Image) (string, error) {
	if h.scanner == nil {
		return "", qrscan.ErrEmptyFrame
	}
	return h.scanner.InjectFrame(img)
}

// CloseScanner closes the QR scanner overlay and releases any active camera session.
func (h *Hub) CloseScanner() {
	if h.scanner != nil {
		h.scanner.Close()
	}
}

// SetSuspended propagates OS background/resume transitions to the active QR camera scanner.
func (h *Hub) SetSuspended(suspended bool) {
	if h.scanner != nil {
		h.scanner.SetSuspended(suspended)
	}
}

// Close permanently tears down background resources owned by the Connection Hub.
func (h *Hub) Close() {
	if h.scanner != nil {
		h.scanner.Shutdown()
	}
}

func (h *Hub) handleScannedPairingURI(rawURI string, payload discovery.PairingPayload) {
	components.HapticSuccess()
	hostLabel := strings.TrimSpace(payload.Name)
	if hostLabel == "" {
		hostLabel = strings.TrimSpace(payload.Host)
	}
	if hostLabel == "" {
		hostLabel = i18n.T("connect.qr_default_host")
	}
	h.enqueueUI(func() {
		h.mu.Lock()
		h.pairURI = strings.TrimSpace(rawURI)
		h.segment = 1
		h.segmentChosen = true
		h.inlineError = ""
		h.inlineNotice = ""
		h.qrPairFailed = false
		allowPlain := h.pairPlainHTTP
		if !payload.TLS && !allowPlain {
			h.plainHTTPConfirmURI = strings.TrimSpace(rawURI)
			h.plainHTTPConfirmHost = hostLabel
			h.plainHTTPConfirmURL = payload.PrimaryURL()
			h.plainHTTPConfirmOpen = true
			h.mu.Unlock()
			return
		}
		h.pairingHostName = hostLabel
		h.lastPairFromQR = true
		h.mu.Unlock()
		h.pairURIAsync(rawURI, allowPlain)
	})
}

func (h *Hub) viewPlainHTTPConfirmSheet(c *ui.Context) {
	t := c.Theme()
	mobile.Sheet(c, &h.plainHTTPConfirmOpen, mobile.SheetOptions{
		Detents: []float32{0.64, 0.80},
		Label:   i18n.T("connect.qr_plain_http_title"),
	}, func() {
		h.mu.Lock()
		hostName := h.plainHTTPConfirmHost
		hostURL := h.plainHTTPConfirmURL
		rawURI := h.plainHTTPConfirmURI
		busy := h.busy
		h.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(14, 16, 24, 16).Gap(12).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(10).Children(func() {
					ui.Row(c).Size(36, 36).Radius(10).Background(theme.Extra(t).WarnTint).
						Border(0.75, t.Warning.Alpha(0.35)).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
						theme.IconBox(c, 18, t.Warning, theme.IconAlert)
					})
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("connect.qr_plain_http_title")).FontSize(17).Bold().TextColor(t.Text)
						if hostURL != "" {
							ui.Text(c, hostName+" ("+hostURL+")").FontSize(12.5).TextColor(t.TextMuted).MaxLines(2)
						} else {
							ui.Text(c, hostName).FontSize(12.5).TextColor(t.TextMuted).MaxLines(1)
						}
					})
				})

				components.StatusBanner(c, components.ToneWarning,
					i18n.Tf("connect.qr_plain_http_confirm", map[string]any{"name": hostName}), "", nil)

				ui.Text(c, i18n.T("connect.qr_plain_http_risk_detail")).FontSize(13).LineHeight(1.42).TextColor(t.TextMuted)

				trustBtn := components.PrimaryTouchButton(c, i18n.T("connect.qr_plain_http_trust_btn"), busy || rawURI == "")
				trustBtn.FillWidth()
				if trustBtn.Clicked() {
					components.HapticWarning()
					h.mu.Lock()
					h.plainHTTPConfirmOpen = false
					h.pairingHostName = hostName
					h.lastPairFromQR = true
					h.qrPairFailed = false
					h.mu.Unlock()
					h.pairURIAsync(rawURI, true)
				}

				cancelBtn := components.SecondaryTouchButton(c, i18n.T("common.cancel"), false)
				cancelBtn.FillWidth()
				if cancelBtn.Clicked() {
					components.HapticLight()
					h.mu.Lock()
					h.plainHTTPConfirmOpen = false
					h.mu.Unlock()
				}
			})
		})
	})
}

func (h *Hub) openFallbackPasteLink() {
	h.CloseScanner()
	h.mu.Lock()
	h.segment = 1
	h.segmentChosen = true
	h.advancedOpen = true
	h.inlineError = ""
	h.mu.Unlock()
	h.store.Notify()
}

func (h *Hub) openFallbackPIN(snap state.Snapshot) {
	h.CloseScanner()
	h.mu.Lock()
	h.segment = 1
	h.segmentChosen = true
	h.inlineError = ""
	h.mu.Unlock()

	if len(snap.Discovered) > 0 {
		target := snap.Discovered[0]
		for _, dh := range snap.Discovered {
			if dh.PairingOpen {
				target = dh
				break
			}
		}
		// Never auto-opt-in to plain HTTP from mDNS TXT; require explicit confirmation in PIN sheet.
		h.openPINProbe(target.BaseURL(), target.Name, false)
	} else {
		h.openManualPINSheet()
	}
	h.store.Notify()
}

func (h *Hub) viewQRScannerOverlay(c *ui.Context, snap state.Snapshot) {
	if h.scanner == nil {
		return
	}
	scanSnap := h.scanner.Snapshot()
	if !scanSnap.Open {
		return
	}

	switch scanSnap.Phase {
	case qrscan.PhaseStarting, qrscan.PhaseScanning:
		h.viewLiveCameraOverlay(c, snap, scanSnap)
	default:
		h.viewScannerStatusModal(c, snap, scanSnap)
	}
}

func (h *Hub) viewLiveCameraOverlay(c *ui.Context, snap state.Snapshot, scanSnap qrscan.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	sp := theme.ScannerOverlayColors(t)
	safeTop, safeRight, safeBottom, safeLeft := c.SafeArea()
	pv := h.scanner.PreviewView()

	ui.Overlay(c, func() {
		reticleAccent := ex.Brand

		root := ui.Box(c).Absolute().Left(0).Top(0).Right(0).Bottom(0).Modal().
			Background(sp.Backdrop).Role(ui.RoleDialog).Label(i18n.T("connect.qr_scanner_a11y"))
		if root.OverlayShortcut(0, ui.KeyEscape) {
			h.CloseScanner()
		}

		root.Children(func() {
			// Layer 1: Live native camera preview underneath Go's overlay hole.
			if pv != nil {
				ui.WebView(c, pv).Absolute().Left(0).Top(0).Right(0).Bottom(0)
			}

			// Layer 2: Translucent surround mask and centered viewfinder corner brackets.
			ui.Box(c).Absolute().Left(0).Top(0).Right(0).Bottom(0).DrawOver(func(p *ui.Painter, r ui.Rect) {
				drawScannerMaskAndReticle(p, r, safeTop, safeBottom, sp, reticleAccent)
			})

			// Layer 3: Safe-area interactive chrome painted over the camera hole.
			ui.Column(c).Absolute().Left(0).Top(0).Right(0).Bottom(0).
				Padding(safeTop+10, safeRight+16, safeBottom+16, safeLeft+16).
				Justify(ui.SpaceBetween).AlignItems(ui.Center).Children(func() {
				// Top bar: Cancel/Close, Title, optional Torch toggle.
				ui.Row(c).FillWidth().MaxWidth(520).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(10).Children(func() {
					cancelBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 14).Radius(22).
						Background(sp.ControlBg).Border(1, sp.ControlBorder).AlignItems(ui.Center).Justify(ui.Center).
						Role(ui.RoleButton).Label(i18n.T("common.cancel"))
					if cancelBtn.Pressed() {
						cancelBtn.Opacity(0.84)
					}
					cancelBtn.Children(func() {
						ui.Text(c, i18n.T("common.cancel")).FontSize(13.5).FontWeight(600).TextColor(sp.Ink).NoWrap()
					})
					if cancelBtn.Clicked() {
						components.HapticLight()
						h.CloseScanner()
					}

					ui.Row(c).Grow(1).Basis(0).Justify(ui.Center).Children(func() {
						ui.Text(c, i18n.T("connect.qr_scanner_title")).FontSize(15).FontWeight(600).
							TextColor(sp.Ink).TextAlign(ui.Center).MaxLines(1)
					})

					if scanSnap.HasTorch {
						torchLabel := i18n.T("connect.qr_torch_off")
						torchBg := sp.ControlBg
						torchFg := sp.Ink
						torchBorder := sp.ControlBorder
						if scanSnap.TorchOn {
							torchLabel = i18n.T("connect.qr_torch_on")
							torchBg = ex.Brand
							torchFg = ex.OnBrand
							torchBorder = ex.Brand
						}
						torchBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 14).Radius(22).
							Background(torchBg).Border(1, torchBorder).AlignItems(ui.Center).Justify(ui.Center).
							Role(ui.RoleButton).Label(torchLabel)
						if torchBtn.Pressed() {
							torchBtn.Opacity(0.84)
						}
						torchBtn.Children(func() {
							ui.Text(c, torchLabel).FontSize(13).FontWeight(600).TextColor(torchFg).NoWrap()
						})
						if torchBtn.Clicked() {
							components.HapticLight()
							h.scanner.ToggleTorch()
						}
					} else {
						// Balance layout symmetry when device has no flash unit.
						ui.Box(c).Width(64).Height(theme.TouchTarget)
					}
				})

				// Bottom dock: live status / invalid-QR feedback + one-tap fallback routes.
				ui.Column(c).FillWidth().MaxWidth(480).Gap(10).Children(func() {
					if scanSnap.InvalidQRError != "" {
						ui.Row(c).FillWidth().Padding(10, 12).Radius(12).Gap(8).AlignItems(ui.Center).
							Background(sp.WarnBg).Border(1, sp.WarnAccent.Alpha(0.7)).Children(func() {
							theme.IconBox(c, 16, sp.WarnAccent, theme.IconAlert)
							ui.Text(c, i18n.T("connect.qr_invalid_code")).Grow(1).Basis(0).
								FontSize(12.5).LineHeight(1.35).TextColor(sp.Ink)
						})
					} else {
						statusMsg := i18n.T("connect.qr_scanner_hint")
						if scanSnap.Phase == qrscan.PhaseStarting {
							statusMsg = i18n.T("connect.qr_starting")
						}
						ui.Row(c).FillWidth().Padding(10, 14).Radius(12).Justify(ui.Center).AlignItems(ui.Center).
							Background(sp.ControlBg).Border(1, sp.ControlBorder).Children(func() {
							ui.Text(c, statusMsg).FontSize(12.5).LineHeight(1.35).TextColor(sp.MutedInk).TextAlign(ui.Center)
						})
					}

					ui.Row(c).FillWidth().Gap(8).Children(func() {
						pasteBtn := ui.Row(c).Grow(1).Basis(0).MinHeight(theme.TouchTarget).Padding(8, 12).Radius(12).
							Background(sp.ControlBg).Border(1, sp.ControlBorder).AlignItems(ui.Center).Justify(ui.Center).
							Role(ui.RoleButton).Label(i18n.T("connect.qr_fallback_paste"))
						if pasteBtn.Pressed() {
							pasteBtn.Opacity(0.84)
						}
						pasteBtn.Children(func() {
							ui.Text(c, i18n.T("connect.qr_fallback_paste")).FontSize(13).FontWeight(600).TextColor(sp.Ink).MaxLines(1)
						})
						if pasteBtn.Clicked() {
							components.HapticLight()
							h.openFallbackPasteLink()
						}

						pinBtn := ui.Row(c).Grow(1).Basis(0).MinHeight(theme.TouchTarget).Padding(8, 12).Radius(12).
							Background(sp.ControlBg).Border(1, sp.ControlBorder).AlignItems(ui.Center).Justify(ui.Center).
							Role(ui.RoleButton).Label(i18n.T("connect.qr_fallback_pin"))
						if pinBtn.Pressed() {
							pinBtn.Opacity(0.84)
						}
						pinBtn.Children(func() {
							ui.Text(c, i18n.T("connect.qr_fallback_pin")).FontSize(13).FontWeight(600).TextColor(sp.Ink).MaxLines(1)
						})
						if pinBtn.Clicked() {
							components.HapticLight()
							h.openFallbackPIN(snap)
						}
					})
				})
			})
		})
	})
}

func (h *Hub) viewScannerStatusModal(c *ui.Context, snap state.Snapshot, scanSnap qrscan.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	sp := theme.ScannerOverlayColors(t)
	safeTop, safeRight, safeBottom, safeLeft := c.SafeArea()

	ui.Overlay(c, func() {
		backdrop := ui.Box(c).Absolute().Left(0).Top(0).Right(0).Bottom(0).Modal().
			Background(sp.ModalScrim).Role(ui.RoleDialog).Label(i18n.T("connect.qr_scanner_a11y"))
		if backdrop.OverlayShortcut(0, ui.KeyEscape) {
			h.CloseScanner()
		}

		backdrop.Children(func() {
			// Anchor card consistently below safeTop so the Close button stays at a stable
			// Y coordinate across PhaseRequestingPermission -> PhasePermissionDenied transitions.
			ui.Column(c).Fill().Padding(safeTop+72, safeRight+18, safeBottom+20, safeLeft+18).
				AlignItems(ui.Center).Justify(ui.Start).Children(func() {
				card := ui.Column(c).FillWidth().MaxWidth(440).Background(t.Surface).Radius(22).
					Padding(20, 20).Gap(14)
				components.ApplyCardElevation(card, t)
				card.Clicked() // Absorb taps inside card.

				card.Children(func() {
					titleKey := "connect.qr_scanner_title"
					iconFn := theme.IconQR
					iconCol := ex.Brand
					switch scanSnap.Phase {
					case qrscan.PhasePermissionDenied:
						titleKey = "connect.qr_perm_denied_title"
						iconFn = theme.IconLock
						iconCol = t.Warning
					case qrscan.PhaseUnsupported:
						titleKey = "connect.qr_unsupported_title"
						iconFn = theme.IconQR
						iconCol = t.TextMuted
					case qrscan.PhaseError:
						titleKey = "connect.qr_error_title"
						iconFn = theme.IconAlert
						iconCol = t.Danger
					}

					ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(10).Children(func() {
						ui.Row(c).Grow(1).Basis(0).AlignItems(ui.Center).Gap(11).Children(func() {
							ui.Row(c).Size(38, 38).Radius(19).Background(ex.MutedBg).
								AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
								theme.IconBox(c, 18, iconCol, iconFn)
							})
							ui.Text(c, i18n.T(titleKey)).FontSize(17).FontWeight(700).LetterSpacing(-0.25).
								TextColor(t.Text).Grow(1).Basis(0).MaxLines(2)
						})
						closeBtn := components.CompactSecondaryButton(c, i18n.T("common.close"), nil, false)
						closeBtn.MinHeight(theme.TouchTarget)
						if closeBtn.Clicked() {
							components.HapticLight()
							h.CloseScanner()
						}
					})

					switch scanSnap.Phase {
					case qrscan.PhaseRequestingPermission:
						ui.Text(c, i18n.T("connect.qr_requesting_perm")).FontSize(13.5).LineHeight(1.4).TextColor(t.TextMuted)
						components.LoadingSkeleton(c, 2)

					case qrscan.PhasePermissionDenied:
						ui.Text(c, i18n.T("connect.qr_perm_denied_body")).FontSize(13.5).LineHeight(1.45).TextColor(t.TextMuted)
						if scanSnap.ErrorMessage != "" {
							components.StatusBanner(c, components.ToneWarning, scanSnap.ErrorMessage, "", nil)
						}
						settingsBtn := components.PrimaryTouchButton(c, i18n.T("connect.qr_open_settings"), false)
						settingsBtn.FillWidth()
						if settingsBtn.Clicked() {
							components.HapticLight()
							h.scanner.OpenSettings()
						}
						retryBtn := components.SecondaryTouchButton(c, i18n.T("connect.qr_retry_camera"), false)
						retryBtn.FillWidth()
						if retryBtn.Clicked() {
							components.HapticLight()
							h.scanner.Retry()
						}

					case qrscan.PhaseUnsupported:
						ui.Text(c, i18n.T("connect.qr_unavailable_preview")).FontSize(13.5).LineHeight(1.45).TextColor(t.TextMuted)

					case qrscan.PhaseError:
						errDetail := scanSnap.ErrorMessage
						if errDetail == "" {
							errDetail = scanSnap.ErrorCode
						}
						if errDetail != "" {
							components.StatusBanner(c, components.ToneDanger, i18n.Tf("connect.camera_unavailable", map[string]any{"err": errDetail}), "", nil)
						} else {
							components.StatusBanner(c, components.ToneDanger, i18n.T("connect.qr_unavailable_preview"), "", nil)
						}
						retryBtn := components.PrimaryTouchButton(c, i18n.T("connect.qr_retry_camera"), false)
						retryBtn.FillWidth()
						if retryBtn.Clicked() {
							components.HapticLight()
							h.scanner.Retry()
						}
					}

					components.InsetDivider(c, 0)

					ui.Row(c).FillWidth().Gap(8).Children(func() {
						pasteBtn := components.SecondaryTouchButton(c, i18n.T("connect.qr_fallback_paste"), false)
						pasteBtn.Grow(1).Basis(0)
						if pasteBtn.Clicked() {
							components.HapticLight()
							h.openFallbackPasteLink()
						}
						pinBtn := components.SecondaryTouchButton(c, i18n.T("connect.qr_fallback_pin"), false)
						pinBtn.Grow(1).Basis(0)
						if pinBtn.Clicked() {
							components.HapticLight()
							h.openFallbackPIN(snap)
						}
					})
				})
			})
		})
	})
}

func drawScannerMaskAndReticle(p *ui.Painter, r ui.Rect, safeTop, safeBottom float32, sp theme.ScannerPalette, accent ui.Color) {
	if r.W <= 0 || r.H <= 0 {
		return
	}
	topReserved := safeTop + 68
	bottomReserved := safeBottom + 148
	availH := r.H - topReserved - bottomReserved
	if availH < 120 {
		availH = r.H * 0.5
		topReserved = (r.H - availH) * 0.4
	}
	minSide := r.W
	if availH < minSide {
		minSide = availH
	}
	boxSize := minSide * 0.72
	if boxSize > 268 {
		boxSize = 268
	}
	if boxSize < 140 {
		boxSize = minSide * 0.84
	}
	bx := r.X + (r.W-boxSize)/2
	by := r.Y + topReserved + (availH-boxSize)/2
	if by < r.Y+safeTop+52 {
		by = r.Y + safeTop + 52
	}

	// Four translucent dark matte rectangles outside the square scan cutout so the
	// center cutout stays 100% transparent over the native camera OpHole.
	scrim := sp.MaskScrim
	if by > r.Y {
		p.Fill(ui.Rect{X: r.X, Y: r.Y, W: r.W, H: by - r.Y}, scrim, 0)
	}
	if bottomY := by + boxSize; bottomY < r.Y+r.H {
		p.Fill(ui.Rect{X: r.X, Y: bottomY, W: r.W, H: (r.Y + r.H) - bottomY}, scrim, 0)
	}
	if bx > r.X {
		p.Fill(ui.Rect{X: r.X, Y: by, W: bx - r.X, H: boxSize}, scrim, 0)
	}
	if rightX := bx + boxSize; rightX < r.X+r.W {
		p.Fill(ui.Rect{X: rightX, Y: by, W: (r.X + r.W) - rightX, H: boxSize}, scrim, 0)
	}

	// Subtle hairline guide box.
	box := ui.Rect{X: bx, Y: by, W: boxSize, H: boxSize}
	p.Stroke(box, sp.FrameGuide, 14, 1)

	// Four crisp corner brackets for fast visual alignment.
	arm := float32(26)
	if arm > boxSize*0.2 {
		arm = boxSize * 0.2
	}
	sw := float32(3.2)
	cornerColor := accent
	drawCorner := func(x0, y0, x1, y1, x2, y2 float32) {
		var path ui.Path
		path.Cap(ui.RoundCap).Join(ui.RoundJoin)
		path.MoveTo(x0, y0).LineTo(x1, y1).LineTo(x2, y2)
		p.StrokePath(&path, sw, cornerColor)
	}
	// Top-left
	drawCorner(bx, by+arm, bx, by, bx+arm, by)
	// Top-right
	drawCorner(bx+boxSize-arm, by, bx+boxSize, by, bx+boxSize, by+arm)
	// Bottom-right
	drawCorner(bx+boxSize, by+boxSize-arm, bx+boxSize, by+boxSize, bx+boxSize-arm, by+boxSize)
	// Bottom-left
	drawCorner(bx+arm, by+boxSize, bx, by+boxSize, bx, by+boxSize-arm)
}
