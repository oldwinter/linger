package provider

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type providerSliceError []string

func (s providerSliceError) Error() string { return strings.Join(s, ",") }

type providerValueInterfaceWrapper struct{ err error }

func (e providerValueInterfaceWrapper) Error() string { return "value-wrap" }
func (e providerValueInterfaceWrapper) Unwrap() error { return e.err }

type providerCountingLeafTimeout struct{ calls atomic.Int32 }

func (e *providerCountingLeafTimeout) Error() string { return "leaf timeout" }
func (e *providerCountingLeafTimeout) Timeout() bool { e.calls.Add(1); return true }

type providerDelegatingTimeoutCycle struct {
	inner        error
	timeoutCalls atomic.Int32
	unwraps      atomic.Int32
}

func (e *providerDelegatingTimeoutCycle) Error() string {
	panic("must not call Error() on delegating timeout cycle")
}
func (e *providerDelegatingTimeoutCycle) Unwrap() error { e.unwraps.Add(1); return e.inner }
func (e *providerDelegatingTimeoutCycle) Timeout() bool {
	e.timeoutCalls.Add(1)
	if t, ok := e.inner.(interface{ Timeout() bool }); ok {
		return t.Timeout()
	}
	return false
}

func TestClaudeProbeTwoPassDFSEdgeErrors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	hostConfig := filepath.Join(home, ".claude")
	if err := os.MkdirAll(hostConfig, 0o700); err != nil {
		t.Fatal(err)
	}
	hostCred := `{"claudeAiOauth":{"accessToken":"host-token","expiresAt":4102444800000}}`
	if err := os.WriteFile(filepath.Join(hostConfig, ".credentials.json"), []byte(hostCred), 0o600); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(root, "claude")
	if err := os.WriteFile(executable, []byte("#!/bin/sh\nif [ \"$WARM_STUB\" = \"1\" ]; then exit 0; fi\necho '{\"loggedIn\":true}'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	primeTestExecutable(t, executable, "WARM_STUB=1")
	env := map[string]string{"HOME": home, "PATH": root + string(os.PathListSeparator) + "/usr/bin:/bin"}

	var typedNilPath *os.PathError

	countingLeaf := &providerCountingLeafTimeout{}
	var deepPathErr error = countingLeaf
	for range 1200 {
		deepPathErr = &os.PathError{Op: "remove", Path: "x", Err: deepPathErr}
	}

	delCycle := &providerDelegatingTimeoutCycle{}
	delCycle.inner = delCycle

	sharedPlain := fmt.Errorf("shared-plain: %w", errors.New("shared-cause"))
	sharedTimeout := fmt.Errorf("shared-timeout: %w", &providerSyntheticTimeoutError{message: "shared-to"})

	cases := []struct {
		name               string
		firstErr           error
		wantStatus         string
		wantTimedOut       bool
		wantFailureKind    runtimeProbeFailureKind
		wantDeleteAttempts int32
		afterCheck         func(t *testing.T)
	}{
		{
			name:               "uncomparable_value_struct_wrapping_slice_error",
			firstErr:           providerValueInterfaceWrapper{err: providerSliceError{"a", "b"}},
			wantStatus:         "ready",
			wantTimedOut:       false,
			wantFailureKind:    runtimeProbeFailureNone,
			wantDeleteAttempts: 1,
		},
		{
			name:               "uncomparable_value_struct_joined_with_timeout",
			firstErr:           errors.Join(providerValueInterfaceWrapper{err: providerSliceError{"a"}}, &providerSyntheticTimeoutError{message: "to"}),
			wantStatus:         "error",
			wantTimedOut:       true,
			wantFailureKind:    runtimeProbeFailureTimeout,
			wantDeleteAttempts: 2,
		},
		{
			name:               "typed_nil_path_error_alone_no_panic",
			firstErr:           typedNilPath,
			wantStatus:         "ready",
			wantTimedOut:       false,
			wantFailureKind:    runtimeProbeFailureNone,
			wantDeleteAttempts: 1,
		},
		{
			name:               "typed_nil_path_error_joined_with_plain_no_panic",
			firstErr:           errors.Join(typedNilPath, errors.New("plain")),
			wantStatus:         "ready",
			wantTimedOut:       false,
			wantFailureKind:    runtimeProbeFailureNone,
			wantDeleteAttempts: 1,
		},
		{
			name:               "typed_nil_path_error_joined_with_deadline_no_panic",
			firstErr:           errors.Join(typedNilPath, os.ErrDeadlineExceeded),
			wantStatus:         "error",
			wantTimedOut:       true,
			wantFailureKind:    runtimeProbeFailureTimeout,
			wantDeleteAttempts: 2,
		},
		{
			name:               "over_budget_1200_path_errors_zero_leaf_timeout_calls",
			firstErr:           deepPathErr,
			wantStatus:         "error",
			wantTimedOut:       true,
			wantFailureKind:    runtimeProbeFailureTimeout,
			wantDeleteAttempts: 2,
			afterCheck: func(t *testing.T) {
				t.Helper()
				if got := countingLeaf.calls.Load(); got != 0 {
					t.Fatalf("over-budget 1200 *os.PathError invoked leaf Timeout() %d times, want 0", got)
				}
			},
		},
		{
			name:               "delegating_timeout_cycle_zero_timeout_calls",
			firstErr:           delCycle,
			wantStatus:         "error",
			wantTimedOut:       true,
			wantFailureKind:    runtimeProbeFailureTimeout,
			wantDeleteAttempts: 2,
			afterCheck: func(t *testing.T) {
				t.Helper()
				if got := delCycle.timeoutCalls.Load(); got != 0 {
					t.Fatalf("delegating cycle invoked Timeout() %d times, want 0", got)
				}
				if got := delCycle.unwraps.Load(); got > 32 {
					t.Fatalf("delegating cycle invoked Unwrap() %d times, want <= 32", got)
				}
			},
		},
		{
			name:               "shared_acyclic_dag_plain",
			firstErr:           errors.Join(sharedPlain, sharedPlain),
			wantStatus:         "ready",
			wantTimedOut:       false,
			wantFailureKind:    runtimeProbeFailureNone,
			wantDeleteAttempts: 1,
		},
		{
			name:               "shared_acyclic_dag_timeout",
			firstErr:           errors.Join(sharedTimeout, sharedTimeout),
			wantStatus:         "error",
			wantTimedOut:       true,
			wantFailureKind:    runtimeProbeFailureTimeout,
			wantDeleteAttempts: 2,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tempBase := filepath.Join(root, "tmp-"+tc.name)
			var (
				mu             sync.Mutex
				scopedEntries  = map[string]bool{}
				deleteAttempts atomic.Int32
			)
			restore := localworkspace.SetClaudeKeychainHooksForTest(
				func(_ context.Context, configRoot string) ([]byte, error) {
					if configRoot == "" {
						return []byte(hostCred), nil
					}
					mu.Lock()
					scopedEntries[configRoot] = true
					mu.Unlock()
					return nil, nil
				},
				func(_ context.Context, configRoot string) error {
					if deleteAttempts.Add(1) == 1 {
						return tc.firstErr
					}
					mu.Lock()
					delete(scopedEntries, configRoot)
					mu.Unlock()
					return nil
				},
			)
			t.Cleanup(func() {
				localworkspace.WaitForClaudeKeychainCleanup()
				restore()
			})

			liveCtx, liveCancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer liveCancel()
			outcome := probeClaudeAuthentication(liveCtx, executable, env, 15*time.Second, probeOptions{tempBase: tempBase})
			if outcome.Status != tc.wantStatus || outcome.timedOut != tc.wantTimedOut || outcome.failureKind != tc.wantFailureKind {
				t.Fatalf("%s: probeClaudeAuthentication = %+v, want status=%q timedOut=%v failureKind=%v", tc.name, outcome, tc.wantStatus, tc.wantTimedOut, tc.wantFailureKind)
			}
			localworkspace.WaitForClaudeKeychainCleanup()
			if attempts := deleteAttempts.Load(); attempts != tc.wantDeleteAttempts {
				t.Fatalf("%s: deleteAttempts = %d, want %d", tc.name, attempts, tc.wantDeleteAttempts)
			}
			if tc.wantDeleteAttempts == 2 {
				mu.Lock()
				leftover := len(scopedEntries)
				mu.Unlock()
				if leftover != 0 {
					t.Fatalf("%s: %d scoped Keychain entries leaked", tc.name, leftover)
				}
			}
			if tc.afterCheck != nil {
				tc.afterCheck(t)
			}
			if entries, err := os.ReadDir(tempBase); err != nil && !os.IsNotExist(err) {
				t.Fatalf("%s: read tempBase: %v", tc.name, err)
			} else if len(entries) != 0 {
				t.Fatalf("%s: tempBase leaked dirs: %v", tc.name, entries)
			}
		})
	}
}
