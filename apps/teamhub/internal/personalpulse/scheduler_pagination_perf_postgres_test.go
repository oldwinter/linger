package personalpulse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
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

// referencePulseSynthesisCandidatesSQL is an independent reference oracle for
// ListPulseSynthesisCandidateOwners using DISTINCT ON over editions and explicit
// full-set sorting (no keyset pushdown or deferred enrichment).
const referencePulseSynthesisCandidatesSQL = `
WITH latest_ed AS (
    SELECT DISTINCT ON (e.tenant_id, e.owner_actor_id)
        e.tenant_id,
        e.owner_actor_id,
        e.generated_at,
        e.edition_day
    FROM public.personal_pulse_editions e
    ORDER BY e.tenant_id, e.owner_actor_id, e.generated_at DESC, e.edition_day DESC, e.locale ASC
)
SELECT
    actor.tenant_id,
    actor.id AS owner_actor_id,
    coalesce(account.generation_language, '')::text AS generation_language,
    coalesce(cur.auto_nightly_enabled, true)::boolean AS auto_nightly_enabled,
    coalesce(cur.local_morning_hour, 7)::smallint AS local_morning_hour,
    coalesce(cur.timezone, 'UTC')::text AS timezone,
    latest.generated_at AS last_generated_at,
    latest.edition_day AS last_edition_day,
    st.synthesis_requested_at
FROM public.actors actor
LEFT JOIN public.accounts account
  ON account.id = actor.account_id
LEFT JOIN public.personal_pulse_curation cur
  ON cur.tenant_id = actor.tenant_id
 AND cur.owner_actor_id = actor.id
LEFT JOIN public.personal_pulse_state st
  ON st.tenant_id = actor.tenant_id
 AND st.owner_actor_id = actor.id
LEFT JOIN latest_ed latest
  ON latest.tenant_id = actor.tenant_id
 AND latest.owner_actor_id = actor.id
WHERE actor.kind = 'human'
  AND (
      cur.owner_actor_id IS NOT NULL
      OR st.owner_actor_id IS NOT NULL
      OR EXISTS (
          SELECT 1 FROM public.personal_goals g
          WHERE g.tenant_id = actor.tenant_id AND g.owner_actor_id = actor.id AND g.status = 'active'
      )
      OR EXISTS (
          SELECT 1 FROM public.personal_ideas i
          WHERE i.tenant_id = actor.tenant_id AND i.owner_actor_id = actor.id AND i.status IN ('fresh', 'incubating')
      )
  )
  AND (
      coalesce(cur.auto_nightly_enabled, true) = true
      OR (
          latest.generated_at IS NOT NULL
          AND latest.generated_at <= $1::timestamptz
      )
  )
  AND NOT (
      st.synthesis_requested_at IS NOT NULL
      AND st.synthesis_requested_at >= $2::timestamptz
      AND (latest.generated_at IS NULL OR st.synthesis_requested_at >= latest.generated_at)
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.river_job job
      WHERE job.kind = 'maintenance.personal_pulse_synthesize'
        AND job.args->>'tenant_id' = actor.tenant_id
        AND job.args->>'owner_actor_id' = actor.id
        AND job.state IN ('available', 'pending', 'retryable', 'running', 'scheduled')
  )
  AND (
      NOT $3::boolean
      OR (
          NOT $4::boolean
          AND (
              latest.generated_at IS NOT NULL
              OR (actor.tenant_id COLLATE "C", actor.id COLLATE "C")
                 > ($5::text COLLATE "C", $6::text COLLATE "C")
          )
      )
      OR (
          $4::boolean
          AND latest.generated_at IS NOT NULL
          AND (latest.generated_at, actor.tenant_id COLLATE "C", actor.id COLLATE "C")
              > (
                  $7::timestamptz,
                  $5::text COLLATE "C",
                  $6::text COLLATE "C"
              )
      )
  )
ORDER BY
    (latest.generated_at IS NOT NULL) ASC,
    latest.generated_at ASC NULLS FIRST,
    actor.tenant_id COLLATE "C" ASC,
    actor.id COLLATE "C" ASC
LIMIT $8::integer`

type pulseSQLCaptureDB struct {
	lastSQL string
}

func (c *pulseSQLCaptureDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("capture only")
}

func (c *pulseSQLCaptureDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	c.lastSQL = sql
	return nil, errors.New("capture only")
}

func (c *pulseSQLCaptureDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return nil
}

func captureLiveCandidateOwnersSQL(t *testing.T) string {
	t.Helper()
	capDB := &pulseSQLCaptureDB{}
	_, _ = store.New(capDB).ListPulseSynthesisCandidateOwners(t.Context(), store.ListPulseSynthesisCandidateOwnersParams{
		LimitRows: 10,
	})
	if strings.TrimSpace(capDB.lastSQL) == "" {
		t.Fatal("failed to capture live ListPulseSynthesisCandidateOwners SQL")
	}
	return capDB.lastSQL
}

type pulseComparableCandidate struct {
	TenantID           string
	OwnerActorID       string
	GenerationLanguage string
	AutoNightlyEnabled bool
	LocalMorningHour   int16
	Timezone           string
	HasLastGeneratedAt bool
	LastGeneratedAtUTC time.Time
	HasLastEditionDay  bool
	LastEditionDay     string
	HasSynthesisReqAt  bool
	SynthesisReqAtUTC  time.Time
}

func toComparableCandidates(rows []store.ListPulseSynthesisCandidateOwnersRow) []pulseComparableCandidate {
	out := make([]pulseComparableCandidate, 0, len(rows))
	for _, r := range rows {
		c := pulseComparableCandidate{
			TenantID:           r.TenantID,
			OwnerActorID:       r.OwnerActorID,
			GenerationLanguage: r.GenerationLanguage,
			AutoNightlyEnabled: r.AutoNightlyEnabled,
			LocalMorningHour:   r.LocalMorningHour,
			Timezone:           r.Timezone,
			HasLastGeneratedAt: r.LastGeneratedAt.Valid,
			HasLastEditionDay:  r.LastEditionDay.Valid,
			HasSynthesisReqAt:  r.SynthesisRequestedAt.Valid,
		}
		if r.LastGeneratedAt.Valid {
			c.LastGeneratedAtUTC = r.LastGeneratedAt.Time.UTC()
		}
		if r.LastEditionDay.Valid {
			c.LastEditionDay = r.LastEditionDay.Time.Format(dateLayout)
		}
		if r.SynthesisRequestedAt.Valid {
			c.SynthesisReqAtUTC = r.SynthesisRequestedAt.Time.UTC()
		}
		out = append(out, c)
	}
	return out
}

