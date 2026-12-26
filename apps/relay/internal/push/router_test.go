package push

import (
	"bytes"
	"crypto/elliptic"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMixedExpoAPNsFCMRoutingCoexistence(t *testing.T) {
	t.Parallel()
	_, apnsKeyPEM := generateTestAPNsKey(t, elliptic.P256())
	_, fcmKeyPEM := generateTestRSAKey(t, 2048)

	var (
		expoMu   sync.Mutex
		expoHits []map[string]any

		apnsMu     sync.Mutex
		apnsPaths  []string
		apnsBodies []map[string]any
		apnsGone   atomic.Bool

		fcmMu     sync.Mutex
		fcmBodies []map[string]any
		fcmGone   atomic.Bool
	)

	expoSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var batch []map[string]any
		_ = json.NewDecoder(r.Body).Decode(&batch)
		expoMu.Lock()
		expoHits = append(expoHits, batch...)
		expoMu.Unlock()
		_, _ = io.WriteString(w, `{"data":[{"status":"ok","id":"r1"}]}`)
	}))
	t.Cleanup(expoSrv.Close)

	apnsSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		apnsMu.Lock()
		apnsPaths = append(apnsPaths, r.URL.Path)
		apnsBodies = append(apnsBodies, body)
		apnsMu.Unlock()
		if apnsGone.Load() {
			w.WriteHeader(http.StatusGone)
			_, _ = io.WriteString(w, `{"reason":"Unregistered"}`)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	apnsSrv.EnableHTTP2 = true
	apnsSrv.StartTLS()
	t.Cleanup(apnsSrv.Close)

	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.coexist-secret-token","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		fcmMu.Lock()
		fcmBodies = append(fcmBodies, body)
		fcmMu.Unlock()
		if fcmGone.Load() {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":{"code":404,"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}`)
			return
		}
		_, _ = io.WriteString(w, `{"name":"projects/linger-mix/messages/m1"}`)
	}))
	t.Cleanup(fcmSrv.Close)

	var logBuf bytes.Buffer
	now := time.Date(2026, 12, 4, 18, 0, 0, 0, time.UTC)
	svc, err := New(Options{
		SealKey:         bytes.Repeat([]byte{9}, 32),
		ExpoAccessToken: "expo-super-secret",
		ExpoURL:         expoSrv.URL,
		APNs: &APNsConfig{
			KeyID:         "APNSKEY123",
			TeamID:        "TEAM123456",
			BundleID:      "com.example.linger",
			PrivateKeyPEM: apnsKeyPEM,
			Endpoint:      apnsSrv.URL,
			Client:        apnsSrv.Client(),
		},
		FCM: &FCMConfig{
			ProjectID:     "linger-mix",
			ClientEmail:   "svc@linger-mix.iam.gserviceaccount.com",
			PrivateKeyPEM: fcmKeyPEM,
			Endpoint:      fcmSrv.URL,
			TokenURL:      oauthSrv.URL,
			Client:        fcmSrv.Client(),
		},
		Logger:        slog.New(slog.NewJSONHandler(&logBuf, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.10" },
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	apnsRawHex := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	fcmRawTok := "fcm_android_device_registration_token_abc123:XYZ"

	// 1. Legacy Expo grant via expo_token.
	st, expoGrantResp := post(t, server, "/v1/push/grants", map[string]string{
		"expo_token": token,
		"host_id":    host,
	})
	if st != http.StatusOK {
		t.Fatalf("expo grant status %d %v", st, expoGrantResp)
	}
	expoGrant := expoGrantResp["grant"].(string)

	// 2. Direct APNs grant via apns: prefix in expo_token (with zh-CN language).
	st, apnsGrantResp := post(t, server, "/v1/push/grants", map[string]string{
		"expo_token": "apns:" + apnsRawHex,
		"host_id":    host,
		"language":   "zh-CN",
	})
	if st != http.StatusOK {
		t.Fatalf("apns prefixed grant status %d %v", st, apnsGrantResp)
	}
	apnsGrant := apnsGrantResp["grant"].(string)
	if strings.Contains(apnsGrant, apnsRawHex) {
		t.Fatal("APNs grant leaked device token")
	}

	// 3. Direct APNs grant via structured token + platform="ios" (uppercase hex).
	st, apnsStructuredResp := post(t, server, "/v1/push/grants", map[string]string{
		"token":    strings.ToUpper(apnsRawHex),
		"platform": "ios",
		"host_id":  host,
	})
	if st != http.StatusOK {
		t.Fatalf("apns structured grant status %d %v", st, apnsStructuredResp)
	}
	apnsStructuredGrant := apnsStructuredResp["grant"].(string)

	// 4. Direct FCM grant via fcm: prefix.
	st, fcmGrantResp := post(t, server, "/v1/push/grants", map[string]string{
		"token":   "fcm:" + fcmRawTok,
		"host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("fcm prefixed grant status %d %v", st, fcmGrantResp)
	}
	fcmGrant := fcmGrantResp["grant"].(string)
	if strings.Contains(fcmGrant, fcmRawTok) {
		t.Fatal("FCM grant leaked registration token")
	}

	// 5. Direct FCM grant via structured token + platform="android".
	fcmRawTok2 := "fcm_second_android_registration_token_999"
	st, fcmStructuredResp := post(t, server, "/v1/push/grants", map[string]string{
		"token":    fcmRawTok2,
		"platform": "android",
		"host_id":  host,
	})
	if st != http.StatusOK {
		t.Fatalf("fcm structured grant status %d %v", st, fcmStructuredResp)
	}
	fcmStructuredGrant := fcmStructuredResp["grant"].(string)

	// Deliver across all three backends.
	if st, _ := send(t, server, expoGrant, "message", host); st != http.StatusAccepted {
		t.Fatalf("expo send = %d, want 202", st)
	}
	if st, _ := send(t, server, apnsGrant, "terminal_blocked", host); st != http.StatusAccepted {
		t.Fatalf("apns send = %d, want 202", st)
	}
	if st, _ := send(t, server, fcmGrant, "decision", host); st != http.StatusAccepted {
		t.Fatalf("fcm send = %d, want 202", st)
	}
	if st, _ := send(t, server, fcmStructuredGrant, "terminal_blocked", host); st != http.StatusAccepted {
		t.Fatalf("fcm structured send = %d, want 202", st)
	}

	expoMu.Lock()
	if len(expoHits) != 1 || expoHits[0]["to"] != token {
		t.Fatalf("expo hits = %v", expoHits)
	}
	expoMu.Unlock()

	apnsMu.Lock()
	if len(apnsPaths) != 1 || apnsPaths[0] != "/3/device/"+apnsRawHex {
		t.Fatalf("apns paths = %v", apnsPaths)
	}
	aps := apnsBodies[0]["aps"].(map[string]any)
	apsAlert := aps["alert"].(map[string]any)
	if aps["interruption-level"] != "time-sensitive" || apsAlert["body"] != alertBody("terminal_blocked", "zh-CN") {
		t.Fatalf("apns payload = %v", apnsBodies[0])
	}
	apnsMu.Unlock()

	fcmMu.Lock()
	if len(fcmBodies) != 2 {
		t.Fatalf("fcm sends = %d, want 2", len(fcmBodies))
	}
	m0 := fcmBodies[0]["message"].(map[string]any)
	m1 := fcmBodies[1]["message"].(map[string]any)
	if m0["token"] != fcmRawTok || m1["token"] != fcmRawTok2 {
		t.Fatalf("unexpected fcm tokens: %v / %v", m0["token"], m1["token"])
	}
	a0 := m0["android"].(map[string]any)["notification"].(map[string]any)
	a1 := m1["android"].(map[string]any)["notification"].(map[string]any)
	if a0["channel_id"] != "decision" || a1["channel_id"] != "terminal_blocked" {
		t.Fatalf("unexpected android channels: %v / %v", a0, a1)
	}
	fcmMu.Unlock()

	// Case-normalized APNs grants for the same device share the per-device minute quota.
	for i := 1; i < PerDevicePerMinute; i++ {
		if st, _ := send(t, server, apnsStructuredGrant, "message", host); st != http.StatusAccepted {
			t.Fatalf("apns quota send %d = %d", i, st)
		}
	}
	if st, _ := send(t, server, apnsGrant, "message", host); st != http.StatusTooManyRequests {
		t.Fatalf("expected shared APNs quota 429, got %d", st)
	}

	// Permanent failure classification maps cleanly to HTTP 410 DEVICE_NOT_REGISTERED.
	now = now.Add(2 * time.Minute)
	apnsGone.Store(true)
	if st, resp := send(t, server, apnsGrant, "message", host); st != http.StatusGone {
		t.Fatalf("APNs unregistered send = %d %v, want 410", st, resp)
	}
	fcmGone.Store(true)
	if st, resp := send(t, server, fcmGrant, "message", host); st != http.StatusGone {
		t.Fatalf("FCM unregistered send = %d %v, want 410", st, resp)
	}

	// Verify zero secrets, tokens, or grants were logged.
	logs := logBuf.String()
	for _, secret := range []string{
		token, apnsRawHex, fcmRawTok, fcmRawTok2,
		expoGrant, apnsGrant, fcmGrant,
		"expo-super-secret", "ya29.coexist-secret-token",
	} {
		if strings.Contains(logs, secret) {
			t.Fatalf("logs leaked sensitive value %q", secret)
		}
	}
}

func TestDirectBackendsWithoutExpoConfigured(t *testing.T) {
	t.Parallel()
	_, apnsKeyPEM := generateTestAPNsKey(t, elliptic.P256())
	_, fcmKeyPEM := generateTestRSAKey(t, 2048)

	apnsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(apnsSrv.Close)

	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.direct-only","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"name":"projects/p/messages/1"}`)
	}))
	t.Cleanup(fcmSrv.Close)

	sealKey := bytes.Repeat([]byte{3}, 32)
	now := time.Date(2026, 12, 4, 18, 0, 0, 0, time.UTC)
	svc, err := New(Options{
		SealKey: sealKey,
		APNs: &APNsConfig{
			KeyID: "K1", TeamID: "T1", BundleID: "com.example.linger",
			PrivateKeyPEM: apnsKeyPEM, Endpoint: apnsSrv.URL, Client: apnsSrv.Client(),
		},
		FCM: &FCMConfig{
			ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com",
			PrivateKeyPEM: fcmKeyPEM, Endpoint: fcmSrv.URL, TokenURL: oauthSrv.URL, Client: fcmSrv.Client(),
		},
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClientAddress: func(*http.Request) string { return "198.51.100.20" },
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if svc.HasBackend(ProviderExpo) || !svc.HasBackend(ProviderAPNs) || !svc.HasBackend(ProviderFCM) {
		t.Fatal("unexpected configured backend set")
	}

	mux := http.NewServeMux()
	svc.Register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	// Expo grant fails gracefully with 503 BACKEND_NOT_CONFIGURED.
	st, resp := post(t, server, "/v1/push/grants", map[string]string{"expo_token": token, "host_id": host})
	if st != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured Expo grant = %d %v, want 503", st, resp)
	}

	// Pre-existing sealed Expo grant returns 503 (never 410/401) when Expo is unconfigured.
	preSealedExpo, err := svc.seal(sealedGrant{
		Token:     token,
		HostID:    host,
		ExpiresAt: now.Add(time.Hour).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	st, resp = send(t, server, preSealedExpo, "message", host)
	if st != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured Expo send = %d %v, want 503", st, resp)
	}

	// Direct APNs & FCM work with zero Expo configuration.
	st, apnsResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "apns:" + strings.Repeat("aa", 32), "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("APNs grant = %d %v", st, apnsResp)
	}
	if st, _ := send(t, server, apnsResp["grant"].(string), "decision", host); st != http.StatusAccepted {
		t.Fatalf("APNs send = %d, want 202", st)
	}

	st, fcmResp := post(t, server, "/v1/push/grants", map[string]string{
		"token": "fcm:android_reg_token_direct_only_1", "host_id": host,
	})
	if st != http.StatusOK {
		t.Fatalf("FCM grant = %d %v", st, fcmResp)
	}
	if st, _ := send(t, server, fcmResp["grant"].(string), "terminal_blocked", host); st != http.StatusAccepted {
		t.Fatalf("FCM send = %d, want 202", st)
	}
}

