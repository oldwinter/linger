package library

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

var (
	reAlchemySteadyClosure = regexp.MustCompile(`^\d+ finished items across \d+ recorded days\.$`)
	reAlchemySharedRooms   = regexp.MustCompile(`^\d+ meetings paired with \d+ Pocket Notes\.$`)
	reAlchemyMarginNotes   = regexp.MustCompile(`^\d+ Pocket Notes gathered over \d+ days\.$`)
	reAlchemyDefaultSub    = regexp.MustCompile(`^\d+ fragments distilled from \d+ recorded days\.$`)
)

// lifeAlchemyState holds strictly in-memory state for #05 Life Waste Alchemy.
// Matches backend `Cache-Control: no-store`: never written to SQLite cache,
// always defaults to redact=true, and wipes cleanly on host switch or Close().
type lifeAlchemyState struct {
	lastClient        *api.Client
	resetGen          uint64 // incremented only on host reset or Close; fences all async requests
	overviewGen       uint64 // incremented on each overview refresh and reset; never cancels in-flight mutations
	overview          *api.LifeAlchemyOverviewResponse
	redact            bool // true by default; reset to true on close or host change
	loading           bool
	generating        bool
	flashbackBusy     bool
	undercurrentBusy  bool
	savingTicketID    string
	errMsg            string
	ticketErrByID     map[string]string
	undercurrentErr   string
	open              bool
	sheetOpen         bool // UI-thread-only mirror for mobile.Sheet
	unredactConfirm   bool
	unredactSheetOpen bool // UI-thread-only mirror for ActionSheet
	muteConfirm       bool
	muteSheetOpen     bool // UI-thread-only mirror for ActionSheet
	muteTargetID      string
	flippedByID       map[string]bool
	draftNoteByID     map[string]*string
	draftStampByID    map[string]api.LifeTicketStampKind
	feedbackDraft     string
	scroll            ui.ScrollState
}

func (a *lifeAlchemyState) resetLocked() {
	a.resetGen++
	a.overviewGen++
	a.overview = nil
	a.redact = true
	a.loading = false
	a.generating = false
	a.flashbackBusy = false
	a.undercurrentBusy = false
	a.savingTicketID = ""
	a.errMsg = ""
	a.ticketErrByID = map[string]string{}
	a.undercurrentErr = ""
	a.open = false
	a.unredactConfirm = false
	a.muteConfirm = false
	a.muteTargetID = ""
	a.flippedByID = map[string]bool{}
	a.draftNoteByID = map[string]*string{}
	a.draftStampByID = map[string]api.LifeTicketStampKind{}
}

func (s *Screen) clearAlchemyFeedbackDraftUI() {
	s.enqueueUI(func() {
		s.alchemy.feedbackDraft = ""
	})
}

func (s *Screen) initLifeAlchemyDefaults() {
	s.alchemy.redact = true
	s.alchemy.ticketErrByID = map[string]string{}
	s.alchemy.flippedByID = map[string]bool{}
	s.alchemy.draftNoteByID = map[string]*string{}
	s.alchemy.draftStampByID = map[string]api.LifeTicketStampKind{}
}

// ResetForHostChange wipes host-scoped RAM-only Life Alchemy data and resets redaction to ON.
func (s *Screen) ResetForHostChange() {
	s.mu.Lock()
	s.alchemy.lastClient = s.clientLocked()
	s.alchemy.resetLocked()
	s.mu.Unlock()
	s.clearAlchemyFeedbackDraftUI()
	s.notify()
}

func (s *Screen) clientLocked() *api.Client {
	if s.deps.Client != nil {
		return s.deps.Client
	}
	if s.deps.Store != nil {
		return s.deps.Store.Client()
	}
	return nil
}

func (s *Screen) syncAlchemyClientChanged() {
	cl := s.client()
	s.mu.Lock()
	changed := s.alchemy.lastClient != nil && s.alchemy.lastClient != cl
	s.alchemy.lastClient = cl
	if changed {
		s.alchemy.resetLocked()
	}
	s.mu.Unlock()
	if changed {
		s.clearAlchemyFeedbackDraftUI()
	}
}

// OpenLifeAlchemy presents the full-height #05 perforated ticket wall modal sheet.
func (s *Screen) OpenLifeAlchemy() {
	s.mu.Lock()
	s.alchemy.open = true
	s.alchemy.errMsg = ""
	needLoad := s.alchemy.overview == nil && !s.alchemy.loading
	redact := s.alchemy.redact
	s.mu.Unlock()
	s.notify()
	if needLoad {
		s.refreshLifeAlchemyAsync(redact)
	}
}

// CloseLifeAlchemy closes the sheet and restores editorial redaction to ON by default.
func (s *Screen) CloseLifeAlchemy() {
	s.mu.Lock()
	wasUnredacted := !s.alchemy.redact
	s.alchemy.open = false
	s.alchemy.unredactConfirm = false
	s.alchemy.muteConfirm = false
	s.alchemy.redact = true
	if wasUnredacted {
		// Drop unmasked projection from RAM immediately when closing the sheet.
		s.alchemy.overview = nil
	}
	s.mu.Unlock()
	s.notify()
	if wasUnredacted && s.client() != nil && s.tenantID() != "" {
		s.refreshLifeAlchemyAsync(true)
	}
}

// IsLifeAlchemyOpen reports whether the ticket wall modal sheet is presented.
func (s *Screen) IsLifeAlchemyOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.alchemy.open
}

func (s *Screen) refreshLifeAlchemyAsync(redact bool) {
	cl := s.client()
	tid := s.tenantID()
	if cl == nil || tid == "" {
		return
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.alchemy.overviewGen++
	ovGen := s.alchemy.overviewGen
	resetGen := s.alchemy.resetGen
	s.alchemy.loading = true
	s.alchemy.errMsg = ""
	s.alchemy.redact = redact
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		r := redact
		ov, err := cl.GetLifeAlchemyOverview(ctx, tid, api.LifeAlchemyOverviewOptions{
			Redact: &r,
			Months: api.DefaultLifeAlchemyMonths,
		})
		s.mu.Lock()
		if s.closed || s.alchemy.resetGen != resetGen || s.alchemy.overviewGen != ovGen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.alchemy.loading = false
		if err != nil {
			s.alchemy.errMsg = api.PresentError(err)
		} else {
			cp := ov
			s.alchemy.overview = &cp
			s.alchemy.redact = ov.Redacted
		}
		s.mu.Unlock()
		s.notify()
	}()
}

func (s *Screen) generateLifeTicketAsync() {
	cl := s.client()
	tid := s.tenantID()
	if cl == nil || tid == "" {
		return
	}
	s.mu.Lock()
	if s.closed || s.alchemy.generating {
		s.mu.Unlock()
		return
	}
	redact := s.alchemy.redact
	resetGen := s.alchemy.resetGen
	s.alchemy.generating = true
	s.alchemy.errMsg = ""
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		r := redact
		ticket, err := cl.GenerateLifeAlchemyTicket(ctx, tid, api.GenerateLifeTicketRequest{Redact: &r})
		s.mu.Lock()
		if s.closed || s.alchemy.resetGen != resetGen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.alchemy.generating = false
		if err != nil {
			s.alchemy.errMsg = api.PresentError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		// Refresh using current redaction state so closing an unredacted sheet during
		// generation never re-fetches unredacted fragments back into RAM.
		nextRedact := s.alchemy.redact
		s.mu.Unlock()
		if s.deps.ShowToast != nil {
			s.deps.ShowToast(i18n.Tf("alchemy.toast_generated", map[string]any{"month": ticket.MonthKey}))
		}
		s.refreshLifeAlchemyAsync(nextRedact)
	}()
}

