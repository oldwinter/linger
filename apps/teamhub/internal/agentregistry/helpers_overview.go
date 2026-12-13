package agentregistry

import (
	"context"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// HelperOverviewResult holds the authoritative Helper workspace summary read by
// the HTTP handler, keeping Routine projection in internal/app.
type HelperOverviewResult struct {
	Agent            httpapi.TenantAgent
	DirectRoomID     *httpapi.Id
	Goals            []httpapi.HelperGoalSummary
	PendingDecisions []httpapi.HelperPendingDecision
	Routines         []reminder.Reminder
	KnowledgeSources []httpapi.HelperKnowledgeSource
	RecentHandoffs   []httpapi.HelperHandoff
	ActiveRunCount   int
	SharedRoomCount  int
}

// CompleteHelperGoalResult holds the resolved goal and suggested Q&A reuse
// targets after a goal closes without touching the Helper's lifecycle.
type CompleteHelperGoalResult struct {
	Agent                   httpapi.TenantAgent
	WorkItem                workitem.Item
	SuggestedHandoffTargets []httpapi.HelperReference
}

// GetHelperOverview returns the real goals, pending decisions, Routines,
// knowledge sources, and recent handoffs for a Helper. Both active and
// Sponsor-owned archived Helpers are readable.
func (s *Service) GetHelperOverview(
	ctx context.Context,
	accountID, tenantID, actorID string,
) (HelperOverviewResult, error) {
	tx, queries, err := s.beginReadOnlyHelperTx(ctx)
	if err != nil {
		return HelperOverviewResult{}, err
	}
	defer tx.Rollback(ctx)

	caller, reg, err := resolveVisibleHelperForRead(ctx, queries, accountID, tenantID, actorID)
	if err != nil {
		return HelperOverviewResult{}, err
	}

	actor, err := loadTenantActorByID(ctx, queries, tenantID, actorID)
	if err != nil {
		return HelperOverviewResult{}, err
	}
	creator, err := loadTenantActorByID(ctx, queries, tenantID, reg.CreatedByActorID)
	if err != nil {
		return HelperOverviewResult{}, err
	}
	bindings, err := listAgentRegistrationBindings(ctx, queries, []string{actorID})
	if err != nil {
		return HelperOverviewResult{}, err
	}
	images, err := loadSingleAgentAvatarVersion(ctx, queries, tenantID, actorID)
	if err != nil {
		return HelperOverviewResult{}, err
	}
	agentModel := withAgentAvatarImage(tenantAgentModelWithBindings(actor, creator, agentRegistrationFromRow(reg), bindings[actorID]), images)

	directRoomID, err := findDirectRoom(ctx, queries, tenantID, caller.ID, actorID)
	if err != nil {
		return HelperOverviewResult{}, err
	}
	if directRoomID != nil {
		agentModel.DirectRoomId = directRoomID
	}

	goalRows, err := queries.ListHelperGoals(ctx, store.ListHelperGoalsParams{
		TenantID: tenantID, AgentActorID: actorID, RowLimit: 50,
	})
	if err != nil {
		return HelperOverviewResult{}, err
	}
	goals := make([]httpapi.HelperGoalSummary, 0, len(goalRows))
	for _, row := range goalRows {
		decoded := workitem.DecodeDeliverables(row.DeliverablesJson)
		deliverables := make([]httpapi.WorkItemDeliverable, 0, len(decoded))
		for _, d := range decoded {
			item := httpapi.WorkItemDeliverable{
				Kind:  httpapi.WorkItemDeliverableKind(d.Kind),
				Label: d.Label,
			}
			if d.Ref != "" {
				ref := d.Ref
				item.Ref = &ref
			}
			if d.Summary != "" {
				summary := d.Summary
				item.Summary = &summary
			}
			deliverables = append(deliverables, item)
		}
		summary := httpapi.HelperGoalSummary{
			Id:                   row.ID,
			Number:               row.Number,
			Title:                row.Title,
			Description:          row.Description,
			Kind:                 httpapi.WorkItemKind(row.Kind),
			State:                httpapi.WorkItemState(row.State),
			Version:              row.Version,
			Deliverables:         deliverables,
			PendingDecisionCount: int(row.PendingDecisionCount),
			UnresolvedChildCount: int(row.UnresolvedChildCount),
			CanComplete:          row.State != "resolved" && row.PendingDecisionCount == 0 && row.UnresolvedChildCount == 0 && row.TaskExecutionStatus != "running",
			UpdatedAt:            row.UpdatedAt.Time,
		}
		if row.Resolution != "" {
			res := httpapi.WorkItemResolution(row.Resolution)
			summary.Resolution = &res
		}
		if row.WaitReason != "" {
			reason := row.WaitReason
			summary.WaitReason = &reason
		}
		if row.OriginRoomID != "" {
			rid := row.OriginRoomID
			summary.OriginRoomId = &rid
		}
		if row.WorkRoomID != "" {
			rid := row.WorkRoomID
			summary.WorkRoomId = &rid
		}
		if row.TaskExecutionStatus != "" {
			status := httpapi.TaskExecutionStatus(row.TaskExecutionStatus)
			summary.ActiveTaskStatus = &status
		}
		goals = append(goals, summary)
	}

	pendingDecisions, err := loadPendingDecisions(ctx, queries, tenantID, actorID)
	if err != nil {
		return HelperOverviewResult{}, err
	}

	routineRows, err := queries.ListHelperDirectAndTemplateRoutines(ctx, store.ListHelperDirectAndTemplateRoutinesParams{
		TenantID: tenantID, AgentActorID: actorID, RowLimit: 50,
	})
	if err != nil {
		return HelperOverviewResult{}, err
	}
	routines := make([]reminder.Reminder, 0, len(routineRows))
	for _, r := range routineRows {
		routines = append(routines, reminder.FromRecord(r))
	}

	knowledgeRows, err := queries.ListAgentKnowledgeSources(ctx, store.ListAgentKnowledgeSourcesParams{
		TenantID: tenantID, AgentActorID: actorID, RowLimit: 100,
	})
	if err != nil {
		return HelperOverviewResult{}, err
	}
	knowledgeSources := make([]httpapi.HelperKnowledgeSource, 0, len(knowledgeRows))
	for _, row := range knowledgeRows {
		knowledgeSources = append(knowledgeSources, knowledgeSourceModel(row))
	}

	handoffs, err := loadHelperHandoffsInTx(ctx, queries, tenantID, actorID, 20)
	if err != nil {
		return HelperOverviewResult{}, err
	}

	activeRuns, err := loadAgentArchiveActiveRuns(ctx, queries, tenantID, actorID)
	if err != nil {
		return HelperOverviewResult{}, err
	}
	sharedRooms, err := queries.ListAgentSharedRoomsForArchive(ctx, store.ListAgentSharedRoomsForArchiveParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return HelperOverviewResult{}, err
	}

	return HelperOverviewResult{
		Agent:            agentModel,
		DirectRoomID:     directRoomID,
		Goals:            goals,
		PendingDecisions: pendingDecisions,
		Routines:         routines,
		KnowledgeSources: knowledgeSources,
		RecentHandoffs:   handoffs,
		ActiveRunCount:   len(activeRuns),
		SharedRoomCount:  len(sharedRooms),
	}, nil
}

// CompleteHelperGoal resolves a Helper's assigned Work Item through the real
// Work Item Close Guard without archiving, deleting, or cleaning up the Helper
// or any worktree.
func (s *Service) CompleteHelperGoal(
	ctx context.Context,
	accountID, tenantID, actorID, workItemID, key string,
	request httpapi.HelperGoalCompleteRequest,
) (CompleteHelperGoalResult, error) {
	if s.workItems == nil {
		return CompleteHelperGoalResult{}, internal("complete Helper goal", errors.New("work item service is not configured"))
	}
	if strings.TrimSpace(key) == "" || request.ExpectedVersion < 1 {
		return CompleteHelperGoalResult{}, ErrHelperInvalidInput
	}
	var summaryText string
	if request.Summary != nil {
		summaryText = strings.TrimSpace(*request.Summary)
		if !utf8.ValidString(summaryText) || utf8.RuneCountInString(summaryText) > 2000 {
			return CompleteHelperGoalResult{}, ErrHelperInvalidInput
		}
	}

	// Verify Sponsor authority and confirm the Work Item belongs to this Helper.
	caller, reg, err := s.requireSponsorHelper(ctx, accountID, tenantID, actorID, true)
	if err != nil {
		return CompleteHelperGoalResult{}, err
	}
	if _, err := s.queries.GetHelperWorkItemByIDForAgent(ctx, store.GetHelperWorkItemByIDForAgentParams{
		WorkItemID: workItemID, TenantID: tenantID, AgentActorID: actorID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return CompleteHelperGoalResult{}, ErrHelperNotFound
	} else if err != nil {
		return CompleteHelperGoalResult{}, err
	}

	resolution := "completed"
	transitionInput := workitem.TransitionInput{
		ExpectedVersion: request.ExpectedVersion,
		State:           "resolved",
		Resolution:      &resolution,
	}
	if request.Force != nil && *request.Force {
		transitionInput.Force = true
		if request.ForceReason != nil {
			transitionInput.ForceReason = strings.TrimSpace(*request.ForceReason)
		}
	}

	transitionResult, err := s.workItems.TransitionForHuman(ctx, accountID, workItemID, key, transitionInput)
	if err != nil {
		return CompleteHelperGoalResult{}, err
	}
	item := transitionResult.Value

	if summaryText != "" {
		if _, commentErr := s.workItems.CreateCommentForHuman(ctx, accountID, workItemID, key+":comment", workitem.CommentInput{
			Body: summaryText,
			Segments: []workitem.CommentSegment{
				{Type: "text", Content: summaryText},
			},
		}); commentErr != nil && !errors.Is(commentErr, workitem.ErrConflict) {
			return CompleteHelperGoalResult{}, commentErr
		}
		deliverables := append([]workitem.Deliverable(nil), item.Deliverables...)
		deliverables = append(deliverables, workitem.Deliverable{
			Kind:    "report",
			Label:   "Goal completion summary",
			Summary: truncateKnowledgeExcerpt(summaryText, 500),
		})
		if updated, updErr := s.workItems.UpdateForHuman(ctx, accountID, workItemID, key+":deliverable", workitem.UpdateInput{
			ExpectedVersion: item.Version,
			Deliverables:    &deliverables,
		}); updErr == nil {
			item = updated.Value
		}
	}

	actor, err := loadTenantActorByID(ctx, s.queries, tenantID, actorID)
	if err != nil {
		return CompleteHelperGoalResult{}, err
	}
	creator, err := loadTenantActorByID(ctx, s.queries, tenantID, reg.CreatedByActorID)
	if err != nil {
		return CompleteHelperGoalResult{}, err
	}
	bindings, err := listAgentRegistrationBindings(ctx, s.queries, []string{actorID})
	if err != nil {
		return CompleteHelperGoalResult{}, err
	}
	images, err := loadSingleAgentAvatarVersion(ctx, s.queries, tenantID, actorID)
	if err != nil {
		return CompleteHelperGoalResult{}, err
	}
	agentModel := withAgentAvatarImage(tenantAgentModelWithBindings(actor, creator, agentRegistrationFromRow(reg), bindings[actorID]), images)
	if rid, lookupErr := findDirectRoom(ctx, s.queries, tenantID, caller.ID, actorID); lookupErr == nil && rid != nil {
		agentModel.DirectRoomId = rid
	}

	candidateRows, err := s.queries.ListHelperCandidateTargetsByPurpose(ctx, store.ListHelperCandidateTargetsByPurposeParams{
		TenantID:       tenantID,
		SponsorActorID: caller.ID,
		ExcludeActorID: actorID,
		HelperPurpose:  string(httpapi.HelperPurposeOnDemandQa),
		RowLimit:       10,
	})
	if err != nil {
		return CompleteHelperGoalResult{}, err
	}
	targets := make([]httpapi.HelperReference, 0, len(candidateRows))
	for _, row := range candidateRows {
		targets = append(targets, helperReferenceFromCandidate(row))
	}

	return CompleteHelperGoalResult{
		Agent:                   agentModel,
		WorkItem:                item,
		SuggestedHandoffTargets: targets,
	}, nil
}

func resolveVisibleHelperForRead(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, actorID string,
) (store.Actor, store.GetAgentRegistrationByActorRow, error) {
	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, err
	}
	reg, err := loadAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && reg.Status == "revoked") {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, err
	}
	if reg.Status == "archived" {
		if reg.CreatedByActorID != caller.ID {
			return store.Actor{}, store.GetAgentRegistrationByActorRow{}, ErrHelperNotFound
		}
		return caller, reg, nil
	}
	if reg.CreatedByActorID == caller.ID || reg.VisibilityScope == "workspace" {
		return caller, reg, nil
	}
	// Check whether caller shares an active Room with the Agent.
	shared, err := queries.ListAgentSharedRoomsForArchive(ctx, store.ListAgentSharedRoomsForArchiveParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, err
	}
	for _, room := range shared {
		isMember, memberErr := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
			RoomID: room.RoomID, TenantID: tenantID, ActorID: caller.ID,
		})
		if memberErr != nil {
			return store.Actor{}, store.GetAgentRegistrationByActorRow{}, memberErr
		}
		if isMember {
			return caller, reg, nil
		}
	}
	return store.Actor{}, store.GetAgentRegistrationByActorRow{}, ErrHelperNotFound
}

