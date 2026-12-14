package pushbridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

type fakeProvider struct {
	token      string
	regErr     error
	onTokenFn  func(string)
	onMsgFn    func([]byte)
	onOpenedFn func([]byte)
}

func (f *fakeProvider) Configure(context.Context, FirebaseConfig) error { return nil }
func (f *fakeProvider) Register(context.Context) (string, error) {
	if f.regErr != nil {
		return "", f.regErr
	}
	return f.token, nil
}
func (f *fakeProvider) OnToken(fn func(string)) func()   { f.onTokenFn = fn; return func() {} }
func (f *fakeProvider) OnMessage(fn func([]byte)) func() { f.onMsgFn = fn; return func() {} }
func (f *fakeProvider) OnOpened(fn func([]byte)) func()  { f.onOpenedFn = fn; return func() {} }

func TestParsePushHandleAndTokenClassification(t *testing.T) {
	flat := []byte(`{"kind":"terminal_blocked","host_id":"0123456789abcdef0123456789abcdef","room_id":"needs_you","event_id":"term_1"}`)
	h, ok := ParsePushHandle(flat)
	if !ok || h.Kind != "terminal_blocked" || h.RoomID != "needs_you" || h.EventID != "term_1" {
		t.Fatalf("flat parse failed: ok=%v h=%+v", ok, h)
	}

	nested := []byte(`{"aps":{"alert":"Linger"},"data":{"kind":"decision","host_id":"0123456789abcdef0123456789abcdef","room_id":"room_9","event_id":"evt_9"}}`)
	h2, ok := ParsePushHandle(nested)
	if !ok || h2.Kind != "decision" || h2.RoomID != "room_9" {
		t.Fatalf("nested parse failed: ok=%v h=%+v", ok, h2)
	}

	expo := "ExpoPush" + "Token[abcdefgh12345678]"
	if ClassifyToken(expo) != TokenKindExpo {
		t.Fatalf("expected expo token classification")
	}
	apns := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if ClassifyToken(apns) != TokenKindAPNs {
		t.Fatalf("expected apns token classification")
	}
	if MaskToken(expo) == expo || MaskToken(expo) == "" {
		t.Fatalf("MaskToken did not mask token safely: %q", MaskToken(expo))
	}
}

