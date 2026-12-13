// Command teamhub serves TeamHub and also acts as a multicall entrypoint for
// database migrations ("migrate") and operator account commands ("account"),
// dispatched either by subcommand or argv[0] basename.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
)

func main() {
	if handled, exitCode := runMulticall(context.Background(), os.Args, os.Stdin, os.Stdout, os.Stderr, slog.Default()); handled {
		os.Exit(exitCode)
	}
	// TEAMHUB_COMPOSIO_BASE_URL points connected apps at a self-hosted
	// Composio-compatible origin; the flag overrides the environment when it
	// is set explicitly, and empty is the Composio API. The Connected Apps
	// browser verification also uses the flag to reach its disposable test
	// adapter.
	composioBaseURL := flag.String("composio-base-url", "", "Composio-compatible API origin (default TEAMHUB_COMPOSIO_BASE_URL; empty is the Composio API)")
	flag.Parse()
	// Only a flag the caller actually set overrides the environment, and the
	// edit lands inside config.Load before validation, so an invalid value
	// fails startup exactly like an invalid environment variable.
	composioBaseURLOverride := ""
	composioBaseURLSet := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "composio-base-url" {
			composioBaseURLOverride = *composioBaseURL
			composioBaseURLSet = true
		}
	})
	signals, stop := shutdownSignals()
	defer stop()
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(logger)
	cfg, err := config.Load(func(c *config.Config) {
		if composioBaseURLSet {
			c.ExternalApps.ComposioBaseURL = composioBaseURLOverride
		}
	})
	if err != nil {
		logger.Error("load configuration", "error", err)
		os.Exit(1) //nolint:gocritic // the process exits; releasing the signal context and timers first is unnecessary
	}
	os.Exit(serve(signals, cfg, logger, func(ctx context.Context) (shutdownApplication, error) {
		application, err := app.New(ctx, cfg, appDeps(cfg))
		if err != nil {
			return nil, err
		}
		if err := application.StartWorkers(ctx, skippedWorkers(os.Getenv)...); err != nil {
			application.Close()
			return nil, err
		}
		return application, nil
	}))
}

// resolveMulticall inspects argv[0] (supporting symlink or hardlink invocation
// under Windows and POSIX names) and argv[1] to decide whether this invocation
// should run an embedded operator command instead of starting the HTTP server.
func resolveMulticall(args []string) (command string, subArgs []string) {
	if len(args) == 0 {
		return "", nil
	}
	switch multicallBaseName(args[0]) {
	case "migrate", "teamhub-migrate":
		return "migrate", args[1:]
	case "account", "teamhub-account":
		return "account", args[1:]
	}
	if len(args) > 1 {
		switch args[1] {
		case "migrate", "account":
			return args[1], args[2:]
		}
	}
	return "", nil
}

func multicallBaseName(argv0 string) string {
	idx := strings.LastIndexAny(argv0, `/\`)
	base := argv0
	if idx >= 0 {
		base = argv0[idx+1:]
	}
	base = strings.ToLower(base)
	return strings.TrimSuffix(base, ".exe")
}

func runMulticall(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer, logger *slog.Logger) (bool, int) {
	command, subArgs := resolveMulticall(args)
	switch command {
	case "migrate":
		if err := migrations.RunCLI(ctx, logger); err != nil {
			return true, 1
		}
		return true, 0
	case "account":
		if err := account.RunCLI(ctx, subArgs, stdin, stdout); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return true, 1
		}
		return true, 0
	default:
		return false, 0
	}
}

// appDeps constructs runtime-wired application dependencies from cfg. Routine
// precheck execution is wired inside app.New using the Local Computer
// Daemon-sandboxed runner by default (with unsafe server-side shell fallback
// remaining disabled unless TEAMHUB_ROUTINE_PRECHECK_SERVER_FALLBACK=true).
func appDeps(_ config.Config) app.Deps {
	return app.Deps{}
}

// TEAMHUB_SKIP_STARTUP_SKILL_RECONCILIATION=1 skips built-in Skill
// installation and the startup package audit. Only processes that never
// read built-in Skills use it: mirrord debugging and the Room Document E2E harness.
func skippedWorkers(environment func(string) string) []app.Worker {
	if environment("TEAMHUB_SKIP_STARTUP_SKILL_RECONCILIATION") == "1" {
		return []app.Worker{app.SkillInstall, app.SkillPackageProbe}
	}
	return nil
}
