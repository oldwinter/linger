package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// decisionRunWorker runs an approved decision through its kind's executor
// and tells the requesting Agent how it ended; for a denial it only tells the
// Agent.
type decisionRunWorker struct {
	river.WorkerDefaults[jobs.DecisionRunArgs]
	app *App
}

// Timeout covers at most five Composio requests of 20 seconds each: status,
// tool, two draft reads and the call. A run cut short finds the decision
// executing when retried, and its executor's Rerun decides what happens.
func (*decisionRunWorker) Timeout(*river.Job[jobs.DecisionRunArgs]) time.Duration {
	return 3 * time.Minute
}

func (w *decisionRunWorker) Work(ctx context.Context, job *river.Job[jobs.DecisionRunArgs]) error {
	notice, err := w.app.typedCards.RunDecision(ctx, job.Args.DecisionID)
	if notice.AlterEgoTaskID != "" && notice.Text != "" {
		if deliverErr := w.app.deliverDecisionNotice(ctx, notice); deliverErr != nil {
			if errors.Is(err, typedcard.ErrDecisionCleanupDeferred) {
				return deliverErr
			}
			return errors.Join(err, deliverErr)
		}
	}
	if errors.Is(err, typedcard.ErrDecisionCleanupDeferred) {
		if w.app.logger != nil {
			w.app.logger.Warn("decision post-commit staged cleanup deferred to maintenance sweep", "decision_id", job.Args.DecisionID, "error", err)
		}
		return nil
	}
	return err
}

// decisionExpireWorker expires a decision nobody made in time; expiring it
// tells the Agent nothing ran.
type decisionExpireWorker struct {
	river.WorkerDefaults[typedcard.DecisionExpireArgs]
	app *App
}

func (w *decisionExpireWorker) Work(ctx context.Context, job *river.Job[typedcard.DecisionExpireArgs]) error {
	_, wait, err := w.app.typedCards.ExpireDecision(ctx, job.Args.DecisionID)
	if err != nil {
		return err
	}
	if wait > 0 {
		return river.JobSnooze(wait)
	}
	return nil
}

// deliverDecisionNotice wakes the delegated Task whose AlterEgo asked for a
// decision at most once per (decisionID, status); a Room Agent was already
// told in the card's Room.
func (a *App) deliverDecisionNotice(ctx context.Context, notice typedcard.DecisionNotice) error {
	if notice.AlterEgoTaskID == "" || notice.Text == "" {
		return nil
	}
	if err := a.wakeTaskWithSystemInput(ctx, notice.DecisionID, notice.Status, notice.AgentManagementID, notice.AlterEgoTaskID, notice.Text); err != nil {
		return err
	}
	if a.typedCards != nil && strings.TrimSpace(notice.DecisionID) != "" {
		_ = a.typedCards.MarkDelegatedNoticeDelivered(ctx, notice.DecisionID, notice.Status)
	}
	return nil
}

// registerDecisionExecutors installs what each decision kind runs once
// approved, and how a run that stopped midway ends.
func (a *App) registerDecisionExecutors() {
	// A connector write may have reached the provider, so it never runs twice.
	a.typedCards.RegisterDecisionExecutor(typedcard.DecisionKindConnectorWrite, typedcard.DecisionExecutor{
		Run: func(ctx context.Context, decision typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
			var request typedcard.ConnectorWriteRequest
			if err := json.Unmarshal(decision.Request, &request); err != nil {
				return typedcard.DecisionResult{}, err
			}
			status, outcome, data := a.agentConnectedApps.ExecuteConfirmed(ctx, decision.ID, decision.TenantID,
				decision.RequestedByActorID, request.ConnectionID, request.Action)
			return typedcard.DecisionResult{Status: status, Outcome: outcome, Data: data}, nil
		},
	})
	// Every Agent change is idempotent per decision, so a retry runs it again.
	a.typedCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
		Rerun: true, Run: a.agents.RunAgentChangeDecision,
	})
	a.typedCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, a.agents.CleanupSkillPublishDecision)
	a.typedCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, a.agents.ReconcileCommittedSkillPublishInTx)
	a.typedCards.RegisterDecisionNoticeDeliverer(a.deliverDecisionNotice)
	// A Tier C CLI action may have already mutated host or service state, so it
	// never reruns automatically on worker restart.
	a.typedCards.RegisterDecisionExecutor(typedcard.DecisionKindCliActionConfirmation, typedcard.DecisionExecutor{
		Rerun: false, Run: a.runCliActionConfirmationDecision,
	})
}
