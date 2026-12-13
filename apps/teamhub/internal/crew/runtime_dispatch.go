package crew

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	internalapi "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// DispatchResult carries the committed scenario dispatch response and idempotency flag.
type DispatchResult struct {
	Response httpapi.CrewScenarioDispatchResponse
	Replay   bool
}

// ScenarioExecutionPlan is the live resolved division of labor snapshotted for one new task.
type ScenarioExecutionPlan struct {
	ScenarioID       string
	ScenarioKey      string
	ScenarioName     string
	FocusArea        string
	ActiveRevisionID string
	CrewStateVersion int64
	EntryActorID     string
	HandoffMode      httpapi.CrewHandoffMode
	Roles            []httpapi.CrewScenarioRole
}

// ResolveScenarioPlanInTx resolves a live active Crew scenario inside a caller's transaction,
// verifying that the scenario is active and all participating helpers remain active.
// Used by both DispatchScenarioTask and taskdelegation (Dispatch / Create with crew_scenario_id).
func ResolveScenarioPlanInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, scenarioID string,
) (ScenarioExecutionPlan, error) {
	scenarioID = strings.TrimSpace(scenarioID)
	if scenarioID == "" {
		return ScenarioExecutionPlan{}, ErrScenarioNotFound
	}
	// Take a shared lock on crew_owner_states before reading scenario, version, and roles so
	// concurrent ApplySuggestion/UndoRevision (which hold FOR UPDATE) never produce a torn mix.
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return ScenarioExecutionPlan{}, err
	}
	ownerState, err := queries.LockCrewOwnerStateShared(ctx, store.LockCrewOwnerStateSharedParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return ScenarioExecutionPlan{}, err
	}
	scRow, err := queries.GetCrewScenarioByID(ctx, store.GetCrewScenarioByIDParams{
		ID: scenarioID, TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && scRow.DeletedAt.Valid) {
		return ScenarioExecutionPlan{}, ErrScenarioNotFound
	}
	if err != nil {
		return ScenarioExecutionPlan{}, err
	}

	roleRows, err := queries.ListCrewScenarioRolesByScenario(ctx, store.ListCrewScenarioRolesByScenarioParams{
		ScenarioID: scRow.ID, TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return ScenarioExecutionPlan{}, err
	}

	// Verify entry agent and every active role helper are still active Sponsor-owned General Agents,
	// and every direct_report recipient is a participant (entry or named role) of this scenario.
	participants := map[string]struct{}{scRow.EntryAgentActorID: {}}
	for _, r := range roleRows {
		participants[r.AgentActorID] = struct{}{}
	}
	checkIDs := map[string]struct{}{scRow.EntryAgentActorID: {}}
	for _, r := range roleRows {
		checkIDs[r.AgentActorID] = struct{}{}
		if r.HandoffToActorID.Valid && strings.TrimSpace(r.HandoffToActorID.String) != "" {
			if r.HandoffToActorID.String == r.AgentActorID {
				return ScenarioExecutionPlan{}, fmt.Errorf("%w: handoff_to_actor_id must differ from role helper", ErrInvalid)
			}
			checkIDs[r.HandoffToActorID.String] = struct{}{}
		}
		if r.HandoffMode == string(httpapi.CrewHandoffDirectReport) {
			if !r.HandoffToActorID.Valid || strings.TrimSpace(r.HandoffToActorID.String) == "" {
				return ScenarioExecutionPlan{}, fmt.Errorf("%w: direct_report role requires a valid distinct recipient", ErrInvalid)
			}
			if _, ok := participants[r.HandoffToActorID.String]; !ok {
				return ScenarioExecutionPlan{}, fmt.Errorf("%w: direct_report recipient must be the scenario entry helper or hold a role in scenario %q", ErrInvalid, scRow.ScenarioKey)
			}
		}
	}
	sortedIDs := make([]string, 0, len(checkIDs))
	for actorID := range checkIDs {
		sortedIDs = append(sortedIDs, actorID)
	}
	sort.Strings(sortedIDs)
	for _, actorID := range sortedIDs {
		row, statusErr := queries.GetOwnerCrewHelperStatus(ctx, store.GetOwnerCrewHelperStatusParams{
			TenantID: tenantID, ActorID: actorID,
		})
		if errors.Is(statusErr, pgx.ErrNoRows) {
			return ScenarioExecutionPlan{}, wrapConflict(ErrHelperUnavailable, actorID)
		}
		if statusErr != nil {
			return ScenarioExecutionPlan{}, statusErr
		}
		if row.AgentType != "general" || row.CreatedByActorID != ownerActorID {
			return ScenarioExecutionPlan{}, wrapConflict(ErrHelperUnavailable, actorID)
		}
		if row.Status == "archived" {
			return ScenarioExecutionPlan{}, wrapConflict(ErrHelperArchived, row.DisplayName)
		}
		if row.Status != "active" {
			return ScenarioExecutionPlan{}, wrapConflict(ErrHelperUnavailable, row.DisplayName)
		}
	}

	handoffMode := httpapi.CrewHandoffAskUserFirst
	roles := make([]httpapi.CrewScenarioRole, 0, len(roleRows))
	for _, r := range roleRows {
		role := httpapi.CrewScenarioRole{
			ActorId:        r.AgentActorID,
			DisplayName:    r.DisplayName,
			RoleKind:       httpapi.CrewRoleKind(r.RoleKind),
			Responsibility: r.Responsibility,
			HandoffMode:    httpapi.CrewHandoffMode(r.HandoffMode),
			Ordinal:        int(r.Ordinal),
		}
		if r.HandoffToActorID.Valid && r.HandoffToActorID.String != "" {
			ht := r.HandoffToActorID.String
			role.HandoffToActorId = &ht
			if r.HandoffMode == string(httpapi.CrewHandoffDirectReport) {
				handoffMode = httpapi.CrewHandoffDirectReport
			}
		}
		roles = append(roles, role)
	}
	activeRevID := ""
	if scRow.ActiveRevisionID.Valid {
		activeRevID = scRow.ActiveRevisionID.String
	}
	return ScenarioExecutionPlan{
		ScenarioID:       scRow.ID,
		ScenarioKey:      scRow.ScenarioKey,
		ScenarioName:     scRow.Name,
		FocusArea:        scRow.FocusArea,
		ActiveRevisionID: activeRevID,
		CrewStateVersion: ownerState.StateVersion,
		EntryActorID:     scRow.EntryAgentActorID,
		HandoffMode:      handoffMode,
		Roles:            roles,
	}, nil
}

// RenderScenarioBriefPrefix produces a bounded, data-fenced scenario division block
// snapshotted into a newly dispatched task brief so existing running tasks remain unaffected by later edits or undo.
func RenderScenarioBriefPrefix(plan ScenarioExecutionPlan) string {
	var b strings.Builder
	areaTag := ""
	if plan.FocusArea != "" {
		areaTag = fmt.Sprintf(", area=%s", plan.FocusArea)
	}
	fmt.Fprintf(&b, "[Crew Scenario %q (version %d%s; applies to this task only; direct single-helper Q&A stays unchanged)]\n", plan.ScenarioName, plan.CrewStateVersion, areaTag)
	fmt.Fprintf(&b, "- Entry coordinator: %s\n", plan.EntryActorID)
	for _, r := range plan.Roles {
		fmt.Fprintf(&b, "- %s (%s): %s", r.DisplayName, r.RoleKind, r.Responsibility)
		if r.HandoffToActorId != nil && *r.HandoffToActorId != "" {
			if r.HandoffMode == httpapi.CrewHandoffDirectReport {
				fmt.Fprintf(&b, " [handoff to %s: %s; %s]", *r.HandoffToActorId, r.HandoffMode, DirectReportBoundedContentScope)
			} else {
				fmt.Fprintf(&b, " [handoff to %s: %s]", *r.HandoffToActorId, r.HandoffMode)
			}
		}
		b.WriteByte('\n')
	}
	return b.String()
}

// RecordObservationInTx persists one crew_task_observations row inside an existing dispatch transaction.
func RecordObservationInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
	plan ScenarioExecutionPlan,
	workItemID, roomID, messageID, dispatchedActorID string,
) (string, error) {
	roleJSON, err := json.Marshal(plan.Roles)
	if err != nil {
		return "", err
	}
	obsID := idgen.New("cobs")
	var revParam, wiParam, roomParam, msgParam pgtype.Text
	if plan.ActiveRevisionID != "" {
		revParam = pgtype.Text{String: plan.ActiveRevisionID, Valid: true}
	}
	if workItemID != "" {
		wiParam = pgtype.Text{String: workItemID, Valid: true}
	}
	if roomID != "" {
		roomParam = pgtype.Text{String: roomID, Valid: true}
	}
	if messageID != "" {
		msgParam = pgtype.Text{String: messageID, Valid: true}
	}
	if dispatchedActorID == "" {
		dispatchedActorID = plan.EntryActorID
	}
	if _, err := queries.InsertCrewTaskObservation(ctx, store.InsertCrewTaskObservationParams{
		ID:                obsID,
		TenantID:          tenantID,
		OwnerActorID:      ownerActorID,
		ScenarioID:        pgtype.Text{String: plan.ScenarioID, Valid: true},
		ScenarioKey:       plan.ScenarioKey,
		CrewRevisionID:    revParam,
		CrewStateVersion:  plan.CrewStateVersion,
		WorkItemID:        wiParam,
		RoomID:            roomParam,
		MessageID:         msgParam,
		DispatchedActorID: dispatchedActorID,
		HandoffMode:       string(plan.HandoffMode),
		RolePlanJson:      roleJSON,
	}); err != nil {
		return "", err
	}
	return obsID, nil
}

