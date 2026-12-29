package multimodal

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	arbiterPythonProbeScript = "import sys; print(f'LINGER_PY3:{sys.version_info[0]}.{sys.version_info[1]}')"
	// arbiterPythonProbeTimeout bounds cold Python startup and hanging probes
	// on Windows/macOS/Linux without causing false timeouts on slow cold hosts.
	arbiterPythonProbeTimeout = 5 * time.Second
	// arbiterProbeWaitDelay bounds pipe I/O draining after the direct probe
	// process exits or is canceled so inherited-pipe grandchildren cannot hold
	// probe calls open past ~250-550ms on early exit or past deadline+250ms.
	arbiterProbeWaitDelay = 250 * time.Millisecond
)

var (
	arbiterTestPythonOnce sync.Once
	arbiterTestPythonPath string
)

func isWindowsAppsAliasPath(candidate string) bool {
	normalized := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(candidate)), "\\", "/")
	return strings.Contains(normalized, "/microsoft/windowsapps/")
}

// runBoundedProbeCommand enforces two distinct termination invariants:
//  1. When the direct probe child waits or hangs, total duration is bounded to
//     timeout + arbiterProbeWaitDelay and the entire process group / Windows
//     Job Object is killed on deadline expiry.
//  2. When the direct probe child exits early while a grandchild holds
//     inherited pipes open, cmd.WaitDelay + deferred tree kill completes
//     subsecond (~300-550ms) even under the 5s default timeout.
func runBoundedProbeCommand(timeout time.Duration, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return runBoundedProbeCommandContext(ctx, name, args...)
}

func runBoundedProbeCommandContext(ctx context.Context, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	cmd.WaitDelay = arbiterProbeWaitDelay
	cmd.Cancel = func() error {
		return process.Signal(cmd, syscall.SIGKILL)
	}
	process.Prepare(cmd)
	if err := process.Start(cmd); err != nil {
		return nil, err
	}
	defer func() {
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, arbiterProbeWaitDelay)
		process.MarkRootExited(cmd)
		process.Release(cmd)
	}()

	if err := cmd.Wait(); err != nil {
		return nil, err
	}
	return stdout.Bytes(), nil
}

func validateRealPython3Executable(candidate string) bool {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" || isWindowsAppsAliasPath(trimmed) {
		return false
	}
	info, err := os.Stat(trimmed)
	if err != nil || info.IsDir() {
		return false
	}
	out, err := runBoundedProbeCommand(arbiterPythonProbeTimeout, trimmed, "-c", arbiterPythonProbeScript)
	return err == nil && strings.HasPrefix(strings.TrimSpace(string(out)), "LINGER_PY3:3.")
}