func (s *Screen) saveTicketBackAsync(ticketID string, note string, stamp api.LifeTicketStampKind) {
	cl := s.client()
	tid := s.tenantID()
	if cl == nil || tid == "" || strings.TrimSpace(ticketID) == "" {
		return
	}
	if utf8.RuneCountInString(note) > api.MaxLifeAlchemyNoteRunes {
		s.mu.Lock()
		if s.alchemy.ticketErrByID == nil {
			s.alchemy.ticketErrByID = map[string]string{}
		}
		s.alchemy.ticketErrByID[ticketID] = i18n.Tf("alchemy.err_note_too_long", map[string]any{"max": api.MaxLifeAlchemyNoteRunes})
		s.mu.Unlock()
		s.notify()
		return
	}

	s.mu.Lock()
	if s.closed || s.alchemy.savingTicketID != "" {
		s.mu.Unlock()
		return
	}
	redact := s.alchemy.redact
	resetGen := s.alchemy.resetGen
	s.alchemy.savingTicketID = ticketID
	if s.alchemy.ticketErrByID == nil {
		s.alchemy.ticketErrByID = map[string]string{}
	}
	delete(s.alchemy.ticketErrByID, ticketID)
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		trimmed := strings.TrimSpace(note)
		normStamp := api.NormalizeLifeTicketStampKind(stamp)
		r := redact
		updated, err := cl.UpdateLifeAlchemyTicket(ctx, tid, ticketID, api.UpdateLifeTicketRequest{
			FlippedNote: &trimmed,
			StampKind:   &normStamp,
			Redact:      &r,
		})
		s.mu.Lock()
		if s.closed || s.alchemy.resetGen != resetGen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.alchemy.savingTicketID = ""
		if err != nil {
			s.alchemy.ticketErrByID[ticketID] = presentLifeAlchemyError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		// Never write an unredacted ticket back into RAM if redaction has since been re-enabled.
		if s.alchemy.overview != nil && (redact || !s.alchemy.redact) {
			cp := *s.alchemy.overview
			cp.Tickets = append([]api.LifeTicket(nil), cp.Tickets...)
			for i := range cp.Tickets {
				if cp.Tickets[i].ID == updated.ID {
					cp.Tickets[i] = updated
					break
				}
			}
			s.alchemy.overview = &cp
		}
		if dp := s.alchemy.draftNoteByID[ticketID]; dp != nil {
			*dp = updated.FlippedNote
		}
		if s.alchemy.draftStampByID == nil {
			s.alchemy.draftStampByID = map[string]api.LifeTicketStampKind{}
		}
		s.alchemy.draftStampByID[ticketID] = api.NormalizeLifeTicketStampKind(updated.StampKind)
		s.alchemy.flippedByID[ticketID] = false
		s.mu.Unlock()
		if s.deps.ShowToast != nil {
			s.deps.ShowToast(i18n.T("alchemy.toast_saved"))
		}
		s.notify()
	}()
}

func (s *Screen) triggerFlashbackActionAsync(fb api.LifeSlowFlashback, action api.LifeFlashbackActionKind) {
	cl := s.client()
	tid := s.tenantID()
	if cl == nil || tid == "" || strings.TrimSpace(fb.SourceRef) == "" {
		return
	}
	s.mu.Lock()
	if s.closed || s.alchemy.flashbackBusy {
		s.mu.Unlock()
		return
	}
	resetGen := s.alchemy.resetGen
	refDay := ""
	if s.alchemy.overview != nil {
		refDay = s.alchemy.overview.ReferenceDay
	}
	s.alchemy.flashbackBusy = true
	s.alchemy.errMsg = ""
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		req := api.LifeFlashbackActionRequest{
			SourceRef: fb.SourceRef,
			Action:    action,
		}
		if api.IsValidLifeDayKey(refDay) {
			d := refDay
			req.FlashbackDate = &d
		}
		if action == api.LifeFlashbackActionSaveNote {
			excerpt := truncateAlchemyRunes(strings.TrimSpace(fb.Excerpt), api.MaxLifeAlchemyNoteRunes)
			if excerpt != "" {
				req.NoteExcerpt = &excerpt
			}
		}
		resp, err := cl.RecordLifeAlchemyFlashbackAction(ctx, tid, req)
		s.mu.Lock()
		if s.closed || s.alchemy.resetGen != resetGen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.alchemy.flashbackBusy = false
		if err != nil {
			s.alchemy.errMsg = presentLifeAlchemyError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		if action == api.LifeFlashbackActionSkip && s.alchemy.overview != nil {
			cp := *s.alchemy.overview
			cp.SlowFlashback = nil
			s.alchemy.overview = &cp
		}
		s.mu.Unlock()
		if s.deps.ShowToast != nil {
			if action == api.LifeFlashbackActionSaveNote && resp.SavedToPocket {
				s.deps.ShowToast(i18n.T("alchemy.flashback_saved_toast"))
			} else {
				s.deps.ShowToast(i18n.T("alchemy.flashback_skipped_toast"))
			}
		}
		s.notify()
	}()
}

func (s *Screen) triggerUndercurrentActionAsync(expID string, action api.LifeUndercurrentActionKind, feedbackNote string) {
	cl := s.client()
	tid := s.tenantID()
	if cl == nil || tid == "" || strings.TrimSpace(expID) == "" {
		return
	}
	if utf8.RuneCountInString(feedbackNote) > api.MaxLifeAlchemyNoteRunes {
		s.mu.Lock()
		s.alchemy.undercurrentErr = i18n.Tf("alchemy.err_note_too_long", map[string]any{"max": api.MaxLifeAlchemyNoteRunes})
		s.mu.Unlock()
		s.notify()
		return
	}

	s.mu.Lock()
	if s.closed || s.alchemy.undercurrentBusy {
		s.mu.Unlock()
		return
	}
	resetGen := s.alchemy.resetGen
	s.alchemy.undercurrentBusy = true
	s.alchemy.undercurrentErr = ""
	s.mu.Unlock()
	s.notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		req := api.LifeUndercurrentActionRequest{Action: action}
		if trimmed := strings.TrimSpace(feedbackNote); trimmed != "" {
			req.FeedbackNote = &trimmed
		}
		updated, err := cl.ApplyLifeAlchemyUndercurrentAction(ctx, tid, expID, req)
		s.mu.Lock()
		if s.closed || s.alchemy.resetGen != resetGen || s.clientLocked() != cl {
			s.mu.Unlock()
			return
		}
		s.alchemy.undercurrentBusy = false
		if err != nil {
			s.alchemy.undercurrentErr = presentLifeAlchemyError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		if s.alchemy.overview != nil {
			ovCopy := *s.alchemy.overview
			expCopy := updated
			ovCopy.Undercurrent.Status = updated.Status
			ovCopy.Undercurrent.EvidenceDays = updated.EvidenceDays
			ovCopy.Undercurrent.Experiment = &expCopy
			s.alchemy.overview = &ovCopy
		}
		s.mu.Unlock()
		s.clearAlchemyFeedbackDraftUI()
		if s.deps.ShowToast != nil {
			switch action {
			case api.LifeUndercurrentActionTry:
				s.deps.ShowToast(i18n.T("alchemy.uc_toast_trying"))
			case api.LifeUndercurrentActionMute:
				s.deps.ShowToast(i18n.T("alchemy.uc_toast_muted"))
			default:
				s.deps.ShowToast(i18n.T("alchemy.uc_toast_dismissed"))
			}
		}
		s.notify()
	}()
}

