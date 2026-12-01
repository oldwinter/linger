package live_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveSystemMonitorSSEAndSpeechControl(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	_, store, ctl := setupLiveHarness(t)
	defer ctl.Close()

	ctl.SelectSegment(live.SegmentCompute)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Open Live System Monitor sheet (consumes REST + SSE telemetry).
	ctl.OpenComputeSection("comp_mac_1", "telemetry")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if tt.HasText("Apple M4 Pro") && tt.HasText("68.4 tok/s") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("Apple M4 Pro") || !tt.HasText("68.4 tok/s") {
		t.Fatalf("expected live System Monitor hardware & inference telemetry, texts=%v", tt.Texts())
	}

	// Wait for sheet entrance animation so Pause Stream is inside viewport bounds.
	for range 8 {
		r, ok := tt.Find(i18n.T("live.telemetry.pause_btn"))
		if ok && r.Y >= 60 && r.Y+r.H <= 800 {
			break
		}
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}

	// Pause SSE stream cleanly via Pause button.
	if err := tt.Click(i18n.T("live.telemetry.pause_btn")); err != nil {
		t.Fatalf("click Pause: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("live.telemetry.paused")) {
		t.Fatalf("expected Paused status pill after clicking Pause")
	}

	// Close telemetry sheet.
	ctl.Close()

	// 2. Open Local Speech sheet and trigger model Load action.
	ctl.OpenComputeSection("comp_mac_1", "speech")
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if tt.HasText("SenseVoice Small") && tt.HasText("Whisper Large v3 Turbo") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("SenseVoice Small") {
		t.Fatalf("expected Local Speech model catalog in sheet, texts=%v", tt.Texts())
	}
}

func TestLiveActiveRunsStatusFiltering(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	_, store, ctl := setupLiveHarness(t)
	defer ctl.Close()

	ctl.SelectSegment(live.SegmentRuns)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if !tt.HasText("Scout") {
		t.Fatalf("expected active run Scout in All filter")
	}

	// Filter to Aborted (none in seed fixtures) -> shows filtered empty state with Reset button.
	if err := tt.Click(i18n.T("live.runs.filter_aborted")); err != nil {
		t.Fatalf("click Aborted filter: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("live.runs.filter_empty_title")) {
		t.Fatalf("expected filtered empty state when no aborted runs exist")
	}

	// Reset filter brings Scout back.
	if err := tt.Click(i18n.T("live.runs.filter_reset")); err != nil {
		t.Fatalf("click Reset filter: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Scout") {
		t.Fatalf("expected Scout visible again after resetting filter")
	}
}

func TestAdversarialTelemetrySSEStopsOnHostSwitchAndSurfacesDeadStream(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	srvA.SeedWaveC1Fixtures()
	defer srvA.Close()
	srvA.HostID = "host_A"
	srvA.HostName = "Host A Mac"
	srvA.VNextState().SystemTelemetry.Telemetry.Hardware.ChipName = "HostA Unique M9 Ultra"

	var activeSSEA atomic.Int32
	sseAConnected := make(chan struct{})
	var connOnce sync.Once
	srvA.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/system-telemetry/stream") {
			activeSSEA.Add(1)
			defer activeSSEA.Add(-1)
			connOnce.Do(func() { close(sseAConnected) })
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			raw, _ := json.Marshal(srvA.VNextState().SystemTelemetry)
			_, _ = w.Write([]byte("event: telemetry\ndata: " + string(raw) + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
			<-r.Context().Done()
			return true
		}
		return false
	})

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	srvB.SeedWaveC1Fixtures()
	defer srvB.Close()
	srvB.HostID = "host_B"
	srvB.HostName = "Host B Box"
	srvB.VNextState().SystemTelemetry.Telemetry.Hardware.ChipName = "HostB Threadripper"

	// Make Host B's telemetry stream return HTTP 502 after REST snapshot succeeds (P2-4 test).
	srvB.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/system-telemetry/stream") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"error":{"code":"BAD_GATEWAY","message":"telemetry upstream unavailable"}}`))
			return true
		}
		return false
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	_ = cfgStore.UpsertHost(config.HostProfile{
		ID: "host_A", Name: "Host A Mac", Mode: config.HostModeCompanion,
		PrimaryURL: srvA.URL, TLS: true, TLSFingerprint: srvA.Fingerprint,
	})
	_ = cfgStore.SaveSecret("host_A", srvA.ValidToken)
	_ = cfgStore.UpsertHost(config.HostProfile{
		ID: "host_B", Name: "Host B Box", Mode: config.HostModeCompanion,
		PrimaryURL: srvB.URL, TLS: true, TLSFingerprint: srvB.Fingerprint,
	})
	_ = cfgStore.SaveSecret("host_B", srvB.ValidToken)

	if err := store.ConnectHost(context.Background(), "host_A"); err != nil {
		t.Fatalf("ConnectHost A: %v", err)
	}

	ctl := live.NewController(store, live.NavigationHooks{})
	defer ctl.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])

	// 1. Open telemetry on Host A and wait for live SSE stream.
	ctl.OpenComputeSection("comp_mac_1", "telemetry")
	select {
	case <-sseAConnected:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Host A telemetry SSE")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(150 * time.Millisecond)
		tt.Frame()
		if tt.HasText("HostA Unique M9 Ultra") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("HostA Unique M9 Ultra") {
		t.Fatalf("expected Host A telemetry chip rendered before switch")
	}

	// 2. Switch active host to Host B -> Host A SSE stream MUST drop immediately and NOT bleed into Host B UI!
	if err := store.ConnectHost(context.Background(), "host_B"); err != nil {
		t.Fatalf("ConnectHost B: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if activeSSEA.Load() == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := activeSSEA.Load(); got != 0 {
		t.Fatalf("Host A telemetry SSE leaked after switching to Host B: activeSSEA=%d", got)
	}
	tt.Frame()
	if tt.HasText("HostA Unique M9 Ultra") {
		t.Fatalf("Host A telemetry chip leaked into Host B UI after switch")
	}

	// 3. P2-4: Open telemetry on Host B where REST snapshot succeeds but SSE returns HTTP 502.
	// UI MUST stop showing green Live Stream pill and MUST surface the stream error!
	ctl.OpenComputeSection("comp_mac_1", "telemetry")
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(150 * time.Millisecond)
		tt.Frame()
		if tt.HasText("HostB Threadripper") && tt.HasText(i18n.T("live.telemetry.paused")) && tt.HasText(i18n.T("common.retry")) {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if tt.HasText(i18n.T("live.telemetry.streaming")) {
		t.Fatalf("dead telemetry SSE stream still rendered green Live Stream pill, texts=%v", tt.Texts())
	}
	if !tt.HasText(i18n.T("live.telemetry.paused")) || !tt.HasText(i18n.T("common.retry")) {
		t.Fatalf("expected Paused status and Retry error banner after SSE 502, texts=%v", tt.Texts())
	}
}

func TestAdversarialSpeechCrossComputerStaleOverwritePrevented(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	srv, store, ctl := setupLiveHarness(t)
	defer ctl.Close()

	macEntered := make(chan struct{})
	releaseMac := make(chan struct{})
	var macOnce sync.Once

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-speech") {
			if strings.Contains(r.URL.Path, "/comp_mac_1/") {
				macOnce.Do(func() { close(macEntered) })
				<-releaseMac
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.LocalSpeechView{
					Available: true,
					Computer:  api.LocalModelsComputer{ComputerID: "comp_mac_1", DisplayName: "Studio Mac"},
					Models:    []api.LocalSpeechModel{{ID: "mac-sense", Name: "Mac Slow Model", State: "loaded"}},
				})
				return true
			}
			if strings.Contains(r.URL.Path, "/comp_linux_2/") {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.LocalSpeechView{
					Available: true,
					Computer:  api.LocalModelsComputer{ComputerID: "comp_linux_2", DisplayName: "Linux Rig"},
					Models:    []api.LocalSpeechModel{{ID: "linux-asr", Name: "Linux ASR Only", State: "idle"}},
				})
				return true
			}
		}
		return false
	})

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])

	// Open Speech for comp_mac_1 (blocks on macEntered).
	ctl.OpenComputeSection("comp_mac_1", "speech")
	select {
	case <-macEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow comp_mac_1 speech fetch")
	}

	// Switch to comp_linux_2 and wait for Linux catalog to render.
	ctl.OpenComputeSection("comp_linux_2", "speech")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(150 * time.Millisecond)
		tt.Frame()
		if tt.HasText("Linux ASR Only") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("Linux ASR Only") {
		t.Fatalf("expected Linux ASR Only rendered, texts=%v", tt.Texts())
	}

	// Unblock stale slow comp_mac_1 response and confirm it does NOT overwrite comp_linux_2!
	close(releaseMac)
	time.Sleep(80 * time.Millisecond)
	tt.Frame()
	if tt.HasText("Mac Slow Model") || !tt.HasText("Linux ASR Only") {
		t.Fatalf("stale comp_mac_1 speech fetch overwrote comp_linux_2 catalog, texts=%v", tt.Texts())
	}
}
