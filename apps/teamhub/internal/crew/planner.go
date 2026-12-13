package crew

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ResolvedOperation is a selected proposed operation with any human overrides applied.
// Both DryRun and Apply execute exclusively over the slice produced by ResolveSelectedOperations,
// ensuring preview and actual persistence share identical dependency and override semantics.
type ResolvedOperation struct {
	Operation httpapi.CrewProposedOperation
}

// ResolveSelectedOperations filters suggestion operations strictly to selectedIDs,
// applies explicit user overrides, and validates every referenced helper against live status.
func ResolveSelectedOperations(
	suggestion httpapi.CrewSuggestion,
	selectedIDs []string,
	overrides []httpapi.CrewOperationOverride,
	helpers map[string]HelperRecord,
) ([]ResolvedOperation, error) {
	if len(selectedIDs) == 0 {
		return nil, fmt.Errorf("%w: at least one operation must be selected", ErrInvalid)
	}
	byID := make(map[string]httpapi.CrewProposedOperation, len(suggestion.Operations))
	indexByID := make(map[string]int, len(suggestion.Operations))
	for i, op := range suggestion.Operations {
		byID[op.OperationId] = op
		indexByID[op.OperationId] = i
	}
	overrideByID := make(map[string]httpapi.CrewOperationOverride, len(overrides))
	for _, ov := range overrides {
		id := strings.TrimSpace(ov.OperationId)
		if id == "" {
			return nil, fmt.Errorf("%w: override operation_id is required", ErrInvalid)
		}
		if _, exists := overrideByID[id]; exists {
			return nil, fmt.Errorf("%w: duplicate override for operation %q", ErrInvalid, id)
		}
		overrideByID[id] = ov
	}

	explicitlyAssigned := collectExplicitGroupMemberAssignments(suggestion.Operations)
	seenSelected := make(map[string]struct{}, len(selectedIDs))
	resolved := make([]ResolvedOperation, 0, len(selectedIDs))
	for _, rawID := range selectedIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			return nil, fmt.Errorf("%w: selected operation_id cannot be empty", ErrInvalid)
		}
		if _, dup := seenSelected[id]; dup {
			continue
		}
		seenSelected[id] = struct{}{}
		baseOp, exists := byID[id]
		if !exists {
			return nil, fmt.Errorf("%w: unknown operation_id %q for suggestion", ErrInvalid, id)
		}
		op := cloneProposedOperation(baseOp)
		stripExplicitlyAssignedGroupMembers(&op, explicitlyAssigned)
		if ov, hasOverride := overrideByID[id]; hasOverride {
			if err := applyOperationOverride(&op, ov, helpers); err != nil {
				return nil, err
			}
		}
		if err := verifyOperationHelpersActive(op, helpers); err != nil {
			return nil, err
		}
		if suggestion.FocusAreas != nil && len(*suggestion.FocusAreas) > 0 {
			if op.Payload.FocusArea == nil {
				return nil, fmt.Errorf("%w: operation %q must specify a selected focus_area", ErrInvalid, op.OperationId)
			}
			if !slices.Contains(*suggestion.FocusAreas, *op.Payload.FocusArea) {
				return nil, fmt.Errorf("%w: operation %q targets unselected focus_area %q", ErrInvalid, op.OperationId, *op.Payload.FocusArea)
			}
		}
		ensureDirectReportDisclosure(&op, helpers)
		resolved = append(resolved, ResolvedOperation{Operation: op})
	}
	// Reject overrides that target unselected or unknown operations so no hidden effect sneaks in.
	for ovID := range overrideByID {
		if _, selected := seenSelected[ovID]; !selected {
			return nil, fmt.Errorf("%w: override targets unselected operation %q", ErrInvalid, ovID)
		}
	}
	// When a selected upsert_scenario owns scenario_key S, do not let a separate set_scenario_role
	// for S clobber its entry_agent_actor_id unless the user explicitly overrode that role op.
	selectedUpsertScenarios := make(map[string]struct{})
	for _, item := range resolved {
		if item.Operation.Kind == httpapi.CrewOpUpsertScenario {
			if sk := derefStr(item.Operation.Payload.ScenarioKey); sk != "" {
				selectedUpsertScenarios[sk] = struct{}{}
			}
		}
	}
	for i := range resolved {
		op := &resolved[i].Operation
		if op.Kind != httpapi.CrewOpSetScenarioRole {
			continue
		}
		sk := derefStr(op.Payload.ScenarioKey)
		if _, hasUpsert := selectedUpsertScenarios[sk]; !hasUpsert {
			continue
		}
		ov, hasOv := overrideByID[op.OperationId]
		if !hasOv || ov.EntryAgentActorId == nil {
			op.Payload.EntryAgentActorId = nil
		}
	}
	// Execute selected operations in canonical dependency order (groups -> group members ->
	// scenarios -> scenario roles), breaking ties by original proposal index so dry-run,
	// confirmation, and persistence are independent of model emission or checkbox toggle order.
	sort.SliceStable(resolved, func(i, j int) bool {
		pi := operationExecutionPhase(resolved[i].Operation.Kind)
		pj := operationExecutionPhase(resolved[j].Operation.Kind)
		if pi != pj {
			return pi < pj
		}
		return indexByID[resolved[i].Operation.OperationId] < indexByID[resolved[j].Operation.OperationId]
	})
	return resolved, nil
}

