package shell

import (
	"fmt"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// OpenHostSwitcher opens the Quick Host Switcher & Connection Health sheet when hosts
// exist, or routes directly to Connection Hub for first-time unpaired users.
func (s *Shell) OpenHostSwitcher() {
	snap := s.store.Snapshot()
	if snap.ActiveHost == nil && len(snap.Hosts) == 0 {
		s.OpenConnect()
		return
	}
	s.mu.Lock()
	s.hostSwitcherOpen = true
	ctx := s.shellCtx
	s.mu.Unlock()
	s.store.Notify()

	if snap.ActiveHost != nil && snap.ActiveHost.Mode == config.HostModeCompanion && snap.Phase == state.PhaseConnected {
		go func() {
			_, _ = s.store.FetchCompanionHealth(ctx)
			_, _ = s.store.FetchCompanionDevices(ctx)
		}()
	}
	s.probeAllHostsAsync()
}

func (s *Shell) viewHostSwitcherSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	mobile.Sheet(c, &s.hostSwitcherOpen, mobile.SheetOptions{
		Detents: []float32{0.70, 0.94},
		Label:   i18n.T("switcher.sheet_a11y"),
	}, func() {
		s.mu.Lock()
		busy := s.hostSwitcherBusy
		probing := s.hostProbing
		s.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(10, 16, 26, 16).Gap(12).Children(func() {
				// Header
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("switcher.title")).FontSize(18).Bold().TextColor(t.Text).MaxLines(1)
						ui.Text(c, i18n.T("switcher.subtitle")).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
					})
					phaseTone := components.ToneWarning
					if snap.Phase == state.PhaseConnected {
						phaseTone = components.ToneSuccess
					} else if snap.Phase == state.PhaseExpired {
						phaseTone = components.ToneDanger
					}
					components.StatusDotPill(c, i18n.SSEStatusLabel(string(snap.Phase)), phaseTone)
				})

				// 1. Active Host Telemetry & Reconnect card.
				if snap.ActiveHost != nil {
					ah := snap.ActiveHost
					sub := ah.PrimaryURL
					if sub == "" {
						sub = ah.RelayURL
					}
					if snap.ActiveVia == "relay" || ah.Mode == config.HostModeRelay {
						if snap.ActiveEndpoint != "" {
							sub = snap.ActiveEndpoint
						} else if ah.RelayURL != "" {
							sub = ah.RelayURL
						}
					} else if snap.ActiveVia == "fallback" && ah.TailscaleURL != "" {
						sub = ah.TailscaleURL
					}
					components.SectionCard(c, ah.Name, sub, func() {
						if snap.RTTMs > 0 {
							components.StatusPill(c, i18n.Tf("connect.ms", map[string]any{"ms": fmt.Sprintf("%d", snap.RTTMs)}), components.ToneInfo)
						}
					}, func() {
						ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
							sseTone := components.ToneNeutral
							if snap.SSEState == "connected" {
								sseTone = components.ToneSuccess
							}
							components.StatusDotPill(c, i18n.Tf("conn.badge.sse_status", map[string]any{"status": i18n.SSEStatusLabel(string(snap.SSEState))}), sseTone)
							if snap.CacheStats.Outbox > 0 {
								components.StatusPill(c, i18n.Tf("switcher.outbox_queued", map[string]any{"count": snap.CacheStats.Outbox}), components.ToneWarning)
							}
						})

						if snap.CompanionHealth != nil {
							ch := snap.CompanionHealth
							diagRow := ui.Row(c.Key("switcher_diag_toggle")).FillWidth().MinHeight(theme.TouchTarget).
								Padding(4, 2).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).
								Role(ui.RoleButton).Label(i18n.T("switcher.diagnostics_toggle")).Checked(s.hostDiagOpen)
							diagRow.Children(func() {
								ui.Text(c, i18n.T("switcher.diagnostics_toggle")).FontSize(12.5).FontWeight(600).TextColor(t.TextMuted)
								chev := theme.IconChevronRight
								if s.hostDiagOpen {
									chev = theme.IconChevronDown
								}
								theme.IconBox(c, 14, ex.TextSubtle, chev)
							})
							if diagRow.Clicked() {
								components.HapticLight()
								s.hostDiagOpen = !s.hostDiagOpen
							}
							if s.hostDiagOpen {
								ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
									components.StatusPill(c, i18n.Tf("live.telemetry.gw_conns", map[string]any{
										"total": ch.ActiveConnections.Total,
										"sse":   ch.ActiveConnections.SSE,
										"ws":    ch.ActiveConnections.WS,
									}), components.ToneInfo)
									components.StatusPill(c, i18n.Tf("live.telemetry.gw_uptime", map[string]any{
										"uptime": i18n.FormatElapsed(ch.UptimeSec),
									}), components.ToneNeutral)
								})
							}
						}

						ui.Row(c).FillWidth().Gap(8).Children(func() {
							recBtn := components.PrimaryTouchButton(c, i18n.T("switcher.reconnect_btn"), busy)
							recBtn.Grow(1).Basis(0)
							if recBtn.Clicked() {
								components.HapticLight()
								s.reconnectHostAsync()
							}
							probeLbl := i18n.T("switcher.probe_all_btn")
							if probing {
								probeLbl = i18n.T("switcher.probing_btn")
							}
							probeBtn := components.SecondaryTouchButton(c, probeLbl, probing)
							probeBtn.Grow(1).Basis(0)
							if probeBtn.Clicked() {
								components.HapticLight()
								s.probeAllHostsAsync()
							}
						})
					})
				}

				// 2. Saved Hosts Quick Switch list.
				if len(snap.Hosts) > 0 {
					components.SectionCard(c, i18n.Tf("switcher.hosts_title", map[string]any{"count": len(snap.Hosts)}), i18n.T("switcher.hosts_sub"), nil, func() {
						ui.Column(c).FillWidth().Gap(8).Children(func() {
							for _, host := range snap.Hosts {
								host := host
								isActive := snap.ActiveHost != nil && snap.ActiveHost.ID == host.ID
								probe, hasProbe := snap.HostProbes[host.ID]

								row := ui.Row(c.Key("sw_host_"+host.ID)).FillWidth().MinHeight(58).Padding(12, 14).Gap(12).
									Radius(14).Background(ex.MutedBg).AlignItems(ui.Center)
								if isActive {
									row.Border(1.25, ex.Brand.Alpha(0.65))
								}
								row.Children(func() {
									components.AvatarBadge(c, host.Name, 36)
									ui.Column(c).Grow(1).Basis(0).Gap(3).Children(func() {
										ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
											ui.Text(c, host.Name).FontSize(14).FontWeight(600).TextColor(t.Text).MaxLines(1)
											if isActive {
												components.StatusDotPill(c, i18n.T("common.active"), components.ToneSuccess)
											}
										})
										ui.Row(c).FillWidth().Wrap().Gap(5).Children(func() {
											if hasProbe {
												if probe.Reachable {
													components.StatusDotPill(c, i18n.Tf("switcher.reachable_ms", map[string]any{"ms": probe.RTTMs}), components.ToneSuccess)
												} else {
													components.StatusDotPill(c, i18n.T("switcher.unreachable"), components.ToneDanger)
												}
											} else if host.LastRTTMs > 0 {
												components.StatusPill(c, i18n.Tf("connect.ms", map[string]any{"ms": fmt.Sprintf("%d", host.LastRTTMs)}), components.ToneNeutral)
											}
											if host.TailscaleURL != "" {
												components.StatusPill(c, i18n.T("switcher.tailscale_ready"), components.ToneInfo)
											}
											if host.HasRelayConfig() {
												components.StatusPill(c, i18n.T("switcher.relay_ready"), components.ToneInfo)
											}
										})
									})
									if !isActive {
										swBtn := components.CompactPrimaryButton(c, i18n.T("common.switch"), nil, busy)
										if swBtn.Clicked() {
											components.HapticLight()
											s.switchHostAsync(host.ID, host.Name)
										}
									}
								})
							}
						})
					})
				}

				// 3. Paired Devices on active Companion Desktop (with peer remote revoke).
				if snap.ActiveHost != nil && snap.ActiveHost.Mode == config.HostModeCompanion && len(snap.CompanionDevices) > 0 {
					components.SectionCard(c, i18n.Tf("switcher.devices_title", map[string]any{"count": len(snap.CompanionDevices)}), i18n.T("switcher.devices_sub"), nil, func() {
						ui.Column(c).FillWidth().Gap(8).Children(func() {
							for _, dev := range snap.CompanionDevices {
								dev := dev
								ui.Row(c.Key("sw_dev_"+dev.DeviceID)).FillWidth().MinHeight(56).Padding(12, 14).Gap(12).
									Radius(14).Background(ex.MutedBg).AlignItems(ui.Center).Children(func() {
									theme.IconBox(c, 18, t.TextMuted, theme.IconDevices)
									ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
										ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
											ui.Text(c, dev.DeviceName).FontSize(13.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
											if dev.IsCurrent {
												components.StatusPill(c, i18n.T("switcher.this_device"), components.ToneBrand)
											}
										})
										ui.Text(c, i18n.Tf("switcher.device_meta", map[string]any{
											"platform": dev.Platform,
											"conns":    dev.ActiveConnections,
										})).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
									})
									if !dev.IsCurrent {
										revBtn := components.DangerTouchButton(c, i18n.T("switcher.revoke_btn"), busy)
										revBtn.MinHeight(theme.TouchTarget)
										if revBtn.Clicked() {
											components.HapticWarning()
											s.mu.Lock()
											s.revokeDeviceTarget = dev
											s.revokeDeviceConfirm = true
											s.mu.Unlock()
										}
									}
								})
							}
						})
					})
				}

				// Optional Scenario E offline Mini Another Me launcher when enabled.
				if snap.Prefs.EdgeAI.EmergencyAssistEnabled() {
					assistBtn := components.PrimaryTouchButton(c, i18n.T("edge.assist.open_btn"), false)
					assistBtn.FillWidth()
					if assistBtn.Clicked() {
						components.HapticLight()
						s.hostSwitcherOpen = false
						s.edgeAssistOpen = true
					}
				}

				// Footer: Open full Connection Hub or Close.
				ui.Row(c).FillWidth().Gap(8).Children(func() {
					hubBtn := components.SecondaryTouchButton(c, i18n.T("rooms.open_hub"), false)
					hubBtn.Grow(1).Basis(0)
					if hubBtn.Clicked() {
						s.hostSwitcherOpen = false
						s.OpenConnect()
					}
					closeBtn := components.SecondaryTouchButton(c, i18n.T("common.close"), false)
					closeBtn.Grow(1).Basis(0)
					if closeBtn.Clicked() {
						s.hostSwitcherOpen = false
					}
				})
			})
		})
	})

	s.viewRevokeDeviceConfirm(c)
}