func queryReferenceCandidatesPG(
	t *testing.T,
	ctx context.Context,
	conn *pgx.Conn,
	arg store.ListPulseSynthesisCandidateOwnersParams,
) []store.ListPulseSynthesisCandidateOwnersRow {
	t.Helper()
	rows, err := conn.Query(ctx, referencePulseSynthesisCandidatesSQL,
		arg.IncrementalCutoff,
		arg.InFlightCutoff,
		arg.HasCursor,
		arg.CursorHasGeneratedAt,
		arg.CursorTenantID,
		arg.CursorOwnerActorID,
		arg.CursorGeneratedAt,
		arg.LimitRows,
	)
	if err != nil {
		t.Fatalf("reference candidate query failed: %v", err)
	}
	defer rows.Close()

	items := make([]store.ListPulseSynthesisCandidateOwnersRow, 0)
	for rows.Next() {
		var r store.ListPulseSynthesisCandidateOwnersRow
		if err := rows.Scan(
			&r.TenantID,
			&r.OwnerActorID,
			&r.GenerationLanguage,
			&r.AutoNightlyEnabled,
			&r.LocalMorningHour,
			&r.Timezone,
			&r.LastGeneratedAt,
			&r.LastEditionDay,
			&r.SynthesisRequestedAt,
		); err != nil {
			t.Fatalf("scan reference candidate row: %v", err)
		}
		items = append(items, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate reference candidate rows: %v", err)
	}
	return items
}

func withPlanCacheModeConn(t *testing.T, ctx context.Context, pool *pgxpool.Pool, mode string, fn func(*pgx.Conn)) {
	t.Helper()
	conn, err := pgx.ConnectConfig(ctx, pool.Config().ConnConfig.Copy())
	if err != nil {
		t.Fatalf("connect dedicated pgx conn: %v", err)
	}
	defer func() {
		_ = conn.Close(context.Background())
	}()
	if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode); err != nil {
		t.Fatalf("set plan_cache_mode=%s: %v", mode, err)
	}
	if _, err := conn.Exec(ctx, "SET jit = off"); err != nil {
		t.Fatalf("set jit=off: %v", err)
	}
	if _, err := conn.Exec(ctx, "SET max_parallel_workers_per_gather = 0"); err != nil {
		t.Fatalf("set max_parallel_workers_per_gather=0: %v", err)
	}
	fn(conn)
}

type pulseExplainEnvelope struct {
	Plan          pulseExplainPlanNode `json:"Plan"`
	ExecutionTime float64              `json:"Execution Time"`
}

type pulseExplainPlanNode struct {
	NodeType            string                 `json:"Node Type"`
	ParentRelationship  string                 `json:"Parent Relationship"`
	RelationName        string                 `json:"Relation Name"`
	IndexName           string                 `json:"Index Name"`
	RunCondition        string                 `json:"Run Condition"`
	ActualRows          int64                  `json:"Actual Rows"`
	ActualLoops         int64                  `json:"Actual Loops"`
	RowsRemovedByFilter int64                  `json:"Rows Removed by Filter"`
	HeapFetches         int64                  `json:"Heap Fetches"`
	SharedHit           int64                  `json:"Shared Hit Blocks"`
	SharedRead          int64                  `json:"Shared Read Blocks"`
	Plans               []pulseExplainPlanNode `json:"Plans"`
}

type pulseExplainSummary struct {
	Rows                   int64
	SharedHit              int64
	SharedRead             int64
	ActorsLoops            int64
	CurationLoops          int64
	StateLoops             int64
	RiverJobLoops          int64
	EditionsLoops          int64
	EditionsRowsScanned    int64
	EditionsBuffers        int64
	EditionsSeqScans       int64
	EditionsPkeyScans      int64
	EditionsHeapFetches    int64
	WindowAggRunConditions int64
	ExecutionMS            float64
}

func editionsExcludedChildBuffers(n pulseExplainPlanNode) int64 {
	var sum int64
	for _, child := range n.Plans {
		if child.RelationName == "personal_pulse_editions" ||
			child.ParentRelationship == "SubPlan" ||
			child.ParentRelationship == "InitPlan" {
			sum += child.SharedHit + child.SharedRead
		} else {
			sum += editionsExcludedChildBuffers(child)
		}
	}
	return sum
}

func collectPulseExplainSummary(env pulseExplainEnvelope) pulseExplainSummary {
	summary := pulseExplainSummary{
		Rows:        env.Plan.ActualRows,
		SharedHit:   env.Plan.SharedHit,
		SharedRead:  env.Plan.SharedRead,
		ExecutionMS: env.ExecutionTime,
	}
	var walk func(n pulseExplainPlanNode)
	walk = func(n pulseExplainPlanNode) {
		if n.NodeType == "WindowAgg" && n.RunCondition != "" {
			summary.WindowAggRunConditions++
		}
		switch n.RelationName {
		case "actors":
			summary.ActorsLoops += n.ActualLoops
		case "personal_pulse_curation":
			summary.CurationLoops += n.ActualLoops
		case "personal_pulse_state":
			summary.StateLoops += n.ActualLoops
		case "river_job":
			summary.RiverJobLoops += n.ActualLoops
		case "personal_pulse_editions":
			summary.EditionsLoops += n.ActualLoops
			summary.EditionsRowsScanned += n.ActualLoops * (n.ActualRows + n.RowsRemovedByFilter)
			summary.EditionsHeapFetches += n.HeapFetches
			selfBuffers := (n.SharedHit + n.SharedRead) - editionsExcludedChildBuffers(n)
			if selfBuffers > 0 {
				summary.EditionsBuffers += selfBuffers
			}
			if n.ActualLoops > 0 && n.NodeType == "Seq Scan" {
				summary.EditionsSeqScans++
			}
			if n.ActualLoops > 0 && n.IndexName == "personal_pulse_editions_pkey" {
				summary.EditionsPkeyScans++
			}
		}
		for _, child := range n.Plans {
			walk(child)
		}
	}
	walk(env.Plan)
	return summary
}

func formatSQLLiteralText(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'::text"
}

func formatSQLLiteralTimestamptz(ts pgtype.Timestamptz) string {
	if !ts.Valid {
		return "NULL::timestamptz"
	}
	return "'" + ts.Time.UTC().Format(time.RFC3339Nano) + "'::timestamptz"
}

const candidateExplainPrepareTypes = "(timestamptz, boolean, text, text, boolean, integer, timestamptz, timestamptz)"

func explainCandidateOwnersPG(
	t *testing.T,
	ctx context.Context,
	conn *pgx.Conn,
	stmtName string,
	arg store.ListPulseSynthesisCandidateOwnersParams,
) pulseExplainSummary {
	t.Helper()
	execArgs := fmt.Sprintf("%s, %t, %s, %s, %t, %d, %s, %s",
		formatSQLLiteralTimestamptz(arg.InFlightCutoff),
		arg.HasCursor,
		formatSQLLiteralText(arg.CursorTenantID),
		formatSQLLiteralText(arg.CursorOwnerActorID),
		arg.CursorHasGeneratedAt,
		arg.LimitRows,
		formatSQLLiteralTimestamptz(arg.IncrementalCutoff),
		formatSQLLiteralTimestamptz(arg.CursorGeneratedAt),
	)
	// Warm once using the prepared statement so shared buffers and generic plan cache are primed.
	if _, err := conn.Exec(ctx, fmt.Sprintf("EXECUTE %s(%s)", stmtName, execArgs)); err != nil {
		t.Fatalf("warmup execute %s failed: %v", stmtName, err)
	}

	var raw []byte
	explainSQL := fmt.Sprintf("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE %s(%s)", stmtName, execArgs)
	if err := conn.QueryRow(ctx, explainSQL).Scan(&raw); err != nil {
		t.Fatalf("explain execute %s failed: %v", stmtName, err)
	}

	var parsed []pulseExplainEnvelope
	if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed) == 0 {
		t.Fatalf("parse explain json failed: err=%v raw=%s", err, string(raw))
	}
	return collectPulseExplainSummary(parsed[0])
}

