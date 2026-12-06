package main

import (
	"context"
	"runtime"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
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

func TestAppDepsRoutinePrecheckWiring(t *testing.T) {
	t.Parallel()

	disabledCfg := config.Default()
	if deps := appDeps(disabledCfg); deps.ReminderPrecheckRunner != nil {
		t.Fatal("appDeps(disabled) unexpectedly wired ReminderPrecheckRunner")
	}

	enabledCfg := config.Default()
	enabledCfg.RoutinePrecheck.Enabled = true
	enabledCfg.RoutinePrecheck.Timeout = 5 * time.Second
	deps := appDeps(enabledCfg)
	if deps.ReminderPrecheckRunner == nil {
		t.Fatal("appDeps(enabled) did not wire ReminderPrecheckRunner")
	}

	if runtime.GOOS == "windows" {
		return
	}
	passCmd := "exit 0"
	res, err := deps.ReminderPrecheckRunner(context.Background(), reminder.Reminder{
		ID:              "routine_main_pass",
		PrecheckCommand: &passCmd,
	})
	if err != nil || !res.Passed || res.ExitCode != 0 {
		t.Fatalf("wired runner(exit 0) = %+v err=%v, want Passed=true ExitCode=0", res, err)
	}
	failCmd := "exit 1"
	res, err = deps.ReminderPrecheckRunner(context.Background(), reminder.Reminder{
		ID:              "routine_main_fail",
		PrecheckCommand: &failCmd,
	})
	if err != nil || res.Passed || res.ExitCode != 1 {
		t.Fatalf("wired runner(exit 1) = %+v err=%v, want Passed=false ExitCode=1", res, err)
	}
}
