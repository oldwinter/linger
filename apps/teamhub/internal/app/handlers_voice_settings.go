package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxRawVocabularyInputItems = 2000
	maxWikiSuggestionTitleRune = 240
)

type voiceSettingsPatchBody struct {
	SpeechProvider        *string         `json:"speech_provider"`
	LocalComputerID       json.RawMessage `json:"local_computer_id"`
	LocalModelID          json.RawMessage `json:"local_model_id"`
	Language              *string         `json:"language"`
	SilenceTimeoutSeconds *int            `json:"silence_timeout_seconds"`
	UseGPU                *bool           `json:"use_gpu"`
	KeepLoadedSeconds     *int            `json:"keep_loaded_seconds"`
	TtsShowReadButton     *bool           `json:"tts_show_read_button"`
	TtsAutoReadReply      *bool           `json:"tts_auto_read_reply"`
	TtsEngine             *string         `json:"tts_engine"`
	TtsModelID            json.RawMessage `json:"tts_model_id"`
	TtsVoice              json.RawMessage `json:"tts_voice"`
	TtsSpeed              *float64        `json:"tts_speed"`
	TtsVolume             *int            `json:"tts_volume"`
	TtsCoexistPolicy      *string         `json:"tts_coexist_policy"`
	CustomVocabulary      json.RawMessage `json:"custom_vocabulary"`
	SpokenLanguages       json.RawMessage `json:"spoken_languages"`
	SummaryOutputLanguage *string         `json:"summary_output_language"`
	AudioRetentionPolicy  *string         `json:"audio_retention_policy"`
}

