package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/atlasvideos"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worldradio"
)

func newInjectedTestGateways(t *testing.T, stateDir string) (*worldradio.Gateway, *atlasvideos.Gateway) {
	t.Helper()
	wr, err := worldradio.NewGateway(worldradio.GatewayOptions{
		StateDirectory: stateDir,
		AirGap: worldradio.NewAirGapController(worldradio.AirGapOptions{
			StateDirectory: stateDir,
			Getenv:         func(string) string { return "" },
		}),
	})
	if err != nil {
		t.Fatalf("worldradio.NewGateway: %v", err)
	}
	av, err := atlasvideos.NewGateway(atlasvideos.GatewayOptions{
		StateDirectory: stateDir,
		Getenv:         func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("atlasvideos.NewGateway: %v", err)
	}
	return wr, av
}

func newModeTestDaemon(t *testing.T, cp *countingControlPlane, mutate func(*Options)) *Daemon {
	t.Helper()
	stateDir := t.TempDir()
	opts := Options{
		ControlPlane:      cp,
		IdentityStore:     transport.IdentityFileStore{Path: filepath.Join(t.TempDir(), "daemon-identity.json")},
		ComputerID:        "cmp-mode-gw",
		OperationResolver: noopOperationResolver{},
		Ledger:            NewMemoryLedger(),
		Registrations:     registration.NewMemoryStore(),
		Assignments:       assignment.NewMemoryStore(),
		StateDirectory:    stateDir,
		RetryDelay:        func(int) time.Duration { return 10 * time.Millisecond },
	}
	if mutate != nil {
		mutate(&opts)
	}
	d, err := New(opts)
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}
	return d
}

func assertDaemonGatewaysHTTP200(t *testing.T, d *Daemon) (wrURL, avURL string) {
	t.Helper()
	wr := d.WorldRadio()
	av := d.AtlasVideos()
	if wr == nil || av == nil {
		t.Fatalf("expected non-nil gateways: wr=%v av=%v", wr, av)
	}
	wrURL = d.WorldRadioGatewayURL()
	avURL = d.AtlasVideosGatewayURL()
	if wrURL == "" || avURL == "" {
		t.Fatalf("expected non-empty gateway URLs: wr=%q av=%q", wrURL, avURL)
	}

	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()

	reqWR, err := http.NewRequestWithContext(t.Context(), http.MethodGet, wrURL+"/v0/world-radio/health", nil)
	if err != nil {
		t.Fatalf("build worldradio health req: %v", err)
	}
	reqWR.Header.Set("Authorization", "Bearer "+wr.BearerToken())
	respWR, err := client.Do(reqWR)
	if err != nil {
		t.Fatalf("worldradio HTTP probe failed: %v", err)
	}
	var wrBody struct {
		OK bool `json:"ok"`
	}
	decodeWRErr := json.NewDecoder(respWR.Body).Decode(&wrBody)
	_ = respWR.Body.Close()
	if respWR.StatusCode != http.StatusOK || decodeWRErr != nil || !wrBody.OK {
		t.Fatalf("worldradio health = (status=%d ok=%v err=%v), want 200 ok=true", respWR.StatusCode, wrBody.OK, decodeWRErr)
	}

	reqAV, err := http.NewRequestWithContext(t.Context(), http.MethodGet, avURL+"/v0/atlas-videos/status", nil)
	if err != nil {
		t.Fatalf("build atlasvideos status req: %v", err)
	}
	reqAV.Header.Set("Authorization", "Bearer "+av.BearerToken())
	respAV, err := client.Do(reqAV)
	if err != nil {
		t.Fatalf("atlasvideos HTTP probe failed: %v", err)
	}
	var avBody atlasvideos.StatusResponse
	decodeAVErr := json.NewDecoder(respAV.Body).Decode(&avBody)
	_ = respAV.Body.Close()
	if respAV.StatusCode != http.StatusOK || decodeAVErr != nil || !avBody.OK {
		t.Fatalf("atlasvideos status = (status=%d ok=%v err=%v), want 200 ok=true", respAV.StatusCode, avBody.OK, decodeAVErr)
	}
	return wrURL, avURL
}

