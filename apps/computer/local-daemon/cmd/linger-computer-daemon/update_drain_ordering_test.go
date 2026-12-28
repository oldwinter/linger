package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func newUpdateDrainTestDaemon(t *testing.T) *daemon.Daemon {
	t.Helper()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatalf("transport.GenerateIdentity: %v", err)
	}
	d, err := daemon.New(daemon.Options{
		ComputerID:        "computer-update-drain-test",
		ControlPlane:      mainTestControlPlane{},
		IdentityStore:     mainTestIdentityStore{value: device},
		OperationResolver: mainTestEchoResolver{dir: t.TempDir()},
		Ledger:            daemon.NewMemoryLedger(),
		Registrations:     registration.NewMemoryStore(),
		Assignments:       assignment.NewMemoryStore(),
		SampleHostMemory:  mainTestNormalHostMemory,
	})
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}
	t.Cleanup(func() {
		d.Drain()
		d.WaitForOperations()
	})
	return d
}

func newUpdateDrainTestController(t *testing.T, d *daemon.Daemon, cancel context.CancelFunc) *controlController {
	t.Helper()
	native.SetFastShutdown(false)
	ctrl := &controlController{
		daemon: d,
		cancel: cancel,
	}
	t.Cleanup(func() {
		ctrl.releaseFastShutdown()
		native.SetFastShutdown(false)
	})
	return ctrl
}

func startPipeBridgeClient(t *testing.T, bridge *desktopBridge) (clientConn net.Conn, done <-chan struct{}) {
	t.Helper()
	serverConn, peerConn := net.Pipe()
	client := &desktopBridgeClient{
		id:   1,
		conn: serverConn,
	}
	bridge.mu.Lock()
	bridge.active = client
	bridge.mu.Unlock()

	ctx, cancel := context.WithCancel(t.Context())
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		scanner := bufio.NewScanner(serverConn)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		bridge.serveClient(ctx, client, scanner, nil)
	}()
	t.Cleanup(func() {
		cancel()
		_ = peerConn.Close()
		_ = serverConn.Close()
		select {
		case <-finished:
		case <-time.After(2 * time.Second):
		}
	})
	return peerConn, finished
}

func writeJSONLine(t *testing.T, w io.Writer, payload map[string]any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	if _, err := w.Write(append(raw, '\n')); err != nil {
		t.Fatalf("write line: %v", err)
	}
}

