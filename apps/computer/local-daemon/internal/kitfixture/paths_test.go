package kitfixture

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func writeFakePythonStub(t *testing.T, dir, baseName, targetPath string, exitCode int) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		p := filepath.Join(dir, baseName+".cmd")
		var body string
		if exitCode != 0 {
			body = fmt.Sprintf("@echo off\r\necho Python was not found >&2\r\nexit /b %d\r\n", exitCode)
		} else {
			body = fmt.Sprintf("@echo off\r\necho %s\r\n", targetPath)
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
		body = fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' %q\n", targetPath)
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
	got, err := discoverPythonExecutable(pathEnv, os.Getenv("PATHEXT"), runtime.GOOS)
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
	baseName := "python3"
	if runtime.GOOS == "windows" {
		baseName = "python"
	}

	writeFakePythonStub(t, badOutDir, baseName, "relative/not-abs", 0)
	writeFakePythonStub(t, missingTargetDir, baseName, filepath.Join(t.TempDir(), "does-not-exist"), 0)

	pathEnv := badOutDir + string(os.PathListSeparator) + missingTargetDir
	if got, err := discoverPythonExecutable(pathEnv, os.Getenv("PATHEXT"), runtime.GOOS); err == nil {
		t.Fatalf("expected error when no candidate returns a valid executable, got %q", got)
	}
}

func TestProbePythonExecutableRespectsTimeout(t *testing.T) {
	dir := t.TempDir()
	var slowStub string
	if runtime.GOOS == "windows" {
		slowStub = filepath.Join(dir, "python.cmd")
		body := "@echo off\r\nping -n 6 127.0.0.1 >nul\r\n"
		if err := os.WriteFile(slowStub, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	} else {
		slowStub = filepath.Join(dir, "python3")
		body := "#!/bin/sh\nsleep 5\n"
		if err := os.WriteFile(slowStub, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	start := time.Now()
	resolved, ok := probePythonExecutable(slowStub, 200*time.Millisecond)
	elapsed := time.Since(start)
	if ok || resolved != "" {
		t.Fatalf("timed-out probe should fail, got (%q, %v)", resolved, ok)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("probePythonExecutable took too long to time out: %v", elapsed)
	}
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
	t.Setenv("PATH", stubDir+string(os.PathListSeparator)+goodDir)

	if got := Python(t); !strings.EqualFold(got, realBin) {
		t.Fatalf("Python(t) = %q, want %q", got, realBin)
	}
}