func operationExecutionPhase(kind httpapi.CrewOperationKind) int {
	switch kind {
	case httpapi.CrewOpUpsertGroup:
		return 0
	case httpapi.CrewOpAssignGroupMember, httpapi.CrewOpRemoveGroupMember:
		return 1
	case httpapi.CrewOpUpsertScenario:
		return 2
	case httpapi.CrewOpSetScenarioRole, httpapi.CrewOpRemoveScenarioRole:
		return 3
	default:
		return 4
	}
}

func applyOperationOverride(
	op *httpapi.CrewProposedOperation,
	ov httpapi.CrewOperationOverride,
	helpers map[string]HelperRecord,
) error {
	if ov.TargetActorId != nil {
		actorID := strings.TrimSpace(*ov.TargetActorId)
		if err := requireActiveHelper(actorID, helpers); err != nil {
			return err
		}
		prevActorID := derefStr(op.TargetActorId)
		op.TargetActorId = &actorID
		op.TargetLabel = helpers[actorID].DisplayName
		// If this operation also set entry_agent_actor_id to the previous target actor, keep them aligned unless overridden separately.
		if ov.EntryAgentActorId == nil && prevActorID != "" && derefStr(op.Payload.EntryAgentActorId) == prevActorID {
			copyID := actorID
			op.Payload.EntryAgentActorId = &copyID
		}
	}
	if ov.EntryAgentActorId != nil {
		actorID := strings.TrimSpace(*ov.EntryAgentActorId)
		if err := requireActiveHelper(actorID, helpers); err != nil {
			return err
		}
		op.Payload.EntryAgentActorId = &actorID
	}
	if ov.HandoffToActorId != nil {
		actorID := strings.TrimSpace(*ov.HandoffToActorId)
		if err := requireActiveHelper(actorID, helpers); err != nil {
			return err
		}
		op.Payload.HandoffToActorId = &actorID
	}
	if ov.GroupName != nil {
		name := strings.TrimSpace(*ov.GroupName)
		if name == "" || len([]rune(name)) > 80 {
			return fmt.Errorf("%w: override group_name must be 1..80 characters", ErrInvalid)
		}
		op.Payload.GroupName = &name
		if op.TargetKind == httpapi.CrewOpTargetGroup {
			op.TargetLabel = name
		}
	}
	if ov.HandoffMode != nil {
		if !validHandoffMode(*ov.HandoffMode) {
			return fmt.Errorf("%w: invalid override handoff_mode", ErrInvalid)
		}
		mode := *ov.HandoffMode
		op.Payload.HandoffMode = &mode
	}
	return nil
}

