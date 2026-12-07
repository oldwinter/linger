package corebridge

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

type fakeHostBridge struct {
	mu      sync.Mutex
	secrets map[string]string // key -> base64 value
	prefs   map[string]json.RawMessage
	events  []EventEnvelope
	ops     []string
}

func newFakeHostBridge() *fakeHostBridge {
	return &fakeHostBridge{
		secrets: map[string]string{},
		prefs:   map[string]json.RawMessage{},
	}
}

func (f *fakeHostBridge) OnEvent(eventJSON []byte) {
	var ev EventEnvelope
	if json.Unmarshal(eventJSON, &ev) == nil {
		f.mu.Lock()
		f.events = append(f.events, ev)
		f.mu.Unlock()
	}
}

func (f *fakeHostBridge) CallHost(reqJSON []byte) ([]byte, error) {
	var req HostCallRequest
	if err := json.Unmarshal(reqJSON, &req); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ops = append(f.ops, req.Op)
	switch req.Op {
	case "secrets.get":
		key, _ := req.Args["key"].(string)
		val, ok := f.secrets[key]
		if !ok {
			return json.Marshal(HostCallResponse{V: SchemaVersion, OK: false, Code: "NotFound", Message: "missing"})
		}
		raw, _ := json.Marshal(map[string]string{"value_base64": val})
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true, Data: raw})
	case "secrets.set":
		key, _ := req.Args["key"].(string)
		val, _ := req.Args["value_base64"].(string)
		f.secrets[key] = val
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true})
	case "secrets.delete":
		key, _ := req.Args["key"].(string)
		delete(f.secrets, key)
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true})
	case "push.register":
		raw, _ := json.Marshal(map[string]string{"token": "fcm_test_token_123"})
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true, Data: raw})
	case "updater.appInfo":
		raw, _ := json.Marshal(map[string]any{
			"version_name":         "0.4.0",
			"version_code":         40,
			"primary_abi":          "arm64-v8a",
			"supported_abis":       []string{"arm64-v8a"},
			"can_install_packages": true,
			"can_self_install":     true,
		})
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: true, Data: raw})
	default:
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: false, Code: "Unsupported", Message: req.Op})
	}
}

func (f *fakeHostBridge) hasEvent(typ string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, ev := range f.events {
		if ev.Type == typ {
			return true
		}
	}
	return false
}

func TestAvatarCanonicalOrderAndDeterministicHash(t *testing.T) {
	if len(CanonicalAgentAvatarKeys) != 24 {
		t.Fatalf("expected 24 canonical avatars, got %d", len(CanonicalAgentAvatarKeys))
	}
	if CanonicalAgentAvatarKeys[0] != "figure:panther:3B6969" {
		t.Fatalf("unexpected first avatar: %s", CanonicalAgentAvatarKeys[0])
	}
	if CanonicalAgentAvatarKeys[5] != "figure:polar_bear:BA4734" {
		t.Fatalf("unexpected polar_bear index 5: %s", CanonicalAgentAvatarKeys[5])
	}
	if CanonicalAgentAvatarKeys[23] != "figure:frog:4A644E" {
		t.Fatalf("unexpected last avatar: %s", CanonicalAgentAvatarKeys[23])
	}

	// Verify exact hash*31 parity with apps/web/src/features/rooms/members/agent-avatar.ts.
	seed := "act_agent_42"
	var expected uint32
	for _, r := range seed {
		expected = expected*31 + uint32(r)
	}
	wantKey := CanonicalAgentAvatarKeys[int(expected%24)]
	if got := AvatarKeyFromSeed(seed); got != wantKey {
		t.Fatalf("AvatarKeyFromSeed(%q) = %q, want %q", seed, got, wantKey)
	}

	// Explicit TenantAgent.AvatarKey overrides fallback hash; invalid key falls back.
	configured := "figure:polar_bear:BA4734"
	invalid := "figure:unicorn:123456"
	imgURL := "/v0/avatars/custom.webp"
	agents := []api.TenantAgent{
		{Actor: api.Actor{ID: "ag_1", Kind: "agent", DisplayName: "Scout"}, AvatarKey: &configured, AvatarImageURL: &imgURL},
		{Actor: api.Actor{ID: "ag_2", Kind: "agent", DisplayName: "Fallback"}, AvatarKey: &invalid},
	}
	actors := []api.Actor{
		{ID: "hu_1", Kind: "human", DisplayName: "Alex"},
		{ID: "ag_3", Kind: "agent", DisplayName: "Unlisted"},
	}
	m := BuildActorAvatarMap(agents, actors, nil, nil)
	if m["ag_1"].Drawable != "avatar_polar_bear" || m["ag_1"].BgHex != "#BA4734" || m["ag_1"].ImageURL != imgURL {
		t.Fatalf("unexpected ag_1 avatar: %+v", m["ag_1"])
	}
	if m["ag_2"].Key != AvatarKeyFromSeed("ag_2") {
		t.Fatalf("expected invalid key fallback for ag_2, got %+v", m["ag_2"])
	}
	if m["ag_3"].Key != AvatarKeyFromSeed("ag_3") {
		t.Fatalf("expected deterministic hash for ag_3, got %+v", m["ag_3"])
	}
	if _, hasHuman := m["hu_1"]; hasHuman {
		t.Fatalf("did not expect human actor in agent avatar map")
	}
}