// getVoiceSettings returns the caller's voice transcription settings in one Tenant.
func (a *App) getVoiceSettings(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	settings, err := a.voice.VoiceSettings(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.writeVoiceMediaError(c, "read voice settings", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, voiceSettingsModel(settings))
}

// updateVoiceSettings updates the caller's voice transcription settings in one
// Tenant and wakes Node Services voice workers when local speech mode changes.
func (a *App) updateVoiceSettings(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	var raw map[string]json.RawMessage
	if decodeJSON(c, &raw) != nil || raw == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Voice settings request must be a JSON object")
		return
	}
	allowed := map[string]bool{
		"speech_provider":         true,
		"local_computer_id":       true,
		"local_model_id":          true,
		"language":                true,
		"silence_timeout_seconds": true,
		"use_gpu":                 true,
		"keep_loaded_seconds":     true,
		"tts_show_read_button":    true,
		"tts_auto_read_reply":     true,
		"tts_engine":              true,
		"tts_model_id":            true,
		"tts_voice":               true,
		"tts_speed":               true,
		"tts_volume":              true,
		"tts_coexist_policy":      true,
		"custom_vocabulary":       true,
		"spoken_languages":        true,
		"summary_output_language": true,
		"audio_retention_policy":  true,
	}
	for key := range raw {
		if !allowed[key] {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Voice settings request contains an unknown field")
			return
		}
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Voice settings request is invalid")
		return
	}
	var body voiceSettingsPatchBody
	if err := json.Unmarshal(encoded, &body); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Voice settings request is invalid")
		return
	}
	update := voice.SettingsUpdate{
		SpeechProvider:        body.SpeechProvider,
		Language:              body.Language,
		SilenceTimeoutSeconds: body.SilenceTimeoutSeconds,
		UseGPU:                body.UseGPU,
		KeepLoadedSeconds:     body.KeepLoadedSeconds,
		TtsShowReadButton:     body.TtsShowReadButton,
		TtsAutoReadReply:      body.TtsAutoReadReply,
		TtsEngine:             body.TtsEngine,
		TtsSpeed:              body.TtsSpeed,
		TtsVolume:             body.TtsVolume,
		TtsCoexistPolicy:      body.TtsCoexistPolicy,
		SummaryOutputLanguage: body.SummaryOutputLanguage,
		AudioRetentionPolicy:  body.AudioRetentionPolicy,
	}
	if _, hasComputer := raw["local_computer_id"]; hasComputer {
		update.SetLocalComputerID = true
		value, ok := decodeNullableString(body.LocalComputerID)
		if !ok {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "local_computer_id must be a string or null")
			return
		}
		update.LocalComputerID = value
	}
	if _, hasModel := raw["local_model_id"]; hasModel {
		update.SetLocalModelID = true
		value, ok := decodeNullableString(body.LocalModelID)
		if !ok {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "local_model_id must be a string or null")
			return
		}
		update.LocalModelID = value
	}
	if _, hasTtsModel := raw["tts_model_id"]; hasTtsModel {
		update.SetTtsModelID = true
		value, ok := decodeNullableString(body.TtsModelID)
		if !ok {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "tts_model_id must be a string or null")
			return
		}
		update.TtsModelID = value
	}
	if _, hasTtsVoice := raw["tts_voice"]; hasTtsVoice {
		update.SetTtsVoice = true
		value, ok := decodeNullableString(body.TtsVoice)
		if !ok {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "tts_voice must be a string or null")
			return
		}
		update.TtsVoice = value
	}
	if _, hasVocab := raw["custom_vocabulary"]; hasVocab {
		update.SetCustomVocabulary = true
		values, ok := decodeNullableStringArray(body.CustomVocabulary)
		if !ok {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "custom_vocabulary must be an array of strings or null")
			return
		}
		update.CustomVocabulary = values
	}
	if _, hasSpoken := raw["spoken_languages"]; hasSpoken {
		update.SetSpokenLanguages = true
		values, ok := decodeNullableStringArray(body.SpokenLanguages)
		if !ok {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "spoken_languages must be an array of strings or null")
			return
		}
		update.SpokenLanguages = values
	}
	if rawOutLang, hasOutLang := raw["summary_output_language"]; hasOutLang {
		trimmed := bytes.TrimSpace(rawOutLang)
		if len(trimmed) == 0 || trimmed[0] != '"' {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "summary_output_language must be a string")
			return
		}
	}
	if rawRetention, hasRetention := raw["audio_retention_policy"]; hasRetention {
		trimmed := bytes.TrimSpace(rawRetention)
		if len(trimmed) == 0 || trimmed[0] != '"' {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "audio_retention_policy must be a string")
			return
		}
	}

	accountID := currentPrincipal(c).Session.AccountID
	before, err := a.voice.VoiceSettings(c.Request.Context(), accountID, tenantID)
	if a.writeVoiceMediaError(c, "read previous voice settings", err) {
		return
	}
	updated, err := a.voice.UpdateVoiceSettings(c.Request.Context(), accountID, tenantID, update)
	if errors.Is(err, voice.ErrInvalidVoiceSettings) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Voice settings are invalid")
		return
	}
	if a.writeVoiceMediaError(c, "update voice settings", err) {
		return
	}
	sttChanged := body.SpeechProvider != nil || update.SetLocalComputerID || update.SetLocalModelID ||
		body.Language != nil || body.UseGPU != nil || body.SilenceTimeoutSeconds != nil || body.KeepLoadedSeconds != nil
	// Only local speech transport/model changes start ASR workers; TTS-only,
	// custom vocabulary, spoken language hint, and summary-output-language
	// updates never block waiting on LiveKit ASR workers.
	if sttChanged && a.voiceLocalSpeech && (before.SpeechProvider != updated.SpeechProvider ||
		updated.SpeechProvider == voice.SpeechProviderLocal ||
		updated.SpeechProvider == voice.SpeechProviderAuto) {
		a.awaitVoiceWorkers(c.Request.Context())
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, voiceSettingsModel(updated))
}

// listVoiceVocabularyWikiSuggestions returns a read-only, bounded, deterministic
// list of personal vocabulary term suggestions extracted from the caller's own
// Personal Wiki entities inside tenantID. It never mutates voice_settings or
// Personal Wiki state.
func (a *App) listVoiceVocabularyWikiSuggestions(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	accountID := currentPrincipal(c).Session.AccountID
	settings, err := a.voice.VoiceSettings(c.Request.Context(), accountID, tenantID)
	if a.writeVoiceMediaError(c, "read voice settings for vocabulary suggestions", err) {
		return
	}
	existing := make(map[string]struct{}, len(settings.CustomVocabulary))
	for _, term := range settings.CustomVocabulary {
		if key := voice.NormalizeVocabularyKey(term); key != "" {
			existing[key] = struct{}{}
		}
	}

	var candidates []document.WikiVocabularyCandidate
	if a.documents != nil {
		candidates, err = a.documents.ListPersonalWikiVocabularyCandidates(c.Request.Context(), accountID, tenantID)
		if err != nil && !errors.Is(err, document.ErrNotFound) {
			if a.writePersonalWikiError(c, "read Personal Wiki vocabulary suggestions", err) {
				return
			}
		}
	}

	seen := make(map[string]struct{}, min(len(candidates), voice.MaxCustomVocabularyTerms))
	suggestions := make([]httpapi.VoiceVocabularyWikiSuggestion, 0, min(len(candidates), voice.MaxCustomVocabularyTerms))
	for _, cand := range candidates {
		term, termErr := voice.ValidateCustomVocabularyTerm(cand.Term)
		if termErr != nil {
			continue
		}
		key := voice.NormalizeVocabularyKey(term)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		_, alreadyIn := existing[key]
		pageTitle := clipRunes(strings.TrimSpace(cand.PageTitle), maxWikiSuggestionTitleRune)
		if pageTitle == "" {
			pageTitle = term
		}
		suggestions = append(suggestions, httpapi.VoiceVocabularyWikiSuggestion{
			Term:                term,
			SourceKind:          httpapi.VoiceVocabularyWikiSuggestionSourceKind(cand.SourceKind),
			PageId:              cand.PageID,
			PageTitle:           pageTitle,
			AlreadyInVocabulary: alreadyIn,
		})
		if len(suggestions) >= voice.MaxCustomVocabularyTerms {
			break
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.VoiceVocabularyWikiSuggestionsResponse{
		Suggestions: suggestions,
	})
}

func decodeNullableString(raw json.RawMessage) (*string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if string(trimmed) == "null" {
		return nil, true
	}
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return nil, false
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return nil, false
	}
	return &value, true
}

