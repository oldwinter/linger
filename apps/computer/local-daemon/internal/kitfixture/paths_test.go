package kitfixture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const testWindowsPATHEXT = ".COM;.EXE;.BAT;.CMD"

func writeFakePythonStub(t *testing.T, dir, baseName, targetPath string, exitCode int) string {
	t.Helper()
	var payload []byte
	if exitCode == 0 {
		encoded, err := json.Marshal(targetPath)
		if err != nil {
			t.Fatalf("marshal targetPath: %v", err)
		}
		payload = append(encoded, '\n')
	}
	return writeFakePythonRawStub(t, dir, baseName, payload, exitCode)
}

func writeFakePythonRawStub(t *testing.T, dir, baseName string, rawStdout []byte, exitCode int) string {
	t.Helper()
	outFile := filepath.Join(dir, baseName+".stdout.txt")
	if exitCode == 0 {
		if err := os.WriteFile(outFile, rawStdout, 0o600); err != nil {
			t.Fatalf("write stub stdout %s: %v", outFile, err)
		}
	}
	if runtime.GOOS == "windows" {
		p := filepath.Join(dir, baseName+".cmd")
		var body string
		if exitCode != 0 {
			body = fmt.Sprintf("@echo off\r\necho Python was not found >&2\r\nexit /b %d\r\n", exitCode)
		} else {
			body = fmt.Sprintf("@echo off\r\ntype \"%%~dp0%s.stdout.txt\"\r\n", baseName)
		}
		if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
			t.Fatalf("write stub %s: %v", p, err)
		}
		return p
	}
	p := filepath.Join(dir, baseName)
	var body string
	if exitCode != 0 {
		body = fmt.Sprintf("#!/bin/sh\nprintf 'Python was not found\\n' >&2\nexit %d\n", exitCode)
	} else {
		// Use POSIX shell builtins only (no external `cat`) so stubs still work
		// when tests narrow PATH to temp directories without /bin or /usr/bin.
		body = fmt.Sprintf("#!/bin/sh\nwhile IFS= read -r line || [ -n \"$line\" ]; do\n  printf '%%s\\n' \"$line\"\ndone < %q\n", outFile)
	}
	if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
		t.Fatalf("write stub %s: %v", p, err)
	}
	return p
}

func TestDiscoverPythonExecutableSkipsExit9009StubAndFallsBack(t *testing.T) {
	stubDir := t.TempDir()
	goodDir := t.TempDir()

	realBin := filepath.Join(goodDir, "real-python.bin")
	if err := os.WriteFile(realBin, []byte("python"), 0o700); err != nil {
		t.Fatal(err)
	}

	baseName := "python3"
	if runtime.GOOS == "windows" {
		baseName = "python"
	}
	stubPath := writeFakePythonStub(t, stubDir, baseName, "", 9009)
	writeFakePythonStub(t, goodDir, baseName, realBin, 0)

	if resolved, ok := resolvePythonExecutable(stubPath); ok || resolved != "" {
		t.Fatalf("exit-9009 stub should be rejected, got (%q, %v)", resolved, ok)
	}

	pathEnv := stubDir + string(os.PathListSeparator) + goodDir
	got, err := discoverPythonExecutable(pathEnv, testWindowsPATHEXT, runtime.GOOS)
	if err != nil {
		t.Fatalf("discoverPythonExecutable failed: %v", err)
	}
	if got != realBin {
		t.Fatalf("got %q, want %q", got, realBin)
	}
}

func TestDiscoverPythonExecutableRejectsBadOutputAndAllBrokenCandidates(t *testing.T) {
	badOutDir := t.TempDir()
	missingTargetDir := t.TempDir()
	invalidJSONDir := t.TempDir()
	baseName := "python3"
	if runtime.GOOS == "windows" {
		baseName = "python"
	}

	writeFakePythonStub(t, badOutDir, baseName, "relative/not-abs", 0)
	writeFakePythonStub(t, missingTargetDir, baseName, filepath.Join(t.TempDir(), "does-not-exist"), 0)
	writeFakePythonRawStub(t, invalidJSONDir, baseName, []byte("not-valid-json\n"), 0)

	pathEnv := strings.Join([]string{badOutDir, missingTargetDir, invalidJSONDir}, string(os.PathListSeparator))
	if got, err := discoverPythonExecutable(pathEnv, testWindowsPATHEXT, runtime.GOOS); err == nil {
		t.Fatalf("expected error when no candidate returns a valid executable, got %q", got)
	}
}

