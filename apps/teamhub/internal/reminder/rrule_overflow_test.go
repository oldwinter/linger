package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestRRuleCreateRejectsOversizedSpan(t *testing.T) {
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
				case <-time.After(100 * time.Millisecond):
					t.Fatal("Create exceeded 100ms")
				}
			})
		}
	}
}

func TestRRuleSpanBoundaryAndOldAnchor(t *testing.T) {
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