// viewLifeAlchemyMemoryCard renders one quiet archival Slow Flashback / Ticket Wall
// entry card at the top of Tab 4 Library -> Memory. Zero streaks, zero noise.
func (s *Screen) viewLifeAlchemyMemoryCard(c *ui.Context) {
	t := c.Theme()
	pal := theme.Alchemy(t)

	s.mu.Lock()
	ov := s.alchemy.overview
	fbBusy := s.alchemy.flashbackBusy
	s.mu.Unlock()

	card := ui.Column(c.Key("alchemy_mem_card")).FillWidth().
		Background(pal.FlashbackBg).Radius(16).
		Border(1, pal.FlashbackBdr).
		Padding(13, 15).Gap(9)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).Grow(1).Basis(0).AlignItems(ui.Center).Gap(6).Children(func() {
				stamp := api.LifeTicketStampPaper
				if ov != nil && len(ov.Tickets) > 0 {
					stamp = ov.Tickets[0].StampKind
				}
				drawAlchemyStampEmblem(c, pal, stamp, 24)
				ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
					label := i18n.T("alchemy.entry_title")
					if ov != nil && ov.SlowFlashback != nil {
						label = i18n.T("alchemy.flashback_kicker")
					}
					ui.Text(c, label).FontSize(13.5).FontWeight(600).TextColor(pal.Ink).MaxLines(1)
					if ov != nil && ov.SlowFlashback != nil {
						meta := fmt.Sprintf("%s · %s", flashbackDistanceLabel(ov.SlowFlashback.DistanceKind), ov.SlowFlashback.SourceDate)
						ui.Text(c, meta).FontSize(11).TextColor(pal.InkMuted).MaxLines(1)
					} else if ov != nil {
						ui.Text(c, i18n.Tf("alchemy.entry_subtitle", map[string]any{"count": len(ov.Tickets)})).
							FontSize(11.5).TextColor(pal.InkMuted).MaxLines(1)
					} else {
						ui.Text(c, i18n.T("alchemy.sheet_subtitle")).
							FontSize(11.5).TextColor(pal.InkMuted).MaxLines(1)
					}
				})
			})
			openBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 12).Radius(22).
				Background(pal.PillBg).Border(1, pal.PaperEdge).
				AlignItems(ui.Center).Gap(5).Shrink(0).
				Role(ui.RoleButton).Label(i18n.T("alchemy.open_wall_btn"))
			if openBtn.Pressed() {
				openBtn.Background(t.SurfacePressed)
			}
			openBtn.Children(func() {
				ui.Text(c, i18n.T("alchemy.open_wall_btn")).FontSize(12).FontWeight(600).TextColor(pal.PillText)
				theme.IconBox(c, 12, pal.PillText, theme.IconChevronRight)
			})
			if openBtn.Clicked() {
				s.OpenLifeAlchemy()
			}
		})

		if ov != nil && ov.SlowFlashback != nil {
			fb := ov.SlowFlashback
			ui.Text(c, "“"+strings.TrimSpace(fb.Excerpt)+"”").
				FontSize(13.5).LineHeight(1.42).TextColor(pal.Ink).MaxLines(3)
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Wrap().Gap(8).Children(func() {
				ui.Row(c).AlignItems(ui.Center).Gap(6).Children(func() {
					alchemyPill(c, pal, lifeSourceKindLabel(fb.SourceKind))
					if fb.Redacted {
						alchemyPill(c, pal, i18n.T("alchemy.redacted_badge"))
					}
				})
				ui.Row(c).AlignItems(ui.Center).Wrap().Gap(8).Children(func() {
					saveBtn := alchemyActionButton(c, pal, i18n.T("alchemy.flashback_save_btn"), theme.IconPlus, false, fbBusy)
					if saveBtn.Clicked() {
						s.triggerFlashbackActionAsync(*fb, api.LifeFlashbackActionSaveNote)
					}
					skipBtn := alchemyActionButton(c, pal, i18n.T("alchemy.flashback_skip_btn"), nil, false, fbBusy)
					if skipBtn.Clicked() {
						s.triggerFlashbackActionAsync(*fb, api.LifeFlashbackActionSkip)
					}
				})
			})
		}
	})
}

func (s *Screen) viewLifeAlchemySheet(c *ui.Context) {
	s.syncAlchemyClientChanged()
	s.mu.Lock()
	wantOpen := s.alchemy.open
	s.mu.Unlock()
	s.alchemy.sheetOpen = wantOpen
	mobile.Sheet(c, &s.alchemy.sheetOpen, mobile.SheetOptions{
		Detents: []float32{0.88, 0.98},
		Label:   i18n.T("alchemy.sheet_title"),
	}, func() {
		s.ViewLifeAlchemyContent(c, true)
	})
	if wantOpen && !s.alchemy.sheetOpen {
		s.CloseLifeAlchemy()
	}

	// Explicit two-step ActionSheet confirmation before showing unredacted names/domains/amounts.
	s.mu.Lock()
	wantUnredact := s.alchemy.unredactConfirm
	s.mu.Unlock()
	s.alchemy.unredactSheetOpen = wantUnredact
	components.ActionSheet(c, &s.alchemy.unredactSheetOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("alchemy.unredact_confirm_title"),
		Message: i18n.T("alchemy.unredact_confirm_msg"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label: i18n.T("alchemy.unredact_confirm_action"),
		OnTap: func() {
			s.mu.Lock()
			s.alchemy.unredactConfirm = false
			s.mu.Unlock()
			s.refreshLifeAlchemyAsync(false)
		},
	})
	if wantUnredact && !s.alchemy.unredactSheetOpen {
		s.mu.Lock()
		s.alchemy.unredactConfirm = false
		s.mu.Unlock()
	}

	// Calm confirmation ActionSheet before muting an undercurrent pattern.
	s.mu.Lock()
	wantMute := s.alchemy.muteConfirm
	muteTarget := s.alchemy.muteTargetID
	s.mu.Unlock()
	s.alchemy.muteSheetOpen = wantMute
	components.ActionSheet(c, &s.alchemy.muteSheetOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("alchemy.uc_mute_confirm_title"),
		Message: i18n.T("alchemy.uc_mute_confirm_msg"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("alchemy.uc_mute_confirm_action"),
		Destructive: true,
		OnTap: func() {
			s.mu.Lock()
			s.alchemy.muteConfirm = false
			note := s.alchemy.feedbackDraft
			s.mu.Unlock()
			s.triggerUndercurrentActionAsync(muteTarget, api.LifeUndercurrentActionMute, note)
		},
	})
	if wantMute && !s.alchemy.muteSheetOpen {
		s.mu.Lock()
		s.alchemy.muteConfirm = false
		s.mu.Unlock()
	}
}

