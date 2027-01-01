package integration_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type slice2CaptureArtifact struct {
	captureID        string
	roomID           string
	audioDocID       string
	audioVersionID   string
	transcriptDocID  string
	transcriptVerID  string
	transcriptNeedle string
	title            string
}

type slice2ActorSubject struct {
	accountID         string
	actorID           string
	agentActorID      string
	agentManagementID string
	directRoomID      string
	client            *http.Client
}

type slice2Fixture struct {
	env    *testEnv
	alice  slice2ActorSubject
	bob    slice2ActorSubject
	carol  slice2ActorSubject
	suffix string
}

func newSlice2Fixture(t *testing.T) *slice2Fixture {
	t.Helper()
	env := newRoomMembershipEnv(t)
	aliceClient := env.login("alice", alicePassword)
	bobClient := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id FROM actors WHERE tenant_id = $1 AND account_id = 'account_alice' AND kind = 'human'
	`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatalf("resolve alice actor: %v", err)
	}
	const bobActorID = "actor_acme_bob"

	carolAccountID := "acc_3428s2_carol_" + suffix
	carolActorID := "act_3428s2_carol_" + suffix
	carolEmail := "carol-3428s2-" + suffix + "@example.test"
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO accounts(id, email, password_hash)
		VALUES ($1, $2, $3)
	`, carolAccountID, carolEmail, lowCostIntegrationPasswordHash(carolEmail, "carol-pass-3428s2")); err != nil {
		t.Fatalf("seed carol account: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, account_id)
		VALUES ($1, $2, 'human', 'Carol Slice2', $3)
	`, carolActorID, acmeTenant, carolAccountID); err != nil {
		t.Fatalf("seed carol actor: %v", err)
	}
	carolClient := env.login(carolEmail, "carol-pass-3428s2")

	seedSubject := func(label, accountID, humanActorID string, client *http.Client) slice2ActorSubject {
		t.Helper()
		agentActorID := "act_3428s2_am_" + label + "_" + suffix
		mgmtID := "mgmt_3428s2_" + label + "_" + suffix
		directRoomID := "rm_3428s2_dir_" + label + "_" + suffix
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{
				`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
				 VALUES ($1, $2, 'agent', $3, NULL, $4)`,
				[]any{agentActorID, acmeTenant, label + " AnotherMe", "am3428s2_" + label + "_" + suffix},
			},
			{
				`INSERT INTO agent_registrations(
					actor_id, tenant_id, agent_management_id, agent_type, status,
					instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id,
					represented_human_actor_id, user_artifact_owner_actor_id, created_by_actor_id, visibility_scope
				) VALUES (
					$1, $2, $3, 'anotherme', 'active',
					'Assist safely', 'test-model', $4, 'codex', $5,
					$6, $6, $6, 'sponsor'
				)`,
				[]any{agentActorID, acmeTenant, mgmtID, "comp_3428s2_" + label + "_" + suffix, "wg_3428s2_" + label + "_" + suffix, humanActorID},
			},
			{
				`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
				 VALUES ($1, $2, $3, $4, $4, $5)`,
				[]any{directRoomID, acmeTenant, label + " Direct", humanActorID, agentActorID},
			},
			{
				`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
				 VALUES ($1, $2, $3, 'owner', $3, $5), ($1, $2, $4, 'member', $3, $6)`,
				[]any{directRoomID, acmeTenant, humanActorID, agentActorID, "ep_dir_h_" + label + "_" + suffix, "ep_dir_a_" + label + "_" + suffix},
			},
		} {
			if _, err := env.pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
				t.Fatalf("seed subject %s: %v", label, err)
			}
		}
		return slice2ActorSubject{
			accountID:         accountID,
			actorID:           humanActorID,
			agentActorID:      agentActorID,
			agentManagementID: mgmtID,
			directRoomID:      directRoomID,
			client:            client,
		}
	}

	return &slice2Fixture{
		env:    env,
		alice:  seedSubject("alice", "account_alice", aliceActorID, aliceClient),
		bob:    seedSubject("bob", "account_bob", bobActorID, bobClient),
		carol:  seedSubject("carol", carolAccountID, carolActorID, carolClient),
		suffix: suffix,
	}
}

func (f *slice2Fixture) mustExec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.env.pool.Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

// seedFinalizedCaptureWithDocs creates a finalized capture_sessions row with
// active audio + transcript documents, active room context bindings (on the
// bindingRoomID, matching production CreateStoredRoomUploadTx), ready
// document_texts for search coverage, and ready quick_notes.
func (f *slice2Fixture) seedFinalizedCaptureWithDocs(
	t *testing.T,
	capID, roomID, bindingRoomID, creatorActorID, title string,
	createdAt time.Time,
	hiddenAt *time.Time,
) slice2CaptureArtifact {
	t.Helper()
	vsID := "vs_" + capID
	audioDocID := "doc_aud_" + capID
	audioVerID := "ver_aud_" + capID
	trDocID := "doc_tr_" + capID
	trVerID := "ver_tr_" + capID
	needle := "NEEDLE_" + capID

	f.mustExec(t, `
		INSERT INTO documents(
			id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
			creator_actor_id, creator_actor_kind, status, created_at, updated_at
		) VALUES
			($1, $2, $3, 'audio', $4, 'human', $4, 'human', 'active', $5, $5),
			($6, $2, $7, 'markdown', $4, 'human', $4, 'human', 'active', $5, $5)
	`, audioDocID, acmeTenant, title+" Audio", creatorActorID, createdAt, trDocID, title+" Transcript")

	f.mustExec(t, `
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at
		) VALUES
			($1, $2, $3, 1, 'recording.m4a', 'audio', 'audio/mp4', 128, repeat('a', 64), 'obj_' || $1, 'ordinary_upload', $4, $5),
			($6, $2, $7, 1, 'transcript.md', 'markdown', 'text/markdown', 64, repeat('b', 64), 'obj_' || $6, 'ordinary_upload', $4, $5)
	`, audioVerID, acmeTenant, audioDocID, creatorActorID, createdAt, trVerID, trDocID)

	f.mustExec(t, `UPDATE documents SET current_version_id = $2 WHERE id = $1`, audioDocID, audioVerID)
	f.mustExec(t, `UPDATE documents SET current_version_id = $2 WHERE id = $1`, trDocID, trVerID)

	if bindingRoomID != "" {
		f.mustExec(t, `
			INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
			VALUES
				('bnd_aud_' || $1, $2, $3, 'room', $4, 'editor', 'active'),
				('bnd_tr_' || $1, $2, $5, 'room', $4, 'editor', 'active')
		`, capID, acmeTenant, audioDocID, bindingRoomID, trDocID)
	}

	seedReadyDocumentText(t, f.env, trDocID, "file_version", trVerID, "Transcript body "+needle)

	f.mustExec(t, `
		INSERT INTO voice_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, purpose,
			provider_room_name, participant_identity, closed_at
		) VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)
	`, vsID, acmeTenant, roomID, creatorActorID, "vroom-"+capID, "vp-"+capID, createdAt)

	f.mustExec(t, `
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			document_id, document_version_id, transcript_document_id, transcript_document_version_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			quick_notes_state, quick_notes, created_at, updated_at, hidden_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5,
			$6, $7, $8, $9,
			0, 0, 30000,
			'ready', jsonb_build_object('title', $10::text, 'sections', '[]'::jsonb),
			$11, $11, $12
		)
	`, capID, acmeTenant, roomID, creatorActorID, vsID, audioDocID, audioVerID, trDocID, trVerID, title, createdAt, hiddenAt)

	return slice2CaptureArtifact{
		captureID:        capID,
		roomID:           roomID,
		audioDocID:       audioDocID,
		audioVersionID:   audioVerID,
		transcriptDocID:  trDocID,
		transcriptVerID:  trVerID,
		transcriptNeedle: needle,
		title:            title,
	}
}

func makeLargeIDArray(targetIDs ...string) []string {
	out := make([]string, 0, 205+len(targetIDs))
	out = append(out, targetIDs...)
	for i := 0; i < 205; i++ {
		out = append(out, fmt.Sprintf("doc_pad_3428s2_%03d", i))
	}
	return out
}

func (f *slice2Fixture) assertCaptureDeniedAcrossAll5Surfaces(
	t *testing.T,
	label string,
	subj slice2ActorSubject,
	art slice2CaptureArtifact,
	expectFinalizedMeetingsRawEmpty bool,
) {
	t.Helper()
	ctx := t.Context()

	// Surface 1: memory_source.finalized_meetings (ready-meetings.ts pattern + optional raw check).
	var fmVisibleCount int
	if err := f.env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM memory_source.finalized_meetings
		WHERE tenant_id = $1 AND id = $2
		  AND memory_source.human_can_read_document($3, tenant_id, recording_document_id)
		  AND memory_source.human_can_read_document($3, tenant_id, transcript_document_id)
	`, acmeTenant, art.captureID, subj.actorID).Scan(&fmVisibleCount); err != nil {
		t.Fatalf("%s finalized_meetings+human_can_read query: %v", label, err)
	}
	if fmVisibleCount != 0 {
		t.Errorf("%s [S1 finalized_meetings] leaked %d rows, want 0", label, fmVisibleCount)
	}
	if expectFinalizedMeetingsRawEmpty {
		var fmRawCount int
		if err := f.env.pool.QueryRow(ctx, `
			SELECT count(*) FROM memory_source.finalized_meetings WHERE tenant_id = $1 AND id = $2
		`, acmeTenant, art.captureID).Scan(&fmRawCount); err != nil {
			t.Fatalf("%s finalized_meetings raw query: %v", label, err)
		}
		if fmRawCount != 0 {
			t.Errorf("%s [S1 finalized_meetings raw] leaked %d rows for hidden/deleting/depth-2 capture, want 0", label, fmRawCount)
		}
	}

	// Surface 2: memory_source.subject_recordings (for target human's AnotherMe).
	var srCount int
	if err := f.env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM memory_source.subject_recordings
		WHERE agent_management_id = $1 AND capture_id = $2
	`, subj.agentManagementID, art.captureID).Scan(&srCount); err != nil {
		t.Fatalf("%s subject_recordings query: %v", label, err)
	}
	if srCount != 0 {
		t.Errorf("%s [S2 subject_recordings] leaked %d rows, want 0", label, srCount)
	}

	// Surface 3: memory_source.meeting_summary_inputs (for target human's AnotherMe).
	var msiCount int
	if err := f.env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM memory_source.meeting_summary_inputs
		WHERE agent_management_id = $1 AND capture_id = $2
	`, subj.agentManagementID, art.captureID).Scan(&msiCount); err != nil {
		t.Fatalf("%s meeting_summary_inputs query: %v", label, err)
	}
	if msiCount != 0 {
		t.Errorf("%s [S3 meeting_summary_inputs] leaked %d rows, want 0", label, msiCount)
	}

	// Surface 4: memory_source.human_can_read_document (both transcript & recording audio).
	for _, docKind := range []struct{ kind, docID string }{
		{"transcript", art.transcriptDocID},
		{"audio", art.audioDocID},
	} {
		var canRead bool
		if err := f.env.pool.QueryRow(ctx, `
			SELECT memory_source.human_can_read_document($1, $2, $3)
		`, subj.actorID, acmeTenant, docKind.docID).Scan(&canRead); err != nil {
			t.Fatalf("%s human_can_read_document(%s): %v", label, docKind.kind, err)
		}
		if canRead {
			t.Errorf("%s [S4 human_can_read_document(%s)] = true, want false", label, docKind.kind)
		}
	}

	// Surface 5a: resolve_human_document_access_v2 (single-row SQL function).
	for _, docKind := range []struct{ kind, docID string }{
		{"transcript", art.transcriptDocID},
		{"audio", art.audioDocID},
	} {
		var singleCount int
		if err := f.env.pool.QueryRow(ctx, `
			SELECT count(*) FROM public.resolve_human_document_access_v2($1, $2)
		`, subj.accountID, docKind.docID).Scan(&singleCount); err != nil {
			t.Fatalf("%s resolve_human_document_access_v2(%s): %v", label, docKind.kind, err)
		}
		if singleCount != 0 {
			t.Errorf("%s [S5a resolve_human_document_access_v2(%s)] leaked %d rows, want 0", label, docKind.kind, singleCount)
		}
	}

	// Surface 5b: resolve_human_documents_access_v2 across ALL 3 internal branches (NULL, small <=200, large >200).
	targetIDs := []string{art.transcriptDocID, art.audioDocID}
	largeIDs := makeLargeIDArray(art.transcriptDocID, art.audioDocID)
	for _, branch := range []struct {
		name string
		sql  string
		args []any
	}{
		{
			"branch_null",
			`SELECT count(*) FROM public.resolve_human_documents_access_v2($1) WHERE document_id = ANY($2::text[])`,
			[]any{subj.accountID, targetIDs},
		},
		{
			"branch_small",
			`SELECT count(*) FROM public.resolve_human_documents_access_v2($1, $2::text[]) WHERE document_id = ANY($2::text[])`,
			[]any{subj.accountID, targetIDs},
		},
		{
			"branch_large",
			`SELECT count(*) FROM public.resolve_human_documents_access_v2($1, $2::text[]) WHERE document_id = ANY($3::text[])`,
			[]any{subj.accountID, largeIDs, targetIDs},
		},
	} {
		var setCount int
		if err := f.env.pool.QueryRow(ctx, branch.sql, branch.args...).Scan(&setCount); err != nil {
			t.Fatalf("%s resolve_human_documents_access_v2(%s): %v", label, branch.name, err)
		}
		if setCount != 0 {
			t.Errorf("%s [S5b resolve_human_documents_access_v2/%s] leaked %d rows, want 0", label, branch.name, setCount)
		}
	}

	// Surface 5c: ResolveHumanDocumentAccessV2Strict + real HTTP GET /v0/documents/:transcriptDocId,
	// GET /v0/documents/:audioDocId, GET /v0/documents/:transcriptDocId/downloads, and library search.
	q := store.New(f.env.pool)
	if _, err := q.ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
		AccountID: subj.accountID, DocumentID: art.transcriptDocID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("%s [S5c ResolveHumanDocumentAccessV2Strict(transcript)] err=%v want pgx.ErrNoRows", label, err)
	}
	if _, err := q.ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
		AccountID: subj.accountID, DocumentID: art.audioDocID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("%s [S5c ResolveHumanDocumentAccessV2Strict(audio)] err=%v want pgx.ErrNoRows", label, err)
	}

	for _, ep := range []struct{ name, path string }{
		{"GET_transcript_doc", "/v0/documents/" + art.transcriptDocID},
		{"GET_audio_doc", "/v0/documents/" + art.audioDocID},
		{"GET_transcript_downloads", "/v0/documents/" + art.transcriptDocID + "/downloads"},
	} {
		st, _, body := f.env.request(subj.client, http.MethodGet, ep.path, nil, "")
		if st != http.StatusNotFound {
			t.Errorf("%s [S5c HTTP %s] status=%d want 404 body=%s", label, ep.name, st, string(body))
		}
	}

	searchPath := "/v0/library/documents/search?tenant_id=" + url.QueryEscape(acmeTenant) + "&q=" + url.QueryEscape(art.transcriptNeedle)
	st, _, searchBody := f.env.request(subj.client, http.MethodGet, searchPath, nil, "")
	if st != http.StatusOK {
		// Suspended enterprise users may receive 403/404 from auth/search middleware; either is non-leaking.
		if st != http.StatusForbidden && st != http.StatusNotFound {
			t.Errorf("%s [S5c HTTP search] unexpected status=%d body=%s", label, st, string(searchBody))
		}
	} else if bytes.Contains(searchBody, []byte(art.transcriptDocID)) {
		t.Errorf("%s [S5c HTTP search] leaked transcript doc %s: %s", label, art.transcriptDocID, string(searchBody))
	}
}

