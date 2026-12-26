package push

import (
	"bytes"
	"context"
	"crypto/elliptic"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func sendLiveActivity(t *testing.T, server *httptest.Server, grant, hostID string, decisionID string, la map[string]any) (int, map[string]any) {
	t.Helper()
	handle := map[string]any{
		"host_id":  hostID,
		"room_id":  "room_la_1",
		"event_id": "evt_la_1",
	}
	if decisionID != "" {
		handle["decision_id"] = decisionID
	}
	return post(t, server, "/v1/push/send", map[string]any{
		"grant":         grant,
		"kind":          KindLiveActivity,
		"handle":        handle,
		"live_activity": la,
	})
}

func sampleLiveActivityPayload(event string) map[string]any {
	return map[string]any{
		"event":     event,
		"timestamp": int64(1733400000),
		"content_state": map[string]any{
			"active_count":        2,
			"primary_agent_label": "Architect",
			"primary_avatar_key":  "architect",
			"state":               "working",
			"progress_current":    14,
			"progress_total":      18,
			"needs_you_count":     0,
			"risk_tier":           "low",
		},
	}
}

func TestSanitizeLiveActivityLabelStripsURLsPathsAndBidi(t *testing.T) {
	t.Parallel()
	got := sanitizeLiveActivityLabel("Scout\u202e https://secret.example/token /Users/alice/.ssh/id_rsa ~/secrets/key C:\\Users\\alice\\cred.json ready")
	if strings.Contains(got, "https://") || strings.Contains(got, "/Users/") || strings.Contains(got, "~/") || strings.Contains(got, `C:\`) || strings.ContainsRune(got, '\u202e') {
		t.Fatalf("expected URLs, paths, and bidi controls stripped, got %q", got)
	}
	if got != "Scout ready" {
		t.Fatalf("sanitizeLiveActivityLabel = %q, want %q", got, "Scout ready")
	}
}

func TestParseTokenLiveActivityAndGrantIsolation(t *testing.T) {
	t.Parallel()
	validHex := strings.Repeat("aB", 32)
	lowerHex := strings.ToLower(validHex)

	validCases := []struct {
		raw        string
		platform   string
		wantCanon  string
		wantTarget string
	}{
		{"apns-la:" + validHex, "", "apns-la:" + lowerHex, lowerHex},
		{"apns-la:" + validHex, "ios", "apns-la:" + lowerHex, lowerHex},
		{"apns-la:" + validHex, "apns", "apns-la:" + lowerHex, lowerHex},
		{"apns-la:" + validHex, "ios_liveactivity", "apns-la:" + lowerHex, lowerHex},
		{"apns-la:" + validHex, "apns_liveactivity", "apns-la:" + lowerHex, lowerHex},
		{"apns-la:" + validHex, "liveactivity", "apns-la:" + lowerHex, lowerHex},
		{"apns-la:" + validHex, "  LIVEACTIVITY ", "apns-la:" + lowerHex, lowerHex},
		{validHex, "ios_liveactivity", "apns-la:" + lowerHex, lowerHex},
		{validHex, "apns_liveactivity", "apns-la:" + lowerHex, lowerHex},
		{validHex, "liveactivity", "apns-la:" + lowerHex, lowerHex},
	}
	for _, tc := range validCases {
		canon, prov, target, ok := ParseToken(tc.raw, tc.platform)
		if !ok || prov != ProviderAPNs || canon != tc.wantCanon || target != tc.wantTarget {
			t.Fatalf("ParseToken(%q, %q) = (%q, %q, %q, %v), want (%q, %q, %q, true)",
				tc.raw, tc.platform, canon, prov, target, ok, tc.wantCanon, ProviderAPNs, tc.wantTarget)
		}
	}

	invalidCases := []struct {
		raw      string
		platform string
	}{
		{"apns-la:1234", ""},
		{"apns-la:" + strings.Repeat("a", 65), ""},
		{"apns-la:" + strings.Repeat("zz", 32), ""},
		{"apns-la:" + validHex, "android"},
		{"apns-la:" + validHex, "fcm"},
		{"apns-la:" + validHex, "expo"},
		{"apns-la:" + validHex, "windows"},
		{"apns:" + validHex, "liveactivity"},
		{"apns:" + validHex, "ios_liveactivity"},
		{"apns:" + validHex, "apns_liveactivity"},
		{token, "liveactivity"},
		{"fcm:android_reg_token_1234", "liveactivity"},
		{"1234", "liveactivity"},
		{strings.Repeat("a", 65), "ios_liveactivity"},
	}
	for _, tc := range invalidCases {
		if canon, prov, target, ok := ParseToken(tc.raw, tc.platform); ok {
			t.Fatalf("ParseToken(%q, %q) unexpectedly succeeded: (%q, %q, %q)", tc.raw, tc.platform, canon, prov, target)
		}
	}

	_, apnsKeyPEM := generateTestAPNsKey(t, elliptic.P256())
	_, fcmKeyPEM := generateTestRSAKey(t, 2048)

	var expoHits, apnsHits, fcmHits atomic.Int32
	expoSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		expoHits.Add(1)
		_, _ = io.WriteString(w, `{"data":[{"status":"ok","id":"r1"}]}`)
	}))
	t.Cleanup(expoSrv.Close)

	apnsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		apnsHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(apnsSrv.Close)

	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.isolation-tok","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fcmHits.Add(1)
		_, _ = io.WriteString(w, `{"name":"projects/p/messages/1"}`)
	}))
	t.Cleanup(fcmSrv.Close)

	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	svc, err := New(Options{
		SealKey:         bytes.Repeat([]byte{11}, 32),
		ExpoAccessToken: "expo-tok",
		ExpoURL:         expoSrv.URL,
		APNs: &APNsConfig{
			KeyID: "K1", TeamID: "T1", BundleID: "com.example.linger",
			PrivateKeyPEM: apnsKeyPEM, Endpoint: apnsSrv.URL, Client: apnsSrv.Client(),
		},
		FCM: &FCMConfig{
			ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com",
			PrivateKeyPEM: fcmKeyPEM, Endpoint: fcmSrv.URL, TokenURL: oauthSrv.URL, Client: fcmSrv.Client(),
		},
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.30" },
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	// Mint grants via every supported Live Activity grant form.
	st, laPrefixedResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "apns-la:" + validHex, "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("apns-la prefixed grant = %d %v", st, laPrefixedResp)
	}
	laGrant := laPrefixedResp["grant"].(string)

	st, laExpoFieldResp := post(t, server, "/v1/push/grants", map[string]string{
		"expo_token": "apns-la:" + validHex, "platform": "ios_liveactivity", "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("apns-la expo_token grant = %d %v", st, laExpoFieldResp)
	}

	st, laUnprefixedResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": validHex, "platform": "liveactivity", "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("apns-la unprefixed grant = %d %v", st, laUnprefixedResp)
	}
	laUnprefixedGrant := laUnprefixedResp["grant"].(string)

	// Invalid grant requests fail with 400 INVALID_REQUEST.
	for _, bad := range []map[string]string{
		{"token": "apns-la:deadbeef", "host_id": host},
		{"token": validHex, "platform": "android_liveactivity", "host_id": host},
		{"token": "apns-la:" + validHex, "platform": "android", "host_id": host},
	} {
		if st, _ := post(t, server, "/v1/push/grants", bad); st != http.StatusBadRequest {
			t.Fatalf("invalid grant %v = %d, want 400", bad, st)
		}
	}

	// Mint ordinary APNs, Expo, and FCM grants.
	st, apnsResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "apns:" + strings.Repeat("cd", 32), "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("apns grant = %d %v", st, apnsResp)
	}
	apnsGrant := apnsResp["grant"].(string)

	st, expoResp := post(t, server, "/v1/push/grants", map[string]string{
		"expo_token": token, "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("expo grant = %d %v", st, expoResp)
	}
	expoGrant := expoResp["grant"].(string)

	st, fcmResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "fcm:android_reg_token_dual_use_01", "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("fcm grant = %d %v", st, fcmResp)
	}
	fcmGrant := fcmResp["grant"].(string)

	// apns-la: grants are rejected for ordinary alerts.
	for _, kind := range []string{"message", "decision", "terminal_blocked"} {
		st, body := send(t, server, laGrant, kind, host)
		if st != http.StatusBadRequest || body["error"].(map[string]any)["code"] != "INVALID_REQUEST" {
			t.Fatalf("apns-la grant with kind %q = %d %v, want 400 INVALID_REQUEST", kind, st, body)
		}
	}

	// Ordinary apns: and Expo grants are rejected for liveactivity.
	for name, g := range map[string]string{"apns": apnsGrant, "expo": expoGrant} {
		st, body := sendLiveActivity(t, server, g, host, "", sampleLiveActivityPayload("update"))
		if st != http.StatusBadRequest || body["error"].(map[string]any)["code"] != "INVALID_REQUEST" {
			t.Fatalf("%s grant with liveactivity = %d %v, want 400 INVALID_REQUEST", name, st, body)
		}
	}
	if expoHits.Load() != 0 || apnsHits.Load() != 0 || fcmHits.Load() != 0 {
		t.Fatalf("rejected sends reached upstream backends: expo=%d apns=%d fcm=%d",
			expoHits.Load(), apnsHits.Load(), fcmHits.Load())
	}

	// Valid pairings succeed.
	if st, body := sendLiveActivity(t, server, laGrant, host, "", sampleLiveActivityPayload("start")); st != http.StatusAccepted {
		t.Fatalf("apns-la start = %d %v, want 202", st, body)
	}
	if st, body := sendLiveActivity(t, server, laUnprefixedGrant, host, "", sampleLiveActivityPayload("update")); st != http.StatusAccepted {
		t.Fatalf("apns-la unprefixed update = %d %v, want 202", st, body)
	}
	if st, body := send(t, server, fcmGrant, "decision", host); st != http.StatusAccepted {
		t.Fatalf("fcm decision = %d %v, want 202", st, body)
	}
	if st, body := sendLiveActivity(t, server, fcmGrant, host, "", sampleLiveActivityPayload("update")); st != http.StatusAccepted {
		t.Fatalf("fcm liveactivity = %d %v, want 202", st, body)
	}
	if apnsHits.Load() != 2 || fcmHits.Load() != 2 {
		t.Fatalf("unexpected delivery counts: apns=%d fcm=%d", apnsHits.Load(), fcmHits.Load())
	}

	// Granting apns-la: fails with 503 when APNs is not configured.
	noAPNsSvc, err := New(Options{
		SealKey:         bytes.Repeat([]byte{12}, 32),
		ExpoAccessToken: "expo-tok",
		ExpoURL:         expoSrv.URL,
		Logger:          slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClientAddress:   func(*http.Request) string { return "198.51.100.31" },
		Now:             func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New(noAPNs): %v", err)
	}
	noAPNsMux := http.NewServeMux()
	noAPNsSvc.Register(noAPNsMux)
	noAPNsSrv := httptest.NewServer(noAPNsMux)
	t.Cleanup(noAPNsSrv.Close)

	st, noAPNsResp := post(t, noAPNsSrv, "/v1/push/grants", map[string]string{
		"token": "apns-la:" + validHex, "host_id": host,
	})
	if st != http.StatusServiceUnavailable {
		t.Fatalf("apns-la grant without APNs backend = %d %v, want 503", st, noAPNsResp)
	}
}

func TestAPNsLiveActivityHTTP2StartUpdateEndAndGone(t *testing.T) {
	t.Parallel()
	key, keyPEM := generateTestAPNsKey(t, elliptic.P256())
	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
	laToken := strings.Repeat("ef", 32)

	type capturedAPNs struct {
		protoMajor int
		path       string
		headers    http.Header
		body       map[string]any
	}
	var (
		mu       sync.Mutex
		captured []capturedAPNs
		nextCode atomic.Int32
		nextBody atomic.Value
	)
	nextCode.Store(http.StatusOK)
	nextBody.Store("")

	apnsSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		captured = append(captured, capturedAPNs{
			protoMajor: r.ProtoMajor,
			path:       r.URL.Path,
			headers:    r.Header.Clone(),
			body:       body,
		})
		mu.Unlock()
		code := int(nextCode.Load())
		w.WriteHeader(code)
		if b := nextBody.Load().(string); b != "" {
			_, _ = io.WriteString(w, b)
		}
	}))
	apnsSrv.EnableHTTP2 = true
	apnsSrv.StartTLS()
	t.Cleanup(apnsSrv.Close)

	svc, err := New(Options{
		SealKey: bytes.Repeat([]byte{13}, 32),
		APNs: &APNsConfig{
			KeyID:         "LAKEY12345",
			TeamID:        "LATEAM9876",
			BundleID:      "com.example.linger",
			PrivateKeyPEM: keyPEM,
			Endpoint:      apnsSrv.URL,
			Client:        apnsSrv.Client(),
		},
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.40" },
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	st, zhGrantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token":    "apns-la:" + strings.ToUpper(laToken),
		"platform": "ios_liveactivity",
		"host_id":  host,
		"language": "zh-CN",
	})
	if st != http.StatusOK {
		t.Fatalf("zh grant = %d %v", st, zhGrantResp)
	}
	zhGrant := zhGrantResp["grant"].(string)

	st, enGrantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token":    laToken,
		"platform": "liveactivity",
		"host_id":  host,
	})
	if st != http.StatusOK {
		t.Fatalf("en grant = %d %v", st, enGrantResp)
	}
	enGrant := enGrantResp["grant"].(string)

	// 1. Push-to-start with custom attributes_type, sanitized label & host_name,
	// decision_id, and extra unknown secret fields that must be stripped.
	longUTF8Label := "  \x00\x1b" + strings.Repeat("\u4e2d", 20) + "\r\n" + strings.Repeat("\u6587", 20) + "  "
	longHostName := "  Mac\tStudio\n" + strings.Repeat("X", 40) + "  "
	st, resp := sendLiveActivity(t, server, zhGrant, host, "dec_42", map[string]any{
		"event":           "start",
		"timestamp":       int64(1733400000),
		"dismissal_date":  int64(1733400060), // must NOT appear on start
		"attributes_type": "CustomPocketAttributes",
		"attributes": map[string]any{
			"host_id":   host,
			"host_name": longHostName,
			"secret":    "sk-must-not-forward-attr",
		},
		"content_state": map[string]any{
			"active_count":        2,
			"primary_agent_label": longUTF8Label,
			"primary_avatar_key":  "architect_1",
			"state":               "working",
			"progress_current":    14,
			"progress_total":      18,
			"needs_you_count":     1,
			"risk_tier":           "low",
			"private_prompt":      "must-not-forward-prompt",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("start send = %d %v, want 202", st, resp)
	}

	// 2. Push-to-start with defaults (timestamp <= 0, empty attributes_type, no attributes, empty state/risk_tier).
	st, resp = sendLiveActivity(t, server, enGrant, host, "", map[string]any{
		"event":         "start",
		"timestamp":     0,
		"content_state": map[string]any{},
	})
	if st != http.StatusAccepted {
		t.Fatalf("default start send = %d %v, want 202", st, resp)
	}

	// 3. Routine background update -> apns-priority: 5, no attributes/dismissal/alert.
	st, resp = sendLiveActivity(t, server, enGrant, host, "", map[string]any{
		"event":           "update",
		"timestamp":       int64(1733400010),
		"dismissal_date":  int64(1733400090),
		"attributes_type": "PocketHandoffActivityAttributes",
		"attributes":      map[string]any{"host_id": host, "host_name": "ShouldNotBeInUpdate"},
		"content_state": map[string]any{
			"active_count":        1,
			"primary_agent_label": "Builder",
			"primary_avatar_key":  "builder",
			"state":               "working",
			"progress_current":    5,
			"progress_total":      10,
			"needs_you_count":     0,
			"risk_tier":           "none",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("routine update send = %d %v, want 202", st, resp)
	}

	// 4. Urgent update (state == "needs_you", needs_you_count == 0) -> apns-priority: 10.
	st, resp = sendLiveActivity(t, server, enGrant, host, "dec_99", map[string]any{
		"event":     "update",
		"timestamp": int64(1733400020),
		"content_state": map[string]any{
			"active_count":        1,
			"primary_agent_label": "Reviewer",
			"primary_avatar_key":  "reviewer",
			"state":               "needs_you",
			"progress_current":    8,
			"progress_total":      10,
			"needs_you_count":     0,
			"risk_tier":           "high",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("needs_you state update send = %d %v, want 202", st, resp)
	}

	// 5. Urgent update (needs_you_count > 0, state == "working") -> apns-priority: 10.
	st, resp = sendLiveActivity(t, server, enGrant, host, "", map[string]any{
		"event":     "update",
		"timestamp": int64(1733400025),
		"content_state": map[string]any{
			"active_count":        2,
			"primary_agent_label": "Planner",
			"primary_avatar_key":  "planner",
			"state":               "working",
			"progress_current":    9,
			"progress_total":      10,
			"needs_you_count":     1,
			"risk_tier":           "medium",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("needs_you count update send = %d %v, want 202", st, resp)
	}

	// 6. End with dismissal_date -> apns-priority: 10, includes dismissal-date, no attributes/alert.
	st, resp = sendLiveActivity(t, server, enGrant, host, "", map[string]any{
		"event":          "end",
		"timestamp":      int64(1733400030),
		"dismissal_date": int64(1733400090),
		"content_state": map[string]any{
			"active_count":        0,
			"primary_agent_label": "Architect",
			"primary_avatar_key":  "architect",
			"state":               "done",
			"progress_current":    18,
			"progress_total":      18,
			"needs_you_count":     0,
			"risk_tier":           "none",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("end with dismissal_date = %d %v, want 202", st, resp)
	}

	// 7. End without dismissal_date -> omits dismissal-date.
	st, resp = sendLiveActivity(t, server, enGrant, host, "", map[string]any{
		"event":     "end",
		"timestamp": int64(1733400040),
	})
	if st != http.StatusAccepted {
		t.Fatalf("end without dismissal_date = %d %v, want 202", st, resp)
	}

	mu.Lock()
	reqs := append([]capturedAPNs(nil), captured...)
	mu.Unlock()
	if len(reqs) != 7 {
		t.Fatalf("captured %d APNs requests, want 7", len(reqs))
	}

	// Common checks across all Live Activity deliveries.
	for i, req := range reqs {
		if req.protoMajor != 2 {
			t.Fatalf("req[%d] protoMajor = %d, want 2 (HTTP/2)", i, req.protoMajor)
		}
		if req.path != "/3/device/"+laToken {
			t.Fatalf("req[%d] path = %q, want %q", i, req.path, "/3/device/"+laToken)
		}
		if req.headers.Get("apns-topic") != "com.example.linger.push-type.liveactivity" {
			t.Fatalf("req[%d] apns-topic = %q", i, req.headers.Get("apns-topic"))
		}
		if req.headers.Get("apns-push-type") != "liveactivity" {
			t.Fatalf("req[%d] apns-push-type = %q", i, req.headers.Get("apns-push-type"))
		}
		if req.headers.Get("apns-collapse-id") != "liveactivity:"+host {
			t.Fatalf("req[%d] apns-collapse-id = %q", i, req.headers.Get("apns-collapse-id"))
		}
		auth := req.headers.Get("Authorization")
		if !strings.HasPrefix(auth, "bearer ") {
			t.Fatalf("req[%d] Authorization = %q", i, auth)
		}
		verifyES256JWT(t, strings.TrimPrefix(auth, "bearer "), &key.PublicKey)
		if _, hasData := req.body["data"]; hasData {
			t.Fatalf("req[%d] unexpected top-level data field in liveactivity body: %v", i, req.body)
		}
	}

	// Verify req[0]: start with sanitization & zero-secret stripping.
	if reqs[0].headers.Get("apns-priority") != "10" {
		t.Fatalf("start priority = %q, want 10", reqs[0].headers.Get("apns-priority"))
	}
	aps0 := reqs[0].body["aps"].(map[string]any)
	if int64(aps0["timestamp"].(float64)) != 1733400000 || aps0["event"] != "start" {
		t.Fatalf("aps0 timestamp/event = %v", aps0)
	}
	if aps0["attributes-type"] != "CustomPocketAttributes" {
		t.Fatalf("aps0 attributes-type = %v", aps0["attributes-type"])
	}
	if _, hasDismissal := aps0["dismissal-date"]; hasDismissal {
		t.Fatalf("aps0 unexpectedly included dismissal-date on start: %v", aps0)
	}
	attrs0 := aps0["attributes"].(map[string]any)
	if attrs0["host_id"] != host {
		t.Fatalf("attrs0 host_id = %v", attrs0["host_id"])
	}
	if _, hasSecret := attrs0["secret"]; hasSecret {
		t.Fatalf("attrs0 leaked unknown secret field: %v", attrs0)
	}
	gotHostName := attrs0["host_name"].(string)
	if utf8.RuneCountInString(gotHostName) != 32 || strings.ContainsAny(gotHostName, "\t\n\r\x00") {
		t.Fatalf("sanitized host_name = %q (runes=%d)", gotHostName, utf8.RuneCountInString(gotHostName))
	}
	alert0 := aps0["alert"].(map[string]any)
	if alert0["title"] != "Linger" || alert0["body"] != liveActivityStartAlertBody("zh-CN") {
		t.Fatalf("aps0 alert = %v", alert0)
	}
	cs0 := aps0["content-state"].(map[string]any)
	if _, hasPrompt := cs0["private_prompt"]; hasPrompt {
		t.Fatalf("content-state leaked unknown field: %v", cs0)
	}
	gotLabel := cs0["primary_agent_label"].(string)
	if !utf8.ValidString(gotLabel) || utf8.RuneCountInString(gotLabel) != 32 || strings.ContainsAny(gotLabel, "\x00\x1b\r\n") {
		t.Fatalf("sanitized primary_agent_label = %q (runes=%d)", gotLabel, utf8.RuneCountInString(gotLabel))
	}
	if int(cs0["active_count"].(float64)) != 2 ||
		cs0["primary_avatar_key"] != "architect_1" ||
		cs0["state"] != "working" ||
		int(cs0["progress_current"].(float64)) != 14 ||
		int(cs0["progress_total"].(float64)) != 18 ||
		int(cs0["needs_you_count"].(float64)) != 1 ||
		cs0["risk_tier"] != "low" {
		t.Fatalf("unexpected cs0: %v", cs0)
	}
	h0 := cs0["handle"].(map[string]any)
	if h0["host_id"] != host || h0["room_id"] != "room_la_1" || h0["event_id"] != "evt_la_1" || h0["decision_id"] != "dec_42" {
		t.Fatalf("unexpected cs0 handle: %v", h0)
	}

	// Verify req[1]: start with defaults.
	aps1 := reqs[1].body["aps"].(map[string]any)
	if int64(aps1["timestamp"].(float64)) != now.Unix() {
		t.Fatalf("default timestamp = %v, want %d", aps1["timestamp"], now.Unix())
	}
	if aps1["attributes-type"] != DefaultLiveActivityAttributesType {
		t.Fatalf("default attributes-type = %v", aps1["attributes-type"])
	}
	attrs1 := aps1["attributes"].(map[string]any)
	if len(attrs1) != 1 || attrs1["host_id"] != host {
		t.Fatalf("default attributes = %v", attrs1)
	}
	alert1 := aps1["alert"].(map[string]any)
	if alert1["body"] != liveActivityStartAlertBody("en") {
		t.Fatalf("default start alert = %v", alert1)
	}
	cs1 := aps1["content-state"].(map[string]any)
	if cs1["state"] != "idle" || cs1["risk_tier"] != "none" {
		t.Fatalf("default state/risk_tier = %v", cs1)
	}
	if _, hasDec := cs1["handle"].(map[string]any)["decision_id"]; hasDec {
		t.Fatalf("unexpected empty decision_id in handle: %v", cs1["handle"])
	}

	// Verify req[2]: routine update uses priority 5 and omits start/end-only fields.
	if reqs[2].headers.Get("apns-priority") != "5" {
		t.Fatalf("routine update priority = %q, want 5", reqs[2].headers.Get("apns-priority"))
	}
	aps2 := reqs[2].body["aps"].(map[string]any)
	for _, forbidden := range []string{"attributes-type", "attributes", "dismissal-date", "alert"} {
		if _, exists := aps2[forbidden]; exists {
			t.Fatalf("update aps unexpectedly contained %q: %v", forbidden, aps2)
		}
	}

	// Verify req[3] & req[4]: urgent updates use priority 10.
	if reqs[3].headers.Get("apns-priority") != "10" {
		t.Fatalf("needs_you state priority = %q, want 10", reqs[3].headers.Get("apns-priority"))
	}
	if reqs[4].headers.Get("apns-priority") != "10" {
		t.Fatalf("needs_you count priority = %q, want 10", reqs[4].headers.Get("apns-priority"))
	}

	// Verify req[5]: end with dismissal-date uses priority 10 and includes dismissal-date only.
	if reqs[5].headers.Get("apns-priority") != "10" {
		t.Fatalf("end priority = %q, want 10", reqs[5].headers.Get("apns-priority"))
	}
	aps5 := reqs[5].body["aps"].(map[string]any)
	if aps5["event"] != "end" || int64(aps5["dismissal-date"].(float64)) != 1733400090 {
		t.Fatalf("end aps = %v", aps5)
	}
	for _, forbidden := range []string{"attributes-type", "attributes", "alert"} {
		if _, exists := aps5[forbidden]; exists {
			t.Fatalf("end aps unexpectedly contained %q: %v", forbidden, aps5)
		}
	}

	// Verify req[6]: end without dismissal_date omits dismissal-date.
	aps6 := reqs[6].body["aps"].(map[string]any)
	if _, exists := aps6["dismissal-date"]; exists {
		t.Fatalf("end without dismissal_date unexpectedly included it: %v", aps6)
	}

	// Verify APNs 410 Unregistered and 400 BadDeviceToken map to 410 DEVICE_NOT_REGISTERED.
	for _, tc := range []struct {
		name string
		code int32
		body string
	}{
		{"410_unregistered", http.StatusGone, `{"reason":"Unregistered"}`},
		{"400_bad_device_token", http.StatusBadRequest, `{"reason":"BadDeviceToken"}`},
		{"400_wrong_topic", http.StatusBadRequest, `{"reason":"DeviceTokenNotForTopic"}`},
	} {
		nextCode.Store(tc.code)
		nextBody.Store(tc.body)
		st, errResp := sendLiveActivity(t, server, enGrant, host, "", sampleLiveActivityPayload("update"))
		if st != http.StatusGone || errResp["error"].(map[string]any)["code"] != "DEVICE_NOT_REGISTERED" {
			t.Fatalf("%s: got %d %v, want 410 DEVICE_NOT_REGISTERED", tc.name, st, errResp)
		}
	}
}

func TestLiveActivityValidationAndSanitization(t *testing.T) {
	t.Parallel()
	_, apnsKeyPEM := generateTestAPNsKey(t, elliptic.P256())
	apnsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(apnsSrv.Close)

	now := time.Date(2026, 12, 5, 13, 0, 0, 0, time.UTC)
	svc, err := New(Options{
		SealKey: bytes.Repeat([]byte{14}, 32),
		APNs: &APNsConfig{
			KeyID: "K1", TeamID: "T1", BundleID: "com.example.linger",
			PrivateKeyPEM: apnsKeyPEM, Endpoint: apnsSrv.URL, Client: apnsSrv.Client(),
		},
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.50" },
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	st, grantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "apns-la:" + strings.Repeat("12", 32), "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("grant = %d %v", st, grantResp)
	}
	laGrant := grantResp["grant"].(string)

	// Missing live_activity object.
	st, body := post(t, server, "/v1/push/send", map[string]any{
		"grant":  laGrant,
		"kind":   KindLiveActivity,
		"handle": map[string]string{"host_id": host, "room_id": "r1", "event_id": "e1"},
	})
	if st != http.StatusBadRequest {
		t.Fatalf("missing live_activity = %d %v, want 400", st, body)
	}

	// Invalid decision_id.
	st, _ = sendLiveActivity(t, server, laGrant, host, "bad decision!", sampleLiveActivityPayload("update"))
	if st != http.StatusBadRequest {
		t.Fatalf("invalid decision_id = %d, want 400", st)
	}

	invalidPayloads := map[string]map[string]any{
		"empty_event":       {"event": ""},
		"unknown_event":     {"event": "pause"},
		"uppercase_event":   {"event": "START"},
		"neg_dismissal":     {"event": "end", "dismissal_date": -1},
		"bad_attr_type_num": {"event": "start", "attributes_type": "1Bad"},
		"bad_attr_type_sep": {"event": "start", "attributes_type": "Bad-Type"},
		"bad_attr_type_len": {"event": "start", "attributes_type": "A" + strings.Repeat("b", 64)},
		"mismatched_host": {
			"event":      "start",
			"attributes": map[string]any{"host_id": strings.Repeat("f", 32)},
		},
		"invalid_attr_host": {
			"event":      "start",
			"attributes": map[string]any{"host_id": "not-a-host-id"},
		},
		"neg_active_count":  {"event": "update", "content_state": map[string]any{"active_count": -1}},
		"over_active_count": {"event": "update", "content_state": map[string]any{"active_count": 100}},
		"neg_needs_you":     {"event": "update", "content_state": map[string]any{"needs_you_count": -1}},
		"over_needs_you":    {"event": "update", "content_state": map[string]any{"needs_you_count": 100}},
		"neg_prog_cur":      {"event": "update", "content_state": map[string]any{"progress_current": -1}},
		"over_prog_cur":     {"event": "update", "content_state": map[string]any{"progress_current": 10001}},
		"neg_prog_total":    {"event": "update", "content_state": map[string]any{"progress_total": -1}},
		"over_prog_total":   {"event": "update", "content_state": map[string]any{"progress_total": 10001}},
		"unknown_state":     {"event": "update", "content_state": map[string]any{"state": "running"}},
		"uppercase_state":   {"event": "update", "content_state": map[string]any{"state": "WORKING"}},
		"unknown_risk":      {"event": "update", "content_state": map[string]any{"risk_tier": "critical"}},
		"uppercase_risk":    {"event": "update", "content_state": map[string]any{"risk_tier": "HIGH"}},
		"bad_avatar_upper":  {"event": "update", "content_state": map[string]any{"primary_avatar_key": "Architect"}},
		"bad_avatar_space":  {"event": "update", "content_state": map[string]any{"primary_avatar_key": "my agent"}},
		"bad_avatar_slash":  {"event": "update", "content_state": map[string]any{"primary_avatar_key": "../root"}},
		"bad_avatar_long":   {"event": "update", "content_state": map[string]any{"primary_avatar_key": strings.Repeat("a", 49)}},
	}
	for name, la := range invalidPayloads {
		st, errResp := sendLiveActivity(t, server, laGrant, host, "", la)
		if st != http.StatusBadRequest || errResp["error"].(map[string]any)["code"] != "INVALID_REQUEST" {
			t.Fatalf("%s: got %d %v, want 400 INVALID_REQUEST", name, st, errResp)
		}
	}

	// All 7 canonical StudioAgentState values and all 4 risk tiers are accepted.
	states := []string{"idle", "working", "look_around", "needs_you", "error", "waiting_quota", "done"}
	risks := []string{"none", "low", "medium", "high"}
	for i, state := range states {
		st, errResp := sendLiveActivity(t, server, laGrant, host, "", map[string]any{
			"event": "update",
			"content_state": map[string]any{
				"active_count":       99,
				"needs_you_count":    99,
				"progress_current":   10000,
				"progress_total":     10000,
				"state":              state,
				"risk_tier":          risks[i%len(risks)],
				"primary_avatar_key": strings.Repeat("a", 48),
			},
		})
		if st != http.StatusAccepted {
			t.Fatalf("canonical state %q rejected: %d %v", state, st, errResp)
		}
	}

	// Direct unit check on label sanitization (control chars, unicode separators, UTF-8 rune cap).
	got := sanitizeLiveActivityLabel(" \x00\x07\x1bHello\r\n\u2028World\x7f\u0085 ")
	if got != "HelloWorld" {
		t.Fatalf("sanitizeLiveActivityLabel control chars = %q, want %q", got, "HelloWorld")
	}
	gotUTF8 := sanitizeLiveActivityLabel(strings.Repeat("\u2603", 40))
	if !utf8.ValidString(gotUTF8) || utf8.RuneCountInString(gotUTF8) != 32 {
		t.Fatalf("sanitizeLiveActivityLabel UTF-8 cap = %q (runes=%d)", gotUTF8, utf8.RuneCountInString(gotUTF8))
	}
}

func TestFCMLiveActivityDataOnlyFallback(t *testing.T) {
	t.Parallel()
	_, fcmKeyPEM := generateTestRSAKey(t, 2048)
	now := time.Date(2026, 12, 5, 14, 0, 0, 0, time.UTC)
	const fcmRawTok = "fcm_android_progress_token_xyz:APA91bExample"

	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.fcm-la-token","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	var (
		mu       sync.Mutex
		fcmReqs  []map[string]any
		sendGone atomic.Bool
	)
	fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		fcmReqs = append(fcmReqs, body)
		mu.Unlock()
		if sendGone.Load() {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":{"code":404,"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}`)
			return
		}
		_, _ = io.WriteString(w, `{"name":"projects/linger-la/messages/1"}`)
	}))
	t.Cleanup(fcmSrv.Close)

	svc, err := New(Options{
		SealKey: bytes.Repeat([]byte{15}, 32),
		FCM: &FCMConfig{
			ProjectID:     "linger-la",
			ClientEmail:   "svc@linger-la.iam.gserviceaccount.com",
			PrivateKeyPEM: fcmKeyPEM,
			Endpoint:      fcmSrv.URL,
			TokenURL:      oauthSrv.URL,
			Client:        fcmSrv.Client(),
		},
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.60" },
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	st, grantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": fcmRawTok, "platform": "android", "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("fcm grant = %d %v", st, grantResp)
	}
	fcmGrant := grantResp["grant"].(string)

	// 1. start -> HIGH priority, data-only, includes host_name & decision_id.
	st, resp := sendLiveActivity(t, server, fcmGrant, host, "dec_android_1", map[string]any{
		"event":      "start",
		"timestamp":  int64(1733400100),
		"attributes": map[string]any{"host_id": host, "host_name": "  Studio Mac\n"},
		"content_state": map[string]any{
			"active_count":        3,
			"primary_agent_label": "Architect\r\n",
			"primary_avatar_key":  "architect",
			"state":               "working",
			"progress_current":    4,
			"progress_total":      12,
			"needs_you_count":     0,
			"risk_tier":           "low",
			"secret_extra":        "drop-me",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("fcm start = %d %v", st, resp)
	}

	// 2. routine update -> NORMAL priority, data-only, omits optional fields.
	st, resp = sendLiveActivity(t, server, fcmGrant, host, "", map[string]any{
		"event":     "update",
		"timestamp": int64(1733400110),
		"content_state": map[string]any{
			"active_count":        2,
			"primary_agent_label": "Coder",
			"primary_avatar_key":  "coder",
			"state":               "working",
			"progress_current":    7,
			"progress_total":      12,
			"needs_you_count":     0,
			"risk_tier":           "none",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("fcm routine update = %d %v", st, resp)
	}

	// 3. urgent update (needs_you_count > 0) -> HIGH priority.
	st, resp = sendLiveActivity(t, server, fcmGrant, host, "dec_android_2", map[string]any{
		"event":     "update",
		"timestamp": int64(1733400120),
		"content_state": map[string]any{
			"active_count":        2,
			"primary_agent_label": "Coder",
			"primary_avatar_key":  "coder",
			"state":               "needs_you",
			"progress_current":    9,
			"progress_total":      12,
			"needs_you_count":     1,
			"risk_tier":           "high",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("fcm urgent update = %d %v", st, resp)
	}

	// 4. end with dismissal_date -> HIGH priority, includes dismissal_date string.
	st, resp = sendLiveActivity(t, server, fcmGrant, host, "", map[string]any{
		"event":          "end",
		"timestamp":      int64(1733400130),
		"dismissal_date": int64(1733400190),
		"content_state": map[string]any{
			"active_count":        0,
			"primary_agent_label": "Coder",
			"primary_avatar_key":  "coder",
			"state":               "done",
			"progress_current":    12,
			"progress_total":      12,
			"needs_you_count":     0,
			"risk_tier":           "none",
		},
	})
	if st != http.StatusAccepted {
		t.Fatalf("fcm end = %d %v", st, resp)
	}

	mu.Lock()
	reqs := append([]map[string]any(nil), fcmReqs...)
	mu.Unlock()
	if len(reqs) != 4 {
		t.Fatalf("captured %d FCM requests, want 4", len(reqs))
	}

	wantPriorities := []string{"HIGH", "NORMAL", "HIGH", "HIGH"}
	for i, body := range reqs {
		msg := body["message"].(map[string]any)
		if msg["token"] != fcmRawTok {
			t.Fatalf("req[%d] token = %v", i, msg["token"])
		}
		if _, hasNotif := msg["notification"]; hasNotif {
			t.Fatalf("req[%d] must be data-only (no message.notification): %v", i, msg)
		}
		androidCfg := msg["android"].(map[string]any)
		if _, hasAndroidNotif := androidCfg["notification"]; hasAndroidNotif {
			t.Fatalf("req[%d] must be data-only (no message.android.notification): %v", i, androidCfg)
		}
		if androidCfg["priority"] != wantPriorities[i] {
			t.Fatalf("req[%d] android.priority = %v, want %s", i, androidCfg["priority"], wantPriorities[i])
		}
		if androidCfg["collapse_key"] != "liveactivity:"+host {
			t.Fatalf("req[%d] collapse_key = %v", i, androidCfg["collapse_key"])
		}
		// Every data value must be a string (FCM HTTP v1 requirement).
		data := msg["data"].(map[string]any)
		for k, v := range data {
			if _, ok := v.(string); !ok {
				t.Fatalf("req[%d] data[%q] is %T, want string", i, k, v)
			}
		}
	}

	d0 := reqs[0]["message"].(map[string]any)["data"].(map[string]any)
	for k, want := range map[string]string{
		"kind":                "liveactivity",
		"event":               "start",
		"timestamp":           "1733400100",
		"host_id":             host,
		"room_id":             "room_la_1",
		"event_id":            "evt_la_1",
		"decision_id":         "dec_android_1",
		"active_count":        "3",
		"primary_agent_label": "Architect",
		"primary_avatar_key":  "architect",
		"state":               "working",
		"progress_current":    "4",
		"progress_total":      "12",
		"needs_you_count":     "0",
		"risk_tier":           "low",
		"host_name":           "Studio Mac",
	} {
		if d0[k] != want {
			t.Fatalf("d0[%q] = %v, want %q", k, d0[k], want)
		}
	}
	if _, exists := d0["secret_extra"]; exists {
		t.Fatalf("d0 leaked unknown extra field: %v", d0)
	}
	if _, exists := d0["dismissal_date"]; exists {
		t.Fatalf("d0 unexpectedly included dismissal_date on start: %v", d0)
	}

	d1 := reqs[1]["message"].(map[string]any)["data"].(map[string]any)
	for _, absent := range []string{"decision_id", "dismissal_date", "host_name"} {
		if _, exists := d1[absent]; exists {
			t.Fatalf("d1 unexpectedly contained %q: %v", absent, d1)
		}
	}

	d3 := reqs[3]["message"].(map[string]any)["data"].(map[string]any)
	if d3["event"] != "end" || d3["state"] != "done" || d3["dismissal_date"] != "1733400190" {
		t.Fatalf("d3 end fields unexpected: %v", d3)
	}

	// FCM UNREGISTERED maps to 410 DEVICE_NOT_REGISTERED on liveactivity too.
	sendGone.Store(true)
	st, goneResp := sendLiveActivity(t, server, fcmGrant, host, "", sampleLiveActivityPayload("update"))
	if st != http.StatusGone || goneResp["error"].(map[string]any)["code"] != "DEVICE_NOT_REGISTERED" {
		t.Fatalf("fcm unregistered liveactivity = %d %v, want 410 DEVICE_NOT_REGISTERED", st, goneResp)
	}
}

type laRoundTripFunc func(*http.Request) (*http.Response, error)

func (f laRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestLiveActivityRateLimitIsolationAndDailyQuota(t *testing.T) {
	t.Parallel()
	_, fcmKeyPEM := generateTestRSAKey(t, 2048)

	fcmClient := &http.Client{
		Transport: laRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			body := `{"name":"projects/p/messages/1"}`
			if req.URL.Host == "oauth.local" {
				body = `{"access_token":"ya29.rl-token","expires_in":3600}`
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(body)),
				Request:    req,
			}, nil
		}),
	}

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 5, 15, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	svc, err := New(Options{
		SealKey: bytes.Repeat([]byte{16}, 32),
		FCM: &FCMConfig{
			ProjectID:     "p",
			ClientEmail:   "svc@p.iam.gserviceaccount.com",
			PrivateKeyPEM: fcmKeyPEM,
			Endpoint:      "http://fcm.local/v1/projects/p/messages:send",
			TokenURL:      "http://oauth.local/token",
			Client:        fcmClient,
		},
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.70" },
		Now:           getNow,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	st, grantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "fcm:android_shared_token_isolation_1", "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("grant = %d %v", st, grantResp)
	}
	fcmGrant := grantResp["grant"].(string)

	laSendBody, err := json.Marshal(map[string]any{
		"grant": fcmGrant,
		"kind":  KindLiveActivity,
		"handle": map[string]any{
			"host_id":  host,
			"room_id":  "room_la_1",
			"event_id": "evt_la_1",
		},
		"live_activity": sampleLiveActivityPayload("update"),
	})
	if err != nil {
		t.Fatalf("marshal laSendBody: %v", err)
	}
	sendLADirect := func() int {
		req := httptest.NewRequest(http.MethodPost, "/v1/push/send", bytes.NewReader(laSendBody))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec.Code
	}

	// 1. Exhaust Live Activity per-minute limit (20) on the fcm: token.
	for i := range LiveActivityPerDevicePerMinute {
		if st, body := sendLiveActivity(t, server, fcmGrant, host, "", sampleLiveActivityPayload("update")); st != http.StatusAccepted {
			t.Fatalf("liveactivity send %d = %d %v, want 202", i, st, body)
		}
	}
	if st, body := sendLiveActivity(t, server, fcmGrant, host, "", sampleLiveActivityPayload("update")); st != http.StatusTooManyRequests {
		t.Fatalf("liveactivity over per-minute limit = %d %v, want 429", st, body)
	}

	// 2. Critical decision & terminal_blocked alerts on the EXACT same fcm: token
	// must still succeed immediately (isolated "alert:" vs "la:" bucket).
	if st, body := send(t, server, fcmGrant, "decision", host); st != http.StatusAccepted {
		t.Fatalf("decision alert after LA rate limit = %d %v, want 202", st, body)
	}
	if st, body := send(t, server, fcmGrant, "terminal_blocked", host); st != http.StatusAccepted {
		t.Fatalf("terminal_blocked alert after LA rate limit = %d %v, want 202", st, body)
	}

	// 3. Exhaust remaining ordinary alert per-minute quota (28 more = 30 total).
	for i := 2; i < PerDevicePerMinute; i++ {
		if st, body := send(t, server, fcmGrant, "message", host); st != http.StatusAccepted {
			t.Fatalf("alert send %d = %d %v, want 202", i, st, body)
		}
	}
	if st, _ := send(t, server, fcmGrant, "decision", host); st != http.StatusTooManyRequests {
		t.Fatalf("alert over per-minute limit = %d, want 429", st)
	}

	// 4. Exhaust Live Activity daily limit (600) across minutes, and verify
	// ordinary alerts on the exact same fcm: token STILL succeed!
	sentLA := LiveActivityPerDevicePerMinute
	for sentLA < LiveActivityPerDevicePerDay {
		advance(time.Minute)
		batch := min(LiveActivityPerDevicePerMinute, LiveActivityPerDevicePerDay-sentLA)
		for range batch {
			if st := sendLADirect(); st != http.StatusAccepted {
				t.Fatalf("liveactivity daily send %d = %d, want 202", sentLA, st)
			}
			sentLA++
		}
	}
	advance(time.Minute)
	if st, _ := sendLiveActivity(t, server, fcmGrant, host, "", sampleLiveActivityPayload("update")); st != http.StatusTooManyRequests {
		t.Fatalf("liveactivity over daily limit (%d) = %d, want 429", LiveActivityPerDevicePerDay, st)
	}
	if st, body := send(t, server, fcmGrant, "decision", host); st != http.StatusAccepted {
		t.Fatalf("decision alert after LA daily limit exhausted = %d %v, want 202", st, body)
	}
	if st, body := send(t, server, fcmGrant, "terminal_blocked", host); st != http.StatusAccepted {
		t.Fatalf("terminal_blocked alert after LA daily limit exhausted = %d %v, want 202", st, body)
	}

	// 5. Race-safety check: concurrent alerts and Live Activity sends on a fresh token.
	st, concResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "fcm:android_concurrent_race_token_99", "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("concurrent grant = %d %v", st, concResp)
	}
	concGrant := concResp["grant"].(string)

	var wg sync.WaitGroup
	var alertOK, laOK atomic.Int32
	for i := range 10 {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			if st, _ := send(t, server, concGrant, "decision", host); st == http.StatusAccepted {
				alertOK.Add(1)
			} else {
				t.Errorf("concurrent alert %d = %d", idx, st)
			}
		}(i)
		go func(idx int) {
			defer wg.Done()
			la := sampleLiveActivityPayload("update")
			la["content_state"].(map[string]any)["progress_current"] = idx
			if st, _ := sendLiveActivity(t, server, concGrant, host, "", la); st == http.StatusAccepted {
				laOK.Add(1)
			} else {
				t.Errorf("concurrent liveactivity %d = %d", idx, st)
			}
		}(i)
	}
	wg.Wait()
	if alertOK.Load() != 10 || laOK.Load() != 10 {
		t.Fatalf("concurrent ok counts: alerts=%d la=%d, want 10/10", alertOK.Load(), laOK.Load())
	}
}

func TestLiveActivityLogLeakAudit(t *testing.T) {
	t.Parallel()
	_, apnsKeyPEM := generateTestAPNsKey(t, elliptic.P256())
	_, fcmKeyPEM := generateTestRSAKey(t, 2048)

	var failAPNs atomic.Bool
	apnsSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if failAPNs.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"reason":"InternalServerError"}`)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	apnsSrv.EnableHTTP2 = true
	apnsSrv.StartTLS()
	t.Cleanup(apnsSrv.Close)

	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.audit-secret-oauth-tok","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"name":"projects/audit/messages/1"}`)
	}))
	t.Cleanup(fcmSrv.Close)

	var logBuf bytes.Buffer
	now := time.Date(2026, 12, 5, 16, 0, 0, 0, time.UTC)
	svc, err := New(Options{
		SealKey: bytes.Repeat([]byte{17}, 32),
		APNs: &APNsConfig{
			KeyID: "K1", TeamID: "T1", BundleID: "com.example.linger",
			PrivateKeyPEM: apnsKeyPEM, Endpoint: apnsSrv.URL, Client: apnsSrv.Client(),
		},
		FCM: &FCMConfig{
			ProjectID: "audit", ClientEmail: "svc@audit.iam.gserviceaccount.com",
			PrivateKeyPEM: fcmKeyPEM, Endpoint: fcmSrv.URL, TokenURL: oauthSrv.URL, Client: fcmSrv.Client(),
		},
		Logger:        slog.New(slog.NewJSONHandler(&logBuf, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.80" },
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	apnsLATok := "deadbeef0123456789abcdef0123456789abcdef0123456789abcdefdeadbeef"
	fcmTok := "fcm_audit_secret_registration_token_987654321"
	secretLabel := "SecretAgentLabel999"
	secretHost := "SecretHostName888"
	secretAvatar := "secret_avatar_777"
	secretExtra := "sk-secret-never-log-555"

	st, apnsGrantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "apns-la:" + apnsLATok, "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("apns-la grant = %d %v", st, apnsGrantResp)
	}
	apnsLAGrant := apnsGrantResp["grant"].(string)

	st, fcmGrantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "fcm:" + fcmTok, "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("fcm grant = %d %v", st, fcmGrantResp)
	}
	fcmGrant := fcmGrantResp["grant"].(string)

	laPayload := map[string]any{
		"event":      "start",
		"timestamp":  int64(1733400200),
		"attributes": map[string]any{"host_id": host, "host_name": secretHost},
		"content_state": map[string]any{
			"active_count":        2,
			"primary_agent_label": secretLabel,
			"primary_avatar_key":  secretAvatar,
			"state":               "needs_you",
			"progress_current":    3,
			"progress_total":      5,
			"needs_you_count":     1,
			"risk_tier":           "high",
			"secret":              secretExtra,
		},
	}

	if st, _ := sendLiveActivity(t, server, apnsLAGrant, host, "dec_audit_1", laPayload); st != http.StatusAccepted {
		t.Fatalf("apns-la audit send = %d, want 202", st)
	}
	if st, _ := sendLiveActivity(t, server, fcmGrant, host, "dec_audit_1", laPayload); st != http.StatusAccepted {
		t.Fatalf("fcm audit send = %d, want 202", st)
	}
	failAPNs.Store(true)
	if st, _ := sendLiveActivity(t, server, apnsLAGrant, host, "dec_audit_1", laPayload); st != http.StatusBadGateway {
		t.Fatalf("apns-la failed audit send = %d, want 502", st)
	}

	logs := logBuf.String()
	for _, secret := range []string{
		apnsLATok,
		fcmTok,
		apnsLAGrant,
		fcmGrant,
		secretLabel,
		secretHost,
		secretAvatar,
		secretExtra,
		"ya29.audit-secret-oauth-tok",
	} {
		if strings.Contains(logs, secret) {
			t.Fatalf("logs leaked sensitive value %q:\n%s", secret, logs)
		}
	}

	// Verify expected metadata-only fields were logged on push.delivered.
	var deliveredCount int
	for _, line := range strings.Split(strings.TrimSpace(logs), "\n") {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("parse log line %q: %v", line, err)
		}
		if entry["msg"] == "push.delivered" {
			deliveredCount++
			if entry["kind"] != KindLiveActivity || entry["event"] != "start" || entry["state"] != "needs_you" {
				t.Fatalf("unexpected push.delivered metadata: %v", entry)
			}
			if entry["provider"] != string(ProviderAPNs) && entry["provider"] != string(ProviderFCM) {
				t.Fatalf("unexpected provider in log: %v", entry)
			}
		}
	}
	if deliveredCount != 2 {
		t.Fatalf("expected 2 push.delivered log entries, got %d:\n%s", deliveredCount, logs)
	}
}

