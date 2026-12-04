package live

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (ctl *Controller) openTelemetrySheet(computerID string) {
	ctl.stopTelemetryStream()
	ctl.mu.Lock()
	ctl.lastClient = ctl.store.Client()
	if computerID != "" {
		ctl.selectedComputerID = computerID
	}
	ctl.telemetrySheetOpen = true
	ctl.telemetryLive = true
	ctl.telemetryLoading = true
	ctl.telemetryErr = ""
	ctl.telemetryView = nil
	ctl.telemetryHealth = nil
	ctl.mu.Unlock()
	ctl.store.Notify()

	ctl.startTelemetryStream()
}

func (ctl *Controller) stopTelemetryStream() {
	ctl.mu.Lock()
	cancel := ctl.telemetryCancel
	ctl.telemetryCancel = nil
	ctl.telemetryGen++
	ctl.telemetryLive = false
	ctl.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (ctl *Controller) startTelemetryStream() {
	ctl.mu.Lock()
	prevCancel := ctl.telemetryCancel
	ctl.telemetryCancel = nil
	ctl.telemetryGen++
	live := ctl.telemetryLive
	ctl.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}

	snap := ctl.store.Snapshot()
	cl := ctl.store.Client()
	tid := snap.TenantID
	cid := ctl.activeComputerID(snap)
	if cl == nil {
		ctl.mu.Lock()
		ctl.telemetryLoading = false
		ctl.telemetryLive = false
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}

	parentCtx := ctl.store.ConnectionContext()
	ctx, cancel := context.WithCancel(parentCtx)
	ctl.mu.Lock()
	ctl.lastClient = cl
	ctl.telemetryCancel = cancel
	ctl.telemetryGen++
	gen := ctl.telemetryGen
	ctl.telemetryLoading = true
	ctl.telemetryErr = ""
	ctl.mu.Unlock()

	go func() {
		defer cancel()

		// Fetch Companion host health in parallel when in companion mode as fallback & host telemetry.
		if cl.Mode() == api.AuthModeCompanion {
			if h, err := cl.GetCompanionHealth(ctx); err == nil {
				ctl.mu.Lock()
				same := ctl.telemetryGen == gen && ctl.store.Client() == cl
				if same {
					cp := h
					ctl.telemetryHealth = &cp
				}
				ctl.mu.Unlock()
				if same {
					ctl.store.Notify()
				}
			}
		}

		if tid == "" || cid == "" {
			ctl.mu.Lock()
			same := ctl.telemetryGen == gen && ctl.store.Client() == cl
			if same {
				ctl.telemetryLoading = false
			}
			ctl.mu.Unlock()
			if same {
				ctl.store.Notify()
			}
			return
		}

		// Initial REST snapshot for immediate paint before first SSE frame arrives.
		if v, err := cl.GetLocalComputerSystemTelemetry(ctx, tid, cid); err == nil {
			ctl.mu.Lock()
			same := ctl.telemetryGen == gen && ctl.store.Client() == cl
			if same {
				cp := v
				ctl.telemetryView = &cp
				ctl.telemetryLoading = false
				ctl.telemetryErr = ""
			}
			ctl.mu.Unlock()
			if same {
				ctl.store.Notify()
			}
		} else {
			ctl.mu.Lock()
			same := ctl.telemetryGen == gen && ctl.store.Client() == cl
			if same {
				ctl.telemetryLoading = false
				if ctl.telemetryHealth == nil {
					ctl.telemetryErr = api.PresentError(err)
				}
			}
			ctl.mu.Unlock()
			if same {
				ctl.store.Notify()
			}
		}

		if !live || ctx.Err() != nil {
			return
		}

		err := cl.StreamLocalComputerSystemTelemetry(ctx, tid, cid, func(view api.SystemTelemetryView) bool {
			if ctl.store.Client() != cl {
				return false
			}
			ctl.mu.Lock()
			stillActive := ctl.telemetryGen == gen && ctl.telemetryLive && ctl.store.Client() == cl
			if stillActive {
				cp := view
				ctl.telemetryView = &cp
				ctl.telemetryLoading = false
				ctl.telemetryErr = ""
			}
			ctl.mu.Unlock()
			if stillActive {
				ctl.store.Notify()
			}
			return stillActive
		})
		if ctx.Err() == nil {
			ctl.mu.Lock()
			same := ctl.telemetryGen == gen && ctl.store.Client() == cl
			if same {
				ctl.telemetryLive = false
				ctl.telemetryLoading = false
				if err != nil {
					ctl.telemetryErr = api.PresentError(err)
				} else {
					ctl.telemetryErr = i18n.T("live.telemetry.stream_disconnected")
				}
			}
			ctl.mu.Unlock()
			if same {
				ctl.store.Notify()
			}
		}
	}()
}

