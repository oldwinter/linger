package restartresume

import (
	"encoding/json"
	"testing"
	"time"
)

func TestClassifyTerminalInterrupt(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		terminal   string
		hadStarted bool
		wantCause  string
		wantOK     bool
	}{
		{
			name:       "process_interrupted",
			terminal:   `{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}`,
			hadStarted: true,
			wantCause:  CauseProcessInterrupted,
			wantOK:     true,
		},
		{
			name:       "update_install",
			terminal:   `{"type":"failed","error":"update_install","failure":{"code":"interrupted"}}`,
			hadStarted: true,
			wantCause:  CauseUpdateInstall,
			wantOK:     true,
		},
		{
			name:       "host_restart",
			terminal:   `{"type":"failed","error":"host_restart","failure":{"code":"interrupted"}}`,
			hadStarted: true,
			wantCause:  CauseHostRestart,
			wantOK:     true,
		},
		{
			name:       "mid_flight_computer_unavailable",
			terminal:   `{"type":"failed","error":"computer_unavailable","failure":{"code":"computer_unavailable"}}`,
			hadStarted: true,
			wantCause:  CauseComputerUnavailable,
			wantOK:     true,
		},
		{
			name:       "unstarted_computer_unavailable_excluded",
			terminal:   `{"type":"failed","error":"computer_unavailable","failure":{"code":"computer_unavailable"}}`,
			hadStarted: false,
			wantOK:     false,
		},
		{
			name:       "mid_flight_computer_disconnected",
			terminal:   `{"type":"failed","error":"computer_disconnected"}`,
			hadStarted: true,
			wantCause:  CauseComputerDisconnected,
			wantOK:     true,
		},
		{
			name:       "canceled_excluded",
			terminal:   `{"type":"canceled","reason":"user_stop"}`,
			hadStarted: true,
			wantOK:     false,
		},
		{
			name:       "succeeded_excluded",
			terminal:   `{"type":"succeeded"}`,
			hadStarted: true,
			wantOK:     false,
		},
		{
			name:       "rate_limited_excluded",
			terminal:   `{"type":"failed","error":"rate_limited","failure":{"code":"rate_limited"}}`,
			hadStarted: true,
			wantOK:     false,
		},
		{
			name:       "reply_not_sent_excluded",
			terminal:   `{"type":"failed","error":"reply_not_sent","failure":{"code":"reply_not_sent"}}`,
			hadStarted: true,
			wantOK:     false,
		},
		{
			name:       "unclassified_prose_never_matched",
			terminal:   `{"type":"failed","error":"The daemon restarted unexpectedly","failure":{"code":"unclassified"}}`,
			hadStarted: true,
			wantOK:     false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotCause, gotOK := ClassifyTerminalInterrupt(json.RawMessage(tc.terminal), tc.hadStarted)
			if gotOK != tc.wantOK || gotCause != tc.wantCause {
				t.Fatalf("ClassifyTerminalInterrupt(%s, %v) = (%q, %v), want (%q, %v)",
					tc.terminal, tc.hadStarted, gotCause, gotOK, tc.wantCause, tc.wantOK)
			}
		})
	}
}

