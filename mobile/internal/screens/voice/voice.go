// Package voice provides Linger Mobile's Town Atelier bidirectional LiveKit
// WebRTC voice session sheet with microphone permission recovery, Voice Media
// Policy enforcement, live acoustic meters, call controls, and live subtitles.
package voice

import (
	"context"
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

// Deps injects store access, optional custom voice controller (for tests), and navigation hooks.
type Deps struct {
	Store               *state.AppStore
	Controller          *voicecore.Controller
	OnOpenVoiceSettings func()
	ShowToast           func(string)
}

// Screen owns the interactive Mobile Voice Sheet UI and its bound voice.Controller.
type Screen struct {
	store               *state.AppStore
	ctl                 *voicecore.Controller
	onOpenVoiceSettings func()
	showToast           func(string)

	mu            sync.Mutex
	open          bool
	wasOpen       bool
	sheetOpen     bool // UI-thread-only stable pointer for mobile.Sheet state identity
	roomID        string
	roomName      string
	lastSuspended bool
	bgWG          sync.WaitGroup
}

// New constructs a Voice Screen wired to deps.Store and a real LiveKit voice.Controller
// unless deps.Controller is provided explicitly.
func New(deps Deps) *Screen {
	s := &Screen{
		store:               deps.Store,
		onOpenVoiceSettings: deps.OnOpenVoiceSettings,
		showToast:           deps.ShowToast,
	}
	if deps.Controller != nil {
		s.ctl = deps.Controller
	} else {
		s.ctl = voicecore.NewController(voicecore.Dependencies{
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
			OnInsertDraft: func(roomID, text string) {
				s.insertDraft(roomID, text)
			},
		})
	}
	return s
}

func (s *Screen) insertDraft(roomID, text string) {
	text = strings.TrimSpace(text)
	if text == "" || s.store == nil {
		return
	}
	cur := strings.TrimSpace(s.store.GetDraft(roomID))
	next := text
	if cur != "" {
		next = cur + " " + text
	}
	s.store.SetDraft(roomID, next)
	if s.showToast != nil {
		s.showToast(i18n.T("voice.toast.draft_inserted"))
	}
}

func (s *Screen) launchAsync(fn func()) {
	s.bgWG.Add(1)
	go func() {
		defer s.bgWG.Done()
		fn()
	}()
}

// Controller exposes the underlying voice.Controller for integration tests and lifecycle hooks.
func (s *Screen) Controller() *voicecore.Controller {
	return s.ctl
}

func isActiveCallPhase(p voicecore.SessionPhase) bool {
	switch p {
	case voicecore.PhaseCheckingPolicy,
		voicecore.PhaseRequestingPermission,
		voicecore.PhaseConnecting,
		voicecore.PhaseConnected,
		voicecore.PhaseReconnecting:
		return true
	default:
		return false
	}
}

// IsOpen reports whether the Voice Sheet is currently presented.
func (s *Screen) IsOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.open
}

// IsCallActive reports whether a live or connecting voice session is currently active.
func (s *Screen) IsCallActive() bool {
	return isActiveCallPhase(s.ctl.Snapshot().Phase)
}

// IsMinimizedActive reports whether an active voice session is minimized into a floating bar.
func (s *Screen) IsMinimizedActive() bool {
	return !s.IsOpen() && s.IsCallActive()
}

// ActiveRoomName returns the display name of the active voice room.
func (s *Screen) ActiveRoomName() string {
	vsnap := s.ctl.Snapshot()
	if strings.TrimSpace(vsnap.RoomName) != "" {
		return strings.TrimSpace(vsnap.RoomName)
	}
	s.mu.Lock()
	name := s.roomName
	s.mu.Unlock()
	if strings.TrimSpace(name) != "" {
		return strings.TrimSpace(name)
	}
	return i18n.T("voice.room_fallback")
}

