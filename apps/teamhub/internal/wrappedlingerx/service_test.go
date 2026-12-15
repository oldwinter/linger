package wrappedlingerx

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"
)

type stubReader struct {
	snap      RawSnapshot
	err       error
	lastInput QueryInput
	lastBound WindowBounds
}

func (s *stubReader) ReadSnapshot(_ context.Context, input QueryInput, bounds WindowBounds) (RawSnapshot, error) {
	s.lastInput = input
	s.lastBound = bounds
	if s.err != nil {
		return RawSnapshot{}, s.err
	}
	return s.snap, nil
}

func TestNormalizeWindowValidationAndTimezone(t *testing.T) {
	nowUTC := time.Date(2026, 12, 16, 1, 30, 0, 0, time.UTC)

	t.Run("default year with UTC+8 (-480)", func(t *testing.T) {
		b, err := NormalizeWindow(nowUTC, QueryInput{TZOffsetMinutes: -480})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if b.Period != PeriodYear || b.Year != 2026 || b.TZOffsetMinutes != -480 {
			t.Fatalf("unexpected bounds: %+v", b)
		}
		// 2026-01-01 00:00+08:00 == 2025-12-31 16:00:00Z
		wantStart := time.Date(2025, 12, 31, 16, 0, 0, 0, time.UTC)
		wantEnd := time.Date(2026, 12, 31, 16, 0, 0, 0, time.UTC)
		if !b.StartUTC.Equal(wantStart) || !b.EndUTC.Equal(wantEnd) {
			t.Fatalf("UTC bounds = [%s, %s), want [%s, %s)", b.StartUTC, b.EndUTC, wantStart, wantEnd)
		}
	})

	t.Run("30d window with UTC-5 (+300)", func(t *testing.T) {
		// 2026-12-16 01:30Z in UTC-5 is 2026-12-15 20:30 local
		b, err := NormalizeWindow(nowUTC, QueryInput{Period: Period30d, TZOffsetMinutes: 300})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if b.Period != Period30d {
			t.Fatalf("period = %q, want 30d", b.Period)
		}
		if got := b.EndLocalDate.Format("2006-01-02"); got != "2026-12-15" {
			t.Fatalf("endLocalDate = %s, want 2026-12-15", got)
		}
		if got := b.StartLocalDate.Format("2006-01-02"); got != "2026-11-16" {
			t.Fatalf("startLocalDate = %s, want 2026-11-16", got)
		}
	})

	t.Run("clamps tzOffsetMinutes outside [-840, 840]", func(t *testing.T) {
		bHigh, err := NormalizeWindow(nowUTC, QueryInput{TZOffsetMinutes: 9999})
		if err != nil || bHigh.TZOffsetMinutes != MaxTZOffsetMinutes {
			t.Fatalf("high clamp failed: %+v err=%v", bHigh, err)
		}
		bLow, err := NormalizeWindow(nowUTC, QueryInput{TZOffsetMinutes: -9999})
		if err != nil || bLow.TZOffsetMinutes != MinTZOffsetMinutes {
			t.Fatalf("low clamp failed: %+v err=%v", bLow, err)
		}
	})

	t.Run("rejects invalid period", func(t *testing.T) {
		_, err := NormalizeWindow(nowUTC, QueryInput{Period: "weekly"})
		if !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput, got %v", err)
		}
	})

	t.Run("rejects out-of-range year", func(t *testing.T) {
		_, err := NormalizeWindow(nowUTC, QueryInput{Period: PeriodYear, HasExplicitYear: true, Year: 2020})
		if !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for 2020, got %v", err)
		}
		_, err = NormalizeWindow(nowUTC, QueryInput{Period: PeriodYear, HasExplicitYear: true, Year: 2030})
		if !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for 2030, got %v", err)
		}
	})
}

