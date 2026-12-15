package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestParseRRuleValidAndCanonical(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "hourly interval",
			raw:  "RRULE:freq=hourly;interval=2;byminute=15,45",
			want: "FREQ=HOURLY;INTERVAL=2;BYMINUTE=15,45",
		},
		{
			name: "daily with hours and count",
			raw:  "FREQ=DAILY;BYHOUR=9,17;BYMINUTE=30,0;COUNT=5",
			want: "FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0,30;COUNT=5",
		},
		{
			name: "weekly with wkst and until",
			raw:  "FREQ=WEEKLY;INTERVAL=2;BYDAY=FR,MO,WE;BYHOUR=10;BYMINUTE=0;UNTIL=2027-01-01T00:00:00Z;WKST=SU",
			want: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;BYHOUR=10;BYMINUTE=0;UNTIL=20270101T000000Z;WKST=SU",
		},
		{
			name: "monthly first monday and last friday",
			raw:  "FREQ=MONTHLY;BYDAY=-1FR,+1MO;BYHOUR=9;BYMINUTE=0",
			want: "FREQ=MONTHLY;BYDAY=-1FR,1MO;BYHOUR=9;BYMINUTE=0",
		},
		{
			name: "monthly last day",
			raw:  "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=18;BYMINUTE=0",
			want: "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=18;BYMINUTE=0",
		},
		{
			name: "date-only until",
			raw:  "FREQ=DAILY;BYHOUR=8;BYMINUTE=0;UNTIL=20261231",
			want: "FREQ=DAILY;BYHOUR=8;BYMINUTE=0;UNTIL=20261231",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			parsed, err := ParseRRule(tc.raw)
			if err != nil {
				t.Fatalf("ParseRRule(%q) unexpected error: %v", tc.raw, err)
			}
			if parsed.Canonical() != tc.want {
				t.Fatalf("Canonical() = %q, want %q", parsed.Canonical(), tc.want)
			}
		})
	}
}

func TestParseRRuleRejectsInvalid(t *testing.T) {
	invalid := []string{
		"",
		"INTERVAL=2",
		"FREQ=MINUTELY;INTERVAL=10",
		"FREQ=SECONDLY;INTERVAL=60",
		"FREQ=YEARLY;INTERVAL=1",
		"FREQ=DAILY;COUNT=2;UNTIL=20261231T000000Z",
		"FREQ=WEEKLY;BYDAY=1MO",
		"FREQ=DAILY;BYDAY=-1FR",
		"FREQ=MONTHLY;BYDAY=0MO",
		"FREQ=MONTHLY;BYDAY=6MO",
		"FREQ=MONTHLY;BYMONTHDAY=0",
		"FREQ=MONTHLY;BYMONTHDAY=32",
		"FREQ=DAILY;BYHOUR=24",
		"FREQ=DAILY;BYMINUTE=60",
		"FREQ=DAILY;INTERVAL=0",
		"FREQ=DAILY;COUNT=0",
		"FREQ=DAILY;FREQ=WEEKLY",
		"FREQ=DAILY;UNKNOWN=1",
		"FREQ=DAILY;;BYHOUR=9",
		"FREQ=DAILY;BYHOUR=9;",
		"FREQ=MONTHLY;BYMONTHDAY=1;BYDAY=2MO",
		"FREQ=DAILY;UNTIL=not-a-date",
		"FREQ=DAILY;WKST=XX",
		"FREQ=DAILY\nBYHOUR=9",
	}

	for _, raw := range invalid {
		if _, err := ParseRRule(raw); !errors.Is(err, ErrRRuleInvalid) {
			t.Fatalf("ParseRRule(%q) = %v, want ErrRRuleInvalid", raw, err)
		}
	}
}

