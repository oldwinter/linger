package meetingworkspace

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// AudioObjectDeleter removes one raw audio object from backing storage.
type AudioObjectDeleter func(ctx context.Context, objectKey string) error

// AudioObjectChecker reports whether one raw audio object currently exists in storage.
type AudioObjectChecker func(ctx context.Context, objectKey string) (bool, error)

// SummaryRefreshTrigger queues a fresh post-meeting summary when auto-summarize is enabled.
type SummaryRefreshTrigger func(ctx context.Context, tenantID, ownerActorID, captureSessionID string) (string, error)

// VoiceSettingsSnapshot carries the caller's effective STT settings needed for
// one-click re-transcription without importing internal/voice directly.
type VoiceSettingsSnapshot struct {
	SpeechProvider        string
	LocalComputerID       string
	LocalModelID          string
	Language              string
	SpokenLanguages       []string
	CustomVocabulary      []string
	SummaryOutputLanguage string
	AudioRetentionPolicy  string
}

// VoiceSettingsLoader loads the caller's current voice settings inside one tenant.
type VoiceSettingsLoader func(ctx context.Context, accountID, tenantID string) (VoiceSettingsSnapshot, error)

func memoFromRow(row store.MeetingMemo) Memo {
	m := Memo{
		CaptureSessionID: row.CaptureSessionID,
		MemoMarkdown:     row.MemoMarkdown,
		Version:          int(row.Version),
	}
	if row.UpdatedAt.Valid {
		ts := row.UpdatedAt.Time.UTC()
		m.UpdatedAt = &ts
	}
	return m
}

func preferencesFromRow(row store.MeetingWorkspacePreference) WorkspacePreferences {
	var vars []string
	_ = json.Unmarshal(row.AutoFormatVariables, &vars)
	var favs []string
	_ = json.Unmarshal(row.FavoriteTemplateIds, &favs)
	prefs := WorkspacePreferences{
		AutoSummarizeMeetings:    row.AutoSummarizeMeetings,
		AutoPrepareMeetingBriefs: row.AutoPrepareMeetingBriefs,
		DefaultTemplateID:        row.DefaultTemplateID,
		DefaultLengthMode:        LengthMode(row.DefaultLengthMode),
		AutoFormatInstructions:   row.AutoFormatInstructions,
		AutoFormatVariables:      normalizeStringSlice(vars),
		FavoriteTemplateIDs:      normalizeStringSlice(favs),
	}
	if row.SelfSpeakerDisplayName.Valid || row.SelfSpeakerDefaultSpeakerID.Valid || row.SelfSpeakerWikiContactID.Valid {
		prefs.SelfSpeakerProfile = &SelfSpeakerProfile{
			DisplayName:      row.SelfSpeakerDisplayName.String,
			DefaultSpeakerID: row.SelfSpeakerDefaultSpeakerID.String,
			WikiContactID:    row.SelfSpeakerWikiContactID.String,
		}
	}
	if row.UpdatedAt.Valid {
		ts := row.UpdatedAt.Time.UTC()
		prefs.UpdatedAt = &ts
	}
	return prefs
}

func templateFromRow(row store.MeetingSummaryTemplate) (Template, error) {
	var sections []TemplateSection
	if len(row.Sections) > 0 {
		if err := json.Unmarshal(row.Sections, &sections); err != nil {
			return Template{}, fmt.Errorf("decode template sections: %w", err)
		}
	}
	var vars []string
	if len(row.AllowedVariables) > 0 {
		if err := json.Unmarshal(row.AllowedVariables, &vars); err != nil {
			return Template{}, fmt.Errorf("decode template variables: %w", err)
		}
	}
	if sections == nil {
		sections = []TemplateSection{}
	}
	if vars == nil {
		vars = []string{}
	}
	tpl := Template{
		ID:         row.ID,
		Slug:       row.Slug,
		IsBuiltin:  false,
		IsFavorite: row.IsFavorite,
		Name: LocalizedText{
			En:   row.NameEn,
			ZhCN: row.NameZhCn,
		},
		Description: LocalizedText{
			En:   row.DescriptionEn,
			ZhCN: row.DescriptionZhCn,
		},
		Sections:           sections,
		PromptInstructions: row.PromptInstructions,
		AllowedVariables:   vars,
		DefaultLengthMode:  LengthMode(row.DefaultLengthMode),
	}
	if row.CreatedAt.Valid {
		ts := row.CreatedAt.Time.UTC()
		tpl.CreatedAt = &ts
	}
	if row.UpdatedAt.Valid {
		ts := row.UpdatedAt.Time.UTC()
		tpl.UpdatedAt = &ts
	}
	return tpl, nil
}

