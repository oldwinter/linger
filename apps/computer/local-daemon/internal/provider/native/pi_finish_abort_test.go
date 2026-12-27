package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const (
	piAbortFakeEnv                      = "NATIVE_PI_ABORT_FAKE"
	piAbortFakeUpstreamEnv              = "PI_ABORT_FAKE_UPSTREAM_URL"
	piAbortFakePIDFileEnv               = "PI_ABORT_FAKE_PID_FILE"
	piAbortFakeSigtermFileEnv           = "PI_ABORT_FAKE_SIGTERM_FILE"
	piAbortFakeEOFFileEnv               = "PI_ABORT_FAKE_EOF_FILE"
	piAbortFakeHookEnteredFileEnv       = "PI_ABORT_FAKE_HOOK_ENTERED_FILE"
	piAbortFakeGroupDelayMsEnv          = "PI_ABORT_FAKE_GROUP_DELAY_MS"
	piAbortFakeAckDelayMsEnv            = "PI_ABORT_FAKE_ACK_DELAY_MS"
	piAbortFakeClearQueueDelayMsEnv     = "PI_ABORT_FAKE_CLEAR_QUEUE_DELAY_MS"
	piAbortFakeClearQueueEnteredFileEnv = "PI_ABORT_FAKE_CLEAR_QUEUE_ENTERED_FILE"
	piAbortFakeClearQueueCancelFileEnv  = "PI_ABORT_FAKE_CLEAR_QUEUE_CANCEL_FILE"
	piAbortFakeParkProbeDelayMsEnv      = "PI_ABORT_FAKE_PARK_PROBE_DELAY_MS"
	piAbortFakeParkProbeEnteredFileEnv  = "PI_ABORT_FAKE_PARK_PROBE_ENTERED_FILE"
	piAbortFakeGrandchildPIDEnv         = "PI_ABORT_FAKE_GRANDCHILD_PID_FILE"
	piAbortFakeGrandchildDoneEnv        = "PI_ABORT_FAKE_GRANDCHILD_DONE_FILE"
)

func init() {
	if mode := os.Getenv(piAbortFakeEnv); mode != "" {
		os.Exit(piAbortFakeMain(mode, os.Args[1:]))
	}
	// Under -race, Linux /proc lineage scans inside process.Signal and
	// process.WaitEmpty run slower under TSan instrumentation, and third-party
	// test fakes without GORACE=atexit_sleep_ms=0 incur TSan's 1s exit sleep;
	// widen the urgent kill confirmation window and plain-cancel abort step
	// budget so -race runs confirm exits without changing non-race behavior.
	if piAbortLatencyBudget() > time.Second {
		piAbortKillWait = 500 * time.Millisecond
		piPlainCancelAbortBudget = piAbortBudget
	}
}

func piAbortFakeMain(mode string, args []string) int {
	if mode == "group-sleeper" {
		if pidFile := os.Getenv(piAbortFakeGrandchildPIDEnv); pidFile != "" {
			_ = os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())), 0o600)
		}
		delayMs, _ := strconv.Atoi(os.Getenv(piAbortFakeGroupDelayMsEnv))
		if delayMs <= 0 {
			delayMs = 3200
		}
		time.Sleep(time.Duration(delayMs) * time.Millisecond)
		if doneFile := os.Getenv(piAbortFakeGrandchildDoneEnv); doneFile != "" {
			_ = os.WriteFile(doneFile, []byte("done"), 0o600)
		}
		return 0
	}
	if pidFile := os.Getenv(piAbortFakePIDFileEnv); pidFile != "" {
		_ = os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())), 0o600)
	}
	if mode == "stalled-ignore-sigterm" {
		signal.Ignore(syscall.SIGTERM)
	}
	var (
		sigtermCh       chan os.Signal
		settleGraceLine []byte
	)
	if mode == "settle-in-grace" {
		sigtermCh = make(chan os.Signal, 1)
		signal.Notify(sigtermCh, syscall.SIGTERM)
	}

	var sessionDir, sessionID, modelSpec string
	for i := 0; i+1 < len(args); i++ {
		switch args[i] {
		case "--session-dir":
			sessionDir = args[i+1]
		case "--session-id":
			sessionID = args[i+1]
		case "--model":
			modelSpec = args[i+1]
		}
	}
	if modelSpec == "" {
		modelSpec = "localmodels-byok/test-model"
	}
	providerName, modelID, ok := strings.Cut(modelSpec, "/")
	if !ok {
		providerName, modelID = "localmodels-byok", modelSpec
	}

	var outMu sync.Mutex
	send := func(v any) {
		encoded, _ := json.Marshal(v)
		outMu.Lock()
		defer outMu.Unlock()
		_, _ = os.Stdout.Write(append(encoded, '\n'))
	}
	reply := func(id, command string, data any) {
		send(map[string]any{
			"type":    "response",
			"id":      id,
			"command": command,
			"success": true,
			"data":    data,
		})
	}
	writeSessionHeader := func() {
		if sessionDir == "" || sessionID == "" {
			return
		}
		cwd, _ := os.Getwd()
		header, _ := json.Marshal(map[string]any{"type": "session", "id": sessionID, "cwd": cwd})
		_ = os.WriteFile(filepath.Join(sessionDir, "fixture_"+sessionID+".jsonl"), append(header, '\n'), 0o600)
	}
	emitAssistantEnd := func(text, stopReason, errMsg string) {
		send(map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":         "assistant",
				"provider":     providerName,
				"model":        modelID,
				"stopReason":   stopReason,
				"errorMessage": errMsg,
				"content":      []any{map[string]any{"type": "text", "text": text}},
				"usage": map[string]any{
					"input":       2,
					"output":      3,
					"cacheRead":   0,
					"cacheWrite":  0,
					"totalTokens": 5,
				},
			},
		})
	}

	if mode == "settle-in-grace" || mode == "ack-abort-settle-eof-hold-pipes" || mode == "queued-prompt-clear-queue-hold-pipes" {
		msgFrame, _ := json.Marshal(map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":         "assistant",
				"provider":     providerName,
				"model":        modelID,
				"stopReason":   "stop",
				"errorMessage": "",
				"content":      []any{map[string]any{"type": "text", "text": "settled-in-grace"}},
				"usage": map[string]any{
					"input":       2,
					"output":      3,
					"cacheRead":   0,
					"cacheWrite":  0,
					"totalTokens": 5,
				},
			},
		})
		endFrame, _ := json.Marshal(map[string]any{"type": "agent_end"})
		settledFrame, _ := json.Marshal(map[string]any{"type": "agent_settled", "aborted": false})
		settleGraceLine = append(settleGraceLine, msgFrame...)
		settleGraceLine = append(settleGraceLine, '\n')
		settleGraceLine = append(settleGraceLine, endFrame...)
		settleGraceLine = append(settleGraceLine, '\n')
		settleGraceLine = append(settleGraceLine, settledFrame...)
		settleGraceLine = append(settleGraceLine, '\n')
	}

	upstreamURL := os.Getenv(piAbortFakeUpstreamEnv)

	var (
		streamMu      sync.Mutex
		streamCancel  context.CancelFunc
		streamDone    chan struct{}
		turnCount     int
		getStateCount int
	)

	startUpstreamStream := func(prompt string) {
		streamCtx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		streamMu.Lock()
		streamCancel = cancel
		streamDone = done
		streamMu.Unlock()

		go func() {
			defer close(done)
			defer cancel()

			writeSessionHeader()
			send(map[string]any{"type": "agent_start"})
			statusPayload, _ := json.Marshal(map[string]any{
				"requestMaxTokens": 4096,
				"modelMaxTokens":   8192,
				"contextWindow":    65536,
			})
			send(map[string]any{
				"type":       "extension_ui_request",
				"id":         "status-" + piRandomHex(6),
				"method":     "setStatus",
				"statusKey":  piProviderRequestStatusKey,
				"statusText": string(statusPayload),
			})
			send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})

			req, err := http.NewRequestWithContext(
				streamCtx,
				http.MethodPost,
				upstreamURL,
				strings.NewReader(prompt),
			)
			if err != nil {
				emitAssistantEnd("", "error", err.Error())
				send(map[string]any{"type": "agent_end"})
				send(map[string]any{"type": "agent_settled", "aborted": false})
				return
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				emitAssistantEnd("", "aborted", "aborted")
				send(map[string]any{"type": "agent_end"})
				send(map[string]any{"type": "agent_settled", "aborted": true})
				return
			}
			defer func() { _ = resp.Body.Close() }()

			reader := bufio.NewReader(resp.Body)
			var collected strings.Builder
			for {
				line, readErr := reader.ReadString('\n')
				if trimmed := strings.TrimSpace(line); strings.HasPrefix(trimmed, "data: ") {
					chunk := strings.TrimPrefix(trimmed, "data: ")
					if chunk == "[DONE]" {
						emitAssistantEnd(collected.String(), "stop", "")
						send(map[string]any{"type": "agent_end"})
						send(map[string]any{"type": "agent_settled", "aborted": false})
						return
					}
					collected.WriteString(chunk)
					send(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": chunk,
						},
					})
				}
				if readErr != nil {
					if streamCtx.Err() != nil {
						emitAssistantEnd(collected.String(), "aborted", "")
						send(map[string]any{"type": "agent_end"})
						send(map[string]any{"type": "agent_settled", "aborted": true})
						return
					}
					emitAssistantEnd(collected.String(), "stop", "")
					send(map[string]any{"type": "agent_end"})
					send(map[string]any{"type": "agent_settled", "aborted": false})
					return
				}
			}
		}()
	}

	reader := bufio.NewReader(os.Stdin)
	for {
		line, err := reader.ReadBytes('\n')
		if err == io.EOF {
			if mode == "stalled-ignore-abort" || mode == "stalled-ignore-sigterm" || mode == "model-session-stalled" || mode == "eof-then-sleep-4s" || mode == "settled-eof-then-sleep-4s" {
				// Simulate a child that ignores stdin EOF while holding the upstream socket open.
				select {}
			}
			if mode == "settle-in-grace" {
				// Emit a normal agent_settled immediately upon stdin EOF (inside the
				// 50ms abort exit grace window) in a single write, then take longer
				// than piAbortExitWait+piAbortTermWait before exiting cleanly so any
				// erroneous SIGTERM/SIGKILL is caught reliably even under -race load.
				outMu.Lock()
				_, _ = os.Stdout.Write(settleGraceLine)
				outMu.Unlock()
				timer := time.NewTimer(140 * time.Millisecond)
				defer timer.Stop()
				select {
				case <-sigtermCh:
					if sigFile := os.Getenv(piAbortFakeSigtermFileEnv); sigFile != "" {
						_ = os.WriteFile(sigFile, []byte("sigterm"), 0o600)
					}
					return 143
				case <-timer.C:
					return 0
				}
			}
			if mode == "ack-abort-settle-eof-hold-pipes" || mode == "queued-prompt-clear-queue-hold-pipes" {
				// Settle normally on stdin EOF, then hold both stdout and stderr pipes
				// open for 900ms before exiting cleanly.
				outMu.Lock()
				_, _ = os.Stdout.Write(settleGraceLine)
				_, _ = os.Stderr.WriteString("holding-stderr-pipe\n")
				outMu.Unlock()
				time.Sleep(900 * time.Millisecond)
				return 0
			}
			return 0
		}
		if err != nil {
			return 23
		}
		var cmd struct {
			ID      string `json:"id"`
			Type    string `json:"type"`
			Message string `json:"message"`
		}
		if json.Unmarshal(line, &cmd) != nil {
			continue
		}
		switch cmd.Type {
		case "get_state":
			getStateCount++
			if mode == "park-probe-slow-get-state" && getStateCount >= 2 {
				if enteredFile := os.Getenv(piAbortFakeParkProbeEnteredFileEnv); enteredFile != "" {
					_ = os.WriteFile(enteredFile, []byte("entered"), 0o600)
				}
				delayMs := 900
				if rawDelay, convErr := strconv.Atoi(os.Getenv(piAbortFakeParkProbeDelayMsEnv)); convErr == nil && rawDelay > 0 {
					delayMs = rawDelay
				}
				time.Sleep(time.Duration(delayMs) * time.Millisecond)
			}
			reply(cmd.ID, cmd.Type, map[string]any{
				"sessionId":           sessionID,
				"isStreaming":         false,
				"isCompacting":        false,
				"pendingMessageCount": 0,
				"model": map[string]any{
					"provider":      providerName,
					"id":            modelID,
					"reasoning":     false,
					"contextWindow": 65536,
					"maxTokens":     8192,
				},
			})
		case "clear_queue":
			if mode == "stalled-ignore-abort" || mode == "stalled-ignore-sigterm" || mode == "model-session-stalled" || mode == "settle-in-grace" {
				continue
			}
			if enteredFile := os.Getenv(piAbortFakeClearQueueEnteredFileEnv); enteredFile != "" {
				_ = os.WriteFile(enteredFile, []byte("entered"), 0o600)
			}
			if cancelFile := os.Getenv(piAbortFakeClearQueueCancelFileEnv); cancelFile != "" {
				waitDeadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(waitDeadline) {
					if _, statErr := os.Stat(cancelFile); statErr == nil {
						break
					}
					time.Sleep(time.Millisecond)
				}
			}
			if delayMs, convErr := strconv.Atoi(os.Getenv(piAbortFakeClearQueueDelayMsEnv)); convErr == nil && delayMs > 0 {
				time.Sleep(time.Duration(delayMs) * time.Millisecond)
			}
			reply(cmd.ID, cmd.Type, map[string]any{
				"steering": []string{},
				"followUp": []string{},
			})
		case "abort":
			if mode == "stalled-ignore-abort" || mode == "stalled-ignore-sigterm" || mode == "model-session-stalled" || mode == "settle-in-grace" {
				continue
			}
			if delayMs, convErr := strconv.Atoi(os.Getenv(piAbortFakeAckDelayMsEnv)); convErr == nil && delayMs > 0 {
				time.Sleep(time.Duration(delayMs) * time.Millisecond)
			}
			streamMu.Lock()
			cancel := streamCancel
			done := streamDone
			streamMu.Unlock()
			if cancel != nil {
				cancel()
			}
			if done != nil {
				<-done
			}
			reply(cmd.ID, cmd.Type, map[string]any{})
		case "prompt":
			turnCount++
			if mode == "queued-prompt-clear-queue-hold-pipes" {
				reply(cmd.ID, cmd.Type, map[string]any{"disposition": "queued"})
				continue
			}
			reply(cmd.ID, cmd.Type, map[string]any{"disposition": "started"})
			switch mode {
			case "park-probe-slow-get-state":
				writeSessionHeader()
				send(map[string]any{"type": "agent_start"})
				send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				send(map[string]any{
					"type": "message_update",
					"assistantMessageEvent": map[string]any{
						"type":  "text_delta",
						"delta": "parked-turn-reply",
					},
				})
				emitAssistantEnd("parked-turn-reply", "stop", "")
				send(map[string]any{"type": "agent_end"})
				send(map[string]any{"type": "agent_settled", "aborted": false})
			case "settle-in-grace", "ack-abort-settle-eof-hold-pipes", "ack-abort-immediate-exit":
				writeSessionHeader()
				send(map[string]any{"type": "agent_start"})
				send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				send(map[string]any{
					"type": "message_update",
					"assistantMessageEvent": map[string]any{
						"type":  "text_delta",
						"delta": "settled-in-grace",
					},
				})
			case "eof-then-sleep-4s":
				go func() {
					writeSessionHeader()
					send(map[string]any{"type": "agent_start"})
					send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
					send(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": "before-eof",
						},
					})
					outMu.Lock()
					_ = os.Stdout.Close()
					outMu.Unlock()
					if eofFile := os.Getenv(piAbortFakeEOFFileEnv); eofFile != "" {
						_ = os.WriteFile(eofFile, []byte("eof"), 0o600)
					}
					time.Sleep(4 * time.Second)
					os.Exit(2)
				}()
			case "settled-eof-then-sleep-4s":
				go func() {
					writeSessionHeader()
					send(map[string]any{"type": "agent_start"})
					send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
					send(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": "settled-before-hook",
						},
					})
					emitAssistantEnd("settled-before-hook", "stop", "")
					send(map[string]any{"type": "agent_end"})
					send(map[string]any{"type": "agent_settled", "aborted": false})
					if hookFile := os.Getenv(piAbortFakeHookEnteredFileEnv); hookFile != "" {
						deadline := time.Now().Add(5 * time.Second)
						for time.Now().Before(deadline) {
							if _, statErr := os.Stat(hookFile); statErr == nil {
								break
							}
							time.Sleep(2 * time.Millisecond)
						}
					}
					outMu.Lock()
					_ = os.Stdout.Close()
					outMu.Unlock()
					if eofFile := os.Getenv(piAbortFakeEOFFileEnv); eofFile != "" {
						_ = os.WriteFile(eofFile, []byte("eof"), 0o600)
					}
					time.Sleep(4 * time.Second)
					os.Exit(2)
				}()
			case "settled-clean-leader-surviving-group":
				go func() {
					writeSessionHeader()
					send(map[string]any{"type": "agent_start"})
					send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
					send(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": "clean-leader-group",
						},
					})
					if exe, exeErr := os.Executable(); exeErr == nil {
						child := exec.Command(exe)
						child.Env = append(os.Environ(),
							piAbortFakeEnv+"=group-sleeper",
						)
						// Grandchild inherits stderr and the leader's process group,
						// while stdout stays exclusive to the leader so EOF is immediate.
						child.Stderr = os.Stderr
						_ = child.Start()
					}
					emitAssistantEnd("clean-leader-group", "stop", "")
					send(map[string]any{"type": "agent_end"})
					send(map[string]any{"type": "agent_settled", "aborted": false})
					outMu.Lock()
					_ = os.Stdout.Close()
					outMu.Unlock()
					os.Exit(0)
				}()
			case "race-finish":
				go func() {
					writeSessionHeader()
					send(map[string]any{"type": "agent_start"})
					send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
					send(map[string]any{
						"type": "message_update",
						"assistantMessageEvent": map[string]any{
							"type":  "text_delta",
							"delta": "quick",
						},
					})
					time.Sleep(10 * time.Millisecond)
					emitAssistantEnd("quick", "stop", "")
					send(map[string]any{"type": "agent_end"})
					send(map[string]any{"type": "agent_settled", "aborted": false})
				}()
			default:
				startUpstreamStream(fmt.Sprintf("turn-%d:%s", turnCount, cmd.Message))
			}
		}
	}
}

