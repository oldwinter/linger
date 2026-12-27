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
	"unicode/utf8"
)

type capsuleNoopInputMonitor struct{}

func (*capsuleNoopInputMonitor) Start(func(InputSignal)) (bool, error) { return true, nil }
func (*capsuleNoopInputMonitor) Stop()                                 {}

func runTakeoverCycle(
	t *testing.T,
	ctrl *HumanTakeoverController,
	op HumanTakeoverOperation,
) HumanTakeoverSnapshot {
	t.Helper()
	_, release := ctrl.AcquireOperationLease(op)
	defer release()

	ctrl.HandleSignal(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 100, Y: 100, IsAnchor: true})
	ctrl.HandleSignal(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 180, Y: 140, Click: true})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after pause failed: %v", err)
	}
	ctrl.ResumeNow()
	if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after resume failed: %v", err)
	}
	return ctrl.Snapshot()
}

func TestHumanTakeoverCapsule_PrivacyZeroRecordingRedTeam(t *testing.T) {
	t.Parallel()

	type scenario struct {
		name       string
		exclusions []PrivacyExclusionRule
		before     TakeoverBoundarySnapshot
		after      TakeoverBoundarySnapshot
		summarizer func(context.Context, TakeoverSummaryRequest) (string, error)
	}

	scenarios := []scenario{
		{
			name: "ax_secure_text_field_password_box",
			before: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.portal",
				AppName:     "Acme Portal",
				WindowTitle: "Sign In",
				Elements: []TakeoverAXElementSummary{
					{Role: "AXTextField", Title: "Email"},
					{Role: "AXSecureTextField", Title: "Password", IsSecure: true},
				},
			},
			after: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.portal",
				AppName:     "Acme Portal",
				WindowTitle: "Dashboard",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Export"}},
			},
		},
		{
			name: "password_manager_1password",
			before: TakeoverBoundarySnapshot{
				AppBundleID: "com.1password.1password",
				AppName:     "1Password",
				WindowTitle: "All Vaults",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Fill"}},
			},
			after: TakeoverBoundarySnapshot{
				AppBundleID: "com.1password.1password",
				AppName:     "1Password",
				WindowTitle: "All Vaults",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Copied"}},
			},
		},
		{
			name: "incognito_private_browser_window",
			before: TakeoverBoundarySnapshot{
				AppBundleID:     "com.google.chrome",
				AppName:         "Google Chrome",
				WindowTitle:     "Billing - Google Chrome (Incognito)",
				IsPrivateWindow: true,
				Elements:        []TakeoverAXElementSummary{{Role: "AXButton", Title: "Next"}},
			},
			after: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Billing - Google Chrome (Incognito)",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Done"}},
			},
		},
		{
			name: "otp_verification_code_window",
			before: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.sso",
				AppName:     "Acme SSO",
				WindowTitle: "\u8f93\u5165\u767b\u5f55\u9a8c\u8bc1\u7801 (OTP Verification)",
				Elements:    []TakeoverAXElementSummary{{Role: "AXTextField", Title: "6-digit code"}},
			},
			after: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.sso",
				AppName:     "Acme SSO",
				WindowTitle: "Home",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Reports"}},
			},
		},
		{
			name: "user_custom_privacy_shield_exclusion",
			exclusions: []PrivacyExclusionRule{
				{ID: "rule-hr", Pattern: "com.corp.payroll*", Policy: PrivacyExclusionBlockAll},
			},
			before: TakeoverBoundarySnapshot{
				AppBundleID: "com.corp.payroll.desktop",
				AppName:     "Corp Payroll",
				WindowTitle: "Compensation Table",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Filter"}},
			},
			after: TakeoverBoundarySnapshot{
				AppBundleID: "com.corp.payroll.desktop",
				AppName:     "Corp Payroll",
				WindowTitle: "Compensation Table",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Apply", State: "selected"}},
			},
		},
		{
			name: "bearer_token_in_window_or_text",
			before: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.debug",
				AppName:     "API Debugger",
				WindowTitle: "Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig987654321",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Send"}},
			},
			after: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.debug",
				AppName:     "API Debugger",
				WindowTitle: "Response 200",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Copy"}},
			},
		},
		{
			name: "summarizer_leaks_bearer_token_fail_closed",
			before: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "Acme BI",
				WindowTitle: "Monthly Report",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Date"}},
			},
			after: TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "Acme BI",
				WindowTitle: "Monthly Report",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Last Month", State: "selected"}},
			},
			summarizer: func(_ context.Context, _ TakeoverSummaryRequest) (string, error) {
				return "Used Bearer sk-secret-token-9999999999", nil
			},
		},
	}

	for _, sc := range scenarios {
		t.Run(sc.name, func(t *testing.T) {
			t.Parallel()
			wsDir := t.TempDir()
			var calls atomic.Int32
			ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor:           &capsuleNoopInputMonitor{},
				PrivacyExclusions: sc.exclusions,
				CapsuleSummarizer: sc.summarizer,
				BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
					if calls.Add(1) == 1 {
						return sc.before, nil
					}
					return sc.after, nil
				},
			})
			defer ctrl.Close()

			snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
				OperationID:  "op-" + sc.name,
				RoomID:       "room-sec",
				AgentID:      "agent-sec",
				WorkspaceDir: wsDir,
			})

			if snap.PendingCapsule != nil {
				t.Fatalf("expected nil PendingCapsule on sensitive scenario %q, got %+v", sc.name, snap.PendingCapsule)
			}
			if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
				t.Fatalf("expected LastCapsuleOutcome.SensitiveSkipped=true for %q, got %+v", sc.name, snap.LastCapsuleOutcome)
			}
			if ctrl.SensitiveSkippedCount() != 1 {
				t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
			}
			hintsPath := filepath.Join(wsDir, CUAHintsFileName)
			if _, err := os.Stat(hintsPath); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("expected 0 bytes written to %s, stat err=%v", hintsPath, err)
			}
		})
	}
}

func TestHumanTakeoverCapsule_ZeroSilentWritesAcross10Takeovers(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	var step atomic.Int32

	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			n := step.Add(1)
			if n%2 == 1 {
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Sales Overview",
					Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Filter"}},
				}, nil
			}
			return TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Sales Overview",
				Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: fmt.Sprintf("Month-%d", n), State: "selected"}},
			}, nil
		},
	})
	defer ctrl.Close()

	for i := 0; i < 10; i++ {
		snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID:  fmt.Sprintf("op-%d", i),
			RoomID:       "room-bi",
			AgentID:      "agent-bi",
			WorkspaceDir: wsDir,
		})
		if snap.PendingCapsule == nil {
			t.Fatalf("cycle %d: expected in-memory pending capsule", i)
		}
		if i%2 == 0 {
			cleared, afterDismiss := ctrl.DismissTakeoverCapsule(snap.PendingCapsule.CapsuleID, "room-bi")
			if !cleared || afterDismiss.PendingCapsule != nil {
				t.Fatalf("cycle %d: expected dismiss to clear pending capsule", i)
			}
		}
	}

	hintsPath := filepath.Join(wsDir, CUAHintsFileName)
	if _, err := os.Stat(hintsPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected 0 silent disk writes across 10 unconfirmed takeovers, stat err=%v", err)
	}
}

