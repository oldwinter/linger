// Package components provides narrow-screen-safe (320px-430px), accessible
// mobile UI primitives crafted in LingerX Mobile V3's Swiss Ceramic Light and
// Obsidian Ceramic Dark design language with Architectural Cobalt accents.
package components

import (
	"fmt"
	"strings"
	"unicode"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// Tone identifies semantic banner and badge colors.
type Tone string

const (
	ToneNeutral Tone = "neutral"
	ToneBrand   Tone = "brand"
	ToneInfo    Tone = "info"
	ToneSuccess Tone = "success"
	ToneWarning Tone = "warning"
	ToneDanger  Tone = "danger"
)

func toneColors(t *ui.Theme, tone Tone) (bg, fg ui.Color) {
	ex := theme.Extra(t)
	switch tone {
	case ToneBrand:
		return ex.BrandTint, ex.BrandText
	case ToneInfo:
		return ex.InfoTint, ex.Info
	case ToneSuccess:
		return ex.OKTint, t.Success
	case ToneWarning:
		return ex.WarnTint, t.Warning
	case ToneDanger:
		return ex.DangerTint, t.Danger
	default:
		return ex.MutedBg, t.TextMuted
	}
}

// ApplyCardElevation applies Swiss Ceramic depth: crisp 1px cool hairline with
// whisper ambient elevation in Light and anodized top sheen with crisp rim in Dark.
func ApplyCardElevation(el ui.Element, t *ui.Theme) ui.Element {
	ex := theme.Extra(t)
	el.Border(1, ex.SubtleBorder)
	if t != nil && t.Dark {
		el.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
	} else {
		el.Shadow(0, 3, 14, 0, ex.CardShadow)
	}
	return el
}

// SectionEyebrow renders a quiet, refined section header above a grouped surface.
func SectionEyebrow(c *ui.Context, title string, trailing func()) {
	ex := theme.Extra(c.Theme())
	ui.Row(c).FillWidth().Padding(4, 4, 2, 4).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
		ui.Text(c, title).FontSize(12.5).FontWeight(600).LetterSpacing(0.15).TextColor(ex.TextSubtle).Grow(1).Basis(0).MaxLines(1)
		if trailing != nil {
			trailing()
		}
	})
}

// GroupedCard wraps list rows inside one sculpted Swiss Ceramic 16px surface without box-in-box nesting.
func GroupedCard(c *ui.Context, body func()) ui.Element {
	t := c.Theme()
	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(16).Clip()
	ApplyCardElevation(card, t)
	if body != nil {
		card.Children(body)
	}
	return card
}

// InsetDivider draws a quiet hairline separator inside a grouped surface or full-bleed list.
func InsetDivider(c *ui.Context, insetStart float32) {
	ex := theme.Extra(c.Theme())
	ui.Box(c).FillWidth().Padding(0, 0, 0, insetStart).Shrink(0).Children(func() {
		ui.Box(c).FillWidth().Height(1).Background(ex.Divider)
	})
}

// StatusBanner renders a borderless tonal inline callout with optional compact pill action.
// Callers omit it once transient state recovers so stale banners never linger.
func StatusBanner(c *ui.Context, tone Tone, message, actionLabel string, onAction func()) {
	if strings.TrimSpace(message) == "" {
		return
	}
	t := c.Theme()
	bg, fg := toneColors(t, tone)
	ui.Row(c).FillWidth().Background(bg).Radius(14).Padding(10, 12).Gap(10).AlignItems(ui.Center).
		Role(ui.RoleStatus).Label(message).Children(func() {
		icon := theme.IconShield
		if tone == ToneDanger || tone == ToneWarning {
			icon = theme.IconAlert
		} else if tone == ToneSuccess {
			icon = theme.IconCheck
		} else if tone == ToneBrand {
			icon = theme.IconSparkle
		}
		ui.Row(c).Size(26, 26).Radius(13).Background(fg.Alpha(0.15)).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
			theme.IconBox(c, 13.5, fg, icon)
		})
		ui.Text(c, message).Grow(1).Basis(0).FontSize(13).LineHeight(1.38).TextColor(t.Text)
		if actionLabel != "" && onAction != nil {
			btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(actionLabel)
			if btn.Pressed() {
				btn.Scale(0.97, 0.97)
			}
			btn.Children(func() {
				ui.Row(c).Height(30).Padding(0, 12).Radius(15).Background(t.Surface).
					AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(c, actionLabel).FontSize(12).FontWeight(600).TextColor(fg).NoWrap()
				})
			})
			if btn.Clicked() {
				onAction()
			}
		}
	})
}

