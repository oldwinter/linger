package kitfixture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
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
		body = fmt.Sprintf("#!/bin/sh\necho 'Python was not found' >&2\nexit %d\n", exitCode)
	} else {
		body = fmt.Sprintf("#!/bin/sh\ncat %q\n", outFile)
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
		body := fmt.Sprintf("@echo off\r\necho started>\"%s\"\r\nping -n 6 127.0.0.1 >nul\r\n", marker)
		if err := os.WriteFile(slowStub, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	} else {
		slowStub = filepath.Join(dir, "python3")
		body := fmt.Sprintf("#!/bin/sh\necho started > %q\nsleep 5\n", marker)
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

func TestProbePythonExecutableRejectsPython2UnderPythonOptimize(t *testing.T) {
	if strings.Contains(pythonProbeScript, "assert") {
		t.Fatalf("pythonProbeScript must not use assert (stripped by PYTHONOPTIMIZE=1): %q", pythonProbeScript)
	}

	python, err := discoverPythonExecutable(os.Getenv("PATH"), os.Getenv("PATHEXT"), runtime.GOOS)
	if err != nil {
		t.Skipf("no runnable python 3 available on host: %v", err)
	}

	// Simulate Python 2 sys.version_info under PYTHONOPTIMIZE=1 against the real probe snippet.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	py2Sim := "import sys; sys.version_info = (2, 7, 18); " + pythonProbeScript
	cmd := exec.CommandContext(ctx, python, "-c", py2Sim)
	cmd.Env = append(os.Environ(), "PYTHONOPTIMIZE=1")
	if runErr := process.Run(ctx, cmd, 250*time.Millisecond); runErr == nil {
		t.Fatal("expected pythonProbeScript to reject Python 2 even when PYTHONOPTIMIZE=1")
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

func TestResolvePythonExecutableCoalescesConcurrentProbesAndRetriesTransientFailures(t *testing.T) {
	t.Run("coalesces_concurrent_probes", func(t *testing.T) {
		cand := filepath.Join(t.TempDir(), "coalesce-python.exe")
		want := filepath.Join(t.TempDir(), "real-coalesced.exe")
		var calls atomic.Int32
		started := make(chan struct{}, 1)
		release := make(chan struct{})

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
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				results[idx], errs[idx] = resolvePythonExecutableWith(cand, probeFn)
			}(i)
		}
		<-started
		time.Sleep(25 * time.Millisecond)
		close(release)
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

		if got, err := resolvePythonExecutableWith(cand, probeFn); err == nil || got != "" {
			t.Fatalf("first call should fail transiently, got (%q, %v)", got, err)
		}
		if got, err := resolvePythonExecutableWith(cand, probeFn); err != nil || got != want {
			t.Fatalf("second call should retry and succeed, got (%q, %v)", got, err)
		}
		if got, err := resolvePythonExecutableWith(cand, probeFn); err != nil || got != want {
			t.Fatalf("third call should hit positive cache, got (%q, %v)", got, err)
		}
		if gotCalls := calls.Load(); gotCalls != 2 {
			t.Fatalf("expected exactly 2 probe calls (1 transient fail + 1 cached success), got %d", gotCalls)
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