func seedPulseWorkloadDatasetPG(t *testing.T, pool *pgxpool.Pool, nUsers, editionsPerHistoryOwner int) {
	t.Helper()
	mustExecPG(t, pool, `
		INSERT INTO public.accounts (id, email, password_hash, generation_language)
		SELECT
			'acc_' || lpad(i::text, 6, '0'),
			'acc_' || lpad(i::text, 6, '0') || '@example.com',
			'x',
			CASE WHEN i % 4 = 0 THEN 'zh-CN' ELSE 'en' END
		FROM generate_series(1, $1) AS g(i)`, nUsers)

	mustExecPG(t, pool, `
		INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id)
		SELECT
			'act_' || lpad(i::text, 6, '0'),
			'ten_' || lpad(i::text, 6, '0'),
			'human',
			'Owner ' || i,
			'acc_' || lpad(i::text, 6, '0')
		FROM generate_series(1, $1) AS g(i)`, nUsers)

	mustExecPG(t, pool, `
		INSERT INTO public.personal_pulse_curation (
			tenant_id, owner_actor_id, auto_nightly_enabled, local_morning_hour, timezone, updated_at
		)
		SELECT
			'ten_' || lpad(i::text, 6, '0'),
			'act_' || lpad(i::text, 6, '0'),
			(i % 5 <> 0),
			7,
			'UTC',
			'2026-12-28 05:00:00+00'::timestamptz
		FROM generate_series(1, $1) AS g(i)`, nUsers)

	mustExecPG(t, pool, `
		INSERT INTO public.personal_pulse_state (
			tenant_id, owner_actor_id, synthesis_requested_at, updated_at
		)
		SELECT
			'ten_' || lpad(i::text, 6, '0'),
			'act_' || lpad(i::text, 6, '0'),
			'2026-12-28 04:59:00+00'::timestamptz,
			'2026-12-28 04:59:00+00'::timestamptz
		FROM generate_series(1, $1) AS g(i)
		WHERE i % 11 = 0`, nUsers)

	mustExecPG(t, pool, `
		INSERT INTO public.personal_pulse_editions (
			tenant_id, owner_actor_id, edition_day, locale, edition_slot, headline, summary_narration,
			generation_source, generated_at, updated_at
		)
		SELECT
			'ten_' || lpad(i::text, 6, '0'),
			'act_' || lpad(i::text, 6, '0'),
			(DATE '2026-12-27' - d),
			'en',
			'morning',
			'Headline ' || i || '-' || d,
			'Summary ' || i || '-' || d,
			'llm',
			'2026-12-28 05:00:00+00'::timestamptz - make_interval(hours => (i % 24) + 1 + d * 24),
			'2026-12-28 05:00:00+00'::timestamptz - make_interval(hours => (i % 24) + 1 + d * 24)
		FROM generate_series(1, $1) AS g(i)
		CROSS JOIN generate_series(0, $2 - 1) AS days(d)
		WHERE i % 3 <> 0`, nUsers, editionsPerHistoryOwner)

	mustExecPG(t, pool, `
		INSERT INTO public.river_job (
			state, attempt, max_attempts, created_at, scheduled_at, priority, args, kind, queue, metadata, tags
		)
		SELECT
			'available'::river_job_state,
			0,
			25,
			'2026-12-28 04:55:00+00'::timestamptz,
			'2026-12-28 04:55:00+00'::timestamptz,
			1,
			jsonb_build_object(
				'tenant_id', 'ten_' || lpad(i::text, 6, '0'),
				'owner_actor_id', 'act_' || lpad(i::text, 6, '0'),
				'edition_day', '2026-12-28',
				'locale', 'en',
				'reason', 'morning_schedule'
			),
			'maintenance.personal_pulse_synthesize',
			'default',
			'{}'::jsonb,
			ARRAY[]::text[]
		FROM generate_series(1, $1) AS g(i)
		WHERE i % 13 = 0`, nUsers)
}

