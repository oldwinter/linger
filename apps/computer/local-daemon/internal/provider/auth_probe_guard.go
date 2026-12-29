package provider

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	// maxConsecutiveAuthProbeTimeouts caps repeated timeout failures per
	// runtime within a single monitor session until the environment, executable,
	// credentials, or an explicit refresh resets backoff.
	maxConsecutiveAuthProbeTimeouts = 8
	// maxAuthProbeBackoff bounds exponential probe backoff delay.
	maxAuthProbeBackoff = 2 * time.Hour
	// authProbeErrorBackoffThreshold preserves normal cadence across the
	// transient failure threshold and immediate retry before backing off
	// sustained non-timeout probe errors.
	authProbeErrorBackoffThreshold = 5
	// authProbeStabilityTicks scales the post-recovery stability window from
	// RefreshInterval when ReadyRefreshInterval is unset (e.g. 20 * 15s = 5m).
	authProbeStabilityTicks = 20
)

var defaultAuthProbeFlight = newAuthProbeSingleFlight()

type authProbeWaiter struct {
	id  uint64
	ctx context.Context
}

type authProbeFlightCall struct {
	done                chan struct{}
	cancel              context.CancelCauseFunc
	waiters             int
	waiterEntries       []authProbeWaiter
	canceled            bool
	completed           bool
	completedAt         time.Time
	outcome             runtimeProbeOutcome
	optionalScanReady   bool
	optionalScanReadyAt time.Time
	optionalScanRuntime string
	optionalScanOutcome runtimeProbeOutcome
	definiteLogout      bool
}

func (c *authProbeFlightCall) addWaiterLocked(ctx context.Context, id uint64) {
	c.waiters++
	c.waiterEntries = append(c.waiterEntries, authProbeWaiter{id: id, ctx: ctx})
}

func (c *authProbeFlightCall) removeWaiterLocked(id uint64) bool {
	for i, waiter := range c.waiterEntries {
		if waiter.id == id {
			c.waiterEntries = slices.Delete(c.waiterEntries, i, i+1)
			break
		}
	}
	c.waiters--
	return c.waiters == 0
}

func (c *authProbeFlightCall) hasLiveWaiterAtLocked(now time.Time) bool {
	if c.canceled {
		return false
	}
	for _, waiter := range c.waiterEntries {
		if waiter.ctx.Err() != nil {
			continue
		}
		if deadline, ok := waiter.ctx.Deadline(); ok && !now.Before(deadline) {
			continue
		}
		return true
	}
	return false
}

func publishedBeforeWaiterDeadline(ctx context.Context, publishedAt time.Time) bool {
	if publishedAt.IsZero() {
		return false
	}
	if deadline, ok := ctx.Deadline(); ok && !publishedAt.Before(deadline) {
		return false
	}
	return true
}

type authProbeOptionalScanPublisherKey struct{}

type authProbeOptionalScanPublisher func(runtimeType string, outcome runtimeProbeOutcome) bool

// publishOptionalAuthScanState records Claude-only optional managed-home scan
// progress on the enclosing singleflight call so expiring deadline waiters can
// preserve a proven host ready verdict without affecting other runtimes or
// masking a confirmed logout. It returns false when no live non-expired waiter
// remains to receive the optional scan.
func publishOptionalAuthScanState(ctx context.Context, runtimeType string, outcome runtimeProbeOutcome) bool {
	if publish, ok := ctx.Value(authProbeOptionalScanPublisherKey{}).(authProbeOptionalScanPublisher); ok && publish != nil {
		return publish(runtimeType, outcome)
	}
	return ctx.Err() == nil
}

// authProbeSingleFlight coalesces concurrent authentication probes targeting
// the same runtime, executable, environment, timeout, and probe options so
// overlapping refreshes do not spawn duplicate heavy CLI subprocesses.
type authProbeSingleFlight struct {
	mu           sync.Mutex
	nextWaiterID uint64
	inFlight     map[string]*authProbeFlightCall
}

func newAuthProbeSingleFlight() *authProbeSingleFlight {
	return &authProbeSingleFlight{
		inFlight: make(map[string]*authProbeFlightCall),
	}
}

