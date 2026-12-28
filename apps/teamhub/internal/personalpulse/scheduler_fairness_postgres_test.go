package personalpulse

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func seedPulseOwnerWithCurationPG(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, actorID, accountID, genLang string,
	autoNightly bool,
	morningHour int,
	tz string,
	updatedAt time.Time,
) {
	t.Helper()
	mustExecPG(t, pool, `INSERT INTO public.accounts (id, email, password_hash, generation_language)
		VALUES ($1, $1 || '@example.com', 'x', $2)`, accountID, genLang)
	mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id)
		VALUES ($1, $2, 'human', $3, $4)`, actorID, tenantID, "Owner "+actorID, accountID)
	mustExecPG(t, pool, `INSERT INTO public.personal_pulse_curation (
		tenant_id, owner_actor_id, auto_nightly_enabled, local_morning_hour, timezone, updated_at
	) VALUES ($1, $2, $3, $4, $5, $6)`,
		tenantID, actorID, autoNightly, int16(morningHour), tz, updatedAt)
}

func seedPulseEditionRowPG(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, actorID, editionDay, locale string,
	generatedAt time.Time,
) {
	t.Helper()
	mustExecPG(t, pool, `INSERT INTO public.personal_pulse_editions (
		tenant_id, owner_actor_id, edition_day, locale, edition_slot, headline, summary_narration,
		generation_source, generated_at, updated_at
	) VALUES ($1, $2, $3::date, $4, 'morning', 'Cached headline', 'Cached summary', 'llm', $5, $5)`,
		tenantID, actorID, editionDay, locale, generatedAt)
}

type pulseRiverJobRow struct {
	TenantID     string
	OwnerActorID string
	EditionDay   string
	Locale       string
	State        string
}

func listPulseRiverJobsPG(t *testing.T, pool *pgxpool.Pool) []pulseRiverJobRow {
	t.Helper()
	rows, err := pool.Query(context.Background(), `
		SELECT
			args->>'tenant_id',
			args->>'owner_actor_id',
			args->>'edition_day',
			args->>'locale',
			state::text
		FROM public.river_job
		WHERE kind = 'maintenance.personal_pulse_synthesize'
		ORDER BY id ASC`)
	if err != nil {
		t.Fatalf("query river_job: %v", err)
	}
	defer rows.Close()
	var out []pulseRiverJobRow
	for rows.Next() {
		var r pulseRiverJobRow
		if err := rows.Scan(&r.TenantID, &r.OwnerActorID, &r.EditionDay, &r.Locale, &r.State); err != nil {
			t.Fatalf("scan river_job: %v", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate river_job: %v", err)
	}
	return out
}

func TestEnqueueDueSynthesisJobsDisabledPrefixDoesNotStarveCrossTenantOwnerPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	baseClock := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	for i := 1; i <= 101; i++ {
		tid := fmt.Sprintf("ten_s1_%03d", i)
		aid := fmt.Sprintf("act_s1_%03d", i)
		acc := fmt.Sprintf("acc_s1_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", i == 101, 7, "UTC", baseClock)
	}

	svc := NewService(pool, nil, nil, nil, logger)
	svc.SetSynthesisEnqueuer(NewRiverSynthesisEnqueuer(pool))
	svc.nowFn = func() time.Time { return baseClock }

	// Round 1 must skip all 100 disabled owners at SQL level and immediately enqueue tenant #101.
	n1, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 1 EnqueueDueSynthesisJobs failed: %v", err)
	}
	stats1 := svc.lastSynthesisSweepStats()
	if n1 != 1 {
		t.Fatalf("Round 1 enqueued=%d, want 1", n1)
	}
	if stats1.RowsScanned != 1 || stats1.PagesFetched != 1 {
		t.Fatalf("expected SQL filter to skip 100 disabled owners (rows_scanned=1 pages=1), got %+v", stats1)
	}

	jobsAfterR1 := listPulseRiverJobsPG(t, pool)
	if len(jobsAfterR1) != 1 || jobsAfterR1[0].TenantID != "ten_s1_101" || jobsAfterR1[0].OwnerActorID != "act_s1_101" || jobsAfterR1[0].EditionDay != "2026-12-27" {
		t.Fatalf("unexpected river jobs after Round 1: %+v", jobsAfterR1)
	}

	// Repeat dispatch at the exact same clock must produce 0 duplicates.
	nDup, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("same-clock repeat EnqueueDueSynthesisJobs failed: %v", err)
	}
	if nDup != 0 {
		t.Fatalf("same-clock repeat enqueued=%d, want 0", nDup)
	}

	// Simulate 95 more 15-minute rounds (96 rounds total) while job #101 is pending:
	// 0 disabled owners ever enqueue and 0 duplicate jobs are created.
	totalExtra := 0
	for r := 1; r < 96; r++ {
		tick := baseClock.Add(time.Duration(r) * 15 * time.Minute)
		svc.nowFn = func() time.Time { return tick }
		n, err := svc.EnqueueDueSynthesisJobs(ctx)
		if err != nil {
			t.Fatalf("round %d failed: %v", r+1, err)
		}
		totalExtra += n
	}
	if totalExtra != 0 {
		t.Fatalf("expected 0 extra enqueues across remaining 95 rounds while job pending, got %d", totalExtra)
	}
	if got := listPulseRiverJobsPG(t, pool); len(got) != 1 {
		t.Fatalf("expected exactly 1 river job after 96 rounds, got %d", len(got))
	}

	// Simulate completion of the 2026-12-27 edition: same local date must enqueue 0,
	// next local morning (2026-12-28 07:00 UTC) must enqueue exactly tenant #101 again.
	seedPulseEditionRowPG(t, pool, "ten_s1_101", "act_s1_101", "2026-12-27", "en", baseClock.Add(2*time.Minute))
	mustExecPG(t, pool, `UPDATE public.personal_pulse_state SET synthesis_requested_at = NULL WHERE tenant_id = 'ten_s1_101' AND owner_actor_id = 'act_s1_101'`)
	mustExecPG(t, pool, `UPDATE public.river_job SET state = 'completed', finalized_at = $1 WHERE kind = 'maintenance.personal_pulse_synthesize'`, baseClock.Add(2*time.Minute))

	sameDayClock := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	svc.nowFn = func() time.Time { return sameDayClock }
	if n, err := svc.EnqueueDueSynthesisJobs(ctx); err != nil || n != 0 {
		t.Fatalf("same local date after completion: n=%d err=%v, want 0", n, err)
	}

	nextMorningClock := time.Date(2026, 12, 28, 7, 0, 0, 0, time.UTC)
	svc.nowFn = func() time.Time { return nextMorningClock }
	nNextDay, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("next morning EnqueueDueSynthesisJobs failed: %v", err)
	}
	if nNextDay != 1 {
		t.Fatalf("next morning enqueued=%d, want 1", nNextDay)
	}
	allJobs := listPulseRiverJobsPG(t, pool)
	if len(allJobs) != 2 || allJobs[1].TenantID != "ten_s1_101" || allJobs[1].EditionDay != "2026-12-28" {
		t.Fatalf("expected second job only for ten_s1_101 on 2026-12-28, got %+v", allJobs)
	}
	t.Logf("AFTER_S1_101_TENANTS: round1=%d (rows_scanned=%d pages=%d), rounds2_to_96=%d, same_day_after_done=0, next_morning=%d",
		n1, stats1.RowsScanned, stats1.PagesFetched, totalExtra, nNextDay)
}

func TestEnqueueDueSynthesisJobsMixedTimezonesMultiPageAndLocalDateBoundaryPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	// At 2026-12-27 08:00 UTC:
	// - America/Los_Angeles (UTC-8) is 2026-12-27 00:00 (not due, morning_hour=7)
	// - Asia/Tokyo (UTC+9) is 2026-12-27 17:00 (due, morning_hour=7)
	// - Pacific/Kiritimati (UTC+14) is 2026-12-27 22:00 (due for 2026-12-27, and at 17:00 UTC is 2026-12-28 07:00!)
	clock1 := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	for i := 1; i <= 150; i++ {
		tid := fmt.Sprintf("ten_tz_a_%03d", i)
		aid := fmt.Sprintf("act_tz_a_%03d", i)
		acc := fmt.Sprintf("acc_tz_a_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "America/Los_Angeles", clock1)
	}
	for i := 1; i <= 5; i++ {
		tid := fmt.Sprintf("ten_tz_z_%03d", i)
		aid := fmt.Sprintf("act_tz_z_%03d", i)
		acc := fmt.Sprintf("acc_tz_z_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "Asia/Tokyo", clock1)
	}
	seedPulseOwnerWithCurationPG(t, pool, "ten_tz_z_999", "act_tz_z_999", "acc_tz_z_999", "en", true, 7, "Pacific/Kiritimati", clock1)

	svc := NewService(pool, nil, nil, nil, logger)
	svc.SetSynthesisEnqueuer(NewRiverSynthesisEnqueuer(pool))
	svc.nowFn = func() time.Time { return clock1 }

	// Round 1 must paginate past all 150 not-yet-due LA owners (2 pages) and enqueue all 6 due owners.
	n1, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 1 failed: %v", err)
	}
	stats1 := svc.lastSynthesisSweepStats()
	if n1 != 6 {
		t.Fatalf("Round 1 enqueued=%d, want 6 (5 Tokyo + 1 Kiritimati)", n1)
	}
	if stats1.PagesFetched != 2 || stats1.RowsScanned != 156 {
		t.Fatalf("expected 2 pages and 156 scanned rows, got %+v", stats1)
	}

	jobs1 := listPulseRiverJobsPG(t, pool)
	if len(jobs1) != 6 {
		t.Fatalf("expected 6 river jobs, got %d", len(jobs1))
	}
	for _, j := range jobs1 {
		if j.TenantID[:9] == "ten_tz_a_" {
			t.Fatalf("not-yet-due LA owner was enqueued prematurely: %+v", j)
		}
		if j.EditionDay != "2026-12-27" {
			t.Fatalf("expected edition_day=2026-12-27 for %+v", j)
		}
	}

	// Repeat at same clock -> 0 duplicates.
	if nDup, err := svc.EnqueueDueSynthesisJobs(ctx); err != nil || nDup != 0 {
		t.Fatalf("same-clock repeat: n=%d err=%v, want 0", nDup, err)
	}

	// Complete Kiritimati's 2026-12-27 edition, then advance to 2026-12-27 17:00 UTC:
	// - UTC date is still 2026-12-27, but Kiritimati local time is 2026-12-28 07:00 -> must enqueue 2026-12-28!
	// - LA local time is 2026-12-27 09:00 -> all 150 LA owners are now due (100 in Round 1 + 51 in Round 2)!
	seedPulseEditionRowPG(t, pool, "ten_tz_z_999", "act_tz_z_999", "2026-12-27", "en", clock1.Add(5*time.Minute))
	mustExecPG(t, pool, `UPDATE public.personal_pulse_state SET synthesis_requested_at = NULL WHERE tenant_id = 'ten_tz_z_999'`)
	mustExecPG(t, pool, `UPDATE public.river_job SET state = 'completed', finalized_at = $1 WHERE kind = 'maintenance.personal_pulse_synthesize' AND args->>'tenant_id' = 'ten_tz_z_999'`, clock1.Add(5*time.Minute))

	clock2 := time.Date(2026, 12, 27, 17, 0, 0, 0, time.UTC)
	svc.nowFn = func() time.Time { return clock2 }

	n2a, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("clock2 round 1 failed: %v", err)
	}
	n2b, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("clock2 round 2 failed: %v", err)
	}
	n2c, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("clock2 round 3 failed: %v", err)
	}
	if n2a != 100 || n2b != 51 || n2c != 0 {
		t.Fatalf("expected LA+Kiritimati split 100 + 51 + 0, got %d + %d + %d", n2a, n2b, n2c)
	}

	var kiritimatiNextDay int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.river_job
		WHERE kind = 'maintenance.personal_pulse_synthesize'
		  AND args->>'tenant_id' = 'ten_tz_z_999'
		  AND args->>'edition_day' = '2026-12-28'`).Scan(&kiritimatiNextDay); err != nil {
		t.Fatalf("query Kiritimati next-day job: %v", err)
	}
	if kiritimatiNextDay != 1 {
		t.Fatalf("expected 1 Kiritimati job for local date 2026-12-28 while UTC is 2026-12-27, got %d", kiritimatiNextDay)
	}
	t.Logf("AFTER_S2_MIXED_TZ: round1=%d/6 (rows_scanned=%d pages=%d), clock2_rounds=%d+%d+%d",
		n1, stats1.RowsScanned, stats1.PagesFetched, n2a, n2b, n2c)
}

