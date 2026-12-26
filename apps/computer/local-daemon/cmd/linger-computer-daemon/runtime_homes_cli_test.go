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
	if code := runRuntimeHomesCLI([]string{"prune", "--root", root, "--provider", "antigravity", "--max-dirs", "2", "--protect-recent", "24h", "--dry-run", "--json"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("protect-recent dry-run prune exit = %d stderr=%s", code, errBuf.String())
	}
	var protectedDry localworkspace.RuntimeHomePruneReport
	if err := json.Unmarshal(out.Bytes(), &protectedDry); err != nil {
		t.Fatalf("decode protect-recent dry-run JSON: %v", err)
	}
	if protectedDry.TotalRemovedDirs != 0 || protectedDry.TotalAfterDirs != 6 {
		t.Fatalf("unexpected protect-recent dry-run report: %+v", protectedDry)
	}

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
	done := startPeriodicRuntimeHomePrune(ctx, root, 15*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() {
		cancel()
		<-done
	}()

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

func TestRuntimeHomesCLIAndPeriodicPruneProtectRetainedResidentsForAllProviders(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	providers := []string{"codex", "claude", "pi", "antigravity"}
	oldTime := time.Now().Add(-30 * 24 * time.Hour)

	retained := make(map[string]string, len(providers))
	releases := make([]func(), 0, len(providers))
	defer func() {
		for _, release := range releases {
			release()
		}
	}()

	for _, provider := range providers {
		seedTestRuntimeHomes(t, root, provider, localworkspace.DefaultRuntimeHomeMaxDirsPerProvider+2, 128)
		// Retain the oldest directory (0101...) to simulate a long-lived parked resident.
		oldest := filepath.Join(root, provider, strings.Repeat("01", 32))
		release, err := localworkspace.RetainManagedRuntimeHomeResident(oldest)
		if err != nil || release == nil {
			t.Fatalf("retain %s oldest home: releaseNil=%v err=%v", provider, release == nil, err)
		}
		retained[provider] = oldest
		releases = append(releases, release)
		_ = os.Chtimes(oldest, oldTime, oldTime)
		_ = os.Chtimes(filepath.Join(oldest, ".resident_lock"), oldTime, oldTime)
	}

	// Stateless CLI prune with aggressive --max-dirs 1 must never delete any retained resident home.
	var out, errBuf bytes.Buffer
	if code := runRuntimeHomesCLI([]string{"prune", "--root", root, "--max-dirs", "1", "--max-age", "1h", "--min-keep", "0", "--json"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("cli prune exit = %d stderr=%s", code, errBuf.String())
	}
	var cliReport localworkspace.RuntimeHomePruneReport
	if err := json.Unmarshal(out.Bytes(), &cliReport); err != nil {
		t.Fatalf("decode cli prune JSON: %v", err)
	}
	if cliReport.TotalActiveDirs != len(providers) || cliReport.TotalAfterDirs != len(providers) {
		t.Fatalf("unexpected CLI prune report: %+v", cliReport)
	}
	for _, provider := range providers {
		if _, err := os.Stat(filepath.Join(retained[provider], "blob.bin")); err != nil {
			t.Fatalf("CLI prune removed retained %s resident home: %v", provider, err)
		}
	}

	// Periodic prune must also preserve every retained resident home across all providers.
	// Stop the sweep before releasing resident locks. Otherwise an in-flight
	// prune can delete those homes while TempDir cleanup walks the same tree,
	// and Windows RemoveAll then fails with "The directory is not empty."
	ctx, cancel := context.WithCancel(context.Background())
	done := startPeriodicRuntimeHomePrune(ctx, root, 15*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() {
		cancel()
		<-done
	}()
	time.Sleep(60 * time.Millisecond)
	for _, provider := range providers {
		if _, err := os.Stat(filepath.Join(retained[provider], "blob.bin")); err != nil {
			t.Fatalf("periodic prune removed retained %s resident home: %v", provider, err)
		}
	}
}

func TestPeriodicRuntimeHomePruneStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	done := startPeriodicRuntimeHomePrune(ctx, t.TempDir(), time.Hour, slog.New(slog.NewTextHandler(io.Discard, nil)))
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("periodic runtime-home prune did not stop after cancel")
	}
}

func TestRunRuntimeHomesCLITrimBloatFlag(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	codexDir := filepath.Join(root, "codex", strings.Repeat("c1", 32))
	if err := os.MkdirAll(filepath.Join(codexDir, "sessions"), 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-3 * time.Hour)
	for name, size := range map[string]int{
		"logs_2.sqlite":     8192,
		"logs_2.sqlite-wal": 4096,
		"state_5.sqlite":    2048,
		"sessions/r.jsonl":  1024,
	} {
		p := filepath.Join(codexDir, name)
		if err := os.WriteFile(p, bytes.Repeat([]byte("x"), size), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(p, old, old)
	}
	_ = os.Chtimes(filepath.Join(codexDir, "sessions"), old, old)
	_ = os.Chtimes(codexDir, old, old)

	// Disabling trim with --trim-bloat-age 0 keeps logs_2.sqlite intact.
	var out, errBuf bytes.Buffer
	if code := runRuntimeHomesCLI([]string{"prune", "--root", root, "--provider", "codex", "--trim-bloat-age", "0", "--json"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("prune --trim-bloat-age 0 exit = %d stderr=%s", code, errBuf.String())
	}
	var disabledReport localworkspace.RuntimeHomePruneReport
	if err := json.Unmarshal(out.Bytes(), &disabledReport); err != nil {
		t.Fatalf("decode json: %v", err)
	}
	if disabledReport.TotalTrimmedDirs != 0 || disabledReport.TotalFreedBytes != 0 {
		t.Fatalf("expected 0 trimmed with --trim-bloat-age 0, got %+v", disabledReport)
	}

	// Default prune trims logs_2.sqlite* while preserving state_5.sqlite and sessions/.
	out.Reset()
	errBuf.Reset()
	if code := runRuntimeHomesCLI([]string{"prune", "--root", root, "--provider", "codex", "--json"}, nil, &out, &errBuf); code != 0 {
		t.Fatalf("default prune exit = %d stderr=%s", code, errBuf.String())
	}
	var trimmedReport localworkspace.RuntimeHomePruneReport
	if err := json.Unmarshal(out.Bytes(), &trimmedReport); err != nil {
		t.Fatalf("decode json: %v", err)
	}
	if trimmedReport.TotalTrimmedDirs != 1 || trimmedReport.TotalTrimmedBytes != 12288 || trimmedReport.TotalRemovedDirs != 0 {
		t.Fatalf("unexpected trimmed report: %+v", trimmedReport)
	}
	if _, err := os.Stat(filepath.Join(codexDir, "state_5.sqlite")); err != nil {
		t.Fatalf("state_5.sqlite lost: %v", err)
	}
	if _, err := os.Stat(filepath.Join(codexDir, "sessions", "r.jsonl")); err != nil {
		t.Fatalf("sessions/r.jsonl lost: %v", err)
	}
}
