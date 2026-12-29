package corebridge

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

// waitInitialOutboxDrainsSettled waits until the initial SSE stream reaches
// StateConnected and all initial-connect background outbox drains finish so
// subsequent explicit flush assertions do not race with initial-connect drains.
func waitInitialOutboxDrainsSettled(t *testing.T, rt *Runtime) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for rt.store.Snapshot().SSEState != realtime.StateConnected {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for initial SSE StateConnected (got %q)", rt.store.Snapshot().SSEState)
		}
		time.Sleep(5 * time.Millisecond)
	}
	waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := rt.store.WaitBackgroundDrains(waitCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains: %v", err)
	}
}

func startCompanionConnectedRuntime(t *testing.T) (*Runtime, *testutil.FakeServer, string) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()
	srv.SeedPinnedWidgetFixtures()

	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: cacheDir,
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginResp, _, err := dispatchCompanionAction(t, rt, "auth.loginDirect", map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	if err != nil || !loginResp.OK {
		t.Fatalf("auth.loginDirect failed: err=%v resp=%+v", err, loginResp)
	}
	return rt, srv, cacheDir
}

func startCompanionDemoRuntime(t *testing.T) (*Runtime, string) {
	t.Helper()
	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: cacheDir,
		Platform: "android",
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions demo: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	return rt, cacheDir
}

func startCompanionOfflineRuntime(t *testing.T) (*Runtime, string) {
	t.Helper()
	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: cacheDir,
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions offline: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	return rt, cacheDir
}

func dispatchCompanionAction(t *testing.T, rt *Runtime, typ string, payload any) (ActionResponse, json.RawMessage, error) {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		var err error
		rawPayload, err = json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal %s payload: %v", typ, err)
		}
	}
	req, _ := json.Marshal(ActionRequest{ID: typ, Type: typ, Payload: rawPayload})
	out, dErr := rt.Dispatch(req)
	var env struct {
		V       int             `json:"v"`
		ID      string          `json:"id,omitempty"`
		OK      bool            `json:"ok"`
		Rev     uint64          `json:"rev"`
		Code    string          `json:"code,omitempty"`
		Message string          `json:"message,omitempty"`
		Data    json.RawMessage `json:"data,omitempty"`
	}
	if err := json.Unmarshal(out, &env); err != nil {
		t.Fatalf("%s: unmarshal response envelope: %v (%s)", typ, err, string(out))
	}
	return ActionResponse{
		V:       env.V,
		ID:      env.ID,
		OK:      env.OK,
		Rev:     env.Rev,
		Code:    env.Code,
		Message: env.Message,
	}, env.Data, dErr
}

