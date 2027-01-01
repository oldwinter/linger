package integration_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

// A recorder that never saved audio must not cost the meeting its transcript:
// a stopped Capture whose live transcript covers it finalizes without audio and
// completes like any other recording. Without speech, or with a transcript that
// lost input, it still fails.
func TestLiveKitCaptureWithoutAudioFinalizesFromLiveTranscript(t *testing.T) {
	allowParallelIntegrationTest(t)
	for _, name := range []string{"complete-transcript", "resume-transcript", "completion-failed", "no-speech", "integrity-lost"} {
		t.Run(name, func(t *testing.T) {
			queue := starting(app.JobQueue)
			// Inspect restart decisions before River can consume the jobs.
			if name != "complete-transcript" {
				queue = skipping(app.JobQueue)
			}
			env, alice, _ := newVoiceServiceEnv(t, nil, queue)
			q := store.New(env.pool)
			ctx := t.Context()
			direct := requestDirectRoom(alice, env.server.URL, "actor_acme_official")
			if direct.err != nil || (direct.status != http.StatusCreated && direct.status != http.StatusOK) {
				t.Fatalf("direct Room status=%d err=%v", direct.status, direct.err)
			}
			voice, err := q.CreateVoiceSession(ctx, store.CreateVoiceSessionParams{Client: "web", ID: "voice_without_audio", AccountID: "account_alice", AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: direct.roomID, ProviderRoomName: "without-audio", ParticipantIdentity: "without-audio", Purpose: "hardware_control"})
			if err != nil {
				t.Fatal(err)
			}
			const startMS, inputEndMS int64 = 1_000, 9_000
			capture, err := q.CreateLiveKitCaptureSession(ctx, store.CreateLiveKitCaptureSessionParams{ID: "capture_without_audio", AccountID: "account_alice", RoomID: direct.roomID, VoiceSessionID: voice.ID, StartOffsetMs: startMS})
			if err != nil {
				t.Fatal(err)
			}
			if name != "no-speech" {
				if _, err = createCaptureSpeech(ctx, q, captureSpeech{ID: "without_audio_speech", SessionID: capture.ID, AccountID: "account_alice", RoomID: direct.roomID, StartOffsetMs: 1_500, EndOffsetMs: 3_000, Text: "kept-live-speech", NormalizedText: "kept-live-speech", Kind: "speech"}); err != nil {
					t.Fatal(err)
				}
			}
			if _, err = q.TransitionLiveKitCaptureStatus(ctx, store.TransitionLiveKitCaptureStatusParams{ID: capture.ID, Status: "finalizing"}); err != nil {
				t.Fatal(err)
			}
			if _, err = q.RequestVoiceCaptureStop(ctx, capture.ID); err != nil {
				t.Fatal(err)
			}
			// Stop came ten seconds into the Capture; the input track ended a
			// second before it, after which the Runtime confirmed its coverage.
			if _, err = env.pool.Exec(ctx, "UPDATE capture_sessions SET stop_requested_at=created_at+interval '10 seconds',transcript_integrity_lost=$2 WHERE id=$1", capture.ID, name == "integrity-lost"); err != nil {
				t.Fatal(err)
			}
			if _, err = env.pool.Exec(ctx, "UPDATE voice_sessions SET last_input_started_ms=500,last_input_ended_ms=$2 WHERE id=$1", voice.ID, inputEndMS); err != nil {
				t.Fatal(err)
			}
			if _, err = q.AdvanceCaptureTranscriptCoverage(ctx, store.AdvanceCaptureTranscriptCoverageParams{SessionID: capture.ID, AccountID: "account_alice", RoomID: direct.roomID, StreamID: "without-audio", Lane: "live", StartOffsetMs: startMS, EndOffsetMs: inputEndMS}); err != nil {
				t.Fatal(err)
			}
			epoch, err := q.CreateVoiceMediaEpoch(ctx, store.CreateVoiceMediaEpochParams{ID: "epoch_without_audio", VoiceSessionID: voice.ID, CaptureSessionID: capture.ID, StagingPrefix: "voice-staging/capture_without_audio/epoch-0"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = q.RequestSealVoiceMediaEpoch(ctx, epoch.ID); err != nil {
				t.Fatal(err)
			}
			if _, err = q.MarkVoiceMediaEpochFailed(ctx, store.MarkVoiceMediaEpochFailedParams{ID: epoch.ID, LastFailureCode: textForVoiceTest("egress_failed_without_media")}); err != nil {
				t.Fatal(err)
			}
			if _, err = env.pool.Exec(ctx, "UPDATE voice_media_epochs SET updated_at=clock_timestamp()-interval '5 seconds' WHERE id=$1", epoch.ID); err != nil {
				t.Fatal(err)
			}
			recorder := newVoiceRecorderRoom(t, env.pool)
			service := voicemedia.New(env.pool, recorder.provider(voicemedia.LiveKitConfig{}, env.pool), absentMediaInspector{})
			if _, err = service.RunJobStepForTest(ctx, voicemedia.CaptureReconcileArgs{CaptureSessionID: capture.ID}); err != nil {
				t.Fatalf("reconcile the recorder that saved no audio: %v", err)
			}
			if _, err = service.RunJobStepForTest(ctx, voicemedia.CaptureMaterializeArgs{CaptureSessionID: capture.ID}); err != nil {
				t.Fatalf("materialize without audio: %v", err)
			}
			current, err := q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{ID: capture.ID, AccountID: textForVoiceTest("account_alice")})
			if err != nil {
				t.Fatal(err)
			}
			if name == "no-speech" || name == "integrity-lost" {
				if current.Status != "failed" {
					t.Fatalf("Capture without audio or a whole transcript status=%s", current.Status)
				}
				assertNoTranscriptCompletionOnRestart(t, env, capture.ID)
				return
			}
			if current.Status != "finalized" || current.DocumentVersionID.Valid || current.TranscriptEndOffsetMs.Int64 != inputEndMS {
				t.Fatalf("Capture status=%s audio=%v transcript end=%v", current.Status, current.DocumentVersionID.Valid, current.TranscriptEndOffsetMs)
			}
			switch name {
			case "completion-failed":
				failed, err := q.RetryLiveKitCaptureCompletion(ctx, store.RetryLiveKitCaptureCompletionParams{
					ID: capture.ID, MaxAttempts: 1, FailureCode: "retry_exhausted",
				})
				if err != nil || !failed.VoiceCompletionFailedAt.Valid {
					t.Fatalf("expected terminal completion failure, got %+v, err=%v", failed, err)
				}
				removeTranscriptCompletionJob(t, env, capture.ID)
				assertNoTranscriptCompletionOnRestart(t, env, capture.ID)
				return
			case "resume-transcript":
				resumeTranscriptCompletion(t, env, capture.ID)
				// The manual completion step does not consume its River job.
				removeTranscriptCompletionJob(t, env, capture.ID)
				assertNoTranscriptCompletionOnRestart(t, env, capture.ID)
			}
			deadline := time.Now().Add(10 * time.Second)
			for !current.TranscriptDocumentVersionID.Valid {
				if time.Now().After(deadline) {
					t.Fatal("completion did not publish the transcript of a Capture without audio")
				}
				time.Sleep(20 * time.Millisecond)
				if current, err = q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{ID: capture.ID, AccountID: textForVoiceTest("account_alice")}); err != nil {
					t.Fatal(err)
				}
			}
			status, _, transcript := env.request(alice, http.MethodGet, "/v0/document-versions/"+current.TranscriptDocumentVersionID.String+"/content", nil, "")
			if status != http.StatusOK || !strings.Contains(string(transcript), "kept-live-speech") || !strings.Contains(string(transcript), "could not be saved") {
				t.Fatalf("transcript status=%d body=%q", status, transcript)
			}
			if countRows(t, env, "SELECT count(*) FROM messages WHERE room_id=$1 AND author_actor_id='actor_acme_official'", direct.roomID) != 1 {
				t.Fatal("completion must publish exactly one Room message")
			}
			// The Meeting Wiki ingests a finalized Capture through its transcript.
			if countRows(t, env, "SELECT count(*) FROM capture_sessions capture WHERE capture.id=$1 AND capture.status='finalized' AND capture.transcript_start_offset_ms IS NOT NULL AND capture.transcript_end_offset_ms IS NOT NULL AND capture.transcript_document_version_id IS NOT NULL", capture.ID) != 1 {
				t.Fatal("Capture without audio is not ready for the Meeting Wiki")
			}
		})
	}
}

