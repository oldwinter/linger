package corebridge

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/qrscan"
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
	t.Parallel()
	if len(CanonicalAgentAvatarKeys) != 81 {
		t.Fatalf("expected 81 canonical avatars, got %d", len(CanonicalAgentAvatarKeys))
	}
	if CanonicalAgentAvatarKeys[0] != "figure:note_01:DA785A" {
		t.Fatalf("unexpected first avatar: %s", CanonicalAgentAvatarKeys[0])
	}
	if CanonicalAgentAvatarKeys[1] != "figure:beat_01:DA785A" {
		t.Fatalf("unexpected second avatar: %s", CanonicalAgentAvatarKeys[1])
	}
	if CanonicalAgentAvatarKeys[2] != "figure:band_01:DA785A" {
		t.Fatalf("unexpected third avatar: %s", CanonicalAgentAvatarKeys[2])
	}
	if CanonicalAgentAvatarKeys[39] != "figure:note_14:393A44" {
		t.Fatalf("unexpected note_14 index 39: %s", CanonicalAgentAvatarKeys[39])
	}
	if CanonicalAgentAvatarKeys[79] != "figure:beat_27:698470" {
		t.Fatalf("unexpected beat_27 index 79: %s", CanonicalAgentAvatarKeys[79])
	}
	if CanonicalAgentAvatarKeys[80] != "figure:band_27:5673B0" {
		t.Fatalf("unexpected last avatar: %s", CanonicalAgentAvatarKeys[80])
	}

	// Verify exact hash*31 parity with apps/web/src/features/rooms/members/agent-avatar.ts.
	seed := "act_agent_42"
	var expected uint32
	for _, r := range seed {
		expected = expected*31 + uint32(r)
	}
	wantKey := CanonicalAgentAvatarKeys[int(expected%81)]
	if got := AvatarKeyFromSeed(seed); got != wantKey {
		t.Fatalf("AvatarKeyFromSeed(%q) = %q, want %q", seed, got, wantKey)
	}

	// Verify starter figures (note_14 at idx 39, beat_27 at idx 79) are skipped.
	if got := AvatarKeyFromSeed("seed_43"); got != "figure:beat_14:5673B0" {
		t.Fatalf("expected seed_43 to skip note_14 -> beat_14, got %q", got)
	}
	if got := AvatarKeyFromSeed("seed_80"); got != "figure:band_27:5673B0" {
		t.Fatalf("expected seed_80 to skip beat_27 -> band_27, got %q", got)
	}
	for i := range 200 {
		derived := AvatarKeyFromSeed(string(rune('a'+(i%26))) + "_" + string(rune('0'+(i%10))) + "_" + string(rune('A'+(i/10%26))))
		if strings.HasPrefix(derived, "figure:beat_27:") || strings.HasPrefix(derived, "figure:note_14:") {
			t.Fatalf("AvatarKeyFromSeed returned starter figure %q", derived)
		}
	}

	// Explicit TenantAgent.AvatarKey overrides fallback hash; legacy animal key upgrades; invalid key falls back.
	configured := "figure:note_18:DC785B"
	legacy := "figure:fox:356B70"
	invalid := "figure:unicorn:123456"
	imgURL := "/v0/avatars/custom.webp"
	agents := []api.TenantAgent{
		{Actor: api.Actor{ID: "ag_1", Kind: "agent", DisplayName: "Scout"}, AvatarKey: &configured, AvatarImageURL: &imgURL},
		{Actor: api.Actor{ID: "ag_2", Kind: "agent", DisplayName: "Fallback"}, AvatarKey: &invalid},
		{Actor: api.Actor{ID: "ag_legacy", Kind: "agent", DisplayName: "Legacy"}, AvatarKey: &legacy},
	}
	actors := []api.Actor{
		{ID: "hu_1", Kind: "human", DisplayName: "Alex"},
		{ID: "ag_3", Kind: "agent", DisplayName: "Unlisted"},
	}
	m := BuildActorAvatarMap(agents, actors, nil, nil)
	if m["ag_1"].Drawable != "avatar_note_18" || m["ag_1"].BgHex != "#DC785B" || m["ag_1"].ImageURL != imgURL {
		t.Fatalf("unexpected ag_1 avatar: %+v", m["ag_1"])
	}
	if m["ag_2"].Key != AvatarKeyFromSeed("ag_2") {
		t.Fatalf("expected invalid key fallback for ag_2, got %+v", m["ag_2"])
	}
	if m["ag_legacy"].Key != "figure:beat_27:698470" || m["ag_legacy"].Drawable != "avatar_beat_27" || m["ag_legacy"].BgHex != "#698470" {
		t.Fatalf("expected legacy fox upgrade for ag_legacy, got %+v", m["ag_legacy"])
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
	if av, ok := snapResp.Data.Rooms.ActorAvatars["act_scout"]; !ok || av.Drawable != "avatar_note_18" {
		t.Fatalf("expected Scout note_18 avatar, got %+v", av)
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
	t.Parallel()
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
	t.Parallel()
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

func encodeGrayLumaForTest(img image.Image) (int, int, string) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	luma := make([]byte, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			luma[y*w+x] = color.GrayModel.Convert(img.At(b.Min.X+x, b.Min.Y+y)).(color.Gray).Y
		}
	}
	return w, h, base64.StdEncoding.EncodeToString(luma)
}

