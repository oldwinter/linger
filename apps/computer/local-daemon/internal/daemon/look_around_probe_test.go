package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/lookaroundprobe"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// contextAwareTestStream mirrors linger/transport.gatewayStream.Send by
// rejecting sends with a canceled/expired context or on a closed stream.
type contextAwareTestStream struct {
	mu     sync.Mutex
	closed atomic.Bool
	events []protocol.Event
}

func (s *contextAwareTestStream) Send(ctx context.Context, event protocol.Event) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.closed.Load() {
		return errors.New("Runner Gateway stream is closed")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.closed.Load() {
		return errors.New("Runner Gateway stream is closed")
	}
	s.events = append(s.events, event)
	return nil
}

func (s *contextAwareTestStream) Receive(ctx context.Context) (protocol.Command, error) {
	<-ctx.Done()
	return protocol.Command{}, ctx.Err()
}

func (s *contextAwareTestStream) Close() error {
	s.closed.Store(true)
	return nil
}

func (s *contextAwareTestStream) snapshot() []protocol.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]protocol.Event, len(s.events))
	copy(out, s.events)
	return out
}

func TestHandleLookAroundProbeCommandAuthWakeAndFingerprint(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	grantRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(grantRoot, "notes.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}

	awake := true
	wakeReason := ""
	d := &Daemon{
		computerID:      "comp-probe-1",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		workspaceGrantRoots: map[string]lingercontext.WorkspaceGrant{
			"grant-1": {
				GrantID:  "grant-1",
				TenantID: "tenant-1",
				Path:     grantRoot,
			},
			"grant-other-tenant": {
				GrantID:  "grant-other-tenant",
				TenantID: "tenant-2",
				Path:     grantRoot,
			},
		},
		lookAroundWakeCheck: func(context.Context) lookaroundprobe.WakeStatus {
			return lookaroundprobe.WakeStatus{Awake: awake, Reason: wakeReason}
		},
		now: func() time.Time { return now },
	}

	stream := &contextAwareTestStream{}
	sendCmd := func(frame wire.CapabilityLookAroundProbe) protocol.Event {
		t.Helper()
		before := len(stream.snapshot())
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if err := d.handleLookAroundProbeCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityLookAroundProbe,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleLookAroundProbeCommand(%s): %v", frame.CommandID, err)
		}
		events := stream.snapshot()
		if len(events) != before+1 {
			t.Fatalf("expected 1 event for %s, got %d", frame.CommandID, len(events)-before)
		}
		return events[len(events)-1]
	}

	baseFrame := func(cmdID, grantID string, checkWake bool) wire.CapabilityLookAroundProbe {
		timeoutMs := uint64(5000)
		return wire.CapabilityLookAroundProbe{
			ProtocolVersion:  protocol.Version,
			CommandID:        cmdID,
			RunnerID:         "comp-probe-1",
			TenantID:         "tenant-1",
			OwnerActorID:     "owner-1",
			ConnectionEpoch:  1,
			ExpiresAt:        now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:             wire.TypeExecute,
			Kind:             wire.KindLookAroundProbe,
			WorkspaceGrantID: grantID,
			CheckWake:        &checkWake,
			TimeoutMs:        &timeoutMs,
		}
	}

	// Owner mismatch is rejected.
	wrongOwner := baseFrame("cmd-wrong-owner", "grant-1", true)
	wrongOwner.OwnerActorID = "intruder"
	ev := sendCmd(wrongOwner)
	if ev.Type != protocol.EventCapabilityLookAroundProbeFailed {
		t.Fatalf("wrong owner event=%s, want failed", ev.Type)
	}
	var failed wire.CapabilityLookAroundProbeFailed
	if err := wire.Decode(ev.Payload, &failed); err != nil || failed.Error.Code != "LOOK_AROUND_PROBE_FORBIDDEN" {
		t.Fatalf("expected LOOK_AROUND_PROBE_FORBIDDEN, got %+v err=%v", failed, err)
	}

	// Cross-tenant grant is rejected.
	evGrant := sendCmd(baseFrame("cmd-bad-grant", "grant-other-tenant", true))
	if evGrant.Type != protocol.EventCapabilityLookAroundProbeFailed {
		t.Fatalf("bad grant event=%s, want failed", evGrant.Type)
	}
	var grantFailed wire.CapabilityLookAroundProbeFailed
	if err := wire.Decode(evGrant.Payload, &grantFailed); err != nil || grantFailed.Error.Code != "LOOK_AROUND_PROBE_GRANT_UNAVAILABLE" {
		t.Fatalf("expected LOOK_AROUND_PROBE_GRANT_UNAVAILABLE, got %+v err=%v", grantFailed, err)
	}

	// Awake host returns deterministic fingerprint.
	evAwake := sendCmd(baseFrame("cmd-awake-1", "grant-1", true))
	if evAwake.Type != protocol.EventCapabilityLookAroundProbeSucceeded {
		t.Fatalf("awake event=%s, want succeeded", evAwake.Type)
	}
	var resp1 wire.CapabilityLookAroundProbeSucceeded
	if err := wire.Decode(evAwake.Payload, &resp1); err != nil {
		t.Fatalf("decode resp1: %v", err)
	}
	if !resp1.Result.Awake || resp1.Result.WorkspaceFingerprint == "" {
		t.Fatalf("unexpected awake probe result: %+v", resp1.Result)
	}

	// Dark-wake host returns Awake=false without computing workspace fingerprint when CheckWake=true.
	awake = false
	wakeReason = "macos_dark_wake_state_2"
	evAsleep := sendCmd(baseFrame("cmd-asleep", "grant-1", true))
	if evAsleep.Type != protocol.EventCapabilityLookAroundProbeSucceeded {
		t.Fatalf("asleep event=%s, want succeeded", evAsleep.Type)
	}
	var respAsleep wire.CapabilityLookAroundProbeSucceeded
	if err := wire.Decode(evAsleep.Payload, &respAsleep); err != nil {
		t.Fatalf("decode asleep: %v", err)
	}
	if respAsleep.Result.Awake || respAsleep.Result.WakeReason != "macos_dark_wake_state_2" || respAsleep.Result.WorkspaceFingerprint != "" {
		t.Fatalf("unexpected asleep probe result: %+v", respAsleep.Result)
	}

	// CheckWake=false (manual Look now) bypasses dark-wake guard and returns fingerprint.
	evManual := sendCmd(baseFrame("cmd-manual", "grant-1", false))
	var respManual wire.CapabilityLookAroundProbeSucceeded
	if err := wire.Decode(evManual.Payload, &respManual); err != nil {
		t.Fatalf("decode manual: %v", err)
	}
	if !respManual.Result.Awake || respManual.Result.WorkspaceFingerprint != resp1.Result.WorkspaceFingerprint {
		t.Fatalf("manual probe expected same fingerprint %q, got %+v", resp1.Result.WorkspaceFingerprint, respManual.Result)
	}

	// Timed-out context maps cleanly to retryable LOOK_AROUND_PROBE_TIMEOUT.
	expiredCtx, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()
	timeoutFrame := baseFrame("cmd-timeout", "grant-1", false)
	timeoutPayload, err := json.Marshal(timeoutFrame)
	if err != nil {
		t.Fatalf("marshal timeout frame: %v", err)
	}
	beforeTimeout := len(stream.snapshot())
	if err := d.handleLookAroundProbeCommand(expiredCtx, stream, protocol.Command{
		Type:            protocol.CommandCapabilityLookAroundProbe,
		ProtocolVersion: protocol.Version,
		CommandID:       timeoutFrame.CommandID,
		RunnerID:        timeoutFrame.RunnerID,
		TenantID:        timeoutFrame.TenantID,
		OwnerActorID:    timeoutFrame.OwnerActorID,
		ConnectionEpoch: timeoutFrame.ConnectionEpoch,
		Payload:         timeoutPayload,
	}); err != nil {
		t.Fatalf("handleLookAroundProbeCommand(timeout): %v", err)
	}
	eventsAfterTimeout := stream.snapshot()
	if len(eventsAfterTimeout) != beforeTimeout+1 {
		t.Fatalf("expected 1 timeout event, got %d", len(eventsAfterTimeout)-beforeTimeout)
	}
	evTimeout := eventsAfterTimeout[len(eventsAfterTimeout)-1]
	if evTimeout.Type != protocol.EventCapabilityLookAroundProbeFailed {
		t.Fatalf("timeout event=%s, want failed", evTimeout.Type)
	}
	var timeoutFailed wire.CapabilityLookAroundProbeFailed
	if err := wire.Decode(evTimeout.Payload, &timeoutFailed); err != nil || timeoutFailed.Error.Code != "LOOK_AROUND_PROBE_TIMEOUT" || !timeoutFailed.Error.Retryable {
		t.Fatalf("expected retryable LOOK_AROUND_PROBE_TIMEOUT, got %+v err=%v", timeoutFailed, err)
	}
}

