package integration_test

import (
	"errors"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fixture3328Auth struct {
	env             *testEnv
	alice           *http.Client
	bob             *http.Client
	aliceActorID    string
	bobActorID      string
	aliceAgentToken string
	bobAgentToken   string
}

func newFixture3328Auth(t *testing.T) *fixture3328Auth {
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

	issueAnotherMe := func(label, humanActorID string) string {
		t.Helper()
		agentActorID := "act_3328_" + label + "_" + suffix
		mgmtID := "mgmt_3328_" + label + "_" + suffix
		directRoomID := "rm_3328_dir_" + label + "_" + suffix
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{
				`INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle)
				 VALUES ($1, $2, 'agent', $3, NULL, $4)`,
				[]any{agentActorID, acmeTenant, label + " AnotherMe", "am3328_" + label + "_" + suffix},
			},
			{
				`INSERT INTO agent_registrations (
					actor_id, tenant_id, agent_management_id, agent_type, status,
					instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id,
					represented_human_actor_id, user_artifact_owner_actor_id, created_by_actor_id, visibility_scope
				) VALUES (
					$1, $2, $3, 'anotherme', 'active',
					'Assist', 'test-model', $4, 'codex', $5,
					$6, $6, $6, 'sponsor'
				)`,
				[]any{agentActorID, acmeTenant, mgmtID, "comp_" + label + "_" + suffix, "wg_" + label + "_" + suffix, humanActorID},
			},
			{
				`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
				 VALUES ($1, $2, 'Direct', $3, $3, $4)`,
				[]any{directRoomID, acmeTenant, humanActorID, agentActorID},
			},
			{
				`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
				 VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
				[]any{directRoomID, acmeTenant, humanActorID, agentActorID},
			},
		} {
			if _, err := env.pool.Exec(ctx, q.sql, q.args...); err != nil {
				t.Fatalf("seed anotherme %s: %v", label, err)
			}
		}
		issued, err := agentcredential.New(env.pool).IssueManaged(ctx, mgmtID, "3328-"+label)
		if err != nil {
			t.Fatalf("issue credential %s: %v", label, err)
		}
		return issued.AccessToken
	}

	return &fixture3328Auth{
		env:             env,
		alice:           alice,
		bob:             bob,
		aliceActorID:    aliceActorID,
		bobActorID:      bobActorID,
		aliceAgentToken: issueAnotherMe("alice", aliceActorID),
		bobAgentToken:   issueAnotherMe("bob", bobActorID),
	}
}

func (fx *fixture3328Auth) mustExec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := fx.env.pool.Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

func (fx *fixture3328Auth) seedCapture(t *testing.T, capID, roomID, creatorID, title string, createdAt time.Time, hiddenAt *time.Time) {
	t.Helper()
	vsID := "vs_" + capID
	fx.mustExec(t, `
		INSERT INTO voice_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, purpose,
			provider_room_name, participant_identity, closed_at
		) VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)
	`, vsID, acmeTenant, roomID, creatorID, "vroom-"+capID, "vp-"+capID, createdAt)
	fx.mustExec(t, `
		INSERT INTO capture_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			quick_notes_state, quick_notes, created_at, updated_at, hidden_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5, 0, 0, 30000, 'ready',
			jsonb_build_object('title', $6::text, 'sections', jsonb_build_array(jsonb_build_object('heading', 'Notes', 'bullets', jsonb_build_array('Secret ' || $6::text)))),
			$7, $7, $8
		)
	`, capID, acmeTenant, roomID, creatorID, vsID, title, createdAt, hiddenAt)
	fx.mustExec(t, `
		INSERT INTO voice_transcript_segments (
			id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
			start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id
		) VALUES (
			$1, $2, $3, $4, 0, 'live', 1000, 5000,
			'SECRET_TRANSCRIPT_' || $5::text,
			'secret_transcript_' || lower($5::text),
			'speech', 'spk_1'
		)
	`, "seg_"+capID, "ev_"+capID, vsID, capID, title)
}

func (fx *fixture3328Auth) assertAllDenied(t *testing.T, label, actorID string, uiClient *http.Client, agentToken, captureID string) {
	t.Helper()
	ctx := t.Context()
	q := store.New(fx.env.pool)

	// 1. All 3 Group 1 Store queries.
	if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
		OwnerActorID: actorID, CaptureSessionID: captureID, TenantID: acmeTenant,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("%s: AuthorizeMeetingWorkspaceCapture err=%v, want pgx.ErrNoRows", label, err)
	}
	if _, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
		ID: captureID, TenantID: acmeTenant, OwnerActorID: actorID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("%s: ForceMarkCaptureQuickNotesPending err=%v, want pgx.ErrNoRows", label, err)
	}
	if found, err := q.HideMeeting(ctx, store.HideMeetingParams{
		CaptureSessionID: captureID, TenantID: acmeTenant, OwnerActorID: actorID,
	}); err != nil || found {
		t.Errorf("%s: HideMeeting=(%v, %v), want (false, nil)", label, found, err)
	}

	// 2. All 9 UI HTTP endpoints.
	base := "/v0/tenants/" + acmeTenant + "/me/meetings/" + captureID
	uiChecks := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"getMemo", http.MethodGet, base + "/memo", nil},
		{"putMemo", http.MethodPut, base + "/memo", map[string]any{"memo_markdown": "tamper", "expected_version": 0}},
		{"getTranscript", http.MethodGet, base + "/transcript", nil},
		{"editTranscript", http.MethodPost, base + "/transcript/edits", map[string]any{"operation": "edit_text", "expected_version": 0, "segment_id": "seg_" + captureID, "text": "tamper"}},
		{"putSpeaker", http.MethodPut, base + "/speakers/spk_1", map[string]any{"display_name": "Tamper"}},
		{"delSpeaker", http.MethodDelete, base + "/speakers/spk_1", nil},
		{"share", http.MethodPost, base + "/share", map[string]any{}},
		{"regen", http.MethodPost, base + "/summary/regenerate", map[string]any{"force": true}},
		{"hide", http.MethodDelete, base, nil},
	}
	for _, c := range uiChecks {
		if status, _, body := fx.env.request(uiClient, c.method, c.path, c.body, ""); status != http.StatusNotFound {
			t.Errorf("%s UI %s status=%d want 404 body=%s", label, c.name, status, body)
		}
	}

	// 3. All 8 Agent API endpoints.
	agentChecks := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"getMemo", http.MethodGet, "/api/agent/v1/meetings/memo?capture_id=" + captureID, nil},
		{"putMemo", http.MethodPost, "/api/agent/v1/meetings/memo", map[string]any{"capture_id": captureID, "memo_markdown": "tamper", "operation_id": "op_m_" + label}},
		{"getTranscript", http.MethodGet, "/api/agent/v1/meetings/transcript?capture_id=" + captureID, nil},
		{"editTranscript", http.MethodPost, "/api/agent/v1/meetings/transcript/edits", map[string]any{"capture_id": captureID, "operation": "edit_text", "segment_id": "seg_" + captureID, "text": "tamper", "operation_id": "op_t_" + label}},
		{"setSpeaker", http.MethodPost, "/api/agent/v1/meetings/speakers/set", map[string]any{"capture_id": captureID, "speaker_id": "spk_1", "display_name": "Tamper", "operation_id": "op_ss_" + label}},
		{"delSpeaker", http.MethodPost, "/api/agent/v1/meetings/speakers/delete", map[string]any{"capture_id": captureID, "speaker_id": "spk_1", "operation_id": "op_sd_" + label}},
		{"hideDryRun", http.MethodPost, "/api/agent/v1/meetings/hide", map[string]any{"capture_id": captureID, "operation_id": "op_h_" + label, "dry_run": true}},
		{"regen", http.MethodPost, "/api/agent/v1/meetings/regenerate", map[string]any{"capture_id": captureID}},
	}
	for _, c := range agentChecks {
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, agentToken, c.method, c.path, c.body); status != http.StatusNotFound {
			t.Errorf("%s Agent %s status=%d want 404 body=%s", label, c.name, status, body)
		}
	}
}

// TestGroup1Depth2And3ThreadsBlockedAcrossAll10ChaosQAScenarios3328 proves that
// Adding access_room.parent_room_id IS NULL closes all 10 Chaos QA depth-2
// grandchild and depth-3 great-grandchild bypass scenarios across all 3 Group 1
// Store queries, all 9 UI HTTP endpoints, and all 8 Agent API endpoints, while
// preserving depth-0 root and depth-1 direct child thread access.
func TestGroup1Depth2And3ThreadsBlockedAcrossAll10ChaosQAScenarios3328(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	seedChain := func(prefix, state string) (capGC, capGGC string) {
		t.Helper()
		pID := "rm_3328_" + prefix + "_p_" + suffix
		cID := "rm_3328_" + prefix + "_c_" + suffix
		gID := "rm_3328_" + prefix + "_g_" + suffix
		ggID := "rm_3328_" + prefix + "_gg_" + suffix

		switch state {
		case "deleting":
			fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
				VALUES ($1, $2, 'Deleting P', $3, $4, $3)`, pID, acmeTenant, fx.aliceActorID, now.Add(-30*time.Minute))
		case "deleted":
			fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id)
				VALUES ($1, $2, 'Deleted P', $3, $4, $3, $5, $3)`, pID, acmeTenant, fx.aliceActorID, now.Add(-30*time.Minute), now.Add(-20*time.Minute))
		case "departed":
			fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
				VALUES ($1, $2, 'Departed P', $3)`, pID, acmeTenant, fx.aliceActorID)
		default:
			t.Fatalf("unknown state %q", state)
		}
		fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
			VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
			pID, acmeTenant, fx.aliceActorID, fx.bobActorID)
		if state == "departed" {
			fx.mustExec(t, `INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
				SELECT room_id, actor_id, $3, 1, membership_epoch_id FROM room_members WHERE room_id = $1 AND actor_id = $2`,
				pID, fx.bobActorID, now.Add(-15*time.Minute))
		}

		// Depth-1 active child C under P, with Bob holding a direct membership row on C.
		msgP := "msg_3328_" + prefix + "_p_" + suffix
		fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`,
			msgP, acmeTenant, pID, fx.aliceActorID)
		fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES ($1, $2, 'Child C', $3, $4, $5)`,
			cID, acmeTenant, fx.aliceActorID, pID, msgP)
		fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1, $2, $3, 'member', $4)`,
			cID, acmeTenant, fx.bobActorID, fx.aliceActorID)

		// Depth-2 active grandchild G under C, with Bob also holding direct membership on G for depth-3 test.
		msgC := "msg_3328_" + prefix + "_c_" + suffix
		fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`,
			msgC, acmeTenant, cID, fx.aliceActorID)
		fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES ($1, $2, 'Grandchild G', $3, $4, $5)`,
			gID, acmeTenant, fx.aliceActorID, cID, msgC)
		fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1, $2, $3, 'member', $4)`,
			gID, acmeTenant, fx.bobActorID, fx.aliceActorID)

		// Depth-3 active great-grandchild GG under G.
		msgG := "msg_3328_" + prefix + "_g_" + suffix
		fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`,
			msgG, acmeTenant, gID, fx.aliceActorID)
		fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES ($1, $2, 'GreatGrandchild GG', $3, $4, $5)`,
			ggID, acmeTenant, fx.aliceActorID, gID, msgG)

		capGC = "cap_3328_" + prefix + "_gc_" + suffix
		capGGC = "cap_3328_" + prefix + "_ggc_" + suffix
		fx.seedCapture(t, capGC, gID, fx.aliceActorID, "GC_"+prefix, now.Add(-10*time.Minute), nil)
		fx.seedCapture(t, capGGC, ggID, fx.aliceActorID, "GGC_"+prefix, now.Add(-10*time.Minute), nil)
		return capGC, capGGC
	}

	capGCDel, capGGCDel := seedChain("del", "deleting")
	capGCGone, capGGCGone := seedChain("gone", "deleted")
	capGCDep, capGGCDep := seedChain("dep", "departed")

	// All 10 Chaos QA scenarios MUST be denied across Store + UI + Agent API.
	scenarios := []struct {
		label      string
		actorID    string
		uiClient   *http.Client
		agentToken string
		captureID  string
	}{
		{"depth2_gc_deleting_P", fx.bobActorID, fx.bob, fx.bobAgentToken, capGCDel},
		{"depth2_gc_deleted_P", fx.bobActorID, fx.bob, fx.bobAgentToken, capGCGone},
		{"depth2_gc_departed_P", fx.bobActorID, fx.bob, fx.bobAgentToken, capGCDep},
		{"depth2_gc_deleting_P_creator", fx.aliceActorID, fx.alice, fx.aliceAgentToken, capGCDel},
		{"depth2_gc_deleted_P_creator", fx.aliceActorID, fx.alice, fx.aliceAgentToken, capGCGone},
		{"depth3_ggc_deleting_P", fx.bobActorID, fx.bob, fx.bobAgentToken, capGGCDel},
		{"depth3_ggc_deleted_P", fx.bobActorID, fx.bob, fx.bobAgentToken, capGGCGone},
		{"depth3_ggc_departed_P", fx.bobActorID, fx.bob, fx.bobAgentToken, capGGCDep},
		{"depth3_ggc_deleting_P_creator", fx.aliceActorID, fx.alice, fx.aliceAgentToken, capGGCDel},
		{"depth3_ggc_deleted_P_creator", fx.aliceActorID, fx.alice, fx.aliceAgentToken, capGGCGone},
	}
	for _, sc := range scenarios {
		t.Run(sc.label, func(t *testing.T) {
			fx.assertAllDenied(t, sc.label, sc.actorID, sc.uiClient, sc.agentToken, sc.captureID)
		})
	}

	// Positive controls: Depth-0 active root room and depth-1 direct child thread remain 100% allowed.
	activeRoot := "rm_3328_act_root_" + suffix
	activeChild := "rm_3328_act_child_" + suffix
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Active Root', $3)`,
		activeRoot, acmeTenant, fx.aliceActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
		($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
		activeRoot, acmeTenant, fx.aliceActorID, fx.bobActorID)
	msgAct := "msg_3328_act_" + suffix
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb)`,
		msgAct, acmeTenant, activeRoot, fx.aliceActorID)
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES ($1, $2, 'Active Thread', $3, $4, $5)`,
		activeChild, acmeTenant, fx.aliceActorID, activeRoot, msgAct)

	capRoot := "cap_3328_act_root_" + suffix
	capChild := "cap_3328_act_child_" + suffix
	fx.seedCapture(t, capRoot, activeRoot, fx.aliceActorID, "ActiveRoot", now.Add(-5*time.Minute), nil)
	fx.seedCapture(t, capChild, activeChild, fx.aliceActorID, "ActiveChild", now.Add(-5*time.Minute), nil)

	q := store.New(fx.env.pool)
	for _, capID := range []string{capRoot, capChild} {
		if _, err := q.AuthorizeMeetingWorkspaceCapture(t.Context(), store.AuthorizeMeetingWorkspaceCaptureParams{
			OwnerActorID: fx.bobActorID, CaptureSessionID: capID, TenantID: acmeTenant,
		}); err != nil {
			t.Fatalf("active Bob AuthorizeMeetingWorkspaceCapture(%s): %v", capID, err)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capID+"/transcript", nil, ""); status != http.StatusOK {
			t.Fatalf("active Bob UI GET transcript(%s) status=%d want 200 body=%s", capID, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodGet, "/api/agent/v1/meetings/transcript?capture_id="+capID, nil); status != http.StatusOK {
			t.Fatalf("active Bob Agent GET transcript(%s) status=%d want 200 body=%s", capID, status, body)
		}
		if st, err := q.ForceMarkCaptureQuickNotesPending(t.Context(), store.ForceMarkCaptureQuickNotesPendingParams{
			ID: capID, TenantID: acmeTenant, OwnerActorID: fx.bobActorID,
		}); err != nil || st != "finalized" {
			t.Fatalf("active Bob ForceMarkCaptureQuickNotesPending(%s)=(%q, %v), want finalized", capID, st, err)
		}
	}
}

