package settings

import (
	"context"
	"errors"
	"strings"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (s *Screen) viewPreferencesSection(c *ui.Context) {
	t := c.Theme()

	var prefs config.AppPreferences
	if s.deps.Store != nil {
		prefs = s.deps.Store.Snapshot().Prefs
	} else {
		prefs = config.AppPreferences{
			Theme:               config.ThemeSystem,
			Language:            config.LanguageSystem,
			HapticsDisabled:     !s.hapticsEnabled,
			ComposerReturnSends: s.composerReturnSend,
		}
	}

	s.mu.Lock()
	bioChecked := s.bioChecked
	bioSupported := s.bioSupported
	bioKind := s.bioKind
	stats := s.cacheStats
	s.mu.Unlock()

	ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&s.scroll[SectionPreferences]).Children(func() {
		layout.ReadableWrap(c, layout.Of(c).ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(12, 16, 28, 16).Gap(components.ListGap(t)).Children(func() {
				if s.prefsError != "" {
					components.StatusBanner(c, components.ToneDanger, s.prefsError, i18n.T("common.dismiss"), func() {
						s.prefsError = ""
					})
				}
				if s.prefsNotice != "" {
					components.StatusBanner(c, components.ToneSuccess, s.prefsNotice, i18n.T("common.ok"), func() {
						s.prefsNotice = ""
					})
				}

				// When navigated via the top update banner (focus=updates), hoist App Updates
				// to the top of Preferences so it is immediately visible without scrolling.
				if s.updatesFocused {
					s.viewAppUpdatesCard(c, prefs)
				}

				// Biometric App Lock
				components.SectionCard(c, i18n.T("settings.prefs.security_title"), i18n.T("settings.prefs.security_subtitle"), nil, func() {
					bioOn := prefs.BiometricLock
					bioSub := i18n.T("settings.prefs.biometric_hint")
					if bioChecked && !bioSupported {
						bioSub = i18n.T("settings.prefs.biometric_unavailable")
					} else if bioSupported && bioKind != biometrics.None {
						if bioOn {
							bioSub = i18n.Tf("settings.prefs.biometric_enabled_via", map[string]any{"name": i18n.BiometricKindLabel(string(bioKind))})
						} else {
							bioSub = i18n.Tf("settings.prefs.biometric_off_via", map[string]any{"name": i18n.BiometricKindLabel(string(bioKind))})
						}
					}
					ui.Row(c).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, i18n.T("settings.prefs.biometric_label")).FontSize(14).FontWeight(600).TextColor(t.Text)
							ui.Text(c, bioSub).FontSize(12).TextColor(t.TextMuted)
						})
						canEnableBio := bioChecked && bioSupported
						sw := mobile.Switch(c, &bioOn).Label(i18n.T("settings.prefs.biometric_a11y")).Disabled(!canEnableBio && !bioOn)
						if sw.Changed() {
							if bioOn && !canEnableBio {
								return
							}
							if s.deps.Store != nil {
								_ = s.deps.Store.SetBiometricPreference(bioOn)
							}
							if s.deps.OnBiometricChanged != nil {
								s.deps.OnBiometricChanged(bioOn)
							}
						}
					})
				})

				// Appearance & Language
				components.SectionCard(c, i18n.T("appearance.title"), i18n.T("appearance.subtitle"), nil, func() {
					components.ThemeSegmentedSelector(c, prefs.Theme, func(next config.ThemePreference) {
						if s.deps.Store != nil {
							_ = s.deps.Store.SetThemePreference(next)
						}
						if s.deps.OnThemeChanged != nil {
							s.deps.OnThemeChanged(next)
						}
					})

					components.LanguageSegmentedSelector(c, prefs.Language, func(next config.LanguagePreference) {
						if s.deps.Store != nil {
							_ = s.deps.Store.SetLanguagePreference(next)
						}
						if s.deps.OnLanguageChanged != nil {
							s.deps.OnLanguageChanged(next)
						}
					})

					ui.Text(c, i18n.T("appearance.density")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
					densIdx := 0
					if prefs.CompactMode {
						densIdx = 1
					}
					if components.SegmentedControl(c, &densIdx, i18n.T("appearance.density_comfortable"), i18n.T("appearance.density_compact")) {
						prefs.CompactMode = densIdx == 1
						if s.deps.Store != nil {
							_ = s.deps.Store.UpdatePreferences(prefs)
						}
					}
				})

				// Interaction
				components.SectionCard(c, i18n.T("settings.prefs.interaction_title"), i18n.T("settings.prefs.interaction_subtitle"), nil, func() {
					hapticsOn := prefs.HapticsEnabled()
					ui.Row(c).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, i18n.T("settings.prefs.haptic_label")).FontSize(14).FontWeight(600).TextColor(t.Text)
							ui.Text(c, i18n.T("settings.prefs.haptic_sub")).FontSize(12).TextColor(t.TextMuted)
						})
						sw := mobile.Switch(c, &hapticsOn).Label(i18n.T("settings.prefs.haptic_a11y"))
						if sw.Changed() {
							s.hapticsEnabled = hapticsOn
							components.SetHapticsEnabled(hapticsOn)
							if hapticsOn {
								components.HapticLight()
							}
							if s.deps.Store != nil {
								_ = s.deps.Store.SetHapticsPreference(hapticsOn)
							}
							if s.deps.OnHapticsChanged != nil {
								s.deps.OnHapticsChanged(hapticsOn)
							}
						}
					})

					ui.Text(c, i18n.T("settings.prefs.return_key_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
					retIdx := 0
					if prefs.ComposerReturnSends {
						retIdx = 1
					}
					if components.SegmentedControl(c, &retIdx, i18n.T("settings.prefs.return_newline"), i18n.T("settings.prefs.return_send")) {
						sendOnEnter := retIdx == 1
						s.composerReturnSend = sendOnEnter
						if s.deps.Store != nil {
							s.deps.Store.SetComposerReturnSends(sendOnEnter)
						}
						if s.deps.OnComposerReturnChanged != nil {
							s.deps.OnComposerReturnChanged(sendOnEnter)
						}
					}
				})

				// App Updates (GitHub Releases on Android; clean version card on non-Android)
				if !s.updatesFocused {
					s.viewAppUpdatesCard(c, prefs)
				}

				// 3-Tier Relay Routing & Background Push Alerts
				s.viewRelayAndPushCard(c)

				// On-Device Small Models (Edge AI)
				s.viewEdgeAIPreferencesCard(c, prefs)

				// Privacy Airlock & Local Offload Savings (#07, strictly RAM-only)
				s.viewPrivacyRouterPreferencesCard(c)

				// Offline Cache
				components.SectionCard(c, i18n.T("settings.prefs.sqlite_title"), i18n.T("settings.prefs.sqlite_subtitle"), nil, func() {
					ui.Text(c, i18n.Tf("settings.prefs.sqlite_row1", map[string]any{
						"rooms":    stats.Rooms,
						"messages": stats.Messages,
						"work":     stats.WorkItems,
					})).FontSize(13).TextColor(t.Text)
					ui.Text(c, i18n.Tf("settings.prefs.sqlite_row2", map[string]any{
						"routines": stats.Routines,
						"notes":    stats.PocketNotes,
						"docs":     stats.Documents,
						"outbox":   stats.Outbox,
					})).FontSize(12).TextColor(t.TextMuted)

					clearBtn := components.DangerTouchButton(c, i18n.T("settings.prefs.clear_cache"), false)
					clearBtn.FillWidth()
					if clearBtn.Clicked() {
						s.refreshCacheStats(context.Background())
						s.clearCacheConfirm = true
					}
				})
			})
		})
	})
}

