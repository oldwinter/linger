package voice

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicequicknotes"
)

const (
	captureQuickNotesKind = "voice.capture_quick_notes"
	// captureQuickNotesMaxAttempts allows three retries after the initial
	// attempt; past them the notes are given up and the Message keeps the
	// recording and transcript.
	captureQuickNotesMaxAttempts = 4
)

var captureQuickNotesRetryDelays = []time.Duration{
	time.Second,
	10 * time.Second,
	20 * time.Second,
}

// Recovery can outlast the notes. Commit the one early card and its job
// together, independently of the archive worker and final file delivery.
func (s *Service) startRecoveryQuickNotes(ctx context.Context, row store.GetPendingLiveKitCaptureCompletionRow) error {
	if s.quickNotes == nil || !row.AccountID.Valid {
		return nil
	}
	if !s.shouldAutoSummarize(ctx, row.TenantID, row.CreatedByActorID) {
		return nil
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		peer, err := q.GetVoiceNotifyDirectPeerForAccountRoom(ctx, store.GetVoiceNotifyDirectPeerForAccountRoomParams{
			RoomID: row.RoomID, AccountID: row.AccountID.String,
		})
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && !peer.Active) {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err = q.StartRecoveringCaptureQuickNotes(ctx, row.ID); errors.Is(err, pgx.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		content, err := messagecreation.Normalize([]messagecreation.Segment{captureNotesSegment(row.ID)})
		if err != nil {
			return err
		}
		if _, err = messagecreation.Create(ctx, q, messagecreation.Draft{
			TenantID: row.TenantID, RoomID: row.RoomID, Content: content,
			Author: store.Actor{
				ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind, DisplayName: peer.DisplayName,
				AccountID: peer.AccountID, Handle: peer.Handle, CreatedAt: peer.CreatedAt,
			},
		}); err != nil {
			return err
		}
		return jobs.InsertTx(ctx, tx, CaptureQuickNotesArgs{CaptureSessionID: row.ID}, nil)
	})
}

func captureNotesSegment(id string) messagecreation.Segment {
	return messagecreation.Segment{Type: "meeting_notes", Content: "Meeting summary", CaptureID: id}
}

// CaptureQuickNotesArgs names a recording whose completion Message promised
// quick notes.
type CaptureQuickNotesArgs struct {
	CaptureSessionID string `json:"capture_session_id"`
}

// Kind names the River job.
func (CaptureQuickNotesArgs) Kind() string { return captureQuickNotesKind }

// InsertOpts keeps one unfinished job per recording.
func (CaptureQuickNotesArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue: jobs.QueueDefault, MaxAttempts: captureQuickNotesMaxAttempts,
		UniqueOpts: river.UniqueOpts{ByArgs: true, ByState: []rivertype.JobState{
			rivertype.JobStateAvailable, rivertype.JobStatePending, rivertype.JobStateRetryable,
			rivertype.JobStateRunning, rivertype.JobStateScheduled,
		}},
	}
}

// AddCaptureQuickNotesWorker registers the job that writes quick notes. The job
// is queued only when a model writes them.
func (s *Service) AddCaptureQuickNotesWorker(workers *river.Workers) {
	river.AddWorker(workers, &captureQuickNotesWorker{service: s})
}

type captureQuickNotesWorker struct {
	river.WorkerDefaults[CaptureQuickNotesArgs]
	service *Service
}

func (w *captureQuickNotesWorker) Timeout(*river.Job[CaptureQuickNotesArgs]) time.Duration {
	return roomagent.ModelCallWait + 30*time.Second
}

func (w *captureQuickNotesWorker) NextRetry(job *river.Job[CaptureQuickNotesArgs]) time.Time {
	return time.Now().Add(captureQuickNotesRetryDelay(job.Attempt))
}

func captureQuickNotesRetryDelay(attempt int) time.Duration {
	index := max(attempt-1, 0)
	if index >= len(captureQuickNotesRetryDelays) {
		return captureQuickNotesRetryDelays[len(captureQuickNotesRetryDelays)-1]
	}
	return captureQuickNotesRetryDelays[index]
}

