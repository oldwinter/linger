package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestPushLiveActivityGrantDemoRoundTripAndValidation(t *testing.T) {
	t.Parallel()
	rt := startDemoSettingsDepthRuntime(t)

	const ptsTokenHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const ptsToken = "apns-la:" + ptsTokenHex
	const actTokenHex = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
	const actToken = "apns-la:" + actTokenHex

	// 1. Sync push_to_start token in demo mode; ensure raw token never leaks in JSON.
	resp, raw, fullJSON, err := dispatchSettingsDepthJSON(t, rt, "push.syncLiveActivityGrant", map[string]any{
		"token_kind":      api.LiveActivityTokenKindPushToStart,
		"token":           ptsToken,
		"handoff_enabled": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo push.syncLiveActivityGrant(push_to_start) failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(fullJSON, ptsTokenHex) {
		t.Fatalf("SECURITY VIOLATION: raw APNs Live Activity token leaked in response: %s", fullJSON)
	}
	var synced SettingsLiveActivityGrantResultDTO
	if err := json.Unmarshal(raw, &synced); err != nil {
		t.Fatalf("decode sync result: %v", err)
	}
	if !synced.Synced || !synced.LiveActivityGrantActive || !synced.State.Status.LiveActivityGrantActive || synced.TokenPreview == "" || !synced.Demo {
		t.Fatalf("unexpected push_to_start sync result: %+v", synced)
	}

	// 2. Sync per-activity update token.
	resp, raw, fullJSON, err = dispatchSettingsDepthJSON(t, rt, "push.syncLiveActivityGrant", map[string]any{
		"token_kind":  api.LiveActivityTokenKindActivityUpdate,
		"token":       actToken,
		"activity_id": "la_activity_42",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo push.syncLiveActivityGrant(activity_update) failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(fullJSON, actTokenHex) {
		t.Fatalf("SECURITY VIOLATION: raw activity update token leaked in response: %s", fullJSON)
	}
	var actSynced SettingsLiveActivityGrantResultDTO
	if err := json.Unmarshal(raw, &actSynced); err != nil {
		t.Fatalf("decode activity_update result: %v", err)
	}
	if !actSynced.Synced || actSynced.ActivityID != "la_activity_42" || !actSynced.LiveActivityGrantActive {
		t.Fatalf("unexpected activity_update sync result: %+v", actSynced)
	}

	// 3. Invalid token_kind, invalid token, and control characters in activity_id must fail closed.
	invalidCases := []map[string]any{
		{"token_kind": "bogus", "token": ptsToken},
		{"token_kind": api.LiveActivityTokenKindPushToStart, "token": "apns:short"},
		{"token_kind": api.LiveActivityTokenKindPushToStart, "token": "ExpoPushToken[abc123456789]"},
		{"token_kind": api.LiveActivityTokenKindActivityUpdate, "token": actToken, "activity_id": "bad\r\nid"},
	}
	for i, tc := range invalidCases {
		badResp, _, badJSON, badErr := dispatchSettingsDepthJSON(t, rt, "push.syncLiveActivityGrant", tc)
		if badErr == nil || badResp.OK || badResp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("invalid case %d expected INVALID_PAYLOAD, got ok=%v code=%q err=%v", i, badResp.OK, badResp.Code, badErr)
		}
		if strings.Contains(badJSON, ptsTokenHex) || strings.Contains(badJSON, actTokenHex) {
			t.Fatalf("SECURITY VIOLATION: error response leaked token on case %d: %s", i, badJSON)
		}
	}

	// 4. Clearing only activity_update keeps push_to_start grant active.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "push.clearLiveActivityGrant", map[string]any{
		"token_kind": api.LiveActivityTokenKindActivityUpdate,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo partial clearLiveActivityGrant failed: err=%v resp=%+v", err, resp)
	}
	var partialCleared SettingsLiveActivityGrantResultDTO
	if err := json.Unmarshal(raw, &partialCleared); err != nil {
		t.Fatalf("decode partial clear result: %v", err)
	}
	if !partialCleared.Cleared || !partialCleared.LiveActivityGrantActive {
		t.Fatalf("expected push_to_start grant to remain active after clearing activity_update: %+v", partialCleared)
	}

	// 5. Invalid clear token_kind fails closed.
	badClear, _, _, badClearErr := dispatchSettingsDepthJSON(t, rt, "push.clearLiveActivityGrant", map[string]any{
		"token_kind": "unknown_kind",
	})
	if badClearErr == nil || badClear.OK || badClear.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for unknown clear token_kind, got ok=%v code=%q err=%v", badClear.OK, badClear.Code, badClearErr)
	}

	// 6. Clearing with empty payload revokes all Live Activity grants.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "push.clearLiveActivityGrant", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo clearAll LiveActivityGrant failed: err=%v resp=%+v", err, resp)
	}
	var allCleared SettingsLiveActivityGrantResultDTO
	if err := json.Unmarshal(raw, &allCleared); err != nil {
		t.Fatalf("decode clear-all result: %v", err)
	}
	if !allCleared.Cleared || allCleared.LiveActivityGrantActive || allCleared.State.Status.LiveActivityGrantActive {
		t.Fatalf("expected all Live Activity grants cleared: %+v", allCleared)
	}
}

