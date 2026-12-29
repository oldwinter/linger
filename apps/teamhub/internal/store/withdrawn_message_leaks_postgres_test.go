package store_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type withdrawnLeakFixture struct {
	tenantID string
	accAlice string
	accBob   string
	actAlice string
	actBob   string
	actAgA   string
	actAgB   string
	ctxA     string
	ctxB     string
	seq      map[string]int64
}

func newWithdrawnLeakFixture(t *testing.T, ctx context.Context, pool *pgxpool.Pool) *withdrawnLeakFixture {
	t.Helper()
	fx := &withdrawnLeakFixture{
		tenantID: "ten_w3253",
		accAlice: "acc_w3253_alice",
		accBob:   "acc_w3253_bob",
		actAlice: "act_w3253_alice",
		actBob:   "act_w3253_bob",
		actAgA:   "act_w3253_agent_a",
		actAgB:   "act_w3253_agent_b",
		ctxA:     "ctx_w3253_a",
		ctxB:     "ctx_w3253_b",
		seq:      make(map[string]int64),
	}
	fx.exec(t, ctx, pool, `INSERT INTO accounts(id,email,password_hash) VALUES ($1,'w3253_alice@example.com','x'),($2,'w3253_bob@example.com','x')`, fx.accAlice, fx.accBob)
	fx.exec(t, ctx, pool, `
INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
  ($1,$5,'human','Alice',$3,NULL),
  ($2,$5,'human','Bob',$4,NULL),
  ($6,$5,'agent','Agent Alpha',NULL,'w3253-alpha'),
  ($7,$5,'agent','Agent Beta',NULL,'w3253-beta')`,
		fx.actAlice, fx.actBob, fx.accAlice, fx.accBob, fx.tenantID, fx.actAgA, fx.actAgB)
	fx.exec(t, ctx, pool, `
INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id) VALUES
  ($1,$3,$1,'active','Alpha','test-model',$4,'comp_w3253','codex','grant_w3253'),
  ($2,$3,$2,'active','Beta','test-model',$4,'comp_w3253','codex','grant_w3253')`,
		fx.actAgA, fx.actAgB, fx.tenantID, fx.actAlice)
	return fx
}

func (fx *withdrawnLeakFixture) exec(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sqlText string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(ctx, sqlText, args...); err != nil {
		t.Fatalf("exec failed: %v\nsql=%s", err, sqlText)
	}
}

func (fx *withdrawnLeakFixture) createRoom(t *testing.T, ctx context.Context, pool *pgxpool.Pool, roomID, name string, members ...string) {
	t.Helper()
	fx.exec(t, ctx, pool, `INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,next_room_seq) VALUES ($1,$2,$3,$4,1)`, roomID, fx.tenantID, name, fx.actAlice)
	fx.exec(t, ctx, pool, `INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload) VALUES ($1,$2,$3,1,'room.created',$4,$3,'{"kind":"room.created"}'::jsonb)`, "evt_rc_"+roomID, fx.tenantID, roomID, fx.actAlice)
	fx.seq[roomID] = 1
	for i, actorID := range members {
		role := "member"
		if i == 0 {
			role = "owner"
		}
		fx.exec(t, ctx, pool, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES ($1,$2,$3,$4,$5)`, roomID, fx.tenantID, actorID, role, fx.actAlice)
	}
}

func (fx *withdrawnLeakFixture) ensureContext(t *testing.T, ctx context.Context, pool *pgxpool.Pool, contextKey, agentActorID, roomID, roomKind string) {
	t.Helper()
	var epochID string
	if err := pool.QueryRow(ctx, `SELECT membership_epoch_id FROM room_members WHERE room_id=$1 AND actor_id=$2`, roomID, agentActorID).Scan(&epochID); err != nil {
		t.Fatalf("lookup epoch for %s/%s: %v", roomID, agentActorID, err)
	}
	fx.exec(t, ctx, pool, `
INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind)
VALUES ($1,$2,$3,$3,'meta','active',$4,$5,$6)`,
		contextKey, fx.tenantID, agentActorID, roomID, epochID, roomKind)
}

func (fx *withdrawnLeakFixture) publishMessage(t *testing.T, ctx context.Context, pool *pgxpool.Pool, roomID, msgID, authorID, body string, createdAt time.Time, mentions []string) int64 {
	t.Helper()
	fx.seq[roomID]++
	seq := fx.seq[roomID]
	if mentions == nil {
		mentions = []string{}
	}
	fx.exec(t, ctx, pool, `UPDATE rooms SET next_room_seq=$2 WHERE id=$1`, roomID, seq)
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,created_at)
VALUES ($1,$2,$3,$4,$5,jsonb_build_array(jsonb_build_object('type','text','content',$5::text)),'conversation',$6)`,
		msgID, fx.tenantID, roomID, authorID, body, createdAt)
	fx.exec(t, ctx, pool, `
INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload,occurred_at)
VALUES ($1,$2,$3,$4,'message.created',$5,$6,jsonb_build_object('kind','message.created','message',jsonb_build_object('id',$6::text,'raw_message',$7::text)),$8)`,
		"evt_"+msgID, fx.tenantID, roomID, seq, authorID, msgID, body, createdAt)
	fx.exec(t, ctx, pool, `UPDATE messages SET room_seq=$2, mentioned_actor_ids=$3 WHERE id=$1`, msgID, seq, mentions)
	return seq
}