func TestQRDecodeGrayAndImageActions(t *testing.T) {
	t.Parallel()
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	decodeGray := func(w, h int, b64 string) (QRDecodeResultDTO, ActionResponse, error) {
		req, _ := json.Marshal(ActionRequest{
			ID:   "qr1",
			Type: "qr.decodeGray",
			Payload: func() json.RawMessage {
				raw, _ := json.Marshal(map[string]any{
					"width":       w,
					"height":      h,
					"luma_base64": b64,
				})
				return raw
			}(),
		})
		rawResp, dErr := rt.Dispatch(req)
		var env struct {
			ActionResponse
			Data QRDecodeResultDTO `json:"data"`
		}
		_ = json.Unmarshal(rawResp, &env)
		return env.Data, env.ActionResponse, dErr
	}

	// 1. Valid LAN Companion pairing URI (grayscale Y-plane; 43-char base64url SPKI fingerprint).
	validFP := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x11}, 32))
	companionURI := "lingerx://pair?v=1&host=192.168.1.42&port=48210&tls=1&fp=" + validFP + "&code=123456&name=Studio+Mac"
	companionImg, err := qrscan.EncodeQRImage(companionURI, 360)
	if err != nil {
		t.Fatalf("EncodeQRImage companion: %v", err)
	}
	w, h, b64 := encodeGrayLumaForTest(companionImg)
	got, env, dErr := decodeGray(w, h, b64)
	if dErr != nil || !env.OK || !got.Found || !got.IsPairingURI || got.Mode != "companion" || got.Kind != "pair" || got.HostName != "Studio Mac" || got.Text != companionURI {
		t.Fatalf("companion decodeGray unexpected: dto=%+v env=%+v err=%v", got, env, dErr)
	}

	// Malformed pairing URI (bad fingerprint length) must report found=true, is_pairing_uri=false.
	badPair := classifyQRPayload("lingerx://pair?v=1&host=192.168.1.42&port=48210&tls=1&fp=too_short&code=123456")
	if !badPair.Found || badPair.IsPairingURI || badPair.Error == "" {
		t.Fatalf("expected malformed pairing URI rejected, got %+v", badPair)
	}

	// 2. Valid Noise_XK Relay pairing URI.
	hostKey := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x2a}, 32))
	relayJSON, _ := json.Marshal(map[string]any{
		"v":        1,
		"name":     "Office Mac",
		"host_key": hostKey,
		"invite":   "inv_demo_token_1234567890",
		"relay":    "wss://relay.example.com/ws",
	})
	relayURI := "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString(relayJSON)
	relayImg, err := qrscan.EncodeQRImage(relayURI, 400)
	if err != nil {
		t.Fatalf("EncodeQRImage relay: %v", err)
	}
	rw, rh, rb64 := encodeGrayLumaForTest(relayImg)
	gotRelay, envRelay, dErr := decodeGray(rw, rh, rb64)
	if dErr != nil || !envRelay.OK || !gotRelay.Found || !gotRelay.IsPairingURI || gotRelay.Mode != "relay" || gotRelay.HostName != "Office Mac" {
		t.Fatalf("relay decodeGray unexpected: dto=%+v env=%+v err=%v", gotRelay, envRelay, dErr)
	}

	// 3. Valid QR that is NOT a pairing URI returns found=true, is_pairing_uri=false.
	otherImg, err := qrscan.EncodeQRImage("https://example.com/hello", 240)
	if err != nil {
		t.Fatalf("EncodeQRImage other: %v", err)
	}
	ow, oh, ob64 := encodeGrayLumaForTest(otherImg)
	gotOther, envOther, dErr := decodeGray(ow, oh, ob64)
	if dErr != nil || !envOther.OK || !gotOther.Found || gotOther.IsPairingURI || gotOther.Text != "https://example.com/hello" || gotOther.Error == "" {
		t.Fatalf("non-pairing decodeGray unexpected: dto=%+v env=%+v err=%v", gotOther, envOther, dErr)
	}

	// 4. Non-pair deep link reports kind without error.
	deepImg, err := qrscan.EncodeQRImage("lingerx://room/room_acme", 240)
	if err != nil {
		t.Fatalf("EncodeQRImage deeplink: %v", err)
	}
	dw, dh, db64 := encodeGrayLumaForTest(deepImg)
	gotDeep, envDeep, dErr := decodeGray(dw, dh, db64)
	if dErr != nil || !envDeep.OK || !gotDeep.Found || gotDeep.IsPairingURI || gotDeep.Kind != "room" || gotDeep.Error != "" {
		t.Fatalf("deeplink decodeGray unexpected: dto=%+v env=%+v err=%v", gotDeep, envDeep, dErr)
	}

	// 5. Blank frame returns ok=true, found=false (not an error).
	blank := bytes.Repeat([]byte{245}, 128*128)
	gotBlank, envBlank, dErr := decodeGray(128, 128, base64.StdEncoding.EncodeToString(blank))
	if dErr != nil || !envBlank.OK || gotBlank.Found {
		t.Fatalf("blank decodeGray unexpected: dto=%+v env=%+v err=%v", gotBlank, envBlank, dErr)
	}

	// 6. Bounds & invalid input errors return structured codes.
	_, envDim, dErr := decodeGray(5000, 100, "AAAA")
	if dErr == nil || envDim.Code != "FRAME_TOO_LARGE" {
		t.Fatalf("expected FRAME_TOO_LARGE, got env=%+v err=%v", envDim, dErr)
	}
	_, envShort, dErr := decodeGray(64, 64, base64.StdEncoding.EncodeToString([]byte{1, 2, 3}))
	if dErr == nil || envShort.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for short luma, got env=%+v err=%v", envShort, dErr)
	}
	_, envBadB64, dErr := decodeGray(4, 4, "%%%not-base64%%%")
	if dErr == nil || envBadB64.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for bad base64, got env=%+v err=%v", envBadB64, dErr)
	}

	// 7. qr.decodeImage decodes PNG bytes and rejects corrupt image data.
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, companionImg); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	imgPayload, _ := json.Marshal(map[string]string{
		"image_base64": base64.StdEncoding.EncodeToString(pngBuf.Bytes()),
	})
	imgReq, _ := json.Marshal(ActionRequest{ID: "img1", Type: "qr.decodeImage", Payload: imgPayload})
	imgRespRaw, dErr := rt.Dispatch(imgReq)
	if dErr != nil || !strings.Contains(string(imgRespRaw), `"is_pairing_uri":true`) || !strings.Contains(string(imgRespRaw), `"mode":"companion"`) {
		t.Fatalf("qr.decodeImage unexpected: %s (%v)", string(imgRespRaw), dErr)
	}

	badPayload, _ := json.Marshal(map[string]string{
		"image_base64": base64.StdEncoding.EncodeToString([]byte("not a png")),
	})
	badReq, _ := json.Marshal(ActionRequest{ID: "img2", Type: "qr.decodeImage", Payload: badPayload})
	badRespRaw, dErr := rt.Dispatch(badReq)
	if dErr == nil || !strings.Contains(string(badRespRaw), `"code":"INVALID_IMAGE"`) {
		t.Fatalf("expected INVALID_IMAGE, got %s (%v)", string(badRespRaw), dErr)
	}

	// 8. Control characters in decoded text are rejected without echoing raw text.
	ctrl := classifyQRPayload("lingerx://pair?code=123456\ninjected")
	if !ctrl.Found || ctrl.IsPairingURI || ctrl.Text != "" || ctrl.Error == "" {
		t.Fatalf("expected control-char payload sanitized, got %+v", ctrl)
	}
}