func TestPushLiveActivityGrantRealHostRoundTrip(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	const sealedGrant = "sealed_grant_never_echo_987654321"
	var relayHits int
	relaySrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		relayHits++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.PushGrantResponse{
			Grant:     sealedGrant,
			ExpiresAt: "2030-06-01T00:00:00Z",
		})
	}))
	t.Cleanup(relaySrv.Close)

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "ios",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{
		CoalesceWindow: 5 * time.Millisecond,
		PushHTTPClient: relaySrv.Client(),
	})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	// Calling before connecting must fail with NOT_CONNECTED.
	const rawTokenHex = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	const rawToken = "apns-la:" + rawTokenHex
	unconnResp, _, _, unconnErr := dispatchSettingsDepthJSON(t, rt, "push.syncLiveActivityGrant", map[string]any{
		"token_kind": api.LiveActivityTokenKindPushToStart,
		"token":      rawToken,
	})
	if unconnErr == nil || unconnResp.OK || unconnResp.Code != "NOT_CONNECTED" {
		t.Fatalf("expected NOT_CONNECTED before login, got ok=%v code=%q err=%v", unconnResp.OK, unconnResp.Code, unconnErr)
	}

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if rawOut, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(rawOut))
	}

	// Configure the active host's Relay push service URL and RelayHostID to talk to our local TLS test server.
	ah, ok := rt.cfgStore.ActiveHost()
	if !ok {
		t.Fatalf("expected active host after loginDirect")
	}
	ah.PushServiceURL = relaySrv.URL
	ah.RelayHostID = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
	if err := rt.cfgStore.UpsertHost(ah); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}

	// 1. Sync push_to_start grant -> Relay POST /v1/push/grants -> TeamHub PUT /v0/me/phone/live-activity-grant.
	resp, raw, fullJSON, err := dispatchSettingsDepthJSON(t, rt, "push.syncLiveActivityGrant", map[string]any{
		"token_kind":      api.LiveActivityTokenKindPushToStart,
		"token":           rawToken,
		"handoff_enabled": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("real-host push.syncLiveActivityGrant failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(fullJSON, rawTokenHex) || strings.Contains(fullJSON, sealedGrant) {
		t.Fatalf("SECURITY VIOLATION: real-host sync echoed raw token or sealed grant: %s", fullJSON)
	}
	if relayHits != 1 {
		t.Fatalf("expected 1 Relay grant hit, got %d", relayHits)
	}
	var synced SettingsLiveActivityGrantResultDTO
	if err := json.Unmarshal(raw, &synced); err != nil {
		t.Fatalf("decode real-host sync: %v", err)
	}
	if !synced.Synced || !synced.LiveActivityGrantActive || synced.ExpiresAt != "2030-06-01T00:00:00Z" {
		t.Fatalf("unexpected real-host sync result: %+v", synced)
	}
	grants := srv.SnapshotLiveActivityGrants()
	if got, exists := grants[api.LiveActivityTokenKindPushToStart]; !exists || got.Grant != sealedGrant {
		t.Fatalf("expected sealed grant stored on TeamHub FakeServer, got %+v", grants)
	}

	// 2. Sync per-activity update token.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "push.syncLiveActivityGrant", map[string]any{
		"token_kind":  api.LiveActivityTokenKindActivityUpdate,
		"token":       rawToken,
		"activity_id": "la_real_99",
	})
	if err != nil || !resp.OK {
		t.Fatalf("real-host activity_update sync failed: err=%v resp=%+v", err, resp)
	}
	grants = srv.SnapshotLiveActivityGrants()
	if got, exists := grants[api.LiveActivityTokenKindActivityUpdate]; !exists || got.ActivityID != "la_real_99" {
		t.Fatalf("expected activity_update stored on TeamHub FakeServer, got %+v", grants)
	}

	// 3. Clear only activity_update -> push_to_start remains.
	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "push.clearLiveActivityGrant", map[string]any{
		"token_kind": api.LiveActivityTokenKindActivityUpdate,
	})
	if err != nil || !resp.OK {
		t.Fatalf("real-host partial clear failed: err=%v resp=%+v", err, resp)
	}
	grants = srv.SnapshotLiveActivityGrants()
	if _, stillHasUpdate := grants[api.LiveActivityTokenKindActivityUpdate]; stillHasUpdate {
		t.Fatalf("expected activity_update removed, got %+v", grants)
	}
	if _, stillHasPTS := grants[api.LiveActivityTokenKindPushToStart]; !stillHasPTS {
		t.Fatalf("expected push_to_start retained, got %+v", grants)
	}

	// 4. Clear all grants -> TeamHub DELETE all and LiveActivityGrantActive becomes false.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "push.clearLiveActivityGrant", map[string]any{})
	if err != nil || !resp.OK {
		t.Fatalf("real-host clear-all failed: err=%v resp=%+v", err, resp)
	}
	var cleared SettingsLiveActivityGrantResultDTO
	if err := json.Unmarshal(raw, &cleared); err != nil {
		t.Fatalf("decode real-host clear: %v", err)
	}
	if !cleared.Cleared || cleared.LiveActivityGrantActive {
		t.Fatalf("expected real-host LiveActivityGrantActive=false after clear, got %+v", cleared)
	}
	if remaining := srv.SnapshotLiveActivityGrants(); len(remaining) != 0 {
		t.Fatalf("expected 0 remaining Live Activity grants on FakeServer, got %+v", remaining)
	}
}