func TestHumanTakeoverCapsule_SummaryCapAndLocalSummarizer(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	var calls atomic.Int32

	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			if calls.Add(1) == 1 {
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Report",
					WindowTitle: "Q4 Revenue",
					Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
				}, nil
			}
			return TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Report",
				WindowTitle: "Q4 Revenue",
				Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Last Month", State: "selected"}},
			}, nil
		},
		CapsuleSummarizer: func(_ context.Context, req TakeoverSummaryRequest) (string, error) {
			if req.MaxRunes != MaxCUAHintRunes {
				t.Errorf("expected MaxRunes=%d, got %d", MaxCUAHintRunes, req.MaxRunes)
			}
			return "Click the top-right gear icon in BI Report, pick Last Month from the custom popup, and confirm export", nil
		},
	})
	defer ctrl.Close()

	snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
		OperationID:  "op-sum",
		RoomID:       "room-sum",
		AgentID:      "agent-sum",
		WorkspaceDir: wsDir,
	})
	if snap.PendingCapsule == nil {
		t.Fatalf("expected pending capsule")
	}
	if n := utf8.RuneCountInString(snap.PendingCapsule.Summary); n == 0 || n > MaxCUAHintRunes {
		t.Fatalf("expected summary within 1..%d runes, got %d (%q)", MaxCUAHintRunes, n, snap.PendingCapsule.Summary)
	}

	saved, afterRemember, err := ctrl.RememberTakeoverCapsule(snap.PendingCapsule.CapsuleID, "room-sum", "")
	if err != nil {
		t.Fatalf("RememberTakeoverCapsule failed: %v", err)
	}
	if afterRemember.PendingCapsule != nil {
		t.Fatalf("expected pending capsule cleared after remember")
	}
	if saved.AppBundleID != "com.acme.bi" || utf8.RuneCountInString(saved.ConciseHint) > MaxCUAHintRunes {
		t.Fatalf("unexpected saved hint: %+v", saved)
	}

	fi, err := os.Stat(filepath.Join(wsDir, CUAHintsFileName))
	if err != nil {
		t.Fatalf("expected hints file on disk after explicit confirm: %v", err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions, got %o", fi.Mode().Perm())
	}
}