func TestComputeSummaryEmptySparseZeroSafe(t *testing.T) {
	nowUTC := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	svc := NewWithReader(&stubReader{}, nil, func() time.Time { return nowUTC })

	sum, err := svc.GetSummary(context.Background(), QueryInput{
		TenantID:     "ten_empty",
		HumanActorID: "act_human",
		Period:       PeriodYear,
	})
	if err != nil {
		t.Fatalf("GetSummary failed: %v", err)
	}
	if !sum.Meta.IsSparse {
		t.Fatal("expected IsSparse=true for empty DB")
	}
	if sum.Meta.TotalEvents != 0 || sum.Meta.ActiveDays != 0 || sum.Meta.LongestStreakDays != 0 {
		t.Fatalf("expected zero counts, got %+v", sum.Meta)
	}
	if len(sum.Rhythm.HourlyActivity) != 24 {
		t.Fatalf("expected 24 hourly buckets, got %d", len(sum.Rhythm.HourlyActivity))
	}
	if sum.Rhythm.TopActions == nil || sum.Crew.TopAgents == nil || sum.LocalAutonomy.TopModels == nil ||
		sum.LocalAutonomy.TopAutomations == nil || sum.LocalAutonomy.ChannelsUsed == nil {
		t.Fatal("expected non-nil empty slices for JSON safety")
	}
	if len(sum.Crew.TimelineLabels) != 12 || len(sum.Crew.TimelineCounts) != 12 {
		t.Fatalf("expected 12 monthly timeline entries, got %d / %d", len(sum.Crew.TimelineLabels), len(sum.Crew.TimelineCounts))
	}
	if len(sum.Meta.AvailableYears) != 1 || sum.Meta.AvailableYears[0] != 2026 {
		t.Fatalf("expected availableYears=[2026], got %v", sum.Meta.AvailableYears)
	}
	if sum.Meta.Coverage.HasMessages || sum.Meta.Coverage.HasAutomations || sum.Meta.Coverage.HasModelUsage {
		t.Fatalf("expected all coverage flags false on empty snapshot, got %+v", sum.Meta.Coverage)
	}
	if sum.Crew.HighlightRoom != nil || sum.Crew.TopPair != nil {
		t.Fatal("expected nil HighlightRoom and TopPair when empty")
	}
}