func (f *authProbeSingleFlight) do(
	ctx context.Context,
	key string,
	fn func(context.Context) runtimeProbeOutcome,
) (runtimeProbeOutcome, bool) {
	if err := ctx.Err(); err != nil {
		return canceledProbeOutcome(err), false
	}
	if deadline, ok := ctx.Deadline(); ok && !time.Now().Before(deadline) {
		return canceledProbeOutcome(context.DeadlineExceeded), false
	}
	f.mu.Lock()
	f.nextWaiterID++
	waiterID := f.nextWaiterID
	if existing, ok := f.inFlight[key]; ok && !existing.canceled {
		existing.addWaiterLocked(ctx, waiterID)
		f.mu.Unlock()
		return f.await(ctx, key, existing, waiterID), true
	}
	// Individual authentication probes apply their own stage-scoped
	// boundedAuthTimeout(timeout) deadlines (for example Claude checks the host
	// and then visits Context homes with separate budgets). Wrapping runCtx in
	// a single timeout would falsely cancel later stages when the caller's ctx
	// had no deadline. Caller deadlines and cancellations are still enforced in
	// await(), and runCancel fires immediately once the last waiter leaves.
	runCtx, runCancel := context.WithCancelCause(context.Background())
	call := &authProbeFlightCall{
		done:   make(chan struct{}),
		cancel: runCancel,
	}
	call.addWaiterLocked(ctx, waiterID)
	flightCtx := context.WithValue(runCtx, authProbeOptionalScanPublisherKey{}, authProbeOptionalScanPublisher(func(runtimeType string, outcome runtimeProbeOutcome) bool {
		if runtimeType != "claude" {
			return false
		}
		now := time.Now()
		f.mu.Lock()
		defer f.mu.Unlock()
		switch outcome.Status {
		case "ready":
			if call.canceled || call.definiteLogout || runCtx.Err() != nil || !call.hasLiveWaiterAtLocked(now) {
				return false
			}
			call.optionalScanReady = true
			call.optionalScanReadyAt = now
			call.optionalScanRuntime = runtimeType
			call.optionalScanOutcome = cloneProbeOutcome(outcome)
			return true
		case "authentication_required":
			call.definiteLogout = true
			call.optionalScanReady = false
			call.optionalScanReadyAt = time.Time{}
			call.optionalScanOutcome = cloneProbeOutcome(outcome)
			return true
		default:
			return false
		}
	}))
	f.inFlight[key] = call
	f.mu.Unlock()

	go func() {
		outcome := fn(flightCtx)
		finishedAt := time.Now()
		f.mu.Lock()
		call.outcome = outcome
		call.completed = true
		call.completedAt = finishedAt
		if f.inFlight[key] == call {
			delete(f.inFlight, key)
		}
		f.mu.Unlock()
		runCancel(nil)
		close(call.done)
	}()

	return f.await(ctx, key, call, waiterID), false
}