func TestRRuleMinIntervalGuard(t *testing.T) {
	rejected := []string{
		"FREQ=HOURLY;BYMINUTE=0,5",
		"FREQ=HOURLY;BYMINUTE=0,9",
		"FREQ=HOURLY;BYMINUTE=0,55",
		"FREQ=DAILY;BYHOUR=23,0;BYMINUTE=55,0",
		"FREQ=WEEKLY;BYDAY=MO,TU;BYHOUR=23,0;BYMINUTE=55,0",
		"FREQ=MONTHLY;BYMONTHDAY=-1,1;BYHOUR=23,0;BYMINUTE=55,0",
	}
	for _, expr := range rejected {
		_, err := validateCadence(Cadence{Kind: "rrule", Timezone: "UTC", RRule: expr})
		if !errors.Is(err, ErrRRuleInvalid) {
			t.Fatalf("validateCadence(%q) = %v, want ErrRRuleInvalid (<10m guard)", expr, err)
		}
	}

	allowed := []string{
		"FREQ=HOURLY;BYMINUTE=0,10,20,30,40,50",
		"FREQ=HOURLY;INTERVAL=2;BYMINUTE=0,55",
		"FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0,55",
		"FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=23,0;BYMINUTE=55,0",
		"FREQ=HOURLY;BYMINUTE=0,5;COUNT=1",
	}
	for _, expr := range allowed {
		if _, err := validateCadence(Cadence{Kind: "rrule", Timezone: "UTC", RRule: expr}); err != nil {
			t.Fatalf("validateCadence(%q) unexpected error: %v", expr, err)
		}
	}
}

func TestRRuleMonthlyOrdinalsFirstMondayAndLastFriday(t *testing.T) {
	parsed, err := ParseRRule("FREQ=MONTHLY;BYDAY=1MO,-1FR;BYHOUR=9;BYMINUTE=0")
	if err != nil {
		t.Fatalf("ParseRRule failed: %v", err)
	}
	dtstart := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
	after := dtstart
	want := []string{
		"2026-01-05T09:00:00Z", // 1st Monday of Jan 2026
		"2026-01-30T09:00:00Z", // Last Friday of Jan 2026
		"2026-02-02T09:00:00Z", // 1st Monday of Feb 2026
		"2026-02-27T09:00:00Z", // Last Friday of Feb 2026
		"2026-03-02T09:00:00Z", // 1st Monday of Mar 2026
		"2026-03-27T09:00:00Z", // Last Friday of Mar 2026
	}
	for i, expected := range want {
		got, err := parsed.Next(after, dtstart, time.UTC)
		if err != nil {
			t.Fatalf("step %d: Next(%s) failed: %v", i, after.Format(time.RFC3339), err)
		}
		if got.Format(time.RFC3339) != expected {
			t.Fatalf("step %d: Next = %s, want %s", i, got.Format(time.RFC3339), expected)
		}
		after = got
	}
}

func TestRRuleMonthlyNegativeMonthDayAndLeapYear(t *testing.T) {
	parsed, err := ParseRRule("FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=12;BYMINUTE=0")
	if err != nil {
		t.Fatalf("ParseRRule failed: %v", err)
	}
	dtstart := time.Date(2024, time.January, 1, 0, 0, 0, 0, time.UTC)
	after := dtstart
	want := []string{
		"2024-01-31T12:00:00Z",
		"2024-02-29T12:00:00Z", // Leap year
		"2024-03-31T12:00:00Z",
		"2024-04-30T12:00:00Z",
	}
	for i, expected := range want {
		got, err := parsed.Next(after, dtstart, time.UTC)
		if err != nil {
			t.Fatalf("step %d: Next failed: %v", i, err)
		}
		if got.Format(time.RFC3339) != expected {
			t.Fatalf("step %d: Next = %s, want %s", i, got.Format(time.RFC3339), expected)
		}
		after = got
	}
}

