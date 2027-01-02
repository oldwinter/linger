package store

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

type explain3584StoreNode struct {
	TempReadBlocks    int64                  `json:"Temp Read Blocks"`
	TempWrittenBlocks int64                  `json:"Temp Written Blocks"`
	Plans             []explain3584StoreNode `json:"Plans"`
}

type explain3584StoreEnvelope struct {
	ExecutionTime float64              `json:"Execution Time"`
	Plan          explain3584StoreNode `json:"Plan"`
}

func sumExplain3584StoreTempBlocks(n explain3584StoreNode) (int64, int64) {
	r, w := n.TempReadBlocks, n.TempWrittenBlocks
	for _, c := range n.Plans {
		cr, cw := sumExplain3584StoreTempBlocks(c)
		r += cr
		w += cw
	}
	return r, w
}

func setupIsolated3584ExplainPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	controlCfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	dbName := fmt.Sprintf("sec3584_ex_%d", time.Now().UnixNano())
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create temp db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(cleanCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	tempCfg := controlCfg.Copy()
	tempCfg.Database = dbName
	sqlDB := stdlib.OpenDB(*tempCfg)
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations.Files)
	if err != nil {
		_ = sqlDB.Close()
		t.Fatalf("goose.NewProvider: %v", err)
	}
	if _, err := provider.Up(ctx); err != nil {
		_ = sqlDB.Close()
		t.Fatalf("migrate temp db: %v", err)
	}
	_ = sqlDB.Close()

	poolCfg, err := pgxpool.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse pool config: %v", err)
	}
	poolCfg.ConnConfig.Database = dbName
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		t.Fatalf("open temp pool: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// TestSecurity3584AllSiblingQueriesThreePlanModeExplainZeroSpillsPostgres runs
// 3-plan-mode EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) (force_custom_plan,
// force_generic_plan, and warmed auto x7) across all 5 modified/added
// memory_source views AND all sibling SQL queries across the 10 modified query
// files, verifying temp_read=0 and temp_written=0 across 100% of plans.
func TestSecurity3584AllSiblingQueriesThreePlanModeExplainZeroSpillsPostgres(t *testing.T) {
	pool := setupIsolated3584ExplainPool(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-6 * time.Hour)
	t1 := now.Add(-5 * time.Hour)
	t2 := now.Add(-4 * time.Hour)
	t3 := now.Add(-3 * time.Hour)
	t4 := now.Add(-1 * time.Hour)

	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("seed (%s): %v", q, err)
		}
	}

	exec(`INSERT INTO accounts(id, email, password_hash) VALUES ('acc_ex_a', 'a@ex.test', 'x'), ('acc_ex_b', 'b@ex.test', 'x')`)
	exec(`INSERT INTO auth_sessions(id, account_id, token_hash, expires_at) VALUES ('auth_ex_b', 'acc_ex_b', decode(repeat('b', 64), 'hex'), $1)`, now.Add(24*time.Hour))
	exec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		('act_ex_a', 'ten_ex', 'human', 'Alice', 'acc_ex_a', NULL),
		('act_ex_b', 'ten_ex', 'human', 'Bob', 'acc_ex_b', NULL),
		('am_ex_b', 'ten_ex', 'agent', 'Bob AM', NULL, 'am_ex_b')`)
	exec(`INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, agent_type, represented_human_actor_id, computer_id, local_runtime_type, workspace_grant_id)
		VALUES ('am_ex_b', 'ten_ex', 'mgmt_ex_b', 'active', 'Remember', 'test-model', 'act_ex_b', 'anotherme', 'act_ex_b', 'comp_ex', 'codex', 'grant_ex')`)
	exec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ('rm_ex_root', 'ten_ex', 'Root', 'act_ex_a', $1)`, t0)
	exec(`INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		('ev_ex_0', 'ten_ex', 'rm_ex_root', 1, 'message.created', 'act_ex_a', 'msg_ex_root', '{"kind":"message.created"}'::jsonb, $1),
		('ev_ex_1', 'ten_ex', 'rm_ex_root', 2, 'room.participation.changed', 'act_ex_b', 'act_ex_b', '{"kind":"room.participation.changed","status":"left"}'::jsonb, $2),
		('ev_ex_2', 'ten_ex', 'rm_ex_root', 3, 'room.participation.changed', 'act_ex_b', 'act_ex_b', '{"kind":"room.participation.changed","status":"joined"}'::jsonb, $3),
		('ev_ex_3', 'ten_ex', 'rm_ex_root', 4, 'message.created', 'act_ex_b', 'msg_ex_post', '{"kind":"message.created"}'::jsonb, $4)`, t0, t1, t3, t4)
	exec(`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at, room_seq)
		VALUES ('msg_ex_root', 'ten_ex', 'rm_ex_root', 'act_ex_a', 'root keyword', '[{"type":"text","text":"root keyword"}]'::jsonb, $1, 1)`, t0)
	exec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ('rm_ex_thr', 'ten_ex', 'Thread', 'act_ex_a', 'rm_ex_root', 'msg_ex_root', $1)`, t2)
	exec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, updated_at, membership_epoch_id) VALUES
		('rm_ex_root', 'ten_ex', 'act_ex_a', 'owner', 'act_ex_a', $1, $1, 'ep_ex_a'),
		('rm_ex_root', 'ten_ex', 'act_ex_b', 'member', 'act_ex_a', $1, $1, 'ep_ex_b')`, t0)
	exec(`UPDATE room_membership_event_floors SET floor_room_seq = 3, updated_at = $1 WHERE membership_epoch_id = 'ep_ex_b' AND room_id = 'rm_ex_root'`, t3)
	exec(`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status, created_at, updated_at)
		VALUES ('doc_ex_1', 'ten_ex', 'Doc', 'markdown', 'act_ex_a', 'human', 'act_ex_a', 'human', 'active', $1, $1)`, t0)
	exec(`INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at)
		VALUES ('ver_ex_1', 'ten_ex', 'doc_ex_1', 1, 'doc.md', 'markdown', 'text/markdown', 10, repeat('a', 64), 'obj_ex_1', 'ordinary_upload', 'act_ex_a', $1)`, t0)
	exec(`UPDATE documents SET current_version_id = 'ver_ex_1' WHERE id = 'doc_ex_1'`)
	exec(`INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		VALUES ('bnd_ex_1', 'ten_ex', 'doc_ex_1', 'room', 'rm_ex_root', 'editor', 'active')`)
	exec(`INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments, created_at, message_kind, room_seq)
		VALUES ('msg_ex_post', 'ten_ex', 'rm_ex_root', 'act_ex_b', 'post keyword hello', '[{"type":"text","text":"post keyword hello"}]'::jsonb,
		'[{"id":"att_ex_1","document_id":"doc_ex_1","document_version_id":"ver_ex_1","filename":"doc.md","media_type":"text/markdown","size_bytes":10,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]'::jsonb, $1, 'conversation', 4)`, t4)
	exec(`INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, auth_session_id, created_at, updated_at)
		VALUES ('vs_ex_post', 'ten_ex', 'rm_ex_thr', 'act_ex_b', 'connected', 'hardware_control', 'pr_ex', 'pi_ex', 'auth_ex_b', $1, $1)`, t4)
	exec(`INSERT INTO capture_sessions(id, tenant_id, room_id, created_by_actor_id, status, voice_session_id, document_id, document_version_id, transcript_document_id, transcript_document_version_id, transcript_start_offset_ms, transcript_end_offset_ms, requested_transcript_start_offset_ms, quick_notes_state, quick_notes, calendar_series_id, created_at, updated_at)
		VALUES ('cap_ex_post', 'ten_ex', 'rm_ex_thr', 'act_ex_b', 'finalized', 'vs_ex_post', 'doc_ex_1', 'ver_ex_1', 'doc_ex_1', 'ver_ex_1', 0, 5000, 0, 'ready', '{"title":"Post"}'::jsonb, 'ser_ex', $1, $1)`, t4)
	exec(`INSERT INTO voice_transcript_segments(id, event_id, voice_session_id, capture_session_id, media_epoch, lane, start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, accepted_at)
		VALUES ('seg_ex_1', 'ev_seg_ex_1', 'vs_ex_post', 'cap_ex_post', 1, 'live', 0, 5000, 'hello', 'hello', 'speech', 'spk_1', $1)`, t4)
	exec(`ANALYZE`)

	tsStart := pgtype.Timestamptz{Time: t0.Add(-time.Hour), Valid: true}
	tsEnd := pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true}
	dateSince := pgtype.Date{Time: now.AddDate(0, 0, -7), Valid: true}

	type explainCase struct {
		name     string
		sql      string
		args     []any
		mutating bool
	}
	cases := []explainCase{
		// 5 modified/added memory_source views
		{"view_subject_rooms", `SELECT room_id FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, []any{"mgmt_ex_b", "rm_ex_root"}, false},
		{"view_subject_conversation_messages", `SELECT id FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2 AND created_at >= $3`, []any{"mgmt_ex_b", "rm_ex_root", t0}, false},
		{"view_conversation_messages", `SELECT id FROM memory_source.conversation_messages WHERE tenant_id = $1 AND room_id = $2 AND created_at >= $3`, []any{"ten_ex", "rm_ex_root", t0}, false},
		{"view_message_attachments", `SELECT message_id, document_id FROM memory_source.message_attachments WHERE message_id = ANY($1::text[]) AND NOT is_recording_transcript`, []any{[]string{"msg_ex_post"}}, false},
		{"view_subject_message_attachments", `SELECT message_id, document_id FROM memory_source.subject_message_attachments WHERE agent_management_id = $1 AND represented_human_actor_id = $2 AND message_id = ANY($3::text[]) AND NOT is_recording_transcript`, []any{"mgmt_ex_b", "act_ex_b", []string{"msg_ex_post"}}, false},
		// 10 sibling SQL files (every modified query!)
		{"AuthorizeMeetingWorkspaceCapture", authorizeMeetingWorkspaceCapture, []any{"act_ex_b", "cap_ex_post", "ten_ex"}, false},
		{"ForceMarkCaptureQuickNotesPending", forceMarkCaptureQuickNotesPending, []any{"cap_ex_post", "ten_ex", "act_ex_b"}, true},
		{"HideMeeting", hideMeeting, []any{"cap_ex_post", "ten_ex", "act_ex_b"}, true},
		{"GetCaptureSessionForAccount", getCaptureSessionForAccount, []any{"cap_ex_post", pgtype.Text{String: "acc_ex_b", Valid: true}}, false},
		{"GetOwnedLiveKitCaptureForAccount", getOwnedLiveKitCaptureForAccount, []any{"acc_ex_b", "cap_ex_post"}, false},
		{"ListPulseFinalizedMeetingsWithNotesInRange", listPulseFinalizedMeetingsWithNotesInRange, []any{"act_ex_b", "ten_ex", tsStart, tsEnd, int32(20)}, false},
		{"ListRecentHumanConversationMessagesForPulse", listRecentHumanConversationMessagesForPulse, []any{"act_ex_b", "ten_ex", tsStart, tsEnd, int32(20)}, false},
		{"ListRecentOwnerRoutineRunsForPulse", listRecentOwnerRoutineRunsForPulse, []any{"ten_ex", tsStart, tsEnd, int32(20), "act_ex_b"}, false},
		{"ListRecentBidirectionalConversationsForPulse", listRecentBidirectionalConversationsForPulse, []any{"ten_ex", tsStart, tsEnd, int32(20), "act_ex_b"}, false},
		{"ListVoiceLiveTodayMessages", listVoiceLiveTodayMessages, []any{"act_ex_b", "ten_ex", tsStart}, false},
		{"SearchVoiceLiveMessagesForAccount", searchVoiceLiveMessagesForAccount, []any{"", "ten_ex", "acc_ex_b", "rm_ex_root", "keyword", int32(20)}, false},
		{"SearchVoiceLiveMeetings", searchVoiceLiveMeetings, []any{"act_ex_b", "ten_ex", "rm_ex_thr", pgtype.Timestamptz{}, pgtype.Timestamptz{}, ""}, false},
		{"ListOwnerFinalizedMeetingsInRange", listOwnerFinalizedMeetingsInRange, []any{"ten_ex", "act_ex_b", tsStart, tsEnd, int32(20)}, false},
		{"ListOwnerActivityDatesSince", listOwnerActivityDatesSince, []any{"ten_ex", "act_ex_b", dateSince, tsStart}, false},
		{"GetVoiceSessionForAccount", getVoiceSessionForAccount, []any{"acc_ex_b", "vs_ex_post"}, false},
		{"GetActiveRecordingSessionForAuthSessionRoom", getActiveRecordingSessionForAuthSessionRoom, []any{"acc_ex_b", "rm_ex_thr", "auth_ex_b"}, false},
		{"GetActiveLiveKitCaptureForAccountRoom", getActiveLiveKitCaptureForAccountRoom, []any{"acc_ex_b", "rm_ex_thr"}, false},
		{"GetVoiceSessionPartialForAccount", getVoiceSessionPartialForAccount, []any{"acc_ex_b", "vs_ex_post"}, false},
		{"ListVoiceTranscriptEventsForAccount", listVoiceTranscriptEventsForAccount, []any{"acc_ex_b", "vs_ex_post", tsStart, ""}, false},
		{"GetVoiceStreamState", getVoiceStreamState, []any{"acc_ex_b", "vs_ex_post", "auth_ex_b"}, false},
		{"ListVoiceTranscriptEventsAfterSeq", listVoiceTranscriptEventsAfterSeq, []any{"acc_ex_b", "vs_ex_post", int64(0)}, false},
		{"ListMeetingSeriesHistory", listMeetingSeriesHistory, []any{"ten_ex", "ser_ex", "act_ex_b", pgtype.Timestamptz{}, "", int32(20)}, false},
		{"ListAuthorizedVisibleMeetingCaptureIDs", listAuthorizedVisibleMeetingCaptureIDs, []any{"ten_ex", []string{"cap_ex_post"}, "act_ex_b"}, false},
		{"ListRecentPublishedSeriesCaptures", listRecentPublishedSeriesCaptures, []any{"act_ex_b", "ten_ex", "ser_ex", false, "", pgtype.Timestamptz{}, "", int32(20)}, false},
		{"AuthorizeMeetingLifecycleCapture", authorizeMeetingLifecycleCapture, []any{"act_ex_b", "cap_ex_post", "ten_ex"}, false},
		{"ResolveAuthorizedContinuationCaptureAudio", resolveAuthorizedContinuationCaptureAudio, []any{"cap_ex_post", "ten_ex", "rm_ex_thr", "cap_other", "act_ex_b"}, false},
		{"ResolveAuthorizedAudioDocumentVersion", resolveAuthorizedAudioDocumentVersion, []any{"rm_ex_thr", "ver_ex_1", "ten_ex", "act_ex_b", "cap_other"}, false},
	}

	modes := []struct {
		name   string
		mode   string
		warmup int
	}{
		{"custom", "force_custom_plan", 0},
		{"generic", "force_generic_plan", 0},
		{"auto_x7", "auto", 7},
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	planCount := 0
	for _, tc := range cases {
		for _, m := range modes {
			stmtName := fmt.Sprintf("ex3584_%d_%s", planCount, m.name)
			if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+m.mode); err != nil {
				t.Fatalf("SET plan_cache_mode=%s: %v", m.mode, err)
			}
			explainSQL := "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + tc.sql
			if _, err := conn.Conn().Prepare(ctx, stmtName, explainSQL); err != nil {
				t.Fatalf("prepare %s (%s): %v", tc.name, m.name, err)
			}
			runOnce := func() []byte {
				t.Helper()
				if tc.mutating {
					tx, txErr := conn.Begin(ctx)
					if txErr != nil {
						t.Fatalf("begin tx %s: %v", tc.name, txErr)
					}
					var raw []byte
					scanErr := tx.QueryRow(ctx, stmtName, tc.args...).Scan(&raw)
					_ = tx.Rollback(ctx)
					if scanErr != nil {
						t.Fatalf("EXPLAIN %s (%s): %v", tc.name, m.name, scanErr)
					}
					return raw
				}
				var raw []byte
				if scanErr := conn.QueryRow(ctx, stmtName, tc.args...).Scan(&raw); scanErr != nil {
					t.Fatalf("EXPLAIN %s (%s): %v", tc.name, m.name, scanErr)
				}
				return raw
			}
			for i := 0; i < m.warmup; i++ {
				_ = runOnce()
			}
			raw := runOnce()
			_ = conn.Conn().Deallocate(ctx, stmtName)
			var envs []explain3584StoreEnvelope
			if err := json.Unmarshal(raw, &envs); err != nil || len(envs) == 0 {
				t.Fatalf("decode EXPLAIN %s (%s): err=%v", tc.name, m.name, err)
			}
			tr, tw := sumExplain3584StoreTempBlocks(envs[0].Plan)
			planCount++
			t.Logf("EXPLAIN %-48s mode=%-7s exec=%.2fms temp_read=%d temp_written=%d", tc.name, m.name, envs[0].ExecutionTime, tr, tw)
			if tr != 0 || tw != 0 {
				t.Errorf("EXPLAIN %s (%s) spilled to disk: temp_read=%d temp_written=%d\n%s", tc.name, m.name, tr, tw, string(raw))
			}
		}
	}
	_, _ = conn.Exec(ctx, "RESET plan_cache_mode")
	t.Logf("TOTAL EXPLAIN PLANS VERIFIED: %d (temp_read=0, temp_written=0 across 100%%)", planCount)
}
