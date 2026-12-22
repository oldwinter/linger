package agentpackage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (s *Service) listTargetComputers(ctx context.Context, tenantID, ownerActorID string) ([]httpapi.LocalComputer, error) {
	if s.agents == nil {
		return nil, nil
	}
	computers, err := s.agents.ListOwnedLocalComputers(ctx, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	return computers, nil
}

func projectTargetComputers(computers []httpapi.LocalComputer) []TargetComputerSummary {
	out := make([]TargetComputerSummary, 0, len(computers))
	for _, comp := range computers {
		grants := make([]TargetWorkspaceGrantSummary, 0, len(comp.WorkspaceGrants))
		for _, g := range comp.WorkspaceGrants {
			grants = append(grants, TargetWorkspaceGrantSummary{
				GrantID: g.GrantId,
				Label:   g.Label,
				Mode:    string(g.Mode),
			})
		}
		runtimes := make([]TargetRuntimeSummary, 0, len(comp.Runtimes))
		for _, rt := range comp.Runtimes {
			models := make([]string, 0, len(rt.Models))
			defaultModel := ""
			for _, m := range rt.Models {
				models = append(models, m.Id)
				if defaultModel == "" && m.IsDefault != nil && *m.IsDefault {
					defaultModel = m.Id
				}
			}
			if defaultModel == "" && len(models) > 0 {
				defaultModel = models[0]
			}
			runtimes = append(runtimes, TargetRuntimeSummary{
				Type:         string(rt.Type),
				Status:       string(rt.Status),
				DefaultModel: defaultModel,
				Models:       models,
			})
		}
		out = append(out, TargetComputerSummary{
			ComputerID:      comp.ComputerId,
			DisplayName:     comp.DisplayName,
			Status:          string(comp.Status),
			WorkspaceGrants: grants,
			Runtimes:        runtimes,
		})
	}
	return out
}

func (s *Service) resolveImportRuntimePlan(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID string,
	suggested *ManifestSuggestedRuntime,
	computerID, workspaceGrantID, runtimeType, model, reasoningEffort, fallbackActorID string,
	computers []httpapi.LocalComputer,
) (httpapi.AgentRuntimeConfig, RuntimeResolution, error) {
	computerID = strings.TrimSpace(computerID)
	workspaceGrantID = strings.TrimSpace(workspaceGrantID)
	runtimeType = strings.TrimSpace(runtimeType)
	model = strings.TrimSpace(model)
	reasoningEffort = strings.TrimSpace(reasoningEffort)

	res := RuntimeResolution{
		Status:    "needs_setup",
		MatchKind: "none",
		Suggested: cloneSuggestedRuntime(suggested),
	}

	// 1. Fully explicit placement & runtime overrides win unconditionally.
	if computerID != "" && workspaceGrantID != "" && runtimeType != "" && model != "" {
		cfg, err := buildValidatedRuntimeConfig(computerID, workspaceGrantID, runtimeType, model, reasoningEffort)
		if err != nil {
			res.Reason = "Explicit runtime parameters are invalid."
			return httpapi.AgentRuntimeConfig{}, res, err
		}
		compName, grantLabel := lookupComputerGrantLabels(computers, computerID, workspaceGrantID)
		res.Status = "resolved"
		res.MatchKind = "explicit"
		res.ComputerID = computerID
		res.ComputerDisplayName = compName
		res.WorkspaceGrantID = workspaceGrantID
		res.WorkspaceGrantLabel = grantLabel
		res.RuntimeType = runtimeType
		res.Model = model
		res.ReasoningEffort = reasoningEffort
		return cfg, res, nil
	}

	// 2. Load optional fallback placement from caller's existing Agents (if any).
	fallback, hasFallback, err := s.lookupSponsorFallbackPlacement(ctx, queries, tenantID, sponsorActorID, fallbackActorID)
	if err != nil {
		return httpapi.AgentRuntimeConfig{}, res, err
	}

	// 3. Pick best target Local Computer from runtime_local_computers inventory.
	selectedComputer, hasComputer := selectTargetComputer(computers, computerID, fallback.computerID)
	if hasComputer {
		if computerID == "" {
			computerID = selectedComputer.ComputerId
		}
		if workspaceGrantID == "" {
			workspaceGrantID = pickWorkspaceGrantID(selectedComputer, fallback.workspaceGrantID)
		}
		res.ComputerDisplayName = selectedComputer.DisplayName
		_, res.WorkspaceGrantLabel = lookupComputerGrantLabels(computers, computerID, workspaceGrantID)

		// 3a. Explicit partial runtime/model override on this computer.
		if runtimeType != "" || model != "" {
			resolvedRT, resolvedModel, resolvedEffort, ok := matchPartialOverride(selectedComputer, runtimeType, model, reasoningEffort)
			if ok && workspaceGrantID != "" {
				cfg, cfgErr := buildValidatedRuntimeConfig(computerID, workspaceGrantID, resolvedRT, resolvedModel, resolvedEffort)
				if cfgErr == nil {
					res.Status = "resolved"
					res.MatchKind = "explicit"
					res.ComputerID = computerID
					res.WorkspaceGrantID = workspaceGrantID
					res.RuntimeType = resolvedRT
					res.Model = resolvedModel
					res.ReasoningEffort = resolvedEffort
					return cfg, res, nil
				}
			}
		}

		// 3b. Smart matching against manifest suggested_runtime on the target computer.
		if workspaceGrantID != "" && suggested != nil && strings.TrimSpace(suggested.RuntimeType) != "" {
			if matchRT, matchModel, matchEffort, matchKind, reason, ok := matchSuggestedRuntimeOnComputer(selectedComputer, *suggested, fallback, hasFallback); ok {
				if reasoningEffort != "" {
					matchEffort = reasoningEffort
				}
				cfg, cfgErr := buildValidatedRuntimeConfig(computerID, workspaceGrantID, matchRT, matchModel, matchEffort)
				if cfgErr == nil {
					res.Status = "resolved"
					res.MatchKind = matchKind
					res.ComputerID = computerID
					res.WorkspaceGrantID = workspaceGrantID
					res.RuntimeType = matchRT
					res.Model = matchModel
					res.ReasoningEffort = matchEffort
					res.Reason = reason
					return cfg, res, nil
				}
			}
		}

		// 3c. No suggested_runtime (or fallback): inherit initiating Agent or
		// Sponsor's Another Me (Linger) runtime before falling back to the
		// Computer's generic ready runtime list.
		if workspaceGrantID != "" && hasFallback {
			if fbRT, fbModel, fbEffort, ok := matchFallbackRuntimeOnComputer(selectedComputer, fallback, reasoningEffort); ok {
				cfg, cfgErr := buildValidatedRuntimeConfig(computerID, workspaceGrantID, fbRT, fbModel, fbEffort)
				if cfgErr == nil {
					res.Status = "resolved"
					res.MatchKind = "default_available"
					res.ComputerID = computerID
					res.WorkspaceGrantID = workspaceGrantID
					res.RuntimeType = fbRT
					res.Model = fbModel
					res.ReasoningEffort = fbEffort
					res.Reason = fmt.Sprintf("Inherited runtime %s / %s on %s.", fbRT, fbModel, selectedComputer.DisplayName)
					return cfg, res, nil
				}
			}
		}

		// 3d. Fallback to best ready runtime on this computer when neither
		// initiating Agent nor Another Me supplied a usable runtime.
		if workspaceGrantID != "" {
			if bestRT, bestModel, bestEffort, ok := pickBestAvailableRuntime(selectedComputer); ok {
				if reasoningEffort != "" {
					bestEffort = reasoningEffort
				}
				cfg, cfgErr := buildValidatedRuntimeConfig(computerID, workspaceGrantID, bestRT, bestModel, bestEffort)
				if cfgErr == nil {
					res.Status = "resolved"
					res.MatchKind = "default_available"
					res.ComputerID = computerID
					res.WorkspaceGrantID = workspaceGrantID
					res.RuntimeType = bestRT
					res.Model = bestModel
					res.ReasoningEffort = bestEffort
					res.Reason = fmt.Sprintf("Mapped to ready runtime %s / %s on %s.", bestRT, bestModel, selectedComputer.DisplayName)
					return cfg, res, nil
				}
			}
		}
	}

	// 4. Legacy fallback: inherit from calling/existing Sponsor Agent placement when no inventory rows match.
	if hasFallback {
		if computerID == "" {
			computerID = fallback.computerID
		}
		if workspaceGrantID == "" {
			workspaceGrantID = fallback.workspaceGrantID
		}
		if runtimeType == "" {
			runtimeType = fallback.runtimeType
		}
		if model == "" {
			model = fallback.model
		}
		if reasoningEffort == "" {
			reasoningEffort = fallback.reasoningEffort
		}
		cfg, cfgErr := buildValidatedRuntimeConfig(computerID, workspaceGrantID, runtimeType, model, reasoningEffort)
		if cfgErr == nil {
			compName, grantLabel := lookupComputerGrantLabels(computers, computerID, workspaceGrantID)
			matchKind := "default_available"
			reason := ""
			if suggested != nil && strings.TrimSpace(suggested.RuntimeType) != "" {
				if strings.EqualFold(suggested.RuntimeType, runtimeType) && strings.EqualFold(suggested.Model, model) {
					matchKind = "exact"
				} else if strings.EqualFold(suggested.RuntimeType, runtimeType) {
					matchKind = "same_harness_fallback"
					reason = fmt.Sprintf("Suggested model %q mapped to %q on %s.", suggested.Model, model, runtimeType)
				} else {
					matchKind = "cross_harness_fallback"
					reason = fmt.Sprintf("Suggested runtime %s/%s mapped to %s/%s.", suggested.RuntimeType, suggested.Model, runtimeType, model)
				}
			}
			res.Status = "resolved"
			res.MatchKind = matchKind
			res.ComputerID = computerID
			res.ComputerDisplayName = compName
			res.WorkspaceGrantID = workspaceGrantID
			res.WorkspaceGrantLabel = grantLabel
			res.RuntimeType = runtimeType
			res.Model = model
			res.ReasoningEffort = reasoningEffort
			res.Reason = reason
			return cfg, res, nil
		}
	}

	res.Reason = "No online computer with a ready runtime and writable workspace was found; connect a computer or choose a target runtime before confirming import."
	return httpapi.AgentRuntimeConfig{}, res, ErrRuntimeRequired
}

func buildValidatedRuntimeConfig(computerID, workspaceGrantID, runtimeType, model, reasoningEffort string) (httpapi.AgentRuntimeConfig, error) {
	if computerID == "" || workspaceGrantID == "" || runtimeType == "" || model == "" {
		return httpapi.AgentRuntimeConfig{}, ErrRuntimeRequired
	}
	rt := httpapi.LocalRuntimeType(runtimeType)
	cfg := httpapi.AgentRuntimeConfig{
		Model: model,
		Placement: &httpapi.AgentRuntimePlacement{
			Type:             httpapi.Local,
			ComputerId:       &computerID,
			WorkspaceGrantId: &workspaceGrantID,
			RuntimeType:      &rt,
		},
	}
	if reasoningEffort != "" {
		eff := reasoningEffort
		cfg.ReasoningEffort = &eff
	}
	if !agentregistry.ValidAgentRuntimeConfig(cfg) {
		return httpapi.AgentRuntimeConfig{}, ErrRuntimeRequired
	}
	return cfg, nil
}

func selectTargetComputer(computers []httpapi.LocalComputer, explicitComputerID, fallbackComputerID string) (httpapi.LocalComputer, bool) {
	if len(computers) == 0 {
		return httpapi.LocalComputer{}, false
	}
	if explicitComputerID != "" {
		for _, comp := range computers {
			if comp.ComputerId == explicitComputerID {
				return comp, true
			}
		}
	}
	scored := slices.Clone(computers)
	slices.SortStableFunc(scored, func(a, b httpapi.LocalComputer) int {
		sa := scoreTargetComputer(a, fallbackComputerID)
		sb := scoreTargetComputer(b, fallbackComputerID)
		if sa != sb {
			return sb - sa // higher score first
		}
		if a.LastSeenAt != nil && b.LastSeenAt != nil && !a.LastSeenAt.Equal(*b.LastSeenAt) {
			if a.LastSeenAt.After(*b.LastSeenAt) {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ComputerId, b.ComputerId)
	})
	return scored[0], true
}

func scoreTargetComputer(comp httpapi.LocalComputer, fallbackComputerID string) int {
	score := 0
	if comp.Status == httpapi.LocalComputerStatusOnline {
		score += 100
	}
	if hasReadyRuntimeWithModels(comp) {
		score += 50
	}
	if hasWritableWorkspaceGrant(comp) {
		score += 30
	} else if len(comp.WorkspaceGrants) > 0 {
		score += 10
	}
	if fallbackComputerID != "" && comp.ComputerId == fallbackComputerID {
		score += 5
	}
	return score
}

func hasReadyRuntimeWithModels(comp httpapi.LocalComputer) bool {
	for _, rt := range comp.Runtimes {
		if rt.Status == httpapi.LocalRuntimeDiagnosticStatusReady && len(rt.Models) > 0 {
			return true
		}
	}
	return false
}

func hasWritableWorkspaceGrant(comp httpapi.LocalComputer) bool {
	for _, g := range comp.WorkspaceGrants {
		if g.Mode == httpapi.WorkspaceWrite {
			return true
		}
	}
	return false
}

func pickWorkspaceGrantID(comp httpapi.LocalComputer, fallbackGrantID string) string {
	if fallbackGrantID != "" {
		for _, g := range comp.WorkspaceGrants {
			if g.GrantId == fallbackGrantID && g.Mode == httpapi.WorkspaceWrite {
				return g.GrantId
			}
		}
	}
	for _, g := range comp.WorkspaceGrants {
		if g.Mode == httpapi.WorkspaceWrite {
			return g.GrantId
		}
	}
	if len(comp.WorkspaceGrants) > 0 {
		return comp.WorkspaceGrants[0].GrantId
	}
	return ""
}

func lookupComputerGrantLabels(computers []httpapi.LocalComputer, computerID, grantID string) (string, string) {
	for _, comp := range computers {
		if comp.ComputerId != computerID {
			continue
		}
		grantLabel := ""
		for _, g := range comp.WorkspaceGrants {
			if g.GrantId == grantID {
				grantLabel = g.Label
				break
			}
		}
		return comp.DisplayName, grantLabel
	}
	return "", ""
}

func matchPartialOverride(comp httpapi.LocalComputer, runtimeType, model, effort string) (string, string, string, bool) {
	for _, rt := range comp.Runtimes {
		if runtimeType != "" && !strings.EqualFold(string(rt.Type), runtimeType) {
			continue
		}
		if model != "" {
			if foundModel, ok := findModelEntry(rt.Models, model); ok {
				return string(rt.Type), foundModel.Id, clampEffortForModel(foundModel, effort), true
			}
			if runtimeType != "" {
				return runtimeType, model, effort, true
			}
			continue
		}
		if m, ok := pickDefaultModelEntry(rt.Models); ok {
			return string(rt.Type), m.Id, clampEffortForModel(m, effort), true
		}
	}
	if runtimeType != "" && model != "" {
		return runtimeType, model, effort, true
	}
	return "", "", "", false
}

func matchSuggestedRuntimeOnComputer(comp httpapi.LocalComputer, suggested ManifestSuggestedRuntime, fallback fallbackPlacement, hasFallback bool) (rtType, modelID, effort, matchKind, reason string, ok bool) {
	wantRT := strings.ToLower(strings.TrimSpace(suggested.RuntimeType))
	wantModel := strings.TrimSpace(suggested.Model)
	wantEffort := strings.TrimSpace(suggested.ReasoningEffort)

	// Prefer ready runtimes; fall back to any runtime with models only if computer is offline.
	readyRuntimes := make([]httpapi.LocalComputerRuntime, 0, len(comp.Runtimes))
	for _, rt := range comp.Runtimes {
		if rt.Status == httpapi.LocalRuntimeDiagnosticStatusReady && len(rt.Models) > 0 {
			readyRuntimes = append(readyRuntimes, rt)
		}
	}
	if len(readyRuntimes) == 0 {
		return "", "", "", "none", "", false
	}

	// Tier 1 & Tier 2: same harness.
	for _, rt := range readyRuntimes {
		if !strings.EqualFold(string(rt.Type), wantRT) {
			continue
		}
		if wantModel != "" {
			if m, found := findModelEntry(rt.Models, wantModel); found {
				resolvedEffort := clampEffortForModel(m, wantEffort)
				return string(rt.Type), m.Id, resolvedEffort, "exact", "", true
			}
		}
		if defModel, found := pickDefaultModelEntry(rt.Models); found {
			resolvedEffort := clampEffortForModel(defModel, wantEffort)
			if wantModel == "" {
				return string(rt.Type), defModel.Id, resolvedEffort, "exact", "", true
			}
			return string(rt.Type), defModel.Id, resolvedEffort, "same_harness_fallback",
				fmt.Sprintf("Suggested model %q is unavailable on %s; mapped to %q.", wantModel, rt.Type, defModel.Id), true
		}
	}

	// Tier 3: cross-harness fallback prefers initiating Agent / Another Me
	// runtime when available on this computer before generic harness order.
	if hasFallback {
		if fbRT, fbModel, fbEffort, matched := matchFallbackRuntimeOnComputer(comp, fallback, wantEffort); matched {
			return fbRT, fbModel, fbEffort, "cross_harness_fallback",
				fmt.Sprintf("Suggested runtime %s (%s) is unavailable on %s; mapped to %s (%s).",
					suggested.RuntimeType, nonEmptyOrDefault(wantModel, "default"), comp.DisplayName, fbRT, fbModel), true
		}
	}

	// Tier 3b: generic best ready runtime on this computer.
	bestRT, bestModel, bestEffort, found := pickBestRuntimeFromList(readyRuntimes, wantEffort)
	if !found {
		return "", "", "", "none", "", false
	}
	return bestRT, bestModel, bestEffort, "cross_harness_fallback",
		fmt.Sprintf("Suggested runtime %s (%s) is unavailable on %s; mapped to %s (%s).",
			suggested.RuntimeType, nonEmptyOrDefault(wantModel, "default"), comp.DisplayName, bestRT, bestModel), true
}

func matchFallbackRuntimeOnComputer(comp httpapi.LocalComputer, fallback fallbackPlacement, desiredEffort string) (string, string, string, bool) {
	if strings.TrimSpace(fallback.runtimeType) == "" || strings.TrimSpace(fallback.model) == "" {
		return "", "", "", false
	}
	effectiveDesired := strings.TrimSpace(desiredEffort)
	if effectiveDesired == "" {
		effectiveDesired = strings.TrimSpace(fallback.reasoningEffort)
	}
	for _, rt := range comp.Runtimes {
		if !strings.EqualFold(string(rt.Type), fallback.runtimeType) {
			continue
		}
		if rt.Status != httpapi.LocalRuntimeDiagnosticStatusReady && fallback.computerID != comp.ComputerId {
			continue
		}
		if m, found := findModelEntry(rt.Models, fallback.model); found {
			return string(rt.Type), m.Id, clampEffortForModel(m, effectiveDesired), true
		}
		if fallback.computerID == comp.ComputerId {
			return string(rt.Type), fallback.model, effectiveDesired, true
		}
		if defModel, found := pickDefaultModelEntry(rt.Models); found {
			return string(rt.Type), defModel.Id, clampEffortForModel(defModel, effectiveDesired), true
		}
	}
	if fallback.computerID == comp.ComputerId {
		return fallback.runtimeType, fallback.model, effectiveDesired, true
	}
	return "", "", "", false
}

func pickBestAvailableRuntime(comp httpapi.LocalComputer) (string, string, string, bool) {
	ready := make([]httpapi.LocalComputerRuntime, 0, len(comp.Runtimes))
	for _, rt := range comp.Runtimes {
		if rt.Status == httpapi.LocalRuntimeDiagnosticStatusReady && len(rt.Models) > 0 {
			ready = append(ready, rt)
		}
	}
	return pickBestRuntimeFromList(ready, "")
}

func pickBestRuntimeFromList(runtimes []httpapi.LocalComputerRuntime, desiredEffort string) (string, string, string, bool) {
	if len(runtimes) == 0 {
		return "", "", "", false
	}
	// Deterministic harness preference order for new devices.
	priority := []string{"claude", "codex", "pi", "gemini", "antigravity", "cursor", "opencode", "hermes", "dsh"}
	for _, p := range priority {
		for _, rt := range runtimes {
			if strings.EqualFold(string(rt.Type), p) {
				if m, ok := pickDefaultModelEntry(rt.Models); ok {
					return string(rt.Type), m.Id, clampEffortForModel(m, desiredEffort), true
				}
			}
		}
	}
	for _, rt := range runtimes {
		if m, ok := pickDefaultModelEntry(rt.Models); ok {
			return string(rt.Type), m.Id, clampEffortForModel(m, desiredEffort), true
		}
	}
	return "", "", "", false
}

func findModelEntry(models []httpapi.AgentModel, targetID string) (httpapi.AgentModel, bool) {
	for _, m := range models {
		if strings.EqualFold(m.Id, targetID) {
			return m, true
		}
	}
	return httpapi.AgentModel{}, false
}

func pickDefaultModelEntry(models []httpapi.AgentModel) (httpapi.AgentModel, bool) {
	if len(models) == 0 {
		return httpapi.AgentModel{}, false
	}
	for _, m := range models {
		if m.IsDefault != nil && *m.IsDefault {
			return m, true
		}
	}
	return models[0], true
}

func clampEffortForModel(m httpapi.AgentModel, desired string) string {
	if m.AllowedReasoningEffort == nil || len(*m.AllowedReasoningEffort) == 0 {
		return ""
	}
	allowed := *m.AllowedReasoningEffort
	if desired != "" && slices.Contains(allowed, desired) {
		return desired
	}
	if m.DefaultReasoningEffort != nil && *m.DefaultReasoningEffort != "" {
		return *m.DefaultReasoningEffort
	}
	return allowed[0]
}

func nonEmptyOrDefault(s, fallback string) string {
	if strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	return fallback
}

func hasAnyExplicitRuntimeOverride(computerID, workspaceGrantID, runtimeType, model, reasoningEffort string) bool {
	return strings.TrimSpace(computerID) != "" ||
		strings.TrimSpace(workspaceGrantID) != "" ||
		strings.TrimSpace(runtimeType) != "" ||
		strings.TrimSpace(model) != "" ||
		strings.TrimSpace(reasoningEffort) != ""
}

func shouldRejectUnresolvedImportRuntime(rtErr error, conflictDetected bool, effPolicy string, hasExplicitOverride bool) bool {
	if rtErr == nil {
		return false
	}
	if hasExplicitOverride {
		return true
	}
	return !(conflictDetected && (effPolicy == ConflictPolicyMergeIntoAnotherMe || effPolicy == ConflictPolicyOverwrite))
}

type overwriteRuntimeUpdate struct {
	computerID              string
	workspaceGrantID        string
	localRuntimeType        string
	runtimeModel            string
	reasoningEffort         pgtype.Text
	followsAnotherMeRuntime bool
}

func buildOverwriteRuntimeUpdate(
	runtimeCfg httpapi.AgentRuntimeConfig,
	runtimeRes RuntimeResolution,
	parsed ParsedPackage,
	hasExplicitOverride bool,
) (overwriteRuntimeUpdate, bool) {
	if runtimeRes.Status != "resolved" || !agentregistry.ValidAgentRuntimeConfig(runtimeCfg) || runtimeCfg.Placement == nil {
		return overwriteRuntimeUpdate{}, false
	}
	compID := strings.TrimSpace(*runtimeCfg.Placement.ComputerId)
	grantID := strings.TrimSpace(*runtimeCfg.Placement.WorkspaceGrantId)
	rtType := strings.TrimSpace(string(*runtimeCfg.Placement.RuntimeType))
	model := strings.TrimSpace(runtimeCfg.Model)
	if compID == "" || grantID == "" || rtType == "" || model == "" {
		return overwriteRuntimeUpdate{}, false
	}
	var effort pgtype.Text
	if runtimeCfg.ReasoningEffort != nil && strings.TrimSpace(*runtimeCfg.ReasoningEffort) != "" {
		effort = pgtype.Text{String: strings.TrimSpace(*runtimeCfg.ReasoningEffort), Valid: true}
	}
	followsAnotherMe := parsed.Manifest.Agent.FollowsAnotherMeRuntime
	if hasExplicitOverride {
		followsAnotherMe = false
	}
	return overwriteRuntimeUpdate{
		computerID:              compID,
		workspaceGrantID:        grantID,
		localRuntimeType:        rtType,
		runtimeModel:            model,
		reasoningEffort:         effort,
		followsAnotherMeRuntime: followsAnotherMe,
	}, true
}

func hasWritableWorkspaceGrantJSON(raw []byte, grantID string) bool {
	var grants []struct {
		GrantID string `json:"grant_id"`
		Mode    string `json:"mode"`
	}
	if strings.TrimSpace(grantID) == "" || json.Unmarshal(raw, &grants) != nil {
		return false
	}
	for _, grant := range grants {
		if grant.GrantID == grantID && grant.Mode == string(httpapi.WorkspaceWrite) {
			return true
		}
	}
	return false
}

func (s *Service) validateOwnedWritablePlacement(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, computerID, workspaceGrantID string,
) error {
	target, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return agentregistry.ErrAgentPlacementTargetUnavailable
	}
	if err != nil {
		return err
	}
	if target.Status == "removed" || target.OwnerTenantID != tenantID || target.OwnerActorID != sponsorActorID ||
		!hasWritableWorkspaceGrantJSON(target.WorkspaceGrants, workspaceGrantID) {
		return agentregistry.ErrAgentPlacementTargetUnavailable
	}
	return nil
}