// Minimize hides the Voice Sheet while keeping any active or connecting call alive.
func (s *Screen) Minimize() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.mu.Unlock()
	if s.store != nil {
		s.store.Notify()
	}
}

// Reopen presents the Voice Sheet again for an ongoing minimized call without resetting it.
func (s *Screen) Reopen() {
	s.mu.Lock()
	s.open = true
	s.mu.Unlock()
	if s.store != nil {
		s.store.Notify()
	}
}

// EndCall explicitly hangs up the voice session and closes the Voice Sheet.
func (s *Screen) EndCall() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.mu.Unlock()
	s.launchAsync(func() {
		s.ctl.Disconnect(context.Background())
	})
	if s.store != nil {
		s.store.Notify()
	}
}

// Open opens the Voice Sheet for roomID and refreshes Voice Media Policy and mic permission.
func (s *Screen) Open(roomID, roomName string) {
	s.mu.Lock()
	s.roomID = strings.TrimSpace(roomID)
	s.roomName = strings.TrimSpace(roomName)
	s.open = true
	s.mu.Unlock()

	s.launchAsync(func() {
		s.ctl.PrepareRoom(context.Background(), roomID, roomName)
	})
	if s.store != nil {
		s.store.Notify()
	}
}

// Dismiss closes the Voice Sheet and tears down any active voice session cleanly.
func (s *Screen) Dismiss() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.mu.Unlock()

	s.ctl.Disconnect(context.Background())
	if s.store != nil {
		s.store.Notify()
	}
}

// SetSuspended propagates OS background/suspend lifecycle transitions directly to the voice engine.
func (s *Screen) SetSuspended(suspended bool) {
	s.mu.Lock()
	s.lastSuspended = suspended
	s.mu.Unlock()
	s.ctl.SetSuspended(suspended)
}

// Close permanently shuts down the voice controller and waits for any UI-launched actions.
func (s *Screen) Close() {
	s.mu.Lock()
	s.open = false
	s.wasOpen = false
	s.mu.Unlock()
	s.ctl.Close()
	s.bgWG.Wait()
}

// ViewSheet renders the Voice screen inside a modal mobile.Sheet and enforces
// clean teardown when the sheet is swiped/dismissed or when app state suspends/disconnects.
func (s *Screen) ViewSheet(c *ui.Context, snap state.Snapshot) {
	s.mu.Lock()
	prevSuspended := s.lastSuspended
	s.lastSuspended = snap.Suspended
	open := s.open
	wasOpen := s.wasOpen
	s.mu.Unlock()

	if snap.Suspended && !prevSuspended {
		s.ctl.SetSuspended(true)
	} else if !snap.Suspended && prevSuspended {
		s.ctl.SetSuspended(false)
	}

	if snap.Phase != state.PhaseConnected && snap.ActiveHost == nil && open {
		s.Dismiss()
		return
	}

	s.sheetOpen = open
	mobile.Sheet(c, &s.sheetOpen, mobile.SheetOptions{
		Detents: []float32{0.90},
		Label:   i18n.T("voice.sheet_a11y"),
	}, func() {
		s.ViewBody(c)
	})
	sheetOpen := s.sheetOpen

	if wasOpen && !sheetOpen {
		// Swiping down or tapping the backdrop minimizes an active/connecting call into the
		// compact floating call pill instead of silently hanging up. Only the explicit End Call
		// button disconnects an active session.
		s.mu.Lock()
		s.open = false
		s.wasOpen = false
		s.mu.Unlock()
		if !isActiveCallPhase(s.ctl.Snapshot().Phase) {
			s.launchAsync(func() {
				s.ctl.Disconnect(context.Background())
			})
		}
		if s.store != nil {
			s.store.Notify()
		}
	} else {
		s.mu.Lock()
		s.open = sheetOpen
		s.wasOpen = sheetOpen
		s.mu.Unlock()
	}
}

