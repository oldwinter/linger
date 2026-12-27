package personalpulse

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
	nodeservicesapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

type stubWikiMemoryClient struct {
	dailyEntries []nodeservicesapi.MemoryEntry
	searchHits   map[string][]nodeservicesapi.PersonalWikiSearchHit
	relatedHits  map[string][]nodeservicesapi.PersonalWikiRelatedPage
}

func (s *stubWikiMemoryClient) ListPersonalMemoryEntries(_ context.Context, _, _ string, kind *string, _ *string, _ *int) (memoryclient.MemoryEntryPage, error) {
	if kind != nil && *kind == "daily" {
		return memoryclient.MemoryEntryPage{Items: s.dailyEntries}, nil
	}
	return memoryclient.MemoryEntryPage{}, nil
}

func (s *stubWikiMemoryClient) SearchPersonalWiki(_ context.Context, _, _ string, query string, _ *string, _ *int) (memoryclient.PersonalWikiSearchResponse, error) {
	for needle, hits := range s.searchHits {
		if strings.Contains(strings.ToLower(query), strings.ToLower(needle)) {
			return memoryclient.PersonalWikiSearchResponse{Items: hits}, nil
		}
	}
	return memoryclient.PersonalWikiSearchResponse{}, nil
}

func (s *stubWikiMemoryClient) GetRelatedPersonalWikiPages(_ context.Context, _, _ string, _ *string, pageKey *string, _ []string, _ *int) (memoryclient.PersonalWikiRelatedResponse, error) {
	if pageKey != nil {
		if hits, ok := s.relatedHits[*pageKey]; ok {
			return memoryclient.PersonalWikiRelatedResponse{Items: hits}, nil
		}
	}
	return memoryclient.PersonalWikiRelatedResponse{}, nil
}

var (
	_ MemoryReader      = (*stubWikiMemoryClient)(nil)
	_ WikiSearchReader  = (*stubWikiMemoryClient)(nil)
	_ WikiRelatedReader = (*stubWikiMemoryClient)(nil)
)

type stubProactiveBridge struct {
	book proactive.RuleBook
}

func (b *stubProactiveBridge) Rules(context.Context, proactive.Owner) (proactive.RuleBook, error) {
	return b.book, nil
}

func (b *stubProactiveBridge) AddHumanRule(_ context.Context, _ proactive.Owner, text, _ string) (proactive.Rule, error) {
	r := proactive.Rule{ID: "rule_added", Text: text, Status: proactive.RuleActive, Source: "human", CreatedAt: time.Now().UTC()}
	b.book.Rules = append(b.book.Rules, r)
	return r, nil
}

func (b *stubProactiveBridge) RecordMomentClue(_ context.Context, _ proactive.Owner, clue proactive.Clue, _ string) (proactive.Clue, error) {
	b.book.Clues = append(b.book.Clues, clue)
	return clue, nil
}

func (b *stubProactiveBridge) UpsertHumanRuleReplacing(_ context.Context, _ proactive.Owner, _, text, _ string) (proactive.Rule, error) {
	r := proactive.Rule{ID: "rule_new", Text: text, Status: proactive.RuleActive, Source: "human", CreatedAt: time.Now().UTC()}
	b.book.Rules = append(b.book.Rules, r)
	return r, nil
}

func (b *stubProactiveBridge) DeleteRuleIfExists(context.Context, proactive.Owner, string) error {
	return nil
}

type stubActionHomeMutes struct {
	mutes []ActionHomeMute
}

func (m *stubActionHomeMutes) ListMutesForPulse(string, string) ([]ActionHomeMute, error) {
	return m.mutes, nil
}

type recordingEnqueuer struct {
	requests []SynthesisJobRequest
}

func (r *recordingEnqueuer) EnqueuePersonalPulseSynthesis(_ context.Context, req SynthesisJobRequest) error {
	r.requests = append(r.requests, req)
	return nil
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func openPulseTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "pulse_v2_it_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrations.Up(%s): %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func mustExecPG(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("exec SQL failed: %v\nSQL: %s", err, sql)
	}
}

func seedPulseWikiPagePG(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, ownerActorID, wikiID, docID, verID, pageKey, title, markdown string,
	updatedAt time.Time,
) {
	t.Helper()
	digest := sha256Hex(markdown)
	mustExecPG(t, pool, `INSERT INTO public.documents (
		id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
		creator_actor_id, creator_actor_kind, status, created_at, updated_at
	) VALUES ($1, $2, $3, 'markdown', $4, 'human', $4, 'human', 'active', $5, $5)`,
		docID, tenantID, title, ownerActorID, updatedAt)
	mustExecPG(t, pool, `INSERT INTO public.document_versions (
		id, tenant_id, document_id, version_number, filename, representation_format,
		media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at
	) VALUES ($1, $2, $3, 1, $4, 'markdown', 'text/markdown', $5, $6, $7, 'wiki_page', $8, $9)`,
		verID, tenantID, docID, title+".md", len(markdown), digest, "obj_"+verID, ownerActorID, updatedAt)
	mustExecPG(t, pool, `UPDATE public.documents SET current_version_id = $1 WHERE id = $2 AND tenant_id = $3`,
		verID, docID, tenantID)
	mustExecPG(t, pool, `INSERT INTO public.document_texts (
		document_id, tenant_id, source_kind, source_id, status, search_text, markdown, markdown_sha256, created_at, updated_at
	) VALUES ($1, $2, 'file_version', $3, 'ready', $4, $4, $5, $6, $6)`,
		docID, tenantID, verID, markdown, digest, updatedAt)
	mustExecPG(t, pool, `INSERT INTO public.document_context_bindings (
		id, tenant_id, document_id, binding_kind, wiki_id, status, created_at, updated_at
	) VALUES ($1, $2, $3, 'wiki_page', $4, 'active', $5, $5)`,
		"bind_"+docID, tenantID, docID, wikiID, updatedAt)
	mustExecPG(t, pool, `INSERT INTO public.document_wiki_pages (
		wiki_id, tenant_id, page_key, document_id, created_at
	) VALUES ($1, $2, $3, $4, $5)`,
		wikiID, tenantID, pageKey, docID, updatedAt)
}