func TestPushActionsBiometricLockAndDemoCompatibility(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "ios",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{
		CoalesceWindow: 5 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	// Connect with old-bridge caller (no workspace stamp).
	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login_bio", Type: "auth.loginDirect", Payload: loginPayload})
	if rawOut, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(rawOut))
	}

	// Lock the workspace via biometric lock.
	rt.store.SetBiometricLocked(true)

	const rawToken = "apns-la:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	blockedActions := []struct {
		action  string
		payload map[string]any
	}{
		{"push.configure", map[string]any{"enabled": true, "manual_token": "ExpoPushToken[blocked_when_locked_1234]"}},
		{"push.syncGrant", nil},
		{"push.register", nil},
		{"push.syncLiveActivityGrant", map[string]any{"token_kind": api.LiveActivityTokenKindPushToStart, "token": rawToken}},
		{"push.clearLiveActivityGrant", map[string]any{}},
	}
	for _, tc := range blockedActions {
		resp, _, _, dErr := dispatchSettingsDepthJSON(t, rt, tc.action, tc.payload)
		if dErr == nil || resp.OK || resp.Code != "BIOMETRIC_LOCKED" {
			t.Fatalf("%s while biometric locked: expected BIOMETRIC_LOCKED, got ok=%v code=%q err=%v", tc.action, resp.OK, resp.Code, dErr)
		}
	}
	if tok, _ := rt.cfgStore.LoadDevicePushToken(); tok != "" {
		t.Fatalf("biometric-locked push.configure unexpectedly persisted manual token %q", tok)
	}
}

