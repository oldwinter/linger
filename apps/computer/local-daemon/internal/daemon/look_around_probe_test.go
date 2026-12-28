package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/lookaroundprobe"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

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

	stream := &lockedTestStream{}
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
		stream := &lockedTestStream{}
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
