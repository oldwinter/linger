package reminder

import (
	"errors"
	"testing"
	"time"
)

// Allow for scheduling delays under -race while catching multi-second scans.
const rruleOverflowTimeLimit = time.Second

func TestRRuleLargeFilteredHourlyCount(t *testing.T) {
	t.Parallel()
	const allHours = "BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23"
	for _, tc := range []struct {
		zone, filters string
	}{
		{"America/New_York", "INTERVAL=25;" + allHours},
		{"America/New_York", "INTERVAL=25;BYDAY=MO,TU,WE,TH,FR,SA,SU"},
		{"America/New_York", "INTERVAL=24;" + allHours + ";BYMINUTE=0,10,20,30,40,50"},
		{"Pacific/Apia", "INTERVAL=25;" + allHours},
		{"America/New_York", "INTERVAL=25;BYMONTHDAY=1,-1"},
	} {
		loc, err := time.LoadLocation(tc.zone)
		if err != nil {
			t.Fatal(err)
		}
		anchor := time.Date(2026, 1, 1, 9, 0, 0, 0, loc)
		start := time.Now()
		rule, err := ParseRRule("FREQ=HOURLY;COUNT=100000;" + tc.filters)
		if err != nil || rule.ViolatesMinIntervalAfter(10, time.Time{}, anchor, loc, 0) {
			t.Fatalf("%s %s rejected: %v", tc.zone, tc.filters, err)
		}
		elapsed := time.Since(start)
		t.Logf("%s %s checked in %s", tc.zone, tc.filters, elapsed)
		if elapsed >= rruleOverflowTimeLimit {
			t.Errorf("filtered hourly validation took %s", elapsed)
		}
	}
}

func TestRRuleFilteredHourlyCountAcrossOffsetChanges(t *testing.T) {
	t.Parallel()
	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	// The March jump shortens 01:55 -> 03:00, long after the first pair.
	rule, err := ParseRRule("FREQ=HOURLY;BYHOUR=1,3;BYMINUTE=0,55;COUNT=300")
	if err != nil {
		t.Fatal(err)
	}
	anchor := time.Date(2026, 1, 1, 0, 0, 0, 0, ny)
	if !rule.ViolatesMinInterval(10, anchor, ny) || rule.ViolatesMinIntervalAfter(10, anchor, anchor, ny, 100) {
		t.Fatal("expected a short gap only when the remaining count reaches DST")
	}
	// Lord Howe skips half an hour. A 35-minute wall gap shrinks to 5.
	lordHowe, err := time.LoadLocation("Australia/Lord_Howe")
	if err != nil {
		t.Fatal(err)
	}
	rule, err = ParseRRule("FREQ=HOURLY;BYHOUR=1,2;BYMINUTE=30,55;COUNT=100000")
	if err != nil || !rule.ViolatesMinInterval(10, time.Date(2026, 9, 1, 0, 0, 0, 0, lordHowe), lordHowe) {
		t.Fatalf("missed fractional-hour offset change: %v", err)
	}
	dailyBad, err := ParseRRule("FREQ=DAILY;BYHOUR=1,2;BYMINUTE=30,55;COUNT=100000")
	if err != nil || !dailyBad.ViolatesMinInterval(10, time.Date(2026, 9, 1, 0, 0, 0, 0, lordHowe), lordHowe) {
		t.Fatalf("missed fractional-hour offset change on daily rule: %v", err)
	}
}

func TestRRuleLordHoweHalfHourDSTValidLargeCounts(t *testing.T) {
	t.Parallel()
	const allHours = "BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23"
	lordHowe, err := time.LoadLocation("Australia/Lord_Howe")
	if err != nil {
		t.Fatal(err)
	}
	anchor := time.Date(2026, 1, 1, 9, 0, 0, 0, lordHowe)

	for _, expr := range []string{
		"FREQ=HOURLY;BYHOUR=9,17;COUNT=9000",
		"FREQ=HOURLY;INTERVAL=25;COUNT=100000;" + allHours,
		"FREQ=HOURLY;INTERVAL=1;COUNT=100000;" + allHours + ";BYMINUTE=0,15,30,45",
		"FREQ=HOURLY;BYHOUR=9,17;BYMINUTE=30,55;COUNT=9000",
		"FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=100000",
	} {
		t.Run(expr, func(t *testing.T) {
			start := time.Now()
			rule, err := ParseRRule(expr)
			if err != nil {
				t.Fatalf("ParseRRule(%s): %v", expr, err)
			}
			if rule.ViolatesMinIntervalAfter(10, time.Time{}, anchor, lordHowe, 0) {
				t.Fatalf("Australia/Lord_Howe %s falsely rejected as violating 10m min interval", expr)
			}
			elapsed := time.Since(start)
			t.Logf("Australia/Lord_Howe %s checked in %s", expr, elapsed)
			if elapsed >= rruleOverflowTimeLimit {
				t.Errorf("validation took %s (limit %s)", elapsed, rruleOverflowTimeLimit)
			}
		})
	}
}

func TestRRuleAdvanceThroughNewYorkLMT(t *testing.T) {
	t.Parallel()
	loc, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	rule, err := ParseRRule("FREQ=HOURLY;INTERVAL=1")
	if err != nil {
		t.Fatal(err)
	}
	anchor := time.Date(1, 1, 1, 0, 0, 0, 0, time.UTC)
	end := time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)
	start := time.Now()
	result, err := rule.AdvanceThrough(anchor, end, anchor, loc, 0)
	elapsed := time.Since(start)
	t.Logf("New York LMT to year 9999 advanced in %s", elapsed)
	// The anchor's local minute is :03. Until the change to EST it
	// matches UTC :00, then UTC :03, excluding the last partial hour.
	want := int((end.Unix() - anchor.Unix()) / 3600)
	if err != nil || result.Consumed != want || !result.NextRunAt.Equal(end.Add(3*time.Minute)) {
		t.Fatalf("AdvanceThrough = %+v, %v, want %d consumed and next at :03", result, err, want)
	}
	if elapsed >= rruleOverflowTimeLimit {
		t.Errorf("AdvanceThrough took %s", elapsed)
	}
}