func (f *authProbeSingleFlight) await(ctx context.Context, key string, call *authProbeFlightCall, waiterID uint64) runtimeProbeOutcome {
	deregistered := false
	removeWaiter := func(markCanceledIfLast bool) bool {
		if deregistered {
			return false
		}
		deregistered = true
		f.mu.Lock()
		lastWaiter := call.removeWaiterLocked(waiterID)
		if lastWaiter && markCanceledIfLast {
			call.canceled = true
			if f.inFlight[key] == call {
				delete(f.inFlight, key)
			}
		}
		f.mu.Unlock()
		return lastWaiter
	}
	// Guarantee waiter deregistration before touching ctx.Done() or ctx.Deadline(),
	// so even a panicking custom context never leaks an active waiter slot.
	defer func() {
		if removeWaiter(true) {
			call.cancel(context.Canceled)
		}
	}()

	finishCompleted := func() runtimeProbeOutcome {
		f.mu.Lock()
		if !deregistered {
			deregistered = true
			call.removeWaiterLocked(waiterID)
		}
		outcome := cloneProbeOutcome(call.outcome)
		completedAt := call.completedAt
		optionalReady := call.optionalScanReady
		optionalReadyAt := call.optionalScanReadyAt
		f.mu.Unlock()
		return resolveCompletedOutcomeForWaiter(ctx, outcome, completedAt, optionalReady, optionalReadyAt)
	}

	select {
	case <-call.done:
		return finishCompleted()
	default:
	}

	select {
	case <-call.done:
		return finishCompleted()
	case <-ctx.Done():
		// Always route already-completed flights through
		// resolveCompletedOutcomeForWaiter so racing <-call.done and <-ctx.Done()
		// cannot misclassify completed outcomes as incomplete optional scans or
		// false timeouts.
		select {
		case <-call.done:
			return finishCompleted()
		default:
		}
		f.mu.Lock()
		deregistered = true
		lastWaiter := call.removeWaiterLocked(waiterID)
		if call.completed {
			outcome := cloneProbeOutcome(call.outcome)
			completedAt := call.completedAt
			optionalReady := call.optionalScanReady
			optionalReadyAt := call.optionalScanReadyAt
			f.mu.Unlock()
			return resolveCompletedOutcomeForWaiter(ctx, outcome, completedAt, optionalReady, optionalReadyAt)
		}
		definiteLogout := call.definiteLogout
		optionalReady := call.optionalScanReady
		optionalReadyAt := call.optionalScanReadyAt
		optionalRuntime := call.optionalScanRuntime
		var optionalOutcome runtimeProbeOutcome
		if definiteLogout || optionalReady {
			optionalOutcome = cloneProbeOutcome(call.optionalScanOutcome)
		}
		if lastWaiter {
			call.canceled = true
			if f.inFlight[key] == call {
				delete(f.inFlight, key)
			}
		}
		f.mu.Unlock()
		optionalReadyBeforeDeadline := optionalReady && publishedBeforeWaiterDeadline(ctx, optionalReadyAt)
		if lastWaiter {
			call.cancel(ctx.Err())
			<-call.done
			// Preserve an explicit authentication_required verdict if the
			// flight already observed sign-out before cancellation took effect.
			if call.outcome.Status == "authentication_required" {
				return cloneProbeOutcome(call.outcome)
			}
			// Preserve Claude host readiness strictly when host auth had
			// already succeeded before this waiter's deadline and entered its
			// optional managed-home scan before cancellation took effect.
			if call.outcome.Status == "ready" && optionalReadyBeforeDeadline && errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return cloneProbeOutcome(call.outcome)
			}
			// If the probe completed with a timeout or was canceled because the
			// caller's deadline expired, align timedOut, failureKind, and message
			// with the caller's context status.
			if call.outcome.Status == "error" && (call.outcome.timedOut || errors.Is(ctx.Err(), context.DeadlineExceeded)) {
				return alignErrorOutcomeWithWaiter(ctx, cloneProbeOutcome(call.outcome))
			}
			if call.outcome.Status != "ready" && call.outcome.Status != "error" && call.outcome.Status != "" {
				return cloneProbeOutcome(call.outcome)
			}
			return canceledProbeOutcome(ctx.Err())
		}
		if definiteLogout {
			return optionalOutcome
		}
		if optionalReadyBeforeDeadline && errors.Is(ctx.Err(), context.DeadlineExceeded) {
			slog.Warn("runner.runtime_auth.context_check_incomplete", "runtime_type", optionalRuntime)
			return optionalOutcome
		}
		return canceledProbeOutcome(ctx.Err())
	}
}

