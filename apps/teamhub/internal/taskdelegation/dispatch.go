package taskdelegation

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
)

const (
	dispatchAgentTool = "dispatch_agent"

	// DispatchModeDirect wakes the specialist Agent in its own Direct Room with the Sponsor.
	DispatchModeDirect = "direct"
	// DispatchModeTask starts a delegated background Task under the specialist Agent's identity.
	DispatchModeTask = "task"
)

// DispatchInput describes one cross-Agent specialist mobilization request.
type DispatchInput struct {
	InvocationID   string
	AgentID        string
	Content        string
	Mode           string
	Name           string
	CrewScenarioID string
}

// DispatchResult reports the committed specialist Agent dispatch outcome.
type DispatchResult struct {
	Mode      string
	AgentID   string
	RoomID    string
	MessageID string
	TaskID    string
	Status    string
	Replay    bool
}

type persistedDispatch struct {
	Mode      string `json:"mode"`
	AgentID   string `json:"agent_id"`
	RoomID    string `json:"room_id,omitempty"`
	MessageID string `json:"message_id,omitempty"`
	TaskID    string `json:"task_id,omitempty"`
	Status    string `json:"status,omitempty"`
}

// Dispatch mobilizes an active General Agent owned by the caller's Sponsor
// from a Meta Room Context where the Sponsor is an active member.
//
// In DispatchModeDirect (default), Dispatch ensures the target specialist's
// Direct Room with the Sponsor and posts a Coordinator-attributed message
// mentioning the specialist so it wakes immediately in its own chat without
// spoofing the human Sponsor.
//
// In DispatchModeTask, Dispatch starts a delegated background Task under the
// specialist Agent's identity (reusing StartForAgentInTx) whose completion
// callbacks return to the calling Coordinator Meta.
func (s *Service) Dispatch(
	ctx context.Context,
	token string,
	input DispatchInput,
) (DispatchResult, error) {
	input.AgentID = strings.TrimSpace(input.AgentID)
	input.Content = strings.TrimSpace(input.Content)
	input.Mode = strings.TrimSpace(input.Mode)
	input.Name = strings.TrimSpace(input.Name)
	input.CrewScenarioID = strings.TrimSpace(input.CrewScenarioID)
	if input.Mode == "" {
		input.Mode = DispatchModeDirect
	}
	if !invocationPattern.MatchString(input.InvocationID) ||
		input.AgentID == "self" ||
		!actorIDPattern.MatchString(input.AgentID) ||
		(input.CrewScenarioID != "" && !actorIDPattern.MatchString(input.CrewScenarioID)) ||
		input.Content == "" || utf8.RuneCountInString(input.Content) > 20000 ||
		(input.Mode != DispatchModeDirect && input.Mode != DispatchModeTask) ||
		utf8.RuneCountInString(input.Name) > 120 {
		return DispatchResult{}, ErrInvalid
	}
	if s == nil || s.pool == nil || s.contexts == nil {
		return DispatchResult{}, ErrUnavailable
	}
	requestHash, err := hashDispatchRequest(input)
	if err != nil {
		return DispatchResult{}, err
	}
	preflight, err := s.contexts.Authorize(ctx, token, dispatchAgentTool)
	if err != nil {
		return DispatchResult{}, err
	}
	if preflight.Target.Kind != "room" || preflight.RoomID == "" || preflight.ParticipantTaskID != "" {
		return DispatchResult{}, ErrForbidden
	}
	if input.AgentID == preflight.AgentActorID {
		return DispatchResult{}, fmt.Errorf("%w: dispatch requires targeting another specialist Agent", ErrInvalid)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return DispatchResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	// Acquire per-Agent locks in sorted deterministic actor_id order before
	// any row lock or Direct Room / Work Room mutation to prevent AB-BA deadlocks.
	if err := tenantmembership.LockAgents(ctx, queries, preflight.AgentActorID, input.AgentID); err != nil {
		return DispatchResult{}, err
	}
	if input.Mode == DispatchModeTask {
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "task-delegation|"+input.AgentID); err != nil {
			return DispatchResult{}, err
		}
	}
	authorization, err := s.contexts.AuthorizeInTx(ctx, tx, token, dispatchAgentTool)
	if err != nil {
		return DispatchResult{}, err
	}
	if authorization.Target.Kind != "room" || authorization.RoomID == "" || authorization.ParticipantTaskID != "" ||
		authorization.AgentActorID != preflight.AgentActorID {
		return DispatchResult{}, ErrForbidden
	}
	taint, err := resolveExternalTaintInTx(ctx, queries, authorization, "")
	if err != nil {
		return DispatchResult{}, err
	}
	if taint.Tainted {
		return DispatchResult{}, fmt.Errorf("%w: cross-Agent dispatch is forbidden in an external non-Owner context", ErrForbidden)
	}
	receipt, replay, err := agentauth.LookupReceipt(ctx, tx, authorization.Principal, dispatchAgentTool, input.InvocationID, requestHash)
	if errors.Is(err, agentauth.ErrReceiptConflict) {
		return DispatchResult{}, ErrIdempotencyConflict
	}
	if err != nil {
		return DispatchResult{}, err
	}
	if replay {
		var stored persistedDispatch
		if err := json.Unmarshal(receipt.Body, &stored); err != nil || stored.Mode == "" || stored.AgentID == "" {
			return DispatchResult{}, ErrUnavailable
		}
		if err := tx.Commit(ctx); err != nil {
			return DispatchResult{}, err
		}
		return DispatchResult{
			Mode:      stored.Mode,
			AgentID:   stored.AgentID,
			RoomID:    stored.RoomID,
			MessageID: stored.MessageID,
			TaskID:    stored.TaskID,
			Status:    stored.Status,
			Replay:    true,
		}, nil
	}

	var scenarioPlan *crew.ScenarioExecutionPlan
	crewBriefPrefix := ""
	if scenarioID := input.CrewScenarioID; scenarioID != "" {
		plan, pErr := resolveCrewPlan(ctx, queries, authorization, scenarioID)
		if pErr != nil {
			return DispatchResult{}, pErr
		}
		if !scenarioContainsActor(plan, input.AgentID) {
			return DispatchResult{}, fmt.Errorf("%w: target agent is not part of the active crew scenario", ErrInvalid)
		}
		scenarioPlan = &plan
		crewBriefPrefix = crew.RenderScenarioBriefPrefix(plan)
	}

	var result DispatchResult
	var resourceID string
	switch input.Mode {
	case DispatchModeTask:
		taskName := input.Name
		if taskName == "" {
			taskName = deriveDispatchTaskTitle(input.Content)
		}
		taskID, _, startErr := startForAgentWithOptionsInTx(ctx, tx, authorization, input.AgentID, taskName, input.Content,
			"agent_dispatch:"+operationKey(authorization, input.InvocationID), nil, taskexecution.TaskWorktreeSpec{}, "", crewBriefPrefix, s.effectiveMaxRunningTasks())
		if startErr != nil {
			return DispatchResult{}, startErr
		}
		result = DispatchResult{
			Mode:    DispatchModeTask,
			AgentID: input.AgentID,
			TaskID:  taskID,
			Status:  "running",
		}
		resourceID = taskID
	case DispatchModeDirect:
		roomID, messageID, directErr := dispatchDirectInTx(ctx, queries, authorization, input.AgentID, input.Content, crewBriefPrefix)
		if directErr != nil {
			return DispatchResult{}, directErr
		}
		result = DispatchResult{
			Mode:      DispatchModeDirect,
			AgentID:   input.AgentID,
			RoomID:    roomID,
			MessageID: messageID,
		}
		resourceID = messageID
	default:
		return DispatchResult{}, ErrInvalid
	}

	if scenarioPlan != nil {
		ownerActorID := authorization.SponsorActorID
		if authorization.UserArtifactOwnerActorID != "" {
			ownerActorID = authorization.UserArtifactOwnerActorID
		}
		if _, obsErr := crew.RecordObservationInTx(ctx, queries, authorization.TenantID, ownerActorID, *scenarioPlan, result.TaskID, result.RoomID, result.MessageID, result.AgentID); obsErr != nil {
			return DispatchResult{}, obsErr
		}
	}

	body, err := json.Marshal(persistedDispatch{
		Mode:      result.Mode,
		AgentID:   result.AgentID,
		RoomID:    result.RoomID,
		MessageID: result.MessageID,
		TaskID:    result.TaskID,
		Status:    result.Status,
	})
	if err != nil {
		return DispatchResult{}, err
	}
	if err := agentauth.SaveReceipt(ctx, tx, authorization.Principal, dispatchAgentTool, input.InvocationID, requestHash,
		agentauth.Receipt{ResourceID: resourceID, Body: body}); err != nil {
		return DispatchResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return DispatchResult{}, err
	}
	return result, nil
}

