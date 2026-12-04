package settings_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type stubPushProvider struct {
	token string
	err   error
}

func (s *stubPushProvider) Configure(context.Context, pushbridge.FirebaseConfig) error { return nil }
func (s *stubPushProvider) Register(context.Context) (string, error) {
	if s.err != nil {
		return "", s.err
	}
	return s.token, nil
}
func (s *stubPushProvider) OnToken(func(string)) func()   { return func() {} }
func (s *stubPushProvider) OnMessage(func([]byte)) func() { return func() {} }
func (s *stubPushProvider) OnOpened(func([]byte)) func()  { return func() {} }

func TestSettingsRelayOverviewAndPushPreferencesCardBilingual(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		if err := cfgStore.UpsertHost(config.HostProfile{
			ID:             "relay_settings_host",
			Name:           "Relay MacBook",
			Mode:           config.HostModeRelay,
			RelayURL:       "wss://relay.heylinger.com",
			HostPublicKey:  relaytransport.EncodeKey(kp.Public),
			RelayHostID:    relaytransport.HostIDOf(kp.Public),
			PreferredRoute: config.RoutePreferenceAuto,
			PushEnabled:    true,
		}); err != nil {
			t.Fatal(err)
		}
		_ = cfgStore.SetActiveHost("relay_settings_host")

		var storeNotifies atomic.Int32
		store := state.NewAppStore(state.Options{
			ConfigStore:      cfgStore,
			DataDir:          t.TempDir(),
			LanguageOverride: &lang,
			OnNotify: func() {
				storeNotifies.Add(1)
			},
		})
		scr := settings.New(settings.Deps{
			Store: store,
			CheckBiometrics: func(context.Context) (biometrics.Kind, error) {
				return biometrics.None, nil
			},
		})

		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				scr.View(c)
			})
		}, testutil.StandardMobileViewports[0])
		tt.Frame()
		if !tt.HasText(i18n.T("settings.host.relay_e2ee")) {
			t.Errorf("locale %s: expected settings.host.relay_e2ee in Overview", lang)
		}

		// Preferences section renders Relay & Background Push card with transport label and controls.
		scr.SelectSection(settings.SectionPreferences)
		tt.Frame()
		for range 8 {
			if tt.HasText(i18n.T("settings.relay.title")) {
				break
			}
			tt.Scroll(195, 420, 0, 260)
			tt.Frame()
		}
		if !tt.HasText(i18n.T("settings.relay.title")) {
			t.Errorf("locale %s: expected Relay & Background Push card in Preferences", lang)
		}
		if !tt.HasText(i18n.T("settings.push.transport_label")) {
			t.Errorf("locale %s: expected push transport row in Relay & Background Push card", lang)
		}

		// Store.Notify fallback: switching section invokes Store OnNotify even when Screen.Deps.OnNotify is nil.
		before := storeNotifies.Load()
		scr.SelectSection(settings.SectionOverview)
		if storeNotifies.Load() <= before {
			t.Errorf("locale %s: expected Settings screen enqueueUI to fall back to Store.Notify()", lang)
		}
		store.Disconnect()
	}
}

