package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// legacyListOwnerActivityDatesSinceSQL preserves the pre-optimization query
// verbatim as a dual-track oracle for semantic parity and PG17 workload checks.
const legacyListOwnerActivityDatesSinceSQL = `
SELECT activity_date::date AS activity_date, count(*)::bigint AS event_count
FROM (
    SELECT note_date AS activity_date
    FROM public.pocket_notes
    WHERE tenant_id = $1::text
      AND owner_actor_id = $2::text
      AND hidden_at IS NULL
      AND note_date >= $3::date
    UNION ALL
    SELECT (updated_at AT TIME ZONE 'UTC')::date AS activity_date
    FROM public.work_items
    WHERE tenant_id = $1::text
      AND created_by_actor_id = $2::text
      AND archived_at IS NULL
      AND updated_at >= $4::timestamptz
    UNION ALL
    SELECT source_date AS activity_date
    FROM memory_index.tracking_items
    WHERE tenant_id = $1::text
      AND owner_actor_id = $2::text
      AND source_date >= $3::date
    UNION ALL
    SELECT (capture.created_at AT TIME ZONE 'UTC')::date AS activity_date
    FROM public.capture_sessions capture
    JOIN public.rooms room
      ON room.id = capture.room_id
     AND room.tenant_id = capture.tenant_id
     AND room.deleted_at IS NULL
    JOIN public.room_members membership
      ON membership.tenant_id = capture.tenant_id
     AND membership.room_id = public.collaboration_membership_room_id(capture.room_id)
     AND membership.actor_id = $2::text
    WHERE capture.tenant_id = $1::text
      AND capture.status = 'finalized'
      AND capture.hidden_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.hidden_meetings hidden
          WHERE hidden.tenant_id = capture.tenant_id
            AND hidden.owner_actor_id = $2::text
            AND hidden.capture_session_id = capture.id
      )
      AND capture.created_at >= $4::timestamptz
) events
GROUP BY activity_date
ORDER BY activity_date ASC`

type laDayCount struct {
	Date  string
	Count int64
}

type laQueryArgs struct {
	TenantID     pgtype.Text
	OwnerActorID pgtype.Text
	SinceDate    pgtype.Date
	SinceAt      pgtype.Timestamptz
}

type laNoopDB struct{}

func (laNoopDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("noop capture")
}

func (laNoopDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("noop capture")
}

func (laNoopDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return nil
}

func laCaptureLiveSQL(t *testing.T) string {
	t.Helper()
	capDB := &hrCaptureDB{db: laNoopDB{}}
	_, _ = store.New(capDB).ListOwnerActivityDatesSince(t.Context(), store.ListOwnerActivityDatesSinceParams{
		TenantID:     "t_probe",
		OwnerActorID: "u_probe",
		SinceDate:    laDate(t, "2026-10-01"),
		SinceAt:      laTimestamptz(t, "2026-10-01T00:00:00Z"),
	})
	if strings.TrimSpace(capDB.lastSQL) == "" {
		t.Fatal("failed to capture live ListOwnerActivityDatesSince SQL")
	}
	return capDB.lastSQL
}

func laText(s string) pgtype.Text {
	return pgtype.Text{String: s, Valid: true}
}

func laDate(t *testing.T, iso string) pgtype.Date {
	t.Helper()
	parsed, err := time.Parse("2006-01-02", iso)
	if err != nil {
		t.Fatalf("parse date %q: %v", iso, err)
	}
	return pgtype.Date{Time: parsed.UTC(), Valid: true}
}

func laTimestamptz(t *testing.T, rfc3339 string) pgtype.Timestamptz {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339Nano, rfc3339)
	if err != nil {
		t.Fatalf("parse timestamptz %q: %v", rfc3339, err)
	}
	return pgtype.Timestamptz{Time: parsed, Valid: true}
}

func laFormatPGArg(v any) (string, error) {
	switch x := v.(type) {
	case pgtype.Text:
		if !x.Valid {
			return "NULL::text", nil
		}
		return quoteLiteral(x.String), nil
	case pgtype.Date:
		if !x.Valid {
			return "NULL::date", nil
		}
		return "date " + quoteLiteral(x.Time.UTC().Format("2006-01-02")), nil
	default:
		return hrFormatPGArg(v)
	}
}

func laFormatArgList(a laQueryArgs) (string, error) {
	vals := []any{a.TenantID, a.OwnerActorID, a.SinceDate, a.SinceAt}
	out := make([]string, len(vals))
	for i, v := range vals {
		lit, err := laFormatPGArg(v)
		if err != nil {
			return "", err
		}
		out[i] = lit
	}
	return strings.Join(out, ", "), nil
}

func laToDayCounts(rows []store.ListOwnerActivityDatesSinceRow) ([]laDayCount, error) {
	out := make([]laDayCount, len(rows))
	for i, r := range rows {
		if !r.ActivityDate.Valid {
			return nil, fmt.Errorf("row[%d] has NULL activity_date", i)
		}
		out[i] = laDayCount{
			Date:  r.ActivityDate.Time.UTC().Format("2006-01-02"),
			Count: r.EventCount,
		}
		if i > 0 && out[i].Date <= out[i-1].Date {
			return nil, fmt.Errorf("activity_date not strictly ascending at row[%d]: prev=%s cur=%s", i, out[i-1].Date, out[i].Date)
		}
	}
	return out, nil
}

func laDiffDayCounts(got, want []laDayCount) string {
	if reflect.DeepEqual(got, want) {
		return ""
	}
	return fmt.Sprintf("got=%v want=%v", got, want)
}