func resolveCompletedOutcomeForWaiter(
	ctx context.Context,
	outcome runtimeProbeOutcome,
	completedAt time.Time,
	optionalReady bool,
	optionalReadyAt time.Time,
) runtimeProbeOutcome {
	if outcome.Status == "authentication_required" {
		return outcome
	}
	if outcome.Status == "ready" {
		readyAt := completedAt
		if optionalReady && !optionalReadyAt.IsZero() {
			readyAt = optionalReadyAt
		}
		if err := ctx.Err(); err != nil {
			if errors.Is(err, context.DeadlineExceeded) && publishedBeforeWaiterDeadline(ctx, readyAt) {
				return outcome
			}
			return canceledProbeOutcome(err)
		}
		if !publishedBeforeWaiterDeadline(ctx, readyAt) {
			return canceledProbeOutcome(context.DeadlineExceeded)
		}
		return outcome
	}
	if err := ctx.Err(); err != nil && outcome.Status == "error" {
		if errors.Is(err, context.DeadlineExceeded) && !outcome.timedOut && outcome.failureKind != runtimeProbeFailureCanceled && publishedBeforeWaiterDeadline(ctx, completedAt) {
			return outcome
		}
		if outcome.timedOut || errors.Is(err, context.DeadlineExceeded) {
			return alignErrorOutcomeWithWaiter(ctx, outcome)
		}
		return canceledProbeOutcome(err)
	}
	return outcome
}

func alignErrorOutcomeWithWaiter(ctx context.Context, out runtimeProbeOutcome) runtimeProbeOutcome {
	wasTimedOut := out.timedOut
	prevKind := out.failureKind
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		out.timedOut = true
		out.failureKind = runtimeProbeFailureTimeout
		if !wasTimedOut || prevKind == runtimeProbeFailureCanceled || out.Message == "" {
			out.Message = "Runtime authentication check timed out"
		}
	} else if errors.Is(ctx.Err(), context.Canceled) {
		out.timedOut = false
		out.failureKind = runtimeProbeFailureCanceled
		out.Message = "Runtime authentication check was canceled"
	}
	return out
}

func canceledProbeOutcome(err error) runtimeProbeOutcome {
	timedOut := errors.Is(err, context.DeadlineExceeded)
	message := "Runtime authentication check was canceled"
	if timedOut {
		message = "Runtime authentication check timed out"
	}
	return runtimeProbeOutcome{
		Status:      "error",
		Code:        "RUNTIME_DIAGNOSTIC_FAILED",
		Message:     message,
		timedOut:    timedOut,
		failureKind: canceledProbeFailureKind(timedOut),
	}
}

func canceledProbeFailureKind(timedOut bool) runtimeProbeFailureKind {
	if timedOut {
		return runtimeProbeFailureTimeout
	}
	return runtimeProbeFailureCanceled
}

func authProbeFlightKey(runtimeType, executable string, environment map[string]string, timeout time.Duration, options probeOptions) string {
	sum := sha256.New()
	_, _ = fmt.Fprintf(sum, "type=%s\x00exe=%s\x00timeout=%d\x00home=%s\x00tmp=%s\x00skipCat=%t\x00skipWin=%t\x00agyWrap=%t\x00",
		runtimeType,
		executable,
		boundedAuthTimeoutForRuntime(runtimeType, timeout).Nanoseconds(),
		options.runtimeHomeRoot,
		options.tempBase,
		options.skipModelCatalog,
		options.skipAntigravityContextWindows,
		options.antigravityCustomWrapper,
	)
	if len(environment) > 0 {
		keys := make([]string, 0, len(environment))
		for k := range environment {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			_, _ = fmt.Fprintf(sum, "%s=%s\x00", k, environment[k])
		}
	}
	return hex.EncodeToString(sum.Sum(nil))
}

func cloneProbeOutcome(outcome runtimeProbeOutcome) runtimeProbeOutcome {
	if outcome.catalog == nil {
		return outcome
	}
	copied := *outcome.catalog
	if outcome.catalog.Models != nil {
		copied.Models = make([]native.ModelOption, len(outcome.catalog.Models))
		for i, model := range outcome.catalog.Models {
			clonedModel := model
			if model.Effort != nil {
				effortCopy := *model.Effort
				effortCopy.Options = slices.Clone(model.Effort.Options)
				clonedModel.Effort = &effortCopy
			}
			copied.Models[i] = clonedModel
		}
	}
	outcome.catalog = &copied
	return outcome
}