func discoverArbiterTestPython3() string {
	seen := make(map[string]struct{})
	tryCandidate := func(raw string) (string, bool) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return "", false
		}
		cleaned := filepath.Clean(trimmed)
		key := cleaned
		if runtime.GOOS == "windows" {
			key = strings.ToLower(cleaned)
		}
		if _, dup := seen[key]; dup {
			return "", false
		}
		seen[key] = struct{}{}
		if validateRealPython3Executable(cleaned) {
			return cleaned, true
		}
		return "", false
	}

	for _, envKey := range []string{"LINGER_LOCALMODELS_DEV_PYTHON", "LINGER_TEST_PYTHON", "PYTHON"} {
		if found, ok := tryCandidate(os.Getenv(envKey)); ok {
			return found
		}
	}

	names := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		names = []string{"python3.exe", "python.exe"}
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir = strings.TrimSpace(dir); dir == "" {
			continue
		}
		for _, name := range names {
			if found, ok := tryCandidate(filepath.Join(dir, name)); ok {
				return found
			}
		}
	}

	if runtime.GOOS != "windows" {
		for _, name := range names {
			if p, err := exec.LookPath(name); err == nil {
				if found, ok := tryCandidate(p); ok {
					return found
				}
			}
		}
		return ""
	}

	probeLauncher := func(bin string, args ...string) (string, bool) {
		if bin == "" || isWindowsAppsAliasPath(bin) {
			return "", false
		}
		out, err := runBoundedProbeCommand(arbiterPythonProbeTimeout, bin, args...)
		if err != nil {
			return "", false
		}
		return tryCandidate(strings.Split(strings.TrimSpace(string(out)), "\n")[0])
	}
	if uvBin, err := exec.LookPath("uv"); err == nil {
		if found, ok := probeLauncher(uvBin, "python", "find"); ok {
			return found
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if found, ok := probeLauncher(filepath.Join(home, ".local", "bin", "uv.exe"), "python", "find"); ok {
			return found
		}
	}
	if pyLauncher, err := exec.LookPath("py"); err == nil {
		if found, ok := probeLauncher(pyLauncher, "-3", "-c", "import sys; print(sys.executable)"); ok {
			return found
		}
	}

	var globs []string
	if appData := os.Getenv("APPDATA"); appData != "" {
		globs = append(globs, filepath.Join(appData, "uv", "python", "cpython-*", "python.exe"))
	}
	if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
		globs = append(globs, filepath.Join(localAppData, "Programs", "Python", "Python*", "python.exe"))
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		globs = append(globs, filepath.Join(home, ".linger", "tools", "python", "*", "python.exe"))
	}
	globs = append(globs, `C:\Python*\python.exe`)
	if progFiles := os.Getenv("ProgramFiles"); progFiles != "" {
		globs = append(globs, filepath.Join(progFiles, "Python*", "python.exe"))
	}
	for _, pattern := range globs {
		matches, _ := filepath.Glob(pattern)
		sort.Sort(sort.Reverse(sort.StringSlice(matches)))
		for _, match := range matches {
			if found, ok := tryCandidate(match); ok {
				return found
			}
		}
	}
	return ""
}

// resolveArbiterTestPython3 returns a validated real Python 3 path across
// Windows (filtering Microsoft\WindowsApps stubs), macOS, and Linux.
func resolveArbiterTestPython3(t testing.TB) string {
	t.Helper()
	arbiterTestPythonOnce.Do(func() {
		arbiterTestPythonPath = discoverArbiterTestPython3()
	})
	if arbiterTestPythonPath == "" {
		t.Skip("no working Python 3 interpreter found on this machine")
	}
	return arbiterTestPythonPath
}

// writeCrossPlatformNoopExecutable writes a minimal executable stub that exits
// 0 on both Windows (.cmd) and Unix (POSIX shell script).
func writeCrossPlatformNoopExecutable(t testing.TB, dir, baseName string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	name, body := baseName, "#!/bin/sh\nexit 0\n"
	if runtime.GOOS == "windows" {
		name, body = baseName+".cmd", "@echo off\r\nexit /b 0\r\n"
	}
	full := filepath.Join(dir, name)
	if err := os.WriteFile(full, []byte(body), 0o700); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
	return full
}

// setupFakeSherpaStdoutHolderVenv provisions a SherpaONNX venv stub whose
// worker double-forks a detached stdout holder on Unix to keep stdout open past
// spawnWorker's cancel grace window until holdFile is removed.
func setupFakeSherpaStdoutHolderVenv(t testing.TB, toolsDir, holdFile, startedFile string) {
	t.Helper()
	pyBin := resolveArbiterTestPython3(t)
	binSubdir := "bin"
	if runtime.GOOS == "windows" {
		binSubdir = "Scripts"
	}
	venvBin := filepath.Join(toolsDir, "multimodal", EngineSherpaONNX, "venv", binSubdir)
	writeCrossPlatformNoopExecutable(t, venvBin, "sherpa-onnx-cli")

	helperScript := filepath.Join(venvBin, "stdout_holder.py")
	pyBody := fmt.Sprintf(`import os, subprocess, sys, time
hold, started = %q, %q
pid = os.fork()
if pid == 0:
    os.setsid()
    holder = subprocess.Popen(
        [sys.executable, "-c",
         "import os, sys, time\nend = time.time() + 30\nwhile os.path.exists(sys.argv[1]) and time.time() < end:\n    time.sleep(0.05)\n",
         hold],
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
        start_new_session=True, stdin=subprocess.DEVNULL, stdout=1, stderr=subprocess.DEVNULL, close_fds=True,
    )
    with open(started, "w", encoding="utf-8") as fh:
        fh.write(str(holder.pid))
    os._exit(0)
os.waitpid(pid, 0)
while os.path.exists(hold):
    time.sleep(0.05)
`, holdFile, startedFile)
	if err := os.WriteFile(helperScript, []byte(pyBody), 0o600); err != nil {
		t.Fatalf("write stdout_holder.py: %v", err)
	}
	pyPath := filepath.Join(venvBin, "python")
	wrapper := fmt.Sprintf("#!/bin/sh\nexec %q %q \"$@\"\n", pyBin, helperScript)
	if err := os.WriteFile(pyPath, []byte(wrapper), 0o700); err != nil {
		t.Fatalf("write fake python wrapper: %v", err)
	}
}

