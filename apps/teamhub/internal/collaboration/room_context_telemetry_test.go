package collaboration

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type roomContextTelemetryFakeDB struct {
	store.DBTX
	rooms          map[string]store.Room
	baseRowsByRoom map[string][][]any
	usageRows      [][]any
	queryCount     int
	queriedKeys    []string
}

type structFieldRow struct {
	room store.Room
	err  error
}

func (r structFieldRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	v := reflect.ValueOf(r.room)
	if len(dest) != v.NumField() {
		return fmt.Errorf("room scan arity mismatch: dest=%d fields=%d", len(dest), v.NumField())
	}
	for i := range dest {
		reflect.ValueOf(dest[i]).Elem().Set(v.Field(i))
	}
	return nil
}

func (db *roomContextTelemetryFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	db.queryCount++
	if strings.Contains(sql, "-- name: GetRoomForAccount ") {
		roomID, _ := args[0].(string)
		room, ok := db.rooms[roomID]
		if !ok {
			return structFieldRow{err: pgx.ErrNoRows}
		}
		return structFieldRow{room: room}
	}
	return structFieldRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
}

func (db *roomContextTelemetryFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	db.queryCount++
	switch {
	case strings.Contains(sql, "-- name: ListRoomAgentContextTelemetryBaseForAccount "):
		roomID, _ := args[1].(string)
		return &threadBatchRows{values: db.baseRowsByRoom[roomID]}, nil
	case strings.Contains(sql, "-- name: ListAgentLocalRunUsagesByContextKeys "):
		keys, _ := args[0].([]string)
		db.queriedKeys = append([]string(nil), keys...)
		return &threadBatchRows{values: db.usageRows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func TestRoomContextTelemetryAuthorizationAndSideChatScoping(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	db := &roomContextTelemetryFakeDB{
		rooms: map[string]store.Room{
			"room_parent": {ID: "room_parent", TenantID: "tenant_1"},
			"room_other":  {ID: "room_other", TenantID: "tenant_1"},
			"room_sc_ok": {
				ID:               "room_sc_ok",
				TenantID:         "tenant_1",
				SideChatOfRoomID: pgtype.Text{String: "room_parent", Valid: true},
			},
			"room_sc_foreign": {
				ID:               "room_sc_foreign",
				TenantID:         "tenant_1",
				SideChatOfRoomID: pgtype.Text{String: "room_other", Valid: true},
			},
			"room_sc_deleted": {
				ID:               "room_sc_deleted",
				TenantID:         "tenant_1",
				SideChatOfRoomID: pgtype.Text{String: "room_parent", Valid: true},
				DeletedAt:        pgtype.Timestamptz{Time: now, Valid: true},
			},
		},
		baseRowsByRoom: map[string][][]any{
			"room_parent": {
				{
					"actor_claude",
					"Claude",
					"claude",
					"claude-sonnet-4-6",
					[]byte(`[{"type":"claude","models":[{"id":"claude-sonnet-4-6","link":"subscription"}]}]`),
					[]byte(`{}`),
					"ctx_parent",
					true,
					pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
					[]byte(`{}`),
					pgtype.Timestamptz{Time: now, Valid: true},
				},
				{
					"actor_byor",
					"External ACP",
					"acp",
					"custom-acp",
					[]byte(`[]`),
					[]byte(`{}`),
					"",
					false,
					pgtype.Timestamptz{},
					[]byte(`{}`),
					pgtype.Timestamptz{},
				},
			},
			"room_sc_ok": {
				{
					"actor_pi",
					"Local Pi",
					"pi",
					"local-llama/qwen3.5-9b",
					[]byte(`[{"type":"pi","models":[{"id":"local-llama/qwen3.5-9b","context_window":32768}]}]`),
					[]byte(`{"available":true,"models":[{"pi_model":"local-llama/qwen3.5-9b","state":"loaded","context_tokens":32768,"effective_posture":{"context_tokens":32768}}]}`),
					"ctx_sidechat",
					true,
					pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
					[]byte(`{}`),
					pgtype.Timestamptz{Time: now, Valid: true},
				},
			},
		},
		usageRows: [][]any{
			{
				"ctx_parent",
				"run_1",
				"completed",
				[]byte(`{"op_1":[{"input":4000,"cache_read":36000,"cache_write":2000,"output":1500}]}`),
				pgtype.Timestamptz{Time: now.Add(-30 * time.Second), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true},
			},
			{
				"ctx_sidechat",
				"run_sc_1",
				"completed",
				[]byte(`{"op_sc_1":[{"input":12000,"output":800}]}`),
				pgtype.Timestamptz{Time: now.Add(-20 * time.Second), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-5 * time.Second), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-5 * time.Second), Valid: true},
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	t.Run("unauthorized room returns ErrNoRows without querying telemetry", func(t *testing.T) {
		before := db.queryCount
		_, err := svc.RoomContextTelemetry(t.Context(), "acc_1", "room_missing", "")
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("err = %v, want pgx.ErrNoRows", err)
		}
		if db.queryCount-before != 1 {
			t.Fatalf("expected only 1 auth query, ran %d", db.queryCount-before)
		}
	})

	t.Run("foreign side_chat_id rejected with ErrNoRows", func(t *testing.T) {
		_, err := svc.RoomContextTelemetry(t.Context(), "acc_1", "room_parent", "room_sc_foreign")
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("err = %v, want pgx.ErrNoRows", err)
		}
	})

	t.Run("deleted side_chat_id rejected with ErrNoRows", func(t *testing.T) {
		_, err := svc.RoomContextTelemetry(t.Context(), "acc_1", "room_parent", "room_sc_deleted")
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("err = %v, want pgx.ErrNoRows", err)
		}
	})

	t.Run("parent room batches telemetry and preserves BYOR unavailable", func(t *testing.T) {
		before := db.queryCount
		got, err := svc.RoomContextTelemetry(t.Context(), "acc_1", "room_parent", "")
		if err != nil {
			t.Fatalf("RoomContextTelemetry returned error: %v", err)
		}
		if got.RoomId != "room_parent" {
			t.Fatalf("RoomId = %q, want room_parent", got.RoomId)
		}
		if db.queryCount-before != 3 {
			t.Fatalf("expected 3 queries (auth + base + batched usages), ran %d", db.queryCount-before)
		}
		if len(got.Items) != 2 {
			t.Fatalf("len(Items) = %d, want 2", len(got.Items))
		}
		if got.Items[0].Availability != httpapi.RoomContextTelemetryAvailabilityExact {
			t.Fatalf("claude availability = %q, want exact", got.Items[0].Availability)
		}
		if got.Items[0].ContextWindow == nil || *got.Items[0].ContextWindow != 200_000 {
			t.Fatalf("claude context_window = %v, want 200000", got.Items[0].ContextWindow)
		}
		if got.Items[1].Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable {
			t.Fatalf("byor availability = %q, want unavailable", got.Items[1].Availability)
		}
	})

	t.Run("valid side_chat_id scopes telemetry to side chat room", func(t *testing.T) {
		got, err := svc.RoomContextTelemetry(t.Context(), "acc_1", "room_parent", "room_sc_ok")
		if err != nil {
			t.Fatalf("RoomContextTelemetry(side_chat) returned error: %v", err)
		}
		if got.RoomId != "room_sc_ok" {
			t.Fatalf("RoomId = %q, want room_sc_ok", got.RoomId)
		}
		if len(got.Items) != 1 {
			t.Fatalf("len(Items) = %d, want 1", len(got.Items))
		}
		item := got.Items[0]
		if !item.IsLocal || item.CompactionThresholdTokens == nil || *item.CompactionThresholdTokens != 20_480 {
			t.Fatalf("unexpected local Pi side chat telemetry: %+v", item)
		}
	})
}