func TestStampedPushAndRotateTokenActionsRejectWorkspaceSwitch(t *testing.T) {
	t.Parallel()
	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	t.Cleanup(srvA.Close)
	srvA.HostID = "host_push_switch_a"
	srvA.HostName = "Host Switch A"
	srvA.SeedAllFixtures()

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	t.Cleanup(srvB.Close)
	srvB.HostID = "host_push_switch_b"
	srvB.HostName = "Host Switch B"
	srvB.SeedAllFixtures()

	var rotateBCount atomic.Int32
	srvB.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/token/rotate" {
			rotateBCount.Add(1)
		}
		return false
	})

	rotateEntered := make(chan struct{})
	releaseRotate := make(chan struct{})
	var rotateOnce sync.Once
	srvA.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/token/rotate" {
			rotateOnce.Do(func() { close(rotateEntered) })
			<-releaseRotate
			return false
		}
		return false
	})

	pushEntered := make(chan struct{})
	releasePush := make(chan struct{})
	var pushOnce sync.Once
	var pushHits atomic.Int32
	relaySrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if pushHits.Add(1) == 1 {
			pushOnce.Do(func() { close(pushEntered) })
			<-releasePush
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.PushGrantResponse{
			Grant:     "sealed_switch_test_grant",
			ExpiresAt: "2030-06-01T00:00:00Z",
		})
	}))
	t.Cleanup(relaySrv.Close)

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "ios",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{
		CoalesceWindow: 5 * time.Millisecond,
		PushHTTPClient: relaySrv.Client(),
	})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	hostA := config.HostProfile{
		ID:             "host_push_switch_a",
		Name:           "Host Switch A",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvA.URL,
		TLS:            true,
		TLSFingerprint: srvA.Fingerprint,
		RelayHostID:    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		PushServiceURL: relaySrv.URL,
		AddedAt:        time.Unix(100, 0).UTC(),
	}
	hostB := config.HostProfile{
		ID:             "host_push_switch_b",
		Name:           "Host Switch B",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvB.URL,
		TLS:            true,
		TLSFingerprint: srvB.Fingerprint,
		RelayHostID:    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		PushServiceURL: relaySrv.URL,
		AddedAt:        time.Unix(200, 0).UTC(),
	}
	origTokenA := srvA.ValidToken
	origTokenB := srvB.ValidToken
	if err := rt.cfgStore.UpsertHost(hostA); err != nil {
		t.Fatalf("UpsertHost A: %v", err)
	}
	if err := rt.cfgStore.SaveSecret(hostA.ID, origTokenA); err != nil {
		t.Fatalf("SaveSecret A: %v", err)
	}
	if err := rt.cfgStore.UpsertHost(hostB); err != nil {
		t.Fatalf("UpsertHost B: %v", err)
	}
	if err := rt.cfgStore.SaveSecret(hostB.ID, origTokenB); err != nil {
		t.Fatalf("SaveSecret B: %v", err)
	}

	if err := rt.store.ConnectHost(context.Background(), hostA.ID); err != nil {
		t.Fatalf("ConnectHost A: %v", err)
	}
	coreA := workspaceCore(t, rt)
	if coreA.WorkspaceScope == "" || coreA.WorkspaceGeneration == 0 {
		t.Fatalf("expected verified Host A workspace stamp, got %+v", coreA)
	}

	// Switch to Host B so Host A's stamp becomes stale.
	if err := rt.store.ConnectHost(context.Background(), hostB.ID); err != nil {
		t.Fatalf("ConnectHost B: %v", err)
	}
	coreB := workspaceCore(t, rt)
	if coreB.WorkspaceScope == coreA.WorkspaceScope || coreB.WorkspaceGeneration <= coreA.WorkspaceGeneration {
		t.Fatalf("expected workspace generation/scope advance on switch: A=%+v B=%+v", coreA, coreB)
	}

	dispatchStamped := func(action string, payload any, scope string, gen uint64) (ActionResponse, error) {
		t.Helper()
		var rawPayload json.RawMessage
		if payload != nil {
			b, mErr := json.Marshal(payload)
			if mErr != nil {
				t.Fatalf("marshal payload %s: %v", action, mErr)
			}
			rawPayload = b
		}
		reqBytes, mErr := json.Marshal(ActionRequest{
			ID:                  "stamped_" + action,
			Type:                action,
			WorkspaceScope:      scope,
			WorkspaceGeneration: gen,
			Payload:             rawPayload,
		})
		if mErr != nil {
			t.Fatalf("marshal request %s: %v", action, mErr)
		}
		out, dErr := rt.Dispatch(reqBytes)
		var resp ActionResponse
		if uErr := json.Unmarshal(out, &resp); uErr != nil {
			t.Fatalf("decode response %s: %v (%s)", action, uErr, string(out))
		}
		return resp, dErr
	}

	const laToken = "apns-la:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	staleActions := []struct {
		action  string
		payload any
	}{
		{"push.configure", map[string]any{"enabled": true, "manual_token": "ExpoPushToken[stale_switch_token_12345]"}},
		{"push.syncGrant", nil},
		{"push.syncLiveActivityGrant", map[string]any{"token_kind": api.LiveActivityTokenKindPushToStart, "token": laToken}},
		{"push.clearLiveActivityGrant", map[string]any{}},
		{"push.register", nil},
		{"host.rotateToken", nil},
	}
	for _, tc := range staleActions {
		resp, dErr := dispatchStamped(tc.action, tc.payload, coreA.WorkspaceScope, coreA.WorkspaceGeneration)
		if !errors.Is(dErr, context.Canceled) || resp.OK || resp.Code != "WORKSPACE_CHANGED" {
			t.Fatalf("stale stamped %s = (ok=%v code=%q err=%v), want WORKSPACE_CHANGED/context.Canceled", tc.action, resp.OK, resp.Code, dErr)
		}
	}
	if tok, _ := rt.cfgStore.LoadDevicePushToken(); tok != "" {
		t.Fatalf("stale stamped push.configure persisted token %q", tok)
	}
	if savedB, ok := rt.cfgStore.Host(hostB.ID); !ok || savedB.PushEnabled {
		t.Fatalf("stale stamped push.configure mutated Host B: %+v", savedB)
	}
	if rotateBCount.Load() != 0 {
		t.Fatalf("stale stamped host.rotateToken hit Host B %d times", rotateBCount.Load())
	}

	// Mid-flight workspace switch during stamped push.syncLiveActivityGrant and host.rotateToken.
	if err := rt.store.ConnectHost(context.Background(), hostA.ID); err != nil {
		t.Fatalf("reconnect Host A: %v", err)
	}
	coreA2 := workspaceCore(t, rt)

	type dispatchRes struct {
		resp ActionResponse
		err  error
	}
	laDone := make(chan dispatchRes, 1)
	rotDone := make(chan dispatchRes, 1)
	go func() {
		resp, dErr := dispatchStamped("push.syncLiveActivityGrant", map[string]any{
			"token_kind": api.LiveActivityTokenKindPushToStart,
			"token":      laToken,
		}, coreA2.WorkspaceScope, coreA2.WorkspaceGeneration)
		laDone <- dispatchRes{resp, dErr}
	}()
	go func() {
		resp, dErr := dispatchStamped("host.rotateToken", nil, coreA2.WorkspaceScope, coreA2.WorkspaceGeneration)
		rotDone <- dispatchRes{resp, dErr}
	}()

	for name, ch := range map[string]chan struct{}{
		"push.syncLiveActivityGrant": pushEntered,
		"host.rotateToken":           rotateEntered,
	} {
		select {
		case <-ch:
		case <-time.After(3 * time.Second):
			close(releasePush)
			close(releaseRotate)
			t.Fatalf("timed out waiting for in-flight %s", name)
		}
	}

	// Switch to Host B while both Host A actions are in flight.
	if err := rt.store.ConnectHost(context.Background(), hostB.ID); err != nil {
		t.Fatalf("ConnectHost B mid-flight: %v", err)
	}
	close(releasePush)
	close(releaseRotate)

	laRes := <-laDone
	if !errors.Is(laRes.err, context.Canceled) || laRes.resp.OK || laRes.resp.Code != "WORKSPACE_CHANGED" {
		t.Fatalf("in-flight push.syncLiveActivityGrant after switch = (ok=%v code=%q err=%v), want WORKSPACE_CHANGED", laRes.resp.OK, laRes.resp.Code, laRes.err)
	}
	rotRes := <-rotDone
	if !errors.Is(rotRes.err, context.Canceled) || rotRes.resp.OK || rotRes.resp.Code != "WORKSPACE_CHANGED" {
		t.Fatalf("in-flight host.rotateToken after switch = (ok=%v code=%q err=%v), want WORKSPACE_CHANGED", rotRes.resp.OK, rotRes.resp.Code, rotRes.err)
	}

	// Verify Host B push status and Host A/B secrets were not polluted by canceled in-flight calls.
	if rt.store.Snapshot().PushStatus.LiveActivityGrantActive {
		t.Fatal("Host B PushStatus.LiveActivityGrantActive polluted by canceled Host A sync")
	}
	if secA, _ := rt.cfgStore.LoadSecret(hostA.ID); secA != origTokenA {
		t.Fatalf("canceled in-flight host.rotateToken overwrote Host A secret: got %q want %q", secA, origTokenA)
	}
	if secB, _ := rt.cfgStore.LoadSecret(hostB.ID); secB != origTokenB {
		t.Fatalf("canceled in-flight host.rotateToken polluted Host B secret: got %q want %q", secB, origTokenB)
	}
}

