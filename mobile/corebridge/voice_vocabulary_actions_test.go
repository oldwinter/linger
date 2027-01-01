package corebridge

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestVoiceVocabularyDemoModeLifecycle(t *testing.T) {
	t.Parallel()

	cfg, _ := json.Marshal(StartConfig{
		Platform: "android",
		DataDir:  t.TempDir(),
		DemoMode: true,
	})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// 1. Get initial demo voice vocabulary settings.
	got := dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.get", map[string]any{})
	if !got.Demo || len(got.Settings.CustomVocabulary) == 0 || got.Settings.SummaryOutputLanguage != api.DefaultSummaryOutputLanguage {
		t.Fatalf("unexpected initial demo voice vocabulary settings: %+v", got)
	}

	// 2. Wiki suggestions reflect already_in_vocabulary dynamically.
	wiki := dispatchWorkTestAction[VoiceVocabularyWikiSuggestionsDTO](t, rt, "voice.vocabulary.wikiSuggestions", map[string]any{})
	if !wiki.Demo || len(wiki.Suggestions) < 4 {
		t.Fatalf("unexpected demo wiki suggestions: %+v", wiki)
	}

	// 3. Update vocabulary terms without touching spoken or summary language.
	updatedTerms := dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.updateTerms", map[string]any{
		"terms": []string{"Linger", "TeamHub", "Noise XK"},
	})
	if !slices.Equal(updatedTerms.Settings.CustomVocabulary, []string{"Linger", "TeamHub", "Noise XK"}) {
		t.Fatalf("unexpected updated terms: %+v", updatedTerms.Settings.CustomVocabulary)
	}
	if updatedTerms.Settings.SummaryOutputLanguage != api.DefaultSummaryOutputLanguage {
		t.Fatalf("updating terms must not mutate summary_output_language: %+v", updatedTerms.Settings)
	}

	// 4. Update spoken languages without touching summary language.
	updatedSpoken := dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.updateSpokenLanguages", map[string]any{
		"spoken_languages": []string{"zh", "en", "ja"},
	})
	if !slices.Equal(updatedSpoken.Settings.SpokenLanguages, []string{"zh", "en", "ja"}) {
		t.Fatalf("unexpected spoken languages: %+v", updatedSpoken.Settings.SpokenLanguages)
	}
	if updatedSpoken.Settings.SummaryOutputLanguage != api.DefaultSummaryOutputLanguage {
		t.Fatalf("updating spoken languages must not mutate summary_output_language: %+v", updatedSpoken.Settings)
	}

	// 5. Update summary output language independently.
	updatedSummary := dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.updateSummaryLanguage", map[string]any{
		"summary_output_language": "zh-CN",
	})
	if updatedSummary.Settings.SummaryOutputLanguage != "zh-CN" {
		t.Fatalf("expected zh-CN summary language, got %+v", updatedSummary.Settings)
	}
	if !slices.Equal(updatedSummary.Settings.SpokenLanguages, []string{"zh", "en", "ja"}) {
		t.Fatalf("updating summary language must preserve spoken_languages")
	}
}

