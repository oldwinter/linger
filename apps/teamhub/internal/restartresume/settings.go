package restartresume

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// GetSettings returns the Tenant's persisted restart-resume settings, or
// owner-approved defaults when no row has been saved yet.
func (s *Service) GetSettings(ctx context.Context, tenantID string) (Settings, error) {
	trimmed := strings.TrimSpace(tenantID)
	if s == nil || s.pool == nil || trimmed == "" {
		return Settings{}, ErrInvalid
	}
	return s.getSettingsWithQueries(ctx, store.New(s.pool), trimmed)
}

func (s *Service) getSettingsWithQueries(ctx context.Context, queries *store.Queries, tenantID string) (Settings, error) {
	row, err := queries.GetRestartResumeSettings(ctx, tenantID)
	if errors.Is(err, pgx.ErrNoRows) {
		now, err := s.databaseNow(ctx, queries)
		if err != nil {
			return Settings{}, err
		}
		return DefaultSettings(tenantID, now), nil
	}
	if err != nil {
		return Settings{}, err
	}
	return settingsFromRow(row), nil
}

// UpdateSettings validates and persists partial settings updates for tenantID.
func (s *Service) UpdateSettings(ctx context.Context, tenantID string, update SettingsUpdate) (Settings, error) {
	trimmed := strings.TrimSpace(tenantID)
	if s == nil || s.pool == nil || trimmed == "" {
		return Settings{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Settings{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	current, err := s.getSettingsWithQueries(ctx, queries, trimmed)
	if err != nil {
		return Settings{}, err
	}
	next := current
	if update.Enabled != nil {
		next.Enabled = *update.Enabled
	}
	if update.StalenessWindowMinutes != nil {
		next.StalenessWindowMinutes = *update.StalenessWindowMinutes
	}
	if update.MaxAutoAttempts != nil {
		next.MaxAutoAttempts = *update.MaxAutoAttempts
	}
	if update.MaxConcurrentResumes != nil {
		next.MaxConcurrentResumes = *update.MaxConcurrentResumes
	}
	if update.ResumeAfterManualQuit != nil {
		next.ResumeAfterManualQuit = *update.ResumeAfterManualQuit
	}
	if err := validateSettings(next); err != nil {
		return Settings{}, err
	}
	saved, err := queries.UpsertRestartResumeSettings(ctx, store.UpsertRestartResumeSettingsParams{
		TenantID:               trimmed,
		Enabled:                next.Enabled,
		StalenessWindowMinutes: next.StalenessWindowMinutes,
		MaxAutoAttempts:        next.MaxAutoAttempts,
		MaxConcurrentResumes:   next.MaxConcurrentResumes,
		ResumeAfterManualQuit:  next.ResumeAfterManualQuit,
	})
	if err != nil {
		return Settings{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Settings{}, err
	}
	return settingsFromRow(saved), nil
}

// RecordShutdownHint persists a structured Desktop shutdown cause marker before
// local host teardown so the next StartEpoch or FinishLocalRun classifies
// interrupted work accurately without prose parsing. computerID must be
// non-empty and actively owned by ownerActorID in tenantID.
func (s *Service) RecordShutdownHint(ctx context.Context, tenantID, ownerActorID, computerID, cause string) (ShutdownHint, error) {
	trimmedTenant := strings.TrimSpace(tenantID)
	trimmedOwner := strings.TrimSpace(ownerActorID)
	trimmedComputer := strings.TrimSpace(computerID)
	trimmedCause := strings.TrimSpace(cause)
	if s == nil || s.pool == nil ||
		trimmedTenant == "" ||
		trimmedOwner == "" ||
		!isValidIdentifierToken(computerID, 64) ||
		trimmedComputer == "" {
		return ShutdownHint{}, ErrInvalid
	}
	var ttl time.Duration
	switch trimmedCause {
	case ShutdownHintManualQuit:
		ttl = ManualQuitHintTTL
	case ShutdownHintCleanRestartUpdate, ShutdownHintForceSwitchUpdate:
		ttl = UpdateRestartHintTTL
	default:
		return ShutdownHint{}, ErrInvalid
	}
	// Order reports before assigning database timestamps. Otherwise an
	// older quit could commit after a newer upgrade was already observed
	// and retired, making the quit appear current again. Readers never
	// take this lock, including the shutdown transaction itself.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ShutdownHint{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "restart-resume-shutdown|"+trimmedComputer); err != nil {
		return ShutdownHint{}, err
	}
	now, err := queries.RestartResumeDatabaseNow(ctx)
	if err != nil {
		return ShutdownHint{}, err
	}
	if !now.Valid {
		return ShutdownHint{}, ErrInvalid
	}
	row, err := queries.InsertRestartResumeShutdownHint(ctx, store.InsertRestartResumeShutdownHintParams{
		ID:           ids.Prefixed("rshint-"),
		TenantID:     trimmedTenant,
		OwnerActorID: trimmedOwner,
		ComputerID:   trimmedComputer,
		Cause:        trimmedCause,
		ExpiresAt:    pgtype.Timestamptz{Time: now.Time.UTC().Add(ttl), Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ShutdownHint{}, ErrNotFound
	}
	if err != nil {
		return ShutdownHint{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ShutdownHint{}, err
	}
	return ShutdownHint{
		ID:         row.ID,
		TenantID:   row.TenantID,
		ComputerID: row.ComputerID,
		Cause:      row.Cause,
		ReportedAt: row.ReportedAt.Time.UTC(),
		ExpiresAt:  row.ExpiresAt.Time.UTC(),
	}, nil
}

func isValidIdentifierToken(raw string, maxLen int) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(raw) > maxLen || !utf8.ValidString(raw) {
		return false
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func validateSettings(cfg Settings) error {
	if cfg.StalenessWindowMinutes < MinStalenessWindowMinutes || cfg.StalenessWindowMinutes > MaxStalenessWindowMinutes {
		return ErrInvalid
	}
	if cfg.MaxAutoAttempts < MinMaxAutoAttempts || cfg.MaxAutoAttempts > MaxMaxAutoAttempts {
		return ErrInvalid
	}
	if cfg.MaxConcurrentResumes < MinMaxConcurrentResumes || cfg.MaxConcurrentResumes > MaxMaxConcurrentResumes {
		return ErrInvalid
	}
	return nil
}

func settingsFromRow(row store.RestartResumeSetting) Settings {
	return Settings{
		TenantID:               row.TenantID,
		Enabled:                row.Enabled,
		StalenessWindowMinutes: row.StalenessWindowMinutes,
		MaxAutoAttempts:        row.MaxAutoAttempts,
		MaxConcurrentResumes:   row.MaxConcurrentResumes,
		ResumeAfterManualQuit:  row.ResumeAfterManualQuit,
		UpdatedAt:              row.UpdatedAt.Time.UTC(),
	}
}
