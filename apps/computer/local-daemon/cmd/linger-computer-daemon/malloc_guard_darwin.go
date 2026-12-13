//go:build darwin

package main

import (
	"os"
	"strings"
	"syscall"
)

const (
	darwinMallocStackLoggingKey          = "MallocStackLogging"
	darwinMallocStackLoggingNoCompactKey = "MallocStackLoggingNoCompact"
	darwinMallocDebugReportKey           = "MallocDebugReport"
)

type darwinMallocGuardAction int

const (
	darwinMallocGuardNoop darwinMallocGuardAction = iota
	darwinMallocGuardReexec
	darwinMallocGuardCleanup
)

// ensureDarwinMallocStackLoggingGuard prevents macOS libsystem_malloc from
// flooding computer-daemon.log with
// "MallocStackLogging: can't turn off malloc stack logging because it was not enabled."
// on every os/exec fork() after the host's first critical memory-pressure event.
//
// Root cause on darwin: when a process starts without MallocStackLogging in its
// environment, libsystem_malloc leaves MallocStackLogging.framework unloaded.
// On the first critical memory-pressure event (0x04/0x34),
// malloc_memory_event_handler lazy-loads MallocStackLogging.framework and
// installs msl_fork_child without calling msl_cache_environment(), leaving
// msl_suppress_stderr = 0 while stack_logging_enable_logging remains 0. Every
// subsequent Go os/exec fork() then invokes msl_fork_child ->
// msl_turn_off_stack_logging() before dup2, writing the warning straight to
// parent fd 2 forever.
//
// Re-execing once in-place (preserving PID, process group, argv, and stdio)
// with the documented Apple libmalloc variables MallocStackLogging=0 and
// MallocDebugReport=none causes __malloc_init to run msl_cache_environment()
// once with stderr reporting disabled and zero allocation tracking enabled.
// Immediately unsetting both variables after re-exec keeps child process
// environments clean while preserving the cached suppression inside
// libsystem_malloc for the lifetime of the daemon.
func ensureDarwinMallocStackLoggingGuard(args []string) {
	runDarwinMallocGuard(args, args, os.LookupEnv, os.Environ, os.Unsetenv, os.Executable, syscall.Exec)
}

func runDarwinMallocGuard(
	decisionArgs []string,
	execArgs []string,
	lookup func(string) (string, bool),
	environ func() []string,
	unset func(string) error,
	executable func() (string, error),
	execFn func(argv0 string, argv []string, envv []string) error,
) darwinMallocGuardAction {
	action := planDarwinMallocGuard(decisionArgs, lookup)
	switch action {
	case darwinMallocGuardCleanup:
		_ = unset(darwinMallocStackLoggingKey)
		_ = unset(darwinMallocDebugReportKey)
	case darwinMallocGuardReexec:
		exe, err := executable()
		if err != nil || exe == "" {
			return darwinMallocGuardNoop
		}
		_ = execFn(exe, execArgs, buildDarwinMallocGuardEnv(environ()))
	default:
	}
	return action
}

func planDarwinMallocGuard(args []string, lookup func(string) (string, bool)) darwinMallocGuardAction {
	if len(args) <= 1 {
		return darwinMallocGuardNoop
	}
	if _, err := parseDaemonArgs(args[1:]); err != nil {
		return darwinMallocGuardNoop
	}
	msl, hasMSL := lookup(darwinMallocStackLoggingKey)
	mslNC, hasMSLNC := lookup(darwinMallocStackLoggingNoCompactKey)
	mdr, hasMDR := lookup(darwinMallocDebugReportKey)

	if msl == "0" && mdr == "none" && (!hasMSLNC || mslNC == "" || mslNC == "0") {
		return darwinMallocGuardCleanup
	}
	// Respect explicit developer malloc debugging settings.
	if (hasMSL && msl != "" && msl != "0") ||
		(hasMSLNC && mslNC != "" && mslNC != "0") ||
		(hasMDR && mdr != "" && mdr != "none") {
		return darwinMallocGuardNoop
	}
	return darwinMallocGuardReexec
}

func buildDarwinMallocGuardEnv(environ []string) []string {
	out := make([]string, 0, len(environ)+2)
	mslPrefix := darwinMallocStackLoggingKey + "="
	mdrPrefix := darwinMallocDebugReportKey + "="
	for _, entry := range environ {
		if strings.HasPrefix(entry, mslPrefix) || strings.HasPrefix(entry, mdrPrefix) {
			continue
		}
		out = append(out, entry)
	}
	return append(out,
		darwinMallocStackLoggingKey+"=0",
		darwinMallocDebugReportKey+"=none",
	)
}
