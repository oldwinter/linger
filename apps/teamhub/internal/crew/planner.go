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
	for _, op := range suggestion.Operations {
		byID[op.OperationId] = op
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
		if ov, hasOverride := overrideByID[id]; hasOverride {
			if err := applyOperationOverride(&op, ov, helpers); err != nil {
				return nil, err
			}
		}
		if err := verifyOperationHelpersActive(op, helpers); err != nil {
			return nil, err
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
	return resolved, nil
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
					EntryAgentActorId:           entry,
					SingleHelperDirectPreserved: true,
					Roles:                       []httpapi.CrewScenarioRole{},
					Revision:                    1,
					UpdatedAt:                   now,
				}
			} else if entry := derefStr(p.EntryAgentActorId); entry != "" {
				sc.EntryAgentActorId = entry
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
	}
	if matched == nil && len(scenarios) == 1 {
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
			Summary:      clipRunes(fmt.Sprintf("New %q tasks start with %s while direct single-helper Q&A stays unchanged.", matched.Name, helperDisplayName(matched.EntryAgentActorId, helpers)), 280),
			Steps:        steps,
		}
	}

	if len(groups) > 0 {
		g := groups[0]
		return httpapi.CrewRoutePreview{
			Mode:    httpapi.CrewRouteModeSingleHelper,
			Summary: clipRunes(fmt.Sprintf("Organized in group %q (%d helpers); direct chats stay single-helper with manual handoff.", g.Name, len(g.MemberActorIds)), 280),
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
