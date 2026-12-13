package crew

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func loadActiveGroupsAndScenarios(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID string,
) ([]httpapi.CrewGroup, []httpapi.CrewScenario, error) {
	groupRows, err := queries.ListActiveCrewGroups(ctx, store.ListActiveCrewGroupsParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, nil, err
	}
	memberRows, err := queries.ListCrewGroupMembersByOwner(ctx, store.ListCrewGroupMembersByOwnerParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, nil, err
	}
	membersByGroup := make(map[string][]string)
	for _, m := range memberRows {
		membersByGroup[m.GroupID] = append(membersByGroup[m.GroupID], m.AgentActorID)
	}
	groups := make([]httpapi.CrewGroup, 0, len(groupRows))
	for _, g := range groupRows {
		mems := membersByGroup[g.ID]
		if mems == nil {
			mems = []string{}
		}
		groups = append(groups, httpapi.CrewGroup{
			Id:             g.ID,
			GroupKey:       g.GroupKey,
			Name:           g.Name,
			TemplateKind:   httpapi.CrewEffectiveTemplateKind(g.TemplateKind),
			PurposeSlot:    httpapi.CrewGroupPurposeSlot(g.PurposeSlot),
			FocusArea:      focusAreaPtrFromString(g.FocusArea),
			MemberActorIds: mems,
			Revision:       g.Revision,
			UpdatedAt:      g.UpdatedAt.Time.UTC(),
		})
	}

	scRows, err := queries.ListActiveCrewScenarios(ctx, store.ListActiveCrewScenariosParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, nil, err
	}
	roleRows, err := queries.ListCrewScenarioRolesByOwner(ctx, store.ListCrewScenarioRolesByOwnerParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, nil, err
	}
	rolesByScenario := make(map[string][]httpapi.CrewScenarioRole)
	for _, r := range roleRows {
		role := httpapi.CrewScenarioRole{
			ActorId:        r.AgentActorID,
			DisplayName:    r.DisplayName,
			RoleKind:       httpapi.CrewRoleKind(r.RoleKind),
			Responsibility: r.Responsibility,
			HandoffMode:    httpapi.CrewHandoffMode(r.HandoffMode),
			Ordinal:        int(r.Ordinal),
		}
		if r.HandoffToActorID.Valid && r.HandoffToActorID.String != "" {
			ht := r.HandoffToActorID.String
			role.HandoffToActorId = &ht
		}
		rolesByScenario[r.ScenarioID] = append(rolesByScenario[r.ScenarioID], role)
	}
	scenarios := make([]httpapi.CrewScenario, 0, len(scRows))
	for _, sc := range scRows {
		roles := rolesByScenario[sc.ID]
		if roles == nil {
			roles = []httpapi.CrewScenarioRole{}
		}
		item := httpapi.CrewScenario{
			Id:                          sc.ID,
			ScenarioKey:                 sc.ScenarioKey,
			Name:                        sc.Name,
			TemplateKind:                httpapi.CrewEffectiveTemplateKind(sc.TemplateKind),
			FocusArea:                   focusAreaPtrFromString(sc.FocusArea),
			EntryAgentActorId:           sc.EntryAgentActorID,
			SingleHelperDirectPreserved: sc.SingleHelperDirectPreserved,
			Roles:                       roles,
			Revision:                    sc.Revision,
			UpdatedAt:                   sc.UpdatedAt.Time.UTC(),
		}
		if sc.GroupID.Valid && sc.GroupID.String != "" {
			gid := sc.GroupID.String
			item.GroupId = &gid
		}
		scenarios = append(scenarios, item)
	}
	sort.Slice(groups, func(i, j int) bool { return groups[i].GroupKey < groups[j].GroupKey })
	sort.Slice(scenarios, func(i, j int) bool { return scenarios[i].ScenarioKey < scenarios[j].ScenarioKey })
	return groups, scenarios, nil
}

type storedSuggestionPayload struct {
	Headline              string                           `json:"headline"`
	Summary               string                           `json:"summary"`
	WarmNote              string                           `json:"warm_note,omitempty"`
	UncertaintyNote       string                           `json:"uncertainty_note,omitempty"`
	ClarifyingQuestion    string                           `json:"clarifying_question,omitempty"`
	SuggestedFocusPrompts []string                         `json:"suggested_focus_prompts,omitempty"`
	Facts                 []httpapi.CrewFact               `json:"facts"`
	Bottlenecks           []httpapi.CrewBottleneck         `json:"bottlenecks"`
	Operations            []httpapi.CrewProposedOperation  `json:"operations"`
	EvidenceItems         []httpapi.CrewEvidenceItem       `json:"evidence_items"`
	DryRunExample         *httpapi.CrewDryRunExample       `json:"dry_run_example,omitempty"`
	OutOfScopeFollowups   []httpapi.CrewOutOfScopeFollowup `json:"out_of_scope_followups"`
	DiagnosisRequestToken int64                            `json:"diagnosis_request_token,omitempty"`
	DiagnosisOwnerSeq     int64                            `json:"diagnosis_owner_seq,omitempty"`
}