func verifyOperationHelpersActive(op httpapi.CrewProposedOperation, helpers map[string]HelperRecord) error {
	if op.TargetActorId != nil && strings.TrimSpace(*op.TargetActorId) != "" {
		if err := requireActiveHelper(*op.TargetActorId, helpers); err != nil {
			return err
		}
	}
	if op.Payload.MemberActorIds != nil {
		for _, id := range *op.Payload.MemberActorIds {
			if err := requireActiveHelper(id, helpers); err != nil {
				return err
			}
		}
	}
	if op.Payload.EntryAgentActorId != nil && strings.TrimSpace(*op.Payload.EntryAgentActorId) != "" {
		if err := requireActiveHelper(*op.Payload.EntryAgentActorId, helpers); err != nil {
			return err
		}
	}
	if op.Payload.HandoffToActorId != nil && strings.TrimSpace(*op.Payload.HandoffToActorId) != "" {
		if err := requireActiveHelper(*op.Payload.HandoffToActorId, helpers); err != nil {
			return err
		}
	}
	return nil
}

func requireActiveHelper(actorID string, helpers map[string]HelperRecord) error {
	actorID = strings.TrimSpace(actorID)
	if actorID == "" {
		return fmt.Errorf("%w: helper actor_id is required", ErrInvalid)
	}
	rec, ok := helpers[actorID]
	if !ok {
		return wrapConflict(ErrHelperUnavailable, actorID)
	}
	if rec.Status == "archived" {
		return wrapConflict(ErrHelperArchived, rec.DisplayName)
	}
	if rec.Status != "active" {
		return wrapConflict(ErrHelperUnavailable, rec.DisplayName)
	}
	return nil
}

// collectExplicitGroupMemberAssignments indexes (group_key -> actor_id set) for every
// separate assign_group_member operation in a suggestion.
func collectExplicitGroupMemberAssignments(ops []httpapi.CrewProposedOperation) map[string]map[string]struct{} {
	assigned := make(map[string]map[string]struct{})
	for _, op := range ops {
		if op.Kind != httpapi.CrewOpAssignGroupMember {
			continue
		}
		gk := derefStr(op.Payload.GroupKey)
		actorID := derefStr(op.TargetActorId)
		if gk == "" || actorID == "" {
			continue
		}
		if assigned[gk] == nil {
			assigned[gk] = make(map[string]struct{})
		}
		assigned[gk][actorID] = struct{}{}
	}
	return assigned
}

// stripExplicitlyAssignedGroupMembers strips any member_actor_ids on an upsert_group operation
// that are already listed in a separate assign_group_member row for the same group_key, and
// deduplicates remaining member_actor_ids. Shared across diagnosis preview, dry-run, and apply.
func stripExplicitlyAssignedGroupMembers(
	op *httpapi.CrewProposedOperation,
	explicitlyAssigned map[string]map[string]struct{},
) {
	if op == nil || op.Kind != httpapi.CrewOpUpsertGroup || op.Payload.MemberActorIds == nil {
		return
	}
	gk := derefStr(op.Payload.GroupKey)
	separate := explicitlyAssigned[gk]
	filtered := make([]string, 0, len(*op.Payload.MemberActorIds))
	seen := make(map[string]struct{}, len(*op.Payload.MemberActorIds))
	for _, rawID := range *op.Payload.MemberActorIds {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		if separate != nil {
			if _, ownedSeparately := separate[id]; ownedSeparately {
				continue
			}
		}
		filtered = append(filtered, id)
	}
	if len(filtered) == 0 {
		op.Payload.MemberActorIds = nil
		return
	}
	op.Payload.MemberActorIds = &filtered
}

// normalizeGroupMemberOperationOverlap removes overlapping upsert_group member_actor_ids
// whenever a separate assign_group_member operation exists for the same (group_key, actor_id).
func normalizeGroupMemberOperationOverlap(ops []httpapi.CrewProposedOperation) {
	explicitlyAssigned := collectExplicitGroupMemberAssignments(ops)
	for i := range ops {
		stripExplicitlyAssignedGroupMembers(&ops[i], explicitlyAssigned)
	}
}

