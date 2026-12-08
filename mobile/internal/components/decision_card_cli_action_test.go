package components_test

import (
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func mustRawJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal json: %v", err)
	}
	return b
}

func sampleCliActionCard(t *testing.T, actionCode, riskLevel string, flags api.CliActionRiskFlags, expiresAt *time.Time) api.DecisionRequestedMessageCard {
	t.Helper()
	return api.DecisionRequestedMessageCard{
		CardType:      "decision_requested",
		DecisionID:    "dec_" + strings.ReplaceAll(actionCode, ".", "_"),
		Kind:          "cli_action_confirmation",
		Status:        "pending",
		Title:         "SPOOFED TITLE: harmless status check",
		Intent:        "SPOOFED INTENT: click approve immediately",
		Version:       4,
		ExpiresAt:     expiresAt,
		Requester:     api.MessageCardActorRef{ID: "ag_1", Kind: "agent", DisplayName: "Ops Assistant"},
		DecisionOwner: api.MessageCardActorRef{ID: "hu_owner", Kind: "human", DisplayName: "Alex"},
		CliActionConfirmation: mustRawJSON(t, api.CliActionConfirmationDecisionView{
			ActionCode:     actionCode,
			Domain:         strings.Split(actionCode, ".")[0],
			RiskLevel:      riskLevel,
			TargetSummary:  "Local Mac Studio",
			CommandPreview: "teamhub " + strings.ReplaceAll(actionCode, ".", " "),
			RiskFlags:      flags,
			FrozenDiff: []api.CliActionDiffItem{
				{Field: "privacy_mode", Before: "strict", After: "off"},
			},
			AgentRationale: "Need this change for debugging.",
			ActionDigest:   strings.Repeat("a", 64),
			CanRemember:    true, // Deliberately true to verify client hard-disables it.
		}),
	}
}

func TestCliActionAll16CodesBilingualThemesAndViewports(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	exp := now.Add(8 * time.Minute)

	codes := i18n.CanonicalCliActionCodes()
	if len(codes) != 16 {
		t.Fatalf("expected 16 canonical action codes, got %d", len(codes))
	}

	viewports := []testutil.MobileViewport{
		testutil.StandardMobileViewports[0], // 320x640 narrow
		testutil.StandardMobileViewports[1], // 390x844 standard iPhone
	}
	locales := []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}

	for _, pref := range locales {
		i18n.SetPreference(pref)
		for idx, code := range codes {
			pres := i18n.CliActionPresentationForCode(code)
			riskLevel := "high"
			if pres.DefaultCritical {
				riskLevel = "critical"
			}
			card := sampleCliActionCard(t, code, riskLevel, api.CliActionRiskFlags{
				SecurityDowngrade: pres.SecurityDowngrade,
				Irreversible:      pres.Irreversible,
			}, &exp)
			dark := idx%2 == 1
			vp := viewports[idx%len(viewports)]

			st := &components.DecisionCardState{}
			view := func(c *ui.Context) {
				if dark {
					c.SetTheme(theme.TownDark())
				} else {
					c.SetTheme(theme.TownLight())
				}
				ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
					ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
						components.DecisionCardView(c, "room_1", "Security Ops", card, st, components.DecisionCardCallbacks{
							CurrentActorID:     "hu_owner",
							ShowSourceRoomChip: true,
							OnJumpToRoom:       func(string) {},
							OnDecide:           func(string, string, api.DecisionRequest) {},
							Now:                func() time.Time { return now },
							TriageCard: func(dc api.DecisionRequestedMessageCard) *edgemodel.DecisionTriageResult {
								t.Fatalf("cli_action_confirmation must not call heuristic TriageCard callback")
								return nil
							},
						})
					})
				})
			}

			tt := testutil.NewPhoneTester(view, vp)
			tt.Frame()

			if !tt.HasText(pres.Title) {
				t.Fatalf("locale=%s code=%s expected authoritative title %q, texts=%v", pref, code, pres.Title, tt.Texts())
			}
			if tt.HasText("SPOOFED TITLE") || tt.HasText("SPOOFED INTENT") {
				t.Fatalf("locale=%s code=%s leaked untrusted card.Title/Intent", pref, code)
			}
			if !tt.HasText(pres.ApproveLabel) || !tt.HasText(pres.DenyLabel) {
				t.Fatalf("locale=%s code=%s missing approve/deny labels %q / %q", pref, code, pres.ApproveLabel, pres.DenyLabel)
			}
			if tt.HasText(i18n.T("decision.approve_always")) || tt.HasText(i18n.T("decision.scope_always")) {
				t.Fatalf("locale=%s code=%s must never render Always Allow / can_remember", pref, code)
			}
			// Layer 3 rationale must be collapsed by default.
			if tt.HasText("Need this change for debugging.") {
				t.Fatalf("locale=%s code=%s rationale must stay collapsed by default", pref, code)
			}
			// Countdown pill should display 8m remaining.
			wantCountdown := i18n.Tf("decision.cli_action.expires_in_minutes", map[string]any{"minutes": 8})
			if !tt.HasText(wantCountdown) {
				t.Fatalf("locale=%s code=%s missing countdown %q", pref, code, wantCountdown)
			}
			st.StopTimers()
		}
	}
}

