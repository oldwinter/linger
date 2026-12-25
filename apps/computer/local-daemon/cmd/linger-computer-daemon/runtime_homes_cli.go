package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const defaultRuntimeHomePruneInterval = time.Hour

// startPeriodicRuntimeHomePrune sweeps root until ctx is canceled. The
// returned channel closes after that goroutine exits, including any prune
// already in progress, so callers can drop root only once it has stopped
// touching the tree.
func startPeriodicRuntimeHomePrune(ctx context.Context, root string, interval time.Duration, logger *slog.Logger) <-chan struct{} {
	done := make(chan struct{})
	if root == "" || interval <= 0 {
		close(done)
		return done
	}
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				opts := localworkspace.DefaultRuntimeHomePruneOptions()
				opts.BeforeRemove = native.StopParkedResidentForHome
				if _, err := localworkspace.PruneRuntimeHomes(root, opts, logger); err != nil && logger != nil {
					logger.Warn("runtime_homes.periodic_prune_failed", "root", root, "error", err)
				}
			}
		}
	}()
	return done
}

// runRuntimeHomesCLI executes stateless runtime-homes inspection and LRU
// pruning subcommands: `stats` and `prune`.
func runRuntimeHomesCLI(args []string, environment map[string]string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, "runtime-homes requires a subcommand: stats or prune")
		return 2
	}
	sub := args[0]
	if sub != "stats" && sub != "prune" {
		_, _ = fmt.Fprintf(stderr, "unsupported runtime-homes subcommand %q (expected stats or prune)\n", sub)
		return 2
	}

	defaults := localworkspace.DefaultRuntimeHomePruneOptions()
	fs := flag.NewFlagSet("runtime-homes "+sub, flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "path to Local Computer daemon config.json")
	rootDir := fs.String("root", "", "explicit runtime-homes directory (overrides --config)")
	provider := fs.String("provider", "", "restrict to a single provider (e.g. antigravity)")
	asJSON := fs.Bool("json", false, "emit machine-readable JSON output")

	var (
		maxDirs       = defaults.MaxDirsPerProvider
		maxBytes      = defaults.MaxBytesPerProvider
		maxAge        = defaults.MaxIdleAge
		minKeep       = defaults.MinKeepPerProvider
		protectRecent = defaults.RecentProtectAge
		trimBloatAge  = defaults.BloatTrimIdleAge
		dryRun        = sub == "stats"
	)
	if sub == "prune" {
		fs.IntVar(&maxDirs, "max-dirs", defaults.MaxDirsPerProvider, "maximum runtime-home directories to retain per provider (0 disables)")
		fs.Int64Var(&maxBytes, "max-bytes", defaults.MaxBytesPerProvider, "maximum regular-file bytes to retain per provider (0 disables)")
		fs.DurationVar(&maxAge, "max-age", defaults.MaxIdleAge, "maximum idle age before eviction (0 disables)")
		fs.IntVar(&minKeep, "min-keep", defaults.MinKeepPerProvider, "minimum most-recently-used homes to retain against age/byte limits")
		fs.DurationVar(&protectRecent, "protect-recent", defaults.RecentProtectAge, "preserve homes active within this duration against max-dirs eviction while within max-bytes (0 disables)")
		fs.DurationVar(&trimBloatAge, "trim-bloat-age", defaults.BloatTrimIdleAge, "minimum idle age before trimming disposable in-home bloat such as Codex logs_*.sqlite and Antigravity brain/*/scratch (0 disables)")
		fs.BoolVar(&dryRun, "dry-run", false, "report planned removals without deleting files")
	}

	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		_, _ = fmt.Fprintf(stderr, "unexpected positional argument %q\n", fs.Arg(0))
		return 2
	}
	if sub == "prune" {
		explicit := map[string]bool{}
		fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })
		if explicit["max-dirs"] && !explicit["protect-recent"] {
			protectRecent = 0
		}
	}

	targetRoot := strings.TrimSpace(*rootDir)
	if targetRoot == "" {
		cfgPath := strings.TrimSpace(*configPath)
		if cfgPath == "" {
			_, _ = fmt.Fprintln(stderr, "runtime-homes requires --config <path> or --root <dir>")
			return 2
		}
		computer, err := computerconfig.Load(cfgPath, environment)
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "load config: %v\n", err)
			return 1
		}
		targetRoot = filepath.Join(computer.StateDirectory, "runtime-homes")
	}
	absRoot, err := filepath.Abs(targetRoot)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "resolve runtime-homes root: %v\n", err)
		return 1
	}

	var providers []string
	if p := strings.TrimSpace(*provider); p != "" {
		providers = []string{p}
	}

	var report localworkspace.RuntimeHomePruneReport
	if sub == "stats" {
		report, err = localworkspace.InspectRuntimeHomes(absRoot, providers...)
	} else {
		report, err = localworkspace.PruneRuntimeHomes(absRoot, localworkspace.RuntimeHomePruneOptions{
			Providers:           providers,
			MaxDirsPerProvider:  maxDirs,
			MaxBytesPerProvider: maxBytes,
			MaxIdleAge:          maxAge,
			MinKeepPerProvider:  minKeep,
			RecentProtectAge:    protectRecent,
			BloatTrimIdleAge:    trimBloatAge,
			DryRun:              dryRun,
		}, nil)
	}
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "runtime-homes %s failed: %v\n", sub, err)
		return 1
	}

	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(report); err != nil {
			_, _ = fmt.Fprintf(stderr, "encode json: %v\n", err)
			return 1
		}
		return 0
	}

	for _, p := range report.Providers {
		if p.TrimmedDirs > 0 || p.TrimmedBytes > 0 {
			_, _ = fmt.Fprintf(stdout, "%s: dirs=%d bytes=%d active=%d removed=%d trimmed_dirs=%d trimmed_bytes=%d freed_bytes=%d\n",
				p.Provider, p.AfterDirs, p.AfterBytes, p.ActiveDirs, p.RemovedDirs, p.TrimmedDirs, p.TrimmedBytes, p.FreedBytes)
		} else {
			_, _ = fmt.Fprintf(stdout, "%s: dirs=%d bytes=%d active=%d removed=%d freed_bytes=%d\n",
				p.Provider, p.AfterDirs, p.AfterBytes, p.ActiveDirs, p.RemovedDirs, p.FreedBytes)
		}
	}
	if report.TotalTrimmedDirs > 0 || report.TotalTrimmedBytes > 0 {
		_, _ = fmt.Fprintf(stdout, "total: dirs=%d bytes=%d active=%d removed=%d trimmed_dirs=%d trimmed_bytes=%d freed_bytes=%d dry_run=%t\n",
			report.TotalAfterDirs, report.TotalAfterBytes, report.TotalActiveDirs, report.TotalRemovedDirs, report.TotalTrimmedDirs, report.TotalTrimmedBytes, report.TotalFreedBytes, report.DryRun)
	} else {
		_, _ = fmt.Fprintf(stdout, "total: dirs=%d bytes=%d active=%d removed=%d freed_bytes=%d dry_run=%t\n",
			report.TotalAfterDirs, report.TotalAfterBytes, report.TotalActiveDirs, report.TotalRemovedDirs, report.TotalFreedBytes, report.DryRun)
	}
	return 0
}