func (s *Screen) viewClearCacheConfirmSheet(c *ui.Context) {
	s.mu.Lock()
	pendingOutbox := s.cacheStats.Outbox
	s.mu.Unlock()

	msg := i18n.T("settings.prefs.clear_body")
	if pendingOutbox > 0 {
		msg = i18n.Tf("settings.prefs.clear_body_preserve_outbox", map[string]any{"count": pendingOutbox})
	}
	components.ActionSheet(c, &s.clearCacheConfirm, mobile.ActionSheetOptions{
		Title:   i18n.T("settings.prefs.clear_title"),
		Message: msg,
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("settings.prefs.clear_confirm"),
		Destructive: true,
		OnTap:       s.clearCacheAsync,
	})
}

func (s *Screen) clearCacheAsync() {
	go func() {
		ctx := context.Background()
		if s.deps.OnClearCache != nil {
			if err := s.deps.OnClearCache(ctx); err != nil {
				presented := api.PresentError(err)
				s.enqueueUI(func() {
					s.prefsNotice = ""
					s.prefsError = presented
					s.errorToast(presented)
				})
				return
			}
		}
		s.refreshCacheStats(ctx)
		s.mu.Lock()
		preserved := s.cacheStats.Outbox
		s.mu.Unlock()
		notice := i18n.T("settings.prefs.toast.cleared")
		if preserved > 0 {
			notice = i18n.Tf("settings.prefs.toast.cleared_preserved", map[string]any{"count": preserved})
		}
		s.enqueueUI(func() {
			s.prefsError = ""
			s.prefsNotice = notice
			s.toast(notice)
		})
	}()
}

