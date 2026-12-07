package terminals

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/herdr"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

const maxTerminalBufferBytes = 256 * 1024

func (s *Screen) enterDetail(address string) {
	s.stopAttach()
	s.detailAddress = address
	s.detailPrompt = ""
	s.detailSearchOpen = false
	s.detailSearchQuery = ""
	s.detailMoreKeysOpen = false
	s.highRiskConfirmOpen = false
	s.interruptConfirmOpen = false
	s.killConfirmOpen = false
	s.rmConfirmOpen = false
	s.detailScroll.X = 0
	s.detailScroll.Y = 0
	s.plateToolbarScroll.X = 0
	s.detailKeysScroll.X = 0

	s.mu.Lock()
	s.detailReadLines = herdr.DefaultReadLines
	s.detailOutput = ""
	s.detailRead = nil
	s.detailError = ""
	s.detailNotice = ""
	s.detailNoticeTone = components.ToneSuccess
	s.detailBusy = true
	s.detailScrollBottom = true
	s.attachAddr = address
	s.mu.Unlock()

	go s.refreshDetailSnapshot(context.Background(), address)
}

func (s *Screen) exitDetail() {
	s.stopAttach()
	s.detailAddress = ""
	s.detailPrompt = ""
	s.detailSearchOpen = false
	s.detailSearchQuery = ""
	s.detailMoreKeysOpen = false
	s.highRiskConfirmOpen = false
	s.interruptConfirmOpen = false
	s.killConfirmOpen = false
	s.rmConfirmOpen = false
	s.mu.Lock()
	s.attachAddr = ""
	s.detailError = ""
	s.detailNotice = ""
	s.mu.Unlock()
}

func (s *Screen) currentDetailAddress() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.attachAddr
}

func (s *Screen) stopAttach() {
	s.mu.Lock()
	att := s.attach
	s.attach = nil
	s.attachMode = herdr.AttachModeDisconnected
	s.mu.Unlock()
	if att != nil {
		_ = att.Close()
	}
}

func (s *Screen) startLiveAttach(address string) {
	cl, _, _ := s.activeClient()
	if cl == nil || address == "" {
		return
	}
	s.stopAttach()

	var att *herdr.AttachClient
	att = cl.NewAttachClient(address, herdr.AttachOptions{
		Cols:         80,
		Rows:         28,
		Observe:      false,
		PollInterval: 1500 * time.Millisecond,
		ReadLines:    herdr.DefaultReadLines,
	}, herdr.AttachCallbacks{
		OnOutput: func(out herdr.AttachOutput) {
			clean := herdr.SanitizeTerminalText(out.Text)
			s.mu.Lock()
			if s.attachAddr != address || s.attach != att {
				s.mu.Unlock()
				return
			}
			if out.Replace {
				s.detailOutput = clean
				cp := herdr.ReadResult{
					Text:     clean,
					Complete: out.Complete,
					How:      out.How,
					Why:      out.Why,
				}
				s.detailRead = &cp
			} else {
				combined := s.detailOutput + clean
				if len(combined) > maxTerminalBufferBytes {
					combined = combined[len(combined)-maxTerminalBufferBytes:]
				}
				s.detailOutput = combined
			}
			s.detailBusy = false
			s.detailError = ""
			s.detailScrollBottom = true
			s.mu.Unlock()
			s.notify()
		},
		OnStatus: func(st herdr.OSCStatus) {
			s.mu.Lock()
			if s.attachAddr != address || s.attach != att {
				s.mu.Unlock()
				return
			}
			for i := range s.terminals {
				if s.terminals[i].Address == address {
					if st.State == "" && st.Kind == "" && st.Msg == "" && st.Progress == nil && st.App == "" && st.Detail == "" && st.Title == "" {
						s.terminals[i].Status = nil
						s.terminals[i].OSCStatus = nil
					} else {
						cp := st
						s.terminals[i].Status = &cp
						s.terminals[i].OSCStatus = nil
					}
					break
				}
			}
			s.mu.Unlock()
			s.notify()
		},
		OnModeChanged: func(mode herdr.AttachMode) {
			s.mu.Lock()
			if s.attachAddr == address && s.attach == att {
				s.attachMode = mode
				if mode == herdr.AttachModeWebSocket || mode == herdr.AttachModePolling {
					s.detailError = ""
				} else if mode == herdr.AttachModeDisconnected {
					s.attach = nil
				}
			}
			s.mu.Unlock()
			s.notify()
		},
		OnExit: func(exitCode *int, _ string) {
			matched := false
			s.mu.Lock()
			if s.attachAddr == address && s.attach == att {
				matched = true
				s.attach = nil
				s.attachMode = herdr.AttachModeDisconnected
				for i := range s.terminals {
					if s.terminals[i].Address == address {
						s.terminals[i].State = "finished"
						s.terminals[i].Status = nil
						s.terminals[i].OSCStatus = nil
						if exitCode != nil {
							ec := *exitCode
							s.terminals[i].ExitCode = &ec
						}
						break
					}
				}
			}
			s.mu.Unlock()
			if matched {
				s.notify()
				go s.refreshDetailSnapshot(context.Background(), address)
			}
		},
		OnError: func(err error) {
			if err == nil {
				return
			}
			s.mu.Lock()
			matched := s.attachAddr == address && s.attach == att
			if matched {
				s.detailError = presentHerdrError(err)
			}
			s.mu.Unlock()
			if matched {
				s.notify()
			}
		},
	})

	s.mu.Lock()
	if s.closed || s.attachAddr != address {
		s.mu.Unlock()
		return
	}
	s.attach = att
	s.mu.Unlock()

	go func() {
		if err := att.Connect(context.Background()); err != nil {
			s.mu.Lock()
			if s.attach == att {
				s.attach = nil
				s.attachMode = herdr.AttachModeDisconnected
				s.detailError = presentHerdrError(err)
			}
			s.mu.Unlock()
			s.notify()
		}
	}()
}