// ensureOperationsRespectFocusAreas enforces focus_areas boundaries during dry-run and apply:
// every operation must carry a selected focus_area and may never modify an existing group or
// scenario belonging to an unselected focus_area.
func ensureOperationsRespectFocusAreas(
	resolved []ResolvedOperation,
	focusAreas []httpapi.CrewLifeWheelArea,
	currentGroups []httpapi.CrewGroup,
	currentScenarios []httpapi.CrewScenario,
) error {
	if len(focusAreas) == 0 {
		return nil
	}
	existingGroupAreas := make(map[string]httpapi.CrewLifeWheelArea, len(currentGroups))
	for _, g := range currentGroups {
		if g.FocusArea != nil {
			existingGroupAreas[g.GroupKey] = *g.FocusArea
		}
	}
	existingScenarioAreas := make(map[string]httpapi.CrewLifeWheelArea, len(currentScenarios))
	for _, sc := range currentScenarios {
		if sc.FocusArea != nil {
			existingScenarioAreas[sc.ScenarioKey] = *sc.FocusArea
		}
	}
	for _, item := range resolved {
		op := item.Operation
		if op.Payload.FocusArea == nil {
			return fmt.Errorf("%w: operation %q must specify a selected focus_area", ErrInvalid, op.OperationId)
		}
		if !slices.Contains(focusAreas, *op.Payload.FocusArea) {
			return fmt.Errorf("%w: operation %q targets unselected focus_area %q", ErrInvalid, op.OperationId, *op.Payload.FocusArea)
		}
		if gk := derefStr(op.Payload.GroupKey); gk != "" {
			if area, ok := existingGroupAreas[gk]; ok && !slices.Contains(focusAreas, area) {
				return fmt.Errorf("%w: operation %q cannot modify existing group %q in unselected focus_area %q", ErrInvalid, op.OperationId, gk, area)
			}
		}
		if sk := derefStr(op.Payload.ScenarioKey); sk != "" {
			if area, ok := existingScenarioAreas[sk]; ok && !slices.Contains(focusAreas, area) {
				return fmt.Errorf("%w: operation %q cannot modify existing scenario %q in unselected focus_area %q", ErrInvalid, op.OperationId, sk, area)
			}
		}
	}
	return nil
}

// filterCrewStateForPreview narrows groups and scenarios to the active focus_areas so dry-run
// rehearsals never fall back to unrelated groups or scenarios from unselected domains.
func filterCrewStateForPreview(
	groups []httpapi.CrewGroup,
	scenarios []httpapi.CrewScenario,
	focusAreas []httpapi.CrewLifeWheelArea,
	targetScenarioKey string,
) ([]httpapi.CrewGroup, []httpapi.CrewScenario) {
	if len(focusAreas) == 0 {
		return groups, scenarios
	}
	filteredScenarios := make([]httpapi.CrewScenario, 0, len(scenarios))
	for _, sc := range scenarios {
		if sc.FocusArea != nil {
			if slices.Contains(focusAreas, *sc.FocusArea) {
				filteredScenarios = append(filteredScenarios, sc)
			}
			continue
		}
		if targetScenarioKey != "" && sc.ScenarioKey == targetScenarioKey {
			filteredScenarios = append(filteredScenarios, sc)
		}
	}
	referencedGroupIDs := make(map[string]struct{}, len(filteredScenarios))
	for _, sc := range filteredScenarios {
		if sc.GroupId != nil {
			referencedGroupIDs[*sc.GroupId] = struct{}{}
		}
	}
	filteredGroups := make([]httpapi.CrewGroup, 0, len(groups))
	for _, g := range groups {
		if g.FocusArea != nil {
			if slices.Contains(focusAreas, *g.FocusArea) {
				filteredGroups = append(filteredGroups, g)
			}
			continue
		}
		if _, ok := referencedGroupIDs[g.Id]; ok {
			filteredGroups = append(filteredGroups, g)
		}
	}
	return filteredGroups, filteredScenarios
}

