package crew

import (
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
)

// BuiltinTemplates returns the three built-in combinable organization lenses.
func BuiltinTemplates() []httpapi.CrewTemplateDefinition {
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
	case httpapi.CrewTemplateByPurpose, httpapi.CrewTemplateExpertPanel, httpapi.CrewTemplateLifeAssistant:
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
		httpapi.CrewTemplateLensLifeAssistant:
		return true
	default:
		return false
	}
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