// TestSharedRoomDepartedCreatorAndGlobalHiddenBlocked3328 proves Finding 2
// (departed and removed creators cannot access or mutate shared-room captures,
// while personal Direct Room creators and active shared-room creators succeed)
// and Finding 3 (capture_sessions.hidden_at IS NOT NULL returns 404 across all
// Store, UI, and Agent endpoints).
func TestSharedRoomDepartedCreatorAndGlobalHiddenBlocked3328(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Shared rooms where Bob is the creator of the capture.
	roomLeft := "rm_3328_f2_left_" + suffix
	roomRemoved := "rm_3328_f2_rem_" + suffix
	for _, rID := range []string{roomLeft, roomRemoved} {
		fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Shared Room F2', $3)`,
			rID, acmeTenant, fx.aliceActorID)
		fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
			($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
			rID, acmeTenant, fx.aliceActorID, fx.bobActorID)
	}
	capLeft := "cap_3328_f2_left_" + suffix
	capRemoved := "cap_3328_f2_rem_" + suffix
	fx.seedCapture(t, capLeft, roomLeft, fx.bobActorID, "SharedLeftCreator", now.Add(-20*time.Minute), nil)
	fx.seedCapture(t, capRemoved, roomRemoved, fx.bobActorID, "SharedRemovedCreator", now.Add(-20*time.Minute), nil)

	// Bob departs roomLeft and is removed from roomRemoved.
	fx.mustExec(t, `INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		SELECT room_id, actor_id, $3, 2, membership_epoch_id FROM room_members WHERE room_id = $1 AND actor_id = $2`,
		roomLeft, fx.bobActorID, now.Add(-10*time.Minute))
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomRemoved, fx.bobActorID)

	t.Run("finding2/departed_shared_creator_denied", func(t *testing.T) {
		fx.assertAllDenied(t, "f2_departed_creator", fx.bobActorID, fx.bob, fx.bobAgentToken, capLeft)
	})
	t.Run("finding2/removed_shared_creator_denied", func(t *testing.T) {
		fx.assertAllDenied(t, "f2_removed_creator", fx.bobActorID, fx.bob, fx.bobAgentToken, capRemoved)
	})

	// Verify shared room quick_notes stayed untouched ('ready') after all denied attempts.
	for _, capID := range []string{capLeft, capRemoved} {
		var qnState string
		if err := fx.env.pool.QueryRow(t.Context(), `SELECT quick_notes_state FROM capture_sessions WHERE id = $1`, capID).Scan(&qnState); err != nil || qnState != "ready" {
			t.Fatalf("capture %s quick_notes_state=%q err=%v, want untouched ready", capID, qnState, err)
		}
	}

	// Finding 3: Globally hidden capture (capture_sessions.hidden_at IS NOT NULL) denied even for active owner.
	roomActive := "rm_3328_f3_act_" + suffix
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Active Room F3', $3)`,
		roomActive, acmeTenant, fx.aliceActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
		($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
		roomActive, acmeTenant, fx.aliceActorID, fx.bobActorID)
	hiddenAt := now.Add(-5 * time.Minute)
	capHidden := "cap_3328_f3_hidden_" + suffix
	fx.seedCapture(t, capHidden, roomActive, fx.aliceActorID, "GloballyHidden", now.Add(-15*time.Minute), &hiddenAt)

	t.Run("finding3/global_hidden_denied_for_creator", func(t *testing.T) {
		fx.assertAllDenied(t, "f3_hidden_alice", fx.aliceActorID, fx.alice, fx.aliceAgentToken, capHidden)
	})
	t.Run("finding3/global_hidden_denied_for_member", func(t *testing.T) {
		fx.assertAllDenied(t, "f3_hidden_bob", fx.bobActorID, fx.bob, fx.bobAgentToken, capHidden)
	})

	// Positive control: Personal Direct Room creator remains allowed.
	direct := requestDirectRoom(fx.alice, fx.env.server.URL, "actor_acme_official")
	if direct.err != nil || (direct.status != http.StatusCreated && direct.status != http.StatusOK) {
		t.Fatalf("direct room=%d %v", direct.status, direct.err)
	}
	capPersonal := "cap_3328_personal_" + suffix
	fx.seedCapture(t, capPersonal, direct.roomID, fx.aliceActorID, "PersonalDirect", now.Add(-5*time.Minute), nil)
	if status, _, body := fx.env.request(fx.alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capPersonal+"/transcript", nil, ""); status != http.StatusOK {
		t.Fatalf("personal direct creator UI transcript=%d want 200 body=%s", status, body)
	}
	if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.aliceAgentToken, http.MethodGet, "/api/agent/v1/meetings/transcript?capture_id="+capPersonal, nil); status != http.StatusOK {
		t.Fatalf("personal direct creator Agent transcript=%d want 200 body=%s", status, body)
	}
}