func (f *slice2Fixture) assertCaptureAllowedAcrossAll5Surfaces(
	t *testing.T,
	label string,
	subj slice2ActorSubject,
	art slice2CaptureArtifact,
) {
	t.Helper()
	ctx := t.Context()

	// Surface 1: memory_source.finalized_meetings + human_can_read_document.
	var fmCount int
	if err := f.env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM memory_source.finalized_meetings
		WHERE tenant_id = $1 AND id = $2
		  AND memory_source.human_can_read_document($3, tenant_id, recording_document_id)
		  AND memory_source.human_can_read_document($3, tenant_id, transcript_document_id)
	`, acmeTenant, art.captureID, subj.actorID).Scan(&fmCount); err != nil || fmCount != 1 {
		t.Errorf("%s [S1 finalized_meetings] count=%d err=%v want 1", label, fmCount, err)
	}

	// Surface 2: memory_source.subject_recordings.
	var srCount int
	if err := f.env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM memory_source.subject_recordings
		WHERE agent_management_id = $1 AND capture_id = $2
	`, subj.agentManagementID, art.captureID).Scan(&srCount); err != nil || srCount != 1 {
		t.Errorf("%s [S2 subject_recordings] count=%d err=%v want 1", label, srCount, err)
	}

	// Surface 3: memory_source.meeting_summary_inputs.
	var msiCount int
	if err := f.env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM memory_source.meeting_summary_inputs
		WHERE agent_management_id = $1 AND capture_id = $2
	`, subj.agentManagementID, art.captureID).Scan(&msiCount); err != nil || msiCount != 1 {
		t.Errorf("%s [S3 meeting_summary_inputs] count=%d err=%v want 1", label, msiCount, err)
	}

	// Surface 4: memory_source.human_can_read_document (both transcript & recording audio).
	for _, docKind := range []struct{ kind, docID string }{
		{"transcript", art.transcriptDocID},
		{"audio", art.audioDocID},
	} {
		var canRead bool
		if err := f.env.pool.QueryRow(ctx, `
			SELECT memory_source.human_can_read_document($1, $2, $3)
		`, subj.actorID, acmeTenant, docKind.docID).Scan(&canRead); err != nil || !canRead {
			t.Errorf("%s [S4 human_can_read_document(%s)] = %v err=%v want true", label, docKind.kind, canRead, err)
		}
	}

	// Surface 5a: resolve_human_document_access_v2.
	var singleCount int
	if err := f.env.pool.QueryRow(ctx, `
		SELECT count(*) FROM public.resolve_human_document_access_v2($1, $2) WHERE can_read
	`, subj.accountID, art.transcriptDocID).Scan(&singleCount); err != nil || singleCount != 1 {
		t.Errorf("%s [S5a resolve_human_document_access_v2] count=%d err=%v want 1", label, singleCount, err)
	}

	// Surface 5b: resolve_human_documents_access_v2 (NULL, small, large).
	targetIDs := []string{art.transcriptDocID}
	largeIDs := makeLargeIDArray(art.transcriptDocID)
	for _, branch := range []struct {
		name string
		sql  string
		args []any
	}{
		{"branch_null", `SELECT count(*) FROM public.resolve_human_documents_access_v2($1) WHERE document_id = $2 AND can_read`, []any{subj.accountID, art.transcriptDocID}},
		{"branch_small", `SELECT count(*) FROM public.resolve_human_documents_access_v2($1, $2::text[]) WHERE document_id = $3 AND can_read`, []any{subj.accountID, targetIDs, art.transcriptDocID}},
		{"branch_large", `SELECT count(*) FROM public.resolve_human_documents_access_v2($1, $2::text[]) WHERE document_id = $3 AND can_read`, []any{subj.accountID, largeIDs, art.transcriptDocID}},
	} {
		var setCount int
		if err := f.env.pool.QueryRow(ctx, branch.sql, branch.args...).Scan(&setCount); err != nil || setCount != 1 {
			t.Errorf("%s [S5b resolve_human_documents_access_v2/%s] count=%d err=%v want 1", label, branch.name, setCount, err)
		}
	}

	// Surface 5c: ResolveHumanDocumentAccessV2Strict + real HTTP GET /v0/documents/:transcriptDocId.
	q := store.New(f.env.pool)
	row, err := q.ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
		AccountID: subj.accountID, DocumentID: art.transcriptDocID,
	})
	if err != nil || !row.CanRead {
		t.Errorf("%s [S5c ResolveHumanDocumentAccessV2Strict] row=%+v err=%v want can_read=true", label, row, err)
	}
	st, _, body := f.env.request(subj.client, http.MethodGet, "/v0/documents/"+art.transcriptDocID, nil, "")
	if st != http.StatusOK {
		t.Errorf("%s [S5c HTTP GET /v0/documents/:transcriptDocId] status=%d want 200 body=%s", label, st, string(body))
	}
}

// TestSecurity3428Slice2MemorySourceAndCaptureDocIsolation proves #3428 Slice 2
// (Finding 2B) end-to-end on real PG17 + real HTTP across all 5 surfaces:
// memory_source.finalized_meetings, memory_source.subject_recordings,
// memory_source.meeting_summary_inputs, memory_source.human_can_read_document,
// and resolve_human_document*_access_v2 + GET /v0/documents/:transcriptDocId.
func TestSecurity3428Slice2MemorySourceAndCaptureDocIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-12 * time.Hour)
	t1 := now.Add(-10 * time.Hour)
	t2Gap := now.Add(-8 * time.Hour)
	t3Rejoin := now.Add(-6 * time.Hour)
	t4After := now.Add(-4 * time.Hour)
	tConcSkew := now.Add(-7 * time.Hour) // created_at < t3Rejoin, starting event > floor

	// -------------------------------------------------------------------------
	// Scenario 3A: Rejoin gap meeting + late-materialized/settled gap meeting +
	// gap depth-1 thread + benign post-rejoin / concurrent BeginCapture /
	// single-epoch 01050 backfill / ordinary non-capture room document.
	// -------------------------------------------------------------------------
	room3A := "rm_3428s2_3a_" + fx.suffix
	thread3A := "rm_3428s2_3a_th_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Slice2 3A Room', $3, $4)`,
		room3A, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $7, $8),
		($1, $2, $4, 'member', $3, $7, $9),
		($1, $2, $5, 'member', $3, $7, $10),
		($1, $2, $6, 'member', $3, $7, $11)`,
		room3A, acmeTenant, fx.alice.actorID, fx.alice.agentActorID, fx.bob.actorID, fx.bob.agentActorID, t0,
		"ep_3a_a1_"+fx.suffix, "ep_3a_am1_"+fx.suffix, "ep_3a_b1_"+fx.suffix, "ep_3a_bm1_"+fx.suffix)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)`,
		"msg_3a_root_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'Slice2 3A Thread', $3, $4, $5, $6)`,
		thread3A, acmeTenant, fx.alice.actorID, room3A, "msg_3a_root_"+fx.suffix, t0)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $6),
		($5, $2, $3, 2, 'room.member.added', $4, $7, '{"kind":"room.member.added"}'::jsonb, $6),
		($8, $2, $3, 3, 'room.member.added', $4, $4, '{"kind":"room.member.added"}'::jsonb, $6),
		($9, $2, $10, 1, 'room.created', $4, $10, '{"kind":"room.created"}'::jsonb, $6)`,
		"ev_3a_1_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID,
		"ev_3a_2_"+fx.suffix, t0, fx.bob.actorID,
		"ev_3a_3_"+fx.suffix, "ev_3a_th1_"+fx.suffix, thread3A)

	// Simulate 01050 backfill on Alice's single-epoch membership (floor_room_seq = 10 while single-epoch!).
	capSingleEpoch := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_single_"+fx.suffix, room3A, room3A, fx.alice.actorID, "Single Epoch Capture", t0.Add(15*time.Minute), nil)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 4, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $6)`,
		"ev_3a_4_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID, capSingleEpoch.captureID, t0.Add(15*time.Minute))
	fx.mustExec(t, `INSERT INTO room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq)
		VALUES ($1, $2, 10)
		ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = 10`,
		"ep_3a_a1_"+fx.suffix, room3A)

	// t1: Bob removed (leave Bob's AnotherMe stale on epoch 1 to prove AnotherMe cannot bypass Bob's rejoin floor!).
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, room3A, fx.bob.actorID)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 5, 'room.member.removed', $4, $5, '{"kind":"room.member.removed"}'::jsonb, $6)`,
		"ev_3a_5_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID, fx.bob.actorID, t1)

	// t2 (gap): 3 gap captures: (1) starting event <= floor, (2) legacy no starting event, (3) depth-1 thread gap.
	capGapStarting := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_gap_start_"+fx.suffix, room3A, room3A, fx.alice.actorID, "Gap Starting Capture", t2Gap, nil)
	capGapLegacy := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_gap_legacy_"+fx.suffix, room3A, room3A, fx.alice.actorID, "Gap Legacy Capture", t2Gap, nil)
	capGapThread := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_gap_thread_"+fx.suffix, thread3A, room3A, fx.alice.actorID, "Gap Thread Capture", t2Gap, nil)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 6, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $6),
		($7, $2, $8, 2, 'capture.session.changed', $4, $9, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $6)`,
		"ev_3a_6_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID, capGapStarting.captureID, t2Gap,
		"ev_3a_th2_"+fx.suffix, thread3A, capGapThread.captureID)

	// t3: Bob rejoins room3A -> trigger snapshots floor_room_seq=6 on room3A, floor_room_seq=2 on thread3A!
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		room3A, acmeTenant, fx.bob.actorID, fx.alice.actorID, t3Rejoin, "ep_3a_b2_"+fx.suffix)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 7, 'room.member.added', $4, $5, '{"kind":"room.member.added"}'::jsonb, $6)`,
		"ev_3a_7_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID, fx.bob.actorID, t3Rejoin)

	// t4 (post-rejoin): Late finalized events for ALL 3 gap captures land at room_seq > floor!
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 8, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $9),
		($6, $2, $3, 9, 'capture.session.changed', $4, $7, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $9),
		($8, $2, $10, 3, 'capture.session.changed', $4, $11, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $9)`,
		"ev_3a_8_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID, capGapStarting.captureID,
		"ev_3a_9_"+fx.suffix, capGapLegacy.captureID,
		"ev_3a_th3_"+fx.suffix, t4After, thread3A, capGapThread.captureID)

	// Benign Controls in room3A: post-rejoin capture, concurrent BeginCapture skew capture, and ordinary non-capture room doc.
	capPostRejoin := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_post_"+fx.suffix, room3A, room3A, fx.alice.actorID, "Post Rejoin Capture", t4After, nil)
	capConcPost := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_conc_"+fx.suffix, room3A, room3A, fx.alice.actorID, "Concurrent Post Capture", tConcSkew, nil)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 10, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $8),
		($6, $2, $3, 11, 'capture.session.changed', $4, $7, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $8)`,
		"ev_3a_10_"+fx.suffix, acmeTenant, room3A, fx.alice.actorID, capPostRejoin.captureID,
		"ev_3a_11_"+fx.suffix, capConcPost.captureID, t4After)

	ordDocID := "doc_3428s2_ord_" + fx.suffix
	fx.mustExec(t, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ($1, $2, 'Ordinary Room Doc', 'plain_text', $3, 'human', $3, 'human', 'active')`,
		ordDocID, acmeTenant, fx.alice.actorID)
	fx.mustExec(t, `INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		VALUES ('bnd_ord_' || $1, $2, $1, 'room', $3, 'editor', 'active')`, ordDocID, acmeTenant, room3A)

	t.Run("3A_rejoin_gap_and_late_settlement_denied", func(t *testing.T) {
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3A/gap_starting_late_finalized", fx.bob, capGapStarting, false)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3A/gap_legacy_late_finalized", fx.bob, capGapLegacy, false)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3A/gap_thread_late_finalized", fx.bob, capGapThread, false)
	})

	t.Run("Benign_post_rejoin_concurrent_single_epoch_ordinary_and_room_list", func(t *testing.T) {
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "Benign/bob_post_rejoin", fx.bob, capPostRejoin)
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "Benign/bob_concurrent_skew", fx.bob, capConcPost)
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "Benign/alice_single_epoch_01050", fx.alice, capSingleEpoch)

		// Ordinary non-capture doc passes human_can_read_document, resolvers, and HTTP GET /v0/documents/:id.
		var ordCanRead bool
		if err := fx.env.pool.QueryRow(t.Context(), `SELECT memory_source.human_can_read_document($1, $2, $3)`,
			fx.bob.actorID, acmeTenant, ordDocID).Scan(&ordCanRead); err != nil || !ordCanRead {
			t.Errorf("Benign ordinary doc human_can_read_document=%v err=%v want true", ordCanRead, err)
		}
		if st, _, body := fx.env.request(fx.bob.client, http.MethodGet, "/v0/documents/"+ordDocID, nil, ""); st != http.StatusOK {
			t.Errorf("Benign ordinary doc GET /v0/documents/%s status=%d want 200 body=%s", ordDocID, st, string(body))
		}
		// Room document list for rejoined Bob MUST return 200 with ordDocID & post-rejoin docs, excluding gap captures!
		st, _, roomListBody := fx.env.request(fx.bob.client, http.MethodGet, "/v0/rooms/"+room3A+"/documents", nil, "")
		if st != http.StatusOK {
			t.Errorf("Benign rejoined Bob GET /v0/rooms/%s/documents status=%d want 200 body=%s", room3A, st, string(roomListBody))
		} else {
			if !bytes.Contains(roomListBody, []byte(ordDocID)) || !bytes.Contains(roomListBody, []byte(capPostRejoin.transcriptDocID)) {
				t.Errorf("room documents list missing expected docs: %s", string(roomListBody))
			}
			for _, deniedDoc := range []string{capGapStarting.transcriptDocID, capGapLegacy.transcriptDocID, capGapThread.transcriptDocID} {
				if bytes.Contains(roomListBody, []byte(deniedDoc)) {
					t.Errorf("room documents list leaked gap capture doc %s: %s", deniedDoc, string(roomListBody))
				}
			}
		}
	})

	// -------------------------------------------------------------------------
	// Scenario 3B: Voluntary departure (PUT /v0/rooms/:r/participation {"status":"left"})
	// Test BOTH non-creator departed member AND departed shared-room capture creator,
	// with AnotherMe still in room_members.
	// -------------------------------------------------------------------------
	room3B := "rm_3428s2_3b_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Slice2 3B Room', $3, $4)`,
		room3B, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $7, $8),
		($1, $2, $4, 'member', $3, $7, $9),
		($1, $2, $5, 'member', $3, $7, $10),
		($1, $2, $6, 'member', $3, $7, $11)`,
		room3B, acmeTenant, fx.alice.actorID, fx.alice.agentActorID, fx.bob.actorID, fx.bob.agentActorID, t0,
		"ep_3b_a1_"+fx.suffix, "ep_3b_am1_"+fx.suffix, "ep_3b_b1_"+fx.suffix, "ep_3b_bm1_"+fx.suffix)
	cap3BByAlice := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_3b_alice_"+fx.suffix, room3B, room3B, fx.alice.actorID, "3B Alice Capture", t1, nil)
	cap3BByBob := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_3b_bob_"+fx.suffix, room3B, room3B, fx.bob.actorID, "3B Bob Creator Capture", t1, nil)
	if st, _, body := fx.env.request(fx.bob.client, http.MethodPut, "/v0/rooms/"+room3B+"/participation", map[string]any{"status": "left"}, "3b-leave-"+fx.suffix); st != http.StatusOK {
		t.Fatalf("Bob voluntary leave status=%d body=%s", st, string(body))
	}
	t.Run("3B_voluntary_departure_denied", func(t *testing.T) {
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3B/departed_member", fx.bob, cap3BByAlice, false)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3B/departed_shared_creator", fx.bob, cap3BByBob, false)
	})

	// -------------------------------------------------------------------------
	// Scenario 3C: (i) Removed shared-room creator (Bob owns docs, Bob removed;
	// also keep stale AnotherMe row in room_members to prove AnotherMe cannot leak!),
	// (ii) Deleting root room (with active depth-1 thread), (iii) Deleted root room,
	// (iv) Depth-2 grandchild thread, (v) /btw non-owner.
	// -------------------------------------------------------------------------
	room3CRem := "rm_3428s2_3c_rem_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Slice2 3C Removed Creator Room', $3, $4)`,
		room3CRem, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $6, $7),
		($1, $2, $4, 'member', $3, $6, $8),
		($1, $2, $5, 'member', $3, $6, $9)`,
		room3CRem, acmeTenant, fx.alice.actorID, fx.bob.actorID, fx.bob.agentActorID, t0,
		"ep_3c_a_"+fx.suffix, "ep_3c_b_"+fx.suffix, "ep_3c_bm_"+fx.suffix)
	cap3CRemovedCreator := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_3c_remcreator_"+fx.suffix, room3CRem, room3CRem, fx.bob.actorID, "3C Removed Shared Creator", t1, nil)
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, room3CRem, fx.bob.actorID)

	// Deleting root room + depth-1 child thread under deleting root.
	room3CDeleting := "rm_3428s2_3c_del_" + fx.suffix
	thread3CDeleting := "rm_3428s2_3c_del_th_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id, created_at)
		VALUES ($1, $2, 'Slice2 3C Deleting Root', $3, $4, $3, $5)`,
		room3CDeleting, acmeTenant, fx.alice.actorID, t1, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		room3CDeleting, acmeTenant, fx.alice.actorID, fx.alice.agentActorID, t0, "ep_3c_del_a_"+fx.suffix, "ep_3c_del_am_"+fx.suffix)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'delroot', '[{"type":"text","text":"delroot"}]'::jsonb, $5)`,
		"msg_3c_del_"+fx.suffix, acmeTenant, room3CDeleting, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'Slice2 3C Thread Under Deleting Root', $3, $4, $5, $6)`,
		thread3CDeleting, acmeTenant, fx.alice.actorID, room3CDeleting, "msg_3c_del_"+fx.suffix, t0)
	cap3CDeletingRoot := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_3c_delroot_"+fx.suffix, room3CDeleting, room3CDeleting, fx.alice.actorID, "3C Deleting Root Capture", t0, nil)
	cap3CDeletingThread := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_3c_delth_"+fx.suffix, thread3CDeleting, room3CDeleting, fx.alice.actorID, "3C Deleting Thread Capture", t0, nil)

	// Depth-2 grandchild thread: root -> mid -> grandchild (with direct membership on mid & grandchild!).
	room3CRoot := "rm_3428s2_3c_r_" + fx.suffix
	room3CMid := "rm_3428s2_3c_m_" + fx.suffix
	room3CGrand := "rm_3428s2_3c_g_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, '3C Root', $3, $4)`,
		room3CRoot, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'r', '[{"type":"text","text":"r"}]'::jsonb, $5)`,
		"msg_3c_r_"+fx.suffix, acmeTenant, room3CRoot, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, '3C Mid', $3, $4, $5, $6)`,
		room3CMid, acmeTenant, fx.alice.actorID, room3CRoot, "msg_3c_r_"+fx.suffix, t0)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'm', '[{"type":"text","text":"m"}]'::jsonb, $5)`,
		"msg_3c_m_"+fx.suffix, acmeTenant, room3CMid, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, '3C Grandchild', $3, $4, $5, $6)`,
		room3CGrand, acmeTenant, fx.alice.actorID, room3CMid, "msg_3c_m_"+fx.suffix, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $4, 'owner', $4, $5, $6), ($3, $2, $4, 'owner', $4, $5, $7)`,
		room3CMid, acmeTenant, room3CGrand, fx.alice.actorID, t0, "ep_3c_m_"+fx.suffix, "ep_3c_g_"+fx.suffix)
	cap3CGrandchild := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_3c_gc_"+fx.suffix, room3CGrand, room3CGrand, fx.alice.actorID, "3C Depth2 Grandchild", t0, nil)

	t.Run("3C_removed_creator_deleting_root_and_depth2_denied", func(t *testing.T) {
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3C/removed_shared_creator", fx.bob, cap3CRemovedCreator, false)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3C/deleting_root", fx.alice, cap3CDeletingRoot, true)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3C/thread_under_deleting_root", fx.alice, cap3CDeletingThread, true)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3C/depth2_grandchild", fx.alice, cap3CGrandchild, true)
	})

	// -------------------------------------------------------------------------
	// Scenario 3D: Globally hidden capture (capture_sessions.hidden_at IS NOT NULL).
	// Denied even for the active room owner & capture creator Alice!
	// -------------------------------------------------------------------------
	hiddenTime := t1
	cap3DHidden := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_3d_hidden_"+fx.suffix, room3A, room3A, fx.alice.actorID, "3D Globally Hidden Capture", t4After, &hiddenTime)
	t.Run("3D_globally_hidden_capture_denied", func(t *testing.T) {
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3D/globally_hidden_owner", fx.alice, cap3DHidden, true)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "3D/globally_hidden_member", fx.bob, cap3DHidden, true)
	})

	// -------------------------------------------------------------------------
	// Scenario 5: Suspended enterprise member (actor_id NULL and actor_id SET).
	// -------------------------------------------------------------------------
	roomEnt := "rm_3428s2_ent_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Slice2 Ent Room', $3, $4)`,
		roomEnt, acmeTenant, fx.carol.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomEnt, acmeTenant, fx.carol.actorID, fx.carol.agentActorID, t0, "ep_ent_c_"+fx.suffix, "ep_ent_cm_"+fx.suffix)
	capEnt := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_ent_"+fx.suffix, roomEnt, roomEnt, fx.carol.actorID, "Enterprise Carol Capture", t1, nil)
	orgID := "org_3428s2_" + fx.suffix
	memCarolID := "em_3428s2_carol_" + fx.suffix
	fx.mustExec(t, `INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status) VALUES ($1, $2, $3, 'Org 3428S2', 'active')`,
		orgID, acmeTenant, "org-3428s2-"+fx.suffix)
	fx.mustExec(t, `INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, $4, NULL, 'member', 'suspended', false)`,
		memCarolID, orgID, acmeTenant, fx.carol.accountID)

	t.Run("Suspended_enterprise_member_denied", func(t *testing.T) {
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "Enterprise/suspended_actor_id_NULL", fx.carol, capEnt, false)
		fx.mustExec(t, `UPDATE enterprise_memberships SET actor_id = $2 WHERE id = $1`, memCarolID, fx.carol.actorID)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "Enterprise/suspended_actor_id_SET", fx.carol, capEnt, false)
	})

	// -------------------------------------------------------------------------
	// Benign Control (iv): Personal room owner non-hidden capture passes ALL 5 surfaces!
	// -------------------------------------------------------------------------
	capPersonal := fx.seedFinalizedCaptureWithDocs(t, "cap_3428s2_personal_"+fx.suffix, fx.alice.directRoomID, fx.alice.directRoomID, fx.alice.actorID, "Personal Direct Capture", t4After, nil)
	t.Run("Benign_personal_room_owner_passes", func(t *testing.T) {
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "Benign/personal_direct_owner", fx.alice, capPersonal)
	})
}