func (s *Shell) viewRevokeDeviceConfirm(c *ui.Context) {
	s.mu.Lock()
	dev := s.revokeDeviceTarget
	s.mu.Unlock()
	if dev.DeviceID == "" {
		s.revokeDeviceConfirm = false
		return
	}
	components.ActionSheet(c, &s.revokeDeviceConfirm, mobile.ActionSheetOptions{
		Title:   i18n.Tf("switcher.revoke_confirm_title", map[string]any{"name": dev.DeviceName}),
		Message: i18n.T("switcher.revoke_confirm_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("switcher.revoke_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			s.revokeDeviceAsync(dev)
		},
	})
}

func (s *Shell) switchHostAsync(hostID, name string) {
	s.mu.Lock()
	if s.hostSwitcherBusy {
		s.mu.Unlock()
		return
	}
	s.hostSwitcherBusy = true
	ctx := s.shellCtx
	s.mu.Unlock()
	s.resetScreensForHostChange()
	s.store.Notify()

	go func() {
		err := s.store.ConnectHost(ctx, hostID)
		if err == nil {
			_, _ = s.store.FetchCompanionHealth(ctx)
			_, _ = s.store.FetchCompanionDevices(ctx)
		}
		s.mu.Lock()
		s.hostSwitcherBusy = false
		s.mu.Unlock()
		if err != nil {
			if ctx.Err() == nil {
				s.ShowToastWithTone(components.ToneDanger, api.PresentError(err))
			}
		} else {
			components.HapticSuccess()
			s.store.EnqueueUI(func() {
				s.hostSwitcherOpen = false
			})
			s.ShowToast(i18n.Tf("switcher.toast.switched", map[string]any{"name": name}))
		}
		s.store.Notify()
	}()
}

