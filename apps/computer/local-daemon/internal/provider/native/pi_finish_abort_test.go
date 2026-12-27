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
	piAbortFakeEnv            = "NATIVE_PI_ABORT_FAKE"
	piAbortFakeUpstreamEnv    = "PI_ABORT_FAKE_UPSTREAM_URL"
	piAbortFakePIDFileEnv     = "PI_ABORT_FAKE_PID_FILE"
	piAbortFakeSigtermFileEnv = "PI_ABORT_FAKE_SIGTERM_FILE"
)

func init() {
	if mode := os.Getenv(piAbortFakeEnv); mode != "" {
		os.Exit(piAbortFakeMain(mode, os.Args[1:]))
	}
}

func piAbortFakeMain(mode string, args []string) int {
	if pidFile := os.Getenv(piAbortFakePIDFileEnv); pidFile != "" {
		_ = os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())), 0o600)
	}
	if mode == "stalled-ignore-sigterm" {
		signal.Ignore(syscall.SIGTERM)
	}
	var sigtermCh chan os.Signal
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

	upstreamURL := os.Getenv(piAbortFakeUpstreamEnv)

	var (
		streamMu     sync.Mutex
		streamCancel context.CancelFunc
		streamDone   chan struct{}
		turnCount    int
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
			if mode == "stalled-ignore-abort" || mode == "stalled-ignore-sigterm" || mode == "model-session-stalled" {
				// Simulate a child that ignores stdin EOF while holding the upstream socket open.
				select {}
			}
			if mode == "settle-in-grace" {
				// Emit a normal agent_settled inside the 50ms abort exit grace window,
				// then take longer than piAbortExitWait+piAbortTermWait before exiting
				// cleanly on stdin EOF so any erroneous SIGTERM/SIGKILL is caught.
				time.Sleep(15 * time.Millisecond)
				emitAssistantEnd("settled-in-grace", "stop", "")
				send(map[string]any{"type": "agent_end"})
				send(map[string]any{"type": "agent_settled", "aborted": false})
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
			reply(cmd.ID, cmd.Type, map[string]any{
				"steering": []string{},
				"followUp": []string{},
			})
		case "abort":
			if mode == "stalled-ignore-abort" || mode == "stalled-ignore-sigterm" || mode == "model-session-stalled" || mode == "settle-in-grace" {
				continue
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
			reply(cmd.ID, cmd.Type, map[string]any{"disposition": "started"})
			switch mode {
			case "settle-in-grace":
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
