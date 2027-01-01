package agentregistry

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// IsValidReasoningEffortToken reports whether value matches the canonical
// reasoning_effort grammar (^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$).
func IsValidReasoningEffortToken(value string) bool {
	return isValidReasoningEffortToken(value)
}

// MatchesModelSourceSwitchScope reports whether an Agent participates in a
// model-source switch constrained by onlyRuntimeType.
func MatchesModelSourceSwitchScope(onlyRuntimeType, runtimeType, runtimeModel string) bool {
	return matchesModelSourceSwitchScope(onlyRuntimeType, runtimeType, runtimeModel)
}

// MatchesComputerAgentScope reports whether an Agent matches the requested
// bulk-switch scope and optional explicit selected Agent IDs.
func MatchesComputerAgentScope(scope ComputerAgentScope, agentIDs []string, actorID, agentManagementID, agentType string, followsAnotherMe bool) bool {
	effectiveScope, targetSet := normalizeAgentTargetSet(scope, agentIDs)
	return matchesComputerAgentScope(effectiveScope, targetSet, actorID, agentManagementID, agentType, followsAnotherMe)
}

// matchesModelSourceSwitchScope reports whether an Agent should participate in
// a model-source switch. When onlyRuntimeType is "pi" (direct-Pi BYOK/local),
// legacy BYOK Agents still parked on claude/codex with a localmodels-byok
// sentinel model are also included so upgrading users can migrate them without
// disturbing native subscription Agents.
func matchesModelSourceSwitchScope(onlyRuntimeType, runtimeType, runtimeModel string) bool {
	if onlyRuntimeType == "" || runtimeType == onlyRuntimeType {
		return true
	}
	if onlyRuntimeType == "pi" {
		return isLegacyByokSentinelModel(runtimeModel)
	}
	return false
}

func isLegacyByokSentinelModel(model string) bool {
	trimmed := strings.TrimSpace(model)
	return trimmed == "localmodels-byok" || strings.HasSuffix(trimmed, "/localmodels-byok")
}

// LegacyLocalAgentPiModel is the pre-direct-Pi sentinel model ID stored on
// Agents that route to whichever local library model is currently loaded.
const LegacyLocalAgentPiModel = "localmodels/localmodels-agent"

// LocalPiProviderPrefix is the provider prefix used by direct local library Pi
// model selectors.
const LocalPiProviderPrefix = "localmodels-lib-"

// NormalizeLocalPiModel strips the legacy localmodels-library/ prefix from a
// localmodels-lib-* Pi model selector so runtime_model comparisons stay
// consistent across display and active-run guards.
func NormalizeLocalPiModel(piModel string) string {
	trimmed := strings.TrimSpace(piModel)
	if rest, ok := strings.CutPrefix(trimmed, "localmodels-library/"); ok && strings.HasPrefix(rest, LocalPiProviderPrefix) {
		return rest
	}
	return trimmed
}

func matchesLocalModelTarget(runtimeType, runtimeModel, targetPiModel string, includeLegacySentinel bool) bool {
	if runtimeType != "pi" {
		return false
	}
	target := NormalizeLocalPiModel(targetPiModel)
	if target == "" {
		return false
	}
	normalized := NormalizeLocalPiModel(runtimeModel)
	if normalized == target {
		return true
	}
	return includeLegacySentinel && normalized == LegacyLocalAgentPiModel
}

// BusyAgentPolicy controls how SwitchComputerRuntime handles targeted Agents
// that hold running local work.
type BusyAgentPolicy string

const (
	// BusyAgentPolicyReject keeps legacy refusal semantics (409 AGENT_HAS_ACTIVE_RUNS).
	BusyAgentPolicyReject BusyAgentPolicy = ""
	// BusyAgentPolicyDefer switches idle Agents immediately and queues pending
	// target fields on busy Agents to apply atomically once their active work drains.
	BusyAgentPolicyDefer BusyAgentPolicy = "defer"
	// BusyAgentPolicySkip switches idle Agents only and leaves busy Agents untouched.
	BusyAgentPolicySkip BusyAgentPolicy = "skip"
	// BusyAgentPolicyTerminate cancels running work on targeted Agents and
	// switches them immediately.
	BusyAgentPolicyTerminate BusyAgentPolicy = "terminate"
)

// ComputerAgentScope selects which owner-placed Agents on a Computer participate
// in a bulk runtime switch.
type ComputerAgentScope string

const (
	// ComputerAgentScopeAll targets every matching Agent on the Computer.
	ComputerAgentScopeAll ComputerAgentScope = ""
	// ComputerAgentScopeFollowDefault targets Another Me and General Agents
	// configured with follows_another_me_runtime=true.
	ComputerAgentScopeFollowDefault ComputerAgentScope = "follow_default"
	// ComputerAgentScopeSelected targets only the Agents named in AgentIDs.
	ComputerAgentScopeSelected ComputerAgentScope = "selected"
)