type mockOMLXStreamServer struct {
	server         *httptest.Server
	activeRequests atomic.Int64
	totalRequests  atomic.Int64
	firstChunkCh   chan struct{}
	cancelDoneCh   chan time.Time
	mu             sync.Mutex
	finishPrompts  map[string]bool
}

func newMockOMLXStreamServer(t *testing.T) *mockOMLXStreamServer {
	t.Helper()
	m := &mockOMLXStreamServer{
		firstChunkCh:  make(chan struct{}, 8),
		cancelDoneCh:  make(chan time.Time, 8),
		finishPrompts: map[string]bool{},
	}
	m.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		m.activeRequests.Add(1)
		m.totalRequests.Add(1)
		defer func() {
			m.activeRequests.Add(-1)
			select {
			case m.cancelDoneCh <- time.Now():
			default:
			}
		}()

		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)

		m.mu.Lock()
		shouldFinish := m.finishPrompts[string(body)]
		m.mu.Unlock()
		if shouldFinish {
			_, _ = io.WriteString(w, "data: recovered\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			return
		}

		_, _ = io.WriteString(w, "data: token-1\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		select {
		case m.firstChunkCh <- struct{}{}:
		default:
		}
		<-r.Context().Done()
	}))
	t.Cleanup(m.server.Close)
	return m
}

func piAbortHarness(t *testing.T, mode string, upstreamURL string, resident bool, extra map[string]string) (*piHarness, string) {
	t.Helper()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	root := filepath.Join(base, "sessions")
	dir := filepath.Join(base, "context")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(base, "child.pid")
	env := map[string]string{
		piAbortFakeEnv:         mode,
		piAbortFakeUpstreamEnv: upstreamURL,
		piAbortFakePIDFileEnv:  pidFile,
		piSessionRootKey:       root,
	}
	for k, v := range extra {
		env[k] = v
	}
	profile := Profile{Program: program, Env: env}
	if resident {
		piEnableResidency(t, DefaultResidentCap)
		profile.ContextKey = "pi-abort-ctx-" + piRandomHex(6)
		profile.AgentID = "pi-abort-agent-" + piRandomHex(6)
		t.Cleanup(func() { _, _ = StopParkedResidentsForContext(profile.ContextKey) })
	}
	rt, err := Open("pi", profile)
	if err != nil {
		t.Fatal(err)
	}
	return &piHarness{t: t, root: root, dir: dir, runtime: rt, env: env}, pidFile
}

func waitForFirstTextEvent(t *testing.T, run *Run) {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case ev, ok := <-run.Events:
			if !ok {
				t.Fatal("events channel closed before first text event")
			}
			if ev.Kind == EventText {
				return
			}
		case <-timeout:
			t.Fatal("timed out waiting for first text event")
		}
	}
}

func TestPiAbortResponsiveStreamCancelsUpstreamAndParksResident(t *testing.T) {
	mockSrv := newMockOMLXStreamServer(t)
	h, _ := piAbortHarness(t, "responsive-stream", mockSrv.server.URL, true, nil)

	sessionID, err := piSessionIdentity(RunSpec{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)

	run := h.start(ctx, "stream-1", RunSpec{AssignSessionID: sessionID})
	waitForFirstTextEvent(t, run)
	if got := mockSrv.activeRequests.Load(); got != 1 {
		t.Fatalf("expected 1 active upstream request before cancel, got %d", got)
	}

	cancelAt := time.Now()
	cancel(ErrUserStop)

	var upstreamClosedAt time.Time
	select {
	case upstreamClosedAt = <-mockSrv.cancelDoneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream stream did not close after user stop")
	}
	upstreamLatency := upstreamClosedAt.Sub(cancelAt)
	t.Logf("responsive Pi abort -> upstream active_requests==0 latency: %v", upstreamLatency)
	if upstreamLatency >= piAbortLatencyBudget() {
		t.Fatalf("expected responsive abort latency < %v, got %v", piAbortLatencyBudget(), upstreamLatency)
	}

	_, outcome := piCollect(t, run)
	if outcome.Status != piStatusCancelled {
		t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
	}
	if !outcome.Parked {
		t.Fatalf("expected responsive user stop to park resident process, outcome=%+v", outcome)
	}
	if got := mockSrv.activeRequests.Load(); got != 0 {
		t.Fatalf("expected active_requests == 0 after abort, got %d", got)
	}

	// Verify the parked resident serves a subsequent healthy turn cleanly.
	mockSrv.mu.Lock()
	mockSrv.finishPrompts["turn-2:follow-up"] = true
	mockSrv.mu.Unlock()

	_, next := piCollect(t, h.start(t.Context(), "follow-up", RunSpec{ResumeID: sessionID}))
	if next.Status != statusCompleted || next.Output != "recovered" {
		t.Fatalf("follow-up turn after abort = %+v", next)
	}
	if got := mockSrv.activeRequests.Load(); got != 0 {
		t.Fatalf("expected active_requests == 0 after follow-up turn, got %d", got)
	}
}

func TestPiAbortStalledChildEscalatesToSigtermUnder300ms(t *testing.T) {
	mockSrv := newMockOMLXStreamServer(t)
	h, pidFile := piAbortHarness(t, "stalled-ignore-abort", mockSrv.server.URL, false, nil)

	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)

	run := h.start(ctx, "stalled-turn", RunSpec{})
	waitForFirstTextEvent(t, run)
	if got := mockSrv.activeRequests.Load(); got != 1 {
		t.Fatalf("expected 1 active upstream request before cancel, got %d", got)
	}

	cancelAt := time.Now()
	cancel(ErrUserStop)

	var upstreamClosedAt time.Time
	select {
	case upstreamClosedAt = <-mockSrv.cancelDoneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream stream did not close after stalled Pi cancel")
	}
	upstreamLatency := upstreamClosedAt.Sub(cancelAt)
	t.Logf("stalled Pi (SIGTERM escalation) -> upstream active_requests==0 latency: %v", upstreamLatency)
	if upstreamLatency >= piAbortLatencyBudget() {
		t.Fatalf("expected stalled Pi SIGTERM abort latency < %v, got %v", piAbortLatencyBudget(), upstreamLatency)
	}

	_, outcome := piCollect(t, run)
	if outcome.Status != piStatusCancelled {
		t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
	}
	if !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
		t.Fatalf("expected confirmed process exit after stalled abort, outcome=%+v", outcome)
	}
	if got := mockSrv.activeRequests.Load(); got != 0 {
		t.Fatalf("expected active_requests == 0 after stalled abort, got %d", got)
	}
	if rawPID, err := os.ReadFile(pidFile); err == nil {
		if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
			if !piProcessGone(pid) {
				t.Fatalf("child pid %d still alive after confirmed abort exit", pid)
			}
		}
	}
}

func TestPiAbortStalledChildIgnoringSigtermEscalatesToSigkill(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("SIGTERM ignore escalation is Unix-specific")
	}
	mockSrv := newMockOMLXStreamServer(t)
	h, pidFile := piAbortHarness(t, "stalled-ignore-sigterm", mockSrv.server.URL, false, nil)

	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)

	run := h.start(ctx, "sigterm-ignored", RunSpec{})
	waitForFirstTextEvent(t, run)
	if got := mockSrv.activeRequests.Load(); got != 1 {
		t.Fatalf("expected 1 active upstream request before cancel, got %d", got)
	}

	cancelAt := time.Now()
	cancel(ErrUserStop)

	var upstreamClosedAt time.Time
	select {
	case upstreamClosedAt = <-mockSrv.cancelDoneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream stream did not close after SIGKILL escalation")
	}
	upstreamLatency := upstreamClosedAt.Sub(cancelAt)
	t.Logf("stalled Pi (SIGKILL escalation) -> upstream active_requests==0 latency: %v", upstreamLatency)
	if upstreamLatency >= piAbortLatencyBudget() {
		t.Fatalf("expected stalled Pi SIGKILL abort latency < %v, got %v", piAbortLatencyBudget(), upstreamLatency)
	}

	_, outcome := piCollect(t, run)
	if outcome.Status != piStatusCancelled {
		t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
	}
	if !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
		t.Fatalf("expected confirmed process exit after SIGKILL, outcome=%+v", outcome)
	}
	if got := mockSrv.activeRequests.Load(); got != 0 {
		t.Fatalf("expected active_requests == 0 after SIGKILL, got %d", got)
	}
	if rawPID, err := os.ReadFile(pidFile); err == nil {
		if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
			if !piProcessGone(pid) {
				t.Fatalf("child pid %d still alive after SIGKILL", pid)
			}
		}
	}
}

func TestPiModelSessionAbortStalledChildCancelsUpstream(t *testing.T) {
	mockSrv := newMockOMLXStreamServer(t)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	workDir := filepath.Join(base, "work")
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		t.Fatal(err)
	}

	var sessions PiModelSessions
	t.Cleanup(sessions.Close)

	rt := PiModelRuntime{
		Executable: exe,
		Model:      "localmodels-byok/test-model",
		Dir:        workDir,
		Root:       base,
		Environment: map[string]string{
			piAbortFakeEnv:         "model-session-stalled",
			piAbortFakeUpstreamEnv: mockSrv.server.URL,
		},
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	gotDelta := make(chan struct{}, 1)
	callDone := make(chan error, 1)
	go func() {
		_, callErr := sessions.Run(ctx, rt, PiModelCall{
			Session: "abort-session-1",
			Input:   "hello",
			OnDelta: func(string) {
				select {
				case gotDelta <- struct{}{}:
				default:
				}
			},
		})
		callDone <- callErr
	}()

	select {
	case <-gotDelta:
	case err := <-callDone:
		t.Fatalf("model session ended before first delta: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for model session first delta")
	}

	if got := mockSrv.activeRequests.Load(); got != 1 {
		t.Fatalf("expected 1 active upstream request, got %d", got)
	}

	cancelAt := time.Now()
	cancel()

	var upstreamClosedAt time.Time
	select {
	case upstreamClosedAt = <-mockSrv.cancelDoneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream stream did not close after model session cancel")
	}
	upstreamLatency := upstreamClosedAt.Sub(cancelAt)
	t.Logf("stalled PiModelSession -> upstream active_requests==0 latency: %v", upstreamLatency)
	if upstreamLatency >= piAbortLatencyBudget() {
		t.Fatalf("expected PiModelSession abort latency < %v, got %v", piAbortLatencyBudget(), upstreamLatency)
	}

	select {
	case callErr := <-callDone:
		if !errors.Is(callErr, context.Canceled) {
			t.Fatalf("callErr = %v, want context.Canceled", callErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("PiModelSessions.Call did not return promptly after cancel")
	}
	if got := mockSrv.activeRequests.Load(); got != 0 {
		t.Fatalf("expected active_requests == 0 after model session cancel, got %d", got)
	}
}

func TestPiAbortConcurrentCancelAndNormalFinishRace(t *testing.T) {
	h, _ := piAbortHarness(t, "race-finish", "", false, nil)
	for i := range 6 {
		ctx, cancel := context.WithCancelCause(t.Context())
		run := h.start(ctx, fmt.Sprintf("race-%d", i), RunSpec{})
		go func(delay time.Duration) {
			time.Sleep(delay)
			cancel(ErrUserStop)
		}(time.Duration(i*3) * time.Millisecond)

		_, outcome := piCollect(t, run)
		cancel(nil)

		switch outcome.Status {
		case statusCompleted, piStatusCancelled, statusAborted:
		default:
			t.Fatalf("iteration %d: unexpected status %q (outcome=%+v)", i, outcome.Status, outcome)
		}
		if !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
			t.Fatalf("iteration %d: expected ExitConfirmed=true, outcome=%+v", i, outcome)
		}
	}
}

func TestPiAbortSettlementDuringExitGraceNotKilledOrFailed(t *testing.T) {
	sigtermFile := filepath.Join(t.TempDir(), "sigterm.marker")
	h, _ := piAbortHarness(t, "settle-in-grace", "", false, map[string]string{
		"GORACE":                  "atexit_sleep_ms=0",
		piAbortFakeSigtermFileEnv: sigtermFile,
	})

	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)

	run := h.start(ctx, "grace-settle", RunSpec{})
	waitForFirstTextEvent(t, run)

	cancel(ErrUserStop)

	_, outcome := piCollect(t, run)
	if _, err := os.Stat(sigtermFile); err == nil {
		t.Fatalf("child received SIGTERM despite settling inside the 50ms exit grace window (outcome=%+v)", outcome)
	}
	if outcome.Status != statusCompleted {
		t.Fatalf("status = %q, want %q when normal agent_settled arrives in exit grace (outcome=%+v)", outcome.Status, statusCompleted, outcome)
	}
	if outcome.Error != "" {
		t.Fatalf("error = %q, want empty (outcome=%+v)", outcome.Error, outcome)
	}
	if outcome.Output != "settled-in-grace" {
		t.Fatalf("output = %q, want %q", outcome.Output, "settled-in-grace")
	}
	if !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
		t.Fatalf("expected ExitConfirmed=true, outcome=%+v", outcome)
	}
}

func TestPiSettledStatusIgnoresPostSettlementTeardownWaitErr(t *testing.T) {
	sessionDir := t.TempDir()
	contextDir := t.TempDir()
	header, err := json.Marshal(map[string]string{
		"type": "session",
		"id":   "pi-teardown-session",
		"cwd":  contextDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-teardown-session.jsonl"), append(header, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	makeSettledTurn := func(terminated bool, waitErr error) *piTurn {
		exited := make(chan struct{})
		close(exited)
		proc := &piProcess{
			sessionID:  "pi-teardown-session",
			sessionDir: sessionDir,
			contextDir: contextDir,
			exited:     exited,
			waitErr:    waitErr,
		}
		proc.terminated.Store(terminated)
		turn := newTestPiTurn(t)
		turn.proc = proc
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "clean reply"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.markSettled(false)
		return turn
	}

	// Teardown-induced signal exit after clean settlement must not downgrade to failure.
	teardownTurn := makeSettledTurn(true, errors.New("signal: terminated"))
	status, failure := teardownTurn.settledStatus(false)
	if status != statusCompleted || failure != "" {
		t.Fatalf("teardown waitErr settledStatus = (%q, %q), want (%q, \"\")", status, failure, statusCompleted)
	}

	// Genuine non-zero crash without our teardown signal must still fail.
	crashTurn := makeSettledTurn(false, errors.New("exit status 2"))
	status, failure = crashTurn.settledStatus(false)
	if status != statusFailed || !strings.Contains(failure, "exit status 2") {
		t.Fatalf("unexpected crash settledStatus = (%q, %q), want statusFailed", status, failure)
	}
}

func TestPiStopAfterAbortBoundedWhenSignalFailsAndExitHangs(t *testing.T) {
	t.Run("signal_error_and_unreaped_exit_returns_unconfirmed_boundedly", func(t *testing.T) {
		shortenForTest(t, &piAbortKillWait, 120*time.Millisecond)

		var (
			sigMu   sync.Mutex
			signals []syscall.Signal
		)
		signalStub := func(_ *exec.Cmd, sig syscall.Signal) error {
			sigMu.Lock()
			signals = append(signals, sig)
			sigMu.Unlock()
			return errors.New("simulated EPERM")
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return false }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)

		exited := make(chan struct{})
		t.Cleanup(func() { close(exited) })
		proc := &piProcess{
			stdin:      stdinW,
			exited:     exited,
			closed:     closed,
			stderrDone: stderrDone,
		}

		start := time.Now()
		confirmed := proc.stopAfterAbort()
		elapsed := time.Since(start)

		if confirmed {
			t.Fatalf("expected confirmed=false when process exit never closes")
		}
		if elapsed >= time.Second {
			t.Fatalf("stopAfterAbort blocked too long (%v), want bounded exit < 1s", elapsed)
		}
		sigMu.Lock()
		gotSignals := append([]syscall.Signal(nil), signals...)
		sigMu.Unlock()
		sawTerm, sawKill := false, false
		for _, sig := range gotSignals {
			if sig == syscall.SIGTERM {
				sawTerm = true
			}
			if sig == syscall.SIGKILL {
				sawKill = true
			}
		}
		if !sawTerm || !sawKill {
			t.Fatalf("expected both SIGTERM and SIGKILL escalation on signal error, got %v", gotSignals)
		}
	})

	t.Run("sigterm_error_escalates_to_sigkill_and_confirms_delayed_exit", func(t *testing.T) {
		shortenForTest(t, &piAbortKillWait, 300*time.Millisecond)

		exited := make(chan struct{})
		var exitOnce sync.Once
		signalStub := func(_ *exec.Cmd, sig syscall.Signal) error {
			if sig == syscall.SIGTERM {
				return errors.New("simulated SIGTERM failure")
			}
			if sig == syscall.SIGKILL {
				go func() {
					time.Sleep(15 * time.Millisecond)
					exitOnce.Do(func() { close(exited) })
				}()
			}
			return nil
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return true }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)

		proc := &piProcess{
			stdin:      stdinW,
			exited:     exited,
			closed:     closed,
			stderrDone: stderrDone,
		}

		start := time.Now()
		confirmed := proc.stopAfterAbort()
		elapsed := time.Since(start)
		if !confirmed {
			t.Fatalf("expected confirmed=true when SIGKILL reaps delayed child")
		}
		if elapsed >= time.Second {
			t.Fatalf("stopAfterAbort took too long (%v), want < 1s", elapsed)
		}
	})
}

