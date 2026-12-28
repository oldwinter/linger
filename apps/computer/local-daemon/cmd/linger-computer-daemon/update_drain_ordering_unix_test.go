//go:build !windows

package main

import (
	"context"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestDesktopBridgeUnixUpdateInterruptOrderingAndDisconnectRecovery(t *testing.T) {
	t.Run("zero active tasks interrupt_for_update then drain_exit over unix socket", func(t *testing.T) {
		d := newUpdateDrainTestDaemon(t)
		ctrl := newUpdateDrainTestController(t, d, nil)

		waitEntered := make(chan struct{}, 1)
		releaseWait := make(chan struct{})
		waitDone := make(chan struct{})
		var waitCtxCanceled atomic.Bool
		ctrl.updateInterruptWaitHook = func(ctx context.Context, _ uint64) {
			waitEntered <- struct{}{}
			<-releaseWait
			waitCtxCanceled.Store(ctx.Err() != nil)
			close(waitDone)
		}

		dir := shortTempSocketDir(t)
		socketPath := filepath.Join(dir, "desktop-bridge.sock")
		bridge := newDesktopBridge(desktopBridgeOptions{
			SocketPath:     socketPath,
			StatusInterval: 20 * time.Millisecond,
			OrphanTimeout:  time.Minute,
		})
		wireDesktopBridgeHandlers(bridge, nil, d, ctrl)

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		source := &fakeStatusSource{state: "connected", active: 0}
		if err := bridge.Start(ctx, source, ctrl.ShutdownWithReason); err != nil {
			t.Fatalf("bridge.Start: %v", err)
		}
		t.Cleanup(func() { _ = bridge.Close() })

		client := dialBridgeClient(t, socketPath)
		_ = client.nextStatus(t, 2*time.Second)

		client.send(t, `{"type":"interrupt_for_update","reason":"update_install"}`)
		select {
		case <-waitEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("unix bridge async interrupt wait did not enter")
		}
		if !d.IsDraining() || !native.FastShutdownActive() {
			t.Fatalf("after unix bridge interrupt_for_update: draining=%t fastShutdown=%t, want true/true", d.IsDraining(), native.FastShutdownActive())
		}
		client.send(t, `{"type":"drain_exit"}`)
		awaitCondition(t, "unix bridge drain_exit to clear draining and fastShutdown", 2*time.Second, func() bool {
			return !d.IsDraining() && !native.FastShutdownActive()
		})

		close(releaseWait)
		select {
		case <-waitDone:
		case <-time.After(2 * time.Second):
			t.Fatal("unix bridge async interrupt wait did not finish")
		}

		if !waitCtxCanceled.Load() {
			t.Fatal("expected unix bridge drain_exit to cancel interrupt wait context")
		}
		if d.IsDraining() || native.FastShutdownActive() {
			t.Fatalf("after unix bridge late wait: draining=%t fastShutdown=%t, want false/false", d.IsDraining(), native.FastShutdownActive())
		}
	})

	t.Run("shutdown over unix socket followed by immediate disconnect preserves terminal fastShutdown", func(t *testing.T) {
		d := newUpdateDrainTestDaemon(t)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		ctrl := newUpdateDrainTestController(t, d, cancel)

		dir := shortTempSocketDir(t)
		socketPath := filepath.Join(dir, "desktop-bridge.sock")
		bridge := newDesktopBridge(desktopBridgeOptions{
			SocketPath:     socketPath,
			StatusInterval: 20 * time.Millisecond,
			OrphanTimeout:  time.Minute,
		})
		wireDesktopBridgeHandlers(bridge, nil, d, ctrl)

		source := &fakeStatusSource{state: "connected", active: 0}
		if err := bridge.Start(ctx, source, ctrl.ShutdownWithReason); err != nil {
			t.Fatalf("bridge.Start: %v", err)
		}
		t.Cleanup(func() { _ = bridge.Close() })

		client := dialBridgeClient(t, socketPath)
		_ = client.nextStatus(t, 2*time.Second)

		client.send(t, `{"type":"interrupt_for_update","reason":"update_install"}`)
		awaitCondition(t, "interrupt to engage fastShutdown", 2*time.Second, func() bool {
			return d.IsDraining() && native.FastShutdownActive()
		})

		client.send(t, `{"type":"shutdown","reason":"desktop_quit_stop_tasks"}`)
		_ = client.conn.Close()

		awaitCondition(t, "terminal shutdown context cancel", 2*time.Second, func() bool {
			return ctx.Err() != nil
		})
		if !d.IsDraining() {
			t.Fatal("expected daemon to remain draining after shutdown + disconnect")
		}
		if !native.FastShutdownActive() {
			t.Fatal("expected terminal fastShutdown to remain true after shutdown + disconnect")
		}
	})
}