func TestListPulseSynthesisCandidateOwnersParityEdgeCasesPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()

	now := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)
	incCutoff := now.Add(-IncrementalSynthesisCooldown)
	inFlightCutoff := now.Add(-GeneratingInFlightWindow)

	seedHuman := func(tid, aid, acc, lang string) {
		mustExecPG(t, pool, `INSERT INTO public.accounts (id, email, password_hash, generation_language)
			VALUES ($1, $1 || '@example.com', 'x', $2)`, acc, lang)
		mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id)
			VALUES ($1, $2, 'human', $3, $4)`, aid, tid, "Human "+aid, acc)
	}

	// 1. Non-human actor with curation must be excluded.
	mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, handle)
		VALUES ('act_agent_01', 'ten_agent_01', 'agent', 'Agent One', 'agent_one')`)
	mustExecPG(t, pool, `INSERT INTO public.personal_pulse_curation (tenant_id, owner_actor_id, auto_nightly_enabled, local_morning_hour, timezone, updated_at)
		VALUES ('ten_agent_01', 'act_agent_01', true, 7, 'UTC', $1)`, now)

	// 2. COLLATE "C" case ordering on NULL-history owners (uppercase before lowercase).
	seedPulseOwnerWithCurationPG(t, pool, "ten_A", "act_A", "acc_upper_a", "en", true, 7, "UTC", now)
	seedPulseOwnerWithCurationPG(t, pool, "ten_a", "act_a", "acc_lower_a", "zh-CN", true, 8, "Asia/Shanghai", now)

	// 3. Default opt-in owners via active goal or fresh/incubating idea only (no curation, no state).
	seedHuman("ten_goal_active", "act_goal_active", "acc_goal_active", "en")
	mustExecPG(t, pool, `INSERT INTO public.personal_goals (id, tenant_id, owner_actor_id, title, status, created_at, updated_at)
		VALUES ('goal_active_1', 'ten_goal_active', 'act_goal_active', 'Active Goal', 'active', $1, $1)`, now)

	seedHuman("ten_goal_archived", "act_goal_archived", "acc_goal_archived", "en")
	mustExecPG(t, pool, `INSERT INTO public.personal_goals (id, tenant_id, owner_actor_id, title, status, created_at, updated_at)
		VALUES ('goal_arch_1', 'ten_goal_archived', 'act_goal_archived', 'Archived Goal', 'archived', $1, $1)`, now)

	seedHuman("ten_idea_fresh", "act_idea_fresh", "acc_idea_fresh", "en")
	mustExecPG(t, pool, `INSERT INTO public.personal_ideas (id, tenant_id, owner_actor_id, title, status, created_at, updated_at)
		VALUES ('idea_fresh_1', 'ten_idea_fresh', 'act_idea_fresh', 'Fresh Idea', 'fresh', $1, $1)`, now)

	seedHuman("ten_idea_incubating", "act_idea_incubating", "acc_idea_incubating", "en")
	mustExecPG(t, pool, `INSERT INTO public.personal_ideas (id, tenant_id, owner_actor_id, title, status, created_at, updated_at)
		VALUES ('idea_inc_1', 'ten_idea_incubating', 'act_idea_incubating', 'Incubating Idea', 'incubating', $1, $1)`, now)

	seedHuman("ten_idea_dismissed", "act_idea_dismissed", "acc_idea_dismissed", "en")
	mustExecPG(t, pool, `INSERT INTO public.personal_ideas (id, tenant_id, owner_actor_id, title, status, created_at, updated_at)
		VALUES ('idea_dis_1', 'ten_idea_dismissed', 'act_idea_dismissed', 'Dismissed Idea', 'dismissed', $1, $1)`, now)

	// 4. Disabled owners: NULL history (excluded), old-only edition <= incCutoff (included),
	//    recent-only edition > incCutoff (excluded), and mixed old + recent edition (excluded!).
	seedPulseOwnerWithCurationPG(t, pool, "ten_dis_null", "act_dis_null", "acc_dis_null", "en", false, 7, "UTC", now)

	seedPulseOwnerWithCurationPG(t, pool, "ten_dis_old", "act_dis_old", "acc_dis_old", "en", false, 7, "UTC", now)
	seedPulseEditionRowPG(t, pool, "ten_dis_old", "act_dis_old", "2026-12-27", "en", incCutoff)

	seedPulseOwnerWithCurationPG(t, pool, "ten_dis_recent", "act_dis_recent", "acc_dis_recent", "en", false, 7, "UTC", now)
	seedPulseEditionRowPG(t, pool, "ten_dis_recent", "act_dis_recent", "2026-12-28", "en", incCutoff.Add(time.Minute))

	seedPulseOwnerWithCurationPG(t, pool, "ten_dis_mixed", "act_dis_mixed", "acc_dis_mixed", "en", false, 7, "UTC", now)
	seedPulseEditionRowPG(t, pool, "ten_dis_mixed", "act_dis_mixed", "2026-12-26", "en", incCutoff.Add(-time.Hour))
	seedPulseEditionRowPG(t, pool, "ten_dis_mixed", "act_dis_mixed", "2026-12-28", "en", incCutoff.Add(time.Hour))

	// 5. In-flight watermark cases: NULL history (excluded), latest == requested (excluded),
	//    latest > requested (completed after request -> included).
	seedPulseOwnerWithCurationPG(t, pool, "ten_inf_null", "act_inf_null", "acc_inf_null", "en", true, 7, "UTC", now)
	mustExecPG(t, pool, `INSERT INTO public.personal_pulse_state (tenant_id, owner_actor_id, synthesis_requested_at, updated_at)
		VALUES ('ten_inf_null', 'act_inf_null', $1, $1)`, inFlightCutoff.Add(time.Minute))

	seedPulseOwnerWithCurationPG(t, pool, "ten_inf_eq", "act_inf_eq", "acc_inf_eq", "en", true, 7, "UTC", now)
	reqEq := inFlightCutoff.Add(time.Minute)
	seedPulseEditionRowPG(t, pool, "ten_inf_eq", "act_inf_eq", "2026-12-28", "en", reqEq)
	mustExecPG(t, pool, `INSERT INTO public.personal_pulse_state (tenant_id, owner_actor_id, synthesis_requested_at, updated_at)
		VALUES ('ten_inf_eq', 'act_inf_eq', $1, $1)`, reqEq)

	seedPulseOwnerWithCurationPG(t, pool, "ten_inf_done", "act_inf_done", "acc_inf_done", "en", true, 7, "UTC", now)
	seedPulseEditionRowPG(t, pool, "ten_inf_done", "act_inf_done", "2026-12-28", "en", reqEq.Add(30*time.Second))
	mustExecPG(t, pool, `INSERT INTO public.personal_pulse_state (tenant_id, owner_actor_id, synthesis_requested_at, updated_at)
		VALUES ('ten_inf_done', 'act_inf_done', $1, $1)`, reqEq)

	// 6. Active River job exclusion across all 5 active states vs terminal/other-kind jobs.
	for idx, state := range []string{"available", "pending", "retryable", "running", "scheduled"} {
		tid := fmt.Sprintf("ten_job_act_%d", idx)
		aid := fmt.Sprintf("act_job_act_%d", idx)
		acc := fmt.Sprintf("acc_job_act_%d", idx)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "UTC", now)
		mustExecPG(t, pool, `INSERT INTO public.river_job (state, attempt, max_attempts, created_at, scheduled_at, priority, args, kind, queue, metadata, tags)
			VALUES ($1::river_job_state, 0, 25, $2, $2, 1, jsonb_build_object('tenant_id', $3::text, 'owner_actor_id', $4::text), 'maintenance.personal_pulse_synthesize', 'default', '{}'::jsonb, ARRAY[]::text[])`,
			state, now, tid, aid)
	}
	for idx, state := range []string{"completed", "discarded", "cancelled"} {
		tid := fmt.Sprintf("ten_job_term_%d", idx)
		aid := fmt.Sprintf("act_job_term_%d", idx)
		acc := fmt.Sprintf("acc_job_term_%d", idx)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "UTC", now)
		mustExecPG(t, pool, `INSERT INTO public.river_job (state, attempt, max_attempts, created_at, scheduled_at, finalized_at, priority, args, kind, queue, metadata, tags)
			VALUES ($1::river_job_state, 1, 25, $2, $2, $2, 1, jsonb_build_object('tenant_id', $3::text, 'owner_actor_id', $4::text), 'maintenance.personal_pulse_synthesize', 'default', '{}'::jsonb, ARRAY[]::text[])`,
			state, now, tid, aid)
	}
	seedPulseOwnerWithCurationPG(t, pool, "ten_job_otherkind", "act_job_otherkind", "acc_job_otherkind", "en", true, 7, "UTC", now)
	mustExecPG(t, pool, `INSERT INTO public.river_job (state, attempt, max_attempts, created_at, scheduled_at, priority, args, kind, queue, metadata, tags)
		VALUES ('available'::river_job_state, 0, 25, $1, $1, 1, jsonb_build_object('tenant_id', 'ten_job_otherkind', 'owner_actor_id', 'act_job_otherkind'), 'maintenance.other_job', 'default', '{}'::jsonb, ARRAY[]::text[])`, now)

	// 7. Tied generated_at timestamps across multiple owners AND multiple editions for the same owner
	//    (verifies deterministic edition_day DESC, locale ASC tie-breaking and keyset progression).
	tiedTS := now.Add(-12 * time.Hour)
	for i := 1; i <= 3; i++ {
		tid := fmt.Sprintf("ten_tied_%02d", i)
		aid := fmt.Sprintf("act_tied_%02d", i)
		acc := fmt.Sprintf("acc_tied_%02d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "UTC", now)
		// Two editions at the exact same generated_at with different edition_day and locale.
		seedPulseEditionRowPG(t, pool, tid, aid, "2026-12-26", "en", tiedTS)
		seedPulseEditionRowPG(t, pool, tid, aid, "2026-12-27", "zh-CN", tiedTS)
		seedPulseEditionRowPG(t, pool, tid, aid, "2026-12-27", "en", tiedTS)
	}

	mustExecPG(t, pool, "ANALYZE")

	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		t.Run(mode, func(t *testing.T) {
			withPlanCacheModeConn(t, ctx, pool, mode, func(conn *pgx.Conn) {
				q := store.New(conn)

				// Full keyset sweep with page size 2 across NULL -> non-NULL boundary and tied timestamps.
				var cur *synthesisCursor
				totalSeen := 0
				for page := 0; page < 40; page++ {
					params := store.ListPulseSynthesisCandidateOwnersParams{
						IncrementalCutoff: toPGTimestamptz(incCutoff),
						InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
						LimitRows:         2,
					}
					if cur != nil {
						params.HasCursor = true
						params.CursorHasGeneratedAt = cur.hasGeneratedAt
						if cur.hasGeneratedAt {
							params.CursorGeneratedAt = toPGTimestamptz(cur.generatedAt)
						}
						params.CursorTenantID = cur.tenantID
						params.CursorOwnerActorID = cur.ownerActorID
					}

					got, err := q.ListPulseSynthesisCandidateOwners(ctx, params)
					if err != nil {
						t.Fatalf("page %d live query failed: %v", page, err)
					}
					want := queryReferenceCandidatesPG(t, ctx, conn, params)
					if !reflect.DeepEqual(toComparableCandidates(got), toComparableCandidates(want)) {
						t.Fatalf("page %d parity mismatch:\ngot:  %+v\nwant: %+v", page, toComparableCandidates(got), toComparableCandidates(want))
					}
					totalSeen += len(got)
					if len(got) == 0 {
						break
					}
					lastCur := cursorFromCandidate(got[len(got)-1])
					cur = &lastCur
				}
				if totalSeen != 14 {
					t.Fatalf("expected 14 eligible edge-case candidates, got %d", totalSeen)
				}

				// Defensive cursor & WindowAgg frame-boundary combinations:
				// - LimitRows = 0, 1, exact NULL count (9), exact NULL count + 1 (10)
				// - HasCursor=false with CursorHasGeneratedAt=true
				// - HasCursor=true with CursorHasGeneratedAt=true and NULL CursorGeneratedAt
				edgeParams := []store.ListPulseSynthesisCandidateOwnersParams{
					{
						IncrementalCutoff: toPGTimestamptz(incCutoff),
						InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
						LimitRows:         0,
					},
					{
						IncrementalCutoff: toPGTimestamptz(incCutoff),
						InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
						LimitRows:         1,
					},
					{
						IncrementalCutoff: toPGTimestamptz(incCutoff),
						InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
						LimitRows:         9,
					},
					{
						IncrementalCutoff: toPGTimestamptz(incCutoff),
						InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
						LimitRows:         10,
					},
					{
						IncrementalCutoff:    toPGTimestamptz(incCutoff),
						InFlightCutoff:       toPGTimestamptz(inFlightCutoff),
						HasCursor:            false,
						CursorHasGeneratedAt: true,
						CursorTenantID:       "ten_zzz",
						CursorOwnerActorID:   "act_zzz",
						LimitRows:            5,
					},
					{
						IncrementalCutoff:    toPGTimestamptz(incCutoff),
						InFlightCutoff:       toPGTimestamptz(inFlightCutoff),
						HasCursor:            true,
						CursorHasGeneratedAt: true,
						CursorGeneratedAt:    pgtype.Timestamptz{Valid: false},
						CursorTenantID:       "ten_000",
						CursorOwnerActorID:   "act_000",
						LimitRows:            5,
					},
				}
				for idx, ep := range edgeParams {
					got, err := q.ListPulseSynthesisCandidateOwners(ctx, ep)
					if err != nil {
						t.Fatalf("edge cursor case %d failed: %v", idx, err)
					}
					want := queryReferenceCandidatesPG(t, ctx, conn, ep)
					if !reflect.DeepEqual(toComparableCandidates(got), toComparableCandidates(want)) {
						t.Fatalf("edge cursor case %d mismatch:\ngot:  %+v\nwant: %+v", idx, toComparableCandidates(got), toComparableCandidates(want))
					}
				}
			})
		})
	}
}