// ViewLifeAlchemyContent renders the archival Life Alchemy perforated ticket wall
// (shared by the modal sheet and headless visual preview / golden tests).
func (s *Screen) ViewLifeAlchemyContent(c *ui.Context, showClose bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	pal := theme.Alchemy(t)
	m := layout.Of(c)

	s.mu.Lock()
	ov := s.alchemy.overview
	redact := s.alchemy.redact
	loading := s.alchemy.loading
	generating := s.alchemy.generating
	fbBusy := s.alchemy.flashbackBusy
	ucBusy := s.alchemy.undercurrentBusy
	savingID := s.alchemy.savingTicketID
	errMsg := s.alchemy.errMsg
	ucErr := s.alchemy.undercurrentErr
	s.mu.Unlock()

	ui.Column(c).Fill().Background(pal.Backdrop).Children(func() {
		// Archival header bar
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(10, 16, 10, 16).Gap(8).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("alchemy.sheet_title")).FontSize(19).Bold().LetterSpacing(-0.25).TextColor(pal.Ink).MaxLines(1)
						sub := i18n.T("alchemy.sheet_subtitle")
						if ov != nil && ov.ReferenceDay != "" {
							sub = i18n.Tf("alchemy.sheet_subtitle_day", map[string]any{
								"day":   ov.ReferenceDay,
								"count": len(ov.Tickets),
							})
						}
						ui.Text(c, sub).FontSize(12).TextColor(pal.InkMuted).MaxLines(1)
					})
					ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
						refBtn := ui.Row(c).Size(theme.TouchTarget, theme.TouchTarget).Radius(12).
							Background(pal.Paper).Border(1, pal.PaperEdge).
							AlignItems(ui.Center).Justify(ui.Center).
							Role(ui.RoleButton).Label(i18n.T("common.refresh")).
							Disabled(loading)
						if refBtn.Pressed() {
							refBtn.Background(t.SurfacePressed)
						}
						refBtn.Children(func() {
							theme.IconBox(c, 16, pal.Ink, theme.IconRefresh)
						})
						if refBtn.Clicked() {
							s.refreshLifeAlchemyAsync(redact)
						}
						if showClose {
							closeBtn := ui.Row(c).Size(theme.TouchTarget, theme.TouchTarget).Radius(12).
								Background(pal.Paper).Border(1, pal.PaperEdge).
								AlignItems(ui.Center).Justify(ui.Center).
								Role(ui.RoleButton).Label(i18n.T("common.close"))
							if closeBtn.Pressed() {
								closeBtn.Background(t.SurfacePressed)
							}
							closeBtn.Children(func() {
								theme.IconBox(c, 16, pal.Ink, theme.IconClose)
							})
							if closeBtn.Clicked() {
								s.alchemy.sheetOpen = false
								s.CloseLifeAlchemy()
							}
						}
					})
				})

				// Action strip: Generate This Month + Default-ON Redaction toggle pill
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Wrap().Gap(8).Children(func() {
					genLabel := i18n.T("alchemy.generate_btn")
					if generating {
						genLabel = i18n.T("alchemy.generating_btn")
					}
					genBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 14).Radius(22).
						Background(pal.Ink).AlignItems(ui.Center).Gap(6).
						Role(ui.RoleButton).Label(genLabel).Disabled(generating || loading)
					genBtn.Children(func() {
						theme.IconBox(c, 14, pal.Paper, theme.IconSparkle)
						ui.Text(c, genLabel).FontSize(12.5).FontWeight(600).TextColor(pal.Paper)
					})
					if genBtn.Clicked() {
						s.generateLifeTicketAsync()
					}

					maskLabel := i18n.T("alchemy.redacted_on_btn")
					maskBg := pal.Paper
					maskBdr := pal.PaperEdge
					maskFg := pal.Ink
					if !redact {
						maskLabel = i18n.T("alchemy.redacted_off_btn")
						maskBg = ex.WarnTint
						maskBdr = t.Warning
						maskFg = t.Warning
					}
					maskBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 13).Radius(22).
						Background(maskBg).Border(1, maskBdr).
						AlignItems(ui.Center).Gap(5).
						Role(ui.RoleButton).Label(maskLabel).Disabled(loading)
					maskBtn.Children(func() {
						theme.IconBox(c, 13, maskFg, theme.IconShield)
						ui.Text(c, maskLabel).FontSize(12).FontWeight(600).TextColor(maskFg)
					})
					if maskBtn.Clicked() {
						if redact {
							s.mu.Lock()
							s.alchemy.unredactConfirm = true
							s.mu.Unlock()
							s.notify()
						} else {
							s.refreshLifeAlchemyAsync(true)
						}
					}
				})
			})
		})

		ui.Box(c).FillWidth().Height(1).Background(pal.Rule.Alpha(0.65))

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&s.alchemy.scroll).Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(14, 16, 32, 16).Gap(16).Children(func() {
					if errMsg != "" {
						components.StatusBanner(c, components.ToneDanger, errMsg, "", nil)
					}

					if ov == nil {
						if loading {
							ui.Column(c).FillWidth().Padding(32, 16).AlignItems(ui.Center).Gap(8).Children(func() {
								ui.Text(c, i18n.T("alchemy.loading")).FontSize(13.5).TextColor(pal.InkMuted)
							})
						} else {
							components.EmptyState(c, theme.IconLibrary, i18n.T("alchemy.empty_title"),
								i18n.T("alchemy.empty_body"), i18n.T("alchemy.generate_btn"), func() {
									s.generateLifeTicketAsync()
								})
						}
						return
					}

					// 1. Sample preview notice when the user has not generated a real stub yet.
					if ov.SamplePreview {
						ui.Row(c).FillWidth().Padding(10, 12).Radius(12).
							Background(pal.PaperAlt).Border(1, pal.PaperEdge).
							AlignItems(ui.Center).Gap(8).Children(func() {
							theme.IconBox(c, 14, pal.InkMuted, theme.IconInfo)
							ui.Text(c, i18n.T("alchemy.sample_banner")).FontSize(12).TextColor(pal.InkMuted).Grow(1).Basis(0)
						})
					}

					// 2. Today's single quiet cross-time slow flashback card.
					if fb := ov.SlowFlashback; fb != nil {
						s.viewSlowFlashbackSection(c, pal, *fb, fbBusy)
					}

					// 3. Monthly perforated ticket stub wall (1 col on phones, 2 cols on foldables).
					if len(ov.Tickets) > 0 {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
							ui.Text(c, i18n.T("alchemy.section_tickets")).FontSize(12).FontWeight(600).
								LetterSpacing(0.6).TextColor(pal.InkMuted)
							ui.Text(c, i18n.Tf("alchemy.ticket_count_meta", map[string]any{"count": len(ov.Tickets)})).
								FontSize(11.5).TextColor(pal.InkSubtle)
						})
						layout.TwoColumnCards(c, m.GridColumns, 14, len(ov.Tickets), func(i int) {
							s.viewTicketStubCard(c, pal, ov.Tickets[i], savingID == ov.Tickets[i].ID)
						})
					}

					// 4. Quiet single 14-day undercurrent observation card.
					s.viewUndercurrentSection(c, pal, ov.Undercurrent, ucBusy, ucErr)

					// Privacy & human-only source footnote.
					ui.Text(c, i18n.T("alchemy.privacy_footnote")).
						FontSize(11).LineHeight(1.38).TextColor(pal.InkSubtle)
				})
			})
		})
	})
}