func TestRRuleHourlyRangeMatchesNext(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		zone             string
		year, month, day int
	}{
		{"America/New_York", 1883, 11, 18},
		{"Australia/Lord_Howe", 2026, 4, 5},
		{"Australia/Lord_Howe", 2026, 10, 4},
		{"Pacific/Apia", 2011, 12, 30},
		{"America/New_York", 2044, 12, 31},
	} {
		loc, err := time.LoadLocation(tc.zone)
		if err != nil {
			t.Fatal(err)
		}
		center := time.Date(tc.year, time.Month(tc.month), tc.day, 0, 0, 0, 0, time.UTC)
		anchor := center.Add(-49*time.Hour + 13*time.Minute + 17*time.Second)
		end := center.Add(51*time.Hour + 28*time.Minute)
		for _, params := range []string{
			"INTERVAL=1;BYMINUTE=0,17,55",
			"INTERVAL=2;BYMINUTE=0,17,55",
			"INTERVAL=5;BYDAY=MO,WE,TH,FR,SA,SU;BYHOUR=0,1,2,3,9,14,19,22;BYMINUTE=0,55",
		} {
			rule, err := ParseRRule("FREQ=HOURLY;" + params)
			if err != nil {
				t.Fatal(err)
			}
			first, err := rule.Next(anchor.Add(-time.Second), anchor, loc)
			if err != nil {
				t.Fatal(err)
			}
			next, count := first, 0
			for !next.After(end) {
				next, err = rule.Next(next, anchor, loc)
				if err != nil {
					t.Fatal(err)
				}
				count++
			}
			got, err := rule.AdvanceThrough(first, end, anchor, loc, 0)
			if err != nil || got.Consumed != count || !got.NextRunAt.Equal(next) {
				t.Errorf("%s %s %s: got %+v, %v, want %d then %v", tc.zone, center, params, got, err, count, next)
			}
		}
	}
}

func TestRRuleCreateRejectsOversizedSpan(t *testing.T) {
	t.Parallel()
	for _, zone := range []string{"UTC", "America/New_York", "Australia/Lord_Howe"} {
		for _, expr := range []string{
			"FREQ=HOURLY;INTERVAL=1000;COUNT=100000",
			"FREQ=HOURLY;INTERVAL=100;COUNT=30000",
			"FREQ=DAILY;INTERVAL=1000;COUNT=100000",
			"FREQ=WEEKLY;INTERVAL=1000;COUNT=100000",
			"FREQ=MONTHLY;INTERVAL=1000;COUNT=100000",
			"FREQ=MONTHLY;INTERVAL=996;COUNT=100000",
			"FREQ=YEARLY;INTERVAL=1000;COUNT=100000",
			"FREQ=MINUTELY;INTERVAL=1000;COUNT=100000",
		} {
			t.Run(zone+"/"+expr, func(t *testing.T) {
				ctx := t.Context()
				done := make(chan error, 1)
				go func() {
					_, err := (&Service{}).Create(ctx, HumanCaller("alice"), "room", "", nil, CreateInput{
						Name: "Monitor", Instruction: "Check status", Cadence: Cadence{Kind: "rrule", Timezone: zone, RRule: expr},
					})
					done <- err
				}()
				select {
				case err := <-done:
					if !errors.Is(err, ErrRRuleInvalid) {
						t.Fatalf("Create = %v", err)
					}
				case <-time.After(rruleOverflowTimeLimit):
					t.Fatalf("Create exceeded %s", rruleOverflowTimeLimit)
				}
			})
		}
	}
}

func TestRRuleSpanBoundaryAndOldAnchor(t *testing.T) {
	t.Parallel()
	count := 2562
	schedule := RRuleSchedule{Freq: RRuleFreqHourly, Interval: 1000, Count: &count}
	anchor := time.Date(1600, 1, 1, 0, 0, 0, 0, time.UTC)
	after := anchor.AddDate(400, 0, 0)
	if schedule.ViolatesMinIntervalAfter(10, after, anchor, time.UTC, 0) {
		t.Fatal("last supported hourly count rejected")
	}
	count++
	if !schedule.ViolatesMinIntervalAfter(10, after, anchor, time.UTC, 0) {
		t.Fatal("overlong constructed schedule accepted")
	}
	for _, freq := range []RRuleFreq{RRuleFreqHourly, RRuleFreqDaily, RRuleFreqWeekly, RRuleFreqMonthly} {
		rule := RRuleSchedule{Freq: freq, Interval: 1}
		next, err := rule.Next(after, anchor, time.UTC)
		want := map[RRuleFreq]time.Time{
			RRuleFreqHourly: after.Add(time.Hour), RRuleFreqDaily: after.AddDate(0, 0, 1),
			RRuleFreqWeekly: after.AddDate(0, 0, 7), RRuleFreqMonthly: after.AddDate(0, 1, 0),
		}[freq]
		if err != nil || !next.Equal(want) {
			t.Errorf("%s Next = %v, %v want %v", freq, next, err, want)
		}
		result, err := rule.AdvanceThrough(after, want, anchor, time.UTC, 0)
		if err != nil || result.Consumed != 2 || !result.NextRunAt.After(want) {
			t.Errorf("%s AdvanceThrough = %+v, %v", freq, result, err)
		}
	}
}
