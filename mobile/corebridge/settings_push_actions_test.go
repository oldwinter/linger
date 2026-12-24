package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestPushLiveActivityGrantDemoRoundTripAndValidation(t *testing.T) {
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
