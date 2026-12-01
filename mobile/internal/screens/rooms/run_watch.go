package rooms

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type trackedActivity struct {
	ID      string
	Kind    string
	Title   string
	Detail  string
	Outcome string
	Blocks  []api.AgentRuntimeActivityContentBlock
}

// ViewRunWatch renders the real-time streaming Agent Execution watcher for (roomID, runID).
func (ctl *Controller) ViewRunWatch(c *ui.Context, snap state.Snapshot, roomID, runID string) {
	t := c.Theme()
	ex := theme.Extra(t)
	events := ctl.store.RunPresentationEvents(runID)

	var runMeta *api.RoomRunStatus
	for i := range snap.ActiveRuns {
		if snap.ActiveRuns[i].RunID == runID {
			rCopy := snap.ActiveRuns[i]
			runMeta = &rCopy
			break
		}
	}

	// Fold incremental presentation events into live status, Plan, Activities, Output, and Unconfirmed Inputs.
	statusLabel := "working"
	statusDetail := ""
	statusTone := components.ToneInfo
	var planExplanation string
	var planSteps []api.AgentRuntimePlanStep
	var activities []*trackedActivity
	actByID := map[string]*trackedActivity{}
	var streamOut strings.Builder
	var unconfirmedCount int
	var failureCode string

	for _, ev := range events {
		switch ev.Type {
		case "working_status_changed":
			if ev.Stage != "" {
				statusLabel = ev.Stage
			} else if ev.Status != "" {
				statusLabel = ev.Status
			}
			statusDetail = ev.Title
			statusTone = components.ToneInfo
		case "stopped_status_changed":
			statusLabel = ev.Outcome
			statusDetail = ""
			if statusLabel == "" {
				statusLabel = "stopped"
			}
			if ev.Failure != nil && ev.Failure.Code != "" {
				failureCode = ev.Failure.Code
				statusTone = components.ToneDanger
			} else if statusLabel == "completed" || statusLabel == "succeeded" {
				statusTone = components.ToneSuccess
			} else {
				statusTone = components.ToneWarning
			}
			unconfirmedCount = len(ev.UnconfirmedInputIDs)
		case "plan_updated":
			planExplanation = ev.Explanation
			planSteps = ev.Steps
		case "activity_started":
			act := &trackedActivity{
				ID:     ev.ActivityID,
				Kind:   ev.Kind,
				Title:  ev.Title,
				Blocks: ev.ContentBlocks,
			}
			if act.ID == "" {
				act.ID = fmt.Sprintf("ord_%d", ev.Ordinal)
			}
			actByID[act.ID] = act
			activities = append(activities, act)
		case "activity_updated":
			if act, ok := actByID[ev.ActivityID]; ok {
				act.Detail = ev.Detail
			}
		case "activity_finished":
			if act, ok := actByID[ev.ActivityID]; ok {
				act.Outcome = ev.Outcome
				if len(ev.ContentBlocks) > 0 {
					act.Blocks = append(act.Blocks, ev.ContentBlocks...)
				}
			}
		case "presentation_output_created":
			if ev.OutputText != "" {
				if streamOut.Len() > 0 {
					streamOut.WriteString("\n\n")
				}
				streamOut.WriteString(ev.OutputText)
			}
		}
	}

	if runMeta != nil && runMeta.Status == "aborted" {
		statusLabel = "aborted"
		statusTone = components.ToneDanger
	}

	agentName := i18n.T("run.title")
	elapsed := i18n.T("run.live_pill")
	if runMeta != nil {
		if runMeta.Agent.DisplayName != "" {
			agentName = runMeta.Agent.DisplayName
		}
		elapsed = formatElapsed(runMeta.CreatedAt)
	}

	isLive := runMeta == nil || runMeta.Status == "active"

	ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
		ui.Column(c).FillWidth().Padding(12, 14, 24, 14).Gap(12).Children(func() {
			// Run Hero Card & Balanced Remote Controls
			hero := ui.Column(c).FillWidth().Background(t.Surface).Radius(18).Padding(16, 16).Gap(12)
			components.ApplyCardElevation(hero, t)
			hero.Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
					components.AvatarBadge(c, agentName, 40)
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, agentName).FontSize(16.5).FontWeight(600).LetterSpacing(-0.2).TextColor(t.Text).MaxLines(1)
						ui.Text(c, i18n.Tf("run.header", map[string]any{"id": runID, "status": elapsed})).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
					})
					components.StatusDotPill(c, i18n.StatusLabel(statusLabel), statusTone)
				})
				if statusDetail != "" {
					ui.Text(c, statusDetail).FontSize(13).LineHeight(1.35).TextColor(t.TextMuted)
				}
				if failureCode != "" {
					components.ErrorInline(c, i18n.Tf("run.failure_prefix", map[string]any{"err": failureCode}), nil)
				}
				ui.Row(c).FillWidth().Gap(8).Children(func() {
					syncBtn := components.SecondaryTouchButton(c, i18n.T("run.sync_events"), false)
					syncBtn.Grow(1).Basis(0).MinHeight(theme.TouchTarget)
					if syncBtn.Clicked() {
						go func() { _ = ctl.store.SyncRunPresentation(context.Background(), roomID, runID) }()
					}
					bgBtn := components.SecondaryTouchButton(c, i18n.T("run.background_tasks"), false)
					bgBtn.Grow(1).Basis(0).MinHeight(theme.TouchTarget)
					if bgBtn.Clicked() {
						ctl.openBackgroundTasks(roomID)
					}
				})
				histBtn := components.SecondaryTouchButton(c, i18n.T("run.history_btn"), false)
				histBtn.FillWidth().MinHeight(theme.TouchTarget)
				if histBtn.Clicked() {
					components.HapticLight()
					ctl.openRunHistory(roomID)
				}
				stopBtn := components.DangerTouchButton(c, i18n.T("run.stop_run"), runMeta != nil && runMeta.Status != "active")
				stopBtn.FillWidth().MinHeight(theme.TouchTarget)
				if stopBtn.Clicked() {
					ctl.mu.Lock()
					ctl.watchRoomID = roomID
					ctl.watchRunID = runID
					ctl.cancelConfirmOpen = true
					ctl.mu.Unlock()
				}
				if unconfirmedCount > 0 || (runMeta != nil && runMeta.Status != "active") {
					redeliverBtn := components.SecondaryTouchButton(c, i18n.T("run.redeliver_inputs"), false)
					redeliverBtn.FillWidth().MinHeight(theme.TouchTarget)
					if redeliverBtn.Clicked() {
						go func() { _ = ctl.store.RedeliverRunInputs(context.Background(), roomID, runID) }()
					}
				}
			})

			// Structured Plan Checklist (plan.updated) with sculpted step markers
			if len(planSteps) > 0 {
				components.SectionCard(c, i18n.T("run.plan_title"), planExplanation, nil, func() {
					ui.Column(c).FillWidth().Gap(10).Children(func() {
						for i, step := range planSteps {
							step := step
							ui.Row(c.Key(i)).FillWidth().AlignItems(ui.Center).Gap(10).Children(func() {
								ui.Box(c).Size(20, 20).Shrink(0).Draw(func(p *ui.Painter, r ui.Rect) {
									cx := r.X + r.W/2
									cy := r.Y + r.H/2
									switch step.Status {
									case "completed":
										p.Fill(r, t.Success, r.W/2)
										theme.IconCheck(p, ui.Rect{X: r.X + 4, Y: r.Y + 4, W: r.W - 8, H: r.H - 8}, ex.OnAvatar)
									case "in_progress":
										p.Fill(r, ex.Brand.Alpha(0.22), r.W/2)
										d := float32(8)
										p.Fill(ui.Rect{X: cx - d/2, Y: cy - d/2, W: d, H: d}, ex.Brand, d/2)
									default:
										var ring ui.Path
										ring.Circle(cx, cy, 7)
										p.StrokePath(&ring, 1.5, ex.TextSubtle)
									}
								})
								txtCol := t.Text
								weight := 500
								if step.Status == "completed" {
									txtCol = t.TextMuted
									weight = 400
								} else if step.Status == "in_progress" {
									weight = 600
								}
								ui.Text(c, step.Content).FontSize(13.5).FontWeight(weight).LineHeight(1.35).TextColor(txtCol).Grow(1).Basis(0)
							})
						}
					})
				})
			}

			// Expandable, Filterable & Searchable Tool / Activity Timeline
			allExpanded := len(activities) > 0
			if allExpanded {
				ctl.mu.Lock()
				for _, act := range activities {
					if !ctl.expandedActivities[act.ID] {
						allExpanded = false
						break
					}
				}
				ctl.mu.Unlock()
			}
			var actTrailing func()
			if len(activities) > 0 {
				actTrailing = func() {
					lbl := i18n.T("run.expand_all")
					if allExpanded {
						lbl = i18n.T("run.collapse_all")
					}
					btn := components.CompactSecondaryButton(c, lbl, nil, false)
					if btn.Clicked() {
						components.HapticLight()
						ctl.mu.Lock()
						for _, act := range activities {
							ctl.expandedActivities[act.ID] = !allExpanded
						}
						ctl.mu.Unlock()
					}
				}
			}
			components.SectionCard(c, i18n.Tf("run.activities_title", map[string]any{"count": len(activities)}), i18n.T("run.activities_subtitle"), actTrailing, func() {
				if len(activities) == 0 {
					ui.Text(c, i18n.T("run.activities_empty")).FontSize(13).TextColor(t.TextMuted)
					return
				}

				ui.Column(c).FillWidth().Gap(8).Children(func() {
					ui.TextInput(c.Key("run_act_search_"+runID), &ctl.runActivityQuery).FillWidth().MinHeight(42).
						Placeholder(i18n.T("run.activities_search_placeholder")).
						Label(i18n.T("run.activities_search_a11y"))
					if components.SegmentedControl(c, &ctl.runActivityFilter,
						i18n.T("run.filter.all"),
						i18n.T("run.filter.running"),
						i18n.T("run.filter.failed"),
						i18n.T("run.filter.commands")) {
						components.HapticLight()
					}
				})

				needle := strings.ToLower(strings.TrimSpace(ctl.runActivityQuery))
				filteredActs := make([]*trackedActivity, 0, len(activities))
				for _, act := range activities {
					if !matchesActivityFilter(act, ctl.runActivityFilter, needle) {
						continue
					}
					filteredActs = append(filteredActs, act)
				}
				if len(filteredActs) == 0 {
					ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Text(c, i18n.T("run.activities_filter_empty")).FontSize(12.5).TextColor(t.TextMuted).Grow(1).Basis(0)
						resetBtn := components.CompactSecondaryButton(c, i18n.T("live.runs.filter_reset"), nil, false)
						if resetBtn.Clicked() {
							ctl.runActivityFilter = 0
							ctl.runActivityQuery = ""
						}
					})
					return
				}

				ui.Column(c).FillWidth().Gap(8).Children(func() {
					for _, act := range filteredActs {
						act := act
						ctl.mu.Lock()
						expanded := ctl.expandedActivities[act.ID]
						ctl.mu.Unlock()

						tone := components.ToneBrand
						stateTxt := i18n.StatusLabel("running")
						if act.Outcome != "" {
							stateTxt = i18n.StatusLabel(act.Outcome)
							if act.Outcome == "succeeded" {
								tone = components.ToneSuccess
							} else {
								tone = components.ToneDanger
							}
						}

						box := ui.Column(c.Key(act.ID)).FillWidth().Padding(11, 12).Radius(12).Background(ex.MutedBg).
							Border(0.75, ex.SubtleBorder).Gap(6).Role(ui.RoleButton).Label(i18n.Tf("run.activity_a11y", map[string]any{"title": act.Title}))
						box.Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
								ui.Text(c, act.Title).FontSize(13.5).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
								components.StatusDotPill(c, stateTxt, tone)
							})
							if act.Detail != "" {
								ui.Text(c, act.Detail).FontSize(12).LineHeight(1.35).TextColor(t.TextMuted)
							}
							if expanded && len(act.Blocks) > 0 {
								for bi, blk := range act.Blocks {
									txt := blk.Text
									if txt == "" {
										txt = blk.Code
									}
									if txt == "" {
										txt = blk.Content
									}
									if txt != "" {
										ui.Column(c.Key(bi)).FillWidth().Padding(9, 10).Radius(8).Background(t.Surface).
											Border(0.75, ex.SubtleBorder).Children(func() {
											ui.Text(c, txt).FontSize(12).LineHeight(1.4).TextColor(t.Text)
										})
									}
								}
							}
						})
						if box.Clicked() {
							ctl.mu.Lock()
							ctl.expandedActivities[act.ID] = !expanded
							ctl.mu.Unlock()
						}
					}
				})
			})

			// Incremental Streaming Output via ui/markdown.Stream while active, markdown.View once complete.
			if streamOut.Len() > 0 {
				components.SectionCard(c, i18n.T("run.streaming_title"), i18n.T("run.streaming_subtitle"), nil, func() {
					if isLive {
						markdown.Stream(c, streamOut.String(), &markdown.Options{WrapCode: true})
					} else {
						markdown.View(c, streamOut.String(), &markdown.Options{WrapCode: true})
					}
				})
			}
		})
	})

	// Cancel Run Confirmation ActionSheet + Haptics.Warning
	components.ActionSheet(c, &ctl.cancelConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("run.stop_dialog_title"),
		Message: i18n.T("run.stop_dialog_body"),
		Cancel:  i18n.T("run.keep_running"),
	}, mobile.Action{
		Label:       i18n.T("run.stop_now"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			ctl.mu.Lock()
			rid, run := ctl.watchRoomID, ctl.watchRunID
			ctl.mu.Unlock()
			go func() { _ = ctl.store.CancelRun(context.Background(), rid, run) }()
		},
	})

	// Background Tasks Sheet, Run History Sheet & confirmation ActionSheet
	ctl.viewBackgroundTasksSheet(c, roomID)
	ctl.viewCancelBackgroundTaskConfirm(c)
	ctl.viewRunHistorySheet(c, roomID, runID)
}

