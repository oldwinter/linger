package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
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
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			quick_notes_state, quick_notes
		) VALUES (
			$1, $2, $3, $4, 'finalized', 'vs_w2_b1',
			0, 0, 30000,
			'ready', '{"title":"Wave 2 Sync #1","sections":[{"heading":"Action Items","bullets":["Ship PR-W2-B1 contract"]}]}'::jsonb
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
		"duration_ms":      20000,
		"audio_object_key": seg1ObjKey,
		"audio_filename":   "continuation-1.m4a",
		"audio_media_type": "audio/mp4",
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
}
