package crew

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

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
	if len(suggestion.Operations) > maxCrewOperationsPerSuggestion {
		return nil, fmt.Errorf("%w: suggestion exceeds maximum of %d operations", ErrInvalid, maxCrewOperationsPerSuggestion)
	}
	if len(selectedIDs) > maxCrewOperationsPerSuggestion {
		return nil, fmt.Errorf("%w: selected_operation_ids exceeds maximum of %d operations", ErrInvalid, maxCrewOperationsPerSuggestion)
	}
	if len(overrides) > maxCrewOperationsPerSuggestion {
		return nil, fmt.Errorf("%w: operation_overrides exceeds maximum of %d operations", ErrInvalid, maxCrewOperationsPerSuggestion)
	}
	byID := make(map[string]httpapi.CrewProposedOperation, len(suggestion.Operations))
	indexByID := make(map[string]int, len(suggestion.Operations))
	for i, op := range suggestion.Operations {
		byID[op.OperationId] = op
		indexByID[op.OperationId] = i
	}
	overrideByID := make(map[string]httpapi.CrewOperationOverride, len(overrides))
	for _, ov := range overrides {
		if hasDisallowedControlOrInvalidUTF8(ov.OperationId, false) {
			return nil, fmt.Errorf("%w: override operation_id contains disallowed control characters or invalid UTF-8", ErrInvalid)
		}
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
	explicitEntryOps := make(map[string]bool)
	resolved := make([]ResolvedOperation, 0, len(selectedIDs))
	for _, rawID := range selectedIDs {
		if hasDisallowedControlOrInvalidUTF8(rawID, false) {
			return nil, fmt.Errorf("%w: selected operation_id contains disallowed control characters or invalid UTF-8", ErrInvalid)
		}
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
			entryUpdated, err := applyOperationOverride(&op, ov, helpers)
			if err != nil {
				return nil, err
			}
			if entryUpdated {
				explicitEntryOps[id] = true
			}
		}
		if err := validateOperationTextConstraints(&op, ErrInvalid); err != nil {
			return nil, err
		}
		if err := validateOperationRequiredPayload(&op, ErrInvalid); err != nil {
			return nil, err
		}
		if err := verifyOperationHelpers(op, helpers); err != nil {
			return nil, err
		}
		if err := validateHandoffRecipient(op, ErrInvalid); err != nil {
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
		syncDirectReportDisclosure(&op, helpers)
		resolved = append(resolved, ResolvedOperation{Operation: op})
	}
	// Reject overrides that target unselected or unknown operations so no hidden effect sneaks in.
	for ovID := range overrideByID {
		if _, selected := seenSelected[ovID]; !selected {
			return nil, fmt.Errorf("%w: override targets unselected operation %q", ErrInvalid, ovID)
		}
	}
	// Reject conflicting/duplicate selected operations targeting the same logical entity
	// (e.g. two upsert_scenario ops for the same scenario_key in a historical suggestion, or
	// overrides colliding two role ops onto one helper) instead of silently overwriting or merging.
	selectedOps := make([]httpapi.CrewProposedOperation, len(resolved))
	for i, item := range resolved {
		selectedOps[i] = item.Operation
	}
	if err := validateUniqueOperationTargets(selectedOps, ErrInvalid); err != nil {
		return nil, err
	}
	// Reject conflicting explicit entry_agent_actor_id overrides targeting the same scenario_key
	// across selected operations (e.g., parent vs role or two roles), independent of emission or
	// checkbox order. Identical explicit entries or a single override beating the model default stay valid.
	type explicitEntryChoice struct {
		opID    string
		actorID string
	}
	explicitEntryByScenario := make(map[string]explicitEntryChoice)
	for _, item := range resolved {
		op := item.Operation
		if !isScenarioOperationKind(op.Kind) {
			continue
		}
		if !explicitEntryOps[op.OperationId] {
			continue
		}
		sk := derefStr(op.Payload.ScenarioKey)
		chosen := derefStr(op.Payload.EntryAgentActorId)
		if sk == "" || chosen == "" {
			continue
		}
		if prev, exists := explicitEntryByScenario[sk]; exists && prev.actorID != chosen {
			opA, opB := prev.opID, op.OperationId
			if opA > opB {
				opA, opB = opB, opA
			}
			return nil, fmt.Errorf(
				"%w: conflicting explicit entry_agent_actor_id overrides for scenario %q (operations %q and %q)",
				ErrInvalid, sk, opA, opB,
			)
		}
		explicitEntryByScenario[sk] = explicitEntryChoice{opID: op.OperationId, actorID: chosen}
	}
	// Scenario-level entry_agent_actor_id and group_key belong exclusively to upsert_scenario.
	// Selecting only set_scenario_role must never implicitly change an existing scenario's
	// entry helper or group from raw model payload; only an explicit user EntryAgentActorId
	// override on that role operation may update the entry helper.
	for i := range resolved {
		op := &resolved[i].Operation
		if op.Kind != httpapi.CrewOpSetScenarioRole {
			continue
		}
		op.Payload.GroupKey = nil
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
) (bool, error) {
	explicitEntryUpdated := false
	if ov.TargetActorId != nil {
		actorID := strings.TrimSpace(*ov.TargetActorId)
		switch op.Kind {
		case httpapi.CrewOpUpsertGroup:
			return false, fmt.Errorf("%w: operation %q (%s) does not support target_actor_id override", ErrInvalid, op.OperationId, op.Kind)
		case httpapi.CrewOpUpsertScenario:
			prevTarget := derefStr(op.TargetActorId)
			prevEntry := derefStr(op.Payload.EntryAgentActorId)
			if prevTarget == "" || prevTarget != prevEntry {
				return false, fmt.Errorf("%w: operation %q (%s) does not support target_actor_id override; use entry_agent_actor_id", ErrInvalid, op.OperationId, op.Kind)
			}
			if ov.EntryAgentActorId != nil && strings.TrimSpace(*ov.EntryAgentActorId) != actorID {
				return false, fmt.Errorf("%w: operation %q has conflicting target_actor_id and entry_agent_actor_id overrides", ErrInvalid, op.OperationId)
			}
			if err := requireActiveHelper(actorID, helpers); err != nil {
				return false, err
			}
			op.TargetActorId = &actorID
			copyID := actorID
			op.Payload.EntryAgentActorId = &copyID
			explicitEntryUpdated = true
		default:
			if isRemovalOperationKind(op.Kind) {
				if err := requireOwnerHelperAllowArchived(actorID, helpers); err != nil {
					return false, err
				}
			} else if err := requireActiveHelper(actorID, helpers); err != nil {
				return false, err
			}
			op.TargetActorId = &actorID
			op.TargetLabel = helpers[actorID].DisplayName
		}
	}
	if ov.EntryAgentActorId != nil {
		if op.Kind != httpapi.CrewOpUpsertScenario && op.Kind != httpapi.CrewOpSetScenarioRole {
			return false, fmt.Errorf("%w: operation %q (%s) does not support entry_agent_actor_id override", ErrInvalid, op.OperationId, op.Kind)
		}
		actorID := strings.TrimSpace(*ov.EntryAgentActorId)
		if err := requireActiveHelper(actorID, helpers); err != nil {
			return false, err
		}
		op.Payload.EntryAgentActorId = &actorID
		explicitEntryUpdated = true
	}
	if ov.HandoffToActorId != nil {
		if op.Kind != httpapi.CrewOpSetScenarioRole {
			return false, fmt.Errorf("%w: operation %q (%s) does not support handoff_to_actor_id override", ErrInvalid, op.OperationId, op.Kind)
		}
		actorID := strings.TrimSpace(*ov.HandoffToActorId)
		if err := requireActiveHelper(actorID, helpers); err != nil {
			return false, err
		}
		op.Payload.HandoffToActorId = &actorID
	}
	if ov.GroupName != nil {
		if op.Kind != httpapi.CrewOpUpsertGroup {
			return false, fmt.Errorf("%w: operation %q (%s) does not support group_name override", ErrInvalid, op.OperationId, op.Kind)
		}
		name, err := validateCrewBoundedText(*ov.GroupName, "override group_name", maxCrewNameRunes, false, ErrInvalid)
		if err != nil {
			return false, err
		}
		op.Payload.GroupName = &name
		if op.TargetKind == httpapi.CrewOpTargetGroup {
			op.TargetLabel = name
		}
	}
	if ov.HandoffMode != nil {
		if op.Kind != httpapi.CrewOpSetScenarioRole {
			return false, fmt.Errorf("%w: operation %q (%s) does not support handoff_mode override", ErrInvalid, op.OperationId, op.Kind)
		}
		if !validHandoffMode(*ov.HandoffMode) {
			return false, fmt.Errorf("%w: invalid override handoff_mode", ErrInvalid)
		}
		mode := *ov.HandoffMode
		op.Payload.HandoffMode = &mode
	}
	return explicitEntryUpdated, nil
}

func isRemovalOperationKind(kind httpapi.CrewOperationKind) bool {
	return kind == httpapi.CrewOpRemoveGroupMember || kind == httpapi.CrewOpRemoveScenarioRole
}

func verifyOperationHelpers(op httpapi.CrewProposedOperation, helpers map[string]HelperRecord) error {
	if op.TargetActorId != nil && strings.TrimSpace(*op.TargetActorId) != "" {
		if isRemovalOperationKind(op.Kind) {
			if err := requireOwnerHelperAllowArchived(*op.TargetActorId, helpers); err != nil {
				return err
			}
		} else if err := requireActiveHelper(*op.TargetActorId, helpers); err != nil {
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

func requireOwnerHelperAllowArchived(actorID string, helpers map[string]HelperRecord) error {
	actorID = strings.TrimSpace(actorID)
	if actorID == "" {
		return fmt.Errorf("%w: helper actor_id is required", ErrInvalid)
	}
	rec, ok := helpers[actorID]
	if !ok {
		return wrapConflict(ErrHelperUnavailable, actorID)
	}
	if rec.Status != "active" && rec.Status != "archived" {
		return wrapConflict(ErrHelperUnavailable, rec.DisplayName)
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

// validateUniqueOperationTargets rejects duplicate or conflicting operations targeting
// the same logical entity within one proposal or one selected execution batch, preventing
// a later duplicate from silently overwriting an earlier operation or explicit user override.
// Distinct groups, distinct scenarios, and distinct helpers on the same group/scenario remain valid.
func validateUniqueOperationTargets(ops []httpapi.CrewProposedOperation, baseErr error) error {
	upsertGroups := make(map[string]string)
	upsertScenarios := make(map[string]string)
	groupMembers := make(map[string]string)
	scenarioRoles := make(map[string]string)
	for _, op := range ops {
		switch op.Kind {
		case httpapi.CrewOpUpsertGroup:
			gk := derefStr(op.Payload.GroupKey)
			if gk == "" {
				continue
			}
			if prev, dup := upsertGroups[gk]; dup {
				return fmt.Errorf("%w: duplicate upsert_group for group %q (operations %q and %q)", baseErr, gk, prev, op.OperationId)
			}
			upsertGroups[gk] = op.OperationId
		case httpapi.CrewOpUpsertScenario:
			sk := derefStr(op.Payload.ScenarioKey)
			if sk == "" {
				continue
			}
			if prev, dup := upsertScenarios[sk]; dup {
				return fmt.Errorf("%w: duplicate upsert_scenario for scenario %q (operations %q and %q)", baseErr, sk, prev, op.OperationId)
			}
			upsertScenarios[sk] = op.OperationId
		case httpapi.CrewOpAssignGroupMember, httpapi.CrewOpRemoveGroupMember:
			gk := derefStr(op.Payload.GroupKey)
			actorID := derefStr(op.TargetActorId)
			if gk == "" || actorID == "" {
				continue
			}
			pair := gk + "\x00" + actorID
			if prev, dup := groupMembers[pair]; dup {
				return fmt.Errorf("%w: duplicate or conflicting group member operation for group %q and helper %q (operations %q and %q)", baseErr, gk, actorID, prev, op.OperationId)
			}
			groupMembers[pair] = op.OperationId
		case httpapi.CrewOpSetScenarioRole, httpapi.CrewOpRemoveScenarioRole:
			sk := derefStr(op.Payload.ScenarioKey)
			actorID := derefStr(op.TargetActorId)
			if sk == "" || actorID == "" {
				continue
			}
			pair := sk + "\x00" + actorID
			if prev, dup := scenarioRoles[pair]; dup {
				return fmt.Errorf("%w: duplicate or conflicting scenario role operation for scenario %q and helper %q (operations %q and %q)", baseErr, sk, actorID, prev, op.OperationId)
			}
			scenarioRoles[pair] = op.OperationId
		}
	}
	return nil
}

// validateSelectedOperationDependencies ensures child operations (assign/remove group member
// or set/remove scenario role) never implicitly create an unchecked parent group or scenario.
// Shared identically between DryRun and Apply so rehearsal, receipt, and persistence always agree.
func validateSelectedOperationDependencies(
	suggestion httpapi.CrewSuggestion,
	resolved []ResolvedOperation,
	currentGroups []httpapi.CrewGroup,
	currentScenarios []httpapi.CrewScenario,
) error {
	existingGroups := make(map[string]struct{}, len(currentGroups))
	for _, g := range currentGroups {
		existingGroups[g.GroupKey] = struct{}{}
	}
	existingScenarios := make(map[string]struct{}, len(currentScenarios))
	for _, sc := range currentScenarios {
		existingScenarios[sc.ScenarioKey] = struct{}{}
	}
	selectedGroups := make(map[string]struct{})
	selectedScenarios := make(map[string]struct{})
	for _, item := range resolved {
		switch item.Operation.Kind {
		case httpapi.CrewOpUpsertGroup:
			if gk := derefStr(item.Operation.Payload.GroupKey); gk != "" {
				selectedGroups[gk] = struct{}{}
			}
		case httpapi.CrewOpUpsertScenario:
			if sk := derefStr(item.Operation.Payload.ScenarioKey); sk != "" {
				selectedScenarios[sk] = struct{}{}
			}
		}
	}
	proposedGroupCreators := make(map[string]string)
	proposedScenarioCreators := make(map[string]string)
	for _, op := range suggestion.Operations {
		switch op.Kind {
		case httpapi.CrewOpUpsertGroup:
			if gk := derefStr(op.Payload.GroupKey); gk != "" && proposedGroupCreators[gk] == "" {
				proposedGroupCreators[gk] = op.OperationId
			}
		case httpapi.CrewOpUpsertScenario:
			if sk := derefStr(op.Payload.ScenarioKey); sk != "" && proposedScenarioCreators[sk] == "" {
				proposedScenarioCreators[sk] = op.OperationId
			}
		}
	}
	for _, item := range resolved {
		op := item.Operation
		switch op.Kind {
		case httpapi.CrewOpAssignGroupMember, httpapi.CrewOpRemoveGroupMember:
			gk := derefStr(op.Payload.GroupKey)
			_, exists := existingGroups[gk]
			_, selected := selectedGroups[gk]
			if !exists && !selected {
				if creatorID, ok := proposedGroupCreators[gk]; ok {
					return fmt.Errorf("%w: operation %q requires group %q; also select operation %q", ErrInvalid, op.OperationId, gk, creatorID)
				}
				return fmt.Errorf("%w: operation %q targets non-existent group %q", ErrInvalid, op.OperationId, gk)
			}
		case httpapi.CrewOpSetScenarioRole, httpapi.CrewOpRemoveScenarioRole:
			sk := derefStr(op.Payload.ScenarioKey)
			_, exists := existingScenarios[sk]
			_, selected := selectedScenarios[sk]
			if !exists && !selected {
				if creatorID, ok := proposedScenarioCreators[sk]; ok {
					return fmt.Errorf("%w: operation %q requires scenario %q; also select operation %q", ErrInvalid, op.OperationId, sk, creatorID)
				}
				return fmt.Errorf("%w: operation %q targets non-existent scenario %q", ErrInvalid, op.OperationId, sk)
			}
		}
	}
	return nil
}

func isScenarioOperationKind(kind httpapi.CrewOperationKind) bool {
	return kind == httpapi.CrewOpUpsertScenario ||
		kind == httpapi.CrewOpSetScenarioRole ||
		kind == httpapi.CrewOpRemoveScenarioRole
}

func collectTouchedScenarioKeySet(resolved []ResolvedOperation) map[string]struct{} {
	touched := make(map[string]struct{})
	for _, item := range resolved {
		if !isScenarioOperationKind(item.Operation.Kind) {
			continue
		}
		if sk := derefStr(item.Operation.Payload.ScenarioKey); sk != "" {
			touched[sk] = struct{}{}
		}
	}
	return touched
}

func scenarioHasParticipant(sc httpapi.CrewScenario, actorID string) bool {
	actorID = strings.TrimSpace(actorID)
	if actorID == "" {
		return false
	}
	if sc.EntryAgentActorId == actorID {
		return true
	}
	for _, role := range sc.Roles {
		if role.ActorId == actorID {
			return true
		}
	}
	return false
}

func validateScenarioRoleHandoff(sc httpapi.CrewScenario, role httpapi.CrewScenarioRole, recipientLabel string, baseErr error) error {
	recipientID := derefStr(role.HandoffToActorId)
	if recipientID != "" && recipientID == role.ActorId {
		return fmt.Errorf("%w: handoff_to_actor_id on scenario %q must differ from role helper", baseErr, sc.ScenarioKey)
	}
	if role.HandoffMode != httpapi.CrewHandoffDirectReport {
		return nil
	}
	if recipientID == "" {
		return fmt.Errorf("%w: direct_report role on scenario %q requires a valid distinct recipient", baseErr, sc.ScenarioKey)
	}
	if !scenarioHasParticipant(sc, recipientID) {
		if recipientLabel == "" {
			recipientLabel = recipientID
		}
		return fmt.Errorf(
			"%w: direct_report recipient %q must be the scenario entry helper or hold a role in scenario %q",
			baseErr, recipientLabel, sc.ScenarioKey,
		)
	}
	return nil
}

// buildEffectiveChangesSummary derives a plain-language headline and summary strictly from
// the actual effective operations and final simulated crew state so confirmation previews
// and applied revision receipts never claim handoffs or roles that are not actually configured.
func buildEffectiveChangesSummary(
	resolved []ResolvedOperation,
	simGroups []httpapi.CrewGroup,
	simScenarios []httpapi.CrewScenario,
	helpers map[string]HelperRecord,
) (string, string) {
	if len(resolved) == 0 {
		return "No crew changes selected", "No crew changes will be applied; existing tasks and helpers stay unchanged."
	}
	groupByKey := make(map[string]httpapi.CrewGroup, len(simGroups))
	for _, g := range simGroups {
		groupByKey[g.GroupKey] = g
	}
	scByKey := make(map[string]httpapi.CrewScenario, len(simScenarios))
	for _, sc := range simScenarios {
		scByKey[sc.ScenarioKey] = sc
	}
	touchedScenarios := collectTouchedScenarioKeySet(resolved)
	hasDirectReport := false
	for _, sc := range simScenarios {
		if _, touched := touchedScenarios[sc.ScenarioKey]; !touched {
			continue
		}
		for _, r := range sc.Roles {
			if r.HandoffMode == httpapi.CrewHandoffDirectReport {
				hasDirectReport = true
				break
			}
		}
	}

	clauses := make([]string, 0, len(resolved))
	firstStartsWithUserName := false
	for _, item := range resolved {
		op := item.Operation
		p := op.Payload
		switch op.Kind {
		case httpapi.CrewOpUpsertGroup:
			gk := derefStr(p.GroupKey)
			name := derefStr(p.GroupName)
			members := 0
			if g, ok := groupByKey[gk]; ok {
				name = g.Name
				members = len(g.MemberActorIds)
			}
			if name == "" {
				name = gk
			}
			clauses = append(clauses, fmt.Sprintf("organize group %q (%s)", name, formatHelperCount(members)))
		case httpapi.CrewOpAssignGroupMember:
			gk := derefStr(p.GroupKey)
			gName := gk
			if g, ok := groupByKey[gk]; ok && g.Name != "" {
				gName = g.Name
			}
			clauses = append(clauses, fmt.Sprintf("add %s to %q", helperDisplayNameOrID(derefStr(op.TargetActorId), helpers), gName))
		case httpapi.CrewOpRemoveGroupMember:
			gk := derefStr(p.GroupKey)
			gName := gk
			if g, ok := groupByKey[gk]; ok && g.Name != "" {
				gName = g.Name
			}
			clauses = append(clauses, fmt.Sprintf("remove %s from %q", helperDisplayNameOrID(derefStr(op.TargetActorId), helpers), gName))
		case httpapi.CrewOpUpsertScenario:
			sk := derefStr(p.ScenarioKey)
			scName := derefStr(p.ScenarioName)
			entryID := derefStr(p.EntryAgentActorId)
			roleCount := 0
			if sc, ok := scByKey[sk]; ok {
				scName = sc.Name
				entryID = sc.EntryAgentActorId
				roleCount = len(sc.Roles)
			}
			if scName == "" {
				scName = sk
			}
			entryName := helperDisplayNameOrID(entryID, helpers)
			if roleCount == 0 {
				clauses = append(clauses, fmt.Sprintf("set %s as entry for %q (entry helper only)", entryName, scName))
			} else {
				clauses = append(clauses, fmt.Sprintf("set %s as entry for %q", entryName, scName))
			}
		case httpapi.CrewOpSetScenarioRole:
			sk := derefStr(p.ScenarioKey)
			actorID := derefStr(op.TargetActorId)
			actorName := helperDisplayNameOrID(actorID, helpers)
			scName := sk
			mode := httpapi.CrewHandoffAskUserFirst
			recipientID := derefStr(p.HandoffToActorId)
			if p.HandoffMode != nil {
				mode = *p.HandoffMode
			}
			if sc, ok := scByKey[sk]; ok {
				scName = sc.Name
				for _, r := range sc.Roles {
					if r.ActorId == actorID {
						mode = r.HandoffMode
						recipientID = derefStr(r.HandoffToActorId)
						break
					}
				}
			}
			var clause string
			switch mode {
			case httpapi.CrewHandoffDirectReport:
				clause = fmt.Sprintf("%s reports directly to %s in %q", actorName, helperDisplayNameOrID(recipientID, helpers), scName)
			case httpapi.CrewHandoffOnDemand:
				clause = fmt.Sprintf("%s assists on demand in %q", actorName, scName)
			default:
				if recipientID != "" {
					clause = fmt.Sprintf("%s asks you before passing to %s in %q", actorName, helperDisplayNameOrID(recipientID, helpers), scName)
				} else {
					clause = fmt.Sprintf("%s asks you first in %q", actorName, scName)
				}
			}
			if entryID := derefStr(p.EntryAgentActorId); entryID != "" {
				clause += fmt.Sprintf(" (entry: %s)", helperDisplayNameOrID(entryID, helpers))
			}
			if len(clauses) == 0 {
				firstStartsWithUserName = true
			}
			clauses = append(clauses, clause)
		case httpapi.CrewOpRemoveScenarioRole:
			sk := derefStr(p.ScenarioKey)
			scName := sk
			if sc, ok := scByKey[sk]; ok && sc.Name != "" {
				scName = sc.Name
			}
			clauses = append(clauses, fmt.Sprintf("remove %s from %q", helperDisplayNameOrID(derefStr(op.TargetActorId), helpers), scName))
		}
	}
	joined := strings.Join(clauses, "; ")
	headline := joined
	if !firstStartsWithUserName && len(headline) > 0 {
		r, size := utf8.DecodeRuneInString(headline)
		if r != utf8.RuneError && size > 0 {
			headline = string(unicode.ToUpper(r)) + headline[size:]
		}
	}
	headline = clipRunes(headline, 160)
	var summary string
	if hasDirectReport {
		summary = clipRunes(fmt.Sprintf("Applies only the effective changes: %s. Direct reports pass only this scenario's deliverable; existing tasks stay unchanged.", joined), 600)
	} else {
		summary = clipRunes(fmt.Sprintf("Applies only the effective changes: %s. Existing tasks and all other helpers stay unchanged.", joined), 600)
	}
	return headline, summary
}

func formatHelperCount(count int) string {
	if count == 1 {
		return "1 helper"
	}
	return fmt.Sprintf("%d helpers", count)
}

func helperDisplayNameOrID(actorID string, helpers map[string]HelperRecord) string {
	if name := helperDisplayName(actorID, helpers); name != "" {
		return name
	}
	return actorID
}

// validateTouchedScenariosActive ensures every scenario modified by the selected operations
// ends with active entry, role, and handoff recipient helpers, and that every direct_report
// recipient belongs to the final scenario (entry or named role) so confirmed handoffs remain
// executable without widening permissions.
func validateTouchedScenariosActive(
	resolved []ResolvedOperation,
	simulatedScenarios []httpapi.CrewScenario,
	helpers map[string]HelperRecord,
) error {
	touched := collectTouchedScenarioKeySet(resolved)
	if len(touched) == 0 {
		return nil
	}
	for _, sc := range simulatedScenarios {
		if _, ok := touched[sc.ScenarioKey]; !ok {
			continue
		}
		if err := requireActiveHelper(sc.EntryAgentActorId, helpers); err != nil {
			return err
		}
		for _, role := range sc.Roles {
			if err := requireActiveHelper(role.ActorId, helpers); err != nil {
				return err
			}
			recipientID := derefStr(role.HandoffToActorId)
			if recipientID != "" {
				if err := requireActiveHelper(recipientID, helpers); err != nil {
					return err
				}
			}
			if err := validateScenarioRoleHandoff(sc, role, helperDisplayName(recipientID, helpers), ErrInvalid); err != nil {
				return err
			}
		}
	}
	return nil
}

// ensureOperationsRespectFocusAreas enforces focus_areas boundaries during dry-run and apply:
// every operation must carry a selected focus_area and may never modify or reference an existing
// group or scenario that is untagged (no focus_area) or belongs to an unselected focus_area.
func ensureOperationsRespectFocusAreas(
	resolved []ResolvedOperation,
	focusAreas []httpapi.CrewLifeWheelArea,
	currentGroups []httpapi.CrewGroup,
	currentScenarios []httpapi.CrewScenario,
) error {
	if len(focusAreas) == 0 {
		return nil
	}
	existingGroups := make(map[string]httpapi.CrewGroup, len(currentGroups))
	for _, g := range currentGroups {
		existingGroups[g.GroupKey] = g
	}
	existingScenarios := make(map[string]httpapi.CrewScenario, len(currentScenarios))
	for _, sc := range currentScenarios {
		existingScenarios[sc.ScenarioKey] = sc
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
			if existing, ok := existingGroups[gk]; ok {
				if existing.FocusArea == nil {
					return fmt.Errorf("%w: operation %q cannot reference untagged existing group %q while scoped to focus_areas", ErrInvalid, op.OperationId, gk)
				}
				if !slices.Contains(focusAreas, *existing.FocusArea) {
					return fmt.Errorf("%w: operation %q cannot modify existing group %q in unselected focus_area %q", ErrInvalid, op.OperationId, gk, *existing.FocusArea)
				}
			}
		}
		if sk := derefStr(op.Payload.ScenarioKey); sk != "" {
			if existing, ok := existingScenarios[sk]; ok {
				if existing.FocusArea == nil {
					return fmt.Errorf("%w: operation %q cannot modify untagged existing scenario %q while scoped to focus_areas", ErrInvalid, op.OperationId, sk)
				}
				if !slices.Contains(focusAreas, *existing.FocusArea) {
					return fmt.Errorf("%w: operation %q cannot modify existing scenario %q in unselected focus_area %q", ErrInvalid, op.OperationId, sk, *existing.FocusArea)
				}
			}
		}
	}
	return nil
}

// filterCrewStateForPreview narrows groups and scenarios strictly to the active focus_areas
// so dry-run rehearsals never fall back to untagged or unselected-domain objects.
func filterCrewStateForPreview(
	groups []httpapi.CrewGroup,
	scenarios []httpapi.CrewScenario,
	focusAreas []httpapi.CrewLifeWheelArea,
	_ string,
) ([]httpapi.CrewGroup, []httpapi.CrewScenario) {
	if len(focusAreas) == 0 {
		return groups, scenarios
	}
	filteredScenarios := make([]httpapi.CrewScenario, 0, len(scenarios))
	for _, sc := range scenarios {
		if sc.FocusArea != nil && slices.Contains(focusAreas, *sc.FocusArea) {
			filteredScenarios = append(filteredScenarios, sc)
		}
	}
	filteredGroups := make([]httpapi.CrewGroup, 0, len(groups))
	for _, g := range groups {
		if g.FocusArea != nil && slices.Contains(focusAreas, *g.FocusArea) {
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
				continue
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
				continue
			}
			if entry := derefStr(p.EntryAgentActorId); entry != "" {
				sc.EntryAgentActorId = entry
			}
			if p.FocusArea != nil && validLifeWheelArea(*p.FocusArea) {
				area := *p.FocusArea
				sc.FocusArea = &area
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
						Label: clipRunes(fmt.Sprintf("Enter through group %q (%s)", g.Name, formatHelperCount(len(g.MemberActorIds))), 200),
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
			baseLabel := fmt.Sprintf("%s (%s): %s", name, roleKind, role.Responsibility)
			stepLabel := clipRunes(baseLabel, 200)
			var disclosure *httpapi.CrewDirectReportDisclosure
			if role.HandoffToActorId != nil && *role.HandoffToActorId != "" {
				recipientID := *role.HandoffToActorId
				recipient := helperDisplayName(recipientID, helpers)
				switch role.HandoffMode {
				case httpapi.CrewHandoffAskUserFirst:
					stepLabel = clipWithSuffix(baseLabel, fmt.Sprintf(" -> asks you before passing output to %s", recipient), 200)
				case httpapi.CrewHandoffDirectReport:
					disclosure = &httpapi.CrewDirectReportDisclosure{
						SenderActorId:        actorID,
						SenderDisplayName:    name,
						RecipientActorId:     recipientID,
						RecipientDisplayName: recipient,
						ContentScope:         DirectReportBoundedContentScope,
					}
					stepLabel = clipWithSuffix(baseLabel, fmt.Sprintf(" -> direct report to %s (%s)", recipient, DirectReportBoundedContentScope), 200)
				case httpapi.CrewHandoffOnDemand:
					stepLabel = clipWithSuffix(baseLabel, fmt.Sprintf(" -> joins on demand to support %s", recipient), 200)
				}
			}
			steps = append(steps, httpapi.CrewRouteStep{
				ActorId:                &actorID,
				DisplayName:            &name,
				RoleKind:               &roleKind,
				HandoffMode:            &handoffMode,
				Label:                  stepLabel,
				DirectReportDisclosure: disclosure,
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
			Summary:   clipRunes(fmt.Sprintf("Organized in group %q (%s); direct chats stay single-helper with manual handoff.", g.Name, formatHelperCount(len(g.MemberActorIds))), 280),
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
	if op.DirectReportDisclosure != nil {
		d := *op.DirectReportDisclosure
		cp.DirectReportDisclosure = &d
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
