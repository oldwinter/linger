// Package briefing implements LingerX Mobile's Bot FM & Commute Briefing player
// screen with chapter WAV playback, speed controls, inline Another Me Barge-In
// receipts, and thumb-zone Voice + Text Barge-In handoff.
package briefing

import (
	"context"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
	voicecore "github.com/oldwinter/linger/mobile/internal/voice"
)

const thumbDockButtonMinHeight float32 = 50

// Deps injects store access, optional custom BriefingPlayer (for tests), and navigation hooks.
type Deps struct {
	Store      *state.AppStore
	Player     *voicecore.BriefingPlayer
	OnOpenRoom func(roomID string)
	ShowToast  func(string)
}

// Screen owns the interactive Bot FM & Commute Briefing modal sheet and persistent mini-bar state.
type Screen struct {
	store      *state.AppStore
	player     *voicecore.BriefingPlayer
	onOpenRoom func(roomID string)
	showToast  func(string)

	mu                sync.Mutex
	open              bool
	wasOpen           bool
	sheetOpen         bool // UI-thread-only stable pointer for mobile.Sheet state identity
	miniDismissed     bool
	lastSuspended     bool
	textModeOpen      bool
	clearDraftPending bool
	bargeInLaunching  bool
	genLaunching      bool
	textDraft         string // UI-thread-only binding for TextInput
	bgWG              sync.WaitGroup
}

// New constructs a Briefing Screen bound to deps.Store and a BriefingPlayer.
func New(deps Deps) *Screen {
	s := &Screen{
		store:      deps.Store,
		onOpenRoom: deps.OnOpenRoom,
		showToast:  deps.ShowToast,
	}
	if deps.Player != nil {
		s.player = deps.Player
	} else {
		s.player = voicecore.NewBriefingPlayer(voicecore.BriefingPlayerDeps{
			Client: func() *api.Client {
				if s.store == nil {
					return nil
				}
				return s.store.Client()
			},
			TenantID: func() string {
				if s.store == nil {
					return ""
				}
				return s.store.Snapshot().TenantID
			},
			OnChange: func() {
				if s.store != nil {
					s.store.Notify()
				}
			},
		})
	}
	return s
}

func (s *Screen) launchAsync(fn func()) {
	s.bgWG.Add(1)
	go func() {
		defer s.bgWG.Done()
		fn()
	}()
}

func (s *Screen) notifyStore() {
	if s.store != nil {
		s.store.Notify()
	}
}

// Player exposes the underlying BriefingPlayer for tests and lifecycle coordination.
func (s *Screen) Player() *voicecore.BriefingPlayer {
	return s.player
}

// IsOpen reports whether the Briefing modal sheet is currently presented.
func (s *Screen) IsOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.open
}

// IsPlaying reports whether a briefing session is currently playing audio or script timeline.
func (s *Screen) IsPlaying() bool {
	st := s.player.Snapshot().Status
	return st == voicecore.BriefingStatusPlaying || st == voicecore.BriefingStatusLoading
}

// IsMinimizedActive reports whether the persistent cross-tab mini playback bar should display.
func (s *Screen) IsMinimizedActive() bool {
	s.mu.Lock()
	open := s.open
	dismissed := s.miniDismissed
	s.mu.Unlock()
	if open || dismissed {
		return false
	}
	return s.player.HasActiveSession()
}

// Pause halts active briefing playback without discarding the loaded session.
func (s *Screen) Pause() {
	s.player.Pause(context.Background())
}

// MinimizeIfOpen closes the Briefing sheet without stopping or dismissing session state when open.
func (s *Screen) MinimizeIfOpen() {
	s.mu.Lock()
	wasOpen := s.open
	s.open = false
	s.wasOpen = false
	s.mu.Unlock()
	if wasOpen {
		s.notifyStore()
	}
}

// ActiveTitle returns the current briefing title for the persistent mini-bar.
func (s *Screen) ActiveTitle() string {
	bs := s.player.Snapshot()
	if bs.Manifest != nil && strings.TrimSpace(bs.Manifest.Title) != "" {
		return strings.TrimSpace(bs.Manifest.Title)
	}
	return i18n.T("briefing.title")
}

// ActiveChapterTitle returns the active chapter title for the persistent mini-bar.
func (s *Screen) ActiveChapterTitle() string {
	if ch, ok := s.player.Snapshot().CurrentChapter(); ok && strings.TrimSpace(ch.Title) != "" {
		return strings.TrimSpace(ch.Title)
	}
	return i18n.T("briefing.subtitle_idle")
}

// Open presents the Bot FM & Briefing sheet and refreshes context/latest briefing when empty.
func (s *Screen) Open() {
	s.mu.Lock()
	s.open = true
	s.miniDismissed = false
	s.mu.Unlock()

	bs := s.player.Snapshot()
	if bs.Context == nil && bs.Manifest == nil && !bs.ContextLoading {
		s.launchAsync(func() {
			_ = s.player.Refresh(context.Background())
		})
	}
	s.notifyStore()
}

// Reopen brings the Briefing sheet back from the minimized persistent mini-bar.
func (s *Screen) Reopen() {
	s.mu.Lock()
	s.open = true
	s.miniDismissed = false
	s.mu.Unlock()
	s.notifyStore()
}

