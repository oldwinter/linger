package testutil

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// VoiceVocabularyServerState stores mutable Personal Vocabulary, Wiki suggestions,
// and decoupled voice languages fixtures for FakeServer.
type VoiceVocabularyServerState struct {
	CustomVocabulary              []string
	SpokenLanguages               []string
	SummaryOutputLanguage         string
	SummaryOutputLanguageExplicit bool
	LegacyLanguage                string
	UpdatedAt                     string
	WikiSuggestions               []api.VoiceVocabularyWikiSuggestion
	WikiSuggestionsStatus         int
	PatchBodies                   []string
}

func (f *FakeServer) ensureVoiceVocabularyStateLocked() *VoiceVocabularyServerState {
	if f.voiceVocabularyState != nil {
		return f.voiceVocabularyState
	}
	st := &VoiceVocabularyServerState{
		CustomVocabulary:              []string{"Linger", "CoreBridge", "Soniox"},
		SpokenLanguages:               []string{"en", "zh"},
		SummaryOutputLanguage:         api.DefaultSummaryOutputLanguage,
		SummaryOutputLanguageExplicit: false,
		LegacyLanguage:                "auto",
		UpdatedAt:                     time.Now().UTC().Format(time.RFC3339),
		WikiSuggestions: []api.VoiceVocabularyWikiSuggestion{
			{Term: "Linger", SourceKind: "project", PageID: "wiki_p1", PageTitle: "Linger Architecture", AlreadyInVocabulary: true},
			{Term: "TeamHub", SourceKind: "project", PageID: "wiki_p2", PageTitle: "TeamHub Platform", AlreadyInVocabulary: false},
			{Term: "Noise XK", SourceKind: "glossary", PageID: "wiki_p3", PageTitle: "Relay Transport Security", AlreadyInVocabulary: false},
			{Term: "Alex Rivera", SourceKind: "contact", PageID: "wiki_p4", PageTitle: "Team Directory", AlreadyInVocabulary: false},
			{Term: "Northstar Labs", SourceKind: "client", PageID: "wiki_p5", PageTitle: "Q4 Client Notes", AlreadyInVocabulary: false},
		},
	}
	f.voiceVocabularyState = st
	return st
}

// VoiceVocabularyState returns the mutable Voice Vocabulary fixture state for test assertions.
func (f *FakeServer) VoiceVocabularyState() *VoiceVocabularyServerState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ensureVoiceVocabularyStateLocked()
}