func TestSettingsOneTapDirectPushAndTransportBadges(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	hostID := relaytransport.HostIDOf(kp.Public)
	apnsHex := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	var backendEnabled atomic.Bool
	backendEnabled.Store(true)
	pushSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !backendEnabled.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"BACKEND_NOT_CONFIGURED"}}`))
			return
		}
		var req map[string]string
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req["token"] != "apns:"+apnsHex || req["platform"] != "ios" {
			http.Error(w, "expected direct apns token", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"sealed_ui_direct_apns","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer pushSrv.Close()

	teamhubSrv, err := testutil.NewC2FakeServer(false)
	if err != nil {
		t.Fatalf("NewC2FakeServer: %v", err)
	}
	defer teamhubSrv.Close()

	var grantPutCount atomic.Int32
	upstreamURL, _ := url.Parse(teamhubSrv.URL)
	proxy := httputil.NewSingleHostReverseProxy(upstreamURL)
	gatewaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v0/me/phone/push-grant":
			if r.Method == http.MethodPut {
				grantPutCount.Add(1)
			}
			w.WriteHeader(http.StatusNoContent)
		case "/v0/me/phone/push-preferences":
			w.WriteHeader(http.StatusNoContent)
		default:
			proxy.ServeHTTP(w, r)
		}
	}))
	defer gatewaySrv.Close()

	vp := testutil.StandardMobileViewports[1] // 390x844
	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)
		backendEnabled.Store(true)
		beforePuts := grantPutCount.Load()

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		if err := cfgStore.UpsertHost(config.HostProfile{
			ID:             teamhubSrv.HostID,
			Name:           teamhubSrv.HostName,
			Mode:           config.HostModeCompanion,
			PrimaryURL:     gatewaySrv.URL,
			AllowPlainHTTP: true,
			RelayHostID:    hostID,
			PushServiceURL: pushSrv.URL,
			PushEnabled:    false,
		}); err != nil {
			t.Fatal(err)
		}
		_ = cfgStore.SetActiveHost(teamhubSrv.HostID)
		_ = cfgStore.SaveSecret(teamhubSrv.HostID, teamhubSrv.ValidToken)

		store := state.NewAppStore(state.Options{
			ConfigStore:      cfgStore,
			DataDir:          t.TempDir(),
			LanguageOverride: &lang,
			PushProvider:     &stubPushProvider{token: apnsHex},
			PushHTTPClient:   pushSrv.Client(),
		})
		if err := store.ConnectHost(context.Background(), teamhubSrv.HostID); err != nil {
			t.Fatalf("locale %s: ConnectHost: %v", lang, err)
		}

		scr := settings.New(settings.Deps{
			Store: store,
			CheckBiometrics: func(context.Context) (biometrics.Kind, error) {
				return biometrics.None, nil
			},
		})
		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				scr.View(c)
			})
		}, vp)

		scr.SelectSection(settings.SectionPreferences)
		tt.Frame()

		oneTapLabel := i18n.T("settings.push.enable_register_btn")
		vpW, vpH := float32(vp.Width), float32(vp.Height)
		var btnBounds ui.Rect
		for range 12 {
			info, ok := tt.AccessByRole(ui.RoleButton, oneTapLabel)
			if ok && !info.Offscreen && info.Bounds.H > 0 && info.Bounds.Y >= 40 && info.Bounds.Y+info.Bounds.H <= vpH-40 {
				btnBounds = info.Bounds
				break
			}
			tt.Scroll(vpW/2, vpH/2, 0, 220)
			tt.Frame()
		}
		if btnBounds.H < theme.TouchTarget {
			t.Fatalf("locale %s: one-tap push CTA bounds = %+v, want height >= %.1f", lang, btnBounds, float32(theme.TouchTarget))
		}
		if err := tt.Click(oneTapLabel); err != nil {
			t.Fatalf("locale %s: click one-tap push button: %v", lang, err)
		}

		waitUntil(t, 5*time.Second, func() bool {
			tt.Frame()
			snap := store.Snapshot()
			return snap.PushStatus.GrantActive && snap.PushStatus.Transport == pushbridge.TransportModeDirectAPNs
		})
		if grantPutCount.Load() <= beforePuts {
			t.Errorf("locale %s: expected PUT /v0/me/phone/push-grant after one-tap register", lang)
		}
		tt.Frame()
		if !tt.HasText(i18n.T("settings.push.transport_apns")) {
			t.Errorf("locale %s: expected Direct APNs transport badge after one-tap register", lang)
		}
		if !tt.HasText(i18n.T("settings.push.status_active")) {
			t.Errorf("locale %s: expected Grant active pill after one-tap register", lang)
		}

		// Simulate an Expo-only Push Service returning 503 BACKEND_NOT_CONFIGURED on re-sync.
		backendEnabled.Store(false)
		_, syncErr := store.SyncPushGrant(context.Background())
		if syncErr == nil {
			t.Fatalf("locale %s: expected 503 BACKEND_NOT_CONFIGURED error", lang)
		}
		tt.Frame()
		wantHint := i18n.T("settings.push.err_backend_not_configured_apns")
		if !tt.HasText(wantHint) {
			t.Errorf("locale %s: expected inline localized 503 BACKEND_NOT_CONFIGURED hint %q", lang, wantHint)
		}

		store.Disconnect()
	}
}