// StatusPill renders a borderless, soft tonal capsule micro-badge.
func StatusPill(c *ui.Context, label string, tone Tone) ui.Element {
	t := c.Theme()
	bg, fg := toneColors(t, tone)
	return ui.Row(c).Padding(3, 9).Radius(999).Background(bg).
		AlignItems(ui.Center).Shrink(0).
		Role(ui.RoleStatus).Label(label).Children(func() {
		ui.Text(c, label).FontSize(11.5).FontWeight(600).TextColor(fg).NoWrap()
	})
}

// StatusDotPill renders a borderless, soft tonal status capsule with a crisp leading dot.
func StatusDotPill(c *ui.Context, label string, tone Tone) ui.Element {
	t := c.Theme()
	bg, fg := toneColors(t, tone)
	return ui.Row(c).Padding(3, 9).Radius(999).Background(bg).
		AlignItems(ui.Center).Gap(5.5).Shrink(0).
		Role(ui.RoleStatus).Label(label).Children(func() {
		ui.Box(c).Size(6, 6).Radius(3).Background(fg).Shrink(0)
		ui.Text(c, label).FontSize(11.5).FontWeight(600).TextColor(fg).NoWrap()
	})
}

// SectionCard wraps related content in a generous rounded spatial surface card,
// adapting padding and gap when Compact layout density is active.
func SectionCard(c *ui.Context, title, subtitle string, trailing func(), body func()) ui.Element {
	t := c.Theme()
	pad := float32(16)
	gap := float32(12)
	if theme.IsCompact(t) {
		pad = 12
		gap = 8
	}
	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(16).Padding(pad, pad).Gap(gap)
	ApplyCardElevation(card, t)
	card.Children(func() {
		if title != "" || trailing != nil {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(10).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Gap(3).Children(func() {
					if title != "" {
						ui.Text(c, title).FontSize(15.5).FontWeight(600).LetterSpacing(-0.22).TextColor(t.Text)
					}
					if subtitle != "" {
						ui.Text(c, subtitle).FontSize(13).LineHeight(1.4).TextColor(t.TextMuted)
					}
				})
				if trailing != nil {
					trailing()
				}
			})
		}
		if body != nil {
			body()
		}
	})
	return card
}

// ListGap returns vertical list spacing adjusted for Comfortable vs Compact density.
func ListGap(t *ui.Theme) float32 {
	if theme.IsCompact(t) {
		return 8
	}
	return 12
}

// ListRowPad returns vertical and horizontal row padding adjusted for Comfortable vs Compact density.
func ListRowPad(t *ui.Theme) (float32, float32) {
	if theme.IsCompact(t) {
		return 9, 14
	}
	return 13, 16
}

// EmptyState renders a serene placeholder with a circular tonal emblem, clean typography, and optional pill CTA.
func EmptyState(c *ui.Context, icon theme.IconFunc, title, subtitle, actionLabel string, onAction func()) {
	t := c.Theme()
	ex := theme.Extra(t)
	ui.Column(c).FillWidth().Padding(36, 24).AlignItems(ui.Center).Gap(14).Children(func() {
		ui.Row(c).Size(56, 56).Radius(28).Background(ex.MutedBg).
			AlignItems(ui.Center).Justify(ui.Center).Children(func() {
			theme.IconBox(c, 22, t.TextMuted, icon)
		})
		ui.Column(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
			ui.Text(c, title).FontSize(17).FontWeight(600).LetterSpacing(-0.25).TextColor(t.Text).TextAlign(ui.Center)
			if subtitle != "" {
				ui.Text(c, subtitle).FontSize(13.5).LineHeight(1.45).TextColor(t.TextMuted).TextAlign(ui.Center)
			}
		})
		if actionLabel != "" && onAction != nil {
			btn := PrimaryTouchButton(c, actionLabel, false)
			btn.MinWidth(172)
			if btn.Clicked() {
				onAction()
			}
		}
	})
}

