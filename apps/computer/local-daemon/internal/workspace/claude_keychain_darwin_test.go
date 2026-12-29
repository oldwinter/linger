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
if [ "$1" = "delete-generic-password" ] && [ -n "$SLEEP_FIRST_DELETE_MARKER" ]; then
  if [ ! -f "$SLEEP_FIRST_DELETE_MARKER" ]; then
    printf 'first\n' > "$SLEEP_FIRST_DELETE_MARKER"
    exec /bin/sleep 30
  fi
  if [ -n "$DELETED_AFTER_RETRY_MARKER" ]; then
    printf '%s\n' "$*" > "$DELETED_AFTER_RETRY_MARKER"
  fi
  exit 0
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

	// Configured daemon root (ClaudeModelInvokeEnvironment) and resident
	// context home (ConfigureClaudeContextHome) propagate caller cancellation
	// and deadlines promptly instead of blocking for 5s.
	t.Run("configured_root_and_context_home_respect_caller_cancellation_and_deadline", func(t *testing.T) {
		t.Setenv("EXIT_CODE_STUB", "")
		t.Setenv("SLEEP_STUB", "1")

		configuredRoot := filepath.Join(root, "configured-daemon-root", ".claude")
		ctxDeadline, cancelDeadline := context.WithTimeout(t.Context(), 150*time.Millisecond)
		defer cancelDeadline()
		started := time.Now()
		if _, err := ClaudeModelInvokeEnvironment(ctxDeadline, configuredRoot, map[string]string{"HOME": root}); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ClaudeModelInvokeEnvironment(150ms) err = %v, want context.DeadlineExceeded", err)
		}
		if elapsed := time.Since(started); elapsed >= 1500*time.Millisecond {
			t.Fatalf("ClaudeModelInvokeEnvironment blocked for %v past 150ms deadline", elapsed)
		}

		ctxHome := filepath.Join(root, "context-home")
		ctxWorkspace := filepath.Join(root, "context-workspace")
		if err := os.MkdirAll(ctxWorkspace, 0o700); err != nil {
			t.Fatal(err)
		}
		homeDeadline, homeCancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
		defer homeCancel()
		homeStarted := time.Now()
		if _, err := ConfigureClaudeContextHome(homeDeadline, ctxHome, ctxWorkspace, "", map[string]string{"HOME": root}, nil); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("ConfigureClaudeContextHome(150ms) err = %v, want context.DeadlineExceeded", err)
		}
		if elapsed := time.Since(homeStarted); elapsed >= 1500*time.Millisecond {
			t.Fatalf("ConfigureClaudeContextHome blocked for %v past 150ms deadline", elapsed)
		}

		// Probe cleanup release() propagates internal Keychain timeout errors
		// under a live caller context AND aborts promptly when the probe
		// context is canceled while still scheduling detached Keychain deletion.
		t.Setenv("SLEEP_STUB", "0")
		liveCtx, liveCancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer liveCancel()
		prevTimeout := claudeKeychainTimeout
		claudeKeychainTimeout = 150 * time.Millisecond
		t.Cleanup(func() {
			claudeKeychainCleanupWG.Wait()
			claudeKeychainTimeout = prevTimeout
		})
		livePrepared, liveRelease, err := ClaudeProbeEnvironment(liveCtx, map[string]string{"HOME": root}, filepath.Join(root, "live-release-tmp"))
		if err != nil {
			t.Fatalf("ClaudeProbeEnvironment(live) setup: %v", err)
		}
		liveDir := filepath.Dir(livePrepared["CLAUDE_CONFIG_DIR"])
		liveScopedService := claudeKeychainService(livePrepared["CLAUDE_CONFIG_DIR"])
		countScopedDeletes := func(service string) int {
			t.Helper()
			raw, err := os.ReadFile(trace)
			if err != nil {
				t.Fatalf("read keychain trace: %v", err)
			}
			matches := 0
			for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				if strings.Contains(line, "delete-generic-password") && strings.Contains(line, service) {
					matches++
				}
			}
			return matches
		}
		liveDeletesBeforeRelease := countScopedDeletes(liveScopedService)
		firstDeleteMarker := filepath.Join(root, "live-first-delete")
		retryRemovedMarker := filepath.Join(root, "live-retry-removed")
		t.Setenv("SLEEP_FIRST_DELETE_MARKER", firstDeleteMarker)
		t.Setenv("DELETED_AFTER_RETRY_MARKER", retryRemovedMarker)
		if err := liveRelease(); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("liveRelease() on internal Keychain timeout err = %v, want context.DeadlineExceeded", err)
		}
		if _, err := os.Stat(liveDir); !os.IsNotExist(err) {
			t.Fatalf("liveRelease leaked probe dir %q: err=%v", liveDir, err)
		}
		// Wait for the bounded retry on internal deletion timeout and confirm
		// it deleted the synthetic scoped entry (2 delete attempts during release)
		// and released its cleanup slot.
		WaitForClaudeKeychainCleanup()
		retryRaw, err := os.ReadFile(retryRemovedMarker)
		if err != nil || !strings.Contains(string(retryRaw), "delete-generic-password") || !strings.Contains(string(retryRaw), liveScopedService) {
			t.Fatalf("bounded retry did not delete scoped service %s after internal timeout: err=%v raw=%q", liveScopedService, err, string(retryRaw))
		}
		if deleteMatches := countScopedDeletes(liveScopedService) - liveDeletesBeforeRelease; deleteMatches != 2 {
			traceBytes, _ := os.ReadFile(trace)
			t.Fatalf("liveRelease delete attempts for %s = %d, want 2 (1 timed-out sync + 1 bounded retry)\ntrace:\n%s", liveScopedService, deleteMatches, string(traceBytes))
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slot leaked after liveRelease retry: len=%d", used)
		}
		t.Setenv("SLEEP_FIRST_DELETE_MARKER", "")
		t.Setenv("DELETED_AFTER_RETRY_MARKER", "")

		t.Setenv("SLEEP_STUB", "0")
		probeCtx, probeCancel := context.WithCancel(t.Context())
		prepared, release, err := ClaudeProbeEnvironment(probeCtx, map[string]string{"HOME": root}, filepath.Join(root, "release-tmp"))
		if err != nil {
			probeCancel()
			t.Fatalf("ClaudeProbeEnvironment setup: %v", err)
		}
		probeDir := filepath.Dir(prepared["CLAUDE_CONFIG_DIR"])
		scopedService := claudeKeychainService(prepared["CLAUDE_CONFIG_DIR"])
		t.Setenv("SLEEP_STUB", "1")
		releaseStarted := time.Now()
		go func() {
			time.Sleep(80 * time.Millisecond)
			probeCancel()
		}()
		releaseErr := release()
		if !errors.Is(releaseErr, context.Canceled) {
			t.Fatalf("canceled release() err = %v, want context.Canceled", releaseErr)
		}
		if elapsed := time.Since(releaseStarted); elapsed >= 1000*time.Millisecond {
			t.Fatalf("ClaudeProbeEnvironment release blocked for %v after context cancel", elapsed)
		}
		if _, err := os.Stat(probeDir); !os.IsNotExist(err) {
			t.Fatalf("ClaudeProbeEnvironment release leaked probe dir %q: err=%v", probeDir, err)
		}
		// Wait for detached cleanup to finish cleanly before TempDir teardown
		// and confirm delete-generic-password ran for the scoped service.
		claudeKeychainCleanupWG.Wait()
		traceBytes, err := os.ReadFile(trace)
		if err != nil || !strings.Contains(string(traceBytes), "delete-generic-password") || !strings.Contains(string(traceBytes), scopedService) {
			t.Fatalf("detached cleanup did not invoke delete-generic-password for %s: err=%v trace=%q", scopedService, err, string(traceBytes))
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slot leaked after canceled release detached cleanup: len=%d", used)
		}
	})
}
