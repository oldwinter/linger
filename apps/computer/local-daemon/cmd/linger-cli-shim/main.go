// Command linger-cli-shim is the console-subsystem Windows CLI trampoline
// placed at %LOCALAPPDATA%\Programs\LingerX\bin\linger-cli.exe and invoked by
// bin\linger.cmd and bin\lingerx.cmd. It shares winupdate's exact validated
// current.json parser, descending SemVer fallback policy, and Windows
// reparse-point containment checks with cmd/linger-win-launcher so the CLI
// always selects the exact same validated daemon version as the GUI launcher
// while transparently inheriting the caller's interactive console.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/winupdate"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type cliValidationDeps struct {
	isDirNoReparse        func(path string) bool
	readPointer           func(path string) ([]byte, error)
	validateVersionTarget func(versionDir, daemonExe string) bool
	validateFlatTarget    func(installDir, daemonExe string) bool
}

func resolveCliDaemonCandidates(executable string, deps cliValidationDeps) ([]string, error) {
	cleanExe := filepath.Clean(executable)
	binDir := filepath.Dir(cleanExe)
	installDir := filepath.Dir(binDir)
	if binDir == cleanExe || installDir == binDir {
		return nil, fmt.Errorf("invalid CLI shim path %s", executable)
	}
	if deps.isDirNoReparse != nil {
		if !deps.isDirNoReparse(binDir) {
			return nil, fmt.Errorf("CLI bin directory unsafe or missing: %s", binDir)
		}
		if !deps.isDirNoReparse(installDir) {
			return nil, fmt.Errorf("install directory unsafe or missing: %s", installDir)
		}
	}
	return winupdate.ResolveCliDaemonCandidates(
		installDir,
		deps.readPointer,
		deps.validateVersionTarget,
		deps.validateFlatTarget,
	)
}

func executeCliDaemon(daemonExe string, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	cmdArgs := append([]string{"cli"}, slices.Clone(args)...)
	// #nosec G702 -- daemonExe is resolved inside the validated installDir with reparse-point containment and invoked directly without a shell; args are forwarded verbatim to linger-computer-daemon cli.
	cmd := exec.Command(daemonExe, cmdArgs...)
	process.PrepareForeground(cmd)
	cmd.Stdin = stdin
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	return cmd.Run()
}

func runCliShimWithExec(
	executable string,
	args []string,
	deps cliValidationDeps,
	execFn func(daemonExe string, args []string, stdin io.Reader, stdout, stderr io.Writer) error,
	stdin io.Reader,
	stdout, stderr io.Writer,
) error {
	candidates, err := resolveCliDaemonCandidates(executable, deps)
	if err != nil {
		return err
	}
	var firstErr error
	for _, daemonExe := range candidates {
		err := execFn(daemonExe, args, stdin, stdout, stderr)
		if err == nil {
			return nil
		}
		// If the resolved daemon actually started and returned a non-zero exit
		// code, propagate that exact exit code instead of retrying another version.
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return err
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func runCliShim(executable string, args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	return runCliShimWithExec(
		executable,
		args,
		defaultCliValidationDeps(),
		executeCliDaemon,
		stdin,
		stdout,
		stderr,
	)
}

func main() {
	executable, err := os.Executable()
	if err == nil {
		err = runCliShim(executable, os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	}
	if err == nil {
		return
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() >= 0 {
		os.Exit(exitErr.ExitCode())
	}
	_, _ = fmt.Fprintf(os.Stderr, "linger-cli-shim: %v\n", err)
	os.Exit(1)
}