func TestRRuleDSTTransitions(t *testing.T) {
	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	santiago, err := time.LoadLocation("America/Santiago")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("New York spring-forward gap skips nonexistent wall-clock time", func(t *testing.T) {
		parsed, err := ParseRRule("FREQ=DAILY;BYHOUR=2;BYMINUTE=30")
		if err != nil {
			t.Fatal(err)
		}
		dtstart := time.Date(2026, time.March, 7, 7, 30, 0, 0, time.UTC)
		got1, err := parsed.Next(dtstart, dtstart, ny)
		if err != nil {
			t.Fatal(err)
		}
		// 2026-03-08 02:30 does not exist in America/New_York (spring forward 02:00 -> 03:00),
		// so the nonexistent local slot is explicitly skipped to March 9 02:30 EDT (06:30Z).
		if got1.Format(time.RFC3339) != "2026-03-09T06:30:00Z" {
			t.Fatalf("occurrence after spring-forward gap = %s, want 2026-03-09T06:30:00Z", got1.Format(time.RFC3339))
		}
		got2, err := parsed.Next(got1, dtstart, ny)
		if err != nil {
			t.Fatal(err)
		}
		if got2.Format(time.RFC3339) != "2026-03-10T06:30:00Z" {
			t.Fatalf("following day = %s, want 2026-03-10T06:30:00Z", got2.Format(time.RFC3339))
		}
	})

	t.Run("New York fall-back repeated hour fires once without looping", func(t *testing.T) {
		parsed, err := ParseRRule("FREQ=DAILY;BYHOUR=1;BYMINUTE=30")
		if err != nil {
			t.Fatal(err)
		}
		dtstart := time.Date(2026, time.October, 31, 5, 30, 0, 0, time.UTC)
		got1, err := parsed.Next(dtstart, dtstart, ny)
		if err != nil {
			t.Fatal(err)
		}
		if got1.Format(time.RFC3339) != "2026-11-01T05:30:00Z" {
			t.Fatalf("fall-back day = %s, want 2026-11-01T05:30:00Z", got1.Format(time.RFC3339))
		}
		got2, err := parsed.Next(got1, dtstart, ny)
		if err != nil {
			t.Fatal(err)
		}
		if got2.Format(time.RFC3339) != "2026-11-02T06:30:00Z" {
			t.Fatalf("day after fall-back = %s, want 2026-11-02T06:30:00Z", got2.Format(time.RFC3339))
		}
	})

	t.Run("Santiago midnight DST gap skips nonexistent 00:30 local slot", func(t *testing.T) {
		parsed, err := ParseRRule("FREQ=DAILY;BYHOUR=0;BYMINUTE=30")
		if err != nil {
			t.Fatal(err)
		}
		dtstart := time.Date(2026, time.September, 5, 4, 30, 0, 0, time.UTC)
		got1, err := parsed.Next(dtstart, dtstart, santiago)
		if err != nil {
			t.Fatal(err)
		}
		// On 2026-09-06 clocks spring forward from 00:00 CLT to 01:00 CLST, so 00:30 does not exist.
		if got1.Format(time.RFC3339) != "2026-09-07T03:30:00Z" {
			t.Fatalf("occurrence after midnight gap = %s, want 2026-09-07T03:30:00Z", got1.Format(time.RFC3339))
		}
		got2, err := parsed.Next(got1, dtstart, santiago)
		if err != nil {
			t.Fatal(err)
		}
		if got2.Format(time.RFC3339) != "2026-09-08T03:30:00Z" {
			t.Fatalf("following day = %s, want 2026-09-08T03:30:00Z", got2.Format(time.RFC3339))
		}
	})

	t.Run("Hourly across fall-back does not skip or repeat", func(t *testing.T) {
		parsed, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=30")
		if err != nil {
			t.Fatal(err)
		}
		dtstart := time.Date(2026, time.November, 1, 4, 30, 0, 0, time.UTC)
		want := []string{
			"2026-11-01T05:30:00Z",
			"2026-11-01T06:30:00Z",
			"2026-11-01T07:30:00Z",
		}
		after := dtstart
		for _, expected := range want {
			got, err := parsed.Next(after, dtstart, ny)
			if err != nil {
				t.Fatal(err)
			}
			if got.Format(time.RFC3339) != expected {
				t.Fatalf("Next = %s, want %s", got.Format(time.RFC3339), expected)
			}
			after = got
		}
	})
}

