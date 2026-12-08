package live_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestApprovalFocusCliActionOwnerLockTriLayerAndExpiration(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	setNow := func(next time.Time) {
		clockMu.Lock()
		now = next
		clockMu.Unlock()
	}

	exp := now.Add(7 * time.Minute)
	cliRaw, err := json.Marshal(api.CliActionConfirmationDecisionView{
		ActionCode:     "privacy.routing.downgrade",
		Domain:         "privacy",
		RiskLevel:      "critical",
		TargetSummary:  "Meeting notes task route",
		CommandPreview: "teamhub privacy routing set meeting_notes cloud_direct",
		RiskFlags:      api.CliActionRiskFlags{SecurityDowngrade: true},
		FrozenDiff: []api.CliActionDiffItem{
			{Field: "task_kind", After: "meeting_notes"},
			{Field: "routing_tier", Before: "local_only", After: "cloud_direct"},
		},
		AgentRationale: "Cloud model is faster for this meeting.",
		ActionDigest:   "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		CanRemember:    true,
	})
	if err != nil {
		t.Fatalf("marshal cli view: %v", err)
	}

	foreignRaw, err := json.Marshal(api.CliActionConfirmationDecisionView{
		ActionCode:     "models.remove",
		Domain:         "models",
		RiskLevel:      "critical",
		TargetSummary:  "Qwen 14B local weights",
		CommandPreview: "teamhub models remove qwen-14b",
		RiskFlags:      api.CliActionRiskFlags{Irreversible: true},
		FrozenDiff: []api.CliActionDiffItem{
			{Field: "model_id", Before: "qwen-14b"},
			{Field: "disk_size", Before: "9.2 GB", After: "0 B"},
		},
		AgentRationale: "Free local SSD space.",
		ActionDigest:   "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
		CanRemember:    true,
	})
	if err != nil {
		t.Fatalf("marshal foreign cli view: %v", err)
	}

	ownerActorID := "act_human_1"
	agentCard := api.MessageCardActorRef{ID: "ag_ops", Kind: "agent", DisplayName: "Ops Bot"}
	author := api.ActorRef{ID: "ag_ops", TenantID: srv.TenantID, Kind: "agent", DisplayName: "Ops Bot"}

	seqOwner, seqForeign := int64(301), int64(302)
	srv.MessagesByRoom["room_general"] = append(srv.MessagesByRoom["room_general"],
		api.Message{
			ID: "msg_cli_owner", TenantID: srv.TenantID, RoomID: "room_general", RoomSeq: &seqOwner,
			Author: author, MessageKind: "conversation", RawMessage: "Confirm CLI action",
			Card: &api.DecisionRequestedMessageCard{
				CardType: "decision_requested", DecisionID: "dec_cli_owner", Kind: "cli_action_confirmation",
				Status: "pending", Title: "SPOOFED FOCUS TITLE", Intent: "SPOOFED INTENT", Version: 1,
				ExpiresAt:             &exp,
				Requester:             agentCard,
				DecisionOwner:         api.MessageCardActorRef{ID: ownerActorID, Kind: "human", DisplayName: "Owner"},
				CliActionConfirmation: cliRaw,
			},
		},
		api.Message{
			ID: "msg_cli_foreign", TenantID: srv.TenantID, RoomID: "room_general", RoomSeq: &seqForeign,
			Author: author, MessageKind: "conversation", RawMessage: "Confirm CLI action (other owner)",
			Card: &api.DecisionRequestedMessageCard{
				CardType: "decision_requested", DecisionID: "dec_cli_foreign", Kind: "cli_action_confirmation",
				Status: "pending", Title: "SPOOFED FOREIGN TITLE", Version: 1,
				ExpiresAt:             &exp,
				Requester:             agentCard,
				DecisionOwner:         api.MessageCardActorRef{ID: "hu_someone_else", Kind: "human", DisplayName: "Jordan"},
				CliActionConfirmation: foreignRaw,
			},
		},
	)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	var authCalls int
	ctl := live.NewController(store, live.NavigationHooks{
		Now: getNow,
		OnAuthenticate: func(context.Context, string) error {
			authCalls++
			return nil
		},
	})
	defer ctl.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.View(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])

	// 1. Non-owner cannot see or trigger Approve/Inspect actions.
	ctl.OpenApprovalFocus("dec_cli_foreign", "room_general")
	for range 3 {
		tt.Frame()
		tt.Advance(150 * time.Millisecond)
	}
	if !tt.HasText("Delete local model") {
		t.Fatalf("expected authoritative title in Approval Focus, texts=%v", tt.Texts())
	}
	if tt.HasText("SPOOFED FOREIGN TITLE") {
		t.Fatal("spoofed title leaked into Approval Focus")
	}
	if !tt.HasText("Only Jordan can approve or deny this action.") {
		t.Fatalf("expected non-owner notice in Approval Focus dock, texts=%v", tt.Texts())
	}
	if tt.HasText("Inspect full details") || tt.HasText("Delete model") || tt.HasText("Keep model") {
		t.Fatalf("non-owner must not see action dock buttons, texts=%v", tt.Texts())
	}

	// 2. Owner sees Layer 1 title, inspects Layer 2 diff & collapsed Layer 3 rationale.
	ctl.OpenApprovalFocus("dec_cli_owner", "room_general")
	for range 3 {
		tt.Frame()
		tt.Advance(150 * time.Millisecond)
	}
	tr := ctl.FocusedApprovalTriage()
	if tr == nil || tr.Risk != edgemodel.RiskHigh {
		t.Fatalf("expected RiskHigh triage for cli_action_confirmation, got %+v", tr)
	}
	if tt.HasText("SPOOFED FOCUS TITLE") || tt.HasText("SPOOFED INTENT") {
		t.Fatal("spoofed title/intent leaked into owner Approval Focus")
	}
	if err := tt.Click("Inspect full details"); err != nil {
		t.Fatalf("click Inspect full details: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Routing tier") || !tt.HasText("- Local only") || !tt.HasText("+ Cloud direct") {
		t.Fatalf("expected localized frozen_diff in Approval Focus, texts=%v", tt.Texts())
	}
	if !tt.HasText("teamhub privacy routing set meeting_notes cloud_direct") {
		t.Fatalf("expected command_preview in Approval Focus, texts=%v", tt.Texts())
	}
	if tt.HasText("Cloud model is faster for this meeting.") {
		t.Fatal("Layer 3 rationale must default collapsed in Approval Focus")
	}
	// Scroll inside the Approval Focus sheet so the Layer 3 toggle is in-viewport and tap the sheet's toggle.
	toggleName := i18n.T("decision.cli_action.rationale_toggle_a11y")
	var sheetToggle *ui.AccessInfo
	for range 6 {
		all := tt.AccessAll()
		for i := len(all) - 1; i >= 0; i-- {
			if all[i].Name == toggleName && !all[i].Offscreen && all[i].Bounds.Y >= 60 && all[i].Bounds.Y+all[i].Bounds.H <= 760 {
				cp := all[i]
				sheetToggle = &cp
				break
			}
		}
		if sheetToggle != nil {
			break
		}
		tt.Scroll(195, 420, 0, 260)
		tt.Frame()
	}
	if sheetToggle == nil {
		t.Fatalf("could not locate visible %q toggle inside Approval Focus sheet", toggleName)
	}
	if sheetToggle.Bounds.H < theme.TouchTarget-0.5 {
		t.Fatalf("Layer 3 rationale toggle touch target %.1f < %.1fpt", sheetToggle.Bounds.H, theme.TouchTarget)
	}
	tt.ClickAt(sheetToggle.Bounds.X+sheetToggle.Bounds.W/2, sheetToggle.Bounds.Y+sheetToggle.Bounds.H/2)
	tt.Frame()
	if !tt.HasText("Cloud model is faster for this meeting.") {
		t.Fatalf("expected rationale after toggle click, texts=%v", tt.Texts())
	}

	// 3. Advance clock past ExpiresAt: dock immediately flips to expired and removes Approve/Deny buttons.
	setNow(exp.Add(5 * time.Second))
	tt.Frame()
	if !tt.HasText(i18n.T("decision.cli_action.expired_notice")) {
		t.Fatalf("expected expired notice in Approval Focus dock, texts=%v", tt.Texts())
	}
	if tt.HasText("Lower protection") || tt.HasText("Keep routing") || authCalls != 0 {
		t.Fatalf("expired Approval Focus must hide action buttons and skip biometrics; authCalls=%d texts=%v", authCalls, tt.Texts())
	}
}

