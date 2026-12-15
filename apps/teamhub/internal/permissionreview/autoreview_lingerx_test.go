package permissionreview

import (
	"context"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type stubAutonomyCards struct {
	summary typedcard.CategoryAutonomySummary
}

func (s stubAutonomyCards) CreateDecision(context.Context, string, string, string, []byte, typedcard.DecisionCommand) (typedcard.CreateResult, error) {
	return typedcard.CreateResult{}, nil
}

func (s stubAutonomyCards) ConsumeRuntimePermission(context.Context, string, string) (string, error) {
	return "", nil
}

func (s stubAutonomyCards) ClaimRuntimeComputerTaskApproval(context.Context, string, string, string) (string, error) {
	return "", nil
}

func (s stubAutonomyCards) RuntimeCategoryAutonomyStatus(context.Context, string, string, string) (typedcard.CategoryAutonomySummary, error) {
	return s.summary, nil
}

func TestBuildActionAutonomyGraduatedStreakAndIrreversibleBoundary(t *testing.T) {
	svc := &Service{
		Cards: stubAutonomyCards{
			summary: typedcard.CategoryAutonomySummary{
				ActionCategory:      "shell.workspace_command",
				CleanApprovalStreak: 3,
				AutoAllowed:         false,
			},
		},
	}

	view, autoAllow := svc.buildActionAutonomy(context.Background(), ReviewInput{
		Action: Action{
			Surface: "shell",
			Tool:    "Bash",
			Command: "pnpm test",
		},
		AutoReview: &AutoReviewHint{
			Decision:        "ask",
			ActionCategory:  "shell.workspace_command",
			RiskTier:        "medium",
			Engine:          "local_model",
			LocalZeroEgress: true,
		},
	}, authority{tenantID: "t1", sponsorActorID: "a1"})
	if autoAllow {
		t.Fatalf("should not auto-allow before user confirms upgrade")
	}
	if !view.CanRemember || !view.SuggestAutoAllow || view.CleanApprovalStreak != 3 || !view.LocalZeroEgress {
		t.Fatalf("expected 3-run graduated autonomy suggestion, got %+v", view)
	}

	// Irreversible boundary stays permanently locked even with high streak.
	irrevView, irrevAuto := svc.buildActionAutonomy(context.Background(), ReviewInput{
		Action: Action{
			Surface: "shell",
			Tool:    "Bash",
			Command: "rm -rf ./important",
		},
		AutoReview: &AutoReviewHint{
			Decision:            "ask",
			ActionCategory:      "shell.workspace_command",
			RiskTier:            "medium",
			CanRemember:         true,
			CleanApprovalStreak: 5,
		},
	}, authority{tenantID: "t1", sponsorActorID: "a1"})
	if irrevAuto || irrevView.CanRemember || irrevView.SuggestAutoAllow || irrevView.IrreversibleBoundary != "destructive_delete" {
		t.Fatalf("expected server-enforced destructive_delete lock, got %+v", irrevView)
	}
}
