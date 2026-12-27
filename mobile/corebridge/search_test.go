package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

type fakeSearchClient struct {
	msgs    api.MessageSearchPage
	docs    api.DocumentPage
	msgErr  error
	docErr  error
	tenants []string
}

func (f *fakeSearchClient) SearchTenantMessages(_ context.Context, tenantID, _ string, _ int) (api.MessageSearchPage, error) {
	f.tenants = append(f.tenants, tenantID)
	return f.msgs, f.msgErr
}

func (f *fakeSearchClient) SearchLibraryDocuments(_ context.Context, _ string, _ int) (api.DocumentPage, error) {
	return f.docs, f.docErr
}

func TestLiveSearchMapsMessagesAndDocuments(t *testing.T) {
	t.Parallel()
	client := &fakeSearchClient{
		msgs: api.MessageSearchPage{Items: []api.MessageSearchHit{{
			Message: api.Message{ID: "m1", RawMessage: "ship the apk", Author: api.ActorRef{DisplayName: "Scout"}},
			Room:    api.MessageSearchRoom{ID: "r1", Name: "Release"},
		}}},
		docs: api.DocumentPage{Items: []api.Document{{ID: "d1", Title: "APK plan", Format: "markdown"}}},
	}
	hits, liveErr := liveSearch(t.Context(), client, "t1", "apk")
	if liveErr != "" {
		t.Fatalf("unexpected live error %q", liveErr)
	}
	if len(hits) != 2 {
		t.Fatalf("expected 2 hits, got %+v", hits)
	}
	if h := hits[0]; h.Kind != "message" || h.Source != searchSourceLive || h.RoomID != "r1" || h.RoomName != "Release" || h.Title != "Scout" || h.Snippet != "ship the apk" {
		t.Fatalf("unexpected message hit %+v", h)
	}
	if h := hits[1]; h.Kind != "document" || h.EntityID != "d1" || h.Title != "APK plan" || h.Snippet != "markdown" {
		t.Fatalf("unexpected document hit %+v", h)
	}
}

func TestLiveSearchSkipsMessagesWithoutTenantAndReportsTotalFailure(t *testing.T) {
	t.Parallel()
	client := &fakeSearchClient{docErr: errors.New("boom")}
	hits, liveErr := liveSearch(t.Context(), client, "", "apk")
	if len(client.tenants) != 0 {
		t.Fatalf("message search must be skipped without a tenant, got %v", client.tenants)
	}
	if len(hits) != 0 || liveErr == "" {
		t.Fatalf("expected empty hits with live error, got %+v %q", hits, liveErr)
	}

	partial := &fakeSearchClient{
		msgErr: errors.New("boom"),
		docs:   api.DocumentPage{Items: []api.Document{{ID: "d1", Title: "Doc"}}},
	}
	hits, liveErr = liveSearch(t.Context(), partial, "t1", "doc")
	if len(hits) != 1 || liveErr != "" {
		t.Fatalf("partial failure with hits must not surface an error, got %+v %q", hits, liveErr)
	}
}

func TestMergeSearchHitsPrefersLiveAndCapsOffline(t *testing.T) {
	t.Parallel()
	live := []SearchHitDTO{{Kind: "message", EntityID: "m1", Source: searchSourceLive}}
	offline := []SearchHitDTO{
		{Kind: "message", EntityID: "m1", Source: searchSourceOffline},
		{Kind: "room", EntityID: "r1", Source: searchSourceOffline},
		{Kind: "work_item", EntityID: "w1", Source: searchSourceOffline},
	}
	got := mergeSearchHits(live, offline, 1)
	if len(got) != 2 {
		t.Fatalf("expected live hit plus one offline hit, got %+v", got)
	}
	if got[0].Source != searchSourceLive || got[1].EntityID != "r1" {
		t.Fatalf("unexpected merge order %+v", got)
	}
}

func startDemoRuntime(t *testing.T) *Runtime {
	t.Helper()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "android",
		Locale:   "en-US",
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	return rt
}

func TestSearchQueryDemoReturnsRoomsAndMessages(t *testing.T) {
	t.Parallel()
	rt := startDemoRuntime(t)
	raw, err := rt.Dispatch([]byte(`{"type":"search.query","payload":{"query":"  release ","limit":10}}`))
	if err != nil {
		t.Fatalf("search.query: %v", err)
	}
	var resp struct {
		OK   bool             `json:"ok"`
		Data SearchResultsDTO `json:"data"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil || !resp.OK {
		t.Fatalf("unexpected response %s (%v)", string(raw), err)
	}
	if resp.Data.Query != "release" || !resp.Data.LiveSearched {
		t.Fatalf("unexpected envelope %+v", resp.Data)
	}
	var sawRoom, sawMessage bool
	for _, h := range resp.Data.Results {
		if h.Kind == "room" && h.EntityID == "room_release" {
			sawRoom = true
		}
		if h.Kind == "message" && h.RoomID != "" && strings.Contains(strings.ToLower(h.Snippet), "release") {
			sawMessage = true
		}
	}
	if !sawRoom || !sawMessage {
		t.Fatalf("expected room and message hits, got %+v", resp.Data.Results)
	}

	emptyRaw, err := rt.Dispatch([]byte(`{"type":"search.query","payload":{"query":"   "}}`))
	if err != nil || !strings.Contains(string(emptyRaw), `"results":[]`) {
		t.Fatalf("blank query must return empty results, got %s (%v)", string(emptyRaw), err)
	}
}

func TestSetParticipationDemoAndValidation(t *testing.T) {
	t.Parallel()
	rt := startDemoRuntime(t)
	if _, err := rt.Dispatch([]byte(`{"type":"rooms.setParticipation","payload":{"room_id":"room_release","status":"left"}}`)); err != nil {
		t.Fatalf("rooms.setParticipation: %v", err)
	}
	snap, err := rt.Snapshot([]byte(`{"scopes":["rooms"]}`))
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var resp struct {
		Data struct {
			Rooms RoomsScopeDTO `json:"rooms"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snap, &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	found := false
	for _, rm := range resp.Data.Rooms.Rooms {
		if rm.ID == "room_release" {
			found = rm.Participation != nil && *rm.Participation == "left"
		}
	}
	if !found {
		t.Fatalf("expected room_release participation=left, got %+v", resp.Data.Rooms.Rooms)
	}

	bad, err := rt.Dispatch([]byte(`{"type":"rooms.setParticipation","payload":{"room_id":"room_release","status":"snoozed"}}`))
	if err == nil || !strings.Contains(string(bad), `"INVALID_PAYLOAD"`) {
		t.Fatalf("expected INVALID_PAYLOAD for unknown status, got %s (%v)", string(bad), err)
	}
}