func TestApprovalFocusCliActionMalformedPayloadFailsClosed(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	exp := now.Add(8 * time.Minute)
	ownerActorID := "act_human_1"
	agentCard := api.MessageCardActorRef{ID: "ag_ops", Kind: "agent", DisplayName: "Ops Bot"}
	author := api.ActorRef{ID: "ag_ops", TenantID: srv.TenantID, Kind: "agent", DisplayName: "Ops Bot"}

	seqBroken, seqNoDigest := int64(311), int64(312)
	srv.MessagesByRoom["room_general"] = append(srv.MessagesByRoom["room_general"],
		api.Message{
			ID: "msg_cli_broken", TenantID: srv.TenantID, RoomID: "room_general", RoomSeq: &seqBroken,
			Author: author, MessageKind: "conversation", RawMessage: "Broken payload",
			Card: &api.DecisionRequestedMessageCard{
				CardType: "decision_requested", DecisionID: "dec_cli_broken", Kind: "cli_action_confirmation",
				Status: "pending", Title: "SPOOFED BROKEN", Version: 1,
				ExpiresAt:             &exp,
				Requester:             agentCard,
				DecisionOwner:         api.MessageCardActorRef{ID: ownerActorID, Kind: "human", DisplayName: "Owner"},
				CliActionConfirmation: json.RawMessage(`"not-an-object"`),
			},
		},
		api.Message{
			ID: "msg_cli_nodigest", TenantID: srv.TenantID, RoomID: "room_general", RoomSeq: &seqNoDigest,
			Author: author, MessageKind: "conversation", RawMessage: "Missing digest",
			Card: &api.DecisionRequestedMessageCard{
				CardType: "decision_requested", DecisionID: "dec_cli_nodigest", Kind: "cli_action_confirmation",
				Status: "pending", Title: "SPOOFED NO DIGEST", Version: 1,
				ExpiresAt:             &exp,
				Requester:             agentCard,
				DecisionOwner:         api.MessageCardActorRef{ID: ownerActorID, Kind: "human", DisplayName: "Owner"},
				CliActionConfirmation: json.RawMessage(`{"action_code":"models.download","domain":"models","risk_level":"high"}`),
			},
		},
	)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	var authCalls int
	ctl := live.NewController(store, live.NavigationHooks{
		Now: func() time.Time { return now },
		OnAuthenticate: func(context.Context, string) error {
			authCalls++
			return nil
		},
	})
	defer ctl.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.View(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])

	for _, tc := range []struct {
		decID      string
		forbidBtn  string
		spoofTitle string
	}{
		{"dec_cli_broken", "Confirm action", "SPOOFED BROKEN"},
		{"dec_cli_nodigest", "Download", "SPOOFED NO DIGEST"},
	} {
		ctl.OpenApprovalFocus(tc.decID, "room_general")
		for range 5 {
			tt.Frame()
			tt.Advance(150 * time.Millisecond)
		}
		if !tt.HasText(i18n.T("decision.cli_action.invalid_payload")) {
			t.Fatalf("%s: expected invalid payload banner, texts=%v", tc.decID, tt.Texts())
		}
		if tt.HasText(tc.spoofTitle) || tt.HasText("Inspect full details") {
			t.Fatalf("%s: malformed payload must hide inspect CTA and spoofed title, texts=%v", tc.decID, tt.Texts())
		}
		if _, hasForbid := tt.Find(tc.forbidBtn); hasForbid {
			t.Fatalf("%s: malformed payload must hide approve button %q, texts=%v", tc.decID, tc.forbidBtn, tt.Texts())
		}
		if authCalls != 0 {
			t.Fatalf("%s: malformed payload must never invoke biometrics", tc.decID)
		}
	}
}