func TestPiAbortStdoutEOFWithDelayedUnreapedExitReturnsBoundedly(t *testing.T) {
	t.Run("turn_finish_after_stdout_eof_and_4s_delayed_exit_does_not_hang", func(t *testing.T) {
		piEnableResidency(t, DefaultResidentCap)

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error {
			return syscall.EPERM
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		stderrR, stderrW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stderrR.Close()
			_ = stderrW.Close()
		}()

		closed := make(chan struct{})
		close(closed) // Stdout EOF already observed before teardown.
		exited := make(chan struct{})
		stderrDone := make(chan struct{})
		releaseExit := make(chan struct{})
		var exitOnce sync.Once
		triggerExit := func() {
			exitOnce.Do(func() {
				close(exited)
				close(stderrDone)
			})
		}
		go func() {
			timer := time.NewTimer(4 * time.Second)
			defer timer.Stop()
			select {
			case <-timer.C:
			case <-releaseExit:
			}
			triggerExit()
		}()
		t.Cleanup(func() {
			select {
			case <-releaseExit:
			default:
				close(releaseExit)
			}
		})

		contextKey := "pi-eof-delayed-ctx-" + piRandomHex(6)
		sessionKey := filepath.Join(t.TempDir(), "session")
		proc := &piProcess{
			sessionID:  "pi-eof-delayed",
			stdin:      stdinW,
			stderrR:    stderrR,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-eof"})
		t.Cleanup(func() {
			triggerExit()
			piResidents.forget(proc)
		})

		ctx, cancel := context.WithCancelCause(t.Context())
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		turn.apply(piEventFrame{Type: "agent_start"}, time.Now())
		cancel(ErrUserStop)

		start := time.Now()
		turn.finish(start, piStatusCancelled, "operation cancelled", "", true)
		elapsed := time.Since(start)

		outcome := <-turn.outcome
		budget := piUnreapedTurnAbortBudget()
		t.Logf("stdout EOF + 4s delayed unreaped exit finish latency: %v (budget=%v)", elapsed, budget)
		if elapsed >= budget {
			t.Fatalf("turn.finish hung after stdout EOF (%v >= %v); expected bounded return without waiting 4s", elapsed, budget)
		}
		if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
		}
		if piResidents.parkedFor(contextKey) {
			t.Fatalf("wedged handle must never remain parked/reusable in resident table")
		}

		// Resident teardown while the wedged child is still alive must also stay bounded
		// instead of falling into unbounded pi_process.go stopTree().
		retireStart := time.Now()
		_, retireErr := StopParkedResidentsForContext(contextKey)
		retireElapsed := time.Since(retireStart)
		if !errors.Is(retireErr, errResidentRecycleUnconfirmed) {
			t.Fatalf("StopParkedResidentsForContext err = %v, want errResidentRecycleUnconfirmed", retireErr)
		}
		if retireElapsed >= budget {
			t.Fatalf("resident teardown hung on wedged handle (%v >= %v)", retireElapsed, budget)
		}

		// Once the delayed process eventually exits, the detached reaper confirms and forgets it.
		close(releaseExit)
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if proc.res.isConfirmedStopped() {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					return
				}
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("detached reaper did not confirm and evict wedged process after delayed exit")
	})

	t.Run("overlapping_inflight_slow_stop_does_not_block_stopAfterAbort", func(t *testing.T) {
		shortenForTest(t, &piAbortKillWait, 120*time.Millisecond)

		blockSlowStop := make(chan struct{})
		slowEntered := make(chan struct{})
		exited := make(chan struct{})
		proc := &piProcess{
			exited: exited,
		}
		slowDone := make(chan bool, 1)
		go func() {
			slowDone <- proc.res.stop(func() bool {
				close(slowEntered)
				<-blockSlowStop
				return true
			})
		}()
		t.Cleanup(func() {
			select {
			case <-blockSlowStop:
			default:
				close(blockSlowStop)
			}
			<-slowDone
			close(exited)
		})
		<-slowEntered

		start := time.Now()
		confirmed := proc.stopAfterAbort()
		elapsed := time.Since(start)
		if confirmed {
			t.Fatalf("expected confirmed=false while overlapping slow stop is still blocked")
		}
		budget := piUnreapedTurnAbortBudget()
		if elapsed >= budget {
			t.Fatalf("stopAfterAbort blocked on overlapping in-flight stop (%v >= %v)", elapsed, budget)
		}
	})
}

func TestPiAbortSigtermEPERMWithExit2DoesNotReportCompleted(t *testing.T) {
	sessionDir := t.TempDir()
	contextDir := t.TempDir()
	header, err := json.Marshal(map[string]string{
		"type": "session",
		"id":   "pi-eperm-exit2",
		"cwd":  contextDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-eperm-exit2.jsonl"), append(header, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("sigterm_eperm_then_self_exit_2_reports_failed_not_completed", func(t *testing.T) {
		exited := make(chan struct{})
		var exitOnce sync.Once
		exit2Err := errors.New("exit status 2")

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)

		proc := &piProcess{
			sessionID:  "pi-eperm-exit2",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
		}

		ctx, cancel := context.WithCancelCause(t.Context())
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "partial reply"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)

		signalStub := func(_ *exec.Cmd, sig syscall.Signal) error {
			if sig == syscall.SIGTERM {
				// Simulate failed SIGTERM delivery (EPERM); the child then emits
				// agent_settled and exits on its own with non-zero exit status 2.
				go func() {
					time.Sleep(10 * time.Millisecond)
					turn.markSettled(false)
					proc.waitErr = exit2Err
					exitOnce.Do(func() { close(exited) })
				}()
				return syscall.EPERM
			}
			return syscall.EPERM
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return true }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		cancel(ErrUserStop)
		turn.finish(time.Now(), piStatusCancelled, "operation cancelled", "", true)
		outcome := <-turn.outcome

		if outcome.Status == statusCompleted {
			t.Fatalf("SIGTERM EPERM followed by exit status 2 must NEVER report completed (outcome=%+v)", outcome)
		}
		if outcome.Status != statusFailed || !strings.Contains(outcome.Error, "exit status 2") {
			t.Fatalf("outcome = (%q, %q), want statusFailed mentioning exit status 2", outcome.Status, outcome.Error)
		}
		if proc.terminated.Load() {
			t.Fatalf("proc.terminated must remain false when SIGTERM failed with EPERM")
		}
	})

	t.Run("delivered_sigterm_while_unsettled_then_exit_2_after_late_settle_not_completed", func(t *testing.T) {
		exited := make(chan struct{})
		var exitOnce sync.Once
		exit2Err := errors.New("exit status 2")

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)

		proc := &piProcess{
			sessionID:  "pi-eperm-exit2",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
		}

		ctx, cancel := context.WithCancelCause(t.Context())
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "late reply"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)

		signalStub := func(_ *exec.Cmd, sig syscall.Signal) error {
			if sig == syscall.SIGTERM {
				go func() {
					time.Sleep(10 * time.Millisecond)
					turn.markSettled(false)
					proc.waitErr = exit2Err
					exitOnce.Do(func() { close(exited) })
				}()
				return nil
			}
			return nil
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return true }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		cancel(ErrUserStop)
		turn.finish(time.Now(), piStatusCancelled, "operation cancelled", "", true)
		outcome := <-turn.outcome

		if outcome.Status == statusCompleted {
			t.Fatalf("non-zero exit 2 when turn was unsettled before teardown signal must NOT report completed (outcome=%+v)", outcome)
		}
		if outcome.Status != statusFailed || !strings.Contains(outcome.Error, "exit status 2") {
			t.Fatalf("outcome = (%q, %q), want statusFailed mentioning exit status 2", outcome.Status, outcome.Error)
		}
	})
}

func TestPiAbortCancelAfterStdoutEOFReturnsBoundedly(t *testing.T) {
	t.Run("real_subprocess_eof_then_cancel_25ms_later_with_eperm", func(t *testing.T) {
		piEnableResidency(t, DefaultResidentCap)

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error {
			return syscall.EPERM
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		eofFile := filepath.Join(t.TempDir(), "stdout.eof")
		h, pidFile := piAbortHarness(t, "eof-then-sleep-4s", "", true, map[string]string{
			piAbortFakeEOFFileEnv: eofFile,
		})
		t.Cleanup(func() {
			piAbortSignal.Store(prevSig)
			if rawPID, err := os.ReadFile(pidFile); err == nil {
				if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
					if proc, findErr := os.FindProcess(pid); findErr == nil {
						_ = proc.Kill()
					}
				}
			}
		})

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)

		run := h.start(ctx, "eof-delay", RunSpec{})
		waitForFirstTextEvent(t, run)

		// Wait until the real child has closed stdout (EOF) while still sleeping 4s.
		eofDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(eofDeadline) {
			if _, err := os.Stat(eofFile); err == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if _, err := os.Stat(eofFile); err != nil {
			t.Fatalf("child did not reach stdout EOF marker: %v", err)
		}

		// Cancel 25ms AFTER stdout EOF so finish() is already inside the post-EOF wait.
		time.Sleep(25 * time.Millisecond)
		cancelAt := time.Now()
		cancel(ErrUserStop)

		_, outcome := piCollect(t, run)
		cancelLatency := time.Since(cancelAt)
		budget := piAbortLatencyBudget()
		t.Logf("cancel +25ms after real stdout EOF (EPERM) return latency: %v (budget=%v)", cancelLatency, budget)
		if cancelLatency >= budget {
			t.Fatalf("post-EOF cancel blocked too long (%v >= %v); expected bounded urgent return without waiting 4s", cancelLatency, budget)
		}
		if outcome.Status == statusCompleted {
			t.Fatalf("unsettled post-EOF cancel must not report completed (outcome=%+v)", outcome)
		}
		if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
		}
	})

	t.Run("settled_turn_eof_then_cancel_25ms_later_with_eperm", func(t *testing.T) {
		sessionDir := t.TempDir()
		contextDir := t.TempDir()
		header, err := json.Marshal(map[string]string{
			"type": "session",
			"id":   "pi-settled-eof-cancel",
			"cwd":  contextDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-settled-eof-cancel.jsonl"), append(header, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error {
			return syscall.EPERM
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)
		exited := make(chan struct{})
		var exitOnce sync.Once
		t.Cleanup(func() { exitOnce.Do(func() { close(exited) }) })

		proc := &piProcess{
			sessionID:  "pi-settled-eof-cancel",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
		}

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "done"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.markSettled(false)

		cancelAtCh := make(chan time.Time, 1)
		go func() {
			time.Sleep(25 * time.Millisecond)
			cancelAtCh <- time.Now()
			cancel(ErrUserStop)
		}()

		turn.finish(time.Now(), statusCompleted, "", "", false)
		outcome := <-turn.outcome
		cancelLatency := time.Since(<-cancelAtCh)
		budget := piAbortLatencyBudget()
		if cancelLatency >= budget {
			t.Fatalf("settled post-EOF cancel blocked too long (%v >= %v)", cancelLatency, budget)
		}
		if outcome.Status != statusFailed {
			t.Fatalf("unconfirmed exit after EPERM must report statusFailed, got %+v", outcome)
		}
		if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
		}
	})
}

func TestPiSettledTurnUnconfirmedExitAfterEPERMReportsFailed(t *testing.T) {
	sessionDir := t.TempDir()
	contextDir := t.TempDir()
	header, err := json.Marshal(map[string]string{
		"type": "session",
		"id":   "pi-settled-unconfirmed",
		"cwd":  contextDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-settled-unconfirmed.jsonl"), append(header, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	makeSettledProcTurn := func(t *testing.T, exited chan struct{}) (*piProcess, *piTurn) {
		t.Helper()
		stdinR, stdinW, pipeErr := os.Pipe()
		if pipeErr != nil {
			t.Fatal(pipeErr)
		}
		t.Cleanup(func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		})
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)

		proc := &piProcess{
			sessionID:  "pi-settled-unconfirmed",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
		}
		ctx, cancel := context.WithCancelCause(t.Context())
		t.Cleanup(func() { cancel(nil) })
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if bindErr := proc.bind(turn); bindErr != nil {
			t.Fatal(bindErr)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "settled reply"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.markSettled(false)
		return proc, turn
	}

	t.Run("settled_eperm_delayed_exit_2_past_confirmation_window_reports_failed", func(t *testing.T) {
		shortenForTest(t, &piExitWait, 40*time.Millisecond)
		shortenForTest(t, &piAbortKillWait, 40*time.Millisecond)

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error {
			return syscall.EPERM
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return true }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		exited := make(chan struct{})
		var exitOnce sync.Once
		proc, turn := makeSettledProcTurn(t, exited)
		releaseExit := func() {
			exitOnce.Do(func() {
				proc.waitErr = errors.New("exit status 2")
				close(exited)
			})
		}
		t.Cleanup(releaseExit)

		turn.finish(time.Now(), statusCompleted, "", "", false)
		outcome := <-turn.outcome

		if outcome.Status != statusFailed {
			t.Fatalf("settled turn with EPERM and unconfirmed exit past confirmation window must report statusFailed, got %+v", outcome)
		}
		if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
		}
		if outcome.InternalReason != "exit_unconfirmed" {
			t.Fatalf("InternalReason = %q, want %q", outcome.InternalReason, "exit_unconfirmed")
		}
		if !strings.Contains(outcome.Error, "exit could not be confirmed") {
			t.Fatalf("Error = %q, want exit confirmation failure detail", outcome.Error)
		}

		// Simulate the child finally exiting with exit 2 after the confirmation window.
		releaseExit()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) && !proc.res.isConfirmedStopped() {
			time.Sleep(5 * time.Millisecond)
		}
		if !proc.res.isConfirmedStopped() {
			t.Fatalf("detached reaper did not confirm delayed exit")
		}
	})

	t.Run("settled_clean_exit_and_signaled_post_settlement_teardown_still_complete", func(t *testing.T) {
		shortenForTest(t, &piExitWait, 40*time.Millisecond)

		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return true }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		// Case A: clean exit 0 on stdin EOF.
		cleanExited := make(chan struct{})
		close(cleanExited)
		_, cleanTurn := makeSettledProcTurn(t, cleanExited)
		cleanTurn.finish(time.Now(), statusCompleted, "", "", false)
		cleanOutcome := <-cleanTurn.outcome
		if cleanOutcome.Status != statusCompleted || !cleanOutcome.ExitConfirmed || cleanOutcome.ExitUnconfirmed {
			t.Fatalf("clean exit outcome = %+v, want statusCompleted with ExitConfirmed=true", cleanOutcome)
		}

		// Case B: post-settlement SIGTERM succeeds and child exits with signal: terminated.
		sigExited := make(chan struct{})
		var sigExitOnce sync.Once
		sigProc, sigTurn := makeSettledProcTurn(t, sigExited)
		signalStub := func(_ *exec.Cmd, sig syscall.Signal) error {
			if sig == syscall.SIGTERM {
				go func() {
					time.Sleep(10 * time.Millisecond)
					sigProc.waitErr = errors.New("signal: terminated")
					sigExitOnce.Do(func() { close(sigExited) })
				}()
			}
			return nil
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		sigTurn.finish(time.Now(), statusCompleted, "", "", false)
		sigOutcome := <-sigTurn.outcome
		if sigOutcome.Status != statusCompleted || !sigOutcome.ExitConfirmed || sigOutcome.ExitUnconfirmed {
			t.Fatalf("post-settlement signaled teardown outcome = %+v, want statusCompleted with ExitConfirmed=true", sigOutcome)
		}
	})
}