func laExecPreparedRows(
	ctx context.Context,
	conn *pgxpool.Conn,
	stmtName string,
	args laQueryArgs,
) ([]laDayCount, error) {
	litArgs, err := laFormatArgList(args)
	if err != nil {
		return nil, err
	}
	rows, err := conn.Query(ctx, fmt.Sprintf("EXECUTE %s(%s)", stmtName, litArgs), pgx.QueryExecModeSimpleProtocol)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var raw []store.ListOwnerActivityDatesSinceRow
	for rows.Next() {
		var r store.ListOwnerActivityDatesSinceRow
		if err := rows.Scan(&r.ActivityDate, &r.EventCount); err != nil {
			return nil, err
		}
		raw = append(raw, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return laToDayCounts(raw)
}

func laPreparedCounts(ctx context.Context, conn *pgxpool.Conn, stmtName string) (int64, int64, error) {
	var gen, cus int64
	sql := fmt.Sprintf("SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = %s", quoteLiteral(stmtName))
	err := conn.QueryRow(ctx, sql, pgx.QueryExecModeSimpleProtocol).Scan(&gen, &cus)
	return gen, cus, err
}

type laExplainNode struct {
	RelationName              string          `json:"Relation Name"`
	ActualRows                *float64        `json:"Actual Rows"`
	ActualLoops               *float64        `json:"Actual Loops"`
	RowsRemovedByFilter       *float64        `json:"Rows Removed by Filter"`
	RowsRemovedByIndexRecheck *float64        `json:"Rows Removed by Index Recheck"`
	RowsRemovedByJoinFilter   *float64        `json:"Rows Removed by Join Filter"`
	SharedHitBlks             *int64          `json:"Shared Hit Blocks"`
	SharedReadBlks            *int64          `json:"Shared Read Blocks"`
	TempWrittenBlks           *int64          `json:"Temp Written Blocks"`
	Plans                     []laExplainNode `json:"Plans"`
}

type laExplainEnvelope struct {
	Plan *laExplainNode `json:"Plan"`
}

type laPlanMetrics struct {
	SharedBlocks     int64
	TempWritten      int64
	CaptureScanLoops float64
	CaptureRowVisits float64
	CallsLegacyFn    bool
}

type laPlanBudget struct {
	MaxSharedBlocks  int64
	MaxCaptureVisits float64
	MaxCaptureLoops  float64
}

func laNonNegFloatOpt(p *float64, field string) (float64, error) {
	if p == nil {
		return 0, nil
	}
	if math.IsNaN(*p) || math.IsInf(*p, 0) || *p < 0 {
		return 0, fmt.Errorf("invalid %s=%v", field, *p)
	}
	return *p, nil
}

func laNonNegIntOpt(p *int64, field string) (int64, error) {
	if p == nil {
		return 0, nil
	}
	if *p < 0 {
		return 0, fmt.Errorf("invalid %s=%d", field, *p)
	}
	return *p, nil
}

func laCollectCaptureWork(node laExplainNode, loopsOut, visitsOut *float64) error {
	if node.RelationName == "capture_sessions" {
		if node.ActualLoops == nil {
			return errors.New("capture_sessions plan node missing Actual Loops")
		}
		loops, err := laNonNegFloatOpt(node.ActualLoops, "capture_sessions Actual Loops")
		if err != nil {
			return err
		}
		if loops > 0 {
			if node.ActualRows == nil {
				return errors.New("executed capture_sessions plan node missing Actual Rows")
			}
			rows, err := laNonNegFloatOpt(node.ActualRows, "capture_sessions Actual Rows")
			if err != nil {
				return err
			}
			remFilter, err := laNonNegFloatOpt(node.RowsRemovedByFilter, "Rows Removed by Filter")
			if err != nil {
				return err
			}
			remRecheck, err := laNonNegFloatOpt(node.RowsRemovedByIndexRecheck, "Rows Removed by Index Recheck")
			if err != nil {
				return err
			}
			remJoin, err := laNonNegFloatOpt(node.RowsRemovedByJoinFilter, "Rows Removed by Join Filter")
			if err != nil {
				return err
			}
			*loopsOut += loops
			*visitsOut += (rows + remFilter + remRecheck + remJoin) * loops
		}
	}
	for _, child := range node.Plans {
		if err := laCollectCaptureWork(child, loopsOut, visitsOut); err != nil {
			return err
		}
	}
	return nil
}

// laParseExplainJSON extracts root-only inclusive buffer/spill totals (avoiding
// parent-child double counting) and capture_sessions scan workload without
// binding to node type names.
func laParseExplainJSON(raw []byte) (laPlanMetrics, error) {
	var envelopes []laExplainEnvelope
	if err := json.Unmarshal(raw, &envelopes); err != nil {
		return laPlanMetrics{}, fmt.Errorf("decode explain json: %w", err)
	}
	if len(envelopes) == 0 || envelopes[0].Plan == nil {
		return laPlanMetrics{}, errors.New("decode explain json: empty plan")
	}
	root := envelopes[0].Plan
	if root.ActualLoops == nil {
		return laPlanMetrics{}, errors.New("explain root missing ANALYZE field Actual Loops")
	}
	if _, err := laNonNegFloatOpt(root.ActualLoops, "root Actual Loops"); err != nil {
		return laPlanMetrics{}, err
	}
	if root.SharedHitBlks == nil && root.SharedReadBlks == nil {
		return laPlanMetrics{}, errors.New("explain root missing BUFFERS fields")
	}
	shHit, err := laNonNegIntOpt(root.SharedHitBlks, "root Shared Hit Blocks")
	if err != nil {
		return laPlanMetrics{}, err
	}
	shRead, err := laNonNegIntOpt(root.SharedReadBlks, "root Shared Read Blocks")
	if err != nil {
		return laPlanMetrics{}, err
	}
	tempWritten, err := laNonNegIntOpt(root.TempWrittenBlks, "root Temp Written Blocks")
	if err != nil {
		return laPlanMetrics{}, err
	}
	var capLoops, capVisits float64
	if err := laCollectCaptureWork(*root, &capLoops, &capVisits); err != nil {
		return laPlanMetrics{}, err
	}
	return laPlanMetrics{
		SharedBlocks:     shHit + shRead,
		TempWritten:      tempWritten,
		CaptureScanLoops: capLoops,
		CaptureRowVisits: capVisits,
		CallsLegacyFn:    strings.Contains(string(raw), "collaboration_membership_room_id"),
	}, nil
}

func laCheckPlanBudget(m laPlanMetrics, b laPlanBudget) error {
	if m.CallsLegacyFn {
		return errors.New("plan still calls collaboration_membership_room_id")
	}
	if m.TempWritten != 0 {
		return fmt.Errorf("plan spilled %d temp blocks", m.TempWritten)
	}
	if b.MaxSharedBlocks > 0 && m.SharedBlocks > b.MaxSharedBlocks {
		return fmt.Errorf("shared blocks=%d > budget %d", m.SharedBlocks, b.MaxSharedBlocks)
	}
	if b.MaxCaptureVisits > 0 && m.CaptureRowVisits > b.MaxCaptureVisits {
		return fmt.Errorf("capture row visits=%.0f > budget %.0f", m.CaptureRowVisits, b.MaxCaptureVisits)
	}
	if b.MaxCaptureLoops > 0 && m.CaptureScanLoops > b.MaxCaptureLoops {
		return fmt.Errorf("capture scan loops=%.0f > budget %.0f", m.CaptureScanLoops, b.MaxCaptureLoops)
	}
	return nil
}

type laExplainResult struct {
	laPlanMetrics
	GenericPlans int64
	CustomPlans  int64
}

func laExplainPrepared(
	ctx context.Context,
	conn *pgxpool.Conn,
	mode string,
	stmtName string,
	querySQL string,
	args laQueryArgs,
	warmupRuns int,
	extraGUCs []string,
) (laExplainResult, error) {
	if _, err := conn.Exec(ctx, "SET TIME ZONE 'UTC'", pgx.QueryExecModeSimpleProtocol); err != nil {
		return laExplainResult{}, err
	}
	for _, guc := range extraGUCs {
		if _, err := conn.Exec(ctx, guc, pgx.QueryExecModeSimpleProtocol); err != nil {
			return laExplainResult{}, fmt.Errorf("apply %q: %w", guc, err)
		}
	}
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
		return laExplainResult{}, fmt.Errorf("set plan_cache_mode=%s: %w", mode, err)
	}
	prepSQL := fmt.Sprintf("PREPARE %s(text, text, date, timestamptz) AS %s", stmtName, querySQL)
	if _, err := conn.Exec(ctx, prepSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		return laExplainResult{}, fmt.Errorf("prepare %s: %w", stmtName, err)
	}
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol)
		_, _ = conn.Exec(ctx, "RESET work_mem; RESET hash_mem_multiplier; RESET plan_cache_mode", pgx.QueryExecModeSimpleProtocol)
	}()

	litArgs, err := laFormatArgList(args)
	if err != nil {
		return laExplainResult{}, err
	}
	execPlain := fmt.Sprintf("EXECUTE %s(%s)", stmtName, litArgs)
	for i := 0; i < warmupRuns; i++ {
		if _, err := conn.Exec(ctx, execPlain, pgx.QueryExecModeSimpleProtocol); err != nil {
			return laExplainResult{}, fmt.Errorf("warmup %d %s (%s): %w", i+1, stmtName, mode, err)
		}
	}
	var raw []byte
	execExplain := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)", stmtName, litArgs)
	if err := conn.QueryRow(ctx, execExplain, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		return laExplainResult{}, fmt.Errorf("explain %s (%s): %w", stmtName, mode, err)
	}
	metrics, err := laParseExplainJSON(raw)
	if err != nil {
		return laExplainResult{}, fmt.Errorf("parse explain %s (%s): %w", stmtName, mode, err)
	}
	gen, cus, err := laPreparedCounts(ctx, conn, stmtName)
	if err != nil {
		return laExplainResult{}, fmt.Errorf("read pg_prepared_statements for %s: %w", stmtName, err)
	}
	return laExplainResult{
		laPlanMetrics: metrics,
		GenericPlans:  gen,
		CustomPlans:   cus,
	}, nil
}

// TestListOwnerActivityDatesSinceQueryShapeAndSignature always runs (even when
// TEST_DATABASE_URL is unset) to lock sqlc Go signatures and prevent reintroducing
// per-row collaboration_membership_room_id evaluation.
func TestListOwnerActivityDatesSinceQueryShapeAndSignature(t *testing.T) {
	paramsType := reflect.TypeOf(store.ListOwnerActivityDatesSinceParams{})
	wantParams := []struct {
		name string
		typ  reflect.Type
	}{
		{"TenantID", reflect.TypeOf("")},
		{"OwnerActorID", reflect.TypeOf("")},
		{"SinceDate", reflect.TypeOf(pgtype.Date{})},
		{"SinceAt", reflect.TypeOf(pgtype.Timestamptz{})},
	}
	if paramsType.NumField() != len(wantParams) {
		t.Fatalf("ListOwnerActivityDatesSinceParams field count=%d, want %d", paramsType.NumField(), len(wantParams))
	}
	for i, w := range wantParams {
		f := paramsType.Field(i)
		if f.Name != w.name || f.Type != w.typ {
			t.Fatalf("ListOwnerActivityDatesSinceParams[%d] = (%s %v), want (%s %v)", i, f.Name, f.Type, w.name, w.typ)
		}
	}

	rowType := reflect.TypeOf(store.ListOwnerActivityDatesSinceRow{})
	if rowType.NumField() != 2 ||
		rowType.Field(0).Name != "ActivityDate" || rowType.Field(0).Type != reflect.TypeOf(pgtype.Date{}) ||
		rowType.Field(1).Name != "EventCount" || rowType.Field(1).Type != reflect.TypeOf(int64(0)) {
		t.Fatalf("ListOwnerActivityDatesSinceRow signature drift: %v", rowType)
	}

	checkSig := func(func(context.Context, store.ListOwnerActivityDatesSinceParams) ([]store.ListOwnerActivityDatesSinceRow, error)) {
	}
	checkSig((*store.Queries)(nil).ListOwnerActivityDatesSince)

	liveSQL := laCaptureLiveSQL(t)
	if strings.Contains(liveSQL, "collaboration_membership_room_id") {
		t.Fatalf("ListOwnerActivityDatesSince must not invoke collaboration_membership_room_id; got:\n%s", liveSQL)
	}
	for _, wantFrag := range []string{"member_rooms AS MATERIALIZED", "accessible_capture_rooms", "public.hidden_meetings"} {
		if !strings.Contains(liveSQL, wantFrag) {
			t.Fatalf("ListOwnerActivityDatesSince missing expected clause %q", wantFrag)
		}
	}
}