// SegmentedControl renders a borderless pill segmented tray for 2-4 segments and
// a horizontal pill bar for 5+ segments, maintaining >=44pt touch height.
func SegmentedControl(c *ui.Context, selected *int, labels ...string) bool {
	if len(labels) == 0 {
		return false
	}
	if len(labels) >= 5 {
		return FilterPillBar(c, selected, labels...)
	}

	t := c.Theme()
	ex := theme.Extra(t)
	changed := false
	fontSize := float32(13)
	padX := float32(10)
	if len(labels) == 4 {
		fontSize = 12
		padX = 6
	}

	trackBg := ex.MutedBg
	if t.Dark {
		trackBg = t.Surface
	}
	tray := ui.Row(c).FillWidth().Background(trackBg).Radius(14).Padding(3, 3).Gap(2).
		Role(ui.RoleTabList)
	if t.Dark {
		tray.Border(1, ex.SubtleBorder)
	}
	tray.Children(func() {
		for i, label := range labels {
			on := i == *selected
			bg := ui.Transparent
			fg := t.TextMuted
			if on {
				bg = ex.ElevatedBg
				fg = ex.BrandText
			}
			seg := ui.Row(c.Key(i)).Grow(1).Basis(0).MinHeight(theme.TouchTarget).Padding(2, 1).
				AlignItems(ui.Center).Justify(ui.Center).
				Role(ui.RoleTab).Label(label).Checked(on)
			seg.Children(func() {
				inner := ui.Row(c).FillWidth().Height(36).PaddingX(padX).Radius(11).Clip().
					Background(bg).AlignItems(ui.Center).Justify(ui.Center)
				if on {
					if t.Dark {
						inner.Border(0.75, ex.SubtleBorder).InsetShadow(0, 1, 0, 0, ex.CardHighlight)
					} else {
						inner.Shadow(0, 1, 5, 0, ex.CardShadow)
					}
				}
				inner.Children(func() {
					txt := ui.Text(c, label).FontSize(fontSize).TextColor(fg).NoWrap().MaxLines(1)
					if on {
						txt.FontWeight(600)
					} else {
						txt.FontWeight(500)
					}
				})
			})
			if seg.Clicked() && !on {
				*selected = i
				changed = true
			}
		}
	})
	return changed
}

// FilterPillBar renders a Swiss Ceramic horizontal underline tab strip: quiet muted
// labels and a crisp Architectural Cobalt active label + underline indicator,
// wrapped in >=44pt touch targets to eliminate visual pill-soup above lists.
func FilterPillBar(c *ui.Context, selected *int, labels ...string) bool {
	return filterPillBarStyled(c, selected, 8, 8, 13, labels...)
}

// CompactFilterPillBar renders a tighter horizontal underline tab strip tuned for
// 4-tab bars with live counts (such as Live > Approvals inbox) so all labels fit
// cleanly within 390px viewports without clipping while preserving >=44pt touch targets.
func CompactFilterPillBar(c *ui.Context, selected *int, labels ...string) bool {
	return filterPillBarStyled(c, selected, 4, 6, 12.5, labels...)
}

