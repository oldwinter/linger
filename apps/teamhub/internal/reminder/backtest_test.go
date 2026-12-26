package reminder

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestBacktestListenerDecisions(t *testing.T) {
	t.Parallel()
	saved := Cadence{Kind: "event_listener", EventRules: []EventRule{{Source: "slack", Event: "message", Contains: "deploy"}}}
	draft := Cadence{Kind: "event_listener", EventRules: []EventRule{{Source: "github", Event: "pr_closed"}, {Source: "slack", Event: "message", Contains: "review"}}}
	sample := func(id, text string) BacktestEvent {
		return BacktestEvent{Listener: EventListenerEvent{ComputerID: "local", Source: "slack", Event: "message", ActorKind: "human", EventID: id, Text: text}}
	}
	events := []BacktestEvent{
		sample("1", "deploy"), sample("2", "review"), sample("2", "review"), sample("3", "ignored"), sample("4", "deploy REVIEW"),
		sample("5", "review"), sample("6", "deploy"), sample("7", "deploy"), sample("2", "review"),
	}
	events[5].MetadataOnly = true
	events[6].Listener.ActorKind = "bot"
	events[7].Listener.IsSelfActor = true
	events[8].Listener.ComputerID = "other"
	items, err := compareEvents(t.Context(), events, saved, draft, "", "", nil)
	if err != nil || len(items) != len(events) {
		t.Fatalf("compare = %+v %v", items, err)
	}
	for i, want := range [][2]string{{"match", "contains"}, {"contains", "match"}, {"contains", "match"}, {"contains", "contains"}, {"match", "match"}, {"incomplete", "incomplete"}, {"actor", "actor"}, {"self", "self"}, {"contains", "match"}} {
		got := items[i]
		if got.Saved.Reason != want[0] || got.Draft.Reason != want[1] || got.Draft.Rule != 2 {
			t.Errorf("row %d = %+v, want %v", i, got, want)
		}
		if !events[i].MetadataOnly {
			_, matched := MatchEventRules(draft.EventRules, events[i].Listener, nil)
			if matched != (got.Draft.Reason == "match") {
				t.Errorf("row %d differed from live match", i)
			}
		}
		if (i == 2 && got.DuplicateOf != 2) || (i != 2 && got.DuplicateOf != 0) {
			t.Errorf("wrong receipt scope: %+v", got)
		}
	}
	for _, input := range [][]BacktestEvent{nil, {events[3]}} {
		rows, err := compareEvents(t.Context(), input, saved, draft, "", "", nil)
		if err != nil || len(rows) != len(input) {
			t.Fatalf("no data vs no hits: %+v %v", rows, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := compareEvents(ctx, events, saved, draft, "", "", nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
}

func TestBacktestOnceWaitIndependentConsumption(t *testing.T) {
	t.Parallel()
	deadline := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	saved := Cadence{Kind: "once_wait", WaitEventSource: "github", WaitEventKey: "org/repo#1", WaitEventKinds: []string{"workflow_finished"}, RunAt: &deadline}
	draft := saved
	draft.WaitEventKey = "org/repo#2"
	sample := func(key string, offset int) BacktestEvent {
		return BacktestEvent{At: deadline.Add(time.Duration(offset) * time.Hour), Waits: []OnceWaitEvent{{Source: "github", Key: key, EventKind: "workflow_finished", Conclusion: "success"}}}
	}
	rows, err := compareEvents(t.Context(), []BacktestEvent{sample(saved.WaitEventKey, -2), sample(draft.WaitEventKey, -1), sample(saved.WaitEventKey, 0)}, saved, draft, "[conclusion=failure]", "", nil)
	if err != nil || rows[0].Saved.Reason != "kind" || rows[1].Draft.Reason != "match" || rows[2].Draft.Reason != "consumed" || rows[2].Saved.Reason != "deadline" {
		t.Fatalf("wait states = %+v %v", rows, err)
	}

	// A partial record may have consumed the wait. The next known hit is
	// uncertain too, but the wait is definitely consumed after that hit.
	partial := BacktestEvent{At: deadline.Add(-3 * time.Hour), Listener: EventListenerEvent{Source: "github"}, MetadataOnly: true}
	rows, err = compareEvents(t.Context(), []BacktestEvent{partial, sample(saved.WaitEventKey, -2), sample(saved.WaitEventKey, -1)}, saved, draft, "", "", nil)
	if err != nil || rows[0].Saved.Reason != "incomplete" || rows[1].Saved.Reason != "incomplete" ||
		rows[2].Saved.Reason != "consumed" || rows[2].Draft.Reason != "subject" {
		t.Fatalf("uncertain wait states = %+v %v", rows, err)
	}
}

func TestBacktestCalendarWindows(t *testing.T) {
	t.Parallel()
	hour, minute := 9, 0
	ny := Cadence{Kind: "daily", Timezone: "America/New_York", Hour: &hour, Minute: &minute}
	utcHour := 14
	utc := Cadence{Kind: "daily", Timezone: "UTC", Hour: &utcHour, Minute: &minute}
	start := time.Date(2026, 3, 7, 14, 0, 0, 0, time.UTC)
	end := time.Date(2026, 3, 9, 13, 0, 0, 0, time.UTC)
	rows, limited, err := compareSchedules(t.Context(), ny, utc, start, end)
	if err != nil || limited || len(rows) != 3 || !rows[0].At.Equal(start) || rows[1].At.Sub(start) != 23*time.Hour || rows[1].Draft.Reason != "off_schedule" || rows[2].Saved.Reason != "off_schedule" {
		t.Fatalf("DST spring and half-open range = %+v %v", rows, err)
	}
	fall := time.Date(2026, 10, 31, 13, 0, 0, 0, time.UTC)
	slots, err := backtestSlots(t.Context(), ny, fall, fall.Add(48*time.Hour))
	if err != nil || len(slots) != 2 || slots[1].Sub(slots[0]) != 25*time.Hour {
		t.Fatalf("fall = %v %v", slots, err)
	}
	interval := 10
	dense := Cadence{Kind: "every_n_minutes", IntervalMinutes: &interval, Timezone: "UTC"}
	rows, limited, err = compareSchedules(t.Context(), dense, dense, start, end)
	if err != nil || !limited || len(rows) != backtestLimit || !rows[0].At.Equal(start.Add(10*time.Minute)) {
		t.Fatalf("bounded sample = %d %v %v", len(rows), limited, err)
	}
	rr := Cadence{Kind: "rrule", RRule: "FREQ=DAILY;COUNT=1;BYHOUR=9;BYMINUTE=0", Timezone: ny.Timezone}
	slots, err = backtestSlots(t.Context(), rr, start, end)
	if err != nil || len(slots) != 1 {
		t.Fatalf("rrule count = %v %v", slots, err)
	}
}