// Minimize hides the Briefing sheet while keeping playback alive in the cross-tab mini-bar.
func (s *Screen) Minimize() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.miniDismissed = false
	s.mu.Unlock()
	s.notifyStore()
}

// StopMiniBar pauses playback and hides the minimized cross-tab mini-bar.
func (s *Screen) StopMiniBar() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.miniDismissed = true
	s.mu.Unlock()
	s.player.Pause(context.Background())
	s.notifyStore()
}

// TogglePlayPause toggles playback directly from the sheet or persistent mini-bar.
func (s *Screen) TogglePlayPause() {
	s.mu.Lock()
	s.miniDismissed = false
	s.mu.Unlock()
	bs := s.player.Snapshot()
	if bs.Status == voicecore.BriefingStatusRecordingBargeIn || bs.Status == voicecore.BriefingStatusSubmittingBargeIn {
		return
	}
	if bs.Status == voicecore.BriefingStatusPlaying || bs.Status == voicecore.BriefingStatusLoading {
		s.player.Pause(context.Background())
		return
	}
	if bs.Status == voicecore.BriefingStatusHandedOff {
		s.launchAsync(func() {
			_ = s.player.ResumeAfterBargeIn(context.Background())
		})
		return
	}
	s.launchAsync(func() {
		_ = s.player.Play(context.Background())
	})
}

// SetSuspended propagates OS background/suspend lifecycle transitions cleanly.
func (s *Screen) SetSuspended(suspended bool) {
	s.mu.Lock()
	s.lastSuspended = suspended
	s.mu.Unlock()
	s.player.SetSuspended(suspended)
}

// ResetForHostChange clears host-bound state and stops playback cleanly on host switch.
func (s *Screen) ResetForHostChange() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.miniDismissed = false
	s.textModeOpen = false
	s.clearDraftPending = true
	s.mu.Unlock()
	s.player.ResetForHostChange()
	s.notifyStore()
}

// Close permanently shuts down audio resources and waits for UI-launched goroutines.
func (s *Screen) Close() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.mu.Unlock()
	s.player.Close()
	s.bgWG.Wait()
}

// ViewSheet renders the Bot FM & Briefing player inside a modal mobile.Sheet.
func (s *Screen) ViewSheet(c *ui.Context, snap state.Snapshot) {
	s.mu.Lock()
	prevSuspended := s.lastSuspended
	s.lastSuspended = snap.Suspended
	open := s.open
	wasOpen := s.wasOpen
	s.mu.Unlock()

	if snap.Suspended && !prevSuspended {
		s.player.SetSuspended(true)
	} else if !snap.Suspended && prevSuspended {
		s.player.SetSuspended(false)
	}

	// Short-circuit idle frames (including cold launch) so no unused modal sheet tree is mounted.
	if !open && !wasOpen {
		s.sheetOpen = false
		return
	}

	s.sheetOpen = open
	mobile.Sheet(c, &s.sheetOpen, mobile.SheetOptions{
		Detents: []float32{0.92},
		Label:   i18n.T("briefing.sheet_a11y"),
	}, func() {
		s.ViewBody(c)
	})
	sheetOpen := s.sheetOpen

	s.mu.Lock()
	programmaticallyClosed := open && !s.open
	switch {
	case programmaticallyClosed:
		// A button inside ViewBody (Minimize or Open chat) explicitly minimized the sheet.
		s.sheetOpen = false
		s.wasOpen = false
		s.mu.Unlock()
	case wasOpen && !sheetOpen:
		// Swiping down minimizes into the persistent mini-bar without stopping audio.
		s.open = false
		s.wasOpen = false
		s.miniDismissed = false
		s.mu.Unlock()
		s.notifyStore()
	default:
		s.open = sheetOpen
		s.wasOpen = sheetOpen
		s.mu.Unlock()
	}
}

// ViewBody renders the full Bot FM & Commute Briefing player surface (inside ViewSheet or standalone in tests).
func (s *Screen) ViewBody(c *ui.Context) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)
	bs := s.player.Snapshot()

	dockBottomPad := float32(18)
	if safe := m.SafeBottom + 12; safe > dockBottomPad {
		dockBottomPad = safe
	}
	contentMaxW := m.SheetMaxWidth
	if m.Width >= 669 && contentMaxW == 0 {
		contentMaxW = m.ReadableMaxWidth
	}
	twoCol := m.Width >= 669 && (contentMaxW == 0 || contentMaxW >= 620)

	ui.Column(c).FillWidth().Grow(1).Basis(0).Children(func() {
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, contentMaxW, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 18, 16).Gap(14).Children(func() {
					s.viewHeader(c, bs)
					s.viewStatusBanners(c, bs)
					if bs.Receipt != nil {
						s.viewBargeInReceiptCard(c, *bs.Receipt, bs.Manifest != nil)
					}

					if bs.Manifest == nil {
						s.viewEmptyContextState(c, bs)
					} else {
						if twoCol {
							layout.TwoPaneRow(c, true, 14,
								func() {
									s.viewNowPlayingCard(c, bs)
								},
								func() {
									s.viewChapterList(c, bs)
									s.viewRegenerateRow(c, bs)
								},
							)
						} else {
							s.viewNowPlayingCard(c, bs)
							s.viewChapterList(c, bs)
							s.viewRegenerateRow(c, bs)
						}
					}
				})
			})
		})

		// Anchored bottom thumb-zone Voice + Text Barge-In dock (>= 48pt primary action).
		layout.ReadableWrap(c, contentMaxW, func() {
			ui.Column(c).FillWidth().Padding(10, 16, dockBottomPad, 16).Gap(8).
				Background(t.Surface).BorderWidth(0.5, 0, 0, 0).BorderColor(ex.Divider).Shrink(0).Children(func() {
				s.viewBargeInDock(c, bs)
			})
		})
	})
}