func TestManagerSyncHostGrantAndRevoke(t *testing.T) {
	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	const hostID = "0123456789abcdef0123456789abcdef"
	var gotGrant, gotServiceURL string
	var gotPrefs api.PushPreferences
	var deleted bool

	pushSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/push/grants" {
			http.NotFound(w, r)
			return
		}
		var req map[string]string
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req["host_id"] != hostID || req["language"] != "zh-CN" {
			http.Error(w, "bad grant request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"sealed_grant_xyz","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer pushSrv.Close()

	teamhubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/v0/me/phone/push-grant":
			var req map[string]string
			_ = json.NewDecoder(r.Body).Decode(&req)
			gotGrant = req["grant"]
			gotServiceURL = req["service_url"]
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && r.URL.Path == "/v0/me/phone/push-grant":
			deleted = true
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPut && r.URL.Path == "/v0/me/phone/push-preferences":
			_ = json.NewDecoder(r.Body).Decode(&gotPrefs)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer teamhubSrv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        teamhubSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "comp_" + "unit_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	apnsHex := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	prov := &fakeProvider{token: apnsHex}
	mgr := NewManager(Options{
		ConfigStore: cfgStore,
		Provider:    prov,
		HTTPClient:  pushSrv.Client(),
		Exchanger: func(_ context.Context, kind TokenKind, _ string) (string, error) {
			if kind != TokenKindAPNs {
				return "", errors.New("expected apns")
			}
			return "ExpoPush" + "Token[bridged_apns_1234]", nil
		},
	})
	defer mgr.Close()

	var opened PushHandle
	mgr.Start(nil, nil, func(h PushHandle) { opened = h })
	prov.onOpenedFn([]byte(`{"kind":"decision","host_id":"` + hostID + `","room_id":"room_1","event_id":"evt_1"}`))
	if opened.RoomID != "room_1" || opened.Kind != "decision" {
		t.Fatalf("OnOpened callback mismatch: %+v", opened)
	}

	replies := true
	decisions := true
	host := config.HostProfile{
		ID:             "host_1",
		Name:           "Studio Mac",
		PrimaryURL:     teamhubSrv.URL,
		RelayHostID:    hostID,
		PushServiceURL: pushSrv.URL,
		PushEnabled:    true,
		PushReplies:    &replies,
		PushDecisions:  &decisions,
		PushWhenActive: false,
	}

	st, err := mgr.SyncHostGrant(context.Background(), client, host, "zh-Hans")
	if err != nil {
		t.Fatalf("SyncHostGrant: %v", err)
	}
	if !st.GrantActive || gotGrant != "sealed_grant_xyz" || gotServiceURL != pushSrv.URL || !gotPrefs.Decisions {
		t.Fatalf("unexpected sync result: st=%+v grant=%q svc=%q prefs=%+v", st, gotGrant, gotServiceURL, gotPrefs)
	}
	savedGrant, err := cfgStore.LoadPushGrant(host.ID)
	if err != nil || savedGrant != "sealed_grant_xyz" {
		t.Fatalf("grant not stored in keychain: got=%q err=%v", savedGrant, err)
	}

	// Disabling push revokes grant both remotely and locally.
	host.PushEnabled = false
	st, err = mgr.SyncHostGrant(context.Background(), client, host, "zh-Hans")
	if err != nil || st.GrantActive || !deleted {
		t.Fatalf("revoke failed: st=%+v deleted=%v err=%v", st, deleted, err)
	}
	if _, err := cfgStore.LoadPushGrant(host.ID); !errors.Is(err, config.ErrSecretNotFound) {
		t.Fatalf("expected local grant deleted, got %v", err)
	}
}

func TestParseTokenNormalizationAndValidation(t *testing.T) {
	upperAPNs := "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"
	lowerAPNs := strings.ToLower(upperAPNs)
	for _, input := range []string{upperAPNs, "apns:" + upperAPNs, "APNS:" + lowerAPNs} {
		parsed, ok := ParseToken(input)
		if !ok || parsed.Kind != TokenKindAPNs || parsed.Canonical != "apns:"+lowerAPNs || parsed.Platform != "ios" || parsed.Raw != lowerAPNs {
			t.Fatalf("ParseToken(%q) = (%+v, %v), want canonical apns", input, parsed, ok)
		}
	}

	rawFCM := "cX9androidToken_1234:APA91bHun4MxP5egoKMwt2KZFBaFUH-1RYqx"
	for _, input := range []string{rawFCM, "fcm:" + rawFCM} {
		parsed, ok := ParseToken(input)
		if !ok || parsed.Kind != TokenKindFCM || parsed.Canonical != "fcm:"+rawFCM || parsed.Platform != "android" || parsed.Raw != rawFCM {
			t.Fatalf("ParseToken(%q) = (%+v, %v), want canonical fcm", input, parsed, ok)
		}
	}

	expo := "ExpoPush" + "Token[abcdefgh12345678]"
	parsed, ok := ParseToken(expo)
	if !ok || parsed.Kind != TokenKindExpo || parsed.Canonical != expo || parsed.Platform != "expo" || parsed.Raw != expo {
		t.Fatalf("ParseToken(expo) = (%+v, %v)", parsed, ok)
	}

	for _, bad := range []string{"", "   ", "short", "apns:deadbeef", "apns:" + lowerAPNs[:63], "fcm:short", "bad token with spaces"} {
		if got, ok := ParseToken(bad); ok {
			t.Fatalf("ParseToken(%q) unexpectedly succeeded: %+v", bad, got)
		}
		if ClassifyToken(bad) != TokenKindUnknown {
			t.Fatalf("ClassifyToken(%q) = %q, want unknown", bad, ClassifyToken(bad))
		}
	}
}

func TestManagerDirectAPNsAndFCMWithoutExchanger(t *testing.T) {
	const hostID = "0123456789abcdef0123456789abcdef"
	upperAPNs := "AABBCCDD0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF01234567"
	lowerAPNs := strings.ToLower(upperAPNs)
	fcmReg := "fcm_android_direct_token:APA91bDirectPushTest_987654321"

	var mu sync.Mutex
	var grantRequests []map[string]string

	pushSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/push/grants" {
			http.NotFound(w, r)
			return
		}
		var req map[string]string
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		mu.Lock()
		grantRequests = append(grantRequests, req)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"sealed_direct_grant","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer pushSrv.Close()

	teamhubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer teamhubSrv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        teamhubSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "comp_" + "direct_unit_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name          string
		osToken       string
		wantKind      TokenKind
		wantTransport TransportMode
		wantToken     string
		wantPlatform  string
	}{
		{
			name:          "direct_ios_apns",
			osToken:       upperAPNs,
			wantKind:      TokenKindAPNs,
			wantTransport: TransportModeDirectAPNs,
			wantToken:     "apns:" + lowerAPNs,
			wantPlatform:  "ios",
		},
		{
			name:          "direct_android_fcm",
			osToken:       fcmReg,
			wantKind:      TokenKindFCM,
			wantTransport: TransportModeDirectFCM,
			wantToken:     "fcm:" + fcmReg,
			wantPlatform:  "android",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mu.Lock()
			grantRequests = nil
			mu.Unlock()

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			prov := &fakeProvider{token: tc.osToken}
			mgr := NewManager(Options{
				ConfigStore: cfgStore,
				Provider:    prov,
				HTTPClient:  pushSrv.Client(),
				// Exchanger intentionally nil: direct Relay push requires zero Expo bridge.
			})
			defer mgr.Close()

			host := config.HostProfile{
				ID:             "host_direct",
				Name:           "Studio Mac",
				PrimaryURL:     teamhubSrv.URL,
				RelayHostID:    hostID,
				PushServiceURL: pushSrv.URL,
				PushEnabled:    true,
			}

			st, err := mgr.SyncHostGrant(context.Background(), client, host, "en-US")
			if err != nil {
				t.Fatalf("SyncHostGrant(%s): %v", tc.name, err)
			}
			if !st.GrantActive || st.TokenKind != tc.wantKind || st.Transport != tc.wantTransport {
				t.Fatalf("status mismatch: got %+v", st)
			}
			mu.Lock()
			reqs := append([]map[string]string(nil), grantRequests...)
			mu.Unlock()
			if len(reqs) != 1 {
				t.Fatalf("expected 1 grant request, got %d", len(reqs))
			}
			if reqs[0]["token"] != tc.wantToken || reqs[0]["platform"] != tc.wantPlatform || reqs[0]["expo_token"] != "" || reqs[0]["host_id"] != hostID || reqs[0]["language"] != "en" {
				t.Fatalf("unexpected direct grant payload: %+v", reqs[0])
			}
		})
	}
}