func TestV2EngineContextFabricFiveFoundationsAndPrivateMemoIsolationPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	suffix := fmt.Sprintf("pv2_%d", time.Now().UnixNano())

	tenantA := "ten_a_" + suffix
	tenantB := "ten_b_" + suffix
	accAlice := "acc_alice_" + suffix
	accBob := "acc_bob_" + suffix
	accCarol := "acc_carol_" + suffix
	actorAlice := "actor_alice_" + suffix
	actorBob := "actor_bob_" + suffix
	actorCarol := "actor_carol_" + suffix
	roomShared := "room_shared_" + suffix
	wikiAlice := "wiki_alice_" + suffix
	capShared := "cap_shared_" + suffix
	voiceShared := "vs_shared_" + suffix
	meetDoc := "doc_meet_" + suffix
	meetVer := "ver_meet_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, table := range []string{
			"public.personal_pulse_editions",
			"public.personal_pulse_curation",
			"public.personal_pulse_suppressions",
			"public.personal_pulse_state",
			"public.personal_moment_feedback",
			"public.personal_goals",
			"public.personal_ideas",
			"public.meeting_speaker_bindings",
			"public.meeting_memos",
			"public.capture_sessions",
			"public.voice_sessions",
			"public.messages",
			"public.room_members",
			"public.rooms",
			"public.document_context_bindings",
			"public.document_wiki_pages",
			"public.document_texts",
			"public.personal_wikis",
			"memory_index.tracking_items",
			"public.user_memory_revisions",
			"public.pocket_notes",
		} {
			_, _ = pool.Exec(cleanCtx, "DELETE FROM "+table+" WHERE tenant_id IN ($1, $2)", tenantA, tenantB)
		}
		_, _ = pool.Exec(cleanCtx, `UPDATE public.documents SET current_version_id = NULL WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.document_versions WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.documents WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.actors WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.accounts WHERE id IN ($1, $2, $3)`, accAlice, accBob, accCarol)
	})

	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)

	// Seed accounts (Alice has generation_language = 'zh-CN', Bob has 'en').
	mustExecPG(t, pool, `INSERT INTO public.accounts (id, email, password_hash, generation_language) VALUES
		($1, $1 || '@example.com', 'x', 'zh-CN'),
		($2, $2 || '@example.com', 'x', 'en'),
		($3, $3 || '@example.com', 'x', 'en')`,
		accAlice, accBob, accCarol)
	mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id) VALUES
		($1, $4, 'human', 'Alice Lin', $6),
		($2, $4, 'human', 'Bob Chen', $7),
		($3, $5, 'human', 'Carol Wu', $8)`,
		actorAlice, actorBob, actorCarol, tenantA, tenantB, accAlice, accBob, accCarol)

	// Foundation 1: user_memory_revisions (memory.md) for Alice.
	longProfile := "# Profile\n\nAlice leads LingerX backend architecture and prefers concise Chinese updates.\n\n" +
		strings.Repeat("Focus on PostgreSQL durability and low-latency reads. ", 20)
	mustExecPG(t, pool, `INSERT INTO public.user_memory_revisions (
		tenant_id, owner_actor_id, version, sections, markdown, source, created_at
	) VALUES ($1, $2, 1, '{"profile":"Alice leads LingerX"}'::jsonb, $3, 'profile', $4)`,
		tenantA, actorAlice, longProfile, now.Add(-24*time.Hour))

	// Foundation 2 + 3: Personal Wiki with NON-legacy directories (people/, decisions/, daily/) + multi-paragraph digests.
	mustExecPG(t, pool, `INSERT INTO public.personal_wikis (
		id, tenant_id, owner_actor_id, published_generation, current_revision_id, published_at, created_at, updated_at
	) VALUES ($1, $2, $3, 1, 'rev_1', $4, $4, $4)`,
		wikiAlice, tenantA, actorAlice, now.Add(-12*time.Hour))

	seedPulseWikiPagePG(t, pool, tenantA, actorAlice, wikiAlice,
		"doc_people_"+suffix, "ver_people_"+suffix, "people/lin-wei.md", "Lin Wei Design Partner",
		"Line one quick tag for Lin Wei.\n\nParagraph two holds the real relationship detail: Lin Wei owns the Personal Pulse v2 typography and needs the frozen OpenAPI payload before Tuesday.",
		now.Add(-2*time.Hour))
	seedPulseWikiPagePG(t, pool, tenantA, actorAlice, wikiAlice,
		"doc_dec_"+suffix, "ver_dec_"+suffix, "decisions/pulse-v2-async.md", "Pulse v2 Async Architecture",
		"Short header line.\n\nParagraph two confirms moving synthesis to River QueueGeneration with [[people/lin-wei]] aligned on the generating flag.",
		now.Add(-3*time.Hour))
	seedPulseWikiPagePG(t, pool, tenantA, actorAlice, wikiAlice,
		"doc_daily_"+suffix, "ver_daily_"+suffix, "daily/2026-12-26.md", "Daily Memory 2026-12-26",
		"# Daily Memory\n\n## Tomorrow Focus\n- Ship Personal Pulse v2 Wave 1 contract doc\n\n## Unresolved Items\n- Verify Anarlog meeting memo privacy boundary\n\n## Resolved Items\n- Old legacy cron migration completed",
		now.Add(-6*time.Hour))

	// Foundation 4: Real Commitments in memory_index.tracking_items (1 open, 1 done that MUST be evicted).
	tiOpenID := "ti_" + sha256Hex("open_" + suffix)[:32]
	tiDoneID := "ti_" + sha256Hex("done_" + suffix)[:32]
	tiBobID := "ti_" + sha256Hex("bob_" + suffix)[:32]
	mustExecPG(t, pool, `INSERT INTO memory_index.tracking_items (
		id, tenant_id, owner_actor_id, kind, content, due_at, due_text, source_ref, source_date, source_timezone, status, created_at, updated_at
	) VALUES
		($1, $4, $5, 'todo', 'Send frozen Pulse v2 contract to Lin Wei', $7, 'tomorrow 10am', 'room:shared', '2026-12-27', 'UTC', 'open', $8, $8),
		($2, $4, $5, 'todo', 'Old legacy cron migration completed', NULL, 'yesterday', 'room:shared', '2026-12-26', 'UTC', 'done', $8, $8),
		($3, $4, $6, 'todo', 'BOB_ONLY_COMMITMENT_DO_NOT_LEAK', $7, 'Friday', 'room:bob', '2026-12-27', 'UTC', 'open', $8, $8)`,
		tiOpenID, tiDoneID, tiBobID, tenantA, actorAlice, actorBob, now.Add(20*time.Hour), now.Add(-1*time.Hour))

	// Foundation 5: Shared Room with Alice & Bob + Finalized Meeting + STRICTLY OWNER-PRIVATE meeting_memos + speaker_bindings + Bidirectional messages!
	mustExecPG(t, pool, `INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, created_at, updated_at)
		VALUES ($1, $2, 'Release Sync', $3, $4, $4)`,
		roomShared, tenantA, actorAlice, now.Add(-48*time.Hour))
	mustExecPG(t, pool, `INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, 'ep_alice'),
		($1, $2, $4, 'member', $3, 'ep_bob')`,
		roomShared, tenantA, actorAlice, actorBob)

	// Bidirectional messages in shared room (Alice asks, Bob replies with crucial peer context!).
	mustExecPG(t, pool, `INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at) VALUES
		($1, $3, $4, $5, 'Can we confirm the PostgreSQL migration number for Pulse v2?', '[{"type":"text","text":"Can we confirm the PostgreSQL migration number for Pulse v2?"}]'::jsonb, 'conversation', $7),
		($2, $3, $4, $6, 'Yes, keep 01048 against origin/main and self-contained for easy bump.', '[{"type":"text","text":"Yes, keep 01048 against origin/main and self-contained for easy bump."}]'::jsonb, 'conversation', $8)`,
		"msg_a_"+suffix, "msg_b_"+suffix, tenantA, roomShared, actorAlice, actorBob, now.Add(-2*time.Hour), now.Add(-90*time.Minute))

	// Finalized meeting in shared room with BOTH Alice's and Bob's private meeting_memos!
	mustExecPG(t, pool, `INSERT INTO public.documents (
		id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
		creator_actor_id, creator_actor_kind, status, created_at, updated_at
	) VALUES ($1, $2, 'Release Sync Transcript', 'markdown', $3, 'human', $3, 'human', 'active', $4, $4)`,
		meetDoc, tenantA, actorAlice, now.Add(-4*time.Hour))
	meetDigest := sha256Hex("meeting transcript body")
	mustExecPG(t, pool, `INSERT INTO public.document_versions (
		id, tenant_id, document_id, version_number, filename, representation_format,
		media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at
	) VALUES ($1, $2, $3, 1, 'transcript.md', 'markdown', 'text/markdown', 23, $4, $5, 'ordinary_upload', $6, $7)`,
		meetVer, tenantA, meetDoc, meetDigest, "obj_"+meetVer, actorAlice, now.Add(-4*time.Hour))
	mustExecPG(t, pool, `INSERT INTO public.voice_sessions (
		id, tenant_id, room_id, created_by_actor_id, status, provider_room_name, participant_identity, purpose, closed_at, created_at, updated_at
	) VALUES ($1, $2, $3, $4, 'closed', $5, $4, 'chat_dictation', $6, $6, $6)`,
		voiceShared, tenantA, roomShared, actorAlice, "lk_"+suffix, now.Add(-4*time.Hour))
	quickNotesJSON := `{"title":"Q4 Release Sync","summary":"Aligned on Pulse v2 wave schedule.","action_items":["Alice Lin will share the frozen OpenAPI contract","Bob Chen will test mobile preview"]}`
	mustExecPG(t, pool, `INSERT INTO public.capture_sessions (
		id, tenant_id, room_id, created_by_actor_id, status, document_id, document_version_id,
		voice_session_id, requested_transcript_start_offset_ms, quick_notes_state, quick_notes, created_at, updated_at
	) VALUES ($1, $2, $3, $4, 'finalized', $5, $6, $7, 0, 'ready', $8::jsonb, $9, $9)`,
		capShared, tenantA, roomShared, actorAlice, meetDoc, meetVer, voiceShared, quickNotesJSON, now.Add(-3*time.Hour))

	// Strictly owner-private meeting_memos for Alice AND Bob on the EXACT SAME shared capture_session_id!
	mustExecPG(t, pool, `INSERT INTO public.meeting_memos (
		tenant_id, owner_actor_id, capture_session_id, memo_markdown, updated_at
	) VALUES
		($1, $2, $4, 'ALICE_TOP_SECRET_OFFER_NOTES: I will negotiate vendor pricing privately before Friday.', $5),
		($1, $3, $4, 'BOB_PRIVATE_SALARY_NOTES: Do not share with Alice.', $5)`,
		tenantA, actorAlice, actorBob, capShared, now.Add(-2*time.Hour))

	mustExecPG(t, pool, `INSERT INTO public.meeting_speaker_bindings (
		tenant_id, owner_actor_id, capture_session_id, speaker_id, display_name, wiki_contact_id, is_self, updated_at
	) VALUES
		($1, $2, $3, 'spk_0', 'Alice Lin', NULL, true, $4),
		($1, $2, $3, 'spk_1', 'Lin Wei', 'people/lin-wei', false, $4)`,
		tenantA, actorAlice, capShared, now.Add(-2*time.Hour))

	memClient := &stubWikiMemoryClient{
		searchHits: map[string][]nodeservicesapi.PersonalWikiSearchHit{
			"lin wei": {{PageKey: "people/lin-wei.md", Title: "Lin Wei Design Partner"}},
		},
		relatedHits: map[string][]nodeservicesapi.PersonalWikiRelatedPage{
			"decisions/pulse-v2-async.md": {{PageKey: "people/lin-wei.md", Title: "Lin Wei Design Partner"}},
		},
	}

	svc := NewService(pool, nil, memClient, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	svc.nowFn = func() time.Time { return now }

	refDay := time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC)
	aliceFabric, err := svc.loadContextFabric(ctx, tenantA, actorAlice, "", "en-US", refDay, refDay.Add(24*time.Hour), now)
	if err != nil {
		t.Fatalf("loadContextFabric(Alice) failed: %v", err)
	}

	// Verify Foundation 1: user_memory_revisions capped <= 600 runes + accounts.generation_language overrides Accept-Language.
	if aliceFabric.Locale != LocaleZhCN {
		t.Fatalf("expected Alice locale zh-CN from accounts.generation_language, got %s", aliceFabric.Locale)
	}
	if aliceFabric.UserProfileCard == "" || len([]rune(aliceFabric.UserProfileCard)) > maxUserProfileRunes {
		t.Fatalf("expected bounded UserProfileCard <= %d runes, got len=%d", maxUserProfileRunes, len([]rune(aliceFabric.UserProfileCard)))
	}
	// Verify Foundation 2: Compiled Daily Memory parsed.
	if len(aliceFabric.CompiledMemory.TomorrowFocus) == 0 || len(aliceFabric.CompiledMemory.ResolvedItems) == 0 {
		t.Fatalf("expected compiled memory tomorrow_focus & resolved_items populated, got %+v", aliceFabric.CompiledMemory)
	}
	// Verify Foundation 3: Full-Dir Personal Wiki (people/ + decisions/) multi-paragraph digest + RRF + inferred edges.
	var foundPeople, foundDecisionWithEdge bool
	for _, wp := range aliceFabric.WikiPages {
		if wp.PageKey == "people/lin-wei.md" && strings.Contains(wp.Digest, "Paragraph two holds the real relationship detail") {
			foundPeople = true
		}
		if wp.PageKey == "decisions/pulse-v2-async.md" && len(wp.InferredRefs) > 0 {
			foundDecisionWithEdge = true
		}
	}
	if !foundPeople {
		t.Fatalf("expected full-dir Personal Wiki people/lin-wei.md with multi-paragraph digest (not line-1 truncation), got %+v", aliceFabric.WikiPages)
	}
	if !foundDecisionWithEdge {
		t.Fatalf("expected inferred wiki graph edge on decisions/pulse-v2-async.md, got %+v", aliceFabric.WikiPages)
	}
	if len(aliceFabric.WikiRRFHits) == 0 {
		t.Fatalf("expected SearchPersonalWiki RRF hits populated on ContextFabric")
	}
	// Verify Foundation 4: Real tracking_items (Alice's only, NEVER Bob's).
	if len(aliceFabric.TrackingItems) != 2 {
		t.Fatalf("expected 2 tracking_items for Alice (1 open + 1 done), got %d", len(aliceFabric.TrackingItems))
	}
	for _, ti := range aliceFabric.TrackingItems {
		if strings.Contains(ti.Content, "BOB_ONLY") {
			t.Fatalf("cross-owner tracking_item leaked into Alice's fabric!")
		}
	}
	// Verify Foundation 5A & 5B: Alice's private memo + is_self speaker binding + bidirectional room messages (Bob's reply included!).
	if len(aliceFabric.Meetings) != 1 {
		t.Fatalf("expected 1 meeting for Alice, got %d", len(aliceFabric.Meetings))
	}
	if !strings.Contains(aliceFabric.Meetings[0].PrivateMemo, "ALICE_TOP_SECRET_OFFER_NOTES") {
		t.Fatalf("expected Alice's private meeting_memo wired, got %q", aliceFabric.Meetings[0].PrivateMemo)
	}
	if strings.Contains(aliceFabric.Meetings[0].PrivateMemo, "BOB_PRIVATE_SALARY_NOTES") {
		t.Fatalf("CRITICAL PRIVACY LEAK: Bob's private memo leaked into Alice!")
	}
	if aliceFabric.Meetings[0].SelfSpeakerName != "Alice Lin" || len(aliceFabric.Meetings[0].SelfCommitments) == 0 {
		t.Fatalf("expected is_self speaker binding and self commitments extracted, got %+v", aliceFabric.Meetings[0])
	}
	var sawPeerReply bool
	for _, conv := range aliceFabric.Conversations {
		if strings.Contains(conv.Digest, "keep 01048 against origin/main") {
			sawPeerReply = true
		}
	}
	if !sawPeerReply {
		t.Fatalf("expected bidirectional room conversation to include peer reply, got %+v", aliceFabric.Conversations)
	}

	// Verify Personal Wiki is wired into Moments (not just Ideas!) AND resolved item is evicted!
	aliceEdition, err := svc.GetMomentsEdition(ctx, tenantA, actorAlice, MomentsEditionInput{})
	if err != nil {
		t.Fatalf("GetMomentsEdition(Alice) failed: %v", err)
	}
	allAliceMoments := append(append([]MomentItem{}, aliceEdition.Moments...), aliceEdition.OverflowMoments...)
	var sawWikiInMoments, sawDoneInMoments bool
	for _, m := range allAliceMoments {
		if strings.HasPrefix(m.Key, "wiki:") {
			sawWikiInMoments = true
		}
		if strings.Contains(m.Title, "Old legacy cron migration") || strings.Contains(m.Summary, "Old legacy cron migration") {
			sawDoneInMoments = true
		}
		if strings.Contains(m.Title, "BOB_PRIVATE") || strings.Contains(m.Summary, "BOB_PRIVATE") {
			t.Fatalf("CRITICAL PRIVACY LEAK: Bob's private memo surfaced in Alice's Moments!")
		}
	}
	if !sawWikiInMoments {
		t.Fatalf("expected Personal Wiki wired into Moments stream, got moments=%+v", allAliceMoments)
	}
	if sawDoneInMoments {
		t.Fatalf("expected completed/resolved tracking item to be evicted from Moments!")
	}

	// CRITICAL TENANT & OWNER ISOLATION PROOF:
	// Bob (in the SAME shared Room & meeting!) MUST NEVER see Alice's private meeting_memos!
	bobFabric, err := svc.loadContextFabric(ctx, tenantA, actorBob, "", "", refDay, refDay.Add(24*time.Hour), now)
	if err != nil {
		t.Fatalf("loadContextFabric(Bob) failed: %v", err)
	}
	for _, m := range bobFabric.Meetings {
		if strings.Contains(m.PrivateMemo, "ALICE_TOP_SECRET_OFFER_NOTES") {
			t.Fatalf("CRITICAL PRIVACY LEAK: Alice's private meeting_memo leaked into Bob's ContextFabric!")
		}
		if !strings.Contains(m.PrivateMemo, "BOB_PRIVATE_SALARY_NOTES") {
			t.Fatalf("expected Bob to see only his own private memo, got %q", m.PrivateMemo)
		}
	}
	bobEdition, err := svc.GetMomentsEdition(ctx, tenantA, actorBob, MomentsEditionInput{})
	if err != nil {
		t.Fatalf("GetMomentsEdition(Bob) failed: %v", err)
	}
	bobBytes, _ := json.Marshal(bobEdition)
	if strings.Contains(string(bobBytes), "ALICE_TOP_SECRET_OFFER_NOTES") {
		t.Fatalf("CRITICAL PRIVACY LEAK: Alice's private memo leaked into Bob's Moments JSON!")
	}
	// Cross-tenant Carol sees neither Alice nor Bob.
	carolFabric, err := svc.loadContextFabric(ctx, tenantB, actorCarol, "", "", refDay, refDay.Add(24*time.Hour), now)
	if err != nil {
		t.Fatalf("loadContextFabric(Carol) failed: %v", err)
	}
	if len(carolFabric.Meetings) != 0 || len(carolFabric.WikiPages) != 0 || len(carolFabric.TrackingItems) != 0 {
		t.Fatalf("cross-tenant leak into Carol's fabric: meetings=%d wiki=%d tracking=%d",
			len(carolFabric.Meetings), len(carolFabric.WikiPages), len(carolFabric.TrackingItems))
	}
}

func TestV2EngineDismissNoResurrectionCooldownExposureFatigueAndCurationPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	suffix := fmt.Sprintf("pv2_fb_%d", time.Now().UnixNano())

	tenantID := "ten_fb_" + suffix
	accID := "acc_fb_" + suffix
	actorID := "actor_fb_" + suffix
	roomID := "room_fb_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, table := range []string{
			"public.personal_pulse_editions",
			"public.personal_pulse_curation",
			"public.personal_pulse_suppressions",
			"public.personal_pulse_state",
			"public.personal_moment_feedback",
			"public.personal_goals",
			"public.personal_ideas",
			"public.messages",
			"public.room_members",
			"public.rooms",
			"public.pocket_notes",
			"memory_index.tracking_items",
		} {
			_, _ = pool.Exec(cleanCtx, "DELETE FROM "+table+" WHERE tenant_id = $1", tenantID)
		}
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.actors WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.accounts WHERE id = $1`, accID)
	})

	now := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	mustExecPG(t, pool, `INSERT INTO public.accounts (id, email, password_hash, generation_language) VALUES ($1, $1 || '@example.com', 'x', 'en')`, accID)
	mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Owner', $3)`, actorID, tenantID, accID)
	mustExecPG(t, pool, `INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, created_at, updated_at) VALUES ($1, $2, 'Main', $3, $4, $4)`, roomID, tenantID, actorID, now.Add(-24*time.Hour))
	mustExecPG(t, pool, `INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'owner', $3, 'ep_1')`, roomID, tenantID, actorID)

	// Seed a Pocket Note about "Quarterly Tax Filing Audit" -> distill -> dismiss -> add new Tracking Item on SAME topic (different source_key!) -> verify NO RESURRECTION!
	mustExecPG(t, pool, `INSERT INTO public.pocket_notes (tenant_id, owner_actor_id, note_date, body, updated_at)
		VALUES ($1, $2, '2026-12-27', 'Prepare quarterly tax filing audit receipts and submit accountant packet this week.', $3)`,
		tenantID, actorID, now.Add(-2*time.Hour))

	proBridge := &stubProactiveBridge{
		book: proactive.RuleBook{
			Rules: []proactive.Rule{
				{ID: "rule_1", Status: proactive.RuleActive, Text: "release blocker -> tell now"},
			},
			Clues: []proactive.Clue{
				{Matter: "noisy standup", Kind: "meeting", Leaning: "stay_silent"},
			},
		},
	}
	ahMutes := &stubActionHomeMutes{
		mutes: []ActionHomeMute{
			{RuleKey: "muted_bot", Category: "automation", Label: "cron digest bot"},
		},
	}

	svc := NewService(pool, proBridge, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	svc.SetActionHomeMuteReader(ahMutes)
	svc.nowFn = func() time.Time { return now }

	// 1. Initial distillation creates an Idea about quarterly tax filing audit.
	distill1, err := svc.DistillIdeas(ctx, tenantID, actorID, DistillIdeasInput{ForceRefresh: true})
	if err != nil {
		t.Fatalf("DistillIdeas(1) failed: %v", err)
	}
	var taxIdea *Idea
	for i := range distill1.Items {
		if strings.Contains(strings.ToLower(distill1.Items[i].Title+distill1.Items[i].Summary), "quarterly tax filing audit") {
			taxIdea = &distill1.Items[i]
			break
		}
	}
	if taxIdea == nil {
		t.Fatalf("expected distilled Idea for quarterly tax filing audit, got %+v", distill1.Items)
	}

	// 2. Dismiss the Idea -> verify 30-day suppression row persisted!
	dismissedStatus := "dismissed"
	if _, err := svc.UpdateIdea(ctx, tenantID, actorID, taxIdea.ID, UpdateIdeaInput{Status: &dismissedStatus}); err != nil {
		t.Fatalf("UpdateIdea(dismiss) failed: %v", err)
	}
	var supCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND reason = 'dismissed' AND suppressed_until > $3`,
		tenantID, actorID, now.AddDate(0, 0, 25)).Scan(&supCount); err != nil {
		t.Fatalf("query suppressions failed: %v", err)
	}
	if supCount < 1 {
		t.Fatalf("expected 30-day dismissed suppression persisted in personal_pulse_suppressions, got count=%d", supCount)
	}

	// 3. Introduce a BRAND-NEW source (different source_key: tracking_item!) on the EXACT SAME topic and re-distill -> MUST NOT RESURRECT!
	tiTaxID := "ti_" + sha256Hex("tax_" + suffix)[:32]
	mustExecPG(t, pool, `INSERT INTO memory_index.tracking_items (
		id, tenant_id, owner_actor_id, kind, content, due_text, source_ref, source_date, source_timezone, status, created_at, updated_at
	) VALUES ($1, $2, $3, 'todo', 'Prepare quarterly tax filing audit receipts and submit accountant packet', 'Friday', 'mail:accountant', '2026-12-27', 'UTC', 'open', $4, $4)`,
		tiTaxID, tenantID, actorID, now.Add(-30*time.Minute))

	distill2, err := svc.DistillIdeas(ctx, tenantID, actorID, DistillIdeasInput{ForceRefresh: true})
	if err != nil {
		t.Fatalf("DistillIdeas(2) failed: %v", err)
	}
	for _, it := range distill2.Items {
		if it.Status == "fresh" && strings.Contains(strings.ToLower(it.Title+it.Summary), "quarterly tax filing audit") {
			t.Fatalf("DISMISS RESURRECTION BUG: dismissed topic re-emerged under new source_key=%q (id=%s)!", it.SourceKey, it.ID)
		}
	}

	// 4. Test Curation CRUD + Prompt Injection + 2-Edition Exposure Fatigue (7-day quiet suppression)!
	tiFatigueID := "ti_" + sha256Hex("fatigue_" + suffix)[:32]
	tiMutedBotID := "ti_" + sha256Hex("mutedbot_" + suffix)[:32]
	mustExecPG(t, pool, `INSERT INTO memory_index.tracking_items (
		id, tenant_id, owner_actor_id, kind, content, due_text, source_ref, source_date, source_timezone, status, created_at, updated_at
	) VALUES
		($1, $3, $4, 'todo', 'Review Q4 Kubernetes cluster autoscaling thresholds', 'next week', 'room:infra', '2026-12-27', 'UTC', 'open', $5, $5),
		($2, $3, $4, 'todo', 'Check cron digest bot morning report', 'today', 'room:infra', '2026-12-27', 'UTC', 'open', $5, $5)`,
		tiFatigueID, tiMutedBotID, tenantID, actorID, now.Add(-20*time.Minute))

	focus := "Prioritize release blocker readiness"
	muted := []string{"social media newsletter"}
	morningHour := 8
	tz := "Asia/Shanghai"
	cur, err := svc.UpdateCuration(ctx, tenantID, actorID, UpdateCurationInput{
		FocusPrompt:      &focus,
		MutedTopics:      &muted,
		LocalMorningHour: &morningHour,
		Timezone:         &tz,
	})
	if err != nil {
		t.Fatalf("UpdateCuration failed: %v", err)
	}
	if cur.FocusPrompt != focus || len(cur.MutedTopics) != 1 || cur.LocalMorningHour != 8 || cur.Timezone != "Asia/Shanghai" {
		t.Fatalf("unexpected curation roundtrip: %+v", cur)
	}

	// Run 2 consecutive synthesis editions with zero interaction on the Kubernetes topic!
	if _, err := svc.SynthesizeAndPersistEdition(ctx, SynthesisJobRequest{TenantID: tenantID, OwnerActorID: actorID, EditionDay: "2026-12-27", Locale: "en"}); err != nil {
		t.Fatalf("SynthesizeAndPersistEdition(1) failed: %v", err)
	}
	if _, err := svc.SynthesizeAndPersistEdition(ctx, SynthesisJobRequest{TenantID: tenantID, OwnerActorID: actorID, EditionDay: "2026-12-27", Locale: "en"}); err != nil {
		t.Fatalf("SynthesizeAndPersistEdition(2) failed: %v", err)
	}

	var fatiguedTopicKey string
	var exposureCount int
	var suppressedUntil time.Time
	err = pool.QueryRow(ctx, `SELECT topic_key, exposure_count, suppressed_until
		FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND reason = 'exposure_fatigue' AND exposure_count >= 2
		ORDER BY updated_at DESC LIMIT 1`,
		tenantID, actorID).Scan(&fatiguedTopicKey, &exposureCount, &suppressedUntil)
	if err != nil {
		t.Fatalf("expected exposure_fatigue row with exposure_count >= 2 after 2 editions, err=%v", err)
	}
	if !suppressedUntil.After(now.AddDate(0, 0, 5)) {
		t.Fatalf("expected ~7-day quiet suppression after 2 ignored editions, got suppressed_until=%v", suppressedUntil)
	}

	// 3rd edition should suppress the fatigued topic AND actionhome-muted "cron digest bot"!
	if _, err := svc.SynthesizeAndPersistEdition(ctx, SynthesisJobRequest{TenantID: tenantID, OwnerActorID: actorID, EditionDay: "2026-12-27", Locale: "en"}); err != nil {
		t.Fatalf("SynthesizeAndPersistEdition(3) failed: %v", err)
	}
	ed3, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en"})
	if err != nil {
		t.Fatalf("GetMomentsEdition(3) failed: %v", err)
	}
	for _, m := range ed3.Moments {
		if m.TopicSignature == fatiguedTopicKey {
			t.Fatalf("expected fatigued topic %q to be quietly suppressed in 3rd edition!", fatiguedTopicKey)
		}
		if strings.Contains(strings.ToLower(m.Title+m.Summary), "cron digest bot") {
			t.Fatalf("expected ActionHome-muted 'cron digest bot' to stay silent in Pulse!")
		}
	}

	// Positive engagement (tell_sooner) clears exposure fatigue suppression; stay_silent writes 30-day mute!
	if _, err := svc.RecordMomentFeedback(ctx, tenantID, actorID, RecordMomentFeedbackInput{
		MomentKey:      "moment:k8s",
		Action:         "tell_sooner",
		SubjectTitle:   "Kubernetes autoscaling",
		TopicSignature: fatiguedTopicKey,
	}); err != nil {
		t.Fatalf("RecordMomentFeedback(tell_sooner) failed: %v", err)
	}
	var remaining int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND topic_key = $3`,
		tenantID, actorID, fatiguedTopicKey).Scan(&remaining)
	if remaining != 0 {
		t.Fatalf("expected positive feedback to clear exposure fatigue row, remaining=%d", remaining)
	}
	if _, err := svc.RecordMomentFeedback(ctx, tenantID, actorID, RecordMomentFeedbackInput{
		MomentKey:      "moment:noisy",
		Action:         "stay_silent",
		SubjectTitle:   "Noisy alerts",
		TopicSignature: "topic:noisy_alert",
	}); err != nil {
		t.Fatalf("RecordMomentFeedback(stay_silent) failed: %v", err)
	}
	var mutedUntil time.Time
	if err := pool.QueryRow(ctx, `SELECT suppressed_until FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND topic_key = 'topic:noisy_alert' AND reason = 'muted'`,
		tenantID, actorID).Scan(&mutedUntil); err != nil {
		t.Fatalf("expected stay_silent to write muted suppression row, err=%v", err)
	}
	if !mutedUntil.After(now.AddDate(0, 0, 25)) {
		t.Fatalf("expected 30-day stay_silent cooldown, got %v", mutedUntil)
	}
}

