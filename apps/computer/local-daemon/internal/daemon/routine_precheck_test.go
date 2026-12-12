package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestHandleRoutinePrecheckCommandAuthGrantAndSandboxedExecution(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	grantRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(grantRoot, "marker.txt"), []byte("ok\n"), 0o644); err != nil {
		t.Fatalf("write marker: %v", err)
	}

	d := &Daemon{
		computerID:      "comp-precheck-1",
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
		now: func() time.Time { return now },
	}

	stream := &lockedTestStream{}
	sendCmd := func(frame wire.CapabilityRoutinePrecheck) protocol.Event {
		t.Helper()
		before := len(stream.snapshot())
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if err := d.handleRoutinePrecheckCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityRoutinePrecheck,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleRoutinePrecheckCommand(%s): %v", frame.CommandID, err)
		}
		events := stream.snapshot()
		if len(events) != before+1 {
			t.Fatalf("expected 1 event for %s, got %d", frame.CommandID, len(events)-before)
		}
		return events[len(events)-1]
	}

	baseFrame := func(cmdID, grantID, cmd string) wire.CapabilityRoutinePrecheck {
		timeoutMs := uint64(5000)
		return wire.CapabilityRoutinePrecheck{
			ProtocolVersion:  protocol.Version,
			CommandID:        cmdID,
			RunnerID:         "comp-precheck-1",
			TenantID:         "tenant-1",
			OwnerActorID:     "owner-1",
			ConnectionEpoch:  1,
			ExpiresAt:        now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:             wire.TypeExecute,
			Kind:             wire.KindRoutinePrecheck,
			WorkspaceGrantID: grantID,
			Command:          cmd,
			TimeoutMs:        &timeoutMs,
		}
	}

	// Owner, tenant, and runner mismatches are strictly forbidden.
	for name, mutate := range map[string]func(*wire.CapabilityRoutinePrecheck){
		"wrong_owner":  func(f *wire.CapabilityRoutinePrecheck) { f.OwnerActorID = "intruder" },
		"wrong_tenant": func(f *wire.CapabilityRoutinePrecheck) { f.TenantID = "tenant-other" },
		"wrong_runner": func(f *wire.CapabilityRoutinePrecheck) { f.RunnerID = "comp-other" },
	} {
		f := baseFrame("cmd-auth-"+name, "grant-1", "true")
		mutate(&f)
		ev := sendCmd(f)
		if ev.Type != protocol.EventCapabilityRoutinePrecheckFailed {
			t.Fatalf("%s: event=%s, want failed", name, ev.Type)
		}
		var failed wire.CapabilityRoutinePrecheckFailed
		if err := wire.Decode(ev.Payload, &failed); err != nil || failed.Error.Code != "ROUTINE_PRECHECK_FORBIDDEN" {
			t.Fatalf("%s: expected ROUTINE_PRECHECK_FORBIDDEN, got %+v err=%v", name, failed, err)
		}
	}

	// Expired command fails fast.
	expired := baseFrame("cmd-expired", "grant-1", "true")
	expired.ExpiresAt = now.Add(-time.Second).Format(time.RFC3339Nano)
	evExp := sendCmd(expired)
	var expFailed wire.CapabilityRoutinePrecheckFailed
	if err := wire.Decode(evExp.Payload, &expFailed); err != nil || expFailed.Error.Code != "ROUTINE_PRECHECK_EXPIRED" {
		t.Fatalf("expected ROUTINE_PRECHECK_EXPIRED, got %+v err=%v", expFailed, err)
	}

	// Missing or cross-tenant WorkspaceGrant fails with ROUTINE_PRECHECK_GRANT_UNAVAILABLE.
	for _, grantID := range []string{"grant-missing", "grant-other-tenant"} {
		evGrant := sendCmd(baseFrame("cmd-grant-"+grantID, grantID, "true"))
		if evGrant.Type != protocol.EventCapabilityRoutinePrecheckFailed {
			t.Fatalf("grant %s: event=%s, want failed", grantID, evGrant.Type)
		}
		var grantFailed wire.CapabilityRoutinePrecheckFailed
		if err := wire.Decode(evGrant.Payload, &grantFailed); err != nil || grantFailed.Error.Code != "ROUTINE_PRECHECK_GRANT_UNAVAILABLE" {
			t.Fatalf("grant %s: expected ROUTINE_PRECHECK_GRANT_UNAVAILABLE, got %+v err=%v", grantID, grantFailed, err)
		}
	}

	// Valid read-only command executes inside WorkspaceGrant and returns output.
	evPass := sendCmd(baseFrame("cmd-pass", "grant-1", "test -f marker.txt && ls"))
	if evPass.Type != protocol.EventCapabilityRoutinePrecheckSucceeded {
		t.Fatalf("pass event=%s, want succeeded", evPass.Type)
	}
	var passResp wire.CapabilityRoutinePrecheckSucceeded
	if err := wire.Decode(evPass.Payload, &passResp); err != nil {
		t.Fatalf("decode pass response: %v", err)
	}
	if !passResp.Result.Passed || passResp.Result.ExitCode != 0 || !strings.Contains(passResp.Result.Output, "marker.txt") {
		t.Fatalf("unexpected pass result: %+v", passResp.Result)
	}

	// Non-zero exit returns Passed=false cleanly without protocol error.
	evSkip := sendCmd(baseFrame("cmd-skip", "grant-1", "test -f does-not-exist.txt"))
	if evSkip.Type != protocol.EventCapabilityRoutinePrecheckSucceeded {
		t.Fatalf("skip event=%s, want succeeded", evSkip.Type)
	}
	var skipResp wire.CapabilityRoutinePrecheckSucceeded
	if err := wire.Decode(evSkip.Payload, &skipResp); err != nil {
		t.Fatalf("decode skip response: %v", err)
	}
	rejectedSkip := skipResp.Result.RejectedByPolicy != nil && *skipResp.Result.RejectedByPolicy
	if skipResp.Result.Passed || skipResp.Result.ExitCode != 1 || rejectedSkip {
		t.Fatalf("unexpected skip result: %+v", skipResp.Result)
	}

	// Disallowed shell command settles with RejectedByPolicy=true and never mutates workspace.
	evPolicy := sendCmd(baseFrame("cmd-policy", "grant-1", "rm -rf marker.txt"))
	if evPolicy.Type != protocol.EventCapabilityRoutinePrecheckSucceeded {
		t.Fatalf("policy event=%s, want succeeded", evPolicy.Type)
	}
	var policyResp wire.CapabilityRoutinePrecheckSucceeded
	if err := wire.Decode(evPolicy.Payload, &policyResp); err != nil {
		t.Fatalf("decode policy response: %v", err)
	}
	rejectedPolicy := policyResp.Result.RejectedByPolicy != nil && *policyResp.Result.RejectedByPolicy
	if policyResp.Result.Passed || !rejectedPolicy {
		t.Fatalf("expected Passed=false RejectedByPolicy=true, got %+v", policyResp.Result)
	}
	if _, err := os.Stat(filepath.Join(grantRoot, "marker.txt")); err != nil {
		t.Fatalf("marker.txt should remain untouched: %v", err)
	}
}
