package personalpulse

import (
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestComputeGoalProgressAndEvidenceDigestUsesRealGoalID(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	if got := computeGoalProgress(nil); got != 0 {
		t.Fatalf("empty checkpoints progress=%d want 0", got)
	}

	cps, err := normalizeCheckpointInputs("goal_real_123", []GoalCheckpointInput{
		{ID: "cp_1", Title: "Ship migration", Kind: "work_item", Verified: true, EvidenceNote: "00972 applied"},
		{ID: "cp_2", Title: "Verify live UI", Kind: "local_evidence", Verified: false},
	}, now)
	if err != nil {
		t.Fatalf("normalizeCheckpointInputs: %v", err)
	}
	if len(cps) != 2 {
		t.Fatalf("len(cps)=%d want 2", len(cps))
	}
	wantDigest := computeEvidenceDigest("goal_real_123", "cp_1", "Ship migration", "00972 applied", "")
	if cps[0].EvidenceDigest != wantDigest {
		t.Fatalf("digest=%q want %q (must use real goal ID, not draft)", cps[0].EvidenceDigest, wantDigest)
	}
	if cps[1].EvidenceDigest != "" {
		t.Fatalf("unverified checkpoint must not carry digest, got %q", cps[1].EvidenceDigest)
	}
	if got := computeGoalProgress(cps); got != 50 {
		t.Fatalf("progress=%d want 50", got)
	}
}

func TestCleanTagsAndEvidenceScrubSecretsAndPaths(t *testing.T) {
	t.Parallel()

	tags := cleanTags([]string{"  Local ", "local", "WIKI", "", "weekly"})
	if len(tags) != 3 || tags[0] != "local" || tags[1] != "wiki" || tags[2] != "weekly" {
		t.Fatalf("unexpected tags=%v", tags)
	}

	ev := cleanEvidence([]EvidenceItem{
		{Label: "Checked /Users/alice/secret.env and sk-proj-1234567890abcdef", Kind: "local_pattern", Ref: "ref_1"},
	})
	if len(ev) != 1 {
		t.Fatalf("expected 1 evidence item, got %d", len(ev))
	}
	if strings.Contains(ev[0].Label, "sk-proj-") || strings.Contains(ev[0].Label, "/Users/alice") {
		t.Fatalf("expected secret and path to be permanently scrubbed, got %q", ev[0].Label)
	}
}

func TestPocketNoteExtractionSkipsFrontmatterAndDateHeadings(t *testing.T) {
	t.Parallel()

	body := strings.Join([]string{
		"---",
		"date: 2026-12-12",
		"---",
		"## 2026-12-12 \u968f\u624b\u8bb0",
		"# Daily Notes",
		"- [ ]",
		"- [ ] Build bidirectional link between Personal Goals and Tasks dashboard",
		"- Prototype local TTS playback for morning Moments edition",
	}, "\n")

	thoughts := extractMeaningfulPocketThoughts(body, 2)
	if len(thoughts) != 2 {
		t.Fatalf("len(thoughts)=%d want 2 (%v)", len(thoughts), thoughts)
	}
	if !strings.Contains(thoughts[0], "bidirectional link") {
		t.Fatalf("expected real thought first, got %q", thoughts[0])
	}
	if !strings.Contains(thoughts[1], "local TTS playback") {
		t.Fatalf("expected second thought, got %q", thoughts[1])
	}
}

func TestSignalTokenizationAndCrossSourceOverlap(t *testing.T) {
	t.Parallel()

	a := tokenizeSignalText("\u4f18\u5316\u672c\u5730\u8bed\u97f3\u64ad\u62a5\u4e0e\u76ee\u6807\u9a8c\u6536\u5951\u7ea6\u8054\u52a8")
	b := tokenizeSignalText("\u76ee\u6807\u9a8c\u6536\u5951\u7ea6\u548c\u672c\u5730\u8bed\u97f3\u64ad\u62a5\u9700\u8981\u8054\u901a")
	sim, shared := signalOverlap(a, b)
	if shared < 4 || sim < 0.2 {
		t.Fatalf("expected strong CJK bigram overlap, got sim=%.3f shared=%d", sim, shared)
	}

	enA := tokenizeSignalText("Refactor postgres connection pool retry backoff")
	enB := tokenizeSignalText("Investigate postgres retry backoff timeout spike")
	enSim, enShared := signalOverlap(enA, enB)
	if enShared < 3 || enSim < 0.25 {
		t.Fatalf("expected strong English overlap, got sim=%.3f shared=%d", enSim, enShared)
	}
}

func TestParseMeetingQuickNotesExtractsSummaryAndActions(t *testing.T) {
	t.Parallel()

	raw := []byte(`{
		"title": "Q4 Release Readiness",
		"summary": "Agreed to lock acceptance criteria before Friday freeze.",
		"action_items": [
			{"title": "Wire atomic Goal spawn endpoint"},
			"Verify mobile viewport layout"
		]
	}`)
	parsed := parseMeetingQuickNotes(raw)
	if parsed.Title != "Q4 Release Readiness" {
		t.Fatalf("title=%q", parsed.Title)
	}
	if !strings.Contains(parsed.Summary, "lock acceptance criteria") {
		t.Fatalf("summary=%q", parsed.Summary)
	}
	if len(parsed.ActionItems) != 2 || parsed.ActionItems[0] != "Wire atomic Goal spawn endpoint" {
		t.Fatalf("action_items=%v", parsed.ActionItems)
	}
}

func TestDeriveGoalHealthAndReadyToVerify(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	baseGoal := Goal{
		ID:        "goal_1",
		Title:     "Ship Personal Pulse v2",
		Status:    "active",
		Cadence:   "weekly",
		CreatedAt: now.AddDate(0, 0, -2),
		Checkpoints: []GoalCheckpoint{
			{ID: "cp_1", Title: "Land backend migration", Kind: "work_item", WorkItemID: "wi_1", Verified: false},
			{ID: "cp_2", Title: "Verify UI", Kind: "local_evidence", Verified: false},
		},
		LinkedWorkItemIDs: []string{"wi_1"},
	}

	// Completed linked Work Item should mark checkpoint ReadyToVerify and Goal waiting_on_you.
	completedWI := LinkedWorkItemSummary{
		ID: "wi_1", Number: 7, Kind: "issue", Title: "Land migration",
		State: "resolved", Resolution: "completed", Priority: "high", UpdatedAt: now.Add(-time.Hour),
	}
	hydrated := hydrateGoalLinks(baseGoal, map[string]LinkedWorkItemSummary{"wi_1": completedWI}, nil, now)
	if !hydrated.Checkpoints[0].ReadyToVerify {
		t.Fatalf("expected checkpoint[0] ready_to_verify=true")
	}
	if hydrated.Health != "waiting_on_you" || hydrated.HealthReason != "checkpoint_ready_to_verify" {
		t.Fatalf("health=%s reason=%s want waiting_on_you/checkpoint_ready_to_verify", hydrated.Health, hydrated.HealthReason)
	}

	// Daily cadence overdue without check-in should drift.
	staleCheckin := now.Add(-48 * time.Hour)
	staleGoal := Goal{
		ID: "goal_2", Title: "Daily review", Status: "active", Cadence: "daily",
		CreatedAt: now.Add(-72 * time.Hour), LastCheckinAt: &staleCheckin,
	}
	h, reason := deriveGoalHealth(staleGoal, now)
	if h != "drifting" || reason != "cadence_overdue" {
		t.Fatalf("stale daily health=%s reason=%s want drifting/cadence_overdue", h, reason)
	}
}

func TestBuildFocusPrioritiesAndMomentScoring(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	goals := []Goal{
		{ID: "goal_on_track", Title: "Routine Wiki", Status: "active", Health: "on_track", Cadence: "weekly", ProgressPercent: 60},
		{ID: "goal_waiting", Title: "Approve Release", Status: "active", Health: "waiting_on_you", Cadence: "daily", ContractLocked: true, ContractRevision: 3, ProgressPercent: 33},
		{ID: "goal_done", Title: "Finished Goal", Status: "achieved", Health: "achieved", ProgressPercent: 100},
	}
	workItems := []store.ListRecentOwnerWorkItemsForPulseRow{
		{
			ID: "wi_low", Number: 1, Title: "Minor polish", State: "open", Priority: "low",
			CreatedAt: toPGTimestamptz(now), UpdatedAt: toPGTimestamptz(now),
		},
		{
			ID: "wi_approval", Number: 2, Title: "Approve production deploy", State: "waiting", Priority: "high",
			TaskExecutionStatus: pgtype.Text{String: "waiting_for_approval", Valid: true},
			CreatedAt:           toPGTimestamptz(now.Add(-24 * time.Hour)), UpdatedAt: toPGTimestamptz(now.Add(-time.Hour)),
		},
	}
	ideas := []Idea{
		{ID: "idea_1", Title: "Automate weekly notes", Status: "fresh", Confidence: 78, WhyNow: "Repeated twice"},
	}

	focus := buildFocusPriorities("ten_1", goals, workItems, ideas, now)
	if len(focus) != 3 {
		t.Fatalf("len(focus)=%d want 3", len(focus))
	}
	if focus[0].Title != "Approve Release" || focus[0].Rank != 1 {
		t.Fatalf("expected waiting_on_you goal first, got %+v", focus[0])
	}
	if focus[2].Kind != "work_item" || focus[2].Title != "Approve production deploy" {
		t.Fatalf("expected waiting_for_approval work item over newer low-priority item, got %+v", focus[2])
	}

	needsYou := MomentItem{Category: "needs_you", Kind: "work_failed", Timestamp: now.Add(-6 * time.Hour), IsNew: true}
	reflection := MomentItem{Category: "reflections", Kind: "pocket_reflection", Timestamp: now, IsNew: true}
	if scoreMomentItem(needsYou, now) <= scoreMomentItem(reflection, now) {
		t.Fatalf("expected needs_you moment to outscore newer reflection")
	}
}

func TestEditionSlotsAndFeedbackRules(t *testing.T) {
	t.Parallel()

	if got := editionSlotForTime(time.Date(2026, 12, 9, 8, 0, 0, 0, time.UTC)); got != "morning" {
		t.Fatalf("08:00 slot=%s want morning", got)
	}
	if got := editionSlotForTime(time.Date(2026, 12, 9, 13, 0, 0, 0, time.UTC)); got != "midday" {
		t.Fatalf("13:00 slot=%s want midday", got)
	}
	if got := editionSlotForTime(time.Date(2026, 12, 9, 19, 0, 0, 0, time.UTC)); got != "evening" {
		t.Fatalf("19:00 slot=%s want evening", got)
	}
	if got := editionSlotForTime(time.Date(2026, 12, 9, 23, 30, 0, 0, time.UTC)); got != "late" {
		t.Fatalf("23:30 slot=%s want late", got)
	}

	if got := stripLegacyGoalFooter("Ship work\n\nGoal: My Goal (goal_abc123)"); got != "Ship work" {
		t.Fatalf("stripLegacyGoalFooter=%q want %q", got, "Ship work")
	}

	if got := buildRuleTextFromFeedback("Vendor invoices", "tell_sooner"); got != "Vendor invoices -> Tell now" {
		t.Fatalf("unexpected tell_sooner rule=%q", got)
	}
}

func TestUndercurrentQuietAccumulationGateForIdeasAndMoments(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	sameDay := func(ts time.Time) bool {
		return ts.UTC().Format(dateLayout) == now.Format(dateLayout)
	}

	immatureOnly := []store.LifeUndercurrentExperiment{
		{
			ID:           "lue_collecting_5d",
			PatternKey:   "weekly_rhythm_peak",
			Title:        "Tuesdays carry the densest trace",
			Hypothesis:   "Worth leaving one quiet block on Tuesdays.",
			EvidenceDays: 5,
			RequiredDays: 14,
			Status:       "collecting",
			UpdatedAt:    toPGTimestamptz(now),
		},
		{
			ID:           "lue_collecting_14d",
			PatternKey:   "collecting_even_at_14d",
			Title:        "Still marked collecting",
			Hypothesis:   "Must stay hidden while collecting.",
			EvidenceDays: 14,
			RequiredDays: 14,
			Status:       "collecting",
			UpdatedAt:    toPGTimestamptz(now),
		},
		{
			ID:           "lue_active_under_required",
			PatternKey:   "premature_active",
			Title:        "Premature active undercurrent",
			Hypothesis:   "Cannot surface before 14 evidence days.",
			EvidenceDays: 13,
			RequiredDays: 14,
			Status:       "active",
			UpdatedAt:    toPGTimestamptz(now),
		},
		{
			ID:           "lue_ready_zero_required",
			PatternKey:   "zero_required_guard",
			Title:        "Malformed zero required days",
			Hypothesis:   "Default 14-day floor must still apply.",
			EvidenceDays: 9,
			RequiredDays: 0,
			Status:       "ready",
			UpdatedAt:    toPGTimestamptz(now),
		},
		{
			ID:           "lue_dismissed",
			PatternKey:   "dismissed_pattern",
			Title:        "Dismissed observation",
			Hypothesis:   "Should stay dismissed.",
			EvidenceDays: 18,
			RequiredDays: 14,
			Status:       "dismissed",
			UpdatedAt:    toPGTimestamptz(now),
		},
		{
			ID:           "lue_muted",
			PatternKey:   "muted_pattern",
			Title:        "Muted observation",
			Hypothesis:   "Should stay muted.",
			EvidenceDays: 20,
			RequiredDays: 14,
			Status:       "muted",
			UpdatedAt:    toPGTimestamptz(now),
		},
	}

	if got := buildUndercurrentIdeaCandidates(immatureOnly, now, nil); len(got) != 0 {
		t.Fatalf("expected 0 idea candidates for collecting/immature/suppressed undercurrents, got %+v", got)
	}
	if got := buildUndercurrentMoments("ten_1", immatureOnly, sameDay); len(got) != 0 {
		t.Fatalf("expected 0 moments for collecting/immature/suppressed undercurrents, got %+v", got)
	}

	// Mature undercurrents (>= 14 days, status active/ready/surfaced) still surface
	// even when preceded by collecting rows.
	mixed := append([]store.LifeUndercurrentExperiment{immatureOnly[0]},
		store.LifeUndercurrentExperiment{
			ID:           "lue_mature_active",
			PatternKey:   "weekly_rhythm_peak",
			Title:        "Tuesdays carry the densest trace",
			Hypothesis:   "Leave a quiet morning focus block on Tuesdays.",
			EvidenceDays: 14,
			RequiredDays: 14,
			Status:       "active",
			UpdatedAt:    toPGTimestamptz(now),
		},
		store.LifeUndercurrentExperiment{
			ID:           "lue_mature_ready",
			PatternKey:   "pocket_closure_rhythm",
			Title:        "Short notes pair with closed work",
			Hypothesis:   "Write two lines before wrapping up.",
			EvidenceDays: 16,
			RequiredDays: 14,
			Status:       "ready",
			UpdatedAt:    toPGTimestamptz(now),
		},
		store.LifeUndercurrentExperiment{
			ID:           "lue_mature_third",
			PatternKey:   "third_pattern",
			Title:        "Third mature observation",
			Hypothesis:   "Capped at 2 for ideas and 1 for moments.",
			EvidenceDays: 21,
			RequiredDays: 14,
			Status:       "surfaced",
			UpdatedAt:    toPGTimestamptz(now),
		},
	)

	ideaCandidates := buildUndercurrentIdeaCandidates(mixed, now, nil)
	if len(ideaCandidates) != 2 {
		t.Fatalf("len(ideaCandidates)=%d want 2 (%+v)", len(ideaCandidates), ideaCandidates)
	}
	if ideaCandidates[0].SourceKey != "undercurrent:weekly_rhythm_peak" {
		t.Fatalf("ideaCandidates[0].SourceKey=%q want undercurrent:weekly_rhythm_peak", ideaCandidates[0].SourceKey)
	}
	if ideaCandidates[0].WhyNow != "Observed across 14/14 active days in Life Alchemy." {
		t.Fatalf("ideaCandidates[0].WhyNow=%q", ideaCandidates[0].WhyNow)
	}
	if ideaCandidates[1].SourceKey != "undercurrent:pocket_closure_rhythm" {
		t.Fatalf("ideaCandidates[1].SourceKey=%q want undercurrent:pocket_closure_rhythm", ideaCandidates[1].SourceKey)
	}

	momentItems := buildUndercurrentMoments("ten_1", mixed, sameDay)
	if len(momentItems) != 1 {
		t.Fatalf("len(momentItems)=%d want 1 (%+v)", len(momentItems), momentItems)
	}
	if momentItems[0].Key != "undercurrent:lue_mature_active" {
		t.Fatalf("momentItems[0].Key=%q want undercurrent:lue_mature_active", momentItems[0].Key)
	}
	if momentItems[0].SourceLabel != "Life Alchemy" {
		t.Fatalf("momentItems[0].SourceLabel=%q want Life Alchemy", momentItems[0].SourceLabel)
	}
	if momentItems[0].Proof == nil || momentItems[0].Proof.Label != "14/14 days observed" || momentItems[0].Proof.Status != "active" {
		t.Fatalf("unexpected moment proof=%+v", momentItems[0].Proof)
	}
	if momentItems[0].RoutePath != "/t/ten_1/library/life-alchemy" {
		t.Fatalf("momentItems[0].RoutePath=%q", momentItems[0].RoutePath)
	}

	// Mature rows outside reference day are still excluded from Moments.
	oldDay := func(ts time.Time) bool {
		return ts.UTC().Format(dateLayout) == "2026-12-10"
	}
	if got := buildUndercurrentMoments("ten_1", mixed, oldDay); len(got) != 0 {
		t.Fatalf("expected 0 moments when mature undercurrent is outside ref day, got %+v", got)
	}
}
