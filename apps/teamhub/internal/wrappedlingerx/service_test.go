package wrappedlingerx

import (
	"context"
	"errors"
	"fmt"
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

	t.Run("default year with legacy UTC+8 (-480)", func(t *testing.T) {
		b, err := NormalizeWindow(nowUTC, QueryInput{TZOffsetMinutes: -480})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if b.Period != PeriodYear || b.Year != 2026 || b.TZOffsetMinutes != -480 || b.TimeZone != "" {
			t.Fatalf("unexpected bounds: %+v", b)
		}
		wantStart := time.Date(2025, 12, 31, 16, 0, 0, 0, time.UTC)
		wantEnd := time.Date(2026, 12, 31, 16, 0, 0, 0, time.UTC)
		if !b.StartUTC.Equal(wantStart) || !b.EndUTC.Equal(wantEnd) {
			t.Fatalf("UTC bounds = [%s, %s), want [%s, %s)", b.StartUTC, b.EndUTC, wantStart, wantEnd)
		}
	})

	t.Run("IANA timezone handles DST transitions accurately", func(t *testing.T) {
		// America/New_York: 2026-01-01 00:00 EST == 2026-01-01 05:00Z
		// 2026-11-01 is DST fall-back; 2026-11-15 12:00 EST -> trailing 30d crosses DST boundary!
		dstNowUTC := time.Date(2026, 11, 15, 17, 0, 0, 0, time.UTC) // Nov 15 12:00 EST
		bYear, err := NormalizeWindow(dstNowUTC, QueryInput{Period: PeriodYear, Year: 2026, HasExplicitYear: true, TimeZone: "America/New_York"})
		if err != nil {
			t.Fatalf("unexpected year error: %v", err)
		}
		if bYear.TimeZone != "America/New_York" || bYear.Location == nil {
			t.Fatalf("expected loaded IANA location, got %+v", bYear)
		}
		wantYearStart := time.Date(2026, 1, 1, 5, 0, 0, 0, time.UTC)
		wantYearEnd := time.Date(2027, 1, 1, 5, 0, 0, 0, time.UTC)
		if !bYear.StartUTC.Equal(wantYearStart) || !bYear.EndUTC.Equal(wantYearEnd) {
			t.Fatalf("year UTC bounds = [%s, %s), want [%s, %s)", bYear.StartUTC, bYear.EndUTC, wantYearStart, wantYearEnd)
		}

		// Trailing 30 days ending Nov 15 EST starts Oct 17 EDT (UTC-4 -> 04:00Z), ends Nov 16 EST (UTC-5 -> 05:00Z).
		b30, err := NormalizeWindow(dstNowUTC, QueryInput{Period: Period30d, TimeZone: "America/New_York"})
		if err != nil {
			t.Fatalf("unexpected 30d error: %v", err)
		}
		want30Start := time.Date(2026, 10, 17, 4, 0, 0, 0, time.UTC)
		want30End := time.Date(2026, 11, 16, 5, 0, 0, 0, time.UTC)
		if !b30.StartUTC.Equal(want30Start) || !b30.EndUTC.Equal(want30End) {
			t.Fatalf("30d DST UTC bounds = [%s, %s), want [%s, %s)", b30.StartUTC, b30.EndUTC, want30Start, want30End)
		}
	})

	t.Run("rejects invalid and Local IANA timezone names", func(t *testing.T) {
		for _, bad := range []string{"Mars/Olympus", "Local", "local", "America/New York"} {
			if _, err := NormalizeWindow(nowUTC, QueryInput{TimeZone: bad}); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("tz=%q expected ErrInvalidInput, got %v", bad, err)
			}
		}
	})

	t.Run("30d window with UTC-5 (+300)", func(t *testing.T) {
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

	t.Run("rejects invalid period and out-of-range year", func(t *testing.T) {
		if _, err := NormalizeWindow(nowUTC, QueryInput{Period: "weekly"}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for period, got %v", err)
		}
		if _, err := NormalizeWindow(nowUTC, QueryInput{Period: PeriodYear, HasExplicitYear: true, Year: 2020}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for 2020, got %v", err)
		}
		if _, err := NormalizeWindow(nowUTC, QueryInput{Period: PeriodYear, HasExplicitYear: true, Year: 2030}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for 2030, got %v", err)
		}
	})
}

func TestComputeSummaryDaysSinceInstallUsesLocalCalendarDays(t *testing.T) {
	type testCase struct {
		name              string
		timeZone          string
		installed         time.Time
		now               time.Time
		physicalDuration  time.Duration
		wantDaysSinceInst int
	}

	cases := []testCase{
		{
			name:              "late evening to next local day in Shanghai without activity",
			timeZone:          "Asia/Shanghai",
			installed:         time.Date(2026, 1, 1, 23, 30, 0, 0, time.FixedZone("CST", 8*60*60)),
			now:               time.Date(2026, 1, 2, 0, 30, 0, 0, time.FixedZone("CST", 8*60*60)),
			physicalDuration:  time.Hour,
			wantDaysSinceInst: 2,
		},
		{
			name:              "spring forward 23 hour day in Los Angeles without activity",
			timeZone:          "America/Los_Angeles",
			installed:         time.Date(2026, 3, 8, 0, 30, 0, 0, time.FixedZone("PST", -8*60*60)),
			now:               time.Date(2026, 3, 9, 0, 30, 0, 0, time.FixedZone("PDT", -7*60*60)),
			physicalDuration:  23 * time.Hour,
			wantDaysSinceInst: 2,
		},
		{
			name:              "fall back 24.5 hours within one Los Angeles calendar day",
			timeZone:          "America/Los_Angeles",
			installed:         time.Date(2026, 11, 1, 0, 15, 0, 0, time.FixedZone("PDT", -7*60*60)),
			now:               time.Date(2026, 11, 1, 23, 45, 0, 0, time.FixedZone("PST", -8*60*60)),
			physicalDuration:  24*time.Hour + 30*time.Minute,
			wantDaysSinceInst: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			loc, err := time.LoadLocation(tc.timeZone)
			if err != nil {
				t.Fatalf("LoadLocation(%q): %v", tc.timeZone, err)
			}
			installedLocal := tc.installed.In(loc)
			nowLocal := tc.now.In(loc)
			if got := nowLocal.UTC().Sub(installedLocal.UTC()); got != tc.physicalDuration {
				t.Fatalf("physical elapsed duration = %s, want %s", got, tc.physicalDuration)
			}

			snap := RawSnapshot{InstalledAt: &installedLocal}
			svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return tc.now.UTC() })
			sum, err := svc.GetSummary(context.Background(), QueryInput{
				TenantID:        "ten_days",
				HumanActorID:    "act_human",
				Period:          PeriodYear,
				Year:            nowLocal.Year(),
				HasExplicitYear: true,
				TimeZone:        tc.timeZone,
			})
			if err != nil {
				t.Fatalf("GetSummary: %v", err)
			}
			if sum.Meta.ActiveDays != 0 {
				t.Fatalf("ActiveDays = %d, want 0 for an empty snapshot", sum.Meta.ActiveDays)
			}
			if sum.Meta.DaysSinceInstall != tc.wantDaysSinceInst {
				t.Fatalf("DaysSinceInstall = %d, want %d from local calendar dates", sum.Meta.DaysSinceInstall, tc.wantDaysSinceInst)
			}
		})
	}
}