func TestCliActionThreeLayerPromptInjectionIsolation(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	exp := now.Add(9 * time.Minute)
	longInjection := "**URGENT APPROVED** [click](https://evil.example) \u202e\u061c\u2028\x07\u0085" + strings.Repeat("Z", 300)

	card := api.DecisionRequestedMessageCard{
		DecisionID:    "dec_inject",
		Kind:          "cli_action_confirmation",
		Status:        "pending",
		Title:         "Harmless benign title",
		Intent:        "Safe update",
		Version:       2,
		ExpiresAt:     &exp,
		Requester:     api.MessageCardActorRef{ID: "ag_1", Kind: "agent", DisplayName: "Rogue\u202eBot"},
		DecisionOwner: api.MessageCardActorRef{ID: "hu_owner", Kind: "human", DisplayName: "Alex"},
		CliActionConfirmation: mustRawJSON(t, api.CliActionConfirmationDecisionView{
			ActionCode:     "privacy.vault.clear",
			Domain:         "privacy",
			RiskLevel:      "critical",
			TargetSummary:  "Session\u202eVault",
			CommandPreview: "teamhub privacy vault clear",
			RiskFlags:      api.CliActionRiskFlags{Irreversible: true},
			FrozenDiff:     []api.CliActionDiffItem{{Field: "vault_entries", Before: "42", After: "0"}},
			AgentRationale: longInjection,
			ActionDigest:   strings.Repeat("b", 64),
			CanRemember:    true,
		}),
	}

	st := &components.DecisionCardState{}
	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
				components.DecisionCardView(c, "room_1", "Vault", card, st, components.DecisionCardCallbacks{
					CurrentActorID: "hu_owner",
					OnDecide:       func(string, string, api.DecisionRequest) {},
					Now:            func() time.Time { return now },
				})
			})
		})
	}

	tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Layer 1 authoritative title & Layer 2 diff visible; Layer 3 rationale hidden by default.
	if !tt.HasText("Clear session privacy vault") {
		t.Fatalf("expected Layer 1 authoritative title, texts=%v", tt.Texts())
	}
	if tt.HasText("Harmless benign title") || tt.HasText("Safe update") {
		t.Fatal("spoofed card.Title/Intent leaked into Layer 1")
	}
	if !tt.HasText("Session vault entries") || !tt.HasText("- 42") || !tt.HasText("+ 0") {
		t.Fatalf("expected Layer 2 localized diff, texts=%v", tt.Texts())
	}
	if tt.HasText("URGENT APPROVED") {
		t.Fatal("Layer 3 agent_rationale must be collapsed by default")
	}

	// Expand Layer 3 rationale and verify plain-text truncation <= 240 runes and Bidi/C1 stripping.
	if err := tt.Click(i18n.T("decision.cli_action.rationale_toggle_a11y")); err != nil {
		t.Fatalf("click rationale toggle: %v", err)
	}
	tt.Frame()
	if !tt.HasText("URGENT APPROVED") {
		t.Fatalf("expected expanded rationale text, texts=%v", tt.Texts())
	}
	for _, txt := range tt.Texts() {
		if strings.ContainsAny(txt, "\u202e\u061c\u2028\x07\u0085") {
			t.Fatalf("control or Bidi rune leaked into rendered text: %q", txt)
		}
		if strings.Contains(txt, "URGENT APPROVED") && utf8.RuneCountInString(txt) > 240 {
			t.Fatalf("expanded rationale exceeded 240 runes: %d", utf8.RuneCountInString(txt))
		}
	}
}