// ViewBody renders the full Voice Session surface (usable inside ViewSheet or standalone in tests).
func (s *Screen) ViewBody(c *ui.Context) {
	t := c.Theme()
	ex := theme.Extra(t)
	vsnap := s.ctl.Snapshot()

	s.mu.Lock()
	roomID := s.roomID
	roomName := s.roomName
	s.mu.Unlock()
	if vsnap.RoomID != "" {
		roomID = vsnap.RoomID
	}
	if vsnap.RoomName != "" {
		roomName = vsnap.RoomName
	}
	if roomName == "" {
		roomName = i18n.T("voice.room_fallback")
	}

	isLive := vsnap.Phase == voicecore.PhaseConnected || vsnap.Phase == voicecore.PhaseReconnecting
	isBusy := vsnap.Phase == voicecore.PhaseCheckingPolicy ||
		vsnap.Phase == voicecore.PhaseRequestingPermission ||
		vsnap.Phase == voicecore.PhaseConnecting

	m := layout.Of(c)
	dockBottomPad := float32(20)
	if safe := m.SafeBottom + 14; safe > dockBottomPad {
		dockBottomPad = safe
	}

	ui.Column(c).FillWidth().Grow(1).Basis(0).Children(func() {
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, m.SheetMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(14, 20, 20, 20).Gap(18).Children(func() {
					// Clean borderless header: bold title + room context + soft status capsule + minimize chevron.
					ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, i18n.T("voice.title")).FontSize(22).FontWeight(700).LetterSpacing(-0.4).TextColor(t.Text).MaxLines(1)
							ui.Text(c, roomName).FontSize(13.5).FontWeight(500).TextColor(t.TextMuted).MaxLines(1)
						})
						statusLbl, statusTone := phaseBadge(vsnap.Phase)
						components.StatusDotPill(c, statusLbl, statusTone)
						if isLive || isBusy {
							minBtn := components.CompactIconButton(c, i18n.T("voice.btn.minimize"), theme.IconChevronDown, false)
							if minBtn.Clicked() {
								components.HapticLight()
								s.Minimize()
							}
						}
					})

					// Mode selector while not actively streaming.
					if !isLive && !isBusy {
						modeIdx := 0
						if vsnap.Purpose == api.VoicePurposeChatDictation {
							modeIdx = 1
						}
						if components.SegmentedControl(c, &modeIdx, i18n.T("voice.mode_live"), i18n.T("voice.mode_dictation")) {
							if modeIdx == 1 {
								s.ctl.SelectPurpose(api.VoicePurposeChatDictation)
							} else {
								s.ctl.SelectPurpose(api.VoicePurposeChatLive)
							}
						}
					}

					// Background/suspend clean disconnect notice.
					if vsnap.SuspendedDisconnected {
						components.StatusBanner(c, components.ToneWarning, i18n.T("voice.suspend_notice"), "", nil)
					}

					// Policy-blocked recovery card (never bypasses Voice Media Policy).
					if vsnap.Phase == voicecore.PhasePolicyBlocked {
						s.viewPolicyBlockedCard(c, vsnap)
					}

					// Microphone permission prompt / denied recovery cards.
					if vsnap.Phase == voicecore.PhasePermissionDenied || vsnap.Permission == voicecore.PermissionDenied {
						s.viewPermissionDeniedCard(c, roomID, roomName)
					} else if vsnap.Permission == voicecore.PermissionNotDetermined && !isLive && !isBusy {
						s.viewPermissionPromptCard(c)
					}

					// Transient / connection error banner with retry. Localize the structured
					// error code instead of rendering the controller's diagnostic string.
					if vsnap.Phase == voicecore.PhaseError {
						errText := i18n.VoiceErrorLabel(vsnap.ErrorCode)
						if strings.TrimSpace(errText) == "" {
							errText = i18n.T("voice.status.error")
						}
						errText += i18n.DetailSuffix(vsnap.ErrorMessage)
						components.ErrorInline(c, errText, func() {
							s.launchAsync(func() {
								_ = s.ctl.Connect(context.Background(), roomID, roomName, vsnap.Purpose)
							})
						})
					}

					// Hark Pro / Grok Voice atmospheric orb stage directly on canvas (no boxy card cage).
					ui.Column(c).FillWidth().Padding(8, 8, 6, 8).Gap(14).AlignItems(ui.Center).Children(func() {
						renderAcousticOrb(c, vsnap)

						ui.Column(c).FillWidth().AlignItems(ui.Center).Gap(5).Children(func() {
							ui.Text(c, voiceHeadline(vsnap)).FontSize(20).FontWeight(600).LetterSpacing(-0.3).TextColor(t.Text).TextAlign(ui.Center)
							if !isLive && !isBusy {
								ui.Text(c, i18n.T("voice.ready_hint")).FontSize(13.5).LineHeight(1.45).TextColor(t.TextMuted).TextAlign(ui.Center)
							}
						})

						// Sculpted equalizer waveform strip replacing diagnostic horizontal progress bars.
						renderAcousticWaveStrip(c, vsnap)
					})

					// Borderless editorial Live Transcript stream (no boxes-inside-boxes).
					s.viewTranscriptStream(c, vsnap, isLive)
				})
			})
		})

		// Anchored thumb-zone Call Control dock outside scroll so Mute / Speaker / End Call
		// never scroll out of reach while reading live subtitles.
		layout.ReadableWrap(c, m.SheetMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(12, 20, dockBottomPad, 20).
				BorderWidth(0.5, 0, 0, 0).BorderColor(ex.Divider).Shrink(0).Children(func() {
				if isLive {
					ui.Row(c).FillWidth().Padding(2, 4).Justify(ui.SpaceEvenly).AlignItems(ui.Start).Gap(14).Children(func() {
						muteLbl := i18n.T("voice.btn.mute")
						muteIcon := theme.IconMic
						if vsnap.Muted {
							muteLbl = i18n.T("voice.btn.unmute")
							muteIcon = theme.IconMicOff
						}
						muteBtn := voiceRoundControl(c, "voice_mute", muteLbl, muteIcon, vsnap.Muted, false)
						if muteBtn.Clicked() {
							components.HapticLight()
							_ = s.ctl.ToggleMute()
						}

						if vsnap.Purpose == api.VoicePurposeChatLive {
							spkLbl := i18n.T("voice.btn.speaker_on")
							spkIcon := theme.IconSpeaker
							if vsnap.SpeakerMuted {
								spkLbl = i18n.T("voice.btn.speaker_off")
								spkIcon = theme.IconSpeakerOff
							}
							spkBtn := voiceRoundControl(c, "voice_speaker", spkLbl, spkIcon, vsnap.SpeakerMuted, false)
							if spkBtn.Clicked() {
								components.HapticLight()
								s.ctl.ToggleSpeakerMuted()
							}
						} else {
							commitBtn := voiceRoundControl(c, "voice_commit", i18n.T("voice.btn.commit_turn"), theme.IconSend, false, false)
							if commitBtn.Clicked() {
								components.HapticLight()
								s.launchAsync(func() {
									_ = s.ctl.CommitDictationTurn(context.Background())
								})
							}
						}

						endBtn := voiceRoundControl(c, "voice_end", i18n.T("voice.btn.disconnect"), theme.IconPhoneOff, false, true)
						if endBtn.Clicked() {
							components.HapticLight()
							s.EndCall()
						}
					})
				} else {
					connectLbl := i18n.T("voice.btn.connect")
					if isBusy {
						connectLbl = i18n.T("voice.btn.connecting")
					}
					connectBtn := components.PrimaryTouchButton(c, connectLbl, isBusy || roomID == "")
					connectBtn.FillWidth().MinHeight(50)
					if connectBtn.Clicked() {
						components.HapticLight()
						s.launchAsync(func() {
							_ = s.ctl.Connect(context.Background(), roomID, roomName, vsnap.Purpose)
						})
					}
				}
			})
		})
	})
}

