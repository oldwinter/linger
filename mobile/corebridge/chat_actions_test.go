package corebridge

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func startAuthenticatedChatActionsRuntime(t *testing.T) (*Runtime, *testutil.FakeServer, string, string) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	dataDir := t.TempDir()
	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  dataDir,
		CacheDir: cacheDir,
		Platform: "android",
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
	loginReq, _ := json.Marshal(ActionRequest{ID: "login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt, srv, dataDir, cacheDir
}

func dispatchChatJSON(t *testing.T, rt *Runtime, typ string, payload any) (ActionResponse, []byte, error) {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		rawPayload, _ = json.Marshal(payload)
	}
	req, _ := json.Marshal(ActionRequest{ID: typ, Type: typ, Payload: rawPayload})
	rawResp, err := rt.Dispatch(req)
	var env ActionResponse
	if uErr := json.Unmarshal(rawResp, &env); uErr != nil {
		t.Fatalf("%s: unmarshal response: %v (%s)", typ, uErr, string(rawResp))
	}
	return env, rawResp, err
}

func TestChatActionsUploadCancelAndSendWithUploads(t *testing.T) {
	t.Parallel()
	rt, srv, _, cacheDir := startAuthenticatedChatActionsRuntime(t)

	// Stage a valid file inside cacheDir/uploads.
	uploadDir := filepath.Join(cacheDir, "uploads")
	if err := os.MkdirAll(uploadDir, 0o700); err != nil {
		t.Fatalf("mkdir uploads: %v", err)
	}
	stagedPath := filepath.Join(uploadDir, "spec.txt")
	if err := os.WriteFile(stagedPath, []byte("hello attachment"), 0o600); err != nil {
		t.Fatalf("write staged file: %v", err)
	}

	env, raw, err := dispatchChatJSON(t, rt, "rooms.uploadAttachment", map[string]any{
		"room_id":    "room_1",
		"path":       stagedPath,
		"filename":   "spec.txt",
		"media_type": "text/plain",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.uploadAttachment failed: %v (%s)", err, string(raw))
	}
	var upResp struct {
		Data struct {
			Upload struct {
				ID        string `json:"id"`
				Filename  string `json:"filename"`
				MediaType string `json:"media_type"`
			} `json:"upload"`
		} `json:"data"`
	}
	if uErr := json.Unmarshal(raw, &upResp); uErr != nil || upResp.Data.Upload.ID == "" {
		t.Fatalf("unexpected upload response: %s (%v)", string(raw), uErr)
	}
	if upResp.Data.Upload.Filename != "spec.txt" || upResp.Data.Upload.MediaType != "text/plain" {
		t.Fatalf("unexpected upload metadata: %+v", upResp.Data.Upload)
	}
	if !slices.Contains(srv.SnapshotRequestedEndpoints(), "POST /v0/rooms/room_1/message-attachment-uploads") {
		t.Fatalf("expected upload endpoint hit, got %v", srv.SnapshotRequestedEndpoints())
	}

	// Send attachment-only message (empty text, non-empty upload_ids).
	sendEnv, sendRaw, sendErr := dispatchChatJSON(t, rt, "rooms.sendMessage", map[string]any{
		"room_id":    "room_1",
		"text":       "",
		"upload_ids": []string{upResp.Data.Upload.ID},
	})
	if sendErr != nil || !sendEnv.OK {
		t.Fatalf("rooms.sendMessage with upload_ids failed: %v (%s)", sendErr, string(sendRaw))
	}

	// Cancel a pending upload.
	cancelEnv, cancelRaw, cancelErr := dispatchChatJSON(t, rt, "rooms.cancelUpload", map[string]any{
		"room_id":   "room_1",
		"upload_id": upResp.Data.Upload.ID,
	})
	if cancelErr != nil || !cancelEnv.OK {
		t.Fatalf("rooms.cancelUpload failed: %v (%s)", cancelErr, string(cancelRaw))
	}
	if !slices.Contains(srv.SnapshotRequestedEndpoints(), "DELETE /v0/rooms/room_1/message-attachment-uploads/"+upResp.Data.Upload.ID) {
		t.Fatalf("expected cancel upload endpoint hit, got %v", srv.SnapshotRequestedEndpoints())
	}
}

func TestChatActionsUploadPathAndSizeGuards(t *testing.T) {
	t.Parallel()
	rt, _, _, cacheDir := startAuthenticatedChatActionsRuntime(t)

	// 1. File outside cacheDir/dataDir is rejected with INVALID_PATH.
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("outside"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	env, raw, err := dispatchChatJSON(t, rt, "rooms.uploadAttachment", map[string]any{
		"room_id": "room_1",
		"path":    outsideFile,
	})
	if err == nil || env.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for outside file, got code=%q raw=%s err=%v", env.Code, string(raw), err)
	}

	// 2. Symlink inside cacheDir pointing outside is rejected with INVALID_PATH.
	symlinkPath := filepath.Join(cacheDir, "escape.txt")
	if err := os.Symlink(outsideFile, symlinkPath); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	env, raw, err = dispatchChatJSON(t, rt, "rooms.uploadAttachment", map[string]any{
		"room_id": "room_1",
		"path":    symlinkPath,
	})
	if err == nil || env.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for symlink escape, got code=%q raw=%s err=%v", env.Code, string(raw), err)
	}

	// 3. Empty file is rejected with INVALID_PAYLOAD.
	emptyFile := filepath.Join(cacheDir, "empty.txt")
	if err := os.WriteFile(emptyFile, nil, 0o600); err != nil {
		t.Fatalf("write empty file: %v", err)
	}
	env, raw, err = dispatchChatJSON(t, rt, "rooms.uploadAttachment", map[string]any{
		"room_id": "room_1",
		"path":    emptyFile,
	})
	if err == nil || env.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for empty file, got code=%q raw=%s err=%v", env.Code, string(raw), err)
	}

	// 4. Oversized file is rejected with PAYLOAD_TOO_LARGE without reading into memory.
	bigFile := filepath.Join(cacheDir, "huge.bin")
	f, fErr := os.Create(bigFile)
	if fErr != nil {
		t.Fatalf("create big file: %v", fErr)
	}
	if err := f.Truncate(maxAttachmentUploadBytes + 1); err != nil {
		_ = f.Close()
		t.Fatalf("truncate big file: %v", err)
	}
	_ = f.Close()
	env, raw, err = dispatchChatJSON(t, rt, "rooms.uploadAttachment", map[string]any{
		"room_id": "room_1",
		"path":    bigFile,
	})
	if err == nil || env.Code != "PAYLOAD_TOO_LARGE" {
		t.Fatalf("expected PAYLOAD_TOO_LARGE for oversized file, got code=%q raw=%s err=%v", env.Code, string(raw), err)
	}

	// 5. Missing file returns FILE_NOT_FOUND.
	env, raw, err = dispatchChatJSON(t, rt, "rooms.uploadAttachment", map[string]any{
		"room_id": "room_1",
		"path":    filepath.Join(cacheDir, "does-not-exist.bin"),
	})
	if err == nil || env.Code != "FILE_NOT_FOUND" {
		t.Fatalf("expected FILE_NOT_FOUND, got code=%q raw=%s err=%v", env.Code, string(raw), err)
	}
}