func TestComputeSummaryTimezoneBucketingAfterHoursStreaksAndPair(t *testing.T) {
	nowUTC := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	installed := time.Date(2026, 1, 10, 0, 0, 0, 0, time.UTC)

	// In UTC+8 (tzOffsetMinutes = -480):
	// 2026-11-10 15:30Z -> 2026-11-10 23:30 local (Tuesday, after-hours!)
	// 2026-11-11 16:15Z -> 2026-11-12 00:15 local (Thursday, after-hours!)
	// 2026-11-11 02:00Z -> 2026-11-11 10:00 local (Wednesday, daytime)
	// Consecutive local active days: Nov 10, Nov 11, Nov 12 => streak = 3!
	snap := RawSnapshot{
		InstalledAt:    &installed,
		AvailableYears: []int{2025, 2026},
		Messages: []MessageFact{
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_human", AuthorKind: "human", AuthorName: "Alex",
				CreatedAt: time.Date(2026, 11, 10, 15, 30, 0, 0, time.UTC), // local Nov 10 23:30 (Tue)
			},
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_am", AuthorKind: "agent", AuthorName: "Another Me", AgentType: "anotherme",
				CreatedAt: time.Date(2026, 11, 10, 15, 32, 0, 0, time.UTC), // local Nov 10 23:32 (Tue, after-hours)
			},
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_codex", AuthorKind: "agent", AuthorName: "Codex Reviewer", AgentType: "general",
				CreatedAt: time.Date(2026, 11, 11, 2, 0, 0, 0, time.UTC), // local Nov 11 10:00 (Wed)
			},
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_am", AuthorKind: "agent", AuthorName: "Another Me", AgentType: "anotherme",
				CreatedAt: time.Date(2026, 11, 11, 16, 15, 0, 0, time.UTC), // local Nov 12 00:15 (Thu, after-hours)
			},
			{
				RoomID: "room_2", RoomTitle: "Morning Brief",
				AuthorActorID: "act_codex", AuthorKind: "agent", AuthorName: "Codex Reviewer", AgentType: "general",
				CreatedAt: time.Date(2026, 11, 11, 16, 20, 0, 0, time.UTC), // local Nov 12 00:20 (Thu, after-hours)
			},
		},
		AgentRuns: []AgentRunFact{
			{
				AgentActorID: "act_am", AgentName: "Another Me", AgentType: "anotherme", ContextKind: "meta",
				Status: "succeeded", CreatedAt: time.Date(2026, 11, 11, 16, 16, 0, 0, time.UTC), // local Nov 12 00:16 (after-hours)
			},
		},
		AutomationRuns: []AutomationRunFact{
			{
				RoutineID: "rem_1", RoutineName: "Nightly Security Sweep", Status: "succeeded",
				StartedAt: time.Date(2026, 11, 11, 16, 30, 0, 0, time.UTC), // local Nov 12 00:30 (after-hours)
			},
			{
				RoutineID: "rem_1", RoutineName: "Nightly Security Sweep", Status: "failed",
				StartedAt: time.Date(2026, 11, 11, 3, 0, 0, 0, time.UTC), // local Nov 11 11:00
			},
		},
		ModelUsage: []ModelUsageFact{
			{Provider: "omlx", Model: "omlx/qwen3-32b", RunCount: 18, LocalTokens: 120000, CloudTokens: 0, TotalTokens: 120000},
			{Provider: "anthropic", Model: "claude-sonnet-4", RunCount: 6, LocalTokens: 0, CloudTokens: 45000, TotalTokens: 45000},
		},
		Knowledge: KnowledgeGrowthFacts{
			MemoriesAdded:     14,
			RulesAdded:        5,
			SkillsUsed:        8,
			DocsCreated:       9,
			LivePanelsCreated: 3,
			WorkItemsCreated:  4,
			VoiceSessions:     2,
		},
		Channels: []ChannelFact{
			{ID: "telegram", Label: "Telegram", Active: true},
			{ID: "mobile_app", Label: "Mobile App", Active: true},
		},
	}

	svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return nowUTC })
	sum, err := svc.GetSummary(context.Background(), QueryInput{
		TenantID:        "ten_1",
		HumanActorID:    "act_human",
		Period:          PeriodYear,
		Year:            2026,
		HasExplicitYear: true,
		TZOffsetMinutes: -480,
	})
	if err != nil {
		t.Fatalf("GetSummary failed: %v", err)
	}

	if sum.Meta.IsSparse {
		t.Fatal("expected IsSparse=false for populated snapshot")
	}
	if sum.Meta.ActiveDays != 3 {
		t.Fatalf("activeDays = %d, want 3", sum.Meta.ActiveDays)
	}
	if sum.Meta.LongestStreakDays != 3 {
		t.Fatalf("longestStreakDays = %d, want 3", sum.Meta.LongestStreakDays)
	}
	// Hour 0 (00:00 local) has 4 events (00:15, 00:16, 00:20, 00:30); hour 23 has 2 events (23:30, 23:32).
	if sum.Rhythm.HourlyActivity[0] != 4 || sum.Rhythm.HourlyActivity[23] != 2 {
		t.Fatalf("hourly[0]=%d hourly[23]=%d, want 4 and 2", sum.Rhythm.HourlyActivity[0], sum.Rhythm.HourlyActivity[23])
	}
	if sum.Rhythm.PeakHour != 0 {
		t.Fatalf("peakHour = %d, want 0", sum.Rhythm.PeakHour)
	}
	// Thursday (Nov 12 local) has 4 events -> Weekday 4.
	if sum.Rhythm.PeakWeekday != int(time.Thursday) {
		t.Fatalf("peakWeekday = %d, want %d (Thursday)", sum.Rhythm.PeakWeekday, time.Thursday)
	}
	// After-hours autonomous events: 3 agent messages (23:32, 00:15, 00:20) + 1 agent run (00:16) + 1 automation (00:30) = 5 out of 7 autonomous events.
	if sum.Rhythm.AfterHoursAutonomyCount != 5 {
		t.Fatalf("afterHoursAutonomyCount = %d, want 5", sum.Rhythm.AfterHoursAutonomyCount)
	}
	if sum.Crew.HighlightRoom == nil || sum.Crew.HighlightRoom.ID != "room_1" || sum.Crew.HighlightRoom.MessageCount != 4 {
		t.Fatalf("unexpected highlightRoom: %+v", sum.Crew.HighlightRoom)
	}
	if sum.Crew.TopPair == nil || sum.Crew.TopPair.AgentA != "Another Me" || sum.Crew.TopPair.AgentB != "Codex Reviewer" || sum.Crew.TopPair.Count != 1 {
		t.Fatalf("unexpected topPair: %+v", sum.Crew.TopPair)
	}
	if sum.LocalAutonomy.LocalRuns != 18 || sum.LocalAutonomy.CloudRuns != 6 {
		t.Fatalf("local/cloud runs = %d/%d, want 18/6", sum.LocalAutonomy.LocalRuns, sum.LocalAutonomy.CloudRuns)
	}
	if math.Abs(sum.LocalAutonomy.LocalRatio-0.75) > 0.001 {
		t.Fatalf("localRatio = %f, want 0.75", sum.LocalAutonomy.LocalRatio)
	}
	if sum.LocalAutonomy.AutomationsExecuted != 2 || sum.LocalAutonomy.AutomationsSucceeded != 1 || math.Abs(sum.LocalAutonomy.AutomationSuccessRate-0.5) > 0.001 {
		t.Fatalf("unexpected automation stats: %+v", sum.LocalAutonomy)
	}
	// 6 of 8 events occur between 23:30 and 00:30 local time (NightOwl = 1.0 > LocalPurity = 0.75)
	// so the deterministic archetype is night_architect with crimson palette!
	if sum.Crew.Archetype.ID != "night_architect" || sum.Fingerprint.RecommendedPalette != "crimson" {
		t.Fatalf("archetype=%s palette=%s, want night_architect/crimson (axes=%+v)", sum.Crew.Archetype.ID, sum.Fingerprint.RecommendedPalette, sum.Crew.Archetype.ScoreAxes)
	}
	// Peak month is November -> index 10.
	if sum.Crew.PeakTimelineIndex != 10 {
		t.Fatalf("peakTimelineIndex = %d, want 10 (November)", sum.Crew.PeakTimelineIndex)
	}

	// Determinism check: identical inputs produce identical fingerprint seed & axes.
	sum2, err := svc.GetSummary(context.Background(), QueryInput{
		TenantID:        "ten_1",
		HumanActorID:    "act_human",
		Period:          PeriodYear,
		Year:            2026,
		HasExplicitYear: true,
		TZOffsetMinutes: -480,
	})
	if err != nil {
		t.Fatalf("second GetSummary failed: %v", err)
	}
	if sum.Fingerprint != sum2.Fingerprint {
		t.Fatalf("non-deterministic fingerprint: %+v vs %+v", sum.Fingerprint, sum2.Fingerprint)
	}
}

