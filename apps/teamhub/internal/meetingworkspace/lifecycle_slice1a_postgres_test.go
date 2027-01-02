package meetingworkspace

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

type idempotentRelease struct {
	ch   chan struct{}
	once sync.Once
}

func newIdempotentRelease() *idempotentRelease {
	return &idempotentRelease{ch: make(chan struct{})}
}

func (r *idempotentRelease) Release() {
	r.once.Do(func() { close(r.ch) })
}

func (r *idempotentRelease) Wait(ctx context.Context) {
	select {
	case <-r.ch:
	case <-ctx.Done():
	}
}

func waitForStageOrWorker(t *testing.T, label string, stage <-chan struct{}, workerDone <-chan error, timeout time.Duration) {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-stage:
		return
	case err := <-workerDone:
		t.Fatalf("%s: worker exited early before reaching stage (err=%v)", label, err)
	case <-t.Context().Done():
		t.Fatalf("%s: test context cancelled before reaching stage: %v", label, t.Context().Err())
	case <-timer.C:
		t.Fatalf("%s: timed out after %v waiting for stage", label, timeout)
	}
}

func waitForWorkerErr(t *testing.T, label string, done <-chan error, timeout time.Duration) error {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-done:
		return err
	case <-t.Context().Done():
		t.Fatalf("%s: test context cancelled waiting for worker: %v", label, t.Context().Err())
		return nil
	case <-timer.C:
		t.Fatalf("%s: timed out after %v waiting for worker completion", label, timeout)
		return nil
	}
}

func waitForPGBlockedCaptureLock(t *testing.T, pool *pgxpool.Pool, label string, earlyExit ...<-chan error) {
	t.Helper()
	ctx := t.Context()
	deadline := time.Now().Add(5 * time.Second)
	ticker := time.NewTicker(15 * time.Millisecond)
	defer ticker.Stop()
	for time.Now().Before(deadline) {
		for idx, ch := range earlyExit {
			if ch == nil {
				continue
			}
			select {
			case err := <-ch:
				t.Fatalf("%s: worker %d exited early before PostgreSQL lock wait was observed (err=%v)", label, idx, err)
			default:
			}
		}
		obsCtx, obsCancel := context.WithTimeout(ctx, 2*time.Second)
		var blocked int
		err := pool.QueryRow(obsCtx, `
			SELECT count(*)
			FROM pg_stat_activity a
			JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
			WHERE a.datname = current_database()
			  AND a.pid <> pg_backend_pid()
			  AND a.wait_event_type = 'Lock'
			  AND cardinality(pg_blocking_pids(a.pid)) > 0
			  AND a.query LIKE '%LockCaptureSeriesStateForUpdate%'
		`).Scan(&blocked)
		obsCancel()
		if err == nil && blocked > 0 {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s: context cancelled waiting for PostgreSQL lock wait: %v", label, ctx.Err())
		case <-ticker.C:
		}
	}
	t.Fatalf("%s: timed out waiting for real PostgreSQL LockCaptureSeriesStateForUpdate waiter in pg_locks/pg_stat_activity", label)
}

func seedSlice1ActorRoom(t *testing.T, pool *pgxpool.Pool, tenantID, accountID, actorID, displayName, roomID string) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO accounts(id, email, password_hash)
		VALUES ($1, $1 || '@example.test', 'hash')
		ON CONFLICT (id) DO NOTHING
	`, accountID); err != nil {
		t.Fatalf("seed account %s: %v", accountID, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, account_id)
		VALUES ($1, $2, 'human', $3, $4)
		ON CONFLICT (id) DO NOTHING
	`, actorID, tenantID, displayName, accountID); err != nil {
		t.Fatalf("seed actor %s: %v", actorID, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Room ' || $1, $3)
		ON CONFLICT (id) DO NOTHING
	`, roomID, tenantID, actorID); err != nil {
		t.Fatalf("seed room %s: %v", roomID, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)
		ON CONFLICT DO NOTHING
	`, roomID, tenantID, actorID); err != nil {
		t.Fatalf("seed room_member %s/%s: %v", roomID, actorID, err)
	}
}

func seedSlice1Capture(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, roomID, actorID, captureID, voiceSessionID, seriesID, quickNotesJSON string,
	createdAt time.Time,
	quickNotesMemoFused bool,
) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', 'pr-' || $1, 'pi-' || $1, $5)
		ON CONFLICT (id) DO NOTHING
	`, voiceSessionID, tenantID, roomID, actorID, createdAt); err != nil {
		t.Fatalf("seed voice_session %s: %v", voiceSessionID, err)
	}
	var qnState any
	var qnRaw any
	if quickNotesJSON != "" {
		qnState = "ready"
		qnRaw = []byte(quickNotesJSON)
	}
	var seriesArg any
	if seriesID != "" {
		seriesArg = seriesID
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			calendar_series_id, requested_transcript_start_offset_ms,
			transcript_start_offset_ms, transcript_end_offset_ms,
			quick_notes_state, quick_notes, quick_notes_memo_fused,
			created_at, updated_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5,
			$6, 0, 0, 60000,
			$7, $8, $9,
			$10, $10
		)
	`, captureID, tenantID, roomID, actorID, voiceSessionID, seriesArg, qnState, qnRaw, quickNotesMemoFused, createdAt); err != nil {
		t.Fatalf("seed capture %s: %v", captureID, err)
	}
}

