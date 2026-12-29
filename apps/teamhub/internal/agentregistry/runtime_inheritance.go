package agentregistry

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrInvalidRuntimeOverride reports explicit runtime, model, reasoning_effort,
// or placement fields that violate contract validation rules.
var ErrInvalidRuntimeOverride = errors.New("Agent runtime override is invalid")

// RuntimeInheritanceSource explains which tier of the creation priority chain
// supplied the effective runtime configuration.
type RuntimeInheritanceSource string

// RuntimeInheritanceSource values identify the priority tier that supplied
// the resolved runtime configuration during General Agent creation.
const (
	RuntimeInheritanceSourceExplicit        RuntimeInheritanceSource = "explicit"
	RuntimeInheritanceSourceInitiatingAgent RuntimeInheritanceSource = "initiating_agent"
	RuntimeInheritanceSourceAnotherMe       RuntimeInheritanceSource = "another_me"
	RuntimeInheritanceSourceComputerDefault RuntimeInheritanceSource = "computer_default"
)

// RuntimeOverride carries optional explicit runtime fields provided by an API,
// CLI, UI, or package-import caller. Empty fields defer to inheritance.
type RuntimeOverride struct {
	ComputerID       string
	WorkspaceGrantID string
	RuntimeType      string
	Model            string
	ReasoningEffort  *string
}

// InheritedRuntimeResult is the resolved local runtime configuration together
// with whether the new General Agent should follow its Sponsor's Another Me.
type InheritedRuntimeResult struct {
	Runtime                 httpapi.AgentRuntimeConfig
	FollowsAnotherMeRuntime bool
	Source                  RuntimeInheritanceSource
}

// Empty reports whether the caller supplied no explicit runtime fields.
func (o RuntimeOverride) Empty() bool {
	return strings.TrimSpace(o.ComputerID) == "" &&
		strings.TrimSpace(o.WorkspaceGrantID) == "" &&
		strings.TrimSpace(o.RuntimeType) == "" &&
		strings.TrimSpace(o.Model) == "" &&
		o.ReasoningEffort == nil
}

// IsComplete reports whether the caller supplied a complete local placement
// and model so no base inheritance lookup is needed.
func (o RuntimeOverride) IsComplete() bool {
	return strings.TrimSpace(o.ComputerID) != "" &&
		strings.TrimSpace(o.WorkspaceGrantID) != "" &&
		strings.TrimSpace(o.RuntimeType) != "" &&
		strings.TrimSpace(o.Model) != ""
}

// Normalized returns a copy with trimmed string fields.
func (o RuntimeOverride) Normalized() RuntimeOverride {
	out := RuntimeOverride{
		ComputerID:       strings.TrimSpace(o.ComputerID),
		WorkspaceGrantID: strings.TrimSpace(o.WorkspaceGrantID),
		RuntimeType:      strings.TrimSpace(o.RuntimeType),
		Model:            strings.TrimSpace(o.Model),
	}
	if o.ReasoningEffort != nil {
		trimmed := strings.TrimSpace(*o.ReasoningEffort)
		out.ReasoningEffort = &trimmed
	}
	return out
}

// Validate checks syntax and bounds of any explicit fields provided in o.
func (o RuntimeOverride) Validate() error {
	n := o.Normalized()
	if n.ComputerID != "" && !localComputerIDPattern.MatchString(n.ComputerID) {
		return ErrInvalidRuntimeOverride
	}
	if n.WorkspaceGrantID != "" && !localComputerIDPattern.MatchString(n.WorkspaceGrantID) {
		return ErrInvalidRuntimeOverride
	}
	if n.RuntimeType != "" && !validLocalRuntimeType(httpapi.LocalRuntimeType(n.RuntimeType)) {
		return ErrInvalidRuntimeOverride
	}
	if n.Model != "" && len(n.Model) > 120 {
		return ErrInvalidRuntimeOverride
	}
	if n.ReasoningEffort != nil && !isValidReasoningEffortToken(*n.ReasoningEffort) {
		return ErrInvalidRuntimeOverride
	}
	return nil
}

