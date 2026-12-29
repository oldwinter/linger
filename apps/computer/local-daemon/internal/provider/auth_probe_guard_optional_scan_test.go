package provider

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestAuthProbeSingleFlightOptionalScanScopingAndPostCancelGuard(t *testing.T) {
	t.Run("cursor_deadline_during_teardown_returning_ready_still_times_out", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, _ := sf.do(ctx, "cursor-deadline-teardown-ready", func(flightCtx context.Context) runtimeProbeOutcome {
			// Even if a non-Claude runtime attempts to publish optional scan
			// readiness, the singleflight fallback is strictly Claude-only.
			publishOptionalAuthScanState(flightCtx, "cursor", runtimeProbeOutcome{Status: "ready"})
			<-flightCtx.Done()
			return runtimeProbeOutcome{Status: "ready"}
		})
		if out.Status != "error" || out.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !out.timedOut || out.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("cursor teardown deadline outcome = %+v, want timeout error (not ready)", out)
		}
	})

	t.Run("claude_host_deadline_during_teardown_before_optional_scan_still_times_out", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, _ := sf.do(ctx, "claude-host-deadline-teardown-ready", func(flightCtx context.Context) runtimeProbeOutcome {
			<-flightCtx.Done()
			return runtimeProbeOutcome{Status: "ready"}
		})
		if out.Status != "error" || out.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !out.timedOut || out.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("claude host teardown deadline outcome = %+v, want timeout error (not ready)", out)
		}
	})

	t.Run("claude_post_cancel_optional_scan_publish_ignored_and_times_out", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, _ := sf.do(ctx, "claude-post-cancel-publish", func(flightCtx context.Context) runtimeProbeOutcome {
			<-flightCtx.Done()
			// Publishing readiness after cancellation must not flip the flight
			// from timeout to ready.
			publishOptionalAuthScanState(flightCtx, "claude", runtimeProbeOutcome{Status: "ready"})
			return runtimeProbeOutcome{Status: "ready"}
		})
		if out.Status != "error" || out.Code != "RUNTIME_DIAGNOSTIC_FAILED" || !out.timedOut || out.failureKind != runtimeProbeFailureTimeout {
			t.Fatalf("post-cancel publish outcome = %+v, want timeout error (not ready)", out)
		}
	})
}

