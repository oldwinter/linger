package state_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestAppStorePairRotateDiagnosticsAndUnpair(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     dir,
	})
	defer store.Close()

	// Probe TOFU and pair with 6-digit PIN over TLS 1.3.
	ctx := context.Background()
	tofu, err := store.ProbePINHost(ctx, srv.URL, false)
	if err != nil {
		t.Fatalf("ProbePINHost: %v", err)
	}
	if tofu.ShortCode != srv.ShortCode {
		t.Fatalf("ShortCode = %q, want %q", tofu.ShortCode, srv.ShortCode)
	}

	prof, err := store.PairWithPIN(ctx, srv.URL, srv.PairPIN, tofu.ObservedFingerprint, false)
	if err != nil {
		t.Fatalf("PairWithPIN: %v", err)
	}
	if prof.ID != srv.HostID || !prof.TLS {
		t.Fatalf("unexpected paired profile: %+v", prof)
	}

	// PairWithPIN caps its inline refresh wait at pairInitialRefreshWait (500ms)
	// and completes initial workspace hydration asynchronously. Wait
	// deterministically for the background refresh to settle under -race load.
	hydrateCtx, hydrateCancel := context.WithTimeout(ctx, 5*time.Second)
	defer hydrateCancel()
	if err := store.WaitBackgroundDrains(hydrateCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains initial: %v", err)
	}
	hydrateDeadline := time.Now().Add(5 * time.Second)
	snap := store.Snapshot()
	for (snap.Phase != state.PhaseConnected || len(snap.Rooms) != 1 || len(snap.WorkItems) != 1 || len(snap.Documents) != 1) &&
		time.Now().Before(hydrateDeadline) {
		time.Sleep(5 * time.Millisecond)
		snap = store.Snapshot()
	}
	if snap.Phase != state.PhaseConnected || len(snap.Rooms) != 1 || len(snap.WorkItems) != 1 || len(snap.Documents) != 1 {
		t.Fatalf("expected hydrated live workspace, got phase=%s rooms=%d wi=%d docs=%d",
			snap.Phase, len(snap.Rooms), len(snap.WorkItems), len(snap.Documents))
	}

	// Diagnostics must never leak tokens or pairing codes.
	diag := store.DiagnosticsText()
	if !strings.Contains(diag, srv.ShortCode) {
		t.Fatalf("expected diagnostics to include short TLS fingerprint %q:\n%s", srv.ShortCode, diag)
	}
	if strings.Contains(diag, srv.ValidToken) || strings.Contains(diag, srv.PairPIN) || strings.Contains(diag, srv.PairCode) {
		t.Fatalf("diagnostics leaked sensitive secret:\n%s", diag)
	}

	// Wait for the initial SSE stream to connect with the paired token before
	// rotating it, otherwise a delayed initial /v0/events handshake can hit 401
	// after FakeServer rotates ValidToken and expire the workspace mid-rotation.
	sseDeadline := time.Now().Add(5 * time.Second)
	for store.Snapshot().SSEState != realtime.StateConnected && time.Now().Before(sseDeadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := store.Snapshot().SSEState; got != realtime.StateConnected {
		t.Fatalf("SSE stream did not reach connected state before token rotation: got %s", got)
	}

	// Rotate device token.
	if err := store.RotateActiveToken(ctx); err != nil {
		t.Fatalf("RotateActiveToken: %v", err)
	}
	rotatedSecret, err := cfgStore.LoadSecret(prof.ID)
	if err != nil || !strings.HasSuffix(rotatedSecret, "_rot") {
		t.Fatalf("expected rotated secret persisted, got %q (%v)", rotatedSecret, err)
	}

	// Unpair host removes profile and disconnects.
	if err := store.UnpairHost(ctx, prof.ID); err != nil {
		t.Fatalf("UnpairHost: %v", err)
	}
	if len(store.Snapshot().Hosts) != 0 || store.Snapshot().Phase != state.PhaseDisconnected {
		t.Fatalf("expected disconnected empty hosts after unpair, got %+v", store.Snapshot())
	}
}

