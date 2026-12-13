// Command migrate applies TeamHub database migrations.
package main

import (
	"context"
	"log/slog"
	"os"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
)

func main() {
	if err := migrations.RunCLI(context.Background(), slog.Default()); err != nil {
		os.Exit(1)
	}
}
