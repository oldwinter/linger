package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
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

func startVoiceProxyRuntime(
	t *testing.T,
	intercept func(w http.ResponseWriter, r *http.Request, next http.Handler),
) (*Runtime, *testutil.FakeServer) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.ConfigureVoiceMedia(func(pol *api.VoiceMediaPolicy, st *testutil.VoiceServerState) {
		tVal := true
		pol.VoiceAvailable = &tVal
		pol.VoiceMediaSupported = true
		pol.LiveSupported = &tVal
		pol.LiveEnabled = &tVal
		st.LiveKitEndpoint = "wss://livekit.example.com"
	})

	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if intercept != nil {
			intercept(w, r, srv.Server.Config.Handler)
			return
		}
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
	return rt, srv
}

func TestVoiceRefreshTokenMidIODisconnectAndLeaseReplacementDiscardsStaleCredential(t *testing.T) {
	var (
		pauseCred atomic.Bool
		entered   = make(chan struct{}, 2)
		release   = make(chan struct{})
	)
	rt, srv := startVoiceProxyRuntime(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if pauseCred.Load() && r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/connection-credentials") {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-release
		}
		next.ServeHTTP(w, r)
	})
	roomID := srv.Rooms[0].ID
	session := rt.Store().OutboxSession()

	prepWire, _ := json.Marshal(map[string]any{
		"id":                   "prep_f1",
		"type":                 "voice.prepareSession",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"room_id": roomID, "purpose": "chat_live"},
	})
	rawPrep, err := rt.Dispatch(prepWire)
	if err != nil {
		t.Fatalf("voice.prepareSession: %v (%s)", err, string(rawPrep))
	}
	var prepResp struct {
		Data struct {
			SessionID string `json:"session_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rawPrep, &prepResp); err != nil || prepResp.Data.SessionID == "" {
		t.Fatalf("decode prepareSession: %v (%s)", err, string(rawPrep))
	}
	sess1ID := prepResp.Data.SessionID

	// Lock workspace so refresh takes the activeVoiceLease fast-path.
	if raw, dErr := rt.Dispatch([]byte(`{"id":"lock_f","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); dErr != nil {
		t.Fatalf("lock: %v (%s)", dErr, string(raw))
	}

	// Sub-case 1: disconnect mid-refreshToken IO -> stale credential MUST be discarded!
	pauseCred.Store(true)
	refreshWire, _ := json.Marshal(map[string]any{
		"id":                   "ref_mid_disconnect",
		"type":                 "voice.refreshToken",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": sess1ID},
	})
	type dispRes struct {
		raw []byte
		err error
	}
	resCh := make(chan dispRes, 1)
	go func() {
		raw, dErr := rt.Dispatch(refreshWire)
		resCh <- dispRes{raw: raw, err: dErr}
	}()

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("timed out waiting for refreshToken HTTP request")
	}

	// Disconnect host while refreshToken HTTP response is still blocked on the server.
	if raw, dErr := rt.Dispatch([]byte(`{"id":"disc_f","type":"host.disconnect","payload":{}}`)); dErr != nil {
		close(release)
		t.Fatalf("host.disconnect: %v (%s)", dErr, string(raw))
	}
	close(release)

	res := <-resCh
	if res.err == nil || strings.Contains(string(res.raw), `"ok":true`) {
		t.Fatalf("expected mid-IO disconnected voice.refreshToken to fail closed, got %s (%v)", string(res.raw), res.err)
	}

	// Sub-case 2: lease replaced mid-refreshToken IO -> stale credential MUST be discarded!
	var (
		pauseCred2 atomic.Bool
		entered2   = make(chan struct{}, 2)
		release2   = make(chan struct{})
	)
	rt2, srv2 := startVoiceProxyRuntime(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if pauseCred2.Load() && r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/connection-credentials") {
			select {
			case entered2 <- struct{}{}:
			default:
			}
			<-release2
		}
		next.ServeHTTP(w, r)
	})
	room2 := srv2.Rooms[0].ID
	sess2 := rt2.Store().OutboxSession()
	prep2Wire, _ := json.Marshal(map[string]any{
		"id":                   "prep_f2",
		"type":                 "voice.prepareSession",
		"workspace_scope":      sess2.Scope,
		"workspace_generation": sess2.Generation,
		"payload":              map[string]any{"room_id": room2, "purpose": "chat_live"},
	})
	rawPrep2, err := rt2.Dispatch(prep2Wire)
	if err != nil {
		t.Fatalf("voice.prepareSession 2: %v (%s)", err, string(rawPrep2))
	}
	var prepResp2 struct {
		Data struct {
			SessionID string `json:"session_id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(rawPrep2, &prepResp2)
	oldSessID := prepResp2.Data.SessionID

	pauseCred2.Store(true)
	refresh2Wire, _ := json.Marshal(map[string]any{
		"id":                   "ref_mid_replace",
		"type":                 "voice.refreshToken",
		"workspace_scope":      sess2.Scope,
		"workspace_generation": sess2.Generation,
		"payload":              map[string]any{"session_id": oldSessID},
	})
	resCh2 := make(chan dispRes, 1)
	go func() {
		raw, dErr := rt2.Dispatch(refresh2Wire)
		resCh2 <- dispRes{raw: raw, err: dErr}
	}()

	select {
	case <-entered2:
	case <-time.After(3 * time.Second):
		close(release2)
		t.Fatal("timed out waiting for second refreshToken HTTP request")
	}

	// Replace activeVoiceLease with a brand-new session while old refreshToken is in flight.
	pauseCred2.Store(false)
	rt2.setActiveVoiceLease("vs_replacement_lease", sess2.Scope, rt2.Store().Snapshot().ActiveHost.ID, sess2.Client)
	close(release2)

	res2 := <-resCh2
	if res2.err == nil || strings.Contains(string(res2.raw), `"ok":true`) {
		t.Fatalf("expected replaced-lease voice.refreshToken to fail closed, got %s (%v)", string(res2.raw), res2.err)
	}
}

func TestVoicePrepareSessionMidIOBiometricLockInstallsZeroLeaseAndClosesOrphan(t *testing.T) {
	var (
		pauseCred atomic.Bool
		entered   = make(chan struct{}, 2)
		release   = make(chan struct{})
	)
	rt, srv := startVoiceProxyRuntime(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if pauseCred.Load() && r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/connection-credentials") {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-release
		}
		next.ServeHTTP(w, r)
	})
	roomID := srv.Rooms[0].ID
	session := rt.Store().OutboxSession()

	pauseCred.Store(true)
	prepWire, _ := json.Marshal(map[string]any{
		"id":                   "prep_mid_lock",
		"type":                 "voice.prepareSession",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"room_id": roomID, "purpose": "chat_live"},
	})
	type dispRes struct {
		raw []byte
		err error
	}
	resCh := make(chan dispRes, 1)
	go func() {
		raw, dErr := rt.Dispatch(prepWire)
		resCh <- dispRes{raw: raw, err: dErr}
	}()

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("timed out waiting for prepareSession credential HTTP call")
	}

	// Biometric lock lands right in the middle of voice.prepareSession HTTP IO!
	if raw, dErr := rt.Dispatch([]byte(`{"id":"lock_mid_prep","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); dErr != nil {
		close(release)
		t.Fatalf("setBiometricLocked(true): %v (%s)", dErr, string(raw))
	}
	close(release)

	res := <-resCh
	if res.err == nil || strings.Contains(string(res.raw), `"ok":true`) {
		t.Fatalf("expected mid-prepare biometric lock to reject prepareSession, got %s (%v)", string(res.raw), res.err)
	}

	// Verify ZERO lease was installed (no empty-scope or leaked lease!).
	rt.mu.RLock()
	leakedLease := rt.activeVoice
	rt.mu.RUnlock()
	if leakedLease != nil {
		t.Fatalf("expected activeVoice lease to be nil after mid-prepare lock, got %+v", leakedLease)
	}

	// Verify the orphaned server-side voice session was closed best-effort.
	deadline := time.Now().Add(2 * time.Second)
	for len(srv.ClosedVoiceSessionIDs()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if closed := srv.ClosedVoiceSessionIDs(); len(closed) == 0 {
		t.Fatalf("expected orphaned voice session to be closed on server after mid-prepare lock")
	}

	// Verify unstamped requests are rejected structurally even if a defensive empty-scope check is exercised.
	rt.setActiveVoiceLease("vs_empty_scope", "", "host-1", session.Client)
	rt.mu.RLock()
	emptyLease := rt.activeVoice
	rt.mu.RUnlock()
	if emptyLease != nil {
		t.Fatalf("setActiveVoiceLease must refuse empty scope, got %+v", emptyLease)
	}
	unstampedRefresh := []byte(`{"id":"unstamped","type":"voice.refreshToken","payload":{"session_id":"vs_empty_scope"}}`)
	if raw, dErr := rt.Dispatch(unstampedRefresh); dErr == nil {
		t.Fatalf("expected unstamped voice.refreshToken while locked to fail closed, got %s", string(raw))
	}
}

func TestVoiceRefreshTokenRejectsEndedAndReplacedLeaseStampedAndUnstamped(t *testing.T) {
	rt, srv := startVoiceProxyRuntime(t, nil)
	roomID := srv.Rooms[0].ID
	session := rt.Store().OutboxSession()

	prep := func(id string) string {
		wire, _ := json.Marshal(map[string]any{
			"id":                   id,
			"type":                 "voice.prepareSession",
			"workspace_scope":      session.Scope,
			"workspace_generation": session.Generation,
			"payload":              map[string]any{"room_id": roomID, "purpose": "chat_live"},
		})
		raw, err := rt.Dispatch(wire)
		if err != nil {
			t.Fatalf("voice.prepareSession(%s): %v (%s)", id, err, string(raw))
		}
		var out struct {
			Data struct {
				SessionID string `json:"session_id"`
			} `json:"data"`
		}
		if err := json.Unmarshal(raw, &out); err != nil || out.Data.SessionID == "" {
			t.Fatalf("decode prepareSession(%s): %v (%s)", id, err, string(raw))
		}
		return out.Data.SessionID
	}

	// 1. Prepare vs_1 -> both stamped and unstamped (Swift/legacy) refresh succeed while vs_1 is live.
	sess1 := prep("prep_r4_1")
	stampedRef1, _ := json.Marshal(map[string]any{
		"id":                   "ref_stamped_live",
		"type":                 "voice.refreshToken",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": sess1},
	})
	if raw, err := rt.Dispatch(stampedRef1); err != nil || !strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("stamped refresh while live: %v (%s)", err, string(raw))
	}
	unstampedRef1, _ := json.Marshal(ActionRequest{
		ID:      "ref_unstamped_live",
		Type:    "voice.refreshToken",
		Payload: json.RawMessage(`{"session_id":"` + sess1 + `"}`),
	})
	if raw, err := rt.Dispatch(unstampedRef1); err != nil || !strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("unstamped refresh while live: %v (%s)", err, string(raw))
	}

	// 2. End vs_1 -> BOTH stamped and unstamped refresh MUST fail closed with ZERO grant returned!
	end1, _ := json.Marshal(map[string]any{
		"id":                   "end_r4_1",
		"type":                 "voice.endSession",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": sess1},
	})
	if raw, err := rt.Dispatch(end1); err != nil {
		t.Fatalf("voice.endSession: %v (%s)", err, string(raw))
	}
	if raw, err := rt.Dispatch(stampedRef1); err == nil || strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("stamped refresh after voice.endSession MUST fail closed, got %s (%v)", string(raw), err)
	}
	if raw, err := rt.Dispatch(unstampedRef1); err == nil || strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("unstamped refresh after voice.endSession MUST fail closed, got %s (%v)", string(raw), err)
	}

	// 3. Prepare vs_2, then replace lease by preparing vs_3 -> BOTH stamped and unstamped refresh
	// for replaced vs_2 MUST fail closed!
	sess2 := prep("prep_r4_2")
	_ = prep("prep_r4_3")
	stampedRef2, _ := json.Marshal(map[string]any{
		"id":                   "ref_stamped_replaced",
		"type":                 "voice.refreshToken",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"session_id": sess2},
	})
	unstampedRef2, _ := json.Marshal(ActionRequest{
		ID:      "ref_unstamped_replaced",
		Type:    "voice.refreshToken",
		Payload: json.RawMessage(`{"session_id":"` + sess2 + `"}`),
	})
	if raw, err := rt.Dispatch(stampedRef2); err == nil || strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("stamped refresh for replaced lease MUST fail closed, got %s (%v)", string(raw), err)
	}
	if raw, err := rt.Dispatch(unstampedRef2); err == nil || strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("unstamped refresh for replaced lease MUST fail closed, got %s (%v)", string(raw), err)
	}
}