func seedSlice1DocumentVersion(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, ownerActorID, docID, verID, objKey, mediaType, filename string,
) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ($1, $2, $3, 'file', $4, 'human', $4, 'human', 'active')
	`, docID, tenantID, filename, ownerActorID); err != nil {
		t.Fatalf("seed document %s: %v", docID, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
		) VALUES ($1, $2, $3, 1, $4, 'file', $5, 1024, repeat('a', 64), $6, 'ordinary_upload', $7)
	`, verID, tenantID, docID, filename, mediaType, objKey, ownerActorID); err != nil {
		t.Fatalf("seed document_version %s: %v", verID, err)
	}
}

func TestSlice1ASeriesLinkageDefaultsHistoryAndInheritancePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_s1_series"
		aliceAcc = "acc_s1_series_alice"
		aliceAct = "act_s1_series_alice"
		bobAcc   = "acc_s1_series_bob"
		bobAct   = "act_s1_series_bob"
		roomID   = "rm_s1_series"
		seriesID = "cal_s1_weekly"
		folderID = "fld_s1_weekly"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSlice1ActorRoom(t, pool, tenantID, bobAcc, bobAct, "Bob", "rm_s1_bob_other")

	if _, err := pool.Exec(ctx, `
		INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, name, sort_key)
		VALUES ($1, $2, 'personal', $3, 'folder', 'Weekly Syncs', '0001')
	`, folderID, tenantID, aliceAct); err != nil {
		t.Fatalf("seed folder placement: %v", err)
	}

	svc := New(Config{Pool: pool})
	if _, err := svc.PutSeriesDefault(ctx, tenantID, aliceAct, seriesID, "decisions_actions", "detailed", "fld_nonexistent"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for nonexistent default_folder_id, got %v", err)
	}
	def, err := svc.PutSeriesDefault(ctx, tenantID, aliceAct, seriesID, "decisions_actions", "detailed", folderID)
	if err != nil || def.DefaultFolderID != folderID {
		t.Fatalf("PutSeriesDefault failed: def=%+v err=%v", def, err)
	}

	t0 := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	for i := range 3 {
		capID := fmt.Sprintf("cap_s1_hist_%d", i+1)
		seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, capID, fmt.Sprintf("vs_s1_hist_%d", i+1), "", fmt.Sprintf(`{"title":"Sync #%d","sections":[{"heading":"Highlights","bullets":["Item %d"]}]}`, i+1, i+1), t0.Add(time.Duration(i)*time.Hour), false)
		linked, err := svc.SetMeetingSeries(ctx, tenantID, aliceAct, capID, seriesID)
		if err != nil {
			t.Fatalf("SetMeetingSeries(%s): %v", capID, err)
		}
		if linked.SeriesDefaultTemplateID != "decisions_actions" || linked.SeriesDefaultLengthMode != LengthModeDetailed || linked.SeriesDefaultFolderID != folderID {
			t.Fatalf("unexpected inherited series defaults: %+v", linked)
		}
	}

	// Series defaults MUST inherit via capture_sessions.calendar_series_id even
	// BEFORE any meeting_summary_configs row exists.
	qnCtx, err := svc.ResolveQuickNotesContext(ctx, tenantID, aliceAct, "cap_s1_hist_1")
	if err != nil {
		t.Fatalf("ResolveQuickNotesContext: %v", err)
	}
	if qnCtx.Template.ID != "decisions_actions" || qnCtx.LengthMode != LengthModeDetailed {
		t.Fatalf("expected inherited series template/length before config row, got tpl=%s len=%s", qnCtx.Template.ID, qnCtx.LengthMode)
	}

	// Cursor pagination: page 1 (2 items) + page 2 (1 item), reverse chronological.
	page1, err := svc.GetSeriesHistory(ctx, tenantID, aliceAct, seriesID, "", 2)
	if err != nil || len(page1.Items) != 2 || page1.NextCursor == "" {
		t.Fatalf("page1 mismatch: len=%d cursor=%q err=%v", len(page1.Items), page1.NextCursor, err)
	}
	if page1.Items[0].MeetingID != "cap_s1_hist_3" || page1.Items[1].MeetingID != "cap_s1_hist_2" {
		t.Fatalf("page1 order mismatch: %+v", page1.Items)
	}
	if page1.SeriesDefaults == nil || page1.SeriesDefaults.DefaultFolderID != folderID {
		t.Fatalf("page1 missing inherited series_defaults: %+v", page1.SeriesDefaults)
	}
	page2, err := svc.GetSeriesHistory(ctx, tenantID, aliceAct, seriesID, page1.NextCursor, 2)
	if err != nil || len(page2.Items) != 1 || page2.NextCursor != "" || page2.Items[0].MeetingID != "cap_s1_hist_1" {
		t.Fatalf("page2 mismatch: items=%+v cursor=%q err=%v", page2.Items, page2.NextCursor, err)
	}

	// Unauthorized Bob sees 0 items and gets ErrNotFound on SetMeetingSeries.
	bobPage, err := svc.GetSeriesHistory(ctx, tenantID, bobAct, seriesID, "", 10)
	if err != nil || len(bobPage.Items) != 0 {
		t.Fatalf("unauthorized Bob should see 0 items, got len=%d err=%v", len(bobPage.Items), err)
	}
	if _, err := svc.SetMeetingSeries(ctx, tenantID, bobAct, "cap_s1_hist_1", seriesID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unauthorized SetMeetingSeries, got %v", err)
	}

	// Personally hidden meeting returns ErrMeetingArchived on SetMeetingSeries.
	if _, err := pool.Exec(ctx, `
		INSERT INTO hidden_meetings(tenant_id, owner_actor_id, capture_session_id)
		VALUES ($1, $2, 'cap_s1_hist_1')
	`, tenantID, aliceAct); err != nil {
		t.Fatalf("hide meeting: %v", err)
	}
	if _, err := svc.SetMeetingSeries(ctx, tenantID, aliceAct, "cap_s1_hist_1", "cal_other"); !errors.Is(err, ErrMeetingArchived) {
		t.Fatalf("expected ErrMeetingArchived for hidden meeting, got %v", err)
	}
}