func assertDaemonGatewayEndpointUnavailable(t *testing.T, endpoint, token string) {
	t.Helper()
	client := &http.Client{Timeout: time.Second}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, endpoint, nil)
	if err != nil {
		t.Fatalf("build unavailable probe req: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err == nil {
		_ = resp.Body.Close()
		t.Fatalf("expected stopped endpoint %s to fail, got HTTP %d", endpoint, resp.StatusCode)
	}
}

func TestDaemonModeGatewayRoundTripDefaultAndExplicitHTTP(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name     string
		injectWR bool
		injectAV bool
	}{
		{name: "default_nil", injectWR: false, injectAV: false},
		{name: "explicit_both", injectWR: true, injectAV: true},
		{name: "mixed_explicit_wr_default_av", injectWR: true, injectAV: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cp := newCountingControlPlane()
			var injectedWR *worldradio.Gateway
			var injectedAV *atlasvideos.Gateway

			d := newModeTestDaemon(t, cp, func(opts *Options) {
				wr, av := newInjectedTestGateways(t, opts.StateDirectory)
				if tc.injectWR {
					injectedWR = wr
					opts.WorldRadio = wr
				} else {
					_ = wr.Close(context.Background())
				}
				if tc.injectAV {
					injectedAV = av
					opts.AtlasVideos = av
				} else {
					_ = av.Close(context.Background())
				}
			})

			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan error, 1)
			go func() { done <- d.Run(ctx) }()

			select {
			case <-cp.connectedCh:
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for initial WS connect")
			}

			wrToken := d.WorldRadio().BearerToken()
			avToken := d.AtlasVideos().BearerToken()
			wrURL, avURL := assertDaemonGatewaysHTTP200(t, d)

			for trip := range 3 {
				st, err := d.SetMode(ctx, DaemonModeGatewayOnly)
				if err != nil || st.Mode != DaemonModeGatewayOnly {
					t.Fatalf("trip %d SetMode(gateway_only) = (%+v, %v)", trip, st, err)
				}
				if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
					t.Fatalf("trip %d expected empty gateway URLs in gateway_only mode", trip)
				}
				assertDaemonGatewayEndpointUnavailable(t, wrURL+"/v0/world-radio/health", wrToken)
				assertDaemonGatewayEndpointUnavailable(t, avURL+"/v0/atlas-videos/status", avToken)
				if injectedWR != nil && injectedWR.Closed() {
					t.Fatalf("trip %d SetMode(gateway_only) permanently closed explicit WorldRadio", trip)
				}
				if injectedAV != nil && injectedAV.Closed() {
					t.Fatalf("trip %d SetMode(gateway_only) permanently closed explicit AtlasVideos", trip)
				}

				st, err = d.SetMode(ctx, DaemonModeFull)
				if err != nil || st.Mode != DaemonModeFull {
					t.Fatalf("trip %d SetMode(full) = (%+v, %v)", trip, st, err)
				}
				select {
				case <-cp.connectedCh:
				case <-time.After(2 * time.Second):
					t.Fatalf("trip %d timed out waiting for WS reconnect", trip)
				}
				if injectedWR != nil && d.WorldRadio() != injectedWR {
					t.Fatalf("trip %d replaced explicit WorldRadio instance", trip)
				}
				if injectedAV != nil && d.AtlasVideos() != injectedAV {
					t.Fatalf("trip %d replaced explicit AtlasVideos instance", trip)
				}
				wrToken = d.WorldRadio().BearerToken()
				avToken = d.AtlasVideos().BearerToken()
				wrURL, avURL = assertDaemonGatewaysHTTP200(t, d)
			}

			// Final daemon shutdown permanently closes both default and injected gateways.
			cancel()
			if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
				t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
			}
			if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
				t.Fatal("expected gateway URLs cleared after daemon shutdown")
			}
			assertDaemonGatewayEndpointUnavailable(t, wrURL+"/v0/world-radio/health", wrToken)
			assertDaemonGatewayEndpointUnavailable(t, avURL+"/v0/atlas-videos/status", avToken)
			if injectedWR != nil && !injectedWR.Closed() {
				t.Fatal("expected explicit WorldRadio permanently closed on daemon shutdown")
			}
			if injectedAV != nil && !injectedAV.Closed() {
				t.Fatal("expected explicit AtlasVideos permanently closed on daemon shutdown")
			}
		})
	}
}