func (fx *withdrawnLeakFixture) queueInboxInput(t *testing.T, ctx context.Context, pool *pgxpool.Pool, contextKey, inputID, roomID, msgID string) {
	t.Helper()
	payload := `{"acceptedNotification":{"messages":[{"id":"` + msgID + `"}]}}`
	sum := sha256.Sum256([]byte(payload))
	fx.exec(t, ctx, pool, `
INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,selection_result)
VALUES ($1,$2,$3::jsonb,$4,'inbox',$5,$6,'handled','{"selected":"trusted_inbox_notification"}'::jsonb)`,
		contextKey, inputID, payload, sum[:], msgID, "room:"+roomID)
}

func (fx *withdrawnLeakFixture) withdrawQueuedMessage(t *testing.T, ctx context.Context, pool *pgxpool.Pool, q *store.Queries, roomID, msgID string) {
	t.Helper()
	rows, err := pool.Query(ctx, `SELECT context_key, input_id FROM agent_runtime_inputs WHERE source_kind='inbox' AND source_message_id=$1`, msgID)
	if err != nil {
		t.Fatalf("list queued inputs for %s: %v", msgID, err)
	}
	var pairs [][2]string
	for rows.Next() {
		var cKey, iID string
		if scanErr := rows.Scan(&cKey, &iID); scanErr != nil {
			rows.Close()
			t.Fatalf("scan queued input for %s: %v", msgID, scanErr)
		}
		pairs = append(pairs, [2]string{cKey, iID})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate queued inputs for %s: %v", msgID, err)
	}
	if len(pairs) == 0 {
		t.Fatalf("expected at least one queued inbox input for %s", msgID)
	}
	for _, pair := range pairs {
		changed, err := q.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
			ContextKey: pair[0],
			InputID:    pair[1],
		})
		if err != nil || changed != 1 {
			t.Fatalf("MarkQueuedInboxInputCanceled(%s,%s): changed=%d err=%v", pair[0], pair[1], changed, err)
		}
	}
	if err := q.RemoveWithdrawnMessageReferences(ctx, store.RemoveWithdrawnMessageReferencesParams{
		TenantID:  fx.tenantID,
		RoomID:    roomID,
		MessageID: msgID,
	}); err != nil {
		t.Fatalf("RemoveWithdrawnMessageReferences(%s): %v", msgID, err)
	}
}

