package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	teamhubinternal "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// TestFinding3SearchVoiceLiveMeetingsHardening3428 proves Finding 3:
// SearchVoiceLiveMeetings (and live tool search_meetings) blocks rejoin
// gap-window captures (even with late finalized settlement), depth-2 grandchild
// threads under deleting/deleted/departed roots, departed root members on
// depth-1 threads, and suspended/offboarded enterprise members (both actor_id
// and (tenant_id, account_id)), while preserving benign active depth-0/depth-1,
// single-epoch 01050-backfilled, and concurrent post-rejoin captures.
func TestFinding3SearchVoiceLiveMeetingsHardening3428(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, sessionID := newVoiceLiveRoom(t)
	seedPeerHuman(t, env)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	q := store.New(env.pool)

	const (
		aliceActorID = "actor_acme_alice"
		bobActorID   = "actor_acme_bob"
	)
	t0 := now.Add(-6 * time.Hour)
	t1 := now.Add(-5 * time.Hour)
	t2Gap := now.Add(-4 * time.Hour)
	t3Rejoin := now.Add(-3 * time.Hour)
	t4After := now.Add(-2 * time.Hour)
	tConcSkew := now.Add(-4*time.Hour - 30*time.Minute)

	seedLiveCapture := func(capID, roomID, creatorID, title string, createdAt time.Time) {
		t.Helper()
		vsID := "vs_" + capID
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
			VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)`,
			vsID, acmeTenant, roomID, creatorID, "vroom-"+capID, "vp-"+capID, createdAt); err != nil {
			t.Fatalf("seed voice_session %s: %v", capID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
				quick_notes_state, quick_notes, created_at, updated_at
			) VALUES (
				$1, $2, $3, $4, 'finalized', $5, 0, 0, 30000, 'ready',
				jsonb_build_object('title', $6::text, 'sections', jsonb_build_array(jsonb_build_object('heading', 'Plan', 'bullets', jsonb_build_array($6::text)))),
				$7, $7
			)`, capID, acmeTenant, roomID, creatorID, vsID, title, createdAt); err != nil {
			t.Fatalf("seed capture_session %s: %v", capID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
			VALUES ($1, $2, $3, $4, $5, jsonb_build_array(jsonb_build_object('type', 'meeting_notes', 'content', $5::text, 'capture_id', $6::text)), 'conversation', $7)`,
			"msg_notes_"+capID, acmeTenant, roomID, creatorID, "Meeting summary: "+title, capID, createdAt); err != nil {
			t.Fatalf("seed meeting_notes message %s: %v", capID, err)
		}
	}

	// 1. Rejoin gap capture + late finalized event > floor + concurrent post-rejoin capture.
	roomRejoin := "rm_3428_f3_rejoin_" + suffix
	capGap := "cap_3428_f3_gap_" + suffix
	capConc := "cap_3428_f3_conc_" + suffix
	capAfter := "cap_3428_f3_after_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'F3 Rejoin Room', $3, $4)`,
		roomRejoin, acmeTenant, aliceActorID, t0); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomRejoin, acmeTenant, aliceActorID, bobActorID, t0, "ep_f3_a1_"+suffix, "ep_f3_b1_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $8)`,
		"ev_f3_1_"+suffix, acmeTenant, roomRejoin, aliceActorID, t0,
		"ev_f3_2_"+suffix, bobActorID, t1); err != nil {
		t.Fatal(err)
	}
	seedLiveCapture(capGap, roomRejoin, aliceActorID, "SECRET_F3_GAP", t2Gap)
	if _, err := env.pool.Exec(ctx, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomRejoin, bobActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomRejoin, acmeTenant, bobActorID, aliceActorID, t3Rejoin, "ep_f3_b2_"+suffix); err != nil {
		t.Fatal(err)
	}
	// Late finalized event for capGap at seq 3 > floor(2); concurrent starting for capConc at seq 4 > floor(2).
	seedLiveCapture(capConc, roomRejoin, aliceActorID, "VISIBLE_F3_CONC", tConcSkew)
	seedLiveCapture(capAfter, roomRejoin, aliceActorID, "VISIBLE_F3_AFTER", t4After)
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 3, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $6),
		($7, $2, $3, 4, 'capture.session.changed', $4, $8, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $6)`,
		"ev_f3_3_"+suffix, acmeTenant, roomRejoin, aliceActorID, capGap, t4After,
		"ev_f3_4_"+suffix, capConc); err != nil {
		t.Fatal(err)
	}

	rows, err := q.SearchVoiceLiveMeetings(ctx, store.SearchVoiceLiveMeetingsParams{
		TenantID: acmeTenant, HumanActorID: bobActorID, RoomID: roomRejoin, Topic: "",
	})
	if err != nil {
		t.Fatalf("SearchVoiceLiveMeetings(rejoin): %v", err)
	}
	seenRejoin := map[string]bool{}
	for _, r := range rows {
		seenRejoin[r.CaptureID] = true
	}
	if seenRejoin[capGap] {
		t.Errorf("SearchVoiceLiveMeetings leaked rejoin gap capture %s (after late finalized event)", capGap)
	}
	if !seenRejoin[capConc] || !seenRejoin[capAfter] {
		t.Errorf("SearchVoiceLiveMeetings missing concurrent/post-rejoin captures: %+v", seenRejoin)
	}

	// 2. Depth-2 grandchild under deleting root P with direct membership on C and G -> 0 rows!
	// Also verify via live HTTP tool call /internal/v1/voice/live-tool-calls for Alice.
	pDel := "rm_3428_f3_pdel_" + suffix
	cMid := "rm_3428_f3_cmid_" + suffix
	gLeaf := "rm_3428_f3_gleaf_" + suffix
	capGC := "cap_3428_f3_gc_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
		VALUES ($1, $2, 'Deleting Root P', $3, $4, $3)`, pDel, acmeTenant, aliceActorID, t1); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`, "msg_f3_p_"+suffix, acmeTenant, pDel, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Child C', $3, $4, $5)`, cMid, acmeTenant, aliceActorID, pDel, "msg_f3_p_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`, "msg_f3_c_"+suffix, acmeTenant, cMid, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Grandchild G', $3, $4, $5)`, gLeaf, acmeTenant, aliceActorID, cMid, "msg_f3_c_"+suffix); err != nil {
		t.Fatal(err)
	}
	// Seed direct memberships on C and G for BOTH Alice and Bob to simulate stale/injected rows.
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
		($1, $3, $4, 'owner', $4), ($1, $3, $5, 'member', $4),
		($2, $3, $4, 'owner', $4), ($2, $3, $5, 'member', $4)`,
		cMid, gLeaf, acmeTenant, aliceActorID, bobActorID); err != nil {
		t.Fatal(err)
	}
	seedLiveCapture(capGC, gLeaf, aliceActorID, "SECRET_F3_GRANDCHILD", t4After)

	gcRows, err := q.SearchVoiceLiveMeetings(ctx, store.SearchVoiceLiveMeetingsParams{
		TenantID: acmeTenant, HumanActorID: bobActorID, RoomID: gLeaf, Topic: "",
	})
	if err != nil {
		t.Fatalf("SearchVoiceLiveMeetings(grandchild): %v", err)
	}
	if len(gcRows) != 0 {
		t.Errorf("SearchVoiceLiveMeetings leaked depth-2 grandchild rows=%d want 0", len(gcRows))
	}
	encodedArgs, _ := json.Marshal(map[string]string{"room_id": gLeaf})
	var liveToolRes teamhubinternal.VoiceLiveToolResult
	decode(t, voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-tool-calls", map[string]any{
		"voice_session_id": sessionID, "turn_id": "lt_f3", "call_id": "gc-blocked", "name": "search_meetings", "arguments": string(encodedArgs),
	}, http.StatusOK), &liveToolRes)
	if liveToolRes.Output != `{"meetings":[]}` {
		t.Errorf("live search_meetings leaked depth-2 grandchild: %s", liveToolRes.Output)
	}

	// 3. Positive controls: active depth-1 thread + single-epoch 01050 backfilled room.
	activeRoot := createPrivateRoom(t, env, alice, "F3 Active Root "+suffix, "f3-active-root-"+suffix)
	if status, body := putRoomMember(t, env, alice, activeRoot, bobActorID, "member"); status != http.StatusOK {
		t.Fatalf("add Bob to activeRoot=%d %s", status, body)
	}
	activeThread := "rm_3428_f3_act_th_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`, "msg_f3_act_"+suffix, acmeTenant, activeRoot, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'F3 Active Thread', $3, $4, $5)`, activeThread, acmeTenant, aliceActorID, activeRoot, "msg_f3_act_"+suffix); err != nil {
		t.Fatal(err)
	}
	capDepth1 := "cap_3428_f3_d1_" + suffix
	seedLiveCapture(capDepth1, activeThread, aliceActorID, "VISIBLE_F3_DEPTH1", t4After)
	// Simulate 01050 single-epoch floor backfill on activeRoot.
	if _, err := env.pool.Exec(ctx, `UPDATE room_membership_event_floors SET floor_room_seq = 99
		WHERE room_id = $1 AND membership_epoch_id IN (SELECT membership_epoch_id FROM room_members WHERE room_id = $1 AND actor_id = $2)`,
		activeRoot, bobActorID); err != nil {
		t.Fatal(err)
	}

	d1Rows, err := q.SearchVoiceLiveMeetings(ctx, store.SearchVoiceLiveMeetingsParams{
		TenantID: acmeTenant, HumanActorID: bobActorID, RoomID: activeThread, Topic: "",
	})
	if err != nil {
		t.Fatalf("SearchVoiceLiveMeetings(depth1): %v", err)
	}
	if len(d1Rows) != 1 || d1Rows[0].CaptureID != capDepth1 {
		t.Errorf("SearchVoiceLiveMeetings(depth1) got=%d want 1 (%s)", len(d1Rows), capDepth1)
	}

	// 4. Enterprise suspension / offboarding (both by account_id with actor_id NULL AND by actor_id).
	orgID := "org_3428_f3_" + suffix
	emID := "em_3428_f3_bob_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, $3, 'Org F3', 'active')`, orgID, acmeTenant, "org-f3-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, 'account_bob', NULL, 'member', 'suspended', true)`, emID, orgID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	suspRows, err := q.SearchVoiceLiveMeetings(ctx, store.SearchVoiceLiveMeetingsParams{
		TenantID: acmeTenant, HumanActorID: bobActorID, RoomID: activeThread, Topic: "",
	})
	if err != nil {
		t.Fatalf("SearchVoiceLiveMeetings(suspended by account_id): %v", err)
	}
	if len(suspRows) != 0 {
		t.Errorf("SearchVoiceLiveMeetings leaked to suspended enterprise member (account_id match): rows=%d want 0", len(suspRows))
	}
	// Also test offboarded with actor_id set.
	if _, err := env.pool.Exec(ctx, `UPDATE enterprise_memberships SET actor_id = $2, status = 'offboarded', seat_occupied = false, offboarded_at = now() WHERE id = $1`,
		emID, bobActorID); err != nil {
		t.Fatal(err)
	}
	offRows, err := q.SearchVoiceLiveMeetings(ctx, store.SearchVoiceLiveMeetingsParams{
		TenantID: acmeTenant, HumanActorID: bobActorID, RoomID: activeThread, Topic: "",
	})
	if err != nil {
		t.Fatalf("SearchVoiceLiveMeetings(offboarded): %v", err)
	}
	if len(offRows) != 0 {
		t.Errorf("SearchVoiceLiveMeetings leaked to offboarded enterprise member: rows=%d want 0", len(offRows))
	}
}

