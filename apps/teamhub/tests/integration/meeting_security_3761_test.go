package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type spyPreBriefSynth3761 struct {
	calls atomic.Int32
}

func (s *spyPreBriefSynth3761) SynthesizePreBrief(_ context.Context, _ meetingworkspace.PreBriefSynthesisRequest) (meetingworkspace.PreBriefSynthesisOutput, error) {
	s.calls.Add(1)
	return meetingworkspace.PreBriefSynthesisOutput{
		Headline:        "Should Never Run For Suspended Actor",
		Sections:        []meetingworkspace.PreBriefSection{{Heading: "S", Bullets: []string{"B"}}},
		SuggestedAgenda: []string{"A"},
		ModelName:       "spy-local",
	}, nil
}

// TestMeetingSecurity3761EndToEndHTTPAndPostgres verifies P1-1, P1-2A, P1-2B,
// P1-3A, P1-3B, P1-6A, P2-3, and P2-4 end-to-end over real HTTP + PG17.
func TestMeetingSecurity3761EndToEndHTTPAndPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, application := newSlice2LifecycleEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	var preBriefSpy spyPreBriefSynth3761
	var sttCalls atomic.Int32
	application.SetMeetingLifecycleTestHooksForTest(app.MeetingLifecycleTestHooks{
		PreBriefLocalSynthesizer: &preBriefSpy,
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, SpeakerID: "spk_1", Text: "Clean HTTP retranscribe."}},
			}, nil
		},
	})

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id FROM actors WHERE tenant_id = $1 AND account_id = 'account_alice' AND kind = 'human'
	`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const bobActorID = "actor_acme_bob"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 16<<20)
	if err != nil {
		t.Fatal(err)
	}
	putWAV := func(key string, marker byte, seconds int) (int64, string) {
		t.Helper()
		pcm := bytes.Repeat([]byte{marker, 0x00}, seconds*meetingworkspace.ExportAudioSampleRate)
		wav := meetingworkspace.EncodePCM16WAV(pcm, meetingworkspace.ExportAudioSampleRate, 1)
		sum := sha256.Sum256(wav)
		if _, _, putErr := objects.PutIfAbsent(ctx, key, bytes.NewReader(wav), int64(len(wav)), sum); putErr != nil {
			t.Fatal(putErr)
		}
		return int64(len(wav)), hex.EncodeToString(sum[:])
	}

	const (
		roomID     = "rm_sec3761_http"
		seriesID   = "cal_sec3761_http"
		meetingID  = "cap_sec3761_http_main"
		bobContID  = "cap_sec3761_http_bob_cont"
		seg0Key    = "object_91919191919191919191919191919101"
		bobContKey = "object_91919191919191919191919191919102"
	)
	seg0Size, seg0Hex := putWAV(seg0Key, 0x11, 20)
	bobSize, bobHex := putWAV(bobContKey, 0x22, 15)

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Sec 3761 Room', $3)`, roomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, now() - interval '2 days', 'ep_3761_a'),
		       ($1, $2, $4, 'member', $3, now() - interval '2 days', 'ep_3761_b')
	`, roomID, acmeTenant, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ('vs_3761_main', $1, $2, $3, 'closed', 'hardware_control', 'pr-3761-m', 'pi-3761-m', now() - interval '1 hour'),
		       ('vs_3761_bob', $1, $2, $4, 'closed', 'hardware_control', 'pr-3761-b', 'pi-3761-b', now() - interval '1 hour')
	`, acmeTenant, roomID, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ('doc_3761_tr', $1, 'Transcript', 'markdown', $2, 'human', $2, 'human', 'active'),
		       ('doc_3761_seg0', $1, 'seg0.wav', 'file', $2, 'human', $2, 'human', 'active'),
		       ('doc_3761_bob_tr', $1, 'Bob Tr', 'markdown', $3, 'human', $3, 'human', 'active'),
		       ('doc_3761_bob_aud', $1, 'bob.wav', 'file', $3, 'human', $3, 'human', 'active')
	`, acmeTenant, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
		) VALUES
			('dver_3761_tr', $1, 'doc_3761_tr', 1, 'tr.md', 'markdown', 'text/markdown', 32, repeat('a', 64), 'object_99999999999999999999999999999901', 'ordinary_upload', $2),
			('dver_3761_seg0', $1, 'doc_3761_seg0', 1, 'seg0.wav', 'file', 'audio/wav', $4, $5, $6, 'ordinary_upload', $2),
			('dver_3761_bob_tr', $1, 'doc_3761_bob_tr', 1, 'btr.md', 'markdown', 'text/markdown', 32, repeat('b', 64), 'object_99999999999999999999999999999902', 'ordinary_upload', $3),
			('dver_3761_bob_aud', $1, 'doc_3761_bob_aud', 1, 'bob.wav', 'file', 'audio/wav', $7, $8, $9, 'ordinary_upload', $3)
	`, acmeTenant, aliceActorID, bobActorID, seg0Size, seg0Hex, seg0Key, bobSize, bobHex, bobContKey)
	mustExec(`
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES ('dcb_3761_seg0', $1, 'doc_3761_seg0', 'room', $2, 'active'),
		       ('dcb_3761_bob_aud', $1, 'doc_3761_bob_aud', 'room', $2, 'active')
	`, acmeTenant, roomID)
	mustExec(`
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			calendar_series_id, base_timeline_duration_ms, requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			source_audio_document_id, source_audio_document_version_id,
			transcript_document_id, transcript_document_version_id, created_at, updated_at
		) VALUES
			($1, $2, $3, $4, 'finalized', 'vs_3761_main', $6, 20000, 0, 0, 20000, 'doc_3761_seg0', 'dver_3761_seg0', 'doc_3761_tr', 'dver_3761_tr', now() - interval '1 hour', now() - interval '1 hour'),
			($5, $2, $3, $7, 'finalized', 'vs_3761_bob', NULL, 15000, 0, 0, 15000, 'doc_3761_bob_aud', 'dver_3761_bob_aud', 'doc_3761_bob_tr', 'dver_3761_bob_tr', now() - interval '1 hour', now() - interval '1 hour')
	`, meetingID, acmeTenant, roomID, aliceActorID, bobContID, seriesID, bobActorID)
	mustExec(`
		INSERT INTO voice_transcript_segments(id, event_id, voice_session_id, capture_session_id, media_epoch, lane, start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, seq)
		VALUES ('vseg_3761_0', 'ev_3761_0', 'vs_3761_main', $1, 0, 'live', 1000, 5000, 'Initial meeting line.', 'initial meeting line.', 'speech', 'spk_1', nextval('public.voice_transcript_segment_seq'))
	`, meetingID)

	// P1-1 HTTP: int64 overflow payload on POST /audio-export MUST return 400 INVALID_REQUEST!
	ranges := make([]map[string]any, 0, 183)
	ranges = append(ranges,
		map[string]any{"start_offset_ms": 0, "end_offset_ms": 1},
		map[string]any{"start_offset_ms": 0, "end_offset_ms": math.MaxInt64},
	)
	for range 181 {
		ranges = append(ranges, map[string]any{"start_offset_ms": 0, "end_offset_ms": 10000})
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/audio-export", map[string]any{
		"ranges": ranges,
	}, ""); status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_REQUEST") {
		t.Fatalf("P1-1 HTTP overflow expected 400 INVALID_REQUEST, got status=%d body=%s", status, body)
	}

	// P1-3A & P1-3B HTTP: oversized duration_ms and near-MaxInt64 utterance offsets MUST return 400 INVALID_REQUEST!
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{
		"complete":    true,
		"duration_ms": int64(5_000_000_000_000_000_000),
	}, "http-3761-p1-3a"); status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_REQUEST") {
		t.Fatalf("P1-3A HTTP expected 400 INVALID_REQUEST, got status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{
		"complete": true,
		"transcript_segments": []map[string]any{
			{"start_offset_ms": int64(math.MaxInt64 - 10), "end_offset_ms": int64(math.MaxInt64), "text": "overflow"},
		},
	}, "http-3761-p1-3b"); status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_REQUEST") {
		t.Fatalf("P1-3B HTTP expected 400 INVALID_REQUEST, got status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID, nil, ""); status != http.StatusOK {
		t.Fatalf("GET series after P1-3 rejections got status=%d body=%s", status, body)
	}

	// P2-3 HTTP: non-creator Bob cannot overwrite shared calendar_series_id via PUT /meetings/{id}/series!
	if status, _, body := env.request(bob, http.MethodPut, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/series", map[string]any{
		"calendar_series_id": "cal_bob_hijacked",
	}, ""); status != http.StatusForbidden {
		t.Fatalf("P2-3 HTTP non-creator PUT /series expected 403, got status=%d body=%s", status, body)
	}

	// P1-2A HTTP: Alice starts segment -> Bob tries to complete Alice's segment -> 403 FORBIDDEN; Alice completes cleanly!
	status, _, startBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{
		"complete": false,
	}, "http-3761-p1-2a-start")
	if status != http.StatusOK {
		t.Fatalf("Alice resume start status=%d body=%s", status, startBody)
	}
	var startRes httpapi.ResumeMeetingCaptureResult
	if err := json.Unmarshal(startBody, &startRes); err != nil {
		t.Fatal(err)
	}
	if status, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture/"+startRes.Segment.SegmentId+"/complete", map[string]any{
		"transcript_segments": []map[string]any{{"start_offset_ms": 1000, "end_offset_ms": 3000, "speaker_id": "spk_1", "text": "BOB_HTTP_FORGERY"}},
	}, "http-3761-p1-2a-bob-hijack"); status != http.StatusForbidden {
		t.Fatalf("P1-2A HTTP hijack expected 403, got status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture/"+startRes.Segment.SegmentId+"/complete", map[string]any{
		"continuation_capture_session_id": bobContID,
		"duration_ms":                     15000,
		"transcript_segments":             []map[string]any{{"start_offset_ms": 1000, "end_offset_ms": 4000, "speaker_id": "spk_2", "text": "Authentic resumed line."}},
	}, "http-3761-p1-2a-alice-comp"); status != http.StatusOK {
		t.Fatalf("Alice complete status=%d body=%s", status, body)
	}

	// P1-2B + P2-4 HTTP: Alice sets dont_save, Bob keeps forever and tries to start a stray complete:false segment ->
	// non-creator Bob is rejected with 403 FORBIDDEN, AND even with a legacy non-creator recording row in DB,
	// sweep STILL deletes Alice's seg 0 audio (404 on document version download!), while retained seg 1 exports 200 OK!
	mustExec(`
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ('account_alice', $1, 'dont_save'), ('account_bob', $1, 'forever')
		ON CONFLICT (account_id, tenant_id) DO UPDATE SET audio_retention_policy = EXCLUDED.audio_retention_policy
	`, acmeTenant)
	if status, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{
		"complete": false,
	}, "http-3761-p1-2b-bob-sabotage"); status != http.StatusForbidden {
		t.Fatalf("non-creator Bob sabotage start expected 403, got status=%d body=%s", status, body)
	}
	mustExec(`
		INSERT INTO meeting_capture_segments(
			id, tenant_id, owner_actor_id, meeting_capture_session_id, segment_index,
			status, timeline_offset_ms, duration_ms, transcript_segments, started_at, updated_at
		) VALUES (
			'mcseg_legacy_http_2b', $1, $2, $3, 2, 'recording', 35000, 0, '[]'::jsonb, now(), now()
		)
	`, acmeTenant, bobActorID, meetingID)
	rep, sweepErr := application.SweepMeetingAudioRetentionAtForTest(ctx, time.Now().UTC())
	if sweepErr != nil || rep.Deleted < 1 {
		t.Fatalf("P1-2B HTTP sweep failed: rep=%+v err=%v", rep, sweepErr)
	}
	// Swept seg 0 audio document version download MUST return 404 NOT_FOUND (not 503)!
	if status, _, body := env.request(alice, http.MethodGet, "/v0/document-versions/dver_3761_seg0/content", nil, ""); status != http.StatusNotFound {
		t.Fatalf("P2-4 HTTP deleted audio download expected 404, got status=%d body=%s", status, body)
	}
	// Audio retention status reconciles audio_retained=true with retained_segment_count=1.
	status, _, arBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/audio-retention", nil, "")
	var arStatus httpapi.MeetingAudioRetentionStatus
	if status != http.StatusOK || json.Unmarshal(arBody, &arStatus) != nil || !arStatus.AudioRetained || arStatus.RetainedSegmentCount != 1 {
		t.Fatalf("P2-4 HTTP audio-retention expected audio_retained=true count=1, got status=%d body=%s", status, arBody)
	}
	// Retained seg 1 [20s, 30s) exports 200 OK even though seg 0 was swept!
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/audio-export", map[string]any{
		"ranges": []map[string]any{{"start_offset_ms": 20000, "end_offset_ms": 30000}},
	}, ""); status != http.StatusOK {
		t.Fatalf("P2-4 HTTP export retained seg 1 expected 200, got status=%d body=%s", status, body)
	}

	// P1-6A HTTP: Suspend Bob via enterprise_memberships (using mismatched account_id so the request reaches
	// GeneratePreMeetingBrief directly rather than stopping at session middleware!) -> 403 FORBIDDEN, 0 LLM calls!
	mustExec(`
		INSERT INTO personal_wikis(id, tenant_id, owner_actor_id) VALUES ('wiki_3761_bob', $1, $2)
		ON CONFLICT DO NOTHING
	`, acmeTenant, bobActorID)
	mustExec(`
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ('doc_3761_bob_wiki', $1, 'Bob Contact', 'markdown', $2, 'human', $2, 'human', 'active')
	`, acmeTenant, bobActorID)
	mustExec(`
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, wiki_id, status, role)
		VALUES ('bind_doc_3761_bob_wiki', $1, 'doc_3761_bob_wiki', 'wiki_page', 'wiki_3761_bob', 'active', 'viewer')
	`, acmeTenant)
	mustExec(`INSERT INTO document_wiki_pages(tenant_id, wiki_id, page_key, document_id) VALUES ($1, 'wiki_3761_bob', 'contacts/bob-contact.md', 'doc_3761_bob_wiki')`, acmeTenant)
	mustExec(`
		INSERT INTO document_texts(document_id, tenant_id, source_kind, source_id, status, search_text, markdown, markdown_sha256)
		VALUES ('doc_3761_bob_wiki', $1, 'native_body', 'seq:1', 'ready', 'BOB_SECRET_WIKI_4A', 'BOB_SECRET_WIKI_4A', repeat('b', 64))
	`, acmeTenant)
	mustExec(`
		INSERT INTO accounts(id, email, password_hash) VALUES ('account_3761_other', 'other3761@example.com', 'hash')
		ON CONFLICT (id) DO NOTHING
	`)
	mustExec(`
		INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name)
		VALUES ('org_3761_http', $1, 'org-3761-http', 'Sec 3761 HTTP Org')
		ON CONFLICT (tenant_id) DO NOTHING
	`, acmeTenant)
	mustExec(`
		INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status)
		VALUES ('em_3761_bob_susp', (SELECT id FROM enterprise_organizations WHERE tenant_id=$1), $1, 'account_3761_other', $2, 'member', 'suspended')
		ON CONFLICT DO NOTHING
	`, acmeTenant, bobActorID)
	status, _, preBriefBody := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", map[string]any{
		"calendar_series_id": seriesID,
		"attendees":          []string{"Bob Contact"},
		"local_only":         true,
	}, "")
	if status != http.StatusForbidden {
		t.Fatalf("P1-6A HTTP suspended fresh pre-brief expected 403, got status=%d body=%s", status, preBriefBody)
	}
	if preBriefSpy.calls.Load() != 0 {
		t.Fatalf("P1-6A HTTP suspended pre-brief invoked LLM %d times, want 0", preBriefSpy.calls.Load())
	}
	// Probe C3 over HTTP: same actor_id-scoped suspended Bob MUST ALSO be rejected by AuthorizeMeetingWorkspaceCapture (GET /memo -> 404)!
	if status, _, memoBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+meetingID+"/memo", nil, ""); status != http.StatusNotFound {
		t.Fatalf("P1-6B Probe C3 HTTP expected 404 for actor_id-suspended Bob on GET /memo, got status=%d body=%s", status, memoBody)
	}
}