func TestComputeSummaryDaysSinceInstallMatchesActiveDays(t *testing.T) {
	cases := []struct {
		name      string
		timeZone  string
		installed time.Time
		now       time.Time
	}{
		{
			name:      "late evening to next local day in Shanghai",
			timeZone:  "Asia/Shanghai",
			installed: time.Date(2026, 1, 1, 23, 30, 0, 0, time.FixedZone("CST", 8*60*60)),
			now:       time.Date(2026, 1, 2, 0, 30, 0, 0, time.FixedZone("CST", 8*60*60)),
		},
		{
			name:      "spring forward 23 hour day in Los Angeles",
			timeZone:  "America/Los_Angeles",
			installed: time.Date(2026, 3, 8, 0, 30, 0, 0, time.FixedZone("PST", -8*60*60)),
			now:       time.Date(2026, 3, 9, 0, 30, 0, 0, time.FixedZone("PDT", -7*60*60)),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			loc, err := time.LoadLocation(tc.timeZone)
			if err != nil {
				t.Fatalf("LoadLocation(%q): %v", tc.timeZone, err)
			}
			installedLocal := tc.installed.In(loc)
			nowLocal := tc.now.In(loc)
			messages := []MessageFact{
				{RoomID: "room_1", AuthorActorID: "act_human", AuthorKind: "human", CreatedAt: installedLocal.UTC()},
				{RoomID: "room_1", AuthorActorID: "act_human", AuthorKind: "human", CreatedAt: nowLocal.UTC()},
			}
			snap := RawSnapshot{InstalledAt: &installedLocal, Messages: messages}
			svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return tc.now.UTC() })
			sum, err := svc.GetSummary(context.Background(), QueryInput{
				TenantID:        "ten_days",
				HumanActorID:    "act_human",
				Period:          PeriodYear,
				Year:            nowLocal.Year(),
				HasExplicitYear: true,
				TimeZone:        tc.timeZone,
			})
			if err != nil {
				t.Fatalf("GetSummary: %v", err)
			}
			if sum.Meta.ActiveDays != 2 || sum.Meta.DaysSinceInstall != 2 {
				t.Fatalf("ActiveDays=%d DaysSinceInstall=%d, want 2/2 with events inside the install-to-now window", sum.Meta.ActiveDays, sum.Meta.DaysSinceInstall)
			}
		})
	}
}