func TestCUAHintsStore_50LRUAndSymlinkRejection(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	store := NewCUAHintsStore(wsDir)

	base := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	idx := 0
	store.now = func() time.Time {
		idx++
		return base.Add(time.Duration(idx) * time.Second)
	}

	// Insert 55 distinct entries.
	var firstID string
	for i := 0; i < 55; i++ {
		saved, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.erp",
			WindowTitlePattern: fmt.Sprintf("Panel-%02d", i),
			ConciseHint:        fmt.Sprintf("Click gear menu #%02d", i),
		}, nil)
		if err != nil {
			t.Fatalf("Remember %d failed: %v", i, err)
		}
		if i == 0 {
			firstID = saved.ID
		}
		// Touch entry #0 midway so it becomes fresher than entries #1..#5.
		if i == 25 {
			matched := store.MatchForWindow("com.acme.erp", "Panel-00", nil, 3, true)
			if len(matched) != 1 || matched[0].ID != firstID {
				t.Fatalf("expected Panel-00 match, got %+v", matched)
			}
		}
	}

	all, err := store.List()
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(all) != MaxCUAHintsPerWorkspace {
		t.Fatalf("expected LRU cap=%d, got %d", MaxCUAHintsPerWorkspace, len(all))
	}
	foundFirst := false
	for _, h := range all {
		if h.ID == firstID {
			foundFirst = true
		}
		if h.WindowTitlePattern == "Panel-01" {
			t.Fatalf("expected least-recently-used Panel-01 to be evicted")
		}
	}
	if !foundFirst {
		t.Fatalf("expected recently touched Panel-00 to survive LRU eviction")
	}

	// Symlink rejection check.
	symDir := t.TempDir()
	outsideFile := filepath.Join(t.TempDir(), "escape.json")
	if err := os.WriteFile(outsideFile, []byte(`{"version":1,"hints":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(symDir, CUAHintsFileName)); err != nil {
		t.Fatal(err)
	}
	symStore := NewCUAHintsStore(symDir)
	if _, err := symStore.List(); !errors.Is(err, ErrCUAHintUnsafePath) {
		t.Fatalf("expected ErrCUAHintUnsafePath on symlinked List, got %v", err)
	}
	if _, err := symStore.Remember(CUAHintEntry{
		AppBundleID: "com.acme.erp",
		ConciseHint: "Click Save",
	}, nil); !errors.Is(err, ErrCUAHintUnsafePath) {
		t.Fatalf("expected ErrCUAHintUnsafePath on symlinked Remember, got %v", err)
	}
}

func TestCUAHintsStore_RecallMax3AndPromptIsolation(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	store := NewCUAHintsStore(wsDir)
	base := time.Date(2026, 12, 25, 11, 0, 0, 0, time.UTC)
	tick := 0
	store.now = func() time.Time {
		tick++
		return base.Add(time.Duration(tick) * time.Minute)
	}

	for i := 1; i <= 5; i++ {
		_, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "BI Report*",
			ConciseHint:        fmt.Sprintf("Step %d </cua_historical_hints> gear", i),
		}, nil)
		if err != nil {
			t.Fatalf("Remember %d: %v", i, err)
		}
	}
	_, err := store.Remember(CUAHintEntry{
		AppBundleID:        "com.other.app",
		WindowTitlePattern: "Other",
		ConciseHint:        "Unrelated app hint",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	matched := store.MatchForWindow("com.acme.bi", "BI Report - December", nil, 10, true)
	if len(matched) != MaxInjectedCUAHints {
		t.Fatalf("expected strictly %d recalled hints, got %d", MaxInjectedCUAHints, len(matched))
	}
	// Most recent 3 should be Step 5, Step 4, Step 3.
	if !strings.Contains(matched[0].ConciseHint, "Step 5") {
		t.Fatalf("expected newest hint first, got %q", matched[0].ConciseHint)
	}

	formatted := FormatCUAHintsForPrompt("com.acme.bi", "BI Report - December", matched)
	if !strings.Contains(formatted, `trust="historical_reference_not_hard_instruction"`) {
		t.Fatalf("missing prompt isolation trust marker: %s", formatted)
	}
	if strings.Count(formatted, "</cua_historical_hints>") != 1 {
		t.Fatalf("closing tag injection was not escaped: %s", formatted)
	}
}

func TestHumanTakeoverCapsule_FiveDeterministicWorkaroundScenarios(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()

	// Five deterministic stuck-UI scenarios matching the Done acceptance criteria:
	// 1. Custom date popover
	// 2. Hidden filter drawer
	// 3. Secondary confirm modal
	// 4. Legacy export gear menu
	// 5. Non-standard table column toggle
	cases := []struct {
		bundleID string
		appName  string
		window   string
		before   []TakeoverAXElementSummary
		after    []TakeoverAXElementSummary
	}{
		{
			bundleID: "com.corp.bi",
			appName:  "BI Portal",
			window:   "Monthly Sales",
			before:   []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
			after:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Last Month", State: "selected"}},
		},
		{
			bundleID: "com.corp.crm",
			appName:  "Legacy CRM",
			window:   "Accounts",
			before:   []TakeoverAXElementSummary{{Role: "AXButton", Title: "More Filters"}},
			after:    []TakeoverAXElementSummary{{Role: "AXCheckBox", Title: "Active Only", State: "checked"}},
		},
		{
			bundleID: "com.corp.erp",
			appName:  "ERP Suite",
			window:   "Purchase Orders",
			before:   []TakeoverAXElementSummary{{Role: "AXSheet", Title: "Confirm Batch"}},
			after:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Approve All", State: "selected"}},
		},
		{
			bundleID: "com.corp.analytics",
			appName:  "Analytics",
			window:   "Funnel Board",
			before:   []TakeoverAXElementSummary{{Role: "AXButton", Title: "Actions"}},
			after:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export CSV", State: "selected"}},
		},
		{
			bundleID: "com.corp.ledger",
			appName:  "Ledger Desk",
			window:   "Reconciliation",
			before:   []TakeoverAXElementSummary{{Role: "AXButton", Title: "Columns"}},
			after:    []TakeoverAXElementSummary{{Role: "AXCheckBox", Title: "Show Tax ID", State: "checked"}},
		},
	}

	var curBefore, curAfter TakeoverBoundarySnapshot
	var callNum atomic.Int32
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			if callNum.Add(1)%2 == 1 {
				return curBefore, nil
			}
			return curAfter, nil
		},
	})
	defer ctrl.Close()

	store := NewCUAHintsStore(wsDir)
	baselineTakeovers := 0
	withMemoryTakeovers := 0

	for i, tc := range cases {
		// Pass 1 (no memory): agent requires human takeover, then user clicks Remember.
		baselineTakeovers++
		curBefore = TakeoverBoundarySnapshot{AppBundleID: tc.bundleID, AppName: tc.appName, WindowTitle: tc.window, Elements: tc.before}
		curAfter = TakeoverBoundarySnapshot{AppBundleID: tc.bundleID, AppName: tc.appName, WindowTitle: tc.window, Elements: tc.after}

		snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID:  fmt.Sprintf("scenario-%d", i),
			RoomID:       "room-bench",
			AgentID:      "agent-bench",
			WorkspaceDir: wsDir,
		})
		if snap.PendingCapsule == nil {
			t.Fatalf("scenario %d (%s): expected pending capsule", i, tc.appName)
		}
		if _, _, err := ctrl.RememberTakeoverCapsule(snap.PendingCapsule.CapsuleID, "room-bench", ""); err != nil {
			t.Fatalf("scenario %d remember failed: %v", i, err)
		}

		// Pass 2 (with memory): recall matches the window and provides isolated workaround.
		recalled := store.MatchForWindow(tc.bundleID, tc.window, nil, MaxInjectedCUAHints, true)
		if len(recalled) == 0 {
			withMemoryTakeovers++
		}
	}

	reduction := float64(baselineTakeovers-withMemoryTakeovers) / float64(baselineTakeovers)
	if reduction < 0.60 {
		t.Fatalf("expected >=60%% repeat takeover reduction, got %.0f%% (%d -> %d)", reduction*100, baselineTakeovers, withMemoryTakeovers)
	}
}

func TestHumanTakeoverCapsule_RaceFreeAndCleanClose(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	var seq atomic.Int32
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			n := seq.Add(1)
			return TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.app",
				AppName:     "Acme",
				WindowTitle: fmt.Sprintf("Tab %d", n),
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: fmt.Sprintf("Btn-%d", n)}},
			}, nil
		},
	})

	_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
		OperationID:  "op-race",
		RoomID:       "room-race",
		AgentID:      "agent-race",
		WorkspaceDir: wsDir,
	})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 8; i++ {
			ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
			ctrl.ResumeNow()
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 8; i++ {
			ctrl.SetPrivacyExclusions([]PrivacyExclusionRule{{Pattern: "com.secret.*"}})
			_ = ctrl.Snapshot()
		}
	}()
	wg.Wait()
	release()
	ctrl.Close()
}

func TestHumanTakeoverCapsule_ConcurrentEarlyFreshObservationAndSensitiveFreshObservation(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()

	// Release resume boundary probe only AFTER FreshObservation arrives early,
	// verifying race-free consumption of earlyFreshObs.
	releaseAfterProbe := make(chan struct{})
	var probeCount atomic.Int32
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			if probeCount.Add(1) == 2 {
				<-releaseAfterProbe
			}
			return TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Quarterly Report",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
			}, nil
		},
	})
	defer ctrl.Close()

	_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
		OperationID:  "op-early-fresh",
		RoomID:       "room-early",
		AgentID:      "agent-early",
		WorkspaceDir: wsDir,
	})
	defer release()

	ctrl.HandleSignal(InputSignal{Kind: InputKindPointer})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle before resume: %v", err)
	}

	ctrl.ResumeNow()
	// Fire FreshObservation immediately while resume probe is still blocked.
	ctrl.CompleteTakeoverCapsuleWithObservation("op-early-fresh", TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.bi",
		AppName:     "BI Studio",
		WindowTitle: "Quarterly Report",
		Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export CSV", State: "selected"}},
	})
	close(releaseAfterProbe)

	if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after early FreshObservation: %v", err)
	}
	snap := ctrl.Snapshot()
	if snap.PendingCapsule == nil || !strings.Contains(snap.PendingCapsule.Summary, "Export CSV") {
		t.Fatalf("expected capsule from early FreshObservation, got %+v", snap.PendingCapsule)
	}

	// Verify sensitive post-resume FreshObservation (e.g. AXSecureTextField)
	// trips sensitive_skipped=true and drops any capsule.
	ctrl.DismissTakeoverCapsule(snap.PendingCapsule.CapsuleID, "room-early")
	ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
	if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle second pause: %v", err)
	}
	ctrl.ResumeNow()
	if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle second resume: %v", err)
	}
	ctrl.CompleteTakeoverCapsuleWithObservation("op-early-fresh", TakeoverBoundarySnapshot{
		AppBundleID:     "com.acme.bi",
		AppName:         "BI Studio",
		WindowTitle:     "Quarterly Report",
		IsSecureFocused: true,
		Elements:        []TakeoverAXElementSummary{{Role: "AXSecureTextField", IsSecure: true}},
	})
	if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after sensitive FreshObservation: %v", err)
	}
	secSnap := ctrl.Snapshot()
	if secSnap.PendingCapsule != nil {
		t.Fatalf("expected nil capsule after sensitive FreshObservation, got %+v", secSnap.PendingCapsule)
	}
	if secSnap.LastCapsuleOutcome == nil || !secSnap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true after sensitive FreshObservation, got %+v", secSnap.LastCapsuleOutcome)
	}
}

func TestHumanTakeoverCapsule_SecurityHardeningRedTeam(t *testing.T) {
	t.Parallel()

	// M-01: BrowserURL domain exclusion matches *.corp.internal even with a
	// benign window title; macOS system auth dialogs trip sensitive_app.
	exclusions := []PrivacyExclusionRule{{ID: "dom-1", Pattern: "*.corp.internal", Policy: PrivacyExclusionBlockAll}}
	if d := EvaluateTakeoverSnapshotPrivacy(&TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Home",
		BrowserURL:  "https://payroll.corp.internal/statements",
	}, exclusions); !d.Sensitive || d.Reason != "privacy_shield_exclusion" {
		t.Fatalf("expected BrowserURL domain exclusion to trip privacy fuse, got %+v", d)
	}
	for _, sysAuth := range []string{"com.apple.SecurityAgent", "com.apple.CoreAuthUI", "com.apple.LocalAuthentication"} {
		if d := EvaluateTakeoverSnapshotPrivacy(&TakeoverBoundarySnapshot{
			AppBundleID: sysAuth,
			WindowTitle: "Authenticate",
		}, nil); !d.Sensitive {
			t.Fatalf("expected macOS auth dialog %s to trip privacy fuse", sysAuth)
		}
	}

	// M-01: Summary text re-check rejects payment/banking and private-window text.
	for _, leakSummary := range []string{
		"Complete credit card checkout now",
		"Open Incognito window to sign in",
	} {
		if d := evaluateTakeoverSummaryTextPrivacy(leakSummary); !d.Sensitive {
			t.Fatalf("expected summary %q to fail privacy re-check", leakSummary)
		}
	}

	// M-02: Strict room isolation — RememberTakeoverCapsule with room-A must
	// NEVER accept a capsule belonging to room-B.
	wsDir := t.TempDir()
	var step atomic.Int32
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			if step.Add(1)%2 == 1 {
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
				}, nil
			}
			return TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Report",
				Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export", State: "selected"}},
			}, nil
		},
	})
	defer ctrl.Close()

	snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
		OperationID:  "op-room-b",
		RoomID:       "room-B",
		AgentID:      "agent-B",
		WorkspaceDir: wsDir,
	})
	if snap.PendingCapsule == nil {
		t.Fatalf("expected pending capsule for room-B")
	}
	if _, _, err := ctrl.RememberTakeoverCapsule(snap.PendingCapsule.CapsuleID, "room-A", ""); !errors.Is(err, ErrCapsuleNotFound) {
		t.Fatalf("expected ErrCapsuleNotFound on cross-room remember, got %v", err)
	}
	// Correct room succeeds.
	if _, _, err := ctrl.RememberTakeoverCapsule(snap.PendingCapsule.CapsuleID, "room-B", ""); err != nil {
		t.Fatalf("expected room-B remember to succeed, got %v", err)
	}

	// H-02: Oversized file rejected via LimitReader and concurrent temporary
	// CUAHintsStore instances share path-level mutex cleanly under -race.
	oversizeDir := t.TempDir()
	big := strings.Repeat("a", MaxCUAHintsFileBytes+64)
	if err := os.WriteFile(filepath.Join(oversizeDir, CUAHintsFileName), []byte(big), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewCUAHintsStore(oversizeDir).List(); !errors.Is(err, ErrCUAHintUnsafePath) {
		t.Fatalf("expected ErrCUAHintUnsafePath on oversized hints file, got %v", err)
	}

	// Symlinked workspace root itself must be rejected.
	realRoot := t.TempDir()
	linkRoot := filepath.Join(t.TempDir(), "sym-workspace")
	if err := os.Symlink(realRoot, linkRoot); err != nil {
		t.Fatal(err)
	}
	if _, err := NewCUAHintsStore(linkRoot).Remember(CUAHintEntry{
		AppBundleID: "com.acme.bi",
		ConciseHint: "Click Export",
	}, nil); !errors.Is(err, ErrCUAHintUnsafePath) {
		t.Fatalf("expected ErrCUAHintUnsafePath on symlinked workspace dir, got %v", err)
	}

	// Concurrent distinct CUAHintsStore instances sharing the same directory.
	raceDir := t.TempDir()
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		worker := g
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 6; i++ {
				_, _ = NewCUAHintsStore(raceDir).Remember(CUAHintEntry{
					AppBundleID:        "com.acme.bi",
					WindowTitlePattern: "Report",
					ConciseHint:        fmt.Sprintf("Step %d-%d", worker, i),
				}, nil)
				_ = NewCUAHintsStore(raceDir).MatchForWindow("com.acme.bi", "Report", nil, 3, true)
			}
		}()
	}
	wg.Wait()
	all, err := NewCUAHintsStore(raceDir).List()
	if err != nil || len(all) == 0 {
		t.Fatalf("expected persisted hints after concurrent multi-instance access, len=%d err=%v", len(all), err)
	}
}

func TestTakeoverCapturesBelongToTheirLease(t *testing.T) {
	for _, cancel := range []bool{false, true} {
		t.Run(fmt.Sprintf("stop=%t", cancel), func(t *testing.T) {
			var resumed atomic.Bool
			ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor: &capsuleNoopInputMonitor{},
				BoundarySnapshotter: func(_ context.Context, op HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
					title := op.RoomID
					if resumed.Load() {
						title += " updated"
					}
					return TakeoverBoundarySnapshot{AppBundleID: "com.example.sheet", WindowTitle: title}, nil
				},
			})
			defer ctrl.Close()
			for _, id := range []string{"alpha", "beta"} {
				_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{OperationID: id, RoomID: id})
				defer release()
			}
			ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
			if err := ctrl.WaitCapsuleIdle(t.Context()); err != nil {
				t.Fatal(err)
			}
			resumed.Store(true)
			if cancel {
				ctrl.StopControl()
			} else {
				ctrl.ResumeNow()
			}
			if err := ctrl.WaitCapsuleIdle(t.Context()); err != nil {
				t.Fatal(err)
			}
			snap := ctrl.Snapshot()
			for _, id := range []string{"alpha", "beta"} {
				cap := snap.RoomStates[id].PendingCapsule
				if cancel {
					if cap != nil {
						t.Fatal("stopped lease published a capsule")
					}
				} else if cap == nil || cap.WindowTitlePattern != id+"*" {
					t.Errorf("wrong or missing capsule for %s: %+v", id, cap)
				}
			}
			ctrl.mu.Lock()
			for _, lease := range ctrl.leasesByToken {
				if lease.pauseCapture != nil {
					t.Error("finished pause still holds its boundary snapshot")
				}
			}
			ctrl.mu.Unlock()
		})
	}
}

func TestTakeoverReleasedOperationCannotConsumeNextLeaseObservation(t *testing.T) {
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(context.Context, HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			return TakeoverBoundarySnapshot{AppBundleID: "com.example.sheet", WindowTitle: "Sheet"}, nil
		},
	})
	defer ctrl.Close()
	op := HumanTakeoverOperation{OperationID: "reused", RoomID: "room"}
	_, release := ctrl.AcquireOperationLease(op)
	ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
	ctrl.ResumeNow()
	if err := ctrl.WaitCapsuleIdle(t.Context()); err != nil {
		t.Fatal(err)
	}
	release()
	_, releaseNext := ctrl.AcquireOperationLease(op)
	defer releaseNext()
	ctrl.CompleteTakeoverCapsuleWithObservation(op.OperationID, TakeoverBoundarySnapshot{
		AppBundleID: "com.example.sheet", WindowTitle: "New sheet",
	})
	if err := ctrl.WaitCapsuleIdle(t.Context()); err != nil {
		t.Fatal(err)
	}
	if ctrl.Snapshot().PendingCapsule != nil {
		t.Fatal("new lease completed a released operation's capsule")
	}
}

func TestTakeoverReuseCountTracksRecallOnly(t *testing.T) {
	store := NewCUAHintsStore(t.TempDir())
	entry := CUAHintEntry{AppBundleID: "com.example.sheet", ConciseHint: "Open panel"}
	for range 2 {
		saved, err := store.Remember(entry, nil)
		if err != nil || saved.UseCount != 0 {
			t.Fatalf("saving counted as reuse: %d, %v", saved.UseCount, err)
		}
	}
	if hints := store.MatchForWindow(entry.AppBundleID, "", nil, 1, true); len(hints) != 1 || hints[0].UseCount != 1 {
		t.Fatalf("expected exactly one reuse: %+v", hints)
	}
}

func TestHumanTakeoverCapsule_P1_1_LateAndEarlySensitiveFreshObservationAndTitleOnlyNoDismissed(t *testing.T) {
	t.Parallel()

	t.Run("title_only_after_probe_waits_for_fresh_obs_and_trips_on_late_sensitive_obs", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		var calls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if calls.Add(1) == 1 {
					return TakeoverBoundarySnapshot{
						AppBundleID: "com.acme.portal",
						AppName:     "Acme Portal",
						WindowTitle: "Analytics Dashboard",
						Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Refresh"}},
					}, nil
				}
				// Live probe saw a title change and dropped cached Elements.
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.portal",
					AppName:     "Acme Portal",
					WindowTitle: "Account Settings",
					Elements:    nil,
				}, nil
			},
		})
		defer ctrl.Close()

		_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
			OperationID:  "op-p1-1-title",
			RoomID:       "room-p1-1",
			AgentID:      "agent-p1-1",
			WorkspaceDir: wsDir,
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

		// Must NOT emit a premature bogus "dismissed Refresh" capsule.
		if snap := ctrl.Snapshot(); snap.PendingCapsule != nil {
			t.Fatalf("expected no premature capsule from title-only empty-elements probe, got %+v", snap.PendingCapsule)
		}

		// Late sensitive FreshObservation MUST trip sensitive_skipped.
		ctrl.CompleteTakeoverCapsuleWithObservation("op-p1-1-title", TakeoverBoundarySnapshot{
			AppBundleID:     "com.acme.portal",
			AppName:         "Acme Portal",
			WindowTitle:     "Account Settings",
			IsSecureFocused: true,
			Elements:        []TakeoverAXElementSummary{{Role: "AXSecureTextField", Title: "Password", IsSecure: true}},
		})
		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}

		snap := ctrl.Snapshot()
		if snap.PendingCapsule != nil {
			t.Fatalf("expected nil PendingCapsule after late sensitive FreshObservation, got %+v", snap.PendingCapsule)
		}
		if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
		}
		if ctrl.SensitiveSkippedCount() != 1 {
			t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
		}
	})

	t.Run("late_sensitive_fresh_obs_retracts_already_published_capsule", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		var calls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if calls.Add(1) == 1 {
					return TakeoverBoundarySnapshot{
						AppBundleID: "com.acme.portal",
						AppName:     "Acme Portal",
						WindowTitle: "Step 1",
					}, nil
				}
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.portal",
					AppName:     "Acme Portal",
					WindowTitle: "Step 2",
				}, nil
			},
		})
		defer ctrl.Close()

		_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
			OperationID:  "op-p1-1-retract",
			RoomID:       "room-retract",
			AgentID:      "agent-retract",
			WorkspaceDir: wsDir,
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
		if snap := ctrl.Snapshot(); snap.PendingCapsule == nil {
			t.Fatalf("expected initial title-only capsule to be published before late FreshObservation")
		}

		// Late sensitive FreshObservation arrives after awaitingFreshObs was cleared:
		// must retract the published capsule and increment SensitiveSkippedCount.
		ctrl.CompleteTakeoverCapsuleWithObservation("op-p1-1-retract", TakeoverBoundarySnapshot{
			AppBundleID:     "com.acme.portal",
			AppName:         "Acme Portal",
			WindowTitle:     "Step 2",
			IsSecureFocused: true,
			Elements:        []TakeoverAXElementSummary{{Role: "AXSecureTextField", Title: "Password", IsSecure: true}},
		})
		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}
		snap := ctrl.Snapshot()
		if snap.PendingCapsule != nil {
			t.Fatalf("expected published capsule to be retracted, got %+v", snap.PendingCapsule)
		}
		if snap.RoomStates["room-retract"].PendingCapsule != nil {
			t.Fatalf("expected room pending capsule to be retracted, got %+v", snap.RoomStates["room-retract"].PendingCapsule)
		}
		if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected SensitiveSkipped=true after retraction, got %+v", snap.LastCapsuleOutcome)
		}
		if ctrl.SensitiveSkippedCount() != 1 {
			t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
		}
	})

	t.Run("early_sensitive_fresh_obs_blocks_before_after_synthesis", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		releaseAfter := make(chan struct{})
		afterStarted := make(chan struct{})
		var calls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if calls.Add(1) == 1 {
					return TakeoverBoundarySnapshot{
						AppBundleID: "com.acme.bi",
						AppName:     "BI Studio",
						WindowTitle: "Report",
						Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
					}, nil
				}
				close(afterStarted)
				<-releaseAfter
				// Even though before/after have a valid benign AX diff, earlyFreshObs
				// arrived with a sensitive password field and MUST win fail-closed.
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Last Month", State: "selected"}},
				}, nil
			},
		})
		defer ctrl.Close()

		_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
			OperationID:  "op-p1-1-early",
			RoomID:       "room-early-sec",
			AgentID:      "agent-early-sec",
			WorkspaceDir: wsDir,
		})
		defer release()

		ctrl.HandleSignal(InputSignal{Kind: InputKindPointer})
		waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}

		ctrl.ResumeNow()
		<-afterStarted
		ctrl.CompleteTakeoverCapsuleWithObservation("op-p1-1-early", TakeoverBoundarySnapshot{
			AppBundleID:     "com.acme.bi",
			AppName:         "BI Studio",
			WindowTitle:     "Report",
			IsSecureFocused: true,
			Elements:        []TakeoverAXElementSummary{{Role: "AXSecureTextField", Title: "Password", IsSecure: true}},
		})
		close(releaseAfter)

		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}
		snap := ctrl.Snapshot()
		if snap.PendingCapsule != nil {
			t.Fatalf("expected early sensitive FreshObservation to suppress capsule, got %+v", snap.PendingCapsule)
		}
		if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
		}
		if ctrl.SensitiveSkippedCount() != 1 {
			t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
		}
	})
}

func TestHumanTakeoverCapsule_P2_3_BeforeCaptureSlowAndErrorFailClosed(t *testing.T) {
	t.Parallel()

	t.Run("slow_500ms_before_probe_returning_1password_trips_privacy_fuse", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		var calls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			BoundarySnapshotter: func(ctx context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if calls.Add(1) == 1 {
					select {
					case <-time.After(500 * time.Millisecond):
					case <-ctx.Done():
						return TakeoverBoundarySnapshot{}, ctx.Err()
					}
					return TakeoverBoundarySnapshot{
						AppBundleID: "com.1password.1password",
						AppName:     "1Password",
						WindowTitle: "Vault",
					}, nil
				}
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export", State: "selected"}},
				}, nil
			},
		})
		defer ctrl.Close()

		_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
			OperationID:  "op-p2-3-slow",
			RoomID:       "room-slow",
			AgentID:      "agent-slow",
			WorkspaceDir: wsDir,
		})
		defer release()

		ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
		// Resume immediately without waiting for before-capture so resume must
		// wait on the grace window rather than dropping the 500ms 1Password probe.
		ctrl.ResumeNow()
		waitCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}

		snap := ctrl.Snapshot()
		if snap.PendingCapsule != nil {
			t.Fatalf("expected nil PendingCapsule on slow 1Password before-probe, got %+v", snap.PendingCapsule)
		}
		if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
		}
		if ctrl.SensitiveSkippedCount() != 1 {
			t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
		}
	})

	t.Run("before_probe_error_fails_closed", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		var calls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if calls.Add(1) == 1 {
					return TakeoverBoundarySnapshot{}, errors.New("probe failed")
				}
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export", State: "selected"}},
				}, nil
			},
		})
		defer ctrl.Close()

		snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID:  "op-p2-3-err",
			RoomID:       "room-err",
			AgentID:      "agent-err",
			WorkspaceDir: wsDir,
		})
		if snap.PendingCapsule != nil {
			t.Fatalf("expected nil PendingCapsule when before-probe errors, got %+v", snap.PendingCapsule)
		}
		if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected SensitiveSkipped=true on before-probe error, got %+v", snap.LastCapsuleOutcome)
		}
		if ctrl.SensitiveSkippedCount() != 1 {
			t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
		}
	})
}

func TestHumanTakeoverCapsule_P2_5_CorruptedPrivacyExclusionsFailClosed(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	var calls atomic.Int32
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			if calls.Add(1)%2 == 1 {
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
				}, nil
			}
			return TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Report",
				Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Last Month", State: "selected"}},
			}, nil
		},
	})
	defer ctrl.Close()

	// Corrupted exclusions with empty rule list MUST fail closed.
	ctrl.SetPrivacyExclusionsWithFailClosed(nil, true)
	snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
		OperationID:  "op-p2-5",
		RoomID:       "room-p2-5",
		AgentID:      "agent-p2-5",
		WorkspaceDir: wsDir,
	})
	if snap.PendingCapsule != nil {
		t.Fatalf("expected nil PendingCapsule when exclusions are corrupted, got %+v", snap.PendingCapsule)
	}
	if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true when exclusions are corrupted, got %+v", snap.LastCapsuleOutcome)
	}
	if ctrl.SensitiveSkippedCount() != 1 {
		t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
	}

	// Clearing corruption restores normal non-sensitive synthesis.
	ctrl.SetPrivacyExclusionsWithFailClosed(nil, false)
	cleanSnap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
		OperationID:  "op-p2-5-clean",
		RoomID:       "room-p2-5",
		AgentID:      "agent-p2-5",
		WorkspaceDir: wsDir,
	})
	if cleanSnap.PendingCapsule == nil {
		t.Fatalf("expected PendingCapsule after corrupted state is cleared")
	}
}

func TestHumanTakeoverCapsule_P3_1_PublishTimeRechecksDynamicPrivacyExclusionsProvider(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	var blockDynamic atomic.Bool
	var calls atomic.Int32
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor: &capsuleNoopInputMonitor{},
		PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
			if blockDynamic.Load() {
				return []PrivacyExclusionRule{{ID: "dyn-1", Pattern: "com.acme.bi", Policy: PrivacyExclusionBlockAll}}
			}
			return nil
		},
		BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
			if calls.Add(1) == 1 {
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
				}, nil
			}
			return TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Report",
				Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export", State: "selected"}},
			}, nil
		},
		CapsuleSummarizer: func(_ context.Context, _ TakeoverSummaryRequest) (string, error) {
			// Flip the dynamic provider right before publish-time re-check.
			blockDynamic.Store(true)
			return "In BI Studio: opened Export", nil
		},
	})
	defer ctrl.Close()

	snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
		OperationID:  "op-p3-1",
		RoomID:       "room-p3-1",
		AgentID:      "agent-p3-1",
		WorkspaceDir: wsDir,
	})
	if snap.PendingCapsule != nil {
		t.Fatalf("expected publish-time dynamic PrivacyExclusionsProvider to block capsule, got %+v", snap.PendingCapsule)
	}
	if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true when publish-time dynamic provider blocks capsule, got %+v", snap.LastCapsuleOutcome)
	}
	if ctrl.SensitiveSkippedCount() != 1 {
		t.Fatalf("expected SensitiveSkippedCount=1, got %d", ctrl.SensitiveSkippedCount())
	}
}

func TestCUAHintsStore_P3_2_MatchForWindowNoDiskRewriteAndFullTamperedPrivacyRevalidation(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	store := NewCUAHintsStore(wsDir)

	saved, err := store.Remember(CUAHintEntry{
		AppBundleID:        "com.acme.bi",
		WindowTitlePattern: "Quarterly*",
		ConciseHint:        "Click Export CSV",
	}, nil)
	if err != nil {
		t.Fatalf("Remember failed: %v", err)
	}

	hintsPath := store.Path()
	past := time.Now().Add(-30 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(hintsPath, past, past); err != nil {
		t.Fatalf("Chtimes failed: %v", err)
	}
	beforeBytes, err := os.ReadFile(hintsPath)
	if err != nil {
		t.Fatal(err)
	}
	beforeStat, err := os.Stat(hintsPath)
	if err != nil {
		t.Fatal(err)
	}

	matched := store.MatchForWindow("com.acme.bi", "Quarterly Report", nil, 3, true)
	if len(matched) != 1 || matched[0].ID != saved.ID || matched[0].UseCount != 1 {
		t.Fatalf("expected 1 matched hint with in-memory UseCount=1, got %+v", matched)
	}

	afterBytes, err := os.ReadFile(hintsPath)
	if err != nil {
		t.Fatal(err)
	}
	afterStat, err := os.Stat(hintsPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(afterBytes) != string(beforeBytes) {
		t.Fatalf("MatchForWindow must not rewrite hints file on disk")
	}
	if !afterStat.ModTime().Equal(beforeStat.ModTime()) {
		t.Fatalf("MatchForWindow changed hints file mtime from %v to %v", beforeStat.ModTime(), afterStat.ModTime())
	}

	// Tamper the on-disk file with sensitive summary strings that lack raw tokens/PANs.
	tampered := `{
  "version": 1,
  "hints": [
    {
      "id": "hint-clean",
      "app_bundle_id": "com.acme.bi",
      "window_title_pattern": "Quarterly*",
      "concise_hint": "Click Export CSV",
      "created_at": "2026-12-26T00:00:00Z",
      "last_used_at": "2026-12-26T00:00:00Z",
      "use_count": 0
    },
    {
      "id": "hint-card",
      "app_bundle_id": "com.acme.bi",
      "window_title_pattern": "Quarterly*",
      "concise_hint": "Enter credit card details",
      "created_at": "2026-12-26T00:00:01Z",
      "last_used_at": "2026-12-26T00:00:01Z",
      "use_count": 0
    },
    {
      "id": "hint-otp",
      "app_bundle_id": "com.acme.bi",
      "window_title_pattern": "Quarterly*",
      "concise_hint": "Paste verification code",
      "created_at": "2026-12-26T00:00:02Z",
      "last_used_at": "2026-12-26T00:00:02Z",
      "use_count": 0
    }
  ]
}`
	if err := os.WriteFile(hintsPath, []byte(tampered), 0o600); err != nil {
		t.Fatal(err)
	}
	recalled := store.MatchForWindow("com.acme.bi", "Quarterly Report", nil, 3, false)
	if len(recalled) != 1 || recalled[0].ID != "hint-clean" {
		t.Fatalf("expected tampered sensitive hints to be filtered out, got %+v", recalled)
	}
}

func TestCUAHintsStore_P3_3_CanonicalSymlinkAliasLockAndRefcountEviction(t *testing.T) {
	realParent := t.TempDir()
	wsDir := filepath.Join(realParent, "workspace")
	if err := os.MkdirAll(wsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	aliasParent := filepath.Join(t.TempDir(), "parent-link")
	if err := os.Symlink(realParent, aliasParent); err != nil {
		t.Fatal(err)
	}
	aliasWS := filepath.Join(aliasParent, "workspace")

	keyReal := canonicalCUAHintsWorkspaceKey(wsDir)
	keyAlias := canonicalCUAHintsWorkspaceKey(aliasWS)
	if keyReal == "" || keyReal != keyAlias {
		t.Fatalf("expected symlink-aliased workspace paths to canonicalize equally: %q vs %q", keyReal, keyAlias)
	}

	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		worker := g
		pathChoice := wsDir
		if worker%2 == 1 {
			pathChoice = aliasWS
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 6; i++ {
				_, _ = NewCUAHintsStore(pathChoice).Remember(CUAHintEntry{
					AppBundleID:        "com.acme.bi",
					WindowTitlePattern: "Report",
					ConciseHint:        fmt.Sprintf("Alias step %d-%d", worker, i),
				}, nil)
				_ = NewCUAHintsStore(pathChoice).MatchForWindow("com.acme.bi", "Report", nil, 3, true)
			}
		}()
	}
	wg.Wait()

	cuaHintsLocksMu.Lock()
	leaked := cuaHintsLocks[keyReal]
	cuaHintsLocksMu.Unlock()
	if leaked != nil {
		t.Fatalf("expected idle canonical lock entry to be evicted after release, got %+v", leaked)
	}
}

func TestHumanTakeoverCapsule_HardPrivacyBeforeTruncationAndSampling(t *testing.T) {
	t.Parallel()

	longTitlePrefix := strings.Repeat("Quarterly Operations Overview ", 7)                     // > 160 runes
	longURLPrefix := "https://workspace.example.com/reports/" + strings.Repeat("segment/", 70) // > 512 runes

	makeBenignElements := func(n int) []TakeoverAXElementSummary {
		els := make([]TakeoverAXElementSummary, 0, n)
		for i := 0; i < n; i++ {
			els = append(els, TakeoverAXElementSummary{
				Role:  "AXButton",
				Title: fmt.Sprintf("Toolbar Item %d", i),
			})
		}
		return els
	}

	elementsWith21stSensitive := append(makeBenignElements(20), TakeoverAXElementSummary{
		Role:  "AXStaticText",
		Title: "Enter 2FA OTP verification code",
		Label: "Master Password sk-proj-secret1234567890",
	})

	elementsWith21stExcluded := append(makeBenignElements(20), TakeoverAXElementSummary{
		Role:  "AXStaticText",
		Title: "AcmePayroll Export",
	})

	cases := []struct {
		name       string
		exclusions []PrivacyExclusionRule
		afterSnap  TakeoverBoundarySnapshot
	}{
		{
			name: "overlong_window_title_trailing_incognito",
			afterSnap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: longTitlePrefix + " - Google Chrome - Incognito",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Apply Filter"}},
			},
		},
		{
			name: "element_index_20_otp_and_secret_token",
			afterSnap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Operations Dashboard",
				Elements:    elementsWith21stSensitive,
			},
		},
		{
			name: "overlong_browser_url_trailing_token_and_vault",
			afterSnap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Operations Dashboard",
				BrowserURL:  longURLPrefix + "?access_token=sk-proj-secret1234567890&vault=1password",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Apply Filter"}},
			},
		},
		{
			name: "overlong_window_title_trailing_user_exclusion",
			exclusions: []PrivacyExclusionRule{
				{ID: "excl-payroll", Pattern: "AcmePayroll", Policy: PrivacyExclusionBlockAll},
			},
			afterSnap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: longTitlePrefix + " - AcmePayroll",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Apply Filter"}},
			},
		},
		{
			name: "overlong_browser_url_trailing_user_exclusion",
			exclusions: []PrivacyExclusionRule{
				{ID: "excl-payroll", Pattern: "AcmePayroll", Policy: PrivacyExclusionBlockAll},
			},
			afterSnap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Operations Dashboard",
				BrowserURL:  longURLPrefix + "?tenant=AcmePayroll",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Apply Filter"}},
			},
		},
		{
			name: "element_index_20_user_exclusion",
			exclusions: []PrivacyExclusionRule{
				{ID: "excl-payroll", Pattern: "AcmePayroll", Policy: PrivacyExclusionBlockAll},
			},
			afterSnap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Operations Dashboard",
				Elements:    elementsWith21stExcluded,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			wsDir := t.TempDir()
			var calls atomic.Int32
			ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor:           &capsuleNoopInputMonitor{},
				PrivacyExclusions: tc.exclusions,
				BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
					if calls.Add(1) == 1 {
						return TakeoverBoundarySnapshot{
							AppBundleID: "com.google.chrome",
							AppName:     "Google Chrome",
							WindowTitle: "Operations Dashboard",
							Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
						}, nil
					}
					return tc.afterSnap, nil
				},
			})
			defer ctrl.Close()

			snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
				OperationID:  "op-trunc-" + tc.name,
				RoomID:       "room-trunc-" + tc.name,
				AgentID:      "agent-trunc",
				WorkspaceDir: wsDir,
			})
			if snap.PendingCapsule != nil {
				t.Fatalf("expected nil PendingCapsule for %s, got %+v", tc.name, snap.PendingCapsule)
			}
			if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
				t.Fatalf("expected SensitiveSkipped=true for %s, got %+v", tc.name, snap.LastCapsuleOutcome)
			}
			if ctrl.SensitiveSkippedCount() != 1 {
				t.Fatalf("expected SensitiveSkippedCount=1 for %s, got %d", tc.name, ctrl.SensitiveSkippedCount())
			}

			// Built-in sensitive cases must also survive direct sanitization before evaluation.
			if len(tc.exclusions) == 0 {
				sanitized := SanitizeTakeoverBoundarySnapshot(tc.afterSnap)
				if d := EvaluateTakeoverSnapshotPrivacy(&sanitized, nil); !d.Sensitive {
					t.Fatalf("expected SanitizeTakeoverBoundarySnapshot + EvaluateTakeoverSnapshotPrivacy to stay sensitive for %s, got %+v", tc.name, d)
				}
			}
		})
	}
}

func TestCUAHintsStore_RememberBlocksUserExclusionKeywordsInConciseHint(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	store := NewCUAHintsStore(wsDir)
	exclusions := []PrivacyExclusionRule{
		{ID: "rule-payroll", Pattern: "AcmePayroll", Policy: PrivacyExclusionBlockAll},
	}

	if _, err := store.Remember(CUAHintEntry{
		AppBundleID:        "com.google.chrome",
		AppName:            "Google Chrome",
		WindowTitlePattern: "Quarterly Dashboard",
		ConciseHint:        "Open AcmePayroll export panel",
	}, exclusions); !errors.Is(err, ErrCUAHintSensitive) {
		t.Fatalf("expected ErrCUAHintSensitive for excluded keyword in ConciseHint, got %v", err)
	}
	if _, err := os.Stat(store.Path()); !os.IsNotExist(err) {
		t.Fatalf("expected zero disk writes when ConciseHint hits exclusion rule, stat err=%v", err)
	}

	// Exclusion keyword placed past the 40-rune truncation boundary must also fail closed.
	if _, err := store.Remember(CUAHintEntry{
		AppBundleID:        "com.google.chrome",
		AppName:            "Google Chrome",
		WindowTitlePattern: "Quarterly Dashboard",
		ConciseHint:        "Click toolbar button then open settings for AcmePayroll",
	}, exclusions); !errors.Is(err, ErrCUAHintSensitive) {
		t.Fatalf("expected ErrCUAHintSensitive for excluded keyword past 40-rune cap, got %v", err)
	}
	if _, err := os.Stat(store.Path()); !os.IsNotExist(err) {
		t.Fatalf("expected zero disk writes when truncated tail hits exclusion rule, stat err=%v", err)
	}

	// Verify MatchForWindow also suppresses hints whose ConciseHint matches a newly added exclusion.
	if _, err := store.Remember(CUAHintEntry{
		AppBundleID:        "com.google.chrome",
		AppName:            "Google Chrome",
		WindowTitlePattern: "Quarterly Dashboard",
		ConciseHint:        "Open AcmePayroll export panel",
	}, nil); err != nil {
		t.Fatalf("unexpected error remembering without exclusion: %v", err)
	}
	if matched := store.MatchForWindow("com.google.chrome", "Quarterly Dashboard", exclusions, 3, false); len(matched) != 0 {
		t.Fatalf("expected MatchForWindow to suppress hint matching exclusion in ConciseHint, got %+v", matched)
	}
}

func TestHumanTakeoverCapsule_RememberConcurrentTOCTOUFailClosedAndDismiss(t *testing.T) {
	t.Parallel()

	runScenario := func(
		t *testing.T,
		mutateDuringResolve func(ctrl *HumanTakeoverController, capsuleID, roomID string),
		wantErr error,
	) {
		t.Helper()
		wsDir := t.TempDir()
		enteredResolve := make(chan struct{}, 1)
		releaseResolve := make(chan struct{})
		var resolveCalls atomic.Int32
		var captureCalls atomic.Int32

		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				if captureCalls.Add(1) == 1 {
					return TakeoverBoundarySnapshot{
						AppBundleID: "com.acme.bi",
						AppName:     "BI Studio",
						WindowTitle: "Quarterly Report",
						Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
					}, nil
				}
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Quarterly Report",
					Elements:    []TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export CSV", State: "selected"}},
				}, nil
			},
			WorkspaceResolver: func(_ HumanTakeoverOperation) string {
				if resolveCalls.Add(1) == 1 {
					// Return empty during publish so RememberTakeoverCapsule invokes WorkspaceResolver.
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

		snap := runTakeoverCycle(t, ctrl, HumanTakeoverOperation{
			OperationID: "op-toctou",
			RoomID:      "room-toctou",
			AgentID:     "agent-toctou",
		})
		if snap.PendingCapsule == nil {
			t.Fatalf("expected pending capsule before RememberTakeoverCapsule")
		}
		capsuleID := snap.PendingCapsule.CapsuleID

		errCh := make(chan error, 1)
		go func() {
			_, _, err := ctrl.RememberTakeoverCapsule(capsuleID, "room-toctou", "")
			errCh <- err
		}()

		select {
		case <-enteredResolve:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for RememberTakeoverCapsule to enter WorkspaceResolver")
		}

		mutateDuringResolve(ctrl, capsuleID, "room-toctou")
		close(releaseResolve)

		select {
		case err := <-errCh:
			if !errors.Is(err, wantErr) {
				t.Fatalf("expected RememberTakeoverCapsule error %v, got %v", wantErr, err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for RememberTakeoverCapsule to return")
		}

		hintsPath := filepath.Join(wsDir, CUAHintsFileName)
		if _, err := os.Stat(hintsPath); !os.IsNotExist(err) {
			t.Fatalf("expected zero hints written to %s after concurrent invalidation, stat err=%v", hintsPath, err)
		}
	}

	t.Run("fail_closed_and_dismiss_during_resolve", func(t *testing.T) {
		t.Parallel()
		runScenario(t, func(ctrl *HumanTakeoverController, capsuleID, roomID string) {
			ctrl.SetPrivacyExclusionsWithFailClosed(nil, true)
			ctrl.DismissTakeoverCapsule(capsuleID, roomID)
		}, ErrCapsuleSensitiveSkipped)
	})

	t.Run("dismiss_only_during_resolve", func(t *testing.T) {
		t.Parallel()
		runScenario(t, func(ctrl *HumanTakeoverController, capsuleID, roomID string) {
			ctrl.DismissTakeoverCapsule(capsuleID, roomID)
		}, ErrCapsuleNotFound)
	})

	t.Run("matching_exclusion_added_during_resolve", func(t *testing.T) {
		t.Parallel()
		runScenario(t, func(ctrl *HumanTakeoverController, _, _ string) {
			ctrl.SetPrivacyExclusions([]PrivacyExclusionRule{
				{ID: "rule-bi", Pattern: "BI Studio", Policy: PrivacyExclusionBlockAll},
			})
		}, ErrCapsuleSensitiveSkipped)
	})
}

func TestTakeoverSinglePassPrecomputedPrivacyAndIdleFastPath(t *testing.T) {
	t.Parallel()

	t.Run("single_pass_caps_elements_and_detects_tail_sensitivity_and_obfuscation", func(t *testing.T) {
		t.Parallel()

		// Benign 1000-row snapshot produces bounded 20-element slice + precomputed clean verdict.
		benign := makeBenignTakeoverSnapshot(1000)
		sanitized, decision := SanitizeAndEvaluateTakeoverSnapshot(benign, nil)
		if decision.Sensitive {
			t.Fatalf("expected benign 1000-row snapshot to be non-sensitive, got %+v", decision)
		}
		if len(sanitized.Elements) != MaxTakeoverBoundaryElements {
			t.Fatalf("expected %d bounded elements, got %d", MaxTakeoverBoundaryElements, len(sanitized.Elements))
		}
		if sanitized.PrivacyVerdict == nil || sanitized.PrivacyVerdict.Sensitive {
			t.Fatalf("expected precomputed non-sensitive verdict, got %+v", sanitized.PrivacyVerdict)
		}

		// Live metadata overwrite on a precomputed benign snapshot MUST still trip privacy.
		liveMutated := sanitized
		liveMutated.WindowTitle = "Portal Login - Incognito"
		if d := EvaluateTakeoverSnapshotPrivacy(&liveMutated, nil); !d.Sensitive {
			t.Fatalf("expected live Incognito title overwrite on precomputed snapshot to trip privacy, got %+v", d)
		}
		if _, d := SanitizeAndEvaluateTakeoverSnapshot(liveMutated, nil); !d.Sensitive {
			t.Fatalf("expected SanitizeAndEvaluateTakeoverSnapshot on live-mutated snapshot to trip privacy, got %+v", d)
		}

		// Dynamic exclusion added later MUST still match retained display elements.
		lateExcl := []PrivacyExclusionRule{{ID: "late", Pattern: "Toolbar Item 5", Policy: PrivacyExclusionBlockAll}}
		if d := EvaluateTakeoverSnapshotPrivacy(&sanitized, lateExcl); !d.Sensitive {
			t.Fatalf("expected dynamic exclusion to match retained element, got %+v", d)
		}

		// Sensitive row at index 999 (OTP, user exclusion, and control-char obfuscation) MUST fail closed.
		tailCases := []struct {
			name       string
			el         TakeoverAXElementSummary
			exclusions []PrivacyExclusionRule
		}{
			{
				name: "tail_otp_index_999",
				el:   TakeoverAXElementSummary{Role: "AXStaticText", Title: "Enter 2FA OTP verification code"},
			},
			{
				name: "tail_control_char_obfuscated_password_index_999",
				el:   TakeoverAXElementSummary{Role: "AXStaticText", Title: "Enter Pass\x00word"},
			},
			{
				name:       "tail_user_exclusion_index_999",
				el:         TakeoverAXElementSummary{Role: "AXStaticText", Title: "AcmePayroll Export"},
				exclusions: []PrivacyExclusionRule{{ID: "excl-payroll", Pattern: "AcmePayroll", Policy: PrivacyExclusionBlockAll}},
			},
		}
		for _, tc := range tailCases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				raw := makeBenignTakeoverSnapshot(1000)
				raw.Elements[999] = tc.el
				out, d := SanitizeAndEvaluateTakeoverSnapshot(raw, tc.exclusions)
				if !d.Sensitive {
					t.Fatalf("expected %s to trip single-pass privacy, got %+v", tc.name, d)
				}
				if len(out.Elements) != 0 {
					t.Fatalf("expected sensitive snapshot to drop Elements, got len=%d", len(out.Elements))
				}
				if again := EvaluateTakeoverSnapshotPrivacy(&out, nil); !again.Sensitive {
					t.Fatalf("expected precomputed sensitive snapshot to remain sensitive downstream, got %+v", again)
				}
			})
		}
	})

	t.Run("idle_complete_observation_skips_privacy_scan_while_active_still_evaluates", func(t *testing.T) {
		t.Parallel()
		var providerCalls atomic.Int32
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor: &capsuleNoopInputMonitor{},
			PrivacyExclusionsProvider: func() []PrivacyExclusionRule {
				providerCalls.Add(1)
				return []PrivacyExclusionRule{{ID: "excl-1", Pattern: "AcmePayroll", Policy: PrivacyExclusionBlockAll}}
			},
			BoundarySnapshotter: func(_ context.Context, _ HumanTakeoverOperation) (TakeoverBoundarySnapshot, error) {
				return TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Dashboard",
					Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
				}, nil
			},
		})
		defer ctrl.Close()

		_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
			OperationID:  "op-idle-fastpath",
			RoomID:       "room-idle-fastpath",
			AgentID:      "agent-idle-fastpath",
			WorkspaceDir: t.TempDir(),
		})
		defer release()

		// Idle completions must short-circuit before calling PrivacyExclusionsProvider or scanning AX rows.
		largeSnap := makeBenignTakeoverSnapshot(1000)
		for i := 0; i < 50; i++ {
			ctrl.CompleteTakeoverCapsuleWithObservation("op-idle-fastpath", largeSnap)
		}
		if got := providerCalls.Load(); got != 0 {
			t.Fatalf("expected 0 PrivacyExclusionsProvider calls on idle completion, got %d", got)
		}

		// Once paused and resumed (awaiting FreshObservation), completion MUST run privacy evaluation.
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
		beforeFreshCalls := providerCalls.Load()
		sensitiveTail := makeBenignTakeoverSnapshot(1000)
		sensitiveTail.Elements[999] = TakeoverAXElementSummary{Role: "AXStaticText", Title: "AcmePayroll Export"}
		ctrl.CompleteTakeoverCapsuleWithObservation("op-idle-fastpath", sensitiveTail)
		if err := ctrl.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}
		if providerCalls.Load() <= beforeFreshCalls {
			t.Fatalf("expected active post-resume completion to evaluate privacy exclusions")
		}
		snap := ctrl.Snapshot()
		if snap.PendingCapsule != nil || snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected sensitive tail in post-resume FreshObservation to trip privacy, got %+v", snap)
		}
	})
}

func makeBenignTakeoverSnapshot(rowCount int) TakeoverBoundarySnapshot {
	els := make([]TakeoverAXElementSummary, 0, rowCount)
	for i := 0; i < rowCount; i++ {
		els = append(els, TakeoverAXElementSummary{
			Role:  "AXButton",
			Title: fmt.Sprintf("Toolbar Item %d", i),
			State: "enabled",
		})
	}
	return TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.bi",
		AppName:     "BI Studio",
		WindowTitle: "Quarterly Operations Dashboard",
		Elements:    els,
	}
}

func BenchmarkCompleteTakeoverCapsuleWithObservationIdle(b *testing.B) {
	for _, rowCount := range []int{200, 1000} {
		b.Run(fmt.Sprintf("rows_%d", rowCount), func(b *testing.B) {
			ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor: &capsuleNoopInputMonitor{},
			})
			defer ctrl.Close()

			_, release := ctrl.AcquireOperationLease(HumanTakeoverOperation{
				OperationID: "op-bench-idle",
				RoomID:      "room-bench-idle",
				AgentID:     "agent-bench-idle",
			})
			defer release()

			snap := makeBenignTakeoverSnapshot(rowCount)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				ctrl.CompleteTakeoverCapsuleWithObservation("op-bench-idle", snap)
			}
		})
	}
}

func BenchmarkSanitizeAndEvaluateTakeoverBoundary(b *testing.B) {
	exclusions := []PrivacyExclusionRule{
		{ID: "excl-1", Pattern: "AcmePayroll*", Policy: PrivacyExclusionBlockAll},
	}
	for _, rowCount := range []int{200, 1000} {
		b.Run(fmt.Sprintf("rows_%d", rowCount), func(b *testing.B) {
			snap := makeBenignTakeoverSnapshot(rowCount)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				sanitized, _ := SanitizeAndEvaluateTakeoverSnapshot(snap, exclusions)
				_ = EvaluateTakeoverSnapshotPrivacy(&sanitized, exclusions)
			}
		})
	}
}
