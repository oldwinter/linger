package shell_test

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/qrscan"
	"github.com/oldwinter/linger/mobile/internal/shell"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type shellMockPerm struct{}

func (shellMockPerm) Check(context.Context) (qrscan.PermissionStatus, error) {
	return qrscan.PermissionGranted, nil
}
func (shellMockPerm) Request(context.Context) (qrscan.PermissionStatus, error) {
	return qrscan.PermissionGranted, nil
}
func (shellMockPerm) OpenSettings() error { return nil }

type shellMockSession struct {
	destroyed atomic.Int32
}

func (s *shellMockSession) View() ui.NativeWebView                 { return nil }
func (s *shellMockSession) SetTorch(context.Context, bool) error   { return nil }
func (s *shellMockSession) SetPaused(context.Context, bool) error  { return nil }
func (s *shellMockSession) Destroy()                               { s.destroyed.Add(1) }

type shellMockBackend struct {
	last atomic.Pointer[shellMockSession]
}

func (b *shellMockBackend) Supported(*mygo.Window) bool { return true }
func (b *shellMockBackend) Open(_ context.Context, _ *mygo.Window, _ qrscan.OpenOptions, cb qrscan.SessionCallbacks) (qrscan.PreviewSession, error) {
	s := &shellMockSession{}
	b.last.Store(s)
	if cb.OnReady != nil {
		cb.OnReady(false)
	}
	return s, nil
}

func TestShellTabSwitchAndSuspendReleaseQRScannerCamera(t *testing.T) {
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	sh := shell.New(store, func() bool { return false })
	defer sh.Close()

	backend := &shellMockBackend{}
	sh.ConnectHub().SetScannerPermissions(shellMockPerm{})
	sh.ConnectHub().SetScannerBackend(backend)

	sh.OpenConnect()
	sh.ConnectHub().SelectSegment(1)

	tt := testutil.NewPhoneTester(sh.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	sh.ConnectHub().Scanner().Open(nil)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if sh.ConnectHub().Scanner().Snapshot().Phase == qrscan.PhaseScanning {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if sh.ConnectHub().Scanner().Snapshot().Phase != qrscan.PhaseScanning {
		t.Fatalf("expected PhaseScanning, got %s", sh.ConnectHub().Scanner().Snapshot().Phase)
	}
	first := backend.last.Load()
	if first == nil {
		t.Fatal("expected active scanner session")
	}

	// Background suspend immediately releases camera hardware.
	sh.SetSuspended(true)
	if first.destroyed.Load() != 1 {
		t.Fatalf("expected camera destroyed on Shell.SetSuspended(true), got %d", first.destroyed.Load())
	}

	// Resume restarts camera cleanly.
	sh.SetSuspended(false)
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if sh.ConnectHub().Scanner().Snapshot().Phase == qrscan.PhaseScanning && backend.last.Load() != first {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	second := backend.last.Load()
	if second == nil || second == first {
		t.Fatal("expected fresh camera session after resume")
	}

	// Navigating away from Connect tab closes scanner and destroys camera.
	store.SetActiveTab(state.TabRooms)
	tt.Frame()
	if sh.ConnectHub().Scanner().Snapshot().Open {
		t.Fatal("expected scanner overlay closed when switching away from Connect route")
	}
	if second.destroyed.Load() != 1 {
		t.Fatalf("expected camera destroyed on tab switch, got %d", second.destroyed.Load())
	}
}