func TestPiDetachedReaperAutoClearsRetiringEntryAfterDelayedGroupExit(t *testing.T) {
	piEnableResidency(t, DefaultResidentCap)

	t.Run("process_group_exiting_after_confirmation_window_auto_reaps_retiring_entry", func(t *testing.T) {
		var (
			allowTreeGone atomic.Bool
			treeChecks    atomic.Int32
		)
		cmd := &exec.Cmd{}
		treeStub := func(target *exec.Cmd, _ time.Duration) bool {
			if target != cmd {
				return true
			}
			treeChecks.Add(1)
			return allowTreeGone.Load()
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() {
			allowTreeGone.Store(true)
			piTreeCheck.Store(prevTree)
		})

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return nil }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)
		exited := make(chan struct{})
		close(exited)

		var released atomic.Int32
		sessionKey := filepath.Join(t.TempDir(), "delayed-group-session")
		contextKey := "pi-delayed-group-ctx-" + piRandomHex(6)
		proc := &piProcess{
			cmd:        cmd,
			sessionID:  "pi-delayed-group",
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-delayed-group"})
		t.Cleanup(func() {
			allowTreeGone.Store(true)
			piResidents.forget(proc)
		})

		confirmed := proc.stopGracefulBounded(t.Context(), nil)
		if confirmed {
			t.Fatalf("expected initial confirmation to fail while process group is still alive")
		}
		piResidents.hold(proc)

		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
			t.Fatalf("expected proc held in retiring state, got proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}

		// Wait until the detached reaper has polled multiple times past the initial
		// confirmation window (where an early-return reaper would have stopped forever).
		pollDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(pollDeadline) && treeChecks.Load() < 4 {
			time.Sleep(10 * time.Millisecond)
		}
		if treeChecks.Load() < 4 {
			t.Fatalf("expected detached reaper to keep polling past initial confirmation timeout, got %d checks", treeChecks.Load())
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
			t.Fatalf("expected proc to remain retiring while group is still alive, got proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}
		if released.Load() != 0 {
			t.Fatalf("releaseTemp called prematurely while group still alive: %d", released.Load())
		}

		// Process group finally exits after the confirmation window with NO external retire call.
		allowTreeGone.Store(true)

		reapDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					return
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		_, retiring, ok := residentEntryOf(piResidents, sessionKey)
		t.Fatalf("retiring entry was not automatically reaped after delayed group exit (confirmed=%v released=%d present=%v retiring=%v)",
			proc.res.isConfirmedStopped(), released.Load(), ok, retiring)
	})

	t.Run("delayed_reaper_never_evicts_newer_generation_handle_for_same_key", func(t *testing.T) {
		var allowOldTreeGone atomic.Bool
		oldCmd := &exec.Cmd{}
		treeStub := func(target *exec.Cmd, _ time.Duration) bool {
			if target == oldCmd {
				return allowOldTreeGone.Load()
			}
			return true
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() {
			allowOldTreeGone.Store(true)
			piTreeCheck.Store(prevTree)
		})

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return nil }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		sessionKey := filepath.Join(t.TempDir(), "generation-guard-session")
		contextKey := "pi-gen-guard-ctx-" + piRandomHex(6)

		oldExited := make(chan struct{})
		close(oldExited)
		oldClosed := make(chan struct{})
		close(oldClosed)
		oldStderrDone := make(chan struct{})
		close(oldStderrDone)
		oldProc := &piProcess{
			cmd:        oldCmd,
			sessionID:  "pi-old-gen",
			closed:     oldClosed,
			stderrDone: oldStderrDone,
			exited:     oldExited,
			pending:    map[string]chan piReply{},
		}
		oldProc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-gen"})

		newClosed := make(chan struct{})
		newExited := make(chan struct{})
		t.Cleanup(func() {
			close(newClosed)
			close(newExited)
		})
		newProc := &piProcess{
			sessionID: "pi-new-gen",
			closed:    newClosed,
			exited:    newExited,
			pending:   map[string]chan piReply{},
		}
		newProc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-gen"})
		t.Cleanup(func() {
			allowOldTreeGone.Store(true)
			piResidents.forget(oldProc)
			piResidents.forget(newProc)
		})

		// Park the newer generation handle first, then run unconfirmed teardown on oldProc.
		fence := captureReleaseFence(Profile{ContextKey: contextKey, AgentID: "agent-gen"})
		if !piResidents.park(newProc, fence, false, nil, nil) {
			t.Fatalf("failed to park newer generation handle")
		}
		if oldProc.stopGracefulBounded(t.Context(), nil) {
			t.Fatalf("expected oldProc teardown to be unconfirmed")
		}
		piResidents.hold(oldProc)

		allowOldTreeGone.Store(true)
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) && !oldProc.res.isConfirmedStopped() {
			time.Sleep(10 * time.Millisecond)
		}
		if !oldProc.res.isConfirmedStopped() {
			t.Fatalf("oldProc detached reaper did not complete")
		}

		// Give forget(oldProc) a beat to execute after markConfirmed, then verify newProc is intact.
		time.Sleep(20 * time.Millisecond)
		gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey)
		if !ok || retiring || gotProc != newProc {
			t.Fatalf("newer generation handle was disturbed by oldProc reaper: proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}
	})
}

func TestPiAbortStopHookReturnAfterEOFWithCancelledContextReturnsBoundedly(t *testing.T) {
	piEnableResidency(t, DefaultResidentCap)

	signalStub := func(_ *exec.Cmd, _ syscall.Signal) error {
		return syscall.EPERM
	}
	prevSig := piAbortSignal.Swap(&signalStub)
	t.Cleanup(func() { piAbortSignal.Store(prevSig) })

	markerDir := t.TempDir()
	hookEnteredFile := filepath.Join(markerDir, "hook.entered")
	eofFile := filepath.Join(markerDir, "stdout.eof")
	h, pidFile := piAbortHarness(t, "settled-eof-then-sleep-4s", "", true, map[string]string{
		piAbortFakeHookEnteredFileEnv: hookEnteredFile,
		piAbortFakeEOFFileEnv:         eofFile,
	})
	t.Cleanup(func() {
		piAbortSignal.Store(prevSig)
		if rawPID, err := os.ReadFile(pidFile); err == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
				if proc, findErr := os.FindProcess(pid); findErr == nil {
					_ = proc.Kill()
				}
			}
		}
	})

	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)

	var (
		hookCalled   atomic.Bool
		eofObserved  atomic.Bool
		hookReturnAt atomic.Int64
	)
	run := h.start(ctx, "stop-hook-eof-cancel", RunSpec{
		StopHook: func(hookCtx context.Context, _ StopHookRequest) StopHookDecision {
			hookCalled.Store(true)
			_ = os.WriteFile(hookEnteredFile, []byte("entered"), 0o600)
			eofDeadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(eofDeadline) {
				if _, err := os.Stat(eofFile); err == nil {
					eofObserved.Store(true)
					break
				}
				time.Sleep(2 * time.Millisecond)
			}
			// Cancel context 25ms after stdout EOF while the stop hook is still running.
			time.Sleep(25 * time.Millisecond)
			cancel(ErrUserStop)
			<-hookCtx.Done()
			hookReturnAt.Store(time.Now().UnixNano())
			return StopHookDecision{Action: "allow"}
		},
	})

	_, outcome := piCollect(t, run)
	finishedAt := time.Now()

	if !hookCalled.Load() {
		t.Fatalf("expected stop hook to be invoked on settled turn (outcome=%+v)", outcome)
	}
	if !eofObserved.Load() {
		t.Fatalf("expected stop hook to observe stdout EOF marker %q before cancelling (outcome=%+v)", eofFile, outcome)
	}
	returnedNano := hookReturnAt.Load()
	if returnedNano == 0 {
		t.Fatalf("stop hook did not record return timestamp")
	}
	returnLatency := finishedAt.Sub(time.Unix(0, returnedNano))
	budget := piAbortLatencyBudget()
	t.Logf("settled stop-hook return after EOF+25ms cancel (EPERM) latency: %v (budget=%v)", returnLatency, budget)
	if returnLatency >= budget {
		t.Fatalf("already-cancelled settled turn hung after stop hook returned (%v >= %v); expected bounded return without ~4s wait", returnLatency, budget)
	}
	if outcome.Status != statusFailed {
		t.Fatalf("status = %q, want %q when exit could not be confirmed under EPERM (outcome=%+v)", outcome.Status, statusFailed, outcome)
	}
	if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
		t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
	}
	if outcome.InternalReason != "exit_unconfirmed" {
		t.Fatalf("InternalReason = %q, want %q", outcome.InternalReason, "exit_unconfirmed")
	}
}

func TestPiSettledCleanLeaderWithSurvivingGroupEPERMReportsFailed(t *testing.T) {
	for _, tc := range []struct {
		name    string
		delayMs int
	}{
		{name: "delay_3200ms", delayMs: 3200},
		{name: "delay_4150ms", delayMs: 4150},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			signalStub := func(_ *exec.Cmd, _ syscall.Signal) error {
				return syscall.EPERM
			}
			prevSig := piAbortSignal.Swap(&signalStub)
			t.Cleanup(func() { piAbortSignal.Store(prevSig) })

			markerDir := t.TempDir()
			grandchildPIDFile := filepath.Join(markerDir, "grandchild.pid")
			grandchildDoneFile := filepath.Join(markerDir, "grandchild.done")

			// Poll the real grandchild's completion marker with exact budget timing so
			// host /proc scan latency under -race cannot stretch piGroupGrace past 3.2s.
			treeStub := func(_ *exec.Cmd, budget time.Duration) bool {
				deadline := time.Now().Add(max(budget, 0))
				for {
					if _, err := os.Stat(grandchildDoneFile); err == nil {
						return true
					}
					if !time.Now().Before(deadline) {
						return false
					}
					time.Sleep(10 * time.Millisecond)
				}
			}
			prevTree := piTreeCheck.Swap(&treeStub)
			t.Cleanup(func() { piTreeCheck.Store(prevTree) })

			// Disable TSan's default 1s atexit sleep on the fake Go subprocesses so
			// leader exit 0 and grandchild exit timing match real non-TSan binaries.
			h, _ := piAbortHarness(t, "settled-clean-leader-surviving-group", "", true, map[string]string{
				"GORACE":                     "atexit_sleep_ms=0",
				piAbortFakeGroupDelayMsEnv:   strconv.Itoa(tc.delayMs),
				piAbortFakeGrandchildPIDEnv:  grandchildPIDFile,
				piAbortFakeGrandchildDoneEnv: grandchildDoneFile,
			})
			t.Cleanup(func() {
				piAbortSignal.Store(prevSig)
				if rawPID, err := os.ReadFile(grandchildPIDFile); err == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
				_ = os.WriteFile(grandchildDoneFile, []byte("cleanup"), 0o600)
			})

			run := h.start(t.Context(), "clean-leader-group-eperm", RunSpec{})
			_, outcome := piCollect(t, run)

			if outcome.Status == statusCompleted {
				t.Fatalf("clean leader exit with surviving process group past confirmation (%dms) must NEVER report completed (outcome=%+v)", tc.delayMs, outcome)
			}
			if outcome.Status != statusFailed {
				t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, statusFailed, outcome)
			}
			if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
				t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
			}
			if outcome.InternalReason != "exit_unconfirmed" {
				t.Fatalf("InternalReason = %q, want %q", outcome.InternalReason, "exit_unconfirmed")
			}
			if !strings.Contains(outcome.Error, "exit could not be confirmed") {
				t.Fatalf("Error = %q, want exit confirmation failure detail", outcome.Error)
			}

			// Wait for the grandchild sleeper to exit and verify the detached reaper clears retiring state.
			sessionKey := filepath.Join(h.root, outcome.SessionID)
			reapDeadline := time.Now().Add(time.Duration(tc.delayMs)*time.Millisecond + 2*time.Second)
			for time.Now().Before(reapDeadline) {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					return
				}
				time.Sleep(15 * time.Millisecond)
			}
			gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey)
			t.Fatalf("retiring entry for %q was not cleared after grandchild exited (proc=%v retiring=%v ok=%v)", sessionKey, gotProc, retiring, ok)
		})
	}
}

func TestPiDetachedReaperClearsRetiringOnLateSuccessAfterMidStopCancel(t *testing.T) {
	piEnableResidency(t, DefaultResidentCap)

	t.Run("late_group_exit_after_mid_stop_cancel_clears_retiring", func(t *testing.T) {
		shortenForTest(t, &piAbortKillWait, 60*time.Millisecond)

		cmd := &exec.Cmd{}
		inGroupConfirm := make(chan struct{})
		allowLateGroupExit := make(chan struct{})
		var (
			confirmOnce sync.Once
			treeCalls   atomic.Int32
		)
		treeStub := func(target *exec.Cmd, budget time.Duration) bool {
			if target != cmd {
				return true
			}
			n := treeCalls.Add(1)
			if n == 1 {
				return false
			}
			if n == 2 && budget >= piGroupConfirmWait {
				confirmOnce.Do(func() { close(inGroupConfirm) })
				<-allowLateGroupExit
				return true
			}
			return piDone(allowLateGroupExit)
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() {
			select {
			case <-allowLateGroupExit:
			default:
				close(allowLateGroupExit)
			}
			piTreeCheck.Store(prevTree)
		})

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return syscall.EPERM }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)
		exited := make(chan struct{})
		close(exited)

		sessionDir := t.TempDir()
		contextDir := t.TempDir()
		header, err := json.Marshal(map[string]string{
			"type": "session",
			"id":   "pi-late-success-reap",
			"cwd":  contextDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-late-success-reap.jsonl"), append(header, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}

		var released atomic.Int32
		sessionKey := filepath.Join(t.TempDir(), "late-success-session")
		contextKey := "pi-late-success-ctx-" + piRandomHex(6)
		proc := &piProcess{
			cmd:        cmd,
			sessionID:  "pi-late-success-reap",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-late-success"})
		t.Cleanup(func() {
			select {
			case <-allowLateGroupExit:
			default:
				close(allowLateGroupExit)
			}
			piResidents.forget(proc)
		})

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "done"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.markSettled(false)

		finishDone := make(chan struct{})
		go func() {
			defer close(finishDone)
			turn.finish(time.Now(), statusCompleted, "", "", false)
		}()

		select {
		case <-inGroupConfirm:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for stopTreeGracefulBounded to enter group confirmation")
		}

		// Cancel mid-stop so stopWithContext returns unconfirmed while G_tree stays in flight.
		cancel(ErrUserStop)

		select {
		case <-finishDone:
		case <-time.After(2 * time.Second):
			t.Fatal("turn.finish did not return boundedly after mid-stop cancel")
		}
		outcome := <-turn.outcome
		if outcome.Status != statusFailed || outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("unexpected outcome after mid-stop cancel timeout: %+v", outcome)
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
			t.Fatalf("expected proc held retiring after mid-stop cancel, got proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}
		if released.Load() != 0 {
			t.Fatalf("releaseTemp ran prematurely before late group exit: %d", released.Load())
		}

		// Trigger late teardown success from the still-in-flight stopTreeGracefulBounded.
		close(allowLateGroupExit)

		reapDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					return
				}
			}
			time.Sleep(5 * time.Millisecond)
		}
		_, retiring, ok := residentEntryOf(piResidents, sessionKey)
		t.Fatalf("retiring entry remained stranded after late teardown success (confirmed=%v released=%d present=%v retiring=%v)",
			proc.res.isConfirmedStopped(), released.Load(), ok, retiring)
	})

	t.Run("late_success_never_forgets_newer_generation_handle", func(t *testing.T) {
		shortenForTest(t, &piAbortKillWait, 60*time.Millisecond)

		oldCmd := &exec.Cmd{}
		inGroupConfirm := make(chan struct{})
		allowLateGroupExit := make(chan struct{})
		var (
			confirmOnce sync.Once
			treeCalls   atomic.Int32
		)
		treeStub := func(target *exec.Cmd, budget time.Duration) bool {
			if target != oldCmd {
				return true
			}
			n := treeCalls.Add(1)
			if n == 1 {
				return false
			}
			if n == 2 && budget >= piGroupConfirmWait {
				confirmOnce.Do(func() { close(inGroupConfirm) })
				<-allowLateGroupExit
				return true
			}
			return piDone(allowLateGroupExit)
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() {
			select {
			case <-allowLateGroupExit:
			default:
				close(allowLateGroupExit)
			}
			piTreeCheck.Store(prevTree)
		})

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return syscall.EPERM }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		sessionKey := filepath.Join(t.TempDir(), "late-success-gen-session")
		contextKey := "pi-late-success-gen-ctx-" + piRandomHex(6)

		oldClosed := make(chan struct{})
		close(oldClosed)
		oldStderrDone := make(chan struct{})
		close(oldStderrDone)
		oldExited := make(chan struct{})
		close(oldExited)
		oldProc := &piProcess{
			cmd:        oldCmd,
			sessionID:  "pi-old-late",
			closed:     oldClosed,
			stderrDone: oldStderrDone,
			exited:     oldExited,
			pending:    map[string]chan piReply{},
		}
		oldProc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-late-gen"})

		newClosed := make(chan struct{})
		newExited := make(chan struct{})
		t.Cleanup(func() {
			close(newClosed)
			close(newExited)
		})
		newProc := &piProcess{
			sessionID: "pi-new-late",
			closed:    newClosed,
			exited:    newExited,
			pending:   map[string]chan piReply{},
		}
		newProc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-late-gen"})
		t.Cleanup(func() {
			select {
			case <-allowLateGroupExit:
			default:
				close(allowLateGroupExit)
			}
			piResidents.forget(oldProc)
			piResidents.forget(newProc)
		})

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		stopDone := make(chan bool, 1)
		go func() {
			stopDone <- oldProc.stopGracefulBounded(ctx, nil)
		}()

		select {
		case <-inGroupConfirm:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for oldProc group confirmation")
		}
		cancel(ErrUserStop)
		if confirmed := <-stopDone; confirmed {
			t.Fatalf("expected oldProc mid-stop cancel to return unconfirmed")
		}

		// Park newProc under the same key (simulating a newer generation taking ownership).
		fence := captureReleaseFence(Profile{ContextKey: contextKey, AgentID: "agent-late-gen"})
		if !piResidents.park(newProc, fence, false, nil, nil) {
			t.Fatalf("failed to park newer generation handle")
		}

		close(allowLateGroupExit)
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) && !oldProc.res.isConfirmedStopped() {
			time.Sleep(5 * time.Millisecond)
		}
		if !oldProc.res.isConfirmedStopped() {
			t.Fatalf("oldProc did not confirm on late group exit")
		}
		time.Sleep(25 * time.Millisecond)
		gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey)
		if !ok || retiring || gotProc != newProc {
			t.Fatalf("late success on oldProc disturbed newer generation handle: proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}
	})
}