type progressRecordingHost struct {
	mu   sync.Mutex
	reqs []HostCallRequest
}

func (h *progressRecordingHost) OnEvent([]byte) {}

func (h *progressRecordingHost) CallHost(reqJSON []byte) ([]byte, error) {
	var req HostCallRequest
	_ = json.Unmarshal(reqJSON, &req)
	h.mu.Lock()
	h.reqs = append(h.reqs, req)
	h.mu.Unlock()
	raw, _ := json.Marshal(HostCallResponse{V: 1, OK: true})
	return raw, nil
}

func TestHostAndroidProgressNotifierForwardsSourceSessionStamp(t *testing.T) {
	t.Parallel()

	host := &progressRecordingHost{}
	notifier := hostAndroidProgressNotifier{host: host}
	err := notifier.ShowOrUpdate(pushbridge.AndroidProgressNotification{
		ChannelID:      "lingerx_progress",
		Ongoing:        true,
		DeepLinkURI:    "lingerx://room/room_1",
		SessionEpoch:   9,
		WorkspaceScope: "scope_beta",
		HostProfileID:  "relay_0123456789ab",
		PrivacyEpoch:   4,
		Payload: pushbridge.LiveActivityPushPayload{
			HostID: "0123456789abcdef0123456789abcdef",
			RoomID: "room_1",
			State:  "working",
		},
	})
	if err != nil {
		t.Fatalf("ShowOrUpdate: %v", err)
	}
	if err := notifier.CancelStamped(pushbridge.AndroidProgressCancelRequest{
		HostID:         "0123456789abcdef0123456789abcdef",
		SessionEpoch:   9,
		WorkspaceScope: "scope_beta",
		HostProfileID:  "relay_0123456789ab",
		PrivacyEpoch:   4,
	}); err != nil {
		t.Fatalf("CancelStamped: %v", err)
	}

	host.mu.Lock()
	defer host.mu.Unlock()
	if len(host.reqs) != 2 || host.reqs[0].Op != "notify.androidProgress" || host.reqs[1].Op != "notify.androidProgress" {
		t.Fatalf("expected 2 notify.androidProgress host ops, got %+v", host.reqs)
	}
	upsertArgs := host.reqs[0].Args
	if upsertArgs["action"] != "upsert" {
		t.Fatalf("expected action=upsert, got %v", upsertArgs["action"])
	}
	if epoch, ok := upsertArgs["session_epoch"].(float64); !ok || uint64(epoch) != 9 {
		t.Fatalf("expected session_epoch=9, got %#v", upsertArgs["session_epoch"])
	}
	if upsertArgs["workspace_scope"] != "scope_beta" {
		t.Fatalf("expected workspace_scope=scope_beta, got %#v", upsertArgs["workspace_scope"])
	}
	if upsertArgs["host_profile_id"] != "relay_0123456789ab" {
		t.Fatalf("expected host_profile_id=relay_0123456789ab, got %#v", upsertArgs["host_profile_id"])
	}
	if pEpoch, ok := upsertArgs["privacy_epoch"].(float64); !ok || uint64(pEpoch) != 4 {
		t.Fatalf("expected privacy_epoch=4 on upsert, got %#v", upsertArgs["privacy_epoch"])
	}

	cancelArgs := host.reqs[1].Args
	if cancelArgs["action"] != "cancel" || cancelArgs["host_id"] != "0123456789abcdef0123456789abcdef" {
		t.Fatalf("unexpected cancel args: %+v", cancelArgs)
	}
	if epoch, ok := cancelArgs["session_epoch"].(float64); !ok || uint64(epoch) != 9 {
		t.Fatalf("expected session_epoch=9 on cancel, got %#v", cancelArgs["session_epoch"])
	}
	if cancelArgs["workspace_scope"] != "scope_beta" || cancelArgs["host_profile_id"] != "relay_0123456789ab" {
		t.Fatalf("expected workspace_scope & host_profile_id on cancel, got %+v", cancelArgs)
	}
	if pEpoch, ok := cancelArgs["privacy_epoch"].(float64); !ok || uint64(pEpoch) != 4 {
		t.Fatalf("expected privacy_epoch=4 on cancel, got %#v", cancelArgs["privacy_epoch"])
	}

	// Verify lifecycle.setNotificationPrivacyEpoch action dispatches cleanly through Runtime
	// BOTH when unlocked AND while biometricLocked == true (R10 Fix #2)!
	rt := startDemoSettingsDepthRuntime(t)
	lockResp, _, _, lockErr := dispatchSettingsDepthJSON(t, rt, "lifecycle.setBiometricLocked", map[string]any{
		"locked": true,
	})
	if lockErr != nil || !lockResp.OK {
		t.Fatalf("lifecycle.setBiometricLocked failed: err=%v resp=%+v", lockErr, lockResp)
	}
	resp, _, _, dErr := dispatchSettingsDepthJSON(t, rt, "lifecycle.setNotificationPrivacyEpoch", map[string]any{
		"privacy_epoch": 5,
	})
	if dErr != nil || !resp.OK {
		t.Fatalf("lifecycle.setNotificationPrivacyEpoch while biometricLocked failed: err=%v resp=%+v", dErr, resp)
	}
}
