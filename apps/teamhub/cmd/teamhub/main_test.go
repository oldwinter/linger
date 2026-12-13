package main

import (
	"bytes"
	"context"
	"log/slog"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestSkippedWorkersSkipStartupSkillReconciliation(t *testing.T) {
	t.Parallel()

	var requested []string
	environment := func(key string) string {
		requested = append(requested, key)
		if key == "TEAMHUB_SKIP_STARTUP_SKILL_RECONCILIATION" {
			return "1"
		}
		return ""
	}
	if got := skippedWorkers(environment); !slices.Equal(got, []app.Worker{app.SkillInstall, app.SkillPackageProbe}) {
		t.Fatalf("skippedWorkers(skip) = %v, want the Skill install and probe", got)
	}
	if len(requested) != 1 || requested[0] != "TEAMHUB_SKIP_STARTUP_SKILL_RECONCILIATION" {
		t.Fatalf("skippedWorkers requested %v, want [TEAMHUB_SKIP_STARTUP_SKILL_RECONCILIATION]", requested)
	}
	if got := skippedWorkers(func(string) string { return "" }); len(got) != 0 {
		t.Fatalf("skippedWorkers(default) = %v, want none", got)
	}
}

func TestAppDepsDoesNotInjectUnsafeServerPrecheckRunner(t *testing.T) {
	t.Parallel()

	defaultCfg := config.Default()
	if !defaultCfg.RoutinePrecheck.Enabled {
		t.Fatal("default RoutinePrecheck.Enabled must be true for Daemon-sandboxed precheck")
	}
	if defaultCfg.RoutinePrecheck.ServerFallbackEnabled {
		t.Fatal("default RoutinePrecheck.ServerFallbackEnabled must be false")
	}
	if deps := appDeps(defaultCfg); deps.ReminderPrecheckRunner != nil {
		t.Fatal("appDeps must leave Routine precheck wiring to app.New's Daemon-backed runner")
	}
}

func TestResolveMulticallDispatchesSubcommandsAndArgv0Basenames(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name        string
		args        []string
		wantCommand string
		wantArgs    []string
	}{
		{
			name:        "server default",
			args:        []string{"/usr/local/bin/teamhub"},
			wantCommand: "",
		},
		{
			name:        "server with flag",
			args:        []string{"teamhub.exe", "-composio-base-url", "http://127.0.0.1:9999"},
			wantCommand: "",
		},
		{
			name:        "migrate subcommand",
			args:        []string{"/opt/teamhub", "migrate"},
			wantCommand: "migrate",
			wantArgs:    []string{},
		},
		{
			name:        "account subcommand forwards remaining args",
			args:        []string{"teamhub.exe", "account", "create-owner", "--email", "a@b.test", "--password-stdin"},
			wantCommand: "account",
			wantArgs:    []string{"create-owner", "--email", "a@b.test", "--password-stdin"},
		},
		{
			name:        "posix argv0 migrate",
			args:        []string{"/opt/prebuilt/migrate"},
			wantCommand: "migrate",
			wantArgs:    []string{},
		},
		{
			name:        "windows argv0 migrate.exe case-insensitive",
			args:        []string{`C:\Users\alice\prebuilt\MIGRATE.EXE`},
			wantCommand: "migrate",
			wantArgs:    []string{},
		},
		{
			name:        "docker argv0 teamhub-migrate",
			args:        []string{"/usr/local/bin/teamhub-migrate"},
			wantCommand: "migrate",
			wantArgs:    []string{},
		},
		{
			name:        "posix argv0 account",
			args:        []string{"/opt/prebuilt/account", "set-password", "--email", "a@b.test", "--password-stdin"},
			wantCommand: "account",
			wantArgs:    []string{"set-password", "--email", "a@b.test", "--password-stdin"},
		},
		{
			name:        "windows argv0 account.exe",
			args:        []string{`C:\LingerX\account.exe`, "create-owner", "--email", "a@b.test", "--password-stdin"},
			wantCommand: "account",
			wantArgs:    []string{"create-owner", "--email", "a@b.test", "--password-stdin"},
		},
		{
			name:        "docker argv0 teamhub-account",
			args:        []string{"/usr/local/bin/teamhub-account", "create-owner"},
			wantCommand: "account",
			wantArgs:    []string{"create-owner"},
		},
		{
			name:        "empty args",
			args:        nil,
			wantCommand: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotCommand, gotArgs := resolveMulticall(tc.args)
			if gotCommand != tc.wantCommand {
				t.Fatalf("resolveMulticall(%v) command = %q, want %q", tc.args, gotCommand, tc.wantCommand)
			}
			if !slices.Equal(gotArgs, tc.wantArgs) {
				t.Fatalf("resolveMulticall(%v) args = %v, want %v", tc.args, gotArgs, tc.wantArgs)
			}
		})
	}
}

func TestRunMulticallDispatchesAccountAndMigrate(t *testing.T) {
	t.Setenv("TEAMHUB_DATABASE_URL", "")

	var stdout, stderr bytes.Buffer
	handled, code := runMulticall(
		context.Background(),
		[]string{"teamhub", "account", "create-owner"},
		strings.NewReader("pass\n"),
		&stdout,
		&stderr,
		slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
	)
	if !handled || code != 1 {
		t.Fatalf("account subcommand = (%v, %d), want (true, 1)", handled, code)
	}
	if strings.TrimSpace(stderr.String()) != account.CLIUsage {
		t.Fatalf("stderr = %q, want %q", stderr.String(), account.CLIUsage)
	}

	stderr.Reset()
	handled, code = runMulticall(
		context.Background(),
		[]string{`C:\LingerX\account.exe`, "unknown"},
		strings.NewReader("pass\n"),
		&stdout,
		&stderr,
		slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
	)
	if !handled || code != 1 {
		t.Fatalf("argv0 account = (%v, %d), want (true, 1)", handled, code)
	}
	if strings.TrimSpace(stderr.String()) != account.CLIUsage {
		t.Fatalf("argv0 stderr = %q, want %q", stderr.String(), account.CLIUsage)
	}

	var migrateLogs bytes.Buffer
	handled, code = runMulticall(
		context.Background(),
		[]string{"teamhub", "migrate"},
		strings.NewReader(""),
		&stdout,
		&stderr,
		slog.New(slog.NewTextHandler(&migrateLogs, nil)),
	)
	if !handled || code != 1 {
		t.Fatalf("migrate subcommand = (%v, %d), want (true, 1)", handled, code)
	}
	if !strings.Contains(migrateLogs.String(), "load config") {
		t.Fatalf("expected load config log, got %q", migrateLogs.String())
	}

	handled, code = runMulticall(
		context.Background(),
		[]string{"teamhub"},
		strings.NewReader(""),
		&stdout,
		&stderr,
		slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
	)
	if handled || code != 0 {
		t.Fatalf("plain server invocation = (%v, %d), want (false, 0)", handled, code)
	}
}