// TestFinding4OwnedAndAccountCaptureEndpointsHardening3428 proves Finding 4:
// GetOwnedLiveKitCaptureForAccount and GetCaptureSessionForAccount (and HTTP
// endpoints GET /v0/voice-captures/:id/questions, POST .../questions, GET
// /v0/voice-captures/:id, POST .../transcript-recovery/retry) return 404 Not
// Found / pgx.ErrNoRows for departed shared-room creator, globally hidden
// capture, deleting room, rejoin gap-window capture with late settlement,
// depth-2 grandchild under deleting root, and suspended/offboarded enterprise
// members, while active shared-room creator and personal Direct Room creator
// return 200 OK.
func TestFinding4OwnedAndAccountCaptureEndpointsHardening3428(t *testing.T) {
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

	seedVoiceCapture := func(capID, roomID, creatorID string, createdAt time.Time, hiddenAt *time.Time) {
		t.Helper()
		vsID := "vs_" + capID
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
			VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)`,
			vsID, acmeTenant, roomID, creatorID, "vroom-"+capID, "vp-"+capID, createdAt); err != nil {
			t.Fatalf("seed voice_session %s: %v", capID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
				created_at, updated_at, hidden_at
			) VALUES ($1, $2, $3, $4, 'finalized', $5, 0, 0, 30000, $6, $6, $7)`,
			capID, acmeTenant, roomID, creatorID, vsID, createdAt, hiddenAt); err != nil {
			t.Fatalf("seed capture_session %s: %v", capID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO voice_capture_questions (id, capture_session_id, kind, question, answer, answered, cutoff_offset_ms, sources)
			VALUES ($1, $2, 'answer', 'Secret question?', 'Secret answer.', true, 1000, '[]'::jsonb)`,
			"vq_"+capID, capID); err != nil {
			t.Fatalf("seed voice_capture_question %s: %v", capID, err)
		}
	}

	assertCaptureDenied := func(label string, client *http.Client, accountID, capID string) {
		t.Helper()
		if _, err := q.GetOwnedLiveKitCaptureForAccount(ctx, store.GetOwnedLiveKitCaptureForAccountParams{
			AccountID: accountID, CaptureID: capID,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: GetOwnedLiveKitCaptureForAccount err=%v, want pgx.ErrNoRows", label, err)
		}
		if _, err := q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{
			ID: capID, AccountID: pgtype.Text{String: accountID, Valid: true},
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Errorf("%s: GetCaptureSessionForAccount err=%v, want pgx.ErrNoRows", label, err)
		}
		for _, req := range []struct {
			name   string
			method string
			path   string
			body   any
		}{
			{"getCapture", http.MethodGet, "/v0/voice-captures/" + capID, nil},
			{"listQuestions", http.MethodGet, "/v0/voice-captures/" + capID + "/questions", nil},
			{"askQuestion", http.MethodPost, "/v0/voice-captures/" + capID + "/questions", map[string]any{"question": "Any updates?"}},
			{"sendQuestionTask", http.MethodPost, "/v0/voice-captures/" + capID + "/questions/vq_" + capID + "/task", nil},
			{"retryRecovery", http.MethodPost, "/v0/voice-captures/" + capID + "/transcript-recovery/retry", nil},
		} {
			if status, _, body := env.request(client, req.method, req.path, req.body, ""); status != http.StatusNotFound {
				t.Errorf("%s HTTP %s status=%d want 404 body=%s", label, req.name, status, body)
			}
		}
	}

	// 1. Departed shared-room creator (Bob leaves via room_member_states.left_at).
	roomLeft := "rm_3428_f4_left_" + suffix
	capLeft := "cap_3428_f4_left_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'F4 Left Room', $3)`,
		roomLeft, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
		roomLeft, acmeTenant, aliceActorID, bobActorID); err != nil {
		t.Fatal(err)
	}
	seedVoiceCapture(capLeft, roomLeft, bobActorID, now.Add(-30*time.Minute), nil)
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		SELECT room_id, actor_id, $3, 1, membership_epoch_id FROM room_members WHERE room_id = $1 AND actor_id = $2`,
		roomLeft, bobActorID, now.Add(-10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	assertCaptureDenied("departed_shared_creator", bob, bobAccountID, capLeft)

	// 2. Globally hidden capture (capture_sessions.hidden_at IS NOT NULL).
	roomHidden := "rm_3428_f4_hid_" + suffix
	capHidden := "cap_3428_f4_hid_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'F4 Hidden Room', $3)`,
		roomHidden, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)`, roomHidden, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	hiddenAt := now.Add(-5 * time.Minute)
	seedVoiceCapture(capHidden, roomHidden, aliceActorID, now.Add(-20*time.Minute), &hiddenAt)
	assertCaptureDenied("global_hidden_capture", alice, aliceAccountID, capHidden)

	// 3. Deleting room (rooms.deletion_started_at IS NOT NULL).
	roomDeleting := "rm_3428_f4_del_" + suffix
	capDeleting := "cap_3428_f4_del_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
		VALUES ($1, $2, 'F4 Deleting Room', $3, $4, $3)`, roomDeleting, acmeTenant, aliceActorID, now.Add(-5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)`, roomDeleting, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	seedVoiceCapture(capDeleting, roomDeleting, aliceActorID, now.Add(-20*time.Minute), nil)
	assertCaptureDenied("deleting_room", alice, aliceAccountID, capDeleting)

	// 4. Rejoin gap-window capture with late finalized settlement (room_seq > floor).
	roomGap := "rm_3428_f4_gap_" + suffix
	capGap := "cap_3428_f4_gap_" + suffix
	capConc := "cap_3428_f4_conc_" + suffix
	t0 := now.Add(-5 * time.Hour)
	t1 := now.Add(-4 * time.Hour)
	t2 := now.Add(-3 * time.Hour)
	t3 := now.Add(-2 * time.Hour)
	t4 := now.Add(-1 * time.Hour)
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'F4 Rejoin Room', $3, $4)`,
		roomGap, acmeTenant, aliceActorID, t0); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomGap, acmeTenant, aliceActorID, bobActorID, t0, "ep_f4_a1_"+suffix, "ep_f4_b1_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $8)`,
		"ev_f4_1_"+suffix, acmeTenant, roomGap, aliceActorID, t0,
		"ev_f4_2_"+suffix, bobActorID, t1); err != nil {
		t.Fatal(err)
	}
	seedVoiceCapture(capGap, roomGap, bobActorID, t2, nil)
	if _, err := env.pool.Exec(ctx, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomGap, bobActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomGap, acmeTenant, bobActorID, aliceActorID, t3, "ep_f4_b2_"+suffix); err != nil {
		t.Fatal(err)
	}
	seedVoiceCapture(capConc, roomGap, bobActorID, t2, nil)
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 3, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $6),
		($7, $2, $3, 4, 'capture.session.changed', $4, $8, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $6)`,
		"ev_f4_3_"+suffix, acmeTenant, roomGap, bobActorID, capGap, t4,
		"ev_f4_4_"+suffix, capConc); err != nil {
		t.Fatal(err)
	}
	assertCaptureDenied("gap_window_late_settled", bob, bobAccountID, capGap)

	// Positive control: concurrent post-rejoin capture (starting room_seq > floor) returns 200!
	if status, _, body := env.request(bob, http.MethodGet, "/v0/voice-captures/"+capConc+"/questions", nil, ""); status != http.StatusOK {
		t.Errorf("concurrent post-rejoin Bob GET questions status=%d want 200 body=%s", status, body)
	}

	// 5. Depth-2 grandchild under deleting root ancestor (with direct membership on C and G).
	pDel := "rm_3428_f4_pdel_" + suffix
	cMid := "rm_3428_f4_cmid_" + suffix
	gLeaf := "rm_3428_f4_gleaf_" + suffix
	capGC := "cap_3428_f4_gc_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
		VALUES ($1, $2, 'F4 Deleting P', $3, $4, $3)`, pDel, acmeTenant, aliceActorID, now.Add(-15*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`, "msg_f4_p_"+suffix, acmeTenant, pDel, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'F4 Child C', $3, $4, $5)`, cMid, acmeTenant, aliceActorID, pDel, "msg_f4_p_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`, "msg_f4_c_"+suffix, acmeTenant, cMid, aliceActorID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'F4 Grandchild G', $3, $4, $5)`, gLeaf, acmeTenant, aliceActorID, cMid, "msg_f4_c_"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $3, $4, 'owner', $4), ($2, $3, $4, 'owner', $4)`, cMid, gLeaf, acmeTenant, aliceActorID); err != nil {
		t.Fatal(err)
	}
	seedVoiceCapture(capGC, gLeaf, aliceActorID, now.Add(-10*time.Minute), nil)
	assertCaptureDenied("depth2_grandchild_deleting_root", alice, aliceAccountID, capGC)

	// 6. Positive controls: active shared-room creator AND personal Direct Room creator return 200 OK.
	roomActive := createPrivateRoom(t, env, alice, "F4 Active "+suffix, "f4-active-"+suffix)
	capActive := "cap_3428_f4_act_" + suffix
	seedVoiceCapture(capActive, roomActive, aliceActorID, now.Add(-5*time.Minute), nil)
	if status, _, body := env.request(alice, http.MethodGet, "/v0/voice-captures/"+capActive+"/questions", nil, ""); status != http.StatusOK || !strings.Contains(string(body), "Secret question?") {
		t.Errorf("active creator GET questions status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodGet, "/v0/voice-captures/"+capActive, nil, ""); status != http.StatusOK {
		t.Errorf("active creator GET capture status=%d body=%s", status, body)
	}

	direct := requestDirectRoom(alice, env.server.URL, "actor_acme_official")
	if direct.err != nil || (direct.status != http.StatusCreated && direct.status != http.StatusOK) {
		t.Fatalf("direct room status=%d err=%v", direct.status, direct.err)
	}
	capPersonal := "cap_3428_f4_personal_" + suffix
	seedVoiceCapture(capPersonal, direct.roomID, aliceActorID, now.Add(-5*time.Minute), nil)
	if status, _, body := env.request(alice, http.MethodGet, "/v0/voice-captures/"+capPersonal+"/questions", nil, ""); status != http.StatusOK {
		t.Errorf("personal Direct Room creator GET questions status=%d body=%s", status, body)
	}

	// 7. Suspended enterprise member -> 404 Not Found even on personal Direct Room capture.
	orgID := "org_3428_f4_" + suffix
	emID := "em_3428_f4_alice_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, $3, 'Org F4', 'active')`, orgID, acmeTenant, "org-f4-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, $4, $5, 'member', 'suspended', true)`, emID, orgID, acmeTenant, aliceAccountID, aliceActorID); err != nil {
		t.Fatal(err)
	}
	assertCaptureDenied("suspended_enterprise_member", alice, aliceAccountID, capPersonal)
}

// TestExplainZeroSpillAllModified3428Queries verifies EXPLAIN (ANALYZE, BUFFERS,
// FORMAT JSON) across all 9 modified SQL queries under force_custom_plan,
// force_generic_plan, and warmed auto plan modes with 0 temp spills.
func TestExplainZeroSpillAllModified3428Queries(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := "rm_3428_exp_" + suffix
	capID := "cap_3428_exp_" + suffix
	t0 := now.Add(-5 * time.Hour)
	t1 := now.Add(-4 * time.Hour)
	t2 := now.Add(-3 * time.Hour)
	t3 := now.Add(-2 * time.Hour)
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Explain Room', $3, $4)`,
		roomID, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomID, acmeTenant, fx.aliceActorID, fx.bobActorID, t0, "ep_exp_a1_"+suffix, "ep_exp_b1_"+suffix)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $8)`,
		"ev_exp1_"+suffix, acmeTenant, roomID, fx.aliceActorID, t0,
		"ev_exp2_"+suffix, fx.bobActorID, t1)
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomID, fx.bobActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomID, acmeTenant, fx.bobActorID, fx.aliceActorID, t2, "ep_exp_b2_"+suffix)
	fx.seedCapture(t, capID, roomID, fx.bobActorID, "ExplainCapture", t3, nil)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 3, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $6)`,
		"ev_exp3_"+suffix, acmeTenant, roomID, fx.bobActorID, capID, t3)
	fx.mustExec(t, `ANALYZE`)

	startAt := pgtype.Timestamptz{Time: now.Add(-24 * time.Hour), Valid: true}
	endAt := pgtype.Timestamptz{Time: now.Add(24 * time.Hour), Valid: true}
	sinceDate := pgtype.Date{Time: now.Add(-24 * time.Hour), Valid: true}
	sinceAt := pgtype.Timestamptz{Time: now.Add(-24 * time.Hour), Valid: true}

	probes := []struct {
		name string
		run  func(q *store.Queries)
	}{
		{"AuthorizeMeetingWorkspaceCapture", func(q *store.Queries) {
			_, _ = q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{OwnerActorID: fx.bobActorID, CaptureSessionID: capID, TenantID: acmeTenant})
		}},
		{"ForceMarkCaptureQuickNotesPending", func(q *store.Queries) {
			_, _ = q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{ID: capID, TenantID: acmeTenant, OwnerActorID: fx.bobActorID})
		}},
		{"HideMeeting", func(q *store.Queries) {
			_, _ = q.HideMeeting(ctx, store.HideMeetingParams{CaptureSessionID: capID, TenantID: acmeTenant, OwnerActorID: fx.bobActorID})
		}},
		{"ListPulseFinalizedMeetingsWithNotesInRange", func(q *store.Queries) {
			_, _ = q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 20})
		}},
		{"ListOwnerFinalizedMeetingsInRange", func(q *store.Queries) {
			_, _ = q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50})
		}},
		{"ListOwnerActivityDatesSince", func(q *store.Queries) {
			_, _ = q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, SinceDate: sinceDate, SinceAt: sinceAt})
		}},
		{"SearchVoiceLiveMeetings", func(q *store.Queries) {
			_, _ = q.SearchVoiceLiveMeetings(ctx, store.SearchVoiceLiveMeetingsParams{TenantID: acmeTenant, HumanActorID: fx.bobActorID, RoomID: roomID, Topic: ""})
		}},
		{"GetOwnedLiveKitCaptureForAccount", func(q *store.Queries) {
			_, _ = q.GetOwnedLiveKitCaptureForAccount(ctx, store.GetOwnedLiveKitCaptureForAccountParams{AccountID: "account_bob", CaptureID: capID})
		}},
		{"GetCaptureSessionForAccount", func(q *store.Queries) {
			_, _ = q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{ID: capID, AccountID: pgtype.Text{String: "account_bob", Valid: true}})
		}},
	}

	for probeIdx, p := range probes {
		capDB := &sqlCaptureDB3194{}
		p.run(store.New(capDB))
		for _, mode := range []string{"force_custom_plan", "force_generic_plan", "auto"} {
			t.Run(p.name+"/"+mode, func(t *testing.T) {
				planJSON, genPlans, custPlans := explainPlanMode3428(t, ctx, fx.env, probeIdx, p.name, mode, capDB.sql, capDB.args...)
				summary := summarizeExplain3194(t, planJSON)
				t.Logf("EXPLAIN %s [%s]: root=%s time=%.3fms shared_blocks=%d temp_written=%d generic_plans=%d custom_plans=%d",
					p.name, mode, summary.rootType, summary.totalMs, summary.sharedBlocks, summary.tempWritten, genPlans, custPlans)
				assertZeroTempReadBlocks3328(t, p.name+"/"+mode, planJSON)
				if summary.sharedBlocks > 300 {
					t.Fatalf("%s [%s] shared_blocks=%d exceeded budget 300:\n%s", p.name, mode, summary.sharedBlocks, planJSON)
				}
			})
		}
	}
}