func TestBriefingActionsConnectedHost(t *testing.T) {
	t.Parallel()
	rt, srv, cacheDir := startCompanionConnectedRuntime(t)

	// 1. briefing.latest when no session generated yet returns context with nil session.
	resp, raw, err := dispatchCompanionAction(t, rt, "briefing.latest", nil)
	if err != nil || !resp.OK {
		t.Fatalf("briefing.latest initial failed: %v (%+v)", err, resp)
	}
	var latest BriefingLatestResultDTO
	if err := json.Unmarshal(raw, &latest); err != nil {
		t.Fatalf("decode latest: %v", err)
	}
	if latest.Context == nil || latest.Context.DateLabel == "" {
		t.Fatalf("expected briefing context, got %+v", latest)
	}
	if latest.Session != nil {
		t.Fatalf("expected nil session before generation, got %+v", latest.Session)
	}

	// 2. briefing.generate creates a duo briefing session.
	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.generate", map[string]any{
		"style":               "duo",
		"target_duration_sec": 180,
		"synthesize_audio":    true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("briefing.generate failed: %v (%+v)", err, resp)
	}
	var gen BriefingGenerateResultDTO
	if err := json.Unmarshal(raw, &gen); err != nil {
		t.Fatalf("decode generate: %v", err)
	}
	if gen.Session.Manifest.ID == "" || len(gen.Session.Manifest.Chapters) < 2 {
		t.Fatalf("unexpected generated manifest: %+v", gen.Session.Manifest)
	}
	briefingID := gen.Session.Manifest.ID

	// 3. briefing.chapterAudio downloads chapter WAV, stores atomically under cache_dir/media/, and caches.
	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.chapterAudio", map[string]any{
		"briefing_id":   briefingID,
		"chapter_index": 0,
	})
	if err != nil || !resp.OK {
		t.Fatalf("briefing.chapterAudio 1 failed: %v (%+v)", err, resp)
	}
	var audio1 BriefingChapterAudioDTO
	if err := json.Unmarshal(raw, &audio1); err != nil {
		t.Fatalf("decode audio1: %v", err)
	}
	if audio1.Cached || audio1.Mime != "audio/wav" || audio1.Bytes < 44 {
		t.Fatalf("unexpected audio1: %+v", audio1)
	}
	if !strings.HasPrefix(audio1.Path, filepath.Join(cacheDir, "media")) {
		t.Fatalf("expected audio path under cache_dir/media, got %q", audio1.Path)
	}
	rawBytes, readErr := os.ReadFile(audio1.Path)
	if readErr != nil || !isValidRIFFWAV(rawBytes) {
		t.Fatalf("cached chapter audio invalid WAV: err=%v len=%d", readErr, len(rawBytes))
	}

	// Repeat returns cached=true at same path.
	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.chapterAudio", map[string]any{
		"briefing_id":   briefingID,
		"chapter_index": 0,
	})
	if err != nil || !resp.OK {
		t.Fatalf("briefing.chapterAudio 2 failed: %v (%+v)", err, resp)
	}
	var audio2 BriefingChapterAudioDTO
	if err := json.Unmarshal(raw, &audio2); err != nil {
		t.Fatalf("decode audio2: %v", err)
	}
	if !audio2.Cached || audio2.Path != audio1.Path {
		t.Fatalf("expected cached hit on repeat chapterAudio, got %+v", audio2)
	}

	// 4. briefing.control dispatches rate and chapter commands.
	rate := 1.5
	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.control", map[string]any{
		"briefing_id":   briefingID,
		"action":        "rate",
		"playback_rate": rate,
	})
	if err != nil || !resp.OK {
		t.Fatalf("briefing.control rate failed: %v (%+v)", err, resp)
	}
	var ctrl BriefingControlResultDTO
	if err := json.Unmarshal(raw, &ctrl); err != nil {
		t.Fatalf("decode control: %v", err)
	}
	if ctrl.Playback.PlaybackRate != 1.5 {
		t.Fatalf("expected playback rate 1.5, got %+v", ctrl.Playback)
	}

	badCtrl, _, _ := dispatchCompanionAction(t, rt, "briefing.control", map[string]any{
		"briefing_id": briefingID,
		"action":      "explode",
	})
	if badCtrl.OK || badCtrl.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for unsupported control action, got %+v", badCtrl)
	}

	// 5. briefing.bargeIn submits question and caches optional ack audio.
	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.bargeIn", map[string]any{
		"briefing_id":   briefingID,
		"chapter_title": gen.Session.Manifest.Chapters[0].Title,
		"utterance":     "Can Scout draft the release notes?",
		"include_audio": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("briefing.bargeIn failed: %v (%+v)", err, resp)
	}
	var barge BriefingBargeInResultDTO
	if err := json.Unmarshal(raw, &barge); err != nil {
		t.Fatalf("decode bargeIn: %v", err)
	}
	if barge.RoomID == "" || barge.AcknowledgementText == "" || barge.AudioPath == "" {
		t.Fatalf("unexpected bargeIn response: %+v", barge)
	}
	if reqs := srv.SnapshotBriefingBargeInRequests(); len(reqs) != 1 || reqs[0].Utterance != "Can Scout draft the release notes?" {
		t.Fatalf("unexpected recorded barge-in requests: %+v", reqs)
	}
}