func TestArbiterPythonHelperFiltersWindowsAppsStubs(t *testing.T) {
	t.Parallel()
	if !isWindowsAppsAliasPath(`C:\Users\Administrator\AppData\Local\Microsoft\WindowsApps\python3.exe`) {
		t.Fatal("expected WindowsApps python3.exe to be rejected as Store alias")
	}
	if isWindowsAppsAliasPath(`C:\Python312\python.exe`) {
		t.Fatal("expected real Python path not to match WindowsApps filter")
	}
	py := resolveArbiterTestPython3(t)
	if !validateRealPython3Executable(py) {
		t.Fatalf("resolved Python %q failed validation", py)
	}
}

func assertGrandchildDead(t *testing.T, pidFile string) {
	t.Helper()
	rawPID, readErr := os.ReadFile(pidFile)
	if readErr != nil {
		t.Fatalf("expected grandchild pid file %s to be written: %v", pidFile, readErr)
	}
	grandchildPID, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID)))
	if convErr != nil || grandchildPID <= 0 {
		t.Fatalf("invalid grandchild pid %q: %v", string(rawPID), convErr)
	}
	deadline := time.Now().Add(250 * time.Millisecond)
	for probePIDAlive(grandchildPID) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if probePIDAlive(grandchildPID) {
		t.Fatalf("grandchild pid %d survived probe termination", grandchildPID)
	}
}

