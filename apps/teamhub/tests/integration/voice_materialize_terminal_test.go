package integration_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

type stubVoiceMaterializer struct{ err error }

func (m stubVoiceMaterializer) Materialize(_ context.Context, input voicemedia.MaterializeRequest) (voicemedia.MaterializedAudio, error) {
	if m.err != nil {
		return voicemedia.MaterializedAudio{}, m.err
	}
	digest := sha256.Sum256([]byte(input.CaptureSessionID))
	// capture_media_outputs.object_key is unique, so each purpose needs its own key.
	return voicemedia.MaterializedAudio{ObjectKey: "voice/" + input.CaptureSessionID + "/" + input.Purpose, Filename: "capture.m4a", MediaType: "audio/mp4", DurationMS: 1000, SizeBytes: 15, SHA256: hex.EncodeToString(digest[:])}, nil
}

type voiceMaterializeState struct {
	attempts      int32
	captureStatus string
}

func TestVoiceMaterializationStopsWhenDocumentOwnerIsGone(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	service := newVoiceMaterializeTestService(t, env, root, stubVoiceMaterializer{})
	deletingCapture, deletingRoom := seedVoiceMaterialization(t, env, alice, "deleting", true)
	// A Room under deletion rejects the upload and every Room Event.
	if _, err := env.pool.Exec(t.Context(), `UPDATE rooms SET deletion_started_at=now(),deletion_started_by_actor_id='actor_acme_alice' WHERE id=$1`, deletingRoom); err != nil {
		t.Fatal(err)
	}
	if next, err := service.RunJobStepForTest(t.Context(), voicemedia.CaptureMaterializeArgs{CaptureSessionID: deletingCapture}); next != voicemedia.JobDone || err != nil {
		t.Fatalf("deleting Room next=%v err=%v", next, err)
	}
	if state := readVoiceMaterializeState(t, env, deletingCapture); state.captureStatus != "failed" || state.attempts != 1 {
		t.Fatalf("deleting Room state=%+v", state)
	}
	if count := captureFailedEvents(t, env, deletingRoom, deletingCapture); count != 0 {
		t.Fatalf("deleting Room events=%d", count)
	}
	if next, err := service.RunJobStepForTest(t.Context(), voicemedia.CaptureMaterializeArgs{CaptureSessionID: deletingCapture}); next != voicemedia.JobDone || err != nil {
		t.Fatalf("terminal materialization step next=%v err=%v", next, err)
	}
	if state := readVoiceMaterializeState(t, env, deletingCapture); state.attempts != 1 {
		t.Fatalf("terminal materialization was claimed again: %+v", state)
	}
	requireVoiceJobQueued(t, env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: deletingCapture}, "deleting Room")
}

func TestVoiceMaterializationStopsAfterRoomDeletion(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	captureID, roomID := seedVoiceMaterialization(t, env, alice, "deleted", true)
	if status, _, _ := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID, nil, ""); status != http.StatusNoContent {
		t.Fatalf("delete Room status=%d", status)
	}
	requireMaterializationStoppedAfterDeletion(t, env, root, roomID, captureID)
}