type authProbeBackoffEntry struct {
	consecutiveTimeouts int
	consecutiveErrors   int
	nextAllowedAt       time.Time
	lastDelay           time.Duration
	degraded            bool
	exhausted           bool
	// recoveredAt records when the runtime first returned to ready after a
	// failure. Until the stability window elapses without another failure,
	// prior failure counts are retained so flapping near the timeout boundary
	// escalates backoff instead of oscillating forever at attempt=1.
	recoveredAt time.Time
}

func (e *authProbeBackoffEntry) effectiveStabilityWindow(base time.Duration) time.Duration {
	window := base
	if doubled := e.lastDelay * 2; doubled > window {
		window = doubled
	}
	if window > maxAuthProbeBackoff {
		return maxAuthProbeBackoff
	}
	return window
}

func (e *authProbeBackoffEntry) stabilityElapsed(now time.Time, baseWindow time.Duration) bool {
	if e.degraded || e.recoveredAt.IsZero() {
		return false
	}
	return !now.Before(e.recoveredAt.Add(e.effectiveStabilityWindow(baseWindow)))
}

func authProbeStabilityWindow(refreshInterval, readyRefreshInterval time.Duration) time.Duration {
	window := refreshInterval * authProbeStabilityTicks
	if window <= 0 {
		window = 5 * time.Minute
	}
	if readyRefreshInterval > 0 {
		if doubled := readyRefreshInterval * 2; doubled > window {
			window = doubled
		}
	}
	if window > maxAuthProbeBackoff {
		return maxAuthProbeBackoff
	}
	return window
}

// runtimeProbeBackoff tracks per-runtime exponential backoff, post-recovery
// stability windows, and session failure caps inside MonitorRuntimeDiagnostics.
type runtimeProbeBackoff struct {
	entries map[string]*authProbeBackoffEntry
}

func newRuntimeProbeBackoff() *runtimeProbeBackoff {
	return &runtimeProbeBackoff{
		entries: make(map[string]*authProbeBackoffEntry),
	}
}

func (b *runtimeProbeBackoff) isDegraded(runtimeType string) bool {
	if b == nil {
		return false
	}
	entry := b.entries[runtimeType]
	return entry != nil && entry.degraded
}

func (b *runtimeProbeBackoff) shouldSkip(runtimeType string, now time.Time) bool {
	if b == nil {
		return false
	}
	entry := b.entries[runtimeType]
	if entry == nil {
		return false
	}
	return entry.exhausted || (!entry.nextAllowedAt.IsZero() && now.Before(entry.nextAllowedAt))
}

func (b *runtimeProbeBackoff) nextAttempt(runtimeType string, now time.Time, stabilityWindow time.Duration) int {
	if b == nil {
		return 1
	}
	entry := b.entries[runtimeType]
	if entry == nil || entry.stabilityElapsed(now, stabilityWindow) {
		return 1
	}
	return max(entry.consecutiveTimeouts, entry.consecutiveErrors) + 1
}

func (b *runtimeProbeBackoff) recordSuccess(runtimeType string, now time.Time, stabilityWindow time.Duration) (wasDegraded bool) {
	if b == nil {
		return false
	}
	entry := b.entries[runtimeType]
	if entry == nil {
		return false
	}
	if entry.degraded {
		entry.degraded = false
		entry.exhausted = false
		entry.recoveredAt = now
		if entry.lastDelay > 0 {
			entry.nextAllowedAt = now.Add(entry.lastDelay)
		} else {
			entry.nextAllowedAt = time.Time{}
		}
		return true
	}
	if entry.stabilityElapsed(now, stabilityWindow) {
		delete(b.entries, runtimeType)
	}
	return false
}

func (b *runtimeProbeBackoff) recordAuthRequired(runtimeType string) {
	if b == nil {
		return
	}
	delete(b.entries, runtimeType)
}

func (b *runtimeProbeBackoff) recordFailure(runtimeType string, timedOut bool, startedAt, finishedAt time.Time, refreshInterval, stabilityWindow time.Duration) (attempt int, delay time.Duration, exhausted bool) {
	return b.recordFailureWithCap(runtimeType, timedOut, startedAt, finishedAt, refreshInterval, stabilityWindow, maxAuthProbeBackoff, true)
}