func (f *FakeServer) serveVoiceVocabularyRoute(w http.ResponseWriter, r *http.Request) bool {
	path := r.URL.Path
	base := "/v0/tenants/" + f.TenantID + "/voice-settings"
	wikiPath := base + "/vocabulary/wiki-suggestions"

	switch {
	case path == base && r.Method == http.MethodGet:
		f.mu.Lock()
		st := f.ensureVoiceVocabularyStateLocked()
		payload := buildVoiceSettingsWirePayload(st)
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, payload)
		return true

	case path == base && r.Method == http.MethodPatch:
		rawBytes, _ := io.ReadAll(r.Body)
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(rawBytes, &raw); err != nil || len(raw) == 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"code": "INVALID_REQUEST", "message": "Invalid JSON body"}})
			return true
		}
		for k := range raw {
			if k != "custom_vocabulary" && k != "spoken_languages" && k != "summary_output_language" {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]any{"code": "FORBIDDEN_FIELD", "message": "Disallowed field in mobile voice-settings PATCH"}})
				return true
			}
		}

		f.mu.Lock()
		st := f.ensureVoiceVocabularyStateLocked()
		st.PatchBodies = append(st.PatchBodies, string(rawBytes))

		if rawVocab, ok := raw["custom_vocabulary"]; ok {
			var terms []string
			if err := json.Unmarshal(rawVocab, &terms); err != nil {
				f.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"code": "INVALID_REQUEST", "message": "custom_vocabulary must be string array"}})
				return true
			}
			validated, err := api.ValidateOutgoingCustomVocabulary(terms)
			if err != nil {
				f.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"code": "INVALID_REQUEST", "message": "Invalid custom_vocabulary"}})
				return true
			}
			st.CustomVocabulary = validated
		}
		if rawSpoken, ok := raw["spoken_languages"]; ok {
			var langs []string
			if err := json.Unmarshal(rawSpoken, &langs); err != nil {
				f.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"code": "INVALID_REQUEST", "message": "spoken_languages must be string array"}})
				return true
			}
			validated, err := api.NormalizeSpokenLanguages(langs)
			if err != nil {
				f.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"code": "INVALID_REQUEST", "message": "Invalid spoken_languages"}})
				return true
			}
			st.SpokenLanguages = validated
		}
		if rawSummary, ok := raw["summary_output_language"]; ok {
			var code string
			if err := json.Unmarshal(rawSummary, &code); err != nil {
				f.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"code": "INVALID_REQUEST", "message": "summary_output_language must be string"}})
				return true
			}
			normalized, err := api.NormalizeSummaryOutputLanguage(code)
			if err != nil {
				f.mu.Unlock()
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"code": "INVALID_REQUEST", "message": "Invalid summary_output_language"}})
				return true
			}
			st.SummaryOutputLanguage = normalized
			st.SummaryOutputLanguageExplicit = true
		}
		st.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		payload := buildVoiceSettingsWirePayload(st)
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, payload)
		return true

	case path == wikiPath && r.Method == http.MethodGet:
		f.mu.Lock()
		st := f.ensureVoiceVocabularyStateLocked()
		overrideStatus := st.WikiSuggestionsStatus
		existing := make(map[string]struct{}, len(st.CustomVocabulary))
		for _, term := range st.CustomVocabulary {
			existing[api.NormalizeVocabularyKey(term)] = struct{}{}
		}
		items := make([]api.VoiceVocabularyWikiSuggestion, 0, len(st.WikiSuggestions))
		for _, cand := range st.WikiSuggestions {
			_, already := existing[api.NormalizeVocabularyKey(cand.Term)]
			cand.AlreadyInVocabulary = already
			items = append(items, cand)
		}
		f.mu.Unlock()

		if overrideStatus != 0 && overrideStatus != http.StatusOK {
			code := "INTERNAL_ERROR"
			switch overrideStatus {
			case http.StatusNotFound:
				code = "NOT_FOUND"
			case http.StatusNotImplemented:
				code = "NOT_IMPLEMENTED"
			case http.StatusUnauthorized:
				code = "UNAUTHORIZED"
			}
			writeJSON(w, overrideStatus, map[string]any{"error": map[string]any{"code": code, "message": strings.ToLower(code)}})
			return true
		}
		writeJSON(w, http.StatusOK, api.VoiceVocabularyWikiSuggestionsResponse{Suggestions: items})
		return true
	}
	return false
}

func buildVoiceSettingsWirePayload(st *VoiceVocabularyServerState) map[string]any {
	vocab := append([]string(nil), st.CustomVocabulary...)
	if vocab == nil {
		vocab = []string{}
	}
	spoken := append([]string(nil), st.SpokenLanguages...)
	if spoken == nil {
		spoken = []string{}
	}
	// Mirrors frozen TeamHub voiceSettingsModel (handlers_voice_settings.go):
	// unset summary_output_language always serializes on the wire as
	// "auto_dominant" while SummaryOutputLanguageExplicit stays false internally.
	summary := st.SummaryOutputLanguage
	if summary == "" {
		summary = api.DefaultSummaryOutputLanguage
	}
	return map[string]any{
		"speech_provider":         "auto",
		"language":                st.LegacyLanguage,
		"custom_vocabulary":       vocab,
		"spoken_languages":        spoken,
		"summary_output_language": summary,
		"updated_at":              st.UpdatedAt,
	}
}