func (s *Screen) viewPolicyBlockedCard(c *ui.Context, vsnap voicecore.Snapshot) {
	t := c.Theme()
	reasonText := policyReasonMessage(vsnap.PolicyDecision.Reason)
	components.SectionCard(c, i18n.T("voice.policy.title"), reasonText, nil, func() {
		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			if s.onOpenVoiceSettings != nil {
				settingsBtn := components.CompactPrimaryButton(c, i18n.T("voice.btn.open_voice_settings"), theme.IconSliders, false)
				if settingsBtn.Clicked() {
					s.Dismiss()
					s.onOpenVoiceSettings()
				}
			}
			switch vsnap.PolicyDecision.FallbackPurpose {
			case api.VoicePurposeChatDictation:
				fbBtn := components.CompactSecondaryButton(c, i18n.T("voice.btn.switch_dictation"), theme.IconMic, false)
				if fbBtn.Clicked() {
					s.ctl.SelectPurpose(api.VoicePurposeChatDictation)
				}
			case api.VoicePurposeChatLive:
				fbBtn := components.CompactSecondaryButton(c, i18n.T("voice.btn.switch_live"), theme.IconMic, false)
				if fbBtn.Clicked() {
					s.ctl.SelectPurpose(api.VoicePurposeChatLive)
				}
			}
		})
		_ = t
	})
}