func encodeSuggestionPayload(draft DiagnosisDraft, evidenceItems []httpapi.CrewEvidenceItem, ownerSeq int64) ([]byte, error) {
	if evidenceItems == nil {
		evidenceItems = []httpapi.CrewEvidenceItem{}
	}
	payload := storedSuggestionPayload{
		Headline:              draft.Headline,
		Summary:               draft.Summary,
		WarmNote:              draft.WarmNote,
		UncertaintyNote:       draft.UncertaintyNote,
		ClarifyingQuestion:    draft.ClarifyingQuestion,
		SuggestedFocusPrompts: draft.SuggestedFocusPrompts,
		Facts:                 draft.Facts,
		Bottlenecks:           draft.Bottlenecks,
		Operations:            draft.Operations,
		EvidenceItems:         evidenceItems,
		DryRunExample:         draft.DryRunExample,
		OutOfScopeFollowups:   draft.OutOfScopeFollowups,
		DiagnosisOwnerSeq:     ownerSeq,
	}
	return json.Marshal(payload)
}

func decodeSuggestionRow(
	row store.CrewSuggestion,
	currentStateVersion int64,
	helpers map[string]HelperRecord,
	now time.Time,
) (httpapi.CrewSuggestion, error) {
	var p storedSuggestionPayload
	if err := json.Unmarshal(row.PayloadJson, &p); err != nil {
		return httpapi.CrewSuggestion{}, err
	}
	if p.Facts == nil {
		p.Facts = []httpapi.CrewFact{}
	}
	if p.Bottlenecks == nil {
		p.Bottlenecks = []httpapi.CrewBottleneck{}
	}
	if p.Operations == nil {
		p.Operations = []httpapi.CrewProposedOperation{}
	}
	if p.EvidenceItems == nil {
		p.EvidenceItems = []httpapi.CrewEvidenceItem{}
	}
	if p.OutOfScopeFollowups == nil {
		p.OutOfScopeFollowups = []httpapi.CrewOutOfScopeFollowup{}
	}
	if helpers != nil {
		for i := range p.Operations {
			syncDirectReportDisclosure(&p.Operations[i], helpers)
		}
	}
	status := httpapi.CrewSuggestionStatus(row.Status)
	stale := false
	var staleReason *string
	if status == httpapi.CrewSuggestionStatusProposed || status == httpapi.CrewSuggestionStatusSnoozed {
		if now.After(row.ExpiresAt.Time) {
			status = httpapi.CrewSuggestionStatusExpired
			stale = true
			r := "expired"
			staleReason = &r
		} else if row.BaseCrewVersion != currentStateVersion {
			stale = true
			r := "crew_version_changed"
			staleReason = &r
		} else if helpers != nil {
			for _, op := range p.Operations {
				if err := verifyOperationHelpers(op, helpers); err != nil {
					stale = true
					r := "helper_unavailable"
					if errors.Is(err, ErrHelperArchived) {
						r = "helper_archived"
					}
					staleReason = &r
					break
				}
			}
		}
	}

	model := httpapi.CrewSuggestion{
		Id:                  row.ID,
		Origin:              httpapi.CrewSuggestionOrigin(row.Origin),
		Status:              status,
		Verdict:             httpapi.CrewDiagnosisVerdict(row.Verdict),
		TemplateLens:        httpapi.CrewTemplateLens(row.TemplateLens),
		RecommendedTemplate: httpapi.CrewEffectiveTemplateKind(row.RecommendedTemplate),
		MatterKey:           row.MatterKey,
		BaseCrewVersion:     row.BaseCrewVersion,
		Headline:            p.Headline,
		Summary:             p.Summary,
		Facts:               p.Facts,
		Bottlenecks:         p.Bottlenecks,
		Operations:          p.Operations,
		EvidenceItems:       p.EvidenceItems,
		DryRunExample:       p.DryRunExample,
		UnchangedGuarantees: DefaultUnchangedGuarantees(),
		OutOfScopeFollowups: p.OutOfScopeFollowups,
		Stale:               stale,
		StaleReason:         staleReason,
		CreatedAt:           row.CreatedAt.Time.UTC(),
		ExpiresAt:           row.ExpiresAt.Time.UTC(),
	}
	if len(row.FocusAreas) > 0 {
		areas := parseFocusAreasFromStrings(row.FocusAreas)
		if len(areas) > 0 {
			model.FocusAreas = &areas
		}
	}
	if p.WarmNote != "" {
		v := p.WarmNote
		model.WarmNote = &v
	}
	if p.UncertaintyNote != "" {
		v := p.UncertaintyNote
		model.UncertaintyNote = &v
	}
	if p.ClarifyingQuestion != "" {
		v := p.ClarifyingQuestion
		model.ClarifyingQuestion = &v
	}
	if len(p.SuggestedFocusPrompts) > 0 {
		v := append([]string{}, p.SuggestedFocusPrompts...)
		model.SuggestedFocusPrompts = &v
	}
	if row.ModelUsed != "" {
		v := row.ModelUsed
		model.ModelUsed = &v
	}
	if row.SnoozedUntil.Valid {
		t := row.SnoozedUntil.Time.UTC()
		model.SnoozedUntil = &t
	}
	if row.AppliedRevisionID.Valid && row.AppliedRevisionID.String != "" {
		v := row.AppliedRevisionID.String
		model.AppliedRevisionId = &v
	}
	return model, nil
}