func TestV2EngineAsyncSynthesisCacheFirstScheduleDreamCurationAndCompatPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	suffix := fmt.Sprintf("pv2_async_%d", time.Now().UnixNano())

	tenantID := "ten_as_" + suffix
	accID := "acc_as_" + suffix
	actorID := "actor_as_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.river_job WHERE kind = 'maintenance.personal_pulse_synthesize' AND args ->> 'tenant_id' = $1`, tenantID)
		for _, table := range []string{
			"public.personal_pulse_editions",
			"public.personal_pulse_curation",
			"public.personal_pulse_suppressions",
			"public.personal_pulse_state",
			"public.personal_goals",
			"public.personal_ideas",
			"memory_index.tracking_items",
		} {
			_, _ = pool.Exec(cleanCtx, "DELETE FROM "+table+" WHERE tenant_id = $1", tenantID)
		}
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.actors WHERE tenant_id = $1`, tenantID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM public.accounts WHERE id = $1`, accID)
	})

	now := time.Date(2026, 12, 27, 8, 15, 0, 0, time.UTC)
	mustExecPG(t, pool, `INSERT INTO public.accounts (id, email, password_hash, generation_language) VALUES ($1, $1 || '@example.com', 'x', 'en')`, accID)
	mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Async Owner', $3)`, actorID, tenantID, accID)

	tiID := "ti_" + sha256Hex("async_ti_" + suffix)[:32]
	mustExecPG(t, pool, `INSERT INTO memory_index.tracking_items (
		id, tenant_id, owner_actor_id, kind, content, due_text, source_ref, source_date, source_timezone, status, created_at, updated_at
	) VALUES ($1, $2, $3, 'todo', 'Finalize Wave 1 Personal Pulse verification matrix', 'today', 'room:dev', '2026-12-27', 'UTC', 'open', $4, $4)`,
		tiID, tenantID, actorID, now.Add(-1*time.Hour))

	proBridge := &stubProactiveBridge{
		book: proactive.RuleBook{
			Rules: []proactive.Rule{
				{ID: "r_active", Status: proactive.RuleActive, Text: "Release tasks -> tell now", Source: "human", CreatedAt: now},
				{ID: "r_shadow", Status: proactive.RuleShadow, Text: "Draft alerts -> shadow", Source: "dreaming", CreatedAt: now},
			},
			Clues: []proactive.Clue{
				{Matter: "CI speed", Kind: "automation", Leaning: "remind_directly"},
			},
		},
	}

	synth := &captureSynthesizer{}
	enq := &recordingEnqueuer{}
	svc := NewService(pool, proBridge, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	svc.SetSynthesizer(synth)
	svc.SetSynthesisEnqueuer(enq)
	svc.nowFn = func() time.Time { return now }

	// 1. Backwards Compatibility: Create a contract_locked Goal and verify strict lock & revision checks still hold!
	locked := true
	goal, err := svc.CreateGoal(ctx, tenantID, actorID, CreateGoalInput{
		Title:          "Ship Personal Pulse v2",
		Outcome:        "All Wave 1 gates green",
		ContractLocked: locked,
		Checkpoints:    []GoalCheckpointInput{{Title: "Pass PG integration suite"}},
		Boundaries:     GoalBoundaries{WritePolicy: "no_web_edits"},
	})
	if err != nil {
		t.Fatalf("CreateGoal failed: %v", err)
	}
	if !goal.ContractLocked || goal.ContractRevision != 1 {
		t.Fatalf("expected contract_locked=true rev=1, got %+v", goal)
	}
	_, lockErr := svc.UpdateGoal(ctx, tenantID, actorID, goal.ID, UpdateGoalInput{
		Checkpoints: &[]GoalCheckpointInput{{Title: "Weaken bar"}},
	})
	if lockErr == nil || !strings.Contains(lockErr.Error(), ErrContractLocked.Error()) {
		t.Fatalf("expected ErrContractLocked on locked checkpoint mutation, got %v", lockErr)
	}
	staleRev := 99
	_, revErr := svc.UpdateGoal(ctx, tenantID, actorID, goal.ID, UpdateGoalInput{
		ExpectedContractRevision: &staleRev,
	})
	if revErr == nil || !strings.Contains(revErr.Error(), ErrContractRevisionConflict.Error()) {
		t.Fatalf("expected ErrContractRevisionConflict on stale revision, got %v", revErr)
	}

	// 2. Run SynthesizeAndPersistEdition with an LLM response grounded on the real tracking item!
	evID := "tracking:" + tiID
	llmPayload, _ := json.Marshal(llmFullEditionPayload{
		Headline:         "One clear priority before lunch: finish Wave 1 verification",
		SummaryNarration: "Good morning. Your main focus today is finishing the Wave 1 Personal Pulse verification matrix.",
		Highlights:       []string{"Complete Wave 1 PostgreSQL verification matrix"},
		Cards: []llmSynthesizedCard{
			{
				CardKey:     "tracking:" + tiID,
				Title:       "Finish Wave 1 Personal Pulse verification",
				Summary:     "Run the full PostgreSQL 17 integration suite so the frozen contract is ready for Wave 2.",
				ActionLabel: "Let assistant run checks",
				ActionKind:  "delegate_agent",
				RunPrompt:   "Run the Wave 1 Personal Pulse verification matrix",
				EvidenceIDs: []string{evID},
			},
			{
				CardKey:     "hallucinated_card",
				Title:       "Fabricated event",
				Summary:     "Does not exist",
				ActionLabel: "Open",
				ActionKind:  "open",
				EvidenceIDs: []string{"fake:nonexistent"},
			},
		},
		IdeaSuggestions:     []llmSynthesizedIdea{},
		GoalRecommendations: []llmSynthesizedGoal{},
		ActiveGoalNudges: []llmActiveGoalNudge{
			{GoalID: goal.ID, NextStepNudge: "Start by running the PostgreSQL 17 race tests for personalpulse."},
		},
	})
	synth.rawJSON = string(llmPayload)

	summary, err := svc.SynthesizeAndPersistEdition(ctx, SynthesisJobRequest{
		TenantID:     tenantID,
		OwnerActorID: actorID,
		EditionDay:   "2026-12-27",
		Locale:       "en",
		Reason:       "morning_schedule",
	})
	if err != nil {
		t.Fatalf("SynthesizeAndPersistEdition failed: %v", err)
	}
	if summary.GenerationSource != GenerationSourceLLM || summary.DroppedUngrounded < 1 {
		t.Fatalf("expected llm source and >=1 dropped hallucinated card, got %+v", summary)
	}

	// 3. Cache-first GetMomentsEdition hits personal_pulse_editions with ZERO synthesizer calls!
	callsBefore := synth.calls
	cachedEd, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en"})
	if err != nil {
		t.Fatalf("GetMomentsEdition(cache-first) failed: %v", err)
	}
	if synth.calls != callsBefore {
		t.Fatalf("expected cache-first read to make 0 synthesizer calls, made %d", synth.calls-callsBefore)
	}
	if cachedEd.GenerationSource != GenerationSourceLLM || cachedEd.Generating {
		t.Fatalf("expected generation_source=llm generating=false, got source=%s generating=%v", cachedEd.GenerationSource, cachedEd.Generating)
	}
	if cachedEd.Headline != "One clear priority before lunch: finish Wave 1 verification" {
		t.Fatalf("expected cached LLM headline, got %q", cachedEd.Headline)
	}

	// 4. ListGoals overlays cached ActiveGoalNudge!
	goalList, err := svc.ListGoals(ctx, tenantID, actorID, ListGoalsInput{Locale: "en"})
	if err != nil {
		t.Fatalf("ListGoals failed: %v", err)
	}
	if len(goalList.Items) != 1 || !strings.Contains(goalList.Items[0].NextStepNudge, "PostgreSQL 17 race tests") {
		t.Fatalf("expected cached LLM next_step_nudge overlaid on active goal, got %+v", goalList.Items)
	}

	// 5. Refresh=true sets generating=true and enqueues HighPriority async synthesis job!
	refreshedEd, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en", Refresh: true})
	if err != nil {
		t.Fatalf("GetMomentsEdition(refresh=true) failed: %v", err)
	}
	if !refreshedEd.Generating {
		t.Fatalf("expected generating=true after refresh=true async enqueue")
	}
	if len(enq.requests) != 1 || !enq.requests[0].HighPriority || !enq.requests[0].Force {
		t.Fatalf("expected 1 high-priority force synthesis request enqueued, got %+v", enq.requests)
	}

	// 6. Lightweight DreamCurationStatus endpoint does NOT invoke synthesizer and returns accurate status!
	callsBeforeDream := synth.calls
	dreamStatus, err := svc.GetDreamCurationStatus(ctx, tenantID, actorID)
	if err != nil {
		t.Fatalf("GetDreamCurationStatus failed: %v", err)
	}
	if synth.calls != callsBeforeDream {
		t.Fatalf("GetDreamCurationStatus must never invoke synthesizer!")
	}
	if dreamStatus.ActiveProactiveRules != 1 || dreamStatus.ShadowProactiveRules != 1 || dreamStatus.CluesCount != 1 || !dreamStatus.Generating || dreamStatus.LastSynthesizedAt == nil {
		t.Fatalf("unexpected DreamCurationStatus: %+v", dreamStatus)
	}

	// 7. EnqueueDueSynthesisJobs respects 6-hour incremental cooldown & local morning window!
	// Advance clock 2 hours (< 6h cooldown) and clear synthesis_requested_at -> should NOT enqueue for our owner.
	mustExecPG(t, pool, `UPDATE public.personal_pulse_state SET synthesis_requested_at = NULL WHERE tenant_id = $1 AND owner_actor_id = $2`, tenantID, actorID)
	enq.requests = nil
	svc.nowFn = func() time.Time { return now.Add(2 * time.Hour) }
	if _, err := svc.EnqueueDueSynthesisJobs(ctx); err != nil {
		t.Fatalf("EnqueueDueSynthesisJobs(2h) failed: %v", err)
	}
	for _, r := range enq.requests {
		if r.TenantID == tenantID && r.OwnerActorID == actorID {
			t.Fatalf("unexpected enqueue before 6h incremental cooldown: %+v", r)
		}
	}

	// Advance clock 7 hours (>= 6h cooldown) AND add a fresh tracking item -> MUST enqueue incremental_signal!
	svc.nowFn = func() time.Time { return now.Add(7 * time.Hour) }
	tiNewID := "ti_" + sha256Hex("inc_ti_" + suffix)[:32]
	mustExecPG(t, pool, `INSERT INTO memory_index.tracking_items (
		id, tenant_id, owner_actor_id, kind, content, source_ref, source_date, source_timezone, status, created_at, updated_at
	) VALUES ($1, $2, $3, 'todo', 'New urgent signal after 7h', 'room:dev', '2026-12-27', 'UTC', 'open', $4, $4)`,
		tiNewID, tenantID, actorID, now.Add(6*time.Hour+30*time.Minute))
	if _, err := svc.EnqueueDueSynthesisJobs(ctx); err != nil {
		t.Fatalf("EnqueueDueSynthesisJobs(7h) failed: %v", err)
	}
	var enqueuedIncremental bool
	for _, r := range enq.requests {
		if r.TenantID == tenantID && r.OwnerActorID == actorID && r.Reason == "incremental_signal" {
			enqueuedIncremental = true
		}
	}
	if !enqueuedIncremental {
		t.Fatalf("expected incremental_signal synthesis job after 7h with new signal, got %+v", enq.requests)
	}

	// 8. Real RiverSynthesisEnqueuer inserts maintenance.personal_pulse_synthesize into river_job!
	riverEnq := NewRiverSynthesisEnqueuer(pool)
	if err := riverEnq.EnqueuePersonalPulseSynthesis(ctx, SynthesisJobRequest{
		TenantID:     tenantID,
		OwnerActorID: actorID,
		EditionDay:   "2026-12-27",
		Locale:       "en",
		Force:        true,
		HighPriority: true,
		Reason:       "manual_refresh",
	}); err != nil {
		t.Fatalf("RiverSynthesisEnqueuer failed: %v", err)
	}
	var jobQueue string
	var jobPriority int
	if err := pool.QueryRow(ctx, `SELECT queue, priority FROM public.river_job
		WHERE kind = 'maintenance.personal_pulse_synthesize' AND args ->> 'tenant_id' = $1
		ORDER BY id DESC LIMIT 1`, tenantID).Scan(&jobQueue, &jobPriority); err != nil {
		t.Fatalf("expected river_job row for maintenance.personal_pulse_synthesize, err=%v", err)
	}
	if jobPriority != 1 {
		t.Fatalf("expected high-priority manual refresh job priority=1, got queue=%s priority=%d", jobQueue, jobPriority)
	}
}

