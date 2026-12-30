package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
)

type fixture3328App struct {
	pool           *pgxpool.Pool
	tenantID       string
	aliceAccountID string
	aliceActorID   string
	bobAccountID   string
	bobActorID     string
	mw             *meetingworkspace.Service
	voiceSvc       *voice.Service
	app            *App
	memoryCalls    *atomic.Int32
}

func newFixture3328App(t *testing.T, suffix string) *fixture3328App {
	t.Helper()
	pool := appPostgresSuite.Pool(t)
	ctx := t.Context()

	var memCalls atomic.Int32
	memSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		memCalls.Add(1)
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/internal/v1/memory/meetings/"), "/")
		capID := ""
		if len(parts) > 0 {
			capID = parts[0]
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"capture_id":     capID,
			"summary_status": "pending",
			"accepted_at":    time.Now().UTC().Format(time.RFC3339Nano),
		})
	}))
	t.Cleanup(memSrv.Close)

	memClient, err := memoryclient.New(memSrv.URL, "test-memory-token")
	if err != nil {
		t.Fatalf("memoryclient.New: %v", err)
	}

	tenantID := "ten_3328_" + suffix
	aliceAcc := "acc_alice_3328_" + suffix
	aliceAct := "act_alice_3328_" + suffix
	bobAcc := "acc_bob_3328_" + suffix
	bobAct := "act_bob_3328_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'h'), ($3, $4, 'h')`,
		aliceAcc, "alice-3328-"+suffix+"@example.test", bobAcc, "bob-3328-"+suffix+"@example.test")
	mustExec(`INSERT INTO actors (id, tenant_id, account_id, kind, display_name) VALUES
		($1, $2, $3, 'human', 'Alice'),
		($4, $2, $5, 'human', 'Bob')`,
		aliceAct, tenantID, aliceAcc, bobAct, bobAcc)

	mw := meetingworkspace.New(meetingworkspace.Config{Pool: pool})
	qnWriter := stubQuickNotesWriter{}
	voiceSvc := voice.New(voice.Deps{
		Pool:             pool,
		QuickNotes:       qnWriter,
		MeetingWorkspace: mw,
		Logger:           slog.New(slog.DiscardHandler),
	})
	authSvc := &fakeMcpContextService{authorize: func(_ context.Context, token, tool string) (agentauth.Authorization, error) {
		if tool != "regenerate_meeting_summary" {
			return agentauth.Authorization{}, errors.New("unexpected tool")
		}
		ownerID := bobAct
		if token == "th_alice_3328" {
			ownerID = aliceAct
		}
		return agentauth.Authorization{
			Principal: &agentcredential.Principal{
				CredentialID:             "cred_3328",
				TenantID:                 tenantID,
				AgentActorID:             "agent_3328_" + ownerID,
				UserArtifactOwnerActorID: ownerID,
			},
			PersonalKnowledgeAgentID: "knowledge_3328_" + ownerID,
		}, nil
	}}

	application := &App{
		pool:             pool,
		documents:        document.New(pool),
		meetingWorkspace: mw,
		memory:           memClient,
		voice:            voiceSvc,
		voiceQuickNotes:  qnWriter,
		agentAuth:        authSvc,
		logger:           slog.New(slog.DiscardHandler),
	}

	return &fixture3328App{
		pool:           pool,
		tenantID:       tenantID,
		aliceAccountID: aliceAcc,
		aliceActorID:   aliceAct,
		bobAccountID:   bobAcc,
		bobActorID:     bobAct,
		mw:             mw,
		voiceSvc:       voiceSvc,
		app:            application,
		memoryCalls:    &memCalls,
	}
}

func (f *fixture3328App) seedCapture(t *testing.T, capID, roomID, creatorID string, createdAt time.Time, hiddenAt *time.Time) {
	t.Helper()
	ctx := t.Context()
	vsID := "vs_" + capID
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)
	`, vsID, f.tenantID, roomID, creatorID, "vroom-"+capID, "vp-"+capID, createdAt); err != nil {
		t.Fatalf("insert voice_session %s: %v", vsID, err)
	}
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO capture_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			quick_notes_state, quick_notes, created_at, updated_at, hidden_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5, 0, 0, 60000, 'ready',
			'{"title":"Ready Notes","sections":[]}'::jsonb, $6, $6, $7
		)
	`, capID, f.tenantID, roomID, creatorID, vsID, createdAt, hiddenAt); err != nil {
		t.Fatalf("insert capture_session %s: %v", capID, err)
	}
}

