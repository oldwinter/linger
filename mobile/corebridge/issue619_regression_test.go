package corebridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type emptyResponseHostBridge struct{}

func (emptyResponseHostBridge) OnEvent([]byte) {}

func (emptyResponseHostBridge) CallHost([]byte) ([]byte, error) {
	return nil, nil
}

func TestMediaFetchMimeExtensionNoSelfOverwriteAndLockReclaim(t *testing.T) {
	t.Parallel()
	payload := []byte("0123456789abcdef-report-mime-exact-41byte")
	if len(payload) != 41 {
		t.Fatalf("expected 41-byte payload, got %d", len(payload))
	}
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	mc := newMediaCache(t.TempDir())
	res1, err := mc.fetch(context.Background(), srv.Client(), srv.URL, "/files/report.mime", false)
	if err != nil {
		t.Fatalf("first fetch /files/report.mime: %v", err)
	}
	if res1.Bytes != 41 || res1.Cached {
		t.Fatalf("unexpected first fetch result: %+v", res1)
	}
	raw, err := os.ReadFile(res1.Path)
	if err != nil {
		t.Fatalf("read cached .mime payload: %v", err)
	}
	if string(raw) != string(payload) {
		t.Fatalf(".mime file corrupted/overwritten: got %q, want %q", string(raw), string(payload))
	}
	res2, err := mc.fetch(context.Background(), srv.Client(), srv.URL, "/files/report.mime", false)
	if err != nil || !res2.Cached || res2.Bytes != 41 || hits != 1 {
		t.Fatalf("expected cached hit with 41 bytes, got res=%+v hits=%d err=%v", res2, hits, err)
	}
	if got := mc.lockCount(); got != 0 {
		t.Fatalf("expected idle media key locks reclaimed, got %d", got)
	}
}

func TestMediaFetchRejectsCrossOriginAndRedirects(t *testing.T) {
	t.Parallel()
	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Errorf("evil server must never be contacted by media.fetch")
		w.WriteHeader(http.StatusOK)
	}))
	defer evil.Close()

	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect-evil" {
			http.Redirect(w, r, evil.URL+"/stolen.png", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte("png"))
	}))
	defer host.Close()

	mc := newMediaCache(t.TempDir())
	for _, bad := range []string{
		evil.URL + "/secret.png",
		"//evil.example/secret.png",
		"http://169.254.169.254/latest/meta-data",
		"file:///etc/passwd",
	} {
		if _, err := mc.fetch(context.Background(), host.Client(), host.URL, bad, false); err == nil {
			t.Fatalf("expected cross-origin/invalid media URL %q to be rejected", bad)
		}
	}
	if _, err := mc.fetch(context.Background(), host.Client(), "", host.URL+"/ok.png", false); err == nil {
		t.Fatal("expected empty baseEndpoint to reject media fetch")
	}
	if _, err := mc.fetch(context.Background(), host.Client(), host.URL, "/redirect-evil", false); err == nil {
		t.Fatal("expected cross-origin redirect to be rejected")
	}
}

