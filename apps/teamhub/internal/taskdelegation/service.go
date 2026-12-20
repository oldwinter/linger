// Package taskdelegation lets a Room's Meta delegate Tasks to its own
// AlterEgo or to a Sponsor-owned specialist Agent without Human approval, and
// dispatch work directly to Sponsor-owned specialist Agents.
package taskdelegation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

const (
	createTaskTool                 = "create_task"
	maxSelectedSkills              = 10
	crewScenarioAutoTargetSentinel = "__crew_scenario_entry__"
	maxCombinedCrewBriefRunes      = 50000
	// DefaultMaxRunningTasks is the default cap on concurrent delegated Tasks
	// competing for one Computer per executing Agent.
	DefaultMaxRunningTasks = 30
	// MaxRunningTasks is kept as an alias for DefaultMaxRunningTasks for callers
	// and tests that reference the default constant directly.
	MaxRunningTasks = DefaultMaxRunningTasks
)

var (
	// ErrInvalid reports malformed Task delegation or dispatch input.
	ErrInvalid = errors.New("Task delegation input is invalid")
	// ErrForbidden reports an unauthorized Task delegation or dispatch attempt.
	ErrForbidden = errors.New("Task delegation is forbidden for this Context")
	// ErrLimitReached reports an executing Agent already at MaxRunningTasks.
	ErrLimitReached = errors.New("the Agent already has the maximum number of running Tasks")
	// ErrIdempotencyConflict reports a reused invocation with mismatched input.
	ErrIdempotencyConflict = errors.New("Task delegation invocation was reused with different input")
	// ErrUnavailable reports a missing or unusable dependency.
	ErrUnavailable = errors.New("Task delegation service is unavailable")

	invocationPattern = regexp.MustCompile(`^agent-invocation-sha256:[a-f0-9]{64}$`)
	actorIDPattern    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
)

// CreateInput holds parameters for delegating a Task (with optional Skill
// selection) to self or a Sponsor-owned specialist Agent.
type CreateInput struct {
	InvocationID   string
	Name           string
	Requirement    string
	AgentID        string
	Skills         []string
	Worktree       bool
	BaseBranch     string
	WikiContext    string
	CrewScenarioID string
}

// UnavailableSkillsError describes requested names outside the Agent's effective Skill set.
type UnavailableSkillsError struct {
	Unknown   []string
	Available []string
}

// Error describes the invalid selection.
func (e *UnavailableSkillsError) Error() string {
	return "requested Skills are outside the Agent's effective Skill set"
}

// CreateResult reports the created delegated Task and its executing Agent.
type CreateResult struct {
	TaskID           string
	AssigneeAgentID  string
	MountedWikiPages []string
	Replay           bool
}

type persistedCreate struct {
	TaskID           string   `json:"task_id"`
	AssigneeAgentID  string   `json:"assignee_agent_id,omitempty"`
	MountedWikiPages []string `json:"mounted_wiki_pages,omitempty"`
}

// Service manages delegated Tasks and cross-Agent specialist dispatch.
type Service struct {
	pool            *pgxpool.Pool
	contexts        *agentauth.Service
	maxRunningTasks atomic.Int64
}

// New constructs a taskdelegation Service using DefaultMaxRunningTasks.
func New(pool *pgxpool.Pool, contexts *agentauth.Service) *Service {
	svc := &Service{pool: pool, contexts: contexts}
	svc.maxRunningTasks.Store(DefaultMaxRunningTasks)
	return svc
}

// SetMaxRunningTasks configures the per-Agent cap on concurrent delegated Tasks.
// Non-positive values restore DefaultMaxRunningTasks.
func (s *Service) SetMaxRunningTasks(limit int) {
	if s == nil {
		return
	}
	s.maxRunningTasks.Store(effectiveMaxRunningTasks(int64(limit)))
}

// MaxRunningTasks returns the effective per-Agent cap on concurrent delegated Tasks.
func (s *Service) MaxRunningTasks() int {
	return int(s.effectiveMaxRunningTasks())
}

func (s *Service) effectiveMaxRunningTasks() int64 {
	if s == nil {
		return DefaultMaxRunningTasks
	}
	return effectiveMaxRunningTasks(s.maxRunningTasks.Load())
}