func (f *fixture3328App) invokeWebRegen(accountID, actorID, captureID string, force bool) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	body := `{"force":false}`
	if force {
		body = `{"force":true}`
	}
	c.Request = httptest.NewRequest(
		http.MethodPost,
		"/v0/tenants/"+f.tenantID+"/me/meetings/"+captureID+"/summary/regenerate",
		strings.NewReader(body),
	)
	c.Params = gin.Params{
		{Key: "tenantId", Value: f.tenantID},
		{Key: "captureSessionId", Value: captureID},
	}
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     accountID,
			HumanTenantID: f.tenantID,
			HumanActorID:  actorID,
		},
	})
	f.app.regenerateMeetingSummary(c)
	return rec
}

func (f *fixture3328App) invokeAgentRegen(token, captureID string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(
		http.MethodPost,
		"/api/agent/v1/meetings/regenerate",
		strings.NewReader(`{"capture_id":"`+captureID+`"}`),
	)
	c.Request.Header.Set("Authorization", "Bearer "+token)
	f.app.regenerateAgentMeetingSummary(c)
	return rec
}

func (f *fixture3328App) quickNotesState(t *testing.T, captureID string) string {
	t.Helper()
	var state string
	if err := f.pool.QueryRow(t.Context(), `SELECT coalesce(quick_notes_state, '') FROM capture_sessions WHERE id = $1`, captureID).Scan(&state); err != nil {
		t.Fatalf("read quick_notes_state(%s): %v", captureID, err)
	}
	return state
}

