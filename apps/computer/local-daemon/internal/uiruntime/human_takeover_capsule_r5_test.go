package uiruntime

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func waitForContendedCUAHintsLockWaiter(t *testing.T, wsDir string, minRefs int) {
	t.Helper()
	key := canonicalCUAHintsWorkspaceKey(wsDir)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cuaHintsLocksMu.Lock()
		entry := cuaHintsLocks[key]
		refs := 0
		if entry != nil {
			refs = entry.refs
		}
		cuaHintsLocksMu.Unlock()
		if refs >= minRefs {
			return
		}
		time.Sleep(500 * time.Microsecond)
	}
	t.Fatalf("timed out waiting for workspace lock waiter on %q (want refs >= %d)", wsDir, minRefs)
}

func makeContendedRememberSnapshotPair(kind, marker string) (TakeoverBoundarySnapshot, TakeoverBoundarySnapshot) {
	if kind == "retained_ax_19" {
		return makeRetainedNonLossyAX19Pair(marker)
	}
	before := makeLossyTakeoverSnapshot(kind, marker)
	after := makeLossyTakeoverSnapshot(kind, marker)
	after.Elements = append(
		[]TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export CSV", State: "selected"}},
		after.Elements...,
	)
	return before, after
}

func TestTakeoverCapsule_R5_P1_ContendedStoreRememberTOCTOU(t *testing.T) {
	t.Parallel()

	const marker = "AcmeContendedVault"
	initialRules := []PrivacyExclusionRule{
		{ID: "rule-shared", Pattern: "UnrelatedAppOnly", Policy: PrivacyExclusionBlockAll},
	}

	t.Run("case_a_provider_rule_update_during_workspace_lock_wait", func(t *testing.T) {
		t.Parallel()

		kinds := []string{
			"retained_ax_19",
			"tail_index_20",
			"tail_index_501",
			"title_gt_160",
			"url_gt_512",
		}
		for _, kind := range kinds {
			t.Run(kind, func(t *testing.T) {
				t.Parallel()

				var provMu sync.Mutex
				provRules := initialRules
				setProviderRules := func(rules []PrivacyExclusionRule) {
					provMu.Lock()
					provRules = rules
					provMu.Unlock()
				}

				beforeSnap, afterSnap := makeContendedRememberSnapshotPair(kind, marker)
				var snapCalls atomic.Int32
				var callbacks atomic.Int32
				wsDir := t.TempDir()

				ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
					Monitor: &capsuleNoopInputMonitor{},
					PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
						provMu.Lock()
						defer provMu.Unlock()
						return provRules
					},
					BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
						if snapCalls.Add(1) == 1 {
							return beforeSnap, nil
						}
						return afterSnap, nil
					},
					CapsuleSummarizer: func(_ context.Context, _ TakeoverSummaryRequest) (string, error) {
						return "In BI Studio: click Export CSV", nil
					},
					OnHintRemembered: func(_, _ string) {
						callbacks.Add(1)
					},
				})
				defer ctrl.Close()

				roomID := "room-r5-a-" + kind
				pubSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
					OperationID:  "op-r5-a-" + kind,
					RoomID:       roomID,
					AgentID:      "agent-r5",
					WorkspaceDir: wsDir,
				})
				if pubSnap.PendingCapsule == nil {
					t.Fatalf("expected pending capsule under initialRules for %s", kind)
				}
				if strings.Contains(pubSnap.PendingCapsule.Summary, marker) ||
					strings.Contains(pubSnap.PendingCapsule.WindowTitlePattern, marker) {
					t.Fatalf("expected reduced capsule to omit marker %q, got %+v", marker, pubSnap.PendingCapsule)
				}
				capID := pubSnap.PendingCapsule.CapsuleID

				// Hold the workspace lock so Remember blocks inside CUAHintsStore
				// after its pre-lock EffectivePrivacyExclusions sample.
				unlockWS := lockCUAHintsWorkspace(wsDir)
				type rememberResult struct {
					snap HumanTakeoverSnapshot
					err  error
				}
				resCh := make(chan rememberResult, 1)
				go func() {
					_, snap, err := ctrl.RememberTakeoverCapsule(capID, roomID, "")
					resCh <- rememberResult{snap: snap, err: err}
				}()

				waitForContendedCUAHintsLockWaiter(t, wsDir, 2)

				// Mutate external provider state while Remember waits on the workspace lock.
				setProviderRules([]PrivacyExclusionRule{
					{ID: "rule-shared", Pattern: marker, Policy: PrivacyExclusionBlockAll},
				})
				unlockWS()

				var res rememberResult
				select {
				case res = <-resCh:
				case <-time.After(3 * time.Second):
					t.Fatalf("timed out waiting for RememberTakeoverCapsule")
				}

				if !errors.Is(res.err, ErrCapsuleSensitiveSkipped) {
					t.Fatalf("expected ErrCapsuleSensitiveSkipped, got %v", res.err)
				}
				if res.snap.PendingCapsule != nil {
					t.Fatalf("expected PendingCapsule=nil in Remember result, got %+v", res.snap.PendingCapsule)
				}
				if rs := res.snap.RoomStates[roomID]; rs.PendingCapsule != nil {
					t.Fatalf("expected room PendingCapsule=nil, got %+v", rs.PendingCapsule)
				}
				if res.snap.LastCapsuleOutcome == nil || !res.snap.LastCapsuleOutcome.SensitiveSkipped || res.snap.LastCapsuleOutcome.HasCapsule {
					t.Fatalf("expected SensitiveSkipped=true HasCapsule=false outcome, got %+v", res.snap.LastCapsuleOutcome)
				}
				if got := ctrl.SensitiveSkippedCount(); got != 1 {
					t.Fatalf("expected SensitiveSkippedCount=1, got %d", got)
				}
				if got := callbacks.Load(); got != 0 {
					t.Fatalf("expected 0 OnHintRemembered callbacks, got %d", got)
				}
				if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
					t.Fatalf("expected 0 hints written to disk, stat err=%v", statErr)
				}
			})
		}
	})

	t.Run("case_b_provider_fail_closed_wildcard_during_workspace_lock_wait", func(t *testing.T) {
		t.Parallel()

		failClosedCases := []struct {
			name  string
			rules []PrivacyExclusionRule
		}{
			{
				name:  "corrupted_fail_closed_rule",
				rules: []PrivacyExclusionRule{corruptedPrivacyExclusionsFailClosedRule},
			},
			{
				name: "wildcard_block_all",
				rules: []PrivacyExclusionRule{
					{ID: "provider-error-fail-closed", Pattern: "*", Policy: PrivacyExclusionBlockAll},
				},
			},
		}

		for _, fc := range failClosedCases {
			t.Run(fc.name, func(t *testing.T) {
				t.Parallel()

				var provMu sync.Mutex
				provRules := initialRules
				setProviderRules := func(rules []PrivacyExclusionRule) {
					provMu.Lock()
					provRules = rules
					provMu.Unlock()
				}

				beforeSnap, afterSnap := makeRetainedNonLossyAX19Pair(marker)
				var snapCalls atomic.Int32
				var callbacks atomic.Int32
				wsDir := t.TempDir()

				ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
					Monitor: &capsuleNoopInputMonitor{},
					PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
						provMu.Lock()
						defer provMu.Unlock()
						return provRules
					},
					BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
						if snapCalls.Add(1) == 1 {
							return beforeSnap, nil
						}
						return afterSnap, nil
					},
					OnHintRemembered: func(_, _ string) {
						callbacks.Add(1)
					},
				})
				defer ctrl.Close()

				roomID := "room-r5-b-" + fc.name
				pubSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
					OperationID:  "op-r5-b-" + fc.name,
					RoomID:       roomID,
					AgentID:      "agent-r5",
					WorkspaceDir: wsDir,
				})
				if pubSnap.PendingCapsule == nil {
					t.Fatalf("expected pending capsule before contended Remember")
				}
				capID := pubSnap.PendingCapsule.CapsuleID

				unlockWS := lockCUAHintsWorkspace(wsDir)
				type rememberResult struct {
					snap HumanTakeoverSnapshot
					err  error
				}
				resCh := make(chan rememberResult, 1)
				go func() {
					_, snap, err := ctrl.RememberTakeoverCapsule(capID, roomID, "")
					resCh <- rememberResult{snap: snap, err: err}
				}()

				waitForContendedCUAHintsLockWaiter(t, wsDir, 2)
				setProviderRules(fc.rules)
				unlockWS()

				var res rememberResult
				select {
				case res = <-resCh:
				case <-time.After(3 * time.Second):
					t.Fatalf("timed out waiting for RememberTakeoverCapsule")
				}

				if !errors.Is(res.err, ErrCapsuleSensitiveSkipped) {
					t.Fatalf("expected ErrCapsuleSensitiveSkipped, got %v", res.err)
				}
				if res.snap.PendingCapsule != nil || res.snap.RoomStates[roomID].PendingCapsule != nil {
					t.Fatalf("expected pending=false, got global=%+v room=%+v", res.snap.PendingCapsule, res.snap.RoomStates[roomID].PendingCapsule)
				}
				if got := ctrl.SensitiveSkippedCount(); got != 1 {
					t.Fatalf("expected SensitiveSkippedCount=1, got %d", got)
				}
				if got := callbacks.Load(); got != 0 {
					t.Fatalf("expected 0 OnHintRemembered callbacks, got %d", got)
				}
				if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
					t.Fatalf("expected 0 hints written to disk, stat err=%v", statErr)
				}
			})
		}
	})

	t.Run("case_c_positive_control_equivalent_normalized_rules_succeeds", func(t *testing.T) {
		t.Parallel()

		var provMu sync.Mutex
		provRules := initialRules
		setProviderRules := func(rules []PrivacyExclusionRule) {
			provMu.Lock()
			provRules = rules
			provMu.Unlock()
		}

		beforeSnap, afterSnap := makeRetainedNonLossyAX19Pair(marker)
		var snapCalls atomic.Int32
		var callbacks atomic.Int32
		wsDir := t.TempDir()

		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
				provMu.Lock()
				defer provMu.Unlock()
				return provRules
			},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if snapCalls.Add(1) == 1 {
					return beforeSnap, nil
				}
				return afterSnap, nil
			},
			OnHintRemembered: func(_, _ string) {
				callbacks.Add(1)
			},
		})
		defer ctrl.Close()

		roomID := "room-r5-c-positive"
		pubSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID:  "op-r5-c-positive",
			RoomID:       roomID,
			AgentID:      "agent-r5",
			WorkspaceDir: wsDir,
		})
		if pubSnap.PendingCapsule == nil {
			t.Fatalf("expected pending capsule before contended Remember")
		}
		capID := pubSnap.PendingCapsule.CapsuleID

		unlockWS := lockCUAHintsWorkspace(wsDir)
		type rememberResult struct {
			entry CUAHintEntry
			snap  HumanTakeoverSnapshot
			err   error
		}
		resCh := make(chan rememberResult, 1)
		go func() {
			entry, snap, err := ctrl.RememberTakeoverCapsule(capID, roomID, "")
			resCh <- rememberResult{entry: entry, snap: snap, err: err}
		}()

		waitForContendedCUAHintsLockWaiter(t, wsDir, 2)

		// Replace provider slice with an equivalent normalized rule set (trimmed,
		// case-folded, plus blank pattern ignored by digest compilation).
		setProviderRules([]PrivacyExclusionRule{
			{ID: "  rule-shared  ", Pattern: "  unrelatedapponly  ", Policy: PrivacyExclusionBlockAll},
			{ID: "blank-ignored", Pattern: "   ", Policy: PrivacyExclusionBlockAll},
		})
		unlockWS()

		var res rememberResult
		select {
		case res = <-resCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for RememberTakeoverCapsule")
		}

		if res.err != nil {
			t.Fatalf("expected positive control RememberTakeoverCapsule to succeed, got %v", res.err)
		}
		if res.entry.ConciseHint == "" {
			t.Fatalf("expected non-empty persisted ConciseHint")
		}
		if res.snap.PendingCapsule != nil || res.snap.RoomStates[roomID].PendingCapsule != nil {
			t.Fatalf("expected pending capsule cleared after Remember")
		}
		if got := ctrl.SensitiveSkippedCount(); got != 0 {
			t.Fatalf("expected 0 skips on positive control, got %d", got)
		}
		if got := callbacks.Load(); got != 1 {
			t.Fatalf("expected 1 OnHintRemembered callback, got %d", got)
		}
		hints, listErr := NewCUAHintsStore(wsDir).List()
		if listErr != nil || len(hints) != 1 {
			t.Fatalf("expected 1 hint persisted on disk, got len=%d err=%v", len(hints), listErr)
		}
	})

	t.Run("case_d_concurrent_setter_provider_and_contended_store_no_deadlock", func(t *testing.T) {
		t.Parallel()

		var provMu sync.Mutex
		provRules := initialRules
		setProviderRules := func(rules []PrivacyExclusionRule) {
			provMu.Lock()
			provRules = rules
			provMu.Unlock()
		}

		beforeSnap, afterSnap := makeRetainedNonLossyAX19Pair(marker)
		var snapCalls atomic.Int32
		var callbacks atomic.Int32
		wsDir := t.TempDir()

		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
				provMu.Lock()
				defer provMu.Unlock()
				return provRules
			},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if snapCalls.Add(1) == 1 {
					return beforeSnap, nil
				}
				return afterSnap, nil
			},
			OnHintRemembered: func(_, _ string) {
				callbacks.Add(1)
			},
		})
		defer ctrl.Close()

		roomID := "room-r5-d-race"
		pubSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID:  "op-r5-d-race",
			RoomID:       roomID,
			AgentID:      "agent-r5",
			WorkspaceDir: wsDir,
		})
		if pubSnap.PendingCapsule == nil {
			t.Fatalf("expected pending capsule")
		}
		capID := pubSnap.PendingCapsule.CapsuleID

		unlockWS := lockCUAHintsWorkspace(wsDir)
		done := make(chan error, 1)
		go func() {
			_, _, err := ctrl.RememberTakeoverCapsule(capID, roomID, "")
			done <- err
		}()

		waitForContendedCUAHintsLockWaiter(t, wsDir, 2)

		// Concurrently queue SetPrivacyExclusions (contending on capsulePersistMu)
		// and mutate provider rules while releasing the workspace lock to verify
		// strict lock ordering (capsulePersistMu -> workspace lock -> mu).
		setterDone := make(chan struct{})
		go func() {
			ctrl.SetPrivacyExclusions([]PrivacyExclusionRule{
				{ID: "setter-rule", Pattern: marker, Policy: PrivacyExclusionBlockAll},
			})
			close(setterDone)
		}()
		setProviderRules([]PrivacyExclusionRule{
			{ID: "rule-shared", Pattern: marker, Policy: PrivacyExclusionBlockAll},
		})
		unlockWS()

		select {
		case err := <-done:
			if !errors.Is(err, ErrCapsuleSensitiveSkipped) {
				t.Fatalf("expected ErrCapsuleSensitiveSkipped, got %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("deadlock or timeout waiting for RememberTakeoverCapsule")
		}
		select {
		case <-setterDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("deadlock or timeout waiting for SetPrivacyExclusions")
		}

		if got := callbacks.Load(); got != 0 {
			t.Fatalf("expected 0 callbacks, got %d", got)
		}
		if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
			t.Fatalf("expected 0 hints on disk, stat err=%v", statErr)
		}
	})

	t.Run("case_e_close_during_workspace_lock_wait_aborts_without_write", func(t *testing.T) {
		t.Parallel()

		beforeSnap, afterSnap := makeRetainedNonLossyAX19Pair(marker)
		var snapCalls atomic.Int32
		var callbacks atomic.Int32
		wsDir := t.TempDir()

		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if snapCalls.Add(1) == 1 {
					return beforeSnap, nil
				}
				return afterSnap, nil
			},
			OnHintRemembered: func(_, _ string) {
				callbacks.Add(1)
			},
		})
		defer ctrl.Close()

		roomID := "room-r5-e-close"
		pubSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID:  "op-r5-e-close",
			RoomID:       roomID,
			AgentID:      "agent-r5",
			WorkspaceDir: wsDir,
		})
		if pubSnap.PendingCapsule == nil {
			t.Fatalf("expected pending capsule")
		}
		capID := pubSnap.PendingCapsule.CapsuleID

		unlockWS := lockCUAHintsWorkspace(wsDir)
		errCh := make(chan error, 1)
		go func() {
			_, _, err := ctrl.RememberTakeoverCapsule(capID, roomID, "")
			errCh <- err
		}()

		waitForContendedCUAHintsLockWaiter(t, wsDir, 2)
		ctrl.Close()
		unlockWS()

		select {
		case err := <-errCh:
			if !errors.Is(err, ErrCapsuleNotFound) {
				t.Fatalf("expected ErrCapsuleNotFound after Close during lock wait, got %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for RememberTakeoverCapsule")
		}
		if got := callbacks.Load(); got != 0 {
			t.Fatalf("expected 0 callbacks, got %d", got)
		}
		if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
			t.Fatalf("expected 0 hints on disk, stat err=%v", statErr)
		}
	})
}

