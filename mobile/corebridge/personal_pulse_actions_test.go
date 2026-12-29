package corebridge

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestPersonalPulseDemoModeLifecycle(t *testing.T) {
	t.Parallel()

	cfg, _ := json.Marshal(StartConfig{
		Platform: "android",
		DataDir:  t.TempDir(),
		DemoMode: true,
	})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// 1. Load Today's Brief (edition + curation).
	brief := dispatchWorkTestAction[PersonalPulseBriefDTO](t, rt, "pulse.brief.get", map[string]any{})
	if !brief.Demo || len(brief.Edition.Moments) != 4 || brief.Curation == nil {
		t.Fatalf("unexpected demo brief: %+v", brief)
	}
	if len(brief.Curation.MutedTopics) != 2 {
		t.Fatalf("expected 2 seeded quieted topics, got %v", brief.Curation.MutedTopics)
	}

	// 2. Mark seen clears is_new.
	seen := dispatchWorkTestAction[PersonalPulseSeenDTO](t, rt, "pulse.brief.markSeen", map[string]any{})
	if !seen.Demo || seen.LastSeenAt == "" {
		t.Fatalf("unexpected seen result: %+v", seen)
	}

	// 3. Feedback: Save to Pocket Notes, Snooze 8h, Less like this + Undo restore.
	pocket := dispatchWorkTestAction[PersonalPulseFeedbackResultDTO](t, rt, "pulse.moment.feedback", map[string]any{
		"moment_key":    "demo_mom_goal_1",
		"action":        "keep_note",
		"subject_title": "Release checkpoint ready to verify",
	})
	if !pocket.Result.SavedToPocketNote {
		t.Fatalf("expected saved_to_pocket_note=true, got %+v", pocket.Result)
	}

	snooze := dispatchWorkTestAction[PersonalPulseFeedbackResultDTO](t, rt, "pulse.moment.feedback", map[string]any{
		"moment_key":   "demo_mom_meeting_2",
		"action":       "follow_up_later",
		"snooze_hours": 8,
	})
	if snooze.Result.SnoozedUntil == "" {
		t.Fatalf("expected snoozed_until set, got %+v", snooze.Result)
	}

	mute := dispatchWorkTestAction[PersonalPulseFeedbackResultDTO](t, rt, "pulse.moment.feedback", map[string]any{
		"moment_key":      "demo_mom_agent_3",
		"action":          "stay_silent",
		"topic_signature": "overnight-dependency-check",
	})
	if !mute.Result.Muted {
		t.Fatalf("expected muted=true, got %+v", mute.Result)
	}

	// Default stream hides snoozed & muted cards.
	afterHide := dispatchWorkTestAction[PersonalPulseBriefDTO](t, rt, "pulse.brief.get", map[string]any{})
	if len(afterHide.Edition.Moments) != 2 || afterHide.Edition.HiddenCount != 2 {
		t.Fatalf("expected 2 visible / 2 hidden, got visible=%d hidden=%d", len(afterHide.Edition.Moments), afterHide.Edition.HiddenCount)
	}

	// Undo mute via acknowledge restores the card cleanly.
	undo := dispatchWorkTestAction[PersonalPulseFeedbackResultDTO](t, rt, "pulse.moment.feedback", map[string]any{
		"moment_key": "demo_mom_agent_3",
		"action":     "acknowledge",
	})
	if undo.Result.Muted {
		t.Fatalf("expected undo acknowledge to unmute, got %+v", undo.Result)
	}
	afterUndo := dispatchWorkTestAction[PersonalPulseBriefDTO](t, rt, "pulse.brief.get", map[string]any{})
	if len(afterUndo.Edition.Moments) != 3 || afterUndo.Edition.HiddenCount != 1 {
		t.Fatalf("expected 3 visible / 1 hidden after undo, got visible=%d hidden=%d", len(afterUndo.Edition.Moments), afterUndo.Edition.HiddenCount)
	}

	// 4. Preferences update (focus prompt, unmute one topic, morning hour).
	updatedPrefs := dispatchWorkTestAction[PersonalPulsePreferencesDTO](t, rt, "pulse.preferences.update", map[string]any{
		"focus_prompt":         "Focus on Wave 3 mobile release",
		"muted_topics":         []string{"Newsletter roundups"},
		"auto_nightly_enabled": true,
		"local_morning_hour":   7,
		"timezone":             "Asia/Shanghai",
	})
	if updatedPrefs.Curation.FocusPrompt != "Focus on Wave 3 mobile release" ||
		len(updatedPrefs.Curation.MutedTopics) != 1 ||
		updatedPrefs.Curation.LocalMorningHour != 7 {
		t.Fatalf("unexpected updated prefs: %+v", updatedPrefs.Curation)
	}

	fetchedPrefs := dispatchWorkTestAction[PersonalPulsePreferencesDTO](t, rt, "pulse.preferences.get", map[string]any{})
	if fetchedPrefs.Curation.FocusPrompt != "Focus on Wave 3 mobile release" {
		t.Fatalf("preferences did not persist in demo state: %+v", fetchedPrefs.Curation)
	}

	// 5. Quick Idea Capture.
	ideaRes := dispatchWorkTestAction[PersonalPulseIdeaResultDTO](t, rt, "pulse.idea.create", map[string]any{
		"title":   "Add calm haptic tick on Undo",
		"summary": "Confirm undo restores immediately without harsh alert tones.",
	})
	if !ideaRes.Demo || ideaRes.Idea.ID == "" || ideaRes.Idea.Title != "Add calm haptic tick on Undo" {
		t.Fatalf("unexpected idea result: %+v", ideaRes)
	}
}