func TestVoiceVocabularyLiveFakeServerIsolationAndWorkspaceFencing(t *testing.T) {
	t.Parallel()

	// Verify workspaceAction fences all 5 voice.vocabulary.* actions strictly.
	for _, action := range []string{
		"voice.vocabulary.get",
		"voice.vocabulary.updateTerms",
		"voice.vocabulary.updateSpokenLanguages",
		"voice.vocabulary.updateSummaryLanguage",
		"voice.vocabulary.wikiSuggestions",
	} {
		if !workspaceAction(action) {
			t.Fatalf("expected workspaceAction(%q) == true", action)
		}
	}

	fs, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer fs.Close()
	fs.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		Platform: "ios",
		DataDir:  t.TempDir(),
		DemoMode: false,
	})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	// Disconnected runtime must fail closed with NOT_CONNECTED.
	discReq, _ := json.Marshal(ActionRequest{V: SchemaVersion, Type: "voice.vocabulary.get"})
	discRaw, discErr := rt.Dispatch(discReq)
	if discErr == nil {
		t.Fatalf("expected NOT_CONNECTED when disconnected, got %s", discRaw)
	}
	var discResp ActionResponse
	_ = json.Unmarshal(discRaw, &discResp)
	if discResp.Code != "NOT_CONNECTED" {
		t.Fatalf("expected NOT_CONNECTED, got %q", discResp.Code)
	}

	if _, err := rt.store.PairWithPIN(t.Context(), fs.URL, fs.PairPIN, "", true); err != nil {
		t.Fatalf("PairWithPIN: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		sess := rt.store.OutboxSession()
		if sess.Verified && sess.Client != nil && sess.TenantID != "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for verified workspace session")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 1. Initial GET normalizes frozen TeamHub wire "auto_dominant" while server-side
	//    SummaryOutputLanguageExplicit remains false.
	initial := dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.get", map[string]any{})
	if initial.Demo || initial.Settings.SummaryOutputLanguage != api.DefaultSummaryOutputLanguage {
		t.Fatalf("unexpected live initial settings: %+v", initial)
	}
	if fs.VoiceVocabularyState().SummaryOutputLanguageExplicit {
		t.Fatalf("server-side SummaryOutputLanguageExplicit must remain false on GET")
	}

	// 2. Isolated PATCHes each send ONLY their single field on the wire, preserving
	//    server-side unset summary_output_language across vocabulary and spoken edits.
	_ = dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.updateTerms", map[string]any{
		"terms": []string{"Linger", "TeamHub"},
	})
	if fs.VoiceVocabularyState().SummaryOutputLanguageExplicit {
		t.Fatalf("updateTerms must not set server-side SummaryOutputLanguageExplicit")
	}
	_ = dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.updateSpokenLanguages", map[string]any{
		"spoken_languages": []string{"en", "ja"},
	})
	if fs.VoiceVocabularyState().SummaryOutputLanguageExplicit {
		t.Fatalf("updateSpokenLanguages must not set server-side SummaryOutputLanguageExplicit")
	}
	sumDTO := dispatchWorkTestAction[VoiceVocabularyStateDTO](t, rt, "voice.vocabulary.updateSummaryLanguage", map[string]any{
		"summary_output_language": "en",
	})
	if sumDTO.Settings.SummaryOutputLanguage != "en" {
		t.Fatalf("expected en summary language, got %+v", sumDTO.Settings)
	}
	if !fs.VoiceVocabularyState().SummaryOutputLanguageExplicit {
		t.Fatalf("updateSummaryLanguage must set server-side SummaryOutputLanguageExplicit")
	}

	st := fs.VoiceVocabularyState()
	if len(st.PatchBodies) != 3 {
		t.Fatalf("expected 3 isolated PATCH calls, got %d (%v)", len(st.PatchBodies), st.PatchBodies)
	}
	wantKeys := []string{"custom_vocabulary", "spoken_languages", "summary_output_language"}
	for i, raw := range st.PatchBodies {
		var m map[string]json.RawMessage
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatalf("patch %d invalid json: %v", i, err)
		}
		if len(m) != 1 {
			t.Fatalf("patch %d must have exactly 1 key (%s), got %s", i, wantKeys[i], raw)
		}
		if _, ok := m[wantKeys[i]]; !ok {
			t.Fatalf("patch %d missing expected key %q: %s", i, wantKeys[i], raw)
		}
	}

	// 3. Wiki suggestions classification: 200 -> suggestions, 404/501 -> WIKI_SUGGESTIONS_UNSUPPORTED, 401 -> UNAUTHORIZED.
	wiki := dispatchWorkTestAction[VoiceVocabularyWikiSuggestionsDTO](t, rt, "voice.vocabulary.wikiSuggestions", map[string]any{})
	if len(wiki.Suggestions) == 0 {
		t.Fatalf("expected wiki suggestions from FakeServer")
	}

	for _, tc := range []struct {
		status   int
		wantCode string
	}{
		{http.StatusNotFound, "WIKI_SUGGESTIONS_UNSUPPORTED"},
		{http.StatusNotImplemented, "WIKI_SUGGESTIONS_UNSUPPORTED"},
		{http.StatusUnauthorized, "UNAUTHORIZED"},
	} {
		st.WikiSuggestionsStatus = tc.status
		rawResp, _ := rt.Dispatch([]byte(`{"id":"wiki_err","type":"voice.vocabulary.wikiSuggestions","payload":{}}`))
		var resp ActionResponse
		if err := json.Unmarshal(rawResp, &resp); err != nil {
			t.Fatalf("decode error resp: %v", err)
		}
		if resp.OK || resp.Code != tc.wantCode {
			t.Errorf("status %d: got ok=%v code=%q want ok=false code=%q", tc.status, resp.OK, resp.Code, tc.wantCode)
		}
	}

	// 4. Reject invalid payloads before network (auto summary, disallowed char, missing terms).
	for _, rawReq := range []string{
		`{"id":"bad1","type":"voice.vocabulary.updateTerms","payload":{}}`,
		`{"id":"bad2","type":"voice.vocabulary.updateTerms","payload":{"terms":["bad\u200Bterm"]}}`,
		`{"id":"bad3","type":"voice.vocabulary.updateSpokenLanguages","payload":{"spoken_languages":["auto"]}}`,
		`{"id":"bad4","type":"voice.vocabulary.updateSummaryLanguage","payload":{"summary_output_language":"auto"}}`,
	} {
		rawResp, _ := rt.Dispatch([]byte(rawReq))
		var resp ActionResponse
		if err := json.Unmarshal(rawResp, &resp); err != nil {
			t.Fatalf("decode invalid resp: %v", err)
		}
		if resp.OK || resp.Code != "INVALID_PAYLOAD" {
			t.Errorf("req %s: got ok=%v code=%q want INVALID_PAYLOAD", rawReq, resp.OK, resp.Code)
		}
	}

	// 5. Stale workspace_scope stamp MUST fail closed with WORKSPACE_CHANGED!
	rawStale, _ := rt.Dispatch([]byte(`{"id":"stale1","type":"voice.vocabulary.get","workspace_scope":"wrong:scope","workspace_generation":999,"payload":{}}`))
	var staleResp ActionResponse
	if err := json.Unmarshal(rawStale, &staleResp); err != nil {
		t.Fatalf("decode stale resp: %v", err)
	}
	if staleResp.OK || staleResp.Code != "WORKSPACE_CHANGED" {
		t.Fatalf("expected WORKSPACE_CHANGED on stale scope, got %+v", staleResp)
	}
}