func decodeNullableStringArray(raw json.RawMessage) ([]string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if string(trimmed) == "null" {
		return []string{}, true
	}
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, false
	}
	var elems []json.RawMessage
	if err := json.Unmarshal(trimmed, &elems); err != nil {
		return nil, false
	}
	if len(elems) > maxRawVocabularyInputItems {
		return nil, false
	}
	out := make([]string, 0, len(elems))
	for _, elem := range elems {
		t := bytes.TrimSpace(elem)
		if len(t) == 0 || t[0] != '"' {
			return nil, false
		}
		var item string
		if err := json.Unmarshal(t, &item); err != nil {
			return nil, false
		}
		out = append(out, item)
	}
	return out, true
}

func clipRunes(text string, maxRunes int) string {
	if utf8.RuneCountInString(text) <= maxRunes {
		return text
	}
	return string([]rune(text)[:maxRunes])
}

func voiceSettingsModel(settings voice.Settings) httpapi.VoiceSettings {
	showReadButton := settings.TtsShowReadButton
	autoReadReply := settings.TtsAutoReadReply
	ttsEngine := httpapi.VoiceTtsEngine(settings.TtsEngine)
	ttsSpeed := float32(settings.TtsSpeed)
	ttsVolume := settings.TtsVolume
	ttsCoexist := httpapi.VoiceTtsCoexistPolicy(settings.TtsCoexistPolicy)
	customVocab := settings.CustomVocabulary
	if customVocab == nil {
		customVocab = []string{}
	}
	spokenLangs := settings.SpokenLanguages
	if spokenLangs == nil {
		spokenLangs = []string{}
	}
	summaryOutLang := settings.SummaryOutputLanguage
	if summaryOutLang == "" {
		summaryOutLang = voice.DefaultSummaryOutputLanguage
	}
	audioRetention := httpapi.VoiceAudioRetentionPolicy(settings.AudioRetentionPolicy)
	if !audioRetention.Valid() {
		audioRetention = httpapi.VoiceAudioRetentionPolicyForever
	}
	return httpapi.VoiceSettings{
		SpeechProvider:        httpapi.VoiceSpeechProvider(settings.SpeechProvider),
		LocalComputerId:       settings.LocalComputerID,
		LocalModelId:          settings.LocalModelID,
		Language:              settings.Language,
		SilenceTimeoutSeconds: settings.SilenceTimeoutSeconds,
		UseGpu:                settings.UseGPU,
		KeepLoadedSeconds:     settings.KeepLoadedSeconds,
		TtsShowReadButton:     &showReadButton,
		TtsAutoReadReply:      &autoReadReply,
		TtsEngine:             &ttsEngine,
		TtsModelId:            settings.TtsModelID,
		TtsVoice:              settings.TtsVoice,
		TtsSpeed:              &ttsSpeed,
		TtsVolume:             &ttsVolume,
		TtsCoexistPolicy:      &ttsCoexist,
		CustomVocabulary:      &customVocab,
		SpokenLanguages:       &spokenLangs,
		SummaryOutputLanguage: &summaryOutLang,
		AudioRetentionPolicy:  &audioRetention,
		UpdatedAt:             settings.UpdatedAt,
	}
}