func TestLifecycleOpenUrlAcceptsFourRelayPairURIAndRejectsOversized(t *testing.T) {
	t.Parallel()

	rawCorpus, err := os.ReadFile(filepath.Join("..", "testdata", "pair_uri_parity_corpus.json"))
	if err != nil {
		t.Fatalf("read parity corpus: %v", err)
	}
	var corpus struct {
		Cases []struct {
			ID  string `json:"id"`
			URI string `json:"uri"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(rawCorpus, &corpus); err != nil {
		t.Fatalf("unmarshal parity corpus: %v", err)
	}
	corpusByID := make(map[string]string, len(corpus.Cases))
	for _, c := range corpus.Cases {
		corpusByID[c.ID] = c.URI
	}
	fourRelayURI := corpusByID["relay_accept_four_relays_pinned_d_gt_2048_le_4096"]
	if fourRelayURI == "" {
		t.Fatal("missing relay_accept_four_relays_pinned_d_gt_2048_le_4096 in parity corpus")
	}
	if len(fourRelayURI) != 2121 || len(strings.TrimPrefix(fourRelayURI, "lingerx://pair?d=")) != 2104 {
		t.Fatalf("unexpected corpus 4-relay URI length=%d d=%d", len(fourRelayURI), len(strings.TrimPrefix(fourRelayURI, "lingerx://pair?d=")))
	}
	corpusRow144 := corpusByID["relay_reject_pretrim_space_padded_gt_4096_bytes"]
	if corpusRow144 == "" || len(corpusRow144) <= 4096 {
		t.Fatalf("unexpected corpus row 144 URI length=%d", len(corpusRow144))
	}
	corpusRow150 := corpusByID["relay_reject_pretrim_crlf_suffix"]
	if corpusRow150 == "" {
		t.Fatal("missing relay_reject_pretrim_crlf_suffix in parity corpus")
	}
	corpusRow240 := corpusByID["companion_reject_pretrim_crlf_suffix"]
	if corpusRow240 == "" {
		t.Fatal("missing companion_reject_pretrim_crlf_suffix in parity corpus")
	}

	padTo4096 := 4096 - len(fourRelayURI)
	padded4096FourRelayURI := strings.Repeat(" ", padTo4096/2) + fourRelayURI + strings.Repeat(" ", padTo4096-padTo4096/2)
	if len(padded4096FourRelayURI) != 4096 {
		t.Fatalf("padded4096FourRelayURI len = %d, want 4096", len(padded4096FourRelayURI))
	}
	padded4097FourRelayURI := " " + padded4096FourRelayURI
	if len(padded4097FourRelayURI) != 4097 {
		t.Fatalf("padded4097FourRelayURI len = %d, want 4097", len(padded4097FourRelayURI))
	}

	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:    t.TempDir(),
		CacheDir:   t.TempDir(),
		AppVersion: "0.4.0",
		Platform:   "android",
		Locale:     "en-US",
	})
	rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	openURL := func(id, rawURL string) (ActionResponse, map[string]any, error) {
		payload, _ := json.Marshal(map[string]string{"url": rawURL})
		req, _ := json.Marshal(ActionRequest{
			ID:      id,
			Type:    "lifecycle.openUrl",
			Payload: payload,
		})
		respBytes, dErr := rt.Dispatch(req)
		var env struct {
			ActionResponse
			Data map[string]any `json:"data"`
		}
		if uErr := json.Unmarshal(respBytes, &env); uErr != nil {
			t.Fatalf("unmarshal openUrl response (%s): %v", string(respBytes), uErr)
		}
		return env.ActionResponse, env.Data, dErr
	}

	consumePendingPair := func(id string) string {
		consumeResp, cErr := rt.Dispatch([]byte(`{"id":"` + id + `","type":"lifecycle.consumePendingPairUri"}`))
		if cErr != nil {
			t.Fatalf("lifecycle.consumePendingPairUri(%s) failed: %v", id, cErr)
		}
		var consumeEnv struct {
			ActionResponse
			Data struct {
				URI string `json:"uri"`
			} `json:"data"`
		}
		if err := json.Unmarshal(consumeResp, &consumeEnv); err != nil {
			t.Fatalf("unmarshal consumePendingPairUri(%s): %v", id, err)
		}
		if !consumeEnv.OK {
			t.Fatalf("consumePendingPairUri(%s) not OK: %+v", id, consumeEnv)
		}
		return consumeEnv.Data.URI
	}

	// 1. Valid 2,121-byte 4-relay URI (d=2,104 bytes) dispatches cleanly and queues pending pair URI.
	env, data, dErr := openURL("pair_4relays", fourRelayURI)
	if dErr != nil || !env.OK || env.Code != "" {
		t.Fatalf("lifecycle.openUrl(4-relay 2121B) failed: env=%+v err=%v", env, dErr)
	}
	if data["kind"] != "pair" || data["raw_uri"] != fourRelayURI {
		t.Fatalf("lifecycle.openUrl(4-relay 2121B) unexpected data: %+v", data)
	}
	if got := consumePendingPair("consume_pair_1"); got != fourRelayURI {
		t.Fatalf("consumePendingPairUri(1) = %q, want pending 4-relay URI", got)
	}

	// 2. Exact 4,096-byte whitespace-padded 4-relay URI is accepted and staged cleanly.
	env, data, dErr = openURL("pair_padded_4096", padded4096FourRelayURI)
	if dErr != nil || !env.OK || env.Code != "" {
		t.Fatalf("lifecycle.openUrl(padded 4096B) failed: env=%+v err=%v", env, dErr)
	}
	if data["kind"] != "pair" || data["raw_uri"] != fourRelayURI {
		t.Fatalf("lifecycle.openUrl(padded 4096B) unexpected data: %+v", data)
	}
	if got := consumePendingPair("consume_pair_2"); got != fourRelayURI {
		t.Fatalf("consumePendingPairUri(2) = %q, want pending 4-relay URI", got)
	}

	// 3. Pre-trim oversized (>4096B), pre-trim CRLF, and non-d >2048B query values fail closed with INVALID_DEEP_LINK.
	for _, tc := range []struct {
		id  string
		url string
	}{
		{id: "pair_over_4096", url: "lingerx://pair?d=" + strings.Repeat("a", 4080)},
		{id: "pair_padded_4097_four_relay", url: padded4097FourRelayURI},
		{id: "pair_corpus_row_144_padded_over_4096", url: corpusRow144},
		{id: "pair_corpus_row_150_pretrim_crlf", url: corpusRow150},
		{id: "pair_corpus_row_240_pretrim_crlf", url: corpusRow240},
		{id: "pair_other_over_2048", url: "lingerx://pair?code=123456&name=" + strings.Repeat("a", 2049)},
		{id: "talk_over_2048", url: "lingerx://talk?utterance=" + strings.Repeat("a", 2049)},
	} {
		badEnv, _, badErr := openURL(tc.id, tc.url)
		if badErr == nil || badEnv.OK || badEnv.Code != "INVALID_DEEP_LINK" {
			t.Fatalf("lifecycle.openUrl(%s) expected INVALID_DEEP_LINK, got env=%+v err=%v", tc.id, badEnv, badErr)
		}
	}
	if leaked := consumePendingPair("consume_pair_after_rejects"); leaked != "" {
		t.Fatalf("rejected lifecycle.openUrl leaked pending pair URI: %q", leaked)
	}
}

func TestQRDecodeGrayAndImageRejectCRLFCorpusRowsAndAcceptValidControl(t *testing.T) {
	t.Parallel()

	rawCorpus, err := os.ReadFile(filepath.Join("..", "testdata", "pair_uri_parity_corpus.json"))
	if err != nil {
		t.Fatalf("read parity corpus: %v", err)
	}
	var corpus struct {
		Cases []struct {
			ID  string `json:"id"`
			URI string `json:"uri"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(rawCorpus, &corpus); err != nil {
		t.Fatalf("unmarshal parity corpus: %v", err)
	}
	corpusByID := make(map[string]string, len(corpus.Cases))
	for _, c := range corpus.Cases {
		corpusByID[c.ID] = c.URI
	}

	corpusRow150 := corpusByID["relay_reject_pretrim_crlf_suffix"]
	if corpusRow150 == "" || !strings.HasSuffix(corpusRow150, "\r\n") {
		t.Fatalf("unexpected corpus row 150 URI: %q", corpusRow150)
	}
	corpusRow156 := corpusByID["relay_reject_pretrim_bidi_prefix"]
	if corpusRow156 == "" || !strings.HasPrefix(corpusRow156, "\u202e") {
		t.Fatalf("unexpected corpus row 156 URI: %q", corpusRow156)
	}
	corpusRow240 := corpusByID["companion_reject_pretrim_crlf_suffix"]
	if corpusRow240 == "" || !strings.HasSuffix(corpusRow240, "\r\n") {
		t.Fatalf("unexpected corpus row 240 URI: %q", corpusRow240)
	}
	validRelayControl := strings.TrimSuffix(corpusRow150, "\r\n")
	validCompanionControl := strings.TrimSuffix(corpusRow240, "\r\n")

	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:    t.TempDir(),
		CacheDir:   t.TempDir(),
		AppVersion: "0.4.0",
		Platform:   "android",
		Locale:     "en-US",
	})
	rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	decodeBoth := func(t *testing.T, id, text string) (QRDecodeResultDTO, QRDecodeResultDTO) {
		t.Helper()
		img, err := qrscan.EncodeQRImage(text, 400)
		if err != nil {
			t.Fatalf("EncodeQRImage(%s): %v", id, err)
		}

		// 1. qr.decodeGray (Y-plane luma).
		w, h, lumaB64 := encodeGrayLumaForTest(img)
		grayPayload, _ := json.Marshal(map[string]any{
			"width":       w,
			"height":      h,
			"luma_base64": lumaB64,
		})
		grayReq, _ := json.Marshal(ActionRequest{ID: id + "_gray", Type: "qr.decodeGray", Payload: grayPayload})
		grayRespRaw, grayErr := rt.Dispatch(grayReq)
		if grayErr != nil {
			t.Fatalf("qr.decodeGray(%s) dispatch error: %v (%s)", id, grayErr, string(grayRespRaw))
		}
		var grayEnv struct {
			ActionResponse
			Data QRDecodeResultDTO `json:"data"`
		}
		if err := json.Unmarshal(grayRespRaw, &grayEnv); err != nil {
			t.Fatalf("unmarshal qr.decodeGray(%s): %v", id, err)
		}
		if !grayEnv.OK {
			t.Fatalf("qr.decodeGray(%s) not OK: %+v", id, grayEnv.ActionResponse)
		}

		// 2. qr.decodeImage (PNG bytes).
		var pngBuf bytes.Buffer
		if err := png.Encode(&pngBuf, img); err != nil {
			t.Fatalf("png.Encode(%s): %v", id, err)
		}
		imgPayload, _ := json.Marshal(map[string]string{
			"image_base64": base64.StdEncoding.EncodeToString(pngBuf.Bytes()),
		})
		imgReq, _ := json.Marshal(ActionRequest{ID: id + "_img", Type: "qr.decodeImage", Payload: imgPayload})
		imgRespRaw, imgErr := rt.Dispatch(imgReq)
		if imgErr != nil {
			t.Fatalf("qr.decodeImage(%s) dispatch error: %v (%s)", id, imgErr, string(imgRespRaw))
		}
		var imgEnv struct {
			ActionResponse
			Data QRDecodeResultDTO `json:"data"`
		}
		if err := json.Unmarshal(imgRespRaw, &imgEnv); err != nil {
			t.Fatalf("unmarshal qr.decodeImage(%s): %v", id, err)
		}
		if !imgEnv.OK {
			t.Fatalf("qr.decodeImage(%s) not OK: %+v", id, imgEnv.ActionResponse)
		}
		return grayEnv.Data, imgEnv.Data
	}

	// Corpus rows 150 (relay CRLF), 240 (companion CRLF), and 156 (BiDi prefix) must be rejected by both QR actions.
	for _, tc := range []struct {
		id  string
		uri string
	}{
		{id: "corpus_row_150_relay_crlf", uri: corpusRow150},
		{id: "corpus_row_240_companion_crlf", uri: corpusRow240},
		{id: "corpus_row_156_relay_bidi", uri: corpusRow156},
	} {
		grayRes, imgRes := decodeBoth(t, tc.id, tc.uri)
		for label, got := range map[string]QRDecodeResultDTO{"qr.decodeGray": grayRes, "qr.decodeImage": imgRes} {
			if !got.Found || got.IsPairingURI || got.Text != "" || got.Error == "" {
				t.Fatalf("%s(%s) expected rejected non-pairing result without raw echo, got %+v", label, tc.id, got)
			}
		}
	}

	// Exact valid relay and companion controls (without trailing CRLF) must succeed via both QR actions.
	for _, tc := range []struct {
		id       string
		uri      string
		wantMode string
	}{
		{id: "valid_relay_control", uri: validRelayControl, wantMode: "relay"},
		{id: "valid_companion_control", uri: validCompanionControl, wantMode: "companion"},
	} {
		grayRes, imgRes := decodeBoth(t, tc.id, tc.uri)
		for label, got := range map[string]QRDecodeResultDTO{"qr.decodeGray": grayRes, "qr.decodeImage": imgRes} {
			if !got.Found || !got.IsPairingURI || got.Mode != tc.wantMode || got.Kind != "pair" || got.Text != tc.uri || got.Error != "" {
				t.Fatalf("%s(%s) expected valid %s pairing URI, got %+v", label, tc.id, tc.wantMode, got)
			}
		}
	}
}