func TestWithdrawnQueuedMessageExcludedAcrossStoreQueriesPostgres(t *testing.T) {
	t.Parallel()
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()
	q := store.New(pool)
	fx := newWithdrawnLeakFixture(t, ctx, pool)

	const (
		roomMain    = "room_w3253_main"
		roomSole    = "room_w3253_sole"
		roomPartial = "room_w3253_partial"
		msgNormal   = "msg_w3253_m1"
		msgSecret   = "msg_w3253_m2_secret"
		msgAfter    = "msg_w3253_m3_cursor"
		msgSole     = "msg_w3253_sole"
		msgPartial  = "msg_w3253_partial"
		bodyM1      = "baseline visible alpha_w3253_m1"
		secretToken = "zebra_quantum_secret_3253"
		soleToken   = "sole_room_secret_3253"
		partToken   = "partial_claim_visible_3253"
	)

	base := time.Now().UTC().Truncate(time.Second).Add(-10 * time.Minute)
	fx.createRoom(t, ctx, pool, roomMain, "Main Room", fx.actAlice, fx.actBob, fx.actAgA)
	fx.createRoom(t, ctx, pool, roomSole, "Sole Message Room", fx.actAlice, fx.actBob, fx.actAgA)
	fx.createRoom(t, ctx, pool, roomPartial, "Multi Agent Room", fx.actAlice, fx.actBob, fx.actAgA, fx.actAgB)

	fx.ensureContext(t, ctx, pool, fx.ctxA+"_main", fx.actAgA, roomMain, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_sole", fx.actAgA, roomSole, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_part", fx.actAgA, roomPartial, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxB+"_part", fx.actAgB, roomPartial, "collaboration")

	m1Seq := fx.publishMessage(t, ctx, pool, roomMain, msgNormal, fx.actAlice, bodyM1, base.Add(1*time.Minute), nil)
	fx.publishMessage(t, ctx, pool, roomMain, msgSecret, fx.actAlice, "@Bob "+secretToken, base.Add(2*time.Minute), []string{fx.actBob, fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_main", "in_secret", roomMain, msgSecret)

	// Seed a pre-withdrawal reaction and reaction room_event on msgSecret to verify
	// RemoveWithdrawnMessageReferences purges both.
	if _, err := q.PutMessageReaction(ctx, store.PutMessageReactionParams{
		MessageID: msgSecret, TenantID: fx.tenantID, RoomID: roomMain, ActorID: fx.actBob, ReactionID: "+1",
	}); err != nil {
		t.Fatalf("seed pre-withdrawal reaction: %v", err)
	}
	fx.seq[roomMain]++
	fx.exec(t, ctx, pool, `UPDATE rooms SET next_room_seq=$2 WHERE id=$1`, roomMain, fx.seq[roomMain])
	fx.exec(t, ctx, pool, `
INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload,occurred_at)
VALUES ('evt_react_w3253',$1,$2,$3,'message.reactions.changed',$4,$5,jsonb_build_object('kind','message.reactions.changed','message_id',$5::text),$6)`,
		fx.tenantID, roomMain, fx.seq[roomMain], fx.actBob, msgSecret, base.Add(2*time.Minute+10*time.Second))

	// Sole-message room: only one queued message that will be withdrawn.
	fx.publishMessage(t, ctx, pool, roomSole, msgSole, fx.actAlice, "@Bob "+soleToken, base.Add(3*time.Minute), []string{fx.actBob, fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_sole", "in_sole", roomSole, msgSole)

	// Multi-agent room: queued to both Alpha and Beta; only Beta is canceled -> must remain visible.
	fx.publishMessage(t, ctx, pool, roomPartial, msgPartial, fx.actAlice, "@Bob "+partToken, base.Add(4*time.Minute), []string{fx.actBob, fx.actAgA, fx.actAgB})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_part", "in_part_a", roomPartial, msgPartial)
	fx.queueInboxInput(t, ctx, pool, fx.ctxB+"_part", "in_part_b", roomPartial, msgPartial)

	// Sanity check BEFORE withdrawal: msgSecret is visible everywhere.
	preSearch, err := q.SearchTenantMessagesForAccount(ctx, store.SearchTenantMessagesForAccountParams{
		AccountID: fx.accBob, TenantID: fx.tenantID, RoomID: roomMain, Query: secretToken, PageLimit: 20,
	})
	if err != nil || len(preSearch) != 1 {
		t.Fatalf("pre-withdrawal room search len=%d err=%v, want 1", len(preSearch), err)
	}
	preAuth, err := q.GetHumanMessageReactionAuthority(ctx, store.GetHumanMessageReactionAuthorityParams{
		AccountID: fx.accBob, RoomID: roomMain, MessageID: msgSecret,
	})
	if err != nil || !preAuth.Supported {
		t.Fatalf("pre-withdrawal human reaction authority=%+v err=%v", preAuth, err)
	}

	// Withdraw msgSecret (full), msgSole (full), and partially cancel msgPartial (only Beta).
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomMain, msgSecret)
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomSole, msgSole)
	if changed, err := q.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: fx.ctxB + "_part", InputID: "in_part_b",
	}); err != nil || changed != 1 {
		t.Fatalf("partial cancel Beta: changed=%d err=%v", changed, err)
	}

	// 1. ListMessagesForRoomAccount(bob): 0 hits for withdrawn, M1 still visible.
	msgs, err := q.ListMessagesForRoomAccount(ctx, store.ListMessagesForRoomAccountParams{
		AccountID: fx.accBob, RoomID: roomMain, PageLimit: 50,
	})
	if err != nil || len(msgs) != 1 || msgs[0].ID != msgNormal {
		t.Fatalf("ListMessagesForRoomAccount = %+v err=%v, want only [%s]", msgs, err, msgNormal)
	}

	// 2. SearchTenantMessagesForAccount: single-room (uncursored + cursored) AND tenant-wide.
	for _, tc := range []struct {
		name   string
		roomID string
		query  string
		cursor string
		want   []string
	}{
		{"single_room_secret", roomMain, secretToken, "", nil},
		{"single_room_m1", roomMain, "alpha_w3253_m1", "", []string{msgNormal}},
		{"global_secret", "", secretToken, "", nil},
		{"global_sole_secret", "", soleToken, "", nil},
		{"global_m1", "", "alpha_w3253_m1", "", []string{msgNormal}},
		{"global_partial_visible", "", partToken, "", []string{msgPartial}},
		{"single_room_partial_visible", roomPartial, partToken, "", []string{msgPartial}},
	} {
		rows, err := q.SearchTenantMessagesForAccount(ctx, store.SearchTenantMessagesForAccountParams{
			AccountID: fx.accBob, TenantID: fx.tenantID, RoomID: tc.roomID, Query: tc.query, Cursor: tc.cursor, PageLimit: 20,
		})
		if err != nil {
			t.Fatalf("SearchTenantMessagesForAccount(%s): %v", tc.name, err)
		}
		if len(rows) != len(tc.want) {
			t.Fatalf("SearchTenantMessagesForAccount(%s): got %d rows %+v, want %v", tc.name, len(rows), rows, tc.want)
		}
		for i, id := range tc.want {
			if rows[i].ID != id {
				t.Fatalf("SearchTenantMessagesForAccount(%s)[%d] = %s, want %s", tc.name, i, rows[i].ID, id)
			}
		}
	}

	// Add a newer message M3 so we also exercise the cursored single-room search branch.
	fx.publishMessage(t, ctx, pool, roomMain, msgAfter, fx.actAlice, "cursor anchor "+secretToken, base.Add(5*time.Minute), nil)
	cursoredHits, err := q.SearchTenantMessagesForAccount(ctx, store.SearchTenantMessagesForAccountParams{
		AccountID: fx.accBob, TenantID: fx.tenantID, RoomID: roomMain, Query: secretToken, Cursor: msgAfter, PageLimit: 20,
	})
	if err != nil || len(cursoredHits) != 0 {
		t.Fatalf("cursored single-room search leaked withdrawn msg: rows=%+v err=%v", cursoredHits, err)
	}
	// Remove msgAfter so roomMain latest/unread checks below observe M1 as the latest visible message.
	fx.exec(t, ctx, pool, `DELETE FROM messages WHERE id=$1`, msgAfter)
	fx.exec(t, ctx, pool, `DELETE FROM room_events WHERE resource_id=$1`, msgAfter)

	// 3. ListRoomsForTenantAccount(bob):
	//    - roomMain: falls back to M1 preview, unread_message_count=1, unread_mention_count=0, next_room_seq=m1Seq.
	//    - roomSole: latest_message_present=false, raw_message="", unread_message_count=0, unread_mention_count=0.
	//    - roomPartial: partial cancel stays visible with unread_message_count=1, unread_mention_count=1.
	rooms, err := q.ListRoomsForTenantAccount(ctx, store.ListRoomsForTenantAccountParams{
		AccountID: fx.accBob, TenantID: fx.tenantID, PageLimit: 50,
	})
	if err != nil {
		t.Fatalf("ListRoomsForTenantAccount: %v", err)
	}
	roomByID := make(map[string]store.ListRoomsForTenantAccountRow, len(rooms))
	for _, r := range rooms {
		roomByID[r.ID] = r
	}
	mainRow := roomByID[roomMain]
	if !mainRow.LatestMessagePresent || mainRow.LatestMessageID != msgNormal || mainRow.LatestMessageRawMessage != bodyM1 ||
		mainRow.UnreadMessageCount != 1 || mainRow.UnreadMentionCount != 0 || mainRow.NextRoomSeq != m1Seq {
		t.Fatalf("roomMain mismatch: %+v (want latest=%s unread=1 mention=0 seq=%d)", mainRow, msgNormal, m1Seq)
	}
	soleRow := roomByID[roomSole]
	if soleRow.LatestMessagePresent || soleRow.LatestMessageID != "" || soleRow.LatestMessageRawMessage != "" ||
		soleRow.UnreadMessageCount != 0 || soleRow.UnreadMentionCount != 0 {
		t.Fatalf("roomSole leaked withdrawn message: %+v", soleRow)
	}
	partRow := roomByID[roomPartial]
	if !partRow.LatestMessagePresent || partRow.LatestMessageID != msgPartial || partRow.UnreadMessageCount != 1 || partRow.UnreadMentionCount != 1 {
		t.Fatalf("roomPartial should remain visible on partial cancel: %+v", partRow)
	}

	// 4. Reactions: BOTH Human & Agent reaction authority reject withdrawn msg,
	//    pre-withdrawal reactions were deleted, and reaction events became message.hidden.
	if _, err := q.GetHumanMessageReactionAuthority(ctx, store.GetHumanMessageReactionAuthorityParams{
		AccountID: fx.accBob, RoomID: roomMain, MessageID: msgSecret,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetHumanMessageReactionAuthority(withdrawn) err=%v, want pgx.ErrNoRows", err)
	}
	if _, err := q.GetAgentMessageReactionAuthority(ctx, store.GetAgentMessageReactionAuthorityParams{
		AgentActorID: fx.actAgA, TenantID: fx.tenantID, MessageID: msgSecret,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetAgentMessageReactionAuthority(withdrawn) err=%v, want pgx.ErrNoRows", err)
	}
	// Normal M1 and partially canceled msgPartial still accept reactions.
	if okAuth, err := q.GetHumanMessageReactionAuthority(ctx, store.GetHumanMessageReactionAuthorityParams{
		AccountID: fx.accBob, RoomID: roomMain, MessageID: msgNormal,
	}); err != nil || !okAuth.Supported {
		t.Fatalf("GetHumanMessageReactionAuthority(M1)=%+v err=%v", okAuth, err)
	}
	if okAgentAuth, err := q.GetAgentMessageReactionAuthority(ctx, store.GetAgentMessageReactionAuthorityParams{
		AgentActorID: fx.actAgA, TenantID: fx.tenantID, MessageID: msgPartial,
	}); err != nil || !okAgentAuth.Supported {
		t.Fatalf("GetAgentMessageReactionAuthority(partial)=%+v err=%v", okAgentAuth, err)
	}
	if rxCount, err := q.CountMessageReactions(ctx, msgSecret); err != nil || rxCount != 0 {
		t.Fatalf("CountMessageReactions(withdrawn)=%d err=%v, want 0", rxCount, err)
	}
	evts, err := q.ListRoomEventsForAccount(ctx, store.ListRoomEventsForAccountParams{
		RoomID: roomMain, AccountID: pgtype.Text{String: fx.accBob, Valid: true}, RoomSeq: 0, RoomSeq_2: 100, Limit: 50,
	})
	if err != nil {
		t.Fatalf("ListRoomEventsForAccount: %v", err)
	}
	for _, e := range evts {
		if strings.Contains(string(e.Payload), secretToken) || e.ResourceID == msgSecret {
			t.Fatalf("ListRoomEventsForAccount leaked withdrawn msg/reaction: %+v payload=%s", e, e.Payload)
		}
	}

	// 5. GetMessageInRoom: withdrawn message returns pgx.ErrNoRows (blocking thread creation);
	//    M1 and partial cancel remain readable; queued control authority remains intact for idempotent retry.
	if _, err := q.GetMessageInRoom(ctx, store.GetMessageInRoomParams{ID: msgSecret, RoomID: roomMain}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetMessageInRoom(withdrawn) err=%v, want pgx.ErrNoRows", err)
	}
	if gotM1, err := q.GetMessageInRoom(ctx, store.GetMessageInRoomParams{ID: msgNormal, RoomID: roomMain}); err != nil || gotM1.ID != msgNormal {
		t.Fatalf("GetMessageInRoom(M1)=%+v err=%v", gotM1, err)
	}
	if gotPart, err := q.GetMessageInRoom(ctx, store.GetMessageInRoomParams{ID: msgPartial, RoomID: roomPartial}); err != nil || gotPart.ID != msgPartial {
		t.Fatalf("GetMessageInRoom(partial)=%+v err=%v", gotPart, err)
	}
	if ctrl, err := q.GetRoomQueuedMessageControlAuthority(ctx, store.GetRoomQueuedMessageControlAuthorityParams{
		AccountID: fx.accAlice, RoomID: roomMain, MessageID: msgSecret,
	}); err != nil || !ctrl.Allowed {
		t.Fatalf("GetRoomQueuedMessageControlAuthority must stay intact for idempotent withdrawal: %+v err=%v", ctrl, err)
	}

	// 6. Sole-message room predicates: HasRoomConversationMessages, HumanWroteInRoom,
	//    GetLatestActiveHumanMessageAuthorID, GetActorLastRoomMessageAt.
	if hasConv, err := q.HasRoomConversationMessages(ctx, store.HasRoomConversationMessagesParams{
		TenantID: fx.tenantID, RoomID: roomSole,
	}); err != nil || hasConv {
		t.Fatalf("HasRoomConversationMessages(roomSole)=%v err=%v, want false", hasConv, err)
	}
	if wrote, err := q.HumanWroteInRoom(ctx, store.HumanWroteInRoomParams{
		RoomID: roomSole, HumanActorID: fx.actAlice,
	}); err != nil || wrote {
		t.Fatalf("HumanWroteInRoom(roomSole)=%v err=%v, want false", wrote, err)
	}
	if _, err := q.GetLatestActiveHumanMessageAuthorID(ctx, store.GetLatestActiveHumanMessageAuthorIDParams{
		RoomID: roomSole, TenantID: fx.tenantID, Before: pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetLatestActiveHumanMessageAuthorID(roomSole) err=%v, want pgx.ErrNoRows", err)
	}
	if _, err := q.GetActorLastRoomMessageAt(ctx, store.GetActorLastRoomMessageAtParams{
		RoomID: roomSole, ActorID: fx.actAlice,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetActorLastRoomMessageAt(roomSole) err=%v, want pgx.ErrNoRows", err)
	}
}

func TestWithdrawnQueuedMessageExcludedAcrossSecondarySurfacesPostgres(t *testing.T) {
	t.Parallel()
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()
	q := store.New(pool)
	fx := newWithdrawnLeakFixture(t, ctx, pool)

	base := time.Now().UTC().Truncate(time.Second).Add(-5 * time.Minute)
	const (
		roomParent    = "room_w3253_parent"
		roomThread    = "room_w3253_thread"
		roomThread2   = "room_w3253_thread_ghost"
		roomDirect    = "room_w3253_direct"
		roomSideChat  = "room_w3253_sidechat"
		msgRoot       = "msg_w3253_root"
		msgRoot2      = "msg_w3253_root2"
		msgThrKeep    = "msg_w3253_thr_keep"
		msgThrDrop    = "msg_w3253_thr_drop"
		msgThrGhost   = "msg_w3253_thr_ghost"
		msgDirectM1   = "msg_w3253_dm_m1"
		msgDirectDrop = "msg_w3253_dm_drop"
		msgSCKeep     = "msg_w3253_sc_keep"
		msgSCDrop     = "msg_w3253_sc_drop"
		secretSC      = "sidechat_secret_3253"
		secretDM      = "direct_branch_secret_3253"
		secretThr     = "thread_reply_secret_3253"
	)

	// Group room + two threads.
	fx.createRoom(t, ctx, pool, roomParent, "Parent Room", fx.actAlice, fx.actBob, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_parent", fx.actAgA, roomParent, "collaboration")
	fx.publishMessage(t, ctx, pool, roomParent, msgRoot, fx.actAlice, "Root 1 visible", base.Add(10*time.Second), nil)
	fx.publishMessage(t, ctx, pool, roomParent, msgRoot2, fx.actAlice, "Root 2 visible", base.Add(15*time.Second), nil)

	// Thread 1 (has R1 by Alice and withdrawn R2 by Bob).
	fx.exec(t, ctx, pool, `INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,parent_room_id,root_message_id,next_room_seq) VALUES ($1,$2,'Thread 1',$3,$4,$5,1)`,
		roomThread, fx.tenantID, fx.actAlice, roomParent, msgRoot)
	fx.seq[roomThread] = 1
	fx.publishMessage(t, ctx, pool, roomThread, msgThrKeep, fx.actAlice, "Thread reply keep", base.Add(20*time.Second), nil)
	fx.publishMessage(t, ctx, pool, roomThread, msgThrDrop, fx.actBob, secretThr, base.Add(30*time.Second), []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_parent", "in_thr_drop", roomThread, msgThrDrop)
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomThread, msgThrDrop)

	// Thread 2 (only message mentions Bob and is withdrawn -> Bob must NOT see Thread 2 in room list).
	fx.exec(t, ctx, pool, `INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,parent_room_id,root_message_id,next_room_seq) VALUES ($1,$2,'Ghost Thread',$3,$4,$5,1)`,
		roomThread2, fx.tenantID, fx.actAlice, roomParent, msgRoot2)
	fx.seq[roomThread2] = 1
	fx.publishMessage(t, ctx, pool, roomThread2, msgThrGhost, fx.actAlice, "@Bob ghost mention", base.Add(35*time.Second), []string{fx.actBob, fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_parent", "in_thr_ghost", roomThread2, msgThrGhost)
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomThread2, msgThrGhost)

	// Thread reply stats / authors / summaries exclude withdrawn replies.
	stats, err := q.GetThreadReplyStats(ctx, roomThread)
	if err != nil || stats.ReplyCount != 1 {
		t.Fatalf("GetThreadReplyStats = %+v err=%v, want reply_count=1", stats, err)
	}
	authors, err := q.ListLatestThreadReplyAuthors(ctx, roomThread)
	if err != nil || len(authors) != 1 || authors[0].ID != fx.actAlice {
		t.Fatalf("ListLatestThreadReplyAuthors = %+v err=%v, want only Alice", authors, err)
	}
	batchAuthors, err := q.ListLatestThreadReplyAuthorsBatch(ctx, []string{roomThread})
	if err != nil || len(batchAuthors) != 1 || batchAuthors[0].Actor.ID != fx.actAlice {
		t.Fatalf("ListLatestThreadReplyAuthorsBatch = %+v err=%v, want only Alice", batchAuthors, err)
	}
	summaries, err := q.ListMessageThreadSummaries(ctx, store.ListMessageThreadSummariesParams{
		ParentRoomID: roomParent, MessageIds: []string{msgRoot, msgRoot2},
	})
	if err != nil || len(summaries) != 2 {
		t.Fatalf("ListMessageThreadSummaries = %+v err=%v", summaries, err)
	}
	for _, s := range summaries {
		if s.RootMessageID == msgRoot && s.ReplyCount != 1 {
			t.Fatalf("thread1 summary reply_count=%d, want 1", s.ReplyCount)
		}
		if s.RootMessageID == msgRoot2 && s.ReplyCount != 0 {
			t.Fatalf("ghost thread summary reply_count=%d, want 0", s.ReplyCount)
		}
	}
	bobRooms, err := q.ListRoomsForTenantAccount(ctx, store.ListRoomsForTenantAccountParams{
		AccountID: fx.accBob, TenantID: fx.tenantID, PageLimit: 50,
	})
	if err != nil {
		t.Fatalf("ListRoomsForTenantAccount(bob): %v", err)
	}
	for _, r := range bobRooms {
		if r.ID == roomThread2 {
			t.Fatalf("ghost thread %s leaked into Bob room list after withdrawn mention", roomThread2)
		}
	}

	// Direct room + standard Side Chat / Chat Branch.
	fx.createRoom(t, ctx, pool, roomDirect, "Direct DM", fx.actAlice, fx.actAgA)
	fx.exec(t, ctx, pool, `UPDATE rooms SET direct_human_actor_id=$2, direct_agent_actor_id=$3 WHERE id=$1`, roomDirect, fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_dm", fx.actAgA, roomDirect, "direct")
	fx.publishMessage(t, ctx, pool, roomDirect, msgDirectM1, fx.actAlice, "Visible DM anchor text", base.Add(40*time.Second), nil)
	fx.publishMessage(t, ctx, pool, roomDirect, msgDirectDrop, fx.actAlice, secretDM, base.Add(50*time.Second), []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_dm", "in_dm_drop", roomDirect, msgDirectDrop)
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomDirect, msgDirectDrop)

	fx.createRoom(t, ctx, pool, roomSideChat, "Branch Chat", fx.actAlice, fx.actAgA)
	fx.exec(t, ctx, pool, `
UPDATE rooms
SET side_chat_of_room_id=$2, side_chat_kind='standard', owner_human_actor_id=$3,
    forked_from_message_id=$4, memory_excluded=true, mute_notifications=false
WHERE id=$1`, roomSideChat, roomDirect, fx.actAlice, msgDirectM1)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_sc", fx.actAgA, roomSideChat, "direct")
	fx.publishMessage(t, ctx, pool, roomSideChat, msgSCKeep, fx.actAgA, "Side chat keep reply", base.Add(60*time.Second), nil)
	fx.publishMessage(t, ctx, pool, roomSideChat, msgSCDrop, fx.actAgA, secretSC, base.Add(70*time.Second), nil)
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_sc", "in_sc_drop", roomSideChat, msgSCDrop)
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomSideChat, msgSCDrop)

	// Side chat previews, unread counts, and recaps exclude msgSCDrop.
	scDirect, err := q.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
		AccountID: fx.accAlice, ParentRoomID: roomDirect, SideChatKind: "", IncludeArchived: true, EphemeralFilter: "include",
	})
	if err != nil || len(scDirect) != 1 || scDirect[0].LatestMessageID != msgSCKeep || scDirect[0].UnreadMessageCount != 1 {
		t.Fatalf("ListSideChatsForDirectRoom = %+v err=%v", scDirect, err)
	}
	scTenant, err := q.ListSideChatsForTenantAccount(ctx, store.ListSideChatsForTenantAccountParams{
		AccountID: fx.accAlice, TenantID: fx.tenantID, IncludeArchived: true, EphemeralFilter: "include",
	})
	if err != nil || len(scTenant) != 1 || scTenant[0].LatestMessageID != msgSCKeep || scTenant[0].UnreadMessageCount != 1 {
		t.Fatalf("ListSideChatsForTenantAccount = %+v err=%v", scTenant, err)
	}
	scSummary, err := q.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		AccountID: fx.accAlice, ParentRoomID: roomDirect, SideChatID: roomSideChat,
	})
	if err != nil || scSummary.LatestMessageID != msgSCKeep || scSummary.UnreadMessageCount != 1 {
		t.Fatalf("GetSideChatSummaryForAccount = %+v err=%v", scSummary, err)
	}
	scRecap, err := q.ListRecentSideChatMessagesForRecap(ctx, store.ListRecentSideChatMessagesForRecapParams{
		SideChatID: roomSideChat, MessageLimit: 20,
	})
	if err != nil || len(scRecap) != 1 || scRecap[0].ID != msgSCKeep {
		t.Fatalf("ListRecentSideChatMessagesForRecap = %+v err=%v", scRecap, err)
	}

	// ReadChatBranch excludes withdrawn messages in both main and branch routes.
	branchRows, err := q.ReadChatBranch(ctx, store.ReadChatBranchParams{
		BranchID: roomSideChat, AccountID: fx.accAlice, ParentID: roomDirect, TenantID: fx.tenantID,
	})
	if err != nil || len(branchRows) == 0 {
		t.Fatalf("ReadChatBranch = %+v err=%v", branchRows, err)
	}
	for _, row := range branchRows {
		if row.ID == msgDirectDrop || row.ID == msgSCDrop || strings.Contains(string(row.Segments), secretDM) || strings.Contains(string(row.Segments), secretSC) {
			t.Fatalf("ReadChatBranch leaked withdrawn message: %+v", row)
		}
	}

	// Voice Live search, today messages, handover messages, and room documents.
	for _, roomScope := range []string{roomDirect, ""} {
		vlRows, err := q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
			AccountID: fx.accAlice, TenantID: fx.tenantID, RoomID: roomScope, Query: secretDM, PageLimit: 20,
		})
		if err != nil || len(vlRows) != 0 {
			t.Fatalf("SearchVoiceLiveMessagesForAccount(room=%q) leaked withdrawn msg: %+v err=%v", roomScope, vlRows, err)
		}
	}
	todayRows, err := q.ListVoiceLiveTodayMessages(ctx, store.ListVoiceLiveTodayMessagesParams{
		TenantID: fx.tenantID, HumanActorID: fx.actAlice, Since: pgtype.Timestamptz{Time: base.Add(-time.Minute), Valid: true},
	})
	if err != nil {
		t.Fatalf("ListVoiceLiveTodayMessages: %v", err)
	}
	for _, row := range todayRows {
		if strings.Contains(row.Body, secretDM) || strings.Contains(row.Body, secretSC) || strings.Contains(row.Body, secretThr) {
			t.Fatalf("ListVoiceLiveTodayMessages leaked withdrawn body: %+v", row)
		}
	}
	handoverRows, err := q.ListVoiceLiveHandoverMessages(ctx, roomDirect)
	if err != nil || len(handoverRows) != 1 || handoverRows[0].ID != msgDirectM1 {
		t.Fatalf("ListVoiceLiveHandoverMessages = %+v err=%v, want only %s", handoverRows, err, msgDirectM1)
	}

	// Helpers, Mobile Push, Pinned Widgets, Personal Profile Sync, Personal Pulse, Quiet Wake, Agent Reply Source.
	helperRows, err := q.ListAuthorizedRoomMessagesByIDs(ctx, store.ListAuthorizedRoomMessagesByIDsParams{
		AccountID: fx.accAlice, TenantID: fx.tenantID, RoomID: roomDirect, MessageIds: []string{msgDirectM1, msgDirectDrop},
	})
	if err != nil || len(helperRows) != 1 || helperRows[0].ID != msgDirectM1 {
		t.Fatalf("ListAuthorizedRoomMessagesByIDs = %+v err=%v, want only %s", helperRows, err, msgDirectM1)
	}
	if _, err := q.GetMobilePushMessage(ctx, "evt_"+msgDirectDrop); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetMobilePushMessage(withdrawn) err=%v, want pgx.ErrNoRows", err)
	}
	if _, err := q.HasPinnedWidgetSourceAccess(ctx, store.HasPinnedWidgetSourceAccessParams{
		OwnerActorID: fx.actAlice, TenantID: fx.tenantID, SourceRoomID: roomDirect, SourceMessageID: msgDirectDrop,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("HasPinnedWidgetSourceAccess(withdrawn) err=%v, want pgx.ErrNoRows", err)
	}
	excerpts, err := q.ListBriefingExcerpts(ctx, store.ListBriefingExcerptsParams{
		TenantID: fx.tenantID, RoomIds: []string{roomDirect}, SourceMessageID: "none",
		Since: pgtype.Timestamptz{Time: base.Add(-time.Minute), Valid: true},
	})
	if err != nil || len(excerpts) != 1 || excerpts[0].MessageID != msgDirectM1 {
		t.Fatalf("ListBriefingExcerpts = %+v err=%v, want only %s", excerpts, err, msgDirectM1)
	}
	styleCount, err := q.CountHumanStyleMessages(ctx, store.CountHumanStyleMessagesParams{
		TenantID: fx.tenantID, OwnerActorID: fx.actAlice, MinMessageBytes: 1, MaxMessageBytes: 1000,
		SinceAt: pgtype.Timestamptz{Time: base.Add(-time.Minute), Valid: true},
	})
	if err != nil {
		t.Fatalf("CountHumanStyleMessages: %v", err)
	}
	styleRows, err := q.ListHumanStyleMessages(ctx, store.ListHumanStyleMessagesParams{
		TenantID: fx.tenantID, OwnerActorID: fx.actAlice, MinMessageBytes: 1,
		SinceAt: pgtype.Timestamptz{Time: base.Add(-time.Minute), Valid: true},
		UntilAt: pgtype.Timestamptz{Time: time.Now().UTC().Add(time.Minute), Valid: true}, SampleLimit: 50,
	})
	if err != nil || int32(len(styleRows)) != styleCount.MsgCount {
		t.Fatalf("ListHumanStyleMessages len=%d count=%d err=%v", len(styleRows), styleCount.MsgCount, err)
	}
	for _, row := range styleRows {
		if row.ID == msgDirectDrop || row.ID == msgThrGhost || strings.Contains(row.Body, secretDM) {
			t.Fatalf("ListHumanStyleMessages leaked withdrawn message: %+v", row)
		}
	}
	pulseHuman, err := q.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{
		TenantID: fx.tenantID, OwnerActorID: fx.actAlice,
		StartAt: pgtype.Timestamptz{Time: base.Add(-time.Minute), Valid: true},
		EndAt:   pgtype.Timestamptz{Time: time.Now().UTC().Add(time.Minute), Valid: true}, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentHumanConversationMessagesForPulse: %v", err)
	}
	for _, row := range pulseHuman {
		if row.ID == msgDirectDrop || row.ID == msgThrGhost {
			t.Fatalf("ListRecentHumanConversationMessagesForPulse leaked withdrawn: %+v", row)
		}
	}
	pulseBi, err := q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{
		TenantID: fx.tenantID, OwnerActorID: fx.actAlice,
		StartAt: pgtype.Timestamptz{Time: base.Add(-time.Minute), Valid: true},
		EndAt:   pgtype.Timestamptz{Time: time.Now().UTC().Add(time.Minute), Valid: true}, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentBidirectionalConversationsForPulse: %v", err)
	}
	for _, row := range pulseBi {
		if row.ID == msgDirectDrop || row.ID == msgThrDrop || row.ID == msgThrGhost {
			t.Fatalf("ListRecentBidirectionalConversationsForPulse leaked withdrawn: %+v", row)
		}
	}
	if qwCount, err := q.CountRoomConversationMessages(ctx, roomDirect); err != nil || qwCount != 1 {
		t.Fatalf("CountRoomConversationMessages(roomDirect)=%d err=%v, want 1", qwCount, err)
	}
	qwRows, err := q.ListRoomConversationWindow(ctx, store.ListRoomConversationWindowParams{
		RoomID: roomDirect, Skip: 0, Take: 20,
	})
	if err != nil || len(qwRows) != 1 || qwRows[0].ID != msgDirectM1 {
		t.Fatalf("ListRoomConversationWindow(roomDirect) = %+v err=%v, want only %s", qwRows, err, msgDirectM1)
	}
	if ok, err := q.IsAgentReplySourceMessage(ctx, store.IsAgentReplySourceMessageParams{
		TenantID: fx.tenantID, RoomID: roomDirect, MessageID: msgDirectDrop, AgentActorID: fx.actAgA,
	}); err != nil || ok {
		t.Fatalf("IsAgentReplySourceMessage(withdrawn)=%v err=%v, want false", ok, err)
	}
	if ok, err := q.IsAgentReplySourceMessage(ctx, store.IsAgentReplySourceMessageParams{
		TenantID: fx.tenantID, RoomID: roomDirect, MessageID: msgDirectM1, AgentActorID: fx.actAgA,
	}); err != nil || !ok {
		t.Fatalf("IsAgentReplySourceMessage(M1)=%v err=%v, want true", ok, err)
	}
}