func TestVoiceMaterializationStopsAfterThreadParentDeletion(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	parent := env.createRoom(alice, acmeTenant, "Voice parent", "voice-parent")
	message := createHumanMessage(t, env, alice, parent, "Thread root", "voice-root")
	thread := requestMessageThread(t, env, alice, parent, message, "voice-thread")
	if thread.status != http.StatusCreated || thread.room.ParentRoomID != parent || thread.room.RootMessageID != message {
		t.Fatalf("create Thread status=%d room=%+v", thread.status, thread.room)
	}
	ctx := t.Context()
	roomID := thread.room.ID
	recorder := newVoiceRecorderRoom(t, env.pool)
	recorder.handle = func(string, []byte) any { return map[string]any{} }
	media := voicemedia.New(env.pool, recorder.provider(voicemedia.LiveKitConfig{}, env.pool), nil)
	voice, err := media.CreateVoiceSession(ctx, voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: loginSessionOf(t, env, "account_alice").String,
		RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if err != nil || voice.TenantID != acmeTenant || voice.RoomID != roomID {
		t.Fatalf("Thread VoiceSession tenant=%s room=%s err=%v", voice.TenantID, voice.RoomID, err)
	}
	capture, err := media.BeginCapture(ctx, voicemedia.BeginCaptureRequest{AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voice.ID})
	if err != nil || capture.RoomID != roomID || capture.Status != "recording" {
		t.Fatalf("Thread Capture room=%s status=%s err=%v", capture.RoomID, capture.Status, err)
	}
	captureID := capture.ID
	if stopped, err := media.EndCapture(ctx, voicemedia.EndCaptureRequest{AccountID: "account_alice", CaptureSessionID: captureID}); err != nil || stopped.Status != "finalizing" {
		t.Fatalf("stop Thread Capture status=%s err=%v", stopped.Status, err)
	}
	q := store.New(env.pool)
	epoch, err := q.GetLatestVoiceMediaEpochForCapture(ctx, captureID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := q.CreateCaptureMediaRange(ctx, store.CreateCaptureMediaRangeParams{
		ID: "thread_range", CaptureSessionID: captureID, EpochID: textForVoiceTest(epoch.ID), Kind: "media",
		StartOffsetMs: capture.RequestedStartOffsetMS, EndOffsetMs: capture.RequestedStartOffsetMS + 1000, Reason: "test",
	}); err != nil {
		t.Fatal(err)
	}
	if err := q.RequestVoiceCaptureMaterialization(ctx, captureID); err != nil {
		t.Fatal(err)
	}
	if status, _, _ := env.request(alice, http.MethodDelete, "/v0/rooms/"+parent, nil, ""); status != http.StatusNoContent {
		t.Fatalf("delete parent status=%d", status)
	}
	if _, err := q.GetActiveRoomForMutation(ctx, roomID); err != nil {
		t.Fatalf("Thread must still be active: %v", err)
	}
	requireMaterializationStoppedAfterDeletion(t, env, root, roomID, captureID)
}

func requireMaterializationStoppedAfterDeletion(t *testing.T, env *testEnv, root, roomID, captureID string) {
	t.Helper()
	service := newVoiceMaterializeTestService(t, env, root, stubVoiceMaterializer{})
	for range 2 {
		if next, err := service.RunJobStepForTest(t.Context(), voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}); next != voicemedia.JobDone || err != nil {
			t.Fatalf("deleted Room next=%v err=%v", next, err)
		}
		if state := readVoiceMaterializeState(t, env, captureID); state.captureStatus != "failed" || state.attempts != 1 {
			t.Fatalf("deleted Room state=%+v", state)
		}
	}
	if count := captureFailedEvents(t, env, roomID, captureID); count != 0 {
		t.Fatalf("deleted Room events=%d", count)
	}
	requireVoiceJobQueued(t, env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: captureID}, "deleted Room")
	if voiceJobQueued(t, env.pool, voicemedia.CaptureCompletionArgs{CaptureSessionID: captureID}) {
		t.Fatal("deleted Room queued completion")
	}
	if voiceJobQueued(t, env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}) {
		t.Fatal("deleted Room queued another materialization")
	}
}

func TestVoiceMaterializationFinalizesAfterRoomDeletionRollsBack(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	captureID, roomID := seedVoiceMaterialization(t, env, alice, "rollback", true)
	service := newVoiceMaterializeTestService(t, env, root, stubVoiceMaterializer{})
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	rooms := collaboration.New(env.pool, nil, nil, nil, nil, nil)
	if err := rooms.DeleteRoomInTx(ctx, tx, "account_alice", roomID); err != nil {
		_ = tx.Rollback(t.Context())
		t.Fatal(err)
	}
	done := make(chan struct{})
	var next time.Duration
	var stepErr error
	go func() {
		defer close(done)
		next, stepErr = service.RunJobStepForTest(ctx, voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID})
	}()
	defer func() {
		cancel()
		_ = tx.Rollback(t.Context())
		<-done
	}()
	// The claim commits before the account read waits on the deleting membership.
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		var waiting bool
		if err := env.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
			WHERE datname=current_database() AND wait_event_type='Lock'
			  AND position('GetCaptureSessionForAccount' in query)>0
			  AND $1::int=ANY(pg_blocking_pids(pid)))`, tx.Conn().PgConn().PID()).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case <-done:
			t.Fatalf("step returned before waiting for deletion: next=%v err=%v", next, stepErr)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-ticker.C:
		}
	}
	if state := readVoiceMaterializeState(t, env, captureID); state.captureStatus != "finalizing" || state.attempts != 1 {
		t.Fatalf("blocked Capture state=%+v", state)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	<-done
	if next != voicemedia.JobDone || stepErr != nil {
		t.Fatalf("after rollback next=%v err=%v", next, stepErr)
	}
	requireMaterializationAfterRollback(t, env, roomID, captureID, 1)
}

func TestVoiceMaterializationRetriesDuringUncommittedRoomDeletion(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	captureID, roomID := seedVoiceMaterialization(t, env, alice, "pending", true)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err = store.New(tx).BeginRoomDeletion(ctx, store.BeginRoomDeletionParams{
		RoomID: roomID, DeletionStartedByActorID: "actor_acme_alice",
		DeletionStartedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	// Only the materializer returns this particular miss.
	requireMaterializationRetry(t, ctx, env, root, roomID, captureID, fmt.Errorf("staging: %w", pgx.ErrNoRows))
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, "UPDATE capture_sessions SET materialize_retry_at=clock_timestamp() WHERE id=$1", captureID); err != nil {
		t.Fatal(err)
	}
	service := newVoiceMaterializeTestService(t, env, root, stubVoiceMaterializer{})
	if next, err := service.RunJobStepForTest(ctx, voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}); next != voicemedia.JobDone || err != nil {
		t.Fatalf("retry after rollback next=%v err=%v", next, err)
	}
	requireMaterializationAfterRollback(t, env, roomID, captureID, 2)
}

func requireMaterializationAfterRollback(t *testing.T, env *testEnv, roomID, captureID string, attempts int32) {
	t.Helper()
	if state := readVoiceMaterializeState(t, env, captureID); state.captureStatus != "finalized" || state.attempts != attempts {
		t.Fatalf("after rollback state=%+v", state)
	}
	finalized := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1 AND resource_id=$2
		AND event_type='capture.session.changed' AND payload->>'status'='finalized'`, roomID, captureID)
	if failed := captureFailedEvents(t, env, roomID, captureID); failed != 0 || finalized != 1 {
		t.Fatalf("after rollback events: failed=%d finalized=%d", failed, finalized)
	}
	if voiceJobQueued(t, env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}) {
		t.Fatal("rollback queued another materialization")
	}
	requireVoiceJobQueued(t, env.pool, voicemedia.CaptureCompletionArgs{CaptureSessionID: captureID}, "after rollback")
	requireVoiceJobQueued(t, env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: captureID}, "after rollback")
}