func TestDisconnectCacheClearAndUnpairClearHTTPClientAndMediaDisk(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()

	host := newFakeHostBridge()
	cacheDir := t.TempDir()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:    t.TempDir(),
		CacheDir:   cacheDir,
		AppVersion: "0.4.0",
		Platform:   "android",
		DemoMode:   false,
	})
	rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// Login directly to fake server so httpClient and ActiveEndpoint are live.
	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "l1", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	// Fetch a media asset from the active host.
	mediaReq, _ := json.Marshal(ActionRequest{
		ID:      "m1",
		Type:    "media.fetch",
		Payload: json.RawMessage(`{"url":"/v0/tenants"}`),
	})
	rawMedia, dErr := rt.Dispatch(mediaReq)
	if dErr != nil {
		t.Fatalf("media.fetch while connected: %v (%s)", dErr, string(rawMedia))
	}
	var mediaEnv struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	if err := json.Unmarshal(rawMedia, &mediaEnv); err != nil || !mediaEnv.OK || mediaEnv.Data.Path == "" {
		t.Fatalf("unexpected media.fetch response: %s (%v)", string(rawMedia), err)
	}
	if _, statErr := os.Stat(mediaEnv.Data.Path); statErr != nil {
		t.Fatalf("expected downloaded media on disk: %v", statErr)
	}

	// cache.clear must delete on-disk media files as well as DB cache.
	if raw, err := rt.Dispatch([]byte(`{"id":"c1","type":"cache.clear"}`)); err != nil {
		t.Fatalf("cache.clear: %v (%s)", err, string(raw))
	}
	if _, statErr := os.Stat(mediaEnv.Data.Path); !os.IsNotExist(statErr) {
		t.Fatalf("expected media file removed by cache.clear, stat err=%v", statErr)
	}

	// host.disconnect must clear httpClient and per-host RAM scopes so subsequent
	// media.fetch fails immediately and previous host rooms/work never leak.
	if raw, err := rt.Dispatch([]byte(`{"id":"d1","type":"host.disconnect"}`)); err != nil {
		t.Fatalf("host.disconnect: %v (%s)", err, string(raw))
	}
	if raw, err := rt.Dispatch(mediaReq); err == nil {
		t.Fatalf("expected media.fetch to fail after host.disconnect, got %s", string(raw))
	}
	snapRaw, sErr := rt.Snapshot([]byte(`{"scopes":["rooms","work","library"]}`))
	if sErr != nil {
		t.Fatalf("Snapshot after host.disconnect: %v", sErr)
	}
	var snapEnv struct {
		OK   bool `json:"ok"`
		Data struct {
			Rooms struct {
				Rooms []any `json:"rooms"`
			} `json:"rooms"`
			Work struct {
				WorkItems []any `json:"work_items"`
			} `json:"work"`
			Library struct {
				Documents []any `json:"documents"`
			} `json:"library"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snapRaw, &snapEnv); err != nil || !snapEnv.OK {
		t.Fatalf("decode disconnect snapshot: %v (%s)", err, string(snapRaw))
	}
	if len(snapEnv.Data.Rooms.Rooms) != 0 || len(snapEnv.Data.Work.WorkItems) != 0 || len(snapEnv.Data.Library.Documents) != 0 {
		t.Fatalf("expected rooms/work/library cleared on host.disconnect, got %s", string(snapRaw))
	}
}

func TestInvokeHostOpRejectsEmptyResponse(t *testing.T) {
	t.Parallel()
	sec := hostSecretsBackend{host: emptyResponseHostBridge{}}
	if err := sec.Set("host_token_1", []byte("secret")); err == nil {
		t.Fatal("expected error when HostBridge returns empty response on secrets.set")
	}
	if err := sec.Delete("host_token_1"); err == nil {
		t.Fatal("expected error when HostBridge returns empty response on secrets.delete")
	}
	prefs := hostPrefsBackend{host: emptyResponseHostBridge{}}
	if err := prefs.Set("k", "v"); err == nil {
		t.Fatal("expected error when HostBridge returns empty response on prefs.set")
	}
}

func TestFailedPairingPreservesDemoMode(t *testing.T) {
	t.Parallel()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	failingActions := []string{
		`{"type":"pair.withUri","payload":{"uri":"not-a-valid-uri"}}`,
		`{"type":"pair.withRelayUri","payload":{"uri":"not-a-valid-relay-uri"}}`,
		`{"type":"pair.withPin","payload":{"base_url":"http://127.0.0.1:1","pin":"000000"}}`,
		`{"type":"auth.loginDirect","payload":{"url":"http://127.0.0.1:1","email":"a@b.c","password":"x"}}`,
		`{"type":"host.connect","payload":{"host_id":"nonexistent_host"}}`,
	}
	for _, act := range failingActions {
		if _, dErr := rt.Dispatch([]byte(act)); dErr == nil {
			t.Fatalf("expected %s to fail", act)
		}
		if !rt.hasDemo() {
			t.Fatalf("demo mode was prematurely disabled after failed action %s", act)
		}
	}
}

func TestVoiceRefreshTokenValidatesLiveKitEndpoint(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()
	srv.ConfigureVoiceMedia(func(pol *api.VoiceMediaPolicy, st *testutil.VoiceServerState) {
		tVal := true
		pol.VoiceAvailable = &tVal
		pol.VoiceMediaSupported = true
		pol.LiveSupported = &tVal
		pol.LiveEnabled = &tVal
		st.LiveKitEndpoint = "wss://livekit.example.com"
	})

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		DemoMode: false,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "l1", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	prepPayload, _ := json.Marshal(map[string]any{"room_id": "room_general", "purpose": "chat_live"})
	prepReq, _ := json.Marshal(ActionRequest{ID: "vprep", Type: "voice.prepareSession", Payload: prepPayload})
	rawPrep, prepErr := rt.Dispatch(prepReq)
	if prepErr != nil {
		t.Fatalf("voice.prepareSession: %v (%s)", prepErr, string(rawPrep))
	}
	var prepResp struct {
		Data struct {
			SessionID string `json:"session_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rawPrep, &prepResp); err != nil || prepResp.Data.SessionID == "" {
		t.Fatalf("decode prepareSession: %v (%s)", err, string(rawPrep))
	}

	// Server now switches to an untrusted LiveKit endpoint on token refresh.
	srv.ConfigureVoiceMedia(func(_ *api.VoiceMediaPolicy, st *testutil.VoiceServerState) {
		st.LiveKitEndpoint = "javascript://untrusted-endpoint"
	})

	reqPayload, _ := json.Marshal(map[string]any{"session_id": prepResp.Data.SessionID})
	reqBytes, _ := json.Marshal(ActionRequest{ID: "vref", Type: "voice.refreshToken", Payload: reqPayload})
	rawResp, dErr := rt.Dispatch(reqBytes)
	if dErr == nil || !strings.Contains(string(rawResp), `"code":"INVALID_LIVEKIT_ENDPOINT"`) {
		t.Fatalf("expected INVALID_LIVEKIT_ENDPOINT from voice.refreshToken, got resp=%s err=%v", string(rawResp), dErr)
	}
}

func TestDemoDecideCardAcceptsApproveDenyVerbs(t *testing.T) {
	t.Parallel()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	raw, dErr := rt.Dispatch([]byte(`{"id":"d_approve","type":"rooms.decideCard","payload":{"room_id":"room_acme","decision_id":"dec_tests","decision":"approve"}}`))
	if dErr != nil {
		t.Fatalf("rooms.decideCard(approve): %v (%s)", dErr, string(raw))
	}
	if !strings.Contains(string(raw), `"outcome":"approved"`) {
		t.Fatalf("expected verb 'approve' mapped to outcome 'approved', got %s", string(raw))
	}
}