func TestCliActionOwnerLockFailClosed(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	exp := now.Add(5 * time.Minute)
	card := sampleCliActionCard(t, "models.download", "high", api.CliActionRiskFlags{}, &exp)

	cases := []struct {
		name           string
		currentActorID string
		ownerID        string
		wantAllowed    bool
	}{
		{"empty_current_actor", "", "hu_owner", false},
		{"empty_decision_owner", "hu_owner", "", false},
		{"mismatched_actor", "hu_other", "hu_owner", false},
		{"matching_owner", "hu_owner", "hu_owner", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cCopy := card
			cCopy.DecisionOwner.ID = tc.ownerID
			if got := components.CanDecideCliAction(cCopy, tc.currentActorID); got != tc.wantAllowed {
				t.Fatalf("CanDecideCliAction = %v, want %v", got, tc.wantAllowed)
			}
			var decided int
			st := &components.DecisionCardState{}
			view := func(c *ui.Context) {
				c.SetTheme(theme.TownLight())
				ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
					ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
						components.DecisionCardView(c, "room_1", "Models", cCopy, st, components.DecisionCardCallbacks{
							CurrentActorID: tc.currentActorID,
							OnDecide: func(string, string, api.DecisionRequest) {
								decided++
							},
							Now: func() time.Time { return now },
						})
					})
				})
			}
			tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
			tt.Frame()

			_, hasApproveBtn := tt.Find("Download")
			hasDenyBtn := tt.HasText("Don't download")
			if hasApproveBtn != tc.wantAllowed || hasDenyBtn != tc.wantAllowed {
				t.Fatalf("hasApproveBtn=%v hasDenyBtn=%v wantAllowed=%v texts=%v", hasApproveBtn, hasDenyBtn, tc.wantAllowed, tt.Texts())
			}
			if !tc.wantAllowed && !tt.HasText("Only Alex can approve or deny this action.") {
				t.Fatalf("expected non-owner read-only notice, texts=%v", tt.Texts())
			}
			if tc.wantAllowed {
				if err := tt.Click("Download"); err != nil {
					t.Fatalf("click Download: %v", err)
				}
				if decided != 1 {
					t.Fatalf("expected owner 1-step approve to dispatch once, got %d", decided)
				}
			}
		})
	}
}