// DispatchScenarioTask launches a real new task routed according to a confirmed active Crew scenario.
func (s *Service) DispatchScenarioTask(
	ctx context.Context,
	accountID, tenantID, ownerActorID, scenarioID, idempotencyKey string,
	req httpapi.CrewScenarioDispatchRequest,
) (DispatchResult, error) {
	title := strings.TrimSpace(req.Title)
	requirement := strings.TrimSpace(req.Requirement)
	if title == "" || len([]rune(title)) > 120 || requirement == "" || len([]rune(requirement)) > 10000 || strings.TrimSpace(idempotencyKey) == "" {
		return DispatchResult{}, ErrInvalid
	}
	mode := httpapi.CrewDispatchModeWorkItem
	if req.Mode != nil {
		switch *req.Mode {
		case httpapi.CrewDispatchModeWorkItem, httpapi.CrewDispatchModeDirect:
			mode = *req.Mode
		default:
			return DispatchResult{}, ErrInvalid
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return DispatchResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	opKey := idempotency.AccountKey(accountID, "crew:dispatch:"+tenantID+":"+scenarioID, idempotencyKey)
	reqHash := idempotency.HashRequest(req)
	if err := idempotency.Lock(ctx, tx, opKey); err != nil {
		return DispatchResult{}, err
	}
	rec, found, err := lookupIdem(ctx, tx, opKey, reqHash)
	if err != nil {
		return DispatchResult{}, err
	}
	if found {
		var resp httpapi.CrewScenarioDispatchResponse
		if err := json.Unmarshal(rec.Body, &resp); err != nil {
			return DispatchResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return DispatchResult{}, err
		}
		return DispatchResult{Response: resp, Replay: true}, nil
	}

	plan, err := ResolveScenarioPlanInTx(ctx, queries, tenantID, ownerActorID, scenarioID)
	if err != nil {
		return DispatchResult{}, err
	}
	brief := RenderScenarioBriefPrefix(plan) + "\n" + requirement
	if utf8.RuneCountInString(brief) > 50000 {
		return DispatchResult{}, fmt.Errorf("%w: crew scenario brief plus requirement exceeds maximum length", ErrInvalid)
	}

	var workItemID, roomID, messageID string
	switch mode {
	case httpapi.CrewDispatchModeWorkItem:
		if s.workItems == nil {
			return DispatchResult{}, ErrRuntimeUnavailable
		}
		item, err := s.workItems.CreateForHumanTx(ctx, tx, accountID, tenantID, workitem.CreateInput{
			Kind:             "issue",
			Title:            title,
			Description:      brief,
			Priority:         "medium",
			AssigneeActorIDs: []string{plan.EntryActorID},
		})
		if err != nil {
			return DispatchResult{}, err
		}
		workItemID = item.ID

	case httpapi.CrewDispatchModeDirect:
		human, err := queries.GetActor(ctx, store.GetActorParams{ID: ownerActorID, TenantID: tenantID})
		if err != nil {
			return DispatchResult{}, err
		}
		agent, err := queries.GetActor(ctx, store.GetActorParams{ID: plan.EntryActorID, TenantID: tenantID})
		if err != nil {
			return DispatchResult{}, err
		}
		directSpec := roomcreation.DirectSpec{
			TenantID: tenantID,
			Human:    human,
			Agent:    agent,
			Name:     agent.DisplayName,
		}
		direct, err := roomcreation.OpenOrCreateDirectRoom(ctx, queries, directSpec)
		if err != nil {
			return DispatchResult{}, err
		}
		lockParams := store.LockTenantDeliveryRoomsParams{
			TenantID: tenantID, RoomIds: []string{direct.Room.ID},
		}
		if err := queries.LockTenantDeliveryRooms(ctx, lockParams); err != nil {
			return DispatchResult{}, err
		}
		normalized, normErr := messagecreation.Normalize([]messagecreation.Segment{
			{Type: "reference", Target: agent.ID, TargetType: "agent", Content: "@" + agent.DisplayName},
			{Type: "text", Content: " " + title + "\n" + brief},
		})
		if normErr != nil {
			return DispatchResult{}, ErrInvalid
		}
		created, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
			ID:       idgen.New("msg"),
			TenantID: tenantID,
			RoomID:   direct.Room.ID,
			Author:   human,
			Content:  normalized,
		})
		if err != nil {
			return DispatchResult{}, err
		}
		roomID = direct.Room.ID
		messageID = created.Message.ID
	}

	obsID, err := RecordObservationInTx(ctx, queries, tenantID, ownerActorID, plan, workItemID, roomID, messageID, plan.EntryActorID)
	if err != nil {
		return DispatchResult{}, err
	}

	resp := httpapi.CrewScenarioDispatchResponse{
		ObservationId:     obsID,
		ScenarioId:        plan.ScenarioID,
		ScenarioKey:       plan.ScenarioKey,
		DispatchedActorId: plan.EntryActorID,
		HandoffMode:       plan.HandoffMode,
		CrewStateVersion:  plan.CrewStateVersion,
		RolePlan:          plan.Roles,
	}
	if workItemID != "" {
		resp.WorkItemId = &workItemID
	}
	if roomID != "" {
		resp.RoomId = &roomID
	}
	if messageID != "" {
		resp.MessageId = &messageID
	}
	encoded, err := json.Marshal(resp)
	if err != nil {
		return DispatchResult{}, err
	}
	if err := idempotency.Save(ctx, tx, opKey, reqHash, idempotency.Record{
		ResourceID: obsID, Status: http.StatusOK, Body: encoded,
	}); err != nil {
		return DispatchResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return DispatchResult{}, err
	}
	return DispatchResult{Response: resp}, nil
}