func (s *Screen) viewEdgeAIPreferencesCard(c *ui.Context, prefs config.AppPreferences) {
	t := c.Theme()
	ex := theme.Extra(t)
	edge := config.NormalizeEdgeAIPreferences(prefs.EdgeAI)
	if !s.edgeBridgeInit {
		s.edgeBridgeDraft = edge.BridgeURL
		s.edgeBridgeInit = true
	}

	var edgeStatus edgemodel.EngineStatus
	var cacheStats state.Snapshot
	if s.deps.Store != nil {
		cacheStats = s.deps.Store.Snapshot()
		edgeStatus = cacheStats.EdgeStatus
	} else {
		edgeStatus = edgemodel.New(edge).Status()
	}

	statusLbl := i18n.T("edge.prefs.status_off")
	statusTone := components.ToneNeutral
	if edge.Enabled {
		if edgeStatus.Budget.Degraded {
			statusLbl = i18n.T("edge.prefs.status_guarded")
			statusTone = components.ToneWarning
		} else if edgeStatus.BridgeReachable {
			statusLbl = i18n.Tf("edge.prefs.status_bridge", map[string]any{"backend": edgemodel.BackendDisplayName(edgeStatus.ActiveBackend)})
			statusTone = components.ToneSuccess
		} else {
			statusLbl = i18n.T("edge.prefs.status_builtin")
			statusTone = components.ToneBrand
		}
	}

	saveEdge := func(next config.EdgeAIPreferences) {
		if s.deps.Store != nil {
			_ = s.deps.Store.SetEdgeAIPreferences(next)
		}
	}

	components.SectionCard(c, i18n.T("edge.prefs.title"), i18n.T("edge.prefs.subtitle"), func() {
		components.StatusDotPill(c, statusLbl, statusTone)
	}, func() {
		// Master opt-in switch.
		enabled := edge.Enabled
		ui.Row(c).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, i18n.T("edge.prefs.enable_label")).FontSize(14).FontWeight(600).TextColor(t.Text)
				ui.Text(c, i18n.T("edge.prefs.enable_sub")).FontSize(12).TextColor(t.TextMuted)
			})
			sw := mobile.Switch(c, &enabled).Label(i18n.T("edge.prefs.enable_a11y"))
			if sw.Changed() {
				components.HapticLight()
				edge.Enabled = enabled
				saveEdge(edge)
			}
		})

		if !edge.Enabled {
			return
		}

		// Runtime backend & optional loopback bridge URL.
		ui.Text(c, i18n.T("edge.prefs.backend_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
		backendIdx := 0
		switch edge.EffectiveBackend() {
		case "builtin":
			backendIdx = 1
		case "llama_cpp", "apple_fm", "mlx_swift", "litert":
			backendIdx = 2
		}
		if components.SegmentedControl(c, &backendIdx,
			i18n.T("edge.prefs.backend_auto"),
			i18n.T("edge.prefs.backend_builtin"),
			i18n.T("edge.prefs.backend_bridge")) {
			components.HapticLight()
			switch backendIdx {
			case 1:
				edge.Backend = "builtin"
			case 2:
				edge.Backend = "llama_cpp"
				if strings.TrimSpace(edge.BridgeURL) == "" {
					edge.BridgeURL = edgemodel.DefaultLocalBridgeURL
					s.edgeBridgeDraft = edge.BridgeURL
				}
			default:
				edge.Backend = "auto"
			}
			saveEdge(edge)
		}

		// Honest tier summary so everyday users know whether they are on the
		// zero-download built-in instant engine or an experimental native bridge.
		modeHintKey := "edge.prefs.mode_hint_builtin"
		if edgeStatus.BridgeReachable {
			modeHintKey = "edge.prefs.mode_hint_bridge_active"
		} else if backendIdx == 2 {
			modeHintKey = "edge.prefs.mode_hint_bridge_lab"
		}
		ui.Text(c, i18n.T(modeHintKey)).FontSize(11.5).TextColor(t.TextMuted)

		// Keep loopback bridge URL and neural model profiles tucked out of sight
		// in default Auto/Built-in modes until explicitly requested or connected.
		if backendIdx == 0 && !edgeStatus.BridgeReachable {
			advLbl := i18n.T("edge.prefs.bridge_advanced_show")
			if s.edgeBridgeAdvancedOpen {
				advLbl = i18n.T("edge.prefs.bridge_advanced_hide")
			}
			advBtn := components.CompactSecondaryButton(c, advLbl, nil, false)
			advBtn.MinHeight(theme.TouchTarget)
			if advBtn.Clicked() {
				components.HapticLight()
				s.edgeBridgeAdvancedOpen = !s.edgeBridgeAdvancedOpen
			}
		}

		showBridgeControls := backendIdx == 2 || edgeStatus.BridgeReachable || (backendIdx == 0 && s.edgeBridgeAdvancedOpen)
		if showBridgeControls {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
				in := ui.TextInput(c.Key("edge_bridge_url"), &s.edgeBridgeDraft).Grow(1).Basis(0).MinHeight(theme.TouchTarget).
					Placeholder(edgemodel.DefaultLocalBridgeURL).
					Label(i18n.T("edge.prefs.bridge_url_a11y"))
				if in.Changed() {
					edge.BridgeURL = strings.TrimSpace(s.edgeBridgeDraft)
					saveEdge(edge)
				}
				probeLbl := i18n.T("edge.prefs.probe_btn")
				if s.edgeProbeBusy {
					probeLbl = i18n.T("common.syncing")
				}
				probeBtn := components.CompactSecondaryButton(c, probeLbl, theme.IconRefresh, s.edgeProbeBusy)
				probeBtn.MinHeight(theme.TouchTarget)
				if probeBtn.Clicked() {
					components.HapticLight()
					edge.BridgeURL = strings.TrimSpace(s.edgeBridgeDraft)
					saveEdge(edge)
					s.probeEdgeBridgeAsync()
				}
			})
			if edgeStatus.LastProbeErr != "" {
				ui.Text(c, i18n.Tf("edge.prefs.bridge_fallback_hint", map[string]any{"err": edgeStatus.LastProbeErr})).
					FontSize(11.5).TextColor(t.TextMuted)
			}

			// Curated bridge model profiles (only surfaced alongside bridge controls).
			components.InsetDivider(c, 0)
			ui.Text(c, i18n.Tf("edge.prefs.models_title", map[string]any{"count": len(edgeStatus.Models)})).
				FontSize(12).FontWeight(600).TextColor(t.TextMuted)
			ui.Column(c).FillWidth().Gap(6).Children(func() {
				for _, prof := range edgeStatus.Models {
					prof := prof
					stTone := components.ToneNeutral
					switch prof.State {
					case edgemodel.ModelStateLoaded:
						stTone = components.ToneSuccess
					case edgemodel.ModelStateReady:
						stTone = components.ToneInfo
					case edgemodel.ModelStatePaused:
						stTone = components.ToneWarning
					}
					ui.Row(c.Key("edge_m_"+string(prof.ID))).FillWidth().Padding(9, 10).Radius(11).
						Background(ex.MutedBg).Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Gap(8).Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, prof.DisplayName).FontSize(13).FontWeight(600).TextColor(t.Text).MaxLines(1)
							ui.Text(c, i18n.Tf("edge.prefs.model_meta", map[string]any{
								"id":    string(prof.ID),
								"quant": prof.Quant,
								"ram":   i18n.FormatMemorySize(prof.MemoryBytes),
							})).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
						})
						components.StatusPill(c, i18n.StatusLabel(string(prof.State)), stTone)
						actLbl := i18n.T("edge.prefs.load_btn")
						if prof.State == edgemodel.ModelStateLoaded {
							actLbl = i18n.T("edge.prefs.unload_btn")
						}
						actBtn := components.CompactSecondaryButton(c, actLbl, nil, false)
						actBtn.MinHeight(theme.TouchTarget)
						if actBtn.Clicked() && s.deps.Store != nil {
							components.HapticLight()
							if prof.State == edgemodel.ModelStateLoaded {
								_ = s.deps.Store.UnloadEdgeModel(prof.ID)
							} else if err := s.deps.Store.LoadEdgeModel(prof.ID); err != nil {
								s.prefsError = api.PresentError(err)
							}
						}
					})
				}
			})
		}

		// Memory, Battery & Thermal Guardrails.
		components.InsetDivider(c, 0)
		ui.Text(c, i18n.T("edge.prefs.guardrails_title")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)

		memOptions := []int{512, 1024, 2048}
		memIdx := 1
		for i, mb := range memOptions {
			if edge.EffectiveMaxMemoryMB() == mb {
				memIdx = i
				break
			}
		}
		if components.SegmentedControl(c, &memIdx,
			i18n.T("edge.prefs.mem_512"),
			i18n.T("edge.prefs.mem_1024"),
			i18n.T("edge.prefs.mem_2048")) {
			edge.MaxMemoryMB = memOptions[memIdx]
			saveEdge(edge)
		}

		batOptions := []int{15, 20, 30}
		batIdx := 1
		for i, pct := range batOptions {
			if edge.EffectiveMinBatteryPercent() == pct {
				batIdx = i
				break
			}
		}
		if components.SegmentedControl(c, &batIdx,
			i18n.T("edge.prefs.bat_15"),
			i18n.T("edge.prefs.bat_20"),
			i18n.T("edge.prefs.bat_30")) {
			edge.MinBatteryPercent = batOptions[batIdx]
			saveEdge(edge)
		}

		thermIdx := 1
		switch edge.EffectiveThermalGuard() {
		case "strict":
			thermIdx = 0
		case "off":
			thermIdx = 2
		}
		if components.SegmentedControl(c, &thermIdx,
			i18n.T("edge.prefs.thermal_strict"),
			i18n.T("edge.prefs.thermal_balanced"),
			i18n.T("edge.prefs.thermal_off")) {
			switch thermIdx {
			case 0:
				edge.ThermalGuard = "strict"
			case 2:
				edge.ThermalGuard = "off"
			default:
				edge.ThermalGuard = "balanced"
			}
			saveEdge(edge)
		}

		// Per-scenario toggles (Scenarios A..E).
		components.InsetDivider(c, 0)
		ui.Text(c, i18n.T("edge.prefs.scenarios_title")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
		renderScenarioToggle := func(key, labelKey, subKey, a11yKey string, on bool, onChange func(bool)) {
			val := on
			ui.Row(c.Key(key)).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
					ui.Text(c, i18n.T(labelKey)).FontSize(13.5).FontWeight(600).TextColor(t.Text)
					ui.Text(c, i18n.T(subKey)).FontSize(11.5).TextColor(t.TextMuted)
				})
				sw := mobile.Switch(c, &val).Label(i18n.T(a11yKey))
				if sw.Changed() {
					components.HapticLight()
					onChange(val)
				}
			})
		}

		renderScenarioToggle("sc_a", "edge.prefs.sc_voice_label", "edge.prefs.sc_voice_sub", "edge.prefs.sc_voice_a11y",
			!edge.VoiceStructureDisabled, func(on bool) {
				edge.VoiceStructureDisabled = !on
				saveEdge(edge)
			})
		renderScenarioToggle("sc_b", "edge.prefs.sc_search_label", "edge.prefs.sc_search_sub", "edge.prefs.sc_search_a11y",
			!edge.HybridSearchDisabled, func(on bool) {
				edge.HybridSearchDisabled = !on
				saveEdge(edge)
			})
		renderScenarioToggle("sc_c", "edge.prefs.sc_triage_label", "edge.prefs.sc_triage_sub", "edge.prefs.sc_triage_a11y",
			!edge.DecisionTriageDisabled, func(on bool) {
				edge.DecisionTriageDisabled = !on
				saveEdge(edge)
			})
		renderScenarioToggle("sc_d", "edge.prefs.sc_guard_label", "edge.prefs.sc_guard_sub", "edge.prefs.sc_guard_a11y",
			!edge.DraftGuardDisabled, func(on bool) {
				edge.DraftGuardDisabled = !on
				saveEdge(edge)
			})
		if !edge.DraftGuardDisabled {
			modeIdx := 0
			if edge.EffectiveSecretGuardMode() == "warn" {
				modeIdx = 1
			}
			if components.SegmentedControl(c, &modeIdx,
				i18n.T("edge.prefs.secret_block"),
				i18n.T("edge.prefs.secret_warn")) {
				if modeIdx == 1 {
					edge.SecretGuardMode = "warn"
				} else {
					edge.SecretGuardMode = "block"
				}
				saveEdge(edge)
			}
		}
		renderScenarioToggle("sc_e", "edge.prefs.sc_assist_label", "edge.prefs.sc_assist_sub", "edge.prefs.sc_assist_a11y",
			!edge.EmergencyAssistDisabled, func(on bool) {
				edge.EmergencyAssistDisabled = !on
				saveEdge(edge)
			})

		// Vector index status + quick actions.
		ui.Text(c, i18n.Tf("edge.prefs.vectors_summary", map[string]any{
			"vectors": cacheStats.CacheStats.Embeddings,
			"memory":  cacheStats.CacheStats.MemoryEntries,
			"wiki":    cacheStats.CacheStats.WikiNodes,
		})).FontSize(11.5).TextColor(t.TextMuted)

		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			reidxLbl := i18n.T("edge.prefs.reindex_btn")
			if s.edgeReindexBusy {
				reidxLbl = i18n.T("common.syncing")
			}
			reidxBtn := components.SecondaryTouchButton(c, reidxLbl, s.edgeReindexBusy || s.deps.Store == nil)
			reidxBtn.Grow(1).Basis(0)
			if reidxBtn.Clicked() {
				components.HapticLight()
				s.reindexVectorsAsync()
			}
			if !edge.EmergencyAssistDisabled && s.deps.OnOpenEdgeAssistant != nil {
				openAssistBtn := components.PrimaryTouchButton(c, i18n.T("edge.assist.open_btn"), false)
				openAssistBtn.Grow(1).Basis(0)
				if openAssistBtn.Clicked() {
					components.HapticLight()
					s.deps.OnOpenEdgeAssistant()
				}
			}
		})
	})
}

