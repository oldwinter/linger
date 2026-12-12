package main

import (
	"bytes"
	"encoding/json"

	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/state"
)

func TestRejectInvalidFindings(t *testing.T) {
	for _, raw := range []string{"{}", strings.Repeat(" ", 32769), `{"replay":{"id":"12345678901234567890123456789012","input":{"expected":1,"events":[],"body":"secret"}}}`} {
		var out bytes.Buffer
		if execute(strings.NewReader(raw), &out, "test") == nil || out.Len() != 0 {
			t.Fatal("accepted invalid finding")
		}
	}
}

// Controlled regression: a deliberately faulty historical-style append-only
// projection, test-only. It has no production entry point.
func TestControlledDuplicate(t *testing.T) {
	input := state.ReplayCase{Expected: 1, Events: []state.ReplayEvent{
		{Kind: "offline"}, {Kind: "send", MS: 700}, {Kind: "online", MS: 2100},
		{Kind: "seen", MS: 2600, Ref: 1}, {Kind: "seen", MS: 3000, Ref: 1},
	}}
	old := state.ReplayRun{Source: "fixture/append-only", Version: "fixture-1-append-only", Executed: time.Now().UnixMilli()}
	var inbox []int
	for _, event := range input.Events {
		if event.Kind == "seen" {
			inbox = append(inbox, event.Ref)
		}
		old.Counts = append(old.Counts, len(inbox))
	}
	sample := map[string]any{"replay": map[string]any{"id": "12345678901234567890123456789012", "input": input, "baseline": old}}
	raw, err := json.Marshal(sample)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := execute(bytes.NewReader(raw), &out, "test"); err != nil {
		t.Fatal(err)
	}
	var result receipt
	if err := json.Unmarshal(out.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(old.Counts, []int{0, 0, 0, 1, 2}) || !reflect.DeepEqual(result.Candidate.Counts, []int{0, 0, 0, 1, 1}) {
		t.Fatalf("old=%v current=%v", old.Counts, result.Candidate.Counts)
	}
	t.Log(string(raw))
}
