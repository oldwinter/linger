package lookaround

import (
	"encoding/json"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func scheduleSpecFromRow(row store.AgentLookAroundConfig) ScheduleSpec {
	return ScheduleSpec{
		CadencePreset:    row.CadencePreset,
		IntervalHours:    int(row.IntervalHours),
		WeekdaysOnly:     row.WeekdaysOnly,
		ActiveHoursStart: int(row.ActiveHoursStart),
		ActiveHoursEnd:   int(row.ActiveHoursEnd),
		Timezone:         row.Timezone,
	}
}

func externalLinkKindForCategory(category string) string {
	switch category {
	case "pr_review":
		return "pr"
	case "issue_triage":
		return "issue"
	default:
		return "url"
	}
}

func defaultPublicConfig(agentActorID string) httpapi.AgentLookAroundConfig {
	return httpapi.AgentLookAroundConfig{
		AgentActorId:             agentActorID,
		Enabled:                  false,
		CadencePreset:            httpapi.LookAroundCadencePreset(DefaultCadencePreset),
		IntervalHours:            DefaultIntervalHours,
		WeekdaysOnly:             true,
		ActiveHoursStart:         DefaultActiveHoursStart,
		ActiveHoursEnd:           DefaultActiveHoursEnd,
		Timezone:                 DefaultTimezone,
		MaxDurationSec:           DefaultMaxDurationSec,
		MaxActiveSuggestions:     DefaultMaxActiveSuggestions,
		FeaturedSuggestionsLimit: DefaultFeaturedSuggestionsLimit,
		ConsecutiveFailures:      0,
		ScopeRepos:               []string{},
		ScopeChannels:            []string{},
		PolicyMode:               httpapi.AgentLookAroundConfigPolicyMode(PolicyModeReadOnlySweep),
		LastStatus:               httpapi.LookAroundLastStatusIdle,
	}
}

func projectPublicConfig(row store.AgentLookAroundConfig) httpapi.AgentLookAroundConfig {
	out := httpapi.AgentLookAroundConfig{
		AgentActorId:             row.AgentActorID,
		Enabled:                  row.Enabled,
		CadencePreset:            httpapi.LookAroundCadencePreset(row.CadencePreset),
		IntervalHours:            int(row.IntervalHours),
		WeekdaysOnly:             row.WeekdaysOnly,
		ActiveHoursStart:         int(row.ActiveHoursStart),
		ActiveHoursEnd:           int(row.ActiveHoursEnd),
		Timezone:                 row.Timezone,
		MaxDurationSec:           int(row.MaxDurationSec),
		MaxActiveSuggestions:     int(row.MaxActiveSuggestions),
		FeaturedSuggestionsLimit: int(row.FeaturedSuggestionsLimit),
		ConsecutiveFailures:      int(row.ConsecutiveFailures),
		ScopeRepos:               decodeStringSlice(row.ScopeReposJson),
		ScopeChannels:            decodeStringSlice(row.ScopeChannelsJson),
		PolicyMode:               httpapi.AgentLookAroundConfigPolicyMode(PolicyModeReadOnlySweep),
		LastStatus:               httpapi.LookAroundLastStatus(row.LastStatus),
	}
	if row.AutoDisabledAt.Valid {
		ts := row.AutoDisabledAt.Time.UTC()
		out.AutoDisabledAt = &ts
	}
	if row.AutoDisabledReason != "" {
		reason := row.AutoDisabledReason
		out.AutoDisabledReason = &reason
	}
	if row.FocusPrompt.Valid && strings.TrimSpace(row.FocusPrompt.String) != "" {
		focus := row.FocusPrompt.String
		out.FocusPrompt = &focus
	}
	if row.NextRunAt.Valid {
		ts := row.NextRunAt.Time.UTC()
		out.NextRunAt = &ts
	}
	if row.LastRunAt.Valid {
		ts := row.LastRunAt.Time.UTC()
		out.LastRunAt = &ts
	}
	if row.LastError != "" {
		errText := row.LastError
		out.LastError = &errText
	}
	if row.CreatedAt.Valid {
		ts := row.CreatedAt.Time.UTC()
		out.CreatedAt = &ts
	}
	if row.UpdatedAt.Valid {
		ts := row.UpdatedAt.Time.UTC()
		out.UpdatedAt = &ts
	}
	return out
}

func projectPublicSuggestion(row store.AgentSuggestion) httpapi.AgentLookAroundSuggestion {
	out := httpapi.AgentLookAroundSuggestion{
		Id:           row.ID,
		AgentActorId: row.AgentActorID,
		Title:        row.Title,
		Summary:      row.Summary,
		Rationale:    row.Rationale,
		Category:     httpapi.LookAroundSuggestionCategory(row.Category),
		Priority:     httpapi.LookAroundSuggestionPriority(row.Priority),
		DedupeKey:    row.DedupeKey,
		Status:       httpapi.LookAroundSuggestionStatus(row.Status),
		CreatedAt:    row.CreatedAt.Time.UTC(),
		UpdatedAt:    row.UpdatedAt.Time.UTC(),
	}
	if row.SourceUrl.Valid && row.SourceUrl.String != "" {
		u := row.SourceUrl.String
		out.SourceUrl = &u
	}
	if row.SnoozedUntil.Valid {
		ts := row.SnoozedUntil.Time.UTC()
		out.SnoozedUntil = &ts
	}
	if row.PromotedWorkItemID.Valid && row.PromotedWorkItemID.String != "" {
		id := row.PromotedWorkItemID.String
		out.PromotedWorkItemId = &id
	}
	return out
}

func projectAgentConfigFromPublic(cfg httpapi.AgentLookAroundConfig) api.AgentLookAroundConfig {
	return api.AgentLookAroundConfig{
		AgentActorId:             cfg.AgentActorId,
		Enabled:                  cfg.Enabled,
		CadencePreset:            api.LookAroundCadencePreset(cfg.CadencePreset),
		IntervalHours:            cfg.IntervalHours,
		WeekdaysOnly:             cfg.WeekdaysOnly,
		ActiveHoursStart:         cfg.ActiveHoursStart,
		ActiveHoursEnd:           cfg.ActiveHoursEnd,
		Timezone:                 cfg.Timezone,
		MaxDurationSec:           cfg.MaxDurationSec,
		MaxActiveSuggestions:     cfg.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: cfg.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      cfg.ConsecutiveFailures,
		AutoDisabledAt:           cfg.AutoDisabledAt,
		AutoDisabledReason:       cfg.AutoDisabledReason,
		ScopeRepos:               cfg.ScopeRepos,
		ScopeChannels:            cfg.ScopeChannels,
		FocusPrompt:              cfg.FocusPrompt,
		PolicyMode:               api.AgentLookAroundConfigPolicyMode(cfg.PolicyMode),
		NextRunAt:                cfg.NextRunAt,
		LastRunAt:                cfg.LastRunAt,
		LastStatus:               api.LookAroundLastStatus(cfg.LastStatus),
		LastError:                cfg.LastError,
		CreatedAt:                cfg.CreatedAt,
		UpdatedAt:                cfg.UpdatedAt,
	}
}

func projectAgentSuggestionFromPublic(s httpapi.AgentLookAroundSuggestion) api.AgentLookAroundSuggestion {
	return api.AgentLookAroundSuggestion{
		Id:                 s.Id,
		AgentActorId:       s.AgentActorId,
		Title:              s.Title,
		Summary:            s.Summary,
		Rationale:          s.Rationale,
		Category:           api.LookAroundSuggestionCategory(s.Category),
		Priority:           api.LookAroundSuggestionPriority(s.Priority),
		DedupeKey:          s.DedupeKey,
		SourceUrl:          s.SourceUrl,
		Status:             api.LookAroundSuggestionStatus(s.Status),
		SnoozedUntil:       s.SnoozedUntil,
		PromotedWorkItemId: s.PromotedWorkItemId,
		CreatedAt:          s.CreatedAt,
		UpdatedAt:          s.UpdatedAt,
	}
}

func projectAgentSuggestionListFromPublic(list httpapi.AgentLookAroundSuggestionListResponse) api.AgentLookAroundSuggestionListResponse {
	items := make([]api.AgentLookAroundSuggestion, 0, len(list.Items))
	for _, item := range list.Items {
		items = append(items, projectAgentSuggestionFromPublic(item))
	}
	return api.AgentLookAroundSuggestionListResponse{
		Items:                    items,
		ActiveCount:              list.ActiveCount,
		MaxActiveSuggestions:     list.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: list.FeaturedSuggestionsLimit,
	}
}

func convertAgentConfigUpdateRequest(req api.AgentLookAroundConfigUpdateRequest) httpapi.AgentLookAroundConfigUpdateRequest {
	var preset *httpapi.LookAroundCadencePreset
	if req.CadencePreset != nil {
		value := httpapi.LookAroundCadencePreset(*req.CadencePreset)
		preset = &value
	}
	return httpapi.AgentLookAroundConfigUpdateRequest{
		Enabled:                  req.Enabled,
		CadencePreset:            preset,
		IntervalHours:            req.IntervalHours,
		WeekdaysOnly:             req.WeekdaysOnly,
		ActiveHoursStart:         req.ActiveHoursStart,
		ActiveHoursEnd:           req.ActiveHoursEnd,
		Timezone:                 req.Timezone,
		MaxDurationSec:           req.MaxDurationSec,
		MaxActiveSuggestions:     req.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: req.FeaturedSuggestionsLimit,
		ScopeRepos:               req.ScopeRepos,
		ScopeChannels:            req.ScopeChannels,
		FocusPrompt:              req.FocusPrompt,
		ClearFocusPrompt:         req.ClearFocusPrompt,
	}
}

func decodeStringSlice(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func optionalText(value string) pgtype.Text {
	if strings.TrimSpace(value) == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: value, Valid: true}
}

func truncateRunes(value string, maxRunes int) string {
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	return string([]rune(value)[:maxRunes])
}

func upsertParamsFromConfig(
	current store.AgentLookAroundConfig,
	agentActorID, tenantID string,
	nextRun, lastRunAt pgtype.Timestamptz,
	lastStatus, lastError, updatedByActorID string,
) store.UpsertAgentLookAroundConfigParams {
	return store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             agentActorID,
		TenantID:                 tenantID,
		Enabled:                  current.Enabled,
		CadencePreset:            current.CadencePreset,
		IntervalHours:            current.IntervalHours,
		WeekdaysOnly:             current.WeekdaysOnly,
		ActiveHoursStart:         current.ActiveHoursStart,
		ActiveHoursEnd:           current.ActiveHoursEnd,
		Timezone:                 current.Timezone,
		MaxDurationSec:           current.MaxDurationSec,
		MaxActiveSuggestions:     current.MaxActiveSuggestions,
		FeaturedSuggestionsLimit: current.FeaturedSuggestionsLimit,
		ConsecutiveFailures:      current.ConsecutiveFailures,
		AutoDisabledAt:           current.AutoDisabledAt,
		AutoDisabledReason:       current.AutoDisabledReason,
		ScopeReposJson:           current.ScopeReposJson,
		ScopeChannelsJson:        current.ScopeChannelsJson,
		NextRunAt:                nextRun,
		LastRunAt:                lastRunAt,
		LastStatus:               lastStatus,
		LastError:                lastError,
		LastFingerprint:          current.LastFingerprint,
		FocusPrompt:              current.FocusPrompt,
		UpdatedByActorID:         optionalText(updatedByActorID),
	}
}

func resolveFocusPromptPatch(current pgtype.Text, focusPrompt *string, clearFocus *bool) (pgtype.Text, error) {
	if clearFocus != nil && *clearFocus {
		return pgtype.Text{}, nil
	}
	if focusPrompt == nil {
		return current, nil
	}
	validated, err := ValidateFocusPrompt(*focusPrompt)
	if err != nil {
		return pgtype.Text{}, err
	}
	if validated == "" {
		return pgtype.Text{}, nil
	}
	return pgtype.Text{String: validated, Valid: true}, nil
}
