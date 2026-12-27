package uiruntime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeRetainedNonLossyAX19Pair(marker string) (TakeoverBoundarySnapshot, TakeoverBoundarySnapshot) {
	makeElems := func(first TakeoverAXElementSummary) []TakeoverAXElementSummary {
		els := make([]TakeoverAXElementSummary, MaxTakeoverBoundaryElements)
		els[0] = first
		for i := 1; i < MaxTakeoverBoundaryElements-1; i++ {
			els[i] = TakeoverAXElementSummary{
				Role:  "AXButton",
				Title: fmt.Sprintf("Toolbar Item %d", i),
				State: "enabled",
			}
		}
		els[MaxTakeoverBoundaryElements-1] = TakeoverAXElementSummary{
			Role:  "AXStaticText",
			Title: marker,
			State: "enabled",
		}
		return els
	}
	before := TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.bi",
		AppName:     "BI Studio",
		WindowTitle: "Operations Dashboard",
		Elements:    makeElems(TakeoverAXElementSummary{Role: "AXButton", Title: "Filter", State: "enabled"}),
	}
	after := TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.bi",
		AppName:     "BI Studio",
		WindowTitle: "Operations Dashboard",
		Elements:    makeElems(TakeoverAXElementSummary{Role: "AXMenuItem", Title: "Export CSV", State: "selected"}),
	}
	return before, after
}