func (s *Screen) viewSlowFlashbackSection(c *ui.Context, pal theme.AlchemyPalette, fb api.LifeSlowFlashback, busy bool) {
	ui.Column(c.Key("alchemy_fb")).FillWidth().
		Background(pal.FlashbackBg).Radius(16).
		Border(1, pal.FlashbackBdr).
		Padding(14, 16).Gap(10).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Gap(6).Children(func() {
				ui.Box(c).Size(6, 6).Radius(3).Background(pal.StampLantern)
				ui.Text(c, i18n.T("alchemy.flashback_kicker")).FontSize(12).FontWeight(600).TextColor(pal.Ink)
			})
			alchemyPill(c, pal, fmt.Sprintf("%s · %s", flashbackDistanceLabel(fb.DistanceKind), fb.SourceDate))
		})
		if title := strings.TrimSpace(fb.Title); title != "" {
			ui.Text(c, title).FontSize(14).FontWeight(600).TextColor(pal.Ink).MaxLines(1)
		}
		ui.Text(c, "“"+strings.TrimSpace(fb.Excerpt)+"”").
			FontSize(14).LineHeight(1.48).TextColor(pal.Ink)
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Wrap().Gap(8).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Wrap().Gap(5).Children(func() {
				alchemyPill(c, pal, lifeSourceKindLabel(fb.SourceKind))
				if fb.Redacted && fb.RedactionCount > 0 {
					alchemyPill(c, pal, i18n.Tf("alchemy.masked_count", map[string]any{"count": fb.RedactionCount}))
				}
			})
			ui.Row(c).AlignItems(ui.Center).Wrap().Gap(8).Children(func() {
				saveBtn := alchemyActionButton(c, pal, i18n.T("alchemy.flashback_save_btn"), theme.IconPlus, false, busy)
				if saveBtn.Clicked() {
					s.triggerFlashbackActionAsync(fb, api.LifeFlashbackActionSaveNote)
				}
				skipBtn := alchemyActionButton(c, pal, i18n.T("alchemy.flashback_skip_btn"), nil, false, busy)
				if skipBtn.Clicked() {
					s.triggerFlashbackActionAsync(fb, api.LifeFlashbackActionSkip)
				}
			})
		})
	})
}

