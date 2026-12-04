package shell

import (
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (s *Shell) viewUpdateBanner(c *ui.Context, snap state.Snapshot) {
	if !snap.Update.CanSelfInstall || snap.Update.Release == nil {
		return
	}
	t := c.Theme()
	ex := theme.Extra(t)
	msg := i18n.Tf("updater.banner.available", map[string]any{"version": snap.Update.Release.Version})

	ui.Box(c).FillWidth().Padding(4, 16, 4, 16).Shrink(0).Children(func() {
		ui.Row(c).FillWidth().Background(ex.BrandTint).Radius(16).Padding(8, 12).Gap(10).
			AlignItems(ui.Center).
			Role(ui.RoleStatus).Label(msg).Children(func() {
			ui.Row(c).Size(28, 28).Radius(14).Background(ex.BrandText.Alpha(0.14)).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
				theme.IconBox(c, 14, ex.BrandText, theme.IconSparkle)
			})
			ui.Text(c, msg).Grow(1).Basis(0).FontSize(13).FontWeight(500).TextColor(t.Text).MaxLines(2)

			laterBtn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(i18n.T("updater.banner.later"))
			laterBtn.Children(func() {
				ui.Row(c).Height(30).Padding(0, 8).Radius(15).AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(c, i18n.T("updater.banner.later")).FontSize(12).FontWeight(500).TextColor(t.TextMuted).NoWrap()
				})
			})
			if laterBtn.Clicked() {
				components.HapticLight()
				if upd := s.store.Updater(); upd != nil {
					upd.DismissBanner()
				}
			}

			updBtn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(i18n.T("updater.banner.action"))
			if updBtn.Pressed() {
				updBtn.Scale(0.97, 0.97)
			}
			updBtn.Children(func() {
				ui.Row(c).Height(30).Padding(0, 12).Radius(15).Background(t.Surface).
					AlignItems(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(c, i18n.T("updater.banner.action")).FontSize(12).FontWeight(600).TextColor(ex.BrandText).NoWrap()
				})
			})
			if updBtn.Clicked() {
				components.HapticLight()
				s.OpenMoreRoute("/more/settings?focus=updates")
			}
		})
	})
}
