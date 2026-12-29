package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
)

func TestVoiceVocabularyIsolatedPatchPayloadsAndDecoding(t *testing.T) {
	var (
		mu         sync.Mutex
		requests   []struct{ method, path, body string }
		nextStatus = http.StatusOK
		nextBody   = `{"speech_provider":"auto","language":"en","custom_vocabulary":["Linger"],"spoken_languages":["en","zh"],"summary_output_language":null,"updated_at":"2026-12-30T00:00:00Z"}`
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		requests = append(requests, struct{ method, path, body string }{r.Method, r.URL.Path, string(raw)})
		status := nextStatus
		body := nextBody
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeCompanion,
		Token:          "tok_vocab",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx := context.Background()

	// 1. GET preserves explicit null/unset summary_output_language metadata while defaulting display value to auto_dominant.
	got, err := client.GetVoiceVocabularySettings(ctx, "ten_1")
	if err != nil {
		t.Fatalf("GetVoiceVocabularySettings: %v", err)
	}
	if got.SummaryOutputLanguage != DefaultSummaryOutputLanguage || got.SummaryOutputLanguageExplicit {
		t.Fatalf("expected unset summary_output_language default auto_dominant + explicit=false, got %+v", got)
	}
	if !slices.Equal(got.CustomVocabulary, []string{"Linger"}) || !slices.Equal(got.SpokenLanguages, []string{"en", "zh"}) {
		t.Fatalf("unexpected settings: %+v", got)
	}
	if got.LegacyLanguage != "en" {
		t.Fatalf("expected LegacyLanguage=en, got %q", got.LegacyLanguage)
	}

	// 2. PatchCustomVocabulary sends ONLY {"custom_vocabulary":[...]} and preserves empty array [].
	mu.Lock()
	nextBody = `{"language":"auto","custom_vocabulary":["Linger","Soniox"],"spoken_languages":["en"],"summary_output_language":"auto_dominant"}`
	mu.Unlock()
	patched, err := client.PatchCustomVocabulary(ctx, "ten_1", []string{" Linger ", "Soniox"})
	if err != nil {
		t.Fatalf("PatchCustomVocabulary: %v", err)
	}
	if !patched.SummaryOutputLanguageExplicit || patched.SummaryOutputLanguage != "auto_dominant" {
		t.Fatalf("expected explicit auto_dominant, got %+v", patched)
	}

	// Clear all sends [] not null.
	_, err = client.PatchCustomVocabulary(ctx, "ten_1", nil)
	if err != nil {
		t.Fatalf("PatchCustomVocabulary clear: %v", err)
	}

	// 3. PatchSpokenLanguages sends ONLY {"spoken_languages":[...]} and deduplicates case-insensitively on valid subtags.
	_, err = client.PatchSpokenLanguages(ctx, "ten_1", []string{"zh-CN", "en", "zh-cn"})
	if err != nil {
		t.Fatalf("PatchSpokenLanguages: %v", err)
	}
	if _, err := client.PatchSpokenLanguages(ctx, "ten_1", []string{"ZH"}); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected uppercase primary subtag ZH to be rejected, got %v", err)
	}

	// 4. PatchSummaryOutputLanguage sends ONLY {"summary_output_language":"..."}.
	mu.Lock()
	nextBody = `{"language":"auto","custom_vocabulary":[],"spoken_languages":["zh","en"],"summary_output_language":"zh-CN"}`
	mu.Unlock()
	sumPatched, err := client.PatchSummaryOutputLanguage(ctx, "ten_1", "zh-CN")
	if err != nil {
		t.Fatalf("PatchSummaryOutputLanguage: %v", err)
	}
	if sumPatched.SummaryOutputLanguage != "zh-CN" || !sumPatched.SummaryOutputLanguageExplicit {
		t.Fatalf("expected explicit zh-CN, got %+v", sumPatched)
	}

	mu.Lock()
	captured := append([]struct{ method, path, body string }(nil), requests...)
	mu.Unlock()

	if len(captured) != 5 {
		t.Fatalf("expected 5 requests, got %d", len(captured))
	}
	assertOnlyKeys := func(raw string, wantKey string) map[string]json.RawMessage {
		t.Helper()
		var obj map[string]json.RawMessage
		if err := json.Unmarshal([]byte(raw), &obj); err != nil {
			t.Fatalf("invalid json %q: %v", raw, err)
		}
		if len(obj) != 1 {
			t.Fatalf("expected isolated single-key PATCH %q, got %s", wantKey, raw)
		}
		if _, ok := obj[wantKey]; !ok {
			t.Fatalf("missing key %q in %s", wantKey, raw)
		}
		return obj
	}

	assertOnlyKeys(captured[1].body, "custom_vocabulary")
	clearObj := assertOnlyKeys(captured[2].body, "custom_vocabulary")
	if string(clearObj["custom_vocabulary"]) != "[]" {
		t.Fatalf("expected clear custom_vocabulary to be [], got %s", clearObj["custom_vocabulary"])
	}
	spokenObj := assertOnlyKeys(captured[3].body, "spoken_languages")
	if string(spokenObj["spoken_languages"]) != `["zh-CN","en"]` {
		t.Fatalf("expected deduplicated spoken_languages [\"zh-CN\",\"en\"], got %s", spokenObj["spoken_languages"])
	}
	sumObj := assertOnlyKeys(captured[4].body, "summary_output_language")
	if string(sumObj["summary_output_language"]) != `"zh-CN"` {
		t.Fatalf("expected summary_output_language \"zh-CN\", got %s", sumObj["summary_output_language"])
	}
}