func awaitCondition(t *testing.T, desc string, timeout time.Duration, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestUpdateDrainTransportOrderingAcrossBridgeAndStdio(t *testing.T) {
	t.Run("desktop_bridge zero active tasks interrupt_for_update followed immediately by drain_exit", func(t *testing.T) {
		d := newUpdateDrainTestDaemon(t)
		ctrl := newUpdateDrainTestController(t, d, nil)

		waitEntered := make(chan struct{}, 1)
		releaseWait := make(chan struct{})
		waitReturned := make(chan struct{})
		var waitCtxCanceled atomic.Bool
		ctrl.updateInterruptWaitHook = func(ctx context.Context, _ uint64) {
			waitEntered <- struct{}{}
			<-releaseWait
			waitCtxCanceled.Store(ctx.Err() != nil)
			close(waitReturned)
		}

		bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-test"})
		wireDesktopBridgeHandlers(bridge, nil, d, ctrl)
		peerConn, _ := startPipeBridgeClient(t, bridge)

		// Send interrupt_for_update, wait for the async wait goroutine to pause,
		// then send drain_exit and release the late goroutine only after drain_exit finishes.
		writeJSONLine(t, peerConn, map[string]any{"type": "interrupt_for_update", "reason": "update_install"})
		select {
		case <-waitEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("async interrupt wait goroutine did not start")
		}
		if !d.IsDraining() || !native.FastShutdownActive() {
			t.Fatalf("after interrupt_for_update: draining=%t fastShutdown=%t, want true/true", d.IsDraining(), native.FastShutdownActive())
		}
		writeJSONLine(t, peerConn, map[string]any{"type": "drain_exit"})
		awaitCondition(t, "drain_exit to clear draining and fastShutdown", 2*time.Second, func() bool {
			return !d.IsDraining() && !native.FastShutdownActive()
		})

		close(releaseWait)
		select {
		case <-waitReturned:
		case <-time.After(2 * time.Second):
			t.Fatal("async interrupt wait goroutine did not finish")
		}

		if !waitCtxCanceled.Load() {
			t.Fatal("expected drain_exit to cancel in-flight interrupt wait context")
		}
		if d.IsDraining() {
			t.Fatal("late async interrupt_for_update clobbered drain_exit: draining=true")
		}
		if native.FastShutdownActive() {
			t.Fatal("late async interrupt_for_update left FastShutdownActive=true after drain_exit")
		}
	})

	t.Run("desktop stdio zero active tasks interrupt_for_update followed immediately by drain_exit", func(t *testing.T) {
		d := newUpdateDrainTestDaemon(t)
		ctrl := newUpdateDrainTestController(t, d, nil)

		waitEntered := make(chan struct{}, 1)
		releaseWait := make(chan struct{})
		waitReturned := make(chan struct{})
		var waitCtxCanceled atomic.Bool
		ctrl.updateInterruptWaitHook = func(ctx context.Context, _ uint64) {
			waitEntered <- struct{}{}
			<-releaseWait
			waitCtxCanceled.Store(ctx.Err() != nil)
			close(waitReturned)
		}

		stdinR, stdinW := io.Pipe()
		channel := newDesktopChannel(io.Discard)
		wireDesktopBridgeHandlers(nil, channel, d, ctrl)
		readDone := make(chan struct{})
		go func() {
			defer close(readDone)
			channel.readWithShutdown(stdinR, func(string) {})
		}()
		t.Cleanup(func() {
			_ = stdinW.Close()
			<-readDone
		})

		if _, err := stdinW.Write([]byte(`{"type":"interrupt_for_update","reason":"update_install"}` + "\n")); err != nil {
			t.Fatalf("stdin write interrupt_for_update: %v", err)
		}
		select {
		case <-waitEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("stdio async interrupt wait goroutine did not start")
		}
		if !d.IsDraining() || !native.FastShutdownActive() {
			t.Fatalf("after stdio interrupt_for_update: draining=%t fastShutdown=%t, want true/true", d.IsDraining(), native.FastShutdownActive())
		}
		if _, err := stdinW.Write([]byte(`{"type":"drain_exit"}` + "\n")); err != nil {
			t.Fatalf("stdin write drain_exit: %v", err)
		}
		awaitCondition(t, "stdio drain_exit to clear draining and fastShutdown", 2*time.Second, func() bool {
			return !d.IsDraining() && !native.FastShutdownActive()
		})

		close(releaseWait)
		select {
		case <-waitReturned:
		case <-time.After(2 * time.Second):
			t.Fatal("stdio async interrupt wait goroutine did not finish")
		}

		if !waitCtxCanceled.Load() {
			t.Fatal("expected stdio drain_exit to cancel in-flight interrupt wait context")
		}
		if d.IsDraining() {
			t.Fatal("late async interrupt_for_update clobbered stdio drain_exit: draining=true")
		}
		if native.FastShutdownActive() {
			t.Fatal("late async interrupt_for_update left FastShutdownActive=true on stdio")
		}
	})

	t.Run("repeated interrupt_for_update and drain_exit cycles remain idempotent", func(t *testing.T) {
		d := newUpdateDrainTestDaemon(t)
		ctrl := newUpdateDrainTestController(t, d, nil)

		releaseAll := make(chan struct{})
		var enteredCount atomic.Int32
		var finishedCount atomic.Int32
		ctrl.updateInterruptWaitHook = func(_ context.Context, _ uint64) {
			enteredCount.Add(1)
			<-releaseAll
			finishedCount.Add(1)
		}

		channel := newDesktopChannel(io.Discard)
		wireDesktopBridgeHandlers(nil, channel, d, ctrl)

		// Cycle 1: duplicate interrupts followed by duplicate drain_exit.
		channel.receive(desktopLine{Type: "drain_enter", Reason: "update_install"})
		if native.FastShutdownActive() {
			t.Fatal("soft drain_enter must not enable fastShutdown")
		}
		channel.receive(desktopLine{Type: "interrupt_for_update", Reason: "update_install"})
		if !d.IsDraining() || !native.FastShutdownActive() {
			t.Fatalf("after first interrupt: draining=%t fastShutdown=%t, want true/true", d.IsDraining(), native.FastShutdownActive())
		}
		channel.receive(desktopLine{Type: "interrupt_for_update", Reason: "update_install"})
		channel.receive(desktopLine{Type: "drain_exit"})
		channel.receive(desktopLine{Type: "drain_exit"})
		if d.IsDraining() || native.FastShutdownActive() {
			t.Fatalf("after cycle 1 drain_exit: draining=%t fastShutdown=%t, want false/false", d.IsDraining(), native.FastShutdownActive())
		}

		// Cycle 2: another interrupt + SetDraining(false) rollback.
		channel.receive(desktopLine{Type: "interrupt_for_update", Reason: "update_install"})
		if !d.IsDraining() || !native.FastShutdownActive() {
			t.Fatalf("after cycle 2 interrupt: draining=%t fastShutdown=%t, want true/true", d.IsDraining(), native.FastShutdownActive())
		}
		res, err := ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false})
		if err != nil {
			t.Fatalf("SetDraining(false): %v", err)
		}
		if res["draining"] != false || d.IsDraining() || native.FastShutdownActive() {
			t.Fatalf("after SetDraining(false): res=%+v draining=%t fastShutdown=%t", res, d.IsDraining(), native.FastShutdownActive())
		}

		// Release all delayed wait goroutines from both cycles.
		awaitCondition(t, "all 3 wait goroutines to enter hook", 2*time.Second, func() bool {
			return enteredCount.Load() == 3
		})
		close(releaseAll)
		awaitCondition(t, "all 3 wait goroutines to finish", 2*time.Second, func() bool {
			return finishedCount.Load() == 3
		})

		if d.IsDraining() || native.FastShutdownActive() {
			t.Fatalf("after delayed goroutines finished: draining=%t fastShutdown=%t, want false/false", d.IsDraining(), native.FastShutdownActive())
		}
	})

	t.Run("same-process completion via detach and abrupt bridge disconnect release drain and fastShutdown", func(t *testing.T) {
		for _, mode := range []string{"detach", "disconnect"} {
			t.Run(mode, func(t *testing.T) {
				d := newUpdateDrainTestDaemon(t)
				ctrl := newUpdateDrainTestController(t, d, nil)

				bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-test"})
				wireDesktopBridgeHandlers(bridge, nil, d, ctrl)
				peerConn, finished := startPipeBridgeClient(t, bridge)

				writeJSONLine(t, peerConn, map[string]any{"type": "drain_enter", "reason": "update_install"})
				writeJSONLine(t, peerConn, map[string]any{"type": "interrupt_for_update", "reason": "update_install"})
				awaitCondition(t, "interrupt to engage draining and fastShutdown", 2*time.Second, func() bool {
					return d.IsDraining() && native.FastShutdownActive()
				})

				if mode == "detach" {
					writeJSONLine(t, peerConn, map[string]any{"type": "detach"})
				} else {
					_ = peerConn.Close()
				}
				select {
				case <-finished:
				case <-time.After(2 * time.Second):
					t.Fatalf("serveClient did not exit after %s", mode)
				}

				if d.IsDraining() {
					t.Fatalf("after %s: draining=true, want false", mode)
				}
				if native.FastShutdownActive() {
					t.Fatalf("after %s: FastShutdownActive=true, want false", mode)
				}
			})
		}
	})

	t.Run("real terminal shutdown concurrent with drain_exit and SetDraining never revives daemon or clears fastShutdown", func(t *testing.T) {
		d := newUpdateDrainTestDaemon(t)
		_, cancel := context.WithCancel(t.Context())
		defer cancel()
		ctrl := newUpdateDrainTestController(t, d, cancel)

		bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-test"})
		wireDesktopBridgeHandlers(bridge, nil, d, ctrl)
		peerConn, finished := startPipeBridgeClient(t, bridge)

		writeJSONLine(t, peerConn, map[string]any{"type": "interrupt_for_update", "reason": "update_install"})
		awaitCondition(t, "interrupt to engage draining and fastShutdown", 2*time.Second, func() bool {
			return d.IsDraining() && native.FastShutdownActive()
		})

		// Run real terminal ShutdownWithReason concurrently with drain_exit, SetDraining(false), and disconnect.
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			ctrl.ShutdownWithReason(daemon.DesktopQuitStopTasksReason)
		}()
		go func() {
			defer wg.Done()
			for range 10 {
				_ = ctrl.EndUpdateDrain()
				_, _ = ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false})
			}
		}()
		go func() {
			defer wg.Done()
			_ = peerConn.Close()
			<-finished
		}()
		wg.Wait()

		if ctrl.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned true after terminal ShutdownWithReason")
		}
		if _, err := ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false}); err != nil {
			t.Fatalf("SetDraining(false): %v", err)
		}
		if !d.IsDraining() {
			t.Fatal("terminal shutdown daemon was revived to draining=false")
		}
		if !native.FastShutdownActive() {
			t.Fatal("terminal fastShutdown was prematurely cleared by concurrent update drain exit")
		}
	})

	t.Run("concurrent bridge disconnect and interrupt_for_update never wedge draining or fastShutdown", func(t *testing.T) {
		for range 20 {
			d := newUpdateDrainTestDaemon(t)
			ctrl := newUpdateDrainTestController(t, d, nil)
			bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-race"})
			wireDesktopBridgeHandlers(bridge, nil, d, ctrl)

			serverConn, peerConn := net.Pipe()
			client := &desktopBridgeClient{id: 1, conn: serverConn}
			bridge.mu.Lock()
			bridge.active = client
			bridge.mu.Unlock()

			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				bridge.handleInterruptForUpdate(client, "update_install")
			}()
			go func() {
				defer wg.Done()
				bridge.dropClient(client)
			}()
			wg.Wait()
			_ = serverConn.Close()
			_ = peerConn.Close()

			if d.IsDraining() {
				t.Fatal("concurrent interrupt_for_update + dropClient left daemon draining=true")
			}
			if native.FastShutdownActive() {
				t.Fatal("concurrent interrupt_for_update + dropClient left FastShutdownActive=true")
			}
		}
	})
}