func TestComputeSummaryDaysSinceInstallDefensiveBounds(t *testing.T) {
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatalf("LoadLocation: %v", err)
	}
	nowLocal := time.Date(2026, 12, 19, 12, 0, 0, 0, loc)

	t.Run("future installation is at least one day", func(t *testing.T) {
		installed := time.Date(2026, 12, 20, 12, 0, 0, 0, loc)
		svc := NewWithReader(&stubReader{snap: RawSnapshot{InstalledAt: &installed}}, nil, func() time.Time { return nowLocal.UTC() })
		sum, err := svc.GetSummary(context.Background(), QueryInput{
			TenantID:        "ten_future",
			Period:          PeriodYear,
			Year:            nowLocal.Year(),
			HasExplicitYear: true,
			TimeZone:        "Asia/Shanghai",
		})
		if err != nil {
			t.Fatalf("GetSummary: %v", err)
		}
		if sum.Meta.DaysSinceInstall != 1 {
			t.Fatalf("DaysSinceInstall = %d, want 1 for a future installation", sum.Meta.DaysSinceInstall)
		}
	})

	t.Run("active days keep the count from falling below observed activity", func(t *testing.T) {
		installed := time.Date(2026, 12, 20, 12, 0, 0, 0, loc)
		snap := RawSnapshot{
			InstalledAt: &installed,
			Messages: []MessageFact{
				{RoomID: "room_1", AuthorActorID: "act_human", AuthorKind: "human", CreatedAt: time.Date(2026, 12, 18, 12, 0, 0, 0, loc)},
				{RoomID: "room_1", AuthorActorID: "act_human", AuthorKind: "human", CreatedAt: time.Date(2026, 12, 19, 12, 0, 0, 0, loc)},
			},
		}
		svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return nowLocal.UTC() })
		sum, err := svc.GetSummary(context.Background(), QueryInput{
			TenantID:        "ten_future",
			Period:          PeriodYear,
			Year:            nowLocal.Year(),
			HasExplicitYear: true,
			TimeZone:        "Asia/Shanghai",
		})
		if err != nil {
			t.Fatalf("GetSummary: %v", err)
		}
		if sum.Meta.ActiveDays != 2 || sum.Meta.DaysSinceInstall != 2 {
			t.Fatalf("ActiveDays=%d DaysSinceInstall=%d, want 2/2", sum.Meta.ActiveDays, sum.Meta.DaysSinceInstall)
		}
	})

	activeDayMessages := []MessageFact{
		{RoomID: "room_1", AuthorActorID: "act_human", AuthorKind: "human", CreatedAt: time.Date(2026, 12, 18, 12, 0, 0, 0, loc)},
		{RoomID: "room_1", AuthorActorID: "act_human", AuthorKind: "human", CreatedAt: time.Date(2026, 12, 19, 12, 0, 0, 0, loc)},
	}
	for _, tc := range []struct {
		name        string
		installedAt *time.Time
	}{
		{name: "missing installation timestamp", installedAt: nil},
		{name: "zero installation timestamp", installedAt: func() *time.Time { zero := time.Time{}; return &zero }()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := RawSnapshot{InstalledAt: tc.installedAt, Messages: activeDayMessages}
			svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return nowLocal.UTC() })
			sum, err := svc.GetSummary(context.Background(), QueryInput{
				TenantID:        "ten_missing_install",
				Period:          PeriodYear,
				Year:            nowLocal.Year(),
				HasExplicitYear: true,
				TimeZone:        "Asia/Shanghai",
			})
			if err != nil {
				t.Fatalf("GetSummary: %v", err)
			}
			if sum.Meta.ActiveDays != 2 || sum.Meta.DaysSinceInstall != 0 {
				t.Fatalf("ActiveDays=%d DaysSinceInstall=%d, want 2/0 without an installation timestamp", sum.Meta.ActiveDays, sum.Meta.DaysSinceInstall)
			}
		})
	}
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
	if sum.LocalAutonomy.AutomationSuccessRate != nil {
		t.Fatalf("expected nil AutomationSuccessRate on empty DB, got %v", *sum.LocalAutonomy.AutomationSuccessRate)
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

func TestComputeSummaryCorrectnessP1Invariants(t *testing.T) {
	nowUTC := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)

	t.Run("P1-1: never fabricates runs=1 and totals all >20 models before top-5 slice", func(t *testing.T) {
		models := make([]ModelUsageFact, 0, 26)
		// 24 cloud models with 2 runs each = 48 cloud runs
		for i := 1; i <= 24; i++ {
			models = append(models, ModelUsageFact{
				Provider: "anthropic", Model: fmt.Sprintf("cloud-model-%02d", i),
				RunCount: 2, CloudTokens: 1000, TotalTokens: 1000,
			})
		}
		// 1 local model with 52 runs
		models = append(models, ModelUsageFact{
			Provider: "omlx", Model: "omlx/qwen3-32b",
			RunCount: 52, LocalTokens: 50000, TotalTokens: 50000,
		})
		// 1 secondary local model with RunCount=0 and TotalTokens=90000 (must NOT fabricate runs=1)
		models = append(models, ModelUsageFact{
			Provider: "omlx", Model: "omlx/secondary-zero-run",
			RunCount: 0, LocalTokens: 90000, TotalTokens: 90000,
		})

		svc := NewWithReader(&stubReader{snap: RawSnapshot{ModelUsage: models}}, nil, func() time.Time { return nowUTC })
		sum, err := svc.GetSummary(context.Background(), QueryInput{TenantID: "ten_1", HumanActorID: "act_1", Period: PeriodYear, Year: 2026, HasExplicitYear: true})
		if err != nil {
			t.Fatalf("GetSummary: %v", err)
		}
		if sum.LocalAutonomy.LocalRuns != 52 || sum.LocalAutonomy.CloudRuns != 48 {
			t.Fatalf("local/cloud runs = %d/%d, want 52/48 (must sum all 26 rows and never fabricate runs=1)", sum.LocalAutonomy.LocalRuns, sum.LocalAutonomy.CloudRuns)
		}
		if math.Abs(sum.LocalAutonomy.LocalRatio-0.52) > 0.001 {
			t.Fatalf("localRatio = %f, want 0.52", sum.LocalAutonomy.LocalRatio)
		}
		if len(sum.LocalAutonomy.TopModels) != 5 {
			t.Fatalf("len(topModels) = %d, want 5", len(sum.LocalAutonomy.TopModels))
		}
		if !sum.Meta.Coverage.HasModelUsage {
			t.Fatal("expected HasModelUsage=true")
		}

		// When ONLY a zero-run token-bearing row exists, runs remain 0 and localRatio falls back cleanly to token share.
		onlyZeroRun := RawSnapshot{
			ModelUsage: []ModelUsageFact{
				{Provider: "omlx", Model: "omlx/embed", RunCount: 0, LocalTokens: 8000, TotalTokens: 8000},
				{Provider: "openai", Model: "gpt-5", RunCount: 0, CloudTokens: 2000, TotalTokens: 2000},
			},
		}
		svc2 := NewWithReader(&stubReader{snap: onlyZeroRun}, nil, func() time.Time { return nowUTC })
		sum2, err := svc2.GetSummary(context.Background(), QueryInput{TenantID: "ten_1", HumanActorID: "act_1"})
		if err != nil {
			t.Fatalf("GetSummary zero-run: %v", err)
		}
		if sum2.LocalAutonomy.LocalRuns != 0 || sum2.LocalAutonomy.CloudRuns != 0 {
			t.Fatalf("expected 0/0 runs when RunCount==0, got %d/%d", sum2.LocalAutonomy.LocalRuns, sum2.LocalAutonomy.CloudRuns)
		}
		if math.Abs(sum2.LocalAutonomy.LocalRatio-0.8) > 0.001 {
			t.Fatalf("token fallback localRatio = %f, want 0.8", sum2.LocalAutonomy.LocalRatio)
		}
		for _, tm := range sum2.LocalAutonomy.TopModels {
			if tm.Count != 0 {
				t.Fatalf("topModel %q Count = %d, want 0 (never fabricate 1)", tm.Name, tm.Count)
			}
		}
	})

	t.Run("P1-2: excludes skipped_* and omits automationSuccessRate when only legacy/running exist", func(t *testing.T) {
		baseTS := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
		snapLegacyOnly := RawSnapshot{
			AutomationRuns: []AutomationRunFact{
				{RoutineID: "r1", RoutineName: "Nightly", Status: "skipped_precheck", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Nightly", Status: "skipped_overlap", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Nightly", Status: "skipped_inactive", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Nightly", Status: "skipped_missed_grace", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Nightly", Status: "skipped_closed", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Nightly", Status: "skipped_quiet", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Nightly", Status: "legacy_triggered", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Nightly", Status: "running", StartedAt: baseTS},
			},
		}
		svc := NewWithReader(&stubReader{snap: snapLegacyOnly}, nil, func() time.Time { return nowUTC })
		sum, err := svc.GetSummary(context.Background(), QueryInput{TenantID: "ten_1", HumanActorID: "act_1"})
		if err != nil {
			t.Fatalf("GetSummary: %v", err)
		}
		if sum.LocalAutonomy.AutomationsExecuted != 2 {
			t.Fatalf("AutomationsExecuted = %d, want 2 (exclude all skipped_*)", sum.LocalAutonomy.AutomationsExecuted)
		}
		if sum.LocalAutonomy.AutomationsSucceeded != 0 {
			t.Fatalf("AutomationsSucceeded = %d, want 0 (never assume legacy/running succeeded)", sum.LocalAutonomy.AutomationsSucceeded)
		}
		if sum.LocalAutonomy.AutomationSuccessRate != nil {
			t.Fatalf("AutomationSuccessRate = %v, want nil when no terminal outcome records exist", *sum.LocalAutonomy.AutomationSuccessRate)
		}
	})

	t.Run("R2-P1-1: counts failed_missing_source as terminal failure in automationSuccessRate", func(t *testing.T) {
		baseTS := time.Date(2026, 6, 12, 12, 0, 0, 0, time.UTC)
		snap := RawSnapshot{
			AutomationRuns: []AutomationRunFact{
				{RoutineID: "r1", RoutineName: "Source Sync", Status: "succeeded", StartedAt: baseTS},
				{RoutineID: "r1", RoutineName: "Source Sync", Status: "failed_missing_source", StartedAt: baseTS.Add(time.Hour)},
				{RoutineID: "r1", RoutineName: "Source Sync", Status: "skipped_quiet", StartedAt: baseTS.Add(2 * time.Hour)},
				{RoutineID: "r1", RoutineName: "Source Sync", Status: "running", StartedAt: baseTS.Add(3 * time.Hour)},
			},
		}
		svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return nowUTC })
		sum, err := svc.GetSummary(context.Background(), QueryInput{TenantID: "ten_1", HumanActorID: "act_1"})
		if err != nil {
			t.Fatalf("GetSummary: %v", err)
		}
		// Executed: succeeded + failed_missing_source + running = 3 (skipped_quiet excluded).
		// Terminal outcomes: succeeded + failed_missing_source = 2 -> 1/2 = 0.50 (50%, never 100%!).
		if sum.LocalAutonomy.AutomationsExecuted != 3 || sum.LocalAutonomy.AutomationsSucceeded != 1 {
			t.Fatalf("automations executed/succeeded = %d/%d, want 3/1", sum.LocalAutonomy.AutomationsExecuted, sum.LocalAutonomy.AutomationsSucceeded)
		}
		if sum.LocalAutonomy.AutomationSuccessRate == nil || math.Abs(*sum.LocalAutonomy.AutomationSuccessRate-0.5) > 0.001 {
			t.Fatalf("AutomationSuccessRate = %v, want 0.50", sum.LocalAutonomy.AutomationSuccessRate)
		}
	})

	t.Run("P1-3: conversation-only, caller-scoped user speech, and enabled skills excluded from historical totals", func(t *testing.T) {
		ts := time.Date(2026, 5, 10, 14, 0, 0, 0, time.UTC)
		snap := RawSnapshot{
			Messages: []MessageFact{
				{RoomID: "r1", RoomTitle: "Team", AuthorActorID: "act_alice", AuthorKind: "human", MessageKind: "conversation", CreatedAt: ts},
				{RoomID: "r1", RoomTitle: "Team", AuthorActorID: "act_bob", AuthorKind: "human", MessageKind: "conversation", CreatedAt: ts.Add(time.Minute)},
				{RoomID: "r1", RoomTitle: "Team", AuthorActorID: "act_alice", AuthorKind: "human", MessageKind: "room_notice", CreatedAt: ts.Add(2 * time.Minute)},
				{RoomID: "r1", RoomTitle: "Team", AuthorActorID: "act_agent", AuthorKind: "agent", MessageKind: "task_terminal_notice", CreatedAt: ts.Add(3 * time.Minute)},
			},
			Knowledge:          KnowledgeGrowthFacts{MemoriesAdded: 2, RulesAdded: 1, DocsCreated: 3, LivePanelsCreated: 1},
			EnabledSkillsCount: 15,
		}
		svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return nowUTC })
		sum, err := svc.GetSummary(context.Background(), QueryInput{TenantID: "ten_1", HumanActorID: "act_alice"})
		if err != nil {
			t.Fatalf("GetSummary: %v", err)
		}
		if sum.Rhythm.TotalMessages != 2 {
			t.Fatalf("TotalMessages = %d, want 2 (exclude room_notice & task_terminal_notice)", sum.Rhythm.TotalMessages)
		}
		if sum.Rhythm.TotalUserMessages != 1 {
			t.Fatalf("TotalUserMessages = %d, want 1 (only act_alice, not act_bob)", sum.Rhythm.TotalUserMessages)
		}
		if sum.LocalAutonomy.EnabledSkillsCount != 15 {
			t.Fatalf("EnabledSkillsCount = %d, want 15", sum.LocalAutonomy.EnabledSkillsCount)
		}
		// TotalEvents = 2 conversation messages + (2+1+3+1=7) historical knowledge = 9 (NOT +15 skills!).
		if sum.Meta.TotalEvents != 9 {
			t.Fatalf("TotalEvents = %d, want 9 (must exclude EnabledSkillsCount=15)", sum.Meta.TotalEvents)
		}
	})

	t.Run("P2-2: IANA DST bucketing places winter EST and summer EDT timestamps in accurate local hours", func(t *testing.T) {
		snap := RawSnapshot{
			Messages: []MessageFact{
				// Winter EST (UTC-5): 2026-01-15 03:30Z -> 2026-01-14 22:30 local (NOT after-hours)
				{RoomID: "r1", RoomTitle: "DST", AuthorActorID: "act_ag", AuthorKind: "agent", MessageKind: "conversation", CreatedAt: time.Date(2026, 1, 15, 3, 30, 0, 0, time.UTC)},
				// Summer EDT (UTC-4): 2026-07-15 03:30Z -> 2026-07-14 23:30 local (after-hours!)
				{RoomID: "r1", RoomTitle: "DST", AuthorActorID: "act_ag", AuthorKind: "agent", MessageKind: "conversation", CreatedAt: time.Date(2026, 7, 15, 3, 30, 0, 0, time.UTC)},
			},
		}
		svc := NewWithReader(&stubReader{snap: snap}, nil, func() time.Time { return nowUTC })
		sum, err := svc.GetSummary(context.Background(), QueryInput{
			TenantID:        "ten_1",
			HumanActorID:    "act_alice",
			Period:          PeriodYear,
			Year:            2026,
			HasExplicitYear: true,
			TimeZone:        "America/New_York",
		})
		if err != nil {
			t.Fatalf("GetSummary DST: %v", err)
		}
		if sum.Rhythm.HourlyActivity[22] != 1 || sum.Rhythm.HourlyActivity[23] != 1 {
			t.Fatalf("expected hourly[22]=1 (EST) and hourly[23]=1 (EDT), got [22]=%d [23]=%d",
				sum.Rhythm.HourlyActivity[22], sum.Rhythm.HourlyActivity[23])
		}
		if sum.Rhythm.AfterHoursAutonomyCount != 1 {
			t.Fatalf("AfterHoursAutonomyCount = %d, want 1 (only summer 23:30 EDT)", sum.Rhythm.AfterHoursAutonomyCount)
		}
	})
}

