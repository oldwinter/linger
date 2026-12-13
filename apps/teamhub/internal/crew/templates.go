package crew

import (
	"fmt"
	"slices"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// DefaultWindowDays is the default rolling evidence window for crew diagnosis.
	DefaultWindowDays = 28
	// MinWindowDays is the minimum allowed diagnosis evidence window in days.
	MinWindowDays = 7
	// MaxWindowDays is the maximum allowed diagnosis evidence window in days.
	MaxWindowDays = 90
	// DefaultSuggestionTTLHours is how long a diagnosis proposal remains confirmable.
	DefaultSuggestionTTLHours = 24 * 7
	// DefaultSnoozeHours is the default snooze interval when the user clicks not now.
	DefaultSnoozeHours = 24 * 7
	// MinimumReviewComparableTasks is the threshold before retrospective review claims readiness.
	MinimumReviewComparableTasks = 2
	// MaxPreferredTemplates matches the four built-in combinable templates.
	MaxPreferredTemplates = 4
)

// DefaultLifeWheelAreas returns the canonical eight life_wheel focus domains in display order.
func DefaultLifeWheelAreas() []httpapi.CrewLifeWheelArea {
	return []httpapi.CrewLifeWheelArea{
		httpapi.CrewLifeWheelAreaHealth,
		httpapi.CrewLifeWheelAreaCareer,
		httpapi.CrewLifeWheelAreaFinances,
		httpapi.CrewLifeWheelAreaGrowth,
		httpapi.CrewLifeWheelAreaFamily,
		httpapi.CrewLifeWheelAreaIntimacy,
		httpapi.CrewLifeWheelAreaFriends,
		httpapi.CrewLifeWheelAreaLeisure,
	}
}

// BuiltinTemplates returns the four built-in combinable organization lenses.
func BuiltinTemplates() []httpapi.CrewTemplateDefinition {
	wheelAreas := DefaultLifeWheelAreas()
	return []httpapi.CrewTemplateDefinition{
		{
			Id:         httpapi.CrewTemplateByPurpose,
			LabelKey:   "crew.template.by_purpose.label",
			SummaryKey: "crew.template.by_purpose.summary",
			Combinable: true,
		},
		{
			Id:         httpapi.CrewTemplateExpertPanel,
			LabelKey:   "crew.template.expert_panel.label",
			SummaryKey: "crew.template.expert_panel.summary",
			Combinable: true,
		},
		{
			Id:         httpapi.CrewTemplateLifeAssistant,
			LabelKey:   "crew.template.life_assistant.label",
			SummaryKey: "crew.template.life_assistant.summary",
			Combinable: true,
		},
		{
			Id:                httpapi.CrewTemplateLifeWheel,
			LabelKey:          "crew.template.life_wheel.label",
			SummaryKey:        "crew.template.life_wheel.summary",
			Combinable:        true,
			DefaultFocusAreas: &wheelAreas,
		},
	}
}

// DefaultUnchangedGuarantees returns the invariant guarantees always upheld by Crew changes.
func DefaultUnchangedGuarantees() []httpapi.CrewUnchangedGuarantee {
	return []httpapi.CrewUnchangedGuarantee{
		{Code: httpapi.CrewGuaranteeHistoryPreserved},
		{Code: httpapi.CrewGuaranteeMemoryIsolated},
		{Code: httpapi.CrewGuaranteePermissionsUnchanged},
		{Code: httpapi.CrewGuaranteeRoutinesUnchanged},
		{Code: httpapi.CrewGuaranteeActiveTasksUnchanged},
		{Code: httpapi.CrewGuaranteeSingleHelperDirectPreserved},
		{Code: httpapi.CrewGuaranteeNoGroupChatCreated},
	}
}

func validTemplateKind(kind httpapi.CrewTemplateKind) bool {
	switch kind {
	case httpapi.CrewTemplateByPurpose,
		httpapi.CrewTemplateExpertPanel,
		httpapi.CrewTemplateLifeAssistant,
		httpapi.CrewTemplateLifeWheel:
		return true
	default:
		return false
	}
}

func validEffectiveTemplateKind(kind httpapi.CrewEffectiveTemplateKind) bool {
	switch kind {
	case httpapi.CrewEffectiveTemplateByPurpose,
		httpapi.CrewEffectiveTemplateExpertPanel,
		httpapi.CrewEffectiveTemplateLifeAssistant,
		httpapi.CrewEffectiveTemplateLifeWheel,
		httpapi.CrewEffectiveTemplateMixed:
		return true
	default:
		return false
	}
}