// TestSlice1AF6SeriesHasAudioRetainedVerifiedParityPostgres proves F6 closure:
// GetSeriesHistory derives HasAudioRetained strictly from verified raw-audio
// objects (never text/markdown documents, deleted captures, missing storage
// objects, partially deleted keys, or duration_ms alone).
func TestSlice1AF6SeriesHasAudioRetainedVerifiedParityPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_s1_f6"
		aliceAcc = "acc_s1_f6_alice"
		aliceAct = "act_s1_f6_alice"
		roomID   = "rm_s1_f6"
		seriesID = "cal_s1_f6_series"

		mdObjKey      = "object_11111111111111111111111111111111"
		deletedObjKey = "object_22222222222222222222222222222222"
		missingObjKey = "object_33333333333333333333333333333333"
		partialObjKey = "object_44444444444444444444444444444444"
		presentObjKey = "object_55555555555555555555555555555555"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	baseTime := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)

	// (a) Markdown-only capture with text/markdown document + duration_ms > 0.
	seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, "cap_f6_md_only", "vs_f6_1", seriesID, "", baseTime, false)
	seedSlice1DocumentVersion(t, pool, tenantID, aliceAct, "doc_f6_md", "dver_f6_md", mdObjKey, "text/markdown", "notes.md")
	if _, err := pool.Exec(ctx, `
		UPDATE capture_sessions
		SET document_id = 'doc_f6_md', document_version_id = 'dver_f6_md', base_timeline_duration_ms = 60000
		WHERE id = 'cap_f6_md_only'
	`); err != nil {
		t.Fatal(err)
	}

	// (b) Capture with audio_deleted_at IS NOT NULL (even though output row exists).
	seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, "cap_f6_deleted", "vs_f6_2", seriesID, "", baseTime.Add(time.Minute), false)
	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
		VALUES ('cmo_f6_del', 'cap_f6_deleted', 'final', repeat('1', 64), $1, 'del.m4a', 'audio/mp4', 4096, repeat('b', 64), 30000)
	`, deletedObjKey); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET audio_deleted_at = now() WHERE id = 'cap_f6_deleted'`); err != nil {
		t.Fatal(err)
	}

	// (c) Capture whose audio/mp4 output object is missing from artifact storage.
	seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, "cap_f6_missing_obj", "vs_f6_3", seriesID, "", baseTime.Add(2*time.Minute), false)
	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
		VALUES ('cmo_f6_miss', 'cap_f6_missing_obj', 'final', repeat('2', 64), $1, 'miss.m4a', 'audio/mp4', 4096, repeat('c', 64), 30000)
	`, missingObjKey); err != nil {
		t.Fatal(err)
	}

	// (d) Capture whose only verified audio key is already recorded in audio_deleted_object_keys.
	seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, "cap_f6_partial_del", "vs_f6_4", seriesID, "", baseTime.Add(3*time.Minute), false)
	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
		VALUES ('cmo_f6_part', 'cap_f6_partial_del', 'final', repeat('3', 64), $1, 'part.m4a', 'audio/mp4', 4096, repeat('d', 64), 30000)
	`, partialObjKey); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		UPDATE capture_sessions SET audio_deleted_object_keys = $1::jsonb WHERE id = 'cap_f6_partial_del'
	`, fmt.Sprintf(`[%q]`, partialObjKey)); err != nil {
		t.Fatal(err)
	}

	// (e) Capture with a real retained audio/mp4 object present in artifact storage.
	seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, "cap_f6_real_audio", "vs_f6_5", seriesID, "", baseTime.Add(4*time.Minute), false)
	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
		VALUES ('cmo_f6_real', 'cap_f6_real_audio', 'final', repeat('4', 64), $1, 'real.m4a', 'audio/mp4', 8192, repeat('e', 64), 45000)
	`, presentObjKey); err != nil {
		t.Fatal(err)
	}

	checkedKeys := map[string]int{}
	svc := New(Config{
		Pool: pool,
		AudioObjectExists: func(_ context.Context, objectKey string) (bool, error) {
			checkedKeys[objectKey]++
			return objectKey == presentObjKey, nil
		},
	})

	page, err := svc.GetSeriesHistory(ctx, tenantID, aliceAct, seriesID, "", 20)
	if err != nil {
		t.Fatalf("GetSeriesHistory: %v", err)
	}
	if len(page.Items) != 5 {
		t.Fatalf("expected 5 items, got %d", len(page.Items))
	}
	byID := make(map[string]SeriesMeetingItem, len(page.Items))
	for _, it := range page.Items {
		byID[it.MeetingID] = it
	}
	wantRetained := map[string]bool{
		"cap_f6_md_only":     false,
		"cap_f6_deleted":     false,
		"cap_f6_missing_obj": false,
		"cap_f6_partial_del": false,
		"cap_f6_real_audio":  true,
	}
	for id, want := range wantRetained {
		got, ok := byID[id]
		if !ok {
			t.Fatalf("missing capture %s in series history", id)
		}
		if got.HasAudioRetained != want {
			t.Errorf("F6 parity mismatch for %s: HasAudioRetained=%v want %v", id, got.HasAudioRetained, want)
		}
	}
	if byID["cap_f6_md_only"].DurationMS != 60000 {
		t.Errorf("expected markdown-only capture DurationMS=60000, got %d", byID["cap_f6_md_only"].DurationMS)
	}
	if checkedKeys[mdObjKey] != 0 || checkedKeys[deletedObjKey] != 0 || checkedKeys[partialObjKey] != 0 {
		t.Errorf("storage Exists should never run for non-audio/deleted/partially-deleted keys: %+v", checkedKeys)
	}
	if checkedKeys[presentObjKey] != 1 || checkedKeys[missingObjKey] != 1 {
		t.Errorf("expected exactly 1 storage Exists per verified candidate key, got %+v", checkedKeys)
	}
}

