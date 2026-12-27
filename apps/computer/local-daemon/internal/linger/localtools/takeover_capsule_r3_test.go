package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func TestTakeoverCapsule_R3_P1_ObserveAppHintLossyCacheFailsClosedOnExclusionChange(t *testing.T) {
	t.Parallel()

	const marker = "AcmePayrollTailMatch"
	initialRules := []uiruntime.PrivacyExclusionRule{
		{ID: "rule-1", Pattern: "OtherAppOnly", Policy: uiruntime.PrivacyExclusionBlockAll},
	}
	updatedRules := []uiruntime.PrivacyExclusionRule{
		{ID: "rule-1", Pattern: marker, Policy: uiruntime.PrivacyExclusionBlockAll},
	}

	buildPayload := func(kind string) (json.RawMessage, json.RawMessage) {
		switch kind {
		case "ax_index_20", "ax_index_501":
			targetIdx := 20
			total := 25
			if kind == "ax_index_501" {
				targetIdx = 501
				total = 520
			}
			var b strings.Builder
			b.WriteString("Window \"Operations Dashboard\"\n")
			for i := 0; i < total; i++ {
				if i == targetIdx {
					b.WriteString(fmt.Sprintf("  - [%d] AXStaticText \"%s\"\n", i+1, marker))
				} else {
					b.WriteString(fmt.Sprintf("  - [%d] AXButton \"Toolbar Item %d\" [enabled]\n", i+1, i))
				}
			}
			callArgs := json.RawMessage(`{"bundle_id":"com.acme.bi","app_name":"BI Studio","window_title":"Operations Dashboard"}`)
			res, err := json.Marshal(map[string]any{"text": b.String()})
			if err != nil {
				t.Fatal(err)
			}
			return callArgs, res
		case "title_gt_160":
			longTitle := strings.Repeat("Quarterly Operations Report ", 7) + marker
			callArgs, err := json.Marshal(map[string]any{
				"bundle_id":    "com.acme.bi",
				"app_name":     "BI Studio",
				"window_title": longTitle,
			})
			if err != nil {
				t.Fatal(err)
			}
			res := json.RawMessage(`{"text":"  - [1] AXButton \"Refresh\" [enabled]"}`)
			return callArgs, res
		case "url_gt_512":
			longURL := "https://bi.acme.example/reports?" + strings.Repeat("filter=active&", 40) + "tenant=" + marker
			callArgs, err := json.Marshal(map[string]any{
				"bundle_id":    "com.acme.bi",
				"app_name":     "BI Studio",
				"window_title": "Operations Dashboard",
				"url":          longURL,
			})
			if err != nil {
				t.Fatal(err)
			}
			res := json.RawMessage(`{"text":"  - [1] AXButton \"Refresh\" [enabled]"}`)
			return callArgs, res
		default:
			t.Fatalf("unknown kind %s", kind)
			return nil, nil
		}
	}

	for _, kind := range []string{"ax_index_20", "ax_index_501", "title_gt_160", "url_gt_512"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()

			var rulesMu sync.Mutex
			provRules := initialRules

			m, err := New(Options{
				StateDirectory:       t.TempDir(),
				HumanTakeoverMonitor: noopTakeoverMonitor{},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer m.Close()

			ht := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor: noopTakeoverMonitor{},
				PrivacyExclusionsProvider: func() []uiruntime.PrivacyExclusionRule {
					rulesMu.Lock()
					defer rulesMu.Unlock()
					return provRules
				},
				BoundarySnapshotter: func(ctx context.Context, op uiruntime.HumanTakeoverOperation) (uiruntime.TakeoverBoundarySnapshot, error) {
					m.takeoverBoundaryMu.Lock()
					cached := m.takeoverBoundaries[op.OperationID]
					m.takeoverBoundaryMu.Unlock()
					return cached, nil
				},
			})
			defer ht.Close()
			m.humanTakeover.Close()
			m.humanTakeover = ht

			op := &operation{manager: m, htOpID: "op-wiring-p1-" + kind}
			_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
				OperationID:  op.humanTakeoverOpID(),
				RoomID:       "room-wiring-p1-" + kind,
				AgentID:      "agent-wiring-p1",
				WorkspaceDir: t.TempDir(),
			})
			defer release()

			u := &uiExecution{
				manager:         m,
				humanTakeover:   ht,
				humanTakeoverOp: op,
				goos:            "darwin",
			}

			// 1. Initial observation caches bounded lossy boundary under initialRules.
			callArgs, resPayload := buildPayload(kind)
			u.observeAppHint(context.Background(), callArgs, resPayload)

			// 2. Provider updates rule-1 in-place before takeover pause/resume.
			rulesMu.Lock()
			provRules = updatedRules
			rulesMu.Unlock()

			ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
			waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
				t.Fatal(err)
			}
			ht.ResumeNow()
			if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
				t.Fatal(err)
			}

			snap := ht.Snapshot()
			if snap.PendingCapsule != nil {
				t.Fatalf("expected 0 published capsules for %s after provider rule update, got %+v", kind, snap.PendingCapsule)
			}
			if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
				t.Fatalf("expected SensitiveSkipped=true for %s, got %+v", kind, snap.LastCapsuleOutcome)
			}
		})
	}
}