func matchesActivityFilter(act *trackedActivity, filter int, needle string) bool {
	switch filter {
	case 1: // Running
		if act.Outcome != "" {
			return false
		}
	case 2: // Failed
		if act.Outcome == "" || act.Outcome == "succeeded" || act.Outcome == "completed" {
			return false
		}
	case 3: // Commands
		k := strings.ToLower(act.Kind)
		if !strings.Contains(k, "command") && !strings.Contains(k, "bash") && !strings.Contains(k, "shell") && !strings.Contains(k, "exec") && !strings.Contains(k, "tool") {
			return false
		}
	}
	if needle == "" {
		return true
	}
	if strings.Contains(strings.ToLower(act.Title), needle) ||
		strings.Contains(strings.ToLower(act.Detail), needle) ||
		strings.Contains(strings.ToLower(act.Kind), needle) {
		return true
	}
	for _, blk := range act.Blocks {
		if strings.Contains(strings.ToLower(blk.Text), needle) ||
			strings.Contains(strings.ToLower(blk.Code), needle) ||
			strings.Contains(strings.ToLower(blk.Content), needle) {
			return true
		}
	}
	return false
}

func (ctl *Controller) openRunHistory(roomID string) {
	ctl.mu.Lock()
	ctl.runHistoryOpen = true
	ctl.runHistoryLoading = true
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		if cl := ctl.store.Client(); cl != nil {
			items, err := cl.ListRoomRuntimePresentationRuns(context.Background(), roomID)
			ctl.mu.Lock()
			ctl.runHistoryLoading = false
			if err == nil {
				ctl.runHistory = items
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		ctl.mu.Lock()
		ctl.runHistoryLoading = false
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func (ctl *Controller) viewRunHistorySheet(c *ui.Context, roomID, currentRunID string) {
	t := c.Theme()
	ex := theme.Extra(t)
	mobile.Sheet(c, &ctl.runHistoryOpen, mobile.SheetOptions{
		Detents: []float32{0.58, 0.88},
		Label:   i18n.T("run.history_title"),
	}, func() {
		ctl.mu.Lock()
		runs := append([]api.RuntimePresentationRun(nil), ctl.runHistory...)
		loading := ctl.runHistoryLoading
		ctl.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(10).Children(func() {
				ui.Text(c, i18n.T("run.history_title")).FontSize(18).Bold().TextColor(t.Text)
				ui.Text(c, i18n.T("run.history_subtitle")).FontSize(12.5).TextColor(t.TextMuted)
				if loading && len(runs) == 0 {
					components.LoadingSkeleton(c, 3)
					return
				}
				if len(runs) == 0 {
					ui.Text(c, i18n.T("run.history_empty")).FontSize(13).TextColor(t.TextMuted)
					return
				}
				for _, r := range runs {
					r := r
					isCurrent := r.RunID == currentRunID
					name := r.RunID
					if r.Agent != nil && r.Agent.DisplayName != "" {
						name = r.Agent.DisplayName
					}
					tone := components.ToneInfo
					switch r.Status {
					case "completed", "succeeded":
						tone = components.ToneSuccess
					case "aborted", "failed":
						tone = components.ToneDanger
					}
					borderCol := ex.SubtleBorder
					if isCurrent {
						borderCol = t.Accent
					}
					row := ui.Row(c.Key("hist_"+r.RunID)).FillWidth().MinHeight(54).Padding(10, 12).Gap(10).
						Radius(12).Background(ex.MutedBg).Border(1, borderCol).AlignItems(ui.Center).
						Role(ui.RoleButton).Label(r.RunID)
					row.Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, name).FontSize(14).FontWeight(600).TextColor(t.Text).MaxLines(1)
							ui.Text(c, i18n.Tf("live.run_ordinal", map[string]any{
								"ordinal": r.PublishedThroughOrdinal,
								"id":      r.RunID,
							})).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
						})
						components.StatusDotPill(c, i18n.StatusLabel(r.Status), tone)
					})
					if row.Clicked() {
						components.HapticLight()
						ctl.runHistoryOpen = false
						if !isCurrent {
							ctl.OpenRunWatch(roomID, r.RunID)
						}
					}
				}
			})
		})
	})
}

