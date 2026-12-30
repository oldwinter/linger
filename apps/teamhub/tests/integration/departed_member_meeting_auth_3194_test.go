package integration_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fixture3194Meetings struct {
	env                 *testEnv
	alice               *http.Client
	bob                 *http.Client
	aliceActorID        string
	bobActorID          string
	bobAgentToken       string
	parentRoomID        string
	threadRoomID        string
	deletingRoomID      string
	delParentRoomID     string
	threadUnderDelID    string
	deletedParentRoomID string
	threadUnderGoneID   string
	capParentID         string
	capThreadID         string
	capDeletingID       string
	capThreadUnderDelID string
	capThreadUnderGone  string
}

func seedDepartedMemberMeetings3194(t *testing.T) *fixture3194Meetings {
	t.Helper()
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id FROM actors WHERE tenant_id = $1 AND account_id = 'account_alice' AND kind = 'human'
	`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatalf("resolve alice actor: %v", err)
	}
	const bobActorID = "actor_acme_bob"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	// Provision Bob's Another Me agent and issue a managed Bearer credential so
	// PR #3123 Agent API endpoints run against real TeamHub auth and PostgreSQL.
	bobAgentActorID := "actor_acme_bob_am_" + suffix
	bobAgentMgmtID := "mgmt_bob_am_" + suffix
	bobDirectRoomID := "rm_bob_direct_" + suffix
	mustExec(`
		INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe', NULL, $3)
	`, bobAgentActorID, acmeTenant, "bob_am_"+suffix)
	mustExec(`
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_management_id, agent_type, status,
			instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id,
			represented_human_actor_id, user_artifact_owner_actor_id, created_by_actor_id, visibility_scope
		) VALUES (
			$1, $2, $3, 'anotherme', 'active',
			'Assist Bob', 'test-model', $4, 'codex', $5,
			$6, $6, $6, 'sponsor'
		)
	`, bobAgentActorID, acmeTenant, bobAgentMgmtID, "comp_bob_"+suffix, "wg_bob_"+suffix, bobActorID)
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
		VALUES ($1, $2, 'Bob Direct', $3, $3, $4)
	`, bobDirectRoomID, acmeTenant, bobActorID, bobAgentActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, bobDirectRoomID, acmeTenant, bobActorID, bobAgentActorID)
	issued, err := agentcredential.New(env.pool).IssueManaged(ctx, bobAgentMgmtID, "3194-bob-agent")
	if err != nil {
		t.Fatalf("issue bob agent credential: %v", err)
	}

	parentRoomID := "rm_3194_parent_" + suffix
	threadRoomID := "rm_3194_thread_" + suffix
	deletingRoomID := "rm_3194_deleting_" + suffix
	delParentRoomID := "rm_3194_delparent_" + suffix
	threadUnderDelID := "rm_3194_th_under_del_" + suffix
	deletedParentRoomID := "rm_3194_goneparent_" + suffix
	threadUnderGoneID := "rm_3194_th_under_gone_" + suffix

	// 1. Active parent room with Alice and Bob; Bob departs 1 hour ago on parent.
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Parent Room 3194', $3)
	`, parentRoomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, parentRoomID, acmeTenant, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		SELECT m.room_id, m.actor_id, now() - interval '1 hour', 5, m.membership_epoch_id
		FROM room_members m
		WHERE m.room_id = $1 AND m.actor_id = $2
	`, parentRoomID, bobActorID)

	// 2. Child thread created AFTER Bob departed (so Bob has NO room_member_states row on threadRoomID).
	rootMsgParent := "msg_3194_root_parent_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'Post-departure thread root', '[{"type":"text","text":"Post-departure thread root"}]'::jsonb)
	`, rootMsgParent, acmeTenant, parentRoomID, aliceActorID)
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Post-Departure Thread 3194', $3, $4, $5)
	`, threadRoomID, acmeTenant, aliceActorID, parentRoomID, rootMsgParent)

	// 3. Room currently deleting (deletion_started_at IS NOT NULL, deleted_at IS NULL).
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id
		) VALUES ($1, $2, 'Deleting Room 3194', $3, now() - interval '5 minutes', $3)
	`, deletingRoomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, deletingRoomID, acmeTenant, aliceActorID, bobActorID)

	// 4. Child thread whose parent is deleting (thread itself still has NULL deletion_started_at/deleted_at).
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id
		) VALUES ($1, $2, 'Deleting Parent 3194', $3, now() - interval '5 minutes', $3)
	`, delParentRoomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, delParentRoomID, acmeTenant, aliceActorID, bobActorID)
	rootMsgDelParent := "msg_3194_root_delparent_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'Deleting parent root', '[{"type":"text","text":"Deleting parent root"}]'::jsonb)
	`, rootMsgDelParent, acmeTenant, delParentRoomID, aliceActorID)
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Thread Under Deleting Parent', $3, $4, $5)
	`, threadUnderDelID, acmeTenant, aliceActorID, delParentRoomID, rootMsgDelParent)

	// 5. Child thread whose parent is already soft-deleted (deleted_at IS NOT NULL).
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id
		) VALUES ($1, $2, 'Deleted Parent 3194', $3, now() - interval '10 minutes', $3, now() - interval '5 minutes', $3)
	`, deletedParentRoomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, deletedParentRoomID, acmeTenant, aliceActorID, bobActorID)
	rootMsgGoneParent := "msg_3194_root_goneparent_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, $4, 'Deleted parent root', '[{"type":"text","text":"Deleted parent root"}]'::jsonb)
	`, rootMsgGoneParent, acmeTenant, deletedParentRoomID, aliceActorID)
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Thread Under Deleted Parent', $3, $4, $5)
	`, threadUnderGoneID, acmeTenant, aliceActorID, deletedParentRoomID, rootMsgGoneParent)

	seedCapture := func(capID, roomID, title string) {
		t.Helper()
		vsID := "vs_" + capID
		mustExec(`
			INSERT INTO voice_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, purpose,
				provider_room_name, participant_identity, closed_at
			) VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, now())
		`, vsID, acmeTenant, roomID, aliceActorID, "vroom-"+capID, "vp-"+capID)
		mustExec(`
			INSERT INTO capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
				quick_notes_state, quick_notes
			) VALUES (
				$1, $2, $3, $4, 'finalized', $5, 0, 0, 30000, 'ready',
				jsonb_build_object('title', $6::text, 'sections', jsonb_build_array(jsonb_build_object('heading', 'Decisions', 'bullets', jsonb_build_array('Confidential ' || $6::text))))
			)
		`, capID, acmeTenant, roomID, aliceActorID, vsID, title)
		mustExec(`
			INSERT INTO voice_transcript_segments (
				id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
				start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id
			) VALUES (
				$1, $2, $3, $4, 0, 'live', 1000, 5000,
				'Confidential post-departure segment for ' || $5::text,
				'confidential post-departure segment for ' || lower($5::text),
				'speech', 'spk_1'
			)
		`, "seg_"+capID, "ev_"+capID, vsID, capID, title)
	}

	capParentID := "cap_3194_parent_" + suffix
	capThreadID := "cap_3194_thread_" + suffix
	capDeletingID := "cap_3194_deleting_" + suffix
	capThreadUnderDelID := "cap_3194_th_del_" + suffix
	capThreadUnderGone := "cap_3194_th_gone_" + suffix

	seedCapture(capParentID, parentRoomID, "Post-Departure Parent Sync")
	seedCapture(capThreadID, threadRoomID, "Post-Departure Thread Sync")
	seedCapture(capDeletingID, deletingRoomID, "Deleting Room Sync")
	seedCapture(capThreadUnderDelID, threadUnderDelID, "Thread Under Deleting Parent Sync")
	seedCapture(capThreadUnderGone, threadUnderGoneID, "Thread Under Deleted Parent Sync")

	return &fixture3194Meetings{
		env:                 env,
		alice:               alice,
		bob:                 bob,
		aliceActorID:        aliceActorID,
		bobActorID:          bobActorID,
		bobAgentToken:       issued.AccessToken,
		parentRoomID:        parentRoomID,
		threadRoomID:        threadRoomID,
		deletingRoomID:      deletingRoomID,
		delParentRoomID:     delParentRoomID,
		threadUnderDelID:    threadUnderDelID,
		deletedParentRoomID: deletedParentRoomID,
		threadUnderGoneID:   threadUnderGoneID,
		capParentID:         capParentID,
		capThreadID:         capThreadID,
		capDeletingID:       capDeletingID,
		capThreadUnderDelID: capThreadUnderDelID,
		capThreadUnderGone:  capThreadUnderGone,
	}
}

func agentAPIRequest3194(t *testing.T, serverURL, token, method, path string, body any) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal agent request: %v", err)
		}
		reader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, serverURL+path, reader)
	if err != nil {
		t.Fatalf("new agent request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do agent request %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read agent response: %v", err)
	}
	return resp.StatusCode, raw
}

func TestMeetingWorkspaceAndHideDenyDepartedThreadAndDeletingRooms3194(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := seedDepartedMemberMeetings3194(t)
	ctx := t.Context()
	q := store.New(fx.env.pool)

	// 1. Store-layer checks: AuthorizeMeetingWorkspaceCapture, ForceMarkCaptureQuickNotesPending, HideMeeting.
	deniedForBob := []struct {
		label     string
		captureID string
	}{
		{"departed_parent", fx.capParentID},
		{"departed_child_thread", fx.capThreadID},
		{"deleting_room", fx.capDeletingID},
		{"thread_under_deleting_parent", fx.capThreadUnderDelID},
		{"thread_under_deleted_parent", fx.capThreadUnderGone},
	}
	for _, tc := range deniedForBob {
		t.Run("store/bob_denied/"+tc.label, func(t *testing.T) {
			if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
				OwnerActorID:     fx.bobActorID,
				CaptureSessionID: tc.captureID,
				TenantID:         acmeTenant,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Errorf("AuthorizeMeetingWorkspaceCapture(bob, %s) err = %v, want pgx.ErrNoRows", tc.label, err)
			}
			if _, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
				ID:           tc.captureID,
				TenantID:     acmeTenant,
				OwnerActorID: fx.bobActorID,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Errorf("ForceMarkCaptureQuickNotesPending(bob, %s) err = %v, want pgx.ErrNoRows", tc.label, err)
			}
			found, err := q.HideMeeting(ctx, store.HideMeetingParams{
				CaptureSessionID: tc.captureID,
				TenantID:         acmeTenant,
				OwnerActorID:     fx.bobActorID,
			})
			if err != nil {
				t.Fatalf("HideMeeting(bob, %s): %v", tc.label, err)
			}
			if found {
				t.Errorf("HideMeeting(bob, %s) = true, want false", tc.label)
			}
		})
	}

	// Deleting rooms and threads under deleting/deleted parents must also deny even the creator (Alice).
	deniedForAlice := []struct {
		label     string
		captureID string
	}{
		{"deleting_room", fx.capDeletingID},
		{"thread_under_deleting_parent", fx.capThreadUnderDelID},
		{"thread_under_deleted_parent", fx.capThreadUnderGone},
	}
	for _, tc := range deniedForAlice {
		t.Run("store/alice_denied/"+tc.label, func(t *testing.T) {
			if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
				OwnerActorID:     fx.aliceActorID,
				CaptureSessionID: tc.captureID,
				TenantID:         acmeTenant,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Errorf("AuthorizeMeetingWorkspaceCapture(alice, %s) err = %v, want pgx.ErrNoRows", tc.label, err)
			}
			if _, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
				ID:           tc.captureID,
				TenantID:     acmeTenant,
				OwnerActorID: fx.aliceActorID,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Errorf("ForceMarkCaptureQuickNotesPending(alice, %s) err = %v, want pgx.ErrNoRows", tc.label, err)
			}
			found, err := q.HideMeeting(ctx, store.HideMeetingParams{
				CaptureSessionID: tc.captureID,
				TenantID:         acmeTenant,
				OwnerActorID:     fx.aliceActorID,
			})
			if err != nil {
				t.Fatalf("HideMeeting(alice, %s): %v", tc.label, err)
			}
			if found {
				t.Errorf("HideMeeting(alice, %s) = true, want false", tc.label)
			}
		})
	}

	// 2. Human UI HTTP endpoints: departed Bob gets 404 across memo, transcript,
	// transcript edits, speaker upsert/delete, and hide for child thread and deleting rooms.
	for _, tc := range deniedForBob {
		base := "/v0/tenants/" + acmeTenant + "/me/meetings/" + tc.captureID
		if status, _, body := fx.env.request(fx.bob, http.MethodGet, base+"/memo", nil, ""); status != http.StatusNotFound {
			t.Fatalf("UI bob GET memo (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodPut, base+"/memo", map[string]any{
			"memo_markdown":    "unauthorized write",
			"expected_version": 0,
		}, ""); status != http.StatusNotFound {
			t.Fatalf("UI bob PUT memo (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodGet, base+"/transcript", nil, ""); status != http.StatusNotFound {
			t.Fatalf("UI bob GET transcript (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodPost, base+"/transcript/edits", map[string]any{
			"operation":        "edit_text",
			"expected_version": 0,
			"segment_id":       "seg_" + tc.captureID,
			"text":             "tampered",
		}, ""); status != http.StatusNotFound {
			t.Fatalf("UI bob POST transcript/edits (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodPut, base+"/speakers/spk_1", map[string]any{
			"display_name": "Unauthorized Speaker",
		}, ""); status != http.StatusNotFound {
			t.Fatalf("UI bob PUT speaker (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodDelete, base+"/speakers/spk_1", nil, ""); status != http.StatusNotFound {
			t.Fatalf("UI bob DELETE speaker (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodDelete, base, nil, ""); status != http.StatusNotFound {
			t.Fatalf("UI bob DELETE hide (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
	}

	// 3. PR #3123 Agent API HTTP endpoints: Bob's Another Me gets 404 across memo,
	// transcript, transcript/edits, speakers/set, speakers/delete, and hide.
	for _, tc := range deniedForBob {
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodGet,
			"/api/agent/v1/meetings/memo?capture_id="+tc.captureID, nil); status != http.StatusNotFound {
			t.Fatalf("Agent bob GET memo (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodPost,
			"/api/agent/v1/meetings/memo", map[string]any{
				"capture_id":    tc.captureID,
				"memo_markdown": "unauthorized agent write",
				"operation_id":  "op_memo_" + tc.label,
			}); status != http.StatusNotFound {
			t.Fatalf("Agent bob POST memo (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodGet,
			"/api/agent/v1/meetings/transcript?capture_id="+tc.captureID, nil); status != http.StatusNotFound {
			t.Fatalf("Agent bob GET transcript (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodPost,
			"/api/agent/v1/meetings/transcript/edits", map[string]any{
				"capture_id":   tc.captureID,
				"operation":    "edit_text",
				"segment_id":   "seg_" + tc.captureID,
				"text":         "tampered by agent",
				"operation_id": "op_tr_" + tc.label,
			}); status != http.StatusNotFound {
			t.Fatalf("Agent bob POST transcript/edits (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodPost,
			"/api/agent/v1/meetings/speakers/set", map[string]any{
				"capture_id":   tc.captureID,
				"speaker_id":   "spk_1",
				"display_name": "Tampered",
				"operation_id": "op_sp_set_" + tc.label,
			}); status != http.StatusNotFound {
			t.Fatalf("Agent bob POST speakers/set (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodPost,
			"/api/agent/v1/meetings/speakers/delete", map[string]any{
				"capture_id":   tc.captureID,
				"speaker_id":   "spk_1",
				"operation_id": "op_sp_del_" + tc.label,
			}); status != http.StatusNotFound {
			t.Fatalf("Agent bob POST speakers/delete (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodPost,
			"/api/agent/v1/meetings/hide", map[string]any{
				"capture_id":   tc.captureID,
				"operation_id": "op_hide_" + tc.label,
				"dry_run":      true,
			}); status != http.StatusNotFound {
			t.Fatalf("Agent bob POST hide dry_run (%s) status=%d want 404 body=%s", tc.label, status, body)
		}
	}

	// 4. Positive control: Active Alice retains full access on active parent and active child thread.
	for _, capID := range []string{fx.capParentID, fx.capThreadID} {
		row, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			OwnerActorID:     fx.aliceActorID,
			CaptureSessionID: capID,
			TenantID:         acmeTenant,
		})
		if err != nil || row.ID != capID {
			t.Fatalf("AuthorizeMeetingWorkspaceCapture(alice, %s) = (%q, %v), want %q", capID, row.ID, err, capID)
		}
		if status, _, body := fx.env.request(fx.alice, http.MethodGet,
			"/v0/tenants/"+acmeTenant+"/me/meetings/"+capID+"/transcript", nil, ""); status != http.StatusOK {
			t.Fatalf("UI alice GET transcript (%s) status=%d want 200 body=%s", capID, status, body)
		}
	}
	// Active Alice can re-trigger quick notes on active child thread capture.
	if st, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
		ID:           fx.capThreadID,
		TenantID:     acmeTenant,
		OwnerActorID: fx.aliceActorID,
	}); err != nil || st != "finalized" {
		t.Fatalf("ForceMarkCaptureQuickNotesPending(alice, thread) = (%q, %v), want finalized", st, err)
	}

	// 5. Rejoin semantics (path A: SetRoomParticipation clears left_at = NULL):
	// Bob regains authorized access on both parent and child thread captures.
	if _, err := fx.env.pool.Exec(ctx, `
		UPDATE room_member_states
		SET left_at = NULL
		WHERE room_id = $1 AND actor_id = $2
	`, fx.parentRoomID, fx.bobActorID); err != nil {
		t.Fatalf("rejoin bob on parent room: %v", err)
	}
	for _, capID := range []string{fx.capParentID, fx.capThreadID} {
		if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			OwnerActorID:     fx.bobActorID,
			CaptureSessionID: capID,
			TenantID:         acmeTenant,
		}); err != nil {
			t.Fatalf("rejoined bob AuthorizeMeetingWorkspaceCapture(%s): %v", capID, err)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodGet,
			"/api/agent/v1/meetings/transcript?capture_id="+capID, nil); status != http.StatusOK {
			t.Fatalf("rejoined bob Agent GET transcript (%s) status=%d want 200 body=%s", capID, status, body)
		}
	}

	// 6. Rejoin semantics (path B: fresh membership_epoch_id after prior epoch
	// departed): stale left_at on an older participation_epoch_id must NOT block
	// Bob's new active membership epoch.
	if _, err := fx.env.pool.Exec(ctx, `
		UPDATE room_member_states
		SET left_at = now() - interval '2 hours',
		    participation_epoch_id = 'stale_prior_epoch_3194'
		WHERE room_id = $1 AND actor_id = $2
	`, fx.parentRoomID, fx.bobActorID); err != nil {
		t.Fatalf("seed stale prior epoch departure: %v", err)
	}
	if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
		OwnerActorID:     fx.bobActorID,
		CaptureSessionID: fx.capThreadID,
		TenantID:         acmeTenant,
	}); err != nil {
		t.Fatalf("new-epoch bob AuthorizeMeetingWorkspaceCapture(thread): %v", err)
	}
	found, err := q.HideMeeting(ctx, store.HideMeetingParams{
		CaptureSessionID: fx.capThreadID,
		TenantID:         acmeTenant,
		OwnerActorID:     fx.bobActorID,
	})
	if err != nil || !found {
		t.Fatalf("rejoined bob HideMeeting(thread) = (%v, %v), want (true, nil)", found, err)
	}
}