func filterPillBarStyled(c *ui.Context, selected *int, gap, padX, fontSize float32, labels ...string) bool {
	t := c.Theme()
	ex := theme.Extra(t)
	changed := false
	ui.Column(c).FillWidth().Shrink(0).BorderWidth(0, 0, 1, 0).BorderColor(ex.Divider).Children(func() {
		ui.ScrollHorizontal(c).FillWidth().Shrink(0).Children(func() {
			ui.Row(c).Gap(gap).Role(ui.RoleTabList).Children(func() {
				for i, label := range labels {
					on := i == *selected
					fg := t.TextMuted
					if on {
						fg = ex.BrandText
					}
					pill := ui.Column(c.Key(i)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
						Padding(0, padX).AlignItems(ui.Center).Justify(ui.SpaceBetween).Shrink(0).
						Role(ui.RoleTab).Label(label).Checked(on)
					if !on && pill.Pressed() {
						pill.Background(ex.MutedBg.Alpha(0.65)).Radius(10)
					}
					pill.Children(func() {
						ui.Box(c).Height(2).Shrink(0)
						txt := ui.Text(c, label).FontSize(fontSize).TextColor(fg).NoWrap()
						if on {
							txt.FontWeight(700)
						} else {
							txt.FontWeight(500)
						}
						indCol := ui.Transparent
						if on {
							indCol = ex.Brand
						}
						ui.Box(c).FillWidth().MinWidth(24).Height(2.5).Radius(1.25).Background(indCol).Shrink(0)
					})
					if pill.Clicked() && !on {
						*selected = i
						changed = true
					}
				}
			})
		})
	})
	return changed
}

// AvatarBadge renders a circular organic-palette avatar with crisp optical initials.
func AvatarBadge(c *ui.Context, name string, size float32) ui.Element {
	if size <= 0 {
		size = 36
	}
	initials := avatarInitials(name)
	bg := theme.AvatarColor(name)
	return ui.Row(c).Size(size, size).Radius(size/2).Background(bg).Shrink(0).
		InsetShadow(0, 1, 0, 0, theme.Elevation.Inset).
		AlignItems(ui.Center).Justify(ui.Center).Label(name).Children(func() {
		ui.Text(c, initials).FontSize(size * 0.36).FontWeight(600).LetterSpacing(-0.2).
			TextColor(theme.Extra(c.Theme()).OnAvatar).NoWrap()
	})
}

func avatarInitials(name string) string {
	words := strings.Fields(strings.TrimSpace(name))
	if len(words) == 0 {
		return "?"
	}
	var out []rune
	for _, w := range words {
		for _, r := range w {
			if unicode.IsLetter(r) || unicode.IsDigit(r) {
				out = append(out, unicode.ToUpper(r))
				break
			}
		}
		if len(out) == 2 {
			break
		}
	}
	if len(out) == 0 {
		return "?"
	}
	return string(out)
}

// ConnectionHealthChip renders a quiet, borderless capsule transport status indicator inside a >=44pt touch target.
func ConnectionHealthChip(c *ui.Context, hostName string, connected, tlsPinned, plainHTTP bool, rttMs int, onTap func()) ui.Element {
	return connectionHealthChipStyled(c, hostName, connected, tlsPinned, plainHTTP, rttMs, onTap, false, false)
}

// ConnectionHealthChipCompact renders a tighter transport status pill for busy
// narrow top bars (e.g. TabLive at <=414px) while preserving the >=44pt touch
// target and full accessible label. When dotOnly is true (e.g. <360px), the
// capsule condenses to a compact status dot + shield indicator so the screen
// title remains fully legible without truncation.
func ConnectionHealthChipCompact(c *ui.Context, hostName string, connected, tlsPinned, plainHTTP bool, rttMs int, onTap func(), dotOnly bool) ui.Element {
	return connectionHealthChipStyled(c, hostName, connected, tlsPinned, plainHTTP, rttMs, onTap, true, dotOnly)
}

func connectionHealthChipStyled(c *ui.Context, hostName string, connected, tlsPinned, plainHTTP bool, rttMs int, onTap func(), compact, dotOnly bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	tone := ToneWarning
	baseLabel := i18n.T("conn.badge.disconnected")
	if connected {
		switch {
		case tlsPinned:
			tone = ToneSuccess
			baseLabel = i18n.T("conn.badge.tls_pinned")
		case plainHTTP:
			tone = ToneWarning
			baseLabel = i18n.T("conn.badge.plain_http")
		default:
			tone = ToneInfo
			baseLabel = i18n.T("conn.badge.https")
		}
	} else if hostName != "" {
		tone = ToneWarning
		baseLabel = i18n.T("conn.badge.reconnecting")
	}
	fullLabel := baseLabel
	if connected && rttMs > 0 {
		fullLabel = i18n.Tf("conn.badge.with_rtt", map[string]any{"label": baseLabel, "ms": fmt.Sprintf("%d", rttMs)})
	}
	visibleLabel := fullLabel
	if compact {
		// In compact header bars, omit the trailing RTT suffix from visual chrome
		// (while keeping it in the accessible label) so the title never truncates.
		visibleLabel = baseLabel
	}
	_, dotCol := toneColors(t, tone)
	chip := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.End).Shrink(0).
		Role(ui.RoleButton).Label(i18n.Tf("conn.badge.a11y", map[string]any{"label": fullLabel}))
	chip.Children(func() {
		bg := t.Surface
		if t.Dark {
			bg = ex.MutedBg
		}
		if chip.Pressed() {
			bg = t.SurfacePressed
		}
		padX := float32(11)
		gap := float32(6.5)
		fontSize := float32(12)
		if compact {
			padX = 8
			gap = 5
			fontSize = 11.5
		}
		if dotOnly {
			padX = 9
			gap = 4
		}
		inner := ui.Row(c).Height(30).Padding(0, padX).Radius(999).Background(bg).
			Border(1, ex.SubtleBorder).AlignItems(ui.Center).Gap(gap)
		inner.Children(func() {
			ui.Box(c).Size(6.5, 6.5).Radius(3.25).Background(dotCol).Shrink(0)
			if dotOnly {
				icon := theme.IconAlert
				if connected && !plainHTTP {
					icon = theme.IconShield
				}
				theme.IconBox(c, 13, dotCol, icon)
				return
			}
			txtCol := t.TextMuted
			if connected {
				txtCol = t.Text
			}
			ui.Text(c, visibleLabel).FontSize(fontSize).FontWeight(500).TextColor(txtCol).NoWrap()
		})
	})
	if chip.Clicked() && onTap != nil {
		onTap()
	}
	return chip
}

