package migrations

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
)

func TestRunCLIRejectsMissingDatabaseURL(t *testing.T) {
	t.Setenv("TEAMHUB_DATABASE_URL", "")
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	if err := RunCLI(context.Background(), logger); err == nil {
		t.Fatal("RunCLI succeeded without TEAMHUB_DATABASE_URL")
	}
	if !strings.Contains(logs.String(), "load config") {
		t.Fatalf("expected load config log, got %q", logs.String())
	}
}
