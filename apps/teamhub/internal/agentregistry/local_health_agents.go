package agentregistry

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ComputerHealthAgent captures an owner-placed Agent's runtime configuration,
// optimistic revision, and live busy state for local health checkup and tuning.
type ComputerHealthAgent struct {
	ActorID                string
	AgentID                string
	Name                   string
	RuntimeType            string
	RuntimeModel           string
	RuntimeReasoningEffort string
	ConfigurationRevision  int64
	Busy                   bool
	PendingSwitch          *PendingRuntimeTarget
}

// ListComputerAgentsForHealth lists active owner-placed Agents on computerID
// together with their current configuration_revision, busy state, and any
// pending deferred runtime switch.
func (s *Service) ListComputerAgentsForHealth(
	ctx context.Context,
	tenantID, ownerActorID, computerID string,
) ([]ComputerHealthAgent, error) {
	if s == nil || s.queries == nil || tenantID == "" || ownerActorID == "" || computerID == "" {
		return []ComputerHealthAgent{}, nil
	}
	statuses, err := s.ListComputerAgentModelStatuses(ctx, tenantID, ownerActorID, computerID)
	if err != nil {
		return nil, err
	}
	items := make([]ComputerHealthAgent, 0, len(statuses))
	for _, st := range statuses {
		var configRev int64
		if reg, regErr := s.queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
			ActorID:  st.ActorID,
			TenantID: tenantID,
		}); regErr == nil {
			configRev = reg.ConfigurationRevision
		} else if !errors.Is(regErr, pgx.ErrNoRows) {
			return nil, regErr
		}
		items = append(items, ComputerHealthAgent{
			ActorID:                st.ActorID,
			AgentID:                st.AgentID,
			Name:                   st.Name,
			RuntimeType:            st.RuntimeType,
			RuntimeModel:           st.Model,
			RuntimeReasoningEffort: st.ReasoningEffort,
			ConfigurationRevision:  configRev,
			Busy:                   st.Busy,
			PendingSwitch:          st.PendingSwitch,
		})
	}
	return items, nil
}

// UpdateComputerAgentRuntimeForHealth updates a single owner-placed Agent's
// runtime model and/or reasoning effort on computerID. When the Agent has
// running local work, BusyAgentPolicyDefer persists a pending_runtime_switch
// instead of failing with 409 AGENT_BUSY, returning deferred=true.
func (s *Service) UpdateComputerAgentRuntimeForHealth(
	ctx context.Context,
	tenantID, ownerActorID, computerID, agentID, runtimeType, model, reasoningEffort string,
) (bool, error) {
	if s == nil || s.pool == nil {
		return false, errors.New("agent registry is unavailable")
	}
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return false, errors.New("agent_id is required")
	}
	runtimeType = strings.TrimSpace(runtimeType)
	model = strings.TrimSpace(model)
	reasoningEffort = strings.TrimSpace(reasoningEffort)

	// Fill unchanged runtime fields from current agent state when only one knob
	// (such as reasoning effort) is being updated.
	if runtimeType == "" || model == "" {
		statuses, err := s.ListComputerAgentModelStatuses(ctx, tenantID, ownerActorID, computerID)
		if err != nil {
			return false, err
		}
		var found bool
		for _, st := range statuses {
			if st.AgentID == agentID || st.ActorID == agentID {
				if runtimeType == "" {
					runtimeType = st.RuntimeType
				}
				if model == "" {
					model = st.Model
				}
				found = true
				break
			}
		}
		if !found {
			return false, pgx.ErrNoRows
		}
	}

	res, err := s.SwitchComputerRuntime(ctx, ComputerRuntimeSwitch{
		TenantID:        tenantID,
		OwnerActorID:    ownerActorID,
		ComputerID:      computerID,
		RuntimeType:     runtimeType,
		Model:           model,
		ReasoningEffort: reasoningEffort,
		BusyPolicy:      BusyAgentPolicyDefer,
		Scope:           ComputerAgentScopeSelected,
		AgentIDs:        []string{agentID},
	})
	if err != nil {
		return false, err
	}
	return len(res.DeferredAgents) > 0, nil
}