func (s *Screen) viewHeader(c *ui.Context, bs voicecore.BriefingSnapshot) {
	t := c.Theme()
	title := i18n.T("briefing.title")
	if bs.Manifest != nil && strings.TrimSpace(bs.Manifest.Title) != "" {
		title = strings.TrimSpace(bs.Manifest.Title)
	}

	ui.Column(c).FillWidth().Gap(8).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, title).FontSize(20).FontWeight(700).LetterSpacing(-0.35).TextColor(t.Text).MaxLines(2)
				if bs.Manifest == nil {
					ui.Text(c, i18n.T("briefing.subtitle_idle")).FontSize(13).TextColor(t.TextMuted).MaxLines(1)
				}
			})
			refreshBtn := components.CompactIconButton(c, i18n.T("briefing.btn.refresh"), theme.IconRefresh, bs.ContextLoading || bs.Generating)
			if refreshBtn.Clicked() {
				components.HapticLight()
				s.launchAsync(func() {
					_ = s.player.Refresh(context.Background())
				})
			}
			minBtn := components.CompactIconButton(c, i18n.T("briefing.btn.minimize"), theme.IconChevronDown, false)
			if minBtn.Clicked() {
				components.HapticLight()
				s.Minimize()
			}
		})

		if bs.Manifest != nil {
			ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Gap(6).Children(func() {
				styleKey := "briefing.style.solo"
				if bs.Manifest.Style == api.BriefingStyleDuo {
					styleKey = "briefing.style.duo"
				}
				components.StatusPill(c, i18n.T(styleKey), components.ToneBrand)

				if bs.Manifest.AudioFormat == api.BriefingAudioFormatScriptOnly || !bs.AudioAvailable {
					components.StatusPill(c, i18n.T("briefing.status.script_only"), components.ToneNeutral)
				} else {
					components.StatusPill(c, i18n.T("briefing.status.audio_ready"), components.ToneSuccess)
				}

				statusLbl, statusTone := briefingStatusBadge(bs.Status)
				components.StatusDotPill(c, statusLbl, statusTone)
			})
		}
	})
}

func (s *Screen) launchGenerate(style string) {
	s.mu.Lock()
	if s.genLaunching {
		s.mu.Unlock()
		return
	}
	s.genLaunching = true
	s.mu.Unlock()
	s.launchAsync(func() {
		defer func() {
			s.mu.Lock()
			s.genLaunching = false
			s.mu.Unlock()
		}()
		_, _ = s.player.Generate(context.Background(), style)
	})
}

func (s *Screen) launchBargeInOp(fn func()) {
	s.mu.Lock()
	if s.bargeInLaunching {
		s.mu.Unlock()
		return
	}
	s.bargeInLaunching = true
	s.mu.Unlock()
	s.launchAsync(func() {
		defer func() {
			s.mu.Lock()
			s.bargeInLaunching = false
			s.mu.Unlock()
		}()
		fn()
	})
}

func (s *Screen) viewStatusBanners(c *ui.Context, bs voicecore.BriefingSnapshot) {
	if bs.SuspendedPaused {
		components.StatusBanner(c, components.ToneWarning, i18n.T("briefing.suspend_notice"), "", nil)
	}
	showAudioUnlock := bs.AudioUnlockNeeded && bs.Manifest != nil && bs.Manifest.AudioFormat != api.BriefingAudioFormatScriptOnly
	if bs.HostOffline {
		components.StatusBanner(c, components.ToneWarning, i18n.T("briefing.err.mac_asleep"), i18n.T("common.retry"), func() {
			components.HapticLight()
			s.launchAsync(func() {
				_ = s.player.Refresh(context.Background())
			})
		})
	} else if (bs.ErrorCode != "" || bs.ErrorMessage != "") && !(showAudioUnlock && strings.EqualFold(bs.ErrorCode, "AUDIO_PLAYBACK_ERROR")) {
		errCopy := localizeBriefingError(bs.ErrorCode, bs.ErrorMessage)
		components.ErrorInline(c, errCopy, func() {
			components.HapticLight()
			s.launchAsync(func() {
				_ = s.player.Refresh(context.Background())
			})
		})
	}

	if bs.Generating && bs.Manifest != nil {
		components.StatusBanner(c, components.ToneInfo, i18n.T("briefing.btn.generating"), "", nil)
	}

	if showAudioUnlock {
		components.StatusBanner(c, components.ToneInfo, i18n.T("briefing.audio_enable_hint"), i18n.T("briefing.btn.play"), func() {
			components.HapticLight()
			s.launchAsync(func() {
				_ = s.player.Play(context.Background())
			})
		})
	}
}