// TestListOwnerActivityDatesSinceExplainMetrics always runs (even when
// TEST_DATABASE_URL is unset) to prove root-only inclusive spill/buffer
// accounting, missing-field rejection, and capture workload guardrails.
func TestListOwnerActivityDatesSinceExplainMetrics(t *testing.T) {
	fanoutBudget := laPlanBudget{
		MaxSharedBlocks:  3500,
		MaxCaptureVisits: 13500,
		MaxCaptureLoops:  1200,
	}

	validCases := []struct {
		name       string
		json       string
		wantBlocks int64
		wantTemp   int64
		wantLoops  float64
		wantVisits float64
	}{
		{
			name: "single_hash_scan_omitted_temp",
			json: `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":301,"Shared Read Blocks":0,"Plans":[` +
				`{"Relation Name":"capture_sessions","Actual Loops":1,"Actual Rows":0,"Rows Removed by Filter":12000,"Shared Hit Blocks":300}]}}]`,
			wantBlocks: 301, wantTemp: 0, wantLoops: 1, wantVisits: 12000,
		},
		{
			name: "bounded_empty_index_probes",
			json: `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":1950,"Shared Read Blocks":50,"Temp Written Blocks":0,"Plans":[` +
				`{"Relation Name":"capture_sessions","Actual Loops":600,"Actual Rows":0,"Shared Hit Blocks":1800}]}}]`,
			wantBlocks: 2000, wantTemp: 0, wantLoops: 600, wantVisits: 0,
		},
		{
			name: "unexecuted_node_ignored_and_fractional_avg",
			json: `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":612,"Shared Read Blocks":0,"Temp Written Blocks":0,"Plans":[` +
				`{"Relation Name":"capture_sessions","Actual Loops":0,"Actual Rows":12000},` +
				`{"Relation Name":"capture_sessions","Actual Loops":45,"Actual Rows":14.4,"Rows Removed by Index Recheck":0.6}]}}]`,
			wantBlocks: 612, wantTemp: 0, wantLoops: 45, wantVisits: 675,
		},
	}
	for _, tc := range validCases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			m, err := laParseExplainJSON([]byte(tc.json))
			if err != nil {
				t.Fatalf("unexpected parse error: %v", err)
			}
			if m.SharedBlocks != tc.wantBlocks || m.TempWritten != tc.wantTemp ||
				m.CaptureScanLoops != tc.wantLoops || m.CaptureRowVisits != tc.wantVisits {
				t.Fatalf("metrics=%+v, want blocks=%d temp=%d loops=%.0f visits=%.0f",
					m, tc.wantBlocks, tc.wantTemp, tc.wantLoops, tc.wantVisits)
			}
			if err := laCheckPlanBudget(m, fanoutBudget); err != nil {
				t.Fatalf("valid plan unexpectedly rejected: %v", err)
			}
		})
	}

	t.Run("inclusive_root_no_double_count", func(t *testing.T) {
		raw := `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":300,"Shared Read Blocks":10,"Temp Written Blocks":12,"Plans":[` +
			`{"Actual Loops":1,"Shared Hit Blocks":300,"Shared Read Blocks":10,"Temp Written Blocks":12,"Plans":[` +
			`{"Relation Name":"capture_sessions","Actual Loops":1,"Actual Rows":10,"Shared Hit Blocks":100,"Temp Written Blocks":0}]}]}}]`
		m, err := laParseExplainJSON([]byte(raw))
		if err != nil {
			t.Fatalf("unexpected parse error: %v", err)
		}
		if m.TempWritten != 12 {
			t.Fatalf("inclusive root TempWritten=%d, want 12 (must not double-count child)", m.TempWritten)
		}
		if m.SharedBlocks != 310 {
			t.Fatalf("inclusive root SharedBlocks=%d, want 310 (must not double-count child)", m.SharedBlocks)
		}
		if err := laCheckPlanBudget(m, fanoutBudget); err == nil || !strings.Contains(err.Error(), "spilled 12") {
			t.Fatalf("expected spill rejection for 12 blocks, got: %v", err)
		}
	})

	rejectCases := []struct {
		name    string
		json    string
		wantSub string
	}{
		{
			name: "repeated_full_scan_zero_spill",
			json: `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":600,"Shared Read Blocks":0,"Temp Written Blocks":0,"Plans":[` +
				`{"Relation Name":"capture_sessions","Actual Loops":2,"Actual Rows":0,"Rows Removed by Filter":12000}]}}]`,
			wantSub: "capture row visits=24000",
		},
		{
			name: "runaway_empty_probes_zero_visits",
			json: `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":300,"Shared Read Blocks":0,"Temp Written Blocks":0,"Plans":[` +
				`{"Relation Name":"capture_sessions","Actual Loops":2000,"Actual Rows":0}]}}]`,
			wantSub: "capture scan loops=2000",
		},
		{
			name: "shared_blocks_over_budget",
			json: `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":3600,"Shared Read Blocks":0,"Temp Written Blocks":0,"Plans":[` +
				`{"Relation Name":"capture_sessions","Actual Loops":1,"Actual Rows":0}]}}]`,
			wantSub: "shared blocks=3600",
		},
	}
	for _, tc := range rejectCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			m, err := laParseExplainJSON([]byte(tc.json))
			if err != nil {
				t.Fatalf("unexpected parse error: %v", err)
			}
			err = laCheckPlanBudget(m, fanoutBudget)
			if err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("expected budget error containing %q, got: %v", tc.wantSub, err)
			}
		})
	}

	missingFieldCases := []struct {
		name string
		json string
	}{
		{"missing_buffers", `[{"Plan":{"Actual Loops":1}}]`},
		{"missing_root_loops", `[{"Plan":{"Shared Hit Blocks":10}}]`},
		{"missing_capture_loops", `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":10,"Plans":[{"Relation Name":"capture_sessions","Actual Rows":0}]}}]`},
		{"missing_capture_rows", `[{"Plan":{"Actual Loops":1,"Shared Hit Blocks":10,"Plans":[{"Relation Name":"capture_sessions","Actual Loops":1}]}}]`},
	}
	for _, tc := range missingFieldCases {
		t.Run("missing/"+tc.name, func(t *testing.T) {
			if _, err := laParseExplainJSON([]byte(tc.json)); err == nil {
				t.Fatalf("expected parse error for %s, got nil", tc.name)
			}
		})
	}
}