func (s *Screen) viewTicketStubCard(c *ui.Context, pal theme.AlchemyPalette, ticket api.LifeTicket, saving bool) {
	t := c.Theme()
	s.mu.Lock()
	flipped := s.alchemy.flippedByID[ticket.ID]
	ticketErr := s.alchemy.ticketErrByID[ticket.ID]
	draftPtr := s.alchemy.draftNoteByID[ticket.ID]
	if draftPtr == nil {
		cp := ticket.FlippedNote
		draftPtr = &cp
		if s.alchemy.draftNoteByID == nil {
			s.alchemy.draftNoteByID = map[string]*string{}
		}
		s.alchemy.draftNoteByID[ticket.ID] = draftPtr
	}
	draftStamp, hasStamp := s.alchemy.draftStampByID[ticket.ID]
	if !hasStamp {
		draftStamp = api.NormalizeLifeTicketStampKind(ticket.StampKind)
		if s.alchemy.draftStampByID == nil {
			s.alchemy.draftStampByID = map[string]api.LifeTicketStampKind{}
		}
		s.alchemy.draftStampByID[ticket.ID] = draftStamp
	}
	s.mu.Unlock()

	stampKind := api.NormalizeLifeTicketStampKind(ticket.StampKind)
	if flipped {
		stampKind = draftStamp
	}

	ui.Column(c.Key("ticket_" + ticket.ID)).FillWidth().Gap(0).Children(func() {
		// Top scalloped receipt perforation edge
		drawTicketPerforation(c, pal, true)

		// Main archival rag-paper card body with seamless side hairlines joining the perforations.
		ui.Row(c).FillWidth().AlignItems(ui.Stretch).Background(pal.Paper).Children(func() {
			ui.Box(c).Width(1).Background(pal.PaperEdge).Shrink(0)
			body := ui.Column(c).Grow(1).Basis(0).Background(pal.Paper).Padding(0)
			body.Children(func() {
				if !flipped {
					// FRONT FACE: header + postmark stamp
					ui.Column(c).FillWidth().Padding(14, 16, 10, 16).Gap(8).Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Start).Justify(ui.SpaceBetween).Gap(10).Children(func() {
							ui.Column(c).Grow(1).Basis(0).Gap(4).Children(func() {
								ui.Text(c, fmt.Sprintf("%s · %s", ticket.SerialNo, ticket.MonthKey)).
									FontSize(10.5).FontWeight(600).LetterSpacing(0.6).TextColor(pal.InkSubtle).MaxLines(1)
								ui.Text(c, localizeTicketTitle(ticket)).
									FontSize(16.5).Bold().LetterSpacing(-0.2).TextColor(pal.Ink).MaxLines(2)
								ui.Text(c, localizeTicketSubtitle(ticket)).
									FontSize(12.5).LineHeight(1.36).TextColor(pal.InkMuted).MaxLines(2)
							})
							drawAlchemyStampEmblem(c, pal, stampKind, 52)
						})
						ui.Row(c).FillWidth().Wrap().Gap(5).Children(func() {
							if ticket.IsSample {
								alchemyPill(c, pal, i18n.T("alchemy.sample_badge"))
							}
							if ticket.Redacted {
								alchemyPill(c, pal, i18n.T("alchemy.redacted_badge"))
							} else {
								alchemyPill(c, pal, i18n.T("alchemy.unmasked_badge"))
							}
							if ticket.RedactionCount > 0 {
								alchemyPill(c, pal, i18n.Tf("alchemy.masked_count", map[string]any{"count": ticket.RedactionCount}))
							}
							alchemyPill(c, pal, stampKindLabel(stampKind))
						})
					})

					// Classic perforated dashed tear line + semicircular side notches
					drawTicketTearLine(c, pal)

					// 4-column tabular archival statistics
					finished := ticket.StatsJSON.TasksResolved + ticket.StatsJSON.TrackingDone
					ui.Column(c).FillWidth().Padding(6, 16, 12, 16).Gap(12).Children(func() {
						ui.Row(c).FillWidth().Gap(6).Children(func() {
							alchemyStatCell(c, pal, i18n.T("alchemy.stat_days"), fmt.Sprintf("%d", ticket.StatsJSON.ActiveDays))
							alchemyStatCell(c, pal, i18n.T("alchemy.stat_finished"), fmt.Sprintf("%d", finished))
							alchemyStatCell(c, pal, i18n.T("alchemy.stat_notes"), fmt.Sprintf("%d", ticket.StatsJSON.PocketNotes))
							alchemyStatCell(c, pal, i18n.T("alchemy.stat_meetings"), fmt.Sprintf("%d", ticket.StatsJSON.Meetings))
						})

						// Selected scrubbed highlights
						ui.Column(c).FillWidth().Gap(6).Children(func() {
							ui.Text(c, i18n.T("alchemy.highlights_label")).FontSize(10.5).FontWeight(600).
								LetterSpacing(0.55).TextColor(pal.InkSubtle)
							if len(ticket.Highlights) == 0 {
								ui.Text(c, i18n.T("alchemy.empty_highlights")).FontSize(12.5).TextColor(pal.InkMuted)
							} else {
								limit := min(len(ticket.Highlights), 4)
								for hi := 0; hi < limit; hi++ {
									hl := ticket.Highlights[hi]
									ui.Column(c.Key(fmt.Sprintf("hl_%s_%d", ticket.ID, hi))).FillWidth().
										Padding(7, 10).Radius(9).Background(pal.PaperAlt).Gap(2).Children(func() {
										ui.Text(c, hl.Text).FontSize(12.5).LineHeight(1.38).TextColor(pal.Ink)
										ui.Text(c, fmt.Sprintf("%s · %s", lifeSourceKindLabel(hl.SourceKind), hl.SourceDate)).
											FontSize(10.5).TextColor(pal.InkSubtle).MaxLines(1)
									})
								}
							}
						})

						// Saved back-of-stub reflection quote preview
						if note := strings.TrimSpace(ticket.FlippedNote); note != "" {
							ui.Column(c).FillWidth().Padding(8, 10).Radius(9).
								Border(1, pal.Rule).Gap(2).Children(func() {
								ui.Text(c, i18n.T("alchemy.reflection_label")).FontSize(10).FontWeight(600).
									LetterSpacing(0.5).TextColor(pal.InkSubtle)
								ui.Text(c, note).FontSize(12.5).LineHeight(1.36).TextColor(pal.Ink)
							})
						}

						// Front footer row
						ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
							genDay := ticket.GeneratedAt
							if len(genDay) >= 10 {
								genDay = genDay[:10]
							}
							ui.Text(c, i18n.Tf("alchemy.printed_on", map[string]any{"date": genDay})).
								FontSize(10.5).TextColor(pal.InkSubtle).MaxLines(1)
							flipBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 12).Radius(22).
								Background(pal.PillBg).Border(1, pal.PaperEdge).
								AlignItems(ui.Center).Gap(5).
								Role(ui.RoleButton).Label(i18n.T("alchemy.flip_to_back_btn"))
							if flipBtn.Pressed() {
								flipBtn.Background(t.SurfacePressed)
							}
							flipBtn.Children(func() {
								theme.IconBox(c, 13, pal.PillText, theme.IconRefresh)
								ui.Text(c, i18n.T("alchemy.flip_to_back_btn")).FontSize(11.5).FontWeight(600).TextColor(pal.PillText)
							})
							if flipBtn.Clicked() {
								s.mu.Lock()
								delete(s.alchemy.ticketErrByID, ticket.ID)
								s.alchemy.flippedByID[ticket.ID] = true
								s.mu.Unlock()
								s.notify()
							}
						})
					})
				} else {
					// BACK FACE: 6-stamp woodcut picker + 280-rune reflection + opaque source refs
					ui.Column(c).FillWidth().Padding(14, 16, 14, 16).Gap(11).Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
							ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
								ui.Text(c, i18n.T("alchemy.back_title")).FontSize(14.5).FontWeight(600).TextColor(pal.Ink)
								ui.Text(c, fmt.Sprintf("%s · %s", ticket.SerialNo, ticket.MonthKey)).
									FontSize(11).TextColor(pal.InkSubtle)
							})
							frontBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 12).Radius(22).
								Background(pal.PillBg).Border(1, pal.PaperEdge).
								AlignItems(ui.Center).
								Role(ui.RoleButton).Label(i18n.T("alchemy.flip_to_front_btn"))
							frontBtn.Children(func() {
								ui.Text(c, i18n.T("alchemy.flip_to_front_btn")).FontSize(11.5).FontWeight(600).TextColor(pal.PillText)
							})
							if frontBtn.Clicked() {
								s.mu.Lock()
								s.alchemy.flippedByID[ticket.ID] = false
								s.mu.Unlock()
								s.notify()
							}
						})

						if ticketErr != "" {
							components.StatusBanner(c, components.ToneDanger, ticketErr, "", nil)
						}

						// Stamp emblem selector (balanced 3x2 grid of woodcut stamps, >=44pt touch targets)
						ui.Column(c).FillWidth().Gap(6).Children(func() {
							ui.Text(c, i18n.T("alchemy.stamp_picker_label")).FontSize(11).FontWeight(600).TextColor(pal.InkMuted)
							for rowStart := 0; rowStart < len(api.AllLifeTicketStampKinds); rowStart += 3 {
								rowEnd := rowStart + 3
								if rowEnd > len(api.AllLifeTicketStampKinds) {
									rowEnd = len(api.AllLifeTicketStampKinds)
								}
								ui.Row(c).FillWidth().Gap(8).Children(func() {
									for _, sk := range api.AllLifeTicketStampKinds[rowStart:rowEnd] {
										active := sk == draftStamp
										bg := pal.PaperAlt
										bdr := pal.PaperEdge
										if active {
											bg = pal.PillBg
											bdr = pal.StampColor(string(sk))
										}
										tile := ui.Column(c.Key(fmt.Sprintf("st_%s_%s", ticket.ID, sk))).
											Grow(1).Basis(0).MinHeight(theme.TouchTarget).Padding(7, 6).Radius(10).
											Background(bg).Border(1.2, bdr).
											AlignItems(ui.Center).Justify(ui.Center).Gap(3).
											Role(ui.RoleButton).Label(stampKindLabel(sk)).
											Disabled(ticket.IsSample || saving)
										tile.Children(func() {
											drawAlchemyStampEmblem(c, pal, sk, 28)
											ui.Text(c, stampKindLabel(sk)).FontSize(10.5).FontWeight(500).TextColor(pal.Ink).MaxLines(1)
										})
										if tile.Clicked() && !ticket.IsSample {
											chosen := sk
											s.mu.Lock()
											s.alchemy.draftStampByID[ticket.ID] = chosen
											s.mu.Unlock()
											s.notify()
										}
									}
								})
							}
						})

						// Reflection note input (280 runes max)
						ui.Column(c).FillWidth().Gap(4).Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
								ui.Text(c, i18n.T("alchemy.reflection_label")).FontSize(11).FontWeight(600).TextColor(pal.InkMuted)
								cnt := utf8.RuneCountInString(*draftPtr)
								cntColor := pal.InkSubtle
								if cnt > api.MaxLifeAlchemyNoteRunes {
									cntColor = t.Danger
								}
								ui.Text(c, fmt.Sprintf("%d/%d", cnt, api.MaxLifeAlchemyNoteRunes)).FontSize(10.5).TextColor(cntColor)
							})
							ui.TextArea(c.Key("alch_note_"+ticket.ID), draftPtr).FillWidth().MinHeight(84).Radius(10).
								Placeholder(i18n.T("alchemy.reflection_placeholder")).
								Label(i18n.T("alchemy.reflection_label")).
								Disabled(ticket.IsSample || saving)
						})

						if ticket.IsSample {
							ui.Text(c, i18n.T("alchemy.sample_readonly_hint")).FontSize(11.5).TextColor(pal.InkSubtle)
						} else {
							saveLabel := i18n.T("alchemy.save_back_btn")
							if saving {
								saveLabel = i18n.T("common.saving")
							}
							saveBtn := ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).Radius(12).
								Background(pal.Ink).AlignItems(ui.Center).Justify(ui.Center).
								Role(ui.RoleButton).Label(saveLabel).Disabled(saving)
							saveBtn.Children(func() {
								ui.Text(c, saveLabel).FontSize(13.5).FontWeight(600).TextColor(pal.Paper)
							})
							if saveBtn.Clicked() {
								s.saveTicketBackAsync(ticket.ID, *draftPtr, draftStamp)
							}
						}

						// Opaque source provenance chips (never local filesystem paths)
						if len(ticket.SourceRefs) > 0 {
							ui.Column(c).FillWidth().Gap(4).Children(func() {
								ui.Text(c, i18n.T("alchemy.sources_label")).FontSize(10.5).FontWeight(600).TextColor(pal.InkSubtle)
								ui.Row(c).FillWidth().Wrap().Gap(5).Children(func() {
									limit := min(len(ticket.SourceRefs), 6)
									for ri := 0; ri < limit; ri++ {
										sr := ticket.SourceRefs[ri]
										alchemyPill(c, pal, fmt.Sprintf("%s · %s", lifeSourceKindLabel(sr.SourceKind), sr.SourceDate))
									}
								})
							})
						}
					})
				}
			})
			ui.Box(c).Width(1).Background(pal.PaperEdge).Shrink(0)
		})

		// Bottom scalloped receipt perforation edge
		drawTicketPerforation(c, pal, false)
	})
}