// RecordObservationOutcome updates structured post-task counters on an owner's task observation.
func (s *Service) RecordObservationOutcome(
	ctx context.Context,
	tenantID, ownerActorID, observationID string,
	req httpapi.CrewTaskObservationOutcomeRequest,
) (httpapi.CrewTaskObservationOutcomeResponse, error) {
	switch req.Status {
	case httpapi.CrewObservationStatusCompleted, httpapi.CrewObservationStatusFailed, httpapi.CrewObservationStatusCanceled:
	default:
		return httpapi.CrewTaskObservationOutcomeResponse{}, ErrInvalid
	}
	manual := req.ManualHandoffNeeded != nil && *req.ManualHandoffNeeded
	reassigned := req.Reassigned != nil && *req.Reassigned
	repeatRem := int32(0)
	if req.RepeatReminderCount != nil {
		if *req.RepeatReminderCount < 0 || *req.RepeatReminderCount > 100 {
			return httpapi.CrewTaskObservationOutcomeResponse{}, ErrInvalid
		}
		repeatRem = int32(*req.RepeatReminderCount)
	}
	queries := store.New(s.pool)
	row, err := queries.UpdateCrewTaskObservationOutcome(ctx, store.UpdateCrewTaskObservationOutcomeParams{
		ID:                  observationID,
		TenantID:            tenantID,
		OwnerActorID:        ownerActorID,
		Status:              string(req.Status),
		ManualHandoffNeeded: manual,
		Reassigned:          reassigned,
		RepeatReminderCount: repeatRem,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.CrewTaskObservationOutcomeResponse{}, ErrObservationNotFound
	}
	if err != nil {
		return httpapi.CrewTaskObservationOutcomeResponse{}, err
	}
	return httpapi.CrewTaskObservationOutcomeResponse{
		ObservationId:       row.ID,
		Status:              httpapi.CrewTaskObservationOutcomeResponseStatus(row.Status),
		ManualHandoffNeeded: row.ManualHandoffNeeded,
		Reassigned:          row.Reassigned,
		RepeatReminderCount: int(row.RepeatReminderCount),
	}, nil
}

// ResolveRouteForOwner resolves the live active crew scenario role plan for a new task,
// or confirms single-helper direct Q&A when direct_qa is true or no matching scenario is active.
func (s *Service) ResolveRouteForOwner(
	ctx context.Context,
	tenantID, ownerActorID string,
	req agentapi.CrewResolveRouteRequest,
) (agentapi.CrewResolveRouteResponse, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return agentapi.CrewResolveRouteResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return agentapi.CrewResolveRouteResponse{}, err
	}
	ownerState, err := queries.LockCrewOwnerStateShared(ctx, store.LockCrewOwnerStateSharedParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return agentapi.CrewResolveRouteResponse{}, err
	}
	// Preserve single-helper direct Q&A unconditionally when requested.
	if req.DirectQa != nil && *req.DirectQa {
		return agentapi.CrewResolveRouteResponse{
			RouteMode:                   agentapi.CrewResolvedRouteSingleHelperDirect,
			CrewStateVersion:            ownerState.StateVersion,
			EntryAgentActorId:           req.TargetActorId,
			SingleHelperDirectPreserved: true,
			RolePlan:                    []agentapi.CrewScenarioRole{},
		}, nil
	}

	scenarioID := ""
	if req.ScenarioId != nil && strings.TrimSpace(*req.ScenarioId) != "" {
		scenarioID = strings.TrimSpace(*req.ScenarioId)
	} else if req.ScenarioKey != nil && strings.TrimSpace(*req.ScenarioKey) != "" {
		if scRow, err := queries.GetActiveCrewScenarioByKey(ctx, store.GetActiveCrewScenarioByKeyParams{
			TenantID: tenantID, OwnerActorID: ownerActorID, ScenarioKey: strings.TrimSpace(*req.ScenarioKey),
		}); err == nil {
			scenarioID = scRow.ID
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return agentapi.CrewResolveRouteResponse{}, err
		}
	}
	if scenarioID == "" {
		return agentapi.CrewResolveRouteResponse{
			RouteMode:                   agentapi.CrewResolvedRouteSingleHelperDirect,
			CrewStateVersion:            ownerState.StateVersion,
			EntryAgentActorId:           req.TargetActorId,
			SingleHelperDirectPreserved: true,
			RolePlan:                    []agentapi.CrewScenarioRole{},
		}, nil
	}

	plan, err := ResolveScenarioPlanInTx(ctx, queries, tenantID, ownerActorID, scenarioID)
	if errors.Is(err, ErrScenarioNotFound) {
		return agentapi.CrewResolveRouteResponse{
			RouteMode:                   agentapi.CrewResolvedRouteSingleHelperDirect,
			CrewStateVersion:            ownerState.StateVersion,
			EntryAgentActorId:           req.TargetActorId,
			SingleHelperDirectPreserved: true,
			RolePlan:                    []agentapi.CrewScenarioRole{},
		}, nil
	}
	if err != nil {
		return agentapi.CrewResolveRouteResponse{}, err
	}
	resp := agentapi.CrewResolveRouteResponse{
		RouteMode:                   agentapi.CrewResolvedRouteCrewScenario,
		CrewStateVersion:            plan.CrewStateVersion,
		ScenarioId:                  &plan.ScenarioID,
		ScenarioKey:                 &plan.ScenarioKey,
		ScenarioName:                &plan.ScenarioName,
		EntryAgentActorId:           &plan.EntryActorID,
		SingleHelperDirectPreserved: true,
		RolePlan:                    toAgentScenarioRoles(plan.Roles),
	}
	if plan.FocusArea != "" {
		fa := agentapi.CrewLifeWheelArea(plan.FocusArea)
		resp.FocusArea = &fa
	}
	return resp, nil
}