func TestWithdrawnQueuedMessageExplainUsesIndexesPostgres(t *testing.T) {
	t.Parallel()
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()
	q := store.New(pool)
	fx := newWithdrawnLeakFixture(t, ctx, pool)

	const (
		roomID      = "room_w3253_plan"
		secretToken = "PlanProbeNeedle3253"
	)
	base := time.Now().UTC().Truncate(time.Second).Add(-2 * time.Hour)
	fx.createRoom(t, ctx, pool, roomID, "Plan Room", fx.actAlice, fx.actBob, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_plan", fx.actAgA, roomID, "collaboration")

	// Bulk-seed 6,000 ordinary messages and flush GIN pending list with VACUUM ANALYZE
	// so PG17 uses messages_conversation_body_trgm_idx on tenant-wide search.
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,created_at)
SELECT 'msg_w3253_bulk_' || g, $1, $2, $3,
       'ordinary room chatter padding payload number ' || g || ' ' || repeat('filler ', 12),
       '[{"type":"text","content":"ordinary"}]'::jsonb,
       'conversation',
       $4::timestamptz + (g * interval '1 second')
FROM generate_series(1, 6000) AS g`, fx.tenantID, roomID, fx.actAlice, base)

	const withdrawnID = "msg_w3253_plan_withdrawn"
	fx.publishMessage(t, ctx, pool, roomID, withdrawnID, fx.actAlice, secretToken+" withdrawn target", base.Add(6100*time.Second), nil)
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_plan", "in_plan_withdrawn", roomID, withdrawnID)
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomID, withdrawnID)
	fx.exec(t, ctx, pool, `VACUUM ANALYZE messages, room_events, agent_runtime_inputs`)

	// Verify both single-room and tenant-wide search stay index-driven (zero Seq Scan on messages)
	// and return 0 rows for the withdrawn secret.
	for _, tc := range []struct {
		name   string
		params store.SearchTenantMessagesForAccountParams
	}{
		{
			name: "single_room_withdrawn",
			params: store.SearchTenantMessagesForAccountParams{
				AccountID: fx.accBob, TenantID: fx.tenantID, RoomID: roomID, Query: secretToken, PageLimit: 20,
			},
		},
		{
			name: "global_withdrawn",
			params: store.SearchTenantMessagesForAccountParams{
				AccountID: fx.accBob, TenantID: fx.tenantID, RoomID: "", Query: secretToken, PageLimit: 20,
			},
		},
	} {
		stats, err := runPreparedSearchExplain(
			ctx, pool, "auto", "stmt_w3253_"+tc.name,
			store.SearchTenantMessagesForAccountSQLForTest, 0,
			store.SearchTenantMessagesForAccountArgsForTest(tc.params)...,
		)
		if err != nil {
			t.Fatalf("explain %s: %v", tc.name, err)
		}
		if stats.Envelope.Plan.ActualRows != 0 {
			t.Fatalf("explain %s returned %.0f rows, want 0", tc.name, stats.Envelope.Plan.ActualRows)
		}
		var summary searchPlanSummary
		inspectExecutedPlan(stats.Envelope.Plan, &summary)
		if summary.MessageSeqScan > 0 {
			t.Fatalf("explain %s performed Seq Scan on messages: %s", tc.name, formatMessageScans(summary.MessageScans))
		}
		if tc.name == "single_room_withdrawn" && len(summary.RoomIdxScans) != 1 {
			t.Fatalf("explain %s expected 1 messages_room_created_idx scan, got %s", tc.name, formatMessageScans(summary.MessageScans))
		}
		if tc.name == "global_withdrawn" && len(summary.TrgmScans) != 1 {
			t.Fatalf("explain %s expected 1 messages_conversation_body_trgm_idx scan, got %s", tc.name, formatMessageScans(summary.MessageScans))
		}
		t.Logf("EXPLAIN %s: exec=%.3fms shared_hit=%d scans=[%s]",
			tc.name, stats.Envelope.ExecutionTime, stats.Envelope.Plan.SharedHit, formatMessageScans(summary.MessageScans))
	}
}
