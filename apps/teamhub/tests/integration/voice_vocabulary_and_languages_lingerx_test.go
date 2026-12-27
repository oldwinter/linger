package integration_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// TestVoiceVocabularyCRUDValidationAndPrivacyRedLine verifies PR-W1-B2
// custom_vocabulary, spoken_languages, and summary_output_language CRUD on
// PATCH/PUT/GET /v0/tenants/{tenantId}/voice-settings against real PostgreSQL.
func TestVoiceVocabularyCRUDValidationAndPrivacyRedLine(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	settingsPath := "/v0/tenants/" + acmeTenant + "/voice-settings"

	// Default voice settings return empty arrays and auto_dominant.
	status, headers, body := env.request(alice, http.MethodGet, settingsPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET default voice-settings status=%d body=%s", status, body)
	}
	if headers.Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", headers.Get("Cache-Control"))
	}
	var initial httpapi.VoiceSettings
	if err := json.Unmarshal(body, &initial); err != nil {
		t.Fatal(err)
	}
	if initial.CustomVocabulary == nil || len(*initial.CustomVocabulary) != 0 {
		t.Fatalf("expected empty custom_vocabulary default, got %+v", initial.CustomVocabulary)
	}
	if initial.SpokenLanguages == nil || len(*initial.SpokenLanguages) != 0 {
		t.Fatalf("expected empty spoken_languages default, got %+v", initial.SpokenLanguages)
	}
	if initial.SummaryOutputLanguage == nil || *initial.SummaryOutputLanguage != "auto_dominant" {
		t.Fatalf("expected summary_output_language=auto_dominant, got %+v", initial.SummaryOutputLanguage)
	}

	// PATCH normalizes, trims, and deduplicates preserving first-seen casing/order.
	cjkName := "\u6797\u660e"
	status, _, body = env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"custom_vocabulary":       []string{"  oMLX ", "omlx", "LingerX", " " + cjkName + " ", cjkName, "Noise_XK"},
		"spoken_languages":        []string{"zh", "en", "zh"},
		"summary_output_language": "ja",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PATCH voice-settings status=%d body=%s", status, body)
	}
	var updated httpapi.VoiceSettings
	if err := json.Unmarshal(body, &updated); err != nil {
		t.Fatal(err)
	}
	wantVocab := []string{"oMLX", "LingerX", cjkName, "Noise_XK"}
	if updated.CustomVocabulary == nil || len(*updated.CustomVocabulary) != len(wantVocab) {
		t.Fatalf("custom_vocabulary=%+v want=%v", updated.CustomVocabulary, wantVocab)
	}
	for i, w := range wantVocab {
		if (*updated.CustomVocabulary)[i] != w {
			t.Fatalf("custom_vocabulary[%d]=%q want=%q", i, (*updated.CustomVocabulary)[i], w)
		}
	}
	if updated.SpokenLanguages == nil || len(*updated.SpokenLanguages) != 2 || (*updated.SpokenLanguages)[0] != "zh" || (*updated.SpokenLanguages)[1] != "en" {
		t.Fatalf("spoken_languages=%+v want=[zh en]", updated.SpokenLanguages)
	}
	if updated.SummaryOutputLanguage == nil || *updated.SummaryOutputLanguage != "ja" {
		t.Fatalf("summary_output_language=%+v want=ja", updated.SummaryOutputLanguage)
	}

	// Omitting custom_vocabulary in subsequent PATCH preserves existing entries.
	status, _, body = env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"summary_output_language": "auto_dominant",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("partial PATCH status=%d body=%s", status, body)
	}
	var preserved httpapi.VoiceSettings
	if err := json.Unmarshal(body, &preserved); err != nil {
		t.Fatal(err)
	}
	if preserved.CustomVocabulary == nil || len(*preserved.CustomVocabulary) != len(wantVocab) {
		t.Fatalf("omitted custom_vocabulary must preserve existing entries, got %+v", preserved.CustomVocabulary)
	}
	if preserved.SummaryOutputLanguage == nil || *preserved.SummaryOutputLanguage != "auto_dominant" {
		t.Fatalf("summary_output_language=%+v want=auto_dominant", preserved.SummaryOutputLanguage)
	}

	// Reject invalid inputs (control chars, >64 runes, non-string, >200 cap, "auto" in spoken_languages)
	// and never echo raw secret vocabulary terms in HTTP error responses.
	const secretTerm = "SECRET_TERM_DO_NOT_ECHO_4242"
	over200 := make([]string, 0, 201)
	for i := 0; i < 201; i++ {
		over200 = append(over200, fmt.Sprintf("VocabTerm_%03d", i))
	}
	badPayloads := []map[string]any{
		{"custom_vocabulary": []any{secretTerm, 123}},
		{"custom_vocabulary": []any{secretTerm, nil}},
		{"custom_vocabulary": []string{secretTerm + "\ninject"}},
		{"custom_vocabulary": []string{secretTerm + "\tinject"}},
		{"custom_vocabulary": []string{"   "}},
		{"custom_vocabulary": []string{secretTerm + strings.Repeat("z", 50)}},
		{"custom_vocabulary": over200},
		{"spoken_languages": []string{"auto"}},
		{"spoken_languages": []string{"invalid_lang"}},
		{"spoken_languages": []string{"en", "zh", "ja", "ko", "fr", "de", "es", "pt", "it"}},
		{"summary_output_language": "auto"},
		{"summary_output_language": "invalid_lang"},
	}
	for idx, payload := range badPayloads {
		status, _, body = env.request(alice, http.MethodPatch, settingsPath, payload, "")
		if status != http.StatusBadRequest {
			t.Fatalf("case %d: status=%d want=400 body=%s", idx, status, body)
		}
		bodyStr := string(body)
		if !strings.Contains(bodyStr, `"code":"INVALID_REQUEST"`) {
			t.Fatalf("case %d: expected INVALID_REQUEST, got %s", idx, bodyStr)
		}
		if strings.Contains(bodyStr, secretTerm) {
			t.Fatalf("case %d: privacy violation: response echoed raw term: %s", idx, bodyStr)
		}
	}

	// Explicit [] clears custom_vocabulary cleanly.
	status, _, body = env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"custom_vocabulary": []string{},
		"spoken_languages":  []string{},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("clear PATCH status=%d body=%s", status, body)
	}
	var cleared httpapi.VoiceSettings
	if err := json.Unmarshal(body, &cleared); err != nil {
		t.Fatal(err)
	}
	if cleared.CustomVocabulary == nil || len(*cleared.CustomVocabulary) != 0 {
		t.Fatalf("expected cleared custom_vocabulary, got %+v", cleared.CustomVocabulary)
	}
	if cleared.SpokenLanguages == nil || len(*cleared.SpokenLanguages) != 0 {
		t.Fatalf("expected cleared spoken_languages, got %+v", cleared.SpokenLanguages)
	}
}