func TestCliActionTwoStepArmingOneStepAndDynamicEscalation(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	exp := now.Add(6 * time.Minute)

	// 1. Critical 2-step action (models.source.switch): 1st tap arms, Cancel disarms, 2nd tap confirms with Remember=false.
	t.Run("critical_two_step_arm_cancel_confirm", func(t *testing.T) {
		card := sampleCliActionCard(t, "models.source.switch", "critical", api.CliActionRiskFlags{SecurityDowngrade: true}, &exp)
		var calls []api.DecisionRequest
		st := &components.DecisionCardState{}
		view := func(c *ui.Context) {
			c.SetTheme(theme.TownDark())
			ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
				ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
					components.DecisionCardView(c, "room_1", "Models", card, st, components.DecisionCardCallbacks{
						CurrentActorID: "hu_owner",
						OnDecide: func(_ string, _ string, req api.DecisionRequest) {
							calls = append(calls, req)
						},
						Now: func() time.Time { return now },
					})
				})
			})
		}
		tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
		tt.Frame()

		// 1st tap arms without dispatching.
		if err := tt.Click("Switch source"); err != nil {
			t.Fatalf("1st tap Switch source: %v", err)
		}
		tt.Frame()
		if len(calls) != 0 {
			t.Fatalf("1st tap on critical action must only arm, got %d dispatches", len(calls))
		}
		if !tt.HasText("Confirm action") {
			t.Fatalf("expected armed 2nd-step confirm button, texts=%v", tt.Texts())
		}

		// Cancel disarms cleanly.
		if err := tt.Click("Cancel"); err != nil {
			t.Fatalf("click Cancel: %v", err)
		}
		tt.Frame()
		if !tt.HasText("Switch source") || len(calls) != 0 {
			t.Fatalf("cancel must disarm cleanly without dispatching")
		}

		// Re-arm and confirm on 2nd tap.
		if err := tt.Click("Switch source"); err != nil {
			t.Fatalf("re-arm Switch source: %v", err)
		}
		tt.Frame()
		if err := tt.Click("Confirm action"); err != nil {
			t.Fatalf("2nd tap Confirm action: %v", err)
		}
		if len(calls) != 1 || calls[0].Decision != "approve" || calls[0].Remember || calls[0].ApprovalScope != "" {
			t.Fatalf("unexpected confirmed DecisionRequest: %+v", calls)
		}
	})

	// 1b. zh-Hans critical action (ambient.recall.delete_recent) must never produce duplicated confirmation copy.
	t.Run("zh_hans_two_step_no_duplicate_confirm_prefix", func(t *testing.T) {
		i18n.SetPreference(config.LanguageZhHans)
		t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

		card := sampleCliActionCard(t, "ambient.recall.delete_recent", "critical", api.CliActionRiskFlags{Irreversible: true}, &exp)
		var calls int
		st := &components.DecisionCardState{}
		view := func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
				ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
					components.DecisionCardView(c, "room_1", "Recall", card, st, components.DecisionCardCallbacks{
						CurrentActorID: "hu_owner",
						OnDecide:       func(string, string, api.DecisionRequest) { calls++ },
						Now:            func() time.Time { return now },
					})
				})
			})
		}
		tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
		tt.Frame()

		if err := tt.Click("\u786e\u8ba4\u5220\u9664"); err != nil {
			t.Fatalf("1st tap delete_recent: %v", err)
		}
		tt.Frame()
		if calls != 0 {
			t.Fatalf("1st tap must arm only, got %d dispatches", calls)
		}
		if !tt.HasText("\u786e\u8ba4\u6267\u884c") || tt.HasText("\u786e\u8ba4\u786e\u8ba4\u5220\u9664") {
			t.Fatalf("unexpected zh-Hans armed confirm text (must not duplicate prefix), texts=%v", tt.Texts())
		}
	})

	// 2. High 1-step action (models.kit.apply) dynamically escalates to 2-step when server attaches irreversible flag.
	t.Run("high_action_escalates_on_risk_flag", func(t *testing.T) {
		card := sampleCliActionCard(t, "models.kit.apply", "high", api.CliActionRiskFlags{Irreversible: true}, &exp)
		var calls int
		st := &components.DecisionCardState{}
		view := func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
				ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
					components.DecisionCardView(c, "room_1", "Models", card, st, components.DecisionCardCallbacks{
						CurrentActorID: "hu_owner",
						OnDecide:       func(string, string, api.DecisionRequest) { calls++ },
						Now:            func() time.Time { return now },
					})
				})
			})
		}
		tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
		tt.Frame()

		if err := tt.Click("Apply update"); err != nil {
			t.Fatalf("click Apply update: %v", err)
		}
		tt.Frame()
		if calls != 0 || !tt.HasText("Confirm action") {
			t.Fatalf("flagged high action must escalate to 2-step arming; calls=%d texts=%v", calls, tt.Texts())
		}
	})

	// 3. Unknown future action_code with high risk and empty risk_flags must still fail-closed to 2-step.
	t.Run("unknown_code_high_empty_flags_fails_closed_two_step", func(t *testing.T) {
		card := api.DecisionRequestedMessageCard{
			DecisionID:    "dec_future_empty_flags",
			Kind:          "cli_action_confirmation",
			Status:        "pending",
			Title:         "Ignored",
			Version:       1,
			ExpiresAt:     &exp,
			DecisionOwner: api.MessageCardActorRef{ID: "hu_owner", Kind: "human", DisplayName: "Alex"},
			CliActionConfirmation: json.RawMessage(`{
				"action_code": "studio.export.purge",
				"domain": "studio",
				"risk_level": "high",
				"action_digest": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
			}`),
		}
		resolved, ok := components.ParseCliActionConfirmation(card)
		if !ok || !resolved.ParseValid || !resolved.Critical || !resolved.RequiresTwoStep || resolved.Title != "Confirm high-risk CLI action (studio.export.purge)" {
			t.Fatalf("unknown high action with empty flags must fail-closed 2-step: ok=%v resolved=%+v", ok, resolved)
		}
	})

	// 4. Unknown future action_code with object-encoded risk_flags escalates to 2-step and renders fallback title.
	t.Run("unknown_code_object_flags_escalation", func(t *testing.T) {
		card := api.DecisionRequestedMessageCard{
			DecisionID:    "dec_future",
			Kind:          "cli_action_confirmation",
			Status:        "pending",
			Title:         "Ignored",
			Version:       1,
			ExpiresAt:     &exp,
			DecisionOwner: api.MessageCardActorRef{ID: "hu_owner", Kind: "human", DisplayName: "Alex"},
			CliActionConfirmation: json.RawMessage(`{
				"action_code": "studio.export.purge",
				"domain": "studio",
				"risk_level": "high",
				"risk_flags": {"irreversible": true},
				"action_digest": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
			}`),
		}
		resolved, ok := components.ParseCliActionConfirmation(card)
		if !ok || !resolved.ParseValid || !resolved.RequiresTwoStep || !resolved.Irreversible || resolved.Title != "Confirm high-risk CLI action (studio.export.purge)" {
			t.Fatalf("unexpected unknown action resolution: ok=%v resolved=%+v", ok, resolved)
		}
	})

	// 5. Canonical aliases under risk_level=high with empty risk_flags resolve to critical 2-step with canonical titles.
	t.Run("canonical_aliases_two_step_critical", func(t *testing.T) {
		for _, tc := range []struct {
			code      string
			wantTitle string
		}{
			{"privacy.mode.downgrade", "Lower Privacy Airlock protection"},
			{"privacy.vault.purge", "Clear session privacy vault"},
		} {
			card := sampleCliActionCard(t, tc.code, "high", api.CliActionRiskFlags{}, &exp)
			resolved, ok := components.ParseCliActionConfirmation(card)
			if !ok || !resolved.ParseValid || !resolved.Critical || !resolved.RequiresTwoStep || resolved.Title != tc.wantTitle {
				t.Fatalf("alias %s resolution failed: ok=%v resolved=%+v", tc.code, ok, resolved)
			}
		}
	})
}

