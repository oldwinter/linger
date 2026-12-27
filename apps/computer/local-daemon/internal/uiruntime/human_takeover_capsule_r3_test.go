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

func makeLossyTakeoverSnapshot(kind, marker string) TakeoverBoundarySnapshot {
	switch kind {
	case "tail_index_20":
		els := make([]TakeoverAXElementSummary, 25)
		for i := range els {
			els[i] = TakeoverAXElementSummary{
				Role:  "AXButton",
				Title: fmt.Sprintf("Toolbar Item %d", i),
				State: "enabled",
			}
		}
		els[20] = TakeoverAXElementSummary{Role: "AXStaticText", Title: marker, State: "enabled"}
		return TakeoverBoundarySnapshot{
			AppBundleID: "com.acme.bi",
			AppName:     "BI Studio",
			WindowTitle: "Operations Dashboard",
			Elements:    els,
		}
	case "tail_index_501":
		els := make([]TakeoverAXElementSummary, 520)
		for i := range els {
			els[i] = TakeoverAXElementSummary{
				Role:  "AXButton",
				Title: fmt.Sprintf("Toolbar Item %d", i),
				State: "enabled",
			}
		}
		els[501] = TakeoverAXElementSummary{Role: "AXStaticText", Title: marker, State: "enabled"}
		return TakeoverBoundarySnapshot{
			AppBundleID: "com.acme.bi",
			AppName:     "BI Studio",
			WindowTitle: "Operations Dashboard",
			Elements:    els,
		}
	case "title_gt_160":
		return TakeoverBoundarySnapshot{
			AppBundleID: "com.acme.bi",
			AppName:     "BI Studio",
			WindowTitle: strings.Repeat("Quarterly Operations Report ", 7) + marker,
			Elements: []TakeoverAXElementSummary{
				{Role: "AXButton", Title: "Refresh", State: "enabled"},
			},
		}
	case "url_gt_512":
		return TakeoverBoundarySnapshot{
			AppBundleID: "com.acme.bi",
			AppName:     "BI Studio",
			WindowTitle: "Operations Dashboard",
			BrowserURL:  "https://bi.acme.example/reports?" + strings.Repeat("filter=active&", 40) + "tenant=" + marker,
			Elements: []TakeoverAXElementSummary{
				{Role: "AXButton", Title: "Refresh", State: "enabled"},
			},
		}
	default:
		panic("unknown lossy snapshot kind: " + kind)
	}
}