func TestManagerExpoFallbackAndBackendNotConfiguredHints(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	const hostID = "0123456789abcdef0123456789abcdef"
	apnsHex := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	fcmReg := "fcm_android_token_fallback:APA91bExample1234567890"
	expoTok := "ExpoPush" + "Token[expo_fallback_1234]"

	// Expo-only Relay Push Service: rejects direct apns:/fcm: with 503 BACKEND_NOT_CONFIGURED,
	// accepts expo_token.
	var mu sync.Mutex
	var received []map[string]string
	expoOnlySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]string
		_ = json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		received = append(received, req)
		mu.Unlock()
		if req["expo_token"] == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"BACKEND_NOT_CONFIGURED"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"sealed_expo_grant","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer expoOnlySrv.Close()

	teamhubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer teamhubSrv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        teamhubSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "comp_" + "fallback_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	host := config.HostProfile{
		ID:             "host_expo_only",
		PrimaryURL:     teamhubSrv.URL,
		RelayHostID:    hostID,
		PushServiceURL: expoOnlySrv.URL,
		PushEnabled:    true,
	}

	// 1. With TokenExchanger: direct APNs hits 503 BACKEND_NOT_CONFIGURED, falls back to Exchanger -> Expo Push!
	cfgStore1 := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	var exchangedRaw string
	mgr1 := NewManager(Options{
		ConfigStore: cfgStore1,
		Provider:    &fakeProvider{token: apnsHex},
		HTTPClient:  expoOnlySrv.Client(),
		Exchanger: func(_ context.Context, kind TokenKind, rawToken string) (string, error) {
			if kind != TokenKindAPNs {
				return "", errors.New("unexpected kind")
			}
			exchangedRaw = rawToken
			return expoTok, nil
		},
	})
	defer mgr1.Close()

	st, err := mgr1.SyncHostGrant(context.Background(), client, host, "en")
	if err != nil {
		t.Fatalf("fallback SyncHostGrant failed: %v", err)
	}
	if !st.GrantActive || st.Transport != TransportModeExpo || exchangedRaw != apnsHex {
		t.Fatalf("expected Expo fallback grant, got st=%+v exchangedRaw=%q", st, exchangedRaw)
	}
	mu.Lock()
	if len(received) != 2 || received[0]["token"] != "apns:"+apnsHex || received[1]["expo_token"] != expoTok {
		mu.Unlock()
		t.Fatalf("expected direct attempt then expo fallback, got %+v", received)
	}
	mu.Unlock()

	// 2. Without TokenExchanger: 503 BACKEND_NOT_CONFIGURED surfaces typed error & localized EN/zh-Hans hints!
	cfgStore2 := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	mgr2 := NewManager(Options{
		ConfigStore: cfgStore2,
		Provider:    &fakeProvider{token: fcmReg},
		HTTPClient:  expoOnlySrv.Client(),
	})
	defer mgr2.Close()

	st2, err := mgr2.SyncHostGrant(context.Background(), client, host, "zh-Hans")
	if !errors.Is(err, ErrBackendNotConfigured) {
		t.Fatalf("expected ErrBackendNotConfigured, got %v", err)
	}
	if st2.GrantActive || st2.LastErrorCode != ErrCodeBackendNotConfigured || st2.TokenKind != TokenKindFCM {
		t.Fatalf("unexpected failed status: %+v", st2)
	}
	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)
		want := i18n.T("settings.push.err_backend_not_configured_fcm")
		if got := PresentError(err); got != want {
			t.Errorf("locale %s: PresentError = %q, want %q", lang, got, want)
		}
		if got := PresentStatusHint(st2); got != want {
			t.Errorf("locale %s: PresentStatusHint = %q, want %q", lang, got, want)
		}
	}

	// 3. Explicit manual Expo token still works directly against Expo-only Push Service!
	if err := mgr2.SaveToken(expoTok); err != nil {
		t.Fatalf("SaveToken: %v", err)
	}
	st3, err := mgr2.SyncHostGrant(context.Background(), client, host, "en")
	if err != nil {
		t.Fatalf("manual Expo SyncHostGrant: %v", err)
	}
	if !st3.GrantActive || st3.TokenKind != TokenKindExpo || st3.Transport != TransportModeExpo || st3.LastErrorCode != "" {
		t.Fatalf("unexpected manual Expo status: %+v", st3)
	}
}