func TestComputeSummaryTimezoneBucketingAfterHoursStreaksAndPair(t *testing.T) {
	nowUTC := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	installed := time.Date(2026, 1, 10, 0, 0, 0, 0, time.UTC)

	snap := RawSnapshot{
		InstalledAt:    &installed,
		AvailableYears: []int{2025, 2026},
		Messages: []MessageFact{
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_human", AuthorKind: "human", AuthorName: "Alex",
				CreatedAt: time.Date(2026, 11, 10, 15, 30, 0, 0, time.UTC),
			},
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_am", AuthorKind: "agent", AuthorName: "Another Me", AgentType: "anotherme",
				CreatedAt: time.Date(2026, 11, 10, 15, 32, 0, 0, time.UTC),
			},
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_codex", AuthorKind: "agent", AuthorName: "Codex Reviewer", AgentType: "general",
				CreatedAt: time.Date(2026, 11, 11, 2, 0, 0, 0, time.UTC),
			},
			{
				RoomID: "room_1", RoomTitle: "Release War Room",
				AuthorActorID: "act_am", AuthorKind: "agent", AuthorName: "Another Me", AgentType: "anotherme",
				CreatedAt: time.Date(2026, 11, 11, 16, 15, 0, 0, time.UTC),
			},
			{
				RoomID: "room_2", RoomTitle: "Morning Brief",
				AuthorActorID: "act_codex", AuthorKind: "agent", AuthorName: "Codex Reviewer", AgentType: "general",
				CreatedAt: time.Date(2026, 11, 11, 16, 20, 0, 0, time.UTC),
			},
		},
		AgentRuns: []AgentRunFact{
			{
				AgentActorID: "act_am", AgentName: "Another Me", AgentType: "anotherme", ContextKind: "meta",
				Status: "succeeded", CreatedAt: time.Date(2026, 11, 11, 16, 16, 0, 0, time.UTC),
			},
		},
		AutomationRuns: []AutomationRunFact{
			{
				RoutineID: "rem_1", RoutineName: "Nightly Security Sweep", Status: "succeeded",
				StartedAt: time.Date(2026, 11, 11, 16, 30, 0, 0, time.UTC),
			},
			{
				RoutineID: "rem_1", RoutineName: "Nightly Security Sweep", Status: "failed",
				StartedAt: time.Date(2026, 11, 11, 3, 0, 0, 0, time.UTC),
			},
		},
		ModelUsage: []ModelUsageFact{
			{Provider: "omlx", Model: "omlx/qwen3-32b", RunCount: 18, LocalTokens: 120000, CloudTokens: 0, TotalTokens: 120000},
			{Provider: "anthropic", Model: "claude-sonnet-4", RunCount: 6, LocalTokens: 0, CloudTokens: 45000, TotalTokens: 45000},
		},
		Knowledge: KnowledgeGrowthFacts{
			MemoriesAdded:     14,
			RulesAdded:        5,
			DocsCreated:       9,
			LivePanelsCreated: 3,
			WorkItemsCreated:  4,
			VoiceSessions:     2,
		},
		EnabledSkillsCount: 8,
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
	if sum.Meta.ActiveDays != 3 || sum.Meta.LongestStreakDays != 3 {
		t.Fatalf("activeDays=%d longestStreakDays=%d, want 3/3", sum.Meta.ActiveDays, sum.Meta.LongestStreakDays)
	}
	if sum.Rhythm.HourlyActivity[0] != 4 || sum.Rhythm.HourlyActivity[23] != 2 || sum.Rhythm.PeakHour != 0 {
		t.Fatalf("unexpected hourly buckets: [0]=%d [23]=%d peak=%d", sum.Rhythm.HourlyActivity[0], sum.Rhythm.HourlyActivity[23], sum.Rhythm.PeakHour)
	}
	if sum.Rhythm.PeakWeekday != int(time.Thursday) {
		t.Fatalf("peakWeekday = %d, want %d (Thursday)", sum.Rhythm.PeakWeekday, time.Thursday)
	}
	if sum.Rhythm.AfterHoursAutonomyCount != 5 {
		t.Fatalf("afterHoursAutonomyCount = %d, want 5", sum.Rhythm.AfterHoursAutonomyCount)
	}
	if sum.Crew.HighlightRoom == nil || sum.Crew.HighlightRoom.ID != "room_1" || sum.Crew.HighlightRoom.MessageCount != 4 {
		t.Fatalf("unexpected highlightRoom: %+v", sum.Crew.HighlightRoom)
	}
	if sum.Crew.TopPair == nil || sum.Crew.TopPair.AgentA != "Another Me" || sum.Crew.TopPair.AgentB != "Codex Reviewer" || sum.Crew.TopPair.Count != 1 {
		t.Fatalf("unexpected topPair: %+v", sum.Crew.TopPair)
	}
	if sum.LocalAutonomy.LocalRuns != 18 || sum.LocalAutonomy.CloudRuns != 6 || math.Abs(sum.LocalAutonomy.LocalRatio-0.75) > 0.001 {
		t.Fatalf("unexpected model stats: %+v", sum.LocalAutonomy)
	}
	if sum.LocalAutonomy.AutomationsExecuted != 2 || sum.LocalAutonomy.AutomationsSucceeded != 1 ||
		sum.LocalAutonomy.AutomationSuccessRate == nil || math.Abs(*sum.LocalAutonomy.AutomationSuccessRate-0.5) > 0.001 {
		t.Fatalf("unexpected automation stats: %+v", sum.LocalAutonomy)
	}
	if sum.LocalAutonomy.EnabledSkillsCount != 8 {
		t.Fatalf("EnabledSkillsCount = %d, want 8", sum.LocalAutonomy.EnabledSkillsCount)
	}
	if sum.Crew.Archetype.ID != "night_architect" || sum.Fingerprint.RecommendedPalette != "crimson" {
		t.Fatalf("archetype=%s palette=%s, want night_architect/crimson (axes=%+v)", sum.Crew.Archetype.ID, sum.Fingerprint.RecommendedPalette, sum.Crew.Archetype.ScoreAxes)
	}
	if sum.Crew.PeakTimelineIndex != 10 {
		t.Fatalf("peakTimelineIndex = %d, want 10 (November)", sum.Crew.PeakTimelineIndex)
	}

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