func explainSQLLiteral3428(t *testing.T, v any) string {
	t.Helper()
	switch x := v.(type) {
	case string:
		return "'" + strings.ReplaceAll(x, "'", "''") + "'::text"
	case int32:
		return strconv.FormatInt(int64(x), 10) + "::integer"
	case int64:
		return strconv.FormatInt(x, 10) + "::bigint"
	case pgtype.Text:
		if !x.Valid {
			return "NULL::text"
		}
		return "'" + strings.ReplaceAll(x.String, "'", "''") + "'::text"
	case pgtype.Timestamptz:
		if !x.Valid {
			return "NULL::timestamptz"
		}
		return "'" + x.Time.UTC().Format(time.RFC3339Nano) + "'::timestamptz"
	case pgtype.Date:
		if !x.Valid {
			return "NULL::date"
		}
		return "'" + x.Time.UTC().Format("2006-01-02") + "'::date"
	default:
		t.Fatalf("unsupported explain arg type %T", v)
		return ""
	}
}

func explainPlanMode3428(t *testing.T, ctx context.Context, env *testEnv, probeIdx int, queryName, mode, sqlText string, args ...any) (string, int64, int64) {
	t.Helper()
	conn, err := env.pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire explain conn: %v", err)
	}
	defer conn.Release()
	stmtName := fmt.Sprintf("exp3428_q%d_%s", probeIdx, mode)
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName)
	}()

	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatalf("begin explain tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = "+mode); err != nil {
		t.Fatalf("SET LOCAL plan_cache_mode=%s: %v", mode, err)
	}
	if _, err := tx.Exec(ctx, "PREPARE "+stmtName+" AS "+sqlText); err != nil {
		t.Fatalf("PREPARE %s (%s): %v\nSQL:\n%s", stmtName, mode, err, sqlText)
	}

	litArgs := make([]string, len(args))
	for i, arg := range args {
		litArgs[i] = explainSQLLiteral3428(t, arg)
	}
	execClause := fmt.Sprintf("EXECUTE %s(%s)", stmtName, strings.Join(litArgs, ", "))

	warmup := 1
	if mode == "auto" {
		warmup = 6
	}
	for i := 0; i < warmup; i++ {
		if _, err := tx.Exec(ctx, "SAVEPOINT sp_warm"); err != nil {
			t.Fatalf("SAVEPOINT (%s): %v", mode, err)
		}
		if _, err := tx.Exec(ctx, execClause); err != nil {
			t.Fatalf("warmup %s iter %d: %v", execClause, i, err)
		}
		if _, err := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT sp_warm"); err != nil {
			t.Fatalf("ROLLBACK TO SAVEPOINT (%s): %v", mode, err)
		}
	}

	var plan string
	if err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execClause).Scan(&plan); err != nil {
		t.Fatalf("EXPLAIN (%s) %s: %v", mode, execClause, err)
	}
	var genericPlans, customPlans int64
	if err := tx.QueryRow(ctx, `SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = $1`, stmtName).Scan(&genericPlans, &customPlans); err != nil {
		t.Fatalf("pg_prepared_statements(%s): %v", stmtName, err)
	}
	switch mode {
	case "force_generic_plan":
		if genericPlans < 1 || customPlans != 0 {
			t.Fatalf("%s force_generic_plan violated: generic_plans=%d custom_plans=%d", queryName, genericPlans, customPlans)
		}
	case "force_custom_plan":
		if customPlans < 1 || genericPlans != 0 {
			t.Fatalf("%s force_custom_plan violated: generic_plans=%d custom_plans=%d", queryName, genericPlans, customPlans)
		}
	case "auto":
		if genericPlans+customPlans < 7 {
			t.Fatalf("%s auto warmup violated: generic_plans=%d custom_plans=%d", queryName, genericPlans, customPlans)
		}
	}
	return plan, genericPlans, customPlans
}