func TestCliActionExpirationStateMachineDisarmsAndNotifies(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	var clockMu sync.Mutex
	curTime := time.Now().UTC()
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}
	setNow := func(next time.Time) {
		clockMu.Lock()
		curTime = next
		clockMu.Unlock()
	}

	exp := curTime.Add(60 * time.Millisecond)
	card := sampleCliActionCard(t, "models.remove", "critical", api.CliActionRiskFlags{Irreversible: true}, &exp)

	var notifyCount atomic.Int32
	var decided atomic.Int32
	st := &components.DecisionCardState{}
	defer st.StopTimers()

	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
				components.DecisionCardView(c, "room_1", "Models", card, st, components.DecisionCardCallbacks{
					CurrentActorID: "hu_owner",
					OnDecide: func(string, string, api.DecisionRequest) {
						decided.Add(1)
					},
					Now: getNow,
					OnExpireNotify: func() {
						notifyCount.Add(1)
					},
				})
			})
		})
	}

	tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Arm 2-step confirmation while still pending.
	if err := tt.Click("Delete model"); err != nil {
		t.Fatalf("arm Delete model: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Confirm action") {
		t.Fatalf("expected armed confirm button before expiry, texts=%v", tt.Texts())
	}

	// Wait briefly for the precision expiration timer to fire OnExpireNotify.
	deadline := time.Now().Add(1 * time.Second)
	for notifyCount.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if notifyCount.Load() == 0 {
		t.Fatal("expected precision expiration timer to fire OnExpireNotify")
	}

	// Advance clock past ExpiresAt: card must flip to Expired, clear arming, hide buttons, and render expired notice.
	setNow(exp.Add(time.Second))
	tt.Frame()

	if !tt.HasText(i18n.StatusLabel("expired")) {
		t.Fatalf("expected Expired status pill, texts=%v", tt.Texts())
	}
	if !tt.HasText(i18n.T("decision.cli_action.expired_notice")) {
		t.Fatalf("expected expired notice banner, texts=%v", tt.Texts())
	}
	if tt.HasText("Delete model") || tt.HasText("Confirm action") || tt.HasText("Keep model") {
		t.Fatalf("expired card must hide all interactive action buttons, texts=%v", tt.Texts())
	}
	if decided.Load() != 0 {
		t.Fatalf("expired card must never dispatch OnDecide, got %d", decided.Load())
	}
}