func TestQuickTalkTranscribeConfinementAndSubmitOfflineFallback(t *testing.T) {
	t.Parallel()
	rt, srv, cacheDir := startCompanionConnectedRuntime(t)

	// 1. Valid WAV staged inside cache_dir/quicktalk/ succeeds.
	qtDir := filepath.Join(cacheDir, "quicktalk")
	if err := os.MkdirAll(qtDir, 0o700); err != nil {
		t.Fatalf("mkdir quicktalk: %v", err)
	}
	wavPath := filepath.Join(qtDir, "clip.wav")
	if err := os.WriteFile(wavPath, synthesizeDemoToneWAV(16000, 400), 0o600); err != nil {
		t.Fatalf("write wav: %v", err)
	}

	resp, raw, err := dispatchCompanionAction(t, rt, "quicktalk.transcribe", map[string]any{
		"path":     wavPath,
		"language": "en",
	})
	if err != nil || !resp.OK {
		t.Fatalf("quicktalk.transcribe failed: %v (%+v)", err, resp)
	}
	var tr QuickTalkTranscribeResultDTO
	if err := json.Unmarshal(raw, &tr); err != nil {
		t.Fatalf("decode transcribe: %v", err)
	}
	if tr.Transcript == "" {
		t.Fatalf("expected non-empty transcript, got %+v", tr)
	}

	// 2. Path outside cache_dir/data_dir rejected with INVALID_PATH.
	outsideDir := t.TempDir()
	outsideWAV := filepath.Join(outsideDir, "outside.wav")
	if err := os.WriteFile(outsideWAV, synthesizeDemoToneWAV(16000, 200), 0o600); err != nil {
		t.Fatalf("write outside wav: %v", err)
	}
	escResp, _, _ := dispatchCompanionAction(t, rt, "quicktalk.transcribe", map[string]any{"path": outsideWAV})
	if escResp.OK || escResp.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for outside file, got %+v", escResp)
	}

	// 3. Symlink inside cache_dir escaping to outside file rejected with INVALID_PATH.
	linkPath := filepath.Join(qtDir, "escape-link.wav")
	if err := os.Symlink(outsideWAV, linkPath); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	symResp, _, _ := dispatchCompanionAction(t, rt, "quicktalk.transcribe", map[string]any{"path": linkPath})
	if symResp.OK || symResp.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for escaping symlink, got %+v", symResp)
	}

	// 4. Directory path rejected with INVALID_PATH.
	dirResp, _, _ := dispatchCompanionAction(t, rt, "quicktalk.transcribe", map[string]any{"path": qtDir})
	if dirResp.OK || dirResp.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for directory, got %+v", dirResp)
	}

	// 5. Non-WAV file inside cache_dir rejected with INVALID_PAYLOAD.
	badWav := filepath.Join(qtDir, "notwav.wav")
	if err := os.WriteFile(badWav, []byte("not-a-valid-riff-wave-file-payload-at-all-1234567890"), 0o600); err != nil {
		t.Fatalf("write bad wav: %v", err)
	}
	badResp, _, _ := dispatchCompanionAction(t, rt, "quicktalk.transcribe", map[string]any{"path": badWav})
	if badResp.OK || badResp.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for corrupt wav, got %+v", badResp)
	}

	// 6. Online quicktalk.submit returns synchronous answer + cached audio.
	resp, raw, err = dispatchCompanionAction(t, rt, "quicktalk.submit", map[string]any{
		"utterance":     "Are CI checks green?",
		"source":        "mobile",
		"include_audio": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("quicktalk.submit online failed: %v (%+v)", err, resp)
	}
	var sub QuickTalkSubmitResultDTO
	if err := json.Unmarshal(raw, &sub); err != nil {
		t.Fatalf("decode submit: %v", err)
	}
	if sub.Status != api.QuickAskStatusAnswered || sub.OfflineQueued || sub.ReplyText == "" || sub.RoomID == "" {
		t.Fatalf("unexpected online submit result: %+v", sub)
	}
	if sub.AudioPath == "" {
		t.Fatalf("expected cached reply audio path, got %+v", sub)
	}

	// 7. Unreachable host (503) falls back to QueueQuickAsk and appears in quicktalk.pending.
	waitInitialOutboxDrainsSettled(t, rt)
	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) {
		st.FailQuickAskStatus = http.StatusServiceUnavailable
	})
	resp, raw, err = dispatchCompanionAction(t, rt, "quicktalk.submit", map[string]any{
		"utterance": "Queue this while Mac sleeps",
		"source":    "mobile",
	})
	if err != nil || !resp.OK {
		t.Fatalf("quicktalk.submit offline fallback failed: %v (%+v)", err, resp)
	}
	var queued QuickTalkSubmitResultDTO
	if err := json.Unmarshal(raw, &queued); err != nil {
		t.Fatalf("decode queued submit: %v", err)
	}
	if !queued.OfflineQueued || queued.Status != api.QuickAskStatusQueued || queued.PendingCount < 1 {
		t.Fatalf("expected offline_queued=true pending>=1, got %+v", queued)
	}

	resp, raw, err = dispatchCompanionAction(t, rt, "quicktalk.pending", nil)
	if err != nil || !resp.OK {
		t.Fatalf("quicktalk.pending failed: %v (%+v)", err, resp)
	}
	var pend QuickTalkPendingResultDTO
	if err := json.Unmarshal(raw, &pend); err != nil {
		t.Fatalf("decode pending: %v", err)
	}
	if pend.Count != 1 || len(pend.Items) != 1 || pend.Items[0].Utterance != "Queue this while Mac sleeps" {
		t.Fatalf("unexpected pending queue: %+v", pend)
	}

	// 8. Re-enable server and flush queue.
	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) {
		st.FailQuickAskStatus = 0
	})
	resp, raw, err = dispatchCompanionAction(t, rt, "quicktalk.flush", nil)
	if err != nil || !resp.OK {
		t.Fatalf("quicktalk.flush failed: %v (%+v)", err, resp)
	}
	var flushed QuickTalkFlushResultDTO
	if err := json.Unmarshal(raw, &flushed); err != nil {
		t.Fatalf("decode flush: %v", err)
	}
	if flushed.Flushed != 1 || flushed.Remaining != 0 || len(flushed.Items) != 0 {
		t.Fatalf("unexpected flush result: %+v", flushed)
	}
	recordedAsks := srv.SnapshotQuickAskRequests()
	recordedKeys := srv.SnapshotQuickAskIdempotencyKeys()
	if len(recordedAsks) != 2 || recordedAsks[1].Utterance != "Queue this while Mac sleeps" ||
		len(recordedKeys) != 2 || recordedKeys[1] != pend.Items[0].IdempotencyKey {
		t.Fatalf("unexpected flushed server delivery: asks=%+v keys=%v wantKey=%q", recordedAsks, recordedKeys, pend.Items[0].IdempotencyKey)
	}

	// 9. A runtime without a host cannot claim reliable offline delivery.
	offRT, _ := startCompanionOfflineRuntime(t)
	offResp, _, err := dispatchCompanionAction(t, offRT, "quicktalk.submit", map[string]any{
		"utterance": "Ask while disconnected",
	})
	if err == nil || offResp.OK || offResp.Code != "ACTION_FAILED" {
		t.Fatalf("expected disconnected submit to fail, got %+v", offResp)
	}
}

