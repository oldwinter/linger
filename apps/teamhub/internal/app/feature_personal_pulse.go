package app

import (
	"context"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
)

type personalPulseService interface {
	GetMomentsEdition(ctx context.Context, tenantID, ownerActorID string, input personalpulse.MomentsEditionInput) (personalpulse.MomentsEditionResult, error)
	MarkMomentsSeen(ctx context.Context, tenantID, ownerActorID string) (time.Time, error)
	RecordMomentFeedback(ctx context.Context, tenantID, ownerActorID string, input personalpulse.RecordMomentFeedbackInput) (personalpulse.RecordMomentFeedbackResult, error)
	ListIdeas(ctx context.Context, tenantID, ownerActorID, statusFilter string) (personalpulse.IdeaListResult, error)
	CreateIdea(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateIdeaInput) (personalpulse.Idea, error)
	DistillIdeas(ctx context.Context, tenantID, ownerActorID string) (personalpulse.DistillIdeasResult, error)
	UpdateIdea(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.UpdateIdeaInput) (personalpulse.Idea, error)
	DeleteIdea(ctx context.Context, tenantID, ownerActorID, ideaID string) error
	PromoteIdeaToGoal(ctx context.Context, tenantID, ownerActorID, ideaID string, input personalpulse.PromoteIdeaInput) (personalpulse.PromoteIdeaResult, error)
	ListGoals(ctx context.Context, tenantID, ownerActorID, statusFilter string) (personalpulse.GoalListResult, error)
	CreateGoal(ctx context.Context, tenantID, ownerActorID string, input personalpulse.CreateGoalInput) (personalpulse.Goal, error)
	UpdateGoal(ctx context.Context, tenantID, ownerActorID, goalID string, input personalpulse.UpdateGoalInput) (personalpulse.Goal, error)
	DeleteGoal(ctx context.Context, tenantID, ownerActorID, goalID string) error
	SpawnGoalWorkItem(ctx context.Context, accountID, tenantID, ownerActorID, goalID string, input personalpulse.SpawnGoalWorkItemInput) (personalpulse.SpawnGoalWorkItemResult, error)
	ReconcileActiveGoalHealths(ctx context.Context) (int, error)
}

func (a *App) registerPersonalPulse() {
	var proactiveBridge personalpulse.ProactiveBridge
	if a.proactive != nil {
		proactiveBridge = a.proactive
	}
	var memReader personalpulse.MemoryReader
	if a.memory != nil {
		memReader = a.memory
	}
	var workItemCreator personalpulse.WorkItemCreator
	if a.workItems != nil {
		workItemCreator = a.workItems
	}
	a.personalPulse = personalpulse.NewService(a.pool, proactiveBridge, memReader, workItemCreator, a.logger)
}
