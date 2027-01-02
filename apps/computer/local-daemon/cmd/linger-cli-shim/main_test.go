package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

func seedVersionedDaemon(t *testing.T, installDir, dirName string) string {
	t.Helper()
	versionDir := filepath.Join(installDir, dirName)
	daemonDir := filepath.Join(versionDir, "resources", "computer")
	if err := os.MkdirAll(daemonDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(versionDir, "LingerX.exe"), []byte("MZ-app-"+dirName), 0o755); err != nil {
		t.Fatal(err)
	}
	daemonExe := filepath.Join(daemonDir, "linger-computer-daemon.exe")
	if err := os.WriteFile(daemonExe, []byte("MZ-daemon-"+dirName), 0o755); err != nil {
		t.Fatal(err)
	}
	return daemonExe
}

func seedFlatDaemon(t *testing.T, installDir string) string {
	t.Helper()
	daemonDir := filepath.Join(installDir, "resources", "computer")
	if err := os.MkdirAll(daemonDir, 0o755); err != nil {
		t.Fatal(err)
	}
	daemonExe := filepath.Join(daemonDir, "linger-computer-daemon.exe")
	if err := os.WriteFile(daemonExe, []byte("MZ-daemon-flat"), 0o755); err != nil {
		t.Fatal(err)
	}
	return daemonExe
}