// PendingRuntimeTarget is a deferred runtime, model, and optional thinking
// effort waiting for an Agent's active local work to finish.
type PendingRuntimeTarget struct {
	RuntimeType     string
	Model           string
	ReasoningEffort string
}

// AffectedComputerAgent names an Agent that was deferred or skipped during a
// bulk runtime switch.
type AffectedComputerAgent struct {
	ActorID       string
	AgentID       string
	Name          string
	PendingSwitch *PendingRuntimeTarget
}

// ComputerAgentModelStatus summarizes one active owner-placed Agent on a
// Computer for live batch-switch visibility.
type ComputerAgentModelStatus struct {
	ActorID                 string
	AgentID                 string
	Name                    string
	AgentType               string
	RuntimeType             string
	Model                   string
	ReasoningEffort         string
	ConfigurationRevision   int64
	FollowsAnotherMeRuntime bool
	Busy                    bool
	PendingSwitch           *PendingRuntimeTarget
}

// BusyComputerAgent is an Agent on a Computer with running work that a
// model-source switch would end.
type BusyComputerAgent struct {
	AgentID, Name string
}

// ComputerRuntimeSwitch moves active Agents the owner placed on one Computer
// to the Runtime and model the Computer serves after a model-source switch.
// When OnlyRuntimeType is non-empty (e.g. "pi" for BYOK and local model
// switches), only Agents already on that Runtime are inspected or updated;
// Agents on other Runtimes (Codex, Claude, Antigravity) stay untouched.
// BusyPolicy (or legacy TerminateWork) controls busy Agents, and Scope /
// AgentIDs optionally narrow which Agents participate.
type ComputerRuntimeSwitch struct {
	TenantID, OwnerActorID, ComputerID  string
	OnlyRuntimeType                     string
	RuntimeType, Model, ReasoningEffort string
	TerminateWork                       bool
	BusyPolicy                          BusyAgentPolicy
	Scope                               ComputerAgentScope
	AgentIDs                            []string
}

// ComputerRuntimeSwitchResult counts the Agents moved, lists the Runs that
// were ended for the switch, and names Agents deferred, skipped, or left busy.
type ComputerRuntimeSwitchResult struct {
	UpdatedAgents  int
	TerminatedRuns []agentruntimestate.TerminatedLocalRun
	BusyAgents     []BusyComputerAgent
	DeferredAgents []AffectedComputerAgent
	SkippedAgents  []AffectedComputerAgent
}

func (input ComputerRuntimeSwitch) effectiveBusyPolicy() BusyAgentPolicy {
	if input.BusyPolicy != "" {
		return input.BusyPolicy
	}
	if input.TerminateWork {
		return BusyAgentPolicyTerminate
	}
	return BusyAgentPolicyReject
}

func normalizeAgentTargetSet(scope ComputerAgentScope, agentIDs []string) (ComputerAgentScope, map[string]bool) {
	if len(agentIDs) > 0 && scope == "" {
		scope = ComputerAgentScopeSelected
	}
	if scope != ComputerAgentScopeSelected {
		return scope, nil
	}
	set := make(map[string]bool, len(agentIDs))
	for _, id := range agentIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			set[trimmed] = true
		}
	}
	return scope, set
}

func matchesComputerAgentScope(scope ComputerAgentScope, targets map[string]bool, actorID, agentManagementID, agentType string, followsAnotherMe bool) bool {
	switch scope {
	case ComputerAgentScopeFollowDefault:
		return agentType == "anotherme" || followsAnotherMe
	case ComputerAgentScopeSelected:
		return targets[actorID] || (agentManagementID != "" && targets[agentManagementID])
	default:
		return true
	}
}

// ListComputerAgentModelStatuses returns the owner's active Agents placed on
// computerID with live busy status and any pending deferred runtime switch.
func (s *Service) ListComputerAgentModelStatuses(ctx context.Context, tenantID, ownerActorID, computerID string) ([]ComputerAgentModelStatus, error) {
	rows, err := s.queries.ListComputerAgentModelStatuses(ctx, store.ListComputerAgentModelStatusesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		ComputerID:   computerID,
	})
	if err != nil {
		return nil, err
	}
	items := make([]ComputerAgentModelStatus, 0, len(rows))
	for _, row := range rows {
		item := ComputerAgentModelStatus{
			ActorID:                 row.ActorID,
			AgentID:                 row.AgentManagementID,
			Name:                    row.DisplayName,
			AgentType:               row.AgentType,
			RuntimeType:             row.LocalRuntimeType,
			Model:                   row.RuntimeModel,
			ReasoningEffort:         row.RuntimeReasoningEffort.String,
			ConfigurationRevision:   row.ConfigurationRevision,
			FollowsAnotherMeRuntime: row.FollowsAnotherMeRuntime,
			Busy:                    row.Busy,
		}
		if row.PendingRuntimeType.Valid && row.PendingRuntimeModel.Valid {
			item.PendingSwitch = &PendingRuntimeTarget{
				RuntimeType:     row.PendingRuntimeType.String,
				Model:           row.PendingRuntimeModel.String,
				ReasoningEffort: row.PendingRuntimeReasoningEffort.String,
			}
		}
		items = append(items, item)
	}
	return items, nil
}

