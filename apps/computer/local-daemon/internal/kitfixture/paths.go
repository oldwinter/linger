// Package kitfixture locates the real, external Kit for Daemon tests.
package kitfixture

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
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

const (
	pythonProbeTimeout        = 5 * time.Second
	maxPythonProbeOutputBytes = 16 * 1024
	// Explicit version check (immune to PYTHONOPTIMIZE=1 stripping assert) and
	// ASCII-escaped JSON output (immune to Windows ANSI codepage corruption).
	pythonProbeScript = "import json, sys; sys.exit(1) if sys.version_info[0] != 3 else print(json.dumps(sys.executable))"
)

var errPythonProbeOutputLimit = errors.New("python probe output exceeded limit")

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

type pythonProbeCall struct {
	done     chan struct{}
	resolved string
	err      error
}

var (
	resolvedPythonMu       sync.Mutex
	resolvedPythonCache    = make(map[string]string) // positive hits only; transient failures remain retryable
	resolvedPythonInFlight = make(map[string]*pythonProbeCall)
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
			// Skip empty and relative PATH entries so cwd changes never skew
			// candidate identity, caching, or executable resolution.
			if dir == "" || !filepath.IsAbs(dir) {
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

func pythonCandidateCacheKey(candidate string) string {
	clean := filepath.Clean(candidate)
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

// resolvePythonExecutable validates a candidate interpreter and resolves
// version-manager shims (such as mise or pyenv) to sys.executable while
// coalescing concurrent probes, caching verified positive hits, and leaving
// transient failures retryable.
func resolvePythonExecutable(candidate string) (string, bool) {
	resolved, err := resolvePythonExecutableWith(context.Background(), candidate, func(path string) (string, error) {
		return probePythonExecutable(path, pythonProbeTimeout)
	})
	return resolved, err == nil
}

func resolvePythonExecutableWith(ctx context.Context, candidate string, probeFn func(string) (string, error)) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	key := pythonCandidateCacheKey(candidate)

	resolvedPythonMu.Lock()
	if cached, ok := resolvedPythonCache[key]; ok {
		resolvedPythonMu.Unlock()
		return cached, nil
	}
	if inFlight, ok := resolvedPythonInFlight[key]; ok {
		resolvedPythonMu.Unlock()
		select {
		case <-inFlight.done:
			return inFlight.resolved, inFlight.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	call := &pythonProbeCall{done: make(chan struct{})}
	resolvedPythonInFlight[key] = call
	resolvedPythonMu.Unlock()

	var (
		resolved string
		err      error
		finished bool
	)
	defer func() {
		r := recover()
		if !finished && r != nil {
			err = fmt.Errorf("python probe panicked: %v", r)
		}
		resolvedPythonMu.Lock()
		call.resolved = resolved
		call.err = err
		if err == nil && finished {
			resolvedPythonCache[key] = resolved
		}
		delete(resolvedPythonInFlight, key)
		close(call.done)
		resolvedPythonMu.Unlock()
		if r != nil {
			panic(r)
		}
	}()

	resolved, err = probeFn(candidate)
	finished = true
	return resolved, err
}

type boundedProbeWriter struct {
	mu       sync.Mutex
	limit    int
	written  int
	capture  bool
	buf      bytes.Buffer
	overflow bool
	cancel   context.CancelFunc
}

func (w *boundedProbeWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.overflow {
		return len(p), nil
	}
	if w.written+len(p) > w.limit {
		w.overflow = true
		if w.cancel != nil {
			w.cancel()
		}
		return len(p), nil
	}
	w.written += len(p)
	if w.capture {
		_, _ = w.buf.Write(p)
	}
	return len(p), nil
}

func (w *boundedProbeWriter) exceeded() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.overflow
}

func (w *boundedProbeWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

func probePythonExecutable(candidate string, timeout time.Duration) (string, error) {
	timeoutCtx, timeoutCancel := context.WithTimeout(context.Background(), timeout)
	defer timeoutCancel()
	runCtx, runCancel := context.WithCancel(timeoutCtx)
	defer runCancel()

	stdout := &boundedProbeWriter{limit: maxPythonProbeOutputBytes, capture: true, cancel: runCancel}
	stderr := &boundedProbeWriter{limit: maxPythonProbeOutputBytes, capture: false, cancel: runCancel}

	cmd := exec.CommandContext(runCtx, candidate, "-c", pythonProbeScript)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	runErr := process.Run(runCtx, cmd, 250*time.Millisecond)
	if stdout.exceeded() || stderr.exceeded() {
		return "", errPythonProbeOutputLimit
	}
	if timeoutCtx.Err() != nil {
		return "", timeoutCtx.Err()
	}
	if runErr != nil {
		return "", runErr
	}

	trimmed := strings.TrimSpace(stdout.String())
	if trimmed == "" {
		return "", errors.New("python probe returned empty output")
	}
	var resolved string
	if err := json.Unmarshal([]byte(trimmed), &resolved); err != nil {
		return "", fmt.Errorf("python probe returned invalid JSON string: %w", err)
	}
	if resolved == "" || !filepath.IsAbs(resolved) {
		return "", fmt.Errorf("python probe returned non-absolute path %q", resolved)
	}
	info, statErr := os.Stat(resolved)
	if statErr != nil || !info.Mode().IsRegular() {
		return "", fmt.Errorf("python probe target %q is not a regular file", resolved)
	}
	return resolved, nil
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