func TestPinnedCardsActionsConnectedHost(t *testing.T) {
	t.Parallel()
	rt, _, _ := startCompanionConnectedRuntime(t)

	// 1. pinned.list returns seeded fixtures.
	resp, raw, err := dispatchCompanionAction(t, rt, "pinned.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("pinned.list failed: %v (%+v)", err, resp)
	}
	var list PinnedWidgetListResultDTO
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(list.Items) != 3 || list.DesktopPinnedCount != 2 {
		t.Fatalf("expected 3 seeded widgets (2 desktop), got %+v", list)
	}

	// 2. pinned.create creates card with default minimal HTML and semantic metrics.
	resp, raw, err = dispatchCompanionAction(t, rt, "pinned.create", map[string]any{
		"title":          "Build Health",
		"headline":       "Nightly build pipeline status",
		"source_room_id": "room_general",
		"size_preset":    "wide",
		"desktop_pinned": true,
		"metrics": []map[string]any{
			{"label": "Pass Rate", "value": "99.4%", "tone": "positive"},
			{"label": "Flakes", "value": "1", "tone": "warning"},
		},
	})
	if err != nil || !resp.OK {
		t.Fatalf("pinned.create failed: %v (%+v)", err, resp)
	}
	var created PinnedWidgetMutationResultDTO
	if err := json.Unmarshal(raw, &created); err != nil {
		t.Fatalf("decode created: %v", err)
	}
	if created.Widget.ID == "" || created.Widget.SizePreset != "wide" || !created.Widget.DesktopPinned || len(created.Widget.SummaryJSON.Metrics) != 2 {
		t.Fatalf("unexpected created widget: %+v", created.Widget)
	}
	if len(created.List.Items) != 4 || created.List.DesktopPinnedCount != 3 {
		t.Fatalf("unexpected list after create: %+v", created.List)
	}

	// 3. pinned.update edits title, headline, size preset, desktop pin while preserving metrics.
	resp, raw, err = dispatchCompanionAction(t, rt, "pinned.update", map[string]any{
		"widget_id":      created.Widget.ID,
		"title":          "Build Health v2",
		"headline":       "Updated nightly pipeline",
		"size_preset":    "compact",
		"desktop_pinned": false,
	})
	if err != nil || !resp.OK {
		t.Fatalf("pinned.update failed: %v (%+v)", err, resp)
	}
	var updated PinnedWidgetMutationResultDTO
	if err := json.Unmarshal(raw, &updated); err != nil {
		t.Fatalf("decode updated: %v", err)
	}
	if updated.Widget.Title != "Build Health v2" || updated.Widget.SizePreset != "compact" || updated.Widget.DesktopPinned {
		t.Fatalf("unexpected updated widget: %+v", updated.Widget)
	}
	if len(updated.Widget.SummaryJSON.Metrics) != 2 {
		t.Fatalf("expected existing metrics preserved on headline update, got %+v", updated.Widget.SummaryJSON)
	}
	if updated.List.DesktopPinnedCount != 2 {
		t.Fatalf("expected desktop count 2 after unpin, got %d", updated.List.DesktopPinnedCount)
	}

	// 4. pinned.delete removes the card.
	resp, raw, err = dispatchCompanionAction(t, rt, "pinned.delete", map[string]any{
		"widget_id": created.Widget.ID,
	})
	if err != nil || !resp.OK {
		t.Fatalf("pinned.delete failed: %v (%+v)", err, resp)
	}
	var deleted PinnedWidgetDeleteResultDTO
	if err := json.Unmarshal(raw, &deleted); err != nil {
		t.Fatalf("decode deleted: %v", err)
	}
	if deleted.DeletedID != created.Widget.ID || len(deleted.List.Items) != 3 {
		t.Fatalf("unexpected delete response: %+v", deleted)
	}
}