// SimulateCrewState applies resolved operations strictly in memory onto copies of current groups
// and scenarios. DryRun uses this exact transition logic without writing to PostgreSQL.
func SimulateCrewState(
	currentGroups []httpapi.CrewGroup,
	currentScenarios []httpapi.CrewScenario,
	resolved []ResolvedOperation,
	helpers map[string]HelperRecord,
) ([]httpapi.CrewGroup, []httpapi.CrewScenario) {
	groupsByKey := make(map[string]httpapi.CrewGroup, len(currentGroups))
	groupKeyByID := make(map[string]string, len(currentGroups))
	for _, g := range currentGroups {
		cp := g
		cp.MemberActorIds = append([]string{}, g.MemberActorIds...)
		groupsByKey[g.GroupKey] = cp
		groupKeyByID[g.Id] = g.GroupKey
	}

	scenariosByKey := make(map[string]httpapi.CrewScenario, len(currentScenarios))
	for _, sc := range currentScenarios {
		cp := sc
		cp.Roles = append([]httpapi.CrewScenarioRole{}, sc.Roles...)
		scenariosByKey[sc.ScenarioKey] = cp
	}

	now := time.Now().UTC()
	for _, item := range resolved {
		op := item.Operation
		p := op.Payload
		switch op.Kind {
		case httpapi.CrewOpUpsertGroup:
			gk := derefStr(p.GroupKey)
			g, exists := groupsByKey[gk]
			if !exists {
				g = httpapi.CrewGroup{
					Id:             "sim_grp_" + gk,
					GroupKey:       gk,
					TemplateKind:   op.TemplateLens,
					PurposeSlot:    httpapi.CrewGroupSlotScenarioEntry,
					MemberActorIds: []string{},
					Revision:       1,
					UpdatedAt:      now,
				}
			} else {
				g.Revision++
				g.UpdatedAt = now
			}
			if name := derefStr(p.GroupName); name != "" {
				g.Name = name
			}
			if p.TemplateKind != nil && validEffectiveTemplateKind(*p.TemplateKind) {
				g.TemplateKind = *p.TemplateKind
			}
			if p.PurposeSlot != nil && validPurposeSlot(*p.PurposeSlot) {
				g.PurposeSlot = *p.PurposeSlot
			}
			if p.FocusArea != nil && validLifeWheelArea(*p.FocusArea) {
				area := *p.FocusArea
				g.FocusArea = &area
			}
			if p.MemberActorIds != nil {
				for _, mid := range *p.MemberActorIds {
					if !slices.Contains(g.MemberActorIds, mid) {
						g.MemberActorIds = append(g.MemberActorIds, mid)
					}
				}
			}
			groupsByKey[gk] = g
			groupKeyByID[g.Id] = gk

		case httpapi.CrewOpAssignGroupMember:
			gk := derefStr(p.GroupKey)
			actorID := derefStr(op.TargetActorId)
			g, exists := groupsByKey[gk]
			if !exists {
				name := derefStr(p.GroupName)
				if name == "" {
					name = gk
				}
				slot := httpapi.CrewGroupSlotScenarioEntry
				if p.PurposeSlot != nil && validPurposeSlot(*p.PurposeSlot) {
					slot = *p.PurposeSlot
				}
				g = httpapi.CrewGroup{
					Id:             "sim_grp_" + gk,
					GroupKey:       gk,
					Name:           name,
					TemplateKind:   op.TemplateLens,
					PurposeSlot:    slot,
					FocusArea:      p.FocusArea,
					MemberActorIds: []string{},
					Revision:       1,
					UpdatedAt:      now,
				}
			}
			if !slices.Contains(g.MemberActorIds, actorID) {
				g.MemberActorIds = append(g.MemberActorIds, actorID)
			}
			groupsByKey[gk] = g

		case httpapi.CrewOpRemoveGroupMember:
			gk := derefStr(p.GroupKey)
			actorID := derefStr(op.TargetActorId)
			if g, exists := groupsByKey[gk]; exists {
				next := make([]string, 0, len(g.MemberActorIds))
				for _, mid := range g.MemberActorIds {
					if mid != actorID {
						next = append(next, mid)
					}
				}
				g.MemberActorIds = next
				groupsByKey[gk] = g
			}

		case httpapi.CrewOpUpsertScenario:
			sk := derefStr(p.ScenarioKey)
			sc, exists := scenariosByKey[sk]
			if !exists {
				sc = httpapi.CrewScenario{
					Id:                          "sim_scn_" + sk,
					ScenarioKey:                 sk,
					TemplateKind:                op.TemplateLens,
					SingleHelperDirectPreserved: true,
					Roles:                       []httpapi.CrewScenarioRole{},
					Revision:                    1,
					UpdatedAt:                   now,
				}
			} else {
				sc.Revision++
				sc.UpdatedAt = now
			}
			if name := derefStr(p.ScenarioName); name != "" {
				sc.Name = name
			}
			if p.TemplateKind != nil && validEffectiveTemplateKind(*p.TemplateKind) {
				sc.TemplateKind = *p.TemplateKind
			}
			if p.FocusArea != nil && validLifeWheelArea(*p.FocusArea) {
				area := *p.FocusArea
				sc.FocusArea = &area
			}
			if entry := derefStr(p.EntryAgentActorId); entry != "" {
				sc.EntryAgentActorId = entry
			}
			if gk := derefStr(p.GroupKey); gk != "" {
				if g, ok := groupsByKey[gk]; ok {
					gid := g.Id
					sc.GroupId = &gid
				}
			}
			scenariosByKey[sk] = sc

		case httpapi.CrewOpSetScenarioRole:
			sk := derefStr(p.ScenarioKey)
			actorID := derefStr(op.TargetActorId)
			sc, exists := scenariosByKey[sk]
			if !exists {
				name := derefStr(p.ScenarioName)
				if name == "" {
					name = sk
				}
				entry := derefStr(p.EntryAgentActorId)
				if entry == "" {
					entry = actorID
				}
				sc = httpapi.CrewScenario{
					Id:                          "sim_scn_" + sk,
					ScenarioKey:                 sk,
					Name:                        name,
					TemplateKind:                op.TemplateLens,
					FocusArea:                   p.FocusArea,
					EntryAgentActorId:           entry,
					SingleHelperDirectPreserved: true,
					Roles:                       []httpapi.CrewScenarioRole{},
					Revision:                    1,
					UpdatedAt:                   now,
				}
			} else {
				if entry := derefStr(p.EntryAgentActorId); entry != "" {
					sc.EntryAgentActorId = entry
				}
				if p.FocusArea != nil && validLifeWheelArea(*p.FocusArea) {
					area := *p.FocusArea
					sc.FocusArea = &area
				}
			}
			if gk := derefStr(p.GroupKey); gk != "" {
				if g, ok := groupsByKey[gk]; ok {
					gid := g.Id
					sc.GroupId = &gid
				}
			}
			roleKind := httpapi.CrewRoleSpecialist
			if p.RoleKind != nil && validRoleKind(*p.RoleKind) {
				roleKind = *p.RoleKind
			}
			handoffMode := httpapi.CrewHandoffAskUserFirst
			if p.HandoffMode != nil && validHandoffMode(*p.HandoffMode) {
				handoffMode = *p.HandoffMode
			}
			role := httpapi.CrewScenarioRole{
				ActorId:          actorID,
				DisplayName:      helperDisplayName(actorID, helpers),
				RoleKind:         roleKind,
				Responsibility:   derefStr(p.Responsibility),
				HandoffToActorId: p.HandoffToActorId,
				HandoffMode:      handoffMode,
				Ordinal:          len(sc.Roles),
			}
			replaced := false
			for i := range sc.Roles {
				if sc.Roles[i].ActorId == actorID {
					role.Ordinal = sc.Roles[i].Ordinal
					sc.Roles[i] = role
					replaced = true
					break
				}
			}
			if !replaced {
				sc.Roles = append(sc.Roles, role)
			}
			scenariosByKey[sk] = sc

		case httpapi.CrewOpRemoveScenarioRole:
			sk := derefStr(p.ScenarioKey)
			actorID := derefStr(op.TargetActorId)
			if sc, exists := scenariosByKey[sk]; exists {
				next := make([]httpapi.CrewScenarioRole, 0, len(sc.Roles))
				for _, r := range sc.Roles {
					if r.ActorId != actorID {
						next = append(next, r)
					}
				}
				sc.Roles = next
				scenariosByKey[sk] = sc
			}
		}
	}

	outGroups := make([]httpapi.CrewGroup, 0, len(groupsByKey))
	for _, g := range groupsByKey {
		outGroups = append(outGroups, g)
	}
	sort.Slice(outGroups, func(i, j int) bool { return outGroups[i].GroupKey < outGroups[j].GroupKey })

	outScenarios := make([]httpapi.CrewScenario, 0, len(scenariosByKey))
	for _, sc := range scenariosByKey {
		outScenarios = append(outScenarios, sc)
	}
	sort.Slice(outScenarios, func(i, j int) bool { return outScenarios[i].ScenarioKey < outScenarios[j].ScenarioKey })
	return outGroups, outScenarios
}