// markSuggestionStaleFromScenarios flags open proposals whose touched scenarios currently
// retain an archived or unavailable entry helper, role helper, or handoff recipient even
// when that archived helper is not explicitly named on the operation payload.
func markSuggestionStaleFromScenarios(
	sug *httpapi.CrewSuggestion,
	currentGroups []httpapi.CrewGroup,
	currentScenarios []httpapi.CrewScenario,
	helpers map[string]HelperRecord,
) {
	if sug == nil || sug.Stale || sug.Verdict != httpapi.CrewVerdictPropose || len(sug.Operations) == 0 {
		return
	}
	if sug.Status != httpapi.CrewSuggestionStatusProposed && sug.Status != httpapi.CrewSuggestionStatusSnoozed {
		return
	}
	allIDs := make([]string, 0, len(sug.Operations))
	for _, op := range sug.Operations {
		allIDs = append(allIDs, op.OperationId)
	}
	resolved, err := ResolveSelectedOperations(*sug, allIDs, nil, helpers)
	if err != nil {
		setSuggestionStaleFromErr(sug, err)
		return
	}
	_, simScenarios := SimulateCrewState(currentGroups, currentScenarios, resolved, helpers)
	setSuggestionStaleFromErr(sug, validateTouchedScenariosActive(resolved, simScenarios, helpers))
}

func setSuggestionStaleFromErr(sug *httpapi.CrewSuggestion, err error) {
	if errors.Is(err, ErrHelperArchived) {
		sug.Stale = true
		r := "helper_archived"
		sug.StaleReason = &r
	} else if errors.Is(err, ErrHelperUnavailable) {
		sug.Stale = true
		r := "helper_unavailable"
		sug.StaleReason = &r
	}
}

func projectPreferences(state store.CrewOwnerState) httpapi.CrewPreferences {
	preferred := make([]httpapi.CrewTemplateKind, 0, len(state.PreferredTemplates))
	for _, t := range state.PreferredTemplates {
		tk := httpapi.CrewTemplateKind(t)
		if validTemplateKind(tk) {
			preferred = append(preferred, tk)
		}
	}
	prefs := httpapi.CrewPreferences{
		ProactiveEnabled:   state.ProactiveEnabled,
		PreferredTemplates: preferred,
		DeclinedMatterKeys: nonNilStrings(state.DeclinedMatterKeys),
		UpdatedAt:          state.UpdatedAt.Time.UTC(),
	}
	if state.SnoozedUntil.Valid {
		t := state.SnoozedUntil.Time.UTC()
		prefs.SnoozedUntil = &t
	}
	return prefs
}

func mergeHelperMaps(a, b map[string]HelperRecord) map[string]HelperRecord {
	out := make(map[string]HelperRecord, len(a)+len(b))
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}

func appendUniqueBounded(slice []string, value string, maxLen int) []string {
	value = strings.TrimSpace(value)
	out := nonNilStrings(slice)
	if value == "" || slices.Contains(out, value) {
		return out
	}
	out = append(out, value)
	if len(out) > maxLen {
		out = out[len(out)-maxLen:]
	}
	return out
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return append([]string{}, in...)
}
