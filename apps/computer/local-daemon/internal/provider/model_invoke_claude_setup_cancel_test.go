package provider

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestModelInvokerClaudeTemporaryCredentialSetupCancellation(t *testing.T) {
	t.Run("pre_canceled_context_returns_canceled_not_failed", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		home := filepath.Join(root, "home")
		tempBase := filepath.Join(root, "operation-tmp")
		if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o700); err != nil {
			t.Fatal(err)
		}
		runCalled := false
		invoker := ModelInvoker{
			TempBase: tempBase,
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				if runtimeType != "claude" {
					return ModelInvokeRuntime{}, false, nil
				}
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.309",
					Environment: map[string]string{
						"HOME": home,
						"PATH": "/usr/bin:/bin",
					},
				}, true, nil
			},
			Run: func(_ context.Context, _ *exec.Cmd) error {
				runCalled = true
				return nil
			},
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()

		result := invoker.Invoke(ctx, ModelInvokeRequest{
			RuntimeType: "claude",
			Mode:        ModelInvokeText,
			Input:       "hello",
			Timeout:     time.Minute,
		})
		if result.Outcome != ModelInvokeCanceled {
			t.Fatalf("pre-canceled Claude setup outcome = %+v, want %q", result, ModelInvokeCanceled)
		}
		if runCalled {
			t.Fatal("ModelInvoker.Run should not execute when credential setup is canceled")
		}
	})

	t.Run("canceled_during_slow_keychain_setup_returns_canceled_not_failed", func(t *testing.T) {
		if runtime.GOOS != "darwin" {
			t.Skip("macOS Keychain lookup setup cancellation")
		}
		root := t.TempDir()
		home := filepath.Join(root, "home")
		tempBase := filepath.Join(root, "operation-tmp")
		if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o700); err != nil {
			t.Fatal(err)
		}
		startedFile := filepath.Join(root, "security-started")
		securityPath := filepath.Join(root, "security")
		script := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
printf 'started\n' > "$SECURITY_STARTED_FILE"
exec /bin/sleep 30
`
		if err := os.WriteFile(securityPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, securityPath, "WARM_STUB=1")
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
		t.Setenv("SECURITY_STARTED_FILE", startedFile)

		runCalled := false
		invoker := ModelInvoker{
			TempBase: tempBase,
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				if runtimeType != "claude" {
					return ModelInvokeRuntime{}, false, nil
				}
				return ModelInvokeRuntime{
					ExecutablePath: "/fixture/claude",
					Version:        "2.1.309",
					Environment: map[string]string{
						"HOME": home,
						"PATH": root + string(os.PathListSeparator) + "/usr/bin:/bin",
					},
				}, true, nil
			},
			Run: func(_ context.Context, _ *exec.Cmd) error {
				runCalled = true
				return nil
			},
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		done := make(chan ModelInvokeResult, 1)
		go func() {
			done <- invoker.Invoke(ctx, ModelInvokeRequest{
				RuntimeType: "claude",
				Mode:        ModelInvokeText,
				Input:       "hello",
				Timeout:     time.Minute,
			})
		}()

		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(startedFile); err == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if _, err := os.Stat(startedFile); err != nil {
			cancel()
			<-done
			t.Fatalf("slow security stub did not start during Claude credential setup: %v", err)
		}
		cancel()
		result := <-done
		if result.Outcome != ModelInvokeCanceled {
			t.Fatalf("canceled mid-setup Claude outcome = %+v, want %q", result, ModelInvokeCanceled)
		}
		if runCalled {
			t.Fatal("ModelInvoker.Run should not execute when credential setup is canceled")
		}
		if entries, err := os.ReadDir(tempBase); err != nil && !os.IsNotExist(err) {
			t.Fatalf("read TempBase: %v", err)
		} else {
			for _, entry := range entries {
				if strings.HasPrefix(entry.Name(), "linger-claude-probe-") {
					t.Fatalf("TempBase leaked temporary Claude probe dir %q after setup cancellation", entry.Name())
				}
			}
		}
	})

	t.Run("configured_daemon_root_and_resident_session_cancel_promptly_during_slow_keychain", func(t *testing.T) {
		if runtime.GOOS != "darwin" {
			t.Skip("macOS Keychain lookup setup cancellation")
		}
		root := t.TempDir()
		home := filepath.Join(root, "home")
		configRoot := filepath.Join(root, "daemon-claude-config")
		sessionRoot := filepath.Join(root, "claude-sessions")
		if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o700); err != nil {
			t.Fatal(err)
		}
		securityPath := filepath.Join(root, "security")
		script := `#!/bin/sh
if [ "$WARM_STUB" = "1" ]; then exit 0; fi
printf 'started\n' > "$SECURITY_STARTED_FILE"
exec /bin/sleep 30
`
		if err := os.WriteFile(securityPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		primeTestExecutable(t, securityPath, "WARM_STUB=1")
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))

		for _, tc := range []struct {
			name         string
			useSessions  bool
			sessionKey   string
			instructions string
			streamDeltas bool
			reqTimeout   time.Duration
			wantOutcome  string
		}{
			{
				name:        "configured_daemon_root_one_shot",
				reqTimeout:  time.Minute,
				wantOutcome: ModelInvokeCanceled,
			},
			{
				name:         "configured_daemon_root_resident_session_cancel",
				useSessions:  true,
				sessionKey:   "session-cancel-key",
				instructions: "resident session system instructions",
				streamDeltas: true,
				reqTimeout:   time.Minute,
				wantOutcome:  ModelInvokeCanceled,
			},
			{
				name:         "configured_daemon_root_resident_session_timeout",
				useSessions:  true,
				sessionKey:   "session-timeout-key",
				instructions: "resident session system instructions",
				streamDeltas: true,
				reqTimeout:   200 * time.Millisecond,
				wantOutcome:  ModelInvokeTimedOut,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				startedFile := filepath.Join(root, "started-"+tc.name)
				t.Setenv("SECURITY_STARTED_FILE", startedFile)

				runCalled := false
				invoker := ModelInvoker{
					ClaudeConfigRoot: configRoot,
					Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
						if runtimeType != "claude" {
							return ModelInvokeRuntime{}, false, nil
						}
						return ModelInvokeRuntime{
							ExecutablePath: "/fixture/claude",
							Version:        "2.1.309",
							Environment: map[string]string{
								"HOME": home,
								"PATH": root + string(os.PathListSeparator) + "/usr/bin:/bin",
							},
						}, true, nil
					},
					Run: func(_ context.Context, _ *exec.Cmd) error {
						runCalled = true
						return nil
					},
				}
				sessionDir := filepath.Join(sessionRoot, tc.name)
				if tc.useSessions {
					sessions := &ClaudeSessions{Root: sessionDir}
					t.Cleanup(sessions.Close)
					invoker.ClaudeSessions = sessions
				}

				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				done := make(chan ModelInvokeResult, 1)
				started := time.Now()
				go func() {
					done <- invoker.Invoke(ctx, ModelInvokeRequest{
						RuntimeType:  "claude",
						Mode:         ModelInvokeText,
						SessionKey:   tc.sessionKey,
						Instructions: tc.instructions,
						StreamDeltas: tc.streamDeltas,
						Input:        "hello",
						Timeout:      tc.reqTimeout,
					})
				}()

				waitDeadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(waitDeadline) {
					if _, err := os.Stat(startedFile); err == nil {
						break
					}
					time.Sleep(5 * time.Millisecond)
				}
				if _, err := os.Stat(startedFile); err != nil {
					cancel()
					<-done
					t.Fatalf("%s: slow security stub did not start: %v", tc.name, err)
				}
				if tc.useSessions {
					// claudeSessionInvoke creates sessions.Root/work before
					// ClaudeModelInvokeEnvironment; its presence proves the
					// resident path was genuinely entered (not one-shot fallback).
					if info, err := os.Stat(filepath.Join(sessionDir, "work")); err != nil || !info.IsDir() {
						cancel()
						<-done
						t.Fatalf("%s: resident session entry path was not entered (missing %s/work: %v)", tc.name, sessionDir, err)
					}
				}
				actionStarted := started
				if tc.wantOutcome == ModelInvokeCanceled {
					actionStarted = time.Now()
					cancel()
				}
				result := <-done
				elapsed := time.Since(actionStarted)
				if result.Outcome != tc.wantOutcome {
					t.Fatalf("%s: outcome = %+v, want %q", tc.name, result, tc.wantOutcome)
				}
				if elapsed >= 1500*time.Millisecond {
					t.Fatalf("%s: configured daemon root setup blocked for %v", tc.name, elapsed)
				}
				if runCalled {
					t.Fatalf("%s: ModelInvoker.Run executed despite aborted setup", tc.name)
				}
			})
		}
	})
}
