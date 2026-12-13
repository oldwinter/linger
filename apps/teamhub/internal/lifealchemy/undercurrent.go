package lifealchemy

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func resolveUndercurrentActionTarget(rawAction string) (string, error) {
	switch strings.TrimSpace(rawAction) {
	case UndercurrentActionTry:
		return StatusTrying, nil
	case UndercurrentActionDismiss:
		return StatusDismissed, nil
	case UndercurrentActionMute:
		return StatusMuted, nil
	case UndercurrentActionUnmute:
		return UndercurrentActionUnmute, nil
	default:
		return "", fmt.Errorf("%w: action must be try, dismiss, mute, or unmute", ErrInvalidInput)
	}
}

func selectUndercurrentSummary(rows []store.LifeUndercurrentExperiment, liveEvidenceDays int) UndercurrentSummary {
	effectiveDays := liveEvidenceDays
	for _, r := range rows {
		if int(r.EvidenceDays) > effectiveDays {
			effectiveDays = int(r.EvidenceDays)
		}
	}

	// Priority when 14+ days settled: trying -> surfaced -> muted -> dismissed.
	if effectiveDays >= UndercurrentRequiredDays {
		for _, want := range []string{StatusTrying, StatusSurfaced} {
			for _, r := range rows {
				if r.Status == want && int(r.EvidenceDays) >= int(r.RequiredDays) {
					exp := undercurrentFromRow(r)
					return UndercurrentSummary{
						Status:       exp.Status,
						EvidenceDays: max(effectiveDays, exp.EvidenceDays),
						RequiredDays: exp.RequiredDays,
						Experiment:   &exp,
					}
				}
			}
		}
	}

	// Muted rows stay quiet (Experiment stays nil) while exposing their ID so
	// any device or fresh session can unmute without relying on browser storage.
	for _, r := range rows {
		if r.Status == StatusMuted {
			return UndercurrentSummary{
				Status:            StatusMuted,
				EvidenceDays:      effectiveDays,
				RequiredDays:      max(UndercurrentRequiredDays, int(r.RequiredDays)),
				MutedExperimentID: r.ID,
			}
		}
	}

	if effectiveDays < UndercurrentRequiredDays {
		return UndercurrentSummary{
			Status:       StatusCollecting,
			EvidenceDays: effectiveDays,
			RequiredDays: UndercurrentRequiredDays,
		}
	}

	for _, r := range rows {
		if r.Status == StatusDismissed {
			return UndercurrentSummary{
				Status:       StatusDismissed,
				EvidenceDays: effectiveDays,
				RequiredDays: UndercurrentRequiredDays,
			}
		}
	}

	return UndercurrentSummary{
		Status:       StatusCollecting,
		EvidenceDays: effectiveDays,
		RequiredDays: UndercurrentRequiredDays,
	}
}

func undercurrentFromRow(row store.LifeUndercurrentExperiment) UndercurrentExperiment {
	var sig UndercurrentSignal
	if len(row.SignalJson) > 0 {
		_ = json.Unmarshal(row.SignalJson, &sig)
	}
	if sig.RequiredDays < UndercurrentRequiredDays {
		sig.RequiredDays = int(row.RequiredDays)
	}
	if sig.EvidenceDays < int(row.EvidenceDays) {
		sig.EvidenceDays = int(row.EvidenceDays)
	}
	var startedAt, endsAt *time.Time
	if row.StartedAt.Valid {
		t := row.StartedAt.Time.UTC()
		startedAt = &t
	}
	if row.EndsAt.Valid {
		t := row.EndsAt.Time.UTC()
		endsAt = &t
	}
	feedbackNote := ""
	if strings.TrimSpace(row.FeedbackNote) != "" {
		feedbackNote, _ = ScrubPermanent(row.FeedbackNote, MaxFeedbackNoteRunes)
	}
	return UndercurrentExperiment{
		ID:              row.ID,
		TenantID:        row.TenantID,
		OwnerActorID:    row.OwnerActorID,
		PatternKey:      row.PatternKey,
		Title:           row.Title,
		Hypothesis:      row.Hypothesis,
		EvidenceSummary: row.EvidenceSummary,
		EvidenceDays:    int(row.EvidenceDays),
		RequiredDays:    int(row.RequiredDays),
		Status:          row.Status,
		Signal:          sig,
		StartedAt:       startedAt,
		EndsAt:          endsAt,
		FeedbackNote:    feedbackNote,
		UpdatedAt:       row.UpdatedAt.Time.UTC(),
	}
}