type slice2ExplainNode struct {
	NodeType          string              `json:"Node Type"`
	RelationName      string              `json:"Relation Name"`
	IndexName         string              `json:"Index Name"`
	TempReadBlocks    int64               `json:"Temp Read Blocks"`
	TempWrittenBlocks int64               `json:"Temp Written Blocks"`
	Plans             []slice2ExplainNode `json:"Plans"`
}

type slice2ExplainEnvelope struct {
	Plan          slice2ExplainNode `json:"Plan"`
	ExecutionTime float64           `json:"Execution Time"`
}

func walkSlice2ExplainNodes(n slice2ExplainNode, fn func(slice2ExplainNode)) {
	fn(n)
	for _, c := range n.Plans {
		walkSlice2ExplainNodes(c, fn)
	}
}

func loadSlice2CompiledSQLCConst(t *testing.T, relFile, constName string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "internal", "store", relFile))
	if err != nil {
		t.Fatalf("read %s: %v", relFile, err)
	}
	marker := "const " + constName + " = `"
	start := strings.Index(string(raw), marker)
	if start < 0 {
		t.Fatalf("const %s not found in %s", constName, relFile)
	}
	rest := string(raw)[start+len(marker):]
	end := strings.IndexByte(rest, '`')
	if end < 0 {
		t.Fatalf("unterminated const %s in %s", constName, relFile)
	}
	return strings.TrimSpace(rest[:end])
}