func TestAppStoreDirectLoginAndOfflineCacheHydration(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer(false): %v", err)
	}
	defer srv.Close()

	dir := t.TempDir()
	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	store := state.NewAppStore(state.Options{
		ConfigStore: config.NewStore(prefs, secrets),
		DataDir:     dir,
	})
	prof, err := store.LoginDirect(context.Background(), srv.URL, "alex@linger.dev", "linger-pass", true)
	if err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	if prof.Mode != config.HostModeDirect || len(store.Snapshot().Rooms) != 1 {
		t.Fatalf("expected direct host with synced rooms, got %+v", prof)
	}
	store.Disconnect()

	// Shut down server and reconnect with a new store -> offline SQLite cache must still hydrate rooms & work items!
	srv.Close()
	store2 := state.NewAppStore(state.Options{
		ConfigStore: config.NewStore(prefs, secrets),
		DataDir:     dir,
	})
	defer store2.Close()
	_ = store2.ConnectHost(context.Background(), prof.ID)
	snap2 := store2.Snapshot()
	if len(snap2.Rooms) != 1 || len(snap2.WorkItems) != 1 {
		t.Fatalf("expected offline SQLite cache hydration after server closed, got rooms=%d wi=%d", len(snap2.Rooms), len(snap2.WorkItems))
	}
}

func TestStartPushBridgeSkipsRedundantNotifyWhenStatusUnchanged(t *testing.T) {
	t.Parallel()
	var notifyCount atomic.Int32
	store := state.NewAppStore(state.Options{
		ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:     t.TempDir(),
		OnNotify: func() {
			notifyCount.Add(1)
		},
	})
	defer store.StopPushBridge()

	store.StartPushBridge()
	if got := notifyCount.Load(); got != 0 {
		t.Fatalf("expected StartPushBridge with unchanged push status to emit 0 redundant notifies, got %d", got)
	}
}

func TestUpdateSavedHostRelaySetsLocalizedStatusMessage(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfgStore.UpsertHost(config.HostProfile{
		ID:         "host_relay_toast",
		Name:       "Studio Mac",
		Mode:       config.HostModeCompanion,
		PrimaryURL: "https://192.168.1.42:48210",
		TLS:        true,
	})
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)
		if err := store.UpdateSavedHostRelay(
			"host_relay_toast", config.HostRelayUpdate{
				RelayURL:       new("wss://relay.heylinger.com"),
				HostPublicKey:  new(relaytransport.EncodeKey(kp.Public)),
				PreferredRoute: new(config.RoutePreferenceAuto),
			},
		); err != nil {
			t.Fatalf("locale %s: UpdateSavedHostRelay: %v", lang, err)
		}
		got := store.Snapshot().StatusMessage
		want := i18n.T("state.toast.host_updated")
		if got == "" || got == "state.toast.host_updated" || got != want {
			t.Fatalf("locale %s: StatusMessage = %q, want localized %q (never raw i18n key)", lang, got, want)
		}
	}
}

func TestPairWithURIFailsOverToTailscaleAndNeverRetries4xx(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("url.Parse: %v", err)
	}

	// Primary host uses a closed localhost port (fast ECONNREFUSED) while ts= points
	// to the real TLS FakeServer; PairWithURI must fail over to ts= and succeed.
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		DeviceName:  "Pixel 9 Pro",
	})
	defer store.Close()

	var capturedDeviceName string
	var capMu sync.Mutex
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/pair" && r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(strings.NewReader(string(raw)))
			var body api.PairRequest
			if json.Unmarshal(raw, &body) == nil {
				capMu.Lock()
				capturedDeviceName = body.DeviceName
				capMu.Unlock()
			}
		}
		return false
	})

	pairURI := fmt.Sprintf("lingerx://pair?v=1&host=127.0.0.2&port=%s&tls=1&fp=%s&code=%s&ts=%s",
		u.Port(), url.QueryEscape(srv.Fingerprint), url.QueryEscape(srv.PairCode), url.QueryEscape(u.Hostname()))

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	prof, err := store.PairWithURI(ctx, pairURI, false)
	if err != nil {
		t.Fatalf("PairWithURI with Tailscale failover failed: %v", err)
	}
	if prof.ID != srv.HostID {
		t.Fatalf("HostID = %q, want %q", prof.ID, srv.HostID)
	}
	capMu.Lock()
	gotName := capturedDeviceName
	capMu.Unlock()
	if gotName != "Pixel 9 Pro" {
		t.Fatalf("captured PairRequest.DeviceName = %q, want %q", gotName, "Pixel 9 Pro")
	}

	// Verify 401 INVALID_CODE on reachable primary is NOT retried against ts=.
	var pairHits atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/pair" {
			pairHits.Add(1)
		}
		return false
	})
	badURI := fmt.Sprintf("lingerx://pair?v=1&host=%s&port=%s&tls=1&fp=%s&code=wrong_code&ts=%s",
		url.QueryEscape(u.Hostname()), u.Port(), url.QueryEscape(srv.Fingerprint), url.QueryEscape(u.Hostname()))
	if _, err := store.PairWithURI(ctx, badURI, false); err == nil {
		t.Fatal("expected error for invalid pairing code")
	}
	if got := pairHits.Load(); got != 1 {
		t.Fatalf("expected 1 pair attempt on 401 INVALID_CODE (no fallback retry), got %d", got)
	}
}

