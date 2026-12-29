//go:build !windows

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/testgorace"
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

func TestUpdateInterruptEOFGraceHelperProcess(t *testing.T) {
	if os.Getenv("LINGER_TEST_EOF_GRACE_HELPER") != "1" {
		return
	}
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM)
	go func() {
		<-sigCh
		os.Exit(42)
	}()
	_, _ = fmt.Fprintln(os.Stdout, "LINGER_HELPER_READY")
	_, _ = io.Copy(io.Discard, os.Stdin)
	timer := time.NewTimer(350 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-sigCh:
		os.Exit(42)
	case <-timer.C:
		os.Exit(0)
	}
}

type unixEOFGraceStopResult struct {
	runtimeType  string
	observedFast bool
	exitCode     int
	err          error
}

type unixEOFGraceBatchBackend struct {
	exe         string
	runtimeType string
	ready       chan<- error
	results     chan<- unixEOFGraceStopResult
}

func (b unixEOFGraceBatchBackend) Start(ctx context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
	cmd := exec.Command(b.exe, "-test.run=^TestUpdateInterruptEOFGraceHelperProcess$")
	cmd.Env = testgorace.WithSlice(append(os.Environ(), "LINGER_TEST_EOF_GRACE_HELPER=1"))
	stdin, err := cmd.StdinPipe()
	if err != nil {
		b.ready <- err
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		b.ready <- err
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		b.ready <- err
		return nil, err
	}

	events := make(chan native.Event)
	outcome := make(chan native.Outcome, 1)
	go func() {
		defer close(events)
		defer close(outcome)

		ready := false
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			if scanner.Text() == "LINGER_HELPER_READY" {
				ready = true
				break
			}
		}
		if !ready {
			_ = stdin.Close()
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			_ = cmd.Wait()
			b.ready <- fmt.Errorf("%s helper ready failed: err=%w", b.runtimeType, scanner.Err())
			outcome <- native.Outcome{Status: "failed", Error: "helper failed"}
			return
		}
		b.ready <- nil

		<-ctx.Done()
		fast := native.FastShutdownActive()
		_ = stdin.Close()
		if fast && cmd.Process != nil {
			_ = cmd.Process.Signal(syscall.SIGTERM)
		}
		waitErr := cmd.Wait()
		code := 0
		if waitErr != nil {
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				code = exitErr.ExitCode()
			} else {
				code = -1
			}
		}
		b.results <- unixEOFGraceStopResult{
			runtimeType:  b.runtimeType,
			observedFast: fast,
			exitCode:     code,
			err:          waitErr,
		}
		outcome <- native.Outcome{Status: "failed", Error: "canceled"}
	}()
	return &native.Run{Events: events, Outcome: outcome}, nil
}

