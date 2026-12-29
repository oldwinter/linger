package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Voice vocabulary & decoupled voice languages limits matching TeamHub
// (apps/teamhub/internal/voice/voice_settings.go) and Web (voice-vocabulary-model.ts).
const (
	MaxCustomVocabularyTerms     = 200
	MaxCustomVocabularyTermRunes = 64
	MaxSpokenLanguages           = 8
	DefaultSummaryOutputLanguage = "auto_dominant"
	DefaultVoiceLanguage         = "auto"
)

// WikiSuggestionSourceKind enumerates allowed Personal Wiki suggestion source categories.
type WikiSuggestionSourceKind string

const (
	WikiSourceContact  WikiSuggestionSourceKind = "contact"
	WikiSourceClient   WikiSuggestionSourceKind = "client"
	WikiSourceProject  WikiSuggestionSourceKind = "project"
	WikiSourceGlossary WikiSuggestionSourceKind = "glossary"
	WikiSourceTopic    WikiSuggestionSourceKind = "topic"
	WikiSourceEntity   WikiSuggestionSourceKind = "entity"
)

// WikiSuggestionsErrorKind classifies GET wiki-suggestions failures cleanly.
type WikiSuggestionsErrorKind string

const (
	WikiSuggestionsErrorNone         WikiSuggestionsErrorKind = ""
	WikiSuggestionsErrorUnsupported  WikiSuggestionsErrorKind = "unsupported"
	WikiSuggestionsErrorUnauthorized WikiSuggestionsErrorKind = "unauthorized"
	WikiSuggestionsErrorFailed       WikiSuggestionsErrorKind = "failed"
)