func quickNotesFallbackSummary(raw []byte) (title string, summary string) {
	if len(raw) == 0 {
		return "", ""
	}
	var notes struct {
		Title    string `json:"title"`
		Sections []struct {
			Heading string   `json:"heading"`
			Bullets []string `json:"bullets"`
		} `json:"sections"`
	}
	if err := json.Unmarshal(raw, &notes); err != nil {
		return "", ""
	}
	var out strings.Builder
	for _, sec := range notes.Sections {
		if strings.TrimSpace(sec.Heading) == "" || len(sec.Bullets) == 0 {
			continue
		}
		if out.Len() > 0 {
			out.WriteString("\n\n")
		}
		out.WriteString("## ")
		out.WriteString(strings.TrimSpace(sec.Heading))
		out.WriteString("\n")
		for _, b := range sec.Bullets {
			if trimmed := strings.TrimSpace(b); trimmed != "" {
				out.WriteString("- ")
				out.WriteString(trimmed)
				out.WriteString("\n")
			}
		}
	}
	return strings.TrimSpace(notes.Title), strings.TrimSpace(out.String())
}

func formatDurationLabel(durationMS int64) string {
	if durationMS <= 0 {
		return ""
	}
	totalSeconds := durationMS / 1000
	hours := totalSeconds / 3600
	minutes := (totalSeconds % 3600) / 60
	seconds := totalSeconds % 60
	if hours > 0 {
		return fmt.Sprintf("%dh %02dm %02ds", hours, minutes, seconds)
	}
	return fmt.Sprintf("%dm %02ds", minutes, seconds)
}

func optionalText(v string) pgtype.Text {
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: trimmed, Valid: true}
}

func normalizeStringSlice(items []string) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed != "" && !slices.Contains(out, trimmed) {
			out = append(out, trimmed)
		}
	}
	return out
}

func normalizeAndValidateSections(items []TemplateSection) ([]TemplateSection, error) {
	out := make([]TemplateSection, 0, len(items))
	for _, item := range items {
		key := strings.TrimSpace(item.Key)
		rawHeadingEn := strings.TrimSpace(item.HeadingEn)
		rawHeadingZhCN := strings.TrimSpace(item.HeadingZhCN)
		rawGuidance := strings.TrimSpace(item.Guidance)
		if key == "" || utf8.RuneCountInString(key) > MaxSectionKeyRunes || containsControlOrFormatRune(key) {
			return nil, fmt.Errorf("%w: section key must be 1..%d printable characters", ErrInvalidInput, MaxSectionKeyRunes)
		}
		headingEn := sanitizeSingleLineTemplateText(rawHeadingEn)
		headingZhCN := sanitizeSingleLineTemplateText(rawHeadingZhCN)
		guidance := sanitizeSingleLineTemplateText(rawGuidance)
		if headingEn == "" || utf8.RuneCountInString(rawHeadingEn) > MaxSectionHeadingRunes {
			return nil, fmt.Errorf("%w: section heading_en must be 1..%d characters", ErrInvalidInput, MaxSectionHeadingRunes)
		}
		if utf8.RuneCountInString(rawHeadingZhCN) > MaxSectionHeadingRunes {
			return nil, fmt.Errorf("%w: section heading_zh_cn exceeds max length", ErrInvalidInput)
		}
		if utf8.RuneCountInString(rawGuidance) > MaxSectionGuidanceRunes {
			return nil, fmt.Errorf("%w: section guidance exceeds max length", ErrInvalidInput)
		}
		out = append(out, TemplateSection{
			Key:         key,
			HeadingEn:   headingEn,
			HeadingZhCN: headingZhCN,
			Guidance:    guidance,
		})
	}
	return out, nil
}