func TestEnqueueDueSynthesisJobsOverHundredSimultaneouslyDueRespectsBudgetAndDrainsWithoutStarvationPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	baseClock := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	const totalDue = 140
	for i := 1; i <= totalDue; i++ {
		tid := fmt.Sprintf("ten_due_%03d", i)
		aid := fmt.Sprintf("act_due_%03d", i)
		acc := fmt.Sprintf("acc_due_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "UTC", baseClock)
	}

	svc := NewService(pool, nil, nil, nil, logger)
	svc.SetSynthesisEnqueuer(NewRiverSynthesisEnqueuer(pool))

	// Round 1 (08:00): strictly capped at per-round budget 100.
	svc.nowFn = func() time.Time { return baseClock }
	n1, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 1 failed: %v", err)
	}
	stats1 := svc.lastSynthesisSweepStats()
	if n1 != 100 || stats1.RowsScanned != 100 || stats1.PagesFetched != 1 {
		t.Fatalf("Round 1: n=%d stats=%+v, want n=100 rows=100 pages=1", n1, stats1)
	}

	// Round 2 (08:15, past 3m in-flight window while all 100 jobs are STILL pending in river_job
	// and last_generated_at is STILL NULL): must enqueue remaining 40.
	svc.nowFn = func() time.Time { return baseClock.Add(15 * time.Minute) }
	n2, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 2 failed: %v", err)
	}
	stats2 := svc.lastSynthesisSweepStats()
	if n2 != 40 {
		t.Fatalf("Round 2 enqueued=%d (stats=%+v), want 40", n2, stats2)
	}

	// Round 3 (08:30): all 140 have active River jobs -> must enqueue 0.
	svc.nowFn = func() time.Time { return baseClock.Add(30 * time.Minute) }
	n3, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 3 failed: %v", err)
	}
	if n3 != 0 {
		t.Fatalf("Round 3 enqueued=%d, want 0", n3)
	}

	jobs := listPulseRiverJobsPG(t, pool)
	if len(jobs) != totalDue {
		t.Fatalf("expected %d total river jobs, got %d", totalDue, len(jobs))
	}
	uniqueOwners := make(map[string]struct{}, totalDue)
	for _, j := range jobs {
		uniqueOwners[j.TenantID+"|"+j.OwnerActorID] = struct{}{}
	}
	if len(uniqueOwners) != totalDue {
		t.Fatalf("expected %d distinct owners enqueued, got %d", totalDue, len(uniqueOwners))
	}

	// Also verify process-restart resilience (nil in-memory cursor on a fresh Service):
	// add 15 more due owners while the first 140 jobs remain pending in river_job.
	for i := totalDue + 1; i <= totalDue+15; i++ {
		tid := fmt.Sprintf("ten_due_%03d", i)
		aid := fmt.Sprintf("act_due_%03d", i)
		acc := fmt.Sprintf("acc_due_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "UTC", baseClock)
	}
	freshSvc := NewService(pool, nil, nil, nil, logger)
	freshSvc.SetSynthesisEnqueuer(NewRiverSynthesisEnqueuer(pool))
	freshSvc.nowFn = func() time.Time { return baseClock.Add(45 * time.Minute) }
	nRestart, err := freshSvc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("fresh Service round failed: %v", err)
	}
	if nRestart != 15 {
		t.Fatalf("fresh Service after restart enqueued=%d, want 15", nRestart)
	}
	t.Logf("AFTER_S3_140_DUE: round1=%d round2=%d round3=%d distinct_river_jobs=%d/140 restart_extra=%d",
		n1, n2, n3, len(uniqueOwners), nRestart)
}

