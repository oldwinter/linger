package multimodal

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

const arbiterPythonProbeScript = "import sys; print(f'LINGER_PY3:{sys.version_info[0]}.{sys.version_info[1]}')"

var (
	arbiterTestPythonOnce sync.Once
	arbiterTestPythonPath string
)

func isWindowsAppsAliasPath(candidate string) bool {
	normalized := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(candidate)), "\\", "/")
	return strings.Contains(normalized, "/microsoft/windowsapps/")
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
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, trimmed, "-c", arbiterPythonProbeScript).Output()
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
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, bin, args...).Output()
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