func TestPiDetachedReaperRetriesSerializedFinalizationOnFalseJoinWithHeldStderr(t *testing.T) {
	piEnableResidency(t, DefaultResidentCap)

	for _, tc := range []struct {
		name              string
		closeStderrBefore bool
	}{
		{name: "stderr_closes_before_pipe_drain_timeout", closeStderrBefore: true},
		{name: "stderr_held_past_pipe_drain_timeout", closeStderrBefore: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			shortenForTest(t, &piAbortKillWait, 60*time.Millisecond)

			cmd := &exec.Cmd{}
			inGroupConfirm := make(chan struct{})
			finishGroupConfirm := make(chan struct{})
			var (
				confirmOnce        sync.Once
				treeCalls          atomic.Int32
				allowGroupExit     atomic.Bool
				reaperSawGroupGone atomic.Bool
			)
			treeStub := func(target *exec.Cmd, budget time.Duration) bool {
				if target != cmd {
					return true
				}
				n := treeCalls.Add(1)
				if n == 1 {
					return false
				}
				if n == 2 && budget >= piGroupConfirmWait {
					confirmOnce.Do(func() { close(inGroupConfirm) })
					<-finishGroupConfirm
					// Simulate confirmation timeout (group still alive at confirmation deadline).
					return false
				}
				if allowGroupExit.Load() {
					reaperSawGroupGone.Store(true)
					return true
				}
				return false
			}
			prevTree := piTreeCheck.Swap(&treeStub)
			t.Cleanup(func() {
				select {
				case <-finishGroupConfirm:
				default:
					close(finishGroupConfirm)
				}
				allowGroupExit.Store(true)
				piTreeCheck.Store(prevTree)
			})

			signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return syscall.EPERM }
			prevSig := piAbortSignal.Swap(&signalStub)
			t.Cleanup(func() { piAbortSignal.Store(prevSig) })

			stdinR, stdinW, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				_ = stdinR.Close()
				_ = stdinW.Close()
			}()

			stderrR, stderrW, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			var closeStderrWOnce sync.Once
			closeStderrW := func() {
				closeStderrWOnce.Do(func() { _ = stderrW.Close() })
			}
			defer closeStderrW()

			stderrDone := make(chan struct{})
			go func() {
				defer close(stderrDone)
				_, _ = io.Copy(io.Discard, stderrR)
				_ = stderrR.Close()
			}()

			closed := make(chan struct{})
			close(closed)
			exited := make(chan struct{})
			close(exited)

			sessionKey := filepath.Join(t.TempDir(), "false-join-stderr-session")
			contextKey := "pi-false-join-ctx-" + piRandomHex(6)

			var (
				released         atomic.Int32
				heldWhenReleased atomic.Bool
				proc             *piProcess
			)
			proc = &piProcess{
				cmd:        cmd,
				sessionID:  "pi-false-join-stderr",
				stdin:      stdinW,
				stderrR:    stderrR,
				closed:     closed,
				stderrDone: stderrDone,
				exited:     exited,
				pending:    map[string]chan piReply{},
				releaseTemp: func() error {
					if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok && retiring && gotProc == proc {
						heldWhenReleased.Store(true)
					}
					released.Add(1)
					return nil
				},
			}
			proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-false-join"})
			t.Cleanup(func() {
				closeStderrW()
				select {
				case <-finishGroupConfirm:
				default:
					close(finishGroupConfirm)
				}
				allowGroupExit.Store(true)
				piResidents.forget(proc)
			})

			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)

			stopDone := make(chan bool, 1)
			go func() {
				stopDone <- proc.stopGracefulBounded(ctx, nil)
			}()

			select {
			case <-inGroupConfirm:
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for stopTreeGracefulBounded to enter group confirmation")
			}

			// Cancel mid-stop so stopGracefulBounded returns false and starts the detached reaper
			// while stopTreeGracefulBounded remains in flight.
			cancel(ErrUserStop)
			if confirmed := <-stopDone; confirmed {
				t.Fatalf("expected initial stopGracefulBounded to return unconfirmed")
			}
			piResidents.hold(proc)

			if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
				t.Fatalf("expected proc held retiring, got proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
			}

			// Unblock group confirmation as false so G_tree now blocks in piWaitClosed(stderrDone, piChildPipeDrain)
			// while holding r.inFlight.
			close(finishGroupConfirm)

			// Now allow the process group to exit (simulating 3.3s group exit while stderr stays held):
			// the detached reaper observes tree exit and joins G_tree's in-flight stop call.
			allowGroupExit.Store(true)

			seenDeadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(seenDeadline) && !reaperSawGroupGone.Load() {
				time.Sleep(5 * time.Millisecond)
			}
			if !reaperSawGroupGone.Load() {
				t.Fatalf("detached reaper did not observe group exit")
			}

			if tc.closeStderrBefore {
				// While stderr is still open, G_tree is still in flight; the reaper must NOT
				// forget the handle or skip releaseTemp.
				time.Sleep(30 * time.Millisecond)
				if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
					t.Fatalf("handle forgotten prematurely while in-flight stop still draining stderr: proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
				}
				if released.Load() != 0 {
					t.Fatalf("releaseTemp ran while in-flight stop still held r.inFlight: %d", released.Load())
				}
				if proc.res.isConfirmedStopped() {
					t.Fatalf("process marked confirmed prematurely before in-flight stop completed")
				}
				// Close stderr so G_tree unblocks and returns false; reaper must retry serialized
				// finalization, run releaseTemp, confirm exit, and only then forget proc.
				closeStderrW()
			}

			finalDeadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(finalDeadline) {
				if proc.res.isConfirmedStopped() && released.Load() == 1 {
					if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}

			if !proc.res.isConfirmedStopped() {
				t.Fatalf("expected confirmed stopped after false-join retry (released=%d)", released.Load())
			}
			if released.Load() != 1 {
				t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
			}
			if !heldWhenReleased.Load() {
				t.Fatalf("expected releaseTemp to run BEFORE handle was forgotten from piResidents")
			}
			if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
				t.Fatalf("expected retiring entry cleared after confirmed finalization, got proc=%v retiring=%v", gotProc, retiring)
			}
		})
	}
}

func TestPiAbortFirstCancelBoundedWithAsyncCleanup(t *testing.T) {
	piEnableResidency(t, DefaultResidentCap)

	t.Run("case_a_double_held_pipes_returns_boundedly_and_async_reaper_completes", func(t *testing.T) {
		cmd := &exec.Cmd{}
		var allowTreeGone atomic.Bool
		treeStub := func(target *exec.Cmd, budget time.Duration) bool {
			if target != cmd {
				return true
			}
			deadline := time.Now().Add(max(budget, 0))
			for {
				if allowTreeGone.Load() {
					return true
				}
				if !time.Now().Before(deadline) {
					return false
				}
				time.Sleep(5 * time.Millisecond)
			}
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() {
			allowTreeGone.Store(true)
			piTreeCheck.Store(prevTree)
		})

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return syscall.EPERM }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		stdoutR, stdoutW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdoutR.Close()
			_ = stdoutW.Close()
		}()
		stderrR, stderrW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stderrR.Close()
			_ = stderrW.Close()
		}()

		// Both stdout and stderr remain held open past the urgent teardown window,
		// reproducing the double held pipe case on the first cancelled cleanup.
		closed := make(chan struct{})
		go func() {
			defer close(closed)
			_, _ = io.Copy(io.Discard, stdoutR)
		}()
		stderrDone := make(chan struct{})
		go func() {
			defer close(stderrDone)
			_, _ = io.Copy(io.Discard, stderrR)
		}()
		exited := make(chan struct{})
		close(exited)

		sessionDir := t.TempDir()
		contextDir := t.TempDir()
		header, err := json.Marshal(map[string]string{
			"type": "session",
			"id":   "pi-first-cancel-double-pipe",
			"cwd":  contextDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-first-cancel-double-pipe.jsonl"), append(header, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}

		sessionKey := filepath.Join(t.TempDir(), "first-cancel-double-pipe-session")
		contextKey := "pi-first-cancel-double-pipe-ctx-" + piRandomHex(6)

		var (
			released         atomic.Int32
			heldWhenReleased atomic.Bool
			proc             *piProcess
		)
		proc = &piProcess{
			cmd:        cmd,
			sessionID:  "pi-first-cancel-double-pipe",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			stdout:     stdoutR,
			stderrR:    stderrR,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok && retiring && gotProc == proc {
					heldWhenReleased.Store(true)
				}
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-double-pipe"})
		t.Cleanup(func() {
			allowTreeGone.Store(true)
			_ = stdoutW.Close()
			_ = stderrW.Close()
			piResidents.forget(proc)
		})

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "settled-double-pipe"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.markSettled(false)

		// Cancel BEFORE calling finish so stopGracefulBounded executes its first
		// cancel cleanup path directly with ctx.Err() != nil.
		cancel(ErrUserStop)

		start := time.Now()
		turn.finish(start, statusCompleted, "", "", false)
		outcome := <-turn.outcome
		elapsed := time.Since(start)
		budget := piAbortLatencyBudget()
		t.Logf("first cancel double held pipe finish latency: %v (budget=%v)", elapsed, budget)
		if elapsed >= budget {
			t.Fatalf("first cancel double held pipe blocked too long (%v >= %v)", elapsed, budget)
		}
		if outcome.Status != statusFailed || outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("unexpected outcome for unconfirmed double held pipe cancel: %+v", outcome)
		}
		if outcome.InternalReason != "exit_unconfirmed" {
			t.Fatalf("InternalReason = %q, want %q", outcome.InternalReason, "exit_unconfirmed")
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
			t.Fatalf("expected proc held retiring while group survives, got proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}
		if released.Load() != 0 {
			t.Fatalf("releaseTemp ran prematurely while process group still alive: %d", released.Load())
		}

		// Once the surviving group exits, the async reaper completes releaseTemp and
		// clears the retiring entry without leaving pipes or residency stuck.
		allowTreeGone.Store(true)

		reapDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 && piDone(closed) && piDone(stderrDone) {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		if !proc.res.isConfirmedStopped() {
			t.Fatalf("async reaper did not confirm stop after group exited")
		}
		if released.Load() != 1 {
			t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
		}
		if !heldWhenReleased.Load() {
			t.Fatalf("expected releaseTemp to run before retiring entry was forgotten")
		}
		if !piDone(closed) || !piDone(stderrDone) {
			t.Fatalf("expected held stdout/stderr pipes to be closed asynchronously (closed=%v stderrDone=%v)", piDone(closed), piDone(stderrDone))
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
			t.Fatalf("expected retiring entry cleared after async reaper finished, got proc=%v retiring=%v", gotProc, retiring)
		}
	})

	t.Run("case_a_double_held_pipes_after_exit_shares_single_drain_budget", func(t *testing.T) {
		cmd := &exec.Cmd{}
		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return true }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		stdoutR, stdoutW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdoutR.Close()
			_ = stdoutW.Close()
		}()
		stderrR, stderrW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stderrR.Close()
			_ = stderrW.Close()
		}()

		closed := make(chan struct{})
		go func() {
			defer close(closed)
			_, _ = io.Copy(io.Discard, stdoutR)
		}()
		stderrDone := make(chan struct{})
		go func() {
			defer close(stderrDone)
			_, _ = io.Copy(io.Discard, stderrR)
		}()
		exited := make(chan struct{})
		close(exited)

		sessionDir := t.TempDir()
		contextDir := t.TempDir()
		header, err := json.Marshal(map[string]string{
			"type": "session",
			"id":   "pi-first-cancel-double-pipe-shared",
			"cwd":  contextDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-first-cancel-double-pipe-shared.jsonl"), append(header, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}

		sessionKey := filepath.Join(t.TempDir(), "first-cancel-double-pipe-shared-session")
		contextKey := "pi-first-cancel-double-pipe-shared-ctx-" + piRandomHex(6)

		var released atomic.Int32
		proc := &piProcess{
			cmd:        cmd,
			sessionID:  "pi-first-cancel-double-pipe-shared",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			stdout:     stdoutR,
			stderrR:    stderrR,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-double-pipe-shared"})
		t.Cleanup(func() {
			_ = stdoutW.Close()
			_ = stderrW.Close()
			piResidents.forget(proc)
		})

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "settled-shared-drain"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.markSettled(false)

		cancel(ErrUserStop)

		start := time.Now()
		turn.finish(start, statusCompleted, "", "", false)
		<-turn.outcome
		elapsed := time.Since(start)
		budget := piAbortLatencyBudget()
		t.Logf("first cancel exited tree + double held pipe latency: %v (budget=%v)", elapsed, budget)
		if elapsed >= budget {
			t.Fatalf("first cancel double held pipe after exit blocked too long (%v >= %v)", elapsed, budget)
		}

		reapDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 && piDone(closed) && piDone(stderrDone) {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					return
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("double held pipes after exit did not finish cleanup cleanly (confirmed=%v released=%d closed=%v stderrDone=%v)",
			proc.res.isConfirmedStopped(), released.Load(), piDone(closed), piDone(stderrDone))
	})

	t.Run("case_b_eof_25ms_eperm_slow_release_returns_boundedly_and_completes_async", func(t *testing.T) {
		cmd := &exec.Cmd{}
		treeStub := func(_ *exec.Cmd, _ time.Duration) bool {
			return true
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		exited := make(chan struct{})
		var exitOnce sync.Once
		signalStub := func(_ *exec.Cmd, sig syscall.Signal) error {
			if sig == syscall.SIGTERM {
				go func() {
					// Simulate EOF+25ms + EPERM where the child exits shortly after
					// SIGTERM fails and enters slow releaseTemp.
					time.Sleep(25 * time.Millisecond)
					exitOnce.Do(func() { close(exited) })
				}()
			}
			return syscall.EPERM
		}
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed) // Stdout EOF already observed before cancel.
		stderrDone := make(chan struct{})
		close(stderrDone)

		sessionDir := t.TempDir()
		contextDir := t.TempDir()
		header, err := json.Marshal(map[string]string{
			"type": "session",
			"id":   "pi-first-cancel-slow-release",
			"cwd":  contextDir,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sessionDir, "fixture_pi-first-cancel-slow-release.jsonl"), append(header, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}

		sessionKey := filepath.Join(t.TempDir(), "first-cancel-slow-release-session")
		contextKey := "pi-first-cancel-slow-release-ctx-" + piRandomHex(6)

		var (
			releaseStarted   atomic.Bool
			released         atomic.Int32
			heldWhenReleased atomic.Bool
			proc             *piProcess
		)
		unblockRelease := make(chan struct{})
		t.Cleanup(func() {
			select {
			case <-unblockRelease:
			default:
				close(unblockRelease)
			}
			exitOnce.Do(func() { close(exited) })
			piResidents.forget(proc)
		})

		proc = &piProcess{
			cmd:        cmd,
			sessionID:  "pi-first-cancel-slow-release",
			sessionDir: sessionDir,
			contextDir: contextDir,
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				releaseStarted.Store(true)
				timer := time.NewTimer(1 * time.Second)
				defer timer.Stop()
				select {
				case <-timer.C:
				case <-unblockRelease:
				}
				if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok && retiring && gotProc == proc {
					heldWhenReleased.Store(true)
				}
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-slow-release"})

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		turn.apply(piEventFrame{Type: "agent_start"}, now)
		turn.apply(piAssistantEndFrame(t, "stop", "", []any{map[string]any{"type": "text", "text": "settled-slow-release"}}, 5), now)
		turn.apply(piEventFrame{Type: "agent_end"}, now)
		turn.markSettled(false)

		// Reproduce EOF+25ms before first cancel enters stopGracefulBounded.
		time.Sleep(25 * time.Millisecond)
		cancel(ErrUserStop)

		start := time.Now()
		turn.finish(start, statusCompleted, "", "", false)
		outcome := <-turn.outcome
		elapsed := time.Since(start)
		budget := piAbortLatencyBudget()
		t.Logf("first cancel EOF+25ms + EPERM + 1s slow release finish latency: %v (budget=%v)", elapsed, budget)
		if elapsed >= budget {
			t.Fatalf("first cancel with 1s slow release blocked too long (%v >= %v)", elapsed, budget)
		}
		if outcome.Status != statusFailed || outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("unexpected outcome for bounded slow-release handoff: %+v", outcome)
		}
		if outcome.InternalReason != "exit_unconfirmed" {
			t.Fatalf("InternalReason = %q, want %q", outcome.InternalReason, "exit_unconfirmed")
		}
		if released.Load() != 0 {
			t.Fatalf("expected turn.finish to return before slow releaseTemp completed, got released=%d", released.Load())
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
			t.Fatalf("expected proc held retiring while slow releaseTemp runs, got proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}
		startDeadline := time.Now().Add(1 * time.Second)
		for time.Now().Before(startDeadline) && !releaseStarted.Load() {
			time.Sleep(5 * time.Millisecond)
		}
		if !releaseStarted.Load() {
			t.Fatalf("expected slow releaseTemp to start in background teardown")
		}

		// Allow slow releaseTemp to complete and verify serialized async reaper
		// confirms stop, never drops releaseTemp, and evicts retiring state.
		close(unblockRelease)

		reapDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		if !proc.res.isConfirmedStopped() {
			t.Fatalf("expected confirmed stopped once slow releaseTemp completed")
		}
		if released.Load() != 1 {
			t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
		}
		if !heldWhenReleased.Load() {
			t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
			t.Fatalf("expected retiring entry evicted after slow releaseTemp completed, got proc=%v retiring=%v", gotProc, retiring)
		}
	})

	t.Run("unsettled_first_cancel_slow_release_returns_boundedly_and_completes_async", func(t *testing.T) {
		cmd := &exec.Cmd{}
		treeStub := func(_ *exec.Cmd, _ time.Duration) bool { return true }
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return syscall.EPERM }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)
		exited := make(chan struct{})
		close(exited)

		sessionKey := filepath.Join(t.TempDir(), "unsettled-slow-release-session")
		contextKey := "pi-unsettled-slow-release-ctx-" + piRandomHex(6)

		var released atomic.Int32
		unblockRelease := make(chan struct{})
		proc := &piProcess{
			cmd:        cmd,
			sessionID:  "pi-unsettled-slow-release",
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				timer := time.NewTimer(1 * time.Second)
				defer timer.Stop()
				select {
				case <-timer.C:
				case <-unblockRelease:
				}
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-unsettled-slow"})
		t.Cleanup(func() {
			select {
			case <-unblockRelease:
			default:
				close(unblockRelease)
			}
			piResidents.forget(proc)
		})

		ctx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		turn := newPiTurn(ctx, func() { cancel(nil) }, proc, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		turn.apply(piEventFrame{Type: "agent_start"}, time.Now())
		cancel(ErrUserStop)

		start := time.Now()
		turn.finish(start, piStatusCancelled, "operation cancelled", "", true)
		outcome := <-turn.outcome
		elapsed := time.Since(start)
		budget := piAbortLatencyBudget()
		t.Logf("unsettled first cancel with 1s slow release finish latency: %v (budget=%v)", elapsed, budget)
		if elapsed >= budget {
			t.Fatalf("unsettled first cancel slow release blocked too long (%v >= %v)", elapsed, budget)
		}
		if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
			t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
		}

		close(unblockRelease)
		reapDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					return
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("unsettled slow release did not complete and evict retiring entry (confirmed=%v released=%d)", proc.res.isConfirmedStopped(), released.Load())
	})
}

func TestInvokePiModelCancelledDuringFirstWaitEmptyWithSurvivingGroupReportsFailed(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name    string
		delayMs int
	}{
		{name: "delay_3200ms", delayMs: 3200},
		{name: "delay_4150ms", delayMs: 4150},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			signalStub := func(_ *exec.Cmd, _ syscall.Signal) error {
				return syscall.EPERM
			}
			prevSig := piAbortSignal.Swap(&signalStub)
			t.Cleanup(func() { piAbortSignal.Store(prevSig) })

			markerDir := t.TempDir()
			grandchildPIDFile := filepath.Join(markerDir, "grandchild.pid")
			grandchildDoneFile := filepath.Join(markerDir, "grandchild.done")

			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()

			var (
				waitEmptyCalls atomic.Int32
				cancelAtNano   atomic.Int64
			)
			treeStub := func(_ *exec.Cmd, budget time.Duration) bool {
				if waitEmptyCalls.Add(1) == 1 {
					// Cancel InvokePiModel while its first WaitEmpty is in progress.
					cancelAtNano.Store(time.Now().UnixNano())
					cancel()
				}
				deadline := time.Now().Add(max(budget, 0))
				for {
					if _, statErr := os.Stat(grandchildDoneFile); statErr == nil {
						return true
					}
					if !time.Now().Before(deadline) {
						return false
					}
					time.Sleep(10 * time.Millisecond)
				}
			}
			prevTree := piTreeCheck.Swap(&treeStub)
			t.Cleanup(func() { piTreeCheck.Store(prevTree) })

			t.Cleanup(func() {
				piAbortSignal.Store(prevSig)
				if rawPID, readErr := os.ReadFile(grandchildPIDFile); readErr == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
				_ = os.WriteFile(grandchildDoneFile, []byte("cleanup"), 0o600)
			})

			var released atomic.Int32
			workDir := t.TempDir()
			scratchDir := t.TempDir()
			outcome, _, invokeErr := InvokePiModel(ctx, Profile{
				Program: program,
				Env: map[string]string{
					"GORACE":                     "atexit_sleep_ms=0",
					piAbortFakeEnv:               "settled-clean-leader-surviving-group",
					piAbortFakeGroupDelayMsEnv:   strconv.Itoa(tc.delayMs),
					piAbortFakeGrandchildPIDEnv:  grandchildPIDFile,
					piAbortFakeGrandchildDoneEnv: grandchildDoneFile,
				},
				RetainProcessTemp: func() (func() error, error) {
					return func() error {
						released.Add(1)
						return nil
					}, nil
				},
			}, workDir, scratchDir, "", "localmodels-byok/test-model", "one-shot-cancel-wait-empty", "")
			returnedAt := time.Now()
			if invokeErr != nil {
				t.Fatalf("InvokePiModel err = %v", invokeErr)
			}
			cancelNano := cancelAtNano.Load()
			if cancelNano == 0 {
				t.Fatalf("expected InvokePiModel teardown to enter first WaitEmpty and trigger cancel")
			}
			cancelLatency := returnedAt.Sub(time.Unix(0, cancelNano))
			budget := piAbortLatencyBudget()
			t.Logf("InvokePiModel cancel during first WaitEmpty (%dms surviving group) latency: %v (budget=%v)", tc.delayMs, cancelLatency, budget)
			if cancelLatency >= budget {
				t.Fatalf("InvokePiModel cancel during first WaitEmpty hung (%v >= %v)", cancelLatency, budget)
			}
			if outcome.Status == statusCompleted {
				t.Fatalf("oneShot InvokePiModel cancelled during first WaitEmpty with surviving group (%dms) must NEVER report completed (outcome=%+v)", tc.delayMs, outcome)
			}
			if outcome.Status != statusFailed {
				t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, statusFailed, outcome)
			}
			if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
				t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
			}
			if outcome.InternalReason != "exit_unconfirmed" {
				t.Fatalf("InternalReason = %q, want %q", outcome.InternalReason, "exit_unconfirmed")
			}
			if !strings.Contains(outcome.Error, "exit could not be confirmed") {
				t.Fatalf("Error = %q, want exit confirmation failure detail", outcome.Error)
			}
			if released.Load() != 0 {
				t.Fatalf("releaseTemp ran prematurely while surviving group was still alive: %d", released.Load())
			}

			// Wait for the real grandchild sleeper to exit and verify the detached
			// reaper runs releaseTemp and clears the retiring entry cleanly.
			reapDeadline := time.Now().Add(time.Duration(tc.delayMs)*time.Millisecond + 2*time.Second)
			for time.Now().Before(reapDeadline) {
				if released.Load() == 1 {
					if _, _, ok := residentEntryOf(piResidents, scratchDir); !ok {
						return
					}
				}
				time.Sleep(15 * time.Millisecond)
			}
			gotProc, retiring, ok := residentEntryOf(piResidents, scratchDir)
			t.Fatalf("oneShot retiring entry for %q was not cleaned up after grandchild exited (released=%d proc=%v retiring=%v ok=%v)",
				scratchDir, released.Load(), gotProc, retiring, ok)
		})
	}
}

