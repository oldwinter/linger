package meetingworkspace

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// PreparedWebSummaryRegenerate holds read-only validated options, resolved
// template metadata, and current memo-fusion status ready to bind on Memory
// enqueue and confirm in PostgreSQL only after Memory returns pending.
type PreparedWebSummaryRegenerate struct {
	Template                Template
	TemplateID              string
	LengthMode              LengthMode
	ExplicitTemplateID      string
	ExplicitLengthMode      string
	CalendarSeriesID        string
	CaptureSeriesVersion    int64
	HasCaptureSeriesVersion bool
	MemoFused               bool
}

// PrepareWebSummaryRegenerateOptions validates capture authorization, finalized
// non-hidden state, and Web template/length/series options read-only without
// mutating PostgreSQL. Unknown explicit template_id returns ErrInvalidInput;
// stale stored defaults fall back to built-in "auto".
func (s *Service) PrepareWebSummaryRegenerateOptions(
	ctx context.Context, tenantID, ownerActorID, captureID, templateID, lengthMode, calendarSeriesID string,
) (PreparedWebSummaryRegenerate, error) {
	capture, err := s.authorizeRegenerateCapture(ctx, tenantID, ownerActorID, captureID)
	if err != nil {
		return PreparedWebSummaryRegenerate{}, err
	}
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return PreparedWebSummaryRegenerate{}, err
	}

	explicitTemplateID := strings.TrimSpace(templateID)
	if utf8.RuneCountInString(explicitTemplateID) > 128 {
		return PreparedWebSummaryRegenerate{}, fmt.Errorf("%w: template_id exceeds max length", ErrInvalidInput)
	}
	explicitLengthMode := strings.TrimSpace(lengthMode)
	resolvedTemplateID := explicitTemplateID
	resolvedLengthMode := explicitLengthMode
	explicitSeriesID := strings.TrimSpace(calendarSeriesID)
	if utf8.RuneCountInString(explicitSeriesID) > MaxCalendarSeriesIDRunes {
		return PreparedWebSummaryRegenerate{}, fmt.Errorf("%w: calendar_series_id exceeds max length", ErrInvalidInput)
	}
	effectiveSeriesID := explicitSeriesID
	if effectiveSeriesID == "" && capture.CalendarSeriesID.Valid {
		effectiveSeriesID = strings.TrimSpace(capture.CalendarSeriesID.String)
	}

	if effectiveSeriesID != "" && (resolvedTemplateID == "" || resolvedLengthMode == "") {
		seriesRow, sErr := s.queries.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CalendarSeriesID: effectiveSeriesID,
		})
		if sErr == nil {
			if resolvedTemplateID == "" {
				resolvedTemplateID = seriesRow.TemplateID
			}
			if resolvedLengthMode == "" {
				resolvedLengthMode = seriesRow.LengthMode
			}
		} else if !errors.Is(sErr, pgx.ErrNoRows) {
			return PreparedWebSummaryRegenerate{}, fmt.Errorf("read series default: %w", sErr)
		}
	}
	if resolvedTemplateID == "" {
		resolvedTemplateID = prefs.DefaultTemplateID
	}
	if resolvedTemplateID == "" {
		resolvedTemplateID = "auto"
	}

	tpl, err := s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, resolvedTemplateID, prefs.FavoriteTemplateIDs)
	if err != nil {
		if explicitTemplateID != "" {
			return PreparedWebSummaryRegenerate{}, fmt.Errorf("%w: unknown template_id %q", ErrInvalidInput, explicitTemplateID)
		}
		tpl, _ = LookupBuiltinTemplate("auto")
	}

	if resolvedLengthMode == "" {
		resolvedLengthMode = string(prefs.DefaultLengthMode)
	}
	if !ValidLengthMode(resolvedLengthMode) {
		return PreparedWebSummaryRegenerate{}, fmt.Errorf("%w: invalid length_mode %q", ErrInvalidInput, resolvedLengthMode)
	}

	memoFused, err := s.readMemoFused(ctx, tenantID, ownerActorID, captureID)
	if err != nil {
		return PreparedWebSummaryRegenerate{}, err
	}

	canonicalExplicitTemplate := ""
	if explicitTemplateID != "" {
		canonicalExplicitTemplate = tpl.ID
	}
	return PreparedWebSummaryRegenerate{
		Template:                tpl,
		TemplateID:              tpl.ID,
		LengthMode:              LengthMode(resolvedLengthMode),
		ExplicitTemplateID:      canonicalExplicitTemplate,
		ExplicitLengthMode:      explicitLengthMode,
		CalendarSeriesID:        explicitSeriesID,
		CaptureSeriesVersion:    capture.CalendarSeriesVersion,
		HasCaptureSeriesVersion: true,
		MemoFused:               memoFused,
	}, nil
}