func TestCUAHintsStore_RememberWithGuardAbortsBeforeDiskWrite(t *testing.T) {
	t.Parallel()

	wsDir := t.TempDir()
	store := NewCUAHintsStore(wsDir)

	sentinel := errors.New("abort before commit")
	guardCalled := false
	_, err := store.RememberWithGuard(CUAHintEntry{
		AppBundleID:        "com.acme.bi",
		AppName:            "BI Studio",
		WindowTitlePattern: "Dashboard",
		ConciseHint:        "Click Export CSV",
	}, nil, func() error {
		guardCalled = true
		return sentinel
	})
	if !errors.Is(err, sentinel) {
		t.Fatalf("expected sentinel error, got %v", err)
	}
	if !guardCalled {
		t.Fatalf("expected beforeCommit guard to be called")
	}
	if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
		t.Fatalf("expected 0 disk writes when beforeCommit aborts, stat err=%v", statErr)
	}

	saved, err := store.RememberWithGuard(CUAHintEntry{
		AppBundleID:        "com.acme.bi",
		AppName:            "BI Studio",
		WindowTitlePattern: "Dashboard",
		ConciseHint:        "Click Export CSV",
	}, nil, func() error {
		return nil
	})
	if err != nil {
		t.Fatalf("expected commit to succeed when beforeCommit returns nil, got %v", err)
	}
	if saved.ID == "" {
		t.Fatalf("expected non-empty saved ID")
	}
	hints, listErr := store.List()
	if listErr != nil || len(hints) != 1 {
		t.Fatalf("expected 1 hint persisted, got len=%d err=%v", len(hints), listErr)
	}
}