func TestHandleLookAroundProbeCommandGHTimeoutAndCancel(t *testing.T) {
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	grantRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(grantRoot, "notes.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}

	binDir := t.TempDir()
	if runtime.GOOS == "windows" {
		stubPath := filepath.Join(binDir, "gh.cmd")
		if err := os.WriteFile(stubPath, []byte("@echo off\r\nping -n 30 127.0.0.1 >nul\r\n"), 0o700); err != nil {
			t.Fatalf("write gh.cmd stub: %v", err)
		}
	} else {
		stubPath := filepath.Join(binDir, "gh")
		if err := os.WriteFile(stubPath, []byte("#!/bin/sh\nsleep 30\n"), 0o700); err != nil {
			t.Fatalf("write gh stub: %v", err)
		}
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	d := &Daemon{
		computerID:      "comp-probe-gh",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		workspaceGrantRoots: map[string]lingercontext.WorkspaceGrant{
			"grant-1": {
				GrantID:  "grant-1",
				TenantID: "tenant-1",
				Path:     grantRoot,
			},
		},
		lookAroundWakeCheck: func(context.Context) lookaroundprobe.WakeStatus {
			return lookaroundprobe.WakeStatus{Awake: true}
		},
		now: func() time.Time { return now },
	}

	runCmd := func(ctx context.Context, cmdID string, timeoutMs uint64) protocol.Event {
		t.Helper()
		stream := &contextAwareTestStream{}
		checkWake := false
		includeGH := true
		frame := wire.CapabilityLookAroundProbe{
			ProtocolVersion:  protocol.Version,
			CommandID:        cmdID,
			RunnerID:         "comp-probe-gh",
			TenantID:         "tenant-1",
			OwnerActorID:     "owner-1",
			ConnectionEpoch:  1,
			ExpiresAt:        now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:             wire.TypeExecute,
			Kind:             wire.KindLookAroundProbe,
			WorkspaceGrantID: "grant-1",
			ScopeRepos:       []string{"oldwinter/linger"},
			CheckWake:        &checkWake,
			IncludeGh:        &includeGH,
			TimeoutMs:        &timeoutMs,
		}
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if err := d.handleLookAroundProbeCommand(ctx, stream, protocol.Command{
			Type:            protocol.CommandCapabilityLookAroundProbe,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleLookAroundProbeCommand(%s): %v", cmdID, err)
		}
		events := stream.snapshot()
		if len(events) != 1 {
			t.Fatalf("expected 1 event for %s, got %d", cmdID, len(events))
		}
		return events[0]
	}

	// Hanging gh stub must hit deadline and return retryable LOOK_AROUND_PROBE_TIMEOUT.
	evTimeout := runCmd(context.Background(), "cmd-gh-timeout", 2000)
	if evTimeout.Type != protocol.EventCapabilityLookAroundProbeFailed {
		t.Fatalf("gh timeout event=%s, want failed", evTimeout.Type)
	}
	var timeoutFailed wire.CapabilityLookAroundProbeFailed
	if err := wire.Decode(evTimeout.Payload, &timeoutFailed); err != nil || timeoutFailed.Error.Code != "LOOK_AROUND_PROBE_TIMEOUT" || !timeoutFailed.Error.Retryable {
		t.Fatalf("expected retryable LOOK_AROUND_PROBE_TIMEOUT, got %+v err=%v", timeoutFailed, err)
	}

	// Canceling caller context while gh stub is running must return retryable LOOK_AROUND_PROBE_CANCELED.
	cancelCtx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(250 * time.Millisecond)
		cancel()
	}()
	evCanceled := runCmd(cancelCtx, "cmd-gh-cancel", 5000)
	if evCanceled.Type != protocol.EventCapabilityLookAroundProbeFailed {
		t.Fatalf("gh cancel event=%s, want failed", evCanceled.Type)
	}
	var cancelFailed wire.CapabilityLookAroundProbeFailed
	if err := wire.Decode(evCanceled.Payload, &cancelFailed); err != nil || cancelFailed.Error.Code != "LOOK_AROUND_PROBE_CANCELED" || !cancelFailed.Error.Retryable {
		t.Fatalf("expected retryable LOOK_AROUND_PROBE_CANCELED, got %+v err=%v", cancelFailed, err)
	}
}

func TestHandleLookAroundProbeCommandLoopbackGatewayCancelTimeoutAndClosedStream(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	grantRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(grantRoot, "notes.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	received := make(chan map[string]any, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		socket, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upgrade websocket: %v", err)
			return
		}
		defer socket.Close()
		for {
			var frame map[string]any
			if err := socket.ReadJSON(&frame); err != nil {
				return
			}
			received <- frame
		}
	}))
	defer server.Close()

	connectCtx, cancelConnect := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelConnect()
	stream, err := (transport.GatewayControlPlane{
		URL:         "ws" + strings.TrimPrefix(server.URL, "http"),
		BearerToken: "test-token",
	}).Connect(connectCtx, transport.Hello{RunnerID: "comp-probe-loopback"})
	if err != nil {
		t.Fatalf("connect loopback gateway: %v", err)
	}
	defer stream.Close()

	wakeEntered := make(chan struct{}, 1)
	var blockWake atomic.Bool
	blockWake.Store(true)
	d := &Daemon{
		computerID:      "comp-probe-loopback",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		workspaceGrantRoots: map[string]lingercontext.WorkspaceGrant{
			"grant-1": {
				GrantID:  "grant-1",
				TenantID: "tenant-1",
				Path:     grantRoot,
			},
		},
		lookAroundWakeCheck: func(ctx context.Context) lookaroundprobe.WakeStatus {
			if blockWake.Load() {
				select {
				case wakeEntered <- struct{}{}:
				default:
				}
				<-ctx.Done()
			}
			return lookaroundprobe.WakeStatus{Awake: true}
		},
		now: func() time.Time { return now },
	}

	makeCommand := func(cmdID string, checkWake bool) protocol.Command {
		t.Helper()
		timeoutMs := uint64(5000)
		frame := wire.CapabilityLookAroundProbe{
			ProtocolVersion:  protocol.Version,
			CommandID:        cmdID,
			RunnerID:         "comp-probe-loopback",
			TenantID:         "tenant-1",
			OwnerActorID:     "owner-1",
			ConnectionEpoch:  1,
			ExpiresAt:        now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:             wire.TypeExecute,
			Kind:             wire.KindLookAroundProbe,
			WorkspaceGrantID: "grant-1",
			CheckWake:        &checkWake,
			TimeoutMs:        &timeoutMs,
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			t.Fatalf("marshal %s: %v", cmdID, marshalErr)
		}
		return protocol.Command{
			Type:            protocol.CommandCapabilityLookAroundProbe,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}
	}

	readFrame := func(label string) map[string]any {
		t.Helper()
		select {
		case frame := <-received:
			return frame
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for %s frame on loopback gateway", label)
			return nil
		}
	}

	// 1. Per-operation cancellation on a live loopback stream delivers LOOK_AROUND_PROBE_CANCELED.
	opCtx, cancelOp := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		errCh <- d.handleLookAroundProbeCommand(opCtx, stream, makeCommand("cmd-loopback-cancel", true))
	}()
	select {
	case <-wakeEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("probe did not enter wake check")
	}
	cancelOp()
	if err := <-errCh; err != nil {
		t.Fatalf("handleLookAroundProbeCommand(cancel) on live loopback stream failed: %v", err)
	}
	cancelFrame := readFrame("LOOK_AROUND_PROBE_CANCELED")
	errObj, _ := cancelFrame["error"].(map[string]any)
	if cancelFrame["command_id"] != "cmd-loopback-cancel" || cancelFrame["outcome"] != "failed" || errObj["code"] != "LOOK_AROUND_PROBE_CANCELED" || errObj["retryable"] != true {
		t.Fatalf("unexpected loopback cancel frame: %+v", cancelFrame)
	}

	// 2. Subsequent probe on the same live loopback stream still succeeds.
	blockWake.Store(false)
	if err := d.handleLookAroundProbeCommand(context.Background(), stream, makeCommand("cmd-loopback-followup", false)); err != nil {
		t.Fatalf("follow-up probe on live loopback stream failed: %v", err)
	}
	followupFrame := readFrame("follow-up succeeded")
	if followupFrame["command_id"] != "cmd-loopback-followup" || followupFrame["outcome"] != "succeeded" {
		t.Fatalf("unexpected follow-up frame on live stream: %+v", followupFrame)
	}

	// 3. Expired operation context on a live loopback stream still delivers LOOK_AROUND_PROBE_TIMEOUT.
	expiredCtx, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()
	if err := d.handleLookAroundProbeCommand(expiredCtx, stream, makeCommand("cmd-loopback-timeout", false)); err != nil {
		t.Fatalf("handleLookAroundProbeCommand(expired) on live loopback stream failed: %v", err)
	}
	timeoutFrame := readFrame("LOOK_AROUND_PROBE_TIMEOUT")
	timeoutErrObj, _ := timeoutFrame["error"].(map[string]any)
	if timeoutFrame["command_id"] != "cmd-loopback-timeout" || timeoutFrame["outcome"] != "failed" || timeoutErrObj["code"] != "LOOK_AROUND_PROBE_TIMEOUT" || timeoutErrObj["retryable"] != true {
		t.Fatalf("unexpected loopback timeout frame: %+v", timeoutFrame)
	}

	// 4. Torn-down stream fails fast without hanging.
	if err := stream.Close(); err != nil {
		t.Fatalf("close loopback stream: %v", err)
	}
	closedStarted := time.Now()
	if err := d.handleLookAroundProbeCommand(opCtx, stream, makeCommand("cmd-loopback-closed", false)); err == nil {
		t.Fatal("expected error sending cancel frame on closed loopback stream")
	}
	if elapsed := time.Since(closedStarted); elapsed > 2*time.Second {
		t.Fatalf("closed-stream send took too long: %v", elapsed)
	}
}