func TestTakeoverCapsule_R3_P1_InPlaceRuleUpdateFailsClosedOnLossySnapshots(t *testing.T) {
	t.Parallel()

	const marker = "AcmePayrollVault"
	initialRules := []PrivacyExclusionRule{
		{ID: "rule-shared", Pattern: "UnrelatedApp", Policy: PrivacyExclusionBlockAll},
	}
	updatedRules := []PrivacyExclusionRule{
		{ID: "rule-shared", Pattern: marker, Policy: PrivacyExclusionBlockAll},
	}

	kinds := []string{"tail_index_20", "tail_index_501", "title_gt_160", "url_gt_512"}
	for _, kind := range kinds {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()

			// 1. Direct snapshot evaluation fails closed when same rule ID updates pattern in-place.
			raw := makeLossyTakeoverSnapshot(kind, marker)
			sanitized, d0 := SanitizeAndEvaluateTakeoverSnapshot(raw, initialRules)
			if d0.Sensitive {
				t.Fatalf("expected initial snapshot to be clean under unrelated rule, got %+v", d0)
			}
			if !sanitized.lossy {
				t.Fatalf("expected %s snapshot to be marked lossy", kind)
			}
			// Re-evaluation under unchanged rules remains clean.
			if dSame := EvaluateTakeoverSnapshotPrivacy(&sanitized, initialRules); dSame.Sensitive {
				t.Fatalf("expected unchanged rules to remain clean, got %+v", dSame)
			}
			// Same rule ID with updated pattern MUST fail closed on lossy snapshot.
			if dChanged := EvaluateTakeoverSnapshotPrivacy(&sanitized, updatedRules); !dChanged.Sensitive {
				t.Fatalf("expected EvaluateTakeoverSnapshotPrivacy to fail closed on %s after in-place rule update", kind)
			}
			if _, dChanged := SanitizeAndEvaluateTakeoverSnapshot(sanitized, updatedRules); !dChanged.Sensitive {
				t.Fatalf("expected SanitizeAndEvaluateTakeoverSnapshot to fail closed on %s after in-place rule update", kind)
			}

			// 2. End-to-end controller cycle: before capture happens under initialRules,
			// rule-shared is updated in-place before ResumeNow -> MUST fail closed (0 published).
			var snapCalls atomic.Int32
			ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor:           &capsuleNoopInputMonitor{},
				PrivacyExclusions: initialRules,
				BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
					if snapCalls.Add(1) == 1 {
						return makeLossyTakeoverSnapshot(kind, marker), nil
					}
					return TakeoverBoundarySnapshot{
						AppBundleID: "com.acme.bi",
						AppName:     "BI Studio",
						WindowTitle: "Operations Dashboard - Updated",
						Elements: []TakeoverAXElementSummary{
							{Role: "AXButton", Title: "Export CSV", State: "enabled"},
						},
					}, nil
				},
			})
			defer ctrl.Close()

			_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
				OperationID:  "op-p1-" + kind,
				RoomID:       "room-p1-" + kind,
				AgentID:      "agent-p1",
				WorkspaceDir: t.TempDir(),
			})
			defer release()

			ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
			waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
				t.Fatal(err)
			}

			// Modify the rule pattern in-place keeping the exact same rule ID.
			ctrl.SetPrivacyExclusions(updatedRules)

			ctrl.ResumeNow()
			if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
				t.Fatal(err)
			}

			snap := ctrl.Snapshot()
			if snap.PendingCapsule != nil {
				t.Fatalf("expected 0 published capsules on %s after in-place rule update, got %+v", kind, snap.PendingCapsule)
			}
			if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
				t.Fatalf("expected SensitiveSkipped=true on %s, got %+v", kind, snap.LastCapsuleOutcome)
			}
			if ctrl.SensitiveSkippedCount() < 1 {
				t.Fatalf("expected SensitiveSkippedCount>=1 on %s, got %d", kind, ctrl.SensitiveSkippedCount())
			}
		})
	}

	t.Run("non_lossy_snapshot_reevaluates_cleanly_and_sensitive_remains_sticky", func(t *testing.T) {
		t.Parallel()
		small := TakeoverBoundarySnapshot{
			AppBundleID: "com.acme.bi",
			AppName:     "BI Studio",
			WindowTitle: "Dashboard",
			Elements: []TakeoverAXElementSummary{
				{Role: "AXButton", Title: "Refresh", State: "enabled"},
			},
		}
		sanitized, d := SanitizeAndEvaluateTakeoverSnapshot(small, initialRules)
		if d.Sensitive || sanitized.lossy {
			t.Fatalf("expected non-lossy clean snapshot, got sensitive=%v lossy=%v", d.Sensitive, sanitized.lossy)
		}
		// Unrelated rule update on non-lossy snapshot stays clean.
		if d2 := EvaluateTakeoverSnapshotPrivacy(&sanitized, updatedRules); d2.Sensitive {
			t.Fatalf("expected non-lossy snapshot to stay clean against unrelated rule, got %+v", d2)
		}
		// Matching rule update catches retained element.
		matching := []PrivacyExclusionRule{{ID: "rule-shared", Pattern: "Refresh", Policy: PrivacyExclusionBlockAll}}
		sensOut, d3 := SanitizeAndEvaluateTakeoverSnapshot(sanitized, matching)
		if !d3.Sensitive {
			t.Fatalf("expected matching rule to trip on retained element")
		}
		// Sticky sensitive decision MUST NOT downgrade when rules are later cleared.
		if d4 := EvaluateTakeoverSnapshotPrivacy(&sensOut, nil); !d4.Sensitive {
			t.Fatalf("expected prior sensitive decision to remain sticky after clearing rules, got %+v", d4)
		}
	})
}

