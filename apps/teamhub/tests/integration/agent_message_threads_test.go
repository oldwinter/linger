package integration_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentmessages"
)

// inboxTrace is attached to a dedicated pool used only by synchronous Service.Read calls.
type inboxTrace struct{ statements []string }

func (trace *inboxTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	first, _, _ := strings.Cut(data.SQL, "\n")
	trace.statements = append(trace.statements, first)
	return ctx
}
func (*inboxTrace) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestAgentInboxThreadBatch(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, room := newAgentCLIIdentity(t)
	ctx := t.Context()
	reader := agentmessages.Reader{TenantID: acmeTenant, ActorID: "actor_acme_official"}
	id := func(i int) string { return fmt.Sprintf("batch_msg_%03d", i) }
	thread := func(i int) string {
		if i%4 != 0 {
			return ""
		}
		return fmt.Sprintf("batch_thread_%03d", i)
	}
	for i := 1; i <= 120; i++ {
		insertHistoryFixture(t, env, room, id(i), "conversation", "ordinary")
		if i%4 == 0 {
			createThreadRoomFixture(t, env.pool, room, thread(i), id(i))
		}
	}
	for i := 1; i <= 100; i++ {
		insertHistoryFixture(t, env, thread(120), fmt.Sprintf("reply_%03d", i), "conversation", "reply")
	}
	// Equal timestamps exercise the message ID tie-breaker on both sides of the cursor.
	if _, err := env.pool.Exec(ctx, "UPDATE messages SET created_at='2026-01-01T00:00:00Z' WHERE room_id=$1", room); err != nil {
		t.Fatal(err)
	}
	trace := &inboxTrace{}
	cfg := env.pool.Config()
	cfg.ConnConfig.Tracer = trace
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	service := agentmessages.New(pool)
	read := func(input agentmessages.ReadInput) agentmessages.ReadResult {
		t.Helper()
		trace.statements = nil
		result, err := service.Read(ctx, reader, input)
		if err != nil || result.Messages == nil {
			t.Fatalf("read: %v", err)
		}
		stmts := trace.statements
		if len(stmts) < 2 || !strings.Contains(stmts[0], "repeatable read read only") || stmts[len(stmts)-1] != "commit" {
			t.Fatalf("unexpected transaction: %v", stmts)
		}
		n := len(stmts) - 2
		t.Logf("inbox=%s size=%d SQL=%d", input.InboxID, len(*result.Messages), n)
		if n > 5 {
			t.Errorf("thread lookup exceeded page budget: %d", n)
		}
		return result
	}
	check := func(page agentmessages.ReadResult, first, count int, revoked bool) {
		t.Helper()
		if len(*page.Messages) != count {
			t.Fatalf("expected %d messages, got %d", count, len(*page.Messages))
		}
		for offset, m := range *page.Messages {
			want := thread(first - offset)
			if revoked && want == thread(100) {
				want = ""
			}
			if m.MessageID != id(first-offset) || m.ThreadID != want {
				t.Fatalf("offset %d: got %s/%s want %s/%s", offset, m.MessageID, m.ThreadID, id(first-offset), want)
			}
		}
		last := (*page.Messages)[count-1]
		hasMore := first > count
		if page.HasMore != hasMore || (hasMore && page.NextCursor != agentmessages.EncodeCursor(last.CreatedAt, last.MessageID)) || (!hasMore && page.NextCursor != "") {
			t.Fatal("incorrect cursor")
		}
	}
	inbox := "room:" + room
	first := read(agentmessages.ReadInput{InboxID: inbox, Limit: 20})
	check(first, 120, 20, false)
	check(read(agentmessages.ReadInput{InboxID: inbox, Limit: 100}), 120, 100, false)
	for _, limit := range []int{20, 100} {
		replies := read(agentmessages.ReadInput{InboxID: "thread:" + thread(120), Limit: limit})
		if len(*replies.Messages) != limit {
			t.Fatal("missing replies")
		}
		for _, m := range *replies.Messages {
			if m.ThreadID != thread(120) {
				t.Fatalf("unmapped reply %s", m.MessageID)
			}
		}
	}
	mixed := []string{"reply_002", id(119), id(120), "reply_001", id(100)}
	batch := read(agentmessages.ReadInput{MessageIDs: mixed})
	if len(*batch.Messages) != len(mixed) {
		t.Fatal("missing messages")
	}
	for i, m := range *batch.Messages {
		if m.MessageID != mixed[i] || m.ThreadID != []string{thread(120), "", thread(120), thread(120), thread(100)}[i] {
			t.Fatalf("incorrect mixed row %d", i)
		}
	}
	// The root stays visible in the parent even when the Thread becomes unreadable.
	if _, err := env.pool.Exec(ctx, "UPDATE rooms SET deletion_started_at=now(),deletion_started_by_actor_id='actor_acme_alice' WHERE id=$1", thread(100)); err != nil {
		t.Fatal(err)
	}
	check(read(agentmessages.ReadInput{InboxID: inbox, Limit: 100, Cursor: first.NextCursor}), 100, 100, true)
	if code, _, _ := env.request(alice, http.MethodDelete, "/v0/rooms/"+room+"/members/"+reader.ActorID, nil, ""); code != http.StatusNoContent {
		t.Fatalf("revoke: %d", code)
	}
	if _, err := service.Read(ctx, reader, agentmessages.ReadInput{InboxID: inbox, Cursor: first.NextCursor}); !errors.Is(err, agentmessages.ErrNotFound) {
		t.Fatalf("read after revocation: %v", err)
	}
}