func TestRRuleUntilAndCountExhaustion(t *testing.T) {
	dtstart := time.Date(2026, time.May, 1, 8, 0, 0, 0, time.UTC)
	parsed, err := ParseRRule("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20260502T120000Z")
	if err != nil {
		t.Fatal(err)
	}
	first, err := parsed.Next(dtstart, dtstart, time.UTC)
	if err != nil || first.Format(time.RFC3339) != "2026-05-01T09:00:00Z" {
		t.Fatalf("first = %s, err = %v", first, err)
	}
	second, err := parsed.Next(first, dtstart, time.UTC)
	if err != nil || second.Format(time.RFC3339) != "2026-05-02T09:00:00Z" {
		t.Fatalf("second = %s, err = %v", second, err)
	}
	if _, err := parsed.Next(second, dtstart, time.UTC); !errors.Is(err, ErrRRuleExhausted) {
		t.Fatalf("third = %v, want ErrRRuleExhausted", err)
	}

	// Count exhaustion through nextRunAt.
	cadence := Cadence{
		Kind:           "rrule",
		Timezone:       "UTC",
		RRule:          "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=2",
		RRuleDTStart:   &dtstart,
		RRuleFireCount: 2,
	}
	if _, err := nextRunAt(cadence, second); !errors.Is(err, ErrRRuleExhausted) {
		t.Fatalf("nextRunAt with exhausted COUNT = %v, want ErrRRuleExhausted", err)
	}
}