func TestListOwnerActivityDatesSinceParityPostgres(t *testing.T) {
	pool := hrSetupIsolatedPool(t, "la_activity_parity")
	ctx := t.Context()
	liveSQL := laCaptureLiveSQL(t)

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	// 1. Empty migrated database parity across plan modes and session timezones.
	emptyCases := []struct {
		name string
		args laQueryArgs
	}{
		{"empty_valid", laQueryArgs{laText("t1"), laText("act_t1_u1"), laDate(t, "2026-10-01"), laTimestamptz(t, "2026-10-01T00:00:00Z")}},
		{"empty_null_dates", laQueryArgs{laText("t1"), laText("act_t1_u1"), pgtype.Date{}, pgtype.Timestamptz{}}},
	}
	for _, tz := range []string{"UTC", "Asia/Shanghai"} {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan", "auto"} {
			if _, err := conn.Exec(ctx, "SET TIME ZONE "+quoteLiteral(tz)+"; SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("set tz=%s mode=%s: %v", tz, mode, err)
			}
			if _, err := conn.Exec(ctx, "PREPARE la_empty_live(text, text, date, timestamptz) AS "+liveSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("prepare empty live: %v", err)
			}
			if _, err := conn.Exec(ctx, "PREPARE la_empty_leg(text, text, date, timestamptz) AS "+legacyListOwnerActivityDatesSinceSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("prepare empty legacy: %v", err)
			}
			for _, tc := range emptyCases {
				got, err := laExecPreparedRows(ctx, conn, "la_empty_live", tc.args)
				if err != nil {
					t.Fatalf("empty live %s (%s/%s): %v", tc.name, tz, mode, err)
				}
				leg, err := laExecPreparedRows(ctx, conn, "la_empty_leg", tc.args)
				if err != nil {
					t.Fatalf("empty legacy %s (%s/%s): %v", tc.name, tz, mode, err)
				}
				if len(got) != 0 || len(leg) != 0 {
					t.Fatalf("empty %s (%s/%s): got=%v leg=%v, want empty", tc.name, tz, mode, got, leg)
				}
			}
			_, _ = conn.Exec(ctx, "DEALLOCATE la_empty_live; DEALLOCATE la_empty_leg", pgx.QueryExecModeSimpleProtocol)
		}
	}

	// 2. Seed schema-legal semantic edge-case fixture covering every production
	// room/thread/membership/visibility/hidden/status/boundary/4-source rule.
	seedSQL := `
BEGIN;

INSERT INTO public.accounts (id, email, password_hash) VALUES
  ('acc_u1', 'u1@parity.test', 'h'),
  ('acc_u2', 'u2@parity.test', 'h'),
  ('acc_u3', 'u3@parity.test', 'h'),
  ('acc_u4', 'u4@parity.test', 'h'),
  ('acc_u5', 'u5@parity.test', 'h'),
  ('acc_t2', 't2@parity.test', 'h');

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('act_t1_u1', 't1', 'human', 'Main',       'acc_u1', NULL),
  ('act_t1_u2', 't1', 'human', 'CoMember',   'acc_u2', NULL),
  ('act_t1_u3', 't1', 'human', 'ChildOnly',  'acc_u3', NULL),
  ('act_t1_u4', 't1', 'human', 'ZeroRooms',  'acc_u4', NULL),
  ('act_t1_u5', 't1', 'human', 'Depth2User', 'acc_u5', NULL),
  ('act_t1_ag', 't1', 'agent', 'Agent',      NULL,     't1_ag'),
  ('act_t2_u1', 't2', 'human', 'T2Owner',    'acc_t2', NULL);

INSERT INTO public.agent_registrations (
  actor_id, tenant_id, agent_management_id, agent_type, status,
  instructions, runtime_model, computer_id, local_runtime_type, workspace_grant_id,
  represented_human_actor_id, user_artifact_owner_actor_id, created_by_actor_id, visibility_scope
) VALUES (
  'act_t1_ag', 't1', 'mgmt_t1_ag', 'anotherme', 'active',
  'parity', 'test-model', 'comp_1', 'pi', 'wg_1',
  'act_t1_u1', 'act_t1_u1', 'act_t1_u1', 'sponsor'
);

INSERT INTO public.rooms (
  id, tenant_id, name, created_by_actor_id,
  archived_at, archived_by_actor_id,
  deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id,
  direct_human_actor_id, direct_agent_actor_id
) VALUES
  ('r_standalone',   't1', 'Standalone',  'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_other_only',   't1', 'OtherOnly',   'act_t1_u2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_archived',     't1', 'Archived',    'act_t1_u1', '2026-11-01T00:00:00Z', 'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_del_started',  't1', 'DelStarted',  'act_t1_u1', NULL, NULL, '2026-11-01T00:00:00Z', 'act_t1_u1', NULL, NULL, NULL, NULL),
  ('r_deleted',      't1', 'SoftDeleted', 'act_t1_u1', NULL, NULL, '2026-11-01T00:00:00Z', 'act_t1_u1', '2026-11-02T00:00:00Z', 'act_t1_u1', NULL, NULL),
  ('r_direct',       't1', 'Direct',      'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, 'act_t1_u1', 'act_t1_ag'),
  ('r_left_del',     't1', 'LeftDelete',  'act_t1_u2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_left_state',   't1', 'LeftState',   'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_p_live',       't1', 'ParentLive',  'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_p_del',        't1', 'ParentDel',   'act_t1_u1', NULL, NULL, '2026-11-01T00:00:00Z', 'act_t1_u1', '2026-11-02T00:00:00Z', 'act_t1_u1', NULL, NULL),
  ('r_p_both',       't1', 'ParentBoth',  'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_p_left_state', 't1', 'ParentLeftS', 'act_t1_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_g_live',       't1', 'GrandLive',   'act_t1_u5', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_g_live2',      't1', 'GrandLive2',  'act_t1_u5', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_t2_main',      't2', 'T2Main',      'act_t2_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('r_t2_p',         't2', 'T2Parent',    'act_t2_u1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);

INSERT INTO public.rooms (
  id, tenant_id, name, created_by_actor_id,
  side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications
) VALUES
  ('r_side_std', 't1', 'SideStd', 'act_t1_u1', 'r_direct', 'standard', 'act_t1_u1', false, false),
  ('r_side_btw', 't1', 'SideBtw', 'act_t1_u1', 'r_direct', 'btw',      'act_t1_u1', true,  true);

INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES
  ('m_p_live_1',   't1', 'r_p_live',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_live_2',   't1', 'r_p_live',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_live_del', 't1', 'r_p_live',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_del_1',    't1', 'r_p_del',        'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_del_2',    't1', 'r_p_del',        'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_both_1',   't1', 'r_p_both',       'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_p_left_1',   't1', 'r_p_left_state', 'act_t1_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_g_live_1',   't1', 'r_g_live',       'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_g_live2_1',  't1', 'r_g_live2',      'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_t2_p_1',     't2', 'r_t2_p',         'act_t2_u1', 'root', '[{"type":"text","text":"root"}]'::jsonb);

INSERT INTO public.rooms (
  id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id,
  deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id
) VALUES
  ('r_th_live_1',      't1', 'ThLive1',     'act_t1_u1', 'r_p_live',       'm_p_live_1',   NULL, NULL, NULL, NULL),
  ('r_th_live_2',      't1', 'ThLive2',     'act_t1_u1', 'r_p_live',       'm_p_live_2',   NULL, NULL, NULL, NULL),
  ('r_th_deleted',     't1', 'ThDeleted',   'act_t1_u1', 'r_p_live',       'm_p_live_del', '2026-11-01T00:00:00Z', 'act_t1_u1', '2026-11-02T00:00:00Z', 'act_t1_u1'),
  ('r_th_under_del_1', 't1', 'ThUnderDel1', 'act_t1_u1', 'r_p_del',        'm_p_del_1',    NULL, NULL, NULL, NULL),
  ('r_th_under_del_2', 't1', 'ThUnderDel2', 'act_t1_u1', 'r_p_del',        'm_p_del_2',    NULL, NULL, NULL, NULL),
  ('r_th_both',        't1', 'ThBoth',      'act_t1_u1', 'r_p_both',       'm_p_both_1',   NULL, NULL, NULL, NULL),
  ('r_th_left_st',     't1', 'ThLeftState', 'act_t1_u1', 'r_p_left_state', 'm_p_left_1',   NULL, NULL, NULL, NULL),
  ('r_m_live',         't1', 'MidLive',     'act_t1_u5', 'r_g_live',       'm_g_live_1',   NULL, NULL, NULL, NULL),
  ('r_m_del',          't1', 'MidDel',      'act_t1_u5', 'r_g_live2',      'm_g_live2_1',  '2026-11-01T00:00:00Z', 'act_t1_u5', '2026-11-02T00:00:00Z', 'act_t1_u5'),
  ('r_t2_th',          't2', 'T2Thread',    'act_t2_u1', 'r_t2_p',         'm_t2_p_1',     NULL, NULL, NULL, NULL);

INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments) VALUES
  ('m_m_live_1', 't1', 'r_m_live', 'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb),
  ('m_m_del_1',  't1', 'r_m_del',  'act_t1_u5', 'root', '[{"type":"text","text":"root"}]'::jsonb);

INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id) VALUES
  ('r_l_live',       't1', 'LeafLive',     'act_t1_u5', 'r_m_live', 'm_m_live_1'),
  ('r_l_under_mdel', 't1', 'LeafUnderDel', 'act_t1_u5', 'r_m_del',  'm_m_del_1');

INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
  ('r_standalone',     't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_archived',       't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_del_started',    't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_deleted',        't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_direct',         't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_side_std',       't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_left_del',       't1', 'act_t1_u1', 'member', 'act_t1_u2'),
  ('r_left_state',     't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_p_live',         't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_p_del',          't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_th_under_del_2', 't1', 'act_t1_u1', 'member', 'act_t1_u1'),
  ('r_p_both',         't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_th_both',        't1', 'act_t1_u1', 'member', 'act_t1_u1'),
  ('r_p_left_state',   't1', 'act_t1_u1', 'owner',  'act_t1_u1'),
  ('r_standalone',     't1', 'act_t1_u2', 'member', 'act_t1_u1'),
  ('r_other_only',     't1', 'act_t1_u2', 'owner',  'act_t1_u2'),
  ('r_left_del',       't1', 'act_t1_u2', 'owner',  'act_t1_u2'),
  ('r_side_btw',       't1', 'act_t1_u2', 'member', 'act_t1_u1'),
  ('r_p_live',         't1', 'act_t1_u2', 'member', 'act_t1_u1'),
  ('r_m_live',         't1', 'act_t1_u2', 'member', 'act_t1_u5'),
  ('r_th_live_1',      't1', 'act_t1_u3', 'member', 'act_t1_u1'),
  ('r_th_under_del_2', 't1', 'act_t1_u3', 'member', 'act_t1_u1'),
  ('r_g_live',         't1', 'act_t1_u5', 'owner',  'act_t1_u5'),
  ('r_l_under_mdel',   't1', 'act_t1_u5', 'member', 'act_t1_u5'),
  ('r_t2_main',        't2', 'act_t2_u1', 'owner',  'act_t2_u1'),
  ('r_t2_p',           't2', 'act_t2_u1', 'owner',  'act_t2_u1');

DELETE FROM public.room_members WHERE room_id = 'r_left_del' AND actor_id = 'act_t1_u1';

INSERT INTO public.room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
SELECT m.room_id, m.actor_id, '2026-11-10T00:00:00Z', 5, m.membership_epoch_id
FROM public.room_members m
WHERE m.actor_id = 'act_t1_u1' AND m.room_id IN ('r_left_state', 'r_p_left_state');

INSERT INTO public.voice_sessions (
  id, tenant_id, room_id, created_by_actor_id, status, closed_at,
  provider_room_name, participant_identity, purpose
)
SELECT 'vs_' || r.id, r.tenant_id, r.id, r.created_by_actor_id, 'closed', '2026-10-01T00:00:00Z',
       'lk_' || r.id, 'p_' || r.id, 'chat_dictation'
FROM public.rooms r;

INSERT INTO public.capture_sessions (
  id, tenant_id, room_id, created_by_actor_id, status,
  created_at, updated_at, voice_session_id, requested_transcript_start_offset_ms, hidden_at
) VALUES
  ('cap_before_1us',     't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-09-30 23:59:59.999999+00', '2026-09-30 23:59:59.999999+00', 'vs_r_standalone',     0, NULL),
  ('cap_exact_since',    't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-01 00:00:00.000000+00', '2026-10-01 00:00:00.000000+00', 'vs_r_standalone',     0, NULL),
  ('cap_utc_late',       't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-01 23:59:59.999999+00', '2026-10-01 23:59:59.999999+00', 'vs_r_standalone',     0, NULL),
  ('cap_utc_next',       't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-02 00:00:00.000000+00', '2026-10-02 00:00:00.000000+00', 'vs_r_standalone',     0, NULL),
  ('cap_st_starting',    't1', 'r_standalone',     'act_t1_u1', 'starting',   '2026-10-03 10:00:00+00',        '2026-10-03 10:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_st_recording',   't1', 'r_archived',       'act_t1_u1', 'recording',  '2026-10-03 11:00:00+00',        '2026-10-03 11:00:00+00',        'vs_r_archived',       0, NULL),
  ('cap_st_finalizing',  't1', 'r_del_started',    'act_t1_u1', 'finalizing', '2026-10-03 12:00:00+00',        '2026-10-03 12:00:00+00',        'vs_r_del_started',    0, NULL),
  ('cap_st_recovering',  't1', 'r_standalone',     'act_t1_u1', 'recovering', '2026-10-03 13:00:00+00',        '2026-10-03 13:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_st_failed',      't1', 'r_standalone',     'act_t1_u1', 'failed',     '2026-10-03 14:00:00+00',        '2026-10-03 14:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_global_hid',     't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-04 10:00:00+00',        '2026-10-04 10:00:00+00',        'vs_r_standalone',     0, '2026-10-04 12:00:00+00'),
  ('cap_hid_u1',         't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-05 10:00:00+00',        '2026-10-05 10:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_hid_u2',         't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-10-06 10:00:00+00',        '2026-10-06 10:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_other_only',     't1', 'r_other_only',     'act_t1_u2', 'finalized',  '2026-10-07 10:00:00+00',        '2026-10-07 10:00:00+00',        'vs_r_other_only',     0, NULL),
  ('cap_archived',       't1', 'r_archived',       'act_t1_u1', 'finalized',  '2026-10-08 10:00:00+00',        '2026-10-08 10:00:00+00',        'vs_r_archived',       0, NULL),
  ('cap_del_started',    't1', 'r_del_started',    'act_t1_u1', 'finalized',  '2026-10-09 10:00:00+00',        '2026-10-09 10:00:00+00',        'vs_r_del_started',    0, NULL),
  ('cap_deleted',        't1', 'r_deleted',        'act_t1_u1', 'finalized',  '2026-10-10 10:00:00+00',        '2026-10-10 10:00:00+00',        'vs_r_deleted',        0, NULL),
  ('cap_direct',         't1', 'r_direct',         'act_t1_u1', 'finalized',  '2026-10-11 10:00:00+00',        '2026-10-11 10:00:00+00',        'vs_r_direct',         0, NULL),
  ('cap_side_std',       't1', 'r_side_std',       'act_t1_u1', 'finalized',  '2026-10-12 10:00:00+00',        '2026-10-12 10:00:00+00',        'vs_r_side_std',       0, NULL),
  ('cap_side_btw',       't1', 'r_side_btw',       'act_t1_u2', 'finalized',  '2026-10-13 10:00:00+00',        '2026-10-13 10:00:00+00',        'vs_r_side_btw',       0, NULL),
  ('cap_left_del',       't1', 'r_left_del',       'act_t1_u2', 'finalized',  '2026-10-14 10:00:00+00',        '2026-10-14 10:00:00+00',        'vs_r_left_del',       0, NULL),
  ('cap_left_state',     't1', 'r_left_state',     'act_t1_u1', 'finalized',  '2026-10-15 10:00:00+00',        '2026-10-15 10:00:00+00',        'vs_r_left_state',     0, NULL),
  ('cap_p_live',         't1', 'r_p_live',         'act_t1_u1', 'finalized',  '2026-10-16 10:00:00+00',        '2026-10-16 10:00:00+00',        'vs_r_p_live',         0, NULL),
  ('cap_th_live_1',      't1', 'r_th_live_1',      'act_t1_u1', 'finalized',  '2026-10-17 10:00:00+00',        '2026-10-17 10:00:00+00',        'vs_r_th_live_1',      0, NULL),
  ('cap_th_live_2',      't1', 'r_th_live_2',      'act_t1_u1', 'finalized',  '2026-10-17 14:00:00+00',        '2026-10-17 14:00:00+00',        'vs_r_th_live_2',      0, NULL),
  ('cap_th_deleted',     't1', 'r_th_deleted',     'act_t1_u1', 'finalized',  '2026-10-18 10:00:00+00',        '2026-10-18 10:00:00+00',        'vs_r_th_deleted',     0, NULL),
  ('cap_p_del',          't1', 'r_p_del',          'act_t1_u1', 'finalized',  '2026-10-19 10:00:00+00',        '2026-10-19 10:00:00+00',        'vs_r_p_del',          0, NULL),
  ('cap_th_under_del_1', 't1', 'r_th_under_del_1', 'act_t1_u1', 'finalized',  '2026-10-20 10:00:00+00',        '2026-10-20 10:00:00+00',        'vs_r_th_under_del_1', 0, NULL),
  ('cap_th_under_del_2', 't1', 'r_th_under_del_2', 'act_t1_u1', 'finalized',  '2026-10-21 10:00:00+00',        '2026-10-21 10:00:00+00',        'vs_r_th_under_del_2', 0, NULL),
  ('cap_th_both',        't1', 'r_th_both',        'act_t1_u1', 'finalized',  '2026-10-22 10:00:00+00',        '2026-10-22 10:00:00+00',        'vs_r_th_both',        0, NULL),
  ('cap_th_left_st',     't1', 'r_th_left_st',     'act_t1_u1', 'finalized',  '2026-10-23 10:00:00+00',        '2026-10-23 10:00:00+00',        'vs_r_th_left_st',     0, NULL),
  ('cap_g_live',         't1', 'r_g_live',         'act_t1_u5', 'finalized',  '2026-10-24 10:00:00+00',        '2026-10-24 10:00:00+00',        'vs_r_g_live',         0, NULL),
  ('cap_m_live',         't1', 'r_m_live',         'act_t1_u5', 'finalized',  '2026-10-25 10:00:00+00',        '2026-10-25 10:00:00+00',        'vs_r_m_live',         0, NULL),
  ('cap_l_live',         't1', 'r_l_live',         'act_t1_u5', 'finalized',  '2026-10-26 10:00:00+00',        '2026-10-26 10:00:00+00',        'vs_r_l_live',         0, NULL),
  ('cap_l_under_mdel',   't1', 'r_l_under_mdel',   'act_t1_u5', 'finalized',  '2026-10-27 10:00:00+00',        '2026-10-27 10:00:00+00',        'vs_r_l_under_mdel',   0, NULL),
  ('cap_dup_1',          't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-11-15 01:00:00+00',        '2026-11-15 01:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_dup_2',          't1', 'r_standalone',     'act_t1_u1', 'finalized',  '2026-11-15 02:00:00+00',        '2026-11-15 02:00:00+00',        'vs_r_standalone',     0, NULL),
  ('cap_dup_3',          't1', 'r_p_live',         'act_t1_u1', 'finalized',  '2026-11-15 03:00:00+00',        '2026-11-15 03:00:00+00',        'vs_r_p_live',         0, NULL),
  ('cap_dup_4',          't1', 'r_th_live_1',      'act_t1_u1', 'finalized',  '2026-11-15 04:00:00+00',        '2026-11-15 04:00:00+00',        'vs_r_th_live_1',      0, NULL),
  ('cap_dup_5',          't1', 'r_th_both',        'act_t1_u1', 'finalized',  '2026-11-15 05:00:00+00',        '2026-11-15 05:00:00+00',        'vs_r_th_both',        0, NULL),
  ('cap_t2_1',           't2', 'r_t2_main',        'act_t2_u1', 'finalized',  '2026-10-01 12:00:00+00',        '2026-10-01 12:00:00+00',        'vs_r_t2_main',        0, NULL),
  ('cap_t2_th',          't2', 'r_t2_th',          'act_t2_u1', 'finalized',  '2026-11-15 12:00:00+00',        '2026-11-15 12:00:00+00',        'vs_r_t2_th',          0, NULL);

INSERT INTO public.hidden_meetings (tenant_id, owner_actor_id, capture_session_id) VALUES
  ('t1', 'act_t1_u1', 'cap_hid_u1'),
  ('t1', 'act_t1_u2', 'cap_hid_u2');

INSERT INTO public.pocket_notes (tenant_id, owner_actor_id, note_date, body, hidden_at) VALUES
  ('t1', 'act_t1_u1', '2026-09-30', 'before', NULL),
  ('t1', 'act_t1_u1', '2026-10-01', 'exact',  NULL),
  ('t1', 'act_t1_u1', '2026-10-04', 'hidden', '2026-10-04 15:00:00+00'),
  ('t1', 'act_t1_u1', '2026-11-15', 'dup',    NULL),
  ('t1', 'act_t1_u1', '2026-12-01', 'only',   NULL),
  ('t2', 'act_t2_u1', '2026-11-15', 't2',     NULL);

INSERT INTO public.work_items (
  id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id, archived_at, updated_at
) VALUES
  ('wi_before',   't1', 1, 'issue', 'before',   'act_t1_u1', 'act_t1_u1', NULL,                    '2026-09-30 23:59:59.999999+00'),
  ('wi_exact',    't1', 2, 'issue', 'exact',    'act_t1_u1', 'act_t1_u1', NULL,                    '2026-10-01 00:00:00+00'),
  ('wi_archived', 't1', 3, 'issue', 'archived', 'act_t1_u1', 'act_t1_u1', '2026-10-05 00:00:00+00','2026-10-05 10:00:00+00'),
  ('wi_other',    't1', 4, 'issue', 'other',    'act_t1_u2', 'act_t1_u1', NULL,                    '2026-10-06 10:00:00+00'),
  ('wi_dup_1',    't1', 5, 'issue', 'dup1',     'act_t1_u1', 'act_t1_u1', NULL,                    '2026-11-15 23:59:59+00'),
  ('wi_dup_2',    't1', 6, 'task',  'dup2',     'act_t1_u1', 'act_t1_u1', NULL,                    '2026-11-15 12:00:00+00'),
  ('wi_only_day', 't1', 7, 'issue', 'only_day', 'act_t1_u1', 'act_t1_u1', NULL,                    '2026-12-02 00:00:00+00'),
  ('wi_t2',       't2', 1, 'issue', 't2',       'act_t2_u1', 'act_t2_u1', NULL,                    '2026-11-15 12:00:00+00');

INSERT INTO memory_index.tracking_items (
  id, tenant_id, owner_actor_id, kind, content, source_ref, source_date, source_timezone
) VALUES
  ('ti_00000000000000000000000000000001', 't1', 'act_t1_u1', 'todo',     'before', 'r:1', '2026-09-30', 'UTC'),
  ('ti_00000000000000000000000000000002', 't1', 'act_t1_u1', 'todo',     'exact',  'r:2', '2026-10-01', 'UTC'),
  ('ti_00000000000000000000000000000003', 't1', 'act_t1_u1', 'meeting',  'dup1',   'r:3', '2026-11-15', 'UTC'),
  ('ti_00000000000000000000000000000004', 't1', 'act_t1_u1', 'question', 'dup2',   'r:4', '2026-11-15', 'UTC'),
  ('ti_00000000000000000000000000000005', 't1', 'act_t1_u1', 'todo',     'only',   'r:5', '2026-12-03', 'UTC'),
  ('ti_00000000000000000000000000000006', 't2', 'act_t2_u1', 'todo',     't2',     'r:6', '2026-11-15', 'UTC');

COMMIT;
ANALYZE;
`
	if _, err := conn.Exec(ctx, seedSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("seed parity fixture: %v", err)
	}

	// Independent hand-verified expected results per case (not derived from legacy SQL).
	u1FullWant := []laDayCount{
		{"2026-10-01", 5}, {"2026-10-02", 1}, {"2026-10-06", 1}, {"2026-10-08", 1},
		{"2026-10-09", 1}, {"2026-10-11", 1}, {"2026-10-12", 1}, {"2026-10-15", 1},
		{"2026-10-16", 1}, {"2026-10-17", 2}, {"2026-10-21", 1}, {"2026-10-22", 1},
		{"2026-10-23", 1}, {"2026-11-15", 10}, {"2026-12-01", 1}, {"2026-12-02", 1},
		{"2026-12-03", 1},
	}
	u1Plus8Want := append([]laDayCount{{"2026-10-01", 1}}, u1FullWant[1:]...)
	u1NullSinceDateWant := []laDayCount{
		{"2026-10-01", 3}, {"2026-10-02", 1}, {"2026-10-06", 1}, {"2026-10-08", 1},
		{"2026-10-09", 1}, {"2026-10-11", 1}, {"2026-10-12", 1}, {"2026-10-15", 1},
		{"2026-10-16", 1}, {"2026-10-17", 2}, {"2026-10-21", 1}, {"2026-10-22", 1},
		{"2026-10-23", 1}, {"2026-11-15", 7}, {"2026-12-02", 1},
	}

	dOct01 := laDate(t, "2026-10-01")
	dOct02 := laDate(t, "2026-10-02")
	tsOct01 := laTimestamptz(t, "2026-10-01T00:00:00Z")
	tsOct02Plus8 := laTimestamptz(t, "2026-10-02T00:00:00+08:00")

	parityCases := []struct {
		name string
		args laQueryArgs
		want []laDayCount
	}{
		{"u1_full_matrix", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct01, tsOct01}, u1FullWant},
		{"u1_tight_boundary_us", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct02, laTimestamptz(t, "2026-10-01T23:59:59.999999Z")}, u1Plus8Want},
		{"u1_plus8_utc_boundary", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct02, tsOct02Plus8}, u1Plus8Want},
		{"u1_future_zero", laQueryArgs{laText("t1"), laText("act_t1_u1"), laDate(t, "2027-01-01"), laTimestamptz(t, "2027-01-01T00:00:00Z")}, []laDayCount{}},
		{"u1_null_since_at", laQueryArgs{laText("t1"), laText("act_t1_u1"), dOct01, pgtype.Timestamptz{}}, []laDayCount{{"2026-10-01", 2}, {"2026-11-15", 3}, {"2026-12-01", 1}, {"2026-12-03", 1}}},
		{"u1_null_since_date", laQueryArgs{laText("t1"), laText("act_t1_u1"), pgtype.Date{}, tsOct01}, u1NullSinceDateWant},
		{"u1_null_tenant", laQueryArgs{pgtype.Text{}, laText("act_t1_u1"), dOct01, tsOct01}, []laDayCount{}},
		{"u1_null_owner", laQueryArgs{laText("t1"), pgtype.Text{}, dOct01, tsOct01}, []laDayCount{}},
		{"u2_comember_and_mid_depth2", laQueryArgs{laText("t1"), laText("act_t1_u2"), dOct01, tsOct01}, []laDayCount{
			{"2026-10-01", 2}, {"2026-10-02", 1}, {"2026-10-05", 1}, {"2026-10-06", 1},
			{"2026-10-07", 1}, {"2026-10-13", 1}, {"2026-10-14", 1}, {"2026-10-16", 1},
			{"2026-10-17", 2}, {"2026-10-26", 1}, {"2026-11-15", 4},
		}},
		{"u3_child_only_fallback", laQueryArgs{laText("t1"), laText("act_t1_u3"), dOct01, tsOct01}, []laDayCount{{"2026-10-21", 1}}},
		{"u4_zero_rooms", laQueryArgs{laText("t1"), laText("act_t1_u4"), dOct01, tsOct01}, []laDayCount{}},
		{"u5_depth2_1hop", laQueryArgs{laText("t1"), laText("act_t1_u5"), dOct01, tsOct01}, []laDayCount{{"2026-10-24", 1}, {"2026-10-25", 1}, {"2026-10-27", 1}}},
		{"t2_isolation", laQueryArgs{laText("t2"), laText("act_t2_u1"), dOct01, tsOct01}, []laDayCount{{"2026-10-01", 1}, {"2026-11-15", 4}}},
		{"cross_tenant_mismatch", laQueryArgs{laText("t2"), laText("act_t1_u1"), dOct01, tsOct01}, []laDayCount{}},
	}

	// Verify typed sqlc method call end-to-end on the main matrix.
	typedRows, err := store.New(pool).ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
		TenantID:     "t1",
		OwnerActorID: "act_t1_u1",
		SinceDate:    dOct01,
		SinceAt:      tsOct01,
	})
	if err != nil {
		t.Fatalf("typed ListOwnerActivityDatesSince: %v", err)
	}
	typedGot, err := laToDayCounts(typedRows)
	if err != nil {
		t.Fatalf("convert typed rows: %v", err)
	}
	if diff := laDiffDayCounts(typedGot, u1FullWant); diff != "" {
		t.Fatalf("typed ListOwnerActivityDatesSince mismatch: %s", diff)
	}

	// Verify 3 plan_cache_mode x 2 session timezones with real PREPARE/EXECUTE
	// against both independent expected rows and the verbatim legacy oracle.
	for _, tz := range []string{"UTC", "Asia/Shanghai"} {
		for _, mode := range []string{"force_custom_plan", "force_generic_plan", "auto"} {
			t.Run(strings.ReplaceAll(tz, "/", "_")+"/"+mode, func(t *testing.T) {
				if _, err := conn.Exec(ctx, "SET TIME ZONE "+quoteLiteral(tz)+"; SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("set tz=%s mode=%s: %v", tz, mode, err)
				}
				if _, err := conn.Exec(ctx, "PREPARE la_par_live(text, text, date, timestamptz) AS "+liveSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("prepare parity live: %v", err)
				}
				if _, err := conn.Exec(ctx, "PREPARE la_par_leg(text, text, date, timestamptz) AS "+legacyListOwnerActivityDatesSinceSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("prepare parity legacy: %v", err)
				}
				defer func() {
					_, _ = conn.Exec(ctx, "DEALLOCATE la_par_live; DEALLOCATE la_par_leg", pgx.QueryExecModeSimpleProtocol)
				}()
				warmups := 0
				if mode == "auto" {
					warmups = 6
					for i := 0; i < warmups; i++ {
						if _, err := laExecPreparedRows(ctx, conn, "la_par_live", parityCases[0].args); err != nil {
							t.Fatalf("warmup live (%s/%s): %v", tz, mode, err)
						}
						if _, err := laExecPreparedRows(ctx, conn, "la_par_leg", parityCases[0].args); err != nil {
							t.Fatalf("warmup legacy (%s/%s): %v", tz, mode, err)
						}
					}
				}
				for _, tc := range parityCases {
					got, err := laExecPreparedRows(ctx, conn, "la_par_live", tc.args)
					if err != nil {
						t.Fatalf("live %s (%s/%s): %v", tc.name, tz, mode, err)
					}
					leg, err := laExecPreparedRows(ctx, conn, "la_par_leg", tc.args)
					if err != nil {
						t.Fatalf("legacy %s (%s/%s): %v", tc.name, tz, mode, err)
					}
					if diff := laDiffDayCounts(got, tc.want); diff != "" {
						t.Fatalf("live %s (%s/%s) vs expected mismatch: %s", tc.name, tz, mode, diff)
					}
					if diff := laDiffDayCounts(got, leg); diff != "" {
						t.Fatalf("live %s (%s/%s) vs legacy oracle mismatch: %s", tc.name, tz, mode, diff)
					}
				}
				gen, cus, err := laPreparedCounts(ctx, conn, "la_par_live")
				if err != nil {
					t.Fatalf("prepared counts (%s/%s): %v", tz, mode, err)
				}
				wantTotal := int64(len(parityCases) + warmups)
				if gen+cus != wantTotal {
					t.Fatalf("parity (%s/%s): generic=%d + custom=%d != %d", tz, mode, gen, cus, wantTotal)
				}
				if mode == "force_generic_plan" && (gen != wantTotal || cus != 0) {
					t.Fatalf("parity (%s/%s): expected generic=%d custom=0, got %d/%d", tz, mode, wantTotal, gen, cus)
				}
				if mode == "force_custom_plan" && (cus != wantTotal || gen != 0) {
					t.Fatalf("parity (%s/%s): expected generic=0 custom=%d, got %d/%d", tz, mode, wantTotal, gen, cus)
				}
				t.Logf("parity tz=%s mode=%s cases=%d warmups=%d generic_plans=%d custom_plans=%d",
					tz, mode, len(parityCases), warmups, gen, cus)
			})
		}
	}

	// 3. Negative controls: prove the harness detects both a mutated count and a
	// broken query missing the deleted-parent direct-thread fallback.
	badExpected := append([]laDayCount(nil), u1FullWant...)
	badExpected[0].Count++
	if laDiffDayCounts(u1FullWant, badExpected) == "" {
		t.Fatal("negative control failed: laDiffDayCounts missed mutated event_count")
	}
	brokenFallbackSQL := `
SELECT (c.created_at AT TIME ZONE 'UTC')::date AS activity_date, count(*)::bigint AS event_count
FROM public.room_members m
JOIN public.rooms r ON r.id = m.room_id AND r.tenant_id = m.tenant_id AND r.deleted_at IS NULL AND r.parent_room_id IS NULL
JOIN public.capture_sessions c ON c.room_id = r.id AND c.tenant_id = $1::text AND c.status = 'finalized' AND c.hidden_at IS NULL AND c.created_at >= $4::timestamptz
WHERE m.tenant_id = $1::text AND m.actor_id = $2::text AND $3::date IS NOT NULL
GROUP BY activity_date ORDER BY activity_date ASC`
	if _, err := conn.Exec(ctx, "SET TIME ZONE 'UTC'; PREPARE la_neg_broken(text, text, date, timestamptz) AS "+brokenFallbackSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("prepare negative control: %v", err)
	}
	defer func() { _, _ = conn.Exec(ctx, "DEALLOCATE la_neg_broken", pgx.QueryExecModeSimpleProtocol) }()
	brokenGot, err := laExecPreparedRows(ctx, conn, "la_neg_broken", laQueryArgs{laText("t1"), laText("act_t1_u3"), dOct01, tsOct01})
	if err != nil {
		t.Fatalf("execute negative control: %v", err)
	}
	if laDiffDayCounts(brokenGot, []laDayCount{{"2026-10-21", 1}}) == "" {
		t.Fatal("negative control failed: broken query without deleted-parent fallback unexpectedly matched u3")
	}
}