func TestPersonalPulseRealServerAndWorkspaceIsolation(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		Platform: "ios",
		DataDir:  t.TempDir(),
		DemoMode: false,
	})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// Disconnected runtime must fail closed with NOT_CONNECTED.
	raw, _ := json.Marshal(ActionRequest{V: SchemaVersion, Type: "pulse.brief.get"})
	respRaw, err := rt.Dispatch(raw)
	if err == nil {
		t.Fatalf("expected NOT_CONNECTED error when disconnected, got %s", respRaw)
	}
	var errResp ActionResponse
	_ = json.Unmarshal(respRaw, &errResp)
	if errResp.Code != "NOT_CONNECTED" {
		t.Fatalf("expected NOT_CONNECTED, got %q", errResp.Code)
	}

	// Pair with FakeServer and wait for verified workspace scope.
	if _, err := rt.store.PairWithPIN(t.Context(), srv.URL, srv.PairPIN, "", true); err != nil {
		t.Fatalf("PairWithPIN: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		sess := rt.store.OutboxSession()
		if sess.Verified && sess.Client != nil && sess.TenantID != "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for verified workspace session")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Verify workspaceAction treats all pulse.* actions as strictly workspace-scoped.
	for _, action := range []string{
		"pulse.brief.get",
		"pulse.brief.markSeen",
		"pulse.moment.feedback",
		"pulse.preferences.get",
		"pulse.preferences.update",
		"pulse.idea.create",
	} {
		if !workspaceAction(action) {
			t.Fatalf("expected workspaceAction(%q) == true", action)
		}
	}

	// Real server round-trip: load brief, feedback + undo, preferences, idea capture.
	brief := dispatchWorkTestAction[PersonalPulseBriefDTO](t, rt, "pulse.brief.get", map[string]any{"category": "all"})
	if brief.Demo || len(brief.Edition.Moments) != 3 || brief.Curation == nil {
		t.Fatalf("unexpected real brief: %+v", brief)
	}

	fb := dispatchWorkTestAction[PersonalPulseFeedbackResultDTO](t, rt, "pulse.moment.feedback", map[string]any{
		"moment_key":      "mom_goal_release",
		"action":          "stay_silent",
		"topic_signature": "mobile-personal-pulse-release",
	})
	if !fb.Result.Muted {
		t.Fatalf("expected muted=true from FakeServer, got %+v", fb.Result)
	}
	undo := dispatchWorkTestAction[PersonalPulseFeedbackResultDTO](t, rt, "pulse.moment.feedback", map[string]any{
		"moment_key": "mom_goal_release",
		"action":     "acknowledge",
	})
	if undo.Result.Muted {
		t.Fatalf("expected undo muted=false from FakeServer, got %+v", undo.Result)
	}

	prefs := dispatchWorkTestAction[PersonalPulsePreferencesDTO](t, rt, "pulse.preferences.update", map[string]any{
		"focus_prompt":         "Keep release readiness top of mind",
		"muted_topics":         []string{},
		"auto_nightly_enabled": true,
		"local_morning_hour":   9,
		"timezone":             "UTC",
	})
	if prefs.Curation.FocusPrompt != "Keep release readiness top of mind" || len(prefs.Curation.MutedTopics) != 0 {
		t.Fatalf("unexpected prefs update: %+v", prefs.Curation)
	}

	idea := dispatchWorkTestAction[PersonalPulseIdeaResultDTO](t, rt, "pulse.idea.create", map[string]any{
		"title":   "Surface quieted topics badge on Brief header",
		"summary": "Show subtle count when topics are muted.",
	})
	if idea.Idea.ID == "" || idea.Idea.Title != "Surface quieted topics badge on Brief header" {
		t.Fatalf("unexpected created idea: %+v", idea.Idea)
	}

	// Workspace isolation: stale workspace stamp must fail closed with WORKSPACE_CHANGED.
	staleWire, _ := json.Marshal(map[string]any{
		"v":                    SchemaVersion,
		"type":                 "pulse.brief.get",
		"workspace_scope":      "wrong_scope",
		"workspace_generation": 9999,
	})
	staleRespRaw, staleErr := rt.Dispatch(staleWire)
	if staleErr == nil {
		t.Fatalf("expected WORKSPACE_CHANGED on stale stamp, got %s", staleRespRaw)
	}
	var staleResp ActionResponse
	_ = json.Unmarshal(staleRespRaw, &staleResp)
	if staleResp.Code != "WORKSPACE_CHANGED" {
		t.Fatalf("expected WORKSPACE_CHANGED, got %q", staleResp.Code)
	}

	// Biometric lock must reject pulse.* actions with BIOMETRIC_LOCKED.
	rt.store.SetBiometricLocked(true)
	lockedRaw, _ := json.Marshal(ActionRequest{V: SchemaVersion, Type: "pulse.brief.get"})
	lockedRespRaw, lockedErr := rt.Dispatch(lockedRaw)
	if lockedErr == nil {
		t.Fatalf("expected BIOMETRIC_LOCKED error, got %s", lockedRespRaw)
	}
	var lockedResp ActionResponse
	_ = json.Unmarshal(lockedRespRaw, &lockedResp)
	if lockedResp.Code != "BIOMETRIC_LOCKED" {
		t.Fatalf("expected BIOMETRIC_LOCKED, got %q", lockedResp.Code)
	}
}