func toAgentScenarioRoles(in []httpapi.CrewScenarioRole) []agentapi.CrewScenarioRole {
	out := make([]agentapi.CrewScenarioRole, 0, len(in))
	for _, r := range in {
		out = append(out, agentapi.CrewScenarioRole{
			ActorId:          r.ActorId,
			DisplayName:      r.DisplayName,
			RoleKind:         agentapi.CrewRoleKind(r.RoleKind),
			Responsibility:   r.Responsibility,
			HandoffToActorId: r.HandoffToActorId,
			HandoffMode:      agentapi.CrewHandoffMode(r.HandoffMode),
			Ordinal:          r.Ordinal,
		})
	}
	return out
}

// BuildAgentCrewContext projects active crew groups and scenarios into AgentIdentity
// for Node Services runtime context injection without leaking other users' or other helpers' private data.
func BuildAgentCrewContext(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, agentActorID, agentType string,
) (*internalapi.AgentCrewContext, error) {
	if tenantID == "" || ownerActorID == "" {
		return nil, nil
	}
	ownerState, err := getOwnerState(ctx, queries, tenantID, ownerActorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	groups, scenarios, err := loadCrewState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	if len(groups) == 0 && len(scenarios) == 0 {
		return nil, nil
	}

	outGroups := make([]internalapi.AgentCrewGroupRef, 0, len(groups))
	for _, g := range groups {
		if agentType == "general" && !containsString(g.MemberActorIds, agentActorID) {
			continue
		}
		ref := internalapi.AgentCrewGroupRef{
			Id:             g.Id,
			GroupKey:       g.GroupKey,
			Name:           g.Name,
			PurposeSlot:    internalapi.CrewGroupPurposeSlot(g.PurposeSlot),
			MemberActorIds: g.MemberActorIds,
		}
		if g.FocusArea != nil {
			fa := internalapi.CrewLifeWheelArea(*g.FocusArea)
			ref.FocusArea = &fa
		}
		outGroups = append(outGroups, ref)
	}
	outScenarios := make([]internalapi.AgentCrewScenarioRef, 0, len(scenarios))
	for _, sc := range scenarios {
		if agentType == "general" && sc.EntryAgentActorId != agentActorID && !hasRoleForActor(sc.Roles, agentActorID) {
			continue
		}
		roles := make([]internalapi.CrewScenarioRole, 0, len(sc.Roles))
		for _, r := range sc.Roles {
			roles = append(roles, internalapi.CrewScenarioRole{
				ActorId:          r.ActorId,
				DisplayName:      r.DisplayName,
				RoleKind:         internalapi.CrewRoleKind(r.RoleKind),
				Responsibility:   r.Responsibility,
				HandoffToActorId: r.HandoffToActorId,
				HandoffMode:      internalapi.CrewHandoffMode(r.HandoffMode),
				Ordinal:          r.Ordinal,
			})
		}
		scRef := internalapi.AgentCrewScenarioRef{
			Id:                          sc.Id,
			ScenarioKey:                 sc.ScenarioKey,
			Name:                        sc.Name,
			TemplateKind:                internalapi.CrewEffectiveTemplateKind(sc.TemplateKind),
			EntryAgentActorId:           sc.EntryAgentActorId,
			SingleHelperDirectPreserved: sc.SingleHelperDirectPreserved,
			Roles:                       roles,
		}
		if sc.FocusArea != nil {
			fa := internalapi.CrewLifeWheelArea(*sc.FocusArea)
			scRef.FocusArea = &fa
		}
		outScenarios = append(outScenarios, scRef)
	}
	if len(outGroups) == 0 && len(outScenarios) == 0 {
		return nil, nil
	}
	return &internalapi.AgentCrewContext{
		CrewStateVersion:            ownerState.StateVersion,
		SingleHelperDirectPreserved: true,
		Groups:                      outGroups,
		Scenarios:                   outScenarios,
	}, nil
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func hasRoleForActor(roles []httpapi.CrewScenarioRole, actorID string) bool {
	for _, r := range roles {
		if r.ActorId == actorID {
			return true
		}
	}
	return false
}