func (s *Screen) probeEdgeBridgeAsync() {
	if s.deps.Store == nil || s.edgeProbeBusy {
		return
	}
	s.edgeProbeBusy = true
	go func() {
		st := s.deps.Store.ProbeEdgeBridge(context.Background())
		s.enqueueUI(func() {
			s.edgeProbeBusy = false
			if st.BridgeReachable {
				s.prefsNotice = i18n.Tf("edge.prefs.toast.bridge_ready", map[string]any{"backend": edgemodel.BackendDisplayName(st.ActiveBackend)})
				s.prefsError = ""
			} else {
				s.prefsNotice = i18n.T("edge.prefs.toast.bridge_fallback")
			}
		})
	}()
}

func (s *Screen) reindexVectorsAsync() {
	if s.deps.Store == nil || s.edgeReindexBusy {
		return
	}
	s.edgeReindexBusy = true
	go func() {
		n, err := s.deps.Store.ReindexCacheEmbeddings(context.Background())
		s.enqueueUI(func() {
			s.edgeReindexBusy = false
			if err != nil {
				s.prefsError = api.PresentError(err)
				return
			}
			s.prefsError = ""
			s.prefsNotice = i18n.Tf("edge.prefs.toast.reindexed", map[string]any{"count": n})
		})
	}()
}

