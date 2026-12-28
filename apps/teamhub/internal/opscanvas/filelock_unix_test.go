//go:build !windows

package opscanvas

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestHandoffWireOSFlockContentionHonorsContextDeadlineWithoutMutation(t *testing.T) {
	now := time.Date(2026, 12, 27, 14, 0, 0, 0, time.UTC)
	tenantID := "ten_os_flock_deadline"
	scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}

	reader := newWindowedAuthorizerReader()
	reader.setRaw(tenantID, RawState{
		Rooms: []RoomRecord{
			{ID: "room-src", Name: "Source", UpdatedAt: now},
			{ID: "room-dst", Name: "Target", UpdatedAt: now},
		},
	})
	reader.setAuthorized(scope, RoomNodeID("room-src"), true)
	reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

	svc := New(Config{
		Reader:              reader,
		DataRoot:            t.TempDir(),
		HandoffRiskAssessor: &fakeRiskAssessor{},
		Now:                 func() time.Time { return now },
	})

	created, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "OS flock contention test",
		RequireOwnerApproval:  boolPtr(true),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}
	recs, err := svc.TriggerHandoff(context.Background(), HandoffTriggerEvent{
		TenantID:      tenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "evt-flock-1",
	})
	if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
		t.Fatalf("TriggerHandoff = (%+v, %v), want 1 awaiting_approval", recs, err)
	}

	lockPath := svc.store.handoffWiresPath(tenantID) + ".lock"
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		t.Fatalf("mkdir lock dir: %v", err)
	}

	holdFlock := func(holdFor time.Duration) (releaseDone <-chan struct{}) {
		extFD, openErr := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
		if openErr != nil {
			t.Fatalf("open external lock fd: %v", openErr)
		}
		if flockErr := syscall.Flock(int(extFD.Fd()), syscall.LOCK_EX); flockErr != nil {
			_ = extFD.Close()
			t.Fatalf("acquire external flock: %v", flockErr)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			defer func() {
				_ = syscall.Flock(int(extFD.Fd()), syscall.LOCK_UN)
				_ = extFD.Close()
			}()
			time.Sleep(holdFor)
		}()
		return done
	}

	t.Run("cancel_pending_for_zone_aborts_promptly_and_performs_zero_mutation", func(t *testing.T) {
		releaseDone := holdFlock(300 * time.Millisecond)
		defer func() { <-releaseDone }()

		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		defer cancel()

		start := time.Now()
		_, _, _, cancelErr := svc.handoff.CancelPendingForZone(
			ctx,
			scope,
			"zone_flock",
			[]string{"room-src", "room-dst"},
			nil,
			nil,
		)
		elapsed := time.Since(start)

		if !errors.Is(cancelErr, context.DeadlineExceeded) {
			t.Fatalf("CancelPendingForZone err = %v, want context.DeadlineExceeded", cancelErr)
		}
		if elapsed >= 180*time.Millisecond {
			t.Fatalf("CancelPendingForZone took %v, want prompt cancellation < 180ms while external flock held 300ms", elapsed)
		}

		<-releaseDone

		// Verify ZERO state mutation occurred: run must still be awaiting_approval.
		if err := svc.store.withWireLock(tenantID, func() error {
			st, readErr := svc.store.readHandoffStateUnlocked(tenantID)
			if readErr != nil {
				return readErr
			}
			wireIdx := findWireIndexByID(st.Wires, created.Wire.WireID)
			if wireIdx < 0 {
				t.Fatalf("wire %s missing after cancelled zone op", created.Wire.WireID)
			}
			runIdx := findRunIndexByOpID(st.Wires[wireIdx].Runs, recs[0].OperationID)
			if runIdx < 0 {
				t.Fatalf("run %s missing after cancelled zone op", recs[0].OperationID)
			}
			if got := st.Wires[wireIdx].Runs[runIdx].Status; got != HandoffRunStatusAwaitingApproval {
				t.Fatalf("run status mutated to %s after deadline expired, want awaiting_approval", got)
			}
			return nil
		}); err != nil {
			t.Fatalf("inspect state after external flock release: %v", err)
		}
	})

	t.Run("with_wire_lock_ctx_does_not_invoke_callback_after_deadline", func(t *testing.T) {
		releaseDone := holdFlock(300 * time.Millisecond)
		defer func() { <-releaseDone }()

		var cbRan atomic.Bool
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		defer cancel()

		start := time.Now()
		lockErr := svc.store.withWireLockCtx(ctx, tenantID, func() error {
			cbRan.Store(true)
			return nil
		})
		elapsed := time.Since(start)

		if !errors.Is(lockErr, context.DeadlineExceeded) {
			t.Fatalf("withWireLockCtx err = %v, want context.DeadlineExceeded", lockErr)
		}
		if elapsed >= 180*time.Millisecond {
			t.Fatalf("withWireLockCtx took %v, want prompt cancellation < 180ms", elapsed)
		}
		if cbRan.Load() {
			t.Fatalf("withWireLockCtx invoked critical-section callback after context deadline expired")
		}
	})
}
