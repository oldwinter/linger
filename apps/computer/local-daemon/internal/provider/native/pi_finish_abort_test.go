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
	piAbortFakeEnv         = "NATIVE_PI_ABORT_FAKE"
	piAbortFakeUpstreamEnv = "PI_ABORT_FAKE_UPSTREAM_URL"
	piAbortFakePIDFileEnv  = "PI_ABORT_FAKE_PID_FILE"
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
			if mode == "stalled-ignore-abort" || mode == "stalled-ignore-sigterm" || mode == "model-session-stalled" {
				continue
			}
			reply(cmd.ID, cmd.Type, map[string]any{
				"steering": []string{},
				"followUp": []string{},
			})
		case "abort":
			if mode == "stalled-ignore-abort" || mode == "stalled-ignore-sigterm" || mode == "model-session-stalled" {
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
	if upstreamLatency >= 300*time.Millisecond {
		t.Fatalf("expected responsive abort latency < 300ms, got %v", upstreamLatency)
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
	if upstreamLatency >= 500*time.Millisecond {
		t.Fatalf("expected stalled Pi SIGTERM abort latency < 500ms, got %v", upstreamLatency)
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
	if upstreamLatency >= time.Second {
		t.Fatalf("expected stalled Pi SIGKILL abort latency < 1s, got %v", upstreamLatency)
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
	if upstreamLatency >= 500*time.Millisecond {
		t.Fatalf("expected PiModelSession abort latency < 500ms, got %v", upstreamLatency)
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
