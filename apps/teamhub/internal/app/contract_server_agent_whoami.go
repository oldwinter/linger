package app

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type agentWhoamiRegistration struct {
	Status           string
	Archived         bool
	ComputerID       string
	LocalRuntimeType string
	WorkspaceGrantID string
}

func (a *App) getAgentWhoamiCapabilities(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "whoami_capabilities")
	if !ok {
		return
	}

	kind := teamhubagentapi.AgentWhoamiActorKindGeneral
	if auth.AgentType == "anotherme" {
		kind = teamhubagentapi.AgentWhoamiActorKindAnotherme
	}
	actor := teamhubagentapi.AgentWhoamiActor{
		Kind:         kind,
		AgentId:      strings.TrimSpace(auth.AgentID),
		TenantId:     strings.TrimSpace(auth.TenantID),
		TaskContext:  auth.ParticipantTaskID != "",
		SponsorBound: strings.TrimSpace(auth.SponsorActorID) != "",
	}
	if roomID := strings.TrimSpace(auth.RoomID); roomID != "" {
		actor.RoomId = &roomID
	}

	summary := agentauth.EffectiveCapabilities(auth)
	mode := teamhubagentapi.AgentWhoamiPolicyModeDefault
	if summary.ReadOnlySweep {
		mode = teamhubagentapi.AgentWhoamiPolicyModeReadOnlySweep
	}
	allowedTiers := make([]teamhubagentapi.AgentWhoamiActionTier, 0, len(summary.AllowedTiers))
	for _, tier := range summary.AllowedTiers {
		candidate := teamhubagentapi.AgentWhoamiActionTier(tier)
		if candidate.Valid() {
			allowedTiers = append(allowedTiers, candidate)
		}
	}
	restrictedReasons := make([]teamhubagentapi.AgentWhoamiRestrictedReason, 0, len(summary.RestrictedReasons))
	for _, reason := range summary.RestrictedReasons {
		candidate := teamhubagentapi.AgentWhoamiRestrictedReason(reason)
		if candidate.Valid() {
			restrictedReasons = append(restrictedReasons, candidate)
		}
	}

	resp := teamhubagentapi.AgentWhoamiCapabilitiesResponse{
		Actor: actor,
		Policy: teamhubagentapi.AgentWhoamiPolicy{
			Mode:               mode,
			ReadOnlySweep:      summary.ReadOnlySweep,
			ExternalTaint:      summary.ExternalTaint,
			AllowedTiers:       allowedTiers,
			AllowedActionCount: summary.AllowedActionCount,
			RestrictedReasons:  restrictedReasons,
		},
		SandboxPassport: a.resolveAgentWhoamiSandboxPassport(c.Request.Context(), auth),
		OutputControls: teamhubagentapi.AgentWhoamiOutputControls{
			SupportedFlags: []teamhubagentapi.AgentWhoamiOutputControlFlag{
				teamhubagentapi.AgentWhoamiOutputControlFlagFields,
				teamhubagentapi.AgentWhoamiOutputControlFlagCompact,
				teamhubagentapi.AgentWhoamiOutputControlFlagMaxTokens,
			},
		},
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) resolveAgentWhoamiSandboxPassport(
	ctx context.Context,
	auth agentauth.Authorization,
) *teamhubagentapi.AgentWhoamiSandboxPassport {
	if auth.Principal == nil ||
		strings.TrimSpace(auth.TenantID) == "" ||
		strings.TrimSpace(auth.AgentActorID) == "" ||
		strings.TrimSpace(auth.SponsorActorID) == "" {
		return nil
	}
	reg, err := a.lookupAgentWhoamiRegistration(ctx, auth.TenantID, auth.AgentActorID)
	if err != nil {
		return nil
	}
	if reg.Status != "active" ||
		reg.Archived ||
		strings.TrimSpace(reg.ComputerID) == "" ||
		strings.TrimSpace(reg.LocalRuntimeType) == "" ||
		strings.TrimSpace(reg.WorkspaceGrantID) == "" {
		return nil
	}
	computer, err := a.resolveAgentOwnedComputer(ctx, auth, false)
	if err != nil {
		return nil
	}
	if computer.ComputerID != reg.ComputerID {
		return nil
	}
	if !agentregistry.IsLocalComputerOnlineFresh(computer.Status, computer.LastSeenAt, time.Now().UTC()) {
		return nil
	}
	projected := agentregistry.ProjectLocalSandboxPassportForRuntime(computer.RuntimeDiagnostics, reg.LocalRuntimeType)
	return mapWhoamiSandboxPassport(projected)
}

func (a *App) lookupAgentWhoamiRegistration(
	ctx context.Context,
	tenantID, agentActorID string,
) (agentWhoamiRegistration, error) {
	if a.agentWhoamiRegistrationLookup != nil {
		return a.agentWhoamiRegistrationLookup(ctx, tenantID, agentActorID)
	}
	if a.queries == nil {
		return agentWhoamiRegistration{}, ErrCliComputerUnavailable
	}
	row, err := a.queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
		ActorID:  agentActorID,
		TenantID: tenantID,
	})
	if err != nil {
		return agentWhoamiRegistration{}, err
	}
	return agentWhoamiRegistration{
		Status:           row.Status,
		Archived:         row.ArchivedAt.Valid,
		ComputerID:       strings.TrimSpace(row.ComputerID.String),
		LocalRuntimeType: strings.TrimSpace(row.LocalRuntimeType.String),
		WorkspaceGrantID: strings.TrimSpace(row.WorkspaceGrantID.String),
	}, nil
}

func mapWhoamiSandboxPassport(passport *httpapi.LocalSandboxPassport) *teamhubagentapi.AgentWhoamiSandboxPassport {
	if passport == nil {
		return nil
	}
	backend := teamhubagentapi.LocalSandboxPassportBackend(passport.Backend)
	if !backend.Valid() {
		return nil
	}
	networkMode := teamhubagentapi.LocalSandboxPassportNetworkMode(passport.NetworkMode)
	if !networkMode.Valid() {
		return nil
	}
	writable := make([]teamhubagentapi.LocalSandboxPassportSymbol, len(passport.WritableScopeLabels))
	copy(writable, passport.WritableScopeLabels)
	denied := make([]teamhubagentapi.LocalSandboxPassportSymbol, len(passport.DeniedCategories))
	copy(denied, passport.DeniedCategories)
	repos := make([]string, len(passport.GitGatewayRepos))
	copy(repos, passport.GitGatewayRepos)

	var degraded *teamhubagentapi.LocalSandboxPassportDegradedReason
	if passport.DegradedReason != nil {
		candidate := teamhubagentapi.LocalSandboxPassportDegradedReason(*passport.DegradedReason)
		if candidate.Valid() {
			degraded = &candidate
		}
	}
	return &teamhubagentapi.AgentWhoamiSandboxPassport{
		Backend:             backend,
		Enforced:            passport.Enforced,
		ReadOnlySweep:       passport.ReadOnlySweep,
		NetworkMode:         networkMode,
		WritableScopeLabels: writable,
		DeniedCategories:    denied,
		GitGatewayRepos:     repos,
		DegradedReason:      degraded,
	}
}
