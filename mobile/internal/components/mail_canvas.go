package components

import (
	"strings"
	"sync"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

var (
	mailCanvasConfirmMu sync.Mutex
	mailCanvasArmed     = map[string]bool{}
)

func mailCanvasIsArmed(key string) bool {
	mailCanvasConfirmMu.Lock()
	defer mailCanvasConfirmMu.Unlock()
	return mailCanvasArmed[key]
}

func mailCanvasSetArmed(key string, armed bool) {
	mailCanvasConfirmMu.Lock()
	if armed {
		mailCanvasArmed[key] = true
	} else {
		delete(mailCanvasArmed, key)
	}
	mailCanvasConfirmMu.Unlock()
}

// MailCanvasCallbacks wires real TeamHub Mail Canvas actions (send/decline).
type MailCanvasCallbacks struct {
	OnSend    func(docID string, state api.MailCanvasState)
	OnDecline func(docID string, state api.MailCanvasState)
}

// MailCanvasCard renders a TeamHub Mail Canvas preview with Send / Send again / Don't send
// actions echoing SourceDigest so only the reviewed version is delivered.
func MailCanvasCard(c *ui.Context, docID string, mail api.MailCanvasState, busy bool, cb MailCanvasCallbacks) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)

	statusTone := ToneInfo
	switch strings.ToLower(mail.Status) {
	case "sent":
		statusTone = ToneSuccess
	case "declined", "failed":
		statusTone = ToneDanger
	case "sending":
		statusTone = ToneWarning
	}

	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(18).Clip().
		Padding(16, 16).Gap(11).Role(ui.RoleGroup).
		Label(i18n.Tf("mail.title", map[string]any{"subject": mail.Subject}))
	ApplyCardElevation(card, t)

	return card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("mail.draft_fallback")).FontSize(12).FontWeight(600).LetterSpacing(0.15).TextColor(ex.TextSubtle)
			StatusDotPill(c, i18n.StatusLabel(mail.Status), statusTone)
		})
		ui.Column(c).FillWidth().Gap(4).Children(func() {
			ui.Text(c, mail.Subject).FontSize(16).FontWeight(600).LetterSpacing(-0.22).TextColor(t.Text)
			if mail.To != "" {
				ui.Text(c, i18n.Tf("mail.to", map[string]any{"list": mail.To})).FontSize(13).TextColor(t.TextMuted)
			}
		})
		if strings.TrimSpace(mail.Body) != "" {
			ui.Column(c).FillWidth().Padding(12, 14).Radius(14).Background(ex.MutedBg).Children(func() {
				ui.Text(c, mail.Body).FontSize(13.5).LineHeight(1.48).TextColor(t.Text)
			})
		}
		if mail.Error != nil && *mail.Error != "" {
			ErrorInline(c, *mail.Error, nil)
		}
		if mail.SourceDigest != "" {
			shortDigest := mail.SourceDigest
			if len(shortDigest) > 18 {
				shortDigest = shortDigest[:18] + "..."
			}
			ui.Text(c, i18n.Tf("mail.digest", map[string]any{"digest": shortDigest})).FontSize(11).TextColor(ex.TextSubtle)
		}

		confirmKey := docID + "\x00" + mail.SourceDigest + "\x00" + mail.Status
		if busy || !mail.CanEdit || mail.Status == "declined" || mail.Status == "sending" {
			mailCanvasSetArmed(confirmKey, false)
		}

		if mail.CanEdit && mail.Status != "declined" {
			if mailCanvasIsArmed(confirmKey) {
				confirmMsg := i18n.T("mail.send_confirm_generic")
				if strings.TrimSpace(mail.To) != "" {
					confirmMsg = i18n.Tf("mail.send_confirm_to", map[string]any{"list": mail.To})
				}
				ui.Column(c.Key("mail_send_confirm_"+docID)).FillWidth().Padding(11, 13).Radius(14).
					Background(ex.WarnTint).Border(1, t.Warning.Alpha(0.42)).Gap(8).
					Role(ui.RoleAlert).Children(func() {
					ui.Text(c, confirmMsg).FontSize(12.5).FontWeight(600).LineHeight(1.38).TextColor(t.Text)
					ui.Row(c).FillWidth().Gap(8).Children(func() {
						confirmBtn := PrimaryTouchButton(c, i18n.T("mail.confirm_send"), busy)
						confirmBtn.Grow(1).Basis(0)
						if confirmBtn.Clicked() {
							HapticSuccess()
							mailCanvasSetArmed(confirmKey, false)
							if cb.OnSend != nil {
								cb.OnSend(docID, mail)
							}
						}
						cancelBtn := SecondaryTouchButton(c, i18n.T("common.cancel"), busy)
						if cancelBtn.Clicked() {
							HapticLight()
							mailCanvasSetArmed(confirmKey, false)
						}
					})
				})
				return
			}
			sendLabel := i18n.T("mail.send")
			if mail.Status == "sent" || mail.Status == "failed" {
				sendLabel = i18n.T("mail.send_again")
			}
			if busy {
				sendLabel = i18n.T("mail.sending")
			}
			ui.Row(c).FillWidth().Gap(8).Children(func() {
				sendBtn := PrimaryTouchButton(c, sendLabel, busy)
				sendBtn.Grow(1).Basis(0)
				if sendBtn.Clicked() && cb.OnSend != nil {
					HapticWarning()
					mailCanvasSetArmed(confirmKey, true)
				}
				declineBtn := SecondaryTouchButton(c, i18n.T("mail.dont_send"), busy)
				declineBtn.Grow(1).Basis(0)
				if declineBtn.Clicked() && cb.OnDecline != nil {
					mailCanvasSetArmed(confirmKey, false)
					cb.OnDecline(docID, mail)
				}
			})
		}
	})
}
