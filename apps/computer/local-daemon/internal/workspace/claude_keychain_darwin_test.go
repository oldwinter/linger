//go:build darwin

package workspace

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestClaudeKeychainUsesExactAccountAndScopedService(t *testing.T) {
	root := t.TempDir()
	trace := filepath.Join(root, "calls")
	script := `#!/bin/sh
printf '%s\n' "$*" >> "$TRACE"
case "$1" in
 find-generic-password) printf '%s\n' '{"claudeAiOauth":{"accessToken":"fixture"}}' ;;
 delete-generic-password) exit 44 ;;
esac
`
	if err := os.WriteFile(filepath.Join(root, "security"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root)
	t.Setenv("TRACE", trace)
	if claudeKeychainService("") != "Claude Code-credentials" {
		t.Fatal("default login namespace changed")
	}
	if claudeKeychainService("/tmp/test") != "Claude Code-credentials-0872effe" {
		t.Fatal("incorrect scoped Keychain hash")
	}
	content, err := readClaudeKeychain(t.Context(), "/tmp/test")
	if err != nil || !strings.Contains(string(content), "fixture") {
		t.Fatalf("read failed: %v", err)
	}
	if err := removeClaudeKeychain(t.Context(), "/tmp/test"); err != nil {
		t.Fatal(err)
	}
	if err := removeClaudeKeychain(t.Context(), ""); err == nil {
		t.Fatal("default login deletion allowed")
	}
	calls, _ := os.ReadFile(trace)
	if strings.Count(string(calls), "\n") != 2 || !strings.Contains(string(calls), "-a ") || !strings.Contains(string(calls), "-s Claude Code-credentials-0872effe") {
		t.Fatalf("wrong calls: %s", calls)
	}
	if strings.Contains(string(calls), "fixture") {
		t.Fatal("credential leaked into command arguments")
	}
}

func TestClaudeKeychainFailureDoesNotExposeSecretOutput(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "security"), []byte("#!/bin/sh\necho secret-fixture >&2\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root)
	if _, err := readClaudeKeychain(t.Context(), ""); err == nil || strings.Contains(err.Error(), "secret-fixture") {
		t.Fatal("Keychain failure was hidden or leaked output")
	}
}

func TestClaudeKeychainPropagatesContextCancellationAndDeadline(t *testing.T) {
	root := t.TempDir()
	trace := filepath.Join(root, "calls")
	securityPath := filepath.Join(root, "security")
	script := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
printf '%s\n' "$*" >> "$TRACE"
if [ "$EXIT_CODE_STUB" != "" ]; then
  if [ "$EXIT_CODE_STUB" = "1" ]; then
    echo "secret-stderr-fixture" >&2
  fi
  exit "$EXIT_CODE_STUB"
fi
if [ "$SLEEP_STUB" = "1" ]; then
  exec /bin/sleep 30
fi
printf '%s\n' '{"claudeAiOauth":{"accessToken":"fixture"}}'
`
	if err := os.WriteFile(securityPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	warm := exec.CommandContext(t.Context(), securityPath)
	warm.Env = []string{"WARM_STUB=1"}
	if err := warm.Run(); err != nil {
		t.Fatalf("warm security stub: %v", err)
	}
	t.Setenv("PATH", root)
	t.Setenv("TRACE", trace)

	// Pre-canceled context returns immediately without spawning security.
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := readClaudeKeychain(canceledCtx, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("readClaudeKeychain(canceled) err = %v, want context.Canceled", err)
	}
	if _, err := os.Stat(trace); !os.IsNotExist(err) {
		t.Fatalf("pre-canceled context still spawned security: err=%v", err)
	}

	// Normalized non-zero context succeeds cleanly against the isolated stub.
	t.Setenv("SLEEP_STUB", "0")
	okCtx, okCancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer okCancel()
	content, err := readClaudeKeychain(okCtx, "")
	if err != nil || !strings.Contains(string(content), "fixture") {
		t.Fatalf("readClaudeKeychain(5s) = %q, %v; want fixture", content, err)
	}

	// Short deadline context aborts a slow security subprocess promptly instead of blocking 5s.
	t.Setenv("SLEEP_STUB", "1")
	shortCtx, shortCancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
	defer shortCancel()
	started := time.Now()
	_, err = readClaudeKeychain(shortCtx, "")
	elapsed := time.Since(started)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("readClaudeKeychain(150ms) err = %v, want context.DeadlineExceeded", err)
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("readClaudeKeychain ignored caller deadline and blocked for %v", elapsed)
	}

	// ClaudeProbeEnvironment propagates caller context during host setup and
	// cleans up its temporary directory without blocking on Keychain cleanup.
	tempBase := filepath.Join(root, "probe-tmp")
	probeEnv := map[string]string{"HOME": root}
	if _, _, err := ClaudeProbeEnvironment(canceledCtx, probeEnv, tempBase); !errors.Is(err, context.Canceled) {
		t.Fatalf("ClaudeProbeEnvironment(canceled) err = %v, want context.Canceled", err)
	}
	probeShortCtx, probeShortCancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
	defer probeShortCancel()
	probeStarted := time.Now()
	_, _, err = ClaudeProbeEnvironment(probeShortCtx, probeEnv, tempBase)
	probeElapsed := time.Since(probeStarted)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("ClaudeProbeEnvironment(150ms) err = %v, want context.DeadlineExceeded", err)
	}
	if probeElapsed >= 2*time.Second {
		t.Fatalf("ClaudeProbeEnvironment ignored caller deadline and blocked for %v", probeElapsed)
	}
	if entries, err := os.ReadDir(tempBase); err != nil && !os.IsNotExist(err) {
		t.Fatalf("read probe tempBase: %v", err)
	} else if len(entries) != 0 {
		t.Fatalf("ClaudeProbeEnvironment leaked temp entries after deadline: %v", entries)
	}

	// Inner Keychain timeout propagates context.DeadlineExceeded under a longer
	// outer scan context without waiting for the outer deadline, while keeping
	// exit 44 ("item not found") and generic errors distinct.
	t.Run("inner_keychain_timeout_propagates_deadline_exceeded_under_longer_outer_context", func(t *testing.T) {
		prevTimeout := claudeKeychainTimeout
		claudeKeychainTimeout = 150 * time.Millisecond
		t.Cleanup(func() { claudeKeychainTimeout = prevTimeout })

		outerCtx, outerCancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer outerCancel()

		t.Setenv("EXIT_CODE_STUB", "")
		t.Setenv("SLEEP_STUB", "1")
		innerStarted := time.Now()
		_, err := readClaudeKeychain(outerCtx, "")
		innerElapsed := time.Since(innerStarted)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("readClaudeKeychain(inner 150ms under 15s outer) err = %v, want context.DeadlineExceeded", err)
		}
		if outerCtx.Err() != nil {
			t.Fatalf("outer context expired unexpectedly: %v", outerCtx.Err())
		}
		if innerElapsed >= 5*time.Second {
			t.Fatalf("inner Keychain timeout blocked too long (%v) under 15s outer context", innerElapsed)
		}

		// Managed-home scan surfaces the inner Keychain timeout as DeadlineExceeded.
		homesRoot := filepath.Join(root, "runtime-homes")
		homeConfig := filepath.Join(homesRoot, "claude", strings.Repeat("b", 64), ".claude")
		if err := os.MkdirAll(homeConfig, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := VisitClaudeAuthEnvironments(outerCtx, homesRoot, map[string]string{"HOME": root}, func(string) error { return nil }, func(map[string]string) error {
			t.Fatal("visit callback should not run when Keychain setup times out")
			return nil
		}); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("VisitClaudeAuthEnvironments(inner Keychain timeout) err = %v, want context.DeadlineExceeded", err)
		}

		// Exit 44 still reports item-not-found (nil, nil), not a timeout.
		t.Setenv("SLEEP_STUB", "0")
		t.Setenv("EXIT_CODE_STUB", "44")
		if content, err := readClaudeKeychain(outerCtx, ""); err != nil || content != nil {
			t.Fatalf("readClaudeKeychain(exit 44) = %q, %v; want nil, nil", content, err)
		}

		// Generic non-44 error remains generic without exposing stderr or DeadlineExceeded.
		t.Setenv("EXIT_CODE_STUB", "1")
		if _, err := readClaudeKeychain(outerCtx, ""); err == nil || errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "secret-stderr-fixture") {
			t.Fatalf("readClaudeKeychain(exit 1) err = %v, want generic non-timeout error without stderr", err)
		}
	})
}