func (s *Screen) viewEmptyContextState(c *ui.Context, bs voicecore.BriefingSnapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	if bs.ContextLoading && bs.Context == nil {
		components.LoadingSkeleton(c, 2)
		return
	}

	dateLabel := ""
	var counts api.BriefingContextCounts
	if bs.Context != nil {
		dateLabel = strings.TrimSpace(bs.Context.DateLabel)
		counts = bs.Context.Counts
	}
	subtitle := i18n.T("briefing.subtitle_idle")
	if dateLabel != "" {
		subtitle = i18n.Tf("briefing.context.subtitle", map[string]any{"date": dateLabel})
	}

	components.SectionCard(c, i18n.T("briefing.context.title"), subtitle, func() {
		ui.Row(c).Size(38, 38).Radius(19).Background(ex.BrandTint).
			AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
			theme.IconBox(c, 18, ex.BrandText, theme.IconHeadphones)
		})
	}, func() {
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			components.StatusPill(c, i18n.Tf("briefing.context.away_recap", map[string]any{"count": counts.AwayRecap}), components.ToneBrand)
			components.StatusPill(c, i18n.Tf("briefing.context.calendar", map[string]any{"count": counts.CalendarEvents}), components.ToneInfo)
			components.StatusPill(c, i18n.Tf("briefing.context.follow_ups", map[string]any{"count": counts.MeetingFollowUps}), components.ToneWarning)
			components.StatusPill(c, i18n.Tf("briefing.context.pocket_notes", map[string]any{"count": counts.PocketNotes}), components.ToneNeutral)
			components.StatusPill(c, i18n.Tf("briefing.context.highlights", map[string]any{"count": counts.Highlights}), components.ToneSuccess)
		})

		ui.Column(c).FillWidth().Gap(8).Children(func() {
			duoLbl := i18n.T("briefing.btn.generate_duo")
			if bs.Generating {
				duoLbl = i18n.T("briefing.btn.generating")
			}
			duoBtn := components.PrimaryTouchButton(c, duoLbl, bs.Generating)
			duoBtn.FillWidth()
			if duoBtn.Clicked() {
				components.HapticLight()
				s.launchGenerate(api.BriefingStyleDuo)
			}

			soloBtn := components.SecondaryTouchButton(c, i18n.T("briefing.btn.generate_solo"), bs.Generating)
			soloBtn.FillWidth()
			if soloBtn.Clicked() {
				components.HapticLight()
				s.launchGenerate(api.BriefingStyleSolo)
			}
		})
	})
}