// BusyComputerAgents lists the owner's Agents on a Computer that hold running
// work, so a switch can be refused before the Computer changes. When
// onlyRuntimeType is non-empty, only Agents on that Runtime are checked.
func (s *Service) BusyComputerAgents(ctx context.Context, tenantID, ownerActorID, computerID, onlyRuntimeType string) ([]BusyComputerAgent, error) {
	return s.BusyComputerAgentsInScope(ctx, tenantID, ownerActorID, computerID, onlyRuntimeType, ComputerAgentScopeAll, nil)
}

// BusyComputerAgentsInScope lists busy Agents matching both onlyRuntimeType and
// the requested scope / agentIDs filter.
func (s *Service) BusyComputerAgentsInScope(
	ctx context.Context,
	tenantID, ownerActorID, computerID, onlyRuntimeType string,
	scope ComputerAgentScope,
	agentIDs []string,
) ([]BusyComputerAgent, error) {
	effectiveScope, targetSet := normalizeAgentTargetSet(scope, agentIDs)
	placements, err := s.queries.ListAgentRunnerPlacementsOnComputer(ctx, computerID)
	if err != nil {
		return nil, err
	}
	var busy []BusyComputerAgent
	for _, placement := range placements {
		if placement.TenantID != tenantID ||
			EffectiveRegistrationOwner(placement.UserArtifactOwnerActorID, placement.RepresentedHumanActorID, placement.CreatedByActorID) != ownerActorID {
			continue
		}
		if !matchesModelSourceSwitchScope(onlyRuntimeType, placement.LocalRuntimeType, placement.RuntimeModel) {
			continue
		}
		if !matchesComputerAgentScope(effectiveScope, targetSet, placement.ActorID, placement.AgentManagementID, placement.AgentType, placement.FollowsAnotherMeRuntime) {
			continue
		}
		pending, err := s.queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: tenantID, AgentActorID: placement.ActorID})
		if err != nil {
			return nil, err
		}
		if !pending {
			continue
		}
		agent, err := busyComputerAgent(ctx, s.queries, tenantID, placement.ActorID, placement.AgentManagementID)
		if err != nil {
			return nil, err
		}
		busy = append(busy, agent)
	}
	return busy, nil
}

// BusyComputerModelAgents lists the owner's Pi Agents on computerID whose
// runtime model matches targetPiModel (and optionally the legacy
// localmodels/localmodels-agent sentinel) and that currently hold running work.
func (s *Service) BusyComputerModelAgents(ctx context.Context, tenantID, ownerActorID, computerID, targetPiModel string, includeLegacySentinel bool) ([]BusyComputerAgent, error) {
	if NormalizeLocalPiModel(targetPiModel) == "" {
		return nil, nil
	}
	placements, err := s.queries.ListAgentRunnerPlacementsOnComputer(ctx, computerID)
	if err != nil {
		return nil, err
	}
	var busy []BusyComputerAgent
	for _, placement := range placements {
		if placement.TenantID != tenantID ||
			EffectiveRegistrationOwner(placement.UserArtifactOwnerActorID, placement.RepresentedHumanActorID, placement.CreatedByActorID) != ownerActorID {
			continue
		}
		if !matchesLocalModelTarget(placement.LocalRuntimeType, placement.RuntimeModel, targetPiModel, includeLegacySentinel) {
			continue
		}
		pending, err := s.queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: tenantID, AgentActorID: placement.ActorID})
		if err != nil {
			return nil, err
		}
		if !pending {
			continue
		}
		agent, err := busyComputerAgent(ctx, s.queries, tenantID, placement.ActorID, placement.AgentManagementID)
		if err != nil {
			return nil, err
		}
		busy = append(busy, agent)
	}
	return busy, nil
}

// TerminateComputerModelWork stops active local work for the owner's Pi Agents
// on computerID targeting targetPiModel (and optionally the legacy sentinel),
// so an owner-confirmed immediate inference engine upgrade can proceed safely.
func (s *Service) TerminateComputerModelWork(ctx context.Context, tenantID, ownerActorID, computerID, targetPiModel string, includeLegacySentinel bool) ([]agentruntimestate.TerminatedLocalRun, error) {
	if NormalizeLocalPiModel(targetPiModel) == "" {
		return nil, nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	placements, err := queries.ListAgentRunnerPlacementsOnComputer(ctx, computerID)
	if err != nil {
		return nil, err
	}
	sortPlacementsForUpdateLocks(placements)
	var terminated []agentruntimestate.TerminatedLocalRun
	for _, placement := range placements {
		if placement.TenantID != tenantID ||
			EffectiveRegistrationOwner(placement.UserArtifactOwnerActorID, placement.RepresentedHumanActorID, placement.CreatedByActorID) != ownerActorID {
			continue
		}
		if !matchesLocalModelTarget(placement.LocalRuntimeType, placement.RuntimeModel, targetPiModel, includeLegacySentinel) {
			continue
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+placement.ActorID); err != nil {
			return nil, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+placement.ActorID); err != nil {
			return nil, err
		}
		row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: placement.ActorID, TenantID: tenantID})
		if err != nil {
			return nil, err
		}
		if row.Status != "active" || row.ComputerID.String != computerID {
			continue
		}
		if !matchesLocalModelTarget(row.LocalRuntimeType.String, row.RuntimeModel, targetPiModel, includeLegacySentinel) {
			continue
		}
		ended, err := agentruntimestate.TerminateLocalWorkForModelSourceSwitch(ctx, queries, tenantID, placement.ActorID)
		if err != nil {
			return nil, err
		}
		terminated = append(terminated, ended...)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return terminated, nil
}