func TestApprovalFocusBiometricFallbackRaceGuardedOnClose(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	now := time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC)
	exp := now.Add(8 * time.Minute)
	cliRaw, _ := json.Marshal(api.CliActionConfirmationDecisionView{
		ActionCode:   "privacy.vault.clear",
		Domain:       "privacy",
		RiskLevel:    "critical",
		RiskFlags:    api.CliActionRiskFlags{Irreversible: true},
		ActionDigest: strings.Repeat("f", 64),
	})
	seq := int64(321)
	srv.MessagesByRoom["room_general"] = append(srv.MessagesByRoom["room_general"], api.Message{
		ID: "msg_cli_bio_race", TenantID: srv.TenantID, RoomID: "room_general", RoomSeq: &seq,
		Author: api.ActorRef{ID: "ag_ops", TenantID: srv.TenantID, Kind: "agent", DisplayName: "Ops Bot"},
		Card: &api.DecisionRequestedMessageCard{
			CardType: "decision_requested", DecisionID: "dec_cli_bio_race", Kind: "cli_action_confirmation",
			Status: "pending", Title: "SPOOFED", Version: 1,
			ExpiresAt:             &exp,
			Requester:             api.MessageCardActorRef{ID: "ag_ops", Kind: "agent", DisplayName: "Ops Bot"},
			DecisionOwner:         api.MessageCardActorRef{ID: "act_human_1", Kind: "human", DisplayName: "Owner"},
			CliActionConfirmation: cliRaw,
		},
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	authStarted := make(chan struct{})
	releaseAuth := make(chan struct{})
	ctl := live.NewController(store, live.NavigationHooks{
		Now: func() time.Time { return now },
		OnAuthenticate: func(context.Context, string) error {
			close(authStarted)
			<-releaseAuth
			return errors.ErrUnsupported
		},
	})
	defer ctl.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.View(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])

	ctl.OpenApprovalFocus("dec_cli_bio_race", "room_general")
	for range 5 {
		tt.Frame()
		tt.Advance(150 * time.Millisecond)
	}
	if err := tt.Click("Inspect full details"); err != nil {
		t.Fatalf("click Inspect full details: %v", err)
	}
	tt.Frame()
	if err := tt.Click("Clear vault"); err != nil {
		t.Fatalf("click Clear vault: %v", err)
	}
	select {
	case <-authStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnAuthenticate to start")
	}

	// Close Approval Focus before biometric fallback resolves.
	ctl.CloseApprovalFocus()
	tt.Frame()
	close(releaseAuth)
	time.Sleep(50 * time.Millisecond)
	for range 3 {
		tt.Frame()
		tt.Advance(100 * time.Millisecond)
	}
	if tt.HasText(i18n.T("handoff.approval.confirm_title")) {
		t.Fatalf("stale fallback confirm sheet opened after Approval Focus closed, texts=%v", tt.Texts())
	}
}