func effectiveMaxRunningTasks(limit int64) int64 {
	if limit <= 0 {
		return DefaultMaxRunningTasks
	}
	return limit
}

// Create starts a Task for the caller's own AlterEgo, or for an active
// General Agent owned by the same Sponsor when input.AgentID targets another
// Agent. The origin Room is the caller's Room Context; a Task Context cannot
// delegate.
func (s *Service) Create(
	ctx context.Context,
	token string,
	input CreateInput,
) (CreateResult, error) {
	input.Name = strings.TrimSpace(input.Name)
	input.Requirement = strings.TrimSpace(input.Requirement)
	input.AgentID = strings.TrimSpace(input.AgentID)
	input.CrewScenarioID = strings.TrimSpace(input.CrewScenarioID)
	if !invocationPattern.MatchString(input.InvocationID) || input.Name == "" || input.Requirement == "" ||
		utf8.RuneCountInString(input.Name) > 120 || utf8.RuneCountInString(input.Requirement) > 20000 {
		return CreateResult{}, ErrInvalid
	}
	if input.AgentID != "" && input.AgentID != "self" && !actorIDPattern.MatchString(input.AgentID) {
		return CreateResult{}, ErrInvalid
	}
	if input.CrewScenarioID != "" && !actorIDPattern.MatchString(input.CrewScenarioID) {
		return CreateResult{}, ErrInvalid
	}
	var err error
	if input.Skills, err = normalizeSkillNames(input.Skills); err != nil {
		return CreateResult{}, err
	}
	worktreeSpec, err := taskexecution.NormalizeWorktreeSpec(taskexecution.TaskWorktreeSpec{
		Enabled:    input.Worktree,
		BaseBranch: input.BaseBranch,
	})
	if err != nil {
		return CreateResult{}, ErrInvalid
	}
	wikiContext, err := NormalizeWikiContextSelector(input.WikiContext)
	if err != nil {
		return CreateResult{}, ErrInvalid
	}
	if s == nil || s.pool == nil || s.contexts == nil {
		return CreateResult{}, ErrUnavailable
	}
	preflight, err := s.contexts.Authorize(ctx, token, createTaskTool)
	if err != nil {
		return CreateResult{}, err
	}
	if preflight.Target.Kind != "room" || preflight.RoomID == "" || preflight.ParticipantTaskID != "" {
		return CreateResult{}, ErrForbidden
	}
	autoCrewEntry := input.CrewScenarioID != "" && (input.AgentID == "" || input.AgentID == "self")
	hashTargetActorID := resolveTargetAgentID(preflight.AgentActorID, input.AgentID)
	if autoCrewEntry {
		hashTargetActorID = crewScenarioAutoTargetSentinel
	}
	requestHash, err := hashCreateRequest(input.Name, input.Requirement, preflight.AgentActorID, hashTargetActorID, worktreeSpec, wikiContext, input.CrewScenarioID, input.Skills...)
	if err != nil {
		return CreateResult{}, err
	}
	assigneeActorID := resolveTargetAgentID(preflight.AgentActorID, input.AgentID)
	if autoCrewEntry {
		// Check for a previously committed receipt BEFORE resolving the mutable live
		// scenario entry so retries after an entry change, undo, or helper archive still replay.
		if replayResult, replayed, replayErr := s.lookupCreateReplay(ctx, token, preflight.AgentActorID, input.InvocationID, requestHash); replayErr != nil {
			return CreateResult{}, replayErr
		} else if replayed {
			return replayResult, nil
		}
		ownerActorID := preflight.SponsorActorID
		if preflight.UserArtifactOwnerActorID != "" {
			ownerActorID = preflight.UserArtifactOwnerActorID
		}
		readTx, rErr := s.pool.Begin(ctx)
		if rErr != nil {
			return CreateResult{}, rErr
		}
		prePlan, pErr := crew.ResolveScenarioPlanInTx(ctx, store.New(readTx), preflight.TenantID, ownerActorID, input.CrewScenarioID)
		_ = readTx.Rollback(ctx)
		if pErr != nil {
			return CreateResult{}, pErr
		}
		assigneeActorID = prePlan.EntryActorID
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CreateResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if len(input.Skills) > 0 {
		// Skill policy writers take this lock before Agent and Room locks.
		if err := queries.AcquireUnifiedSkillPolicySharedLock(ctx); err != nil {
			return CreateResult{}, err
		}
	}
	// Take per-Agent advisory locks in sorted deterministic actor_id order
	// before any row lock or room-mutation fence to prevent AB-BA deadlocks:
	// Work Room creation takes tenantmembership.LockAgents, and both Room and
	// Agent deletion acquire it before agent_registrations and room locks.
	if err := tenantmembership.LockAgents(ctx, queries, preflight.AgentActorID, assigneeActorID); err != nil {
		return CreateResult{}, err
	}
	// Count and insert under the executing Agent's lock so concurrent creates respect its cap.
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "task-delegation|"+assigneeActorID); err != nil {
		return CreateResult{}, err
	}
	authorization, err := s.contexts.AuthorizeInTx(ctx, tx, token, createTaskTool)
	if err != nil {
		return CreateResult{}, err
	}
	if authorization.Target.Kind != "room" || authorization.RoomID == "" || authorization.ParticipantTaskID != "" ||
		authorization.AgentActorID != preflight.AgentActorID {
		return CreateResult{}, ErrForbidden
	}
	receipt, replay, err := agentauth.LookupReceipt(ctx, tx, authorization.Principal, createTaskTool, input.InvocationID, requestHash)
	if errors.Is(err, agentauth.ErrReceiptConflict) {
		return CreateResult{}, ErrIdempotencyConflict
	}
	if err != nil {
		return CreateResult{}, err
	}
	if replay {
		var stored persistedCreate
		if err := json.Unmarshal(receipt.Body, &stored); err != nil || stored.TaskID == "" {
			return CreateResult{}, ErrUnavailable
		}
		storedAssignee := stored.AssigneeAgentID
		if storedAssignee == "" {
			storedAssignee = assigneeActorID
		}
		if err := tx.Commit(ctx); err != nil {
			return CreateResult{}, err
		}
		return CreateResult{
			TaskID:           stored.TaskID,
			AssigneeAgentID:  storedAssignee,
			MountedWikiPages: stored.MountedWikiPages,
			Replay:           true,
		}, nil
	}
	var scenarioPlan *crew.ScenarioExecutionPlan
	crewBriefPrefix := ""
	if scenarioID := input.CrewScenarioID; scenarioID != "" {
		plan, pErr := resolveCrewPlan(ctx, queries, authorization, scenarioID)
		if pErr != nil {
			return CreateResult{}, pErr
		}
		if autoCrewEntry {
			if plan.EntryActorID != assigneeActorID {
				return CreateResult{}, ErrConflict
			}
		} else if !scenarioContainsActor(plan, assigneeActorID) {
			return CreateResult{}, fmt.Errorf("%w: target agent is not part of the active crew scenario", ErrInvalid)
		}
		scenarioPlan = &plan
		crewBriefPrefix = crew.RenderScenarioBriefPrefix(plan)
	}
	taskID, mountedWikiPages, err := startForAgentWithOptionsInTx(ctx, tx, authorization, assigneeActorID, input.Name, input.Requirement,
		"task_delegation:"+operationKey(authorization, input.InvocationID), input.Skills, worktreeSpec, wikiContext, crewBriefPrefix, s.effectiveMaxRunningTasks())
	if err != nil {
		return CreateResult{}, err
	}
	if scenarioPlan != nil {
		ownerActorID := authorization.SponsorActorID
		if authorization.UserArtifactOwnerActorID != "" {
			ownerActorID = authorization.UserArtifactOwnerActorID
		}
		if _, obsErr := crew.RecordObservationInTx(ctx, queries, authorization.TenantID, ownerActorID, *scenarioPlan, taskID, "", "", assigneeActorID); obsErr != nil {
			return CreateResult{}, obsErr
		}
	}
	body, err := json.Marshal(persistedCreate{
		TaskID:           taskID,
		AssigneeAgentID:  assigneeActorID,
		MountedWikiPages: mountedWikiPages,
	})
	if err != nil {
		return CreateResult{}, err
	}
	if err := agentauth.SaveReceipt(ctx, tx, authorization.Principal, createTaskTool, input.InvocationID, requestHash,
		agentauth.Receipt{ResourceID: taskID, Body: body}); err != nil {
		return CreateResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return CreateResult{}, err
	}
	return CreateResult{
		TaskID:           taskID,
		AssigneeAgentID:  assigneeActorID,
		MountedWikiPages: mountedWikiPages,
	}, nil
}