func TestSlice1AF5ConfirmWebAgentSeriesZeroDeadlockPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	t.Run("deterministic_web_holds_capture_lock_agent_blocks_then_commits_no_deadlock", func(t *testing.T) {
		t.Parallel()
		f := seedConfirmFixture(t, "f5_det_web_first")

		webHeld := make(chan struct{})
		var webHeldOnce sync.Once
		releaseWeb := newIdempotentRelease()
		defer releaseWeb.Release()
		agentEnteredAfterCapture := make(chan struct{})
		var agentEnteredOnce sync.Once

		svcWeb := New(Config{Pool: f.pool})
		svcWeb.confirmLockHook = func(stage string) {
			if stage == "web_after_capture_lock" {
				webHeldOnce.Do(func() { close(webHeld) })
				releaseWeb.Wait(ctx)
			}
		}
		svcAgent := New(Config{Pool: f.pool})
		svcAgent.confirmLockHook = func(stage string) {
			if stage == "agent_after_capture_lock" {
				agentEnteredOnce.Do(func() { close(agentEnteredAfterCapture) })
			}
		}

		prep, err := svcWeb.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "decisions_actions", "detailed", "cal_f5_web")
		if err != nil {
			t.Fatalf("prepare web: %v", err)
		}
		tWeb := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
		tAgent := tWeb.Add(time.Second)

		webDone := make(chan error, 1)
		agentDone := make(chan error, 1)
		go func() {
			_, err := svcWeb.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prep, &tWeb)
			webDone <- err
		}()
		waitForStageOrWorker(t, "web_after_capture_lock", webHeld, webDone, 5*time.Second)
		go func() {
			_, err := svcAgent.ConfirmAgentSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, true, &tAgent)
			agentDone <- err
		}()

		// Agent MUST be observed actually waiting on PostgreSQL capture_sessions
		// lock in pg_locks/pg_stat_activity BEFORE LockMeetingSummaryConfig (zero AB/BA cycle!).
		waitForPGBlockedCaptureLock(t, f.pool, "web_holds_capture_agent_waits", webDone, agentDone)
		select {
		case <-agentEnteredAfterCapture:
			t.Fatal("F5 VIOLATION: Agent acquired capture lock while Web still held it")
		default:
		}
		releaseWeb.Release()
		webErr := waitForWorkerErr(t, "web_first_confirm", webDone, 5*time.Second)
		agentErr := waitForWorkerErr(t, "agent_second_confirm", agentDone, 5*time.Second)

		if webErr != nil {
			t.Fatalf("Web first-confirm failed (possible 40P01 deadlock): %v", webErr)
		}
		if agentErr != nil {
			t.Fatalf("Agent first-confirm failed (possible 40P01 deadlock): %v", agentErr)
		}
		got, existed := readSummaryConfigRow(t, f)
		if !existed || got.TemplateID.String != "decisions_actions" || !got.LastSummaryMemoFused || !got.ManualRequestedAt.Time.UTC().Equal(tAgent) {
			t.Fatalf("unexpected converged row: %+v", got)
		}
	})

	t.Run("deterministic_agent_holds_capture_lock_web_blocks_then_commits_no_deadlock", func(t *testing.T) {
		t.Parallel()
		f := seedConfirmFixture(t, "f5_det_agent_first")

		agentHeld := make(chan struct{})
		var agentHeldOnce sync.Once
		releaseAgent := newIdempotentRelease()
		defer releaseAgent.Release()
		webEnteredAfterCapture := make(chan struct{})
		var webEnteredOnce sync.Once

		svcAgent := New(Config{Pool: f.pool})
		svcAgent.confirmLockHook = func(stage string) {
			if stage == "agent_after_capture_lock" {
				agentHeldOnce.Do(func() { close(agentHeld) })
				releaseAgent.Wait(ctx)
			}
		}
		svcWeb := New(Config{Pool: f.pool})
		svcWeb.confirmLockHook = func(stage string) {
			if stage == "web_after_capture_lock" {
				webEnteredOnce.Do(func() { close(webEnteredAfterCapture) })
			}
		}

		prep, err := svcWeb.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "one_on_one", "concise", "cal_f5_rev")
		if err != nil {
			t.Fatalf("prepare web: %v", err)
		}
		tWeb := time.Date(2026, 12, 29, 12, 5, 0, 0, time.UTC)
		tAgent := tWeb.Add(time.Second)

		agentDone := make(chan error, 1)
		webDone := make(chan error, 1)
		go func() {
			_, err := svcAgent.ConfirmAgentSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, false, &tAgent)
			agentDone <- err
		}()
		waitForStageOrWorker(t, "agent_after_capture_lock", agentHeld, agentDone, 5*time.Second)
		go func() {
			_, err := svcWeb.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prep, &tWeb)
			webDone <- err
		}()

		waitForPGBlockedCaptureLock(t, f.pool, "agent_holds_capture_web_waits", agentDone, webDone)
		select {
		case <-webEnteredAfterCapture:
			t.Fatal("F5 VIOLATION: Web acquired capture lock while Agent still held it")
		default:
		}
		releaseAgent.Release()
		agentErr := waitForWorkerErr(t, "agent_first_confirm", agentDone, 5*time.Second)
		webErr := waitForWorkerErr(t, "web_second_confirm", webDone, 5*time.Second)

		if agentErr != nil {
			t.Fatalf("Agent first-confirm failed (possible 40P01 deadlock): %v", agentErr)
		}
		if webErr != nil {
			t.Fatalf("Web first-confirm failed (possible 40P01 deadlock): %v", webErr)
		}
		got, existed := readSummaryConfigRow(t, f)
		if !existed || got.TemplateID.String != "one_on_one" || got.LengthMode.String != "concise" || got.CalendarSeriesID.String != "cal_f5_rev" {
			t.Fatalf("unexpected converged row: %+v", got)
		}
	})

	t.Run("concurrent_24_round_web_agent_series_fresh_meeting_zero_deadlocks", func(t *testing.T) {
		t.Parallel()
		const (
			tenantID = "ten_s1_f5_stress"
			aliceAcc = "acc_s1_f5_stress"
			aliceAct = "act_s1_f5_stress"
			roomID   = "rm_s1_f5_stress"
		)
		seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
		svcA := New(Config{Pool: pool})
		svcB := New(Config{Pool: pool})
		svcC := New(Config{Pool: pool})

		for round := range 24 {
			capID := fmt.Sprintf("cap_f5_stress_%02d", round)
			seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, capID, fmt.Sprintf("vs_f5_stress_%02d", round), "", "", time.Now().UTC(), false)

			prep, err := svcA.PrepareWebSummaryRegenerateOptions(ctx, tenantID, aliceAct, capID, "product_review", "detailed", "cal_web_stale")
			if err != nil {
				t.Fatalf("round %d prepare: %v", round, err)
			}
			tsWeb := time.Now().UTC().Add(-time.Second)
			tsAgent := time.Now().UTC()

			start := newIdempotentRelease()
			defer start.Release()
			webDone := make(chan error, 1)
			agentDone := make(chan error, 1)
			seriesDone := make(chan error, 1)
			go func() {
				start.Wait(ctx)
				_, err := svcA.ConfirmWebSummaryConfig(ctx, tenantID, aliceAct, capID, prep, &tsWeb)
				webDone <- err
			}()
			go func() {
				start.Wait(ctx)
				_, err := svcB.ConfirmAgentSummaryConfig(ctx, tenantID, aliceAct, capID, true, &tsAgent)
				agentDone <- err
			}()
			go func() {
				start.Wait(ctx)
				_, err := svcC.SetMeetingSeries(ctx, tenantID, aliceAct, capID, "cal_series_winner")
				seriesDone <- err
			}()
			start.Release()
			errWeb := waitForWorkerErr(t, fmt.Sprintf("round_%d_web", round), webDone, 5*time.Second)
			errAgent := waitForWorkerErr(t, fmt.Sprintf("round_%d_agent", round), agentDone, 5*time.Second)
			errSeries := waitForWorkerErr(t, fmt.Sprintf("round_%d_series", round), seriesDone, 5*time.Second)

			if errWeb != nil || errAgent != nil || errSeries != nil {
				t.Fatalf("round %d F5 deadlock/failure: web=%v agent=%v series=%v", round, errWeb, errAgent, errSeries)
			}

			var capSeries, cfgSeries *string
			if err := pool.QueryRow(ctx, `SELECT calendar_series_id FROM capture_sessions WHERE id = $1`, capID).Scan(&capSeries); err != nil {
				t.Fatalf("round %d read capture series: %v", round, err)
			}
			if err := pool.QueryRow(ctx, `
				SELECT calendar_series_id FROM meeting_summary_configs
				WHERE tenant_id = $1 AND owner_actor_id = $2 AND capture_session_id = $3
			`, tenantID, aliceAct, capID).Scan(&cfgSeries); err != nil {
				t.Fatalf("round %d read config series: %v", round, err)
			}
			if capSeries == nil || *capSeries != "cal_series_winner" {
				t.Fatalf("round %d expected capture calendar_series_id=cal_series_winner, got %v", round, capSeries)
			}
			if cfgSeries == nil || *cfgSeries != "cal_series_winner" {
				t.Fatalf("round %d expected config calendar_series_id=cal_series_winner, got %v", round, cfgSeries)
			}
		}
	})
}