func TestProbePythonExecutableRespectsTimeoutWithStartupMarker(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "started.marker")
	var slowStub string
	if runtime.GOOS == "windows" {
		slowStub = filepath.Join(dir, "python.cmd")
		// Use %~dp0 so marker path stays immune to non-UTF-8 Windows ANSI codepages.
		body := "@echo off\r\necho started>\"%~dp0started.marker\"\r\nping -n 6 127.0.0.1 >nul\r\n"
		if err := os.WriteFile(slowStub, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	} else {
		slowStub = filepath.Join(dir, "python3")
		sleepBin, lookErr := exec.LookPath("sleep")
		if lookErr != nil {
			sleepBin = "/bin/sleep"
		}
		body := fmt.Sprintf("#!/bin/sh\nprintf 'started\\n' > %q\nexec %q 5\n", marker, sleepBin)
		if err := os.WriteFile(slowStub, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	start := time.Now()
	resolved, err := probePythonExecutable(slowStub, 500*time.Millisecond)
	elapsed := time.Since(start)
	if err == nil || resolved != "" {
		t.Fatalf("timed-out probe should fail, got (%q, %v)", resolved, err)
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}
	if _, statErr := os.Stat(marker); statErr != nil {
		t.Fatalf("timeout test stub did not start (missing marker %s): %v", marker, statErr)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("probePythonExecutable took too long to time out: %v", elapsed)
	}
}

// findHostPython3Independently locates a runnable Python 3 binary on PATH
// without calling kitfixture's discoverPythonExecutable / resolvePythonExecutable.
func findHostPython3Independently() string {
	names := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		names = []string{"python.exe", "python3.exe"}
	}
	for _, name := range names {
		for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
			dir = strings.Trim(strings.TrimSpace(dir), "\"")
			if dir == "" || !filepath.IsAbs(dir) {
				continue
			}
			cand := filepath.Join(dir, name)
			info, err := os.Stat(cand)
			if err != nil || info.IsDir() {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			cmd := exec.CommandContext(ctx, cand, "-c", "import sys; print(sys.version_info[0])")
			out, runErr := cmd.Output()
			cancel()
			if runErr == nil && strings.TrimSpace(string(out)) == "3" {
				return cand
			}
		}
	}
	return ""
}

func isBareExitCode1ForTest(err error) bool {
	if err == nil || errors.Unwrap(err) != nil {
		return false
	}
	if reflect.TypeOf(err) != reflect.TypeOf((*exec.ExitError)(nil)) {
		return false
	}
	var exitErr *exec.ExitError
	return errors.As(err, &exitErr) && exitErr.ExitCode() == 1
}

func TestProbePythonExecutableRejectsPython2UnderPythonOptimize(t *testing.T) {
	if strings.Contains(pythonProbeScript, "assert") {
		t.Fatalf("pythonProbeScript must not use assert (stripped by PYTHONOPTIMIZE=1): %q", pythonProbeScript)
	}

	python := findHostPython3Independently()
	if python == "" {
		t.Skip("no runnable python 3 available on host PATH")
	}

	// Simulate Python 2 sys.version_info under PYTHONOPTIMIZE=1 against the real probe snippet
	// and assert a bare *exec.ExitError with exit code 1 (not a joined cleanup/launch error).
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	py2Sim := "import sys; sys.version_info = (2, 7, 18); " + pythonProbeScript
	cmd := exec.CommandContext(ctx, python, "-c", py2Sim)
	cmd.Env = append(os.Environ(), "PYTHONOPTIMIZE=1")
	runErr := process.Run(ctx, cmd, 250*time.Millisecond)
	if !isBareExitCode1ForTest(runErr) {
		t.Fatalf("expected bare exit code 1 rejecting Python 2 under PYTHONOPTIMIZE=1, got %T %v", runErr, runErr)
	}
	// Counter-example: a joined error containing exit 1 must NOT pass bare-exit-1 classification.
	if isBareExitCode1ForTest(errors.Join(runErr, errors.New("cleanup unconfirmed"))) {
		t.Fatal("joined error wrapping exit 1 must not be treated as a bare exit 1")
	}

	// Real Python 3 must still pass with PYTHONOPTIMIZE=1.
	t.Setenv("PYTHONOPTIMIZE", "1")
	got, probeErr := probePythonExecutable(python, pythonProbeTimeout)
	if probeErr != nil || got == "" {
		t.Fatalf("real Python 3 should pass under PYTHONOPTIMIZE=1, got (%q, %v)", got, probeErr)
	}
}

func TestProbePythonExecutableHandlesNonASCIIAndSpacePathViaASCIIJSON(t *testing.T) {
	unicodeDir := filepath.Join(t.TempDir(), "\u6d4b\u8bd5 dir")
	if err := os.MkdirAll(unicodeDir, 0o700); err != nil {
		t.Fatalf("mkdir unicode dir: %v", err)
	}
	target := filepath.Join(unicodeDir, "python-real.bin")
	if err := os.WriteFile(target, []byte("python"), 0o700); err != nil {
		t.Fatalf("write target: %v", err)
	}

	// Emit pure ASCII JSON with \uXXXX escapes identical to Python's json.dumps(ensure_ascii=True).
	asciiEscaped := strings.ReplaceAll(target, `\`, `\\`)
	asciiEscaped = strings.ReplaceAll(asciiEscaped, "\u6d4b", `\u6d4b`)
	asciiEscaped = strings.ReplaceAll(asciiEscaped, "\u8bd5", `\u8bd5`)
	rawJSON := []byte(`"` + asciiEscaped + `"` + "\n")

	stubDir := t.TempDir()
	baseName := "python3"
	if runtime.GOOS == "windows" {
		baseName = "python"
	}
	stubPath := writeFakePythonRawStub(t, stubDir, baseName, rawJSON, 0)

	got, err := probePythonExecutable(stubPath, pythonProbeTimeout)
	if err != nil {
		t.Fatalf("probePythonExecutable failed on non-ASCII JSON path: %v", err)
	}
	if got != target {
		t.Fatalf("got %q, want %q", got, target)
	}
}

func TestProbePythonExecutableRejectsBoundedStdoutOverflow(t *testing.T) {
	dir := t.TempDir()
	baseName := "python3"
	if runtime.GOOS == "windows" {
		baseName = "python"
	}
	oversized := []byte(strings.Repeat("x", maxPythonProbeOutputBytes+4096) + "\n")
	stubPath := writeFakePythonRawStub(t, dir, baseName, oversized, 0)

	got, err := probePythonExecutable(stubPath, pythonProbeTimeout)
	if !errors.Is(err, errPythonProbeOutputLimit) || got != "" {
		t.Fatalf("expected errPythonProbeOutputLimit, got (%q, %v)", got, err)
	}
}

func TestFindPythonCandidatesSkipsRelativePathEntries(t *testing.T) {
	base := t.TempDir()
	relSub := filepath.Join(base, "relbin")
	if err := os.MkdirAll(relSub, 0o700); err != nil {
		t.Fatal(err)
	}
	baseName := "python3"
	if runtime.GOOS == "windows" {
		baseName = "python"
	}
	writeFakePythonStub(t, base, baseName, filepath.Join(base, "x.bin"), 0)
	writeFakePythonStub(t, relSub, baseName, filepath.Join(relSub, "x.bin"), 0)

	t.Chdir(base)
	relPathEnv := strings.Join([]string{".", "relbin", filepath.Join(".", "relbin")}, string(os.PathListSeparator))
	if cands := findPythonCandidates(relPathEnv, testWindowsPATHEXT, runtime.GOOS); len(cands) != 0 {
		t.Fatalf("relative PATH entries must be skipped, got %v", cands)
	}
}

type doneObservingContext struct {
	context.Context
	once     sync.Once
	observed chan struct{}
}

func newDoneObservingContext(parent context.Context) *doneObservingContext {
	return &doneObservingContext{
		Context:  parent,
		observed: make(chan struct{}),
	}
}

func (c *doneObservingContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.observed) })
	return c.Context.Done()
}

func TestResolvePythonExecutableCoalescesConcurrentProbesAndRetriesTransientFailures(t *testing.T) {
	t.Run("coalesces_concurrent_probes", func(t *testing.T) {
		cand := filepath.Join(t.TempDir(), "coalesce-python.exe")
		want := filepath.Join(t.TempDir(), "real-coalesced.exe")
		var calls atomic.Int32
		started := make(chan struct{}, 1)
		release := make(chan struct{})
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unblock()

		probeFn := func(string) (string, error) {
			if calls.Add(1) == 1 {
				started <- struct{}{}
			}
			<-release
			return want, nil
		}

		const workers = 16
		var wg sync.WaitGroup
		results := make([]string, workers)
		errs := make([]error, workers)
		// Launch leader first, then wait deterministically until all 15 waiters
		// have entered the inFlight select via doneObservingContext.
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[0], errs[0] = resolvePythonExecutableWith(context.Background(), cand, probeFn)
		}()
		<-started

		waiterCtxs := make([]*doneObservingContext, workers-1)
		for i := 1; i < workers; i++ {
			obs := newDoneObservingContext(context.Background())
			waiterCtxs[i-1] = obs
			wg.Add(1)
			go func(idx int, wCtx context.Context) {
				defer wg.Done()
				results[idx], errs[idx] = resolvePythonExecutableWith(wCtx, cand, probeFn)
			}(i, obs)
		}
		for _, obs := range waiterCtxs {
			<-obs.observed
		}
		unblock()
		wg.Wait()

		if gotCalls := calls.Load(); gotCalls != 1 {
			t.Fatalf("expected 1 coalesced probe call, got %d", gotCalls)
		}
		for i := range workers {
			if errs[i] != nil || results[i] != want {
				t.Fatalf("worker %d got (%q, %v), want (%q, nil)", i, results[i], errs[i], want)
			}
		}
	})

	t.Run("transient_failure_is_not_permanently_cached", func(t *testing.T) {
		cand := filepath.Join(t.TempDir(), "retry-python.exe")
		want := filepath.Join(t.TempDir(), "real-retried.exe")
		var calls atomic.Int32

		probeFn := func(string) (string, error) {
			if calls.Add(1) == 1 {
				return "", errors.New("transient startup failure")
			}
			return want, nil
		}

		if got, err := resolvePythonExecutableWith(context.Background(), cand, probeFn); err == nil || got != "" {
			t.Fatalf("first call should fail transiently, got (%q, %v)", got, err)
		}
		if got, err := resolvePythonExecutableWith(context.Background(), cand, probeFn); err != nil || got != want {
			t.Fatalf("second call should retry and succeed, got (%q, %v)", got, err)
		}
		if got, err := resolvePythonExecutableWith(context.Background(), cand, probeFn); err != nil || got != want {
			t.Fatalf("third call should hit positive cache, got (%q, %v)", got, err)
		}
		if gotCalls := calls.Load(); gotCalls != 2 {
			t.Fatalf("expected exactly 2 probe calls (1 transient fail + 1 cached success), got %d", gotCalls)
		}
	})

	t.Run("panic_cleans_up_inflight_and_unblocks_waiters", func(t *testing.T) {
		cand := filepath.Join(t.TempDir(), "panic-python.exe")
		want := filepath.Join(t.TempDir(), "recovered-python.exe")
		started := make(chan struct{})
		releasePanic := make(chan struct{})
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(releasePanic) }) }
		defer unblock()
		leaderDone := make(chan any, 1)

		go func() {
			defer func() {
				leaderDone <- recover()
			}()
			_, _ = resolvePythonExecutableWith(context.Background(), cand, func(string) (string, error) {
				close(started)
				<-releasePanic
				panic("simulated probe crash")
			})
		}()
		<-started

		waiterObs := newDoneObservingContext(context.Background())
		waiterErr := make(chan error, 1)
		go func() {
			_, err := resolvePythonExecutableWith(waiterObs, cand, func(string) (string, error) {
				return want, nil
			})
			waiterErr <- err
		}()
		<-waiterObs.observed
		unblock()

		if rec := <-leaderDone; rec == nil {
			t.Fatal("expected leader panic to propagate")
		}
		select {
		case err := <-waiterErr:
			if err == nil {
				t.Fatal("expected waiter to receive panic error, got nil")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("waiter deadlocked after leader panicked")
		}

		// Subsequent probe must not see stale in-flight entry and must succeed cleanly.
		got, err := resolvePythonExecutableWith(context.Background(), cand, func(string) (string, error) {
			return want, nil
		})
		if err != nil || got != want {
			t.Fatalf("post-panic retry got (%q, %v), want (%q, nil)", got, err, want)
		}
	})

	t.Run("waiter_context_cancel_unblocks_without_canceling_shared_probe", func(t *testing.T) {
		cand := filepath.Join(t.TempDir(), "waiter-cancel-python.exe")
		want := filepath.Join(t.TempDir(), "shared-probe-python.exe")
		started := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unblock()
		leaderRes := make(chan struct {
			got string
			err error
		}, 1)

		go func() {
			got, err := resolvePythonExecutableWith(context.Background(), cand, func(string) (string, error) {
				close(started)
				<-release
				return want, nil
			})
			leaderRes <- struct {
				got string
				err error
			}{got, err}
		}()
		<-started

		waiterCtx, cancel := context.WithCancel(context.Background())
		defer cancel()
		waiterObs := newDoneObservingContext(waiterCtx)
		waiterDone := make(chan error, 1)
		go func() {
			_, err := resolvePythonExecutableWith(waiterObs, cand, func(string) (string, error) {
				t.Error("waiter must coalesce onto in-flight probe, not start a new one")
				return "", nil
			})
			waiterDone <- err
		}()
		<-waiterObs.observed
		cancel()

		select {
		case err := <-waiterDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("expected context.Canceled for canceled waiter, got %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("canceled waiter did not unblock promptly")
		}

		unblock()
		res := <-leaderRes
		if res.err != nil || res.got != want {
			t.Fatalf("shared leader probe failed after waiter canceled: (%q, %v)", res.got, res.err)
		}
	})
}

func TestPythonEnvOverrideTakesPrecedence(t *testing.T) {
	override := filepath.Join(t.TempDir(), "custom-python")
	t.Setenv("LINGER_LOCALMODELS_DEV_PYTHON", override)
	t.Setenv("PATH", "")

	if got := Python(t); got != override {
		t.Fatalf("Python(t) = %q, want explicit override %q", got, override)
	}
}

func TestPythonFallsBackPastBrokenFirstPathEntry(t *testing.T) {
	stubDir := t.TempDir()
	goodDir := t.TempDir()
	realBin := filepath.Join(goodDir, "real-python-env.bin")
	if err := os.WriteFile(realBin, []byte("python"), 0o700); err != nil {
		t.Fatal(err)
	}
	baseName := "python3"
	if runtime.GOOS == "windows" {
		baseName = "python"
	}
	writeFakePythonStub(t, stubDir, baseName, "", 9009)
	writeFakePythonStub(t, goodDir, baseName, realBin, 0)

	t.Setenv("LINGER_LOCALMODELS_DEV_PYTHON", "")
	t.Setenv("PATHEXT", testWindowsPATHEXT)
	t.Setenv("PATH", stubDir+string(os.PathListSeparator)+goodDir)

	if got := Python(t); !strings.EqualFold(got, realBin) {
		t.Fatalf("Python(t) = %q, want %q", got, realBin)
	}
}
