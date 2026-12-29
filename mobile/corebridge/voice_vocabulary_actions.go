package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// --- Voice Vocabulary & Decoupled Languages CoreBridge DTOs ---

// VoiceVocabularyStateDTO is returned by voice.vocabulary.get,
// voice.vocabulary.updateTerms, voice.vocabulary.updateSpokenLanguages, and
// voice.vocabulary.updateSummaryLanguage.
type VoiceVocabularyStateDTO struct {
	Settings api.VoiceVocabularySettings `json:"settings"`
	Demo     bool                        `json:"demo,omitempty"`
}

// VoiceVocabularyWikiSuggestionsDTO is returned by voice.vocabulary.wikiSuggestions.
type VoiceVocabularyWikiSuggestionsDTO struct {
	Suggestions []api.VoiceVocabularyWikiSuggestion `json:"suggestions"`
	Demo        bool                                `json:"demo,omitempty"`
}

// --- Dispatch Router ---

func (r *Runtime) dispatchVoiceVocabularyAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "voice.vocabulary.get":
		data, code, err := r.handleVoiceVocabularyGet(ctx)
		return data, code, true, err
	case "voice.vocabulary.updateTerms":
		data, code, err := r.handleVoiceVocabularyUpdateTerms(ctx, payload)
		return data, code, true, err
	case "voice.vocabulary.updateSpokenLanguages":
		data, code, err := r.handleVoiceVocabularyUpdateSpokenLanguages(ctx, payload)
		return data, code, true, err
	case "voice.vocabulary.updateSummaryLanguage":
		data, code, err := r.handleVoiceVocabularyUpdateSummaryLanguage(ctx, payload)
		return data, code, true, err
	case "voice.vocabulary.wikiSuggestions":
		data, code, err := r.handleVoiceVocabularyWikiSuggestions(ctx)
		return data, code, true, err
	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleVoiceVocabularyGet(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return VoiceVocabularyStateDTO{
			Settings: d.voiceVocabularyState().get(),
			Demo:     true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "loading voice vocabulary settings")
	if err != nil {
		return nil, code, err
	}
	settings, err := client.GetVoiceVocabularySettings(ctx, tenantID)
	if err != nil {
		return nil, "", err
	}
	settings.Normalize()
	return VoiceVocabularyStateDTO{
		Settings: settings,
	}, "", nil
}

func (r *Runtime) handleVoiceVocabularyUpdateTerms(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Terms *[]string `json:"terms"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if p.Terms == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: voice.vocabulary.updateTerms requires terms array")
	}
	validated, err := api.ValidateOutgoingCustomVocabulary(*p.Terms)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		return VoiceVocabularyStateDTO{
			Settings: d.voiceVocabularyState().updateTerms(validated),
			Demo:     true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "updating personal vocabulary")
	if err != nil {
		return nil, code, err
	}
	settings, err := client.PatchCustomVocabulary(ctx, tenantID, validated)
	if err != nil {
		return nil, "", err
	}
	settings.Normalize()
	return VoiceVocabularyStateDTO{
		Settings: settings,
	}, "", nil
}

func (r *Runtime) handleVoiceVocabularyUpdateSpokenLanguages(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		SpokenLanguages *[]string `json:"spoken_languages"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if p.SpokenLanguages == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: voice.vocabulary.updateSpokenLanguages requires spoken_languages array")
	}
	validated, err := api.NormalizeSpokenLanguages(*p.SpokenLanguages)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		return VoiceVocabularyStateDTO{
			Settings: d.voiceVocabularyState().updateSpokenLanguages(validated),
			Demo:     true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "updating spoken languages")
	if err != nil {
		return nil, code, err
	}
	settings, err := client.PatchSpokenLanguages(ctx, tenantID, validated)
	if err != nil {
		return nil, "", err
	}
	settings.Normalize()
	return VoiceVocabularyStateDTO{
		Settings: settings,
	}, "", nil
}