func TestDaemonModeExplicitGatewaysColdStartAndPreRunSwitch(t *testing.T) {
	t.Parallel()

	t.Run("cold_start_gateway_only_multi_round_trip", func(t *testing.T) {
		t.Parallel()
		cp := newCountingControlPlane()
		var wr *worldradio.Gateway
		var av *atlasvideos.Gateway
		d := newModeTestDaemon(t, cp, func(opts *Options) {
			wr, av = newInjectedTestGateways(t, opts.StateDirectory)
			opts.InitialMode = DaemonModeGatewayOnly
			opts.WorldRadio = wr
			opts.AtlasVideos = av
		})

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- d.Run(ctx) }()

		time.Sleep(100 * time.Millisecond)
		if cp.connects.Load() != 0 {
			t.Fatalf("expected 0 WS connects in cold gateway_only, got %d", cp.connects.Load())
		}
		if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
			t.Fatal("expected injected gateways stopped in cold gateway_only")
		}

		// Two full round-trips from cold gateway_only.
		for trip := range 2 {
			st, err := d.SetMode(ctx, DaemonModeFull)
			if err != nil || st.Mode != DaemonModeFull {
				t.Fatalf("trip %d SetMode(full) = (%+v, %v)", trip, st, err)
			}
			select {
			case <-cp.connectedCh:
			case <-time.After(2 * time.Second):
				t.Fatalf("trip %d timed out waiting for WS connect", trip)
			}
			wrURL, avURL := assertDaemonGatewaysHTTP200(t, d)

			st, err = d.SetMode(ctx, DaemonModeGatewayOnly)
			if err != nil || st.Mode != DaemonModeGatewayOnly {
				t.Fatalf("trip %d SetMode(gateway_only) = (%+v, %v)", trip, st, err)
			}
			if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
				t.Fatalf("trip %d expected empty gateway URLs in gateway_only", trip)
			}
			assertDaemonGatewayEndpointUnavailable(t, wrURL+"/v0/world-radio/health", wr.BearerToken())
			assertDaemonGatewayEndpointUnavailable(t, avURL+"/v0/atlas-videos/status", av.BearerToken())
		}

		// Shutting down while parked in gateway_only must still finalize Close.
		cancel()
		if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
			t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
		}
		if !wr.Closed() || !av.Closed() {
			t.Fatalf("expected final shutdown from gateway_only to close gateways: wr=%v av=%v", wr.Closed(), av.Closed())
		}
	})

	t.Run("switch_gateway_only_before_run_recovers_cleanly", func(t *testing.T) {
		t.Parallel()
		cp := newCountingControlPlane()
		var wr *worldradio.Gateway
		var av *atlasvideos.Gateway
		d := newModeTestDaemon(t, cp, func(opts *Options) {
			wr, av = newInjectedTestGateways(t, opts.StateDirectory)
			opts.WorldRadio = wr
			opts.AtlasVideos = av
		})

		// Switch to gateway_only BEFORE Run() starts.
		st, err := d.SetMode(context.Background(), DaemonModeGatewayOnly)
		if err != nil || st.Mode != DaemonModeGatewayOnly {
			t.Fatalf("pre-Run SetMode(gateway_only) = (%+v, %v)", st, err)
		}
		if wr.Closed() || av.Closed() {
			t.Fatal("pre-Run SetMode(gateway_only) permanently closed injected gateways")
		}

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- d.Run(ctx) }()

		time.Sleep(100 * time.Millisecond)
		if cp.connects.Load() != 0 {
			t.Fatalf("expected 0 WS connects after pre-Run gateway_only, got %d", cp.connects.Load())
		}
		if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
			t.Fatal("expected gateways inactive while parked after pre-Run switch")
		}

		// First recovery AND second round-trip must both serve HTTP 200.
		for trip := range 2 {
			st, err = d.SetMode(ctx, DaemonModeFull)
			if err != nil || st.Mode != DaemonModeFull {
				t.Fatalf("trip %d SetMode(full) = (%+v, %v)", trip, st, err)
			}
			select {
			case <-cp.connectedCh:
			case <-time.After(2 * time.Second):
				t.Fatalf("trip %d timed out waiting for WS connect", trip)
			}
			wrURL, avURL := assertDaemonGatewaysHTTP200(t, d)

			if trip == 0 {
				if _, err := d.SetMode(ctx, DaemonModeGatewayOnly); err != nil {
					t.Fatalf("trip %d SetMode(gateway_only): %v", trip, err)
				}
				assertDaemonGatewayEndpointUnavailable(t, wrURL+"/v0/world-radio/health", wr.BearerToken())
				assertDaemonGatewayEndpointUnavailable(t, avURL+"/v0/atlas-videos/status", av.BearerToken())
			}
		}

		cancel()
		if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
			t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
		}
		if !wr.Closed() || !av.Closed() {
			t.Fatalf("expected final shutdown to close gateways: wr=%v av=%v", wr.Closed(), av.Closed())
		}
	})
}