// ErrorInline renders a compact error callout with an optional Retry button.
func ErrorInline(c *ui.Context, message string, onRetry func()) {
	if strings.TrimSpace(message) == "" {
		return
	}
	StatusBanner(c, ToneDanger, message, func() string {
		if onRetry != nil {
			return i18n.T("common.retry")
		}
		return ""
	}(), onRetry)
}

// LoadingSkeleton renders calm tonal placeholder blocks.
func LoadingSkeleton(c *ui.Context, rows int) {
	if rows <= 0 {
		rows = 3
	}
	t := c.Theme()
	ex := theme.Extra(t)
	ui.Column(c).FillWidth().Gap(10).Role(ui.RoleStatus).Label(i18n.T("common.loading")).Children(func() {
		for i := range rows {
			card := ui.Column(c.Key(i)).FillWidth().Background(t.Surface).Radius(18).Padding(16, 16).Gap(10)
			ApplyCardElevation(card, t)
			card.Children(func() {
				ui.Box(c).Width(148).Height(13).Radius(6.5).Background(ex.MutedBg)
				ui.Box(c).FillWidth().Height(10).Radius(5).Background(ex.MutedBg.Alpha(0.70))
			})
		}
	})
}

// PrimaryTouchButton renders a Swiss Ceramic Architectural Cobalt primary CTA button.
func PrimaryTouchButton(c *ui.Context, label string, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := t.Accent
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(46).Padding(10, 18).Radius(13).Background(bg).
		AlignItems(ui.Center).Justify(ui.Center).Gap(7).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled {
		if !t.Dark {
			btn.Shadow(0, 3, 10, 0, ex.Brand.Alpha(0.22))
		}
		if btn.Pressed() {
			btn.Background(t.AccentPressed).Scale(0.985, 0.985)
		}
	}
	btn.Children(func() {
		fg := t.AccentText
		if disabled {
			fg = ex.TextSubtle
		}
		ui.Text(c, label).FontSize(14.5).FontWeight(600).LetterSpacing(-0.1).TextColor(fg).NoWrap()
	})
	return btn
}

