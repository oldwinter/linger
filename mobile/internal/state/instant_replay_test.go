package state

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

func TestReplayRoomMessages(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
	for _, event := range []ReplayEvent{{0, "rooms.sendMessage", 1}, {0, "seen", 2}, {0, "seen", 0}, {300001, "seen", 1}, {-1, "seen", 1}} {
		_, err := ReplayRoomMessages(ReplayCase{1, []ReplayEvent{{0, "offline", 0}, {0, "send", 0}, {0, "online", 0}, event}}, "v1")
		if err == nil {
			t.Fatal("accepted invalid input", event)
		}
	}
}

func TestReplayControlAndDeliveryEvidence(t *testing.T) {
	t.Parallel()
	for _, kind := range []string{"accepted", "not_sent", "rejected", "queue_requested", "unconfirmed"} {
		input := ReplayCase{1, []ReplayEvent{{0, "offline", 0}, {1, kind, 0}, {2, "online", 0}}}
		if err := input.Validate(); err != nil {
			t.Fatal(err)
		}
		withReceipt := ReplayCase{1, append(input.Events, ReplayEvent{3, "seen", 1})}
		if (withReceipt.Validate() != nil) != (kind == "not_sent" || kind == "rejected") {
			t.Fatalf("unexpected receipt validation for %s", kind)
		}
		input.Events[0].Kind, input.Events[1].Kind = kind, "offline"
		if (input.Validate() == nil) != (kind == "accepted") {
			t.Fatal("incorrect acceptance gate", kind)
		}
	}
}

// Exercise the existing production sender against an unreachable isolated
// endpoint. Losing the transport does not remove the client from the store.
func TestReplayReconnectWithClientDoesNotEnqueueFailedSend(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close()
	client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true, Mode: api.AuthModeCompanion})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "cache.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer cs.Close()
	store, _ := newTestStore(nil)
	store.client, store.cacheStore, store.phase = client, cs, PhaseReconnecting
	if _, err := store.SendMessage(ctx, "room_test", "test", nil, nil); err == nil {
		t.Fatal("expected connection error")
	}
	if rows, err := cs.ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
		t.Fatalf("unexpected queue size %d: %v", len(rows), err)
	}
	store.client = nil
	msg, err := store.SendMessage(ctx, "room_test", "test", nil, nil)
	if err != nil || msg.ID != "" {
		t.Fatal("expected no server acknowledgement")
	}
	if rows, err := cs.ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 1 {
		t.Fatalf("expected one offline queue item, got %d: %v", len(rows), err)
	}
}