func TestRRuleMutualExclusionWithOtherScheduleFields(t *testing.T) {
	min10 := 10
	runAt := time.Now().UTC().Add(time.Hour)
	cases := []Schedule{
		{Kind: "rrule", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", Time: "09:00"},
		{Kind: "rrule", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", Weekdays: []string{"monday"}},
		{Kind: "rrule", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", IntervalMinutes: &min10},
		{Kind: "rrule", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", RunAt: &runAt},
		{Kind: "rrule", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", CronExpression: "0 9 * * *"},
		{Kind: "rrule", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", WaitEventSource: "github"},
		{Kind: "rrule", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", EventRules: []EventRule{{Source: "github", Event: "pr_opened"}}},
		{Kind: "cron", CronExpression: "0 9 * * *", RRule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0"},
	}
	for i, sched := range cases {
		if _, err := ParseSchedule(sched); !errors.Is(err, ErrInvalid) {
			t.Fatalf("case %d: ParseSchedule(%+v) = %v, want ErrInvalid", i, sched, err)
		}
	}
}

func TestRRuleDSTMinIntervalParityAndHalfHourTimezone(t *testing.T) {
	t.Parallel()

	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	kolkata, err := time.LoadLocation("Asia/Kolkata")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("rejects 5-minute real gap across New York spring-forward DST jump", func(t *testing.T) {
		parsed, err := ParseRRule("FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55")
		if err != nil {
			t.Fatalf("ParseRRule unexpectedly failed: %v", err)
		}
		dtstart := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
		if !parsed.ViolatesMinInterval(10, dtstart, ny) {
			t.Fatal("expected FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55 in America/New_York to violate 10m min interval (01:55 EST -> 03:00 EDT is 5m)")
		}
		if parsed.ViolatesMinInterval(10, dtstart, time.UTC) {
			t.Fatal("same rule in UTC has >=55m spacing and must be allowed")
		}
		if _, err := ParseSchedule(Schedule{
			Kind:     "rrule",
			RRule:    "FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55",
			Timezone: "America/New_York",
		}); !errors.Is(err, ErrRRuleInvalid) {
			t.Fatalf("ParseSchedule in America/New_York = %v, want ErrRRuleInvalid", err)
		}
	})

	t.Run("accepts odd-hour HOURLY INTERVAL=2 with real DTSTART instead of synthetic midnight", func(t *testing.T) {
		parsed, err := ParseRRule("FREQ=HOURLY;INTERVAL=2;BYHOUR=1")
		if err != nil {
			t.Fatalf("ParseRRule(odd-hour interval=2) failed: %v", err)
		}
		anchor := parsed.DefaultDTStart(time.Date(2026, time.May, 1, 0, 15, 0, 0, time.UTC), time.UTC)
		next, err := parsed.Next(anchor.Add(-time.Minute), anchor, time.UTC)
		if err != nil {
			t.Fatalf("Next with DefaultDTStart failed: %v", err)
		}
		if next.Hour() != 1 {
			t.Fatalf("next = %s, want hour 01", next.Format(time.RFC3339))
		}
		if _, err := ParseSchedule(Schedule{
			Kind:     "rrule",
			RRule:    "FREQ=HOURLY;INTERVAL=2;BYHOUR=1;BYMINUTE=0",
			Timezone: "UTC",
		}); err != nil {
			t.Fatalf("ParseSchedule odd-hour interval=2 failed: %v", err)
		}
	})

	t.Run("Asia/Kolkata +05:30 hourly BYMINUTE=0 aligns to local :00 not :30", func(t *testing.T) {
		parsed, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0")
		if err != nil {
			t.Fatal(err)
		}
		dtstart := time.Date(2026, time.May, 1, 9, 0, 0, 0, kolkata).UTC()
		got, err := parsed.Next(dtstart, dtstart, kolkata)
		if err != nil {
			t.Fatal(err)
		}
		localGot := got.In(kolkata)
		if localGot.Hour() != 10 || localGot.Minute() != 0 {
			t.Fatalf("Asia/Kolkata hourly next = %s (UTC %s), want 10:00 IST", localGot.Format(time.RFC3339), got.Format(time.RFC3339))
		}
	})
}

func TestRRuleAdvanceThroughMultipleMissedWindowsCountsAccurately(t *testing.T) {
	t.Parallel()

	dtstart := time.Date(2026, time.June, 1, 8, 0, 0, 0, time.UTC)
	parsed, err := ParseRRule("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=2")
	if err != nil {
		t.Fatal(err)
	}
	// Two windows exist: June 1 09:00Z (dueAt) and June 2 09:00Z.
	// If the scheduler was down until June 5 12:00Z with 0 prior fires, both windows are consumed.
	firstDue := time.Date(2026, time.June, 1, 9, 0, 0, 0, time.UTC)
	adv, err := parsed.AdvanceThrough(firstDue, time.Date(2026, time.June, 5, 12, 0, 0, 0, time.UTC), dtstart, time.UTC, 0)
	if err != nil {
		t.Fatalf("AdvanceThrough error: %v", err)
	}
	if adv.Consumed != 2 || !adv.Exhausted || !adv.ExhaustedByCount || !adv.NextRunAt.IsZero() {
		t.Fatalf("COUNT=2 across 5 days: %+v, want Consumed=2 Exhausted=true ExhaustedByCount=true NextRunAt=zero", adv)
	}

	parsed5, err := ParseRRule("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=5")
	if err != nil {
		t.Fatal(err)
	}
	// After 1st fire (June 1 09:00Z), dueAt is June 2 09:00Z; offline until June 3 12:00Z consumes June 2 & June 3 (2 missed windows).
	secondDue := time.Date(2026, time.June, 2, 9, 0, 0, 0, time.UTC)
	adv5, err := parsed5.AdvanceThrough(secondDue, time.Date(2026, time.June, 3, 12, 0, 0, 0, time.UTC), dtstart, time.UTC, 1)
	if err != nil {
		t.Fatalf("AdvanceThrough(COUNT=5) error: %v", err)
	}
	if adv5.Consumed != 2 || adv5.Exhausted || adv5.NextRunAt.Format(time.RFC3339) != "2026-06-04T09:00:00Z" {
		t.Fatalf("COUNT=5 across 2 missed days: %+v, want Consumed=2 Exhausted=false NextRunAt=2026-06-04T09:00:00Z", adv5)
	}
}
