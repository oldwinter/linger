// Package components provides narrow-screen-safe (320px-430px), accessible
// mobile UI primitives crafted in Linger's Linear-inspired precision design language.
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

// ApplyCardElevation applies Linear's hairline border and whisper-subtle top sheen or light shadow.
func ApplyCardElevation(el ui.Element, t *ui.Theme) ui.Element {
	ex := theme.Extra(t)
	el.Border(0.75, ex.SubtleBorder)
	if t != nil && t.Dark {
		el.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
	} else {
		el.Shadow(0, 1, 3, 0, ex.CardShadow)
	}
	return el
}

// SectionEyebrow renders a quiet, tightly tracked Linear section label above a grouped surface.
func SectionEyebrow(c *ui.Context, title string, trailing func()) {
	ex := theme.Extra(c.Theme())
	ui.Row(c).FillWidth().Padding(2, 2, 0, 2).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
		ui.Text(c, title).FontSize(11.5).FontWeight(600).LetterSpacing(0.35).TextColor(ex.TextSubtle).Grow(1).Basis(0).MaxLines(1)
		if trailing != nil {
			trailing()
		}
	})
}

// GroupedCard wraps list rows inside one crisp hairline Linear surface without box-in-box nesting.
func GroupedCard(c *ui.Context, body func()) ui.Element {
	t := c.Theme()
	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(10).Clip()
	ApplyCardElevation(card, t)
	if body != nil {
		card.Children(body)
	}
	return card
}

// InsetDivider draws a crisp 1px inset hairline separator inside a GroupedCard.
func InsetDivider(c *ui.Context, insetStart float32) {
	ex := theme.Extra(c.Theme())
	ui.Box(c).FillWidth().Padding(0, 0, 0, insetStart).Shrink(0).Children(func() {
		ui.Box(c).FillWidth().Height(1).Background(ex.Divider)
	})
}

// StatusBanner renders a full-width inline status/error callout with optional compact action.
// Callers omit it once transient state recovers so stale banners never linger.
func StatusBanner(c *ui.Context, tone Tone, message, actionLabel string, onAction func()) {
	if strings.TrimSpace(message) == "" {
		return
	}
	t := c.Theme()
	bg, fg := toneColors(t, tone)
	ui.Row(c).FillWidth().Background(bg).Radius(8).Padding(8, 10).Gap(9).AlignItems(ui.Center).
		Border(0.75, fg.Alpha(0.24)).Role(ui.RoleStatus).Label(message).Children(func() {
		icon := theme.IconShield
		if tone == ToneDanger || tone == ToneWarning {
			icon = theme.IconAlert
		} else if tone == ToneSuccess {
			icon = theme.IconCheck
		} else if tone == ToneBrand {
			icon = theme.IconSparkle
		}
		ui.Row(c).Size(24, 24).Radius(6).Background(fg.Alpha(0.14)).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
			theme.IconBox(c, 13.5, fg, icon)
		})
		ui.Text(c, message).Grow(1).Basis(0).FontSize(12.5).LineHeight(1.35).TextColor(t.Text)
		if actionLabel != "" && onAction != nil {
			btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(actionLabel)
			if btn.Pressed() {
				btn.Scale(0.97, 0.97)
			}
			btn.Children(func() {
				ui.Row(c).Height(28).Padding(0, 10).Radius(6).Background(t.Surface).
					Border(0.75, fg.Alpha(0.30)).AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(c, actionLabel).FontSize(11.5).FontWeight(600).TextColor(fg).NoWrap()
				})
			})
			if btn.Clicked() {
				onAction()
			}
		}
	})
}

// StatusPill renders a compact Linear micro-badge with tight radius and subtle hairline border.
func StatusPill(c *ui.Context, label string, tone Tone) ui.Element {
	t := c.Theme()
	bg, fg := toneColors(t, tone)
	borderCol := fg.Alpha(0.22)
	if tone == ToneNeutral {
		borderCol = theme.Extra(t).SubtleBorder
	}
	return ui.Row(c).Padding(2, 6.5).Radius(5).Background(bg).Border(0.75, borderCol).
		AlignItems(ui.Center).Shrink(0).
		Role(ui.RoleStatus).Label(label).Children(func() {
		ui.Text(c, label).FontSize(11).FontWeight(500).TextColor(fg).NoWrap()
	})
}