func (s *Shell) reconnectHostAsync() {
	s.mu.Lock()
	if s.hostSwitcherBusy {
		s.mu.Unlock()
		return
	}
	s.hostSwitcherBusy = true
	ctx := s.shellCtx
	s.mu.Unlock()
	s.store.Notify()

	go func() {
		err := s.store.ReconnectActiveHost(ctx)
		s.mu.Lock()
		s.hostSwitcherBusy = false
		s.mu.Unlock()
		if err != nil {
			if ctx.Err() == nil {
				s.ShowToastWithTone(components.ToneDanger, api.PresentError(err))
			}
		} else {
			components.HapticSuccess()
			s.ShowToast(i18n.T("switcher.toast.reconnected"))
		}
		s.store.Notify()
	}()
}

func (s *Shell) probeAllHostsAsync() {
	s.mu.Lock()
	if s.hostProbing {
		s.mu.Unlock()
		return
	}
	s.hostProbing = true
	ctx := s.shellCtx
	s.mu.Unlock()
	s.store.Notify()

	go func() {
		s.store.ProbeAllSavedHosts(ctx)
		s.mu.Lock()
		s.hostProbing = false
		s.mu.Unlock()
		s.store.Notify()
	}()
}

func (s *Shell) revokeDeviceAsync(dev api.CompanionDevice) {
	s.mu.Lock()
	if s.hostSwitcherBusy {
		s.mu.Unlock()
		return
	}
	s.hostSwitcherBusy = true
	ctx := s.shellCtx
	s.mu.Unlock()
	s.store.Notify()

	go func() {
		err := s.store.RevokeCompanionDevice(ctx, dev.DeviceID)
		s.mu.Lock()
		s.hostSwitcherBusy = false
		s.mu.Unlock()
		if err != nil {
			if ctx.Err() == nil {
				s.ShowToastWithTone(components.ToneDanger, api.PresentError(err))
			}
		} else {
			components.HapticSuccess()
			s.ShowToast(i18n.Tf("switcher.toast.revoked", map[string]any{"name": dev.DeviceName}))
		}
		s.store.Notify()
	}()
}