// CompactPrimaryButton renders a crisp Architectural Cobalt compact primary action button.
func CompactPrimaryButton(c *ui.Context, label string, icon theme.IconFunc, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := t.Accent
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Padding(7, 15).Radius(12).Background(bg).
		AlignItems(ui.Center).Justify(ui.Center).Gap(5.5).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled {
		if !t.Dark {
			btn.Shadow(0, 2, 7, 0, ex.Brand.Alpha(0.20))
		}
		if btn.Pressed() {
			btn.Background(t.AccentPressed).Scale(0.98, 0.98)
		}
	}
	btn.Children(func() {
		fg := t.AccentText
		if disabled {
			fg = ex.TextSubtle
		}
		if icon != nil {
			theme.IconBox(c, 14, fg, icon)
		}
		ui.Text(c, label).FontSize(13).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

// SecondaryTouchButton renders a sculpted Quartz ceramic secondary button with 1px cool hairline.
func SecondaryTouchButton(c *ui.Context, label string, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.MutedBg
	if t.Dark {
		bg = ex.ElevatedBg
	}
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(46).Padding(10, 18).Radius(13).Background(bg).
		Border(1, ex.SubtleBorder).
		AlignItems(ui.Center).Justify(ui.Center).Gap(7).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled {
		if t.Dark {
			btn.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
		}
		if btn.Pressed() {
			btn.Background(t.SurfacePressed).Scale(0.985, 0.985)
		}
	}
	btn.Children(func() {
		fg := t.Text
		if disabled {
			fg = ex.TextSubtle
		}
		ui.Text(c, label).FontSize(14).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

// CompactSecondaryButton renders a crisp Quartz ceramic toolbar button.
func CompactSecondaryButton(c *ui.Context, label string, icon theme.IconFunc, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.MutedBg
	if t.Dark {
		bg = ex.ElevatedBg
	}
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Padding(7, 13).Radius(12).Background(bg).
		Border(1, ex.SubtleBorder).
		AlignItems(ui.Center).Justify(ui.Center).Gap(5.5).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled && btn.Pressed() {
		btn.Background(t.SurfacePressed).Scale(0.98, 0.98)
	}
	btn.Children(func() {
		fg := t.Text
		if disabled {
			fg = ex.TextSubtle
		}
		if icon != nil {
			theme.IconBox(c, 14, fg, icon)
		}
		ui.Text(c, label).FontSize(12.5).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

// DangerButtonColors returns the background, foreground, and border colors for DangerTouchButton.
func DangerButtonColors(t *ui.Theme, disabled bool) (bg, fg, border ui.Color) {
	ex := theme.Extra(t)
	if disabled {
		return ex.MutedBg, t.TextMuted, ex.SubtleBorder
	}
	return ex.DangerTint, t.Danger, t.Danger.Alpha(0.18)
}

// DangerTouchButton renders a restrained Swiss Crimson ceramic destructive CTA with WCAG AA contrast.
func DangerTouchButton(c *ui.Context, label string, disabled bool) ui.Element {
	t := c.Theme()
	bg, fg, border := DangerButtonColors(t, disabled)
	btn := ui.Row(c).MinHeight(46).Padding(10, 18).Radius(13).Background(bg).Border(1, border).
		AlignItems(ui.Center).Justify(ui.Center).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled && btn.Pressed() {
		btn.Background(t.Danger.Alpha(0.22)).Scale(0.985, 0.985)
	}
	btn.Children(func() {
		ui.Text(c, label).FontSize(14).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

// FormField renders a labeled single-line text input with >=44pt touch target.
func FormField(c *ui.Context, label, placeholder string, value *string, secret bool) ui.Element {
	t := c.Theme()
	var input ui.Element
	ui.Column(c).FillWidth().Gap(6).Children(func() {
		if label != "" {
			ui.Text(c, label).FontSize(12.5).FontWeight(600).TextColor(t.TextMuted)
		}
		input = ui.TextInput(c, value).FillWidth().MinHeight(44).Radius(12).Label(label)
		if placeholder != "" {
			input.Placeholder(placeholder)
		}
		if secret {
			input.Password()
		}
	})
	return input
}

// TopBarIconButton renders a >=44x44 accessible icon button with a clean circular hover/press halo.
func TopBarIconButton(c *ui.Context, label string, icon theme.IconFunc, color ui.Color) ui.Element {
	btn := ui.Row(c).Size(45, 44).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(label)
	btn.Children(func() {
		inner := ui.Row(c).Size(36, 36).Radius(18).AlignItems(ui.Center).Justify(ui.Center)
		if btn.Pressed() {
			inner.Background(c.Theme().SurfacePressed)
		}
		inner.Children(func() {
			theme.IconBox(c, 19, color, icon)
		})
	})
	return btn
}

// CompactIconButton renders a >=44x44 accessible circular tonal icon button
// (used for compact refresh, close, and overflow actions without cluttering narrow headers).
func CompactIconButton(c *ui.Context, label string, icon theme.IconFunc, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.MutedBg
	if t.Dark {
		bg = ex.ElevatedBg
	}
	fg := t.TextMuted
	if disabled {
		bg = ex.MutedBg
		fg = ex.TextSubtle
	}
	btn := ui.Row(c).Size(theme.TouchTarget, theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled && btn.Pressed() {
		bg = t.SurfacePressed
	}
	btn.Children(func() {
		inner := ui.Row(c).Size(34, 34).Radius(17).Background(bg).
			Border(1, ex.SubtleBorder).
			AlignItems(ui.Center).Justify(ui.Center)
		inner.Children(func() {
			theme.IconBox(c, 16, fg, icon)
		})
	})
	return btn
}