func dispatchDirectInTx(
	ctx context.Context,
	queries *store.Queries,
	authorization agentauth.Authorization,
	targetActorID, content, crewBriefPrefix string,
) (string, string, error) {
	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, authorization, targetActorID)
	if err != nil {
		return "", "", err
	}
	sponsor, err := queries.GetActor(ctx, store.GetActorParams{ID: authorization.SponsorActorID, TenantID: authorization.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (sponsor.Kind != "human" || !sponsor.AccountID.Valid)) {
		return "", "", ErrForbidden
	}
	if err != nil {
		return "", "", err
	}
	caller, err := queries.GetActor(ctx, store.GetActorParams{ID: authorization.AgentActorID, TenantID: authorization.TenantID})
	if err != nil {
		return "", "", err
	}
	// Ensure the target specialist's Direct Room with the Sponsor exists before
	// locking room rows so OpenOrCreateDirectRoom takes its advisory lock in
	// canonical order.
	direct, err := roomcreation.OpenOrCreateDirectRoom(ctx, queries, roomcreation.DirectSpec{
		TenantID: authorization.TenantID,
		Human:    sponsor,
		Agent:    resolved.actor,
		Name:     resolved.actor.DisplayName,
	})
	if errors.Is(err, roomcreation.ErrDirectRoomDeleting) {
		return "", "", ErrConflict
	}
	if errors.Is(err, roomcreation.ErrInvalid) || errors.Is(err, roomcreation.ErrAgentUnavailable) || errors.Is(err, roomcreation.ErrAgentSponsorRequired) {
		return "", "", ErrForbidden
	}
	if err != nil {
		return "", "", err
	}
	// Ensure the target specialist's Meta Context exists for its Direct Room so
	// the published mention wakes it immediately even if the Room already existed.
	if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, resolved.actor.ID); err != nil {
		return "", "", err
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, direct.Room.ID); errors.Is(err, pgx.ErrNoRows) {
		return "", "", ErrConflict
	} else if err != nil {
		return "", "", err
	}

	mention := messagecreation.MentionToken(resolved.actor.DisplayName)
	header := " [Dispatched by " + caller.DisplayName + "]\n"
	effectiveContent := content
	if crewBriefPrefix != "" {
		overhead := utf8.RuneCountInString(mention) + utf8.RuneCountInString(header)
		var briefErr error
		effectiveContent, briefErr = composeCrewBrief(crewBriefPrefix, content, maxCombinedCrewBriefRunes-overhead)
		if briefErr != nil {
			return "", "", briefErr
		}
	}
	normalized, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "reference", Content: mention, Target: resolved.actor.ID, TargetType: "agent"},
		{Type: "text", Content: header + effectiveContent},
	})
	if err != nil {
		return "", "", ErrInvalid
	}
	// Explicitly attribute the message to the calling Coordinator Agent —
	// never to the human Sponsor — so both Sponsor and specialist see the true
	// sender and the specialist wakes via the Agent mention.
	created, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID: authorization.TenantID,
		RoomID:   direct.Room.ID,
		Author:   caller,
		Content:  normalized,
	})
	if err != nil {
		return "", "", err
	}
	return direct.Room.ID, created.Message.ID, nil
}