func validTemplateLens(lens httpapi.CrewTemplateLens) bool {
	switch lens {
	case httpapi.CrewTemplateLensAuto,
		httpapi.CrewTemplateLensByPurpose,
		httpapi.CrewTemplateLensExpertPanel,
		httpapi.CrewTemplateLensLifeAssistant,
		httpapi.CrewTemplateLensLifeWheel:
		return true
	default:
		return false
	}
}

func validLifeWheelArea(area httpapi.CrewLifeWheelArea) bool {
	switch area {
	case httpapi.CrewLifeWheelAreaHealth,
		httpapi.CrewLifeWheelAreaCareer,
		httpapi.CrewLifeWheelAreaFinances,
		httpapi.CrewLifeWheelAreaGrowth,
		httpapi.CrewLifeWheelAreaFamily,
		httpapi.CrewLifeWheelAreaIntimacy,
		httpapi.CrewLifeWheelAreaFriends,
		httpapi.CrewLifeWheelAreaLeisure:
		return true
	default:
		return false
	}
}

func normalizeFocusAreas(raw *[]httpapi.CrewLifeWheelArea) ([]httpapi.CrewLifeWheelArea, error) {
	if raw == nil || len(*raw) == 0 {
		return nil, nil
	}
	if len(*raw) > 8 {
		return nil, fmt.Errorf("%w: focus_areas accepts at most 8 areas", ErrInvalid)
	}
	out := make([]httpapi.CrewLifeWheelArea, 0, len(*raw))
	for _, area := range *raw {
		if !validLifeWheelArea(area) {
			return nil, fmt.Errorf("%w: invalid focus_area %q", ErrInvalid, area)
		}
		if !slices.Contains(out, area) {
			out = append(out, area)
		}
	}
	return out, nil
}

func focusAreaStrings(areas []httpapi.CrewLifeWheelArea) []string {
	if len(areas) == 0 {
		return []string{}
	}
	out := make([]string, len(areas))
	for i, a := range areas {
		out[i] = string(a)
	}
	return out
}

func parseFocusAreasFromStrings(raw []string) []httpapi.CrewLifeWheelArea {
	if len(raw) == 0 {
		return nil
	}
	out := make([]httpapi.CrewLifeWheelArea, 0, len(raw))
	for _, s := range raw {
		area := httpapi.CrewLifeWheelArea(s)
		if validLifeWheelArea(area) && !slices.Contains(out, area) {
			out = append(out, area)
		}
	}
	return out
}

func focusAreaPtrFromString(raw string) *httpapi.CrewLifeWheelArea {
	area := httpapi.CrewLifeWheelArea(raw)
	if !validLifeWheelArea(area) {
		return nil
	}
	return &area
}

func focusAreaString(ptr *httpapi.CrewLifeWheelArea) string {
	if ptr == nil || !validLifeWheelArea(*ptr) {
		return ""
	}
	return string(*ptr)
}

func validPurposeSlot(slot httpapi.CrewGroupPurposeSlot) bool {
	switch slot {
	case httpapi.CrewGroupSlotOneTimeGoal,
		httpapi.CrewGroupSlotOngoingHelp,
		httpapi.CrewGroupSlotOnDemandQA,
		httpapi.CrewGroupSlotFinishedShelf,
		httpapi.CrewGroupSlotScenarioEntry:
		return true
	default:
		return false
	}
}

func validRoleKind(kind httpapi.CrewRoleKind) bool {
	switch kind {
	case httpapi.CrewRoleCoordinator,
		httpapi.CrewRoleSpecialist,
		httpapi.CrewRoleReviewer,
		httpapi.CrewRoleReference:
		return true
	default:
		return false
	}
}

func validHandoffMode(mode httpapi.CrewHandoffMode) bool {
	switch mode {
	case httpapi.CrewHandoffAskUserFirst,
		httpapi.CrewHandoffDirectReport,
		httpapi.CrewHandoffOnDemand:
		return true
	default:
		return false
	}
}

func validOperationKind(kind httpapi.CrewOperationKind) bool {
	switch kind {
	case httpapi.CrewOpUpsertGroup,
		httpapi.CrewOpAssignGroupMember,
		httpapi.CrewOpRemoveGroupMember,
		httpapi.CrewOpUpsertScenario,
		httpapi.CrewOpSetScenarioRole,
		httpapi.CrewOpRemoveScenarioRole:
		return true
	default:
		return false
	}
}