func (s *Screen) refreshDetailSnapshot(ctx context.Context, address string) {
	s.refreshDetailSnapshotLines(ctx, address, s.currentReadLines())
}

func (s *Screen) currentReadLines() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.detailReadLines > 0 {
		return s.detailReadLines
	}
	return herdr.DefaultReadLines
}

func (s *Screen) refreshDetailSnapshotLines(ctx context.Context, address string, lines int) {
	cl, _, _ := s.activeClient()
	if cl == nil || address == "" {
		return
	}
	if lines <= 0 {
		lines = herdr.DefaultReadLines
	}
	s.mu.Lock()
	s.detailBusy = true
	s.mu.Unlock()
	s.notify()

	readRes, readErr := cl.Read(ctx, address, lines)
	termRes, termErr := cl.GetTerminal(ctx, address)

	s.mu.Lock()
	if s.attachAddr != address {
		s.mu.Unlock()
		return
	}
	s.detailBusy = false
	if readErr == nil {
		clean := herdr.SanitizeTerminalText(readRes.Text)
		cp := readRes
		cp.Text = clean
		s.detailRead = &cp
		s.detailOutput = clean
		s.detailError = ""
		s.detailScrollBottom = true
	} else {
		s.detailError = presentHerdrError(readErr)
	}
	if termErr == nil && termRes.Address != "" {
		s.upsertTerminalLocked(termRes)
	}
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) upsertTerminalLocked(term herdr.Terminal) {
	for i := range s.terminals {
		if s.terminals[i].Address == term.Address {
			s.terminals[i] = term
			return
		}
	}
	s.terminals = append(s.terminals, term)
}

func (s *Screen) findTerminal(address string) herdr.Terminal {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, term := range s.terminals {
		if term.Address == address {
			return term
		}
	}
	return herdr.Terminal{Address: address, State: "live"}
}