func (s *Screen) viewNowPlayingCard(c *ui.Context, bs voicecore.BriefingSnapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	ch, ok := bs.CurrentChapter()
	if !ok {
		return
	}

	speakerRoleLbl := speakerRoleLabel(ch.SpeakerRole)
	chapterIdxLbl := i18n.Tf("briefing.chapter.index", map[string]any{"num": ch.Index + 1})

	totalMs := bs.Manifest.TotalDurationMs
	if totalMs <= 0 {
		totalMs = ch.DurationMs
	}
	progress := float32(0)
	if totalMs > 0 && bs.PositionMs > 0 {
		progress = float32(float64(bs.PositionMs) / float64(totalMs))
		if progress > 1 {
			progress = 1
		}
	}

	components.SectionCard(c, ch.Title, "", func() {
		components.StatusPill(c, speakerRoleLbl, speakerRoleTone(ch.SpeakerRole))
	}, func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
			ui.Text(c, chapterIdxLbl).FontSize(12).FontWeight(600).TextColor(t.TextMuted).NoWrap()
			if strings.TrimSpace(ch.Speaker) != "" {
				ui.Text(c, ch.Speaker).FontSize(12.5).FontWeight(500).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
			}
		})

		if strings.TrimSpace(ch.Text) != "" {
			ui.Text(c, ch.Text).FontSize(14.5).LineHeight(1.48).TextColor(t.Text)
		}

		// Visual progress track + numeric mm:ss elapsed / total timestamps.
		ui.Column(c).FillWidth().Gap(5).Children(func() {
			pct := progress
			trackBg := ex.MutedBg
			if t.Dark {
				trackBg = t.Border
			}
			fillCol := ex.Brand
			ui.Box(c).FillWidth().Height(6).Radius(3).Draw(func(p *ui.Painter, r ui.Rect) {
				p.Fill(r, trackBg, 3)
				if pct > 0 {
					fw := r.W * pct
					if fw < 6 {
						fw = 6
					}
					if fw > r.W {
						fw = r.W
					}
					p.Fill(ui.Rect{X: r.X, Y: r.Y, W: fw, H: r.H}, fillCol, 3)
				}
			})
			ui.Row(c).FillWidth().Justify(ui.SpaceBetween).AlignItems(ui.Center).Children(func() {
				ui.Text(c, formatBriefingClock(bs.PositionMs)).FontSize(11.5).FontWeight(500).TextColor(t.TextMuted).NoWrap()
				ui.Text(c, formatBriefingClock(totalMs)).FontSize(11.5).FontWeight(500).TextColor(t.TextMuted).NoWrap()
			})
		})

		// Transport row: Prev, Play/Pause, Next, Speed — all >= 44pt touch targets.
		isPlaying := bs.Status == voicecore.BriefingStatusPlaying || bs.Status == voicecore.BriefingStatusLoading
		bargeInBusy := bs.Status == voicecore.BriefingStatusRecordingBargeIn || bs.Status == voicecore.BriefingStatusSubmittingBargeIn
		rateStr := formatRateNumber(bs.PlaybackRate)
		rateLbl := i18n.Tf("briefing.speed_value", map[string]any{"rate": rateStr})
		rateA11y := i18n.Tf("briefing.btn.speed_a11y", map[string]any{"rate": rateLbl})

		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			prevBtn := transportIconButton(c, "briefing_prev", i18n.T("briefing.btn.prev_chapter"), theme.IconSkipPrevious, bargeInBusy || (bs.ChapterIndex <= 0 && bs.ChapterPositionMs <= 0))
			if prevBtn.Clicked() && !bargeInBusy {
				components.HapticLight()
				s.launchAsync(func() {
					_ = s.player.PreviousChapter(context.Background())
				})
			}

			playLbl := i18n.T("briefing.btn.play")
			playIcon := theme.IconPlay
			if isPlaying {
				playLbl = i18n.T("briefing.btn.pause")
				playIcon = theme.IconPause
			}
			playBg := t.Accent
			playFg := t.AccentText
			if bargeInBusy {
				playBg = ex.MutedBg
				playFg = t.TextMuted
			}
			playBtn := ui.Row(c.Key("briefing_play_pause")).Size(54, 54).Radius(27).Background(playBg).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(playLbl).Disabled(bargeInBusy)
			if !bargeInBusy {
				if !t.Dark {
					playBtn.Shadow(0, 2, 10, 0, theme.Elevation.RaisedSoft)
				}
				if playBtn.Pressed() {
					playBtn.Background(t.AccentPressed).Scale(0.96, 0.96)
				}
			}
			playBtn.Children(func() {
				theme.IconBox(c, 22, playFg, playIcon)
			})
			if playBtn.Clicked() && !bargeInBusy {
				components.HapticLight()
				s.TogglePlayPause()
			}

			nextDisabled := bargeInBusy || bs.ChapterIndex >= len(bs.Manifest.Chapters)-1
			nextBtn := transportIconButton(c, "briefing_next", i18n.T("briefing.btn.next_chapter"), theme.IconSkipNext, nextDisabled)
			if nextBtn.Clicked() && !nextDisabled {
				components.HapticLight()
				s.launchAsync(func() {
					_ = s.player.NextChapter(context.Background())
				})
			}

			speedBg := ex.MutedBg
			if t.Dark {
				speedBg = ex.ElevatedBg
			}
			speedFg := t.Text
			if bargeInBusy {
				speedFg = t.TextMuted
			}
			speedBtn := ui.Row(c.Key("briefing_speed")).MinHeight(theme.TouchTarget).MinWidth(52).Padding(0, 12).
				Radius(22).Background(speedBg).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(rateA11y).Disabled(bargeInBusy)
			if t.Dark && !bargeInBusy {
				speedBtn.Border(0.5, ex.SubtleBorder)
			}
			if !bargeInBusy && speedBtn.Pressed() {
				speedBtn.Background(t.SurfacePressed).Scale(0.97, 0.97)
			}
			speedBtn.Children(func() {
				ui.Text(c, rateLbl).FontSize(13).FontWeight(600).TextColor(speedFg).NoWrap()
			})
			if speedBtn.Clicked() && !bargeInBusy {
				components.HapticLight()
				s.player.CycleRate(context.Background())
			}
		})

		// Compact -15s / +15s seek row wired to BriefingPlayer.SeekMs (>= 44pt targets).
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			backDisabled := bargeInBusy || bs.PositionMs <= 0
			backBtn := components.CompactSecondaryButton(c, i18n.T("briefing.btn.seek_back_15"), theme.IconRewind, backDisabled)
			if backBtn.Clicked() && !backDisabled {
				components.HapticLight()
				target := bs.PositionMs - 15000
				if target < 0 {
					target = 0
				}
				s.launchAsync(func() {
					_ = s.player.SeekMs(context.Background(), target)
				})
			}
			fwdDisabled := bargeInBusy || (totalMs > 0 && bs.PositionMs >= totalMs)
			fwdBtn := components.CompactSecondaryButton(c, i18n.T("briefing.btn.seek_fwd_15"), theme.IconChevronRight, fwdDisabled)
			if fwdBtn.Clicked() && !fwdDisabled {
				components.HapticLight()
				target := bs.PositionMs + 15000
				if totalMs > 0 && target > totalMs {
					target = totalMs
				}
				s.launchAsync(func() {
					_ = s.player.SeekMs(context.Background(), target)
				})
			}
		})
	})
}

func transportIconButton(c *ui.Context, key, label string, icon theme.IconFunc, disabled bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	bg := ex.MutedBg
	if t.Dark && !disabled {
		bg = ex.ElevatedBg
	}
	fg := t.Text
	if disabled {
		fg = t.TextMuted.Alpha(0.6)
	}
	btn := ui.Row(c.Key(key)).Size(theme.TouchTarget, theme.TouchTarget).Radius(theme.TouchTarget / 2).
		Background(bg).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(label).Disabled(disabled)
	if !disabled && t.Dark {
		btn.Border(0.5, ex.SubtleBorder)
	}
	if !disabled && btn.Pressed() {
		btn.Background(t.SurfacePressed).Scale(0.96, 0.96)
	}
	btn.Children(func() {
		theme.IconBox(c, 18, fg, icon)
	})
	return btn
}

