package corebridge

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func startConnectedWikiMemoryRuntime(t *testing.T) (*Runtime, *testutil.FakeServer) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt, srv
}

func startDemoWikiMemoryRuntime(t *testing.T) *Runtime {
	t.Helper()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions demo: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	return rt
}

func TestWikiLoadRefreshAndPage(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWikiMemoryRuntime(t)

	// 1. wiki.load concurrently fetches overview + graph + docs.
	loadReq, _ := json.Marshal(ActionRequest{ID: "r_wiki_load", Type: "wiki.load"})
	rawLoad, err := rt.Dispatch(loadReq)
	if err != nil {
		t.Fatalf("wiki.load: %v (%s)", err, string(rawLoad))
	}
	var loadResp struct {
		OK   bool              `json:"ok"`
		Data WikiLoadResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawLoad, &loadResp); err != nil {
		t.Fatalf("unmarshal wiki.load: %v", err)
	}
	if !loadResp.OK || loadResp.Data.Wiki == nil || loadResp.Data.Wiki.State != "ready" {
		t.Fatalf("unexpected wiki.load overview: %+v", loadResp)
	}
	if loadResp.Data.Graph == nil || len(loadResp.Data.Graph.Nodes) < 4 || len(loadResp.Data.Graph.Edges) < 3 {
		t.Fatalf("unexpected wiki.load graph: %+v", loadResp.Data.Graph)
	}
	if len(loadResp.Data.Documents) == 0 {
		t.Fatalf("expected wiki documents in wiki.load, got none")
	}

	// 2. wiki.refresh triggers refresh and bumps published generation.
	prevGen := loadResp.Data.Wiki.PublishedGeneration
	refReq, _ := json.Marshal(ActionRequest{ID: "r_wiki_ref", Type: "wiki.refresh"})
	rawRef, err := rt.Dispatch(refReq)
	if err != nil {
		t.Fatalf("wiki.refresh: %v (%s)", err, string(rawRef))
	}
	var refResp struct {
		OK   bool              `json:"ok"`
		Data WikiLoadResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawRef, &refResp); err != nil {
		t.Fatalf("unmarshal wiki.refresh: %v", err)
	}
	if !refResp.OK || !refResp.Data.Refreshed || refResp.Data.Wiki == nil || refResp.Data.Wiki.PublishedGeneration <= prevGen {
		t.Fatalf("expected incremented generation on wiki.refresh, prev=%d got=%+v", prevGen, refResp)
	}

	// 3. wiki.page merges GetPersonalWikiPreview markdown with graph node metadata + neighbors.
	pageReq, _ := json.Marshal(ActionRequest{
		ID:      "r_wiki_page",
		Type:    "wiki.page",
		Payload: json.RawMessage(`{"node_id":"projects/linger-mobile"}`),
	})
	rawPage, err := rt.Dispatch(pageReq)
	if err != nil {
		t.Fatalf("wiki.page: %v (%s)", err, string(rawPage))
	}
	var pageResp struct {
		OK   bool              `json:"ok"`
		Data WikiPageResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawPage, &pageResp); err != nil {
		t.Fatalf("unmarshal wiki.page: %v", err)
	}
	if !pageResp.OK || !pageResp.Data.FromPreview || !strings.Contains(pageResp.Data.Body, "Native mobile companion built in Go") {
		t.Fatalf("expected preview markdown for projects/linger-mobile, got %+v", pageResp.Data)
	}
	if len(pageResp.Data.Neighbors) < 2 {
		t.Fatalf("expected resolved neighbors, got %+v", pageResp.Data.Neighbors)
	}

	// 4. wiki.page for a node without a preview entry falls back to graph node body.
	nodeOnlyReq, _ := json.Marshal(ActionRequest{
		ID:      "r_wiki_page_2",
		Type:    "wiki.page",
		Payload: json.RawMessage(`{"node_id":"topics/tls-pinning"}`),
	})
	rawNodeOnly, err := rt.Dispatch(nodeOnlyReq)
	if err != nil {
		t.Fatalf("wiki.page node fallback: %v (%s)", err, string(rawNodeOnly))
	}
	var nodeOnlyResp struct {
		OK   bool              `json:"ok"`
		Data WikiPageResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawNodeOnly, &nodeOnlyResp); err != nil {
		t.Fatalf("unmarshal nodeOnlyResp: %v", err)
	}
	if !nodeOnlyResp.OK || nodeOnlyResp.Data.FromPreview || !strings.Contains(nodeOnlyResp.Data.Body, "SHA-256 SPKI pin") {
		t.Fatalf("unexpected graph fallback body: %+v", nodeOnlyResp.Data)
	}

	endpoints := srv.SnapshotRequestedEndpoints()
	for _, want := range []string{
		"GET /v0/tenants/" + srv.TenantID + "/personal-wiki",
		"GET /v0/tenants/" + srv.TenantID + "/personal-wiki/graph",
		"GET /v0/tenants/" + srv.TenantID + "/personal-wiki/documents",
		"POST /v0/tenants/" + srv.TenantID + "/personal-wiki/refresh",
		"GET /v0/tenants/" + srv.TenantID + "/personal-wiki/preview",
	} {
		if !slices.Contains(endpoints, want) {
			t.Fatalf("expected endpoint %q in %v", want, endpoints)
		}
	}
}