func TestComputeLastActivityAtPreventsOvernightStartEpochMasking(t *testing.T) {
	t.Parallel()

	nightStart := time.Date(2026, 12, 13, 22, 0, 0, 0, time.UTC)
	nightEvent := nightStart.Add(2 * time.Minute)
	morningStartEpoch := nightStart.Add(11 * time.Hour)

	// Case 1: Status event exists from last night; StartEpoch finished_at is morning.
	got := ComputeLastActivityAt(&morningStartEpoch, &nightEvent, &nightStart, &nightStart, nightStart)
	if !got.Equal(nightEvent) {
		t.Fatalf("with night status event: got %s, want %s", got, nightEvent)
	}

	// Case 2: No status events; pre-termination updated_at is from last night.
	gotNoEvents := ComputeLastActivityAt(&morningStartEpoch, nil, &nightStart, &nightStart, nightStart)
	if !gotNoEvents.Equal(nightStart) {
		t.Fatalf("without status events: got %s, want %s", gotNoEvents, nightStart)
	}

	// Case 3: Queued status event precedes started_at; fast-crash finishes 5s after started_at.
	queuedAt := nightStart
	startedLater := nightStart.Add(20 * time.Second)
	fastCrashAt := startedLater.Add(5 * time.Second)
	gotFastCrash := ComputeLastActivityAt(&fastCrashAt, &queuedAt, &fastCrashAt, &startedLater, queuedAt)
	if !gotFastCrash.Equal(fastCrashAt) {
		t.Fatalf("with early queued event and fast crash: got %s, want %s", gotFastCrash, fastCrashAt)
	}

	// Case 3: Normal live interruption where finished_at is earlier than a clock-skewed event.
	liveFinish := nightStart.Add(30 * time.Second)
	gotLive := ComputeLastActivityAt(&liveFinish, &nightEvent, &nightStart, &nightStart, nightStart)
	if !gotLive.Equal(liveFinish) {
		t.Fatalf("capped by finished_at: got %s, want %s", gotLive, liveFinish)
	}
}

