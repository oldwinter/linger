package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestCoreBridgeRejectsPathTraversalAndNULInRoutinesRoomsAndDocs1360_1410(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var (
		mu       sync.Mutex
		requests []string
	)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests = append(requests, r.Method+" "+r.URL.RequestURI())
		mu.Unlock()
		srv.Server.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir(), Platform: "android"})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              proxy.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	mu.Lock()
	requests = nil
	mu.Unlock()

	cases := []struct {
		name    string
		action  string
		payload map[string]any
	}{
		{
			name:   "routine_create_dotdot_room",
			action: "work.routine.create",
			payload: map[string]any{
				"room_id":     "..",
				"name":        "Daily",
				"instruction": "Summarize",
				"cadence":     map[string]any{"kind": "every_n_minutes", "interval_minutes": 30},
			},
		},
		{
			name:   "routine_update_dotdot_id",
			action: "work.routine.update",
			payload: map[string]any{
				"routine_id": "..",
				"name":       "Updated",
			},
		},
		{
			name:    "routine_runNow_dotdot_id",
			action:  "work.routine.runNow",
			payload: map[string]any{"routine_id": ".."},
		},
		{
			name:    "routine_delete_dotdot_id",
			action:  "work.routine.delete",
			payload: map[string]any{"routine_id": "..", "expected_revision": 1},
		},
		{
			name:    "routine_runs_dotdot_id",
			action:  "work.routine.runs",
			payload: map[string]any{"routine_id": "..", "limit": 20},
		},
		{
			name:    "routine_runs_nul_id",
			action:  "work.routine.runs",
			payload: map[string]any{"routine_id": "rt\x00evil", "limit": 20},
		},
		{
			name:    "routine_runCancel_dotdot_run",
			action:  "work.routine.runCancel",
			payload: map[string]any{"routine_id": "rt_1", "run_id": ".."},
		},
		{
			name:    "rooms_removeMember_dotdot_actor",
			action:  "rooms.removeMember",
			payload: map[string]any{"room_id": "room_victim", "actor_id": ".."},
		},
		{
			name:    "rooms_removeMember_nul_actor",
			action:  "rooms.removeMember",
			payload: map[string]any{"room_id": "room_victim", "actor_id": "act\x00evil"},
		},
		{
			name:    "rooms_revokeShare_dotdot_share",
			action:  "rooms.revokeShare",
			payload: map[string]any{"room_id": "room_victim", "share_id": ".."},
		},
		{
			name:    "docs_delete_dotdot_doc",
			action:  "docs.delete",
			payload: map[string]any{"doc_id": ".."},
		},
		{
			name:    "docs_delete_nul_doc",
			action:  "docs.delete",
			payload: map[string]any{"doc_id": "doc\x00evil"},
		},
	}

	for _, tc := range cases {
		rawPayload, _ := json.Marshal(tc.payload)
		req, _ := json.Marshal(ActionRequest{ID: tc.name, Type: tc.action, Payload: rawPayload})
		raw, dErr := rt.Dispatch(req)
		if dErr == nil || !strings.Contains(string(raw), `"code":"INVALID_PAYLOAD"`) {
			t.Fatalf("%s: expected INVALID_PAYLOAD, got resp=%s err=%v", tc.name, string(raw), dErr)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	for _, r := range requests {
		if strings.Contains(r, "/routines") || strings.Contains(r, "/members/") || strings.Contains(r, "/history-shares/") || strings.Contains(r, "/documents/") {
			t.Fatalf("rejected traversal/NUL request leaked to HTTP server: %q (all=%v)", r, requests)
		}
	}
}

func TestVoicePrepareSessionBlockedWhileBiometricLocked1379(t *testing.T) {
	t.Parallel()
	// 1. Demo mode while biometric locked must fail closed with BIOMETRIC_LOCKED.
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir(), Platform: "android"})
	rtDemo, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions demo: %v", err)
	}
	t.Cleanup(func() { _ = rtDemo.Stop() })

	if raw, dErr := rtDemo.Dispatch([]byte(`{"id":"d1","type":"demo.enable","payload":{}}`)); dErr != nil {
		t.Fatalf("demo.enable: %v (%s)", dErr, string(raw))
	}
	if raw, dErr := rtDemo.Dispatch([]byte(`{"id":"l1","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); dErr != nil {
		t.Fatalf("setBiometricLocked: %v (%s)", dErr, string(raw))
	}
	raw, dErr := rtDemo.Dispatch([]byte(`{"id":"v1","type":"voice.prepareSession","payload":{"room_id":"room_victim","purpose":"chat_live"}}`))
	if dErr == nil || !strings.Contains(string(raw), `"code":"BIOMETRIC_LOCKED"`) {
		t.Fatalf("demo voice.prepareSession while locked: expected BIOMETRIC_LOCKED, got %s (%v)", string(raw), dErr)
	}

	// 2. Live connected mode while biometric locked must emit ZERO voice HTTP calls.
	rtLive, srv, _, _ := startConnectedFakeServerRuntime(t)
	if raw, dErr := rtLive.Dispatch([]byte(`{"id":"l2","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); dErr != nil {
		t.Fatalf("setBiometricLocked live: %v (%s)", dErr, string(raw))
	}
	roomID := srv.Rooms[0].ID
	rawLive, dErrLive := rtLive.Dispatch([]byte(`{"id":"v2","type":"voice.prepareSession","payload":{"room_id":"` + roomID + `","purpose":"chat_live"}}`))
	if dErrLive == nil || !strings.Contains(string(rawLive), `"code":"BIOMETRIC_LOCKED"`) {
		t.Fatalf("live voice.prepareSession while locked: expected BIOMETRIC_LOCKED, got %s (%v)", string(rawLive), dErrLive)
	}

	// 3. Unlocked with traversal room_id must return INVALID_PAYLOAD.
	if raw, dErr := rtLive.Dispatch([]byte(`{"id":"u2","type":"lifecycle.setBiometricLocked","payload":{"locked":false}}`)); dErr != nil {
		t.Fatalf("unlock live: %v (%s)", dErr, string(raw))
	}
	rawBad, dErrBad := rtLive.Dispatch([]byte(`{"id":"v3","type":"voice.prepareSession","payload":{"room_id":"..","purpose":"chat_live"}}`))
	if dErrBad == nil || !strings.Contains(string(rawBad), `"code":"INVALID_PAYLOAD"`) {
		t.Fatalf("voice.prepareSession with dotdot room_id: expected INVALID_PAYLOAD, got %s (%v)", string(rawBad), dErrBad)
	}
}

func TestActiveVoiceLeaseRefreshAndEndAcrossBiometricLock(t *testing.T) {
	rt, srv, _, _ := startConnectedFakeServerRuntime(t)
	srv.ConfigureVoiceMedia(func(pol *api.VoiceMediaPolicy, st *testutil.VoiceServerState) {
		tVal := true
		pol.VoiceAvailable = &tVal
		pol.VoiceMediaSupported = true
		pol.LiveSupported = &tVal
		pol.LiveEnabled = &tVal
		st.LiveKitEndpoint = "wss://livekit.example.com"
	})
	roomID := srv.Rooms[0].ID

	// 1. Capture workspace stamp and start an active voice session while unlocked.
	session := rt.Store().OutboxSession()
	if session.Scope == "" || session.Generation == 0 {
		t.Fatalf("expected verified workspace session, got scope=%q gen=%d", session.Scope, session.Generation)
	}
	prepWire, _ := json.Marshal(map[string]any{
		"id":                   "prep_1",
		"type":                 "voice.prepareSession",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload": map[string]any{
			"room_id": roomID,
			"purpose": "chat_live",
		},
	})
	rawPrep, err := rt.Dispatch(prepWire)
	if err != nil {
		t.Fatalf("voice.prepareSession failed: %v (%s)", err, string(rawPrep))
	}
	var prepResp struct {
		OK   bool `json:"ok"`
		Data struct {
			SessionID string `json:"session_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rawPrep, &prepResp); err != nil || !prepResp.OK || prepResp.Data.SessionID == "" {
		t.Fatalf("unexpected prepareSession response: %s (%v)", string(rawPrep), err)
	}
	voiceSessionID := prepResp.Data.SessionID

	// 2. Engage biometric lock (advances workspaceGen G -> G+1 and sets biometricLocked=true).
	if raw, dErr := rt.Dispatch([]byte(`{"id":"lock_1","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); dErr != nil {
		t.Fatalf("setBiometricLocked(true): %v (%s)", dErr, string(raw))
	}

	// 3. Starting a NEW voice session while locked MUST still fail closed (BIOMETRIC_LOCKED / WORKSPACE_CHANGED).
	rawNewPrep, newPrepErr := rt.Dispatch([]byte(`{"id":"prep_locked","type":"voice.prepareSession","payload":{"room_id":"` + roomID + `","purpose":"chat_live"}}`))
	if newPrepErr == nil || !strings.Contains(string(rawNewPrep), `"code":"BIOMETRIC_LOCKED"`) {
		t.Fatalf("expected BIOMETRIC_LOCKED for new voice.prepareSession while locked, got %s (%v)", string(rawNewPrep), newPrepErr)
	}

	// 4. Refreshing token for a DIFFERENT session_id or WRONG workspace_scope while locked MUST fail closed.
	wrongSessWire, _ := json.Marshal(map[string]any{
		"id":                   "ref_wrong_sess",
		"type":                 "voice.refreshToken",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": "vs_other_unleased"},
	})
	if raw, dErr := rt.Dispatch(wrongSessWire); dErr == nil {
		t.Fatalf("expected error for unleased session_id refresh while locked, got %s", string(raw))
	}
	wrongScopeWire, _ := json.Marshal(map[string]any{
		"id":                   "ref_wrong_scope",
		"type":                 "voice.refreshToken",
		"workspace_scope":      "other-account-scope",
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": voiceSessionID},
	})
	if raw, dErr := rt.Dispatch(wrongScopeWire); dErr == nil {
		t.Fatalf("expected error for cross-scope refresh while locked, got %s", string(raw))
	}

	// 5. Refreshing token for the ACTIVE leased session with matching scope MUST SUCCEED while locked!
	validRefreshWire, _ := json.Marshal(map[string]any{
		"id":                   "ref_valid_locked",
		"type":                 "voice.refreshToken",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": voiceSessionID},
	})
	rawRefresh, refErr := rt.Dispatch(validRefreshWire)
	if refErr != nil || !strings.Contains(string(rawRefresh), `"ok":true`) {
		t.Fatalf("expected active voice.refreshToken to succeed while locked, got %s (%v)", string(rawRefresh), refErr)
	}

	// 6. Ending the ACTIVE leased session while locked MUST SUCCEED and close it on the server!
	endWire, _ := json.Marshal(map[string]any{
		"id":                   "end_valid_locked",
		"type":                 "voice.endSession",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": voiceSessionID},
	})
	rawEnd, endErr := rt.Dispatch(endWire)
	if endErr != nil || !strings.Contains(string(rawEnd), `"closed":true`) {
		t.Fatalf("expected active voice.endSession to succeed while locked, got %s (%v)", string(rawEnd), endErr)
	}
	closedIDs := srv.ClosedVoiceSessionIDs()
	foundClosed := false
	for _, id := range closedIDs {
		if id == voiceSessionID {
			foundClosed = true
			break
		}
	}
	if !foundClosed {
		t.Fatalf("expected server to record closed voice session %q, got %v", voiceSessionID, closedIDs)
	}

	// 7. After close clears the lease, repeating refreshToken or endSession while locked MUST fail closed!
	if raw, dErr := rt.Dispatch(validRefreshWire); dErr == nil {
		t.Fatalf("expected refreshToken after lease close to fail closed while locked, got %s", string(raw))
	}
	if raw, dErr := rt.Dispatch(endWire); dErr == nil {
		t.Fatalf("expected second endSession after lease close to fail closed while locked, got %s", string(raw))
	}
}