func (s *Service) lookupCreateReplay(
	ctx context.Context,
	token, expectedAgentActorID, invocationID string,
	requestHash []byte,
) (CreateResult, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CreateResult{}, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	authorization, err := s.contexts.AuthorizeInTx(ctx, tx, token, createTaskTool)
	if err != nil {
		return CreateResult{}, false, err
	}
	if authorization.Target.Kind != "room" || authorization.RoomID == "" || authorization.ParticipantTaskID != "" ||
		authorization.AgentActorID != expectedAgentActorID {
		return CreateResult{}, false, ErrForbidden
	}
	receipt, replay, err := agentauth.LookupReceipt(ctx, tx, authorization.Principal, createTaskTool, invocationID, requestHash)
	if errors.Is(err, agentauth.ErrReceiptConflict) {
		return CreateResult{}, false, ErrIdempotencyConflict
	}
	if err != nil || !replay {
		return CreateResult{}, false, err
	}
	var stored persistedCreate
	if err := json.Unmarshal(receipt.Body, &stored); err != nil || stored.TaskID == "" {
		return CreateResult{}, false, ErrUnavailable
	}
	if err := tx.Commit(ctx); err != nil {
		return CreateResult{}, false, err
	}
	return CreateResult{
		TaskID:           stored.TaskID,
		AssigneeAgentID:  stored.AssigneeAgentID,
		MountedWikiPages: stored.MountedWikiPages,
		Replay:           true,
	}, true, nil
}