func (s *Screen) viewBargeInReceiptCard(c *ui.Context, receipt voicecore.BargeInReceipt, hasManifest bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	card := ui.Column(c).FillWidth().Background(ex.OKTint).Radius(18).Padding(14, 14).Gap(10).Clip().
		Border(0.75, t.Success.Alpha(0.32)).Role(ui.RoleStatus).Label(i18n.T("briefing.receipt.title"))
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			// Render badge pill on opaque t.Surface rather than double-tinting over ex.OKTint
			// so t.Success meets WCAG AA contrast in both Light and Dark themes.
			receiptTitle := i18n.T("briefing.receipt.title")
			ui.Row(c).Padding(4, 10).Radius(999).Background(t.Surface).
				AlignItems(ui.Center).Gap(6).Shrink(0).
				Role(ui.RoleStatus).Label(receiptTitle).Children(func() {
				ui.Box(c).Size(6, 6).Radius(3).Background(t.Success).Shrink(0)
				ui.Text(c, receiptTitle).FontSize(11.5).FontWeight(600).TextColor(t.Success).NoWrap()
			})
			dismissBtn := components.CompactIconButton(c, i18n.T("briefing.receipt.dismiss"), theme.IconClose, false)
			if dismissBtn.Clicked() {
				components.HapticLight()
				s.player.DismissReceipt()
			}
		})

		if strings.TrimSpace(receipt.AcknowledgementText) != "" {
			ui.Text(c, receipt.AcknowledgementText).FontSize(14).FontWeight(500).LineHeight(1.45).TextColor(t.Text)
		}
		if strings.TrimSpace(receipt.Utterance) != "" {
			ui.Text(c, receipt.Utterance).FontSize(12.5).LineHeight(1.38).TextColor(t.TextMuted).MaxLines(2)
		}

		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			if hasManifest {
				resumeBtn := components.CompactPrimaryButton(c, i18n.T("briefing.receipt.resume_rewind"), theme.IconRewind, false)
				if resumeBtn.Clicked() {
					components.HapticLight()
					s.launchAsync(func() {
						_ = s.player.ResumeAfterBargeIn(context.Background())
					})
				}
			}

			if strings.TrimSpace(receipt.RoomID) != "" {
				openBtn := components.CompactSecondaryButton(c, i18n.T("briefing.receipt.open_chat"), theme.IconRooms, false)
				if openBtn.Clicked() {
					components.HapticLight()
					roomID := receipt.RoomID
					s.Minimize()
					if s.onOpenRoom != nil {
						s.onOpenRoom(roomID)
					}
				}
			}
		})
	})
}

func (s *Screen) viewChapterList(c *ui.Context, bs voicecore.BriefingSnapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	chapters := bs.Manifest.Chapters
	if len(chapters) == 0 {
		return
	}

	bargeInBusy := bs.Status == voicecore.BriefingStatusRecordingBargeIn || bs.Status == voicecore.BriefingStatusSubmittingBargeIn
	ui.Column(c).FillWidth().Gap(6).Children(func() {
		components.SectionEyebrow(c, i18n.Tf("briefing.chapters.title", map[string]any{"count": len(chapters)}), nil)
		components.GroupedCard(c, func() {
			for i, ch := range chapters {
				idx := i
				active := idx == bs.ChapterIndex
				if idx > 0 {
					components.InsetDivider(c, 16)
				}
				rowBg := ui.Transparent
				if active {
					rowBg = ex.BrandTint
				}
				row := ui.Row(c.Key(ch.ChapterID)).FillWidth().MinHeight(52).Padding(10, 14).Gap(10).
					Background(rowBg).AlignItems(ui.Center).
					Role(ui.RoleButton).Label(ch.Title).Checked(active).Disabled(bargeInBusy)
				if !bargeInBusy && row.Pressed() {
					row.Background(t.SurfacePressed)
				}
				row.Children(func() {
					badgeBg := ex.MutedBg
					badgeFg := t.TextMuted
					if active {
						badgeBg = ex.Brand
						badgeFg = ex.OnBrand
					}
					ui.Row(c).Size(26, 26).Radius(13).Background(badgeBg).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
						ui.Text(c, strconv.Itoa(idx+1)).FontSize(12).FontWeight(600).TextColor(badgeFg).NoWrap()
					})
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						titleCol := t.Text
						weight := 500
						if active {
							titleCol = ex.BrandText
							weight = 600
						}
						ui.Text(c, ch.Title).FontSize(14).FontWeight(weight).TextColor(titleCol).MaxLines(1)
						speakerLine := speakerRoleLabel(ch.SpeakerRole)
						if strings.TrimSpace(ch.Speaker) != "" && ch.Speaker != speakerLine {
							speakerLine = ch.Speaker
						}
						ui.Text(c, speakerLine).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
					})
					durCol := t.TextMuted
					if active {
						durCol = ex.BrandText
					}
					ui.Text(c, formatBriefingClock(ch.DurationMs)).FontSize(12).FontWeight(500).TextColor(durCol).NoWrap()
				})
				if row.Clicked() && !bargeInBusy {
					components.HapticLight()
					s.launchAsync(func() {
						_ = s.player.SelectChapter(context.Background(), idx)
					})
				}
			}
		})
	})
}

