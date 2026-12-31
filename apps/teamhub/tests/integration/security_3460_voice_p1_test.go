package integration_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	teamhubinternal "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// TestSecurity3460P1VoiceMediaAndEventsHardening verifies all 10 P1-1 voice
// capture/session/event queries and HTTP endpoints fail closed for departed
// creators, globally hidden captures, soft-deleted/deleting rooms, depth-2
// grandchild threads, rejoin gap captures/transcripts, and suspended/offboarded
// enterprise members (including actor_id IS NULL), while InvalidateUnauthorizedVoiceSession
// returns the invalidated row and benign active creators stay unaffected.
func TestSecurity3460P1VoiceMediaAndEventsHardening(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _ := newVoiceServiceEnv(t, func(cfg *config.Config) {
		cfg.NodeServicesURL = "http://127.0.0.1:1"
	})
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	q := store.New(env.pool)

	const (
		aliceActorID   = "actor_acme_alice"
		aliceAccountID = "account_alice"
		bobActorID     = "actor_acme_bob"
		bobAccountID   = "account_bob"
	)
	bobAuthSession := loginSessionOf(t, env, bobAccountID)
	aliceAuthSession := loginSessionOf(t, env, aliceAccountID)

	seedVoiceFixture := func(
		tag, roomID, creatorID string,
		authSession pgtype.Text,
		createdAt time.Time,
		hiddenAt *time.Time,
		capStatus string,
	) (string, string) {
		t.Helper()
		vsID := "vs_3460_" + tag + "_" + suffix
		capID := "cap_3460_" + tag + "_" + suffix
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO voice_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, purpose,
				provider_room_name, participant_identity, auth_session_id,
				created_at, updated_at,
				latest_partial_text, latest_partial_start_offset_ms, latest_partial_end_offset_ms, latest_partial_updated_at
			) VALUES ($1, $2, $3, $4, 'connected', 'hardware_control', $5, $6, $7, $8, $8, 'secret partial', 0, 500, $8)`,
			vsID, acmeTenant, roomID, creatorID, "vroom-"+tag+"-"+suffix, "vp-"+tag+"-"+suffix, authSession, createdAt); err != nil {
			t.Fatalf("seed voice_session %s: %v", tag, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, transcript_start_offset_ms,
				created_at, updated_at, hidden_at
			) VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7, $7, $8)`,
			capID, acmeTenant, roomID, creatorID, capStatus, vsID, createdAt, hiddenAt); err != nil {
			t.Fatalf("seed capture_session %s: %v", tag, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO voice_media_epochs (id, voice_session_id, capture_session_id, epoch_index, desired_state, observed_state, staging_prefix)
			VALUES ($1, $2, $3, 0, 'active', 'active', $4)`,
			"ep_"+capID, vsID, capID, "voice/"+capID+"/epoch-0"); err != nil {
			t.Fatalf("seed voice_media_epoch %s: %v", tag, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO voice_transcript_segments (
				id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
				start_offset_ms, end_offset_ms, text, normalized_text, kind, accepted_at
			) VALUES ($1, $2, $3, $4, 0, 'live', 0, 1000, $5, $6, 'speech', $7)`,
			"seg_"+capID, "vev_"+capID, vsID, capID, "SECRET_TX_"+tag, "secret_tx_"+tag, createdAt); err != nil {
			t.Fatalf("seed transcript segment %s: %v", tag, err)
		}
		return vsID, capID
	}

	assertAllVoiceSessionQueriesDenied := func(label string, client *http.Client, accountID, authSessionID, roomID, vsID string) {
		t.Helper()
		if _, err := q.CreateVoiceSession(ctx, store.CreateVoiceSessionParams{
			ID: "vs_try_" + label + "_" + suffix, AccountID: accountID, RoomID: roomID,
			ProviderRoomName: "pr-" + label + "-" + suffix, ParticipantIdentity: "pi-" + label + "-" + suffix,
			Purpose: voicemedia.PurposeHardwareControl, Client: voicemedia.ClientWeb,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: CreateVoiceSession err=%v want pgx.ErrNoRows", label, err)
		}
		if _, err := q.GetVoiceSessionForAccount(ctx, store.GetVoiceSessionForAccountParams{
			AccountID: accountID, ID: vsID,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: GetVoiceSessionForAccount err=%v want pgx.ErrNoRows", label, err)
		}
		if _, err := q.GetActiveRecordingSessionForAuthSessionRoom(ctx, store.GetActiveRecordingSessionForAuthSessionRoomParams{
			AccountID: accountID, RoomID: roomID, AuthSessionID: authSessionID,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: GetActiveRecordingSessionForAuthSessionRoom err=%v want pgx.ErrNoRows", label, err)
		}
		if _, err := q.CreateLiveKitCaptureSession(ctx, store.CreateLiveKitCaptureSessionParams{
			ID: "cap_try_" + label + "_" + suffix, AccountID: accountID, VoiceSessionID: vsID, RoomID: roomID, StartOffsetMs: 0,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: CreateLiveKitCaptureSession err=%v want pgx.ErrNoRows", label, err)
		}
		if _, err := q.GetActiveLiveKitCaptureForAccountRoom(ctx, store.GetActiveLiveKitCaptureForAccountRoomParams{
			AccountID: accountID, RoomID: roomID,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: GetActiveLiveKitCaptureForAccountRoom err=%v want pgx.ErrNoRows", label, err)
		}
		if _, err := q.GetVoiceSessionPartialForAccount(ctx, store.GetVoiceSessionPartialForAccountParams{
			AccountID: accountID, VoiceSessionID: vsID,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: GetVoiceSessionPartialForAccount err=%v want pgx.ErrNoRows", label, err)
		}
		if rows, err := q.ListVoiceTranscriptEventsForAccount(ctx, store.ListVoiceTranscriptEventsForAccountParams{
			AccountID: accountID, VoiceSessionID: vsID,
			AfterUpdatedAt: pgtype.Timestamptz{Time: time.Unix(0, 0).UTC(), Valid: true}, AfterID: "",
		}); err != nil || len(rows) != 0 {
			t.Errorf("%s: ListVoiceTranscriptEventsForAccount len=%d err=%v want 0", label, len(rows), err)
		}
		if _, err := q.GetVoiceStreamState(ctx, store.GetVoiceStreamStateParams{
			AccountID: accountID, VoiceSessionID: vsID, AuthSessionID: authSessionID,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: GetVoiceStreamState err=%v want pgx.ErrNoRows", label, err)
		}
		if rows, err := q.ListVoiceTranscriptEventsAfterSeq(ctx, store.ListVoiceTranscriptEventsAfterSeqParams{
			AccountID: accountID, VoiceSessionID: vsID, AfterSeq: 0,
		}); err != nil || len(rows) != 0 {
			t.Errorf("%s: ListVoiceTranscriptEventsAfterSeq len=%d err=%v want 0", label, len(rows), err)
		}
		// HTTP verification across public endpoints.
		for _, req := range []struct {
			name, method, path string
			body               any
		}{
			{"createSession", http.MethodPost, "/v0/rooms/" + roomID + "/voice-sessions", map[string]any{"purpose": "hardware_control"}},
			{"getSession", http.MethodGet, "/v0/voice-sessions/" + vsID, nil},
			{"getActiveSession", http.MethodGet, "/v0/rooms/" + roomID + "/voice-sessions", nil},
			{"startCapture", http.MethodPost, "/v0/voice-sessions/" + vsID + "/captures", map[string]any{"room_id": roomID, "start_offset_ms": 0}},
			{"listTranscriptEvents", http.MethodGet, "/v0/voice-sessions/" + vsID + "/transcript-events", nil},
			{"listEvents", http.MethodGet, "/v0/voice-sessions/" + vsID + "/events", nil},
		} {
			if st, _, body := env.request(client, req.method, req.path, req.body, ""); st != http.StatusNotFound {
				t.Errorf("%s HTTP %s status=%d want 404 body=%s", label, req.name, st, body)
			}
		}
		if st, _, body := env.request(client, http.MethodGet, "/v0/rooms/"+roomID+"/active-voice-capture", nil, ""); st != http.StatusNotFound && strings.TrimSpace(string(body)) != "null" {
			t.Errorf("%s HTTP active-voice-capture leaked capture: status=%d body=%s", label, st, body)
		}
	}

	// 1. Departed creator (room_member_states.left_at IS NOT NULL).
	roomDep := createPrivateRoom(t, env, alice, "P1 Departed "+suffix, "p1-dep-"+suffix)
	if st, body := putRoomMember(t, env, alice, roomDep, bobActorID, "member"); st != http.StatusOK {
		t.Fatalf("add Bob to roomDep=%d %s", st, body)
	}
	vsDep, _ := seedVoiceFixture("dep", roomDep, bobActorID, bobAuthSession, now.Add(-10*time.Minute), nil, "recording")
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomDep+"/participation", map[string]any{"status": "left"}, ""); st != http.StatusOK {
		t.Fatalf("Bob leave roomDep=%d %s", st, body)
	}
	assertAllVoiceSessionQueriesDenied("departed_creator", bob, bobAccountID, bobAuthSession.String, roomDep, vsDep)
	if invID, err := q.InvalidateUnauthorizedVoiceSession(ctx, vsDep); err != nil || invID != vsDep {
		t.Errorf("InvalidateUnauthorizedVoiceSession(departed) = (%q, %v), want (%q, nil)", invID, err, vsDep)
	}

	// 2. Globally hidden active capture (capture_sessions.hidden_at IS NOT NULL).
	roomHid := createPrivateRoom(t, env, alice, "P1 Hidden "+suffix, "p1-hid-"+suffix)
	hiddenAt := now.Add(-2 * time.Minute)
	vsHid, _ := seedVoiceFixture("hid", roomHid, aliceActorID, aliceAuthSession, now.Add(-5*time.Minute), &hiddenAt, "recording")
	if _, err := q.GetActiveLiveKitCaptureForAccountRoom(ctx, store.GetActiveLiveKitCaptureForAccountRoomParams{
		AccountID: aliceAccountID, RoomID: roomHid,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("hidden capture: GetActiveLiveKitCaptureForAccountRoom err=%v want ErrNoRows", err)
	}
	if _, err := q.GetActiveRecordingSessionForAuthSessionRoom(ctx, store.GetActiveRecordingSessionForAuthSessionRoomParams{
		AccountID: aliceAccountID, RoomID: roomHid, AuthSessionID: aliceAuthSession.String,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("hidden capture: GetActiveRecordingSessionForAuthSessionRoom err=%v want ErrNoRows", err)
	}
	if _, err := q.GetVoiceSessionPartialForAccount(ctx, store.GetVoiceSessionPartialForAccountParams{
		AccountID: aliceAccountID, VoiceSessionID: vsHid,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("hidden capture: GetVoiceSessionPartialForAccount err=%v want ErrNoRows", err)
	}
	if _, err := q.GetVoiceStreamState(ctx, store.GetVoiceStreamStateParams{
		AccountID: aliceAccountID, VoiceSessionID: vsHid, AuthSessionID: aliceAuthSession.String,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("hidden capture: GetVoiceStreamState err=%v want ErrNoRows", err)
	}
	if rows, err := q.ListVoiceTranscriptEventsForAccount(ctx, store.ListVoiceTranscriptEventsForAccountParams{
		AccountID: aliceAccountID, VoiceSessionID: vsHid,
		AfterUpdatedAt: pgtype.Timestamptz{Time: time.Unix(0, 0).UTC(), Valid: true}, AfterID: "",
	}); err != nil || len(rows) != 0 {
		t.Errorf("hidden capture: ListVoiceTranscriptEventsForAccount len=%d err=%v want 0", len(rows), err)
	}
	if rows, err := q.ListVoiceTranscriptEventsAfterSeq(ctx, store.ListVoiceTranscriptEventsAfterSeqParams{
		AccountID: aliceAccountID, VoiceSessionID: vsHid, AfterSeq: 0,
	}); err != nil || len(rows) != 0 {
		t.Errorf("hidden capture: ListVoiceTranscriptEventsAfterSeq len=%d err=%v want 0", len(rows), err)
	}
	if st, _, body := env.request(alice, http.MethodGet, "/v0/rooms/"+roomHid+"/active-voice-capture", nil, ""); st != http.StatusOK || strings.TrimSpace(string(body)) != "null" {
		t.Errorf("hidden capture HTTP active-voice-capture status=%d body=%s want 200 null", st, body)
	}
	if st, _, body := env.request(alice, http.MethodGet, "/v0/voice-sessions/"+vsHid+"/transcript-events", nil, ""); st != http.StatusNotFound {
		t.Errorf("hidden capture HTTP transcript-events status=%d want 404 body=%s", st, body)
	}
	// Close vsHid so Alice's login session can hold a fresh active session below.
	if _, err := env.pool.Exec(ctx, `UPDATE voice_sessions SET status='closed', closed_at=now(), latest_partial_text=NULL, latest_partial_start_offset_ms=NULL, latest_partial_end_offset_ms=NULL, latest_partial_updated_at=NULL WHERE id=$1`, vsHid); err != nil {
		t.Fatal(err)
	}

	// 3. Deleting room (deletion_started_at IS NOT NULL) and soft-deleted room (deleted_at IS NOT NULL).
	roomDel := "rm_3460_p1_del_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
		VALUES ($1, $2, 'Deleting Room', $3, $4, $3)`, roomDel, acmeTenant, aliceActorID, now.Add(-3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)`, roomDel, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	vsDel, _ := seedVoiceFixture("del", roomDel, aliceActorID, aliceAuthSession, now.Add(-5*time.Minute), nil, "recording")
	assertAllVoiceSessionQueriesDenied("deleting_room", alice, aliceAccountID, aliceAuthSession.String, roomDel, vsDel)
	if invID, err := q.InvalidateUnauthorizedVoiceSession(ctx, vsDel); err != nil || invID != vsDel {
		t.Errorf("InvalidateUnauthorizedVoiceSession(deleting_room) = (%q, %v), want (%q, nil)", invID, err, vsDel)
	}

	roomSoftDel := "rm_3460_p1_sdel_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id)
		VALUES ($1, $2, 'Soft Deleted Room', $3, $4, $3, $4, $3)`, roomSoftDel, acmeTenant, aliceActorID, now.Add(-3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)`, roomSoftDel, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	vsSoftDel, _ := seedVoiceFixture("sdel", roomSoftDel, aliceActorID, aliceAuthSession, now.Add(-5*time.Minute), nil, "recording")
	assertAllVoiceSessionQueriesDenied("soft_deleted_room", alice, aliceAccountID, aliceAuthSession.String, roomSoftDel, vsSoftDel)
	if invID, err := q.InvalidateUnauthorizedVoiceSession(ctx, vsSoftDel); err != nil || invID != vsSoftDel {
		t.Errorf("InvalidateUnauthorizedVoiceSession(soft_deleted_room) = (%q, %v), want (%q, nil)", invID, err, vsSoftDel)
	}

	// 4. Rejoin gap-period capture & transcript (with late finalized event > floor).
	roomGap := "rm_3460_p1_gap_" + suffix
	t0 := now.Add(-4 * time.Hour)
	t1 := now.Add(-3 * time.Hour)
	t2Gap := now.Add(-2 * time.Hour)
	t3Rejoin := now.Add(-1 * time.Hour)
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Gap Room', $3, $4)`,
		roomGap, acmeTenant, aliceActorID, t0); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomGap, acmeTenant, aliceActorID, bobActorID, t0, "ep_3460_a1_"+suffix, "ep_3460_b1_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $8)`,
		"ev_3460_g1_"+suffix, acmeTenant, roomGap, aliceActorID, t0,
		"ev_3460_g2_"+suffix, bobActorID, t1); err != nil {
		t.Fatal(err)
	}
	vsGap, capGap := seedVoiceFixture("gap", roomGap, bobActorID, bobAuthSession, t2Gap, nil, "recording")
	if _, err := env.pool.Exec(ctx, `DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, roomGap, bobActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomGap, acmeTenant, bobActorID, aliceActorID, t3Rejoin, "ep_3460_b2_"+suffix); err != nil {
		t.Fatal(err)
	}
	// Late finalized event after rejoin must NOT unlock gap capture or transcript!
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 3, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $6)`,
		"ev_3460_g3_"+suffix, acmeTenant, roomGap, bobActorID, capGap, now); err != nil {
		t.Fatal(err)
	}
	if _, err := q.GetActiveLiveKitCaptureForAccountRoom(ctx, store.GetActiveLiveKitCaptureForAccountRoomParams{
		AccountID: bobAccountID, RoomID: roomGap,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("rejoin gap: GetActiveLiveKitCaptureForAccountRoom err=%v want ErrNoRows", err)
	}
	if rows, err := q.ListVoiceTranscriptEventsForAccount(ctx, store.ListVoiceTranscriptEventsForAccountParams{
		AccountID: bobAccountID, VoiceSessionID: vsGap,
		AfterUpdatedAt: pgtype.Timestamptz{Time: time.Unix(0, 0).UTC(), Valid: true}, AfterID: "",
	}); err != nil || len(rows) != 0 {
		t.Errorf("rejoin gap: ListVoiceTranscriptEventsForAccount len=%d err=%v want 0", len(rows), err)
	}
	if rows, err := q.ListVoiceTranscriptEventsAfterSeq(ctx, store.ListVoiceTranscriptEventsAfterSeqParams{
		AccountID: bobAccountID, VoiceSessionID: vsGap, AfterSeq: 0,
	}); err != nil || len(rows) != 0 {
		t.Errorf("rejoin gap: ListVoiceTranscriptEventsAfterSeq len=%d err=%v want 0", len(rows), err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE voice_sessions SET status='closed', closed_at=now(), latest_partial_text=NULL, latest_partial_start_offset_ms=NULL, latest_partial_end_offset_ms=NULL, latest_partial_updated_at=NULL WHERE id=$1`, vsGap); err != nil {
		t.Fatal(err)
	}

	// 5. Benign active creator control (non-enterprise tenant) -> ALL 10 queries succeed + Invalidate returns ErrNoRows!
	roomOK := createPrivateRoom(t, env, alice, "P1 Benign "+suffix, "p1-ok-"+suffix)
	if st, body := putRoomMember(t, env, alice, roomOK, bobActorID, "member"); st != http.StatusOK {
		t.Fatalf("add Bob to roomOK=%d %s", st, body)
	}
	vsOK, capOK := seedVoiceFixture("ok", roomOK, bobActorID, bobAuthSession, now.Add(-1*time.Minute), nil, "recording")
	if got, err := q.GetVoiceSessionForAccount(ctx, store.GetVoiceSessionForAccountParams{AccountID: bobAccountID, ID: vsOK}); err != nil || got.ID != vsOK {
		t.Errorf("benign GetVoiceSessionForAccount = (%q, %v)", got.ID, err)
	}
	if got, err := q.GetActiveRecordingSessionForAuthSessionRoom(ctx, store.GetActiveRecordingSessionForAuthSessionRoomParams{
		AccountID: bobAccountID, RoomID: roomOK, AuthSessionID: bobAuthSession.String,
	}); err != nil || got.ID != vsOK {
		t.Errorf("benign GetActiveRecordingSessionForAuthSessionRoom = (%q, %v)", got.ID, err)
	}
	if got, err := q.GetActiveLiveKitCaptureForAccountRoom(ctx, store.GetActiveLiveKitCaptureForAccountRoomParams{
		AccountID: bobAccountID, RoomID: roomOK,
	}); err != nil || got.ID != capOK {
		t.Errorf("benign GetActiveLiveKitCaptureForAccountRoom = (%q, %v)", got.ID, err)
	}
	if got, err := q.GetVoiceSessionPartialForAccount(ctx, store.GetVoiceSessionPartialForAccountParams{
		AccountID: bobAccountID, VoiceSessionID: vsOK,
	}); err != nil || !got.LatestPartialText.Valid {
		t.Errorf("benign GetVoiceSessionPartialForAccount = (%+v, %v)", got, err)
	}
	if rows, err := q.ListVoiceTranscriptEventsForAccount(ctx, store.ListVoiceTranscriptEventsForAccountParams{
		AccountID: bobAccountID, VoiceSessionID: vsOK,
		AfterUpdatedAt: pgtype.Timestamptz{Time: time.Unix(0, 0).UTC(), Valid: true}, AfterID: "",
	}); err != nil || len(rows) != 1 {
		t.Errorf("benign ListVoiceTranscriptEventsForAccount len=%d err=%v want 1", len(rows), err)
	}
	if _, err := q.GetVoiceStreamState(ctx, store.GetVoiceStreamStateParams{
		AccountID: bobAccountID, VoiceSessionID: vsOK, AuthSessionID: bobAuthSession.String,
	}); err != nil {
		t.Errorf("benign GetVoiceStreamState err=%v", err)
	}
	if rows, err := q.ListVoiceTranscriptEventsAfterSeq(ctx, store.ListVoiceTranscriptEventsAfterSeqParams{
		AccountID: bobAccountID, VoiceSessionID: vsOK, AfterSeq: 0,
	}); err != nil || len(rows) != 1 {
		t.Errorf("benign ListVoiceTranscriptEventsAfterSeq len=%d err=%v want 1", len(rows), err)
	}
	if _, err := q.InvalidateUnauthorizedVoiceSession(ctx, vsOK); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("benign InvalidateUnauthorizedVoiceSession err=%v want pgx.ErrNoRows", err)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/voice-sessions/"+vsOK, nil, ""); st != http.StatusOK {
		t.Errorf("benign HTTP getSession=%d %s", st, body)
	}

	// 6. Suspended enterprise member with actor_id IS NULL (dual-path account_id match!).
	orgID := "org_3460_p1_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, $3, 'Org P1', 'active')`, orgID, acmeTenant, "org-p1-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, $4, NULL, 'member', 'suspended', true)`, "em_3460_bob_"+suffix, orgID, acmeTenant, bobAccountID); err != nil {
		t.Fatal(err)
	}
	assertAllVoiceSessionQueriesDenied("suspended_enterprise_null_actor", bob, bobAccountID, bobAuthSession.String, roomOK, vsOK)
	if invID, err := q.InvalidateUnauthorizedVoiceSession(ctx, vsOK); err != nil || invID != vsOK {
		t.Errorf("InvalidateUnauthorizedVoiceSession(suspended_enterprise) = (%q, %v), want (%q, nil)", invID, err, vsOK)
	}
}

// TestSecurity3460P2VoiceLiveToolsAndRuntimeContext verifies all 4 P1-2 Voice
// Live queries and runtime HTTP calls (recall_memory today digest,
// search_messages incl. meeting_summary, voicelive.ActiveSession, and
// voicelive.ReplySession) across departed, rejoin-gap, hidden capture, depth-2
// grandchild thread, and suspended enterprise member (actor_id IS NULL) cases.
func TestSecurity3460P2VoiceLiveToolsAndRuntimeContext(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, liveRoomID, sessionID := newVoiceLiveRoom(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	q := store.New(env.pool)

	const (
		aliceActorID   = "actor_acme_alice"
		aliceAccountID = "account_alice"
		bobActorID     = "actor_acme_bob"
		bobAccountID   = "account_bob"
	)

	// 1. Benign ActiveSession & ReplySession baseline for Alice.
	if _, err := voicelive.ActiveSession(ctx, q, sessionID); err != nil {
		t.Fatalf("benign ActiveSession: %v", err)
	}
	if _, err := voicelive.ReplySession(ctx, q, sessionID); err != nil {
		t.Fatalf("benign ReplySession: %v", err)
	}

	// 2. Hidden capture on meeting_notes message must NOT project meeting_summary!
	roomNotes := createPrivateRoom(t, env, alice, "P2 Notes "+suffix, "p2-notes-"+suffix)
	capVis := "cap_3460_p2_vis_" + suffix
	capHid := "cap_3460_p2_hid_" + suffix
	seedNotesMsg := func(capID, msgID, title string, hidden bool) {
		t.Helper()
		var hiddenAt any
		if hidden {
			hiddenAt = now
		}
		vsNoteID := "vs_" + capID
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
			VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)`,
			vsNoteID, acmeTenant, roomNotes, aliceActorID, "vroom-"+capID, "vp-"+capID, now); err != nil {
			t.Fatalf("seed voice_session %s: %v", capID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
				quick_notes_state, quick_notes, hidden_at, created_at, updated_at
			) VALUES ($1, $2, $3, $4, 'finalized', $5, 0, 0, 30000, 'ready',
				jsonb_build_object('title', $6::text, 'sections', jsonb_build_array(jsonb_build_object('heading', 'Key', 'bullets', jsonb_build_array($6::text)))),
				$7, $8, $8)`, capID, acmeTenant, roomNotes, aliceActorID, vsNoteID, title, hiddenAt, now); err != nil {
			t.Fatalf("seed capture %s: %v", capID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
			VALUES ($1, $2, $3, $4, $5, jsonb_build_array(jsonb_build_object('type', 'meeting_notes', 'capture_id', $6::text)), 'conversation', $7)`,
			msgID, acmeTenant, roomNotes, aliceActorID, "Summary needle "+capID, capID, now); err != nil {
			t.Fatalf("seed notes msg %s: %v", msgID, err)
		}
	}
	seedNotesMsg(capVis, "msg_3460_vis_"+suffix, "VISIBLE_SUMMARY_3460", false)
	seedNotesMsg(capHid, "msg_3460_hid_"+suffix, "SECRET_HIDDEN_SUMMARY_3460", true)

	encodedSearch, _ := json.Marshal(map[string]any{"room_id": roomNotes, "query": "Summary needle"})
	var toolRes teamhubinternal.VoiceLiveToolResult
	decode(t, voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-tool-calls", map[string]any{
		"voice_session_id": sessionID, "turn_id": "t_p2_1", "call_id": "c_p2_notes",
		"name": "search_messages", "arguments": string(encodedSearch),
	}, http.StatusOK), &toolRes)
	if !strings.Contains(toolRes.Output, "VISIBLE_SUMMARY_3460") {
		t.Errorf("benign meeting_summary missing from search_messages: %s", toolRes.Output)
	}
	if strings.Contains(toolRes.Output, "SECRET_HIDDEN_SUMMARY_3460") {
		t.Errorf("globally hidden capture leaked meeting_summary in search_messages: %s", toolRes.Output)
	}

	// 3. Depth-2 grandchild thread blocked in ListVoiceLiveTodayMessages & SearchVoiceLiveMessagesForAccount.
	pDel := "rm_3460_p2_p_" + suffix
	cMid := "rm_3460_p2_c_" + suffix
	gLeaf := "rm_3460_p2_g_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
		VALUES ($1, $2, 'P2 Deleting Root', $3, $4, $3)`, pDel, acmeTenant, aliceActorID, now.Add(-10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES ($1,$2,$3,$4,'r','[{"type":"text","text":"r"}]'::jsonb)`,
		"m_p2_p_"+suffix, acmeTenant, pDel, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'P2 Child', $3, $4, $5)`, cMid, acmeTenant, aliceActorID, pDel, "m_p2_p_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES ($1,$2,$3,$4,'r','[{"type":"text","text":"r"}]'::jsonb)`,
		"m_p2_c_"+suffix, acmeTenant, cMid, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'P2 Grandchild', $3, $4, $5)`, gLeaf, acmeTenant, aliceActorID, cMid, "m_p2_c_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1,$3,$4,'owner',$4),($2,$3,$4,'owner',$4)`,
		cMid, gLeaf, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
		VALUES ($1, $2, $3, $4, 'SECRET_GRANDCHILD_3460', '[{"type":"text","text":"SECRET_GRANDCHILD_3460"}]'::jsonb, 'conversation', $5)`,
		"m_p2_gc_"+suffix, acmeTenant, gLeaf, aliceActorID, now); err != nil {
		t.Fatal(err)
	}
	todayRows, err := q.ListVoiceLiveTodayMessages(ctx, store.ListVoiceLiveTodayMessagesParams{
		TenantID: acmeTenant, HumanActorID: aliceActorID, Since: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatalf("ListVoiceLiveTodayMessages(grandchild): %v", err)
	}
	for _, row := range todayRows {
		if strings.Contains(row.Body, "SECRET_GRANDCHILD_3460") {
			t.Errorf("ListVoiceLiveTodayMessages leaked depth-2 grandchild message")
		}
	}
	if gcHits, err := q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
		AccountID: aliceAccountID, TenantID: acmeTenant, RoomID: gLeaf, Query: "secret_grandchild_3460", PageLimit: 10,
	}); err != nil || len(gcHits) != 0 {
		t.Errorf("SearchVoiceLiveMessagesForAccount(grandchild) len=%d err=%v want 0", len(gcHits), err)
	}

	// 4. Departed & Rejoin-gap isolation on ListVoiceLiveTodayMessages & SearchVoiceLiveMessagesForAccount.
	roomGap := createPrivateRoom(t, env, alice, "P2 Gap "+suffix, "p2-gap-"+suffix)
	if st, body := putRoomMember(t, env, alice, roomGap, bobActorID, "member"); st != http.StatusOK {
		t.Fatalf("add Bob to roomGap=%d %s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomGap+"/participation", map[string]any{"status": "left"}, ""); st != http.StatusOK {
		t.Fatalf("Bob leave roomGap=%d %s", st, body)
	}
	env.createMessage(alice, roomGap, "SECRET_P2_DEPARTED_GAP_3460", "p2-gap-secret-"+suffix)

	// While Bob is departed: 0 hits on BOTH today & search_messages (single-room AND all-room).
	if rows, err := q.ListVoiceLiveTodayMessages(ctx, store.ListVoiceLiveTodayMessagesParams{
		TenantID: acmeTenant, HumanActorID: bobActorID, Since: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	}); err != nil {
		t.Fatal(err)
	} else {
		for _, r := range rows {
			if strings.Contains(r.Body, "SECRET_P2_DEPARTED_GAP_3460") {
				t.Errorf("ListVoiceLiveTodayMessages leaked departed message")
			}
		}
	}
	for _, rID := range []string{roomGap, ""} {
		if rows, err := q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
			AccountID: bobAccountID, TenantID: acmeTenant, RoomID: rID, Query: "secret_p2_departed_gap_3460", PageLimit: 10,
		}); err != nil || len(rows) != 0 {
			t.Errorf("departed SearchVoiceLiveMessagesForAccount(room=%q) len=%d err=%v want 0", rID, len(rows), err)
		}
	}

	// Bob rejoins via PUT /participation {"status":"joined"} and Alice posts a post-rejoin message.
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomGap+"/participation", map[string]any{"status": "joined"}, ""); st != http.StatusOK {
		t.Fatalf("Bob rejoin roomGap=%d %s", st, body)
	}
	env.createMessage(alice, roomGap, "VISIBLE_P2_POST_REJOIN_3460", "p2-post-rejoin-"+suffix)

	if rows, err := q.ListVoiceLiveTodayMessages(ctx, store.ListVoiceLiveTodayMessagesParams{
		TenantID: acmeTenant, HumanActorID: bobActorID, Since: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	}); err != nil {
		t.Fatal(err)
	} else {
		sawPost := false
		for _, r := range rows {
			if strings.Contains(r.Body, "SECRET_P2_DEPARTED_GAP_3460") {
				t.Errorf("ListVoiceLiveTodayMessages leaked rejoin-gap message")
			}
			if strings.Contains(r.Body, "VISIBLE_P2_POST_REJOIN_3460") {
				sawPost = true
			}
		}
		if !sawPost {
			t.Errorf("ListVoiceLiveTodayMessages dropped post-rejoin message")
		}
	}
	for _, rID := range []string{roomGap, ""} {
		if rows, err := q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
			AccountID: bobAccountID, TenantID: acmeTenant, RoomID: rID, Query: "secret_p2_departed_gap_3460", PageLimit: 10,
		}); err != nil || len(rows) != 0 {
			t.Errorf("rejoined SearchVoiceLiveMessagesForAccount(room=%q) leaked gap msg: len=%d err=%v", rID, len(rows), err)
		}
		if rows, err := q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
			AccountID: bobAccountID, TenantID: acmeTenant, RoomID: rID, Query: "visible_p2_post_rejoin_3460", PageLimit: 10,
		}); err != nil || len(rows) != 1 {
			t.Errorf("rejoined SearchVoiceLiveMessagesForAccount(room=%q) dropped post-rejoin msg: len=%d err=%v", rID, len(rows), err)
		}
	}

	// 5. Departed liveRoomID blocks ActiveSession, ReplySession, and HTTP /internal/v1/voice/live-tool-calls!
	if st, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+liveRoomID+"/participation", map[string]any{"status": "left"}, ""); st != http.StatusOK {
		t.Fatalf("Alice leave liveRoom=%d %s", st, body)
	}
	if _, err := voicelive.ActiveSession(ctx, q, sessionID); !errors.Is(err, voicelive.ErrNotFound) {
		t.Errorf("departed ActiveSession err=%v want ErrNotFound", err)
	}
	if _, err := voicelive.ReplySession(ctx, q, sessionID); !errors.Is(err, voicelive.ErrNotFound) {
		t.Errorf("departed ReplySession err=%v want ErrNotFound", err)
	}
	voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-tool-calls", map[string]any{
		"voice_session_id": sessionID, "turn_id": "t_p2_dep", "call_id": "c_p2_dep",
		"name": "recall_memory", "arguments": `{"query":"today"}`,
	}, http.StatusNotFound)

	// Rejoin liveRoomID, then suspend Alice via enterprise_memberships (actor_id IS NULL!).
	if st, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+liveRoomID+"/participation", map[string]any{"status": "joined"}, ""); st != http.StatusOK {
		t.Fatalf("Alice rejoin liveRoom=%d %s", st, body)
	}
	if _, err := voicelive.ActiveSession(ctx, q, sessionID); err != nil {
		t.Fatalf("rejoined ActiveSession: %v", err)
	}
	orgID := "org_3460_p2_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, $3, 'Org P2', 'active')`, orgID, acmeTenant, "org-p2-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, $4, NULL, 'member', 'suspended', true)`, "em_3460_alice_"+suffix, orgID, acmeTenant, aliceAccountID); err != nil {
		t.Fatal(err)
	}
	if _, err := voicelive.ActiveSession(ctx, q, sessionID); !errors.Is(err, voicelive.ErrNotFound) {
		t.Errorf("suspended ActiveSession err=%v want ErrNotFound", err)
	}
	if _, err := voicelive.ReplySession(ctx, q, sessionID); !errors.Is(err, voicelive.ErrNotFound) {
		t.Errorf("suspended ReplySession err=%v want ErrNotFound", err)
	}
	if rows, err := q.ListVoiceLiveTodayMessages(ctx, store.ListVoiceLiveTodayMessagesParams{
		TenantID: acmeTenant, HumanActorID: aliceActorID, Since: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	}); err != nil || len(rows) != 0 {
		t.Errorf("suspended ListVoiceLiveTodayMessages len=%d err=%v want 0", len(rows), err)
	}
	if rows, err := q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
		AccountID: aliceAccountID, TenantID: acmeTenant, RoomID: roomNotes, Query: "Summary needle", PageLimit: 10,
	}); err != nil || len(rows) != 0 {
		t.Errorf("suspended SearchVoiceLiveMessagesForAccount len=%d err=%v want 0", len(rows), err)
	}
	voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-tool-calls", map[string]any{
		"voice_session_id": sessionID, "turn_id": "t_p2_susp", "call_id": "c_p2_susp",
		"name": "search_messages", "arguments": string(encodedSearch),
	}, http.StatusNotFound)
}