// StartInTx starts a Task for the authorized caller's own AlterEgo in the
// caller's transaction, from its Room Context, within DefaultMaxRunningTasks.
// sourceKey keeps the Task's origin unique; the caller owns idempotency.
func StartInTx(ctx context.Context, tx pgx.Tx, authorization agentauth.Authorization, name, requirement, sourceKey string) (string, error) {
	return StartWithLimitInTx(ctx, tx, authorization, name, requirement, sourceKey, DefaultMaxRunningTasks)
}

// StartWithLimitInTx starts a Task for the authorized caller's own AlterEgo in
// the caller's transaction, enforcing maxRunningTasks (or DefaultMaxRunningTasks
// when non-positive).
func StartWithLimitInTx(
	ctx context.Context,
	tx pgx.Tx,
	authorization agentauth.Authorization,
	name, requirement, sourceKey string,
	maxRunningTasks int64,
) (string, error) {
	taskID, _, err := startForAgentWithOptionsInTx(
		ctx, tx, authorization, authorization.AgentActorID, name, requirement, sourceKey,
		nil, taskexecution.TaskWorktreeSpec{}, "", "", effectiveMaxRunningTasks(maxRunningTasks),
	)
	return taskID, err
}

// StartForAgentInTx starts a Task executing under assigneeActorID in the
// caller's transaction, coordinated by authorization's Room Meta Context.
// Callers must hold tenantmembership.LockAgents(caller, assignee) before any
// row locks when delegating across Agents.
func StartForAgentInTx(
	ctx context.Context,
	tx pgx.Tx,
	authorization agentauth.Authorization,
	assigneeActorID, name, requirement, sourceKey string,
) (string, error) {
	taskID, _, err := startForAgentWithOptionsInTx(ctx, tx, authorization, assigneeActorID, name, requirement, sourceKey, nil, taskexecution.TaskWorktreeSpec{}, "", "", DefaultMaxRunningTasks)
	return taskID, err
}