func (s *Screen) viewPermissionPromptCard(c *ui.Context) {
	components.SectionCard(c, i18n.T("voice.perm.prompt_title"), i18n.T("voice.perm.prompt_body"), nil, func() {
		allowBtn := components.PrimaryTouchButton(c, i18n.T("voice.btn.allow_mic"), false)
		allowBtn.FillWidth()
		if allowBtn.Clicked() {
			s.launchAsync(func() {
				_, _ = s.ctl.RequestPermission(context.Background())
			})
		}
	})
}

func (s *Screen) viewPermissionDeniedCard(c *ui.Context, roomID, roomName string) {
	components.SectionCard(c, i18n.T("voice.perm.denied_title"), i18n.T("voice.perm.denied_body"), nil, func() {
		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			sysBtn := components.CompactPrimaryButton(c, i18n.T("voice.btn.open_sys_settings"), theme.IconSliders, false)
			if sysBtn.Clicked() {
				if err := s.ctl.OpenPermissionSettings(); err != nil && s.showToast != nil {
					s.showToast(i18n.T("voice.toast.settings_failed"))
				}
			}
			checkBtn := components.CompactSecondaryButton(c, i18n.T("voice.btn.check_again"), theme.IconRefresh, false)
			if checkBtn.Clicked() {
				s.launchAsync(func() {
					s.ctl.PrepareRoom(context.Background(), roomID, roomName)
				})
			}
		})
	})
}