func (ctl *Controller) openBackgroundTasks(roomID string) {
	ctl.bgTasksOpen = true
	ctl.reloadBackgroundTasks(roomID)
}

func (ctl *Controller) reloadBackgroundTasks(roomID string) {
	go func() {
		if cl := ctl.store.Client(); cl != nil {
			if items, err := cl.ListRoomBackgroundTasks(context.Background(), roomID); err == nil {
				ctl.mu.Lock()
				ctl.bgTasks = items
				ctl.mu.Unlock()
				ctl.store.Notify()
			}
		}
	}()
}

func (ctl *Controller) viewBackgroundTasksSheet(c *ui.Context, roomID string) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.bgTasksOpen, mobile.SheetOptions{
		Detents: []float32{0.55, 0.85},
		Label:   i18n.T("run.background_tasks"),
	}, func() {
		ctl.mu.Lock()
		tasks := append([]api.RoomBackgroundTask(nil), ctl.bgTasks...)
		ctl.mu.Unlock()
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(10).Children(func() {
				ui.Text(c, i18n.Tf("run.bg_title", map[string]any{"count": len(tasks)})).FontSize(18).Bold().TextColor(t.Text)
				if len(tasks) == 0 {
					ui.Text(c, i18n.T("run.bg_empty")).FontSize(13).TextColor(t.TextMuted)
					return
				}
				for _, task := range tasks {
					task := task
					components.SectionCard(c, task.Title, task.Requirement, func() {
						cancelBtn := components.DangerTouchButton(c, i18n.T("common.cancel"), false)
						if cancelBtn.Clicked() {
							ctl.mu.Lock()
							ctl.bgCancelTask = task
							ctl.bgCancelRoomID = roomID
							ctl.bgCancelConfirmOpen = true
							ctl.mu.Unlock()
						}
					}, nil)
				}
			})
		})
	})
}

func (ctl *Controller) viewCancelBackgroundTaskConfirm(c *ui.Context) {
	ctl.mu.Lock()
	task := ctl.bgCancelTask
	roomID := ctl.bgCancelRoomID
	ctl.mu.Unlock()
	if task.ID == "" {
		ctl.bgCancelConfirmOpen = false
		return
	}
	components.ActionSheet(c, &ctl.bgCancelConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("run.bg_cancel_title"),
		Message: i18n.Tf("run.bg_cancel_body", map[string]any{"title": task.Title}),
		Cancel:  i18n.T("run.bg_keep_running"),
	}, mobile.Action{
		Label:       i18n.T("run.bg_cancel_confirm"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			go func() {
				if cl := ctl.store.Client(); cl != nil {
					if err := cl.CancelRoomBackgroundTask(context.Background(), roomID, task.ID); err != nil {
						ctl.store.SetTransientError(api.PresentError(err))
						return
					}
					ctl.reloadBackgroundTasks(roomID)
				}
			}()
		},
	})
}