func TestVoicePrepareSessionMidCreateBiometricLockReceivesSessionIDAndDeletesOrphan(t *testing.T) {
	var (
		pauseCreate atomic.Bool
		createdCh   = make(chan struct{}, 2)
		releaseResp = make(chan struct{})
		createCount atomic.Int32
		deleteCount atomic.Int32
	)
	rt, srv := startVoiceProxyRuntime(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/voice-sessions/") {
			deleteCount.Add(1)
			next.ServeHTTP(w, r)
			return
		}
		if pauseCreate.Load() && r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/voice-sessions") {
			// Let FakeServer ACTUALLY commit the new voice session on the server first,
			// then hold the HTTP 200 response while biometric lock lands!
			rec := httptest.NewRecorder()
			next.ServeHTTP(rec, r)
			createCount.Add(1)
			select {
			case createdCh <- struct{}{}:
			default:
			}
			<-releaseResp
			for k, vals := range rec.Header() {
				for _, v := range vals {
					w.Header().Add(k, v)
				}
			}
			w.WriteHeader(rec.Code)
			_, _ = w.Write(rec.Body.Bytes())
			return
		}
		next.ServeHTTP(w, r)
	})
	roomID := srv.Rooms[0].ID
	session := rt.Store().OutboxSession()

	pauseCreate.Store(true)
	prepWire, _ := json.Marshal(map[string]any{
		"id":                   "prep_mid_create_lock",
		"type":                 "voice.prepareSession",
		"workspace_scope":      session.Scope,
		"workspace_generation": session.Generation,
		"payload":              map[string]any{"room_id": roomID, "purpose": "chat_live"},
	})
	type dispRes struct {
		raw []byte
		err error
	}
	resCh := make(chan dispRes, 1)
	go func() {
		raw, dErr := rt.Dispatch(prepWire)
		resCh <- dispRes{raw: raw, err: dErr}
	}()

	select {
	case <-createdCh:
	case <-time.After(3 * time.Second):
		close(releaseResp)
		t.Fatal("timed out waiting for server-side CreateVoiceSession commit")
	}

	// Lock arrives AFTER server created the session and BEFORE the HTTP 200 reply returns!
	if raw, dErr := rt.Dispatch([]byte(`{"id":"lock_after_create","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); dErr != nil {
		close(releaseResp)
		t.Fatalf("setBiometricLocked(true): %v (%s)", dErr, string(raw))
	}
	close(releaseResp)

	res := <-resCh
	if res.err == nil || strings.Contains(string(res.raw), `"ok":true`) {
		t.Fatalf("expected mid-create locked prepareSession to fail closed, got %s (%v)", string(res.raw), res.err)
	}
	rt.mu.RLock()
	leakedLease := rt.activeVoice
	rt.mu.RUnlock()
	if leakedLease != nil {
		t.Fatalf("expected zero activeVoice lease after mid-create lock, got %+v", leakedLease)
	}
	if gotCreates, gotDeletes := createCount.Load(), deleteCount.Load(); gotCreates != 1 || gotDeletes != 1 {
		t.Fatalf("expected server creates=1 and orphan deletes=1 (openOnServer=0), got creates=%d deletes=%d", gotCreates, gotDeletes)
	}
	if closed := srv.ClosedVoiceSessionIDs(); len(closed) != 1 {
		t.Fatalf("expected FakeServer to record exactly 1 closed orphan session, got %v", closed)
	}
}

func TestR4SwiftLockedDispatch(t *testing.T) {
	// Sub-case A: Swift retains captured voice-only (scope, generation) stamp through biometric lock.
	t.Run("captured_voice_stamp_while_locked", func(t *testing.T) {
		rt, srv := startVoiceProxyRuntime(t, nil)
		roomID := srv.Rooms[0].ID
		session := rt.Store().OutboxSession()

		prepWire, _ := json.Marshal(map[string]any{
			"id":                   "prep_swift_a",
			"type":                 "voice.prepareSession",
			"workspace_scope":      session.Scope,
			"workspace_generation": session.Generation,
			"payload":              map[string]any{"room_id": roomID, "purpose": "chat_live"},
		})
		rawPrep, err := rt.Dispatch(prepWire)
		if err != nil {
			t.Fatalf("prepareSession: %v (%s)", err, string(rawPrep))
		}
		var prepResp struct {
			Data struct {
				SessionID string `json:"session_id"`
			} `json:"data"`
		}
		_ = json.Unmarshal(rawPrep, &prepResp)
		sid := prepResp.Data.SessionID

		if raw, err := rt.Dispatch([]byte(`{"id":"lock_a","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); err != nil {
			t.Fatalf("lock: %v (%s)", err, string(raw))
		}

		// Refresh with captured voice-only stamp succeeds while locked.
		refWire, _ := json.Marshal(map[string]any{
			"id":                   "ref_swift_a",
			"type":                 "voice.refreshToken",
			"workspace_scope":      session.Scope,
			"workspace_generation": session.Generation,
			"payload":              map[string]any{"session_id": sid},
		})
		if raw, err := rt.Dispatch(refWire); err != nil || !strings.Contains(string(raw), `"ok":true`) {
			t.Fatalf("expected stamped locked refresh to succeed, got %s (%v)", string(raw), err)
		}

		// End session with captured voice-only stamp closes on server and clears lease.
		endWire, _ := json.Marshal(map[string]any{
			"id":                   "end_swift_a",
			"type":                 "voice.endSession",
			"workspace_scope":      session.Scope,
			"workspace_generation": session.Generation,
			"payload":              map[string]any{"session_id": sid},
		})
		if raw, err := rt.Dispatch(endWire); err != nil || !strings.Contains(string(raw), `"closed":true`) {
			t.Fatalf("expected stamped locked endSession to succeed, got %s (%v)", string(raw), err)
		}
		if closed := srv.ClosedVoiceSessionIDs(); len(closed) != 1 || closed[0] != sid {
			t.Fatalf("expected serverClosed=1 (%q), got %v", sid, closed)
		}
		rt.mu.RLock()
		lease := rt.activeVoice
		rt.mu.RUnlock()
		if lease != nil {
			t.Fatalf("expected activeVoice lease cleared, got %+v", lease)
		}
	})

	// Sub-case B: Unstamped Swift locked refreshToken & endSession with matching active lease.
	t.Run("unstamped_matched_lease_while_locked", func(t *testing.T) {
		rt, srv := startVoiceProxyRuntime(t, nil)
		roomID := srv.Rooms[0].ID
		session := rt.Store().OutboxSession()

		prepWire, _ := json.Marshal(map[string]any{
			"id":                   "prep_swift_b",
			"type":                 "voice.prepareSession",
			"workspace_scope":      session.Scope,
			"workspace_generation": session.Generation,
			"payload":              map[string]any{"room_id": roomID, "purpose": "chat_live"},
		})
		rawPrep, err := rt.Dispatch(prepWire)
		if err != nil {
			t.Fatalf("prepareSession: %v (%s)", err, string(rawPrep))
		}
		var prepResp struct {
			Data struct {
				SessionID string `json:"session_id"`
			} `json:"data"`
		}
		_ = json.Unmarshal(rawPrep, &prepResp)
		sid := prepResp.Data.SessionID

		if raw, err := rt.Dispatch([]byte(`{"id":"lock_b","type":"lifecycle.setBiometricLocked","payload":{"locked":true}}`)); err != nil {
			t.Fatalf("lock: %v (%s)", err, string(raw))
		}

		// Wrong session_id while locked MUST still return BIOMETRIC_LOCKED.
		wrongUnstamped, _ := json.Marshal(ActionRequest{
			ID:      "ref_wrong_unstamped",
			Type:    "voice.refreshToken",
			Payload: json.RawMessage(`{"session_id":"vs_wrong_id"}`),
		})
		if raw, err := rt.Dispatch(wrongUnstamped); err == nil || !strings.Contains(string(raw), `"code":"BIOMETRIC_LOCKED"`) {
			t.Fatalf("expected BIOMETRIC_LOCKED for wrong session_id while locked, got %s (%v)", string(raw), err)
		}

		// Matching active session_id (unstamped) succeeds for refreshToken & endSession while locked!
		matchRef, _ := json.Marshal(ActionRequest{
			ID:      "ref_match_unstamped",
			Type:    "voice.refreshToken",
			Payload: json.RawMessage(`{"session_id":"` + sid + `"}`),
		})
		if raw, err := rt.Dispatch(matchRef); err != nil || !strings.Contains(string(raw), `"ok":true`) {
			t.Fatalf("expected matched unstamped refreshToken while locked to succeed, got %s (%v)", string(raw), err)
		}
		matchEnd, _ := json.Marshal(ActionRequest{
			ID:      "end_match_unstamped",
			Type:    "voice.endSession",
			Payload: json.RawMessage(`{"session_id":"` + sid + `"}`),
		})
		if raw, err := rt.Dispatch(matchEnd); err != nil || !strings.Contains(string(raw), `"closed":true`) {
			t.Fatalf("expected matched unstamped endSession while locked to succeed, got %s (%v)", string(raw), err)
		}
		if closed := srv.ClosedVoiceSessionIDs(); len(closed) != 1 || closed[0] != sid {
			t.Fatalf("expected serverClosed=1 (%q), got %v", sid, closed)
		}
		rt.mu.RLock()
		lease := rt.activeVoice
		rt.mu.RUnlock()
		if lease != nil {
			t.Fatalf("expected activeVoice lease cleared, got %+v", lease)
		}

		// Once closed, repeating unstamped refreshToken while locked MUST fail closed!
		if raw, err := rt.Dispatch(matchRef); err == nil || !strings.Contains(string(raw), `"code":"BIOMETRIC_LOCKED"`) {
			t.Fatalf("expected BIOMETRIC_LOCKED after lease closed, got %s (%v)", string(raw), err)
		}
	})
}
