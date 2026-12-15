package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestResolveRequestURLAndRoutineAPIsRejectTraversalAndControlBytes1410_1360(t *testing.T) {
	t.Parallel()

	var hitCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitCount.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeDirect,
		Token:          "tok_test",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	badPaths := []string{
		"/v0/rooms/room_victim/members/..",
		"/v0/rooms/room_victim/members/.",
		"/v0/rooms/room_victim/members/%2e%2e",
		"/v0/rooms/room_victim/members/%2E%2E",
		"/v0/rooms/room_victim/members/.%2e",
		"/v0/rooms/room_victim/members/act%00evil",
		"/v0/rooms/room_victim/members/act%0aevil",
		"/v0/rooms/room_victim/members/act%7fevil",
		"/v0/rooms/room_victim/members/a%2fb",
		"/v0/rooms/room_victim/members/a%5cb",
		"/v0/rooms/room_victim/members/a\\b",
		"/v0/rooms/room_victim/members/a#frag",
		"/v0/rooms/room_victim/members/act\x00evil",
		"/v0/routines/rt_1?cursor=a%00b",
	}
	for _, p := range badPaths {
		if got, err := client.resolveRequestURL(p); err == nil {
			t.Fatalf("resolveRequestURL(%q) unexpectedly succeeded: %q", p, got)
		}
	}

	// Valid path with query params still succeeds.
	if got, err := client.resolveRequestURL("/v0/routines/rt_1/runs?limit=20&cursor=abc"); err != nil || got != srv.URL+"/v0/routines/rt_1/runs?limit=20&cursor=abc" {
		t.Fatalf("resolveRequestURL(valid) = (%q, %v)", got, err)
	}

	ctx := context.Background()
	badIDs := []string{"..", ".", "rt\x00evil", "rt/evil", "rt\\evil", "rt%00evil", "rt?x=1", "rt#frag", "rt evil"}
	for _, bad := range badIDs {
		if _, err := client.ListTenantRoutines(ctx, bad, TenantRoutineListOptions{}); err == nil {
			t.Fatalf("ListTenantRoutines(%q) unexpectedly succeeded", bad)
		}
		if _, err := client.CreateRoomRoutineTyped(ctx, bad, RoutineCreateInput{Name: "n", Instruction: "i"}); err == nil {
			t.Fatalf("CreateRoomRoutineTyped(%q) unexpectedly succeeded", bad)
		}
		if _, err := client.UpdateRoutineTyped(ctx, bad, RoutineUpdateInput{}); err == nil {
			t.Fatalf("UpdateRoutineTyped(%q) unexpectedly succeeded", bad)
		}
		if _, err := client.RunRoutineNowTyped(ctx, bad); err == nil {
			t.Fatalf("RunRoutineNowTyped(%q) unexpectedly succeeded", bad)
		}
		if _, err := client.ListRoutineRuns(ctx, bad, 20, ""); err == nil {
			t.Fatalf("ListRoutineRuns(%q) unexpectedly succeeded", bad)
		}
		if _, _, err := client.CancelRoutineRun(ctx, bad, "run_1"); err == nil {
			t.Fatalf("CancelRoutineRun(routine=%q) unexpectedly succeeded", bad)
		}
		if _, _, err := client.CancelRoutineRun(ctx, "rt_1", bad); err == nil {
			t.Fatalf("CancelRoutineRun(run=%q) unexpectedly succeeded", bad)
		}
		if err := client.DeleteRoutineWithRevision(ctx, bad, 1); err == nil {
			t.Fatalf("DeleteRoutineWithRevision(%q) unexpectedly succeeded", bad)
		}
	}

	if got := hitCount.Load(); got != 0 {
		t.Fatalf("expected 0 outbound HTTP requests for rejected traversal/NUL inputs, got %d", got)
	}
}