func TestDemoModeSnapshotsAndInteractiveActions(t *testing.T) {
	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:    t.TempDir(),
		CacheDir:   t.TempDir(),
		AppVersion: "0.4.0",
		Platform:   "android",
		Locale:     "en-US",
		DemoMode:   true,
	})
	rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	snapBytes, err := rt.Snapshot([]byte(`{"scopes":["core","hosts","discovered","rooms","room:room_acme","live","settings","diagnostics"]}`))
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var snapResp struct {
		OK   bool   `json:"ok"`
		Rev  uint64 `json:"rev"`
		Data struct {
			Core     CoreScopeDTO       `json:"core"`
			Rooms    RoomsScopeDTO      `json:"rooms"`
			RoomAcme RoomDetailScopeDTO `json:"room:room_acme"`
			Live     LiveScopeDTO       `json:"live"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snapBytes, &snapResp); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	if !snapResp.OK || !snapResp.Data.Core.DemoMode {
		t.Fatalf("expected demo core snapshot OK, got %+v", snapResp.Data.Core)
	}
	if len(snapResp.Data.Rooms.Rooms) < 4 {
		t.Fatalf("expected >=4 demo rooms, got %d", len(snapResp.Data.Rooms.Rooms))
	}
	if av, ok := snapResp.Data.Rooms.ActorAvatars["act_scout"]; !ok || av.Drawable != "avatar_polar_bear" {
		t.Fatalf("expected Scout polar_bear avatar, got %+v", av)
	}
	if len(snapResp.Data.Live.PendingDecisions) != 1 || len(snapResp.Data.Live.BlockedTerminals) != 1 {
		t.Fatalf("expected 1 demo pending decision and 1 blocked terminal, got %d / %d",
			len(snapResp.Data.Live.PendingDecisions), len(snapResp.Data.Live.BlockedTerminals))
	}

	// since_rev short-circuits when unchanged.
	unchangedReq, _ := json.Marshal(SnapshotRequest{Scopes: []string{"core"}, SinceRev: snapResp.Rev})
	unchangedBytes, err := rt.Snapshot(unchangedReq)
	if err != nil {
		t.Fatalf("Snapshot since_rev: %v", err)
	}
	var unc SnapshotResponse
	if err := json.Unmarshal(unchangedBytes, &unc); err != nil || !unc.Unchanged {
		t.Fatalf("expected unchanged=true, got %s (%v)", string(unchangedBytes), err)
	}

	// Send message & approve inline decision card in demo mode.
	if _, err := rt.Dispatch([]byte(`{"id":"m1","type":"rooms.sendMessage","payload":{"room_id":"room_acme","text":"Ship it!"}}`)); err != nil {
		t.Fatalf("rooms.sendMessage: %v", err)
	}
	if _, err := rt.Dispatch([]byte(`{"id":"d1","type":"rooms.decideCard","payload":{"room_id":"room_acme","decision_id":"dec_tests","decision":"approved"}}`)); err != nil {
		t.Fatalf("rooms.decideCard: %v", err)
	}
	if _, err := rt.Dispatch([]byte(`{"id":"r1","type":"rooms.markRead","payload":{"room_id":"room_acme"}}`)); err != nil {
		t.Fatalf("rooms.markRead: %v", err)
	}
	voiceBytes, err := rt.Dispatch([]byte(`{"id":"v1","type":"voice.prepareSession","payload":{"room_id":"room_scout","purpose":"chat_live"}}`))
	if err != nil {
		t.Fatalf("voice.prepareSession: %v", err)
	}
	if !strings.Contains(string(voiceBytes), `"allowed":true`) || !strings.Contains(string(voiceBytes), `"linger-live-reply"`) {
		t.Fatalf("unexpected voice prepare response: %s", string(voiceBytes))
	}

	// Theme & language preference events emit to HostBridge.
	if _, err := rt.Dispatch([]byte(`{"type":"prefs.setTheme","payload":{"theme":"dark"}}`)); err != nil {
		t.Fatalf("prefs.setTheme: %v", err)
	}
	if _, err := rt.Dispatch([]byte(`{"type":"prefs.setLanguage","payload":{"language":"zh-Hans"}}`)); err != nil {
		t.Fatalf("prefs.setLanguage: %v", err)
	}
	i18nBytes, err := rt.Dispatch([]byte(`{"type":"i18n.format","payload":{"key":"tab.rooms"}}`))
	if err != nil || !strings.Contains(string(i18nBytes), "\u623f\u95f4") {
		t.Fatalf("expected localized zh-Hans tab.rooms, got %s (%v)", string(i18nBytes), err)
	}
	if _, err := rt.Dispatch([]byte(`{"type":"prefs.setLanguage","payload":{"language":"en"}}`)); err != nil {
		t.Fatalf("restore EN locale: %v", err)
	}

	time.Sleep(25 * time.Millisecond)
	if !host.hasEvent("snapshot.changed") || !host.hasEvent("theme.changed") || !host.hasEvent("locale.changed") {
		t.Fatalf("expected coalesced snapshot/theme/locale events, got %+v", host.events)
	}

	// Verify decision was resolved and message appended.
	afterBytes, _ := rt.Snapshot([]byte(`{"scopes":["live","room:room_acme"]}`))
	if strings.Contains(string(afterBytes), `"status":"pending"`) {
		t.Fatalf("expected demo approval resolved, got %s", string(afterBytes))
	}
	if !strings.Contains(string(afterBytes), "Ship it!") {
		t.Fatalf("expected appended message in room_acme snapshot")
	}
}

func TestHostSecretsRoundTripAndMediaFetchCache(t *testing.T) {
	host := newFakeHostBridge()
	sec := hostSecretsBackend{host: host}
	if err := sec.Set("host:h1:credential", []byte("lmc_secret_abc")); err != nil {
		t.Fatalf("sec.Set: %v", err)
	}
	got, err := sec.Get("host:h1:credential")
	if err != nil || string(got) != "lmc_secret_abc" {
		t.Fatalf("sec.Get = %q (%v)", string(got), err)
	}
	if raw := host.secrets["host:h1:credential"]; raw != base64.StdEncoding.EncodeToString([]byte("lmc_secret_abc")) {
		t.Fatalf("expected base64 secret stored in host, got %q", raw)
	}
	if err := sec.Delete("host:h1:credential"); err != nil {
		t.Fatalf("sec.Delete: %v", err)
	}
	if _, err := sec.Get("host:h1:credential"); err == nil {
		t.Fatalf("expected error after delete")
	}

	// Authenticated media fetch hits disk cache on second call.
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.Header().Set("Content-Type", "image/webp")
		_, _ = w.Write([]byte("RIFFmockwebp"))
	}))
	defer srv.Close()

	mc := newMediaCache(t.TempDir())
	res1, err := mc.fetch(t.Context(), srv.Client(), srv.URL, "/v0/avatars/scout.webp", false)
	if err != nil || res1.Cached || res1.Mime != "image/webp" || !strings.HasSuffix(res1.Path, ".webp") {
		t.Fatalf("first fetch unexpected: %+v (%v)", res1, err)
	}
	data, err := os.ReadFile(res1.Path)
	if err != nil || string(data) != "RIFFmockwebp" {
		t.Fatalf("cached file contents mismatch: %q (%v)", string(data), err)
	}
	res2, err := mc.fetch(t.Context(), srv.Client(), srv.URL, "/v0/avatars/scout.webp", false)
	if err != nil || !res2.Cached || hits != 1 {
		t.Fatalf("expected cached hit without HTTP refetch: %+v hits=%d err=%v", res2, hits, err)
	}
}

func TestUnknownActionAndStoppedRuntime(t *testing.T) {
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	resp, dErr := rt.Dispatch([]byte(`{"id":"u1","type":"does.not.exist"}`))
	if dErr == nil || !strings.Contains(string(resp), `"code":"UNKNOWN_ACTION"`) {
		t.Fatalf("expected UNKNOWN_ACTION, got %s (%v)", string(resp), dErr)
	}
	if err := rt.Stop(); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	// Stop is idempotent.
	if err := rt.Stop(); err != nil {
		t.Fatalf("second Stop: %v", err)
	}
	resp, dErr = rt.Dispatch([]byte(`{"type":"lifecycle.clearError"}`))
	if dErr == nil || !strings.Contains(string(resp), `"code":"STOPPED"`) {
		t.Fatalf("expected STOPPED after Stop, got %s (%v)", string(resp), dErr)
	}
}
