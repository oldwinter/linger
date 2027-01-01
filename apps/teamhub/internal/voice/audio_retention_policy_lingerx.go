package voice

import (
	"context"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// AudioRetentionDontSave deletes raw meeting audio immediately after
	// recording and transcription/recovery complete, keeping transcript/notes.
	AudioRetentionDontSave = "dont_save"
	// AudioRetention1D deletes raw meeting audio 1 day after completion.
	AudioRetention1D = "1d"
	// AudioRetention3D deletes raw meeting audio 3 days after completion.
	AudioRetention3D = "3d"
	// AudioRetention7D deletes raw meeting audio 7 days after completion.
	AudioRetention7D = "7d"
	// AudioRetention30D deletes raw meeting audio 30 days after completion.
	AudioRetention30D = "30d"
	// AudioRetentionForever retains raw meeting audio indefinitely (default).
	AudioRetentionForever = "forever"
	// DefaultAudioRetentionPolicy guarantees zero silent deletion on upgrade.
	DefaultAudioRetentionPolicy = AudioRetentionForever
)

// ValidAudioRetentionPolicy reports whether policy is one of the 6 supported
// local audio retention tiers.
func ValidAudioRetentionPolicy(policy string) bool {
	switch policy {
	case AudioRetentionDontSave, AudioRetention1D, AudioRetention3D, AudioRetention7D, AudioRetention30D, AudioRetentionForever:
		return true
	default:
		return false
	}
}

// NormalizeAudioRetentionPolicy validates and normalizes an audio_retention_policy value.
func NormalizeAudioRetentionPolicy(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !ValidAudioRetentionPolicy(trimmed) {
		return "", ErrInvalidVoiceSettings
	}
	return trimmed, nil
}

// AudioRetentionWindow returns the post-completion duration before raw audio is
// eligible for deletion, and whether deletion is enabled (false for "forever").
func AudioRetentionWindow(policy string) (time.Duration, bool) {
	switch policy {
	case AudioRetentionDontSave:
		return 0, true
	case AudioRetention1D:
		return 24 * time.Hour, true
	case AudioRetention3D:
		return 3 * 24 * time.Hour, true
	case AudioRetention7D:
		return 7 * 24 * time.Hour, true
	case AudioRetention30D:
		return 30 * 24 * time.Hour, true
	default:
		return 0, false
	}
}

// UpdateVoiceSettings validates and saves the caller's voice settings in tenantID.
// When backed by PostgreSQL, the read-modify-upsert runs inside a transaction
// holding the per-(tenant, account) audio_retention_policy advisory lock so
// policy switches (such as changing to "forever") serialize cleanly with the
// background meeting audio retention sweeper.
func (s *Service) UpdateVoiceSettings(ctx context.Context, accountID, tenantID string, update SettingsUpdate) (Settings, error) {
	if s.pool == nil {
		return s.updateVoiceSettingsWithQueries(ctx, s.queries, accountID, tenantID, update)
	}
	var updated Settings
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, "voice_audio_retention_policy:"+tenantID+":"+accountID); err != nil {
			return err
		}
		res, err := s.updateVoiceSettingsWithQueries(ctx, q, accountID, tenantID, update)
		if err != nil {
			return err
		}
		updated = res
		return nil
	})
	if err != nil {
		return Settings{}, err
	}
	return updated, nil
}