func (s *Screen) viewTranscriptStream(c *ui.Context, vsnap voicecore.Snapshot, isLive bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	ui.Column(c).FillWidth().Gap(12).Children(func() {
		components.InsetDivider(c, 0)
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("voice.transcript.title")).FontSize(12.5).FontWeight(600).LetterSpacing(0.15).TextColor(ex.TextSubtle)
			if isLive {
				if vsnap.RuntimeReady {
					components.StatusDotPill(c, i18n.T("voice.runtime_ready"), components.ToneSuccess)
				} else {
					components.StatusDotPill(c, i18n.T("voice.runtime_waiting"), components.ToneInfo)
				}
			}
		})

		hasContent := len(vsnap.Entries) > 0 ||
			strings.TrimSpace(vsnap.PartialTranscript) != "" ||
			strings.TrimSpace(vsnap.ReplySubtitle) != ""
		if !hasContent {
			ui.Text(c, i18n.T("voice.transcript.empty")).FontSize(14).LineHeight(1.48).TextColor(t.TextMuted)
			return
		}

		renderTurn := func(key any, speaker string, speakerCol ui.Color, body string, emphasis bool) {
			bodyCol := t.TextMuted
			if emphasis {
				bodyCol = t.Text
			}
			ui.Column(c.Key(key)).FillWidth().Gap(3).Children(func() {
				ui.Text(c, speaker).FontSize(11.5).FontWeight(600).TextColor(speakerCol)
				ui.Text(c, body).FontSize(15).LineHeight(1.48).TextColor(bodyCol)
			})
		}

		ui.Column(c).FillWidth().Gap(14).Children(func() {
			for i, entry := range vsnap.Entries {
				speaker := i18n.T("voice.transcript.agent")
				speakerCol := ex.BrandText
				if entry.Role == "user" {
					speaker = i18n.T("voice.transcript.you")
					speakerCol = ex.TextSubtle
				}
				body := entry.Text
				if entry.Interrupted {
					body += " " + i18n.T("voice.transcript.interrupted")
				}
				renderTurn(i, speaker, speakerCol, body, i == len(vsnap.Entries)-1 && strings.TrimSpace(vsnap.ReplySubtitle) == "")
			}
			if pt := strings.TrimSpace(vsnap.PartialTranscript); pt != "" {
				renderTurn("partial", i18n.T("voice.transcript.you"), ex.BrandText, pt, true)
			}
			if rs := strings.TrimSpace(vsnap.ReplySubtitle); rs != "" {
				renderTurn("reply_sub", i18n.T("voice.transcript.agent"), theme.Nature.Lake, rs, true)
			}
		})
	})
}

func renderAcousticOrb(c *ui.Context, vsnap voicecore.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	level := vsnap.InputLevel
	if vsnap.OutputLevel > level {
		level = vsnap.OutputLevel
	}
	if level < 0 {
		level = 0
	}
	if level > 1 {
		level = 1
	}

	glowCol := ex.Brand
	coreFrom := ex.OrbCoreFrom
	coreTo := ex.OrbCoreTo
	iconCol := ex.OnBrand
	iconFn := theme.IconMic

	switch {
	case vsnap.Muted && vsnap.Phase == voicecore.PhaseConnected:
		glowCol = t.Danger
		coreFrom = t.Danger
		coreTo = t.Danger.Alpha(0.75)
		iconCol = ex.OnDanger
		iconFn = theme.IconMicOff
	case vsnap.RemoteSpeaking:
		glowCol = theme.Nature.Lake
		coreFrom = theme.Nature.Lake
		coreTo = ex.OrbCoreFrom
		iconCol = ex.OnBrand
		iconFn = theme.IconSpeaker
	case vsnap.LocalSpeaking:
		glowCol = ex.Brand
		coreFrom = ex.OrbCoreFrom
		coreTo = theme.Nature.Lavender
		iconCol = ex.OnBrand
		iconFn = theme.IconMic
	case vsnap.Phase == voicecore.PhaseConnected:
		glowCol = t.Success
		coreFrom = theme.Nature.Lake
		coreTo = ex.OrbCoreFrom
		iconCol = ex.OnBrand
		iconFn = theme.IconMic
	case vsnap.Phase == voicecore.PhasePermissionDenied || vsnap.Phase == voicecore.PhaseError:
		glowCol = t.Danger
		coreFrom = ex.DangerTint
		coreTo = ex.MutedBg
		iconCol = t.Danger
		iconFn = theme.IconMicOff
	case vsnap.Phase == voicecore.PhasePolicyBlocked:
		glowCol = t.Warning
		coreFrom = ex.WarnTint
		coreTo = ex.MutedBg
		iconCol = t.Warning
		iconFn = theme.IconMicOff
	default:
		glowCol = ex.TextSubtle
		coreFrom = ex.ElevatedBg
		coreTo = ex.MutedBg
		iconCol = t.TextMuted
		iconFn = theme.IconMic
	}

	ui.Box(c).Size(176, 176).Shrink(0).Draw(func(p *ui.Painter, r ui.Rect) {
		cx := r.X + r.W/2
		cy := r.Y + r.H/2

		// Soft atmospheric radial aura inspired by Hark Pro & Grok Voice.
		p.FillRadialGradient(r, ui.RadialGradient{
			Stops: []ui.GradientStop{
				{Color: glowCol.Alpha(0.28 + level*0.14), At: 0.25},
				{Color: glowCol.Alpha(0.08 + level*0.06), At: 0.62},
				{Color: glowCol.Alpha(0.0), At: 1.0},
			},
			Oklab: true,
		}, r.W/2)

		outerR := float32(58) + level*14
		midR := float32(47) + level*8
		coreR := float32(40) + level*3

		p.Stroke(ui.Rect{X: cx - outerR, Y: cy - outerR, W: outerR * 2, H: outerR * 2}, glowCol.Alpha(0.22), outerR, 1)
		p.Fill(ui.Rect{X: cx - midR, Y: cy - midR, W: midR * 2, H: midR * 2}, glowCol.Alpha(0.16), midR)

		coreRect := ui.Rect{X: cx - coreR, Y: cy - coreR, W: coreR * 2, H: coreR * 2}
		p.FillGradient(coreRect, ui.LinearGradient{
			From:  coreFrom,
			To:    coreTo,
			Angle: 145,
			Oklab: true,
		}, coreR)
		p.Stroke(coreRect, ex.AccentHighlight, coreR, 1)

		iconSize := float32(30)
		iconFn(p, ui.Rect{X: cx - iconSize/2, Y: cy - iconSize/2, W: iconSize, H: iconSize}, iconCol)
	})
}