func (ctl *Controller) viewTelemetrySheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	wasOpen := ctl.telemetrySheetOpen
	mobile.Sheet(c, &ctl.telemetrySheetOpen, mobile.SheetOptions{
		Detents: []float32{0.72, 0.94},
		Label:   i18n.T("live.telemetry.sheet_a11y"),
	}, func() {
		ctl.mu.Lock()
		view := ctl.telemetryView
		health := ctl.telemetryHealth
		loading := ctl.telemetryLoading
		errMsg := ctl.telemetryErr
		live := ctl.telemetryLive
		ctl.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(10, 16, 26, 16).Gap(12).Children(func() {
				// Header row with live beacon + Pause/Resume + Refresh.
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("live.telemetry.title")).FontSize(18).Bold().TextColor(t.Text).MaxLines(1)
						if view != nil && view.DisplayName != "" {
							ui.Text(c, view.DisplayName).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
						} else if snap.ActiveHost != nil {
							ui.Text(c, snap.ActiveHost.Name).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
						}
					})
					if live {
						components.StatusDotPill(c, i18n.T("live.telemetry.streaming"), components.ToneSuccess)
					} else {
						components.StatusDotPill(c, i18n.T("live.telemetry.paused"), components.ToneNeutral)
					}
				})

				ui.Row(c).FillWidth().Gap(8).Children(func() {
					toggleLbl := i18n.T("live.telemetry.pause_btn")
					if !live {
						toggleLbl = i18n.T("live.telemetry.resume_btn")
					}
					tBtn := components.SecondaryTouchButton(c, toggleLbl, false)
					tBtn.Grow(1).Basis(0)
					if tBtn.Clicked() {
						components.HapticLight()
						ctl.mu.Lock()
						ctl.telemetryLive = !ctl.telemetryLive
						nextLive := ctl.telemetryLive
						ctl.mu.Unlock()
						if nextLive {
							ctl.startTelemetryStream()
						} else {
							ctl.stopTelemetryStream()
						}
					}
					rBtn := components.SecondaryTouchButton(c, i18n.T("common.refresh"), loading)
					rBtn.Grow(1).Basis(0)
					if rBtn.Clicked() {
						components.HapticLight()
						ctl.startTelemetryStream()
					}
				})

				if errMsg != "" {
					components.ErrorInline(c, errMsg, func() {
						ctl.mu.Lock()
						ctl.telemetryLive = true
						ctl.mu.Unlock()
						ctl.startTelemetryStream()
					})
				}

				if loading && view == nil && health == nil {
					components.LoadingSkeleton(c, 3)
					return
				}

				if view != nil && view.Telemetry != nil {
					ctl.renderRichTelemetry(c, view.Telemetry)
				} else if health != nil {
					ctl.renderCompanionHostTelemetry(c, health)
				} else {
					components.EmptyState(c, theme.IconCpu,
						i18n.T("live.telemetry.unavailable_title"),
						i18n.T("live.telemetry.unavailable_body"),
						i18n.T("common.refresh"), func() {
							ctl.startTelemetryStream()
						})
				}

				// Gateway live health bar when Companion health is available alongside hardware telemetry.
				if view != nil && view.Telemetry != nil && health != nil {
					components.SectionCard(c, i18n.T("live.telemetry.gateway_title"), health.HostTelemetry.Hostname, nil, func() {
						ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
							components.StatusPill(c, i18n.Tf("live.telemetry.gw_conns", map[string]any{
								"total": health.ActiveConnections.Total,
								"sse":   health.ActiveConnections.SSE,
								"ws":    health.ActiveConnections.WS,
							}), components.ToneInfo)
							components.StatusPill(c, i18n.Tf("live.telemetry.gw_uptime", map[string]any{
								"uptime": i18n.FormatElapsed(health.UptimeSec),
							}), components.ToneNeutral)
							components.StatusPill(c, i18n.Tf("live.telemetry.gw_workspaces", map[string]any{
								"count": health.WorkspacesAvailable,
							}), components.ToneBrand)
						})
					})
				}

				closeBtn := components.SecondaryTouchButton(c, i18n.T("common.close"), false)
				closeBtn.FillWidth()
				if closeBtn.Clicked() {
					ctl.telemetrySheetOpen = false
					ctl.stopTelemetryStream()
				}
			})
		})
	})

	// If user swiped the sheet closed, stop SSE stream cleanly.
	if wasOpen && !ctl.telemetrySheetOpen {
		ctl.stopTelemetryStream()
	}
	_ = ex
}