// maxRuntimeModelSelectorLen matches agent_registrations.runtime_model and
// pending_runtime_model CHECK (length(...) <= 120).
const maxRuntimeModelSelectorLen = 120

// SwitchComputerRuntime applies a model-source switch to the targeted Agents on
// the Computer in one transaction: each keeps its Computer and workspace grant,
// and a new Runtime type starts a new Runtime Assignment. Busy Agents follow
// BusyPolicy: defer persists pending target columns to apply atomically once
// active work drains; skip leaves busy Agents untouched; terminate ends active
// Runs and switches immediately; legacy reject reports busy Agents for 409.
func (s *Service) SwitchComputerRuntime(ctx context.Context, input ComputerRuntimeSwitch) (ComputerRuntimeSwitchResult, error) {
	if input.TenantID == "" || input.OwnerActorID == "" || input.ComputerID == "" || input.RuntimeType == "" || input.Model == "" || len(input.Model) > maxRuntimeModelSelectorLen {
		return ComputerRuntimeSwitchResult{}, errors.New("invalid Computer Runtime switch")
	}
	policy := input.effectiveBusyPolicy()
	effectiveScope, targetSet := normalizeAgentTargetSet(input.Scope, input.AgentIDs)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ComputerRuntimeSwitchResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	// Lock Another Me first and then General Agents by actor_id so concurrent
	// switches and Another Me follower syncs acquire Agent locks in the same
	// order.
	placements, err := queries.ListAgentRunnerPlacementsOnComputer(ctx, input.ComputerID)
	if err != nil {
		return ComputerRuntimeSwitchResult{}, err
	}
	sortPlacementsForUpdateLocks(placements)
	var (
		result              ComputerRuntimeSwitchResult
		updated             []string
		directoryChanged    bool
		computerDiagnostics = lookupComputerDiagnosticsTx(ctx, queries, input.ComputerID)
	)
	ownerActor, ownerErr := queries.GetActor(ctx, store.GetActorParams{ID: input.OwnerActorID, TenantID: input.TenantID})
	hasOwnerActor := ownerErr == nil
	if ownerErr != nil && !errors.Is(ownerErr, pgx.ErrNoRows) {
		return ComputerRuntimeSwitchResult{}, ownerErr
	}
	noticeScope := "computer"
	if effectiveScope == ComputerAgentScopeSelected {
		noticeScope = "agent"
	}
	for _, placement := range placements {
		if placement.TenantID != input.TenantID ||
			EffectiveRegistrationOwner(placement.UserArtifactOwnerActorID, placement.RepresentedHumanActorID, placement.CreatedByActorID) != input.OwnerActorID {
			continue
		}
		if !matchesModelSourceSwitchScope(input.OnlyRuntimeType, placement.LocalRuntimeType, placement.RuntimeModel) {
			continue
		}
		if !matchesComputerAgentScope(effectiveScope, targetSet, placement.ActorID, placement.AgentManagementID, placement.AgentType, placement.FollowsAnotherMeRuntime) {
			continue
		}
		// The locks the Agent update takes, in its order.
		if err := queries.AcquireAdvisoryTransactionLock(ctx, input.TenantID+"|agent-update|"+placement.ActorID); err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+placement.ActorID); err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: placement.ActorID, TenantID: input.TenantID})
		if err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		if row.Status != "active" || row.ComputerID.String != input.ComputerID {
			continue
		}
		if !matchesModelSourceSwitchScope(input.OnlyRuntimeType, row.LocalRuntimeType.String, row.RuntimeModel) {
			continue
		}
		if !matchesComputerAgentScope(effectiveScope, targetSet, row.ActorID, row.AgentManagementID.String, row.AgentType, row.FollowsAnotherMeRuntime) {
			continue
		}
		if policy == BusyAgentPolicyTerminate {
			ended, err := agentruntimestate.TerminateLocalWorkForModelSourceSwitch(ctx, queries, input.TenantID, placement.ActorID)
			if err != nil {
				return ComputerRuntimeSwitchResult{}, err
			}
			result.TerminatedRuns = append(result.TerminatedRuns, ended...)
		}
		pendingWork, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: input.TenantID, AgentActorID: placement.ActorID})
		if err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		alreadyMatches := row.LocalRuntimeType.String == input.RuntimeType &&
			row.RuntimeModel == input.Model &&
			row.RuntimeReasoningEffort.String == input.ReasoningEffort
		if pendingWork {
			agent, err := busyComputerAgent(ctx, queries, input.TenantID, placement.ActorID, row.AgentManagementID.String)
			if err != nil {
				return ComputerRuntimeSwitchResult{}, err
			}
			switch policy {
			case BusyAgentPolicyDefer:
				if alreadyMatches {
					if row.PendingRuntimeType.Valid {
						if _, err := queries.ClearAgentPendingRuntimeSwitch(ctx, store.ClearAgentPendingRuntimeSwitchParams{
							ActorID: placement.ActorID, TenantID: input.TenantID,
						}); err != nil {
							return ComputerRuntimeSwitchResult{}, err
						}
						directoryChanged = true
					}
					continue
				}
				if _, err := queries.SetAgentPendingRuntimeSwitch(ctx, store.SetAgentPendingRuntimeSwitchParams{
					ActorID:                       placement.ActorID,
					TenantID:                      input.TenantID,
					PendingRuntimeType:            input.RuntimeType,
					PendingRuntimeModel:           input.Model,
					PendingRuntimeReasoningEffort: textValue(input.ReasoningEffort),
				}); err != nil {
					return ComputerRuntimeSwitchResult{}, err
				}
				directoryChanged = true
				result.DeferredAgents = append(result.DeferredAgents, AffectedComputerAgent{
					ActorID: placement.ActorID,
					AgentID: row.AgentManagementID.String,
					Name:    agent.Name,
					PendingSwitch: &PendingRuntimeTarget{
						RuntimeType:     input.RuntimeType,
						Model:           input.Model,
						ReasoningEffort: input.ReasoningEffort,
					},
				})
				continue
			case BusyAgentPolicySkip:
				if alreadyMatches {
					if row.PendingRuntimeType.Valid {
						if _, err := queries.ClearAgentPendingRuntimeSwitch(ctx, store.ClearAgentPendingRuntimeSwitchParams{
							ActorID: placement.ActorID, TenantID: input.TenantID,
						}); err != nil {
							return ComputerRuntimeSwitchResult{}, err
						}
						directoryChanged = true
					}
					continue
				}
				result.SkippedAgents = append(result.SkippedAgents, AffectedComputerAgent{
					ActorID: placement.ActorID,
					AgentID: row.AgentManagementID.String,
					Name:    agent.Name,
				})
				continue
			default:
				result.BusyAgents = append(result.BusyAgents, agent)
				continue
			}
		}
		if alreadyMatches {
			if row.PendingRuntimeType.Valid {
				if _, err := queries.ClearAgentPendingRuntimeSwitch(ctx, store.ClearAgentPendingRuntimeSwitchParams{
					ActorID: placement.ActorID, TenantID: input.TenantID,
				}); err != nil {
					return ComputerRuntimeSwitchResult{}, err
				}
				directoryChanged = true
			}
			// Re-applying the same BYOK runtime, model, and effort (for example
			// after fixing an API key or endpoint URL) clears stale Another Me
			// background failures without bumping ConfigurationRevision.
			if row.AgentType == "anotherme" {
				if err := clearAnotherMeBackgroundFailuresTx(ctx, queries, input.TenantID, placement.ActorID); err != nil {
					return ComputerRuntimeSwitchResult{}, err
				}
			}
			continue
		}
		changed, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
			ActorID: placement.ActorID, TenantID: input.TenantID,
			ExpectedRevision: row.ConfigurationRevision, NextRevision: row.ConfigurationRevision + 1,
			Description: row.Description, Instructions: row.Instructions,
			HelperPurpose: row.HelperPurpose, HelperRule: row.HelperRule,
			RuntimeModel: input.Model, RuntimeReasoningEffort: textValue(input.ReasoningEffort),
			ComputerID: input.ComputerID, LocalRuntimeType: input.RuntimeType, WorkspaceGrantID: row.WorkspaceGrantID.String,
			FollowsAnotherMeRuntime: row.FollowsAnotherMeRuntime,
		})
		if err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
		if changed != 1 {
			return ComputerRuntimeSwitchResult{}, ErrAgentConfigurationConflict
		}
		if hasOwnerActor {
			if err := postRuntimeSwitchedNoticeTx(ctx, queries, runtimeSwitchedNoticeParams{
				TenantID:     input.TenantID,
				Author:       ownerActor,
				AgentActorID: placement.ActorID,
				From: runtimeTargetSnapshot{
					RuntimeType:     row.LocalRuntimeType.String,
					Model:           row.RuntimeModel,
					ModelLabel:      resolveDiagnosticModelLabel(computerDiagnostics, row.LocalRuntimeType.String, row.RuntimeModel),
					ReasoningEffort: row.RuntimeReasoningEffort.String,
				},
				To: runtimeTargetSnapshot{
					RuntimeType:     input.RuntimeType,
					Model:           input.Model,
					ModelLabel:      resolveDiagnosticModelLabel(computerDiagnostics, input.RuntimeType, input.Model),
					ReasoningEffort: input.ReasoningEffort,
				},
				Scope: noticeScope,
			}); err != nil {
				return ComputerRuntimeSwitchResult{}, err
			}
		}
		if shouldClearAnotherMeBackgroundFailures(
			row.AgentType,
			anotherMeRuntimeTarget{
				computerID:       row.ComputerID.String,
				runtimeType:      row.LocalRuntimeType.String,
				workspaceGrantID: row.WorkspaceGrantID.String,
				model:            row.RuntimeModel,
				reasoningEffort:  row.RuntimeReasoningEffort.String,
			},
			anotherMeRuntimeTarget{
				computerID:       input.ComputerID,
				runtimeType:      input.RuntimeType,
				workspaceGrantID: row.WorkspaceGrantID.String,
				model:            input.Model,
				reasoningEffort:  input.ReasoningEffort,
			},
		) {
			if err := clearAnotherMeBackgroundFailuresTx(ctx, queries, input.TenantID, placement.ActorID); err != nil {
				return ComputerRuntimeSwitchResult{}, err
			}
		}
		updated = append(updated, row.AgentManagementID.String)
		directoryChanged = true
	}
	if directoryChanged {
		if err := createTenantAgentDirectoryDeliveries(ctx, queries, input.TenantID); err != nil {
			return ComputerRuntimeSwitchResult{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return ComputerRuntimeSwitchResult{}, err
	}
	s.NotifyAgentRegistrationsChanged(ctx, updated)
	result.UpdatedAgents = len(updated)
	return result, nil
}

// ApplyPendingRuntimeSwitchIfIdle atomically consumes an Agent's persisted
// deferred runtime switch once all running Runs and active steers for that
// Agent have drained. It takes registration locks in the same canonical order
// as ExecuteTenantAgentUpdate and SwitchComputerRuntime, returning nil when no
// switch is pending or work is still active.
func (s *Service) ApplyPendingRuntimeSwitchIfIdle(ctx context.Context, tenantID, agentActorID string) error {
	if s == nil || s.pool == nil || tenantID == "" || agentActorID == "" {
		return nil
	}
	hasPending, err := s.queries.HasPendingAgentRuntimeSwitch(ctx, store.HasPendingAgentRuntimeSwitchParams{
		TenantID: tenantID,
		ActorID:  agentActorID,
	})
	if err != nil || !hasPending {
		return err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+agentActorID); err != nil {
		return err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+agentActorID); err != nil {
		return err
	}
	row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{
		ActorID: agentActorID, TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.Status != "active" || !row.PendingRuntimeType.Valid || !row.PendingRuntimeModel.Valid ||
		!row.ComputerID.Valid || !row.WorkspaceGrantID.Valid {
		return nil
	}
	pendingWork, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{
		TenantID: tenantID, AgentActorID: agentActorID,
	})
	if err != nil || pendingWork {
		return err
	}

	targetRuntime := row.PendingRuntimeType.String
	targetModel := row.PendingRuntimeModel.String
	targetEffort := row.PendingRuntimeReasoningEffort.String
	alreadyMatches := row.LocalRuntimeType.String == targetRuntime &&
		row.RuntimeModel == targetModel &&
		row.RuntimeReasoningEffort.String == targetEffort

	var notifyAgentIDs []string
	if alreadyMatches {
		if _, err := queries.ClearAgentPendingRuntimeSwitch(ctx, store.ClearAgentPendingRuntimeSwitchParams{
			ActorID: agentActorID, TenantID: tenantID,
		}); err != nil {
			return err
		}
	} else {
		changed, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
			ActorID:                 agentActorID,
			TenantID:                tenantID,
			ExpectedRevision:        row.ConfigurationRevision,
			NextRevision:            row.ConfigurationRevision + 1,
			Description:             row.Description,
			Instructions:            row.Instructions,
			HelperPurpose:           row.HelperPurpose,
			HelperRule:              row.HelperRule,
			RuntimeModel:            targetModel,
			RuntimeReasoningEffort:  textValue(targetEffort),
			ComputerID:              row.ComputerID.String,
			LocalRuntimeType:        targetRuntime,
			WorkspaceGrantID:        row.WorkspaceGrantID.String,
			FollowsAnotherMeRuntime: row.FollowsAnotherMeRuntime,
		})
		if err != nil {
			return err
		}
		if changed != 1 {
			return ErrAgentConfigurationConflict
		}
		effectiveOwnerID := EffectiveRegistrationOwner(row.UserArtifactOwnerActorID, row.RepresentedHumanActorID, row.CreatedByActorID)
		if sponsorActor, err := queries.GetActor(ctx, store.GetActorParams{ID: effectiveOwnerID, TenantID: tenantID}); err == nil {
			diag := lookupComputerDiagnosticsTx(ctx, queries, row.ComputerID.String)
			if err := postRuntimeSwitchedNoticeTx(ctx, queries, runtimeSwitchedNoticeParams{
				TenantID:     tenantID,
				Author:       sponsorActor,
				AgentActorID: agentActorID,
				From: runtimeTargetSnapshot{
					RuntimeType:     row.LocalRuntimeType.String,
					Model:           row.RuntimeModel,
					ModelLabel:      resolveDiagnosticModelLabel(diag, row.LocalRuntimeType.String, row.RuntimeModel),
					ReasoningEffort: row.RuntimeReasoningEffort.String,
				},
				To: runtimeTargetSnapshot{
					RuntimeType:     targetRuntime,
					Model:           targetModel,
					ModelLabel:      resolveDiagnosticModelLabel(diag, targetRuntime, targetModel),
					ReasoningEffort: targetEffort,
				},
				Scope: "deferred",
			}); err != nil {
				return err
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if shouldClearAnotherMeBackgroundFailures(
			row.AgentType,
			anotherMeRuntimeTarget{
				computerID:       row.ComputerID.String,
				runtimeType:      row.LocalRuntimeType.String,
				workspaceGrantID: row.WorkspaceGrantID.String,
				model:            row.RuntimeModel,
				reasoningEffort:  row.RuntimeReasoningEffort.String,
			},
			anotherMeRuntimeTarget{
				computerID:       row.ComputerID.String,
				runtimeType:      targetRuntime,
				workspaceGrantID: row.WorkspaceGrantID.String,
				model:            targetModel,
				reasoningEffort:  targetEffort,
			},
		) {
			if err := clearAnotherMeBackgroundFailuresTx(ctx, queries, tenantID, agentActorID); err != nil {
				return err
			}
		}
		if row.AgentManagementID.String != "" {
			notifyAgentIDs = append(notifyAgentIDs, row.AgentManagementID.String)
		}
	}

	if row.AgentType == "anotherme" {
		effectiveOwnerID := EffectiveRegistrationOwner(row.UserArtifactOwnerActorID, row.RepresentedHumanActorID, row.CreatedByActorID)
		syncedFollowers, err := syncAnotherMeDeferredFollowersTx(
			ctx,
			queries,
			tenantID,
			effectiveOwnerID,
			row.ComputerID.String,
			row.WorkspaceGrantID.String,
			targetRuntime,
			targetModel,
			targetEffort,
		)
		if err != nil {
			return err
		}
		notifyAgentIDs = append(notifyAgentIDs, syncedFollowers...)
	}

	if err := createTenantAgentDirectoryDeliveries(ctx, queries, tenantID); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	if len(notifyAgentIDs) > 0 {
		s.NotifyAgentRegistrationsChanged(ctx, notifyAgentIDs)
	}
	return nil
}

// syncAnotherMeDeferredFollowersTx keeps General Agents configured with
// follows_another_me_runtime=true aligned when Another Me's deferred runtime
// switch takes effect. Idle followers switch immediately; busy followers have
// their pending_runtime_* updated (or cleared if already matching) so they
// converge atomically as soon as their active runs settle. Locks are acquired
// in actor_id order strictly after Another Me to match SwitchComputerRuntime
// and ExecuteTenantAgentUpdate.
func syncAnotherMeDeferredFollowersTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, computerID, workspaceGrantID, runtimeType, model, reasoningEffort string,
) ([]string, error) {
	followerIDs, err := queries.ListSponsorRuntimeFollowerActorIDs(ctx, store.ListSponsorRuntimeFollowerActorIDsParams{
		TenantID:         tenantID,
		SponsorActorID:   sponsorActorID,
		ComputerID:       computerID,
		WorkspaceGrantID: workspaceGrantID,
	})
	if err != nil {
		return nil, err
	}
	effortText := textValue(reasoningEffort)
	var updated []string
	for _, followerID := range followerIDs {
		if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+followerID); err != nil {
			return nil, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+followerID); err != nil {
			return nil, err
		}
		follower, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{
			ActorID: followerID, TenantID: tenantID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if follower.Status != "active" || follower.AgentType != "general" ||
			EffectiveRegistrationOwner(follower.UserArtifactOwnerActorID, follower.RepresentedHumanActorID, follower.CreatedByActorID) != sponsorActorID || !follower.FollowsAnotherMeRuntime ||
			follower.ComputerID.String != computerID || follower.WorkspaceGrantID.String != workspaceGrantID {
			continue
		}
		matches := followerRuntimeMatches(follower, runtimeType, model, effortText)
		pendingWork, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{
			TenantID: tenantID, AgentActorID: followerID,
		})
		if err != nil {
			return nil, err
		}
		if pendingWork {
			if matches {
				if follower.PendingRuntimeType.Valid {
					if _, err := queries.ClearAgentPendingRuntimeSwitch(ctx, store.ClearAgentPendingRuntimeSwitchParams{
						ActorID: followerID, TenantID: tenantID,
					}); err != nil {
						return nil, err
					}
				}
				continue
			}
			pendingAlreadyMatches := follower.PendingRuntimeType.Valid &&
				follower.PendingRuntimeType.String == runtimeType &&
				follower.PendingRuntimeModel.String == model &&
				follower.PendingRuntimeReasoningEffort.String == reasoningEffort
			if !pendingAlreadyMatches {
				if _, err := queries.SetAgentPendingRuntimeSwitch(ctx, store.SetAgentPendingRuntimeSwitchParams{
					ActorID:                       followerID,
					TenantID:                      tenantID,
					PendingRuntimeType:            runtimeType,
					PendingRuntimeModel:           model,
					PendingRuntimeReasoningEffort: effortText,
				}); err != nil {
					return nil, err
				}
			}
			continue
		}
		if matches {
			if follower.PendingRuntimeType.Valid {
				if _, err := queries.ClearAgentPendingRuntimeSwitch(ctx, store.ClearAgentPendingRuntimeSwitchParams{
					ActorID: followerID, TenantID: tenantID,
				}); err != nil {
					return nil, err
				}
			}
			continue
		}
		changed, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
			ActorID:                 followerID,
			TenantID:                tenantID,
			ExpectedRevision:        follower.ConfigurationRevision,
			NextRevision:            follower.ConfigurationRevision + 1,
			Description:             follower.Description,
			Instructions:            follower.Instructions,
			HelperPurpose:           follower.HelperPurpose,
			HelperRule:              follower.HelperRule,
			RuntimeModel:            model,
			RuntimeReasoningEffort:  effortText,
			ComputerID:              computerID,
			LocalRuntimeType:        runtimeType,
			WorkspaceGrantID:        workspaceGrantID,
			FollowsAnotherMeRuntime: true,
		})
		if err != nil {
			return nil, err
		}
		if changed != 1 {
			return nil, ErrAgentConfigurationConflict
		}
		if sponsorActor, err := queries.GetActor(ctx, store.GetActorParams{ID: sponsorActorID, TenantID: tenantID}); err == nil {
			diag := lookupComputerDiagnosticsTx(ctx, queries, computerID)
			if err := postRuntimeSwitchedNoticeTx(ctx, queries, runtimeSwitchedNoticeParams{
				TenantID:     tenantID,
				Author:       sponsorActor,
				AgentActorID: followerID,
				From: runtimeTargetSnapshot{
					RuntimeType:     follower.LocalRuntimeType.String,
					Model:           follower.RuntimeModel,
					ModelLabel:      resolveDiagnosticModelLabel(diag, follower.LocalRuntimeType.String, follower.RuntimeModel),
					ReasoningEffort: follower.RuntimeReasoningEffort.String,
				},
				To: runtimeTargetSnapshot{
					RuntimeType:     runtimeType,
					Model:           model,
					ModelLabel:      resolveDiagnosticModelLabel(diag, runtimeType, model),
					ReasoningEffort: reasoningEffort,
				},
				Scope: "deferred",
			}); err != nil {
				return nil, err
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		if follower.AgentManagementID.String != "" {
			updated = append(updated, follower.AgentManagementID.String)
		}
	}
	return updated, nil
}