func (s *Screen) viewDetailForAddress(c *ui.Context, addr string) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)
	term := s.findTerminal(addr)
	st := term.EffectiveStatus()

	s.mu.Lock()
	output := s.detailOutput
	readMeta := s.detailRead
	detailBusy := s.detailBusy
	detailErr := s.detailError
	detailNotice := s.detailNotice
	detailNoticeTone := s.detailNoticeTone
	attMode := s.attachMode
	attActive := s.attach != nil
	attObserve := s.attach != nil && s.attach.Observe()
	wantBottom := s.detailScrollBottom
	s.detailScrollBottom = false
	s.mu.Unlock()
	actionBusy := s.isBusy(addr)

	if wantBottom {
		s.detailScroll.Y = math.MaxFloat32
	}

	plateCol := theme.TerminalPlateColors(t)
	lineCount := countTerminalLines(output)
	var (
		blockedMsg      string
		highRiskBlocked bool
	)

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		// Compact terminal identity & transport control header (no duplicate back button;
		// Shell's top bar owns single-tap back navigation on /live/terminals/{address...}).
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(10, 16, 10, 16).Gap(8).Shrink(0).
				BorderWidth(0, 0, 0.5, 0).BorderColor(ex.Divider).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, term.DisplayName()).FontSize(16.5).FontWeight(700).LetterSpacing(-0.2).TextColor(t.Text).MaxLines(1)
						meta := term.EffectiveApp() + " · " + s.machineLabel(term.EffectiveMachine())
						if cwd := term.EffectiveCwd(); cwd != "" {
							meta += " · " + cwd
						}
						ui.Text(c, meta).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
					})
					components.StatusDotPill(c, i18n.StatusLabel(st.State), statusTone(st.State))
				})

				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
					// Live Attach toggle button (shows luminous dot when actively streaming/polling).
					streamLbl := i18n.T("terminals.detail.attach_btn")
					if attActive {
						streamLbl = i18n.T("terminals.detail.detach_btn")
					}
					liveDisabled := term.IsFinished()
					liveBg := ex.MutedBg
					liveFg := t.Text
					if liveDisabled {
						liveBg, liveFg, _ = DisabledButtonColors(t)
					} else if attActive {
						liveBg = t.Accent
						liveFg = t.AccentText
					}
					liveBtn := ui.Row(c.Key("detail_live_toggle")).MinHeight(theme.TouchTarget).Padding(6, 14).Radius(999).
						Background(liveBg).AlignItems(ui.Center).Justify(ui.Center).Gap(6).Shrink(0).
						Role(ui.RoleButton).Label(streamLbl).Checked(attActive).Disabled(liveDisabled)
					if !liveDisabled && liveBtn.Pressed() {
						liveBtn.Scale(0.97, 0.97)
					}
					liveBtn.Children(func() {
						if attActive {
							dot := t.Success
							if attMode == herdr.AttachModePolling {
								dot = ex.Info
							}
							ui.Box(c).Size(6, 6).Radius(3).Background(dot).Shrink(0)
						}
						ui.Text(c, streamLbl).FontSize(12.5).FontWeight(600).TextColor(liveFg).NoWrap()
					})
					if liveBtn.Clicked() {
						components.HapticLight()
						if attActive {
							s.stopAttach()
						} else {
							s.startLiveAttach(addr)
						}
					}

					ui.Spacer(c)

					// Jump to confined Workspace Inspector when terminal is local and Companion mode is active.
					if s.deps.OnOpenWorkspace != nil && strings.TrimSpace(term.EffectiveCwd()) != "" &&
						(term.EffectiveMachine() == "" || term.EffectiveMachine() == "local") {
						clNow, _, _ := s.activeClient()
						if clNow != nil && clNow.API() != nil && clNow.API().Mode() == api.AuthModeCompanion {
							wsBg := ex.MutedBg
							wsBtn := ui.Row(c.Key("detail_open_ws")).Size(theme.TouchTarget, theme.TouchTarget).
								AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
								Role(ui.RoleButton).Label(i18n.T("ws.open_from_term"))
							if wsBtn.Pressed() {
								wsBg = t.SurfacePressed
							}
							wsBtn.Children(func() {
								ui.Row(c).Size(34, 34).Radius(17).Background(wsBg).
									AlignItems(ui.Center).Justify(ui.Center).Children(func() {
									theme.IconBox(c, 15, t.TextMuted, theme.IconFolder)
								})
							})
							if wsBtn.Clicked() {
								components.HapticLight()
								s.deps.OnOpenWorkspace(term.EffectiveCwd())
							}
						}
					}

					refBtn := components.CompactSecondaryButton(c, i18n.T("common.refresh"), theme.IconRefresh, detailBusy)
					refBtn.MinHeight(theme.TouchTarget)
					if refBtn.Clicked() {
						components.HapticLight()
						go s.refreshDetailSnapshot(context.Background(), addr)
					}
				})

				// Contextual OSC 7501 approval or working progress banner.
				if term.IsBlocked() {
					blockedMsg = strings.TrimSpace(st.Msg)
					if blockedMsg == "" {
						blockedMsg = i18n.T("terminals.blocked.prompt_fallback")
					}
					ui.Column(c).FillWidth().Padding(11, 13).Radius(14).Background(ex.MutedBg).Gap(3).Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
							ui.Text(c, i18n.T("terminals.detail.blocked_label")).FontSize(11).FontWeight(600).TextColor(ex.BrandText)
							if kind := strings.TrimSpace(st.Kind); kind != "" {
								if kindLbl := i18n.TerminalBlockKindLabel(kind); kindLbl != "" {
									components.StatusPill(c, kindLbl, components.ToneInfo)
								}
							}
						})
						ui.Text(c, blockedMsg).FontSize(13).FontWeight(600).LineHeight(1.35).TextColor(t.Text).MaxLines(3)
					})
					// Scenario C: On-device commute risk triage strip on terminal detail blocked prompt.
					var triageRisk edgemodel.RiskLevel
					if s.deps.Store != nil && s.deps.Store.Snapshot().Prefs.EdgeAI.DecisionTriageEnabled() {
						if em := s.deps.Store.EdgeModel(); em != nil {
							if triage, err := em.TriageHerdrPrompt(context.Background(), term.DisplayName(), term.EffectiveApp(), st.Kind, blockedMsg, st.Detail, term.EffectiveCwd()); err == nil {
								triageRisk = triage.Risk
								components.EdgeTriageStrip(c, triage)
							}
						}
					}
					highRiskBlocked = triageRisk == edgemodel.RiskHigh || isHighRiskTerminalPrompt(st.Kind, blockedMsg, st.Detail)
				} else if pct, hasProg := st.ProgressPercent(); hasProg && !term.IsFinished() {
					ui.Column(c).FillWidth().Padding(10, 12).Radius(14).Background(ex.MutedBg).Gap(6).Children(func() {
						if msg := strings.TrimSpace(st.Msg); msg != "" {
							ui.Text(c, msg).FontSize(12).FontWeight(500).TextColor(t.Text).MaxLines(1)
						}
						ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
							ui.Progress(c, float64(pct)/100.0).Grow(1).Basis(0).Height(4)
							ui.Text(c, fmt.Sprintf("%d%%", pct)).FontSize(11.5).FontWeight(600).TextColor(ex.Info).NoWrap()
						})
					})
				}

				if detailNotice != "" {
					components.StatusBanner(c, detailNoticeTone, detailNotice, i18n.T("common.ok"), func() {
						s.mu.Lock()
						s.detailNotice = ""
						s.mu.Unlock()
					})
				}
				if detailErr != "" {
					components.ErrorInline(c, detailErr, func() {
						go s.refreshDetailSnapshot(context.Background(), addr)
					})
				}
				if readMeta != nil && !readMeta.Complete && strings.TrimSpace(readMeta.Why) != "" {
					components.StatusBanner(c, components.ToneWarning, i18n.Tf("terminals.detail.partial_hint", map[string]any{
						"how": readMeta.How,
						"why": readMeta.Why,
					}), "", nil)
				}
			})
		})

		// Monospace screen & scrollback plate with integrated toolbar (stream beacon, wrap/scroll, jump-to-bottom).
		ui.Box(c).FillWidth().Grow(1).Basis(0).Padding(10, 14, 10, 14).Children(func() {
			frame := ui.Column(c).Fill().Background(plateCol.Bg).Radius(18).Border(0.5, plateCol.Border).Clip()
			if m.ReadableMaxWidth > 0 {
				frame.MaxWidth(m.ReadableMaxWidth).AlignSelf(ui.Center)
			}
			frame.Children(func() {
				// Dark plate header: slim stream status strip + >=44pt touch-target toolbar
				// with right-edge horizontal scroll fade cue on narrow viewports.
				ui.Column(c).FillWidth().Background(plateCol.HeaderBg).
					BorderWidth(0, 0, 0.75, 0).BorderColor(plateCol.Border).Shrink(0).Children(func() {
					ui.Row(c).FillWidth().Padding(6, 10, 0, 10).Gap(6).AlignItems(ui.Center).Children(func() {
						dotCol := plateCol.Muted
						switch attMode {
						case herdr.AttachModeWebSocket:
							dotCol = theme.TerminalStatusOnline
						case herdr.AttachModePolling:
							dotCol = theme.TerminalStatusPolling
						}
						ui.Box(c).Size(7, 7).Radius(3.5).Background(dotCol).Shrink(0)
						ui.Text(c, streamModeLabel(attMode)).FontSize(11.5).FontWeight(600).TextColor(plateCol.Ink).NoWrap()
						if lineCount > 0 {
							ui.Text(c, "· "+i18n.Tf("terminals.detail.lines_count", map[string]any{"count": lineCount})).
								FontSize(11).TextColor(plateCol.Muted).NoWrap()
						}
					})

					toolbarScroll := ui.ScrollHorizontal(c.Key("plate_toolbar_" + addr)).FillWidth().TrackScroll(&s.plateToolbarScroll)
					if s.plateToolbarScroll.MaxX > 2 && s.plateToolbarScroll.X < s.plateToolbarScroll.MaxX-2 {
						hdrBg := plateCol.HeaderBg
						toolbarScroll.DrawOver(func(p *ui.Painter, r ui.Rect) {
							p.Fill(ui.Rect{X: r.X + r.W - 18, Y: r.Y, W: 18, H: r.H}, hdrBg.Alpha(0.65), 0)
							p.Fill(ui.Rect{X: r.X + r.W - 8, Y: r.Y, W: 8, H: r.H}, hdrBg.Alpha(0.92), 0)
						})
					}
					toolbarScroll.Children(func() {
						ui.Row(c).Padding(0, 8).Gap(5).AlignItems(ui.Center).Children(func() {
							if attActive && attMode == herdr.AttachModeWebSocket {
								modeLbl := i18n.T("terminals.detail.mode_interactive")
								if attObserve {
									modeLbl = i18n.T("terminals.detail.mode_observe")
								}
								modeBtn := plateToolbarButton(c, "plate_mode_toggle", modeLbl, modeLbl, attObserve, plateCol)
								if modeBtn.Clicked() {
									components.HapticLight()
									nextObserve := !attObserve
									go func() {
										s.mu.Lock()
										att := s.attach
										s.mu.Unlock()
										if att != nil {
											if err := att.SetMode(context.Background(), nextObserve); err != nil {
												s.mu.Lock()
												if s.attachAddr == addr {
													s.detailError = presentHerdrError(err)
												}
												s.mu.Unlock()
											}
											s.notify()
										}
									}()
								}
							}

							// Scrollback depth cycler (120L -> 500L -> 2000L).
							curDepth := s.currentReadLines()
							depthLbl := i18n.Tf("terminals.detail.depth_lines", map[string]any{"count": curDepth})
							depthBtn := plateToolbarButton(c, "plate_depth_cycle", depthLbl, depthLbl, false, plateCol)
							if depthBtn.Clicked() {
								components.HapticLight()
								nextDepth := nextScrollbackDepth(curDepth)
								s.mu.Lock()
								s.detailReadLines = nextDepth
								s.mu.Unlock()
								go s.refreshDetailSnapshotLines(context.Background(), addr, nextDepth)
							}

							// Output search toggle pill.
							searchLbl := i18n.T("terminals.detail.search_btn")
							searchBtn := plateToolbarButton(c, "plate_search_toggle", searchLbl, searchLbl, s.detailSearchOpen, plateCol)
							if searchBtn.Clicked() {
								components.HapticLight()
								s.detailSearchOpen = !s.detailSearchOpen
								if !s.detailSearchOpen {
									s.detailSearchQuery = ""
								}
							}

							// Wrap vs horizontal-pan toggle.
							wrapLbl := i18n.T("terminals.detail.wrap_off")
							if s.detailWrap {
								wrapLbl = i18n.T("terminals.detail.wrap_on")
							}
							wrapBtn := plateToolbarButton(c, "plate_wrap_toggle", wrapLbl, wrapLbl, s.detailWrap, plateCol)
							if wrapBtn.Clicked() {
								components.HapticLight()
								s.detailWrap = !s.detailWrap
								s.detailScroll.X = 0
							}

							// Quick jump-to-bottom pill.
							bottomLbl := i18n.T("terminals.detail.jump_bottom")
							botBtn := plateToolbarButton(c, "plate_jump_bottom", "\u2193 "+bottomLbl, bottomLbl, false, plateCol)
							if botBtn.Clicked() {
								components.HapticLight()
								s.detailScroll.Y = math.MaxFloat32
								s.detailScroll.X = 0
							}

							// Share sanitized terminal output pill.
							if strings.TrimSpace(output) != "" {
								shareLbl := i18n.T("ws.share_btn")
								shareBtn := plateToolbarButton(c, "plate_share_output", shareLbl, shareLbl, false, plateCol)
								if shareBtn.Clicked() {
									components.HapticLight()
									snapOut := output
									go func() {
										if err := mygo.Share(mygo.ShareOptions{Text: snapOut}); err != nil {
											if errors.Is(err, errors.ErrUnsupported) {
												s.toast(i18n.T("connect.share_unavailable"))
											} else {
												s.toast(i18n.Tf("connect.share_failed", map[string]any{"err": err.Error()}))
											}
										} else {
											s.toast(i18n.T("terminals.detail.output_shared"))
										}
									}()
								}
							}
						})
					})
				})

				// Optional inline terminal output search filter strip.
				displayedOutput := output
				if s.detailSearchOpen {
					filteredOut, matchCount := filterTerminalOutputLines(output, s.detailSearchQuery)
					if strings.TrimSpace(s.detailSearchQuery) != "" {
						displayedOutput = filteredOut
					}
					ui.Row(c).FillWidth().Background(plateCol.HeaderBg).Padding(5, 10).Gap(6).
						AlignItems(ui.Center).BorderWidth(0, 0, 0.75, 0).BorderColor(plateCol.Border).Shrink(0).Children(func() {
						ui.TextInput(c.Key("plate_search_input_"+addr), &s.detailSearchQuery).Grow(1).Basis(0).MinHeight(36).
							Placeholder(i18n.T("terminals.detail.search_placeholder")).
							Label(i18n.T("terminals.detail.search_btn"))
						if strings.TrimSpace(s.detailSearchQuery) != "" {
							ui.Text(c, i18n.Tf("ws.file.filter_matches", map[string]any{"count": matchCount})).
								FontSize(11).FontWeight(600).TextColor(plateCol.Muted).NoWrap()
						}
					})
				}

				// Terminal scrollback content: ScrollBoth + NoWrap by default for zero mangled lines on 390px.
				if strings.TrimSpace(displayedOutput) == "" {
					emptyMsg := i18n.T("terminals.detail.screen_empty")
					if s.detailSearchOpen && strings.TrimSpace(s.detailSearchQuery) != "" {
						emptyMsg = i18n.T("ws.file.filter_no_matches")
					}
					ui.Column(c).FillWidth().Grow(1).Basis(0).Padding(12, 12).Children(func() {
						ui.Text(c, emptyMsg).Font("monospace").FontSize(11.5).TextColor(plateCol.Muted)
					})
				} else if s.detailWrap {
					ui.Scroll(c.Key("term_screen_wrap_" + addr)).FillWidth().Grow(1).Basis(0).TrackScroll(&s.detailScroll).Children(func() {
						ui.Column(c).FillWidth().Padding(10, 12, 14, 12).Children(func() {
							ui.Text(c, displayedOutput).Font("monospace").FontSize(11.5).LineHeight(1.48).TextColor(plateCol.Ink)
						})
					})
				} else {
					scrollBox := ui.ScrollBoth(c.Key("term_screen_both_" + addr)).FillWidth().Grow(1).Basis(0).TrackScroll(&s.detailScroll)
					if s.detailScroll.MaxX > 2 && s.detailScroll.X < s.detailScroll.MaxX-2 {
						bgCol := plateCol.Bg
						scrollBox.DrawOver(func(p *ui.Painter, r ui.Rect) {
							// Subtle right-edge scroll cue when wide terminal lines pan horizontally.
							p.Fill(ui.Rect{X: r.X + r.W - 14, Y: r.Y, W: 14, H: r.H}, bgCol.Alpha(0.65), 0)
							p.Fill(ui.Rect{X: r.X + r.W - 6, Y: r.Y, W: 6, H: r.H}, bgCol.Alpha(0.90), 0)
						})
					}
					scrollBox.Children(func() {
						ui.Column(c).Padding(10, 16, 14, 12).Children(func() {
							ui.Text(c, displayedOutput).Font("monospace").FontSize(11.5).LineHeight(1.48).TextColor(plateCol.Ink).NoWrap()
						})
					})
				}
			})
		})

		// Bottom live control dock: >=44pt quick keys + prompt composer + confirmed Interrupt / Kill / Remove.
		ui.Column(c).FillWidth().Background(t.Surface).Padding(9, 12, 11, 12).Gap(8).Shrink(0).
			BorderWidth(0.5, 0, 0, 0).BorderColor(ex.Divider).Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Gap(8).Children(func() {
					// Quick key row (>=44pt height & width; fits Enter, Esc, y, n, Ctrl+C, Up, Down unclipped on 390px,
					// with a subtle right-edge fade cue signaling Tab and More keys).
					// High-risk blocked prompts drop primary emphasis on Enter and require ActionSheet confirmation,
					// and Ctrl+C always routes through the Interrupt confirmation sheet to prevent accidental graze kills.
					detailKeys := []struct {
						label   string
						key     string
						primary bool
					}{
						{"Enter", "enter", term.IsBlocked() && !highRiskBlocked},
						{"Esc", "esc", false},
						{"y", "y", false},
						{"n", "n", false},
						{"Ctrl+C", "ctrl+c", false},
						{"\u2191", "up", false},
						{"\u2193", "down", false},
						{"Tab", "tab", false},
					}
					keysScroll := ui.ScrollHorizontal(c.Key("detail_quick_keys_" + addr)).FillWidth().TrackScroll(&s.detailKeysScroll)
					if s.detailKeysScroll.MaxX > 2 && s.detailKeysScroll.X < s.detailKeysScroll.MaxX-2 {
						dockBg := t.Surface
						keysScroll.DrawOver(func(p *ui.Painter, r ui.Rect) {
							p.Fill(ui.Rect{X: r.X + r.W - 10, Y: r.Y, W: 10, H: r.H}, dockBg.Alpha(0.55), 0)
							p.Fill(ui.Rect{X: r.X + r.W - 4, Y: r.Y, W: 4, H: r.H}, dockBg.Alpha(0.88), 0)
						})
					}
					keysScroll.Children(func() {
						ui.Row(c).Gap(4).Padding(1, 1).Children(func() {
							for _, dk := range detailKeys {
								dk := dk
								btn := quickKeyButton(c, "dk_"+dk.key, dk.label, dk.primary, actionBusy || term.IsFinished())
								if btn.Clicked() {
									switch {
									case dk.key == "enter" && highRiskBlocked:
										components.HapticWarning()
										s.highRiskTermAddr = addr
										s.highRiskTermName = term.DisplayName()
										s.highRiskPrompt = blockedMsg
										s.highRiskConfirmOpen = true
									case dk.key == "ctrl+c":
										components.HapticWarning()
										s.confirmTargetAdr = addr
										s.confirmTargetNm = term.DisplayName()
										s.interruptConfirmOpen = true
									default:
										s.detailSendKeysAsync(addr, term.DisplayName(), dk.key, dk.label)
									}
								}
							}
							moreBtn := quickKeyButton(c, "dk_more_toggle", i18n.T("terminals.detail.more_keys_btn"), s.detailMoreKeysOpen, actionBusy || term.IsFinished())
							if moreBtn.Clicked() {
								components.HapticLight()
								s.detailMoreKeysOpen = !s.detailMoreKeysOpen
							}
						})
					})

					if s.detailMoreKeysOpen {
						extraKeys := []struct {
							label string
							key   string
						}{
							{"Ctrl+D", "ctrl+d"},
							{"Ctrl+Z", "ctrl+z"},
							{"Ctrl+L", "ctrl+l"},
							{"Shift+Tab", "shift+tab"},
							{"\u2190", "left"},
							{"\u2192", "right"},
							{"PgUp", "pageup"},
							{"PgDn", "pagedown"},
							{"Space", "space"},
						}
						ui.ScrollHorizontal(c).FillWidth().Children(func() {
							ui.Row(c).Gap(5).Padding(1, 1).Children(func() {
								for _, ek := range extraKeys {
									ek := ek
									btn := quickKeyButton(c, "dek_"+ek.key, ek.label, false, actionBusy || term.IsFinished())
									if btn.Clicked() {
										s.detailSendKeysAsync(addr, term.DisplayName(), ek.key, ek.label)
									}
								}
							})
						})
					}

					// >=44pt Prompt composer row.
					ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
						ui.TextInput(c.Key("detail_prompt_"+addr), &s.detailPrompt).Grow(1).Basis(0).MinHeight(44).
							Placeholder(i18n.T("terminals.detail.prompt_placeholder")).
							Label(i18n.T("terminals.detail.prompt_a11y")).
							Disabled(actionBusy || term.IsFinished())
						sendLbl := i18n.T("terminals.blocked.send_btn")
						if actionBusy {
							sendLbl = i18n.T("terminals.sending")
						}
						sendBtn := sendTouchButton(c, "detail_send_"+addr, sendLbl, actionBusy || term.IsFinished() || strings.TrimSpace(s.detailPrompt) == "")
						if sendBtn.Clicked() {
							txt := strings.TrimSpace(s.detailPrompt)
							if txt != "" {
								s.detailSendPromptAsync(term, txt)
							}
						}
					})

					// >=44pt Lifecycle controls: Interrupt + Kill (live) or Remove (finished), all ActionSheet-confirmed.
					ui.Row(c).FillWidth().Gap(8).Children(func() {
						if !term.IsFinished() {
							intBtn := components.SecondaryTouchButton(c, i18n.T("terminals.detail.interrupt_btn"), actionBusy)
							intBtn.Grow(1).Basis(0)
							if intBtn.Clicked() {
								components.HapticLight()
								s.confirmTargetAdr = addr
								s.confirmTargetNm = term.DisplayName()
								s.interruptConfirmOpen = true
							}
							killBtn := components.DangerTouchButton(c, i18n.T("terminals.detail.kill_btn"), actionBusy)
							killBtn.Grow(1).Basis(0)
							if killBtn.Clicked() {
								components.HapticLight()
								s.confirmTargetAdr = addr
								s.confirmTargetNm = term.DisplayName()
								s.killConfirmOpen = true
							}
						} else {
							rmBtn := components.DangerTouchButton(c, i18n.T("terminals.detail.remove_btn"), actionBusy)
							rmBtn.FillWidth()
							if rmBtn.Clicked() {
								components.HapticLight()
								s.confirmTargetAdr = addr
								s.confirmTargetNm = term.DisplayName()
								s.rmConfirmOpen = true
							}
						}
					})
				})
			})
		})
	})
}