// TestSlice1AR2P201MemoFusedQuickNotesSuppressedForCreatorAndMembersPostgres
// proves P2-01: ready quick_notes with quick_notes_memo_fused=TRUE are
// suppressed in SQL AND Go for ALL viewers including the creator.
func TestSlice1AR2P201MemoFusedQuickNotesSuppressedForCreatorAndMembersPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "ten_r2_p201"
		aliceAcc   = "acc_r2_p201_alice"
		aliceAct   = "act_r2_p201_alice"
		bobAcc     = "acc_r2_p201_bob"
		bobAct     = "act_r2_p201_bob"
		roomID     = "rm_r2_p201"
		seriesID   = "cal_r2_p201"
		capID      = "cap_r2_p201_fused"
		fusedTitle = "CREATOR-FUSED-TITLE-SECRET-201"
		fusedBody  = "CREATOR-FUSED-BULLET-SECRET-202"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSlice1ActorRoom(t, pool, tenantID, bobAcc, bobAct, "Bob", "rm_r2_p201_other")
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'member', $4)
	`, roomID, tenantID, bobAct, aliceAct); err != nil {
		t.Fatal(err)
	}
	seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, capID, "vs_r2_p201", seriesID,
		fmt.Sprintf(`{"title":%q,"sections":[{"heading":"Summary","bullets":[%q]}]}`, fusedTitle, fusedBody),
		time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC), true)

	svc := New(Config{Pool: pool})
	for _, viewer := range []struct {
		name  string
		actor string
	}{
		{"creator_alice", aliceAct},
		{"member_bob", bobAct},
	} {
		page, err := svc.GetSeriesHistory(ctx, tenantID, viewer.actor, seriesID, "", 10)
		if err != nil || len(page.Items) != 1 {
			t.Fatalf("GetSeriesHistory(%s): len=%d err=%v", viewer.name, len(page.Items), err)
		}
		item := page.Items[0]
		if item.SummaryAvailable || item.SummaryExcerpt != "" {
			t.Fatalf("P2-01 VIOLATION (%s): memo-fused summary exposed: %+v", viewer.name, item)
		}
		if strings.Contains(item.Title, fusedTitle) || strings.Contains(item.SummaryExcerpt, fusedBody) {
			t.Fatalf("P2-01 VIOLATION (%s): fused title/body leaked: %+v", viewer.name, item)
		}
	}
}

func TestSlice1AR2P203SeriesAudioExistsZeroReadsAndErrorPropagationPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_r2_p203"
		aliceAcc = "acc_r2_p203_alice"
		aliceAct = "act_r2_p203_alice"
		roomID   = "rm_r2_p203"
		seriesID = "cal_r2_p203"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)

	root := t.TempDir()
	localStore, err := artifact.NewLocalStore(root, 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	baseAt := time.Date(2026, 12, 20, 8, 0, 0, 0, time.UTC)
	const fileCount = 25
	for i := range fileCount {
		obj, putErr := localStore.Put(ctx, bytes.NewReader(bytes.Repeat([]byte{byte(i + 1)}, 64<<10)))
		if putErr != nil {
			t.Fatal(putErr)
		}
		if os.Geteuid() != 0 {
			objPath := filepath.Join(root, obj.Key)
			if err := os.Chmod(objPath, 0o000); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(objPath, 0o600) })
		}
		capID := fmt.Sprintf("cap_r2_p203_%02d", i)
		seedSlice1Capture(t, pool, tenantID, roomID, aliceAct, capID, fmt.Sprintf("vs_r2_p203_%02d", i), seriesID, "", baseAt.Add(time.Duration(i)*time.Minute), false)
		if _, err := pool.Exec(ctx, `
			INSERT INTO capture_media_outputs(id, capture_session_id, purpose, range_digest, object_key, filename, media_type, size_bytes, sha256, duration_ms)
			VALUES ($1, $2, 'final', $3, $4, 'audio.m4a', 'audio/mp4', 65536, repeat('a', 64), 30000)
		`, fmt.Sprintf("cmo_r2_p203_%02d", i), capID, fmt.Sprintf("%064x", i+1), obj.Key); err != nil {
			t.Fatal(err)
		}
	}

	svc := New(Config{Pool: pool, AudioObjectExists: localStore.Exists})
	page, err := svc.GetSeriesHistory(ctx, tenantID, aliceAct, seriesID, "", 50)
	if err != nil {
		t.Fatalf("GetSeriesHistory with LocalStore.Exists failed: %v", err)
	}
	if len(page.Items) != fileCount {
		t.Fatalf("expected %d items, got %d", fileCount, len(page.Items))
	}
	for _, item := range page.Items {
		if !item.HasAudioRetained {
			t.Fatalf("expected HasAudioRetained=true for %s (0 body reads via Exists)", item.MeetingID)
		}
	}

	// Operational I/O error MUST propagate (not silently become HasAudioRetained=false).
	ioErr := errors.New("simulated EIO from artifact volume")
	svcErr := New(Config{
		Pool: pool,
		AudioObjectExists: func(context.Context, string) (bool, error) {
			return false, ioErr
		},
	})
	if _, err := svcErr.GetSeriesHistory(ctx, tenantID, aliceAct, seriesID, "", 5); !errors.Is(err, ioErr) {
		t.Fatalf("P2-03 VIOLATION: expected operational I/O error propagation, got %v", err)
	}

	// Genuine os.ErrNotExist still maps cleanly to HasAudioRetained=false without error.
	svcMissing := New(Config{
		Pool: pool,
		AudioObjectExists: func(context.Context, string) (bool, error) {
			return false, os.ErrNotExist
		},
	})
	missingPage, err := svcMissing.GetSeriesHistory(ctx, tenantID, aliceAct, seriesID, "", 5)
	if err != nil {
		t.Fatalf("os.ErrNotExist should not fail GetSeriesHistory: %v", err)
	}
	for _, item := range missingPage.Items {
		if item.HasAudioRetained {
			t.Fatalf("expected HasAudioRetained=false on os.ErrNotExist for %s", item.MeetingID)
		}
	}
}

// TestSlice1AR2P206AndP301WebRegenSeriesInheritanceAndIsolatedVersionCheckPostgres
// proves P2-06 (first Web regen omitting calendar_series_id inherits linked
// capture series defaults without clobbering concurrent reassignments) and
// isolated monotonic calendar_series_version check blocking stale overwrite
// even when accepted_at is LATER than series updated_at (including clear to NULL).
func TestSlice1AR2P206AndP301WebRegenSeriesInheritanceAndIsolatedVersionCheckPostgres(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("p206_first_web_regen_inherits_linked_series_and_respects_concurrent_reassignment", func(t *testing.T) {
		t.Parallel()
		f := seedConfirmFixture(t, "r2_p206_inherit")
		svc := New(Config{Pool: f.pool})

		if _, err := svc.PutSeriesDefault(ctx, f.tenantID, f.ownerActorID, "cal_p206_a", "decisions_actions", "detailed", ""); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.SetMeetingSeries(ctx, f.tenantID, f.ownerActorID, f.captureID, "cal_p206_a"); err != nil {
			t.Fatal(err)
		}

		// Omit calendar_series_id on first Web regen -> inherits cal_p206_a defaults.
		prep, err := svc.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "", "", "")
		if err != nil {
			t.Fatalf("PrepareWebSummaryRegenerateOptions: %v", err)
		}
		if prep.TemplateID != "decisions_actions" || prep.LengthMode != LengthModeDetailed {
			t.Fatalf("P2-06 VIOLATION: expected inherited series defaults (decisions_actions/detailed), got %s/%s", prep.TemplateID, prep.LengthMode)
		}
		if prep.CalendarSeriesID != "" {
			t.Fatalf("expected explicit CalendarSeriesID to remain empty when omitted, got %q", prep.CalendarSeriesID)
		}

		t1 := time.Now().UTC().Add(time.Minute)
		if _, err := svc.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prep, &t1); err != nil {
			t.Fatalf("ConfirmWebSummaryConfig: %v", err)
		}
		var capSeries string
		if err := f.pool.QueryRow(ctx, `SELECT COALESCE(calendar_series_id, '') FROM capture_sessions WHERE id = $1`, f.captureID).Scan(&capSeries); err != nil {
			t.Fatal(err)
		}
		if capSeries != "cal_p206_a" {
			t.Fatalf("confirm without explicit series clobbered capture_sessions.calendar_series_id=%q", capSeries)
		}

		// Prepare again omitting series, then concurrently reassign capture to cal_p206_b before Confirm.
		prep2, err := svc.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "", "", "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.SetMeetingSeries(ctx, f.tenantID, f.ownerActorID, f.captureID, "cal_p206_b"); err != nil {
			t.Fatal(err)
		}
		t2 := time.Now().UTC().Add(5 * time.Minute)
		if _, err := svc.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prep2, &t2); err != nil {
			t.Fatal(err)
		}
		if err := f.pool.QueryRow(ctx, `SELECT COALESCE(calendar_series_id, '') FROM capture_sessions WHERE id = $1`, f.captureID).Scan(&capSeries); err != nil {
			t.Fatal(err)
		}
		gotCfg, _ := readSummaryConfigRow(t, f)
		if capSeries != "cal_p206_b" || gotCfg.CalendarSeriesID.String != "cal_p206_b" {
			t.Fatalf("P2-06 concurrent reassignment clobbered: cap=%q cfg=%+v", capSeries, gotCfg.CalendarSeriesID)
		}
	})

	t.Run("p301_isolated_version_mismatch_blocks_stale_overwrite_even_with_later_accepted_at", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name        string
			newSeriesID string
		}{
			{"reassigned_series", "cal_p301_new"},
			{"cleared_series_to_null", ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				f := seedConfirmFixture(t, "r2_p301_"+tc.name)
				svc := New(Config{Pool: f.pool})

				if _, err := svc.SetMeetingSeries(ctx, f.tenantID, f.ownerActorID, f.captureID, "cal_p301_old"); err != nil {
					t.Fatal(err)
				}
				prep, err := svc.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "product_review", "concise", "cal_p301_old")
				if err != nil {
					t.Fatal(err)
				}
				setRes, err := svc.SetMeetingSeries(ctx, f.tenantID, f.ownerActorID, f.captureID, tc.newSeriesID)
				if err != nil {
					t.Fatal(err)
				}
				// Deliberately pass accepted_at STRICTLY LATER than SetMeetingSeries.UpdatedAt
				// so ONLY calendar_series_version mismatch can block stale series overwrite!
				laterAcceptedAt := setRes.UpdatedAt.Add(10 * time.Minute)
				if _, err := svc.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prep, &laterAcceptedAt); err != nil {
					t.Fatalf("ConfirmWebSummaryConfig: %v", err)
				}
				var capSeries *string
				if err := f.pool.QueryRow(ctx, `SELECT calendar_series_id FROM capture_sessions WHERE id = $1`, f.captureID).Scan(&capSeries); err != nil {
					t.Fatal(err)
				}
				gotCfg, existed := readSummaryConfigRow(t, f)
				if !existed || gotCfg.TemplateID.String != "product_review" {
					t.Fatalf("expected template_id=product_review to commit, got %+v", gotCfg)
				}
				if tc.newSeriesID == "" {
					if capSeries != nil || gotCfg.CalendarSeriesID.Valid {
						t.Fatalf("P3-01 cleared series overwritten by stale confirm with later accepted_at: cap=%v cfg=%+v", capSeries, gotCfg.CalendarSeriesID)
					}
				} else {
					if capSeries == nil || *capSeries != tc.newSeriesID || !gotCfg.CalendarSeriesID.Valid || gotCfg.CalendarSeriesID.String != tc.newSeriesID {
						t.Fatalf("P3-01 reassigned series overwritten by stale confirm with later accepted_at: cap=%v cfg=%+v", capSeries, gotCfg.CalendarSeriesID)
					}
				}
			})
		}
	})
}

// TestSlice1AR2P208TemplateDeletePreviewInvalidatedByFolderOnlyEditPostgres
// proves P2-08: changing ONLY default_folder_id on a series-default row changes
// the cascade digest and causes DeleteTemplateAgent to reject the stale preview token.
func TestSlice1AR2P208TemplateDeletePreviewInvalidatedByFolderOnlyEditPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_r2_p208"
		aliceAcc = "acc_r2_p208"
		aliceAct = "act_r2_p208"
		roomID   = "rm_r2_p208"
		seriesID = "cal_r2_p208"
		folderA  = "fld_r2_p208_a"
		folderB  = "fld_r2_p208_b"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	for _, f := range []struct{ id, name, key string }{{folderA, "Folder A", "0001"}, {folderB, "Folder B", "0002"}} {
		if _, err := pool.Exec(ctx, `
			INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, name, sort_key)
			VALUES ($1, $2, 'personal', $3, 'folder', $4, $5)
		`, f.id, tenantID, aliceAct, f.name, f.key); err != nil {
			t.Fatal(err)
		}
	}

	svc := New(Config{Pool: pool})
	tpl, err := svc.CreateTemplate(ctx, tenantID, aliceAct, CreateTemplateInput{
		Slug:              "p208_folder_guard",
		NameEn:            "Folder Guard Template",
		Sections:          []TemplateSection{{Key: "s1", HeadingEn: "Summary"}},
		DefaultLengthMode: string(LengthModeStandard),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.PutSeriesDefault(ctx, tenantID, aliceAct, seriesID, tpl.ID, "standard", folderA); err != nil {
		t.Fatal(err)
	}

	preview1, err := svc.InspectTemplateAgent(ctx, tenantID, aliceAct, tpl.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(preview1.SeriesDefaultRefs) != 1 || preview1.SeriesDefaultRefs[0].DefaultFolderID != folderA {
		t.Fatalf("expected preview to bind folderA, got %+v", preview1.SeriesDefaultRefs)
	}

	// Folder-only edit (same template_id, same length_mode, folderA -> folderB).
	if _, err := svc.PutSeriesDefault(ctx, tenantID, aliceAct, seriesID, tpl.ID, "standard", folderB); err != nil {
		t.Fatal(err)
	}
	var conflictErr *VersionConflictError
	if _, err := svc.DeleteTemplateAgent(ctx, tenantID, aliceAct, tpl.ID, preview1.StateVersion, preview1.CascadeDigest); !errors.As(err, &conflictErr) {
		t.Fatalf("P2-08 VIOLATION: expected VersionConflictError after folder-only edit, got %v", err)
	}

	// Fresh preview reflects folderB and rejects again if folder is cleared to NULL.
	preview2, err := svc.InspectTemplateAgent(ctx, tenantID, aliceAct, tpl.ID)
	if err != nil || preview2.CascadeDigest == preview1.CascadeDigest {
		t.Fatalf("expected new digest after folder edit: d1=%s d2=%s err=%v", preview1.CascadeDigest, preview2.CascadeDigest, err)
	}
	if _, err := svc.PutSeriesDefault(ctx, tenantID, aliceAct, seriesID, tpl.ID, "standard", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DeleteTemplateAgent(ctx, tenantID, aliceAct, tpl.ID, preview2.StateVersion, preview2.CascadeDigest); !errors.As(err, &conflictErr) {
		t.Fatalf("P2-08 VIOLATION: expected VersionConflictError after clearing folder to NULL, got %v", err)
	}

	// Fresh preview after clear succeeds cleanly.
	preview3, err := svc.InspectTemplateAgent(ctx, tenantID, aliceAct, tpl.ID)
	if err != nil {
		t.Fatal(err)
	}
	delRes, err := svc.DeleteTemplateAgent(ctx, tenantID, aliceAct, tpl.ID, preview3.StateVersion, preview3.CascadeDigest)
	if err != nil || delRes.SeriesDefaultsRemoved != 1 {
		t.Fatalf("DeleteTemplateAgent with fresh digest failed: res=%+v err=%v", delRes, err)
	}
}