func TestDaemonModeSetModeFullFailureSurfacesErrorAndRollsBack(t *testing.T) {
	t.Parallel()

	t.Run("closed_atlas_videos_rolls_back_world_radio", func(t *testing.T) {
		t.Parallel()
		cp := newCountingControlPlane()
		var wr *worldradio.Gateway
		var av *atlasvideos.Gateway
		var modeEvents []string
		var modeMu sync.Mutex

		d := newModeTestDaemon(t, cp, func(opts *Options) {
			wr, av = newInjectedTestGateways(t, opts.StateDirectory)
			_ = av.Close(context.Background())
			opts.InitialMode = DaemonModeGatewayOnly
			opts.WorldRadio = wr
			opts.AtlasVideos = av
			opts.OnModeChange = func(mode string) {
				modeMu.Lock()
				modeEvents = append(modeEvents, mode)
				modeMu.Unlock()
			}
		})

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- d.Run(ctx) }()
		time.Sleep(80 * time.Millisecond)

		st, err := d.SetMode(ctx, DaemonModeFull)
		if err == nil || !strings.Contains(err.Error(), "atlas videos gateway is closed") {
			t.Fatalf("SetMode(full) error = %v, want atlas videos closed error", err)
		}
		if st.Mode != DaemonModeGatewayOnly || d.DaemonMode() != DaemonModeGatewayOnly {
			t.Fatalf("expected mode to remain gateway_only after failed switch, status=%+v mode=%q", st, d.DaemonMode())
		}
		if d.WorldRadioGatewayURL() != "" || wr.BaseURL() != "" {
			t.Fatalf("expected WorldRadio rolled back on AtlasVideos failure, url=%q", d.WorldRadioGatewayURL())
		}
		if wr.Closed() {
			t.Fatal("rollback must reversibly stop WorldRadio without closing it")
		}
		time.Sleep(80 * time.Millisecond)
		if cp.connects.Load() != 0 {
			t.Fatalf("WS unexpectedly connected after failed SetMode(full): %d", cp.connects.Load())
		}

		modeMu.Lock()
		gotEvents := append([]string(nil), modeEvents...)
		modeMu.Unlock()
		if len(gotEvents) != 0 {
			t.Fatalf("unexpected OnModeChange events on failed switch: %v", gotEvents)
		}

		cancel()
		if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
			t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
		}
	})

	t.Run("closed_world_radio_rolls_back_atlas_videos", func(t *testing.T) {
		t.Parallel()
		cp := newCountingControlPlane()
		var wr *worldradio.Gateway
		var av *atlasvideos.Gateway

		d := newModeTestDaemon(t, cp, func(opts *Options) {
			wr, av = newInjectedTestGateways(t, opts.StateDirectory)
			_ = wr.Close(context.Background())
			opts.InitialMode = DaemonModeGatewayOnly
			opts.WorldRadio = wr
			opts.AtlasVideos = av
		})

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- d.Run(ctx) }()
		time.Sleep(80 * time.Millisecond)

		st, err := d.SetMode(ctx, DaemonModeFull)
		if err == nil || !strings.Contains(err.Error(), "world radio gateway is closed") {
			t.Fatalf("SetMode(full) error = %v, want world radio closed error", err)
		}
		if st.Mode != DaemonModeGatewayOnly || d.DaemonMode() != DaemonModeGatewayOnly {
			t.Fatalf("expected mode gateway_only after failure, status=%+v", st)
		}
		if d.AtlasVideosGatewayURL() != "" || av.BaseURL() != "" || av.Closed() {
			t.Fatalf("expected AtlasVideos rolled back cleanly: url=%q closed=%v", av.BaseURL(), av.Closed())
		}

		cancel()
		if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
			t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
		}
	})

	t.Run("both_closed_reports_both_and_pre_run_rejects", func(t *testing.T) {
		t.Parallel()
		cp := newCountingControlPlane()
		var wr *worldradio.Gateway
		var av *atlasvideos.Gateway

		d := newModeTestDaemon(t, cp, func(opts *Options) {
			wr, av = newInjectedTestGateways(t, opts.StateDirectory)
			_ = wr.Close(context.Background())
			_ = av.Close(context.Background())
			opts.InitialMode = DaemonModeGatewayOnly
			opts.WorldRadio = wr
			opts.AtlasVideos = av
		})

		// Even before Run(), SetMode(full) must not silently accept permanently closed gateways.
		st, err := d.SetMode(context.Background(), DaemonModeFull)
		if err == nil || !strings.Contains(err.Error(), "world radio gateway is closed") || !strings.Contains(err.Error(), "atlas videos gateway is closed") {
			t.Fatalf("pre-Run SetMode(full) error = %v, want both closed errors", err)
		}
		if st.Mode != DaemonModeGatewayOnly {
			t.Fatalf("expected gateway_only status, got %+v", st)
		}

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- d.Run(ctx) }()
		time.Sleep(80 * time.Millisecond)

		st, err = d.SetMode(ctx, DaemonModeFull)
		if err == nil || !strings.Contains(err.Error(), "world radio gateway is closed") || !strings.Contains(err.Error(), "atlas videos gateway is closed") {
			t.Fatalf("live SetMode(full) error = %v, want both closed errors", err)
		}
		if st.Mode != DaemonModeGatewayOnly {
			t.Fatalf("expected gateway_only status, got %+v", st)
		}

		cancel()
		if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
			t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
		}
	})

	t.Run("transient_bind_error_rolls_back_and_recovers_on_retry", func(t *testing.T) {
		t.Parallel()
		blocker, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen blocker: %v", err)
		}
		occupiedAddr := blocker.Addr().String()
		defer func() { _ = blocker.Close() }()

		cp := newCountingControlPlane()
		var wr *worldradio.Gateway
		var av *atlasvideos.Gateway
		d := newModeTestDaemon(t, cp, func(opts *Options) {
			wr, err = worldradio.NewGateway(worldradio.GatewayOptions{
				StateDirectory: opts.StateDirectory,
				AirGap: worldradio.NewAirGapController(worldradio.AirGapOptions{
					StateDirectory: opts.StateDirectory,
					Getenv:         func(string) string { return "" },
				}),
			})
			if err != nil {
				t.Fatalf("worldradio.NewGateway: %v", err)
			}
			av, err = atlasvideos.NewGateway(atlasvideos.GatewayOptions{
				StateDirectory: opts.StateDirectory,
				ListenAddress:  occupiedAddr,
				Getenv:         func(string) string { return "" },
			})
			if err != nil {
				t.Fatalf("atlasvideos.NewGateway: %v", err)
			}
			opts.InitialMode = DaemonModeGatewayOnly
			opts.WorldRadio = wr
			opts.AtlasVideos = av
		})

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- d.Run(ctx) }()
		time.Sleep(80 * time.Millisecond)

		// First attempt fails with bind error and rolls back WorldRadio.
		st, switchErr := d.SetMode(ctx, DaemonModeFull)
		if switchErr == nil || !strings.Contains(switchErr.Error(), "start atlas videos gateway") {
			t.Fatalf("expected bind failure from SetMode(full), got (%+v, %v)", st, switchErr)
		}
		if st.Mode != DaemonModeGatewayOnly || d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
			t.Fatalf("expected clean rollback after bind failure: status=%+v wr=%q av=%q", st, d.WorldRadioGatewayURL(), d.AtlasVideosGatewayURL())
		}

		// Free the port and retry SetMode(full): both gateways now start and return HTTP 200.
		if err := blocker.Close(); err != nil {
			t.Fatalf("close blocker: %v", err)
		}
		st, switchErr = d.SetMode(ctx, DaemonModeFull)
		if switchErr != nil || st.Mode != DaemonModeFull {
			t.Fatalf("retry SetMode(full) = (%+v, %v), want full nil", st, switchErr)
		}
		select {
		case <-cp.connectedCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for WS connect after retry")
		}
		assertDaemonGatewaysHTTP200(t, d)

		cancel()
		if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
			t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
		}
		if !wr.Closed() || !av.Closed() {
			t.Fatalf("expected final shutdown to close gateways: wr=%v av=%v", wr.Closed(), av.Closed())
		}
	})
}