func TestTakeoverCapsule_R3_P1_ProviderChangesAcrossEarlyLatePublishedPhases(t *testing.T) {
	t.Parallel()

	const marker = "SecretPayrollTail"
	initialRules := []PrivacyExclusionRule{
		{ID: "prov-1", Pattern: "BenignOther", Policy: PrivacyExclusionBlockAll},
	}
	updatedRules := []PrivacyExclusionRule{
		{ID: "prov-1", Pattern: marker, Policy: PrivacyExclusionBlockAll},
	}

	kinds := []string{"tail_index_20", "tail_index_501", "title_gt_160", "url_gt_512"}
	phases := []string{"early", "late", "published"}

	for _, phase := range phases {
		for _, kind := range kinds {
			t.Run(phase+"_"+kind, func(t *testing.T) {
				t.Parallel()

				var mu sync.Mutex
				currentRules := initialRules
				setProviderRules := func(r []PrivacyExclusionRule) {
					mu.Lock()
					currentRules = r
					mu.Unlock()
				}

				sumStarted := make(chan struct{}, 1)
				sumRelease := make(chan struct{})
				var snapCalls atomic.Int32
				wsDir := t.TempDir()

				ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
					Monitor: &capsuleNoopInputMonitor{},
					PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
						mu.Lock()
						defer mu.Unlock()
						return currentRules
					},
					BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
						if snapCalls.Add(1) == 1 {
							return makeLossyTakeoverSnapshot(kind, marker), nil
						}
						return TakeoverBoundarySnapshot{
							AppBundleID: "com.acme.bi",
							AppName:     "BI Studio",
							WindowTitle: "Operations Dashboard - Tab 2",
							Elements: []TakeoverAXElementSummary{
								{Role: "AXButton", Title: "Export CSV", State: "enabled"},
							},
						}, nil
					},
					CapsuleSummarizer: func(ctx context.Context, _ TakeoverSummaryRequest) (string, error) {
						if phase == "late" {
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
				})
				defer ctrl.Close()

				_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
					OperationID:  "op-prov-" + phase + "-" + kind,
					RoomID:       "room-prov-" + phase + "-" + kind,
					AgentID:      "agent-prov",
					WorkspaceDir: wsDir,
				})
				defer release()

				ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
				waitCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
					t.Fatal(err)
				}

				if phase == "early" {
					setProviderRules(updatedRules)
				}

				ctrl.ResumeNow()

				if phase == "late" {
					select {
					case <-sumStarted:
					case <-time.After(2 * time.Second):
						t.Fatalf("timed out waiting for summarizer to start")
					}
					setProviderRules(updatedRules)
					close(sumRelease)
				}

				if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
					t.Fatal(err)
				}

				if phase == "published" {
					beforeSnap := ctrl.Snapshot()
					if beforeSnap.PendingCapsule == nil {
						t.Fatalf("expected published capsule before provider change")
					}
					capID := beforeSnap.PendingCapsule.CapsuleID
					roomID := beforeSnap.PendingCapsule.RoomID

					// Provider changes AFTER publication; both RememberTakeoverCapsule
					// and Snapshot MUST fail closed / retract and write 0 bytes to disk.
					setProviderRules(updatedRules)

					_, _, remErr := ctrl.RememberTakeoverCapsule(capID, roomID, "")
					if !errors.Is(remErr, ErrCapsuleSensitiveSkipped) {
						t.Fatalf("expected ErrCapsuleSensitiveSkipped after published provider change, got %v", remErr)
					}
					if _, statErr := os.Stat(filepath.Join(wsDir, CUAHintsFileName)); !os.IsNotExist(statErr) {
						t.Fatalf("expected 0 bytes written to hints file, stat err=%v", statErr)
					}
				}

				snap := ctrl.Snapshot()
				if snap.PendingCapsule != nil {
					t.Fatalf("expected nil PendingCapsule after %s provider change on %s, got %+v", phase, kind, snap.PendingCapsule)
				}
				if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
					t.Fatalf("expected SensitiveSkipped=true after %s provider change on %s, got %+v", phase, kind, snap.LastCapsuleOutcome)
				}
				if ctrl.SensitiveSkippedCount() < 1 {
					t.Fatalf("expected SensitiveSkippedCount>=1, got %d", ctrl.SensitiveSkippedCount())
				}
			})
		}
	}

	t.Run("published_snapshot_retracts_immediately_on_provider_change", func(t *testing.T) {
		t.Parallel()
		var mu sync.Mutex
		currentRules := initialRules
		var snapCalls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
				mu.Lock()
				defer mu.Unlock()
				return currentRules
			},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if snapCalls.Add(1) == 1 {
					return makeLossyTakeoverSnapshot("tail_index_501", marker), nil
				}
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Operations Dashboard - Tab 2",
					Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Export CSV"}},
				}, nil
			},
		})
		defer ctrl.Close()

		_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
			OperationID:  "op-retract-snap",
			RoomID:       "room-retract-snap",
			AgentID:      "agent-retract",
			WorkspaceDir: t.TempDir(),
		})
		defer release()

		ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
		waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}
		ctrl.ResumeNow()
		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}
		if ctrl.Snapshot().PendingCapsule == nil {
			t.Fatalf("expected pending capsule before provider update")
		}
		mu.Lock()
		currentRules = updatedRules
		mu.Unlock()

		retracted := ctrl.Snapshot()
		if retracted.PendingCapsule != nil {
			t.Fatalf("expected Snapshot() to retract published lossy capsule after provider change, got %+v", retracted.PendingCapsule)
		}
		if retracted.LastCapsuleOutcome == nil || !retracted.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected SensitiveSkipped outcome after retraction, got %+v", retracted.LastCapsuleOutcome)
		}
	})
}