func TestInvokePiModelStreamingCancelAckAbortSettleEOFHeldPipesBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name         string
		releaseDelay time.Duration
	}{
		{name: "without_slow_release_temp", releaseDelay: 0},
		{name: "with_1s_slow_release_temp", releaseDelay: time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			workDir := t.TempDir()
			scratchDir := t.TempDir()
			pidFile := filepath.Join(t.TempDir(), "child.pid")
			stopRelease := make(chan struct{})
			t.Cleanup(func() {
				close(stopRelease)
				if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
			})

			var (
				releaseStarted   atomic.Bool
				released         atomic.Int32
				heldWhenReleased atomic.Bool
				cancelOnce       sync.Once
				cancelAtNano     atomic.Int64
			)
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)

			outcome, _, invokeErr := InvokePiModelStreaming(ctx, Profile{
				Program: program,
				Env: map[string]string{
					"GORACE":              "atexit_sleep_ms=0",
					piAbortFakeEnv:        "ack-abort-settle-eof-hold-pipes",
					piAbortFakePIDFileEnv: pidFile,
				},
				RetainProcessTemp: func() (func() error, error) {
					return func() error {
						releaseStarted.Store(true)
						if tc.releaseDelay > 0 {
							timer := time.NewTimer(tc.releaseDelay)
							defer timer.Stop()
							select {
							case <-timer.C:
							case <-stopRelease:
							}
						}
						if _, retiring, ok := residentEntryOf(piResidents, scratchDir); ok && retiring {
							heldWhenReleased.Store(true)
						}
						released.Add(1)
						return nil
					}, nil
				},
			}, workDir, scratchDir, "", "", "localmodels-byok/test-model", "held-pipes-after-eof-settle", "", func(delta string) {
				if delta == "" {
					return
				}
				cancelOnce.Do(func() {
					cancelAtNano.Store(time.Now().UnixNano())
					cancel(ErrUserStop)
				})
			})
			returnedAt := time.Now()
			if invokeErr != nil {
				t.Fatalf("InvokePiModelStreaming err = %v", invokeErr)
			}
			cancelNano := cancelAtNano.Load()
			if cancelNano == 0 {
				t.Fatalf("expected onDelta to fire and cancel with ErrUserStop")
			}
			cancelLatency := returnedAt.Sub(time.Unix(0, cancelNano))
			budget := piAbortLatencyBudget()
			t.Logf("InvokePiModelStreaming cancel ack-abort + EOF settle + 900ms held pipes (releaseDelay=%v) latency: %v (budget=%v)",
				tc.releaseDelay, cancelLatency, budget)
			if cancelLatency >= budget {
				t.Fatalf("caller blocked too long (%v >= %v)", cancelLatency, budget)
			}
			if outcome.Status == statusCompleted {
				t.Fatalf("unconfirmed post-settlement cancel must NEVER report completed (outcome=%+v)", outcome)
			}
			if outcome.Status != piStatusCancelled {
				t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
			}
			if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
				t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
			}
			if tc.releaseDelay > 0 {
				if released.Load() != 0 {
					t.Fatalf("releaseTemp ran prematurely while slow release was still pending: %d", released.Load())
				}
				if _, retiring, ok := residentEntryOf(piResidents, scratchDir); !ok || !retiring {
					t.Fatalf("expected retiring entry while slow releaseTemp is still pending, got retiring=%v ok=%v", retiring, ok)
				}
			}

			reapDeadline := time.Now().Add(900*time.Millisecond + tc.releaseDelay + 3*time.Second)
			for time.Now().Before(reapDeadline) {
				if released.Load() == 1 {
					if _, _, ok := residentEntryOf(piResidents, scratchDir); !ok {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			if !releaseStarted.Load() || released.Load() != 1 {
				t.Fatalf("releaseTemp call count = %d (started=%v), want 1", released.Load(), releaseStarted.Load())
			}
			if !heldWhenReleased.Load() {
				t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
			}
			if gotProc, retiring, ok := residentEntryOf(piResidents, scratchDir); ok {
				t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
			}

			// Guard against duplicate releaseTemp invocations from the detached reaper.
			time.Sleep(50 * time.Millisecond)
			if released.Load() != 1 {
				t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
			}
		})
	}
}

func TestPiAbortRunAckAbortSettleEOFHeldPipesBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	piEnableResidency(t, DefaultResidentCap)

	base := t.TempDir()
	root := filepath.Join(base, "sessions")
	dir := filepath.Join(base, "context")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(base, "child.pid")
	contextKey := "pi-abort-eof-pipes-ctx-" + piRandomHex(6)

	var (
		sessionKeyMu     sync.Mutex
		sessionKey       string
		released         atomic.Int32
		heldWhenReleased atomic.Bool
	)
	profile := Profile{
		Program:    program,
		ContextKey: contextKey,
		AgentID:    "pi-abort-eof-pipes-agent-" + piRandomHex(6),
		Env: map[string]string{
			"GORACE":              "atexit_sleep_ms=0",
			piAbortFakeEnv:        "ack-abort-settle-eof-hold-pipes",
			piAbortFakePIDFileEnv: pidFile,
			piSessionRootKey:      root,
		},
		RetainProcessTemp: func() (func() error, error) {
			return func() error {
				sessionKeyMu.Lock()
				key := sessionKey
				sessionKeyMu.Unlock()
				if key != "" {
					if _, retiring, ok := residentEntryOf(piResidents, key); ok && retiring {
						heldWhenReleased.Store(true)
					}
				}
				released.Add(1)
				return nil
			}, nil
		},
	}
	t.Cleanup(func() {
		_, _ = StopParkedResidentsForContext(contextKey)
		if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
				if proc, findErr := os.FindProcess(pid); findErr == nil {
					_ = proc.Kill()
				}
			}
		}
	})

	rt, err := Open("pi", profile)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, err := piSessionIdentity(RunSpec{})
	if err != nil {
		t.Fatal(err)
	}
	sessionKeyMu.Lock()
	sessionKey = filepath.Join(root, sessionID)
	sessionKeyMu.Unlock()

	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)

	run, err := rt.Start(ctx, "run-held-pipes-after-eof-settle", RunSpec{
		Dir:             dir,
		AssignSessionID: sessionID,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForFirstTextEvent(t, run)

	cancelAt := time.Now()
	cancel(ErrUserStop)

	_, outcome := piCollect(t, run)
	cancelLatency := time.Since(cancelAt)
	budget := piAbortLatencyBudget()
	t.Logf("Run cancel ack-abort + EOF settle + 900ms held pipes latency: %v (budget=%v)", cancelLatency, budget)
	if cancelLatency >= budget {
		t.Fatalf("Run caller blocked too long (%v >= %v)", cancelLatency, budget)
	}
	if outcome.Status == statusCompleted {
		t.Fatalf("unconfirmed post-settlement cancel must NEVER report completed (outcome=%+v)", outcome)
	}
	if outcome.Status != piStatusCancelled {
		t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
	}
	if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
		t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
	}
	if released.Load() != 0 {
		t.Fatalf("releaseTemp ran prematurely while child still held pipes: %d", released.Load())
	}
	if _, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring {
		t.Fatalf("expected retiring entry while child still holds pipes, got retiring=%v ok=%v", retiring, ok)
	}

	reapDeadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(reapDeadline) {
		if released.Load() == 1 {
			if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if released.Load() != 1 {
		t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
	}
	if !heldWhenReleased.Load() {
		t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
	}
	if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
		t.Fatalf("expected retiring entry evicted after child exited, got proc=%v retiring=%v", gotProc, retiring)
	}

	time.Sleep(50 * time.Millisecond)
	if released.Load() != 1 {
		t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
	}
}

func TestInvokePiModelStreamingDelayedAckAbortBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name         string
		mode         string
		releaseDelay time.Duration
		reapExtra    time.Duration
	}{
		{
			name:         "delayed_110ms_ack_plus_900ms_held_pipes",
			mode:         "ack-abort-settle-eof-hold-pipes",
			releaseDelay: 0,
			reapExtra:    900 * time.Millisecond,
		},
		{
			name:         "delayed_110ms_ack_immediate_exit_plus_1s_slow_release_temp",
			mode:         "ack-abort-immediate-exit",
			releaseDelay: time.Second,
			reapExtra:    time.Second,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			workDir := t.TempDir()
			scratchDir := t.TempDir()
			pidFile := filepath.Join(t.TempDir(), "child.pid")
			stopRelease := make(chan struct{})
			t.Cleanup(func() {
				close(stopRelease)
				if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
			})

			var (
				releaseStarted   atomic.Bool
				released         atomic.Int32
				heldWhenReleased atomic.Bool
				cancelOnce       sync.Once
				cancelAtNano     atomic.Int64
			)
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)

			outcome, _, invokeErr := InvokePiModelStreaming(ctx, Profile{
				Program: program,
				Env: map[string]string{
					"GORACE":                 "atexit_sleep_ms=0",
					piAbortFakeEnv:           tc.mode,
					piAbortFakeAckDelayMsEnv: "110",
					piAbortFakePIDFileEnv:    pidFile,
				},
				RetainProcessTemp: func() (func() error, error) {
					return func() error {
						releaseStarted.Store(true)
						if tc.releaseDelay > 0 {
							timer := time.NewTimer(tc.releaseDelay)
							defer timer.Stop()
							select {
							case <-timer.C:
							case <-stopRelease:
							}
						}
						if _, retiring, ok := residentEntryOf(piResidents, scratchDir); ok && retiring {
							heldWhenReleased.Store(true)
						}
						released.Add(1)
						return nil
					}, nil
				},
			}, workDir, scratchDir, "", "", "localmodels-byok/test-model", "delayed-ack-abort", "", func(delta string) {
				if delta == "" {
					return
				}
				cancelOnce.Do(func() {
					cancelAtNano.Store(time.Now().UnixNano())
					cancel(ErrUserStop)
				})
			})
			returnedAt := time.Now()
			if invokeErr != nil {
				t.Fatalf("InvokePiModelStreaming err = %v", invokeErr)
			}
			cancelNano := cancelAtNano.Load()
			if cancelNano == 0 {
				t.Fatalf("expected onDelta to fire and cancel with ErrUserStop")
			}
			cancelLatency := returnedAt.Sub(time.Unix(0, cancelNano))
			budget := piUnreapedTurnAbortBudget()
			t.Logf("InvokePiModelStreaming %s latency: %v (budget=%v)", tc.name, cancelLatency, budget)
			if cancelLatency >= budget {
				t.Fatalf("caller blocked past single cancel deadline (%v >= %v)", cancelLatency, budget)
			}
			if outcome.Status == statusCompleted {
				t.Fatalf("unconfirmed delayed-ack cancel must NEVER report completed (outcome=%+v)", outcome)
			}
			if outcome.Status != piStatusCancelled {
				t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
			}
			if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
				t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
			}
			if released.Load() != 0 {
				t.Fatalf("releaseTemp completed prematurely before background cleanup finished: %d", released.Load())
			}
			if _, retiring, ok := residentEntryOf(piResidents, scratchDir); !ok || !retiring {
				t.Fatalf("expected retiring entry while background cleanup is still pending, got retiring=%v ok=%v", retiring, ok)
			}

			reapDeadline := time.Now().Add(tc.reapExtra + 3*time.Second)
			for time.Now().Before(reapDeadline) {
				if released.Load() == 1 {
					if _, _, ok := residentEntryOf(piResidents, scratchDir); !ok {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			if !releaseStarted.Load() || released.Load() != 1 {
				t.Fatalf("releaseTemp call count = %d (started=%v), want 1", released.Load(), releaseStarted.Load())
			}
			if !heldWhenReleased.Load() {
				t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
			}
			if gotProc, retiring, ok := residentEntryOf(piResidents, scratchDir); ok {
				t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
			}

			time.Sleep(50 * time.Millisecond)
			if released.Load() != 1 {
				t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
			}
		})
	}
}

func TestPiAbortRunDelayedAckAbortBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name         string
		mode         string
		releaseDelay time.Duration
		reapExtra    time.Duration
	}{
		{
			name:         "delayed_110ms_ack_plus_900ms_held_pipes",
			mode:         "ack-abort-settle-eof-hold-pipes",
			releaseDelay: 0,
			reapExtra:    900 * time.Millisecond,
		},
		{
			name:         "delayed_110ms_ack_immediate_exit_plus_1s_slow_release_temp",
			mode:         "ack-abort-immediate-exit",
			releaseDelay: time.Second,
			reapExtra:    time.Second,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			base := t.TempDir()
			root := filepath.Join(base, "sessions")
			dir := filepath.Join(base, "context")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			pidFile := filepath.Join(base, "child.pid")
			contextKey := "pi-abort-delayed-ack-ctx-" + piRandomHex(6)
			stopRelease := make(chan struct{})

			var (
				sessionKeyMu     sync.Mutex
				sessionKey       string
				releaseStarted   atomic.Bool
				released         atomic.Int32
				heldWhenReleased atomic.Bool
			)
			profile := Profile{
				Program:    program,
				ContextKey: contextKey,
				AgentID:    "pi-abort-delayed-ack-agent-" + piRandomHex(6),
				Env: map[string]string{
					"GORACE":                 "atexit_sleep_ms=0",
					piAbortFakeEnv:           tc.mode,
					piAbortFakeAckDelayMsEnv: "110",
					piAbortFakePIDFileEnv:    pidFile,
					piSessionRootKey:         root,
				},
				RetainProcessTemp: func() (func() error, error) {
					return func() error {
						releaseStarted.Store(true)
						if tc.releaseDelay > 0 {
							timer := time.NewTimer(tc.releaseDelay)
							defer timer.Stop()
							select {
							case <-timer.C:
							case <-stopRelease:
							}
						}
						sessionKeyMu.Lock()
						key := sessionKey
						sessionKeyMu.Unlock()
						if key != "" {
							if _, retiring, ok := residentEntryOf(piResidents, key); ok && retiring {
								heldWhenReleased.Store(true)
							}
						}
						released.Add(1)
						return nil
					}, nil
				},
			}
			t.Cleanup(func() {
				close(stopRelease)
				_, _ = StopParkedResidentsForContext(contextKey)
				if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
			})

			rt, err := Open("pi", profile)
			if err != nil {
				t.Fatal(err)
			}
			sessionID, err := piSessionIdentity(RunSpec{})
			if err != nil {
				t.Fatal(err)
			}
			sessionKeyMu.Lock()
			sessionKey = filepath.Join(root, sessionID)
			sessionKeyMu.Unlock()

			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)

			run, err := rt.Start(ctx, "run-delayed-ack-abort", RunSpec{
				Dir:             dir,
				AssignSessionID: sessionID,
			})
			if err != nil {
				t.Fatal(err)
			}
			waitForFirstTextEvent(t, run)

			cancelAt := time.Now()
			cancel(ErrUserStop)

			_, outcome := piCollect(t, run)
			cancelLatency := time.Since(cancelAt)
			budget := piUnreapedTurnAbortBudget()
			t.Logf("Run %s latency: %v (budget=%v)", tc.name, cancelLatency, budget)
			if cancelLatency >= budget {
				t.Fatalf("Run caller blocked past single cancel deadline (%v >= %v)", cancelLatency, budget)
			}
			if outcome.Status == statusCompleted {
				t.Fatalf("unconfirmed delayed-ack cancel must NEVER report completed (outcome=%+v)", outcome)
			}
			if outcome.Status != piStatusCancelled {
				t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
			}
			if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
				t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
			}
			if released.Load() != 0 {
				t.Fatalf("releaseTemp completed prematurely before background cleanup finished: %d", released.Load())
			}
			if _, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring {
				t.Fatalf("expected retiring entry while background cleanup is still pending, got retiring=%v ok=%v", retiring, ok)
			}

			reapDeadline := time.Now().Add(tc.reapExtra + 3*time.Second)
			for time.Now().Before(reapDeadline) {
				if released.Load() == 1 {
					if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			if !releaseStarted.Load() || released.Load() != 1 {
				t.Fatalf("releaseTemp call count = %d (started=%v), want 1", released.Load(), releaseStarted.Load())
			}
			if !heldWhenReleased.Load() {
				t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
			}
			if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
				t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
			}

			time.Sleep(50 * time.Millisecond)
			if released.Load() != 1 {
				t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
			}
		})
	}
}

func TestPiDetachedReaperEPERMRetiringFinalizationSingleWaitEmpty(t *testing.T) {
	piEnableResidency(t, DefaultResidentCap)

	t.Run("first_wait_empty_true_skips_redundant_second_probe", func(t *testing.T) {
		cmd := &exec.Cmd{}
		var (
			budgetsMu sync.Mutex
			budgets   []time.Duration
		)
		treeStub := func(target *exec.Cmd, budget time.Duration) bool {
			if target != cmd {
				return true
			}
			budgetsMu.Lock()
			budgets = append(budgets, budget)
			budgetsMu.Unlock()
			return true
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return syscall.EPERM }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = stdinR.Close()
			_ = stdinW.Close()
		}()
		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)
		exited := make(chan struct{})
		var exitOnce sync.Once
		closeExited := func() { exitOnce.Do(func() { close(exited) }) }
		t.Cleanup(closeExited)

		sessionKey := filepath.Join(t.TempDir(), "eperm-single-wait-empty-session")
		contextKey := "pi-eperm-single-wait-empty-ctx-" + piRandomHex(6)

		var (
			released         atomic.Int32
			heldWhenReleased atomic.Bool
			proc             *piProcess
		)
		proc = &piProcess{
			cmd:        cmd,
			sessionID:  "pi-eperm-single-wait-empty",
			stdin:      stdinW,
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok && retiring && gotProc == proc {
					heldWhenReleased.Store(true)
				}
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-eperm-single-wait"})
		t.Cleanup(func() {
			closeExited()
			piResidents.forget(proc)
		})

		// First urgent stop fails with EPERM while exited is still open, so
		// stopTreeUrgent returns false before calling piTreeGone and starts the
		// detached reaper blocked on <-p.exited.
		if confirmed := proc.stopAfterAbort(); confirmed {
			t.Fatalf("expected stopAfterAbort to return unconfirmed while exited is open under EPERM")
		}
		piResidents.hold(proc)
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring || gotProc != proc {
			t.Fatalf("expected proc held retiring, got proc=%v retiring=%v ok=%v", gotProc, retiring, ok)
		}

		// Close exited so the detached reaper invokes WaitEmpty once, sees true,
		// and proceeds directly to serialized finalization without a second wait.
		closeExited()

		reapDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		if !proc.res.isConfirmedStopped() {
			t.Fatalf("expected detached reaper to confirm stop after first WaitEmpty returned true")
		}
		if released.Load() != 1 {
			t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
		}
		if !heldWhenReleased.Load() {
			t.Fatalf("expected retiring entry to remain held until releaseTemp ran")
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
			t.Fatalf("expected retiring entry evicted after finalization, got proc=%v retiring=%v", gotProc, retiring)
		}

		budgetsMu.Lock()
		gotBudgets := append([]time.Duration(nil), budgets...)
		budgetsMu.Unlock()
		if len(gotBudgets) != 1 || gotBudgets[0] != piGroupGrace {
			t.Fatalf("WaitEmpty calls = %v, want exactly 1 call with budget %v (no redundant second wait)", gotBudgets, piGroupGrace)
		}
	})

	t.Run("first_wait_empty_true_serializes_after_inflight_stop_without_second_probe", func(t *testing.T) {
		cmd := &exec.Cmd{}
		inFlightEntered := make(chan struct{})
		releaseInFlight := make(chan struct{})
		var (
			budgetsMu sync.Mutex
			budgets   []time.Duration
		)
		treeStub := func(target *exec.Cmd, budget time.Duration) bool {
			if target != cmd {
				return true
			}
			budgetsMu.Lock()
			budgets = append(budgets, budget)
			budgetsMu.Unlock()
			return true
		}
		prevTree := piTreeCheck.Swap(&treeStub)
		t.Cleanup(func() { piTreeCheck.Store(prevTree) })

		signalStub := func(_ *exec.Cmd, _ syscall.Signal) error { return syscall.EPERM }
		prevSig := piAbortSignal.Swap(&signalStub)
		t.Cleanup(func() { piAbortSignal.Store(prevSig) })

		closed := make(chan struct{})
		close(closed)
		stderrDone := make(chan struct{})
		close(stderrDone)
		exited := make(chan struct{})
		close(exited)

		sessionKey := filepath.Join(t.TempDir(), "eperm-inflight-single-wait-session")
		contextKey := "pi-eperm-inflight-single-wait-ctx-" + piRandomHex(6)

		var (
			released         atomic.Int32
			heldWhenReleased atomic.Bool
			proc             *piProcess
		)
		proc = &piProcess{
			cmd:        cmd,
			sessionID:  "pi-eperm-inflight-single-wait",
			closed:     closed,
			stderrDone: stderrDone,
			exited:     exited,
			pending:    map[string]chan piReply{},
			releaseTemp: func() error {
				if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok && retiring && gotProc == proc {
					heldWhenReleased.Store(true)
				}
				released.Add(1)
				return nil
			},
		}
		proc.res.bind(sessionKey, Profile{ContextKey: contextKey, AgentID: "agent-eperm-inflight-wait"})
		t.Cleanup(func() {
			select {
			case <-releaseInFlight:
			default:
				close(releaseInFlight)
			}
			piResidents.forget(proc)
		})

		inFlightDone := make(chan bool, 1)
		go func() {
			inFlightDone <- proc.res.stop(func() bool {
				close(inFlightEntered)
				<-releaseInFlight
				return false
			})
		}()
		<-inFlightEntered

		// Hold proc retiring, which starts the detached reaper while an in-flight
		// stop holds r.inFlight.
		piResidents.hold(proc)

		waitDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(waitDeadline) {
			budgetsMu.Lock()
			n := len(budgets)
			budgetsMu.Unlock()
			if n >= 1 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}

		// While the in-flight stop is still blocked, serialized finalization must
		// NOT run releaseTemp or evict the retiring entry yet.
		time.Sleep(30 * time.Millisecond)
		if released.Load() != 0 {
			t.Fatalf("releaseTemp ran while in-flight stop still held r.inFlight: %d", released.Load())
		}
		if _, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring {
			t.Fatalf("expected retiring entry to remain held while in-flight stop runs, got retiring=%v ok=%v", retiring, ok)
		}

		// Finish the in-flight stop as unconfirmed; finalizeConfirmed must serialize
		// releaseTemp, confirm stop, and evict the retiring entry with only 1 WaitEmpty.
		close(releaseInFlight)
		<-inFlightDone

		reapDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(reapDeadline) {
			if proc.res.isConfirmedStopped() && released.Load() == 1 {
				if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		if !proc.res.isConfirmedStopped() || released.Load() != 1 || !heldWhenReleased.Load() {
			t.Fatalf("serialized finalization incomplete: confirmed=%v released=%d heldWhenReleased=%v",
				proc.res.isConfirmedStopped(), released.Load(), heldWhenReleased.Load())
		}
		if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
			t.Fatalf("expected retiring entry evicted after serialized finalization, got proc=%v retiring=%v", gotProc, retiring)
		}

		budgetsMu.Lock()
		gotBudgets := append([]time.Duration(nil), budgets...)
		budgetsMu.Unlock()
		if len(gotBudgets) != 1 || gotBudgets[0] != piGroupGrace {
			t.Fatalf("WaitEmpty calls = %v, want exactly 1 call with budget %v (no redundant second wait)", gotBudgets, piGroupGrace)
		}
	})
}

func waitForAbortMarkerFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for marker file %s", path)
}

func TestInvokePiModelStreamingQueuedPromptClearQueueBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name              string
		clearQueueDelayMs string
		expectUnconfirmed bool
		reapWaitExtra     time.Duration
	}{
		{
			name:              "delayed_110ms_clear_queue_ack_plus_900ms_held_pipes",
			clearQueueDelayMs: "110",
			expectUnconfirmed: true,
			reapWaitExtra:     900 * time.Millisecond,
		},
		{
			name:              "hung_900ms_clear_queue_ack",
			clearQueueDelayMs: "900",
			expectUnconfirmed: false,
			reapWaitExtra:     900 * time.Millisecond,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			workDir := t.TempDir()
			scratchDir := t.TempDir()
			markerDir := t.TempDir()
			pidFile := filepath.Join(markerDir, "child.pid")
			enteredFile := filepath.Join(markerDir, "clear-queue.entered")
			cancelFile := filepath.Join(markerDir, "clear-queue.cancel")
			t.Cleanup(func() {
				_ = os.WriteFile(cancelFile, []byte("cleanup"), 0o600)
				if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
			})

			var (
				released         atomic.Int32
				heldWhenReleased atomic.Bool
			)
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)

			type invokeResult struct {
				outcome    Outcome
				err        error
				returnedAt time.Time
			}
			doneCh := make(chan invokeResult, 1)
			go func() {
				outcome, _, invokeErr := InvokePiModelStreaming(ctx, Profile{
					Program: program,
					Env: map[string]string{
						"GORACE":                            "atexit_sleep_ms=0",
						piAbortFakeEnv:                      "queued-prompt-clear-queue-hold-pipes",
						piAbortFakeClearQueueDelayMsEnv:     tc.clearQueueDelayMs,
						piAbortFakeClearQueueEnteredFileEnv: enteredFile,
						piAbortFakeClearQueueCancelFileEnv:  cancelFile,
						piAbortFakePIDFileEnv:               pidFile,
					},
					RetainProcessTemp: func() (func() error, error) {
						return func() error {
							if _, retiring, ok := residentEntryOf(piResidents, scratchDir); ok && retiring {
								heldWhenReleased.Store(true)
							}
							released.Add(1)
							return nil
						}, nil
					},
				}, workDir, scratchDir, "", "", "localmodels-byok/test-model", "queued-clear-queue", "", nil)
				doneCh <- invokeResult{outcome: outcome, err: invokeErr, returnedAt: time.Now()}
			}()

			waitForAbortMarkerFile(t, enteredFile)
			if err := os.WriteFile(cancelFile, []byte("cancel"), 0o600); err != nil {
				t.Fatal(err)
			}
			cancelAt := time.Now()
			cancel(ErrUserStop)

			res := <-doneCh
			if res.err != nil {
				t.Fatalf("InvokePiModelStreaming err = %v", res.err)
			}
			cancelLatency := res.returnedAt.Sub(cancelAt)
			budget := piUnreapedTurnAbortBudget()
			t.Logf("InvokePiModelStreaming %s latency: %v (budget=%v, confirmed=%v, status=%s)",
				tc.name, cancelLatency, budget, res.outcome.ExitConfirmed, res.outcome.Status)
			if cancelLatency >= budget {
				t.Fatalf("caller blocked past single cancel deadline (%v >= %v)", cancelLatency, budget)
			}
			if res.outcome.Status == statusCompleted {
				t.Fatalf("queued prompt cancelled during clear_queue must NEVER report completed (outcome=%+v)", res.outcome)
			}
			if tc.expectUnconfirmed {
				if res.outcome.ExitConfirmed || !res.outcome.ExitUnconfirmed {
					t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", res.outcome)
				}
				if released.Load() != 0 {
					t.Fatalf("releaseTemp ran prematurely while held pipes were still open: %d", released.Load())
				}
				if _, retiring, ok := residentEntryOf(piResidents, scratchDir); !ok || !retiring {
					t.Fatalf("expected retiring entry while held pipes cleanup is pending, got retiring=%v ok=%v", retiring, ok)
				}
			}

			reapDeadline := time.Now().Add(tc.reapWaitExtra + 3*time.Second)
			for time.Now().Before(reapDeadline) {
				if released.Load() == 1 {
					if _, _, ok := residentEntryOf(piResidents, scratchDir); !ok {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			if released.Load() != 1 {
				t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
			}
			if tc.expectUnconfirmed && !heldWhenReleased.Load() {
				t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
			}
			if gotProc, retiring, ok := residentEntryOf(piResidents, scratchDir); ok {
				t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
			}

			time.Sleep(50 * time.Millisecond)
			if released.Load() != 1 {
				t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
			}
		})
	}
}