func TestListPulseSynthesisCandidateOwnersFiveHundredParityAndWorkloadGuardPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	const nUsers = 1000
	seedPulseWorkloadDatasetPG(t, pool, nUsers, 6)
	mustExecPG(t, pool, "VACUUM ANALYZE")

	clock := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)
	incCutoff := clock.Add(-IncrementalSynthesisCooldown)
	inFlightCutoff := clock.Add(-GeneratingInFlightWindow)

	liveSQL := captureLiveCandidateOwnersSQL(t)

	// Build complete independent reference candidate ordering once.
	var fullRef []store.ListPulseSynthesisCandidateOwnersRow
	withPlanCacheModeConn(t, ctx, pool, "force_custom_plan", func(conn *pgx.Conn) {
		fullRef = queryReferenceCandidatesPG(t, ctx, conn, store.ListPulseSynthesisCandidateOwnersParams{
			IncrementalCutoff: toPGTimestamptz(incCutoff),
			InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
			LimitRows:         int32(nUsers + 10),
		})
	})
	if len(fullRef) != 764 {
		t.Fatalf("expected 764 eligible candidates for 1,000-user #2961 dataset, got %d", len(fullRef))
	}

	nullCount := 0
	for _, r := range fullRef {
		if !r.LastGeneratedAt.Valid {
			nullCount++
		}
	}
	nonNullCount := len(fullRef) - nullCount
	if nullCount < 150 || nonNullCount < 400 {
		t.Fatalf("unexpected NULL/non-NULL split: null=%d non_null=%d", nullCount, nonNullCount)
	}

	cNull := cursorFromCandidate(fullRef[99])
	cBoundary := cursorFromCandidate(fullRef[nullCount-40])
	cMid := cursorFromCandidate(fullRef[nullCount+nonNullCount/2])
	cLast := cursorFromCandidate(fullRef[len(fullRef)-1])

	makeParams := func(cur *synthesisCursor, limit int32) store.ListPulseSynthesisCandidateOwnersParams {
		p := store.ListPulseSynthesisCandidateOwnersParams{
			IncrementalCutoff: toPGTimestamptz(incCutoff),
			InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
			LimitRows:         limit,
		}
		if cur != nil {
			p.HasCursor = true
			p.CursorHasGeneratedAt = cur.hasGeneratedAt
			if cur.hasGeneratedAt {
				p.CursorGeneratedAt = toPGTimestamptz(cur.generatedAt)
			}
			p.CursorTenantID = cur.tenantID
			p.CursorOwnerActorID = cur.ownerActorID
		}
		return p
	}

	pastMaxCur := synthesisCursor{
		hasGeneratedAt: true,
		generatedAt:    clock,
		tenantID:       "ten_999999",
		ownerActorID:   "act_999999",
	}

	probeCases := []struct {
		name                    string
		params                  store.ListPulseSynthesisCandidateOwnersParams
		wantRows                int
		maxOwnerTableLoops      int64
		maxEditionsLoops        int64
		maxEditionsRowsScanned  int64
		maxEditionsBuffers      int64
		maxTotalBuffers         int64
		requireWindowAggRunCond bool
	}{
		{
			name:                    "first_page",
			params:                  makeParams(nil, 100),
			wantRows:                100,
			maxOwnerTableLoops:      1,
			maxEditionsLoops:        350,
			maxEditionsRowsScanned:  350,
			maxEditionsBuffers:      700,
			maxTotalBuffers:         1250,
			requireWindowAggRunCond: true,
		},
		{
			name:                    "null_cursor_page",
			params:                  makeParams(&cNull, 100),
			wantRows:                100,
			maxOwnerTableLoops:      1,
			maxEditionsLoops:        350,
			maxEditionsRowsScanned:  350,
			maxEditionsBuffers:      700,
			maxTotalBuffers:         1250,
			requireWindowAggRunCond: true,
		},
		{
			name:                    "boundary_page",
			params:                  makeParams(&cBoundary, 100),
			wantRows:                100,
			maxOwnerTableLoops:      1,
			maxEditionsLoops:        1050,
			maxEditionsRowsScanned:  1050,
			maxEditionsBuffers:      2200,
			maxTotalBuffers:         2750,
			requireWindowAggRunCond: true,
		},
		{
			name:                   "middle_page",
			params:                 makeParams(&cMid, 100),
			wantRows:               100,
			maxOwnerTableLoops:     1,
			maxEditionsLoops:       1050,
			maxEditionsRowsScanned: 1050,
			maxEditionsBuffers:     2300,
			maxTotalBuffers:        2850,
		},
		{
			name:                   "empty_after_last",
			params:                 makeParams(&cLast, 100),
			wantRows:               0,
			maxOwnerTableLoops:     1,
			maxEditionsLoops:       780,
			maxEditionsRowsScanned: 10,
			maxEditionsBuffers:     1600,
			maxTotalBuffers:        1750,
		},
		{
			name:                   "empty_past_max",
			params:                 makeParams(&pastMaxCur, 100),
			wantRows:               0,
			maxOwnerTableLoops:     1,
			maxEditionsLoops:       780,
			maxEditionsRowsScanned: 0,
			maxEditionsBuffers:     1600,
			maxTotalBuffers:        1750,
		},
		{
			name: "empty_null_cursor_ts_short_circuit",
			params: store.ListPulseSynthesisCandidateOwnersParams{
				IncrementalCutoff:    toPGTimestamptz(incCutoff),
				InFlightCutoff:       toPGTimestamptz(inFlightCutoff),
				HasCursor:            true,
				CursorHasGeneratedAt: true,
				CursorGeneratedAt:    pgtype.Timestamptz{Valid: false},
				CursorTenantID:       "ten_000001",
				CursorOwnerActorID:   "act_000001",
				LimitRows:            100,
			},
			wantRows:               0,
			maxOwnerTableLoops:     0,
			maxEditionsLoops:       0,
			maxEditionsRowsScanned: 0,
			maxEditionsBuffers:     0,
			maxTotalBuffers:        0,
		},
	}

	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		t.Run(mode, func(t *testing.T) {
			withPlanCacheModeConn(t, ctx, pool, mode, func(conn *pgx.Conn) {
				q := store.New(conn)
				const explainStmt = "pulse_cand_explain"
				if _, err := conn.Exec(ctx, "PREPARE "+explainStmt+" "+candidateExplainPrepareTypes+" AS "+liveSQL); err != nil {
					t.Fatalf("prepare live candidate query: %v", err)
				}

				// 1. Continuous 5-page x 100 = 500-candidate exact parity check.
				got500 := make([]store.ListPulseSynthesisCandidateOwnersRow, 0, 500)
				seen := make(map[synthesisOwnerKey]struct{}, 500)
				var cur *synthesisCursor
				for page := 0; page < 5; page++ {
					rows, err := q.ListPulseSynthesisCandidateOwners(ctx, makeParams(cur, 100))
					if err != nil {
						t.Fatalf("500-parity page %d failed: %v", page, err)
					}
					if len(rows) != 100 {
						t.Fatalf("500-parity page %d returned %d rows, want 100", page, len(rows))
					}
					for _, r := range rows {
						k := synthesisOwnerKey{tenantID: r.TenantID, ownerActorID: r.OwnerActorID}
						if _, dup := seen[k]; dup {
							t.Fatalf("500-parity duplicate candidate %+v on page %d", k, page)
						}
						seen[k] = struct{}{}
					}
					got500 = append(got500, rows...)
					next := cursorFromCandidate(rows[len(rows)-1])
					cur = &next
				}
				if !reflect.DeepEqual(toComparableCandidates(got500), toComparableCandidates(fullRef[:500])) {
					t.Fatalf("500-candidate parity mismatch under %s", mode)
				}

				// 2. Per-cursor parity + EXPLAIN (ANALYZE, BUFFERS) workload guard.
				for _, tc := range probeCases {
					got, err := q.ListPulseSynthesisCandidateOwners(ctx, tc.params)
					if err != nil {
						t.Fatalf("%s query failed: %v", tc.name, err)
					}
					want := queryReferenceCandidatesPG(t, ctx, conn, tc.params)
					if len(got) != tc.wantRows {
						t.Fatalf("%s returned %d rows, want %d", tc.name, len(got), tc.wantRows)
					}
					if !reflect.DeepEqual(toComparableCandidates(got), toComparableCandidates(want)) {
						t.Fatalf("%s parity mismatch under %s", tc.name, mode)
					}

					ex := explainCandidateOwnersPG(t, ctx, conn, explainStmt, tc.params)
					totalBuffers := ex.SharedHit + ex.SharedRead
					if ex.ActorsLoops > tc.maxOwnerTableLoops ||
						ex.CurationLoops > tc.maxOwnerTableLoops ||
						ex.StateLoops > tc.maxOwnerTableLoops ||
						ex.RiverJobLoops > tc.maxOwnerTableLoops {
						t.Fatalf("%s (%s): owner table scans exceeded guard=%d (actors=%d cur=%d state=%d river=%d)",
							tc.name, mode, tc.maxOwnerTableLoops, ex.ActorsLoops, ex.CurationLoops, ex.StateLoops, ex.RiverJobLoops)
					}
					if ex.EditionsSeqScans > 0 || ex.EditionsPkeyScans > 0 {
						t.Fatalf("%s (%s): unexpected personal_pulse_editions scan plan (seq_scans=%d pkey_scans=%d)",
							tc.name, mode, ex.EditionsSeqScans, ex.EditionsPkeyScans)
					}
					if ex.EditionsHeapFetches > 0 {
						t.Fatalf("%s (%s): expected Index-Only Scan with 0 heap fetches after VACUUM ANALYZE, got %d",
							tc.name, mode, ex.EditionsHeapFetches)
					}
					if tc.requireWindowAggRunCond && ex.WindowAggRunConditions == 0 {
						t.Fatalf("%s (%s): expected WindowAgg Run Condition for bounded NULL-history early-stop",
							tc.name, mode)
					}
					if ex.EditionsLoops > tc.maxEditionsLoops {
						t.Fatalf("%s (%s): personal_pulse_editions loops=%d exceeds guard=%d",
							tc.name, mode, ex.EditionsLoops, tc.maxEditionsLoops)
					}
					if ex.EditionsRowsScanned > tc.maxEditionsRowsScanned {
						t.Fatalf("%s (%s): personal_pulse_editions scanned_rows=%d exceeds guard=%d",
							tc.name, mode, ex.EditionsRowsScanned, tc.maxEditionsRowsScanned)
					}
					if ex.EditionsBuffers > tc.maxEditionsBuffers {
						t.Fatalf("%s (%s): personal_pulse_editions buffers=%d exceeds guard=%d",
							tc.name, mode, ex.EditionsBuffers, tc.maxEditionsBuffers)
					}
					if totalBuffers > tc.maxTotalBuffers {
						t.Fatalf("%s (%s): total buffers=%d (hit=%d read=%d) exceeds guard=%d",
							tc.name, mode, totalBuffers, ex.SharedHit, ex.SharedRead, tc.maxTotalBuffers)
					}
					t.Logf("WORKLOAD_1K_6ED[%s/%s]: rows=%d hit=%d read=%d ed_buf=%d actors=%d cur=%d st=%d river=%d ed_loops=%d ed_rows=%d heap_fetches=%d run_cond=%d exec_ms=%.3f",
						mode, tc.name, ex.Rows, ex.SharedHit, ex.SharedRead, ex.EditionsBuffers,
						ex.ActorsLoops, ex.CurationLoops, ex.StateLoops, ex.RiverJobLoops,
						ex.EditionsLoops, ex.EditionsRowsScanned, ex.EditionsHeapFetches, ex.WindowAggRunConditions, ex.ExecutionMS)
				}
			})
		})
	}

	// 3. End-to-end EnqueueDueSynthesisJobs multi-page sweep & wrap-around check.
	svc := NewService(pool, nil, nil, nil, logger)
	svc.SetSynthesisEnqueuer(NewRiverSynthesisEnqueuer(pool))
	svc.nowFn = func() time.Time { return clock }

	n1, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 1 EnqueueDueSynthesisJobs failed: %v", err)
	}
	st1 := svc.lastSynthesisSweepStats()
	if n1 != 0 || st1.PagesFetched != 5 || st1.RowsScanned != 500 || st1.Wrapped {
		t.Fatalf("Round 1 unexpected stats: n=%d stats=%+v", n1, st1)
	}

	n2, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 2 EnqueueDueSynthesisJobs failed: %v", err)
	}
	st2 := svc.lastSynthesisSweepStats()
	if n2 != 0 || st2.RowsScanned != 500 || !st2.Wrapped || !st2.ReachedEOF {
		t.Fatalf("Round 2 unexpected wrap-around stats: n=%d stats=%+v", n2, st2)
	}
}

