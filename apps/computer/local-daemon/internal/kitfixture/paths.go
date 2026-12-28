// Package kitfixture locates the real, external Kit for Daemon tests.
package kitfixture

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// Checkout optionally supplies a development Kit checkout or unpacked wheel.
var Checkout = flag.String("kit-checkout", "", "LocalModels Kit checkout or unpacked wheel")

const pythonProbeTimeout = 5 * time.Second

// Python locates the interpreter for tests that supply their own modules.
func Python(t testing.TB) string {
	t.Helper()
	if python := os.Getenv("LINGER_LOCALMODELS_DEV_PYTHON"); python != "" {
		return python
	}
	python, err := discoverPythonExecutable(os.Getenv("PATH"), os.Getenv("PATHEXT"), runtime.GOOS)
	if err != nil {
		t.Fatal(err)
	}
	return python
}

type resolvedPythonEntry struct {
	path string
	ok   bool
}

var (
	resolvedPythonMu    sync.Mutex
	resolvedPythonCache = make(map[string]resolvedPythonEntry)
)

func discoverPythonExecutable(pathEnv, pathExt, goos string) (string, error) {
	candidates := findPythonCandidates(pathEnv, pathExt, goos)
	for _, candidate := range candidates {
		if resolved, ok := resolvePythonExecutable(candidate); ok {
			return resolved, nil
		}
	}
	if len(candidates) == 0 {
		return "", fmt.Errorf("no python executable found in PATH")
	}
	return "", fmt.Errorf("no runnable python 3 executable found in PATH (tried %d candidates)", len(candidates))
}

func findPythonCandidates(pathEnv, pathExt, goos string) []string {
	names := []string{"python3", "python"}
	if goos == "windows" {
		names = []string{"python", "python3"}
	}
	dirs := filepath.SplitList(pathEnv)
	var exts []string
	if goos == "windows" {
		for _, rawExt := range strings.Split(pathExt, ";") {
			ext := strings.TrimSpace(rawExt)
			if ext == "" {
				continue
			}
			if !strings.HasPrefix(ext, ".") {
				ext = "." + ext
			}
			exts = append(exts, strings.ToLower(ext))
		}
		if len(exts) == 0 {
			exts = []string{".exe", ".cmd", ".bat", ".com"}
		}
	}

	seen := make(map[string]struct{})
	var candidates []string
	for _, name := range names {
		for _, rawDir := range dirs {
			dir := strings.TrimSpace(rawDir)
			if goos == "windows" {
				dir = strings.Trim(dir, "\"")
			}
			if dir == "" {
				continue
			}
			if goos == "windows" {
				for _, ext := range exts {
					cand := filepath.Join(dir, name+ext)
					info, err := os.Stat(cand)
					if err != nil || info.IsDir() {
						continue
					}
					key := strings.ToLower(filepath.Clean(cand))
					if _, dup := seen[key]; dup {
						continue
					}
					seen[key] = struct{}{}
					candidates = append(candidates, cand)
				}
				continue
			}
			cand := filepath.Join(dir, name)
			info, err := os.Stat(cand)
			if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
				continue
			}
			key := filepath.Clean(cand)
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			candidates = append(candidates, cand)
		}
	}
	return candidates
}

// resolvePythonExecutable validates a candidate interpreter and resolves
// version-manager shims (such as mise or pyenv) to sys.executable once per
// process while rejecting non-working stubs (such as the Windows Store alias).
func resolvePythonExecutable(candidate string) (string, bool) {
	resolvedPythonMu.Lock()
	if cached, ok := resolvedPythonCache[candidate]; ok {
		resolvedPythonMu.Unlock()
		return cached.path, cached.ok
	}
	resolvedPythonMu.Unlock()

	resolved, ok := probePythonExecutable(candidate, pythonProbeTimeout)

	resolvedPythonMu.Lock()
	resolvedPythonCache[candidate] = resolvedPythonEntry{path: resolved, ok: ok}
	resolvedPythonMu.Unlock()
	return resolved, ok
}

func probePythonExecutable(candidate string, timeout time.Duration) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, candidate, "-c", "import sys; assert sys.version_info[0] >= 3; print(sys.executable)")
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	if err := process.Run(ctx, cmd, 250*time.Millisecond); err != nil {
		return "", false
	}
	trimmed := strings.TrimSpace(stdout.String())
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return "", false
	}
	info, statErr := os.Stat(trimmed)
	if statErr != nil || !info.Mode().IsRegular() {
		return "", false
	}
	return trimmed, true
}

// Activate installs the native adapter for a single non-parallel test.
func Activate(t testing.TB, prepare func(context.Context, string, string) (*kitpolicy.Prepared, error)) {
	t.Helper()
	python, module := Paths(t)
	kit, err := prepare(t.Context(), python, module)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(kitpolicy.Snapshot().Activate)
	kit.Activate()
}

// Paths resolves the Kit only for tests that need its native module.
func Paths(t testing.TB) (string, string) {
	t.Helper()
	python := Python(t)
	module := *Checkout
	if module == "" {
		module = os.Getenv("LINGER_LOCALMODELS_DEV_MODULE_DIR")
	}
	if module == "" {
		fixtureDir := kitfixtureDir()
		sibling := filepath.Join(fixtureDir, "../../../../../../simplex-localmodels")
		if _, err := os.Stat(sibling); err == nil && os.Getenv("GITHUB_ACTIONS") != "true" {
			module = sibling
		} else {
			pinnedOnce.Do(func() {
				pinnedModule, pinnedErr = preparePinned(python, filepath.Join(fixtureDir, "prepare.py"))
			})
			if pinnedErr != nil {
				t.Fatal(pinnedErr)
			}
			module = pinnedModule
		}
	}
	module, err := filepath.Abs(module)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(module, "localmodels", "inference.py")); err != nil {
		t.Fatalf("provide a native inference Kit with -kit-checkout or LINGER_LOCALMODELS_DEV_MODULE_DIR, or update the Desktop pin: %v", err)
	}
	return python, module
}

func kitfixtureDir() string {
	_, file, _, _ := runtime.Caller(0)
	if filepath.IsAbs(file) {
		return filepath.Dir(file)
	}
	wd, err := os.Getwd()
	if err == nil {
		for dir := wd; ; dir = filepath.Dir(dir) {
			candidate := filepath.Join(dir, "internal", "kitfixture")
			if _, statErr := os.Stat(filepath.Join(candidate, "prepare.py")); statErr == nil {
				return candidate
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
		}
	}
	return filepath.Dir(file)
}

var (
	pinnedOnce   sync.Once
	pinnedModule string
	pinnedErr    error
)

func preparePinned(python, script string) (string, error) {
	cache := os.Getenv("RUNNER_TEMP")
	if cache == "" {
		var err error
		cache, err = os.UserCacheDir()
		if err != nil {
			return "", err
		}
	}
	cache = filepath.Join(cache, "linger-kitfixture")
	if err := privatefs.EnsureDir(cache); err != nil {
		return "", err
	}
	// Go runs multiple test binaries in parallel. Download and unpack once per pin.
	for {
		lock, acquired, err := privatefs.AcquireLock(filepath.Join(cache, "prepare.lock"))
		if err != nil {
			return "", err
		}
		if acquired {
			defer privatefs.ReleaseLock(lock)
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	cmd := exec.Command(python, "-I", "-B", script, cache)
	process.HideWindow(cmd)
	cmd.Stderr = os.Stderr
	output, err := cmd.Output()
	return strings.TrimSpace(string(output)), err
}
