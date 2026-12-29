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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type roomContextTelemetryFakeDB struct {
	store.DBTX
	rooms                        map[string]store.Room
	baseRowsByRoom               map[string][][]any
	usageRows                    [][]any
	kvEventRows                  [][]any
	kvEventErr                   error
	tenantBucketRows             [][]any
	tenantSupplementalBucketRows [][]any
	tenantRecentRows             [][]any
	tenantFailureRows            [][]any
	tenantDurationRows           [][]any
	tenantUsageRows              [][]any
	lastBucketArgs               []any
	lastSupplementalBucketArgs   []any
	lastSupplementalBucketSQL    string
	lastUsageArgs                []any
	queryCount                   int
	queriedKeys                  []string
	queriedUsageEventRunIDs      []string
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
	if strings.Contains(sql, "-- name: GetEffectiveRoomArchivedAt ") {
		room := db.rooms[args[0].(string)]
		archived := room.ArchivedAt
		if !archived.Valid {
			parent := room.ParentRoomID
			if room.SideChatOfRoomID.Valid {
				parent = room.SideChatOfRoomID
			}
			archived = db.rooms[parent.String].ArchivedAt
		}
		return fakeRow{values: []any{archived}}
	}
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
	case strings.Contains(sql, "-- name: ListLatestAgentRuntimeUsageUpdatedByRunIDs "):
		runIDs, _ := args[0].([]string)
		db.queriedUsageEventRunIDs = append([]string(nil), runIDs...)
		if db.kvEventErr != nil {
			return nil, db.kvEventErr
		}
		return &threadBatchRows{values: db.kvEventRows}, nil
	case strings.Contains(sql, "-- name: ListTenantUsageBucketsForAccount "):
		db.lastBucketArgs = append([]any(nil), args...)
		return &threadBatchRows{values: db.tenantBucketRows}, nil
	case strings.Contains(sql, "-- name: ListTenantUsageDailyBucketsFromRunsForAccount "):
		db.lastSupplementalBucketArgs = append([]any(nil), args...)
		db.lastSupplementalBucketSQL = sql
		return &threadBatchRows{values: db.tenantSupplementalBucketRows}, nil
	case strings.Contains(sql, "-- name: ListTenantUsageRecentRunsForAccount "):
		return &threadBatchRows{values: db.tenantRecentRows}, nil
	case strings.Contains(sql, "-- name: ListTenantUsageFailureCodesForAccount "):
		return &threadBatchRows{values: db.tenantFailureRows}, nil
	case strings.Contains(sql, "-- name: ListTenantUsageAgentAvgDurationForAccount "):
		return &threadBatchRows{values: db.tenantDurationRows}, nil
	case strings.Contains(sql, "-- name: ListTenantUsageRunsForAccount "):
		db.lastUsageArgs = append([]any(nil), args...)
		return &threadBatchRows{values: db.tenantUsageRows}, nil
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
					true,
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
					false,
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
					true,
				},
			},
		},
		usageRows: [][]any{
			{
				"ctx_parent",
				"run_1",
				"completed",
				[]byte(`{"op_1":[{"input":4000,"cache_read":36000,"cache_write":2000,"output":1500}]}`),
				[]byte(`{"system_instructions_tokens":1200,"memory_tokens":800,"skills_tokens":400,"mcp_tools_tokens":600,"history_and_inbox_tokens":1000,"total_estimated_tokens":4000,"method":"char_estimate_v1","estimated":true}`),
				pgtype.Timestamptz{Time: now.Add(-30 * time.Second), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-10 * time.Second), Valid: true},
			},
			{
				"ctx_sidechat",
				"run_sc_1",
				"completed",
				[]byte(`{"op_sc_1":[{"input":12000,"output":800}]}`),
				[]byte(nil),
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
		if db.queryCount-before != 4 {
			t.Fatalf("expected 4 queries (auth + base + batched usages + latest usage.updated KV events), ran %d", db.queryCount-before)
		}
		if len(got.Items) != 2 {
			t.Fatalf("len(Items) = %d, want 2", len(got.Items))
		}
		if got.Items[0].CanManageCompaction == nil || !*got.Items[0].CanManageCompaction || got.Items[1].CanManageCompaction == nil || *got.Items[1].CanManageCompaction {
			t.Fatal("each agent must preserve the caller's own sponsorship flag")
		}
		if got.Items[0].Availability != httpapi.RoomContextTelemetryAvailabilityExact {
			t.Fatalf("claude availability = %q, want exact", got.Items[0].Availability)
		}
		if got.Items[0].ContextWindow == nil || *got.Items[0].ContextWindow != 200_000 {
			t.Fatalf("claude context_window = %v, want 200000", got.Items[0].ContextWindow)
		}
		if got.Items[0].EstimatedContextBreakdown == nil ||
			got.Items[0].EstimatedContextBreakdown.TotalEstimatedTokens != 4000 ||
			!got.Items[0].EstimatedContextBreakdown.Estimated {
			t.Fatalf("expected estimated_context_breakdown on claude telemetry, got %+v", got.Items[0].EstimatedContextBreakdown)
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

func TestRoomContextTelemetryPairsUsageUpdatedToSelectedRunWhenNewRunHasEmptyOpArray(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 16, 18, 0, 0, 0, time.UTC)
	db := &roomContextTelemetryFakeDB{
		rooms: map[string]store.Room{
			"room_agy": {ID: "room_agy", TenantID: "tenant_1"},
		},
		baseRowsByRoom: map[string][][]any{
			"room_agy": {
				{
					"actor_agy",
					"Ratchet",
					"antigravity",
					"gemini-4-neon",
					[]byte(`[{"type":"antigravity","models":[{"id":"gemini-4-neon","context_window":1000000,"link":"subscription"}]}]`),
					[]byte(`{}`),
					"ctx_agy",
					true,
					pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
					[]byte(`{}`),
					pgtype.Timestamptz{Time: now, Valid: true},
					true,
				},
			},
		},
		usageRows: [][]any{
			{
				"ctx_agy",
				"run_a_legacy",
				"succeeded",
				[]byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":40000,"cache_read":760000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
				[]byte(nil),
				pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			},
			{
				"ctx_agy",
				"run_b_starting",
				"running",
				[]byte(`{"op_2":[]}`),
				[]byte(nil),
				pgtype.Timestamptz{Time: now, Valid: true},
				pgtype.Timestamptz{},
				pgtype.Timestamptz{Time: now, Valid: true},
			},
		},
		kvEventRows: [][]any{
			{
				"run_a_legacy",
				[]byte(`{"type":"usage.updated","model":"gemini-4-neon","request_count":1,"tool_count":6,"last_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000},"cumulative_usage":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}`),
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.RoomContextTelemetry(t.Context(), "acc_1", "room_agy", "")
	if err != nil {
		t.Fatalf("RoomContextTelemetry returned error: %v", err)
	}
	if len(got.Items) != 1 {
		t.Fatalf("len(Items) = %d, want 1", len(got.Items))
	}
	item := got.Items[0]
	if item.Availability != httpapi.RoomContextTelemetryAvailabilityUnavailable || item.LastUsage != nil {
		t.Fatalf("expected Run A dirty cumulative to stay unavailable when Run B wrote empty op array, got availability=%q last=%+v", item.Availability, item.LastUsage)
	}
	wantRunIDs := []string{"run_a_legacy", "run_b_starting"}
	if !reflect.DeepEqual(db.queriedUsageEventRunIDs, wantRunIDs) {
		t.Fatalf("queriedUsageEventRunIDs = %#v, want %#v", db.queriedUsageEventRunIDs, wantRunIDs)
	}
}

func TestRoomContextTelemetryReturnsErrorWhenUsageUpdatedQueryFails(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 16, 18, 0, 0, 0, time.UTC)
	db := &roomContextTelemetryFakeDB{
		rooms: map[string]store.Room{
			"room_agy": {ID: "room_agy", TenantID: "tenant_1"},
		},
		baseRowsByRoom: map[string][][]any{
			"room_agy": {
				{
					"actor_agy",
					"Ratchet",
					"antigravity",
					"gemini-4-neon",
					[]byte(`[{"type":"antigravity","models":[{"id":"gemini-4-neon","context_window":1000000,"link":"subscription"}]}]`),
					[]byte(`{}`),
					"ctx_agy",
					true,
					pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
					[]byte(`{}`),
					pgtype.Timestamptz{Time: now, Valid: true},
					true,
				},
			},
		},
		usageRows: [][]any{
			{
				"ctx_agy",
				"run_legacy_dirty",
				"succeeded",
				[]byte(`{"op_1":[{"model":"gemini-4-neon","provider":"antigravity","input":60000,"cache_read":1140000,"cache_write":0,"output":4000,"last":{"input":40000,"cache_read":760000,"cache_write":0,"output":4000}}]}`),
				[]byte(nil),
				pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			},
		},
		kvEventErr: errors.New("status events db unavailable"),
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.RoomContextTelemetry(t.Context(), "acc_1", "room_agy", "")
	if err == nil {
		t.Fatalf("expected error when usage.updated lookup fails instead of serving unverified 804K as exact, got %+v", got)
	}
	wantRunIDs := []string{"run_legacy_dirty"}
	if !reflect.DeepEqual(db.queriedUsageEventRunIDs, wantRunIDs) {
		t.Fatalf("queriedUsageEventRunIDs = %#v, want %#v", db.queriedUsageEventRunIDs, wantRunIDs)
	}
}

func TestTenantUsageSummaryPassesTenantIsolationAndFilters(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	db := &roomContextTelemetryFakeDB{
		tenantUsageRows: [][]any{
			{
				"run_t1_1",
				"actor_a",
				"Another Me",
				"room_1",
				"pi",
				"localmodels-lib-omlx-qwen/qwen3-32b",
				"succeeded",
				[]byte(`{"op_1":[{"model":"localmodels-lib-omlx-qwen/qwen3-32b","provider":"pi","input":600,"cache_read":2400,"cache_write":0,"output":200}]}`),
				[]byte(`{}`),
				pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-59 * time.Minute), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-59 * time.Minute), Valid: true},
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.TenantUsageSummary(t.Context(), "acc_owner", "tenant_alpha", httpapi.TenantUsageSummaryRange30d, "actor_a", "room_1")
	if err != nil {
		t.Fatalf("TenantUsageSummary returned error: %v", err)
	}
	if got.TenantId != "tenant_alpha" || got.Range != httpapi.TenantUsageSummaryRange30d || len(got.Daily) != 30 {
		t.Fatalf("unexpected summary envelope: tenant=%q range=%q days=%d", got.TenantId, got.Range, len(got.Daily))
	}
	if len(db.lastUsageArgs) != 5 || db.lastUsageArgs[0] != "acc_owner" || db.lastUsageArgs[1] != "tenant_alpha" || db.lastUsageArgs[3] != "actor_a" || db.lastUsageArgs[4] != "room_1" {
		t.Fatalf("expected tenant/account/filter args forwarded to SQL query, got %#v", db.lastUsageArgs)
	}
	if got.Kpi.LocalTokens != 3200 || got.Kpi.TotalRuns != 1 || got.Kpi.SucceededRuns != 1 {
		t.Fatalf("unexpected KPIs: %+v", got.Kpi)
	}
}

func TestTenantUsageSummaryFallbackQueries371DayHeatmapAndScopesRangeKPIs(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	wantSinceHeatmap := todayStart.AddDate(0, 0, -(agentruntimestate.TenantUsageHeatmapDays - 1))
	day120Ago := now.AddDate(0, 0, -120)
	day400Ago := now.AddDate(0, 0, -400)

	db := &roomContextTelemetryFakeDB{
		// Pre-migration tenant: 0 durable agent_usage_buckets rows -> fallback path.
		tenantUsageRows: [][]any{
			{
				"run_recent",
				"actor_a",
				"Another Me",
				"room_1",
				"claude",
				"claude-sonnet-4-5",
				"succeeded",
				[]byte(`{"op_1":[{"model":"claude-sonnet-4-5","provider":"anthropic","input":1000,"cache_read":4000,"cache_write":0,"output":500}]}`),
				[]byte(`{}`),
				pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-59 * time.Minute), Valid: true},
				pgtype.Timestamptz{Time: now.Add(-59 * time.Minute), Valid: true},
			},
			{
				"run_120d",
				"actor_a",
				"Another Me",
				"room_1",
				"claude",
				"claude-sonnet-4-5",
				"succeeded",
				[]byte(`{"op_1":[{"model":"claude-sonnet-4-5","provider":"anthropic","input":2000,"cache_read":8000,"cache_write":0,"output":1000}]}`),
				[]byte(`{}`),
				pgtype.Timestamptz{Time: day120Ago, Valid: true},
				pgtype.Timestamptz{Time: day120Ago, Valid: true},
				pgtype.Timestamptz{Time: day120Ago.Add(time.Minute), Valid: true},
				pgtype.Timestamptz{Time: day120Ago.Add(time.Minute), Valid: true},
			},
			{
				"run_400d",
				"actor_a",
				"Another Me",
				"room_1",
				"claude",
				"claude-sonnet-4-5",
				"succeeded",
				[]byte(`{"op_1":[{"model":"claude-sonnet-4-5","provider":"anthropic","input":50000,"cache_read":0,"cache_write":0,"output":1000}]}`),
				[]byte(`{}`),
				pgtype.Timestamptz{Time: day400Ago, Valid: true},
				pgtype.Timestamptz{Time: day400Ago, Valid: true},
				pgtype.Timestamptz{Time: day400Ago.Add(time.Minute), Valid: true},
				pgtype.Timestamptz{Time: day400Ago.Add(time.Minute), Valid: true},
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.TenantUsageSummary(t.Context(), "acc_owner", "tenant_pre_migration", httpapi.TenantUsageSummaryRange7d, "", "")
	if err != nil {
		t.Fatalf("TenantUsageSummary(7d fallback) returned error: %v", err)
	}
	if len(db.lastUsageArgs) != 5 {
		t.Fatalf("expected fallback query args, got %#v", db.lastUsageArgs)
	}
	sinceArg, ok := db.lastUsageArgs[2].(pgtype.Timestamptz)
	if !ok || !sinceArg.Valid || !sinceArg.Time.UTC().Equal(wantSinceHeatmap) {
		t.Fatalf("fallback Since arg = %#v, want %s", db.lastUsageArgs[2], wantSinceHeatmap.Format(time.RFC3339))
	}
	// 7d KPIs must reflect only run_recent (5,500 tokens, 1 run).
	if got.Kpi.TotalRuns != 1 || got.Kpi.TotalTokens != 5_500 {
		t.Fatalf("expected 7d KPIs scoped to last 7 days, got %+v", got.Kpi)
	}
	if got.ActivityHeatmap == nil || len(*got.ActivityHeatmap) != agentruntimestate.TenantUsageHeatmapDays {
		t.Fatalf("expected %d heatmap days, got %v", agentruntimestate.TenantUsageHeatmapDays, got.ActivityHeatmap)
	}
	key120 := day120Ago.UTC().Format("2006-01-02")
	var found120 bool
	var totalHeatmapTokens int64
	for _, cell := range *got.ActivityHeatmap {
		totalHeatmapTokens += cell.Tokens
		if cell.Date == key120 {
			found120 = true
			if cell.Tokens != 11_000 || cell.Runs != 1 {
				t.Fatalf("unexpected 120d-ago heatmap cell: %+v", cell)
			}
		}
	}
	if !found120 {
		t.Fatalf("expected 120d-ago run (%s) in 371-day heatmap", key120)
	}
	if totalHeatmapTokens != 16_500 {
		t.Fatalf("expected 400d-ago run excluded from heatmap, total tokens = %d, want 16500", totalHeatmapTokens)
	}
}

func TestTenantUsageSummaryUsesRollupBucketsFor90dWindow(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	dayOld := today.AddDate(0, 0, -60)
	db := &roomContextTelemetryFakeDB{
		tenantBucketRows: [][]any{
			{
				pgtype.Date{Time: dayOld, Valid: true},
				"actor_a",
				"Another Me",
				"room_1",
				"chat",
				"anthropic",
				"claude-sonnet-4-6",
				"claude",
				"claude-sonnet-4-6",
				int64(100_000),
				int64(400_000),
				int64(50_000),
				int64(25_000),
				int64(5_000),
				int64(0),
				int64(575_000),
				int64(3),
				int64(2),
				int64(1),
				int64(0),
				int64(1),
				int64(982_500),
			},
			{
				pgtype.Date{Time: today, Valid: true},
				"",
				"",
				"",
				"wiki",
				"pi",
				"localmodels-lib-omlx-qwen/qwen3-32b",
				"",
				"",
				int64(20_000),
				int64(80_000),
				int64(0),
				int64(10_000),
				int64(0),
				int64(110_000),
				int64(0),
				int64(1),
				int64(1),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
		},
		tenantFailureRows: [][]any{
			{"rate_limited", int64(1)},
		},
		tenantDurationRows: [][]any{
			{"actor_a", int64(4200)},
		},
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.TenantUsageSummary(t.Context(), "acc_owner", "tenant_alpha", httpapi.TenantUsageSummaryRange90d, "", "")
	if err != nil {
		t.Fatalf("TenantUsageSummary(90d) returned error: %v", err)
	}
	if got.Range != httpapi.TenantUsageSummaryRange90d || len(got.Daily) != 90 {
		t.Fatalf("range=%q daily=%d, want 90d/90", got.Range, len(got.Daily))
	}
	if len(db.lastUsageArgs) != 0 {
		t.Fatalf("expected rollup buckets path to skip full runs scan, got fallback args %#v", db.lastUsageArgs)
	}
	if got.Kpi.TotalRuns != 4 || got.Kpi.SucceededRuns != 3 || got.Kpi.FailedRuns != 1 || got.Kpi.CloudTokens != 575_000 || got.Kpi.LocalTokens != 110_000 {
		t.Fatalf("unexpected 90d KPIs: %+v", got.Kpi)
	}
	if len(got.ByAgent) != 1 || got.ByAgent[0].AvgDurationMs != 4200 {
		t.Fatalf("unexpected ByAgent: %+v", got.ByAgent)
	}
	if len(got.ByModel) != 2 || len(got.ByFailureCode) != 1 || got.ByFailureCode[0].Code != "rate_limited" {
		t.Fatalf("unexpected ByModel=%+v ByFailureCode=%+v", got.ByModel, got.ByFailureCode)
	}
}

func TestRoomCompactionTargetRejectsEffectiveArchive(t *testing.T) {
	t.Parallel()
	parent := pgtype.Text{String: "parent", Valid: true}
	db := &roomContextTelemetryFakeDB{rooms: map[string]store.Room{
		"parent": {ID: "parent", ArchivedAt: pgtype.Timestamptz{Valid: true}},
		"side":   {ID: "side", SideChatOfRoomID: parent},
		"thread": {ID: "thread", ParentRoomID: parent},
	}}
	svc := &Service{queries: store.New(db)}
	for id, target := range map[string]string{"parent": "parent", "side": "side", "thread": "parent"} {
		before := db.queryCount
		_, err := svc.RoomCompactionTarget(t.Context(), "sponsor", id, "agent")
		if !errors.Is(err, ErrRoomArchived) || db.queryCount-before != 2 {
			t.Fatalf("%s: must stop after room access and archive check, got %v", id, err)
		}
		if got := compactionRoomID(db.rooms[id]); got != target {
			t.Fatalf("%s resolves to %q, want %q", id, got, target)
		}
	}
}

func TestTenantUsageSummaryBackfillsPreBucketOlderDaysWithoutFabricatingZeroDays(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	dayRecentBucket := today.AddDate(0, 0, -30)
	dayHistorical150 := today.AddDate(0, 0, -150)
	wantSinceHeatmap := today.AddDate(0, 0, -(agentruntimestate.TenantUsageHeatmapDays - 1))

	db := &roomContextTelemetryFakeDB{
		// Only recent buckets exist (e.g. post-90d migration backfill).
		tenantBucketRows: [][]any{
			{
				pgtype.Date{Time: dayRecentBucket, Valid: true},
				"actor_a",
				"Another Me",
				"room_1",
				"chat",
				"anthropic",
				"claude-sonnet-4-6",
				"claude",
				"claude-sonnet-4-6",
				int64(10_000),
				int64(40_000),
				int64(0),
				int64(2_000),
				int64(0),
				int64(0),
				int64(52_000),
				int64(2),
				int64(2),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
		},
		// Supplemental SQL-aggregated daily buckets strictly before earliestBucketDay.
		tenantSupplementalBucketRows: [][]any{
			{
				pgtype.Date{Time: dayHistorical150, Valid: true},
				"actor_a",
				"Another Me",
				"room_1",
				"chat",
				"anthropic",
				"claude-sonnet-4-6",
				"claude",
				"claude-sonnet-4-6",
				int64(5_000),
				int64(15_000),
				int64(0),
				int64(1_000),
				int64(0),
				int64(0),
				int64(21_000),
				int64(3),
				int64(3),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.TenantUsageSummary(t.Context(), "acc_owner", "tenant_hybrid", httpapi.TenantUsageSummaryRange90d, "", "")
	if err != nil {
		t.Fatalf("TenantUsageSummary returned error: %v", err)
	}
	if len(db.lastSupplementalBucketArgs) != 6 {
		t.Fatalf("expected supplemental SQL rollup query for pre-bucket days, got %#v", db.lastSupplementalBucketArgs)
	}
	sinceArg := db.lastSupplementalBucketArgs[2].(pgtype.Timestamptz)
	untilArg := db.lastSupplementalBucketArgs[3].(pgtype.Timestamptz)
	if !sinceArg.Valid || !sinceArg.Time.UTC().Equal(wantSinceHeatmap) {
		t.Fatalf("supplemental since = %v, want %v", sinceArg.Time, wantSinceHeatmap)
	}
	if !untilArg.Valid || !untilArg.Time.UTC().Equal(dayRecentBucket) {
		t.Fatalf("supplemental until = %v, want earliestBucketDay %v", untilArg.Time, dayRecentBucket)
	}
	// 90d KPIs must reflect only dayRecentBucket (52,000 tokens, 2 runs).
	if got.Kpi.TotalTokens != 52_000 || got.Kpi.TotalRuns != 2 {
		t.Fatalf("90d KPIs = %+v, want 52000 tokens / 2 runs", got.Kpi)
	}
	if got.ActivityHeatmap == nil || len(*got.ActivityHeatmap) != agentruntimestate.TenantUsageHeatmapDays {
		t.Fatalf("unexpected heatmap len: %v", got.ActivityHeatmap)
	}
	key150 := dayHistorical150.Format("2006-01-02")
	var found150 bool
	for _, cell := range *got.ActivityHeatmap {
		if cell.Date == key150 {
			found150 = true
			if cell.Tokens != 21_000 || cell.Runs != 3 {
				t.Fatalf("150d-ago heatmap cell = %+v, want 21000 tokens / 3 runs", cell)
			}
		}
	}
	if !found150 {
		t.Fatalf("missing 150d-ago day %s in heatmap", key150)
	}
}

func TestTenantUsageSummaryOver5000RunsSwitchesToUncappedSQLRollup(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	dayOld250 := today.AddDate(0, 0, -250)

	// Simulate hitting the 5000-row cap on ListTenantUsageRunsForAccount.
	cappedRuns := make([][]any, tenantUsageRawRunsLimit)
	for i := range cappedRuns {
		cappedRuns[i] = []any{
			fmt.Sprintf("run_%d", i),
			"actor_a",
			"Another Me",
			"room_1",
			"claude",
			"claude-sonnet-4-6",
			"succeeded",
			[]byte(`{"op_1":[{"model":"claude-sonnet-4-6","provider":"anthropic","input":10,"output":5}]}`),
			[]byte(`{}`),
			pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			pgtype.Timestamptz{Time: now, Valid: true},
			pgtype.Timestamptz{Time: now, Valid: true},
		}
	}

	db := &roomContextTelemetryFakeDB{
		tenantUsageRows: cappedRuns,
		tenantSupplementalBucketRows: [][]any{
			{
				pgtype.Date{Time: today, Valid: true},
				"actor_a",
				"Another Me",
				"room_1",
				"chat",
				"anthropic",
				"claude-sonnet-4-6",
				"claude",
				"claude-sonnet-4-6",
				int64(50_000),
				int64(0),
				int64(0),
				int64(25_000),
				int64(0),
				int64(0),
				int64(75_000),
				int64(5000),
				int64(5000),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
			{
				pgtype.Date{Time: dayOld250, Valid: true},
				"actor_a",
				"Another Me",
				"room_1",
				"chat",
				"anthropic",
				"claude-sonnet-4-6",
				"claude",
				"claude-sonnet-4-6",
				int64(10_000),
				int64(0),
				int64(0),
				int64(2_000),
				int64(0),
				int64(0),
				int64(12_000),
				int64(42),
				int64(42),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
		},
	}
	svc := &Service{queries: store.New(db)}

	got, err := svc.TenantUsageSummary(t.Context(), "acc_owner", "tenant_heavy", httpapi.TenantUsageSummaryRange7d, "", "")
	if err != nil {
		t.Fatalf("TenantUsageSummary(>5000 runs) returned error: %v", err)
	}
	if len(db.lastSupplementalBucketArgs) != 6 {
		t.Fatalf("expected uncapped SQL aggregation query when raw runs hit %d cap, got %#v", tenantUsageRawRunsLimit, db.lastSupplementalBucketArgs)
	}
	if got.Kpi.TotalRuns != 5000 || got.Kpi.TotalTokens != 75_000 {
		t.Fatalf("7d KPIs = %+v, want 5000 runs / 75000 tokens", got.Kpi)
	}
	key250 := dayOld250.Format("2006-01-02")
	var found250 bool
	for _, cell := range *got.ActivityHeatmap {
		if cell.Date == key250 {
			found250 = true
			if cell.Tokens != 12_000 || cell.Runs != 42 {
				t.Fatalf("250d-ago heatmap cell = %+v, want 12000 tokens / 42 runs", cell)
			}
		}
	}
	if !found250 {
		t.Fatalf("250d-ago day %s was truncated into a blank cell", key250)
	}
}

func TestTenantUsageSummaryLocalExtgwMagpieOnBackfillAnd5000Cap(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	dayRecent := today.AddDate(0, 0, -5)
	dayOld150 := today.AddDate(0, 0, -150)

	// 1. >90-day supplemental backfill path with extgw-magpie/omlx and extgw-magpie/ollama.
	dbBackfill := &roomContextTelemetryFakeDB{
		tenantBucketRows: [][]any{
			{
				pgtype.Date{Time: dayRecent, Valid: true},
				"actor_local",
				"Local Agent",
				"room_1",
				"chat",
				"extgw-magpie",
				"extgw-magpie/omlx/qwen3-32b",
				"pi",
				"extgw-magpie/omlx/qwen3-32b",
				int64(80_000),
				int64(0),
				int64(0),
				int64(20_000),
				int64(0),
				int64(100_000),
				int64(0),
				int64(2),
				int64(2),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
		},
		tenantSupplementalBucketRows: [][]any{
			{
				pgtype.Date{Time: dayOld150, Valid: true},
				"actor_local",
				"Local Agent",
				"room_1",
				"chat",
				"extgw-magpie",
				"extgw-magpie/ollama/llama3",
				"pi",
				"extgw-magpie/ollama/llama3",
				int64(60_000),
				int64(0),
				int64(0),
				int64(15_000),
				int64(0),
				int64(75_000),
				int64(0),
				int64(1),
				int64(1),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
		},
	}
	svcBackfill := &Service{queries: store.New(dbBackfill)}
	gotBackfill, err := svcBackfill.TenantUsageSummary(t.Context(), "acc_owner", "tenant_local_backfill", httpapi.TenantUsageSummaryRange90d, "", "")
	if err != nil {
		t.Fatalf("TenantUsageSummary(backfill) error: %v", err)
	}
	if gotBackfill.Kpi.EstimatedCloudCostUsd != 0 || gotBackfill.Kpi.CloudTokens != 0 || gotBackfill.Kpi.LocalTokens != 100_000 {
		t.Fatalf("expected $0 cloud cost and 100000 local tokens on extgw-magpie/omlx, got %+v", gotBackfill.Kpi)
	}
	key150 := dayOld150.Format("2006-01-02")
	for _, cell := range *gotBackfill.ActivityHeatmap {
		if cell.Date == key150 && (cell.Tokens != 75_000 || cell.EstimatedCostUsd != 0) {
			t.Fatalf("150d-ago extgw-magpie/ollama cell = %+v, want 75000 tokens and $0 cloud cost", cell)
		}
	}

	// Verify the SQL rollup query text actually classifies extgw-magpie local prefixes
	// and excludes queued/running runs from completed run_count (parity with 00976).
	if !strings.Contains(dbBackfill.lastSupplementalBucketSQL, "extgw-magpie/omlx/%") ||
		!strings.Contains(dbBackfill.lastSupplementalBucketSQL, "extgw-magpie/ollama/%") ||
		!strings.Contains(dbBackfill.lastSupplementalBucketSQL, "extgw-magpie/lmstudio/%") {
		t.Fatalf("ListTenantUsageDailyBucketsFromRunsForAccount SQL missing extgw-magpie local prefixes")
	}
	if !strings.Contains(dbBackfill.lastSupplementalBucketSQL, "status IN ('succeeded', 'failed', 'canceled')") {
		t.Fatalf("ListTenantUsageDailyBucketsFromRunsForAccount SQL must exclude queued/running from completed run counts")
	}

	// 2. >5000-row rollup path with extgw-magpie/omlx and extgw-magpie/ollama.
	cappedRuns := make([][]any, tenantUsageRawRunsLimit)
	for i := range cappedRuns {
		cappedRuns[i] = []any{
			fmt.Sprintf("run_local_%d", i),
			"actor_local",
			"Local Agent",
			"room_1",
			"pi",
			"extgw-magpie/omlx/qwen3-32b",
			"succeeded",
			[]byte(`{"op_1":[{"model":"extgw-magpie/omlx/qwen3-32b","provider":"extgw-magpie","input":10,"output":5}]}`),
			[]byte(`{}`),
			pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
			pgtype.Timestamptz{Time: now, Valid: true},
			pgtype.Timestamptz{Time: now, Valid: true},
		}
	}
	dbHeavy := &roomContextTelemetryFakeDB{
		tenantUsageRows: cappedRuns,
		tenantSupplementalBucketRows: [][]any{
			{
				pgtype.Date{Time: today, Valid: true},
				"actor_local",
				"Local Agent",
				"room_1",
				"chat",
				"extgw-magpie",
				"extgw-magpie/omlx/qwen3-32b",
				"pi",
				"extgw-magpie/omlx/qwen3-32b",
				int64(40_000),
				int64(0),
				int64(0),
				int64(10_000),
				int64(0),
				int64(50_000),
				int64(0),
				int64(5000),
				int64(5000),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
			{
				pgtype.Date{Time: dayOld150, Valid: true},
				"actor_local",
				"Local Agent",
				"room_1",
				"chat",
				"extgw-magpie",
				"extgw-magpie/ollama/llama3",
				"pi",
				"extgw-magpie/ollama/llama3",
				int64(30_000),
				int64(0),
				int64(0),
				int64(10_000),
				int64(0),
				int64(40_000),
				int64(0),
				int64(12),
				int64(12),
				int64(0),
				int64(0),
				int64(0),
				int64(0),
			},
		},
	}
	svcHeavy := &Service{queries: store.New(dbHeavy)}
	gotHeavy, err := svcHeavy.TenantUsageSummary(t.Context(), "acc_owner", "tenant_local_heavy", httpapi.TenantUsageSummaryRange7d, "", "")
	if err != nil {
		t.Fatalf("TenantUsageSummary(>5000 local) error: %v", err)
	}
	if gotHeavy.Kpi.EstimatedCloudCostUsd != 0 || gotHeavy.Kpi.CloudTokens != 0 || gotHeavy.Kpi.LocalTokens != 50_000 {
		t.Fatalf("expected $0 cloud cost on >5000-row extgw-magpie/omlx rollup, got %+v", gotHeavy.Kpi)
	}
	for _, cell := range *gotHeavy.ActivityHeatmap {
		if cell.Date == key150 && (cell.Tokens != 40_000 || cell.EstimatedCostUsd != 0) {
			t.Fatalf("150d-ago >5000-row extgw-magpie/ollama cell = %+v, want 40000 tokens and $0 cloud cost", cell)
		}
	}
}