func TestChatActionsReactionsPinsForwardAndThreads(t *testing.T) {
	t.Parallel()
	rt, srv, _, _ := startAuthenticatedChatActionsRuntime(t)

	// React and unreact.
	env, raw, err := dispatchChatJSON(t, rt, "rooms.react", map[string]any{
		"room_id":     "room_general",
		"message_id":  "msg_1",
		"reaction_id": "+1",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.react failed: %v (%s)", err, string(raw))
	}
	env, raw, err = dispatchChatJSON(t, rt, "rooms.unreact", map[string]any{
		"room_id":     "room_general",
		"message_id":  "msg_1",
		"reaction_id": "+1",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.unreact failed: %v (%s)", err, string(raw))
	}

	// Pin, list pins, and unpin.
	env, raw, err = dispatchChatJSON(t, rt, "rooms.pinMessage", map[string]any{
		"room_id":    "room_general",
		"message_id": "msg_1",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.pinMessage failed: %v (%s)", err, string(raw))
	}

	env, raw, err = dispatchChatJSON(t, rt, "rooms.listPins", map[string]any{
		"room_id": "room_general",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.listPins failed: %v (%s)", err, string(raw))
	}
	var pinsResp struct {
		Data struct {
			RoomID   string            `json:"room_id"`
			Messages []json.RawMessage `json:"messages"`
		} `json:"data"`
	}
	if uErr := json.Unmarshal(raw, &pinsResp); uErr != nil || pinsResp.Data.RoomID != "room_general" || len(pinsResp.Data.Messages) == 0 {
		t.Fatalf("expected seeded pinned messages, got %s (%v)", string(raw), uErr)
	}

	env, raw, err = dispatchChatJSON(t, rt, "rooms.unpinMessage", map[string]any{
		"room_id":    "room_general",
		"message_id": "msg_1",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.unpinMessage failed: %v (%s)", err, string(raw))
	}

	// Forward message.
	env, raw, err = dispatchChatJSON(t, rt, "rooms.forwardMessage", map[string]any{
		"room_id":        "room_general",
		"message_id":     "msg_1",
		"target_room_id": "room_ops",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.forwardMessage failed: %v (%s)", err, string(raw))
	}
	if !strings.Contains(string(raw), `"target_room_id":"room_ops"`) {
		t.Fatalf("unexpected forward response: %s", string(raw))
	}

	// Open thread and verify thread messages are preloaded in room:<threadId> scope.
	env, raw, err = dispatchChatJSON(t, rt, "rooms.openThread", map[string]any{
		"room_id":    "room_general",
		"message_id": "msg_1",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.openThread failed: %v (%s)", err, string(raw))
	}
	var thResp struct {
		Data struct {
			ThreadRoomID string `json:"thread_room_id"`
		} `json:"data"`
	}
	if uErr := json.Unmarshal(raw, &thResp); uErr != nil || thResp.Data.ThreadRoomID != "thread_msg_3" {
		t.Fatalf("unexpected openThread response: %s (%v)", string(raw), uErr)
	}
	snapRaw, sErr := rt.Snapshot([]byte(`{"scopes":["room:thread_msg_3"]}`))
	if sErr != nil || !strings.Contains(string(snapRaw), `"room_id":"thread_msg_3"`) {
		t.Fatalf("expected thread snapshot populated, got %s (%v)", string(snapRaw), sErr)
	}

	endpoints := srv.SnapshotRequestedEndpoints()
	for _, want := range []string{
		"PUT /v0/rooms/room_general/messages/msg_1/reactions/+1",
		"DELETE /v0/rooms/room_general/messages/msg_1/reactions/+1",
		"PUT /v0/rooms/room_general/messages/msg_1/pin",
		"GET /v0/rooms/room_general/pins",
		"DELETE /v0/rooms/room_general/messages/msg_1/pin",
		"POST /v0/rooms/room_general/messages/msg_1/forward",
		"POST /v0/rooms/room_general/messages/msg_1/thread",
	} {
		if !slices.Contains(endpoints, want) {
			t.Fatalf("expected endpoint %q in %v", want, endpoints)
		}
	}
}

func TestChatActionsValidationAndDemoMode(t *testing.T) {
	t.Parallel()
	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: cacheDir,
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// Invalid payloads are rejected cleanly.
	for _, tc := range []struct {
		typ     string
		payload map[string]any
	}{
		{"rooms.uploadAttachment", map[string]any{"room_id": ""}},
		{"rooms.cancelUpload", map[string]any{"room_id": "room_acme"}},
		{"rooms.react", map[string]any{"room_id": "room_acme", "message_id": "msg_acme_1", "reaction_id": "bad/id"}},
		{"rooms.pinMessage", map[string]any{"room_id": "room_acme"}},
		{"rooms.listPins", map[string]any{}},
		{"rooms.forwardMessage", map[string]any{"room_id": "room_acme", "message_id": "msg_acme_1"}},
		{"rooms.openThread", map[string]any{"room_id": "room_acme"}},
	} {
		env, raw, dErr := dispatchChatJSON(t, rt, tc.typ, tc.payload)
		if dErr == nil || env.Code != "INVALID_PAYLOAD" {
			t.Fatalf("%s: expected INVALID_PAYLOAD, got code=%q raw=%s err=%v", tc.typ, env.Code, string(raw), dErr)
		}
	}

	// Demo mode end-to-end: upload, send attachment, react/unreact, forward, thread.
	sampleFile := filepath.Join(cacheDir, "photo.png")
	if err := os.WriteFile(sampleFile, bytes.Repeat([]byte{0x89, 0x50, 0x4E, 0x47}, 8), 0o600); err != nil {
		t.Fatalf("write sample file: %v", err)
	}
	env, raw, err := dispatchChatJSON(t, rt, "rooms.uploadAttachment", map[string]any{
		"room_id": "room_acme",
		"path":    sampleFile,
	})
	if err != nil || !env.OK {
		t.Fatalf("demo uploadAttachment: %v (%s)", err, string(raw))
	}

	env, raw, err = dispatchChatJSON(t, rt, "rooms.sendMessage", map[string]any{
		"room_id":    "room_acme",
		"text":       "",
		"upload_ids": []string{"up_demo_1"},
	})
	if err != nil || !env.OK {
		t.Fatalf("demo sendMessage with upload_ids: %v (%s)", err, string(raw))
	}

	env, raw, err = dispatchChatJSON(t, rt, "rooms.react", map[string]any{
		"room_id":     "room_acme",
		"message_id":  "msg_acme_1",
		"reaction_id": "heart",
	})
	if err != nil || !env.OK {
		t.Fatalf("demo react: %v (%s)", err, string(raw))
	}
	snapRaw, err := rt.Snapshot([]byte(`{"scopes":["room:room_acme"]}`))
	if err != nil || !strings.Contains(string(snapRaw), `"reaction_id":"heart"`) {
		t.Fatalf("expected heart reaction in demo snapshot, got %s (%v)", string(snapRaw), err)
	}

	env, raw, err = dispatchChatJSON(t, rt, "rooms.unreact", map[string]any{
		"room_id":     "room_acme",
		"message_id":  "msg_acme_1",
		"reaction_id": "heart",
	})
	if err != nil || !env.OK {
		t.Fatalf("demo unreact: %v (%s)", err, string(raw))
	}
	snapRaw, err = rt.Snapshot([]byte(`{"scopes":["room:room_acme"]}`))
	if err != nil || strings.Contains(string(snapRaw), `"reaction_id":"heart"`) {
		t.Fatalf("expected heart reaction removed in demo snapshot, got %s (%v)", string(snapRaw), err)
	}

	env, raw, err = dispatchChatJSON(t, rt, "rooms.forwardMessage", map[string]any{
		"room_id":        "room_acme",
		"message_id":     "msg_acme_1",
		"target_room_id": "room_scout",
	})
	if err != nil || !env.OK {
		t.Fatalf("demo forwardMessage: %v (%s)", err, string(raw))
	}

	env, raw, err = dispatchChatJSON(t, rt, "rooms.openThread", map[string]any{
		"room_id":    "room_acme",
		"message_id": "msg_acme_1",
	})
	if err != nil || !env.OK || !strings.Contains(string(raw), `"thread_room_id":"thread_msg_acme_1"`) {
		t.Fatalf("demo openThread: %v (%s)", err, string(raw))
	}
}

func TestRoomHistoryErrorCode(t *testing.T) {
	t.Parallel()
	for status, want := range map[int]string{
		http.StatusUnauthorized: "FORBIDDEN",
		http.StatusForbidden:    "FORBIDDEN",
		http.StatusNotFound:     "NOT_FOUND",
		http.StatusConflict:     "CONFLICT",
	} {
		if got := roomHistoryErrorCode(&api.APIError{StatusCode: status}); got != want {
			t.Errorf("room history HTTP %d returned %s, want %s", status, got, want)
		}
	}
}

func TestRoomsSendMessagePreserveDraftAndClientMessageID(t *testing.T) {
	rt, _, _, _ := startAuthenticatedChatActionsRuntime(t)

	// Set a persisted room draft in Go state.
	env, raw, err := dispatchChatJSON(t, rt, "rooms.setDraft", map[string]any{
		"room_id": "room_1",
		"text":    "composer draft in progress",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.setDraft failed: %v (%s)", err, string(raw))
	}

	// Send notification inline reply with preserveDraft=true and stable clientMessageId.
	env, raw, err = dispatchChatJSON(t, rt, "rooms.sendMessage", map[string]any{
		"room_id":         "room_1",
		"text":            "inline notification reply",
		"preserveDraft":   true,
		"clientMessageId": "notif_stable_key_42",
	})
	if err != nil || !env.OK {
		t.Fatalf("rooms.sendMessage preserveDraft failed: %v (%s)", err, string(raw))
	}
	if got := rt.store.GetDraft("room_1"); got != "composer draft in progress" {
		t.Fatalf("expected Go room draft preserved, got %q", got)
	}

	// Conflicting or invalid clientMessageId is rejected with INVALID_PAYLOAD.
	env, raw, err = dispatchChatJSON(t, rt, "rooms.sendMessage", map[string]any{
		"room_id":           "room_1",
		"text":              "bad key",
		"clientMessageId":   "notif_a",
		"client_message_id": "notif_b",
	})
	if err == nil || env.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for conflicting clientMessageId, got code=%q raw=%s err=%v", env.Code, string(raw), err)
	}
	env, raw, err = dispatchChatJSON(t, rt, "rooms.sendMessage", map[string]any{
		"room_id":         "room_1",
		"text":            "bad header",
		"clientMessageId": "notif\r\ninject",
	})
	if err == nil || env.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for CRLF clientMessageId, got code=%q raw=%s err=%v", env.Code, string(raw), err)
	}

	// Normal composer send (preserveDraft omitted/false) clears Go room draft.
	env, raw, err = dispatchChatJSON(t, rt, "rooms.sendMessage", map[string]any{
		"room_id": "room_1",
		"text":    "composer final message",
	})
	if err != nil || !env.OK {
		t.Fatalf("standard rooms.sendMessage failed: %v (%s)", err, string(raw))
	}
	if got := rt.store.GetDraft("room_1"); got != "" {
		t.Fatalf("expected standard send to clear Go room draft, got %q", got)
	}
}