func renderAcousticWaveStrip(c *ui.Context, vsnap voicecore.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	inLvl := clampUnit(vsnap.InputLevel)
	outLvl := clampUnit(vsnap.OutputLevel)

	activeLevel := inLvl
	barCol := ex.Brand
	if vsnap.RemoteSpeaking || outLvl > inLvl {
		activeLevel = outLvl
		barCol = theme.Nature.Lake
	}
	if vsnap.Muted {
		activeLevel = 0.08
		barCol = t.Danger.Alpha(0.55)
	}

	meterLabel := i18n.T("voice.meter_mic")
	if vsnap.RemoteSpeaking || outLvl > inLvl {
		meterLabel = i18n.T("voice.meter_remote")
	}

	ui.Box(c).Width(168).Height(28).Shrink(0).Role(ui.RoleStatus).Label(meterLabel).Draw(func(p *ui.Painter, r ui.Rect) {
		weights := []float32{0.32, 0.56, 0.84, 1.0, 0.72, 0.94, 0.62, 0.88, 0.48, 0.74, 0.40}
		n := len(weights)
		barW := float32(4.5)
		gap := float32(9)
		totalW := float32(n)*barW + float32(n-1)*gap
		startX := r.X + (r.W-totalW)/2
		cy := r.Y + r.H/2
		for i, w := range weights {
			h := float32(5) + activeLevel*w*(r.H-6)
			if h > r.H {
				h = r.H
			}
			col := ex.MutedBg
			if activeLevel > 0.05 {
				col = barCol.Alpha(0.45 + 0.55*w)
			}
			bx := startX + float32(i)*(barW+gap)
			p.Fill(ui.Rect{X: bx, Y: cy - h/2, W: barW, H: h}, col, barW/2)
		}
	})
}