func TestAuthProbeSingleFlightClaudeOptionalScanSnapshotForNonLastWaiter(t *testing.T) {
	t.Run("expiring_non_last_waiter_receives_ready_and_warns_while_cancel_still_cancels", func(t *testing.T) {
		logged := captureProbeLog(t)
		sf := newAuthProbeSingleFlight()
		enteredScan := make(chan struct{})
		releaseScan := make(chan struct{})
		leaderDone := make(chan runtimeProbeOutcome, 1)

		go func() {
			out, shared := sf.do(t.Context(), "claude-optional-scan-shared", func(flightCtx context.Context) runtimeProbeOutcome {
				publishOptionalAuthScanState(flightCtx, "claude", runtimeProbeOutcome{Status: "ready"})
				close(enteredScan)
				select {
				case <-releaseScan:
					return runtimeProbeOutcome{
						Status:  "authentication_required",
						Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
						Message: "Claude Code login is required",
					}
				case <-flightCtx.Done():
					return canceledProbeOutcome(flightCtx.Err())
				}
			})
			if shared {
				t.Error("leader unexpectedly shared an existing flight")
			}
			leaderDone <- out
		}()
		<-enteredScan

		// Waiter 2 expires with a short deadline while Waiter 1 keeps the flight
		// alive; Waiter 2 must preserve host readiness and emit WARN.
		waiterDeadlineCtx, cancelDeadline := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancelDeadline()
		outDeadline, sharedDeadline := sf.do(waiterDeadlineCtx, "claude-optional-scan-shared", func(context.Context) runtimeProbeOutcome {
			t.Error("deadline waiter started a duplicate flight")
			return runtimeProbeOutcome{Status: "error"}
		})
		if !sharedDeadline || outDeadline.Status != "ready" {
			close(releaseScan)
			<-leaderDone
			t.Fatalf("expiring non-last waiter = (shared=%v, %+v), want shared=true Status=ready", sharedDeadline, outDeadline)
		}

		// Waiter 3 explicitly cancels; cancellation must still return canceled.
		waiterCancelCtx, cancelExplicit := context.WithCancel(t.Context())
		cancelDone := make(chan runtimeProbeOutcome, 1)
		go func() {
			out, shared := sf.do(waiterCancelCtx, "claude-optional-scan-shared", func(context.Context) runtimeProbeOutcome {
				t.Error("canceled waiter started a duplicate flight")
				return runtimeProbeOutcome{Status: "error"}
			})
			if !shared {
				t.Error("canceled waiter did not share flight")
			}
			cancelDone <- out
		}()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			sf.mu.Lock()
			call := sf.inFlight["claude-optional-scan-shared"]
			waiters := 0
			if call != nil {
				waiters = call.waiters
			}
			sf.mu.Unlock()
			if waiters >= 2 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		cancelExplicit()
		if outCancel := <-cancelDone; outCancel.Status != "error" || outCancel.failureKind != runtimeProbeFailureCanceled {
			close(releaseScan)
			<-leaderDone
			t.Fatalf("explicitly canceled non-last waiter = %+v, want canceled error", outCancel)
		}

		// Release the leader; it must not have been canceled and observes the
		// full managed-home logout result.
		close(releaseScan)
		if outLeader := <-leaderDone; outLeader.Status != "authentication_required" || outLeader.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("leader outcome = %+v, want authentication_required", outLeader)
		}
		logText := logged.String()
		if !strings.Contains(logText, "level=WARN") || !strings.Contains(logText, "runner.runtime_auth.context_check_incomplete") || !strings.Contains(logText, "runtime_type=claude") {
			t.Fatalf("expected WARN runner.runtime_auth.context_check_incomplete for expiring non-last waiter, got:\n%s", logText)
		}
		if count := strings.Count(logText, "runner.runtime_auth.context_check_incomplete"); count != 1 {
			t.Fatalf("expected exactly 1 context_check_incomplete warning, got %d:\n%s", count, logText)
		}
	})

	t.Run("confirmed_logout_beats_expiring_non_last_waiter_without_warn", func(t *testing.T) {
		logged := captureProbeLog(t)
		sf := newAuthProbeSingleFlight()
		logoutPublished := make(chan struct{})
		releaseLeader := make(chan struct{})
		leaderDone := make(chan runtimeProbeOutcome, 1)

		go func() {
			out, _ := sf.do(t.Context(), "claude-optional-scan-logout", func(flightCtx context.Context) runtimeProbeOutcome {
				publishOptionalAuthScanState(flightCtx, "claude", runtimeProbeOutcome{Status: "ready"})
				logout := runtimeProbeOutcome{
					Status:  "authentication_required",
					Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
					Message: "Claude Code login is required",
				}
				publishOptionalAuthScanState(flightCtx, "claude", logout)
				close(logoutPublished)
				<-releaseLeader
				return logout
			})
			leaderDone <- out
		}()
		<-logoutPublished

		waiterCtx, cancelWaiter := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancelWaiter()
		outWaiter, shared := sf.do(waiterCtx, "claude-optional-scan-logout", func(context.Context) runtimeProbeOutcome {
			t.Error("waiter started a duplicate flight")
			return runtimeProbeOutcome{Status: "error"}
		})
		close(releaseLeader)
		<-leaderDone
		if !shared || outWaiter.Status != "authentication_required" || outWaiter.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("expiring non-last waiter after logout = (shared=%v, %+v), want authentication_required", shared, outWaiter)
		}
		if strings.Contains(logged.String(), "runner.runtime_auth.context_check_incomplete") {
			t.Fatalf("unexpected context_check_incomplete warning after confirmed logout:\n%s", logged.String())
		}
	})
}
