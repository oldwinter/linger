package migrations

import (
	"context"
	"log/slog"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

// RunCLI loads the migration configuration from the environment and applies
// all embedded database migrations, reporting progress to logger.
func RunCLI(ctx context.Context, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	cfg, err := config.LoadMigration()
	if err != nil {
		logger.Error("load config", "error", err)
		return err
	}
	if err := Up(ctx, cfg.DatabaseURL); err != nil {
		logger.Error("migrate", "error", err)
		return err
	}
	logger.Info("database migrations complete")
	return nil
}