func TestPairWithURISucceedsWhenInitialRefreshHangsOr503s(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		hangTen   bool
		failMe503 bool
	}{
		{name: "me_returns_503", failMe503: true},
		{name: "tenants_hangs", hangTen: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, err := testutil.NewFakeServer(true)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			defer srv.Close()

			unblock := make(chan struct{})
			defer close(unblock)
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if tc.failMe503 && r.URL.Path == "/v0/me" {
					http.Error(w, "temporarily unavailable", http.StatusServiceUnavailable)
					return true
				}
				if tc.hangTen && r.URL.Path == "/v0/tenants" {
					select {
					case <-unblock:
					case <-r.Context().Done():
					}
					return true
				}
				return false
			})

			u, err := url.Parse(srv.URL)
			if err != nil {
				t.Fatalf("url.Parse: %v", err)
			}
			pairURI := fmt.Sprintf("lingerx://pair?v=1&host=%s&port=%s&tls=1&fp=%s&code=%s",
				url.QueryEscape(u.Hostname()), u.Port(), url.QueryEscape(srv.Fingerprint), url.QueryEscape(srv.PairCode))

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			store := state.NewAppStore(state.Options{
				ConfigStore: cfgStore,
				DataDir:     t.TempDir(),
			})
			defer store.Close()

			start := time.Now()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			prof, err := store.PairWithURI(ctx, pairURI, false)
			if err != nil {
				t.Fatalf("PairWithURI should succeed even when post-pair refresh fails/hangs: %v", err)
			}
			if elapsed := time.Since(start); elapsed > 2*time.Second {
				t.Fatalf("PairWithURI blocked for %v; expected quick return", elapsed)
			}
			if prof.ID != srv.HostID {
				t.Fatalf("profile.ID = %q, want %q", prof.ID, srv.HostID)
			}
			tok, err := cfgStore.LoadSecret(prof.ID)
			if err != nil || tok == "" {
				t.Fatalf("expected minted secret saved, got %q (%v)", tok, err)
			}
		})
	}
}

func TestPairWithPINHandlesIPv6TailscaleAddresses(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		tailscale []string
		wantHost  string
	}{
		{
			name:      "ipv6_only_bracketed",
			tailscale: []string{"fd7a:115c:a1e0::1"},
			wantHost:  "[fd7a:115c:a1e0::1]",
		},
		{
			name:      "prefers_ipv4_before_ipv6",
			tailscale: []string{"fd7a:115c:a1e0::1", "100.88.12.34"},
			wantHost:  "100.88.12.34",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, err := testutil.NewFakeServer(true)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			defer srv.Close()

			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if r.URL.Path == "/companion/v1/info" && r.Method == http.MethodGet {
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"protocol_version": 1,
						"host_id":          srv.HostID,
						"host_name":        srv.HostName,
						"desktop_version":  "0.16.20",
						"pairing_open":     true,
						"tls":              true,
						"tls_fingerprint":  srv.Fingerprint,
						"addresses": map[string]any{
							"lan":       []string{"127.0.0.1"},
							"tailscale": tc.tailscale,
						},
					})
					return true
				}
				return false
			})

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			store := state.NewAppStore(state.Options{
				ConfigStore: cfgStore,
				DataDir:     t.TempDir(),
			})
			defer store.Close()

			prof, err := store.PairWithPIN(context.Background(), srv.URL, srv.PairPIN, srv.Fingerprint, false)
			if err != nil {
				t.Fatalf("PairWithPIN: %v", err)
			}
			parsed, err := url.Parse(prof.TailscaleURL)
			if err != nil {
				t.Fatalf("TailscaleURL %q is invalid URL: %v", prof.TailscaleURL, err)
			}
			if !strings.HasPrefix(parsed.Host, tc.wantHost+":") {
				t.Fatalf("TailscaleURL = %q (host=%q), want prefix %q", prof.TailscaleURL, parsed.Host, tc.wantHost+":")
			}
		})
	}
}