func TestVoiceTranscriptPagination(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWikiMemoryRuntime(t)
	stamp := time.Date(2026, 12, 1, 10, 0, 0, 123456000, time.UTC)
	events := make([]api.VoiceTranscriptEvent, 201)
	for i := range events {
		events[i] = api.VoiceTranscriptEvent{
			ID: fmt.Sprintf("segment+%03d", i+1), EventID: fmt.Sprintf("event_%d", i+1),
			VoiceSessionID: "vs_1", UpdatedAt: stamp, AcceptedAt: stamp,
		}
	}
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/voice-sessions/vs_1/transcript-events" {
			return false
		}
		q := r.URL.Query()
		start := 0
		if len(q) > 0 {
			if len(q) != 2 || q.Get("after_updated_at") != stamp.Format(time.RFC3339Nano) || q.Get("after_id") == "" {
				t.Errorf("unexpected transcript query: %v", q)
			}
			for start < len(events) && events[start].ID <= q.Get("after_id") {
				start++
			}
		}
		page := api.VoiceTranscriptEventPage{Items: events[start:min(start+100, len(events))]}
		if err := json.NewEncoder(w).Encode(page); err != nil {
			t.Error(err)
		}
		return true
	})

	detail, _, err := rt.handleVoiceCaptureGet(t.Context(), json.RawMessage(`{"capture_id":"vc_1"}`))
	if err != nil {
		t.Fatal(err)
	}
	got := detail.(VoiceCaptureDetailDTO).Transcripts
	if len(got) != 100 {
		t.Fatalf("first page has %d events", len(got))
	}
	for _, want := range []int{100, 1, 0} {
		last := got[len(got)-1]
		payload, _ := json.Marshal(map[string]any{
			"voice_session_id": "vs_1", "after_event_id": last.EventID,
			"after_updated_at": last.UpdatedAt, "after_id": last.ID,
		})
		data, _, err := rt.handleVoiceCaptureTranscript(t.Context(), payload)
		if err != nil {
			t.Fatal(err)
		}
		page := data.(VoiceCaptureTranscriptPollDTO)
		if !page.Incremental || page.Reset || len(page.Items) != want {
			t.Fatalf("after %s: got %d events (incremental=%t reset=%t), want %d", last.ID, len(page.Items), page.Incremental, page.Reset, want)
		}
		got = append(got, page.Items...)
	}
	if !slices.Equal(got, events) {
		t.Fatal("transcript order or content changed across page boundaries")
	}
}