func TestTakeoverCapsule_R3_P2_LateSensitiveObservationDuringInFlightSynthesisAbortsPublication(t *testing.T) {
	t.Parallel()

	for _, ignoreCtx := range []bool{false, true} {
		name := "summarizer_respects_ctx"
		if ignoreCtx {
			name = "summarizer_ignores_ctx_and_returns_summary"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			sumStarted := make(chan struct{}, 1)
			sumRelease := make(chan struct{})
			var ctxCanceled atomic.Bool
			var snapCalls atomic.Int32
			var publishedAny atomic.Bool

			ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor: &capsuleNoopInputMonitor{},
				BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
					if snapCalls.Add(1) == 1 {
						return TakeoverBoundarySnapshot{
							AppBundleID: "com.acme.bi",
							AppName:     "BI Studio",
							WindowTitle: "Dashboard",
							Elements: []TakeoverAXElementSummary{
								{Role: "AXButton", Title: "Filter", State: "enabled"},
							},
						}, nil
					}
					// Title-only after probe (0 elements) so synthesis waits for FreshObservation.
					return TakeoverBoundarySnapshot{
						AppBundleID: "com.acme.bi",
						AppName:     "BI Studio",
						WindowTitle: "Dashboard - Settings",
					}, nil
				},
				CapsuleSummarizer: func(ctx context.Context, _ TakeoverSummaryRequest) (string, error) {
					select {
					case sumStarted <- struct{}{}:
					default:
					}
					if ignoreCtx {
						<-sumRelease
						return "In BI Studio: click Save", nil
					}
					select {
					case <-ctx.Done():
						ctxCanceled.Store(true)
						return "", ctx.Err()
					case <-sumRelease:
						return "In BI Studio: click Save", nil
					}
				},
			})
			defer ctrl.Close()

			unsub := ctrl.Subscribe(func(s HumanTakeoverSnapshot) {
				if s.PendingCapsule != nil {
					publishedAny.Store(true)
				}
			})
			defer unsub()

			_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
				OperationID:  "op-p2-" + name,
				RoomID:       "room-p2-" + name,
				AgentID:      "agent-p2",
				WorkspaceDir: t.TempDir(),
			})
			defer release()

			ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
			waitCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
				t.Fatal(err)
			}

			// Resume enters awaitingFreshObs because afterSnap is title-only without elements.
			ctrl.ResumeNow()
			if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
				t.Fatal(err)
			}

			// Feed benign FreshObservation to kick off async synthesis.
			ctrl.CompleteTakeoverCapsuleWithObservation("op-p2-"+name, TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Dashboard - Settings",
				Elements: []TakeoverAXElementSummary{
					{Role: "AXButton", Title: "Save", State: "enabled"},
				},
			})

			// Wait until summarizer is deterministically mid-flight.
			select {
			case <-sumStarted:
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for in-flight summarizer")
			}

			// Now a late sensitive observation arrives mid-synthesis!
			ctrl.CompleteTakeoverCapsuleWithObservation("op-p2-"+name, TakeoverBoundarySnapshot{
				AppBundleID:     "com.acme.bi",
				AppName:         "BI Studio",
				WindowTitle:     "Enter 2FA OTP verification code",
				IsSecureFocused: true,
			})

			close(sumRelease)
			if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
				t.Fatal(err)
			}

			snap := ctrl.Snapshot()
			if snap.PendingCapsule != nil {
				t.Fatalf("expected PendingCapsule=nil after late sensitive observation mid-synthesis, got %+v", snap.PendingCapsule)
			}
			if publishedAny.Load() {
				t.Fatalf("expected 0 published capsules across subscribers")
			}
			if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
				t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
			}
			if ctrl.SensitiveSkippedCount() < 1 {
				t.Fatalf("expected SensitiveSkippedCount>=1, got %d", ctrl.SensitiveSkippedCount())
			}
			if !ignoreCtx && !ctxCanceled.Load() {
				t.Fatalf("expected in-flight summarizer context to be canceled by late sensitive observation")
			}
		})
	}
}