// ValidateTenantAgentCreateRuntime validates an optional create-request runtime
// payload without requiring omitted fields.
func ValidateTenantAgentCreateRuntime(cfg *httpapi.AgentRuntimeCreateConfig) error {
	if cfg == nil {
		return nil
	}
	if cfg.Model != nil {
		trimmed := strings.TrimSpace(*cfg.Model)
		if trimmed == "" || len(trimmed) > 120 {
			return ErrInvalidRuntimeOverride
		}
	}
	if cfg.ReasoningEffort != nil {
		trimmed := strings.TrimSpace(*cfg.ReasoningEffort)
		if !isValidReasoningEffortToken(trimmed) {
			return ErrInvalidRuntimeOverride
		}
	}
	if cfg.Placement != nil {
		if cfg.Placement.Type != nil && *cfg.Placement.Type != httpapi.AgentRuntimeCreatePlacementType("local") {
			return ErrInvalidRuntimeOverride
		}
		if cfg.Placement.ComputerId != nil && !localComputerIDPattern.MatchString(strings.TrimSpace(*cfg.Placement.ComputerId)) {
			return ErrInvalidRuntimeOverride
		}
		if cfg.Placement.WorkspaceGrantId != nil && !localComputerIDPattern.MatchString(strings.TrimSpace(*cfg.Placement.WorkspaceGrantId)) {
			return ErrInvalidRuntimeOverride
		}
		if cfg.Placement.RuntimeType != nil && !validLocalRuntimeType(*cfg.Placement.RuntimeType) {
			return ErrInvalidRuntimeOverride
		}
	}
	return nil
}

// RuntimeOverrideFromCreateConfig extracts trimmed explicit override fields
// from an optional public create-request runtime payload.
func RuntimeOverrideFromCreateConfig(cfg *httpapi.AgentRuntimeCreateConfig) RuntimeOverride {
	if cfg == nil {
		return RuntimeOverride{}
	}
	var out RuntimeOverride
	if cfg.Model != nil {
		out.Model = strings.TrimSpace(*cfg.Model)
	}
	if cfg.ReasoningEffort != nil {
		trimmed := strings.TrimSpace(*cfg.ReasoningEffort)
		out.ReasoningEffort = &trimmed
	}
	if cfg.Placement != nil {
		if cfg.Placement.ComputerId != nil {
			out.ComputerID = strings.TrimSpace(*cfg.Placement.ComputerId)
		}
		if cfg.Placement.WorkspaceGrantId != nil {
			out.WorkspaceGrantID = strings.TrimSpace(*cfg.Placement.WorkspaceGrantId)
		}
		if cfg.Placement.RuntimeType != nil {
			out.RuntimeType = strings.TrimSpace(string(*cfg.Placement.RuntimeType))
		}
	}
	return out
}

// AgentRuntimeCreateConfig converts a complete AgentRuntimeConfig into the
// optional create-request wire representation.
func AgentRuntimeCreateConfig(cfg httpapi.AgentRuntimeConfig) *httpapi.AgentRuntimeCreateConfig {
	model := strings.TrimSpace(cfg.Model)
	out := &httpapi.AgentRuntimeCreateConfig{}
	if model != "" {
		out.Model = &model
	}
	if cfg.ReasoningEffort != nil && strings.TrimSpace(*cfg.ReasoningEffort) != "" {
		effort := strings.TrimSpace(*cfg.ReasoningEffort)
		out.ReasoningEffort = &effort
	}
	if cfg.Placement != nil {
		placementType := httpapi.AgentRuntimeCreatePlacementType(cfg.Placement.Type)
		placement := &httpapi.AgentRuntimeCreatePlacement{
			Type: &placementType,
		}
		if cfg.Placement.ComputerId != nil {
			cid := *cfg.Placement.ComputerId
			placement.ComputerId = &cid
		}
		if cfg.Placement.RuntimeType != nil {
			rt := *cfg.Placement.RuntimeType
			placement.RuntimeType = &rt
		}
		if cfg.Placement.WorkspaceGrantId != nil {
			gid := *cfg.Placement.WorkspaceGrantId
			placement.WorkspaceGrantId = &gid
		}
		out.Placement = placement
	}
	return out
}