// PrepareAgentSummaryRegenerate validates capture authorization, finalized
// non-hidden state, and memo-fusion taint read-only for an Agent regeneration
// call without reading or overriding owner summary options.
func (s *Service) PrepareAgentSummaryRegenerate(
	ctx context.Context, tenantID, ownerActorID, captureID string,
) (bool, error) {
	if _, err := s.authorizeRegenerateCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return false, err
	}
	return s.readMemoFused(ctx, tenantID, ownerActorID, captureID)
}

func (s *Service) authorizeRegenerateCapture(ctx context.Context, tenantID, ownerActorID, captureID string) (store.AuthorizeMeetingWorkspaceCaptureRow, error) {
	capture, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID)
	if err != nil {
		return store.AuthorizeMeetingWorkspaceCaptureRow{}, err
	}
	if capture.IsHidden || capture.HiddenAt.Valid {
		return store.AuthorizeMeetingWorkspaceCaptureRow{}, ErrNotFound
	}
	if capture.Status != "finalized" {
		return store.AuthorizeMeetingWorkspaceCaptureRow{}, ErrMeetingNotEligible
	}
	return capture, nil
}

func optionalTimestamp(ts *time.Time) pgtype.Timestamptz {
	if ts == nil || ts.IsZero() {
		return pgtype.Timestamptz{}
	}
	return pgtype.Timestamptz{Time: ts.UTC(), Valid: true}
}

func (s *Service) readMemoFused(ctx context.Context, tenantID, ownerActorID, captureID string) (bool, error) {
	memoRow, err := s.queries.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read meeting memo: %w", err)
	}
	return strings.TrimSpace(memoRow.MemoMarkdown) != "", nil
}

// ConfirmWebSummaryConfig commits Web summary options after Memory returns
// pending. Out-of-order confirms converge to the highest accepted_at timestamp,
// and custom templates lock meeting_summary_templates FOR SHARE before
// LockMeetingSummaryConfig to stay deadlock-free and atomic with DeleteTemplate.
func (s *Service) ConfirmWebSummaryConfig(
	ctx context.Context, tenantID, ownerActorID, captureID string,
	prepared PreparedWebSummaryRegenerate, acceptedAt *time.Time,
) (store.MeetingSummaryConfig, error) {
	explicitTpl := strings.TrimSpace(prepared.ExplicitTemplateID)
	isBuiltin := explicitTpl == "" || IsBuiltinTemplate(explicitTpl)
	preparedSeriesID := strings.TrimSpace(prepared.CalendarSeriesID)

	var saved store.MeetingSummaryConfig
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		// Canonical acyclic lock order matching DeleteTemplate, SetMeetingSeries,
		// and ConfirmAgentSummaryConfig:
		// meeting_summary_templates (FOR SHARE) -> capture_sessions (FOR NO KEY UPDATE) ->
		// LockMeetingSummaryConfig -> meeting_summary_configs.
		if !isBuiltin {
			if err := q.LockMeetingSummaryTemplateForShare(ctx, store.LockMeetingSummaryTemplateForShareParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				TemplateID:   explicitTpl,
			}); err != nil {
				return fmt.Errorf("lock summary template for share: %w", err)
			}
		}
		capState, capErr := q.LockCaptureSeriesStateForUpdate(ctx, store.LockCaptureSeriesStateForUpdateParams{
			CaptureSessionID: captureID,
			TenantID:         tenantID,
		})
		if errors.Is(capErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if capErr != nil {
			return fmt.Errorf("lock capture series state: %w", capErr)
		}
		if s.confirmLockHook != nil {
			s.confirmLockHook("web_after_capture_lock")
		}
		if err := q.LockMeetingSummaryConfig(ctx, store.LockMeetingSummaryConfigParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
		}); err != nil {
			return fmt.Errorf("lock meeting summary config: %w", err)
		}

		seriesStale := false
		if prepared.HasCaptureSeriesVersion && capState.CalendarSeriesVersion != prepared.CaptureSeriesVersion {
			seriesStale = true
		}
		if preparedSeriesID != "" && acceptedAt != nil && !acceptedAt.IsZero() && capState.CalendarSeriesUpdatedAt.Valid && !acceptedAt.UTC().After(capState.CalendarSeriesUpdatedAt.Time.UTC()) {
			seriesStale = true
		}
		confirmSeriesID := optionalText(preparedSeriesID)
		if seriesStale {
			// Preserve the capture's newer series assignment (including NULL if
			// cleared) even on first confirm when no summary config row existed yet
			// or when the request omitted calendar_series_id.
			confirmSeriesID = capState.CalendarSeriesID
		}

		row, err := q.ConfirmWebMeetingSummaryConfig(ctx, store.ConfirmWebMeetingSummaryConfigParams{
			TemplateID:           optionalText(explicitTpl),
			TemplateIsBuiltin:    isBuiltin,
			TenantID:             tenantID,
			OwnerActorID:         ownerActorID,
			AcceptedAt:           optionalTimestamp(acceptedAt),
			CaptureSessionID:     captureID,
			LengthMode:           optionalText(prepared.ExplicitLengthMode),
			CalendarSeriesID:     confirmSeriesID,
			LastSummaryMemoFused: prepared.MemoFused,
		})
		if err != nil {
			return fmt.Errorf("confirm web meeting summary config: %w", err)
		}
		if !seriesStale && preparedSeriesID != "" && row.CalendarSeriesID.Valid && strings.TrimSpace(row.CalendarSeriesID.String) == preparedSeriesID {
			if err := q.SyncCaptureCalendarSeriesFromConfirm(ctx, store.SyncCaptureCalendarSeriesFromConfirmParams{
				CalendarSeriesID:      optionalText(preparedSeriesID),
				AcceptedAt:            optionalTimestamp(acceptedAt),
				CaptureSessionID:      captureID,
				TenantID:              tenantID,
				OwnerActorID:          ownerActorID,
				CheckSeriesVersion:    prepared.HasCaptureSeriesVersion,
				ExpectedSeriesVersion: prepared.CaptureSeriesVersion,
			}); err != nil {
				return fmt.Errorf("sync capture calendar_series_id: %w", err)
			}
		}
		saved = row
		return nil
	})
	return saved, err
}

