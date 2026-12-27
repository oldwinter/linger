//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// TestRoomMembershipEventFloorsMigration verifies migration 01050 against real
// PostgreSQL data:
//   - One-time backfill records the conservative upgrade watermark
//     coalesce(max(room_seq), 0) for pre-upgrade direct Rooms and live
//     non-/btw child Threads regardless of occurred_at vs joined_at, while
//     excluding soft-deleted child Threads.
//   - Post-upgrade INSERT into room_members automatically snapshots live
//     direct + child Thread floors via room_members_record_event_floors, and
//     DELETE cascades cleanly.
//   - goose DownTo 1049 cleanly removes table, trigger, and function while
//     keeping lock_room_member_write_scope functional.
//   - goose UpTo 1050 reapplies cleanly and idempotently.
func TestRoomMembershipEventFloorsMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "room_membership_event_floors")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 1049); err != nil {
		t.Fatalf("goose UpTo 1049: %v", err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// Seed pre-upgrade tenant, actors, parent Room, live/empty/deleted child
	// Threads, pre-existing membership with an old joined_at, and Room Events
	// whose occurred_at is AFTER joined_at (clock-inverted / post-join).
	const (
		tenantID       = "ten_mig_1050"
		ownerID        = "act_owner_1050"
		agentPreID     = "act_agent_pre_1050"
		agentPostID    = "act_agent_post_1050"
		parentRoomID   = "room_parent_1050"
		childLiveID    = "room_child_live_1050"
		childEmptyID   = "room_child_empty_1050"
		childDeletedID = "room_child_deleted_1050"
		epochPre       = "ep_pre_1050"
		epochPost      = "ep_post_1050"
	)

	mustExec := func(label, sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("%s: %v", label, execErr)
		}
	}

	mustExec("seed actors", `
		INSERT INTO public.actors (id, tenant_id, kind, display_name, handle)
		VALUES
			($1, $4, 'human', 'Owner', NULL),
			($2, $4, 'agent', 'Agent Pre', 'agent_pre_1050'),
			($3, $4, 'agent', 'Agent Post', 'agent_post_1050')
	`, ownerID, agentPreID, agentPostID, tenantID)

	mustExec("seed parent room", `
		INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, next_room_seq)
		VALUES ($1, $2, 'Parent Room', $3, 3)
	`, parentRoomID, tenantID, ownerID)

	mustExec("seed root messages", `
		INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES
			('msg_root_live_1050', $1, $2, $3, 'root live', '[{"type":"text","content":"root live"}]'::jsonb),
			('msg_root_empty_1050', $1, $2, $3, 'root empty', '[{"type":"text","content":"root empty"}]'::jsonb),
			('msg_root_del_1050', $1, $2, $3, 'root del', '[{"type":"text","content":"root del"}]'::jsonb)
	`, tenantID, parentRoomID, ownerID)

	mustExec("seed child threads", `
		INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, next_room_seq, parent_room_id, root_message_id)
		VALUES
			($1, $4, 'Live Child Thread', $5, 2, $6, 'msg_root_live_1050'),
			($2, $4, 'Empty Child Thread', $5, 0, $6, 'msg_root_empty_1050'),
			($3, $4, 'Deleted Child Thread', $5, 1, $6, 'msg_root_del_1050')
	`, childLiveID, childEmptyID, childDeletedID, tenantID, ownerID, parentRoomID)

	mustExec("soft-delete deleted child thread", `
		UPDATE public.rooms
		SET deletion_started_at = now(),
		    deletion_started_by_actor_id = $2,
		    deleted_at = now(),
		    deleted_by_actor_id = $2
		WHERE id = $1
	`, childDeletedID, ownerID)

	// Membership joined_at is intentionally 1 hour BEFORE the seeded events'
	// occurred_at so an occurred_at < joined_at heuristic would have computed 0
	// instead of the conservative upgrade watermark.
	mustExec("seed pre-upgrade membership", `
		INSERT INTO public.room_members (
			room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id
		)
		VALUES ($1, $2, $3, 'member', $4, now() - interval '1 hour', $5)
	`, parentRoomID, tenantID, agentPreID, ownerID, epochPre)

	mustExec("seed room events", `
		INSERT INTO public.room_events (
			event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at
		)
		VALUES
			('ev_p_1', $1, $2, 1, 'room.created', $5, $2, '{}'::jsonb, now() - interval '2 hours'),
			('ev_p_2', $1, $2, 2, 'message.created', $5, 'msg_p_2', '{}'::jsonb, now() + interval '5 minutes'),
			('ev_p_3', $1, $2, 3, 'message.created', $5, 'msg_p_3', '{}'::jsonb, now() + interval '10 minutes'),
			('ev_c_1', $1, $3, 1, 'room.created', $5, $3, '{}'::jsonb, now() + interval '1 minute'),
			('ev_c_2', $1, $3, 2, 'message.created', $5, 'msg_c_2', '{}'::jsonb, now() + interval '2 minutes'),
			('ev_d_1', $1, $4, 1, 'room.created', $5, $4, '{}'::jsonb, now())
	`, tenantID, parentRoomID, childLiveID, childDeletedID, ownerID)

	assertSchema := func(want bool, phase string) {
		t.Helper()
		var tableExists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('public.room_membership_event_floors') IS NOT NULL`).Scan(&tableExists); err != nil {
			t.Fatalf("%s: check table: %v", phase, err)
		}
		if tableExists != want {
			t.Fatalf("%s: table exists=%v want=%v", phase, tableExists, want)
		}
		var indexExists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('public.room_membership_event_floors_room_idx') IS NOT NULL`).Scan(&indexExists); err != nil {
			t.Fatalf("%s: check index: %v", phase, err)
		}
		if indexExists != want {
			t.Fatalf("%s: index exists=%v want=%v", phase, indexExists, want)
		}
		var triggerExists bool
		if err := pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1
				FROM pg_trigger t
				JOIN pg_class c ON c.oid = t.tgrelid
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public'
				  AND c.relname = 'room_members'
				  AND t.tgname = 'room_members_record_event_floors'
				  AND NOT t.tgisinternal
			)
		`).Scan(&triggerExists); err != nil {
			t.Fatalf("%s: check trigger: %v", phase, err)
		}
		if triggerExists != want {
			t.Fatalf("%s: trigger exists=%v want=%v", phase, triggerExists, want)
		}
	}

	readFloors := func(epochID string) map[string]int64 {
		t.Helper()
		rows, queryErr := pool.Query(ctx, `
			SELECT room_id, floor_room_seq
			FROM public.room_membership_event_floors
			WHERE membership_epoch_id = $1
		`, epochID)
		if queryErr != nil {
			t.Fatalf("read floors for %s: %v", epochID, queryErr)
		}
		defer rows.Close()
		out := make(map[string]int64)
		for rows.Next() {
			var (
				roomID string
				floor  int64
			)
			if scanErr := rows.Scan(&roomID, &floor); scanErr != nil {
				t.Fatalf("scan floor row: %v", scanErr)
			}
			out[roomID] = floor
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			t.Fatalf("iterate floor rows: %v", rowsErr)
		}
		return out
	}

	assertSchema(false, "at 1049 before UpTo 1050")

	if _, err := provider.UpTo(ctx, 1050); err != nil {
		t.Fatalf("goose UpTo 1050: %v", err)
	}
	assertSchema(true, "after UpTo 1050")

	// Backfill MUST use conservative upgrade watermark (parent=3, childLive=2,
	// childEmpty=0) regardless of occurred_at > joined_at, and exclude soft-deleted child.
	preFloors := readFloors(epochPre)
	if len(preFloors) != 3 ||
		preFloors[parentRoomID] != 3 ||
		preFloors[childLiveID] != 2 ||
		preFloors[childEmptyID] != 0 {
		t.Fatalf("unexpected backfilled floors for %s: %+v", epochPre, preFloors)
	}
	if _, hasDeleted := preFloors[childDeletedID]; hasDeleted {
		t.Fatalf("soft-deleted child thread should not be backfilled: %+v", preFloors)
	}

	// Post-upgrade trigger test: advance events, insert a new membership, verify
	// trigger records exact live floors, and verify DELETE cascades.
	mustExec("append post-upgrade events", `
		INSERT INTO public.room_events (
			event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload
		)
		VALUES
			('ev_p_4', $1, $2, 4, 'message.created', $4, 'msg_p_4', '{}'::jsonb),
			('ev_c_3', $1, $3, 3, 'message.created', $4, 'msg_c_3', '{}'::jsonb)
	`, tenantID, parentRoomID, childLiveID, ownerID)

	mustExec("insert post-upgrade membership", `
		INSERT INTO public.room_members (
			room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id
		)
		VALUES ($1, $2, $3, 'member', $4, $5)
	`, parentRoomID, tenantID, agentPostID, ownerID, epochPost)

	postFloors := readFloors(epochPost)
	if len(postFloors) != 3 ||
		postFloors[parentRoomID] != 4 ||
		postFloors[childLiveID] != 3 ||
		postFloors[childEmptyID] != 0 {
		t.Fatalf("unexpected trigger floors for %s: %+v", epochPost, postFloors)
	}

	mustExec("delete post-upgrade membership", `
		DELETE FROM public.room_members WHERE room_id = $1 AND actor_id = $2
	`, parentRoomID, agentPostID)
	if cascaded := readFloors(epochPost); len(cascaded) != 0 {
		t.Fatalf("expected ON DELETE CASCADE to remove floors for %s, got %+v", epochPost, cascaded)
	}

	// Down migration must cleanly drop schema and restore lock_room_member_write_scope.
	if _, err := provider.DownTo(ctx, 1049); err != nil {
		t.Fatalf("goose DownTo 1049: %v", err)
	}
	assertSchema(false, "after DownTo 1049")

	// Verify restored lock_room_member_write_scope still succeeds on INSERT/DELETE.
	mustExec("insert membership after DownTo 1049", `
		INSERT INTO public.room_members (
			room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id
		)
		VALUES ($1, $2, $3, 'member', $4, 'ep_down_check_1050')
	`, parentRoomID, tenantID, agentPostID, ownerID)
	mustExec("delete membership after DownTo 1049", `
		DELETE FROM public.room_members WHERE room_id = $1 AND actor_id = $2
	`, parentRoomID, agentPostID)

	// Reapplying UpTo 1050 must be idempotent and backfill the latest watermarks.
	if _, err := provider.UpTo(ctx, 1050); err != nil {
		t.Fatalf("reapply goose UpTo 1050: %v", err)
	}
	assertSchema(true, "after reapply UpTo 1050")

	reappliedFloors := readFloors(epochPre)
	if len(reappliedFloors) != 3 ||
		reappliedFloors[parentRoomID] != 4 ||
		reappliedFloors[childLiveID] != 3 ||
		reappliedFloors[childEmptyID] != 0 {
		t.Fatalf("unexpected reapplied backfill floors for %s: %+v", epochPre, reappliedFloors)
	}
}
