package integration_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestHidingAMeetingIsPerHumanAndKeepsTheCapture(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	direct := requestDirectRoom(alice, env.server.URL, "actor_acme_official")
	if direct.err != nil || (direct.status != http.StatusCreated && direct.status != http.StatusOK) {
		t.Fatalf("direct Room=%d %v", direct.status, direct.err)
	}
	var aliceActorID string
	if err := env.pool.QueryRow(t.Context(), `SELECT id FROM actors WHERE tenant_id=$1 AND account_id='account_alice' AND kind='human'`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatal(err)
	}
	const bobActorID = "actor_acme_bob"

	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,purpose,provider_room_name,participant_identity,closed_at)
		VALUES('hidden_meeting_voice',$1,$2,$3,'closed','hardware_control','hidden-meeting-room','hidden-meeting-participant',now());
	`, acmeTenant, direct.roomID, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,requested_transcript_start_offset_ms)
		VALUES('hidden_meeting_capture',$1,$2,$3,'recording','hidden_meeting_voice',0);
	`, acmeTenant, direct.roomID, aliceActorID); err != nil {
		t.Fatal(err)
	}
	path := "/v0/tenants/" + acmeTenant + "/me/meetings/"

	// Cross-user IDOR: Bob is not in Alice's private direct Room and must get 404.
	if status, _, body := env.request(bob, http.MethodDelete, path+"hidden_meeting_capture", nil, ""); status != http.StatusNotFound {
		t.Fatalf("cross-user hide meeting status=%d want 404 body=%s", status, body)
	}
	var bobHideCount int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM hidden_meetings WHERE capture_session_id='hidden_meeting_capture'`).Scan(&bobHideCount); err != nil || bobHideCount != 0 {
		t.Fatalf("expected 0 hidden_meetings rows after unauthorized attempt, got %d err=%v", bobHideCount, err)
	}

	// Hiding twice as Alice succeeds and keeps the first hide timestamp in hidden_meetings.
	var firstHiddenAt time.Time
	for i := range 2 {
		if status, _, body := env.request(alice, http.MethodDelete, path+"hidden_meeting_capture", nil, ""); status != http.StatusNoContent {
			t.Fatalf("hide meeting status=%d body=%s", status, body)
		}
		var recordedAt time.Time
		if err := env.pool.QueryRow(t.Context(), `SELECT hidden_at FROM hidden_meetings WHERE tenant_id=$1 AND owner_actor_id=$2 AND capture_session_id='hidden_meeting_capture'`, acmeTenant, aliceActorID).Scan(&recordedAt); err != nil {
			t.Fatalf("select hidden_meetings: %v", err)
		}
		if i == 0 {
			firstHiddenAt = recordedAt
		} else if !recordedAt.Equal(firstHiddenAt) {
			t.Fatalf("second hide overwrote hidden_at: first=%v second=%v", firstHiddenAt, recordedAt)
		}
	}

	// Global capture_sessions.hidden_at must stay NULL and the capture row is kept.
	var globalHidden bool
	if err := env.pool.QueryRow(t.Context(), `SELECT hidden_at IS NOT NULL FROM capture_sessions WHERE id='hidden_meeting_capture'`).Scan(&globalHidden); err != nil || globalHidden {
		t.Fatalf("global capture_sessions.hidden_at=%t err=%v (want false)", globalHidden, err)
	}
	var captureKept bool
	if err := env.pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM capture_sessions WHERE id='hidden_meeting_capture')`).Scan(&captureKept); err != nil || !captureKept {
		t.Fatalf("capture kept=%v err=%v", captureKept, err)
	}

	// Shared Room meeting: Alice hiding it hides it only for Alice, never for Bob.
	const sharedRoomID = "room_shared_hidden_meeting"
	const sharedCaptureID = "capture_shared_meeting"
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO rooms(id,tenant_id,name,created_by_actor_id)
		VALUES($1,$2,'Shared Meeting Room',$3)
	`, sharedRoomID, acmeTenant, aliceActorID); err != nil {
		t.Fatalf("seed shared room: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),
			($1,$2,$4,'member',$3)
	`, sharedRoomID, acmeTenant, aliceActorID, bobActorID); err != nil {
		t.Fatalf("seed shared room members: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
		VALUES('doc_shared_audio',$1,'Audio','markdown',$2,'human',$2,'human','active')
	`, acmeTenant, aliceActorID); err != nil {
		t.Fatalf("seed shared audio document: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
		VALUES('ver_shared_audio',$1,'doc_shared_audio',1,'audio.m4a','markdown','text/markdown',1,repeat('a',64),'obj_shared_audio','ordinary_upload',$2)
	`, acmeTenant, aliceActorID); err != nil {
		t.Fatalf("seed shared audio document version: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,purpose,provider_room_name,participant_identity,closed_at)
		VALUES('voice_shared_meeting',$1,$2,$3,'closed','hardware_control','shared-meeting-room','shared-participant',now())
	`, acmeTenant, sharedRoomID, aliceActorID); err != nil {
		t.Fatalf("seed shared voice session: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,document_id,document_version_id,requested_transcript_start_offset_ms,quick_notes_state,quick_notes)
		VALUES($1,$2,$3,$4,'finalized','voice_shared_meeting','doc_shared_audio','ver_shared_audio',0,'ready','{"title":"Shared Sync"}'::jsonb)
	`, sharedCaptureID, acmeTenant, sharedRoomID, aliceActorID); err != nil {
		t.Fatalf("seed shared capture session: %v", err)
	}

	if status, _, body := env.request(alice, http.MethodDelete, path+sharedCaptureID, nil, ""); status != http.StatusNoContent {
		t.Fatalf("alice hide shared meeting status=%d body=%s", status, body)
	}
	queries := store.New(env.pool)
	now := time.Now().UTC()
	startAt := pgtype.Timestamptz{Time: now.Add(-1 * time.Hour), Valid: true}
	endAt := pgtype.Timestamptz{Time: now.Add(1 * time.Hour), Valid: true}

	aliceMeetings, err := queries.ListOwnerFinalizedMeetingsInRange(t.Context(), store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID: acmeTenant, OwnerActorID: aliceActorID, StartAt: startAt, EndAt: endAt, LimitRows: 10,
	})
	if err != nil {
		t.Fatalf("ListOwnerFinalizedMeetingsInRange(alice): %v", err)
	}
	for _, m := range aliceMeetings {
		if m.ID == sharedCaptureID {
			t.Fatalf("shared meeting still visible to Alice after hiding: %+v", aliceMeetings)
		}
	}

	bobMeetings, err := queries.ListOwnerFinalizedMeetingsInRange(t.Context(), store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID: acmeTenant, OwnerActorID: bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 10,
	})
	if err != nil {
		t.Fatalf("ListOwnerFinalizedMeetingsInRange(bob): %v", err)
	}
	bobSeesShared := false
	for _, m := range bobMeetings {
		if m.ID == sharedCaptureID {
			bobSeesShared = true
		}
	}
	if !bobSeesShared {
		t.Fatalf("shared meeting was globally hidden from Bob: %+v", bobMeetings)
	}

	// memory_source.hidden_meetings exposes Alice's hide with Alice's owner_actor_id only.
	var viewOwner string
	if err := env.pool.QueryRow(t.Context(), `SELECT owner_actor_id FROM memory_source.hidden_meetings WHERE tenant_id=$1 AND capture_session_id=$2`, acmeTenant, sharedCaptureID).Scan(&viewOwner); err != nil || viewOwner != aliceActorID {
		t.Fatalf("memory_source.hidden_meetings owner_actor_id=%q err=%v want %q", viewOwner, err, aliceActorID)
	}

	if status, _, body := env.request(alice, http.MethodDelete, path+"capture_missing", nil, ""); status != http.StatusNotFound {
		t.Fatalf("missing meeting status=%d body=%s", status, body)
	}
}