func (s *Screen) viewUndercurrentSection(c *ui.Context, pal theme.AlchemyPalette, uc api.LifeUndercurrentSummary, busy bool, errMsg string) {
	reqDays := uc.RequiredDays
	if reqDays <= 0 {
		reqDays = api.LifeUndercurrentRequiredDays
	}
	evDays := uc.EvidenceDays
	if evDays < 0 {
		evDays = 0
	}

	ui.Column(c.Key("alchemy_uc")).FillWidth().
		Background(pal.PaperAlt).Radius(16).
		Border(1, pal.PaperEdge).
		Padding(14, 16).Gap(10).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("alchemy.uc_kicker")).FontSize(12).FontWeight(600).
				LetterSpacing(0.4).TextColor(pal.Ink)
			alchemyPill(c, pal, undercurrentStatusLabel(uc.Status))
		})

		if errMsg != "" {
			components.StatusBanner(c, components.ToneDanger, errMsg, "", nil)
		}

		// Collecting state (< 14 distinct active days): quiet progress bar, zero pressure.
		if uc.Status == api.LifeUndercurrentStatusCollecting || uc.Experiment == nil {
			ui.Text(c, i18n.Tf("alchemy.uc_collecting_body", map[string]any{
				"days":     evDays,
				"required": reqDays,
			})).FontSize(12.5).LineHeight(1.4).TextColor(pal.InkMuted)
			ratio := float32(evDays) / float32(reqDays)
			if ratio > 1 {
				ratio = 1
			}
			ui.Box(c).FillWidth().Height(7).Radius(3.5).Draw(func(p *ui.Painter, r ui.Rect) {
				p.Fill(r, pal.ProgressBg, 3.5)
				if ratio > 0 {
					fw := r.W * ratio
					if fw < 7 {
						fw = 7
					}
					p.Fill(ui.Rect{X: r.X, Y: r.Y, W: fw, H: r.H}, pal.ProgressFill, 3.5)
				}
			})
			ui.Text(c, i18n.Tf("alchemy.uc_days_ratio", map[string]any{
				"days":     evDays,
				"required": reqDays,
			})).FontSize(11).TextColor(pal.InkSubtle)
			return
		}

		exp := uc.Experiment
		ui.Text(c, exp.Title).FontSize(15).FontWeight(600).TextColor(pal.Ink)
		ui.Text(c, exp.Hypothesis).FontSize(13).LineHeight(1.42).TextColor(pal.InkMuted)

		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			alchemyPill(c, pal, i18n.Tf("alchemy.uc_days_ratio", map[string]any{
				"days":     exp.EvidenceDays,
				"required": exp.RequiredDays,
			}))
			if peak := strings.TrimSpace(exp.Signal.PeakLabel); peak != "" {
				alchemyPill(c, pal, peak)
			}
		})
		if exp.EvidenceSummary != "" {
			ui.Text(c, exp.EvidenceSummary).FontSize(12).TextColor(pal.InkSubtle)
		}

		if uc.Status == api.LifeUndercurrentStatusSurfaced || uc.Status == api.LifeUndercurrentStatusTrying {
			ui.TextInput(c, &s.alchemy.feedbackDraft).FillWidth().MinHeight(theme.TouchTarget).Radius(10).
				Placeholder(i18n.T("alchemy.uc_feedback_placeholder")).
				Label(i18n.T("alchemy.uc_feedback_placeholder")).
				Disabled(busy)
			ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
				if uc.Status == api.LifeUndercurrentStatusSurfaced {
					tryBtn := alchemyActionButton(c, pal, i18n.T("alchemy.uc_try_btn"), theme.IconCheck, true, busy || exp.EvidenceDays < reqDays)
					if tryBtn.Clicked() {
						s.triggerUndercurrentActionAsync(exp.ID, api.LifeUndercurrentActionTry, s.alchemy.feedbackDraft)
					}
				}
				dismissBtn := alchemyActionButton(c, pal, i18n.T("alchemy.uc_dismiss_btn"), nil, false, busy)
				if dismissBtn.Clicked() {
					s.triggerUndercurrentActionAsync(exp.ID, api.LifeUndercurrentActionDismiss, s.alchemy.feedbackDraft)
				}
				muteBtn := alchemyActionButton(c, pal, i18n.T("alchemy.uc_mute_btn"), nil, false, busy)
				if muteBtn.Clicked() {
					s.mu.Lock()
					s.alchemy.muteTargetID = exp.ID
					s.alchemy.muteConfirm = true
					s.mu.Unlock()
					s.notify()
				}
			})
		} else if note := strings.TrimSpace(exp.FeedbackNote); note != "" {
			ui.Text(c, note).FontSize(12).TextColor(pal.InkMuted)
		}
	})
}

