package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func seedTestRuntimeHomes(t *testing.T, root, provider string, count int, size int) {
	t.Helper()
	base := time.Now().Add(-time.Duration(count+1) * time.Hour)
	for i := range count {
		name := strings.Repeat(fmt.Sprintf("%02x", i+1), 32)
		dir := filepath.Join(root, provider, name)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(dir, "blob.bin")
		if err := os.WriteFile(file, bytes.Repeat([]byte("a"), size), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := base.Add(time.Duration(i) * time.Hour)
		_ = os.Chtimes(file, mt, mt)
		_ = os.Chtimes(dir, mt, mt)
	}
}

func TestRunRuntimeHomesCLIStatsAndPrune(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	seedTestRuntimeHomes(t, root, "antigravity", 6, 256)
	seedTestRuntimeHomes(t, root, "codex", 2, 128)

	// Invalid usage returns exit code 2.
	var out, errBuf bytes.Buffer
	if code := runRuntimeHomesCLI(nil, nil, &out, &errBuf); code != 2 {
		t.Fatalf("no args exit = %d, want 2", code)
	}
	if code := runRuntimeHomesCLI([]string{"unknown"}, nil, &out, &errBuf); code != 2 {
		t.Fatalf("unknown subcommand exit = %d, want 2", code)
	}
	if code := runRuntimeHomesCLI([]string{"stats"}, nil, &out, &errBuf); code != 2 {
		t.Fatalf("missing root/config exit = %d, want 2", code)
	}

	// Stats JSON output reports all providers without removing anything.
	out.Reset()
	errBuf.Reset()
	if code := runRuntimeHomesCLI([]string{"stats", "--root", root, "--json"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("stats exit = %d stderr=%s", code, errBuf.String())
	}
	var statsReport localworkspace.RuntimeHomePruneReport
	if err := json.Unmarshal(out.Bytes(), &statsReport); err != nil {
		t.Fatalf("decode stats JSON: %v (%s)", err, out.String())
	}
	if statsReport.TotalBeforeDirs != 8 || statsReport.TotalBeforeBytes != 6*256+2*128 || statsReport.TotalRemovedDirs != 0 {
		t.Fatalf("unexpected stats report: %+v", statsReport)
	}

	// Dry-run prune reports 4 planned removals for antigravity without touching disk.
	out.Reset()
	errBuf.Reset()
	if code := runRuntimeHomesCLI([]string{"prune", "--root", root, "--provider", "antigravity", "--max-dirs", "2", "--dry-run", "--json"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("dry-run prune exit = %d stderr=%s", code, errBuf.String())
	}
	var dryReport localworkspace.RuntimeHomePruneReport
	if err := json.Unmarshal(out.Bytes(), &dryReport); err != nil {
		t.Fatalf("decode dry-run JSON: %v", err)
	}
	if !dryReport.DryRun || dryReport.TotalRemovedDirs != 4 || dryReport.TotalAfterDirs != 2 {
		t.Fatalf("unexpected dry-run report: %+v", dryReport)
	}

	// Real prune deletes 4 oldest antigravity homes and leaves codex untouched.
	out.Reset()
	errBuf.Reset()
	if code := runRuntimeHomesCLI([]string{"prune", "--root", root, "--provider", "antigravity", "--max-dirs", "2"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("prune exit = %d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "antigravity: dirs=2") || !strings.Contains(out.String(), "removed=4") {
		t.Fatalf("unexpected text output:\n%s", out.String())
	}
	after, err := localworkspace.InspectRuntimeHomes(root)
	if err != nil {
		t.Fatal(err)
	}
	if after.TotalAfterDirs != 4 {
		t.Fatalf("remaining dirs = %d, want 4 (2 antigravity + 2 codex)", after.TotalAfterDirs)
	}
}

func TestStartPeriodicRuntimeHomePruneSweepsAndStops(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	seedTestRuntimeHomes(t, root, "antigravity", localworkspace.DefaultRuntimeHomeMaxDirsPerProvider+3, 64)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	startPeriodicRuntimeHomePrune(ctx, root, 15*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		report, err := localworkspace.InspectRuntimeHomes(root, "antigravity")
		if err == nil && report.TotalAfterDirs == localworkspace.DefaultRuntimeHomeMaxDirsPerProvider {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	report, _ := localworkspace.InspectRuntimeHomes(root, "antigravity")
	t.Fatalf("periodic prune did not bound dirs to %d: got %+v", localworkspace.DefaultRuntimeHomeMaxDirsPerProvider, report)
}