func (s *Screen) viewRelayAndPushCard(c *ui.Context) {
	if s.deps.Store == nil {
		return
	}
	snap := s.deps.Store.Snapshot()
	if snap.ActiveHost == nil {
		return
	}
	t := c.Theme()
	ah := *snap.ActiveHost
	if s.pushDraftHostID != ah.ID {
		s.pushDraftHostID = ah.ID
		s.pushServiceDraft = ah.PushServiceURL
		if strings.TrimSpace(s.pushServiceDraft) == "" {
			s.pushServiceDraft = api.DefaultPushServiceURL
		}
		s.pushTokenDraft = ""
	}

	statusLbl := i18n.T("settings.push.status_off")
	statusTone := components.ToneNeutral
	if ah.PushEnabled {
		if snap.PushStatus.GrantActive {
			statusLbl = i18n.T("settings.push.status_active")
			statusTone = components.ToneSuccess
		} else {
			statusLbl = i18n.T("settings.push.status_pending")
			statusTone = components.ToneWarning
		}
	}

	components.SectionCard(c, i18n.T("settings.relay.title"), i18n.T("settings.relay.subtitle"), func() {
		components.StatusDotPill(c, statusLbl, statusTone)
	}, func() {
		tierName := i18n.T("connect.route_lan")
		switch snap.ActiveRouteTier {
		case "tailscale":
			tierName = i18n.T("connect.route_tailscale")
		case "relay":
			tierName = i18n.T("connect.route_relay")
		}
		ui.Text(c, i18n.Tf("settings.relay.active_tier", map[string]any{"tier": tierName})).
			FontSize(12.5).FontWeight(600).TextColor(t.Text)

		ui.Text(c, i18n.T("connect.route_pref_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
		routeIdx := 0
		switch ah.EffectivePreferredRoute() {
		case config.RoutePreferenceLAN:
			routeIdx = 1
		case config.RoutePreferenceTailscale:
			routeIdx = 2
		case config.RoutePreferenceRelay:
			routeIdx = 3
		}
		if components.SegmentedControl(c, &routeIdx,
			i18n.T("connect.route_auto"),
			i18n.T("connect.route_lan"),
			i18n.T("connect.route_tailscale"),
			i18n.T("connect.route_relay")) {
			components.HapticLight()
			nextRoute := config.RoutePreferenceAuto
			switch routeIdx {
			case 1:
				nextRoute = config.RoutePreferenceLAN
			case 2:
				nextRoute = config.RoutePreferenceTailscale
			case 3:
				nextRoute = config.RoutePreferenceRelay
			}
			go func(id, r string) {
				if err := s.deps.Store.SetHostPreferredRoute(context.Background(), id, r); err != nil {
					presented := api.PresentError(err)
					s.enqueueUI(func() {
						s.prefsError = presented
						s.errorToast(presented)
					})
					return
				}
				s.enqueueUI(func() {
					s.prefsError = ""
				})
			}(ah.ID, nextRoute)
		}

		components.InsetDivider(c, 0)

		pushOn := ah.PushEnabled
		repliesOn := ah.PushRepliesEnabled()
		decisionsOn := ah.PushDecisionsEnabled()
		whenActiveOn := ah.PushWhenActive

		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, i18n.T("settings.push.enable_label")).FontSize(14).FontWeight(600).TextColor(t.Text)
				ui.Text(c, i18n.T("settings.push.enable_sub")).FontSize(12).TextColor(t.TextMuted)
			})
			sw := mobile.Switch(c, &pushOn).Label(i18n.T("settings.push.enable_a11y"))
			if sw.Changed() {
				components.HapticLight()
				s.syncHostPushAsync(ah.ID, pushOn, repliesOn, decisionsOn, whenActiveOn, s.pushServiceDraft, s.pushTokenDraft)
			}
		})

		transportLbl, transportTone := pushTransportDisplay(snap.PushStatus)
		if pushOn || snap.PushStatus.EffectiveTransport() != pushbridge.TransportModeUnknown {
			ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Text(c, i18n.T("settings.push.transport_label")).FontSize(13).FontWeight(600).TextColor(t.TextMuted)
				components.StatusPill(c, transportLbl, transportTone)
			})
		}

		if !pushOn {
			oneTapBtn := components.PrimaryTouchButton(c, i18n.T("settings.push.enable_register_btn"), s.pushSyncBusy)
			oneTapBtn.FillWidth()
			if oneTapBtn.Clicked() {
				components.HapticLight()
				s.syncHostPushAsync(ah.ID, true, repliesOn, decisionsOn, whenActiveOn, s.pushServiceDraft, "")
			}
			return
		}

		if hint := pushbridge.PresentStatusHint(snap.PushStatus); hint != "" {
			ui.Text(c, hint).FontSize(12).TextColor(t.Warning)
		}

		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("settings.push.decisions_label")).FontSize(13).TextColor(t.Text).Grow(1).Basis(0)
			sw := mobile.Switch(c, &decisionsOn).Label(i18n.T("settings.push.decisions_a11y"))
			if sw.Changed() {
				s.syncHostPushAsync(ah.ID, pushOn, repliesOn, decisionsOn, whenActiveOn, s.pushServiceDraft, "")
			}
		})
		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("settings.push.replies_label")).FontSize(13).TextColor(t.Text).Grow(1).Basis(0)
			sw := mobile.Switch(c, &repliesOn).Label(i18n.T("settings.push.replies_a11y"))
			if sw.Changed() {
				s.syncHostPushAsync(ah.ID, pushOn, repliesOn, decisionsOn, whenActiveOn, s.pushServiceDraft, "")
			}
		})
		ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Text(c, i18n.T("settings.push.when_active_label")).FontSize(13).TextColor(t.Text).Grow(1).Basis(0)
			sw := mobile.Switch(c, &whenActiveOn).Label(i18n.T("settings.push.when_active_a11y"))
			if sw.Changed() {
				s.syncHostPushAsync(ah.ID, pushOn, repliesOn, decisionsOn, whenActiveOn, s.pushServiceDraft, "")
			}
		})

		components.FormField(c, i18n.T("settings.push.service_url_label"), i18n.T("settings.push.service_url_placeholder"), &s.pushServiceDraft, false)
		components.FormField(c, i18n.T("settings.push.token_label"), i18n.T("settings.push.token_placeholder"), &s.pushTokenDraft, true)
		if snap.PushStatus.TokenPreview != "" {
			ui.Text(c, i18n.Tf("settings.push.token_saved", map[string]any{"preview": snap.PushStatus.TokenPreview})).
				FontSize(11.5).TextColor(t.TextMuted)
		}

		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			regBtn := components.SecondaryTouchButton(c, i18n.T("settings.push.register_os_btn"), s.pushSyncBusy)
			regBtn.Grow(1).Basis(0)
			if regBtn.Clicked() {
				components.HapticLight()
				s.registerOSPushAsync(ah.ID, repliesOn, decisionsOn, whenActiveOn, s.pushServiceDraft, ah.PushServiceURL)
			}
			syncBtn := components.PrimaryTouchButton(c, i18n.T("settings.push.sync_btn"), s.pushSyncBusy)
			syncBtn.Grow(1).Basis(0)
			if syncBtn.Clicked() {
				components.HapticLight()
				s.syncHostPushAsync(ah.ID, true, repliesOn, decisionsOn, whenActiveOn, s.pushServiceDraft, s.pushTokenDraft)
			}
		})
	})
}

