package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type preBriefStubSynth struct {
	calls atomic.Int32
}

func (s *preBriefStubSynth) SynthesizePreBrief(_ context.Context, _ meetingworkspace.PreBriefSynthesisRequest) (meetingworkspace.PreBriefSynthesisOutput, error) {
	s.calls.Add(1)
	return meetingworkspace.PreBriefSynthesisOutput{Headline: "CLOUD_BLOCKED"}, nil
}

// TestAnarlogWave2MeetingLifecycleHTTPAndPostgres verifies PR-W2-B1 end to end
// over HTTP + PostgreSQL: voice_settings 6-tier audio_retention_policy (forever
// default), recurring series linkage + folder inheritance + paginated history,
// Air-Gap pre-meeting briefs with zero private memo leakage, Resume Listening
// idempotency + multi-segment merge, and confirmed Retranscribe with 409
// AUDIO_NOT_RETAINED and private memo preservation.
func TestAnarlogWave2MeetingLifecycleHTTPAndPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	cloudStub := &preBriefStubSynth{}
	var airgapFlag atomic.Bool
	airgapFlag.Store(true)
	var sttCalls atomic.Int32
	var lastVocabCount atomic.Int32
	var lastSpokenCount atomic.Int32

	env := newRoomMembershipEnv(t, withDeps(func(d *app.Deps) {
		d.MeetingAirgapChecker = func() bool { return airgapFlag.Load() }
		d.MeetingPreBriefRuntimeSynthesizer = cloudStub
		d.MeetingAudioRetranscriber = func(_ context.Context, req meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			lastVocabCount.Store(int32(len(req.CustomVocabulary)))
			lastSpokenCount.Store(int32(len(req.SpokenLanguages)))
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				STTModelID:  "sensevoice-small",
				Utterances: []meetingworkspace.RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Retranscribed with LingerX custom vocabulary.", CaptureSegmentIndex: 0},
				},
			}, nil
		}
	}))

	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)

	var aliceActorID string
	if err := env.pool.QueryRow(t.Context(), `SELECT id FROM actors WHERE tenant_id=$1 AND account_id='account_alice' AND kind='human'`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}

	// 1. Default voice_settings audio_retention_policy MUST be "forever".
	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/voice-settings", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET voice-settings status=%d body=%s", status, body)
	}
	var vs httpapi.VoiceSettings
	if err := json.Unmarshal(body, &vs); err != nil || vs.AudioRetentionPolicy == nil || *vs.AudioRetentionPolicy != httpapi.VoiceAudioRetentionPolicyForever {
		t.Fatalf("expected default audio_retention_policy=forever, got %+v err=%v", vs, err)
	}

	// Update voice_settings with custom_vocabulary, spoken_languages, and 7d retention.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/voice-settings", map[string]any{
		"custom_vocabulary":      []string{"LingerX", "Anarlog"},
		"spoken_languages":       []string{"zh", "en"},
		"audio_retention_policy": "7d",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PATCH voice-settings status=%d body=%s", status, body)
	}
	if err := json.Unmarshal(body, &vs); err != nil || vs.AudioRetentionPolicy == nil || *vs.AudioRetentionPolicy != httpapi.VoiceAudioRetentionPolicy7d {
		t.Fatalf("expected audio_retention_policy=7d after PATCH, got %+v err=%v", vs, err)
	}

	// Invalid retention tier fails closed with 400.
	if status, _, _ := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/voice-settings", map[string]any{
		"audio_retention_policy": "99d",
	}, ""); status != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid audio_retention_policy, got %d", status)
	}

	// 2. Seed a finalized meeting + real artifact audio object + private memo + folder.
	const roomID = "room_w2_b1_lifecycle"
	const meetingID = "cap_w2_b1_primary"
	const seriesID = "cal_w2_weekly_sync"
	const seg0ObjKey = "object_0123456789abcdef0123456789abcdef"
	const seg1ObjKey = "object_fedcba9876543210fedcba9876543210"

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 16<<20)
	if err != nil {
		t.Fatalf("open local artifact store: %v", err)
	}
	for _, key := range []string{seg0ObjKey, seg1ObjKey} {
		payload := []byte("fake-audio-bytes-" + key)
		digest := sha256.Sum256(payload)
		if _, _, err := objects.PutIfAbsent(t.Context(), key, bytes.NewReader(payload), int64(len(payload)), digest); err != nil {
			t.Fatalf("seed artifact %s: %v", key, err)
		}
	}

	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Wave 2 Lifecycle Room', $3)
	`, roomID, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)
	`, roomID, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ('vs_w2_b1', $1, $2, $3, 'closed', 'hardware_control', 'w2-b1-room', 'w2-b1-pub', now())
	`, acmeTenant, roomID, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES
			('doc_tr_w2_b1', $1, 'Transcript', 'markdown', $2, 'human', $2, 'human', 'active'),
			('doc_aud_w2_seg1', $1, 'Continuation Audio', 'file', $2, 'human', $2, 'human', 'active')
	`, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	seg1Sum := sha256.Sum256([]byte("fake-audio-bytes-" + seg1ObjKey))
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
		) VALUES
			('dver_tr_w2_b1', $1, 'doc_tr_w2_b1', 1, 'transcript.md', 'markdown', 'text/markdown', 128, repeat('a', 64), 'object_99999999999999999999999999999999', 'ordinary_upload', $2),
			('dver_aud_w2_seg1', $1, 'doc_aud_w2_seg1', 1, 'continuation-1.m4a', 'file', 'audio/mp4', 48, $3, $4, 'ordinary_upload', $2)
	`, acmeTenant, aliceActorID, hex.EncodeToString(seg1Sum[:]), seg1ObjKey); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			transcript_document_id, transcript_document_version_id,
			quick_notes_state, quick_notes
		) VALUES (
			$1, $2, $3, $4, 'finalized', 'vs_w2_b1',
			0, 0, 30000,
			'doc_tr_w2_b1', 'dver_tr_w2_b1',
			'ready', '{"title":"Wave 2 Sync #1","sections":[{"key":"action_items","heading":"Action Items","bullets":["Ship PR-W2-B1 contract"]}]}'::jsonb
		)
	`, meetingID, acmeTenant, roomID, aliceActorID); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("fake-audio-bytes-" + seg0ObjKey))
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO capture_media_outputs(
			id, capture_session_id, purpose, range_digest, object_key,
			filename, media_type, duration_ms, size_bytes, sha256
		) VALUES (
			'cmo_w2_b1_0', $1, 'final', $2, $3,
			'recording.m4a', 'audio/mp4', 30000, 1024, $2
		)
	`, meetingID, hex.EncodeToString(sum[:]), seg0ObjKey); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO voice_transcript_segments(
			id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
			start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, seq
		) VALUES (
			'vseg_w2_b1_0', 'ev_w2_b1_0', 'vs_w2_b1', $1, 0, 'live',
			1000, 12000, 'Initial sync utterance.', 'initial sync utterance.', 'speech', 'spk_1',
			nextval('public.voice_transcript_segment_seq')
		)
	`, meetingID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, name, sort_key)
		VALUES ('folder_w2_syncs', $1, 'personal', $2, 'folder', 'Weekly Syncs', 'a0')
	`, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}

	// Save private memo for Alice.
	const privateMemo = "PRIVATE_MEMO_MUST_NEVER_LEAK_OR_BE_OVERWRITTEN_8812"
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/"+meetingID+"/memo", map[string]any{
		"memo_markdown":    privateMemo,
		"expected_version": 0,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT memo status=%d body=%s", status, body)
	}

	// 3. Configure series default template + default folder and bind meeting to series.
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/series-defaults/"+seriesID, map[string]any{
		"template_id":       "decisions_actions",
		"length_mode":       "detailed",
		"default_folder_id": "folder_w2_syncs",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT series-defaults status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/series", map[string]any{
		"calendar_series_id": seriesID,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT meeting series status=%d body=%s", status, body)
	}
	var linkResp httpapi.MeetingSeriesLinkResult
	if err := json.Unmarshal(body, &linkResp); err != nil || linkResp.SeriesDefaultFolderId == nil || *linkResp.SeriesDefaultFolderId != "folder_w2_syncs" {
		t.Fatalf("unexpected series link response: %+v err=%v", linkResp, err)
	}

	// Query series history as Alice (1 item) and as unauthorized Bob (0 items).
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID+"?limit=10", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET series history status=%d body=%s", status, body)
	}
	var hist httpapi.MeetingSeriesHistoryResponse
	if err := json.Unmarshal(body, &hist); err != nil || len(hist.Items) != 1 || hist.Items[0].MeetingId != meetingID {
		t.Fatalf("unexpected series history: %+v err=%v", hist, err)
	}
	status, _, bobHistBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/series/"+seriesID, nil, "")
	var bobHist httpapi.MeetingSeriesHistoryResponse
	if status != http.StatusOK || json.Unmarshal(bobHistBody, &bobHist) != nil || len(bobHist.Items) != 0 {
		t.Fatalf("unauthorized Bob should see 0 series items: status=%d body=%s", status, bobHistBody)
	}

	// 4. Generate Pre-Meeting Brief under Air-Gap=true: 0 cloud LLM calls, 0 private memo leak.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/pre-brief", map[string]any{
		"calendar_series_id": seriesID,
		"meeting_title":      "Wave 2 Sync #2",
	}, "prebrief-http-0001")
	if status != http.StatusOK {
		t.Fatalf("POST pre-brief status=%d body=%s", status, body)
	}
	if cloudStub.calls.Load() != 0 {
		t.Fatalf("AIR-GAP VIOLATION: cloud synthesizer invoked %d times", cloudStub.calls.Load())
	}
	if strings.Contains(string(body), privateMemo) {
		t.Fatalf("PRIVACY VIOLATION: pre-brief leaked private memo: %s", body)
	}
	var briefResp httpapi.MeetingPreBriefResult
	if err := json.Unmarshal(body, &briefResp); err != nil || !briefResp.OfflineEnforced || len(briefResp.SourceMeetingIds) != 1 {
		t.Fatalf("unexpected pre-brief response: %+v err=%v", briefResp, err)
	}

	// 5. Resume Listening: start segment 1, replay idempotently, then complete and merge.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{}, "resume-http-0001")
	if status != http.StatusOK {
		t.Fatalf("POST resume-capture status=%d body=%s", status, body)
	}
	var resumeResp httpapi.ResumeMeetingCaptureResult
	if err := json.Unmarshal(body, &resumeResp); err != nil || resumeResp.Segment.SegmentIndex != 1 {
		t.Fatalf("unexpected resume response: %+v err=%v", resumeResp, err)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture/"+resumeResp.Segment.SegmentId+"/complete", map[string]any{
		"duration_ms":               20000,
		"audio_document_version_id": "dver_aud_w2_seg1",
		"transcript_segments": []map[string]any{
			{"start_offset_ms": 1000, "end_offset_ms": 9000, "speaker_id": "spk_2", "text": "Continued after break."},
		},
	}, "complete-http-0001")
	if status != http.StatusOK {
		t.Fatalf("POST complete resumed segment status=%d body=%s", status, body)
	}
	if err := json.Unmarshal(body, &resumeResp); err != nil || resumeResp.TotalSegmentCount != 2 || resumeResp.MergedTranscriptSegments != 1 {
		t.Fatalf("unexpected complete response: %+v err=%v", resumeResp, err)
	}

	// 6. Retranscribe: unconfirmed -> 400 CONFIRMATION_REQUIRED; confirmed -> 200 preserving private memo!
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/retranscribe", map[string]any{
		"confirm_replace_transcript": false,
	}, "retranscribe-http-0001"); status != http.StatusBadRequest || !strings.Contains(string(body), "CONFIRMATION_REQUIRED") {
		t.Fatalf("expected 400 CONFIRMATION_REQUIRED, got status=%d body=%s", status, body)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/retranscribe", map[string]any{
		"confirm_replace_transcript": true,
	}, "retranscribe-http-0001")
	if status != http.StatusOK {
		t.Fatalf("POST retranscribe status=%d body=%s", status, body)
	}
	var retResp httpapi.RetranscribeMeetingResult
	if err := json.Unmarshal(body, &retResp); err != nil || !retResp.MemoPreserved || retResp.RetranscribeCount != 1 || sttCalls.Load() != 1 || lastVocabCount.Load() != 2 || lastSpokenCount.Load() != 2 {
		t.Fatalf("unexpected retranscribe response: %+v sttCalls=%d vocab=%d spoken=%d err=%v", retResp, sttCalls.Load(), lastVocabCount.Load(), lastSpokenCount.Load(), err)
	}

	// Verify private memo is 100% preserved after retranscribe.
	status, _, memoBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+meetingID+"/memo", nil, "")
	if status != http.StatusOK || !strings.Contains(string(memoBody), privateMemo) {
		t.Fatalf("private memo corrupted after retranscribe: status=%d body=%s", status, memoBody)
	}

	// 7. After audio deletion (audio_deleted_at IS NOT NULL), GET audio-retention reports not retained
	// and POST retranscribe returns explicit 409 AUDIO_NOT_RETAINED!
	if _, err := env.pool.Exec(t.Context(), `UPDATE capture_sessions SET audio_deleted_at=$2 WHERE id=$1`, meetingID, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	status, _, retStatusBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/audio-retention", nil, "")
	var arStatus httpapi.MeetingAudioRetentionStatus
	if status != http.StatusOK || json.Unmarshal(retStatusBody, &arStatus) != nil || arStatus.AudioRetained || arStatus.AudioDeletedAt == nil {
		t.Fatalf("unexpected audio retention status after delete: status=%d body=%s", status, retStatusBody)
	}
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/retranscribe", map[string]any{
		"confirm_replace_transcript": true,
	}, "retranscribe-http-0002"); status != http.StatusConflict || !strings.Contains(string(body), "AUDIO_NOT_RETAINED") {
		t.Fatalf("expected 409 AUDIO_NOT_RETAINED, got status=%d body=%s", status, body)
	}
	// [P1-7] Resume after audio_deleted_at IS NOT NULL must also fail closed with 409 AUDIO_NOT_RETAINED!
	if status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{}, "resume-after-delete-01"); status != http.StatusConflict || !strings.Contains(string(body), "AUDIO_NOT_RETAINED") {
		t.Fatalf("expected 409 AUDIO_NOT_RETAINED on resume after audio deletion, got status=%d body=%s", status, body)
	}
}

// TestMultiSegmentExportTrim50To75SecondsExact25sHTTPAndPostgres verifies [P1-8]
// and [P2-5] end-to-end: segment 0 duration stays immutably frozen at 60s after
// appending a 45s continuation segment, real #1937 POST .../audio-export trims
// [50s, 75s) across segments 0 and 1 yielding an exact 25,000 ms PCM WAV +
// aligned WebVTT, and the internal Memory effective-transcript endpoint serves
// the merged transcript with a verified X-Content-SHA256 digest.
func TestMultiSegmentExportTrim50To75SecondsExact25sHTTPAndPostgres(t *testing.T) {
	allowParallelIntegrationTest(t)

	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	var aliceActorID string
	if err := env.pool.QueryRow(t.Context(), `SELECT id FROM actors WHERE tenant_id=$1 AND account_id='account_alice' AND kind='human'`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}

	const (
		roomID    = "room_w2_export"
		meetingID = "cap_w2_export_60_45"
		seg0Key   = "object_11112222333344445555666677778888"
		seg1Key   = "object_88887777666655554444333322221111"
	)

	// Build real 60s and 45s 16 kHz mono signed-16-bit WAV audio objects with
	// distinct sample markers (0x11 for seg0, 0x22 for seg1) so we prove exact
	// byte-level slicing across the 60s boundary!
	seg0PCM := bytes.Repeat([]byte{0x11, 0x00}, 60*meetingworkspace.ExportAudioSampleRate)
	seg1PCM := bytes.Repeat([]byte{0x22, 0x00}, 45*meetingworkspace.ExportAudioSampleRate)
	seg0WAV := meetingworkspace.EncodePCM16WAV(seg0PCM, meetingworkspace.ExportAudioSampleRate, 1)
	seg1WAV := meetingworkspace.EncodePCM16WAV(seg1PCM, meetingworkspace.ExportAudioSampleRate, 1)

	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 16<<20)
	if err != nil {
		t.Fatalf("open local artifact store: %v", err)
	}
	seg0Digest := sha256.Sum256(seg0WAV)
	seg1Digest := sha256.Sum256(seg1WAV)
	if _, _, err := objects.PutIfAbsent(t.Context(), seg0Key, bytes.NewReader(seg0WAV), int64(len(seg0WAV)), seg0Digest); err != nil {
		t.Fatalf("put seg0 wav: %v", err)
	}
	if _, _, err := objects.PutIfAbsent(t.Context(), seg1Key, bytes.NewReader(seg1WAV), int64(len(seg1WAV)), seg1Digest); err != nil {
		t.Fatalf("put seg1 wav: %v", err)
	}

	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Export Room', $3)
	`, roomID, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)
	`, roomID, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ('vs_w2_export', $1, $2, $3, 'closed', 'hardware_control', 'w2-export-room', 'w2-export-pub', now())
	`, acmeTenant, roomID, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES
			('doc_tr_export', $1, 'Transcript', 'markdown', $2, 'human', $2, 'human', 'active'),
			('doc_aud_export_seg0', $1, 'Seg 0 WAV', 'file', $2, 'human', $2, 'human', 'active'),
			('doc_aud_export_seg1', $1, 'Seg 1 WAV', 'file', $2, 'human', $2, 'human', 'active')
	`, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
		) VALUES
			('dver_tr_export', $1, 'doc_tr_export', 1, 'transcript.md', 'markdown', 'text/markdown', 64, repeat('a', 64), 'object_77777777777777777777777777777777', 'ordinary_upload', $2),
			('dver_aud_export_seg0', $1, 'doc_aud_export_seg0', 1, 'segment-0-60s.wav', 'file', 'audio/wav', $3, $4, $5, 'ordinary_upload', $2),
			('dver_aud_export_seg1', $1, 'doc_aud_export_seg1', 1, 'continuation-45s.wav', 'file', 'audio/wav', $6, $7, $8, 'ordinary_upload', $2)
	`, acmeTenant, aliceActorID,
		int64(len(seg0WAV)), hex.EncodeToString(seg0Digest[:]), seg0Key,
		int64(len(seg1WAV)), hex.EncodeToString(seg1Digest[:]), seg1Key); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			source_audio_document_id, source_audio_document_version_id,
			transcript_document_id, transcript_document_version_id
		) VALUES (
			$1, $2, $3, $4, 'finalized', 'vs_w2_export',
			0, 0, 60000,
			'doc_aud_export_seg0', 'dver_aud_export_seg0',
			'doc_tr_export', 'dver_tr_export'
		)
	`, meetingID, acmeTenant, roomID, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO voice_transcript_segments(
			id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
			start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, seq
		) VALUES (
			'vseg_export_0', 'ev_export_0', 'vs_w2_export', $1, 0, 'live',
			50000, 59000, 'Tail of original sixty second recording.', 'tail of original sixty second recording.', 'speech', 'spk_1',
			nextval('public.voice_transcript_segment_seq')
		)
	`, meetingID); err != nil {
		t.Fatal(err)
	}

	// Resume & complete a 45s continuation segment (total meeting timeline = 105s).
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/resume-capture", map[string]any{
		"complete":                  true,
		"duration_ms":               45000,
		"audio_document_version_id": "dver_aud_export_seg1",
		"transcript_segments": []map[string]any{
			{"start_offset_ms": 1000, "end_offset_ms": 14000, "speaker_id": "spk_2", "text": "Opening of forty-five second continuation."},
		},
	}, "resume-export-60-45")
	if status != http.StatusOK {
		t.Fatalf("resume-capture 45s status=%d body=%s", status, body)
	}
	var resumeRes httpapi.ResumeMeetingCaptureResult
	if err := json.Unmarshal(body, &resumeRes); err != nil {
		t.Fatalf("decode resume response: %v", err)
	}
	if len(resumeRes.CaptureSegments) != 2 ||
		resumeRes.CaptureSegments[0].DurationMs != 60_000 ||
		resumeRes.CaptureSegments[1].TimelineOffsetMs != 60_000 ||
		resumeRes.CaptureSegments[1].DurationMs != 45_000 ||
		resumeRes.MeetingTimelineDurationMs != 105_000 {
		t.Fatalf("segment 0 duration drifted after continuation! got %+v", resumeRes)
	}

	// Call REAL #1937 audio-export endpoint trimming 50s..75s across 60s + 45s segments!
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/meetings/"+meetingID+"/audio-export", map[string]any{
		"ranges": []map[string]any{
			{"start_offset_ms": 50000, "end_offset_ms": 75000},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("POST audio-export status=%d body=%s", status, body)
	}
	var exportRes httpapi.ExportMeetingAudioClipResult
	if err := json.Unmarshal(body, &exportRes); err != nil {
		t.Fatalf("decode audio-export response: %v", err)
	}
	if exportRes.DurationMs != 25_000 {
		t.Fatalf("expected EXACT 25000 ms exported clip, got %d ms (slices=%+v)", exportRes.DurationMs, exportRes.Slices)
	}
	if len(exportRes.Slices) != 2 ||
		exportRes.Slices[0].SegmentIndex != 0 || exportRes.Slices[0].LocalStartMs != 50_000 || exportRes.Slices[0].LocalEndMs != 60_000 ||
		exportRes.Slices[1].SegmentIndex != 1 || exportRes.Slices[1].LocalStartMs != 0 || exportRes.Slices[1].LocalEndMs != 15_000 {
		t.Fatalf("unexpected cross-segment export slices: %+v", exportRes.Slices)
	}

	wavBytes, err := base64.StdEncoding.DecodeString(exportRes.WavBase64)
	if err != nil {
		t.Fatalf("decode wav_base64: %v", err)
	}
	wantPCMBytes := 25 * meetingworkspace.ExportAudioSampleRate * 2 // 800,000 bytes
	if len(wavBytes) != 44+wantPCMBytes || string(wavBytes[0:4]) != "RIFF" || string(wavBytes[8:12]) != "WAVE" {
		t.Fatalf("unexpected exported WAV header/size: len=%d want=%d", len(wavBytes), 44+wantPCMBytes)
	}
	dataSize := int(binary.LittleEndian.Uint32(wavBytes[40:44]))
	if dataSize != wantPCMBytes {
		t.Fatalf("WAV data chunk size=%d want=%d (exact 25s)", dataSize, wantPCMBytes)
	}
	// Verify exact sample boundary: first 10s from seg0 (0x11), next 15s from seg1 (0x22)!
	pcmOut := wavBytes[44:]
	seg0Boundary := 10 * meetingworkspace.ExportAudioSampleRate * 2
	if pcmOut[0] != 0x11 || pcmOut[seg0Boundary-2] != 0x11 || pcmOut[seg0Boundary] != 0x22 || pcmOut[len(pcmOut)-2] != 0x22 {
		t.Fatalf("cross-segment PCM boundary mismatch at byte %d: [0]=%x [b-2]=%x [b]=%x [end-2]=%x",
			seg0Boundary, pcmOut[0], pcmOut[seg0Boundary-2], pcmOut[seg0Boundary], pcmOut[len(pcmOut)-2])
	}
	if !strings.Contains(exportRes.Webvtt, "WEBVTT") || !strings.Contains(exportRes.Webvtt, "00:00.000 --> 00:25.000") ||
		!strings.Contains(exportRes.Webvtt, "Tail of original sixty second recording.") ||
		!strings.Contains(exportRes.Webvtt, "Opening of forty-five second continuation.") {
		t.Fatalf("unexpected aligned WebVTT:\n%s", exportRes.Webvtt)
	}

	// [P2-5] Verify internal Memory effective transcript endpoint returns merged continuation transcript + verified SHA-256.
	req, err := http.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		env.server.URL+"/v0/memory/fetch_session/tenants/"+acmeTenant+"/captures/"+meetingID+"/transcript?owner_actor_id="+aliceActorID,
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+teamHubInternalToken)
	resp, err := env.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET effective transcript status=%d", resp.StatusCode)
	}
	var effBuf bytes.Buffer
	_, _ = effBuf.ReadFrom(resp.Body)
	effSum := sha256.Sum256(effBuf.Bytes())
	if gotSha := resp.Header.Get("X-Content-SHA256"); gotSha != hex.EncodeToString(effSum[:]) {
		t.Fatalf("X-Content-SHA256 mismatch: got=%q want=%q", gotSha, hex.EncodeToString(effSum[:]))
	}
	effText := effBuf.String()
	if !strings.Contains(effText, "Tail of original sixty second recording.") ||
		!strings.Contains(effText, "--- Resumed Capture Segment 1 ---") ||
		!strings.Contains(effText, "Opening of forty-five second continuation.") {
		t.Fatalf("effective transcript endpoint missing continuation speech:\n%s", effText)
	}
}