// TestVoiceVocabularyWikiSuggestionsReadOnlyAndIsolated proves against real
// PostgreSQL that GET /v0/tenants/{tenantId}/voice-settings/vocabulary/wiki-suggestions:
// (a) extracts the caller's Wiki contacts, clients, projects, glossary & aliases,
// (b) never leaks cross-account or cross-tenant Wiki pages,
// (c) is strictly read-only and leaves voice_settings.custom_vocabulary untouched,
// (d) accurately computes already_in_vocabulary and sets Cache-Control: no-store.
func TestVoiceVocabularyWikiSuggestionsReadOnlyAndIsolated(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)

	var aliceActorID string
	if err := env.pool.QueryRow(t.Context(), `SELECT id FROM actors WHERE tenant_id=$1 AND account_id='account_alice' AND kind='human'`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const bobActorID = "actor_acme_bob"

	// Create a second tenant with a separate account/actor to test cross-tenant isolation.
	const otherTenant = "ten_other_vocab_iso"
	const otherAccountID = "account_carol_vocab_other"
	const otherCarolActorID = "actor_other_carol_vocab"
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO accounts(id,email,password_hash)
		VALUES($1,'carol-vocab-other@example.com',$2)
	`, otherAccountID, lowCostIntegrationPasswordHash("carol-vocab-other@example.com", "teamhub-dev-carol")); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,account_id)
		VALUES($1,$2,'human','Carol Other',$3)
	`, otherCarolActorID, otherTenant, otherAccountID); err != nil {
		t.Fatal(err)
	}

	seedWikiPage := func(tenantID, ownerActorID, wikiID, docID, pageKey, title, markdown string) {
		t.Helper()
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO personal_wikis(id,tenant_id,owner_actor_id,current_revision_id,published_at)
			VALUES($1,$2,$3,'rev_1',now())
			ON CONFLICT (id) DO NOTHING
		`, wikiID, tenantID, ownerActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'markdown',$4,'human',$4,'human','active')
		`, docID, tenantID, title, ownerActorID); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(markdown))
		shaHex := hex.EncodeToString(sum[:])
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO document_texts(document_id,tenant_id,source_kind,source_id,status,search_text,markdown,markdown_sha256)
			VALUES($1,$2,'native_body','seq:1','ready',$3,$4,$5)
		`, docID, tenantID, title, markdown, shaHex); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,role,status)
			VALUES($1,$2,$3,'wiki_page',$4,'viewer','active')
		`, "bind_"+docID, tenantID, docID, wikiID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id)
			VALUES($1,$2,$3,$4)
		`, wikiID, tenantID, pageKey, docID); err != nil {
			t.Fatal(err)
		}
	}

	cjkAlias := "\u5929\u5de5\u5f15\u64ce"
	// Alice's Wiki pages in acmeTenant.
	seedWikiPage(acmeTenant, aliceActorID, "wiki_alice_acme", "doc_alice_contact", "contacts/dr-maya-lin.md", "Dr. Maya Lin",
		"---\ncontact_name: Dr. Maya Lin\norganization: Simplex Labs\naliases:\n  - MayaL\n---\n# Dr. Maya Lin\n")
	seedWikiPage(acmeTenant, aliceActorID, "wiki_alice_acme", "doc_alice_project", "projects/omlx.md", "oMLX Runtime",
		"---\nproject_name: oMLX\naliases:\n  - LingerX\n  - \""+cjkAlias+"\"\n---\n# oMLX\n")
	seedWikiPage(acmeTenant, aliceActorID, "wiki_alice_acme", "doc_alice_glossary", "glossary/noise-xk.md", "Noise_XK",
		"---\nterm: Noise_XK\n---\n# Noise_XK\n")
	// Session page must be excluded from entity vocabulary suggestions.
	seedWikiPage(acmeTenant, aliceActorID, "wiki_alice_acme", "doc_alice_session", "sessions/2026-12-26/cap_1.md", "Session 2026-12-26",
		"---\nsession_id: cap_1\n---\n# Session\n")

	// Bob's Wiki page in acmeTenant (MUST NOT leak to Alice).
	seedWikiPage(acmeTenant, bobActorID, "wiki_bob_acme", "doc_bob_secret", "contacts/bob-secret-contact.md", "BobSecretContact",
		"---\ncontact_name: BobSecretContact\naliases:\n  - BobSecretAlias\n---\n# BobSecretContact\n")

	// Carol's Wiki page in otherTenant (MUST NOT leak into acmeTenant, and Alice gets 404 on otherTenant).
	seedWikiPage(otherTenant, otherCarolActorID, "wiki_carol_other", "doc_other_tenant", "projects/other-tenant-secret.md", "OtherTenantSecretProj",
		"---\nproject_name: OtherTenantSecretProj\n---\n# OtherTenantSecretProj\n")

	// Pre-populate Alice's custom_vocabulary with ["omlx"] (different casing to test already_in_vocabulary!).
	settingsPath := "/v0/tenants/" + acmeTenant + "/voice-settings"
	status, _, body := env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"custom_vocabulary": []string{"omlx"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("seed Alice voice-settings status=%d body=%s", status, body)
	}

	suggestionsPath := "/v0/tenants/" + acmeTenant + "/voice-settings/vocabulary/wiki-suggestions"
	status, headers, body := env.request(alice, http.MethodGet, suggestionsPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET wiki-suggestions status=%d body=%s", status, body)
	}
	if headers.Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", headers.Get("Cache-Control"))
	}
	var resp httpapi.VoiceVocabularyWikiSuggestionsResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatal(err)
	}

	byTerm := make(map[string]httpapi.VoiceVocabularyWikiSuggestion, len(resp.Suggestions))
	for _, s := range resp.Suggestions {
		byTerm[s.Term] = s
	}

	// (a) Reflects caller's Wiki contacts, organizations, projects, glossary, and aliases.
	for _, wantTerm := range []string{"Dr. Maya Lin", "Simplex Labs", "MayaL", "oMLX", "LingerX", cjkAlias, "Noise_XK"} {
		if _, ok := byTerm[wantTerm]; !ok {
			t.Fatalf("missing expected Wiki suggestion %q in %+v", wantTerm, resp.Suggestions)
		}
	}
	if byTerm["Dr. Maya Lin"].SourceKind != httpapi.VoiceVocabularyWikiSuggestionSourceKindContact {
		t.Fatalf("Dr. Maya Lin source_kind=%q want contact", byTerm["Dr. Maya Lin"].SourceKind)
	}
	if byTerm["oMLX"].SourceKind != httpapi.VoiceVocabularyWikiSuggestionSourceKindProject {
		t.Fatalf("oMLX source_kind=%q want project", byTerm["oMLX"].SourceKind)
	}
	if byTerm["Noise_XK"].SourceKind != httpapi.VoiceVocabularyWikiSuggestionSourceKindGlossary {
		t.Fatalf("Noise_XK source_kind=%q want glossary", byTerm["Noise_XK"].SourceKind)
	}
	if _, leakedSession := byTerm["Session 2026-12-26"]; leakedSession {
		t.Fatalf("session record page should not appear in vocabulary suggestions")
	}

	// (b) Cross-account and cross-tenant isolation.
	for _, forbidden := range []string{"BobSecretContact", "BobSecretAlias", "OtherTenantSecretProj"} {
		if _, leaked := byTerm[forbidden]; leaked {
			t.Fatalf("isolation leak: suggestion %q appeared for Alice in %s", forbidden, acmeTenant)
		}
	}
	// Bob only sees Bob's own Wiki entities, never Alice's.
	status, _, body = env.request(bob, http.MethodGet, suggestionsPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("Bob GET wiki-suggestions status=%d body=%s", status, body)
	}
	bobBody := string(body)
	if strings.Contains(bobBody, "MayaL") || strings.Contains(bobBody, "Noise_XK") || strings.Contains(bobBody, "OtherTenantSecretProj") {
		t.Fatalf("Bob saw Alice's Wiki suggestions: %s", bobBody)
	}
	if !strings.Contains(bobBody, "BobSecretContact") || !strings.Contains(bobBody, "BobSecretAlias") {
		t.Fatalf("Bob missing own Wiki suggestions: %s", bobBody)
	}

	// Cross-tenant call from Alice to otherTenant returns 404.
	if crossStatus, _, crossBody := env.request(alice, http.MethodGet, "/v0/tenants/"+otherTenant+"/voice-settings/vocabulary/wiki-suggestions", nil, ""); crossStatus != http.StatusNotFound {
		t.Fatalf("Alice cross-tenant wiki-suggestions status=%d want 404 body=%s", crossStatus, crossBody)
	}

	// (d) already_in_vocabulary accurately reflects case-insensitive existing terms.
	if !byTerm["oMLX"].AlreadyInVocabulary {
		t.Fatalf("expected oMLX already_in_vocabulary=true (matches saved 'omlx')")
	}
	if byTerm["LingerX"].AlreadyInVocabulary {
		t.Fatalf("expected LingerX already_in_vocabulary=false")
	}

	// (c) Strictly read-only: voice_settings.custom_vocabulary was NOT mutated.
	status, _, body = env.request(alice, http.MethodGet, settingsPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET voice-settings after suggestions status=%d body=%s", status, body)
	}
	var after httpapi.VoiceSettings
	if err := json.Unmarshal(body, &after); err != nil {
		t.Fatal(err)
	}
	if after.CustomVocabulary == nil || len(*after.CustomVocabulary) != 1 || (*after.CustomVocabulary)[0] != "omlx" {
		t.Fatalf("wiki-suggestions mutated voice_settings.custom_vocabulary: got %+v", after.CustomVocabulary)
	}

	// Verify memory_source.meeting_summary_inputs view exposes custom_vocabulary
	// and summary_output_language columns from voice_settings cleanly.
	var viewCols int
	if err := env.pool.QueryRow(t.Context(), `
		SELECT count(*)
		FROM information_schema.columns
		WHERE table_schema = 'memory_source'
		  AND table_name = 'meeting_summary_inputs'
		  AND column_name IN ('custom_vocabulary', 'summary_output_language')
	`).Scan(&viewCols); err != nil || viewCols != 2 {
		t.Fatalf("memory_source.meeting_summary_inputs missing B2 columns: count=%d err=%v", viewCols, err)
	}
}

// TestVoiceVocabularyWikiSuggestionsNotStarvedBySessions proves against real
// PostgreSQL that inserting >500 sessions/ pages does NOT starve terms/ and
// topics/ entity suggestions (SQL entity-prefix predicate runs before LIMIT).
func TestVoiceVocabularyWikiSuggestionsNotStarvedBySessions(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)

	var aliceActorID string
	if err := env.pool.QueryRow(t.Context(), `SELECT id FROM actors WHERE tenant_id=$1 AND account_id='account_alice' AND kind='human'`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const wikiID = "wiki_alice_starve"
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO personal_wikis(id,tenant_id,owner_actor_id,current_revision_id,published_at)
		VALUES($1,$2,$3,'rev_1',now())
		ON CONFLICT (id) DO NOTHING
	`, wikiID, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	// Bulk-insert 520 sessions/ pages that sort lexicographically before terms/ and topics/.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
		SELECT 'doc_sess_' || lpad(n::text, 4, '0'), $1, 'Session ' || n, 'markdown', $2, 'human', $2, 'human', 'active'
		FROM generate_series(1, 520) AS n
	`, acmeTenant, aliceActorID); err != nil {
		t.Fatalf("bulk insert sessions documents: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,role,status)
		SELECT 'bind_doc_sess_' || lpad(n::text, 4, '0'), $1, 'doc_sess_' || lpad(n::text, 4, '0'), 'wiki_page', $2, 'viewer', 'active'
		FROM generate_series(1, 520) AS n
	`, acmeTenant, wikiID); err != nil {
		t.Fatalf("bulk insert sessions bindings: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id)
		SELECT $2, $1, 'sessions/2026-12-' || lpad(n::text, 4, '0') || '.md', 'doc_sess_' || lpad(n::text, 4, '0')
		FROM generate_series(1, 520) AS n
	`, acmeTenant, wikiID); err != nil {
		t.Fatalf("bulk insert sessions pages: %v", err)
	}
	seedEntity := func(docID, pageKey, title, md string) {
		t.Helper()
		sum := sha256.Sum256([]byte(md))
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'markdown',$4,'human',$4,'human','active')
		`, docID, acmeTenant, title, aliceActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO document_texts(document_id,tenant_id,source_kind,source_id,status,search_text,markdown,markdown_sha256)
			VALUES($1,$2,'native_body','seq:1','ready',$3,$4,$5)
		`, docID, acmeTenant, title, md, hex.EncodeToString(sum[:])); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,role,status)
			VALUES($1,$2,$3,'wiki_page',$4,'viewer','active')
		`, "bind_"+docID, acmeTenant, docID, wikiID); err != nil {
			t.Fatal(err)
		}
		if _, err := env.pool.Exec(t.Context(), `
			INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id)
			VALUES($1,$2,$3,$4)
		`, wikiID, acmeTenant, pageKey, docID); err != nil {
			t.Fatal(err)
		}
	}
	seedEntity("doc_terms_1", "terms/mlx-quantization.md", "MLX Quantization", "---\nterm: MLXQuant\n---\n# MLXQuant\n")
	seedEntity("doc_topics_1", "topics/noise-xk-handshake.md", "NoiseXK Handshake", "---\ntopic_name: NoiseXKHandshake\n---\n# NoiseXKHandshake\n")

	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/voice-settings/vocabulary/wiki-suggestions", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET wiki-suggestions status=%d body=%s", status, body)
	}
	bodyStr := string(body)
	if !strings.Contains(bodyStr, "MLXQuant") || !strings.Contains(bodyStr, "NoiseXKHandshake") {
		t.Fatalf("terms/ or topics/ entities starved by >500 sessions/ pages: %s", bodyStr)
	}
	if strings.Contains(bodyStr, "Session 1") {
		t.Fatalf("sessions/ page leaked into suggestions: %s", bodyStr)
	}
}

