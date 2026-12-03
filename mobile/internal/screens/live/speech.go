package live

import (
	"strconv"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (ctl *Controller) openSpeechSheet(computerID string) {
	ctl.mu.Lock()
	ctl.lastClient = ctl.store.Client()
	prevCID := ctl.selectedComputerID
	if computerID != "" {
		ctl.selectedComputerID = computerID
	}
	if computerID != "" && computerID != prevCID {
		ctl.speechView = nil
	}
	ctl.speechGen++
	ctl.speechSheetOpen = true
	ctl.speechLoading = true
	ctl.speechBusyKey = ""
	ctl.speechErr = ""
	ctl.speechNotice = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	ctl.reloadSpeechAsync(false)
}

func (ctl *Controller) reloadSpeechAsync(triggerRefresh bool) {
	cl := ctl.store.Client()
	snap := ctl.store.Snapshot()
	tid := snap.TenantID
	cid := ctl.activeComputerID(snap)

	ctl.mu.Lock()
	ctl.speechGen++
	gen := ctl.speechGen
	if cl == nil || tid == "" || cid == "" {
		ctl.speechLoading = false
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}
	ctl.speechLoading = true
	ctl.mu.Unlock()

	connCtx := ctl.store.ConnectionContext()
	go func() {
		if triggerRefresh {
			_ = cl.RefreshLocalComputerSpeech(connCtx, tid, cid)
		}
		view, err := cl.GetLocalComputerSpeech(connCtx, tid, cid)
		ctl.mu.Lock()
		if ctl.speechGen != gen || ctl.store.Client() != cl {
			ctl.mu.Unlock()
			return
		}
		ctl.speechLoading = false
		if err != nil {
			ctl.speechErr = api.PresentError(err)
		} else {
			cp := view
			ctl.speechView = &cp
			ctl.speechErr = ""
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func (ctl *Controller) actOnSpeechAsync(computerID, modelID, modelName string, req api.LocalSpeechActionRequest) {
	busyKey := req.Action + ":" + modelID
	cl := ctl.store.Client()
	tid := ctl.store.Snapshot().TenantID
	ctl.mu.Lock()
	if ctl.speechBusyKey != "" {
		ctl.mu.Unlock()
		return
	}
	if cl == nil || tid == "" || computerID == "" {
		ctl.mu.Unlock()
		return
	}
	gen := ctl.speechGen
	ctl.speechBusyKey = busyKey
	ctl.speechErr = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	connCtx := ctl.store.ConnectionContext()
	go func() {
		err := cl.ActOnLocalComputerSpeech(connCtx, tid, computerID, req)
		var refreshed *api.LocalSpeechView
		if err == nil {
			if v, rErr := cl.GetLocalComputerSpeech(connCtx, tid, computerID); rErr == nil {
				refreshed = &v
			}
		}
		ctl.mu.Lock()
		if ctl.speechGen != gen || ctl.store.Client() != cl {
			ctl.mu.Unlock()
			return
		}
		ctl.speechBusyKey = ""
		if err != nil {
			ctl.speechErr = api.PresentError(err)
		} else {
			if refreshed != nil {
				ctl.speechView = refreshed
			}
			labelTarget := nonEmptyOr(modelName, modelID)
			if req.Action == "configure" {
				ctl.speechNotice = i18n.T("live.speech.toast.configured")
			} else {
				ctl.speechNotice = i18n.Tf("live.speech.toast.action_ok", map[string]any{
					"name":   labelTarget,
					"action": i18n.LocalModelActionLabel(req.Action),
				})
			}
		}
		ctl.mu.Unlock()
		if err == nil {
			components.HapticSuccess()
		} else {
			components.HapticWarning()
		}
		ctl.store.Notify()
	}()
}

func (ctl *Controller) viewSpeechSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	mobile.Sheet(c, &ctl.speechSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.72, 0.94},
		Label:   i18n.T("live.speech.sheet_a11y"),
	}, func() {
		ctl.mu.Lock()
		view := ctl.speechView
		loading := ctl.speechLoading
		busyKey := ctl.speechBusyKey
		errMsg := ctl.speechErr
		notice := ctl.speechNotice
		ctl.mu.Unlock()
		cid := ctl.activeComputerID(snap)

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(10, 16, 26, 16).Gap(12).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("live.speech.title")).FontSize(18).Bold().TextColor(t.Text).MaxLines(1)
						if view != nil && view.Computer.DisplayName != "" {
							ui.Text(c, view.Computer.DisplayName).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
						}
					})
					refBtn := components.CompactSecondaryButton(c, i18n.T("common.refresh"), theme.IconRefresh, loading)
					refBtn.MinHeight(theme.TouchTarget)
					if refBtn.Clicked() {
						components.HapticLight()
						ctl.mu.Lock()
						ctl.speechLoading = true
						ctl.mu.Unlock()
						ctl.reloadSpeechAsync(true)
					}
				})

				if notice != "" {
					components.StatusBanner(c, components.ToneSuccess, notice, i18n.T("common.ok"), func() {
						ctl.mu.Lock()
						ctl.speechNotice = ""
						ctl.mu.Unlock()
					})
				}
				if errMsg != "" {
					components.ErrorInline(c, errMsg, func() {
						ctl.reloadSpeechAsync(false)
					})
				}

				if loading && view == nil {
					components.LoadingSkeleton(c, 3)
					return
				}
				if view == nil {
					return
				}
				if !view.Available {
					reason := i18n.T("live.speech.unavailable_body")
					if view.Reason != nil && view.Reason.Detail != nil && strings.TrimSpace(*view.Reason.Detail) != "" {
						reason = *view.Reason.Detail
					}
					components.EmptyState(c, theme.IconMic, i18n.T("live.speech.unavailable_title"), reason, "", nil)
					return
				}

				// 1. Runtime status & configuration controls (GPU acceleration + language selector).
				if view.Runtime != nil || view.Config != nil {
					rtState := "idle"
					if view.Runtime != nil && view.Runtime.State != "" {
						rtState = view.Runtime.State
					}
					tone := components.ToneNeutral
					if view.Runtime != nil && view.Runtime.Running {
						tone = components.ToneSuccess
					}
					components.SectionCard(c, i18n.T("live.speech.runtime_title"), i18n.T("live.speech.runtime_sub"), func() {
						components.StatusDotPill(c, i18n.StatusLabel(rtState), tone)
					}, func() {
						if view.Runtime != nil {
							ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
								if view.Runtime.ActiveModel != nil && *view.Runtime.ActiveModel != "" {
									components.StatusPill(c, *view.Runtime.ActiveModel, components.ToneBrand)
								}
								if view.Runtime.EffectiveDevice != nil && *view.Runtime.EffectiveDevice != "" {
									components.StatusPill(c, strings.ToUpper(*view.Runtime.EffectiveDevice), components.ToneInfo)
								}
								if view.Runtime.RamUsedBytes > 0 {
									components.StatusPill(c, i18n.FormatMemorySize(view.Runtime.RamUsedBytes), components.ToneNeutral)
								}
							})
						}

						if view.Config != nil {
							useGPU := view.Config.UseGPU
							ui.Row(c).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
								ui.Text(c, i18n.T("live.speech.use_gpu")).FontSize(13.5).FontWeight(500).TextColor(t.Text).Grow(1).Basis(0)
								sw := mobile.Switch(c, &useGPU).Label(i18n.T("live.speech.use_gpu")).Disabled(busyKey != "")
								if sw.Changed() {
									components.HapticLight()
									nextGPU := useGPU
									ctl.actOnSpeechAsync(cid, "", "", api.LocalSpeechActionRequest{
										Action: "configure",
										UseGPU: &nextGPU,
									})
								}
							})

							// Language quick selector pills (auto, en, zh, ja, ko).
							langs := []struct {
								code  string
								label string
							}{
								{"auto", i18n.T("live.speech.lang_auto")},
								{"en", i18n.T("live.speech.lang_en")},
								{"zh", i18n.T("live.speech.lang_zh")},
								{"ja", i18n.T("live.speech.lang_ja")},
								{"ko", i18n.T("live.speech.lang_ko")},
							}
							curLang := strings.ToLower(strings.TrimSpace(view.Config.Language))
							if curLang == "" {
								curLang = "auto"
							}
							ui.Column(c).FillWidth().Gap(6).Children(func() {
								ui.Text(c, i18n.T("live.speech.language_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
								ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
									for _, lg := range langs {
										lg := lg
										active := curLang == lg.code
										bg := ex.MutedBg
										fg := t.TextMuted
										if active {
											bg = t.Accent
											fg = t.AccentText
										}
										btn := ui.Row(c.Key("sp_lang_" + lg.code)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
											AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
											Role(ui.RoleTab).Label(lg.label).Checked(active).Disabled(busyKey != "")
										btn.Children(func() {
											ui.Row(c).Height(28).Padding(0, 10).Radius(6).Background(bg).
												AlignItems(ui.Center).Justify(ui.Center).Children(func() {
												ui.Text(c, lg.label).FontSize(12).FontWeight(500).TextColor(fg).NoWrap()
											})
										})
										if btn.Clicked() && !active && busyKey == "" {
											components.HapticLight()
											code := lg.code
											ctl.actOnSpeechAsync(cid, "", "", api.LocalSpeechActionRequest{
												Action:   "configure",
												Language: &code,
											})
										}
									}
								})
							})
						}
					})
				}

				// 2. Speech Models Catalog.
				components.SectionCard(c, i18n.Tf("live.speech.models_title", map[string]any{"count": len(view.Models)}), i18n.T("live.speech.models_sub"), nil, func() {
					if len(view.Models) == 0 {
						ui.Text(c, i18n.T("live.speech.models_empty")).FontSize(13).TextColor(t.TextMuted)
						return
					}
					ui.Column(c).FillWidth().Gap(8).Children(func() {
						for _, mod := range view.Models {
							mod := mod
							busy := busyKey != ""
							stateTone := components.ToneNeutral
							switch mod.State {
							case "loaded":
								stateTone = components.ToneSuccess
							case "downloading", "loading":
								stateTone = components.ToneBrand
							case "idle":
								stateTone = components.ToneInfo
							case "failed":
								stateTone = components.ToneDanger
							}

							ui.Column(c.Key("sp_mod_"+mod.ID)).FillWidth().Padding(12, 12).Radius(12).Background(ex.MutedBg).
								Border(0.75, ex.SubtleBorder).Gap(8).Children(func() {
								ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
									ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
										ui.Text(c, nonEmptyOr(mod.Name, mod.ID)).FontSize(14.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
										ui.Text(c, i18n.Tf("live.speech.model_specs", map[string]any{
											"engine": mod.Engine,
											"disk":   i18n.FormatMemorySize(mod.DiskSizeBytes),
											"langs":  mod.LanguageCount,
										})).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
									})
									components.StatusDotPill(c, i18n.StatusLabel(mod.State), stateTone)
								})

								if mod.Download != nil && mod.Download.TotalBytes > 0 {
									pct := float64(mod.Download.DoneBytes) / float64(mod.Download.TotalBytes)
									ui.Progress(c, pct).FillWidth().Height(6)
									ui.Text(c, i18n.Tf("live.compute.downloading_pct", map[string]any{
										"pct":   strconv.Itoa(int(pct*100 + 0.5)),
										"done":  i18n.FormatMemorySize(mod.Download.DoneBytes),
										"total": i18n.FormatMemorySize(mod.Download.TotalBytes),
									})).FontSize(11.5).FontWeight(600).TextColor(ex.BrandText)
								}
								if mod.Error != nil && mod.Error.Message != "" {
									components.ErrorInline(c, mod.Error.Message, nil)
								}

								mID := mod.ID
								ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
									switch mod.State {
									case "absent", "failed":
										b := components.CompactPrimaryButton(c, i18n.T("live.compute.download"), nil, busy)
										if b.Clicked() {
											components.HapticLight()
											ctl.actOnSpeechAsync(cid, mod.ID, mod.Name, api.LocalSpeechActionRequest{
												Action:  "download",
												ModelID: &mID,
											})
										}
									case "downloading":
										b := components.DangerTouchButton(c, i18n.T("live.compute.cancel_download"), busy)
										b.MinHeight(theme.TouchTarget)
										if b.Clicked() {
											components.HapticWarning()
											ctl.actOnSpeechAsync(cid, mod.ID, mod.Name, api.LocalSpeechActionRequest{
												Action:  "cancel",
												ModelID: &mID,
											})
										}
									case "idle":
										b := components.CompactPrimaryButton(c, i18n.T("live.compute.load"), nil, busy)
										if b.Clicked() {
											components.HapticLight()
											ctl.actOnSpeechAsync(cid, mod.ID, mod.Name, api.LocalSpeechActionRequest{
												Action:  "load",
												ModelID: &mID,
											})
										}
										rm := components.DangerTouchButton(c, i18n.T("common.remove"), busy)
										rm.MinHeight(theme.TouchTarget)
										if rm.Clicked() {
											ctl.mu.Lock()
											ctl.speechRemoveID = mod.ID
											ctl.speechRemoveName = nonEmptyOr(mod.Name, mod.ID)
											ctl.speechRemoveConfirm = true
											ctl.mu.Unlock()
										}
									case "loaded":
										b := components.CompactSecondaryButton(c, i18n.T("live.compute.unload"), nil, busy)
										if b.Clicked() {
											components.HapticLight()
											ctl.actOnSpeechAsync(cid, mod.ID, mod.Name, api.LocalSpeechActionRequest{
												Action:  "unload",
												ModelID: &mID,
											})
										}
										rm := components.DangerTouchButton(c, i18n.T("common.remove"), busy)
										rm.MinHeight(theme.TouchTarget)
										if rm.Clicked() {
											ctl.mu.Lock()
											ctl.speechRemoveID = mod.ID
											ctl.speechRemoveName = nonEmptyOr(mod.Name, mod.ID)
											ctl.speechRemoveConfirm = true
											ctl.mu.Unlock()
										}
									}
								})
							})
						}
					})
				})

				closeBtn := components.SecondaryTouchButton(c, i18n.T("common.close"), false)
				closeBtn.FillWidth()
				if closeBtn.Clicked() {
					ctl.speechSheetOpen = false
				}
			})
		})
	})

	ctl.viewSpeechRemoveConfirm(c, snap)
}

func (ctl *Controller) viewSpeechRemoveConfirm(c *ui.Context, snap state.Snapshot) {
	ctl.mu.Lock()
	mID := ctl.speechRemoveID
	mName := ctl.speechRemoveName
	ctl.mu.Unlock()
	if mID == "" {
		ctl.speechRemoveConfirm = false
		return
	}
	cid := ctl.activeComputerID(snap)
	components.ActionSheet(c, &ctl.speechRemoveConfirm, mobile.ActionSheetOptions{
		Title:   i18n.Tf("live.speech.remove_title", map[string]any{"name": mName}),
		Message: i18n.T("live.speech.remove_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("live.compute.delete_weights"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			id := mID
			ctl.actOnSpeechAsync(cid, id, mName, api.LocalSpeechActionRequest{
				Action:  "remove",
				ModelID: &id,
			})
		},
	})
}