func TestUpdateInterruptAcquiresFastShutdownBeforeCancelBatchUnix(t *testing.T) {
	const (
		piCount  = 8
		acpCount = 8
		total    = piCount + acpCount
	)
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	workDir := t.TempDir()
	piAgentDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(piAgentDir, "models.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}

	readyCh := make(chan error, total)
	resultsCh := make(chan unixEOFGraceStopResult, total)
	stream := &updateDrainLiveStream{
		commands: make(chan protocol.Command, total+4),
		prepared: make(chan map[string]any, total+4),
	}
	d, err := daemon.New(daemon.Options{
		ComputerID:        "computer-unix-batch-fast-shutdown",
		ControlPlane:      mainTestControlPlane{stream: stream},
		IdentityStore:     mainTestIdentityStore{value: device},
		EnabledRuntimes:   []string{"pi", "antigravity"},
		Runtimes:          []string{"pi", "antigravity"},
		RuntimeHomeRoot:   t.TempDir(),
		LocalModels:       updateDrainWarmupLibrary{},
		OperationResolver: batchPrepareResolver{workDir: workDir, piAgentDir: piAgentDir},
		Ledger:            daemon.NewMemoryLedger(),
		Registrations:     registration.NewMemoryStore(),
		Assignments:       assignment.NewMemoryStore(),
		SampleHostMemory:  mainTestNormalHostMemory,
		Executor: provider.Executor{
			RuntimeHomeRoot: t.TempDir(),
			NewBackend: func(kind string, _ native.Profile) (native.Runtime, error) {
				return unixEOFGraceBatchBackend{
					exe:         exe,
					runtimeType: kind,
					ready:       readyCh,
					results:     resultsCh,
				}, nil
			},
		},
	})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}

	runCtx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.Run(runCtx)
	}()
	t.Cleanup(func() {
		cancelRun()
		d.Drain()
		d.WaitForOperations()
		<-runDone
	})

	stream.commands <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1}
	awaitCondition(t, "daemon connected", 3*time.Second, func() bool {
		return d.GatewayState() == "connected"
	})

	ctrl := newUpdateDrainTestController(t, d, cancelRun)
	dir := shortTempSocketDir(t)
	socketPath := filepath.Join(dir, "desktop-bridge.sock")
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     socketPath,
		StatusInterval: 20 * time.Millisecond,
		OrphanTimeout:  time.Minute,
	})
	wireDesktopBridgeHandlers(bridge, nil, d, ctrl)

	bridgeCtx, bridgeCancel := context.WithCancel(t.Context())
	defer bridgeCancel()
	if err := bridge.Start(bridgeCtx, &fakeStatusSource{state: "connected"}, ctrl.ShutdownWithReason); err != nil {
		t.Fatalf("bridge.Start: %v", err)
	}
	t.Cleanup(func() { _ = bridge.Close() })

	client := dialBridgeClient(t, socketPath)
	_ = client.nextStatus(t, 2*time.Second)

	for i := range total {
		rt := "pi"
		if i >= piCount {
			rt = "antigravity"
		}
		prepID := "prep-unix-batch-" + rt + "-" + strconv.Itoa(i)
		contextKey, _ := json.Marshal([]string{"meta", "agent-1", "room", "room-unix-batch-" + strconv.Itoa(i)})
		payload, _ := json.Marshal(map[string]any{
			"prepare_id": prepID,
			"runtime":    map[string]any{"type": rt},
			"session":    map[string]any{"provider": rt, "sessionId": "sess-" + prepID},
		})
		stream.commands <- protocol.Command{
			Type:                protocol.CommandProviderPrepare,
			ProtocolVersion:     protocol.Version,
			CommandID:           "cmd-" + prepID,
			RunnerID:            "computer-unix-batch-fast-shutdown",
			TenantID:            "tenant-1",
			AgentID:             "agent-1",
			RuntimeType:         rt,
			ExecutionContextKey: string(contextKey),
			ConnectionEpoch:     1,
			Payload:             payload,
		}
	}

	for i := range total {
		select {
		case readyErr := <-readyCh:
			if readyErr != nil {
				t.Fatalf("helper %d failed to start: %v", i, readyErr)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("only %d/%d unix batch prepares became ready", i, total)
		}
	}

	// Send interrupt_for_update without any artificial scheduling barrier.
	client.send(t, `{"type":"interrupt_for_update","reason":"update_install"}`)

	var piFast, acpFast int
	for i := range total {
		select {
		case res := <-resultsCh:
			if !res.observedFast || res.exitCode != 42 {
				t.Fatalf("prepare %d (%s): observedFast=%t exitCode=%d err=%v, want true and exit 42",
					i, res.runtimeType, res.observedFast, res.exitCode, res.err)
			}
			switch res.runtimeType {
			case "pi":
				piFast++
			case "antigravity":
				acpFast++
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("only %d/%d unix batch prepares completed teardown", i, total)
		}
	}
	if piFast != piCount || acpFast != acpCount {
		t.Fatalf("fast SIGTERM exits: pi=%d/%d acp=%d/%d", piFast, piCount, acpFast, acpCount)
	}
}