func (ctl *Controller) renderRichTelemetry(c *ui.Context, snap *api.SystemTelemetrySnapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	hw := snap.Hardware
	inf := snap.Inference

	chipSub := strings.TrimSpace(hw.OsLabel)
	if hw.Arch != "" {
		if chipSub != "" {
			chipSub += " · "
		}
		chipSub += hw.Arch
	}
	if hw.Cpu.TotalCores > 0 {
		if chipSub != "" {
			chipSub += " · "
		}
		chipSub += i18n.Tf("live.telemetry.cores", map[string]any{"count": hw.Cpu.TotalCores})
	}

	// 1. Hardware & Resource Gauges card.
	components.SectionCard(c, nonEmptyOr(hw.ChipName, hw.Hostname), chipSub, func() {
		if hw.Thermal.Throttling {
			components.StatusDotPill(c, i18n.T("live.telemetry.throttling"), components.ToneDanger)
		} else if hw.Thermal.State != nil && *hw.Thermal.State != "" {
			components.StatusDotPill(c, i18n.StatusLabel(*hw.Thermal.State), components.ToneSuccess)
		}
	}, func() {
		// CPU progress gauge.
		if hw.Cpu.LoadPct != nil {
			renderMetricBar(c, i18n.T("live.telemetry.cpu"), fmt.Sprintf("%.0f%%", *hw.Cpu.LoadPct), float64(*hw.Cpu.LoadPct)/100.0)
		}
		// GPU progress gauge.
		if hw.Gpu.UtilPct != nil {
			val := fmt.Sprintf("%.0f%%", *hw.Gpu.UtilPct)
			if hw.Gpu.FreqMhz != nil && *hw.Gpu.FreqMhz > 0 {
				val += fmt.Sprintf(" · %.0f MHz", *hw.Gpu.FreqMhz)
			}
			renderMetricBar(c, i18n.T("live.telemetry.gpu"), val, float64(*hw.Gpu.UtilPct)/100.0)
		}
		// Memory progress gauge.
		if hw.Memory.TotalBytes > 0 {
			frac := float64(hw.Memory.UsedBytes) / float64(hw.Memory.TotalBytes)
			val := i18n.Tf("live.compute.mem_used", map[string]any{
				"used":  i18n.FormatMemorySize(hw.Memory.UsedBytes),
				"total": i18n.FormatMemorySize(hw.Memory.TotalBytes),
			})
			renderMetricBar(c, i18n.T("live.telemetry.memory"), val, frac)
		}

		// Thermal, Power, Disk pills.
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			if hw.Thermal.SocTempC != nil {
				components.StatusPill(c, i18n.Tf("live.telemetry.temp_c", map[string]any{"val": fmt.Sprintf("%.1f", *hw.Thermal.SocTempC)}), components.ToneInfo)
			}
			if hw.Thermal.FanRpm != nil && *hw.Thermal.FanRpm > 0 {
				components.StatusPill(c, i18n.Tf("live.telemetry.fan_rpm", map[string]any{"val": fmt.Sprintf("%.0f", *hw.Thermal.FanRpm)}), components.ToneNeutral)
			}
			if hw.Power.PackageW != nil {
				components.StatusPill(c, i18n.Tf("live.telemetry.power_w", map[string]any{"val": fmt.Sprintf("%.1f", *hw.Power.PackageW)}), components.ToneBrand)
			}
			if hw.Disk.FreeBytes != nil {
				components.StatusPill(c, i18n.Tf("live.telemetry.disk_free", map[string]any{"free": i18n.FormatMemorySize(*hw.Disk.FreeBytes)}), components.ToneNeutral)
			}
		})
	})

	// 2. Local LLM Inference Telemetry card.
	components.SectionCard(c, i18n.T("live.telemetry.inference_title"), i18n.Tf("live.telemetry.slots_summary", map[string]any{
		"active": inf.ActiveSlots,
		"total":  inf.TotalSlots,
	}), func() {
		if inf.Bottleneck.Kind != "" && inf.Bottleneck.Kind != "idle" {
			tone := components.ToneInfo
			if inf.Bottleneck.Severity == "high" || inf.Bottleneck.Severity == "critical" {
				tone = components.ToneWarning
			}
			components.StatusPill(c, i18n.TelemetryBottleneckLabel(inf.Bottleneck.Kind), tone)
		}
	}, func() {
		metricBox := func(label, value string, accent ui.Color) {
			ui.Column(c).Grow(1).Basis(0).Padding(9, 10).Radius(10).Background(ex.MutedBg).
				Border(0.75, ex.SubtleBorder).Gap(2).Children(func() {
				ui.Text(c, label).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
				ui.Text(c, value).FontSize(15).FontWeight(700).TextColor(accent).MaxLines(1)
			})
		}

		ui.Column(c).FillWidth().Gap(6).Children(func() {
			ui.Row(c).FillWidth().Gap(6).Children(func() {
				metricBox(i18n.T("live.telemetry.decode_tps"), fmt.Sprintf("%.1f tok/s", inf.DecodeTokS), t.Success)
				metricBox(i18n.T("live.telemetry.prefill_tps"), fmt.Sprintf("%.0f tok/s", inf.PrefillTokS), ex.Info)
			})
			kvVal := i18n.T("common.none")
			if inf.KvCacheUsedPct != nil {
				kvVal = fmt.Sprintf("%.1f%%", *inf.KvCacheUsedPct)
			}
			ttftVal := i18n.T("common.none")
			if inf.TtftLiveMs != nil {
				ttftVal = fmt.Sprintf("%.0f ms", *inf.TtftLiveMs)
			} else if inf.TtftP50Ms != nil {
				ttftVal = fmt.Sprintf("%.0f ms", *inf.TtftP50Ms)
			}
			ui.Row(c).FillWidth().Gap(6).Children(func() {
				metricBox(i18n.T("live.telemetry.kv_cache"), kvVal, ex.BrandText)
				metricBox(i18n.T("live.telemetry.ttft"), ttftVal, t.Text)
			})
		})

		if len(inf.LoadedModels) > 0 {
			ui.Column(c).FillWidth().Gap(6).Children(func() {
				for _, lm := range inf.LoadedModels {
					lm := lm
					ui.Row(c.Key("tlm_"+lm.ID)).FillWidth().Padding(8, 10).Radius(10).Background(ex.MutedBg).
						Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, nonEmptyOr(lm.Name, lm.ID)).FontSize(13).FontWeight(600).TextColor(t.Text).MaxLines(1)
							ui.Text(c, fmt.Sprintf("%s · %s · %d/%d", lm.Quant, i18n.FormatMemorySize(lm.VramBytes), lm.ActiveSlots, lm.Slots)).
								FontSize(11).TextColor(t.TextMuted).MaxLines(1)
						})
						if lm.WarmDecodeTokS != nil && *lm.WarmDecodeTokS > 0 {
							components.StatusPill(c, fmt.Sprintf("%.1f t/s", *lm.WarmDecodeTokS), components.ToneSuccess)
						}
					})
				}
			})
		}
	})
}