type failingEnqueuer struct {
	err error
}

func (f *failingEnqueuer) EnqueuePersonalPulseSynthesis(context.Context, SynthesisJobRequest) error {
	return f.err
}

func TestV2EngineRound2ClosureMatrixPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	suffix := fmt.Sprintf("pv2_r2_%d", time.Now().UnixNano())

	tenantID := "ten_r2_" + suffix
	accID := "acc_r2_" + suffix
	actorID := "actor_r2_" + suffix

	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	mustExecPG(t, pool, `INSERT INTO public.accounts (id, email, password_hash, generation_language) VALUES ($1, $1 || '@example.com', 'x', 'en')`, accID)
	mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'R2 Owner', $3)`, actorID, tenantID, accID)

	// Seed 4 open tracking items + 4 distinct pocket notes (8 distinct topics -> 5 curated + 3 overflow)!
	trackingTitles := []string{
		"Vendor Invoice Review",
		"Finalize Q4 Infrastructure Capacity Plan",
		"Prepare Customer Onboarding Walkthrough",
		"Audit Postgres Connection Pool Sizing",
	}
	firstTIID := ""
	for i, title := range trackingTitles {
		tiID := "ti_" + sha256Hex(fmt.Sprintf("r2_ti_%d_%s", i, suffix))[:32]
		if i == 0 {
			firstTIID = tiID
		}
		mustExecPG(t, pool, `INSERT INTO memory_index.tracking_items (
			id, tenant_id, owner_actor_id, kind, content, due_text, source_ref, source_date, source_timezone, status, created_at, updated_at
		) VALUES ($1, $2, $3, 'todo', $4, 'today', 'room:r2', '2026-12-27', 'UTC', 'open', $5, $5)`,
			tiID, tenantID, actorID, title, now.Add(-time.Duration(i+1)*time.Minute))
	}
	workTitles := []string{
		"Review Security Advisory Patch Notes",
		"Update Mobile Push Certificate Renewal",
		"Coordinate Partner API Changelog Draft",
		"Verify Backup Restore Drill Metrics",
	}
	for i, title := range workTitles {
		wiID := fmt.Sprintf("wi_r2_%d_%s", i, suffix)
		mustExecPG(t, pool, `INSERT INTO public.work_items (
			id, tenant_id, number, kind, title, description, priority, state, created_by_actor_id, updated_by_actor_id, created_at, updated_at
		) VALUES ($1, $2, $3, 'task', $4, $5, 'high', 'open', $6, $6, $7, $7)`,
			wiID, tenantID, int64(100+i), title, "Detailed follow-up notes for "+title, actorID, now.Add(-time.Duration(i+10)*time.Minute))
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	// --- [P2-4] Cold cache + refresh=true with async queue wired MUST return immediate fallback with generating=true and 0 sync LLM calls ---
	enq := &recordingEnqueuer{}
	synth := &captureSynthesizer{}
	svc := NewService(pool, nil, nil, nil, logger)
	svc.SetSynthesizer(synth)
	svc.SetSynthesisEnqueuer(enq)
	svc.nowFn = func() time.Time { return now }

	coldRefreshEd, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en", Refresh: true})
	if err != nil {
		t.Fatalf("P2-4 cold refresh GetMomentsEdition failed: %v", err)
	}
	if synth.calls != 0 {
		t.Fatalf("P2-4 violation: cold cache refresh=true invoked synchronous synthesizer (%d calls)", synth.calls)
	}
	if !coldRefreshEd.Generating || coldRefreshEd.GenerationSource != GenerationSourceFallback {
		t.Fatalf("P2-4 violation: expected generating=true source=fallback, got generating=%v source=%s", coldRefreshEd.Generating, coldRefreshEd.GenerationSource)
	}
	if len(enq.requests) != 1 || !enq.requests[0].HighPriority || !enq.requests[0].Force {
		t.Fatalf("P2-4 violation: expected 1 high-priority enqueue on cold refresh, got %+v", enq.requests)
	}

	// --- [P1-5] Overflow moments persist cleanly across subsequent cache-first GetMomentsEdition hits ---
	if len(coldRefreshEd.Moments) != 5 || len(coldRefreshEd.OverflowMoments) != 3 {
		t.Fatalf("P1-5 setup: expected 5 curated + 3 overflow moments, got curated=%d overflow=%d",
			len(coldRefreshEd.Moments), len(coldRefreshEd.OverflowMoments))
	}
	cachedHitEd, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en", Refresh: false})
	if err != nil {
		t.Fatalf("P1-5 cached GetMomentsEdition failed: %v", err)
	}
	if len(cachedHitEd.Moments) != 5 || len(cachedHitEd.OverflowMoments) != 3 {
		t.Fatalf("P1-5 violation: overflow_moments lost across cache hit! got curated=%d overflow=%d",
			len(cachedHitEd.Moments), len(cachedHitEd.OverflowMoments))
	}
	// Also verify zero topic duplication across Moments + OverflowMoments on cache hit!
	seenTopics := make(map[string]bool)
	for _, card := range append(append([]MomentItem{}, cachedHitEd.Moments...), cachedHitEd.OverflowMoments...) {
		if seenTopics[card.TopicSignature] {
			t.Fatalf("P2-2 violation: duplicate topic %q across cached moments+overflow", card.TopicSignature)
		}
		seenTopics[card.TopicSignature] = true
	}

	// --- [P1-3] River deduplicates morning_schedule, incremental_signal, cold_start_upgrade, manual_refresh into 1 unique job ---
	riverEnq := NewRiverSynthesisEnqueuer(pool)
	for _, trigger := range []struct {
		reason string
		force  bool
		high   bool
	}{
		{"morning_schedule", false, false},
		{"incremental_signal", false, false},
		{"cold_start_upgrade", false, false},
		{"manual_refresh", true, true},
	} {
		if err := riverEnq.EnqueuePersonalPulseSynthesis(ctx, SynthesisJobRequest{
			TenantID:     tenantID,
			OwnerActorID: actorID,
			EditionDay:   "2026-12-27",
			Locale:       "en",
			Force:        trigger.force,
			HighPriority: trigger.high,
			Reason:       trigger.reason,
		}); err != nil {
			t.Fatalf("P1-3 River enqueue (%s) failed: %v", trigger.reason, err)
		}
	}
	var riverCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.river_job
		WHERE kind = 'maintenance.personal_pulse_synthesize' AND args ->> 'tenant_id' = $1`, tenantID).Scan(&riverCount); err != nil {
		t.Fatalf("query river_job count failed: %v", err)
	}
	if riverCount != 1 {
		t.Fatalf("P1-3 violation: expected 1 deduplicated River job across all 4 triggers, got %d", riverCount)
	}

	// --- [P1-2 & P1-1] Persist an LLM edition, then simulate computer_offline -> cached LLM edition preserved AND bounded retry clears watermark ---
	llmPayload, _ := json.Marshal(llmFullEditionPayload{
		Headline:         "Preserved Cached LLM Headline",
		SummaryNarration: "Good morning. Your infrastructure and invoice items are ready for quick review.",
		Highlights:       []string{"Review Vendor Invoice"},
		Cards: []llmSynthesizedCard{{
			CardKey:     "tracking:" + firstTIID,
			Title:       "Vendor Invoice Review",
			Summary:     "Check the vendor invoice totals before end of day.",
			ActionLabel: "Open task",
			ActionKind:  "open",
			EvidenceIDs: []string{"tracking:" + firstTIID},
		}},
		IdeaSuggestions:     []llmSynthesizedIdea{},
		GoalRecommendations: []llmSynthesizedGoal{},
		ActiveGoalNudges:    []llmActiveGoalNudge{},
	})
	synth.rawJSON = string(llmPayload)
	svc.nowFn = func() time.Time { return now.Add(1 * time.Minute) }
	if _, err := svc.SynthesizeAndPersistEdition(ctx, SynthesisJobRequest{
		TenantID:     tenantID,
		OwnerActorID: actorID,
		EditionDay:   "2026-12-27",
		Locale:       "en",
	}); err != nil {
		t.Fatalf("initial LLM SynthesizeAndPersistEdition failed: %v", err)
	}

	// Trigger manual refresh -> watermark set, then runtime goes computer_offline.
	refreshAt := now.Add(2 * time.Minute)
	svc.nowFn = func() time.Time { return refreshAt }
	if _, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en", Refresh: true}); err != nil {
		t.Fatalf("refresh before offline failed: %v", err)
	}
	synth.err = roomagent.ErrModelCallComputerOffline

	// First attempt (within 3m window): MUST return ErrModelCallComputerOffline and preserve cached LLM edition intact!
	_, offErr := svc.SynthesizeAndPersistEdition(ctx, SynthesisJobRequest{
		TenantID:     tenantID,
		OwnerActorID: actorID,
		EditionDay:   "2026-12-27",
		Locale:       "en",
	})
	if !errors.Is(offErr, roomagent.ErrModelCallComputerOffline) {
		t.Fatalf("P1-2 violation: expected ErrModelCallComputerOffline, got %v", offErr)
	}
	preservedEd, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en"})
	if err != nil {
		t.Fatalf("GetMomentsEdition after offline failed: %v", err)
	}
	if preservedEd.Headline != "Preserved Cached LLM Headline" || preservedEd.GenerationSource != GenerationSourceLLM {
		t.Fatalf("P1-2 violation: cached LLM edition was overwritten on computer_offline! got headline=%q source=%s",
			preservedEd.Headline, preservedEd.GenerationSource)
	}
	if !preservedEd.Generating {
		t.Fatalf("expected generating=true while retry window is still active")
	}

	// Past 3-minute bounded retry window: River worker stops snoozing, clears watermark, and STILL preserves cached LLM edition!
	exhaustedAt := refreshAt.Add(maxPendingSnoozeWindow + 15*time.Second)
	svc.nowFn = func() time.Time { return exhaustedAt }
	worker := &synthesisWorker{
		runner: svc,
		logger: logger,
		nowFn:  func() time.Time { return exhaustedAt },
	}
	if err := worker.Work(ctx, &river.Job[SynthesizeJobArgs]{
		JobRow: &rivertype.JobRow{CreatedAt: refreshAt},
		Args: SynthesizeJobArgs{
			TenantID:     tenantID,
			OwnerActorID: actorID,
			EditionDay:   "2026-12-27",
			Locale:       "en",
		},
	}); err != nil {
		t.Fatalf("P1-1 violation: expected worker to finish cleanly after bounded window, got %v", err)
	}
	afterExhaustedEd, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en"})
	if err != nil {
		t.Fatalf("GetMomentsEdition after exhaustion failed: %v", err)
	}
	if afterExhaustedEd.Generating {
		t.Fatalf("P1-1 violation: synthesis_requested_at was not cleared after retry exhaustion")
	}
	if afterExhaustedEd.Headline != "Preserved Cached LLM Headline" || afterExhaustedEd.GenerationSource != GenerationSourceLLM {
		t.Fatalf("P1-2 violation: cached LLM edition overwritten during degraded finalization! got headline=%q source=%s",
			afterExhaustedEd.Headline, afterExhaustedEd.GenerationSource)
	}
	synth.err = nil

	// --- [P2-3] UpdateCuration unmuting immediately removes stale curation_mute suppression without touching dismissed rows ---
	// Seed a separate dismissed idea suppression first.
	dismissedSig := computeSemanticTopicSignature("Legacy Billing Cron", nil, nil)
	mustExecPG(t, pool, `INSERT INTO public.personal_pulse_suppressions (
		id, tenant_id, owner_actor_id, topic_key, entity_anchors, reason, exposure_count, suppressed_until, created_at, updated_at
	) VALUES ('psup_dismissed_keep', $1, $2, $3, '[]'::jsonb, 'dismissed', 0, $4, $5, $5)`,
		tenantID, actorID, dismissedSig, exhaustedAt.AddDate(0, 0, 30), exhaustedAt)

	muteList := []string{"Vendor Invoice Review"}
	if _, err := svc.UpdateCuration(ctx, tenantID, actorID, UpdateCurationInput{MutedTopics: &muteList}); err != nil {
		t.Fatalf("P2-3 UpdateCuration(mute) failed: %v", err)
	}
	var curationMuteCount int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND reason = 'curation_mute'`, tenantID, actorID).Scan(&curationMuteCount)
	if curationMuteCount != 1 {
		t.Fatalf("P2-3 expected 1 curation_mute suppression row, got %d", curationMuteCount)
	}

	// Unmute -> curation_mute row deleted immediately, topic immediately eligible again, dismissed row untouched!
	emptyMute := []string{}
	if _, err := svc.UpdateCuration(ctx, tenantID, actorID, UpdateCurationInput{MutedTopics: &emptyMute}); err != nil {
		t.Fatalf("P2-3 UpdateCuration(unmute) failed: %v", err)
	}
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND reason = 'curation_mute'`, tenantID, actorID).Scan(&curationMuteCount)
	if curationMuteCount != 0 {
		t.Fatalf("P2-3 violation: stale curation_mute row remained after unmute (count=%d)", curationMuteCount)
	}
	var dismissedStill int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND reason = 'dismissed' AND topic_key = $3`,
		tenantID, actorID, dismissedSig).Scan(&dismissedStill)
	if dismissedStill != 1 {
		t.Fatalf("P2-3 violation: unmuting curation erased unrelated dismissed row!")
	}
	refDay := time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC)
	unmutedFabric, err := svc.loadContextFabric(ctx, tenantID, actorID, "en", "", refDay, refDay.Add(24*time.Hour), exhaustedAt)
	if err != nil {
		t.Fatalf("loadContextFabric after unmute failed: %v", err)
	}
	unmutedGate := buildSuppressionGate(unmutedFabric, exhaustedAt)
	if sup, reason := unmutedGate.IsSuppressed(computeSemanticTopicSignature("Vendor Invoice Review", nil, nil), nil, "Vendor Invoice Review", "", ""); sup {
		t.Fatalf("P2-3 violation: unmuted topic still suppressed (reason=%q)", reason)
	}

	// --- [R3 P2-1] Preserves active 2-edition exposure_fatigue (7-day cooldown) across UpdateCuration mute -> unmute ---
	fatigueTopic := "Quarterly Capacity Review"
	fatigueSig := computeSemanticTopicSignature(fatigueTopic, nil, nil)
	fatigueCard := []MomentItem{{
		Key:            "moment:fatigue_r3",
		Title:          fatigueTopic,
		TopicSignature: fatigueSig,
		EntityAnchors:  []string{"topic:capacity_r3"},
	}}
	// Two consecutive editions with zero interaction -> exposure_count=2, reason='exposure_fatigue', ~7-day cooldown.
	svc.recordEditionTopicExposures(ctx, tenantID, actorID, fatigueCard, exhaustedAt)
	svc.recordEditionTopicExposures(ctx, tenantID, actorID, fatigueCard, exhaustedAt.Add(time.Minute))

	var origReason string
	var origCount int
	var origUntil time.Time
	if err := pool.QueryRow(ctx, `SELECT reason, exposure_count, suppressed_until FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND topic_key = $3`,
		tenantID, actorID, fatigueSig).Scan(&origReason, &origCount, &origUntil); err != nil {
		t.Fatalf("R3 setup query exposure_fatigue row failed: %v", err)
	}
	if origReason != "exposure_fatigue" || origCount != 2 || !origUntil.After(exhaustedAt.AddDate(0, 0, 5)) {
		t.Fatalf("R3 setup expected active 7-day exposure_fatigue row, got reason=%q count=%d until=%v", origReason, origCount, origUntil)
	}

	// Mute the fatigued topic in curation -> row MUST stay exposure_fatigue with its original 7-day suppressed_until!
	muteFatigued := []string{fatigueTopic}
	if _, err := svc.UpdateCuration(ctx, tenantID, actorID, UpdateCurationInput{MutedTopics: &muteFatigued}); err != nil {
		t.Fatalf("R3 UpdateCuration(mute fatigued topic) failed: %v", err)
	}
	var afterMuteReason string
	var afterMuteCount int
	var afterMuteUntil time.Time
	if err := pool.QueryRow(ctx, `SELECT reason, exposure_count, suppressed_until FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND topic_key = $3`,
		tenantID, actorID, fatigueSig).Scan(&afterMuteReason, &afterMuteCount, &afterMuteUntil); err != nil {
		t.Fatalf("R3 query after mute failed: %v", err)
	}
	if afterMuteReason != "exposure_fatigue" || afterMuteCount != 2 || !afterMuteUntil.Equal(origUntil) {
		t.Fatalf("R3 P2-1 violation: UpdateCuration mute mutated exposure_fatigue row! got reason=%q count=%d until=%v want reason=exposure_fatigue count=2 until=%v",
			afterMuteReason, afterMuteCount, afterMuteUntil, origUntil)
	}

	// Unmute the fatigued topic -> DeleteStalePersonalPulseCurationMutes MUST NOT delete the exposure_fatigue row!
	if _, err := svc.UpdateCuration(ctx, tenantID, actorID, UpdateCurationInput{MutedTopics: &emptyMute}); err != nil {
		t.Fatalf("R3 UpdateCuration(unmute fatigued topic) failed: %v", err)
	}
	var afterUnmuteReason string
	var afterUnmuteCount int
	var afterUnmuteUntil time.Time
	if err := pool.QueryRow(ctx, `SELECT reason, exposure_count, suppressed_until FROM public.personal_pulse_suppressions
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND topic_key = $3`,
		tenantID, actorID, fatigueSig).Scan(&afterUnmuteReason, &afterUnmuteCount, &afterUnmuteUntil); err != nil {
		t.Fatalf("R3 P2-1 violation: unmuting erased exposure_fatigue row! err=%v", err)
	}
	if afterUnmuteReason != "exposure_fatigue" || afterUnmuteCount != 2 || !afterUnmuteUntil.Equal(origUntil) {
		t.Fatalf("R3 P2-1 violation: exposure_fatigue row altered after unmute! got reason=%q count=%d until=%v want reason=exposure_fatigue count=2 until=%v",
			afterUnmuteReason, afterUnmuteCount, afterUnmuteUntil, origUntil)
	}
	r3Fabric, err := svc.loadContextFabric(ctx, tenantID, actorID, "en", "", refDay, refDay.Add(24*time.Hour), exhaustedAt.Add(2*time.Minute))
	if err != nil {
		t.Fatalf("R3 loadContextFabric after unmute failed: %v", err)
	}
	r3Gate := buildSuppressionGate(r3Fabric, exhaustedAt.Add(2*time.Minute))
	if sup, reason := r3Gate.IsSuppressed(fatigueSig, nil, fatigueTopic, "", ""); !sup || reason != "exposure_fatigue" {
		t.Fatalf("R3 P2-1 violation: expected active exposure_fatigue suppression preserved after unmute, got sup=%v reason=%q", sup, reason)
	}

	// --- [P1-4] Honest error propagation on enqueue failure and feedback suppression DB failure ---
	svc.SetSynthesisEnqueuer(&failingEnqueuer{err: errors.New("river queue unavailable")})
	if err := svc.enqueueOwnerSynthesis(ctx, SynthesisJobRequest{
		TenantID:     tenantID,
		OwnerActorID: actorID,
		EditionDay:   "2026-12-27",
		Locale:       "en",
		Reason:       "manual_refresh",
	}, exhaustedAt); err == nil {
		t.Fatalf("P1-4 violation: expected enqueueOwnerSynthesis to propagate enqueue error")
	}
	if _, hasReq, _ := svc.SynthesisRequestedAt(ctx, tenantID, actorID); hasReq {
		t.Fatalf("P1-4 violation: synthesis_requested_at was left dangling after failed enqueue")
	}
	failedRefreshEd, err := svc.GetMomentsEdition(ctx, tenantID, actorID, MomentsEditionInput{Locale: "en", Refresh: true})
	if err != nil {
		t.Fatalf("GetMomentsEdition with failing enqueuer failed: %v", err)
	}
	if failedRefreshEd.Generating {
		t.Fatalf("P1-4 violation: GetMomentsEdition returned generating=true despite enqueue failure")
	}

	// Simulate suppression DB failure via trigger and assert RecordMomentFeedback propagates error cleanly!
	mustExecPG(t, pool, `CREATE OR REPLACE FUNCTION public.fail_pulse_suppression_test() RETURNS trigger AS $$
	BEGIN
		RAISE EXCEPTION 'simulated_suppression_db_failure';
	END;
	$$ LANGUAGE plpgsql;
	CREATE TRIGGER trg_fail_pulse_suppression_test
	BEFORE INSERT OR UPDATE ON public.personal_pulse_suppressions
	FOR EACH ROW EXECUTE FUNCTION public.fail_pulse_suppression_test();`)
	_, fbErr := svc.RecordMomentFeedback(ctx, tenantID, actorID, RecordMomentFeedbackInput{
		MomentKey:      "moment:fail_test",
		Action:         "stay_silent",
		SubjectTitle:   "Simulated Failure Topic",
		TopicSignature: "topic:fail_test",
	})
	if fbErr == nil || !strings.Contains(fbErr.Error(), "simulated_suppression_db_failure") {
		t.Fatalf("P1-4 violation: expected RecordMomentFeedback to propagate suppression DB error, got %v", fbErr)
	}
}

func TestPersonalPulseV2EngineMigrationDownAndUpRoundtripPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()

	matches, err := filepath.Glob("../../migrations/*_personal_pulse_v2_engine.sql")
	if err != nil || len(matches) != 1 {
		t.Fatalf("locate *_personal_pulse_v2_engine.sql: matches=%v err=%v", matches, err)
	}
	raw, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatalf("read migration %s: %v", matches[0], err)
	}
	upSQL, downSQL, ok := strings.Cut(string(raw), "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down marker")
	}
	upSQL = strings.TrimPrefix(upSQL, "-- +goose Up")

	// Roll down on real PostgreSQL 17, assert tables removed, then roll back up and assert tables + check constraint restored.
	if _, err := pool.Exec(ctx, downSQL); err != nil {
		t.Fatalf("execute -- +goose Down on real PG17 failed: %v", err)
	}
	var editionsReg *string
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.personal_pulse_editions')::text`).Scan(&editionsReg); err != nil {
		t.Fatalf("check regclass after Down failed: %v", err)
	}
	if editionsReg != nil {
		t.Fatalf("expected personal_pulse_editions dropped after Down, got %q", *editionsReg)
	}
	if _, err := pool.Exec(ctx, upSQL); err != nil {
		t.Fatalf("re-execute -- +goose Up on real PG17 failed: %v", err)
	}
	for _, tbl := range []string{
		"public.personal_pulse_editions",
		"public.personal_pulse_curation",
		"public.personal_pulse_suppressions",
	} {
		var reg *string
		if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, tbl).Scan(&reg); err != nil || reg == nil {
			t.Fatalf("expected %s restored after Up roundtrip, reg=%v err=%v", tbl, reg, err)
		}
	}
}