func TestManagerDirectOnlyRejectsExpoWithClearLocalizedHint(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	const hostID = "0123456789abcdef0123456789abcdef"
	expoTok := "ExpoPush" + "Token[expo_rejected_5678]"

	directOnlySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"BACKEND_NOT_CONFIGURED"}}`))
	}))
	defer directOnlySrv.Close()

	teamhubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer teamhubSrv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        teamhubSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "comp_" + "direct_only_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	mgr := NewManager(Options{
		ConfigStore: cfgStore,
		HTTPClient:  directOnlySrv.Client(),
	})
	defer mgr.Close()
	_ = mgr.SaveToken(expoTok)

	host := config.HostProfile{
		ID:             "host_direct_only",
		PrimaryURL:     teamhubSrv.URL,
		RelayHostID:    hostID,
		PushServiceURL: directOnlySrv.URL,
		PushEnabled:    true,
	}

	st, err := mgr.SyncHostGrant(context.Background(), client, host, "en")
	if !errors.Is(err, ErrBackendNotConfigured) {
		t.Fatalf("expected ErrBackendNotConfigured for rejected Expo token, got %v", err)
	}
	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)
		want := i18n.T("settings.push.err_backend_not_configured_expo")
		if got := PresentError(err); got != want {
			t.Errorf("locale %s: PresentError(expo 503) = %q, want %q", lang, got, want)
		}
		if got := PresentStatusHint(st); got != want {
			t.Errorf("locale %s: PresentStatusHint(expo 503) = %q, want %q", lang, got, want)
		}
	}
}

func TestParsePushServiceErrorUTF8SafeTruncation(t *testing.T) {
	cjkErr := strings.Repeat("\u63a8\u9001\u670d\u52a1\u9519\u8bef\u54cd\u5e94\U0001f6a8", 30) // >240 bytes
	apiErr := parsePushServiceError(http.StatusBadGateway, []byte(cjkErr))
	if apiErr == nil {
		t.Fatal("expected non-nil APIError")
	}
	if !utf8.ValidString(apiErr.Message) {
		t.Fatalf("parsePushServiceError produced invalid UTF-8: %x", []byte(apiErr.Message))
	}
	if len(apiErr.Message) == 0 || len(apiErr.Message) > 240 {
		t.Fatalf("len(apiErr.Message) = %d, want 1..240", len(apiErr.Message))
	}
	if !strings.HasPrefix(cjkErr, apiErr.Message) {
		t.Fatalf("truncated error message %q is not a clean rune prefix", apiErr.Message)
	}

	// Raw invalid UTF-8 bytes from a broken proxy must also yield valid UTF-8.
	badRaw := append([]byte(strings.Repeat("\u63a8\u9001", 60)), 0xff, 0xfe, 0xe5, 0xb7)
	sanitizedErr := parsePushServiceError(http.StatusInternalServerError, badRaw)
	if !utf8.ValidString(sanitizedErr.Message) || len(sanitizedErr.Message) > 240 {
		t.Fatalf("expected sanitized valid UTF-8 <= 240 bytes, got len=%d valid=%v", len(sanitizedErr.Message), utf8.ValidString(sanitizedErr.Message))
	}

	// MaskToken must remain rune-safe even on non-ASCII inputs.
	redacted := MaskToken("\u4ee4\u724c\u6d4b\u8bd5\u6837\u672c\u5b57\u7b26\u4e32\u5b8c\u6574\u7248")
	if !utf8.ValidString(redacted) {
		t.Fatalf("MaskToken produced invalid UTF-8: %x", []byte(redacted))
	}

	// Reflected credentials and device push tokens must be scrubbed from error messages.
	apnsLeak := "apns:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	fcmLeak := "fcm:device_secret_registration_token:APA91bLeak123456"
	rawLeak := `{"error":{"code":"INTERNAL","message":"failed for ` + apnsLeak + ` and ` + fcmLeak + ` via https://alice:hunter2@push.example.com Bearer super_secret_token_999"}}`
	redactedErr := parsePushServiceError(http.StatusInternalServerError, []byte(rawLeak))
	for _, secret := range []string{apnsLeak, fcmLeak, "hunter2", "super_secret_token_999"} {
		if strings.Contains(redactedErr.Message, secret) {
			t.Fatalf("parsePushServiceError leaked secret %q in message %q", secret, redactedErr.Message)
		}
	}
}

type failingRoundTripper struct {
	called bool
}

func (f *failingRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	f.called = true
	return nil, errors.New("unexpected network call")
}

func TestDirectPushGrantEnforcesHTTPSNoRedirectsAndSizeCap(t *testing.T) {
	const hostID = "0123456789abcdef0123456789abcdef"
	apnsTok, ok := ParseToken("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if !ok {
		t.Fatal("ParseToken(apns) failed")
	}
	fcmTok, ok := ParseToken("fcm_android_secret_token:APA91bRedirectCheck_1234567890")
	if !ok {
		t.Fatal("ParseToken(fcm) failed")
	}

	// 1. Plaintext non-loopback HTTP, embedded credentials, query/fragment, and control chars
	// must fail before any transport RoundTrip is invoked.
	badURLs := []string{
		"http://push.example.invalid",
		"https://alice:topsecret@push.example.invalid",
		"https://push.example.invalid?token=leak123",
		"https://push.example.invalid#frag",
		"https://push.example.invalid\r\n",
		"ftp://push.example.invalid",
	}
	for _, badURL := range badURLs {
		rt := &failingRoundTripper{}
		client := &http.Client{Transport: rt}
		_, err := requestDirectPushGrant(context.Background(), client, badURL, apnsTok, hostID, "en")
		if err == nil {
			t.Fatalf("requestDirectPushGrant(%q) unexpectedly succeeded", badURL)
		}
		if rt.called {
			t.Fatalf("requestDirectPushGrant(%q) invoked transport despite invalid URL", badURL)
		}
		if strings.Contains(err.Error(), "topsecret") || strings.Contains(err.Error(), "leak123") {
			t.Fatalf("requestDirectPushGrant(%q) leaked secret in error: %v", badURL, err)
		}
		if strings.HasPrefix(badURL, "http://") && !errors.Is(err, api.ErrPlainHTTPDisallowed) {
			t.Fatalf("requestDirectPushGrant(%q) err=%v, want api.ErrPlainHTTPDisallowed", badURL, err)
		}
	}

	// 2. Even loopback HTTP must be rejected when no custom test HTTPClient is provided (production default).
	if _, err := requestDirectPushGrant(context.Background(), nil, "http://127.0.0.1:18080", apnsTok, hostID, "en"); !errors.Is(err, api.ErrPlainHTTPDisallowed) {
		t.Fatalf("expected api.ErrPlainHTTPDisallowed for loopback HTTP with nil httpClient, got %v", err)
	}

	// 3. 307/308 redirects (HTTPS -> HTTP) must NOT be followed and must NEVER replay device tokens.
	var thirdPartyHits int
	var thirdPartyMu sync.Mutex
	thirdPartyHTTP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		thirdPartyMu.Lock()
		thirdPartyHits++
		thirdPartyMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"forged_redirect_grant","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer thirdPartyHTTP.Close()

	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		redirectTLS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, thirdPartyHTTP.URL+"/v1/push/grants", status)
		}))

		for _, tok := range []CanonicalToken{apnsTok, fcmTok} {
			got, err := requestDirectPushGrant(context.Background(), redirectTLS.Client(), redirectTLS.URL, tok, hostID, "en")
			if err == nil {
				t.Fatalf("status %d (%s): unexpectedly accepted grant %+v", status, tok.Kind, got)
			}
			var apiErr *api.APIError
			if !errors.As(err, &apiErr) || apiErr.StatusCode != status {
				t.Fatalf("status %d (%s): want APIError status %d, got %v", status, tok.Kind, status, err)
			}
		}
		redirectTLS.Close()
	}
	thirdPartyMu.Lock()
	hits := thirdPartyHits
	thirdPartyMu.Unlock()
	if hits != 0 {
		t.Fatalf("redirect target was contacted %d times; push token was replayed across redirect", hits)
	}

	// 4. Oversized (> 64 KiB) push grant responses must fail closed instead of silently truncating.
	oversizedTLS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"` + strings.Repeat("a", 64*1024+16) + `"}`))
	}))
	defer oversizedTLS.Close()
	if _, err := requestDirectPushGrant(context.Background(), oversizedTLS.Client(), oversizedTLS.URL, apnsTok, hostID, "en"); err == nil {
		t.Fatal("expected error for >64KiB push grant response")
	}

	// 5. Reflected tokens in upstream error bodies must be redacted in both returned error and Manager status.
	leakTLS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":{"code":"UPSTREAM","message":"rejected ` + apnsTok.Canonical + ` Bearer secret_bearer_9999"}}`))
	}))
	defer leakTLS.Close()
	teamhubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer teamhubSrv.Close()
	apiClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        teamhubSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "comp_test_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	mgr := NewManager(Options{
		ConfigStore: cfgStore,
		Provider:    &fakeProvider{token: apnsTok.Raw},
		HTTPClient:  leakTLS.Client(),
	})
	defer mgr.Close()
	st, syncErr := mgr.SyncHostGrant(context.Background(), apiClient, config.HostProfile{
		ID:             "host_leak",
		PrimaryURL:     teamhubSrv.URL,
		RelayHostID:    hostID,
		PushServiceURL: leakTLS.URL,
		PushEnabled:    true,
	}, "en")
	if syncErr == nil || st.GrantActive {
		t.Fatalf("expected SyncHostGrant failure, got st=%+v err=%v", st, syncErr)
	}
	for _, secret := range []string{apnsTok.Canonical, "secret_bearer_9999"} {
		if strings.Contains(syncErr.Error(), secret) || strings.Contains(st.LastError, secret) {
			t.Fatalf("secret %q leaked in err=%q or status=%q", secret, syncErr.Error(), st.LastError)
		}
	}
}
