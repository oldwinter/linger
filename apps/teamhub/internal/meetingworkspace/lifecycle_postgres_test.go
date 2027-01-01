package meetingworkspace_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	migrationfiles "github.com/simplexai-labs/linger/apps/teamhub/migrations"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

type meetingLifecyclePGSuite struct {
	once       sync.Once
	err        error
	control    *pgxpool.Pool
	controlURL string
	template   string
	mu         sync.Mutex
	databases  []string
}

var lifecyclePGSuite meetingLifecyclePGSuite

func init() {
	meetingworkspace.RegisterTestMainCleanupForTest(lifecyclePGSuite.cleanup)
}

func (s *meetingLifecyclePGSuite) prepare(ctx context.Context, controlURL string) error {
	poolCfg, err := pgxpool.ParseConfig(controlURL)
	if err != nil {
		return fmt.Errorf("parse control db url: %w", err)
	}
	poolCfg.MaxConns = 4
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return fmt.Errorf("connect control db: %w", err)
	}
	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		pool.Close()
		return err
	}
	tplName := "mw_w2_tpl_" + hex.EncodeToString(randBuf[:])
	s.control = pool
	s.controlURL = controlURL
	s.template = tplName
	s.databases = append(s.databases, tplName)

	if _, err := pool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{tplName}.Sanitize()); err != nil {
		return fmt.Errorf("create template db %s: %w", tplName, err)
	}
	tplURL, err := testdb.WithDatabase(controlURL, tplName)
	if err != nil {
		return fmt.Errorf("template db url: %w", err)
	}
	if err := migrations.Up(ctx, tplURL); err != nil {
		return fmt.Errorf("migrations.Up(template %s): %w", tplName, err)
	}
	if _, err := pool.Exec(ctx, "ALTER DATABASE "+pgx.Identifier{tplName}.Sanitize()+" WITH ALLOW_CONNECTIONS false"); err != nil {
		return fmt.Errorf("freeze template db %s: %w", tplName, err)
	}
	return nil
}

func (s *meetingLifecyclePGSuite) cleanup() {
	if s.control == nil {
		return
	}
	defer s.control.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	s.mu.Lock()
	dbs := append([]string(nil), s.databases...)
	s.mu.Unlock()
	for i := len(dbs) - 1; i >= 0; i-- {
		_, _ = s.control.Exec(ctx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbs[i]}.Sanitize()+" WITH (FORCE)")
	}
}