func TestTakeoverCapsule_R3_P3_PostResumeIdleDoesNotScanUnrelatedRooms(t *testing.T) {
	t.Parallel()

	var providerCalls atomic.Int32
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
			providerCalls.Add(1)
			return nil
		},
	})
	defer ctrl.Close()

	// Seed 512 unrelated rooms with live pending capsules and a prior pause on
	// op-idle-target whose own capsule is no longer pending.
	_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
		OperationID: "op-idle-target",
		RoomID:      "room-idle-target",
		AgentID:     "agent-idle",
	})
	defer release()

	ctrl.mu.Lock()
	ctrl.activeOpMap["op-idle-target"].capsulePauseID = "pause-finished-1"
	ctrl.activeOpMap["op-idle-target"].capsuleFreshObsPending = false
	ctrl.roomPendingCapsules = make(map[string]*pendingCapsuleRecord, 512)
	farFuture := ctrl.clock.NowMono() + time.Hour
	for i := 0; i < 512; i++ {
		rid := fmt.Sprintf("unrelated-room-%03d", i)
		ctrl.roomPendingCapsules[rid] = &pendingCapsuleRecord{
			capsule: TakeoverHintCapsule{
				CapsuleID: fmt.Sprintf("cap-%03d", i),
				PauseID:   fmt.Sprintf("pause-unrelated-%03d", i),
				RoomID:    rid,
			},
			expiresMono: farFuture,
		}
	}
	ctrl.mu.Unlock()

	largeSnap := makeBenignTakeoverSnapshot(1000)
	for i := 0; i < 100; i++ {
		ctrl.CompleteTakeoverCapsuleWithObservation("op-idle-target", largeSnap)
	}
	if got := providerCalls.Load(); got != 0 {
		t.Fatalf("expected 0 provider calls on post-resume idle completion, got %d", got)
	}
	ctrl.mu.Lock()
	remainingRooms := len(ctrl.roomPendingCapsules)
	ctrl.mu.Unlock()
	if remainingRooms != 512 {
		t.Fatalf("expected unrelated rooms untouched, got %d", remainingRooms)
	}
}

func BenchmarkCompleteTakeoverCapsuleWithObservationIdle512Rooms(b *testing.B) {
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
	})
	defer ctrl.Close()

	_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
		OperationID: "op-bench-idle-512",
		RoomID:      "room-bench-idle-512",
		AgentID:     "agent-bench-idle-512",
	})
	defer release()

	ctrl.mu.Lock()
	ctrl.activeOpMap["op-bench-idle-512"].capsulePauseID = "pause-prior-512"
	ctrl.activeOpMap["op-bench-idle-512"].capsuleFreshObsPending = false
	ctrl.roomPendingCapsules = make(map[string]*pendingCapsuleRecord, 512)
	farFuture := ctrl.clock.NowMono() + time.Hour
	for i := 0; i < 512; i++ {
		rid := fmt.Sprintf("unrelated-room-%03d", i)
		ctrl.roomPendingCapsules[rid] = &pendingCapsuleRecord{
			capsule: TakeoverHintCapsule{
				CapsuleID: fmt.Sprintf("cap-%03d", i),
				PauseID:   fmt.Sprintf("pause-unrelated-%03d", i),
				RoomID:    rid,
			},
			expiresMono: farFuture,
		}
	}
	ctrl.mu.Unlock()

	snap := makeBenignTakeoverSnapshot(1000)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ctrl.CompleteTakeoverCapsuleWithObservation("op-bench-idle-512", snap)
	}
}