func TestEnqueueDueSynthesisJobsBoundedScanBudgetAndWrapAroundFairnessPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	// 120 enabled not-yet-due owners (LA, 00:00 local) + 10 enabled due owners (Tokyo, 17:00 local).
	// Configure tight per-round scan ceiling (maxScanRows=50, pageSize=25) so the 10 due owners
	// sit past 2x the single-round scan cap.
	clock := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)
	for i := 1; i <= 120; i++ {
		tid := fmt.Sprintf("ten_cap_a_%03d", i)
		aid := fmt.Sprintf("act_cap_a_%03d", i)
		acc := fmt.Sprintf("acc_cap_a_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "America/Los_Angeles", clock)
	}
	for i := 1; i <= 10; i++ {
		tid := fmt.Sprintf("ten_cap_z_%03d", i)
		aid := fmt.Sprintf("act_cap_z_%03d", i)
		acc := fmt.Sprintf("acc_cap_z_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "Asia/Tokyo", clock)
	}

	svc := NewService(pool, nil, nil, nil, logger)
	svc.SetSynthesisEnqueuer(NewRiverSynthesisEnqueuer(pool))
	svc.setSynthesisScheduleBudgets(25, 100, 50)
	svc.nowFn = func() time.Time { return clock }

	// Round 1: scans 50 rows (2 pages), 0 enqueues.
	n1, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 1 failed: %v", err)
	}
	st1 := svc.lastSynthesisSweepStats()
	if n1 != 0 || st1.RowsScanned != 50 || st1.PagesFetched != 2 {
		t.Fatalf("Round 1: n=%d stats=%+v, want n=0 rows=50 pages=2", n1, st1)
	}

	// Delete the exact cursor anchor row (act_cap_a_050) mid-ring to verify cursor resilience.
	mustExecPG(t, pool, `DELETE FROM public.actors WHERE id = 'act_cap_a_050' AND tenant_id = 'ten_cap_a_050'`)

	// Round 2: scans next 50 rows (act_cap_a_051..100), 0 enqueues.
	n2, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 2 failed: %v", err)
	}
	st2 := svc.lastSynthesisSweepStats()
	if n2 != 0 || st2.RowsScanned != 50 || st2.PagesFetched != 2 {
		t.Fatalf("Round 2: n=%d stats=%+v, want n=0 rows=50 pages=2", n2, st2)
	}

	// Round 3: scans remaining 20 LA + 10 Tokyo (enqueues all 10!), hits EOF, wraps to start,
	// and consumes at most the remaining 20 scan rows -> total RowsScanned == 50 <= maxScanRows.
	n3, err := svc.EnqueueDueSynthesisJobs(ctx)
	if err != nil {
		t.Fatalf("Round 3 failed: %v", err)
	}
	st3 := svc.lastSynthesisSweepStats()
	if n3 != 10 {
		t.Fatalf("Round 3 enqueued=%d (stats=%+v), want 10 Tokyo owners", n3, st3)
	}
	if st3.RowsScanned > 50 || !st3.Wrapped || !st3.ReachedEOF {
		t.Fatalf("Round 3 violated scan cap or wrap invariant: %+v", st3)
	}

	// Now flip prefix owner #001 (ten_cap_a_001) to Asia/Tokyo (due!) while cursor sits at #020.
	// The ring must wrap back around and enqueue ten_cap_a_001 within ceil(119/50) = 3 rounds,
	// keeping every round strictly <= 50 scanned rows.
	mustExecPG(t, pool, `UPDATE public.personal_pulse_curation SET timezone = 'Asia/Tokyo' WHERE tenant_id = 'ten_cap_a_001'`)
	foundPrefixOwner := false
	wrapRounds := 0
	for r := 1; r <= 4; r++ {
		n, err := svc.EnqueueDueSynthesisJobs(ctx)
		if err != nil {
			t.Fatalf("wrap round %d failed: %v", r, err)
		}
		st := svc.lastSynthesisSweepStats()
		if st.RowsScanned > 50 {
			t.Fatalf("wrap round %d exceeded maxScanRows=50: %+v", r, st)
		}
		if n > 0 {
			foundPrefixOwner = true
			wrapRounds = r
			break
		}
	}
	if !foundPrefixOwner {
		t.Fatal("wrap-around cursor failed to reach newly-due prefix owner ten_cap_a_001 within bounded rounds")
	}

	var prefixJobs int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM public.river_job
		WHERE kind = 'maintenance.personal_pulse_synthesize' AND args->>'tenant_id' = 'ten_cap_a_001'`).Scan(&prefixJobs); err != nil {
		t.Fatalf("query prefix job: %v", err)
	}
	if prefixJobs != 1 {
		t.Fatalf("expected 1 job for wrapped prefix owner ten_cap_a_001, got %d", prefixJobs)
	}
	t.Logf("AFTER_S4_SCAN_CAP_50: r1=(n=%d,scan=%d) r2=(n=%d,scan=%d) r3=(n=%d,scan=%d,wrapped=%v) prefix_wrap_rounds=%d",
		n1, st1.RowsScanned, n2, st2.RowsScanned, n3, st3.RowsScanned, st3.Wrapped, wrapRounds)
}

func TestEnqueueDueSynthesisJobsMixedNullAndNonNullKeysetDefaultOptInAndConcurrentRacePostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	clock := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	yesterday := clock.Add(-24 * time.Hour)

	// 1. Default opt-in owner with NO personal_pulse_curation row (active goal only).
	mustExecPG(t, pool, `INSERT INTO public.accounts (id, email, password_hash, generation_language) VALUES ('acc_def_001', 'acc_def_001@example.com', 'x', 'en')`)
	mustExecPG(t, pool, `INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id) VALUES ('act_def_001', 'ten_def_001', 'human', 'Default OptIn', 'acc_def_001')`)
	mustExecPG(t, pool, `INSERT INTO public.personal_goals (id, tenant_id, owner_actor_id, title, status, created_at, updated_at)
		VALUES ('goal_def_001', 'ten_def_001', 'act_def_001', 'Ship fairly', 'active', $1, $1)`, clock)

	// 2. Disabled owner with NO prior edition -> must never enqueue.
	seedPulseOwnerWithCurationPG(t, pool, "ten_dis_001", "act_dis_001", "acc_dis_001", "en", false, 7, "UTC", clock)

	// 3. Disabled owner WITH yesterday's edition and NO new signals -> must never enqueue.
	seedPulseOwnerWithCurationPG(t, pool, "ten_dis_002", "act_dis_002", "acc_dis_002", "en", false, 7, "UTC", clock)
	seedPulseEditionRowPG(t, pool, "ten_dis_002", "act_dis_002", "2026-12-26", "en", yesterday)

	// 4. Five enabled due owners sharing the EXACT SAME non-NULL yesterday generated_at timestamp
	// across different tenants to prove non-NULL tuple keyset tie-breaking never skips or duplicates.
	expectedTenants := []string{"ten_def_001"}
	for i := 1; i <= 5; i++ {
		tid := fmt.Sprintf("ten_hist_%03d", i)
		aid := fmt.Sprintf("act_hist_%03d", i)
		acc := fmt.Sprintf("acc_hist_%03d", i)
		seedPulseOwnerWithCurationPG(t, pool, tid, aid, acc, "en", true, 7, "UTC", clock)
		seedPulseEditionRowPG(t, pool, tid, aid, "2026-12-26", "en", yesterday)
		expectedTenants = append(expectedTenants, tid)
	}

	// Small page size = 2 forces multiple pages across NULL -> non-NULL boundary and tied timestamps.
	svc := NewService(pool, nil, nil, nil, logger)
	svc.SetSynthesisEnqueuer(NewRiverSynthesisEnqueuer(pool))
	svc.setSynthesisScheduleBudgets(2, 100, 50)
	svc.nowFn = func() time.Time { return clock }

	// Run 4 concurrent callers under -race to verify mutex/semaphore safety and zero duplicate jobs.
	var wg sync.WaitGroup
	var totalMu sync.Mutex
	totalEnqueued := 0
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			n, err := svc.EnqueueDueSynthesisJobs(ctx)
			if err != nil {
				t.Errorf("concurrent EnqueueDueSynthesisJobs failed: %v", err)
				return
			}
			totalMu.Lock()
			totalEnqueued += n
			totalMu.Unlock()
		}()
	}
	wg.Wait()

	if totalEnqueued != len(expectedTenants) {
		t.Fatalf("concurrent totalEnqueued=%d, want %d", totalEnqueued, len(expectedTenants))
	}

	jobs := listPulseRiverJobsPG(t, pool)
	gotTenants := make([]string, 0, len(jobs))
	for _, j := range jobs {
		gotTenants = append(gotTenants, j.TenantID)
	}
	sort.Strings(gotTenants)
	sort.Strings(expectedTenants)
	if fmt.Sprint(gotTenants) != fmt.Sprint(expectedTenants) {
		t.Fatalf("enqueued tenants=%v, want %v", gotTenants, expectedTenants)
	}
}