func TestMeetingWorkspace3328RegenerateAndForceQuickNotesGuardsPostgres(t *testing.T) {
	t.Parallel()
	f := newFixture3328App(t, "guards")
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := f.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	// 1. Finding 2: Shared room where Bob created the capture, then departed (left_at)
	// and another shared room where Bob created the capture, then was removed (DELETE).
	sharedLeftRoom := "rm_3328_shared_left"
	sharedRemovedRoom := "rm_3328_shared_removed"
	capSharedLeft := "cap_3328_shared_left"
	capSharedRemoved := "cap_3328_shared_removed"
	for _, roomID := range []string{sharedLeftRoom, sharedRemovedRoom} {
		mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Shared Room', $3)`,
			roomID, f.tenantID, f.aliceActorID)
		mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
			($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
			roomID, f.tenantID, f.aliceActorID, f.bobActorID)
	}
	f.seedCapture(t, capSharedLeft, sharedLeftRoom, f.bobActorID, now.Add(-30*time.Minute), nil)
	f.seedCapture(t, capSharedRemoved, sharedRemovedRoom, f.bobActorID, now.Add(-30*time.Minute), nil)

	// Bob departs sharedLeftRoom and is removed from sharedRemovedRoom.
	mustExec(`INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		SELECT room_id, actor_id, $3, 1, membership_epoch_id FROM room_members WHERE room_id = $1 AND actor_id = $2`,
		sharedLeftRoom, f.bobActorID, now.Add(-10*time.Minute))
	mustExec(`DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, sharedRemovedRoom, f.bobActorID)

	for _, capID := range []string{capSharedLeft, capSharedRemoved} {
		beforeCalls := f.memoryCalls.Load()
		if rec := f.invokeWebRegen(f.bobAccountID, f.bobActorID, capID, true); rec.Code != http.StatusNotFound {
			t.Fatalf("departed/removed creator Web regen(%s) = %d, want 404 body=%s", capID, rec.Code, rec.Body.String())
		}
		if rec := f.invokeAgentRegen("th_bob_3328", capID); rec.Code != http.StatusNotFound {
			t.Fatalf("departed/removed creator Agent regen(%s) = %d, want 404 body=%s", capID, rec.Code, rec.Body.String())
		}
		if f.memoryCalls.Load() != beforeCalls {
			t.Fatalf("denied creator regen(%s) unexpectedly called Memory", capID)
		}
		// Direct TriggerManualQuickNotes must also refuse without mutating quick_notes_state.
		if err := f.voiceSvc.TriggerManualQuickNotes(ctx, f.tenantID, f.bobActorID, capID); err != nil {
			t.Fatalf("TriggerManualQuickNotes(%s): %v", capID, err)
		}
		if got := f.quickNotesState(t, capID); got != "ready" {
			t.Fatalf("TriggerManualQuickNotes(%s) mutated quick_notes_state=%q, want ready", capID, got)
		}
	}

	// Positive control: active member Alice CAN regenerate shared room capture.
	if rec := f.invokeWebRegen(f.aliceAccountID, f.aliceActorID, capSharedLeft, true); rec.Code != http.StatusOK {
		t.Fatalf("active Alice Web regen(%s) = %d, want 200 body=%s", capSharedLeft, rec.Code, rec.Body.String())
	}
	if got := f.quickNotesState(t, capSharedLeft); got != "pending" {
		t.Fatalf("active Alice Web regen(force=true) quick_notes_state=%q, want pending", got)
	}

	// Positive control: Personal Direct Room creator retains full access.
	bobAgentAct := "act_bob_agent_3328"
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', 'Bob Agent', 'bob_ag_3328')`,
		bobAgentAct, f.tenantID)
	mustExec(`INSERT INTO agent_registrations (
		actor_id, tenant_id, agent_management_id, agent_type, status, instructions, runtime_model,
		computer_id, local_runtime_type, workspace_grant_id, represented_human_actor_id, user_artifact_owner_actor_id, created_by_actor_id
	) VALUES ($1, $2, 'agm_bob_3328', 'anotherme', 'active', 'Assist', 'test', 'comp_3328', 'codex', 'wg_3328', $3, $3, $3)`,
		bobAgentAct, f.tenantID, f.bobActorID)
	personalRoom := "rm_3328_personal_bob"
	capPersonal := "cap_3328_personal_bob"
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
		VALUES ($1, $2, 'Bob Personal', $3, $3, $4)`,
		personalRoom, f.tenantID, f.bobActorID, bobAgentAct)
	mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)`,
		personalRoom, f.tenantID, f.bobActorID, bobAgentAct)
	f.seedCapture(t, capPersonal, personalRoom, f.bobActorID, now.Add(-15*time.Minute), nil)
	if rec := f.invokeWebRegen(f.bobAccountID, f.bobActorID, capPersonal, true); rec.Code != http.StatusOK {
		t.Fatalf("personal Direct Room creator Web regen = %d, want 200 body=%s", rec.Code, rec.Body.String())
	}

	// 2. Finding 3: Globally hidden capture (capture_sessions.hidden_at IS NOT NULL) -> 404.
	hiddenTime := now.Add(-5 * time.Minute)
	capGlobalHidden := "cap_3328_global_hidden"
	f.seedCapture(t, capGlobalHidden, personalRoom, f.bobActorID, now.Add(-20*time.Minute), &hiddenTime)
	if rec := f.invokeWebRegen(f.bobAccountID, f.bobActorID, capGlobalHidden, true); rec.Code != http.StatusNotFound {
		t.Fatalf("globally hidden Web regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}
	if rec := f.invokeAgentRegen("th_bob_3328", capGlobalHidden); rec.Code != http.StatusNotFound {
		t.Fatalf("globally hidden Agent regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}

	// 3. Finding 2 enterprise parity: suspended or offboarded enterprise membership blocks access.
	const orgID = "org_3328_ent"
	const memBobID = "em_bob_3328"
	mustExec(`INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, 'org-3328', 'Org 3328', 'active')`, orgID, f.tenantID)
	mustExec(`INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, $4, $5, 'member', 'suspended', true)`,
		memBobID, orgID, f.tenantID, f.bobAccountID, f.bobActorID)
	if rec := f.invokeWebRegen(f.bobAccountID, f.bobActorID, capPersonal, false); rec.Code != http.StatusNotFound {
		t.Fatalf("suspended enterprise member Web regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}
	mustExec(`UPDATE enterprise_memberships SET status = 'offboarded', seat_occupied = false, offboarded_at = now() WHERE id = $1`, memBobID)
	if rec := f.invokeAgentRegen("th_bob_3328", capPersonal); rec.Code != http.StatusNotFound {
		t.Fatalf("offboarded enterprise member Agent regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}
	// Restore Bob enterprise membership to active for Finding 1 and Finding 4 checks below.
	mustExec(`UPDATE enterprise_memberships SET status = 'active', seat_occupied = true, offboarded_at = NULL WHERE id = $1`, memBobID)

	// 4. Finding 1: Depth-2 grandchild under deleting root P denied even with direct membership on C.
	pDel := "rm_3328_app_pdel"
	cMid := "rm_3328_app_cmid"
	gLeaf := "rm_3328_app_gleaf"
	capGC := "cap_3328_app_gc"
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
		VALUES ($1, $2, 'Deleting P', $3, $4, $3)`, pDel, f.tenantID, f.aliceActorID, now.Add(-30*time.Minute))
	mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ('msg_3328_app_p', $1, $2, $3, 'root', '[{"type":"text","text":"root"}]'::jsonb)`, f.tenantID, pDel, f.aliceActorID)
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Child C', $3, $4, 'msg_3328_app_p')`, cMid, f.tenantID, f.aliceActorID, pDel)
	mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'member', $4)`, cMid, f.tenantID, f.bobActorID, f.aliceActorID)
	mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ('msg_3328_app_c', $1, $2, $3, 'root', '[{"type":"text","text":"root"}]'::jsonb)`, f.tenantID, cMid, f.aliceActorID)
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Grandchild G', $3, $4, 'msg_3328_app_c')`, gLeaf, f.tenantID, f.aliceActorID, cMid)
	f.seedCapture(t, capGC, gLeaf, f.aliceActorID, now.Add(-15*time.Minute), nil)
	if rec := f.invokeWebRegen(f.bobAccountID, f.bobActorID, capGC, true); rec.Code != http.StatusNotFound {
		t.Fatalf("depth-2 grandchild Bob Web regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}
	if rec := f.invokeAgentRegen("th_alice_3328", capGC); rec.Code != http.StatusNotFound {
		t.Fatalf("depth-2 grandchild creator Alice Agent regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}

	// 5. Finding 4: Rejoin epoch floor denies gap capture capGap while allowing post-rejoin capAfter.
	rejoinRoom := "rm_3328_app_rejoin"
	capGap := "cap_3328_app_gap"
	capAfter := "cap_3328_app_after"
	t1, t2, t3, t4 := now.Add(-40*time.Minute), now.Add(-30*time.Minute), now.Add(-20*time.Minute), now.Add(-10*time.Minute)
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Rejoin App Room', $3)`,
		rejoinRoom, f.tenantID, f.aliceActorID)
	mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, 'ep_app_a1'), ($1, $2, $4, 'member', $3, $5, 'ep_app_b1')`,
		rejoinRoom, f.tenantID, f.aliceActorID, f.bobActorID, now.Add(-50*time.Minute))
	mustExec(`INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		VALUES ($1, $2, $3, 1, 'ep_app_b1')`, rejoinRoom, f.bobActorID, t1)
	mustExec(`INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		('ev_app_1', $1, $2, 1, 'room.participation.changed', $3, $3, '{"kind":"room.participation.changed","status":"left"}'::jsonb, $4),
		('ev_app_2', $1, $2, 2, 'message.created', $5, 'msg_app_gap', '{"kind":"message.created"}'::jsonb, $6)`,
		f.tenantID, rejoinRoom, f.bobActorID, t1, f.aliceActorID, t2)
	f.seedCapture(t, capGap, rejoinRoom, f.aliceActorID, t2, nil)
	mustExec(`DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, rejoinRoom, f.bobActorID)
	mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, 'ep_app_b2')`, rejoinRoom, f.tenantID, f.bobActorID, f.aliceActorID, t3)
	f.seedCapture(t, capAfter, rejoinRoom, f.aliceActorID, t4, nil)

	if rec := f.invokeWebRegen(f.bobAccountID, f.bobActorID, capGap, true); rec.Code != http.StatusNotFound {
		t.Fatalf("rejoined Bob gap Web regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}
	if rec := f.invokeAgentRegen("th_bob_3328", capGap); rec.Code != http.StatusNotFound {
		t.Fatalf("rejoined Bob gap Agent regen = %d, want 404 body=%s", rec.Code, rec.Body.String())
	}
	if rec := f.invokeWebRegen(f.bobAccountID, f.bobActorID, capAfter, true); rec.Code != http.StatusOK {
		t.Fatalf("rejoined Bob post-rejoin Web regen = %d, want 200 body=%s", rec.Code, rec.Body.String())
	}
	if rec := f.invokeAgentRegen("th_bob_3328", capAfter); rec.Code != http.StatusOK {
		t.Fatalf("rejoined Bob post-rejoin Agent regen = %d, want 200 body=%s", rec.Code, rec.Body.String())
	}
}
