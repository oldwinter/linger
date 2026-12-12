package state

import (
	"reflect"
	"testing"
)

func TestReplayRoomMessages(t *testing.T) {
	for _, tc := range []struct {
		name   string
		refs   []int
		counts []int
	}{
		{"no receipt", nil, []int{0, 0, 0}},
		{"one", []int{1}, []int{0, 0, 0, 1}},
		{"repeated delivery", []int{1, 1}, []int{0, 0, 0, 1, 1}},
		{"two different ids", []int{1, 2}, []int{0, 0, 0, 1, 2}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := ReplayCase{Expected: 1, Events: []ReplayEvent{{0, "offline", 0}, {10, "send", 0}, {40, "online", 0}}}
			for _, ref := range tc.refs {
				c.Events = append(c.Events, ReplayEvent{41, "seen", ref})
			}
			for range 2 {
				run, err := ReplayRoomMessages(c, "test-version")
				if err != nil || run.Executed == 0 || run.Version != "test-version" || !reflect.DeepEqual(run.Counts, tc.counts) {
					t.Fatalf("unexpected run %+v, %v", run, err)
				}
			}
		})
	}
}

func TestReplayRejectsNonSurrogates(t *testing.T) {
	for _, event := range []ReplayEvent{{0, "rooms.sendMessage", 1}, {0, "seen", 2}, {0, "seen", 0}, {300001, "seen", 1}, {-1, "seen", 1}} {
		_, err := ReplayRoomMessages(ReplayCase{1, []ReplayEvent{{0, "offline", 0}, {0, "send", 0}, {0, "online", 0}, event}}, "v1")
		if err == nil {
			t.Fatal("accepted invalid input", event)
		}
	}
}