func (s *Screen) viewRegenerateRow(c *ui.Context, bs voicecore.BriefingSnapshot) {
	ui.Column(c).FillWidth().Gap(8).Children(func() {
		if bs.Generating {
			components.StatusDotPill(c, i18n.T("briefing.btn.generating"), components.ToneInfo)
		}
		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			duoBtn := components.CompactSecondaryButton(c, i18n.T("briefing.btn.generate_duo"), theme.IconSparkle, bs.Generating)
			if duoBtn.Clicked() {
				components.HapticLight()
				s.launchGenerate(api.BriefingStyleDuo)
			}
			soloBtn := components.CompactSecondaryButton(c, i18n.T("briefing.btn.generate_solo"), theme.IconRefresh, bs.Generating)
			if soloBtn.Clicked() {
				components.HapticLight()
				s.launchGenerate(api.BriefingStyleSolo)
			}
		})
	})
}

func (s *Screen) viewBargeInDock(c *ui.Context, bs voicecore.BriefingSnapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	s.mu.Lock()
	if s.clearDraftPending {
		s.textDraft = ""
		s.textModeOpen = false
		s.clearDraftPending = false
	}
	textOpen := s.textModeOpen
	s.mu.Unlock()

	if textOpen && bs.Status != voicecore.BriefingStatusRecordingBargeIn {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
			ui.TextInput(c.Key("briefing_barge_in_text"), &s.textDraft).Grow(1).Basis(0).
				MinHeight(theme.TouchTarget).Radius(12).
				Placeholder(i18n.T("briefing.barge_in.type_placeholder")).
				Label(i18n.T("briefing.barge_in.type_a11y"))

			canSend := strings.TrimSpace(s.textDraft) != "" && bs.Status != voicecore.BriefingStatusSubmittingBargeIn
			sendBtn := components.CompactPrimaryButton(c, i18n.T("briefing.barge_in.send_text"), theme.IconSend, !canSend)
			if sendBtn.Clicked() && canSend {
				utterance := strings.TrimSpace(s.textDraft)
				components.HapticLight()
				s.launchBargeInOp(func() {
					if _, err := s.player.SubmitBargeIn(context.Background(), utterance); err == nil {
						s.mu.Lock()
						s.clearDraftPending = true
						s.mu.Unlock()
						s.notifyStore()
					}
				})
			}
		})
	}

	switch bs.Status {
	case voicecore.BriefingStatusRecordingBargeIn:
		renderBargeInLevelStrip(c, bs.RecordingLevel, bs.RecordingDurationMs)
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
			sendLbl := i18n.T("briefing.barge_in.recording_send")
			sendBtn := ui.Row(c.Key("briefing_voice_send")).Grow(1).Basis(0).MinHeight(thumbDockButtonMinHeight).
				Padding(10, 14).Radius(25).Background(ex.Brand).
				AlignItems(ui.Center).Justify(ui.Center).Gap(8).
				Role(ui.RoleButton).Label(sendLbl)
			if sendBtn.Pressed() {
				sendBtn.Scale(0.985, 0.985)
			}
			sendBtn.Children(func() {
				theme.IconBox(c, 18, ex.OnBrand, theme.IconSend)
				ui.Text(c, sendLbl).FontSize(15).FontWeight(600).TextColor(ex.OnBrand).NoWrap()
			})
			if sendBtn.Clicked() {
				components.HapticLight()
				lang := i18n.ActiveLocale()
				s.launchBargeInOp(func() {
					_, _ = s.player.CommitVoiceBargeIn(context.Background(), lang)
				})
			}

			cancelLbl := i18n.T("briefing.barge_in.cancel")
			cancelBtn := components.SecondaryTouchButton(c, cancelLbl, false)
			cancelBtn.MinHeight(thumbDockButtonMinHeight).Shrink(0)
			if cancelBtn.Clicked() {
				components.HapticLight()
				s.player.CancelVoiceBargeIn()
			}
		})

	case voicecore.BriefingStatusSubmittingBargeIn:
		subBtn := components.PrimaryTouchButton(c, i18n.T("briefing.barge_in.submitting"), true)
		subBtn.FillWidth().MinHeight(thumbDockButtonMinHeight)

	default:
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
			voiceLbl := i18n.T("briefing.barge_in.voice_btn")
			voiceBtn := ui.Row(c.Key("briefing_voice_barge_in")).Grow(1).Basis(0).MinHeight(thumbDockButtonMinHeight).
				Padding(10, 14).Radius(25).Background(t.Accent).
				AlignItems(ui.Center).Justify(ui.Center).Gap(8).
				Role(ui.RoleButton).Label(voiceLbl)
			if !t.Dark {
				voiceBtn.Shadow(0, 2, 8, 0, theme.Elevation.RaisedSoft)
			}
			if voiceBtn.Pressed() {
				voiceBtn.Background(t.AccentPressed).Scale(0.985, 0.985)
			}
			voiceBtn.Children(func() {
				theme.IconBox(c, 18, t.AccentText, theme.IconMic)
				ui.Text(c, voiceLbl).FontSize(15).FontWeight(600).TextColor(t.AccentText).NoWrap()
			})
			if voiceBtn.Clicked() {
				components.HapticLight()
				s.launchBargeInOp(func() {
					_ = s.player.StartVoiceBargeIn(context.Background())
				})
			}

			typeLbl := i18n.T("briefing.barge_in.type_toggle")
			typeBg := ex.MutedBg
			if t.Dark {
				typeBg = ex.ElevatedBg
			}
			if textOpen {
				typeBg = ex.BrandTint
			}
			typeFg := t.Text
			if textOpen {
				typeFg = ex.BrandText
			}
			typeBtn := ui.Row(c.Key("briefing_type_toggle")).MinHeight(thumbDockButtonMinHeight).MinWidth(68).
				Padding(10, 14).Radius(25).Background(typeBg).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(typeLbl)
			if typeBtn.Pressed() {
				typeBtn.Background(t.SurfacePressed).Scale(0.97, 0.97)
			}
			typeBtn.Children(func() {
				ui.Text(c, typeLbl).FontSize(14).FontWeight(600).TextColor(typeFg).NoWrap()
			})
			if typeBtn.Clicked() {
				components.HapticLight()
				s.mu.Lock()
				nextOpen := !s.textModeOpen
				s.textModeOpen = nextOpen
				s.mu.Unlock()
				if nextOpen && (bs.Status == voicecore.BriefingStatusPlaying || bs.Status == voicecore.BriefingStatusLoading) {
					s.player.Pause(context.Background())
				}
				s.notifyStore()
			}
		})
	}
}

