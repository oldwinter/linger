package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestRequestLiveActivityGrantAndTeamHubRoundTrip(t *testing.T) {
	t.Parallel()

	var seenGrants []map[string]string
	relayPush := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/push/grants" {
			http.NotFound(w, r)
			return
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		seenGrants = append(seenGrants, body)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.PushGrantResponse{
			Grant:     "la_grant_" + body["platform"],
			ExpiresAt: "2030-01-01T00:00:00Z",
		})
	}))
	defer relayPush.Close()

	ctx := context.Background()
	laToken := "apns-la:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	laResp, err := api.RequestLiveActivityGrant(ctx, relayPush.Client(), relayPush.URL, laToken, "", "a1b2c3d4e5f60718293a4b5c6d7e8f90", "en")
	if err != nil {
		t.Fatalf("RequestLiveActivityGrant(apns-la): %v", err)
	}
	if laResp.Grant != "la_grant_ios_liveactivity" {
		t.Fatalf("unexpected iOS Live Activity grant: %+v", laResp)
	}

	fcmResp, err := api.RequestLiveActivityGrant(ctx, relayPush.Client(), relayPush.URL, "fcm:android_tok_9876543210", "", "a1b2c3d4e5f60718293a4b5c6d7e8f90", "zh")
	if err != nil {
		t.Fatalf("RequestLiveActivityGrant(fcm): %v", err)
	}
	if fcmResp.Grant != "la_grant_android" {
		t.Fatalf("unexpected Android FCM grant: %+v", fcmResp)
	}

	if _, err := api.RequestLiveActivityGrant(ctx, relayPush.Client(), relayPush.URL, "apns-la:deadbeef", "android", "host1", "en"); err == nil {
		t.Fatal("expected platform mismatch error for apns-la with android platform")
	}

	// Verify PUT and DELETE /v0/me/phone/live-activity-grant against FakeServer.
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	enabled := true
	if err := cl.PutPhoneLiveActivityGrant(ctx, api.PhoneLiveActivityGrantRequest{
		TokenKind:      api.LiveActivityTokenKindPushToStart,
		Grant:          laResp.Grant,
		HandoffEnabled: &enabled,
	}); err != nil {
		t.Fatalf("PutPhoneLiveActivityGrant(push_to_start): %v", err)
	}
	if err := cl.PutPhoneLiveActivityGrant(ctx, api.PhoneLiveActivityGrantRequest{
		TokenKind:  api.LiveActivityTokenKindActivityUpdate,
		Grant:      "la_update_grant_1",
		ActivityID: "act_42",
	}); err != nil {
		t.Fatalf("PutPhoneLiveActivityGrant(activity_update): %v", err)
	}

	grants := srv.SnapshotLiveActivityGrants()
	if len(grants) != 2 || grants[api.LiveActivityTokenKindActivityUpdate].ActivityID != "act_42" {
		t.Fatalf("unexpected stored grants: %+v", grants)
	}

	if err := cl.DeletePhoneLiveActivityGrant(ctx, api.LiveActivityTokenKindActivityUpdate); err != nil {
		t.Fatalf("DeletePhoneLiveActivityGrant(activity_update): %v", err)
	}
	if len(srv.SnapshotLiveActivityGrants()) != 1 {
		t.Fatalf("expected 1 remaining grant after targeted delete, got %+v", srv.SnapshotLiveActivityGrants())
	}

	if err := cl.DeletePhoneLiveActivityGrant(ctx, ""); err != nil {
		t.Fatalf("DeletePhoneLiveActivityGrant(all): %v", err)
	}
	if len(srv.SnapshotLiveActivityGrants()) != 0 {
		t.Fatalf("expected 0 remaining grants after delete-all, got %+v", srv.SnapshotLiveActivityGrants())
	}
}

func TestSubmitQuickAskAnsweredAndQueued(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx := context.Background()
	ans, err := cl.SubmitQuickAsk(ctx, srv.TenantID, api.TenantQuickAskRequest{
		Utterance:    "Summarize overnight runs",
		Source:       "action_button",
		IncludeAudio: true,
		TimeoutMs:    15000,
	})
	if err != nil {
		t.Fatalf("SubmitQuickAsk(answered): %v", err)
	}
	if ans.Status != api.QuickAskStatusAnswered || ans.RoomID == "" || ans.ReplyText == "" || ans.ReplyAudioBase64 == "" {
		t.Fatalf("unexpected answered QuickAsk response: %+v", ans)
	}

	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) {
		st.QuickAskMode = api.QuickAskStatusQueued
		st.QuickAskFriendlyQueued = "Still working on your Mac."
	})
	queued, err := cl.SubmitQuickAsk(ctx, srv.TenantID, api.TenantQuickAskRequest{
		Utterance:    "Run full audit",
		Source:       "unknown_source",
		IncludeAudio: false,
	})
	if err != nil {
		t.Fatalf("SubmitQuickAsk(queued): %v", err)
	}
	if queued.Status != api.QuickAskStatusQueued || queued.FriendlyStatusMessage != "Still working on your Mac." {
		t.Fatalf("unexpected queued QuickAsk response: %+v", queued)
	}

	reqs := srv.SnapshotQuickAskRequests()
	if len(reqs) != 2 || reqs[0].Source != api.QuickAskSourceActionButton || reqs[1].Source != api.QuickAskSourceMobile {
		t.Fatalf("unexpected recorded quick-ask requests: %+v", reqs)
	}
}