var (
	// ErrInvalidVoiceVocabulary reports invalid custom vocabulary, spoken language,
	// or summary output language input before or during API dispatch.
	ErrInvalidVoiceVocabulary = errors.New("api: invalid voice vocabulary or language settings")

	strictVoiceLanguageCodeRe = regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$`)
)

// VoiceVocabularySettings represents the mobile-safe personal vocabulary and
// decoupled voice languages subset of GET/PATCH /v0/tenants/{tenantId}/voice-settings.
// TeamHub's wire format serializes both unset and explicit auto_dominant summary
// output language as "auto_dominant", so clients normalize unset/null/empty and
// "auto_dominant" uniformly while relying on isolated single-field PATCHes to
// leave server-side unset summary_output_language intact.
type VoiceVocabularySettings struct {
	CustomVocabulary      []string `json:"custom_vocabulary"`
	SpokenLanguages       []string `json:"spoken_languages"`
	SummaryOutputLanguage string   `json:"summary_output_language"`
	LegacyLanguage        string   `json:"legacy_language,omitempty"`
	UpdatedAt             string   `json:"updated_at,omitempty"`
}

// Normalize replaces nil slices with empty slices and normalizes effective
// summary output language defaults uniformly to DefaultSummaryOutputLanguage.
func (s *VoiceVocabularySettings) Normalize() {
	if s == nil {
		return
	}
	s.CustomVocabulary = NormalizeWireCustomVocabulary(s.CustomVocabulary)
	s.SpokenLanguages = NormalizeWireSpokenLanguages(s.SpokenLanguages)
	trimmed := strings.TrimSpace(s.SummaryOutputLanguage)
	if IsValidSummaryOutputLanguage(trimmed) {
		s.SummaryOutputLanguage = trimmed
	} else {
		s.SummaryOutputLanguage = DefaultSummaryOutputLanguage
	}
	s.LegacyLanguage = strings.TrimSpace(s.LegacyLanguage)
	s.UpdatedAt = strings.TrimSpace(s.UpdatedAt)
}

// VoiceVocabularyWikiSuggestion is one read-only Personal Wiki term suggestion.
type VoiceVocabularyWikiSuggestion struct {
	Term                string `json:"term"`
	SourceKind          string `json:"source_kind"`
	PageID              string `json:"page_id"`
	PageTitle           string `json:"page_title"`
	AlreadyInVocabulary bool   `json:"already_in_vocabulary"`
}

// VoiceVocabularyWikiSuggestionsResponse wraps normalized Personal Wiki suggestions.
type VoiceVocabularyWikiSuggestionsResponse struct {
	Suggestions []VoiceVocabularyWikiSuggestion `json:"suggestions"`
}

// NormalizeVocabularyKey returns Go Unicode Simple_Lowercase_Mapping of the trimmed term,
// matching TeamHub voice.NormalizeVocabularyKey.
func NormalizeVocabularyKey(term string) string {
	return strings.ToLower(strings.TrimSpace(term))
}

// IsDisallowedVocabularyRune matches TeamHub voice.isDisallowedVocabularyRune.
func IsDisallowedVocabularyRune(r rune) bool {
	return r < 0x20 || r == 0x7f || unicode.IsControl(r) || unicode.In(r, unicode.Cf) || r == '\u2028' || r == '\u2029'
}

// ValidateCustomVocabularyTerm validates and trims one personal vocabulary term.
func ValidateCustomVocabularyTerm(raw string) (string, error) {
	for _, r := range raw {
		if IsDisallowedVocabularyRune(r) {
			return "", ErrInvalidVoiceVocabulary
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > MaxCustomVocabularyTermRunes {
		return "", ErrInvalidVoiceVocabulary
	}
	return trimmed, nil
}

// NormalizeWireCustomVocabulary sanitizes wire custom_vocabulary while preserving
// distinct server-stored entries verbatim (collapsing only exact string duplicates).
func NormalizeWireCustomVocabulary(raw []string) []string {
	if len(raw) == 0 {
		return []string{}
	}
	seenExact := make(map[string]struct{}, min(len(raw), MaxCustomVocabularyTerms))
	out := make([]string, 0, min(len(raw), MaxCustomVocabularyTerms))
	for _, entry := range raw {
		trimmed, err := ValidateCustomVocabularyTerm(entry)
		if err != nil {
			continue
		}
		if _, dup := seenExact[trimmed]; dup {
			continue
		}
		seenExact[trimmed] = struct{}{}
		out = append(out, trimmed)
		if len(out) >= MaxCustomVocabularyTerms {
			break
		}
	}
	return out
}

// ValidateOutgoingCustomVocabulary validates an outgoing vocabulary list strictly
// without case-fold-collapsing distinct server-valid siblings during exact-match removal.
func ValidateOutgoingCustomVocabulary(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return []string{}, nil
	}
	seenExact := make(map[string]struct{}, min(len(raw), MaxCustomVocabularyTerms))
	out := make([]string, 0, min(len(raw), MaxCustomVocabularyTerms))
	for _, entry := range raw {
		trimmed, err := ValidateCustomVocabularyTerm(entry)
		if err != nil {
			return nil, err
		}
		if _, dup := seenExact[trimmed]; dup {
			continue
		}
		if len(out) >= MaxCustomVocabularyTerms {
			return nil, ErrInvalidVoiceVocabulary
		}
		seenExact[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out, nil
}

// NormalizeCustomVocabulary validates, trims, and case-insensitively deduplicates
// custom vocabulary entries, rejecting counts above MaxCustomVocabularyTerms.
func NormalizeCustomVocabulary(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, min(len(raw), MaxCustomVocabularyTerms))
	out := make([]string, 0, min(len(raw), MaxCustomVocabularyTerms))
	for _, entry := range raw {
		trimmed, err := ValidateCustomVocabularyTerm(entry)
		if err != nil {
			return nil, err
		}
		key := NormalizeVocabularyKey(trimmed)
		if _, dup := seen[key]; dup {
			continue
		}
		if len(out) >= MaxCustomVocabularyTerms {
			return nil, ErrInvalidVoiceVocabulary
		}
		seen[key] = struct{}{}
		out = append(out, trimmed)
	}
	return out, nil
}

// IsValidStrictLanguageCode validates a strict BCP-47 / ISO-639 code (rejecting
// empty, "auto", and "auto_dominant").
func IsValidStrictLanguageCode(raw string) bool {
	code := strings.TrimSpace(raw)
	if len(code) < 2 || len(code) > 32 || code == DefaultVoiceLanguage || code == DefaultSummaryOutputLanguage {
		return false
	}
	return strictVoiceLanguageCodeRe.MatchString(code)
}

// IsValidSummaryOutputLanguage accepts "auto_dominant" or a strict language code.
func IsValidSummaryOutputLanguage(raw string) bool {
	code := strings.TrimSpace(raw)
	if code == DefaultSummaryOutputLanguage {
		return true
	}
	return IsValidStrictLanguageCode(code)
}

// NormalizeWireSpokenLanguages defensively normalizes spoken_languages from wire.
func NormalizeWireSpokenLanguages(raw []string) []string {
	if len(raw) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, min(len(raw), MaxSpokenLanguages))
	out := make([]string, 0, min(len(raw), MaxSpokenLanguages))
	for _, entry := range raw {
		code := strings.TrimSpace(entry)
		if !IsValidStrictLanguageCode(code) {
			continue
		}
		key := strings.ToLower(code)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, code)
		if len(out) >= MaxSpokenLanguages {
			break
		}
	}
	return out
}

// NormalizeSpokenLanguages validates and deduplicates outgoing spoken_languages strictly.
func NormalizeSpokenLanguages(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, min(len(raw), MaxSpokenLanguages))
	out := make([]string, 0, min(len(raw), MaxSpokenLanguages))
	for _, entry := range raw {
		code := strings.TrimSpace(entry)
		if !IsValidStrictLanguageCode(code) {
			return nil, ErrInvalidVoiceVocabulary
		}
		key := strings.ToLower(code)
		if _, dup := seen[key]; dup {
			continue
		}
		if len(out) >= MaxSpokenLanguages {
			return nil, ErrInvalidVoiceVocabulary
		}
		seen[key] = struct{}{}
		out = append(out, code)
	}
	return out, nil
}

// NormalizeSummaryOutputLanguage validates an outgoing summary_output_language.
func NormalizeSummaryOutputLanguage(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !IsValidSummaryOutputLanguage(trimmed) {
		return "", ErrInvalidVoiceVocabulary
	}
	return trimmed, nil
}

// IsValidWikiSuggestionSourceKind reports whether kind is a known Wiki suggestion category.
func IsValidWikiSuggestionSourceKind(kind string) bool {
	switch WikiSuggestionSourceKind(kind) {
	case WikiSourceContact, WikiSourceClient, WikiSourceProject, WikiSourceGlossary, WikiSourceTopic, WikiSourceEntity:
		return true
	default:
		return false
	}
}

// NormalizeWireWikiSuggestions filters, validates, and deduplicates wire suggestions.
func NormalizeWireWikiSuggestions(raw []VoiceVocabularyWikiSuggestion) []VoiceVocabularyWikiSuggestion {
	if len(raw) == 0 {
		return []VoiceVocabularyWikiSuggestion{}
	}
	seen := make(map[string]struct{}, min(len(raw), MaxCustomVocabularyTerms))
	out := make([]VoiceVocabularyWikiSuggestion, 0, min(len(raw), MaxCustomVocabularyTerms))
	for _, entry := range raw {
		if !IsValidWikiSuggestionSourceKind(entry.SourceKind) {
			continue
		}
		pageID := strings.TrimSpace(entry.PageID)
		if pageID == "" {
			continue
		}
		term, err := ValidateCustomVocabularyTerm(entry.Term)
		if err != nil {
			continue
		}
		key := NormalizeVocabularyKey(term)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		pageTitle := strings.TrimSpace(entry.PageTitle)
		if pageTitle == "" {
			pageTitle = term
		}
		out = append(out, VoiceVocabularyWikiSuggestion{
			Term:                term,
			SourceKind:          entry.SourceKind,
			PageID:              pageID,
			PageTitle:           pageTitle,
			AlreadyInVocabulary: entry.AlreadyInVocabulary,
		})
		if len(out) >= MaxCustomVocabularyTerms {
			break
		}
	}
	return out
}

// ClassifyWikiSuggestionsError classifies GET wiki-suggestions errors into
// unsupported (404/501), unauthorized (401), or transient failure.
func ClassifyWikiSuggestionsError(err error) WikiSuggestionsErrorKind {
	if err == nil {
		return WikiSuggestionsErrorNone
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		if apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusNotImplemented {
			return WikiSuggestionsErrorUnsupported
		}
		if apiErr.StatusCode == http.StatusUnauthorized || apiErr.IsUnauthenticated() {
			return WikiSuggestionsErrorUnauthorized
		}
	}
	if errors.Is(err, ErrUnauthorized) {
		return WikiSuggestionsErrorUnauthorized
	}
	return WikiSuggestionsErrorFailed
}

type voiceSettingsWire struct {
	Language              string   `json:"language"`
	CustomVocabulary      []string `json:"custom_vocabulary"`
	SpokenLanguages       []string `json:"spoken_languages"`
	SummaryOutputLanguage *string  `json:"summary_output_language"`
	UpdatedAt             string   `json:"updated_at"`
}

func decodeVoiceSettingsWire(wire voiceSettingsWire) VoiceVocabularySettings {
	summary := DefaultSummaryOutputLanguage
	if wire.SummaryOutputLanguage != nil {
		trimmed := strings.TrimSpace(*wire.SummaryOutputLanguage)
		if IsValidSummaryOutputLanguage(trimmed) {
			summary = trimmed
		}
	}
	return VoiceVocabularySettings{
		CustomVocabulary:      NormalizeWireCustomVocabulary(wire.CustomVocabulary),
		SpokenLanguages:       NormalizeWireSpokenLanguages(wire.SpokenLanguages),
		SummaryOutputLanguage: summary,
		LegacyLanguage:        strings.TrimSpace(wire.Language),
		UpdatedAt:             strings.TrimSpace(wire.UpdatedAt),
	}
}

// GetVoiceVocabularySettings calls GET /v0/tenants/{tenantId}/voice-settings.
func (c *Client) GetVoiceVocabularySettings(
	ctx context.Context,
	tenantID string,
) (VoiceVocabularySettings, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return VoiceVocabularySettings{}, err
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/voice-settings", url.PathEscape(tid))
	var wire voiceSettingsWire
	if err := c.DoJSON(ctx, http.MethodGet, endpoint, nil, &wire); err != nil {
		return VoiceVocabularySettings{}, err
	}
	return decodeVoiceSettingsWire(wire), nil
}

// PatchCustomVocabulary sends an isolated PATCH carrying ONLY custom_vocabulary.
func (c *Client) PatchCustomVocabulary(
	ctx context.Context,
	tenantID string,
	terms []string,
) (VoiceVocabularySettings, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return VoiceVocabularySettings{}, err
	}
	validated, err := ValidateOutgoingCustomVocabulary(terms)
	if err != nil {
		return VoiceVocabularySettings{}, err
	}
	body := struct {
		CustomVocabulary []string `json:"custom_vocabulary"`
	}{
		CustomVocabulary: validated,
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/voice-settings", url.PathEscape(tid))
	var wire voiceSettingsWire
	if err := c.DoJSON(ctx, http.MethodPatch, endpoint, body, &wire); err != nil {
		return VoiceVocabularySettings{}, err
	}
	return decodeVoiceSettingsWire(wire), nil
}

// PatchSpokenLanguages sends an isolated PATCH carrying ONLY spoken_languages.
func (c *Client) PatchSpokenLanguages(
	ctx context.Context,
	tenantID string,
	codes []string,
) (VoiceVocabularySettings, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return VoiceVocabularySettings{}, err
	}
	validated, err := NormalizeSpokenLanguages(codes)
	if err != nil {
		return VoiceVocabularySettings{}, err
	}
	body := struct {
		SpokenLanguages []string `json:"spoken_languages"`
	}{
		SpokenLanguages: validated,
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/voice-settings", url.PathEscape(tid))
	var wire voiceSettingsWire
	if err := c.DoJSON(ctx, http.MethodPatch, endpoint, body, &wire); err != nil {
		return VoiceVocabularySettings{}, err
	}
	return decodeVoiceSettingsWire(wire), nil
}

// PatchSummaryOutputLanguage sends an isolated PATCH carrying ONLY
// summary_output_language ("auto_dominant" or a strict language code).
func (c *Client) PatchSummaryOutputLanguage(
	ctx context.Context,
	tenantID string,
	code string,
) (VoiceVocabularySettings, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return VoiceVocabularySettings{}, err
	}
	normalized, err := NormalizeSummaryOutputLanguage(code)
	if err != nil {
		return VoiceVocabularySettings{}, err
	}
	body := struct {
		SummaryOutputLanguage string `json:"summary_output_language"`
	}{
		SummaryOutputLanguage: normalized,
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/voice-settings", url.PathEscape(tid))
	var wire voiceSettingsWire
	if err := c.DoJSON(ctx, http.MethodPatch, endpoint, body, &wire); err != nil {
		return VoiceVocabularySettings{}, err
	}
	return decodeVoiceSettingsWire(wire), nil
}

// GetVoiceVocabularyWikiSuggestions calls read-only
// GET /v0/tenants/{tenantId}/voice-settings/vocabulary/wiki-suggestions.
func (c *Client) GetVoiceVocabularyWikiSuggestions(
	ctx context.Context,
	tenantID string,
) (VoiceVocabularyWikiSuggestionsResponse, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return VoiceVocabularyWikiSuggestionsResponse{}, err
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/voice-settings/vocabulary/wiki-suggestions", url.PathEscape(tid))
	var wire VoiceVocabularyWikiSuggestionsResponse
	if err := c.DoJSON(ctx, http.MethodGet, endpoint, nil, &wire); err != nil {
		return VoiceVocabularyWikiSuggestionsResponse{}, err
	}
	return VoiceVocabularyWikiSuggestionsResponse{
		Suggestions: NormalizeWireWikiSuggestions(wire.Suggestions),
	}, nil
}