const transcriptCompletionJobs = ` FROM river_job WHERE kind='voice_capture_completion' AND args->>'capture_session_id'=$1`

func removeTranscriptCompletionJob(t *testing.T, env *testEnv, captureID string) {
	t.Helper()
	if tag, err := env.pool.Exec(t.Context(), "DELETE"+transcriptCompletionJobs, captureID); err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("expected one completion for %s, got %v, err=%v", captureID, tag, err)
	}
}

func assertNoTranscriptCompletionOnRestart(t *testing.T, env *testEnv, captureID string) {
	t.Helper()
	if pendingLiveKitCapture(t, store.New(env.pool), captureID) {
		t.Fatalf("settled Capture %s is still pending completion", captureID)
	}
	if err := voicemedia.ResumeJobs(t.Context(), env.pool); err != nil {
		t.Fatal(err)
	}
	if got := countRows(t, env, "SELECT count(*)"+transcriptCompletionJobs, captureID); got != 0 {
		t.Fatalf("restored %d completions for settled Capture %s, want 0", got, captureID)
	}
}

func resumeTranscriptCompletion(t *testing.T, env *testEnv, captureID string) {
	t.Helper()
	ctx := t.Context()
	q := store.New(env.pool)
	if !pendingLiveKitCapture(t, q, captureID) {
		t.Fatal("transcript-only Capture is not pending completion")
	}
	// Finalization queues completion atomically. Simulate a lost job after
	// staging cleanup so no other work can bring this Capture back.
	if err := q.MarkVoiceStagingDeleted(ctx, captureID); err != nil {
		t.Fatal(err)
	}
	removeTranscriptCompletionJob(t, env, captureID)
	for range 2 {
		if err := voicemedia.ResumeJobs(ctx, env.pool); err != nil {
			t.Fatal(err)
		}
		if got := countRows(t, env, "SELECT count(*)"+transcriptCompletionJobs+" AND state='available'", captureID); got != 1 {
			t.Fatalf("restored %d available completions for %s, want 1", got, captureID)
		}
		if got := countRows(t, env, "SELECT count(*)"+transcriptCompletionJobs, captureID); got != 1 {
			t.Fatalf("restored %d total completions for %s, want 1", got, captureID)
		}
	}
	if next, err := env.application.CompleteCaptureForTest(ctx, captureID); err != nil || next != voicemedia.JobDone {
		t.Fatalf("resumed completion: next=%v err=%v", next, err)
	}
}
