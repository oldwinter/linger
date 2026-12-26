package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type countingControlPlane struct {
	connects    atomic.Int32
	connectedCh chan struct{}
	closedCh    chan struct{}
}

func newCountingControlPlane() *countingControlPlane {
	return &countingControlPlane{
		connectedCh: make(chan struct{}, 16),
		closedCh:    make(chan struct{}, 16),
	}
}

func (c *countingControlPlane) Connect(ctx context.Context, _ transport.Hello) (transport.Stream, error) {
	c.connects.Add(1)
	select {
	case c.connectedCh <- struct{}{}:
	default:
	}
	return &blockingTestStream{ctx: ctx, closedCh: c.closedCh}, nil
}

type blockingTestStream struct {
	ctx      context.Context
	closedCh chan struct{}
	once     sync.Once
}

func (s *blockingTestStream) Send(context.Context, protocol.Event) error { return nil }

func (s *blockingTestStream) Receive(ctx context.Context) (protocol.Command, error) {
	select {
	case <-ctx.Done():
		return protocol.Command{}, ctx.Err()
	case <-s.ctx.Done():
		return protocol.Command{}, s.ctx.Err()
	}
}

func (s *blockingTestStream) Close() error {
	s.once.Do(func() {
		select {
		case s.closedCh <- struct{}{}:
		default:
		}
	})
	return nil
}

type fakeAutomationToolBinder struct {
	mu      sync.Mutex
	history []bool
	enabled bool
}