func openMeetingLifecycleTestPool(t *testing.T) (*pgxpool.Pool, string) {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	lifecyclePGSuite.once.Do(func() {
		lifecyclePGSuite.err = lifecyclePGSuite.prepare(context.Background(), controlURL)
	})
	if lifecyclePGSuite.err != nil {
		t.Fatalf("prepare lifecycle PG template: %v", lifecyclePGSuite.err)
	}

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "mw_w2_it_" + hex.EncodeToString(randBuf[:])
	lifecyclePGSuite.mu.Lock()
	lifecyclePGSuite.databases = append(lifecyclePGSuite.databases, dbName)
	lifecyclePGSuite.mu.Unlock()

	if _, err := lifecyclePGSuite.control.Exec(ctx,
		"CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()+" TEMPLATE "+pgx.Identifier{lifecyclePGSuite.template}.Sanitize()+" STRATEGY = FILE_COPY",
	); err != nil {
		t.Fatalf("clone template db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = lifecyclePGSuite.control.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(lifecyclePGSuite.controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool, testDBURL
}

func seedTenantHumanRoom(t *testing.T, pool *pgxpool.Pool, tenantID, accountID, actorID, displayName, roomID string) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO accounts(id, email, password_hash)
		VALUES ($1, $1 || '@example.test', 'hash_placeholder')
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
		VALUES ($1, $2, 'Meeting Room ' || $1, $3)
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

func seedFinalizedCapture(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, roomID, actorID, captureID, voiceSessionID, objectKey, seriesID, quickNotesJSON string,
	createdAt time.Time,
	withTranscriptDoc bool,
) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', 'room-' || $1, 'pub-' || $1, $5)
		ON CONFLICT (id) DO NOTHING
	`, voiceSessionID, tenantID, roomID, actorID, createdAt); err != nil {
		t.Fatalf("seed voice_session %s: %v", voiceSessionID, err)
	}

	var transcriptDocID, transcriptVerID *string
	if withTranscriptDoc {
		tdID := "doc_tr_" + captureID
		tvID := "dver_tr_" + captureID
		tObj := "object_ffff" + strings.Repeat("0", 28)
		if len(captureID) >= 4 {
			tObj = "object_0000000000000000000000000000" + hex.EncodeToString([]byte(captureID[:2]))
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
			VALUES ($1, $2, 'Transcript', 'markdown', $3, 'human', $3, 'human', 'active')
		`, tdID, tenantID, actorID); err != nil {
			t.Fatalf("seed transcript doc: %v", err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO document_versions(
				id, tenant_id, document_id, version_number, filename, representation_format,
				media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
			) VALUES (
				$1, $2, $3, 1, 'transcript.md', 'markdown',
				'text/markdown', 128, repeat('a', 64), $4, 'ordinary_upload', $5
			)
		`, tvID, tenantID, tdID, tObj, actorID); err != nil {
			t.Fatalf("seed transcript version: %v", err)
		}
		transcriptDocID = &tdID
		transcriptVerID = &tvID
	}

	var seriesParam any
	if seriesID != "" {
		seriesParam = seriesID
	}
	var qnState any
	var qnBody any
	if quickNotesJSON != "" {
		qnState = "ready"
		qnBody = quickNotesJSON
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			transcript_document_id, transcript_document_version_id,
			quick_notes_state, quick_notes, calendar_series_id, created_at, updated_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5,
			0, 0, 60000,
			$6, $7,
			$8, $9::jsonb, $10, $11, $11
		)
	`, captureID, tenantID, roomID, actorID, voiceSessionID,
		transcriptDocID, transcriptVerID, qnState, qnBody, seriesParam, createdAt); err != nil {
		t.Fatalf("seed capture_session %s: %v", captureID, err)
	}

	if objectKey != "" {
		if _, err := pool.Exec(ctx, `
			INSERT INTO capture_media_outputs(
				id, capture_session_id, purpose, range_digest, object_key,
				filename, media_type, duration_ms, size_bytes, sha256, created_at
			) VALUES (
				'cmo_' || $1, $1, 'final', repeat('b', 64), $2,
				'recording.m4a', 'audio/mp4', 60000, 4096, repeat('c', 64), $3
			)
		`, captureID, objectKey, createdAt); err != nil {
			t.Fatalf("seed capture_media_outputs %s: %v", captureID, err)
		}
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_transcript_segments(
			id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
			start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, seq
		) VALUES (
			'vseg_' || $1, 'ev_' || $1, $2, $1, 0, 'live',
			1000, 15000, 'Initial segment transcript line.', 'initial segment transcript line.', 'speech', 'spk_1',
			nextval('public.voice_transcript_segment_seq')
		)
	`, captureID, voiceSessionID); err != nil {
		t.Fatalf("seed voice_transcript_segments %s: %v", captureID, err)
	}
}

func TestMigration01064DownAndUpRoundtripOnPostgres(t *testing.T) {
	pool, dbURL := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	// Verify 01064 objects exist after Up.
	var hasPreBriefs bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.meeting_pre_briefs') IS NOT NULL`).Scan(&hasPreBriefs); err != nil || !hasPreBriefs {
		t.Fatalf("meeting_pre_briefs missing after Up: exists=%t err=%v", hasPreBriefs, err)
	}
	var defaultRetention string
	if err := pool.QueryRow(ctx, `
		SELECT column_default FROM information_schema.columns
		WHERE table_schema='public' AND table_name='voice_settings' AND column_name='audio_retention_policy'
	`).Scan(&defaultRetention); err != nil || !strings.Contains(defaultRetention, "forever") {
		t.Fatalf("voice_settings.audio_retention_policy default=%q err=%v want forever", defaultRetention, err)
	}

	// Execute goose Down for 01064 then re-apply Up.
	pgCfg, err := pgx.ParseConfig(dbURL)
	if err != nil {
		t.Fatalf("parse db url: %v", err)
	}
	sqlDB := stdlib.OpenDB(*pgCfg)
	t.Cleanup(func() { _ = sqlDB.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrationfiles.Files)
	if err != nil {
		t.Fatalf("goose.NewProvider: %v", err)
	}
	if _, err := provider.Down(ctx); err != nil {
		t.Fatalf("goose Down(01064): %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.meeting_pre_briefs') IS NOT NULL`).Scan(&hasPreBriefs); err != nil || hasPreBriefs {
		t.Fatalf("meeting_pre_briefs should be dropped after Down: exists=%t err=%v", hasPreBriefs, err)
	}
	var seriesVerCols int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM information_schema.columns
		WHERE table_schema='public' AND table_name='capture_sessions'
		  AND column_name IN ('calendar_series_version', 'calendar_series_updated_at')
	`).Scan(&seriesVerCols); err != nil || seriesVerCols != 0 {
		t.Fatalf("calendar_series_version/updated_at should be dropped after Down: count=%d err=%v", seriesVerCols, err)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("goose Up(re-apply 01064): %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT to_regclass('public.meeting_capture_segments') IS NOT NULL`).Scan(&hasPreBriefs); err != nil || !hasPreBriefs {
		t.Fatalf("meeting_capture_segments missing after re-Up: exists=%t err=%v", hasPreBriefs, err)
	}
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM information_schema.columns
		WHERE table_schema='public' AND table_name='capture_sessions'
		  AND column_name IN ('calendar_series_version', 'calendar_series_updated_at')
	`).Scan(&seriesVerCols); err != nil || seriesVerCols != 2 {
		t.Fatalf("calendar_series_version/updated_at missing after re-Up: count=%d err=%v", seriesVerCols, err)
	}
}

func TestAudioRetentionSixTiersHonestFailureAndDontSaveGuardPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	type tierCase struct {
		name              string
		accountID         string
		actorID           string
		roomID            string
		captureID         string
		policy            string
		createdAt         time.Time
		withTranscriptDoc bool
		recoveryStatus    string
		wantDeleted       bool
	}
	cases := []tierCase{
		{"forever never deletes", "acc_forever", "act_forever", "room_forever", "cap_forever", "forever", now.Add(-400 * 24 * time.Hour), true, "", false},
		{"1d expired deletes", "acc_1d_old", "act_1d_old", "room_1d_old", "cap_1d_old", "1d", now.Add(-25 * time.Hour), true, "", true},
		{"1d fresh keeps", "acc_1d_new", "act_1d_new", "room_1d_new", "cap_1d_new", "1d", now.Add(-23 * time.Hour), true, "", false},
		{"3d expired deletes", "acc_3d", "act_3d", "room_3d", "cap_3d", "3d", now.Add(-73 * time.Hour), true, "", true},
		{"7d expired deletes", "acc_7d", "act_7d", "room_7d", "cap_7d", "7d", now.Add(-169 * time.Hour), true, "", true},
		{"30d expired deletes", "acc_30d", "act_30d", "room_30d", "cap_30d", "30d", now.Add(-721 * time.Hour), true, "", true},
		{"dont_save settled deletes", "acc_ds_ok", "act_ds_ok", "room_ds_ok", "cap_ds_ok", "dont_save", now.Add(-5 * time.Minute), true, "succeeded", true},
		{"dont_save recovery running keeps", "acc_ds_run", "act_ds_run", "room_ds_run", "cap_ds_run", "dont_save", now.Add(-5 * time.Minute), true, "running", false},
		{"dont_save recovery failed keeps", "acc_ds_fail", "act_ds_fail", "room_ds_fail", "cap_ds_fail", "dont_save", now.Add(-5 * time.Minute), true, "failed", false},
		{"dont_save unsettled transcription keeps", "acc_ds_wait", "act_ds_wait", "room_ds_wait", "cap_ds_wait", "dont_save", now.Add(-5 * time.Minute), false, "", false},
	}

	const tenantID = "tenant_ret"
	objKeys := make(map[string]string)
	for i, tc := range cases {
		seedTenantHumanRoom(t, pool, tenantID, tc.accountID, tc.actorID, tc.accountID, tc.roomID)
		if _, err := pool.Exec(ctx, `
			INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
			VALUES ($1, $2, $3)
		`, tc.accountID, tenantID, tc.policy); err != nil {
			t.Fatalf("seed voice_settings %s: %v", tc.name, err)
		}
		objKey := "object_" + strings.Repeat(hex.EncodeToString([]byte{byte(i + 1)}), 16)
		objKeys[tc.captureID] = objKey
		qn := `{"title":"Keep Me","sections":[{"heading":"Decisions","bullets":["Preserved summary"]}]}`
		if !tc.withTranscriptDoc {
			qn = ""
		}
		seedFinalizedCapture(t, pool, tenantID, tc.roomID, tc.actorID, tc.captureID, "vs_"+tc.captureID, objKey, "", qn, tc.createdAt, tc.withTranscriptDoc)
		if tc.recoveryStatus != "" {
			var recAt any
			if tc.recoveryStatus == "succeeded" {
				recAt = tc.createdAt
			}
			if _, err := pool.Exec(ctx, `
				UPDATE capture_sessions
				SET transcript_recovery_status=$2, transcript_recovery_total_ms=60000, transcript_recovered_at=$3
				WHERE id=$1
			`, tc.captureID, tc.recoveryStatus, recAt); err != nil {
				t.Fatalf("set recovery status: %v", err)
			}
		}
		// Seed a private memo on every capture to prove memo_markdown is 100% preserved!
		if _, err := pool.Exec(ctx, `
			INSERT INTO meeting_memos(tenant_id, owner_actor_id, capture_session_id, memo_markdown, version)
			VALUES ($1, $2, $3, 'OWNER_MEMO_MUST_SURVIVE_' || $3, 1)
		`, tenantID, tc.actorID, tc.captureID); err != nil {
			t.Fatalf("seed memo: %v", err)
		}
	}

	// Also seed a failure-and-retry capture to verify honest failure reporting.
	seedTenantHumanRoom(t, pool, tenantID, "acc_fail", "act_fail", "FailUser", "room_fail")
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ('acc_fail', $1, '1d')
	`, tenantID); err != nil {
		t.Fatal(err)
	}
	failObjKey := "object_deadbeefdeadbeefdeadbeefdeadbeef"
	seedFinalizedCapture(t, pool, tenantID, "room_fail", "act_fail", "cap_fail_io", "vs_fail_io", failObjKey, "", `{"title":"Fail IO","sections":[{"heading":"H","bullets":["B"]}]}`, now.Add(-48*time.Hour), true)

	var mu sync.Mutex
	deletedObjects := make(map[string]bool)
	failOnce := true

	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			defer mu.Unlock()
			if key == failObjKey && failOnce {
				return errors.New("permission denied: EACCES /data/audio")
			}
			deletedObjects[key] = true
			return nil
		},
	})

	report, sweepErr := svc.SweepAudioRetentionAt(ctx, now)
	if sweepErr == nil {
		t.Fatalf("expected error from failing I/O object delete, got nil (report=%+v)", report)
	}
	if report.Deleted != 5 || report.Failed != 1 {
		t.Fatalf("unexpected first sweep report: %+v (want Deleted=5, Failed=1)", report)
	}

	// Verify every tier outcome AND prove memo, quick_notes, transcript rows survived 100%!
	for _, tc := range cases {
		var audioDeletedAt *time.Time
		var memoMD string
		var segCount int
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM capture_sessions WHERE id=$1`, tc.captureID).Scan(&audioDeletedAt); err != nil {
			t.Fatal(err)
		}
		if (audioDeletedAt != nil) != tc.wantDeleted {
			t.Fatalf("%s: audio_deleted_at=%v wantDeleted=%t", tc.name, audioDeletedAt, tc.wantDeleted)
		}
		if deletedObjects[objKeys[tc.captureID]] != tc.wantDeleted {
			t.Fatalf("%s: object deleted=%t want %t", tc.name, deletedObjects[objKeys[tc.captureID]], tc.wantDeleted)
		}
		if err := pool.QueryRow(ctx, `SELECT memo_markdown FROM meeting_memos WHERE capture_session_id=$1`, tc.captureID).Scan(&memoMD); err != nil || memoMD != "OWNER_MEMO_MUST_SURVIVE_"+tc.captureID {
			t.Fatalf("%s: private memo corrupted or missing: %q err=%v", tc.name, memoMD, err)
		}
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM voice_transcript_segments WHERE capture_session_id=$1`, tc.captureID).Scan(&segCount); err != nil || segCount != 1 {
			t.Fatalf("%s: transcript segments lost: count=%d err=%v", tc.name, segCount, err)
		}
		if tc.withTranscriptDoc {
			var qnTitle string
			if err := pool.QueryRow(ctx, `SELECT quick_notes->>'title' FROM capture_sessions WHERE id=$1`, tc.captureID).Scan(&qnTitle); err != nil || qnTitle != "Keep Me" {
				t.Fatalf("%s: quick_notes summary lost: %q err=%v", tc.name, qnTitle, err)
			}
		}
	}

	// HONEST FAILURE GUARDRAIL CHECK: cap_fail_io MUST have audio_deleted_at == NULL,
	// explicit audio_deletion_last_error, audio_deletion_failed_at, and attempts == 1!
	status, err := svc.GetAudioRetentionStatus(ctx, tenantID, "act_fail", "cap_fail_io")
	if err != nil {
		t.Fatalf("GetAudioRetentionStatus(cap_fail_io): %v", err)
	}
	if status.AudioDeletedAt != nil || !status.AudioRetained || status.AudioDeletionAttempts != 1 || status.AudioDeletionFailedAt == nil || !strings.Contains(status.AudioDeletionLastError, "EACCES") {
		t.Fatalf("honest failure guardrail violated: %+v", status)
	}

	// Clear transient I/O failure and run next sweep after first retry backoff -> retries cleanly without expiring cap_1d_new!
	mu.Lock()
	failOnce = false
	mu.Unlock()
	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(20*time.Minute))
	if sweepErr2 != nil || report2.Deleted != 1 || report2.Failed != 0 {
		t.Fatalf("retry sweep failed: report=%+v err=%v", report2, sweepErr2)
	}
	statusAfter, err := svc.GetAudioRetentionStatus(ctx, tenantID, "act_fail", "cap_fail_io")
	if err != nil {
		t.Fatal(err)
	}
	if statusAfter.AudioDeletedAt == nil || statusAfter.AudioRetained || statusAfter.AudioDeletionLastError != "" || statusAfter.AudioDeletionFailedAt != nil {
		t.Fatalf("expected clean deletion after retry, got %+v", statusAfter)
	}
}