func TestCompanionSurfacesDemoModeAndRaceSafety(t *testing.T) {
	t.Parallel()
	rt, cacheDir := startCompanionDemoRuntime(t)

	// Briefing demo flow
	resp, raw, err := dispatchCompanionAction(t, rt, "briefing.latest", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo briefing.latest failed: %v (%+v)", err, resp)
	}
	var latest BriefingLatestResultDTO
	if err := json.Unmarshal(raw, &latest); err != nil {
		t.Fatalf("decode demo latest: %v", err)
	}
	if !latest.Demo || latest.Session == nil || len(latest.Session.Manifest.Chapters) != 3 {
		t.Fatalf("unexpected demo latest: %+v", latest)
	}

	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.generate", map[string]any{"style": "solo"})
	if err != nil || !resp.OK {
		t.Fatalf("demo briefing.generate failed: %v (%+v)", err, resp)
	}
	var gen BriefingGenerateResultDTO
	if err := json.Unmarshal(raw, &gen); err != nil {
		t.Fatalf("decode demo gen: %v", err)
	}
	if !gen.Demo || gen.Session.Manifest.Style != "solo" {
		t.Fatalf("unexpected demo solo briefing: %+v", gen)
	}

	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.chapterAudio", map[string]any{
		"briefing_id":   gen.Session.Manifest.ID,
		"chapter_index": 1,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo briefing.chapterAudio failed: %v (%+v)", err, resp)
	}
	var chAudio BriefingChapterAudioDTO
	if err := json.Unmarshal(raw, &chAudio); err != nil {
		t.Fatalf("decode demo chapterAudio: %v", err)
	}
	data, readErr := os.ReadFile(chAudio.Path)
	if readErr != nil || !isValidRIFFWAV(data) {
		t.Fatalf("expected playable demo WAV at %q, err=%v len=%d", chAudio.Path, readErr, len(data))
	}

	resp, raw, err = dispatchCompanionAction(t, rt, "briefing.bargeIn", map[string]any{
		"briefing_id":   gen.Session.Manifest.ID,
		"chapter_title": "Calendar & Decisions",
		"utterance":     "Move the 14:30 review by 15 minutes",
		"include_audio": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo briefing.bargeIn failed: %v (%+v)", err, resp)
	}
	var barge BriefingBargeInResultDTO
	if err := json.Unmarshal(raw, &barge); err != nil {
		t.Fatalf("decode demo bargeIn: %v", err)
	}
	if !barge.Demo || barge.RoomID != "room_scout" || barge.AudioPath == "" {
		t.Fatalf("unexpected demo bargeIn: %+v", barge)
	}

	// QuickTalk demo flow
	qtDir := filepath.Join(cacheDir, "quicktalk")
	_ = os.MkdirAll(qtDir, 0o700)
	clipPath := filepath.Join(qtDir, "demo.wav")
	_ = os.WriteFile(clipPath, synthesizeDemoToneWAV(16000, 600), 0o600)

	resp, raw, err = dispatchCompanionAction(t, rt, "quicktalk.transcribe", map[string]any{"path": clipPath})
	if err != nil || !resp.OK {
		t.Fatalf("demo quicktalk.transcribe failed: %v (%+v)", err, resp)
	}
	var tr QuickTalkTranscribeResultDTO
	if err := json.Unmarshal(raw, &tr); err != nil {
		t.Fatalf("decode demo transcribe: %v", err)
	}
	if !tr.Demo || tr.Transcript == "" || tr.DurationMs <= 0 {
		t.Fatalf("unexpected demo transcribe: %+v", tr)
	}

	resp, raw, err = dispatchCompanionAction(t, rt, "quicktalk.submit", map[string]any{
		"utterance":     tr.Transcript,
		"include_audio": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo quicktalk.submit failed: %v (%+v)", err, resp)
	}
	var sub QuickTalkSubmitResultDTO
	if err := json.Unmarshal(raw, &sub); err != nil {
		t.Fatalf("decode demo submit: %v", err)
	}
	if !sub.Demo || sub.RoomID != "room_scout" || sub.ReplyText == "" {
		t.Fatalf("unexpected demo submit: %+v", sub)
	}

	// Pinned cards demo flow + desktop ceiling (3)
	resp, raw, err = dispatchCompanionAction(t, rt, "pinned.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo pinned.list failed: %v (%+v)", err, resp)
	}
	var list PinnedWidgetListResultDTO
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("decode demo pinned.list: %v", err)
	}
	if !list.Demo || len(list.Items) != 3 || list.DesktopPinnedCount != 2 {
		t.Fatalf("unexpected demo pinned.list: %+v", list)
	}

	// Creating 3rd desktop pinned succeeds, 4th rejects with DESKTOP_PIN_LIMIT_REACHED.
	resp, raw, err = dispatchCompanionAction(t, rt, "pinned.create", map[string]any{
		"title":          "Desktop Slot 3",
		"desktop_pinned": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo pinned.create 3rd desktop failed: %v (%+v)", err, resp)
	}
	var mut PinnedWidgetMutationResultDTO
	_ = json.Unmarshal(raw, &mut)

	limitResp, _, _ := dispatchCompanionAction(t, rt, "pinned.create", map[string]any{
		"title":          "Desktop Slot 4",
		"desktop_pinned": true,
	})
	if limitResp.OK || limitResp.Code != "DESKTOP_PIN_LIMIT_REACHED" {
		t.Fatalf("expected DESKTOP_PIN_LIMIT_REACHED, got %+v", limitResp)
	}

	// Concurrent race check across briefing audio, control, quicktalk, and pinned list/update.
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		idx := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, _ = dispatchCompanionAction(t, rt, "briefing.chapterAudio", map[string]any{
				"briefing_id":   gen.Session.Manifest.ID,
				"chapter_index": idx % 3,
			})
			_, _, _ = dispatchCompanionAction(t, rt, "briefing.control", map[string]any{
				"briefing_id":   gen.Session.Manifest.ID,
				"action":        "chapter",
				"chapter_index": idx % 3,
			})
			_, _, _ = dispatchCompanionAction(t, rt, "quicktalk.submit", map[string]any{
				"utterance": "Concurrent ping",
			})
			_, _, _ = dispatchCompanionAction(t, rt, "pinned.list", nil)
		}()
	}
	wg.Wait()

	// Delete the card we created above cleanly.
	delResp, _, err := dispatchCompanionAction(t, rt, "pinned.delete", map[string]any{"widget_id": mut.Widget.ID})
	if err != nil || !delResp.OK {
		t.Fatalf("demo pinned.delete failed: %v (%+v)", err, delResp)
	}
}