func TestListPulseSynthesisCandidateOwnersLongHistoryScalingGuardPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()

	// 1,000 owners x 90 editions/history-owner = 60,030 edition rows.
	// Guards against O(total_editions) regressions (such as full-table GROUP BY
	// or pkey backward filtering over historical editions) across both plan modes.
	const (
		nUsers          = 1000
		editionsPerUser = 90
	)
	seedPulseWorkloadDatasetPG(t, pool, nUsers, editionsPerUser)
	mustExecPG(t, pool, "VACUUM ANALYZE")

	clock := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)
	incCutoff := clock.Add(-IncrementalSynthesisCooldown)
	inFlightCutoff := clock.Add(-GeneratingInFlightWindow)

	liveSQL := captureLiveCandidateOwnersSQL(t)

	var fullRef []store.ListPulseSynthesisCandidateOwnersRow
	withPlanCacheModeConn(t, ctx, pool, "force_custom_plan", func(conn *pgx.Conn) {
		fullRef = queryReferenceCandidatesPG(t, ctx, conn, store.ListPulseSynthesisCandidateOwnersParams{
			IncrementalCutoff: toPGTimestamptz(incCutoff),
			InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
			LimitRows:         int32(nUsers + 10),
		})
	})
	if len(fullRef) != 764 {
		t.Fatalf("expected 764 eligible candidates for 1k x 90 dataset, got %d", len(fullRef))
	}

	nullCount := 0
	for _, r := range fullRef {
		if !r.LastGeneratedAt.Valid {
			nullCount++
		}
	}
	nonNullCount := len(fullRef) - nullCount
	cNull := cursorFromCandidate(fullRef[99])
	cMid := cursorFromCandidate(fullRef[nullCount+nonNullCount/2])
	cLast := cursorFromCandidate(fullRef[len(fullRef)-1])

	makeParams := func(cur *synthesisCursor, limit int32) store.ListPulseSynthesisCandidateOwnersParams {
		p := store.ListPulseSynthesisCandidateOwnersParams{
			IncrementalCutoff: toPGTimestamptz(incCutoff),
			InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
			LimitRows:         limit,
		}
		if cur != nil {
			p.HasCursor = true
			p.CursorHasGeneratedAt = cur.hasGeneratedAt
			if cur.hasGeneratedAt {
				p.CursorGeneratedAt = toPGTimestamptz(cur.generatedAt)
			}
			p.CursorTenantID = cur.tenantID
			p.CursorOwnerActorID = cur.ownerActorID
		}
		return p
	}

	pastMaxCur := synthesisCursor{
		hasGeneratedAt: true,
		generatedAt:    clock,
		tenantID:       "ten_999999",
		ownerActorID:   "act_999999",
	}

	// With 60,030 total editions, an O(total_editions) GROUP BY scan reads
	// 60,030 rows per page, and a pkey-filtered latest_ed reads ~9,000 rows on
	// middle_page. Index-Only per-owner probing keeps scanned rows O(owners)
	// (<= 350 on NULL prefix, <= 1,050 on middle_page, 0 on empty_past_max).
	cases := []struct {
		name                    string
		params                  store.ListPulseSynthesisCandidateOwnersParams
		wantRows                int
		maxEditionsLoops        int64
		maxEditionsRowsScanned  int64
		maxEditionsBuffers      int64
		maxTotalBuffers         int64
		requireWindowAggRunCond bool
	}{
		{
			name:                    "first_page",
			params:                  makeParams(nil, 100),
			wantRows:                100,
			maxEditionsLoops:        350,
			maxEditionsRowsScanned:  350,
			maxEditionsBuffers:      1000,
			maxTotalBuffers:         1600,
			requireWindowAggRunCond: true,
		},
		{
			name:                    "null_cursor_page",
			params:                  makeParams(&cNull, 100),
			wantRows:                100,
			maxEditionsLoops:        350,
			maxEditionsRowsScanned:  350,
			maxEditionsBuffers:      1000,
			maxTotalBuffers:         1600,
			requireWindowAggRunCond: true,
		},
		{
			name:                   "middle_page",
			params:                 makeParams(&cMid, 100),
			wantRows:               100,
			maxEditionsLoops:       1050,
			maxEditionsRowsScanned: 1050,
			maxEditionsBuffers:     3350,
			maxTotalBuffers:        3950,
		},
		{
			name:                   "empty_after_last",
			params:                 makeParams(&cLast, 100),
			wantRows:               0,
			maxEditionsLoops:       780,
			maxEditionsRowsScanned: 10,
			maxEditionsBuffers:     2400,
			maxTotalBuffers:        2600,
		},
		{
			name:                   "empty_past_max",
			params:                 makeParams(&pastMaxCur, 100),
			wantRows:               0,
			maxEditionsLoops:       780,
			maxEditionsRowsScanned: 0,
			maxEditionsBuffers:     2400,
			maxTotalBuffers:        2600,
		},
	}

	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		t.Run(mode, func(t *testing.T) {
			withPlanCacheModeConn(t, ctx, pool, mode, func(conn *pgx.Conn) {
				q := store.New(conn)
				const explainStmt = "pulse_cand_long_hist_explain"
				if _, err := conn.Exec(ctx, "PREPARE "+explainStmt+" "+candidateExplainPrepareTypes+" AS "+liveSQL); err != nil {
					t.Fatalf("prepare live candidate query: %v", err)
				}

				for _, tc := range cases {
					got, err := q.ListPulseSynthesisCandidateOwners(ctx, tc.params)
					if err != nil {
						t.Fatalf("%s query failed: %v", tc.name, err)
					}
					want := queryReferenceCandidatesPG(t, ctx, conn, tc.params)
					if len(got) != tc.wantRows {
						t.Fatalf("%s returned %d rows, want %d", tc.name, len(got), tc.wantRows)
					}
					if !reflect.DeepEqual(toComparableCandidates(got), toComparableCandidates(want)) {
						t.Fatalf("%s parity mismatch under %s", tc.name, mode)
					}

					ex := explainCandidateOwnersPG(t, ctx, conn, explainStmt, tc.params)
					totalBuffers := ex.SharedHit + ex.SharedRead
					if ex.ActorsLoops > 1 || ex.CurationLoops > 1 || ex.StateLoops > 1 || ex.RiverJobLoops > 1 {
						t.Fatalf("%s (%s): owner table scans exceeded 1 (actors=%d cur=%d state=%d river=%d)",
							tc.name, mode, ex.ActorsLoops, ex.CurationLoops, ex.StateLoops, ex.RiverJobLoops)
					}
					if ex.EditionsSeqScans > 0 || ex.EditionsPkeyScans > 0 {
						t.Fatalf("%s (%s): unexpected personal_pulse_editions scan plan (seq_scans=%d pkey_scans=%d)",
							tc.name, mode, ex.EditionsSeqScans, ex.EditionsPkeyScans)
					}
					if ex.EditionsHeapFetches > 0 {
						t.Fatalf("%s (%s): expected Index-Only Scan with 0 heap fetches after VACUUM ANALYZE, got %d",
							tc.name, mode, ex.EditionsHeapFetches)
					}
					if tc.requireWindowAggRunCond && ex.WindowAggRunConditions == 0 {
						t.Fatalf("%s (%s): expected WindowAgg Run Condition for bounded NULL-history early-stop",
							tc.name, mode)
					}
					if ex.EditionsLoops > tc.maxEditionsLoops {
						t.Fatalf("%s (%s): personal_pulse_editions loops=%d exceeds guard=%d",
							tc.name, mode, ex.EditionsLoops, tc.maxEditionsLoops)
					}
					if ex.EditionsRowsScanned > tc.maxEditionsRowsScanned {
						t.Fatalf("%s (%s): personal_pulse_editions scanned_rows=%d exceeds guard=%d (O(total_editions) regression)",
							tc.name, mode, ex.EditionsRowsScanned, tc.maxEditionsRowsScanned)
					}
					if ex.EditionsBuffers > tc.maxEditionsBuffers {
						t.Fatalf("%s (%s): personal_pulse_editions buffers=%d exceeds guard=%d",
							tc.name, mode, ex.EditionsBuffers, tc.maxEditionsBuffers)
					}
					if totalBuffers > tc.maxTotalBuffers {
						t.Fatalf("%s (%s): total buffers=%d (hit=%d read=%d) exceeds guard=%d",
							tc.name, mode, totalBuffers, ex.SharedHit, ex.SharedRead, tc.maxTotalBuffers)
					}
					t.Logf("WORKLOAD_1K_90ED[%s/%s]: rows=%d hit=%d read=%d ed_buf=%d actors=%d cur=%d st=%d river=%d ed_loops=%d ed_rows=%d heap_fetches=%d run_cond=%d exec_ms=%.3f",
						mode, tc.name, ex.Rows, ex.SharedHit, ex.SharedRead, ex.EditionsBuffers,
						ex.ActorsLoops, ex.CurationLoops, ex.StateLoops, ex.RiverJobLoops,
						ex.EditionsLoops, ex.EditionsRowsScanned, ex.EditionsHeapFetches, ex.WindowAggRunConditions, ex.ExecutionMS)
				}
			})
		})
	}
}