func seedShimExe(t *testing.T, installDir string) string {
	t.Helper()
	binDir := filepath.Join(installDir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	shimExe := filepath.Join(binDir, "linger-cli.exe")
	if err := os.WriteFile(shimExe, []byte("MZ-cli-shim"), 0o755); err != nil {
		t.Fatal(err)
	}
	return shimExe
}

func TestResolveCliDaemonMatchesGuiLauncherPolicyAcrossWhitespaceAndSemverOrder(t *testing.T) {
	t.Run("valid schema 1 pointer with arbitrary JSON whitespace selects app-0.2.9 over 0.2.10", func(t *testing.T) {
		installDir := t.TempDir()
		shimExe := seedShimExe(t, installDir)
		d8 := seedVersionedDaemon(t, installDir, "app-0.2.8")
		d9 := seedVersionedDaemon(t, installDir, "app-0.2.9")
		d10 := seedVersionedDaemon(t, installDir, "app-0.2.10")
		// Reformatted JSON with spaces around colon and newlines (Finding 9 regression).
		pointer := "{\n  \"schema\" : 1 ,\n  \"version\" : \"0.2.9\" ,\n  \"dir\" : \"app-0.2.9\"\n}\n"
		if err := os.WriteFile(filepath.Join(installDir, "current.json"), []byte(pointer), 0o600); err != nil {
			t.Fatal(err)
		}

		cands, err := resolveCliDaemonCandidates(shimExe, defaultCliValidationDeps())
		if err != nil {
			t.Fatalf("resolveCliDaemonCandidates failed: %v", err)
		}
		if !slices.Equal(cands, []string{d9, d10, d8}) {
			t.Fatalf("candidates = %v, want [%s, %s, %s]", cands, d9, d10, d8)
		}
	})

	t.Run("missing pointer and no flat daemon selects highest SemVer app-0.2.10 regardless of dir order", func(t *testing.T) {
		installDir := t.TempDir()
		shimExe := seedShimExe(t, installDir)
		// Create app-0.2.10 before app-0.2.9 (Finding 9 regression).
		d10 := seedVersionedDaemon(t, installDir, "app-0.2.10")
		d9 := seedVersionedDaemon(t, installDir, "app-0.2.9")

		cands, err := resolveCliDaemonCandidates(shimExe, defaultCliValidationDeps())
		if err != nil {
			t.Fatalf("resolveCliDaemonCandidates failed: %v", err)
		}
		if !slices.Equal(cands, []string{d10, d9}) {
			t.Fatalf("candidates = %v, want [%s, %s]", cands, d10, d9)
		}
	})

	t.Run("missing pointer with flat daemon prefers flat daemon over orphan app-*", func(t *testing.T) {
		installDir := t.TempDir()
		shimExe := seedShimExe(t, installDir)
		flat := seedFlatDaemon(t, installDir)
		d9 := seedVersionedDaemon(t, installDir, "app-0.2.9")

		cands, err := resolveCliDaemonCandidates(shimExe, defaultCliValidationDeps())
		if err != nil {
			t.Fatalf("resolveCliDaemonCandidates failed: %v", err)
		}
		if !slices.Equal(cands, []string{flat, d9}) {
			t.Fatalf("candidates = %v, want [%s, %s]", cands, flat, d9)
		}
	})

	t.Run("invalid schema 10 or traversal pointer falls back to highest SemVer app-*", func(t *testing.T) {
		for _, payload := range []string{
			`{"schema":10,"version":"0.2.8","dir":"app-0.2.8"}`,
			`{"schema":1,"version":"0.2.9","dir":"../evil"}`,
		} {
			installDir := t.TempDir()
			shimExe := seedShimExe(t, installDir)
			d8 := seedVersionedDaemon(t, installDir, "app-0.2.8")
			d10 := seedVersionedDaemon(t, installDir, "app-0.2.10")
			d9 := seedVersionedDaemon(t, installDir, "app-0.2.9")
			if err := os.WriteFile(filepath.Join(installDir, "current.json"), []byte(payload), 0o600); err != nil {
				t.Fatal(err)
			}

			cands, err := resolveCliDaemonCandidates(shimExe, defaultCliValidationDeps())
			if err != nil {
				t.Fatalf("resolveCliDaemonCandidates(%s) failed: %v", payload, err)
			}
			if !slices.Equal(cands, []string{d10, d9, d8}) {
				t.Fatalf("payload %s -> candidates = %v, want [%s, %s, %s]", payload, cands, d10, d9, d8)
			}
		}
	})
}

func TestResolveCliDaemonEnforcesReparseContainment(t *testing.T) {
	t.Run("rejects unsafe bin or installDir", func(t *testing.T) {
		installDir := t.TempDir()
		shimExe := seedShimExe(t, installDir)
		seedVersionedDaemon(t, installDir, "app-0.2.9")

		deps := defaultCliValidationDeps()
		deps.isDirNoReparse = func(p string) bool {
			return filepath.Clean(p) != filepath.Clean(filepath.Join(installDir, "bin"))
		}
		if _, err := resolveCliDaemonCandidates(shimExe, deps); err == nil {
			t.Fatal("expected unsafe bin directory to be rejected")
		}

		deps.isDirNoReparse = func(p string) bool {
			return filepath.Clean(p) != filepath.Clean(installDir)
		}
		if _, err := resolveCliDaemonCandidates(shimExe, deps); err == nil {
			t.Fatal("expected unsafe install directory to be rejected")
		}
	})

	t.Run("skips symlinked current.json and symlinked version directory", func(t *testing.T) {
		installDir := t.TempDir()
		shimExe := seedShimExe(t, installDir)
		d8 := seedVersionedDaemon(t, installDir, "app-0.2.8")

		outside := t.TempDir()
		outsideVersion := seedVersionedDaemon(t, outside, "app-0.2.10")
		outsidePointer := filepath.Join(outside, "current.json")
		if err := os.WriteFile(outsidePointer, []byte(`{"schema":1,"version":"0.2.10","dir":"app-0.2.10"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Dir(filepath.Dir(filepath.Dir(outsideVersion))), filepath.Join(installDir, "app-0.2.10")); err != nil {
			t.Skipf("symlink creation unavailable on host: %v", err)
		}
		if err := os.Symlink(outsidePointer, filepath.Join(installDir, "current.json")); err != nil {
			t.Skipf("file symlink creation unavailable on host: %v", err)
		}

		cands, err := resolveCliDaemonCandidates(shimExe, defaultCliValidationDeps())
		if err != nil {
			t.Fatalf("expected fallback to valid app-0.2.8, got error: %v", err)
		}
		if !slices.Equal(cands, []string{d8}) {
			t.Fatalf("candidates = %v, want only non-symlink [%s]", cands, d8)
		}
	})
}

func TestRunCliShimForwardsArgsAndExitCode(t *testing.T) {
	installDir := t.TempDir()
	shimExe := seedShimExe(t, installDir)
	d9 := seedVersionedDaemon(t, installDir, "app-0.2.9")
	d8 := seedVersionedDaemon(t, installDir, "app-0.2.8")
	if err := os.WriteFile(filepath.Join(installDir, "current.json"), []byte(`{"schema":1,"version":"0.2.9","dir":"app-0.2.9"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var attempted []string
	var gotArgs []string
	err := runCliShimWithExec(
		shimExe,
		[]string{"--bang", "!HIJACK!", "--env", "%TEMP%"},
		defaultCliValidationDeps(),
		func(daemonExe string, args []string, _ io.Reader, _, _ io.Writer) error {
			attempted = append(attempted, daemonExe)
			gotArgs = slices.Clone(args)
			if daemonExe == d9 {
				return errors.New("corrupt binary")
			}
			return nil
		},
		nil,
		io.Discard,
		io.Discard,
	)
	if err != nil {
		t.Fatalf("expected fallback to d8, got %v", err)
	}
	if !slices.Equal(attempted, []string{d9, d8}) {
		t.Fatalf("attempted = %v, want [%s, %s]", attempted, d9, d8)
	}
	if !slices.Equal(gotArgs, []string{"--bang", "!HIJACK!", "--env", "%TEMP%"}) {
		t.Fatalf("forwarded args = %v", gotArgs)
	}

	// Non-zero exit error from a started daemon must propagate without falling back.
	exitErr := &exec.ExitError{}
	attempted = nil
	err = runCliShimWithExec(
		shimExe,
		[]string{"status"},
		defaultCliValidationDeps(),
		func(daemonExe string, _ []string, _ io.Reader, _, _ io.Writer) error {
			attempted = append(attempted, daemonExe)
			return exitErr
		},
		nil,
		io.Discard,
		io.Discard,
	)
	if !errors.Is(err, exitErr) {
		t.Fatalf("expected ExitError propagated, got %v", err)
	}
	if !slices.Equal(attempted, []string{d9}) {
		t.Fatalf("must not fall back after started daemon returned non-zero exit code; attempted = %v", attempted)
	}
}