func TestUnpairInactiveCompanionHostNotifiesRemote(t *testing.T) {
	t.Parallel()
	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	defer srvA.Close()
	srvA.HostID = "host_alpha"

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	defer srvB.Close()
	srvB.HostID = "host_beta"

	var unpairAHits atomic.Int32
	srvA.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/unpair" && r.Method == http.MethodPost {
			unpairAHits.Add(1)
		}
		return false
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	ctx := context.Background()
	profA, err := store.PairWithPIN(ctx, srvA.URL, srvA.PairPIN, srvA.Fingerprint, false)
	if err != nil {
		t.Fatalf("PairWithPIN A: %v", err)
	}
	// Pair B so A becomes inactive.
	if _, err := store.PairWithPIN(ctx, srvB.URL, srvB.PairPIN, srvB.Fingerprint, false); err != nil {
		t.Fatalf("PairWithPIN B: %v", err)
	}

	if err := store.UnpairHost(ctx, profA.ID); err != nil {
		t.Fatalf("UnpairHost(inactive A): %v", err)
	}
	if got := unpairAHits.Load(); got != 1 {
		t.Fatalf("expected 1 POST /companion/v1/unpair to inactive host A, got %d", got)
	}
}

func TestRelayUpgradeSnapshotAndFormSave(t *testing.T) {
	t.Parallel()
	for _, retired := range []string{"ws://120.26.232.218:7787", "wss://120.26.232.218:7787", "wss://relay.heylinger.com"} {
		key, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		host := config.HostProfile{
			ID: "legacy", Mode: config.HostModeRelay, HostPublicKey: relaytransport.EncodeKey(key.Public), PhoneID: "phone",
			RelayURL: retired, RelayURLs: []string{retired}, LANNoiseURLs: []string{"ws://100.64.0.1:7787"},
			RelaySPKIPins: map[string][]string{retired: {"pin"}}, RelayStaticPublicKeys: map[string]string{retired: "key"},
			PreferredRoute: config.RoutePreferenceTailscale,
		}
		if err := cfg.UpsertHost(host); err != nil {
			t.Fatal(err)
		}
		if err := cfg.SetActiveHost(host.ID); err != nil {
			t.Fatal(err)
		}
		app := state.NewAppStore(state.Options{ConfigStore: cfg, DataDir: t.TempDir()})
		defer app.Close()
		snap := app.Snapshot()
		if snap.ActiveHost == nil || len(snap.Hosts) != 1 {
			t.Fatal("missing paired host")
		}
		if snap.ActiveHost.RelayURL != "" || len(snap.ActiveHost.RelayURLs) != 0 || snap.Hosts[0].RelayURL != "" || len(snap.Hosts[0].RelayURLs) != 0 || strings.Contains(app.DiagnosticsText(), retired) {
			t.Errorf("retired route exposed to form or diagnostics: %s", retired)
		}
		if len(snap.ActiveHost.RelaySPKIPins) != 0 || len(snap.Hosts[0].RelayStaticPublicKeys) != 0 {
			t.Fatal("legacy URL leaked through trust metadata")
		}
		if raw, _ := cfg.Host(host.ID); raw.RelayURL != retired || len(raw.RelaySPKIPins) != 1 || len(raw.RelayStaticPublicKeys) != 1 {
			t.Fatal("snapshot mutated storage")
		}
		form := snap.Hosts[0]
		if err := app.UpdateSavedHostRelay(host.ID, config.HostRelayUpdate{
			RelayURL:       &form.RelayURL,
			HostPublicKey:  &form.HostPublicKey,
			PreferredRoute: &form.PreferredRoute,
		}); err != nil {
			t.Fatal(err)
		}
		raw, _ := cfg.Host(host.ID)
		if raw.ManualRelayURL != "" || len(raw.EffectiveRelayURLs()) != 0 || raw.PhoneID != "phone" || raw.PreferredRoute != config.RoutePreferenceTailscale {
			t.Errorf("saving projected form promoted %s or lost pairing", retired)
		}
	}
}