func (s *Service) requireSponsorHelper(
	ctx context.Context,
	accountID, tenantID, actorID string,
	allowArchived bool,
) (store.Actor, store.GetAgentRegistrationByActorRow, error) {
	caller, err := s.queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, err
	}
	reg, err := loadAgentRegistrationRow(ctx, s.queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && reg.Status == "revoked") {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, err
	}
	if reg.CreatedByActorID != caller.ID {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, collaboration.ErrAgentSponsorRequired
	}
	if !allowArchived && reg.Status != "active" {
		return store.Actor{}, store.GetAgentRegistrationByActorRow{}, ErrAgentUpdateUnavailable
	}
	return caller, reg, nil
}

func helperReferenceFromCandidate(row store.ListHelperCandidateTargetsByPurposeRow) httpapi.HelperReference {
	ref := httpapi.HelperReference{
		ActorId: row.ActorID,
		Name:    row.DisplayName,
	}
	if row.Description != "" {
		desc := row.Description
		ref.Description = &desc
	}
	if row.AvatarKey != "" {
		key := row.AvatarKey
		ref.AvatarKey = &key
	}
	if row.HelperPurpose.Valid && row.HelperPurpose.String != "" {
		purpose := httpapi.HelperPurpose(row.HelperPurpose.String)
		ref.HelperPurpose = &purpose
	}
	if row.HelperRule != "" {
		rule := row.HelperRule
		ref.HelperRule = &rule
	}
	if row.DirectRoomID != "" {
		rid := row.DirectRoomID
		ref.DirectRoomId = &rid
	}
	return ref
}