func TestDirectBackendLiveActivityDefensiveChecks(t *testing.T) {
	t.Parallel()
	_, apnsKeyPEM := generateTestAPNsKey(t, elliptic.P256())
	_, fcmKeyPEM := generateTestRSAKey(t, 2048)

	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.defensive","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	apnsB, err := NewAPNsBackend(APNsConfig{
		KeyID: "K1", TeamID: "T1", BundleID: "com.example.linger", PrivateKeyPEM: apnsKeyPEM,
	})
	if err != nil {
		t.Fatalf("NewAPNsBackend: %v", err)
	}
	if _, err := apnsB.Deliver(context.Background(), Alert{
		Token: strings.Repeat("aa", 32),
		Kind:  KindLiveActivity,
	}); err == nil {
		t.Fatal("expected error when APNs LiveActivity payload is nil")
	}

	fcmB, err := NewFCMBackend(FCMConfig{
		ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: fcmKeyPEM,
		Endpoint: oauthSrv.URL, TokenURL: oauthSrv.URL, Client: oauthSrv.Client(),
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}
	if _, err := fcmB.Deliver(context.Background(), Alert{
		Token: "fcm_reg_token_defensive_1",
		Kind:  KindLiveActivity,
	}); err == nil {
		t.Fatal("expected error when FCM LiveActivity payload is nil")
	}

	expoB := &expoBackend{url: "https://exp.host/--/api/v2/push/send", client: hardenHTTPClient(nil)}
	if _, err := expoB.Deliver(context.Background(), Alert{
		Token: token,
		Kind:  KindLiveActivity,
		LiveActivity: &LiveActivity{
			Event: LiveActivityEventUpdate,
		},
	}); err == nil {
		t.Fatal("expected error when Expo backend receives liveactivity")
	}

	// Ensure strconv is exercised consistently for timestamp fallback on direct backend call.
	var gotFCM map[string]any
	fcmOKSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotFCM)
		_, _ = io.WriteString(w, `{"name":"projects/p/messages/2"}`)
	}))
	t.Cleanup(fcmOKSrv.Close)

	fixedNow := time.Date(2026, 12, 5, 17, 0, 0, 0, time.UTC)
	fcmDirect, err := NewFCMBackend(FCMConfig{
		ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: fcmKeyPEM,
		Endpoint: fcmOKSrv.URL, TokenURL: oauthSrv.URL, Client: fcmOKSrv.Client(),
		Now: func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("NewFCMBackend direct: %v", err)
	}
	st, err := fcmDirect.Deliver(context.Background(), Alert{
		Token: "fcm_reg_token_direct_ts_1",
		Kind:  KindLiveActivity,
		LiveActivity: &LiveActivity{
			Event:  LiveActivityEventUpdate,
			Handle: LiveActivityHandle{HostID: host, RoomID: "r1", EventID: "e1"},
		},
	})
	if err != nil || st != DeliveryOK {
		t.Fatalf("fcmDirect.Deliver = (%v, %v)", st, err)
	}
	data := gotFCM["message"].(map[string]any)["data"].(map[string]any)
	if data["timestamp"] != strconv.FormatInt(fixedNow.Unix(), 10) || data["state"] != "idle" || data["risk_tier"] != "none" {
		t.Fatalf("unexpected direct FCM fallback defaults: %v", data)
	}
}