func (ctl *Controller) renderCompanionHostTelemetry(c *ui.Context, h *api.CompanionHealth) {
	ht := h.HostTelemetry
	sub := fmt.Sprintf("%s / %s · %s", ht.Platform, ht.Arch, i18n.Tf("live.telemetry.cores", map[string]any{"count": ht.CPUCount}))
	components.SectionCard(c, nonEmptyOr(ht.Hostname, h.HostName), sub, func() {
		components.StatusDotPill(c, i18n.T("live.telemetry.host_fallback"), components.ToneInfo)
	}, func() {
		if ht.MemoryTotalBytes > 0 {
			frac := float64(ht.MemoryUsedBytes) / float64(ht.MemoryTotalBytes)
			renderMetricBar(c, i18n.T("live.telemetry.memory"), i18n.Tf("live.compute.mem_used", map[string]any{
				"used":  i18n.FormatMemorySize(ht.MemoryUsedBytes),
				"total": i18n.FormatMemorySize(ht.MemoryTotalBytes),
			}), frac)
		}
		if ht.CPUCount > 0 {
			loadFrac := ht.LoadAvg1m / float64(ht.CPUCount)
			if loadFrac > 1 {
				loadFrac = 1
			}
			renderMetricBar(c, i18n.T("live.telemetry.load_avg"), fmt.Sprintf("%.2f / %.2f / %.2f", ht.LoadAvg1m, ht.LoadAvg5m, ht.LoadAvg15m), loadFrac)
		}
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			components.StatusPill(c, i18n.Tf("live.telemetry.gw_conns", map[string]any{
				"total": h.ActiveConnections.Total,
				"sse":   h.ActiveConnections.SSE,
				"ws":    h.ActiveConnections.WS,
			}), components.ToneInfo)
			components.StatusPill(c, i18n.Tf("live.telemetry.gw_uptime", map[string]any{
				"uptime": i18n.FormatElapsed(h.UptimeSec),
			}), components.ToneNeutral)
		})
	})
}

func renderMetricBar(c *ui.Context, label, value string, frac float64) {
	t := c.Theme()
	if frac < 0 {
		frac = 0
	}
	if frac > 1 {
		frac = 1
	}
	ui.Column(c).FillWidth().Gap(4).Children(func() {
		ui.Row(c).FillWidth().Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, label).FontSize(12.5).FontWeight(600).TextColor(t.Text)
			ui.Text(c, value).FontSize(12).TextColor(t.TextMuted).NoWrap()
		})
		ui.Progress(c, frac).FillWidth().Height(7)
	})
}