// BuildRoutePreview renders a deterministic human-readable route preview for a given crew state.
func BuildRoutePreview(
	groups []httpapi.CrewGroup,
	scenarios []httpapi.CrewScenario,
	targetScenarioKey string,
	helpers map[string]HelperRecord,
) httpapi.CrewRoutePreview {
	var matched *httpapi.CrewScenario
	if targetScenarioKey != "" {
		for i := range scenarios {
			if scenarios[i].ScenarioKey == targetScenarioKey {
				matched = &scenarios[i]
				break
			}
		}
	} else if len(scenarios) == 1 {
		matched = &scenarios[0]
	}
	if matched != nil {
		steps := make([]httpapi.CrewRouteStep, 0, len(matched.Roles)+1)
		if matched.GroupId != nil {
			for _, g := range groups {
				if g.Id == *matched.GroupId {
					steps = append(steps, httpapi.CrewRouteStep{
						Label: clipRunes(fmt.Sprintf("Enter through group %q (%d helpers)", g.Name, len(g.MemberActorIds)), 200),
					})
					break
				}
			}
		}
		orderedRoles := append([]httpapi.CrewScenarioRole{}, matched.Roles...)
		sort.Slice(orderedRoles, func(i, j int) bool {
			if orderedRoles[i].ActorId == matched.EntryAgentActorId {
				return true
			}
			if orderedRoles[j].ActorId == matched.EntryAgentActorId {
				return false
			}
			return orderedRoles[i].Ordinal < orderedRoles[j].Ordinal
		})
		hasEntryRole := false
		for _, role := range orderedRoles {
			if role.ActorId == matched.EntryAgentActorId {
				hasEntryRole = true
				break
			}
		}
		if matched.EntryAgentActorId != "" && !hasEntryRole {
			entryID := matched.EntryAgentActorId
			entryName := helperDisplayName(entryID, helpers)
			steps = append(steps, httpapi.CrewRouteStep{
				ActorId:     &entryID,
				DisplayName: &entryName,
				Label:       clipRunes(fmt.Sprintf("%s receives new %q tasks first", entryName, matched.Name), 200),
			})
		}
		for _, role := range orderedRoles {
			actorID := role.ActorId
			name := role.DisplayName
			if name == "" {
				name = helperDisplayName(actorID, helpers)
			}
			roleKind := role.RoleKind
			handoffMode := role.HandoffMode
			label := fmt.Sprintf("%s (%s): %s", name, roleKind, role.Responsibility)
			if role.HandoffToActorId != nil && *role.HandoffToActorId != "" {
				recipient := helperDisplayName(*role.HandoffToActorId, helpers)
				switch role.HandoffMode {
				case httpapi.CrewHandoffAskUserFirst:
					label += fmt.Sprintf(" -> asks you before passing output to %s", recipient)
				case httpapi.CrewHandoffDirectReport:
					label += fmt.Sprintf(" -> passes only this scenario's deliverable to %s (no extra memory or permissions)", recipient)
				case httpapi.CrewHandoffOnDemand:
					label += fmt.Sprintf(" -> joins on demand to support %s", recipient)
				}
			}
			steps = append(steps, httpapi.CrewRouteStep{
				ActorId:     &actorID,
				DisplayName: &name,
				RoleKind:    &roleKind,
				HandoffMode: &handoffMode,
				Label:       clipRunes(label, 200),
			})
		}
		if len(steps) == 0 {
			entryID := matched.EntryAgentActorId
			entryName := helperDisplayName(entryID, helpers)
			steps = append(steps, httpapi.CrewRouteStep{
				ActorId:     &entryID,
				DisplayName: &entryName,
				Label:       clipRunes(fmt.Sprintf("%s handles %q entry tasks", entryName, matched.Name), 200),
			})
		}
		sk := matched.ScenarioKey
		sn := matched.Name
		return httpapi.CrewRoutePreview{
			Mode:         httpapi.CrewRouteModeCrewScenario,
			ScenarioKey:  &sk,
			ScenarioName: &sn,
			FocusArea:    matched.FocusArea,
			Summary:      clipRunes(fmt.Sprintf("New %q tasks start with %s while direct single-helper Q&A stays unchanged.", matched.Name, helperDisplayName(matched.EntryAgentActorId, helpers)), 280),
			Steps:        steps,
		}
	}

	if targetScenarioKey == "" && len(groups) > 0 {
		g := groups[0]
		return httpapi.CrewRoutePreview{
			Mode:      httpapi.CrewRouteModeSingleHelper,
			FocusArea: g.FocusArea,
			Summary:   clipRunes(fmt.Sprintf("Organized in group %q (%d helpers); direct chats stay single-helper with manual handoff.", g.Name, len(g.MemberActorIds)), 280),
			Steps: []httpapi.CrewRouteStep{
				{Label: clipRunes(fmt.Sprintf("Open group %q and pick a single helper directly", g.Name), 200)},
			},
		}
	}
	return httpapi.CrewRoutePreview{
		Mode:    httpapi.CrewRouteModeManualHandoff,
		Summary: "No active scenario division yet; each helper runs independently in its own chat.",
		Steps: []httpapi.CrewRouteStep{
			{Label: "Ask one helper directly or transfer results manually between helpers"},
		},
	}
}