func TestClassifyLocalModelAndArchetypes(t *testing.T) {
	if !ClassifyLocalModel("omlx", "omlx/qwen3-8b", 0, 0) {
		t.Fatal("expected omlx model to classify as local")
	}
	if !ClassifyLocalModel("pi", "pi-default", 0, 0) {
		t.Fatal("expected pi-default to classify as local")
	}
	if ClassifyLocalModel("anthropic", "claude-opus-4", 0, 500) {
		t.Fatal("expected claude-opus-4 cloud tokens to classify as cloud")
	}
	if !ClassifyLocalModel("custom", "any-model", 1000, 100) {
		t.Fatal("expected localTokens > cloudTokens to classify as local")
	}

	cases := []struct {
		name        string
		axes        ScoreAxes
		wantArch    string
		wantPalette string
	}{
		{"local_sovereign", ScoreAxes{LocalPurity: 0.8, NightOwl: 0.3, CrewBreadth: 0.5, AutonomyDensity: 0.3}, "local_sovereign", "emerald"},
		{"night_architect", ScoreAxes{LocalPurity: 0.2, NightOwl: 0.7, CrewBreadth: 0.4, AutonomyDensity: 0.3}, "night_architect", "crimson"},
		{"orchestrator", ScoreAxes{LocalPurity: 0.2, NightOwl: 0.2, CrewBreadth: 0.85, AutonomyDensity: 0.4}, "orchestrator", "orchid"},
		{"automation_artisan", ScoreAxes{LocalPurity: 0.2, NightOwl: 0.2, CrewBreadth: 0.3, AutonomyDensity: 0.65}, "automation_artisan", "cobalt"},
		{"steady_builder", ScoreAxes{LocalPurity: 0.2, NightOwl: 0.2, CrewBreadth: 0.3, AutonomyDensity: 0.2}, "steady_builder", "crimson"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			arch, pal := deriveArchetypeAndPalette(tc.axes, 12, 100)
			if arch != tc.wantArch || pal != tc.wantPalette {
				t.Fatalf("got (%s, %s), want (%s, %s)", arch, pal, tc.wantArch, tc.wantPalette)
			}
		})
	}
}