// TestVoiceSummaryOutputLanguageInheritanceConsistency proves all 4 cases of
// summary_output_language vs legacy accounts.generation_language against real PostgreSQL:
// (1) no voice_settings row + generation_language='zh-CN' -> inherits 'zh-CN',
// (2) unrelated TTS/vocab PATCH + generation_language='zh-CN' -> DB NULL, STILL inherits 'zh-CN',
// (3) explicit PATCH {"summary_output_language":"auto_dominant"} -> DB 'auto_dominant', suppresses 'zh-CN',
// (4) explicit PATCH {"summary_output_language":"en"} -> forces 'en' and survives unrelated PATCH.
func TestVoiceSummaryOutputLanguageInheritanceConsistency(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	settingsPath := "/v0/tenants/" + acmeTenant + "/voice-settings"

	if _, err := env.pool.Exec(t.Context(), `UPDATE accounts SET generation_language = 'zh-CN' WHERE id = 'account_alice'`); err != nil {
		t.Fatal(err)
	}

	resolveEffectiveForAlice := func() (dbSummaryOut *string, effective string) {
		t.Helper()
		var genLang string
		if err := env.pool.QueryRow(t.Context(), `
			SELECT a.generation_language, vs.summary_output_language
			FROM accounts a
			LEFT JOIN voice_settings vs
			  ON vs.account_id = a.id AND vs.tenant_id = $1
			WHERE a.id = 'account_alice'
		`, acmeTenant).Scan(&genLang, &dbSummaryOut); err != nil {
			t.Fatal(err)
		}
		effective = voice.ResolveEffectiveSummaryOutputLanguage(genLang)
		if dbSummaryOut != nil {
			effective = voice.ResolveEffectiveSummaryOutputLanguage(*dbSummaryOut)
		}
		return dbSummaryOut, effective
	}

	// Case 1: no voice_settings row + generation_language='zh-CN' -> inherits 'zh-CN'.
	dbVal, eff := resolveEffectiveForAlice()
	if dbVal != nil || eff != "zh-CN" {
		t.Fatalf("case 1 (no row): db=%v eff=%q want (nil, zh-CN)", dbVal, eff)
	}

	// Case 2: unrelated TTS/vocab PATCH keeps DB NULL and STILL inherits 'zh-CN',
	// while API cleanly reports "auto_dominant".
	status, _, body := env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"tts_volume":        80,
		"custom_vocabulary": []string{"oMLX"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("case 2 PATCH status=%d body=%s", status, body)
	}
	var resp2 httpapi.VoiceSettings
	if err := json.Unmarshal(body, &resp2); err != nil {
		t.Fatal(err)
	}
	if resp2.SummaryOutputLanguage == nil || *resp2.SummaryOutputLanguage != "auto_dominant" {
		t.Fatalf("case 2 API summary_output_language=%v want auto_dominant", resp2.SummaryOutputLanguage)
	}
	dbVal, eff = resolveEffectiveForAlice()
	if dbVal != nil || eff != "zh-CN" {
		t.Fatalf("case 2 (unrelated PATCH): db=%v eff=%q want (nil, zh-CN)", dbVal, eff)
	}

	// Case 3: explicit PATCH {"summary_output_language":"auto_dominant"} stores
	// non-NULL 'auto_dominant' and suppresses legacy generation_language='zh-CN'.
	status, _, body = env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"summary_output_language": "auto_dominant",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("case 3 PATCH status=%d body=%s", status, body)
	}
	dbVal, eff = resolveEffectiveForAlice()
	if dbVal == nil || *dbVal != "auto_dominant" || eff != "" {
		t.Fatalf("case 3 (explicit auto_dominant): db=%v eff=%q want ('auto_dominant', '')", dbVal, eff)
	}

	// Case 4: explicit PATCH {"summary_output_language":"en"} forces 'en' and
	// stays 'en' after a later unrelated PATCH.
	status, _, body = env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"summary_output_language": "en",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("case 4 PATCH status=%d body=%s", status, body)
	}
	dbVal, eff = resolveEffectiveForAlice()
	if dbVal == nil || *dbVal != "en" || eff != "en" {
		t.Fatalf("case 4 (explicit en): db=%v eff=%q want ('en', 'en')", dbVal, eff)
	}
	status, _, body = env.request(alice, http.MethodPatch, settingsPath, map[string]any{
		"tts_volume": 75,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("case 4b unrelated PATCH status=%d body=%s", status, body)
	}
	dbVal, eff = resolveEffectiveForAlice()
	if dbVal == nil || *dbVal != "en" || eff != "en" {
		t.Fatalf("case 4b (preserved explicit en): db=%v eff=%q want ('en', 'en')", dbVal, eff)
	}
}
