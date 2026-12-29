package store_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

var searchPostgresSuite testdb.Suite

func TestMain(m *testing.M) { os.Exit(searchPostgresSuite.Run(m)) }

// referenceSearchTenantMessagesSQL is the pre-#2720 strpos-based query used as
// the differential parity oracle against SearchTenantMessagesForAccount.
const referenceSearchTenantMessagesSQL = `
WITH page AS (
  SELECT m.id, m.created_at
  FROM messages m
  JOIN rooms r ON r.id=m.room_id
  JOIN actors caller ON caller.tenant_id=r.tenant_id AND caller.account_id=$1::text AND caller.kind='human'
  JOIN rooms access_room
    ON access_room.id=COALESCE(r.parent_room_id, r.id)
   AND access_room.deleted_at IS NULL
   AND access_room.deletion_started_at IS NULL
  JOIN active_room_members membership
    ON membership.room_id=access_room.id AND membership.actor_id=caller.id
  LEFT JOIN room_member_states departure
    ON departure.room_id=access_room.id AND departure.actor_id=caller.id
   AND departure.participation_epoch_id=membership.membership_epoch_id
   AND departure.left_at IS NOT NULL
  LEFT JOIN room_member_states frozen
    ON frozen.room_id=r.id AND frozen.actor_id=caller.id
   AND frozen.participation_epoch_id=membership.membership_epoch_id
   AND frozen.left_at IS NOT NULL
  WHERE r.tenant_id=$2::text
    AND r.deleted_at IS NULL
    AND r.deletion_started_at IS NULL
    AND r.side_chat_kind <> 'btw'
    AND ($3::text='' OR r.id=$3::text)
    AND m.message_kind='conversation'
    AND m.card_context_message_id IS NULL
    AND (departure.room_id IS NULL OR EXISTS (
      SELECT 1 FROM room_events saved
      WHERE saved.tenant_id=r.tenant_id AND saved.room_id=r.id AND saved.resource_id=m.id
        AND saved.event_type='message.created' AND saved.room_seq<=frozen.left_room_seq
    ))
    AND NOT EXISTS (
      SELECT 1 FROM work_item_room_links work_room
      WHERE work_room.tenant_id=r.tenant_id AND work_room.room_id=r.id AND work_room.link_type='work'
    )
    AND strpos(lower(m.body),lower($4::text))>0
    AND ($5::text='' OR (m.created_at,m.id) < (
      SELECT created_at,id FROM messages WHERE id=$5::text
    ))
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT $6::int
)
SELECT m.id, m.tenant_id, m.room_id, m.room_seq, m.author_actor_id, m.body, m.segments, m.message_kind, m.delivery_mode,
       m.card_context_message_id, m.card_title, m.card_kind, m.created_at,
       m.reply_to_message_id, m.mention_everyone,
       author.kind AS author_kind, author.display_name AS author_display_name,
       author.account_id AS author_account_id, author.handle AS author_handle,
       author.created_at AS author_created_at,
       r.name AS room_name,
       (r.direct_agent_actor_id IS NOT NULL)::boolean AS is_direct,
       coalesce(direct_peer.display_name,'')::text AS direct_peer_display_name,
       (r.parent_room_id IS NOT NULL)::boolean AS is_thread,
       coalesce(r.parent_room_id,'')::text AS parent_room_id,
       coalesce(r.root_message_id,'')::text AS root_message_id,
       coalesce(r.archived_at, parent_room.archived_at)::timestamptz AS room_archived_at,
       coalesce(r.channel_kind,'')::text AS channel_kind
FROM page
JOIN messages m ON m.id=page.id
JOIN rooms r ON r.id=m.room_id
LEFT JOIN rooms parent_room
  ON parent_room.id=coalesce(r.parent_room_id, r.side_chat_of_room_id) AND parent_room.tenant_id=r.tenant_id AND parent_room.deleted_at IS NULL
JOIN actors author ON author.id=m.author_actor_id AND author.tenant_id=m.tenant_id
LEFT JOIN actors direct_peer
  ON direct_peer.id=r.direct_agent_actor_id AND direct_peer.tenant_id=r.tenant_id
ORDER BY page.created_at DESC, page.id DESC
`