func TestMemoryListEntryAndVoiceCaptureFlow(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWikiMemoryRuntime(t)

	// 1. memory.list returns entries and active voice capture.
	listReq, _ := json.Marshal(ActionRequest{
		ID:      "r_mem_list",
		Type:    "memory.list",
		Payload: json.RawMessage(`{"limit":25}`),
	})
	rawList, err := rt.Dispatch(listReq)
	if err != nil {
		t.Fatalf("memory.list: %v (%s)", err, string(rawList))
	}
	var listResp struct {
		OK   bool                `json:"ok"`
		Data MemoryListResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawList, &listResp); err != nil {
		t.Fatalf("unmarshal memory.list: %v", err)
	}
	if !listResp.OK || len(listResp.Data.Items) < 3 {
		t.Fatalf("expected seeded memory entries, got %+v", listResp)
	}
	if listResp.Data.ActiveCapture == nil || listResp.Data.ActiveCapture.ID != "vc_1" {
		t.Fatalf("expected active voice capture vc_1, got %+v", listResp.Data.ActiveCapture)
	}

	// 2. memory.list with kind filter.
	meetReq, _ := json.Marshal(ActionRequest{
		ID:      "r_mem_meet",
		Type:    "memory.list",
		Payload: json.RawMessage(`{"kind":"meeting"}`),
	})
	rawMeet, err := rt.Dispatch(meetReq)
	if err != nil {
		t.Fatalf("memory.list meeting: %v (%s)", err, string(rawMeet))
	}
	var meetResp struct {
		OK   bool                `json:"ok"`
		Data MemoryListResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawMeet, &meetResp); err != nil {
		t.Fatalf("unmarshal meetResp: %v", err)
	}
	if len(meetResp.Data.Items) != 1 || meetResp.Data.Items[0].Kind != "meeting" {
		t.Fatalf("expected 1 meeting entry, got %+v", meetResp.Data.Items)
	}

	// 3. memory.entry fetches full content.
	entryReq, _ := json.Marshal(ActionRequest{
		ID:      "r_mem_entry",
		Type:    "memory.entry",
		Payload: json.RawMessage(`{"entry_id":"mem_meet_1"}`),
	})
	rawEntry, err := rt.Dispatch(entryReq)
	if err != nil {
		t.Fatalf("memory.entry: %v (%s)", err, string(rawEntry))
	}
	var entryResp struct {
		OK   bool                 `json:"ok"`
		Data MemoryEntryResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawEntry, &entryResp); err != nil {
		t.Fatalf("unmarshal entryResp: %v", err)
	}
	if !entryResp.OK || entryResp.Data.Entry.Meeting == nil || entryResp.Data.Entry.Meeting.CaptureID != "vc_1" {
		t.Fatalf("unexpected memory.entry: %+v", entryResp)
	}

	// 4. memory.capture.get loads capture + questions + transcripts.
	capGetReq, _ := json.Marshal(ActionRequest{
		ID:      "r_cap_get",
		Type:    "memory.capture.get",
		Payload: json.RawMessage(`{"capture_id":"vc_1"}`),
	})
	rawCapGet, err := rt.Dispatch(capGetReq)
	if err != nil {
		t.Fatalf("memory.capture.get: %v (%s)", err, string(rawCapGet))
	}
	var capGetResp struct {
		OK   bool                  `json:"ok"`
		Data VoiceCaptureDetailDTO `json:"data"`
	}
	if err := json.Unmarshal(rawCapGet, &capGetResp); err != nil {
		t.Fatalf("unmarshal capGetResp: %v", err)
	}
	if !capGetResp.OK || capGetResp.Data.Capture.ID != "vc_1" || len(capGetResp.Data.Transcripts) == 0 || len(capGetResp.Data.Questions) == 0 {
		t.Fatalf("unexpected memory.capture.get: %+v", capGetResp.Data)
	}

	// 5. memory.capture.transcript incremental poll returns empty after last seen event, then new events when added.
	poll1Req, _ := json.Marshal(ActionRequest{
		ID:      "r_tr_1",
		Type:    "memory.capture.transcript",
		Payload: json.RawMessage(`{"voice_session_id":"vs_1","capture_id":"vc_1","after_event_id":"ve_1"}`),
	})
	rawPoll1, err := rt.Dispatch(poll1Req)
	if err != nil {
		t.Fatalf("memory.capture.transcript poll1: %v (%s)", err, string(rawPoll1))
	}
	var poll1Resp struct {
		OK   bool                          `json:"ok"`
		Data VoiceCaptureTranscriptPollDTO `json:"data"`
	}
	if err := json.Unmarshal(rawPoll1, &poll1Resp); err != nil {
		t.Fatalf("unmarshal poll1Resp: %v", err)
	}
	if !poll1Resp.OK || !poll1Resp.Data.Incremental || poll1Resp.Data.Reset || len(poll1Resp.Data.Items) != 0 {
		t.Fatalf("expected empty incremental delta after ve_1, got %+v", poll1Resp.Data)
	}

	// Append a new transcript line on the fake server and poll again.
	c2 := srv.C2State()
	c2.VoiceTranscripts = append(c2.VoiceTranscripts, api.VoiceTranscriptEvent{
		ID: "vt_2", EventID: "ve_2", VoiceSessionID: "vs_1", Kind: "final", Lane: "remote",
		Text: "Second transcript line.", StartOffsetMs: 4500, EndOffsetMs: 7000,
		AcceptedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC(),
	})
	rawPoll2, err := rt.Dispatch(poll1Req)
	if err != nil {
		t.Fatalf("memory.capture.transcript poll2: %v (%s)", err, string(rawPoll2))
	}
	var poll2Resp struct {
		OK   bool                          `json:"ok"`
		Data VoiceCaptureTranscriptPollDTO `json:"data"`
	}
	if err := json.Unmarshal(rawPoll2, &poll2Resp); err != nil {
		t.Fatalf("unmarshal poll2Resp: %v", err)
	}
	if !poll2Resp.OK || !poll2Resp.Data.Incremental || len(poll2Resp.Data.Items) != 1 || poll2Resp.Data.Items[0].EventID != "ve_2" {
		t.Fatalf("expected incremental ve_2 item, got %+v", poll2Resp.Data)
	}

	// 6. memory.capture.ask + memory.capture.sendQuestionTask
	askReq, _ := json.Marshal(ActionRequest{
		ID:      "r_ask",
		Type:    "memory.capture.ask",
		Payload: json.RawMessage(`{"capture_id":"vc_1","question":"Who owns QA?"}`),
	})
	rawAsk, err := rt.Dispatch(askReq)
	if err != nil {
		t.Fatalf("memory.capture.ask: %v (%s)", err, string(rawAsk))
	}
	var askResp struct {
		OK   bool                          `json:"ok"`
		Data VoiceCaptureQuestionResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawAsk, &askResp); err != nil {
		t.Fatalf("unmarshal askResp: %v", err)
	}
	if !askResp.OK || !askResp.Data.Question.Answered || askResp.Data.Question.ID == "" {
		t.Fatalf("unexpected ask response: %+v", askResp)
	}

	taskPayload, _ := json.Marshal(map[string]string{
		"capture_id":  "vc_1",
		"question_id": askResp.Data.Question.ID,
	})
	taskReq, _ := json.Marshal(ActionRequest{ID: "r_task", Type: "memory.capture.sendQuestionTask", Payload: taskPayload})
	rawTask, err := rt.Dispatch(taskReq)
	if err != nil {
		t.Fatalf("memory.capture.sendQuestionTask: %v (%s)", err, string(rawTask))
	}
	var taskResp struct {
		OK   bool                          `json:"ok"`
		Data VoiceCaptureQuestionResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawTask, &taskResp); err != nil {
		t.Fatalf("unmarshal taskResp: %v", err)
	}
	if !taskResp.OK || taskResp.Data.Question.TaskTitle == nil || *taskResp.Data.Question.TaskTitle == "" {
		t.Fatalf("expected task_title after sendQuestionTask, got %+v", taskResp.Data)
	}

	// 7. memory.capture.retry clears gaps, memory.capture.stop marks completed.
	retryReq, _ := json.Marshal(ActionRequest{
		ID:      "r_retry",
		Type:    "memory.capture.retry",
		Payload: json.RawMessage(`{"capture_id":"vc_1"}`),
	})
	rawRetry, err := rt.Dispatch(retryReq)
	if err != nil {
		t.Fatalf("memory.capture.retry: %v (%s)", err, string(rawRetry))
	}
	var retryResp struct {
		OK   bool                    `json:"ok"`
		Data VoiceCaptureMutationDTO `json:"data"`
	}
	if err := json.Unmarshal(rawRetry, &retryResp); err != nil {
		t.Fatalf("unmarshal retryResp: %v", err)
	}
	if !retryResp.OK || retryResp.Data.Capture.GapCount != 0 {
		t.Fatalf("expected gap_count=0 after retry, got %+v", retryResp.Data)
	}

	stopReq, _ := json.Marshal(ActionRequest{
		ID:      "r_stop",
		Type:    "memory.capture.stop",
		Payload: json.RawMessage(`{"capture_id":"vc_1"}`),
	})
	rawStop, err := rt.Dispatch(stopReq)
	if err != nil {
		t.Fatalf("memory.capture.stop: %v (%s)", err, string(rawStop))
	}
	var stopResp struct {
		OK   bool                    `json:"ok"`
		Data VoiceCaptureMutationDTO `json:"data"`
	}
	if err := json.Unmarshal(rawStop, &stopResp); err != nil {
		t.Fatalf("unmarshal stopResp: %v", err)
	}
	if !stopResp.OK || stopResp.Data.Capture.Status != "completed" {
		t.Fatalf("expected completed capture after stop, got %+v", stopResp.Data)
	}

	// 8. memory.capture.audio downloads & caches file to media cache.
	audioReq1, _ := json.Marshal(ActionRequest{
		ID:      "r_audio_1",
		Type:    "memory.capture.audio",
		Payload: json.RawMessage(`{"version_id":"dv_rec_1"}`),
	})
	rawAudio1, err := rt.Dispatch(audioReq1)
	if err != nil {
		t.Fatalf("memory.capture.audio: %v (%s)", err, string(rawAudio1))
	}
	var audioResp1 struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	if err := json.Unmarshal(rawAudio1, &audioResp1); err != nil {
		t.Fatalf("unmarshal audioResp1: %v", err)
	}
	if !audioResp1.OK || audioResp1.Data.Cached || audioResp1.Data.Path == "" || audioResp1.Data.Mime != "audio/ogg" || !strings.HasSuffix(audioResp1.Data.Path, ".ogg") {
		t.Fatalf("unexpected first audio fetch: %+v", audioResp1)
	}
	if _, statErr := os.Stat(audioResp1.Data.Path); statErr != nil {
		t.Fatalf("cached audio file missing: %v", statErr)
	}

	// Second call hits cache.
	rawAudio2, err := rt.Dispatch(audioReq1)
	if err != nil {
		t.Fatalf("memory.capture.audio cached: %v (%s)", err, string(rawAudio2))
	}
	var audioResp2 struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	if err := json.Unmarshal(rawAudio2, &audioResp2); err != nil {
		t.Fatalf("unmarshal audioResp2: %v", err)
	}
	if !audioResp2.OK || !audioResp2.Data.Cached || audioResp2.Data.Path != audioResp1.Data.Path {
		t.Fatalf("expected cached audio hit, got %+v", audioResp2)
	}

	// force_refresh bypasses cache and re-downloads.
	audioReqForce, _ := json.Marshal(ActionRequest{
		ID:      "r_audio_3",
		Type:    "memory.capture.audio",
		Payload: json.RawMessage(`{"version_id":"dv_rec_1","force_refresh":true}`),
	})
	rawAudio3, err := rt.Dispatch(audioReqForce)
	if err != nil {
		t.Fatalf("memory.capture.audio force_refresh: %v (%s)", err, string(rawAudio3))
	}
	var audioResp3 struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	if err := json.Unmarshal(rawAudio3, &audioResp3); err != nil {
		t.Fatalf("unmarshal audioResp3: %v", err)
	}
	if !audioResp3.OK || audioResp3.Data.Cached {
		t.Fatalf("expected fresh download on force_refresh, got %+v", audioResp3)
	}
}