func pushTransportDisplay(st pushbridge.Status) (string, components.Tone) {
	switch st.EffectiveTransport() {
	case pushbridge.TransportModeDirectAPNs:
		if st.GrantActive {
			return i18n.T("settings.push.transport_apns"), components.ToneSuccess
		}
		return i18n.T("settings.push.transport_apns"), components.ToneInfo
	case pushbridge.TransportModeDirectFCM:
		if st.GrantActive {
			return i18n.T("settings.push.transport_fcm"), components.ToneSuccess
		}
		return i18n.T("settings.push.transport_fcm"), components.ToneInfo
	case pushbridge.TransportModeExpo:
		if st.GrantActive {
			return i18n.T("settings.push.transport_expo"), components.ToneSuccess
		}
		return i18n.T("settings.push.transport_expo"), components.ToneInfo
	default:
		return i18n.T("settings.push.transport_none"), components.ToneNeutral
	}
}

func (s *Screen) registerOSPushAsync(hostID string, replies, decisions, whenActive bool, draftServiceURL, currentServiceURL string) {
	if s.deps.Store == nil || s.pushSyncBusy {
		return
	}
	s.pushSyncBusy = true
	go func() {
		ctx := context.Background()
		err := s.deps.Store.RegisterOSPush(ctx, nil)
		// If the user edited the Push Service URL before tapping Register Device Push,
		// persist the updated service URL and re-sync the newly registered OS token.
		normDraft := strings.TrimRight(strings.TrimSpace(draftServiceURL), "/")
		normCurrent := strings.TrimRight(strings.TrimSpace(currentServiceURL), "/")
		if normDraft != "" && normDraft != normCurrent && !errors.Is(err, errors.ErrUnsupported) {
			_, err = s.deps.Store.ConfigureHostPush(ctx, hostID, true, replies, decisions, whenActive, normDraft, "")
		}
		s.enqueueUI(func() {
			s.pushSyncBusy = false
			if err != nil {
				s.prefsError = pushbridge.PresentError(err)
				return
			}
			s.pushTokenDraft = ""
			s.prefsError = ""
			s.prefsNotice = i18n.T("settings.push.saved")
		})
	}()
}

func (s *Screen) syncHostPushAsync(hostID string, enabled, replies, decisions, whenActive bool, serviceURL, manualToken string) {
	if s.deps.Store == nil || s.pushSyncBusy {
		return
	}
	s.pushSyncBusy = true
	go func() {
		_, err := s.deps.Store.ConfigureHostPush(context.Background(), hostID, enabled, replies, decisions, whenActive, serviceURL, manualToken)
		s.enqueueUI(func() {
			s.pushSyncBusy = false
			if err != nil {
				s.prefsError = pushbridge.PresentError(err)
				return
			}
			s.pushTokenDraft = ""
			s.prefsError = ""
			s.prefsNotice = i18n.T("settings.push.saved")
		})
	}()
}