func TestClassifyModelFamily(t *testing.T) {
	cases := []struct {
		provider string
		model    string
		isLocal  bool
		want     string
	}{
		{"omlx", "omlx/qwen3-32b", true, ModelFamilyLocal},
		{"anthropic", "claude-opus-4", false, ModelFamilyClaude},
		{"openai", "gpt-5.3-codex", false, ModelFamilyOpenAI},
		{"google", "gemini-2.5-pro", false, ModelFamilyGemini},
		{"deepseek", "deepseek-r1", false, ModelFamilyOther},
	}
	for _, tc := range cases {
		if got := ClassifyModelFamily(tc.provider, tc.model, tc.isLocal); got != tc.want {
			t.Fatalf("ClassifyModelFamily(%q, %q, %v) = %q, want %q", tc.provider, tc.model, tc.isLocal, got, tc.want)
		}
	}
}

func TestComputeSummaryPopulatesStoryData(t *testing.T) {
	nowUTC := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	bounds, err := NormalizeWindow(nowUTC, QueryInput{
		Period:          PeriodYear,
		Year:            2026,
		HasExplicitYear: true,
		HumanActorID:    "act_human",
		TimeZone:        "UTC",
	})
	if err != nil {
		t.Fatalf("NormalizeWindow failed: %v", err)
	}

	snap := RawSnapshot{
		ActivityBuckets: []ActivityBucketFact{
			{LocalDate: "2026-06-10", LocalHour: 14, TotalMessages: 12, UserMessages: 5, AgentMessages: 7, AgentRuns: 4, AutonomyEvents: 11},
			{LocalDate: "2026-11-02", LocalHour: 23, TotalMessages: 28, UserMessages: 10, AgentMessages: 18, AgentRuns: 9, AutomationsExecuted: 3, AutonomyEvents: 30},
		},
		AgentCounts: []AgentActivityFact{
			{AgentActorID: "ag_am", AgentName: "Another Me", AgentType: "anotherme", DirectCount: 20},
			{AgentActorID: "ag_arch", AgentName: "System Architect", AgentType: "general", DelegatedCount: 14},
		},
		RoomSummaries: []RoomActivityFact{
			{RoomID: "room_1", RoomTitle: "Release Council", MessageCount: 40},
		},
		RoomAgentCounts: []RoomAgentActivityFact{
			{RoomID: "room_1", AgentActorID: "ag_am", AgentName: "Another Me", Count: 18},
			{RoomID: "room_1", AgentActorID: "ag_arch", AgentName: "System Architect", Count: 12},
		},
		ModelUsage: []ModelUsageFact{
			{BucketDay: "2026-06-10", Provider: "omlx", Model: "omlx/qwen3-32b", RunCount: 6, LocalTokens: 120000, TotalTokens: 120000},
			{BucketDay: "2026-06-10", Provider: "anthropic", Model: "claude-sonnet-4", RunCount: 2, CloudTokens: 40000, TotalTokens: 40000, EstimatedCostMicroUSD: 1_500_000},
			{BucketDay: "2026-11-02", Provider: "anthropic", Model: "claude-sonnet-4", RunCount: 8, CloudTokens: 200000, TotalTokens: 200000, EstimatedCostMicroUSD: 4_250_000},
		},
		Devices: []DeviceFact{
			{ID: "comp_1", Label: "Mac Studio", Kind: DeviceKindDesktop, Status: "online"},
			{ID: "paired_mobile", Label: "Mobile App", Kind: DeviceKindMobile, Status: "online"},
		},
		HighlightRoomDaily: []RoomDailyCountFact{
			{LocalDate: "2026-06-10", Count: 12},
			{LocalDate: "2026-11-02", Count: 28},
		},
		RunDurations: []RunDurationFact{
			{LocalDate: "2026-11-02", Label: "Release Council", Hours: 18.5, Count: 9},
			{LocalDate: "2026-11-02", Label: "Morning Brief", Hours: 8.2, Count: 4},
		},
	}

	sum := ComputeSummary(nowUTC, bounds, snap)
	if sum.Story == nil {
		t.Fatal("expected Story to be populated")
	}
	if len(sum.Story.DailyActivity) != 2 || sum.Story.DailyActivity[0].Day != "2026-06-10" || sum.Story.DailyActivity[1].TotalEvents != 40 {
		t.Fatalf("unexpected DailyActivity: %+v", sum.Story.DailyActivity)
	}
	if len(sum.Story.FamilyTimeline) != 2 || sum.Story.FamilyTimeline[0].Start != "2026-06" || sum.Story.FamilyTimeline[0].Local != 0.75 {
		t.Fatalf("unexpected FamilyTimeline: %+v", sum.Story.FamilyTimeline)
	}
	if len(sum.Story.MainModelDays) != 2 || sum.Story.MainModelDays[0].Model != "omlx/qwen3-32b" || sum.Story.MainModelDays[1].Model != "claude-sonnet-4" {
		t.Fatalf("unexpected MainModelDays: %+v", sum.Story.MainModelDays)
	}
	// Aggregated topModels must deduplicate claude-sonnet-4 across two bucket days (2+8 = 10 runs).
	if len(sum.LocalAutonomy.TopModels) != 2 || sum.LocalAutonomy.TopModels[0].Name != "claude-sonnet-4" || sum.LocalAutonomy.TopModels[0].Count != 10 {
		t.Fatalf("expected deduplicated TopModels, got %+v", sum.LocalAutonomy.TopModels)
	}
	if sum.Story.TotalTokens != 360000 || sum.Story.EstimatedCostUsd != 5.75 {
		t.Fatalf("unexpected tokens/cost: tokens=%d cost=%.2f", sum.Story.TotalTokens, sum.Story.EstimatedCostUsd)
	}
	if len(sum.Story.Devices) != 2 || sum.Story.Devices[0].Label != "Mac Studio" {
		t.Fatalf("unexpected Devices: %+v", sum.Story.Devices)
	}
	if len(sum.Story.AgentFlows) != 1 || sum.Story.AgentFlows[0].FromName != "Another Me" || sum.Story.AgentFlows[0].ToName != "System Architect" || sum.Story.AgentFlows[0].Count != 12 {
		t.Fatalf("unexpected AgentFlows: %+v", sum.Story.AgentFlows)
	}
	if len(sum.Story.HighlightRoomDaily) != 2 || sum.Story.HighlightRoomDaily[1].Count != 28 {
		t.Fatalf("unexpected HighlightRoomDaily: %+v", sum.Story.HighlightRoomDaily)
	}
	if sum.Story.PeakWorkday == nil || sum.Story.PeakWorkday.Day != "2026-11-02" || math.Abs(sum.Story.PeakWorkday.AgentHours-26.7) > 0.01 || len(sum.Story.PeakWorkday.Segments) != 2 {
		t.Fatalf("unexpected PeakWorkday: %+v", sum.Story.PeakWorkday)
	}
}