func startForAgentWithOptionsInTx(
	ctx context.Context,
	tx pgx.Tx,
	authorization agentauth.Authorization,
	assigneeActorID, name, requirement, sourceKey string,
	skills []string,
	worktreeSpec taskexecution.TaskWorktreeSpec,
	wikiContext, crewBriefPrefix string,
	maxRunningTasks int64,
) (string, []string, error) {
	name, requirement = strings.TrimSpace(name), strings.TrimSpace(requirement)
	if name == "" || requirement == "" || utf8.RuneCountInString(name) > 120 || utf8.RuneCountInString(requirement) > 20000 {
		return "", nil, ErrInvalid
	}
	if authorization.Target.Kind != "room" || authorization.RoomID == "" || authorization.ParticipantTaskID != "" {
		return "", nil, ErrForbidden
	}
	assigneeActorID = resolveTargetAgentID(authorization.AgentActorID, assigneeActorID)
	if assigneeActorID != authorization.AgentActorID && !actorIDPattern.MatchString(assigneeActorID) {
		return "", nil, ErrInvalid
	}
	queries := store.New(tx)
	// Count and insert under the executing Agent's lock before locking the room
	// so concurrent creates follow canonical lock order and respect the cap.
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "task-delegation|"+assigneeActorID); err != nil {
		return "", nil, err
	}
	// When delegating to another Agent whose Sponsor Direct Room already exists,
	// prelock both Rooms in canonical ID order before LockActiveRoomForMutation
	// so the post-create work_item.changed event on the Direct Room cannot deadlock.
	if assigneeActorID != authorization.AgentActorID && authorization.SponsorActorID != "" {
		directRoomID, directErr := queries.GetCurrentDirectRoom(ctx, store.GetCurrentDirectRoomParams{
			TenantID:     authorization.TenantID,
			HumanActorID: authorization.SponsorActorID,
			AgentActorID: assigneeActorID,
		})
		if directErr != nil && !errors.Is(directErr, pgx.ErrNoRows) {
			return "", nil, directErr
		}
		if directErr == nil && directRoomID != "" && directRoomID != authorization.RoomID {
			if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
				TenantID: authorization.TenantID,
				RoomIds:  []string{authorization.RoomID, directRoomID},
			}); err != nil {
				return "", nil, err
			}
		}
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, authorization.RoomID); errors.Is(err, pgx.ErrNoRows) {
		return "", nil, ErrForbidden
	} else if err != nil {
		return "", nil, err
	}
	coordinator, err := queries.GetActor(ctx, store.GetActorParams{ID: authorization.AgentActorID, TenantID: authorization.TenantID})
	if err != nil {
		return "", nil, err
	}
	sponsor, err := queries.GetActor(ctx, store.GetActorParams{ID: authorization.SponsorActorID, TenantID: authorization.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && (sponsor.Kind != "human" || !sponsor.AccountID.Valid) {
		return "", nil, ErrForbidden
	}
	if err != nil {
		return "", nil, err
	}
	assignee := coordinator
	assigneeManagementID := authorization.AgentID
	assigneeAgentType := authorization.AgentType
	inheritedTaint, err := resolveExternalTaintInTx(ctx, queries, authorization, coordinator.DisplayName)
	if err != nil {
		return "", nil, err
	}
	if assigneeActorID != authorization.AgentActorID {
		if inheritedTaint.Tainted {
			return "", nil, fmt.Errorf("%w: cross-Agent delegation is forbidden in an external non-Owner context", ErrForbidden)
		}
		resolved, resolveErr := resolveSponsorSpecialistInTx(ctx, queries, authorization, assigneeActorID)
		if resolveErr != nil {
			return "", nil, resolveErr
		}
		assignee = resolved.actor
		assigneeManagementID = resolved.agentManagementID
		assigneeAgentType = "general"
	}
	var selectedSkills []taskexecution.TaskSkillSpec
	var thinkingEffort string
	if len(skills) > 0 {
		effective, _, skillErr := skill.ResolveEffectiveInTx(ctx, tx, skill.Identity{
			AgentID: assigneeManagementID, AgentActorID: assignee.ID,
			TenantID: authorization.TenantID, AgentType: assigneeAgentType,
		})
		if skillErr != nil {
			return "", nil, skillErr
		}
		selectedSkills, thinkingEffort, skillErr = selectTaskSkills(skills, effective)
		if skillErr != nil {
			return "", nil, skillErr
		}
	}
	running, err := queries.CountRunningDelegatedTasksForAgent(ctx, store.CountRunningDelegatedTasksForAgentParams{
		TenantID: authorization.TenantID, AgentActorID: assignee.ID,
	})
	if err != nil {
		return "", nil, err
	}
	if running >= effectiveMaxRunningTasks(maxRunningTasks) {
		return "", nil, ErrLimitReached
	}
	quiet, err := startedByProactiveWake(ctx, queries, authorization)
	if err != nil {
		return "", nil, err
	}
	effectiveRequirement := requirement
	var mountedWikiPages []string
	if wikiContext != "" {
		wikiOwnerActorID, allowWikiMount, wikiErr := resolvePersonalWikiMountAccessInTx(
			ctx, queries, authorization, sponsor.ID, inheritedTaint.Tainted,
		)
		if wikiErr != nil {
			return "", nil, wikiErr
		}
		if allowWikiMount {
			effectiveRequirement, mountedWikiPages, err = MountPersonalWikiContextInTx(
				ctx,
				queries,
				authorization.TenantID,
				wikiOwnerActorID,
				wikiContext,
				name,
				requirement,
				false,
			)
			if err != nil {
				return "", nil, err
			}
		}
	}
	if crewBriefPrefix != "" {
		effectiveRequirement, err = composeCrewBrief(crewBriefPrefix, effectiveRequirement, maxCombinedCrewBriefRunes)
		if err != nil {
			return "", nil, err
		}
	}
	created, err := typedcard.CreateDelegatedTaskInTx(ctx, tx, queries, typedcard.DelegatedTaskInput{
		TenantID:                authorization.TenantID,
		OriginRoomID:            authorization.RoomID,
		Agent:                   assignee,
		AgentManagementID:       assigneeManagementID,
		Coordinator:             coordinator,
		CoordinatorManagementID: authorization.AgentID,
		Sponsor:                 sponsor,
		Name:                    name,
		Requirement:             requirement,
		ExecutionRequirement:    effectiveRequirement,
		SelectedSkills:          selectedSkills,
		ThinkingEffort:          thinkingEffort,
		SourceKey:               sourceKey,
		Quiet:                   quiet,
	})
	if errors.Is(err, typedcard.ErrInvalid) {
		return "", nil, ErrInvalid
	}
	if err != nil {
		return "", nil, err
	}
	if worktreeSpec.Enabled {
		if wtErr := taskexecution.AttachWorktreeSpecInTx(ctx, queries, created.TaskID, authorization.TenantID, 1, worktreeSpec); wtErr != nil {
			if errors.Is(wtErr, taskexecution.ErrInvalid) {
				return "", nil, ErrInvalid
			}
			return "", nil, wtErr
		}
	}
	if inheritedTaint.Tainted {
		taintJSON, marshalErr := json.Marshal(inheritedTaint)
		if marshalErr != nil {
			return "", nil, marshalErr
		}
		if err := queries.SetWorkItemExternalTaint(ctx, store.SetWorkItemExternalTaintParams{
			ID:            created.TaskID,
			TenantID:      authorization.TenantID,
			ExternalTaint: taintJSON,
		}); err != nil {
			return "", nil, err
		}
	}
	return created.TaskID, mountedWikiPages, nil
}

func resolvePersonalWikiMountAccessInTx(
	ctx context.Context,
	queries *store.Queries,
	authorization agentauth.Authorization,
	sponsorActorID string,
	tainted bool,
) (string, bool, error) {
	if authorization.Principal == nil {
		return "", false, fmt.Errorf("%w: Personal Wiki context mounting requires a bound Human owner", ErrForbidden)
	}
	wikiOwnerActorID := strings.TrimSpace(authorization.UserArtifactOwnerActorID)
	if wikiOwnerActorID == "" || wikiOwnerActorID != strings.TrimSpace(sponsorActorID) {
		return "", false, fmt.Errorf("%w: Personal Wiki context mounting requires an Agent bound to its Sponsor's Personal Wiki", ErrForbidden)
	}
	if tainted {
		return "", false, nil
	}
	// Never mount Sponsor Personal Wiki excerpts from a shared multi-human Room
	// where other Humans participate and observe Task callbacks.
	humanMembers, err := queries.ListActiveHumanRoomMemberIDs(ctx, store.ListActiveHumanRoomMemberIDsParams{
		RoomID:   authorization.RoomID,
		TenantID: authorization.TenantID,
	})
	if err != nil {
		return "", false, err
	}
	for _, memberActorID := range humanMembers {
		if memberActorID != wikiOwnerActorID {
			return "", false, nil
		}
	}
	return wikiOwnerActorID, true, nil
}

func resolveExternalTaintInTx(
	ctx context.Context,
	queries *store.Queries,
	authorization agentauth.Authorization,
	fallbackAgentDisplayName string,
) (agentcredential.ExternalTaint, error) {
	if authorization.ExternalAttribution.ExternalNonOwner {
		agentName := strings.TrimSpace(authorization.ExternalAttribution.AgentDisplayName)
		if agentName == "" {
			agentName = strings.TrimSpace(fallbackAgentDisplayName)
		}
		return agentcredential.ExternalTaint{
			Tainted:            true,
			Provider:           strings.TrimSpace(authorization.ExternalAttribution.Provider),
			LinkID:             strings.TrimSpace(authorization.ExternalAttribution.LinkID),
			AskerDisplayName:   strings.TrimSpace(authorization.ExternalAttribution.AskerDisplayName),
			AgentDisplayName:   agentName,
			InheritedFromRunID: strings.TrimSpace(authorization.RunID),
		}, nil
	}
	if authorization.RoomID == "" && authorization.ParticipantTaskID == "" {
		return agentcredential.ExternalTaint{}, nil
	}
	row, err := queries.FindActiveNonOwnerExternalLinkForContext(ctx, store.FindActiveNonOwnerExternalLinkForContextParams{
		TenantID:     authorization.TenantID,
		AgentActorID: authorization.AgentActorID,
		TaskID:       authorization.ParticipantTaskID,
		RoomID:       authorization.RoomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return agentcredential.ExternalTaint{}, nil
	}
	if err != nil {
		return agentcredential.ExternalTaint{}, err
	}
	asker := strings.TrimSpace(row.TriggerDisplayName)
	if asker == "" {
		asker = row.TriggerExternalUserID
	}
	agentName := strings.TrimSpace(row.AgentDisplayName)
	if agentName == "" {
		agentName = strings.TrimSpace(fallbackAgentDisplayName)
	}
	return agentcredential.ExternalTaint{
		Tainted:             true,
		Provider:            row.Provider,
		LinkID:              row.ID,
		AskerExternalUserID: row.TriggerExternalUserID,
		AskerDisplayName:    asker,
		AgentDisplayName:    agentName,
		InheritedFromRunID:  strings.TrimSpace(authorization.RunID),
	}, nil
}

type resolvedSpecialist struct {
	actor             store.Actor
	agentManagementID string
}

// resolveSponsorSpecialistInTx enforces the strict cross-Agent Sponsor boundary:
//  1. Caller's Sponsor MUST be an active member of authorization.RoomID.
//  2. Target must be an active "general" Agent owned by the exact same Sponsor
//     (created_by_actor_id == authorization.SponsorActorID) in the same Tenant.
func resolveSponsorSpecialistInTx(
	ctx context.Context,
	queries *store.Queries,
	authorization agentauth.Authorization,
	targetActorID string,
) (resolvedSpecialist, error) {
	if authorization.SponsorActorID == "" {
		return resolvedSpecialist{}, fmt.Errorf("%w: calling Agent has no active Sponsor", ErrForbidden)
	}
	sponsorMember, err := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
		RoomID: authorization.RoomID, TenantID: authorization.TenantID, ActorID: authorization.SponsorActorID,
	})
	if err != nil {
		return resolvedSpecialist{}, err
	}
	if !sponsorMember {
		return resolvedSpecialist{}, fmt.Errorf("%w: your Sponsor must be an active member of this Room to mobilize another Agent", ErrForbidden)
	}
	reg, err := queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
		ActorID: targetActorID, TenantID: authorization.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return resolvedSpecialist{}, fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	if err != nil {
		return resolvedSpecialist{}, err
	}
	if reg.Status != "active" || reg.AgentType != "general" || reg.CreatedByActorID != authorization.SponsorActorID ||
		!reg.AgentManagementID.Valid || reg.AgentManagementID.String == "" {
		return resolvedSpecialist{}, fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: targetActorID, TenantID: authorization.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && actor.Kind != "agent") {
		return resolvedSpecialist{}, fmt.Errorf("%w: target Agent is unavailable", ErrForbidden)
	}
	if err != nil {
		return resolvedSpecialist{}, err
	}
	return resolvedSpecialist{
		actor:             actor,
		agentManagementID: reg.AgentManagementID.String,
	}, nil
}