func (f *fakeAutomationToolBinder) Bind(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error {
	return nil
}
func (f *fakeAutomationToolBinder) BindUI(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error {
	return nil
}
func (f *fakeAutomationToolBinder) ActiveComputerUseApps() []localtools.ComputerUseApp { return nil }
func (f *fakeAutomationToolBinder) StopComputerUseApp(string, int)                     {}
func (f *fakeAutomationToolBinder) StopAllComputerUse()                                {}
func (f *fakeAutomationToolBinder) SetComputerAutomationEnabled(enabled bool) {
	f.mu.Lock()
	f.enabled = enabled
	f.history = append(f.history, enabled)
	f.mu.Unlock()
}

type noopOperationResolver struct{}

func (noopOperationResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{}, errors.New("not used")
}

func TestDaemonColdStartGatewayOnlySkipsWebSocketDials(t *testing.T) {
	t.Parallel()
	cp := newCountingControlPlane()
	tools := &fakeAutomationToolBinder{enabled: true}
	var modeEvents []string
	var modeMu sync.Mutex

	d, err := New(Options{
		ControlPlane:      cp,
		IdentityStore:     transport.IdentityFileStore{Path: filepath.Join(t.TempDir(), "daemon-identity.json")},
		ComputerID:        "cmp-gw-cold",
		OperationResolver: noopOperationResolver{},
		Ledger:            NewMemoryLedger(),
		Registrations:     registration.NewMemoryStore(),
		Assignments:       assignment.NewMemoryStore(),
		StateDirectory:    t.TempDir(),
		LocalTools:        tools,
		InitialMode:       DaemonModeGatewayOnly,
		RetryDelay:        func(int) time.Duration { return 10 * time.Millisecond },
		OnModeChange: func(mode string) {
			modeMu.Lock()
			modeEvents = append(modeEvents, mode)
			modeMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()

	// Remain in gateway_only long enough that a broken reconnect loop would have dialed repeatedly.
	time.Sleep(120 * time.Millisecond)
	if got := cp.connects.Load(); got != 0 {
		t.Fatalf("expected 0 WS connects in cold gateway_only mode, got %d", got)
	}
	if status := d.ModeStatus(); status.Mode != DaemonModeGatewayOnly || status.GatewayState != GatewayStateGatewayOnly {
		t.Fatalf("unexpected cold gateway_only status: %+v", status)
	}
	if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
		t.Fatalf("expected non-model gateways inactive in cold gateway_only mode")
	}

	// Switch to full mode -> connects immediately & starts subsystems.
	status, err := d.SetMode(ctx, DaemonModeFull)
	if err != nil || status.Mode != DaemonModeFull {
		t.Fatalf("SetMode(full) = (%+v, %v)", status, err)
	}
	select {
	case <-cp.connectedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Runner Gateway WS connect after returning to full mode")
	}
	if d.WorldRadioGatewayURL() == "" || d.AtlasVideosGatewayURL() == "" {
		t.Fatalf("expected WorldRadio and AtlasVideos to start on switch to full mode")
	}

	cancel()
	<-done

	modeMu.Lock()
	defer modeMu.Unlock()
	if len(modeEvents) != 1 || modeEvents[0] != DaemonModeFull {
		t.Fatalf("unexpected OnModeChange events: %v", modeEvents)
	}
}

func TestDaemonHotSwitchFullGatewayOnlyRoundTripIdempotent(t *testing.T) {
	t.Parallel()
	cp := newCountingControlPlane()
	tools := &fakeAutomationToolBinder{enabled: true}

	d, err := New(Options{
		ControlPlane:      cp,
		IdentityStore:     transport.IdentityFileStore{Path: filepath.Join(t.TempDir(), "daemon-identity.json")},
		ComputerID:        "cmp-gw-hot",
		OperationResolver: noopOperationResolver{},
		Ledger:            NewMemoryLedger(),
		Registrations:     registration.NewMemoryStore(),
		Assignments:       assignment.NewMemoryStore(),
		StateDirectory:    t.TempDir(),
		LocalTools:        tools,
		RetryDelay:        func(int) time.Duration { return 10 * time.Millisecond },
	})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()

	// Wait for initial WS connect in full mode.
	select {
	case <-cp.connectedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial WS connect")
	}

	// Switch full -> gateway_only (twice to verify idempotency).
	st, err := d.SetMode(ctx, DaemonModeGatewayOnly)
	if err != nil || st.Mode != DaemonModeGatewayOnly {
		t.Fatalf("SetMode(gateway_only) = (%+v, %v)", st, err)
	}
	if st2, err2 := d.SetMode(ctx, DaemonModeGatewayOnly); err2 != nil || st2.Mode != DaemonModeGatewayOnly {
		t.Fatalf("idempotent SetMode(gateway_only) = (%+v, %v)", st2, err2)
	}

	connectsAfterPause := cp.connects.Load()
	time.Sleep(120 * time.Millisecond)
	if got := cp.connects.Load(); got != connectsAfterPause {
		t.Fatalf("WS redialed during gateway_only mode: before=%d after=%d", connectsAfterPause, got)
	}
	if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
		t.Fatalf("expected WorldRadio and AtlasVideos stopped in gateway_only mode")
	}
	if _, badErr := d.SetMode(ctx, "invalid-mode"); badErr == nil {
		t.Fatal("expected error for invalid daemon mode")
	}

	// Switch gateway_only -> full (twice to verify idempotency & no duplicate goroutines).
	st, err = d.SetMode(ctx, DaemonModeFull)
	if err != nil || st.Mode != DaemonModeFull {
		t.Fatalf("SetMode(full) = (%+v, %v)", st, err)
	}
	if st2, err2 := d.SetMode(ctx, DaemonModeFull); err2 != nil || st2.Mode != DaemonModeFull {
		t.Fatalf("idempotent SetMode(full) = (%+v, %v)", st2, err2)
	}
	select {
	case <-cp.connectedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for WS reconnect after returning to full mode")
	}
	if d.WorldRadioGatewayURL() == "" || d.AtlasVideosGatewayURL() == "" {
		t.Fatalf("expected WorldRadio and AtlasVideos recreated on return to full mode")
	}

	cancel()
	<-done
}

func TestDaemonModeConcurrentWorldRadioAtlasVideosAndAirgapRace(t *testing.T) {
	t.Parallel()
	cp := newCountingControlPlane()
	d, err := New(Options{
		ControlPlane:      cp,
		IdentityStore:     transport.IdentityFileStore{Path: filepath.Join(t.TempDir(), "daemon-identity.json")},
		ComputerID:        "cmp-gw-race",
		OperationResolver: noopOperationResolver{},
		Ledger:            NewMemoryLedger(),
		Registrations:     registration.NewMemoryStore(),
		Assignments:       assignment.NewMemoryStore(),
		StateDirectory:    t.TempDir(),
		RetryDelay:        func(int) time.Duration { return 10 * time.Millisecond },
	})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}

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

	// Verify airgap state persists across gateway_only -> full recreation.
	if _, err := d.SetMode(ctx, DaemonModeGatewayOnly); err != nil {
		t.Fatalf("SetMode(gateway_only): %v", err)
	}
	d.SetWorldRadioAirGapped(true)
	d.SetAtlasVideosAirGapped(true)
	if _, err := d.SetMode(ctx, DaemonModeFull); err != nil {
		t.Fatalf("SetMode(full): %v", err)
	}
	if av := d.AtlasVideos(); av == nil || !av.IsAirGapped() {
		t.Fatalf("expected recreated AtlasVideos gateway to inherit airgap=true")
	}

	cancel()
	<-done
}

func TestDaemonEarlySetModeBeforeRunDoesNotStartFullSubsystems(t *testing.T) {
	t.Parallel()
	cp := newCountingControlPlane()
	d, err := New(Options{
		ControlPlane:      cp,
		IdentityStore:     transport.IdentityFileStore{Path: filepath.Join(t.TempDir(), "daemon-identity.json")},
		ComputerID:        "cmp-gw-early",
		OperationResolver: noopOperationResolver{},
		Ledger:            NewMemoryLedger(),
		Registrations:     registration.NewMemoryStore(),
		Assignments:       assignment.NewMemoryStore(),
		StateDirectory:    t.TempDir(),
		RetryDelay:        func(int) time.Duration { return 10 * time.Millisecond },
	})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}

	// Simulate an early control.sock / desktopBridge SetMode arriving before Run() starts.
	if st, err := d.SetMode(context.Background(), DaemonModeGatewayOnly); err != nil || st.Mode != DaemonModeGatewayOnly {
		t.Fatalf("early SetMode(gateway_only) = (%+v, %v)", st, err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()

	time.Sleep(120 * time.Millisecond)
	if got := cp.connects.Load(); got != 0 {
		t.Fatalf("expected 0 WS connects after early gateway_only switch, got %d", got)
	}
	if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
		t.Fatalf("expected WorldRadio/AtlasVideos stopped when early switch occurred before Run")
	}

	cancel()
	<-done
}

func TestDaemonStandaloneGatewayOnlyBootsWithoutControlPlaneAndRejectsFullMode(t *testing.T) {
	d, err := New(Options{
		ControlPlane:          nil,
		StandaloneGatewayOnly: true,
		IdentityStore:         transport.IdentityFileStore{Path: filepath.Join(t.TempDir(), "daemon-identity.json")},
		ComputerID:            "standalone-gateway",
		DisplayName:           "LingerX Gateway",
		OperationResolver:     noopOperationResolver{},
		Ledger:                NewMemoryLedger(),
		Registrations:         registration.NewMemoryStore(),
		Assignments:           assignment.NewMemoryStore(),
		StateDirectory:        t.TempDir(),
	})
	if err != nil {
		t.Fatalf("daemon.New standalone: %v", err)
	}
	if !d.StandaloneGatewayOnly() {
		t.Fatal("expected StandaloneGatewayOnly() == true")
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()

	time.Sleep(100 * time.Millisecond)
	status := d.ModeStatus()
	if status.Mode != DaemonModeGatewayOnly || status.GatewayState != GatewayStateGatewayOnly || !status.StandaloneGatewayOnly {
		t.Fatalf("unexpected standalone ModeStatus: %+v", status)
	}
	if _, switchErr := d.SetMode(ctx, DaemonModeFull); switchErr == nil {
		t.Fatal("expected SetMode(full) to be rejected in standalone_gateway_only mode")
	}
	if d.WorldRadioGatewayURL() != "" || d.AtlasVideosGatewayURL() != "" {
		t.Fatal("expected full-mode auxiliary gateways inactive in standalone_gateway_only mode")
	}

	cancel()
	<-done
}