// TestSecurity3428Slice2PG17ExplainZeroTempSpills verifies 0 temp spills
// (TempReadBlocks=0, TempWrittenBlocks=0) under all 3 PostgreSQL 17
// plan_cache_mode settings (force_custom_plan, force_generic_plan, auto warm)
// across every modified view, function, and sqlc query in #3428 Slice 2.
func TestSecurity3428Slice2PG17ExplainZeroTempSpills(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)

	// Confirm the 3 lean partial indexes from migration 01060 exist in pg_indexes.
	for _, idxName := range []string{
		"idx_capture_sessions_transcript_document_id",
		"idx_capture_sessions_document_id",
		"idx_capture_sessions_source_audio_document_id",
	} {
		var exists bool
		if err := fx.env.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'capture_sessions' AND indexname = $1)`, idxName).Scan(&exists); err != nil || !exists {
			t.Fatalf("expected index %s on public.capture_sessions (exists=%v err=%v)", idxName, exists, err)
		}
	}

	roomID := "rm_3428s2_ex_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Explain Room', $3, $4)`,
		roomID, acmeTenant, fx.alice.actorID, now.Add(-6*time.Hour))
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $6, $7),
		($1, $2, $4, 'member', $3, $6, $8),
		($1, $2, $5, 'member', $3, $6, $9)`,
		roomID, acmeTenant, fx.alice.actorID, fx.bob.actorID, fx.bob.agentActorID, now.Add(-6*time.Hour),
		"ep_ex_a_"+fx.suffix, "ep_ex_b1_"+fx.suffix, "ep_ex_bm1_"+fx.suffix)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $6),
		($5, $2, $3, 2, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $8)`,
		"ev_ex_1_"+fx.suffix, acmeTenant, roomID, fx.alice.actorID,
		"ev_ex_2_"+fx.suffix, now.Add(-6*time.Hour), fx.bob.actorID, now.Add(-5*time.Hour))
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomID, fx.bob.actorID)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomID, acmeTenant, fx.bob.actorID, fx.alice.actorID, now.Add(-3*time.Hour), "ep_ex_b2_"+fx.suffix)

	var lastArt slice2CaptureArtifact
	for i := 0; i < 40; i++ {
		ts := now.Add(time.Duration(-4+i/10) * time.Hour)
		art := fx.seedFinalizedCaptureWithDocs(t, fmt.Sprintf("cap_3428s2_ex_%d_%s", i, fx.suffix), roomID, roomID, fx.alice.actorID, fmt.Sprintf("Explain Cap %d", i), ts, nil)
		fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
			VALUES ($1, $2, $3, $4, 'capture.session.changed', $5, $6, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $7)`,
			fmt.Sprintf("ev_ex_cap_%d_%s", i, fx.suffix), acmeTenant, roomID, int64(3+i), fx.alice.actorID, art.captureID, ts)
		lastArt = art
	}
	fx.mustExec(t, `ANALYZE`)

	conn, err := fx.env.pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	largeArrSQL := "ARRAY['" + strings.Join(makeLargeIDArray(lastArt.transcriptDocID), "','") + "']::text[]"
	resolveStrictSQL := loadSlice2CompiledSQLCConst(t, "document_human_access.sql.go", "resolveHumanDocumentAccessV2Strict")
	getEffectiveOneSQL := loadSlice2CompiledSQLCConst(t, "document_human_access.sql.go", "getEffectiveDocumentForHuman")
	getEffectiveManySQL := loadSlice2CompiledSQLCConst(t, "document_human_access.sql.go", "getEffectiveDocumentsForHuman")
	listRoomDocsSQL := loadSlice2CompiledSQLCConst(t, "document_room_access.sql.go", "listRoomDocumentIDsForHuman")

	cases := []struct {
		name               string
		sql                string
		args               string
		expectCaptureIndex bool
	}{
		{
			name: "finalized_meetings_with_human_can_read",
			sql: `SELECT id, room_id, started_at, updated_at, recording_document_id, transcript_document_id, title
			      FROM memory_source.finalized_meetings
			      WHERE tenant_id = $1
			        AND memory_source.human_can_read_document($2, tenant_id, recording_document_id)
			        AND memory_source.human_can_read_document($2, tenant_id, transcript_document_id)
			      ORDER BY started_at DESC, id`,
			args: fmt.Sprintf("'%s','%s'", acmeTenant, fx.bob.actorID),
		},
		{
			name: "subject_recordings_by_agent",
			sql:  `SELECT capture_id, room_id, document_id, title FROM memory_source.subject_recordings WHERE agent_management_id = $1 ORDER BY ready_at, capture_id`,
			args: fmt.Sprintf("'%s'", fx.bob.agentManagementID),
		},
		{
			name: "meeting_summary_inputs_collector",
			sql: `SELECT capture_id, tenant_id, room_id, document_id, title, custom_vocabulary, summary_output_language
			      FROM memory_source.meeting_summary_inputs
			      WHERE agent_management_id = $1 AND ($2::text IS NULL OR capture_id = $2)
			      ORDER BY ready_at, capture_id`,
			args: fmt.Sprintf("'%s',NULL::text", fx.bob.agentManagementID),
		},
		{
			name: "human_can_read_document_transcript",
			sql:  `SELECT memory_source.human_can_read_document($1, $2, $3)`,
			args: fmt.Sprintf("'%s','%s','%s'", fx.bob.actorID, acmeTenant, lastArt.transcriptDocID),
		},
		{
			name:               "resolve_human_document_access_v2_transcript",
			sql:                `SELECT * FROM public.resolve_human_document_access_v2($1, $2)`,
			args:               fmt.Sprintf("'%s','%s'", fx.bob.accountID, lastArt.transcriptDocID),
			expectCaptureIndex: true,
		},
		{
			name: "resolve_human_documents_access_v2_null",
			sql:  `SELECT * FROM public.resolve_human_documents_access_v2($1)`,
			args: fmt.Sprintf("'%s'", fx.bob.accountID),
		},
		{
			name: "resolve_human_documents_access_v2_small",
			sql:  `SELECT * FROM public.resolve_human_documents_access_v2($1, $2::text[])`,
			args: fmt.Sprintf("'%s',ARRAY['%s']::text[]", fx.bob.accountID, lastArt.transcriptDocID),
		},
		{
			name: "resolve_human_documents_access_v2_large",
			sql:  `SELECT * FROM public.resolve_human_documents_access_v2($1, $2::text[])`,
			args: fmt.Sprintf("'%s',%s", fx.bob.accountID, largeArrSQL),
		},
		{
			name:               "ResolveHumanDocumentAccessV2Strict_sqlc",
			sql:                resolveStrictSQL,
			args:               fmt.Sprintf("'%s','%s'", fx.bob.accountID, lastArt.transcriptDocID),
			expectCaptureIndex: true,
		},
		{
			name:               "GetEffectiveDocumentForHuman_sqlc",
			sql:                getEffectiveOneSQL,
			args:               fmt.Sprintf("'%s','%s'", fx.bob.accountID, lastArt.transcriptDocID),
			expectCaptureIndex: true,
		},
		{
			name: "GetEffectiveDocumentsForHuman_sqlc",
			sql:  getEffectiveManySQL,
			args: fmt.Sprintf("ARRAY['%s']::text[],'%s'", lastArt.transcriptDocID, fx.bob.accountID),
		},
		{
			name: "ListRoomDocumentIDsForHuman_sqlc",
			sql:  listRoomDocsSQL,
			args: fmt.Sprintf("false,now(),'',50,'%s','%s'", fx.bob.accountID, roomID),
		},
	}

	modes := []struct {
		name    string
		mode    string
		warmups int
	}{
		{"force_custom", "force_custom_plan", 0},
		{"force_generic", "force_generic_plan", 0},
		{"auto_warm", "auto", 7},
	}

	for i, tc := range cases {
		for j, pm := range modes {
			stmt := fmt.Sprintf("s3428_s2_ex_%d_%d", i, j)
			if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+pm.mode, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("SET plan_cache_mode: %v", err)
			}
			if _, err := conn.Exec(ctx, "PREPARE "+stmt+" AS "+tc.sql, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("PREPARE %s (%s): %v", tc.name, pm.mode, err)
			}
			execSQL := "EXECUTE " + stmt + "(" + tc.args + ")"
			for w := 0; w < pm.warmups; w++ {
				rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
				if err != nil {
					t.Fatalf("warmup %s (%s): %v", tc.name, pm.mode, err)
				}
				for rows.Next() {
				}
				rows.Close()
			}
			var raw []byte
			explainErr := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw)
			_, _ = conn.Exec(ctx, "DEALLOCATE "+stmt, pgx.QueryExecModeSimpleProtocol)
			if explainErr != nil {
				t.Fatalf("EXPLAIN %s (%s): %v", tc.name, pm.mode, explainErr)
			}
			var envs []slice2ExplainEnvelope
			if err := json.Unmarshal(raw, &envs); err != nil || len(envs) != 1 {
				t.Fatalf("unmarshal EXPLAIN %s (%s): %v", tc.name, pm.mode, err)
			}
			var tempRead, tempWritten int64
			walkSlice2ExplainNodes(envs[0].Plan, func(n slice2ExplainNode) {
				tempRead += n.TempReadBlocks
				tempWritten += n.TempWrittenBlocks
			})
			if tempRead != 0 || tempWritten != 0 {
				t.Fatalf("EXPLAIN %s [%s] temp spill: read=%d written=%d\n%s", tc.name, pm.name, tempRead, tempWritten, string(raw))
			}
			t.Logf("EXPLAIN %-45s [%-13s]: exec=%.3fms temp_read=0 temp_written=0", tc.name, pm.name, envs[0].ExecutionTime)
		}
	}

	// Verify PG17's planner can use all 3 partial indexes on capture_sessions
	// (eliminating seq scans at scale) for single-document capture-gate lookups.
	if _, err := conn.Exec(ctx, "SET enable_seqscan = off; SET plan_cache_mode = force_custom_plan", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("SET enable_seqscan=off: %v", err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "RESET enable_seqscan; RESET plan_cache_mode", pgx.QueryExecModeSimpleProtocol)
	}()
	for _, tc := range cases {
		if !tc.expectCaptureIndex {
			continue
		}
		stmt := "s3428_s2_idx_" + strings.ToLower(tc.name)
		if _, err := conn.Exec(ctx, "PREPARE "+stmt+" AS "+tc.sql, pgx.QueryExecModeSimpleProtocol); err != nil {
			t.Fatalf("PREPARE idx check %s: %v", tc.name, err)
		}
		var raw []byte
		explainErr := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE "+stmt+"("+tc.args+")", pgx.QueryExecModeSimpleProtocol).Scan(&raw)
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmt, pgx.QueryExecModeSimpleProtocol)
		if explainErr != nil {
			t.Fatalf("EXPLAIN idx check %s: %v", tc.name, explainErr)
		}
		var envs []slice2ExplainEnvelope
		if err := json.Unmarshal(raw, &envs); err != nil || len(envs) != 1 {
			t.Fatalf("unmarshal idx EXPLAIN %s: %v", tc.name, err)
		}
		seenIndexes := map[string]bool{}
		walkSlice2ExplainNodes(envs[0].Plan, func(n slice2ExplainNode) {
			if strings.HasPrefix(n.IndexName, "idx_capture_sessions_") {
				seenIndexes[n.IndexName] = true
			}
		})
		for _, wantIdx := range []string{
			"idx_capture_sessions_transcript_document_id",
			"idx_capture_sessions_document_id",
			"idx_capture_sessions_source_audio_document_id",
		} {
			if !seenIndexes[wantIdx] {
				t.Errorf("EXPLAIN (enable_seqscan=off) %s did not select %s (seen=%v)\n%s", tc.name, wantIdx, seenIndexes, string(raw))
			}
		}
		t.Logf("INDEX-PROOF %-45s: selected all 3 capture_sessions partial indexes (exec=%.3fms)", tc.name, envs[0].ExecutionTime)
	}
}