func TestResumeCaptureIdempotencyMergeAndRetranscribePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_resume"
		accountID = "acc_alice"
		actorID   = "act_alice"
		roomID    = "room_resume"
		meetingID = "cap_resume_1"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seg0Obj := "object_11111111111111111111111111111111"
	seg1Obj := "object_22222222222222222222222222222222"
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_resume_1", seg0Obj, "series_weekly", `{"title":"Sprint Sync","sections":[{"heading":"Summary","bullets":["Initial wrap"]}]}`, time.Now().UTC().Add(-2*time.Hour), true)

	// Save owner private memo to assert 100% preservation across Resume + Retranscribe!
	const ownerPrivateMemo = "# My Private Notes\n- Never overwrite this memo!"
	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_memos(tenant_id, owner_actor_id, capture_session_id, memo_markdown, version)
		VALUES ($1, $2, $3, $4, 1)
	`, tenantID, actorID, meetingID, ownerPrivateMemo); err != nil {
		t.Fatal(err)
	}

	var (
		summaryTriggerCount int
		capturedSTTReq      meetingworkspace.RetranscribeAudioRequest
		existingObjects     = map[string]bool{seg0Obj: true, seg1Obj: true}
	)

	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		AudioObjectExists: func(_ context.Context, key string) (bool, error) {
			return existingObjects[key], nil
		},
		LoadVoiceSettings: func(_ context.Context, _, _ string) (meetingworkspace.VoiceSettingsSnapshot, error) {
			return meetingworkspace.VoiceSettingsSnapshot{
				SpeechProvider:       "local",
				LocalModelID:         "sensevoice-small",
				Language:             "auto",
				SpokenLanguages:      []string{"zh", "en"},
				CustomVocabulary:     []string{"LingerX", "oMLX", "Noise_XK"},
				AudioRetentionPolicy: "forever",
			}, nil
		},
		RetranscribeAudio: func(_ context.Context, req meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			capturedSTTReq = req
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				STTModelID:  "sensevoice-small",
				Utterances: []meetingworkspace.RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 8000, SpeakerID: "spk_1", Text: "LingerX oMLX crisp retranscribed line.", CaptureSegmentIndex: 0},
					{StartOffsetMS: 65000, EndOffsetMS: 72000, SpeakerID: "spk_2", Text: "Continued segment retranscribed cleanly.", CaptureSegmentIndex: 1},
				},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			summaryTriggerCount++
			return "pending", nil
		},
	})

	// 1. Start resumed capture segment 1 with idempotency key.
	res1, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0001",
	})
	if err != nil {
		t.Fatalf("ResumeMeetingCapture start: %v", err)
	}
	if res1.Segment.SegmentIndex != 1 || res1.Segment.Status != "recording" || res1.Segment.TimelineOffsetMS != 60_000 {
		t.Fatalf("unexpected started continuation segment: %+v", res1.Segment)
	}

	// Idempotent replay with same key & payload returns identical segment without conflict.
	res1Replay, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0001",
	})
	if err != nil || res1Replay.Segment.SegmentID != res1.Segment.SegmentID {
		t.Fatalf("idempotent replay mismatch: got=%+v err=%v", res1Replay, err)
	}

	// Reusing same idempotency key with different payload MUST return ErrIdempotencyConflict.
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0001",
		Complete:       true,
	}); !errors.Is(err, meetingworkspace.ErrIdempotencyConflict) {
		t.Fatalf("expected ErrIdempotencyConflict on reused key, got %v", err)
	}

	// Attempting a second concurrent resume while segment 1 is still recording MUST return 409 ErrMeetingCaptureInProgress.
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0002",
	}); !errors.Is(err, meetingworkspace.ErrMeetingCaptureInProgress) {
		t.Fatalf("expected ErrMeetingCaptureInProgress while segment 1 recording, got %v", err)
	}

	// Seed authorized continuation audio document version for segment 1 (P0 server-derived audio invariant).
	if _, err := pool.Exec(ctx, `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ('doc_aud_resume_seg1', $1, 'Continuation 1 Audio', 'file', $2, 'human', $2, 'human', 'active')
	`, tenantID, actorID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
		) VALUES (
			'dver_aud_resume_seg1', $1, 'doc_aud_resume_seg1', 1, 'continuation-1.m4a', 'file',
			'audio/mp4', 2048, $2, $3, 'ordinary_upload', $4
		)
	`, tenantID, strings.Repeat("d", 64), seg1Obj, actorID); err != nil {
		t.Fatal(err)
	}

	// 2. Complete segment 1 and merge chronologically into the SAME meeting.
	completed, err := svc.CompleteResumedCaptureSegment(ctx, meetingworkspace.CompleteResumedSegmentInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		SegmentID:      res1.Segment.SegmentID,
		IdempotencyKey: "complete-key-0001",
		Audio: meetingworkspace.ContinuationAudioMetadata{
			DocumentVersionID: "dver_aud_resume_seg1",
			DurationMS:        45_000,
		},
		TranscriptSegments: []meetingworkspace.ContinuationTranscriptUtterance{
			{StartOffsetMS: 2_000, EndOffsetMS: 12_000, SpeakerID: "spk_2", Text: "Added follow-up decision after resuming."},
		},
	})
	if err != nil {
		t.Fatalf("CompleteResumedCaptureSegment: %v", err)
	}
	if completed.TotalSegmentCount != 2 || completed.MergedTranscriptSegments != 1 || completed.MeetingTimelineDurationMS != 105_000 || !completed.SummaryRefreshTriggered {
		t.Fatalf("unexpected completion result: %+v", completed)
	}

	// Verify transcript workspace shows BOTH segments chronologically with divider AND preserves immutable segment 0 audio!
	ws, err := svc.GetTranscript(ctx, tenantID, actorID, meetingID)
	if err != nil {
		t.Fatalf("GetTranscript after resume: %v", err)
	}
	if len(ws.CaptureSegments) != 2 || ws.CaptureSegments[0].AudioObjectKey != seg0Obj || ws.CaptureSegments[1].AudioObjectKey != seg1Obj {
		t.Fatalf("expected immutable segment 0 + segment 1 audio preserved: %+v", ws.CaptureSegments)
	}
	if len(ws.Segments) != 2 || ws.Segments[0].CaptureSegmentIndex != 0 || ws.Segments[1].CaptureSegmentIndex != 1 {
		t.Fatalf("expected merged chronological transcript segments: %+v", ws.Segments)
	}
	if !strings.Contains(ws.RenderedMarkdown, "--- Resumed Capture Segment 1 ---") {
		t.Fatalf("expected visual continuation divider in rendered transcript:\n%s", ws.RenderedMarkdown)
	}
	// Prove #1937 cross-segment trim compatibility across immutable segments 0 and 1.
	trimSlices, err := meetingworkspace.ResolveMultiSegmentAudioTrimRanges(ws.CaptureSegments, 50_000, 75_000)
	if err != nil || len(trimSlices) != 2 || trimSlices[0].AudioObjectKey != seg0Obj || trimSlices[1].AudioObjectKey != seg1Obj {
		t.Fatalf("#1937 cross-segment trim compatibility failed: slices=%+v err=%v", trimSlices, err)
	}

	// 3. Re-Transcribe: unconfirmed MUST fail with ErrConfirmationRequired!
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: false,
		IdempotencyKey:           "retranscribe-0001",
	}); !errors.Is(err, meetingworkspace.ErrConfirmationRequired) {
		t.Fatalf("expected ErrConfirmationRequired when confirm_replace_transcript=false, got %v", err)
	}

	// Confirmed re-transcribe with auto_summarize_meetings=true (default):
	beforeTriggers := summaryTriggerCount
	retRes, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "retranscribe-0001",
	})
	if err != nil {
		t.Fatalf("RetranscribeMeeting: %v", err)
	}
	if !retRes.MemoPreserved || !retRes.SummaryTriggered || summaryTriggerCount != beforeTriggers+1 || retRes.RetranscribeCount != 1 {
		t.Fatalf("unexpected retranscribe result: %+v", retRes)
	}
	if len(capturedSTTReq.AudioSegments) != 2 || len(capturedSTTReq.CustomVocabulary) != 3 || len(capturedSTTReq.SpokenLanguages) != 2 {
		t.Fatalf("expected both audio segments + PR #2756 custom_vocabulary & spoken_languages forwarded to STT: %+v", capturedSTTReq)
	}

	// Verify private memo_markdown is 100% untouched!
	memo, err := svc.GetMemo(ctx, tenantID, actorID, meetingID)
	if err != nil || memo.MemoMarkdown != ownerPrivateMemo {
		t.Fatalf("private memo was modified by retranscribe: memo=%+v err=%v", memo, err)
	}

	// Verify auto_summarize_meetings=false prevents triggering AI summary on retranscribe!
	disableAuto := false
	if _, err := svc.UpdatePreferences(ctx, tenantID, actorID, meetingworkspace.UpdatePreferencesInput{
		AutoSummarizeMeetings: &disableAuto,
	}); err != nil {
		t.Fatal(err)
	}
	beforeTriggers = summaryTriggerCount
	retRes2, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "retranscribe-0002",
	})
	if err != nil || retRes2.SummaryTriggered || summaryTriggerCount != beforeTriggers {
		t.Fatalf("expected auto_summarize_meetings=false to skip summary trigger: res=%+v count=%d", retRes2, summaryTriggerCount)
	}

	// 4. Once raw audio is deleted (audio_deleted_at IS NOT NULL), retranscribe MUST return 409 AUDIO_NOT_RETAINED!
	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET audio_deleted_at=now() WHERE id=$1`, meetingID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "retranscribe-0003",
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained after audio_deleted_at set, got %v", err)
	}

	// 5. Archived / hidden meeting MUST reject resume-capture with ErrMeetingArchived (409)!
	if _, err := pool.Exec(ctx, `
		INSERT INTO hidden_meetings(tenant_id, owner_actor_id, capture_session_id)
		VALUES ($1, $2, $3)
	`, tenantID, actorID, meetingID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-archived-01",
	}); !errors.Is(err, meetingworkspace.ErrMeetingArchived) {
		t.Fatalf("expected ErrMeetingArchived on hidden meeting, got %v", err)
	}
}

func TestPreBriefAirGapIsolationSeriesHistoryAndZeroMemoLeakPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantA  = "tenant_a"
		tenantB  = "tenant_b"
		seriesID = "cal_series_product_weekly"
		secretA  = "ALICE_PRIVATE_MEMO_SENTINEL_111"
		secretB  = "BOB_PRIVATE_MEMO_SENTINEL_222"
		secretTB = "TENANT_B_SECRET_SENTINEL_333"
	)

	seedTenantHumanRoom(t, pool, tenantA, "acc_alice", "act_alice", "Alice", "room_shared_a")
	seedTenantHumanRoom(t, pool, tenantA, "acc_bob", "act_bob", "Bob", "room_bob_only")
	seedTenantHumanRoom(t, pool, tenantB, "acc_eve", "act_eve", "Eve", "room_tenant_b")

	// Add Bob as a member of room_shared_a so both Alice and Bob share the room,
	// while keeping their private meeting_memos and Personal Wikis strictly isolated!
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ('room_shared_a', $1, 'act_bob', 'member', 'act_alice')
	`, tenantA); err != nil {
		t.Fatal(err)
	}

	// Seed 4 prior finalized meetings in Tenant A series + 1 meeting in Tenant B same series ID.
	base := time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC)
	for i := 1; i <= 4; i++ {
		cid := "cap_series_a_" + string(rune('0'+i))
		qn := `{"title":"Product Weekly #` + string(rune('0'+i)) + `","sections":[{"key":"decisions","heading":"Decisions","bullets":["Ship milestone ` + string(rune('0'+i)) + `"]},{"key":"action_items","heading":"Action Items","bullets":["Follow up on benchmark ` + string(rune('0'+i)) + `"]}]}`
		seedFinalizedCapture(t, pool, tenantA, "room_shared_a", "act_alice", cid, "vs_"+cid, "", seriesID, qn, base.Add(time.Duration(i)*24*time.Hour), true)
	}
	// Seed private memos for Alice and Bob on cap_series_a_4 — NEITHER must ever leak into pre-brief!
	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_memos(tenant_id, owner_actor_id, capture_session_id, memo_markdown, version)
		VALUES
			($1, 'act_alice', 'cap_series_a_4', $2, 1),
			($1, 'act_bob', 'cap_series_a_4', $3, 1)
	`, tenantA, secretA, secretB); err != nil {
		t.Fatal(err)
	}
	// Seed Tenant B meeting with SAME calendar_series_id to prove cross-tenant isolation!
	seedFinalizedCapture(t, pool, tenantB, "room_tenant_b", "act_eve", "cap_series_b_1", "vs_b_1", "", seriesID, `{"title":"`+secretTB+`","sections":[{"heading":"Secret","bullets":["`+secretTB+`"]}]}`, base.Add(10*24*time.Hour), true)

	// Seed open tracking item for Alice referencing cap_series_a_4 (and another for Eve in Tenant B).
	if _, err := pool.Exec(ctx, `
		INSERT INTO memory_index.tracking_items(id, tenant_id, owner_actor_id, kind, content, due_text, source_ref, source_timezone, status)
		VALUES
			('ti_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', $1, 'act_alice', 'todo', 'Confirm Q1 rollout SLA', 'Next Tuesday', 'meeting:cap_series_a_4', 'UTC', 'open'),
			('ti_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', $2, 'act_eve', 'todo', $3, 'Tomorrow', 'meeting:cap_series_b_1', 'UTC', 'open')
	`, tenantA, tenantB, secretTB); err != nil {
		t.Fatal(err)
	}

	// Seed Personal Wiki contact page for Alice (and a private contact page for Eve in Tenant B).
	if _, err := pool.Exec(ctx, `
		INSERT INTO personal_wikis(id, tenant_id, owner_actor_id)
		VALUES ('wiki_alice', $1, 'act_alice'), ('wiki_eve', $2, 'act_eve')
	`, tenantA, tenantB); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ('doc_wiki_carol', $1, 'Carol Wu', 'markdown', 'act_alice', 'human', 'act_alice', 'human', 'active'),
		       ('doc_wiki_eve_c', $2, 'Carol Wu', 'markdown', 'act_eve', 'human', 'act_eve', 'human', 'active')
	`, tenantA, tenantB); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, wiki_id, status, role)
		VALUES ('binding_doc_wiki_carol', $1, 'doc_wiki_carol', 'wiki_page', 'wiki_alice', 'active', 'viewer'),
		       ('binding_doc_wiki_eve_c', $2, 'doc_wiki_eve_c', 'wiki_page', 'wiki_eve', 'active', 'viewer')
	`, tenantA, tenantB); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_wiki_pages(wiki_id, tenant_id, page_key, document_id)
		VALUES ('wiki_alice', $1, 'contacts/carol-wu.md', 'doc_wiki_carol'),
		       ('wiki_eve', $2, 'contacts/carol-wu.md', 'doc_wiki_eve_c')
	`, tenantA, tenantB); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_texts(document_id, tenant_id, source_kind, source_id, status, search_text, markdown, markdown_sha256)
		VALUES ('doc_wiki_carol', $1, 'file_version', 'dver_wiki_carol', 'ready', 'Carol Wu Principal PM', $4, repeat('a', 64)),
		       ('doc_wiki_eve_c', $2, 'file_version', 'dver_wiki_eve_c', 'ready', $3, $5, repeat('b', 64))
	`, tenantA, tenantB, secretTB, "# Carol Wu\nPrincipal PM owning LingerX Voice & Audio Retention.", "# Carol Wu\n"+secretTB); err != nil {
		t.Fatal(err)
	}

	// Seed an owner Library folder and set series default template + default folder!
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, name, sort_key)
		VALUES ('folder_weekly_a', $1, 'personal', 'act_alice', 'folder', 'Weekly Syncs', 'a0')
	`, tenantA); err != nil {
		t.Fatal(err)
	}

	airgapOn := true
	cloudLLMCalls := 0
	cloudSynth := preBriefSynthFunc(func(_ context.Context, _ meetingworkspace.PreBriefSynthesisRequest) (meetingworkspace.PreBriefSynthesisOutput, error) {
		cloudLLMCalls++
		return meetingworkspace.PreBriefSynthesisOutput{Headline: "CLOUD_SHOULD_NOT_RUN"}, nil
	})

	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool:                       pool,
		IsAirgapped:                func() bool { return airgapOn },
		PreBriefRuntimeSynthesizer: cloudSynth,
	})

	// Set series default with template + folder inheritance.
	def, err := svc.PutSeriesDefault(ctx, tenantA, "act_alice", seriesID, "decisions_actions", "detailed", "folder_weekly_a")
	if err != nil || def.DefaultFolderID != "folder_weekly_a" {
		t.Fatalf("PutSeriesDefault with folder failed: %+v err=%v", def, err)
	}

	// Verify series history reverse-chronological cursor pagination (page size 2 -> 2 pages).
	page1, err := svc.GetSeriesHistory(ctx, tenantA, "act_alice", seriesID, "", 2)
	if err != nil || len(page1.Items) != 2 || page1.NextCursor == "" || page1.SeriesDefaults == nil || page1.SeriesDefaults.DefaultFolderID != "folder_weekly_a" {
		t.Fatalf("GetSeriesHistory page1 mismatch: %+v err=%v", page1, err)
	}
	if page1.Items[0].MeetingID != "cap_series_a_4" || page1.Items[1].MeetingID != "cap_series_a_3" {
		t.Fatalf("expected reverse chronological order, got %s then %s", page1.Items[0].MeetingID, page1.Items[1].MeetingID)
	}
	page2, err := svc.GetSeriesHistory(ctx, tenantA, "act_alice", seriesID, page1.NextCursor, 2)
	if err != nil || len(page2.Items) != 2 || page2.NextCursor != "" || page2.Items[0].MeetingID != "cap_series_a_2" || page2.Items[1].MeetingID != "cap_series_a_1" {
		t.Fatalf("GetSeriesHistory page2 mismatch: %+v err=%v", page2, err)
	}

	// Generate pre-meeting brief under Air-Gap=true:
	// MUST NOT call cloud LLM, MUST include prior published summaries + open action items + Alice's Wiki context for Carol Wu,
	// and MUST leak ZERO bytes of Alice/Bob private memos or Tenant B secrets!
	brief, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        "acc_alice",
		TenantID:         tenantA,
		OwnerActorID:     "act_alice",
		CalendarSeriesID: seriesID,
		MeetingTitle:     "Product Weekly #5",
		Attendees:        []string{"Carol Wu"},
		MaxPriorMeetings: 4,
		IdempotencyKey:   "prebrief-airgap-01",
	})
	if err != nil {
		t.Fatalf("GeneratePreMeetingBrief(airgap): %v", err)
	}
	if cloudLLMCalls != 0 {
		t.Fatalf("AIR-GAP VIOLATION: cloud runtime LLM was called %d times while airgap=true", cloudLLMCalls)
	}
	if !brief.OfflineEnforced || brief.GenerationMode != "deterministic" {
		t.Fatalf("expected offline_enforced=true deterministic fallback, got %+v", brief)
	}
	if len(brief.SourceMeetingIDs) != 4 || len(brief.OpenActionItems) == 0 || len(brief.AttendeeContext) != 1 {
		t.Fatalf("expected 4 prior sessions, open action items, and 1 Personal Wiki attendee context: %+v", brief)
	}
	if !strings.Contains(brief.BriefMarkdown, "Confirm Q1 rollout SLA") || !strings.Contains(brief.BriefMarkdown, "Principal PM owning LingerX Voice") {
		t.Fatalf("expected open action item and Personal Wiki attendee context in brief:\n%s", brief.BriefMarkdown)
	}
	for _, forbidden := range []string{secretA, secretB, secretTB} {
		if strings.Contains(brief.BriefMarkdown, forbidden) {
			t.Fatalf("PRIVACY/TENANT VIOLATION: brief leaked %q:\n%s", forbidden, brief.BriefMarkdown)
		}
	}

	// Verify Bob generating pre-brief in same shared room NEVER sees Alice's private memo OR Alice's Personal Wiki!
	bobBrief, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        "acc_bob",
		TenantID:         tenantA,
		OwnerActorID:     "act_bob",
		CalendarSeriesID: seriesID,
		Attendees:        []string{"Carol Wu"},
	})
	if err != nil {
		t.Fatalf("Bob GeneratePreMeetingBrief: %v", err)
	}
	if len(bobBrief.AttendeeContext) != 0 {
		t.Fatalf("CROSS-USER WIKI LEAK: Bob received Alice's Personal Wiki attendee context: %+v", bobBrief.AttendeeContext)
	}
	if strings.Contains(bobBrief.BriefMarkdown, secretA) || strings.Contains(bobBrief.BriefMarkdown, secretB) {
		t.Fatalf("CROSS-USER MEMO LEAK in Bob's brief:\n%s", bobBrief.BriefMarkdown)
	}

	// Verify auto_prepare_meeting_briefs defaults to true and skips scheduled pre-briefs when disabled.
	prefs, err := svc.GetPreferences(ctx, tenantA, "act_alice")
	if err != nil || !prefs.AutoPrepareMeetingBriefs {
		t.Fatalf("expected auto_prepare_meeting_briefs default=true, got %+v err=%v", prefs, err)
	}
	disableBriefs := false
	if _, err := svc.UpdatePreferences(ctx, tenantA, "act_alice", meetingworkspace.UpdatePreferencesInput{
		AutoPrepareMeetingBriefs: &disableBriefs,
	}); err != nil {
		t.Fatal(err)
	}
	skipped, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        "acc_alice",
		TenantID:         tenantA,
		OwnerActorID:     "act_alice",
		CalendarSeriesID: seriesID,
		TriggerKind:      "scheduled",
	})
	if err != nil || !skipped.Skipped || skipped.SkipReason != "auto_prepare_disabled" {
		t.Fatalf("expected scheduled brief skipped when auto_prepare_meeting_briefs=false, got %+v err=%v", skipped, err)
	}
}

type preBriefSynthFunc func(ctx context.Context, req meetingworkspace.PreBriefSynthesisRequest) (meetingworkspace.PreBriefSynthesisOutput, error)

func (f preBriefSynthFunc) SynthesizePreBrief(ctx context.Context, req meetingworkspace.PreBriefSynthesisRequest) (meetingworkspace.PreBriefSynthesisOutput, error) {
	return f(ctx, req)
}
