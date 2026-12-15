package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestValidateRememberForRuntimePermissionRespectsIrreversibleAndEnterpriseLocks(t *testing.T) {
	t.Run("allows remember on eligible medium-risk runtime permission card", func(t *testing.T) {
		view, _ := json.Marshal(RuntimePermissionCard{
			Kind:  "code",
			Title: "Run pnpm test",
			Tool:  "Bash",
			Autonomy: &ActionAutonomyView{
				ActionCategory:      "shell.workspace_command",
				RiskTier:            "medium",
				CanRemember:         true,
				CleanApprovalStreak: 3,
				RequiredStreak:      3,
				SuggestAutoAllow:    true,
			},
		})
		ans, status, err := normalizeDecisionAnswer(DecisionKindRuntimePermission, view, DecisionAnswerCommand{
			Decision: "approve",
			Remember: true,
		})
		if err != nil {
			t.Fatalf("expected valid remember approval, got err=%v", err)
		}
		if status != "approved" || !ans.Remember {
			t.Fatalf("expected approved with Remember=true, got status=%q ans=%+v", status, ans)
		}
	})

	t.Run("rejects remember on irreversible boundary even if CanRemember was spoofed true", func(t *testing.T) {
		view, _ := json.Marshal(RuntimePermissionCard{
			Kind:  "code",
			Title: "Delete directory",
			Tool:  "Bash",
			Autonomy: &ActionAutonomyView{
				ActionCategory:       "shell.destructive_delete",
				RiskTier:             "irreversible",
				IrreversibleBoundary: "destructive_delete",
				CanRemember:          true,
			},
		})
		if _, _, err := normalizeDecisionAnswer(DecisionKindRuntimePermission, view, DecisionAnswerCommand{
			Decision: "approve",
			Remember: true,
		}); err == nil {
			t.Fatalf("expected ErrInvalid when remembering an irreversible action")
		}
	})

	t.Run("rejects remember when enterprise locked", func(t *testing.T) {
		view, _ := json.Marshal(RuntimePermissionCard{
			Kind:  "code",
			Title: "Run command",
			Tool:  "Bash",
			Autonomy: &ActionAutonomyView{
				ActionCategory:   "shell.workspace_command",
				RiskTier:         "medium",
				CanRemember:      true,
				EnterpriseLocked: true,
			},
		})
		if _, _, err := normalizeDecisionAnswer(DecisionKindRuntimePermission, view, DecisionAnswerCommand{
			Decision: "approve",
			Remember: true,
		}); err == nil {
			t.Fatalf("expected ErrInvalid when remembering an enterprise-locked action")
		}
	})
}

func TestRuntimeCategoryAutonomyRejectsNULAndControlBytes(t *testing.T) {
	svc := &Service{}
	badCategories := []string{
		"",
		"   ",
		"shell\x00evil",
		"shell\nevil",
		"shell\x07bell",
		strings.Repeat("a", 129),
	}
	for _, cat := range badCategories {
		if _, err := svc.RuntimeCategoryAutonomyStatus(context.Background(), "t1", "a1", cat); !errors.Is(err, ErrInvalid) {
			t.Fatalf("RuntimeCategoryAutonomyStatus(%q) err=%v want ErrInvalid", cat, err)
		}
		if _, err := svc.RevokeRuntimeCategoryAutonomy(context.Background(), "t1", "a1", cat); !errors.Is(err, ErrInvalid) {
			t.Fatalf("RevokeRuntimeCategoryAutonomy(%q) err=%v want ErrInvalid", cat, err)
		}
	}

	if summary, err := svc.RuntimeCategoryAutonomyStatus(context.Background(), "t1", "a1", "shell.cmd.pnpm.test"); err != nil || summary.ActionCategory != "shell.cmd.pnpm.test" {
		t.Fatalf("valid category failed: summary=%+v err=%v", summary, err)
	}
	if _, err := svc.RevokeRuntimeCategoryAutonomy(context.Background(), "t1", "a1", "shell.cmd.pnpm.test"); err != nil {
		t.Fatalf("valid revoke failed: %v", err)
	}
}