func TestDaemonModeExplicitGatewaysConcurrentRaceAndAirgap(t *testing.T) {
	t.Parallel()
	cp := newCountingControlPlane()
	var wr *worldradio.Gateway
	var av *atlasvideos.Gateway
	d := newModeTestDaemon(t, cp, func(opts *Options) {
		wr, av = newInjectedTestGateways(t, opts.StateDirectory)
		opts.WorldRadio = wr
		opts.AtlasVideos = av
	})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()

	select {
	case <-cp.connectedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial WS connect")
	}

	var stopReaders atomic.Bool
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stopReaders.Load() {
				_ = d.WorldRadioGatewayURL()
				_ = d.AtlasVideosGatewayURL()
				_ = d.WorldRadio()
				_ = d.AtlasVideos()
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		toggle := true
		for !stopReaders.Load() {
			d.SetWorldRadioAirGapped(toggle)
			d.SetAtlasVideosAirGapped(toggle)
			toggle = !toggle
			time.Sleep(time.Millisecond)
		}
	}()

	for range 6 {
		if _, err := d.SetMode(ctx, DaemonModeGatewayOnly); err != nil {
			t.Fatalf("SetMode(gateway_only): %v", err)
		}
		if _, err := d.SetMode(ctx, DaemonModeFull); err != nil {
			t.Fatalf("SetMode(full): %v", err)
		}
	}

	stopReaders.Store(true)
	wg.Wait()

	if _, err := d.SetMode(ctx, DaemonModeGatewayOnly); err != nil {
		t.Fatalf("SetMode(gateway_only): %v", err)
	}
	d.SetWorldRadioAirGapped(true)
	d.SetAtlasVideosAirGapped(true)
	if _, err := d.SetMode(ctx, DaemonModeFull); err != nil {
		t.Fatalf("SetMode(full): %v", err)
	}
	if !wr.IsAirGapped() || !av.IsAirGapped() {
		t.Fatalf("expected explicit gateways to preserve airgap=true across restart: wr=%v av=%v", wr.IsAirGapped(), av.IsAirGapped())
	}
	assertDaemonGatewaysHTTP200(t, d)

	cancel()
	if runErr := <-done; runErr != nil && !errors.Is(runErr, context.Canceled) {
		t.Fatalf("daemon.Run exited with unexpected error: %v", runErr)
	}
	if !wr.Closed() || !av.Closed() {
		t.Fatalf("expected final cleanup to close explicit gateways: wr=%v av=%v", wr.Closed(), av.Closed())
	}
}