func resolveTargetAgentID(callerActorID, requested string) string {
	requested = strings.TrimSpace(requested)
	if requested == "" || requested == "self" {
		return callerActorID
	}
	return requested
}

// startedByProactiveWake tells whether the Run creating the Task was started by
// a proactive wake (a review, plan, event or a Routine serving a Tracking Item)
// rather than by the Human, from the Run its request names. A plain Routine the
// Human set up is the Human's own request, so its Tasks stay ordinary.
func startedByProactiveWake(ctx context.Context, queries *store.Queries, authorization agentauth.Authorization) (bool, error) {
	run, err := messagecreation.ResolveRunClaim(ctx, queries, authorization.TenantID, authorization.AgentActorID, authorization.RoomID)
	if err != nil || !run.Valid {
		return false, err
	}
	source, err := queries.GetRunProactiveWakeSource(ctx, store.GetRunProactiveWakeSourceParams{RunID: run.String, RoomID: authorization.RoomID})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil && source != reminder.SourceScheduled, err
}

func hashCreateRequest(name, requirement, callerActorID, assigneeActorID string, worktreeSpec taskexecution.TaskWorktreeSpec, wikiContext, crewScenarioID string, skills ...string) ([]byte, error) {
	// Requests without cross-Agent assignment, Skills, worktree isolation, wiki context, or crew scenario keep the same receipt hash across upgrades.
	parts := []string{name, requirement}
	crossAgent := assigneeActorID != "" && assigneeActorID != callerActorID
	if crossAgent {
		parts = append(parts, assigneeActorID)
	}
	if len(skills) > 0 {
		if crossAgent {
			parts = append(parts, "\x00skills")
		}
		parts = append(parts, skills...)
	}
	if worktreeSpec.Enabled {
		parts = append(parts, "\x00worktree", worktreeSpec.BaseBranch)
	}
	if wikiContext != "" {
		parts = append(parts, "\x00wiki_context", wikiContext)
	}
	if crewScenarioID != "" {
		parts = append(parts, "\x00crew_scenario", crewScenarioID)
	}
	encoded, err := json.Marshal(parts)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	return digest[:], nil
}