// ResolveInheritedAgentRuntimeInTx resolves the effective runtime, model, and
// reasoning effort for a newly created General Agent following the strict
// priority chain:
//  1. Explicit caller overrides win over inherited defaults.
//  2. Agent-initiated creation (callerActorID != "") inherits from the
//     initiating Agent when it has an independent runtime configuration,
//     strictly scoped to the same Tenant and Sponsor.
//  3. Human creation (callerActorID == "") or an initiating Agent without an
//     independent override (follows_another_me_runtime=true or incomplete
//     placement) inherits from the Sponsor's active Another Me (Linger).
//  4. Only when neither the initiating Agent nor Another Me yields a usable
//     runtime does creation fall back to the Sponsor's owned Local Computer
//     default.
//
// No secrets or BYOK credentials are ever read or copied: only non-secret
// runtime type, model identifier, reasoning effort, and placement IDs are
// transferred.
func ResolveInheritedAgentRuntimeInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, callerActorID string,
	override RuntimeOverride,
) (InheritedRuntimeResult, error) {
	if err := override.Validate(); err != nil {
		return InheritedRuntimeResult{}, err
	}
	override = override.Normalized()

	// 1. Complete explicit placement + model wins unconditionally without
	// querying initiating Agent or Another Me.
	if override.IsComplete() {
		cfg := buildCompleteRuntimeConfig(
			override.ComputerID,
			override.WorkspaceGrantID,
			override.RuntimeType,
			override.Model,
			override.ReasoningEffort,
		)
		if !ValidAgentRuntimeConfig(cfg) {
			return InheritedRuntimeResult{}, ErrInvalidRuntimeOverride
		}
		return InheritedRuntimeResult{
			Runtime:                 cfg,
			FollowsAnotherMeRuntime: false,
			Source:                  RuntimeInheritanceSourceExplicit,
		}, nil
	}

	// 2 & 3. Resolve base runtime strictly within (tenantID, sponsorActorID).
	base, baseFollowsAnotherMe, baseSource, err := resolveBaseInheritedRuntimeInTx(
		ctx, queries, tenantID, sponsorActorID, strings.TrimSpace(callerActorID),
	)
	if err != nil {
		return InheritedRuntimeResult{}, err
	}

	if override.Empty() {
		return InheritedRuntimeResult{
			Runtime:                 base,
			FollowsAnotherMeRuntime: baseFollowsAnotherMe,
			Source:                  baseSource,
		}, nil
	}

	// Apply partial explicit overrides on top of the inherited base. Any
	// explicit customization detaches follows_another_me_runtime so later
	// Another Me switches do not overwrite the caller's explicit choice.
	merged, err := applyPartialRuntimeOverrideInTx(ctx, queries, tenantID, sponsorActorID, base, override)
	if err != nil {
		return InheritedRuntimeResult{}, err
	}
	return InheritedRuntimeResult{
		Runtime:                 merged,
		FollowsAnotherMeRuntime: false,
		Source:                  RuntimeInheritanceSourceExplicit,
	}, nil
}

// EffectiveRegistrationOwner resolves the canonical effective Human owner of an
// Agent registration: user_artifact_owner_actor_id, falling back to
// represented_human_actor_id and then created_by_actor_id.
func EffectiveRegistrationOwner(userArtifactOwner, representedHuman pgtype.Text, createdBy string) string {
	if userArtifactOwner.Valid && userArtifactOwner.String != "" {
		return userArtifactOwner.String
	}
	if representedHuman.Valid && representedHuman.String != "" {
		return representedHuman.String
	}
	return createdBy
}

func resolveBaseInheritedRuntimeInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, callerActorID string,
) (httpapi.AgentRuntimeConfig, bool, RuntimeInheritanceSource, error) {
	if callerActorID != "" {
		caller, err := queries.GetAgentRuntimeInheritanceSource(ctx, store.GetAgentRuntimeInheritanceSourceParams{
			ActorID:  callerActorID,
			TenantID: tenantID,
		})
		if err != nil {
			return httpapi.AgentRuntimeConfig{}, false, "", err
		}
		// Strictly enforce same-Tenant, same-effective-owner, active caller ownership.
		if caller.Status != "active" || caller.TenantID != tenantID ||
			EffectiveRegistrationOwner(caller.UserArtifactOwnerActorID, caller.RepresentedHumanActorID, caller.CreatedByActorID) != sponsorActorID {
			return httpapi.AgentRuntimeConfig{}, false, "", collaboration.ErrAgentSponsorRequired
		}

		switch {
		case caller.AgentType == "anotherme":
			if cfg, ok, err := effectiveRuntimeFromInheritanceRowInTx(ctx, queries, tenantID, sponsorActorID, caller); err != nil {
				return httpapi.AgentRuntimeConfig{}, false, "", err
			} else if ok {
				return cfg, true, RuntimeInheritanceSourceAnotherMe, nil
			}
		case caller.AgentType == "general" && !caller.FollowsAnotherMeRuntime:
			// Initiating Agent has its own independent runtime configuration.
			if cfg, ok, err := effectiveRuntimeFromInheritanceRowInTx(ctx, queries, tenantID, sponsorActorID, caller); err != nil {
				return httpapi.AgentRuntimeConfig{}, false, "", err
			} else if ok {
				return cfg, false, RuntimeInheritanceSourceInitiatingAgent, nil
			}
			// Fall back to Sponsor's Another Me if initiating Agent lacks a usable placement.
			if cfg, ok, err := sponsorAnotherMeRuntimeInTx(ctx, queries, tenantID, sponsorActorID); err != nil {
				return httpapi.AgentRuntimeConfig{}, false, "", err
			} else if ok {
				return cfg, true, RuntimeInheritanceSourceAnotherMe, nil
			}
		default:
			// Initiating Agent follows default/Another Me (no independent override):
			// prefer Sponsor's live Another Me first so even if the follower was
			// busy during a recent switch, the new Agent gets Linger's latest config.
			if cfg, ok, err := sponsorAnotherMeRuntimeInTx(ctx, queries, tenantID, sponsorActorID); err != nil {
				return httpapi.AgentRuntimeConfig{}, false, "", err
			} else if ok {
				return cfg, true, RuntimeInheritanceSourceAnotherMe, nil
			}
			if cfg, ok, err := effectiveRuntimeFromInheritanceRowInTx(ctx, queries, tenantID, sponsorActorID, caller); err != nil {
				return httpapi.AgentRuntimeConfig{}, false, "", err
			} else if ok {
				return cfg, true, RuntimeInheritanceSourceInitiatingAgent, nil
			}
		}
	} else {
		// Human direct creation: inherit Sponsor's active Another Me (Linger).
		if cfg, ok, err := sponsorAnotherMeRuntimeInTx(ctx, queries, tenantID, sponsorActorID); err != nil {
			return httpapi.AgentRuntimeConfig{}, false, "", err
		} else if ok {
			return cfg, true, RuntimeInheritanceSourceAnotherMe, nil
		}
	}

	// 4. Final fallback: Sponsor's owned Local Computer default.
	cfg, ok, err := computerDefaultRuntimeInTx(ctx, queries, tenantID, sponsorActorID)
	if err != nil {
		return httpapi.AgentRuntimeConfig{}, false, "", err
	}
	if !ok {
		return httpapi.AgentRuntimeConfig{}, false, "", ErrAgentPlacementTargetUnavailable
	}
	return cfg, false, RuntimeInheritanceSourceComputerDefault, nil
}

func sponsorAnotherMeRuntimeInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID string,
) (httpapi.AgentRuntimeConfig, bool, error) {
	row, err := queries.GetSponsorAnotherMeRuntimeSource(ctx, store.GetSponsorAnotherMeRuntimeSourceParams{
		TenantID:       tenantID,
		SponsorActorID: sponsorActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentRuntimeConfig{}, false, nil
	}
	if err != nil {
		return httpapi.AgentRuntimeConfig{}, false, err
	}
	return effectiveRuntimeFromInheritanceRowInTx(
		ctx,
		queries,
		tenantID,
		sponsorActorID,
		store.GetAgentRuntimeInheritanceSourceRow(row),
	)
}

// EffectiveRuntimeFromSourceRow extracts the effective runtime configuration
// from an active registration row, preferring any queued deferred runtime
// switch target (pending_runtime_*) so Agents created while the source Agent
// is mid-switch inherit the intended target immediately.
func EffectiveRuntimeFromSourceRow(row store.GetAgentRuntimeInheritanceSourceRow) (httpapi.AgentRuntimeConfig, bool) {
	if !row.ComputerID.Valid || !row.WorkspaceGrantID.Valid {
		return httpapi.AgentRuntimeConfig{}, false
	}
	computerID := strings.TrimSpace(row.ComputerID.String)
	grantID := strings.TrimSpace(row.WorkspaceGrantID.String)
	runtimeType := strings.TrimSpace(row.LocalRuntimeType.String)
	model := strings.TrimSpace(row.RuntimeModel)
	var effort *httpapi.AgentReasoningEffort
	if row.RuntimeReasoningEffort.Valid && strings.TrimSpace(row.RuntimeReasoningEffort.String) != "" {
		v := strings.TrimSpace(row.RuntimeReasoningEffort.String)
		effort = &v
	}
	if row.PendingRuntimeType.Valid && strings.TrimSpace(row.PendingRuntimeType.String) != "" &&
		row.PendingRuntimeModel.Valid && strings.TrimSpace(row.PendingRuntimeModel.String) != "" {
		runtimeType = strings.TrimSpace(row.PendingRuntimeType.String)
		model = strings.TrimSpace(row.PendingRuntimeModel.String)
		effort = nil
		if row.PendingRuntimeReasoningEffort.Valid && strings.TrimSpace(row.PendingRuntimeReasoningEffort.String) != "" {
			v := strings.TrimSpace(row.PendingRuntimeReasoningEffort.String)
			effort = &v
		}
	}
	cfg := buildCompleteRuntimeConfig(computerID, grantID, runtimeType, model, effort)
	if !ValidAgentRuntimeConfig(cfg) {
		return httpapi.AgentRuntimeConfig{}, false
	}
	return cfg, true
}

func effectiveRuntimeFromInheritanceRowInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID string,
	row store.GetAgentRuntimeInheritanceSourceRow,
) (httpapi.AgentRuntimeConfig, bool, error) {
	if row.Status != "active" || row.TenantID != tenantID ||
		EffectiveRegistrationOwner(row.UserArtifactOwnerActorID, row.RepresentedHumanActorID, row.CreatedByActorID) != sponsorActorID {
		return httpapi.AgentRuntimeConfig{}, false, nil
	}
	cfg, ok := EffectiveRuntimeFromSourceRow(row)
	if !ok {
		return httpapi.AgentRuntimeConfig{}, false, nil
	}
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, *cfg.Placement.ComputerId)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentRuntimeConfig{}, false, nil
	}
	if err != nil {
		return httpapi.AgentRuntimeConfig{}, false, err
	}
	if computer.Status == "removed" ||
		computer.OwnerTenantID != tenantID ||
		computer.OwnerActorID != sponsorActorID ||
		!writableWorkspaceGrantExists(computer.WorkspaceGrants, *cfg.Placement.WorkspaceGrantId) {
		return httpapi.AgentRuntimeConfig{}, false, nil
	}
	return cfg, true, nil
}

func computerDefaultRuntimeInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID string,
) (httpapi.AgentRuntimeConfig, bool, error) {
	rows, err := queries.ListOwnedLocalComputers(ctx, store.ListOwnedLocalComputersParams{
		TenantID:     tenantID,
		OwnerActorID: sponsorActorID,
	})
	if err != nil {
		return httpapi.AgentRuntimeConfig{}, false, err
	}
	if len(rows) == 0 {
		return httpapi.AgentRuntimeConfig{}, false, nil
	}
	now := time.Now()
	projected := make([]httpapi.LocalComputer, 0, len(rows))
	preferredByComputer := make(map[string]string, len(rows))
	for _, row := range rows {
		if row.Status == "removed" {
			continue
		}
		rowNow := now
		if row.LastSeenAt.Valid && row.LastSeenAt.Time.After(rowNow) {
			rowNow = row.LastSeenAt.Time
		}
		comp, listed, projErr := projectStoredLocalComputer(row, tenantID, rowNow)
		if projErr != nil || !listed {
			continue
		}
		projected = append(projected, comp)
		if pref, prefErr := storedPreferredRuntime(row.RuntimeDiagnostics); prefErr == nil && pref != "" {
			preferredByComputer[comp.ComputerId] = pref
		}
	}
	if len(projected) == 0 {
		return httpapi.AgentRuntimeConfig{}, false, nil
	}

	// Pass 1: online Computer with ready Runtime and writable workspace grant.
	for _, comp := range projected {
		placement, blocker := evaluateAnotherMeLocalPlacement([]httpapi.LocalComputer{comp}, preferredByComputer[comp.ComputerId])
		if blocker == nil {
			var effort *httpapi.AgentReasoningEffort
			if placement.ReasoningEffort != "" {
				v := placement.ReasoningEffort
				effort = &v
			}
			cfg := buildCompleteRuntimeConfig(
				placement.ComputerID,
				placement.WorkspaceGrantID,
				placement.RuntimeType,
				placement.Model,
				effort,
			)
			if ValidAgentRuntimeConfig(cfg) {
				return cfg, true, nil
			}
		}
	}

	// Pass 2: offline or degraded owned Computer with a writable workspace grant
	// and a reported Runtime/model (matching Web offline placement).
	for _, comp := range projected {
		if comp.UpgradeRequired {
			continue
		}
		grantID := writableWorkspaceGrant(comp.WorkspaceGrants)
		if grantID == "" || len(comp.Runtimes) == 0 {
			continue
		}
		runtimes := comp.Runtimes
		if pref := preferredByComputer[comp.ComputerId]; pref != "" {
			if idx := slices.IndexFunc(runtimes, func(rt httpapi.LocalComputerRuntime) bool {
				return string(rt.Type) == pref
			}); idx > 0 {
				runtimes = slices.Concat(runtimes[idx:idx+1], runtimes[:idx], runtimes[idx+1:])
			}
		}
		var chosen *httpapi.LocalComputerRuntime
		for i := range runtimes {
			if runtimes[i].Status == httpapi.LocalRuntimeDiagnosticStatusReady && len(runtimes[i].Models) > 0 {
				chosen = &runtimes[i]
				break
			}
		}
		if chosen == nil {
			for i := range runtimes {
				if len(runtimes[i].Models) > 0 {
					chosen = &runtimes[i]
					break
				}
			}
		}
		if chosen == nil {
			chosen = &runtimes[0]
		}
		modelID := ""
		var effort *httpapi.AgentReasoningEffort
		if len(chosen.Models) > 0 {
			model := chosen.Models[0]
			if idx := slices.IndexFunc(chosen.Models, func(m httpapi.AgentModel) bool {
				return m.IsDefault != nil && *m.IsDefault
			}); idx >= 0 {
				model = chosen.Models[idx]
			}
			modelID = model.Id
			if eff := placementReasoningEffort(model); eff != "" {
				v := eff
				effort = &v
			}
		} else if def, ok := defaultLocalRuntimeModels[string(chosen.Type)]; ok {
			modelID = def.Id
		}
		cfg := buildCompleteRuntimeConfig(comp.ComputerId, grantID, string(chosen.Type), modelID, effort)
		if ValidAgentRuntimeConfig(cfg) {
			return cfg, true, nil
		}
	}
	return httpapi.AgentRuntimeConfig{}, false, nil
}

func applyPartialRuntimeOverrideInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID string,
	base httpapi.AgentRuntimeConfig,
	override RuntimeOverride,
) (httpapi.AgentRuntimeConfig, error) {
	computerID := *base.Placement.ComputerId
	grantID := *base.Placement.WorkspaceGrantId
	baseRuntimeType := string(*base.Placement.RuntimeType)
	runtimeType := baseRuntimeType
	baseModel := base.Model
	model := baseModel
	effort := base.ReasoningEffort

	computerChanged := false
	if override.ComputerID != "" && override.ComputerID != computerID {
		computerID = override.ComputerID
		computerChanged = true
	}
	if override.WorkspaceGrantID != "" {
		grantID = override.WorkspaceGrantID
	}

	// Verify target Computer ownership and pick a writable grant when the caller
	// explicitly moved computers without specifying a workspace grant.
	targetComputer, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (targetComputer.Status == "removed" || targetComputer.OwnerTenantID != tenantID || targetComputer.OwnerActorID != sponsorActorID)) {
		return httpapi.AgentRuntimeConfig{}, ErrAgentPlacementTargetUnavailable
	}
	if err != nil {
		return httpapi.AgentRuntimeConfig{}, err
	}
	if computerChanged && override.WorkspaceGrantID == "" && !writableWorkspaceGrantExists(targetComputer.WorkspaceGrants, grantID) {
		if projected, listed, projErr := projectStoredLocalComputer(targetComputer, tenantID, time.Now()); projErr == nil && listed {
			if fallbackGrant := writableWorkspaceGrant(projected.WorkspaceGrants); fallbackGrant != "" {
				grantID = fallbackGrant
			}
		}
	}

	runtimeChanged := false
	if override.RuntimeType != "" {
		runtimeType = override.RuntimeType
		runtimeChanged = runtimeType != baseRuntimeType
	}

	modelChanged := false
	if override.Model != "" {
		model = override.Model
		modelChanged = model != baseModel
	} else if runtimeChanged {
		// Switching runtime harness without an explicit model must not pair the
		// previous runtime's model ID with the new harness.
		model = defaultModelForRuntimeDiagnostics(targetComputer.RuntimeDiagnostics, runtimeType)
		modelChanged = true
	}

	if override.ReasoningEffort != nil {
		v := *override.ReasoningEffort
		effort = &v
	} else if runtimeChanged || modelChanged {
		// Clear inherited effort when runtime or model changed so registration
		// resolves the target model's own default reasoning effort.
		effort = nil
	}

	cfg := buildCompleteRuntimeConfig(computerID, grantID, runtimeType, model, effort)
	if !ValidAgentRuntimeConfig(cfg) {
		return httpapi.AgentRuntimeConfig{}, ErrInvalidRuntimeOverride
	}
	return cfg, nil
}

func defaultModelForRuntimeDiagnostics(diagnostics []byte, runtimeType string) string {
	if model, found := storedRuntimeModel(diagnostics, runtimeType, runtimeType+"-default"); found && strings.TrimSpace(model.Id) != "" {
		return model.Id
	}
	if def, ok := defaultLocalRuntimeModels[runtimeType]; ok {
		return def.Id
	}
	return runtimeType + "-default"
}

func buildCompleteRuntimeConfig(
	computerID, workspaceGrantID, runtimeType, model string,
	reasoningEffort *httpapi.AgentReasoningEffort,
) httpapi.AgentRuntimeConfig {
	rt := httpapi.LocalRuntimeType(runtimeType)
	cfg := httpapi.AgentRuntimeConfig{
		Model: model,
		Placement: &httpapi.AgentRuntimePlacement{
			Type:             httpapi.Local,
			ComputerId:       &computerID,
			RuntimeType:      &rt,
			WorkspaceGrantId: &workspaceGrantID,
		},
	}
	if reasoningEffort != nil && strings.TrimSpace(*reasoningEffort) != "" {
		v := strings.TrimSpace(*reasoningEffort)
		cfg.ReasoningEffort = &v
	}
	return cfg
}
