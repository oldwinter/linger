package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestParseRRuleValidAndCanonical(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func TestRRuleRound2Regressions(t *testing.T) {
	t.Parallel()

	t.Run("R2-P2-2 AdvanceThrough counts multiple skipped windows for UNTIL and unbounded RRULEs", func(t *testing.T) {
		dtstart := time.Date(2026, time.June, 1, 9, 0, 0, 0, time.UTC)

		// Unbounded hourly rule: dueAt=09:00, now=12:30 -> skipped 10:00, 11:00, 12:00 (4 consumed total, next=13:00).
		unbounded, err := ParseRRule("FREQ=HOURLY;BYMINUTE=0")
		if err != nil {
			t.Fatal(err)
		}
		adv, err := unbounded.AdvanceThrough(dtstart, time.Date(2026, time.June, 1, 12, 30, 0, 0, time.UTC), dtstart, time.UTC, 0)
		if err != nil {
			t.Fatal(err)
		}
		if adv.Consumed != 4 || adv.Exhausted || adv.NextRunAt.Format(time.RFC3339) != "2026-06-01T13:00:00Z" {
			t.Fatalf("unbounded multi-skip = %+v, want Consumed=4 Exhausted=false Next=13:00Z", adv)
		}

		// UNTIL rule with 3 occurrences (09:00, 10:00, 11:00) and now=15:00 -> Consumed=3, Exhausted=true.
		untilRule, err := ParseRRule("FREQ=HOURLY;BYMINUTE=0;UNTIL=20260601T110000Z")
		if err != nil {
			t.Fatal(err)
		}
		advUntil, err := untilRule.AdvanceThrough(dtstart, time.Date(2026, time.June, 1, 15, 0, 0, 0, time.UTC), dtstart, time.UTC, 0)
		if err != nil {
			t.Fatal(err)
		}
		if advUntil.Consumed != 3 || !advUntil.Exhausted || advUntil.ExhaustedByCount {
			t.Fatalf("UNTIL multi-skip = %+v, want Consumed=3 Exhausted=true ExhaustedByCount=false", advUntil)
		}
	})

	t.Run("R2-P2-4 ViolatesMinInterval honors COUNT and UNTIL lifetime bounds across NY DST", func(t *testing.T) {
		ny, err := time.LoadLocation("America/New_York")
		if err != nil {
			t.Fatal(err)
		}
		janMidnightNY := time.Date(2026, time.January, 1, 0, 0, 0, 0, ny).UTC()

		// Finite COUNT=2 finishes on Jan 1 (01:00 EST and 01:55 EST, 55m apart) well before March DST jump.
		finiteCount, err := ParseRRule("FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55;COUNT=2")
		if err != nil {
			t.Fatal(err)
		}
		if finiteCount.ViolatesMinInterval(10, janMidnightNY, ny) {
			t.Fatal("R2-P2-4 VIOLATION: COUNT=2 starting Jan 1 NY has 55m spacing and must NOT be rejected for March DST")
		}
		if _, err := validateCadence(Cadence{
			Kind:         "rrule",
			RRule:        "FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55;COUNT=2",
			RRuleDTStart: &janMidnightNY,
			Timezone:     "America/New_York",
		}); err != nil {
			t.Fatalf("validateCadence(COUNT=2 Jan 1 NY) = %v, want nil", err)
		}
		if _, err := ParseSchedule(Schedule{
			Kind:     "rrule",
			RRule:    "FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55;UNTIL=20260201T000000Z",
			Timezone: "America/New_York",
		}); err != nil {
			t.Fatalf("ParseSchedule(UNTIL before DST) = %v, want nil", err)
		}

		// Finite COUNT=300 reaches March 8 spring-forward (01:55 EST -> 03:00 EDT = 5m < 10m) and MUST be rejected.
		spanningCount, err := ParseRRule("FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55;COUNT=300")
		if err != nil {
			t.Fatal(err)
		}
		if !spanningCount.ViolatesMinInterval(10, janMidnightNY, ny) {
			t.Fatal("expected COUNT=300 spanning NY spring-forward day to be rejected")
		}

		// Finite UNTIL ending Feb 1 before DST jump MUST pass; UNTIL ending Mar 15 MUST be rejected.
		untilBeforeDST, err := ParseRRule("FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55;UNTIL=20260201T000000Z")
		if err != nil {
			t.Fatal(err)
		}
		if untilBeforeDST.ViolatesMinInterval(10, janMidnightNY, ny) {
			t.Fatal("UNTIL ending before DST jump must NOT be rejected")
		}
		untilAcrossDST, err := ParseRRule("FREQ=DAILY;BYHOUR=1,3;BYMINUTE=0,55;UNTIL=20260315T000000Z")
		if err != nil {
			t.Fatal(err)
		}
		if !untilAcrossDST.ViolatesMinInterval(10, janMidnightNY, ny) {
			t.Fatal("UNTIL spanning NY spring-forward day MUST be rejected")
		}
	})

	t.Run("R2-P2-5 Australia/Lord_Howe 30-minute spring DST jump keeps BYMINUTE=0 at :00 and skips nonexistent 02:00", func(t *testing.T) {
		lordHowe, err := time.LoadLocation("Australia/Lord_Howe")
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0")
		if err != nil {
			t.Fatal(err)
		}
		// 2026-10-04 02:00 +10:30 springs forward 30m to 02:30 +11:00 in Australia/Lord_Howe.
		dtstart := time.Date(2026, time.October, 4, 1, 0, 0, 0, lordHowe).UTC()
		got1, err := parsed.Next(dtstart, dtstart, lordHowe)
		if err != nil {
			t.Fatalf("first next across Lord_Howe DST: %v", err)
		}
		local1 := got1.In(lordHowe)
		if local1.Hour() != 3 || local1.Minute() != 0 {
			t.Fatalf("R2-P2-5 VIOLATION: Lord_Howe spring jump landed at %s (UTC %s), want 03:00+11:00", local1.Format(time.RFC3339), got1.Format(time.RFC3339))
		}
		got2, err := parsed.Next(got1, dtstart, lordHowe)
		if err != nil {
			t.Fatalf("second next across Lord_Howe DST: %v", err)
		}
		local2 := got2.In(lordHowe)
		if local2.Hour() != 4 || local2.Minute() != 0 {
			t.Fatalf("R2-P2-5 VIOLATION: subsequent Lord_Howe hour landed at %s, want 04:00+11:00", local2.Format(time.RFC3339))
		}

		// Also verify BYMINUTE=30 hits 02:30+11:00 cleanly without skipping existing 02:30.
		halfHourRule, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=30")
		if err != nil {
			t.Fatal(err)
		}
		dtstart30 := time.Date(2026, time.October, 4, 1, 30, 0, 0, lordHowe).UTC()
		got30, err := halfHourRule.Next(dtstart30, dtstart30, lordHowe)
		if err != nil {
			t.Fatalf("BYMINUTE=30 across Lord_Howe DST: %v", err)
		}
		local30 := got30.In(lordHowe)
		if local30.Hour() != 2 || local30.Minute() != 30 {
			t.Fatalf("Lord_Howe BYMINUTE=30 landed at %s, want 02:30+11:00", local30.Format(time.RFC3339))
		}
	})

	t.Run("R3-P2-3 AdvanceThrough counts exact 100801 occurrences across 700 UTC days every 10 minutes without truncating", func(t *testing.T) {
		infiniteRule, err := ParseRRule("FREQ=HOURLY;BYMINUTE=0,10,20,30,40,50")
		if err != nil {
			t.Fatal(err)
		}
		dtstart := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
		now := dtstart.Add(700 * 24 * time.Hour)

		res, err := infiniteRule.AdvanceThrough(dtstart, now, dtstart, time.UTC, 0)
		if err != nil {
			t.Fatalf("AdvanceThrough infinite 700d: %v", err)
		}
		if res.Exhausted || res.Consumed != 100801 {
			t.Fatalf("R3-P2-3 VIOLATION: infinite 700d Consumed=%d Exhausted=%v, want Consumed=100801 Exhausted=false", res.Consumed, res.Exhausted)
		}
		wantNext := now.Add(10 * time.Minute)
		if !res.NextRunAt.Equal(wantNext) {
			t.Fatalf("infinite 700d NextRunAt=%s, want %s", res.NextRunAt.Format(time.RFC3339), wantNext.Format(time.RFC3339))
		}

		// UNTIL after now must also count exact 100,801 occurrences without truncating at 100,000.
		untilAfterRule, err := ParseRRule("FREQ=HOURLY;BYMINUTE=0,10,20,30,40,50;UNTIL=20280101T000000Z")
		if err != nil {
			t.Fatal(err)
		}
		untilRes, err := untilAfterRule.AdvanceThrough(dtstart, now, dtstart, time.UTC, 0)
		if err != nil {
			t.Fatalf("AdvanceThrough UNTIL 700d: %v", err)
		}
		if untilRes.Exhausted || untilRes.Consumed != 100801 || !untilRes.NextRunAt.Equal(wantNext) {
			t.Fatalf("R3-P2-3 VIOLATION: UNTIL 700d got %+v, want Consumed=100801 NextRunAt=%s", untilRes, wantNext.Format(time.RFC3339))
		}

		// UNTIL terminating at day 700 00:00Z with now later must report Exhausted=true and exact Consumed=100801.
		untilExactRule, err := ParseRRule("FREQ=HOURLY;BYMINUTE=0,10,20,30,40,50;UNTIL=20271202T000000Z")
		if err != nil {
			t.Fatal(err)
		}
		exactRes, err := untilExactRule.AdvanceThrough(dtstart, now.Add(24*time.Hour), dtstart, time.UTC, 0)
		if err != nil {
			t.Fatalf("AdvanceThrough UNTIL exhausted 700d: %v", err)
		}
		if !exactRes.Exhausted || exactRes.Consumed != 100801 {
			t.Fatalf("R3-P2-3 VIOLATION: UNTIL exhausted got %+v, want Exhausted=true Consumed=100801", exactRes)
		}
	})

	t.Run("R3-P2-4 COUNT=5001 stops at exact lifetime end and 00:02 HOURLY BYMINUTE=0,5 COUNT=2 validates after anchor resolution", func(t *testing.T) {
		ny, err := time.LoadLocation("America/New_York")
		if err != nil {
			t.Fatal(err)
		}
		// Wall-clock odd hours with BYMINUTE=0,15,30,45,55 fire 60 times/day (gaps 15,15,15,10,65m).
		// On NY spring-forward day, 01:55 EST -> 03:00 EDT is only 5m (<10m).
		// Starting 2026-03-09 (after March 8 spring-forward), 5001 fires finish around May 31, 2026
		// — completely before March 2027 spring-forward — so COUNT=5001 MUST be accepted!
		count5001Rule := "FREQ=HOURLY;BYHOUR=1,3,5,7,9,11,13,15,17,19,21,23;BYMINUTE=0,15,30,45,55;COUNT=5001"
		count5001, err := ParseRRule(count5001Rule)
		if err != nil {
			t.Fatal(err)
		}
		afterSpring2026 := time.Date(2026, time.March, 9, 1, 0, 0, 0, ny).UTC()
		if count5001.ViolatesMinInterval(10, afterSpring2026, ny) {
			t.Fatal("R3-P2-4 VIOLATION: COUNT=5001 ending before next DST spring-forward must NOT be rejected")
		}
		if _, err := validateCadence(Cadence{
			Kind:         "rrule",
			Timezone:     "America/New_York",
			RRule:        count5001Rule,
			RRuleDTStart: &afterSpring2026,
		}); err != nil {
			t.Fatalf("R3-P2-4 VIOLATION: validateCadence(COUNT=5001 outside DST) = %v, want nil", err)
		}

		// Starting 2026-03-01 crosses March 8, 2026 spring-forward (01:55 EST -> 03:00 EDT = 5m) and MUST be rejected.
		beforeSpring2026 := time.Date(2026, time.March, 1, 1, 0, 0, 0, ny).UTC()
		if !count5001.ViolatesMinInterval(10, beforeSpring2026, ny) {
			t.Fatal("COUNT=5001 spanning March 2026 NY spring-forward MUST be rejected")
		}

		// FREQ=HOURLY;BYMINUTE=0,5;COUNT=2 MUST NOT be prematurely rejected by ParseSchedule
		// before the real clock anchor is resolved.
		parsedSched, err := ParseSchedule(Schedule{
			Kind:     "rrule",
			Timezone: "UTC",
			RRule:    "FREQ=HOURLY;BYMINUTE=0,5;COUNT=2",
		})
		if err != nil {
			t.Fatalf("R3-P2-4 VIOLATION: ParseSchedule(HOURLY;BYMINUTE=0,5;COUNT=2) = %v, want nil before dtstart resolution", err)
		}
		// Anchored at 00:02 UTC: actual fires are 00:05 and 01:00 (55m apart >= 10m) -> MUST pass!
		anchor0002 := time.Date(2026, time.May, 1, 0, 2, 0, 0, time.UTC)
		parsedSched.RRuleDTStart = &anchor0002
		if _, err := validateCadence(parsedSched); err != nil {
			t.Fatalf("R3-P2-4 VIOLATION: 00:02 anchored HOURLY;BYMINUTE=0,5;COUNT=2 rejected: %v", err)
		}
		// Anchored at 00:00 UTC: actual fires are 00:00 and 00:05 (5m apart < 10m) -> MUST be rejected!
		anchor0000 := time.Date(2026, time.May, 1, 0, 0, 0, 0, time.UTC)
		parsedSched.RRuleDTStart = &anchor0000
		if _, err := validateCadence(parsedSched); !errors.Is(err, ErrRRuleInvalid) {
			t.Fatalf("00:00 anchored HOURLY;BYMINUTE=0,5;COUNT=2 err=%v, want ErrRRuleInvalid", err)
		}
	})
}

func TestRRuleRound4Regressions(t *testing.T) {
	t.Parallel()

	t.Run("R4-P2-1 Australia/Lord_Howe 2026-04-05 half-hour fallback triggers and counts 01:00 strictly once", func(t *testing.T) {
		lordHowe, err := time.LoadLocation("Australia/Lord_Howe")
		if err != nil {
			t.Fatal(err)
		}
		hourlyTop, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0")
		if err != nil {
			t.Fatal(err)
		}
		// 2026-04-05 02:00+11:00 falls back 30 minutes to 01:30+10:30 at 2026-04-04T15:00:00Z.
		// 01:00 only occurs once (at 14:00Z = 01:00+11:00), followed by 02:00+10:30 (15:30Z).
		dtstart := time.Date(2026, time.April, 5, 0, 0, 0, 0, lordHowe).UTC() // 2026-04-04T13:00:00Z
		want := []string{
			"2026-04-04T14:00:00Z", // 01:00+11:00
			"2026-04-04T15:30:00Z", // 02:00+10:30
			"2026-04-04T16:30:00Z", // 03:00+10:30
			"2026-04-04T17:30:00Z", // 04:00+10:30
		}
		cur := dtstart
		for i, expected := range want {
			got, err := hourlyTop.Next(cur, dtstart, lordHowe)
			if err != nil {
				t.Fatalf("step %d Next failed: %v", i, err)
			}
			if got.Format(time.RFC3339) != expected {
				t.Fatalf("R4-P2-1 step %d Next = %s (%s), want %s", i, got.Format(time.RFC3339), got.In(lordHowe).Format(time.RFC3339), expected)
			}
			cur = got
		}

		// AdvanceThrough across 00:00+11:00 .. 03:00+10:30 must consume exactly 4 (not 5!).
		adv, err := hourlyTop.AdvanceThrough(dtstart, time.Date(2026, time.April, 4, 16, 30, 0, 0, time.UTC), dtstart, lordHowe, 0)
		if err != nil {
			t.Fatalf("AdvanceThrough across Lord_Howe fallback: %v", err)
		}
		if adv.Consumed != 4 || adv.Exhausted || adv.NextRunAt.Format(time.RFC3339) != "2026-04-04T17:30:00Z" {
			t.Fatalf("R4-P2-1 VIOLATION: short span AdvanceThrough = %+v, want Consumed=4 NextRunAt=2026-04-04T17:30:00Z", adv)
		}

		// COUNT=4 across 00:00..02:00+10:30 must consume 3 (not exhaust at 4!) and schedule 03:00+10:30.
		hourlyCount4, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0;COUNT=4")
		if err != nil {
			t.Fatal(err)
		}
		advC4, err := hourlyCount4.AdvanceThrough(dtstart, time.Date(2026, time.April, 4, 15, 30, 0, 0, time.UTC), dtstart, lordHowe, 0)
		if err != nil {
			t.Fatalf("AdvanceThrough COUNT=4 across Lord_Howe fallback: %v", err)
		}
		if advC4.Consumed != 3 || advC4.Exhausted || advC4.NextRunAt.Format(time.RFC3339) != "2026-04-04T16:30:00Z" {
			t.Fatalf("R4-P2-1 VIOLATION: COUNT=4 AdvanceThrough = %+v, want Consumed=3 Exhausted=false NextRunAt=2026-04-04T16:30:00Z", advC4)
		}

		// Large multi-day skip across 2026-04-03 .. 2026-04-08 must match exact step-by-step Next count.
		spanStart := time.Date(2026, time.April, 3, 0, 0, 0, 0, lordHowe).UTC()
		spanEnd := time.Date(2026, time.April, 8, 0, 0, 0, 0, lordHowe).UTC()
		stepped := 1
		prev := spanStart
		for {
			nxt, nerr := hourlyTop.Next(prev, spanStart, lordHowe)
			if nerr != nil {
				t.Fatal(nerr)
			}
			if !nxt.After(prev) {
				t.Fatalf("non-monotonic Next: prev=%s nxt=%s", prev, nxt)
			}
			if nxt.After(spanEnd) {
				break
			}
			stepped++
			prev = nxt
		}
		advBig, err := hourlyTop.AdvanceThrough(spanStart, spanEnd, spanStart, lordHowe, 0)
		if err != nil {
			t.Fatalf("AdvanceThrough large span across Lord_Howe fallback: %v", err)
		}
		if advBig.Consumed != stepped || !advBig.NextRunAt.Equal(prev.Add(time.Hour)) {
			t.Fatalf("R4-P2-1 VIOLATION: large span Consumed=%d Next=%s, want Consumed=%d Next=%s",
				advBig.Consumed, advBig.NextRunAt.Format(time.RFC3339), stepped, prev.Add(time.Hour).Format(time.RFC3339))
		}

		// ViolatesMinInterval must NOT falsely reject hourly :00 across Lord_Howe fallback.
		hourlyCount50, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0;COUNT=50")
		if err != nil {
			t.Fatal(err)
		}
		if hourlyCount50.ViolatesMinInterval(10, spanStart, lordHowe) {
			t.Fatal("R4-P2-1 VIOLATION: FREQ=HOURLY;BYMINUTE=0;COUNT=50 across Lord_Howe fallback falsely violated 10m min interval")
		}

		// Also verify BYMINUTE=0,30,45 stays strictly monotonic across 01:30+11 -> 01:45+11 -> 01:30+10:30 -> 01:45+10:30 -> 02:00+10:30.
		multiMin, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0,30,45")
		if err != nil {
			t.Fatal(err)
		}
		wantMulti := []string{
			"2026-04-04T14:00:00Z", // 01:00+11:00
			"2026-04-04T14:30:00Z", // 01:30+11:00
			"2026-04-04T14:45:00Z", // 01:45+11:00
			"2026-04-04T15:00:00Z", // 01:30+10:30
			"2026-04-04T15:15:00Z", // 01:45+10:30
			"2026-04-04T15:30:00Z", // 02:00+10:30
		}
		multiStart := time.Date(2026, time.April, 4, 13, 45, 0, 0, time.UTC) // 00:45+11:00
		cur = multiStart
		for i, expected := range wantMulti {
			got, err := multiMin.Next(cur, dtstart, lordHowe)
			if err != nil {
				t.Fatalf("multi step %d: %v", i, err)
			}
			if got.Format(time.RFC3339) != expected {
				t.Fatalf("multi step %d = %s, want %s", i, got.Format(time.RFC3339), expected)
			}
			cur = got
		}
		advMulti, err := multiMin.AdvanceThrough(multiStart, time.Date(2026, time.April, 4, 15, 30, 0, 0, time.UTC), dtstart, lordHowe, 0)
		if err != nil {
			t.Fatalf("multi AdvanceThrough: %v", err)
		}
		if advMulti.Consumed != 1+len(wantMulti) {
			t.Fatalf("multi AdvanceThrough Consumed=%d, want %d", advMulti.Consumed, 1+len(wantMulti))
		}
	})

	t.Run("R4-P2-2 bounded COUNT RRULE re-validates remaining fires after anchor drift at enable/update", func(t *testing.T) {
		anchor0002 := time.Date(2026, time.May, 1, 0, 2, 0, 0, time.UTC)
		at0006 := time.Date(2026, time.May, 1, 0, 6, 0, 0, time.UTC)
		at0102 := time.Date(2026, time.May, 1, 1, 2, 0, 0, time.UTC)

		cad := Cadence{
			Kind:           "rrule",
			Timezone:       "UTC",
			RRule:          "FREQ=HOURLY;BYMINUTE=0,5;COUNT=2",
			RRuleDTStart:   &anchor0002,
			RRuleFireCount: 0,
		}
		// At 00:02: remaining 2 fires are 00:05 and 01:00 (55m >= 10m) -> valid.
		if err := validateRRuleCadenceAt(cad, anchor0002); err != nil {
			t.Fatalf("validateRRuleCadenceAt(00:02) = %v, want nil", err)
		}
		next0002, err := nextRunAt(cad, anchor0002)
		if err != nil || next0002.Format(time.RFC3339) != "2026-05-01T00:05:00Z" {
			t.Fatalf("nextRunAt(00:02) = (%v, %v), want 00:05Z", next0002, err)
		}

		// At 00:06 with fireCount=0: remaining 2 fires would be 01:00 and 01:05 (5m < 10m) -> MUST fail!
		if err := validateRRuleCadenceAt(cad, at0006); !errors.Is(err, ErrRRuleInvalid) {
			t.Fatalf("R4-P2-2 VIOLATION: validateRRuleCadenceAt(00:06, fireCount=0) = %v, want ErrRRuleInvalid", err)
		}
		if _, err := nextRunAt(cad, at0006); !errors.Is(err, ErrRRuleInvalid) {
			t.Fatalf("R4-P2-2 VIOLATION: nextRunAt(00:06, fireCount=0) = %v, want ErrRRuleInvalid", err)
		}

		// At 00:06 with fireCount=1 (00:05 already fired): only 1 remaining fire (01:00) -> MUST pass!
		cadOneFired := cad
		cadOneFired.RRuleFireCount = 1
		if err := validateRRuleCadenceAt(cadOneFired, at0006); err != nil {
			t.Fatalf("validateRRuleCadenceAt(00:06, fireCount=1) = %v, want nil", err)
		}
		nextOneFired, err := nextRunAt(cadOneFired, at0006)
		if err != nil || nextOneFired.Format(time.RFC3339) != "2026-05-01T01:00:00Z" {
			t.Fatalf("nextRunAt(00:06, fireCount=1) = (%v, %v), want 01:00Z", nextOneFired, err)
		}

		// At 01:02 with fireCount=0: remaining 2 fires are 01:05 and 02:00 (55m >= 10m) -> valid!
		if err := validateRRuleCadenceAt(cad, at0102); err != nil {
			t.Fatalf("validateRRuleCadenceAt(01:02, fireCount=0) = %v, want nil", err)
		}
		next0102, err := nextRunAt(cad, at0102)
		if err != nil || next0102.Format(time.RFC3339) != "2026-05-01T01:05:00Z" {
			t.Fatalf("nextRunAt(01:02, fireCount=0) = (%v, %v), want 01:05Z", next0102, err)
		}
	})
}

func TestRRuleRound5Regressions(t *testing.T) {
	t.Parallel()

	t.Run("R5-P2-2 Australia/Lord_Howe 2025-07 (+10:30) anchor with BYMINUTE=0,30,45 keeps 15:00Z and 15:15Z on 2026-04-04/05 fallback and counts 01:00 once", func(t *testing.T) {
		lordHowe, err := time.LoadLocation("Australia/Lord_Howe")
		if err != nil {
			t.Fatal(err)
		}
		// Anchor in winter (+10:30): 2025-07-01 00:00:00+10:30 = 2025-06-30T13:30:00Z.
		anchorWinter := time.Date(2025, time.July, 1, 0, 0, 0, 0, lordHowe).UTC()
		if anchorWinter.Format(time.RFC3339) != "2025-06-30T13:30:00Z" {
			t.Fatalf("unexpected winter anchor UTC: %s", anchorWinter.Format(time.RFC3339))
		}

		multiMin, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0,30,45")
		if err != nil {
			t.Fatal(err)
		}
		wantSeq := []string{
			"2026-04-04T14:00:00Z", // 01:00+11:00
			"2026-04-04T14:30:00Z", // 01:30+11:00
			"2026-04-04T14:45:00Z", // 01:45+11:00
			"2026-04-04T15:00:00Z", // 01:30+10:30 (previously missed!)
			"2026-04-04T15:15:00Z", // 01:45+10:30 (previously missed!)
			"2026-04-04T15:30:00Z", // 02:00+10:30
			"2026-04-04T16:00:00Z", // 02:30+10:30
			"2026-04-04T16:15:00Z", // 02:45+10:30
			"2026-04-04T16:30:00Z", // 03:00+10:30
		}
		startAfter := time.Date(2026, time.April, 4, 13, 45, 0, 0, time.UTC) // 00:45+11:00
		cur := startAfter
		for i, expected := range wantSeq {
			got, nerr := multiMin.Next(cur, anchorWinter, lordHowe)
			if nerr != nil {
				t.Fatalf("step %d Next(%s) failed: %v", i, cur.Format(time.RFC3339), nerr)
			}
			if got.Format(time.RFC3339) != expected {
				t.Fatalf("R5-P2-2 VIOLATION step %d: Next(%s) = %s (%s), want %s",
					i, cur.Format(time.RFC3339), got.Format(time.RFC3339), got.In(lordHowe).Format(time.RFC3339), expected)
			}
			cur = got
		}

		// Short-span AdvanceThrough across 13:45Z .. 15:30Z must count all 7 occurrences (13:45Z + 6).
		advShort, err := multiMin.AdvanceThrough(startAfter, time.Date(2026, time.April, 4, 15, 30, 0, 0, time.UTC), anchorWinter, lordHowe, 0)
		if err != nil {
			t.Fatalf("short AdvanceThrough failed: %v", err)
		}
		if advShort.Consumed != 7 || advShort.Exhausted || advShort.NextRunAt.Format(time.RFC3339) != "2026-04-04T16:00:00Z" {
			t.Fatalf("R5-P2-2 VIOLATION short AdvanceThrough = %+v, want Consumed=7 NextRunAt=2026-04-04T16:00:00Z", advShort)
		}

		// Large multi-season span from 2025-07-01 (+10:30) through 2026-05-01 (+10:30),
		// crossing BOTH the 2025-10-05 spring-forward AND 2026-04-05 fall-back transitions,
		// must match brute-force step-by-step Next count and NextRunAt exactly.
		spanEnd := time.Date(2026, time.May, 1, 0, 0, 0, 0, lordHowe).UTC()
		stepped := 1
		prev := anchorWinter
		var wantNextAfterSpan time.Time
		for {
			nxt, nerr := multiMin.Next(prev, anchorWinter, lordHowe)
			if nerr != nil {
				t.Fatalf("large-span Next failed after %s: %v", prev.Format(time.RFC3339), nerr)
			}
			if !nxt.After(prev) {
				t.Fatalf("non-monotonic Next: prev=%s nxt=%s", prev, nxt)
			}
			if nxt.After(spanEnd) {
				wantNextAfterSpan = nxt
				break
			}
			stepped++
			prev = nxt
		}
		advBig, err := multiMin.AdvanceThrough(anchorWinter, spanEnd, anchorWinter, lordHowe, 0)
		if err != nil {
			t.Fatalf("large-span AdvanceThrough failed: %v", err)
		}
		if advBig.Consumed != stepped || !advBig.NextRunAt.Equal(wantNextAfterSpan) {
			t.Fatalf("R5-P2-2 VIOLATION large-span AdvanceThrough: got Consumed=%d Next=%s, want Consumed=%d Next=%s",
				advBig.Consumed, advBig.NextRunAt.Format(time.RFC3339), stepped, wantNextAfterSpan.Format(time.RFC3339))
		}

		// With the exact same 2025-07 anchor, BYMINUTE=0 must still count 01:00 strictly once!
		hourlyTop, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0")
		if err != nil {
			t.Fatal(err)
		}
		topAfter := time.Date(2026, time.April, 4, 13, 0, 0, 0, time.UTC) // 00:00+11:00
		top1, err := hourlyTop.Next(topAfter, anchorWinter, lordHowe)
		if err != nil || top1.Format(time.RFC3339) != "2026-04-04T14:00:00Z" {
			t.Fatalf("BYMINUTE=0 step 1 = (%v, %v), want 2026-04-04T14:00:00Z", top1, err)
		}
		top2, err := hourlyTop.Next(top1, anchorWinter, lordHowe)
		if err != nil || top2.Format(time.RFC3339) != "2026-04-04T15:30:00Z" {
			t.Fatalf("BYMINUTE=0 step 2 = (%v, %v), want 2026-04-04T15:30:00Z (01:00 once)", top2, err)
		}
		advTop, err := hourlyTop.AdvanceThrough(topAfter, time.Date(2026, time.April, 4, 16, 30, 0, 0, time.UTC), anchorWinter, lordHowe, 0)
		if err != nil {
			t.Fatalf("BYMINUTE=0 AdvanceThrough failed: %v", err)
		}
		if advTop.Consumed != 4 || advTop.NextRunAt.Format(time.RFC3339) != "2026-04-04T17:30:00Z" {
			t.Fatalf("BYMINUTE=0 AdvanceThrough = %+v, want Consumed=4 NextRunAt=2026-04-04T17:30:00Z", advTop)
		}

		// Summer (+11:00) anchor across 2026-10-04 spring-forward must NOT lose 02:30+11:00 (15:30Z) or 02:45+11:00 (15:45Z).
		anchorSummer := time.Date(2026, time.January, 1, 0, 0, 0, 0, lordHowe).UTC()
		springWant := []string{
			"2026-10-03T14:30:00Z", // 01:00+10:30
			"2026-10-03T15:00:00Z", // 01:30+10:30
			"2026-10-03T15:15:00Z", // 01:45+10:30
			"2026-10-03T15:30:00Z", // 02:30+11:00 (02:00 nonexistent, skipped)
			"2026-10-03T15:45:00Z", // 02:45+11:00
			"2026-10-03T16:00:00Z", // 03:00+11:00
		}
		curSpring := time.Date(2026, time.October, 3, 14, 15, 0, 0, time.UTC)
		for i, expected := range springWant {
			got, nerr := multiMin.Next(curSpring, anchorSummer, lordHowe)
			if nerr != nil {
				t.Fatalf("spring step %d Next failed: %v", i, nerr)
			}
			if got.Format(time.RFC3339) != expected {
				t.Fatalf("spring step %d = %s (%s), want %s", i, got.Format(time.RFC3339), got.In(lordHowe).Format(time.RFC3339), expected)
			}
			curSpring = got
		}

		// ViolatesMinInterval consistency with 2025-07 anchor:
		// - BYMINUTE=0,30,45 has minimum real gap 15m (>= 10m) -> valid.
		// - BYMINUTE=0,30,55 has 14:55Z -> 15:00Z = 5m (< 10m) -> rejected.
		// - INTERVAL=2;BYMINUTE=0,55 keeps local hour boundaries (55m/65m gaps) -> valid.
		if multiMin.ViolatesMinInterval(10, anchorWinter, lordHowe) {
			t.Fatal("FREQ=HOURLY;BYMINUTE=0,30,45 from 2025-07 anchor has >=15m gaps and must pass 10m min interval")
		}
		tightFallback, err := ParseRRule("FREQ=HOURLY;INTERVAL=1;BYMINUTE=0,30,55")
		if err != nil {
			t.Fatal(err)
		}
		if !tightFallback.ViolatesMinInterval(10, anchorWinter, lordHowe) {
			t.Fatal("FREQ=HOURLY;BYMINUTE=0,30,55 across Lord_Howe fallback has 5m gap (14:55Z->15:00Z) and MUST fail 10m min interval")
		}
		every2Hours, err := ParseRRule("FREQ=HOURLY;INTERVAL=2;BYMINUTE=0,55")
		if err != nil {
			t.Fatal(err)
		}
		if every2Hours.ViolatesMinInterval(10, anchorWinter, lordHowe) {
			t.Fatal("FREQ=HOURLY;INTERVAL=2;BYMINUTE=0,55 from 2025-07 anchor must preserve local hour boundaries and pass 10m min interval")
		}
	})
}