func clampUnit(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func voiceRoundControl(c *ui.Context, key, label string, icon theme.IconFunc, activeAlert, destructive bool) ui.Element {
	t := c.Theme()
	ex := theme.Extra(t)
	circleSize := float32(58)
	bg := ex.MutedBg
	if t.Dark {
		bg = ex.ElevatedBg
	}
	fg := t.Text
	if activeAlert {
		bg = ex.DangerTint
		fg = t.Danger
	}
	if destructive {
		circleSize = 60
		bg = t.Danger
		fg = ex.OnDanger
	}
	btn := ui.Column(c.Key(key)).MinWidth(74).MinHeight(78).Gap(7).
		AlignItems(ui.Center).Justify(ui.Start).
		Role(ui.RoleButton).Label(label)
	if btn.Pressed() {
		btn.Scale(0.95, 0.95)
	}
	btn.Children(func() {
		orb := ui.Row(c).Size(circleSize, circleSize).Radius(circleSize / 2).
			Background(bg).AlignItems(ui.Center).Justify(ui.Center)
		if destructive {
			orb.Shadow(0, 4, 14, 0, t.Danger.Alpha(0.32))
		} else if t.Dark {
			orb.Border(0.5, ex.SubtleBorder)
		}
		orb.Children(func() {
			theme.IconBox(c, 22, fg, icon)
		})
		lblCol := t.TextMuted
		if destructive {
			lblCol = t.Danger
		}
		ui.Text(c, label).FontSize(11.5).FontWeight(500).TextColor(lblCol).NoWrap().MaxLines(1)
	})
	return btn
}

func phaseBadge(phase voicecore.SessionPhase) (string, components.Tone) {
	switch phase {
	case voicecore.PhaseCheckingPolicy:
		return i18n.T("voice.status.checking"), components.ToneInfo
	case voicecore.PhaseRequestingPermission:
		return i18n.T("voice.status.permission"), components.ToneInfo
	case voicecore.PhasePermissionDenied:
		return i18n.T("voice.status.permission_denied"), components.ToneDanger
	case voicecore.PhasePolicyBlocked:
		return i18n.T("voice.status.policy_blocked"), components.ToneWarning
	case voicecore.PhaseConnecting:
		return i18n.T("voice.status.connecting"), components.ToneInfo
	case voicecore.PhaseConnected:
		return i18n.T("voice.status.connected"), components.ToneSuccess
	case voicecore.PhaseReconnecting:
		return i18n.T("voice.status.reconnecting"), components.ToneWarning
	case voicecore.PhaseError:
		return i18n.T("voice.status.error"), components.ToneDanger
	default:
		return i18n.T("voice.status.idle"), components.ToneNeutral
	}
}

func voiceHeadline(vsnap voicecore.Snapshot) string {
	switch vsnap.Phase {
	case voicecore.PhaseConnected:
		if vsnap.Muted {
			return i18n.T("voice.muted_hint")
		}
		if vsnap.RemoteSpeaking {
			return i18n.T("voice.speaking_agent")
		}
		if vsnap.LocalSpeaking {
			return i18n.T("voice.speaking_you")
		}
		return i18n.T("voice.listening")
	case voicecore.PhaseConnecting:
		return i18n.T("voice.status.connecting")
	case voicecore.PhaseReconnecting:
		return i18n.T("voice.status.reconnecting")
	case voicecore.PhaseCheckingPolicy:
		return i18n.T("voice.status.checking")
	case voicecore.PhaseRequestingPermission:
		return i18n.T("voice.status.permission")
	case voicecore.PhasePermissionDenied:
		return i18n.T("voice.status.permission_denied")
	case voicecore.PhasePolicyBlocked:
		return i18n.T("voice.status.policy_blocked")
	case voicecore.PhaseError:
		return i18n.T("voice.status.error")
	default:
		return i18n.T("voice.status.idle")
	}
}

func policyReasonMessage(reason voicecore.PolicyBlockReason) string {
	switch reason {
	case voicecore.PolicyBlockLiveDisabled:
		return i18n.T("voice.policy.live_disabled")
	case voicecore.PolicyBlockXAIKeyMissing:
		return i18n.T("voice.policy.xai_missing")
	case voicecore.PolicyBlockSonioxKeyMissing:
		return i18n.T("voice.policy.soniox_missing")
	case voicecore.PolicyBlockNoRoomAgent:
		return i18n.T("voice.policy.no_room_agent")
	default:
		return i18n.T("voice.policy.unavailable")
	}
}