func plateToolbarButton(c *ui.Context, keyID, displayLabel, a11yLabel string, checked bool, plateCol theme.TerminalPalette) ui.Element {
	btn := ui.Row(c.Key(keyID)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(a11yLabel).Checked(checked)
	if btn.Pressed() {
		btn.Scale(0.96, 0.96)
	}
	btn.Children(func() {
		pill := ui.Row(c).Height(28).Padding(0, 11).Radius(999).Background(plateCol.PillBg).
			AlignItems(ui.Center).Justify(ui.Center)
		if checked {
			pill.Border(0.75, plateCol.Ink.Alpha(0.35))
		}
		pill.Children(func() {
			ui.Text(c, displayLabel).FontSize(11).FontWeight(600).TextColor(plateCol.Ink).NoWrap()
		})
	})
	return btn
}

func streamModeLabel(mode herdr.AttachMode) string {
	switch mode {
	case herdr.AttachModeWebSocket:
		return i18n.T("terminals.detail.stream_ws")
	case herdr.AttachModePolling:
		return i18n.T("terminals.detail.stream_poll")
	default:
		return i18n.T("terminals.detail.stream_off")
	}
}

func countTerminalLines(text string) int {
	trimmed := strings.TrimRight(text, "\n")
	if trimmed == "" {
		return 0
	}
	return strings.Count(trimmed, "\n") + 1
}

func nextScrollbackDepth(cur int) int {
	switch {
	case cur < 400:
		return 500
	case cur < 1500:
		return 2000
	default:
		return herdr.DefaultReadLines
	}
}

func filterTerminalOutputLines(output, query string) (string, int) {
	needle := strings.ToLower(strings.TrimSpace(query))
	if needle == "" {
		return output, countTerminalLines(output)
	}
	lines := strings.Split(strings.TrimRight(output, "\n"), "\n")
	var matched []string
	for _, line := range lines {
		if strings.Contains(strings.ToLower(line), needle) {
			matched = append(matched, line)
		}
	}
	return strings.Join(matched, "\n"), len(matched)
}

func (s *Screen) detailSendPromptAsync(term herdr.Terminal, text string) {
	cl, _, _ := s.activeClient()
	if cl == nil {
		return
	}
	address := term.Address
	displayName := term.DisplayName()
	forceBlocked := term.IsBlocked()
	if !s.trySetBusy(address) {
		return
	}
	components.HapticLight()
	go func() {
		s.mu.Lock()
		att := s.attach
		attMode := s.attachMode
		s.mu.Unlock()

		var err error
		if !forceBlocked && att != nil && attMode == herdr.AttachModeWebSocket {
			err = att.Send(context.Background(), text)
		} else {
			req := herdr.SendRequest{Address: address, Text: text}
			if forceBlocked {
				req.If = "blocked"
				req.Force = true
				if term.Turn > 0 {
					turn := term.Turn
					req.Turn = &turn
				}
			}
			_, err = cl.Send(context.Background(), req)
		}
		s.clearBusy(address)
		if err != nil {
			components.HapticWarning()
			if errors.Is(err, herdr.ErrPreconditionFailed) {
				staleMsg := i18n.Tf("terminals.toast.cas_stale", map[string]any{"name": displayName})
				s.mu.Lock()
				s.detailNotice = staleMsg
				s.detailNoticeTone = components.ToneWarning
				s.detailError = ""
				s.mu.Unlock()
				s.toast(staleMsg)
				s.refreshDetailSnapshot(context.Background(), address)
				s.Refresh(context.Background())
				return
			}
			s.mu.Lock()
			s.detailError = presentHerdrError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		components.HapticSuccess()
		s.mu.Lock()
		s.detailError = ""
		s.detailScrollBottom = true
		if forceBlocked {
			s.detailNotice = i18n.Tf("terminals.toast.delivered", map[string]any{"name": displayName})
			s.detailNoticeTone = components.ToneSuccess
		}
		s.mu.Unlock()
		s.enqueueUI(func() {
			s.detailPrompt = ""
		})
		if forceBlocked {
			s.toast(i18n.Tf("terminals.toast.delivered", map[string]any{"name": displayName}))
		} else {
			s.toast(i18n.Tf("terminals.toast.sent", map[string]any{"name": displayName}))
		}
		if forceBlocked || attMode != herdr.AttachModeWebSocket {
			s.refreshDetailSnapshot(context.Background(), address)
		}
		if forceBlocked {
			s.Refresh(context.Background())
		}
	}()
}

func (s *Screen) detailSendKeysAsync(address, displayName, key, label string) {
	s.mu.Lock()
	att := s.attach
	attMode := s.attachMode
	s.mu.Unlock()

	if att != nil && attMode == herdr.AttachModeWebSocket {
		if !s.trySetBusy(address) {
			return
		}
		components.HapticLight()
		go func() {
			err := att.Keys(context.Background(), key)
			s.clearBusy(address)
			if err != nil {
				components.HapticWarning()
				s.mu.Lock()
				s.detailError = presentHerdrError(err)
				s.mu.Unlock()
				s.notify()
				return
			}
			components.HapticSuccess()
			s.toast(i18n.Tf("terminals.toast.keys_sent", map[string]any{"key": label, "name": displayName}))
		}()
		return
	}
	s.sendKeysAsync(address, displayName, []string{key}, label)
}

func (s *Screen) interruptTerminalAsync(address, displayName string) {
	cl, _, _ := s.activeClient()
	if cl == nil {
		return
	}
	if !s.trySetBusy(address) {
		return
	}
	components.HapticWarning()
	go func() {
		_, err := cl.Interrupt(context.Background(), herdr.InterruptRequest{Address: address, Timeout: 10})
		s.clearBusy(address)
		if err != nil {
			s.mu.Lock()
			s.detailError = presentHerdrError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		s.toast(i18n.Tf("terminals.toast.interrupted", map[string]any{"name": displayName}))
		s.refreshDetailSnapshot(context.Background(), address)
		s.Refresh(context.Background())
	}()
}

func (s *Screen) killTerminalAsync(address, displayName string) {
	cl, _, _ := s.activeClient()
	if cl == nil {
		return
	}
	if !s.trySetBusy(address) {
		return
	}
	components.HapticWarning()
	go func() {
		_, err := cl.Kill(context.Background(), address)
		s.clearBusy(address)
		if err != nil {
			s.mu.Lock()
			s.detailError = presentHerdrError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		s.stopAttach()
		s.toast(i18n.Tf("terminals.toast.killed", map[string]any{"name": displayName}))
		s.refreshDetailSnapshot(context.Background(), address)
		s.Refresh(context.Background())
	}()
}

func (s *Screen) removeTerminalAsync(address, displayName string) {
	cl, _, _ := s.activeClient()
	if cl == nil {
		return
	}
	if !s.trySetBusy(address) {
		return
	}
	components.HapticWarning()
	go func() {
		_, err := cl.Remove(context.Background(), address)
		s.clearBusy(address)
		if err != nil {
			s.mu.Lock()
			s.detailError = presentHerdrError(err)
			s.mu.Unlock()
			s.notify()
			return
		}
		s.toast(i18n.Tf("terminals.toast.removed", map[string]any{"name": displayName}))
		s.enqueueUI(func() {
			s.exitDetail()
			if s.deps.OnCloseTerminal != nil {
				s.deps.OnCloseTerminal()
			}
		})
		s.Refresh(context.Background())
	}()
}

func (s *Screen) viewInterruptConfirmSheet(c *ui.Context) {
	addr := s.confirmTargetAdr
	name := s.confirmTargetNm
	components.ActionSheet(c, &s.interruptConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.Tf("terminals.detail.interrupt_title", map[string]any{"name": name}),
		Message: i18n.T("terminals.detail.interrupt_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("terminals.detail.interrupt_confirm"),
		Destructive: true,
		OnTap: func() {
			s.interruptTerminalAsync(addr, name)
		},
	})
}

func (s *Screen) viewKillConfirmSheet(c *ui.Context) {
	addr := s.confirmTargetAdr
	name := s.confirmTargetNm
	components.ActionSheet(c, &s.killConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.Tf("terminals.detail.kill_title", map[string]any{"name": name}),
		Message: i18n.T("terminals.detail.kill_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("terminals.detail.kill_confirm"),
		Destructive: true,
		OnTap: func() {
			s.killTerminalAsync(addr, name)
		},
	})
}

func (s *Screen) viewRemoveConfirmSheet(c *ui.Context) {
	addr := s.confirmTargetAdr
	name := s.confirmTargetNm
	components.ActionSheet(c, &s.rmConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.Tf("terminals.detail.remove_title", map[string]any{"name": name}),
		Message: i18n.T("terminals.detail.remove_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("terminals.detail.remove_confirm"),
		Destructive: true,
		OnTap: func() {
			s.removeTerminalAsync(addr, name)
		},
	})
}