func TestListOwnerActivityDatesSincePlanRegressionPostgres(t *testing.T) {
	pool := hrSetupIsolatedPool(t, "la_activity_plan")
	ctx := t.Context()
	liveSQL := laCaptureLiveSQL(t)

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	// Seed multi-tenant 12,000-capture realistic workload plus a preserved
	// zero-capture empty-room fan-out counterexample tenant (t_fanout, 600 rooms).
	seedSQL := `
BEGIN;

INSERT INTO public.accounts (id, email, password_hash) VALUES
  ('acc_la_act', 'act@plan.test', 'h'),
  ('acc_la_spr', 'spr@plan.test', 'h'),
  ('acc_la_emp', 'emp@plan.test', 'h'),
  ('acc_la_oth', 'oth@plan.test', 'h'),
  ('acc_la_sm',  'sm@plan.test',  'h'),
  ('acc_la_fan', 'fan@plan.test', 'h');

INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id) VALUES
  ('u_active', 't_large',  'human', 'Active',  'acc_la_act'),
  ('u_sparse', 't_large',  'human', 'Sparse',  'acc_la_spr'),
  ('u_empty',  't_large',  'human', 'Empty',   'acc_la_emp'),
  ('u_other',  't_large',  'human', 'Other',   'acc_la_oth'),
  ('u_small',  't_small',  'human', 'Small',   'acc_la_sm'),
  ('u_fanout', 't_fanout', 'human', 'Fanout',  'acc_la_fan');

-- t_large: 60 parent rooms + 120 child threads = 180 rooms; 10,000 captures.
WITH parents AS (
  INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
  SELECT 'rm_' || md5('lg:p:' || i::text), 't_large', 'LP' || i, 'u_other'
  FROM generate_series(1, 60) AS i
  RETURNING id
), numbered AS (
  SELECT id, row_number() OVER (ORDER BY id) AS rn FROM parents
), th_src AS (
  SELECT id AS pid, t FROM numbered, generate_series(1, 2) AS t
), ins_m AS (
  INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments)
  SELECT 'msg_' || md5(pid || ':' || t::text), 't_large', pid, 'u_other', 'root', '[{"type":"text","text":"root"}]'::jsonb
  FROM th_src
), ins_th AS (
  INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
  SELECT 'rm_' || md5('lg:t:' || pid || ':' || t::text), 't_large', 'LT' || t, 'u_other', pid, 'msg_' || md5(pid || ':' || t::text)
  FROM th_src
)
INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
SELECT id, 't_large', 'u_other', 'owner', 'u_other' FROM numbered
UNION ALL
SELECT id, 't_large', 'u_active', 'member', 'u_other' FROM numbered WHERE rn <= 15
UNION ALL
SELECT id, 't_large', 'u_sparse', 'member', 'u_other' FROM numbered WHERE rn BETWEEN 59 AND 60;

-- t_small: 20 rooms, 2,000 captures.
WITH sm AS (
  INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
  SELECT 'rm_' || md5('sm:p:' || i::text), 't_small', 'SP' || i, 'u_small'
  FROM generate_series(1, 20) AS i
  RETURNING id
)
INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
SELECT id, 't_small', 'u_small', 'owner', 'u_small' FROM sm;

-- t_fanout: 200 parents + 400 threads = 600 empty rooms, 0 captures (preserved counterexample).
WITH fp AS (
  INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
  SELECT 'rm_' || md5('fn:p:' || i::text), 't_fanout', 'FP' || i, 'u_fanout'
  FROM generate_series(1, 200) AS i
  RETURNING id
), fpm AS (
  INSERT INTO public.room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
  SELECT id, 't_fanout', 'u_fanout', 'owner', 'u_fanout' FROM fp
), fth AS (
  SELECT id AS pid, t FROM fp, generate_series(1, 2) AS t
), fm AS (
  INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments)
  SELECT 'msg_' || md5('fn:' || pid || ':' || t::text), 't_fanout', pid, 'u_fanout', 'root', '[{"type":"text","text":"root"}]'::jsonb
  FROM fth
)
INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
SELECT 'rm_' || md5('fn:t:' || pid || ':' || t::text), 't_fanout', 'FT' || t, 'u_fanout', pid, 'msg_' || md5('fn:' || pid || ':' || t::text)
FROM fth;

INSERT INTO public.voice_sessions (
  id, tenant_id, room_id, created_by_actor_id, status, closed_at,
  provider_room_name, participant_identity, purpose
)
SELECT 'vs_' || r.id, r.tenant_id, r.id, r.created_by_actor_id, 'closed', '2025-01-01T00:00:00Z',
       'lk_' || r.id, 'p_' || r.id, 'chat_dictation'
FROM public.rooms r
WHERE r.tenant_id IN ('t_large', 't_small');

-- 10,000 captures in t_large across rooms except the 2 sparse-only parent/thread trees.
WITH lg_rooms AS (
  SELECT r.id, row_number() OVER (ORDER BY r.id) AS rn, count(*) OVER () AS cnt
  FROM public.rooms r
  WHERE r.tenant_id = 't_large'
    AND r.id NOT IN (
      SELECT rm.room_id FROM public.room_members rm WHERE rm.actor_id = 'u_sparse'
      UNION
      SELECT th.id FROM public.rooms th
      JOIN public.room_members rm ON rm.room_id = th.parent_room_id AND rm.actor_id = 'u_sparse'
    )
)
INSERT INTO public.capture_sessions (
  id, tenant_id, room_id, created_by_actor_id, status,
  created_at, updated_at, voice_session_id, requested_transcript_start_offset_ms
)
SELECT 'cap_lg_' || g, 't_large', lr.id, 'u_other', 'finalized',
       '2026-12-28T23:00:00Z'::timestamptz - ((((g * 17) % 365)::text || ' days')::interval),
       '2026-12-28T23:00:00Z'::timestamptz - ((((g * 17) % 365)::text || ' days')::interval),
       'vs_' || lr.id, 0
FROM generate_series(1, 10000) AS g
JOIN lg_rooms lr ON lr.rn = ((g - 1) % lr.cnt) + 1;

-- 2,000 captures in t_small.
WITH sm_rooms AS (
  SELECT r.id, row_number() OVER (ORDER BY r.id) AS rn, count(*) OVER () AS cnt
  FROM public.rooms r WHERE r.tenant_id = 't_small'
)
INSERT INTO public.capture_sessions (
  id, tenant_id, room_id, created_by_actor_id, status,
  created_at, updated_at, voice_session_id, requested_transcript_start_offset_ms
)
SELECT 'cap_sm_' || g, 't_small', sr.id, 'u_small', 'finalized',
       '2026-12-28T23:00:00Z'::timestamptz - ((((g * 13) % 365)::text || ' days')::interval),
       '2026-12-28T23:00:00Z'::timestamptz - ((((g * 13) % 365)::text || ' days')::interval),
       'vs_' || sr.id, 0
FROM generate_series(1, 2000) AS g
JOIN sm_rooms sr ON sr.rn = ((g - 1) % sr.cnt) + 1;

-- Add realistic non-capture sources and hidden_meetings for u_active.
INSERT INTO public.pocket_notes (tenant_id, owner_actor_id, note_date, body)
SELECT 't_large', 'u_active', '2026-12-28'::date - (g * 3), 'note ' || g
FROM generate_series(0, 29) AS g;

INSERT INTO public.hidden_meetings (tenant_id, owner_actor_id, capture_session_id)
SELECT 't_large', 'u_active', c.id
FROM public.capture_sessions c
WHERE c.tenant_id = 't_large'
ORDER BY c.id
LIMIT 40;

COMMIT;
`
	if _, err := conn.Exec(ctx, seedSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("seed plan fixture: %v", err)
	}
	if _, err := conn.Exec(ctx, "VACUUM ANALYZE", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("vacuum analyze plan fixture: %v", err)
	}

	sinceDate := laDate(t, "2026-09-30")
	sinceAt := laTimestamptz(t, "2026-09-30T00:00:00Z")

	planCases := []struct {
		name             string
		args             laQueryArgs
		budget           laPlanBudget
		minReductionMult int64 // legacyBuf >= minReductionMult * liveBuf (0 = no ratio gate)
		lowMemCheck      bool
		counterexample   bool
	}{
		{
			name: "active_90d",
			args: laQueryArgs{laText("t_large"), laText("u_active"), sinceDate, sinceAt},
			budget: laPlanBudget{
				MaxSharedBlocks:  2500,
				MaxCaptureVisits: 13500,
				MaxCaptureLoops:  120,
			},
			minReductionMult: 4,
			lowMemCheck:      true,
		},
		{
			name: "sparse_2rooms_0cap",
			args: laQueryArgs{laText("t_large"), laText("u_sparse"), sinceDate, sinceAt},
			budget: laPlanBudget{
				MaxSharedBlocks:  600,
				MaxCaptureVisits: 13500,
				MaxCaptureLoops:  30,
			},
			minReductionMult: 5,
		},
		{
			name: "empty_0rooms",
			args: laQueryArgs{laText("t_large"), laText("u_empty"), sinceDate, sinceAt},
			budget: laPlanBudget{
				MaxSharedBlocks:  500,
				MaxCaptureVisits: 100,
				MaxCaptureLoops:  5,
			},
		},
		{
			// Preserved zero-capture empty-room fan-out counterexample: bounds allow
			// either a single capture scan (Hash Join) or bounded per-room empty
			// index probes, while catching repeated full scans or runaway probes.
			name: "counterexample_empty_fanout_600rm",
			args: laQueryArgs{laText("t_fanout"), laText("u_fanout"), sinceDate, sinceAt},
			budget: laPlanBudget{
				MaxSharedBlocks:  3500,
				MaxCaptureVisits: 13500,
				MaxCaptureLoops:  1200,
			},
			counterexample: true,
		},
	}

	modes := []struct {
		mode       string
		warmups    int
		wantTotal  int64
		strictGen  bool
		strictCust bool
	}{
		{"force_custom_plan", 0, 1, false, true},
		{"force_generic_plan", 0, 1, true, false},
		{"auto", 6, 7, false, false},
	}

	for _, tc := range planCases {
		t.Run(tc.name+"/scale_parity", func(t *testing.T) {
			if _, err := conn.Exec(ctx, "SET TIME ZONE 'UTC'; PREPARE la_scale_live(text, text, date, timestamptz) AS "+liveSQL+"; PREPARE la_scale_leg(text, text, date, timestamptz) AS "+legacyListOwnerActivityDatesSinceSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("prepare scale parity %s: %v", tc.name, err)
			}
			defer func() {
				_, _ = conn.Exec(ctx, "DEALLOCATE la_scale_live; DEALLOCATE la_scale_leg", pgx.QueryExecModeSimpleProtocol)
			}()
			liveRows, err := laExecPreparedRows(ctx, conn, "la_scale_live", tc.args)
			if err != nil {
				t.Fatalf("exec scale live %s: %v", tc.name, err)
			}
			legRows, err := laExecPreparedRows(ctx, conn, "la_scale_leg", tc.args)
			if err != nil {
				t.Fatalf("exec scale legacy %s: %v", tc.name, err)
			}
			if diff := laDiffDayCounts(liveRows, legRows); diff != "" {
				t.Fatalf("scale parity %s mismatch: %s", tc.name, diff)
			}
			if tc.name == "active_90d" && len(liveRows) == 0 {
				t.Fatalf("scale parity %s expected non-empty result", tc.name)
			}
			if tc.counterexample && len(liveRows) != 0 {
				t.Fatalf("scale parity %s expected 0 rows, got %d", tc.name, len(liveRows))
			}
		})

		for _, m := range modes {
			t.Run(tc.name+"/"+m.mode, func(t *testing.T) {
				legRes, err := laExplainPrepared(ctx, conn, m.mode, "la_leg_"+tc.name+"_"+m.mode, legacyListOwnerActivityDatesSinceSQL, tc.args, m.warmups, nil)
				if err != nil {
					t.Fatalf("explain legacy %s (%s): %v", tc.name, m.mode, err)
				}
				liveRes, err := laExplainPrepared(ctx, conn, m.mode, "la_live_"+tc.name+"_"+m.mode, liveSQL, tc.args, m.warmups, nil)
				if err != nil {
					t.Fatalf("explain live %s (%s): %v", tc.name, m.mode, err)
				}

				// Verify real pg_prepared_statements counters without forcing auto's choice.
				if liveRes.GenericPlans+liveRes.CustomPlans != m.wantTotal {
					t.Fatalf("%s (%s): live plan count gen=%d + cus=%d != %d",
						tc.name, m.mode, liveRes.GenericPlans, liveRes.CustomPlans, m.wantTotal)
				}
				if m.strictGen && (liveRes.GenericPlans != m.wantTotal || liveRes.CustomPlans != 0) {
					t.Fatalf("%s (%s): expected generic=%d custom=0, got %d/%d",
						tc.name, m.mode, m.wantTotal, liveRes.GenericPlans, liveRes.CustomPlans)
				}
				if m.strictCust && (liveRes.CustomPlans != m.wantTotal || liveRes.GenericPlans != 0) {
					t.Fatalf("%s (%s): expected generic=0 custom=%d, got %d/%d",
						tc.name, m.mode, m.wantTotal, liveRes.GenericPlans, liveRes.CustomPlans)
				}

				t.Logf("plan %s mode=%s | legacy buf=%d visits=%.0f loops=%.0f fn=%v (%dg/%dc) | live buf=%d tmp=%d visits=%.0f loops=%.0f fn=%v (%dg/%dc)",
					tc.name, m.mode,
					legRes.SharedBlocks, legRes.CaptureRowVisits, legRes.CaptureScanLoops, legRes.CallsLegacyFn, legRes.GenericPlans, legRes.CustomPlans,
					liveRes.SharedBlocks, liveRes.TempWritten, liveRes.CaptureRowVisits, liveRes.CaptureScanLoops, liveRes.CallsLegacyFn, liveRes.GenericPlans, liveRes.CustomPlans)

				if err := laCheckPlanBudget(liveRes.laPlanMetrics, tc.budget); err != nil {
					t.Fatalf("%s (%s): %v", tc.name, m.mode, err)
				}
				if tc.minReductionMult > 0 {
					// Post-fix negative control: legacy oracle must still exhibit the
					// workload regression on this fixture.
					if !legRes.CallsLegacyFn {
						t.Fatalf("negative control %s (%s): legacy oracle plan did not show collaboration_membership_room_id", tc.name, m.mode)
					}
					if legRes.SharedBlocks < liveRes.SharedBlocks*tc.minReductionMult {
						t.Fatalf("%s (%s): expected >=%dx buffer reduction (legacy=%d live=%d)",
							tc.name, m.mode, tc.minReductionMult, legRes.SharedBlocks, liveRes.SharedBlocks)
					}
				}
			})
		}

		if tc.lowMemCheck {
			t.Run(tc.name+"/low_mem_256kB_auto", func(t *testing.T) {
				lowRes, err := laExplainPrepared(ctx, conn, "auto", "la_lowmem_"+tc.name, liveSQL, tc.args, 6,
					[]string{"SET work_mem = '256kB'", "SET hash_mem_multiplier = 1"})
				if err != nil {
					t.Fatalf("low-mem explain %s: %v", tc.name, err)
				}
				t.Logf("low-mem %s (256kB): live buf=%d tmp=%d visits=%.0f loops=%.0f (%dg/%dc)",
					tc.name, lowRes.SharedBlocks, lowRes.TempWritten, lowRes.CaptureRowVisits, lowRes.CaptureScanLoops, lowRes.GenericPlans, lowRes.CustomPlans)
				if err := laCheckPlanBudget(lowRes.laPlanMetrics, tc.budget); err != nil {
					t.Fatalf("low-mem %s: %v", tc.name, err)
				}
			})
		}
	}
}