func TestParseTokenValidationEdgeCases(t *testing.T) {
	t.Parallel()
	validHex := strings.Repeat("aB", 32)
	validCases := []struct {
		raw       string
		platform  string
		wantProv  Provider
		wantCanon string
	}{
		{token, "", ProviderExpo, token},
		{"ExpoPushToken[12345678]", "expo", ProviderExpo, "ExpoPushToken[12345678]"},
		{"apns:" + validHex, "", ProviderAPNs, "apns:" + strings.ToLower(validHex)},
		{"apns:" + validHex, "ios", ProviderAPNs, "apns:" + strings.ToLower(validHex)},
		{validHex, "ios", ProviderAPNs, "apns:" + strings.ToLower(validHex)},
		{validHex, "apns", ProviderAPNs, "apns:" + strings.ToLower(validHex)},
		{"fcm:reg_token-123:abc.def", "", ProviderFCM, "fcm:reg_token-123:abc.def"},
		{"fcm:reg_token-123:abc.def", "android", ProviderFCM, "fcm:reg_token-123:abc.def"},
		{"reg_token-123:abc.def", "android", ProviderFCM, "fcm:reg_token-123:abc.def"},
		{"reg_token-123:abc.def", "fcm", ProviderFCM, "fcm:reg_token-123:abc.def"},
	}
	for _, tc := range validCases {
		canon, prov, _, ok := ParseToken(tc.raw, tc.platform)
		if !ok || prov != tc.wantProv || canon != tc.wantCanon {
			t.Fatalf("ParseToken(%q, %q) = (%q, %q, %v), want (%q, %q, true)",
				tc.raw, tc.platform, canon, prov, ok, tc.wantCanon, tc.wantProv)
		}
	}

	invalidCases := []struct {
		raw      string
		platform string
	}{
		{"", ""},
		{"not-a-token", ""},
		{validHex, ""},                          // unprefixed without platform
		{"apns:1234", ""},                       // too short
		{"apns:" + strings.Repeat("a", 65), ""}, // odd hex length
		{"apns:" + validHex, "android"},         // mismatched platform
		{"fcm:short", ""},                       // too short (< 8)
		{"fcm:bad token spaces", ""},            // whitespace inside token
		{"fcm:reg_token_123456", "ios"},         // mismatched platform
		{token, "ios"},                          // Expo token with ios platform
		{"fcm:reg_token_123456", "windows"},     // unknown platform
	}
	for _, tc := range invalidCases {
		if _, _, _, ok := ParseToken(tc.raw, tc.platform); ok {
			t.Fatalf("ParseToken(%q, %q) unexpectedly succeeded", tc.raw, tc.platform)
		}
	}
}