func TestVoiceVocabularyValidationAndWikiSuggestionsErrors(t *testing.T) {
	// Validation parity checks.
	if _, err := ValidateCustomVocabularyTerm("hello\u200Bworld"); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected Cf invisible char to fail validation, got %v", err)
	}
	if _, err := ValidateCustomVocabularyTerm("line\u2028break"); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected U+2028 to fail validation, got %v", err)
	}
	if _, err := ValidateCustomVocabularyTerm(strings.Repeat("a", MaxCustomVocabularyTermRunes+1)); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected >64 runes to fail validation, got %v", err)
	}
	if _, err := NormalizeSummaryOutputLanguage("auto"); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected summary_output_language=auto to fail, got %v", err)
	}
	if _, err := NormalizeSummaryOutputLanguage(""); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected empty summary_output_language to fail, got %v", err)
	}
	if _, err := NormalizeSpokenLanguages([]string{"auto"}); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected spoken_languages=auto to fail, got %v", err)
	}
	if _, err := NormalizeSpokenLanguages([]string{"en", "zh", "ja", "ko", "fr", "de", "es", "pt", "ru"}); !errors.Is(err, ErrInvalidVoiceVocabulary) {
		t.Fatalf("expected >8 spoken_languages to fail, got %v", err)
	}

	// Wiki suggestions normalization & error classification (404/501 unsupported, 401 unauthorized, 500 failed).
	statusCode := http.StatusOK
	respBody := `{"suggestions":[
		{"term":"LingerX","source_kind":"project","page_id":"p1","page_title":"LingerX Spec","already_in_vocabulary":false},
		{"term":"lingerx","source_kind":"topic","page_id":"p2","page_title":"Dup","already_in_vocabulary":false},
		{"term":"Bad\u200B","source_kind":"glossary","page_id":"p3","page_title":"Bad","already_in_vocabulary":false},
		{"term":"UnknownKind","source_kind":"invalid_kind","page_id":"p4","page_title":"X","already_in_vocabulary":false},
		{"term":"Soniox","source_kind":"glossary","page_id":"p5","page_title":"","already_in_vocabulary":true}
	]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(statusCode)
		_, _ = w.Write([]byte(respBody))
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeCompanion,
		Token:          "tok_wiki",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx := context.Background()
	res, err := client.GetVoiceVocabularyWikiSuggestions(ctx, "ten_1")
	if err != nil {
		t.Fatalf("GetVoiceVocabularyWikiSuggestions: %v", err)
	}
	if len(res.Suggestions) != 2 {
		t.Fatalf("expected 2 normalized suggestions, got %+v", res.Suggestions)
	}
	if res.Suggestions[0].Term != "LingerX" || res.Suggestions[1].Term != "Soniox" || res.Suggestions[1].PageTitle != "Soniox" {
		t.Fatalf("unexpected normalized suggestions: %+v", res.Suggestions)
	}

	for _, tc := range []struct {
		status int
		body   string
		want   WikiSuggestionsErrorKind
	}{
		{http.StatusNotFound, `{"error":{"code":"NOT_FOUND","message":"missing"}}`, WikiSuggestionsErrorUnsupported},
		{http.StatusNotImplemented, `{"error":{"code":"NOT_IMPLEMENTED","message":"unimplemented"}}`, WikiSuggestionsErrorUnsupported},
		{http.StatusUnauthorized, `{"error":{"code":"UNAUTHORIZED","message":"expired"}}`, WikiSuggestionsErrorUnauthorized},
		{http.StatusInternalServerError, `{"error":{"code":"INTERNAL","message":"boom"}}`, WikiSuggestionsErrorFailed},
	} {
		statusCode = tc.status
		respBody = tc.body
		_, err := client.GetVoiceVocabularyWikiSuggestions(ctx, "ten_1")
		if got := ClassifyWikiSuggestionsError(err); got != tc.want {
			t.Errorf("status %d: ClassifyWikiSuggestionsError = %q, want %q (err=%v)", tc.status, got, tc.want, err)
		}
	}

	// Reject path traversal in tenantID before hitting server.
	if _, err := client.GetVoiceVocabularySettings(ctx, "../evil"); err == nil {
		t.Fatal("expected traversal tenantID to fail")
	}
}
