//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

func TestPlanDarwinMallocGuard(t *testing.T) {
	daemonArgs := []string{"linger-computer-daemon", "--config", "/tmp/config.json"}
	socketArgs := []string{"linger-computer-daemon", "--config", "/tmp/config.json", "--desktop-socket", "/tmp/bridge.sock"}

	cases := []struct {
		name string
		args []string
		env  map[string]string
		want darwinMallocGuardAction
	}{
		{
			name: "default resident daemon re-execs with guard env",
			args: daemonArgs,
			env:  map[string]string{},
			want: darwinMallocGuardReexec,
		},
		{
			name: "socket mode resident daemon re-execs with guard env",
			args: socketArgs,
			env:  map[string]string{},
			want: darwinMallocGuardReexec,
		},
		{
			name: "MSL=0 without MallocDebugReport still re-execs to suppress TTY noise",
			args: daemonArgs,
			env:  map[string]string{darwinMallocStackLoggingKey: "0"},
			want: darwinMallocGuardReexec,
		},
		{
			name: "MallocDebugReport=none without MSL still re-execs to initialize MSL cache",
			args: daemonArgs,
			env:  map[string]string{darwinMallocDebugReportKey: "none"},
			want: darwinMallocGuardReexec,
		},
		{
			name: "already guarded re-exec cleans up injected env vars",
			args: daemonArgs,
			env: map[string]string{
				darwinMallocStackLoggingKey: "0",
				darwinMallocDebugReportKey:  "none",
			},
			want: darwinMallocGuardCleanup,
		},
		{
			name: "explicit MallocStackLogging=1 debug setting is preserved",
			args: daemonArgs,
			env:  map[string]string{darwinMallocStackLoggingKey: "1"},
			want: darwinMallocGuardNoop,
		},
		{
			name: "explicit MallocStackLogging=lite debug setting is preserved",
			args: daemonArgs,
			env:  map[string]string{darwinMallocStackLoggingKey: "lite"},
			want: darwinMallocGuardNoop,
		},
		{
			name: "explicit MallocStackLoggingNoCompact=1 debug setting is preserved",
			args: daemonArgs,
			env:  map[string]string{darwinMallocStackLoggingNoCompactKey: "1"},
			want: darwinMallocGuardNoop,
		},
		{
			name: "explicit MallocDebugReport=stderr is preserved",
			args: daemonArgs,
			env:  map[string]string{darwinMallocDebugReportKey: "stderr"},
			want: darwinMallocGuardNoop,
		},
		{
			name: "non-daemon CLI subcommand is untouched",
			args: []string{"linger-computer-daemon", "probe-runtimes"},
			env:  map[string]string{},
			want: darwinMallocGuardNoop,
		},
		{
			name: "hook subcommand is untouched",
			args: []string{"linger-computer-daemon", "shell-text-hook"},
			env:  map[string]string{},
			want: darwinMallocGuardNoop,
		},
		{
			name: "missing args is untouched",
			args: []string{"linger-computer-daemon"},
			env:  map[string]string{},
			want: darwinMallocGuardNoop,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lookup := func(key string) (string, bool) {
				v, ok := tc.env[key]
				return v, ok
			}
			got := planDarwinMallocGuard(tc.args, lookup)
			if got != tc.want {
				t.Fatalf("planDarwinMallocGuard(%v, %v) = %v, want %v", tc.args, tc.env, got, tc.want)
			}
		})
	}
}

func TestBuildDarwinMallocGuardEnvDeduplicates(t *testing.T) {
	in := []string{
		"PATH=/usr/bin",
		"MallocStackLogging=",
		"HOME=/Users/test",
		"MallocDebugReport=",
	}
	got := buildDarwinMallocGuardEnv(in)
	want := []string{
		"PATH=/usr/bin",
		"HOME=/Users/test",
		"MallocStackLogging=0",
		"MallocDebugReport=none",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("buildDarwinMallocGuardEnv() = %v, want %v", got, want)
	}
}

func TestEnsureDarwinMallocStackLoggingGuardSubprocess(t *testing.T) {
	if os.Getenv("LINGER_TEST_MSL_GUARD_HELPER") == "1" {
		initialPID := os.Getenv("LINGER_TEST_MSL_INITIAL_PID")
		if initialPID == "" {
			_ = os.Setenv("LINGER_TEST_MSL_INITIAL_PID", strconv.Itoa(os.Getpid()))
		}
		decisionArgs := []string{"linger-computer-daemon", "--config", "/tmp/config.json"}
		action := runDarwinMallocGuard(
			decisionArgs,
			os.Args,
			os.LookupEnv,
			os.Environ,
			os.Unsetenv,
			os.Executable,
			syscall.Exec,
		)
		if action != darwinMallocGuardCleanup {
			fmt.Fprintf(os.Stderr, "unexpected post-reexec action=%v\n", action)
			os.Exit(2)
		}
		if gotPID := strconv.Itoa(os.Getpid()); gotPID != os.Getenv("LINGER_TEST_MSL_INITIAL_PID") {
			fmt.Fprintf(os.Stderr, "PID changed across re-exec: got %s want %s\n", gotPID, os.Getenv("LINGER_TEST_MSL_INITIAL_PID"))
			os.Exit(3)
		}
		if _, ok := os.LookupEnv(darwinMallocStackLoggingKey); ok {
			fmt.Fprintln(os.Stderr, "MallocStackLogging leaked in process env after cleanup")
			os.Exit(4)
		}
		if _, ok := os.LookupEnv(darwinMallocDebugReportKey); ok {
			fmt.Fprintln(os.Stderr, "MallocDebugReport leaked in process env after cleanup")
			os.Exit(5)
		}
		// Verify a spawned child also sees a clean environment and no MallocStackLogging warning.
		out, err := exec.Command("/usr/bin/env").Output()
		if err != nil {
			fmt.Fprintf(os.Stderr, "child env failed: %v\n", err)
			os.Exit(6)
		}
		for _, line := range strings.Split(string(out), "\n") {
			if strings.HasPrefix(line, darwinMallocStackLoggingKey+"=") || strings.HasPrefix(line, darwinMallocDebugReportKey+"=") {
				fmt.Fprintf(os.Stderr, "leaked malloc env var to child: %s\n", line)
				os.Exit(7)
			}
		}
		fmt.Printf("guarded-ok pid=%d\n", os.Getpid())
		os.Exit(0)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestEnsureDarwinMallocStackLoggingGuardSubprocess$")
	cleanEnv := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, darwinMallocStackLoggingKey+"=") ||
			strings.HasPrefix(entry, darwinMallocStackLoggingNoCompactKey+"=") ||
			strings.HasPrefix(entry, darwinMallocDebugReportKey+"=") ||
			strings.HasPrefix(entry, "LINGER_TEST_MSL_") {
			continue
		}
		cleanEnv = append(cleanEnv, entry)
	}
	cleanEnv = append(cleanEnv, "LINGER_TEST_MSL_GUARD_HELPER=1")
	cmd.Env = cleanEnv
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("guarded subprocess failed: %v\n%s", err, output)
	}
	if !strings.Contains(string(output), "guarded-ok") {
		t.Fatalf("unexpected helper output: %s", output)
	}
	if strings.Contains(string(output), "MallocStackLogging:") {
		t.Fatalf("unexpected MallocStackLogging warning in output: %s", output)
	}
}