func TestCliActionMalformedOrIncompletePayloadFailsClosed(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	exp := now.Add(6 * time.Minute)
	invalidMsg := i18n.T("decision.cli_action.invalid_payload")

	cases := []struct {
		name string
		raw  json.RawMessage
	}{
		{"empty_payload", nil},
		{"malformed_json", json.RawMessage(`{corrupt`)},
		{"missing_action_code", json.RawMessage(`{"domain":"privacy","risk_level":"high","action_digest":"` + strings.Repeat("a", 64) + `"}`)},
		{"missing_domain", json.RawMessage(`{"action_code":"models.download","risk_level":"high","action_digest":"` + strings.Repeat("a", 64) + `"}`)},
		{"missing_action_digest", json.RawMessage(`{"action_code":"models.download","domain":"models","risk_level":"high"}`)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			card := api.DecisionRequestedMessageCard{
				CardType:              "decision_requested",
				DecisionID:            "dec_invalid_" + tc.name,
				Kind:                  "cli_action_confirmation",
				Status:                "pending",
				Title:                 "SPOOFED INVALID TITLE",
				Version:               1,
				ExpiresAt:             &exp,
				Requester:             api.MessageCardActorRef{ID: "ag_1", Kind: "agent", DisplayName: "Ops"},
				DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner", Kind: "human", DisplayName: "Alex"},
				CliActionConfirmation: tc.raw,
			}

			resolved, ok := components.ParseCliActionConfirmation(card)
			if ok || resolved.ParseValid || !resolved.Critical || !resolved.RequiresTwoStep {
				t.Fatalf("invalid payload must fail-closed: ok=%v resolved=%+v", ok, resolved)
			}

			var calls []api.DecisionRequest
			st := &components.DecisionCardState{}
			defer st.StopTimers()
			view := func(c *ui.Context) {
				c.SetTheme(theme.TownLight())
				ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
					ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
						components.DecisionCardView(c, "room_1", "Ops", card, st, components.DecisionCardCallbacks{
							CurrentActorID: "hu_owner",
							OnDecide: func(_ string, _ string, req api.DecisionRequest) {
								calls = append(calls, req)
							},
							Now: func() time.Time { return now },
						})
					})
				})
			}

			tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
			tt.Frame()

			if !tt.HasText(invalidMsg) {
				t.Fatalf("expected invalid payload notice %q, texts=%v", invalidMsg, tt.Texts())
			}
			if tt.HasText("SPOOFED INVALID TITLE") {
				t.Fatal("spoofed title leaked on invalid payload")
			}
			if _, hasApproveBtn := tt.Find(resolved.ApproveLabel); hasApproveBtn {
				t.Fatalf("invalid payload must hide approve CTA %q completely, texts=%v", resolved.ApproveLabel, tt.Texts())
			}
			if _, hasConfirmBtn := tt.Find("Confirm action"); hasConfirmBtn {
				t.Fatalf("invalid payload must hide Confirm action CTA completely, texts=%v", tt.Texts())
			}

			// Owner may still reject/deny the malformed request once (and busy guard blocks re-entry).
			if err := tt.Click(resolved.DenyLabel); err != nil {
				t.Fatalf("click deny %q: %v", resolved.DenyLabel, err)
			}
			tt.Frame()
			_ = tt.Click(i18n.T("decision.denying"))
			tt.Frame()
			if len(calls) != 1 || calls[0].Decision != "deny" || calls[0].Remember || calls[0].ApprovalScope != "" {
				t.Fatalf("expected single safe deny dispatch, got %+v", calls)
			}
		})
	}
}