func TestTakeoverCapsule_R4_P1_RetainedNonLossyAX19ExclusionUpdateFailsClosed(t *testing.T) {
	t.Parallel()

	const marker = "AcmeRetainedAX19Vault"
	initialRules := []PrivacyExclusionRule{
		{ID: "rule-shared", Pattern: "UnrelatedAppOnly", Policy: PrivacyExclusionBlockAll},
	}
	sameIDUpdatedRules := []PrivacyExclusionRule{
		{ID: "rule-shared", Pattern: marker, Policy: PrivacyExclusionBlockAll},
	}
	newRuleUpdatedRules := []PrivacyExclusionRule{
		{ID: "rule-shared", Pattern: "UnrelatedAppOnly", Policy: PrivacyExclusionBlockAll},
		{ID: "rule-ax19", Pattern: marker, Policy: PrivacyExclusionBlockAll},
	}

	// Prove up front that both snapshots are strictly non-lossy (20 AX rows,
	// retained row index 19) and initially clean under initialRules.
	checkBefore, checkAfter := makeRetainedNonLossyAX19Pair(marker)
	sanBefore, dBefore := SanitizeAndEvaluateTakeoverSnapshot(checkBefore, initialRules)
	sanAfter, dAfter := SanitizeAndEvaluateTakeoverSnapshot(checkAfter, initialRules)
	if dBefore.Sensitive || dAfter.Sensitive {
		t.Fatalf("expected non-lossy pair to be clean under initialRules, got before=%+v after=%+v", dBefore, dAfter)
	}
	if sanBefore.lossy || sanAfter.lossy {
		t.Fatalf("expected lossy==false for 20-row snapshots, got before.lossy=%v after.lossy=%v", sanBefore.lossy, sanAfter.lossy)
	}
	if len(sanBefore.Elements) != 20 || sanBefore.Elements[19].Title != marker {
		t.Fatalf("expected retained AX row 19 to contain %q, got len=%d row19=%+v", marker, len(sanBefore.Elements), sanBefore.Elements[19])
	}

	type updateCase struct {
		name     string
		source   string // "setter" | "provider"
		newRules []PrivacyExclusionRule
	}
	updateCases := []updateCase{
		{name: "setter_same_id", source: "setter", newRules: sameIDUpdatedRules},
		{name: "setter_new_rule", source: "setter", newRules: newRuleUpdatedRules},
		{name: "provider_same_id", source: "provider", newRules: sameIDUpdatedRules},
		{name: "provider_new_rule", source: "provider", newRules: newRuleUpdatedRules},
	}
	phases := []string{"in_flight_synthesis", "after_publication", "before_remember"}

	for _, uc := range updateCases {
		for _, phase := range phases {
			t.Run(uc.name+"_"+phase, func(t *testing.T) {
				t.Parallel()

				var provMu sync.Mutex
				provRules := initialRules
				setProviderRules := func(r []PrivacyExclusionRule) {
					provMu.Lock()
					provRules = r
					provMu.Unlock()
				}

				beforeSnap, afterSnap := makeRetainedNonLossyAX19Pair(marker)
				sumStarted := make(chan struct{}, 1)
				sumRelease := make(chan struct{})
				var snapCalls atomic.Int32
				var publishedDuringInFlight atomic.Bool
				wsDir := t.TempDir()

				opts := HumanTakeoverOptions{
					Monitor: &capsuleNoopInputMonitor{},
					BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
						if snapCalls.Add(1) == 1 {
							return beforeSnap, nil
						}
						return afterSnap, nil
					},
					CapsuleSummarizer: func(ctx context.Context, _ TakeoverSummaryRequest) (string, error) {
						if phase == "in_flight_synthesis" {
							select {
							case sumStarted <- struct{}{}:
							default:
							}
							select {
							case <-sumRelease:
							case <-ctx.Done():
								return "", ctx.Err()
							}
						}
						return "In BI Studio: click Export CSV", nil
					},
				}
				if uc.source == "setter" {
					opts.PrivacyExclusions = initialRules
				} else {
					opts.PrivacyExclusionsProvider = func() []PrivacyExclusionRule {
						provMu.Lock()
						defer provMu.Unlock()
						return provRules
					}
				}

				ctrl := NewHumanTakeoverController(opts)
				defer ctrl.Close()

				if phase == "in_flight_synthesis" {
					unsub := ctrl.Subscribe(func(s HumanTakeoverSnapshot) {
						if s.PendingCapsule != nil {
							publishedDuringInFlight.Store(true)
						}
					})
					defer unsub()
				}

				roomID := "room-r4-" + uc.name + "-" + phase
				_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
					OperationID:  "op-r4-" + uc.name + "-" + phase,
					RoomID:       roomID,
					AgentID:      "agent-r4",
					WorkspaceDir: wsDir,
				})
				defer release()

				applyExclusionUpdate := func() {
					if uc.source == "setter" {
						ctrl.SetPrivacyExclusions(uc.newRules)
					} else {
						setProviderRules(uc.newRules)
					}
				}

				ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
				waitCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
					t.Fatal(err)
				}

				ctrl.ResumeNow()

				if phase == "in_flight_synthesis" {
					select {
					case <-sumStarted:
					case <-time.After(2 * time.Second):
						t.Fatalf("timed out waiting for in-flight summarizer")
					}
					applyExclusionUpdate()
					close(sumRelease)
				}

				if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
					t.Fatal(err)
				}

				switch phase {
				case "in_flight_synthesis":
					if publishedDuringInFlight.Load() {
						t.Fatalf("expected 0 published summaries during in-flight %s update", uc.name)
					}
				case "after_publication":
					pubSnap := ctrl.Snapshot()
					if pubSnap.PendingCapsule == nil {
						t.Fatalf("expected published capsule before %s update", uc.name)
					}
					if strings.Contains(pubSnap.PendingCapsule.Summary, marker) {
						t.Fatalf("expected reduced capsule summary to omit retained row 19 marker, got %q", pubSnap.PendingCapsule.Summary)
					}
					capID := pubSnap.PendingCapsule.CapsuleID

					applyExclusionUpdate()

					retracted := ctrl.Snapshot()
					if retracted.PendingCapsule != nil || retracted.RoomStates[roomID].PendingCapsule != nil {
						t.Fatalf("expected published capsule retracted after %s update, got global=%+v room=%+v", uc.name, retracted.PendingCapsule, retracted.RoomStates[roomID].PendingCapsule)
					}
					if _, _, remErr := ctrl.RememberTakeoverCapsule(capID, roomID, ""); remErr == nil {
						t.Fatalf("expected RememberTakeoverCapsule to fail after %s retraction", uc.name)
					}
				case "before_remember":
					pubSnap := ctrl.Snapshot()
					if pubSnap.PendingCapsule == nil {
						t.Fatalf("expected published capsule before %s update", uc.name)
					}
					capID := pubSnap.PendingCapsule.CapsuleID

					// Update exclusions right before Remember without calling Snapshot() first.
					applyExclusionUpdate()

					_, _, remErr := ctrl.RememberTakeoverCapsule(capID, roomID, "")
					if uc.source == "provider" {
						if !errors.Is(remErr, ErrCapsuleSensitiveSkipped) {
							t.Fatalf("expected ErrCapsuleSensitiveSkipped on provider update before Remember, got %v", remErr)
						}
					} else if remErr == nil {
						t.Fatalf("expected RememberTakeoverCapsule to reject capsule after setter update")
					}
				}

				snap := ctrl.Snapshot()
				if snap.PendingCapsule != nil {
					t.Fatalf("expected PendingCapsule=nil, got %+v", snap.PendingCapsule)
				}
				if rs := snap.RoomStates[roomID]; rs.PendingCapsule != nil {
					t.Fatalf("expected room PendingCapsule=nil, got %+v", rs.PendingCapsule)
				}
				if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
					t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
				}
				if ctrl.SensitiveSkippedCount() < 1 {
					t.Fatalf("expected SensitiveSkippedCount>=1, got %d", ctrl.SensitiveSkippedCount())
				}
				if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
					t.Fatalf("expected 0 persisted hints on disk, stat err=%v", statErr)
				}
			})
		}
	}

	t.Run("setter_during_remember_workspace_resolve_fails_closed", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		beforeSnap, afterSnap := makeRetainedNonLossyAX19Pair(marker)
		enteredResolve := make(chan struct{}, 1)
		releaseResolve := make(chan struct{})
		var resolveCalls atomic.Int32
		var snapCalls atomic.Int32

		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor:           &capsuleNoopInputMonitor{},
			PrivacyExclusions: initialRules,
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if snapCalls.Add(1) == 1 {
					return beforeSnap, nil
				}
				return afterSnap, nil
			},
			WorkspaceResolver: func(_ HumanTakeoverOperation) string {
				if resolveCalls.Add(1) == 1 {
					return ""
				}
				select {
				case enteredResolve <- struct{}{}:
				default:
				}
				<-releaseResolve
				return wsDir
			},
		})
		defer ctrl.Close()

		pubSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID: "op-r4-toctou",
			RoomID:      "room-r4-toctou",
			AgentID:     "agent-r4-toctou",
		})
		if pubSnap.PendingCapsule == nil {
			t.Fatalf("expected pending capsule before Remember")
		}
		capID := pubSnap.PendingCapsule.CapsuleID

		errCh := make(chan error, 1)
		go func() {
			_, _, err := ctrl.RememberTakeoverCapsule(capID, "room-r4-toctou", "")
			errCh <- err
		}()

		select {
		case <-enteredResolve:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for WorkspaceResolver")
		}
		ctrl.SetPrivacyExclusions(sameIDUpdatedRules)
		close(releaseResolve)

		select {
		case err := <-errCh:
			if !errors.Is(err, ErrCapsuleSensitiveSkipped) {
				t.Fatalf("expected ErrCapsuleSensitiveSkipped during concurrent setter update, got %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for RememberTakeoverCapsule")
		}

		finalSnap := ctrl.Snapshot()
		if finalSnap.PendingCapsule != nil {
			t.Fatalf("expected PendingCapsule=nil, got %+v", finalSnap.PendingCapsule)
		}
		if ctrl.SensitiveSkippedCount() < 1 {
			t.Fatalf("expected SensitiveSkippedCount>=1, got %d", ctrl.SensitiveSkippedCount())
		}
		if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
			t.Fatalf("expected 0 persisted hints on disk, stat err=%v", statErr)
		}
	})

	t.Run("unchanged_exclusions_allow_publish_and_remember_for_non_lossy_ax19", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		beforeSnap, afterSnap := makeRetainedNonLossyAX19Pair(marker)
		var snapCalls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor:           &capsuleNoopInputMonitor{},
			PrivacyExclusions: initialRules,
			PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
				return initialRules
			},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if snapCalls.Add(1) == 1 {
					return beforeSnap, nil
				}
				return afterSnap, nil
			},
		})
		defer ctrl.Close()

		pubSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID:  "op-r4-clean",
			RoomID:       "room-r4-clean",
			AgentID:      "agent-r4-clean",
			WorkspaceDir: wsDir,
		})
		if pubSnap.PendingCapsule == nil {
			t.Fatalf("expected pending capsule when exclusions are unchanged")
		}
		// Re-applying identical rules must not spuriously purge the capsule.
		ctrl.SetPrivacyExclusions(initialRules)
		if _, afterRem, err := ctrl.RememberTakeoverCapsule(pubSnap.PendingCapsule.CapsuleID, "room-r4-clean", ""); err != nil {
			t.Fatalf("expected RememberTakeoverCapsule to succeed when exclusions are unchanged, got %v", err)
		} else if afterRem.PendingCapsule != nil {
			t.Fatalf("expected pending capsule cleared after Remember")
		}
		saved, err := NewCUAHintsStore(wsDir).List()
		if err != nil || len(saved) != 1 {
			t.Fatalf("expected 1 persisted hint when exclusions are unchanged, got len=%d err=%v", len(saved), err)
		}
	})
}