// TestMeetingSecurity3799EndToEndHTTPAndPostgres verifies P1-A (HTTP /uploads ->
// /resume-capture -> /audio-export HLS demuxer exfiltration lockout + real audio
// format export), P1-B (non-creator zero-audio complete:true 403), and P1-C
// (cyclic continuation capA <-> capB HTTP 400 rejection) over real HTTP + PG17.
func TestMeetingSecurity3799EndToEndHTTPAndPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, application := newSlice2LifecycleEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	var sttCalls atomic.Int32
	application.SetMeetingLifecycleTestHooksForTest(app.MeetingLifecycleTestHooks{
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, SpeakerID: "spk_1", Text: "Authentic HTTP retranscribe."}},
			}, nil
		},
	})

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id FROM actors WHERE tenant_id = $1 AND account_id = 'account_alice' AND kind = 'human'
	`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const bobActorID = "actor_acme_bob"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 16<<20)
	if err != nil {
		t.Fatal(err)
	}
	putWAV := func(key string, marker byte, seconds int) (int64, string) {
		t.Helper()
		pcm := bytes.Repeat([]byte{marker, 0x00}, seconds*meetingworkspace.ExportAudioSampleRate)
		wav := meetingworkspace.EncodePCM16WAV(pcm, meetingworkspace.ExportAudioSampleRate, 1)
		sum := sha256.Sum256(wav)
		if _, _, putErr := objects.PutIfAbsent(ctx, key, bytes.NewReader(wav), int64(len(wav)), sum); putErr != nil {
			t.Fatal(putErr)
		}
		return int64(len(wav)), hex.EncodeToString(sum[:])
	}

	const (
		roomID      = "rm_sec3799_http"
		capAliceA   = "cap_sec3799_http_a"
		capBobB     = "cap_sec3799_http_b"
		capHLS      = "cap_sec3799_http_hls"
		capLegit    = "cap_sec3799_http_legit"
		keyAliceA   = "object_e1e1e1e1e1e1e1e1e1e1e1e1e1e1e101"
		keyBobB     = "object_e1e1e1e1e1e1e1e1e1e1e1e1e1e1e102"
		keyHLSBase  = "object_e1e1e1e1e1e1e1e1e1e1e1e1e1e1e103"
		keyLegitBas = "object_e1e1e1e1e1e1e1e1e1e1e1e1e1e1e104"
	)
	szA, hexA := putWAV(keyAliceA, 0x11, 10)
	szB, hexB := putWAV(keyBobB, 0x22, 10)
	szH, hexH := putWAV(keyHLSBase, 0x33, 5)
	szL, hexL := putWAV(keyLegitBas, 0x44, 5)

	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Sec 3799 Room', $3)`, roomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, now() - interval '2 days', 'ep_3799_a'),
		       ($1, $2, $4, 'member', $3, now() - interval '2 days', 'ep_3799_b')
	`, roomID, acmeTenant, aliceActorID, bobActorID)

	seedCap := func(capID, vsID, creatorAct, objKey, objHex string, objSize, durMS int64) {
		t.Helper()
		trDoc := "doc_tr_" + capID
		trVer := "dver_tr_" + capID
		audDoc := "doc_aud_" + capID
		audVer := "dver_aud_" + capID
		mustExec(`
			INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
			VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', 'pr-' || $1, 'pi-' || $1, now() - interval '1 hour')
		`, vsID, acmeTenant, roomID, creatorAct)
		mustExec(`
			INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
			VALUES ($1, $3, 'Tr', 'markdown', $4, 'human', $4, 'human', 'active'),
			       ($2, $3, 'Aud', 'file', $4, 'human', $4, 'human', 'active')
		`, trDoc, audDoc, acmeTenant, creatorAct)
		mustExec(`
			INSERT INTO document_versions(
				id, tenant_id, document_id, version_number, filename, representation_format,
				media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
			) VALUES
				($1, $5, $3, 1, 'tr.md', 'markdown', 'text/markdown', 16, repeat('a', 64), 'object_f9' || lpad(substr(md5($1), 1, 30), 30, '0'), 'ordinary_upload', $6),
				($2, $5, $4, 1, 'aud.wav', 'file', 'audio/wav', $7, $8, $9, 'ordinary_upload', $6)
		`, trVer, audVer, trDoc, audDoc, acmeTenant, creatorAct, objSize, objHex, objKey)
		mustExec(`
			INSERT INTO capture_sessions(
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				base_timeline_duration_ms, requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
				source_audio_document_id, source_audio_document_version_id,
				transcript_document_id, transcript_document_version_id, created_at, updated_at
			) VALUES (
				$1, $2, $3, $4, 'finalized', $5,
				$6, 0, 0, $6,
				$7, $8, $9, $10, now() - interval '1 hour', now() - interval '1 hour'
			)
		`, capID, acmeTenant, roomID, creatorAct, vsID, durMS, audDoc, audVer, trDoc, trVer)
		mustExec(`
			INSERT INTO voice_transcript_segments(id, event_id, voice_session_id, capture_session_id, media_epoch, lane, start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, seq)
			VALUES ('vseg_' || $1, 'ev_' || $1, $2, $1, 0, 'live', 1000, 4000, 'Authentic original line.', 'authentic original line.', 'speech', 'spk_1', nextval('public.voice_transcript_segment_seq'))
		`, capID, vsID)
	}
	seedCap(capAliceA, "vs_3799_a", aliceActorID, keyAliceA, hexA, szA, 10_000)
	seedCap(capBobB, "vs_3799_b", bobActorID, keyBobB, hexB, szB, 10_000)
	seedCap(capHLS, "vs_3799_hls", aliceActorID, keyHLSBase, hexH, szH, 5_000)
	seedCap(capLegit, "vs_3799_legit", aliceActorID, keyLegitBas, hexL, szL, 5_000)

	// 1. P1-B HTTP: Non-creator Bob calling POST /resume-capture with complete:true,
	// zero audio, forged transcript, and 24h duration_ms MUST return 403 FORBIDDEN.
	if status, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capAliceA+"/resume-capture", map[string]any{
		"complete":    true,
		"duration_ms": meetingworkspace.MaxContinuationSegmentDurationMS,
		"transcript_segments": []map[string]any{
			{"start_offset_ms": 1000, "end_offset_ms": 4000, "speaker_id": "spk_1", "text": "HTTP_BOB_ZERO_AUDIO_FORGERY"},
		},
	}, "http-3799-p1b-bob-zero-audio"); status != http.StatusForbidden {
		t.Fatalf("P1-B HTTP expected 403 FORBIDDEN for non-creator complete:true zero-audio, got status=%d body=%s", status, body)
	}
	status, _, trBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capAliceA+"/transcript", nil, "")
	if status != http.StatusOK || strings.Contains(string(trBody), "HTTP_BOB_ZERO_AUDIO_FORGERY") {
		t.Fatalf("P1-B HTTP transcript polluted: status=%d body=%s", status, trBody)
	}
	if status, _, retBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capAliceA+"/retranscribe", map[string]any{
		"confirm_replace_transcript": true,
	}, "http-3799-p1b-alice-retranscribe"); status != http.StatusOK || sttCalls.Load() != 1 {
		t.Fatalf("P1-B HTTP creator retranscribe failed: status=%d calls=%d body=%s", status, sttCalls.Load(), retBody)
	}

	// 2. P1-C HTTP: Alice links capAliceA -> capBobB (200 OK), then Bob attempts
	// cyclic capBobB -> capAliceA -> MUST return 400 INVALID_REQUEST!
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capAliceA+"/resume-capture", map[string]any{
		"complete":                        true,
		"continuation_capture_session_id": capBobB,
	}, "http-3799-p1c-ab"); status != http.StatusOK {
		t.Fatalf("P1-C HTTP link A->B expected 200, got status=%d body=%s", status, body)
	}
	if status, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capBobB+"/resume-capture", map[string]any{
		"complete":                        true,
		"continuation_capture_session_id": capAliceA,
	}, "http-3799-p1c-ba-cycle"); status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_REQUEST") {
		t.Fatalf("P1-C HTTP cyclic link B->A expected 400 INVALID_REQUEST, got status=%d body=%s", status, body)
	}

	// 3. P1-A HTTP: Real /uploads -> /resume-capture -> /audio-export HLS exfiltration lockout!
	uploadAudioDoc := func(idemKey, filename, mediaType string, payload []byte) string {
		t.Helper()
		code, _, upBody := requestUnifiedDocumentMultipart(
			t, env, alice, "/v0/tenants/"+acmeTenant+"/documents/uploads", idemKey,
			map[string]string{
				"filename":              filename,
				"representation_format": "file",
				"media_type":            mediaType,
			},
			filename, payload,
		)
		if code != http.StatusCreated && code != http.StatusOK {
			t.Fatalf("upload %s status=%d body=%s", filename, code, upBody)
		}
		var doc struct {
			CurrentVersion struct {
				ID string `json:"id"`
			} `json:"current_version"`
		}
		if err := json.Unmarshal(upBody, &doc); err != nil || doc.CurrentVersion.ID == "" {
			t.Fatalf("decode upload %s response: err=%v body=%s", filename, err, upBody)
		}
		return doc.CurrentVersion.ID
	}

	victimDir := t.TempDir()
	victimWAV := filepath.Join(victimDir, "victim-secret.wav")
	victimWAVBytes := meetingworkspace.EncodePCM16WAV(bytes.Repeat([]byte{0x77, 0x00}, 2*meetingworkspace.ExportAudioSampleRate), meetingworkspace.ExportAudioSampleRate, 1)
	if err := os.WriteFile(victimWAV, victimWAVBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	hlsPayload := []byte("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:2.0,\n" + victimWAV + "\n#EXT-X-ENDLIST\n")
	hlsVerID := uploadAudioDoc("http-3799-up-hls-wav", "spoofed.m4a", "audio/mp4", hlsPayload)
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capHLS+"/resume-capture", map[string]any{
		"complete":                  true,
		"duration_ms":               2000,
		"audio_document_version_id": hlsVerID,
	}, "http-3799-bind-hls"); status != http.StatusOK {
		t.Fatalf("bind uploaded spoofed doc status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capHLS+"/audio-export", map[string]any{
		"ranges": []map[string]any{{"start_offset_ms": 5000, "end_offset_ms": 7000}},
	}, ""); status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_REQUEST") {
		t.Fatalf("P1-A HTTP VIOLATION: spoofed #EXTM3U export got status=%d body=%s (want 400 INVALID_REQUEST)", status, body)
	}

	// Legitimate WAV upload -> bind -> export succeeds 200 OK even without ffmpeg.
	legitWAVVerID := uploadAudioDoc("http-3799-up-legit-wav", "legit.wav", "audio/wav", victimWAVBytes)
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capLegit+"/resume-capture", map[string]any{
		"complete":                  true,
		"duration_ms":               2000,
		"audio_document_version_id": legitWAVVerID,
	}, "http-3799-bind-legit-wav"); status != http.StatusOK {
		t.Fatalf("bind legit wav status=%d body=%s", status, body)
	}
	status, _, expBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capLegit+"/audio-export", map[string]any{
		"ranges": []map[string]any{{"start_offset_ms": 5000, "end_offset_ms": 6000}},
	}, "")
	var expRes httpapi.ExportMeetingAudioClipResult
	if status != http.StatusOK || json.Unmarshal(expBody, &expRes) != nil || expRes.DurationMs != 1000 {
		t.Fatalf("legit WAV export failed: status=%d body=%s", status, expBody)
	}
	if rawWAV, err := base64.StdEncoding.DecodeString(expRes.WavBase64); err != nil || !bytes.HasPrefix(rawWAV, []byte("RIFF")) {
		t.Fatalf("legit WAV export returned invalid RIFF payload: err=%v len=%d", err, len(rawWAV))
	}

	// When real ffmpeg is installed, also verify real M4A/FLAC/OGG/MP3 HTTP export AND HLS .m3u8+.ts attack rejection.
	if ffmpegPath, lookErr := exec.LookPath("ffmpeg"); lookErr == nil {
		genFile := func(name string, extra ...string) []byte {
			t.Helper()
			dst := filepath.Join(victimDir, name)
			args := append([]string{"-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=2"}, extra...)
			args = append(args, dst)
			if out, cmdErr := voicemedia.NewCommandContext(ctx, ffmpegPath, args...).CombinedOutput(); cmdErr != nil {
				t.Fatalf("ffmpeg generate %s: %v: %s", name, cmdErr, string(out))
			}
			b, readErr := os.ReadFile(dst)
			if readErr != nil {
				t.Fatal(readErr)
			}
			return b
		}
		_ = genFile("victim_stage.m3u8", "-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_list_size", "0")
		m3u8Attack := []byte("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000\n" + filepath.Join(victimDir, "victim_stage.m3u8") + "\n")
		m3u8VerID := uploadAudioDoc("http-3799-up-hls-m3u8", "stage.m4a", "audio/mp4", m3u8Attack)
		if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capHLS+"/resume-capture", map[string]any{
			"complete": true, "duration_ms": 2000, "audio_document_version_id": m3u8VerID,
		}, "http-3799-bind-hls-m3u8"); status != http.StatusOK {
			t.Fatalf("bind m3u8 spoof status=%d body=%s", status, body)
		}
		if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capHLS+"/audio-export", map[string]any{
			"ranges": []map[string]any{{"start_offset_ms": 7000, "end_offset_ms": 9000}},
		}, ""); status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_REQUEST") {
			t.Fatalf("P1-A HTTP m3u8 spoof expected 400 INVALID_REQUEST, got status=%d body=%s", status, body)
		}

		offsetMS := int64(7000)
		for _, tc := range []struct {
			key, file, mt string
			bytes         []byte
		}{
			{"http-3799-up-flac", "clip.flac", "audio/flac", genFile("clip.flac", "-c:a", "flac")},
			{"http-3799-up-ogg", "clip.ogg", "audio/ogg", genFile("clip.ogg", "-c:a", "libvorbis")},
			{"http-3799-up-mp3", "clip.mp3", "audio/mpeg", genFile("clip.mp3", "-c:a", "libmp3lame")},
			{"http-3799-up-m4a", "clip.m4a", "audio/mp4", genFile("clip.m4a", "-c:a", "aac")},
		} {
			verID := uploadAudioDoc(tc.key, tc.file, tc.mt, tc.bytes)
			if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capLegit+"/resume-capture", map[string]any{
				"complete": true, "duration_ms": 2000, "audio_document_version_id": verID,
			}, tc.key+"-bind"); status != http.StatusOK {
				t.Fatalf("bind %s status=%d body=%s", tc.file, status, body)
			}
			if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+capLegit+"/audio-export", map[string]any{
				"ranges": []map[string]any{{"start_offset_ms": offsetMS, "end_offset_ms": offsetMS + 1000}},
			}, ""); status != http.StatusOK {
				t.Fatalf("real ffmpeg HTTP export %s failed: status=%d body=%s", tc.file, status, body)
			}
			offsetMS += 2000
		}
	}
}