func alchemyActionButton(c *ui.Context, pal theme.AlchemyPalette, label string, icon theme.IconFunc, primary, disabled bool) ui.Element {
	bg := pal.PillBg
	fg := pal.Ink
	bdr := pal.PaperEdge
	if primary {
		bg = pal.Ink
		fg = pal.Paper
		bdr = pal.Ink
	}
	btn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 13).Radius(12).
		Background(bg).Border(1, bdr).
		AlignItems(ui.Center).Justify(ui.Center).Gap(6).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if btn.Pressed() {
		btn.Background(c.Theme().SurfacePressed)
	}
	btn.Children(func() {
		if icon != nil {
			theme.IconBox(c, 13, fg, icon)
		}
		ui.Text(c, label).FontSize(12.5).FontWeight(600).TextColor(fg).MaxLines(1)
	})
	return btn
}

func alchemyPill(c *ui.Context, pal theme.AlchemyPalette, text string) {
	ui.Row(c).Padding(3, 8).Radius(10).Background(pal.PillBg).AlignItems(ui.Center).Shrink(0).Children(func() {
		ui.Text(c, text).FontSize(10.5).FontWeight(500).TextColor(pal.PillText).MaxLines(1)
	})
}

func alchemyStatCell(c *ui.Context, pal theme.AlchemyPalette, label, value string) {
	ui.Column(c).Grow(1).Basis(0).Padding(7, 6).Radius(9).Background(pal.PaperAlt).
		AlignItems(ui.Center).Gap(1).Children(func() {
		ui.Text(c, value).FontSize(15).Bold().TextColor(pal.Ink).MaxLines(1)
		ui.Text(c, label).FontSize(10).TextColor(pal.InkSubtle).MaxLines(1)
	})
}

func localizeTicketTitle(ticket api.LifeTicket) string {
	month := ticket.MonthKey
	switch ticket.Title {
	case "Sample receipt · " + month:
		return i18n.Tf("alchemy.title_sample", map[string]any{"month": month})
	case "Month receipt · " + month:
		return i18n.Tf("alchemy.title_month", map[string]any{"month": month})
	case "Blank stub · " + month:
		return i18n.Tf("alchemy.title_blank", map[string]any{"month": month})
	case "Steady closure · " + month:
		return i18n.Tf("alchemy.title_steady_closure", map[string]any{"month": month})
	case "Shared rooms · " + month:
		return i18n.Tf("alchemy.title_shared_rooms", map[string]any{"month": month})
	case "Margin notes · " + month:
		return i18n.Tf("alchemy.title_margin_notes", map[string]any{"month": month})
	default:
		return ticket.Title
	}
}

func localizeTicketSubtitle(ticket api.LifeTicket) string {
	if ticket.IsSample {
		return i18n.T("alchemy.subtitle_sample")
	}
	st := ticket.StatsJSON
	finished := st.TasksResolved + st.TrackingDone
	total := st.PocketNotes + st.Meetings + finished + st.DailyReports + st.WeeklyReports
	switch {
	case strings.HasPrefix(ticket.Subtitle, "Quiet month on record."):
		return i18n.T("alchemy.subtitle_blank")
	case reAlchemySteadyClosure.MatchString(ticket.Subtitle):
		return i18n.Tf("alchemy.subtitle_steady_closure", map[string]any{"days": st.ActiveDays, "finished": finished})
	case reAlchemySharedRooms.MatchString(ticket.Subtitle):
		return i18n.Tf("alchemy.subtitle_shared_rooms", map[string]any{"meetings": st.Meetings, "notes": st.PocketNotes})
	case reAlchemyMarginNotes.MatchString(ticket.Subtitle):
		return i18n.Tf("alchemy.subtitle_margin_notes", map[string]any{"days": st.ActiveDays, "notes": st.PocketNotes})
	case reAlchemyDefaultSub.MatchString(ticket.Subtitle):
		return i18n.Tf("alchemy.subtitle_default", map[string]any{"days": st.ActiveDays, "total": total})
	default:
		return ticket.Subtitle
	}
}

func stampKindLabel(kind api.LifeTicketStampKind) string {
	switch api.NormalizeLifeTicketStampKind(kind) {
	case api.LifeTicketStampCompass:
		return i18n.T("alchemy.stamp_compass")
	case api.LifeTicketStampLantern:
		return i18n.T("alchemy.stamp_lantern")
	case api.LifeTicketStampSprout:
		return i18n.T("alchemy.stamp_sprout")
	case api.LifeTicketStampArchive:
		return i18n.T("alchemy.stamp_archive")
	case api.LifeTicketStampSpark:
		return i18n.T("alchemy.stamp_spark")
	default:
		return i18n.T("alchemy.stamp_paper")
	}
}

func lifeSourceKindLabel(kind api.LifeTicketSourceKind) string {
	switch kind {
	case api.LifeTicketSourceDailyReport:
		return i18n.T("alchemy.src_daily")
	case api.LifeTicketSourceWeeklyReport:
		return i18n.T("alchemy.src_weekly")
	case api.LifeTicketSourcePocketNote:
		return i18n.T("alchemy.src_pocket")
	case api.LifeTicketSourceMeeting:
		return i18n.T("alchemy.src_meeting")
	case api.LifeTicketSourceWorkItem:
		return i18n.T("alchemy.src_work")
	case api.LifeTicketSourceTrackingItem:
		return i18n.T("alchemy.src_tracking")
	default:
		return string(kind)
	}
}

func flashbackDistanceLabel(kind api.LifeFlashbackDistanceKind) string {
	switch kind {
	case api.LifeFlashbackDistanceOneYear:
		return i18n.T("alchemy.dist_one_year")
	case api.LifeFlashbackDistanceSixMonths:
		return i18n.T("alchemy.dist_six_months")
	case api.LifeFlashbackDistanceThreeMonths:
		return i18n.T("alchemy.dist_three_months")
	case api.LifeFlashbackDistanceOneMonth:
		return i18n.T("alchemy.dist_one_month")
	case api.LifeFlashbackDistanceTwoWeeks:
		return i18n.T("alchemy.dist_two_weeks")
	default:
		return i18n.T("alchemy.dist_earlier")
	}
}

func undercurrentStatusLabel(st api.LifeUndercurrentStatus) string {
	switch st {
	case api.LifeUndercurrentStatusSurfaced:
		return i18n.T("alchemy.uc_status_surfaced")
	case api.LifeUndercurrentStatusTrying:
		return i18n.T("alchemy.uc_status_trying")
	case api.LifeUndercurrentStatusDismissed:
		return i18n.T("alchemy.uc_status_dismissed")
	case api.LifeUndercurrentStatusMuted:
		return i18n.T("alchemy.uc_status_muted")
	default:
		return i18n.T("alchemy.uc_status_collecting")
	}
}

func presentLifeAlchemyError(err error) string {
	if errors.Is(err, api.ErrLifeAlchemyNoteTooLong) {
		return i18n.Tf("alchemy.err_note_too_long", map[string]any{"max": api.MaxLifeAlchemyNoteRunes})
	}
	return api.PresentError(err)
}

func truncateAlchemyRunes(s string, max int) string {
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	r := []rune(s)
	return string(r[:max])
}