// ReconcilePendingRuntimeSwitches scans active Agents with a persisted pending
// runtime switch and applies any whose local work has drained (for example
// after a process restart or epoch reset).
func (s *Service) ReconcilePendingRuntimeSwitches(ctx context.Context) error {
	if s == nil || s.pool == nil {
		return nil
	}
	rows, err := s.queries.ListAgentsWithPendingRuntimeSwitch(ctx)
	if err != nil {
		return err
	}
	var firstErr error
	for _, row := range rows {
		if err := s.ApplyPendingRuntimeSwitchIfIdle(ctx, row.TenantID, row.ActorID); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func sortPlacementsForUpdateLocks(placements []store.ListAgentRunnerPlacementsOnComputerRow) {
	slices.SortFunc(placements, func(left, right store.ListAgentRunnerPlacementsOnComputerRow) int {
		leftRank, rightRank := 1, 1
		if left.AgentType == "anotherme" {
			leftRank = 0
		}
		if right.AgentType == "anotherme" {
			rightRank = 0
		}
		if leftRank != rightRank {
			return leftRank - rightRank
		}
		return strings.Compare(left.ActorID, right.ActorID)
	})
}

func busyComputerAgent(ctx context.Context, queries *store.Queries, tenantID, actorID, agentID string) (BusyComputerAgent, error) {
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: actorID, TenantID: tenantID})
	if err != nil {
		return BusyComputerAgent{}, err
	}
	return BusyComputerAgent{AgentID: agentID, Name: actor.DisplayName}, nil
}