func renderBargeInLevelStrip(c *ui.Context, level float32, durationMs int64) {
	t := c.Theme()
	ex := theme.Extra(t)
	if level < 0 {
		level = 0
	}
	if level > 1 {
		level = 1
	}
	ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(10).Children(func() {
		ui.Box(c).Grow(1).Basis(0).Height(22).Role(ui.RoleStatus).Label(i18n.T("briefing.barge_in.meter_a11y")).
			Draw(func(p *ui.Painter, r ui.Rect) {
				weights := []float32{0.35, 0.65, 0.92, 1.0, 0.78, 0.95, 0.68, 0.85, 0.50, 0.72, 0.42}
				barW := float32(4)
				gap := float32(7)
				totalW := float32(len(weights))*barW + float32(len(weights)-1)*gap
				startX := r.X + (r.W-totalW)/2
				if startX < r.X {
					startX = r.X
				}
				cy := r.Y + r.H/2
				for i, w := range weights {
					h := float32(4) + level*w*(r.H-4)
					if h > r.H {
						h = r.H
					}
					col := ex.Brand.Alpha(0.28)
					if level > 0.04 {
						col = ex.Brand.Alpha(0.45 + 0.55*w)
					}
					bx := startX + float32(i)*(barW+gap)
					if bx+barW > r.X+r.W {
						break
					}
					p.Fill(ui.Rect{X: bx, Y: cy - h/2, W: barW, H: h}, col, barW/2)
				}
			})
		ui.Text(c, formatBriefingClock(durationMs)).FontSize(12).FontWeight(600).TextColor(t.TextMuted).NoWrap()
	})
}

func briefingStatusBadge(status voicecore.BriefingPlayerStatus) (string, components.Tone) {
	switch status {
	case voicecore.BriefingStatusPlaying:
		return i18n.T("briefing.status.playing"), components.ToneSuccess
	case voicecore.BriefingStatusLoading:
		return i18n.T("briefing.status.loading"), components.ToneInfo
	case voicecore.BriefingStatusRecordingBargeIn:
		return i18n.T("briefing.status.recording"), components.ToneBrand
	case voicecore.BriefingStatusSubmittingBargeIn:
		return i18n.T("briefing.status.submitting"), components.ToneInfo
	case voicecore.BriefingStatusHandedOff:
		return i18n.T("briefing.status.handed_off"), components.ToneSuccess
	case voicecore.BriefingStatusCompleted:
		return i18n.T("briefing.status.completed"), components.ToneNeutral
	default:
		return i18n.T("briefing.status.paused"), components.ToneNeutral
	}
}

func speakerRoleLabel(role string) string {
	switch role {
	case "co_host":
		return i18n.T("briefing.speaker.co_host")
	case "another_me":
		return i18n.T("briefing.speaker.another_me")
	default:
		return i18n.T("briefing.speaker.host")
	}
}

func speakerRoleTone(role string) components.Tone {
	switch role {
	case "co_host":
		return components.ToneInfo
	case "another_me":
		return components.ToneSuccess
	default:
		return components.ToneBrand
	}
}

func localizeBriefingError(code, detail string) string {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "PERMISSION_DENIED":
		return i18n.T("briefing.err.mic_denied")
	case "AUDIO_CAPTURE_ERROR":
		return i18n.T("briefing.err.audio_capture")
	case "AUDIO_PLAYBACK_ERROR":
		return i18n.T("briefing.err.audio_playback")
	case "EMPTY_RECORDING":
		return i18n.T("briefing.err.empty_audio")
	case "EMPTY_TRANSCRIPT":
		return i18n.T("briefing.err.empty_transcript")
	default:
		base := i18n.T("err.unexpected")
		if strings.TrimSpace(detail) != "" {
			return base + i18n.DetailSuffix(detail)
		}
		return base
	}
}

func formatBriefingClock(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	totalSec := ms / 1000
	mins := totalSec / 60
	secs := totalSec % 60
	return fmt.Sprintf("%02d:%02d", mins, secs)
}

func formatRateNumber(rate float64) string {
	if math.IsNaN(rate) || math.IsInf(rate, 0) || rate <= 0 {
		rate = 1.0
	}
	if math.Abs(rate-math.Round(rate)) < 0.01 {
		return fmt.Sprintf("%.1f", rate)
	}
	return strconv.FormatFloat(rate, 'f', -1, 64)
}