// ConfirmAgentSummaryConfig records an accepted Agent summary regeneration by
// advancing manual_requested_at and preserving memo-fusion taint without ever
// modifying owner template_id, length_mode, calendar_series_id, or updated_at.
func (s *Service) ConfirmAgentSummaryConfig(
	ctx context.Context, tenantID, ownerActorID, captureID string,
	memoFused bool, acceptedAt *time.Time,
) (store.MeetingSummaryConfig, error) {
	var saved store.MeetingSummaryConfig
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		// Strict canonical lock order matching SetMeetingSeries and
		// ConfirmWebSummaryConfig: capture_sessions (FOR NO KEY UPDATE) ->
		// LockMeetingSummaryConfig -> meeting_summary_configs. Acquiring the
		// capture_sessions row lock before the advisory lock eliminates the
		// AB/BA FK deadlock cycle on first confirm when no config row exists yet.
		if _, capErr := q.LockCaptureSeriesStateForUpdate(ctx, store.LockCaptureSeriesStateForUpdateParams{
			CaptureSessionID: captureID,
			TenantID:         tenantID,
		}); errors.Is(capErr, pgx.ErrNoRows) {
			return ErrNotFound
		} else if capErr != nil {
			return fmt.Errorf("lock capture series state: %w", capErr)
		}
		if s.confirmLockHook != nil {
			s.confirmLockHook("agent_after_capture_lock")
		}
		if err := q.LockMeetingSummaryConfig(ctx, store.LockMeetingSummaryConfigParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
		}); err != nil {
			return fmt.Errorf("lock meeting summary config: %w", err)
		}
		row, err := q.ConfirmAgentMeetingSummaryConfig(ctx, store.ConfirmAgentMeetingSummaryConfigParams{
			TenantID:             tenantID,
			OwnerActorID:         ownerActorID,
			CaptureSessionID:     captureID,
			AcceptedAt:           optionalTimestamp(acceptedAt),
			LastSummaryMemoFused: memoFused,
		})
		if err != nil {
			return fmt.Errorf("confirm agent meeting summary config: %w", err)
		}
		saved = row
		return nil
	})
	return saved, err
}
