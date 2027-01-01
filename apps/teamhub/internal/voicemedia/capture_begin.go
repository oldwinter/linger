package voicemedia

import (
	"context"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// BeginCapture creates a LiveKit CaptureSession and its initial media epoch,
// atomically records a starting capture.session.changed Room event so rejoin
// epoch floors bind strictly to capture start sequence, and starts recording.
func (s *Service) BeginCapture(ctx context.Context, input BeginCaptureRequest) (Capture, error) {
	if input.StartOffsetMS < 0 {
		return Capture{}, ErrCaptureConflict
	}
	captureID := ids.New("capture_session")
	epochID := stableID("voice_media_epoch", captureID, "0")
	prefix := captureStagingPrefix(captureID) + "epoch-0"
	voice, err := s.queries.GetVoiceSessionForAccount(ctx, store.GetVoiceSessionForAccountParams{
		AccountID: input.AccountID, ID: input.VoiceSessionID,
	})
	if err != nil {
		return Capture{}, err
	}
	if voice.Purpose != PurposeHardwareControl {
		return Capture{}, ErrCaptureConflict
	}
	startOffsetMS := captureStartOffset(voice.CreatedAt.Time, time.Now())
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Capture{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	voice, err = queries.LockVoiceSession(ctx, input.VoiceSessionID)
	if err != nil {
		return Capture{}, err
	}
	// A VoiceSession records one Capture at a time, so a repeated start conflicts.
	captureRecord, err := queries.CreateLiveKitCaptureSession(ctx, store.CreateLiveKitCaptureSessionParams{
		ID: captureID, AccountID: input.AccountID, VoiceSessionID: input.VoiceSessionID, RoomID: input.RoomID,
		StartOffsetMs: startOffsetMS,
	})
	if pgutil.IsUniqueViolation(err, "capture_sessions_active_voice_idx") {
		return Capture{}, ErrCaptureConflict
	}
	if err != nil {
		return Capture{}, err
	}
	epoch, err := queries.CreateVoiceMediaEpoch(ctx, store.CreateVoiceMediaEpochParams{
		ID: epochID, VoiceSessionID: input.VoiceSessionID, CaptureSessionID: captureID,
		EpochIndex: 0, StagingPrefix: prefix,
	})
	if err != nil {
		return Capture{}, err
	}
	if err = roomevent.AppendCaptureSessionChanged(
		ctx, queries, captureRecord.TenantID, captureRecord.RoomID,
		captureRecord.CreatedByActorID, captureRecord.ID, "starting",
	); err != nil {
		return Capture{}, err
	}
	// Reconciliation confirms the recording and watches it until it stops.
	if err = enqueue(ctx, tx, CaptureReconcileArgs{CaptureSessionID: captureID}); err != nil {
		return Capture{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Capture{}, err
	}
	return s.startCapture(ctx, input.AccountID, captureRecord, voice, epoch)
}