func TestEvaluateEligibilityRulesAndGuardrails(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	baseStart := now.Add(-2 * time.Minute)
	baseFinish := now.Add(-1 * time.Minute)
	base := func() EligibilityInput {
		return EligibilityInput{
			RunID:                  "local-run-1",
			RunStatus:              "failed",
			ExecContextKind:        "meta",
			ResolvedVisibilityKind: "foreground",
			ServesChat:             true,
			InterruptedCause:       CauseProcessInterrupted,
			LastActivityAt:         baseFinish,
			StartedAt:              &baseStart,
			FinishedAt:             &baseFinish,
			Now:                    now,
			Settings:               DefaultSettings("tenant-1", now),
			SettleWindow:           DefaultSettleWindow,
			RegistrationStatus:     "active",
			RoomAuthorized:         true,
			DocumentRunClaimable:   true,
			HasInitialInputs:       true,
		}
	}

	t.Run("eligible foreground meta chat schedules attempt 1 with 20s settle", func(t *testing.T) {
		d := EvaluateEligibility(base())
		if d.State != StateScheduled || d.AttemptNumber != 1 || d.RootRunID != "local-run-1" {
			t.Fatalf("got %+v, want scheduled attempt 1", d)
		}
		if d.NextEligibleAt == nil || !d.NextEligibleAt.Equal(now.Add(20*time.Second)) {
			t.Fatalf("next_eligible_at = %v, want %s", d.NextEligibleAt, now.Add(20*time.Second))
		}
	})

	t.Run("eligible background_callback and document runs", func(t *testing.T) {
		cb := base()
		cb.ResolvedVisibilityKind = "background_callback"
		cb.ServesChat = false
		if d := EvaluateEligibility(cb); d.State != StateScheduled {
			t.Fatalf("background_callback got %+v, want scheduled", d)
		}

		doc := base()
		doc.ExecContextKind = "document"
		doc.ResolvedVisibilityKind = "foreground"
		doc.ServesChat = false
		if d := EvaluateEligibility(doc); d.State != StateScheduled {
			t.Fatalf("document run got %+v, want scheduled", d)
		}
	})

	t.Run("strict exclusions", func(t *testing.T) {
		excludedCases := []struct {
			name   string
			mutate func(*EligibilityInput)
			reason string
		}{
			{"L1 running run", func(in *EligibilityInput) { in.RunStatus = "running" }, SuppressionActiveRunPresent},
			{"active queued/running on context", func(in *EligibilityInput) { in.HasActiveRunOnContext = true }, SuppressionActiveRunPresent},
			{"user canceled status", func(in *EligibilityInput) { in.RunStatus = "canceled" }, SuppressionUserCanceled},
			{"room message cancellation", func(in *EligibilityInput) { in.HasCanceledRoomMessages = true }, SuppressionUserCanceled},
			{"already replied", func(in *EligibilityInput) { in.Replied = true }, SuppressionAlreadyReplied},
			{"open non-native decision", func(in *EligibilityInput) { in.HasOpenNonNativeDecision = true }, SuppressionOpenDecision},
			{"superseded by newer run", func(in *EligibilityInput) { in.SupersededByNewerRun = true }, SuppressionSuperseded},
			{"background_proactive", func(in *EligibilityInput) { in.ResolvedVisibilityKind = "background_proactive" }, SuppressionNonEligibleVis},
			{"background_routine", func(in *EligibilityInput) { in.ResolvedVisibilityKind = "background_routine" }, SuppressionNonEligibleVis},
			{"background_check", func(in *EligibilityInput) { in.ResolvedVisibilityKind = "background_check" }, SuppressionNonEligibleVis},
			{"delegated task alter_ego", func(in *EligibilityInput) { in.ExecContextKind = "alter_ego" }, SuppressionDelegatedTaskOwned},
			{"unclaimable document run", func(in *EligibilityInput) {
				in.ExecContextKind = "document"
				in.DocumentRunClaimable = false
			}, SuppressionDocumentNotClaimable},
		}
		for _, tc := range excludedCases {
			t.Run(tc.name, func(t *testing.T) {
				in := base()
				tc.mutate(&in)
				d := EvaluateEligibility(in)
				if d.State != StateExcluded || d.SuppressionReason != tc.reason {
					t.Fatalf("got (%s, %s), want (excluded, %s)", d.State, d.SuppressionReason, tc.reason)
				}
			})
		}
	})

	t.Run("manual quit suppressed by default and allowed when expert opt-in enabled", func(t *testing.T) {
		in := base()
		in.InterruptedCause = CauseManualQuit
		d := EvaluateEligibility(in)
		if d.State != StateSuppressedManualQuit || d.SuppressionReason != SuppressionManualQuit {
			t.Fatalf("manual quit default got %+v", d)
		}

		in.Settings.ResumeAfterManualQuit = true
		dOptIn := EvaluateEligibility(in)
		if dOptIn.State != StateScheduled {
			t.Fatalf("manual quit opt-in got %+v, want scheduled", dOptIn)
		}
	})

	t.Run("disabled toggle suppresses auto-resume with manual CTA", func(t *testing.T) {
		in := base()
		in.Settings.Enabled = false
		d := EvaluateEligibility(in)
		if d.State != StateSuppressedDisabled || d.SuppressionReason != SuppressionDisabled {
			t.Fatalf("disabled got %+v", d)
		}
	})

	t.Run("staleness split: <=20m auto, 20m..24h stale_manual_only, >24h expired", func(t *testing.T) {
		stale := base()
		stale.LastActivityAt = now.Add(-25 * time.Minute)
		if d := EvaluateEligibility(stale); d.State != StateStaleManualOnly || d.SuppressionReason != SuppressionStale {
			t.Fatalf("25m stale got %+v", d)
		}

		expired := base()
		expired.LastActivityAt = now.Add(-25 * time.Hour)
		if d := EvaluateEligibility(expired); d.State != StateExpired || d.SuppressionReason != SuppressionExpired {
			t.Fatalf("25h expired got %+v", d)
		}
	})

	t.Run("crash-loop breaker: attempt 2 uses 60s cooldown, attempt 3 trips cap_exhausted", func(t *testing.T) {
		in2 := base()
		in2.RunID = "local-run-2"
		in2.PriorRecovery = &PriorRecoveryLink{
			RootRunID:      "local-run-1",
			AttemptNumber:  1,
			RecoveryOrigin: OriginAutoRestart,
		}
		d2 := EvaluateEligibility(in2)
		if d2.State != StateScheduled || d2.AttemptNumber != 2 || d2.RootRunID != "local-run-1" {
			t.Fatalf("attempt 2 got %+v", d2)
		}
		if d2.NextEligibleAt == nil || !d2.NextEligibleAt.Equal(now.Add(60*time.Second)) {
			t.Fatalf("attempt 2 cooldown = %v, want 60s (%s)", d2.NextEligibleAt, now.Add(60*time.Second))
		}

		in3 := base()
		in3.RunID = "local-run-3"
		in3.PriorRecovery = &PriorRecoveryLink{
			RootRunID:      "local-run-1",
			AttemptNumber:  2,
			RecoveryOrigin: OriginAutoRestart,
		}
		d3 := EvaluateEligibility(in3)
		if d3.State != StateCapExhausted || d3.SuppressionReason != SuppressionAttemptCapReached {
			t.Fatalf("attempt 3 got %+v, want cap_exhausted(attempt_cap_reached)", d3)
		}
	})

	t.Run("fast-crash <15s trips breaker immediately on first auto-resumed retry", func(t *testing.T) {
		in := base()
		in.RunID = "local-run-2"
		fastStart := now.Add(-10 * time.Second)
		fastEnd := now.Add(-2 * time.Second) // 8s < 15s!
		in.StartedAt = &fastStart
		in.FinishedAt = &fastEnd
		in.LastActivityAt = fastEnd
		in.PriorRecovery = &PriorRecoveryLink{
			RootRunID:      "local-run-1",
			AttemptNumber:  1,
			RecoveryOrigin: OriginAutoRestart,
		}
		d := EvaluateEligibility(in)
		if d.State != StateCapExhausted || d.SuppressionReason != SuppressionFastCrash {
			t.Fatalf("fast-crash got %+v, want cap_exhausted(fast_crash)", d)
		}
	})

	t.Run("manual resume resets crash-loop counter", func(t *testing.T) {
		in := base()
		in.RunID = "local-run-manual"
		in.PriorRecovery = &PriorRecoveryLink{
			RootRunID:      "local-run-1",
			AttemptNumber:  0,
			RecoveryOrigin: OriginManualResume,
		}
		d := EvaluateEligibility(in)
		if d.State != StateScheduled || d.AttemptNumber != 1 || d.RootRunID != "local-run-manual" {
			t.Fatalf("post-manual-resume got %+v, want fresh attempt 1", d)
		}
	})

	t.Run("StalenessNow preserves fresh concurrency-queued wave while enforcing overnight staleness and 24h ceiling", func(t *testing.T) {
		in := base()
		in.LastActivityAt = now.Add(-25 * time.Minute)
		// Computer reconnected 15s after interruption; Bot waited 25m in concurrency queue.
		in.StalenessNow = in.LastActivityAt.Add(15 * time.Second)
		d := EvaluateEligibility(in)
		if d.State != StateScheduled || d.AttemptNumber != 1 {
			t.Fatalf("concurrency-queued fresh run got %+v, want scheduled", d)
		}

		// Overnight disconnect: Computer reconnected 10h after interruption -> stale!
		overnight := in
		overnight.LastActivityAt = now.Add(-11 * time.Hour)
		overnight.StalenessNow = overnight.LastActivityAt.Add(10 * time.Hour)
		if d2 := EvaluateEligibility(overnight); d2.State != StateStaleManualOnly || d2.SuppressionReason != SuppressionStale {
			t.Fatalf("overnight reconnect got %+v, want stale_manual_only(stale)", d2)
		}

		// Hard 24h ManualCTARetention ceiling still expires against real Now.
		expired := in
		expired.LastActivityAt = now.Add(-25 * time.Hour)
		expired.StalenessNow = expired.LastActivityAt.Add(15 * time.Second)
		if d3 := EvaluateEligibility(expired); d3.State != StateExpired || d3.SuppressionReason != SuppressionExpired {
			t.Fatalf("25h hard ceiling got %+v, want expired", d3)
		}
	})
}