func (w *captureQuickNotesWorker) Work(ctx context.Context, job *river.Job[CaptureQuickNotesArgs]) error {
	return w.service.writeCaptureQuickNotes(ctx, job.Args.CaptureSessionID, job.Attempt >= captureQuickNotesMaxAttempts)
}

// writeCaptureQuickNotes writes a pending recording's quick notes onto its
// Capture and tells the Room. Failures retry with stepped backoff; the last
// attempt gives the notes up so the Message stops waiting for them.
func (s *Service) writeCaptureQuickNotes(ctx context.Context, captureID string, lastAttempt bool) error {
	pending, err := s.queries.GetPendingCaptureQuickNotes(ctx, captureID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	started := time.Now()
	session := pending.CaptureSession
	effectiveOutputLanguage := ResolveEffectiveSummaryOutputLanguage(pending.OutputLanguage)
	if pending.SummaryOutputLanguage.Valid {
		effectiveOutputLanguage = ResolveEffectiveSummaryOutputLanguage(pending.SummaryOutputLanguage.String)
	}
	customVocabulary := decodeJSONStringArray(pending.CustomVocabulary)
	notes, memoFused, err := s.composeCaptureQuickNotes(ctx, session, effectiveOutputLanguage, customVocabulary)
	if err != nil {
		if !lastAttempt {
			return err
		}
		s.logger.Error("give up recording quick notes", "capture_session_id", captureID, "duration_ms", time.Since(started).Milliseconds(), "error", err)
		return s.settleCaptureQuickNotes(ctx, session, "failed", nil, "", false)
	}
	encoded, err := json.Marshal(notes)
	if err != nil {
		return err
	}
	s.logger.Info("recording quick notes written", "capture_session_id", captureID, "duration_ms", time.Since(started).Milliseconds(), "sections", len(notes.Sections), "memo_fused", memoFused)
	if err := s.settleCaptureQuickNotes(ctx, session, "ready", encoded, notes.Title, memoFused); err != nil {
		return err
	}
	if s.meetingWorkspace != nil && memoFused {
		if fErr := s.meetingWorkspace.RecordQuickNotesMemoFusion(ctx, session.TenantID, session.CreatedByActorID, session.ID, true); fErr != nil {
			s.logger.Warn("record quick notes memo fusion flag", "capture_session_id", captureID, "error", fErr)
		}
	}
	return nil
}

func (s *Service) composeCaptureQuickNotes(ctx context.Context, session store.CaptureSession, outputLanguage string, customVocabulary []string) (voicequicknotes.Notes, bool, error) {
	if s.quickNotes == nil {
		return voicequicknotes.Notes{}, false, errors.New("no model writes recording quick notes")
	}
	transcript, err := s.quickNotesTranscript(ctx, session)
	if err != nil {
		return voicequicknotes.Notes{}, false, err
	}
	owner := roomagent.ModelCallOwner{TenantID: session.TenantID, OwnerActorID: session.CreatedByActorID}
	if fused, ok := s.quickNotes.(voicequicknotes.FusedWriter); ok {
		if s.meetingWorkspace != nil {
			wsCtx, ctxErr := s.meetingWorkspace.ResolveQuickNotesContext(ctx, session.TenantID, session.CreatedByActorID, session.ID)
			if ctxErr == nil {
				effectiveTranscript := transcript
				if strings.TrimSpace(wsCtx.EffectiveTranscript) != "" {
					effectiveTranscript = wsCtx.EffectiveTranscript
				}
				memoFused := strings.TrimSpace(wsCtx.MemoMarkdown) != ""
				notes, writeErr := fused.WriteFused(ctx, owner, session.ID, voicequicknotes.WriteOptions{
					Transcript:             effectiveTranscript,
					OutputLanguage:         outputLanguage,
					MemoMarkdown:           wsCtx.MemoMarkdown,
					Template:               wsCtx.Template,
					AutoFormatInstructions: wsCtx.AutoFormatInstructions,
					AutoFormatVariables:    wsCtx.AutoFormatVariables,
					LengthMode:             wsCtx.LengthMode,
					MeetingTitle:           wsCtx.MeetingTitle,
					MeetingDate:            session.CreatedAt.Time.UTC().Format(time.DateOnly),
					DurationLabel:          wsCtx.DurationLabel,
					Attendees:              wsCtx.Attendees,
					CustomVocabulary:       customVocabulary,
				})
				return notes, memoFused, writeErr
			}
		}
		if len(customVocabulary) > 0 {
			notes, writeErr := fused.WriteFused(ctx, owner, session.ID, voicequicknotes.WriteOptions{
				Transcript:       transcript,
				OutputLanguage:   outputLanguage,
				CustomVocabulary: customVocabulary,
			})
			return notes, false, writeErr
		}
	}
	notes, err := s.quickNotes.Write(ctx, owner, session.ID, transcript, outputLanguage)
	return notes, false, err
}

func (s *Service) shouldAutoSummarize(ctx context.Context, tenantID, ownerActorID string) bool {
	if s.meetingWorkspace == nil {
		return true
	}
	enabled, err := s.meetingWorkspace.ShouldAutoSummarize(ctx, tenantID, ownerActorID)
	if err != nil {
		return true
	}
	return enabled
}

// TriggerManualQuickNotes queues quick-notes generation for a finalized,
// authorized, non-hidden capture even when auto_summarize_meetings is disabled.
func (s *Service) TriggerManualQuickNotes(ctx context.Context, tenantID, ownerActorID, captureID string) error {
	if s.quickNotes == nil {
		return nil
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if _, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
			ID:           captureID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		return jobs.InsertTx(ctx, tx, CaptureQuickNotesArgs{CaptureSessionID: captureID}, nil)
	})
}