func runReferenceSearchTenantMessages(ctx context.Context, pool *pgxpool.Pool, arg store.SearchTenantMessagesForAccountParams) ([]store.SearchTenantMessagesForAccountRow, error) {
	rows, err := pool.Query(ctx, referenceSearchTenantMessagesSQL,
		arg.AccountID,
		arg.TenantID,
		arg.RoomID,
		arg.Query,
		arg.Cursor,
		arg.PageLimit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []store.SearchTenantMessagesForAccountRow{}
	for rows.Next() {
		var i store.SearchTenantMessagesForAccountRow
		if err := rows.Scan(
			&i.ID,
			&i.TenantID,
			&i.RoomID,
			&i.RoomSeq,
			&i.AuthorActorID,
			&i.Body,
			&i.Segments,
			&i.MessageKind,
			&i.DeliveryMode,
			&i.CardContextMessageID,
			&i.CardTitle,
			&i.CardKind,
			&i.CreatedAt,
			&i.ReplyToMessageID,
			&i.MentionEveryone,
			&i.AuthorKind,
			&i.AuthorDisplayName,
			&i.AuthorAccountID,
			&i.AuthorHandle,
			&i.AuthorCreatedAt,
			&i.RoomName,
			&i.IsDirect,
			&i.DirectPeerDisplayName,
			&i.IsThread,
			&i.ParentRoomID,
			&i.RootMessageID,
			&i.RoomArchivedAt,
			&i.ChannelKind,
		); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return items, nil
}

func hashSearchRows(t *testing.T, rows []store.SearchTenantMessagesForAccountRow) string {
	t.Helper()
	raw, err := json.Marshal(rows)
	if err != nil {
		t.Fatalf("marshal search rows: %v", err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

type searchParityFixture struct {
	tenA        string
	tenB        string
	accAlice    string
	accBob      string
	accCarol    string
	roomMain    string
	roomDirect  string
	roomThread  string
	roomLeft    string
	roomLeftThr string
	roomBobOnly string
	roomTenB    string
}

func seedSearchParityCorpus(t *testing.T, ctx context.Context, pool *pgxpool.Pool) searchParityFixture {
	t.Helper()
	exec := func(sqlText string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sqlText, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql=%s", err, sqlText)
		}
	}

	fx := searchParityFixture{
		tenA:        "ten_search_a",
		tenB:        "ten_search_b",
		accAlice:    "acc_search_alice",
		accBob:      "acc_search_bob",
		accCarol:    "acc_search_carol",
		roomMain:    "room_search_main",
		roomDirect:  "room_search_direct",
		roomThread:  "room_search_thread",
		roomLeft:    "room_search_left",
		roomLeftThr: "room_search_left_thread",
		roomBobOnly: "room_search_bob_only",
		roomTenB:    "room_search_ten_b",
	}

	const (
		actAliceA   = "act_search_alice_a"
		actBobA     = "act_search_bob_a"
		actAgentA   = "act_search_agent_a"
		actCarolB   = "act_search_carol_b"
		roomBtw     = "room_search_btw"
		roomDeleted = "room_search_deleted"
		roomDelProg = "room_search_del_prog"
		roomWork    = "room_search_work"
	)

	exec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, 'search_alice@example.com', 'x'), ($2, 'search_bob@example.com', 'x'), ($3, 'search_carol@example.com', 'x')`,
		fx.accAlice, fx.accBob, fx.accCarol)
	exec(`
INSERT INTO actors (id, tenant_id, kind, display_name, account_id, handle) VALUES
  ($1, $6, 'human', 'Alice', $3, NULL),
  ($2, $6, 'human', 'Bob', $4, NULL),
  ($8, $6, 'agent', 'Helper Bot', NULL, 'search-helper'),
  ($9, $7, 'human', 'Carol Tenant B', $5, NULL)`,
		actAliceA, actBobA, fx.accAlice, fx.accBob, fx.accCarol, fx.tenA, fx.tenB, actAgentA, actCarolB,
	)
	exec(`
INSERT INTO agent_registrations (
  actor_id, tenant_id, agent_management_id, status, instructions,
  runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
) VALUES ($1, $2, $1, 'active', 'Search parity helper', 'test-model', $3, 'comp_search', 'codex', 'grant_search')`,
		actAgentA, fx.tenA, actAliceA,
	)

	exec(`
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES
  ($1, $6, 'Main Room', $8),
  ($2, $6, 'Left Room', $8),
  ($3, $6, 'Work Room', $8),
  ($4, $6, 'Bob Private', $9),
  ($5, $7, 'Tenant B Room', $10)`,
		fx.roomMain, fx.roomLeft, roomWork, fx.roomBobOnly, fx.roomTenB, fx.tenA, fx.tenB, actAliceA, actBobA, actCarolB,
	)
	exec(`
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
VALUES ($1, $2, 'Direct Chat', $3, $3, $4)`,
		fx.roomDirect, fx.tenA, actAliceA, actAgentA,
	)
	exec(`
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id)
VALUES
  ($1, $3, 'Deleted Room', $4, now() - interval '2 hours', $4, now() - interval '1 hour', $4),
  ($2, $3, 'Deleting Room', $4, now() - interval '30 minutes', $4, NULL, NULL)`,
		roomDeleted, roomDelProg, fx.tenA, actAliceA,
	)
	exec(`
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, side_chat_kind, side_chat_of_room_id, owner_human_actor_id, memory_excluded, mute_notifications)
VALUES ($1, $2, 'Stealth BTW', $3, 'btw', $4, $3, true, true)`,
		roomBtw, fx.tenA, actAliceA, fx.roomMain,
	)

	exec(`
INSERT INTO room_members (tenant_id, room_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ($1, $3, $9, 'owner', $9, 'ep_main'),
  ($1, $4, $9, 'owner', $9, 'ep_direct'),
  ($1, $5, $9, 'owner', $9, 'ep_left'),
  ($1, $6, $9, 'owner', $9, 'ep_btw'),
  ($1, $7, $9, 'owner', $9, 'ep_del'),
  ($1, $8, $9, 'owner', $9, 'ep_del_prog'),
  ($1, $12, $9, 'owner', $9, 'ep_work'),
  ($1, $13, $10, 'owner', $10, 'ep_bob_only'),
  ($2, $14, $11, 'owner', $11, 'ep_ten_b')`,
		fx.tenA, fx.tenB, fx.roomMain, fx.roomDirect, fx.roomLeft, roomBtw, roomDeleted, roomDelProg,
		actAliceA, actBobA, actCarolB, roomWork, fx.roomBobOnly, fx.roomTenB,
	)

	exec(`
INSERT INTO work_items (id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id)
VALUES ('wi_search_1', $1, 1, 'task', 'Work Item', $2, $2)`, fx.tenA, actAliceA)
	exec(`
INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
VALUES ('wi_search_1', $1, 'work', $2, $3)`, fx.tenA, roomWork, actAliceA)

	baseTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	insertMsg := func(id, tenantID, roomID, authorID, body, kind string, cardCtx *string, ts time.Time) {
		t.Helper()
		exec(`
INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, card_context_message_id, created_at)
VALUES ($1, $2, $3, $4, $5, '[{"type":"text","content":"x"}]'::jsonb, $6, $7, $8)`,
			id, tenantID, roomID, authorID, body, kind, cardCtx, ts,
		)
	}

	insertMsg("msg_root_main", fx.tenA, fx.roomMain, actAliceA, "Root thread anchor KrakenDeploy", "conversation", nil, baseTime.Add(1*time.Second))
	insertMsg("msg_root_left", fx.tenA, fx.roomLeft, actAliceA, "Left room before freeze KrakenDeploy", "conversation", nil, baseTime.Add(2*time.Second))
	exec(`
INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES
  ($1, $3, 'Main Thread', $4, $5, 'msg_root_main'),
  ($2, $3, 'Left Thread', $4, $6, 'msg_root_left')`,
		fx.roomThread, fx.roomLeftThr, fx.tenA, actAliceA, fx.roomMain, fx.roomLeft,
	)

	insertMsg("msg_left_after", fx.tenA, fx.roomLeft, actAgentA, "Left room AFTER freeze KrakenDeploy", "conversation", nil, baseTime.Add(3*time.Second))
	insertMsg("msg_left_thr_before", fx.tenA, fx.roomLeftThr, actAliceA, "Left thread BEFORE freeze KrakenDeploy", "conversation", nil, baseTime.Add(4*time.Second))
	insertMsg("msg_left_thr_after", fx.tenA, fx.roomLeftThr, actAgentA, "Left thread AFTER freeze KrakenDeploy", "conversation", nil, baseTime.Add(5*time.Second))
	exec(`
INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_l1', $1, $2, 1, 'message.created', $4, 'msg_root_left', '{}'::jsonb),
  ('ev_l2', $1, $2, 2, 'message.created', $5, 'msg_left_after', '{}'::jsonb),
  ('ev_lt1', $1, $3, 1, 'message.created', $4, 'msg_left_thr_before', '{}'::jsonb),
  ('ev_lt2', $1, $3, 2, 'message.created', $5, 'msg_left_thr_after', '{}'::jsonb)`,
		fx.tenA, fx.roomLeft, fx.roomLeftThr, actAliceA, actAgentA,
	)
	exec(`
INSERT INTO room_member_states (room_id, actor_id, left_at, participation_epoch_id, left_room_seq) VALUES
  ($1, $3, now() - interval '10 minutes', 'ep_left', 1),
  ($2, $3, now() - interval '10 minutes', 'ep_left', 1)`,
		fx.roomLeft, fx.roomLeftThr, actAliceA,
	)

	tieTime := baseTime.Add(30 * time.Second)
	cjkBody := "CJK token " + "\u4f60\u597d\u4e16\u754c" + " and kana " + "\u30ed\u30fc\u30eb\u30d0\u30c3\u30af\u30b9\u30af\u30ea\u30d7\u30c8"
	emojiBody := "Launch signal " + "\U0001f680\U0001f525\u2728" + " Caf\u00e9 \u00c9clair ready"
	insertMsg("msg_m_ascii_1", fx.tenA, fx.roomMain, actAliceA, "KrakenDeployPlan for Friday rollout", "conversation", nil, baseTime.Add(10*time.Second))
	insertMsg("msg_m_ascii_2", fx.tenA, fx.roomDirect, actAgentA, "kraken retro notes and rollout verification steps", "conversation", nil, baseTime.Add(11*time.Second))
	insertMsg("msg_m_ascii_3", fx.tenA, fx.roomThread, actAliceA, "KRAKEN UPPERCASE in thread", "conversation", nil, baseTime.Add(12*time.Second))
	insertMsg("msg_m_pct", fx.tenA, fx.roomMain, actAliceA, "Discount 100% applied today", "conversation", nil, baseTime.Add(13*time.Second))
	insertMsg("msg_m_under", fx.tenA, fx.roomMain, actAliceA, "Identifier snake_case_token active", "conversation", nil, baseTime.Add(14*time.Second))
	insertMsg("msg_m_decoy", fx.tenA, fx.roomMain, actAliceA, "Identifier snakeXcaseXtoken decoy", "conversation", nil, baseTime.Add(15*time.Second))
	insertMsg("msg_m_bs", fx.tenA, fx.roomMain, actAliceA, `Windows path C:\alpha\beta\file.txt`, "conversation", nil, baseTime.Add(16*time.Second))
	insertMsg("msg_m_bs_pct", fx.tenA, fx.roomMain, actAliceA, `Literal \% sequence here`, "conversation", nil, baseTime.Add(17*time.Second))
	insertMsg("msg_m_dbl_bs", fx.tenA, fx.roomMain, actAliceA, `Escaped \\ double backslash`, "conversation", nil, baseTime.Add(18*time.Second))
	insertMsg("msg_m_combo", fx.tenA, fx.roomMain, actAliceA, `Combo %_\% literal match`, "conversation", nil, baseTime.Add(19*time.Second))
	insertMsg("msg_m_trail_bs", fx.tenA, fx.roomMain, actAliceA, `Trailing slash \`, "conversation", nil, baseTime.Add(20*time.Second))
	insertMsg("msg_m_newline", fx.tenA, fx.roomMain, actAliceA, "Multi\nline\tKrakenSpan\r\nboundary", "conversation", nil, baseTime.Add(21*time.Second))
	insertMsg("msg_m_cjk", fx.tenA, fx.roomMain, actAliceA, cjkBody, "conversation", nil, baseTime.Add(22*time.Second))
	insertMsg("msg_m_emoji", fx.tenA, fx.roomMain, actAliceA, emojiBody, "conversation", nil, baseTime.Add(23*time.Second))
	insertMsg("msg_m_short", fx.tenA, fx.roomMain, actAliceA, "Exact z marker and qx pair", "conversation", nil, baseTime.Add(24*time.Second))
	insertMsg("msg_m_tie_a", fx.tenA, fx.roomMain, actAliceA, "TieBreakNeedle alpha", "conversation", nil, tieTime)
	insertMsg("msg_m_tie_b", fx.tenA, fx.roomMain, actAliceA, "TieBreakNeedle beta", "conversation", nil, tieTime)
	insertMsg("msg_m_tie_c", fx.tenA, fx.roomMain, actAliceA, "TieBreakNeedle gamma", "conversation", nil, tieTime)

	cardRoot := "msg_m_ascii_1"
	insertMsg("msg_ex_runtime", fx.tenA, fx.roomMain, actAgentA, "Hidden KrakenDeploy % _ \\ agent_runtime", "agent_runtime", nil, baseTime.Add(40*time.Second))
	insertMsg("msg_ex_notice", fx.tenA, fx.roomMain, actAgentA, "Hidden KrakenDeploy task_terminal_notice", "task_terminal_notice", nil, baseTime.Add(41*time.Second))
	insertMsg("msg_ex_cardctx", fx.tenA, fx.roomMain, actAliceA, "Hidden KrakenDeploy % _ \\ card_context", "conversation", &cardRoot, baseTime.Add(42*time.Second))
	insertMsg("msg_ex_btw", fx.tenA, roomBtw, actAliceA, "Hidden KrakenDeploy in btw side chat", "conversation", nil, baseTime.Add(43*time.Second))
	insertMsg("msg_ex_del", fx.tenA, roomDeleted, actAliceA, "Hidden KrakenDeploy in deleted room", "conversation", nil, baseTime.Add(44*time.Second))
	insertMsg("msg_ex_delprog", fx.tenA, roomDelProg, actAliceA, "Hidden KrakenDeploy in deleting room", "conversation", nil, baseTime.Add(45*time.Second))
	insertMsg("msg_ex_work", fx.tenA, roomWork, actAliceA, "Hidden KrakenDeploy in work room", "conversation", nil, baseTime.Add(46*time.Second))
	insertMsg("msg_ex_bobonly", fx.tenA, fx.roomBobOnly, actBobA, "Hidden KrakenDeploy in Bob private room", "conversation", nil, baseTime.Add(47*time.Second))
	insertMsg("msg_tenb_carol", fx.tenB, fx.roomTenB, actCarolB, "Tenant B KrakenDeploy visible only to Carol", "conversation", nil, baseTime.Add(48*time.Second))

	exec("ANALYZE")
	return fx
}

func databaseFoldsAccentedPhrase(t *testing.T, ctx context.Context, pool *pgxpool.Pool) (ctype string, foldsPhrase bool) {
	t.Helper()
	// Check exact full-phrase folding under the active database locale rather
	// than a single word so locales with special case rules (for example
	// Turkish dotted/dotless I) match PostgreSQL lower() behavior exactly.
	if err := pool.QueryRow(
		ctx,
		"SELECT datctype, strpos(lower('Caf\u00e9 \u00c9clair'), lower('CAF\u00c9 \u00c9CLAIR')) > 0 FROM pg_database WHERE datname = current_database()",
	).Scan(&ctype, &foldsPhrase); err != nil {
		t.Fatalf("inspect database ctype and accented phrase folding: %v", err)
	}
	return ctype, foldsPhrase
}

func assertTrgmIndexValidForSearch(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	var valid bool
	if err := pool.QueryRow(ctx, `
		SELECT i.indisvalid
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_index i ON i.indexrelid = c.oid
		WHERE n.nspname = 'public'
		  AND c.relname = 'messages_conversation_body_trgm_idx'`,
	).Scan(&valid); err != nil {
		t.Fatalf("expected public.messages_conversation_body_trgm_idx to exist: %v", err)
	}
	if !valid {
		t.Fatal("expected public.messages_conversation_body_trgm_idx to have indisvalid=true")
	}
}

type searchParityCase struct {
	name      string
	params    store.SearchTenantMessagesForAccountParams
	wantCount int // -1 skips fixed count check (still enforces exact parity)
}

func buildSearchParityCases(fx searchParityFixture, accentFoldCount int) []searchParityCase {
	return []searchParityCase{
		{name: "ascii mixed case", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "kraken", PageLimit: 50}, wantCount: 7},
		{name: "ascii uppercase", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "KRAKENDEPLOY", PageLimit: 50}, wantCount: 4},
		{name: "multi-word phrase", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "rollout verification steps", PageLimit: 50}, wantCount: 1},
		{name: "wildcard percent literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "%", PageLimit: 50}, wantCount: 3},
		{name: "wildcard underscore literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "_", PageLimit: 50}, wantCount: 2},
		{name: "underscore does not match arbitrary char", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "snake_case_token", PageLimit: 50}, wantCount: 1},
		{name: "single backslash literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: `\`, PageLimit: 50}, wantCount: 5},
		{name: "escaped backslash-percent literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: `\%`, PageLimit: 50}, wantCount: 2},
		{name: "double backslash literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: `\\`, PageLimit: 50}, wantCount: 1},
		{name: "combined wildcard escape literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: `%_\%`, PageLimit: 50}, wantCount: 1},
		{name: "trailing backslash literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: `slash \`, PageLimit: 50}, wantCount: 1},
		{name: "newline substring", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "Multi\nline\tkrakenspan", PageLimit: 50}, wantCount: 1},
		{name: "short 1-char", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "z", PageLimit: 50}, wantCount: 3},
		{name: "short 2-char", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "qx", PageLimit: 50}, wantCount: 1},
		{name: "short 3-char", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "kra", PageLimit: 50}, wantCount: 7},
		{name: "empty query", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "", PageLimit: 50}, wantCount: -1},
		{name: "non-matching query", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "zzznomatch999", PageLimit: 50}, wantCount: 0},
		{name: "cjk 4-char substring", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "\u4f60\u597d\u4e16\u754c", PageLimit: 50}, wantCount: 1},
		{name: "cjk 2-char substring", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "\u597d\u4e16", PageLimit: 50}, wantCount: 1},
		{name: "kana substring", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "\u30ed\u30fc\u30eb\u30d0\u30c3\u30af", PageLimit: 50}, wantCount: 1},
		{name: "accented latin case-insensitive fold", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "CAF\u00c9 \u00c9CLAIR", PageLimit: 50}, wantCount: accentFoldCount},
		{name: "accented latin exact-case non-ascii", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "caf\u00e9 \u00c9clair", PageLimit: 50}, wantCount: 1},
		{name: "emoji substring", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "\U0001f680\U0001f525\u2728", PageLimit: 50}, wantCount: 1},
		{name: "room-scoped readable room", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomMain, Query: "kraken", PageLimit: 50}, wantCount: 3},
		{name: "room-scoped thread room", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomThread, Query: "kraken", PageLimit: 50}, wantCount: 1},
		{name: "room-scoped left room freeze", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomLeft, Query: "kraken", PageLimit: 50}, wantCount: 1},
		{name: "room-scoped left thread freeze", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomLeftThr, Query: "kraken", PageLimit: 50}, wantCount: 1},
		{name: "room-scoped accented latin fold", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomMain, Query: "CAF\u00c9 \u00c9CLAIR", PageLimit: 50}, wantCount: accentFoldCount},
		{name: "room-scoped wildcard literal", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomMain, Query: `%_\%`, PageLimit: 50}, wantCount: 1},
		{name: "room-scoped tie-break cursor", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomMain, Query: "TieBreakNeedle", Cursor: "msg_m_tie_b", PageLimit: 2}, wantCount: 1},
		{name: "room-scoped missing cursor returns empty", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomMain, Query: "kraken", Cursor: "msg_does_not_exist", PageLimit: 50}, wantCount: 0},
		{name: "room-scoped unreadable room", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomBobOnly, Query: "kraken", PageLimit: 50}, wantCount: 0},
		{name: "room-scoped cross-tenant room", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, RoomID: fx.roomTenB, Query: "kraken", PageLimit: 50}, wantCount: 0},
		{name: "cross-tenant isolation for carol", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accCarol, TenantID: fx.tenB, Query: "kraken", PageLimit: 50}, wantCount: 1},
		{name: "tie-break page 1", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "TieBreakNeedle", PageLimit: 2}, wantCount: 2},
		{name: "tie-break page 2 cursor", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "TieBreakNeedle", Cursor: "msg_m_tie_b", PageLimit: 2}, wantCount: 1},
		{name: "missing cursor returns empty", params: store.SearchTenantMessagesForAccountParams{AccountID: fx.accAlice, TenantID: fx.tenA, Query: "kraken", Cursor: "msg_does_not_exist", PageLimit: 50}, wantCount: 0},
	}
}

func assertSearchParityCases(t *testing.T, ctx context.Context, pool *pgxpool.Pool, fx searchParityFixture, cases []searchParityCase) {
	t.Helper()
	queries := store.New(pool)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			want, err := runReferenceSearchTenantMessages(ctx, pool, tc.params)
			if err != nil {
				t.Fatalf("reference query failed: %v", err)
			}
			got, err := queries.SearchTenantMessagesForAccount(ctx, tc.params)
			if err != nil {
				t.Fatalf("SearchTenantMessagesForAccount failed: %v", err)
			}
			if tc.wantCount >= 0 && len(got) != tc.wantCount {
				t.Fatalf("len(got) = %d, want %d (ref=%d)", len(got), tc.wantCount, len(want))
			}
			wantHash := hashSearchRows(t, want)
			gotHash := hashSearchRows(t, got)
			if gotHash != wantHash || !reflect.DeepEqual(got, want) {
				t.Fatalf("parity mismatch: got_sha256=%s want_sha256=%s len(got)=%d len(want)=%d", gotHash, wantHash, len(got), len(want))
			}
			for _, row := range got {
				if strings.HasPrefix(row.ID, "msg_ex_") || row.ID == "msg_left_after" || row.ID == "msg_left_thr_after" {
					t.Fatalf("excluded message %q leaked into results", row.ID)
				}
				if tc.params.TenantID == fx.tenA && row.ID == "msg_tenb_carol" {
					t.Fatalf("cross-tenant message %q leaked into %s results", row.ID, fx.tenA)
				}
			}
		})
	}
}

// TestSearchTenantMessagesForAccountDifferentialParity proves exact row-for-row
// and SHA-256 equivalence between SearchTenantMessagesForAccount and the
// reference strpos(lower(m.body), lower($query)) > 0 query across wildcard
// escapes, short/empty queries, Unicode/CJK/emoji, visibility/leave-freeze
// filters, single-room scoping, tie-breaking, and cursor pagination.
func TestSearchTenantMessagesForAccountDifferentialParity(t *testing.T) {
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()

	fx := seedSearchParityCorpus(t, ctx, pool)
	assertTrgmIndexValidForSearch(t, ctx, pool)
	ctype, foldsPhrase := databaseFoldsAccentedPhrase(t, ctx, pool)
	accentFoldCount := 0
	if foldsPhrase {
		accentFoldCount = 1
	}
	t.Logf("default test database ctype=%q foldsAccentedPhrase=%v", ctype, foldsPhrase)
	assertSearchParityCases(t, ctx, pool, fx, buildSearchParityCases(fx, accentFoldCount))
}

func randomLocaleDBName(t *testing.T, prefix string) string {
	t.Helper()
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		t.Fatalf("generate db suffix: %v", err)
	}
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(buf[:]))
}

// TestSearchTenantMessagesForAccountLocaleAccentsAndParity verifies accented
// character counts according to each database locale (always testing C locale
// plus every other available libc UTF-8 locale on the PostgreSQL server) while
// asserting exact SHA-256 parity against the original strpos oracle both with
// and without the pg_trgm index.
func TestSearchTenantMessagesForAccountLocaleAccentsAndParity(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("integration tests require the managed test database runner")
	}
	ctx := t.Context()
	controlCfg, err := testdb.ControlConfig(ctx)
	if err != nil {
		t.Fatalf("load control config: %v", err)
	}
	controlURL := controlCfg.ConnString()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control pool: %v", err)
	}
	t.Cleanup(controlPool.Close)

	// Always include C (native bundled PG17 uses initdb --no-locale -> C) plus
	// any distinct libc UTF-8 locales installed on the PostgreSQL host.
	locales := []string{"C"}
	seen := map[string]bool{"C": true, "POSIX": true}
	rows, err := controlPool.Query(ctx, `
		SELECT DISTINCT collcollate
		FROM pg_collation
		WHERE collprovider = 'c'
		  AND collcollate IS NOT NULL
		  AND collcollate = collctype
		  AND (collcollate ILIKE '%utf8%' OR collcollate ILIKE '%utf-8%')
		ORDER BY collcollate`)
	if err != nil {
		t.Fatalf("list available UTF-8 libc locales: %v", err)
	}
	for rows.Next() {
		var loc string
		if err := rows.Scan(&loc); err != nil {
			rows.Close()
			t.Fatalf("scan locale: %v", err)
		}
		if !seen[loc] {
			seen[loc] = true
			locales = append(locales, loc)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate locales: %v", err)
	}
	t.Logf("discovered locales to verify: %v", locales)
	for _, requiredLoc := range []string{"C", "C.utf8", "en_US.utf8"} {
		if !seen[requiredLoc] {
			t.Fatalf("required test container locale %q missing from discovered locales %v", requiredLoc, locales)
		}
	}

	for _, loc := range locales {
		t.Run("locale_"+loc, func(t *testing.T) {
			dbName := randomLocaleDBName(t, "teamhub_search_loc")
			createSQL := fmt.Sprintf(
				"CREATE DATABASE %s TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LC_COLLATE '%s' LC_CTYPE '%s'",
				pgx.Identifier{dbName}.Sanitize(),
				strings.ReplaceAll(loc, "'", "''"),
				strings.ReplaceAll(loc, "'", "''"),
			)
			skipDBCleanup := false
			t.Cleanup(func() {
				if skipDBCleanup {
					return
				}
				cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				if _, err := controlPool.Exec(cleanupCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)"); err != nil {
					t.Errorf("drop locale database %q (%s): %v", dbName, loc, err)
				}
			})
			if _, err := controlPool.Exec(ctx, createSQL); err != nil {
				var createPgErr *pgconn.PgError
				if errors.As(err, &createPgErr) {
					skipDBCleanup = true
				}
				t.Fatalf("create locale database %q (%s): %v", dbName, loc, err)
			}

			dbURL, err := testdb.WithDatabase(controlURL, dbName)
			if err != nil {
				t.Fatalf("build locale database URL: %v", err)
			}
			if err := migrations.Up(ctx, dbURL); err != nil {
				t.Fatalf("migrate locale database (%s): %v", loc, err)
			}
			pool, err := pgxpool.New(ctx, dbURL)
			if err != nil {
				t.Fatalf("open locale database (%s): %v", loc, err)
			}
			t.Cleanup(pool.Close)

			fx := seedSearchParityCorpus(t, ctx, pool)
			assertTrgmIndexValidForSearch(t, ctx, pool)
			ctype, foldsPhrase := databaseFoldsAccentedPhrase(t, ctx, pool)
			if loc == "C" && foldsPhrase {
				t.Fatalf("locale %q unexpectedly folded accented uppercase Latin phrase", ctype)
			}
			if (loc == "C.utf8" || loc == "en_US.utf8") && !foldsPhrase {
				t.Fatalf("locale %q unexpectedly failed to fold accented uppercase Latin phrase", ctype)
			}
			wantAccentCount := 0
			if foldsPhrase {
				wantAccentCount = 1
			}
			t.Logf("locale=%s datctype=%s foldsAccentedPhrase=%v expected_accent_fold_count=%d", loc, ctype, foldsPhrase, wantAccentCount)

			cases := buildSearchParityCases(fx, wantAccentCount)
			t.Run("with_trgm", func(t *testing.T) {
				assertSearchParityCases(t, ctx, pool, fx, cases)
			})
			if _, err := pool.Exec(ctx, "DROP INDEX IF EXISTS public.messages_conversation_body_trgm_idx"); err != nil {
				t.Fatalf("drop trgm index: %v", err)
			}
			if _, err := pool.Exec(ctx, "DROP EXTENSION IF EXISTS pg_trgm"); err != nil {
				t.Fatalf("drop pg_trgm extension: %v", err)
			}
			t.Run("without_trgm", func(t *testing.T) {
				assertSearchParityCases(t, ctx, pool, fx, cases)
			})
		})
	}
}