func TestPiAbortRunQueuedPromptClearQueueBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name              string
		clearQueueDelayMs string
		expectUnconfirmed bool
		reapWaitExtra     time.Duration
	}{
		{
			name:              "delayed_110ms_clear_queue_ack_plus_900ms_held_pipes",
			clearQueueDelayMs: "110",
			expectUnconfirmed: true,
			reapWaitExtra:     900 * time.Millisecond,
		},
		{
			name:              "hung_900ms_clear_queue_ack",
			clearQueueDelayMs: "900",
			expectUnconfirmed: false,
			reapWaitExtra:     900 * time.Millisecond,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			base := t.TempDir()
			root := filepath.Join(base, "sessions")
			dir := filepath.Join(base, "context")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			pidFile := filepath.Join(base, "child.pid")
			enteredFile := filepath.Join(base, "clear-queue.entered")
			cancelFile := filepath.Join(base, "clear-queue.cancel")
			contextKey := "pi-abort-queued-clear-ctx-" + piRandomHex(6)

			var (
				sessionKeyMu     sync.Mutex
				sessionKey       string
				released         atomic.Int32
				heldWhenReleased atomic.Bool
			)
			profile := Profile{
				Program:    program,
				ContextKey: contextKey,
				AgentID:    "pi-abort-queued-clear-agent-" + piRandomHex(6),
				Env: map[string]string{
					"GORACE":                            "atexit_sleep_ms=0",
					piAbortFakeEnv:                      "queued-prompt-clear-queue-hold-pipes",
					piAbortFakeClearQueueDelayMsEnv:     tc.clearQueueDelayMs,
					piAbortFakeClearQueueEnteredFileEnv: enteredFile,
					piAbortFakeClearQueueCancelFileEnv:  cancelFile,
					piAbortFakePIDFileEnv:               pidFile,
					piSessionRootKey:                    root,
				},
				RetainProcessTemp: func() (func() error, error) {
					return func() error {
						sessionKeyMu.Lock()
						key := sessionKey
						sessionKeyMu.Unlock()
						if key != "" {
							if _, retiring, ok := residentEntryOf(piResidents, key); ok && retiring {
								heldWhenReleased.Store(true)
							}
						}
						released.Add(1)
						return nil
					}, nil
				},
			}
			t.Cleanup(func() {
				_ = os.WriteFile(cancelFile, []byte("cleanup"), 0o600)
				_, _ = StopParkedResidentsForContext(contextKey)
				if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
			})

			rt, err := Open("pi", profile)
			if err != nil {
				t.Fatal(err)
			}
			sessionID, err := piSessionIdentity(RunSpec{})
			if err != nil {
				t.Fatal(err)
			}
			sessionKeyMu.Lock()
			sessionKey = filepath.Join(root, sessionID)
			sessionKeyMu.Unlock()

			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)

			run, err := rt.Start(ctx, "run-queued-clear-queue", RunSpec{
				Dir:             dir,
				AssignSessionID: sessionID,
			})
			if err != nil {
				t.Fatal(err)
			}

			waitForAbortMarkerFile(t, enteredFile)
			if err := os.WriteFile(cancelFile, []byte("cancel"), 0o600); err != nil {
				t.Fatal(err)
			}
			cancelAt := time.Now()
			cancel(ErrUserStop)

			_, outcome := piCollect(t, run)
			cancelLatency := time.Since(cancelAt)
			budget := piUnreapedTurnAbortBudget()
			t.Logf("Run %s latency: %v (budget=%v, confirmed=%v, status=%s)",
				tc.name, cancelLatency, budget, outcome.ExitConfirmed, outcome.Status)
			if cancelLatency >= budget {
				t.Fatalf("Run caller blocked past single cancel deadline (%v >= %v)", cancelLatency, budget)
			}
			if outcome.Status == statusCompleted {
				t.Fatalf("queued prompt cancelled during clear_queue must NEVER report completed (outcome=%+v)", outcome)
			}
			if tc.expectUnconfirmed {
				if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
					t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
				}
				if released.Load() != 0 {
					t.Fatalf("releaseTemp ran prematurely while held pipes were still open: %d", released.Load())
				}
				if _, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring {
					t.Fatalf("expected retiring entry while held pipes cleanup is pending, got retiring=%v ok=%v", retiring, ok)
				}
			}

			reapDeadline := time.Now().Add(tc.reapWaitExtra + 3*time.Second)
			for time.Now().Before(reapDeadline) {
				if released.Load() == 1 {
					if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			if released.Load() != 1 {
				t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
			}
			if tc.expectUnconfirmed && !heldWhenReleased.Load() {
				t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
			}
			if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
				t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
			}

			time.Sleep(50 * time.Millisecond)
			if released.Load() != 1 {
				t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
			}
		})
	}
}

func TestInvokePiModelStreamingPlainCancel150msAbortAckHeldPipesBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	piEnableResidency(t, DefaultResidentCap)

	workDir := t.TempDir()
	scratchDir := t.TempDir()
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	t.Cleanup(func() {
		if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
				if proc, findErr := os.FindProcess(pid); findErr == nil {
					_ = proc.Kill()
				}
			}
		}
	})

	var (
		released         atomic.Int32
		heldWhenReleased atomic.Bool
		cancelOnce       sync.Once
		cancelAtNano     atomic.Int64
	)
	// Plain context.WithCancel (not ErrUserStop) must still honor one immutable
	// cancel deadline without resetting teardown after a 150ms abort ACK.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	outcome, _, invokeErr := InvokePiModelStreaming(ctx, Profile{
		Program: program,
		Env: map[string]string{
			"GORACE":                 "atexit_sleep_ms=0",
			piAbortFakeEnv:           "ack-abort-settle-eof-hold-pipes",
			piAbortFakeAckDelayMsEnv: "150",
			piAbortFakePIDFileEnv:    pidFile,
		},
		RetainProcessTemp: func() (func() error, error) {
			return func() error {
				if _, retiring, ok := residentEntryOf(piResidents, scratchDir); ok && retiring {
					heldWhenReleased.Store(true)
				}
				released.Add(1)
				return nil
			}, nil
		},
	}, workDir, scratchDir, "", "", "localmodels-byok/test-model", "plain-cancel-150ms-ack", "", func(delta string) {
		if delta == "" {
			return
		}
		cancelOnce.Do(func() {
			cancelAtNano.Store(time.Now().UnixNano())
			cancel()
		})
	})
	returnedAt := time.Now()
	if invokeErr != nil {
		t.Fatalf("InvokePiModelStreaming err = %v", invokeErr)
	}
	cancelNano := cancelAtNano.Load()
	if cancelNano == 0 {
		t.Fatalf("expected onDelta to fire and cancel context")
	}
	cancelLatency := returnedAt.Sub(time.Unix(0, cancelNano))
	budget := piUnreapedTurnAbortBudget()
	t.Logf("InvokePiModelStreaming plain cancel + 150ms abort ACK + 900ms held pipes latency: %v (budget=%v)",
		cancelLatency, budget)
	if cancelLatency >= budget {
		t.Fatalf("plain cancel blocked past single cancel deadline (%v >= %v)", cancelLatency, budget)
	}
	if outcome.Status == statusCompleted {
		t.Fatalf("unconfirmed plain cancel must NEVER report completed (outcome=%+v)", outcome)
	}
	if outcome.Status != piStatusCancelled {
		t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
	}
	if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
		t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
	}
	if released.Load() != 0 {
		t.Fatalf("releaseTemp completed prematurely before background cleanup finished: %d", released.Load())
	}
	if _, retiring, ok := residentEntryOf(piResidents, scratchDir); !ok || !retiring {
		t.Fatalf("expected retiring entry while background cleanup is pending, got retiring=%v ok=%v", retiring, ok)
	}

	reapDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(reapDeadline) {
		if released.Load() == 1 {
			if _, _, ok := residentEntryOf(piResidents, scratchDir); !ok {
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if released.Load() != 1 {
		t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
	}
	if !heldWhenReleased.Load() {
		t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
	}
	if gotProc, retiring, ok := residentEntryOf(piResidents, scratchDir); ok {
		t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
	}

	time.Sleep(50 * time.Millisecond)
	if released.Load() != 1 {
		t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
	}
}

func TestPiAbortRunPlainCancel150msAbortAckHeldPipesBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	piEnableResidency(t, DefaultResidentCap)

	base := t.TempDir()
	root := filepath.Join(base, "sessions")
	dir := filepath.Join(base, "context")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(base, "child.pid")
	contextKey := "pi-abort-plain-150ms-ctx-" + piRandomHex(6)

	var (
		sessionKeyMu     sync.Mutex
		sessionKey       string
		released         atomic.Int32
		heldWhenReleased atomic.Bool
	)
	profile := Profile{
		Program:    program,
		ContextKey: contextKey,
		AgentID:    "pi-abort-plain-150ms-agent-" + piRandomHex(6),
		Env: map[string]string{
			"GORACE":                 "atexit_sleep_ms=0",
			piAbortFakeEnv:           "ack-abort-settle-eof-hold-pipes",
			piAbortFakeAckDelayMsEnv: "150",
			piAbortFakePIDFileEnv:    pidFile,
			piSessionRootKey:         root,
		},
		RetainProcessTemp: func() (func() error, error) {
			return func() error {
				sessionKeyMu.Lock()
				key := sessionKey
				sessionKeyMu.Unlock()
				if key != "" {
					if _, retiring, ok := residentEntryOf(piResidents, key); ok && retiring {
						heldWhenReleased.Store(true)
					}
				}
				released.Add(1)
				return nil
			}, nil
		},
	}
	t.Cleanup(func() {
		_, _ = StopParkedResidentsForContext(contextKey)
		if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
				if proc, findErr := os.FindProcess(pid); findErr == nil {
					_ = proc.Kill()
				}
			}
		}
	})

	rt, err := Open("pi", profile)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, err := piSessionIdentity(RunSpec{})
	if err != nil {
		t.Fatal(err)
	}
	sessionKeyMu.Lock()
	sessionKey = filepath.Join(root, sessionID)
	sessionKeyMu.Unlock()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	run, err := rt.Start(ctx, "run-plain-cancel-150ms-ack", RunSpec{
		Dir:             dir,
		AssignSessionID: sessionID,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForFirstTextEvent(t, run)

	cancelAt := time.Now()
	cancel()

	_, outcome := piCollect(t, run)
	cancelLatency := time.Since(cancelAt)
	budget := piUnreapedTurnAbortBudget()
	t.Logf("Run plain cancel + 150ms abort ACK + 900ms held pipes latency: %v (budget=%v)",
		cancelLatency, budget)
	if cancelLatency >= budget {
		t.Fatalf("Run plain cancel blocked past single cancel deadline (%v >= %v)", cancelLatency, budget)
	}
	if outcome.Status == statusCompleted {
		t.Fatalf("unconfirmed plain cancel must NEVER report completed (outcome=%+v)", outcome)
	}
	if outcome.Status != piStatusCancelled {
		t.Fatalf("status = %q, want %q (outcome=%+v)", outcome.Status, piStatusCancelled, outcome)
	}
	if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
		t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
	}
	if released.Load() != 0 {
		t.Fatalf("releaseTemp completed prematurely before background cleanup finished: %d", released.Load())
	}
	if _, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring {
		t.Fatalf("expected retiring entry while background cleanup is pending, got retiring=%v ok=%v", retiring, ok)
	}

	reapDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(reapDeadline) {
		if released.Load() == 1 {
			if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if released.Load() != 1 {
		t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
	}
	if !heldWhenReleased.Load() {
		t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
	}
	if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
		t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
	}

	time.Sleep(50 * time.Millisecond)
	if released.Load() != 1 {
		t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
	}
}

func TestPiAbortRunCancelDuringPostSettleParkProbeBounded(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name         string
		userStop     bool
		releaseDelay time.Duration
	}{
		{
			name:         "user_stop_during_900ms_park_probe",
			userStop:     true,
			releaseDelay: 0,
		},
		{
			name:         "plain_cancel_during_900ms_park_probe",
			userStop:     false,
			releaseDelay: 0,
		},
		{
			name:         "user_stop_during_900ms_park_probe_with_1s_slow_release_temp",
			userStop:     true,
			releaseDelay: time.Second,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			piEnableResidency(t, DefaultResidentCap)

			base := t.TempDir()
			root := filepath.Join(base, "sessions")
			dir := filepath.Join(base, "context")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			pidFile := filepath.Join(base, "child.pid")
			enteredFile := filepath.Join(base, "park-probe.entered")
			contextKey := "pi-abort-park-probe-ctx-" + piRandomHex(6)
			stopRelease := make(chan struct{})

			var (
				sessionKeyMu     sync.Mutex
				sessionKey       string
				releaseStarted   atomic.Bool
				released         atomic.Int32
				heldWhenReleased atomic.Bool
			)
			profile := Profile{
				Program:    program,
				ContextKey: contextKey,
				AgentID:    "pi-abort-park-probe-agent-" + piRandomHex(6),
				Env: map[string]string{
					"GORACE":                           "atexit_sleep_ms=0",
					piAbortFakeEnv:                     "park-probe-slow-get-state",
					piAbortFakeParkProbeDelayMsEnv:     "900",
					piAbortFakeParkProbeEnteredFileEnv: enteredFile,
					piAbortFakePIDFileEnv:              pidFile,
					piSessionRootKey:                   root,
				},
				RetainProcessTemp: func() (func() error, error) {
					return func() error {
						releaseStarted.Store(true)
						if tc.releaseDelay > 0 {
							timer := time.NewTimer(tc.releaseDelay)
							defer timer.Stop()
							select {
							case <-timer.C:
							case <-stopRelease:
							}
						}
						sessionKeyMu.Lock()
						key := sessionKey
						sessionKeyMu.Unlock()
						if key != "" {
							if _, retiring, ok := residentEntryOf(piResidents, key); ok && retiring {
								heldWhenReleased.Store(true)
							}
						}
						released.Add(1)
						return nil
					}, nil
				},
			}
			t.Cleanup(func() {
				close(stopRelease)
				_, _ = StopParkedResidentsForContext(contextKey)
				if rawPID, readErr := os.ReadFile(pidFile); readErr == nil {
					if pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID))); convErr == nil && pid > 0 {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
						}
					}
				}
			})

			rt, err := Open("pi", profile)
			if err != nil {
				t.Fatal(err)
			}
			sessionID, err := piSessionIdentity(RunSpec{})
			if err != nil {
				t.Fatal(err)
			}
			sessionKeyMu.Lock()
			sessionKey = filepath.Join(root, sessionID)
			sessionKeyMu.Unlock()

			var (
				ctx    context.Context
				doStop func()
			)
			if tc.userStop {
				cctx, cancelCause := context.WithCancelCause(t.Context())
				ctx = cctx
				defer cancelCause(nil)
				doStop = func() { cancelCause(ErrUserStop) }
			} else {
				cctx, cancelPlain := context.WithCancel(t.Context())
				ctx = cctx
				defer cancelPlain()
				doStop = cancelPlain
			}

			run, err := rt.Start(ctx, "run-park-probe-cancel", RunSpec{
				Dir:             dir,
				AssignSessionID: sessionID,
			})
			if err != nil {
				t.Fatal(err)
			}

			waitForAbortMarkerFile(t, enteredFile)
			cancelAt := time.Now()
			doStop()

			_, outcome := piCollect(t, run)
			cancelLatency := time.Since(cancelAt)
			budget := piUnreapedTurnAbortBudget()
			t.Logf("Run %s latency: %v (budget=%v, confirmed=%v, parked=%v, status=%s)",
				tc.name, cancelLatency, budget, outcome.ExitConfirmed, outcome.Parked, outcome.Status)
			if cancelLatency >= budget {
				t.Fatalf("Run cancel during park probe blocked too long (%v >= %v)", cancelLatency, budget)
			}
			if outcome.Parked {
				t.Fatalf("cancelled Run during park probe must not park resident (outcome=%+v)", outcome)
			}
			if tc.releaseDelay == 0 {
				if !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
					t.Fatalf("expected ExitConfirmed=true after park probe cancel, got %+v", outcome)
				}
				if released.Load() != 1 {
					t.Fatalf("releaseTemp call count = %d, want 1", released.Load())
				}
				if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
					t.Fatalf("expected no resident entry after park probe cancel teardown, got proc=%v retiring=%v", gotProc, retiring)
				}
			} else {
				if outcome.Status == statusCompleted {
					t.Fatalf("unconfirmed slow releaseTemp after park probe cancel must NEVER report completed (outcome=%+v)", outcome)
				}
				if outcome.ExitConfirmed || !outcome.ExitUnconfirmed {
					t.Fatalf("expected ExitConfirmed=false ExitUnconfirmed=true, got %+v", outcome)
				}
				if released.Load() != 0 {
					t.Fatalf("releaseTemp completed prematurely before slow release finished: %d", released.Load())
				}
				if _, retiring, ok := residentEntryOf(piResidents, sessionKey); !ok || !retiring {
					t.Fatalf("expected retiring entry while slow releaseTemp is pending, got retiring=%v ok=%v", retiring, ok)
				}
				reapDeadline := time.Now().Add(tc.releaseDelay + 3*time.Second)
				for time.Now().Before(reapDeadline) {
					if released.Load() == 1 {
						if _, _, ok := residentEntryOf(piResidents, sessionKey); !ok {
							break
						}
					}
					time.Sleep(10 * time.Millisecond)
				}
				if !releaseStarted.Load() || released.Load() != 1 {
					t.Fatalf("releaseTemp call count = %d (started=%v), want 1", released.Load(), releaseStarted.Load())
				}
				if !heldWhenReleased.Load() {
					t.Fatalf("expected retiring entry to remain held until releaseTemp finished")
				}
				if gotProc, retiring, ok := residentEntryOf(piResidents, sessionKey); ok {
					t.Fatalf("expected retiring entry evicted after cleanup finished, got proc=%v retiring=%v", gotProc, retiring)
				}
			}

			time.Sleep(50 * time.Millisecond)
			if released.Load() != 1 {
				t.Fatalf("releaseTemp called %d times after completion, want exactly 1", released.Load())
			}
		})
	}
}