func (s *Service) quickNotesTranscript(ctx context.Context, session store.CaptureSession) (string, error) {
	if session.TranscriptRecoveryStatus.Valid {
		speech, err := s.queries.ListCaptureQuickNotesSpeech(ctx, session.ID)
		if err != nil {
			return "", err
		}
		if len(speech) > 0 {
			return renderCaptureTranscriptFrom(speech, session.TranscriptStartOffsetMs.Int64, nil, session.UpdatedAt.Time, liveTranscriptNotice), nil
		}
	}
	// Without live speech, only a recovered transcript can supply notes.
	return s.renderCaptureTranscript(ctx, session, session.UpdatedAt.Time)
}

func (s *Service) settleCaptureQuickNotes(ctx context.Context, session store.CaptureSession, state string, notes []byte, title string, memoFused bool) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		queries := s.queries.WithTx(tx)
		status, err := queries.SettleCaptureQuickNotesWithMemoFlag(ctx, store.SettleCaptureQuickNotesWithMemoFlagParams{
			ID:        session.ID,
			State:     textValue(state),
			Notes:     notes,
			MemoFused: memoFused,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if label := strings.TrimSpace(title); state == "ready" && label != "" {
			if err := queries.LabelCaptureMeetingNotesMessage(ctx, store.LabelCaptureMeetingNotesMessageParams{
				CaptureID: session.ID,
				Label:     "Meeting summary: " + label,
				TenantID:  session.TenantID,
				RoomID:    session.RoomID,
			}); err != nil {
				return err
			}
		}
		if err := roomevent.AppendCaptureSessionChanged(ctx, queries, session.TenantID, session.RoomID, session.CreatedByActorID, session.ID, status); err != nil {
			return err
		}
		if state == "ready" {
			args, err := json.Marshal(jobs.MobileMilestonePushArgs{
				Milestone:    jobs.MobileMilestoneMeetingSummary,
				EventID:      idgen.New("meeting_summary"),
				TenantID:     session.TenantID,
				RoomID:       session.RoomID,
				CaptureID:    session.ID,
				OwnerActorID: session.CreatedByActorID,
				Title:        strings.TrimSpace(title),
			})
			if err != nil {
				return err
			}
			if err := queries.EnqueueMobileMilestonePush(ctx, store.EnqueueMobileMilestonePushParams{
				TenantID: session.TenantID,
				Args:     args,
			}); err != nil {
				return err
			}
		}
		return nil
	})
}
