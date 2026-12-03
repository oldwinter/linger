package shell

import (
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type edgeAssistTurn struct {
	Question      string
	Answer        edgemodel.EmergencyAnswer
	HandoffQueued bool
	RelayedNow    bool
}

// OpenEdgeAssistant opens the Scenario E offline "Mini Emergency Another Me" sheet.
func (s *Shell) OpenEdgeAssistant() {
	s.store.EnqueueUI(func() {
		s.edgeAssistOpen = true
	})
}

// AskEdgeAssistant submits a question directly to Mini Emergency Another Me (for UI & tests).
func (s *Shell) AskEdgeAssistant(question string) {
	s.askEdgeAssistantWithSource(question, "")
}

func (s *Shell) askEdgeAssistantWithSource(question, sourceHint string) {
	q := strings.TrimSpace(question)
	if q == "" {
		return
	}
	s.mu.Lock()
	if s.edgeAssistBusy {
		s.mu.Unlock()
		return
	}
	s.edgeAssistBusy = true
	ctx := s.shellCtx
	s.mu.Unlock()
	s.store.Notify()

	go func() {
		ans, err := s.store.AskOfflineEmergencyWithSource(ctx, q, sourceHint)
		s.mu.Lock()
		s.edgeAssistBusy = false
		if err != nil {
			s.edgeAssistErr = api.PresentError(err)
		} else {
			s.edgeAssistErr = ""
			s.edgeAssistTurns = append([]edgeAssistTurn{{Question: q, Answer: ans}}, s.edgeAssistTurns...)
		}
		s.mu.Unlock()
		s.store.EnqueueUI(func() {
			if err == nil {
				s.edgeAssistDraft = ""
			}
		})
		s.store.Notify()
	}()
}

func (s *Shell) queueTurnHandoffAsync(idx int) {
	s.mu.Lock()
	if idx < 0 || idx >= len(s.edgeAssistTurns) || s.edgeAssistHandoffBusy {
		s.mu.Unlock()
		return
	}
	turn := s.edgeAssistTurns[idx]
	s.edgeAssistHandoffBusy = true
	ctx := s.shellCtx
	s.mu.Unlock()
	s.store.Notify()

	go func() {
		relayedNow, err := s.store.QueueEmergencyHandoff(ctx, turn.Question, turn.Answer.HandoffMarkdown)
		s.mu.Lock()
		s.edgeAssistHandoffBusy = false
		if err != nil {
			s.edgeAssistErr = api.PresentError(err)
		} else {
			s.edgeAssistErr = ""
			if idx < len(s.edgeAssistTurns) && s.edgeAssistTurns[idx].Question == turn.Question {
				s.edgeAssistTurns[idx].HandoffQueued = true
				s.edgeAssistTurns[idx].RelayedNow = relayedNow
			}
		}
		s.mu.Unlock()
		if err == nil {
			components.HapticSuccess()
			if relayedNow {
				s.ShowToast(i18n.T("edge.assist.toast.relayed"))
			} else {
				s.ShowToast(i18n.T("edge.assist.toast.queued"))
			}
		}
		s.store.Notify()
	}()
}

func (s *Shell) viewEdgeAssistantSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	mobile.Sheet(c, &s.edgeAssistOpen, mobile.SheetOptions{
		Detents: []float32{0.80, 0.95},
		Label:   i18n.T("edge.assist.sheet_a11y"),
	}, func() {
		s.mu.Lock()
		busy := s.edgeAssistBusy
		handoffBusy := s.edgeAssistHandoffBusy
		assistErr := s.edgeAssistErr
		turns := append([]edgeAssistTurn(nil), s.edgeAssistTurns...)
		s.mu.Unlock()

		desktopOffline := snap.Phase != state.PhaseConnected || !snap.Online || snap.OfflineViewingCache

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, m.SheetMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(10, 16, 26, 16).Gap(12).Children(func() {
					// Header
					ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, i18n.T("edge.assist.title")).FontSize(18).Bold().TextColor(t.Text).MaxLines(1)
							ui.Text(c, i18n.T("edge.assist.subtitle")).FontSize(12).TextColor(t.TextMuted)
						})
						pillLbl := i18n.T("edge.assist.badge_grounded")
						pillTone := components.ToneBrand
						if desktopOffline {
							pillLbl = i18n.T("edge.assist.badge_desktop_asleep")
							pillTone = components.ToneWarning
						}
						components.StatusDotPill(c, pillLbl, pillTone)
					})

					// Local SQLite grounded knowledge counts + pending handoff counter.
					ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
						components.StatusPill(c, i18n.Tf("edge.assist.cache_counts", map[string]any{
							"memory":   snap.CacheStats.MemoryEntries,
							"wiki":     snap.CacheStats.WikiNodes,
							"routines": snap.CacheStats.Routines,
							"notes":    snap.CacheStats.PocketNotes,
						}), components.ToneNeutral)
						if snap.PendingHandoffs > 0 {
							components.StatusDotPill(c, i18n.Tf("edge.assist.handoffs_pending", map[string]any{"count": snap.PendingHandoffs}), components.ToneWarning)
						}
					})

					if !snap.Prefs.EdgeAI.Enabled {
						components.StatusBanner(c, components.ToneInfo, i18n.T("edge.assist.enable_prompt"), i18n.T("edge.assist.enable_btn"), func() {
							components.HapticLight()
							_ = s.store.SetEdgeAIEnabled(true)
						})
					}

					if assistErr != "" {
						components.StatusBanner(c, components.ToneDanger, assistErr, i18n.T("common.dismiss"), func() {
							s.mu.Lock()
							s.edgeAssistErr = ""
							s.mu.Unlock()
						})
					}

					// Quick one-hand commute prompt chips.
					quickPrompts := []struct {
						labelKey   string
						promptKey  string
						sourceHint string
					}{
						{"edge.assist.quick_routines_lbl", "edge.assist.quick_routines_q", "routine"},
						{"edge.assist.quick_notes_lbl", "edge.assist.quick_notes_q", "pocket_note"},
						{"edge.assist.quick_memory_lbl", "edge.assist.quick_memory_q", "memory"},
						{"edge.assist.quick_wiki_lbl", "edge.assist.quick_wiki_q", "wiki"},
					}
					ui.ScrollHorizontal(c).FillWidth().Children(func() {
						ui.Row(c).Gap(6).Padding(1, 1).Children(func() {
							for i, qp := range quickPrompts {
								qp := qp
								lbl := i18n.T(qp.labelKey)
								chipBg := t.Surface
								chip := ui.Row(c.Key(i)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
									AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
									Role(ui.RoleButton).Label(lbl).Disabled(busy)
								if chip.Pressed() {
									chipBg = t.SurfacePressed
								}
								chip.Children(func() {
									ui.Row(c).Height(30).Padding(0, 10).Radius(6).Background(chipBg).Border(0.75, ex.SubtleBorder).
										AlignItems(ui.Center).Children(func() {
										ui.Text(c, lbl).FontSize(12).FontWeight(500).TextColor(t.Text).NoWrap()
									})
								})
								if chip.Clicked() {
									components.HapticLight()
									q := i18n.T(qp.promptKey)
									s.edgeAssistDraft = q
									s.askEdgeAssistantWithSource(q, qp.sourceHint)
								}
							}
						})
					})

					// Question composer row.
					ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
						in := ui.TextInput(c.Key("edge_assist_input"), &s.edgeAssistDraft).Grow(1).Basis(0).MinHeight(theme.TouchTarget).
							Placeholder(i18n.T("edge.assist.input_placeholder")).
							Label(i18n.T("edge.assist.input_a11y")).
							Disabled(busy)
						if in.Submitted() && strings.TrimSpace(s.edgeAssistDraft) != "" {
							s.AskEdgeAssistant(s.edgeAssistDraft)
						}
						askLbl := i18n.T("edge.assist.ask_btn")
						if busy {
							askLbl = i18n.T("edge.assist.thinking")
						}
						askBtn := components.CompactPrimaryButton(c, askLbl, theme.IconSparkle, busy || strings.TrimSpace(s.edgeAssistDraft) == "")
						askBtn.MinHeight(theme.TouchTarget)
						if askBtn.Clicked() {
							components.HapticLight()
							s.AskEdgeAssistant(s.edgeAssistDraft)
						}
					})

					if len(turns) == 0 {
						components.EmptyState(c, theme.IconSparkle, i18n.T("edge.assist.empty_title"),
							i18n.T("edge.assist.empty_body"), "", nil)
					}

					// Grounded answers + one-tap structured handoff queueing.
					for idx, turn := range turns {
						idx := idx
						turn := turn
						card := ui.Column(c.Key(idx)).FillWidth().Background(t.Surface).Radius(10).Padding(12, 14).Gap(7)
						components.ApplyCardElevation(card, t)
						card.Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
								ui.Text(c, turn.Question).FontSize(14).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0)
								if turn.Answer.Grounded {
									components.StatusDotPill(c, i18n.Tf("edge.assist.sources_count", map[string]any{"count": len(turn.Answer.Citations)}), components.ToneSuccess)
								} else {
									components.StatusDotPill(c, i18n.T("edge.assist.ungrounded_badge"), components.ToneWarning)
								}
							})
							ui.Text(c, turn.Answer.Answer).FontSize(13).LineHeight(1.42).TextColor(t.Text)
							if len(turn.Answer.Citations) > 0 {
								ui.Row(c).FillWidth().Wrap().Gap(5).Children(func() {
									for _, cit := range turn.Answer.Citations {
										components.StatusPill(c, i18n.SearchSourceLabel(cit.SourceType)+": "+cit.Title, components.ToneInfo)
									}
								})
							}
							if turn.HandoffQueued {
								lbl := i18n.T("edge.assist.handoff_queued_pill")
								tone := components.ToneWarning
								if turn.RelayedNow {
									lbl = i18n.T("edge.assist.handoff_relayed_pill")
									tone = components.ToneSuccess
								}
								components.StatusDotPill(c, lbl, tone)
							} else {
								hqBtn := components.SecondaryTouchButton(c, i18n.T("edge.assist.queue_handoff_btn"), handoffBusy)
								hqBtn.FillWidth()
								if hqBtn.Clicked() {
									components.HapticLight()
									s.queueTurnHandoffAsync(idx)
								}
							}
						})
					}

					closeBtn := components.SecondaryTouchButton(c, i18n.T("common.close"), false)
					closeBtn.FillWidth()
					if closeBtn.Clicked() {
						s.edgeAssistOpen = false
					}
				})
			})
		})
	})
}