func scanCandidateRowsPG(t *testing.T, rows pgx.Rows) []store.ListPulseSynthesisCandidateOwnersRow {
	t.Helper()
	defer rows.Close()
	items := make([]store.ListPulseSynthesisCandidateOwnersRow, 0)
	for rows.Next() {
		var r store.ListPulseSynthesisCandidateOwnersRow
		if err := rows.Scan(
			&r.TenantID,
			&r.OwnerActorID,
			&r.GenerationLanguage,
			&r.AutoNightlyEnabled,
			&r.LocalMorningHour,
			&r.Timezone,
			&r.LastGeneratedAt,
			&r.LastEditionDay,
			&r.SynthesisRequestedAt,
		); err != nil {
			t.Fatalf("scan candidate row: %v", err)
		}
		items = append(items, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate candidate rows: %v", err)
	}
	return items
}

func TestListPulseSynthesisCandidateOwnersRawSQLNullAndNegativeLimitPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()

	seedPulseWorkloadDatasetPG(t, pool, 30, 3)
	mustExecPG(t, pool, "VACUUM ANALYZE")

	clock := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)
	incCutoff := toPGTimestamptz(clock.Add(-IncrementalSynthesisCooldown))
	inFlightCutoff := toPGTimestamptz(clock.Add(-GeneratingInFlightWindow))
	liveSQL := captureLiveCandidateOwnersSQL(t)

	var fullRef []store.ListPulseSynthesisCandidateOwnersRow
	withPlanCacheModeConn(t, ctx, pool, "force_custom_plan", func(conn *pgx.Conn) {
		fullRef = queryReferenceCandidatesPG(t, ctx, conn, store.ListPulseSynthesisCandidateOwnersParams{
			IncrementalCutoff: incCutoff,
			InFlightCutoff:    inFlightCutoff,
			LimitRows:         100,
		})
	})
	nullCount := 0
	for _, r := range fullRef {
		if !r.LastGeneratedAt.Valid {
			nullCount++
		}
	}
	if nullCount < 3 || len(fullRef)-nullCount < 3 {
		t.Fatalf("expected both NULL and timed candidates in 30-user dataset, got total=%d null=%d", len(fullRef), nullCount)
	}

	cNull := cursorFromCandidate(fullRef[1])
	cTimed := cursorFromCandidate(fullRef[nullCount+1])

	type rawCursorCase struct {
		name           string
		hasCursor      bool
		curHasGen      bool
		curTenantID    string
		curOwnerID     string
		curGeneratedAt pgtype.Timestamptz
		wantNonEmpty   bool
	}
	nullLimitCases := []rawCursorCase{
		{
			name:         "first_page",
			wantNonEmpty: true,
		},
		{
			name:         "null_cursor_page",
			hasCursor:    true,
			curHasGen:    false,
			curTenantID:  cNull.tenantID,
			curOwnerID:   cNull.ownerActorID,
			wantNonEmpty: true,
		},
		{
			name:           "timed_cursor_page",
			hasCursor:      true,
			curHasGen:      true,
			curTenantID:    cTimed.tenantID,
			curOwnerID:     cTimed.ownerActorID,
			curGeneratedAt: toPGTimestamptz(cTimed.generatedAt),
			wantNonEmpty:   true,
		},
	}

	negLimitCases := append(append([]rawCursorCase(nil), nullLimitCases...), rawCursorCase{
		name:           "null_cursor_ts_defensive",
		hasCursor:      true,
		curHasGen:      true,
		curTenantID:    "ten_000001",
		curOwnerID:     "act_000001",
		curGeneratedAt: pgtype.Timestamptz{Valid: false},
	})

	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		t.Run(mode, func(t *testing.T) {
			withPlanCacheModeConn(t, ctx, pool, mode, func(conn *pgx.Conn) {
				// 1. Raw SQL LIMIT NULL must match PostgreSQL unbounded LIMIT NULL semantics.
				nullLimit := pgtype.Int4{Valid: false}
				for _, tc := range nullLimitCases {
					liveRows, err := conn.Query(ctx, liveSQL,
						inFlightCutoff,
						tc.hasCursor,
						tc.curTenantID,
						tc.curOwnerID,
						tc.curHasGen,
						nullLimit,
						incCutoff,
						tc.curGeneratedAt,
					)
					if err != nil {
						t.Fatalf("%s LIMIT NULL live query failed: %v", tc.name, err)
					}
					got := scanCandidateRowsPG(t, liveRows)

					refRows, err := conn.Query(ctx, referencePulseSynthesisCandidatesSQL,
						incCutoff,
						inFlightCutoff,
						tc.hasCursor,
						tc.curHasGen,
						tc.curTenantID,
						tc.curOwnerID,
						tc.curGeneratedAt,
						nullLimit,
					)
					if err != nil {
						t.Fatalf("%s LIMIT NULL reference query failed: %v", tc.name, err)
					}
					want := scanCandidateRowsPG(t, refRows)

					if tc.wantNonEmpty && len(got) == 0 {
						t.Fatalf("%s LIMIT NULL returned 0 rows under %s, want %d unbounded rows", tc.name, mode, len(want))
					}
					if !reflect.DeepEqual(toComparableCandidates(got), toComparableCandidates(want)) {
						t.Fatalf("%s LIMIT NULL parity mismatch under %s: got=%d want=%d", tc.name, mode, len(got), len(want))
					}
				}

				// 2. Negative LIMIT (-1) must raise SQLSTATE 2201W on both live and reference SQL.
				negLimit := pgtype.Int4{Int32: -1, Valid: true}
				for _, tc := range negLimitCases {
					liveRows, err := conn.Query(ctx, liveSQL,
						inFlightCutoff,
						tc.hasCursor,
						tc.curTenantID,
						tc.curOwnerID,
						tc.curHasGen,
						negLimit,
						incCutoff,
						tc.curGeneratedAt,
					)
					if err == nil {
						liveRows.Close()
						err = liveRows.Err()
					}
					var pgErr *pgconn.PgError
					if !errors.As(err, &pgErr) || pgErr.Code != "2201W" {
						t.Fatalf("%s LIMIT -1 live query under %s: got err=%v, want SQLSTATE 2201W", tc.name, mode, err)
					}

					refRows, refErr := conn.Query(ctx, referencePulseSynthesisCandidatesSQL,
						incCutoff,
						inFlightCutoff,
						tc.hasCursor,
						tc.curHasGen,
						tc.curTenantID,
						tc.curOwnerID,
						tc.curGeneratedAt,
						negLimit,
					)
					if refErr == nil {
						refRows.Close()
						refErr = refRows.Err()
					}
					var refPGErr *pgconn.PgError
					if !errors.As(refErr, &refPGErr) || refPGErr.Code != "2201W" {
						t.Fatalf("%s LIMIT -1 reference query under %s: got err=%v, want SQLSTATE 2201W", tc.name, mode, refErr)
					}
				}
			})
		})
	}
}