func TestArbiterPythonProbeBoundsGrandchildPipeHold(t *testing.T) {
	t.Parallel()
	pyBin := resolveArbiterTestPython3(t)

	// Case 1: Hanging parent + 7.5s grandchild holding inherited pipes.
	// Separate cold Win11 startup from cancellation timing by waiting for the
	// grandchild to atomically publish its PID file before canceling ctx.
	t.Run("TimeoutWithGrandchildHoldingPipes", func(t *testing.T) {
		t.Parallel()
		pidFile := filepath.Join(t.TempDir(), "grandchild.pid")
		grandchildScript := `import os, sys, time
pid_file = sys.argv[1]
tmp = pid_file + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    fh.write(str(os.getpid()))
    fh.flush()
os.replace(tmp, pid_file)
time.sleep(7.5)
`
		parentScript := fmt.Sprintf(`import subprocess, sys, time
subprocess.Popen([sys.executable, "-c", %q, sys.argv[1]])
time.sleep(7.5)
`, grandchildScript)

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		errCh := make(chan error, 1)
		go func() {
			_, err := runBoundedProbeCommandContext(ctx, pyBin, "-c", parentScript, pidFile)
			errCh <- err
		}()

		startupDeadline := time.Now().Add(8 * time.Second)
		for {
			if _, statErr := os.Stat(pidFile); statErr == nil {
				break
			}
			select {
			case err := <-errCh:
				t.Fatalf("probe exited before grandchild wrote pid file: %v", err)
			default:
			}
			if time.Now().After(startupDeadline) {
				cancel()
				select {
				case <-errCh:
				case <-time.After(time.Second):
				}
				t.Fatalf("timed out waiting for grandchild pid file %s", pidFile)
			}
			time.Sleep(10 * time.Millisecond)
		}

		cancelStart := time.Now()
		cancel()
		err := <-errCh
		elapsed := time.Since(cancelStart)
		t.Logf("TimeoutWithGrandchildHoldingPipes cancel_elapsed=%v err=%v", elapsed, err)
		if err == nil {
			t.Fatalf("expected canceled probe with 7.5s grandchild pipe holder to fail, got nil in %v", elapsed)
		}
		if elapsed >= time.Second {
			t.Fatalf("probe took %v after cancel, want < 1s (grandchild pipe hold leaked past cancel/WaitDelay)", elapsed)
		}
		assertGrandchildDead(t, pidFile)
	})

	// Case 2: Direct child exits early while a 7.5s grandchild holds inherited
	// pipes open under the full default 5s arbiterPythonProbeTimeout.
	t.Run("ParentExitsWithGrandchildHoldingPipes", func(t *testing.T) {
		t.Parallel()
		pidFile := filepath.Join(t.TempDir(), "grandchild.pid")
		script := `import os, subprocess, sys
pid_file = sys.argv[1]
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(7.5)"])
tmp = pid_file + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    fh.write(str(child.pid))
    fh.flush()
os.replace(tmp, pid_file)
sys.exit(0)
`
		start := time.Now()
		_, err := runBoundedProbeCommand(arbiterPythonProbeTimeout, pyBin, "-c", script, pidFile)
		elapsed := time.Since(start)
		t.Logf("ParentExitsWithGrandchildHoldingPipes elapsed=%v err=%v", elapsed, err)
		if err == nil {
			t.Fatalf("expected probe with 7.5s grandchild pipe holder to fail, got nil in %v", elapsed)
		}
		if elapsed >= 1500*time.Millisecond {
			t.Fatalf("probe took %v under default 5s timeout, want < 1.5s", elapsed)
		}
		assertGrandchildDead(t, pidFile)
	})

	// Case 3: validateRealPython3Executable against a wrapper script whose
	// grandchild holds inherited pipes open for 7.5s under the default 5s timeout.
	t.Run("ValidateRealPython3Default5sWithGrandchildHoldingPipes", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		pidFile := filepath.Join(dir, "grandchild.pid")
		holderPy := filepath.Join(dir, "holder.py")
		holderBody := `import os, subprocess, sys
pid_file = sys.argv[1]
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(7.5)"])
tmp = pid_file + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    fh.write(str(child.pid))
    fh.flush()
os.replace(tmp, pid_file)
print("LINGER_PY3:3.12", flush=True)
`
		if err := os.WriteFile(holderPy, []byte(holderBody), 0o600); err != nil {
			t.Fatalf("write holder.py: %v", err)
		}
		var fakePy string
		if runtime.GOOS == "windows" {
			fakePy = filepath.Join(dir, "fake_python.cmd")
			body := fmt.Sprintf("@echo off\r\n\"%s\" \"%s\" \"%s\"\r\nexit /b 0\r\n", pyBin, holderPy, pidFile)
			if err := os.WriteFile(fakePy, []byte(body), 0o700); err != nil {
				t.Fatalf("write fake_python.cmd: %v", err)
			}
		} else {
			fakePy = filepath.Join(dir, "fake_python")
			body := fmt.Sprintf("#!/bin/sh\n%q %q %q\nexit 0\n", pyBin, holderPy, pidFile)
			if err := os.WriteFile(fakePy, []byte(body), 0o700); err != nil {
				t.Fatalf("write fake_python: %v", err)
			}
		}

		start := time.Now()
		ok := validateRealPython3Executable(fakePy)
		elapsed := time.Since(start)
		t.Logf("validateRealPython3Executable(%s) ok=%v elapsed=%v", filepath.Base(fakePy), ok, elapsed)
		if ok {
			t.Fatalf("expected validateRealPython3Executable to reject wrapper whose grandchild held pipes open")
		}
		if elapsed >= 1500*time.Millisecond {
			t.Fatalf("validateRealPython3Executable took %v, want < 1.5s under default 5s timeout", elapsed)
		}
		assertGrandchildDead(t, pidFile)
	})
}