func TestVoiceMaterializationRetriesNoRowsInActiveRoom(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	captureID, roomID := seedVoiceMaterialization(t, env, alice, "missing", true)
	requireMaterializationRetry(t, t.Context(), env, root, roomID, captureID, pgx.ErrNoRows)
}

func requireMaterializationRetry(t *testing.T, ctx context.Context, env *testEnv, root, roomID, captureID string, cause error) {
	t.Helper()
	service := newVoiceMaterializeTestService(t, env, root, stubVoiceMaterializer{err: cause})
	if next, err := service.RunJobStepForTest(ctx, voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}); next != 5*time.Second || !errors.Is(err, cause) {
		t.Fatalf("active Room next=%v err=%v", next, err)
	}
	if state := readVoiceMaterializeState(t, env, captureID); state.captureStatus != "finalizing" || state.attempts != 1 {
		t.Fatalf("active Room state=%+v", state)
	}
	if captureFailedEvents(t, env, roomID, captureID) != 0 || voiceJobQueued(t, env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: captureID}) {
		t.Fatal("retry emitted a failure or queued staging cleanup")
	}
	if voiceJobQueued(t, env.pool, voicemedia.CaptureCompletionArgs{CaptureSessionID: captureID}) {
		t.Fatal("retry queued completion")
	}
}

func TestVoiceMaterializationRetryBackoffBecomesTerminal(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	captureID, roomID := seedVoiceMaterialization(t, env, alice, "budget", true)
	cause := errors.New("staging unavailable")
	service := newVoiceMaterializeTestService(t, env, root, stubVoiceMaterializer{err: cause})
	const maxAttempts = 12
	const capped = 5 * time.Minute
	wantDelays := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second, 40 * time.Second, 80 * time.Second, 160 * time.Second, capped, capped, capped, capped, capped}
	for attempt := int32(1); attempt <= maxAttempts; attempt++ {
		next, err := service.RunJobStepForTest(t.Context(), voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID})
		state := readVoiceMaterializeState(t, env, captureID)
		if state.attempts != attempt {
			t.Fatalf("attempt %d state=%+v", attempt, state)
		}
		if attempt < maxAttempts {
			if !errors.Is(err, cause) || state.captureStatus != "finalizing" {
				t.Fatalf("attempt %d err=%v state=%+v", attempt, err, state)
			}
			if want := wantDelays[attempt-1]; next != want {
				t.Fatalf("attempt %d delay=%v want=%v", attempt, next, want)
			}
			// A wake inside the back-off waits it out without spending an attempt.
			if early, earlyErr := service.RunJobStepForTest(t.Context(), voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}); earlyErr != nil || early <= 0 || early > wantDelays[attempt-1] {
				t.Fatalf("attempt %d early wake next=%v err=%v", attempt, early, earlyErr)
			}
			if state := readVoiceMaterializeState(t, env, captureID); state.attempts != attempt {
				t.Fatalf("attempt %d early wake spent an attempt: %+v", attempt, state)
			}
			if _, err = env.pool.Exec(t.Context(), "UPDATE capture_sessions SET materialize_retry_at=clock_timestamp() WHERE id=$1", captureID); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err != nil || next != voicemedia.JobDone || state.captureStatus != "failed" {
			t.Fatalf("exhausted next=%v err=%v state=%+v", next, err, state)
		}
	}
	if count := captureFailedEvents(t, env, roomID, captureID); count != 1 {
		t.Fatalf("capture failed events=%d", count)
	}
	if next, err := service.RunJobStepForTest(t.Context(), voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}); next != voicemedia.JobDone || err != nil {
		t.Fatalf("exhausted materialization was claimed again next=%v err=%v", next, err)
	}
}