func normalizeSkillNames(names []string) ([]string, error) {
	if len(names) > maxSelectedSkills {
		return nil, ErrInvalid
	}
	var normalized []string
	for _, name := range names {
		if utf8.RuneCountInString(name) > 64 {
			return nil, ErrInvalid
		}
		name = strings.TrimSpace(name)
		if name == "" {
			return nil, ErrInvalid
		}
		if !slices.Contains(normalized, name) {
			normalized = append(normalized, name)
		}
	}
	return normalized, nil
}

func selectTaskSkills(names []string, effective []skill.Item) ([]taskexecution.TaskSkillSpec, string, error) {
	byName := make(map[string]skill.Item, len(effective))
	available := make([]string, 0, len(effective))
	for _, item := range effective {
		byName[item.Name] = item
		available = append(available, item.Name)
	}
	selected := make([]taskexecution.TaskSkillSpec, 0, len(names))
	var unknown []string
	highest := ""
	for _, name := range names {
		item, exists := byName[name]
		if !exists {
			unknown = append(unknown, name)
			continue
		}
		selected = append(selected, taskexecution.TaskSkillSpec{
			SkillID: item.SkillID, Name: item.Name, Description: item.Description,
			ManifestVersion: item.ManifestVersion, ThinkingEffort: item.ThinkingEffort,
		})
		if skill.ThinkingEffortRank(item.ThinkingEffort) > skill.ThinkingEffortRank(highest) {
			highest = item.ThinkingEffort
		}
	}
	if len(unknown) > 0 {
		slices.Sort(available)
		return nil, "", &UnavailableSkillsError{Unknown: unknown, Available: available}
	}
	return selected, highest, nil
}

func operationKey(authorization agentauth.Authorization, invocationID string) string {
	key, _ := json.Marshal([]string{authorization.TenantID, authorization.AgentActorID, invocationID})
	digest := sha256.Sum256(key)
	return hex.EncodeToString(digest[:])
}