type updateDrainWarmupLibrary struct{}

func (updateDrainWarmupLibrary) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (updateDrainWarmupLibrary) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{}
}
func (updateDrainWarmupLibrary) EnsureLoaded(context.Context, string) error   { return nil }
func (updateDrainWarmupLibrary) WillLoad(string) bool                         { return false }
func (updateDrainWarmupLibrary) IsStandbyModel(string) bool                   { return false }
func (updateDrainWarmupLibrary) IsLoadedHealthy(context.Context, string) bool { return true }
func (updateDrainWarmupLibrary) AcquireUse(string) func()                     { return func() {} }
func (updateDrainWarmupLibrary) ResolvePiModel(string) localmodels.PiModelBinding {
	b := localmodels.PiModelBinding{
		RoomWarmup:   true,
		LoadedWindow: 65536,
	}
	b.Engine = "polystrata"
	return b
}

type updateDrainWarmupResolver struct {
	workDir    string
	piAgentDir string
}

func (r updateDrainWarmupResolver) Resolve(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{
		OperationKind:           "run.start",
		Provider:                "pi",
		ExecutablePath:          "pi",
		WorkingDirectory:        r.workDir,
		Model:                   "localmodels/qwen3-32b",
		LocalEngine:             "polystrata",
		ThinkingLevel:           "low",
		SystemPrompt:            "Cold room prompt for " + cmd.ExecutionContextKey,
		CreateProviderSessionID: "sess-" + cmd.CommandID,
		Environment:             map[string]string{"PI_CODING_AGENT_DIR": r.piAgentDir},
		TenantID:                "tenant-1",
		OwnerActorID:            "owner-1",
		AgentID:                 cmd.AgentID,
		ScopeID:                 "scope-1",
		ContextWindow:           65536,
	}, nil
}