func TestWikiMemoryDemoModeActions(t *testing.T) {
	t.Parallel()
	rt := startDemoWikiMemoryRuntime(t)

	// Wiki load + refresh + page
	rawLoad, err := rt.Dispatch([]byte(`{"id":"d1","type":"wiki.load"}`))
	if err != nil {
		t.Fatalf("demo wiki.load: %v (%s)", err, string(rawLoad))
	}
	var loadResp struct {
		OK   bool              `json:"ok"`
		Data WikiLoadResultDTO `json:"data"`
	}
	_ = json.Unmarshal(rawLoad, &loadResp)
	if !loadResp.OK || !loadResp.Data.Demo || loadResp.Data.Graph == nil || len(loadResp.Data.Graph.Nodes) < 5 {
		t.Fatalf("unexpected demo wiki.load: %+v", loadResp)
	}

	rawRef, err := rt.Dispatch([]byte(`{"id":"d2","type":"wiki.refresh"}`))
	if err != nil {
		t.Fatalf("demo wiki.refresh: %v (%s)", err, string(rawRef))
	}
	var refResp struct {
		OK   bool              `json:"ok"`
		Data WikiLoadResultDTO `json:"data"`
	}
	_ = json.Unmarshal(rawRef, &refResp)
	if !refResp.OK || !refResp.Data.Refreshed || refResp.Data.Wiki.PublishedGeneration <= loadResp.Data.Wiki.PublishedGeneration {
		t.Fatalf("expected bumped generation in demo wiki.refresh: %+v", refResp)
	}

	rawPage, err := rt.Dispatch([]byte(`{"id":"d3","type":"wiki.page","payload":{"node_id":"projects/hybrid-v2"}}`))
	if err != nil {
		t.Fatalf("demo wiki.page: %v (%s)", err, string(rawPage))
	}
	var pageResp struct {
		OK   bool              `json:"ok"`
		Data WikiPageResultDTO `json:"data"`
	}
	_ = json.Unmarshal(rawPage, &pageResp)
	if !pageResp.OK || !pageResp.Data.FromPreview || len(pageResp.Data.Neighbors) == 0 {
		t.Fatalf("unexpected demo wiki.page: %+v", pageResp)
	}

	// Memory list + entry + capture + transcript poll + ask + sendQuestionTask + retry + stop + wav audio
	rawMem, err := rt.Dispatch([]byte(`{"id":"d4","type":"memory.list"}`))
	if err != nil {
		t.Fatalf("demo memory.list: %v (%s)", err, string(rawMem))
	}
	var memResp struct {
		OK   bool                `json:"ok"`
		Data MemoryListResultDTO `json:"data"`
	}
	_ = json.Unmarshal(rawMem, &memResp)
	if !memResp.OK || !memResp.Data.Demo || len(memResp.Data.Items) < 3 || memResp.Data.ActiveCapture == nil {
		t.Fatalf("unexpected demo memory.list: %+v", memResp)
	}

	rawCap, err := rt.Dispatch([]byte(`{"id":"d5","type":"memory.capture.get","payload":{"capture_id":"vc_demo_1"}}`))
	if err != nil {
		t.Fatalf("demo memory.capture.get: %v (%s)", err, string(rawCap))
	}
	var capResp struct {
		OK   bool                  `json:"ok"`
		Data VoiceCaptureDetailDTO `json:"data"`
	}
	_ = json.Unmarshal(rawCap, &capResp)
	if !capResp.OK || len(capResp.Data.Transcripts) < 3 || len(capResp.Data.Questions) < 2 {
		t.Fatalf("unexpected demo capture.get: %+v", capResp)
	}

	// Incremental transcript poll advances scripted demo line.
	rawPoll, err := rt.Dispatch([]byte(`{"id":"d6","type":"memory.capture.transcript","payload":{"capture_id":"vc_demo_1","after_event_id":"ve_demo_3"}}`))
	if err != nil {
		t.Fatalf("demo transcript poll: %v (%s)", err, string(rawPoll))
	}
	var pollResp struct {
		OK   bool                          `json:"ok"`
		Data VoiceCaptureTranscriptPollDTO `json:"data"`
	}
	_ = json.Unmarshal(rawPoll, &pollResp)
	if !pollResp.OK || !pollResp.Data.Incremental || len(pollResp.Data.Items) != 1 || pollResp.Data.Items[0].EventID != "ve_demo_4" {
		t.Fatalf("expected scripted demo transcript advance ve_demo_4, got %+v", pollResp)
	}

	// Demo audio generates a real RIFF/WAVE file on disk.
	rawAudio, err := rt.Dispatch([]byte(`{"id":"d7","type":"memory.capture.audio","payload":{"version_id":"dv_demo_rec_1"}}`))
	if err != nil {
		t.Fatalf("demo audio: %v (%s)", err, string(rawAudio))
	}
	var audioResp struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	_ = json.Unmarshal(rawAudio, &audioResp)
	if !audioResp.OK || audioResp.Data.Mime != "audio/wav" || audioResp.Data.Bytes < 1000 {
		t.Fatalf("unexpected demo audio: %+v", audioResp)
	}
	wavBytes, readErr := os.ReadFile(audioResp.Data.Path)
	if readErr != nil || len(wavBytes) < 12 || string(wavBytes[:4]) != "RIFF" || string(wavBytes[8:12]) != "WAVE" {
		t.Fatalf("expected valid RIFF/WAVE header in %q, err=%v", audioResp.Data.Path, readErr)
	}

	// Ask + Send to task + Retry + Stop
	rawAsk, err := rt.Dispatch([]byte(`{"id":"d8","type":"memory.capture.ask","payload":{"capture_id":"vc_demo_1","question":"Next step?"}}`))
	if err != nil {
		t.Fatalf("demo ask: %v (%s)", err, string(rawAsk))
	}
	var askResp struct {
		OK   bool                          `json:"ok"`
		Data VoiceCaptureQuestionResultDTO `json:"data"`
	}
	_ = json.Unmarshal(rawAsk, &askResp)
	if !askResp.OK || !askResp.Data.Question.Answered {
		t.Fatalf("unexpected demo ask: %+v", askResp)
	}

	sendPayload, _ := json.Marshal(map[string]string{"capture_id": "vc_demo_1", "question_id": askResp.Data.Question.ID})
	sendReq, _ := json.Marshal(ActionRequest{ID: "d9", Type: "memory.capture.sendQuestionTask", Payload: sendPayload})
	if raw, sErr := rt.Dispatch(sendReq); sErr != nil || !strings.Contains(string(raw), "Follow-up:") {
		t.Fatalf("demo sendQuestionTask failed: err=%v raw=%s", sErr, string(raw))
	}
	if raw, rErr := rt.Dispatch([]byte(`{"id":"d10","type":"memory.capture.retry","payload":{"capture_id":"vc_demo_1"}}`)); rErr != nil || !strings.Contains(string(raw), `"gap_count":0`) {
		t.Fatalf("demo retry failed: err=%v raw=%s", rErr, string(raw))
	}
	if raw, sErr := rt.Dispatch([]byte(`{"id":"d11","type":"memory.capture.stop","payload":{"capture_id":"vc_demo_1"}}`)); sErr != nil || !strings.Contains(string(raw), `"status":"completed"`) {
		t.Fatalf("demo stop failed: err=%v raw=%s", sErr, string(raw))
	}
}

