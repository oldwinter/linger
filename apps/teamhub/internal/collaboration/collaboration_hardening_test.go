package collaboration

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeRow struct {
	values []any
	err    error
}

func (r fakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dest) != len(r.values) {
		return fmt.Errorf("fakeRow: got %d scan destinations for %d values", len(dest), len(r.values))
	}
	for i, value := range r.values {
		if value != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(value))
		}
	}
	return nil
}

type fakeRows struct {
	pgx.Rows
	values [][]any
	index  int
}

func (r *fakeRows) Close()     {}
func (r *fakeRows) Err() error { return nil }
func (r *fakeRows) Next() bool { return r.index < len(r.values) }
func (r *fakeRows) Scan(dest ...any) error {
	row := r.values[r.index]
	if len(dest) != len(row) {
		return fmt.Errorf("fakeRows: got %d scan destinations for %d values", len(dest), len(row))
	}
	for i, value := range row {
		if value != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(value))
		}
	}
	r.index++
	return nil
}

type hardeningFakeTx struct {
	pgx.Tx
	mu              sync.Mutex
	events          []string
	roomTenantID    string
	authorityErr    error
	authorityTenant string
	authorityRole   string
	authorityActor  string
	actors          map[string]store.Actor
	anotherMeByUser map[string]string
	boundDocs       []string
	childThreads    []string
	btwSideChats    []store.ListActiveBtwSideChatIDsByParentRoomAndMemberRow
	deletionMembers []store.ListRoomMembersForDeletionRow
	pendingDecision map[string]bool
	registrationErr error
	mentionMembers  map[string]bool
	historyPages    [][][]any
	historyCalls    int
	storedHistMsgs  []string
}

func (tx *hardeningFakeTx) record(event string) {
	tx.mu.Lock()
	defer tx.mu.Unlock()
	tx.events = append(tx.events, event)
}

func (tx *hardeningFakeTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock "):
		tx.record("advisory:" + args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	case strings.Contains(sql, "-- name: LockMetaContextsForRoomMemberships "):
		agents := args[0].([]string)
		tx.record("lock_contexts:" + strings.Join(agents, ","))
		return pgconn.NewCommandTag("SELECT 0"), nil
	case strings.Contains(sql, "-- name: LockTenantDeliveryRooms "):
		rooms := args[1].([]string)
		tx.record("lock_rooms:" + strings.Join(rooms, ","))
		return pgconn.NewCommandTag("SELECT 0"), nil
	case strings.Contains(sql, "lock_document_event_scopes"):
		docs := args[0].([]string)
		tx.record("lock_docs:" + strings.Join(docs, ","))
		return pgconn.NewCommandTag("SELECT 1"), nil
	case strings.Contains(sql, "-- name: CreateRoomHistoryShareMessages "):
		presentations := args[3].([]string)
		tx.mu.Lock()
		tx.storedHistMsgs = append(tx.storedHistMsgs, presentations...)
		tx.mu.Unlock()
		return pgconn.NewCommandTag(fmt.Sprintf("INSERT 0 %d", len(presentations))), nil
	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
	}
}