func (b *runtimeProbeBackoff) recordFailureWithCap(runtimeType string, timedOut bool, startedAt, finishedAt time.Time, refreshInterval, stabilityWindow, capDelay time.Duration, allowExhaust bool) (attempt int, delay time.Duration, exhausted bool) {
	if b == nil {
		return 1, 0, false
	}
	if capDelay <= 0 {
		capDelay = maxAuthProbeBackoff
	}
	if finishedAt.Before(startedAt) {
		finishedAt = startedAt
	}
	entry := b.entries[runtimeType]
	if entry != nil && entry.stabilityElapsed(startedAt, stabilityWindow) {
		delete(b.entries, runtimeType)
		entry = nil
	}
	if entry == nil {
		entry = &authProbeBackoffEntry{}
		b.entries[runtimeType] = entry
	}
	entry.degraded = true
	entry.recoveredAt = time.Time{}
	if timedOut {
		entry.consecutiveTimeouts++
		attempt = entry.consecutiveTimeouts
		if allowExhaust && attempt >= maxConsecutiveAuthProbeTimeouts {
			entry.exhausted = true
			entry.nextAllowedAt = time.Time{}
			return attempt, 0, true
		}
		delay = exponentialAuthProbeBackoff(refreshInterval, attempt-1, capDelay)
		entry.lastDelay = delay
		entry.nextAllowedAt = finishedAt.Add(delay)
		entry.exhausted = false
		return attempt, delay, false
	}
	entry.consecutiveErrors++
	entry.exhausted = false
	attempt = entry.consecutiveErrors
	if attempt < authProbeErrorBackoffThreshold {
		entry.nextAllowedAt = time.Time{}
		return attempt, 0, false
	}
	delay = exponentialAuthProbeBackoff(refreshInterval, attempt-authProbeErrorBackoffThreshold, capDelay)
	entry.lastDelay = delay
	entry.nextAllowedAt = finishedAt.Add(delay)
	return attempt, delay, false
}

func (b *runtimeProbeBackoff) reset(runtimeType string) {
	if b == nil {
		return
	}
	delete(b.entries, runtimeType)
}

func (b *runtimeProbeBackoff) resetAll() {
	if b == nil {
		return
	}
	clear(b.entries)
}

func exponentialAuthProbeBackoff(refreshInterval time.Duration, step int, capDelay time.Duration) time.Duration {
	if capDelay <= 0 {
		capDelay = maxAuthProbeBackoff
	}
	base := refreshInterval * 2
	if base <= 0 {
		base = 30 * time.Second
	}
	if base > capDelay {
		return capDelay
	}
	delay := base
	for range max(step, 0) {
		if delay >= capDelay/2 {
			return capDelay
		}
		delay *= 2
	}
	return delay
}

func probeFailureReason(timedOut, canceled bool) string {
	switch {
	case timedOut:
		return "timeout"
	case canceled:
		return "canceled"
	default:
		return "error"
	}
}

func logAuthProbeFailure(runtimeType string, attempt int, duration, timeout time.Duration, timedOut, canceled bool, failureKind runtimeProbeFailureKind, err error) {
	if attempt < 1 {
		attempt = 1
	}
	errText := ""
	if err != nil {
		errText = redact.Text(err.Error())
	}
	slog.Warn("runner.runtime_auth.probe_failed",
		"runtime_type", runtimeType,
		"reason", probeFailureReason(timedOut, canceled),
		"failure_kind", runtimeProbeFailureKindName(failureKind),
		"attempt", attempt,
		"duration_ms", duration.Milliseconds(),
		"timeout_ms", timeout.Milliseconds(),
		"error", errText,
	)
}

func runtimeProbeFailureKindName(kind runtimeProbeFailureKind) string {
	switch kind {
	case runtimeProbeFailureTimeout:
		return "timeout"
	case runtimeProbeFailureCanceled:
		return "canceled"
	case runtimeProbeFailureACP:
		return "acp_internal"
	default:
		return "error"
	}
}

func redactedRuntimeProbeError(err error) string {
	if err == nil {
		return ""
	}
	return redact.Text(err.Error())
}