func TestWikiMemoryValidationAndDisconnectedErrors(t *testing.T) {
	t.Parallel()
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	invalidCases := []struct {
		action  string
		payload string
	}{
		{"wiki.page", `{}`},
		{"memory.entry", `{}`},
		{"memory.capture.get", `{}`},
		{"memory.capture.transcript", `{}`},
		{"memory.capture.transcript", `{"voice_session_id":"vs_1","after_id":"segment_1"}`},
		{"memory.capture.transcript", `{"voice_session_id":"vs_1","after_updated_at":"2026-12-01T10:00:00Z"}`},
		{"memory.capture.stop", `{}`},
		{"memory.capture.retry", `{}`},
		{"memory.capture.ask", `{"capture_id":"vc_1","question":"  "}`},
		{"memory.capture.sendQuestionTask", `{"capture_id":"vc_1"}`},
		{"memory.capture.audio", `{}`},
	}
	for _, tc := range invalidCases {
		req, _ := json.Marshal(ActionRequest{ID: "r_inv", Type: tc.action, Payload: json.RawMessage(tc.payload)})
		raw, dErr := rt.Dispatch(req)
		if dErr == nil {
			t.Fatalf("%s(%s): expected validation error, got %s", tc.action, tc.payload, string(raw))
		}
		var env ActionResponse
		_ = json.Unmarshal(raw, &env)
		if env.OK || env.Code != "INVALID_PAYLOAD" {
			t.Fatalf("%s(%s): expected INVALID_PAYLOAD, got %+v", tc.action, tc.payload, env)
		}
	}

	disconnectedCases := []struct {
		action  string
		payload string
	}{
		{"wiki.load", `{}`},
		{"wiki.refresh", `{}`},
		{"wiki.page", `{"node_id":"projects/a"}`},
		{"memory.list", `{}`},
		{"memory.entry", `{"entry_id":"mem_1"}`},
		{"memory.capture.get", `{"capture_id":"vc_1"}`},
		{"memory.capture.transcript", `{"voice_session_id":"vs_1"}`},
		{"memory.capture.stop", `{"capture_id":"vc_1"}`},
		{"memory.capture.retry", `{"capture_id":"vc_1"}`},
		{"memory.capture.ask", `{"capture_id":"vc_1","question":"hi?"}`},
		{"memory.capture.sendQuestionTask", `{"capture_id":"vc_1","question_id":"q_1"}`},
		{"memory.capture.audio", `{"version_id":"dv_1"}`},
	}
	for _, tc := range disconnectedCases {
		req, _ := json.Marshal(ActionRequest{ID: "r_disc", Type: tc.action, Payload: json.RawMessage(tc.payload)})
		raw, dErr := rt.Dispatch(req)
		if dErr == nil {
			t.Fatalf("%s disconnected: expected error, got %s", tc.action, string(raw))
		}
		var env ActionResponse
		_ = json.Unmarshal(raw, &env)
		if env.OK || env.Code != "NOT_CONNECTED" {
			t.Fatalf("%s disconnected: expected NOT_CONNECTED, got %+v", tc.action, env)
		}
	}
}