func (r *Runtime) handleVoiceVocabularyUpdateSummaryLanguage(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		SummaryOutputLanguage string `json:"summary_output_language"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	normalized, err := api.NormalizeSummaryOutputLanguage(p.SummaryOutputLanguage)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		return VoiceVocabularyStateDTO{
			Settings: d.voiceVocabularyState().updateSummaryLanguage(normalized),
			Demo:     true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "updating summary output language")
	if err != nil {
		return nil, code, err
	}
	settings, err := client.PatchSummaryOutputLanguage(ctx, tenantID, normalized)
	if err != nil {
		return nil, "", err
	}
	settings.Normalize()
	return VoiceVocabularyStateDTO{
		Settings: settings,
	}, "", nil
}

func (r *Runtime) handleVoiceVocabularyWikiSuggestions(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return VoiceVocabularyWikiSuggestionsDTO{
			Suggestions: d.voiceVocabularyState().wikiSuggestions(),
			Demo:        true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "loading Wiki vocabulary suggestions")
	if err != nil {
		return nil, code, err
	}
	res, err := client.GetVoiceVocabularyWikiSuggestions(ctx, tenantID)
	if err != nil {
		switch api.ClassifyWikiSuggestionsError(err) {
		case api.WikiSuggestionsErrorUnsupported:
			return nil, "WIKI_SUGGESTIONS_UNSUPPORTED", err
		case api.WikiSuggestionsErrorUnauthorized:
			return nil, "UNAUTHORIZED", err
		default:
			return nil, "", err
		}
	}
	suggestions := api.NormalizeWireWikiSuggestions(res.Suggestions)
	return VoiceVocabularyWikiSuggestionsDTO{
		Suggestions: suggestions,
	}, "", nil
}

// --- Demo Mode State ---

type voiceVocabularyDemoState struct {
	mu          sync.Mutex
	settings    api.VoiceVocabularySettings
	suggestions []api.VoiceVocabularyWikiSuggestion
}

func (d *demoState) voiceVocabularyState() *voiceVocabularyDemoState {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.voiceVocabulary == nil {
		d.voiceVocabulary = &voiceVocabularyDemoState{
			settings: api.VoiceVocabularySettings{
				CustomVocabulary:              []string{"Linger", "CoreBridge", "Soniox", "LiveKit"},
				SpokenLanguages:               []string{"en", "zh"},
				SummaryOutputLanguage:         api.DefaultSummaryOutputLanguage,
				SummaryOutputLanguageExplicit: false,
				LegacyLanguage:                "auto",
				UpdatedAt:                     time.Now().UTC().Format(time.RFC3339),
			},
			suggestions: []api.VoiceVocabularyWikiSuggestion{
				{Term: "Linger", SourceKind: "project", PageID: "demo_wiki_1", PageTitle: "Linger Architecture", AlreadyInVocabulary: true},
				{Term: "TeamHub", SourceKind: "project", PageID: "demo_wiki_2", PageTitle: "TeamHub Service Guide", AlreadyInVocabulary: false},
				{Term: "Noise XK", SourceKind: "glossary", PageID: "demo_wiki_3", PageTitle: "Relay Security Spec", AlreadyInVocabulary: false},
				{Term: "Alex Rivera", SourceKind: "contact", PageID: "demo_wiki_4", PageTitle: "Core Contacts", AlreadyInVocabulary: false},
				{Term: "Northstar Labs", SourceKind: "client", PageID: "demo_wiki_5", PageTitle: "Q4 Client Brief", AlreadyInVocabulary: false},
				{Term: "Personal Pulse", SourceKind: "topic", PageID: "demo_wiki_6", PageTitle: "Daily Brief Roadmap", AlreadyInVocabulary: false},
			},
		}
	}
	return d.voiceVocabulary
}

func (s *voiceVocabularyDemoState) get() api.VoiceVocabularySettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return cloneVoiceVocabularySettings(s.settings)
}

func (s *voiceVocabularyDemoState) updateTerms(terms []string) api.VoiceVocabularySettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settings.CustomVocabulary = append([]string(nil), terms...)
	s.settings.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	return cloneVoiceVocabularySettings(s.settings)
}

func (s *voiceVocabularyDemoState) updateSpokenLanguages(langs []string) api.VoiceVocabularySettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settings.SpokenLanguages = append([]string(nil), langs...)
	s.settings.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	return cloneVoiceVocabularySettings(s.settings)
}

func (s *voiceVocabularyDemoState) updateSummaryLanguage(code string) api.VoiceVocabularySettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settings.SummaryOutputLanguage = code
	s.settings.SummaryOutputLanguageExplicit = true
	s.settings.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	return cloneVoiceVocabularySettings(s.settings)
}

func (s *voiceVocabularyDemoState) wikiSuggestions() []api.VoiceVocabularyWikiSuggestion {
	s.mu.Lock()
	defer s.mu.Unlock()
	existing := make(map[string]struct{}, len(s.settings.CustomVocabulary))
	for _, term := range s.settings.CustomVocabulary {
		existing[api.NormalizeVocabularyKey(term)] = struct{}{}
	}
	out := make([]api.VoiceVocabularyWikiSuggestion, 0, len(s.suggestions))
	for _, item := range s.suggestions {
		_, already := existing[api.NormalizeVocabularyKey(item.Term)]
		item.AlreadyInVocabulary = already
		out = append(out, item)
	}
	return out
}

func cloneVoiceVocabularySettings(src api.VoiceVocabularySettings) api.VoiceVocabularySettings {
	out := src
	out.CustomVocabulary = append([]string{}, src.CustomVocabulary...)
	out.SpokenLanguages = append([]string{}, src.SpokenLanguages...)
	return out
}