func TestVoiceMaterializationTranscriptWaitKeepsRetryBudget(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, root := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil, skipping(app.VoiceJobs))
	captureID, _ := seedVoiceMaterialization(t, env, alice, "wait", false)
	service := newVoiceMaterializeTestService(t, env, root, stubVoiceMaterializer{})
	for range 15 {
		if next, err := service.RunJobStepForTest(t.Context(), voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureID}); next != time.Second || err != nil {
			t.Fatalf("transcript wait next=%v err=%v", next, err)
		}
		state := readVoiceMaterializeState(t, env, captureID)
		if state.attempts != 0 || state.captureStatus != "finalizing" {
			t.Fatalf("transcript wait state=%+v", state)
		}
	}
}

func seedVoiceMaterialization(t *testing.T, env *testEnv, alice *http.Client, id string, transcriptComplete bool) (captureID, roomID string) {
	t.Helper()
	q := store.New(env.pool)
	roomID = env.createRoom(alice, acmeTenant, "Voice materialize "+id, "voice-materialize-"+id)
	voice, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{Client: "web", ID: "voice_materialize_" + id, AccountID: "account_alice", AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID, ProviderRoomName: "materialize-" + id, ParticipantIdentity: id, Purpose: "hardware_control"})
	if err != nil {
		t.Fatal(err)
	}
	capture, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{ID: "capture_materialize_" + id, AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voice.ID, StartOffsetMs: 0})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{ID: capture.ID, Status: "recording"}); err != nil {
		t.Fatal(err)
	}
	if transcriptComplete {
		if _, err = q.AdvanceCaptureTranscriptCoverage(t.Context(), store.AdvanceCaptureTranscriptCoverageParams{SessionID: capture.ID, AccountID: "account_alice", RoomID: roomID, StreamID: id, Lane: "live", StartOffsetMs: 0, EndOffsetMs: 1000}); err != nil {
			t.Fatal(err)
		}
	}
	epoch, err := q.CreateVoiceMediaEpoch(t.Context(), store.CreateVoiceMediaEpochParams{ID: "epoch_materialize_" + id, VoiceSessionID: voice.ID, CaptureSessionID: capture.ID, StagingPrefix: "voice-staging/" + capture.ID + "/epoch-0"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.CreateCaptureMediaRange(t.Context(), store.CreateCaptureMediaRangeParams{ID: "range_materialize_" + id, CaptureSessionID: capture.ID, EpochID: textForVoiceTest(epoch.ID), Kind: "media", StartOffsetMs: 0, EndOffsetMs: 1000, Reason: "test"}); err != nil {
		t.Fatal(err)
	}
	if _, err = env.pool.Exec(t.Context(), "UPDATE capture_sessions SET status='finalizing',transcript_end_offset_ms=1000 WHERE id=$1", capture.ID); err != nil {
		t.Fatal(err)
	}
	if err = q.RequestVoiceCaptureMaterialization(t.Context(), capture.ID); err != nil {
		t.Fatal(err)
	}
	// An Actor holds one active Voice Session, so close it before seeding the next Capture.
	if _, err = q.CloseVoiceSession(t.Context(), voice.ID); err != nil {
		t.Fatal(err)
	}
	return capture.ID, roomID
}

func newVoiceMaterializeTestService(t *testing.T, env *testEnv, root string, materializer interface {
	Materialize(context.Context, voicemedia.MaterializeRequest) (voicemedia.MaterializedAudio, error)
}) *voicemedia.Service {
	t.Helper()
	objects, err := artifactstore.NewLocalStore(root, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	return voicemedia.NewWithDocuments(env.pool, nil, materializer, document.NewWithObjectStore(env.pool, objects))
}

func readVoiceMaterializeState(t *testing.T, env *testEnv, captureID string) voiceMaterializeState {
	t.Helper()
	var state voiceMaterializeState
	if err := env.pool.QueryRow(t.Context(), `SELECT materialize_attempts,status FROM capture_sessions WHERE id=$1`, captureID).Scan(&state.attempts, &state.captureStatus); err != nil {
		t.Fatal(err)
	}
	return state
}

func captureFailedEvents(t *testing.T, env *testEnv, roomID, captureID string) int {
	t.Helper()
	var count int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM room_events WHERE room_id=$1 AND resource_id=$2 AND event_type='capture.session.changed' AND payload->>'status'='failed'`, roomID, captureID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}