type updateDrainPrepareBackend struct{}

func (updateDrainPrepareBackend) Start(context.Context, string, native.RunSpec) (*native.Run, error) {
	events := make(chan native.Event)
	outcome := make(chan native.Outcome, 1)
	close(events)
	outcome <- native.Outcome{Status: "completed", Parked: true}
	close(outcome)
	return &native.Run{Events: events, Outcome: outcome}, nil
}

type updateDrainLiveStream struct {
	commands chan protocol.Command
	prepared chan map[string]any
}

func (s *updateDrainLiveStream) Send(_ context.Context, event protocol.Event) error {
	if event.Type == protocol.EventProviderPrepared {
		var payload map[string]any
		if json.Unmarshal(event.Payload, &payload) == nil {
			s.prepared <- payload
		}
	}
	return nil
}

func (s *updateDrainLiveStream) Receive(ctx context.Context) (protocol.Command, error) {
	select {
	case cmd := <-s.commands:
		return cmd, nil
	case <-ctx.Done():
		return protocol.Command{}, ctx.Err()
	}
}

func (s *updateDrainLiveStream) Close() error { return nil }

func TestUpdateDrainRecoveryEndToEndRestoresWarmupAndNegativeProbeCache(t *testing.T) {
	for _, recoveryMode := range []string{"drain_exit", "detach", "disconnect", "set_draining_false"} {
		t.Run(recoveryMode, func(t *testing.T) {
			workDir := t.TempDir()
			piAgentDir := t.TempDir()
			if err := os.WriteFile(filepath.Join(piAgentDir, "models.json"), []byte(`{}`), 0o600); err != nil {
				t.Fatal(err)
			}
			device, err := transport.GenerateIdentity()
			if err != nil {
				t.Fatal(err)
			}

			var (
				warmupCalls atomic.Int32
				probeCalls  atomic.Int32
				returnNeg   atomic.Bool
			)
			warmupDone := make(chan struct{}, 8)
			stream := &updateDrainLiveStream{
				commands: make(chan protocol.Command, 16),
				prepared: make(chan map[string]any, 16),
			}
			req := native.PiWarmupRequest{
				ExtraBody: map[string]map[string]any{
					"fixture_pin": {"require_transactional": true},
				},
			}
			d, err := daemon.New(daemon.Options{
				ComputerID:        "computer-e2e-warmup-" + recoveryMode,
				ControlPlane:      mainTestControlPlane{stream: stream},
				IdentityStore:     mainTestIdentityStore{value: device},
				EnabledRuntimes:   []string{"pi"},
				Runtimes:          []string{"pi"},
				RuntimeHomeRoot:   t.TempDir(),
				LocalModels:       updateDrainWarmupLibrary{},
				OperationResolver: updateDrainWarmupResolver{workDir: workDir, piAgentDir: piAgentDir},
				Ledger:            daemon.NewMemoryLedger(),
				Registrations:     registration.NewMemoryStore(),
				Assignments:       assignment.NewMemoryStore(),
				SampleHostMemory:  mainTestNormalHostMemory,
				Executor: provider.Executor{
					RuntimeHomeRoot: t.TempDir(),
					NewBackend: func(string, native.Profile) (native.Runtime, error) {
						return updateDrainPrepareBackend{}, nil
					},
				},
				ProbeRoomWarmupCapabilities: func(context.Context, string) localmodels.RoomWarmupPlan {
					probeCalls.Add(1)
					if returnNeg.Load() {
						return localmodels.RoomWarmupPlan{Probed: true, Reason: "ephemeral_warmup_unsupported"}
					}
					copied := req
					return localmodels.RoomWarmupPlan{Probed: true, Request: &copied}
				},
				WarmupRoomPrefix: func(context.Context, daemon.RoomPrefixWarmupRequest) (int, error) {
					warmupCalls.Add(1)
					warmupDone <- struct{}{}
					return 512, nil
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
			awaitCondition(t, "daemon connected", 2*time.Second, func() bool {
				return d.GatewayState() == "connected"
			})

			ctrl := newUpdateDrainTestController(t, d, cancelRun)
			bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-e2e"})
			wireDesktopBridgeHandlers(bridge, nil, d, ctrl)
			peerConn, finished := startPipeBridgeClient(t, bridge)

			writeJSONLine(t, peerConn, map[string]any{"type": "drain_enter", "reason": "update_install"})
			writeJSONLine(t, peerConn, map[string]any{"type": "interrupt_for_update", "reason": "update_install"})
			awaitCondition(t, "interrupt to engage draining and fastShutdown", 2*time.Second, func() bool {
				return d.IsDraining() && native.FastShutdownActive()
			})

			switch recoveryMode {
			case "drain_exit":
				writeJSONLine(t, peerConn, map[string]any{"type": "drain_exit"})
			case "detach":
				writeJSONLine(t, peerConn, map[string]any{"type": "detach"})
				<-finished
			case "disconnect":
				_ = peerConn.Close()
				<-finished
			case "set_draining_false":
				if _, err := ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false}); err != nil {
					t.Fatalf("SetDraining(false): %v", err)
				}
			}

			awaitCondition(t, "recovery to clear draining and fastShutdown", 2*time.Second, func() bool {
				return !d.IsDraining() && !native.FastShutdownActive()
			})

			sendComposePrepare := func(prepareID, roomID string) {
				t.Helper()
				contextKey, _ := json.Marshal([]string{"meta", "agent-1", "room", roomID})
				payload, _ := json.Marshal(map[string]any{
					"prepare_id":  prepareID,
					"runtime":     map[string]any{"type": "pi", "model": "localmodels/qwen3-32b"},
					"session":     map[string]any{"provider": "pi", "sessionId": "sess-" + prepareID},
					"warm_prefix": true,
				})
				stream.commands <- protocol.Command{
					Type:                protocol.CommandProviderPrepare,
					ProtocolVersion:     protocol.Version,
					CommandID:           "cmd-" + prepareID,
					RunnerID:            "computer-e2e-warmup-" + recoveryMode,
					TenantID:            "tenant-1",
					AgentID:             "agent-1",
					RuntimeType:         "pi",
					ExecutionContextKey: string(contextKey),
					ConnectionEpoch:     1,
					Payload:             payload,
				}
				select {
				case receipt := <-stream.prepared:
					if receipt["outcome"] != "ready" && receipt["outcome"] != "already_ready" {
						t.Fatalf("prepare %s outcome = %v, want ready", prepareID, receipt["outcome"])
					}
				case <-time.After(3 * time.Second):
					t.Fatalf("timed out waiting for provider.prepared %s", prepareID)
				}
			}

			// Verify 2/2 cold rooms warm up after recovery.
			for i, roomID := range []string{"room-e2e-1", "room-e2e-2"} {
				sendComposePrepare("prep-e2e-"+string(rune('a'+i)), roomID)
				select {
				case <-warmupDone:
				case <-time.After(3 * time.Second):
					t.Fatalf("%s: cold room %s did not warm up", recoveryMode, roomID)
				}
			}
			if got := warmupCalls.Load(); got != 2 {
				t.Fatalf("%s: warmup calls = %d/2, want 2/2", recoveryMode, got)
			}

			// Verify negative capability probe caches after recovery (probed once across 2 cold rooms).
			probeCalls.Store(0)
			returnNeg.Store(true)
			sendComposePrepare("prep-neg-1", "room-neg-1")
			awaitCondition(t, "first negative capability probe", 3*time.Second, func() bool {
				return probeCalls.Load() == 1
			})
			sendComposePrepare("prep-neg-2", "room-neg-2")
			// Wait past the default 300ms room warmup debounce so the second room reaches probeRoomWarmupCapabilities.
			time.Sleep(500 * time.Millisecond)
			if got := probeCalls.Load(); got != 1 {
				t.Fatalf("%s: negative capability probes across 2 cold rooms = %d, want 1 (cached)", recoveryMode, got)
			}
		})
	}
}

type batchPrepareResolver struct {
	workDir    string
	piAgentDir string
}

func (r batchPrepareResolver) Resolve(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	spec := provider.OperationSpec{
		OperationKind:    "run.start",
		Provider:         cmd.RuntimeType,
		ExecutablePath:   cmd.RuntimeType,
		WorkingDirectory: r.workDir,
		TenantID:         "tenant-1",
		OwnerActorID:     "owner-1",
		AgentID:          cmd.AgentID,
		ScopeID:          "scope-1",
	}
	if cmd.RuntimeType == "pi" {
		spec.Model = "localmodels/qwen3-32b"
		spec.LocalEngine = "polystrata"
		spec.ThinkingLevel = "low"
		spec.SystemPrompt = "Cold room prompt for " + cmd.ExecutionContextKey
		spec.CreateProviderSessionID = "sess-" + cmd.CommandID
		spec.Environment = map[string]string{"PI_CODING_AGENT_DIR": r.piAgentDir}
		spec.ContextWindow = 65536
	}
	return spec, nil
}

type fastShutdownObserveBackend struct {
	runtimeType string
	ready       chan<- struct{}
	results     chan<- fastShutdownStopObservation
}

type fastShutdownStopObservation struct {
	runtimeType  string
	observedFast bool
}

func (b fastShutdownObserveBackend) Start(ctx context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
	events := make(chan native.Event)
	outcome := make(chan native.Outcome, 1)
	go func() {
		defer close(events)
		defer close(outcome)
		b.ready <- struct{}{}
		<-ctx.Done()
		b.results <- fastShutdownStopObservation{
			runtimeType:  b.runtimeType,
			observedFast: native.FastShutdownActive(),
		}
		outcome <- native.Outcome{Status: "failed", Error: "canceled"}
	}()
	return &native.Run{Events: events, Outcome: outcome}, nil
}

func TestUpdateInterruptAcquiresFastShutdownBeforeCancelBatch(t *testing.T) {
	t.Run("batch of 16 Pi and ACP prepares all observe fastShutdown=true on interrupt_for_update", func(t *testing.T) {
		const (
			piCount  = 8
			acpCount = 8
			total    = piCount + acpCount
		)
		workDir := t.TempDir()
		piAgentDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(piAgentDir, "models.json"), []byte(`{}`), 0o600); err != nil {
			t.Fatal(err)
		}
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}

		readyCh := make(chan struct{}, total)
		resultsCh := make(chan fastShutdownStopObservation, total)
		stream := &updateDrainLiveStream{
			commands: make(chan protocol.Command, total+4),
			prepared: make(chan map[string]any, total+4),
		}
		d, err := daemon.New(daemon.Options{
			ComputerID:        "computer-batch-fast-shutdown",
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
					return fastShutdownObserveBackend{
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
		bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-batch-fast-shutdown"})
		wireDesktopBridgeHandlers(bridge, nil, d, ctrl)
		peerConn, _ := startPipeBridgeClient(t, bridge)

		for i := range total {
			rt := "pi"
			if i >= piCount {
				rt = "antigravity"
			}
			prepID := "prep-batch-" + rt + "-" + strconv.Itoa(i)
			contextKey, _ := json.Marshal([]string{"meta", "agent-1", "room", "room-batch-" + strconv.Itoa(i)})
			payload, _ := json.Marshal(map[string]any{
				"prepare_id": prepID,
				"runtime":    map[string]any{"type": rt},
				"session":    map[string]any{"provider": rt, "sessionId": "sess-" + prepID},
			})
			stream.commands <- protocol.Command{
				Type:                protocol.CommandProviderPrepare,
				ProtocolVersion:     protocol.Version,
				CommandID:           "cmd-" + prepID,
				RunnerID:            "computer-batch-fast-shutdown",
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
			case <-readyCh:
			case <-time.After(5 * time.Second):
				t.Fatalf("only %d/%d synthetic prepares started", i, total)
			}
		}

		// Interrupt without any artificial scheduling barrier.
		writeJSONLine(t, peerConn, map[string]any{"type": "interrupt_for_update", "reason": daemon.UpdateInstallShutdownReason})

		var piObserved, acpObserved, missed int
		for i := range total {
			select {
			case obs := <-resultsCh:
				if !obs.observedFast {
					missed++
				}
				switch obs.runtimeType {
				case "pi":
					piObserved++
				case "antigravity":
					acpObserved++
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("only %d/%d synthetic prepares observed cancellation", i, total)
			}
		}
		if piObserved != piCount || acpObserved != acpCount || missed != 0 {
			t.Fatalf("batch fastShutdown observations: pi=%d/%d acp=%d/%d missed=%d, want 0 missed",
				piObserved, piCount, acpObserved, acpCount, missed)
		}
	})

	t.Run("BeginUpdateInterrupt refusal releases newly acquired fastShutdown lease cleanly", func(t *testing.T) {
		d := newUpdateDrainTestDaemon(t)
		ctrl := newUpdateDrainTestController(t, d, nil)

		// Permanently close the daemon directly so BeginUpdateInterrupt refuses
		// while controlController has not yet acquired any fastShutdown lease.
		d.DrainWithReason(daemon.DesktopQuitStopTasksReason)
		if native.FastShutdownActive() {
			t.Fatal("expected FastShutdownActive=false before refused StartUpdateInterrupt")
		}

		wait := ctrl.StartUpdateInterrupt(daemon.UpdateInstallShutdownReason)
		if wait != nil {
			t.Fatal("StartUpdateInterrupt returned non-nil wait after daemon terminal close")
		}
		if native.FastShutdownActive() {
			t.Fatal("refused StartUpdateInterrupt leaked fastShutdown lease (FastShutdownActive=true)")
		}
	})
}

func TestUpdateDrainTerminalShutdownSynchronousFenceAcrossBridgeAndStdio(t *testing.T) {
	modes := []struct {
		name      string
		maxProcs  int
		iters     int
		pipeIters int
	}{
		{name: "single_proc", maxProcs: 1, iters: 25, pipeIters: 10},
		{name: "default_proc", maxProcs: 0, iters: 15, pipeIters: 8},
	}

	for _, mode := range modes {
		t.Run(mode.name, func(t *testing.T) {
			if mode.maxProcs > 0 {
				prev := runtime.GOMAXPROCS(mode.maxProcs)
				t.Cleanup(func() { runtime.GOMAXPROCS(prev) })
			}

			t.Run("desktop_bridge shutdown immediately followed by drain_exit and SetDraining(false)", func(t *testing.T) {
				for iter := range mode.iters {
					d := newUpdateDrainTestDaemon(t)
					ctx, cancel := context.WithCancel(t.Context())
					ctrl := newUpdateDrainTestController(t, d, cancel)

					bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-terminal-fence"})
					wireDesktopBridgeHandlers(bridge, nil, d, ctrl)

					serverConn, peerConn := net.Pipe()
					client := &desktopBridgeClient{id: 1, conn: serverConn}
					bridge.mu.Lock()
					bridge.active = client
					bridge.mu.Unlock()

					bridge.handleInterruptForUpdate(client, daemon.UpdateInstallShutdownReason)
					if !d.IsDraining() || !native.FastShutdownActive() {
						t.Fatalf("iter %d: interrupt did not engage draining/fastShutdown", iter)
					}

					// Trigger terminal shutdown on the calling goroutine, then immediately
					// issue drain_exit and control SetDraining(false) without yielding.
					bridge.receive(client, desktopLine{Type: "shutdown", Reason: daemon.DesktopQuitStopTasksReason})
					if !d.IsDraining() || !d.IsClosing() || !native.FastShutdownActive() {
						t.Fatalf("iter %d after shutdown: draining=%t closing=%t fastShutdown=%t, want true/true/true",
							iter, d.IsDraining(), d.IsClosing(), native.FastShutdownActive())
					}

					bridge.receive(client, desktopLine{Type: "drain_exit"})
					if !d.IsDraining() || !d.IsClosing() || !native.FastShutdownActive() {
						t.Fatalf("iter %d after immediate drain_exit: draining=%t closing=%t fastShutdown=%t, want true/true/true",
							iter, d.IsDraining(), d.IsClosing(), native.FastShutdownActive())
					}

					res, err := ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false})
					if err != nil {
						t.Fatalf("iter %d SetDraining(false): %v", iter, err)
					}
					if res["draining"] != true || !d.IsDraining() || !d.IsClosing() || !native.FastShutdownActive() {
						t.Fatalf("iter %d after SetDraining(false): res=%+v draining=%t closing=%t fastShutdown=%t",
							iter, res, d.IsDraining(), d.IsClosing(), native.FastShutdownActive())
					}
					if ctrl.EndUpdateDrain() {
						t.Fatalf("iter %d: EndUpdateDrain returned true after bridge shutdown", iter)
					}

					awaitCondition(t, "async terminal shutdown wait to cancel context", 2*time.Second, func() bool {
						return ctx.Err() != nil
					})
					_ = serverConn.Close()
					_ = peerConn.Close()
					ctrl.releaseFastShutdown()
					cancel()
				}
			})

			t.Run("desktop_bridge pipelined shutdown plus drain_exit with concurrent SetDraining(false)", func(t *testing.T) {
				for iter := range mode.pipeIters {
					d := newUpdateDrainTestDaemon(t)
					ctx, cancel := context.WithCancel(t.Context())
					ctrl := newUpdateDrainTestController(t, d, cancel)

					bridge := newDesktopBridge(desktopBridgeOptions{SocketPath: "pipe-terminal-pipeline"})
					wireDesktopBridgeHandlers(bridge, nil, d, ctrl)
					peerConn, finished := startPipeBridgeClient(t, bridge)

					writeJSONLine(t, peerConn, map[string]any{"type": "interrupt_for_update", "reason": daemon.UpdateInstallShutdownReason})
					awaitCondition(t, "interrupt to engage draining and fastShutdown", 2*time.Second, func() bool {
						return d.IsDraining() && native.FastShutdownActive()
					})

					stopPoll := make(chan struct{})
					var drainingGlitches, fastGlitches, responseGlitches atomic.Int32
					var pollWG sync.WaitGroup
					pollWG.Add(1)
					go func() {
						defer pollWG.Done()
						for {
							select {
							case <-stopPoll:
								return
							default:
							}
							if !d.IsDraining() {
								drainingGlitches.Add(1)
							}
							if !native.FastShutdownActive() {
								fastGlitches.Add(1)
							}
							if d.IsClosing() {
								res, err := ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false})
								if err != nil || res["draining"] != true {
									responseGlitches.Add(1)
								}
							}
							runtime.Gosched()
						}
					}()

					// Pipeline shutdown and drain_exit in one write so serveClient reads
					// drain_exit immediately after shutdown before any async wait goroutine runs.
					pipelined := `{"type":"shutdown","reason":"desktop_quit_stop_tasks"}` + "\n" + `{"type":"drain_exit"}` + "\n"
					if _, err := peerConn.Write([]byte(pipelined)); err != nil {
						t.Fatalf("iter %d write pipelined shutdown+drain_exit: %v", iter, err)
					}

					awaitCondition(t, "pipelined terminal shutdown context cancel", 2*time.Second, func() bool {
						return ctx.Err() != nil
					})
					res, err := ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false})
					if err != nil || res["draining"] != true {
						responseGlitches.Add(1)
					}
					close(stopPoll)
					pollWG.Wait()
					_ = peerConn.Close()
					<-finished

					if drainingGlitches.Load() != 0 || fastGlitches.Load() != 0 || responseGlitches.Load() != 0 {
						t.Fatalf("iter %d glitches: draining=%d fastShutdown=%d setDrainingResp=%d, want 0/0/0",
							iter, drainingGlitches.Load(), fastGlitches.Load(), responseGlitches.Load())
					}
					if !d.IsDraining() || !d.IsClosing() || !native.FastShutdownActive() {
						t.Fatalf("iter %d final state: draining=%t closing=%t fastShutdown=%t, want true/true/true",
							iter, d.IsDraining(), d.IsClosing(), native.FastShutdownActive())
					}
					ctrl.releaseFastShutdown()
					cancel()
				}
			})

			t.Run("desktopChannel stdio EOF synchronously establishes terminal fence before wait", func(t *testing.T) {
				for iter := range mode.pipeIters {
					d := newUpdateDrainTestDaemon(t)
					ctx, cancel := context.WithCancel(t.Context())
					ctrl := newUpdateDrainTestController(t, d, cancel)

					channel := newDesktopChannel(io.Discard)
					wireDesktopBridgeHandlers(nil, channel, d, ctrl)

					var beforeWaitGlitches atomic.Int32
					origStart := channel.onShutdownStart
					channel.onShutdownStart = func(reason string) func() {
						wait := origStart(reason)
						return func() {
							// Runs immediately after readWithShutdown releases drainTransitionMu
							// and before WaitForTerminalDrain begins.
							if !d.IsDraining() || !d.IsClosing() || !native.FastShutdownActive() {
								beforeWaitGlitches.Add(1)
							}
							channel.handleDrainExit()
							res, err := ctrl.SetDraining(t.Context(), lingercontrol.DrainRequest{Draining: false})
							if err != nil || res["draining"] != true || !d.IsDraining() || !d.IsClosing() || !native.FastShutdownActive() {
								beforeWaitGlitches.Add(1)
							}
							wait()
						}
					}

					channel.receive(desktopLine{Type: "interrupt_for_update", Reason: daemon.UpdateInstallShutdownReason})
					if !d.IsDraining() || !native.FastShutdownActive() {
						t.Fatalf("iter %d: stdio interrupt did not engage draining/fastShutdown", iter)
					}
					channel.receive(desktopLine{Type: "shutdown", Reason: daemon.DesktopQuitStopTasksReason})
					channel.readWithShutdown(strings.NewReader(""), ctrl.ShutdownWithReason)

					if beforeWaitGlitches.Load() != 0 {
						t.Fatalf("iter %d: stdio terminal fence saw %d glitches before wait", iter, beforeWaitGlitches.Load())
					}
					if ctx.Err() == nil || !d.IsDraining() || !d.IsClosing() || !native.FastShutdownActive() {
						t.Fatalf("iter %d stdio final state: ctxCanceled=%t draining=%t closing=%t fastShutdown=%t",
							iter, ctx.Err() != nil, d.IsDraining(), d.IsClosing(), native.FastShutdownActive())
					}
					ctrl.releaseFastShutdown()
					cancel()
				}
			})
		})
	}
}