func deriveDispatchTaskTitle(content string) string {
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		line = strings.TrimLeft(line, "#*-•> \t")
		line = strings.Join(strings.Fields(line), " ")
		if line == "" {
			continue
		}
		runes := []rune(line)
		if len(runes) > 120 {
			return strings.TrimSpace(string(runes[:117])) + "..."
		}
		return line
	}
	return "Dispatched task"
}

func hashDispatchRequest(input DispatchInput) ([]byte, error) {
	parts := []string{input.AgentID, input.Mode, input.Name, input.Content}
	if input.CrewScenarioID != "" {
		parts = append(parts, "\x00crew_scenario", input.CrewScenarioID)
	}
	encoded, err := json.Marshal(parts)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	return digest[:], nil
}

func resolveCrewPlan(
	ctx context.Context,
	queries *store.Queries,
	auth agentauth.Authorization,
	scenarioID string,
) (crew.ScenarioExecutionPlan, error) {
	ownerActorID := auth.SponsorActorID
	if auth.UserArtifactOwnerActorID != "" {
		ownerActorID = auth.UserArtifactOwnerActorID
	}
	return crew.ResolveScenarioPlanInTx(ctx, queries, auth.TenantID, ownerActorID, scenarioID)
}

func scenarioContainsActor(plan crew.ScenarioExecutionPlan, actorID string) bool {
	if plan.EntryActorID == actorID {
		return true
	}
	for _, r := range plan.Roles {
		if r.ActorId == actorID {
			return true
		}
	}
	return false
}

// composeCrewBrief prepends a scenario division brief to the full user task text without
// ever truncating user text. If the combined length cannot fit within maxTotalRunes, it
// fails closed with ErrInvalid so no truncated work item or message is created.
func composeCrewBrief(prefix, body string, maxTotalRunes int) (string, error) {
	prefix = strings.TrimSpace(prefix)
	if prefix == "" {
		return body, nil
	}
	combined := prefix + "\n\n" + body
	if utf8.RuneCountInString(combined) > maxTotalRunes {
		return "", fmt.Errorf("%w: crew scenario brief plus task text exceeds maximum length (%d runes)", ErrInvalid, maxTotalRunes)
	}
	return combined, nil
}