// StatusDotPill renders a compact Linear status micro-badge with a crisp leading dot.
func StatusDotPill(c *ui.Context, label string, tone Tone) ui.Element {
	t := c.Theme()
	bg, fg := toneColors(t, tone)
	borderCol := fg.Alpha(0.22)
	if tone == ToneNeutral {
		borderCol = theme.Extra(t).SubtleBorder
	}
	return ui.Row(c).Padding(2, 6.5).Radius(5).Background(bg).Border(0.75, borderCol).
		AlignItems(ui.Center).Gap(5).Shrink(0).
		Role(ui.RoleStatus).Label(label).Children(func() {
		ui.Box(c).Size(5.5, 5.5).Radius(2.75).Background(fg).Shrink(0)
		ui.Text(c, label).FontSize(11).FontWeight(500).TextColor(fg).NoWrap()
	})
}

// SectionCard wraps related content in a crisp Linear hairline surface card,
// adapting padding and gap when Compact layout density is active.
func SectionCard(c *ui.Context, title, subtitle string, trailing func(), body func()) ui.Element {
	t := c.Theme()
	pad := float32(14)
	gap := float32(10)
	if theme.IsCompact(t) {
		pad = 10
		gap = 7
	}
	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(10).Padding(pad, pad).Gap(gap)
	ApplyCardElevation(card, t)
	card.Children(func() {
		if title != "" || trailing != nil {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					if title != "" {
						ui.Text(c, title).FontSize(14.5).FontWeight(600).LetterSpacing(-0.18).TextColor(t.Text)
					}
					if subtitle != "" {
						ui.Text(c, subtitle).FontSize(12).LineHeight(1.35).TextColor(t.TextMuted)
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
		return 6
	}
	return 8
}

// ListRowPad returns vertical and horizontal row padding adjusted for Comfortable vs Compact density.
func ListRowPad(t *ui.Theme) (float32, float32) {
	if theme.IsCompact(t) {
		return 8, 12
	}
	return 11, 14
}

// EmptyState renders a composed Linear placeholder with double-bezel vector emblem, title, subtitle, and optional CTA.
func EmptyState(c *ui.Context, icon theme.IconFunc, title, subtitle, actionLabel string, onAction func()) {
	t := c.Theme()
	ex := theme.Extra(t)
	ui.Column(c).FillWidth().Padding(28, 20).AlignItems(ui.Center).Gap(12).Children(func() {
		emblem := ui.Row(c).Size(50, 50).Radius(12).Background(t.Surface).AlignItems(ui.Center).Justify(ui.Center)
		ApplyCardElevation(emblem, t)
		emblem.Children(func() {
			ui.Row(c).Size(38, 38).Radius(8).Background(ex.MutedBg).Border(0.75, ex.SubtleBorder).
				AlignItems(ui.Center).Justify(ui.Center).Children(func() {
				theme.IconBox(c, 18, t.TextMuted, icon)
			})
		})
		ui.Column(c).FillWidth().AlignItems(ui.Center).Gap(4).Children(func() {
			ui.Text(c, title).FontSize(15.5).FontWeight(600).LetterSpacing(-0.2).TextColor(t.Text).TextAlign(ui.Center)
			if subtitle != "" {
				ui.Text(c, subtitle).FontSize(12.5).LineHeight(1.4).TextColor(t.TextMuted).TextAlign(ui.Center)
			}
		})
		if actionLabel != "" && onAction != nil {
			btn := PrimaryTouchButton(c, actionLabel, false)
			btn.MinWidth(156)
			if btn.Clicked() {
				onAction()
			}
		}
	})
}

// SegmentedControl renders a crisp Linear segmented tray for 2-4 segments and
// a ghost tab strip for 5+ segments, keeping >=44pt touch height with sleek inner thumbs.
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
	fontSize := float32(12.5)
	padX := float32(8)
	if len(labels) == 4 {
		fontSize = 11.5
		padX = 5
	}

	ui.Row(c).FillWidth().Background(ex.MutedBg).Radius(8).Padding(2, 2).Gap(2).
		Border(0.75, ex.SubtleBorder).
		Role(ui.RoleTabList).Children(func() {
		for i, label := range labels {
			on := i == *selected
			bg := ui.Transparent
			fg := t.TextMuted
			if on {
				bg = ex.ElevatedBg
				fg = t.Text
			}
			seg := ui.Row(c.Key(i)).Grow(1).Basis(0).MinHeight(theme.TouchTarget).Padding(4, 2).
				AlignItems(ui.Center).Justify(ui.Center).
				Role(ui.RoleTab).Label(label).Checked(on)
			seg.Children(func() {
				inner := ui.Row(c).FillWidth().Height(36).PaddingX(padX).Radius(6).
					Background(bg).AlignItems(ui.Center).Justify(ui.Center)
				if on {
					inner.Border(0.75, t.Border)
					if t.Dark {
						inner.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
					} else {
						inner.Shadow(0, 1, 2, 0, ex.CardShadow)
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

// FilterPillBar renders Linear's restrained horizontal filter tab strip: quiet ghost inactive
// labels and a sharp elevated active chip, wrapped in full >=44pt touch targets.
func FilterPillBar(c *ui.Context, selected *int, labels ...string) bool {
	t := c.Theme()
	ex := theme.Extra(t)
	changed := false
	ui.ScrollHorizontal(c).FillWidth().Shrink(0).Children(func() {
		ui.Row(c).Gap(2).Role(ui.RoleTabList).Children(func() {
			for i, label := range labels {
				on := i == *selected
				bg := ui.Transparent
				fg := t.TextMuted
				borderCol := ui.Transparent
				if on {
					bg = ex.ElevatedBg
					fg = t.Text
					borderCol = t.Border
				}
				pill := ui.Row(c.Key(i)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleTab).Label(label).Checked(on)
				pill.Children(func() {
					chip := ui.Row(c).Height(30).Padding(0, 10).Radius(6).
						Background(bg).AlignItems(ui.Center).Justify(ui.Center)
					if on {
						chip.Border(0.75, borderCol)
						if t.Dark {
							chip.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
						} else {
							chip.Shadow(0, 1, 2, 0, ex.CardShadow)
						}
					} else if pill.Pressed() {
						chip.Background(t.SurfaceHover)
					}
					chip.Children(func() {
						txt := ui.Text(c, label).FontSize(12.5).TextColor(fg).NoWrap()
						if on {
							txt.FontWeight(600)
						} else {
							txt.FontWeight(500)
						}
					})
				})
				if pill.Clicked() && !on {
					*selected = i
					changed = true
				}
			}
		})
	})
	return changed
}

// AvatarBadge renders a crisp rounded-square Linear avatar with optical initials.
func AvatarBadge(c *ui.Context, name string, size float32) ui.Element {
	if size <= 0 {
		size = 34
	}
	initials := avatarInitials(name)
	bg := theme.AvatarColor(name)
	rad := size * 0.24
	if rad < 5 {
		rad = 5
	}
	return ui.Row(c).Size(size, size).Radius(rad).Background(bg).Shrink(0).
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

// ConnectionHealthChip renders Linear's compact top-bar transport status indicator inside a >=44pt touch target.
func ConnectionHealthChip(c *ui.Context, hostName string, connected, tlsPinned, plainHTTP bool, rttMs int, onTap func()) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	tone := ToneWarning
	label := i18n.T("conn.badge.disconnected")
	if connected {
		switch {
		case tlsPinned:
			tone = ToneSuccess
			label = i18n.T("conn.badge.tls_pinned")
		case plainHTTP:
			tone = ToneWarning
			label = i18n.T("conn.badge.plain_http")
		default:
			tone = ToneInfo
			label = i18n.T("conn.badge.https")
		}
		if rttMs > 0 {
			label = i18n.Tf("conn.badge.with_rtt", map[string]any{"label": label, "ms": fmt.Sprintf("%d", rttMs)})
		}
	} else if hostName != "" {
		tone = ToneWarning
		label = i18n.T("conn.badge.reconnecting")
	}
	_, dotCol := toneColors(t, tone)
	chip := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.End).Shrink(0).
		Role(ui.RoleButton).Label(i18n.Tf("conn.badge.a11y", map[string]any{"label": label}))
	chip.Children(func() {
		bg := ex.MutedBg
		if chip.Pressed() {
			bg = t.SurfacePressed
		}
		inner := ui.Row(c).Height(28).Padding(0, 9).Radius(6).Background(bg).
			Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Gap(6)
		inner.Children(func() {
			ui.Box(c).Size(6, 6).Radius(3).Background(dotCol).Shrink(0)
			txtCol := t.TextMuted
			if connected {
				txtCol = t.Text
			}
			ui.Text(c, label).FontSize(11.5).FontWeight(500).TextColor(txtCol).NoWrap()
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

// LoadingSkeleton renders calm Linear obsidian/slate placeholder blocks.
func LoadingSkeleton(c *ui.Context, rows int) {
	if rows <= 0 {
		rows = 3
	}
	t := c.Theme()
	ex := theme.Extra(t)
	ui.Column(c).FillWidth().Gap(8).Role(ui.RoleStatus).Label(i18n.T("common.loading")).Children(func() {
		for i := range rows {
			card := ui.Column(c.Key(i)).FillWidth().Background(t.Surface).Radius(10).Padding(14, 14).Gap(9)
			ApplyCardElevation(card, t)
			card.Children(func() {
				ui.Box(c).Width(140).Height(12).Radius(4).Background(ex.MutedBg)
				ui.Box(c).FillWidth().Height(9).Radius(4).Background(ex.MutedBg.Alpha(0.70))
			})
		}
	})
}

// PrimaryTouchButton renders Linear's signature Indigo primary CTA with crisp 1px top highlight.
func PrimaryTouchButton(c *ui.Context, label string, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := t.Accent
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(44).Padding(9, 15).Radius(8).Background(bg).
		AlignItems(ui.Center).Justify(ui.Center).Gap(6).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled {
		btn.Border(0.75, t.AccentPressed).InsetShadow(0, 1, 0, 0, ex.AccentHighlight)
		if !t.Dark {
			btn.Shadow(0, 1, 3, 0, theme.Elevation.RaisedSoft)
		}
		if btn.Pressed() {
			btn.Background(t.AccentPressed).Scale(0.985, 0.985)
		}
	} else {
		btn.Border(0.75, ex.SubtleBorder)
	}
	btn.Children(func() {
		fg := t.AccentText
		if disabled {
			fg = ex.TextSubtle
		}
		ui.Text(c, label).FontSize(13.5).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

// CompactPrimaryButton renders a crisp Linear Indigo action button with tight radius (never a bloated oval).
func CompactPrimaryButton(c *ui.Context, label string, icon theme.IconFunc, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := t.Accent
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Padding(6, 12).Radius(7).Background(bg).
		AlignItems(ui.Center).Justify(ui.Center).Gap(5).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled {
		btn.Border(0.75, t.AccentPressed).InsetShadow(0, 1, 0, 0, ex.AccentHighlight)
		if btn.Pressed() {
			btn.Background(t.AccentPressed).Scale(0.98, 0.98)
		}
	} else {
		btn.Border(0.75, ex.SubtleBorder)
	}
	btn.Children(func() {
		fg := t.AccentText
		if disabled {
			fg = ex.TextSubtle
		}
		if icon != nil {
			theme.IconBox(c, 13.5, fg, icon)
		}
		ui.Text(c, label).FontSize(12.5).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

// SecondaryTouchButton renders a crisp hairline-bordered Linear neutral button.
func SecondaryTouchButton(c *ui.Context, label string, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.ElevatedBg
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(44).Padding(9, 14).Radius(8).Background(bg).
		AlignItems(ui.Center).Justify(ui.Center).Gap(6).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled {
		btn.Border(0.75, t.Border)
		if t.Dark {
			btn.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
		} else {
			btn.Shadow(0, 1, 2, 0, ex.CardShadow)
		}
		if btn.Pressed() {
			btn.Background(t.SurfacePressed).Scale(0.985, 0.985)
		}
	} else {
		btn.Border(0.75, ex.SubtleBorder)
	}
	btn.Children(func() {
		fg := t.Text
		if disabled {
			fg = ex.TextSubtle
		}
		ui.Text(c, label).FontSize(13.5).FontWeight(500).TextColor(fg).NoWrap()
	})
	return btn
}

// CompactSecondaryButton renders a crisp Linear hairline toolbar button (tight radius, never a round pill).
func CompactSecondaryButton(c *ui.Context, label string, icon theme.IconFunc, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.ElevatedBg
	if disabled {
		bg = ex.MutedBg
	}
	btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Padding(6, 11).Radius(7).Background(bg).
		AlignItems(ui.Center).Justify(ui.Center).Gap(5).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled {
		btn.Border(0.75, t.Border)
		if t.Dark {
			btn.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
		} else {
			btn.Shadow(0, 1, 2, 0, ex.CardShadow)
		}
		if btn.Pressed() {
			btn.Background(t.SurfacePressed).Scale(0.98, 0.98)
		}
	} else {
		btn.Border(0.75, ex.SubtleBorder)
	}
	btn.Children(func() {
		fg := t.Text
		if disabled {
			fg = ex.TextSubtle
		}
		if icon != nil {
			theme.IconBox(c, 13.5, fg, icon)
		}
		ui.Text(c, label).FontSize(12.5).FontWeight(500).TextColor(fg).NoWrap()
	})
	return btn
}

// DangerButtonColors returns the background, foreground, and border colors for DangerTouchButton.
func DangerButtonColors(t *ui.Theme, disabled bool) (bg, fg, border ui.Color) {
	ex := theme.Extra(t)
	if disabled {
		return ex.MutedBg, t.TextMuted, ex.SubtleBorder
	}
	return ex.DangerTint, t.Danger, t.Danger.Alpha(0.30)
}

// DangerTouchButton renders a restrained Linear destructive action button with WCAG AA contrast.
func DangerTouchButton(c *ui.Context, label string, disabled bool) ui.Element {
	t := c.Theme()
	bg, fg, borderCol := DangerButtonColors(t, disabled)
	btn := ui.Row(c).MinHeight(44).Padding(9, 14).Radius(8).Background(bg).
		Border(0.75, borderCol).AlignItems(ui.Center).Justify(ui.Center).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled && btn.Pressed() {
		btn.Background(t.Danger.Alpha(0.20)).Scale(0.985, 0.985)
	}
	btn.Children(func() {
		ui.Text(c, label).FontSize(13.5).FontWeight(600).TextColor(fg).NoWrap()
	})
	return btn
}

// FormField renders a labeled single-line Linear text input with >=44pt touch target.
func FormField(c *ui.Context, label, placeholder string, value *string, secret bool) ui.Element {
	t := c.Theme()
	var input ui.Element
	ui.Column(c).FillWidth().Gap(5).Children(func() {
		if label != "" {
			ui.Text(c, label).FontSize(12).FontWeight(500).TextColor(t.TextMuted)
		}
		input = ui.TextInput(c, value).FillWidth().MinHeight(44).Label(label)
		if placeholder != "" {
			input.Placeholder(placeholder)
		}
		if secret {
			input.Password()
		}
	})
	return input
}

// TopBarIconButton renders a >=44x44 accessible icon button with a sleek 32x32 Linear visual frame.
func TopBarIconButton(c *ui.Context, label string, icon theme.IconFunc, color ui.Color) ui.Element {
	btn := ui.Row(c).Size(44, 44).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(label)
	btn.Children(func() {
		inner := ui.Row(c).Size(32, 32).Radius(7).AlignItems(ui.Center).Justify(ui.Center)
		if btn.Pressed() {
			inner.Background(c.Theme().SurfacePressed)
		}
		inner.Children(func() {
			theme.IconBox(c, 18.5, color, icon)
		})
	})
	return btn
}
