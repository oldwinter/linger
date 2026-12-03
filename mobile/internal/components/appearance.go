package components

import (
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// ThemeSegmentedSelector renders System / Town Light / Town Dark selector and invokes onChange when switched.
func ThemeSegmentedSelector(c *ui.Context, current config.ThemePreference, onChange func(config.ThemePreference)) {
	t := c.Theme()
	ui.Column(c).FillWidth().Gap(6).Children(func() {
		ui.Text(c, i18n.T("appearance.theme")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
		idx := 0
		switch config.NormalizeThemePreference(string(current)) {
		case config.ThemeLight:
			idx = 1
		case config.ThemeDark:
			idx = 2
		}
		if SegmentedControl(c, &idx,
			i18n.ThemeOptionLabel(config.ThemeSystem),
			i18n.ThemeOptionLabel(config.ThemeLight),
			i18n.ThemeOptionLabel(config.ThemeDark),
		) {
			next := config.ThemeSystem
			if idx == 1 {
				next = config.ThemeLight
			} else if idx == 2 {
				next = config.ThemeDark
			}
			HapticLight()
			if onChange != nil {
				onChange(next)
			}
		}
	})
}

// LanguageSegmentedSelector renders System / English / Simplified Chinese selector and invokes onChange when switched.
func LanguageSegmentedSelector(c *ui.Context, current config.LanguagePreference, onChange func(config.LanguagePreference)) {
	t := c.Theme()
	ui.Column(c).FillWidth().Gap(6).Children(func() {
		ui.Text(c, i18n.T("appearance.language")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
		idx := 0
		switch config.NormalizeLanguagePreference(string(current)) {
		case config.LanguageEN:
			idx = 1
		case config.LanguageZhHans:
			idx = 2
		}
		if SegmentedControl(c, &idx,
			i18n.LanguageOptionLabel(config.LanguageSystem),
			i18n.LanguageOptionLabel(config.LanguageEN),
			i18n.LanguageOptionLabel(config.LanguageZhHans),
		) {
			next := config.LanguageSystem
			if idx == 1 {
				next = config.LanguageEN
			} else if idx == 2 {
				next = config.LanguageZhHans
			}
			HapticLight()
			if onChange != nil {
				onChange(next)
			}
		}
	})
}

// AppearanceQuickCard renders an offline-ready compact Theme & Language quick switcher
// safe for 320px-430px Connect Hub viewports before any host is paired.
func AppearanceQuickCard(
	c *ui.Context,
	prefs config.AppPreferences,
	onTheme func(config.ThemePreference),
	onLang func(config.LanguagePreference),
	onOpenPrefs func(),
) {
	t := c.Theme()
	ex := theme.Extra(t)
	curTheme := config.NormalizeThemePreference(string(prefs.Theme))
	curLang := config.NormalizeLanguagePreference(string(prefs.Language))

	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(10).Padding(10, 12).Gap(4).
		Role(ui.RoleGroup).Label(i18n.T("appearance.title"))
	ApplyCardElevation(card, t)
	card.Children(func() {
		ui.Row(c).FillWidth().Shrink(0).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Gap(6).Children(func() {
				theme.IconBox(c, 13.5, ex.TextSubtle, theme.IconSliders)
				ui.Text(c, i18n.T("appearance.title")).FontSize(12).FontWeight(600).TextColor(t.TextMuted).NoWrap()
			})
			if onOpenPrefs != nil {
				btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.End).Role(ui.RoleButton).Label(i18n.T("appearance.all_prefs"))
				btn.Children(func() {
					bg := ex.MutedBg
					if btn.Pressed() {
						bg = t.SurfacePressed
					}
					ui.Row(c).Height(28).Padding(0, 8).Radius(6).Background(bg).
						Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Gap(3).Children(func() {
						ui.Text(c, i18n.T("appearance.all_prefs")).FontSize(11.5).FontWeight(500).TextColor(t.Text).NoWrap()
						theme.IconBox(c, 11, t.TextMuted, theme.IconChevronRight)
					})
				})
				if btn.Clicked() {
					onOpenPrefs()
				}
			}
		})

		// Row 1: Theme selector (Auto | Light | Dark)
		ui.Row(c).FillWidth().Shrink(0).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("appearance.theme")).FontSize(13).FontWeight(500).TextColor(t.Text).NoWrap()
			ui.Row(c).Background(ex.MutedBg).Radius(7).Padding(2, 2).Gap(2).Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Children(func() {
				for _, opt := range []config.ThemePreference{config.ThemeSystem, config.ThemeLight, config.ThemeDark} {
					label := i18n.ThemePillLabel(opt)
					selected := curTheme == opt
					if quickPill(c, "th_"+string(opt), label, i18n.ThemeOptionLabel(opt), selected) {
						HapticLight()
						if onTheme != nil {
							onTheme(opt)
						}
					}
				}
			})
		})

		InsetDivider(c, 0)

		// Row 2: Language selector (Auto | EN | zh-Hans autonym)
		ui.Row(c).FillWidth().Shrink(0).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("appearance.language")).FontSize(13).FontWeight(500).TextColor(t.Text).NoWrap()
			ui.Row(c).Background(ex.MutedBg).Radius(7).Padding(2, 2).Gap(2).Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Children(func() {
				for _, opt := range []config.LanguagePreference{config.LanguageSystem, config.LanguageEN, config.LanguageZhHans} {
					label := i18n.LanguagePillLabel(opt)
					selected := curLang == opt
					if quickPill(c, "lg_"+string(opt), label, i18n.LanguageOptionLabel(opt), selected) {
						HapticLight()
						if onLang != nil {
							onLang(opt)
						}
					}
				}
			})
		})
	})
}

func quickPill(c *ui.Context, key, label, a11yLabel string, active bool) bool {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ui.Transparent
	fg := t.TextMuted
	if active {
		bg = ex.ElevatedBg
		fg = t.Text
	}
	pill := ui.Row(c.Key(key)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Shrink(0).
		AlignItems(ui.Center).Justify(ui.Center).
		Role(ui.RoleTab).Label(a11yLabel).Checked(active)
	pill.Children(func() {
		inner := ui.Row(c).Height(30).MinWidth(42).Padding(0, 9).Radius(5).
			Background(bg).AlignItems(ui.Center).Justify(ui.Center)
		if active {
			inner.Border(0.75, t.Border)
			if t.Dark {
				inner.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
			} else {
				inner.Shadow(0, 1, 2, 0, ex.CardShadow)
			}
		} else if pill.Pressed() {
			inner.Background(t.SurfacePressed)
		}
		inner.Children(func() {
			txt := ui.Text(c, label).FontSize(11.5).TextColor(fg).NoWrap()
			if active {
				txt.FontWeight(600)
			} else {
				txt.FontWeight(500)
			}
		})
	})
	return pill.Clicked()
}