func (tx *hardeningFakeTx) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "-- name: GetRoomTenantID "):
		return fakeRow{values: []any{tx.roomTenantID}}
	case strings.Contains(sql, "-- name: IsDirectRoom "):
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: IsSideChatRoom "):
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: IsChannelRoom "):
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: IsThreadRoom "):
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: GetThreadRoomByRoomID "):
		return fakeRow{err: pgx.ErrNoRows}
	case strings.Contains(sql, "-- name: HasWorkRoomLink "):
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: HasAnyWorkRoomLinkForRooms "):
		if args[0].(string) != tx.roomTenantID {
			return fakeRow{err: fmt.Errorf("HasAnyWorkRoomLinkForRooms tenant=%q want %q", args[0].(string), tx.roomTenantID)}
		}
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: GetRoomForAccount "):
		row := make([]any, 36)
		row[0] = "room_1"
		row[1] = tx.roomTenantID
		row[2] = "Room"
		row[4] = "actor_owner"
		row[5] = int64(1)
		row[25] = false
		row[27] = false
		row[29] = "standard"
		row[31] = false
		row[32] = false
		return fakeRow{values: row}
	case strings.Contains(sql, "-- name: GetRoomOwnerAuthority "):
		if tx.authorityErr != nil {
			return fakeRow{err: tx.authorityErr}
		}
		tenant := tx.authorityTenant
		if tenant == "" {
			tenant = tx.roomTenantID
		}
		role := tx.authorityRole
		if role == "" {
			role = "owner"
		}
		caller := tx.authorityActor
		if caller == "" {
			caller = "actor_owner"
		}
		return fakeRow{values: []any{tenant, caller, role}}
	case strings.Contains(sql, "-- name: GetActor "):
		actorID := args[0].(string)
		actor, ok := tx.actors[actorID]
		if !ok {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{values: []any{
			actor.ID, actor.TenantID, actor.Kind, actor.DisplayName,
			actor.AccountID, actor.Handle, actor.CreatedAt,
		}}
	case strings.Contains(sql, "-- name: GetAnotherMeRegistration "):
		humanID := args[1].(string)
		agentID, ok := tx.anotherMeByUser[humanID]
		if !ok {
			return fakeRow{err: pgx.ErrNoRows}
		}
		row := make([]any, 22)
		row[0] = agentID
		row[1] = tx.roomTenantID
		row[3] = "active"
		return fakeRow{values: row}
	case strings.Contains(sql, "-- name: GetRoomMemberForUpdate "):
		roomID := args[0].(string)
		actorID := args[1].(string)
		tx.record("lock_member:" + roomID + ":" + actorID)
		if tx.deletionMembers != nil {
			kind := "human"
			for _, m := range tx.deletionMembers {
				if m.ActorID == actorID {
					kind = m.ActorKind
				}
			}
			return fakeRow{values: []any{
				roomID, tx.roomTenantID, actorID, "member", "actor_owner",
				pgtype.Timestamptz{}, pgtype.Timestamptz{}, "epoch_" + actorID,
				kind, actorID, "human", "Owner",
			}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	case strings.Contains(sql, "-- name: HasPendingTypedCardDecisionForMember "):
		actorID := args[1].(string)
		return fakeRow{values: []any{tx.pendingDecision[actorID]}}
	case strings.Contains(sql, "-- name: HasAnyPendingTypedCardDecisionForRoomMembers "):
		if args[2].(string) != tx.roomTenantID {
			return fakeRow{err: fmt.Errorf("HasAnyPendingTypedCardDecisionForRoomMembers tenant=%q want %q", args[2].(string), tx.roomTenantID)}
		}
		actorIDs := args[1].([]string)
		for _, actorID := range actorIDs {
			if tx.pendingDecision[actorID] {
				return fakeRow{values: []any{true}}
			}
		}
		return fakeRow{values: []any{false}}
	case strings.Contains(sql, "-- name: IsRoomMember "):
		actorID := args[1].(string)
		return fakeRow{values: []any{tx.mentionMembers[actorID]}}
	case strings.Contains(sql, "-- name: GetRoomMemberForNoKeyUpdate "):
		actorID := args[1].(string)
		if !tx.mentionMembers[actorID] {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{values: []any{
			args[0].(string), tx.roomTenantID, actorID, "member", "actor_owner",
			pgtype.Timestamptz{}, pgtype.Timestamptz{}, "epoch_" + actorID,
			"agent", actorID, "human", "Owner",
		}}
	case strings.Contains(sql, "-- name: GetActiveAgentRegistrationForAdmission "):
		if tx.registrationErr != nil {
			return fakeRow{err: tx.registrationErr}
		}
		return fakeRow{err: pgx.ErrNoRows}
	case strings.Contains(sql, "-- name: GetHumanActorAvatarImage "):
		return fakeRow{err: pgx.ErrNoRows}
	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

func (tx *hardeningFakeTx) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	switch {
	case strings.Contains(sql, "-- name: ListRoomIDsInCanonicalLockOrder "):
		ids := slices.Clone(args[0].([]string))
		slices.Sort(ids)
		rows := make([][]any, 0, len(ids))
		for _, id := range ids {
			rows = append(rows, []any{id})
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListRoomBoundDocumentIDsForLock "):
		rows := make([][]any, 0, len(tx.boundDocs))
		for _, id := range tx.boundDocs {
			rows = append(rows, []any{id})
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "FOR KEY SHARE OF document"):
		tx.events = append(tx.events, "lock_doc_rows:"+strings.Join(tx.boundDocs, ","))
		rows := make([][]any, 0, len(tx.boundDocs))
		for _, id := range tx.boundDocs {
			rows = append(rows, []any{id})
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListRoomMembersForDeletion "):
		rows := make([][]any, 0, len(tx.deletionMembers))
		for _, m := range tx.deletionMembers {
			rows = append(rows, []any{m.ActorID, m.ActorKind})
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListRoomMembersForDeletionByRooms "):
		if args[0].(string) != tx.roomTenantID {
			return nil, fmt.Errorf("ListRoomMembersForDeletionByRooms tenant=%q want %q", args[0].(string), tx.roomTenantID)
		}
		roomIDs := args[1].([]string)
		rows := make([][]any, 0, len(tx.deletionMembers)*len(roomIDs))
		for _, roomID := range roomIDs {
			for _, m := range tx.deletionMembers {
				rows = append(rows, []any{roomID, m.ActorID, m.ActorKind})
			}
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListRoomMembersForUpdateByPairs "):
		if args[2].(string) != tx.roomTenantID {
			return nil, fmt.Errorf("ListRoomMembersForUpdateByPairs tenant=%q want %q", args[2].(string), tx.roomTenantID)
		}
		roomIDs := args[0].([]string)
		actorIDs := args[1].([]string)
		rows := make([][]any, 0, len(roomIDs))
		for i := range roomIDs {
			roomID, actorID := roomIDs[i], actorIDs[i]
			tx.record("lock_member:" + roomID + ":" + actorID)
			kind := "human"
			for _, m := range tx.deletionMembers {
				if m.ActorID == actorID {
					kind = m.ActorKind
				}
			}
			rows = append(rows, []any{
				roomID, tx.roomTenantID, actorID, "member", "actor_owner",
				pgtype.Timestamptz{}, pgtype.Timestamptz{}, "epoch_" + actorID,
				kind, actorID, "human", "Owner",
			})
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListTenantMentionTargets "):
		ids := args[1].([]string)
		rows := make([][]any, 0, len(ids))
		for _, id := range ids {
			if actor, ok := tx.actors[id]; ok {
				rows = append(rows, []any{
					actor.ID, actor.TenantID, actor.Kind, actor.DisplayName,
					actor.AccountID, actor.Handle, actor.CreatedAt,
				})
			}
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListMessagesForRoomAccount "):
		tx.mu.Lock()
		idx := tx.historyCalls
		tx.historyCalls++
		tx.mu.Unlock()
		if idx >= len(tx.historyPages) {
			return &fakeRows{}, nil
		}
		return &fakeRows{values: tx.historyPages[idx]}, nil
	case strings.Contains(sql, "-- name: ListMessageAttachments "):
		return &fakeRows{}, nil
	case strings.Contains(sql, "-- name: ListActiveStandardSideChatIDsByParentRoom "):
		return &fakeRows{}, nil
	case strings.Contains(sql, "-- name: ListActiveBtwSideChatIDsByParentRoomAndMember "):
		rows := make([][]any, 0, len(tx.btwSideChats))
		for _, item := range tx.btwSideChats {
			rows = append(rows, []any{item.ID, item.OwnedByActor})
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListActiveChildThreadIDsByParentRooms "):
		rows := make([][]any, 0, len(tx.childThreads))
		for _, id := range tx.childThreads {
			rows = append(rows, []any{id})
		}
		return &fakeRows{values: rows}, nil
	case strings.Contains(sql, "-- name: ListLiveChildSideChatIDsByParentRoom "):
		return &fakeRows{}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func TestSortedUniqueUploadObjectKeysOrdersAndRejectsDuplicates(t *testing.T) {
	t.Parallel()
	keys, err := sortedUniqueUploadObjectKeys([]messageAttachmentCredential{
		{ObjectKey: "obj_c"},
		{ObjectKey: "obj_a"},
		{ObjectKey: "obj_b"},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []string{"obj_a", "obj_b", "obj_c"}
	if !slices.Equal(keys, want) {
		t.Fatalf("keys=%v want=%v", keys, want)
	}

	if _, err := sortedUniqueUploadObjectKeys([]messageAttachmentCredential{
		{ObjectKey: "obj_a"},
		{ObjectKey: "obj_b"},
		{ObjectKey: "obj_a"},
	}); !errors.Is(err, ErrAttachmentUploadUnavailable) {
		t.Fatalf("duplicate key err=%v want ErrAttachmentUploadUnavailable", err)
	}

	if _, err := sortedUniqueUploadObjectKeys([]messageAttachmentCredential{
		{ObjectKey: ""},
	}); !errors.Is(err, ErrAttachmentUploadUnavailable) {
		t.Fatalf("empty key err=%v want ErrAttachmentUploadUnavailable", err)
	}
}

func TestLockRoomAdmissionsAuthorizesEmptyIDsAndLocksInCanonicalOrder(t *testing.T) {
	t.Parallel()
	t.Run("unauthorized caller with empty actor list is rejected", func(t *testing.T) {
		tx := &hardeningFakeTx{
			roomTenantID: "tenant_1",
			authorityErr: pgx.ErrNoRows,
		}
		err := lockRoomAdmissions(t.Context(), tx, store.New(tx), "account_outsider", "room_1", nil)
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("err=%v want pgx.ErrNoRows", err)
		}
	})

	t.Run("cross-tenant authority mismatch is rejected", func(t *testing.T) {
		tx := &hardeningFakeTx{
			roomTenantID:    "tenant_1",
			authorityTenant: "tenant_2",
		}
		err := lockRoomAdmissions(t.Context(), tx, store.New(tx), "account_other_tenant", "room_1", nil)
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("err=%v want pgx.ErrNoRows", err)
		}
	})

	t.Run("pre-locks all agents, members, contexts, and bound documents in order", func(t *testing.T) {
		tx := &hardeningFakeTx{
			roomTenantID: "tenant_1",
			actors: map[string]store.Actor{
				"human_b": {ID: "human_b", TenantID: "tenant_1", Kind: "human"},
				"agent_c": {ID: "agent_c", TenantID: "tenant_1", Kind: "agent"},
			},
			anotherMeByUser: map[string]string{
				"human_b": "agent_a",
			},
			childThreads: []string{"thread_1"},
			boundDocs:    []string{"doc_1", "doc_2"},
		}
		if err := lockRoomAdmissions(t.Context(), tx, store.New(tx), "account_owner", "room_1", []string{"agent_c", "human_b"}); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		want := []string{
			"advisory:room-membership|room_1",
			"advisory:agent-authority|agent_a",
			"advisory:agent-authority|agent_c",
			"advisory:agent-authority|human_b",
			"lock_member:room_1:agent_a",
			"lock_member:room_1:agent_c",
			"lock_member:room_1:human_b",
			"lock_contexts:agent_a,agent_c,human_b",
			"lock_rooms:room_1,thread_1",
			"lock_doc_rows:doc_1,doc_2",
			"lock_docs:doc_1,doc_2",
		}
		if !slices.Equal(tx.events, want) {
			t.Fatalf("lock sequence:\ngot:  %v\nwant: %v", tx.events, want)
		}
	})
}

func TestDeleteRoomInTxLocksAllAgentsBeforeAnyMembershipRowLock(t *testing.T) {
	t.Parallel()
	tx := &hardeningFakeTx{
		roomTenantID: "tenant_1",
		deletionMembers: []store.ListRoomMembersForDeletionRow{
			{ActorID: "actor_human_1", ActorKind: "human"},
			{ActorID: "actor_agent_3", ActorKind: "agent"},
			{ActorID: "actor_agent_2", ActorKind: "agent"},
		},
		// Stop cleanly after locking every member so the test focuses on lock order.
		pendingDecision: map[string]bool{"actor_agent_2": true},
	}
	svc := &Service{queries: store.New(tx)}
	err := svc.DeleteRoomInTx(t.Context(), tx, "account_owner", "room_1")
	if !errors.Is(err, ErrPendingCardDecision) {
		t.Fatalf("err=%v want ErrPendingCardDecision", err)
	}
	want := []string{
		"advisory:room-membership|room_1",
		"advisory:agent-authority|actor_agent_2",
		"advisory:agent-authority|actor_agent_3",
		"lock_member:room_1:actor_agent_2",
		"lock_member:room_1:actor_agent_3",
		"lock_member:room_1:actor_human_1",
	}
	if !slices.Equal(tx.events, want) {
		t.Fatalf("delete lock sequence:\ngot:  %v\nwant: %v", tx.events, want)
	}
}

func TestDeleteRoomMemberTxLocksHumanAndAnotherMeInCanonicalOrder(t *testing.T) {
	t.Parallel()
	tx := &hardeningFakeTx{
		roomTenantID: "tenant_1",
		actors: map[string]store.Actor{
			"human_b": {ID: "human_b", TenantID: "tenant_1", Kind: "human"},
		},
		anotherMeByUser: map[string]string{
			"human_b": "agent_a",
		},
		deletionMembers: []store.ListRoomMembersForDeletionRow{
			{ActorID: "human_b", ActorKind: "human"},
			{ActorID: "agent_a", ActorKind: "agent"},
		},
		// Stop cleanly after locking both members so the test verifies canonical lock order.
		pendingDecision: map[string]bool{"agent_a": true},
	}
	svc := &Service{queries: store.New(tx)}
	_, err := svc.deleteRoomMemberTx(t.Context(), tx, "account_owner", "room_1", "human_b")
	if !errors.Is(err, ErrPendingCardDecision) {
		t.Fatalf("err=%v want ErrPendingCardDecision", err)
	}
	want := []string{
		"advisory:room-membership|room_1",
		"advisory:agent-authority|agent_a",
		"advisory:agent-authority|human_b",
		"lock_member:room_1:agent_a",
		"lock_member:room_1:human_b",
	}
	if !slices.Equal(tx.events, want) {
		t.Fatalf("delete member lock sequence:\ngot:  %v\nwant: %v", tx.events, want)
	}
}

type endlessHistoryInspector struct {
	mu    sync.Mutex
	calls int
}

func (e *endlessHistoryInspector) ReadRuntimeHistory(_ context.Context, _ roomagent.RuntimeContextTarget, options roomagent.RuntimeHistoryReadOptions) (roomagent.RuntimeHistory, error) {
	e.mu.Lock()
	e.calls++
	n := e.calls
	e.mu.Unlock()
	return roomagent.RuntimeHistory{
		Status:         "available",
		ProviderKind:   "codex",
		PreviousCursor: fmt.Sprintf("cursor-%d", n),
		Records: []roomagent.RuntimeHistoryRecord{
			{Ordinal: 100000 - n, TurnID: "other-turn", Category: "message"},
		},
	}, nil
}

func TestMessageActivityPaginationBoundsInfiniteCursorsAndHonorsContext(t *testing.T) {
	t.Parallel()
	inspector := &endlessHistoryInspector{}
	target := roomagent.RuntimeContextTarget{TenantID: "tenant_1", ContextKey: "ctx_1"}

	_, err := findMessageActivityIdentity(t.Context(), inspector, target, map[string]struct{}{"call_missing": {}}, nil, nil)
	if err != nil {
		t.Fatalf("findMessageActivityIdentity err=%v", err)
	}
	if inspector.calls != maxMessageActivityHistoryPages {
		t.Fatalf("findMessageActivityIdentity pages=%d want=%d", inspector.calls, maxMessageActivityHistoryPages)
	}

	inspector.calls = 0
	identity := messageActivityIdentity{
		callIDs: map[string]struct{}{"call_target": {}},
		turnIDs: map[string]struct{}{"turn_target": {}},
	}
	_, truncated, err := readMessageActivityRecords(t.Context(), inspector, target, identity)
	if err != nil {
		t.Fatalf("readMessageActivityRecords err=%v", err)
	}
	if !truncated || inspector.calls != maxMessageActivityHistoryPages {
		t.Fatalf("truncated=%t calls=%d want truncated=true calls=%d", truncated, inspector.calls, maxMessageActivityHistoryPages)
	}

	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := findMessageActivityIdentity(canceledCtx, inspector, target, map[string]struct{}{"call_1": {}}, nil, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled find err=%v want context.Canceled", err)
	}
	if _, _, err := readMessageActivityRecords(canceledCtx, inspector, target, identity); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled read err=%v want context.Canceled", err)
	}
}

func TestResolveAndAdmitMessageMentionsPropagatesDBErrors(t *testing.T) {
	t.Parallel()
	caller := store.Actor{ID: "actor_human", TenantID: "tenant_1", Kind: "human"}
	agent := store.Actor{ID: "actor_agent", TenantID: "tenant_1", Kind: "agent"}

	var refSeg httpapi.MessageSegment
	if err := refSeg.FromReferenceSegment(httpapi.ReferenceSegment{
		Type:       "reference",
		TargetType: httpapi.ReferenceSegmentTargetTypeAgent,
		Target:     agent.ID,
		Content:    "@agent",
	}); err != nil {
		t.Fatal(err)
	}
	mentionContent := MessageContent{segments: []httpapi.MessageSegment{refSeg}}

	t.Run("missing registration maps to ErrInvalidMention", func(t *testing.T) {
		tx := &hardeningFakeTx{
			roomTenantID:    "tenant_1",
			actors:          map[string]store.Actor{agent.ID: agent},
			mentionMembers:  map[string]bool{agent.ID: false},
			registrationErr: pgx.ErrNoRows,
		}
		_, err := resolveAndAdmitMessageMentions(t.Context(), store.New(tx), "tenant_1", "room_1", caller, mentionContent, nil)
		if !errors.Is(err, ErrInvalidMention) {
			t.Fatalf("err=%v want ErrInvalidMention", err)
		}
	})

	t.Run("database failure is propagated instead of ErrInvalidMention", func(t *testing.T) {
		dbErr := errors.New("connection reset by peer")
		tx := &hardeningFakeTx{
			roomTenantID:    "tenant_1",
			actors:          map[string]store.Actor{agent.ID: agent},
			mentionMembers:  map[string]bool{agent.ID: false},
			registrationErr: dbErr,
		}
		_, err := resolveAndAdmitMessageMentions(t.Context(), store.New(tx), "tenant_1", "room_1", caller, mentionContent, nil)
		if !errors.Is(err, dbErr) {
			t.Fatalf("err=%v want %v", err, dbErr)
		}
	})
}

func TestRoomListItemModelHandlesMismatchedPreviewSlices(t *testing.T) {
	t.Parallel()
	row := store.ListRoomsForTenantAccountRow{
		ID:                 "room_1",
		TenantID:           "tenant_1",
		Name:               "General",
		MemberPreviewIds:   []string{"a1", "a2", "a3"},
		MemberPreviewKinds: []string{"human", "agent"},
		MemberPreviewNames: []string{"Alice"},
	}
	creator := store.Actor{ID: "a1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"}
	model := roomListItemModel(row, creator)
	if model.MemberPreview == nil || len(*model.MemberPreview) != 1 || (*model.MemberPreview)[0].Id != "a1" {
		t.Fatalf("member preview=%+v want 1 safe entry", model.MemberPreview)
	}
}

func TestNewServiceClonesSigningKeyAndDefaultsLoggerUnderRace(t *testing.T) {
	t.Parallel()
	key := []byte("original-signing-key-32-bytes!!!")
	svc := New(nil, nil, nil, nil, key, nil)
	if svc.logger == nil {
		t.Fatal("nil logger was not defaulted")
	}

	room := store.Room{ID: "room_1", TenantID: "tenant_1"}
	cred := messageAttachmentCredential{
		TenantID: "tenant_1", RoomID: "room_1", UploaderActorID: "actor_1",
		Filename: "a.txt", MediaType: "text/plain", SizeBytes: 1,
		SHA256: strings.Repeat("a", 64), ObjectKey: "obj_1",
		CreatedAt: time.Now().UTC(), ExpiresAt: time.Now().UTC().Add(time.Minute),
	}
	token, err := secretbox.Sign(svc.signingKey, messageAttachmentUploadDomain, cred)
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := range 200 {
			key[0] = byte(i)
		}
	}()
	go func() {
		defer wg.Done()
		for range 200 {
			if _, ok := svc.verifyMessageAttachmentCredential(token, room, "actor_1"); !ok {
				t.Error("signing key mutation corrupted verification")
				return
			}
		}
	}()
	wg.Wait()
}

func TestCopyRoomHistoryFlattensChronologicallyAndBreaksStuckCursor(t *testing.T) {
	t.Parallel()
	makeRow := func(id, kind, body string) []any {
		row := make([]any, 25)
		row[0] = id
		row[1] = "tenant_1"
		row[2] = "room_1"
		row[3] = pgtype.Int8{Int64: 1, Valid: true}
		row[4] = "actor_1"
		row[5] = body
		row[6] = []byte(fmt.Sprintf(`[{"type":"text","content":%q}]`, body))
		row[8] = kind
		row[9] = "queue"
		row[13] = pgtype.Timestamptz{Time: time.Date(2026, 8, 17, 10, 0, 0, 0, time.UTC), Valid: true}
		row[15] = false
		row[16] = false
		row[18] = false
		row[19] = false
		row[20] = "human"
		row[21] = "Alice"
		return row
	}
	page1 := make([][]any, 0, 200)
	for i := range 200 {
		id := fmt.Sprintf("msg_%03d", 200+i)
		kind := "conversation"
		if i == 1 {
			kind = "room_notice"
		}
		page1 = append(page1, makeRow(id, kind, id))
	}
	// Page 2 returns an older batch with < 200 rows.
	page2 := [][]any{
		makeRow("msg_001", "conversation", "first"),
		makeRow("msg_002", "conversation", "second"),
	}
	tx := &hardeningFakeTx{
		roomTenantID: "tenant_1",
		historyPages: [][][]any{page1, page2},
	}
	svc := &Service{queries: store.New(tx)}
	count, err := svc.copyRoomHistory(t.Context(), store.New(tx), "account_1", "room_1", "share_1")
	if err != nil {
		t.Fatalf("copyRoomHistory err=%v", err)
	}
	// 200 + 2 - 1 notice = 201 conversation messages, oldest first.
	if count != 201 || len(tx.storedHistMsgs) != 201 {
		t.Fatalf("count=%d stored=%d want 201", count, len(tx.storedHistMsgs))
	}
	if !strings.Contains(tx.storedHistMsgs[0], `"id":"msg_001"`) ||
		!strings.Contains(tx.storedHistMsgs[1], `"id":"msg_002"`) ||
		!strings.Contains(tx.storedHistMsgs[2], `"id":"msg_200"`) ||
		!strings.Contains(tx.storedHistMsgs[200], `"id":"msg_399"`) {
		t.Fatalf("chronological flattening order broken: first=%s last=%s", tx.storedHistMsgs[0], tx.storedHistMsgs[200])
	}

	// Stuck cursor: 200 rows whose first ID repeats on page 2 must break instead of spinning.
	stuckPage := make([][]any, 0, 200)
	for i := range 200 {
		stuckPage = append(stuckPage, makeRow(fmt.Sprintf("stuck_%03d", i), "conversation", "x"))
	}
	txStuck := &hardeningFakeTx{
		roomTenantID: "tenant_1",
		historyPages: [][][]any{stuckPage, stuckPage},
	}
	if _, err := svc.copyRoomHistory(t.Context(), store.New(txStuck), "account_1", "room_1", "share_2"); err != nil {
		t.Fatalf("stuck cursor err=%v", err)
	}
	if txStuck.historyCalls != 2 {
		t.Fatalf("stuck cursor queries=%d want 2", txStuck.historyCalls)
	}
}