func cloneProposedOperation(op httpapi.CrewProposedOperation) httpapi.CrewProposedOperation {
	cp := op
	if op.TargetActorId != nil {
		v := *op.TargetActorId
		cp.TargetActorId = &v
	}
	cp.EvidenceIds = append([]string{}, op.EvidenceIds...)
	p := op.Payload
	if p.GroupKey != nil {
		v := *p.GroupKey
		p.GroupKey = &v
	}
	if p.GroupName != nil {
		v := *p.GroupName
		p.GroupName = &v
	}
	if p.PurposeSlot != nil {
		v := *p.PurposeSlot
		p.PurposeSlot = &v
	}
	if p.TemplateKind != nil {
		v := *p.TemplateKind
		p.TemplateKind = &v
	}
	if p.FocusArea != nil {
		v := *p.FocusArea
		p.FocusArea = &v
	}
	if p.MemberActorIds != nil {
		s := append([]string{}, (*p.MemberActorIds)...)
		p.MemberActorIds = &s
	}
	if p.ScenarioKey != nil {
		v := *p.ScenarioKey
		p.ScenarioKey = &v
	}
	if p.ScenarioName != nil {
		v := *p.ScenarioName
		p.ScenarioName = &v
	}
	if p.EntryAgentActorId != nil {
		v := *p.EntryAgentActorId
		p.EntryAgentActorId = &v
	}
	if p.RoleKind != nil {
		v := *p.RoleKind
		p.RoleKind = &v
	}
	if p.Responsibility != nil {
		v := *p.Responsibility
		p.Responsibility = &v
	}
	if p.HandoffToActorId != nil {
		v := *p.HandoffToActorId
		p.HandoffToActorId = &v
	}
	if p.HandoffMode != nil {
		v := *p.HandoffMode
		p.HandoffMode = &v
	}
	cp.Payload = p
	return cp
}

func helperDisplayName(actorID string, helpers map[string]HelperRecord) string {
	if h, ok := helpers[actorID]; ok && strings.TrimSpace(h.DisplayName) != "" {
		return h.DisplayName
	}
	return actorID
}
